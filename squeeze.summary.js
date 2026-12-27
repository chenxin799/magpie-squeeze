// squeeze.summary.js — LLM summarization compression (L2).
//
// The only stage that can cap absolute context growth: every deterministic stage only
// deletes repeats and stale content, so a session whose turns keep adding new tool output
// still grows (59k → 69k across the 8-turn fixture even at 67.70% saved). Summarization
// replaces the oldest history span with one short summary checkpoint, so the request stops
// growing past the window instead of merely growing more slowly.
//
// Host reality (verified against this repo — no host model call exists to discover):
//   - The middleware runs in moejs and is SYNCHRONOUS: no timers, no fs, no fetch. It
//     physically cannot call a model, so it never imports this module.
//   - The Bun hook (`squeeze.hooks.js`) is async, has fs, `ctx.session` and `ctx.signal`,
//     and already mutates the body in place before the middleware runs. The hook is the
//     only place a summary call can live. `runSummarization(body, ctx)` is the entry the
//     hook calls (and `scripts/replay.mjs --summarize-stub` calls for measurement).
//   - No Magpie host API offers a model call: no `ctx.llm`, no gateway endpoint, no
//     credentials anywhere in the repo. The summarizer is therefore injectable, in this
//     order: `ctx.summarize` (a host-provided async function), `summarize.module` (a JS
//     file exporting `summarize`, dynamic-imported by the Bun hook), `summarize.endpoint`
//     (an OpenAI-compatible chat-completions URL, operator-supplied, with operator-supplied
//     headers for auth). With none configured the stage is a no-op. Default: OFF.
//
// Design constraints (borrowed from dsh-argp, deep-dive report §2.5–2.6, §3.3 P9):
//   - Summarize prose ONLY inside a compaction transaction, double-gated: prose share
//     >= 50% of the window AND context >= 80% of the window. Both gates must pass.
//   - The summary call reuses the EXACT live request prefix: the prompt is the live body
//     (cloned) with the instruction appended as the final user message — never a rebuilt
//     transcript (dsh-argp measured 98.8% cache hit reusing the live prefix vs 0% rebuilt).
//   - An empty / failed / too-long summary keeps the original: the live body is never
//     touched until the summary has validated, and the span replace is a single splice
//     (paired prune+replace), so a failure leaves the request byte-identical. The hook's
//     P1 snapshot/restore covers a throw on top of that.
//   - Provenance: the instruction requires every load-bearing claim to carry its source
//     ([source: tool output] / [source: user words] / [source: own inference]), never to
//     invent one, and never to upgrade/downgrade confidence because evidence was elided.
//     The checkpoint header records the span covered and whether the originals are in the
//     recall log; the span's originals were logged by the hook before summarization ran.
//
// Pure JS only (no Node/Bun APIs): imported by the Bun hook and by Node tests. The only
// runtime capability it needs is setTimeout, for the summarizer deadline — it never runs
// in moejs (the middleware is sync and never imports it).

import { cloneBody, isChatResultRow, geminiEnvelopeFailed, signed, visitText } from "./squeeze.text.js";
import { allowWrite } from "./squeeze.images.js";
import { labelFor, resolveRecallOptions, spanRecallCoverage } from "./squeeze.recall.js";

export const SUMMARY_MARKER = "[squeeze summary";
export const SUMMARY_EMPTY = "EMPTY";

// Chars-per-token estimate for the window default only (dsh-argp calibrates 3.5 non-CJK /
// 1.7 CJK on Qwen; this plugin measures chars, so the default window is 1,048,576 chars,
// ~256k tokens at ~4 chars/token). The operator should set `windowChars` from their
// model's real window; the gates are ratios, so a wrong window only moves when they fire.
export const SUMMARY_DEFAULTS = {
  enabled: false, // off unless a summarizer is configured — no model is reachable by default
  windowChars: 1048576,
  contextRatio: 0.8, // context >= 80% of window
  proseRatio: 0.5, // prose >= 50% of window
  maxSummaryChars: 4096,
  minSpanChars: 20000, // a span smaller than this is not worth a model call
  retainTurns: 1, // keep the last complete turn + the current turn verbatim
  timeoutMs: 60000, // own deadline, separate from the hook's 2500 ms image deadline:
  // a real summary call takes seconds; bounding it by the image deadline would abort
  // every call. The gates ensure it fires rarely (only past 80% of the window).
};

