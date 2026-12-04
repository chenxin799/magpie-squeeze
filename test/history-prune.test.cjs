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
const { pathToFileURL } = require("node:url");

const PRUNE = path.resolve(__dirname, "..", "squeeze.prune.js");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let pruneHistory, onRequest;

test.before(async () => {
  ({ pruneHistory } = await import(pathToFileURL(PRUNE).href));
  ({ onRequest } = await import(pathToFileURL(MW).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const wire = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const MARK = /^\[history pruned: \d+ chars(?: from tool "[^"]*")?; success: [^\]]+\]$/;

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

test("signed blocks and explicit cache_control skip the whole request", () => {
  const signed = anth([BIG, BIG], { 0: false, 1: false });
  signed.messages[2].content[0].signature = "sig";
  assert.equal(pruneHistory(signed, "anthropic", ON), 0);
  assert.equal(signed.messages[2].content[0].content, BIG);

  for (const withCache of [
    (b) => { b.cache_control = { type: "ephemeral" }; return b; },
    (b) => { b.messages[0].cache_control = { type: "ephemeral" }; return b; },
    (b) => { b.messages[2].content[0].cache_control = { type: "ephemeral" }; return b; },
  ]) {
    const body = withCache(anth([BIG, BIG], { 0: false, 1: false }));
    assert.equal(pruneHistory(body, "anthropic", ON), 0);
  }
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
  // 0.4.3: `[9 lines omitted]` is not a verifiable locator. It only pins the current-turn field it
  // sits in; A and B (clean history turns) still prune, and the dangling test above still fails closed.
  const unparseable = threeTurns("[9 lines omitted]");
  assert.equal(pruneHistory(unparseable, "anthropic", ON), 2, "A and B still prune");
  assert.match(unparseable.messages[2].content[0].content, MARK, "A pruned");
  assert.match(unparseable.messages[4].content[0].content, MARK, "B pruned");
  assert.equal(unparseable.messages[8].content[0].content, "[9 lines omitted]", "current carrier kept verbatim");
});

test("a history tool_result with a reserved-keyword fragment is kept while another turn prunes", () => {
  // 0.4.3: lossy/unparseable fragments name no locator, so they pin only their own field. The clean
  // sibling history turn (B) still prunes, and A's carrier stays byte-for-byte.
  for (const marker of ["lines omitted]", "[9 lines omitted]", "...[truncated]", "已省略"]) {
    const body = threeTurns("clean current");
    body.messages[2].content[0].content = big("A") + "\n" + marker;
    assert.equal(pruneHistory(body, "anthropic", ON), 1, `${marker}: only B prunes`);
    assert.equal(body.messages[2].content[0].content, big("A") + "\n" + marker, `${marker}: A kept verbatim`);
    assert.match(body.messages[4].content[0].content, MARK, `${marker}: B pruned`);
  }
});

test("a sibling tool_result in the same user message still prunes when one carries a fragment", () => {
  const body = {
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
  assert.equal(pruneHistory(body, "anthropic", ON), 1, "only the clean sibling prunes");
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
  for (const options of [{}, { historyPrune: false }, { historyPrune: { triggerBytes: 1e9 } }]) {
    const work = clone(body);
    onRequest(work, { protocol: "anthropic", options });
    assert.equal(JSON.stringify(work), snap, JSON.stringify(options));
  }
});

test("onRequest: historyPrune on prunes old results, keeps IDs, and protects the current turn", () => {
  const body = pipelineBody();
  const before = wire(body);
  const ret = onRequest(body, { protocol: "anthropic", options: { historyPrune: ON, cacheControl: "off" } });
  assert.equal(ret, body, "returns the mutated body");
  assert.ok(wire(body) < before, "request shrinks");
  assert.match(body.messages[2].content[0].content, MARK);
  assert.equal(body.messages[2].content[0].tool_use_id, "call-0");
  assert.equal(body.messages[6].content[0].content, big("C"), "latest historical turn kept");
  assert.equal(body.messages[8].content[0].content, "current result", "current turn kept");
});

test("onRequest: a cache breakpoint is not auto-injected after historyPrune rewrites history", () => {
  const rewritten = pipelineBody();
  onRequest(rewritten, { protocol: "anthropic", options: { historyPrune: ON, cacheControl: "auto" } });
  assert.equal(rewritten.tools[0].cache_control, undefined, "no tool breakpoint");

  const untouched = pipelineBody();
  onRequest(untouched, { protocol: "anthropic", options: { historyPrune: { triggerBytes: 1e9 }, cacheControl: "auto" } });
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
  assert.ok(body.messages[2].content[0].content.endsWith("...[truncated]"), "trim cut the field");
  assert.ok(!body.messages[2].content[0].content.startsWith("[history pruned:"), "no prune on top");
});