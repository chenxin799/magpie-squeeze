<div align="center">

<img src="icon.png" width="132" height="132" alt="magpie-squeeze">

# 🐟 magpie-squeeze

### At the Magpie gateway, send each image and each tool output only once.

**A context-slimming plugin for the Magpie gateway.**<br>
Images are truly decoded and re-encoded with `sharp` before they go upstream, and duplicate images in a turn become placeholders;<br>
tool text is deduplicated by content, stale same-target snapshots and old tool results are folded or pruned, and bloated historical write/edit arguments are replaced — so context grows slower and uploads shrink.

[![npm](https://img.shields.io/npm/v/magpie-squeeze?color=111111&logo=npm&logoColor=white)](https://www.npmjs.com/package/magpie-squeeze)
[![downloads](https://img.shields.io/npm/dm/magpie-squeeze?color=111111)](https://www.npmjs.com/package/magpie-squeeze)
[![magpie](https://img.shields.io/badge/magpie-community%20plugin-blueviolet)](https://usemagpie.ai/docs/plugins)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)
[![platform](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-x64-4F46E5)](#)

**[Quick start](#-quick-start)** &nbsp;·&nbsp; **[Is it for you](#-is-squeeze-for-you)** &nbsp;·&nbsp; **[How it works](#-how-it-works)** &nbsp;·&nbsp; **[Options](#options)** &nbsp;·&nbsp; **[Protocols](#supported-protocols)** &nbsp;·&nbsp; **[Changelog](#050)**

> **⚠️ Honest note — read this first.** By default this plugin **rewrites tool output**: this turn's tool-result dedupe (`toolDedupe`), old tool-result pruning (`historyPrune`, now in cache-aligned batches), stale same-target snapshot folding (`snapshotFold`) and historical write/edit argument pruning (`inputPrune`) are **on**, and duplicate images are **replaced by placeholders**. Rewriting changes the bytes sent upstream, so when the client resends its history on the next turn the prompt-prefix cache usually misses from the rewritten point onward — you save bytes on this request but can lose next-turn cache reuse. That is a per-request data reduction, **not a guaranteed lower bill**; check the provider's own `usage`. Pruning old results is **lossy**: an old successful tool result becomes a one-line marker and the model no longer sees its original text. Pruning is **reversible while recall is on (the default)**: every pruned original is kept verbatim in a local append-only log and each stub carries a `[recall: ...]` label to fetch it back — see [Reversible pruning](#reversible-pruning-the-append-only-recall-log) below. To opt out, use `{"toolDedupe":false,"historyPrune":false,"inputPrune":false,"snapshotFold":false}` (and `{"imageDedupe":false}` for images).

</div>

<br>

## 🎯 Is Squeeze for you?

An agent turn makes dozens of tool calls, and every turn the client resends the whole history: a 4 MB screenshot, a 30k-character `git diff` that has not changed, a build log nobody reads anymore — all of it goes upstream again. The Magpie gateway sits on that path for every request, so compressing there needs no change to the client, the model, or the subscription.

- **✅ Shrinks images by default.** Oversized uploads are truly decoded and re-encoded with `sharp`; low-density PNG screenshots go through a full-resolution lossless path; exact duplicate images in a turn become placeholders that point at the original — the price is that this turn's images can shift the next turn's cached prefix.
- **✅ Deduplicates tool text by default (rewrites this turn).** Lines repeated from history and whole blocks shifted out of place are found by content-defined chunking and dropped this turn (`toolDedupe`, `content-chunks` mode). Because the bytes change, the next turn's prefix cache may no longer match from the rewritten message onward.
- **✅ Folds stale snapshots and prunes old tool output by default (lossy).** When the same file is read (or the same read-only command run) again, older copies are replaced by a line naming the newer one (`snapshotFold`); when old tool results pile up, the earliest results that are provably successful are replaced, in place, with a one-line marker (`historyPrune`) — now in cache-aligned batches, so a settled pruned prefix stays byte-identical while turns are appended. The model then **no longer sees the original of those old results**.
- **✅ Replaces bloated historical write/edit arguments by default (lossy).** A historical `Write`/`Edit` payload that has since been superseded by a full read or full rewrite of the same path, and the arguments of a failed call that is several turns old, become a one-line marker (`inputPrune`) while the tool results themselves stay verbatim.
- **🛡️ A cache breakpoint now protects only what it covers.** A `cache_control` on a message row keeps that row and its whole `0..K` prefix byte-identical and leaves later rows eligible; a `cache_control` on `system`/`tools` protects nothing (those are never rewritten); a signed/thinking block pins only its own carrier. When a client places only a rolling tail breakpoint on the final turn (`tailCacheControl: "watermark"`, default), small requests stay protected for cache reuse and compaction engages once the message text reaches `tailWatermarkBytes` (default `triggerBytes`, in UTF-8 bytes of the message array's text). Only a **top-level** `body.cache_control` or cached content still passes the whole request through unchanged, and there only duplicate images in the **current** message are omitted.
- **⛔ Leaves alone what you didn't ask for.** Lossy truncation (`truncateToolText`) is off; history images are not dropped (`historyImageKeepTurns: 0`); `cacheControl` is `off`, so it never touches the client's existing cache boundaries; tool-aware structured distillation (`structuredTrim`) is off.
- **↩️ One-line byte-for-byte rollback.** `{"toolDedupe":false,"historyPrune":false}` (add `"inputPrune":false,"snapshotFold":false` and `"imageDedupe":false` for a complete passthrough).

If all you want is "send fewer bytes without the model seeing less", leave text rewriting off (`toolDedupe:false`, `historyPrune:false`) and keep only the image part. If you need old tool results to remain reconstructable, leave `recall` on (the default): pruned originals are kept verbatim in the local log and each stub carries a `[recall: ...]` label to fetch them back. With `recall:false`, pruning is irreversible — keep the originals client-side.

## 🧩 How it works

> Two-line summary, in order of what matters: **(1) tool output is rewritten by default** — this turn's dedupe, stale-snapshot folding, old-result pruning and historical write/edit argument pruning are on, old successful results become a one-line marker the model can no longer read, and the rewritten bytes usually miss the next turn's prompt-prefix cache (smaller request, not a guaranteed lower bill). **(2) safe image handling stays** — images are re-encoded and duplicate images in a turn become placeholders, while a cache breakpoint now protects exactly the prefix it covers rather than disabling compression for the whole request. Roll back text with `{"toolDedupe":false,"historyPrune":false}`, or add `{"inputPrune":false,"snapshotFold":false,"imageDedupe":false}` for a complete passthrough.

```
Client  ──►  Magpie gateway  ──►  Provider
                 ├─ Bun async hook (real sharp decode)
                 │    · find images uploaded in this turn
                 │    · re-encode when large; screenshots stay lossless
                 ├─ sync middleware (moejs, no I/O)
                 │    · duplicate images this turn → placeholders
                 │    · snapshotFold → stale same-target copies
                 │    · inputPrune → superseded / failed call arguments
                 │    · tool text: chunk dedupe / prune old results to budget
                 └─ acts only where it is provably safe; everything else is left byte-for-byte
```

Both stages share one set of image-block and text-block rules: the hook handles images that need a real decode, the middleware handles text dedupe and pruning that a synchronous pass can do.

## 🚀 Quick start

```bash
# When loading as a local folder, install deps once (sharp is the only runtime dependency)
cd magpie-squeeze
npm install --omit=dev      # or: bun add sharp

# Add it to magpie (the first add prepares the Bun host)
magpie plugin add ./magpie-squeeze
magpie plugin --json        # confirm middleware / hooks both loaded
```

Defaults take effect right away: images are shrunk, this turn's tool text is deduplicated, old tool results are pruned. To restore a byte-for-byte passthrough:

```bash
magpie plugin options magpie-squeeze '{"toolDedupe":false,"historyPrune":false}'
```

See [Installation](#installation) for details and [Options](#options) for every switch.

## This turn's text rewriting, history and cache

**All on by default** (0.4.0 default-on, extended in 0.5.0): this turn's tool-result dedupe (`toolDedupe`, default `true`), history tool-result pruning (`historyPrune`, default `true`), stale same-target snapshot folding (`snapshotFold`, default `true`), historical tool-call input pruning (`inputPrune`, default `true`), plus image re-encoding and duplicate-image omission (`imageDedupe` default `true`). Lossy truncation (`truncateToolText`) and tool-aware structured distillation (`structuredTrim`) are off by default. `historyImageKeepTurns` defaults to `0`, so history images are never dropped by default.

> **How options take effect (important):** Magpie hands the middleware the **options actually submitted** via `ctx.options`; the manifest's `magpie.options` is only a suggested default shown at install time and is **not** injected into the middleware when nothing was submitted. So this plugin's "on by default" is implemented **in the middleware code**: an **absent** option counts as on, and only an **explicit `false`** turns it off. Defaults therefore hold whether or not the user ever ran `magpie plugin options`; to roll back, submit the explicit off switch.

Switches and rollback:

- `"toolDedupe": true` (**default**) — exact dedupe and full-line diff of this turn's tool text, with the mode chosen by `toolDedupeMode`, default `"content-chunks"` (chunk search that also catches out-of-place / shifted duplicate blocks); `"toolDedupeMode": "legacy"` falls back to the old exact dedupe + greedy line diff (no chunking). Identical fields become `[identical to message N text K, M chars omitted]`; similar fields are marked like `[... message N text K lines 3-5 unchanged, 2 lines omitted]` or `[leading M chars repeated from message N text K, omitted]`. Changed lines are kept verbatim and only merged into one marker when their historical positions are contiguous, so the text can be rebuilt character for character; search has its own work budget and only shorter output is accepted.
- `"truncateToolText": true` (default `false`) — lossy truncation of this turn's oversized tool text, thresholded by `truncateToolAbove` (default 24000 UTF-16 code units) and `head`/`tail` (default 9000/3000), marked like `...[truncated N chars]...`. With `"trim":"smart"` it also keeps diagnostic lines matching error, warning, timeout, etc. Parseable JSON objects and arrays keep their structure and go through the lossless head-tail path.
- `"historyPrune": true` (**default**) — old tool-result pruning: once the UTF-8 bytes of tool-result text in the request reach `triggerBytes` (default 200000), starting from the earliest complete historical turn it replaces provably successful old result text in place with one ASCII marker (e.g. `[history pruned: 14337 chars from tool "bash"; success: exit_code 0]`) until the total drops to `targetBytes` (default 100000). It only replaces fields, keeping message/content-block positions, array indices and tool-call pairing. 0.5.0 adds cache-aligned batches (`cacheAlign`/`batchBytes`, see below).
- `"snapshotFold": true` (**default**) — stale same-target snapshot folding: when the same file is read again, or the same read-only shell command is run again, an older copy becomes `[stale snapshot: 5120 chars of "src/app.js" superseded by message 7 text 1]`. Set `false` to disable. Off whenever `historyPrune` is `false`, unless `snapshotFold:true` is asked for by name.
- `"inputPrune": true` (**default**) — historical tool-call **argument** pruning (`supersedeWrites` + `purgeErrors`): a superseded `Write`/`Edit` payload or an old failed call's arguments become `[input pruned: 4000 chars of "Write" on "a.js" superseded by message 4]` or `[input pruned: 4000 chars of failed "Bash" purged after 4 turns]`. Set `false` to disable; skipped whenever `historyPrune` is `false` unless `inputPrune:true` is asked for by name.
- `"structuredTrim": true` (default `false`) — tool-aware structured distillation of **historical** tool results (test/command logs, search/listing output, large valid JSON). Opt-in only; `"trim":"structured"` instead applies the same engine to this turn's oversized tool text under `truncateToolText`.

**Independent rollback of each** (all via an explicit off switch):

- Turn everything off, byte-for-byte (compatible with 0.3.1): `magpie plugin options magpie-squeeze '{"toolDedupe":false,"historyPrune":false}'` — this also disables `snapshotFold` and `inputPrune`, because both defer to an explicit `historyPrune:false`.
- Only turn off this-turn dedupe (F off, history pruning still on): `{"toolDedupe":false}`.
- Only turn off history pruning (C off, dedupe still on): `{"historyPrune":false}`.
- Only turn off snapshot folding or input pruning, keeping the rest: `{"snapshotFold":false}` / `{"inputPrune":false}`.

`truncateToolText`, `historyPrune`, `snapshotFold`, `inputPrune` and `toolDedupe` are independent; turning on any one never brings another on. Smart truncation without dedupe, or dedupe without truncation, each follows its own option.

The writable zone for this turn is the last user/tool message or tool-output item in the request. The plugin reads comparison evidence from earlier messages in the same request, keeping message order, tool-call IDs and signature blocks.

Anthropic cache breakpoints are added only when `"cacheControl": "auto"` is explicitly configured: a breakpoint can be added to the last tool definition, and a message-level breakpoint to the last text block only when the whole current-turn message is raw user text. If a top-level or block-level breakpoint already exists, the client's setting is kept. Default is `"off"`, and empty options add nothing, so installing the plugin does not change the client's existing cache boundaries.

**Mind the prefix cache before turning on text rewriting:** providers cache by request prefix. Once this turn's tool text is rewritten, the next time the client resends the previous turn's original text, the prefix no longer matches what was actually sent upstream last time; the bytes saved on one request can cost a next-turn prefix-cache mismatch, so the net can be negative. This applies to the default-on `toolDedupe` (this turn's tool text), `historyPrune` (old results), duplicate-image omission and history rewriting (`historyTrim`, history-image omission) alike. A smaller request is a per-request data reduction, **not** a guaranteed lower bill. Whether it pays off must be computed from the model's `usage`, separating input tokens from cache hits — not from "the request got smaller" alone.

`historyTrim` defaults to on (`true`) as a trial; it rewrites history unless turned off with `\"historyTrim\":false`, and is independent of this turn's `toolDedupe`, `truncateToolText` and `historyPrune`. Even when the same input produces the same text diff, the previous turn's original that the client resends may differ from what was actually sent upstream last time. Trial measurement on the plugin's own 8-turn fixture (`scripts/replay.mjs`, `test/fixtures/sanitized-session.json`): default-on saves 82.18% (1,947,699 → 347,134 bytes) versus 47.94% with `historyTrim:false`, and the prompt-prefix cache reuses 2 of 7 turns instead of 3. (The ~0.03pp versus the pre-recall 61.75% is the recall tokens themselves, ~40 bytes per stub.) The 61.75% was reached by loosening preflight pinning (`historyPrune.pinMode`, below): the fixture's two largest history fields each end in a bare `[... 42 lines omitted]` note that used to pin the whole 54 KB field. With `pinMode:"strict"` (the 0.4.3 rule) the default is 62.68% instead — 42.26% in the first historyTrim trial, when the guard-pin wiring was fixed but the pin itself was still conservative; the extra ~20pp since is arrival slimming plus the fold-superseder weak pin (`slimOnArrival`, below), which fires regardless of pinning for re-reads that carry no reserved fragment. The pre-fix 61.65% figure was measured while the guard wiring was dead, so it trimmed pinned fields by accident; 61.75% is the same saving reached deliberately, with genuinely protected content (lossy markers, valid locators, signed blocks) still pinned.

Setting `"historyTrim":true` truncates eligible historical tool results with default settings, or an object can specify `maxToolLength` and `truncationMode`. The default `"head"` keeps the start; `"head-tail"` splits roughly 65% / 35% between start and end. History truncation happens only in the request the gateway sends upstream, and `historyTrim` is skipped when an explicit `cache_control` is present.

Setting `"foldBlankLines":true` inside the `historyTrim` object additionally folds blank lines: only in eligible plain-text historical user and assistant messages, runs of three or more `\n` outside code fences are folded to two. System and developer messages, tool calls and results, text inside code fences, signed content, and text carrying diff or image-location markers are protected. Plain-text arrays are handled block by block, up to 256 blocks each, preserving block count and order.

`historyPrune` is **on by default** (`true`); set `"historyPrune":false` to turn it off (independent of this turn's `toolDedupe`, `truncateToolText` and `historyTrim`). It sets a threshold on the UTF-8 bytes of tool-result text across the whole request: nothing changes until `triggerBytes` (default 200000) is reached; past that, starting from the earliest complete historical turn, it replaces old tool-result text fields that are provably successful, in place, with one ASCII marker such as `[history pruned: 14337 chars from tool "bash"; success: exit_code 0]`, until the total tool-result text drops to `targetBytes` (default 100000). Only fields are replaced; message and content-block positions, array indices and tool-call pairing are kept; a result with several text parts is replaced field by field (possibly only some of them) rather than deleting the whole block. The watermark counts all readable tool-result text in the request, **including protected error results that will not be pruned**, so protected results also consume budget.

**This is lossy omission and cannot be rebuilt character for character:** evidence that exists only in a pruned old successful result disappears from later requests. Replay quantifies the gap: an answer present only in the oldest successful result is visible 4/4 with pruning off and 0/4 after it triggers; the same story's failure diagnostics present elsewhere remain 8/8 visible. Keep the original client-side when you need it; do not expect to reconstruct it from the marker.

### In-place slimming on arrival (`slimOnArrival`)

A large tool result is replaced by its head cut the moment it arrives — but only when it is a **re-read**. The plugin keeps a recall label (`facet#hash` of tool / path / command + content) for every logged result; a current-turn result whose label already appears in history is content the model has already seen in full, so it is head-cut on arrival to the same bytes `historyTrim` would produce for it next turn (head + `...[truncated]` + ` [recall: facet#hash]`), and the original stays recoverable verbatim from the append-only recall log. A **first sighting** is the working set — the file the model is about to operate on, a fresh command log, anything unlabelled — and is left whole on arrival, deferred rather than exempt: it is trimmed in place when the next turn makes it history. Small results, error results, and pinned / protected / referenced fields are never slimmed; with recall off the stage is inert (no label, no proof of a prior sighting, no recovery path).

Two guards keep it from fighting the other current-turn passes. First, it is a sub-switch of the `toolDedupe` family: it only runs when `toolDedupe` is on (the family master switch — `toolDedupe:false` leaves the current turn verbatim), and only after dedupe produced no replacement for the field, so an exact duplicate still collapses to the shorter `[identical to ...]` reference instead of a 2 KB head cut. Second, the placeholder head defaults to `historyTrim`'s effective `maxToolLength`, so under the default head mode a slimmed re-read is byte-identical to next-turn `historyTrim` — slimming adds no prefix-cache invalidation of its own. One interaction used to break that identity: `snapshotFold` pinned a superseding row whole the turn after it was slimmed, so a slimmed re-read that became a fold superseder came back whole and invalidated the prefix (turn 4 on the fixture). That is repaired by the two-tier pin in `squeeze.snapshots.js`: a superseder that is a proven re-read gets the weak pin (`guard.foldSupersederRows`) — `historyTrim` head-cuts it to the same placeholder bytes it went out as, while `planPrune` still must not marker it — so the prefix survives and the bytes stay saved. A first-sighting superseder keeps the strong pin (whole), because no prior placeholder exists to reproduce. See the snapshotFold section and `test/prefix-freeze.test.mjs`.

Threshold: `minChars` defaults to 8192 (four times the 2000-char head kept, so every slimmed field saves at least ~6,000 chars; the same scale as the host pre-prune threshold the borrowed dsh-argp design uses). Measured on the 8-turn fixture: the tuned default goes from 61.72% to **82.18%** saved (1,947,699 → 347,134 bytes; `slim` fires twice, on the modAlpha re-read at turn 3 and the modDelta re-read at turn 8), while prefix reuse stays at **2 of 7** turns — the turn-4 reuse the snapshotFold pin used to cost is restored by the weak pin (a slimmed re-read that becomes a fold superseder is head-cut, not restored whole), and the weak pin also stops that row staying whole on turns 5–8, which is where most of the extra ~14pp comes from. The modBeta re-read at turn 7 is not slimmed: its original ends in a `[... 42 lines omitted]` note, which the recall enumerator treats as already-rewritten and never logs, so it has no label to prove the re-read — a pre-existing recall limitation, not a slimming one. `{"slimOnArrival":false}` reproduces the old 61.72% / 2-of-7 exactly. Under `preset:"safe"` the stage is off.

### The rolling tail watermark (`tailCacheControl`, `tailWatermarkBytes`)

When a client places only a **rolling** `cache_control` on the final turn (`tailCacheControl: "watermark"`, the default), the whole history is cache-protected and nothing is rewritten. To let compaction start at some size instead, that single rolling breakpoint is "peeled" once the request's message text reaches a high-watermark: from then on the breakpoint still covers its own block, but it no longer protects every earlier row, so cache-aligned pruning can run while an earlier **explicit** row breakpoint keeps protecting its own `0..K` prefix.

- `tailWatermarkBytes` (default: `triggerBytes`, i.e. `200000`) — the high-watermark, in **UTF-8 bytes of the message array's text**. Positive integer, clamped to `1024`–`16 MiB`; an absent, non-integer or out-of-range value falls back to `triggerBytes`. It is read from the plugin options, and `historyPrune.tailWatermarkBytes` overrides it there.
- The measured quantity is exact and stated once: the **UTF-8 byte length of every string leaf under `messages`** (`contents` for Gemini, `input` for Responses) — message text, tool-result text, tool-call arguments that are JSON strings, image base64 and other inline strings. Each string is measured as the text itself, **before JSON quoting**, so an astral code point counts 4 bytes and CJK counts 3 even though `JSON.stringify` would escape them to 6. Object **keys** are not counted.
- Excluded: the top-level `system`/`tools` sections (outside the message array and never rewritten here), the request envelope, and all JSON punctuation and quoting overhead. So the number is not the body's serialized size; `metrics` reports that separately.
- In `bypass` mode the count is never read and is therefore not taken; in `strict` mode it is taken but ignored.
- Cost: the count is folded into the preflight walk that already visits every string under the shared `scanMax` budget (which charges each string's characters, so the work stays bounded), so it adds no extra pass. It **saturates** at `tailWatermarkBytes` — once the total reaches the threshold no later string is measured at all — and pure-ASCII strings (tool output, base64 data) are resolved by a single scan of the string rather than a per-code-unit loop.

### Cache-aligned batch pruning (`historyPrune.cacheAlign`, `historyPrune.batchBytes`)

0.5.0 stops `historyPrune` from re-cutting the prefix on every turn. Instead of pruning greedily down to `targetBytes` each time, it commits **fixed-size watermark batches** from the oldest eligible candidates forward, and only while the request is still over `triggerBytes`. Candidates are taken in **row (age) order**, not by the staleness score: the score changes as the conversation grows (a later larger result raises its size term, a newer same-entity result turns supersession on, the focal turn advances and flips stickiness), so ordering by it could lift an already-marked candidate out of a batch and withdraw its marker mid-session. Row order never moves a settled row. Because a batch is defined by accumulated saved bytes rather than by where the running total happens to land, the same leading candidates form the same batch — and the same markers — on every later turn until the post-batch total crosses the trigger again. The pruned prefix (`0..k`, markers included) therefore stays byte-for-byte identical across appended turns, so a prompt cache that was built on it still hits.

- `cacheAlign` (default `true`) — set `false` to keep the legacy greedy pass.
- `batchBytes` (default `triggerBytes - targetBytes`, i.e. the amount one legacy pass would have removed) — an explicit positive integer overrides the batch size. Clamped to `1`–`16 MiB`.
- A `targetBytes` of `0` **with no explicit `batchBytes`** leaves no watermark to hold, so the legacy greedy pass is used.

### Pre-send egress gate (`egressGate`)

`historyPrune` waits for tool-result text to reach a fixed 200,000 bytes, however large the whole request already is. The egress gate (borrow #3 from the dcp/dsh-argp deep dive) replaces that fixed trigger with a window-anchored one: before the request goes out, the projected context is compared against a line, and when it crosses, the configured compaction runs harder toward a retained tail of `0.2 × window`. The gate prunes nothing itself — it only hands `preparePrune` a gate-adjusted trigger/target, so every marker it causes is the same `historyPrune` marker, with the same pins and recall token.

- **Line:** `min(windowChars × contextRatio, windowChars − outputBudgetChars − 0.02 × windowChars)` (floored at 1,024 chars), with `outputBudgetChars` defaulting to `0.25 × windowChars`. With the defaults (`windowChars` 1,048,576, `contextRatio` 0.8): line 765,460 chars, retained tail 209,715 chars.
- **Off by default — and that is deliberate.** The plugin never sees provider usage: there is no `onResponse` hook anywhere in the repo, and the middleware `ctx` carries only `{options, protocol, signal, report}` (the Bun hook adds `{session, summarize}`). A repo-wide grep for `usage` / `prompt_tokens` finds only prompt-prefix *cache* mechanics, never a usage object. The gate therefore runs **unanchored**, on the measured size of the request body as received. dsh-argp's rule is that only anchored usage drives destructive rewrites — if the anchor is lost, the gate does not fire — so an estimate-only gate is opt-in: `"egressGate": true` or an object with `"enabled": true`. `preset: "safe"` states it off explicitly.
- **The anchor slot is dormant, not missing.** If a host ever supplies the previous request's prompt tokens — `ctx.lastPromptTokens` (per request) or `egressGate.lastPromptTokens` (config) — the projection becomes `max(measuredChars, lastPromptTokens × charsPerToken)` (3.5 chars/token, the dsh-argp calibration). Nothing in Magpie supplies it today; the slot exists so a future host can anchor the gate without a code change. Until then the gate is an estimate, not an anchor, and this paragraph says so.
- **Retain conversion (chars in, bytes out, explicitly).** The line and the retain are whole-request chars; `planPrune`'s trigger/target are tool-result text bytes. The gate converts once: `retainToolChars = max(0, retainChars − (measuredChars − toolTextChars))`, the prunable share of the retain budget after the non-tool share (system, prose, JSON overhead) no stage can prune. Both inputs are chars — the estimate counts UTF-16 length and the tool text is measured in chars (`collectResults.totalChars`); an earlier version passed the UTF-8 byte count (`totalBytes`) in the chars slot, which understated the non-tool share up to 3× on CJK text. The char-denominated retain converts back to bytes at the `planPrune` boundary (`retainToolBytes = retainToolChars × toolTextBytes / toolTextChars`, ratio 1 for ASCII), so when the gate fires, `triggerBytes = min(configuredTrigger, max(1024, retainToolBytes))` and `targetBytes = min(configuredTarget, retainToolBytes)` — the target is capped by the configured target, so the gate only ever makes compaction at least as aggressive as configured, never weaker. The configured `batchBytes` is preserved explicitly so the cache-aligned batches keep their settled-prefix property. When the retain floor is already met by the configured trigger, the prune value is left unchanged; when the non-tool share alone exceeds the retain budget, the gate prunes everything prunable and still cannot reach the retain — that is a host/system-prompt problem, and the request is still sent. Known limit, unchanged by the unit fix: the estimate counts UTF-16 length, a lower bound for non-ASCII wire bytes, so on CJK-heavy requests the gate may fire late; the conversion only makes the target consistent once it has fired.
- **Fail-closed.** An unmeasurable request (estimate 0, tool-text walk throws) does not fire the gate; `historyPrune: false` makes the gate inert (there is no compaction to run harder, and the gate never invents a pruning pass); compaction that cannot reach the retain sends the request as compacted — the gate never re-runs compaction and never drops a request. Every gate-caused marker carries the same recall token as any other `historyPrune` marker (recall on by default).
- **Interaction with summarization.** The Bun hook runs summarization before the middleware, so the gate measures the post-summary body. Keep `egressGate.windowChars` in sync with `summarize.windowChars` or the two stages will disagree about the window.
- **Measured on the 8-turn fixture** (`scripts/replay.mjs`, demo window 120,000 chars, line 87,600, retain 24,000): with `historyTrim: false`, the gate lifts savings 47.94% → **54.01%** and fires on 7 of 7 turns from turn 2 (before 115,259 ≥ 87,600 — the old 200k trigger first fires `historyPrune` at turn 5), with the extra compaction materializing at turn 4 (176,201 → 120,241 bytes) and turn 7 (179,157 → 116,968); prefix reuse stays 2 of 7 turns. With the default trim on, the gate fires 7 times but adds nothing (82.18% unchanged) — `historyTrim` already cut every field below `historyPrune`'s 4,096-byte minimum, so there is nothing left for the gate to prune. That is the honest limit of the gate under the tuned defaults: it only bites where `historyTrim` leaves prunable fields, i.e. with `historyTrim` off or on pinned/large survivors.

### Stale snapshot folding (`snapshotFold`)

A long coding conversation keeps re-reading the same file or re-running the same inspection, and the older copies are stale the moment a newer successful result for the same target arrives — yet they sit below the `historyPrune` byte trigger and cost hundreds of KB. `snapshotFold` (default on) replaces an older copy in place with one ASCII line that names the newer one:

```
[stale snapshot: 5120 chars of "src/app.js" superseded by message 7 text 1]
```

It is deliberately conservative, because a wrongly folded copy is unrecoverable for the model:

- Only a newer **successful** result for the same target supersedes, and the marker always names a result that survives this request (that row is pinned so trim and prune cannot delete it — strongly pinned whole for a first sighting, or weak-pinned to its head cut + recall token when it is a proven re-read, so the prefix survives; see the slimming section).
- Reads fold only when the newer read is full-file, has the exact same range, or strictly covers the older one; different slices of one file never fold each other.
- Shell commands fold only when the trimmed command is identical and starts with a strictly read-only prefix (`git status`, `git diff`, `git log`, `ls`, `find`, `pwd`, `cat`, `head`, `tail`, `wc`), with no redirection, pipe, sequence, substitution or known-mutating program anywhere in it.
- Directory/search targets are keyed only on the arguments that decide which result set a call returns.
- Error results, signed/protected fields, fields carrying a plugin marker, every row the prune preflight pinned, and everything from the current turn onward are left verbatim.
- A field folds only when the marker is strictly shorter on the JSON wire. Fields under `minBytes` (default 512, same key as the image option) are not considered.
- Results from unrecognised tools that carry a path argument join the document group for that file: they can be folded when a real Read supersedes them, but they never supersede themselves, because their text is not known to contain the file (see the staleness section below).

### Entity-label staleness scoring (`squeeze.stale.js`)

Age and size used to decide what is stale. A large result the model still works on was pruned as eagerly as a superseded one, and a young small re-read could survive while its older copy was folded. Every tool result now carries an entity label, and staleness is scored from supersession first:

- **Entity vocabulary** — the same facets as the recall log: `document:<path>` for a call with a path argument, `command:<family>` for a command, `errorcode:<CODE>` for an error result, `tool:<name>` as the fallback. The label's hash is content identity and is *not* part of the entity: two different contents of the same file share the entity.
- **Score** — `100·superseded − 50·sticky + min(10, floor(bytes / 8192))`. *Superseded* means a newer successful result for the same entity exists; *sticky* means the entity is in the current turn (the focal turn — the model is working on it now). There is no age term: the tiebreak is row order, which *is* age order. A superseded 60 KB result scores 107; a still-current 60 KB result scores −43.
- **Supersession needs same entity AND same shape.** The shape is the unsanitized identity — the normalized path, or the full trimmed command string — so `npm run build` never supersedes `npm run test` (same family, different command) and `a b.js` never supersedes `a-b.js` (same sanitized facet, different files). Reads additionally need range coverage: a newer ranged read never supersedes a full-file older copy. Only `document` and `command` kinds can supersede; a bare tool name and an error code never do.
- **Where it plugs in.**
  - `snapshotFold`: results from unrecognised tools that carry a path argument join the document group for that file — they can be folded when a real Read supersedes them, but they never supersede themselves.
  - `toolDedupe`: the multiHunk fallback tries same-entity history candidates first, and the chunk probe falls back to 3-line probes against same-entity sources only when no 6-line probe matched anything. A re-read of an edited file may share no 6 consecutive lines with its earlier copy but still shares 3-line runs; the entity match already identifies which history field the content came from, so the shorter probe is evidence, not a guess — the multiHunk diff still verifies the candidate afterwards.
  - `historyPrune` ordering: only the **legacy greedy pass** (`cacheAlign:false`) orders candidates by score (superseded first, sticky last, larger first), so a single pass removes a superseded result before a still-current large one. The **cache-aligned batch path** (`cacheAlign:true`, the default) deliberately commits candidates in row (age) order instead: every score input changes as turns are appended, so a score-ordered batch could retract a marker already sent and re-send its original text, breaking the byte-identical-prefix guarantee above (see `test/history-prune.test.cjs` §9). Either way the pruned prefix stays stable — row order makes it append-only.
- **Fail-closed.** A result with no extractable label falls back to the existing heuristics unchanged. A label alone never deletes content that has no recall label: folding still requires a content-bearing superseder whose text survives, and a fold superseder is never also prune-planned in the same request (it is pinned — strongly whole, or weak-pinned to its head cut — so the marker never points at a pruned field). Scoring is best-effort: any failure returns the candidates in row order, so scoring can never abort a prune.
- **What it does not do.** On the 8-turn fixture the replay numbers do not move (default 82.18%, slim-off 61.72%, safe 33.66%): fold and the pins already remove superseded fields from prune candidacy there, and the batch path now commits in row order, so the score only reorders which field goes within a pass, not how many bytes go. (Row order is also what keeps the cache-aligned prefix stable — the fixture's results are different sizes, so a score-ordered batch withdrew a marker at turn 6; see `test/history-prune.test.cjs` §9.) The score's ordering value is on real sessions under `cacheAlign:false`, where a still-current large result and a superseded one compete for the same single greedy pass. One case stays unhandled by design: a result whose text ends with a bare omission note such as `[... 42 lines omitted]` is never logged by the recall enumerator (no label, no recovery path) and fold skips it as already rewritten — `toolDedupe` already handles that case with a line delta (this is the fixture's `modBeta.js` re-read in turn 7).

### Historical tool-call input pruning (`inputPrune`)

Coding agents put huge payloads in tool-call **arguments**, not just results: a 10–100 KB `Write` content or `Edit` block stays in history even after the tool result was compressed. `inputPrune` (default on) rewrites those argument fields in history only — never tool results, never the current turn, never the most recent complete historical turn. It covers all four protocols: Anthropic `tool_use.input`, Chat `tool_calls[].function.arguments`, Responses `function_call.arguments` / `custom_tool_call.input`, Gemini `functionCall.args`.

Two strategies, both on by default:

- `supersedeWrites` — a historical `Write`/`Edit`-class call on path `P` is replaced when a **later complete, successful** full-file `Read` or full-file `Write` lands on the same `P`. A ranged or failed read does not supersede. The superseding evidence rows are pinned so `historyPrune`/`historyTrim` cannot delete the very result the marker points at. Marker: `[input pruned: 4000 chars of "Write" on "a.js" superseded by message 4]`.
- `purgeErrors` — the bulky arguments of a **failed** call are replaced only after `errorTurnDelay` model turns have passed. The error result itself stays verbatim, so the diagnostics remain visible. Marker: `[input pruned: 4000 chars of failed "Bash" purged after 4 turns]`.

Object form:

```bash
magpie plugin options magpie-squeeze '{"inputPrune":{"supersedeWrites":true,"purgeErrors":true,"errorTurnDelay":4,"minBytes":1024}}'
```

- `errorTurnDelay` (default `4`, minimum `1`).
- `minBytes` (default `1024`, minimum `128`) — the same key as the image option; fields below it are not considered.

Identity and routing keys (`id`, `call_id`, `tool_use_id`, `name`, `type`, file/path keys and the range keys) are never dropped, so the call stays routable and its JSON stays parseable; a replacement is accepted only when it is strictly shorter on the JSON wire.

### Tool-aware structured distillation (`structuredTrim`)

**Off by default.** The other passes either dedupe repeats (lossless) or cut a fixed head and tail (lossy, structure-blind). This engine reads the shape of a tool result and keeps what a model actually needs:

- **Test / command logs** — head context, every failing block with a few lines of stack or context, and the tail summary; passing runs and middle noise collapse into `...[structured trim: omitted 48 lines (1472 chars), kept 8 diagnostic blocks]...`.
- **Search / directory listings** — hit counts capped per file and files overall, or the first and last entries of a flat list: `...[structured trim: omitted 50 entries (700 chars)]...`.
- **Large valid JSON** — a still-valid document that keeps every top-level key and status evidence (`status`, `error`, `ok`, `exit_code`), truncating long arrays and huge leaf strings: `...[196 more items omitted]...`.

Set `"structuredTrim": true` to apply it to genuinely old history (strictly before the latest complete turn); `"trim": "structured"` applies the same engine to this turn's tool text when `truncateToolText` is on and the text exceeds `truncateToolAbove`. Auxiliary keys `headLines` (default 12, or 20 for a flat list), `tailLines` (default 15, or 10), `perFile` (default 3), `maxFiles` (default 40) and `blockBudget` (default 8000) tune the cut; `minBytes` (default 4096) is the floor. A result is adopted only when it is strictly shorter on the wire, and a field carrying an existing marker is never rewritten again. The distill pass skips the current turn, the latest complete turn, guarded/pinned rows, error results and signed rows, and it is skipped entirely when the request carries an explicit `cache_control`.

**Success judgement (protocol-level `completed` is not command success):** only results that are provably successful with no contradicting signals are pruned. An Anthropic `tool_result` is protocol success when `is_error` is omitted (its normal success shape) or explicitly `false`; `is_error:true` and any other value (e.g. `"false"`, `1`, `null`) are kept. A string success envelope must be a canonical, flat JSON object (may contain `stdout`/`output`/`result`/`content` text, empty `stderr`, `exit_code`/`exitCode`/`returncode` as integer 0, or `ok:true`, `success:true`, `error:false`, or `status` equal to `success`/`ok`/`passed`). Contradictory signals (e.g. `status:"failed"` with `ok:true`, `success:false` with `error:false`), unknown envelope fields, duplicate keys, non-empty `stderr`, and non-canonical JSON are all kept. Chat `role:"tool"` bare text, Responses `status:"completed"` (protocol completion), and Gemini responses with neither an `error` nor their own success evidence are conservatively kept.

**Protection scope (0.5.0: narrowed to what the breakpoint actually covers):** the current call chain (everything after the last model item, including parallel tool outputs) and the most recent complete historical turn are always kept; unpaired or gapped turns, error/unknown-status results, signature/thinking blocks, text carrying any marker from this plugin, and originals referenced by an existing diff marker (`message N text K`) or image location (`message N content block P`) are not pruned. Protection from a client cache breakpoint is now scoped rather than request-wide:

- A **top-level** `body.cache_control`, or cached content (`cachedContent`/`cached_content`) anywhere in the request, still passes the whole request through unchanged — that breakpoint may cover the current row too.
- A breakpoint on a **message row** (including inside a `tool_result`) protects that row and its whole `0..K` prefix byte-for-byte; rows **after** it remain eligible for every pass (prune, trim, history images, this turn's dedupe/truncation).
- A breakpoint on `system` or `tools` protects nothing beyond those sections themselves: neither is ever rewritten here, so it no longer disables compression for the messages.
- A signed / `thinking` / `redacted_thinking` / `reasoning` block or an encrypted field pins only its own carrier object; Anthropic thinking blocks and Responses reasoning items are skipped cleanly rather than making the request unsupported.

An image location must resolve to a real inline image block; if a reference is unexplainable, out of range, points at a non-image, is signature-bound, or the check budget runs out, the whole request passes through unchanged (except that a *top-level* protection boundary — top-level `cache_control` or cached content — may still get the current-message-only duplicate-image omission described below; an unverified locator or exhausted budget never does). The check covers all text in the request that could carry a marker (including user text, tool arguments, and system or protected-field error results), and verifies `text K` by the delta of actually enumerable field indices.

**Whole-request transaction and combined protection:** C runs a single transaction per request — "precheck (references + budget) → plan the omission → commit". Once enabled, if any reference or eligibility cannot be verified, if a protection cannot be classified, or if any stage's shared budget runs out, the whole request passes through unchanged: no partial truncation/omission/image rewrite is committed, and no new breakpoint is added (even with `cacheControl:"auto"`). This is enforced, not just intended: the request is deep-copied before the first mutating stage and restored byte-identical on any later failure, deadline, or cancellation (reported as skipReasons `timeout`, `cancelled`). The one narrow exception is a **top-level** protection boundary (a top-level `body.cache_control` or cached content): there the whole history, tool text, history images and cache breakpoints are left byte-for-byte untouched, and the only pass that resumes is exact duplicate-image omission **inside the current writable message** (and only when that message itself carries no breakpoint, signature, encrypted field or existing marker/locator). Row-level and signed protections are narrower still — they are honored row by row (per the scope list above) while the rest of the request still compresses. This never opens the protected lossy truncation, history-image or cache-breakpoint paths, and it never deletes text a live `text K` or image locator points at; an unclassified/unknown shape, an unsafe reference, or an exhausted scan budget still fails closed to a whole-request pass. Only the "enabled but the last item is not writable" case (e.g. assistant prefill), which shares no state, stays fully compatible. Combined with `historyTrim` and `historyImageKeepTurns`, all share the one precheck: source lines pointed at by an active `text K` reference are not truncated; an image replacement that would change the same message's `text K` indices is skipped entirely; originals pointed at by an image location (even inside tool arguments) are not replaced by a placeholder; this turn's reference carriers are kept verbatim under `truncateToolText`/`toolDedupe`. With only the old (0.3.1-era) options on, behavior is byte-for-byte identical to 0.3.1. JSON strings inside tool arguments are decoded under the shared budget before checking references (`\uXXXX` escapes are recognized too); if it cannot be verified safely, it is kept. Stage order per request is: preflight → `snapshotFold` → `inputPrune` → `structuredTrim` → `historyTrim` → prune plan → history images → this turn's dedupe / arrival slimming / truncation → image dedupe; an automatic breakpoint is skipped after history is actually rewritten. Replay, adjacent outbound prefixes and character-for-character rebuild are in `bench-prune/` (a separate directory, not a release file).

Setting `"historyImageKeepTurns":1` keeps images from the most recent user turn (including this one) and omits earlier inline images that can be safely replaced. A placeholder only says an attachment once existed and contains no image detail; to reason about that image again later, resend it. A history image inside a cache-breakpoint-protected prefix (any row at or before the last message-row breakpoint) is kept byte-for-byte. If this plugin rewrites history images, it also skips the automatic breakpoint for that request.

In OpenAI Responses requests, setting `historyImagePlaceholder` to `"image-slim"` switches to the image-slim slot format that agy-bridge recognizes, e.g. `[0.25 MB image left out here: omitted]`. `historyImageKeepTurns` must then be set to `1`–`32`. Each eligible old `input_image` is replaced, in place, with an `input_text`, including inline images in user messages and in `function_call_output` / `custom_tool_call_output` arrays. The format keeps block count and order. Under other protocols and with this option off, the history-image placeholder is `[historical image omitted]`.

Every marker this plugin writes into model-visible text is neutral English, including image / history-image placeholders, locations, exact/prefix/suffix/multi-hunk dedupe, smart/head-tail truncation, stale snapshots, structured distillation and input pruning. The plugin still recognizes the Chinese markers written by 0.3.0 (such as `[重复图片，已省略]`, `[历史图片，已省略]`) and the supported image-slim format: those old markers are never rewritten again, and their locations still protect the originals they point at. User text, the meaning of locations, and the protection logic do not change with language.

Dependencies in the synchronous stage use only relative imports inside the plugin. The text algorithm borrows diff-match-patch's idea of stripping common prefixes and suffixes and reimplements it by line boundary, history range and gateway budget; image encoding keeps using sharp. [Magpie middleware](https://usemagpie.ai/docs/zh/plugins#middleware) · [diff-match-patch source](https://github.com/google/diff-match-patch/blob/62f2e689f498f9c92dbc588c58750addec9b1654/javascript/diff_match_patch_uncompressed.js#L135-L157) · [sharp resize](https://github.com/lovell/sharp/blob/fc32e0bd3f9111b80cf078df7b0cfc355695674e/lib/resize.js#L200-L249)

### Reversible pruning: the append-only recall log (`recall`)

Pruning used to be irreversible: a stub replaced the original and the original was gone. With `recall` on (the default), pruning is a rendering, not a deletion — every pruned original is stored verbatim in an append-only sidecar log, and the stub that replaces it carries the label it was stored under, so the content can be fetched back exactly. Borrowed from dsh-argp's append-only log + labelled stub + verbatim recall; the log and the labels are this plugin's own implementation.

- **What gets logged.** The Bun hook runs before the middleware and sees the pristine request, so it logs each prunable field verbatim *before* any stage rewrites it: tool-result text (paired with its call, so the label knows the tool and the path/command) and long tool-call argument leaves (the `inputPrune` targets, including JSON-string arguments). The middleware enumerates the same fields and attaches the matching label to each stub it writes. All four protocols are enumerated: anthropic `tool_result` blocks, chat `role:"tool"` rows **and the legacy `role:"function"` result rows**, responses `function_call_output` / `custom_tool_call_output`, and gemini `contents[].parts[].functionResponse.response` (a gemini request used to enumerate nothing at all, because the builder read only `messages`; gemini originals are now logged like any other). A gemini envelope that reports a failure (`error`, `ok:false`, `success:false`, a non-success `status`, a non-zero exit code, or a nested `payload.error`) is never logged — it is kept verbatim instead, and the summary span stops there. Fields under 64 chars are never logged — a marker plus its token is ~90 bytes, so nothing that small can ever carry one.
- **Labels.** A label is `facet#hash`: the facet is a human hint (`document:<path>`, `command:<family>`, `errorcode:<CODE>`, or `tool:<name>`), the hash is a 64-bit content hash of the original. Two identical originals from the same facet share one record. A stub looks like `[history pruned: 14337 chars from tool "bash"; success: exit_code 0] [recall: tool:bash#496850d146e42815]` — the token always goes *after* the marker's closing bracket, so existing marker parsers keep working. A lookup only accepts a bare 16-hex hash or a well-formed label whose hash is exactly 16 hex digits, and requires the record's own metadata to name that same hash, so the label the model or the operator types can never resolve to a file outside this log.
- **Where the log lives.** `$MAGPIE_SQUEEZE_RECALL_HOME`, else `$XDG_CACHE_HOME/magpie-squeeze/prune-log/<user>` (default `~/.cache/...`). One record is `<hash>.json` (metadata: label, tool, path, size, session, time) plus `<hash>.txt` (the verbatim original). Records are written once via tmp-file + rename and never mutated; logging the same original twice is a no-op. The log is local-only and never leaves the machine.
- **Bounds (so the log cannot grow without limit).** 32 MiB total, 512 records, 7-day retention, enforced on every append (oldest whole records evicted first). Per request the bound is the enumerator's own scan budget (`maxScanChars`, 8 MiB by default) plus the hook's deadline check; originals already in the log cost nothing, so a long history is logged across turns instead of only ever logging its first 8 MiB. Sub-options: `{"recall":{"maxStoreBytes":33554432,"maxRecords":512,"retentionDays":7,"minLogChars":64}}`. Wipe it by deleting the `prune-log` directory.
- **Known limit: the log can be unavailable.** The log and the stubs are written by two different parts of the host, and the second one cannot read disk: the Bun hook has `fs` and appends the originals, while the synchronous middleware that rewrites the request never reads the log — it stamps `[recall: ...]` from its own enumeration of the same fields. If the log cannot be written when a request comes in (the directory cannot be created, the disk is full, permissions changed, the path is a file), the hook stores nothing but the middleware still writes its tokens: those stubs claim the original was kept, and recall returns `not found`. This cannot be prevented from the hook's side, so it is reported: the request still goes through unchanged and the hook prints one line, `squeeze(hooks): recall log unavailable — stubs will carry tokens that cannot be resolved: <cause>` (or `recall log incomplete — N of M originals were not stored` when only some writes fail, or `recall log skipped (hook budget exhausted) — stubs will carry tokens that cannot be resolved` when the hook ran out of its 400 ms recall budget before it could enumerate). Treat that line as "pruning this session is not recoverable" and fix the log path before relying on recall. The same is true of a log wiped by hand or by the caps above: old stubs survive in the conversation, their records do not.
- **The summary never deletes text the log does not hold.** The span guard is the enumerator's own verdict, not a second opinion: before a span is spliced, every row in it whose tool text the enumerator could not accept (a field under `minLogChars`, a field already carrying a marker, a field the scan budget could not reach, an ambiguous legacy row shape) ends the span before that row, and `applySummary` refuses a hand-built span that reaches one anyway. The checkpoint header states what was verified — `originals kept in the local recall log` only when every row in the spliced span is covered, `originals NOT retained (this span's tool text is not in the recall log)` otherwise, and `originals NOT retained (recall is off)` when recall is off. Ordinary prose rows are unaffected: the enumerator only speaks about tool text, and prose is what a summary is for.
- **Recall, model-facing.** The plugin exposes three tools over Magpie's MCP server (`/mcp/magpie/tools`, served by the gateway at `http://127.0.0.1:3425/mcp/magpie/tools`): `magpie-squeeze_recall_history` (fetch verbatim originals by label, budgeted by `maxChars`, up to 5 labels per call), `magpie-squeeze_list_labels` (what the log holds, newest first), and `magpie-squeeze_search_history` (literal keyword search with an excerpt per hit). Add that MCP address to the agent (e.g. `claude mcp add --transport http magpie-tools http://127.0.0.1:3425/mcp/magpie/tools`) or via the Library MCP router. **This needs the plugin's server entry (`index.mjs`, `"main"` in `package.json`) to be loaded by the host.** If the host does not load it, the model-facing tools are unavailable — the operator CLI below still works, and the README says so plainly rather than pretending otherwise.
- **Recall, operator.** `magpie-squeeze-recall list [--limit N] [--session S]`, `get <label> [--offset N] [--max-chars N]` (prints the original verbatim to stdout), `search <keyword> [--limit N]`, `stats`, `prune [--days N] [--max-bytes N] [--max-records N]`. Exit codes: 0 ok, 2 usage error, 4 label not found. A missing label — evicted, expired, or never logged — fails cleanly with `not found`; the pruning itself is unaffected.
- **What is NOT recalled.** `toolDedupe` replacements need no token: they name the in-request location of the surviving copy (`[identical to message N text K, ...]`), which stays in the wire. A stub whose token is missing (field too small to log, or the log was wiped) is still a valid stub — it just cannot be resolved.
- **Secrets.** Pruned content may contain secrets (tokens, keys, file contents). The log stores it verbatim, on local disk, mode `0700`. It is never sent anywhere by this plugin — but anyone (or any tool) with access to the machine can read it. If that matters, set `recall:false` (pruning then becomes irreversible again) or wipe the log regularly.
- **Off switch.** `{"recall":false}` disables logging and tokens entirely; pruning itself keeps working exactly as before. Rollback for this feature is that one flag.

### LLM summarization (L2): capping absolute growth (`summarize`)

Every deterministic stage only deletes repeats and stale content, so a session whose turns keep adding *new* tool output still grows: on the plugin's own 8-turn fixture the default saves 82.18% of the bytes but the request still grows as new tool output arrives (the largest single-turn request is ~70k, turn 5; only re-read turns collapse — turn 8 is 13k). Summarization is the only stage that can cap that growth: it replaces the oldest history span with one short summary checkpoint, so the request stops growing past the window instead of merely growing more slowly.

- **Default: off.** No model is reachable from this plugin by default, so `summarize` is `false` unless a summarizer is configured. There is no host-provided model call to discover: the middleware is synchronous moejs (no timers, no fetch, no fs) and physically cannot call a model, and the repo contains no `ctx.llm`, gateway endpoint, or credentials. The summary call runs in the async Bun hook (`squeeze.hooks.js`), the only place an awaited call can live.
- **Wiring a summarizer (in order).** (1) `ctx.summarize`: a host-provided async function `summarize(promptBody, { signal }) => text` — the injection point for a future host API. (2) `{"summarize":{"enabled":true,"module":"./my-summarizer.mjs"}}`: a JS module the operator writes, exporting `summarize` (or a default function); this is the credential-free path — the module calls whatever model the operator already has and this plugin never sees a key. (3) `{"summarize":{"enabled":true,"endpoint":"https://…/v1/chat/completions","model":"…","headers":{…}}}`: a built-in OpenAI-compatible chat-completions adapter; auth only via operator-supplied `headers` (nothing is defaulted or invented), and only chat/anthropic-shaped bodies (a `messages` array) are supported — responses/gemini bodies fail closed. Point the endpoint at your own gateway/proxy; do not point it at a public endpoint without your own auth.
- **Double gate (both must pass).** Context ≥ 80% of `windowChars` (default 1,048,576 chars, ~256k tokens at ~4 chars/token — set it from your model's real window) AND prose ≥ 50% of the window. Prose is user/assistant text; tool-result text is not prose. The gates exist because summarizing tool output (logs, file contents) through a model is lossy and cannot preserve exact values — prose is what a summary can faithfully carry. On the plugin's own fixture the gates never fire (prose is 36 chars per turn against ~400k chars of tool output): that fixture's growth is tool output, already handled by deterministic pruning, and L2 correctly stays out of the way.
- **Exact live prefix.** The summary call sends the live request body (cloned) with the instruction appended as the final user message — never a rebuilt transcript. The provider therefore sees the prefix it already has cached (dsh-argp measured 98.8% cache hit reusing the live prefix vs 0% for a rebuilt transcript).
- **Transaction-scoped, fail-closed.** The span is the oldest history up to the retained tail (the last complete turn + the current turn, `retainTurns: 1`), stopping before the first existing summary checkpoint, the first signed row, the first error result, and the first row whose tool text the recall log does not hold (see "The summary never deletes text the log does not hold" under [Reversible pruning](#reversible-pruning-the-append-only-recall-log) — on this repository's own 8-turn fixture that row is the oldest re-read, whose text ends in a bare omission marker and is therefore never logged, so the span stops there and later turns summarize from that same point); system and developer rows are never in the span and never removed — the span starts after any leading system/developer rows (for the chat protocol the system prompt is `messages[0]`) and stops before any system/developer row later in the history, and a span that would consist only of system/developer rows produces no summary at all. An error result ends the span where it begins: the recall log never holds one (the enumerator skips them), so deleting one would lose text the checkpoint's header would still claim is recoverable. The checkpoint is inserted right after the preserved system/developer row(s), so the message order stays valid. Whole-protected requests (`cache_control`) are never summarized. A turn starts at a genuine user prompt, or at a tool call that follows a tool result (a new assistant response after the previous tool results came back) — the second rule matters for agent sessions, which have one user prompt followed by many tool-call cycles; without it a whole session is one "turn" and nothing is ever old enough to summarize. Tool-result rows themselves are not turn boundaries. The live body is untouched until the summary validates (non-empty, shorter than the span, within `maxSummaryChars` 4096, **and** strictly smaller on the wire: the comparison is the serialized checkpoint row against the serialized span rows it replaces, header and JSON escaping included, so a checkpoint near `minSpanChars` that would grow the request is refused); the replace is a single splice, and the hook's snapshot/restore covers a throw on top of that. A failed, empty, too-long, not-shorter or timed-out summary leaves the request byte-identical. The summary itself is appended to the recall log (`tool: "summarize"`) so it is auditable, and the checkpoint header records the span covered and whether the originals are actually in the recall log (verified per span, not assumed from the `recall` setting). Note the stages compose: the retained tail is still subject to the deterministic passes, so `historyTrim` may head-trim the older retained cycle's tool results (it keeps head + tail, it does not delete) — the summary covers the span, the checkpoint itself is never trimmed or re-summarized.
- **Provenance.** The instruction requires every load-bearing claim to carry its source inline (`[source: tool output]`, `[source: user words]`, `[source: own inference]`), never to invent one, and never to raise or lower confidence because evidence was elided.
- **Costs and limits.** One extra model call per compaction (the gates make it rare), plus the summary's own output tokens; the summary call has its own `timeoutMs` (default 60 s), separate from the hook's 2500 ms image deadline — a real summary call takes seconds, and bounding it by the image deadline would abort every call. A slow summary can starve the image work on the same request (its deadline is measured from the hook start). Each compaction necessarily invalidates the prefix cache from the checkpoint onward: expect exactly one refill, then recovery. Second pass is byte-identical: a summary is never re-summarized.
- **Measuring it.** `node scripts/replay.mjs --summarize-stub --options '{"summarize":{"enabled":true,"windowChars":120000,"contextRatio":0.5,"proseRatio":0,"minSpanChars":5000}}'` runs the stage with a deterministic stub summary (a stand-in, not a model). With the *default* gates the stub fires 0 times on the fixture — that is the gates working, not a bug; the demo thresholds above (prose gate disabled) exist only to measure the mechanism. Measured on the 8-turn fixture with those demo thresholds: 80.55% saved (1,947,699 → 378,732 bytes) versus 82.18% default, 6 summaries replacing 1,011,302 chars, prefix reused 0/7 (each compaction necessarily invalidates the cache from the checkpoint onward). A real model summary will differ in size and fidelity; treat the stub numbers as a mechanism check, not a savings promise.
- **Off switch / rollback.** `{"summarize":false}` (the default). Removing the option removes the feature; no other stage depends on it.

## Installation

When loaded as a folder, dependencies are not installed automatically; install `sharp` once in the plugin directory:

```bash
cd magpie-squeeze
npm install --omit=dev
# or: bun add sharp
```

Then add it to magpie (the first add prepares the Bun host):

```bash
magpie plugin add ./magpie-squeeze
magpie plugin --json          # confirm middleware / hooks both loaded
```

After upgrading an installed local directory, run `magpie plugin off magpie-squeeze` then `magpie plugin on magpie-squeeze` so the Bun host loads the new source too. When only the middleware entry changes, the gateway checks the file periodically.

## Options

```bash
magpie plugin options magpie-squeeze '{"maxEdge":1568,"quality":82,"toolDedupe":true,"truncateToolText":true,"cacheControl":"auto"}'
```

From 0.4.0, `toolDedupe` (content-chunks) and `historyPrune` are on by default; 0.5.0 adds two more default-on passes, `snapshotFold` and `inputPrune`, plus cache-aligned batch pruning. `structuredTrim` stays an opt-in. `recall` is on by default (see [Reversible pruning](#reversible-pruning-the-append-only-recall-log)); set `{"recall":false}` to disable logging and tokens (pruning itself is unaffected). Read the current options, merge your changes into the existing JSON, then submit the whole object; to roll back the default rewriting, add `"toolDedupe":false` and/or `"historyPrune":false` explicitly (the latter also switches off `snapshotFold` and `inputPrune`).

### Presets

`preset` selects a set of defaults; it never forces a configuration. `"default"` is the tuned configuration measured below, and is what you get when the key is absent. `"safe"` is the conservative preset: fidelity and next-turn prompt-prefix cache stability over savings. Any other value (including a typo) is ignored and the tuned defaults apply. Explicit options always win over preset values — `{"preset":"safe","historyTrim":true}` re-enables history trimming under the safe preset, and `{"preset":"safe","historyPrune":{"pinMode":"loose"}}` keeps strict pinning off while leaving the rest of safe in place.

| | Tuned (default) | Safe (`preset: "safe"`) |
|---|---|---|
| `historyTrim` | `true` | `false` — history is never head-cut, so the cached prefix keeps matching |
| `historyPrune.pinMode` | `"loose"` | `"strict"` — the 0.4.3 rule: any unparseable fragment pins its whole field |
| `historyPrune` | `true` | `true` — pruning stays on, in cache-aligned batches |
| `recall` | `true` | `true` — every lossy pass stays reversible via the append-only log |
| `slimOnArrival` | `true` | `false` — large re-reads stay whole on arrival, trimmed only when they become history |
| `egressGate` | `false` | `false` — the pre-send egress gate stays off (it runs unanchored: no provider usage is visible to the plugin) |
| `summarize` / `truncateToolText` / `structuredTrim` | `false` | `false` — the opt-in lossy stages stay off |
| `toolDedupe`, image passes | on | on — duplicates collapse to a reference to the surviving in-request copy, and image omission names the in-request original, so the content stays in the request |
| 8-turn fixture (`scripts/replay.mjs`) | 82.18% saved, prefix reused 2 of 7 turns | 33.66% saved, prefix reused 3 of 7 turns |

The safe number is the 0.4.2-era posture plus recall: with history trimming off and strict pinning, the fixture's two largest history fields stay whole (each ends in a bare `[... 42 lines omitted]` note that strict pinning protects), so the saving comes from `historyPrune` and `snapshotFold` alone. The tuned number is what the `historyTrim` trial plus loose pinning plus arrival slimming bought. The safe preset also turns off arrival slimming, so under safe the current turn is only deduped (and image-omitted); under tuned, large re-reads are head-cut on arrival.

Example with the 0.5.0 passes pinned on and the new sub-options spelled out:

```bash
magpie plugin options magpie-squeeze '{"snapshotFold":true,"inputPrune":{"supersedeWrites":true,"purgeErrors":true,"errorTurnDelay":4,"minBytes":1024},"historyPrune":{"triggerBytes":200000,"targetBytes":100000,"cacheAlign":true,"batchBytes":100000},"metrics":true,"metricsLog":true}'
```

### Migrating from 0.3.0

0.3.0 had this-turn dedupe on by default, 24000-char truncation on by default, and `cacheControl: "auto"` by default. 0.3.1 turned all three off by default; 0.4.0 default-on turns this-turn dedupe (`toolDedupe`, content-chunks) and history pruning (`historyPrune`) back on, while **lossy truncation and automatic cache breakpoints stay off by default**:

- `toolDelta: true` (and the exact dedupe it enabled by default) becomes `"toolDedupe": true` (default `true` in 0.4.0); the chunk mode is chosen by `"toolDedupeMode": "content-chunks"` (default) or `"legacy"`.
- The old `truncateToolAbove: 24000` that took effect directly now requires `"truncateToolText": true` first (**still off by default**); `truncateToolAbove`, `head`, `tail`, `trim` remain the threshold and mode.
- `cacheControl` still defaults to `"off"`; only an explicit `"auto"` adds breakpoints.

After upgrading, the old `toolDelta` key is ignored, and a standalone numeric `truncateToolAbove` no longer triggers truncation; this is deliberate, to avoid silently going back to 24000-char truncation after an upgrade. To keep the old behavior, submit this explicitly in a new session:

```bash
magpie plugin options magpie-squeeze '{"toolDedupe":true,"truncateToolText":true,"truncateToolAbove":24000,"trim":"head-tail","cacheControl":"auto"}'
```

The history example below limits history-image omission to Responses and keeps the most recent turn's images. History tool truncation and blank-line folding apply only to Anthropic, Chat and Responses, excluding Gemini. They are independent of this turn's `toolDedupe` / `truncateToolText`.

```bash
magpie plugin options magpie-squeeze
magpie plugin options magpie-squeeze '{"historyTrim":{"maxToolLength":8000,"truncationMode":"head","foldBlankLines":true,"protocols":["anthropic","chat","responses"]},"historyImageKeepTurns":1,"historyImagePlaceholder":"image-slim","historyImageProtocols":["responses"]}'
```

`historyTrim.protocols` and `historyImageProtocols` take case-sensitive arrays of Magpie protocol names (`anthropic`, `chat`, `responses`, `gemini`). When omitted, the enabled history rewriting applies to all supported protocols. An empty array or a non-array matches no protocol, and unknown values match none. The two only limit their own kind of history rewriting; this turn's dedupe, truncation and image re-encoding remain controlled by their own options.

Setting `historyTrim` to `false` turns off both history tool truncation and blank-line folding. To turn off only folding, set `historyTrim.foldBlankLines` to `false`. To turn off history-image omission, set `historyImageKeepTurns` to `0`.

| Option | Default | Purpose |
|---|---|---|
| `preset` | `"default"` | `"default"` (tuned defaults) or `"safe"` (safe preset, see Presets above). Any other value is ignored and the tuned defaults apply. Explicit options always win over preset values |
| `gatewayTimeoutMs` | _(none)_ | Host-supplied cap for Magpie's async request hook, in milliseconds. The plugin has no default for it; the effective hook deadline is `min(selfTimeoutMs, gatewayTimeoutMs)` when the host supplies one, and `selfTimeoutMs` (2500 ms) otherwise |
| `selfTimeoutMs` | `2500` | The plugin's own compression timeout, in milliseconds. Enforced by the async hook and by the synchronous middleware (a wall-clock check between stages, plus `ctx.signal`); the middleware passes the request through unchanged when it fires |
| `maxEdge` | `1568` | Long-edge cap for the resize path. Full-resolution lossless screenshots keep their size |
| `quality` | `82` | JPEG quality |
| `minBytes` | `65536` | Minimum image byte size to enter re-encoding. Duplicate-image matching is decided separately |
| `keepPng` | `true` | Regular PNGs stay PNG after re-encoding, keeping the alpha channel. Full-resolution lossless screenshots always output PNG |
| `losslessScreenshots` | `true` | Enable full-resolution lossless compression for eligible PNG screenshots |
| `bppScreenshotMax` | `0.5` | Maximum compression density for the screenshot heuristic, in original bytes ÷ pixels |
| `maxScreenshotPixels` | `16000000` | Maximum pixel count for the full-resolution lossless path |
| `alphaFlatten` | `false` | Explicitly allow flattening convertible transparent PNGs onto `alphaBg` and outputting JPEG |
| `alphaBg` | `"#ffffff"` | Flatten background, accepts `#rgb` or `#rrggbb` |
| `toolDedupe` | `true` | **On by default.** Exact dedupe and line diff of this turn's tool text; set `false` for byte-for-byte passthrough. Mode via `toolDedupeMode` |
| `toolDedupeMode` | `"content-chunks"` | `toolDedupe` mode: `"content-chunks"` (default, chunk search, catches out-of-place duplicates) or `"legacy"` (old exact dedupe + greedy line diff) |
| `dedupeMin` | `512` | Minimum character count for tool-result dedupe/diff when `toolDedupe` is in effect |
| `truncateToolText` | `false` | Set to `true` explicitly to lossy-truncate this turn's oversized tool text (**off by default**). Independent of `toolDedupe` |
| `truncateToolAbove` | `24000` | `truncateToolText` threshold in UTF-16 code units. `head` default 9000, `tail` default 3000 |
| `trim` | `"head-tail"` | Under `truncateToolText`, set `"smart"` to keep extra diagnostic lines from oversized tool results, still marking what was omitted |
| `imageDedupe` | `true` | Replace exact duplicate image copies in this turn with a placeholder pointing at the original |
| `historyTrim` | `true` (trial) | `true` enables history tool-text truncation with default settings; an object can override the sub-options below; `false` turns it off |
| `historyTrim.maxToolLength` | `2000` | Truncation length for historical tool text in UTF-16 code units, range `256`–`1000000`, independent of this turn's `truncateToolAbove` |
| `historyTrim.truncationMode` | `"head"` | `"head"` keeps the start, `"head-tail"` keeps start and end. Independent of this turn's `trim` |
| `historyTrim.foldBlankLines` | `false` | Set `true` explicitly to fold blank lines in eligible historical plain-text messages |
| `historyTrim.protocols` | omitted (all supported) | Limits both history tool truncation and blank-line folding to the listed protocols |
| `slimOnArrival` | `true` | **On by default.** Head-cut a large re-read on arrival (see below); `false` turns it off. Only effective when `toolDedupe` is on (the current-turn family master switch) and only after dedupe produced no replacement for the field |
| `slimOnArrival.minChars` | `8192` | A current-turn result must be at least this long (UTF-16 code units) to be slimmed on arrival. Range `1024`–`1MiB`; raised to at least `headChars + 1` |
| `slimOnArrival.headChars` | `2000` | Head kept by the arrival placeholder; defaults to `historyTrim`'s effective `maxToolLength`, so a slimmed re-read is byte-identical to what `historyTrim` produces for it next turn. Range `256`–`1000000` |
| `historyPrune` | `true` | **On by default.** Old tool-result pruning; set `false` to disable, or an object overrides the sub-options below |
| `historyPrune.triggerBytes` | `200000` | UTF-8 byte threshold for tool-result text in the request; unchanged below it. Range `1024`–`16MiB` |
| `historyPrune.targetBytes` | `100000` | Prune until total tool-result text is at or below this, starting from the earliest complete turn. Capped at trigger when above it |
| `historyPrune.minFieldBytes` | `4096` | A single tool-result text must be at least this large to be a candidate. Range `256`–`1MiB` |
| `historyPrune.scanMax` | `8388608` | Character budget for parsing, verification and counting; exhausting it makes the whole request pass through |
| `historyPrune.protocols` | omitted (all supported) | Enable only for the listed protocols |
| `historyPrune.cacheAlign` | `true` | Prune in fixed watermark batches so a settled pruned prefix stays byte-identical across appended turns. `false` keeps the legacy greedy pass |
| `historyPrune.batchBytes` | `triggerBytes - targetBytes` | Bytes saved per watermark batch; an explicit positive integer overrides the default. Range `1`–`16MiB` |
| `historyPrune.pinMode` | `"loose"` | Which reserved-keyword fragments pin their field verbatim in the preflight. `"loose"` (default) pins only real squeeze markers (`[history pruned:`, `[stale snapshot:`, …) and locator-shaped fragments (carrying a `message N` / `text N` ordinal or a `lines A-B unchanged` range, which might be a malformed locator naming a real source). `"strict"` restores the 0.4.3 rule: any unparseable fragment (`[9 lines omitted]`, `lines omitted]`, `已省略`) pins its whole field. Valid locators, signed blocks and cache breakpoints pin identically in both modes. Loose is what lets the default reach 82.18% on the 8-turn fixture; strict gives 62.68% (42.26% in the first historyTrim trial, before arrival slimming and the fold-superseder weak pin added ~20pp) |
| `snapshotFold` | `true` | **On by default.** Fold stale same-target snapshots (a re-read file, or the same read-only command run again) into `[stale snapshot: …]`. Needs `minBytes` (default `512`) as its floor. Set `false` to disable; automatically off when `historyPrune` is `false`, unless `snapshotFold:true` is given |
| `inputPrune` | `true` | **On by default.** Prune bloated historical tool-call **arguments**; set `false` to disable, or an object overrides the sub-options below. Automatically off when `historyPrune` is `false`, unless `inputPrune:true` is given |
| `inputPrune.supersedeWrites` | `true` | Replace a historical `Write`/`Edit` payload already superseded by a later complete successful full-file `Read` or `Write` on the same path |
| `inputPrune.purgeErrors` | `true` | Replace the arguments of a failed call after `errorTurnDelay` model turns; the error result itself is kept |
| `inputPrune.errorTurnDelay` | `4` | Model turns that must pass after the failed call. Minimum `1` |
| `inputPrune.minBytes` | `1024` | Minimum argument/field size to consider. Minimum `128` |
| `structuredTrim` | `false` | Set `true` explicitly to distill **historical** tool results by shape (test logs, listings, large JSON). Opt-in, independent of `truncateToolText` |
| `structuredTrim` cut | see text | `headLines` `12` (`20` for a flat list), `tailLines` `15` (`10`), `perFile` `3`, `maxFiles` `40`, `blockBudget` `8000`, `minBytes` `4096` |
| `summarize` | `false` | **Off by default.** LLM summarization (L2): replaces the oldest history span with one summary checkpoint, the only stage that caps absolute growth. Double-gated (context ≥ 80% of `windowChars`, prose ≥ 50% of the window); needs a configured summarizer — `ctx.summarize`, `summarize.module` (a JS file exporting `summarize`), or `summarize.endpoint` (OpenAI-compatible chat-completions URL, operator-supplied `headers` for auth). Sub-options: `windowChars` `1048576`, `contextRatio` `0.8`, `proseRatio` `0.5`, `maxSummaryChars` `4096`, `minSpanChars` `20000`, `retainTurns` `1`, `timeoutMs` `60000` |
| `egressGate` | `false` | **Off by default (opt-in).** Pre-send egress gate (see above): when the projected context crosses `min(windowChars × contextRatio, windowChars − outputBudgetChars − 0.02 × windowChars)`, the `historyPrune` trigger/target are lowered toward a retained tail of `windowChars × retainRatio`. Only an explicit `true` or an object with `"enabled": true` turns it on — it runs unanchored (no provider usage is visible to the plugin), so a wrong window only moves when it fires. Inert when `historyPrune` is `false` |
| `egressGate.windowChars` | `1048576` | The model's context window in chars; set it from the model's real window. Range `1024`–`64MiB`. Keep in sync with `summarize.windowChars` |
| `egressGate.contextRatio` | `0.8` | Line A: the gate fires at this fraction of the window. Range `0`–`1` |
| `egressGate.outputBudgetChars` | `0.25 × windowChars` | Output budget reserved by line B; `null` (default) means `0.25 × windowChars`. Range `0`–`64MiB` |
| `egressGate.retainRatio` | `0.2` | Retained tail after compaction, as a fraction of the window. Range `0`–`1` |
| `egressGate.charsPerToken` | `3.5` | Chars per token for the (dormant) usage-anchor conversion only |
| `egressGate.lastPromptTokens` | omitted | Optional usage anchor: the previous request's prompt tokens, from the host (`ctx.lastPromptTokens`) or config. Nothing in Magpie supplies it today |
| `metrics` | `false` | Exact before/after wire accounting per request into the in-process snapshot. Bodies above `256 KiB` are reported as `estimated`, with `savedBytes: null` and `savingsPct: null` (never a stage-hit count) rather than measured twice |
| `metricsLog` | `false` | Emit one `squeeze: metrics {…}` JSON line per request (protocol, byte counts, stage counts, skip reason; never text or secrets). Implies a cheap stage-count summary; does not measure exact bytes unless `metrics` is also on |
| `historyImageKeepTurns` | `0` | `0` disables. Set `1`–`32` to keep the most recent N user turns (including this one); earlier inline images that can be safely replaced become placeholders. Images inside a cache-breakpoint-protected prefix are always kept |
| `historyImageProtocols` | omitted (all supported) | Limits history-image omission to the listed protocols |
| `historyImagePlaceholder` | `"text"` | Default placeholder is `[historical image omitted]`. `"image-slim"` switches the slot format for Responses only, still requiring `historyImageKeepTurns` |
| `cacheControl` | `"off"` | Only an explicit `"auto"` adds breakpoints to tool definitions and raw plain-text messages. Existing breakpoints or exceeding the scan cap (1,024 messages / 4,096 content blocks) keeps the client's setting. Any non-`"auto"` value injects nothing. An automatic breakpoint is also skipped for a request whose history was actually rewritten |
| `tailCacheControl` | `"watermark"` | Controls how rolling tail `cache_control` on the active tail (when the final message row carries a breakpoint) interacts with compaction. `"watermark"` (default) keeps the cached prefix untouched while the message text stays below `tailWatermarkBytes` (which defaults to `triggerBytes`), then peels off only the rolling tail breakpoint so compaction runs in cache-aligned batches while any earlier explicit row breakpoint stays protected; `"strict"` locks `0..finalRow`; `"bypass"` always peels rolling tail breakpoints |
| `tailWatermarkBytes` | `triggerBytes` (`200000`) | The `"watermark"` high-watermark, in UTF-8 bytes of the text in the message array (`messages`/`contents`/`input`: message text, tool-result text, JSON-string tool arguments, image base64; before JSON quoting, excluding `system`/`tools` and object keys). Absent, non-integer or out-of-range values fall back to `triggerBytes`. Range `1024`–`16MiB` |
| `scanMax` | `8388608` | History scan character budget, to protect the middleware's 250ms |
| `debug` | `false` | Log each stage's per-request counts (`dedupe`, `truncate`, `imgDedupe`, `historyImages`, `historyTrim`, `snapshotFold`, `structured`, `inputPrune`, `historyPrune`) plus image-processing stats; implies `metricsLog` |

## Supported protocols

`ctx.protocol` handles all four; the writable zone is decided as follows:

| Protocol | Writable zone | Image block | Text block |
|---|---|---|---|
| `anthropic` | Last `role:"user"` | `image.source.base64` | `text` / `tool_result.content` |
| `chat` | Last `user` or `tool` | data URL in `image_url.url` | `text` / string |
| `responses` | Last user message or `function_call_output` | `input_image.image_url` | `input_text` / `output` |
| `gemini` | Last `role:"user"` contents | `inlineData` / `inline_data` | `functionResponse.response`'s `output` / `result` / `content` / `stdout` strings |

## Client-side long-output recall

This is a **client-invoked** local command, not part of the gateway runtime. It runs a test once, stores the raw output locally, and prints a shorter result to the console. The gateway never calls it, and installing the plugin does not enable it; whether to use it is up to the user at the terminal.

The first supported source is `node --test`'s TAP output, for clients that already have a terminal tool. The command runs the test once, keeps failing assertions, stack traces, source line numbers and statistics, folds passing cases, and prints a command to recall the original by log line number plus an opaque record ID. The command passes through the test process's exit status. **What gets printed to the console is exactly what the client's terminal tool sees**, and the gateway only forwards that portion as the tool result, so the original stays local and is not sent upstream. If the original or a recalled slice still appears in the terminal, it will of course also enter the next request as a normal tool result — when you need "don't hand the evidence upstream", use recall and read only the lines you need.

```bash
# Run the tests in the current directory (equivalent to node --test --test-reporter=tap) and print a summary
magpie-squeeze-output run

# Run your own node test command; adds --test-reporter=tap if no reporter is given
magpie-squeeze-output run -- node --test --test-reporter=tap test/foo.test.js

# Recall the original by record ID and a line range from the raw log (1-based, inclusive)
magpie-squeeze-output read r-1234567890abcdef --lines 18-26 --numbers

# Cleanup: by default clears expired records; --all clears all of this user's records; --id deletes one
magpie-squeeze-output gc
```

`run`'s output looks like:

```
# node --test summary — record r-1234567890abcdef (exit 1)
# 6 tests · 3 pass · 3 fail · 139ms

## FAIL fails middle [testCodeFailure] @ /work/test/demo.test.js:6:1
  middle evidence marker …
  operator: strictEqual
  actual:   …
  expected: …
  stack:
    TestContext.<anonymous> (file:///work/test/demo.test.js:8:10)
    …
# 3 passing tests folded (not shown).
# full log: 3131 B / 99 lines. read any slice with:
#   magpie-squeeze-output read r-1234567890abcdef --lines 1-99
```

### Where the original is stored, and how big

- The location is the caller's private local directory: `$MAGPIE_SQUEEZE_OUTPUT_HOME` (when set), otherwise `${XDG_CACHE_HOME:-~/.cache}/magpie-squeeze/output-recall`, then a per-local-user subdirectory (uid + home hash), with directory mode `0700` and file mode `0600`. Before every read, write and cleanup it checks that this user directory is still owned by the user, is not a symlink, and has no group/other permission bits; if not, it refuses to use that storage (recall exits `4`, and a write falls back to the original text) rather than writing somewhere else. Different local users cannot see each other, and nothing is written into Magpie's own data directory.
- Per user the default is at most `32` records, `32 MiB` total, kept `7` days; one read is at most `500` lines / `1 MiB`. **Capture/save share an `8 MiB` cap** (`stdout` and `stderr` combined); saving a record, eviction and publishing all happen atomically under one cross-process lock; a failed write undoes a half write, and `gc` can clear any leftover orphan files. When over the limit, the oldest are evicted first, but **it first checks whether the new record fits; if not, it delivers the original text and keeps the old records** — it does not delete valid old evidence to make room for one that won't fit.
- These limits can be tuned with environment variables: `MAGPIE_SQUEEZE_OUTPUT_HOME`, `MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS`, `MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES`, `MAGPIE_SQUEEZE_OUTPUT_RETENTION_DAYS`, `MAGPIE_SQUEEZE_OUTPUT_CAP_BYTES`, `MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES`, `MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES`, `MAGPIE_SQUEEZE_OUTPUT_TIMEOUT_MS`.
- A record stores **this one command's raw test output**, with `stdout` and `stderr` kept as their own bytes (multi-byte UTF-8 across chunks is not re-encoded); when both are non-empty they are joined into one record with a `# ---- stderr ----` marker line, and recall reads line numbers over that same joined text. It does not capture other processes, read other logs in the environment, or make network requests.
- Metadata kept next to each record stays local: exit status, TAP statistics, raw bytes/lines, read count and cumulative read bytes, and **that run's command arguments (up to 32 items)**. All of it is local, expires with the record or is deleted by `gc`; clear it all when you need to clean up.
- Recall reads only the file for its record ID. The ID must be `r-` plus 16 hex digits; the record file must be a regular file inside the storage directory — if it has been replaced by a symlink or points elsewhere it is refused. `--max-bytes` / `--max-lines` can only tighten the limits recorded at save time; passing larger values does not loosen them.

### Exit status and back-off

- `run` passes through the test process's exit status as-is: `0` when tests pass, the corresponding non-zero when they fail; a signal-terminated process maps to `128+signal` (using the platform signal number, e.g. `SIGUSR2` gives `140`); a timeout gives `124`.
- In the following cases it **delivers the raw output as-is**, saves no record, and the exit status still comes from the test process: the output is not recognizable TAP; the TAP is incomplete (only a version header, no results or plan); it contains non-comment lines that cannot be classified and no failing result; it reports an unexplainable fatal error with no test results; the raw output exceeds the `8 MiB` capture cap (then it streams the full original, never truncating the tail, and runs only once); a line in the log is larger than one read's byte cap, making line-complete recall impossible; the raw output cannot be written to the local directory; the summary is not shorter than the original (no real byte gain); the record-count limit is `0` (same as not saving: deliver the original, take no storage lock, touch no existing records).
- The summary **keeps all failing assertions** (error message, operator, actual/expected values, code, stack, file line numbers) and statistics, and prints a `read` command shown to fetch it back in one go; only when the summary is no shorter than the original does it deliver the original, never trimming failures or the recall entry point to squeeze bytes.
- `read`'s exit status: `0` on success; `4` for an invalid ID, an out-of-range slice, exceeding a single-read limit, an unsafe path, or a non-private storage directory; `4` when the record is missing or expired. Each recall accumulates read bytes and count in the record's metadata (cross-process locked; the count matches the successful response), verifiable via `read`'s stderr hint.
- A timeout terminates and waits only for the direct child; if a grandchild still holds the output pipe, it waits at most about `0.6 s` more, then forces a finish and exits with `124`, never waiting forever.

With `node --test`, the command runs tests only under an explicit `run`, and only once; the summary folds passing cases and keeps failing assertions, stacks, file line numbers and statistics. When the format is unrecognized, saving fails, a limit is exceeded, or there is no real byte gain, it does not re-run the tests — it falls back to the raw output.

## Metrics and offline replay

`metrics` and `metricsLog` are the in-gateway observability switches; `scripts/replay.mjs` is the offline counterpart. Both are **off by default**, and the default hot path records nothing.

- `metrics: true` records exact before/after wire bytes per request into the in-process collector. To keep the hot path cheap, a body estimated above `256 KiB` is reported as `estimated: true` with `savedBytes: null` (and `savingsPct: null`) instead of being serialized and UTF-8 counted twice — an earlier version wrote the stage-hit count into `savedBytes`, a small integer that was then summed and reported as bytes.
- `metricsLog: true` (or `debug: true`) prints one `squeeze: metrics {…}` line per request: protocol, byte counts, per-stage counts, `skipReason` (`none`, `not_writable`, `protected`, `prune_pass`, `no_savings`, `error`), and `estimated` when it applies; on an estimated body `savedBytes` is `null` (with `estimated: true`). A pass-through prints only `{protocol, skipReason}`. Neither line ever carries prompt text, tool output, keys or image data.
- The collector (`getMetricsSnapshot()` / `resetMetrics()`) keeps totals, per-protocol and per-skip-reason counts, per-stage counts and a bounded 64-entry ring buffer of compact summaries; `record()` only accepts a whitelist of numeric/enum fields, so anything else passed in is dropped. `ctx.report("ready"|"skipped", bytes)` is called with the saving clamped to `32768`.

`scripts/replay.mjs` replays `onRequest` sequentially across every turn of a synthetic, sanitized multi-turn coding session. It measures per-turn and aggregate compression plus stage counts and the `skipReason` breakdown, and runs a **prefix-cache stability** check: whether the serialized historical prefix of turn *t* still reuses turn *t-1*'s prefix (so a real prompt cache would hit) or was invalidated by a rewrite. No network, no model calls, no `sharp`; it only exercises the middleware's pure rewrites.

```bash
node scripts/replay.mjs                                       # default fixture, human table
node scripts/replay.mjs --fixture path/to/turns.json --json   # raw JSON
node scripts/replay.mjs --options '{"snapshotFold":false,"cacheAlign":false}'
```

The fixture is either an array of turns or an object with a `turns` array, and `--options` is merged over `{"metrics":true,"cacheControl":"off"}`. Each row prints before/after wire bytes, the saving, the `skipReason`, `prefix` (`reused` / `INVALIDATED` / `first`) and the `ctx.report` code with its clamped byte count. The script lives in the repository's `scripts/` directory and is not part of the published `files` list.

## Verification

Run in a sandbox without touching your own config or sign-ins:

```bash
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache \
        MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }

m plugin add ./magpie-squeeze </dev/null
m plugin --json
m provider test <provider>
m quota
```

For acceptance, compare upstream bytes with the same input, check changed lines, history content and image parameters, and record the actual model's input and cache tokens separately. The plugin side only guarantees upstream bytes and markers; whether the provider hits cache and how many tokens are saved is decided by the model's `usage`. The plugin does not claim that default settings reduce your bill or slow context growth.

Verifying default-on and rollback: with defaults (empty options or absent keys) this-turn dedupe (`toolDedupe`, content-chunks), history pruning (`historyPrune`), snapshot folding (`snapshotFold`) and input pruning (`inputPrune`) should all trigger where their conditions hold, and the request should not grow. When `{"toolDedupe":false,"historyPrune":false}` is submitted explicitly, this turn's tool text, the history array and the client's existing `cache_control` that reach upstream should all be byte-for-byte identical (the same as the original request "without the plugin") — an explicit `historyPrune:false` also switches off `snapshotFold` and `inputPrune`. Then submit only `{"toolDedupe":false}` (only F off, history pruning still on) and only `{"historyPrune":false}` (only C off, dedupe still on), confirming each affects only its own capability; `"truncateToolText":true` alone truncates and does not dedupe. Test the default image behavior (re-encoding and duplicate-image omission) separately: with all other bytes unchanged, check whether duplicates become placeholders, whether originals are kept, and whether tool-call IDs and signature blocks stay untouched; do not mix its saving into claims about text rewriting.

When verifying the rolling tail watermark, keep a single `cache_control` on the final message row (a stateless client re-sends it every turn) and vary only the tail text: below `tailWatermarkBytes` the request must come back byte-identical, and above it the rolling breakpoint must peel while its own block and any earlier explicit row breakpoint stay untouched. Use non-ASCII tail text (CJK or emoji) to confirm the unit is UTF-8 bytes rather than code units: 1000 astral code points are 2000 code units but 4000 bytes, so a 3000-byte watermark must engage on that text. Adding the same text to `system` or `tools` must change nothing.

When verifying the narrowed protection, put an explicit `cache_control` on a message row in the middle of the history and compare: rows `0..K` must be byte-identical and rows after it must still prune/trim/dedupe. Move the breakpoint to `system` or `tools` and confirm the messages still compress while those two sections stay untouched. Set a **top-level** `body.cache_control` and confirm the whole request comes back byte-identical (apart from, at most, current-message duplicate-image omission).

When verifying the cache-aligned watermark, run the same growing conversation turn by turn with `historyPrune` enabled and compare each request's pruned prefix (`0..k`, markers included) against the previous turn's: with `cacheAlign` at its default the settled batch must stay byte-identical as turns are appended; with `cacheAlign:false` the prefix may be re-cut. `replay`'s `prefix` column reports exactly this (`reused` / `INVALIDATED`).

When verifying snapshot folding and input pruning, give one request three full reads of the same path spaced across turns: the older two become `[stale snapshot: …]` naming the newest, and rereading a different slice of the same file folds nothing. For input pruning, put a large `Write` payload on a path that is later fully read, and a large failed `Bash` argument; with defaults the `Write` content and the failed call's payload become `[input pruned: …]` after `errorTurnDelay` turns, while the tool results themselves stay verbatim.

When verifying structured distillation, turn on `{"structuredTrim":true,"historyPrune":false,"toolDedupe":false}` and compare old test-log, listing and JSON results: each must keep its head, every failing block and its tail summary (or its top-level JSON keys and status evidence) while strictly shrinking on the wire, and the current turn plus the latest complete turn must stay unchanged.

When verifying history tool truncation, compare `historyTrim: false` and `historyTrim: {"maxToolLength":2000}` on the same request. Check that eligible old tool text is shorter and tool-call IDs still match. This turn's tool result should be the same as with `historyTrim` off; for the test, pick a result that will not trigger diff compression or this-turn truncation.

When verifying blank-line folding, place a run of newlines both inside and outside a code fence in a historical plain-text message, and compare the upstream request with `foldBlankLines` `false` and `true`. After enabling, only runs of three or more newlines outside the fence should shrink to two; text inside the fence and this turn's text should stay as-is.

When verifying history-image omission, give four user turns one distinct inline image each, with assistant replies between them. Compare the request sent upstream on turn 4. `0` keeps the history images. `1` keeps turn 4's image and replaces eligible images from turns 1–3 with placeholders. Under Responses, also switch to `"image-slim"` and check each replaced image has a corresponding `input_text` in its original position. After adding an explicit `cache_control` to an Anthropic request, `1` should also keep the history images.

Local unit tests (Node 20+):

```bash
cd magpie-squeeze
npm install --omit=dev
node --test test/*.cjs test/*.mjs
```

Re-test the image hook with the Bun runtime Magpie downloads (adjust the path to the local cache; the Windows executable has `.exe`):

```bash
"${XDG_CACHE_HOME:-$HOME/.cache}/magpie/bun/1.4.2/magpie-bun" test test/images.test.cjs
```

### 0.5.0

- **Cache-aligned batch pruning.** `historyPrune` now commits fixed-size watermark batches (`cacheAlign`, `batchBytes`) instead of re-cutting the prefix down to `targetBytes` each turn, so a settled pruned prefix stays byte-for-byte identical while turns are appended and the prompt cache built on it keeps hitting. Candidates are committed in row (age) order, not by the staleness score: the score changes as the conversation grows and a score-ordered batch could withdraw a marker already sent (see the follow-up fix below).
- **Narrowed protection.** A `cache_control` on a message row protects that row and its `0..K` prefix only, leaving later rows fully eligible; a `cache_control` on `system`/`tools` protects nothing beyond those sections. Signed blocks and encrypted fields pin only their own carrier. Only a top-level `body.cache_control` or cached content still passes the whole request through (with at most current-message duplicate-image omission). Anthropic thinking blocks and Responses reasoning items are now skipped cleanly rather than making a request unsupported.
- **`snapshotFold` (default on).** Stale same-target snapshots — a file read again, or the same read-only command run again — are replaced by `[stale snapshot: N chars of "path" superseded by message R text K]`. Conservative: only a newer successful result supersedes, reads need a covering range, shell commands must be identical and strictly read-only, and the superseding row is pinned (strongly whole, or weak-pinned to its head cut + recall token when it is a proven re-read).
- **`structuredTrim` (opt-in).** Tool-aware distillation of historical tool results: test/command logs keep head, failing blocks and tail; listings keep coverage and counts; large JSON stays valid and keeps status evidence.
- **`inputPrune` (default on).** Historical tool-call **arguments** — superseded `Write`/`Edit` payloads (`supersedeWrites`) and old failed calls (`purgeErrors`, after `errorTurnDelay` turns) — become `[input pruned: …]` while results stay verbatim and identity keys are preserved.
- **`metrics` / `metricsLog` and offline replay.** Exact-or-estimated per-request accounting with a bounded, zero-PII snapshot, plus `scripts/replay.mjs` for per-turn savings and prefix-cache stability.
- **Large-request performance.** Above `256 KiB` the metrics pass reports `estimated` instead of doing two full serialize+UTF-8 passes, and the prune preflight skips marker scanning for long strings that contain no marker character, keeping `onRequest` fast on 1 MB+ bodies.
- **The rolling tail watermark is measured in UTF-8 bytes, and its quantity is documented.** `tailCacheControl: "watermark"` used to compare a count of UTF-16 code units (every string leaf under the message array, `value.length`) against a threshold documented as bytes, so CJK, emoji and other non-ASCII text reached the watermark *later* than the number said. `tailWatermarkBytes` now counts the **UTF-8 bytes of the text in the message array** — before JSON quoting, excluding `system`/`tools`, object keys and the request envelope. The counting is incremental inside the preflight walk the budget already charges and saturates at the threshold, so it adds no pass and a request far over the watermark stops scanning its remaining strings. Defaults and range (`triggerBytes`, `1024`–`16 MiB`) are now in the option table.
- **P0 correctness fixes.** `jsonLen` was undefined and crashed input pruning on array-valued fields (e.g. MultiEdit `edits`), leaving a half-pruned request; plain-text errors (`Error: ENOENT…`, `fatal: not a git repository`) are no longer treated as successful results by snapshot folding / input pruning; `snapshotFold` no longer writes a dangling `text 0` marker.
- **Transactions and timeouts.** The middleware and the hook snapshot the request before the first mutation and restore it byte-identical on throw, timeout or cancellation. The middleware now has a real deadline (`min(selfTimeoutMs ?? 2500, gatewayTimeoutMs when finite)`), checked between stages and honouring `ctx.signal`. `gatewayTimeoutMs` has no default (the old "3000" in this table was wrong).
- **`historyTrim` default-on (trial).** Historical tool results over `maxToolLength` (2000) are truncated to head + marker. Five defects found by the trial are fixed: the preflight `keep` guard was dead code, the Gemini tool name was dropped in structured mode, legacy chat `role:"function"` results were never trimmed, Responses `custom_tool_call_output` was never trimmed, and the `foldBlankLines` marker guard had gaps. Default replay on the 8-turn fixture: 42.26% saved with pins honoured.
- **`historyPrune.pinMode`.** `"loose"` (default) pins only real squeeze lossy markers and locator-shaped fragments; `"strict"` restores the 0.4.3 rule that any unparseable fragment pins its whole field. Loose is what lets the default reach 82.18% on the 8-turn fixture (61.72% before arrival slimming); strict gives 62.68% (42.26% in the first historyTrim trial, before arrival slimming and the weak pin).
- **Reversible pruning (`recall`, default on).** Pruned originals are kept verbatim in a local append-only log (`$XDG_CACHE_HOME/magpie-squeeze/prune-log/<user>`, 32 MiB / 512 records / 7-day retention) and each stub carries a `[recall: <facet>#<hash>]` label; model-facing tools (`magpie-squeeze_recall_history` / `list_labels` / `search_history`) and the `magpie-squeeze-recall` CLI fetch them back. Set `{"recall":false}` to disable logging (pruning then becomes irreversible again).
- **LLM summarization (`summarize`, opt-in).** The only stage that caps absolute growth: the oldest history span is replaced by one summary checkpoint, double-gated (context ≥ 80% of `windowChars`, prose ≥ 50% of the window) and run only in the async Bun hook — the sync middleware cannot call a model. The summarizer is injectable (`ctx.summarize`, `summarize.module`, or an operator-supplied OpenAI-compatible `summarize.endpoint`); no model is reachable by default. A failed or empty summary leaves the request byte-identical.
- **Safe preset (`preset: "safe"`) and version 0.5.0.** `package.json` now declares `0.5.0` (the code was 0.5.0 content since the audit; 0.4.2 was a local patch candidate). `preset: "safe"` is a one-switch conservative configuration — `historyTrim` off, strict pinning, recall on, summarize/truncate/structured/arrival-slimming off — measured at 33.66% saved with prefix reuse 3 of 7 turns on the 8-turn fixture, versus 82.18% / 2 of 7 for the tuned defaults. Explicit options always win over preset values.
- **In-place slimming on arrival (`slimOnArrival`, default on).** A large re-read (recall label already in history) is head-cut on arrival to the exact bytes `historyTrim` would produce next turn, with the original recoverable from the recall log; a first sighting (the working set) stays whole until compaction. A sub-switch of the `toolDedupe` family: it runs only when `toolDedupe` is on and only after dedupe produced no replacement, so exact duplicates still collapse to `[identical to ...]` and `toolDedupe:false` still leaves the current turn verbatim. Tuned default on the 8-turn fixture: 61.72% → **67.70%** saved with arrival slimming alone, and **82.18%** with the fold-superseder weak pin (prefix reuse restored to 2 of 7 — a slimmed re-read that becomes a `snapshotFold` superseder is head-cut to its arrival placeholder instead of coming back whole). `{"slimOnArrival":false}` reproduces the old numbers exactly.
- **Prefix freeze: two-tier fold-superseder pin (`guard.foldSupersederRows`).** A `snapshotFold` superseder that is a proven re-read (same content seen in an earlier row of the same target, large enough to have been slimmed, slim on, `historyTrim` on in head mode with the same head length) gets the weak pin: `historyTrim` may head-cut it to the exact placeholder bytes it went out as, while `planPrune` must not marker it and no other stage may rewrite it. Everything unproven keeps the strong pin (whole), so no content is ever lost without a recall label. Tuned default on the 8-turn fixture: 82.18% saved, prefix reused 2 of 7 turns (was 67.70% / 1 of 7); `slimOnArrival:false` still reproduces 61.72% / 2 of 7, safe still 33.66% / 3 of 7. The remaining per-turn invalidation is structural: the previous turn's working set becomes history and gets its first `historyTrim` cut, which differs from the whole form it went out as. Full transaction batching (rewrites only inside rare compaction transactions) would trade the replay's per-turn saved % for fewer refills and is not implemented; see `test/prefix-freeze.test.mjs`.
- **Entity-label staleness scoring.** A tool result is stale when a newer result for the same entity supersedes it, not merely because it is old or large. Labels reuse the recall facet vocabulary (`document:` / `command:` / `errorcode:` / `tool:`); the score is `100·superseded − 50·sticky + min(10, floor(bytes/8192))`, with no age term (row order is the tiebreak). It plugs into `snapshotFold` (unrecognised tools with a path argument join the document group and can be folded, never supersede), `toolDedupe` (same-entity candidates first, 3-line probes against same-entity sources when no 6-line probe matches) and `historyPrune` ordering — in the LEGACY greedy pass only (`cacheAlign:false`); the cache-aligned batch path commits in row order so a settled marker is never withdrawn (see the cache-aligned section and `test/history-prune.test.cjs` §9). Fail-closed: unlabeled results keep the old heuristics, and a label alone never deletes content without a recall label. The 8-turn fixture numbers do not move (fold + pins already cover it there); see `test/entity-stale.test.mjs`.
- **Pre-send egress gate (`egressGate`, opt-in, default off).** Before the request goes out, the projected context is compared against `min(windowChars × 0.8, windowChars − outputBudget − 0.02 × windowChars)` (defaults: window 1,048,576 chars, line 765,460, retained tail 209,715); when it crosses, the `historyPrune` trigger/target are lowered toward the retained tail so compaction fires earlier than the fixed 200,000-byte trigger. The gate prunes nothing itself — every marker is the existing `historyPrune` marker with its recall token. **Usage-visibility finding: the plugin never sees provider usage** (no `onResponse` hook; `ctx` carries only `{options, protocol, signal, report}`), so the gate runs unanchored on the measured request size and is therefore off by default; a dormant anchor slot (`ctx.lastPromptTokens` / `egressGate.lastPromptTokens`) exists for a future host. Measured on the 8-turn fixture with a demo window of 120,000 chars and `historyTrim: false`: 47.94% → **54.01%** saved, gate firing from turn 2 (the old trigger first fires at turn 5), prefix reuse unchanged at 2 of 7 turns; with the default trim on it fires 7 times but adds nothing (trim already cut everything below the 4,096-byte prune minimum). Under `preset: "safe"` the gate is off explicitly; see `test/egress-gate.test.mjs`.
- **Pre-release fixes (summary system prompt, egress target, egress units).** (1) Summarization never deletes a system prompt: the span starts after any leading system rows and stops before any system row later in the history, and `applySummary` itself refuses a span containing one — for the chat protocol the system prompt is `messages[0]`, and the old `rows.splice(0, end, checkpoint)` deleted it outright, leaving only a user checkpoint; the checkpoint now lands right after the preserved system row(s), and a span of only system rows produces no summary. (2) The egress gate's `targetBytes` now implements the documented `min(configuredTarget, retainTool)` — the old code computed `min(trigger, retainTool)`, which always equals the retain, so the configured target was effectively dead; the docs were authoritative (the gate must never weaken the configured compaction), so the implementation changed, not the docs. (3) Egress units are unified in chars: the tool text is measured in chars (`collectResults.totalChars`) instead of UTF-8 bytes being passed in the chars slot, the retain converts back to bytes explicitly at the `planPrune` boundary (`retainToolBytes = retainToolChars × toolTextBytes / toolTextChars`), and the misnamed `estimateJsonBytes` (it counted UTF-16 length) is now `estimateJsonChars`. The CJK late-firing limit stands: the estimate is a lower bound for non-ASCII wire bytes. Fixture numbers do not move (ASCII; default 82.18%, safe 33.66%, gate demo 54.01%, summarize-stub demo 80.55%); see `test/summary.test.mjs` and `test/egress-gate.test.mjs`.
- **Follow-up fixes (summary developer rows, estimated metrics).** (1) Summarization now protects `developer` rows exactly like `system` rows — some providers use `developer` for system-like instructions, and the pre-release fix only protected `system`: the span starts after leading system/developer rows, stops before any later one, a span of only protected rows produces no summary, and `applySummary` itself refuses a span containing one, on every protocol where the role exists; protected rows are also excluded from the measured context, since they are fixed overhead. (2) Estimated metrics no longer report a stage-hit count as bytes: when a body is estimated, `savedBytes` and `savingsPct` are `null` (in the snapshot, the `metricsLog` line, and the abort/image-only paths), and aggregation skips nulls so estimated rows can never inflate or deflate totals; exact measurement is unchanged. Fixture numbers do not move; see `test/summary.test.mjs`, `test/metrics-replay.test.cjs` and `test/perf-large.test.cjs`.
- **Follow-up fix (cache-aligned batch order, stale-marker retraction).** The cache-aligned batch path ordered its candidates by the staleness score on every turn, but none of the score's inputs is monotone as the conversation grows — a later, larger result raises the size term, a newer same-entity result turns supersession on, and the focal turn advancing flips stickiness. A candidate that already went out with a marker could therefore be lifted ahead of a still-waiting one, reorder the batch, and have its marker withdrawn — the original text re-sent (on the shipped fixture at default options: turn 6 lost `tu-2`'s marker, re-sending 54,235 characters; the `preset:"safe"` run retracted a marker between turns 7 and 8). The batch path now commits candidates in row (age) order, which never moves a settled row, restoring the byte-identical-prefix guarantee; the staleness ordering is kept for the legacy greedy pass (`cacheAlign:false`), where nothing is settled between passes. Replay numbers are unchanged (default 82.18%, safe 33.66%). See `test/history-prune.test.cjs` §9.

### 0.4.2 (local patch candidate)

- **Protected requests keep safe image dedupe.** With `historyPrune` on by default, a request carrying an explicit `cache_control`, signed/redacted thinking, or an encrypted field no longer silently skips *all* rewriting. It now leaves the protected history, tool text, cache breakpoints and history images byte-for-byte untouched, and applies only exact duplicate-image omission inside the current writable message (skipped when that message itself carries a breakpoint, signature, encrypted field or an existing marker/locator). Unknown shapes, unsafe references and exhausted scan budgets still pass the whole request through unchanged. This restores the duplicate-image omission that is safe in these cases without opening the protected lossy paths.
- **Order-independent preflight.** The protected-field precheck no longer stops at the first protected field: it records protection and finishes the reference and budget checks, so a reference found before or after a protected field yields the same outcome regardless of JSON key order. An unverifiable reference or an exhausted budget still passes the whole request through unchanged. A top-level automatic cache breakpoint (which may cover the current row) keeps the whole request as sent; a system-local or history-only breakpoint still allows the current-message image-only pass.
- Documentation: the summary now leads with "tool output is rewritten by default" and the next-turn prompt-prefix cache cost; `historyPrune` is described as lossy (the model no longer sees old successful results); the image-only safe path and its fail-closed boundaries are spelled out. Switches and defaults are unchanged.

### 0.4.0

- New plugin icon (`icon.png` / `magpie.icon`) and install-list display name `Squeeze`.
- `toolDedupe` and `historyPrune` turned on by default (see above); lossy truncation and automatic cache breakpoints stay off by default.
- New client-side local command `magpie-squeeze-output`.

- `historyPrune` **on by default** (`true`; set `false` to disable): once tool-result text reaches `triggerBytes`, starting from the earliest complete historical turn it replaces provably successful old tool results, in place, with one ASCII omission marker until the total drops to `targetBytes`. **This is lossy**: the replaced text is gone from later requests, so the model no longer sees those old results' original content and it cannot be rebuilt from the marker. Keeps the current call chain, the most recent complete turn, unpaired/error/unknown-status results, signatures, explicit cache breakpoints, and originals pinned by diff/image references; if a reference cannot be verified, the whole request passes through. Protocol-level `completed` is not taken as command success. A *known* protection (explicit `cache_control`, signed/redacted thinking, encrypted field) still allows the current-message-only duplicate-image omission described above, never history rewriting.
- `toolDedupe` **on by default** (`true`, `toolDedupeMode` default `"content-chunks"`; set `false` for byte-for-byte passthrough).
- Pruning runs after `historyTrim` and before the diff index and image locations; after rewriting history it skips the `cacheControl:"auto"` automatic breakpoint. Independent replay and character-for-character rebuild are in `bench-prune/`.
- New client-side local command `magpie-squeeze-output` (package `bin`, see "Client-side long-output recall"): runs only when explicitly invoked, runs `node --test` once and saves the raw output to a private local directory, and prints to the console a summary keeping failure evidence and statistics plus a recall command by record ID / line number; the gateway does not call it, and the original is not sent upstream.

### 0.3.0

- Default behavior changed to: re-encode uploaded images, omit duplicate images; this turn's tool text is kept verbatim, and exact dedupe, line diff and truncation all require explicit opt-in (`toolDedupe` / `truncateToolText`), with `cacheControl` defaulting to `off`.
- All model-visible markers became neutral English, still recognizing 0.3.0's Chinese markers and the image-slim format.
- With text rewriting on, this turn's tool text supports multi-hunk diff and references by contiguous history line numbers; smart truncation can be turned on as needed to keep diagnostic lines from the middle of long logs.
- First-upload PNG screenshots prefer their original size and pixels; transparent PNGs keep their alpha channel, and WebP passes through.
- Duplicate attachments accept equivalent base64 spellings and explicitly reference the kept image content block. History messages stay byte-for-byte unchanged.

### 0.2.1

0.2.0's exact-duplicate placeholder was `[与消息 1 的文本 1完全重复…]`, missing a space between the number and "完全重复"; 0.2.1 adds the space, becoming `[与消息 1 的文本 1 完全重复…]`. Only the placeholder text is affected; the dedupe decision is unchanged.

### 0.2.0 local samples

Compare two versions on the same request, counting serialized bytes as UTF-8. The text sample changes the port number in the middle of a file to `PORT=9999`. The image sample submits the same 1,575,156-byte JPEG as both history and this turn's original, then runs the Bun hook and the middleware in turn.

| Item | 0.1.0 | 0.2.0 |
|---|---:|---:|
| Tool-result field with one line changed in the middle | 5,927 B | 169 B |
| Whole request containing that tool result | 12,369 B | 6,433 B |
| A separate new tool-result field | 5,740 B | 5,740 B |
| This turn's re-sent JPEG content block (JSON + base64) | 949,695 B | 51 B |

The history arrays of the two image requests share the same SHA-256. Of 200 seeded file edits, 178 produced head-tail diff text, and all 178 can be rebuilt verbatim from the referenced history. The cloud model's input tokens and prefix-cache benefit are counted separately via the provider's usage.

An isolated Magpie 0.1.5265 gateway forwarded the same 281-line test request to a local HTTP upstream. When line 141 changed, the whole request the upstream received dropped from 44,661 B to 22,969 B, and the final tool result from 21,368 B to 233 B. The 22,409 B of history JSON hashed identically in both requests, tool-call IDs stayed paired, and changed lines were kept verbatim.

0.1.0 old-version measurements (magpie 0.1.5265, Bun 1.4.4, catpaw/deepseek-v4.1-flash):

| Request | Upstream bytes | input_tokens | Note |
|---|---|---|---|
| A last tool_result duplicates history | 2,840 | 233 | Omits only the prefix still visible in history, keeps the rest |
| B one extra char at the tail | 2,841 | 233 | Duplicate prefix removed, new tail kept |
| C control, completely different content | 4,754 | 611 | No dedupe |

A single 2,120-character tool output repeated saves about 1.9KB / 378 input tokens. The Bun hook compressed the 1,575,156-byte test image to 712,210 bytes, byte-for-byte identical across two outputs.

## 0.4.0 default-on and performance boundaries

From 0.4.0, the gateway main package enables **ContextPilot content-defined chunk dedupe (`toolDedupe` + `toolDedupeMode:"content-chunks"`)** and **history tool-result pruning (`historyPrune`)** **by default**; 0.5.0 adds `snapshotFold` and `inputPrune` to that default-on set. All can be disabled with an explicit `false` for a byte-for-byte passthrough (see "Independent rollback of each"). The numbers below are the 0.4.0 measurement of the `toolDedupe` default and were not re-measured for 0.5.0.

- **ContextPilot content-defined chunking (`toolDedupe` default `true`, `toolDedupeMode` default `"content-chunks"`)**: locates head/tail changes and whole-block shifts in duplicate historical text by full-line content, then still verifies source lines, positions and actual online references character by character, with a per-request work budget that falls back to the verified old result when exhausted.
  Behavior branches (keep them distinct):
  - `toolDedupe` absent, or `toolDedupe:true` with `toolDedupeMode` absent: **ContextPilot chunking is on by default**;
  - `toolDedupe:true` with `toolDedupeMode:"legacy"`: the **old exact dedupe + greedy line diff** (same meaning as 0.3.1, no chunking);
  - `toolDedupe:false`: **tool text kept verbatim**, no dedupe, no chunking (rollback).
  **Measured cost (accepted by the user as a known cost of the default behavior)**: on the locked R7h3 combination (middleware `bacad371…`, chunks `844de9fd…`), same-base F-off→F-on (B→C) per suite over three runs:
  - `par4-paired`(n=40): **3/3 over the line**, about 2.8–3.1× (B≈1.1ms→C≈3.0ms, **Call +1.75–3.09ms / Call+Unmarshal +1.85–3.30ms**);
  - `par4-250k`(n=40): **2/3 over the line** (about 1.4×);
  - `extra`(n=160): **run 2 CU only 0.042ms over the `B+1ms` line** (2/3 pass, run 2 slightly over);
  - `locked`(n=800), `zero-hit`: **3/3 pass**.
  **Against the official v0.3.1 dedupe baseline (R→C): passes for all suites, all groups, three runs** (C far below the v0.3.1 baseline).
  The same-base gate at its original threshold still records **NOT-PASS (same-base)** — this is an **accepted, bounded performance delta that grows with the new default**, recorded honestly and **not relabeled as pass**. **No supplier cache-hit or billing benefit is claimed.**

**English (brief):** From 0.4.0 the gateway main package enables ContextPilot content-defined chunking (`toolDedupe` default `true`, `toolDedupeMode` default `"content-chunks"`) and history pruning (`historyPrune` default `true`) BY DEFAULT; both can be disabled with explicit `false` to restore a byte-for-byte passthrough. Behavior branches (keep distinct): (a) `toolDedupe` absent or `true` with `toolDedupeMode` absent → **ContextPilot chunking by default**; (b) `toolDedupe:true` + `toolDedupeMode:"legacy"` → the **legacy exact-dedupe + greedy line delta** (same as 0.3.1); (c) `toolDedupe:false` → **tool text kept verbatim (rollback)**. Measured cost the user accepted AS A KNOWN COST OF THE NEW DEFAULT, same-base F-off→F-on (B→C) per suite over three runs: `par4-paired` (n=40) **3/3 over** ≈2.8–3.1× (**Call +1.75–3.09ms, Call+Unmarshal +1.85–3.30ms**); `par4-250k` (n=40) **2/3 over** (~1.4×); `extra` (n=160) **run2 CU over the `B+1ms` line by only 0.042ms** (2/3 pass); `locked` (n=800) and `zero-hit` **3/3 pass**. The official v0.3.1-dedupe baseline comparison (R→C) passes for all suites over all three runs. The unchanged same-base threshold therefore records **NOT-PASS (same-base)** — an accepted, bounded delta that now applies by default, not relabeled as pass. No supplier cache-hit or billing benefit is claimed.

> **Headroom cross-turn prefix replay** is NOT part of the gateway main package and is NOT a gateway option. It is enabled only via a **separate client-side local MCP adapter** (`magpie-squeeze-client-adapter`, candidate.4) that the user configures explicitly (default off, manual registration, private store). The main package ships no such switch or other gateway option. See that adapter package's README.

## Migrating from the standalone middleware

The gateway config above covers the common migration paths of two older plugins, with a more conservative overall rewrite. Compare the upstream payload with the same request and confirm the kept scope and size changes. Cache hits and token changes on the model side follow the provider's usage.

- `historyTrim` covers `@magpie-community/middleware-history-trim`'s history tool-text truncation and limited blank-line folding. It keeps messages and content blocks and does not port trailing-whitespace cleanup, blank-block merging, system-prompt dedupe, or adjacent-duplicate-message deletion. When used together, Squeeze still recognizes the old plugin's default `\n...[truncated]` suffix and keeps this turn's new tail when deduping against the history prefix.
- `historyImagePlaceholder: "image-slim"` covers the single-slot replacement use of Responses history images, and `historyImageKeepTurns: 1` provides a similar keep scope. Squeeze replaces eligible old inline images only and keeps the originals that references point at. The old image-slim's text splitting and per-agent or per-model filtering remain that plugin's own.
- `@magpie-community/middleware-think-tags`'s response adaptation and `@magpie-community/middleware-param-override`'s request parameter overriding continue to be handled by their own plugins.

## Removal

```bash
magpie plugin rm magpie-squeeze
```

Or by path: `magpie plugin rm "C:/Users/20438/Desktop/picture slime/magpie-squeeze"`.

## Known limits

- Image transfer can be measured directly in bytes. Visual tokens are computed from a specific model's image size, tiling and detail settings; JPEG file size cannot be converted to tokens directly.
- **The middleware has no I/O**: moejs has no fetch / timers / Node APIs, so image decoding can only happen in the Bun hook.
- **A scan-budget exhaustion stops the history-image pass where it is**: images replaced before the budget ran out stay replaced (oldest-first, so a replaced image never reverts on a later turn); only a node-budget failure — a history too large to certify — commits no image rewrite at all and drops the current row's duplicate-image plan. Neither is a transaction failure: text stages (prune markers, dedupe, folds) still commit.
- **Don't change parameters or upgrade sharp mid-session**: a change in encoding parameters or encoder version can change the generated image. Switching at the start of a new session is recommended.
- **Text is compressed by default**: `toolDedupe` (content-chunks), `historyPrune`, `snapshotFold` and `inputPrune` are on by default, so conversational tool text — and now some tool-call arguments — is deduplicated/folded/pruned by default; use `{"toolDedupe":false,"historyPrune":false}` for no rewriting (that also switches off `snapshotFold` and `inputPrune`). Rewriting this turn's tool text can affect the next turn's provider prefix cache; verify the benefit yourself via usage. `truncateToolText` and `structuredTrim` stay off by default.
- **The new passes are lossy and cannot be rebuilt**: a stale folded snapshot, a pruned old result and a pruned tool-call argument are gone from later requests. Markers disclose *what* was removed and, for snapshots and superseded writes, which newer message carries the current evidence — but not the original bytes. Replay quantifies the default gap (`node scripts/replay.mjs`).
- **`minBytes` is shared by three consumers**: the image re-encode floor (`65536`), the `snapshotFold` floor (`512`) and the `structuredTrim` floor (`4096`) read the same key. Submitting a standalone `minBytes` moves all of them; a very large value can silently switch snapshot folding and structured distillation off.
- **The image disk cache is not in Magpie's data directory**: it is at `$XDG_CACHE_HOME/magpie-squeeze/img-v3` (`~/.cache/magpie-squeeze/img-v3` when unset), kept after uninstall and deleted manually when needed; it holds encoded images and "no re-encode benefit" verdict records.
- **L2 history summarization is not implemented**: that needs rewriting whole history and explicitly accepting a one-time cache reset; it belongs to a later-stage switch and is not done by default.
- Images are deduplicated only when an exact original exists in the current request. If the client keeps a differently encoded image, deleted the original, or exceeds the history scan budget, this turn's image is kept.
