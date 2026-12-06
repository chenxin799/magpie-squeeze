// Tests for in-place slimming on arrival (squeeze.slim.js, borrow #5 from the
// dcp / dsh-argp deep dive).
//
// Run: node --test test/slim-on-arrival.test.mjs
//
// Covers:
//   - a large re-read (same file, identical content) is head-cut on arrival
//     with a recall label, while a first sighting (the working set) is left
//     whole until it becomes history;
//   - the arrival placeholder is byte-identical to what historyTrim produces
//     for the same field next turn (so slimming adds no prefix-cache
//     invalidation of its own — including when the re-read becomes a
//     snapshotFold superseder next turn: the weak pin head-cuts it to the
//     same placeholder instead of restoring it whole, asserted explicitly);
//   - small results untouched; error results never slimmed;
//   - the placeholder survives a second pass byte-identical, and a fresh
//     clone reproduces the same bytes (deterministic cut + label);
//   - the recall log recovers the slimmed original verbatim;
//   - slimming is off under preset:"safe" and with recall off, and honours
//     slimOnArrival:false / minChars / headChars (head defaults to
//     historyTrim's effective maxToolLength);
//   - the chat protocol path, and the metrics stages.slim count.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onRequest } from "../squeeze.middleware.js";
import { resolveSlimOptions, buildHistoryLabels, isSlimEligible } from "../squeeze.slim.js";
import { collectRecallEntries, labelFor, RECALL_TOKEN_RE } from "../squeeze.recall.js";
import { appendEntries, readRecord } from "../squeeze.recall.store.js";
import { resetMetrics, getMetricsSnapshot } from "../squeeze.metrics.js";

const clone = (v) => JSON.parse(JSON.stringify(v));

// Distinct-ish lines, no marker-like text: a line delta cannot fire on it, and
// the recall enumerator logs it (no `[... N lines omitted]` note).
function bigText(tag, lines = 400) {
  return Array.from({ length: lines },
    (_, i) => `${tag} line ${i} value=${"x".repeat(20)}`).join("\n");
}
const BIG = bigText("modBeta.js");
const BIG_ALPHA = bigText("modAlpha.js");
const BIG_GAMMA = bigText("modGamma.js");

function readCall(id, filePath) {
  return { type: "tool_use", id, name: "Read", input: { file_path: filePath } };
}
function readResult(id, text, isError) {
  const block = { type: "tool_result", tool_use_id: id, content: text };
  if (isError) block.is_error = true;
  return block;
}

// Two turns, current row last: [user, assistant(Read), user(result),
// assistant(Read), user(result)]. The second result is the current turn.
function twoTurnBody(firstText, firstPath, secondText, secondPath, secondError = false) {
  return {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [readCall("a", firstPath)] },
      { role: "user", content: [readResult("a", firstText)] },
      { role: "assistant", content: [readCall("b", secondPath)] },
      { role: "user", content: [readResult("b", secondText, secondError)] },
    ],
  };
}
const curField = (body) => body.messages[body.messages.length - 1].content[0].content;
const histField = (body, row) => body.messages[row].content[0].content;
const tokenLabel = (text) => {
  const m = text.match(RECALL_TOKEN_RE);
  return m ? m[1] : null;
};
const lastStages = () => {
  const snap = getMetricsSnapshot();
  const last = snap.recent[snap.recent.length - 1] || {};
  return last.stages || {};
};

// --- option resolution (unit) -------------------------------------------------

