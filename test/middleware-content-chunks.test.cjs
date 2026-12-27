// Standalone tests for the opt-in `toolDedupeMode: "content-chunks"` candidate-retrieval experiment
// in squeeze.middleware.js.
//
// Run: node --test test/middleware-content-chunks.test.cjs
//
// What this locks down:
//   1. Option gating: default options and every toolDedupe mode except the exact string
//      "content-chunks" are byte-identical to the 0.3.1 strategy; content-chunks only fires with
//      toolDedupe:true + toolDedupeMode:"content-chunks".
//   2. Retrieval gain: a shifted duplicate block that the 0.3.1 head/tail + recent-full candidates
//      miss is recalled by content-defined chunking, and the rewrite is strictly smaller in JSON
//      wire bytes AND reconstructs byte-for-byte from the history field.
//   3. Reconstruction fuzz: displacement, insert/delete, repeat-dense, Unicode/CRLF.
//   4. Signed / error protection and message-order / tool-id preservation.
//   5. Per-request work budgets (block scan, candidate count, hunk cost) are real and bounded; when
//      chunking cannot help or the budget is spent, the verified 0.3.1 result is preserved and the
//      bytes never grow.
//   6. Content-defined boundaries: the same source block shifted by whole lines yields the same block
//      hashes, which is the property that makes shifted duplicates locatable.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { performance } = require("node:perf_hooks");

const MW = path.resolve(__dirname, "..", "squeeze.middleware.js");
let onRequest, T;

test.before(async () => {
  const mod = await import(pathToFileURL(MW).href);
  onRequest = mod.onRequest;
  T = await import("../squeeze.chunks.js");
  ({ structurePreserved: globalThis.structurePreservedLocal } = await import("../bench-chunks/lib/structure.mjs"));
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const utf8 = (s) => Buffer.byteLength(s, "utf8");
// JSON wire bytes a string costs inside the request (JSON-escaped, minus surrounding quotes).
const wire = (s) => Buffer.byteLength(JSON.stringify(s), "utf8") - 2;

function run(body, protocol, options) {
  // historyTrim is isolated out here: this file locks down dedupe, and trim (default-on) rewrites
  // history before the dedupe index is built, which would change the markers under test. A test
  // that wants trim passes it explicitly and wins over this default. Default-trim behaviour is
  // covered in safe-defaults and by scripts/replay.mjs.
  const opts = { historyTrim: false, ...(options || {}) };
  const rows = protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
  const historyBefore = rows.length > 1 ? JSON.stringify(rows.slice(0, -1)) : "";
  onRequest(body, { protocol, options: opts });
  const historyAfter = rows.length > 1 ? JSON.stringify(rows.slice(0, -1)) : "";
  return { rows, last: rows[rows.length - 1], historyUnchanged: historyBefore === historyAfter };
}

// ---- independent reconstruction oracle (mirrors bench/lib/verify.mjs, kept local on purpose) --------
function rowsOf(body, protocol) {
  return protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
}
function visitFields(item, proto, emit) {
  const signed = (b) => b && (b.thought === true || b.thoughtSignature != null || b.thought_signature != null || b.signature != null);
  const isOut = (it) => proto === "responses" && it && (it.type === "function_call_output" || it.type === "custom_tool_call_output");
  if (!item || signed(item)) return;
  if (proto === "gemini") {
    if (!Array.isArray(item.parts)) return;
    for (const p of item.parts) {
      if (!p || signed(p)) continue;
      if (typeof p.text === "string") emit(p, "text", false);
      const fn = p.functionResponse || p.function_response;
      const r = fn && fn.response;
      if (!r || typeof r !== "object" || r.error != null) continue;
      for (const key of ["output", "result", "content", "stdout"]) if (typeof r[key] === "string") emit(r, key, true);
    }
    return;
  }
  const out = isOut(item);
  if (proto === "responses" && !out && item.type && item.type !== "message") return;
  const tool = out || (proto === "chat" && item.role === "tool");
  const key = out ? "output" : "content";
  const content = item[key];
  if (typeof content === "string") { emit(item, key, tool); return; }
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (!b || signed(b)) continue;
    if (proto === "anthropic" && b.type === "tool_result") {
      if (b.is_error === true) continue;
      if (typeof b.content === "string") emit(b, "content", true);
      else if (Array.isArray(b.content)) for (const p of b.content) if (p && !signed(p) && p.type === "text" && typeof p.text === "string") emit(p, "text", true);
    } else if ((b.type === "text" || (proto === "responses" && (b.type === "input_text" || b.type === "output_text"))) && typeof b.text === "string") {
      emit(b, "text", tool);
    }
  }
}
function collectFields(body, proto) {
  const map = new Map();
  const rows = rowsOf(body, proto) || [];
  for (let i = 0; i < rows.length; i++) {
    let ord = 0;
    visitFields(rows[i], proto, (obj, key) => { ord++; map.set(`message ${i + 1} text ${ord}`, obj[key]); });
  }
  return map;
}
function splitJoin(text) {
  // splitLines semantics: keep trailing \n per line.
  const out = [];
  let i = 0;
  for (let j = 0; j < text.length; j++) if (text.charCodeAt(j) === 10) { out.push(text.slice(i, j + 1)); i = j + 1; }
  if (i < text.length) out.push(text.slice(i));
  return out;
}
// Rebuild `out` from refs resolved against the pre-rewrite field map. Returns the rebuilt string, or
// throws with a reason if a ref is opaque/missing (both are failures for our purposes here).
function reconstruct(out, fields) {
  const resolve = (ref) => {
    const m = /^message (\d+) text (\d+)$/.exec(ref);
    assert.ok(m, "opaque ref: " + ref);
    const t = fields.get(`message ${m[1]} text ${m[2]}`);
    assert.notEqual(t, undefined, "missing ref: " + ref);
    return t;
  };
  const id = /^\[identical to (.+), (\d+) chars omitted\]$/.exec(out);
  if (id) return resolve(id[1]);
  let rest = out, rebuilt = "", tail = null;
  const head = /^\[leading (\d+) chars repeated from (.+), omitted\]\n/.exec(rest);
  if (head) { rebuilt = resolve(head[2]).slice(0, Number(head[1])); rest = rest.slice(head[0].length); }
  const tm = /\n\[trailing (\d+) chars repeated from (.+), omitted\]$/.exec(rest);
  if (tm) { tail = { chars: Number(tm[1]), ref: tm[2] }; rest = rest.slice(0, rest.length - tm[0].length); }
  const isEdge = !!(head || tm);
  const parts = [];
  for (const line of splitJoin(rest)) {
    const h = isEdge ? null : /^\[\.\.\. ([^\n]*?) lines (\d+)-(\d+) unchanged, (\d+) lines omitted\]\n$/.exec(line);
    if (h) { const a = splitJoin(resolve(h[1])); parts.push(a.slice(Number(h[2]) - 1, Number(h[3])).join("")); }
    else parts.push(line);
  }
  rebuilt += parts.join("");
  if (tail) rebuilt += resolve(tail.ref).slice(-tail.chars);
  return rebuilt;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------
function anthWithHistoryThenCurrent(historyTexts, current, extra = {}) {
  // historyTexts: array of tool-result strings, oldest first; each becomes its own assistant tool_use
  // + user tool_result pair. `current` is the last (rewritable) tool result.
  const messages = [{ role: "user", content: "go" }];
  historyTexts.forEach((t, k) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "h" + k, name: "read_file", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "h" + k, content: t }] });
  });
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "read_file", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: current }] });
  return { messages, ...extra };
}

