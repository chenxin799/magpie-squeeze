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
// planPrune in the same request cannot wipe out the very snapshot the marker points at. The
// pin has two strengths (prefix freeze, borrow #4):
//   - STRONG (`guard.pinnedRows`): the row stays whole. This is the rule for a superseder the
//     model has never seen in full before (a first sighting, or anything without a recall
//     label): the marker's target survives verbatim, exactly as before.
//   - WEAK (`guard.foldSupersederRows`): the row may be head-cut by historyTrim, but planPrune
//     must not marker it and no other stage may rewrite it (the row stays in
//     `guard.textSourceRows`, so fold/images/structured/input stages keep their existing
//     "do not touch this row" treatment). The weak pin applies only when the superseder is a
//     PROVEN RE-READ whose next-turn historyTrim cut is byte-identical to the slim
//     placeholder it went out as last turn: same content seen in an earlier row of the same
//     target group, large enough to have been slimmed, slim on, historyTrim on in head mode
//     with the same head length and no blank-line folding. Then the cut reproduces last
//     turn's bytes exactly — the prefix survives instead of being invalidated by a row that
//     comes back whole. Anything short of that proof keeps the strong pin (fail closed):
//     slim off (safe preset), recall off, no label, first sighting, head-tail/structured
//     trim, or a custom slim head length. The marker's target still survives under a weak
//     pin — as head + recall token, with the full original in the append-only log — it is
//     the whole original that stops being re-sent, not the evidence.
import { signed, visitText, isProseError, geminiEnvelopeFailed } from "./squeeze.text.js";
import { allowWrite } from "./squeeze.images.js";
import { hasProtectedFields, isPinnedField } from "./squeeze.prune.js";
import { hasRewriteMarker } from "./squeeze.chunks.js";
import { recallLabelFor, recallTokenForField } from "./squeeze.recall.js";
import { resolveSlimOptions, isSlimEligible } from "./squeeze.slim.js";
import { resolveOptions as resolveHistoryTrimOptions } from "./squeeze.history.js";
import { READ_TOOL_NAMES, entityFor, coversRange } from "./squeeze.stale.js";

const MAX_ROWS = 4096;
const MAX_FIELDS = 4096;
const MAX_ARGS = 65536;
// The marker names its target, so keep that one printable ASCII line and short.
const MAX_TARGET = 96;
const DEFAULT_MIN_BYTES = 512;
const BYTE_SCAN_LIMIT = 1 << 20;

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

function readTarget(name, args) {
  const info = entityFor(name, args);
  if (!info || info.kind !== "document") return null;
  // The group key is the document entity (info.shape), not the tool name: a
  // re-read of the same file by any tool joins this group (see documentTarget
  // below). The key is internal — the model-visible marker uses `display`.
  return { group: "read", key: info.shape, display: info.path, range: info.range,
    contentBearing: true };
}

// A result from a tool this pass never recognised, whose arguments still carry
// a path: it is a document entity (same group key as a read of that file), but
// its result is not known to contain the file, so it can be folded (as the
// older copy, when a newer read supersedes it) but never supersedes on its own.
// Entity-label staleness (squeeze.stale.js): the entity, not the tool name,
// decides the group; content-bearing decides the superseder.
function documentTarget(name, args) {
  const info = entityFor(name, args);
  if (!info || info.kind !== "document") return null;
  return { group: "document", key: info.shape, display: info.path, range: info.range,
    contentBearing: false };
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
    display: name + " " + parts.join(" "), contentBearing: true,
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
      return { group: "shell", key: "shell\u0000" + command, display: command, contentBearing: true };
    }
  }
  return null;
}

