// Middleware-level regressions for the review's blocking items: the real entry point (not a direct
// prune call) must not turn a failed/unpaired/unsigned request into a "success" omission, must keep a
// live reference's source visible when historyTrim runs too, and must bound its own check budget.
// Run: node --test test/history-prune-middleware.test.cjs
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
const ON = (o = {}) => ({ historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256, ...o } });
const big = (tag) => tag + "\n" + Array.from({ length: 120 }, (_, i) => `${tag} row ${i} ${"z".repeat(20)}`).join("\n");
function run(body, proto, options) {
  const work = clone(body);
  const ret = onRequest(work, { protocol: proto, options });
  return { work, ret };
}
// History turn i lives at rows 2+2i (assistant) / 3+2i (result); the last result is the current turn.
function anthropic(results) {
  const messages = [{ role: "user", content: "go" }];
  results.forEach((text, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "bash", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, is_error: false, content: text }] });
  });
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current" }] });
  return { messages };
}

test("a contradictory failed result is never rewritten as a success", () => {
  // The first turn is a contradiction; later turns may prune, but this exact field must be untouched.
  for (const bad of [{ status: "failed", ok: true, stdout: big("A") }, { success: false, error: false, stdout: big("A") }]) {
    const body = anthropic([JSON.stringify(bad), big("B"), big("C")]);
    const { work } = run(body, "anthropic", ON());
    assert.equal(work.messages[2].content[0].content, JSON.stringify(bad), "contradictory result kept verbatim");
  }
});

test("Gemini results pair by explicit id, never by tool name alone", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { id: "A", name: "read", args: {} } }, { functionCall: { id: "B", name: "read", args: {} } }] },
      // Results deliberately in reverse order: id B is paired with call B, id A with call A.
      { role: "user", parts: [
        { functionResponse: { id: "B", name: "read", response: { exit_code: 0, stdout: big("B") } } },
        { functionResponse: { id: "A", name: "read", response: { exit_code: 0, stdout: big("A") } } },
      ] },
      { role: "model", parts: [{ functionCall: { id: "C", name: "read", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "D", name: "read", response: { exit_code: 0, stdout: big("D") } } }] },
      { role: "model", parts: [{ functionCall: { id: "x", name: "read", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "y", name: "read", response: { stdout: "current" } } }] },
    ],
  };
  // The parallel group B/A is the protected latest complete history turn; nothing earlier is eligible.
  assert.equal(marks(run(body, "gemini", ON()).work), 0);
  // Make the first turn a singleton with a wrong id: its result must not be matched by name.
  const one = clone(body);
  one.contents[1].parts = [{ functionCall: { id: "A", name: "read", args: {} } }];
  one.contents[2].parts = [{ functionResponse: { id: "B", name: "read", response: { exit_code: 0, stdout: big("A") } } }];
  assert.equal(marks(run(one, "gemini", ON()).work), 0, "unpaired id is kept");
});

test("Responses: a custom_tool_call paired to a function_call_output is not pruned", () => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "custom_tool_call", call_id: "c0", name: "read", input: "{}" },
    { type: "function_call_output", call_id: "c0", output: JSON.stringify({ exit_code: 0, stdout: big("A") }) },
    { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: JSON.stringify({ exit_code: 0, stdout: big("B") }) },
    { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: JSON.stringify({ exit_code: 0, stdout: big("C") }) },
    { type: "function_call", call_id: "cur", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "cur", output: "current" },
  ];
  const wrong = run({ input }, "responses", ON()).work;
  assert.equal(wrong.input[2].output, input[2].output, "wrong output type keeps the pair unpaired");
  // The correctly typed sibling is a positive control: now this pair is a complete, eligible turn.
  const ok = clone(input);
  ok[2].type = "custom_tool_call_output";
  const fixed = run({ input: ok }, "responses", ON()).work;
  assert.match(fixed.input[2].output, /^\[history pruned: /);
});

test("a reference inside a preserved error still pins its source", () => {
  const body = anthropic(["P".repeat(1200), big("B"), big("C")]);
  // Turn 3 (row 7) is an error result that carries a valid reference to message 3 text 1 (row 2).
  body.messages[7].content[0].is_error = true;
  body.messages[7].content[0].content = "[identical to message 3 text 1, 1200 chars omitted]";
  const { work } = run(body, "anthropic", ON());
  assert.equal(work.messages[2].content[0].content, "P".repeat(1200), "pinned source kept verbatim");
});

