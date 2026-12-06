// Standalone tests for squeeze.middleware.js (synchronous moejs middleware).
//
// Run: node --test test/middleware.test.cjs
//
// The middleware is an ESM module; this .cjs suite loads it through a dynamic
// import() so `node --test` works without a package "test" script. Every test
// builds a request body, calls onRequest(body, ctx) once, and asserts on the
// mutated body. No network, no model calls, no sharp image encoding here:
// image dedupe in the middleware only rewrites already-encoded base64 blocks.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let onRequest;

test.before(async () => {
  ({ onRequest } = await import(pathToFileURL(MW).href));
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const utf8 = (s) => Buffer.byteLength(s, "utf8");
// The bytes a string actually costs on the wire: its JSON-escaped form, minus the two
// surrounding quotes. This is what the middleware's byteSavings() must compare, not raw UTF-8.
const wire = (s) => Buffer.byteLength(JSON.stringify(s), "utf8") - 2;
const clone = (v) => JSON.parse(JSON.stringify(v));

function b64(s) {
  return Buffer.from(s, "utf8").toString("base64");
}

// Anthropic request with one history tool result and a current one.
function anthWithTool(histText, curText, extra = {}) {
  return {
    system: "sys",
    tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: histText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: curText }] },
    ],
    ...extra,
  };
}

// Last user message is the only thing a middleware pass may rewrite.
function run(body, protocol, options) {
  // historyTrim is isolated out here: this file locks down the other passes, and trim (default-on)
  // rewrites history rows that these tests assert stay byte-identical. A test that wants trim
  // passes it explicitly and wins over this default. Default-trim behaviour is covered in
  // safe-defaults and by scripts/replay.mjs.
  const opts = { historyTrim: false, ...(options || {}) };
  const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
  const historyBefore = rows.length > 1 ? JSON.stringify(rows.slice(0, -1)) : "";
  onRequest(body, { protocol, options: opts });
  const historyAfter = rows.length > 1 ? JSON.stringify(rows.slice(0, -1)) : "";
  return {
    rows,
    last: rows[rows.length - 1],
    historyUnchanged: historyBefore === historyAfter,
  };
}

// ---------------------------------------------------------------------------
// 1. Byte-savings gate: truncation must shorten the wire (UTF-8) bytes, not
//    the UTF-16 .length. A short ASCII result with only a few chars beyond the
//    allowance previously "saved" a handful of UTF-16 code units while the
//    multi-byte marker made the serialized request grow.
// ---------------------------------------------------------------------------

test("short ASCII result just over threshold is NOT truncated when bytes would grow", () => {
  const text = "A".repeat(12021); // 12021 bytes; allowance 9000 + 3000 = 12000
  const body = anthWithTool("history", text);
  const before = utf8(JSON.stringify(body));
  // cacheControl off keeps the byte comparison to the truncation decision alone.
  const { last } = run(body, "anthropic", { head: 9000, tail: 3000, truncateToolText: true, truncateToolAbove: 12020, cacheControl: "off" });
  const out = last.content[0].content;
  const after = utf8(JSON.stringify(body));
  assert.equal(out, text, "content must be left untouched when truncating would not save bytes");
  assert.equal(after, before, "request must not grow");
});

test("large ASCII result is truncated and the request shrinks", () => {
  const text = "A".repeat(40000);
  const body = anthWithTool("history", text);
  const before = utf8(JSON.stringify(body));
  const { last } = run(body, "anthropic", { head: 9000, tail: 3000, truncateToolText: true, truncateToolAbove: 24000, cacheControl: "off" });
  const out = last.content[0].content;
  const after = utf8(JSON.stringify(body));
  assert.notEqual(out, text);
  assert.match(out, /truncated \d+ chars/);
  assert.ok(after < before, `request should shrink: ${after} < ${before}`);
  assert.ok(wire(out) < wire(text), "kept text must be shorter in JSON wire bytes than the original");
});

