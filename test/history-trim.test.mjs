// Tests for squeeze.history.js — the historyTrim subset integrated from
// @magpie-community/middleware-history-trim 0.2.0.
//
// Run: node --test test/history-trim.test.mjs
//
// Covers: default-off byte identity, same-input-same-bytes vs the reference
// plugin (skipped when it is not installed), the four protocol boundaries,
// signature / explicit-cache / error exclusions, config clamps, and the
// guarantee that field-only replacement keeps block count, order and tool IDs
// (so squeeze's delta locators and image slots stay valid). Also exercises the
// squeeze.middleware.js entry wiring.

import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { historyTrim } from "../squeeze.history.js";
import { onRequest } from "../squeeze.middleware.js";
import { preparePrune } from "../squeeze.prune.js";

const REF_PATH = "/root/.config/magpie/plugins/node_modules/@magpie-community/middleware-history-trim/history-trim.middleware.js";
const clone = (v) => JSON.parse(JSON.stringify(v));

async function loadRef() {
  try {
    return await import(pathToFileURL(REF_PATH).href);
  } catch {
    return null;
  }
}

// --- body builders -----------------------------------------------------------

function anthBody(histText, curText = "current") {
  return {
    system: "sys",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: histText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: curText },
    ],
  };
}

function chatBody(histText, curText = "current") {
  return {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "a" }] },
      { role: "tool", tool_call_id: "a", content: histText },
      { role: "assistant", content: null, tool_calls: [{ id: "b" }] },
      { role: "tool", tool_call_id: "b", content: curText },
    ],
  };
}

function responsesBody(histText, curText = "current") {
  return {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "function_call", call_id: "a", name: "t", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: histText },
      { type: "function_call", call_id: "b", name: "t", arguments: "{}" },
      { type: "function_call_output", call_id: "b", output: curText },
    ],
  };
}

function geminiBody(histText, curText = "current") {
  return {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "t", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "t", response: { stdout: histText } } }] },
      { role: "model", parts: [{ functionCall: { name: "t", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "t", response: { stdout: curText } } }] },
    ],
  };
}

const LONG = ("line of words here ".repeat(400)); // ~8k chars

// ---------------------------------------------------------------------------
// 1. Default off: absence or false leaves the body byte-for-byte alone.
// ---------------------------------------------------------------------------

test("default off at the function level; default ON through onRequest (trial)", () => {
  for (const proto of ["anthropic", "chat", "responses", "gemini"]) {
    const mk = { anthropic: anthBody, chat: chatBody, responses: responsesBody, gemini: geminiBody }[proto];
    const body = mk(LONG);
    const snap = JSON.stringify(body);
    // Direct historyTrim() calls keep the old contract: undefined / false means off.
    assert.equal(historyTrim(clone(body), proto, undefined), undefined, proto + " undefined");
    assert.equal(historyTrim(clone(body), proto, false), undefined, proto + " false");
    // Explicit false through the public entry still leaves the body byte-identical.
    const b2 = clone(body);
    onRequest(b2, { protocol: proto, options: { historyTrim: false } });
    assert.equal(JSON.stringify(b2), snap, proto + " onRequest explicit false");
    // But the trial default ({}) now trims: the old tool result is cut, the current turn is not.
    const b3 = clone(body);
    onRequest(b3, { protocol: proto, options: {} });
    assert.notEqual(JSON.stringify(b3), snap, proto + " onRequest default trims");
  }
});

// ---------------------------------------------------------------------------
// 2. Exact golden output (byte-for-byte), independent of the reference module.
// ---------------------------------------------------------------------------

test("history trim scope gates tool truncation and blank-line folding in middleware", () => {
  const historyTrim = {
    maxToolLength: 500, foldBlankLines: true, protocols: ["anthropic", "chat", "responses"],
  };
  const builders = { anthropic: anthBody, chat: chatBody, responses: responsesBody, gemini: geminiBody };
  const text = "before\n\n\nafter";
  for (const [protocol, build] of Object.entries(builders)) {
    const body = build(LONG);
    if (protocol === "gemini") body.contents[0].parts[0].text = text;
    else if (protocol === "responses") body.input[0].content[0].text = text;
    else body.messages[0].content = text;
    const before = clone(body);

    onRequest(body, { protocol, options: { historyTrim, cacheControl: "off" } });
    if (protocol === "gemini") {
      assert.deepEqual(body, before);
    } else {
      const json = JSON.stringify(body);
      assert.ok(json.includes("...[truncated]"), protocol);
      assert.ok(json.includes(JSON.stringify("before\n\nafter")), protocol);
    }
  }
});

test("history trim protocol scopes require an array of exact names", () => {
  const body = geminiBody(LONG);
  for (const [scope, enabled] of [
    [undefined, true], [[], false], [null, false], ["gemini", false],
    [{ gemini: true }, false], [["Gemini", "google", null], false],
    [["unknown", "gemini", "gemini"], true],
  ]) {
    assert.equal(Boolean(historyTrim(body, "gemini", { protocols: scope })), enabled);
  }
  assert.ok(historyTrim(body, "gemini", true));
});

test("golden head truncation is a prefix plus the reference suffix", () => {
  const out = historyTrim(anthBody("a".repeat(500)), "anthropic", { maxToolLength: 256 });
  assert.equal(out.messages[2].content[0].content, "a".repeat(256) + "\n...[truncated]");
});

