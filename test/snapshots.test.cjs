// Test for squeeze.snapshots.js — stale same-target snapshot folding.
//
// Run: node --test test/snapshots.test.cjs
//
// Contract under test:
//   - default-on; `snapshotFold:false` disables folding; `historyPrune:false` alone keeps history
//     untouched (the `C-only-off` rollback path in test/safe-defaults.test.cjs);
//   - only a newer *successful* result of the same target supersedes an older one;
//   - a Read folds only when full-file, same range, or a strictly wider range; different slices of
//     one file never fold each other;
//   - a shell command folds only when the same trimmed command is read-only (no redirection, pipe,
//     sequence or substitution) and is not `npm test`, `echo ... > f`, etc.;
//   - the marker names the surviving newer result, is plain ASCII, and is always shorter on the wire;
//   - error results, signed/protected fields and pinned rows are left untouched;
//   - all four protocols are covered;
//   - the row the marker points at is pinned so the same request's trim/prune cannot drop it;
//   - a future request carrying `[stale snapshot: ...]` never trips PRUNE_PASS.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const SNAP = path.resolve(__dirname, "..", "squeeze.snapshots.js");
const TRIM = path.resolve(__dirname, "..", "squeeze.history.js");
const PRUNE = path.resolve(__dirname, "..", "squeeze.prune.js");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");

let foldSnapshots, historyTrim, preparePrune, planPrune, onRequest;

test.before(async () => {
  ({ foldSnapshots } = await import(pathToFileURL(SNAP).href));
  ({ historyTrim } = await import(pathToFileURL(TRIM).href));
  ({ preparePrune, planPrune } = await import(pathToFileURL(PRUNE).href));
  ({ onRequest } = await import(pathToFileURL(MW).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const wire = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const MARK = /^\[stale snapshot: \d+ chars of "[^"]*" superseded by message \d+ text \d+\]( \[recall: [^\]]+\])?$/;

function bigFile(tag) {
  return tag + "\n" + Array.from({ length: 120 }, (_, i) => `${tag} line ${i} = ${"v".repeat(20)}`).join("\n");
}
const BIG = bigFile("# app.js");
assert.ok(BIG.length > 3000);

// ---------------------------------------------------------------------------
// Protocol fixtures. Each `call` is { id, name, input, output, isError? }. With `tail` a final
// model/assistant row closes the history so every result is foldable; without it the last result
// is the current turn (writable last row, as a live request has).
// Layout (both): row0 = user "go"; for call i: model row at 1+2i, result row at 2+2i.
// ---------------------------------------------------------------------------

function anth(calls, tail = true) {
  const messages = [{ role: "user", content: "go" }];
  calls.forEach((call) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: call.id, name: call.name, input: call.input }] });
    const block = { type: "tool_result", tool_use_id: call.id, content: call.output ?? "" };
    if (call.isError !== undefined) block.is_error = call.isError;
    messages.push({ role: "user", content: [block] });
  });
  if (tail) messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
  return { messages };
}

function chat(calls, tail = true) {
  const messages = [{ role: "user", content: "go" }];
  calls.forEach((call) => {
    messages.push({
      role: "assistant", content: null,
      tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } }],
    });
    messages.push({ role: "tool", tool_call_id: call.id, content: call.output ?? "" });
  });
  if (tail) messages.push({ role: "assistant", content: "done" });
  return { messages };
}

function responses(calls, tail = true) {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
  calls.forEach((call) => {
    input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) });
    input.push({ type: "function_call_output", call_id: call.id, output: call.output ?? "" });
  });
  if (tail) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] });
  return { input };
}

function gemini(calls, tail = true) {
  const contents = [{ role: "user", parts: [{ text: "go" }] }];
  calls.forEach((call) => {
    contents.push({ role: "model", parts: [{ functionCall: { id: call.id, name: call.name, args: call.input } }] });
    contents.push({ role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: call.output ?? "" } } }] });
  });
  if (tail) contents.push({ role: "model", parts: [{ text: "done" }] });
  return { contents };
}

