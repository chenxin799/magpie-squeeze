// Tests for the pre-send egress gate (squeeze.egress.js).
//
// Run: node --test test/egress-gate.test.mjs
//
// Covers:
//   - option resolution (off by default; only an explicit true / enabled object
//     turns it on; clamping; garbage fails safe to off),
//   - the line/retain formula (defaults and a demo window),
//   - evaluation (below/above the line, the usage-anchor slot, unmeasurable
//     requests, missing tool-text measurement),
//   - the gate-adjusted prune value (unchanged when unfired or already met;
//     lowered trigger/target with the configured batch size preserved),
//   - middleware integration (gate fires and prunes earlier than the fixed
//     200k trigger; below the line the request is byte-identical; the gate is
//     inert with historyPrune:false; a non-tool-dominated request is still
//     sent; the safe preset keeps the gate off),
//   - replay on the plugin's own 8-turn fixture (default unchanged at
//     82.18%; gate + historyTrim:false at 54.01% vs the 47.94% baseline).

import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { onRequest } from "../squeeze.middleware.js";
import {
  resolveEgressOptions, egressLine, egressRetainChars,
  evaluateEgressGate, gatePruneValue,
} from "../squeeze.egress.js";
import { applyPreset } from "../squeeze.presets.js";
import { measureWireBytes, resetMetrics, getMetricsSnapshot } from "../squeeze.metrics.js";
import { runReplay } from "../scripts/replay.mjs";

const clone = (v) => JSON.parse(JSON.stringify(v));
const FIXTURE = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "sanitized-session.json");

const DEMO = { enabled: true, windowChars: 120000 }; // line 87,600; retain 24,000

// --- option resolution -----------------------------------------------------

test("egress: off by default; only an explicit on enables it", () => {
  for (const v of [undefined, false, null, 0, "true", { enabled: false }, { enabled: "yes" }]) {
    assert.equal(resolveEgressOptions(v).enabled, false, JSON.stringify(v));
  }
  assert.equal(resolveEgressOptions(true).enabled, true);
  assert.equal(resolveEgressOptions({ enabled: true }).enabled, true);
  assert.equal(resolveEgressOptions(true).windowChars, 1048576);
});

test("egress: values are clamped, garbage falls back to defaults", () => {
  const o = resolveEgressOptions({ enabled: true, windowChars: 10, contextRatio: 5,
    outputBudgetChars: -1, retainRatio: -2, charsPerToken: 0 });
  assert.equal(o.windowChars, 1024);
  assert.equal(o.contextRatio, 1);
  assert.equal(o.outputBudgetChars, 0);
  assert.equal(o.retainRatio, 0);
  assert.equal(o.charsPerToken, 3.5);
  assert.equal(resolveEgressOptions({ enabled: true, windowChars: 120000 }).outputBudgetChars, null);
});

// --- line / retain formula -------------------------------------------------

test("egress: line = min(0.8W, W - outputBudget - 0.02W); retain = 0.2W", () => {
  // Defaults: min(838,861, 1,048,576 - 262,144 - 20,972) = 765,460; retain 209,715.
  assert.equal(egressLine({ windowChars: 1048576, contextRatio: 0.8, outputBudgetChars: null }), 765460);
  assert.equal(egressRetainChars({ windowChars: 1048576, retainRatio: 0.2 }), 209715);
  // Demo window: min(96,000, 120,000 - 30,000 - 2,400) = 87,600; retain 24,000.
  assert.equal(egressLine(DEMO), 87600);
  assert.equal(egressRetainChars(DEMO), 24000);
  // An explicit large output budget makes line B the binding one.
  assert.equal(egressLine({ windowChars: 100000, contextRatio: 0.8, outputBudgetChars: 30000 }), 68000);
});

// --- evaluation ------------------------------------------------------------

