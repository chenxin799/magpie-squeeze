import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequest } from "../squeeze.middleware.js";
import {
  imagePlaceholder, isHistoryImagePlaceholder, isImagePlaceholder, omitDuplicates, planImages, replaceHistoryImages,
} from "../squeeze.images.js";

const KEEP_ONE = { historyImageKeepTurns: 1 };
// A 1×1 inline PNG and a distinguishable base64 payload for identity comparisons.
const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
const OTHER = "AwQF".repeat(128);
const PLACEHOLDER = "[historical image omitted]";
// 0.3.0 wrote Chinese markers; they must still be recognised and must still resolve their locator.
const LEGACY_HISTORY = "[历史图片，已省略]";
const legacyPlaceholder = ref => "[重复图片，已省略][原件见 " + ref + "，同一张图]";

const formats = {
  anthropic: {
    body: messages => ({ messages }),
    user: (...content) => ({ role: "user", content }),
    reply: () => ({ role: "assistant", content: "ok" }),
    output: (id, image, error = false) => ({
      role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: [image] }],
    }),
    image: (data = DATA) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } }),
    text: text => ({ type: "text", text }),
    parts: row => row.content,
    outputParts: row => row.content[0].content,
  },
  chat: {
    body: messages => ({ messages }),
    user: (...content) => ({ role: "user", content }),
    reply: () => ({ role: "assistant", content: "ok" }),
    output: (id, image) => ({ role: "tool", tool_call_id: id, content: [image] }),
    image: (data = DATA) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + data } }),
    text: text => ({ type: "text", text }),
    parts: row => row.content,
    outputParts: row => row.content,
  },
  responses: {
    body: input => ({ input }),
    user: (...content) => ({ type: "message", role: "user", content }),
    reply: () => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }),
    output: (id, image) => ({ type: "function_call_output", call_id: id, id: "output-" + id, output: [image] }),
    image: (data = DATA) => ({ type: "input_image", image_url: "data:image/png;base64," + data, detail: "high" }),
    text: text => ({ type: "input_text", text }),
    parts: row => row.content,
    outputParts: row => row.output,
  },
  gemini: {
    body: contents => ({ contents }),
    user: (...parts) => ({ role: "user", parts }),
    reply: () => ({ role: "model", parts: [{ text: "ok" }] }),
    output: (id, image) => ({ role: "user", parts: [{ functionResponse: { id, name: "screen", response: {} } }, image] }),
    image: (data = DATA) => ({ inlineData: { mimeType: "image/png", data } }),
    text: text => ({ text }),
    parts: row => row.parts,
    outputParts: row => row.parts.slice(1),
  },
};

for (const [protocol, f] of Object.entries(formats)) {
  test(`${protocol} keeps the last user turn and all its parallel tool outputs`, () => {
    const old = f.user(f.text("old prompt"), f.image());
    const oldOutput = f.output("old", f.image(OTHER));
    const latest = f.user(f.text("current prompt"), f.image());
    const a = f.output("parallel-a", f.image());
    const b = f.output("parallel-b", f.image(OTHER));
    const body = f.body([old, f.reply(), oldOutput, f.reply(), latest, f.reply(), a, b]);
    const expected = structuredClone(body);
    const expectedRows = Object.values(expected)[0];
    f.parts(expectedRows[0])[1] = f.text(PLACEHOLDER);
    if (protocol === "gemini") expectedRows[2].parts[1] = f.text(PLACEHOLDER);
    else f.outputParts(expectedRows[2])[0] = f.text(PLACEHOLDER);

    assert.equal(replaceHistoryImages(body, protocol, KEEP_ONE), 2);
    assert.deepEqual(body, expected);
    assert.equal(replaceHistoryImages(body, protocol, KEEP_ONE), 0);
  });

  test(`${protocol} keeps a current copy when only a prunable origin matches`, () => {
    const old = f.user(f.image());
    const current = f.user(f.image(), f.image());
    const body = f.body([old, f.reply(), current]);
    // The Bun stage runs before pruning. It may dedupe against another current copy.
    assert.equal(omitDuplicates(planImages(body, protocol, KEEP_ONE)), 1);
    assert.deepEqual(f.parts(current)[0], f.image());
    assert.deepEqual(f.parts(current)[1], f.text(imagePlaceholder("this message content block 1")));
    assert.equal(replaceHistoryImages(body, protocol, KEEP_ONE), 1);
    assert.equal(omitDuplicates(planImages(body, protocol, KEEP_ONE)), 0);
    assert.deepEqual(f.parts(old)[0], f.text(PLACEHOLDER));
    assert.deepEqual(f.parts(current)[0], f.image());
  });

  test(`${protocol} allows a Bun locator into retained history without blocking pruning`, () => {
    const old = f.user(f.image(OTHER));
    const recent = f.user(f.image());
    const current = f.user(f.image());
    const body = f.body([old, f.reply(), recent, f.reply(), current]);
    const options = { historyImageKeepTurns: 2 };
    assert.equal(omitDuplicates(planImages(body, protocol, options)), 1);
    assert.equal(replaceHistoryImages(body, protocol, options), 1);
    assert.deepEqual(f.parts(current)[0], f.text(imagePlaceholder("message 3 content block 1")));
    assert.deepEqual(f.parts(recent)[0], f.image());
    assert.deepEqual(f.parts(old)[0], f.text(PLACEHOLDER));
  });
}

