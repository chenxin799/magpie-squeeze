// Tests for squeeze.inputs.js — the AC5 tool-call input pruning step (supersedeWrites & purgeErrors).
//
// Run: node --test test/input-prune.test.cjs
//
// Contract under test:
//   - Default-on, configurable; `inputPrune:false`, or `historyPrune:false` without `inputPrune:true`,
//     leaves the request byte-for-byte untouched (so safe-defaults' rollback path stays identical).
//   - supersedeWrites: a historical Write/Edit on path P whose bulky payload is followed by a later
//     complete successful full Read (no offset/limit) or full Write on P is replaced by a one-line ASCII
//     marker. Partial-range Reads and failed Reads do NOT supersede. The superseding evidence row is
//     pinned so historyPrune cannot delete it.
//   - purgeErrors: a historical failed tool call's bulky input is replaced only after >= errorTurnDelay
//     (default 4) model turns; the error tool_result itself stays verbatim.
//   - All four protocols: anthropic, chat, responses (incl. custom_tool_call), gemini.
//   - Safety: signed / cache_control / guarded rows are untouched; a future request already carrying an
//     `[input pruned: ...]` marker does not trigger PRUNE_PASS.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const INPUTS = path.resolve(__dirname, "..", "squeeze.inputs.js");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
const PRUNE = path.resolve(__dirname, "..", "squeeze.prune.js");
let pruneToolInputs, onRequest, preparePrune, planPrune, PRUNE_PASS;

test.before(async () => {
  ({ pruneToolInputs } = await import(pathToFileURL(INPUTS).href));
  ({ onRequest } = await import(pathToFileURL(MW).href));
  ({ preparePrune, planPrune, PRUNE_PASS } = await import(pathToFileURL(PRUNE).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const wire = (v) => JSON.stringify(v);
const MARK_SUP = /^\[input pruned: \d+ chars of "[^"]*" on "[^"]*" superseded by message \d+\]( \[recall: [^\]]+\])?$/;
const MARK_ERR = /^\[input pruned: \d+ chars of failed "[^"]*" purged after \d+ turns\]( \[recall: [^\]]+\])?$/;

// A big payload (~3 KB) so a marker is always much shorter and JSON wire strictly shrinks.
const HUGE = "x".repeat(3000);
const BIG = "y".repeat(3000);

// ---------------------------------------------------------------------------
// Anthropic fixture builder. Each turn pushes an assistant tool_use row + a user tool_result row;
// a final current turn is appended. `results[i].is_error` sets the result error flag.
// ---------------------------------------------------------------------------
function anthropic(turns, current = { id: "cur", name: "bash", input: {}, content: "current" }) {
  const messages = [{ role: "user", content: "go" }];
  for (const t of turns) {
    const content = t.calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input }));
    messages.push({ role: "assistant", content });
    messages.push({ role: "user", content: t.results.map((r) => {
      const b = { type: "tool_result", tool_use_id: r.id, content: r.content };
      if (r.is_error !== undefined) b.is_error = r.is_error;
      return b;
    }) });
  }
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: current.id, name: current.name, input: current.input }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: current.id, content: current.content }] });
  return { messages };
}

// Supersede fixture: Write turn 0 (HUGE) -> Read turn 1 -> bash turn 2 (latest complete history) -> current.
function supersedeAnthropic(readInput, opts = {}) {
  return anthropic([
    { calls: [{ id: "w0", name: "Write", input: { file_path: "/a.js", content: HUGE } }],
      results: [{ id: "w0", content: "ok" }] },
    { calls: [{ id: "r1", name: "Read", input: readInput }],
      results: [{ id: "r1", content: opts.readResult || ("FULL " + HUGE), is_error: opts.readError }] },
    { calls: [{ id: "b2", name: "bash", input: { command: "echo hi" } }],
      results: [{ id: "b2", content: "hi" }] },
  ]);
}

