// squeeze.egress.js — the pre-send egress gate (borrow #3 from the dcp/dsh-argp deep
// dive, report §3.3 P3, dsh-argp 2.x §2.6). Pure JS, no dependencies; importable from
// moejs, Bun and Node.
//
// What it does: before the request goes out, compare the projected context size
// against a window-anchored line. When the projection crosses the line, the
// configured compaction (historyPrune, via a gate-adjusted trigger/target) runs
// harder, so the request is brought back toward a retained tail of 0.2 x window
// instead of waiting for historyPrune's fixed 200,000-byte tool-text trigger.
// The gate itself prunes nothing: it only adjusts the trigger/target the existing
// planPrune pass already uses, so every marker it produces is the same marker
// historyPrune would produce, with the same recall token and the same pins.
//
// Line (dsh-argp, chars throughout — this plugin measures chars, not tokens):
//   line = min(windowChars x contextRatio,
//              windowChars - outputBudgetChars - 0.02 x windowChars)
//   outputBudgetChars defaults to 0.25 x windowChars (dsh-argp: all sources
//   missing -> 0.25 x window). With the defaults (window 1,048,576 chars):
//   line = min(838,861, 765,460) = 765,460 chars; retain = 209,715 chars.
//
// Provider-usage visibility — READ THIS FIRST, it is the reason the gate is
// off by default. The plugin NEVER sees provider usage: there is no onResponse
// hook anywhere in the repo, and the middleware ctx carries only
// {options, protocol, signal, report} (the Bun hook adds {session, summarize}).
// A repo-wide grep for `usage` / `prompt_tokens` / `cached` finds only prompt
// -prefix *cache* mechanics, never a usage object. The gate therefore runs
// UNANCHORED: projected = the measured size of the request body as received.
// dsh-argp's rule is "only anchored usage drives destructive rewrites — if the
// anchor is lost (fallback chars/token-meter), the gate does not fire", so an
// estimate-only gate MUST be opt-in. It is: `egressGate` is off unless the
// operator turns it on explicitly (`egressGate: true` or an object).
//
// The anchor slot exists and is dormant: if a host ever supplies the previous
// request's prompt tokens — `ctx.lastPromptTokens` (per request) or
// `egressGate.lastPromptTokens` (config) — projected becomes
// max(measuredChars, lastPromptTokens x charsPerToken). Nothing in Magpie
// supplies it today; the slot is documented so a future host can anchor the
// gate without a code change. Until then the gate is an estimate, not an
// anchor, and the README says so.
//
// Units and the retain conversion. The line and the retain are whole-request
// chars; planPrune's trigger/target are tool-result text bytes. The gate
// converts once, at evaluation time:
//   retainToolChars = max(0, retainChars - (measuredChars - toolTextChars))
// i.e. the prunable (tool-result) share of the retain budget, after the
// non-tool share (system, prose, JSON overhead) that no stage can prune.
// When the gate fires, the effective prune value becomes
//   triggerBytes = min(configuredTrigger, max(1024, retainToolChars))
//   targetBytes  = min(configuredTarget, retainToolChars)
//   batchBytes   = the configured batch size, preserved explicitly
// so the cache-aligned batches keep their settled-prefix property (a
// recomputed batchBytes of 1 would destroy batch alignment). When
// retainToolChars >= the configured trigger, the normal compaction already
// goes below the retain floor and the prune value is left unchanged.
// When the non-tool share alone exceeds the retain budget (retainToolChars 0)
// the gate prunes everything prunable and still cannot reach the retain —
// that is a host/system-prompt problem, not a prune problem; the request is
// still sent (fail-closed, never dropped, never looped).
//
// Fail-closed rules:
//   - Unmeasurable request (estimate returns 0, tool-text walk throws) ->
//     the gate does not fire; the fixed 200k trigger stays in force.
//   - historyPrune off -> the gate is inert: there is no compaction to run
//     harder, and the gate never invents a pruning pass.
//   - Compaction cannot reach the retain (nothing eligible left, everything
//     pinned, non-tool dominated) -> the request goes out as compacted;
//     the gate never re-runs compaction or drops the request.
//   - Every marker the gate causes is produced by planPrune, so it carries
//     the same recall token as any other historyPrune marker (recall on by
//     default); with recall off the gate still fires, but like historyPrune
//     itself it is then irreversible — the operator opted into both.
//
// Interaction with the summarize stage: the Bun hook runs summarization
// BEFORE the middleware, so the gate measures the post-summary body. The
// summarize double gate (context >= 0.8 x window AND prose >= 50% of window)
// is independent; keep `egressGate.windowChars` in sync with
// `summarize.windowChars` or the two stages will disagree about the window.
// Under preset:"safe" the gate is off explicitly (see squeeze.presets.js).

