// 0.5.0 security gate: Anthropic multi-tool_result load check (220/235/250 KB) + a multi-call
// scaling ladder that guards the O(n) pairing/supersede rewrite in squeeze.inputs.js.
//
// Run: node --test test/multitool-perf.test.cjs   (bun test also discovers it)
//
// Why a scaling ladder: pairing tool calls to results used to be `for each call { scan every result }`,
// i.e. O(calls × results). On a request carrying hundreds of parallel tool_use/tool_result blocks that
// turned the synchronous onRequest into a quadratic stall. The fix (per-id cursors + a single index of
// successful full Read/Write evidence per path) keeps the exact same pairing and supersede selection
// but in O(n log n). These gates are intentionally loose wall-clock bounds — a wrong machine is slow,
// not non-linear — chosen so the current single-digit-millisecond cost clears them with wide headroom
// while a regression back to the quadratic pass (hundreds of ms at these counts) fails loudly.
//
// Correctness is checked too: the ladder must pair distinct ids correctly and still supersede a write
// and pin its evidence, so the speedup never trades away safety semantics.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const MW = path.join(ROOT, "squeeze.middleware.js");
const INPUTS = path.join(ROOT, "squeeze.inputs.js");
const METRICS = path.join(ROOT, "squeeze.metrics.js");
const PRUNE = path.join(ROOT, "squeeze.prune.js");

let onRequest, pruneToolInputs, preparePrune, planPrune, M;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
  ({ pruneToolInputs } = await import(pathToFileURL(INPUTS).href));
  ({ preparePrune, planPrune } = await import(pathToFileURL(PRUNE).href));
  M = await import(pathToFileURL(METRICS).href);
});

const clone = (v) => JSON.parse(JSON.stringify(v));

// Cheap alphanumeric filler, distinct per tag; used to grow tool results to a target size.
function filler(tag, n) {
  const s = (tag + "abcdefghij").repeat(Math.ceil((n + 12) / 12));
  return s.slice(0, n);
}

// 0.5.0 AC-G2: the load body must be one historyPrune can actually rewrite, not just time. A single
// exchange (one assistant tool_use row + one user tool_result row) is never prunable: prune only fires
// on completed windows strictly older than the latest complete turn, and a whole-request trip below
// `minFieldBytes` leaves only ~1.3 KB per result at this wire size, under historyPrune's 4096 floor.
// So the body carries TURNS parallel exchanges of BLOCKS pairs each, `per` chars per result, with an
// explicit Anthropic success signal (`is_error: false`), then a current turn. That puts ≥ 200 KB of
// old successful tool text in front of the prune trigger (triggerBytes 200000 / targetBytes 100000)
// while each result still clears the 4096-byte field floor. Every pair reads a *different* path: the
// identical-target case is stale-snapshot folding's, and folding those first would consume the bytes
// historyPrune is meant to be exercised on.
const TURNS = 5;
const BLOCKS = 8;
function multiTurnBody(per) {
  const messages = [{ role: "user", content: [{ type: "text", text: "go" }] }];
  let id = 0;
  for (let t = 0; t < TURNS; t++) {
    const tu = [], tr = [];
    for (let i = 0; i < BLOCKS; i++) {
      const bid = "c" + id++;
      tu.push({ type: "tool_use", id: bid, name: "read", input: { path: "src/f" + bid + ".js" } });
      tr.push({ type: "tool_result", tool_use_id: bid, content: filler("r" + bid + "_", per), is_error: false });
    }
    messages.push({ role: "assistant", content: tu });
    messages.push({ role: "user", content: tr });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "continue" }] });
  return {
    model: "claude", system: "s", tools: [{ name: "read", input_schema: { type: "object" } }],
    messages,
  };
}

// Binary-search `per` so the body lands as close under `target` wire bytes as possible.
function perForWireBytes(target) {
  let lo = 0, hi = target, best = 0;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) >> 1;
    if (M.measureWireBytes(multiTurnBody(mid)) <= target) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

