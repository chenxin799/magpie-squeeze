// Tool-aware structured distillation (0.5.0 AC3).
//
// Run: node --test test/structured-trim.test.cjs
//
// Contract under test:
//   - distillToolOutput(text, toolName) returns a strictly wire-shorter rewrite, or null. It never
//     grows the request, skips text below minBytes, skips text that already carries a rewrite
//     marker, and never rewrites invalid JSON.
//   - Test/command logs keep head context, every failing block with its stack/context, and the tail
//     summary; passing runs and middle noise collapse into an explicit ASCII marker.
//   - Search/directory listings keep file coverage and match counts, capping matches per file and
//     files overall (or first + last entries for a flat list).
//   - Large JSON stays valid JSON, keeps top-level keys and status/error/ok/exit_code evidence, and
//     shrinks the wire.
//   - structuredTrimHistory is a no-op unless options.structuredTrim === true, and leaves the
//     current turn, the latest complete turn, guarded rows, error results, signed rows and
//     already-marked text untouched.
//   - A later request carrying a `...[structured trim:` marker does NOT trigger PRUNE_PASS; the
//     marker pins only its own field, so unrelated history still prunes.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const url = (f) => pathToFileURL(path.join(ROOT, f)).href;

let structured, middleware, prune, chunks;
test.before(async () => {
  structured = await import(url("squeeze.structured.js"));
  middleware = await import(url("squeeze.middleware.js"));
  prune = await import(url("squeeze.prune.js"));
  chunks = await import(url("squeeze.chunks.js"));
});

