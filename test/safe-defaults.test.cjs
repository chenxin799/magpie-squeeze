// Default-on acceptance + safety regression suite for the 0.4.0 default-on build.
//
// Run: node --test test/safe-defaults.test.cjs
//
// Contract under test (0.4.0 default-on, plus the historyTrim trial default-on):
//   - The empty {} option set and the manifest defaults both DEDUPE the current turn's tool text
//     (toolDedupe default true, mode content-chunks) and may PRUNE old successful tool results
//     (historyPrune default true). Neither ever makes the request grow.
//   - History tool results over 2000 chars are TRUNCATED by default (historyTrim default true,
//     trial): the history prefix changes, so the next turn's prompt-prefix cache usually misses
//     from the rewritten point onward, and an exact duplicate of a trimmed history can only
//     dedupe via a leading/trailing delta, not an exact "identical to" collapse.
//   - Explicit `{ toolDedupe:false, historyPrune:false, historyTrim:false }` is the byte-for-byte
//     0.3.1 passthrough in all four protocols. F-only-off (`toolDedupe:false`), C-only-off
//     (`historyPrune:false`) and all-off combinations each behave independently.
//   - Lossy truncation (`truncateToolText`) stays an independent opt-in; default dedupe never truncates.
//   - Anthropic cacheControl injection still happens only for an explicit "auto"; client breakpoints
//     are never moved or added otherwise.
//   - Tool-call IDs, signed blocks and opaque encrypted content survive every pass (and signed /
//     encrypted / explicit cache_control forces the whole request through untouched when prune is on).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
const PRESETS = path.resolve(__dirname, "..", "squeeze.presets.js");
const REPLAY = path.resolve(__dirname, "..", "scripts", "replay.mjs");
const FIXTURE = path.join(__dirname, "fixtures", "sanitized-session.json");
let onRequest, applyPreset, resolvePresetName, runReplay;
// Load the manifest at module scope: the protocol loops below build their option sets eagerly.
const pkg = require("../package.json");
const manifest = pkg.magpie.options;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
  ({ applyPreset, resolvePresetName } = await import(pathToFileURL(PRESETS).href));
  ({ runReplay } = await import(pathToFileURL(REPLAY).href));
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

test("manifest declares the 0.4.0 default-on truthfully and keeps real risks off", () => {
  assert.equal(manifest.toolDedupe, true, "toolDedupe default-on");
  assert.equal(manifest.toolDedupeMode, "content-chunks", "toolDedupeMode default content-chunks");
  assert.equal(manifest.historyPrune, true, "historyPrune default-on");
  assert.equal(manifest.truncateToolText, false, "lossy truncation stays off");
  assert.equal(manifest.cacheControl, "off", "cache breakpoints not injected by default");
  assert.equal(manifest.historyTrim, true, "history rewrite on by default (trial: caps growth from new content)");
  assert.equal(manifest.recall, true, "recall default-on (pruned originals logged, stubs carry labels)");
  assert.equal(manifest.historyImageKeepTurns, 0, "history image omission stays off");
  assert.equal(manifest.imageDedupe, true, "image duplicate omission stays on");
  // The 0.3.0 manifest keys that used to imply rewriting must not come back as quiet defaults.
  assert.equal("toolDelta" in manifest, false, "no legacy toolDelta default");
  // The declared option surface must include the mode so the default is a real, exposed option.
  assert.ok("toolDedupeMode" in manifest, "toolDedupeMode present in manifest option surface");
});

test("manifest declares the 0.5.0 version and the preset default truthfully", () => {
  assert.equal(pkg.version, "0.5.1", "package version is 0.5.1 (0.5.0 content plus the README/doc patch)");
  assert.equal(manifest.preset, "default", "preset defaults to the tuned configuration");
  assert.equal(manifest.historyTrim, true, "tuned default keeps historyTrim on (safe preset turns it off)");
});