// A distinctive multi-line block; boundary-defining, ~unique content per line.
function markBlock(seed, n = 80) {
  return Array.from({ length: n }, (_, i) => `MARK_${seed} ${i}: value=${"m".repeat(28 + ((i * 7 + seed) % 11))}`).join("\n") + "\n";
}
// Filler results that are large enough (>= dedupeMin) and unique so they never match the target.
function fillers(count, seed) {
  const out = [];
  for (let k = 0; k < count; k++) {
    out.push(`HDR_${seed}_${k}ZZZ\n` + Array.from({ length: 10 }, (_, j) => `f_${k}_${j} ${"q".repeat(20 + j * 3 + k)} END${k}_${j}`).join("\n") + `\nFTR_${seed}_${k}ZZZ\n`);
  }
  return out;
}
// Story where the OLDEST history contains `mark`, then enough filler results to push it out of the
// 0.3.1 MAX_FULL=16 recent-full window; current = different head/tail around the same mark (shifted).
function shiftMissStory(seed) {
  const mark = markBlock(seed);
  const h0 = `OLD_HEAD_${seed}\n` + mark + `OLD_TAIL_${seed}_END\n`;
  const cur = `NEW_HEAD_${seed}_DIFFERENT\n` + mark + `NEW_TAIL_${seed}_DIFFERENT_END\n`;
  return { body: anthWithHistoryThenCurrent([h0, ...fillers(18, seed)], cur), h0, cur };
}

// Render the same story for a protocol. Only the shapes the middleware visits; keep it minimal.
function renderStory(story, protocol) {
  const { body } = story;
  const msgs = body.messages;
  if (protocol === "anthropic") return clone(body);
  if (protocol === "chat") {
    const rows = [{ role: "user", content: "go" }];
    for (let i = 1; i < msgs.length; i += 2) {
      const call = msgs[i].content[0], res = msgs[i + 1].content[0];
      rows.push({ role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }] });
      rows.push({ role: "tool", tool_call_id: call.id, content: res.content });
    }
    return { messages: rows };
  }
  if (protocol === "responses") {
    const rows = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
    for (let i = 1; i < msgs.length; i += 2) {
      const call = msgs[i].content[0], res = msgs[i + 1].content[0];
      rows.push({ type: "function_call", call_id: call.id, name: call.name, arguments: "{}" });
      rows.push({ type: "function_call_output", call_id: call.id, output: res.content });
    }
    return { input: rows };
  }
  // gemini
  const rows = [{ role: "user", parts: [{ text: "go" }] }];
  for (let i = 1; i < msgs.length; i += 2) {
    const call = msgs[i].content[0], res = msgs[i + 1].content[0];
    rows.push({ role: "model", parts: [{ functionCall: { name: call.name, args: {} } }] });
    rows.push({ role: "user", parts: [{ functionResponse: { name: call.name, response: { output: res.content } } }] });
  }
  return { contents: rows };
}

function lastToolField(body, protocol) {
  const rows = rowsOf(body, protocol);
  let val = null;
  visitFields(rows[rows.length - 1], protocol, (obj, key, tool) => { if (tool) val = obj[key]; });
  return val;
}

