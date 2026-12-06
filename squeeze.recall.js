// squeeze.recall.js — reversible pruning: labels, hashing, and the candidate enumerator.
// Pure JS only (no Node/Bun APIs): imported by the moejs middleware, the Bun hook, and Node
// tests alike. The disk store lives in squeeze.recall.store.js (Node/Bun only).
//
// Idea (borrowed from dsh-argp, see the deep-dive report §3.3 P1): pruning is a rendering, not
// a deletion. Every pruned original is stored verbatim in an append-only sidecar log keyed by a
// stable label; the stub that replaces it in the outbound request carries that label, so the
// original can be fetched back verbatim. The label is deterministic: facet + "#" + content hash.
// The hash is the lookup key; the facet (document:<path> / command:<family> / errorcode:<CODE> /
// tool:<name>) is a human hint. Both sides (hook logger and middleware marker writer) compute
// it from the same (text, tool, path, command, error) inputs, so they agree even if one side
// cannot see the other's object identities (e.g. JSON-string tool arguments, which both sides
// re-parse into fresh objects).

import { hasRewriteMarker } from "./squeeze.chunks.js";
import { isChatResultRow, geminiEnvelopeFailed, utf8Bytes, visitText } from "./squeeze.text.js";

export const RECALL_TOKEN_RE = / \[recall: ([^\]\s]+)\]/;
export const RECALL_LABEL_RE = /^[A-Za-z0-9._\-/:]+#[0-9a-f]{16}$/;
// The only shape a record lookup may key on: one 16-hex hash. It becomes a file name
// under the log root, so a label suffix is never trusted as a path component.
export const RECALL_HASH_RE = /^[0-9a-f]{16}$/;

// Default bounds for the sidecar log. The store enforces these on every append (whole-record
// eviction, oldest first), so the log cannot grow without limit.
export const RECALL_DEFAULTS = {
  enabled: true,
  minLogChars: 64, // only fields at least this long are worth logging; a marker + recall token is
  // ~90 chars, so anything short enough to skip logging can never carry a token anyway
  maxStoreBytes: 32 * 1024 * 1024,
  maxRecords: 512,
  retentionDays: 7,
  maxScanChars: 8 * 1024 * 1024, // per-request enumeration budget (matches scanMax default)
};

export function resolveRecallOptions(value) {
  if (value === false) return { ...RECALL_DEFAULTS, enabled: false };
  if (value === true || value === undefined || value === null) return { ...RECALL_DEFAULTS };
  if (typeof value !== "object") return { ...RECALL_DEFAULTS };
  const out = { ...RECALL_DEFAULTS, enabled: value.enabled !== false };
  if (Number.isSafeInteger(value.minLogChars) && value.minLogChars >= 0)
    out.minLogChars = value.minLogChars;
  if (Number.isSafeInteger(value.maxStoreBytes) && value.maxStoreBytes > 0)
    out.maxStoreBytes = value.maxStoreBytes;
  if (Number.isSafeInteger(value.maxRecords) && value.maxRecords > 0)
    out.maxRecords = value.maxRecords;
  if (Number.isSafeInteger(value.retentionDays) && value.retentionDays > 0)
    out.retentionDays = value.retentionDays;
  if (Number.isSafeInteger(value.maxScanChars) && value.maxScanChars > 0)
    out.maxScanChars = value.maxScanChars;
  return out;
}

// cyrb53: deterministic 64-bit content hash from pure JS (charCodeAt + Math.imul only, so the
// same text hashes identically in moejs, Bun, and Node).
export function hashText(text) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

function sanitizeFacetPart(value, maxLen) {
  let out = String(value).replace(/[^A-Za-z0-9_.\-/]/g, "-").replace(/-+/g, "-");
  out = out.replace(/^[-/.]+|[-/.]+$/g, "");
  if (out.length > maxLen) out = out.slice(0, maxLen).replace(/[-/.]+$/g, "");
  return out || null;
}

export function facetFor(hint) {
  const h = hint || {};
  if (typeof h.path === "string" && h.path.trim()) {
    const p = sanitizeFacetPart(h.path.trim(), 80);
    if (p) return "document:" + p;
  }
  if (typeof h.command === "string" && h.command.trim()) {
    const family = h.command.trim().split(/\s+/)[0];
    const c = sanitizeFacetPart(family, 40);
    if (c) return "command:" + c;
  }
  if (typeof h.error === "string" && h.error.trim()) {
    const code = h.error.trim().split(/[\s:]/)[0];
    const e = sanitizeFacetPart(code, 40);
    if (e) return "errorcode:" + e;
  }
  if (typeof h.tool === "string" && h.tool.trim()) {
    const t = sanitizeFacetPart(h.tool.trim(), 40);
    if (t) return "tool:" + t;
  }
  return "text";
}