test("every accepted truncation strictly shrinks JSON wire bytes (escaping-aware)", () => {
  // Deterministic LCG so the failure is reproducible. The alphabet deliberately mixes
  // characters JSON escapes in one byte (\" \\ \n \t) with ones it escapes in six (\u0000..\u001f),
  // plus multi-byte and surrogate-pair characters, so the raw-vs-wire gap is exercised.
  const alphabet = ["a", "字", "😀", "\n", "é", " ", "\t", '"', "\\", "\u0001", "\u001f", "\u007f"];
  for (let seed = 1; seed <= 120; seed++) {
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    let text = "";
    const len = 100 + Math.floor(rnd() * 40000);
    for (let i = 0; i < len; i++) text += alphabet[Math.floor(rnd() * alphabet.length)];
    if (!text.includes("\n")) text = "\n" + text;
    const body = {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: text }] },
      ],
    };
    onRequest(body, {
      protocol: "anthropic",
      options: { head: 50 + (seed % 400), tail: 50, truncateToolText: true, truncateToolAbove: 20,
        trim: seed % 2 ? "smart" : "head-tail" },
    });
    const out = body.messages[2].content[0].content;
    assert.ok(out.isWellFormed(), `seed ${seed}: output must stay well-formed UTF-16`);
    if (out !== text) {
      assert.ok(wire(out) < wire(text), `seed ${seed}: kept text must be shorter in JSON wire bytes`);
    }
  }
});

// ---------------------------------------------------------------------------
// 1b. Wire-cost correctness: the JSON escaping of " \ newline and control bytes
//     (and lone surrogates) is what actually reaches the provider. A rewrite
//     whose raw UTF-8 shrinks but whose JSON wire grows must be rejected.
// ---------------------------------------------------------------------------

test("chat x*32/33/34 canary: no growth where raw UTF-8 shrank but JSON wire grew", () => {
  const runChat = (n) => {
    const x = "x".repeat(n);
    const body = { messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "b" }] },
      { role: "tool", tool_call_id: "b", content: x },
    ] };
    const before = utf8(JSON.stringify(body));
    onRequest(body, { protocol: "chat", options: { truncateToolText: true, truncateToolAbove: 10, head: 1, tail: 1, cacheControl: "off" } });
    const after = utf8(JSON.stringify(body));
    return { before, after, out: body.messages[2].content, original: x };
  };
  // x*32: raw text 32B -> raw out 31B (smaller) but JSON wire 34B -> 35B. Must be left alone.
  const c32 = runChat(32);
  assert.equal(c32.out, c32.original, "x*32 must NOT be rewritten (wire would grow)");
  assert.equal(c32.after, c32.before, "x*32 request must not grow");
  // x*33: no save either way -> left alone, request not larger.
  const c33 = runChat(33);
  assert.ok(c33.after <= c33.before, "x*33 request must not grow");
  // x*34: a real wire saving -> truncated and smaller.
  const c34 = runChat(34);
  assert.notEqual(c34.out, c34.original, "x*34 should truncate");
  assert.ok(c34.after <= c34.before, "x*34 request must not grow");
});

test("escaping-heavy text still compresses when the wire saving is real", () => {
  // Newlines/quotes/backslashes/control bytes are cheap-ish raw but expensive on the wire;
  // a large block must still shrink once truncation removes most of it.
  const text = ("a\"b\\c\n\t\u0001\u001f".repeat(2000));
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: text }] },
    ],
  };
  const before = utf8(JSON.stringify(body));
  onRequest(body, { protocol: "anthropic", options: { head: 500, tail: 200, truncateToolText: true, truncateToolAbove: 1000, cacheControl: "off" } });
  const out = body.messages[2].content[0].content;
  const after = utf8(JSON.stringify(body));
  assert.notEqual(out, text, "should truncate");
  assert.ok(after < before, `request must shrink: ${after} < ${before}`);
  assert.ok(wire(out) < wire(text), "kept text must be shorter in JSON wire bytes");
});

