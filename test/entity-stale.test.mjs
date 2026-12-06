// Tests for entity-label staleness scoring (squeeze.stale.js) and its plugs into
// snapshotFold, toolDedupe (incl. the chunk-probe fallback) and historyPrune ordering.
//
// Run: node --test test/entity-stale.test.mjs
//
// Contract under test:
//   - entityFor labels a tool result by entity (document path, command family, error code,
//     tool name), reusing the recall facet vocabulary; the shape is the unsanitized identity
//     (full normalized path / full command string), so same tool + different entity never
//     supersedes.
//   - supersedes is same-entity AND same-shape, with range coverage for reads; only
//     document/command kinds can supersede; tool/errorcode never do.
//   - stalenessScore = 100*superseded - 50*sticky + min(10, floor(bytes/8192)); no age term
//     (row order is the tiebreak). A superseded result is pruned/folded first; a large
//     still-current result is kept despite age/size pressure.
//   - Fail-closed: unlabeled results fall back to the old heuristics; a label alone never
//     deletes content with no recall label; a fold superseder is never also prune-planned.
//   - The sanitized-session fixture is insensitive to this feature: fold + pins already
//     remove superseded fields from prune candidacy there, so its replay numbers do not
//     move. That is pinned by the existing tests (test/safe-defaults.test.cjs and
//     test/prefix-freeze.test.mjs assert default 82.18% reused 2/5, slim-off 61.72%,
//     safe 33.66% reused 3/4); no replay assertion is duplicated here.

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STALE = path.resolve(__dirname, "..", "squeeze.stale.js");
const SNAP = path.resolve(__dirname, "..", "squeeze.snapshots.js");
const PRUNE = path.resolve(__dirname, "..", "squeeze.prune.js");
const CHUNKS = path.resolve(__dirname, "..", "squeeze.chunks.js");
const RECALL = path.resolve(__dirname, "..", "squeeze.recall.js");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
const METRICS = path.resolve(__dirname, "..", "squeeze.metrics.js");

let entityFor, supersedes, stalenessScore, isStickyKind, entityKeyOfLabel;
let foldSnapshots, pruneHistory, preparePrune, planPruneStrict, ChunkSearch;
let collectRecallEntries, buildRecallMap, onRequest, resetMetrics, getMetricsSnapshot;

test.before(async () => {
  ({ entityFor, supersedes, stalenessScore, isStickyKind, entityKeyOfLabel } =
    await import(pathToFileURL(STALE).href));
  ({ foldSnapshots } = await import(pathToFileURL(SNAP).href));
  ({ pruneHistory, preparePrune, planPruneStrict } = await import(pathToFileURL(PRUNE).href));
  ({ ChunkSearch } = await import(pathToFileURL(CHUNKS).href));
  ({ collectRecallEntries, buildRecallMap } = await import(pathToFileURL(RECALL).href));
  ({ onRequest } = await import(pathToFileURL(MW).href));
  ({ resetMetrics, getMetricsSnapshot } = await import(pathToFileURL(METRICS).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));

// ~47 KB line-rich result (1000 lines). All tags below are the same length, so
// every field built from bigText has the same byte length S.
function bigText(tag, lines = 1000) {
  return tag + " " + "x".repeat(40) + "\n"
    + Array.from({ length: lines }, (_, i) => `${tag} line ${i} value=${"y".repeat(24)}`).join("\n");
}

// ~1.4 KB result for fold tests (above the 512-byte fold floor).
function foldText(tag) {
  return bigText(tag, 30);
}

function callRow(id, name, input) {
  return { role: "assistant", content: [{ type: "tool_use", id, name, input }] };
}
function resultRow(id, text) {
  return { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: false }] };
}

// Anthropic body: one exchange per history entry plus a current exchange.
// History results land at rows 2, 4, 6, ...; the current result is the last row.
function anthEx(exchanges, current) {
  const messages = [{ role: "user", content: "go" }];
  exchanges.forEach((e, i) => {
    messages.push(callRow("call-" + i, e.name, e.input));
    messages.push(resultRow("call-" + i, e.text));
  });
  messages.push(callRow("cur", current.name, current.input));
  messages.push(resultRow("cur", current.text));
  return { messages };
}

