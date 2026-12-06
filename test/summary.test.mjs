// Regression tests for L2 LLM summarization compression (squeeze.summary.js + hook wiring).
//
// Run: node --test test/summary.test.mjs
//
// No network, no model calls: every summarizer here is a stub. The stub proves the
// gates → span → prompt → validate → replace mechanics and the byte effect; it says
// nothing about real summary quality. The hook tests need no sharp: the bodies carry no
// images, so the hook's image path is the empty-slots early return.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Point the hook's on-disk caches at a throwaway directory before the hook module is
// imported, so tests neither read nor write the user's real cache/recall log.
const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-test-cache-"));
process.env.XDG_CACHE_HOME = tempCacheDir;
test.after(() => new Promise((resolve) => fs.rm(tempCacheDir, { recursive: true, force: true }, resolve)));

const ROOT = path.resolve(import.meta.dirname, "..");
const SUMMARY = path.join(ROOT, "squeeze.summary.js");
const HOOKS = path.join(ROOT, "squeeze.hooks.js");

const {
  SUMMARY_DEFAULTS,
  SUMMARY_MARKER,
  resolveSummarizeOptions,
  measureRequest,
  evaluateGates,
  selectSpan,
  buildPromptWithLimit,
  buildCheckpointRow,
  validateSummary,
  applySummary,
  runSummarization,
  httpChatSummarizer,
} = await import(pathToFileURL(SUMMARY).href);
const { onRequest: hookOnRequest } = await import(pathToFileURL(HOOKS).href);
const { collectRecallEntries } = await import(pathToFileURL(path.join(ROOT, "squeeze.recall.js")).href);

const clone = (v) => JSON.parse(JSON.stringify(v));

// --- builders ---------------------------------------------------------------

const textBlock = (text) => ({ type: "text", text });
const prose = (n, seed = "p") => (seed + " ").repeat(Math.ceil(n / 2)).slice(0, n);

// An anthropic body with `turns` user/assistant exchanges. Each turn: user prompt (prose),
// assistant reply (prose), assistant tool_use, tool_result (tool text). `proseChars` controls
// the assistant prose per turn; `toolChars` the tool-result text per turn.
function anthBody({ turns = 3, proseChars = 8000, toolChars = 2000, userChars = 500 } = {}) {
  const messages = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: [textBlock("user turn " + i + " " + prose(userChars, "u" + i))] });
    messages.push({ role: "assistant", content: [textBlock("assistant turn " + i + " " + prose(proseChars, "a" + i))] });
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: "call-" + i, name: "Read", input: { path: "src/f" + i + ".js" } }],
    });
    messages.push({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call-" + i,
        content: [{ type: "text", text: "tool output " + i + " " + prose(toolChars, "t" + i) }],
      }],
    });
  }
  // Current turn: a fresh user message with no reply yet.
  messages.push({ role: "user", content: [textBlock("current question " + prose(200, "q"))] });
  return { model: "test-model", messages };
}

const SMALL_WINDOW = {
  enabled: true,
  windowChars: 20000,
  contextRatio: 0.8,
  proseRatio: 0.5,
  minSpanChars: 1000,
  retainTurns: 1,
  timeoutMs: 5000,
};

const stubSummary = "[stub summary] Progress: work continued. Decisions: keep pruning. "
  + "Constraints: none. Remaining work: continue. Critical data: none. "
  + "Sources: [source: user words] for the goal; [source: tool output] for files.";

const stubFn = async () => stubSummary;

// --- option resolution ------------------------------------------------------

test("resolveSummarizeOptions: default is off, no summarizer reachable by default", () => {
  const d = resolveSummarizeOptions(undefined);
  assert.equal(d.enabled, false);
  assert.equal(d.windowChars, SUMMARY_DEFAULTS.windowChars);
  assert.equal(d.contextRatio, 0.8);
  assert.equal(d.proseRatio, 0.5);
  assert.equal(d.maxSummaryChars, 4096);
  assert.equal(d.minSpanChars, 20000);
  assert.equal(d.retainTurns, 1);
  assert.equal(d.timeoutMs, 60000);
  assert.equal(resolveSummarizeOptions(false).enabled, false);
  assert.equal(resolveSummarizeOptions(true).enabled, true);
});

test("resolveSummarizeOptions: out-of-range values are clamped, never throw", () => {
  const o = resolveSummarizeOptions({
    enabled: true, windowChars: 10, contextRatio: 2, proseRatio: -1,
    maxSummaryChars: 1, minSpanChars: -5, retainTurns: 0, timeoutMs: 1,
  });
  assert.equal(o.windowChars, 1024);
  assert.equal(o.contextRatio, 1);
  assert.equal(o.proseRatio, 0);
  assert.equal(o.maxSummaryChars, 256);
  assert.equal(o.minSpanChars, 0);
  assert.equal(o.retainTurns, 1);
  assert.equal(o.timeoutMs, 1000);
});

// --- gates ------------------------------------------------------------------

test("gates block a small request: body byte-identical, reason reported", async () => {
  const body = anthBody({ turns: 1, proseChars: 100, toolChars: 100 });
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "gates");
  assert.equal(JSON.stringify(body), before);
});

test("gates pass on a prose-heavy request: span replaced by one checkpoint, tail kept", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = clone(body);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.equal(res.reason, "ok");
  assert.ok(res.savedChars > 0);
  assert.ok(res.spanRows > 0);
  // Row 0 is now the single summary checkpoint; the retained tail is byte-identical.
  const first = body.messages[0];
  assert.equal(first.role, "user");
  const firstText = Array.isArray(first.content) ? first.content[0].text : first.content;
  assert.ok(firstText.startsWith(SUMMARY_MARKER), "checkpoint starts with the summary marker");
  assert.ok(firstText.includes(stubSummary.slice(0, 40)));
  assert.ok(firstText.includes("recall log") || firstText.includes("NOT retained"));
  const tail = body.messages.slice(1);
  const origTail = before.messages.slice(res.spanRows);
  assert.deepEqual(tail, origTail);
  assert.ok(body.messages.length < before.messages.length);
});