test("Responses-only retention scopes middleware pruning and the shared image planner", () => {
  const options = {
    ...KEEP_ONE, historyImageProtocols: ["responses"], historyImagePlaceholder: "image-slim", cacheControl: "off",
  };
  for (const [protocol, f] of Object.entries(formats)) {
    const old = f.user(f.image());
    const current = f.user(f.image());
    const body = f.body([old, f.reply(), current]);
    const scoped = protocol === "responses";

    // The Bun hook uses this planner before middleware. Outside the scope an old original
    // remains eligible for ordinary duplicate detection, just as when retention is off.
    assert.equal(planImages(body, protocol, options)[0].duplicate, !scoped, protocol);
    onRequest(body, { protocol, options });
    if (scoped) {
      assert.match(f.parts(old)[0].text, /^\[\d+(?:\.\d+)? MB image left out here: omitted\]$/);
      assert.deepEqual(f.parts(current), [f.image()]);
    } else {
      assert.deepEqual(f.parts(old), [f.image()]);
      assert.deepEqual(f.parts(current), [f.text(imagePlaceholder("message 1 content block 1"))]);
    }
  }
});

test("image protocol scopes require an array of exact names", () => {
  const f = formats.responses;
  for (const [scope, enabled] of [
    [undefined, true], [[], false], [null, false], ["responses", false],
    [{ responses: true }, false], [["Responses", "openai-responses", null], false],
    [["unknown", "responses", "responses"], true],
  ]) {
    const body = f.body([f.user(f.image()), f.reply(), f.user(f.image())]);
    const options = { ...KEEP_ONE, historyImageProtocols: scope };
    assert.equal(planImages(body, "responses", options)[0].duplicate, !enabled);
    assert.equal(replaceHistoryImages(body, "responses", options), Number(enabled));
  }
});

test("retention is off by default, requires an integer 1–32, and does not depend on duplicate detection", () => {
  const f = formats.chat;
  const old = f.user(f.image());
  const current = f.user(f.image());
  const body = f.body([old, f.reply(), current]);
  for (const value of [undefined, null, 0, -1, 1.5, 33, "1", true, Infinity]) {
    const options = { historyImageKeepTurns: value };
    assert.equal(replaceHistoryImages(body, "chat", options), 0);
    assert.equal(planImages(body, "chat", options)[0].duplicate, true);
  }
  assert.equal(replaceHistoryImages(body, "chat"), 0);
  assert.equal(replaceHistoryImages(body, "chat", { historyImageKeepTurns: 32 }), 0);
  assert.equal(replaceHistoryImages(body, "chat", { ...KEEP_ONE, imageDedupe: false }), 1);
  assert.equal(isHistoryImagePlaceholder(f.parts(old)[0].text), true);
  assert.equal(isImagePlaceholder(f.parts(old)[0].text), true);
  assert.equal(isHistoryImagePlaceholder(imagePlaceholder("this message content block 1")), false);
});