function targetOf(name, args) {
  if (READ_TOOL_NAMES.has(name)) return readTarget(name, args);
  if (SHELLS.has(name)) return shellTarget(args);
  if (DIRS.has(name)) return dirTarget(name, args);
  return documentTarget(name, args);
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
          // A failed envelope is neither a snapshot nor a superseder. The rule is shared with
          // visitText and the recall enumerator (squeeze.text.js geminiEnvelopeFailed), so a
          // result this stage would fold is exactly a result the log holds.
          const failed = geminiEnvelopeFailed(fr.response);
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

function markerFor(entry, top, topOrdinal, map) {
  const marker = "[stale snapshot: " + entry.text.length + " chars of \""
    + sanitize(entry.target.display, MAX_TARGET) + "\" superseded by message "
    + (top.row + 1) + " text " + topOrdinal + "]";
  // The recall token goes AFTER the closing bracket: the snapshotFold marker regex requires the
  // marker to end "... superseded by message N text K]".
  const hint = (entry.target.group === "read" || entry.target.group === "document")
    ? { path: entry.target.display }
    : entry.target.group === "shell" ? { command: entry.target.display } : null;
  const token = recallTokenForField(map, entry.obj, entry.key, entry.text, hint);
  return token ? marker + token : marker;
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
 * @param recallMap the middleware pre-pass label map (or null); used when guard is null
 * @returns how many fields were folded
 */
export function foldSnapshots(body, proto, options, guard, recallMap, beforeWrite, reservedFields) {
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
    if (reservedFields && reservedFields.has(entry.obj)) {
      const keys = reservedFields.get(entry.obj);
      if (keys && keys.has(entry.key)) continue;
    }
    if (guard && (guard.pinnedRows.has(entry.row) || guard.textSourceRows.has(entry.row))) continue;
    if (guard && Number.isInteger(guard.protectedThroughRow) && entry.row <= guard.protectedThroughRow) continue;
    if (entry.failed || failureEnvelope(entry.text) || isProseError(entry.text)) continue; // neither a snapshot nor a superseder
    let list = groups.get(entry.target.key);
    if (!list) groups.set(entry.target.key, (list = []));
    list.push(entry);
  }

  const plans = [], supersedes = new Set(), weakSupersedes = new Set();
  // Weak-pin identity, resolved once per request (see header): the next-turn
  // historyTrim cut reproduces the arrival slim placeholder byte-identically
  // only when slim is on, historyTrim is on in head mode with the same head
  // length, and no blank-line folding rewrites the cut. `historyTrim`
  // missing means default-on (the middleware resolves it the same way);
  // `slimOnArrival` missing means default-on too.
  const recallMapAll = recallMap || (guard && guard.recallMap);
  const trimResolved = resolveHistoryTrimOptions(o.historyTrim === undefined ? true : o.historyTrim, proto);
  const slimOpts = resolveSlimOptions(o.slimOnArrival,
    trimResolved ? trimResolved.maxToolLength : 2000);
  const weakIdentity = slimOpts !== null && trimResolved !== null
    && trimResolved.truncationMode === "head" && trimResolved.foldBlankLines !== true
    && slimOpts.headChars === trimResolved.maxToolLength;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    for (const entry of list) entry.ordinal = ordinalOf(entry.item, proto, entry.obj, entry.key);
    list.sort((a, b) => b.row - a.row || b.ordinal - a.ordinal);
    // The superseder is the newest CONTENT-BEARING result: a read of the file, a
    // read-only inspection, or a directory/search result — something whose text
    // actually contains the snapshot it replaces. A result from an unrecognised
    // tool with a path argument joins the group (document entity) and can be
    // folded, but it never supersedes: the marker it would point at does not
    // contain the file. A group with no content-bearing entry folds nothing.
    const top = list.find((e) => e.target.contentBearing);
    if (!top) continue;
    const topOrdinal = top.ordinal;
    // No ordinal means visitText never reached the superseding field (budget cut-off, or a
    // content array longer than its 256-block walk): the marker would name "text 0", which
    // does not exist. Skip the whole group instead of writing a dangling marker.
    if (topOrdinal === 0) continue;
    for (let i = 1; i < list.length; i++) {
      const older = list[i];
      if (!precedes(older.row, top.row, older.ordinal, topOrdinal)) continue;
      if (older.row >= end) continue; // never touch the current turn's own output
      // Range coverage applies whenever both entries carry a range (read and
      // document groups): a newer ranged read never folds a full-file older
      // copy, and a newer full-file read covers any older range. Shell/dir
      // groups carry no range and skip this check, as before.
      if (top.target.range && older.target.range && !coversRange(top.target.range, older.target.range)) continue;
      const marker = markerFor(older, top, topOrdinal, recallMapAll);
      if (!wireShorter(marker, older.text)) continue;
      plans.push({ entry: older, marker });
      supersedes.add(top);
    }
    if (!supersedes.has(top)) continue;
    // Weak pin? Only when the superseder is a proven re-read: its recall label
    // already appears on an earlier entry of the same target group (same file,
    // identical content — the model saw that exact original in full on its
    // first sighting), and it is slim-eligible at the resolved floor. The
    // label lookup is by object identity in the pre-pass map, so it still
    // names the original even after the older entries above were replaced by
    // markers. Anything unproven keeps the strong pin.
    if (weakIdentity && recallMapAll) {
      const label = recallLabelFor(recallMapAll, top.obj, top.key);
      if (label) {
        const earlier = new Set();
        for (let j = 1; j < list.length; j++) {
          const l = recallLabelFor(recallMapAll, list[j].obj, list[j].key);
          if (l) earlier.add(l);
        }
        if (isSlimEligible(top.text, label, earlier, slimOpts.minChars)) weakSupersedes.add(top);
      }
    }
  }

  if (plans.length) {
    if (!allowWrite(beforeWrite)) return 0;
    for (const plan of plans) plan.entry.obj[plan.entry.key] = plan.marker;
  }

  // Pin the row each marker points at, so historyTrim and planPrune in this same request cannot
  // wipe out the snapshot the marker names. Only historical rows need this: the current turn is
  // never trimmed or pruned, so pinning it would only disable this turn's own dedupe.
  // A weak-pinned row goes to foldSupersederRows instead of pinnedRows: historyTrim may head-cut
  // it to the placeholder bytes it already went out as, while planPrune still must not marker
  // it (see eligible() in squeeze.prune.js). Both strengths stay in textSourceRows, so the
  // fold/images/structured/input stages keep the row untouched.
  if (guard && plans.length) {
    if (!guard.foldSupersederRows) guard.foldSupersederRows = new Set();
    for (const top of supersedes) {
      if (top.row >= end) continue;
      if (weakSupersedes.has(top)) guard.foldSupersederRows.add(top.row);
      else guard.pinnedRows.add(top.row);
      guard.textSourceRows.add(top.row);
    }
  }
  return plans.length;
}
