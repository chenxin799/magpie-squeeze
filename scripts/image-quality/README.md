# Image quality experiment framework (development-only)

Offline, isolated, development-only tooling for measuring image encoding recipes against
realistic sample manifests before any future production decision. It **never changes
production image defaults, `squeeze.images.js`, `squeeze.hooks.js`, or published package
contents**. It is not listed in `package.json` `files` and is not published to npm.

## Safety boundary

- **Offline by default**: no network APIs are imported or called. `sharp` receives local
  file buffers only, never URLs.
- **Isolated cache**: the runner points `XDG_CACHE_HOME` at a fresh temporary directory
  before importing `sharp` and removes it afterward. It never imports `squeeze.hooks.js`
  and never reads or writes the real `magpie-squeeze/img-v4` cache.
- **No auto-loaded adapters**: quality adapters are loaded only when explicitly passed
  with `--quality-adapter <local.mjs>` (local `.mjs` files only; URLs/data URIs and Windows
  UNC/device paths such as `\\server\share` or `\\?\C:\...` are rejected).
- **No image payloads in reports**: `report.json` and `summary.md` contain metadata,
  sizes, hashes and pixel-diff metrics only — never base64 image data or real images.
- **Report metadata may be sensitive**: reports also copy manifest metadata (experiment
  name/description/notes, sample ids, relative file paths, tags, sizes, sha256 hashes,
  dimensions). A real user corpus manifest can therefore contain sensitive metadata;
  `image-quality-out/` is git-ignored, and reports should be reviewed before sharing.
- **Never approves a default change**: even a PASS is a development experiment result;
  `defaultChangeApplied` and `productionDefaultsModified` are always `false`.

## Quick start

```bash
# Baseline-only smoke fixture (all four production baseline recipes; exits 0 PASS)
node scripts/image-quality/run.mjs --manifest scripts/image-quality/fixtures/smoke.manifest.json --out ./image-quality-out/smoke

# Full synthetic fixture with exploratory candidates. Without an OCR/vision adapter the
# lossy candidates are INCONCLUSIVE, so this exits 3 and still writes both report files.
node scripts/image-quality/run.mjs --manifest scripts/image-quality/fixtures/manifest.json --out ./image-quality-out/full

# Machine-readable report on stdout + reports written to --out
node scripts/image-quality/run.mjs --manifest scripts/image-quality/fixtures/manifest.json --out ./image-quality-out/full --json

# Regenerate deterministic synthetic samples and manifests (uses sharp; no network)
node scripts/image-quality/make-fixtures.mjs --seed 20261227 --out-dir scripts/image-quality/fixtures
```

`npm run image-quality` runs `node scripts/image-quality/run.mjs` with defaults: the full
synthetic manifest, two repetitions, and output in `./image-quality-out`.

## CLI options

| Option | Description |
|---|---|
| `--manifest <path>` | Manifest JSON. Default: `scripts/image-quality/fixtures/manifest.json`. |
| `--out <dir>` | Output directory; writes `report.json` and `summary.md`. Default: `./image-quality-out`. |
| `--json` / `--markdown` | Print report JSON or Markdown to stdout (mutually exclusive; default Markdown). Files are always written to `--out`. |
| `--repeat <n>` | Encode repetitions per sample/candidate, integer 1–20, default 2. Stability is checked when `n >= 2`; `n = 1` reports `stable: null`. |
| `--seed <n>` | Experiment seed integer 0–4294967295. Default: `manifest.seed` or 0; recorded in the report and passed to an adapter. Fixture synthesis uses its own seed. |
| `--quality-adapter <file>` | Explicit opt-in local `.mjs` quality adapter (alias `--adapter`). Never auto-loaded. |
| `--offline` | Explicit confirmation of always-on offline mode. |
| `--help`, `-h` | Usage. |

### Exit codes

| Code | Meaning |
|---:|---|
| 0 | **PASS** — baseline technical checks passed (no exploratory candidates), or every exploratory candidate passed technical, per-split/overall wire-savings and quality checks. |
| 1 | **FAIL** — a baseline technical check failed, a candidate failed technical/format/alpha/lossless/repeat checks, a candidate's wire savings missed the threshold on tune, holdout, or overall, or a quality adapter returned FAIL. |
| 2 | **CONFIG ERROR** — bad CLI usage, invalid manifest, path escape/UNC path, file bytes/sha256/metadata mismatch, PNG input production would pass through (protected static chunk or non-8-bit depth), missing sharp, adapter load/config error (including non-`.mjs` or UNC/URL adapter paths), or output write failure. No report is written. |
| 3 | **INCONCLUSIVE** — no hard failure, but at least one lossy exploratory candidate lacks OCR/vision quality evidence: no adapter is configured (or the adapter returned INCONCLUSIVE), including when the 5% gate kept every original. |