test("egress: below the line it does not fire; above it, retain converts to tool text", () => {
  const below = evaluateEgressGate({ measuredChars: 50000, toolTextChars: 40000, options: DEMO });
  assert.equal(below.fired, false);
  assert.equal(below.reason, "below-line");
  assert.equal(below.projectedChars, 50000);
  // measured 130,000, tool text 100,000 -> non-tool 30,000 > retain 24,000:
  // the retain floor is already consumed by the non-tool share.
  const over = evaluateEgressGate({ measuredChars: 130000, toolTextChars: 100000, options: DEMO });
  assert.equal(over.fired, true);
  assert.equal(over.nonToolChars, 30000);
  assert.equal(over.retainToolChars, 0);
  // measured 130,000, tool text 120,000 -> non-tool 10,000, retain tool 14,000.
  const partial = evaluateEgressGate({ measuredChars: 130000, toolTextChars: 120000, options: DEMO });
  assert.equal(partial.fired, true);
  assert.equal(partial.nonToolChars, 10000);
  assert.equal(partial.retainToolChars, 14000);
});

test("egress: the usage anchor raises the projection; without one it is the measured size", () => {
  // No host supplies usage today; the slot is dormant until one does.
  const anchored = evaluateEgressGate({ measuredChars: 50000, toolTextChars: 40000,
    lastPromptTokens: 40000, options: DEMO });
  assert.equal(anchored.anchorChars, 140000); // 40,000 tokens x 3.5 chars/token
  assert.equal(anchored.projectedChars, 140000);
  assert.equal(anchored.fired, true);
  const unanchored = evaluateEgressGate({ measuredChars: 50000, toolTextChars: 40000, options: DEMO });
  assert.equal(unanchored.anchorChars, null);
  assert.equal(unanchored.projectedChars, 50000);
});

test("egress: unmeasurable requests and failed tool-text walks do not fire", () => {
  assert.equal(evaluateEgressGate({ measuredChars: 0, toolTextChars: 100000, options: DEMO }).fired, false);
  assert.equal(evaluateEgressGate({ measuredChars: 0, toolTextChars: 100000, options: DEMO }).reason, "unmeasurable");
  const noTool = evaluateEgressGate({ measuredChars: 130000, toolTextChars: null, options: DEMO });
  assert.equal(noTool.fired, false);
  assert.equal(noTool.reason, "no-tool-text");
  assert.equal(evaluateEgressGate({ measuredChars: 130000, toolTextChars: 100000, options: false }).fired, false);
});

// --- gate-adjusted prune value ---------------------------------------------

test("egress: gatePruneValue leaves the value alone unless the floor binds", () => {
  const gate = evaluateEgressGate({ measuredChars: 130000, toolTextChars: 120000, options: DEMO });
  assert.equal(gate.fired, true);
  assert.equal(gate.retainToolChars, 14000);
  // Unfired gate: the exact input object back.
  const off = evaluateEgressGate({ measuredChars: 50000, toolTextChars: 40000, options: DEMO });
  assert.equal(gatePruneValue(true, off), true);
  // Retain floor above the configured trigger: normal compaction already goes lower.
  // Window 2,000,000: line 1,460,000, retain 400,000; non-tool 50,000 -> retain tool 350,000.
  const loose = evaluateEgressGate({ measuredChars: 1500000, toolTextChars: 1450000,
    options: { enabled: true, windowChars: 2000000 } });
  assert.equal(loose.fired, true);
  assert.ok(loose.retainToolChars >= 200000);
  assert.equal(gatePruneValue(true, loose), true);
  // Floor binds: trigger/target lowered, configured batch size preserved.
  const adjusted = gatePruneValue(true, gate);
  assert.equal(adjusted.triggerBytes, 14000);
  assert.equal(adjusted.targetBytes, 14000);
  assert.equal(adjusted.batchBytes, 100000); // default trigger-target, not recomputed to 1
  const explicit = gatePruneValue({ triggerBytes: 200000, targetBytes: 100000, batchBytes: 50000 }, gate);
  assert.equal(explicit.batchBytes, 50000);
  assert.equal(explicit.triggerBytes, 14000);
  // Extra keys (e.g. protocols) survive the adjustment.
  const withProto = gatePruneValue({ protocols: ["anthropic"] }, gate);
  assert.deepEqual(withProto.protocols, ["anthropic"]);
});