// ---------------------------------------------------------------------------
// 1. supersedeWrites
// ---------------------------------------------------------------------------     

test("supersedeWrites: a Write input superseded by a later successful full Read is pruned", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  const n = pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(n, 1, "one bulky field pruned");
  assert.match(body.messages[1].content[0].input.content, MARK_SUP);
  assert.equal(body.messages[1].content[0].input.file_path, "/a.js", "path key preserved");
  assert.equal(body.messages[1].content[0].id, "w0", "call id preserved");
  // The whole tool_use input is still a valid object with the identity keys intact.
  assert.deepEqual(Object.keys(body.messages[1].content[0].input).sort(), ["content", "file_path"]);
});

test("supersedeWrites: a later full Write also supersedes; partial-range Read does not", () => {
  // Full Write on the same path supersedes.
  const byWrite = anthropic([
    { calls: [{ id: "w0", name: "Edit", input: { file_path: "/a.js", old_string: HUGE, new_string: HUGE } }],
      results: [{ id: "w0", content: "ok" }] },
    { calls: [{ id: "w1", name: "Write", input: { file_path: "/a.js", content: "whole new file" } }],
      results: [{ id: "w1", content: "ok" }] },
    { calls: [{ id: "b2", name: "bash", input: { command: "echo hi" } }],
      results: [{ id: "b2", content: "hi" }] },
  ]);
  assert.equal(pruneToolInputs(byWrite, "anthropic", {}, null), 2, "both bulky fields of the Edit pruned");

  // Partial-range Read (offset/limit set) does NOT supersede.
  const ranged = supersedeAnthropic({ file_path: "/a.js", offset: 10, limit: 50 });
  assert.equal(pruneToolInputs(ranged, "anthropic", {}, null), 0, "partial Read leaves the write whole");
  assert.equal(ranged.messages[1].content[0].input.content, HUGE);

  // StartLine/EndLine also count as a range and do NOT supersede.
  const sl = supersedeAnthropic({ file_path: "/a.js", StartLine: 1, EndLine: 9 });
  assert.equal(pruneToolInputs(sl, "anthropic", {}, null), 0, "StartLine/EndLine leaves the write whole");
});

test("supersedeWrites: a failed Read does NOT supersede; a Read of a different path does not", () => {
  const failed = supersedeAnthropic({ file_path: "/a.js" }, { readError: true });
  assert.equal(pruneToolInputs(failed, "anthropic", {}, null), 0, "failed Read is not evidence");
  assert.equal(failed.messages[1].content[0].input.content, HUGE);

  const otherPath = supersedeAnthropic({ file_path: "/b.js" });
  assert.equal(pruneToolInputs(otherPath, "anthropic", {}, null), 0, "different path does not supersede");
});

test("supersedeWrites: a Read returning a plain-text error does NOT supersede", () => {
  // No is_error flag, no JSON envelope — just prose. Before the fix the Read counted as
  // successful evidence and the older Write payload was deleted.
  const enoent = supersedeAnthropic({ file_path: "/a.js" },
    { readResult: "Error: ENOENT: no such file or directory, open '/a.js'" });
  assert.equal(pruneToolInputs(enoent, "anthropic", {}, null), 0, "prose ENOENT is not superseding evidence");
  assert.equal(enoent.messages[1].content[0].input.content, HUGE);

  const fatal = supersedeAnthropic({ file_path: "/a.js" },
    { readResult: "fatal: not a git repository (or any of the parent directories): .git" });
  assert.equal(pruneToolInputs(fatal, "anthropic", {}, null), 0, "prose git fatal is not superseding evidence");
  assert.equal(fatal.messages[1].content[0].input.content, HUGE);

  // Control: the same shape with a genuine successful Read still prunes.
  const ok = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(ok, "anthropic", {}, null), 1, "genuine success still supersedes");
});