const MARKER = /\.\.\.\[structured trim:/;
// The bytes a string costs on the wire: its JSON-escaped form, without the surrounding quotes.
const wire = (s) => Buffer.byteLength(JSON.stringify(s), "utf8") - 2;
const byteLen = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function tapLog(failEvery = 50, count = 400) {
  const lines = ["$ node --test"];
  for (let i = 1; i <= count; i++) {
    lines.push((i % failEvery === 0 ? "not ok " : "ok ") + i + " - case " + i + " does the thing");
  }
  lines.push("# tests " + count, "# pass " + (count - Math.floor(count / failEvery)),
    "# fail " + Math.floor(count / failEvery));
  return lines.join("\n");
}

function grepLog(files = 60, perFile = 15) {
  const lines = [];
  for (let f = 0; f < files; f++) {
    for (let l = 1; l <= perFile; l++) lines.push("src/module" + f + ".js:" + l + ":const value" + f + "_" + l + " = 1;");
  }
  return lines.join("\n");
}

function flatList(entries = 500) {
  const lines = [];
  for (let i = 0; i < entries; i++) lines.push("/repo/src/dir" + i + "/file" + i + ".js");
  return lines.join("\n");
}

function bigJson() {
  return JSON.stringify({
    status: "error",
    exit_code: 2,
    ok: false,
    error: "compile failed",
    stdout: "x".repeat(20000),
    items: Array.from({ length: 200 }, (_, i) => ({ index: i, data: "y".repeat(200) })),
  });
}

// ---------------------------------------------------------------------------
// 1. distillToolOutput: gates
// ---------------------------------------------------------------------------

test("distillToolOutput: null for invalid input, sub-minBytes text and already-marked text", async () => {
  const log = tapLog();
  assert.equal(structured.distillToolOutput(null, "bash"), null);
  assert.equal(structured.distillToolOutput("", "bash"), null);
  assert.equal(structured.distillToolOutput(123, "bash"), null);
  // Below the default 4096-byte floor.
  assert.equal(structured.distillToolOutput("tiny log\nnot ok 1", "bash"), null);
  // An explicit floor can be raised, never bypassed by content.
  assert.equal(structured.distillToolOutput(log, "bash", { minBytes: log.length + 1 }), null);
  // A field that already carries our marker is never rewritten again (no stacked markers).
  const once = structured.distillToolOutput(log, "bash", { minBytes: 0 });
  assert.notEqual(once, null);
  assert.equal(structured.distillToolOutput(once, "bash", { minBytes: 0 }), null);
  // Any other known rewrite marker also blocks a second rewrite.
  assert.equal(structured.distillToolOutput(log + "\n...[truncated 5 chars]...", "bash", { minBytes: 0 }), null);
});

test("distillToolOutput: any accepted result is strictly shorter on the JSON wire", async () => {
  for (const [name, text] of [["tap", tapLog()], ["grep", grepLog()], ["list", flatList()], ["json", bigJson()]]) {
    const out = structured.distillToolOutput(text, name === "grep" ? "grep_search" : "bash", { minBytes: 0 });
    assert.notEqual(out, null, name + ": distillation applied");
    assert.ok(wire(out) < wire(text), name + ": wire bytes strictly shrink");
  }
});

// ---------------------------------------------------------------------------
// 2. Test / command logs
// ---------------------------------------------------------------------------

test("test log (TAP): every failure, its context and the summary stay; passing runs collapse", async () => {
  const log = tapLog(50, 400);
  const out = structured.distillToolOutput(log, "bash", { minBytes: 0 });
  assert.notEqual(out, null);
  // Every failing assertion survives verbatim.
  for (let i = 50; i <= 400; i += 50) assert.ok(out.includes("not ok " + i + " "), "kept failure " + i);
  // The tail summary survives.
  assert.match(out, /# tests 400/);
  assert.match(out, /# fail 8/);
  // Head context survives.
  assert.ok(out.startsWith("$ node --test\n"));
  // Passing runs in the middle collapse into one explicit marker.
  assert.match(out, MARKER);
  assert.ok(out.split("\n").length < log.split("\n").length / 2, "line count collapses");
  assert.ok(wire(out) < wire(log), "wire bytes shrink");
});

test("test log (pytest / bun / go): tool-name and content detection both apply", async () => {
  const pytest = [];
  for (let i = 1; i <= 300; i++) {
    pytest.push(i % 75 === 0 ? "tests/test_x.py::test_" + i + " FAILED" : "tests/test_x.py::test_" + i + " PASSED");
  }
  pytest.push("=== 4 failed, 296 passed ===");
  const py = structured.distillToolOutput(pytest.join("\n"), "pytest", { minBytes: 0 });
  assert.notEqual(py, null);
  assert.ok(py.includes("FAILED"), "pytest failures kept");
  assert.match(py, MARKER);

  const bun = [];
  for (let i = 1; i <= 300; i++) bun.push((i % 60 === 0 ? "(fail)" : "(pass)") + " test #" + i + " desc");
  // Content detection alone (an unrelated tool name) must still find the log.
  const bn = structured.distillToolOutput(bun.join("\n"), "custom_runner", { minBytes: 0 });
  assert.notEqual(bn, null);
  assert.ok(bn.includes("(fail)"), "bun failures kept");
  assert.match(bn, MARKER);

  const go = [];
  for (let i = 1; i <= 300; i++) go.push("--- " + (i % 50 === 0 ? "FAIL" : "PASS") + ": TestX" + i + " (0.00s)");
  const g = structured.distillToolOutput(go.join("\n"), "go", { minBytes: 0 });
  assert.notEqual(g, null);
  assert.ok(g.includes("--- FAIL"), "go failures kept");
  assert.match(g, MARKER);
});

test("test log: an error block keeps a bounded amount of following stack context", async () => {
  const lines = ["$ make test"];
  for (let i = 0; i < 150; i++) lines.push("building target " + i + " ... ok");
  lines.push("FAILED: compile step");
  lines.push("  at src/foo.js:10:5");
  lines.push("  at src/bar.js:20:1");
  lines.push("exit code 1");
  for (let i = 0; i < 150; i++) lines.push("cleanup " + i);
  const out = structured.distillToolOutput(lines.join("\n"), "bash", { minBytes: 0 });
  assert.notEqual(out, null);
  assert.ok(out.includes("FAILED: compile step"), "failure line kept");
  assert.ok(out.includes("at src/foo.js:10:5"), "stack frame kept");
  assert.ok(out.includes("exit code 1"), "exit code kept");
  assert.match(out, MARKER);
});

// ---------------------------------------------------------------------------
// 3. Search / directory listings
// ---------------------------------------------------------------------------

test("search results: file coverage and per-file match caps are preserved", async () => {
  const text = grepLog(60, 15);
  const out = structured.distillToolOutput(text, "grep_search", { minBytes: 0 });
  assert.notEqual(out, null);
  // The first file's first matches survive.
  assert.ok(out.includes("src/module0.js:1:"));
  assert.ok(out.includes("src/module0.js:3:"));
  // Per-file cap: the fourth match of a shown file is not carried as a raw line...
  assert.ok(!out.includes("src/module0.js:4:"));
  // ...but the omission is disclosed with a count.
  assert.match(out, MARKER);
  assert.match(out, /omitted \d+ matches/);
  // Files past the cap are summarised by name, so coverage is still visible.
  assert.match(out, /src\/module\d+\.js/);
  assert.ok(wire(out) < wire(text), "wire bytes shrink");
});

test("flat file list: first and last entries survive with an explicit omitted count", async () => {
  const text = flatList(500);
  const out = structured.distillToolOutput(text, "find_by_name", { minBytes: 0 });
  assert.notEqual(out, null);
  assert.ok(out.includes("/repo/src/dir0/file0.js"), "first entry kept");
  assert.ok(out.includes("/repo/src/dir499/file499.js"), "last entry kept");
  assert.match(out, MARKER);
  assert.match(out, /omitted \d+ entries \(\d+ chars\)/);
  assert.ok(wire(out) < wire(text), "wire bytes shrink");
});

test("listing detection is conservative: ordinary prose is not reclassified", async () => {
  const prose = Array.from({ length: 60 }, (_, i) =>
    "This is a normal paragraph of explanation number " + i + " that mentions several words but no paths.").join("\n");
  // Even under a search tool name, content without path lines must not be cut as a listing: there
  // is no head/tail structure to preserve, so the flat-list engine declines to act.
  assert.equal(structured.distillToolOutput(prose, "grep_search", { minBytes: 0 }), null);
});

// ---------------------------------------------------------------------------
// 4. Large valid JSON
// ---------------------------------------------------------------------------

test("large JSON: output parses, keeps status evidence, and shrinks the wire", async () => {
  const text = bigJson();
  const out = structured.distillToolOutput(text, "bash", { minBytes: 0 });
  assert.notEqual(out, null);
  const parsed = JSON.parse(out); // must be valid JSON
  assert.equal(parsed.status, "error");
  assert.equal(parsed.exit_code, 2);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, "compile failed");
  // A truncated array keeps a small head/tail and discloses the omission.
  assert.ok(Array.isArray(parsed.items));
  assert.ok(parsed.items.length < 200);
  assert.ok(parsed.items.some((v) => typeof v === "string" && /more items omitted/.test(v)));
  // A huge leaf string is truncated with an explicit marker.
  assert.match(parsed.stdout, /\.\.\.\[truncated \d+ chars\]$/);
  assert.ok(wire(out) < wire(text), "wire bytes shrink");
});

test("small or already-minimal JSON is left alone", async () => {
  const small = JSON.stringify({ status: "ok", exit_code: 0 });
  assert.equal(structured.distillToolOutput(small, "bash"), null);
  // Valid JSON that cannot shrink (every leaf is a short scalar) returns null, not the same text.
  const noSlack = {};
  for (let i = 0; i < 400; i++) noSlack["k" + i] = "v" + i;
  const text = JSON.stringify(noSlack);
  assert.ok(text.length > 4096, "fixture is above the default floor");
  assert.equal(structured.distillToolOutput(text, "bash"), null);
});

test("invalid JSON is never rewritten as JSON", async () => {
  const broken = "{\"status\": \"ok\", \"items\": [1, 2, 3, " + "x".repeat(8000);
  const out = structured.distillToolOutput(broken, "bash", { minBytes: 0 });
  // Either null, or some non-JSON shape; it must never be a string claiming to be the parsed object.
  assert.ok(out === null || typeof out === "string");
  if (out !== null) assert.throws(() => JSON.parse(out));
});

// ---------------------------------------------------------------------------
// 5. Middleware integration
// ---------------------------------------------------------------------------

function anthBody(histText, curText, curTool = "bash") {
  return { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: histText }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: histText }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: curTool, input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: curText }] },
  ] };
}

