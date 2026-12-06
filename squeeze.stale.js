// Entity-label staleness scoring (borrow #2 from the dcp / dsh-argp deep dive,
// `~/workspace/research_notes/dcp-dsh-argp-deep-dive-20261205-1347/report.md`
// §2.1, §3.3 P2). dsh-argp tags every tool result `document:<path>` /
// `command:<family>` / `errorcode:<CODE>` / `scope:<dir>` / `tool:<name>` and
// scores retention as superseded > sticky > old/unreferenced, with the focal
// turn protected — a result is stale when a newer result for the same entity
// supersedes it, not merely because it is old or large.
//
// What this module adds to magpie-squeeze, and what it deliberately does not:
//
//   - The label vocabulary already exists (squeeze.recall.js `facetFor`: the
//     recall log keys every pruned original `facet#hash`). This module reuses
//     that vocabulary — `entityFor` returns the same facet string the recall
//     label carries, so a stage can read the entity straight off a recall
//     label (`entityKeyOfLabel`) and agree with the log — and extends it only
//     where a stage needs a label the recall log does not produce: a *shape*
//     (the full identifying arguments, not just the facet) and a *range* (the
//     line range a read covers), which the facet alone cannot carry.
//   - The score plugs into three stage decisions (see the callers):
//       snapshotFold — the fold group for a file is now keyed by the document
//         entity, so a re-read by a tool the fold pass never recognised (any
//         name, as long as its arguments carry a path) still folds against a
//         newer read of the same file. The newer result must still be a
//         content-bearing read: a write/confirmation result never supersedes,
//         because the marker it would point at does not contain the content.
//       toolDedupe — the current-turn field's entity orders the multiHunk
//         fallback tries (same-entity history fields first) and, in the
//         chunks path, lets a same-entity source be found by a 3-line probe
//         when the 6-line probe finds nothing. The diff itself still verifies
//         equality, so the entity only changes *which* candidates are tried,
//         never what counts as a match.
//       historyPrune — the LEGACY greedy pass (cacheAlign:false) orders its
//         prune plan by staleness score instead of pure row order: superseded
//         first, still-current (sticky) last, size as a capped tiebreak, row
//         order after that. A still-current large result is therefore pruned
//         only when that single pass cannot be filled with superseded content —
//         kept longer, not kept forever. The cache-aligned batch path does NOT
//         use the score: it commits candidates in row (age) order so a settled
//         batch and its markers stay byte-identical across appended turns (see
//         the `orderPruneCandidates` note below and squeeze.prune.js).
//   - Fail-closed rules, in one place:
//       * A supersession is same-entity AND same-shape: same file path (with
//         range coverage for reads), the identical full command string, or
//         identical canonical directory/search arguments. Same tool name
//         alone never supersedes; a bare `tool:<name>` entity can neither
//         supersede nor be sticky, and falls back to the existing heuristics
//         unchanged. An error result never supersedes (callers only pass
//         successful results; `supersedes` itself trusts its caller on that,
//         like the fold pass does).
//       * A label alone never deletes content that has no recall label: the
//         score only *orders* prune candidates and *selects* fold/dedupe
//         candidates — every destructive step still goes through the stage's
//         own guards (fold markers carry a recall token when the field was
//         logged; prune markers do the same; dedupe references a surviving
//         in-request copy). A field the recall enumerator never logged has no
//         entity in the dedupe/prune paths and is scored exactly as before.
//       * Scoring is best-effort: `orderPruneCandidates` is called inside a
//         try/catch by its caller and any failure returns the candidates in
//         their existing row order, so a scoring bug can never abort a prune.
//   - Known limits (see also README):
//       * Row-level pairing: the entity for a result row comes from the call
//         paired to that row (the same pairing the recall enumerator uses), so
//         an Anthropic row carrying several tool results shares the last
//         call's entity. One result per row — the common case — is exact.
//       * Stickiness is the focal turn only (the current turn's results), the
//         same "1 focal turn" dsh-argp fixes in its constants. A field can
//         therefore be deferred one turn and pruned the next; that is the
//         working-set deferral, not a resurrection bug — except for one
//         bounded case: a field pruned in an earlier turn whose entity the
//         model re-reads in a *narrower* shape (a ranged read that does not
//         cover the full copy) comes back whole for the turn the model is
//         working on that entity, then is pruned again once superseded. The
//         content is genuinely live in that turn, so the refill is the price
//         of keeping it; it cannot happen without the model touching the
//         entity again.
//       * A re-read the recall enumerator never logged (its text contains a
//         marker-like note such as `[... 42 lines omitted]`, so the log holds
//         no record for it) is still identified as a re-read by entity — but
//         it is NOT slimmed on arrival and its fold/dedupe treatment still
//         requires the usual proof, because there is no log record to recover
//         it from. Entity identity is not a recovery path.
//
// Pure JS, no dependencies; importable from moejs, Bun and Node.