test("supersedeWrites: the superseding Read evidence row is pinned from historyPrune", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" }, { readResult: BIG });
  const guard = preparePrune(body, "anthropic", { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 });
  const n = pruneToolInputs(body, "anthropic", {}, guard);
  assert.equal(n, 1, "write input pruned");
  // Read call row is index 3, its result row index 4; both must be pinned so prune keeps them.
  assert.ok(guard.pinnedRows.has(3), "superseding Read call row pinned");
  assert.ok(guard.pinnedRows.has(4), "superseding Read result row pinned");
  assert.ok(guard.textSourceRows.has(4), "superseding Read result row also a text source");
  const plan = planPrune(body.messages, "anthropic", guard);
  assert.equal(plan.some((p) => p.obj === body.messages[4].content[0]), false, "pinned evidence not pruned");
  assert.equal(body.messages[4].content[0].content, BIG, "superseding evidence kept verbatim");
});

test("supersedeWrites: a path-only / tiny input below minBytes is untouched", () => {
  const body = anthropic([
    { calls: [{ id: "w0", name: "Write", input: { file_path: "/a.js", content: "hi" } }],
      results: [{ id: "w0", content: "ok" }] },
    { calls: [{ id: "r1", name: "Read", input: { file_path: "/a.js" } }],
      results: [{ id: "r1", content: "FULL" }] },
    { calls: [{ id: "b2", name: "bash", input: { command: "echo hi" } }],
      results: [{ id: "b2", content: "hi" }] },
  ]);
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 0, "minBytes keeps small inputs");
  assert.equal(body.messages[1].content[0].input.content, "hi");

  // Raising minBytes above the payload also leaves it whole.
  const big = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(big, "anthropic", { inputPrune: { minBytes: 100000 } }, null), 0);
});

test("supersedeWrites: idempotent — a second pass changes nothing", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 1);
  const after = wire(body);
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 0, "already-pruned marker is inert");
  assert.equal(wire(body), after);
});

test("supersedeWrites: a MultiEdit array payload (edits) is pruned, not crashed on", () => {
  // Regression: squeeze.inputs.js used the undefined `jsonLen(v)` for array fields, so any
  // prunable call with an array-valued field >= minBytes (MultiEdit `edits`, NotebookEdit
  // cell arrays) threw ReferenceError out of pruneToolInputs.
  const edits = [
    { old_string: "a".repeat(1500), new_string: "b".repeat(1500) },
    { old_string: "c".repeat(1500), new_string: "d".repeat(1500) },
  ];
  const body = anthropic([
    { calls: [{ id: "m0", name: "MultiEdit", input: { file_path: "/a.js", edits } }],
      results: [{ id: "m0", content: "ok" }] },
    { calls: [{ id: "r1", name: "Read", input: { file_path: "/a.js" } }],
      results: [{ id: "r1", content: "FULL " + HUGE }] },
    { calls: [{ id: "b2", name: "bash", input: { command: "echo hi" } }],
      results: [{ id: "b2", content: "hi" }] },
  ]);
  const n = pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(n, 1, "the edits array counts as one pruned field");
  const input = body.messages[1].content[0].input;
  assert.ok(Array.isArray(input.edits) && input.edits.length === 1, "array replaced by a 1-element marker array");
  assert.match(input.edits[0], MARK_SUP);
  assert.equal(input.file_path, "/a.js", "path key preserved");
});