test("onRequest: structuredTrim distils old history, never the current or latest complete turn", async () => {
  const log = tapLog();
  const body = anthBody(log, "short current");
  const before = byteLen(body);
  middleware.onRequest(body, { protocol: "anthropic", options: { historyTrim: false, structuredTrim: true, historyPrune: false, toolDedupe: false } });
  const distilled = body.messages[2].content[0].content;
  assert.notEqual(distilled, log, "oldest history row distilled");
  assert.match(distilled, MARKER);
  assert.equal(body.messages[4].content[0].content, log, "latest complete turn untouched");
  assert.equal(body.messages[6].content[0].content, "short current", "current turn untouched");
  assert.ok(byteLen(body) < before, "request shrinks");
});

test("onRequest: trim:\"structured\" distils this turn's tool text", async () => {
  const log = tapLog();
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: log }] },
  ] };
  const before = byteLen(body);
  middleware.onRequest(body, { protocol: "anthropic", options: {
    truncateToolText: true, trim: "structured", truncateToolAbove: 500, historyPrune: false, toolDedupe: false } });
  const out = body.messages[2].content[0].content;
  assert.notEqual(out, log);
  assert.match(out, MARKER);
  assert.ok(out.includes("not ok 50"), "failing assertion kept");
  assert.ok(byteLen(body) < before, "request shrinks");
});

