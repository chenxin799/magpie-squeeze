// Regression tests for the 0.5.0 large-request performance fix.
//
// Run: node --test test/perf-large.test.cjs   (and `magpie-bun test` discovers it too)
//
// Guards the fix for "onRequest took too long on large requests":
//   * a >=1MB Responses / Anthropic body (with ~500KB base64 images) runs `onRequest` far under a
//     generous wall-clock bound, both with `metrics` on and off;
//   * the default (metrics off) path records nothing, and the `metrics` path no longer does two full
//     serialize+UTF-8 passes over a large body — it reports an `estimated` 0 instead;
//   * compression is unchanged (a duplicate tool output is still deduped) and the reference security
//     semantics still fail closed on a dangling locator, even inside a large body;
//   * the scan skip never changes a pin: a long base64 blob (no marker characters) is skipped, while a
//     long output that actually carries a reserved marker is still scanned and still pins its row.
//
// The wall-clock bound (1500ms) is intentionally loose so it never flakes on a slow machine; the real
// post-fix cost is single-digit milliseconds, so any regression back to the old O(bytes) double pass on
// a 1MB body would blow far past it once the body is measured on the moejs (no-Buffer) path this
// emulates, while leaving plenty of headroom for normal machines.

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

const TIME_BOUND_MS = 1500;

// Deterministic, valid-unpadded base64 filler ("ABCD" repeats cleanly, no '=' mid-string).
function b64(chars) {
  return "ABCD".repeat(Math.ceil(chars / 4)).slice(0, chars);
}
// Printable ASCII text filler with newlines, cheap to build and distinct per tag.
function text(tag, chars) {
  return (tag + " line value=42 path/src/x.js ok\n").repeat(Math.ceil(chars / 34)).slice(0, chars);
}

