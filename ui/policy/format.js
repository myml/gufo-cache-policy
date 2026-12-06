const COPY = {
  en: {
    title: "Gufo Cache Policy",
    loading: "Loading decisions…",
    refresh: "Refresh",
    onlyWrite: "Only writes",
    summary: (min, step) =>
      `Write to disk only past ${min}k characters, and again after every ${step}k more. Everything else sends cache_persist: false.`,
    count: (shown, total) => `${shown} of ${total} decisions`,
    empty: "No decisions recorded yet. Send a request through the gateway.",
    head: {
      at: "Time", reason: "Decision", chars: "Chars", lastChars: "Prev",
      growth: "Growth", source: "Session", channelName: "Channel",
      model: "Model", identity: "Identity",
    },
    fLast: "previous",
    fGrowth: "growth",
    fSource: "session",
    fSession: "key",
    fModel: "model",
    fChannel: "channel",
    reason: {
      write: "write",
      below_floor: "too small",
      throttled: "throttled",
      shrank: "shrank",
    },
    srcBuiltin: "built-in",
    srcHeader: "header",
    srcHash: "hash fallback",
  },
  "zh-CN": {
    title: "Gufo缓存策略",
    loading: "正在读取决策记录…",
    refresh: "刷新",
    onlyWrite: "只看写入",
    summary: (min, step) =>
      `超过 ${min} 千字符才开始写盘，之后每增长 ${step} 千字符再写一次。其余请求注入 cache_persist: false。`,
    count: (shown, total) => `${shown} / ${total} 条决策`,
    empty: "还没有决策记录。经网关发一个请求就会出现。",
    head: {
      at: "时间", reason: "决策", chars: "字符", lastChars: "上次",
      growth: "增量", source: "会话来源", channelName: "渠道",
      model: "模型", identity: "会话标识",
    },
    fLast: "上次",
    fGrowth: "增量",
    fSource: "会话来源",
    fSession: "会话键",
    fModel: "模型",
    fChannel: "渠道",
    reason: {
      write: "写盘",
      below_floor: "体量不足",
      throttled: "未达间隔",
      shrank: "上下文变短",
    },
    srcBuiltin: "协议内置",
    srcHeader: "请求头",
    srcHash: "哈希兜底",
  },
};

export function copyFor(locale) {
  const tag = String(locale || "").toLowerCase();
  if (tag.startsWith("zh")) return COPY["zh-CN"];
  return COPY.en;
}

export function reasonText(reason, copy) {
  return (copy.reason && copy.reason[reason]) || reason;
}

export function reasonClass(reason) {
  return reason === "write" ? "write" : "skip";
}

export function formatK(chars) {
  const n = Number(chars) || 0;
  if (n < 1000) return String(n) + " 字";
  return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k 字";
}