test("a signed thinking block stays byte-identical; clean history turns still prune", () => {
  // 0.5.0 narrowed protection: signed metadata pins its own block, not the whole request.
  const body = anthropic([big("A"), big("B"), big("C")]);
  const thinking = { type: "thinking", thinking: "plan", signature: "sig" };
  body.messages[1].content.unshift(thinking);
  const { work } = run(body, "anthropic", ON());
  assert.deepEqual(work.messages[1].content[0], thinking, "the signed block kept verbatim");
  assert.ok(marks(work) > 0, "clean history turns still prune");
});

test("the check budget bounds the whole request, including non-tool user text", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  body.messages[0].content = "u".repeat(4000);
  assert.equal(marks(run(body, "anthropic", ON({ scanMax: 2000 })).work), 0, "over budget passes through");
});

test("watermark counts protected error text, so a request with a large error still triggers", () => {
  const body = anthropic(["E".repeat(700), big("B"), big("C")]);
  body.messages[2].content[0].is_error = true; // oldest result is an error: kept but still counted
  // The watermark sums every tool result text; the protected error still occupies it.
  const total = body.messages.reduce((n, m) => n + (Array.isArray(m.content)
    ? m.content.reduce((k, b) => k + (b && b.type === "tool_result" && typeof b.content === "string"
      ? Buffer.byteLength(b.content) : 0), 0) : 0), 0);
  const at = run(body, "anthropic", ON({ triggerBytes: total, targetBytes: total - 1 })).work;
  assert.equal(marks(at), 1, "at the exact total it triggers");
  assert.equal(at.messages[2].content[0].content, "E".repeat(700), "the protected error is still kept");
  assert.equal(marks(run(body, "anthropic", ON({ triggerBytes: total + 1, targetBytes: total })).work), 0,
    "one byte higher and it does not trigger: the error was counted");
});

test("historyTrim + prune keeps a live reference's source visible in the actual outbound request", () => {
  const body = anthropic(["P".repeat(1200), big("B"), big("C")]);
  const ref = "[identical to message 3 text 1, 1200 chars omitted]";
  body.messages[7].content[0].content = ref;
  const { work } = run(body, "anthropic", {
    ...ON(), historyTrim: { maxToolLength: 256 }, toolDedupe: true,
  });
  assert.equal(work.messages[2].content[0].content, "P".repeat(1200), "trim did not cut the pinned 1200-char source");
  assert.equal(work.messages[7].content[0].content, ref, "carrier unchanged");
  // Trim alone (prune off) keeps its 0.3.1 behaviour: it cuts an unreferenced long result.
  const trimOnly = run(anthropic([big("A"), big("B"), big("C")]), "anthropic",
    { historyTrim: { maxToolLength: 256 } }).work;
  assert.ok(trimOnly.messages[2].content[0].content.endsWith("...[truncated]"));
});

// ---------------------------------------------------------------------------
// Narrowed protection (0.5.0): a breakpoint or signed block protects exactly what it covers.
// ---------------------------------------------------------------------------

test("system/tools breakpoints leave messages prunable and both sections untouched", () => {
  for (const attach of [
    (b) => { b.system = [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]; },
    (b) => { b.tools = [{ name: "bash", input_schema: {}, cache_control: { type: "ephemeral" } }]; },
  ]) {
    const body = anthropic([big("A"), big("B"), big("C")]);
    attach(body);
    const sys = JSON.stringify(body.system), tools = JSON.stringify(body.tools);
    const { work } = run(body, "anthropic", ON());
    assert.ok(marks(work) > 0, "message history still prunes");
    assert.equal(JSON.stringify(work.system), sys, "system untouched");
    assert.equal(JSON.stringify(work.tools), tools, "tools untouched");
  }
});

test("a top-level breakpoint still passes the whole request through unchanged", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  body.cache_control = { type: "ephemeral" };
  const before = wire(body);
  const { work } = run(body, "anthropic", ON());
  assert.equal(wire(work), before, "byte-identical");
  assert.equal(marks(work), 0, "nothing pruned");
});