test("merged user rows and tool outputs before a prompt stay within the protected window", () => {
  for (const protocol of ["anthropic", "gemini"]) {
    const f = formats[protocol];
    const old = f.user(f.image());
    const tool = f.output("parallel", f.image());
    const first = f.user(f.image());
    const second = f.user(f.image());
    const body = f.body([old, f.reply(), tool, first, second]);
    const before = structuredClone([tool, first, second]);
    assert.equal(replaceHistoryImages(body, protocol, KEEP_ONE), 1);
    assert.deepEqual([tool, first, second], before);
  }
});

test("Anthropic cache controls anywhere in the prompt prefix leave history byte-identical", () => {
  const f = formats.anthropic;
  const cache_control = { type: "ephemeral" };
  const cases = [
    body => { body.cache_control = cache_control; },
    body => { body.system = [{ ...f.text("instructions"), cache_control }]; },
    body => { body.tools = [{ name: "screen", cache_control }]; },
    body => { body.messages[0].content[0].cache_control = cache_control; },
    body => { body.messages[2].content.push({ ...f.text("cached"), cache_control }); },
    body => { body.messages.splice(2, 0, f.user({ type: "tool_result", tool_use_id: "x", content: [{ ...f.text("nested"), cache_control }] }), f.reply()); },
  ];
  for (const addCache of cases) {
    const body = f.body([f.user(f.image()), f.reply(), f.user(f.image())]);
    addCache(body);
    const before = JSON.stringify(body);
    assert.equal(replaceHistoryImages(body, "anthropic", KEEP_ONE), 0);
    assert.equal(planImages(body, "anthropic", KEEP_ONE)[0].duplicate, true);
    assert.equal(JSON.stringify(body), before);
  }
});

test("Anthropic preserved thinking protects the preceding prompt from history edits", () => {
  const f = formats.anthropic;
  const reply = { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "opaque" }] };
  const body = f.body([f.user(f.image()), reply, f.user(f.image())]);
  const before = structuredClone(body);
  assert.equal(replaceHistoryImages(body, "anthropic", KEEP_ONE), 0);
  assert.deepEqual(body, before);
});

test("middleware cannot omit the original of a same-message Bun locator after re-encoding", () => {
  const f = formats.chat;
  const old = f.user(f.image(OTHER));
  const recent = f.user(f.image());
  const current = f.user(f.image(OTHER), f.image(OTHER));
  const body = f.body([old, f.reply(), recent, f.reply(), current]);
  const options = { historyImageKeepTurns: 2 };
  const bun = planImages(body, "chat", options);
  assert.equal(omitDuplicates(bun), 1);
  bun[0].put(DATA, "image/png"); // Simulate compression yielding bytes already in retained history.
  assert.equal(replaceHistoryImages(body, "chat", options), 1);
  assert.equal(omitDuplicates(planImages(body, "chat", options)), 0);
  assert.deepEqual(current.content, [f.image(), f.text(imagePlaceholder("this message content block 1"))]);
});

test("an already planned historical locator checks its original at omission time", () => {
  const f = formats.chat;
  const old = f.user(f.image());
  const current = f.user(f.image());
  const body = f.body([old, f.reply(), current]);
  const stale = planImages(body, "chat", {});
  assert.equal(stale[0].duplicate, true);
  assert.equal(replaceHistoryImages(body, "chat", KEEP_ONE), 1);
  assert.equal(omitDuplicates(stale), 0);
  assert.deepEqual(current.content, [f.image()]);
});

test("known image locators pin old originals, while legacy or unknown locators skip pruning", () => {
  const f = formats.anthropic;
  const output = f.output("call", f.image());
  const old = f.user(f.image(OTHER));
  const marker = f.text(imagePlaceholder("message 3 content block 1/1"));
  const current = f.user(marker);
  const body = f.body([old, f.reply(), output, f.reply(), current]);
  assert.equal(replaceHistoryImages(body, "anthropic", KEEP_ONE), 1);
  assert.deepEqual(f.outputParts(output)[0], f.image());
  assert.deepEqual(current.content[0], marker);

  for (const malformed of ["[duplicate image omitted]", imagePlaceholder("unknown locator")]) {
    const legacy = f.body([f.user(f.image()), f.reply(), f.output("call", f.text(malformed)), f.reply(), f.user(f.text("now"))]);
    const before = structuredClone(legacy);
    assert.equal(replaceHistoryImages(legacy, "anthropic", KEEP_ONE), 0);
    assert.deepEqual(legacy, before);
  }
});