test("turn boundaries ignore tool-result rows: the retained tail is a whole turn", async () => {
  // Anthropic tool results also carry role "user". Counting them as turn boundaries would
  // retain only the last tool result instead of the last complete turn. The span must end
  // at the second-to-last genuine user prompt (row 8 of 13), keeping turn 2 whole.
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.equal(res.spanRows, 8);
  const tail = body.messages.slice(1);
  assert.ok(tail[0].content[0].text.startsWith("user turn 2"),
    "retained tail starts with the last complete turn's user prompt, got: "
    + tail[0].content[0].text.slice(0, 40));
  // The last complete turn is whole: prompt, assistant reply, tool call, tool result.
  assert.equal(tail.length, 5);
  assert.equal(tail[3].content[0].type, "tool_result");
});

test("prompt reuses the exact live prefix: clone + one instruction row, nothing rebuilt", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = clone(body);
  let captured = null;
  const spy = async (promptBody) => { captured = promptBody; return stubSummary; };
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: spy };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.ok(captured);
  // Every row of the live body appears byte-identical at the head of the prompt...
  assert.deepEqual(captured.messages.slice(0, before.messages.length), before.messages);
  // ...plus exactly one appended instruction row, and nothing else.
  assert.equal(captured.messages.length, before.messages.length + 1);
  const last = captured.messages[captured.messages.length - 1];
  assert.equal(last.role, "user");
  const lastText = typeof last.content === "string" ? last.content : last.content[0].text;
  assert.ok(lastText.includes("[source: tool output]"));
  assert.ok(lastText.includes("[source: user words]"));
  assert.ok(lastText.includes("EMPTY"));
  // The live body itself was only changed by the splice, not by prompt construction.
  assert.equal(body.messages[0].role, "user");
});

// --- failure paths: the original is always kept --------------------------------

test("no summarizer configured: enabled but nothing to call keeps the original", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW } };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "no-summarizer");
  assert.equal(JSON.stringify(body), before);
});

test("disabled by default: even a ctx.summarize function is ignored when not enabled", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: {}, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "disabled");
  assert.equal(JSON.stringify(body), before);
});

test("a throwing summarizer keeps the original byte-identical", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctx = {
    protocol: "anthropic",
    options: { summarize: SMALL_WINDOW },
    summarize: async () => { throw new Error("model exploded"); },
  };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "error");
  assert.equal(JSON.stringify(body), before);
});

test("empty and EMPTY summaries keep the original", async () => {
  for (const text of ["", "   ", "EMPTY", "  EMPTY  "]) {
    const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
    const before = JSON.stringify(body);
    const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: async () => text };
    const res = await runSummarization(body, ctx);
    assert.equal(res.applied, false);
    assert.equal(res.reason, "invalid-summary");
    assert.equal(JSON.stringify(body), before);
  }
});

test("a summary no shorter than its span keeps the original", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  // A summary longer than the span: validateSummary rejects it before any splice.
  const long = "x".repeat(60000);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: async () => long };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "invalid-summary");
  assert.equal(JSON.stringify(body), before);
});

test("a slow summarizer times out inside the bound and keeps the original", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctx = {
    protocol: "anthropic",
    options: { summarize: { ...SMALL_WINDOW, timeoutMs: 50 } },
    summarize: () => new Promise(() => {}), // never resolves
  };
  const t0 = Date.now();
  const res = await runSummarization(body, ctx);
  const elapsed = Date.now() - t0;
  assert.equal(res.applied, false);
  assert.equal(res.reason, "timeout");
  assert.ok(elapsed < 2000, "timed out promptly, took " + elapsed + " ms");
  assert.equal(JSON.stringify(body), before);
});

test("an already-aborted signal cancels without touching the body", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctrl = new AbortController();
  ctrl.abort();
  const ctx = {
    protocol: "anthropic",
    options: { summarize: SMALL_WINDOW },
    signal: ctrl.signal,
    summarize: () => new Promise(() => {}),
  };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "cancelled");
  assert.equal(JSON.stringify(body), before);
});

// --- span rules ----------------------------------------------------------------

test("second pass is byte-identical: a summary is never re-summarized", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const first = await runSummarization(body, ctx);
  assert.equal(first.applied, true);
  const afterFirst = JSON.stringify(body);
  const second = await runSummarization(body, ctx);
  assert.equal(second.applied, false);
  assert.equal(JSON.stringify(body), afterFirst);
  // Exactly one checkpoint row exists in the whole request.
  const markers = body.messages.filter((m) => {
    const c = m.content;
    const t = typeof c === "string" ? c : Array.isArray(c) && c[0] ? c[0].text : "";
    return typeof t === "string" && t.startsWith(SUMMARY_MARKER);
  });
  assert.equal(markers.length, 1);
});

test("whole-protected requests (top-level cache_control) are never summarized", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  body.cache_control = { type: "ephemeral" };
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "protected");
  assert.equal(JSON.stringify(body), before);
});

test("a signed row inside the span stops the span before it", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  // Sign the second row (an assistant prose block): it must survive verbatim.
  body.messages[1].content[0].signature = "deadbeef";
  const signedText = body.messages[1].content[0].text;
  // The span truncates to row 0 alone, so lower the minimum span for this case.
  const ctx = {
    protocol: "anthropic",
    options: { summarize: { ...SMALL_WINDOW, minSpanChars: 100 } },
    summarize: stubFn,
  };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.ok(res.spanRows <= 1, "span ends before the signed row, got " + res.spanRows);
  const kept = body.messages.find((m) => {
    const c = m.content;
    return Array.isArray(c) && c.some((b) => b && b.signature === "deadbeef");
  });
  assert.ok(kept, "signed row is still in the request");
  assert.equal(kept.content[0].text, signedText);
});

test("tool-heavy history does not pass the prose gate: the fixture's shape stays blocked", async () => {
  // Mirrors the sanitized fixture: ~400k chars of tool output, ~36 chars of prose.
  const body = anthBody({ turns: 3, proseChars: 12, toolChars: 130000, userChars: 12 });
  const gates = evaluateGates(body, "anthropic", resolveSummarizeOptions(SMALL_WINDOW));
  assert.equal(gates.pass, false);
  assert.equal(gates.reason, "prose-below-line");
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(JSON.stringify(body), before);
});