test("resolveSlimOptions: defaults, off, clamps, unknown values", () => {
  assert.deepEqual(resolveSlimOptions(undefined, 2000), { minChars: 8192, headChars: 2000 });
  assert.deepEqual(resolveSlimOptions(true, 2000), { minChars: 8192, headChars: 2000 });
  assert.equal(resolveSlimOptions(false, 2000), null);
  assert.equal(resolveSlimOptions("yes", 2000), null);
  assert.equal(resolveSlimOptions(42, 2000), null);
  // Head follows historyTrim's effective maxToolLength when the caller passes it.
  assert.deepEqual(resolveSlimOptions(undefined, 500), { minChars: 8192, headChars: 500 });
  assert.deepEqual(resolveSlimOptions(undefined, 50), { minChars: 8192, headChars: 256 });
  // In-range values pass through; out-of-range values clamp to the floors.
  assert.deepEqual(resolveSlimOptions({ minChars: 2000, headChars: 1000 }, 2000),
    { minChars: 2000, headChars: 1000 });
  assert.deepEqual(resolveSlimOptions({ minChars: 100, headChars: 200 }, 2000),
    { minChars: 1024, headChars: 256 });
  // minChars can never be at or below the head kept: it is raised to headChars + 1.
  assert.deepEqual(resolveSlimOptions({ minChars: 100, headChars: 2000 }, 2000),
    { minChars: 2001, headChars: 2000 });
  assert.deepEqual(resolveSlimOptions({ minChars: 50, headChars: 50 }, 2000),
    { minChars: 1024, headChars: 256 });
});

// --- arrival slimming: re-read vs working set ----------------------------------

test("large re-read is slimmed on arrival with placeholder + recall label", () => {
  resetMetrics();
  const body = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(body, { protocol: "anthropic", options: { metrics: true } });
  const cur = curField(body);
  assert.ok(cur.length < 3000, `slimmed field is short (got ${cur.length})`);
  assert.ok(cur.startsWith(BIG.slice(0, 500)), "placeholder keeps the head");
  assert.ok(cur.includes("\n...[truncated]"), "placeholder carries the truncation marker");
  const label = tokenLabel(cur);
  assert.ok(label, "placeholder carries a recall token");
  assert.equal(label, labelFor({ text: BIG, tool: "Read", path: "/src/modBeta.js" }),
    "token names the label the hook logged for the exact original");
  assert.equal(lastStages().slim, 1, "metrics stages.slim counts the slimmed field");
  // The history field was folded (stale snapshot superseded by the re-read) and
  // carries the SAME label: one original, two stubs, one log record.
  assert.equal(tokenLabel(histField(body, 2)), label);
});

test("working-set first sighting is left whole on arrival", () => {
  // One turn only: the result is the working set, nothing in history matches it.
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [readCall("a", "/src/modBeta.js")] },
      { role: "user", content: [readResult("a", BIG)] },
    ],
  };
  onRequest(body, { protocol: "anthropic", options: {} });
  assert.equal(curField(body), BIG, "first sighting goes out whole");
  // Two turns, different files: the current result is a first sighting too.
  const two = twoTurnBody(BIG_ALPHA, "/src/modAlpha.js", BIG, "/src/modBeta.js");
  onRequest(two, { protocol: "anthropic", options: {} });
  assert.equal(curField(two), BIG, "first sighting of another file goes out whole");
  // ...while the older history field was head-cut by historyTrim.
  const hist = histField(two, 2);
  assert.ok(hist.length < 3000 && hist.startsWith(BIG_ALPHA.slice(0, 500)), "history is trimmed");
});

test("placeholder is byte-identical to next-turn historyTrim (snapshotFold off)", () => {
  // Turn 1: the re-read is slimmed on arrival. Turn 2 (a new file read): the
  // same field is history, and historyTrim must produce the identical bytes —
  // the cache-identity property the head default exists for.
  const turn1 = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  const pristineRows = clone(turn1.messages); // the client re-sends originals next turn
  onRequest(turn1, { protocol: "anthropic", options: {} });
  const slimmed = curField(turn1);
  const turn2 = {
    messages: [
      ...pristineRows,
      { role: "assistant", content: [readCall("c", "/src/modGamma.js")] },
      { role: "user", content: [readResult("c", BIG_GAMMA)] },
    ],
  };
  // snapshotFold off: with it on, the turn-1 field is the pinned superseding
  // evidence for the folded turn-0 snapshot and stays whole (see next test).
  onRequest(turn2, { protocol: "anthropic", options: { snapshotFold: false } });
  assert.equal(histField(turn2, 4), slimmed,
    "next-turn historyTrim reproduces the arrival placeholder byte-identically");
});