const BUILD = { anthropic: anth, chat, responses, gemini };
const PROTOCOLS = ["anthropic", "chat", "responses", "gemini"];

// The result field for the i-th call (row 2 + 2i).
function resultAt(proto, body, i) {
  const k = 2 + i * 2;
  if (proto === "anthropic") return body.messages[k].content[0].content;
  if (proto === "chat") return body.messages[k].content;
  if (proto === "responses") return body.input[k].output;
  return body.contents[k].parts[0].functionResponse.response.output;
}

const readCall = (id, range = {}) => ({ id, name: "Read", input: { file_path: "/src/app.js", ...range }, output: BIG });

// ---------------------------------------------------------------------------
// 1. Reads: same file, full-file and range rules
// ---------------------------------------------------------------------------

test("same-file repeated full Read: every older copy folds, the newest survives", () => {
  for (const proto of PROTOCOLS) {
    const body = BUILD[proto]([readCall("a"), readCall("b"), readCall("c")]);
    const before = wire(body);
    assert.equal(foldSnapshots(body, proto, {}), 2, `${proto}: two older copies fold`);
    assert.match(resultAt(proto, body, 0), MARK, `${proto}: oldest folded`);
    assert.match(resultAt(proto, body, 1), MARK, `${proto}: second folded`);
    assert.equal(resultAt(proto, body, 2), BIG, `${proto}: newest survives verbatim`);
    assert.ok(wire(body) < before, `${proto}: folding shrinks the request`);
  }
});

test("full-file Read supersedes an older partial slice; a partial never supersedes a full read", () => {
  for (const proto of PROTOCOLS) {
    const body = BUILD[proto]([readCall("a", { offset: 10, limit: 20 }), readCall("b")]);
    assert.equal(foldSnapshots(body, proto, {}), 1, `${proto}: full read supersedes the partial`);
    assert.match(resultAt(proto, body, 0), MARK);
    assert.equal(resultAt(proto, body, 1), BIG);
  }
  for (const proto of PROTOCOLS) {
    const body = BUILD[proto]([readCall("a"), readCall("b", { offset: 3, limit: 5 })]);
    assert.equal(foldSnapshots(body, proto, {}), 0, `${proto}: a partial must not supersede a full read`);
    assert.equal(resultAt(proto, body, 0), BIG);
  }
});

test("identical range folds; non-overlapping 1-50 and 51-100 never fold each other", () => {
  for (const proto of PROTOCOLS) {
    const same = BUILD[proto]([readCall("a", { offset: 1, limit: 50 }), readCall("b", { offset: 1, limit: 50 })]);
    assert.equal(foldSnapshots(same, proto, {}), 1, `${proto}: the exact same range is the same snapshot`);
    const slices = BUILD[proto]([readCall("a", { offset: 1, limit: 50 }), readCall("b", { offset: 51, limit: 50 })]);
    assert.equal(foldSnapshots(slices, proto, {}), 0, `${proto}: 1-50 and 51-100 are different snapshots`);
    assert.equal(resultAt(proto, slices, 0), BIG);
  }
});

test("a strictly wider range supersedes; a merely overlapping one does not", () => {
  const wider = anth([readCall("a", { offset: 10, limit: 10 }), readCall("b", { offset: 5, limit: 30 })]);
  assert.equal(foldSnapshots(wider, "anthropic", {}), 1, "5-34 covers 10-19");
  const overlap = anth([readCall("a", { offset: 10, limit: 10 }), readCall("b", { offset: 15, limit: 30 })]);
  assert.equal(foldSnapshots(overlap, "anthropic", {}), 0, "15-44 does not cover 10-19");
});

test("different files never fold each other", () => {
  const body = anth([
    { id: "a", name: "Read", input: { file_path: "/src/a.js" }, output: BIG },
    { id: "b", name: "Read", input: { file_path: "/src/b.js" }, output: bigFile("# b.js") },
  ]);
  assert.equal(foldSnapshots(body, "anthropic", {}), 0);
});