Precedence: CONFIG ERROR (2) > FAIL (1) > INCONCLUSIVE (3) > PASS (0). Baseline-only runs
can PASS while still reporting baseline lossy quality as INCONCLUSIVE; baseline rows are
references, not default-change approvals.

## Manifest

See [`manifest.schema.json`](./manifest.schema.json) and the checked-in
[`fixtures/manifest.json`](./fixtures/manifest.json). The runner validates manually and
strictly; the schema documents the accepted shape.

```json
{
  "schema": "magpie-squeeze-image-quality-manifest/1",
  "name": "my-real-corpus",
  "seed": 20261227,
  "thresholds": { "gateSavingsPct": 5, "minWireSavingsPct": 2 },
  "tune": ["photo-1"],
  "holdout": ["photo-2"],
  "candidates": ["jpeg-q78", "webp-q80-optin", "png-palette-optin"],
  "samples": [
    {
      "id": "photo-1",
      "file": "samples/photo-1.jpg",
      "mime": "image/jpeg",
      "bytes": 37851,
      "sha256": "…64 hex chars…",
      "format": "jpeg",
      "width": 320,
      "height": 240,
      "hasAlpha": false,
      "split": "tune",
      "tags": ["photo"]
    }
  ]
}
```

Validation rules:

- **Relative paths only, no escape**: `file` rejects absolute/drive/NUL/UNC/device paths,
  must resolve inside the manifest directory, and `realpath` must also stay inside (symlink
  escapes are rejected). The target must be a regular file. CLI `--manifest`/`--out` paths
  and `--quality-adapter` paths also reject UNC/device paths and URLs.
- **Content verification**: `bytes` must equal the file size and `sha256` must equal the
  actual SHA-256. `format` must equal the format detected by `sharp`; `mime`, when present,
  must match the format; `width`, `height`, `hasAlpha`, when present, must match actual
  metadata. Animated/multi-page files and formats other than JPEG/PNG/WebP are rejected.
- **PNG production guard parity**: the production PNG `buildDescriptor` first requires a
  static PNG (no `acTL`/`gAMA`/`cHRM`/`sBIT`/`bKGD`/`cICP`/`mDCV`/`cLLI` chunk before
  `IDAT`, and an `IDAT` within the first 512 chunks) and 8-bit `uchar` depth; otherwise the
  image is passed through unchanged. The runner mirrors those checks and rejects such PNG
  samples with CONFIG ERROR instead of modeling an encodable baseline.
- **Manifest fields**: `name` must be a non-blank string up to 200 chars; sample `tags` is
  an array of at most 32 strings (each up to 60 chars); top-level `tune`/`holdout` id lists
  use unique strings matching the sample id pattern.
- **Stable manifest hash**: `hashes.manifest` is SHA-256 over canonical JSON (keys sorted
  recursively, whitespace/formatting independent) prefixed with `sha256:`. Reordering keys
  or reformatting the file does not change it.
- **tune / holdout**: every sample must declare a split, either via `split: "tune" | "holdout"`,
  boolean `tune`/`holdout` flags (exactly one true), or top-level `tune`/`holdout` id
  arrays; when multiple forms are present they must agree. A sample cannot be in both
  splits. Both splits are reported and each split with applicable samples must independently
  meet `minWireSavingsPct` for an exploratory candidate to pass.
- **Baseline coverage**: the four production baseline candidates are always included and
  cannot be removed by a manifest. Every sample must match exactly one production baseline
  selector (`jpeg` → `jpeg-q82`; `webp` → `webp-pass`; screenshot-eligible PNG →
  `png-screenshot-filter-none`; other PNG → `pngKeep-default`), otherwise config error.
- **Candidates**: omit/empty for baseline-only. Entries are either preset names or objects
  `{ id, recipe, params?, when?, optIn?, label?, notes? }`. Duplicate ids and unknown fields,
  recipes, parameters, or selector fields are rejected. Recipes `webp` and `png-palette` are
  non-production and **must explicitly declare `optIn: true`**.

## Production baseline candidates and recipes