test("supersedeWrites: string and array fields in one call are pruned together (no half-pruned state)", () => {
  // The string field sorts before the array field in the same input object: before the
  // atomicity fix the string was already replaced in place when the array branch threw,
  // leaving the call half-pruned. Replacements are now computed first, then committed.
  const body = anthropic([
    { calls: [{ id: "m0", name: "MultiEdit", input: { file_path: "/a.js", content: HUGE,
      edits: [{ old_string: "a".repeat(1500), new_string: "b".repeat(1500) }] } }],
      results: [{ id: "m0", content: "ok" }] },
    { calls: [{ id: "r1", name: "Read", input: { file_path: "/a.js" } }],
      results: [{ id: "r1", content: "FULL " + HUGE }] },
    { calls: [{ id: "b2", name: "bash", input: { command: "echo hi" } }],
      results: [{ id: "b2", content: "hi" }] },
  ]);
  const n = pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(n, 2, "both the string and the array field are pruned");
  const input = body.messages[1].content[0].input;
  assert.match(input.content, MARK_SUP);
  assert.ok(Array.isArray(input.edits) && input.edits.length === 1);
  assert.match(input.edits[0], MARK_SUP);
  assert.deepEqual(Object.keys(input).sort(), ["content", "edits", "file_path"], "identity keys intact");
});

// ---------------------------------------------------------------------------
// 2. purgeErrors
// ---------------------------------------------------------------------------

function errorFixture(extraTurns) {
  const turns = [
    { calls: [{ id: "w0", name: "Write", input: { file_path: "/a.js", content: HUGE } }],
      results: [{ id: "w0", content: "ENOENT: no such file", is_error: true }] },
  ];
  for (let i = 1; i <= extraTurns; i++) {
    turns.push({ calls: [{ id: "t" + i, name: "bash", input: { command: "x" } }],
      results: [{ id: "t" + i, content: "ok" }] });
  }
  return anthropic(turns);
}

test("purgeErrors: a failed Write input is purged only after >= errorTurnDelay (4) turns", () => {
  const at3 = errorFixture(3); // 3 model turns after the failed call -> not yet
  assert.equal(pruneToolInputs(at3, "anthropic", {}, null), 0, "3 turns: kept verbatim");
  assert.equal(at3.messages[1].content[0].input.content, HUGE);

  const at4 = errorFixture(4); // exactly 4 -> purge
  assert.equal(pruneToolInputs(at4, "anthropic", {}, null), 1, "4 turns: purged");
  assert.match(at4.messages[1].content[0].input.content, MARK_ERR);
  assert.equal(at4.messages[1].content[0].input.file_path, "/a.js", "path key preserved");

  // Later turns must keep the exact same marker string so upstream prefix caches are preserved.
  const at5 = errorFixture(5);
  const at7 = errorFixture(7);
  assert.equal(pruneToolInputs(at5, "anthropic", {}, null), 1);
  assert.equal(pruneToolInputs(at7, "anthropic", {}, null), 1);
  assert.equal(at5.messages[1].content[0].input.content, at4.messages[1].content[0].input.content,
    "marker stays byte-identical on turn N+1");
  assert.equal(at7.messages[1].content[0].input.content, at4.messages[1].content[0].input.content,
    "marker stays byte-identical on turn N+3");
});

test("purgeErrors: the error tool_result itself stays verbatim", () => {
  const body = errorFixture(4);
  const errText = body.messages[2].content[0].content;
  assert.equal(errText, "ENOENT: no such file", "error result intact before");
  pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(body.messages[2].content[0].content, "ENOENT: no such file", "error result intact after");
  assert.equal(body.messages[2].content[0].is_error, true, "is_error flag preserved");
});

test("purgeErrors: a custom errorTurnDelay of 2 purges sooner; 1 keeps a single-turn gap", () => {
  const at1 = errorFixture(1);
  assert.equal(pruneToolInputs(at1, "anthropic", { inputPrune: { errorTurnDelay: 2 } }, null), 0, "1 turn < 2");
  const at2 = errorFixture(2);
  assert.equal(pruneToolInputs(at2, "anthropic", { inputPrune: { errorTurnDelay: 2 } }, null), 1, "2 turns >= 2");
});