// Current-turn tool text for a protocol (the field the dedupe/truncate rewrite targets).
function currentOut(body, protocol) {
  const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
  const last = rows[rows.length - 1];
  return protocol === "anthropic" ? last.content[0].content
    : protocol === "chat" ? last.content
    : protocol === "responses" ? last.output
    : last.parts[0].functionResponse.response.output;
}

// Both "empty options" and "manifest defaults" must behave identically as DEFAULT-ON.
for (const [label, options] of defaultLikeSets()) {
  test(`${label}: a 60k+ duplicate current tool result is deduped by default, never grows`, () => {
    for (const protocol of PROTOCOLS) {
      const body = fixture(protocol, BIG, BIG); // exact duplicate of history -> dedupe should fire
      const before = byteLen(body);
      onRequest(body, { protocol, options: clone(options) });
      const out = currentOut(body, protocol);
      // With historyTrim default-on the history copy is first cut to 2000 chars, so the current
      // duplicate can no longer match it exactly: dedupe fires as a leading/trailing delta against
      // the trimmed head instead of an exact "identical to" collapse. Either marker is a dedupe.
      assert.match(out, /(?:identical to message \d+ text \d+|\[(?:leading|trailing) \d+ chars repeated from message \d+ text \d+, omitted)/, `${protocol}: default dedupe collapses the duplicate (${label})`);
      assert.ok(byteLen(body) <= before, `${protocol}: default dedupe must not grow the request (${label})`);
      // IDs stay paired.
      const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
      const last = rows[rows.length - 1];
      if (protocol === "anthropic") assert.equal(last.content[0].tool_use_id, "cur-b");
      if (protocol === "chat") assert.equal(last.tool_call_id, "cur-b");
      if (protocol === "responses") assert.equal(last.call_id, "cur-b");
      if (protocol === "gemini") assert.equal(last.parts[0].functionResponse.name, "t2");
    }
  });

  test(`${label}: a unique 60k+ current tool result is left whole by default dedupe (no truncation)`, () => {
    for (const protocol of PROTOCOLS) {
      const body = fixture(protocol, "short history", BIG);
      const before = JSON.stringify(body);
      onRequest(body, { protocol, options: clone(options) });
      assert.equal(currentOut(body, protocol), BIG, `${protocol}: unique text stays whole (${label})`);
      assert.equal(JSON.stringify(body), before, `${protocol}: nothing to do, byte-identical (${label})`);
    }
  });
}

// Explicit-off = the byte-for-byte 0.3.1 passthrough (the rollback path). All three default-on
// rewrites must be off: toolDedupe, historyPrune, and historyTrim.
test("explicit toolDedupe:false + historyPrune:false + historyTrim:false is byte-identical in all four protocols", () => {
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, BIG, BIG);
    const before = JSON.stringify(body);
    onRequest(body, { protocol, options: { toolDedupe: false, historyPrune: false, historyTrim: false } });
    assert.equal(JSON.stringify(body), before, `${protocol}: full off must be byte-identical`);
  }
});

// Independence matrix: F-only-off, C-only-off, all-off each isolate the right capability.
test("capability matrix: F-only-off / C-only-off / all-off toggle independently", () => {
  // A fixture with both an eligible history tool result AND a duplicated current turn.
  for (const protocol of PROTOCOLS) {
    // C-only-off (prune off, dedupe on): current duplicate collapses, history untouched.
    // historyTrim is isolated out here: it is default-on and would rewrite the history on its own.
    {
      const body = fixture(protocol, BIG, BIG);
      const histBefore = JSON.stringify(
        (protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages).slice(0, -1));
      onRequest(body, { protocol, options: { toolDedupe: true, historyPrune: false, historyTrim: false } });
      assert.match(currentOut(body, protocol), /identical to message \d+ text \d+/, `${protocol}: dedupe fires when prune off`);
      assert.equal(JSON.stringify(
        (protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages).slice(0, -1)),
        histBefore, `${protocol}: history untouched when prune off`);
    }
    // F-only-off (dedupe off, prune off would be all-off; here dedupe off, prune left default on):
    {
      const body = fixture(protocol, BIG, BIG);
      const before = currentOut(body, protocol);
      onRequest(body, { protocol, options: { toolDedupe: false } }); // prune stays default-on
      assert.equal(currentOut(body, protocol), before, `${protocol}: dedupe off leaves the current turn verbatim`);
    }
  }
});

