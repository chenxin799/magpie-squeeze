// Tests for squeeze.prune.js — the opt-in historyPrune step (whole old tool results replaced in
// place once the request's tool-result text crosses a byte trigger).
//
// Run: node --test test/history-prune.test.cjs
//
// Contract under test:
//   - Default off (missing / false): the request is byte-for-byte untouched.
//   - Triggering: below triggerBytes nothing changes; at/above it, the oldest complete historical
//     turns are replaced first, stopping at targetBytes.
//   - Protected: the current call chain (after the last model row, incl. parallel tool outputs), the
//     most recent complete historical turn, unpaired turns, error/unknown results, signed items,
//     explicit cache_control, already-marked text, and originals pinned by diff markers or image
//     locators.
//   - Success evidence is required: protocol "completed" and a bare result are not success; explicit
//     success (Anthropic is_error:false or is_error omitted, JSON exit_code 0, ok/success/error:false,
//     status whitelist) is.
//   - Idempotent: a second pass changes nothing; markers are one ASCII line and never lengthen the
//     JSON wire.
//   - Middleware wiring: historyPrune off is byte-identical; on it shrinks, keeps tool IDs, protects
//     the current turn, and skips auto cache breakpoints after it rewrites history.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { readFileSync } = require("node:fs");
const { pathToFileURL } = require("node:url");

const PRUNE = path.resolve(__dirname, "..", "squeeze.prune.js");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let pruneHistory, onRequest, preparePrune, planPruneStrict;