The recipes mirror the current production behavior in `squeeze.hooks.js` (recorded recipes
hash in every report). The runner does **not** call production code so it cannot mutate it.

| Baseline id | Recipe | Behavior modeled |
|---|---|---|
| `jpeg-q82` | `jpeg` | JPEG inputs: `rotate()` → resize fit-inside `maxEdge: 1568` without enlargement → `jpeg({ quality: 82, mozjpeg: true })`. |
| `webp-pass` | `webp-pass` | WebP inputs: pass through bytes untouched (no decode/re-encode). |
| `png-screenshot-filter-none` | `png-screenshot` | Screenshot-eligible PNG (`!hasAlpha`, 8-bit `uchar`, bytes/pixels ≤ 0.5, pixels ≤ 16,000,000): full-size `png({ compressionLevel: 9 }).keepMetadata()`, i.e. filter-none, no resize/rotate. |
| `pngKeep-default` | `png-keep` | Other PNGs: `rotate()` → resize fit-inside `maxEdge: 1568` → `png({ compressionLevel: 9 })`, with `adaptiveFiltering: true` only for opaque PNGs ≤ 2,000,000 pixels and density > 0.5 bytes/pixel (offline assumes enough remaining request time), otherwise filter-none. Keeps alpha. |

Exploratory presets:

| Preset | Recipe | Opt-in | Notes |
|---|---|---:|---|
| `jpeg-q78` | `jpeg` | no | Same production pipeline at quality 78. Lossy. |
| `webp-q80-optin` | `webp` | **yes** | PNG inputs only by default; rotate/resize then `webp({ quality: 80, effort: 4, alphaQuality: 100 })`; preserves alpha. Lossy. |
| `png-palette-optin` | `png-palette` | **yes** | PNG inputs; rotate/resize then palette PNG (`colours: 256, quality: 90, effort: 7, dither: 1, compressionLevel: 9`). Lossy quantisation; alpha channel kept when present. |

Custom candidates can override validated params (for example `{ "id": "jpeg-q75", "recipe": "jpeg", "params": { "quality": 75 } }`)
or selectors (`when: { format: ["png"], hasAlpha: true }`).

## Evaluation semantics

For every sample and applicable candidate:

- **Production 5% gate**: an encode is accepted only when `encodedBytes < originalBytes × (1 − gateSavingsPct/100)`
  (default 5%, matching `out.length >= inputBytes * 0.95` keeping the original). If rejected,
  the **effective** output is the original image. Pass-through has no gate.
- **Bytes**: `bytes.original`, `bytes.encoded` (null for pass-through/encode failure),
  `bytes.effective`, and `bytes.wire.{original,encoded,effective}`. Wire bytes estimate one
  protocol image as `"data:" + mime + ";base64,"` prefix length plus `4 × ceil(bytes/3)`
  base64 characters. Savings vs baseline are computed on effective wire bytes.
- **Repeats**: each candidate/sample is encoded `--repeat` times from scratch with no cache;
  SHA-256 digests of each run are recorded and `repeats.stable` is `false` (technical FAIL)
  if they differ. `repeat = 1` leaves stability unchecked (`null`).
- **Basic pixel/format metrics**: effective output format, width/height, channels, depth,
  color space and `hasAlpha`; decoded RGBA comparison against the original (resized to the
  output dimensions when a recipe resized it): `exact`, RGB `mae`, `psnrDb` (null when
  exact), `maxAbsDiff`, and alpha `preserved/lost/mae/maxAbsDiff`.
- **Hard technical checks**: encode success, repeat stability, expected output format/mime,
  alpha channel not dropped when the original had alpha, no resize for non-resizing recipes
  (`png-screenshot`), `maxEdge` respected, and for lossless recipes effective pixels must be
  exact. Any failure marks the sample/candidate FAIL.
- **Quality / INCONCLUSIVE**: lossless candidates are verified by exact pixel comparison.
  Lossy candidates whose effective output is encoded need an OCR/vision quality adapter.
  Without one, the default offline result is **INCONCLUSIVE** (never a PASS for changing
  defaults). If the 5% gate kept the original, baseline rows report quality PASS (no pixels
  changed); an exploratory lossy candidate still requires an adapter and stays
  **INCONCLUSIVE** without one, even when `minWireSavingsPct` is 0 and every sample kept its
  original.