// Stable label for an original: facet + "#" + hash(text). Two identical texts from the same
// facet collapse to one log record; different facets keep different labels.
export function labelFor(hint) {
  const text = hint && typeof hint.text === "string" ? hint.text : "";
  return facetFor(hint) + "#" + hashText(text);
}

export function labelHash(label) {
  const i = typeof label === "string" ? label.lastIndexOf("#") : -1;
  return i >= 0 ? label.slice(i + 1) : null;
}

// Resolve the record hash a caller asked for: a bare 16-hex hash, or a full label whose
// suffix is exactly one. A model- or CLI-supplied label reaches the disk store, and the hash
// becomes `<hash>.json` / `<hash>.txt` under the log root, so anything else (a traversal
// such as `document:x#../otheruser/0123456789abcdef`, a longer suffix, a separator) is not a
// lookup at all. Every entry point (store readRecord, the MCP tools, the CLI) goes through
// this one function, so they cannot disagree.
export function recallHashOf(label) {
  if (typeof label !== "string") return null;
  if (RECALL_HASH_RE.test(label)) return label;
  if (!RECALL_LABEL_RE.test(label)) return null;
  const hash = labelHash(label);
  return hash && RECALL_HASH_RE.test(hash) ? hash : null;
}

// The token appended to a stub marker, AFTER the marker's closing bracket (the snapshotFold
// marker regex requires the marker to end "... superseded by message N text K]", so the token
// must never go inside the brackets).
export function recallToken(label) {
  return " [recall: " + label + "]";
}

export function recallTokenFor(hint) {
  return recallToken(labelFor(hint));
}

// Append a recall token to a marker string, if a label can be computed. Returns the marker
// unchanged when recall is disabled or no label is available (caller keeps its old behaviour).
export function withRecallToken(marker, hint) {
  if (typeof marker !== "string" || !marker) return marker;
  if (!hint || typeof hint.text !== "string" || !hint.text) return marker;
  return marker + recallTokenFor(hint);
}

// ---------------------------------------------------------------------------
// Candidate enumeration
// ---------------------------------------------------------------------------
// Walk the request body and list every field a pruning stage could destroy: tool-result text
// fields (paired with the tool call that produced them, so path/command/tool are known) and
// long string leaves of tool-call arguments (the inputPrune targets). The hook logs these
// verbatim BEFORE the middleware rewrites them; the middleware builds a lookup map from the
// same enumeration so each stage can attach the matching label to its stub.
//
// Entries carry obj/key when they point at a field inside the live body (result text, object
// arguments). For JSON-string arguments both sides re-parse into fresh objects, so the
// enumerator's obj/key are null and both sides fall back to computing the label inline from
// (text, tool, path, command) — the same inputs, hence the same label.

const record = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// Same shape as the middleware's safeParseObject (squeeze.inputs.js): a JSON-string argument
// is an object only when it parses to a non-array object.
function parseJsonArgs(text) {
  if (typeof text !== "string") return null;
  const s = text.trimStart();
  if (!s || s[0] !== "{") return null;
  try {
    const o = JSON.parse(text);
    return record(o) ? o : null;
  } catch {
    return null;
  }
}

const ARG_PATH_KEYS = ["file_path", "path", "TargetFile", "AbsolutePath"];
const IDENTITY_KEYS = new Set(["id", "tool_use_id", "call_id", "name", "tool", "type"]);

function rowsOf(body, proto) {
  if (!body || typeof body !== "object") return null;
  if (proto === "responses") return Array.isArray(body.input) ? body.input : null;
  // Gemini keeps the history in `contents`, not `messages`. Without this branch the enumerator
  // returned null for every gemini request, so the hook logged nothing while snapshotFold still
  // replaced fields with `[stale snapshot: ...]` markers: a gemini request's pruned originals were
  // never recoverable. Same shape as squeeze.summary.js rowsOf, so both walks see one request.
  if (proto === "gemini") return Array.isArray(body.contents) ? body.contents : null;
  return Array.isArray(body.messages) ? body.messages : null;
}

function hintFromArgs(name, args) {
  const hint = { tool: name };
  if (args && typeof args === "object") {
    for (const key of ARG_PATH_KEYS) {
      if (typeof args[key] === "string" && args[key]) { hint.path = args[key]; break; }
    }
    const cmd = typeof args.command === "string" ? args.command
      : typeof args.CommandLine === "string" ? args.CommandLine : null;
    if (cmd) hint.command = cmd;
    if (typeof args.error === "string") hint.error = args.error;
    else if (typeof args.code === "string") hint.error = args.code;
  }
  return hint;
}