test("slimmed re-read that becomes a fold superseder is head-cut next turn (weak pin)", () => {
  // The snapshotFold pin interaction, measured on the 8-turn fixture. Before
  // the prefix freeze, the superseding row was pinned WHOLE the turn after
  // (strong pin), so the row slimmed on arrival came back whole and
  // invalidated the prefix the slimmed turn built (reuse 2→1). Now a
  // superseder that is a proven re-read gets the WEAK pin
  // (`guard.foldSupersederRows`): historyTrim head-cuts it to the same
  // placeholder bytes it went out as, so the prefix survives. The strong
  // pin survives for everything unproven — first sightings, slim off,
  // head-tail trim, and a custom slim head length — asserted below.
  const turn1 = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  const pristineRows = clone(turn1.messages); // the client re-sends originals next turn
  onRequest(turn1, { protocol: "anthropic", options: {} });
  const slimmed = curField(turn1);
  assert.ok(slimmed.length < 3000, "turn 1: re-read slimmed on arrival");
  const turn2 = {
    messages: [
      ...pristineRows,
      { role: "assistant", content: [readCall("c", "/src/modGamma.js")] },
      { role: "user", content: [readResult("c", BIG_GAMMA)] },
    ],
  };
  onRequest(turn2, { protocol: "anthropic", options: {} });
  assert.equal(histField(turn2, 4), slimmed,
    "turn 2 (default): weak pin reproduces the arrival placeholder byte-identically");
});

test("first-sighting superseder keeps the strong pin (whole next turn)", () => {
  // The second read is new content (a first sighting), not a re-read: no
  // prior slim placeholder exists to reproduce, so the superseder stays
  // whole — the pre-freeze behaviour, unchanged.
  const BIG2 = bigText("modBeta.js v2");
  const turn1 = twoTurnBody(BIG, "/src/modBeta.js", BIG2, "/src/modBeta.js");
  const pristineRows = clone(turn1.messages);
  onRequest(turn1, { protocol: "anthropic", options: {} });
  assert.equal(curField(turn1), BIG2, "turn 1: first sighting goes out whole");
  const turn2 = {
    messages: [
      ...pristineRows,
      { role: "assistant", content: [readCall("c", "/src/modGamma.js")] },
      { role: "user", content: [readResult("c", BIG_GAMMA)] },
    ],
  };
  onRequest(turn2, { protocol: "anthropic", options: {} });
  assert.equal(histField(turn2, 4), BIG2,
    "turn 2: first-sighting superseder is pinned whole (strong pin)");
});

test("weak pin fails closed: slim off, head-tail trim, custom slim head", () => {
  const turn1 = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  const pristineRows = clone(turn1.messages);
  const turn2With = () => ({
    messages: [
      ...clone(pristineRows),
      { role: "assistant", content: [readCall("c", "/src/modGamma.js")] },
      { role: "user", content: [readResult("c", BIG_GAMMA)] },
    ],
  });
  // Slim off (also the safe preset): no arrival placeholder was ever emitted,
  // so there is nothing byte-identical to reproduce — strong pin, whole.
  {
    const t1 = clone(turn1);
    onRequest(t1, { protocol: "anthropic", options: { slimOnArrival: false } });
    assert.equal(curField(t1), BIG, "slim off: re-read goes out whole");
    const t2 = turn2With();
    onRequest(t2, { protocol: "anthropic", options: { slimOnArrival: false } });
    assert.equal(histField(t2, 4), BIG, "slim off: superseder pinned whole");
  }
  // Head-tail trim: the next-turn cut would not match the head-only
  // placeholder, so the weak pin must not apply.
  {
    const t2 = turn2With();
    onRequest(t2, { protocol: "anthropic", options: { historyTrim: { truncationMode: "head-tail" } } });
    assert.equal(histField(t2, 4), BIG, "head-tail: superseder pinned whole");
  }
  // Custom slim head length: the arrival placeholder kept 500 chars, the
  // historyTrim cut would keep 2000 — not byte-identical, strong pin.
  {
    const t1 = clone(turn1);
    onRequest(t1, { protocol: "anthropic", options: { slimOnArrival: { headChars: 500 } } });
    assert.ok(curField(t1).length < 700, "custom head: short placeholder");
    const t2 = turn2With();
    onRequest(t2, { protocol: "anthropic", options: { slimOnArrival: { headChars: 500 } } });
    assert.equal(histField(t2, 4), BIG, "custom head: superseder pinned whole");
  }
});