test("golden head-tail truncation keeps 65/35 with an omitted-chars marker", () => {
  // maxToolLength 300 -> head 195, tail 105; all-'a' text has no whitespace, so cuts land exactly.
  const out = historyTrim(anthBody("a".repeat(500)), "anthropic", { maxToolLength: 300, truncationMode: "head-tail" });
  assert.equal(out.messages[2].content[0].content,
    "a".repeat(195) + "\n...[truncated 200 chars]...\n" + "a".repeat(105));
});

// ---------------------------------------------------------------------------
// 3. Same input, same bytes as the reference plugin (all four protocols).
// ---------------------------------------------------------------------------

test("byte-identical to @magpie-community/middleware-history-trim on samples both protect identically", async (t) => {
  const ref = await loadRef();
  if (!ref) return t.skip("reference plugin not installed at " + REF_PATH);

  // Only compare samples where BOTH implementations apply the SAME protections, so a difference is a
  // real regression and never a deliberate divergence:
  //   - no squeeze / delta / image marker tokens (historyTrim refuses to fold those; the reference does not);
  //   - no blank-line run (the reference's whitespace-fold step is not ported);
  //   - no fenced code (squeeze's fold skips fences; fold is off here anyway, but keep samples clean);
  //   - no trailing spaces/tabs at line ends (the reference's trimLineEnds strips them; squeeze does not);
  //   - plain ASCII only, so head-tail does not hit squeeze's JSON-wire gate at a divergence point.
  const atoms = ["a", "b", "abc", "line\n", "xyz"];
  const MARKER_RE = /\[…|已截断|已省略|与…|与前文重复|与后文重复|重复图片|历史图片|truncated|lines omitted|chars omitted|duplicate image omitted|historical image omitted/;
  const safe = (text) => !MARKER_RE.test(text) && !/\n{3,}/.test(text) && !/```|~~~/.test(text)
    && !/[ \t](\n|$)/.test(text) && /^[\x00-\x7f]*$/.test(text);

  const modes = [{ maxToolLength: 2000 }, { maxToolLength: 500 }, { maxToolLength: 256 },
    { maxToolLength: 500, truncationMode: "head-tail" }, { maxToolLength: 3000, truncationMode: "head-tail" }];
  const builders = { anthropic: anthBody, chat: chatBody, responses: responsesBody, gemini: geminiBody };
  const refFlags = { anthropic: {}, chat: {}, responses: { trimResponses: true }, gemini: { trimGemini: true } };
  const arrayKey = { anthropic: "messages", chat: "messages", responses: "input", gemini: "contents" };

  let s = 12345 >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  let compared = 0;
  for (let seed = 0; seed < 200 && compared < 150; seed++) {
    const len = 100 + Math.floor(rnd() * 6000);
    let text = "";
    while (text.length < len) text += atoms[Math.floor(rnd() * atoms.length)];
    if (!safe(text)) continue;
    compared++;
    for (const [proto, build] of Object.entries(builders)) {
      const opts = modes[seed % modes.length];
      const a = build(text), b = build(text);
      const r = ref.onRequest(a, { options: { ...opts, ...refFlags[proto] } });
      const m = historyTrim(b, proto, opts);
      const key = arrayKey[proto];
      const refArr = r === undefined ? a[key] : r[key];
      const mineArr = m ? m[key] : b[key];
      assert.equal(JSON.stringify(mineArr), JSON.stringify(refArr),
        `seed ${seed} ${proto} ${JSON.stringify(opts)}`);
      assert.equal(m === undefined, JSON.stringify(refArr) === JSON.stringify(build(text)[key]),
        `seed ${seed} ${proto} changed-flag ${JSON.stringify(opts)}`);
    }
  }
  assert.ok(compared >= 50, `expected enough comparable samples, got ${compared}`);
});

// ---------------------------------------------------------------------------
// 4. Four protocol boundaries: each shape is cut in its own slot.
// ---------------------------------------------------------------------------

test("anthropic: string tool_result is cut; current-turn result is not", () => {
  const body = anthBody(LONG, LONG);
  const out = historyTrim(body, "anthropic", { maxToolLength: 2000 });
  const hist = out.messages[2].content[0].content;
  assert.ok(hist.endsWith("\n...[truncated]"));
  assert.ok(hist.length <= 2000 + 20);
  assert.equal(out.messages[4].content, LONG, "current turn untouched");
});

test("chat: role tool string content is cut in history only", () => {
  const body = chatBody(LONG, LONG);
  const out = historyTrim(body, "chat", { maxToolLength: 1500 });
  assert.ok(out.messages[2].content.endsWith("\n...[truncated]"));
  assert.equal(out.messages[4].content, LONG);
});

test("responses: function_call_output string is cut in history only", () => {
  const body = responsesBody(LONG, LONG);
  const out = historyTrim(body, "responses", { maxToolLength: 1000 });
  assert.ok(out.input[2].output.endsWith("\n...[truncated]"));
  assert.equal(out.input[4].output, LONG);
});

test("gemini: oversized functionResponse string fields are cut, short ones kept", () => {
  const body = geminiBody(LONG, LONG);
  const histResp = body.contents[2].parts[0].functionResponse.response;
  histResp.exit_code = 0; // non-string: must survive
  const out = historyTrim(body, "gemini", { maxToolLength: 800 });
  const r = out.contents[2].parts[0].functionResponse.response;
  assert.ok(r.stdout.endsWith("\n...[truncated]") || r.stdout.includes("[truncated"));
  assert.equal(r.exit_code, 0);
  assert.equal(out.contents[4].parts[0].functionResponse.response.stdout, LONG);
});

test("gemini: failed functionResponse (non-zero exit_code) stays untouched", () => {
  const body = geminiBody(LONG, LONG);
  const histResp = body.contents[2].parts[0].functionResponse.response;
  histResp.exit_code = 1; // failure envelope: must survive byte-identical
  const out = historyTrim(body, "gemini", { maxToolLength: 800 });
  assert.equal(out, undefined, "no rewrite when the only oversized result is a failure");
});

test("anthropic: array-form tool_result cuts oversized text parts in place, never drops blocks", () => {
  const body = anthBody("x");
  body.messages[2].content[0].content = [
    { type: "text", text: "A".repeat(1500) },
    { type: "image", source: { data: "keepme" } },
    { type: "text", text: "B".repeat(1500) },
  ];
  const out = historyTrim(body, "anthropic", { maxToolLength: 1000 });
  const parts = out.messages[2].content[0].content;
  assert.equal(parts.length, 3, "block count preserved (locator safety)");
  assert.equal(parts[0].type, "text");
  assert.equal(parts[1].type, "image");
  assert.equal(parts[1].source.data, "keepme", "non-text block untouched");
  assert.equal(parts[2].type, "text");
  assert.ok(parts[0].text.length < 1500 && parts[0].text.endsWith("\n...[truncated]"));
  assert.ok(parts[2].text.length < 1500 && parts[2].text.endsWith("\n...[truncated]"));
});

test("responses: array-form function_call_output cuts text parts in place, keeps order/count", () => {
  const body = responsesBody("x");
  body.input[2].output = [
    { type: "output_text", text: "C".repeat(2000) },
    { type: "input_image", image_url: "keep" },
  ];
  const out = historyTrim(body, "responses", { maxToolLength: 500 });
  const parts = out.input[2].output;
  assert.equal(parts.length, 2);
  assert.equal(parts[1].type, "input_image");
  assert.equal(parts[1].image_url, "keep");
  assert.ok(parts[0].text.endsWith("\n...[truncated]"));
});

// ---------------------------------------------------------------------------
// 5. Exclusions: signatures, explicit cache, error outputs.
// ---------------------------------------------------------------------------

test("current turn and no-model history are never touched", () => {
  // No assistant/model item at all: the whole request is the turn being sent.
  const noModel = { messages: [{ role: "user", content: "only" }, { role: "user", content: LONG }] };
  assert.equal(historyTrim(noModel, "anthropic", { maxToolLength: 100 }), undefined);

  // A tool result AFTER the last assistant is the current turn.
  const body = anthBody("short", LONG);
  const out = historyTrim(body, "anthropic", { maxToolLength: 100 });
  assert.equal(out, undefined, "only the current turn has a long result");
});

test("signed blocks are never rewritten", () => {
  const body = anthBody("x");
  body.messages[2].content[0].content = LONG;
  body.messages[2].content[0].signature = "sig"; // signed tool_result
  assert.equal(historyTrim(body, "anthropic", { maxToolLength: 100 }), undefined);
});

test("a request with an explicit cache breakpoint is skipped whole", () => {
  const variants = [];
  const a = anthBody(LONG); a.cache_control = { type: "ephemeral" }; variants.push(a);
  const b = anthBody(LONG); b.messages[0].cache_control = { type: "ephemeral" }; variants.push(b);
  const c = anthBody(LONG); c.messages[2].content[0].cache_control = { type: "ephemeral" }; variants.push(c);
  const d = anthBody(LONG); d.messages[2].content[0].content = [{ type: "text", text: LONG, cache_control: { type: "ephemeral" } }]; variants.push(d);
  for (const body of variants) {
    assert.equal(historyTrim(body, "anthropic", { maxToolLength: 100 }), undefined);
  }
});

test("error tool results are left whole", () => {
  const a = anthBody("x");
  a.messages[2].content[0].content = LONG;
  a.messages[2].content[0].is_error = true;
  assert.equal(historyTrim(a, "anthropic", { maxToolLength: 100 }), undefined);

  const g = geminiBody("x");
  g.contents[2].parts[0].functionResponse.response = { stdout: LONG, error: "boom" };
  assert.equal(historyTrim(g, "gemini", { maxToolLength: 100 }), undefined);
});

// ---------------------------------------------------------------------------
// 6. Config contract and clamps.
// ---------------------------------------------------------------------------

test("maxToolLength clamps: out-of-range or non-number falls back to 2000", () => {
  const long = "z".repeat(5000);
  const runLen = (opt) => {
    const out = historyTrim(anthBody(long), "anthropic", opt);
    return out.messages[2].content[0].content.replace("\n...[truncated]", "").length;
  };
  assert.equal(runLen({ maxToolLength: 100 }), 2000, "below 256 -> 2000");
  assert.equal(runLen({ maxToolLength: 2000000 }), 2000, "above 1e6 -> 2000");
  assert.equal(runLen({ maxToolLength: "nope" }), 2000, "non-number -> 2000");
  assert.equal(runLen({ maxToolLength: 500 }), 500, "in range respected");
  assert.equal(runLen(true), 2000, "true -> defaults");
});

test("invalid truncationMode falls back to head", () => {
  const out = historyTrim(anthBody("a".repeat(500)), "anthropic", { maxToolLength: 300, truncationMode: "bogus" });
  assert.equal(out.messages[2].content[0].content, "a".repeat(300) + "\n...[truncated]");
});

test("a result barely over the threshold is not lengthened by the suffix", () => {
  // 101 chars, maxToolLength 100: head cut would be 100 + 14-char suffix = 114 > 101 -> leave as-is.
  const text = "a".repeat(101);
  assert.equal(historyTrim(anthBody(text), "anthropic", { maxToolLength: 100 }), undefined);
});

test("output never splits a surrogate pair and is always well-formed", () => {
  for (const text of ["😀".repeat(3000), "字".repeat(3000), ("😀a字\n").repeat(1000)]) {
    for (const opt of [{ maxToolLength: 500 }, { maxToolLength: 500, truncationMode: "head-tail" }]) {
      const out = historyTrim(anthBody(text), "anthropic", opt);
      const got = out.messages[2].content[0].content;
      assert.ok(got.isWellFormed());
      assert.ok(got.length < text.length);
    }
  }
});

// ---------------------------------------------------------------------------
// 7. Index/position preservation: field-only replacement keeps tool IDs, block
//    counts and order intact (delta locators and image slots stay valid).
// ---------------------------------------------------------------------------

test("field-only replacement preserves block count, order, tool_use_id and siblings", () => {
  const body = anthBody("short history");
  body.messages[2].content = [
    { type: "tool_result", tool_use_id: "a", content: LONG },
    { type: "text", text: "sibling after the tool result" },
  ];
  const out = historyTrim(body, "anthropic", { maxToolLength: 500 });
  assert.equal(out.messages[2].content.length, 2);
  assert.equal(out.messages[2].content[0].type, "tool_result");
  assert.equal(out.messages[2].content[0].tool_use_id, "a");
  assert.equal(out.messages[2].content[1].text, "sibling after the tool result");
  assert.equal(out.messages.length, body.messages.length);
  assert.equal(out.messages[0].content, "go", "unrelated messages unchanged");
});

// ---------------------------------------------------------------------------
// 7b. Blank-line folding (foldBlankLines): independently toggleable, history-only,
//     pure-text-only, and guarded around system / code fences / tool results / markers.
// ---------------------------------------------------------------------------

// A history with a pure-text user turn containing runs of blank lines, then a normal turn.
function foldBody(userText, extraTurns = []) {
  return {
    messages: [
      { role: "user", content: userText },
      ...extraTurns,
      { role: "assistant", content: "ok" },
      { role: "user", content: "current request" },
    ],
  };
}

test("foldBlankLines: folds a run of 3+ newlines to 2 in a pure-text history message", () => {
  const big = "para one\n\n\n\n\npara two\n\n\npara three";
  const out = historyTrim(foldBody(big), "anthropic", { foldBlankLines: true });
  assert.equal(out.messages[0].content, "para one\n\npara two\n\npara three");
});

test("foldBlankLines: exact reference semantics for newline runs", () => {
  // /\n{3,}/g -> "\n\n" exactly: 3->2, 4->2, 5->2; 1 and 2 untouched.
  const cases = [
    ["a\n\nb", "a\n\nb"],
    ["a\n\n\nb", "a\n\nb"],
    ["a\n\n\n\nb", "a\n\nb"],
    ["a\n\n\n\n\nb", "a\n\nb"],
  ];
  for (const [input, expected] of cases) {
    const out = historyTrim(foldBody(input), "anthropic", { foldBlankLines: true });
    if (input === expected) assert.equal(out, undefined, `no change for ${JSON.stringify(input)}`);
    else assert.equal(out.messages[0].content, expected, JSON.stringify(input));
  }
});

test("foldBlankLines default off: never folds unless enabled", () => {
  const big = "a\n\n\n\n\nb";
  assert.equal(historyTrim(foldBody(big), "anthropic", { maxToolLength: 2000 }), undefined);
  assert.equal(historyTrim(foldBody(big), "anthropic", { foldBlankLines: false }), undefined);
});

test("foldBlankLines: tool results are never folded (they belong to the cut step)", () => {
  const body = anthBody("x");
  body.messages[2].content[0].content = "res line\n\n\n\n\nmore";
  // maxToolLength huge: the cut step does nothing, and the fold step must not touch a tool_result.
  assert.equal(historyTrim(body, "anthropic", { maxToolLength: 1000000, foldBlankLines: true }), undefined);
});

test("foldBlankLines: system messages and system blocks are never folded", () => {
  const body = foldBody("hi\n\n\n\nthere");
  body.messages.splice(1, 0, { role: "system", content: "sys\n\n\n\n\nrules" });
  const out = historyTrim(body, "anthropic", { foldBlankLines: true });
  const sys = out.messages.find((m) => m.role === "system");
  assert.equal(sys.content, "sys\n\n\n\n\nrules", "system untouched");
  assert.equal(out.messages[0].content, "hi\n\nthere", "user text folded");
});

test("foldBlankLines: fenced code blocks are protected, text around them still folds", () => {
  const text = "before\n\n\n\ntext\n```\ncode\n\n\n\n\nmore code\n```\nafter\n\n\n\nend";
  const out = historyTrim(foldBody(text), "anthropic", { foldBlankLines: true });
  const got = out.messages[0].content;
  assert.equal(got, "before\n\ntext\n```\ncode\n\n\n\n\nmore code\n```\nafter\n\nend",
    "blank runs inside the fence kept; outside folded");
});

test("foldBlankLines: text carrying squeeze markers is skipped (rebuild safety)", () => {
  for (const marked of [
    // Current neutral-English markers.
    "a\n\n\n\nb [... message 2 text 1 lines 3-5 unchanged, 2 lines omitted]\nc",
    "a\n\n\n\nb\n[duplicate image omitted][original: message 1 content block 2, same image]",
    "a\n\n\n\nb ...[truncated 99 chars]...",
    "a\n\n\n\nb [identical to message 2 text 1, 99 chars omitted]",
    "a\n\n\n\nb [historical image omitted]",
    "a\n\n\n\nb [0.25 MB image left out here: omitted]",
    // 0.3.0 Chinese markers still recognised so old rewritten text is never folded.
    "a\n\n\n\nb […消息 2 的文本 1 第 3–5 行未变，已省略 2 行]\nc",
    "a\n\n\n\nb\n[重复图片，已省略][原件见 消息 1 内容块 2 的图片，同一张图]",
    "a\n\n\n\nb […[已截断 99 字符]…]",
  ]) {
    assert.equal(historyTrim(foldBody(marked), "anthropic", { foldBlankLines: true }), undefined,
      "marker-bearing text must not be folded");
  }
});

test("foldBlankLines: array text blocks are folded per block, structure preserved", () => {
  const body = foldBody([{ type: "text", text: "l1\n\n\n\nl2" }, { type: "text", text: "ok" }]);
  const out = historyTrim(body, "anthropic", { foldBlankLines: true });
  assert.equal(out.messages[0].content.length, 2);
  assert.equal(out.messages[0].content[0].text, "l1\n\nl2");
  assert.equal(out.messages[0].content[1].text, "ok");
});

test("foldBlankLines: responses and gemini pure-text history are folded", () => {
  const r = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "a\n\n\n\nb" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "cur" }] },
    ],
  };
  const ro = historyTrim(r, "responses", { foldBlankLines: true });
  assert.equal(ro.input[0].content[0].text, "a\n\nb");

  const g = {
    contents: [
      { role: "user", parts: [{ text: "a\n\n\n\nb" }] },
      { role: "model", parts: [{ text: "ok" }] },
      { role: "user", parts: [{ text: "cur" }] },
    ],
  };
  const go = historyTrim(g, "gemini", { foldBlankLines: true });
  assert.equal(go.contents[0].parts[0].text, "a\n\nb");
});

test("foldBlankLines: current turn is never folded", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "a\n\n\n\nb" },
    ],
  };
  assert.equal(historyTrim(body, "anthropic", { foldBlankLines: true }), undefined);
});

test("foldBlankLines is independent: truncation works with folding off, folding with cut disabled by size", () => {
  // Big tool result + big pure-text message: with foldBlankLines off only the tool result is cut;
  // with it on the text also folds. Both are gated separately.
  const bigTool = "z ".repeat(3000);
  const body = anthBody(bigTool);
  body.messages.push({ role: "user", content: "p\n\n\n\nq" }, { role: "assistant", content: "ok" });
  const cutOnly = historyTrim(clone(body), "anthropic", { maxToolLength: 500 });
  assert.ok(cutOnly.messages[2].content[0].content.endsWith("\n...[truncated]"), "cut happened");
  assert.ok(!cutOnly.messages.some((m) => m && m.content === "p\n\nq"), "fold off: text not folded");
  const both = historyTrim(clone(body), "anthropic", { maxToolLength: 500, foldBlankLines: true });
  assert.ok(both.messages.some((m) => m && m.content === "p\n\nq"), "fold on: text folded");
});

test("foldBlankLines via onRequest: 8000 suggestion + folding enabled still cuts & folds", () => {
  const bigTool = "word ".repeat(3000); // ~15k chars > 8000
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: bigTool }] },
      { role: "assistant", content: "ok" },
      { role: "user", content: "x\n\n\n\ny" }, // pure-text history -> fold
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "current" }] },
    ],
  };
  onRequest(body, {
    protocol: "anthropic",
    options: { historyTrim: { maxToolLength: 8000, truncationMode: "head", foldBlankLines: true }, cacheControl: "off" },
  });
  const cut8000 = body.messages[2].content[0].content;
  assert.match(cut8000, /\n\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/);
  assert.equal(cut8000.replace(/ \[recall: [^\]]+\]$/, "").length, 8000 + "\n...[truncated]".length);
  assert.equal(body.messages[4].content, "x\n\ny");
});

// ---------------------------------------------------------------------------
// 7c. Review-gate hardening.
// ---------------------------------------------------------------------------

test("review-gate: Anthropic thinking / redacted_thinking blocks are never rewritten", () => {
  // thinking / redacted_thinking blocks carry signatures and are never text blocks (different field),
  // so neither the fold path (needs a text block) nor the cut path (needs a tool_result/text) touches them.
  for (const kind of ["thinking", "redacted_thinking"]) {
    const body = anthBody("x");
    body.messages[2].content = [
      { type: kind, thinking: "why", data: "redacted-x", signature: "S".repeat(50) },
      { type: "text", text: "T".repeat(4000) }, // sibling plain text (not a tool_result) — not cut here
    ];
    const snap = JSON.stringify(body.messages[2]);
    // fold on and a small cut budget: still nothing to fold/cut, and the block stays byte-identical.
    const out = historyTrim(body, "anthropic", { maxToolLength: 500, foldBlankLines: true });
    assert.equal(out, undefined, `${kind}: nothing rewritten`);
    assert.equal(JSON.stringify(body.messages[2]), snap, `${kind}: block untouched`);

    // A tool_result whose content is a thinking block must not be cut either (signed()).
    const b2 = anthBody("x");
    b2.messages[2].content[0].content = [{ type: kind, thinking: "T".repeat(4000), signature: "s" }];
    const s2 = JSON.stringify(b2.messages[2]);
    assert.equal(historyTrim(b2, "anthropic", { maxToolLength: 500 }), undefined, `${kind}: tool_result not cut`);
    assert.equal(JSON.stringify(b2.messages[2]), s2);
  }
});

test("review-gate: explicit cache_control inside a Responses output array skips the whole request", () => {
  // LONG output text that WOULD be cut, but its block carries cache_control -> the whole request must
  // be skipped (the cache scan must look inside function_call_output/custom_tool_call_output `output`).
  const body = responsesBody(LONG);
  body.input[2].output = [{ type: "output_text", text: LONG, cache_control: { type: "ephemeral" } }];
  body.input[4].output = "current";
  assert.equal(historyTrim(body, "responses", { maxToolLength: 100 }), undefined);

  // Control: same array WITHOUT the marker -> it is cut.
  const cuttable = responsesBody(LONG);
  cuttable.input[2].output = [{ type: "output_text", text: LONG }];
  cuttable.input[4].output = "current";
  const out = historyTrim(cuttable, "responses", { maxToolLength: 100 });
  assert.ok(out && out.input[2].output[0].text.endsWith("\n...[truncated]"), "no marker -> cut fires");
});

test("review-gate: Gemini snake_case function_response key is preserved", () => {
  const LONG = "w ".repeat(3000);
  const snakeBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "t", args: {} } }] },
      { role: "user", parts: [{ function_response: { name: "t", response: { stdout: LONG } } }] },
      { role: "model", parts: [{ functionCall: { name: "t", args: {} } }] },
      { role: "user", parts: [{ function_response: { name: "t", response: { stdout: "cur" } } }] },
    ],
  };
  const out = historyTrim(snakeBody, "gemini", { maxToolLength: 500 });
  const part = out.contents[2].parts[0];
  assert.ok("function_response" in part, "snake_case key kept");
  assert.ok(!("functionResponse" in part), "camelCase key not introduced");
  assert.ok(part.function_response.response.stdout.endsWith("\n...[truncated]"));

  // camelCase input stays camelCase.
  const camelBody = geminiBody(LONG);
  const out2 = historyTrim(camelBody, "gemini", { maxToolLength: 500 });
  const part2 = out2.contents[2].parts[0];
  assert.ok("functionResponse" in part2 && !("function_response" in part2));
});

test("review-gate: head-tail is gated on JSON wire bytes, never grows the wire", () => {
  // 'a'.repeat(285), maxToolLength 256: the cut is 1 JS char shorter but its marker escapes to MORE
  // JSON wire bytes (285 -> 286). It must be left untouched.
  const text = "a".repeat(285);
  assert.equal(historyTrim(anthBody(text), "anthropic", { maxToolLength: 256, truncationMode: "head-tail" }), undefined);

  // Control: a clearly larger input still cuts and shrinks on the wire.
  const big = "a".repeat(3000);
  const out = historyTrim(anthBody(big), "anthropic", { maxToolLength: 256, truncationMode: "head-tail" });
  const got = out.messages[2].content[0].content;
  assert.ok(got.length < big.length);
  const wire = (s) => Buffer.byteLength(JSON.stringify(s), "utf8") - 2;
  assert.ok(wire(got) < wire(big), "wire must shrink when head-tail is accepted");
});

test("review-gate: fold-then-truncation of a pure-text message does not grow the wire", () => {
  // A history pure-text message that is both long and blank-line-rich: fold runs first, then it is not a
  // tool result so it is not cut. Ensure the result is never larger than the input on the wire.
  const text = "para".repeat(3000) + "\n\n\n\n\n" + "tail".repeat(300);
  const out = historyTrim(foldBody(text), "anthropic", { foldBlankLines: true, maxToolLength: 2000 });
  const got = out.messages[0].content;
  const wire = (s) => Buffer.byteLength(JSON.stringify(s), "utf8") - 2;
  assert.ok(wire(got) <= wire(text), "fold must not grow the wire");
});

// ---------------------------------------------------------------------------
// 8. Integration through squeeze.middleware.js onRequest.
// ---------------------------------------------------------------------------

test("onRequest: historyTrim off leaves the body byte-identical", () => {
  const body = anthBody(LONG, LONG);
  const snap = JSON.stringify(body);
  onRequest(body, { protocol: "anthropic", options: { historyTrim: false, cacheControl: "off" } });
  assert.equal(JSON.stringify(body), snap);
});

test("onRequest: historyTrim on cuts history tool text, leaves the current turn, keeps IDs", () => {
  const body = anthBody(LONG, "short current");
  onRequest(body, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 1000 }, cacheControl: "off" } });
  const hist = body.messages[2].content[0];
  assert.match(hist.content, /\n\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/);
  assert.equal(hist.tool_use_id, "a");
  assert.equal(body.messages[4].content, "short current");
});

test("onRequest: historyTrim and the current-turn dedupe coexist (history cut before indexing)", () => {
  // Same repeated text in a history tool result and the current tool result. History is cut for
  // length; the current result keeps working with delta. No crash, IDs intact, request valid JSON.
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: LONG }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: LONG }] },
    ],
  };
  const before = Buffer.byteLength(JSON.stringify(body), "utf8");
  onRequest(body, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 800 }, cacheControl: "off" } });
  const after = Buffer.byteLength(JSON.stringify(body), "utf8");
  assert.ok(after < before, "request should shrink");
  assert.equal(body.messages[2].content[0].tool_use_id, "a");
  assert.equal(body.messages[4].content[0].tool_use_id, "b");
  assert.match(body.messages[2].content[0].content, /\n\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/, "history was cut");
});

test("onRequest: common case — new user turn, old big tool result in history stays, gets cut", () => {
  // The realistic flow: the last message is a fresh plain user prompt (not a tool result). squeeze's
  // writable() would otherwise skip it entirely; historyTrim still compacts the earlier big result.
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: LONG }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "done" }] },
      { role: "assistant", content: "Here is the summary." },
      { role: "user", content: "now do something else" },
    ],
  };
  const before = Buffer.byteLength(JSON.stringify(body), "utf8");
  onRequest(body, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 800 }, cacheControl: "off" } });
  const after = Buffer.byteLength(JSON.stringify(body), "utf8");
  assert.ok(after < before, "request shrinks");
  assert.match(body.messages[2].content[0].content, /\n\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/, "old result cut");
  assert.equal(body.messages[2].content[0].tool_use_id, "a");
  assert.equal(body.messages[6].content, "now do something else", "new user turn untouched");
});

test("onRequest: does not auto-add ANY cache breakpoint after rewriting history", () => {
  // cacheControl is opt-in "auto". With it, a request carrying no existing breakpoints normally gets a
  // tool breakpoint (and a message one). When historyTrim rewrote the history, the prefix changed, so
  // BOTH the tool and message breakpoints must be skipped.
  const make = (histText) => ({
    tools: [{ name: "t", input_schema: {} }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: histText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "text", text: "current plain user text" }] },
    ],
  });

  // Rewritten history -> no breakpoints at all.
  const rewritten = make(LONG);
  onRequest(rewritten, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 800 }, cacheControl: "auto" } });
  assert.equal(rewritten.tools[0].cache_control, undefined, "no tool breakpoint on a rewritten history");
  assert.equal(rewritten.messages[rewritten.messages.length - 1].content[0].cache_control, undefined,
    "no message breakpoint on a rewritten history");

  // Control: same shape but the history result is short (nothing rewritten) -> the tool breakpoint IS added.
  const untouched = make("short");
  onRequest(untouched, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 800 }, cacheControl: "auto" } });
  assert.deepEqual(untouched.tools[0].cache_control, { type: "ephemeral" },
    "tool breakpoint still added when history is untouched");

  // Same untouched history with the default (no cacheControl key) -> nothing is injected.
  const plain = make("short");
  onRequest(plain, { protocol: "anthropic", options: { historyTrim: { maxToolLength: 800 } } });
  assert.equal(plain.tools[0].cache_control, undefined, "default off: no automatic tool breakpoint");
  assert.equal(plain.messages[plain.messages.length - 1].content[0].cache_control, undefined,
    "default off: no automatic message breakpoint");
});

// ---------------------------------------------------------------------------
// 9. Trial-default defect fixes (historyTrim default-on hardening).
// ---------------------------------------------------------------------------

test("trial fix: legacy chat role function results are trimmed like role tool", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, function_call: { name: "t", arguments: "{}" } },
      { role: "function", name: "t", content: "x".repeat(5000) },
      { role: "assistant", content: "done" },
      { role: "user", content: "next" },
    ],
  };
  const out = historyTrim(body, "chat", { maxToolLength: 500 });
  assert.ok(out.messages[2].content.endsWith("\n...[truncated]"), "history function result cut");
  assert.equal(out.messages[2].name, "t", "function name preserved");
  // Control: a function result in the current turn is untouched.
  const cur = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, function_call: { name: "t", arguments: "{}" } },
      { role: "function", name: "t", content: "x".repeat(5000) },
    ],
  };
  assert.equal(historyTrim(cur, "chat", { maxToolLength: 500 }), undefined, "current turn untouched");
});

test("trial fix: legacy chat function_call pairs by name for structured mode", () => {
  const log = Array.from({ length: 100 }, (_, i) => `step ${i} ok`).join("\n")
    + "\nFAIL something broke\n"
    + Array.from({ length: 100 }, (_, i) => `step ${i} ok`).join("\n");
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, function_call: { name: "bash", arguments: "{}" } },
      { role: "function", name: "bash", content: log },
      { role: "assistant", content: "done" },
      { role: "user", content: "next" },
    ],
  };
  // "bash" is a test-log token: structured mode distils (keeps the FAIL line) instead of head-cutting.
  const out = historyTrim(body, "chat", { maxToolLength: 2000, truncationMode: "structured" });
  assert.ok(out.messages[2].content.includes("FAIL something broke"), "distilled output keeps the failure");
  assert.ok(!out.messages[2].content.endsWith("\n...[truncated]"), "structured distillation, not a head cut");
  // Control: the same log under a non-test tool name falls back to the head cut.
  const other = clone(body);
  other.messages[1].function_call.name = "Read";
  other.messages[2].name = "Read";
  const out2 = historyTrim(other, "chat", { maxToolLength: 2000, truncationMode: "structured" });
  assert.ok(out2.messages[2].content.endsWith("\n...[truncated]"), "non-test tool falls back to head");
});

test("trial fix: responses custom_tool_call_output is trimmed like function_call_output", () => {
  const body = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "custom_tool_call", call_id: "a", name: "t", input: "{}" },
      { type: "custom_tool_call_output", call_id: "a", output: "x".repeat(5000) },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ],
  };
  const out = historyTrim(body, "responses", { maxToolLength: 500 });
  assert.ok(out.input[2].output.endsWith("\n...[truncated]"), "custom_tool_call_output cut");
  // Array form: text parts cut in place, block count kept.
  const arr = clone(body);
  arr.input[2].output = [{ type: "output_text", text: "y".repeat(3000) }];
  const out2 = historyTrim(arr, "responses", { maxToolLength: 500 });
  assert.equal(out2.input[2].output.length, 1, "block count preserved");
  assert.ok(out2.input[2].output[0].text.endsWith("\n...[truncated]"));
});

test("trial fix: gemini structured mode receives the tool name (no id needed)", () => {
  const log = Array.from({ length: 100 }, (_, i) => `step ${i} ok`).join("\n")
    + "\nFAIL something broke\n"
    + Array.from({ length: 100 }, (_, i) => `step ${i} ok`).join("\n");
  const mk = (name) => ({
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name, args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name, response: { output: log } } }] },
      { role: "model", parts: [{ text: "done" }] },
      { role: "user", parts: [{ text: "next" }] },
    ],
  });
  // Id-less Gemini call + "bash" name: structured mode distils via the test-log tokens.
  const out = historyTrim(mk("bash"), "gemini", { maxToolLength: 2000, truncationMode: "structured" });
  const got = out.contents[2].parts[0].functionResponse.response.output;
  assert.ok(got.includes("FAIL something broke"), "distilled output keeps the failure");
  assert.ok(!got.endsWith("\n...[truncated]"), "structured distillation, not a head cut");
  // Control: same log under "Read" falls back to the head cut (name was dropped before the fix).
  const out2 = historyTrim(mk("Read"), "gemini", { maxToolLength: 2000, truncationMode: "structured" });
  const got2 = out2.contents[2].parts[0].functionResponse.response.output;
  assert.ok(got2.endsWith("\n...[truncated]"), "non-test tool falls back to head");
});

test("trial fix: a guard-pinned field stays verbatim, its sibling still trims", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "[history pruned: 5 chars] " + "y".repeat(5000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "z".repeat(5000) }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "next" },
    ],
  };
  // The guard is built from this same object graph, as the middleware does: the preflight pins
  // the first field (incidental lossy-marker fragment) but not the second.
  const guard = preparePrune(body, "anthropic", true, {});
  assert.ok(guard.pinnedFields.size >= 1, "preflight pins the marker-carrying field");
  const out = historyTrim(body, "anthropic", { maxToolLength: 500 }, guard);
  assert.ok(out.messages[2].content[0].content.startsWith("[history pruned: 5 chars]"), "pinned field kept whole");
  assert.equal(out.messages[2].content[0].content.length, "[history pruned: 5 chars] ".length + 5000, "pinned field byte-identical");
  assert.ok(out.messages[4].content[0].content.endsWith("\n...[truncated]"), "sibling field still trims");
  // Control: without the guard the pinned field is cut like any other.
  const control = historyTrim(clone(body), "anthropic", { maxToolLength: 500 });
  assert.ok(control.messages[2].content[0].content.endsWith("\n...[truncated]"), "no guard: field cut");
});

test("pin loosening: a history field ending in a bare omission note trims under the loose guard", () => {
  // The fixture case in miniature: a 5000-char history field whose tail is `[... 42 lines
  // omitted]` — a bare omission note naming no source. Under the loose default the preflight
  // does not pin it, so historyTrim cuts it; under strict pinMode the old 0.4.3 rule pins it
  // whole. The note itself is dropped by the head cut, which is the point: nothing parses it.
  const field = "y".repeat(5000) + "\n[... 42 lines omitted]";
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: field }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "z".repeat(5000) }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "next" },
    ],
  };
  const loose = preparePrune(body, "anthropic", true, {});
  assert.equal(loose.pinMode, "loose", "default pinMode is loose");
  assert.equal(loose.pinnedFields.size, 0, "loose: the bare-note field is not pinned");
  const out = historyTrim(body, "anthropic", { maxToolLength: 500 }, loose);
  assert.ok(out.messages[2].content[0].content.endsWith("\n...[truncated]"), "loose: field cut");
  assert.ok(!out.messages[2].content[0].content.includes("lines omitted]"), "loose: the note is gone with the cut tail");
  const strictBody = clone(body);
  const strict = preparePrune(strictBody, "anthropic", { pinMode: "strict" }, {});
  assert.equal(strict.pinnedFields.size, 1, "strict: the same field pins");
  const kept = historyTrim(strictBody, "anthropic", { maxToolLength: 500 }, strict);
  assert.equal(kept.messages[2].content[0].content, field, "strict: field kept byte-identical");
});