function clampInt(v, fallback, min, max) {
  return Number.isSafeInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

function clampRatio(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}

export function resolveSummarizeOptions(value) {
  if (value === true) return { ...SUMMARY_DEFAULTS, enabled: true };
  if (value === false || value === undefined || value === null) return { ...SUMMARY_DEFAULTS };
  if (typeof value !== "object") return { ...SUMMARY_DEFAULTS };
  const out = { ...SUMMARY_DEFAULTS, enabled: value.enabled === true };
  out.windowChars = clampInt(value.windowChars, SUMMARY_DEFAULTS.windowChars, 1024, 64 * 1024 * 1024);
  out.contextRatio = clampRatio(value.contextRatio, SUMMARY_DEFAULTS.contextRatio);
  out.proseRatio = clampRatio(value.proseRatio, SUMMARY_DEFAULTS.proseRatio);
  out.maxSummaryChars = clampInt(value.maxSummaryChars, SUMMARY_DEFAULTS.maxSummaryChars, 256, 1024 * 1024);
  out.minSpanChars = clampInt(value.minSpanChars, SUMMARY_DEFAULTS.minSpanChars, 0, 64 * 1024 * 1024);
  out.retainTurns = clampInt(value.retainTurns, SUMMARY_DEFAULTS.retainTurns, 1, 64);
  out.timeoutMs = clampInt(value.timeoutMs, SUMMARY_DEFAULTS.timeoutMs, 1000, 600000);
  if (typeof value.endpoint === "string" && value.endpoint.trim()) out.endpoint = value.endpoint.trim();
  if (typeof value.model === "string" && value.model.trim()) out.model = value.model.trim();
  if (typeof value.module === "string" && value.module.trim()) out.module = value.module.trim();
  if (value.headers && typeof value.headers === "object" && !Array.isArray(value.headers)) {
    out.headers = value.headers;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Measuring and gating
// ---------------------------------------------------------------------------

export function rowsOf(body, proto) {
  if (!body || typeof body !== "object") return null;
  if (proto === "responses") return Array.isArray(body.input) ? body.input : null;
  if (proto === "gemini") return Array.isArray(body.contents) ? body.contents : null;
  return Array.isArray(body.messages) ? body.messages : null;
}

function rowRole(row, proto) {
  if (!row || typeof row !== "object") return null;
  if (proto === "responses") return row.type === "message" ? row.role : null;
  return typeof row.role === "string" ? row.role : null;
}

// System-like instruction rows: `system` on every protocol, plus `developer`, which some
// providers treat as system-like instructions (chat/responses). Both are fixed overhead
// that no summary may delete, move, or count as compactable context — treat them
// identically everywhere in the summary path (span start/cap, the protected-only-span
// rule, and the applySummary guard below).
function isProtectedRow(row, proto) {
  const role = rowRole(row, proto);
  return role === "system" || role === "developer";
}

function isUserRow(row, proto) {
  if (rowRole(row, proto) !== "user") return false;
  // A tool-result row is not a turn boundary: in anthropic it carries role "user" with a
  // tool_result block, in gemini a functionResponse part.
  if (proto === "anthropic" && Array.isArray(row.content)) {
    for (const b of row.content) {
      if (b && typeof b === "object" && b.type === "tool_result") return false;
    }
  }
  if (proto === "gemini" && Array.isArray(row.parts)) {
    for (const p of row.parts) {
      if (p && typeof p === "object" && (p.functionResponse != null || p.function_response != null)) return false;
    }
  }
  return true;
}

function rowHasToolUse(row, proto) {
  if (!row || typeof row !== "object") return false;
  if (proto === "anthropic" && Array.isArray(row.content)) {
    return row.content.some((b) => b && typeof b === "object" && b.type === "tool_use");
  }
  if (proto === "chat" && Array.isArray(row.tool_calls) && row.tool_calls.length) return true;
  if (proto === "chat" && row.function_call) return true;
  if (proto === "responses" && (row.type === "function_call" || row.type === "custom_tool_call")) return true;
  if (proto === "gemini" && Array.isArray(row.parts)) {
    return row.parts.some((p) => p && typeof p === "object"
      && (p.functionCall != null || p.function_call != null));
  }
  return false;
}

function isToolResultRow(row, proto) {
  if (!row || typeof row !== "object") return false;
  if (proto === "anthropic" && Array.isArray(row.content)) {
    return row.content.some((b) => b && typeof b === "object" && b.type === "tool_result");
  }
  if (proto === "chat") return row.role === "tool";
  if (proto === "responses") {
    return row.type === "function_call_output" || row.type === "custom_tool_call_output";
  }
  if (proto === "gemini" && Array.isArray(row.parts)) {
    return row.parts.some((p) => p && typeof p === "object"
      && (p.functionResponse != null || p.function_response != null));
  }
  return false;
}

// Turn boundaries: a genuine user prompt starts a turn, and so does a tool call that
// follows a tool result (or a user prompt) — a new assistant response after the previous
// tool results came back. The second rule matters for agent sessions: the fixture has a
// single user prompt followed by many tool-call cycles, and without it the whole session
// is one "turn" and nothing is ever old enough to summarize. A tool call that follows
// assistant prose (the same response's tool phase) is NOT a new boundary.
function turnBoundaries(rows, proto, firstCheckpointRow) {
  const boundaries = [];
  for (let i = 0; i < rows.length; i++) {
    if (i === firstCheckpointRow) continue; // a checkpoint is not a turn boundary
    const row = rows[i];
    if (isUserRow(row, proto)) { boundaries.push(i); continue; }
    if (rowHasToolUse(row, proto) && i > 0
      && (isUserRow(rows[i - 1], proto) || isToolResultRow(rows[i - 1], proto))) {
      boundaries.push(i);
    }
  }
  return boundaries;
}

function rowText(row, proto) {
  let text = "";
  visitText(row, proto, { left: 1000000 }, (obj, key) => { text += obj[key]; });
  return text;
}

function rowHasSigned(row, proto) {
  if (signed(row)) return true;
  if (!row || typeof row !== "object") return false;
  const content = row.content;
  if (Array.isArray(content)) {
    for (const b of content) if (b && typeof b === "object" && signed(b)) return true;
  }
  if (Array.isArray(row.parts)) {
    for (const p of row.parts) if (p && typeof p === "object" && signed(p)) return true;
  }
  return false;
}

// `is_error` as every protocol here means it: absent is a success, an explicit `false` is a
// success, and anything else — `true`, a number, a string, any other truthy value a host might
// send — is an error. This is the same rule squeeze.prune.protocol.js applies to the field
// (`v !== false` is a failure) and the one the anthropic branch below already used; comparing
// with `=== true` instead silently let `1` and `"true"` through as successes.
function isErrorFlag(value) {
  return value !== undefined && value !== false;
}

// Whether a row carries an error result. The recall enumerator never logs these
// (squeeze.text.js visitText skips them), so the span must never delete one: a span that
// swallowed an error would destroy text the log holds no original of, and the checkpoint would
// still claim the originals are recoverable. Anthropic marks it `is_error`, the chat prototype
// marks it on the tool row / the Gemini response envelope, and the Responses protocol uses
// `is_error` or a non-"completed" status — the same shapes collectRecallEntries and
// squeeze.snapshots.js treat as failures. All three `is_error` branches use the same value rule;
// the responses `status` check has no chat counterpart, since a `status` on a chat row is an
// unrelated payload field there and reading it as a failure would stop spans that are fine.
function rowHasErrorResult(row, proto) {
  if (!row || typeof row !== "object") return false;
  if (proto === "anthropic") {
    if (!Array.isArray(row.content)) return false;
    for (const b of row.content) {
      if (b && typeof b === "object" && b.type === "tool_result" && isErrorFlag(b.is_error)) return true;
    }
    return false;
  }
  if (proto === "chat") return isChatResultRow(row) && isErrorFlag(row.is_error);
  if (proto === "responses") {
    if (row.type !== "function_call_output" && row.type !== "custom_tool_call_output") return false;
    return isErrorFlag(row.is_error) || (row.status !== undefined && row.status !== "completed");
  }
  if (proto === "gemini" && Array.isArray(row.parts)) {
    for (const p of row.parts) {
      if (!p || typeof p !== "object") continue;
      const fn = p.functionResponse != null ? p.functionResponse : p.function_response;
      if (fn && fn.response && typeof fn.response === "object" && geminiEnvelopeFailed(fn.response)) return true;
    }
  }
  return false;
}

// JSON wire bytes of one value: what it costs to serialize inside the request (quotes included),
// so two forms of the same row can be compared on the bytes that actually go out instead of on
// character counts that ignore escaping. Surrogates are encoded as UTF-8 does (a valid pair as 4
// bytes, an unpaired half as 3), and no Buffer is used — this module stays pure JS.
function jsonWireBytes(value) {
  const json = JSON.stringify(value);
  if (typeof json !== "string") return Infinity;
  let n = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < json.length ? json.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; }
      else n += 3;
    } else n += 3;
  }
  return n;
}