test("truncation of a >1M kept head/tail still works (head/tail cancel; not bounded by scan limit)", () => {
  // head + tail ~1.2M exceeds BYTE_SCAN_LIMIT (1M). A whole-string byte comparison would bail out
  // and wrongly refuse to truncate; comparing only the deleted middle vs the marker must still fire.
  const text = "A".repeat(3_000_000);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: text }] },
    ],
  };
  const before = utf8(JSON.stringify(body));
  onRequest(body, { protocol: "anthropic", options: { head: 600000, tail: 600000, truncateToolText: true, truncateToolAbove: 500000, cacheControl: "off" } });
  const out = body.messages[2].content[0].content;
  const after = utf8(JSON.stringify(body));
  assert.notEqual(out, text, "must truncate despite head+tail > 1M");
  assert.match(out, /truncated \d+ chars/);
  assert.ok(after < before, `request must shrink: ${after} < ${before}`);
});

test("smart trim falls back to plain head-tail when the diagnostic form is not worth it", () => {
  // Middle is ~400 chars with one diagnostic line; the diagnostic marker + picked line together exceed
  // the middle, so the diag form is not a saving and plain head-tail must be used instead (no 诊断).
  const text = "h".repeat(3000) + "\nERROR " + "E".repeat(380) + "\n" + "t".repeat(3000);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: text }] },
    ],
  };
  onRequest(body, { protocol: "anthropic", options: { trim: "smart", head: 3000, tail: 3000, truncateToolText: true, truncateToolAbove: 1000, cacheControl: "off" } });
  const out = body.messages[2].content[0].content;
  assert.doesNotMatch(out, /diagnostic lines matching/, "must not use the diagnostic form here");
  assert.match(out, /truncated/, "must fall back to plain head-tail");
  assert.ok(wire(out) < wire(text), "result must be smaller than the original");
});

test("smart trim uses the diagnostic form when it does help", () => {
  const mid = Array.from({ length: 800 }, (_, i) => (i % 80 === 0 ? `ERROR at ${i}` : `mid line ${i} ${"z".repeat(20)}`)).join("\n");
  const text = "h".repeat(2000) + "\n" + mid + "\n" + "t".repeat(2000);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: text }] },
    ],
  };
  onRequest(body, { protocol: "anthropic", options: { trim: "smart", head: 2000, tail: 2000, truncateToolText: true, truncateToolAbove: 1000, cacheControl: "off" } });
  const out = body.messages[2].content[0].content;
  assert.match(out, /diagnostic lines matching/, "diagnostic form should be used when it shortens");
  assert.ok(wire(out) < wire(text), "result must be smaller than the original");
  assert.ok(out.isWellFormed());
});

// ---------------------------------------------------------------------------
// 2. History, signatures, tool-call IDs, errors are protected.
// ---------------------------------------------------------------------------

test("earlier messages are byte-for-byte unchanged by any pass", () => {
  // historyTrim is isolated out by the run() helper: it is default-on and rewrites earlier
  // messages by design, so this test locks down the other passes only.
  const hist = Array.from({ length: 200 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
  const body = anthWithTool(hist, hist);
  const snap = JSON.stringify(body.messages.slice(0, -1));
  run(body, "anthropic", {});
  assert.equal(JSON.stringify(body.messages.slice(0, -1)), snap);
});

test("signed/thought blocks in the writable turn are never rewritten", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [
        { type: "text", text: "hi", signature: "SIG" },
        { type: "tool_result", tool_use_id: "b", content: "Z".repeat(30000) },
      ] },
    ],
  };
  // Isolate truncateToolText: the signed text block is pinned by the preflight, so prune leaves it
  // verbatim while an unsigned sibling is still truncated. Prune stays off here to show the older
  // 0.3.1 truncate path on its own.
  run(body, "anthropic", { historyPrune: false, truncateToolText: true, truncateToolAbove: 1000 });
  assert.deepEqual(body.messages[2].content[0], { type: "text", text: "hi", signature: "SIG" });
  assert.ok(body.messages[2].content[1].content.length < 30000, "unsigned tool result still truncated");
});

