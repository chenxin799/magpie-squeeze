// Request-level security observability for onRequest + squeeze.metrics.js.
//
// Run: node --test test/security-obs.test.cjs   (bun test also discovers it)
//
// Contract under test:
//   - The single `squeeze: metrics {...}` line is emitted only when `metricsLog` (or `debug`) is set;
//     `metrics:true` alone records to the in-memory snapshot with NO console output (no per-request
//     noise). The default hot path (no metrics options) records nothing and prints nothing.
//   - The line carries ONLY: protocol, beforeBytes/afterBytes or `estimated`, structural counts
//     (messages / toolCalls / toolResults / inputPrune), stage timings (preparePrune / inputPrune /
//     onRequest) and skipReason. It never carries prompt text, tool arguments, tool result content or
//     keys — a zero-PII guarantee checked against the serialized line and the snapshot.
//   - The structural counts and timings are whitelisted and narrowed in the collector; a caller that
//     passes forbidden fields cannot get them into a summary.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const MW = path.join(ROOT, "squeeze.middleware.js");
const METRICS = path.join(ROOT, "squeeze.metrics.js");

let onRequest, M;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
  M = await import(pathToFileURL(METRICS).href);
});

const clone = (v) => JSON.parse(JSON.stringify(v));

function captureLogs(fn) {
  const logs = [];
  const real = console.log;
  console.log = (msg) => logs.push(String(msg));
  try { fn(); } finally { console.log = real; }
  return logs;
}

const SECRET_PROMPT = "SECRET-PROMPT-do-not-leak";
const SECRET_ARG = "SECRET-TOOLARG-do-not-leak";
const SECRET_RESULT = "SECRET-TOOLRESULT-do-not-leak";

// Anthropic body with a known shape: 2 tool_use + 2 tool_result blocks across two turns, then a
// current turn. Results are tiny (nothing to prune), so counts are exact and stable.
function knownBody() {
  return {
    model: "claude",
    system: "sys",
    tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: [{ type: "text", text: SECRET_PROMPT }] },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "read", input: { path: SECRET_ARG } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: SECRET_RESULT }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "read", input: { path: SECRET_ARG } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: SECRET_RESULT }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ],
  };
}

function metricLines(logs) {
  return logs.filter((l) => l.startsWith("squeeze: metrics "));
}

// ---------------------------------------------------------------------------
// 1. Emission control: metricsLog gates the line; metrics alone is silent
// ---------------------------------------------------------------------------

test("metricsLog off: metrics:true records to the snapshot but prints nothing", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(),
    { protocol: "anthropic", options: { metrics: true } }));
  assert.equal(metricLines(logs).length, 0, "no metrics line without metricsLog/debug");
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 1, "still recorded in the in-memory snapshot");
  const entry = snap.recent[snap.recent.length - 1];
  assert.ok(entry.counts && typeof entry.counts === "object", "counts recorded");
  assert.ok(entry.timing && typeof entry.timing === "object", "timing recorded");
});

test("default hot path (no metrics options): records nothing, prints nothing", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(), { protocol: "anthropic", options: {} }));
  assert.equal(logs.length, 0, "silent");
  assert.equal(M.getMetricsSnapshot().calls, 0, "nothing recorded");
});

test("metricsLog:true emits exactly one `squeeze: metrics` line and no other noise", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(),
    { protocol: "anthropic", options: { metricsLog: true } }));
  assert.equal(metricLines(logs).length, 1, "exactly one metrics line");
  assert.equal(logs.length, 1, "no other console.log output");
});

test("debug also emits the observability line", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(), { protocol: "anthropic", options: { debug: true } }));
  assert.ok(metricLines(logs).length >= 1, "debug emits a metrics line");
});

// ---------------------------------------------------------------------------
// 2. Line contents: protocol / bytes-or-estimated / counts / timing / skipReason only
// ---------------------------------------------------------------------------

test("the line carries structural counts and timings for the known body", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(),
    { protocol: "anthropic", options: { metrics: true, metricsLog: true } }));
  const line = metricLines(logs)[0];
  const payload = JSON.parse(line.slice("squeeze: metrics ".length));
  assert.equal(payload.protocol, "anthropic");
  // Exact bytes below the 256KB gate.
  assert.ok(payload.beforeBytes > 0 && payload.afterBytes > 0);
  assert.equal(payload.estimated, undefined, "below the gate => not estimated");
  // Structural counts: 6 messages, 2 tool_use calls, 2 tool_result blocks, 0 input fields pruned.
  assert.deepEqual(payload.counts, { messages: 6, toolCalls: 2, toolResults: 2, inputPrune: 0 });
  assert.equal(payload.skipReason, "no_savings");
  // Timing shape: three finite, non-negative millisecond values.
  assert.deepEqual(Object.keys(payload.timing).sort(), ["inputPruneMs", "onRequestMs", "preparePruneMs"]);
  for (const v of Object.values(payload.timing)) {
    assert.equal(typeof v, "number");
    assert.ok(Number.isFinite(v) && v >= 0, "timing is finite and non-negative");
  }
});

