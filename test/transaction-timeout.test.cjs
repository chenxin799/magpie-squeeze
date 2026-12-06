// Regression tests for the P1 transaction + deadline fixes (middleware + hooks).
//
// Run: node --test test/transaction-timeout.test.cjs
//
// The middleware is an ESM module; this .cjs suite loads it through a dynamic import().
// Every test builds a request body, calls onRequest(body, ctx) once, and asserts on the
// (possibly restored) body. No network, no model calls. The hook tests need no sharp:
// duplicate-image omission runs without an encoder.
//
// Covered:
//   1. A throw after mutation (fault-injected via a throwing ctx.report) restores the
//      request byte-identical instead of leaving a half-rewritten body.
//   2. A middleware deadline (selfTimeoutMs: 0) passes the request through unchanged.
//   3. An already-aborted ctx.signal passes the request through unchanged.
//   4. A pathological body returns within a wall-clock bound instead of blocking.
//   5. replaceHistoryImages stops where the scan budget ends and keeps what it replaced:
//      scanMax exhaustion is a designed one-shot cap, not a transaction failure.
//   6. A history-image scan-budget exhaustion in the middleware does not roll back earlier
//      prune markers: the image verdict cancels image stages only, never text stages.
//   7. The async hook restores the request when its report throws after an omission.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Point the hook's on-disk image cache at a throwaway directory before the hook module is
// imported, so tests neither read nor write the user's real cache.
const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-test-cache-"));
process.env.XDG_CACHE_HOME = tempCacheDir;
test.after(() => new Promise((resolve) => fs.rm(tempCacheDir, { recursive: true, force: true }, resolve)));

const ROOT = path.resolve(__dirname, "..");
const MW = path.join(ROOT, "squeeze.middleware.js");
const IMAGES = path.join(ROOT, "squeeze.images.js");
const HOOKS = path.join(ROOT, "squeeze.hooks.js");
const METRICS = path.join(ROOT, "squeeze.metrics.js");

let onRequest, replaceHistoryImages, onHookRequest, M;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
  ({ replaceHistoryImages } = await import(pathToFileURL(IMAGES).href));
  ({ onRequest: onHookRequest } = await import(pathToFileURL(HOOKS).href));
  M = await import(pathToFileURL(METRICS).href);
});

const clone = (v) => JSON.parse(JSON.stringify(v));

// Anthropic request with one history tool result and a current one.
function anthWithTool(histText, curText) {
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
  };
}

// A report that throws on its first call only, then records the rest. The first call is the
// end-of-success metrics report (after all mutations); the second is the catch block's
// "skipped" report. This injects a fault after mutation without depending on stage internals.
function throwingReport(calls) {
  return () => {
    calls.push(1);
    if (calls.length === 1) throw new Error("report boom");
  };
}

// ---------------------------------------------------------------------------
// 1. Fault injection: a throw after mutation restores the request.
// ---------------------------------------------------------------------------

test("middleware: a throw after mutation restores the request byte-identical", () => {
  const text = "shared tool output\n" + "y".repeat(600);
  const body = anthWithTool(text, text);
  const original = clone(body);
  const calls = [];
  // No throw here: onRequest catches the report throw, restores, and returns undefined.
  const ret = onRequest(body, {
    protocol: "anthropic",
    options: { metrics: true },
    report: throwingReport(calls),
  });
  assert.equal(ret, undefined, "a failed request returns nothing (passthrough)");
  assert.equal(calls.length, 2, "report was called once in the metrics block and once in the catch");
  assert.deepEqual(body, original,
    "the dedupe replacement committed before the throw must be rolled back");
});

// ---------------------------------------------------------------------------
// 2-3. Deadline and cancellation.
// ---------------------------------------------------------------------------