test("a message-row breakpoint keeps its prefix byte-identical while later rows prune", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  // anthropic() lays results at rows 2 (A), 4 (B), 6 (C); row 8 is the current turn. A breakpoint on
  // A's result (row 2) protects rows 0..2; B and C are eligible (C is the latest complete turn and is
  // kept regardless, so B at row 4 prunes).
  body.messages[2].content[0].cache_control = { type: "ephemeral" };
  const prefix = wire(body.messages.slice(0, 3));
  const { work } = run(body, "anthropic", ON());
  assert.equal(wire(work.messages.slice(0, 3)), prefix, "rows 0..2 byte-identical");
  assert.match(work.messages[4].content[0].content, /^\[history pruned: /, "row 4 prunes");
});

test("a breakpoint on a message row protects its whole prefix, not just that row", () => {
  const body = anthropic([big("A"), big("B"), big("C")]);
  // A breakpoint on B's result (row 4) protects rows 0..4, including A at row 2.
  body.messages[4].content[0].cache_control = { type: "ephemeral" };
  const prefix = wire(body.messages.slice(0, 5));
  const { work } = run(body, "anthropic", ON());
  assert.equal(wire(work.messages.slice(0, 5)), prefix, "rows 0..4 byte-identical (A and B kept)");
  assert.equal(work.messages[2].content[0].content.startsWith("[history pruned:"), false, "A kept");
});

test("Responses reasoning items stay byte-identical while unsigned old outputs prune", () => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "reasoning", id: "r1", encrypted_content: "ENC-BLOB", summary: [] },
    { type: "function_call", call_id: "c0", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "c0", output: JSON.stringify({ exit_code: 0, stdout: big("A") }) },
    { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: JSON.stringify({ exit_code: 0, stdout: big("B") }) },
    { type: "function_call", call_id: "cur", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "cur", output: "current" },
  ];
  const reasoning = JSON.stringify(input[1]);
  const { work } = run({ input }, "responses", ON());
  assert.ok(marks(work) > 0, "old tool outputs prune");
  assert.equal(JSON.stringify(work.input[1]), reasoning, "reasoning item byte-identical");
});

// ---------------------------------------------------------------------------
// Cache-aligned batch watermark, through the real entry point.
// ---------------------------------------------------------------------------

function ladder(turns) {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "bash", input: {} }] });
    messages.push({ role: "user", content: [
      { type: "tool_result", tool_use_id: "c" + i, is_error: false, content: big("T" + i) }] });
  }
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "current result" }] });
  return { messages };
}
const prunedRows = (body) => body.messages
  .map((m, i) => (Array.isArray(m.content) && typeof m.content[0]?.content === "string"
    && m.content[0].content.startsWith("[history pruned:")) ? i : null)
  .filter((x) => x !== null);

test("cache-aligned batches hold the pruned prefix byte-identical across appended turns", () => {
  const options = { historyPrune: { triggerBytes: 12000, targetBytes: 6000, minFieldBytes: 256 },
    cacheControl: "off", toolDedupe: false };
  const first = ladder(6);
  onRequest(first, { protocol: "anthropic", options });
  const rows = prunedRows(first);
  assert.ok(rows.length > 0, "the first batch committed");
  const prefixEnd = rows[rows.length - 1] + 1;
  const prefix = JSON.stringify(first.messages.slice(0, prefixEnd));
  for (const turns of [7, 8]) {
    const next = ladder(turns);
    onRequest(next, { protocol: "anthropic", options });
    assert.equal(JSON.stringify(next.messages.slice(0, prefixEnd)), prefix,
      `turn with ${turns} turns: the settled batch stays byte-identical`);
  }
});

// ---------------------------------------------------------------------------
// Rolling tail cache_control + high-watermark (0.5.0).
// ---------------------------------------------------------------------------