test.before(async () => {
  ({ pruneHistory, preparePrune, planPruneStrict } = await import(pathToFileURL(PRUNE).href));
  ({ onRequest } = await import(pathToFileURL(MW).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const wire = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const MARK = /^\[history pruned: \d+ chars(?: from tool "[^"]*")?; success: [^\]]+\]( \[recall: [^\]]+\])?$/;

// A big, line-rich tool result (~13 KB) so a marker is always much shorter.
function big(tag) {
  return tag + " " + "x".repeat(40) + "\n"
    + Array.from({ length: 320 }, (_, i) => `${tag} line ${i} value=${"y".repeat(24)}`).join("\n");
}
const BIG = big("res");
assert.ok(BIG.length > 12000);

// Anthropic: one tool_use per history turn plus a current-turn call; is_error is explicit per result.
function anth(results, flags = {}) {
  const messages = [{ role: "user", content: "go" }];
  results.forEach((text, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "call-" + i, name: "bash", input: {} }] });
    const block = { type: "tool_result", tool_use_id: "call-" + i, content: text };
    if (flags[i] !== undefined) block.is_error = flags[i];
    messages.push({ role: "user", content: [block] });
  });
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current result" }] });
  return { messages };
}

function chat(results, current = "current result") {
  const messages = [{ role: "user", content: "go" }];
  results.forEach((text, i) => {
    messages.push({ role: "assistant", content: null,
      tool_calls: [{ id: "call-" + i, type: "function", function: { name: "bash", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: "call-" + i, content: text });
  });
  messages.push({ role: "assistant", content: null,
    tool_calls: [{ id: "cur", type: "function", function: { name: "bash", arguments: "{}" } }] });
  messages.push({ role: "tool", tool_call_id: "cur", content: current });
  return { messages };
}

function responses(results, statuses = {}) {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
  results.forEach((output, i) => {
    input.push({ type: "function_call", call_id: "call-" + i, name: "bash", arguments: "{}" });
    const item = { type: "function_call_output", call_id: "call-" + i, output };
    if (statuses[i] !== undefined) item.status = statuses[i];
    input.push(item);
  });
  input.push({ type: "function_call", call_id: "cur", name: "bash", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "cur", output: "current result" });
  return { input };
}

function gemini(responsesList) {
  const contents = [{ role: "user", parts: [{ text: "go" }] }];
  responsesList.forEach((resp) => {
    contents.push({ role: "model", parts: [{ functionCall: { name: "bash", args: {} } }] });
    contents.push({ role: "user", parts: [{ functionResponse: { name: "bash", response: resp } }] });
  });
  contents.push({ role: "model", parts: [{ functionCall: { name: "bash", args: {} } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { name: "bash", response: { stdout: "current result" } } }] });
  return { contents };
}

// Small trigger so tests stay fast; target 0 means "prune every eligible field".
const ON = { triggerBytes: 4096, targetBytes: 0, minFieldBytes: 1200 };

// ---------------------------------------------------------------------------
// 1. Default off and threshold gating
// ---------------------------------------------------------------------------

test("default off: missing or false leaves every protocol byte-identical", () => {
  const bodies = {
    anthropic: anth([BIG, BIG], { 0: false, 1: false }),
    chat: chat([JSON.stringify({ ok: true, stdout: BIG })]),
    responses: responses([JSON.stringify({ exit_code: 0, stdout: BIG })]),
    gemini: gemini([{ exit_code: 0, stdout: BIG }]),
  };
  for (const [proto, body] of Object.entries(bodies)) {
    for (const opt of [undefined, false, {}, { triggerBytes: "nope" }]) {
      const work = clone(body);
      assert.equal(pruneHistory(work, proto, opt), 0, `${proto} ${JSON.stringify(opt)}: no prune`);
      assert.equal(JSON.stringify(work), JSON.stringify(body), `${proto}: body untouched`);
    }
  }
});

test("threshold: below triggerBytes nothing changes; at it, the oldest results go first", () => {
  const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  const total = 3 * Buffer.byteLength(BIG) + Buffer.byteLength("current result");
  // Trigger above the total -> no rewrite.
  const below = clone(body);
  assert.equal(pruneHistory(below, "anthropic", { ...ON, triggerBytes: total + 1 }), 0);
  assert.equal(JSON.stringify(below), JSON.stringify(body));
  // Trigger at/below the total, target just under the total -> exactly the oldest field is pruned.
  const bounded = clone(body);
  const n = pruneHistory(bounded, "anthropic", { ...ON, triggerBytes: total, targetBytes: total - 1 });
  assert.equal(n, 1, "one field is enough to get under the target");
  assert.match(bounded.messages[2].content[0].content, MARK, "oldest pruned");
  assert.equal(bounded.messages[4].content[0].content, BIG, "second kept");
});

// ---------------------------------------------------------------------------
// 2. Success evidence
// ---------------------------------------------------------------------------

test("anthropic: explicit is_error:false and omitted is_error prune; true and invalid values do not", () => {
  // Two history turns: the second is the protected latest complete one, the first is the candidate.
  const pruned = anth([BIG, BIG], { 0: false, 1: false });
  assert.equal(pruneHistory(pruned, "anthropic", ON), 1);
  assert.match(pruned.messages[2].content[0].content, MARK);
  assert.equal(pruned.messages[4].content[0].content, BIG, "latest history turn kept");

  // Anthropic omits is_error on success, so omission is a success signal too.
  const omitted = anth([BIG, BIG], { 0: undefined, 1: false });
  assert.equal(pruneHistory(omitted, "anthropic", ON), 1, "omitted is_error is protocol success");
  assert.match(omitted.messages[2].content[0].content, MARK);
  assert.equal(omitted.messages[2].content[0].content, "[history pruned: " + BIG.length
    + ' chars from tool "bash"; success: is_error false]');
  assert.equal(omitted.messages[4].content[0].content, BIG, "latest history turn kept");

  // The current turn is protected whether or not is_error is present.
  const currentOmitted = anth([BIG, BIG], { 0: false, 1: false });
  delete currentOmitted.messages[6].content[0].is_error;
  assert.equal(pruneHistory(currentOmitted, "anthropic", ON), 1);
  assert.equal(currentOmitted.messages[6].content[0].content, "current result");

  const failed = anth([BIG, BIG], { 0: true, 1: false });
  assert.equal(pruneHistory(failed, "anthropic", ON), 0, "is_error:true kept");
  assert.equal(failed.messages[2].content[0].content, BIG);

  // Only `false` or an omitted key is success; any other value is not evidence of success.
  for (const bad of ["false", 1, 0, null, "true"]) {
    const body = anth([BIG, BIG], { 0: bad, 1: false });
    assert.equal(pruneHistory(body, "anthropic", ON), 0, `is_error:${JSON.stringify(bad)} kept`);
    assert.equal(body.messages[2].content[0].content, BIG);
  }
});

test("anthropic: omitted is_error with a failure payload is still vetoed", () => {
  // Only a plain successful text result prunes: payload-level vetoes override the protocol signal.
  const vetoes = [
    JSON.stringify({ exit_code: 1, stdout: BIG }),
    JSON.stringify({ ok: false, output: BIG }),
    JSON.stringify({ error: "boom", stdout: BIG }),
    JSON.stringify({ status: "failed", output: BIG }),
  ];
  for (const text of vetoes) {
    const body = anth([text, BIG], { 0: undefined, 1: undefined });
    assert.equal(pruneHistory(body, "anthropic", ON), 0, `kept verbatim: ${text.slice(0, 40)}`);
    assert.equal(body.messages[2].content[0].content, text);
  }
  // A payload with no evidence of its own now inherits the protocol success.
  const plain = anth([JSON.stringify({ stdout: BIG }), BIG], { 0: undefined, 1: undefined });
  assert.equal(pruneHistory(plain, "anthropic", ON), 1);
  assert.match(plain.messages[2].content[0].content, MARK);
});

test("anthropic: omitted is_error with an array of text blocks prunes; an image block protects it", () => {
  const ok = anth([[{ type: "text", text: BIG }], BIG], { 0: undefined, 1: undefined });
  assert.equal(pruneHistory(ok, "anthropic", ON), 1);
  assert.equal(ok.messages[2].content[0].content.length, 1, "array shape kept");
  assert.match(ok.messages[2].content[0].content[0].text, MARK);

  const mixed = anth([[{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
    { type: "text", text: BIG }], BIG], { 0: undefined, 1: undefined });
  assert.equal(pruneHistory(mixed, "anthropic", ON), 0, "mixed image+text result stays protected");
  assert.equal(mixed.messages[2].content[0].content[1].text, BIG);
});

test("JSON results: exit_code 0 prunes; non-zero, error, or no evidence does not", () => {
  const cases = [
    [JSON.stringify({ exit_code: 0, stdout: BIG }), true],
    [JSON.stringify({ exit_code: 1, stdout: BIG }), false],
    [JSON.stringify({ exit_code: 0, error: "boom", stdout: BIG }), false],
    [JSON.stringify({ ok: true, output: BIG }), true],
    [JSON.stringify({ success: true, output: BIG }), true],
    [JSON.stringify({ error: false, output: BIG }), true],
    [JSON.stringify({ status: "passed", output: BIG }), true],
    [JSON.stringify({ stdout: BIG }), true], // explicit is_error:false is protocol success
  ];
  for (const [text, expected] of cases) {
    // Latest history turn (row 4) is protected; row 2 is the candidate.
    const body = anth([text, BIG], { 0: false, 1: false });
    const n = pruneHistory(body, "anthropic", ON);
    assert.equal(n, expected ? 1 : 0, text.slice(0, 60));
    if (expected) assert.match(body.messages[2].content[0].content, MARK);
  }
  // A bare, non-JSON result with explicit protocol success (is_error:false) DOES prune.
  const bare = anth([BIG, BIG], { 0: false, 1: false });
  assert.equal(pruneHistory(bare, "anthropic", ON), 1);
  assert.match(bare.messages[2].content[0].content, MARK);
});

test("Chat plain tool text and Responses completed status are not success evidence", () => {
  // Chat: a bare string result has no protocol success signal and is not JSON -> keep.
  const c = chat([BIG, BIG]);
  assert.equal(pruneHistory(c, "chat", ON), 0);
  assert.equal(c.messages[2].content, BIG);
  // Chat: JSON exit_code 0 is evidence -> prune the candidate row.
  const cj = chat([JSON.stringify({ exit_code: 0, stdout: BIG }), BIG]);
  assert.equal(pruneHistory(cj, "chat", ON), 1);
  assert.match(cj.messages[2].content, MARK);
  assert.equal(cj.messages[4].content, BIG);

  // Responses: status:"completed" is protocol completion, NOT command success -> keep.
  const r = responses([BIG, BIG], { 0: "completed", 1: "completed" });
  assert.equal(pruneHistory(r, "responses", ON), 0);
  assert.equal(r.input[2].output, BIG);
  // Responses: explicit JSON success -> prune the candidate.
  const rj = responses([JSON.stringify({ exit_code: 0, stdout: BIG }), BIG], { 0: "completed", 1: "completed" });
  assert.equal(pruneHistory(rj, "responses", ON), 1);
  assert.match(rj.input[2].output, MARK);
  // Responses: a non-completed status is unknown, even with JSON success evidence -> keep.
  const ri = responses([JSON.stringify({ exit_code: 0, stdout: BIG }), BIG], { 0: "in_progress", 1: "completed" });
  assert.equal(pruneHistory(ri, "responses", ON), 0);
});

test("Gemini: functionResponse object needs its own evidence; error keeps it", () => {
  // Two history turns; contents[2] is the candidate, contents[4] is the protected latest turn.
  const keep = gemini([{ stdout: BIG }, { exit_code: 0, stdout: BIG }]);
  assert.equal(pruneHistory(keep, "gemini", ON), 0);
  assert.equal(keep.contents[2].parts[0].functionResponse.response.stdout, BIG);

  const ok = gemini([{ exit_code: 0, stdout: BIG }, { exit_code: 0, stdout: BIG }]);
  assert.equal(pruneHistory(ok, "gemini", ON), 1);
  assert.match(ok.contents[2].parts[0].functionResponse.response.stdout, MARK);

  const err = gemini([{ exit_code: 0, error: "boom", stdout: BIG }, { exit_code: 0, stdout: BIG }]);
  assert.equal(pruneHistory(err, "gemini", ON), 0);
});

// ---------------------------------------------------------------------------
// 3. Protected regions
// ---------------------------------------------------------------------------

test("the current call chain is never touched (incl. a parallel tool output)", () => {
  const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  // Replace the single current output with two parallel ones, after one assistant tool_use row.
  body.messages.pop(); // drop the old current assistant row
  body.messages.pop(); // drop the old current tool_result row
  body.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: "p1", name: "bash", input: {} },
      { type: "tool_use", id: "p2", name: "read", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "p1", is_error: false, content: big("p1") },
      { type: "tool_result", tool_use_id: "p2", is_error: false, content: big("p2") },
    ] },
  );
  pruneHistory(body, "anthropic", ON);
  const last = body.messages[body.messages.length - 1].content;
  assert.equal(last[0].content, big("p1"), "parallel current output p1 untouched");
  assert.equal(last[1].content, big("p2"), "parallel current output p2 untouched");
});

test("the most recent complete historical turn is protected; earlier complete turns prune", () => {
  const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  assert.equal(pruneHistory(body, "anthropic", ON), 2, "only turns before the latest complete one");
  assert.match(body.messages[2].content[0].content, MARK);
  assert.match(body.messages[4].content[0].content, MARK);
  assert.equal(body.messages[6].content[0].content, BIG, "most recent historical turn kept");
});

test("an unpaired historical turn is not pruned (call/result counts mismatch)", () => {
  // Two history turns; the first is unpaired (an extra tool_result with no matching tool_use).
  const body = anth([BIG, BIG], { 0: false, 1: false });
  body.messages[2].content.push({ type: "tool_result", tool_use_id: "ghost", is_error: false, content: BIG });
  assert.equal(pruneHistory(body, "anthropic", ON), 0);
  assert.equal(body.messages[2].content[0].content, BIG);
});

test("no complete historical turn before the current one -> nothing to prune", () => {
  // Single history turn is also the latest -> protected.
  const body = anth([BIG], { 0: false });
  assert.equal(pruneHistory(body, "anthropic", ON), 0);
});

test("signed blocks pin only their own block; a top-level breakpoint still passes the whole request", () => {
  // A signature is bound to its own block, not to the whole request (0.5.0 narrowed protection).
  // Two clean history turns prune; adding an unrelated signed thinking block to the assistant row
  // does not stop them, and that block itself stays byte-identical.
  const plain = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  assert.equal(pruneHistory(plain, "anthropic", ON), 2, "the two eligible turns prune");

  const signed = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  signed.messages[1].content.unshift({ type: "thinking", thinking: "plan", signature: "sig" });
  assert.equal(pruneHistory(signed, "anthropic", ON), 2, "a signed thinking block elsewhere does not block pruning");
  assert.deepEqual(signed.messages[1].content[0], { type: "thinking", thinking: "plan", signature: "sig" },
    "the signed block is kept verbatim");

  // Only a top-level breakpoint (and cached content) still protects the whole request.
  const top = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  top.cache_control = { type: "ephemeral" };
  assert.equal(pruneHistory(top, "anthropic", ON), 0);
  assert.equal(top.messages[2].content[0].content, BIG);

  // A breakpoint on a message row protects only the prefix through that row.
  const through = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  through.messages[2].content[0].cache_control = { type: "ephemeral" };
  assert.equal(pruneHistory(through, "anthropic", ON), 1, "only rows after the breakpoint may prune");
  assert.equal(through.messages[2].content[0].content, BIG, "protected row kept");
  assert.match(through.messages[4].content[0].content, MARK, "the next turn prunes");

  const later = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  later.messages[0].cache_control = { type: "ephemeral" };
  assert.equal(pruneHistory(later, "anthropic", ON), 2, "a breakpoint on row 0 protects only row 0");
  assert.match(later.messages[2].content[0].content, MARK);
});

test("fields already carrying a plugin marker are never rewritten", () => {
  const truncated = anth([BIG + "\n...[truncated]", BIG], { 0: false, 1: false });
  assert.equal(pruneHistory(truncated, "anthropic", ON), 0, "historyTrim output left alone");
  const already = anth(["[history pruned: 99 chars from tool \"bash\"; success: exit_code 0]", BIG],
    { 0: false, 1: false });
  assert.equal(pruneHistory(already, "anthropic", ON), 0, "own marker is idempotent");
});

// ---------------------------------------------------------------------------
// 4. Reference pinning (diff markers and image locators)
// ---------------------------------------------------------------------------

// Three history turns A(row2)/B(row4)/C(row6), current tool row row8; row6 (C) is protected as the
// latest complete turn, so A and B are pruning candidates.
function threeTurns(currentText) {
  return {
    messages: [
      // Array-form user row so an image locator can resolve to content block 1.
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "A", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "A", is_error: false, content: big("A") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "B", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "B", is_error: false, content: big("B") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "C", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "C", is_error: false, content: big("C") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: currentText }] },
    ],
  };
}

