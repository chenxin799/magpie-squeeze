// In-place slimming on arrival (borrow #5 from the dcp / dsh-argp deep dive,
// `~/workspace/research_notes/dcp-dsh-argp-deep-dive-20261205-1347/report.md`
// §2.2, §3.3 P5). dsh-argp 2.3.1 swaps eligible large tool results for a
// placeholder marker ON ARRIVAL, while the results the model is about to
// operate on next are NOT swapped on arrival — they are trimmed in place when
// compaction fires ("deferred rather than exempt"). Their paired bench (same
// batch, slim on/off): cost -64%, total runtime -32%, prefix-cache hit
// +4.2pp, quality difference 0.
//
// Definitions, as implemented in this plugin (see the middleware's current-row
// loop for the wiring):
//
//   - "Arrival" is the current turn: the rows after the last model item
//     (`turnStart`), processed by the middleware's current-row `visitText`
//     loop. The Bun hook runs first (recall logging from the pristine body,
//     L2 summarization, image planning) but slims no text; `historyTrim` and
//     `historyPrune` only ever touch rows before the last model item
//     (`planPrune` candidates exclude the latest complete group), so the
//     current row is the only place a result first appears to the plugin —
//     and it is otherwise untouched except by `toolDedupe` (exact / line
//     delta against history) and opt-in `truncateToolText`.
//
//   - The "working set" is a current-turn result the model has NOT seen in
//     full before: a first sighting of a (facet, content-hash) pair, or any
//     result with no recall label (recall off, below the log floor, over the
//     scan budget). It is deferred, not exempt: it is left whole on arrival,
//     and when the next turn makes it history, `historyTrim` head-cuts it
//     (and `historyPrune` may marker it). This covers file-class results the
//     model is about to operate on next (a first read of a file), fresh
//     command / test output, and anything unlabelled. A working-set field is
//     never slimmed, however large it is.
//
//   - Eligible for arrival slimming: a current-turn result that is a
//     RE-READ: its recall label (`facet#hash` of tool / path / command +
//     content, from the pre-pass map) already appears in a history row, AND
//     the field is at least `minChars` long, AND it is not an error
//     (`isProseError` first-line check; Anthropic `is_error` blocks are
//     already skipped by `visitText`), AND it is not already a cut stub
//     (`...[truncated]` — e.g. the same body object passed through
//     `onRequest` twice), AND it is not pinned / protected / referenced (the
//     same guard checks the dedupe / truncate branches apply). The label is
//     the key: a field the recall enumerator never logged has no label and
//     is never eligible — including an original whose text contains
//     marker-like text such as `[... 42 lines omitted]` (the enumerator
//     skips it as "already rewritten upstream", a pre-existing recall rule
//     that also leaves such fields token-less under historyTrim). That is
//     the fail-closed side of the design: never destroy content that cannot
//     be recovered. The model has already seen an eligible field's exact
//     original in full — on its first sighting, when it was the working set
//     and went out whole — so replacing it with the head cut loses no new
//     information.
//
//   - The placeholder is exactly `historyTrim`'s head cut of the same field
//     (head + `\n...[truncated]` + ` [recall: facet#hash]`), with `headChars`
//     defaulting to `historyTrim`'s effective `maxToolLength`. Under
//     `historyTrim`'s default head mode the placeholder is byte-identical to
//     what `historyTrim` will produce for the same field when it becomes
//     history next turn, so a slimmed re-read adds no prefix-cache
//     invalidation of its own — it removes one (the turn-t full text vs
//     turn-t+1 trimmed text mismatch disappears for slimmed fields). When
//     the user sets `historyTrim.truncationMode: "head-tail"`, the identity
//     does not hold (arrival uses head, next-turn history uses head-tail)
//     and the slimmed field invalidates the prefix at that row, as a
//     working-set field would in the baseline.
//
//   - Recovery: the original is in the append-only recall log. The hook logs
//     it from the pristine body before any mutation, the middleware's
//     pre-pass labels it, and the placeholder's token names the label, so
//     the model (or the operator, via the `magpie-squeeze_recall_history`
//     MCP tool / `magpie-squeeze-recall` CLI) can fetch the original
//     verbatim. Slimming requires a label: with recall off (or a field the
//     pre-pass did not log) there is no proof of a prior sighting and no
//     recovery path, so the stage is inert — fail closed, never destroy
//     content that cannot be recovered.
//
//   - Threshold: `minChars` defaults to 8192 — four times the 2000-char
//     head kept, so every slimmed field saves at least ~6000 chars, and the
//     same scale as the host pre-prune threshold dsh-argp uses inside its
//     compaction transaction (~8192 chars, deep-dive report §2.6). Below
//     that the saving is small relative to the churn, and the model usually
//     needs the whole short result. `headChars` defaults to 2000, following
//     `historyTrim`'s `maxToolLength` when the user customized it, so the
//     cache-identity property above survives a customized trim length.
//
//   - No double-trimming: a slimmed field `return`s from the current-row
//     loop before dedupe / truncate see it. On the next turn the client
//     re-sends the original and the deterministic cut + deterministic label
//     reproduce the identical placeholder, so the placeholder is stable
//     across turns; if the same body object is passed through `onRequest`
//     twice without restoring, the second pass sees the placeholder — it
//     carries the `...[truncated]` signature and is far below `minChars` —
//     and leaves it byte-identical.
//
//   - Prefix-cache interaction (measured on the 8-turn fixture): the
//     byte-identity property holds only while the next turn's history pass
//     actually cuts the field. `snapshotFold` used to pin a current-turn
//     superseding row whole the next turn (strong pin), so a slimmed re-read
//     that became a fold superseder came back whole and invalidated the
//     prefix the slimmed turn built (turn 4: reuse 2→1). That is now repaired
//     by the two-tier pin in squeeze.snapshots.js: a superseder that is a
//     proven re-read gets the WEAK pin (`guard.foldSupersederRows`) —
//     historyTrim head-cuts it to the same placeholder bytes it went out as,
//     planPrune still must not marker it — so the prefix survives and the
//     bytes stay saved. A first-sighting superseder keeps the strong pin
//     (whole), because no prior slim placeholder exists to reproduce. The
//     remaining per-turn invalidation cost is structural and stateless rules
//     cannot remove it: the previous turn's working set becomes history and
//     gets its first historyTrim cut, which differs from the whole form it
//     went out as. Removing that would mean cutting the working set on
//     arrival (a quality risk the working-set deferral exists to avoid) or
//     batching all history rewrites into rare compaction transactions
//     (borrow #4 in full: fewer refills, but non-compaction turns send
//     history whole, so the replay's per-turn saved % falls — measured as
//     an explicit alternative, not implemented here).
//
//   - Family gate: arrival slimming is a sub-switch of the current-turn dedupe
//     family, not a fully independent stage. It only runs when `toolDedupe`
//     is on (the family master switch — `toolDedupe:false` leaves the current
//     turn verbatim, as the capability matrix pins), and only after dedupe
//     produced no replacement for the field. An exact dedupe collapse
//     ("[identical to ...]") is strictly shorter than the slim placeholder
//     and keeps the content in-request via the reference, so dedupe wins
//     when it applies; slimming fires for the re-reads dedupe cannot collapse
//     (history already trimmed/folded, no exact/line match). `slimOnArrival`
//     on its own never re-enables current-turn rewriting once toolDedupe is
//     off — the gate is applied by the caller (the middleware), not by the
//     option resolver below.
//
//   - Safe preset: arrival slimming is OFF under `preset: "safe"`. It is a
//     lossy rewrite of the current turn (the model loses the full re-read
//     text in this request), and the safe preset keeps the current turn
//     byte-for-byte except for dedupe (which references a surviving
//     in-request copy). An explicit `slimOnArrival: true` under safe still
//     wins, as with every preset value.
//
// Pure JS, no dependencies; importable from moejs, Bun and Node.