test("rolling tail cache_control keeps small requests untouched below watermark, then compacts in batches above it", () => {
  const options = {
    historyPrune: { triggerBytes: 25000, targetBytes: 12000, minFieldBytes: 256 },
    cacheControl: "off",
    toolDedupe: false,
  };
  // 2 historical turns (~8.4 KB total): below triggerBytes (25 KB) -> rolling tail cache_control protects whole request.
  const small = ladder(2);
  small.messages[small.messages.length - 1].content[0].cache_control = { type: "ephemeral" };
  const smallSnap = wire(small);
  onRequest(small, { protocol: "anthropic", options });
  assert.equal(wire(small), smallSnap, "below watermark: rolling tail cache_control stays untouched");

  // 8 historical turns (~33 KB total): above triggerBytes -> rolling tail peels off and cache-aligned batches hold across appended turns.
  const mkRolling = (turns, twoBreakpoints = false) => {
    const b = ladder(turns);
    const n = b.messages.length;
    b.messages[n - 1].content[0].cache_control = { type: "ephemeral" };
    if (twoBreakpoints) b.messages[n - 3].content[0].cache_control = { type: "ephemeral" };
    return b;
  };
  for (const two of [false, true]) {
    const first = mkRolling(8, two);
    onRequest(first, { protocol: "anthropic", options });
    const rows = prunedRows(first);
    assert.ok(rows.length > 0, `two=${two}: rolling tail bypassed above watermark`);
    assert.deepEqual(first.messages[first.messages.length - 1].content[0].cache_control, { type: "ephemeral" },
      "tail cache_control block itself is preserved");
    const prefixEnd = rows[rows.length - 1] + 1;
    const prefix = JSON.stringify(first.messages.slice(0, prefixEnd));
    for (const turns of [9, 10]) {
      const next = mkRolling(turns, two);
      onRequest(next, { protocol: "anthropic", options });
      assert.equal(JSON.stringify(next.messages.slice(0, prefixEnd)), prefix,
        `two=${two}, turns=${turns}: settled pruned prefix stays byte-identical`);
    }
  }
});

test("rolling tail bypass keeps earlier explicit mid-history breakpoints protected and obeys tailCacheControl modes", () => {
  const mk = () => {
    const b = ladder(6);
    b.messages[b.messages.length - 1].content[0].cache_control = { type: "ephemeral" };
    return b;
  };
  // Explicit breakpoint on row 2 + rolling tail on last row: row 2 stays protected, later rows prune.
  const hybrid = mk();
  hybrid.messages[2].content[0].cache_control = { type: "ephemeral" };
  const midPrefix = wire(hybrid.messages.slice(0, 3));
  onRequest(hybrid, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 12000, targetBytes: 6000, minFieldBytes: 256 }, toolDedupe: false } });
  assert.equal(wire(hybrid.messages.slice(0, 3)), midPrefix, "explicit mid-history breakpoint still keeps 0..2 byte-identical");
  assert.ok(marks(hybrid) > 0, "rows after the mid-history breakpoint still prune");

  // tailCacheControl: "strict" restores strict 0..finalRow protection even above watermark.
  const strict = mk();
  const strictSnap = wire(strict);
  onRequest(strict, { protocol: "anthropic",
    options: { tailCacheControl: "strict", historyPrune: { triggerBytes: 12000, targetBytes: 6000, minFieldBytes: 256 }, toolDedupe: false } });
  assert.equal(wire(strict), strictSnap, "strict mode locks 0..finalRow");

  // tailCacheControl: "bypass" peels rolling tail even below triggerBytes (e.g. for snapshotFold).
  const readOut = "const a = 1;\n".repeat(80);
  const foldBelow = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/src/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", is_error: false, content: readOut }] },
      { role: "assistant", content: [{ type: "tool_use", id: "r2", name: "Read", input: { file_path: "/src/a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r2", is_error: false, content: readOut }] },
      { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: "ok", cache_control: { type: "ephemeral" } }] },
    ],
  };
  const foldDefault = clone(foldBelow);
  onRequest(foldDefault, { protocol: "anthropic", options: { historyPrune: { triggerBytes: 200000 } } });
  assert.equal(foldDefault.messages[2].content[0].content, readOut, "watermark default: small snapshot stays untouched under rolling tail");

  onRequest(foldBelow, { protocol: "anthropic", options: { tailCacheControl: "bypass", historyPrune: { triggerBytes: 200000 } } });
  assert.match(foldBelow.messages[2].content[0].content, /^\[stale snapshot: /, "bypass mode folds below triggerBytes");
});

