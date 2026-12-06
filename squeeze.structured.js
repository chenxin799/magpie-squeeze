// Tool-aware structured distillation (0.5.0 AC3).
//
// The other passes in this package either dedupe exact/near repeats (lossless) or cut a fixed head
// and tail (lossy, structure-blind). This module is a third, opt-in engine that reads the shape of
// a tool result and keeps what a model actually needs:
//
//   - test / command logs: head context, every failing block (with a few lines of stack/context) and
//     the tail summary, with passing runs and middle noise collapsed into an ASCII marker;
//   - search / directory listings: file coverage and hit counts, capping matches per file and files
//     overall, or the first and last entries of a flat file list;
//   - large valid JSON: a still-valid document that keeps every top-level key and status evidence,
//     truncating long arrays and huge leaf strings.
//
// Every result must be strictly shorter on the JSON wire than its input; otherwise null is returned
// and the caller keeps the original. The engine never invents facts: every omission is disclosed by
// a marker that the prune preflight and the dedupe marker check both recognise, so a later request
// carrying the marker is pinned verbatim instead of being mistaken for a dangling reference.
import { hasRewriteMarker } from "./squeeze.chunks.js";
import { hasProtectedFields, isPinnedField } from "./squeeze.prune.js";
import { signed, visitText } from "./squeeze.text.js";
import { recallTokenForField } from "./squeeze.recall.js";

// The one marker shape this module writes. Registered in squeeze.chunks.js (MARKERS) and
// squeeze.prune.js (TOKEN / LOSSY); keep the literal prefix stable for those two checks.
const TRIM_PREFIX = "...[structured trim:";
const TRIM_LINE_MARKER = /\.\.\.\[structured trim:/;

const DEFAULT_MIN_BYTES = 4096;
const DEFAULT_HEAD_LINES = 12;
const DEFAULT_TAIL_LINES = 15;
const CONTEXT_LINES = 3;
const MAX_BLOCKS = 40;
const BLOCK_BUDGET = 8000;
const PER_FILE = 3;
const MAX_FILES = 40;
const LIST_HEAD = 20;
const LIST_TAIL = 10;
const MAX_STRING = 512;
const KEEP_HEAD_ITEMS = 3;
const KEEP_TAIL_ITEMS = 1;
const MAX_DEPTH = 6;
const MAX_SUMMARY_FILES = 24;
const ROW_SCAN_NODES = 2048;

// Tool names whose output is a command/test log, and whose output is a search or file listing.
// Whole-token matching keeps "latest" from reading as "test".
const TEST_TOKENS = new Set(["bash", "sh", "zsh", "fish", "shell", "exec", "execute", "run", "runner",
  "terminal", "console", "test", "tests", "pytest", "jest", "vitest", "mocha", "ava", "cargo",
  "unittest", "gotest", "go", "npm", "yarn", "pnpm", "make"]);
const SEARCH_TOKENS = new Set(["grep", "grep_search", "rg", "ripgrep", "ack", "ag", "find",
  "find_by_name", "fd", "glob", "list", "ls", "dir", "listdir", "list_dir", "tree", "search",
  "search_files", "list_directory", "file_search"]);

// Content evidence for a test log. Anchored so prose mentioning "tests" is not enough.
const TEST_CONTENT = [
  /^ok \d+/m,
  /^not ok \d+/m,
  /^\s*\((?:pass|fail)\)/m,   // bun / vitest per-test line, marker first
  /^--- (?:PASS|FAIL)/m,
  /\.\.\. (?:ok|FAILED)\s*$/m,
  /^Test Suites?:|^Tests:\s+\d+/m,
  /\b\d+ (?:passed|failed|passing|failing)\b/,
];
// A line that starts a failure/error/diagnostic block. Its exact text plus a bounded amount of
// following context is kept, so the model still sees what broke.
const FAIL_RE = /(?:^|\s)(?:not ok\s+\d+|FAILED|FAIL\b|ERROR\b|AssertionError|Assertion|panic:|Traceback|✗|✘|×|\(fail\))|^---\s*FAIL|^_{3,}.*_{3,}\s*$/;
const EXIT_RE = /^(?:exit(?:ed)?\s+(?:code|status)\s*[:=]?\s*[1-9]\d*|command exited with code [1-9]\d*)/i;
// A search hit ("path:line: text"); bare path lines are recognised by isPathLine() below.
const HIT_RE = /^\s*([^\s:][^:\n]*):([1-9]\d*):/;

function record(x) { return x !== null && typeof x === "object" && !Array.isArray(x); }

function integer(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function splitLines(text) {
  const parts = text.split("\n");
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) parts[i] += "\n";
  if (parts.length && parts[last] === "") parts.pop();
  return parts;
}

function tokenSet(name, set) {
  if (typeof name !== "string" || !name) return false;
  const lower = name.toLowerCase();
  if (set.has(lower)) return true;
  return lower.split(/[^a-z0-9_]+/).some((t) => set.has(t));
}

function looksLikeTestLog(text) {
  return TEST_CONTENT.some((re) => re.test(text));
}

function isPathLine(line) {
  if (!line || /\s/.test(line)) return false;
  if (line.startsWith("-")) return false;
  return line.includes("/") || /\.[A-Za-z0-9]{1,10}$/.test(line);
}

// A search/file listing: at least 30 lines, and a clear majority of its non-blank lines name a
// path (with or without a line number). Deliberately conservative so prose is never reclassified.
function looksLikeListing(lines) {
  if (lines.length < 30) return false;
  const sample = Math.min(lines.length, 400);
  let hits = 0, seen = 0;
  for (let i = 0; i < sample; i++) {
    const line = lines[i].replace(/\n$/, "").trimEnd();
    if (!line.trim()) continue;
    seen++;
    if (HIT_RE.test(line) || isPathLine(line)) hits++;
  }
  return seen > 0 && hits * 2 > seen;
}

// JSON wire bytes, identical to the middleware's jsonStrBytes: the gateway ships a JSON string, so a
// candidate is only "shorter" when its escaped form is. Scanning stops once `stop` is exceeded.
const BYTE_SCAN_LIMIT = 1 << 20;
function jsonStrBytes(s, stop) {
  let n = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      if (c === 0x22 || c === 0x5c || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) n += 2;
      else if (c < 0x20) n += 6;
      else n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < len ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } else n += 6;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      n += 6;
    } else {
      n += 3;
    }
    if (n > stop) return -1;
  }
  return n;
}

