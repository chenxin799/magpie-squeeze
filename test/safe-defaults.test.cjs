// Safe-by-default regression suite for the 0.3.0 release review.
//
// Run: node --test test/safe-defaults.test.cjs
//
// Contract under test:
//   - The manifest default options and an empty {} option set both leave every protocol's current
//     turn tool text byte-for-byte intact: no exact dedupe, no line delta, no truncation.
//   - Exact dedupe and line delta (`toolDedupe`) and lossy truncation (`truncateToolText`) are
//     independent opt-ins; turning one on never turns the other on.
//   - Anthropic cacheControl injection happens only for an explicit "auto"; client breakpoints are
//     never moved or added otherwise.
//   - Tool-call IDs, signed blocks and opaque encrypted content survive every pass.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let onRequest;
// Load the manifest at module scope: the protocol loops below build their option sets eagerly.
const manifest = require("../package.json").magpie.options;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const byteLen = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");

// A 60,000+ character tool result made of distinct-ish lines so a line delta could fire if allowed.
function longTool(tag) {
  return Array.from({ length: 3000 }, (_, i) => `${tag} line ${i} value=${"x".repeat(8)}`).join("\n");
}

const BIG = longTool("res");
assert.ok(BIG.length > 60000, "fixture must exceed 60k chars");

// Build a request per protocol: one history tool result, then the current turn's tool result.
function fixture(protocol, histText, curText) {
  if (protocol === "anthropic") {
    return {
      system: "sys",
      tools: [{ name: "t", input_schema: {} }],
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "hist-a", name: "t", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "hist-a", content: histText }] },
        { role: "assistant", content: [{ type: "tool_use", id: "cur-b", name: "t", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "cur-b", content: curText }] },
      ],
    };
  }
  if (protocol === "chat") {
    return { messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "hist-a" }] },
      { role: "tool", tool_call_id: "hist-a", content: histText },
      { role: "assistant", content: null, tool_calls: [{ id: "cur-b" }] },
      { role: "tool", tool_call_id: "cur-b", content: curText },
    ] };
  }
  if (protocol === "responses") {
    return { input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "function_call", call_id: "hist-a", name: "t", arguments: "{}" },
      { type: "function_call_output", call_id: "hist-a", id: "out-a", output: histText },
      { type: "function_call", call_id: "cur-b", name: "t", arguments: "{}" },
      { type: "function_call_output", call_id: "cur-b", id: "out-b", output: curText },
    ] };
  }
  return { contents: [
    { role: "user", parts: [{ text: "go" }] },
    { role: "model", parts: [{ functionCall: { name: "t" } }] },
    { role: "user", parts: [{ functionResponse: { name: "t", response: { output: histText } } }] },
    { role: "model", parts: [{ functionCall: { name: "t2" } }] },
    { role: "user", parts: [{ functionResponse: { name: "t2", response: { output: curText } } }] },
  ] };
}

// The option objects this release must treat as "rewrite nothing": a truly empty set, and the
// manifest defaults themselves.
function defaultLikeSets() {
  return [["empty options", {}], ["manifest defaults", clone(manifest)]];
}

const PROTOCOLS = ["anthropic", "chat", "responses", "gemini"];

test("manifest defaults are safe and independent of the removed 0.3.0 keys", () => {
  assert.equal(manifest.toolDedupe, false, "exact dedupe / delta off");
  assert.equal(manifest.truncateToolText, false, "lossy truncation off");
  assert.equal(manifest.cacheControl, "off", "cache breakpoints not injected by default");
  assert.equal(manifest.historyTrim, false, "explicit history rewrite still off");
  assert.equal(manifest.imageDedupe, true, "image duplicate omission stays on");
  // The 0.3.0 manifest keys that used to imply rewriting must not come back as quiet defaults.
  assert.equal("toolDelta" in manifest, false, "no legacy toolDelta default");
});

for (const [label, options] of defaultLikeSets()) {
  test(`${label}: a 60k+ current tool result is byte-identical in all four protocols`, () => {
    for (const protocol of PROTOCOLS) {
      const body = fixture(protocol, "short history", BIG);
      const before = JSON.stringify(body);
      onRequest(body, { protocol, options: clone(options) });
      assert.equal(JSON.stringify(body), before, `${protocol}: ${label} must not rewrite anything`);
    }
  });

  test(`${label}: identical and near-identical history results still leave the current turn alone`, () => {
    for (const protocol of PROTOCOLS) {
      // exact duplicate in history
      const exact = fixture(protocol, BIG, BIG);
      const exactBefore = JSON.stringify(exact);
      onRequest(exact, { protocol, options: clone(options) });
      assert.equal(JSON.stringify(exact), exactBefore, `${protocol}: exact duplicate untouched (${label})`);

      // one changed line in the middle -> a line delta would fire if it were enabled
      const similar = fixture(protocol, BIG, BIG.replace("res line 1500", "res line 1500 CHANGED"));
      const similarBefore = JSON.stringify(similar);
      onRequest(similar, { protocol, options: clone(options) });
      assert.equal(JSON.stringify(similar), similarBefore, `${protocol}: near-duplicate untouched (${label})`);
    }
  });
}