test("inputPrune count reflects the fields actually pruned (superseded write)", () => {
  M.resetMetrics();
  const HUGE = "x".repeat(4000);
  const body = {
    model: "claude", system: "s", tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "w0", name: "Write", input: { file_path: "/a.js", content: HUGE } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "w0", content: "ok" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "FULL " + HUGE }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b2", name: "bash", input: { command: "echo" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b2", content: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "cur" }] },
    ],
  };
  const logs = captureLogs(() => onRequest(body,
    { protocol: "anthropic", options: { metrics: true, metricsLog: true, historyPrune: { triggerBytes: 100000 } } }));
  const payload = JSON.parse(metricLines(logs)[0].slice("squeeze: metrics ".length));
  assert.ok(payload.counts.inputPrune >= 1, "superseded write counted");
  assert.equal(payload.counts.inputPrune, payload.stages.inputPrune, "counts.inputPrune mirrors the stage");
});

// ---------------------------------------------------------------------------
// 3. Zero-PII: no prompt / tool argument / tool result / key in line or snapshot
// ---------------------------------------------------------------------------

test("zero-PII: the line and the snapshot never contain prompt, tool arg or tool result text", () => {
  M.resetMetrics();
  const logs = captureLogs(() => onRequest(knownBody(),
    { protocol: "anthropic", options: { metrics: true, metricsLog: true } }));
  const line = metricLines(logs).join("\n");
  const snapJson = JSON.stringify(M.getMetricsSnapshot());
  for (const secret of [SECRET_PROMPT, SECRET_ARG, SECRET_RESULT]) {
    assert.ok(!line.includes(secret), "no secret/PII in the log line");
    assert.ok(!snapJson.includes(secret), "no secret/PII in the snapshot");
  }
});

test("collector drops forbidden fields even when a caller mis-passes them", () => {
  M.resetMetrics();
  M.recordMetrics({
    protocol: "anthropic", beforeBytes: 10, afterBytes: 5, savedBytes: 5,
    counts: { messages: 3, toolCalls: 1, toolResults: 1, inputPrune: 0, prompt: SECRET_PROMPT, secret: SECRET_RESULT },
    timing: { onRequestMs: 1.2, preparePruneMs: 0.3, inputPruneMs: 0.1, prompt: SECRET_PROMPT },
  });
  const entry = M.getMetricsSnapshot().recent[0];
  assert.deepEqual(Object.keys(entry.counts).sort(), ["inputPrune", "messages", "toolCalls", "toolResults"]);
  assert.deepEqual(Object.keys(entry.timing).sort(), ["inputPruneMs", "onRequestMs", "preparePruneMs"]);
  const serialized = JSON.stringify(M.getMetricsSnapshot());
  assert.ok(!serialized.includes(SECRET_PROMPT) && !serialized.includes(SECRET_RESULT), "no leaked text");
});

// ---------------------------------------------------------------------------
// 4. Backward compatibility: a bytes-only record keeps the old compact key set
// ---------------------------------------------------------------------------

test("snapshot copies counts and timing instead of exposing collector state", () => {
  M.resetMetrics();
  M.recordMetrics({ protocol: "anthropic", beforeBytes: 10, afterBytes: 10, savedBytes: 0,
    counts: { messages: 2, toolCalls: 1, toolResults: 1, inputPrune: 0 },
    timing: { onRequestMs: 1, preparePruneMs: 0.2, inputPruneMs: 0.1 } });
  const snapshot = M.getMetricsSnapshot();
  snapshot.recent[0].counts.messages = 999;
  snapshot.recent[0].timing.onRequestMs = 999;
  const fresh = M.getMetricsSnapshot().recent[0];
  assert.equal(fresh.counts.messages, 2);
  assert.equal(fresh.timing.onRequestMs, 1);
});

test("a record without counts/timing keeps the original compact key set", () => {
  M.resetMetrics();
  M.recordMetrics({ protocol: "chat", beforeBytes: 100, afterBytes: 80, savedBytes: 20, skipReason: "none" });
  const entry = M.getMetricsSnapshot().recent[0];
  assert.deepEqual(Object.keys(entry).sort(),
    ["afterBytes", "beforeBytes", "protocol", "rewritten", "savedBytes", "savingsPct", "skipReason", "stages", "ts"]);
  assert.equal(entry.counts, undefined);
  assert.equal(entry.timing, undefined);
});
