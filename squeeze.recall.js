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

function callIdOf(value) {
  return typeof value === "string" && value ? value : null;
}

// Collect every tool call in row order (including calls whose result is missing or shares a
// row with sibling calls). The recall enumerator must enumerate the input of every call that
// inputPrune can edit, not only the last call stored in a row-level pairing map.
function collectRecallCalls(rows, proto) {
  const calls = [];
  for (let i = 0; i < (rows || []).length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (proto === "anthropic") {
      if (row.role !== "assistant" || !Array.isArray(row.content)) continue;
      for (const b of row.content) {
        if (!b || typeof b !== "object" || b.type !== "tool_use") continue;
        calls.push({ row: i, id: callIdOf(b.id), name: b.name, args: b.input, freeform: false });
      }
    } else if (proto === "chat") {
      if (row.role === "function" && !isChatResultRow(row)) {
        // Legacy `role:"function"` also spells a CALL on some hosts (name + arguments, no content).
        calls.push({ row: i, id: null, name: row.name, args: row.arguments, freeform: false });
        continue;
      }
      if (row.role !== "assistant") continue;
      if (Array.isArray(row.tool_calls)) {
        for (const c of row.tool_calls) {
          if (!c || typeof c !== "object") continue;
          const fn = c.function || {};
          calls.push({ row: i, id: callIdOf(c.id), name: fn.name, args: fn.arguments, freeform: false });
        }
      }
      if (row.function_call && typeof row.function_call === "object") {
        calls.push({ row: i, id: null, name: row.function_call.name, args: row.function_call.arguments, freeform: false });
      }
    } else if (proto === "responses") {
      if (row.type === "function_call") {
        calls.push({ row: i, id: callIdOf(row.call_id), name: row.name, args: row.arguments, freeform: false });
      } else if (row.type === "custom_tool_call") {
        // custom_tool_call.input is freeform and pruned as one whole string even when it parses as JSON.
        calls.push({ row: i, id: callIdOf(row.call_id), name: row.name, args: row.input, freeform: true });
      }
    } else if (proto === "gemini") {
      if (!Array.isArray(row.parts)) continue;
      for (const p of row.parts) {
        if (!p || typeof p !== "object") continue;
        const fn = p.functionCall != null ? p.functionCall : p.function_call;
        if (!fn || typeof fn !== "object") continue;
        calls.push({ row: i, id: callIdOf(fn.id), name: fn.name, args: fn.args, freeform: false });
      }
    }
  }
  return calls;
}

// Collect every tool-result owner in row order (one per Anthropic tool_result block, Gemini
// functionResponse part, etc.). owner is the object visitText/the direct Gemini walk reads fields on.
function collectRecallResults(rows, proto) {
  const results = [];
  for (let i = 0; i < (rows || []).length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (proto === "anthropic") {
      if (row.role !== "user" || !Array.isArray(row.content)) continue;
      for (const b of row.content) {
        if (!b || typeof b !== "object" || b.type !== "tool_result") continue;
        results.push({ row: i, id: callIdOf(b.tool_use_id), owner: b });
      }
    } else if (proto === "chat") {
      if (!isChatResultRow(row)) continue;
      const id = row.role === "tool" ? callIdOf(row.tool_call_id) : null;
      results.push({ row: i, id, owner: row });
    } else if (proto === "responses") {
      if (row.type !== "function_call_output" && row.type !== "custom_tool_call_output") continue;
      results.push({ row: i, id: callIdOf(row.call_id), owner: row });
    } else if (proto === "gemini") {
      if (!Array.isArray(row.parts)) continue;
      for (const p of row.parts) {
        if (!p || typeof p !== "object") continue;
        const fr = p.functionResponse != null ? p.functionResponse : p.function_response;
        if (!fr || typeof fr !== "object") continue;
        results.push({ row: i, id: callIdOf(fr.id), owner: fr.response });
      }
    }
  }
  return results;
}

// Pair calls to results with the same cursor algorithm as squeeze.inputs.js pairCalls: explicit
// ids first (next unused result strictly after the call row), id-less results positionally. This
// keeps the enumerator's hints identical to the call whose input inputPrune may rewrite, even when
// several calls/results share one row.
function pairCallResults(calls, results) {
  const byId = new Map();
  const idless = [];
  for (const r of results) {
    r.call = null;
    if (r.id != null) {
      let arr = byId.get(r.id);
      if (!arr) byId.set(r.id, (arr = []));
      arr.push(r);
    } else idless.push(r);
  }
  const cursor = new Map();
  let idlessPtr = 0;
  for (const call of calls) {
    call.result = null;
    if (call.id != null) {
      const arr = byId.get(call.id);
      if (!arr) continue;
      let i = cursor.get(call.id) || 0;
      while (i < arr.length && arr[i].row <= call.row) i++;
      if (i < arr.length) { call.result = arr[i]; arr[i].call = call; i++; }
      cursor.set(call.id, i);
    } else {
      while (idlessPtr < idless.length && idless[idlessPtr].row <= call.row) idlessPtr++;
      if (idlessPtr < idless.length) {
        call.result = idless[idlessPtr];
        idless[idlessPtr].call = call;
        idlessPtr++;
      }
    }
  }
}

