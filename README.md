# Gufo 缓存写入策略

AxonHub 插件：按对话体量决定是否允许 Gufo 把本次对话的检查点写入硬盘缓存。

## 为什么需要

Gufo 默认每次请求都可能写盘。一个小对话、或者一次只长出几百字符的续写，都会产生一个
体积很大的检查点（实测约 24 KB/token，256K 上下文约 6.3 GB）。结果是磁盘被大量短命的
检查点塞满，而真正有价值的、可以跨重启复用的检查点反而被挤出预算。

这个插件在**出站请求**上注入 `cache_persist` 字段，只让足够大的对话、并且距离上次写盘
增长足够多的请求写盘。

## 行为

两条门槛，单位都是**千字符**（配置里填 50 表示 50,000 字符）：

| 参数 | 默认 | 含义 |
|---|---|---|
| `minChars` | 50 | 对话总字符数低于此值不写盘 |
| `stepChars` | 80 | 距上次写盘至少增长这么多字符才再写一次 |

判定结果：

```
chars < minChars            -> 注入 cache_persist=false（不写盘）
chars - last < stepChars    -> 注入 cache_persist=false（写盘太勤，跳过）
其余                        -> 不注入（走 Gufo 默认：写盘）
```

只有 `below_floor` 和 `throttled` 两个分支会注入 `false`，写盘分支返回 `undefined`，
不改变上游请求。

**同一次请求的多次尝试只判定一次。** `onAttempt` 每次上游尝试都会执行，重试或换渠道
时如果重新计算，第一次尝试已经把基线推到当前长度，重试算出的增长是 0，会被判成
`throttled`，于是真正成功的那次反而不写盘。判定结果存在 `ctx.state.decision` 里，
后续尝试直接复用；渠道过滤仍每次单独做。

**判定过程出错时按"不写"处理。** 钩子抛错的话宿主会把请求原样发出，Gufo 走默认值
`true`，结果恰好往插件想抑制的方向走。所以整段判定被 `try` 包住，异常时注入 `false`。

`chars` 变小时只把基线下移到当前长度，不写盘（`shrank`）。两种情况都这样处理：

- **真压缩**：磁盘上那份覆盖的是压缩前那段，本来也复不上，交给 `below_floor` 和
  `throttled` 决定何时写新的。
- **同一会话标识下交替发出的两段上下文**：如果在这里写，两段每轮都会各写一次，
  磁盘写入直接翻倍。基线必须跟着下移，否则被拉低的基线会让另一路每轮都越界。

## 体量统计什么

在 `onRequest` 里统计。这个钩子拿到的是已归一化的统一请求 `llm.Request`，三种上游协议
在到达插件时已经是同一个 `messages[]` 结构，所以只需要一套解析。字段对照
`llm/model.go` 的 `Request` / `Message` / `MessageContentPart` / `ReasoningItem`
与 `llm/tools.go` 的 `ToolCall` / `Function`。

| 计入 | 说明 |
|---|---|
| `messages[].content` | 正文，字符串或内容块数组里的 `text` |
| `messages[].reasoning_content` | DeepSeek 系思考内容 |
| `messages[].reasoning` | 部分厂商的思考内容 |
| `messages[].reasoning_items[].content` | 多段思考内容 |
| `messages[].tool_calls[].function.name` / `.arguments` | 工具调用 |

只数文本字段，其余一概不数。`MessageContentPart` 里除 `text` 外都是别的字段
（`image_url`、`video_url`、`document`、`input_audio`、`compact`、`cache_control`、
`transformer_metadata`），本来就不会混进 `text`；而其中的值多为 base64（图片动辄
几 MB）或密文（`compact` 只有 `encrypted_content`），按长度算会让结果虚高十几到上百倍。
`reasoning_signature`、`redacted_reasoning_content` 是密文，长度没有意义。

统计结果经 `ctx.state` 交给 `onAttempt`：宿主只在钩子成功返回时保存 state，所以
`onRequest` 正常返回即可（`undefined` 也算成功返回）。`onAttempt` 拿不到 `chars`
时不做决策，避免把缺失当成"对话很小"。

⚠️ `onRequest` 在选路之前执行，此时 `ctx.attempt` 不存在，**不能按渠道过滤**。
体量统计与渠道无关，渠道判断只在 `onAttempt` 里做。

### 为什么不用 `onAttempt` 直接统计

`onAttempt` 拿到的是各协议自己的上游 JSON，要为 responses、chat_completions、
anthropic 各写一套解析，字段还分散在 `input[]` item、`content[]` block 等不同位置，
容易漏。`onRequest` 的统一结构只要一套。

## 会话识别

按优先级：

1. **协议自带的锚点**（首选，跨客户端通用）
   - `openai/responses`：`previous_response_id`，其次 `prompt_cache_key`
   - `anthropic/messages`：`metadata.user_id`
2. **请求头**：由 `server.middleware` 从 `sessionHeaders` 取，默认 `x-session-id,session-id`
3. **兜底**：首条消息前 200 字符的哈希