test("trial fix: foldBlankLines skips every marker family, not just the identical one", () => {
  for (const marked of [
    "[leading 99 chars repeated from message 2 text 1, omitted]\n\n\n\ntail text here",
    "[trailing 99 chars repeated from message 2 text 1, omitted]\n\n\n\ntail text here",
    "[history pruned: 14337 chars from tool \"bash\"; success: exit_code 0]\n\n\n\ntail",
    "[structured trim: kept 3 of 9 sections]\n\n\n\ntail",
    "[input pruned: 4000 chars of \"Write\" on \"a.js\" superseded by message 4]\n\n\n\ntail",
    "[stale snapshot: file a.js superseded]\n\n\n\ntail",
  ]) {
    assert.equal(historyTrim(foldBody(marked), "anthropic", { foldBlankLines: true }), undefined,
      "marker-bearing text must not be folded: " + marked.slice(0, 40));
  }
  // Control: the same blank runs without a marker still fold.
  const out = historyTrim(foldBody("a\n\n\n\nb"), "anthropic", { foldBlankLines: true });
  assert.equal(out.messages[0].content, "a\n\nb");
});

test("trial fix: head mode cuts a long single-token text (no silent no-op)", () => {
  const out = historyTrim(anthBody("x".repeat(5000)), "anthropic", { maxToolLength: 2000 });
  assert.equal(out.messages[2].content[0].content, "x".repeat(2000) + "\n...[truncated]");
});