// Measure the live request: context chars (all message text except system/developer rows,
// which are fixed overhead and never compactable), split into prose (user/assistant text) and
// tool-result text. visitText already skips signed blocks and anthropic error results, so
// the measure is an estimate — documented, and the gates only use it to decide whether to
// spend a model call, never to rewrite anything.
export function measureRequest(body, proto) {
  const rows = rowsOf(body, proto);
  const measure = { rows: rows || [], rowChars: [], proseChars: 0, toolChars: 0, contextChars: 0,
    firstCheckpointRow: -1, boundaries: [] };
  if (!rows) return measure;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    let prose = 0, tool = 0;
    if (!isProtectedRow(row, proto)) {
      visitText(row, proto, { left: 1000000 }, (obj, key, isTool) => {
        const n = typeof obj[key] === "string" ? obj[key].length : 0;
        if (isTool) tool += n; else prose += n;
      });
    }
    measure.rowChars.push(prose + tool);
    measure.proseChars += prose;
    measure.toolChars += tool;
    if (measure.firstCheckpointRow < 0 && rowText(row, proto).startsWith(SUMMARY_MARKER)) {
      measure.firstCheckpointRow = i;
    }
  }
  measure.contextChars = measure.proseChars + measure.toolChars;
  // Turn boundaries need firstCheckpointRow, so they are computed after the walk.
  measure.boundaries = turnBoundaries(rows, proto, measure.firstCheckpointRow);
  return measure;
}