import { facetFor, pairToolCalls } from "./squeeze.recall.js";
import { turnStart } from "./squeeze.history.js";

// Read-like tool names: a result from one of these *contains* the file it names,
// so it can supersede an older copy of the same file. Any other tool with a path
// argument is a document entity too, but its result is not known to contain the
// file — it can be folded (as the older copy) but never supersedes.
export const READ_TOOL_NAMES = new Set(["Read", "read", "read_file", "view_file", "View"]);

const PATH_KEYS = ["file_path", "path", "TargetFile", "AbsolutePath"];
const MAX_PATH_CHARS = 4096;
const MAX_COMMAND_CHARS = 4096;
const FULL_RANGE = { start: 1, end: Infinity };

// The score. Supersession dominates: a superseded result is pruned/folded before
// any merely old or large one. Stickiness is protective but weaker than
// supersession, so a superseded result that is also sticky still goes first
// (100 - 50 > any size term). Size is a capped tiebreak only — it can never
// outweigh supersession or stickiness. Age needs no term: the ordering tiebreak
// is row order, which *is* age order (older rows first).
export const SUPERSEDED_WEIGHT = 100;
export const STICKY_WEIGHT = 50;
export const SIZE_STEP_CHARS = 8192;
export const SIZE_CAP = 10;

export function stalenessScore({ superseded, sticky, bytes }) {
  let score = 0;
  if (superseded) score += SUPERSEDED_WEIGHT;
  if (sticky) score -= STICKY_WEIGHT;
  if (Number.isFinite(bytes) && bytes > 0) {
    score += Math.min(SIZE_CAP, Math.floor(bytes / SIZE_STEP_CHARS));
  }
  return score;
}

// Whether this entity kind can be sticky (live in the focal turn). A bare tool
// name is too coarse — `read_file` recurs in almost every turn — so it is
// neither sticky nor superseding; it falls back to the existing heuristics.
export function isStickyKind(kind) {
  return kind === "document" || kind === "command" || kind === "errorcode";
}