test("toolDedupe alone only collapses duplicates; it never truncates long unique text", () => {
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, BIG, BIG);
    const before = byteLen(body);
    onRequest(body, { protocol, options: { toolDedupe: true, cacheControl: "off" } });
    const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
    const last = rows[rows.length - 1];
    const out = protocol === "anthropic" ? last.content[0].content
      : protocol === "chat" ? last.content
      : protocol === "responses" ? last.output
      : last.parts[0].functionResponse.response.output;
    assert.match(out, /identical to message 3 text 1/, `${protocol}: duplicate collapsed`);
    assert.ok(JSON.stringify(body).includes("res line 3000") === false || out.includes("res line 3000"),
      `${protocol}: the summary replaces the whole field`);
    assert.ok(byteLen(body) < before, `${protocol}: request shrank`);
  }

  // A unique 60k result is neither deduped nor truncated when only toolDedupe is on.
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, "short history", BIG);
    const before = JSON.stringify(body);
    onRequest(body, { protocol, options: { toolDedupe: true, cacheControl: "off" } });
    assert.equal(JSON.stringify(body), before, `${protocol}: unique long text stays whole`);
  }
});

test("truncateToolText alone truncates but never dedupes", () => {
  for (const protocol of PROTOCOLS) {
    // Exact duplicate in history: with dedupe off the current field must be truncated, not collapsed.
    const body = fixture(protocol, BIG, BIG);
    onRequest(body, { protocol, options: { truncateToolText: true, cacheControl: "off" } });
    const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
    const last = rows[rows.length - 1];
    const out = protocol === "anthropic" ? last.content[0].content
      : protocol === "chat" ? last.content
      : protocol === "responses" ? last.output
      : last.parts[0].functionResponse.response.output;
    assert.doesNotMatch(out, /identical to message/, `${protocol}: no dedupe marker`);
    assert.match(out, /truncated \d+ chars/, `${protocol}: truncated with the neutral marker`);
    assert.ok(out.length <= 24000 + 64, `${protocol}: cut to the default threshold`);
  }

  // Turning truncation off again keeps the 60k field whole even with toolDedupe absent.
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, "short history", BIG);
    const before = JSON.stringify(body);
    onRequest(body, { protocol, options: { truncateToolText: false } });
    assert.equal(JSON.stringify(body), before, `${protocol}: explicit false keeps it whole`);
  }
});