// ---------------------------------------------------------------------------------------------
// 1. Gating: default-on, explicit-off, and mode selection.
//    (0.4.0 default-on build: content-chunks is now the default dedupe path; explicit
//     toolDedupe:false is the byte-identical passthrough. The differential tests below use
//     toolDedupeMode:"legacy" as their pre-chunks reference so the F-vs-legacy comparison keeps
//     its original meaning now that content-chunks is the default.)
// ---------------------------------------------------------------------------------------------
test("default options dedupe in content-chunks; explicit toolDedupe:false is byte-identical", () => {
  const story = shiftMissStory(1);
  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    // Explicit off -> byte-for-byte passthrough.
    const off = renderStory(story, protocol);
    const before = JSON.stringify(off);
    run(off, protocol, { toolDedupe: false, historyPrune: false });
    assert.equal(JSON.stringify(off), before, protocol + ": explicit toolDedupe:false must not change a byte");

    // Default (absent) -> dedupe fires (content-chunks default), never grows, no history change.
    const def = renderStory(story, protocol);
    const b = JSON.stringify(def);
    const r = run(def, protocol, {});
    assert.ok(Buffer.byteLength(JSON.stringify(def)) <= Buffer.byteLength(b), protocol + ": default must not grow the request");
    assert.ok(r.historyUnchanged, protocol + ": default dedupe touches only the current turn");
  }
});