test("middleware: selfTimeoutMs 0 passes the request through unchanged", () => {
  M.resetMetrics();
  const text = "shared tool output\n" + "y".repeat(600);
  const body = anthWithTool(text, text);
  const original = clone(body);
  const reports = [];
  const t0 = performance.now();
  const ret = onRequest(body, {
    protocol: "anthropic",
    options: { metrics: true, selfTimeoutMs: 0 },
    report: (...args) => reports.push(args),
  });
  const elapsed = performance.now() - t0;
  assert.equal(ret, body, "a timed-out request still returns the body");
  assert.ok(elapsed < 1000, `must return promptly, took ${elapsed}ms`);
  assert.deepEqual(body, original, "nothing may be rewritten once the deadline has passed");
  assert.deepEqual(reports, [["skipped", 0]], "the timeout is reported as skipped");
  assert.equal(M.getMetricsSnapshot().bySkipReason.timeout, 1, "skipReason is timeout");
});

test("middleware: an already-aborted ctx.signal passes the request through unchanged", () => {
  M.resetMetrics();
  const text = "shared tool output\n" + "y".repeat(600);
  const body = anthWithTool(text, text);
  const original = clone(body);
  const ac = new AbortController();
  ac.abort();
  const reports = [];
  onRequest(body, {
    protocol: "anthropic",
    options: { metrics: true },
    signal: ac.signal,
    report: (...args) => reports.push(args),
  });
  assert.deepEqual(body, original, "a cancelled request must not be rewritten");
  assert.deepEqual(reports, [["skipped", 0]], "the cancellation is reported as skipped");
  assert.equal(M.getMetricsSnapshot().bySkipReason.cancelled, 1, "skipReason is cancelled");
});

// ---------------------------------------------------------------------------
// 4. Pathological body: the middleware returns within the bound instead of blocking.
// ---------------------------------------------------------------------------

test("middleware: a pathological body returns within the bound instead of blocking", () => {
  const chunk = "tool output line\n" + "z".repeat(20000);
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < 30; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t" + i, name: "t", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: chunk }] });
  }
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t29", content: chunk }] });
  const body = { messages };
  const original = clone(body);
  const reports = [];
  const t0 = performance.now();
  onRequest(body, {
    protocol: "anthropic",
    options: { metrics: true, selfTimeoutMs: 1 },
    report: (...args) => reports.push(args),
  });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1500, `pathological body must return within the bound, took ${elapsed}ms`);
  assert.deepEqual(body, original, "the timed-out request must be byte-identical to the input");
  assert.deepEqual(reports, [["skipped", 0]], "the timeout is reported as skipped");
});

// ---------------------------------------------------------------------------
// 5. replaceHistoryImages: a scan-budget exhaustion stops the pass where it is.
// ---------------------------------------------------------------------------
// scanMax is the documented one-shot per-request character cap. Exhausting it is NOT the
// node-budget verdict that cancels the request's other image stages: the pass stops where
// the budget ends, keeps the replacements it already made, and reports no failure. (An
// all-or-nothing rollback was tried first and reverted: it broke the pinned oldest-first
// monotonicity — a replaced image reverted on the next turn — and the scanMax cap tests.)

// Five user turns, each carrying one 100-char base64 image. keep=1 leaves rows 0-3 eligible;
// scanMax 300 pays for three images (300 -> 200 -> 100 -> 0) and runs out before row 3.
function fiveImageBody() {
  const img = { type: "image_url", image_url: { url: "data:image/png;base64," + "ABCD".repeat(25) } };
  const messages = [];
  for (let i = 0; i < 5; i++) {
    messages.push({ role: "user", content: [{ type: "text", text: "prompt " + i }, clone(img)] });
  }
  return { messages };
}

test("replaceHistoryImages: scan-budget exhaustion stops the pass and keeps replacements", () => {
  const body = fiveImageBody();
  const state = { failed: false };
  const n = replaceHistoryImages(body, "chat", { historyImageKeepTurns: 1, scanMax: 300 }, null, state);
  assert.equal(n, 3, "three 100-char images fit the 300-char cap; the fourth row is unreached");
  assert.equal(state.failed, false, "a scanMax exhaustion is not a request-wide verdict");
  assert.equal(body.messages[0].content[1].text, "[historical image omitted]");
  assert.equal(body.messages[1].content[1].text, "[historical image omitted]");
  assert.equal(body.messages[2].content[1].text, "[historical image omitted]");
  assert.equal(body.messages[3].content[1].type, "image_url", "the unreached row keeps its image");
  assert.equal(body.messages[4].content[1].type, "image_url", "the kept turn stays intact");

  // Control: with the default budget the same body replaces all four eligible images.
  const body2 = fiveImageBody();
  assert.equal(replaceHistoryImages(body2, "chat", { historyImageKeepTurns: 1 }, null, { failed: false }), 4);
  assert.equal(body2.messages[0].content[1].text, "[historical image omitted]");
  assert.equal(body2.messages[4].content[1].type, "image_url", "the kept turn stays intact");
});