function resultText(body, row) {
  const block = body.messages[row].content[0];
  assert.equal(block.type, "tool_result");
  return block.content;
}

// Row indexes whose tool_result content changed between two bodies.
function changedRows(before, after) {
  const out = new Set();
  before.messages.forEach((row, i) => {
    if (JSON.stringify(row) !== JSON.stringify(after.messages[i])) out.add(i);
  });
  return out;
}

function rowOfBlock(body, obj) {
  for (let i = 0; i < body.messages.length; i++) {
    const content = body.messages[i].content;
    if (Array.isArray(content)) {
      for (const block of content) if (block === obj) return i;
    }
  }
  return -1;
}

// Stage counts of the most recent onRequest (same shape as the slim tests use).
const lastStages = () => {
  const snap = getMetricsSnapshot();
  const last = snap.recent[snap.recent.length - 1] || {};
  return last.stages || {};
};

// ---------------------------------------------------------------------------
// 1. entityFor: label extraction
// ---------------------------------------------------------------------------

test("entityFor labels document / command / errorcode / tool and returns null for no name", () => {
  const read = entityFor("Read", { file_path: "/src/a.js" });
  assert.equal(read.kind, "document");
  assert.equal(read.entity, "document:src/a.js");
  assert.equal(read.path, "/src/a.js");
  assert.equal(read.shape, "document\0/src/a.js");
  assert.equal(read.contentBearing, true);
  assert.deepEqual(read.range, { start: 1, end: Infinity });

  const cmd = entityFor("Bash", { command: "  npm run build  " });
  assert.equal(cmd.kind, "command");
  assert.equal(cmd.entity, "command:npm");
  assert.equal(cmd.shape, "command\0npm run build");
  assert.equal(cmd.command, "npm run build");
  assert.equal(cmd.contentBearing, false);
  assert.equal(cmd.range, null);

  const err = entityFor("Bash", { error: "ENOENT: no such file" });
  assert.equal(err.kind, "errorcode");
  assert.equal(err.entity, "errorcode:ENOENT");
  assert.equal(err.shape, "errorcode\0ENOENT");
  assert.equal(err.contentBearing, false);

  const tool = entityFor("Task", { description: "do x" });
  assert.equal(tool.kind, "tool");
  assert.equal(tool.entity, "tool:Task");
  assert.equal(tool.shape, "tool\0Task");
  assert.equal(tool.contentBearing, false);

  assert.equal(entityFor("", {}), null);
  assert.equal(entityFor(null, {}), null);
  assert.equal(entityFor(undefined, {}), null);
});

test("entityFor: path normalization and range parsing", () => {
  // "./" is stripped and "//" collapsed in the path/shape, but the facet keeps
  // the raw (sanitized) spelling — entity and shape are different vocabularies.
  const messy = entityFor("Read", { file_path: "./src//a.js" });
  assert.equal(messy.path, "src/a.js");
  assert.equal(messy.shape, "document\0src/a.js");
  assert.equal(messy.entity, "document:src//a.js");

  const ranged = entityFor("read_file", { file_path: "/x.js", offset: 10, limit: 20 });
  assert.deepEqual(ranged.range, { start: 10, end: 29 });

  const endLine = entityFor("Read", { file_path: "/x.js", start_line: 5, end_line: 12 });
  assert.deepEqual(endLine.range, { start: 5, end: 12 });

  // A write names the same document entity but is not content-bearing: it can
  // supersede for prune ordering (the file changed) but never for folding.
  const write = entityFor("Write", { file_path: "/x.js" });
  assert.equal(write.kind, "document");
  assert.equal(write.entity, "document:x.js");
  assert.equal(write.contentBearing, false);
  assert.deepEqual(write.range, { start: 1, end: Infinity });
});

test("entityFor: JSON-string args are parsed", () => {
  const fromJson = entityFor("Read", JSON.stringify({ file_path: "/j.js" }));
  assert.equal(fromJson.kind, "document");
  assert.equal(fromJson.path, "/j.js");
  const cmdJson = entityFor("Bash", JSON.stringify({ command: "git status" }));
  assert.equal(cmdJson.kind, "command");
  assert.equal(cmdJson.entity, "command:git");
});