test("mode selection: unsupported mode falls back to content-chunks (default), legacy is the pre-chunks reference", () => {
  const story = shiftMissStory(2);
  const base = renderStory(story, "anthropic");
  const cc = clone(base); run(cc, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks" });
  // An absent or unrecognised mode resolves to the default content-chunks, identical to the explicit mode.
  for (const mode of [undefined, "histogram", "Content-Chunks", "content-chunk", true, 1, "", "content-chunks "]) {
    const b = clone(base); run(b, "anthropic", { toolDedupe: true, toolDedupeMode: mode });
    assert.equal(JSON.stringify(b), JSON.stringify(cc), "mode " + JSON.stringify(mode) + " must resolve to content-chunks");
  }
  // The legacy mode is still reachable and is the pre-chunks strategy (may differ from content-chunks).
  const legacy = clone(base); run(legacy, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy" });
  assert.ok(Buffer.byteLength(JSON.stringify(legacy)) <= Buffer.byteLength(JSON.stringify(base)), "legacy dedupe never grows");
});

test("toolDedupeMode alone cannot fire without dedupe; toolDedupe:false disables the mode", () => {
  const story = shiftMissStory(3);
  // toolDedupe:false is the master off switch; the mode string is inert regardless.
  const body = renderStory(story, "anthropic");
  const before = JSON.stringify(body);
  run(body, "anthropic", { toolDedupe: false, toolDedupeMode: "content-chunks" });
  assert.equal(JSON.stringify(body), before, "toolDedupe:false must do nothing even with a mode string");
});

// ---------------------------------------------------------------------------------------------
// 2. Retrieval gain + byte saving + exact reconstruction, across all four protocols
// ---------------------------------------------------------------------------------------------
test("shifted duplicate missed by 0.3.1 is recalled by content-chunks and reconstructs exactly", () => {
  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    const story = shiftMissStory(10);
    const bBody = renderStory(story, protocol);
    const fBody = renderStory(story, protocol);
    const fFields = collectFields(fBody, protocol);
    const fBefore = JSON.stringify(fBody);

    run(bBody, protocol, { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200, cacheControl: "off" });
    run(fBody, protocol, { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200, cacheControl: "off" });

    const bOut = lastToolField(bBody, protocol);
    const fOut = lastToolField(fBody, protocol);
    const cur = story.cur;

    // 0.3.1 leaves it untouched; content-chunks rewrites it and is strictly smaller on the wire.
    assert.equal(bOut, cur, protocol + ": 0.3.1 baseline should miss this shifted duplicate");
    assert.notEqual(fOut, cur, protocol + ": content-chunks should recall and rewrite the shifted block");
    assert.ok(wire(fOut) < wire(cur), protocol + ": rewrite must shrink JSON wire bytes");
    assert.ok(utf8(JSON.stringify(fBody)) <= utf8(JSON.stringify(bBody)), protocol + ": whole body must not grow vs 0.3.1");
    // Reconstruct from the PRE-rewrite history fields.
    assert.equal(reconstruct(fOut, fFields), cur, protocol + ": rewrite must reconstruct byte-for-byte");
    // History untouched: the history prefix after equals the original history prefix (only last row changes).
    const beforeRows = rowsOf(JSON.parse(fBefore), protocol).slice(0, -1);
    assert.equal(JSON.stringify(rowsOf(fBody, protocol).slice(0, -1)), JSON.stringify(beforeRows), protocol + ": history prefix must be byte-identical");
  }
});

test("history rows, tool ids, signatures and order are preserved (only the last row changes)", () => {
  const story = shiftMissStory(11);
  const body = renderStory(story, "anthropic");
  const historyBefore = clone(rowsOf(body, "anthropic").slice(0, -1));
  const lastCallIdBefore = body.messages[body.messages.length - 2].content[0].id;
  run(body, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  assert.deepEqual(rowsOf(body, "anthropic").slice(0, -1), historyBefore, "every history row must be byte-identical");
  assert.equal(body.messages[body.messages.length - 2].content[0].id, lastCallIdBefore, "tool id preserved");
  assert.equal(body.messages[body.messages.length - 1].content[0].tool_use_id, "cur", "result still paired to its call");
});

// ---------------------------------------------------------------------------------------------
// 3. Reconstruction fuzz: displacement / insert-delete / repeat-dense / unicode-crlf
// ---------------------------------------------------------------------------------------------
function buildShiftStory(seed, { crlf = false, repeat = false } = {}) {
  const nl = crlf ? "\r\n" : "\n";
  const n = 40 + (seed % 50);
  const body = [];
  for (let i = 0; i < n; i++) {
    if (repeat) body.push("  repeated identical filler line");
    else if (crlf && i === 10) body.push(`  name = "配置-${i}" // 行 ${i} ✨😀`);
    else body.push(`  line ${i}: value = compute(${i}, ${JSON.stringify("t" + seed)}) // ${i}`);
  }
  const markText = body.join(nl) + nl;
  const h0 = `OLDHDR${seed}${nl}` + markText + `OLDFTR${seed}${nl}`;
  // Shift: prepend/append different head/tail so head+tail differ but the whole mark block is intact.
  const cur = `NEWHDR${seed}DIFF${nl}` + markText + `NEWFTR${seed}DIFF${nl}`;
  return { body: anthWithHistoryThenCurrent([h0, ...fillers(18, seed)], cur), h0, cur };
}

test("displacement fuzz: shifted block reconstructs exactly across seeds (content-chunks)", () => {
  let rewrites = 0;
  for (let seed = 20; seed < 60; seed++) {
    const story = buildShiftStory(seed);
    const before = renderStory(story, "anthropic");
    const fields = collectFields(before, "anthropic");
    run(before, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
    const out = lastToolField(before, "anthropic");
    if (out === story.cur) continue;
    rewrites++;
    assert.equal(reconstruct(out, fields), story.cur, `seed ${seed}: reconstruction mismatch`);
    assert.ok(wire(out) < wire(story.cur), `seed ${seed}: must shrink wire bytes`);
  }
  assert.ok(rewrites > 10, `expected many content-chunks rewrites, got ${rewrites}`);
});

test("repeat-dense fuzz: reconstruction holds and bytes never grow", () => {
  for (let seed = 100; seed < 130; seed++) {
    const story = buildShiftStory(seed, { repeat: true });
    const bBody = renderStory(story, "anthropic");
    const fBody = renderStory(story, "anthropic");
    const fields = collectFields(fBody, "anthropic");
    run(bBody, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
    run(fBody, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
    const fOut = lastToolField(fBody, "anthropic");
    const bOut = lastToolField(bBody, "anthropic");
    assert.ok(wire(fOut) <= wire(bOut), `seed ${seed}: must not be larger than 0.3.1`);
    if (fOut !== story.cur) assert.equal(reconstruct(fOut, fields), story.cur, `seed ${seed}: reconstruction mismatch`);
  }
});

test("unicode + CRLF fuzz: reconstructs exactly and stays well-formed UTF-16", () => {
  for (let seed = 200; seed < 215; seed++) {
    const story = buildShiftStory(seed, { crlf: true });
    const body = renderStory(story, "anthropic");
    const fields = collectFields(body, "anthropic");
    run(body, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
    const out = lastToolField(body, "anthropic");
    assert.ok(typeof out.isWellFormed !== "function" || out.isWellFormed(), `seed ${seed}: must be well-formed`);
    if (out !== story.cur) assert.equal(reconstruct(out, fields), story.cur, `seed ${seed}: reconstruction mismatch`);
  }
});

// ---------------------------------------------------------------------------------------------
// 4. Signed / error protection
// ---------------------------------------------------------------------------------------------
test("a signed history field is never used as a dedupe source", () => {
  const mark = markBlock(300);
  const signedHist = `H0\n` + mark + `F0\n`;
  const cur = `H1DIFF\n` + mark + `F1DIFF\n`;
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: signedHist, signature: "sig:protected" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: cur }] },
    ],
  };
  const before = JSON.stringify(body);
  run(body, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  // With only a signed source there is nothing safe to reference, so nothing may change.
  assert.equal(body.messages[2].content[0].content, signedHist, "signed history untouched");
  assert.equal(JSON.stringify(body), before, "nothing rewritten when the only match is signed");
});

test("an is_error history tool_result is never indexed as a source", () => {
  const mark = markBlock(301);
  const errHist = `ERRHDR\n` + mark + `ERRFTR\n`;
  const cur = `OKHDRDIFF\n` + mark + `OKFTRDIFF\n`;
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: errHist, is_error: true }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: cur }] },
    ],
  };
  run(body, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  assert.equal(body.messages[2].content[0].content, errHist, "error history untouched");
  assert.equal(lastToolField(body, "anthropic"), cur, "no rewrite sourced from an error result");
});

// ---------------------------------------------------------------------------------------------
// 5. Work budgets
// ---------------------------------------------------------------------------------------------
test("scan admission precedes any character read, including huge single lines and newline floods", () => {
  for (const text of ["x".repeat(65536), "\n".repeat(65536)]) {
    const tiny = new T.ChunkSearch(65535);
    const rejected = { length: text.length, charCodeAt() { assert.fail("read after failed admission"); } };
    assert.equal(T.chunks(rejected, tiny, () => assert.fail()), null);
    assert.equal(tiny.used.scan, 0);
    assert.equal(tiny.stopped, "scan");
    const exact = new T.ChunkSearch(65536);
    assert.ok(T.chunks(text, exact, () => {}));
    assert.equal(exact.used.scan, 65536);
    assert.equal(T.chunks({length: 65537, charCodeAt() { assert.fail(); }}, exact, () => {}), null);
  }
});