test("history image omission still runs once the rolling tail is bypassed", () => {
  // A stateless client re-sends its full history and puts cache_control on the final row every turn.
  // Before this fix that single rolling breakpoint aborted the whole history-image policy, so the
  // tail bypass unlocked pruning but left every old image in the request.
  const IMG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xl1sAAAAASUVORK5CYII=";
  const image = () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: IMG } });
  const withImage = (text, tail) => ({ messages: [
    { role: "user", content: [{ type: "text", text: "look" }, image()] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "text", text }, ...(tail ? [image()] : [])] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "r1" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "text", text: "end", cache_control: { type: "ephemeral" } }] },
  ] });
  // waterfall under the watermark keeps the old image (documented default).
  const small = withImage("hi");
  onRequest(small, { protocol: "anthropic", options: { historyImageKeepTurns: 3 } });
  assert.equal(small.messages[0].content[1].type, "image", "below the watermark nothing is rewritten");

  // Above the watermark the rolling tail is bypassed, so the historical image may go.
  const big = withImage("x".repeat(240000), true);
  onRequest(big, { protocol: "anthropic", options: { historyImageKeepTurns: 1 } });
  assert.equal(big.messages[0].content[1].type, "text", "bypassed tail lets the old image be omitted");
  assert.ok(isHistory(big.messages[0].content[1].text), "and it is replaced by the history marker");
  assert.equal(big.messages[2].content[1].type, "text", "the second historical image is omitted too");
  assert.equal((JSON.stringify(big).match(/\[historical image omitted\]/g) || []).length, 2,
    "every image outside the retained tail is replaced, none left inline");
});
function isHistory(text) {
  return typeof text === "string" && text.startsWith("[historical image omitted]");
}

test("history image scan budget is spent oldest-first, keeping the shared prefix cache-stable", () => {
  // A stateless client re-sends its whole transcript each turn. With keep=1, an older turn's images are
  // omitted — but only as many as `scanMax` lets one request touch. Before the fix the budget was spent
  // newest-first, so each newly appended turn pushed it onto fresher rows: a placeholder from the prior
  // turn reappeared as an original, the shared history prefix diverged every turn (an upstream prompt
  // cache miss) and the body grew back. Oldest-first always omits the same oldest rows, so the prefix a
  // later turn shares with the previous one stays byte-identical (`scanMax` is still a hard cap).
  const seedImg = (seed) => ({ type: "image", source: {
    type: "base64", media_type: "image/png", data: Buffer.alloc(45000, seed & 0xff).toString("base64"),
  } });
  const text = (s) => ({ type: "text", text: s });
  const PER = 3;
  const turn = (t) => {
    const messages = [];
    for (let k = 1; k < t; k++) {
      const content = [text("turn " + k + " " + "z".repeat(150))];
      for (let j = 0; j < PER; j++) content.push(seedImg(k * 10 + j));
      messages.push({ role: "user", content });
      messages.push({ role: "assistant", content: "ok" });
    }
    const content = [text("turn " + t + " " + "z".repeat(150))];
    for (let j = 0; j < PER; j++) content.push(seedImg(t * 10 + j));
    messages.push({ role: "user", content });
    return { messages };
  };
  const options = { historyImageKeepTurns: 1, scanMax: 200000, cacheControl: "off", toolDedupe: false, historyPrune: false };
  let prevHistory = null, prevPlaceholders = 0;
  for (let t = 2; t <= 9; t++) {
    const body = turn(t);
    onRequest(body, { protocol: "anthropic", options });
    const history = body.messages.slice(0, -1);
    const placeholderCount = (JSON.stringify(history).match(/\[historical image omitted\]/g) || []).length;
    assert.ok(placeholderCount > 0, `turn ${t}: some history image is omitted`);
    assert.ok(placeholderCount >= prevPlaceholders, `turn ${t}: placeholder count never regresses`);
    if (prevHistory) {
      // The previous turn's history is a strict prefix of this turn's; it must be byte-identical, or the
      // upstream cache cannot hit and the request body rebounds.
      assert.equal(JSON.stringify(history.slice(0, prevHistory.length)), JSON.stringify(prevHistory),
        `turn ${t}: shared history prefix is byte-identical (no replaced image reverted)`);
    }
    prevHistory = history;
    prevPlaceholders = placeholderCount;
  }
});
test("history image scan budget is spent oldest-first, keeping the shared prefix cache-stable", () => {
  // A stateless client re-sends its whole transcript each turn. With keep=1, an older turn's images are
  // omitted — but only as many as `scanMax` lets one request touch. Before the fix the budget was spent
  // newest-first, so each newly appended turn pushed it onto fresher rows: a placeholder from the prior
  // turn reappeared as an original, the shared history prefix diverged every turn (an upstream prompt
  // cache miss) and the body grew back. Oldest-first always omits the same oldest rows, so the prefix a
  // later turn shares with the previous one stays byte-identical (`scanMax` is still a hard cap).
  const seedImg = (seed) => ({ type: "image", source: {
    type: "base64", media_type: "image/png", data: Buffer.alloc(45000, seed & 0xff).toString("base64"),
  } });
  const text = (s) => ({ type: "text", text: s });
  const PER = 3;
  const turn = (t) => {
    const messages = [];
    for (let k = 1; k < t; k++) {
      const content = [text("turn " + k + " " + "z".repeat(150))];
      for (let j = 0; j < PER; j++) content.push(seedImg(k * 10 + j));
      messages.push({ role: "user", content });
      messages.push({ role: "assistant", content: "ok" });
    }
    const content = [text("turn " + t + " " + "z".repeat(150))];
    for (let j = 0; j < PER; j++) content.push(seedImg(t * 10 + j));
    messages.push({ role: "user", content });
    return { messages };
  };
  const options = { historyImageKeepTurns: 1, scanMax: 200000, cacheControl: "off", toolDedupe: false, historyPrune: false };
  let prevHistory = null, prevPlaceholders = 0;
  for (let t = 2; t <= 9; t++) {
    const body = turn(t);
    onRequest(body, { protocol: "anthropic", options });
    const history = body.messages.slice(0, -1);
    const placeholderCount = (JSON.stringify(history).match(/\[historical image omitted\]/g) || []).length;
    assert.ok(placeholderCount > 0, `turn ${t}: some history image is omitted`);
    assert.ok(placeholderCount >= prevPlaceholders, `turn ${t}: placeholder count never regresses`);
    if (prevHistory) {
      // The previous turn's history is a strict prefix of this turn's; it must be byte-identical, or the
      // upstream cache cannot hit and the request body rebounds.
      assert.equal(JSON.stringify(history.slice(0, prevHistory.length)), JSON.stringify(prevHistory),
        `turn ${t}: shared history prefix is byte-identical (no replaced image reverted)`);
    }
    prevHistory = history;
    prevPlaceholders = placeholderCount;
  }
});
// The tail watermark's quantity (0.5.0): message UTF-8 bytes, not UTF-16 code units.
// ---------------------------------------------------------------------------

