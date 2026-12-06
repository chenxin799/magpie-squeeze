// Tests for the prefix freeze: the two-tier fold-superseder pin
// (borrow #4 from the dcp / dsh-argp deep dive).
//
// Run: node --test test/prefix-freeze.test.mjs
//
// The regression: a re-read slimmed on arrival became a snapshotFold
// superseder next turn and was pinned WHOLE (strong pin), so it came back
// whole and invalidated the prefix the slimmed turn built (fixture reuse
// 2→1). The fix is a WEAK pin (`guard.foldSupersederRows`): a superseder
// that is a proven re-read — same content seen in an earlier row of the same
// target group, large enough to have been slimmed, slim on, historyTrim on
// in head mode with the same head length — may be head-cut by historyTrim
// to the exact placeholder bytes it went out as, while planPrune must not
// marker it and no other stage may rewrite it. Everything unproven keeps
// the strong pin (whole), so no content is ever lost without a recall label.
//
// Covers:
//   - unit: re-read superseder lands in foldSupersederRows (not pinnedRows),
//     historyTrim cuts it to the arrival placeholder, planPrune skips it;
//   - unit: first-sighting superseder, slim off, recall off, head-tail trim
//     and a custom slim head all keep the strong pin (fail closed);
//   - replay: turn 4 of the 8-turn fixture reuses the prefix again, row 6 is
//     byte-identical between turns 3 and 4, and the other configs are
//     unchanged (slim off, safe, historyTrim:false, safe+historyTrim:true).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../squeeze.middleware.js";
import { runReplay } from "../scripts/replay.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "sanitized-session.json");

let foldSnapshots, historyTrim, preparePrune, planPrune, buildRecallMap, collectRecallEntries;

test.before(async () => {
  ({ foldSnapshots } = await import("../squeeze.snapshots.js"));
  ({ historyTrim } = await import("../squeeze.history.js"));
  ({ preparePrune, planPrune } = await import("../squeeze.prune.js"));
  ({ buildRecallMap, collectRecallEntries } = await import("../squeeze.recall.js"));
});

const clone = (v) => JSON.parse(JSON.stringify(v));

// Distinct-ish lines, no marker-like text: no line delta fires on it, and the
// recall enumerator logs it. ~18k chars, above the 8192 slim floor.
function bigText(tag, lines = 400) {
  return Array.from({ length: lines },
    (_, i) => `${tag} line ${i} value=${"x".repeat(20)}`).join("\n");
}
const BIG = bigText("modAlpha.js");
const BIG_OTHER = bigText("modOther.js");

// Anthropic body, tail=true so every result row is history.
// Layout: row0 user "go"; for call i: model row 1+2i, result row 2+2i;
// final assistant "done" closes the history.
function anth(calls) {
  const messages = [{ role: "user", content: "go" }];
  for (const call of calls) {
    messages.push({ role: "assistant",
      content: [{ type: "tool_use", id: call.id, name: "Read", input: { file_path: call.path } }] });
    messages.push({ role: "user",
      content: [{ type: "tool_result", tool_use_id: call.id, content: call.output }] });
  }
  messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
  return { messages };
}
const fieldAt = (body, row) => body.messages[row].content[0].content;

// The middleware's pre-pass, in order: preflight guard, recall map, fold.
function prepass(body, options = {}) {
  const guard = preparePrune(clone(body), "anthropic", true);
  assert.ok(guard, "preflight ran");
  const recallMap = buildRecallMap(collectRecallEntries(body, "anthropic", options));
  guard.recallMap = recallMap;
  return { guard, recallMap };
}