test("egress: targetBytes follows min(configuredTarget, retainTool) — the configured target is not dead", () => {
  // Regression test for Victor's diagnosis: the old code computed
  // target = min(trigger, retainTool), which always equals retainTool (the
  // trigger is max(1024, retainTool)), so the documented
  // min(configuredTarget, retainTool) was never implemented and the configured
  // target option was effectively dead. Retain sits between the configured
  // target (100,000) and trigger (200,000): window 1,000,000, retain 200,000;
  // measured 900,000, tool text 850,000 chars -> non-tool 50,000, retainTool
  // 150,000. The direction is retain-more (not data loss), but the docs
  // did not match the code.
  const gate = evaluateEgressGate({ measuredChars: 900000, toolTextChars: 850000,
    options: { enabled: true, windowChars: 1000000 } });
  assert.equal(gate.fired, true);
  assert.equal(gate.retainToolChars, 150000);
  assert.equal(gate.retainToolBytes, 150000); // no byte count supplied: 1:1 fallback
  const adjusted = gatePruneValue(true, gate);
  assert.equal(adjusted.triggerBytes, 150000);
  assert.equal(adjusted.targetBytes, 100000); // configured target, not the retain
  const explicit = gatePruneValue({ triggerBytes: 200000, targetBytes: 100000, batchBytes: 50000 }, gate);
  assert.equal(explicit.triggerBytes, 150000);
  assert.equal(explicit.targetBytes, 100000);
  assert.equal(explicit.batchBytes, 50000);
});

test("egress: chars and bytes are not mixed — CJK tool text converts at the boundary", () => {
  // Tool text is CJK: 800,000 chars, 2,400,000 UTF-8 bytes. The old code fed the
  // byte count into the chars slot, understating non-tool text (900,000 -
  // 2,400,000 clamped to 0) and overstating the retain; the gate then applied
  // a char-denominated target as bytes. The gate is specified in chars
  // throughout, so the retain converts back to bytes explicitly, at the
  // planPrune boundary, using this request's measured bytes/chars ratio.
  const gate = evaluateEgressGate({ measuredChars: 900000, toolTextChars: 800000,
    toolTextBytes: 2400000, options: { enabled: true, windowChars: 1000000 } });
  assert.equal(gate.fired, true);
  assert.equal(gate.nonToolChars, 100000);
  assert.equal(gate.retainToolChars, 100000);
  assert.equal(gate.retainToolBytes, 300000); // 100,000 chars x 3 bytes/char
  // The retain in bytes already exceeds the configured trigger, so the normal
  // compaction goes lower and the value is left unchanged.
  assert.equal(gatePruneValue(true, gate), true);
  // Without a byte count the conversion falls back to 1:1 (old callers, tests).
  const noBytes = evaluateEgressGate({ measuredChars: 900000, toolTextChars: 800000,
    options: { enabled: true, windowChars: 1000000 } });
  assert.equal(noBytes.retainToolBytes, 100000);
});

test("egress: collectResults reports tool text in both chars and bytes", async () => {
  const { collectResults } = await import("../squeeze.prune.protocol.js");
  const spend = () => {};
  // CJK tool result: 3,000 chars, ~9,000 UTF-8 bytes. ASCII control: equal.
  const cjk = "读文件内容".repeat(600); // 3,000 chars
  const rows = [
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Read", input: { path: "a.js" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: cjk }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "Read", input: { path: "b.js" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: "x".repeat(1000) }] },
  ];
  const { totalBytes, totalChars } = collectResults(rows, "anthropic", spend);
  assert.equal(totalChars, 4000);
  assert.ok(totalBytes > totalChars, "CJK bytes exceed chars");
  assert.equal(totalBytes, Buffer.byteLength(cjk, "utf8") + 1000);
});