### 基线键

基线存在 `cp:<模型>:<会话标识>` 下，两段都不能省：

- **模型用上游实际模型，不用下游请求名。** 宿主在调 `onAttempt` 之前已经把
  `llm.Request.Model` 换成渠道里的实际模型，所以 `ctx.attempt.model` 与转换后的
  `body.model` 是同一个值。但 `body` 不一定带 `model`，因此优先读
  `ctx.attempt.model`：只读 `body.model` 时缺失会退化成 `cp::<会话标识>`，所有取不到
  模型名的会话挤进同一个桶，互相把基线下移，该写的反而写不了。
- **模型名归一成小写。** 同一个模型被写成 `Qwen3.5-27B` 和 `qwen3.5-27b` 就是两个桶，
  交替发送时两桶各自越界，每轮各写一次，写盘量翻倍。
- **不放渠道。** 同一模型换渠道重试时，按渠道分键会变成两个桶，同样各写一次。

拆细和撞桶都有害：拆细让一份缓存血统被多个桶各写一次，撞桶让 `chars < last` 的
分支反复把基线下移。日志页的 `model` 列记的就是这个键里的模型，同一 `identity`
出现两个模型即说明发生了拆细。

2.7.1 之前键里用的是 `body.model` 的原始大小写。改键后旧记录不迁移，每个已有
会话会从空基线重新开始，最多多写一次盘。

## 配置

```json
{
  "channels": "gufo",
  "minChars": 50,
  "stepChars": 80,
  "sessionHeaders": "x-session-id,session-id"
}
```

| 字段 | 说明 |
|---|---|
| `channels` | 只对哪些渠道生效，逗号分隔，可填渠道 ID、渠道名或渠道类型。留空等于全部渠道 |
| `minChars` | 总量门槛（千字符） |
| `stepChars` | 增量门槛（千字符） |
| `sessionHeaders` | 用于识别会话的请求头，逗号分隔 |

`channels` 在代码里有 `gufo` 兜底：`configSchema.default` 只影响界面显示与校验，
不会被写回运行时的 `ctx.config`，所以默认值必须在代码里补齐。

## 支持的协议

- `openai/chat_completions`（`messages[]`）
- `openai/responses`（`input` 字符串或数组）
- `anthropic/messages`（`messages[]` + 顶层 `system`）

## 三个容易踩的坑

**1. 必须返回新 body，不能原地改**

宿主只认钩子的返回值。原地修改参数对象会被忽略：

```js
// 错：改动被丢弃
body.cache_persist = false;
return;

// 对
return { ...body, cache_persist: false };
```

**2. `ctx.kv` 只接受字符串**

```js
ctx.kv.set(key, chars);          // 抛 "value must be a string"
ctx.kv.set(key, String(chars));  // 对
```

**3. 钩子抛错等于放行写盘**

钩子抛错时宿主不拦请求，而是把原 body 发出去，Gufo 按默认值写盘。所以任何可能抛的
调用（`ctx.kv`、日志）都要自己兜住，失败一律按「不写」处理。

## 日志页

插件带一个页面（`ui/policy/`），列出最近的判定记录：时间、判定结果、本次字符数、上次
字符数、增长量、来源、渠道、模型、会话键。

记录存在 KV 的 `d.<10 位序号>` 下，最多保留 100 条。

**`growth` 为负数表示对话发生了压缩**（上下文变短），此时沿用旧的基线仍然会算出负数，
这是有意的：负数是一个可见的信号，能一眼看出压缩发生过。

## 安装

```bash
go run -C <axonhub>/cmd/pack-plugin . <path-to-this-repo>
```

产出的 `.axplugin` 在 AxonHub 后台安装。

> 装完如果插件不工作，先停用再启用一次——升级后钩子不一定立刻重新加载。

## 与 Gufo 参数的关系

这个插件只决定「该不该写」。Gufo 自己还有几道闸：

- **内存账本**（`--cache-ram-bytes`）满了会拒绝新的捕获，日志里是
  `capture_refused reason=byte_capacity`；
- **磁盘步长**：磁盘上的提示词检查点距上一份不足 2048 token 时会被跳过
  （`persistence_refused reason=min_step`、`persistence_skipped reason=disk_step`）。
  完成时的前沿检查点不受这条约束；
- **写队列**：满了会跳过（`persistence_skipped reason=pending_full`）。

任一情况都意味着插件判了 `write` 也可能没写进去。**插件无从得知**：AxonHub 目前没有
响应钩子（`onResponse` / `onStreamChunk` 尚未开放），插件拿不到 Gufo 的响应回显和日志。
所以 KV 里存的是「上次放行时的长度」，不是「磁盘确认写到的深度」——如果 Gufo 拒了，
插件会安静地等到下一个 `stepChars` 才再放行。这是已知局限，不是 bug。

按实测 24 KB/token，`--cache-ram-bytes` 至少要让 256K 上下文放得下（约 6.3 GB）。
Gufo 启动时会自己检查并在不够时告警（`event=ram_budget_below_context`）。
