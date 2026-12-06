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

`chars` 变小时（上下文被压缩）沿用旧基线会算出负的增长值。这时直接把基线下移到当前
长度并立刻写一份新的：磁盘上那份覆盖的是压缩前那段，已经不能复用，留着反而拖慢恢复。

## 体量统计什么

统计的是“对话正文有多少字符”，按三种上游协议的结构分别累加，字段清单对照 axonhub 的
transformer 结构体（`llm/transformer/openai/responses/model.go`、`openai/model.go`、
`anthropic/model.go`）逐一核实：

| 计入 | 说明 |
|---|---|
| `messages[].content` / `input[].content` 的文本 | 正文 |
| `instructions`、`system` | 系统提示 |
| `reasoning_content`、`reasoning`、`reasoning_items[].content` | 思考内容（明文） |
| `reasoning.summary[].text` | responses 的思考摘要 |
| `tool_calls[].function.arguments`、`function_call.arguments` | 工具调用参数 |
| `function_call_output.output` | 工具返回 |
| `thinking.thinking` | anthropic 的思考 |
| `tool_use.input`、`tool_result.content` | anthropic 的工具往返 |

| 排除 | 原因 |
|---|---|
| `input_image` / `image` / `image_url` | base64，按长度算会虚高十几到上百倍 |
| `input_file` / `document` / `input_audio` | 同上 |
| `encrypted_content` / `redacted_thinking.data` / `signature` | 密文，长度没有意义 |
| `compact.encrypted_content` | 压缩块只有密文 |

统计放在 `onAttempt` 而不是 `onRequest`：`onRequest` 拿到的是归一化后的统一请求，代码
更简单，但在实测的 axonhub 版本里这个钩子不触发（同样的目录结构下 `onAttempt` 正常）。
所以回到 `onAttempt`，按协议各自的结构解析。

## 会话识别

按优先级：

1. **协议自带的锚点**（首选，跨客户端通用）
   - `openai/responses`：`previous_response_id`，其次 `prompt_cache_key`
   - `anthropic/messages`：`metadata.user_id`
2. **请求头**：由 `server.middleware` 从 `sessionHeaders` 取，默认 `x-session-id,session-id`
3. **兜底**：首条消息前 200 字符的哈希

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

## 两个容易踩的坑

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

这个插件只决定「该不该写」。Gufo 自己还有一个内存账本（`--cache-ram-bytes`），
账本满了会拒绝新的捕获（日志里是 `capture_refused reason=byte_capacity`），
此时插件判了 `write` 也可能写不进去。

按实测 24 KB/token，`--cache-ram-bytes` 至少要让 256K 上下文放得下（约 6.3 GB）。
Gufo 启动时会自己检查并在不够时告警（`event=ram_budget_below_context`）。