test("default dedupe never truncates; truncateToolText is a separate opt-in", () => {
  // Default: duplicate collapses but a *unique* long field is never cut.
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, "short history", BIG);
    onRequest(body, { protocol, options: {} });
    assert.doesNotMatch(currentOut(body, protocol), /truncated \d+ chars/, `${protocol}: default never truncates`);
  }
  // Explicit truncate with dedupe off: truncates but does not dedupe.
  for (const protocol of PROTOCOLS) {
    const body = fixture(protocol, BIG, BIG);
    onRequest(body, { protocol, options: { toolDedupe: false, historyPrune: false, truncateToolText: true, cacheControl: "off" } });
    const out = currentOut(body, protocol);
    assert.doesNotMatch(out, /identical to message/, `${protocol}: no dedupe marker`);
    assert.match(out, /truncated \d+ chars/, `${protocol}: truncated with the neutral marker`);
    assert.ok(out.length <= 24000 + 64, `${protocol}: cut to the default threshold`);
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
    for (const options of [{ historyTrim: false }, { toolDedupe: true }, { truncateToolText: true }]) {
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
      // an opt-in was passed (and never when all rewriting is off via historyTrim:false).
      if (options.historyTrim === false) assert.equal(JSON.stringify(work), before, `${protocol}: all-off no-op`);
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
  // Isolate cacheControl: a placeholder is a "reference", so with default-on historyPrune the whole
  // request would pass through untouched (stronger protection). Disable prune to test the cache path.
  onRequest(body, { protocol: "anthropic", options: { cacheControl: "auto", historyPrune: false } });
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

test("default: duplicate images are omitted; tool text follows the new default-on dedupe", () => {
  const data = Buffer.from("same image bytes, two blocks").toString("base64");
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const mk = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: BIG }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "b", content: BIG },
      { ...img },
      { ...img },
    ] },
  ] });

  // Default (manifest): duplicate image omitted AND the duplicate tool text is deduped.
  // The history copy is first trimmed to 2000 chars, so the current duplicate collapses via a
  // leading/trailing delta against the trimmed head rather than an exact "identical to" marker.
  {
    const body = mk();
    onRequest(body, { protocol: "anthropic", options: clone(manifest) });
    const blocks = body.messages[4].content;
    assert.equal(blocks[1].type, "image", "first copy retained");
    assert.equal(blocks[2].type, "text");
    assert.match(blocks[2].text, /duplicate image omitted/);
    assert.match(blocks[0].content, /(?:identical to message \d+ text \d+|\[(?:leading|trailing) \d+ chars repeated from message \d+ text \d+, omitted)/, "default dedupe collapses the duplicate tool result");
    assert.equal(body.tools, undefined, "no tools added");
    assert.equal(JSON.stringify(body).includes("cache_control"), false, "cacheControl still off by default");
  }
  // Explicit tool-text off: duplicate image still omitted; the 60k tool result stays verbatim.
  {
    const body = mk();
    onRequest(body, { protocol: "anthropic", options: { toolDedupe: false, historyPrune: false } });
    const blocks = body.messages[4].content;
    assert.equal(blocks[1].type, "image", "first copy retained");
    assert.match(blocks[2].text, /duplicate image omitted/);
    assert.equal(blocks[0].content, BIG, "with tool text off, the 60k tool result is verbatim");
  }
});

// ---------------------------------------------------------------------------
// Migration: the 0.3.0 keys are inert, so an upgraded manifest cannot silently restore 24k truncation.
// ---------------------------------------------------------------------------