test("default-on: a signed text block is pinned verbatim while its unsigned sibling is rewritten", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [
        { type: "text", text: "hi", signature: "SIG" },
        { type: "tool_result", tool_use_id: "b", content: "Z".repeat(30000) },
      ] },
    ],
  };
  run(body, "anthropic", {}); // defaults: historyPrune on, toolDedupe on
  assert.deepEqual(body.messages[2].content[0], { type: "text", text: "hi", signature: "SIG" },
    "the signed block is byte-identical");
  // The unsigned sibling on the same row is untouched only because there is no historical turn to
  // prune yet; the signed block's protection is the block-level pin asserted above.
});

test("Anthropic error tool_result is preserved whole", () => {
  const big = "E".repeat(30000);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", is_error: true, content: big }] },
    ],
  };
  run(body, "anthropic", { truncateToolText: true, truncateToolAbove: 1000 });
  assert.equal(body.messages[2].content[0].content.length, 30000);
});

// ---------------------------------------------------------------------------
// 3. Text dedupe across all four protocols; result is smaller and IDs intact.
// ---------------------------------------------------------------------------

test("exact duplicate tool result collapses in each protocol", () => {
  const big = Array.from({ length: 200 }, (_, i) => `L${i} ${"a".repeat(40)}`).join("\n");

  // anthropic
  {
    const body = anthWithTool(big, big);
    const before = utf8(JSON.stringify(body));
    run(body, "anthropic", { toolDedupe: true, cacheControl: "off" });
    const out = body.messages[4].content[0].content;
    assert.match(out, /identical to message \d+ text \d+/);
    assert.equal(body.messages[4].content[0].tool_use_id, "b");
    assert.ok(utf8(JSON.stringify(body)) < before);
  }
  // chat (string tool content, role "tool")
  {
    const body = { messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "a" }] },
      { role: "tool", tool_call_id: "a", content: big },
      { role: "assistant", content: null, tool_calls: [{ id: "b" }] },
      { role: "tool", tool_call_id: "b", content: big },
    ] };
    const before = utf8(JSON.stringify(body));
    run(body, "chat", { toolDedupe: true });
    assert.match(body.messages[4].content, /identical to message \d+ text \d+/);
    assert.equal(body.messages[4].tool_call_id, "b");
    assert.ok(utf8(JSON.stringify(body)) < before);
  }
  // responses
  {
    const body = { input: [
      { role: "user", content: "go" },
      { type: "function_call", call_id: "a" },
      { type: "function_call_output", call_id: "a", output: big },
      { type: "function_call", call_id: "b" },
      { type: "function_call_output", call_id: "b", output: big },
    ] };
    const before = utf8(JSON.stringify(body));
    run(body, "responses", { toolDedupe: true });
    assert.match(body.input[4].output, /identical to message \d+ text \d+/);
    assert.equal(body.input[4].call_id, "b");
    assert.ok(utf8(JSON.stringify(body)) < before);
  }
  // gemini
  {
    const body = { contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "t" } }] },
      { role: "user", parts: [{ functionResponse: { name: "t", response: { output: big } } }] },
      { role: "model", parts: [{ functionCall: { name: "t2" } }] },
      { role: "user", parts: [{ functionResponse: { name: "t2", response: { output: big } } }] },
    ] };
    const before = utf8(JSON.stringify(body));
    run(body, "gemini", { toolDedupe: true });
    assert.match(body.contents[4].parts[0].functionResponse.response.output, /identical to message \d+ text \d+/);
    assert.ok(utf8(JSON.stringify(body)) < before);
  }
});

// ---------------------------------------------------------------------------
// 4. Multi-hunk line delta is exactly reconstructable from the history field.
// ---------------------------------------------------------------------------