test("0.3.0 Chinese markers are still recognised and still pin their locator", () => {
  const f = formats.anthropic;
  // A legacy history placeholder in the current turn is recognised and left exactly as it is; the
  // older real image before it is still eligible for pruning on its own.
  assert.equal(isHistoryImagePlaceholder(LEGACY_HISTORY), true);
  assert.equal(isImagePlaceholder(LEGACY_HISTORY), true);
  const pruned = f.body([f.user(f.image()), f.reply(), f.user(f.text(LEGACY_HISTORY))]);
  assert.equal(replaceHistoryImages(pruned, "anthropic", KEEP_ONE), 1);
  assert.deepEqual(pruned.messages[2].content[0], f.text(LEGACY_HISTORY), "legacy marker untouched");

  // A legacy duplicate locator still pins the retained original it names (message 3, block 1/1).
  const output = f.output("call", f.image());
  const old = f.user(f.image(OTHER));
  const marker = f.text(legacyPlaceholder("消息 3 内容块 1/1 的图片"));
  const body = f.body([old, f.reply(), output, f.reply(), f.user(marker)]);
  assert.equal(replaceHistoryImages(body, "anthropic", KEEP_ONE), 1);
  assert.deepEqual(f.outputParts(output)[0], f.image());
  assert.deepEqual(body.messages[4].content[0], marker);
  // The cleanup pass leaves the legacy marker untouched and does not re-omit its original.
  assert.equal(omitDuplicates(planImages(body, "anthropic", KEEP_ONE)), 0);
});