// ---------------------------------------------------------------------------
// 2. supersedes: same entity AND same shape
// ---------------------------------------------------------------------------

test("supersedes needs same entity AND same shape", () => {
  const readA = entityFor("Read", { file_path: "/a.js" });
  const readA2 = entityFor("Read", { file_path: "/a.js" });
  const readB = entityFor("read_file", { file_path: "/b.js" });
  assert.equal(supersedes(readA2, readA), true);
  assert.equal(supersedes(readA, readB), false); // different file
  assert.equal(supersedes(readB, readA), false);
  // Same tool name, different entity: a read of one file never supersedes another.
  assert.equal(supersedes(entityFor("Read", { file_path: "/a.js" }),
    entityFor("Read", { file_path: "/b.js" })), false);
  assert.equal(supersedes(null, readA), false);
  assert.equal(supersedes(readA, null), false);
  assert.equal(supersedes(null, null), false);
});

test("supersedes: range coverage for reads", () => {
  const full = entityFor("Read", { file_path: "/a.js" });
  const ranged = entityFor("Read", { file_path: "/a.js", offset: 1, limit: 50 });
  const rangedOther = entityFor("Read", { file_path: "/a.js", offset: 51, limit: 50 });
  assert.equal(supersedes(ranged, full), false); // ranged newer never folds a full older copy
  assert.equal(supersedes(full, ranged), true); // full newer covers any older range
  assert.equal(supersedes(ranged, ranged), true); // identical range
  assert.equal(supersedes(rangedOther, ranged), false); // disjoint ranges
});

test("supersedes: command needs the full command, tool and errorcode never supersede", () => {
  const build = entityFor("Bash", { command: "npm run build" });
  const build2 = entityFor("Bash", { command: "npm run build" });
  const testCmd = entityFor("Bash", { command: "npm run test" });
  assert.equal(supersedes(build2, build), true);
  // Same family (npm), different command: not the same entity shape.
  assert.equal(supersedes(testCmd, build), false);
  // A bare tool name is too coarse to supersede anything.
  assert.equal(supersedes(entityFor("Task", { description: "x" }),
    entityFor("Task", { description: "x" })), false);
  // Error results are never pruned or folded, so they never supersede.
  assert.equal(supersedes(entityFor("Bash", { error: "ENOENT" }),
    entityFor("Bash", { error: "ENOENT" })), false);
});

test("supersedes: sanitization collision does not supersede (a b.js vs a-b.js)", () => {
  // Both paths sanitize to the same facet "document:a-b.js", but the shapes
  // differ, so neither supersedes the other.
  const spaced = entityFor("Read", { file_path: "/a b.js" });
  const dashed = entityFor("Read", { file_path: "/a-b.js" });
  assert.equal(spaced.entity, dashed.entity);
  assert.notEqual(spaced.shape, dashed.shape);
  assert.equal(supersedes(dashed, spaced), false);
  assert.equal(supersedes(spaced, dashed), false);
});

// ---------------------------------------------------------------------------
// 3. stalenessScore, isStickyKind, entityKeyOfLabel
// ---------------------------------------------------------------------------

test("stalenessScore: superseded 100, sticky -50, size step 8192 capped at 10", () => {
  assert.equal(stalenessScore({ superseded: true, sticky: false, bytes: 60000 }), 107);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: 60000 }), 7);
  assert.equal(stalenessScore({ superseded: true, sticky: true, bytes: 60000 }), 57);
  assert.equal(stalenessScore({ superseded: false, sticky: true, bytes: 60000 }), -43);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: 1000000 }), 10);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: 8191 }), 0);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: 8192 }), 1);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: 0 }), 0);
  assert.equal(stalenessScore({ superseded: false, sticky: false, bytes: undefined }), 0);
});

test("isStickyKind and entityKeyOfLabel", () => {
  assert.equal(isStickyKind("document"), true);
  assert.equal(isStickyKind("command"), true);
  assert.equal(isStickyKind("errorcode"), true);
  assert.equal(isStickyKind("tool"), false);
  assert.equal(isStickyKind("text"), false);
  assert.equal(entityKeyOfLabel("document:src/a.js#abcdef0123456789"), "document:src/a.js");
  assert.equal(entityKeyOfLabel("tool:Task#0123456789abcdef"), "tool:Task");
  assert.equal(entityKeyOfLabel("command:npm#0123456789abcdef"), "command:npm");
  assert.equal(entityKeyOfLabel("no-hash"), null);
  assert.equal(entityKeyOfLabel(""), null);
  assert.equal(entityKeyOfLabel(null), null);
  assert.equal(entityKeyOfLabel(42), null);
});