import { cutText, turnStart } from "./squeeze.history.js";
import { recallFacetFor, recallLabelFor } from "./squeeze.recall.js";
import { isProseError, visitText } from "./squeeze.text.js";

// Default floor: a result must be at least this long (UTF-16 code units) to be
// slimmed on arrival. 4x the head kept (2000), same scale as the dsh-argp host
// pre-prune threshold (~8192 chars).
export const SLIM_DEFAULT_MIN_CHARS = 8192;
// Default head kept: historyTrim's maxToolLength default (2000). The middleware
// passes historyTrim's effective maxToolLength as the fallback, so a customized
// trim length keeps the placeholder byte-identical to next-turn historyTrim.
export const SLIM_DEFAULT_HEAD_CHARS = 2000;

const MIN_MIN_CHARS = 1024;
// The placeholder's own signature: historyTrim's truncation suffix, in head or
// head-tail form. Deliberately narrower than hasRewriteMarker: that matcher
// also fires on a bare omission note such as `[... 42 lines omitted]` in the
// ORIGINAL tool output, which loose pinning does not treat as a marker —
// blocking on it would refuse to slim exactly the re-reads the stage exists
// for. Real squeeze markers are already excluded by the loop's isPinnedField
// guard (loose mode pins them); this check only stops re-cutting a stub this
// stage (or historyTrim) already wrote.
const PLACEHOLDER_RE = /\.\.\.\[truncated\b/;
const MAX_MIN_CHARS = 1024 * 1024;
const MIN_HEAD_CHARS = 256;
const MAX_HEAD_CHARS = 1000000;
// History-label walk bound: one shared field budget for the whole history, the
// same scale as the middleware's per-row MAX_HISTORY_FIELDS (4096).
const HISTORY_LABEL_FIELDS = 4096;

function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

// Resolve the raw `slimOnArrival` option. Returns null when the stage is off.
//   false            -> off.
//   true / undefined -> defaults (minChars 8192, headChars = fallback, i.e.
//                       historyTrim's effective maxToolLength, else 2000).
//   { minChars, headChars } -> clamped values; minChars is raised to at least
//                       headChars + 1 (a field no longer than the head we keep
//                       can never shrink, so there is nothing to look up).
//   anything else    -> off (an unknown value never silently enables a lossy
//                       rewrite, following historyTrim's resolveOptions).
export function resolveSlimOptions(raw, fallbackHeadChars) {
  if (raw === false) return null;
  const headFallback = clampInt(fallbackHeadChars, SLIM_DEFAULT_HEAD_CHARS, MIN_HEAD_CHARS, MAX_HEAD_CHARS);
  if (raw === true || raw === undefined) {
    return { minChars: SLIM_DEFAULT_MIN_CHARS, headChars: headFallback };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const headChars = clampInt(raw.headChars, headFallback, MIN_HEAD_CHARS, MAX_HEAD_CHARS);
  const minChars = Math.max(
    clampInt(raw.minChars, SLIM_DEFAULT_MIN_CHARS, MIN_MIN_CHARS, MAX_MIN_CHARS),
    headChars + 1,
  );
  return { minChars, headChars };
}

// The set of recall labels carried by history tool-result fields (rows before
// the last model item). A current-turn field whose label is in this set is a
// re-read: the model has already seen that exact original in full. Built from
// the pristine body, before the first mutation; labels come from the pre-pass
// recall map, so they survive later in-place rewrites of the history fields.
export function buildHistoryLabels(rows, proto, recallMap, allowedFacets) {
  const labels = new Set();
  if (!Array.isArray(rows) || !recallMap) return labels;
  const start = turnStart(rows, proto);
  if (start === 0) return labels;
  const steps = { left: HISTORY_LABEL_FIELDS };
  for (let i = 0; i < start; i++) {
    visitText(rows[i], proto, steps, (obj, key, tool) => {
      if (!tool) return;
      // Only visitText-visible fields are history labels (the Gemini recall enumerator's extra
      // response keys are not visited by visitText and must not leak in here). When the caller
      // knows which facets the current row can slim, other facets skip the content hash too.
      if (allowedFacets) {
        const facet = recallFacetFor(recallMap, obj, key);
        if (facet === null || !allowedFacets.has(facet)) return;
      }
      const label = recallLabelFor(recallMap, obj, key);
      if (label) labels.add(label);
    });
  }
  return labels;
}

// Cheap shape predicate for a current-turn slim candidate: large enough, not an
// error, and not already a cut stub. Callers can use this before resolving a
// lazy recall label so fields that can never slim never pay the content hash.
export function isSlimTextCandidate(text, minChars) {
  return typeof text === "string" && text.length >= minChars
    && !isProseError(text) && !PLACEHOLDER_RE.test(text);
}

// Whether a current-turn field may be slimmed on arrival: large enough, a
// proven re-read (label present in history), not an error, and not already a
// cut stub. `label` is the field's recall label from the pre-pass map (null
// when the field was not logged).
export function isSlimEligible(text, label, historyLabels, minChars) {
  return typeof text === "string" && text.length >= minChars
    && typeof label === "string" && label.length > 0
    && !!historyLabels && historyLabels.has(label)
    && !isProseError(text) && !PLACEHOLDER_RE.test(text);
}

// The arrival placeholder for one field: historyTrim's head cut with the same
// maxLength the history pass would use, so the bytes match what historyTrim
// produces for this field next turn. `recall` is { map, obj, key } — the token
// is appended only when the pre-pass logged this exact field.
export function slimField(text, headChars, toolName, recall) {
  return cutText(text, headChars, "head", toolName, recall);
}