test("text markers written by the middleware are neutral English too", () => {
  // Exact duplicate.
  const big = Array.from({ length: 200 }, (_, i) => `L${i} ${"a".repeat(40)}`).join("\n");
  const exact = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: big }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: big }] },
  ] };
  onRequest(exact, { protocol: "anthropic", options: { toolDedupe: true } });
  const dup = exact.messages[4].content[0].content;
  assert.ok(/^[\x20-\x7e]*$/.test(dup), `duplicate marker ASCII: ${dup}`);
  assert.match(dup, /^\[identical to message \d+ text \d+, \d+ chars omitted\]$/);

  // Head/tail truncation.
  const long = "A".repeat(40000);
  const cut = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: long }] },
  ] };
  onRequest(cut, { protocol: "anthropic", options: { truncateToolText: true, head: 9000, tail: 3000 } });
  const out = cut.messages[2].content[0].content;
  assert.ok(/^[\x20-\x7e\n]*$/.test(out), "truncation marker ASCII");
  assert.match(out, /\n\.\.\.\[truncated \d+ chars\]\.\.\.\n/);

  // Line delta (multi-hunk) over a changed line.
  const hist = Array.from({ length: 300 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
  const near = hist.replace("row 150", "row 150 CHANGED");
  const deltaBody = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: hist }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: near }] },
  ] };
  onRequest(deltaBody, { protocol: "anthropic", options: { toolDedupe: true, dedupeMin: 50 } });
  const got = deltaBody.messages[4].content[0].content;
  assert.ok(/^[\x20-\x7e\n]*$/.test(got), "delta marker ASCII");
  assert.match(got, /(?:\[\.\.\. message \d+ text \d+ lines \d+-\d+ unchanged, \d+ lines omitted|\[leading \d+ chars repeated from message \d+ text \d+, omitted|\[trailing \d+ chars repeated from message \d+ text \d+, omitted)/);
});

test("every generated marker is neutral ASCII English", () => {
  for (const [protocol, f] of Object.entries(formats)) {
    const old = f.user(f.image());
    const current = f.user(f.image(), f.image());
    const body = f.body([old, f.reply(), current]);
    omitDuplicates(planImages(body, protocol, KEEP_ONE));
    replaceHistoryImages(body, protocol, KEEP_ONE);
    const texts = [];
    const rows = Object.values(body)[0];
    for (const row of rows) {
      const parts = f.parts(row) || [];
      for (const part of parts) if (part && typeof part.text === "string") texts.push(part.text);
      if (row.content && Array.isArray(row.content)) for (const b of row.content) {
        if (b && b.type === "tool_result" && typeof b.content === "string") texts.push(b.content);
      }
    }
    assert.ok(texts.length > 0, protocol);
    for (const text of texts) {
      assert.ok(/^[\x20-\x7e]*$/.test(text), `${protocol}: marker must be ASCII: ${JSON.stringify(text)}`);
    }
  }
});

test("signed, unknown, external, malformed, and error bodies retain their original data", () => {
  const f = formats.anthropic;
  const error = f.output("err", f.image(), true);
  const malformedError = f.output("malformed-error", f.image(), "true");
  const protectedParts = [
    { ...f.image(), signature: "opaque" },
    { ...f.image(), metadata: {} },
    f.image("AB=="),
    f.image("not base64"),
    { type: "image", source: { type: "url", url: "https://example.test/image.png" } },
    { type: "image", source: { type: "file", file_id: "file-1" } },
    { type: "tool_result", tool_use_id: "signed-tool", signature: "opaque", content: [f.image()] },
    { type: "tool_result", tool_use_id: "outer-error", is_error: true, content: f.output("nested", f.image()).content },
  ];
  const old = f.user(...protectedParts, f.image());
  const body = f.body([f.user(f.text("old prompt")), f.reply(), old, error, malformedError, f.reply(), f.user(f.text("now"))]);
  const expected = structuredClone(body);
  expected.messages[2].content[protectedParts.length] = f.text(PLACEHOLDER);
  assert.equal(replaceHistoryImages(body, "anthropic", KEEP_ONE), 1);
  assert.deepEqual(body, expected);

  const g = formats.gemini;
  const signed = { ...g.image(), thoughtSignature: "opaque" };
  const signedRow = { ...g.user(g.image()), thought_signature: "opaque" };
  const geminiError = g.output("failed", g.image());
  geminiError.parts[0].functionResponse.response.error = "failed";
  const gemini = g.body([g.user(signed, g.image()), g.reply(), signedRow, geminiError, g.reply(), g.user(g.text("now"))]);
  const geminiExpected = structuredClone(gemini);
  geminiExpected.contents[0].parts[1] = g.text(PLACEHOLDER);
  assert.equal(replaceHistoryImages(gemini, "gemini", KEEP_ONE), 1);
  assert.deepEqual(gemini, geminiExpected);
});

test("scan and traversal budgets bound pruning", () => {
  const f = formats.gemini;
  const old = f.user(f.image(), f.image("AAEC".repeat(20)), f.image("AA=="));
  const body = f.body([old, f.reply(), f.user(f.text("now"))]);
  assert.equal(replaceHistoryImages(body, "gemini", { ...KEEP_ONE, scanMax: 0 }), 0);
  assert.equal(replaceHistoryImages(body, "gemini", { ...KEEP_ONE, scanMax: 80 }), 1);
  assert.deepEqual(old.parts, [f.image(), f.text(PLACEHOLDER), f.image("AA==")]);
  const tooMany = f.body([f.user(f.image()), f.reply(), f.user(...Array(4096).fill(f.text("now")))]);
  assert.equal(replaceHistoryImages(tooMany, "gemini", KEEP_ONE), 0);
  assert.deepEqual(tooMany.contents[0].parts[0], f.image());
});

// ---------------------------------------------------------------------------
<<<<<<< HEAD
// One request, one image transaction. The history pass certifies the request with a bounded node
// budget (MAX_NODES = 4096). A transcript with more content blocks than that used to make the history
// pass return 0 silently, while the middleware still ran the current row's duplicate-image pass — so
// the client's newest picture was replaced by a locator placeholder and the history it points at was
// never rewritten. Either the whole image pass stands, or none of it does.
// ---------------------------------------------------------------------------

// The pathological shape: `rows` alternating rows with `blocks` content blocks each plus the current
// row, which carries the same image twice (one duplicate to omit) after an old copy of those bytes.
const OLD_BYTES = "AwQF".repeat(300);
function oversizedHistory(protocol, historyRows, blocksPerRow, breakpoint) {
  const f = formats[protocol];
  const items = [];
  for (let i = 0; i < historyRows; i++) {
    const content = [];
    for (let b = 0; b < blocksPerRow - 1; b++) content.push(f.text(`t${i} b${b} ` + "z".repeat(60)));
    // Row 2 holds the old original the current row's duplicate would point at.
    content.push(i === 2 ? f.image(OLD_BYTES) : f.text(`tail ${i} ` + "y".repeat(30)));
    items.push(f.user(...content));
    items.push(f.reply());
  }
  // The breakpoint rides a trailing text block, never an image: every protocol's image reader rejects
  // a block carrying an extra key, so a breakpoint on the picture would quietly disable the very
  // duplicate-image step this shape is meant to exercise.
  const end = f.text("end");
  if (breakpoint) end.cache_control = { type: "ephemeral" };
  items.push(f.user(f.text("now"), f.image(OLD_BYTES), f.image(OLD_BYTES), end));
  return f.body(items);
}

function rowsOf(protocol, body) {
  return protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
}

for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
  test(`${protocol}: a history budget failure commits no image rewrite at all`, () => {
    const body = oversizedHistory(protocol, 200, 22, true);
    const f = formats[protocol];
    // Sanity: the transcript really is over the planner's node budget.
    const rows = rowsOf(protocol, body);
    const total = rows.reduce((n, row) => {
      const parts = f.parts(row);
      return n + (Array.isArray(parts) ? parts.length : 0);
    }, 0);
    assert.ok(total > 4096, `${protocol}: ${total} blocks exceeds the planner's MAX_NODES`);
    const before = structuredClone(body);

    onRequest(body, { protocol, options: { historyImageKeepTurns: 1 } });
    // Before the fix this request came out with historyImages=0 and imgDedupe=1: the newest picture
    // became a locator placeholder naming an original that was never rewritten.
    assert.deepEqual(body, before, `${protocol}: nothing is rewritten, history or current row`);
    assert.equal(JSON.stringify(body).includes("[duplicate image omitted]"), false,
      `${protocol}: the current row's duplicate image is not replaced`);
  });
}