function wireShorter(small, larger) {
  if (small.length > BYTE_SCAN_LIMIT) return false;
  const sb = jsonStrBytes(small, Infinity);
  if (sb < 0) return false;
  return jsonStrBytes(larger, sb) < 0;
}

// ---------------------------------------------------------------------------
// a) Test / command logs
// ---------------------------------------------------------------------------

function distillTestLog(text, opts) {
  const lines = splitLines(text);
  if (lines.length < 4) return null;
  const headN = integer(opts.headLines, DEFAULT_HEAD_LINES, 0, 1000);
  const tailN = integer(opts.tailLines, DEFAULT_TAIL_LINES, 0, 1000);

  // Every failing line plus following stack/context, deduplicated by index and capped by budget.
  const kept = new Set();
  let budget = integer(opts.blockBudget, BLOCK_BUDGET, 0, 1 << 20);
  let blocks = 0;
  for (let i = 0; i < lines.length && blocks < MAX_BLOCKS && budget > 0; i++) {
    if (!FAIL_RE.test(lines[i]) && !EXIT_RE.test(lines[i])) continue;
    let added = 0;
    for (let k = i; k < Math.min(lines.length, i + 1 + CONTEXT_LINES); k++) {
      if (kept.has(k)) break;
      const cost = lines[k].length;
      if (cost > budget) break;
      kept.add(k); budget -= cost; added++;
      // Stop pulling context at the first blank line after the failure line itself, so unrelated
      // output after a failure is not absorbed into its block.
      if (k > i && lines[k].trim() === "") break;
    }
    if (added) blocks++;
  }

  // Head and tail context around the diagnostic blocks.
  const headEnd = Math.min(lines.length, headN);
  const tailStart = Math.max(headEnd, lines.length - tailN);
  for (let i = 0; i < headEnd; i++) kept.add(i);
  for (let i = tailStart; i < lines.length; i++) kept.add(i);

  let out = "", omitted = 0, omittedChars = 0;
  for (let i = 0; i < lines.length; i++) {
    if (kept.has(i)) {
      if (omitted) {
        out += TRIM_PREFIX + " omitted " + omitted + " lines (" + omittedChars + " chars), kept "
          + blocks + " diagnostic blocks]...\n";
        omitted = 0; omittedChars = 0;
      }
      out += lines[i];
    } else {
      omitted++; omittedChars += lines[i].length;
    }
  }
  if (omitted) {
    out += TRIM_PREFIX + " omitted " + omitted + " lines (" + omittedChars + " chars), kept "
      + blocks + " diagnostic blocks]...\n";
  }
  return out;
}

