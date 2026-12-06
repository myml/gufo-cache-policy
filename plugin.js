// Gufo 缓存写入策略
//
// 通过 onAttempt 向发往上游的 body 注入 cache_persist 字段，控制 gufo
// 是否把本次对话的检查点写入硬盘缓存。
//
// 决策：
//   字符数 < minChars                    -> cache_persist = false   (minChars 按千字符配置)
//   距上次写盘增长 < stepChars            -> cache_persist = false   (stepChars 按千字符配置)
//   其余                                  -> 不设置（走 gufo 默认：写盘）
//
// 会话标识（按优先级）：
//   1. 网关内置识别：openai/responses 的 previous_response_id、Anthropic 的
//      metadata.user_id 等落在 body 里，优先采用。
//   2. 配置的头（sessionHeaders），由 server middleware 取出。
//   3. 兜底：首条消息前 200 字符的哈希。

// middleware 把取到的会话值挂在自己的命名空间下。axonhub 命名空间只接受
// threadId / traceId，写其它字段会被宿主拒绝并记一条 WARN，所以这里用插件 id。
const PLUGIN_NS = "local.gufo-cache-policy";

// ---------- server middleware：取会话头 ----------

export function resolveSession(ctx, request) {
  const cfg = resolveConfig(ctx);
  const names = String(cfg.sessionHeaders ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const headers = request?.headers ?? {};
  for (const name of names) {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    // 超长视为无效：serverMiddlewareIdentityLimit = 255
    if (!trimmed || trimmed.length > 255) continue;
    return { context: { [PLUGIN_NS]: { session: trimmed } } };
  }
}

// ---------- onRequest：统计对话体量 ----------
//
// 结果经 ctx.state 交给 onAttempt。宿主只在钩子成功返回时保存 state，
// 所以这里必须正常返回（undefined 也算成功返回）。

export function onRequest(ctx, request) {
  if (!request || typeof request !== "object") return;
  // 这里不按渠道过滤：onRequest 在选路之前执行，ctx.attempt 还不存在。
  // 体量统计与渠道无关，渠道判断留给 onAttempt。
  try {
    ctx.state.chars = measure(request);
  } catch {
    // 统计失败就不写 state，onAttempt 会跳过本次决策
  }
}

// ---------- onAttempt：注入 cache_persist ----------

export function onAttempt(ctx, body) {
  if (!body || typeof body !== "object") return;
  const cfg = resolveConfig(ctx);
  if (!channelMatched(ctx, cfg)) return;

  // onRequest 没跑（请求钩子未匹配或统计失败）时不做决策，
  // 避免把 0 当成"对话很小"而误判成 below_floor。
  const chars = toNonNeg(ctx.state && ctx.state.chars, -1);
  if (chars < 0) return;
  const minChars = toNonNeg(cfg.minChars, 50) * 1000;
  const stepChars = toNonNeg(cfg.stepChars, 80) * 1000;
  const model = typeof body.model === "string" ? body.model : "";
  const identity = sessionOf(ctx, body);
  const key = "cp:" + model + ":" + identity;
  const last = toNonNeg(ctx.kv.get(key), 0);
  const growth = last > 0 ? chars - last : null;
  const fields = { chars, lastChars: last, minChars, stepChars, growth, source: identitySource(ctx, body), sessionKey: shortKey(key) };

  // 上下文变短：旧检查点覆盖的是压缩前那段，已经不能复用。此时要立刻写一份
  // 新的，否则磁盘上一直留着过期的长上下文，重启恢复后命中率反而更差。
  // 基线也同时下移到当前长度，避免压缩后又被 throttled 拦住。
  if (chars < last) {
    ctx.kv.set(key, String(chars));
    log(ctx, "persist", { ...fields, reason: "compacted" });
    remember(ctx, cfg, { ...fields, reason: "compacted" });
    return;
  }

  if (chars < minChars) {
    log(ctx, "skip", { ...fields, reason: "below_floor" });
    remember(ctx, cfg, { ...fields, reason: "below_floor" });
    return withPersist(body, false);
  }
  if (last > 0 && chars - last < stepChars) {
    log(ctx, "skip", { ...fields, reason: "throttled" });
    remember(ctx, cfg, { ...fields, reason: "throttled" });
    return withPersist(body, false);
  }
  ctx.kv.set(key, String(chars));
  log(ctx, "persist", { ...fields, reason: "write" });
  remember(ctx, cfg, { ...fields, reason: "write" });
}

// ---------- 配置 ----------

// manifest 的 configSchema.default 只影响界面显示与校验，不会写进运行时
// ctx.config（存库里的是原始空对象），所以默认值必须在代码里补齐。
const DEFAULT_CONFIG = {
  channels: "gufo",
  sessionHeaders: "x-session-id,session-id",
  minChars: 50,
  stepChars: 80,
};

function resolveConfig(ctx) {
  const raw = ctx && ctx.config && typeof ctx.config === "object" ? ctx.config : {};
  const cfg = { ...DEFAULT_CONFIG };
  for (const name of Object.keys(DEFAULT_CONFIG)) {
    const value = raw[name];
    if (value === undefined || value === null || value === "") continue;
    cfg[name] = value;
  }
  return cfg;
}

// ---------- 渠道过滤 ----------

// channels 为空 = 对所有渠道生效。
// 每一项可以是渠道 id、渠道名或渠道类型，逗号分隔，忽略大小写。
function channelMatched(ctx, cfg) {
  const configured = String(cfg.channels ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length === 0) return true;

  const channel = ctx.attempt && ctx.attempt.channel;
  if (!channel) return false;

  const id = channel.id != null ? String(channel.id) : "";
  const name = typeof channel.name === "string" ? channel.name.toLowerCase() : "";
  const type = typeof channel.type === "string" ? channel.type.toLowerCase() : "";

  return configured.some((want) => want === id || want === name || want === type);
}

// ---------- 会话标识 ----------

function sessionOf(ctx, body) {
  // 1) 网关内置：协议自带的会话锚点（优先，跨客户端通用）
  const builtin = builtinSession(body);
  if (builtin) return builtin;

  // 2) middleware 从配置的头取出
  const fromHeader = ctx.requestContext?.[PLUGIN_NS]?.session;
  if (typeof fromHeader === "string" && fromHeader) return fromHeader;

  // 3) 兜底
  return "h:" + hash(firstText(body));
}

function builtinSession(body) {
  // openai/responses 的续接锚点
  const prev = body.previous_response_id;
  if (typeof prev === "string" && prev) return "r:" + prev;

  // openai 系列
  const promptCacheKey = body.prompt_cache_key;
  if (typeof promptCacheKey === "string" && promptCacheKey) return "pck:" + promptCacheKey;

  // anthropic 的元数据用户 ID（Claude Code 用）
  const userID = body.metadata?.user_id;
  if (typeof userID === "string" && userID) return "u:" + hash(userID);

  return "";
}

// ---------- 体量统计 ----------
//
// 在 onRequest 里统计：那个钩子拿到的是已归一化的统一请求 llm.Request，
// 三种上游协议在这里已经是同一个 messages[] 结构，只需一套解析。
// 字段对照 llm/model.go 的 Request / Message / MessageContentPart / ReasoningItem，
// 以及 llm/tools.go 的 ToolCall / Function。
//
// 只计人可读的文本。图片、视频、文档、音频在 MessageContentPart 里是独立字段，
// 天然不进 content；它们的 URL 是 base64，按长度算会让结果虚高十几到上百倍。
// ReasoningSignature、RedactedReasoningContent、Compact.EncryptedContent 是密文，
// 长度没有意义。CacheControl、TransformerMetadata 是宿主内部帮助字段。

function measure(request) {
  if (!request || !Array.isArray(request.messages)) return 0;
  let n = 0;
  for (const message of request.messages) n += countMessage(message);
  return n;
}

function countMessage(message) {
  if (!message || typeof message !== "object") return 0;
  let n = countContent(message.content);
  // 思考内容：DeepSeek 用 reasoning_content，部分厂商用 reasoning
  n += countText(message.reasoning_content);
  n += countText(message.reasoning);
  // 多段思考内容，每一段带自己的签名（签名是密文，不计）
  if (Array.isArray(message.reasoning_items)) {
    for (const item of message.reasoning_items) n += countText(item && item.content);
  }
  // 工具调用：函数名与参数
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = call && call.function;
      if (!fn) continue;
      n += countText(fn.name);
      n += countText(fn.arguments);
    }
  }
  return n;
}

