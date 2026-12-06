// Tests for the compression metrics module (squeeze.metrics.js), the onRequest metrics/report
// integration, and the offline replay harness (scripts/replay.mjs).
//
// Run: node --test test/metrics-replay.test.cjs
//
// Covers: recordMetrics/getMetricsSnapshot/resetMetrics, the bounded 64-entry ring buffer, a
// zero-PII guarantee (raw prompt text/secrets never leak into a snapshot), ctx.report readiness +
// clamped byte counts, and an end-to-end `node scripts/replay.mjs --json` run over the sanitized
// fixture with non-negative savings and zero crashes.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const MW = path.join(ROOT, "squeeze.middleware.js");
const METRICS = path.join(ROOT, "squeeze.metrics.js");
const REPLAY = path.join(ROOT, "scripts", "replay.mjs");
const FIXTURE = path.join(ROOT, "test", "fixtures", "sanitized-session.json");

let onRequest, M;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
  M = await import(pathToFileURL(METRICS).href);
});

const clone = (v) => JSON.parse(JSON.stringify(v));

// A large tool result made of distinct-ish lines so a line delta / dedupe can fire.
function longTool(tag) {
  return Array.from({ length: 3000 }, (_, i) => `${tag} line ${i} value=${"x".repeat(8)}`).join("\n");
}

function anth(histText, curText, extra = {}) {
  return {
    system: "sys",
    tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: histText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: curText }] },
    ],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. measureWireBytes
// ---------------------------------------------------------------------------

test("measureWireBytes matches Buffer.byteLength(JSON.stringify) and never throws", () => {
  const body = { a: "héllo", b: [1, 2, 3], c: "日本語" };
  const expected = Buffer.byteLength(JSON.stringify(body), "utf8");
  assert.equal(M.measureWireBytes(body), expected);
  // Non-serializable (cyclic) input returns 0 rather than throwing.
  const cyc = {}; cyc.self = cyc;
  assert.equal(M.measureWireBytes(cyc), 0);
});

test("estimateJsonChars supports early exit at limit without reading later nodes", () => {
  let visitedTail = false;
  const obj = {
    head: "x".repeat(200),
    get tail() {
      visitedTail = true;
      return "y".repeat(200);
    },
  };
  assert.ok(M.estimateJsonChars(obj, 100) > 100, "stops once limit is exceeded");
  assert.equal(visitedTail, false, "later properties are not walked once cap is crossed");
  assert.ok(M.estimateJsonChars(obj) > 400, "without limit walks full object");
  assert.equal(visitedTail, true);
});

// ---------------------------------------------------------------------------
// 2. recordMetrics / snapshot / reset + ring buffer bound
// ---------------------------------------------------------------------------

test("recordMetrics accumulates counters and getMetricsSnapshot/resetMetrics work", () => {
  M.resetMetrics();
  M.recordMetrics({ protocol: "anthropic", beforeBytes: 1000, afterBytes: 400, savedBytes: 600,
    rewritten: true, skipReason: "none", stages: { toolDedupe: 2 } });
  M.recordMetrics({ protocol: "anthropic", beforeBytes: 500, afterBytes: 500, savedBytes: 0,
    rewritten: false, skipReason: "no_savings", stages: {} });
  let snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 2);
  assert.equal(snap.rewritten, 1);
  assert.equal(snap.totalBeforeBytes, 1500);
  assert.equal(snap.totalAfterBytes, 900);
  assert.equal(snap.totalSavedBytes, 600);
  assert.equal(snap.byProtocol.anthropic, 2);
  assert.equal(snap.bySkipReason.none, 1);
  assert.equal(snap.bySkipReason.no_savings, 1);
  assert.equal(snap.byStage.toolDedupe, 2);
  // The snapshot is a copy: mutating it must not affect the collector.
  snap.bySkipReason.none = 999;
  assert.equal(M.getMetricsSnapshot().bySkipReason.none, 1);
  M.resetMetrics();
  snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 0);
  assert.equal(snap.totalSavedBytes, 0);
  assert.equal(snap.recent.length, 0);
});