test("an original pinned by a diff marker keeps its text; unpinned older turns still prune", () => {
  const body = threeTurns("[leading 40 chars repeated from message 3 text 1, omitted]\nnew tail");
  assert.equal(pruneHistory(body, "anthropic", ON), 1, "A is pinned; only B prunes");
  assert.equal(body.messages[2].content[0].content, big("A"), "A kept verbatim");
  assert.match(body.messages[4].content[0].content, MARK, "B pruned");
});

test("a dangling or ambiguous parsed reference aborts the whole request untouched", () => {
  const dangling = threeTurns("[identical to message 99 text 1, 5 chars omitted]");
  assert.equal(pruneHistory(dangling, "anthropic", ON), 0);
  assert.equal(dangling.messages[4].content[0].content, big("B"));
});

test("a reserved-keyword fragment pins only its own field; other clean history turns still prune", () => {
  // `[9 lines omitted]` is not a verifiable locator. Under strict pinMode it pins the
  // current-turn field it sits in; under the loose default it pins nothing at all. Either way A
  // and B (clean history turns) still prune, and the dangling test above still fails closed.
  // The current carrier stays verbatim because the current turn never prunes, not because it pins.
  const unparseable = threeTurns("[9 lines omitted]");
  assert.equal(pruneHistory(unparseable, "anthropic", ON), 2, "A and B still prune");
  assert.match(unparseable.messages[2].content[0].content, MARK, "A pruned");
  assert.match(unparseable.messages[4].content[0].content, MARK, "B pruned");
  assert.equal(unparseable.messages[8].content[0].content, "[9 lines omitted]", "current carrier kept verbatim");
});