// MessageContent 有自定义 MarshalJSON：单段文本序列化成字符串，
// 多段序列化成数组，不是 {content: ...} 对象。JS 侧按序列化后的形态解析。
function countContent(content) {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) n += countPart(part);
  return n;
}

function countPart(part) {
  if (!part || typeof part !== "object") return 0;
  let n = countText(part.text);
  // 压缩块的明文（EncryptedContent 是密文，不计）
  if (part.compact) n += countText(part.compact.created_by);
  return n;
}

function countText(value) {
  return typeof value === "string" ? value.length : 0;
}

// ---------- 工具 ----------

// 会话标识来自哪条路径，用于日志排查
function identitySource(ctx, body) {
  if (builtinSession(body)) return "builtin";
  const h = ctx.requestContext?.[PLUGIN_NS]?.session;
  if (typeof h === "string" && h) return "header";
  return "hash";
}

// 会话键可能含上下文信息，只记录前缀与长度
function shortKey(key) {
  if (key.length <= 24) return key;
  return key.slice(0, 20) + "…(" + key.length + ")";
}

// 兜底用的会话指纹：只在协议锚点和请求头都没有时才走这里。
// 只取第一条带文本的消息，且最多检查 20 条，避免在超长对话或全部是
// 多模态块时把整个 body 走一遍。
const FIRST_TEXT_LIMIT = 200;
const FIRST_TEXT_SCAN = 20;

