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

// 基线的寿命。会话闲置超过这个时间就从头开始——代价是闲置会话回来时可能
// 多写一次盘，换来 cp: 键不会永久累积。哈希兜底路径尤其需要：那种客户端
// 每换一段开场白就是一条新会话标识，没有 TTL 的话键只增不减。
// 宿主对 TTL 的上限是 90 天。
const BASELINE_TTL_SECONDS = 30 * 24 * 3600;

// 基线是覆盖写，所以 TTL 在每次写入时重新计时，等价于"最后一次活动 + 30 天"。
function setBaseline(ctx, key, chars) {
  ctx.kv.set(key, String(chars), { ttlSeconds: BASELINE_TTL_SECONDS });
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
  const source = identitySource(ctx, body);
  const base = { chars, minChars, stepChars, source, identity, model };

  // 体量不足时结论已经定了，不需要基线，这里就不读 kv——小对话请求可以
  // 省掉一次读。代价是这条路径不再把基线降到当前长度：上下文缩短到门槛
  // 以下时，基线留到下一次越过门槛的请求再处理，那一次会走下面的 shrank，
  // 结果相同。差别只在压缩之后：基线不再降到压缩后的最低点，而是降到第一
  // 次重新越过门槛时的长度，所以下一次写盘比原来晚一点；如果压缩后又一步
  // 涨过旧基线，那次会判成 shrank 而不是 write，还要再等一个 stepChars。
  // 压缩后立刻涨出旧基线本来就少见，而且推迟写盘与插件的取向一致。
  if (chars < minChars) {
    log(ctx, "skip", { ...base, lastChars: 0, growth: null, reason: "below_floor" });
    remember(ctx, { ...base, lastChars: 0, growth: null, reason: "below_floor" });
    return settle(ctx, body, false);
  }

  const key = "cp:" + model + ":" + identity;
  const last = toNonNeg(ctx.kv.get(key), 0);
  const growth = last > 0 ? chars - last : null;
  const fields = { ...base, lastChars: last, growth };

  // 上下文变短：可能是压缩，也可能是同一会话标识下交替发出的两段上下文。
  // 两种情况都只把基线下移到当前长度，不写盘：
  //   真压缩时，磁盘上那份覆盖的是压缩前那段，本来也复不上，交给下面的
  //   throttled 决定何时写新的；
  //   交替发送时，不下移的话短的那一路永远停在基线下面，等于被永久压制。
  // 已知取舍：下移之后，长的那一路在短请求插队后会立刻越过 stepChars，可能
  // 被多放行几次写盘。只有会话标识撞桶才会走到这里（共享会话头，或共用首条
  // system 消息走哈希兜底），实际很少，不值得为此再引入一份候选状态。
  if (chars < last) {
    setBaseline(ctx, key, chars);
    log(ctx, "skip", { ...fields, reason: "shrank" });
    remember(ctx, { ...fields, reason: "shrank" });
    return settle(ctx, body, false);
  }

  if (last > 0 && chars - last < stepChars) {
    log(ctx, "skip", { ...fields, reason: "throttled" });
    remember(ctx, { ...fields, reason: "throttled" });
    return settle(ctx, body, false);
  }
  setBaseline(ctx, key, chars);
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
// 固定槽位环形日志：每条决策只写一次记录，不翻页数总量、也不删旧记录。
// 键是 d.00–d.95，页面对 d. 前缀一次 list 就读完（不超过 100 行上限；
// 升级遗留的时间戳键还在时多翻一页，页面按 SLOT_KEY 跳过它们）。
//
// 槽位顺序没有意义，页面按记录里的 at 字段倒序显示。用固定槽位只是为了把
// 键的数量压住：宿主列表只能按 key 升序翻页，时间戳键永远只能从最老的读，
// 那就必须靠删除控制总量，而删除要先数总量，等于每次请求多 4 次 list。
//
// 槽位随机挑。不维护序号，判定路径上这条记录只剩一次写、零次读。
//
// 代价是覆盖不再轮转：96 个槽位纯随机命中，写入 96 次后页面大约还剩 61 条
// 独立记录（96 × (1 − (95/96)^96)），而不是满 96 条。日志本来就是抽样，
// 页面按 at 倒序显示，缺几条不影响判断；换来的是每次判定省掉一次 KV 读和
// 一次序号写，也没有了跨 VM 读改写会互相覆盖的竞争。
//
// 固定键集还顺带把行数钉死在 96：不需要翻页数总量，也不需要删除。
// 想要"精确的最近 N 条"，正确做法是上 AxonHub 的托管表（permissions:
// ["tables"]），用宿主的自增 id 倒序读，而不是在 KV 上补序号。

const LOG_SLOTS = 96;
// 空闲下来的槽位自己过期，免得页面显示几周前的记录。宿主上限 90 天。
const LOG_TTL_SECONDS = 7 * 24 * 3600;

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
    ctx.kv.set(slotKey(), JSON.stringify(record), { ttlSeconds: LOG_TTL_SECONDS });
  } catch (err) {
    warnOnce(ctx, "decision was not stored: " + errorText(err));
  }
}

// 定宽两位数字，d. 前缀下的键总数固定在 LOG_SLOTS 个。
function slotKey() {
  return "d." + String(Math.floor(Math.random() * LOG_SLOTS)).padStart(2, "0");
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