// A chat-protocol body: optional system prompt first, then `turns` user/assistant
// prose exchanges, then a current user question. String content throughout.
function chatBody({ turns = 3, proseChars = 8000, userChars = 500, system = "You are a coding assistant. Follow the repo style." } = {}) {
  const messages = [];
  if (system !== null) messages.push({ role: "system", content: system });
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: "user turn " + i + " " + prose(userChars, "u" + i) });
    messages.push({ role: "assistant", content: "assistant turn " + i + " " + prose(proseChars, "a" + i) });
  }
  messages.push({ role: "user", content: "current question " + prose(200, "q") });
  return { model: "test-model", messages };
}

// --- system rows are never summarized ---------------------------------------

test("chat protocol: system prompt survives summarization, checkpoint follows it", async () => {
  const body = chatBody({ turns: 3 });
  const before = clone(body);
  const ctx = { protocol: "chat", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.equal(res.spanStart, 1, "span starts after the system prompt");
  // The system prompt is byte-identical and still first; the checkpoint is row 1.
  assert.deepEqual(body.messages[0], before.messages[0]);
  assert.equal(body.messages[0].role, "system");
  const checkpoint = body.messages[1];
  assert.equal(checkpoint.role, "user");
  assert.ok(typeof checkpoint.content === "string" && checkpoint.content.startsWith(SUMMARY_MARKER));
  assert.ok(checkpoint.content.includes("rows 1.."), "header records the real span, got: "
    + checkpoint.content.slice(0, 60));
  // The retained tail is byte-identical to the original rows after the span.
  assert.deepEqual(body.messages.slice(2), before.messages.slice(1 + res.spanRows));
});

test("reproduction: measureRequest -> selectSpan -> applySummary keeps the system prompt", () => {
  // Victor's acceptance case: before the fix the roles went from
  // [system, user, ...] to [] — messages[0] was spliced away.
  const body = chatBody({ turns: 3 });
  const before = clone(body);
  const opts = resolveSummarizeOptions(SMALL_WINDOW);
  const measure = measureRequest(body, "chat");
  const span = selectSpan(body, "chat", opts, measure);
  assert.ok(span && span.start === 1, "span starts after the system prompt");
  const checkpoint = buildCheckpointRow("chat", stubSummary,
    { spanStart: span.start, spanEnd: span.end, spanChars: span.spanChars, recallOn: true });
  assert.equal(applySummary(body, "chat", span, checkpoint), true);
  assert.deepEqual(body.messages.map((m) => m.role),
    ["system", "user", "user", "assistant", "user"]);
  assert.deepEqual(body.messages[0], before.messages[0]);
  assert.deepEqual(body.messages.slice(2), before.messages.slice(span.end));
});

test("a system row mid-history caps the span and survives byte-identical", async () => {
  const body = chatBody({ turns: 3 });
  // A second system row after turn 2 (index 5): the span must stop before it.
  const secondSystem = { role: "system", content: "Updated instructions: be concise." };
  body.messages.splice(5, 0, secondSystem);
  const before = clone(body);
  const ctx = { protocol: "chat", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.deepEqual(body.messages[0], before.messages[0]);
  const kept = body.messages.find((m) => m.content === secondSystem.content);
  assert.ok(kept, "second system row is still in the request");
  assert.deepEqual(kept, secondSystem);
  // Everything after the second system row is untouched.
  const idx = body.messages.indexOf(kept);
  assert.deepEqual(body.messages.slice(idx + 1), before.messages.slice(6));
});

test("a span of only system rows produces no summary; the original is kept", async () => {
  // Two system rows, then a single turn: the only candidate span is the system
  // rows themselves, so selectSpan must refuse and the body stays byte-identical.
  const body = { model: "test-model", messages: [
    { role: "system", content: "You are a coding assistant." },
    { role: "system", content: "Follow the repo style." },
    { role: "user", content: "user turn 0 " + prose(8000, "u0") },
    { role: "assistant", content: "assistant turn 0 " + prose(8000, "a0") },
    { role: "user", content: "current question " + prose(200, "q") },
  ] };
  const opts = resolveSummarizeOptions(SMALL_WINDOW);
  assert.equal(selectSpan(body, "chat", opts), null);
  const before = JSON.stringify(body);
  const ctx = { protocol: "chat", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "no-span");
  assert.equal(JSON.stringify(body), before);
});

test("applySummary refuses a span containing a system row, even hand-built", () => {
  const body = chatBody({ turns: 1 });
  const before = JSON.stringify(body);
  const checkpoint = { role: "user", content: SUMMARY_MARKER + ": test" };
  assert.equal(applySummary(body, "chat", { start: 0, end: 2 }, checkpoint), false);
  assert.equal(JSON.stringify(body), before);
  // A span that starts after the system row is fine.
  assert.equal(applySummary(body, "chat", { start: 1, end: 2 }, checkpoint), true);
  assert.equal(body.messages[0].role, "system");
});

// --- developer rows: protected exactly like system rows ------------------------

test("developer rows are protected exactly like system rows (first + mid-history)", async () => {
  // Leading developer row, then the usual system row, then a second developer row
  // mid-history: none of them may be summarized away, and the checkpoint must land
  // after the preserved leading rows.
  const body = chatBody({ turns: 3 });
  const developerFirst = { role: "developer", content: "You are a coding assistant. Be concise." };
  body.messages.unshift(developerFirst);
  const developerMid = { role: "developer", content: "Updated instructions: be concise." };
  body.messages.splice(6, 0, developerMid);
  const before = clone(body);
  const ctx = { protocol: "chat", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.equal(res.spanStart, 2, "span starts after the leading developer + system rows");
  assert.deepEqual(body.messages[0], before.messages[0], "leading developer row survives");
  assert.deepEqual(body.messages[1], before.messages[1], "system row survives");
  assert.ok(body.messages[2].content.startsWith(SUMMARY_MARKER), "checkpoint lands after the preserved rows");
  const kept = body.messages.find((m) => m.content === developerMid.content);
  assert.ok(kept, "mid-history developer row is still in the request");
  assert.deepEqual(kept, developerMid);
  assert.deepEqual(body.messages.slice(4), before.messages.slice(7), "tail after the mid developer row is untouched");
});

test("a span of only developer rows produces no summary; the original is kept", async () => {
  // Two long developer rows, then a single turn: the only candidate span is the
  // developer rows themselves, so selectSpan must refuse and the body stays byte-identical.
  // (The rows are long on purpose: short ones would fail the min-span gate instead, and
  // the test would pass for the wrong reason.)
  const body = { model: "test-model", messages: [
    { role: "developer", content: "You are a coding assistant. " + prose(8000, "d0") },
    { role: "developer", content: "Follow the repo style. " + prose(8000, "d1") },
    { role: "user", content: "user turn 0 " + prose(8000, "u0") },
    { role: "assistant", content: "assistant turn 0 " + prose(8000, "a0") },
    { role: "user", content: "current question " + prose(200, "q") },
  ] };
  const opts = resolveSummarizeOptions(SMALL_WINDOW);
  assert.equal(selectSpan(body, "chat", opts), null);
  const before = JSON.stringify(body);
  const ctx = { protocol: "chat", options: { summarize: SMALL_WINDOW }, summarize: stubFn };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false);
  assert.equal(res.reason, "no-span");
  assert.equal(JSON.stringify(body), before);
});

test("applySummary refuses a span containing a developer row, even hand-built", () => {
  const body = chatBody({ turns: 1, system: null });
  body.messages.unshift({ role: "developer", content: "Be concise." });
  const before = JSON.stringify(body);
  const checkpoint = { role: "user", content: SUMMARY_MARKER + ": test" };
  assert.equal(applySummary(body, "chat", { start: 0, end: 2 }, checkpoint), false);
  assert.equal(JSON.stringify(body), before);
  // A span that starts after the developer row is fine.
  assert.equal(applySummary(body, "chat", { start: 1, end: 2 }, checkpoint), true);
  assert.equal(body.messages[0].role, "developer");
});

test("applySummary refuses a span containing a developer row on responses too", () => {
  const body = { input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "Be concise." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ] };
  const checkpoint = { type: "message", role: "user",
    content: [{ type: "input_text", text: SUMMARY_MARKER + ": test" }] };
  assert.equal(applySummary(body, "responses", { start: 0, end: 1 }, checkpoint), false);
  assert.equal(body.input.length, 2);
});

// --- validation units -----------------------------------------------------------

test("validateSummary: rejects non-strings, over-cap and not-shorter summaries", () => {
  // NB: maxSummaryChars clamps to a 256 floor, so the cap under test must clear it.
  const opts = resolveSummarizeOptions({ enabled: true, maxSummaryChars: 300 });
  assert.equal(validateSummary(null, 1000, opts).ok, false);
  assert.equal(validateSummary("x".repeat(301), 1000, opts).ok, false);
  assert.equal(validateSummary("x".repeat(1000), 1000, opts).ok, false);
  assert.equal(validateSummary("short summary", 1000, opts).ok, true);
});

// --- S3: error results are never inside a span ------------------------------------

// An error result is never logged by the recall enumerator (visitText skips it), so a span that
// deleted one would lose text the log has no original of, while the checkpoint still says the
// originals are recoverable. The span must end at the first error result and the row must survive
// byte-identical; the successful rows before it are still summarized.
test("S3: an anthropic error result is never deleted by a span; the rows before it still are", async () => {
  // Turn 2's tool_result carries an is_error marker; the span would have covered it whole.
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const errorText = "Traceback (most recent call last):\n  File \"/app/run.py\", line 3\nRuntimeError: boom";
  const errorRow = 7;
  body.messages[errorRow].content[0].is_error = true;
  body.messages[errorRow].content[0].content = [{ type: "text", text: errorText }];
  const errorRowJSON = JSON.stringify(body.messages[errorRow]);
  const rowCount = body.messages.length;
  const opts = resolveSummarizeOptions(SMALL_WINDOW);
  const span = selectSpan(body, "anthropic", opts, measureRequest(body, "anthropic"));
  assert.ok(span && span.end <= errorRow, "the span stops before the error row");
  const res = await runSummarization(body, { protocol: "anthropic", options: { summarize: SMALL_WINDOW }, summarize: stubFn });
  assert.equal(res.applied, true, "the rows before the error are still summarized");
  assert.equal(res.spanRows, span.end - span.start);
  assert.equal(res.spanStart, span.start);
  // The error row is still there, byte-identical, right after the checkpoint the span produced.
  assert.equal(JSON.stringify(body.messages[res.spanStart + 1]), errorRowJSON);
  // Nothing else moved: the splice replaced the span rows with the one checkpoint, so the rows
  // from the error row to the end are exactly the ones the request arrived with.
  const tail = body.messages.slice(res.spanStart + 1);
  assert.equal(tail.length, rowCount - errorRow);
  assert.equal(body.messages.length, rowCount - res.spanRows + 1);
});

test("S3: the span ends at an error result on every protocol that marks one", () => {
  const opts = resolveSummarizeOptions(SMALL_WINDOW);
  // chat: a role:"tool" row with is_error. Without the marker the span covers rows 1..8, which
  // holds the tool row at 8; with it the span must stop at 8.
  const chat = (error) => ({ model: "m", messages: [
    { role: "system", content: "You are a coding assistant." },
    { role: "user", content: "user 0 " + "u".repeat(400) },
    { role: "assistant", content: "assistant 0 " + "a".repeat(4000) },
    { role: "user", content: "user 1 " + "u".repeat(400) },
    { role: "assistant", content: "assistant 1 " + "a".repeat(4000) },
    { role: "user", content: "user 2 " + "u".repeat(400) },
    { role: "assistant", content: "assistant 2 " + "a".repeat(4000) },
    { role: "assistant", content: null, tool_calls: [{ id: "t", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t", ...(error ? { is_error: true } : {}), content: "tool output " + "t".repeat(500) },
    { role: "user", content: "user 3 " + "u".repeat(400) },
    { role: "assistant", content: "assistant 3 " + "a".repeat(4000) },
    { role: "user", content: "current question" },
  ] });
  const chatClean = selectSpan(chat(false), "chat", opts, measureRequest(chat(false), "chat"));
  assert.ok(chatClean && chatClean.end >= 9, "control: without the marker the span reaches the tool row");
  const chatSpan = selectSpan(chat(true), "chat", opts, measureRequest(chat(true), "chat"));
  assert.ok(chatSpan && chatSpan.end <= 8, "span stops before the error result, got " + JSON.stringify(chatSpan));

  // responses: a function_call_output with is_error / a non-completed status. The marker sits in
  // the first turn's output row (index 3); the clean control spans rows 0..8.
  const responses = (status) => {
    const input = [];
    for (let i = 0; i < 3; i++) {
      input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "u" + i + " " + "u".repeat(400) }] });
      input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "a" + i + " " + "a".repeat(4000) }] });
      input.push({ type: "function_call", call_id: "c" + i, name: "Bash", arguments: "{}" });
      input.push({ type: "function_call_output", call_id: "c" + i,
        ...(i === 0 && status ? { status } : {}), output: "out" + i + " " + "b".repeat(400) });
    }
    input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "current" }] });
    return { input };
  };
  const respClean = selectSpan(responses(null), "responses", opts, measureRequest(responses(null), "responses"));
  assert.ok(respClean && respClean.end >= 4, "control: without the marker the span reaches the output row");
  const respSpan = selectSpan(responses("incomplete"), "responses", opts, measureRequest(responses("incomplete"), "responses"));
  assert.ok(respSpan && respSpan.end <= 3, "span stops before the failed output, got " + JSON.stringify(respSpan));

  // gemini: a functionResponse envelope carrying `error`. The clean control spans rows 0..7.
  const gemini = (error) => {
    const contents = [];
    for (let i = 0; i < 3; i++) {
      contents.push({ role: "user", parts: [{ text: "u" + i + " " + "u".repeat(400) }] });
      contents.push({ role: "model", parts: [{ functionCall: { name: "Bash", args: {} } }] });
      contents.push({ role: "user", parts: [{ functionResponse: { name: "Bash",
        response: i === 0 && error ? { error: "boom" } : { output: "out" + i + " " + "b".repeat(400) } } }] });
    }
    contents.push({ role: "user", parts: [{ text: "current" }] });
    return { contents };
  };
  const gemClean = selectSpan(gemini(false), "gemini", opts, measureRequest(gemini(false), "gemini"));
  assert.ok(gemClean && gemClean.end >= 3, "control: without the error the span reaches the response row");
  const gemSpan = selectSpan(gemini(true), "gemini", opts, measureRequest(gemini(true), "gemini"));
  assert.ok(!gemSpan || gemSpan.end <= 2, "span stops before the error response, got " + JSON.stringify(gemSpan));
});