- **Candidate verdict**: baseline = `BASELINE` unless a technical check fails (`FAIL`).
  Exploratory = `FAIL` on any sample failure or if wire savings vs baseline are below
  `minWireSavingsPct` on any present split or overall; otherwise `INCONCLUSIVE` if any
  encoded lossy sample lacks quality evidence or if a lossy candidate runs without an
  adapter; otherwise `PASS` (experimental only). A candidate with zero applicable samples
  is FAIL. `summary.baseline.technicalFailures` counts only baseline-role entries.

### Optional quality adapter (explicit opt-in)

Pass a local `.mjs` file; it is never loaded automatically. Non-`.mjs` files, URLs/data URIs
and Windows UNC/device paths are rejected with CONFIG ERROR. Export `assess(context)` or a
default function returning `{ verdict: "PASS" | "FAIL" | "INCONCLUSIVE", score?, notes? }`
(or a verdict string). Context includes `seed` (the effective `--seed`/manifest/default seed),
sample/candidate descriptors, original/effective buffers for in-process inspection,
effective metadata, and pixel metrics. The runner keeps only the verdict, small sanitized
score/notes text and adapter basename in the report.
```js
export function assess({ candidate, pixelMetrics }) {
  if (!candidate.lossy) return { verdict: "PASS" };
  return { verdict: "PASS", score: 0.98, notes: "local OCR/vision comparison passed" };
}
```

## Report contents

`report.json` (schema `magpie-squeeze-image-quality-report/1`) records:

- `env`: Node version, sharp version, libvips version, platform/arch.
- `hashes`: stable `manifest` hash, `recipes` hash (effective baseline + exploratory
  definitions, params and selectors), and `thresholds` hash. `thresholds.version` and values
  are also recorded.
- `config`: manifest file, repeat count, seed/source, offline flag, isolated-cache note,
  adapter configured/name; `tool` states development-only/offline/not modifying defaults.
- `manifest`, `candidates`, `samples` (per-sample source metadata, chosen production
  baseline, and every candidate with skipped entries marked), and `summary` (overall verdict,
  exit code/reason, counts, per-candidate by-split totals, savings threshold status,
  reasons/notes, baseline technical status and quality-evidence counts).

`summary.md` is a human-readable Markdown version of the same data: overall verdict,
environment/hashes/thresholds, candidate summary table, per-sample tables, and notes.

Both report files include manifest metadata (name/description/notes, sample ids, relative
paths, tags, sizes, hashes, dimensions) in addition to metrics; real corpus metadata may be
sensitive. The default `./image-quality-out` output directory is git-ignored; review reports
before sharing or committing them elsewhere.

## Synthetic fixture and real corpus

- `fixtures/samples/` contains only small deterministic synthetic patterns (JPEG, screenshot
  PNG, photo-like opaque PNG, alpha icon PNG, source WebP), both tune and holdout samples.
  `fixtures/manifest.json` adds the three exploratory presets; `fixtures/smoke.manifest.json`
  is baseline-only for a fast PASS smoke check. The generated fixture is a smoke/regression
  corpus, **not** evidence about real traffic.
- For a meaningful decision, provide a large real corpus manifest later: relative sample
  paths under the manifest directory, actual `bytes`/`sha256`/`format` metadata (and
  `width`/`height`/`hasAlpha` recommendations), with tune and holdout splits. Keep tune and
  holdout disjoint; do not tune on holdout.
- Regenerate fixtures with `make-fixtures.mjs` after changing patterns/seed; encoder bytes
  can vary across sharp/libvips versions, so regenerate the manifest hashes together.

## Known limitations

- No OCR/vision adapter is bundled; lossy candidates are INCONCLUSIVE offline by design.
  Pixel MAE/PSNR is reported as a basic signal but never substitutes for OCR/vision quality.
- The framework models encoder recipes and the 5% gate only. It does not model request-level
  behavior (`minBytes`, duplicate omission, history rewriting, deadlines/cache reuse, protocol
  framing), so use corpus samples representative of images that actually enter encoding.
- Only JPEG, PNG and WebP are supported; GIF and animated/multi-page images are rejected.
  Wire bytes are a data-URL-style estimate, not a full request body measurement.
- Resized outputs are compared against the original resized to the output dimensions; that
  comparison is approximate for nontrivial resampling/EXIF cases.
- Fixture image bytes depend on the installed sharp/libvips encoder build; manifest hashes
  validate the checked-in bytes exactly.
- A user-supplied adapter is trusted local code and may do anything; review it before use.
