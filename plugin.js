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

  // 同一次请求可能有多轮尝试（重试、换渠道），每个 attempt 都会调到这里。
  // 结论只算一次，后续尝试直接复用：否则第一次尝试已经把基线推到当前长度，
  // 重试算出的增长是 0，会被判成 throttled，真正成功的那次反而不写盘。
  const decided = ctx.state && ctx.state.decision;
  if (decided) return decided.persist ? undefined : withPersist(body, false);

  try {
    return decide(ctx, body, cfg);
  } catch {
    // 判定失败（例如 kv 抛错）时按"不写"处理。异常冒出去的话宿主会原样发出
    // 请求，Gufo 走默认值，结果反而写盘，跟插件的目的相反。
    return settle(ctx, body, false);
  }
}

// 记下本次请求的结论并给出返回值：persist 为真时不改 body（走 Gufo 默认）。
// 记不下也不影响本次返回，只是重试时会重新算一遍，结果相同。
function settle(ctx, body, persist) {
  try {
    ctx.state.decision = { persist };
  } catch {
    // 忽略
  }
  return persist ? undefined : withPersist(body, false);
}

function decide(ctx, body, cfg) {
  // onRequest 没跑（请求钩子未匹配或统计失败）时不做决策，
  // 避免把 0 当成"对话很小"而误判成 below_floor。
  const chars = toNonNeg(ctx.state && ctx.state.chars, -1);
  if (chars < 0) return settle(ctx, body, true);
  const minChars = toNonNeg(cfg.minChars, 50) * 1000;
  const stepChars = toNonNeg(cfg.stepChars, 80) * 1000;
  const model = upstreamModel(ctx, body);
  const identity = sessionOf(ctx, body);
  const key = "cp:" + model + ":" + identity;
  const last = toNonNeg(ctx.kv.get(key), 0);
  const growth = last > 0 ? chars - last : null;
  const fields = { chars, lastChars: last, minChars, stepChars, growth, source: identitySource(ctx, body), identity, model };

  // 上下文变短：可能是压缩，也可能是同一会话标识下交替发出的两段上下文。
  // 两种情况都只把基线下移到当前长度，不写盘：
  //   真压缩时，磁盘上那份覆盖的是压缩前那段，本来也复不上，交给下面的
  //   below_floor / throttled 决定何时写新的；
  //   交替发送时，如果在这里写，两个上下文每轮都会各写一次，白白翻倍。
  // 基线必须跟着下移，否则交替场景下被拉低的基线会让另一路每轮都越界。
  if (chars < last) {
    ctx.kv.set(key, String(chars));
    log(ctx, "skip", { ...fields, reason: "shrank" });
    remember(ctx, { ...fields, reason: "shrank" });
    return settle(ctx, body, false);
  }

  if (chars < minChars) {
    log(ctx, "skip", { ...fields, reason: "below_floor" });
    remember(ctx, { ...fields, reason: "below_floor" });
    return settle(ctx, body, false);
  }
  if (last > 0 && chars - last < stepChars) {
    log(ctx, "skip", { ...fields, reason: "throttled" });
    remember(ctx, { ...fields, reason: "throttled" });
    return settle(ctx, body, false);
  }
  ctx.kv.set(key, String(chars));
  log(ctx, "persist", { ...fields, reason: "write" });
  remember(ctx, { ...fields, reason: "write" });
  return settle(ctx, body, true);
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

// ---------- 基线键里的模型 ----------
//
// 基线桶是 "cp:<实际上游模型>:<会话标识>"。模型必须是上游实际模型，不能是
// 下游请求名：宿主在调 onAttempt 之前已经把 llm.Request.Model 换成渠道里的
// 实际模型（orchestrator/outbound.go），所以 ctx.attempt.model 与转换后的
// body.model 是同一个值。
//
// 但 body 不一定带 model，宿主文档要求从 ctx.attempt.model 读。缺失时会退化成
// "cp::<identity>"，所有取不到模型名的会话挤进同一个桶，互相把基线下移，该写
// 的反而写不了。命名的大小写不一致同理：同一个模型被写成 Qwen3.5-27B 和
// qwen3.5-27b 就是两个桶，交替越界、每轮各写一次，写盘量翻倍。
//
// 不把渠道放进键：同一模型换渠道重试时那会变成两个桶，各写一次。
function upstreamModel(ctx, body) {
  const fromAttempt =
    ctx && ctx.attempt && typeof ctx.attempt.model === "string" ? ctx.attempt.model : "";
  const fromBody = body && typeof body.model === "string" ? body.model : "";
  return (fromAttempt || fromBody).trim().toLowerCase();
}

// ---------- 体量统计 ----------
//
// 在 onRequest 里统计：钩子拿到的是已归一化的统一请求 llm.Request，三种上游协议
// 到这里都是同一个 messages[] 结构，只需一套解析。字段对照 llm/model.go：
//   Message               content、reasoning_content、reasoning、reasoning_items、tool_calls
//   MessageContentPart    text 是唯一明文；image_url / video_url / document /
//                         input_audio / compact / cache_control / transformer_metadata
//                         都是别的字段，且 compact 只有密文，天然不进 text
//
// 只数文本，不数 base64 与密文：图片 URL 动辄几 MB，按长度算会让结果虚高
// 十几到上百倍；reasoning_signature、redacted_reasoning_content 是密文，
// 长度没有意义。

function measure(request) {
  if (!request || !Array.isArray(request.messages)) return 0;
  let n = 0;
  for (const message of request.messages) n += countMessage(message);
  return n;
}

function countMessage(message) {
  if (!message || typeof message !== "object") return 0;
  // MessageContent 有自定义 MarshalJSON：单段文本序列化成字符串，多段成数组
  let n = countContent(message.content);
  // 思考内容：DeepSeek 用 reasoning_content，部分厂商用 reasoning
  n += countText(message.reasoning_content);
  n += countText(message.reasoning);
  // 多段思考内容（签名是密文，在 ReasoningItem.signature 里，不计）
  n += sumBy(message.reasoning_items, (item) => countText(item && item.content));
  // 工具调用：函数名与参数
  n += sumBy(message.tool_calls, (call) => {
    const fn = call && call.function;
    return fn ? countText(fn.name) + countText(fn.arguments) : 0;
  });
  return n;
}

function countContent(content) {
  if (typeof content === "string") return content.length;
  return sumBy(content, (part) => countText(part && part.text));
}

function sumBy(items, fn) {
  if (!Array.isArray(items)) return 0;
  let n = 0;
  for (const item of items) n += fn(item);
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
//
// 写入配额很紧：宿主限制每个插件每分钟 60 次 kv 写、单次调用 10 次。
// 所以每条决策只写一次 kv —— 记录键用时间戳构造，不再单独维护 seq 计数器。
// 按 seq 自增的话，并发请求会读到同一个序号并互相覆盖。

function remember(ctx, fields) {
  try {
    const record = {
      at: new Date().toISOString(),
      reason: fields.reason,
      chars: fields.chars,
      lastChars: fields.lastChars,
      growth: fields.growth,
      minChars: fields.minChars,
      stepChars: fields.stepChars,
      source: fields.source,
      identity: fields.identity,
      // 记基线键里用的那个模型（上游实际模型），不是 ctx.request.model
      // （下游请求名）。两者不一致时，日志页上会看到同一会话分属两个模型，
      // 误以为键是按下游名分的。
      model: typeof fields.model === "string" ? fields.model : "",
      apiFormat: ctx.request && typeof ctx.request.apiFormat === "string" ? ctx.request.apiFormat : "",
      requestType: ctx.request && typeof ctx.request.requestType === "string" ? ctx.request.requestType : "",
      apiKeyId: ctx.request && typeof ctx.request.apiKeyId === "number" ? ctx.request.apiKeyId : null,
      channelId: ctx.attempt && ctx.attempt.channel ? ctx.attempt.channel.id : null,
      channelName: ctx.attempt && ctx.attempt.channel ? ctx.attempt.channel.name : "",
    };
    ctx.kv.set(recordKey(record.at), JSON.stringify(record));
  } catch (err) {
    warnOnce(ctx, "decision was not stored: " + errorText(err));
    return;
  }
  trim(ctx);
}

// 键必须是定宽、可按字典序比较的：服务端按 key 升序返回，最老的排最前，
// 这样清理只要从前往后删就是删最老的。
function recordKey(at) {
  return "d." + at.replace(/[^0-9]/g, "");
}

// 保留的记录数。
const TRIM_KEEP = 90;
// 宿主 kv.list 单页上限 100。要"删到固定条数"必须先知道总量，所以翻页数。
// 单次调用最多 10 次 kv 写（1 写记录 + 若干删除），删满配额就停，
// 下一次 trim 接着削，不会因为单次配额而永远削不下去。
const TRIM_PAGE_MAX = 100;
const TRIM_MAX_PAGES = 4;
const TRIM_MAX_DELETE = 9;

// 削到 TRIM_KEEP 条：每次都按当前总量算要删多少，而不是每次删固定条数。
// 服务的列表按 key 升序返回，key 是定宽时间戳，所以从头删就是删最老的。
function trim(ctx) {
  try {
    const keys = [];
    let after;
    for (let i = 0; i < TRIM_MAX_PAGES; i++) {
      const page = ctx.kv.list({ prefix: "d.", first: TRIM_PAGE_MAX, after });
      const entries = page && page.entries ? page.entries : [];
      for (const entry of entries) {
        if (entry && entry.key) keys.push(entry.key);
      }
      // 不满页说明已到末尾，总量就是 keys.length。
      if (entries.length < TRIM_PAGE_MAX) break;
      after = entries[entries.length - 1].key;
    }
    const count = Math.min(keys.length - TRIM_KEEP, TRIM_MAX_DELETE);
    for (let i = 0; i < count; i++) ctx.kv.delete(keys[i]);
  } catch (err) {
    warnOnce(ctx, "trim failed: " + errorText(err));
  }
}

function warnOnce(ctx, message) {
  try {
    ctx.log.warn(message);
  } catch {
    // 忽略
  }
}

function errorText(err) {
  if (!err) return "unknown";
  return typeof err.message === "string" ? err.message : String(err);
}

function log(ctx, event, fields) {
  try {
    ctx.log.info(`gufo cache policy: ${event}`, fields);
  } catch {
    // 日志失败不影响请求
  }
}
