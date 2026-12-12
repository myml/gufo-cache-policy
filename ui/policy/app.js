import { copyFor, formatK, reasonText, reasonClass } from "./format.js";

const axonhub = window.axonhub;

const LIST_QUERY = `query GufoCachePolicy($after: String) {
  pluginKVList(prefix: "d.", first: 100, after: $after) {
    nextCursor
    entries { key value updatedAt }
  }
}`;

// 记录键是固定槽位 d.00–d.95，没有时间顺序。更早版本用的是时间戳键
// （d.<17 位数字>），升级后仍留在 KV 里，这里直接跳过不显示。
const SLOT_KEY = /^d\.\d{2}$/;

const title = document.querySelector("#title");
const summary = document.querySelector("#summary");
const status = document.querySelector("#status");
const count = document.querySelector("#count");
const refreshButton = document.querySelector("#refresh");
const onlyWrite = document.querySelector("#onlyWrite");
const onlyWriteLabel = document.querySelector("#onlyWriteLabel");
const tbody = document.querySelector("#records tbody");
const empty = document.querySelector("#empty");

let text = copyFor("en");
let locale = "en";
let minChars = 50;
let stepChars = 80;
let records = [];
let showOnlyWrite = false;

if (!axonhub) {
  status.textContent = "AxonHub bridge did not load";
} else {
  refreshButton.addEventListener("click", () => refresh().catch(showStatus));
  onlyWrite.addEventListener("change", () => {
    showOnlyWrite = onlyWrite.checked;
    render();
  });
  load().catch(showStatus);
}

async function load() {
  status.textContent = text.loading;
  const init = await axonhub.ready();
  locale = init.locale || "en";
  text = copyFor(locale);
  document.documentElement.lang = locale;

  const cfg = init.config || {};
  minChars = numberOr(cfg.minChars, 50);
  stepChars = numberOr(cfg.stepChars, 80);

  const head = text.head || {};
  document.querySelectorAll("#records th[data-col]").forEach((th) => {
    const label = head[th.dataset.col];
    if (label) th.textContent = label;
  });
  title.textContent = text.title;
  onlyWriteLabel.textContent = text.onlyWrite;
  refreshButton.textContent = text.refresh;
  summary.textContent = text.summary(minChars, stepChars);

  await refresh();
}

async function refresh() {
  status.textContent = text.loading;
  const collected = [];
  let after = null;
  for (let round = 0; round < 10; round++) {
    const result = await axonhub.graphql(LIST_QUERY, after ? { after } : {});
    const message = result && result.errors && result.errors[0] && result.errors[0].message;
    if (message) throw new Error(message);
    const page = result && result.data && result.data.pluginKVList;
    if (!page) break;
    for (const entry of page.entries || []) {
      if (!SLOT_KEY.test(entry.key)) continue;
      const record = parseRecord(entry);
      if (record) collected.push(record);
    }
    after = page.nextCursor;
    if (!after) break;
  }
  // 槽位顺序跟时间无关，按记录里的 at 倒序即最新在前。
  collected.sort((a, b) => (b.at || "").localeCompare(a.at || ""));
  records = collected;
  status.textContent = "";
  render();
}

function render() {
  const shown = showOnlyWrite ? records.filter((r) => r.reason === "write") : records;
  count.textContent = text.count(shown.length, records.length);
  empty.textContent = text.empty;
  empty.hidden = shown.length > 0;
  tbody.replaceChildren(...shown.map(row));
}

function row(record) {
  const tr = document.createElement("tr");
  tr.className = reasonClass(record.reason);

  tr.append(
    cell(formatWhen(record.at), "at"),
    cellBadge(record.reason),
    cell(formatK(record.chars), "num"),
    cell(record.lastChars > 0 ? formatK(record.lastChars) : "—", "num"),
    cell(record.growth == null ? "—" : formatK(record.growth), "num"),
    cell(sourceText(record.source, text), "source"),
    cell(record.channelName || "—", "channel"),
    cell(record.model || "—", "model"),
    cell(record.identity || "—", "fullkey"),
  );
  tr.title = record.apiFormat ? `${record.apiFormat}` : "";
  return tr;
}

function cell(value, kind) {
  const td = document.createElement("td");
  td.textContent = value;
  if (kind === "num") td.className = "num";
  if (kind === "key") td.className = "key";
  return td;
}

function cellBadge(reason) {
  const td = document.createElement("td");
  const span = document.createElement("span");
  span.className = "badge";
  span.textContent = reasonText(reason, text);
  td.append(span);
  return td;
}

function parseRecord(entry) {
  let body;
  try {
    body = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (!body || typeof body.reason !== "string") return null;
  return {
    at: typeof body.at === "string" ? body.at : "",
    reason: body.reason,
    chars: numberOr(body.chars, 0),
    lastChars: numberOr(body.lastChars, 0),
    growth: body.growth == null ? null : numberOr(body.growth, 0),
    source: typeof body.source === "string" ? body.source : "",
    identity: typeof body.identity === "string" ? body.identity : "",
    model: typeof body.model === "string" ? body.model : "",
    channelName: typeof body.channelName === "string" ? body.channelName : "",
  };
}

function formatWhen(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function sourceText(source, copy) {
  switch (source) {
    case "builtin":
      return copy.srcBuiltin;
    case "header":
      return copy.srcHeader;
    case "hash":
      return copy.srcHash;
    default:
      return source || "—";
  }
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function showStatus(err) {
  status.textContent = String((err && err.message) || err);
}