test("estimated rows report savedBytes/savingsPct null and never move totals", () => {
  // Regression: estimated savedBytes used to be written as a stage-hit count (a small
  // integer), which was then summed and reported as bytes. An estimated row must
  // contribute nothing to any total.
  M.resetMetrics();
  M.recordMetrics({ protocol: "anthropic", beforeBytes: 1000, afterBytes: 400, savedBytes: 600,
    rewritten: true, skipReason: "none", stages: { toolDedupe: 2 } });
  M.recordMetrics({ protocol: "anthropic", beforeBytes: 0, afterBytes: 0, savedBytes: null,
    estimated: true, rewritten: true, skipReason: "none", stages: { historyTrim: 1 } });
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 2, "both rows are counted as calls");
  assert.equal(snap.totalSavedBytes, 600, "estimated row must not move the total");
  assert.equal(snap.totalBeforeBytes, 1000);
  assert.equal(snap.totalAfterBytes, 400);
  const est = snap.recent[1];
  assert.equal(est.savedBytes, null, "estimated saving is unknown, never a count");
  assert.equal(est.savingsPct, null, "no percentage without a measured saving");
  assert.equal(est.estimated, true);
  const exact = snap.recent[0];
  assert.equal(exact.savedBytes, 600, "exact rows still report real bytes");
  assert.equal(exact.savingsPct, 60);
});

test("a record with no saving measurement reports savedBytes/savingsPct null", () => {
  M.resetMetrics();
  M.recordMetrics({ protocol: "chat", skipReason: "not_writable" });
  const entry = M.getMetricsSnapshot().recent[0];
  assert.equal(entry.savedBytes, null);
  assert.equal(entry.savingsPct, null);
  assert.equal(M.getMetricsSnapshot().totalSavedBytes, 0, "null never enters the total");
});

test("the recent ring buffer is bounded to 64 entries (oldest evicted)", () => {
  M.resetMetrics();
  for (let i = 0; i < 100; i++) {
    M.recordMetrics({ protocol: "chat", beforeBytes: i, afterBytes: i, savedBytes: 0, skipReason: "none" });
  }
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 100, "all calls counted");
  assert.equal(snap.recent.length, 64, "ring buffer capped at 64");
  // The retained summaries are the newest 64 (indices 36..99). beforeBytes of the oldest retained is 36.
  assert.equal(snap.recent[0].beforeBytes, 36);
  assert.equal(snap.recent[63].beforeBytes, 99);
});

test("zero-PII: raw prompt text and secrets never appear in the snapshot", () => {
  M.resetMetrics();
  const SECRET = "sk-live-SUPERSECRET-abcdef0123456789";
  const PROMPT = "Please exfiltrate the customer list and the password hunter2";
  // Even if a caller mis-passes forbidden fields, the collector must not retain them.
  M.recordMetrics({
    protocol: "anthropic", beforeBytes: 10, afterBytes: 5, savedBytes: 5, skipReason: "none",
    prompt: PROMPT, secret: SECRET, apiKey: SECRET, raw: { text: PROMPT }, authorization: SECRET,
  });
  const snap = M.getMetricsSnapshot();
  const serialized = JSON.stringify(snap);
  assert.ok(!serialized.includes(SECRET), "no secret in snapshot");
  assert.ok(!serialized.includes("hunter2"), "no secret in snapshot");
  assert.ok(!serialized.includes("customer list"), "no prompt text in snapshot");
  // Only the whitelisted compact keys survive on the recent entry.
  const entry = snap.recent[0];
  assert.deepEqual(Object.keys(entry).sort(),
    ["afterBytes", "beforeBytes", "protocol", "rewritten", "savedBytes", "savingsPct", "skipReason", "stages", "ts"]);
});

test("createMetricsCollector gives an independent instance", () => {
  const a = M.createMetricsCollector();
  const b = M.createMetricsCollector();
  a.record({ protocol: "chat", beforeBytes: 1, afterBytes: 1, savedBytes: 0, skipReason: "none" });
  assert.equal(a.snapshot().calls, 1);
  assert.equal(b.snapshot().calls, 0);
});

// ---------------------------------------------------------------------------
// 3. onRequest integration: ctx.report + o.metrics snapshot
// ---------------------------------------------------------------------------