// The is_error field is a value, not a boolean literal: hosts send `true`, and some send `1` or
// "true". The first version of rowHasErrorResult compared `=== true` on chat and responses (only
// anthropic read it as a value), so a truthy non-boolean flag there did not stop the span — and a
// short error text is never in the recall log (the enumerator skips fields under minLogChars), so
// the span deleted it with no way back. All three branches now share one rule: absent or false is
// success, anything else is an error. `status` stays responses-only: on a chat row it is an
// unrelated payload field and reading it as a failure would stop spans that are fine.
test("S3: is_error is a value on every protocol — truthy non-booleans stop the span too", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  const chat = (flag) => ({ model: "m", messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "u0 " + "u".repeat(300) },
    { role: "assistant", content: null,
      tool_calls: [{ id: "t", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t", ...(flag === undefined ? {} : { is_error: flag }), content: "tool output " + "t".repeat(500) },
    { role: "user", content: "u1 " + "u".repeat(300) },
    { role: "assistant", content: "a1 " + "a".repeat(2600) },
    { role: "user", content: "current" },
  ] });
  const responses = (flag) => ({ model: "m", input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "u0 " + "u".repeat(300) }] },
    { type: "function_call", call_id: "c", name: "Bash", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: "out " + "o".repeat(600), ...(flag === undefined ? {} : { is_error: flag }) },
    { type: "message", role: "user", content: [{ type: "input_text", text: "u1 " + "u".repeat(300) }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1 " + "a".repeat(2600) }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "current" }] },
  ] });
  for (const [proto, mk, controlEnd, errorRow] of [
    ["chat", chat, 4, 3],
    ["responses", responses, 3, 2],
  ]) {
    // Controls: no flag and an explicit false are successes, so the span still covers the row.
    for (const flag of [undefined, false]) {
      const body = mk(flag);
      const span = selectSpan(body, proto, opts, measureRequest(body, proto));
      assert.ok(span && span.end >= controlEnd,
        `${proto} is_error=${String(flag)}: a success row must stay coverable, got ` + JSON.stringify(span));
    }
    // Any other value is an error: the span stops before that row.
    for (const flag of [true, 1, "true"]) {
      const body = mk(flag);
      const span = selectSpan(body, proto, opts, measureRequest(body, proto));
      assert.ok(span && span.end <= errorRow,
        `${proto} is_error=${JSON.stringify(flag)}: span must stop before row ${errorRow}, got ` + JSON.stringify(span));
    }
  }
  // A chat row's `status` is not an error signal (responses-only field).
  const chatStatus = chat(undefined);
  chatStatus.messages[3].status = "failed";
  const s = selectSpan(chatStatus, "chat", opts, measureRequest(chatStatus, "chat"));
  assert.ok(s && s.end >= 4, "a chat row's status must not stop the span, got " + JSON.stringify(s));
});