function normalizePath(path) {
  let p = String(path).trim().replace(/\/{2,}/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function numberOf(args, keys) {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

// The line range a read covers; no range parameter at all means the whole file
// (end = Infinity). Moved from squeeze.snapshots.js unchanged.
export function rangeOf(args) {
  const start = numberOf(args, ["offset", "start_line", "StartLine", "startLine"]);
  const limit = numberOf(args, ["limit", "line_count", "LineCount"]);
  const end = numberOf(args, ["end_line", "EndLine", "endLine"]);
  if (start === null && limit === null && end === null) return { start: 1, end: Infinity };
  const s = start === null || start <= 0 ? 1 : Math.floor(start);
  const e = end !== null ? Math.max(s, Math.floor(end))
    : limit !== null ? s + Math.max(1, Math.floor(limit)) - 1 : Infinity;
  return { start: s, end: e };
}

// A newer read supersedes an older one only when it is full-file, identical in
// range, or strictly wider. 1-50 and 51-100 of one file are different snapshots
// and never fold each other. Moved from squeeze.snapshots.js unchanged.
export function coversRange(newer, older) {
  if (!newer || !older) return false;
  if (newer.start > older.start) return false;
  if (older.end === Infinity) return newer.end === Infinity;
  return newer.end >= older.end;
}

function parseArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.length > 65536) return null;
  const s = raw.trimStart();
  if (!s || s[0] !== "{") return null;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function argString(args, keys) {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

// The entity of one tool call: `{ entity, shape, range, contentBearing, kind,
// path?, command? }`, or null when the call carries nothing identifiable.
//   - `entity` is the recall facet (`document:<path>` / `command:<family>` /
//     `errorcode:<CODE>` / `tool:<name>`), sanitized exactly as the recall
//     label is, so it agrees with `entityKeyOfLabel`.
//   - `shape` is the unsanitized internal identity used for supersession: the
//     normalized path, the full trimmed command, or the tool name. Two calls
//     share a shape only when their identifying arguments are identical —
//     sanitization is deliberately NOT applied here, so `a b.js` and `a-b.js`
//     (same facet, different files) never supersede each other.
//   - `range` is the read range for read-like tools, FULL for any other
//     document entity, null otherwise.
//   - `contentBearing` is true only for read-like tools: only their results
//     are known to contain the file they name.
export function entityFor(name, rawArgs) {
  if (typeof name !== "string" || !name) return null;
  const args = parseArgs(rawArgs);
  const hint = { tool: name };
  let path = null, command = null, error = null;
  if (args) {
    path = argString(args, PATH_KEYS);
    if (path && path.length > MAX_PATH_CHARS) path = null;
    command = argString(args, ["command", "CommandLine"]);
    if (command && command.length > MAX_COMMAND_CHARS) command = null;
    error = argString(args, ["error", "code"]);
  }
  if (path) hint.path = path;
  if (command) hint.command = command;
  if (error) hint.error = error;
  const entity = facetFor(hint);
  if (path) {
    const norm = normalizePath(path);
    const readLike = READ_TOOL_NAMES.has(name);
    return {
      entity, shape: "document\0" + norm, range: readLike ? rangeOf(args || {}) : { ...FULL_RANGE },
      contentBearing: readLike, kind: "document", path: norm,
    };
  }
  if (command) {
    const cmd = command.trim();
    return {
      entity, shape: "command\0" + cmd, range: null,
      contentBearing: false, kind: "command", command: cmd,
    };
  }
  if (error) {
    return {
      entity, shape: "errorcode\0" + error.trim().split(/[\s:]/)[0], range: null,
      contentBearing: false, kind: "errorcode",
    };
  }
  return {
    entity, shape: "tool\0" + name, range: null,
    contentBearing: false, kind: "tool",
  };
}

// Whether a newer result (same-entity, successful — the caller guarantees the
// latter, as the fold pass does) makes an older result stale. Same entity AND
// same shape; reads additionally need range coverage. Only document and command
// entities can supersede: an errorcode never does (error results are never
// pruned or folded), and a bare tool name never does (too coarse — `read_file`
// of one file does not supersede `read_file` of another).
// Note the deliberate asymmetry with snapshotFold: for *prune ordering* a newer
// write result for the same path DOES supersede an older read (the file
// changed, so the old content is stale), while fold still requires a
// content-bearing superseder because its marker must name a surviving copy of
// the content. Prune ordering only reorders recoverable candidates; fold
// rewrites the reference itself.
export function supersedes(newer, older) {
  if (!newer || !older) return false;
  if (newer.kind !== "document" && newer.kind !== "command") return false;
  if (newer.entity !== older.entity || newer.shape !== older.shape) return false;
  if (newer.range && older.range) return coversRange(newer.range, older.range);
  return true;
}

// The entity (facet) carried by a recall label `facet#hash`, or null. The facet
// is the entity vocabulary shared with the log; the hash is the content identity
// and is NOT part of the entity — two different contents of the same file share
// the entity but not the label.
export function entityKeyOfLabel(label) {
  if (typeof label !== "string") return null;
  const i = label.lastIndexOf("#");
  if (i <= 0) return null;
  return label.slice(0, i);
}

// Whether one result row's tool result is a success, for supersession: only a
// successful result can supersede. Unknown row shapes fail closed (false). The
// candidate side never needs this — prune candidates are already valid-only.
function resultSucceeded(row, proto) {
  if (!row || typeof row !== "object") return false;
  if (proto === "anthropic") {
    if (row.role !== "user" || !Array.isArray(row.content)) return false;
    let seen = false;
    for (const b of row.content) {
      if (!b || typeof b !== "object" || b.type !== "tool_result") continue;
      seen = true;
      if (b.is_error !== undefined && b.is_error !== false) return false;
    }
    return seen;
  }
  if (proto === "chat") {
    if (row.role !== "tool" && row.role !== "function") return false;
    return row.is_error !== true;
  }
  if (proto === "responses") {
    if (row.type !== "function_call_output" && row.type !== "custom_tool_call_output") return false;
    return row.status === undefined || row.status === "completed";
  }
  if (proto === "gemini") {
    if (row.role !== "user" || !Array.isArray(row.parts)) return false;
    let seen = false;
    for (const p of row.parts) {
      if (!p || typeof p !== "object") continue;
      const fr = p.functionResponse != null ? p.functionResponse : p.function_response;
      if (!fr || typeof fr !== "object" || !fr.response || typeof fr.response !== "object") continue;
      seen = true;
      if (fr.response.error != null) return false;
    }
    return seen;
  }
  return false;
}

// Order historyPrune candidates by staleness score (see the header): superseded
// first, still-current (sticky in the focal turn) last, larger first within a
// class, row order (age order) after that. Returns a new array; the input is
// left untouched. Best-effort by contract: the caller wraps this in try/catch
// and falls back to the input order on any failure, so scoring can never abort
// a prune. `candidates` are the `{ row, obj, key, bytes, ... }` records from
// `collectResults`; `rows` is the request's row array; `proto` the protocol.
//
// This ordering is used only by the LEGACY greedy pass (cacheAlign:false). The
// cache-aligned batch path must NOT use it: none of the score's inputs is
// monotone while turns are appended (a later larger result raises size, a newer
// same-entity result turns supersession on, the focal turn advances and flips
// stickiness), so a candidate that already went out with a marker can be lifted
// ahead of a still-waiting one, reorder the batch, and withdraw that marker — its
// original text re-sent. The batch path commits in row order instead
// (squeeze.prune.js `planPruneStrict`), which never moves a settled row.
export function orderPruneCandidates(candidates, rows, proto) {
  if (!Array.isArray(candidates) || candidates.length < 2) return candidates;
  if (!Array.isArray(rows)) return candidates;
  const byRow = pairToolCalls(rows, proto);
  const infos = new Map(); // result row -> entity info
  for (const [row, call] of byRow) {
    if (!call) continue;
    const info = entityFor(call.name, call.args);
    if (info) infos.set(row, info);
  }
  if (infos.size === 0) return candidates;
  // Focal turn (current turn): entities of its results. Only sticky kinds count.
  const start = turnStart(rows, proto);
  const focal = new Set();
  for (const [row, info] of infos) {
    if (row >= start && isStickyKind(info.kind)) focal.add(info.entity);
  }
  // Successful results, newest-first, for supersession checks. A result row is
  // in `infos` only when paired with a call; `resultSucceeded` needs the row.
  const successful = [];
  for (const [row, info] of infos) {
    if (resultSucceeded(rows[row], proto)) successful.push({ row, info });
  }
  successful.sort((a, b) => b.row - a.row);
  const scored = candidates.map((c) => {
    const info = infos.get(c.row) || null;
    let superseded = false, sticky = false;
    if (info) {
      sticky = focal.has(info.entity);
      for (const later of successful) {
        if (later.row <= c.row) break; // successful is newest-first
        if (supersedes(later.info, info)) { superseded = true; break; }
      }
    }
    return { c, score: stalenessScore({ superseded, sticky, bytes: c.bytes }) };
  });
  // Array.prototype.sort is stable: equal scores keep row order (age order).
  scored.sort((a, b) => b.score - a.score || a.c.row - b.c.row);
  return scored.map((s) => s.c);
}