test("multi-hunk markers reconstruct the current text byte-for-byte from history", () => {
  const reconstruct = (out, histText) => {
    let r = out.replace(/\[\.\.\. [^\n]*lines (\d+)-(\d+) unchanged, (\d+) lines omitted\]\n/g, (_m, a, b, c) => {
      a = +a; b = +b; c = +c;
      assert.equal(b - a + 1, c, "omitted count must match the referenced range");
      return histText.split("\n").slice(a - 1, b).join("\n") + "\n";
    });
    r = r.replace(/\[leading (\d+) chars repeated from [^\]]*, omitted\]\n/g, (_m, n) => "\u0000H" + n + "\u0000");
    r = r.replace(/\n\[trailing (\d+) chars repeated from [^\]]*, omitted\]/g, (_m, n) => "\u0000T" + n + "\u0000");
    r = r.replace(/\u0000H(\d+)\u0000/g, (_m, n) => histText.slice(0, +n));
    r = r.replace(/\u0000T(\d+)\u0000/g, (_m, n) => histText.slice(histText.length - +n));
    return r;
  };

  let modified = 0;
  for (let seed = 1; seed <= 200; seed++) {
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    const n = 8 + Math.floor(rnd() * 180);
    const base = Array.from({ length: n }, (_, i) => `L${i}_${"a".repeat(5 + Math.floor(rnd() * 45))}`);
    const cur = base.slice();
    const edits = 1 + Math.floor(rnd() * 6);
    for (let e = 0; e < edits; e++) cur[Math.floor(rnd() * cur.length)] = `L_EDIT${e}_${"b".repeat(5 + Math.floor(rnd() * 25))}`;
    if (rnd() < 0.4) cur.splice(Math.floor(rnd() * cur.length), 0, "INSERTED_" + "q".repeat(10));
    if (rnd() < 0.3) cur.splice(Math.floor(rnd() * cur.length), 1);
    const histText = base.join("\n");
    const curText = cur.join("\n");
    if (curText === histText) continue;

    const body = anthWithTool(histText, curText);
    const { last, historyUnchanged } = run(body, "anthropic", {
      toolDedupe: true, dedupeMin: 50, head: 9000, tail: 3000, truncateToolText: true, truncateToolAbove: 100000,
    });
    assert.ok(historyUnchanged, `seed ${seed}: history must be untouched`);
    const out = last.content[0].content;
    if (out === curText) continue;
    modified++;
    assert.equal(reconstruct(out, histText), curText, `seed ${seed}: reconstruction must match`);
  }
  assert.ok(modified > 20, `expected many modified cases, got ${modified}`);
});

// ---------------------------------------------------------------------------
// 5. history-trim interop: only the duplicated prefix is dropped, the new tail
//    the model has not read yet is kept.
// ---------------------------------------------------------------------------

test("history-trim truncated history: duplicated prefix dropped, new tail kept", () => {
  const body = Array.from({ length: 200 }, (_, i) => `line ${i} value=${"x".repeat(30)}`).join("\n");
  const prefix = body.slice(0, 2000) + "\n...[truncated]";
  const current = body.slice(0, 2000) + "\nNEWTAIL_" + "z".repeat(60);
  const req = anthWithTool(prefix, current);
  const { last } = run(req, "anthropic", { toolDedupe: true, dedupeMin: 512, head: 9000, tail: 3000 });
  const out = last.content[0].content;
  assert.ok(out.includes("NEWTAIL_"), "new tail must survive");
  assert.ok(utf8(out) < utf8(current), "result must be smaller");
});

// ---------------------------------------------------------------------------
// 6. Cache-control injection (Anthropic only).
// ---------------------------------------------------------------------------

test("cacheControl auto: adds a breakpoint to the last tool, not the tool result message", () => {
  const body = {
    tools: [{ name: "a" }, { name: "b" }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "R".repeat(100) }] },
    ],
  };
  run(body, "anthropic", { cacheControl: "auto", toolDedupe: true });
  assert.deepEqual(body.tools[1].cache_control, { type: "ephemeral" });
  assert.equal(body.tools[0].cache_control, undefined);
  assert.equal(body.messages[2].content[0].cache_control, undefined);
});