export function evaluateGates(body, proto, opts) {
  const measure = measureRequest(body, proto);
  const contextLine = Math.round(opts.windowChars * opts.contextRatio);
  const proseLine = Math.round(opts.windowChars * opts.proseRatio);
  const contextPass = measure.contextChars >= contextLine;
  const prosePass = measure.proseChars >= proseLine;
  return {
    pass: contextPass && prosePass,
    reason: !contextPass ? "context-below-line" : !prosePass ? "prose-below-line" : "ok",
    contextChars: measure.contextChars,
    proseChars: measure.proseChars,
    toolChars: measure.toolChars,
    windowChars: opts.windowChars,
    contextLine,
    proseLine,
    measure,
  };
}

// The span is the oldest history: rows [start, end). The retained tail starts at the turn
// boundary that begins the retainTurns-th-from-last turn (retainTurns=1 keeps the last
// complete turn + the current turn). The span starts AFTER any leading system/developer rows and
// stops before the first existing summary checkpoint (never summarize a summary), before
// the first signed row (never replace protected content), before the first error result (its
// text is never in the recall log), and before any system/developer row anywhere in the
// candidate span — for the chat protocol the system prompt is
// messages[0], so a span starting at row 0 would delete it; anthropic / responses /
// gemini keep system in a separate field, but a role:"system" or role:"developer" row is
// protected on every protocol. Returns null when there is nothing safe and large enough to
// summarize — including when the only candidate span would consist of system/developer rows.
export function selectSpan(body, proto, opts, measure) {
  const m = measure || measureRequest(body, proto);
  const rows = m.rows;
  if (!rows || !rows.length) return null;
  let start = 0;
  while (start < rows.length && isProtectedRow(rows[start], proto)) start++;
  const boundaries = m.boundaries;
  if (boundaries.length <= opts.retainTurns) return null;
  let end = boundaries[boundaries.length - 1 - opts.retainTurns];
  if (m.firstCheckpointRow >= 0) end = Math.min(end, m.firstCheckpointRow);
  for (let i = start; i < end; i++) {
    if (rowHasSigned(rows[i], proto)) { end = i; break; }
  }
  for (let i = start; i < end; i++) {
    if (isProtectedRow(rows[i], proto)) { end = i; break; }
  }
  // An error result ends the span where it begins, exactly like a signed row: its text is never
  // in the recall log, so deleting it would be a loss the checkpoint's "originals kept" header
  // denies. The rows before it are still summarized; the error and everything after stay verbatim.
  for (let i = start; i < end; i++) {
    if (rowHasErrorResult(rows[i], proto)) { end = i; break; }
  }
  // The same rule, applied to the LOG rather than to a second opinion about it: a row whose tool
  // text the enumerator did not accept (under minLogChars, already marked, over the scan budget, or
  // a shape the enumerator cannot reach) is text the log does not hold. The span ends before it.
  if (end > start) {
    const coverage = spanRecallCoverage(body, proto, { recall: true }, { start, end });
    if (!coverage.ok && Number.isSafeInteger(coverage.row) && coverage.row < end) {
      end = Math.max(start, coverage.row);
    }
  }
  if (end <= start) return null;
  let spanChars = 0;
  for (let i = start; i < end; i++) spanChars += m.rowChars[i] || 0;
  if (spanChars < opts.minSpanChars) return null;
  return { start, end, spanChars };
}