// ---------------------------------------------------------------------------
// b) Search / directory listings
// ---------------------------------------------------------------------------

// Group "path:line: text" hits by file: keep the first `perFile` matches per file and at most
// `maxFiles` files, then append a compact summary of what was left out. Non-hit lines are kept.
function distillHits(lines, opts) {
  const perFile = integer(opts.perFile, PER_FILE, 1, 100);
  const maxFiles = integer(opts.maxFiles, MAX_FILES, 1, 10000);
  const counts = new Map(), order = [];
  for (const line of lines) {
    const m = HIT_RE.exec(line);
    if (!m) continue;
    const file = m[1];
    if (!counts.has(file)) { counts.set(file, 0); order.push(file); }
    counts.set(file, counts.get(file) + 1);
  }
  if (!order.length) return null;
  const shown = new Set(order.slice(0, maxFiles));
  const seen = new Map();
  let out = "", omittedMatches = 0, omittedChars = 0, omittedFilesHits = 0;
  for (const line of lines) {
    const m = HIT_RE.exec(line);
    if (!m) { out += line; continue; }
    if (!shown.has(m[1])) { omittedFilesHits++; continue; }
    const n = seen.get(m[1]) || 0;
    if (n < perFile) { seen.set(m[1], n + 1); out += line; }
    else { omittedMatches++; omittedChars += line.length; }
  }
  const restFiles = order.length - shown.size;
  const bits = [];
  if (omittedMatches) bits.push("omitted " + omittedMatches + " matches (" + omittedChars + " chars)");
  if (restFiles > 0) {
    const names = order.slice(maxFiles, maxFiles + MAX_SUMMARY_FILES);
    bits.push("omitted " + restFiles + " files (" + omittedFilesHits + " matches)"
      + (names.length ? ": " + names.join(", ") + (restFiles > names.length ? ", ..." : "") : ""));
  }
  if (!bits.length) return null;
  return out + TRIM_PREFIX + " " + bits.join("; ") + "]...\n";
}

// A flat file list: keep the first LIST_HEAD and the last LIST_TAIL entries plus an explicit count.
function distillFlatList(lines, opts) {
  const headN = integer(opts.headLines, LIST_HEAD, 1, 1000);
  const tailN = integer(opts.tailLines, LIST_TAIL, 0, 1000);
  if (lines.length <= headN + tailN + 1) return null;
  const omitted = lines.slice(headN, lines.length - tailN);
  if (!omitted.length) return null;
  let chars = 0;
  for (const line of omitted) chars += line.length;
  return lines.slice(0, headN).join("")
    + TRIM_PREFIX + " omitted " + omitted.length + " entries (" + chars + " chars)]...\n"
    + lines.slice(lines.length - tailN).join("");
}

// `grouped` selects the path:line engine: a search result with real hit lines. A file list made of
// bare paths always takes the flat engine, which only pays off when the list is long.
function distillListing(text, opts, grouped) {
  const lines = splitLines(text);
  if (lines.length < 30) return null;
  if (grouped && lines.filter((l) => HIT_RE.test(l)).length * 2 > lines.length) {
    return distillHits(lines, opts);
  }
  return distillFlatList(lines, opts);
}