test("onRequest: markdown and plain logs fall through to smartTrim / head-tail unchanged", async () => {
  // `trim: "smart"` must still take the legacy path even when structuredTrim is absent.
  const text = Array.from({ length: 1200 }, (_, i) =>
    i % 100 === 0 ? "ERROR at line " + i : "line " + i + " " + "z".repeat(12)).join("\n");
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: text }] },
  ] };
  middleware.onRequest(body, { protocol: "anthropic", options: {
    truncateToolText: true, trim: "smart", historyPrune: false, toolDedupe: false } });
  const out = body.messages[2].content[0].content;
  assert.doesNotMatch(out, MARKER, "no structured marker on the legacy path");
  assert.match(out, /\.\.\.\[truncated \d+ chars\]\.\.\.|kept \d+ diagnostic lines/, "legacy truncation marker");
});

// ---------------------------------------------------------------------------
// 6. historyTrim: truncationMode "structured"
// ---------------------------------------------------------------------------

test("historyTrim: truncationMode structured distils; other modes stay unchanged", async () => {
  const log = tapLog();
  const mk = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] });
  const { historyTrim } = await import(url("squeeze.history.js"));
  const b1 = mk();
  const r1 = historyTrim(b1, "anthropic", { maxToolLength: 2000, truncationMode: "structured" });
  const out = r1 ? r1.messages[2].content[0].content : b1.messages[2].content[0].content;
  assert.notEqual(out, log);
  assert.match(out, MARKER);
  // The default head mode never writes the structured marker.
  const b2 = mk();
  const r2 = historyTrim(b2, "anthropic", { maxToolLength: 2000 });
  const out2 = r2 ? r2.messages[2].content[0].content : b2.messages[2].content[0].content;
  assert.doesNotMatch(out2, MARKER);
  assert.match(out2, /\.\.\.\[truncated\]/);
});

// ---------------------------------------------------------------------------
// 7. Safety
// ---------------------------------------------------------------------------

test("safety: error results, signed rows, guarded rows and already-marked text are untouched", async () => {
  const log = tapLog();
  const mk = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] });
  const opts = { structuredTrim: true };

  // An Anthropic error result is preserved byte for byte.
  {
    const b = mk();
    b.messages[2].content[0].is_error = true;
    const r = structured.structuredTrimHistory(b, "anthropic", opts);
    assert.equal((r || b).messages[2].content[0].content, log);
  }
  // A signed block protects its row.
  {
    const b = mk();
    b.messages[2].content[0].signature = "SIG-X";
    const r = structured.structuredTrimHistory(b, "anthropic", opts);
    assert.equal((r || b).messages[2].content[0].content, log);
  }
  // An explicit cache_control anywhere leaves the whole request alone.
  {
    const b = mk();
    b.messages[0].content = [{ type: "text", text: "go", cache_control: { type: "ephemeral" } }];
    const r = structured.structuredTrimHistory(b, "anthropic", opts);
    assert.equal(r, undefined);
  }
  // A row a live reference still needs (pinnedRows) is untouched.
  {
    const b = mk();
    const guard = { pinnedRows: new Set([2]), textSourceRows: new Set(), pinnedFields: new Map(),
      hasReference: true, protected: false };
    const r = structured.structuredTrimHistory(b, "anthropic", opts, guard);
    assert.equal((r || b).messages[2].content[0].content, log);
  }
  // A pinned field is untouched.
  {
    const b = mk();
    const guard = { pinnedRows: new Set(), textSourceRows: new Set(),
      pinnedFields: new Map([[b.messages[2].content[0], new Set(["content"])]]),
      hasReference: true, protected: false };
    const r = structured.structuredTrimHistory(b, "anthropic", opts, guard);
    assert.equal((r || b).messages[2].content[0].content, log);
  }
  // Text that already carries the marker is not rewritten again.
  {
    const b = mk();
    b.messages[2].content[0].content = log + "\n...[structured trim: omitted 1 lines (1 chars), kept 0 diagnostic blocks]...";
    const r = structured.structuredTrimHistory(b, "anthropic", opts);
    assert.equal((r || b).messages[2].content[0].content, b.messages[2].content[0].content);
  }
});