test("purgeErrors: a Bash (non-write) failure with a big input is also purged", () => {
  const body = anthropic([
    { calls: [{ id: "b0", name: "Bash", input: { command: HUGE } }],
      results: [{ id: "b0", content: "exit 1", is_error: true }] },
    { calls: [{ id: "t1", name: "bash", input: {} }], results: [{ id: "t1", content: "ok" }] },
    { calls: [{ id: "t2", name: "bash", input: {} }], results: [{ id: "t2", content: "ok" }] },
    { calls: [{ id: "t3", name: "bash", input: {} }], results: [{ id: "t3", content: "ok" }] },
    { calls: [{ id: "t4", name: "bash", input: {} }], results: [{ id: "t4", content: "ok" }] },
  ]);
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 1);
  assert.match(body.messages[1].content[0].input.command, MARK_ERR);
});

test("purgeErrors: a Bash failure reported as plain text (no is_error flag) purges the failed call's input", () => {
  const body = anthropic([
    { calls: [{ id: "b0", name: "Bash", input: { command: HUGE } }],
      results: [{ id: "b0", content: "fatal: not a git repository (or any of the parent directories): .git" }] },
    { calls: [{ id: "t1", name: "bash", input: {} }], results: [{ id: "t1", content: "ok" }] },
    { calls: [{ id: "t2", name: "bash", input: {} }], results: [{ id: "t2", content: "ok" }] },
    { calls: [{ id: "t3", name: "bash", input: {} }], results: [{ id: "t3", content: "ok" }] },
    { calls: [{ id: "t4", name: "bash", input: {} }], results: [{ id: "t4", content: "ok" }] },
  ]);
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 1, "prose fatal counts as a failed call");
  assert.match(body.messages[1].content[0].input.command, MARK_ERR);
  assert.equal(body.messages[2].content[0].content,
    "fatal: not a git repository (or any of the parent directories): .git", "error result verbatim");
});

test("purgeErrors: prose merely mentioning 'error' in passing is not a failure", () => {
  // Only the first line is inspected: a successful result whose later lines mention the
  // word "error" must not be misread as a failure.
  const body = anthropic([
    { calls: [{ id: "b0", name: "Bash", input: { command: HUGE } }],
      results: [{ id: "b0", content: "all checks passed\n(the log mentions the word error in passing, twice: error error)" }] },
    { calls: [{ id: "t1", name: "bash", input: {} }], results: [{ id: "t1", content: "ok" }] },
    { calls: [{ id: "t2", name: "bash", input: {} }], results: [{ id: "t2", content: "ok" }] },
    { calls: [{ id: "t3", name: "bash", input: {} }], results: [{ id: "t3", content: "ok" }] },
    { calls: [{ id: "t4", name: "bash", input: {} }], results: [{ id: "t4", content: "ok" }] },
  ]);
  assert.equal(pruneToolInputs(body, "anthropic", {}, null), 0, "passing mention is not a failure");
  assert.equal(body.messages[1].content[0].input.command, HUGE);
});

// ---------------------------------------------------------------------------
// 3. Multi-protocol
// ---------------------------------------------------------------------------

test("chat: Write arguments JSON superseded by a full Read on the same path", () => {
  const messages = [{ role: "user", content: "go" }];
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "w0", type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: "/a.js", content: HUGE }) } }] });
  messages.push({ role: "tool", tool_call_id: "w0", content: "ok" });
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "r1", type: "function", function: { name: "Read", arguments: JSON.stringify({ file_path: "/a.js" }) } }] });
  messages.push({ role: "tool", tool_call_id: "r1", content: "FULL " + HUGE });
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "b2", type: "function", function: { name: "bash", arguments: "{}" } }] });
  messages.push({ role: "tool", tool_call_id: "b2", content: "hi" });
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "cur", type: "function", function: { name: "bash", arguments: "{}" } }] });
  messages.push({ role: "tool", tool_call_id: "cur", content: "cur" });

  const n = pruneToolInputs({ messages }, "chat", {}, null);
  assert.equal(n, 1);
  const args = messages[1].tool_calls[0].function.arguments;
  const parsed = JSON.parse(args); // must remain valid JSON
  assert.match(parsed.content, MARK_SUP);
  assert.equal(parsed.file_path, "/a.js", "path key preserved in JSON arguments");
});