// ---------------------------------------------------------------------------
// c) Large valid JSON
// ---------------------------------------------------------------------------

function truncateString(s) {
  if (s.length <= MAX_STRING) return s;
  const keep = MAX_STRING - 40;
  if (keep <= 0) return s;
  return s.slice(0, keep) + "...[truncated " + (s.length - keep) + " chars]";
}

// Shrink a parsed JSON value into one that still serialises to valid JSON. Objects keep every key
// (so status/error/ok/exit_code evidence survives); only values shrink. Arrays keep their first
// KEEP_HEAD_ITEMS entries and last KEEP_TAIL_ITEMS, with an explicit string recording the omit count
// so the array stays parseable and the omission is disclosed.
function shrinkJson(value, depth) {
  if (typeof value === "string") return truncateString(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) {
      return value.length > 1 ? [value[0], "...[" + (value.length - 1) + " more items omitted]..."] : value;
    }
    const keep = KEEP_HEAD_ITEMS + KEEP_TAIL_ITEMS;
    if (value.length <= keep) {
      let next = null;
      for (let i = 0; i < value.length; i++) {
        const v = shrinkJson(value[i], depth + 1);
        if (v !== value[i]) { if (next === null) next = value.slice(); next[i] = v; }
      }
      return next || value;
    }
    const next = [];
    for (let i = 0; i < KEEP_HEAD_ITEMS; i++) next.push(shrinkJson(value[i], depth + 1));
    next.push("...[" + (value.length - keep) + " more items omitted]...");
    for (let i = value.length - KEEP_TAIL_ITEMS; i < value.length; i++) next.push(shrinkJson(value[i], depth + 1));
    return next;
  }
  if (depth >= MAX_DEPTH) {
    // A deep object still has to be valid JSON; a string leaf keeps it parseable and discloses it.
    for (const k in value) if (value[k] !== null && typeof value[k] === "object") {
      return "...[object omitted at depth " + depth + "]...";
    }
    return value;
  }
  let next = null;
  for (const k in value) {
    const v = value[k];
    const shr = typeof v === "string" ? truncateString(v) : shrinkJson(v, depth + 1);
    if (shr !== v) { if (next === null) next = { ...value }; next[k] = shr; }
  }
  return next || value;
}