test("the same shape below the node budget still omits both history and duplicate images", () => {
  // Positive control for the cases above: the outcome is budget-driven, not shape-driven.
  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    const f = formats[protocol];
    const body = oversizedHistory(protocol, 20, 4, false);
    // Well under the node budget: 20 turns x 4 blocks x 2 rows + the current row.
    assert.ok(rowsOf(protocol, body).length < 60, protocol);
    onRequest(body, { protocol, options: { historyImageKeepTurns: 1 } });
    const wire = JSON.stringify(body);
    assert.ok(wire.includes(PLACEHOLDER), `${protocol}: the old image is still omitted`);
    assert.ok(wire.includes("[duplicate image omitted]"), `${protocol}: the duplicate is still omitted`);
    const rows = rowsOf(protocol, body);
    const current = f.parts(rows[rows.length - 1]);
    const images = current.filter(part => part && (part.type === "image" || part.type === "image_url"
      || part.type === "input_image" || part.inlineData !== undefined || part.inline_data !== undefined));
    assert.equal(images.length, 1, `${protocol}: the first current copy is retained, the duplicate is a placeholder`);
  }
});

test("a middleware history budget failure drops the shared current-row image plan", () => {
  // The planner itself must refuse to plan duplicate omission once the shared verdict says the
  // history pass could not certify the request: an unverified origin could be the very copy a locator
  // would point at.
  const f = formats.anthropic;
  const body = f.body([f.user(f.image(OLD_BYTES)), f.reply(), f.user(f.image(OLD_BYTES), f.image(OLD_BYTES))]);
  const shared = { failed: true };
  assert.equal(omitDuplicates(planImages(body, "anthropic", KEEP_ONE, shared)), 0);
  assert.equal(omitDuplicates(planImages(body, "anthropic", {}, shared)), 0);
  assert.equal(JSON.stringify(body).includes("[duplicate image omitted]"), false);
  // Without the verdict the same body is planned normally.
  assert.equal(omitDuplicates(planImages(body, "anthropic", KEEP_ONE)), 1);
});