function collectRecallPairing(rows, proto) {
  const calls = collectRecallCalls(rows, proto);
  const results = collectRecallResults(rows, proto);
  pairCallResults(calls, results);
  const hintByOwner = new Map(); // owner object -> paired call
  const bind = (obj, call) => {
    if (obj && typeof obj === "object" && call && !hintByOwner.has(obj)) hintByOwner.set(obj, call);
  };
  for (const r of results) {
    if (!r.call || !r.owner || typeof r.owner !== "object") continue;
    bind(r.owner, r.call);
    if (proto === "anthropic" && Array.isArray(r.owner.content)) {
      for (const p of r.owner.content) bind(p, r.call);
    } else if (proto === "responses" && Array.isArray(r.owner.output)) {
      for (const p of r.owner.output) bind(p, r.call);
    }
  }
  const byRow = new Map();
  for (const r of results) if (r.call) byRow.set(r.row, r.call);
  return { calls, results, byRow, hintByOwner };
}

// Pair tool results with their calls (id match, positional fallback). Returns Map<rowIndex,
// {name, args}> for row-level consumers. Exported for squeeze.stale.js: prune scoring pairs
// candidates with their calls so the entity for a result row agrees with its recall label.
export function pairToolCalls(rows, proto) {
  const byRow = new Map();
  for (const [row, call] of collectRecallPairing(rows, proto).byRow) {
    byRow.set(row, { name: call.name, args: call.args });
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
  const lazyLabels = !!(options && options.lazyLabels === true);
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
    // Identity dedup must happen before any short/budget/marker rejection or charge: the Gemini
    // direct walk re-sees fields visitText already covered, and a duplicate must cost no budget
    // and must not turn an otherwise coverable row into a budget rejection.
    if (obj && key != null) {
      let keys = seenFields.get(obj);
      if (!keys) { keys = new Set(); seenFields.set(obj, keys); }
      if (keys.has(key)) return; // the same field seen twice in one walk: not a failure
      keys.add(key);
    }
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
    const facet = facetFor(hint);
    const entry = {
      obj: jsonParsed ? null : obj,
      key: jsonParsed ? null : key,
      row,
      text,
      tool: hint.tool,
      path: hint.path,
      command: hint.command,
      error: hint.error,
    };
    if (lazyLabels) {
      // Keep the facet/hint and defer the O(text) cyrb53 hash until a caller actually asks
      // for the full label (token emission, slim proof, log write). The getter keeps the
      // entry shape compatible for callers that read `.label` directly.
      entry.facet = facet;
      entry.lazy = true;
      Object.defineProperty(entry, "label", {
        enumerable: true,
        configurable: true,
        get() {
          const label = facet + "#" + hashText(text);
          Object.defineProperty(entry, "label", { value: label, enumerable: true, writable: true, configurable: true });
          return label;
        },
      });
    } else {
      entry.label = facet + "#" + hashText(text);
    }
    entries.push(entry);
  };

  // 1) Tool-result text fields, paired per owner (tool_result block / functionResponse part /
  // row) with the call that produced it for the facet hint.
  const pairing = collectRecallPairing(rows, proto);
  const { calls, byRow, hintByOwner } = pairing;
  const hintForOwner = (owner, row) => {
    const call = hintByOwner.get(owner) || byRow.get(row);
    return hintFromArgs(call && call.name, call && call.args);
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object" || seen.has(row)) continue;
    seen.add(row);
    visitText(row, proto, { left: Math.max(1, budget) }, (obj, key, isTool) => {
      if (!isTool) return;
      push(obj, key, obj[key], hintForOwner(obj, i), false, i);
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
        const hint = hintForOwner(fr.response, i);
        for (const k of Object.keys(fr.response)) {
          if (typeof fr.response[k] === "string") push(fr.response, k, fr.response[k], hint, false, i);
        }
      }
    }
  }

  // 2) Tool-call inputs (inputPrune targets). Enumerate EVERY call, not only calls present in a
  // row-level pairing map, so parallel calls in one row are all recoverable. JSON-string arguments
  // are parsed with the same parser the middleware uses (parseToolInput), so leaves agree.
  // Responses custom_tool_call.input is freeform: inputPrune replaces the whole string even when
  // it parses as JSON, so log the whole string under the same tool facet for an exact token proof.
  for (const call of calls) {
    if (!call) continue;
    const hint = hintFromArgs(call.name, call.args);
    if (call.freeform && typeof call.args === "string") {
      if (call.args.length >= opts.minLogChars) {
        push(null, null, call.args, hint, true); // whole freeform payload
      }
      continue;
    }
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

// Proof index attached to a recall map: inline-fallback tokens (JSON-string arguments and whole
// freeform inputs, whose parsed objects are fresh identities) may only be emitted when the exact
// label/hash is present in the current recall enumeration entries. Lazy entries stay unhashed
// here; the lookup compares facet + text and hashes only when a token is actually requested.
const RECALL_INLINE_PROOF = Symbol("recallInlineProof");

function facetFromLabel(label) {
  if (typeof label !== "string") return null;
  const i = label.lastIndexOf("#");
  return i > 0 ? label.slice(0, i) : null;
}

function addProofRecord(proof, facet, text, record) {
  let byLength = proof.byFacet.get(facet);
  if (!byLength) { byLength = new Map(); proof.byFacet.set(facet, byLength); }
  let list = byLength.get(text.length);
  if (!list) { list = []; byLength.set(text.length, list); }
  list.push(record);
}

function hasInlineProof(map, label, facet, text) {
  const proof = map && map[RECALL_INLINE_PROOF];
  if (!proof) return false;
  if (proof.labels.has(label)) return true;
  const byLength = proof.byFacet.get(facet);
  if (!byLength) return false;
  const list = byLength.get(text.length);
  if (!list) return false;
  for (const record of list) {
    if (record.text !== text || record.facet !== facet) continue;
    if (typeof record.label === "string") {
      if (record.label === label) return true;
    } else {
      // Lazy descriptor: facet + exact text determine the same label the caller just computed.
      record.label = label;
      return true;
    }
  }
  return false;
}

// Map<obj, Map<key, label | lazy label descriptor>> for the middleware stages: a stage that
// replaces body field (obj, key) looks up the label the hook logged for that exact field.
// Lazy entries (from the middleware's `lazyLabels` pre-pass) store facet + text and only hash
// when the full label is actually requested; eager entries keep the historical string value.
export function buildRecallMap(entries, options) {
  const keepLazy = !!(options && options.lazyLabels === true);
  const map = new Map();
  const proof = { byFacet: new Map(), labels: new Set() };
  for (const e of entries || []) {
    if (!e || typeof e !== "object") continue;
    const lazyRecord = typeof e.facet === "string" && typeof e.text === "string";
    if (e.obj && e.key != null) {
      let inner = map.get(e.obj);
      if (!inner) { inner = new Map(); map.set(e.obj, inner); }
      if (!inner.has(e.key)) {
        if (keepLazy && e.lazy === true && lazyRecord) {
          inner.set(e.key, { facet: e.facet, text: e.text, label: null });
        } else {
          inner.set(e.key, e.label);
        }
      }
    }
    if (typeof e.text === "string") {
      if (e.lazy === true && lazyRecord) {
        addProofRecord(proof, e.facet, e.text, { facet: e.facet, text: e.text, label: null });
      } else if (typeof e.label === "string") {
        const facet = facetFromLabel(e.label);
        if (facet) addProofRecord(proof, facet, e.text, { facet, text: e.text, label: e.label });
        proof.labels.add(e.label);
      }
    } else if (typeof e.label === "string") {
      proof.labels.add(e.label);
    }
  }
  Object.defineProperty(map, RECALL_INLINE_PROOF, { value: proof, enumerable: false, configurable: false });
  return map;
}

export function recallLabelFor(map, obj, key) {
  if (!map || !obj || key == null) return null;
  const inner = map.get(obj);
  if (!inner) return null;
  const value = inner.get(key);
  if (typeof value === "string") return value || null;
  if (!value || typeof value !== "object") return null;
  if (typeof value.label === "string") return value.label || null;
  if (typeof value.facet === "string" && typeof value.text === "string") {
    const label = value.facet + "#" + hashText(value.text);
    value.label = label;
    return label;
  }
  return null;
}

// The facet part of a stored label (`facet#hash`): entity ordering and similar consumers need
// only the facet, never the O(text) content hash. Works for eager string labels and lazy entries.
export function recallFacetFor(map, obj, key) {
  if (!map || !obj || key == null) return null;
  const inner = map.get(obj);
  if (!inner) return null;
  const value = inner.get(key);
  if (typeof value === "string") {
    const i = value.lastIndexOf("#");
    return i > 0 ? value.slice(0, i) : null;
  }
  if (value && typeof value === "object" && typeof value.facet === "string") return value.facet;
  return null;
}

// The token for the stub that replaces field (obj, key): the label the hook logged for that
// exact field, looked up in the pre-pass map. On a miss there is no token — the field was not
// logged (too small, over the scan budget, or recall off), so a token would dangle. JSON-string
// arguments and freeform inputs are re-parsed/replaced as fresh identities, so they cannot hit
// the object map by construction; their inline tool-only label is emitted ONLY when the exact
// label/hash is proven present in the current recall enumeration entries (and the map exists,
// which itself proves recall is enabled). Otherwise no token: fail closed, never dangle.
export function recallTokenForField(map, obj, key, text, hint) {
  if (typeof text !== "string" || !text) return null;
  const label = recallLabelFor(map, obj, key);
  if (label) return recallToken(label);
  if (hint && hint.inlineFallback && typeof hint.tool === "string" && hint.tool) {
    const facet = facetFor({ tool: hint.tool });
    const expected = facet + "#" + hashText(text);
    if (hasInlineProof(map, expected, facet, text)) return recallToken(expected);
  }
  return null;
}

// A cheap byte bound for a label's original (utf8 length of the logged text).
export function recallBytes(text) {
  return utf8Bytes(text);
}