function distillJson(text) {
  const s = text.trimStart();
  if (s[0] !== "{" && s[0] !== "[") return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (parsed === null || typeof parsed !== "object") return null;
  const shrunk = shrinkJson(parsed, 0);
  if (shrunk === parsed) return null;
  const out = JSON.stringify(shrunk);
  try { JSON.parse(out); } catch { return null; } // defensive: never emit invalid JSON
  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function hasStructuredMarker(text) {
  return TRIM_LINE_MARKER.test(text) || hasRewriteMarker(text);
}

// Distil one tool result. Returns a strictly shorter string, or null when nothing applies or the
// result would not shrink the wire.
export function distillToolOutput(text, toolName, opts = {}) {
  if (typeof text !== "string" || !text) return null;
  const minBytes = integer(opts.minBytes, DEFAULT_MIN_BYTES, 0, 1 << 24);
  if (text.length < minBytes) return null;
  if (hasStructuredMarker(text)) return null; // already rewritten: never stack markers

  const head = text.trimStart();
  const isJson = (head[0] === "{" || head[0] === "[") && (() => {
    try { const v = JSON.parse(text); return v !== null && typeof v === "object"; } catch { return false; }
  })();

  let out = null;
  if (isJson) out = distillJson(text);
  if (out === null && looksLikeTestLog(text)) out = distillTestLog(text, opts);
  // A listing must actually look like one: the tool name alone is not evidence, because the same
  // `bash` tool also runs tests and commands. Path shape decides, so prose is never head/tail cut.
  const lines = splitLines(text);
  if (out === null && looksLikeListing(lines)) out = distillListing(text, opts, tokenSet(toolName, SEARCH_TOKENS));
  if (out === null && tokenSet(toolName, TEST_TOKENS)) out = distillTestLog(text, opts);

  if (typeof out === "string" && out && out !== text && wireShorter(out, text)) return out;
  return null;
}

// ---------------------------------------------------------------------------
// History pass: structuredTrimHistory
// ---------------------------------------------------------------------------

function rowsOf(body, proto) {
  if (!record(body)) return null;
  if (proto === "responses") return Array.isArray(body.input) ? body.input : null;
  if (proto === "gemini") return Array.isArray(body.contents) ? body.contents : null;
  if (proto === "chat" || proto === "anthropic") return Array.isArray(body.messages) ? body.messages : null;
  return null;
}

function withRows(body, proto, rows) {
  const next = { ...body };
  if (proto === "responses") next.input = rows;
  else if (proto === "gemini") next.contents = rows;
  else next.messages = rows;
  return next;
}

function isModelItem(proto, item) {
  if (!record(item)) return false;
  if (proto === "chat" || proto === "anthropic") return item.role === "assistant";
  if (proto === "responses") return item.role === "assistant" || item.type === "function_call"
    || item.type === "custom_tool_call";
  if (proto === "gemini") return item.role === "model";
  return false;
}

// The last model row opens the current turn; anything strictly before it is history.
function turnStart(rows, proto) {
  for (let i = rows.length - 1; i >= 0; i--) if (isModelItem(proto, rows[i])) return i + 1;
  return 0;
}

function callsInItem(proto, item) {
  const out = [];
  if (!record(item)) return out;
  if (proto === "responses") {
    if (item.type === "function_call" || item.type === "custom_tool_call") out.push({ id: item.call_id });
    return out;
  }
  if (proto === "chat") {
    if (Array.isArray(item.tool_calls)) for (const c of item.tool_calls) out.push({ id: record(c) ? c.id : undefined });
    return out;
  }
  if (proto === "anthropic") {
    if (Array.isArray(item.content)) for (const b of item.content) {
      if (record(b) && b.type === "tool_use") out.push({ id: b.id });
    }
    return out;
  }
  if (proto === "gemini" && Array.isArray(item.parts)) {
    for (const p of item.parts) {
      const fc = record(p) && (p.functionCall || p.function_call);
      if (record(fc)) out.push({ id: fc.id });
    }
  }
  return out;
}

function resultsInItem(proto, item) {
  const out = [];
  if (!record(item)) return out;
  if (proto === "responses") {
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") out.push({ id: item.call_id });
    return out;
  }
  if (proto === "chat") {
    if (item.role === "tool" || item.role === "function") out.push({ id: item.tool_call_id });
    return out;
  }
  if (proto === "anthropic") {
    if (Array.isArray(item.content)) for (const b of item.content) {
      if (record(b) && b.type === "tool_result") out.push({ id: b.tool_use_id });
    }
    return out;
  }
  if (proto === "gemini" && Array.isArray(item.parts)) {
    for (const p of item.parts) {
      const fr = record(p) && (p.functionResponse || p.function_response);
      if (record(fr)) out.push({ id: fr.id });
    }
  }
  return out;
}

// The latest complete historical turn opens at this row index (or -1 when there is none). Rows
// strictly before it are eligible; the turn itself and everything after it stay verbatim, because
// that is what the model is still reasoning over.
function latestCompleteTurnStart(rows, proto) {
  let lastModel = -1;
  const groups = [];
  let open = null;
  for (let i = 0; i < rows.length; i++) {
    if (isModelItem(proto, rows[i])) {
      open = { at: i, pending: new Map(), hasCall: false };
      groups.push(open);
      lastModel = i;
      for (const c of callsInItem(proto, rows[i])) {
        open.hasCall = true;
        // An id-less Gemini call occupies one unnamed slot; a named result fills any single slot.
        open.pending.set(typeof c.id === "string" ? c.id : "\u0000" + i + ":" + open.pending.size, true);
      }
      continue;
    }
    if (!open) continue;
    for (const r of resultsInItem(proto, rows[i])) {
      if (typeof r.id === "string" && open.pending.has(r.id)) open.pending.delete(r.id);
      else if (r.id === undefined && proto === "gemini" && open.pending.size === 1) {
        open.pending.delete(open.pending.keys().next().value);
      }
    }
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (!g.hasCall || g.pending.size !== 0) continue;
    if (g.at >= lastModel) continue; // the current turn is never "historical"
    return g.at;
  }
  return -1;
}

// Map each result row to the tool name of the call it pairs with. Unpaired results get no name and
// are left untouched.
function toolNames(rows, proto) {
  const byId = new Map();
  for (let i = 0; i < rows.length; i++) {
    for (const c of callsInItem(proto, rows[i])) {
      if (typeof c.id === "string") byId.set(c.id, toolNameOf(proto, rows[i], c.id));
    }
  }
  const names = new Map();
  for (let i = 0; i < rows.length; i++) {
    for (const r of resultsInItem(proto, rows[i])) {
      if (typeof r.id === "string" && byId.has(r.id)) names.set(i, byId.get(r.id));
    }
  }
  return names;
}

function toolNameOf(proto, item, id) {
  if (proto === "responses") return item.name;
  if (proto === "chat") {
    if (Array.isArray(item.tool_calls)) for (const c of item.tool_calls) {
      if (record(c) && c.id === id && record(c.function)) return c.function.name;
    }
    return item.name;
  }
  if (proto === "anthropic") {
    if (Array.isArray(item.content)) for (const b of item.content) {
      if (record(b) && b.type === "tool_use" && b.id === id) return b.name;
    }
    return undefined;
  }
  if (proto === "gemini" && Array.isArray(item.parts)) {
    for (const p of item.parts) {
      const fc = record(p) && (p.functionCall || p.function_call);
      if (record(fc) && fc.id === id) return fc.name;
    }
  }
  return undefined;
}

function isErrorRow(proto, item) {
  if (proto === "anthropic" && Array.isArray(item.content)) {
    if (item.content.some((b) => record(b) && b.type === "tool_result" && b.is_error === true)) return true;
  }
  if (proto === "gemini" && Array.isArray(item.parts)) {
    for (const p of item.parts) {
      const fr = record(p) && (p.functionResponse || p.function_response);
      if (record(fr) && record(fr.response) && fr.response.error != null) return true;
    }
  }
  return false;
}

// A row carrying a signature, a protected field, or an existing marker is never rewritten.
function rowProtected(row) {
  if (signed(row) || hasProtectedFields(row)) return true;
  let nodes = ROW_SCAN_NODES, hit = false;
  const walk = (value, depth) => {
    if (hit || depth > 8 || --nodes < 0) return;
    if (!value || typeof value !== "object") return;
    if (hasProtectedFields(value)) { hit = true; return; }
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (typeof v === "string") { if (v.indexOf("[") !== -1 && hasStructuredMarker(v)) { hit = true; return; } }
      else walk(v, depth + 1);
    }
  };
  walk(row, 0);
  return hit;
}