// --- middleware integration ------------------------------------------------

// Distinct lines, no marker-like text, so no dedupe/fold fires on them.
function bigText(tag, lines = 300) {
  return Array.from({ length: lines },
    (_, i) => `${tag} line ${i} value=${"x".repeat(20)}`).join("\n");
}

// Anthropic body: N history turns (distinct files, so no snapshot fold) plus a
// current turn. Each result is ~lines x 44 chars; the last row is the current turn.
function gateBody(turns = 4, lines = 300) {
  const messages = [{ role: "user", content: "Explore the modules." }];
  for (let t = 0; t < turns; t++) {
    const id = "tu-" + t;
    messages.push({ role: "assistant",
      content: [{ type: "tool_use", id, name: "read_file", input: { path: "mod" + t + ".js" } }] });
    messages.push({ role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: bigText("mod" + t + ".js", lines) }] });
  }
  const id = "tu-cur";
  messages.push({ role: "assistant",
    content: [{ type: "tool_use", id, name: "read_file", input: { path: "modCur.js" } }] });
  messages.push({ role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content: bigText("modCur.js", lines) }] });
  return { messages };
}

function run(body, options) {
  resetMetrics();
  const work = clone(body);
  onRequest(work, { protocol: "anthropic", options: { metrics: true, ...clone(options) } });
  const snap = getMetricsSnapshot();
  const recent = snap.recent[snap.recent.length - 1] || { stages: {} };
  return { body: work, bytes: measureWireBytes(work), stages: recent.stages || {} };
}

test("egress: gate on prunes earlier than the fixed 200k trigger; current turn stays whole", () => {
  const body = gateBody(4); // ~45k chars of tool text, far below the 200k trigger
  const off = run(body, { historyTrim: false, cacheControl: "off" });
  const on = run(body, { historyTrim: false, cacheControl: "off",
    egressGate: { enabled: true, windowChars: 30000 } }); // line 21,900
  assert.equal(off.stages.egressGate, undefined);
  assert.equal(on.stages.egressGate, 1);
  assert.ok(on.stages.historyPrune > 0, "gate must engage historyPrune");
  assert.ok(on.bytes < off.bytes, "gate-on must send fewer bytes than gate-off");
  // The current turn (last row) is byte-identical in both runs.
  const last = (b) => b.messages[b.messages.length - 1];
  assert.deepEqual(last(on.body), last(off.body));
  assert.deepEqual(last(on.body), last(body));
  // Pruned history fields are markers carrying recall tokens.
  const markers = [];
  for (const m of on.body.messages) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (typeof b.content === "string" && b.content.startsWith("[history pruned:")) markers.push(b.content);
      }
    }
  }
  assert.ok(markers.length > 0, "expected pruned history markers");
  for (const mk of markers) assert.match(mk, /\[recall: [^\]]+\]/);
});

test("egress: below the line the request is byte-identical", () => {
  const body = gateBody(1, 100); // ~8.6k chars of results, below the 21,900 line
  const off = run(body, { historyTrim: false, cacheControl: "off" });
  const on = run(body, { historyTrim: false, cacheControl: "off",
    egressGate: { enabled: true, windowChars: 30000 } });
  assert.equal(on.stages.egressGate, undefined);
  assert.equal(on.bytes, off.bytes);
  assert.deepEqual(on.body, off.body);
});