test("loose pinMode (default): a bare fragment in a history field no longer pins it", () => {
  // Pin loosening: `lines omitted]`, `[9 lines omitted]` and `已省略` name no locator, so under
  // the loose default the field prunes like any other prose. `...[truncated]` still pins: it
  // matches the lossy-marker set. Strict mode keeps the 0.4.3 rule for all four (next test).
  for (const marker of ["lines omitted]", "[9 lines omitted]", "已省略"]) {
    const body = threeTurns("clean current");
    body.messages[2].content[0].content = big("A") + "\n" + marker;
    assert.equal(pruneHistory(body, "anthropic", ON), 2, `${marker}: A and B both prune now`);
    assert.match(body.messages[2].content[0].content, MARK, `${marker}: A pruned`);
    assert.match(body.messages[4].content[0].content, MARK, `${marker}: B pruned`);
  }
  const lossy = threeTurns("clean current");
  lossy.messages[2].content[0].content = big("A") + "\n...[truncated]";
  assert.equal(pruneHistory(lossy, "anthropic", ON), 1, "truncated: only B prunes");
  assert.equal(lossy.messages[2].content[0].content, big("A") + "\n...[truncated]", "truncated: A kept verbatim");
  assert.match(lossy.messages[4].content[0].content, MARK, "truncated: B pruned");
});

test("strict pinMode keeps the 0.4.3 rule: a bare fragment still pins its field", () => {
  const STRICT = { ...ON, pinMode: "strict" };
  for (const marker of ["lines omitted]", "[9 lines omitted]", "...[truncated]", "已省略"]) {
    const body = threeTurns("clean current");
    body.messages[2].content[0].content = big("A") + "\n" + marker;
    assert.equal(pruneHistory(body, "anthropic", STRICT), 1, `${marker}: only B prunes`);
    assert.equal(body.messages[2].content[0].content, big("A") + "\n" + marker, `${marker}: A kept verbatim`);
    assert.match(body.messages[4].content[0].content, MARK, `${marker}: B pruned`);
  }
});

test("loose pinMode: a lossy squeeze marker still pins its field", () => {
  const body = threeTurns("clean current");
  body.messages[2].content[0].content = big("A") + "\n[history pruned: 5 chars]";
  assert.equal(pruneHistory(body, "anthropic", ON), 1, "only B prunes");
  assert.equal(body.messages[2].content[0].content, big("A") + "\n[history pruned: 5 chars]",
    "lossy-marker field kept verbatim");
  assert.match(body.messages[4].content[0].content, MARK, "B pruned");
});

test("loose pinMode: a locator-shaped but malformed fragment still pins its field", () => {
  // `[identical to message 3 text 1, 5 chars omitted` never parses as a locator (no closing
  // bracket), but it carries message/text ordinals, so loose mode fails closed.
  const body = threeTurns("clean current");
  body.messages[2].content[0].content = big("A") + "\n[identical to message 3 text 1, 5 chars omitted";
  assert.equal(pruneHistory(body, "anthropic", ON), 1, "only B prunes");
  assert.equal(body.messages[2].content[0].content,
    big("A") + "\n[identical to message 3 text 1, 5 chars omitted", "malformed locator kept verbatim");
  assert.match(body.messages[4].content[0].content, MARK, "B pruned");
});

function fragmentSiblings() {
  return {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [
        { type: "tool_use", id: "A", name: "bash", input: {} },
        { type: "tool_use", id: "B", name: "bash", input: {} } ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "A", is_error: false, content: big("A") + "\n[9 lines omitted]" },
        { type: "tool_result", tool_use_id: "B", is_error: false, content: big("B") } ] },
      { role: "assistant", content: [{ type: "tool_use", id: "C", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "C", is_error: false, content: big("C") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] },
    ],
  };
}

test("loose pinMode (default): a fragment-carrying sibling prunes with its clean sibling", () => {
  const body = fragmentSiblings();
  assert.equal(pruneHistory(body, "anthropic", ON), 2, "both siblings prune now");
  assert.match(body.messages[2].content[0].content, MARK, "fragment sibling pruned");
  assert.match(body.messages[2].content[1].content, MARK, "clean sibling pruned in the same user message");
});