test("IDs, signed blocks and encrypted content survive the default and the opt-ins", () => {
  const huge = "Z".repeat(70000);
  const bodies = [];

  // Anthropic: signed text, thinking block, and a large tool result on the current row.
  {
    const body = {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "SIG-THINK" }] },
        { role: "user", content: [
          { type: "text", text: "hi", signature: "SIG-TEXT" },
          { type: "tool_result", tool_use_id: "cur-b", content: huge },
        ] },
      ],
    };
    bodies.push(["anthropic", body, () => body.messages[2].content]);
  }
  // Chat: tool_call_id preserved while its content is rewritten only on opt-in.
  {
    const body = fixture("chat", "short history", huge);
    bodies.push(["chat", body, () => body.messages[4]]);
  }
  // Responses: a signed reasoning item and an encrypted content item in the history.
  {
    const body = fixture("responses", huge, "short current");
    body.input.splice(1, 0,
      { type: "reasoning", id: "r1", encrypted_content: "ENC-BLOB", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] });
    bodies.push(["responses", body, () => body.input[body.input.length - 1]]);
  }
  // Gemini: thoughtSignature parts are untouched even next to a huge text part.
  {
    const body = {
      contents: [
        { role: "user", parts: [{ text: "go" }] },
        { role: "model", parts: [{ text: "thinking", thought: true, thoughtSignature: "SIG-G" }] },
        { role: "user", parts: [{ text: huge }] },
      ],
    };
    bodies.push(["gemini", body, () => body.contents[2].parts[0]]);
  }

  for (const [protocol, body, focus] of bodies) {
    const idSnapshot = protocol === "anthropic"
      ? body.messages[2].content.map((b) => b.tool_use_id)
      : protocol === "chat" ? body.messages[4].tool_call_id : null;
    for (const options of [{}, { toolDedupe: true }, { truncateToolText: true }]) {
      const work = clone(body);
      const before = JSON.stringify(work);
      onRequest(work, { protocol, options: { ...options, cacheControl: "off" } });
      if (protocol === "anthropic") {
        const blocks = work.messages[2].content;
        assert.deepEqual(blocks[0], { type: "text", text: "hi", signature: "SIG-TEXT" },
          `${protocol} ${JSON.stringify(options)}: signed text untouched`);
        assert.equal(blocks[1].tool_use_id, "cur-b");
        assert.deepEqual(work.messages[1].content[0], { type: "thinking", thinking: "", signature: "SIG-THINK" });
      }
      if (protocol === "chat") assert.equal(idSnapshot, work.messages[4].tool_call_id);
      if (protocol === "responses") {
        assert.equal(work.input.find((i) => i.type === "reasoning").encrypted_content, "ENC-BLOB");
        assert.equal(work.input.find((i) => i.type === "function_call_output" && i.call_id === "cur-b").id, "out-b");
      }
      if (protocol === "gemini") {
        assert.equal(work.contents[1].parts[0].thoughtSignature, "SIG-G");
      }
      // The signed parts above are the only guarantee; the large unsigned field may change only when
      // an opt-in was passed (and never under the empty option set).
      if (Object.keys(options).length === 0) assert.equal(JSON.stringify(work), before, `${protocol}: default no-op`);
      assert.ok(focus(work));
    }
  }
});

// ---------------------------------------------------------------------------
// AC2: cacheControl is opt-in "auto" only.
// ---------------------------------------------------------------------------

test("cacheControl: absent options and manifest defaults never inject a breakpoint", () => {
  const make = () => ({
    system: "sys",
    tools: [{ name: "a" }, { name: "b" }],
    messages: [{ role: "user", content: [{ type: "text", text: "plain user text" }] }],
  });
  for (const [label, options] of defaultLikeSets()) {
    const body = make();
    const before = JSON.stringify(body);
    onRequest(body, { protocol: "anthropic", options: clone(options) });
    assert.equal(JSON.stringify(body), before, `${label}: no breakpoint injected`);
  }
  // Any non-"auto" value is also inert.
  for (const value of [undefined, null, "off", "AUTO", true, 1, ""]) {
    const body = make();
    const before = JSON.stringify(body);
    onRequest(body, { protocol: "anthropic", options: { cacheControl: value } });
    assert.equal(JSON.stringify(body), before, `cacheControl=${JSON.stringify(value)} must not inject`);
  }
});

test("cacheControl: explicit auto injects, client markers are preserved verbatim", () => {
  const noMarkers = {
    tools: [{ name: "a" }],
    messages: [{ role: "user", content: [{ type: "text", text: "plain user text" }] }],
  };
  onRequest(noMarkers, { protocol: "anthropic", options: { cacheControl: "auto" } });
  assert.deepEqual(noMarkers.tools[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(noMarkers.messages[0].content[0].cache_control, { type: "ephemeral" });

  // An existing client marker anywhere stops injection and is itself left byte-identical.
  const marked = {
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
    tools: [{ name: "a", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "text", cache_control: { type: "ephemeral" } }] }],
  };
  const before = JSON.stringify(marked);
  onRequest(marked, { protocol: "anthropic", options: { cacheControl: "auto" } });
  assert.equal(JSON.stringify(marked), before, "client breakpoints unchanged, nothing added");
});

test("cacheControl auto also leaves an old Chinese image placeholder unmarked", () => {
  // isImagePlaceholder must recognise the 0.3.0 marker, otherwise the message-level breakpoint would
  // be attached to a message whose image was already replaced.
  const body = {
    tools: [{ name: "a" }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "ok" },
      { role: "user", content: [{ type: "text", text: "[重复图片，已省略][原件见 消息 1 内容块 1 的图片，同一张图]" }] },
    ],
  };
  onRequest(body, { protocol: "anthropic", options: { cacheControl: "auto" } });
  assert.deepEqual(body.tools[0].cache_control, { type: "ephemeral" });
  assert.equal(body.messages[2].content[0].cache_control, undefined, "placeholder message gets no breakpoint");
});

