// Stale same-target snapshot folding (snapshotFold).
//
// A long coding conversation keeps re-reading the same file (Read / read_file / view_file) or
// re-running the same read-only inspection (git status, git diff, ls, ...). The older copies are
// stale the moment a newer successful result for the same *target* arrives, yet they stay in the
// request below the historyPrune byte trigger and cost hundreds of KB. This pass replaces an older
// copy in place with one ASCII line that names the newer one:
//
//   [stale snapshot: 5120 chars of "src/app.js" superseded by message 7 text 1]
//
// It is deliberately conservative — a wrongly folded copy is unrecoverable for the model:
//   - only a newer, successful result for the same target supersedes; the marker always names a
//     result that survives this request;
//   - a Read only supersedes when the newer read is full-file, has the exact same range, or its
//     range strictly covers the older one (different slices of one file never fold each other);
//   - a shell command only when the trimmed command is identical and starts with a strictly
//     read-only prefix, with no redirection, pipe, sequence or substitution anywhere in it;
//   - error results, signed/protected fields, fields carrying a plugin marker, and every row the
//     prune preflight pinned are left verbatim;
//   - only historical rows (before the current turn) are ever folded.
//
// When the prune preflight ran, the superseding row is pinned in `guard` so historyTrim and
// planPrune in the same request cannot wipe out the very snapshot the marker points at.
import { signed, visitText } from "./squeeze.text.js";
import { hasProtectedFields, isPinnedField } from "./squeeze.prune.js";
import { hasRewriteMarker } from "./squeeze.chunks.js";

const MAX_ROWS = 4096;
const MAX_FIELDS = 4096;
const MAX_ARGS = 65536;
// The marker names its target, so keep that one printable ASCII line and short.
const MAX_TARGET = 96;
const DEFAULT_MIN_BYTES = 512;
const BYTE_SCAN_LIMIT = 1 << 20;

const READS = new Set(["Read", "read", "read_file", "view_file", "View"]);
const SHELLS = new Set(["Bash", "bash", "run_command", "execute"]);
// Directory / search tools: only the arguments that decide *which* result set a call returns take
// part in the target key, so an unrelated knob never merges two different targets.
const DIR_KEYS = {
  list_dir: ["path", "AbsolutePath", "TargetDirectory", "depth"],
  LS: ["path", "depth"],
  find_by_name: ["Pattern", "pattern", "path", "glob", "type", "case_sensitive"],
  Glob: ["pattern", "path"],
  grep_search: ["Query", "query", "SearchPath", "Includes", "Match", "case_sensitive"],
  Grep: ["pattern", "path", "glob", "type", "multiline", "head_limit", "output_mode", "case_sensitive"],
};
// The argument a directory/search call cannot be identified without; absent => no target at all.
const DIR_PRIMARY = {
  list_dir: "path", LS: "path", find_by_name: "Pattern", Glob: "pattern",
  grep_search: "Query", Grep: "pattern",
};
const DIRS = new Set(Object.keys(DIR_KEYS));

// A shell command is a snapshot only when it merely inspects: an exact known prefix, no shell
// metacharacter anywhere, and no known-mutating program or option.
const SHELL_READONLY = ["git status", "git diff", "git log", "ls", "find", "pwd",
  "cat", "head", "tail", "wc"];