test("safety: distilling nested tool blocks never mutates the caller's body", async () => {
  const log = tapLog();
  const mk = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] });
  // Anthropic nests the text inside messages[i].content[0]; a shallow copy would let the rewrite
  // reach the original block, which the provider must still see untouched on a pass-through.
  const body = mk();
  const originalBlock = body.messages[2].content[0];
  assert.equal(originalBlock.content, log);
  const r = structured.structuredTrimHistory(body, "anthropic", { structuredTrim: true });
  assert.notEqual(r, undefined, "a rewrite happened");
  assert.equal(originalBlock.content, log, "the caller's original block is untouched");
  assert.notEqual(r.messages[2].content[0], originalBlock, "the returned row is a distinct copy");
  // Chat/Responses keep the text on the row itself; that row must also be a fresh object.
  const chat = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [{ id: "h1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "h1", content: log },
    { role: "assistant", content: null, tool_calls: [{ id: "m1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "m1", content: log },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "short" },
  ] };
  const chatRow = chat.messages[2];
  const cr = structured.structuredTrimHistory(chat, "chat", { structuredTrim: true });
  assert.notEqual(cr, undefined);
  assert.equal(chatRow.content, log, "chat: the caller's tool row is untouched");
});

test("safety: structuredTrim never enables without an explicit true (historyTrim isolated)", async () => {
  const log = tapLog();
  const mk = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] });
  // historyTrim is default-on and would rewrite the history log, so it is isolated out here:
  // this test locks down structuredTrim gating only.
  for (const options of [{ historyTrim: false }, { structuredTrim: "true", historyTrim: false }, { structuredTrim: 1, historyTrim: false }, { structuredTrim: null, historyTrim: false }]) {
    const b = mk();
    const before = JSON.stringify(b);
    middleware.onRequest(b, { protocol: "anthropic", options: clone(options) });
    assert.equal(JSON.stringify(b), before, JSON.stringify(options) + ": byte-identical");
  }
  // And the true default ({}) now trims via historyTrim — but never distils (no structured marker).
  const def = mk();
  middleware.onRequest(def, { protocol: "anthropic", options: {} });
  assert.match(def.messages[2].content[0].content, /\.\.\.\[truncated\]( \[recall: [^\]]+\])?$/, "default trims the old result");
  assert.doesNotMatch(def.messages[2].content[0].content, MARKER, "default does not distil");
});

// ---------------------------------------------------------------------------
// 8. A future request carrying a structured-trim marker must not trigger PRUNE_PASS
// ---------------------------------------------------------------------------

test("a later request carrying a structured-trim marker does not trigger PRUNE_PASS", async () => {
  const log = tapLog();
  const marked = log + "\n...[structured trim: omitted 20 lines (400 chars), kept 8 diagnostic blocks]...";
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: marked }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] };
  // The preflight must complete and pin only the marker's own field, not abort the request.
  let guard;
  assert.doesNotThrow(() => { guard = prune.preparePrune(body, "anthropic", true); });
  assert.equal(guard.protected, false);
  assert.ok(guard.pinnedFields.size > 0, "the marker field is pinned");
  // The marker is a reserved rewrite marker for the dedupe path as well.
  assert.equal(chunks.hasRewriteMarker(marked), true);
});

test("future-turn sanity: pruning unrelated history still works beside a structured marker", async () => {
  const log = tapLog();
  const marked = log + "\n...[structured trim: omitted 20 lines (400 chars), kept 8 diagnostic blocks]...";
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "t0", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: "success output ".repeat(2000) }] },
    { role: "assistant", content: [{ type: "tool_use", id: "h1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: marked }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: log }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "short" }] },
  ] };
  const before = body.messages[2].content[0].content;
  const guardedMarker = body.messages[4].content[0].content;
  middleware.onRequest(body, { protocol: "anthropic", options: {
    historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 } } });
  assert.notEqual(body.messages[2].content[0].content, before, "the older, unmarked success still prunes");
  assert.equal(body.messages[4].content[0].content, guardedMarker, "the marked field is left verbatim");
});