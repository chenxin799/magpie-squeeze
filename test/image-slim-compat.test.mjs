import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isHistoryImagePlaceholder, isImagePlaceholder, isImageSlimPlaceholder, isToolOutputItem,
  replaceHistoryImages,
} from "../squeeze.images.js";

// Compatibility with the local image-slim plugin's Responses-only slot format. The option is
// independent of the keep-turns option and stays off unless it is explicitly set.
const SLIM = { historyImageKeepTurns: 1, historyImagePlaceholder: "image-slim" };
const KEEP_ONE = { historyImageKeepTurns: 1 };
const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
// ~1 MB decoded so the emitted size reads like the bridge's `[X.XX MB ...]` slot.
const BIG = "A".repeat(1_400_000);
const HANDLE = 'Image "shot.png" (sha256:0123456789abcdef); Normalized copy (read-only, not the original): "/tmp/shot.png"';

const responses = {
  body: input => ({ input }),
  user: (...content) => ({ type: "message", role: "user", content }),
  reply: () => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }),
  output: (id, ...blocks) => ({ type: "function_call_output", call_id: id, id: "output-" + id, output: blocks }),
  custom: (id, ...blocks) => ({ type: "custom_tool_call_output", call_id: id, output: blocks }),
  image: (data = DATA) => ({ type: "input_image", image_url: "data:image/png;base64," + data, detail: "high" }),
  text: text => ({ type: "input_text", text }),
  slim: mb => `[${mb} MB image left out here: omitted]`,
};

test("historyImagePlaceholder defaults to neutral English text and stays off unless opted in", () => {
  const f = responses;
  const build = () => f.body([
    f.user(f.image(BIG)), f.reply(), f.user(f.text("now")),
  ]);
  for (const value of [undefined, null, "text", "IMAGE-SLIM", "image_slim", true, 1]) {
    const body = build();
    assert.equal(replaceHistoryImages(body, "responses", { ...KEEP_ONE, historyImagePlaceholder: value }), 1);
    assert.deepEqual(body.input[0].content[0], f.text("[historical image omitted]"));
  }
  // Opt-in is meaningless without a retained window: replacement stays disabled at the default 0.
  const body = build();
  assert.equal(replaceHistoryImages(body, "responses", { historyImagePlaceholder: "image-slim" }), 0);
  assert.deepEqual(body.input[0].content[0], f.image(BIG));
});

test("responses emits a whole-block bridge slot: one image block in, one text block out", () => {
  const f = responses;
  const handle = f.text(HANDLE);
  const body = f.body([
    f.user(handle, f.image(BIG)), f.reply(), f.user(f.text("now")),
  ]);
  assert.equal(replaceHistoryImages(body, "responses", SLIM), 1);
  const out = body.input[0].content;
  assert.equal(out.length, 2, "block count is unchanged, one picture for one text block");
  assert.deepEqual(out[0], handle, "the DSH path handle text is untouched");
  assert.deepEqual(out[1], f.text(f.slim("1.00")));
  assert.equal(isImageSlimPlaceholder(out[1].text), true);
  assert.equal(isImagePlaceholder(out[1].text), true);
  assert.equal(isHistoryImagePlaceholder(out[1].text), false);
  // Replaying the rewritten history is a no-op: the size text is stable.
  assert.equal(replaceHistoryImages(body, "responses", SLIM), 0);
  assert.deepEqual(out[1], f.text(f.slim("1.00")));
});

test("the bridge slot is recognised only as a whole block, never as a fragment", () => {
  assert.equal(isImageSlimPlaceholder("[0.01 MB image left out here: omitted]"), true);
  assert.equal(isImageSlimPlaceholder("[1.00 MB image left out here: omitted]"), true);
  // The body text is opaque to the slot, as in the reference plugin; only the boundaries matter.
  assert.equal(isImageSlimPlaceholder("[0.01 MB image left out here: anything]"), true);
  assert.equal(isImageSlimPlaceholder("[0.01 MB image left out here: omitted] and more"), false);
  assert.equal(isImageSlimPlaceholder("prefix [0.01 MB image left out here: omitted]"), false);
  assert.equal(isImageSlimPlaceholder("x[0.01 MB image left out here: omitted]"), false);
  assert.equal(isImageSlimPlaceholder("[0.01 MB image left out here: omitted]\n"), false);
  assert.equal(isImageSlimPlaceholder("[0.01 MB image left out here: omitted]]"), false);
  assert.equal(isImageSlimPlaceholder("[historical image omitted]"), false);
  assert.equal(isImagePlaceholder("prefix [0.01 MB image left out here: omitted]"), false);
  assert.equal(isImagePlaceholder("[0.01 MB image left out here: omitted]"), true);
});