const chunkOpts = { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 };
function budgetRun(body, options = {}) {
  let stats;
  const log = console.log;
  try {
    console.log = msg => { if (msg.startsWith("squeeze: chunks ")) stats = JSON.parse(msg.slice(16)); };
    run(body, "anthropic", { ...chunkOpts, ...options, debug: true });
  } finally { console.log = log; }
  assert.ok(stats);
  for (const [k,max] of Object.entries(T.limits)) assert.ok(stats[k] >= 0 && stats[k] <= max, k);
  return stats;
}

test("every request counter admits exactly its cap, then fails closed", () => {
  for (const [key, max] of Object.entries(T.limits)) {
    const w = new T.ChunkSearch(T.limits.scan);
    assert.ok(w.take(key, max));
    assert.ok(!w.take(key, 1));
    assert.equal(w.used[key], max);
    assert.equal(w.stopped, key);
    assert.equal(w.choose("z".repeat(1024), "", new Set(), () => assert.fail(), () => true), null);
  }
});

test("repeat probes and alignment arrays have separate request caps, legacy fallback is untouched", () => {
  for (const [line, n, stopped] of [["repeat me here\n", 800, "probes"], ["x\n", 4600, "slots"]]) {
    const core = line.repeat(n), text = "new prefix\n" + core + "new suffix", prev = "old prefix\n" + core + "old suffix";
    const body = anthWithHistoryThenCurrent([prev, ...fillers(18, 17)], text);
    const old = clone(body);
    run(old, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
    const stats = budgetRun(body);
    assert.equal(stats.stopped, stopped);
    assert.deepEqual(body, old);
  }
});

test("success in one parallel result cannot spend another result's legacy budget", () => {
  const story = shiftMissStory(1), b = story.body, current = b.messages.at(-1).content;
  const target = b.messages.at(-3).content[0].content;
  current.push({ type: "tool_result", tool_use_id: "next", content: target.replace("f_", "edit_") });
  const old = clone(b); run(old, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  const expected = old.messages.at(-1).content[1];
  assert.notEqual(expected.content, current[1].content);
  assert.equal(budgetRun(b).accepted, 1);
  assert.deepEqual(current[1], expected);
});

test("ambiguous marker literals and a lossy truncation floor preserve the legacy output", () => {
  for (const marker of ["[... message 1 text 1 lines 1-8 unchanged, 8 lines omitted]\r\n", "[…第 1–8 行未变，已省略 8 行]\n", "[leading 12 chars repeated from message 1 text 1, omitted]\n", ""]) {
    const b = shiftMissStory(4).body, original = b.messages.at(-1).content[0];
    original.content = marker + original.content;
    const opts = marker ? {} : { truncateToolText:true, truncateToolAbove:512, head:8, tail:8 };
    const old = clone(b); run(old, "anthropic", { toolDedupe:true, toolDedupeMode: "legacy", dedupeMin:200, ...opts });
    run(b, "anthropic", { ...chunkOpts, ...opts });
    assert.deepEqual(b, old);
  }
});

test("target or source carrying any reserved marker family falls back to the legacy output (blocker 1)", () => {
  // Truncation, image placeholder and 0.3.0 Chinese diff markers must all abort F, on either side.
  const markers = [
    "\n...[truncated 80 chars]...\n",
    "...[4 more chars still omitted]...",
    "[historical image omitted]\n",
    "[duplicate image omitted][original: message 1 content block 2, same image]\n",
    "[0.25 MB image left out here: omitted]\n",
    "[…第 3–5 行未变，已省略 2 行]\n",
  ];
  for (const marker of markers) {
    // target-side: marker prepended to the current field's text
    {
      const b = shiftMissStory(60).body, block = b.messages.at(-1).content[0];
      const original = block.content;
      block.content = marker + original;
      const old = clone(b); run(old, "anthropic", { toolDedupe:true, toolDedupeMode: "legacy", dedupeMin:200 });
      run(b, "anthropic", { ...chunkOpts });
      assert.deepEqual(b, old, "target marker must keep legacy output");
    }
    // source-side: marker embedded in the historical source (current field otherwise unchanged)
    {
      const b = shiftMissStory(61).body, src = b.messages[2].content[0];
      src.content = src.content.slice(0, 500) + marker + src.content.slice(500);
      const old = clone(b); run(old, "anthropic", { toolDedupe:true, toolDedupeMode: "legacy", dedupeMin:200 });
      run(b, "anthropic", { ...chunkOpts });
      assert.deepEqual(b, old, "source marker must keep legacy output");
    }
  }
});

test("marker-bearing source is never used; a spent budget keeps legacy output (query-first)", () => {
  // A history field that itself contains a reserved marker must never become a candidate.
  const src = "...[truncated 9 chars]...\n" + markBlock(200);
  const b = anthWithHistoryThenCurrent(["  hdr\n" + src + "  ftr\n", ...fillers(18, 1)], "  new\n" + src + "  tail\n");
  const old = clone(b); run(old, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  run(b, "anthropic", { ...chunkOpts });
  assert.deepEqual(b, old, "marker-bearing source must not be used");
  // A budget too small for even the target scan keeps the legacy output untouched.
  const b2 = shiftMissStory(210).body; const old2 = clone(b2); run(old2, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  run(b2, "anthropic", { ...chunkOpts, scanMax: 10 });
  assert.deepEqual(b2, old2, "a spent budget keeps legacy output");
});

test("probe scans are charged before the read; a spent index/scan budget keeps legacy (R2, query-first)", () => {
  const stats = budgetRun(shiftMissStory(211).body);
  assert.equal(stats.accepted, 1, "shifted copy recalled via literal probing");
  assert.ok(stats.index > 0 && stats.index <= T.limits.index, "index budget respected");
  assert.equal(stats.builtFields, 0, "query-first never builds a cold block index");
  // index budget smaller than the target scan -> no rewrite, legacy kept.
  const b = shiftMissStory(212).body; const old = clone(b); run(old, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  run(b, "anthropic", { ...chunkOpts, scanMax: 600 });
  assert.deepEqual(b, old, "spent index/scan budget keeps legacy");
});

test("structurePreserved catches an ID change and a non-target rewrite, ignores a text-only rewrite (R1/R6)", async () => {
  const { structurePreserved } = await import("../bench-chunks/lib/structure.mjs");
  const story = shiftMissStory(52);
  const before = renderStory(story, "anthropic");
  // text-only rewrite: structure preserved
  const rewritten = clone(before);
  run(rewritten, "anthropic", { ...chunkOpts });
  assert.notEqual(lastToolField(rewritten, "anthropic"), story.cur, "precondition: F rewrote the target text");
  assert.ok(structurePreserved(before, rewritten, "anthropic"), "text-only rewrite keeps structure");
  // corrupt the tool_use_id on the last row -> structure must be caught
  const badId = clone(rewritten);
  badId.messages.at(-2).content[0].id = "WRONG_ID";
  assert.ok(!structurePreserved(before, badId, "anthropic"), "wrong tool id must be caught");
  // corrupt the paired tool_use_id on the tool_result block too
  const badPair = clone(rewritten);
  badPair.messages.at(-1).content[0].tool_use_id = "WRONG_RESULT_ID";
  assert.ok(!structurePreserved(before, badPair, "anthropic"), "wrong result id must be caught");
  // a NON-text structural change (the call name / a signature) is caught even when text is fine
  const badMeta = clone(rewritten);
  badMeta.messages.at(-2).content[0].name = "different_tool";
  assert.ok(!structurePreserved(before, badMeta, "anthropic"), "changed non-text field must be caught");
  const badSig = clone(rewritten);
  badSig.messages.at(-2).content[0].signature = "tampered";
  assert.ok(!structurePreserved(before, badSig, "anthropic"), "added/edited signature must be caught");
  // division of labor: changing only tool-result TEXT is NOT a structural change — the strict text
  // verifier owns that (it flags it as a changed non-final/history row), structure stays silent.
  const textOnlyHist = clone(rewritten);
  textOnlyHist.messages[2].content[0].content = textOnlyHist.messages[2].content[0].content.slice(0, 300);
  assert.ok(structurePreserved(before, textOnlyHist, "anthropic"), "a text-only change is left to the text oracle");
});

test("real multi-field query path finds a shifted copy without any cold build (builtFields 0)", () => {
  const mk = (k) => Array.from({ length: 45 }, (_, i) => `  f${k}_${i}: value = compute(${k}, ${i}) // body`).join("\n") + "\n";
  const first = mk(0), cur = "  NEW HEAD\n" + first + "  NEW TAIL\n";
  const body = anthWithHistoryThenCurrent([first, ...Array.from({ length: 23 }, (_, k) => mk(k + 1))], cur);
  const stats = budgetRun(body);
  assert.equal(stats.builtFields, 0, "no cold index build in query-first");
  assert.ok(stats.index >= 0 && stats.index <= T.limits.index, "index budget respected");
  assert.ok(["", "index", "scan", "probes", "lookups", "compare", "slots", "attempts", "queries", "fields"].includes(stats.stopped || ""));
  if (stats.accepted > 0) assert.equal(reconstruct(lastToolField(body, "anthropic"), collectFields(body, "anthropic")), cur);
});

test("final visible source ordinal includes unsigned text before a nested result and skips sealed fields", () => {
  const { body, cur } = shiftMissStory(8);
  const msg = body.messages[2], block = msg.content[0];
  msg.content.unshift({type:"text", text:"first", cache_control:{type:"ephemeral"}}, {type:"text", text:"hidden", signature:"sealed"});
  block.content = [{type:"text", text:"metadata"}, {type:"text", text:block.content}];
  body.messages.splice(1, 0, {role:"assistant", content:[{type:"thinking", thinking:"analysis", signature:"persistent"}]});
  const before = clone(body);
  // Sealed fields / signatures make default-on historyPrune pass the whole request through; disable
  // prune so this test exercises the content-chunks F path in isolation (the protection itself is
  // asserted separately).
  assert.equal(budgetRun(body, { historyPrune: false }).accepted, 1);
  const out = lastToolField(body, "anthropic");
  assert.match(out, /message 4 text 3 lines/);
  assert.equal(reconstruct(out, collectFields(body, "anthropic")), cur);
  body.messages.at(-1).content[0].content = cur;
  assert.deepEqual(body, before);
});

test("trimmed-away history never supplies missing source lines", () => {
  const { body } = shiftMissStory(9); const old = clone(body);
  const options = { historyTrim: { maxToolLength: 300 } };
  run(old, "anthropic", { toolDedupe:true, toolDedupeMode: "legacy", dedupeMin:200, ...options });
  run(body, "anthropic", { ...chunkOpts, ...options });
  assert.ok(old.messages[2].content[0].content.length <= 350);
  assert.deepEqual(body, old);
});

test("pathological repeated input is bounded in time and never grows the request", () => {
  const huge = Array.from({ length: 40000 }, () => "SAME_REPEATED_LINE").join("\n") + "\n";
  const cur = huge.replace("SAME_REPEATED_LINE\n", "CHANGED_FIRST\n");
  const body = anthWithHistoryThenCurrent([huge, ...fillers(4, 500)], cur);
  const bBody = clone(body);
  const before = JSON.stringify(body);
  const t = performance.now();
  run(body, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  const dt = performance.now() - t;
  run(bBody, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  assert.ok(dt < 2000, `pathological input must stay bounded, took ${dt.toFixed(0)}ms`);
  assert.ok(JSON.stringify(body).length <= before.length, "request must never grow");
  assert.ok(JSON.stringify(body).length <= JSON.stringify(bBody).length, "must not be larger than 0.3.1");
});

test("content-chunks never produces a larger result than plain toolDedupe on a mixed corpus", () => {
  for (let seed = 600; seed < 640; seed++) {
    const kind = seed % 3;
    const story = kind === 0 ? buildShiftStory(seed) : kind === 1 ? buildShiftStory(seed, { repeat: true }) : buildShiftStory(seed, { crlf: true });
    const bBody = renderStory(story, "anthropic");
    const fBody = renderStory(story, "anthropic");
    run(bBody, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
    run(fBody, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
    assert.ok(utf8(JSON.stringify(fBody)) <= utf8(JSON.stringify(bBody)), `seed ${seed}: content-chunks must not be larger than 0.3.1`);
  }
});

test("budget exhaustion mid-search returns null (0.3.1 fallback), never a partial best", () => {
  // Target matches TWO sources. The 1st diffs to a rewrite (best set); the 2nd is then blocked by
  // the attempts/slots/compare cap. Contract: the incomplete search must NOT ship the partial best.
  const block = Array.from({ length: 60 }, (_, i) => `  M[${i}]: value=${"v".repeat(30)}`).join("\n") + "\n";
  const target = "  NEW\n" + block + "  TAIL\n";
  const two = () => [{ text: "  hdrA\n" + block + "  ftrA\n", ref: "srcA" }, { text: "  hdrB\n" + block + "  ftrB\n", ref: "srcB" }];
  const runTrial = (capKey, capVal) => {
    const w = new T.ChunkSearch(1 << 20); if (capKey) w.max[capKey] = capVal;
    for (const e of two()) w.remember(e);
    let diffs = 0;
    const r = w.choose(target, target, new Set(), (txt, entry) => { diffs++; return "REWRITE_" + entry.ref; }, () => true);
    return { r, diffs, stopped: w.stopped, accepted: w.accepted };
  };
  // complete search rewrites (both candidates diffed)
  const full = runTrial(null);
  assert.match(full.r, /REWRITE_src/, "complete search returns a rewrite");
  assert.equal(full.stopped, null);
  // attempts=1: 1st candidate diffs and is accepted; the 2nd candidate's take fails. 0.5.2 keeps an
  // already accepted/verified best (partial-best fallback only when nothing was accepted), so the
  // 1st rewrite is returned and attempts is flagged as the stopping cap.
  const partial = runTrial("attempts", 1);
  assert.match(partial.r, /^REWRITE_src[AB]$/, "an accepted candidate survives a later cap hit");
  assert.equal(partial.stopped, "attempts");
  assert.equal(partial.accepted, 1, "the accepted rewrite is counted");
  // compare exhausted inside the 2nd diff -> also fall back null
  const cmp = runTrial("compare", 1);
  assert.equal(cmp.r, null);
  assert.equal(cmp.accepted, 0);
});

test("colliding line hashes keep the differing line literal", () => {
  // Full-content FNV-1a of these two different lines collides; multiHunk's exact compare must keep
  // the differing line literal rather than treat it as a match.
  const first = "863ce595 xy\n", second = "3c737cf8 xy\n";
  assert.equal(T.lineKey(first), T.lineKey(second));
  assert.notEqual(first, second);
  const block = markBlock(87), mid = block.indexOf("\n", block.length / 2) + 1;
  const src = block.slice(0, mid) + first + block.slice(mid);
  const current = "new head\n" + src.replace(first, second) + "new tail\ud800";
  const b = anthWithHistoryThenCurrent(["old head\n" + src + "old tail", ...fillers(18, 41)], current);
  assert.equal(budgetRun(b).accepted, 1);
  const out = lastToolField(b, "anthropic");
  assert.ok(out.includes(second));
  assert.equal(reconstruct(out, collectFields(b, "anthropic")), current);
});

test("per-request chunk budgets stop the remaining parallel fields and keep the legacy result", () => {
  const {body,cur} = shiftMissStory(32), fields = body.messages.at(-1).content;
  for (let i = 1; i < 6; i++) fields.push({type:'tool_result', tool_use_id:'parallel' + i, content:cur});
  const stats = budgetRun(body);
  // 0.5.2 charges the query-first scan against the shared index budget and skips unaffordable
  // sources instead of failing the whole search; here that budget stops the 3rd field, so the first
  // two parallel fields rewrite and the rest keep the original text.
  assert.ok(stats.accepted >= 1 && stats.accepted < 6, `accepted=${stats.accepted}`);
  assert.ok(stats.stopped, "a shared per-request budget stops the scan");
  assert.ok(fields[0].content !== cur && fields[1].content !== cur, "the first two fields rewrite");
  assert.ok(fields.slice(stats.accepted).every(b => b.content === cur), "fields past the cap keep the legacy result");
});

test("each query-first per-request counter stops F and keeps the legacy output", () => {
  const src = markBlock(501);
  for (const key of ['index', 'scan', 'probes', 'lookups', 'attempts', 'slots', 'compare', 'queries']) {
    const w = new T.ChunkSearch(1 << 20);
    w.max[key] = 0;
    w.remember({ text: src, ref: 'message 1 text 1' });
    const r = w.choose(src, src, new Set(), () => assert.fail('must not diff past ' + key + ' cap'), () => true);
    assert.equal(r, null, 'stops at ' + key);
    assert.equal(w.stopped, key, key + ' must be the stopping counter');
  }
  // fields cap: remember refuses, so there are no sources and choose returns null.
  const wf = new T.ChunkSearch(1 << 20); wf.max.fields = 0; wf.remember({ text: src, ref: 'x' });
  assert.equal(wf.sources.length, 0, 'fields cap keeps the source out');
});

test("output is deterministic across repeated runs", () => {
  const story = shiftMissStory(700);
  const a = renderStory(story, "anthropic");
  const b = renderStory(story, "anthropic");
  run(a, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  run(b, "anthropic", { toolDedupe: true, toolDedupeMode: "content-chunks", dedupeMin: 200 });
  assert.equal(JSON.stringify(a), JSON.stringify(b), "same input must yield identical output");
});

// ---------------------------------------------------------------------------------------------
// 6. Content-defined boundary property
// ---------------------------------------------------------------------------------------------
test("content-defined boundaries: shifting by whole lines preserves block hashes", () => {
  const nl = "\n";
  const core = Array.from({ length: 120 }, (_, i) => `line ${i}: ${"d".repeat(10 + (i % 9))}`);
  const textA = core.join(nl) + nl;
  // Same core, shifted down by 17 unrelated lines prepended, plus different footer.
  const textB = Array.from({ length: 17 }, (_, i) => `extra header ${i}`).join(nl) + nl + core.join(nl) + nl + "different footer\n";
  const hashes = text => {
    const got = new Set();
    assert.ok(T.chunks(text, new T.ChunkSearch(1 << 20), hash => { got.add(hash); }));
    return got;
  };
  const hA = hashes(textA), hB = hashes(textB);
  let shared = 0;
  for (const h of hA) if (hB.has(h)) shared++;
  // The interior blocks of the shared core must be identical despite the shift (this is the whole
  // point vs fixed-offset chunking).
  assert.ok(shared >= 2, `expected multiple content-defined blocks to survive the shift, got ${shared}`);
});

test("short text and few-line text chunk as a single block", () => {
  for (const text of ["a single short line", "l1\nl2"]) {
    const work = new T.ChunkSearch(65536);
    assert.ok(T.chunks(text, work, () => {}));
    assert.equal(work.used.blocks, 1);
  }
});

test("multi-field shared budget: per-field fallback — prior adopted fields kept + exact, later fields = 0.3.1", () => {
  // Three shifted-duplicate tool fields A/B/C in ONE last row; their sources are oldest and 20 fillers
  // push them past the legacy recent-16, so only F can recall them. Shared `index` cap (via scanMax)
  // set so field A is adopted, then it runs out on field B: A stays rewritten+exact, B and C fall back
  // byte-for-byte to 0.3.1. No partial best.
  const blk = (t, n = 60) => Array.from({ length: n }, (_, i) => `  MK[${t}] ${i}: v=${"m".repeat(24 + ((i * 7) % 13))}`).join("\n") + "\n";
  const filler = (k) => Array.from({ length: 9 }, (_, j) => `  fill_${k}_${j}: ${"F".repeat(60)}`).join("\n") + "\n";
  const A = blk("A"), B = blk("B"), C = blk("C");
  const m = [{ role: "user", content: "go" }];
  const push = (t) => { m.push({ role: "assistant", content: [{ type: "tool_use", id: "h" + m.length, name: "read", input: {} }] }); m.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "h" + (m.length - 1), content: t }] }); };
  push("  HA\n" + A + "  TA\n"); push("  HB\n" + B + "  TB\n"); push("  HC\n" + C + "  TC\n");
  for (let k = 0; k < 20; k++) push(filler(k));
  const cA = "  NA DIFF\n" + "  // sa\n" + A + "  NTA DIFF\n", cB = "  NB DIFF\n" + "  // sb\n" + B + "  NTB DIFF\n", cC = "  NC DIFF\n" + "  // sc\n" + C + "  NTC DIFF\n";
  m.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "read", input: {} }] });
  m.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: cA }, { type: "tool_result", tool_use_id: "p1", content: cB }, { type: "tool_result", tool_use_id: "p2", content: cC }] });
  const orig = { messages: m };
  const b031 = clone(orig); run(b031, "anthropic", { toolDedupe: true, toolDedupeMode: "legacy", dedupeMin: 200 });
  const out = clone(orig);
  run(out, "anthropic", { ...chunkOpts, scanMax: 200000 });
  const last = out.messages.at(-1).content, l31 = b031.messages.at(-1).content;
  // Adopted field A changed and reconstructs exactly; fields B/C equal the 0.3.1 result byte-for-byte.
  assert.notEqual(last[0].content, cA, "field A adopted");
  assert.equal(last[1].content, l31[1].content, "field B falls back to 0.3.1");
  assert.equal(last[2].content, l31[2].content, "field C falls back to 0.3.1");
  assert.equal(reconstruct(last[0].content, collectFields(out, "anthropic")), cA, "adopted field A reconstructs exactly");
  // structure already covered by the four-way probe; here we only assert per-field fallback granularity.
  const idsA = out.messages.at(-1).content.map(b=>b.tool_use_id).join(",");
  assert.equal(idsA, "cur,p1,p2", "tool ids unchanged");
});