// A request with an explicit cache breakpoint anywhere in its prefix is left alone: rewriting
// history would change what that breakpoint marks as cached.
function explicitCache(body, rows, guard) {
  if (record(body) && body.cache_control != null) return true;
  if (guard) return false;
  for (const group of [body && body.system, body && body.tools]) {
    if (Array.isArray(group) && group.some((b) => b && b.cache_control != null)) return true;
  }
  for (const item of rows) {
    if (!record(item)) continue;
    if (item.cache_control != null) return true;
    const blocks = Array.isArray(item.content) ? item.content
      : Array.isArray(item.parts) ? item.parts
      : Array.isArray(item.output) ? item.output : null;
    if (!blocks) continue;
    for (const b of blocks) {
      if (!b) continue;
      if (b.cache_control != null) return true;
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        for (const p of b.content) if (p && p.cache_control != null) return true;
      }
    }
  }
  return false;
}

// A structural copy of one row: containers (objects/arrays) are cloned, scalars and strings are
// shared by reference (strings are immutable, so copying a multi-MB base64 payload would be pure
// waste). This lets the distillation write into nested tool blocks without touching the caller's
// body. `pairs` records clone -> original for every cloned container, so a field-level guard that
// names the ORIGINAL object (the prune preflight's pinnedFields) still matches after the copy.
// Returns undefined when the row exceeds the node cap, so a hostile row fails closed.
function cloneRow(value, budget, pairs) {
  if (--budget.left < 0) return undefined;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    pairs.set(out, value);
    for (let i = 0; i < value.length; i++) {
      const c = cloneRow(value[i], budget, pairs);
      if (c === undefined) return undefined;
      out[i] = c;
    }
    return out;
  }
  if (record(value)) {
    const out = {};
    pairs.set(out, value);
    for (const k of Object.keys(value)) {
      const c = cloneRow(value[k], budget, pairs);
      if (c === undefined) return undefined;
      out[k] = c;
    }
    return out;
  }
  return value;
}