// --- size, error, and option boundaries -----------------------------------------

test("small re-read untouched; threshold options honoured", () => {
  const small = "result line\n".repeat(10); // ~120 chars
  const body = twoTurnBody(small, "/src/small.js", small, "/src/small.js");
  onRequest(body, { protocol: "anthropic", options: {} });
  assert.equal(curField(body), small, "small re-read goes out whole");
  assert.equal(histField(body, 2), small, "small history field untouched too");

  // Lower the floor: a 5000-char re-read slims with a 200-char head.
  const mid = bigText("mid.js", 110); // ~5000 chars
  const low = twoTurnBody(mid, "/src/mid.js", mid, "/src/mid.js");
  onRequest(low, { protocol: "anthropic", options: { slimOnArrival: { minChars: 100, headChars: 200 } } });
  assert.ok(curField(low).length < 400, `low floor slims (got ${curField(low).length})`);
  assert.ok(tokenLabel(curField(low)), "low-floor placeholder still carries a recall token");

  // Raise the floor above the field, or switch the stage off: untouched.
  const high = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(high, { protocol: "anthropic", options: { slimOnArrival: { minChars: 20000 } } });
  assert.equal(curField(high), BIG, "minChars above the field disables slimming for it");
  const off = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(off, { protocol: "anthropic", options: { slimOnArrival: false } });
  assert.equal(curField(off), BIG, "slimOnArrival:false disables the stage");
});

test("head follows historyTrim maxToolLength", () => {
  const body = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(body, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 500 } } });
  const cur = curField(body);
  assert.ok(cur.length < 700 && cur.length > 400, `500-char head (got ${cur.length})`);
  assert.ok(cur.includes("\n...[truncated]"), "short-head placeholder still marked");
});

test("error re-read never slimmed", () => {
  const err = "Command failed with exit code 2\n" + bigText("stack", 200);
  assert.ok(err.length > 8192, "error fixture is over the floor");
  const body = twoTurnBody(err, "/src/modBeta.js", err, "/src/modBeta.js", true);
  onRequest(body, { protocol: "anthropic", options: {} });
  assert.equal(curField(body), err, "is_error results are never slimmed on arrival");
});

// --- second pass, recall recovery, presets ---------------------------------------

test("placeholder survives a second pass byte-identical; fresh clone reproduces it", () => {
  const body = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(body, { protocol: "anthropic", options: {} });
  const first = JSON.stringify(body);
  onRequest(body, { protocol: "anthropic", options: {} });
  assert.equal(JSON.stringify(body), first, "second pass over the same object changes nothing");
  const fresh = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(fresh, { protocol: "anthropic", options: {} });
  assert.equal(JSON.stringify(fresh), first, "deterministic cut + label: same bytes every time");
});

test("recall recovers the slimmed original verbatim", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-slim-"));
  const pristine = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  // The Bun hook logs the pristine body before the middleware rewrites it.
  const entries = collectRecallEntries(pristine, "anthropic", {});
  appendEntries(dir, entries, {});
  const body = clone(pristine);
  onRequest(body, { protocol: "anthropic", options: {} });
  const label = tokenLabel(curField(body));
  assert.ok(label, "placeholder carries a label");
  const rec = readRecord(dir, label);
  assert.ok(rec, "label resolves in the log");
  assert.equal(rec.text, BIG, "the logged original is verbatim");
});

test("toolDedupe off gates arrival slimming: current turn stays verbatim", () => {
  // slimOnArrival is a sub-switch of the current-turn dedupe family: the
  // capability matrix pins toolDedupe:false as "current turn verbatim", and
  // slimming must not reopen current-turn rewriting behind that switch.
  const body = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(body, { protocol: "anthropic", options: { toolDedupe: false } });
  assert.equal(curField(body), BIG, "toolDedupe:false leaves the re-read whole");
  const explicit = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(explicit, { protocol: "anthropic", options: { toolDedupe: false, slimOnArrival: true } });
  assert.equal(curField(explicit), BIG,
    "explicit slimOnArrival:true does not override the family master switch");
});