test("strict pinMode: a fragment-carrying sibling is kept while its clean sibling prunes", () => {
  const body = fragmentSiblings();
  assert.equal(pruneHistory(body, "anthropic", { ...ON, pinMode: "strict" }), 1, "only the clean sibling prunes");
  assert.equal(body.messages[2].content[0].content, big("A") + "\n[9 lines omitted]", "fragment sibling kept verbatim");
  assert.match(body.messages[2].content[1].content, MARK, "clean sibling pruned in the same user message");
});

test("reserved keywords in system or tools do not prevent pruning in messages", () => {
  const marker = "note: [9 lines omitted] and lines omitted] and chars omitted] and 已省略";
  const withSystem = anth([BIG, BIG], { 0: false, 1: false });
  withSystem.system = marker;
  assert.equal(pruneHistory(withSystem, "anthropic", ON), 1, "system fragment does not block message pruning");
  assert.match(withSystem.messages[2].content[0].content, MARK);

  const withTools = anth([BIG, BIG], { 0: false, 1: false });
  withTools.tools = [{ name: "bash", description: marker, input_schema: {} }];
  assert.equal(pruneHistory(withTools, "anthropic", ON), 1, "tools fragment does not block message pruning");
  assert.match(withTools.messages[2].content[0].content, MARK);
});

test("an image locator must resolve to a real inline image; a text block does not count", () => {
  const ok = threeTurns("ok");
  ok.messages[0].content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }];
  ok.messages[8].content.unshift(
    { type: "text", text: "[duplicate image omitted][original: message 1 content block 1, same image]" });
  assert.equal(pruneHistory(ok, "anthropic", ON), 2, "a genuine image origin pins nothing and pruning proceeds");

  // A locator that points at a text block names no origin and must fail closed.
  const fake = threeTurns("ok");
  fake.messages[8].content.unshift(
    { type: "text", text: "[duplicate image omitted][original: message 1 content block 1, same image]" });
  assert.equal(pruneHistory(fake, "anthropic", ON), 0, "text block is not an image origin");

  const bad = threeTurns("ok");
  bad.messages[8].content.unshift(
    { type: "text", text: "[duplicate image omitted][original: message 1 content block 9, same image]" });
  assert.equal(pruneHistory(bad, "anthropic", ON), 0, "dangling image path aborts");
});

// ---------------------------------------------------------------------------
// 5. Determinism, idempotency, wire safety
// ---------------------------------------------------------------------------

test("repeated execution is deterministic and idempotent", () => {
  const make = () => anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  const a = make(), b = make();
  assert.equal(pruneHistory(a, "anthropic", ON), pruneHistory(b, "anthropic", ON));
  assert.equal(JSON.stringify(a), JSON.stringify(b), "same input, same bytes");

  const snap = JSON.stringify(a);
  assert.equal(pruneHistory(a, "anthropic", ON), 0, "second pass finds nothing to do");
  assert.equal(JSON.stringify(a), snap);
});

test("every marker is one ASCII line and strictly shrinks the JSON wire", () => {
  const body = anth([BIG, BIG], { 0: false, 1: false });
  const before = wire(body);
  pruneHistory(body, "anthropic", ON);
  for (const m of body.messages) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (typeof b.content === "string" && b.content.startsWith("[history pruned:")) {
        assert.ok(!b.content.includes("\n"), "single line");
        assert.ok(/^[\x20-\x7e]*$/.test(b.content), "ASCII only");
        assert.match(b.content, MARK);
      }
    }
  }
  assert.ok(wire(body) < before, "request shrinks on the wire");
});

test("tool call IDs, block counts and row order are preserved", () => {
  const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  pruneHistory(body, "anthropic", ON);
  assert.equal(body.messages[2].content[0].tool_use_id, "A".replace("A", "call-0"));
  assert.equal(body.messages[2].content.length, 1);
  assert.equal(body.messages.length, 9, "row order intact");
});

// ---------------------------------------------------------------------------
// 6. Middleware wiring
// ---------------------------------------------------------------------------

