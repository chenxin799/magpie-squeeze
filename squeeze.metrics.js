// 结构化压缩遥测。moejs 热路径可用：不依赖 Node 专有 API，没有 Buffer 时用纯 JS 的 UTF-8 长度。
//
// 设计约束（PRIVACY FIRST）
//   - 只记录计数与字节量，绝不存储提示文本、密钥、图片数据或工具输出原文。
//   - record(entry) 只接受下方白名单字段，其余一律丢弃，因此即便调用方误传 `prompt`/`secret`
//     也不会进入快照或环形缓冲。
//   - recent 环形缓冲最多 64 条紧凑摘要，供进程内 observability 使用。

export const SKIP_REASONS = ["none", "not_writable", "protected", "prune_pass", "no_savings", "error",
  // P1 transaction + deadline: aborts that restore the request byte-identical.
  "timeout", "cancelled"];

export const STAGES = [
  "historyTrim", "historyPrune", "historyImages", "toolDedupe",
  "truncate", "imgDedupe", "snapshotFold", "structuredTrim", "inputPrune",
  "slim", "egressGate",
];

// Request-level security-observability counts. Structural quantities only — how many messages and
// tool-call / tool-result blocks the request carried, plus how many tool-call inputs were pruned —
// so an operator can see request shape without any prompt text, tool arguments, tool results or keys.
export const COUNTS = ["messages", "toolCalls", "toolResults", "inputPrune"];
// Wall-clock spans (ms), stage-level and the whole onRequest. Numeric only; never carries payload.
export const TIMING = ["onRequestMs", "preparePruneMs", "inputPruneMs"];

const RING_MAX = 64;

// UTF-8 字节数的纯 JS 回退（moejs 无 Buffer 时）。正确处理代理对：一个代理对 4 字节，
// 孤立代理项按 3 字节计（与 Buffer.byteLength 的替换行为不完全一致，但不会抛出）。
function utf8Length(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { bytes += 4; i++; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

// 确定性的 JSON 线上字节数。Buffer 可用时用 Buffer.byteLength（与真实网关计费口径一致）；
// 否则退回 JSON.stringify 结果的 UTF-8 长度。循环引用等不可序列化情况返回 0，绝不抛出。
export function measureWireBytes(body) {
  let json;
  try {
    json = JSON.stringify(body);
  } catch {
    return 0;
  }
  if (json === undefined) return 0;
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") {
    return Buffer.byteLength(json, "utf8");
  }
  return utf8Length(json);
}

// Cheap wire-size estimate in CHARS (UTF-16 code units), used only as a gate, so `metrics`
// never runs a full stringify + UTF-8 pass over a large body. It is a single O(nodes)
// structural walk that reads each string's `.length` but never scans a code unit, escapes
// or re-serializes it. Numbers/booleans are approximated; strings are counted at their
// UTF-16 length (exact for ASCII such as base64, a lower bound for the true UTF-8 wire
// bytes otherwise — on CJK-heavy requests the estimate is low, so a gate using it may fire
// late; it never fires early). It never throws and holds no body text. A body this walk
// rates above the caller's threshold is measured as 0. The name used to be
// `estimateJsonBytes`; it was renamed because the value is chars, not bytes, and the
// egress gate was silently comparing it against byte-denominated values.
const EST_MAX_NODES = 1 << 20;
export function estimateJsonChars(body, limit) {
  const cap = typeof limit === "number" && limit >= 0 ? limit : Infinity;
  let nodes = EST_MAX_NODES;
  let total = 0;
  function walk(v, depth) {
    if (total > cap || depth > 96) return;
    // Past the node cap the size is unknown; treat it as "too large to measure" so the caller skips the
    // full measurement rather than falling back to it on a pathological many-node body.
    if (--nodes < 0) { total += 4 * 1024 * 1024; return; }
    if (v === null) { total += 4; return; }
    const t = typeof v;
    if (t === "string") { total += v.length + 2; return; }
    if (t === "number") { total += Number.isFinite(v) ? String(v).length : 4; return; }
    if (t === "boolean") { total += v ? 4 : 5; return; }
    if (t !== "object") return;
    if (Array.isArray(v)) {
      total += 2 + (v.length > 1 ? v.length - 1 : 0); // [ ] and commas
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        const xt = typeof x;
        if (xt === "undefined" || xt === "function" || xt === "symbol") total += 4;
        else walk(x, depth + 1);
        if (total > cap || nodes < 0) return;
      }
      return;
    }
    total += 2; // { }
    let first = true;
    for (const k in v) {
      const x = v[k];
      const xt = typeof x;
      if (xt === "undefined" || xt === "function" || xt === "symbol") continue;
      total += (first ? 0 : 1) + k.length + 3; // comma + key quotes + colon
      first = false;
      walk(x, depth + 1);
      if (total > cap || nodes < 0) return;
    }
  }
  try { walk(body, 0); return total; } catch { return 0; }
}

function nonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

// 只保留可打印 ASCII、限长的枚举类字符串，避免把任意文本带进遥测。
function enumString(value, fallback) {
  if (typeof value !== "string") return fallback;
  return value.slice(0, 24).replace(/[^\x20-\x7e]/g, "");
}

function sanitizeStages(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const stage of STAGES) {
    const n = nonNegInt(raw[stage]);
    if (n > 0) out[stage] = n;
  }
  return out;
}