test("directory/search tools fold only on the exact same canonical key", () => {
  // Same Glob pattern folds; a different pattern is a different result set.
  const sameGlob = anth([
    { id: "a", name: "Glob", input: { pattern: "**/*.ts" }, output: BIG },
    { id: "b", name: "Glob", input: { pattern: "**/*.ts" }, output: BIG },
  ]);
  assert.equal(foldSnapshots(sameGlob, "anthropic", {}), 1);
  const diffGlob = anth([
    { id: "a", name: "Glob", input: { pattern: "**/*.ts" }, output: BIG },
    { id: "b", name: "Glob", input: { pattern: "**/*.js" }, output: bigFile("# js") },
  ]);
  assert.equal(foldSnapshots(diffGlob, "anthropic", {}), 0);
  // A directory/search call without its identifying argument has no target and never folds.
  const noKey = anth([
    { id: "a", name: "Glob", input: {}, output: BIG },
    { id: "b", name: "Glob", input: {}, output: BIG },
  ]);
  assert.equal(foldSnapshots(noKey, "anthropic", {}), 0);
});

// ---------------------------------------------------------------------------
// 2. Shell: read-only repeats fold; mutating or piped commands never do
// ---------------------------------------------------------------------------

test("repeated read-only Bash folds (trimmed); mutating or piped Bash does not", () => {
  for (const proto of PROTOCOLS) {
    const ok = BUILD[proto]([
      { id: "a", name: "Bash", input: { command: "git diff" }, output: BIG },
      { id: "b", name: "Bash", input: { command: "  git diff  " }, output: BIG },
    ]);
    assert.equal(foldSnapshots(ok, proto, {}), 1, `${proto}: trimmed identical read-only command folds`);
    assert.match(resultAt(proto, ok, 0), MARK);
    assert.equal(resultAt(proto, ok, 1), BIG);
  }
  const mutating = [
    "npm test", "echo hi > f", "ls | grep x", "git status; rm -rf x", "git diff && make",
    "ls $(pwd)", "git log `whoami`", "find . -delete", "cat a >> b",
  ];
  for (const command of mutating) {
    for (const proto of ["anthropic", "chat"]) {
      const body = BUILD[proto]([
        { id: "a", name: "Bash", input: { command }, output: BIG },
        { id: "b", name: "Bash", input: { command }, output: BIG },
      ]);
      assert.equal(foldSnapshots(body, proto, {}), 0, `${proto}: "${command}" must not fold`);
      assert.equal(resultAt(proto, body, 0), BIG);
    }
  }
});

test("git status/git diff are read-only; a different read-only command is a different target", () => {
  const same = anth([
    { id: "a", name: "Bash", input: { command: "git status --short" }, output: BIG },
    { id: "b", name: "Bash", input: { command: "git status --short" }, output: BIG },
  ]);
  assert.equal(foldSnapshots(same, "anthropic", {}), 1);
  const different = anth([
    { id: "a", name: "Bash", input: { command: "git status" }, output: BIG },
    { id: "b", name: "Bash", input: { command: "git diff" }, output: BIG },
  ]);
  assert.equal(foldSnapshots(different, "anthropic", {}), 0, "different commands are different targets");
});

// ---------------------------------------------------------------------------
// 3. Safety: errors, signed/protected, disabled, threshold, size floor
// ---------------------------------------------------------------------------