test("cacheControl auto: adds a message-level breakpoint only for raw plain user text", () => {
  const body = { tools: [{ name: "a" }], messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] };
  run(body, "anthropic", { cacheControl: "auto", toolDedupe: true });
  assert.deepEqual(body.messages[0].content[1].cache_control, { type: "ephemeral" });
  assert.equal(body.messages[0].content[0].cache_control, undefined);
});

test("cacheControl auto: existing breakpoint anywhere disables injection", () => {
  const body = {
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "a" }],
    messages: [{ role: "user", content: "hi" }],
  };
  run(body, "anthropic", { cacheControl: "auto", toolDedupe: true });
  assert.equal(body.tools[0].cache_control, undefined);
  assert.equal(body.messages[0].content, "hi");
});

test("cacheControl off: no breakpoints are injected", () => {
  const body = { tools: [{ name: "a" }], messages: [{ role: "user", content: "hello" }] };
  run(body, "anthropic", { toolDedupe: true, cacheControl: "off" });
  assert.equal(body.tools[0].cache_control, undefined);
  assert.equal(body.messages[0].content, "hello");
});

test("cacheControl auto: a deduped tool result message gets no message-level breakpoint", () => {
  const big = "Z".repeat(600);
  const body = anthWithTool(big, big);
  run(body, "anthropic", { cacheControl: "auto", toolDedupe: true });
  const last = body.messages[4];
  assert.match(last.content[0].content, /identical to message \d+ text \d+/);
  assert.doesNotMatch(JSON.stringify(last.content), /cache_control/);
});

// ---------------------------------------------------------------------------
// 7. Image dedupe (middleware only sees encoded blocks).
// ---------------------------------------------------------------------------

test("identical image in the current turn is replaced by a located placeholder", () => {
  const data = b64("duplicate image bytes, same turn");
  const body = { messages: [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
      { type: "text", text: "between" },
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ] },
  ] };
  const before = utf8(JSON.stringify(body));
  run(body, "anthropic", { imageDedupe: true });
  const content = body.messages[2].content;
  assert.equal(content[0].type, "image", "the retained original stays");
  assert.match(content[2].text, /duplicate image omitted/);
  assert.ok(utf8(JSON.stringify(body)) < before);
});

test("image dedupe prefers the nearest history copy", () => {
  const data = b64("image present in two history messages");
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const body = { messages: [
    { role: "user", content: [clone(img), { type: "text", text: "m1" }] },
    { role: "assistant", content: [{ type: "text", text: "a" }] },
    { role: "user", content: [clone(img), { type: "text", text: "m3" }] },
    { role: "assistant", content: [{ type: "text", text: "b" }] },
    { role: "user", content: [clone(img)] },
  ] };
  run(body, "anthropic", { imageDedupe: true });
  assert.match(body.messages[4].content[0].text, /message 3 content block 1/);
});

test("images with different detail do not dedupe", () => {
  const data = b64("detail sensitive");
  const body = { messages: [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + data, detail: "auto" } }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + data, detail: "high" } }] },
  ] };
  run(body, "chat", { imageDedupe: true });
  assert.equal(body.messages[2].content[0].type, "image_url");
});

test("padded and unpadded base64 of the same bytes dedupe (image)", () => {
  const padded = b64("padding equivalence for images!!"); // ends with '='
  assert.ok(padded.endsWith("="));
  const unpadded = padded.replace(/=+$/, "");
  const body = { messages: [
    { role: "user", content: [{ type: "text", text: "h" }, { type: "image", source: { type: "base64", media_type: "image/png", data: padded } }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: unpadded } }] },
  ] };
  run(body, "anthropic", { imageDedupe: true });
  assert.match(body.messages[2].content[0].text, /duplicate image omitted/);
});

