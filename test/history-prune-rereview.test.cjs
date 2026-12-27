// Second-round re-review gaps (R1–R10): each synthetic case drives the real onRequest / pruneHistory
// entry. Positive controls show the same shape still prunes when the conflict is removed, so the new
// guard does not simply disable C.
// Run: node --test test/history-prune-rereview.test.cjs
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
const ON = (o = {}) => ({ historyTrim: false, historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256, ...o } });
const big = (t) => t + "\n" + Array.from({ length: 120 }, (_, i) => `${t} r${i} ${"z".repeat(20)}`).join("\n");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
const image = () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } });
function run(body, proto, options) { const w = clone(body); const ret = onRequest(w, { protocol: proto, options }); return ret || w; }
function anth(results) {
  const messages = [{ role: "user", content: "go" }];
  results.forEach((text, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "bash", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, is_error: false, content: text }] });
  });
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] });
  return { messages };
}

test("R1: a late-phase budget failure passes the WHOLE request through, no breakpoint", () => {
  const body = anth([big("A"), big("B"), big("C")]);
  body.tools = [{ name: "bash", input_schema: { type: "object" } }];
  const snap = wire(body);
  // 0.5.2: the prune scan budget lives in the historyPrune object (historyPrune.scanMax, default
  // 16 MiB); the middleware-wide scanMax no longer shrinks it. Exhaust the prune budget instead.
  const out = run(body, "anthropic", { ...ON({ scanMax: 4000 }), cacheControl: "auto" });
  assert.equal(wire(out), snap, "no partial trim/prune/image change and no injected breakpoint");
  // Positive control: ample budget still prunes.
  assert.ok(marks(run(anth([big("A"), big("B"), big("C")]), "anthropic", ON())) > 0);
});

test("R2: replacing an image must not renumber a live text reference in the same row", () => {
  const body = { messages: [
    { role: "user", content: [image(), { type: "text", text: "source" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "text", text: "[identical to message 1 text 1, 6 chars omitted]" }] },
  ] };
  const out = run(body, "anthropic", { ...ON(), historyImageKeepTurns: 1 });
  // text 1 must still be "source"; the image before it is not turned into a text block.
  assert.equal(out.messages[0].content[1].text, "source");
  assert.equal(out.messages[0].content[0].type, "image", "image before a pinned text ordinal is kept");
});

test("R3: an image locator found in tool args still pins its original", () => {
  const body = anth([big("A")]);
  body.messages[1].content[0].input = { note: "[duplicate image omitted][original: message 1 content block 1, same image]" };
  body.messages[0].content = [image()];
  body.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "next" });
  const out = run(body, "anthropic", { ...ON(), historyImageKeepTurns: 1 });
  assert.equal(out.messages[0].content[0].type, "image", "locator in tool args protects the real image");
});

test("R4: a current-turn reference carrier is not truncated", () => {
  const ref = "[identical to message 3 text 1, 1200 chars omitted]";
  const body = anth(["P".repeat(1200), big("B"), "C"]);
  // Put the reference carrier in the CURRENT tool result, where truncateToolText acts.
  body.messages[body.messages.length - 1].content[0].content = "y".repeat(1200) + ref + "z".repeat(1200);
  const out = run(body, "anthropic", { ...ON(), truncateToolText: true, truncateToolAbove: 300, head: 100, tail: 100 });
  const current = out.messages[out.messages.length - 1].content[0].content;
  assert.ok(current.includes(ref), "carrier survives");
  assert.equal(out.messages[2].content[0].content, "P".repeat(1200), "source survives");
});

test("R5: a reference with JSON-escaped Chinese is still seen", () => {
  const ok = JSON.stringify({ ok: true, stdout: big("A") });
  const note = `[与消息 3 的文本 1 完全重复，已省略 ${ok.length} 字符]`;
  const body = { messages: [
    { role: "user", content: "start" },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: ok },
    { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "b", content: ok },
    { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c", content: ok },
  ] };
  // Escape non-ASCII in the arguments exactly as a JSON-encoding client can.
  const escaped = JSON.stringify({ note }).replace(/[^\x00-\x7f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  body.messages[1].tool_calls[0].function.arguments = escaped;
  assert.equal(JSON.parse(escaped).note, note, "decoded marker is the reference");
  const out = run(body, "chat", ON());
  assert.equal(out.messages[2].content, ok, "escaped reference still pins the source");
});

test("R6: custom_tool_call missing input does not pair", () => {
  const out = run({ input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "custom_tool_call", call_id: "a", name: "read", arguments: "{}" },
    { type: "custom_tool_call_output", call_id: "a", output: JSON.stringify({ ok: true, stdout: big("A") }) },
    { type: "function_call", call_id: "b", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "b", output: JSON.stringify({ ok: true, stdout: big("B") }) },
    { type: "function_call", call_id: "c", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: JSON.stringify({ ok: true, stdout: big("C") }) },
    { type: "function_call", call_id: "cur", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "cur", output: "current" },
  ] }, "responses", ON());
  assert.equal(out.input[2].output, JSON.stringify({ ok: true, stdout: big("A") }), "malformed call keeps its output");
});