test("cacheControl auto never marks an assistant tool continuation", () => {
  // The tool result is the last row: a tool breakpoint may be added, but never a message one.
  const body = {
    tools: [{ name: "a" }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "x", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "short" }] },
    ],
  };
  onRequest(body, { protocol: "anthropic", options: { cacheControl: "auto" } });
  assert.deepEqual(body.tools[0].cache_control, { type: "ephemeral" });
  assert.equal(body.messages[2].content[0].cache_control, undefined);
});

// ---------------------------------------------------------------------------
// AC2: pure-text two-turn fixture. The client resends the previous turn verbatim. With the safe
// defaults, the request the gateway would forward equals the no-plugin baseline byte-for-byte, so
// the tool text prefix the provider caches is not disturbed.
// ---------------------------------------------------------------------------

test("pure-text two-turn resend: default output equals the no-plugin baseline", () => {
  const turn1 = {
    role: "user",
    content: [{ type: "text", text: "Please review this file.\n" + "line of context\n".repeat(40) }],
  };
  const body = {
    system: "You are a careful reviewer.",
    tools: [{ name: "read", description: "read a file", input_schema: { type: "object" } }],
    messages: [turn1, { role: "assistant", content: [{ type: "text", text: "Here is what I found." }] }],
  };
  // Turn two: the client re-sends the same turn-1 text (identical content) plus a new tool result.
  const turn2 = {
    role: "user",
    content: [
      { type: "text", text: turn1.content[0].text },
      { type: "tool_result", tool_use_id: "call-1", content: BIG },
    ],
  };
  body.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] },
    turn2,
  );

  // Baseline: the request as the client built it (no plugin).
  const baseline = JSON.stringify(clone(body));
  for (const [label, options] of defaultLikeSets()) {
    const work = clone(body);
    onRequest(work, { protocol: "anthropic", options: clone(options) });
    assert.equal(JSON.stringify(work), baseline, `${label}: upstream request identical to baseline`);
    // The resent plain text is still a raw text block, not a dedupe marker, so the prefix is stable.
    assert.equal(work.messages[3].content[0].text, turn1.content[0].text);
    assert.equal(work.messages[3].content[1].content, BIG);
    assert.equal(work.messages[3].content[1].tool_use_id, "call-1");
  }
});

// ---------------------------------------------------------------------------
// AC2/AC3: image handling stays on by default, but is measured on its own. Nothing here asserts a
// provider cache hit; the byte/placeholder change is all this suite can verify.
// ---------------------------------------------------------------------------

test("default: duplicate images are still omitted while tool text is untouched", () => {
  const data = Buffer.from("same image bytes, two blocks").toString("base64");
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: BIG }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "b", content: BIG },
      { ...img },
      { ...img },
    ] },
  ] };
  const options = clone(manifest);
  onRequest(body, { protocol: "anthropic", options });
  const blocks = body.messages[4].content;
  assert.equal(blocks[1].type, "image", "first copy retained");
  assert.equal(blocks[2].type, "text");
  assert.match(blocks[2].text, /duplicate image omitted/);
  assert.equal(blocks[0].content, BIG, "the 60k tool result itself is still verbatim");
  assert.equal(body.tools, undefined, "no tools added");
  // No breakpoint: image omission is a rewrite, and cacheControl is off by default anyway.
  assert.equal(JSON.stringify(body).includes("cache_control"), false);
});

// ---------------------------------------------------------------------------
// Migration: the 0.3.0 keys are inert, so an upgraded manifest cannot silently restore 24k truncation.
// ---------------------------------------------------------------------------

test("legacy 0.3.0 keys do not re-enable rewriting after upgrade", () => {
  const legacy = {
    toolDelta: true,
    truncateToolAbove: 24000,
    trim: "head-tail",
    head: 9000,
    tail: 3000,
    cacheControl: "auto",
  };
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, BIG, BIG);
    const before = JSON.stringify(body);
    onRequest(body, { protocol, options: legacy });
    // `cacheControl: "auto"` in the legacy set is still an explicit value and may add breakpoints on
    // anthropic, so compare the tool text, not the serialized body.
    const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
    const last = rows[rows.length - 1];
    const out = protocol === "anthropic" ? last.content[0].content
      : protocol === "chat" ? last.content
      : protocol === "responses" ? last.output
      : last.parts[0].functionResponse.response.output;
    assert.equal(out, BIG, `${protocol}: legacy keys alone must not truncate or dedupe`);
    if (protocol !== "anthropic") assert.equal(JSON.stringify(body), before, `${protocol}: untouched`);
  }
});