test("a traversal node exhaustion is a budget verdict; a policy stop is not", () => {
  // Node exhaustion reports through `state` so the caller can cancel the request's image commit.
  const f = formats.gemini;
  const rows = [f.user(f.image(OLD_BYTES)), f.reply()];
  for (let i = 0; i < 300; i++) rows.push(f.user(...Array(15).fill(f.text("pad"))));
  rows.push(f.user(f.text("now"), f.image(OLD_BYTES), f.image(OLD_BYTES)));
  const exhausted = {};
  assert.equal(replaceHistoryImages(f.body(rows), "gemini", KEEP_ONE, undefined, exhausted), 0);
  assert.equal(exhausted.failed, true, "the plan reported the budget failure");

  // A protected row (its own cache breakpoint) is a policy answer, not a budget answer: no verdict.
  const clean = f.body([f.user(f.image(OLD_BYTES)), f.reply(),
    { ...f.user(f.text("now")), cache_control: { type: "ephemeral" } }]);
  const policyState = {};
  assert.equal(replaceHistoryImages(clean, "gemini", KEEP_ONE, undefined, policyState), 0);
  assert.equal(policyState.failed, undefined, "protection is not reported as a budget failure");
  assert.equal(JSON.stringify(clean).includes(PLACEHOLDER), false);
});