// Same whitelist-and-narrow rule for the structural counts. All non-negative integers; 0 is a
// meaningful count here (e.g. no tool calls), so every known key is kept rather than dropped.
function sanitizeCounts(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of COUNTS) out[k] = nonNegInt(raw[k]);
  return out;
}

// Per-stage wall-clock (ms, rounded to 0.1). `onRequestMs` is the whole synchronous middleware span.
// These are timing observability only; a negative or non-finite value is dropped by the caller.
function sanitizeTiming(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of TIMING) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = Math.round(v * 10) / 10;
  }
  return out;
}

// 把一条原始 entry 收窄为紧凑、无 PII 的摘要。白名单之外的一切字段都丢弃。
// savedBytes 为 null 表示“没有实测的节省”（估算的 body，或根本没有测量）：它保持 null，
// 绝不被当作字节求和或折算成百分比；数字 0 是真实测到的零，仍保留为 0。
function compactSummary(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const beforeBytes = nonNegInt(e.beforeBytes);
  const afterBytes = nonNegInt(e.afterBytes);
  const savedBytes = e.savedBytes === null || e.savedBytes === undefined ? null : nonNegInt(e.savedBytes);
  const skipReason = SKIP_REASONS.includes(e.skipReason) ? e.skipReason : "none";
  const protocol = enumString(e.protocol, "");
  const stages = sanitizeStages(e.stages);
  const summary = {
    protocol,
    beforeBytes,
    afterBytes,
    savedBytes,
    savingsPct: savedBytes === null ? null
      : beforeBytes > 0 ? Math.round((savedBytes / beforeBytes) * 10000) / 100 : 0,
    skipReason,
    rewritten: e.rewritten === true,
    stages,
    ts: Date.now(),
  };
  // A large body is measured by estimate gate only; surface that so a 0/approximate byte count is
  // never mistaken for an exact one. Omitted when false so the compact key set is unchanged.
  if (e.estimated === true) summary.estimated = true;
  // Structural counts and wall-clock spans are only attached when the caller supplies them, so a
  // pure-bytes caller keeps exactly the same compact key set as before.
  if (e.counts && typeof e.counts === "object") summary.counts = sanitizeCounts(e.counts);
  if (e.timing && typeof e.timing === "object") summary.timing = sanitizeTiming(e.timing);
  return summary;
}

// 创建一个独立的收集器实例（默认共享单例由下方导出函数代理）。状态全部私有，snapshot 返回副本。
export function createMetricsCollector() {
  const state = {
    calls: 0,
    rewritten: 0,
    errors: 0,
    totalBeforeBytes: 0,
    totalAfterBytes: 0,
    totalSavedBytes: 0,
    byProtocol: {},
    bySkipReason: Object.fromEntries(SKIP_REASONS.map((r) => [r, 0])),
    byStage: Object.fromEntries(STAGES.map((s) => [s, 0])),
    recent: [],
  };

  function record(entry) {
    const summary = compactSummary(entry);
    state.calls += 1;
    if (summary.protocol) state.byProtocol[summary.protocol] = (state.byProtocol[summary.protocol] || 0) + 1;
    state.bySkipReason[summary.skipReason] = (state.bySkipReason[summary.skipReason] || 0) + 1;
    if (summary.rewritten) state.rewritten += 1;
    if (summary.skipReason === "error") state.errors += 1;
    state.totalBeforeBytes += summary.beforeBytes;
    state.totalAfterBytes += summary.afterBytes;
    // Null savings are skipped, never summed: an estimated row contributes nothing to the
    // totals, so it can neither inflate nor deflate them.
    if (summary.savedBytes !== null) state.totalSavedBytes += summary.savedBytes;
    for (const stage of STAGES) if (summary.stages[stage]) state.byStage[stage] += summary.stages[stage];
    state.recent.push(summary);
    if (state.recent.length > RING_MAX) state.recent.splice(0, state.recent.length - RING_MAX);
    return summary;
  }

  function snapshot() {
    return {
      calls: state.calls,
      rewritten: state.rewritten,
      errors: state.errors,
      totalBeforeBytes: state.totalBeforeBytes,
      totalAfterBytes: state.totalAfterBytes,
      totalSavedBytes: state.totalSavedBytes,
      byProtocol: { ...state.byProtocol },
      bySkipReason: { ...state.bySkipReason },
      byStage: { ...state.byStage },
      recent: state.recent.map((s) => ({ ...s, stages: { ...s.stages },
        ...(s.counts ? { counts: { ...s.counts } } : {}), ...(s.timing ? { timing: { ...s.timing } } : {}) })),
    };
  }

  function reset() {
    state.calls = 0;
    state.rewritten = 0;
    state.errors = 0;
    state.totalBeforeBytes = 0;
    state.totalAfterBytes = 0;
    state.totalSavedBytes = 0;
    state.byProtocol = {};
    state.bySkipReason = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0]));
    state.byStage = Object.fromEntries(STAGES.map((s) => [s, 0]));
    state.recent = [];
  }

  return { record, snapshot, reset };
}

// 默认共享收集器：middleware 与离线工具共用同一份进程内 counters。
const shared = createMetricsCollector();

export function recordMetrics(entry) {
  return shared.record(entry);
}

export function getMetricsSnapshot() {
  return shared.snapshot();
}

export function resetMetrics() {
  shared.reset();
}

export default shared;