const MAX_CHARS = 64 * 1024 * 1024;
const MIN_WINDOW_CHARS = 1024;

// Defaults shared with the summarize stage's window (1,048,576 chars, ~256k
// tokens at ~4 chars/token). The operator should set windowChars from their
// model's real window; the gates are ratios, so a wrong window only moves
// when they fire.
export const EGRESS_DEFAULTS = {
  enabled: false, // off unless explicitly enabled — no usage anchor exists
  windowChars: 1048576,
  contextRatio: 0.8, // line A: 0.8 x window
  outputBudgetChars: null, // null -> 0.25 x window (dsh-argp fallback)
  retainRatio: 0.2, // retained tail: 0.2 x window
  charsPerToken: 3.5, // dsh-argp calibration (non-CJK); anchor conversion only
};

function isRecord(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function clampInt(v, fallback, min, max) {
  return Number.isSafeInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

function clampRatio(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}

// Resolve the `egressGate` option. Only an explicit `true` or an object with
// `enabled: true` turns the gate on; anything else (absent, false, a typo, a
// non-boolean) leaves it off. Fail-safe = off, never silently on.
export function resolveEgressOptions(value) {
  if (value === true) return { ...EGRESS_DEFAULTS, enabled: true };
  if (value === false || value === undefined || value === null) return { ...EGRESS_DEFAULTS };
  if (!isRecord(value)) return { ...EGRESS_DEFAULTS };
  const out = { ...EGRESS_DEFAULTS, enabled: value.enabled === true };
  out.windowChars = clampInt(value.windowChars, EGRESS_DEFAULTS.windowChars, MIN_WINDOW_CHARS, MAX_CHARS);
  out.contextRatio = clampRatio(value.contextRatio, EGRESS_DEFAULTS.contextRatio);
  if (value.outputBudgetChars === null || value.outputBudgetChars === undefined) {
    out.outputBudgetChars = null;
  } else {
    out.outputBudgetChars = clampInt(value.outputBudgetChars, null, 0, MAX_CHARS);
  }
  out.retainRatio = clampRatio(value.retainRatio, EGRESS_DEFAULTS.retainRatio);
  out.charsPerToken = typeof value.charsPerToken === "number" && Number.isFinite(value.charsPerToken)
    && value.charsPerToken > 0 ? value.charsPerToken : EGRESS_DEFAULTS.charsPerToken;
  if (Number.isSafeInteger(value.lastPromptTokens) && value.lastPromptTokens > 0) {
    out.lastPromptTokens = value.lastPromptTokens;
  }
  return out;
}

// The gate line in whole-request chars:
// min(window x contextRatio, window - outputBudget - 0.02 x window).
export function egressLine(opts) {
  const o = { ...EGRESS_DEFAULTS, ...(isRecord(opts) ? opts : {}) };
  const w = o.windowChars;
  const budget = o.outputBudgetChars == null ? Math.round(w * 0.25) : o.outputBudgetChars;
  const lineA = Math.round(w * o.contextRatio);
  const lineB = w - budget - Math.round(w * 0.02);
  return Math.max(MIN_WINDOW_CHARS, Math.min(lineA, lineB));
}

// The retained tail in whole-request chars: window x retainRatio.
export function egressRetainChars(opts) {
  const o = { ...EGRESS_DEFAULTS, ...(isRecord(opts) ? opts : {}) };
  return Math.round(o.windowChars * o.retainRatio);
}

// Evaluate the gate against a measured request. `measuredChars` is the
// estimated wire chars of the body as received (0 = unmeasurable);
// `toolTextChars` is the UTF-8 bytes of tool-result text in the pristine body
// (null = the walk failed). `lastPromptTokens` is the optional usage anchor
// (null when no host supplies one — the normal case today).
export function evaluateEgressGate({ measuredChars, toolTextChars, lastPromptTokens, options }) {
  const opts = resolveEgressOptions(options);
  const base = {
    enabled: opts.enabled,
    fired: false,
    reason: "off",
    windowChars: opts.windowChars,
    lineChars: egressLine(opts),
    retainChars: egressRetainChars(opts),
    projectedChars: 0,
    anchorChars: null,
    toolTextChars: typeof toolTextChars === "number" && Number.isFinite(toolTextChars) ? toolTextChars : null,
    nonToolChars: null,
    retainToolChars: null,
  };
  if (!opts.enabled) return base;
  const measured = typeof measuredChars === "number" && Number.isFinite(measuredChars) ? Math.max(0, Math.round(measuredChars)) : 0;
  if (measured <= 0) return { ...base, reason: "unmeasurable" };
  const anchorTokens = typeof lastPromptTokens === "number" && Number.isFinite(lastPromptTokens) && lastPromptTokens > 0
    ? lastPromptTokens : null;
  const anchorChars = anchorTokens == null ? null : Math.round(anchorTokens * opts.charsPerToken);
  const projected = anchorChars == null ? measured : Math.max(measured, anchorChars);
  const out = { ...base, projectedChars: projected, anchorChars };
  if (projected < out.lineChars) return { ...out, reason: "below-line" };
  if (out.toolTextChars == null) return { ...out, reason: "no-tool-text" };
  const nonTool = Math.max(0, measured - out.toolTextChars);
  const retainTool = Math.max(0, out.retainChars - nonTool);
  return { ...out, fired: true, reason: "fired", nonToolChars: nonTool, retainToolChars: retainTool };
}

// The configured historyPrune trigger/target/batch, with the same defaults and
// clamps preparePrune applies (trigger 200000, target 100000, batch
// trigger-target), so the gate-adjusted value never disagrees with them.
function configuredPrune(pruneValue) {
  const raw = isRecord(pruneValue) ? pruneValue : {};
  const trigger = clampInt(raw.triggerBytes, 200000, 1024, 16 * 1024 * 1024);
  const target = Math.min(trigger, clampInt(raw.targetBytes, 100000, 0, 16 * 1024 * 1024));
  const batchBytes = Number.isSafeInteger(raw.batchBytes) && raw.batchBytes > 0 ? raw.batchBytes : null;
  return { trigger, target, batchBytes };
}

// The historyPrune value to hand to preparePrune when the gate fired. Returns
// the input unchanged when the gate did not fire, when the retain floor is
// already met by the configured trigger, or when the gate carries no retain
// conversion. Otherwise lowers trigger/target to the retain floor while
// preserving the configured batch size explicitly.
export function gatePruneValue(pruneValue, gate) {
  if (!gate || !gate.fired || !Number.isFinite(gate.retainToolChars)) return pruneValue;
  const cfg = configuredPrune(pruneValue);
  const retainTool = Math.max(0, Math.floor(gate.retainToolChars));
  if (retainTool >= cfg.trigger) return pruneValue;
  const trigger = Math.max(1024, retainTool);
  const target = Math.min(trigger, retainTool);
  const batchBytes = cfg.batchBytes != null ? cfg.batchBytes : Math.max(1, cfg.trigger - cfg.target);
  const base = isRecord(pruneValue) ? { ...pruneValue } : {};
  return { ...base, triggerBytes: trigger, targetBytes: target, batchBytes };
}