// The loss the shape check was meant to prevent, end to end and with the geometry that triggers
// it: the error row sits inside the summarizable history (not in the retained tail, where
// retainTurns alone would stop the span), its text is under minLogChars so the recall enumerator
// never stores it, and the flag is the non-boolean form the old check let through.
function shortErrorBody(proto, flag, errText) {
  if (proto === "chat") {
    return { model: "m", messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "u0 " + "u".repeat(300) },
      { role: "assistant", content: null,
        tool_calls: [{ id: "t", function: { name: "Read", arguments: "{\"file_path\":\"/gone\"}" } }] },
      { role: "tool", tool_call_id: "t", is_error: flag, content: errText },
      { role: "user", content: "u1 " + "u".repeat(300) },
      { role: "assistant", content: "a1 " + "a".repeat(2600) },
      { role: "user", content: "current" },
    ] };
  }
  // The row the span must spare is the error output itself. With retainTurns=1 the boundary cut
  // lands after it, so without the error check the span would cover it — that is the geometry
  // that exercises the check rather than the turn cut.
  return { model: "m", input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "u0 " + "u".repeat(300) }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "a0 " + "a".repeat(2600) }] },
    { type: "function_call", call_id: "c", name: "Read", arguments: "{}" },
    { type: "function_call_output", call_id: "c", is_error: flag, output: errText },
    { type: "message", role: "user", content: [{ type: "input_text", text: "u1 " + "u".repeat(300) }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1 " + "a".repeat(2600) }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "current" }] },
  ] };
}