test("non-Responses protocols never get the bridge wording", () => {
  const cases = {
    chat: {
      body: messages => ({ messages }),
      row: image => ({ role: "user", content: [image] }),
      reply: () => ({ role: "assistant", content: "ok" }),
      image: () => ({ type: "image_url", image_url: { url: "data:image/png;base64," + DATA } }),
      text: text => ({ type: "text", text }),
    },
    anthropic: {
      body: messages => ({ messages }),
      row: image => ({ role: "user", content: [image] }),
      reply: () => ({ role: "assistant", content: "ok" }),
      image: () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: DATA } }),
      text: text => ({ type: "text", text }),
    },
    gemini: {
      body: contents => ({ contents }),
      row: image => ({ role: "user", parts: [image] }),
      reply: () => ({ role: "model", parts: [{ text: "ok" }] }),
      image: () => ({ inlineData: { mimeType: "image/png", data: DATA } }),
      text: text => ({ text }),
    },
  };
  for (const [protocol, f] of Object.entries(cases)) {
    const body = f.body([f.row(f.image()), f.reply(), f.row(f.image())]);
    assert.equal(replaceHistoryImages(body, protocol, SLIM), 1);
    const items = Object.values(body)[0];
    assert.deepEqual(items[0].content ? items[0].content[0] : items[0].parts[0], f.text("[historical image omitted]"));
    assert.equal(isImageSlimPlaceholder("[historical image omitted]"), false);
  }
});

test("custom_tool_call_output is classified as a tool continuation", () => {
  const f = responses;
  // A contiguous tool output before the prompt belongs to that prompt's turn and is protected.
  const old = f.user(f.image(BIG));
  const tool = f.custom("call-a", f.image(BIG));
  const current = f.user(f.text("now"));
  const body = f.body([old, f.reply(), tool, current]);
  assert.equal(replaceHistoryImages(body, "responses", SLIM), 1);
  assert.deepEqual(body.input[0].content[0], f.text(f.slim("1.00")));
  assert.deepEqual(tool.output[0], f.image(BIG), "a current turn's custom tool output keeps its image");

  // Historical custom outputs are eligible under the same strict structure as function outputs.
  const historical = f.body([
    f.user(f.text("first")), f.reply(), f.custom("call-b", f.image(BIG)), f.reply(), f.user(f.text("now")),
  ]);
  assert.equal(replaceHistoryImages(historical, "responses", SLIM), 1);
  assert.deepEqual(historical.input[2].output[0], f.text(f.slim("1.00")));
});

test("custom_tool_call_output shape is recognised conservatively", () => {
  const f = responses;
  const shapes = [
    id => ({ type: "custom_tool_call_output", output: [f.image(BIG)] }),                       // no call_id
    id => ({ type: "custom_tool_call_output", call_id: id, output: [f.image(BIG)], extra: 1 }), // unknown field
    id => ({ type: "custom_tool_call_output", call_id: id, output: [f.image(BIG)], status: "in_progress" }),
    id => ({ type: "custom_tool_call_output", call_id: id, output: "not-an-array" }),
  ];
  for (const make of shapes) {
    const malformed = make("call-x");
    const body = f.body([f.user(f.text("first")), f.reply(), malformed, f.reply(), f.user(f.text("now"))]);
    assert.equal(replaceHistoryImages(body, "responses", SLIM), 0);
    assert.deepEqual(malformed.output, Array.isArray(make("call-x").output)
      ? [f.image(BIG)] : "not-an-array");
  }
});

test("existing safeguards still apply in image-slim mode", () => {
  const f = responses;
  // An unknown legacy locator pins nothing and blocks the whole request.
  const legacyMarker = f.body([
    f.user(f.image(BIG)), f.reply(),
    { ...f.output("call-c", f.text("[duplicate image omitted]"), f.image(BIG)) },
    f.reply(), f.user(f.text("now")),
  ]);
  const beforeLegacy = structuredClone(legacyMarker);
  assert.equal(replaceHistoryImages(legacyMarker, "responses", SLIM), 0);
  assert.deepEqual(legacyMarker, beforeLegacy);

  // A signed or extra-field image is not a writable slot and is left byte-identical.
  for (const protectedBlock of [
    { ...f.image(BIG), metadata: {} },
    { ...f.image(BIG), signature: "opaque" },
  ]) {
    const body = f.body([f.user(protectedBlock, f.image(BIG)), f.reply(), f.user(f.text("now"))]);
    assert.equal(replaceHistoryImages(body, "responses", SLIM), 1);
    assert.deepEqual(body.input[0].content[0], protectedBlock);
    assert.deepEqual(body.input[0].content[1], f.text(f.slim("1.00")));
  }
});

test("the shared tool-output helper is exported for entry gates", () => {
  assert.equal(isToolOutputItem({ type: "function_call_output" }, "responses"), true);
  assert.equal(isToolOutputItem({ type: "custom_tool_call_output" }, "responses"), true);
  assert.equal(isToolOutputItem({ type: "custom_tool_call_output" }, "chat"), false);
  assert.equal(isToolOutputItem({ role: "user" }, "responses"), false);
  assert.equal(isToolOutputItem(null, "responses"), false);
});

test("a parallel current-turn set of custom and function outputs is fully preserved", () => {
  const f = responses;
  const old = f.user(f.image(BIG));
  const a = f.custom("call-a", f.image(BIG));
  const b = f.output("call-b", f.image(BIG));
  const latest = f.user(f.text("now"));
  const body = f.body([old, f.reply(), latest, f.reply(), a, b]);
  assert.equal(replaceHistoryImages(body, "responses", SLIM), 1);
  assert.deepEqual(body.input[0].content[0], f.text(f.slim("1.00")));
  assert.deepEqual(a.output, [f.image(BIG)]);
  assert.deepEqual(b.output, [f.image(BIG)]);
});