// A >=1MB Responses body: two ~500KB input images plus several large function_call_outputs.
function responsesLarge() {
  const img = (mime) => "data:" + mime + ";base64," + b64(500000);
  return {
    model: "codearts/deepseek",
    input: [
      { type: "message", role: "user", content: [
        { type: "input_text", text: "Please examine these screenshots and continue." },
        { type: "input_image", image_url: img("image/png") },
        { type: "input_image", image_url: img("image/jpeg") },
      ] },
      { type: "function_call", call_id: "c1", name: "read", arguments: JSON.stringify({ path: "src/a.js" }) },
      { type: "function_call_output", call_id: "c1", output: text("A", 150000) },
      { type: "function_call", call_id: "c2", name: "grep", arguments: JSON.stringify({ pattern: "foo" }) },
      { type: "function_call_output", call_id: "c2", output: text("B", 120000) },
      { type: "function_call", call_id: "c3", name: "bash", arguments: JSON.stringify({ cmd: "npm test" }) },
      { type: "function_call_output", call_id: "c3", output: text("C", 90000) },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
  };
}

// A >=1MB Anthropic body: two ~500KB base64 images plus large tool results.
function anthropicLarge() {
  const img = (mime) => ({ type: "image", source: { type: "base64", media_type: mime, data: b64(500000) } });
  return {
    model: "claude",
    system: "You are a careful coding agent.",
    tools: [{ name: "read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Look at these and continue." }, img("image/png"), img("image/jpeg")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "src/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text("R1", 200000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "grep", input: { q: "foo" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: text("R2", 150000) }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ],
  };
}

// Same deterministic long tool text used elsewhere, so the line delta can fire and dedupe.
function longTool(tag) {
  return Array.from({ length: 3000 }, (_, i) => `${tag} line ${i} value=${"x".repeat(8)}`).join("\n");
}

const clone = (v) => JSON.parse(JSON.stringify(v));

function timeOnRequest(build, proto, options) {
  const body = build();
  // Warm up once so first-call JIT/alloc does not count against the bound.
  onRequest(clone(body), { protocol: proto, options: { ...options } });
  const t0 = performance.now();
  onRequest(body, { protocol: proto, options: { ...options } });
  return performance.now() - t0;
}

function withSilencedLog(fn) {
  const real = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = real; }
}

// ---------------------------------------------------------------------------
// 1. Wall-clock bound: >=1MB bodies, metrics on and off, Responses and Anthropic
// ---------------------------------------------------------------------------

test("onRequest: 1MB+ Responses body stays far under the budget (metrics on and off)", () => {
  const bodies = [responsesLarge(), anthropicLarge()];
  for (const b of bodies) {
    assert.ok(M.measureWireBytes(b) > 1024 * 1024, "the test body must exceed 1MB");
  }
  for (const options of [{ metrics: true, metricsLog: true, cacheControl: "off" }, { metrics: false, cacheControl: "off" }]) {
    const ms = withSilencedLog(() => timeOnRequest(responsesLarge, "responses", options));
    assert.ok(ms < TIME_BOUND_MS, `Responses metrics=${options.metrics}: ${ms.toFixed(1)}ms must be < ${TIME_BOUND_MS}ms`);
  }
});

test("onRequest: 1MB+ Anthropic body stays far under the budget (metrics on and off)", () => {
  for (const options of [{ metrics: true, metricsLog: true, cacheControl: "off" }, { metrics: false, cacheControl: "off" }]) {
    const ms = withSilencedLog(() => timeOnRequest(anthropicLarge, "anthropic", options));
    assert.ok(ms < TIME_BOUND_MS, `Anthropic metrics=${options.metrics}: ${ms.toFixed(1)}ms must be < ${TIME_BOUND_MS}ms`);
  }
});

// ---------------------------------------------------------------------------
// 2. metrics accounting on a large body: estimated, not two full serialize passes
// ---------------------------------------------------------------------------

test("a large body with metrics on is marked estimated (0 bytes), not exactly measured", () => {
  M.resetMetrics();
  const logs = [];
  withSilencedLog(() => {
    const real = console.log;
    console.log = (msg) => logs.push(String(msg));
    try {
      onRequest(responsesLarge(), { protocol: "responses", options: { metrics: true, metricsLog: true, cacheControl: "off" } });
    } finally { console.log = real; }
  });
  const snap = M.getMetricsSnapshot();
  assert.equal(snap.calls, 1, "the call is still recorded");
  const entry = snap.recent[snap.recent.length - 1];
  assert.equal(entry.estimated, true, "large body is flagged estimated");
  assert.equal(entry.beforeBytes, 0, "no exact before measurement on a large body");
  assert.equal(entry.afterBytes, 0, "no exact after measurement on a large body");
  assert.equal(entry.savedBytes, null, "estimated saving is null, never a stage-hit count");
  assert.equal(entry.savingsPct, null, "no percentage without a measured saving");
  assert.equal(snap.totalSavedBytes, 0, "null is skipped, never summed");
  const line = logs.find((l) => l.startsWith("squeeze: metrics "));
  assert.ok(line, "a metrics line is emitted");
  assert.equal(JSON.parse(line.slice("squeeze: metrics ".length)).estimated, true, "log carries estimated");
});

test("metrics off on a large body performs no metrics work (shared snapshot stays empty)", () => {
  M.resetMetrics();
  withSilencedLog(() => onRequest(anthropicLarge(), { protocol: "anthropic", options: { cacheControl: "off" } }));
  assert.equal(M.getMetricsSnapshot().calls, 0, "default hot path records nothing");
});

// ---------------------------------------------------------------------------
// 3. Compression result is unchanged (equal or better): a duplicate tool output still dedupes
// ---------------------------------------------------------------------------

test("compression unchanged: a duplicate tool output is still deduped on the default path", () => {
  M.resetMetrics();
  const body = {
    system: "sys",
    tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: longTool("res") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: longTool("res") }] },
    ],
  };
  const before = M.measureWireBytes(body);
  withSilencedLog(() => onRequest(body, { protocol: "anthropic", options: { metrics: true, historyPrune: false } }));
  const after = M.measureWireBytes(body);
  assert.ok(after < before, "the duplicate turn must shrink");
  assert.ok(M.getMetricsSnapshot().byStage.toolDedupe >= 1, "toolDedupe stage fired");
});

// ---------------------------------------------------------------------------
// 4. Security semantics: fail closed even inside a large body
// ---------------------------------------------------------------------------

test("safety unchanged: a dangling reference in a 1MB+ body still passes the whole request through", () => {
  // A current-turn locator pointing at message 99 (which does not exist) must fail closed: historyPrune
  // throws PRUNE_PASS and onRequest leaves the body byte-for-byte unchanged, no partial rewrites.
  const body = anthropicLarge();
  body.messages[body.messages.length - 1] = {
    role: "user",
    content: [{ type: "text", text: "[identical to message 99 text 1, 5 chars omitted]" }],
  };
  const before = JSON.stringify(body);
  const logs = [];
  withSilencedLog(() => {
    const real = console.log;
    console.log = (msg) => logs.push(String(msg));
    try {
      onRequest(body, { protocol: "anthropic", options: { metricsLog: true, metrics: true, historyPrune: true } });
    } finally { console.log = real; }
  });
  assert.equal(JSON.stringify(body), before, "body untouched on a fail-closed pass-through");
  const line = logs.find((l) => l.startsWith("squeeze: metrics "));
  assert.ok(line, "a metrics line is emitted for the pass-through");
  assert.equal(JSON.parse(line.slice("squeeze: metrics ".length)).skipReason, "prune_pass", "reason is prune_pass");
});