// ---------------------------------------------------------------------------
// 4. snapshotFold: entity-aware supersession
// ---------------------------------------------------------------------------

function foldBody(exchanges) {
  const messages = [{ role: "user", content: "go" }];
  exchanges.forEach((e, i) => {
    messages.push(callRow("call-" + i, e.name, e.input));
    messages.push(resultRow("call-" + i, e.text));
  });
  return { messages };
}

function foldIt(body) {
  const recallMap = buildRecallMap(collectRecallEntries(body, "anthropic", {}));
  return foldSnapshots(body, "anthropic", { snapshotFold: true }, null, recallMap);
}

test("fold: unknown-tool view folds when a newer Read of the same file exists", () => {
  const viewText = foldText("view-a");
  const readText = foldText("read-a");
  const body = foldBody([
    { name: "view", input: { path: "/src/a.js" }, text: viewText },
    { name: "Read", input: { file_path: "/src/a.js" }, text: readText },
  ]);
  assert.equal(foldIt(body), 1);
  const folded = resultText(body, 2);
  assert.ok(folded.startsWith("[stale snapshot:"));
  assert.ok(folded.includes('"/src/a.js"'));
  assert.ok(folded.includes("superseded by message 5 text 1"));
  assert.equal(resultText(body, 4), readText); // the superseder is untouched
});

test("fold: no content-bearing superseder, no fold", () => {
  const aText = foldText("view-a");
  const bText = foldText("view-b");
  const body = foldBody([
    { name: "view", input: { path: "/src/a.js" }, text: aText },
    { name: "view", input: { path: "/src/b.js" }, text: bText },
    { name: "Task", input: { description: "done" }, text: "current" },
  ]);
  assert.equal(foldIt(body), 0);
  assert.equal(resultText(body, 2), aText);
  assert.equal(resultText(body, 4), bText);
});

test("fold: ranged newer read does not fold a full-file older copy; full newer read does", () => {
  const fullText = foldText("full-a");
  const rangedText = foldText("ranged-a");
  const noFold = foldBody([
    { name: "Read", input: { file_path: "/src/a.js" }, text: fullText },
    { name: "Read", input: { file_path: "/src/a.js", offset: 1, limit: 50 }, text: rangedText },
  ]);
  assert.equal(foldIt(noFold), 0);
  assert.equal(resultText(noFold, 2), fullText);
  assert.equal(resultText(noFold, 4), rangedText);

  const yesFold = foldBody([
    { name: "Read", input: { file_path: "/src/a.js", offset: 1, limit: 50 }, text: rangedText },
    { name: "Read", input: { file_path: "/src/a.js" }, text: fullText },
  ]);
  assert.equal(foldIt(yesFold), 1);
  assert.ok(resultText(yesFold, 2).startsWith("[stale snapshot:"));
  assert.equal(resultText(yesFold, 4), fullText);
});

test("fold: same tool, different file does not fold (label collision)", () => {
  const aText = foldText("view-a");
  const bText = foldText("view-b");
  const readText = foldText("read-a");
  const body = foldBody([
    { name: "view", input: { path: "/src/a.js" }, text: aText },
    { name: "view", input: { path: "/src/b.js" }, text: bText },
    { name: "Read", input: { file_path: "/src/a.js" }, text: readText },
  ]);
  assert.equal(foldIt(body), 1);
  assert.ok(resultText(body, 2).startsWith("[stale snapshot:")); // /src/a.js folded
  assert.equal(resultText(body, 4), bText); // /src/b.js untouched
  assert.equal(resultText(body, 6), readText);
});