// Pair tool results with their calls (id match, positional fallback), mirroring resultToolNames
// in squeeze.prune.js but also returning the call arguments. Returns Map<rowIndex, {name, args}>.
// Exported for squeeze.stale.js: prune scoring pairs candidates with their calls the same way
// the recall enumerator does, so the entity for a result row agrees with its recall label.
export function pairToolCalls(rows, proto) {
  const callsById = new Map();
  const callOrder = [];
  const put = (id, entry) => {
    if (typeof id === "string" && id) {
      if (!callsById.has(id)) callsById.set(id, entry);
    }
    callOrder.push(entry);
  };
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    if (proto === "anthropic") {
      if (row.role !== "assistant" || !Array.isArray(row.content)) continue;
      for (const b of row.content) {
        if (!b || typeof b !== "object" || b.type !== "tool_use") continue;
        put(b.id, { name: b.name, args: b.input });
      }
    } else if (proto === "chat") {
      if (row.role === "function" && !isChatResultRow(row)) {
        // Legacy `role:"function"` also spells a CALL on some hosts (name + arguments, no content).
        // That is a call row, and pairing it here keeps the positional fallback honest.
        put(undefined, { name: row.name, args: row.arguments });
        continue;
      }
      if (row.role !== "assistant") continue;
      if (Array.isArray(row.tool_calls)) {
        for (const c of row.tool_calls) {
          if (!c || typeof c !== "object") continue;
          const fn = c.function || {};
          put(c.id, { name: fn.name, args: fn.arguments });
        }
      }
      if (row.function_call && typeof row.function_call === "object") {
        put(undefined, { name: row.function_call.name, args: row.function_call.arguments });
      }
    } else if (proto === "responses") {
      if (row.type === "function_call" || row.type === "custom_tool_call") {
        put(row.call_id, { name: row.name, args: row.arguments !== undefined ? row.arguments : row.input });
      }
    } else if (proto === "gemini") {
      if (!Array.isArray(row.parts)) continue;
      for (const p of row.parts) {
        if (!p || typeof p !== "object") continue;
        const fn = p.functionCall != null ? p.functionCall : p.function_call;
        if (fn && typeof fn === "object") put(undefined, { name: fn.name, args: fn.args });
      }
    }
  }
  const byRow = new Map();
  let positional = 0;
  for (let i = 0; i < (rows || []).length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    const ids = [];
    if (proto === "anthropic") {
      if (row.role !== "user" || !Array.isArray(row.content)) continue;
      for (const b of row.content) if (b && b.type === "tool_result") ids.push(b.tool_use_id);
    } else if (proto === "chat") {
      // Both spellings of a chat result row pair the same way: `role:"tool"` names its call in
      // tool_call_id, the legacy `role:"function"` result in name (see isChatResultRow).
      if (!isChatResultRow(row)) continue;
      if (typeof row.tool_call_id === "string") ids.push(row.tool_call_id);
      else if (typeof row.name === "string") ids.push(row.name);
    } else if (proto === "responses") {
      if (row.type !== "function_call_output" && row.type !== "custom_tool_call_output") continue;
      if (typeof row.call_id === "string") ids.push(row.call_id);
    } else if (proto === "gemini") {
      if (!Array.isArray(row.parts)) continue;
      const hasFn = row.parts.some((p) => p && typeof p === "object"
        && (p.functionResponse != null || p.function_response != null));
      if (!hasFn) continue;
      ids.push(undefined);
    } else continue;
    for (const id of ids) {
      const entry = (id !== undefined && callsById.has(id)) ? callsById.get(id) : callOrder[positional++];
      if (entry) byRow.set(i, entry);
    }
  }
  return byRow;
}

// Yield long string leaves of a tool-call argument object (inputPrune targets). `emit(obj, key,
// text)` is called for each leaf. `jsonParsed` marks leaves of a re-parsed JSON string: their
// obj/key are fresh objects, so the caller must not use them as identity keys. Whole arrays are
// also emitted as their JSON (the middleware prunes an array field as one unit, so the token for
// that prune needs the array-JSON label); their string elements are emitted individually too.
function walkArgs(args, emit, seen) {
  if (!args || typeof args !== "object" || seen.has(args)) return;
  seen.add(args);
  if (Array.isArray(args)) {
    for (let i = 0; i < args.length; i++) {
      const v = args[i];
      if (typeof v === "string") emit(args, String(i), v);
      else if (v && typeof v === "object") walkArgs(v, emit, seen);
    }
    return;
  }
  for (const key of Object.keys(args)) {
    if (IDENTITY_KEYS.has(key)) continue;
    const v = args[key];
    if (typeof v === "string") emit(args, key, v);
    else if (Array.isArray(v)) {
      let json = null;
      try { json = JSON.stringify(v); } catch { json = null; }
      if (typeof json === "string") emit(args, key, json);
      walkArgs(v, emit, seen);
    } else if (v && typeof v === "object") walkArgs(v, emit, seen);
  }
}