// The oracle: every string leaf under the message array, measured as the text itself (UTF-8 bytes,
// before JSON quoting). Buffer is the test's oracle only; the plugin must not need one.
function msgTextBytes(body, proto = "anthropic") {
  const rows = proto === "gemini" ? body.contents : proto === "responses" ? body.input : body.messages;
  let n = 0;
  const walk = (v) => {
    if (typeof v === "string") { n += Buffer.byteLength(v, "utf8"); return; }
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    for (const k in v) walk(v[k]);
  };
  walk(rows);
  return n;
}
const guardFor = (body, raw = {}, host = {}) => preparePrune(body, "anthropic", raw, host);
const OPTS = { triggerBytes: 1024, targetBytes: 512, minFieldBytes: 256 };

// Two historical turns (the older one prunable, the newest complete turn protected) plus a current
// turn whose result carries the rolling tail breakpoint. `old`/`newer` override the history text.
function rollingTail(text, extra = {}) {
  const old = extra.old === undefined ? "old result\n" + "y".repeat(2000) : extra.old;
  const newer = extra.newer === undefined ? "newer result\n" + "w".repeat(2000) : extra.newer;
  delete extra.old; delete extra.newer;
  return { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", is_error: false, content: old }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", is_error: false, content: newer }] },
    { role: "assistant", content: [{ type: "tool_use", id: "cur", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: text,
      cache_control: { type: "ephemeral" } }] },
  ], ...extra };
}