test("a downstream traversal budget still bounds the pass without a request-wide verdict", () => {
  // `scanMax` is the documented one-shot per-request character cap. Exhausting it stops the pass
  // where it is; it is not the node-budget verdict that cancels the request's other image stages.
  const f = formats.gemini;
  const body = f.body([f.user(f.image(), f.image("AAEC".repeat(20)), f.image("AA==")), f.reply(), f.user(f.text("now"))]);
  const capped = {};
  assert.equal(replaceHistoryImages(body, "gemini", { ...KEEP_ONE, scanMax: 0 }, undefined, capped), 0);
  assert.equal(capped.failed, undefined, "a zero char cap is not a traversal-budget verdict");
  // A relaxed cap that still runs out mid-pass is the same bounded pass: it stops where the budget
  // ends without claiming the whole request's image work failed.
  const partial = f.body([f.user(f.image(), f.image("AAEC".repeat(20)), f.image("AA==")), f.reply(), f.user(f.text("now"))]);
  const budgeted = {};
  assert.equal(replaceHistoryImages(partial, "gemini", { ...KEEP_ONE, scanMax: 80 }, undefined, budgeted), 1);
  assert.equal(budgeted.failed, undefined);
  // The original case from the existing suite keeps its exact expectation with an ample cap.
  const ample = f.body([f.user(f.image()), f.reply(), f.user(f.text("now"))]);
  const full = {};
  assert.equal(replaceHistoryImages(ample, "gemini", KEEP_ONE, undefined, full), 1);
  assert.equal(full.failed, undefined);
=======
// The scan budget must be spent oldest-first so a stateless client that re-sends
// its whole transcript cannot make a previously replaced image revert. Before the
// fix `scanMax` was one per-request char budget spent newest-first, so every newly
// appended turn pushed the budget onto fresher rows: images replaced at turn t
// came back as originals at turn t+1, the marker count plateaued, and the request
// body grew back. `scanMax` stays a hard per-request cap; only the spend order
// changed (oldest-first), which always covers the same oldest prefix of rows.
// ---------------------------------------------------------------------------

// One distinct, comfortably-replaceable payload per seed (well over the marker size, so
// savesWireBytes always accepts the placeholder). The seed rides along inside the bytes, so a body
// that reverted a marker back to its original data is caught exactly.
const bigImages = new Map();
const seedImage = (seed) => {
  if (!bigImages.has(seed)) bigImages.set(seed, Buffer.alloc(6000, seed & 0xff).toString("base64"));
  return { type: "image", source: { type: "base64", media_type: "image/png", data: bigImages.get(seed) } };
};
const imageSeed = new Map(); // data -> seed, for reverse lookup
const imgBlock = (seed) => {
  const block = seedImage(seed);
  imageSeed.set(block.source.data, seed);
  return block;
};
const textBlock = (s) => ({ type: "text", text: s });
// A stateless turn `t`: history turns 1..t-1 (2 rows each) then the current user row. History seeds
// are `k*10+j` for k<t; the current row's images (`t*10+j`) are always retained and never omitted.
function statelessTurn(t, perTurn) {
  const messages = [];
  for (let k = 1; k < t; k++) {
    const content = [textBlock("turn " + k + " " + "z".repeat(200))];
    for (let j = 0; j < perTurn; j++) content.push(imgBlock(k * 10 + j));
    messages.push({ role: "user", content });
    messages.push({ role: "assistant", content: "ok" });
  }
  const content = [textBlock("turn " + t + " " + "z".repeat(200))];
  for (let j = 0; j < perTurn; j++) content.push(imgBlock(t * 10 + j));
  messages.push({ role: "user", content });
  return { messages };
}
// Seeds of image blocks still present anywhere (i.e. NOT replaced) after a pass.
function originalSeeds(body) {
  const set = new Set();
  for (const row of body.messages) {
    const parts = Array.isArray(row.content) ? row.content : [];
    for (const b of parts) {
      if (b && b.type === "image" && b.source && imageSeed.has(b.source.data)) set.add(imageSeed.get(b.source.data));
    }
  }
  return set;
}
const historySeeds = (t, perTurn) => {
  const out = [];
  for (let k = 1; k < t; k++) for (let j = 0; j < perTurn; j++) out.push(k * 10 + j); // current turn excluded
  return out;
};

test("scan budget is spent oldest-first: a replaced image never reverts as turns append", () => {
  const PER = 3;
  // Each image is 6000 seed bytes -> 8000 base64 chars, and walk() charges that full length. scanMax of
  // 32000 therefore covers only four payloads per request — the same "budget binds a few rows in" shape
  // as the shipped 8 MiB default against ~1 MiB images, without building multi-megabyte fixtures.
  const SCAN = 32000;
  let prevReplaced = new Set();
  let prevHistory = null;
  for (let t = 2; t <= 10; t++) {
    const body = statelessTurn(t, PER);
    replaceHistoryImages(body, "anthropic", { historyImageKeepTurns: 1, scanMax: SCAN });
    const original = originalSeeds(body);
    const replaced = new Set(historySeeds(t, PER).filter((s) => !original.has(s)));
    // Monotonic: everything replaced on an earlier turn is still replaced this turn — no reversal.
    for (const s of prevReplaced) {
      assert.ok(replaced.has(s), `turn ${t}: previously omitted seed ${s} reverted to an original image`);
    }
    // Prefix-cache stability: the history shared with the previous turn (every row before the current
    // one) is byte-identical, so an upstream prompt cache still hits. Newest-first spent the budget on
    // different recent rows each turn, so an earlier placeholder would reappear as an original here and
    // the shared prefix would diverge.
    const history = JSON.stringify(body.messages.slice(0, -1));
    if (prevHistory !== null) {
      // The previous turn's history is a strict prefix of this turn's; it must be byte-identical.
      assert.equal(JSON.stringify(body.messages.slice(0, prevHistory.rows)),
        prevHistory.bytes, `turn ${t}: shared history prefix is byte-identical`);
    }
    prevHistory = { rows: body.messages.length - 1, bytes: history };
    prevReplaced = replaced;
  }
  // The oldest replaced rows are the ones that must never come back; by turn 10 the oldest turn's
  // images (10,11,12) have been omitted at every turn since they first qualified.
  assert.ok(prevReplaced.has(10) && prevReplaced.has(11) && prevReplaced.has(12),
    "the oldest turn's images stay omitted through turn 10");
});

test("oldest-first keeps the per-request scanMax cap: a tiny budget still bounds the pass", () => {
  // Each image is 8000 base64 chars, so scanMax=10000 can touch exactly one payload before the walk's
  // `chars > 0` guard stops it — proving the pass stays a bounded one-shot scan, not an unbounded sweep.
  const PER = 3;
  const body = statelessTurn(9, PER);
  const history = historySeeds(9, PER);
  replaceHistoryImages(body, "anthropic", { historyImageKeepTurns: 1, scanMax: 10000 });
  const original = originalSeeds(body);
  const replaced = history.filter((s) => !original.has(s)).length;
  assert.equal(replaced, 1,
    `scanMax=10000 touches exactly one 8000-char payload, got ${replaced} of ${history.length}`);
>>>>>>> 12a6435 (fix(0.5.0): spend history-image scan budget oldest-first to stop image rebound)
});