const SHELL_FORBIDDEN = /[<>|;&$`\n\r]/;
const SHELL_MUTATING = /(?:^|\s)(?:-delete|-exec|-execdir|-ok|-okdir|-fprint\w*|-fprintf|tee|xargs|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|sudo)\b|--output\b|--out-file\b/;

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function integer(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

// ---------------------------------------------------------------------------
// JSON wire bytes (same arithmetic as squeeze.history.js): a marker is only adopted when it is
// strictly shorter on the wire than the text it replaces, never merely one character shorter.
// ---------------------------------------------------------------------------

function jsonStrBytes(s, stop) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      if (c === 0x22 || c === 0x5c || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) n += 2;
      else if (c < 0x20) n += 6;
      else n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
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
// Target keys
// ---------------------------------------------------------------------------

// One printable ASCII line, no JSON-escapable quote, bounded: the marker is model-visible text.
function sanitize(text, max) {
  let out = "", space = false;
  for (let i = 0; i < text.length && out.length < max; i++) {
    const c = text.charCodeAt(i);
    let ch;
    if (c >= 0xd800 && c <= 0xdbff) { ch = "?"; if (i + 1 < text.length) i++; }
    else if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) ch = " ";
    else if (c === 0x22) ch = "'";
    else if (c >= 0x20 && c <= 0x7e) ch = text[i];
    else ch = "?";
    if (ch === " ") { if (space || out.length === 0) continue; space = true; }
    else space = false;
    out += ch;
  }
  return out.trimEnd();
}

function numberOf(args, keys) {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

// The line range a read covers; no range parameter at all means the whole file (end = Infinity).
function rangeOf(args) {
  const start = numberOf(args, ["offset", "start_line", "StartLine", "startLine"]);
  const limit = numberOf(args, ["limit", "line_count", "LineCount"]);
  const end = numberOf(args, ["end_line", "EndLine", "endLine"]);
  if (start === null && limit === null && end === null) return { start: 1, end: Infinity };
  const s = start === null || start <= 0 ? 1 : Math.floor(start);
  const e = end !== null ? Math.max(s, Math.floor(end))
    : limit !== null ? s + Math.max(1, Math.floor(limit)) - 1 : Infinity;
  return { start: s, end: e };
}

// A newer read supersedes an older one only when it is full-file, identical in range, or strictly
// wider. 1-50 and 51-100 of one file are different snapshots and never fold each other.
function coversRange(newer, older) {
  if (!newer || !older) return false;
  if (newer.start > older.start) return false;
  if (older.end === Infinity) return newer.end === Infinity;
  return newer.end >= older.end;
}

function readTarget(args) {
  if (!record(args)) return null;
  let path = null;
  for (const key of ["file_path", "path", "TargetFile", "AbsolutePath"]) {
    if (typeof args[key] === "string" && args[key]) { path = args[key].trim(); break; }
  }
  if (!path || path.length > 4096) return null;
  return { group: "read", key: "read\u0000" + path, display: path, range: rangeOf(args) };
}

function dirTarget(name, args) {
  if (!record(args)) return null;
  const primary = DIR_PRIMARY[name];
  if (typeof args[primary] !== "string" && typeof args[primary] !== "number") return null;
  const parts = [];
  for (const key of DIR_KEYS[name].slice().sort()) {
    const value = args[key];
    if (value === undefined) continue;
    // An unrecognised structured argument could change the result set; stay conservative.
    if (value !== null && typeof value === "object") return null;
    if (String(value).length > 512) return null;
    parts.push(key + "=" + String(value));
  }
  if (!parts.length) return null;
  return {
    group: "dir", key: "dir\u0000" + name + "\u0000" + parts.join("\u0001"),
    display: name + " " + parts.join(" "),
  };
}

function shellTarget(args) {
  if (!record(args)) return null;
  const raw = typeof args.command === "string" ? args.command
    : typeof args.CommandLine === "string" ? args.CommandLine : null;
  if (raw === null) return null;
  const command = raw.trim();
  if (!command || command.length > 4096) return null;
  if (SHELL_FORBIDDEN.test(command) || SHELL_MUTATING.test(command)) return null;
  for (const prefix of SHELL_READONLY) {
    if (command === prefix || (command.startsWith(prefix) && /\s/.test(command[prefix.length]))) {
      return { group: "shell", key: "shell\u0000" + command, display: command };
    }
  }
  return null;
}

function targetOf(name, args) {
  if (READS.has(name)) return readTarget(args);
  if (SHELLS.has(name)) return shellTarget(args);
  if (DIRS.has(name)) return dirTarget(name, args);
  return null;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// The current turn is every row after the last model/assistant row; only earlier rows may be folded.
function isModelRow(proto, item) {
  if (!record(item)) return false;
  if (proto === "chat" || proto === "anthropic") return item.role === "assistant";
  if (proto === "responses") {
    return item.role === "assistant" || item.type === "function_call" || item.type === "custom_tool_call";
  }
  if (proto === "gemini") return item.role === "model";
  return false;
}

function historyEnd(rows, proto) {
  for (let i = rows.length - 1; i >= 0; i--) if (isModelRow(proto, rows[i])) return i + 1;
  return 0;
}

function parseArgs(raw) {
  if (record(raw)) return raw;
  if (typeof raw !== "string" || raw.length > MAX_ARGS) return null;
  try {
    const value = JSON.parse(raw);
    return record(value) ? value : null;
  } catch { return null; }
}

// A structured failure envelope is not a successful snapshot even when the protocol says success.
function failureEnvelope(text) {
  const head = text.trimStart();
  if (head[0] !== "{" || text.length > 262144) return false;
  let o;
  try { o = JSON.parse(text); } catch { return false; }
  if (!record(o)) return false;
  if (o.error != null && o.error !== false) return true;
  if (o.ok === false || o.success === false) return true;
  if (typeof o.status === "string" && !["success", "ok", "passed", "completed"].includes(o.status.toLowerCase())) return true;
  for (const k of ["exit_code", "exitCode", "returncode", "return_code"]) {
    if (o[k] !== undefined && o[k] !== 0 && o[k] !== "0") return true;
  }
  return false;
}

// Text ordinal of one field, counted the way the delta markers count it ("message N text K").
function ordinalOf(item, proto, targetObj, targetKey) {
  let n = 0, found = 0;
  visitText(item, proto, { left: MAX_FIELDS }, (obj, key) => {
    n++;
    if (!found && obj === targetObj && key === targetKey) found = n;
  });
  return found;
}

// Every tool result field in the request, paired with the call it answers. Field selection mirrors
// visitText so this pass and the trim/dedupe passes see the same owners.
function collect(rows, proto, minBytes) {
  const out = [];
  let calls = new Map();
  let pending = [], pendingIndex = 0;
  const n = Math.min(rows.length, MAX_ROWS);
  const add = (row, item, obj, key, text, call, failed) => {
    if (typeof text !== "string" || text.length < minBytes) return;
    if (hasRewriteMarker(text)) return; // an already-rewritten field is never folded again
    const target = call && targetOf(call.name, call.args);
    if (!target) return;
    out.push({ row, item, obj, key, text, target, failed, ordinal: 0 });
  };

  for (let i = 0; i < n; i++) {
    const item = rows[i];
    if (!record(item) || signed(item)) { pending = []; pendingIndex = 0; continue; }
    if (proto === "anthropic") {
      if (!Array.isArray(item.content)) continue;
      if (item.role === "assistant") {
        for (const b of item.content) {
          if (!record(b) || b.type !== "tool_use") continue;
          if (typeof b.id !== "string" || !b.id || typeof b.name !== "string") continue;
          calls.set(b.id, { name: b.name, args: record(b.input) ? b.input : null });
        }
      } else if (item.role === "user") {
        for (const b of item.content) {
          if (!record(b) || signed(b) || b.type !== "tool_result") continue;
          const call = calls.get(b.tool_use_id);
          if (!call) continue;
          // Only an omitted or explicit `false` is a success; any other value is not evidence of one.
          const failed = b.is_error !== undefined && b.is_error !== false;
          const inner = b.content;
          if (typeof inner === "string") add(i, item, b, "content", inner, call, failed);
          else if (Array.isArray(inner) && inner.length <= 256) {
            for (const p of inner) {
              if (!record(p) || signed(p) || p.type !== "text") continue;
              add(i, item, p, "text", p.text, call, failed);
            }
          }
        }
      }
    } else if (proto === "chat") {
      if (item.role === "assistant") {
        if (!Array.isArray(item.tool_calls) || item.tool_calls.length > 256) continue;
        for (const c of item.tool_calls) {
          if (!record(c) || !record(c.function) || typeof c.id !== "string") continue;
          if (typeof c.function.name !== "string") continue;
          calls.set(c.id, { name: c.function.name, args: parseArgs(c.function.arguments) });
        }
      } else if (item.role === "tool") {
        const call = calls.get(item.tool_call_id);
        if (call) add(i, item, item, "content", item.content, call, item.is_error === true);
      }
    } else if (proto === "responses") {
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        if (typeof item.call_id !== "string" || typeof item.name !== "string") continue;
        const args = parseArgs(item.type === "custom_tool_call" ? item.input : item.arguments);
        calls.set(item.call_id, { name: item.name, args });
      } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        if (typeof item.call_id !== "string") continue;
        const call = calls.get(item.call_id);
        if (!call) continue;
        const failed = item.is_error === true
          || (item.status !== undefined && item.status !== "completed");
        const output = item.output;
        if (typeof output === "string") add(i, item, item, "output", output, call, failed);
        else if (Array.isArray(output) && output.length <= 256) {
          for (const p of output) {
            if (!record(p) || signed(p)) continue;
            if (p.type !== "text" && p.type !== "input_text" && p.type !== "output_text") continue;
            add(i, item, p, "text", p.text, call, failed);
          }
        }
      }
    } else if (proto === "gemini") {
      if (!Array.isArray(item.parts) || item.parts.length > 256) continue;
      if (item.role === "model") {
        pending = []; pendingIndex = 0;
        for (const p of item.parts) {
          if (!record(p) || signed(p)) continue;
          const fc = p.functionCall || p.function_call;
          if (!record(fc) || typeof fc.name !== "string") continue;
          const call = { name: fc.name, args: record(fc.args) ? fc.args : null };
          if (typeof fc.id === "string" && fc.id) calls.set(fc.id, call);
          else pending.push(call);
        }
      } else if (item.role === "user") {
        for (const p of item.parts) {
          if (!record(p) || signed(p)) continue;
          const fr = p.functionResponse || p.function_response;
          if (!record(fr) || !record(fr.response)) continue;
          // An explicit id pairs by id; otherwise position pairs it with the same row's calls.
          const call = typeof fr.id === "string" && fr.id ? calls.get(fr.id) : pending[pendingIndex++];
          if (!call) continue;
          const failed = fr.response.error != null;
          for (const key of ["output", "result", "content", "stdout"]) {
            if (typeof fr.response[key] === "string") {
              add(i, item, fr.response, key, fr.response[key], call, failed);
            }
          }
        }
      }
    }
  }
  return out;
}

function markerFor(entry, top, topOrdinal) {
  return "[stale snapshot: " + entry.text.length + " chars of \""
    + sanitize(entry.target.display, MAX_TARGET) + "\" superseded by message "
    + (top.row + 1) + " text " + topOrdinal + "]";
}

// Position within the request: row first, then text ordinal inside the row.
function precedes(a, b, ordA, ordB) {
  return a < b || (a === b && ordA < ordB);
}

/**
 * Fold stale same-target snapshots in place.
 *
 * @param body     the request JSON tree
 * @param proto    "anthropic" | "chat" | "responses" | "gemini"
 * @param options  request options; `snapshotFold: false` disables it, `minBytes` sets the floor
 * @param guard    the historyPrune preflight result (or null): pins what must stay verbatim
 * @returns how many fields were folded
 */
export function foldSnapshots(body, proto, options, guard) {
  const o = record(options) ? options : {};
  // Default-on: only an explicit `false` disables it. A request that turned historyPrune off keeps
  // its history byte-identical unless snapshot folding was asked for by name.
  if (o.snapshotFold === false) return 0;
  if (o.historyPrune === false && o.snapshotFold !== true) return 0;
  if (guard && guard.protected) return 0;

  const rows = proto === "responses" ? body && body.input
    : proto === "gemini" ? body && body.contents
      : proto === "chat" || proto === "anthropic" ? body && body.messages : null;
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > MAX_ROWS) return 0;
  const end = historyEnd(rows, proto);
  if (end < 1) return 0;

  const minBytes = integer(o.minBytes, DEFAULT_MIN_BYTES, 0, 1 << 20);
  const found = collect(rows, proto, minBytes);
  if (found.length < 2) return 0;

  const groups = new Map();
  for (const entry of found) {
    // A failed result is never folded and never supersedes; it stays in the group only so its
    // position is known when picking the newest *successful* snapshot.
    if (signed(entry.obj) || hasProtectedFields(entry.obj)) continue;
    if (entry.item !== entry.obj && (signed(entry.item) || hasProtectedFields(entry.item))) continue;
    if (isPinnedField(guard, entry.obj, entry.key)) continue;
    if (guard && (guard.pinnedRows.has(entry.row) || guard.textSourceRows.has(entry.row))) continue;
    if (guard && Number.isInteger(guard.protectedThroughRow) && entry.row <= guard.protectedThroughRow) continue;
    if (entry.failed || failureEnvelope(entry.text)) continue; // neither a snapshot nor a superseder
    let list = groups.get(entry.target.key);
    if (!list) groups.set(entry.target.key, (list = []));
    list.push(entry);
  }

  const plans = [], supersedes = new Set();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    for (const entry of list) entry.ordinal = ordinalOf(entry.item, proto, entry.obj, entry.key);
    list.sort((a, b) => b.row - a.row || b.ordinal - a.ordinal);
    // The newest eligible result is the snapshot every older copy points at; it is never folded.
    const top = list[0];
    const topOrdinal = top.ordinal;
    for (let i = 1; i < list.length; i++) {
      const older = list[i];
      if (!precedes(older.row, top.row, older.ordinal, topOrdinal)) continue;
      if (older.row >= end) continue; // never touch the current turn's own output
      if (top.target.group === "read" && !coversRange(top.target.range, older.target.range)) continue;
      const marker = markerFor(older, top, topOrdinal);
      if (!wireShorter(marker, older.text)) continue;
      plans.push({ entry: older, marker });
      supersedes.add(top);
    }
  }

  for (const plan of plans) plan.entry.obj[plan.entry.key] = plan.marker;

  // Pin the row each marker points at, so historyTrim and planPrune in this same request cannot
  // wipe out the snapshot the marker names. Only historical rows need this: the current turn is
  // never trimmed or pruned, so pinning it would only disable this turn's own dedupe.
  if (guard && plans.length) {
    for (const top of supersedes) {
      if (top.row >= end) continue;
      guard.pinnedRows.add(top.row);
      guard.textSourceRows.add(top.row);
    }
  }
  return plans.length;
}