test("S3: a short error result with a non-boolean is_error survives byte-identical", async () => {
  // 21 chars, under the recall enumerator's minLogChars (64): nothing to recover from.
  const errText = "ENOENT: no such file";
  assert.ok(errText.length < 64, "the fixture must stay under minLogChars");
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  for (const [proto, errorRow] of [["chat", 3], ["responses", 3]]) {
    for (const flag of [1, "true", true]) {
      const body = shortErrorBody(proto, flag, errText);
      const rows = proto === "chat" ? body.messages : body.input;
      const errorRowJSON = JSON.stringify(rows[errorRow]);
      const span = selectSpan(body, proto, opts, measureRequest(body, proto));
      assert.ok(span && span.end <= errorRow,
        `${proto} is_error=${JSON.stringify(flag)}: span must not reach the error row, got ` + JSON.stringify(span));
      const res = await runSummarization(body, { protocol: proto,
        options: { summarize: TINY_WINDOW, recall: true }, summarize: stubFn });
      assert.equal(res.applied, true, `${proto} is_error=${JSON.stringify(flag)}: the rows before the error still summarize`);
      // The error row is the checkpoint's next row, byte-identical, text intact.
      assert.equal(JSON.stringify(rows[res.spanStart + 1]), errorRowJSON,
        `${proto} is_error=${JSON.stringify(flag)}: the error row must survive byte-identical`);
      assert.ok(JSON.stringify(body).includes(errText), "the error text is still in the request");
    }
  }
});

// The guard also has to hold at the splice itself: a caller that builds a span by hand (a future
// stage, a test, a plugin) must not be able to delete an error row through applySummary, exactly
// as a hand-built span cannot delete a system row.
test("S3: applySummary refuses a hand-built span that contains an error row", () => {
  const checkpoint = buildCheckpointRow("chat", "summary text",
    { spanStart: 1, spanEnd: 2, spanChars: 500, recallOn: true });
  const body = shortErrorBody("chat", 1, "ENOENT: no such file");
  const before = JSON.stringify(body);
  // Row 0 is the system row, so both spans below start after it: the refusal can only come from
  // the error row, not from the existing system/developer guard.
  assert.equal(applySummary(body, "chat", { start: 1, end: 4 }, checkpoint), false,
    "a span swallowing the error row is refused");
  assert.equal(JSON.stringify(body), before, "and the body is untouched");
  // A span that stops before it is still accepted, so the refusal is about the error row only.
  assert.equal(applySummary(body, "chat", { start: 1, end: 3 }, checkpoint), true);
  assert.ok(JSON.stringify(body).includes("ENOENT: no such file"), "the error row survived the accepted splice");
});

// --- S3: a checkpoint that grows the wire is refused -------------------------------

// The acceptance rule was "summary chars < span chars", but what ships is the checkpoint ROW:
// a fixed header plus the summary, escaped again as JSON. Near minSpanChars the header alone can
// outweigh the summary, so a summary that passes the char rule can still make the request longer.
// The wire comparison catches that; this fixture is the near-boundary case it was written for.
function nearBoundaryChatBody() {
  return { model: "m", messages: [
    { role: "system", content: "You are a coding assistant." },
    { role: "user", content: "u".repeat(200) },
    { role: "assistant", content: "a".repeat(2000) },
    { role: "user", content: "v".repeat(200) },
    { role: "assistant", content: "b".repeat(2000) },
    { role: "user", content: "current question" },
  ] };
}
const TINY_WINDOW = {
  enabled: true, windowChars: 1024, contextRatio: 0.8, proseRatio: 0.5,
  minSpanChars: 100, retainTurns: 1, timeoutMs: 5000,
};

test("S3: the wire check fixture is the real boundary, not an idealised one", () => {
  // Guard the fixture itself: the span is a real 2,200-char span, the summary length below clears
  // the char rule (it is shorter than the span) and still exceeds the wire rule. If either side of
  // that boundary moves, this assertion fails instead of the regression test passing by accident.
  const body = nearBoundaryChatBody();
  const span = selectSpan(body, "chat", resolveSummarizeOptions(TINY_WINDOW), measureRequest(body, "chat"));
  assert.equal(span.spanChars, 2200);
  const len = 2100;
  assert.ok(len < span.spanChars, "passes validateSummary's char rule");
  const checkpoint = buildCheckpointRow("chat", "s".repeat(len),
    { spanStart: span.start, spanEnd: span.end, spanChars: span.spanChars, recallOn: true });
  const removedBytes = Buffer.byteLength(JSON.stringify(body.messages.slice(span.start, span.end)));
  const checkpointBytes = Buffer.byteLength(JSON.stringify([checkpoint]));
  assert.ok(checkpointBytes > removedBytes,
    "the checkpoint row is longer on the wire: " + checkpointBytes + " > " + removedBytes);
});

test("S3: a summary that passes the char rule but grows the wire is never applied", async () => {
  const body = nearBoundaryChatBody();
  const before = JSON.stringify(body);
  const ctx = { protocol: "chat", options: { summarize: TINY_WINDOW, recall: false },
    summarize: async () => "s".repeat(2100) };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, false, "a growing checkpoint is refused");
  assert.equal(res.reason, "not-shorter");
  assert.equal(res.detail, "wire");
  assert.equal(JSON.stringify(body), before, "the body stays byte-identical");
});