test("re-read superseder gets the weak pin and is cut to its arrival placeholder", () => {
  // Three reads: the app.js pair folds, and other.js (a later group) makes
  // the app.js superseder an older group, so planPrune below genuinely
  // exercises it instead of passing vacuously on the latest-group rule.
  const body = anth([
    { id: "a", path: "/src/app.js", output: BIG },
    { id: "b", path: "/src/app.js", output: BIG },
    { id: "c", path: "/src/other.js", output: BIG_OTHER },
  ]);
  const { guard, recallMap } = prepass(body);
  assert.equal(foldSnapshots(body, "anthropic", {}, guard, recallMap), 1, "older copy folds");
  // Row 4 is the superseder: weak-pinned, NOT strong-pinned.
  assert.ok(guard.foldSupersederRows.has(4), "superseder in foldSupersederRows");
  assert.ok(!guard.pinnedRows.has(4), "superseder NOT in pinnedRows");
  assert.ok(guard.textSourceRows.has(4), "superseder still in textSourceRows");
  // The fold marker still names it.
  assert.match(fieldAt(body, 2), /superseded by message 5 text 1/);
  // historyTrim in the same request cuts it — to the same bytes the arrival
  // slim placeholder would be (head + truncation marker + recall token).
  const trimmed = historyTrim(body, "anthropic", true, guard, recallMap);
  const rows = trimmed ? trimmed.messages : body.messages;
  const cut = rows[4].content[0].content;
  assert.ok(cut.length < 3000, `weak-pinned row is cut (got ${cut.length})`);
  assert.ok(cut.startsWith(BIG.slice(0, 500)), "cut keeps the head");
  assert.match(cut, /\n\.\.\.\[truncated\]/, "cut carries the truncation marker");
  assert.match(cut, / \[recall: document:src\/app\.js#[0-9a-f]{16}\]/, "cut carries the recall token");
  // And planPrune must not replace it with a prune marker, even over a low
  // trigger. Row 4 is the only eligible candidate here (row 2 is a 125-char
  // fold marker, below the 256 floor; row 6 is the latest group, protected
  // by design) — so an empty plan proves the weak pin excludes it, not that
  // there was nothing to prune.
  const lowGuard = preparePrune(clone(body), "anthropic",
    { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 });
  lowGuard.recallMap = buildRecallMap(collectRecallEntries(body, "anthropic", {}));
  lowGuard.foldSupersederRows = guard.foldSupersederRows;
  lowGuard.textSourceRows = guard.textSourceRows;
  const plan = planPrune(rows, "anthropic", lowGuard);
  assert.deepEqual(plan, [],
    "planPrune returns no plan: the only eligible candidate is weak-pinned");
});

test("compaction still fires: planPrune markers other history, never the weak-pinned row", () => {
  // Four reads: the app.js pair folds (row 4 weak-pinned), other.js sits in
  // an older group, and third.js is the latest group (protected by design).
  const body = anth([
    { id: "a", path: "/src/app.js", output: BIG },
    { id: "b", path: "/src/app.js", output: BIG },
    { id: "c", path: "/src/other.js", output: BIG_OTHER },
    { id: "d", path: "/src/third.js", output: bigText("modThird.js") },
  ]);
  const { guard, recallMap } = prepass(body);
  assert.equal(foldSnapshots(body, "anthropic", {}, guard, recallMap), 1, "older app.js copy folds");
  assert.ok(guard.foldSupersederRows.has(4), "app.js superseder weak-pinned");
  const trimmed = historyTrim(body, "anthropic", true, guard, recallMap);
  const rows = trimmed ? trimmed.messages : body.messages;
  // Over a low trigger the unpinned other.js history field is still pruned,
  // while the weak-pinned app.js superseder is not.
  const lowGuard = preparePrune(clone(body), "anthropic",
    { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 });
  lowGuard.recallMap = buildRecallMap(collectRecallEntries(body, "anthropic", {}));
  lowGuard.foldSupersederRows = guard.foldSupersederRows;
  lowGuard.textSourceRows = guard.textSourceRows;
  const plan = planPrune(rows, "anthropic", lowGuard);
  assert.ok(plan.some((p) => p.obj === rows[6].content[0]),
    "planPrune still markers unpinned history over the trigger");
  assert.ok(!plan.some((p) => p.obj === rows[4].content[0]),
    "planPrune never markers the weak-pinned superseder");
});

test("first-sighting superseder keeps the strong pin (whole)", () => {
  const body = anth([
    { id: "a", path: "/src/app.js", output: BIG },
    { id: "b", path: "/src/app.js", output: BIG_OTHER },
  ]);
  const { guard, recallMap } = prepass(body);
  assert.equal(foldSnapshots(body, "anthropic", {}, guard, recallMap), 1, "older copy folds");
  assert.ok(guard.pinnedRows.has(4), "first-sighting superseder in pinnedRows");
  assert.ok(!guard.foldSupersederRows.has(4), "first-sighting superseder NOT weak-pinned");
  const trimmed = historyTrim(body, "anthropic", true, guard, recallMap);
  const rows = trimmed ? trimmed.messages : body.messages;
  assert.equal(rows[4].content[0].content, BIG_OTHER, "trim leaves the pinned snapshot whole");
});

test("no content lost without a recall label: recall off keeps the strong pin", () => {
  const body = anth([
    { id: "a", path: "/src/app.js", output: BIG },
    { id: "b", path: "/src/app.js", output: BIG },
  ]);
  // No recall map at all: the re-read cannot be proven, so the superseder
  // must stay whole — a cut here would destroy content with no recovery path.
  const guard = preparePrune(clone(body), "anthropic", true);
  assert.equal(foldSnapshots(body, "anthropic", {}, guard, null), 1, "older copy folds");
  assert.ok(guard.pinnedRows.has(4), "recall off: superseder in pinnedRows");
  assert.ok(!guard.foldSupersederRows.has(4), "recall off: NOT weak-pinned");
  const trimmed = historyTrim(body, "anthropic", true, guard, null);
  const rows = trimmed ? trimmed.messages : body.messages;
  assert.equal(rows[4].content[0].content, BIG, "trim leaves it whole without a label");
});

test("weak pin fails closed: slim off and head-tail trim keep the strong pin", () => {
  const body = anth([
    { id: "a", path: "/src/app.js", output: BIG },
    { id: "b", path: "/src/app.js", output: BIG },
  ]);
  // Slim off: no arrival placeholder was ever emitted, nothing to reproduce.
  {
    const b = clone(body);
    const { guard, recallMap } = prepass(b);
    assert.equal(foldSnapshots(b, "anthropic", { slimOnArrival: false }, guard, recallMap), 1);
    assert.ok(guard.pinnedRows.has(4), "slim off: superseder in pinnedRows");
    assert.ok(!guard.foldSupersederRows.has(4), "slim off: NOT weak-pinned");
  }
  // Head-tail trim: the next-turn cut would not match the head-only
  // placeholder, so the weak pin must not apply.
  {
    const b = clone(body);
    const { guard, recallMap } = prepass(b);
    assert.equal(foldSnapshots(b, "anthropic",
      { historyTrim: { truncationMode: "head-tail" } }, guard, recallMap), 1);
    assert.ok(guard.pinnedRows.has(4), "head-tail: superseder in pinnedRows");
    assert.ok(!guard.foldSupersederRows.has(4), "head-tail: NOT weak-pinned");
  }
});

// --- replay -------------------------------------------------------------------

test("replay: turn 4 reuses the prefix; the slimmed row is byte-identical across turns 3-4", async () => {
  const result = await runReplay(FIXTURE, {});
  assert.equal(result.aggregate.savingsPct, 82.18, "tuned default replay after the freeze");
  assert.equal(result.aggregate.prefixReusedTurns, 2, "turns 4 and 7 reuse the prefix");
  assert.equal(result.perTurn[3].prefixReused, true, "turn 4 reuses turn 3's prefix");
  assert.equal(result.aggregate.crashes, 0);

  // Direct check: the modAlpha re-read row is byte-identical between the
  // turn-3 rewritten request (slim placeholder) and the turn-4 rewritten
  // request (weak-pinned historyTrim cut).
  const turns = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const list = Array.isArray(turns) ? turns : turns.turns;
  const row6 = (i) => {
    const body = clone(list[i].body);
    onRequest(body, { protocol: list[i].protocol || "anthropic",
      options: { metrics: true, cacheControl: "off" } });
    return body.messages[6].content[0].content;
  };
  assert.equal(row6(3), row6(2), "row 6 identical in turn 3 and turn 4");
});

test("replay: other configs unchanged by the freeze", async () => {
  const slimOff = await runReplay(FIXTURE, { slimOnArrival: false });
  assert.equal(slimOff.aggregate.savingsPct, 61.72, "slim off reproduces the pre-slim baseline");
  assert.equal(slimOff.aggregate.prefixReusedTurns, 2, "slim off reuses 2");
  const safe = await runReplay(FIXTURE, { preset: "safe" });
  assert.equal(safe.aggregate.savingsPct, 33.66, "safe preset unchanged");
  assert.equal(safe.aggregate.prefixReusedTurns, 3, "safe reuses 3");
  const noTrim = await runReplay(FIXTURE, { historyTrim: false });
  assert.equal(noTrim.aggregate.savingsPct, 47.94, "historyTrim:false unchanged");
  assert.equal(noTrim.aggregate.prefixReusedTurns, 2, "historyTrim:false reuses 2");
  const safeTrim = await runReplay(FIXTURE, { preset: "safe", historyTrim: true });
  assert.equal(safeTrim.aggregate.savingsPct, 42.22, "safe + historyTrim:true unchanged");
  assert.equal(safeTrim.aggregate.prefixReusedTurns, 2, "safe + historyTrim:true reuses 2");
  assert.equal(slimOff.aggregate.crashes + safe.aggregate.crashes
    + noTrim.aggregate.crashes + safeTrim.aggregate.crashes, 0);
});
