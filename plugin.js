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

// ---------- onAttempt：注入 cache_persist ----------

export function onAttempt(ctx, body) {
  if (!body || typeof body !== "object") return;
  const cfg = resolveConfig(ctx);
  if (!channelMatched(ctx, cfg)) return;

  const minChars = toNonNeg(cfg.minChars, 50) * 1000;
  const stepChars = toNonNeg(cfg.stepChars, 80) * 1000;
  const model = typeof body.model === "string" ? body.model : "";
  const chars = measure(body);
  const identity = sessionOf(ctx, body);
  const key = "cp:" + model + ":" + identity;
  const last = toNonNeg(ctx.kv.get(key), 0);
  const belowFloor = chars < minChars;
  const notGrownEnough = last > 0 && chars - last < stepChars;
  const fields = { chars, lastChars: last, minChars, stepChars, growth: last > 0 ? chars - last : null, source: identitySource(ctx, body), sessionKey: shortKey(key) };

  if (belowFloor) {
    log(ctx, "skip", { ...fields, reason: "below_floor" });
    remember(ctx, cfg, { ...fields, reason: "below_floor" });
    return withPersist(body, false);
  }
  if (notGrownEnough) {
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

// ---------- 体量统计：三种协议 ----------

function measure(body) {
  // 1) openai/chat_completions 与 anthropic/messages 都用 messages[]
  // 2) anthropic 的顶层 system 也要算（消息数组里没有）
  let n = 0;
  if (Array.isArray(body.messages)) n += sizeOfMessages(body.messages);
  if (typeof body.system === "string") n += body.system.length;
  else if (Array.isArray(body.system)) n += sizeOfContent(body.system);

  // 3) openai/responses 用 input（字符串或 Item 数组）
  const input = body.input;
  if (typeof input === "string") n += input.length;
  else if (Array.isArray(input)) n += sizeOfItems(input);

  // 4) responses 的 instructions
  if (typeof body.instructions === "string") n += body.instructions.length;

  return n;
}

function sizeOfMessages(messages) {
  let n = 0;
  for (const m of messages) n += sizeOfContent(m?.content);
  return n;
}

function sizeOfContent(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const part of content) n += sizeOfPart(part);
    return n;
  }
  if (content && typeof content === "object") return sizeOfPart(content);
  return 0;
}

function sizeOfPart(part) {
  if (!part || typeof part !== "object") return 0;
  // Anthropic / OpenAI 文本块
  if (typeof part.text === "string") return part.text.length;
  // 图像、工具结果等：按 JSON 近似，避免漏算
  try {
    return JSON.stringify(part).length;
  } catch {
    return 0;
  }
}

function sizeOfItems(items) {
  let n = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.content === "string") n += item.content.length;
    else if (Array.isArray(item.content)) n += sizeOfItems(item.content);
    else if (item.content && typeof item.content === "object") n += sizeOfContent(item.content);
    if (typeof item.text === "string") n += item.text.length;
    if (typeof item.output === "string") n += item.output.length;
    // function_call / function_call_output 等
    if (typeof item.arguments === "string") n += item.arguments.length;
  }
  return n;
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

function firstText(body) {
  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (typeof m?.content === "string") return m.content.slice(0, 200);
    }
    return "";
  }
  const input = body.input;
  if (typeof input === "string") return input.slice(0, 200);
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item?.content === "string") return item.content.slice(0, 200);
    }
  }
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
    trim(ctx, 100);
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

function trim(ctx, keep) {
  const page = ctx.kv.list({ prefix: "d.", first: 100 });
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