function firstTextPart(content) {
  if (typeof content === "string") return content.slice(0, FIRST_TEXT_LIMIT);
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    if (typeof part?.text === "string" && part.text) {
      return part.text.slice(0, FIRST_TEXT_LIMIT);
    }
  }
  return "";
}

function firstText(body) {
  const messages = body.messages;
  const list = Array.isArray(messages) ? messages : Array.isArray(body.input) ? body.input : null;
  if (list) {
    const scan = Math.min(list.length, FIRST_TEXT_SCAN);
    for (let i = 0; i < scan; i++) {
      const text = firstTextPart(list[i]?.content);
      if (text) return text;
    }
    return "";
  }
  if (typeof body.input === "string") return body.input.slice(0, FIRST_TEXT_LIMIT);
  return "";
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function toNonNeg(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// 宿主只在钩子返回新 body 时才写回上游请求；原地改参数对象会被忽略。
// 因此这里返回副本，而不是 body.cache_persist = false。
function withPersist(body, value) {
  return { ...body, cache_persist: value };
}

// ---------- 决策记录：供插件页面展示 ----------

function remember(ctx, cfg, fields) {
  try {
    const seq = nextSeq(ctx);
    const record = {
      seq,
      at: new Date().toISOString(),
      reason: fields.reason,
      chars: fields.chars,
      lastChars: fields.lastChars,
      growth: fields.growth,
      minChars: fields.minChars,
      stepChars: fields.stepChars,
      source: fields.source,
      sessionKey: fields.sessionKey,
      model: ctx.request && typeof ctx.request.model === "string" ? ctx.request.model : "",
      apiFormat: ctx.request && typeof ctx.request.apiFormat === "string" ? ctx.request.apiFormat : "",
      requestType: ctx.request && typeof ctx.request.requestType === "string" ? ctx.request.requestType : "",
      apiKeyId: ctx.request && typeof ctx.request.apiKeyId === "number" ? ctx.request.apiKeyId : null,
      channelId: ctx.attempt && ctx.attempt.channel ? ctx.attempt.channel.id : null,
      channelName: ctx.attempt && ctx.attempt.channel ? ctx.attempt.channel.name : "",
    };
    ctx.kv.set(recordKey(seq), JSON.stringify(record));
    // 批次边界才清理，见 trim()
    if (seq % TRIM_BATCH === 0) trim(ctx, TRIM_KEEP);
  } catch (err) {
    try {
      ctx.log.warn("decision was not stored");
    } catch (_) {
      // 忽略
    }
  }
}

function nextSeq(ctx) {
  const raw = ctx.kv.get("seq");
  const current = raw == null || raw === "" ? 0 : Number(raw);
  const seq = Number.isFinite(current) && current >= 0 ? Math.floor(current) + 1 : 1;
  ctx.kv.set("seq", String(seq));
  return seq;
}

// 清理超出保留量的记录。kv.list 会一次拉回整页，没必要每写一条都做，
// 所以只在序号正好落在批次边界时执行：总量最多超出 TRIM_BATCH 条，
// 而列页面的开销降到 1/TRIM_BATCH。
const TRIM_KEEP = 100;
const TRIM_BATCH = 10;

function trim(ctx, keep) {
  const page = ctx.kv.list({ prefix: "d.", first: keep + TRIM_BATCH });
  const entries = page && page.entries ? page.entries : [];
  let extra = entries.length - keep;
  if (extra > 6) extra = 6;
  for (let i = 0; i < extra; i++) {
    if (entries[i] && entries[i].key) ctx.kv.delete(entries[i].key);
  }
}

function recordKey(seq) {
  const digits = String(seq);
  return "d." + "0000000000".slice(0, Math.max(0, 10 - digits.length)) + digits;
}

function log(ctx, event, fields) {
  try {
    ctx.log.info(`gufo cache policy: ${event}`, fields);
  } catch {
    // 日志失败不影响请求
  }
}