test("egress: inert with historyPrune:false, and safe under a non-tool-dominated request", () => {
  const body = gateBody(4);
  const off = run(body, { historyTrim: false, historyPrune: false, cacheControl: "off" });
  const on = run(body, { historyTrim: false, historyPrune: false, cacheControl: "off",
    egressGate: { enabled: true, windowChars: 30000 } });
  assert.equal(on.bytes, off.bytes);
  assert.equal(on.stages.egressGate, undefined);
  // A 40k-char user prose message dominates: the gate fires, nothing prunable
  // exists, and the request is still sent intact (never dropped, never looped).
  const prose = {
    messages: [
      { role: "user", content: "P".repeat(40000) },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "small" }] },
    ],
  };
  const res = run(prose, { cacheControl: "off", egressGate: { enabled: true, windowChars: 30000 } });
  assert.equal(res.stages.egressGate, 1);
  assert.ok(res.bytes <= measureWireBytes(prose));
  assert.equal(res.body.messages[0].content, "P".repeat(40000));
});

test("egress: with historyTrim on the gate fires but adds nothing (trim already did the work)", () => {
  const body = gateBody(4);
  const off = run(body, { cacheControl: "off" });
  const on = run(body, { cacheControl: "off", egressGate: { enabled: true, windowChars: 30000 } });
  assert.equal(on.stages.egressGate, 1);
  assert.equal(on.bytes, off.bytes); // trimmed fields are < minFieldBytes, nothing left to prune
});

test("egress: safe preset keeps the gate off; an explicit gate under safe still wins", () => {
  assert.equal(applyPreset({ preset: "safe" }).egressGate, false);
  assert.equal(applyPreset({ preset: "safe", egressGate: { enabled: true } }).egressGate.enabled, true);
  const body = gateBody(4);
  const res = run(body, { preset: "safe", cacheControl: "off" });
  assert.equal(res.stages.egressGate, undefined);
});

// --- replay on the plugin's own fixture ------------------------------------

test("egress: replay default is unchanged (gate off by default)", async () => {
  const r = await runReplay(FIXTURE, {});
  assert.equal(r.aggregate.savingsPct, 82.18);
  assert.equal(r.aggregate.prefixReusedTurns, 2);
  assert.equal(r.aggregate.stages.egressGate, undefined);
});

test("egress: replay gate fires earlier than the old 200k trigger and saves more", async () => {
  const base = await runReplay(FIXTURE, { historyTrim: false });
  const gated = await runReplay(FIXTURE, { historyTrim: false, egressGate: DEMO });
  assert.equal(base.aggregate.savingsPct, 47.94);
  assert.equal(gated.aggregate.savingsPct, 54.01);
  assert.equal(gated.aggregate.prefixReusedTurns, 2);
  assert.equal(gated.aggregate.stages.egressGate, 7);
  // Turn 2 (index 1): before 115,259 >= line 87,600, so the gate fires — while
  // the old trigger first fires historyPrune at turn 5 (index 4).
  assert.equal(gated.perTurn[1].stages.egressGate, 1);
  assert.ok(gated.perTurn[1].beforeBytes >= 87600);
  assert.equal(base.perTurn[1].stages.historyPrune, undefined);
  assert.equal(base.perTurn[4].stages.historyPrune, 1);
  // The extra compaction materializes where history is prunable: turn 4 and 7.
  assert.ok(gated.perTurn[3].afterBytes < base.perTurn[3].afterBytes);
  assert.ok(gated.perTurn[6].afterBytes < base.perTurn[6].afterBytes);
  // The gate never makes a turn larger.
  for (let i = 0; i < gated.perTurn.length; i++) {
    assert.ok(gated.perTurn[i].afterBytes <= base.perTurn[i].afterBytes);
  }
});

test("egress: replay gate with default trim fires but adds nothing; safe stays 33.66%", async () => {
  const gated = await runReplay(FIXTURE, { egressGate: DEMO });
  assert.equal(gated.aggregate.savingsPct, 82.18);
  assert.equal(gated.aggregate.prefixReusedTurns, 2);
  assert.equal(gated.aggregate.stages.egressGate, 7);
  const safe = await runReplay(FIXTURE, { preset: "safe" });
  assert.equal(safe.aggregate.savingsPct, 33.66);
  assert.equal(safe.aggregate.stages.egressGate, undefined);
});