// ---------------------------------------------------------------------------
// Prompt assembly — the exact live prefix, never a rebuilt transcript
// ---------------------------------------------------------------------------

export const SUMMARY_INSTRUCTION = (maxChars) => "You are compressing an agent's conversation "
  + "history into a handoff summary so the session can continue past the context limit. "
  + "Summarize ONLY the history above (everything before this instruction). Preserve, in order: "
  + "progress and decisions made; constraints and preferences stated by the user; remaining work; "
  + "critical data (file paths, identifiers, exact values, error codes) needed to continue. "
  + "For every load-bearing claim, state its source inline as [source: tool output], "
  + "[source: user words], or [source: own inference]. Never invent a source. Never raise or "
  + "lower confidence because evidence was elided; if the evidence is not visible, say so. "
  + "Do not repeat the history verbatim; compress aggressively. Keep the summary under "
  + maxChars + " characters. If the history contains nothing worth preserving, reply with "
  + "exactly: " + SUMMARY_EMPTY;

export function checkpointRow(proto, text) {
  if (proto === "responses") {
    return { type: "message", role: "user", content: [{ type: "input_text", text }] };
  }
  if (proto === "gemini") return { role: "user", parts: [{ text }] };
  return { role: "user", content: text };
}

// The prompt is the live body (cloned, so the live request is untouched) with the
// instruction appended as the final user message. Because the clone is the request as the
// client sent it, the provider sees the same prefix it already has cached — the summary
// call itself reuses the cache instead of paying a full prefill for a rebuilt transcript.
export function buildPromptWithLimit(body, proto, maxSummaryChars) {
  const promptBody = cloneBody(body);
  const rows = rowsOf(promptBody, proto);
  if (!rows) return null;
  rows.push(checkpointRow(proto, SUMMARY_INSTRUCTION(maxSummaryChars)));
  return promptBody;
}

// The header states what was VERIFIED, not what was configured. `recallOn` alone used to decide
// the wording, so a request with recall on but a span row the log never held printed "originals
// kept in the local recall log" over a deletion nothing could undo. `covered` is the answer from
// spanRecallCoverage for the span actually spliced: only that earns "kept".
export function buildCheckpointText(summaryText, info) {
  const covered = info && info.covered === true;
  const kept = covered
    ? "originals kept in the local recall log"
    : info && info.recallOn === false
      ? "originals NOT retained (recall is off)"
      : "originals NOT retained (this span's tool text is not in the recall log)";
  const start = info && Number.isSafeInteger(info.spanStart) ? info.spanStart : 0;
  return SUMMARY_MARKER + ": rows " + start + ".." + (info.spanEnd - 1) + " replaced ("
    + info.spanChars + " chars -> " + summaryText.length + " chars); " + kept
    + "; load-bearing claims in the summary carry their [source: ...]]\n\n" + summaryText;
}

export function buildCheckpointRow(proto, summaryText, info) {
  return checkpointRow(proto, buildCheckpointText(summaryText, info));
}

// A summary is usable only if it is non-empty, actually shorter than the span it replaces,
// and within the configured cap. Anything else — empty, EMPTY sentinel, too long, not a
// string — is rejected and the original is kept.
export function validateSummary(text, spanChars, opts) {
  if (typeof text !== "string") return { ok: false, reason: "not-a-string" };
  const trimmed = text.trim();
  if (!trimmed || trimmed === SUMMARY_EMPTY) return { ok: false, reason: "empty" };
  if (trimmed.length >= spanChars) return { ok: false, reason: "not-shorter" };
  if (trimmed.length > opts.maxSummaryChars) return { ok: false, reason: "too-long" };
  return { ok: true, text: trimmed };
}