test("chat: a failed Write arguments JSON purged after 4 turns; error result verbatim", () => {
  const messages = [{ role: "user", content: "go" }];
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "w0", type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: "/a.js", content: HUGE }) } }] });
  messages.push({ role: "tool", tool_call_id: "w0", content: JSON.stringify({ is_error: true, error: "boom" }) });
  for (let i = 1; i <= 4; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [
      { id: "t" + i, type: "function", function: { name: "bash", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: "t" + i, content: "ok" });
  }
  messages.push({ role: "assistant", content: null, tool_calls: [
    { id: "cur", type: "function", function: { name: "bash", arguments: "{}" } }] });
  messages.push({ role: "tool", tool_call_id: "cur", content: "cur" });

  const n = pruneToolInputs({ messages }, "chat", {}, null);
  assert.equal(n, 1);
  const parsed = JSON.parse(messages[1].tool_calls[0].function.arguments);
  assert.match(parsed.content, MARK_ERR);
  assert.equal(messages[2].content, JSON.stringify({ is_error: true, error: "boom" }), "error result verbatim");
});

test("responses: function_call arguments superseded by a full Read", () => {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
  input.push({ type: "function_call", call_id: "w0", name: "Write", arguments: JSON.stringify({ file_path: "/a.js", content: HUGE }) });
  input.push({ type: "function_call_output", call_id: "w0", output: "ok" });
  input.push({ type: "function_call", call_id: "r1", name: "Read", arguments: JSON.stringify({ file_path: "/a.js" }) });
  input.push({ type: "function_call_output", call_id: "r1", output: "FULL " + HUGE });
  input.push({ type: "function_call", call_id: "b2", name: "bash", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "b2", output: "hi" });
  input.push({ type: "function_call", call_id: "cur", name: "bash", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "cur", output: "cur" });

  const n = pruneToolInputs({ input }, "responses", {}, null);
  assert.equal(n, 1);
  const parsed = JSON.parse(input[1].arguments);
  assert.match(parsed.content, MARK_SUP);
  assert.equal(parsed.file_path, "/a.js");
});

test("responses: custom_tool_call freeform input superseded by a full Read", () => {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
  input.push({ type: "custom_tool_call", call_id: "w0", name: "Write", input: JSON.stringify({ file_path: "/a.js", content: HUGE }) });
  input.push({ type: "custom_tool_call_output", call_id: "w0", output: "ok" });
  input.push({ type: "function_call", call_id: "r1", name: "Read", arguments: JSON.stringify({ file_path: "/a.js" }) });
  input.push({ type: "function_call_output", call_id: "r1", output: "FULL" });
  input.push({ type: "function_call", call_id: "b2", name: "bash", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "b2", output: "hi" });
  input.push({ type: "function_call", call_id: "cur", name: "bash", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "cur", output: "cur" });

  const n = pruneToolInputs({ input }, "responses", {}, null);
  assert.equal(n, 1);
  assert.match(input[1].input, MARK_SUP, "freeform string replaced by a one-line marker");
});