test("R7: a duplicate explicit id with a missing name invalidates the earlier turn", () => {
  const body = { messages: [
    { role: "user", content: "start" },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: JSON.stringify({ ok: true, stdout: big("A") }) },
    { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "b", content: JSON.stringify({ ok: true, stdout: big("B") }) },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { arguments: "{}" } }] },
    { role: "user", content: "next" },
  ] };
  assert.equal(run(body, "chat", ON()).messages[2].content, JSON.stringify({ ok: true, stdout: big("A") }));
});

test("R8: an in_progress last result keeps the real latest complete turn protected", () => {
  const ok = JSON.stringify({ ok: true, stdout: "a".repeat(1200) });
  const body = { input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "start" }] },
    { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "a", output: ok },
    { type: "function_call", call_id: "b", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "b", output: ok, status: "in_progress" },
    { type: "function_call", call_id: "c", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: ok },
  ] };
  const out = run(body, "responses", ON());
  assert.equal(out.input[2].output, ok, "turn A is the latest complete turn and stays");
});

test("R10: an image locator into an error result resolves to no usable original", () => {
  const body = { messages: [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: [image()] }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "text", text: "[duplicate image omitted][original: message 1 content block 1, same image]" }] },
  ] };
  // Error-result images are never used as an origin, so this locator cannot verify: pass through.
  assert.equal(run(body, "anthropic", { ...ON(), historyImageKeepTurns: 1 }).messages[0].content[0].type, "tool_result");
});

test("R11: a PARSED locator that cannot be validated still aborts the whole request (0 pruned)", () => {
  // Positive control: the same shape prunes two old turns when no bad locator is present.
  assert.ok(marks(run(anth([big("A"), big("B"), big("C")]), "anthropic", ON())) > 0);

  const danglingExact = anth([big("A"), big("B"), big("C")]);
  danglingExact.messages[danglingExact.messages.length - 1].content[0].content =
    "current [identical to message 99 text 1, 5 chars omitted]";
  assert.equal(marks(run(danglingExact, "anthropic", ON())), 0, "dangling exact locator aborts");

  const danglingImage = anth([big("A"), big("B"), big("C")]);
  danglingImage.messages[danglingImage.messages.length - 1].content[0].content =
    "current [duplicate image omitted][original: message 1 content block 9, same image]";
  assert.equal(marks(run(danglingImage, "anthropic", ON())), 0, "out-of-range image path aborts");

  // A locator that points a "same image" at a text block names no origin -> still aborts.
  const textNotImage = { messages: [
    { role: "user", content: [{ type: "text", text: "source text" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", is_error: false, content: big("A") }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", is_error: false, content: big("B") }] },
    { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "cur",
      content: "current [duplicate image omitted][original: message 1 content block 1, same image]" }] },
  ] };
  assert.equal(marks(run(textNotImage, "anthropic", ON())), 0, "text block is not an image origin -> aborts");
});

test("four-protocol positive controls: eligible old success still prunes", () => {
  const okc = JSON.stringify({ ok: true, stdout: big("A") });
  const okg = { ok: true, stdout: big("A") };
  const cases = {
    anthropic: anth([big("A"), big("B"), big("C")]),
    chat: (() => { const m = [{ role: "user", content: "go" }]; ["a", "b", "c"].forEach((id) => { m.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }] }, { role: "tool", tool_call_id: id, content: okc }); }); m.push({ role: "assistant", content: null, tool_calls: [{ id: "cur", type: "function", function: { name: "read", arguments: "{}" } }] }, { role: "tool", tool_call_id: "cur", content: "current" }); return { messages: m }; })(),
    responses: (() => { const i = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }]; ["a", "b", "c"].forEach((id) => { i.push({ type: "function_call", call_id: id, name: "read", arguments: "{}" }, { type: "function_call_output", call_id: id, output: okc }); }); i.push({ type: "function_call", call_id: "cur", name: "read", arguments: "{}" }, { type: "function_call_output", call_id: "cur", output: "current" }); return { input: i }; })(),
    gemini: (() => { const c = [{ role: "user", parts: [{ text: "go" }] }]; ["a", "b", "c"].forEach((id) => { c.push({ role: "model", parts: [{ functionCall: { id, name: "read", args: {} } }] }, { role: "user", parts: [{ functionResponse: { id, name: "read", response: okg } }] }); }); c.push({ role: "model", parts: [{ functionCall: { id: "cur", name: "read", args: {} } }] }, { role: "user", parts: [{ functionResponse: { id: "cur", name: "read", response: { stdout: "current" } } }] }); return { contents: c }; })(),
  };
  for (const [proto, body] of Object.entries(cases)) {
    assert.ok(marks(run(body, proto, ON())), `${proto}: an eligible old success prunes`);
  }
});

test("R8 positive control: a completed last result does not hide an older eligible turn", () => {
  const ok = JSON.stringify({ ok: true, stdout: big("A") });
  const body = { input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "start" }] },
    { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "a", output: ok },
    { type: "function_call", call_id: "b", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "b", output: ok, status: "completed" },
    { type: "function_call", call_id: "c", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: ok, status: "completed" },
  ] };
  // A is an older complete turn and prunes; B is the latest complete history turn and is kept.
  const out = run(body, "responses", ON());
  assert.match(out.input[2].output, /^\[history pruned: /, "older complete turn prunes");
  assert.equal(out.input[4].output, ok, "latest complete turn kept");
});