// ---------------------------------------------------------------------------
// 8. Never throws on malformed / unusual input.
// ---------------------------------------------------------------------------

test("malformed bodies are ignored without throwing", () => {
  for (const bad of [
    null, undefined, {}, { messages: [] }, { messages: "x" },
    { messages: [{ role: "assistant", content: "hi" }] }, // last is not writable
    { messages: [{ role: "user", content: 42 }] },
  ]) {
    assert.doesNotThrow(() => onRequest(bad, { protocol: "anthropic", options: {} }));
  }
});

// ---------------------------------------------------------------------------
// 9. Protocol isolation: a body must be touched only when its shape matches
//    the declared protocol, and cache injection is Anthropic-only. Mirrors how
//    the gateway scopes middleware by ctx.protocol (cf. magpie-image-slim,
//    which ignores everything but `responses`).
// ---------------------------------------------------------------------------

test("unknown / mismatched protocol+body / non-writable last turn are no-ops", () => {
  const cases = [
    ["openai-xyz", { messages: [{ role: "user", content: "hi" }] }],
    ["chat", { input: [{ role: "user", content: "hi" }] }],        // responses-shaped body
    ["responses", { messages: [{ role: "user", content: "hi" }] }], // chat-shaped body
    ["gemini", { messages: [{ role: "user", content: "hi" }] }],    // anthropic-shaped body
    ["anthropic", { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "x" }] }],
  ];
  for (const [protocol, body] of cases) {
    const snap = JSON.stringify(body);
    onRequest(body, { protocol, options: { cacheControl: "auto", truncateToolText: true, truncateToolAbove: 1 } });
    assert.equal(JSON.stringify(body), snap, `${protocol}: body must not change`);
  }
});

test("cache injection happens for anthropic only, never chat / unknown", () => {
  for (const protocol of ["chat", "openai", "openai-xyz"]) {
    const body = { tools: [{ name: "t" }], messages: [{ role: "user", content: "hi" }] };
    onRequest(body, { protocol, options: { cacheControl: "auto" } });
    assert.equal(body.tools[0].cache_control, undefined, `${protocol}: no cache_control`);
  }
});

test("only tool text fields are compressed, never user prose", () => {
  const body = { messages: [{ role: "user", content: "PROSE ".repeat(3000) }] };
  const snap = JSON.stringify(body);
  onRequest(body, { protocol: "anthropic", options: { truncateToolText: true, truncateToolAbove: 100, head: 50, tail: 20 } });
  assert.equal(JSON.stringify(body), snap, "user message content is not a tool field");
});

// ---------------------------------------------------------------------------
// 10. Wire convention: mutate in place and return the body; return undefined
//     when nothing changed (matches history-trim / param-override / think-tags
//     / image-slim).
// ---------------------------------------------------------------------------

test("onRequest returns undefined when unchanged and the body when changed", () => {
  const untouched = { messages: [{ role: "assistant", content: "x" }] };
  assert.equal(onRequest(untouched, { protocol: "anthropic", options: {} }), undefined);

  const big = "x".repeat(9000);
  const changed = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: big }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: big }] },
    ],
  };
  const ret = onRequest(changed, { protocol: "anthropic", options: { cacheControl: "off" } });
  assert.equal(ret, changed, "must return the same (mutated) body object");
});