test("error results are never folded and never supersede", () => {
  // Newest is an error: nothing supersedes the older successful read.
  for (const verdict of [true, "false", 1, null]) {
    const body = anth([{ ...readCall("a"), isError: undefined }, { ...readCall("b"), isError: verdict }]);
    assert.equal(foldSnapshots(body, "anthropic", {}), 0, `newest is_error:${JSON.stringify(verdict)} vetoes`);
    assert.equal(resultAt("anthropic", body, 0), BIG);
  }
  // Three reads: a success, b error, c success. a folds onto c; b stays verbatim.
  const mixed = anth([readCall("a"), { ...readCall("b"), isError: true }, readCall("c")]);
  assert.equal(foldSnapshots(mixed, "anthropic", {}), 1, "only the successful older copy folds");
  assert.match(resultAt("anthropic", mixed, 0), MARK);
  assert.equal(resultAt("anthropic", mixed, 1), BIG, "the error result stays verbatim");
  assert.equal(resultAt("anthropic", mixed, 2), BIG);
  // Gemini: an error response envelope is the same veto (newest result row is 2 + 2*1 = 4).
  const g = gemini([readCall("a"), readCall("b")]);
  g.contents[4].parts[0].functionResponse.response.error = "boom";
  assert.equal(foldSnapshots(g, "gemini", {}), 0);
  assert.equal(g.contents[2].parts[0].functionResponse.response.output, BIG);
});

test("a JSON failure envelope is not a successful snapshot", () => {
  const fail = JSON.stringify({ ok: false, stdout: BIG });
  const body = anth([{ ...readCall("a"), output: fail }, readCall("b")]);
  assert.equal(foldSnapshots(body, "anthropic", {}), 0);
});

test("a plain-text error result is not a successful snapshot (prose errors)", () => {
  // The error text must clear the 512-byte floor to reach the superseder check at all;
  // a short "Error: ENOENT…" alone never enters `found`, so the fixtures are long errors.
  const errEnoent = "Error: ENOENT: no such file or directory, open '/src/app.js'\n" + "detail ".repeat(120);
  assert.ok(errEnoent.length > 512);
  const enoent = anth([readCall("a"), { ...readCall("b"), output: errEnoent }]);
  assert.equal(foldSnapshots(enoent, "anthropic", {}), 0, "prose ENOENT is not a superseding snapshot");
  assert.equal(resultAt("anthropic", enoent, 0), BIG, "the older good copy stays verbatim");
  assert.equal(resultAt("anthropic", enoent, 1), errEnoent, "the error itself stays verbatim");

  // Same for a git fatal from a repeated read-only command.
  const fatal = "fatal: not a git repository (or any of the parent directories): .git\n" + "hint ".repeat(150);
  assert.ok(fatal.length > 512);
  const git = anth([
    { id: "a", name: "Bash", input: { command: "git diff" }, output: BIG },
    { id: "b", name: "Bash", input: { command: "git diff" }, output: fatal },
  ]);
  assert.equal(foldSnapshots(git, "anthropic", {}), 0, "prose git fatal is not a superseding snapshot");
  assert.equal(resultAt("anthropic", git, 0), BIG);

  // A prose error as the older copy is never folded away either.
  const oldErr = anth([{ ...readCall("a"), output: errEnoent }, readCall("b")]);
  assert.equal(foldSnapshots(oldErr, "anthropic", {}), 0, "a prose-error older copy is never folded");
  assert.equal(resultAt("anthropic", oldErr, 0), errEnoent, "the error text stays verbatim");

  // Control: "error" mentioned in passing (not on the first line) does not veto folding.
  const passing = anth([
    readCall("a"),
    { ...readCall("b"), output: "file contents follow\nError: this line is file content, not a tool error\n" + "x".repeat(3000) },
  ]);
  assert.equal(foldSnapshots(passing, "anthropic", {}), 1, "mid-text 'error' does not veto");

  // Control: the same shape with a genuine successful newer result still folds.
  const ok = anth([readCall("a"), readCall("b")]);
  assert.equal(foldSnapshots(ok, "anthropic", {}), 1, "genuine success still folds");
  assert.match(resultAt("anthropic", ok, 0), MARK);
});