test("fold: tool-only results never fold", () => {
  const xText = foldText("task-x");
  const yText = foldText("task-y");
  const body = foldBody([
    { name: "Task", input: { description: "do x" }, text: xText },
    { name: "Task", input: { description: "do y" }, text: yText },
    { name: "Task", input: { description: "done" }, text: "current" },
  ]);
  assert.equal(foldIt(body), 0);
  assert.equal(resultText(body, 2), xText);
  assert.equal(resultText(body, 4), yText);
});

// ---------------------------------------------------------------------------
// 5. toolDedupe: entity-first fallback beyond the 6-try window
// ---------------------------------------------------------------------------

function cmdText(cmd, lines = 350) {
  return Array.from({ length: lines }, (_, i) => `${cmd} line ${i} value=${"y".repeat(24)}`).join("\n");
}

// Same file, edited: head, tail and one line per hundred changed, so no 6-line
// probe and no head/tail anchor matches, but long shared runs remain for the
// multiHunk diff.
function editedCmdText(cmd, lines = 350) {
  const changed = new Set([0, 1, 100, 200, 300, lines - 1]);
  return Array.from({ length: lines }, (_, i) =>
    changed.has(i)
      ? `${cmd} line ${i} EDITED value=${"z".repeat(24)}`
      : `${cmd} line ${i} value=${"y".repeat(24)}`).join("\n");
}

const DEDUPE_CMDS = ["npm run build", "git log", "ls -la", "find . -type f", "pwd",
  "cat README.md", "wc -l src", "head -20 src/a.js"];

test("dedupe: same-entity history result is tried first, beyond the 6-try window", () => {
  resetMetrics();
  const original = cmdText("npm run build");
  const edited = editedCmdText("npm run build");
  const exchanges = DEDUPE_CMDS.map((c) => ({
    name: "run_command", input: { command: c },
    text: c === "npm run build" ? original : cmdText(c),
  }));
  const body = anthEx(exchanges,
    { name: "run_command", input: { command: "npm run build" }, text: edited });
  onRequest(body, { protocol: "anthropic", options: {
    toolDedupeMode: "legacy", snapshotFold: false, historyTrim: false, metrics: true,
  } });
  const cur = resultText(body, body.messages.length - 1);
  assert.ok(cur.includes("[... message "), "edited re-read is deduped against the same-entity history result");
  assert.ok(cur.length < edited.length, "dedupe output is shorter than the edited text");
  assert.equal(lastStages().toolDedupe, 1);
});

test("dedupe: different entity does not dedupe (control)", () => {
  resetMetrics();
  const edited = editedCmdText("npm run build");
  const exchanges = DEDUPE_CMDS.map((c) => ({
    name: "run_command", input: { command: c },
    text: c === "npm run build" ? cmdText("npm run build") : cmdText(c),
  }));
  // Same edited text, but the call is a different command family (yarn, not npm):
  // no history entry carries that entity, so the fallback tries the 6 newest
  // (all wrong) and gives up.
  const body = anthEx(exchanges,
    { name: "run_command", input: { command: "yarn build" }, text: edited });
  onRequest(body, { protocol: "anthropic", options: {
    toolDedupeMode: "legacy", snapshotFold: false, historyTrim: false, metrics: true,
  } });
  assert.equal(resultText(body, body.messages.length - 1), edited);
  assert.equal(lastStages().toolDedupe || 0, 0);
});

// ---------------------------------------------------------------------------
// 6. chunks: 3-line same-entity probe fallback (unit)
// ---------------------------------------------------------------------------