test("gemini: functionCall args superseded by a full Read; error response purges input", () => {
  const contents = [{ role: "user", parts: [{ text: "go" }] }];
  contents.push({ role: "model", parts: [{ functionCall: { id: "w0", name: "Write", args: { file_path: "/a.js", content: HUGE } } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { id: "w0", name: "Write", response: { ok: true } } }] });
  contents.push({ role: "model", parts: [{ functionCall: { id: "r1", name: "Read", args: { file_path: "/a.js" } } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { id: "r1", name: "Read", response: { ok: true } } }] });
  contents.push({ role: "model", parts: [{ functionCall: { id: "b2", name: "bash", args: {} } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { id: "b2", name: "bash", response: { ok: true } } }] });
  contents.push({ role: "model", parts: [{ functionCall: { id: "cur", name: "bash", args: {} } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { id: "cur", name: "bash", response: { ok: true } } }] });

  assert.equal(pruneToolInputs({ contents }, "gemini", {}, null), 1);
  assert.match(contents[1].parts[0].functionCall.args.content, MARK_SUP);
  assert.equal(contents[1].parts[0].functionCall.args.file_path, "/a.js");

  // Gemini error via response.error — the failed call's bulky input is purged after the delay.
  const err = [{ role: "user", parts: [{ text: "go" }] }];
  err.push({ role: "model", parts: [{ functionCall: { id: "w0", name: "Write", args: { file_path: "/a.js", content: HUGE } } }] });
  err.push({ role: "user", parts: [{ functionResponse: { id: "w0", name: "Write", response: { error: "boom" } } }] });
  for (let i = 1; i <= 4; i++) {
    err.push({ role: "model", parts: [{ functionCall: { id: "t" + i, name: "bash", args: {} } }] });
    err.push({ role: "user", parts: [{ functionResponse: { id: "t" + i, name: "bash", response: { ok: true } } }] });
  }
  err.push({ role: "model", parts: [{ functionCall: { id: "cur", name: "bash", args: {} } }] });
  err.push({ role: "user", parts: [{ functionResponse: { id: "cur", name: "bash", response: { ok: true } } }] });
  assert.equal(pruneToolInputs({ contents: err }, "gemini", {}, null), 1);
  assert.match(err[1].parts[0].functionCall.args.content, MARK_ERR);
  assert.deepEqual(err[2].parts[0].functionResponse.response, { error: "boom" }, "error response verbatim");
});

// ---------------------------------------------------------------------------
// 4. Safety gates
// ---------------------------------------------------------------------------

test("safety: inputPrune:false leaves the body byte-identical", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  const before = wire(body);
  assert.equal(pruneToolInputs(body, "anthropic", { inputPrune: false }, null), 0);
  assert.equal(wire(body), before);
});

test("safety: historyPrune:false without inputPrune:true leaves the body byte-identical", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  const before = wire(body);
  assert.equal(pruneToolInputs(body, "anthropic", { historyPrune: false }, null), 0, "rollback gate");
  assert.equal(wire(body), before);
  // Explicit inputPrune:true overrides the historyPrune:false gate.
  const override = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(override, "anthropic", { historyPrune: false, inputPrune: true }, null), 1);
});

test("safety: guard.protected, signed blocks, and pinned rows are untouched", () => {
  const prot = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(prot, "anthropic", {}, { protected: true }), 0, "guard.protected");

  const signedBody = supersedeAnthropic({ file_path: "/a.js" });
  signedBody.messages[1].content[0].signature = "SIG";
  assert.equal(pruneToolInputs(signedBody, "anthropic", {}, null), 0, "signed tool_use block");
  assert.equal(signedBody.messages[1].content[0].input.content, HUGE);

  const pinned = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(pinned, "anthropic", {}, { pinnedRows: new Set([1]), textSourceRows: new Set() }), 0, "pinnedRows");

  const through = supersedeAnthropic({ file_path: "/a.js" });
  assert.equal(pruneToolInputs(through, "anthropic", {}, { protectedThroughRow: 1 }), 0, "protectedThroughRow");
});