test("signed / protected fields and pinned rows are untouched", () => {
  // A signed tool_result block (row 2) is not a usable snapshot; only the newer read remains.
  const body = anth([readCall("a"), readCall("b")]);
  body.messages[2].content[0].signature = "SIG";
  assert.equal(foldSnapshots(body, "anthropic", {}), 0, "signed block left alone");
  // A pinned row (as the prune preflight would record it) is never folded.
  const pinned = anth([readCall("a"), readCall("b")]);
  const guard = {
    protected: false, pinnedRows: new Set([2]), textSourceRows: new Set(),
    pinnedFields: new Map(), protectedThroughRow: 0,
  };
  assert.equal(foldSnapshots(pinned, "anthropic", {}, guard), 0, "pinned row kept verbatim");
  // A protected request does nothing at all.
  const prot = anth([readCall("a"), readCall("b")]);
  assert.equal(foldSnapshots(prot, "anthropic", {}, { protected: true }), 0);
  assert.equal(prot.messages[2].content[0].content, BIG);
});

test("snapshotFold:false and the prune-off rollback path both leave history byte-identical", () => {
  for (const proto of PROTOCOLS) {
    const body = BUILD[proto]([readCall("a"), readCall("b")]);
    const before = JSON.stringify(body);
    assert.equal(foldSnapshots(body, proto, { snapshotFold: false }), 0);
    assert.equal(JSON.stringify(body), before, `${proto}: snapshotFold:false is a no-op`);
    // `historyPrune:false` without an explicit snapshotFold keeps the C-only-off promise.
    assert.equal(foldSnapshots(body, proto, { historyPrune: false }), 0);
    assert.equal(JSON.stringify(body), before, `${proto}: historyPrune:false leaves history untouched`);
    // An explicit snapshotFold:true overrides the prune-off default.
    assert.equal(foldSnapshots(body, proto, { historyPrune: false, snapshotFold: true }), 1);
  }
});

test("only fields above minBytes fold", () => {
  const small = "x".repeat(200);
  const body = anth([
    { id: "a", name: "Read", input: { file_path: "/f" }, output: small },
    { id: "b", name: "Read", input: { file_path: "/f" }, output: small },
  ]);
  assert.equal(foldSnapshots(body, "anthropic", {}), 0, "below the default 512-byte floor");
  assert.equal(foldSnapshots(body, "anthropic", { minBytes: 100 }), 1, "custom floor folds it");
});

// ---------------------------------------------------------------------------
// 4. Marker shape and idempotence
// ---------------------------------------------------------------------------

test("the marker is one printable ASCII line naming the surviving result", () => {
  const body = anth([readCall("a"), readCall("b")]);
  foldSnapshots(body, "anthropic", {});
  const marker = body.messages[2].content[0].content;
  assert.match(marker, MARK);
  assert.equal(marker, marker.trim(), "no leading/trailing whitespace");
  assert.doesNotMatch(marker, /[^\x20-\x7e]/, "printable ASCII only");
  assert.match(marker, /superseded by message 5 text 1/, "names the newest result row (1-based) and its text ordinal");
  assert.equal(marker.includes("\n"), false);
});

test("no dangling 'text 0' marker when the superseding field has no ordinal", () => {
  // A message with >256 content blocks makes visitText bail out (its 256-block walk cap),
  // so ordinalOf() finds no ordinal for the tool result — while collect() still sees it.
  // Before the fix the fold wrote "superseded by message 5 text 0"; now the group is skipped.
  const wide = (id, output) => {
    const blocks = Array.from({ length: 300 }, () => ({ type: "text", text: "filler" }));
    blocks.push({ type: "tool_result", tool_use_id: id, content: output });
    return blocks;
  };
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/src/app.js" } }] },
    { role: "user", content: wide("a", BIG) },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "/src/app.js" } }] },
    { role: "user", content: wide("b", BIG) },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
  ] };
  assert.equal(foldSnapshots(body, "anthropic", {}), 0, "no fold when the superseder has no ordinal");
  assert.equal(body.messages[2].content[300].content, BIG, "older copy stays verbatim");
  assert.equal(body.messages[4].content[300].content, BIG, "newer copy stays verbatim");
  assert.doesNotMatch(JSON.stringify(body), /text 0\]/, "no 'text 0' marker anywhere");
});