test("the tail watermark counts message text exactly, in UTF-8 bytes", () => {
  const emoji = "\u{1f600}".repeat(1000);          // 2000 code units, 4000 bytes
  const cjk = "结果".repeat(1500);                  // 3000 code units, 9000 bytes
  const escaped = "line\u0001tab\tquote\"back\\";
  const body = rollingTail("current");
  body.messages[0].content = [{ type: "text", text: emoji }, { type: "text", text: cjk },
    { type: "text", text: escaped }];
  assert.equal(guardFor(body, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes, msgTextBytes(body),
    "below the watermark the count is exact");
  // Neither the escaped form (12000 for the emoji) nor a code-unit count (2000) is the unit.
  assert.equal(Buffer.byteLength(emoji, "utf8"), 4000);
  assert.equal(Buffer.byteLength(cjk, "utf8"), 9000);
});

test("the tail watermark spans message text, tool arguments, image base64 and result text", () => {
  const arg = "参数".repeat(2000);      // 4000 code units -> 12000 bytes inside a JSON string
  const data = "ABCD".repeat(1500);    // 6000 ASCII base64 bytes
  const plain = guardFor(rollingTail("current"), OPTS, { tailWatermarkBytes: 1000000 }).msgBytes;
  const withArg = rollingTail("current");
  withArg.messages[1].content[0].input = { note: arg };
  assert.equal(guardFor(withArg, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes - plain,
    Buffer.byteLength(arg, "utf8"), "a JSON-string tool argument counts its own text bytes");
  const withImage = rollingTail("current");
  withImage.messages[2].content.push({ type: "image",
    source: { type: "base64", media_type: "image/png", data } });
  const delta = guardFor(withImage, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes - plain;
  assert.equal(delta, data.length + "base64".length + "image/png".length + "image".length,
    "base64 data and its inline block strings all count (no marker-character skip)");
});

test("the tail watermark excludes system, tools, object keys and JSON quoting overhead", () => {
  const plain = guardFor(rollingTail("current"), OPTS, { tailWatermarkBytes: 1000000 }).msgBytes;
  const withSections = rollingTail("current", {
    system: [{ type: "text", text: "S".repeat(40000) }],
    tools: [{ name: "bash", description: "D".repeat(40000), input_schema: {} }],
  });
  assert.equal(guardFor(withSections, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes, plain,
    "system and tools are outside the counted array");
  // A 5000-byte key and a 1-byte key over the same value count identically: keys are not text.
  const longKey = rollingTail("current"), shortKey = rollingTail("current");
  const longField = { ["k".repeat(5000)]: "v" };
  longKey.messages.push({ role: "user", content: [longField] });
  shortKey.messages.push({ role: "user", content: [{ k: "v" }] });
  assert.equal(guardFor(longKey, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes,
    guardFor(shortKey, OPTS, { tailWatermarkBytes: 1000000 }).msgBytes, "a long key adds no bytes");
});

test("the tail watermark saturates at its threshold so the hot path stops counting early", () => {
  const body = rollingTail("x".repeat(100));
  body.messages[2].content[0].content = "z".repeat(400000);
  const g = guardFor(body, OPTS, { tailWatermarkBytes: 5000 });
  assert.equal(g.msgBytes, 5000, "counting stops at the threshold, never over it");
  assert.equal(g.tailBypassed, true, "and the same decision follows: the tail is peeled");
  assert.ok(g.protectedThroughRow < 6, "the rolling tail row is no longer protected");
  assert.equal(guardFor(body, { ...OPTS, tailCacheControl: "bypass" }, {}).msgBytes, 0,
    "bypass mode never reads the count, so it does not pay for one");
});

test("tailWatermarkBytes defaults to triggerBytes and is clamped to 1 KiB - 16 MiB", () => {
  const body = rollingTail("current");
  const small = msgTextBytes(body);
  assert.ok(small > 1024, "the fixture's message text is over 1 KiB");
  // Default = triggerBytes: a high trigger keeps the tail even though the text passes 1 KiB.
  assert.equal(guardFor(body, { ...OPTS, triggerBytes: 200000, targetBytes: 0 }, {}).tailBypassed,
    false, "default watermark is the trigger, so a high trigger keeps the tail");
  // Reaching the default: the same text against a 1024-byte trigger peels.
  assert.equal(guardFor(body, OPTS, {}).tailBypassed, true, "and a 1024 trigger is reached by that text");
  assert.equal(guardFor(body, OPTS, { tailWatermarkBytes: 100000 }).tailBypassed, false,
    "an explicit larger watermark keeps the tail");
  // A below-range value falls back to the 1024 floor; a non-integer does too.
  assert.equal(guardFor(body, { ...OPTS, triggerBytes: 200000, targetBytes: 0 }, { tailWatermarkBytes: 1 })
    .tailBypassed, false, "a below-range watermark falls back to triggerBytes, not to 1");
  assert.equal(guardFor(body, { ...OPTS, triggerBytes: 200000, targetBytes: 0 }, { tailWatermarkBytes: Infinity })
    .tailBypassed, false, "a non-integer watermark falls back to triggerBytes");
});

test("a rolling tail over CJK/emoji peels on UTF-8 bytes, not on a code-unit threshold", () => {
  const opts = { historyPrune: OPTS, toolDedupe: false };
  const peel = (text, host) => {
    const work = clone(rollingTail(text));
    onRequest(work, { protocol: "anthropic", options: { ...opts, ...host } });
    return marks(work);
  };
  // Both totals of the same request: UTF-8 bytes (the documented unit) and UTF-16 code units (what
  // 0.5.0 counted before this fix). Non-ASCII text makes the second strictly smaller.
  const totals = (text) => {
    const body = rollingTail(text);
    let u8 = 0, u16 = 0;
    const walk = (v) => {
      if (typeof v === "string") { u8 += Buffer.byteLength(v, "utf8"); u16 += v.length; return; }
      if (!v || typeof v !== "object") return;
      for (const k in v) walk(v[k]);
    };
    walk(body.messages);
    return { u8, u16 };
  };
  assert.ok(peel("plain", { tailWatermarkBytes: 1 }) > 0, "a peeled tail lets the older turn prune");
  for (const text of ["结果".repeat(1500), "\u{1f600}".repeat(1000)]) {
    const { u8, u16 } = totals(text);
    assert.ok(u16 < u8, "non-ASCII text has fewer code units than bytes");
    // A threshold strictly between the two counts is exactly the case the old count got wrong.
    const between = Math.floor((u16 + u8) / 2);
    assert.ok(peel(text, { tailWatermarkBytes: between }) > 0,
      `${between} bytes are between ${u16} code units and ${u8} bytes: the UTF-8 total reaches it`);
    assert.ok(peel(text, { tailWatermarkBytes: u8 }) > 0, "at the exact UTF-8 total it is reached");
    assert.ok(peel(text, { tailWatermarkBytes: u8 - 1 }) > 0, "one byte lower and it is over");
    assert.equal(peel(text, { tailWatermarkBytes: u8 + 1 }), 0, "one byte higher and the tail is kept");
  }
});

test("utf8Bytes counts text bytes (not code units, not JSON escapes) and honours its stopping point", async () => {
  const { utf8Bytes } = await import(pathToFileURL(path.resolve(__dirname, "..", "squeeze.text.js")).href);
  const cases = ["", "abc", "a\u007fb", "é", "结果", "\u{1f600}", "a\u{1f600}b", "\u{1f600}结果",
    "line\n\ttab\"quote\\back"];
  for (const s of cases) {
    assert.equal(utf8Bytes(s), Buffer.byteLength(s, "utf8"), JSON.stringify(s) + " matches Buffer");
    assert.equal(utf8Bytes(s, Infinity), Buffer.byteLength(s, "utf8"));
  }
  // An unpaired surrogate is 3 bytes on its own, the same rule the tool-result totals use.
  assert.equal(utf8Bytes("\ud83d"), 3, "a lone high surrogate");
  assert.equal(utf8Bytes("\ude00"), 3, "a lone low surrogate");
  assert.equal(utf8Bytes("a\ud83db"), 5, "a lone high surrogate between ASCII");
  // Saturating: never over the stopping point, and equal to it once reached.
  const long = "x".repeat(1000);
  assert.equal(utf8Bytes(long, 10), 10, "stops at the room given");
  assert.equal(utf8Bytes(long, 2000), 1000, "below the room it returns the exact count");
  assert.equal(utf8Bytes("\u{1f600}".repeat(10), 7), 7, "a 4-byte step saturates to the room, not past it");
  assert.equal(utf8Bytes("结果".repeat(10), 5), 5, "a 3-byte step saturates to the room");
});