// Count the historyPrune markers actually written into the returned body, so the stage count in the
// metrics snapshot is checked against the payload and not only against itself.
function countPruneMarkers(body) {
  let n = 0;
  for (const row of body.messages) {
    if (!Array.isArray(row.content)) continue;
    for (const b of row.content) {
      if (b && b.type === "tool_result" && typeof b.content === "string"
        && b.content.startsWith("[history pruned:")) n++;
    }
  }
  return n;
}

function withSilencedLog(fn) {
  const real = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = real; }
}

// Best-of-several mean over `reps` calls; one warm-up call is discarded first.
function timeIt(fn, reps) {
  fn();
  let best = Infinity;
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) fn();
    const d = (performance.now() - t0) / reps;
    if (d < best) best = d;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 1. 220 / 235 / 250 KB Anthropic multi-tool_result load check
// ---------------------------------------------------------------------------

const LOAD_MS_BOUND = 1000;

test("220/235/250 KB Anthropic multi-tool_result bodies run under the sync budget (metrics on and off)", () => {
  for (const target of [220000, 235000, 250000]) {
    const per = perForWireBytes(target);
    const build = () => multiTurnBody(per);
    // Sanity: the body really is in the requested size band.
    const wire = M.measureWireBytes(build());
    assert.ok(wire > 200 * 1024 && wire <= 260 * 1024, `${target}: wire ${wire} within 220-250KB band`);

    for (const options of [{ metrics: true, cacheControl: "off" }, { cacheControl: "off" }]) {
      const ms = withSilencedLog(() => timeIt(
        () => onRequest(clone(build()), { protocol: "anthropic", options: { ...options } }), 4));
      assert.ok(ms < LOAD_MS_BOUND, `${target}B metrics=${!!options.metrics}: ${ms.toFixed(1)}ms < ${LOAD_MS_BOUND}ms`);
    }
  }
});

// 0.5.0 AC-G2: the gate above only proved the pass was fast — the stage counters were 0 and the body
// came back byte-identical (an empty run). This checks the load body actually exercises historyPrune
// on every size tier: the snapshot must report a rewrite, the body must shrink, and the markers the
// stage claims must be in the payload. The original timing assertions stay as they are.
test("220/235/250 KB bodies actually trigger historyPrune (write happens, bytes drop)", () => {
  for (const target of [220000, 235000, 250000]) {
    const per = perForWireBytes(target);
    const body = multiTurnBody(per);
    const wire = M.measureWireBytes(body);
    M.resetMetrics();
    const out = withSilencedLog(() => onRequest(clone(body), {
      protocol: "anthropic", options: { metrics: true, cacheControl: "off" },
    }));
    const snap = M.getMetricsSnapshot();
    assert.equal(snap.calls, 1, `${target}: one metrics entry recorded`);
    const entry = snap.recent[0];
    const stages = entry.stages || {};
    const prunedFields = (stages.historyPrune || 0) + (stages.inputPrune || 0);
    assert.ok(prunedFields > 0,
      `${target}: a prune stage fired (historyPrune=${stages.historyPrune || 0} inputPrune=${stages.inputPrune || 0})`);
    assert.notEqual(entry.skipReason, "no_savings", `${target}: not an empty run (skipReason ${entry.skipReason})`);
    assert.ok(entry.afterBytes < entry.beforeBytes,
      `${target}: bytes dropped ${entry.beforeBytes} -> ${entry.afterBytes}`);
    assert.equal(entry.beforeBytes, wire, `${target}: before reflects the body as sent`);
    // The reported savings are real: the returned body is genuinely shorter and holds the markers.
    const after = M.measureWireBytes(out);
    assert.equal(after, entry.afterBytes, `${target}: reported after matches the rewritten body`);
    assert.equal(countPruneMarkers(out), stages.historyPrune || 0,
      `${target}: every reported historyPrune marker is in the payload`);
    assert.equal(out.messages.length, body.messages.length, `${target}: row count unchanged`);
  }
});

// ---------------------------------------------------------------------------
// 2. Scaling ladder: pairing + supersede stay linear (guard the O(n²) regression)
// ---------------------------------------------------------------------------