test("chunks: 3-line probe finds the same-entity source when no 6-line probe matches", () => {
  const line = (tag, i) => `${tag}-${i} ${"x".repeat(24)}`;
  const shared = ["shared-a", "shared-b", "shared-c"].map((s) => s + " " + "x".repeat(24));
  // 200-line texts. The current text shares exactly one 3-line run with the
  // same-entity source, at lines 98-100 (the first probe center), and no
  // 6-line run with any source.
  const curLines = Array.from({ length: 200 }, (_, i) => line("cur", i));
  curLines[98] = shared[0]; curLines[99] = shared[1]; curLines[100] = shared[2];
  const srcALines = Array.from({ length: 200 }, (_, i) => line("srcA", i));
  srcALines[50] = shared[0]; srcALines[51] = shared[1]; srcALines[52] = shared[2];
  const srcBLines = Array.from({ length: 200 }, (_, i) => line("srcB", i));
  const cur = curLines.join("\n") + "\n";
  const srcA = srcALines.join("\n") + "\n";
  const srcB = srcBLines.join("\n") + "\n";

  const makeSearch = () => {
    const cs = new ChunkSearch(8 * 1024 * 1024);
    cs.remember({ text: srcA, ref: "a", cut: false, entity: "document:shared.js" });
    cs.remember({ text: srcB, ref: "b", cut: false, entity: "document:other.js" });
    return cs;
  };

  const calls = [];
  const diff = (target, entry) => {
    calls.push(entry.ref);
    return entry.entity === "document:shared.js" ? "[entity-diff]" : null;
  };
  const out = makeSearch().choose(cur, cur, new Set(), diff, () => true, false, null, "document:shared.js");
  assert.equal(out, "[entity-diff]");
  assert.deepEqual(calls, ["a"]);

  // Without the entity key the 3-line fallback never runs and nothing is found.
  const calls2 = [];
  const out2 = makeSearch().choose(cur, cur, new Set(),
    (t, e) => { calls2.push(e.ref); return "[x]"; }, () => true, false, null, undefined);
  assert.equal(out2, null);
  assert.deepEqual(calls2, []);

  // A wrong entity key also finds nothing.
  const out3 = makeSearch().choose(cur, cur, new Set(),
    () => "[x]", () => true, false, null, "document:nope.js");
  assert.equal(out3, null);
});

// ---------------------------------------------------------------------------
// 7. historyPrune ordering: superseded first, sticky last
// ---------------------------------------------------------------------------

const S = Buffer.byteLength(bigText("file-a"), "utf8");
assert.ok(S > 40000, `fixture field size ${S}`);
// Staleness ordering drives the LEGACY greedy pass (cacheAlign:false), which re-cuts the whole
// prefix on every call. The cache-aligned batch path deliberately commits in row (age) order so a
// settled marker is never withdrawn (see README, "Cache-aligned batch pruning"); its own stickiness
// guarantees are covered by test/history-prune.test.cjs. A greedy pass with `targetBytes` set so
// only one field's saving reaches it makes the ORDER decide what is pruned in a single call.
const PRUNE_OPTS_A = { triggerBytes: 4 * S - 1000, targetBytes: 3 * S + 1000, cacheAlign: false };
const readEx = (file, tag) => ({ name: "Read", input: { file_path: file }, text: bigText(tag) });

test("prune: superseded result is pruned before a still-current one of the same size", () => {
  const body = anthEx([
    readEx("/tmp/b.js", "file-b"), // row 2, current, old
    readEx("/tmp/c.js", "file-c"), // row 4, current
    readEx("/tmp/a.js", "file-a"), // row 6, superseded by row 8
    readEx("/tmp/a.js", "file-a"), // row 8, the superseder (latest complete group)
  ], readEx("/tmp/d.js", "file-d"));
  const before = clone(body);
  assert.equal(pruneHistory(body, "anthropic", PRUNE_OPTS_A), 2);
  assert.deepEqual([...changedRows(before, body)].sort((a, b) => a - b), [2, 6]);
  assert.ok(resultText(body, 6).startsWith("[history pruned:"));
  assert.equal(resultText(body, 4), bigText("file-c")); // still-current C survives
});

test("prune: without supersession the oldest goes first (control)", () => {
  const body = anthEx([
    readEx("/tmp/b.js", "file-b"), // row 2
    readEx("/tmp/c.js", "file-c"), // row 4
    readEx("/tmp/a.js", "file-a"), // row 6
    readEx("/tmp/z.js", "file-z"), // row 8, a different file: no supersession
  ], readEx("/tmp/d.js", "file-d"));
  const before = clone(body);
  assert.equal(pruneHistory(body, "anthropic", PRUNE_OPTS_A), 2);
  assert.deepEqual([...changedRows(before, body)].sort((a, b) => a - b), [2, 4]);
  assert.equal(resultText(body, 6), bigText("file-a")); // A survives in the control
});