test("scan skip never changes a pin: a marker-bearing long blob is still detected and pinned", () => {
  // The scan pre-scan (SCAN_GATE) skips only strings that cannot contain any marker. This guards the
  // exact regression that first broke it: a long ASCII blob carrying a *non-bracketed* reserved
  // fragment ("lines omitted]" has no "[") must still be detected. Under strict pinMode that pins
  // its field (the 0.4.3 rule); under the loose default a bare omission note pins nothing, so the
  // scan running is proven instead by a lossy marker in the same long blob, which pins in both modes.
  // A pure base64 blob (no marker characters, so safely skipped) pins nothing and never throws.
  const { preparePrune } = require(path.join(ROOT, "squeeze.prune.js"));
  const mk = (content) => ({
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "A", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "A", is_error: false, content }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] },
    ],
  });
  // Pure base64, longer than the 4096 skip threshold, with none of the gate characters.
  const plainBlob = b64(16000);
  const gPlain = preparePrune(mk(plainBlob), "anthropic", { triggerBytes: 4096 });
  assert.equal(gPlain.pinnedFields.size, 0, "a markerless base64 blob pins nothing");
  assert.equal(gPlain.hasReference, false, "a markerless base64 blob names no reference");

  // Same long blob plus a non-bracketed marker: strict mode must still scan it and pin its carrier
  // field, while loose mode (default) no longer pins a bare omission note. A lossy marker in the
  // same blob proves the scan still runs and pins under loose too.
  const markerBlob = b64(16000) + "\nlines omitted]";
  assert.ok(markerBlob.length > 4096 && markerBlob.indexOf("[") === -1, "the blob is long and has no '['");
  const gStrict = preparePrune(mk(markerBlob), "anthropic", { triggerBytes: 4096, pinMode: "strict" });
  assert.equal(gStrict.pinnedFields.size, 1, "strict: the marker-bearing long blob is detected and its field pinned");
  const gLoose = preparePrune(mk(markerBlob), "anthropic", { triggerBytes: 4096 });
  assert.equal(gLoose.pinnedFields.size, 0, "loose: a bare omission note no longer pins its field");
  const lossyBlob = b64(16000) + "\n[history pruned: 5 chars]";
  const gLossy = preparePrune(mk(lossyBlob), "anthropic", { triggerBytes: 4096 });
  assert.equal(gLossy.pinnedFields.size, 1, "loose: a lossy marker in a long blob is still detected and pinned");
});

test("the tail watermark's UTF-8 count stops at its threshold on a 1MB+ body", () => {
  // The watermark is counted inside the shared preflight walk, which is already budgeted. It must not
  // add a second pass over a large message array: counting saturates at the threshold, so a body whose
  // message text is far above it costs only the strings needed to reach the threshold.
  const { preparePrune } = require(path.join(ROOT, "squeeze.prune.js"));
  const body = anthropicLarge();
  body.messages[body.messages.length - 1].content.push({ type: "text", text: "tail",
    cache_control: { type: "ephemeral" } });
  const raw = { triggerBytes: 200000, targetBytes: 100000 };
  const full = preparePrune(body, "anthropic", { ...raw, scanMax: 8388608 });
  assert.equal(full.msgBytes, 200000, "the count saturates at the 200000-byte threshold");
  assert.equal(full.tailBypassed, true, "the breakpoint on the last row is the rolling tail and peels");
  // Timing: the counted pass stays in the same order as the uncounted one (it only short-circuits).
  const time = (opts) => {
    preparePrune(clone(body), "anthropic", opts);
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) preparePrune(clone(body), "anthropic", opts);
    return (performance.now() - t0) / 5;
  };
  const counted = time({ ...raw, scanMax: 8388608 });
  const uncounted = time({ ...raw, scanMax: 8388608, tailCacheControl: "bypass" });
  assert.ok(counted < TIME_BOUND_MS, `counted preflight: ${counted.toFixed(1)}ms < ${TIME_BOUND_MS}ms`);
  assert.ok(counted < uncounted + 60,
    `counting adds no full extra pass (${counted.toFixed(1)}ms counted vs ${uncounted.toFixed(1)}ms uncounted)`);
});