function pipelineBody() {
  return {
    tools: [{ name: "bash", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "call-0", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-0", is_error: false, content: big("A") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", is_error: false, content: big("B") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call-2", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-2", is_error: false, content: big("C") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current result" }] },
    ],
  };
}

test("onRequest: historyPrune off (and manifest default) is byte-identical", () => {
  const body = pipelineBody();
  const snap = JSON.stringify(body);
  // Prune-off variants pass through byte-identical; trim is isolated out so this stays a
  // prune-only statement (trim is default-on and would rewrite the old results).
  for (const options of [{ historyTrim: false }, { historyPrune: false, historyTrim: false }, { historyPrune: { triggerBytes: 1e9 }, historyTrim: false }]) {
    const work = clone(body);
    onRequest(work, { protocol: "anthropic", options });
    assert.equal(JSON.stringify(work), snap, JSON.stringify(options));
  }
  // And the true default ({}) now trims: the old results are cut, not passed through.
  const def = clone(body);
  onRequest(def, { protocol: "anthropic", options: {} });
  assert.match(def.messages[2].content[0].content, /\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/, "default trims the old result");
});

test("onRequest: historyPrune on prunes old results, keeps IDs, and protects the current turn", () => {
  const body = pipelineBody();
  const before = wire(body);
  const ret = onRequest(body, { protocol: "anthropic", options: { historyTrim: false, historyPrune: ON, cacheControl: "off" } });
  assert.equal(ret, body, "returns the mutated body");
  assert.ok(wire(body) < before, "request shrinks");
  assert.match(body.messages[2].content[0].content, MARK);
  assert.equal(body.messages[2].content[0].tool_use_id, "call-0");
  assert.equal(body.messages[6].content[0].content, big("C"), "latest historical turn kept");
  assert.equal(body.messages[8].content[0].content, "current result", "current turn kept");
});

test("onRequest: a cache breakpoint is not auto-injected after historyPrune rewrites history", () => {
  const rewritten = pipelineBody();
  onRequest(rewritten, { protocol: "anthropic", options: { historyTrim: false, historyPrune: ON, cacheControl: "auto" } });
  assert.equal(rewritten.tools[0].cache_control, undefined, "no tool breakpoint");

  const untouched = pipelineBody();
  onRequest(untouched, { protocol: "anthropic", options: { historyTrim: false, historyPrune: { triggerBytes: 1e9 }, cacheControl: "auto" } });
  assert.deepEqual(untouched.tools[0].cache_control, { type: "ephemeral" },
    "untouched history still gets the opt-in tool breakpoint");
});

test("onRequest: coexists with historyTrim (trim runs first, prune sees the trimmed text)", () => {
  const body = pipelineBody();
  // historyTrim cuts the old results to 512 chars; with a 4096 trigger that alone drops the total
  // below the trigger, so historyPrune makes no further change.
  const snap = JSON.stringify(body);
  onRequest(body, {
    protocol: "anthropic",
    options: { historyTrim: { maxToolLength: 512 }, historyPrune: { ...ON, triggerBytes: 4096 }, cacheControl: "off" },
  });
  assert.notEqual(JSON.stringify(body), snap, "historyTrim changed the body");
  assert.match(body.messages[2].content[0].content, /\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/, "trim cut the field");
  assert.ok(!body.messages[2].content[0].content.startsWith("[history pruned:"), "no prune on top");
});

// ---------------------------------------------------------------------------
// 7. Narrowed protection (0.5.0): a breakpoint or signed block protects exactly what it covers
// ---------------------------------------------------------------------------

test("a breakpoint on system or tools does not block pruning in messages; both stay untouched", () => {
  for (const attach of [
    (b) => { b.system = [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]; },
    (b) => { b.tools = [{ name: "bash", input_schema: {}, cache_control: { type: "ephemeral" } }]; },
    (b) => { b.system = "sys"; b.tools = [{ name: "bash", input_schema: {}, cache_control: { type: "ephemeral" } }]; },
  ]) {
    const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
    attach(body);
    const before = { system: JSON.stringify(body.system), tools: JSON.stringify(body.tools) };
    assert.equal(pruneHistory(body, "anthropic", ON), 2, "message history still prunes");
    assert.equal(JSON.stringify(body.system), before.system, "system untouched");
    assert.equal(JSON.stringify(body.tools), before.tools, "tools untouched");
    assert.match(body.messages[2].content[0].content, MARK);
  }
});

test("a breakpoint on message row K keeps rows 0..K byte-identical; rows after K prune", () => {
  const body = anth([BIG, BIG, BIG, BIG], { 0: false, 1: false, 2: false, 3: false });
  // Row 4 is the second history result; a breakpoint on it protects rows 0..4.
  body.messages[4].content[0].cache_control = { type: "ephemeral" };
  const prefix = JSON.stringify(body.messages.slice(0, 5));
  const n = pruneHistory(body, "anthropic", ON);
  assert.equal(JSON.stringify(body.messages.slice(0, 5)), prefix, "cached prefix byte-identical");
  assert.equal(n, 1, "only row 6 lies after the breakpoint and before the latest protected turn");
  assert.match(body.messages[6].content[0].content, MARK, "row 6 pruned");
  assert.equal(body.messages[8].content[0].content, BIG, "the latest complete historical turn is kept");
});

test("a breakpoint nested in tool_result content also protects its own row", () => {
  const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
  body.messages[2].content[0].content = [{ type: "text", text: BIG, cache_control: { type: "ephemeral" } }];
  const prefix = JSON.stringify(body.messages.slice(0, 3));
  pruneHistory(body, "anthropic", ON);
  assert.equal(JSON.stringify(body.messages.slice(0, 3)), prefix, "nested breakpoint row kept");
});

test("cached_content anywhere protects the whole request, like a top-level breakpoint", () => {
  for (const attach of [
    (b) => { b.messages[1].content[0].cachedContent = "opaque"; },
    (b) => { b.messages[1].content[0].cached_content = "opaque"; },
  ]) {
    const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
    attach(body);
    const snap = JSON.stringify(body);
    assert.equal(pruneHistory(body, "anthropic", ON), 0);
    assert.equal(JSON.stringify(body), snap);
  }
});

test("Anthropic thinking and redacted_thinking blocks stay byte-identical while old tool results prune", () => {
  for (const block of [
    { type: "thinking", thinking: "reasoning", signature: "sig-think" },
    { type: "redacted_thinking", data: "opaque" },
  ]) {
    const body = anth([BIG, BIG, BIG], { 0: false, 1: false, 2: false });
    body.messages[1].content.unshift(block);
    const before = JSON.stringify(block);
    assert.equal(pruneHistory(body, "anthropic", ON), 2, `${block.type}: unsigned old results still prune`);
    assert.equal(JSON.stringify(body.messages[1].content[0]), before, `${block.type}: block byte-identical`);
    assert.match(body.messages[2].content[0].content, MARK);
  }
});

test("an unsigned old tool result still prunes when a sibling block is signed", () => {
  // Signature on a text block in the *same* user row as a tool_result: only that block is pinned.
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "A", name: "bash", input: {} }] },
      { role: "user", content: [
        { type: "text", text: "signed note", signature: "sig" },
        { type: "tool_result", tool_use_id: "A", is_error: false, content: big("A") },
      ] },
      { role: "assistant", content: [{ type: "tool_use", id: "B", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "B", is_error: false, content: big("B") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] },
    ],
  };
  const signed = JSON.stringify(body.messages[2].content[0]);
  pruneHistory(body, "anthropic", ON);
  assert.equal(JSON.stringify(body.messages[2].content[0]), signed, "signed block byte-identical");
  assert.match(body.messages[2].content[1].content, MARK, "its unsigned sibling still prunes");
});

test("Responses reasoning items stay byte-identical while old tool outputs prune", () => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "reasoning", id: "r1", encrypted_content: "ENC-BLOB", summary: [] },
    { type: "function_call", call_id: "c0", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "c0", output: JSON.stringify({ exit_code: 0, stdout: big("A") }) },
    { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: JSON.stringify({ exit_code: 0, stdout: big("B") }) },
    { type: "function_call", call_id: "cur", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "cur", output: "current" },
  ];
  const body = { input };
  const reasoning = JSON.stringify(input[1]);
  const n = pruneHistory(body, "responses", ON);
  assert.ok(n > 0, "old tool outputs still prune");
  assert.equal(JSON.stringify(body.input[1]), reasoning, "reasoning item byte-identical");
  assert.match(body.input[3].output, MARK);
});

// ---------------------------------------------------------------------------
// 8. Cache-aligned batch watermark
// ---------------------------------------------------------------------------