test("a second pass changes nothing (markers are recognized as already rewritten)", () => {
  const body = anth([readCall("a"), readCall("b"), readCall("c")]);
  assert.equal(foldSnapshots(body, "anthropic", {}), 2);
  const after = JSON.stringify(body);
  assert.equal(foldSnapshots(body, "anthropic", {}), 0, "idempotent");
  assert.equal(JSON.stringify(body), after);
});

// ---------------------------------------------------------------------------
// 5. Pin the superseding row, so later trim/prune keep it
// ---------------------------------------------------------------------------

test("the marker's target row is pinned for the same request's trim and prune", () => {
  const bOutput = bigFile("# app.js v2");
  const body = anth([{ ...readCall("a"), output: BIG }, { ...readCall("b"), output: bOutput }]);
  const guard = preparePrune(clone(body), "anthropic", { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 });
  assert.ok(guard, "preflight ran");
  assert.equal(foldSnapshots(body, "anthropic", {}, guard), 1);
  // The newest read is row 4 (0-based). The guard must now protect it.
  assert.ok(guard.pinnedRows.has(4), "superseding row pinned in pinnedRows");
  assert.ok(guard.textSourceRows.has(4), "superseding row pinned in textSourceRows");
  // Trim/prune in the same request must leave that row verbatim.
  const trimmed = historyTrim(body, "anthropic", { maxToolLength: 300 }, guard);
  const rows = trimmed ? trimmed.messages : body.messages;
  assert.equal(rows[4].content[0].content, bOutput, "trim kept the pinned snapshot");
  const plan = planPrune(rows, "anthropic", guard);
  assert.ok(!plan.some((p) => p.obj === rows[4].content[0]), "prune did not replace the pinned snapshot");
});

test("the current turn's own output is never folded", () => {
  // Three reads, the last one the current turn (no closing model row). The current-turn copy is the
  // newest snapshot and survives untouched; the two older historical reads fold onto it.
  const body = anth([
    { ...readCall("a"), output: BIG },
    { ...readCall("b"), output: bigFile("# v2") },
    { ...readCall("c"), output: bigFile("# v3") },
  ], false);
  const currentBefore = JSON.stringify(body.messages[6]);
  assert.equal(foldSnapshots(body, "anthropic", {}), 2, "the older historical reads fold");
  assert.match(body.messages[2].content[0].content, MARK);
  assert.match(body.messages[4].content[0].content, MARK);
  assert.equal(JSON.stringify(body.messages[6]), currentBefore, "current-turn result untouched");
});

// ---------------------------------------------------------------------------
// 6. Middleware integration: a future request carrying the marker is stable
// ---------------------------------------------------------------------------

test("middleware folds stale snapshots and a later request carrying the marker does not trip PRUNE_PASS", () => {
  const body = anth([readCall("a"), readCall("b"), readCall("c")], false); // last result = current turn
  const before = wire(body);
  onRequest(body, { protocol: "anthropic", options: { cacheControl: "off" } });
  assert.ok(wire(body) <= before, "the middleware pass did not grow the request");
  const marker = body.messages[2].content[0].content;
  assert.match(marker, MARK, "the middleware folded the older read");

  // A follow-up request that carries the marker text must pass the prune preflight safely.
  const next = clone(body);
  next.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "d", name: "Read", input: { file_path: "/src/app.js" } }] });
  next.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "d", content: "fresh" }] });
  assert.doesNotThrow(() => preparePrune(clone(next), "anthropic", { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }),
    "the marker parses without PRUNE_PASS");
  onRequest(next, { protocol: "anthropic", options: { cacheControl: "off" } });
  assert.match(next.messages[2].content[0].content, /^\[stale snapshot: /, "marker survives the next pass");
});

test("middleware leaves fully-off requests byte-identical", () => {
  for (const proto of PROTOCOLS) {
    const body = BUILD[proto]([readCall("a"), readCall("b")], false); // writable last row
    const before = JSON.stringify(body);
    onRequest(body, { protocol: proto, options: { toolDedupe: false, historyPrune: false, snapshotFold: false, historyTrim: false } });
    assert.equal(JSON.stringify(body), before, `${proto}: fully-off is byte-identical`);
  }
});