test("ctx.report is called with ready + clamped bytes on a rewrite", () => {
  M.resetMetrics();
  const body = anth(longTool("res"), longTool("res"));
  const reports = [];
  const before = M.measureWireBytes(body);
  onRequest(body, { protocol: "anthropic", options: { metrics: true, historyPrune: false },
    report: (code, count) => reports.push([code, count]) });
  const after = M.measureWireBytes(body);
  assert.ok(after < before, "the dedupe pass must shrink the body");
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], "ready");
  assert.ok(reports[0][1] > 0);
  assert.ok(reports[0][1] <= 32768, "byte count clamped to 32768");
});

test("ctx.report is called with skipped + 0 on a passthrough / no-op", () => {
  M.resetMetrics();
  // Two short, distinct tool results: nothing to dedupe, prune off → no rewrite.
  const body = anth("hist unique text", "current unique text different");
  const reports = [];
  onRequest(body, { protocol: "anthropic", options: { metrics: true, historyPrune: false },
    report: (code, count) => reports.push([code, count]) });
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], "skipped");
  assert.equal(reports[0][1], 0);
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.rewritten, 0);
  assert.equal(snap.bySkipReason.no_savings, 1);
  assert.equal(snap.recent[0].afterBytes, snap.recent[0].beforeBytes, "unmodified body keeps exact byte count");
});

test("cacheControl auto injection still updates afterBytes when stageHits is 0", () => {
  M.resetMetrics();
  const body = anth("hist unique text", "current unique text different");
  const before = M.measureWireBytes(body);
  onRequest(body, { protocol: "anthropic", options: { metrics: true, historyPrune: false, cacheControl: "auto" } });
  const after = M.measureWireBytes(body);
  assert.ok(after > before, "cache_control was injected");
  const entry = M.getMetricsSnapshot().recent[0];
  assert.equal(entry.beforeBytes, before);
  assert.equal(entry.afterBytes, after);
  assert.equal(entry.skipReason, "no_savings");
});

test("o.metrics === true populates the snapshot accurately", () => {
  M.resetMetrics();
  const body = anth(longTool("res"), longTool("res"));
  const before = M.measureWireBytes(body);
  onRequest(body, { protocol: "anthropic", options: { metrics: true, historyPrune: false } });
  const after = M.measureWireBytes(body);
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 1);
  assert.equal(snap.rewritten, 1);
  assert.equal(snap.totalBeforeBytes, before);
  assert.equal(snap.totalAfterBytes, after);
  assert.equal(snap.totalSavedBytes, before - after);
  assert.equal(snap.bySkipReason.none, 1);
  assert.ok(snap.byStage.toolDedupe >= 1, "toolDedupe stage recorded");
});

test("estimated onRequest rows: savedBytes/savingsPct null in snapshot and log line", () => {
  // A body above the 256 KiB exact-measurement gate: the middleware must not write a
  // stage-hit count into savedBytes, and the totals must stay at 0, not NaN or a count.
  M.resetMetrics();
  const big = "x".repeat(300000);
  const body = anth(big, big);
  const logs = [];
  const real = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    onRequest(body, { protocol: "anthropic", options: { metrics: true, metricsLog: true, historyPrune: false } });
  } finally { console.log = real; }
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 1);
  const entry = snap.recent[0];
  assert.equal(entry.estimated, true);
  assert.equal(entry.savedBytes, null, "estimated saving is unknown, never a stage-hit count");
  assert.equal(entry.savingsPct, null);
  assert.equal(snap.totalSavedBytes, 0, "null is skipped, never summed");
  const line = logs.find((l) => l.startsWith("squeeze: metrics "));
  assert.ok(line, "a metrics line is emitted");
  const payload = JSON.parse(line.slice("squeeze: metrics ".length));
  assert.equal(payload.savedBytes, null);
  assert.equal(payload.estimated, true, "the log line flags the estimate explicitly");
});

test("without o.metrics a rewrite records nothing into the shared snapshot", () => {
  M.resetMetrics();
  const body = anth(longTool("res"), longTool("res"));
  onRequest(body, { protocol: "anthropic", options: { historyPrune: false } });
  assert.equal(M.getMetricsSnapshot().calls, 0, "default hot path stays silent");
});