// The transaction unit: one splice replaces the span with the single checkpoint row.
// Nothing before this point has touched the live body, so a failure anywhere above leaves
// the request byte-identical. The splice starts at span.start — after any leading
// system/developer rows — and this function itself refuses a span containing a system or
// developer row, so no caller can delete a system prompt or developer instructions
// through it even with a hand-built span. It refuses a span containing an error result for
// the same reason: its text is never in the recall log, so the splice would be a loss the
// checkpoint header denies. selectSpan already stops there; this keeps the guard at the
// write itself, whichever caller built the span.
export function applySummary(body, proto, span, checkpoint, beforeWrite) {
  const rows = rowsOf(body, proto);
  if (!rows || !span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)
    || span.start < 0 || span.end <= span.start || span.end > rows.length) return false;
  for (let i = span.start; i < span.end; i++) {
    if (isProtectedRow(rows[i], proto)) return false;
    if (rowHasErrorResult(rows[i], proto)) return false;
  }
  if (!spanRecallCoverage(body, proto, { recall: true }, span).ok) return false;
  if (!allowWrite(beforeWrite)) return false;
  rows.splice(span.start, span.end - span.start, checkpoint);
  return true;
}

// ---------------------------------------------------------------------------
// Summarizer backends (injection points — no credentials are ever invented here)
// ---------------------------------------------------------------------------

// OpenAI-compatible chat-completions endpoint, operator-supplied. Auth only via
// operator-supplied `headers` (e.g. an Authorization header the operator adds to their own
// plugins.json); nothing is defaulted. Only chat/anthropic-shaped bodies (a `messages`
// array) are supported — responses/gemini bodies throw, which fails closed.
export function httpChatSummarizer(config) {
  const endpoint = config && config.endpoint;
  const model = (config && config.model) || "summarizer";
  const headers = (config && config.headers) || {};
  return async (promptBody, { signal } = {}) => {
    const fetchFn = globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("summarize: fetch is unavailable in this runtime");
    }
    if (!promptBody || !Array.isArray(promptBody.messages)) {
      throw new Error("summarize: HTTP adapter needs a messages array (chat/anthropic protocols)");
    }
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages: promptBody.messages, stream: false }),
      signal,
    });
    if (!res.ok) throw new Error("summarize: endpoint HTTP " + res.status);
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      && data.choices[0].message.content;
    if (typeof content !== "string") throw new Error("summarize: endpoint returned no text");
    return content;
  };
}

// A JS module the operator writes, exporting `summarize(promptBody, { signal })`. This is
// the credential-free wiring path: the module calls whatever model the operator already has
// (their own gateway, CLI, or provider client) and this plugin never sees a key.
export async function loadModuleSummarizer(specifier) {
  const mod = await import(specifier);
  const fn = mod && typeof mod.summarize === "function" ? mod.summarize
    : (typeof mod.default === "function" ? mod.default : null);
  if (!fn) throw new Error("summarize: module must export a summarize function");
  return fn;
}

async function resolveSummarizer(ctx, opts) {
  if (!opts.enabled) return null;
  if (ctx && typeof ctx.summarize === "function") return ctx.summarize;
  if (opts.module) return loadModuleSummarizer(opts.module);
  if (opts.endpoint) return httpChatSummarizer(opts);
  return null;
}