test("legacy 0.3.0 keys do not re-enable rewriting; explicit off fully disables 0.4.0 defaults", () => {
  // The 0.3.0 keys are inert on their own (they do not turn anything on).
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
    // With the 0.4.0 defaults turned explicitly OFF, only the inert legacy keys remain -> verbatim.
    onRequest(body, { protocol, options: { ...legacy, toolDedupe: false, historyPrune: false } });
    const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
    const last = rows[rows.length - 1];
    const out = protocol === "anthropic" ? last.content[0].content
      : protocol === "chat" ? last.content
      : protocol === "responses" ? last.output
      : last.parts[0].functionResponse.response.output;
    assert.equal(out, BIG, `${protocol}: inert legacy keys + explicit off must not truncate or dedupe`);
  }
});

// ---------------------------------------------------------------------------
// Presets (0.5.0): `preset: "safe"` fills its values underneath explicit user options.
// ---------------------------------------------------------------------------

test("applyPreset: safe fills defaults, explicit options win, unknown presets are ignored", () => {
  // No preset (or an unknown one) returns the input unchanged — same reference, no copy.
  const plain = { toolDedupe: true };
  assert.equal(applyPreset(plain), plain, "no preset returns the input unchanged");
  const typo = { preset: "typo", toolDedupe: true };
  assert.equal(applyPreset(typo), typo, "an unknown preset name is ignored, not applied");
  assert.equal(applyPreset({ preset: "default" }).preset, "default", "preset default is a no-op");
  assert.deepEqual(applyPreset(null), {}, "non-object input resolves to empty options");
  assert.equal(resolvePresetName({}), "default");
  assert.equal(resolvePresetName({ preset: "safe" }), "safe");
  assert.equal(resolvePresetName({ preset: "typo" }), "default");
  assert.equal(resolvePresetName(null), "default");

  // Safe fills its values.
  const safe = applyPreset({ preset: "safe" });
  assert.equal(safe.historyTrim, false, "safe turns historyTrim off");
  assert.deepEqual(safe.historyPrune, { pinMode: "strict" }, "safe keeps prune on with strict pinning");
  assert.equal(safe.recall, true, "safe keeps recall on so pruning stays reversible");
  assert.equal(safe.summarize, false, "safe keeps summarization off");
  assert.equal(safe.truncateToolText, false, "safe keeps lossy truncation off");
  assert.equal(safe.structuredTrim, false, "safe keeps structured distillation off");
  assert.equal(safe.preset, "safe", "the preset key itself survives resolution");

  // Explicit user options win, in every shape.
  assert.equal(applyPreset({ preset: "safe", historyTrim: true }).historyTrim, true,
    "explicit historyTrim:true re-enables trimming under safe");
  assert.equal(applyPreset({ preset: "safe", historyPrune: false }).historyPrune, false,
    "explicit historyPrune:false stays off under safe");
  assert.deepEqual(applyPreset({ preset: "safe", historyPrune: { pinMode: "loose" } }).historyPrune,
    { pinMode: "loose" }, "explicit pinMode wins over the preset object");
  assert.deepEqual(applyPreset({ preset: "safe", historyPrune: { triggerBytes: 50000 } }).historyPrune,
    { pinMode: "strict", triggerBytes: 50000 }, "object values merge shallowly, user sub-keys winning");
  assert.equal(applyPreset({ preset: "safe", recall: false }).recall, false,
    "explicit recall:false stays off (user accepts irreversibility)");
  assert.deepEqual(applyPreset({ preset: "safe", summarize: { enabled: true } }).summarize,
    { enabled: true }, "an explicit summarizer object replaces the preset off");
  // "On with defaults" keeps the preset's sub-options: a bare `true` must not silently drop them.
  assert.deepEqual(applyPreset({ preset: "safe", historyPrune: true }).historyPrune,
    { pinMode: "strict" }, "historyPrune:true under safe still pins strictly");

  // The input is never mutated, and the preset overlay itself is frozen.
  const input = { preset: "safe", historyPrune: { triggerBytes: 50000 } };
  const before = JSON.stringify(input);
  applyPreset(input);
  assert.equal(JSON.stringify(input), before, "applyPreset must not mutate its input");
});