test("running the middleware twice is idempotent", () => {
  const hist = Array.from({ length: 150 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
  const cur = hist.replace("row 20", "row 20 CHANGED");
  const body = anthWithTool(hist, cur);
  onRequest(body, { protocol: "anthropic", options: {} });
  const once = JSON.stringify(body);
  onRequest(body, { protocol: "anthropic", options: {} });
  assert.equal(JSON.stringify(body), once, "second pass must not change anything further");
});

test("coexists with history-trim: an already-truncated history field is left intact, IDs preserved", () => {
  // Deterministic synthesis of the state @magpie-community/middleware-history-trim leaves behind
  // (its documented contract: a tool result cut to maxToolLength and ending with "\n...[truncated]").
  // Loading the reference plugin here would need a machine-specific path and depends on its internal
  // quirks to fire; instead we reproduce its exact output shape, so the squeeze guarantee is tested
  // directly with no external dependency and no silently-swallowed import error.
  const visible = Array.from({ length: 60 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n"); // ~2400 chars
  const histTruncated = visible + "\n...[truncated]";
  const body = anthWithTool(histTruncated, "short current result");
  const snap = JSON.stringify(body.messages[2]);
  run(body, "anthropic", { toolDedupe: true, dedupeMin: 512 });
  assert.equal(JSON.stringify(body.messages[2]), snap, "squeeze must not alter the truncated history");
  assert.equal(body.messages[2].content[0].tool_use_id, "a");
  assert.equal(body.messages[4].content[0].tool_use_id, "b");
});

// ---------------------------------------------------------------------------
// Responses: a trailing custom_tool_call_output must reach the history-image
// omission pass. writable() previously only accepted function_call_output, so
// onRequest() returned before replaceHistoryImages() ever ran.
// ---------------------------------------------------------------------------

test("responses: custom_tool_call_output as the last item still runs history-image omission", () => {
  const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
  const OTHER = "AwQF".repeat(128);
  const img = (d) => ({ type: "input_image", image_url: "data:image/png;base64," + d, detail: "high" });
  const txt = (t) => ({ type: "input_text", text: t });
  const reply = () => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] });

  const make = (lastType) => ({ input: [
    { type: "message", role: "user", content: [txt("old"), img(DATA)] },
    reply(),
    { type: "message", role: "user", content: [txt("new"), img(OTHER)] },
    reply(),
    { type: lastType, call_id: "c", id: "out-c", output: [txt("done")] },
  ] });

  for (const lastType of ["function_call_output", "custom_tool_call_output"]) {
    const body = make(lastType);
    const oldBefore = JSON.stringify(body.input[0]);
    const newBefore = JSON.stringify(body.input[2]);
    onRequest(body, { protocol: "responses", options: { historyImageKeepTurns: 1 } });
    // Old-turn image is omitted -> its content block becomes a history placeholder text block.
    assert.notEqual(JSON.stringify(body.input[0]), oldBefore, `${lastType}: old history image should be replaced`);
    assert.ok(JSON.stringify(body.input[0].content).includes("historical image omitted"),
      `${lastType}: old image replaced by history placeholder`);
    // The kept (most recent) user-turn image is untouched.
    assert.equal(JSON.stringify(body.input[2]), newBefore, `${lastType}: current turn untouched`);
    // Second pass is a no-op (placeholder is idempotent).
    const once = JSON.stringify(body);
    onRequest(body, { protocol: "responses", options: { historyImageKeepTurns: 1 } });
    assert.equal(JSON.stringify(body), once, `${lastType}: second pass stable`);
  }
});

test("responses: custom_tool_call_output terminal item also enters current-turn TEXT processing", () => {
  // visitText must treat both function_call_output and custom_tool_call_output as tool outputs (text in
  // `output`), so a long terminal output is deduped/truncated, not skipped because type !== function_call_output.
  const big = "x".repeat(40000);
  const make = (lastType) => ({ input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "function_call", call_id: "a", name: "t", arguments: "{}" },
    { type: lastType, call_id: "a", id: "out-a", output: big },
  ] });
  for (const lastType of ["function_call_output", "custom_tool_call_output"]) {
    const body = make(lastType);
    const before = utf8(JSON.stringify(body));
    onRequest(body, { protocol: "responses", options: { truncateToolText: true, truncateToolAbove: 24000, cacheControl: "off" } });
    const out = body.input[2].output;
    assert.notEqual(out, big, `${lastType}: terminal output should be truncated`);
    assert.match(out, /truncated \d+ chars/, `${lastType}: truncated marker present`);
    assert.ok(utf8(JSON.stringify(body)) < before, `${lastType}: request should shrink`);
  }
});