// A deterministic ladder of history turns; each result is ~14 KB, so the byte arithmetic below is
// stable and independent of JSON quoting.
function ladder(turns) {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "bash", input: {} }] });
    messages.push({ role: "user", content: [
      { type: "tool_result", tool_use_id: "c" + i, is_error: false, content: big("T" + i) }] });
  }
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current result" }] });
  return { messages };
}

// The rows currently carrying a prune marker, oldest first.
function prunedRows(body) {
  const rows = [];
  body.messages.forEach((m, i) => {
    if (Array.isArray(m.content) && typeof m.content[0]?.content === "string"
      && m.content[0].content.startsWith("[history pruned:")) rows.push(i);
  });
  return rows;
}

test("cache-aligned batches keep the pruned prefix byte-identical across appended turns", () => {
  const opts = { triggerBytes: 50000, targetBytes: 30000, minFieldBytes: 1200 };
  // Turn 1: raw history crosses the trigger; the first batch is committed.
  const first = ladder(6);
  pruneHistory(first, "anthropic", opts);
  const settledRows = prunedRows(first);
  assert.ok(settledRows.length > 0, "the first batch pruned something");
  const prefixEnd = settledRows[settledRows.length - 1] + 1;
  const prefix = JSON.stringify(first.messages.slice(0, prefixEnd));

  // Turns 2 and 3: the client resends the raw history plus one new turn each time. While the total
  // stays under (trigger + saved batch), only the same rows are pruned with the same markers.
  for (const turns of [7, 8]) {
    const next = ladder(turns);
    const n = pruneHistory(next, "anthropic", opts);
    assert.ok(n >= settledRows.length, `turn with ${turns} turns: the settled batch is still committed`);
    assert.equal(JSON.stringify(next.messages.slice(0, prefixEnd)), prefix,
      `turn with ${turns} turns: rows 0..${prefixEnd - 1} are byte-identical to the settled batch`);
  }
});

test("a later batch is only committed once the post-batch total crosses the trigger again", () => {
  const opts = { triggerBytes: 50000, targetBytes: 30000, minFieldBytes: 1200 };
  const first = ladder(6);
  pruneHistory(first, "anthropic", opts);
  const firstRows = prunedRows(first);

  // Step through turns 7..12 and record where each new batch begins.
  let grown = firstRows;
  for (let turns = 7; turns <= 12; turns++) {
    const next = ladder(turns);
    pruneHistory(next, "anthropic", opts);
    const rows = prunedRows(next);
    // Batch commits are monotone: an earlier batch is never retracted.
    for (const r of grown) assert.ok(rows.includes(r), `turn ${turns}: previously pruned row ${r} stays pruned`);
    grown = rows;
  }
  assert.ok(grown.length > firstRows.length, "more turns eventually commit another batch");
});

test("cacheAlign:false and a zero target without an explicit batch keep the legacy greedy pass", () => {
  // With no target and no explicit batch there is no watermark to hold, so the legacy greedy pass
  // runs and prunes every eligible field.
  const greedyOpt = { triggerBytes: 50000, targetBytes: 0, minFieldBytes: 1200 };
  const greedyBody = ladder(8);
  pruneHistory(greedyBody, "anthropic", greedyOpt);
  const greedy = prunedRows(greedyBody);
  assert.equal(greedy.length, 7, "the legacy pass prunes each eligible field in turn order");

  // The same request under the cache-aligned default with a target commits watermark batches and
  // prunes strictly fewer fields than the greedy pass on this fresh request.
  const alignedBody = ladder(8);
  pruneHistory(alignedBody, "anthropic", { triggerBytes: 50000, targetBytes: 30000, minFieldBytes: 1200 });
  assert.ok(prunedRows(alignedBody).length < greedy.length,
    "the aligned pass stops after its watermark batches where the greedy pass does not");

  // cacheAlign:false forces the greedy pass even when a target is given: it prunes through to the
  // target instead of committing fixed batches.
  const offBody = ladder(8);
  pruneHistory(offBody, "anthropic", { triggerBytes: 50000, targetBytes: 0, minFieldBytes: 1200, cacheAlign: false });
  assert.deepEqual(prunedRows(offBody), greedy, "cacheAlign:false reproduces the legacy greedy pass");
});

test("batchBytes resolution follows the option contract", () => {
  const resolve = (o) => preparePrune({ messages: [{ role: "user", content: "go" }] }, "anthropic", o).batchBytes;
  assert.equal(resolve(true), 100000, "bare true: default trigger-minus-target watermark");
  assert.equal(resolve({}), 100000, "empty object: same default");
  assert.equal(resolve({ targetBytes: 0 }), 0, "zero target, no explicit batch: legacy greedy");
  assert.equal(resolve({ targetBytes: 30000, triggerBytes: 50000 }), 20000, "batch derives from trigger - target");
  assert.equal(resolve({ targetBytes: 30000, triggerBytes: 50000, cacheAlign: false }), 0, "cacheAlign:false disables batches");
  assert.equal(resolve({ batchBytes: 14000 }), 14000, "explicit batchBytes honored with the default target");
  assert.equal(resolve({ targetBytes: 0, batchBytes: 14000 }), 14000, "explicit batchBytes honored even at target 0");
});

test("cache alignment is idempotent and never grows the request", () => {
  const opts = { triggerBytes: 50000, targetBytes: 30000, minFieldBytes: 1200 };
  const body = ladder(9);
  const before = wire(body);
  pruneHistory(body, "anthropic", opts);
  const after = wire(body);
  assert.ok(after < before, "the request shrinks");
  const snap = JSON.stringify(body);
  assert.equal(pruneHistory(body, "anthropic", opts), 0, "a second pass changes nothing");
  assert.equal(JSON.stringify(body), snap);
});


// ---------------------------------------------------------------------------
// 9. Marker stickiness: a committed marker is never retracted (result sizes differ)
// ---------------------------------------------------------------------------