async function callWithTimeout(fn, promptBody, ms, parentSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  // The summarizer may ignore the signal (a stub that never settles, a client that does
  // not watch it), so the timeout must reject on its own — awaiting the call alone would
  // hang forever on a non-cooperative summarizer.
  let rejectAborted;
  const aborted = new Promise((_, reject) => { rejectAborted = reject; });
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
    const err = new Error("summarize: timed out after " + ms + " ms");
    err.code = "timeout";
    rejectAborted(err);
  }, ms);
  const onParentAbort = () => {
    ctrl.abort();
    const err = new Error("summarize: cancelled");
    err.code = "cancelled";
    rejectAborted(err);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      throw new Error("summarize: cancelled");
    } else if (typeof parentSignal.addEventListener === "function") {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  try {
    return await Promise.race([fn(promptBody, { signal: ctrl.signal }), aborted]);
  } catch (e) {
    if (parentSignal && parentSignal.aborted) {
      const err = new Error("summarize: cancelled");
      err.code = "cancelled";
      throw err;
    }
    if (timedOut || (e && e.name === "AbortError")) {
      const err = new Error("summarize: timed out after " + ms + " ms");
      err.code = "timeout";
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (parentSignal && typeof parentSignal.removeEventListener === "function") {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

// The async entry: the Bun hook calls this before the middleware runs; replay calls it
// with a stub summarizer for measurement. Never throws and never mutates `body` on any
// failure path — the splice happens only after the summary has validated.
export async function runSummarization(body, ctx, beforeWrite) {
  const fail = (reason, extra) => ({ applied: false, reason, ...(extra || {}) });
  try {
    if (!body || typeof body !== "object" || !ctx || typeof ctx !== "object") return fail("no-body");
    // A top-level cache_control passes the whole request through unchanged downstream;
    // summarizing it would rewrite exactly the prefix the breakpoint protects.
    if (body.cache_control != null) return fail("protected");
    const opts = resolveSummarizeOptions(ctx.options && ctx.options.summarize);
    const fn = await resolveSummarizer(ctx, opts);
    if (!fn) return fail(opts.enabled ? "no-summarizer" : "disabled", { enabled: opts.enabled });
    const gates = evaluateGates(body, ctx.protocol, opts);
    if (!gates.pass) return fail("gates", { gates });
    const span = selectSpan(body, ctx.protocol, opts, gates.measure);
    if (!span) return fail("no-span", { gates });
    const promptBody = buildPromptWithLimit(body, ctx.protocol, opts.maxSummaryChars);
    if (!promptBody) return fail("no-rows", { gates });
    const text = await callWithTimeout(fn, promptBody, opts.timeoutMs, ctx.signal);
    const check = validateSummary(text, span.spanChars, opts);
    if (!check.ok) return fail("invalid-summary", { gates, span, detail: check.reason });
    const summaryText = check.text;
    const recallOn = resolveRecallOptions(ctx.options && ctx.options.recall).enabled;
    // A span the log does not cover can only be spliced with an honest "NOT retained" header.
    // selectSpan already stops at the first uncovered row, so this is normally true; it is
    // computed here because the header must describe THIS span, not the intent to log. With recall
    // off nothing was logged at all, so "kept" would be false however the span looks.
    const covered = recallOn
      && spanRecallCoverage(body, ctx.protocol, { recall: true }, span).ok;
    const checkpoint = buildCheckpointRow(ctx.protocol, summaryText,
      { spanStart: span.start, spanEnd: span.end, spanChars: span.spanChars, recallOn, covered });
    // The char comparison above is not the decision that matters: what goes out is the checkpoint
    // ROW (a marker header plus the summary, escaped again inside the JSON), and what it replaces
    // is the span's rows as they are serialized now. Near `minSpanChars` the header alone can
    // outweigh the summary, so the request would grow — the one promise this stage makes is that
    // it caps growth, so a checkpoint that is not strictly smaller on the wire is refused and the
    // body is left byte-identical. Only the splice point is measured: the rows before and after
    // the span are untouched and cancel out of the comparison.
    const spanRows = rowsOf(body, ctx.protocol);
    const removed = spanRows && spanRows.slice(span.start, span.end);
    if (!Array.isArray(removed)) return fail("not-shorter", { gates, span, detail: "span-missing" });
    const removedBytes = jsonWireBytes(removed);
    const checkpointBytes = jsonWireBytes([checkpoint]);
    if (!(checkpointBytes < removedBytes)) {
      return fail("not-shorter", { gates, span, detail: "wire" });
    }
    if (!applySummary(body, ctx.protocol, span, checkpoint, beforeWrite)) {
      return fail("apply-failed", { gates, span });
    }
    return {
      applied: true,
      reason: "ok",
      savedChars: span.spanChars - summaryText.length,
      spanStart: span.start,
      spanRows: span.end - span.start,
      spanChars: span.spanChars,
      summaryChars: summaryText.length,
      summaryText,
      summaryLabel: labelFor({ text: summaryText, tool: "summarize" }),
      gates,
    };
  } catch (e) {
    if (ctx && ctx.signal && ctx.signal.aborted) return fail("cancelled");
    if (e && e.code === "timeout") return fail("timeout", { error: e.message });
    return fail("error", { error: e && e.message ? e.message : String(e) });
  }
}