export function collectRecallEntries(body, proto, options) {
  return collectEntries(body, proto, options).entries;
}

// The same walk, returning every row it could NOT log. `rejected` carries, per row, why a field
// did not become an entry (short / marker / budget); a tool-result row with no entry at all is
// reported by the rows check. The summary's span guard calls this so "is this row's text in the
// log?" is answered by the enumerator itself, never by a second rule that could drift from it.
function collectEntries(body, proto, options) {
  const opts = resolveRecallOptions(options && options.recall);
  const rows = rowsOf(body, proto);
  const entries = [];
  const rejected = [];
  const rowState = [];
  const reject = (row, why) => {
    if (row == null || row < 0) return;
    if (rowState[row] !== "missing") rejected.push({ row, why });
    rowState[row] = "missing";
  };
  if (!rows) return { rows: [], entries, rowState, rejected };
  let budget = opts.maxScanChars;
  const seen = new Set();
  const seenFields = new Map(); // obj -> Set<key>: the Gemini direct walk can re-emit a field visitText already covered
  const push = (obj, key, text, hint, jsonParsed, row) => {
    if (typeof text !== "string") return;
    if (text.length < opts.minLogChars) { reject(row, "short"); return; }
    if (budget <= 0) { reject(row, "budget"); return; }
    budget -= text.length;
    if (budget < 0) { reject(row, "budget"); return; }
    if (hasRewriteMarker(text)) { reject(row, "marker"); return; } // already rewritten upstream: not an original
    // hasRewriteMarker does not cover the historyPrune marker family (that family is pinned by
    // the preflight instead); a pruned field is equally not an original.
    if (text.includes("[history pruned:")) { reject(row, "marker"); return; }
    if (text.includes("[recall:")) { reject(row, "marker"); return; }
    if (obj && key != null) {
      let keys = seenFields.get(obj);
      if (!keys) { keys = new Set(); seenFields.set(obj, keys); }
      if (keys.has(key)) return; // the same field seen twice in one walk: not a failure
      keys.add(key);
    }
    entries.push({
      obj: jsonParsed ? null : obj,
      key: jsonParsed ? null : key,
      row,
      text,
      tool: hint.tool,
      path: hint.path,
      command: hint.command,
      error: hint.error,
      label: labelFor({ text, tool: hint.tool, path: hint.path, command: hint.command, error: hint.error }),
    });
  };

  // 1) Tool-result text fields, paired with their call for the facet hint.
  const byRow = pairToolCalls(rows, proto);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object" || seen.has(row)) continue;
    seen.add(row);
    const call = byRow.get(i);
    const hint = hintFromArgs(call && call.name, call && call.args);
    visitText(row, proto, { left: Math.max(1, budget) }, (obj, key, isTool) => {
      if (!isTool) return;
      push(obj, key, obj[key], hint, false, i);
    });
    // Gemini function responses carry arbitrary string fields; visitText only visits a single
    // "text" key, so walk them directly here (mirrors cutGeminiFunctionResponse).
    if (proto === "gemini" && Array.isArray(row.parts)) {
      for (const part of row.parts) {
        if (!part || typeof part !== "object") continue;
        const fr = part.functionResponse != null ? part.functionResponse : part.function_response;
        if (!fr || typeof fr !== "object" || !fr.response || typeof fr.response !== "object") continue;
        // Same failure rule as visitText above: a failed envelope is never logged, so a row that
        // carries one is text the log does not hold (spanRecallCoverage then refuses it).
        if (geminiEnvelopeFailed(fr.response)) continue;
        for (const k of Object.keys(fr.response)) {
          if (typeof fr.response[k] === "string") push(fr.response, k, fr.response[k], hint, false, i);
        }
      }
    }
  }

  // 2) Long string leaves of tool-call arguments (inputPrune targets). JSON-string arguments
  // are parsed with the same parser the middleware uses (parseToolInput), so leaves agree.
  for (const [, call] of byRow) {
    if (!call) continue;
    const hint = hintFromArgs(call.name, call.args);
    let args = call.args;
    let jsonParsed = false;
    if (typeof args === "string") {
      const parsed = parseJsonArgs(args);
      if (parsed) { args = parsed; jsonParsed = true; }
      else if (args.length >= opts.minLogChars) {
        push(null, null, args, hint, true); // freeform payload, whole string
        continue;
      } else continue;
    }
    if (args && typeof args === "object") {
      walkArgs(args, (obj, key, text) => push(obj, key, text, hint, jsonParsed), new Set());
    }
  }
  return { rows, entries, rowState, rejected };
}