// ---------------------------------------------------------------------------
// 6. Middleware: a history-image scan budget does not roll back prune markers.
// ---------------------------------------------------------------------------

function imageBudgetBody() {
  // Canonical flat JSON envelopes, so the old tool results are prunable success evidence.
  const envelope = (tag) => JSON.stringify({ exit_code: 0, output: tag + "\n" + "x".repeat(5000) });
  const img = { type: "image_url", image_url: { url: "data:image/png;base64," + "ABCD".repeat(25) } };
  const call = (id) => ({ role: "assistant", tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }] });
  const result = (id) => ({ role: "tool", tool_call_id: id, content: envelope("out-" + id) });
  const userImg = (text) => ({ role: "user", content: [{ type: "text", text }, clone(img)] });
  return {
    messages: [
      userImg("go"), call("a"), result("a"),
      userImg("more"), call("b"), result("b"),
      userImg("more2"), call("c"), result("c"),
      userImg("more3"), call("d"), result("d"),
      userImg("continue"),
    ],
  };
}

test("middleware: a history-image scan budget does not roll back prune markers", () => {
  M.resetMetrics();
  const body = imageBudgetBody();
  const original = clone(body);
  const reports = [];
  const ret = onRequest(body, {
    protocol: "chat",
    options: {
      metrics: true,
      historyTrim: false,
      historyImageKeepTurns: 1,
      scanMax: 300,
      historyPrune: { triggerBytes: 1024, targetBytes: 512 },
    },
    report: (...args) => reports.push(args),
  });
  assert.equal(ret, body, "the request still returns the body");
  assert.notDeepEqual(body, original, "the request is rewritten, not restored");
  assert.match(JSON.stringify(body), /history pruned:/, "prune markers committed before the image stage survive");
  assert.equal(body.messages[0].content[1].text, "[historical image omitted]",
    "in-budget history images are still replaced");
  assert.equal(body.messages[9].content[1].type, "image_url",
    "the image past the scan budget keeps its original");
  assert.equal(reports[0][0], "ready", "the request reports ready, not skipped");
  assert.equal(M.getMetricsSnapshot().bySkipReason.none, 1, "skipReason is none: no abort happened");

  // Control: with the default image budget the same body is rewritten the same way.
  const body2 = imageBudgetBody();
  onRequest(body2, {
    protocol: "chat",
    options: {
      metrics: true,
      historyTrim: false,
      historyImageKeepTurns: 1,
      historyPrune: { triggerBytes: 1024, targetBytes: 512 },
    },
  });
  assert.notDeepEqual(body2, original, "without the image-budget failure the request is rewritten");
  assert.match(JSON.stringify(body2), /history pruned:/, "a prune marker lands in the control");
});

// ---------------------------------------------------------------------------
// 7. Hook: a throw after an omission restores the request.
// ---------------------------------------------------------------------------

test("hook: a throw after an omission restores the request byte-identical", async () => {
  const img = (data) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + data } });
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
  const body = { messages: [{ role: "user", content: [img(data), img(data)] }] };
  const original = clone(body);
  const calls = [];
  const ret = await onHookRequest(body, {
    protocol: "chat",
    options: {},
    report: () => {
      calls.push(1);
      if (calls.length === 1) throw new Error("report boom");
    },
  });
  assert.equal(ret, undefined, "a failed hook returns nothing (passthrough)");
  assert.equal(calls.length, 1, "the hook reports once; the catch must not call it again");
  assert.deepEqual(body, original, "the duplicate omission must be rolled back");
});