test("dedupe wins over slimming for an exact duplicate", () => {
  // An exact collapse ("[identical to ...]") is strictly shorter than the slim
  // placeholder and keeps the content in-request via the reference, so dedupe
  // fires first and slimming never sees the field. The history stages are off
  // here so the history field stays whole and the exact match exists; the
  // current field is over the slim floor, so without the dedupe-first order
  // it would have been slimmed instead.
  const dup = Array.from({ length: 200 }, (_, i) => `L${i} ${"a".repeat(40)}`).join("\n");
  assert.ok(dup.length > 8192, "duplicate fixture is over the slim floor");
  const body = twoTurnBody(dup, "/src/dup.js", dup, "/src/dup.js");
  onRequest(body, { protocol: "anthropic", options: { historyTrim: false, snapshotFold: false } });
  assert.match(curField(body), /identical to message \d+ text \d+/,
    "exact duplicate collapses via dedupe, not slimming");
});

test("safe preset and recall-off both leave re-reads whole on arrival", () => {
  const safe = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(safe, { protocol: "anthropic", options: { preset: "safe" } });
  assert.equal(curField(safe), BIG, "preset:\"safe\" disables arrival slimming");
  // An explicit opt-in under safe still wins, as with every preset value.
  const safeOn = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(safeOn, { protocol: "anthropic", options: { preset: "safe", slimOnArrival: true } });
  assert.ok(curField(safeOn).length < 3000, "explicit slimOnArrival:true under safe re-enables it");

  const noRecall = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  onRequest(noRecall, { protocol: "anthropic", options: { recall: false } });
  assert.equal(curField(noRecall), BIG,
    "recall off: no label, no proof of a prior sighting, no recovery — inert");
});

test("history labels: only history rows count, and only labelled fields", () => {
  const body = twoTurnBody(BIG, "/src/modBeta.js", BIG, "/src/modBeta.js");
  const entries = collectRecallEntries(body, "anthropic", {});
  const map = new Map();
  for (const e of entries) {
    if (!e.obj) continue;
    if (!map.has(e.obj)) map.set(e.obj, new Map());
    map.get(e.obj).set(e.key, e.label);
  }
  const labels = buildHistoryLabels(body.messages, "anthropic", map);
  const expected = labelFor({ text: BIG, tool: "Read", path: "/src/modBeta.js" });
  assert.ok(labels.has(expected), "history label set contains the first sighting");
  assert.equal(labels.size, 1, "one distinct label in history");
  // The label being in history is the re-read proof: a current field carrying it
  // is eligible. A field whose label is NOT in history is a first sighting.
  assert.ok(isSlimEligible(BIG, expected, labels, 8192), "re-read (label in history) is eligible");
  assert.ok(!isSlimEligible(BIG, "document:other.js#0123456789abcdef", labels, 8192),
    "first sighting (label not in history) is not eligible");
  assert.ok(!isSlimEligible(BIG, null, labels, 8192), "unlabelled field is not eligible");
  assert.ok(!isSlimEligible("tiny", expected, labels, 8192), "small field is not eligible");
  assert.ok(!isSlimEligible(BIG, expected, labels, 99999), "field below the floor is not eligible");
});

// --- chat protocol ----------------------------------------------------------------

test("chat protocol: large re-read slimmed on arrival", () => {
  const call = (id) => ({
    id, type: "function",
    function: { name: "Read", arguments: JSON.stringify({ file_path: "/src/modBeta.js" }) },
  });
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a")] },
      { role: "tool", tool_call_id: "a", content: BIG },
      { role: "assistant", content: null, tool_calls: [call("b")] },
      { role: "tool", tool_call_id: "b", content: BIG },
    ],
  };
  onRequest(body, { protocol: "chat", options: {} });
  const cur = body.messages[4].content;
  assert.ok(cur.length < 3000, `chat re-read slimmed (got ${cur.length})`);
  assert.ok(cur.includes("\n...[truncated]"), "chat placeholder marked");
  assert.ok(tokenLabel(cur), "chat placeholder carries a recall token");
});
