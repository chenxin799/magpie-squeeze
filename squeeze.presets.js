// Preset resolution for magpie-squeeze. Pure JS, no dependencies; importable from moejs,
// Bun and Node.
//
// A preset is a set of *defaults*, never a forced configuration: explicit user options always
// win over preset values. Only `preset: "safe"` changes anything. Any other value —
// `"default"`, a typo, a non-string, or an absent key — leaves the tuned defaults exactly as
// they are. That fail-safe matters: a misspelled preset must never silently change what the
// gateway sends.
//
// The tuned defaults (no preset) are the configuration measured at 67.70% saved on the
// plugin's own 8-turn fixture (`scripts/replay.mjs`, `test/fixtures/sanitized-session.json`):
// historyTrim on, loose pinning, recall on, arrival slimming on. They trade some fidelity
// and next-turn prompt-prefix cache reuse for the largest byte saving.
//
// The safe preset (`preset: "safe"`) trades the other way — fidelity and cache stability over
// savings:
//   - `historyTrim: false` — the lossy history rewrite is off. This is the single biggest
//     fidelity and cache win: a history field is never head-cut to 2000 chars, so the prefix
//     the provider cached keeps matching. Measured on the same fixture: 47.94% saved with
//     historyTrim off (loose pinning) versus 67.70% tuned.
//   - `historyPrune: { pinMode: "strict" }` — history pruning stays on (cache-aligned
//     batches keep a settled pruned prefix byte-identical across appended turns), but the
//     preflight pins conservatively, as in 0.4.3: any unparseable reserved-keyword fragment
//     pins its whole field. Combined with historyTrim off this is the strictest
//     fidelity posture that still prunes at all.
//   - `recall: true` — explicit on (already the default). Every lossy pass stays reversible:
//     pruned originals are kept verbatim in the local append-only log and each stub carries
//     a `[recall: ...]` label to fetch them back. The safe preset never silently destroys
//     unrecoverable content.
//   - `summarize: false`, `truncateToolText: false`, `structuredTrim: false` — the three
//     opt-in lossy stages stay off explicitly, so a host that auto-applies manifest values
//     cannot turn them on behind the preset's back.
//   - `slimOnArrival: false` — arrival slimming is default-on under the tuned defaults but
//     off here: it rewrites the current turn's large re-reads, and the safe preset keeps the
//     current turn byte-for-byte except for dedupe (which references a surviving in-request
//     copy) and the image passes. Explicit `slimOnArrival: true` under safe still wins.
//   - `egressGate: false` — the pre-send egress gate is off by default already (it runs
//     unanchored — no provider usage is visible to the plugin — so it is opt-in only);
//     the safe preset states it explicitly so a host that auto-applies manifest
//     values cannot turn it on behind the preset's back.
//   - Everything else keeps the tuned defaults: `toolDedupe` stays on (an exact duplicate
//     collapses to a reference to the surviving in-request copy, so the content stays in
//     the request), and the image passes stay on (duplicate omission names the in-request
//     original; re-encoding preserves the image).
//
// Merge rule for object-valued options (e.g. `historyPrune`): a user value of `true` means
// "on with defaults", and under a preset those defaults are the preset's sub-options, so the
// preset object is kept. Two objects merge shallowly, user sub-keys winning. Any other user
// value (`false`, a string, a number) replaces the preset value outright — an explicit off
// stays off, an explicit on stays on.

export const PRESET_NAMES = ["default", "safe"];

// The safe preset's values, as an options overlay. Frozen: applyPreset never mutates it.
export const SAFE_PRESET = Object.freeze({
  historyTrim: false,
  historyPrune: Object.freeze({ pinMode: "strict" }),
  recall: true,
  summarize: false,
  truncateToolText: false,
  structuredTrim: false,
  slimOnArrival: false,
  egressGate: false,
});

function isRecord(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Merge one preset value with the user's value for the same key. Explicit user options win;
// the preset only fills what the user did not say.
function mergePresetValue(presetVal, userVal) {
  if (userVal === undefined) return presetVal;
  // "On with defaults" keeps the preset's sub-options (e.g. `historyPrune: true` under safe
  // still pins strictly); a bare `true` must not silently drop them.
  if (userVal === true && isRecord(presetVal)) return presetVal;
  if (isRecord(presetVal) && isRecord(userVal)) return { ...presetVal, ...userVal };
  return userVal;
}

// Resolve a raw options object against the selected preset. Returns the input unchanged when
// no preset (or an unknown one) is selected; otherwise returns a fresh object with the preset
// values filled in underneath the user's explicit options. Never mutates its input.
export function applyPreset(raw) {
  if (!isRecord(raw)) return {};
  if (raw.preset !== "safe") return raw;
  const out = { ...raw };
  for (const key of Object.keys(SAFE_PRESET)) {
    out[key] = mergePresetValue(SAFE_PRESET[key], raw[key]);
  }
  return out;
}

// The effective preset name for a raw options object: "safe", or "default" for anything else
// (absent, "default", a typo, a non-string). Unknown names never activate a preset.
export function resolvePresetName(raw) {
  return isRecord(raw) && raw.preset === "safe" ? "safe" : "default";
}