// Pairing-only body: one assistant row with N tool_use, one user row with N tool_result, then current.
// Passing guard=null into pruneToolInputs exercises collectCalls + pairCalls without the prune guard's
// node budget, so it isolates the pairing cost that used to be O(N²).
function pairingBody(n) {
  const tu = [], tr = [];
  for (let i = 0; i < n; i++) {
    const id = "t" + i;
    tu.push({ type: "tool_use", id, name: "read", input: { path: "s" } });
    tr.push({ type: "tool_result", tool_use_id: id, content: "ok" });
  }
  return {
    model: "claude", system: "s", tools: [],
    messages: [
      { role: "user", content: [{ type: "text", text: "g" }] },
      { role: "assistant", content: tu },
      { role: "user", content: tr },
      { role: "user", content: [{ type: "text", text: "g2" }] },
    ],
  };
}

// N distinctive Write calls (so nothing supersedes), each paired with a successful result, then a
// current turn. Isolates the supersede evidence search that used to scan every call per write.
function writeHeavyBody(n) {
  const m = [{ role: "user", content: "go" }];
  for (let i = 0; i < n; i++) {
    const id = "w" + i;
    m.push({ role: "assistant", content: [{ type: "tool_use", id, name: "Write", input: { file_path: "/f" + i + ".js", content: "x".repeat(50) } }] });
    m.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
  }
  m.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  m.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "done" }] });
  return { model: "claude", system: "s", tools: [], messages: m };
}

// Current post-fix cost is ~10ms (pairing @8000) and ~18ms (supersede @2000); the pre-fix quadratic was
// ~600ms and ~1100ms respectively. These bounds sit far above the fix and far below the regression.
const PAIR_MS_BOUND = 250;
const WRITE_MS_BOUND = 400;

test("pairing cost stays linear: 8000 parallel tool calls pair under the bound", () => {
  const ms = timeIt(() => pruneToolInputs(pairingBody(8000), "anthropic", {}, null), 2);
  assert.ok(ms < PAIR_MS_BOUND, `pairing 8000 calls: ${ms.toFixed(1)}ms < ${PAIR_MS_BOUND}ms`);
});

test("supersede evidence search stays linear: 2000 distinct writes under the bound", () => {
  const ms = timeIt(() => pruneToolInputs(writeHeavyBody(2000), "anthropic", {}, null), 2);
  assert.ok(ms < WRITE_MS_BOUND, `supersede 2000 writes: ${ms.toFixed(1)}ms < ${WRITE_MS_BOUND}ms`);
});

// ---------------------------------------------------------------------------
// 3. The ladder never trades away safety semantics
// ---------------------------------------------------------------------------

test("pairing by id is still exact: each call pairs with its own later result", () => {
  // Distinct ids; pruneToolInputs must correctly associate each result so a later full Read on the
  // same path still supersedes the earlier Write. If pairing broke, no supersede would fire.
  const body = {
    model: "claude", system: "s", tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [
        { type: "tool_use", id: "w0", name: "Write", input: { file_path: "/a.js", content: "z".repeat(4000) } },
        { type: "tool_use", id: "x0", name: "Read", input: { file_path: "/other.js" } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "x0", content: "other" },
        { type: "tool_result", tool_use_id: "w0", content: "ok" },
      ] },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "FULL " + "z".repeat(4000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "done" }] },
    ],
  };
  const n = pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(n, 1, "the write is superseded by the later full Read on the same path");
  assert.match(body.messages[1].content[0].input.content, /^\[input pruned: 4000 chars of "Write" on "a\.js" superseded by message \d+\]$/);
});

test("supersede still pins its evidence row (narrowed protection is not weakened)", () => {
  const body = {
    model: "claude", system: "s", tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "w0", name: "Write", input: { file_path: "/a.js", content: "z".repeat(3000) } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "w0", content: "ok" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "y".repeat(3000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b2", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b2", content: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "cur" }] },
    ],
  };
  const guard = preparePrune(body, "anthropic", { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 });
  assert.equal(pruneToolInputs(body, "anthropic", {}, guard), 1, "write pruned");
  // Read call row is 3, its result row is 4; both pinned from historyPrune.
  assert.ok(guard.pinnedRows.has(3) && guard.pinnedRows.has(4), "superseding evidence rows pinned");
  const plan = planPrune(body.messages, "anthropic", guard);
  assert.equal(plan.some((p) => p.obj === body.messages[4].content[0]), false, "pinned evidence not pruned");
});