// Distil every writable tool-text field of one history row, on a structural copy of the row. `pairs`
// maps each cloned container back to its original for the field-level pin check.
function distillRow(proto, item, toolName, guard, opts, pairs, recallMap) {
  let changed = false;
  visitText(item, proto, { left: 256 }, (obj, key, tool) => {
    if (!tool) return;
    const original = pairs.get(obj) || obj;
    if (guard && (isPinnedField(guard, original, key) || isPinnedField(guard, obj, key))) return;
    const text = obj[key];
    if (typeof text !== "string") return;
    const out = distillToolOutput(text, toolName, opts);
    if (out === null) return;
    // Reversible pruning: the token names the sidecar-log label for the original. The lookup
    // uses `original` (the pre-clone field) because this row is a clone. If the token would
    // erase the saving, keep the bare distillation.
    const token = recallTokenForField(recallMap || (guard && guard.recallMap), original, key, text, { tool: toolName });
    let next = out;
    if (token) {
      const withToken = out + token;
      next = wireShorter(withToken, text) ? withToken : out;
    }
    obj[key] = next;
    changed = true;
  });
  return changed;
}

export function structuredTrimHistory(body, proto, options, guard, recallMap) {
  if (!record(options) || options.structuredTrim !== true) return undefined;
  const rows = rowsOf(body, proto);
  if (!rows || rows.length < 2) return undefined;
  if (guard && guard.protected) return undefined;
  if (explicitCache(body, rows, guard)) return undefined;
  if (turnStart(rows, proto) === 0) return undefined; // no completed history
  // Eligible rows are strictly before the latest complete historical turn, and anything a live
  // in-request reference or an explicit protected prefix still needs is frozen too (fail-closed).
  const latest = latestCompleteTurnStart(rows, proto);
  if (latest < 0) return undefined;
  const protectedThrough = guard && Number.isSafeInteger(guard.protectedThroughRow) ? guard.protectedThroughRow : -1;
  const names = toolNames(rows, proto);

  const out = rows.slice();
  let changed = false;
  for (let i = 0; i < latest; i++) {
    if (i <= protectedThrough) continue;
    const item = rows[i];
    const name = names.get(i);
    if (name === undefined) continue;
    if (guard && (guard.pinnedRows.has(i) || guard.textSourceRows.has(i))) continue;
    if (isErrorRow(proto, item) || rowProtected(item)) continue;
    // Copy containers first: distillation writes into nested tool blocks, and a shallow copy would
    // let that write reach the caller's original body.
    const pairs = new Map();
    const next = cloneRow(item, { left: ROW_SCAN_NODES }, pairs);
    if (next === undefined) continue; // oversized/hostile row: leave it verbatim
    if (distillRow(proto, next, name, guard, options, pairs, recallMap)) { out[i] = next; changed = true; }
  }
  if (!changed) return undefined;
  return withRows(body, proto, out);
}

export { TRIM_PREFIX, hasStructuredMarker };