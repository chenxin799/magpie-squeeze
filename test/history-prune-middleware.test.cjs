// Middleware-level regressions for the review's blocking items: the real entry point (not a direct
// prune call) must not turn a failed/unpaired/unsigned request into a "success" omission, must keep a
// live reference's source visible when historyTrim runs too, and must bound its own check budget.
// Run: node --test test/history-prune-middleware.test.cjs
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let onRequest;
test.before(async () => { ({ onRequest } = await import(pathToFileURL(MW).href)); });

const clone = (v) => JSON.parse(JSON.stringify(v));
const wire = (v) => JSON.stringify(v);
const marks = (v) => (wire(v).match(/\[history pruned:/g) || []).length;
const ON = (o = {}) => ({ historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256, ...o } });
const big = (tag) => tag + "\n" + Array.from({ length: 120 }, (_, i) => `${tag} row ${i} ${"z".repeat(20)}`).join("\n");
function run(body, proto, options) {
  const work = clone(body);
  const ret = onRequest(work, { protocol: proto, options });
  return { work, ret };
}
// History turn i lives at rows 2+2i (assistant) / 3+2i (result); the last result is the current turn.
function anthropic(results) {
  const messages = [{ role: "user", content: "go" }];
  results.forEach((text, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "bash", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, is_error: false, content: text }] });
  });
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] });
  return { messages };
}

test("a contradictory failed result is never rewritten as a success", () => {
  // The first turn is a contradiction; later turns may prune, but this exact field must be untouched.
  for (const bad of [{ status: "failed", ok: true, stdout: big("A") }, { success: false, error: false, stdout: big("A") }]) {
    const body = anthropic([JSON.stringify(bad), big("B"), big("C")]);
    const { work } = run(body, "anthropic", ON());
    assert.equal(work.messages[2].content[0].content, JSON.stringify(bad), "contradictory result kept verbatim");
  }
});

test("Gemini results pair by explicit id, never by tool name alone", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { id: "A", name: "read", args: {} } }, { functionCall: { id: "B", name: "read", args: {} } }] },
      // Results deliberately in reverse order: id B is paired with call B, id A with call A.
      { role: "user", parts: [
        { functionResponse: { id: "B", name: "read", response: { exit_code: 0, stdout: big("B") } } },
        { functionResponse: { id: "A", name: "read", response: { exit_code: 0, stdout: big("A") } } },
      ] },
      { role: "model", parts: [{ functionCall: { id: "C", name: "read", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "D", name: "read", response: { exit_code: 0, stdout: big("D") } } }] },
      { role: "model", parts: [{ functionCall: { id: "x", name: "read", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "y", name: "read", response: { stdout: "current" } } }] },
    ],
  };
  // The parallel group B/A is the protected latest complete history turn; nothing earlier is eligible.
  assert.equal(marks(run(body, "gemini", ON()).work), 0);
  // Make the first turn a singleton with a wrong id: its result must not be matched by name.
  const one = clone(body);
  one.contents[1].parts = [{ functionCall: { id: "A", name: "read", args: {} } }];
  one.contents[2].parts = [{ functionResponse: { id: "B", name: "read", response: { exit_code: 0, stdout: big("A") } } }];
  assert.equal(marks(run(one, "gemini", ON()).work), 0, "unpaired id is kept");
});

test("Responses: a custom_tool_call paired to a function_call_output is not pruned", () => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "custom_tool_call", call_id: "c0", name: "read", input: "{}" },
    { type: "function_call_output", call_id: "c0", output: JSON.stringify({ exit_code: 0, stdout: big("A") }) },
    { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: JSON.stringify({ exit_code: 0, stdout: big("B") }) },
    { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: JSON.stringify({ exit_code: 0, stdout: big("C") }) },
    { type: "function_call", call_id: "cur", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "cur", output: "current" },
  ];
  const wrong = run({ input }, "responses", ON()).work;
  assert.equal(wrong.input[2].output, input[2].output, "wrong output type keeps the pair unpaired");
  // The correctly typed sibling is a positive control: now this pair is a complete, eligible turn.
  const ok = clone(input);
  ok[2].type = "custom_tool_call_output";
  const fixed = run({ input: ok }, "responses", ON()).work;
  assert.match(fixed.input[2].output, /^\[history pruned: /);
});

test("a reference inside a preserved error still pins its source", () => {
  const body = anthropic(["P".repeat(1200), big("B"), big("C")]);
  // Turn 3 (row 7) is an error result that carries a valid reference to message 3 text 1 (row 2).
  body.messages[7].content[0].is_error = true;
  body.messages[7].content[0].content = "[identical to message 3 text 1, 1200 chars omitted]";
  const { work } = run(body, "anthropic", ON());
  assert.equal(work.messages[2].content[0].content, "P".repeat(1200), "pinned source kept verbatim");
});

test("a signed thinking block makes the whole request pass through", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  body.messages[1].content.unshift({ type: "thinking", thinking: "plan", signature: "sig" });
  assert.equal(marks(run(body, "anthropic", ON()).work), 0);
});

test("the check budget bounds the whole request, including non-tool user text", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  body.messages[0].content = "u".repeat(4000);
  assert.equal(marks(run(body, "anthropic", ON({ scanMax: 2000 })).work), 0, "over budget passes through");
});

test("watermark counts protected error text, so a request with a large error still triggers", () => {
  const body = anthropic(["E".repeat(700), big("B"), big("C")]);
  body.messages[2].content[0].is_error = true; // oldest result is an error: kept but still counted
  // The watermark sums every tool result text; the protected error still occupies it.
  const total = body.messages.reduce((n, m) => n + (Array.isArray(m.content)
    ? m.content.reduce((k, b) => k + (b && b.type === "tool_result" && typeof b.content === "string"
      ? Buffer.byteLength(b.content) : 0), 0) : 0), 0);
  const at = run(body, "anthropic", ON({ triggerBytes: total, targetBytes: total - 1 })).work;
  assert.equal(marks(at), 1, "at the exact total it triggers");
  assert.equal(at.messages[2].content[0].content, "E".repeat(700), "the protected error is still kept");
  assert.equal(marks(run(body, "anthropic", ON({ triggerBytes: total + 1, targetBytes: total })).work), 0,
    "one byte higher and it does not trigger: the error was counted");
});

test("historyTrim + prune keeps a live reference's source visible in the actual outbound request", () => {
  const body = anthropic(["P".repeat(1200), big("B"), big("C")]);
  const ref = "[identical to message 3 text 1, 1200 chars omitted]";
  body.messages[7].content[0].content = ref;
  const { work } = run(body, "anthropic", {
    ...ON(), historyTrim: { maxToolLength: 256 }, toolDedupe: true,
  });
  assert.equal(work.messages[2].content[0].content, "P".repeat(1200), "trim did not cut the pinned 1200-char source");
  assert.equal(work.messages[7].content[0].content, ref, "carrier unchanged");
  // Trim alone (prune off) keeps its 0.3.1 behaviour: it cuts an unreferenced long result.
  const trimOnly = run(anthropic([big("A"), big("B"), big("C")]), "anthropic",
    { historyTrim: { maxToolLength: 256 } }).work;
  assert.ok(trimOnly.messages[2].content[0].content.endsWith("...[truncated]"));
});