test("prune: sticky still-current result is kept while a non-sticky one is pruned", () => {
  const ranged = bigText("file-y", 50);
  const R = Buffer.byteLength(ranged, "utf8");
  // Greedy with target 2S+3000: one field's saving clears it, so only the FIRST candidate goes.
  const opts = { triggerBytes: 2 * S + R + 1000, targetBytes: 2 * S + 3000, cacheAlign: false };
  const body = anthEx([
    readEx("/tmp/y.js", "file-y"), // row 2, full-file Y: sticky (re-read this turn)
    readEx("/tmp/x.js", "file-x"), // row 4, X: not sticky
    readEx("/tmp/z.js", "file-z"), // row 6, latest complete group, not a candidate
  ], { name: "Read", input: { file_path: "/tmp/y.js", offset: 1, limit: 50 }, text: ranged });
  const before = clone(body);
  // The current turn's ranged re-read of Y makes the full Y copy sticky
  // (score -45) but does NOT supersede it (a ranged read never covers a
  // full-file copy), so X (score 5) is pruned first and Y survives.
  assert.equal(pruneHistory(body, "anthropic", opts), 1);
  assert.deepEqual([...changedRows(before, body)].sort((a, b) => a - b), [4]);
  assert.equal(resultText(body, 2), bigText("file-y"));
});

test("prune: no resurrection across turns (turn-1 pruned rows stay pruned in turn 2)", () => {
  const turn1 = anthEx([
    readEx("/tmp/b.js", "file-b"),
    readEx("/tmp/c.js", "file-c"),
    readEx("/tmp/a.js", "file-a"),
    readEx("/tmp/a.js", "file-a"),
  ], readEx("/tmp/d.js", "file-d"));
  const before1 = clone(turn1);
  assert.equal(pruneHistory(turn1, "anthropic", PRUNE_OPTS_A), 2);
  const pruned1 = changedRows(before1, turn1);
  assert.deepEqual([...pruned1].sort((a, b) => a - b), [2, 6]);

  // Turn 2 appends a re-read of C after D. C is now superseded (by the new
  // re-read) but also sticky (its entity is in the focal turn), so it scores
  // 55, not 102 — still ahead of the current B (5), so the turn-1 set only grows.
  const turn2 = anthEx([
    readEx("/tmp/b.js", "file-b"),
    readEx("/tmp/c.js", "file-c"),
    readEx("/tmp/a.js", "file-a"),
    readEx("/tmp/a.js", "file-a"),
    readEx("/tmp/d.js", "file-d"),
  ], readEx("/tmp/c.js", "file-c"));
  const before2 = clone(turn2);
  assert.equal(pruneHistory(turn2, "anthropic", PRUNE_OPTS_A), 3);
  const pruned2 = changedRows(before2, turn2);
  assert.deepEqual([...pruned2].sort((a, b) => a - b), [2, 4, 6]);
  for (const row of pruned1) assert.ok(pruned2.has(row), `row ${row} resurrected`);
});

// ---------------------------------------------------------------------------
// 8. Interaction: a fold superseder is never also prune-planned
// ---------------------------------------------------------------------------

test("fold superseder is not double-treated by prune in the same request", () => {
  const body = anthEx([
    readEx("/tmp/a.js", "file-a"), // row 2, A1: folded by A2
    readEx("/tmp/a.js", "file-a"), // row 4, A2: fold superseder, pinned
    readEx("/tmp/b.js", "file-b"), // row 6, B
    readEx("/tmp/c.js", "file-c"), // row 8, C: latest complete group
  ], readEx("/tmp/d.js", "file-d"));
  const guard = preparePrune(body, "anthropic", { triggerBytes: 50000, targetBytes: 10000 }, {});
  assert.ok(guard, "preparePrune returns a guard");
  const recallMap = buildRecallMap(collectRecallEntries(body, "anthropic", {}));
  assert.equal(foldSnapshots(body, "anthropic", { snapshotFold: true }, guard, recallMap), 1);
  assert.ok(resultText(body, 2).startsWith("[stale snapshot:"));
  const plan = planPruneStrict(body.messages, "anthropic", guard);
  const plannedRows = new Set(plan.map((e) => rowOfBlock(body, e.obj)));
  assert.ok(!plannedRows.has(4), "fold superseder A2 is not prune-planned");
  assert.ok(plannedRows.has(6), "B is prune-planned");
});