test("safety: explicit cache_control protects whole request (top-level) and prefix (message-level)", () => {
  const top = supersedeAnthropic({ file_path: "/a.js" });
  top.cache_control = { type: "ephemeral" };
  const topBefore = wire(top);
  onRequest(top, { protocol: "anthropic", options: { historyTrim: false, historyPrune: { triggerBytes: 1024 } } });
  assert.equal(wire(top), topBefore, "top-level cache_control => whole request skipped");

  const prefix = supersedeAnthropic({ file_path: "/a.js" });
  prefix.messages[1].cache_control = { type: "ephemeral" };
  const prefixBefore = wire(prefix);
  onRequest(prefix, { protocol: "anthropic", options: { historyTrim: false, historyPrune: { triggerBytes: 1024 } } });
  assert.equal(prefix.messages[1].content[0].input.content, HUGE, "message[1] breakpoint protects rows 0..1");
  assert.equal(wire(prefix), prefixBefore, "rows <= protectedThroughRow stay byte-identical");

  const earlier = supersedeAnthropic({ file_path: "/a.js" });
  earlier.messages[0].cache_control = { type: "ephemeral" };
  onRequest(earlier, { protocol: "anthropic", options: { historyTrim: false, historyPrune: { triggerBytes: 1024 } } });
  assert.match(earlier.messages[1].content[0].input.content, MARK_SUP,
    "message[0] breakpoint still allows later row 1 to prune");
});

test("integration: onRequest prunes inputs by default and logs inputPrune", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  onRequest(body, { protocol: "anthropic", options: { historyTrim: false, historyPrune: { triggerBytes: 100000 } } });
  assert.match(body.messages[1].content[0].input.content, MARK_SUP, "input pruned through middleware");

  // inputPrune:false through the middleware leaves it byte-identical.
  const off = supersedeAnthropic({ file_path: "/a.js" });
  const snap = wire(off);
  onRequest(off, { protocol: "anthropic", options: { historyTrim: false, inputPrune: false, historyPrune: { triggerBytes: 100000 } } });
  assert.equal(wire(off), snap);
});

test("integration: no auto cache breakpoint after input pruning", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  body.tools = [{ name: "t", input_schema: {} }];
  onRequest(body, { protocol: "anthropic", options: {
    historyPrune: { triggerBytes: 100000 }, cacheControl: "auto" } });
  assert.equal(body.tools[0].cache_control, undefined, "no tool breakpoint after input prune");
});

test("safety: a future request carrying [input pruned: ...] does not trigger PRUNE_PASS", () => {
  const body = supersedeAnthropic({ file_path: "/a.js" });
  body.messages[1].content[0].input.content =
    '[input pruned: 3000 chars of "Write" on "a.js" superseded by message 4]';
  // preparePrune must accept the reserved marker (treat it as a lossy carrier, not a bad reference).
  let guard;
  assert.doesNotThrow(() => { guard = preparePrune(body, "anthropic", { triggerBytes: 1024 }); });
  assert.ok(guard, "preparePrune returned a guard");
  // And a second pruning pass leaves the marker inert (byte-identical).
  const snap = wire(body);
  pruneToolInputs(body, "anthropic", {}, null);
  assert.equal(wire(body), snap, "existing marker untouched");
});

// ---------------------------------------------------------------------------
// 5. No growth across every protocol
// ---------------------------------------------------------------------------

test("never grows: pruning shrinks or preserves wire bytes in every protocol", () => {
  const bodies = {
    anthropic: supersedeAnthropic({ file_path: "/a.js" }),
    chat: (() => {
      const messages = [{ role: "user", content: "go" }];
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: "w0", type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: "/a.js", content: HUGE }) } }] });
      messages.push({ role: "tool", tool_call_id: "w0", content: "ok" });
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: "r1", type: "function", function: { name: "Read", arguments: JSON.stringify({ file_path: "/a.js" }) } }] });
      messages.push({ role: "tool", tool_call_id: "r1", content: "FULL" });
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: "b2", type: "function", function: { name: "bash", arguments: "{}" } }] });
      messages.push({ role: "tool", tool_call_id: "b2", content: "hi" });
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: "cur", type: "function", function: { name: "bash", arguments: "{}" } }] });
      messages.push({ role: "tool", tool_call_id: "cur", content: "cur" });
      return { messages };
    })(),
  };
  for (const [proto, body] of Object.entries(bodies)) {
    const before = wire(body).length;
    pruneToolInputs(body, proto, {}, null);
    assert.ok(wire(body).length <= before, `${proto}: never grows`);
  }
});