// History tool result for a protocol (the field historyTrim rewrites, historyPrune may prune).
function historyOut(body, protocol) {
  const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
  const hist = rows[2];
  return protocol === "anthropic" ? hist.content[0].content
    : protocol === "chat" ? hist.content
    : protocol === "responses" ? hist.output
    : hist.parts[0].functionResponse.response.output;
}

test("preset safe: history stays whole, explicit historyTrim:true re-enables trimming", () => {
  for (const protocol of PROTOCOLS) {
    // Tuned default: the 60k+ history field is head-cut to 2000 chars.
    {
      const body = fixture(protocol, BIG, BIG);
      onRequest(body, { protocol, options: {} });
      const out = historyOut(body, protocol);
      assert.ok(out.length < 5000, `${protocol}: tuned default trims history`);
      assert.match(out, /truncated/, `${protocol}: tuned default leaves the truncation marker`);
    }
    // Safe: the same history field stays verbatim (historyTrim off; the 120k tool text is
    // below the 200k prune trigger, so nothing else touches it either).
    {
      const body = fixture(protocol, BIG, BIG);
      onRequest(body, { protocol, options: { preset: "safe" } });
      assert.equal(historyOut(body, protocol), BIG, `${protocol}: safe leaves history whole`);
    }
    // Explicit historyTrim:true under safe re-enables trimming (explicit wins).
    {
      const body = fixture(protocol, BIG, BIG);
      onRequest(body, { protocol, options: { preset: "safe", historyTrim: true } });
      const out = historyOut(body, protocol);
      assert.ok(out.length < 5000, `${protocol}: explicit historyTrim:true trims under safe`);
    }
    // A typo preset behaves exactly as the tuned default.
    {
      const body = fixture(protocol, BIG, BIG);
      onRequest(body, { protocol, options: { preset: "typo" } });
      const out = historyOut(body, protocol);
      assert.ok(out.length < 5000, `${protocol}: unknown preset is ignored, tuned default applies`);
    }
  }
});

test("replay: safe preset saves less but reuses the prefix more than the tuned default", async () => {
  const tuned = await runReplay(FIXTURE, {});
  assert.equal(tuned.aggregate.savingsPct, 82.18,
    "tuned default replay with arrival slimming on and the fold-superseder weak pin " +
    "(was 67.7 before the freeze: the superseder no longer comes back whole on turns 4-8)");
  assert.equal(tuned.aggregate.prefixReusedTurns, 2,
    "tuned default reuses 2 of 7 prefixes (was 1: the slimmed re-read that becomes a " +
    "snapshotFold superseder is weak-pinned to its arrival placeholder — see prefix-freeze.test.mjs)");
  assert.equal(tuned.aggregate.crashes, 0);
  const safe = await runReplay(FIXTURE, { preset: "safe" });
  assert.equal(safe.aggregate.savingsPct, 33.66, "safe preset replay");
  assert.equal(safe.aggregate.prefixReusedTurns, 3, "safe reuses one more prefix than tuned");
  assert.equal(safe.aggregate.crashes, 0);
  assert.ok(safe.aggregate.savingsPct < tuned.aggregate.savingsPct, "safe saves less than tuned");
  assert.ok(safe.aggregate.prefixReusedTurns >= tuned.aggregate.prefixReusedTurns,
    "safe reuses at least as many prefixes as tuned");
});

test("replay: explicit historyTrim:true under safe re-enables trimming", async () => {
  const r = await runReplay(FIXTURE, { preset: "safe", historyTrim: true });
  assert.equal(r.aggregate.savingsPct, 42.22, "safe + explicit historyTrim:true (strict pinning)");
  assert.equal(r.aggregate.prefixReusedTurns, 2);
  assert.equal(r.aggregate.crashes, 0);
});