// The batch tests above use `ladder`, whose results are all the same size, so the staleness
// score cannot reorder its candidates and the defect is invisible there. Real sessions mix
// result sizes, and the batch path used to re-sort its candidates by that score on every turn.
// None of the score's inputs is monotone as the conversation grows: a later, LARGER result
// raises the size term, a newer same-entity result turns supersession on, and the focal turn
// moves forward so stickiness flips. Any of them could lift an already-marked candidate out of
// the watermark batch, withdrawing the marker and re-sending the original text. The fix commits
// the batch in row (age) order, which never moves a settled row; the staleness score is kept for
// the legacy greedy pass only. These tests build results of distinct sizes so the order can move.

// A line-rich result of exactly `chars` characters (distinct sizes are exact, not approximate).
function sized(tag, chars) {
  const head = tag + " " + "x".repeat(40) + "\n";
  const lines = [];
  let n = head.length;
  for (let i = 0; n < chars; i++) {
    const line = `${tag} line ${i} value=${"y".repeat(24)}\n`;
    lines.push(line);
    n += line.length;
  }
  return (head + lines.join("")).slice(0, chars);
}

// Anthropic history: one Read call + result per `{ id, path, text }`, then a trailing current
// (never-pruned) result so the last history row is a real prune candidate, as in `anth` above.
function sizedBody(history) {
  const messages = [{ role: "user", content: "go" }];
  for (const r of history) {
    messages.push({ role: "assistant",
      content: [{ type: "tool_use", id: r.id, name: "Read", input: { file_path: r.path } }] });
    messages.push({ role: "user",
      content: [{ type: "tool_result", tool_use_id: r.id, is_error: false, content: r.text }] });
  }
  messages.push({ role: "assistant",
    content: [{ type: "tool_use", id: "cur", name: "Read", input: { file_path: "/tmp/cur.js" } }] });
  messages.push({ role: "user",
    content: [{ type: "tool_result", tool_use_id: "cur", content: "current result" }] });
  return { messages };
}

// row index -> its serialized form, for the rows that carry a prune marker.
function markerRows(body) {
  const out = new Map();
  body.messages.forEach((m, i) => {
    const s = JSON.stringify(m);
    if (s.includes("[history pruned:")) out.set(i, s);
  });
  return out;
}

// Replay `turns` (each an array of history rows) and assert every marker committed in an earlier
// turn still arrives in the same row, byte-identical. Returns the final marker map.
function assertMarkersStick(turns, opts, label) {
  let settled = new Map();
  turns.forEach((history, t) => {
    const body = sizedBody(history);
    pruneHistory(body, "anthropic", opts);
    const now = markerRows(body);
    for (const [row, text] of settled) {
      assert.ok(now.has(row), `${label}: turn ${t + 1} withdrew the marker in row ${row}`);
      assert.equal(now.get(row), text, `${label}: turn ${t + 1} changed the marker in row ${row}`);
    }
    settled = new Map([...settled, ...now]);
  });
  return settled;
}

test("the shipped fixture: default options never withdraw a committed marker (size-driven)", () => {
  // The exact reported reproduction. The fixture's results are all different sizes, and at the
  // default trigger/batch a later, larger result (tu-4, 58495 bytes) outscored an already-marked
  // one (tu-2, 54237 bytes) and displaced it at turn 6 — tu-2's marker was withdrawn and its
  // 54,235-character original re-sent. Row-order batches keep every committed marker.
  const fixture = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "sanitized-session.json"), "utf8"));
  const turns = Array.isArray(fixture) ? fixture : fixture.turns;
  const rowOf = (rows, obj) => rows.findIndex((r) => Array.isArray(r.content) && r.content.includes(obj));
  const idAt = (rows, i) => {
    const c = rows[i].content;
    return Array.isArray(c) && c[0] && c[0].tool_use_id ? c[0].tool_use_id : "row" + i;
  };
  const settled = new Map(); // row -> { id, marker }
  turns.forEach((turn, t) => {
    const body = clone(turn.body);
    const guard = preparePrune(body, "anthropic", {});
    const plan = planPruneStrict(body.messages, "anthropic", guard);
    const marks = new Map(plan.map((e) => {
      const row = rowOf(body.messages, e.obj);
      return [row, { id: idAt(body.messages, row), marker: e.marker }];
    }));
    for (const [row, prev] of settled) {
      assert.ok(marks.has(row), `turn ${t + 1}: marker on ${prev.id} was withdrawn`);
      assert.equal(marks.get(row).marker, prev.marker, `turn ${t + 1}: marker on ${prev.id} changed`);
    }
    for (const [row, m] of marks) settled.set(row, m);
  });
  assert.ok(settled.size >= 4, "the fixture commits markers across the session");
});

test("a committed marker survives a later re-read that supersedes its entity", () => {
  // trigger 50000, batch 20000: turn 2 commits {A, B}; turn 3 appends a re-read of C (same file,
  // much larger) and one more result. Under the score-based batch the superseded C (+100) jumped
  // ahead and pushed B out — B's marker was withdrawn. Row order keeps B marked.
  const opts = { triggerBytes: 50000, batchBytes: 20000, minFieldBytes: 1024 };
  const r = (id, path, chars) => ({ id, path: "/tmp/" + path + ".js", text: sized(id, chars) });
  const base = [r("A", "a", 22000), r("B", "b", 22000), r("C", "c", 12000)];
  const turns = [
    base,
    [...base, r("C2", "c", 48000)],
    [...base, r("C2", "c", 48000), r("E", "e", 22000)],
  ];
  const settled = assertMarkersStick(turns, opts, "supersession");
  assert.ok(settled.size >= 2, "A and B were both committed before C was re-read");
});

test("a committed marker stays byte-identical while the watermark holds across turns", () => {
  // trigger 50000, batch 40000: the turn-3 larger result (40000) and the turn-5 larger result
  // (56000) both raise the size term past what turn 3 committed, and the score-based batch
  // withdrew a marker at turn 4. Row order keeps the committed prefix.
  const opts = { triggerBytes: 50000, batchBytes: 40000, minFieldBytes: 1024 };
  const sizes = [20000, 16000, 40000, 12000, 56000, 8000];
  const turns = sizes.map((_, t) =>
    sizes.slice(0, t + 1).map((s, i) => ({ id: "r" + i, path: "/tmp/r" + i + ".js", text: sized("r" + i, s) })));
  const settled = assertMarkersStick(turns, opts, "walker");
  assert.ok(settled.size >= 2, "several markers were committed along the way");
});