// Whether a summary span may be spliced: every row in [start, end) whose text the hook enumerates
// must have had EVERY enumerable field accepted by the enumerator. A row that contributes a field
// the enumerator refused (under minLogChars, skipped as already-rewritten, over the scan budget)
// or a tool-result row it could not reach at all is text the log does not hold, so deleting the
// row would be a loss the checkpoint's header would then deny. Answered by the same walk the hook
// logs with, so "logged" and "coverable" are one rule.
//
// Rows that contribute no enumerable text (a plain user prompt, an assistant's prose) are not
// affected: the enumerator only ever speaks about tool text, and prose is what a summary is FOR.
// Returns { ok, row, why }, `row` being the first offending row (or null).
export function spanRecallCoverage(body, proto, options, span) {
  if (!span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) {
    return { ok: false, row: null };
  }
  const walk = collectEntries(body, proto, options);
  const rows = walk.rows;
  for (const rej of walk.rejected) {
    if (rej.row >= span.start && rej.row < span.end) return { ok: false, row: rej.row, why: rej.why };
  }
  // A tool-result row inside the span that contributed no entry at all (nothing enumerable was
  // reached for it) is the same loss: the row's own text is not in the log.
  const rowsWithEntry = new Set(walk.entries.map((e) => e.row));
  for (let i = span.start; i < span.end && i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (!rowCarriesToolText(row, proto)) continue;
    if (!rowsWithEntry.has(i)) return { ok: false, row: i, why: "unlogged" };
  }
  return { ok: true, row: null };
}

// Whether a row must be treated as tool text the log has to hold. For a well-formed result row this
// is the shape visitText enumerates. The legacy `role:"function"` is ambiguous — the host uses it
// for a result on some clients and for a call (name + arguments) on others, and a shape this code
// does not recognise could be either — so EVERY `role:"function"` row counts: unrecognised means
// protect, never delete. The conservative direction costs a missed summary of one row, never text.
function rowCarriesToolText(row, proto) {
  if (proto === "gemini") {
    if (!Array.isArray(row.parts)) return false;
    return row.parts.some((p) => p && typeof p === "object"
      && (p.functionResponse != null || p.function_response != null));
  }
  if (proto === "anthropic") {
    if (!Array.isArray(row.content)) return false;
    return row.content.some((b) => b && typeof b === "object" && b.type === "tool_result");
  }
  if (proto === "responses") {
    return row.type === "function_call_output" || row.type === "custom_tool_call_output";
  }
  if (proto === "chat") return isChatResultRow(row) || row.role === "function";
  return false;
}

// Map<obj, Map<key, label>> for the middleware stages: a stage that replaces body field
// (obj, key) looks up the label the hook logged for that exact field.
export function buildRecallMap(entries) {
  const map = new Map();
  for (const e of entries || []) {
    if (!e.obj || e.key == null) continue;
    let inner = map.get(e.obj);
    if (!inner) { inner = new Map(); map.set(e.obj, inner); }
    if (!inner.has(e.key)) inner.set(e.key, e.label);
  }
  return map;
}

export function recallLabelFor(map, obj, key) {
  if (!map || !obj || key == null) return null;
  const inner = map.get(obj);
  return inner ? inner.get(key) || null : null;
}

// The token for the stub that replaces field (obj, key): the label the hook logged for that
// exact field, looked up in the pre-pass map. On a miss there is no token — the field was not
// logged (too small, over the scan budget, or recall off), so a token would dangle. Exception:
// JSON-string arguments are re-parsed into fresh objects by both the hook and the middleware,
// so they miss the map by construction; their hook label is tool-faceted, so an inline
// tool-only label agrees with the log (hint.inlineFallback).
export function recallTokenForField(map, obj, key, text, hint) {
  if (typeof text !== "string" || !text) return null;
  const label = recallLabelFor(map, obj, key);
  if (label) return recallToken(label);
  if (hint && hint.inlineFallback && typeof hint.tool === "string" && hint.tool) {
    return recallToken(labelFor({ text, tool: hint.tool }));
  }
  return null;
}

// A cheap byte bound for a label's original (utf8 length of the logged text).
export function recallBytes(text) {
  return utf8Bytes(text);
}