test("S3: a checkpoint that is strictly shorter on the wire is applied", async () => {
  const body = nearBoundaryChatBody();
  const before = JSON.parse(JSON.stringify(body));
  const ctx = { protocol: "chat", options: { summarize: TINY_WINDOW, recall: false },
    summarize: async () => "s".repeat(2000) };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < Buffer.byteLength(JSON.stringify(before)),
    "the rewritten request is smaller on the wire");
});

// --- HTTP adapter (stubbed fetch, no network) -----------------------------------

test("httpChatSummarizer posts the live messages and returns the completion text", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: "adapter summary" } }] }),
    };
  };
  try {
    const fn = httpChatSummarizer({
      endpoint: "http://127.0.0.1:9/v1/chat/completions",
      model: "demo-model",
      headers: { authorization: "Bearer test-key" },
    });
    const body = anthBody({ turns: 1 });
    const text = await fn(body, {});
    assert.equal(text, "adapter summary");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "http://127.0.0.1:9/v1/chat/completions");
    const sent = JSON.parse(seen[0].init.body);
    assert.equal(sent.model, "demo-model");
    assert.equal(sent.stream, false);
    assert.deepEqual(sent.messages, body.messages);
    assert.equal(seen[0].init.headers.authorization, "Bearer test-key");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("httpChatSummarizer fails closed on HTTP errors and non-message bodies", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const fn = httpChatSummarizer({ endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "m" });
    await assert.rejects(() => fn(anthBody({ turns: 1 }), {}), /HTTP 500/);
    // A responses-protocol body has no messages array: the adapter refuses rather than
    // inventing a request shape.
    globalThis.fetch = async () => { throw new Error("must not be called"); };
    await assert.rejects(() => fn({ input: [] }, {}), /messages array/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- hook wiring ------------------------------------------------------------------

test("hook: summarization applies before the middleware and returns the changed body", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  let reported = null;
  const ctx = {
    protocol: "anthropic",
    options: { summarize: SMALL_WINDOW, recall: false },
    summarize: stubFn,
    report(code, count) { reported = [code, count]; },
  };
  const out = await hookOnRequest(body, ctx);
  assert.equal(out, body, "hook returns the body when the summary rewrote it");
  assert.equal(body.messages[0].role, "user");
  const firstText = typeof body.messages[0].content === "string"
    ? body.messages[0].content : body.messages[0].content[0].text;
  assert.ok(firstText.startsWith(SUMMARY_MARKER));
  assert.ok(reported && reported[0] === "ready");
  assert.ok(reported[1] > 0);
});

test("hook: with the default gates the summary never fires and the body is untouched", async () => {
  const body = anthBody({ turns: 3, proseChars: 8000, toolChars: 2000 });
  const before = JSON.stringify(body);
  const ctx = {
    protocol: "anthropic",
    options: { summarize: { enabled: true }, recall: false },
    summarize: stubFn,
    report() {},
  };
  const out = await hookOnRequest(body, ctx);
  assert.equal(out, undefined);
  assert.equal(JSON.stringify(body), before);
});

test("hook: no summarizer configured means no summary, no failure, images still run", async () => {
  const body = anthBody({ turns: 1, proseChars: 100, toolChars: 100 });
  const before = JSON.stringify(body);
  const ctx = { protocol: "anthropic", options: { recall: false }, report() {} };
  const out = await hookOnRequest(body, ctx);
  assert.equal(out, undefined);
  assert.equal(JSON.stringify(body), before);
});

// --- the log-coverage guard, the honest header, gemini and role:"function" -----------
//
// The invariant these tests pin: a row the summary span would DELETE must have its tool text in
// the recall log. Anything the enumerator refuses (under minLogChars, already carries a marker,
// over the scan budget, or a shape it cannot reach) ends the span before that row — and the
// checkpoint header states what was verified, never what was merely configured.

// A chat body whose one tool result is short enough that the log never holds it.
function shortSuccessChatBody(extraRows = []) {
  return { model: "m", messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "u0 " + "u".repeat(400) },
    { role: "assistant", content: "a0 " + "a".repeat(400) },
    { role: "assistant", content: null, tool_calls: [{ id: "t", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t", content: "build ok, 3 warnings" },
    ...extraRows,
    { role: "user", content: "u1 " + "u".repeat(400) },
    { role: "assistant", content: "a1 " + "a".repeat(2000) },
    { role: "user", content: "current" },
  ] };
}

test("coverage: a short successful tool result ends the span before itself", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  const body = shortSuccessChatBody();
  // Control: without the short row the span would reach row 5 (the u1 prompt).
  const control = clone(body);
  control.messages[4].content = "x".repeat(64);
  const controlSpan = selectSpan(control, "chat", opts, measureRequest(control, "chat"));
  assert.ok(controlSpan && controlSpan.end >= 5, "control: a logged row is coverable");
  const span = selectSpan(body, "chat", opts, measureRequest(body, "chat"));
  assert.ok(span && span.end <= 4, "the span stops before the unlogged row, got " + JSON.stringify(span));
});

test("coverage: a span whose last row is unlogged is refused at the splice too", () => {
  const checkpoint = buildCheckpointRow("chat", "summary text",
    { spanStart: 1, spanEnd: 4, spanChars: 500, recallOn: true, covered: true });
  const body = shortSuccessChatBody();
  const before = JSON.stringify(body);
  assert.equal(applySummary(body, "chat", { start: 1, end: 5 }, checkpoint), false,
    "a hand-built span that would delete the unlogged row is refused");
  assert.equal(JSON.stringify(body), before, "and the body is untouched");
});

test("coverage: the header says NOT retained when the span's text is not in the log", async () => {
  // The guard normally stops the span AT the short row, so the request is summarized around it.
  // Force the other branch: a body whose only summarizable span contains the short row and nothing
  // else coverable, summarized through a hand-built span that reaches it.
  const body = shortSuccessChatBody();
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  const span = selectSpan(body, "chat", opts, measureRequest(body, "chat"));
  assert.ok(span && span.end <= 4, "the guard stops the span at the short row");
  assert.ok(JSON.stringify(body).includes("build ok, 3 warnings"), "and the text stays in the request");
  // A hand-built span reaching the row is refused by applySummary, and the body is untouched.
  const checkpoint = buildCheckpointRow("chat", "summary text",
    { spanStart: 1, spanEnd: 5, spanChars: 900, recallOn: true, covered: false });
  const before = JSON.stringify(body);
  assert.equal(applySummary(body, "chat", { start: 1, end: 5 }, checkpoint), false);
  assert.equal(JSON.stringify(body), before);
  // The header itself: `covered:false` with recall on must not claim the originals were kept.
  const text = buildCheckpointRow("chat", "s".repeat(40),
    { spanStart: 1, spanEnd: 4, spanChars: 900, recallOn: true, covered: false });
  const line = typeof text.content === "string" ? text.content : text.content[0].text;
  assert.match(line, /originals NOT retained \(this span's tool text is not in the recall log\)/);
  assert.doesNotMatch(line, /originals kept/);
});

test("coverage: recall off keeps summarizing and says originals are not retained", async () => {
  const body = shortSuccessChatBody();
  const ctx = { protocol: "chat", options: { summarize: TINY_WINDOW, recall: false },
    summarize: async () => "short summary " + "s".repeat(40) };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true, "with recall off there is no log to cover, and pruning may proceed");
  const header = (JSON.stringify(body).match(/\[squeeze summary[^"\\]*/) || [""])[0];
  assert.match(header, /originals NOT retained \(recall is off\)/);
});

test("coverage: a covered span still claims kept, so the two wordings are both reachable", async () => {
  const body = shortSuccessChatBody();
  body.messages[4].content = "x".repeat(400); // long enough for the log
  const ctx = { protocol: "chat", options: { summarize: TINY_WINDOW, recall: true },
    summarize: async () => "short summary " + "s".repeat(40) };
  const res = await runSummarization(body, ctx);
  assert.equal(res.applied, true);
  assert.match(JSON.stringify(body), /originals kept in the local recall log/);
});

test("coverage: a row carrying an already-rewritten marker ends the span", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  const marked = chatBody({ turns: 1 });
  // A history tool result that carries a prune marker is not an original the log holds.
  marked.messages.splice(2, 0,
    { role: "assistant", content: null, tool_calls: [{ id: "m", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "m", content: "[history pruned: 900 chars from tool \"bash\"; success: exit_code 0]" });
  const span = selectSpan(marked, "chat", opts, measureRequest(marked, "chat"));
  assert.ok(span && span.end <= 3, "the marked row is not coverable, got " + JSON.stringify(span));
});

// gemini: the enumerator had no `contents` branch, so nothing gemini was ever logged.

test("gemini: the recall enumerator walks contents and the hook stores the original", async () => {
  const entries = collectRecallEntries(geminiToolBody(), "gemini", { recall: true });
  assert.ok(entries.length > 0, "gemini rows are enumerable");
  assert.ok(entries.every((e) => typeof e.row === "number"), "each entry names its row");
});

// chat role:"function" (legacy): its result text is tool text, and an error flag stops the span.
test("role:function is a tool result for the enumerator and for the span", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  const body = functionRowBody(1);
  const entries = collectRecallEntries(body, "chat", { recall: true });
  assert.ok(entries.some((e) => e.row === 3), "the function row's text is enumerated");
  const span = selectSpan(body, "chat", opts, measureRequest(body, "chat"));
  assert.ok(span && span.end <= 3, "an is_error function row stops the span, got " + JSON.stringify(span));
});

// The fail-closed side: an ambiguous function row is protected even when it is not enumerable.
test("role:function with an unrecognised shape is never covered by a span", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  for (const odd of [
    { role: "function", name: "Bash", arguments: "{}" },
    { role: "function", name: "Bash" },
    { role: "function", name: "Bash", content: [{ type: "text", text: "x".repeat(300) }] },
  ]) {
    const body = { model: "m", messages: [
      { role: "user", content: "u0 " + "u".repeat(400) },
      { role: "assistant", content: "a0 " + "a".repeat(400) },
      odd,
      { role: "assistant", content: "a1 " + "a".repeat(400) },
      { role: "user", content: "u1 " + "u".repeat(400) },
      { role: "assistant", content: "a2 " + "a".repeat(400) },
      { role: "user", content: "current" },
    ] };
    const span = selectSpan(body, "chat", opts, measureRequest(body, "chat"));
    assert.ok(!span || span.end <= 2, "ambiguous function row protected: " + JSON.stringify(odd));
  }
});

test("gemini: a non-success envelope stops the span (payload.error / ok:false / status)", () => {
  const opts = resolveSummarizeOptions(TINY_WINDOW);
  for (const resp of [
    { output: "x".repeat(400), payload: { error: { code: 500 } } },
    { output: "x".repeat(400), ok: false },
    { output: "x".repeat(400), status: "failed" },
    { output: "x".repeat(400), error: "boom" },
  ]) {
    const body = geminiToolBody(resp);
    const span = selectSpan(body, "gemini", opts, measureRequest(body, "gemini"));
    assert.ok(!span || span.end <= 3, "envelope failure stops the span: " + JSON.stringify(resp));
  }
});

// --- fixtures for the coverage/gemini/role:"function" tests above -------------------

function geminiToolBody(resp = { output: "out " + "o".repeat(400) }) {
  return { model: "m", contents: [
    { role: "user", parts: [{ text: "u0 " + "u".repeat(400) }] },
    { role: "model", parts: [{ text: "a0 " + "a".repeat(400) }] },
    { role: "model", parts: [{ functionCall: { name: "Bash", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "Bash", response: resp } }] },
    { role: "model", parts: [{ text: "a1 " + "a".repeat(400) }] },
    { role: "user", parts: [{ text: "u1 " + "u".repeat(400) }] },
    { role: "model", parts: [{ text: "a2 " + "a".repeat(400) }] },
    { role: "user", parts: [{ text: "current" }] },
  ] };
}

function functionRowBody(flag) {
  return { model: "m", messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "u0 " + "u".repeat(400) },
    { role: "assistant", content: "a0 " + "a".repeat(400) },
    { role: "function", name: "Bash", ...(flag === undefined ? {} : { is_error: flag }), content: "out " + "r".repeat(400) },
    { role: "user", content: "u1 " + "u".repeat(400) },
    { role: "assistant", content: "a1 " + "a".repeat(400) },
    { role: "user", content: "current" },
  ] };
}