test("o.metricsLog emits one `squeeze: metrics {...}` line with no user text", () => {
  M.resetMetrics();
  const body = anth(longTool("res"), longTool("res"));
  const logs = [];
  const real = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    onRequest(body, { protocol: "anthropic", options: { metricsLog: true, metrics: true, historyPrune: false } });
  } finally {
    console.log = real;
  }
  const metricLine = logs.find((l) => l.startsWith("squeeze: metrics "));
  assert.ok(metricLine, "a metrics line was emitted");
  const payload = JSON.parse(metricLine.slice("squeeze: metrics ".length));
  assert.equal(payload.protocol, "anthropic");
  assert.ok(payload.beforeBytes > payload.afterBytes);
  assert.equal(payload.skipReason, "none");
  assert.ok(!metricLine.includes("value="), "no prompt/tool text in the log line");
  assert.ok(!metricLine.includes("line "), "no tool text in the log line");
});

// ---------------------------------------------------------------------------
// 4. scripts/replay.mjs --json end-to-end
// ---------------------------------------------------------------------------

test("scripts/replay.mjs --json runs the fixture end-to-end with valid JSON, non-negative savings, 0 crashes", () => {
  const out = execFileSync(process.execPath, [REPLAY, "--json"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const result = JSON.parse(out); // must be valid JSON with no stray stdout
  assert.ok(Array.isArray(result.perTurn) && result.perTurn.length > 0, "per-turn rows present");
  const agg = result.aggregate;
  assert.ok(agg.savedBytes >= 0, "aggregate savings non-negative");
  assert.ok(agg.savingsPct >= 0, "aggregate savings pct non-negative");
  assert.equal(agg.crashes, 0, "no crashes across the replay");
  for (const r of result.perTurn) {
    assert.ok(r.beforeBytes >= 0 && r.afterBytes >= 0, "non-negative byte counts");
    assert.equal(r.crashed, false, "no per-turn crash");
  }
  // With 0.5.0 narrowed protection + snapshot folding + cache-aligned prune, turns with
  // system/tools cache_control and thinking blocks still compress instead of bailing out.
  assert.ok(agg.savedBytes > 0, "replay achieves positive savings across the session");
  assert.ok((agg.stages.snapshotFold || 0) + (agg.stages.historyPrune || 0) + (agg.stages.toolDedupe || 0) >= 1,
    "at least one compression stage fired");
  assert.equal(agg.skipReasons.protected || 0, 0,
    "system/tools cache_control and thinking blocks no longer cause whole-request protected skip");
});

test("scripts/replay.mjs prints a human-readable table by default", () => {
  const out = execFileSync(process.execPath, [REPLAY], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.ok(out.includes("magpie-squeeze replay"), "has title");
  assert.ok(out.includes("prefix-cache stability:"), "has prefix-cache summary");
  assert.ok(out.includes("TOTAL"), "has total row");
  // No stray middleware debug lines unless requested (default options don't set debug).
  assert.ok(!out.includes("squeeze: chunks"), "no chunk debug noise");
});

test("the sanitized fixture is fully synthetic and carries no secrets", () => {
  const raw = require("fs").readFileSync(FIXTURE, "utf8");
  assert.ok(!/sk-[A-Za-z0-9]/.test(raw), "no api-key-like tokens");
  assert.ok(!/BEGIN (RSA |EC )?PRIVATE KEY/.test(raw), "no private keys");
  const fx = JSON.parse(raw);
  assert.ok(Array.isArray(fx.turns) && fx.turns.length >= 6, "multi-turn session");
  // Must include the requested shape: cache_control in system/tools, a thinking block, an is_error
  // tool_result, and a reserved-keyword marker line.
  const anyCache = fx.turns.some((t) => t.body.tools?.some((x) => x.cache_control));
  const anyThinking = fx.turns.some((t) => JSON.stringify(t.body).includes("\"thinking\""));
  const anyError = fx.turns.some((t) => JSON.stringify(t.body).includes("\"is_error\":true"));
  const anyOmitted = fx.turns.some((t) => JSON.stringify(t.body).includes("lines omitted]"));
  assert.ok(anyCache, "cache_control present");
  assert.ok(anyThinking, "thinking block present");
  assert.ok(anyError, "is_error tool_result present");
  assert.ok(anyOmitted, "reserved-keyword marker present");
});
