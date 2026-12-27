#!/usr/bin/env node
// Development-only image quality experiment runner.
// Reads a manifest, evaluates production baseline recipes and opt-in exploratory
// candidates against local image files, and writes report.json + summary.md.
// It never imports squeeze.hooks.js or squeeze.images.js, never reads the real
// user image cache (XDG_CACHE_HOME points at a temporary directory), never uses
// the network, and never changes production defaults or assets.
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ConfigError,
  EXIT_CODES,
  RECIPES,
  REPORT_SCHEMA,
  TOOL_VERSION,
  createPixelContext,
  encodeRecipe,
  formatBytes,
  loadManifest,
  metadataSummary,
  publicSampleSource,
  readImageMetadata,
  resolveLocalAdapterPath,
  resolveLocalPath,
  roundNumber,
  sanitizeText,
  selectorMatches,
  sha256Hex,
  wireBytes,
} from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.join(HERE, "fixtures", "manifest.json");
const DEFAULT_OUT = path.resolve(process.cwd(), "image-quality-out");

function usage() {
  return [
    "magpie-squeeze image quality experiment runner (development-only, offline by default)",
    "",
    "Usage: node scripts/image-quality/run.mjs [options]",
    "",
    "Options:",
    "  --manifest <path>         Manifest JSON path (default: scripts/image-quality/fixtures/manifest.json)",
    "  --out <dir>               Output directory for report.json and summary.md (default: ./image-quality-out)",
    "  --json                    Print report.json to stdout",
    "  --markdown                Print summary.md to stdout (default when neither --json nor --markdown is given)",
    "  --repeat <n>              Encode repetitions per sample/candidate, 1..20 (default: 2; stability checked when n >= 2)",
    "  --seed <n>                Experiment seed integer 0..4294967295 (default: manifest.seed or 0)",
    "  --quality-adapter <file>  Explicit opt-in local .mjs quality adapter (never auto-loaded; default: none)",
    "  --offline                 Explicitly confirm offline mode (always on; no network code path)",
    "  --help, -h                Show this help",
    "",
    "Exit codes: 0 PASS, 1 FAIL, 2 configuration/usage/manifest error, 3 INCONCLUSIVE.",
  ].join("\n");
}

function parseIntegerFlag(name, raw, min, max) {
  if (raw === undefined || raw === null || raw === "") throw new ConfigError(name + " requires a value");
  if (!/^[0-9]+$/.test(String(raw))) throw new ConfigError(name + " must be an integer in [" + min + ", " + max + "]");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(name + " must be an integer in [" + min + ", " + max + "]");
  }
  return n;
}

function parseArgs(argv) {
  const args = {
    manifest: DEFAULT_MANIFEST,
    out: DEFAULT_OUT,
    json: false,
    markdown: false,
    repeat: 2,
    seed: null,
    adapter: null,
    offline: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--manifest") {
      const v = argv[++i];
      if (!v) throw new ConfigError("--manifest requires a path");
      args.manifest = resolveLocalPath(v, "--manifest");
    } else if (a === "--out") {
      const v = argv[++i];
      if (!v) throw new ConfigError("--out requires a directory path");
      args.out = resolveLocalPath(v, "--out");
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--markdown") {
      args.markdown = true;
    } else if (a === "--repeat") {
      args.repeat = parseIntegerFlag("--repeat", argv[++i], 1, 20);
    } else if (a === "--seed") {
      args.seed = parseIntegerFlag("--seed", argv[++i], 0, 0xffffffff);
    } else if (a === "--quality-adapter" || a === "--adapter") {
      const v = argv[++i];
      if (!v) throw new ConfigError(a + " requires a local file path");
      args.adapter = v;
    } else if (a === "--offline") {
      args.offline = true;
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      throw new ConfigError("unknown argument: " + a);
    }
  }
  if (args.json && args.markdown) throw new ConfigError("--json and --markdown are mutually exclusive");
  return args;
}

function displayPath(absPath) {
  const rel = path.relative(process.cwd(), absPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  return path.basename(absPath);
}

async function loadAdapter(adapterPath) {
  const abs = resolveLocalAdapterPath(adapterPath);
  let statMod;
  try {
    statMod = await stat(abs);
  } catch {
    throw new ConfigError("quality adapter file not found: " + adapterPath);
  }
  if (!statMod.isFile()) throw new ConfigError("quality adapter path is not a file: " + adapterPath);
  let mod;
  try {
    mod = await import(pathToFileURL(abs).href);
  } catch (e) {
    throw new ConfigError("cannot load quality adapter: " + sanitizeText(e?.message ?? e, 200));
  }
  let assess = null;
  if (typeof mod.assess === "function") assess = mod.assess;
  else if (typeof mod.default === "function") assess = mod.default;
  else if (mod.default && typeof mod.default.assess === "function") assess = mod.default.assess;
  if (!assess) throw new ConfigError("quality adapter must export assess() or a default function");
  return { name: path.basename(abs), assess };
}

function sourceMetadataSummary(source) {
  return {
    format: source.format,
    width: source.width,
    height: source.height,
    hasAlpha: Boolean(source.hasAlpha),
    channels: source.channels,
    depth: source.depth,
    space: source.space,
    mime: source.mime,
  };
}

function originalPixels(source) {
  return {
    comparable: true,
    resizedForComparison: false,
    exact: true,
    mae: 0,
    psnrDb: null,
    maxAbsDiff: 0,
    alpha: {
      presentOriginal: Boolean(source.hasAlpha),
      presentOutput: Boolean(source.hasAlpha),
      preserved: true,
      lost: false,
      mae: 0,
      maxAbsDiff: 0,
    },
  };
}

function skippedEntry(def, sample) {
  return {
    id: def.id,
    role: def.role,
    recipe: def.recipe,
    optIn: def.optIn,
    lossy: def.lossy,
    label: def.label,
    applicable: false,
    status: "SKIPPED",
    reason: "selector does not match sample features (format=" + sample.features.format
      + ", screenshotEligible=" + sample.features.screenshotEligible
      + ", hasAlpha=" + sample.features.hasAlpha + ")",
    verdict: "SKIPPED",
  };
}

async function callAdapter(adapter, ctx) {
  let raw;
  try {
    raw = await adapter.assess(ctx);
  } catch (e) {
    return {
      verdict: "INCONCLUSIVE",
      adapter: { name: adapter.name, score: null, notes: null },
      reason: "adapter-error: " + sanitizeText(e?.message ?? e, 200),
    };
  }
  let verdict = null;
  let score = null;
  let notes = null;
  if (typeof raw === "string") {
    verdict = raw;
  } else if (raw && typeof raw === "object") {
    verdict = raw.verdict;
    if (typeof raw.score === "number" && Number.isFinite(raw.score)) score = roundNumber(raw.score, 6);
    const noteText = raw.notes ?? raw.summary ?? raw.reason ?? null;
    if (noteText !== null && noteText !== undefined) notes = sanitizeText(noteText, 300) || null;
  }
  if (verdict !== "PASS" && verdict !== "FAIL" && verdict !== "INCONCLUSIVE") {
    return {
      verdict: "INCONCLUSIVE",
      adapter: { name: adapter.name, score, notes },
      reason: "adapter returned an invalid verdict (expected PASS, FAIL, or INCONCLUSIVE)",
    };
  }
  return {
    verdict,
    adapter: { name: adapter.name, score, notes },
    reason: "adapter verdict: " + verdict + (notes ? " (" + notes + ")" : ""),
  };
}

async function evaluateCandidate({ sharp, def, sample, inputBuffer, thresholds, repeat, adapter, pixelContext, seed }) {
  const source = sample.source;
  const recipe = RECIPES[def.recipe];
  const thresholdRatio = (100 - thresholds.gateSavingsPct) / 100;
  const originalWire = wireBytes(source.bytes, source.mime);
  const failures = [];
  const notes = [];
  const addFailure = (code, message) => failures.push({ code, message: sanitizeText(message, 260) });

  const baseEntry = {
    id: def.id,
    role: def.role,
    recipe: def.recipe,
    optIn: def.optIn,
    lossy: def.lossy,
    label: def.label,
    applicable: true,
    status: "EVALUATED",
  };

  const hashes = [];
  let firstResult = null;
  try {
    for (let r = 0; r < repeat; r++) {
      const result = await encodeRecipe(sharp, def, inputBuffer, source);
      if (!result.output || !Buffer.isBuffer(result.output) || result.output.length === 0) {
        throw new Error("encoder returned an empty buffer");
      }
      hashes.push(sha256Hex(result.output));
      if (r === 0) firstResult = result;
    }
  } catch (e) {
    addFailure("encode-error", (e?.message ?? String(e)));
    const quality = {
      lossy: recipe.lossy,
      required: recipe.lossy ? "ocr-or-vision-adapter" : null,
      verdict: "PASS",
      adapter: null,
      reason: "encode failed; original kept (technical failure recorded)",
    };
    return {
      ...baseEntry,
      recipeDetail: null,
      bytes: {
        original: source.bytes,
        encoded: null,
        effective: source.bytes,
        wire: { original: originalWire, encoded: null, effective: originalWire },
      },
      gate: {
        applied: !recipe.passThrough,
        passed: false,
        thresholdRatio: roundNumber(thresholdRatio, 6),
        ratio: null,
        savingsPct: null,
      },
      effectiveSource: recipe.passThrough ? "original-pass-through" : "original-error",
      effective: { ...sourceMetadataSummary(source), sha256: source.sha256 },
      encoded: null,
      repeats: { count: repeat, hashes, stable: null, passThrough: Boolean(recipe.passThrough) },
      dimensions: { match: true, allowResize: recipe.allowResize },
      pixels: originalPixels(source),
      quality,
      checks: {
        repeatsStable: null,
        encodedFormatMatches: null,
        alphaPreserved: true,
        dimensionsMatch: true,
        resizePolicyOk: true,
        losslessPixelExact: recipe.lossy ? null : true,
        pixelsComparable: true,
      },
      failures,
      verdict: "FAIL",
      notes,
    };
  }

  const passThrough = Boolean(firstResult.passThrough);
  const encodedBuffer = firstResult.output;
  let encodedBytes = passThrough ? null : encodedBuffer.length;
  let encodedSha = passThrough ? null : hashes[0];
  const stable = repeat < 2 ? null : (passThrough ? true : hashes.every((h) => h === hashes[0]));
  if (stable === false) {
    addFailure("repeat-unstable", "repeated encodes produced different sha256 digests ("
      + new Set(hashes).size + " distinct digests over " + repeat + " runs)");
  }

  let encodedMeta = null;
  if (!passThrough) {
    try {
      encodedMeta = await readImageMetadata(sharp, encodedBuffer);
    } catch (e) {
      addFailure("output-metadata", "cannot read encoded metadata: " + (e?.message ?? String(e)));
      const quality = {
        lossy: recipe.lossy,
        required: recipe.lossy ? "ocr-or-vision-adapter" : null,
        verdict: "PASS",
        adapter: null,
        reason: "encoded metadata unreadable; original kept (technical failure recorded)",
      };
      return {
        ...baseEntry,
        recipeDetail: firstResult.detail ?? null,
        bytes: {
          original: source.bytes,
          encoded: encodedBytes,
          effective: source.bytes,
          wire: { original: originalWire, encoded: null, effective: originalWire },
        },
        gate: {
          applied: true,
          passed: false,
          thresholdRatio: roundNumber(thresholdRatio, 6),
          ratio: roundNumber(encodedBytes / source.bytes, 6),
          savingsPct: roundNumber((1 - encodedBytes / source.bytes) * 100, 4),
        },
        effectiveSource: "original-error",
        effective: { ...sourceMetadataSummary(source), sha256: source.sha256 },
        encoded: null,
        repeats: { count: repeat, hashes, stable, passThrough: false },
        dimensions: { match: true, allowResize: recipe.allowResize },
        pixels: originalPixels(source),
        quality,
        checks: {
          repeatsStable: stable,
          encodedFormatMatches: null,
          alphaPreserved: true,
          dimensionsMatch: true,
          resizePolicyOk: true,
          losslessPixelExact: recipe.lossy ? null : true,
          pixelsComparable: true,
        },
        failures,
        verdict: "FAIL",
        notes,
      };
    }
  }

  const formatMatches = passThrough
    ? true
    : encodedMeta.format === recipe.expectedFormat && encodedMeta.mime === recipe.expectedMime;
  if (!formatMatches) {
    addFailure("output-format", "encoded format/mime mismatch: expected " + recipe.expectedFormat + "/"
      + recipe.expectedMime + ", got " + encodedMeta.format + "/" + encodedMeta.mime);
  }

  const gateApplied = !passThrough;
  const encodedRatio = passThrough ? null : encodedBytes / source.bytes;
  const gatePassed = gateApplied && encodedBytes < source.bytes * thresholdRatio;

  let effectiveSource;
  let effectiveBuffer;
  let effectiveMeta;
  let effectiveMime;
  let effectiveSha;
  let effectiveBytes;
  if (passThrough) {
    effectiveSource = "original-pass-through";
    effectiveBuffer = inputBuffer;
    effectiveMeta = sourceMetadataSummary(source);
    effectiveMime = source.mime;
    effectiveSha = source.sha256;
    effectiveBytes = source.bytes;
  } else if (gatePassed) {
    effectiveSource = "encoded";
    effectiveBuffer = encodedBuffer;
    effectiveMeta = encodedMeta;
    effectiveMime = encodedMeta.mime;
    effectiveSha = encodedSha;
    effectiveBytes = encodedBytes;
  } else {
    effectiveSource = "original-gate";
    effectiveBuffer = inputBuffer;
    effectiveMeta = sourceMetadataSummary(source);
    effectiveMime = source.mime;
    effectiveSha = source.sha256;
    effectiveBytes = source.bytes;
  }

  const encodedWire = passThrough ? null : wireBytes(encodedBytes, encodedMeta.mime);
  const effectiveWire = wireBytes(effectiveBytes, effectiveMime);
  const dimensionsMatch = effectiveMeta.width === source.width && effectiveMeta.height === source.height;
  const alphaPreserved = !source.hasAlpha || Boolean(effectiveMeta.hasAlpha);
  if (!alphaPreserved) {
    addFailure("alpha-dropped", "alpha channel was dropped by encoder output (original has alpha, effective output does not)");
  }
  let resizePolicyOk = true;
  if (effectiveSource === "encoded") {
    if (!recipe.allowResize && !dimensionsMatch) {
      resizePolicyOk = false;
      addFailure("resize-not-allowed", "recipe is not allowed to resize but output dimensions changed from "
        + source.width + "x" + source.height + " to " + effectiveMeta.width + "x" + effectiveMeta.height);
    }
    if (typeof def.params.maxEdge === "number") {
      const actualMax = Math.max(effectiveMeta.width ?? 0, effectiveMeta.height ?? 0);
      if (actualMax > def.params.maxEdge) {
        resizePolicyOk = false;
        addFailure("max-edge-exceeded", "long edge " + actualMax + " exceeds maxEdge " + def.params.maxEdge);
      }
    }
  }

  let pixels;
  if (effectiveSource === "encoded") {
    pixels = await pixelContext.compare(effectiveBuffer, effectiveMeta, false);
  } else {
    pixels = await pixelContext.compare(inputBuffer, sourceMetadataSummary(source), true);
  }
  if (!pixels.comparable) {
    addFailure("pixel-metrics", pixels.error ?? "pixel comparison was not possible");
  }
  if (!recipe.lossy && effectiveSource === "encoded") {
    if (!pixels.comparable || !pixels.exact) {
      addFailure("lossless-pixels", pixels.comparable
        ? "lossless recipe changed pixels (MAE " + pixels.mae + ", max diff " + pixels.maxAbsDiff + ")"
        : "lossless recipe pixel comparison failed");
    }
  }

  let quality;
  if (passThrough) {
    quality = {
      lossy: false,
      required: null,
      verdict: "PASS",
      adapter: null,
      reason: "pass-through (no pixels changed)",
    };
  } else if (effectiveSource === "original-gate") {
    if (recipe.lossy && def.role === "candidate" && !adapter) {
      // No encoded pixels changed, but an experimental lossy candidate without an
      // OCR/vision adapter must never become PASS (e.g. when minWireSavingsPct is 0).
      quality = {
        lossy: true,
        required: "ocr-or-vision-adapter",
        verdict: "INCONCLUSIVE",
        adapter: null,
        reason: thresholdRatio * 100 + "% gate kept the original image; lossy exploratory candidate still requires an OCR/vision adapter and cannot PASS without quality evidence",
      };
    } else {
      quality = {
        lossy: recipe.lossy,
        required: recipe.lossy ? "ocr-or-vision-adapter" : null,
        verdict: "PASS",
        adapter: null,
        reason: thresholdRatio * 100 + "% gate kept the original image (no pixels changed)",
      };
    }
  } else if (!recipe.lossy) {
    const ok = pixels.comparable && pixels.exact && alphaPreserved && resizePolicyOk;
    quality = {
      lossy: false,
      required: null,
      verdict: ok ? "PASS" : "FAIL",
      adapter: null,
      reason: ok
        ? "lossless recipe: pixels, dimensions, format and alpha verified"
        : "lossless recipe verification failed",
    };
  } else if (!adapter) {
    quality = {
      lossy: true,
      required: "ocr-or-vision-adapter",
      verdict: "INCONCLUSIVE",
      adapter: null,
      reason: "lossy encoded output requires an OCR/vision adapter; none configured (default offline)",
    };
  } else {
    const adapterResult = await callAdapter(adapter, {
      seed,
      sample: {
        id: sample.id,
        split: sample.split,
        tags: sample.tags.slice(),
        source: publicSampleSource(sample),
      },
      candidate: {
        id: def.id,
        recipe: def.recipe,
        params: def.params,
        optIn: def.optIn,
        lossy: def.lossy,
      },
      recipeDetail: firstResult.detail ?? null,
      effective: {
        source: effectiveSource,
        bytes: effectiveBytes,
        sha256: effectiveSha,
        mime: effectiveMime,
        ...metadataSummary(effectiveMeta),
      },
      pixelMetrics: {
        comparable: pixels.comparable,
        exact: pixels.exact,
        mae: pixels.mae,
        psnrDb: pixels.psnrDb,
        maxAbsDiff: pixels.maxAbsDiff,
        alpha: pixels.alpha,
      },
      originalBuffer: inputBuffer,
      effectiveBuffer,
    });
    quality = {
      lossy: true,
      required: "ocr-or-vision-adapter",
      verdict: adapterResult.verdict,
      adapter: adapterResult.adapter,
      reason: adapterResult.reason,
    };
  }

  const checks = {
    repeatsStable: stable,
    encodedFormatMatches: passThrough ? true : formatMatches,
    alphaPreserved,
    dimensionsMatch,
    resizePolicyOk,
    losslessPixelExact: recipe.lossy ? null : (effectiveSource === "encoded" ? Boolean(pixels.comparable && pixels.exact) : true),
    pixelsComparable: pixels.comparable,
  };

  let verdict;
  if (failures.length > 0) verdict = "FAIL";
  else if (def.role === "baseline") verdict = "BASELINE";
  else if (quality.verdict === "FAIL") verdict = "FAIL";
  else if (quality.verdict === "INCONCLUSIVE") verdict = "INCONCLUSIVE";
  else verdict = "PASS";

  return {
    ...baseEntry,
    recipeDetail: firstResult.detail ?? null,
    bytes: {
      original: source.bytes,
      encoded: encodedBytes,
      effective: effectiveBytes,
      wire: { original: originalWire, encoded: encodedWire, effective: effectiveWire },
    },
    gate: {
      applied: gateApplied,
      passed: gatePassed,
      thresholdRatio: roundNumber(thresholdRatio, 6),
      ratio: passThrough ? null : roundNumber(encodedRatio, 6),
      savingsPct: passThrough ? null : roundNumber((1 - encodedRatio) * 100, 4),
    },
    effectiveSource,
    effective: {
      ...metadataSummary(effectiveMeta),
      mime: effectiveMime,
      sha256: effectiveSha,
    },
    encoded: passThrough ? null : {
      ...metadataSummary(encodedMeta),
      mime: encodedMeta.mime,
      sha256: encodedSha,
    },
    repeats: {
      count: repeat,
      hashes: passThrough ? Array.from({ length: repeat }, () => source.sha256) : hashes,
      stable,
      passThrough,
    },
    dimensions: { match: dimensionsMatch, allowResize: recipe.allowResize },
    pixels,
    quality,
    checks,
    failures,
    verdict,
    notes,
  };
}

async function evaluateSample({ sharp, sample, candidates, thresholds, repeat, adapter, seed }) {
  const inputBuffer = await readFile(sample.source.absPath);
  if (inputBuffer.length !== sample.source.bytes || sha256Hex(inputBuffer) !== sample.source.sha256) {
    throw new ConfigError("sample file changed after manifest validation: " + sample.id);
  }
  const pixelContext = await createPixelContext(sharp, inputBuffer, sample.source);
  const entries = {};
  let baselineEntry = null;
  for (const def of candidates) {
    if (!selectorMatches(def.when, sample.features)) {
      entries[def.id] = skippedEntry(def, sample);
      continue;
    }
    const entry = await evaluateCandidate({
      sharp, def, sample, inputBuffer, thresholds, repeat, adapter, pixelContext, seed,
    });
    if (def.role === "baseline") {
      entry.vsBaseline = {
        baselineId: def.id,
        baselineEffectiveWireBytes: entry.bytes.wire.effective,
        candidateEffectiveWireBytes: entry.bytes.wire.effective,
        wireSavedBytes: 0,
        wireSavingsPct: 0,
        reference: true,
      };
      baselineEntry = entry;
    } else {
      if (!baselineEntry) {
        throw new ConfigError("internal error: baseline not evaluated before candidate " + def.id + " on " + sample.id);
      }
      const baselineWire = baselineEntry.bytes.wire.effective;
      const candidateWire = entry.bytes.wire.effective;
      const saved = baselineWire - candidateWire;
      entry.vsBaseline = {
        baselineId: baselineEntry.id,
        baselineEffectiveWireBytes: baselineWire,
        candidateEffectiveWireBytes: candidateWire,
        wireSavedBytes: saved,
        wireSavingsPct: baselineWire > 0 ? roundNumber((saved / baselineWire) * 100, 4) : 0,
        reference: false,
      };
    }
    entries[def.id] = entry;
  }
  if (!baselineEntry) throw new ConfigError("sample has no evaluated baseline: " + sample.id);
  return {
    id: sample.id,
    split: sample.split,
    tags: sample.tags.slice(),
    notes: sample.notes,
    source: publicSampleSource(sample),
    baseline: {
      candidateId: baselineEntry.id,
      recipe: baselineEntry.recipe,
      effectiveBytes: baselineEntry.bytes.effective,
      effectiveWireBytes: baselineEntry.bytes.wire.effective,
      encodedBytes: baselineEntry.bytes.encoded,
      effectiveSource: baselineEntry.effectiveSource,
      gatePassed: baselineEntry.gate.passed,
      technicalVerdict: baselineEntry.failures.length > 0 ? "FAIL" : "PASS",
      qualityVerdict: baselineEntry.quality.verdict,
    },
    candidates: entries,
  };
}

function aggregateEntries(entries) {
  const out = {
    samples: entries.length,
    originalBytes: 0,
    encodedBytes: 0,
    encodedSamples: 0,
    effectiveBytes: 0,
    baselineWireBytes: 0,
    effectiveWireBytes: 0,
    wireSavedBytes: 0,
    wireSavingsPct: 0,
    gatePassed: 0,
    gateFailed: 0,
    passThrough: 0,
    encodeFailures: 0,
    technicalFailures: 0,
    quality: { pass: 0, fail: 0, inconclusive: 0 },
  };
  for (const e of entries) {
    out.originalBytes += e.bytes.original;
    if (e.bytes.encoded !== null && e.bytes.encoded !== undefined) {
      out.encodedBytes += e.bytes.encoded;
      out.encodedSamples++;
    }
    out.effectiveBytes += e.bytes.effective;
    out.baselineWireBytes += e.vsBaseline.baselineEffectiveWireBytes;
    out.effectiveWireBytes += e.bytes.wire.effective;
    if (e.effectiveSource === "original-pass-through") out.passThrough++;
    if (e.gate.applied) {
      if (e.gate.passed) out.gatePassed++;
      else out.gateFailed++;
    }
    if (e.failures.some((f) => f.code === "encode-error")) out.encodeFailures++;
    if (e.failures.length > 0) out.technicalFailures++;
    if (e.quality.verdict === "PASS") out.quality.pass++;
    else if (e.quality.verdict === "FAIL") out.quality.fail++;
    else if (e.quality.verdict === "INCONCLUSIVE") out.quality.inconclusive++;
  }
  if (out.encodedSamples === 0) out.encodedBytes = null;
  const saved = out.baselineWireBytes - out.effectiveWireBytes;
  out.wireSavedBytes = saved;
  out.wireSavingsPct = out.baselineWireBytes > 0 ? roundNumber((saved / out.baselineWireBytes) * 100, 4) : 0;
  return out;
}

function qualityRollup(entries) {
  let fail = 0;
  let inconclusive = 0;
  for (const e of entries) {
    if (e.quality.verdict === "FAIL") fail++;
    else if (e.quality.verdict === "INCONCLUSIVE") inconclusive++;
  }
  if (fail > 0) return "FAIL";
  if (inconclusive > 0) return "INCONCLUSIVE";
  return "PASS";
}

function summarizeCandidate(def, samples, thresholds, adapterConfigured) {
  const pairs = [];
  for (const sample of samples) {
    const entry = sample.candidates[def.id];
    if (entry && entry.applicable) pairs.push({ sample, entry });
  }
  const entries = pairs.map((p) => p.entry);
  const bySplit = {};
  const reasons = [];
  const notes = [];

  for (const split of ["tune", "holdout"]) {
    const subset = pairs.filter((p) => p.sample.split === split).map((p) => p.entry);
    if (subset.length === 0) continue;
    const agg = aggregateEntries(subset);
    const rawSavingsPct = agg.baselineWireBytes > 0
      ? ((agg.baselineWireBytes - agg.effectiveWireBytes) / agg.baselineWireBytes) * 100
      : 0;
    const savingsThresholdMet = rawSavingsPct >= thresholds.minWireSavingsPct;
    let splitVerdict;
    if (def.role === "baseline") {
      splitVerdict = subset.some((e) => e.failures.length > 0) ? "FAIL" : "BASELINE";
    } else if (subset.some((e) => e.verdict === "FAIL")) {
      splitVerdict = "FAIL";
    } else if (!savingsThresholdMet) {
      splitVerdict = "FAIL";
    } else if (subset.some((e) => e.quality.verdict === "INCONCLUSIVE")) {
      splitVerdict = "INCONCLUSIVE";
    } else {
      splitVerdict = "PASS";
    }
    bySplit[split] = {
      ...agg,
      wireSavingsPct: roundNumber(rawSavingsPct, 4),
      minWireSavingsPct: thresholds.minWireSavingsPct,
      savingsThresholdMet,
      verdict: splitVerdict,
    };
  }

  const totals = aggregateEntries(entries);
  const totalRawSavingsPct = totals.baselineWireBytes > 0
    ? ((totals.baselineWireBytes - totals.effectiveWireBytes) / totals.baselineWireBytes) * 100
    : 0;
  totals.wireSavingsPct = roundNumber(totalRawSavingsPct, 4);

  let verdict;
  let technicalVerdict;
  let qualityVerdict;
  let savingsThresholdMet = null;

  if (def.role === "baseline") {
    technicalVerdict = entries.some((e) => e.failures.length > 0) ? "FAIL" : "PASS";
    qualityVerdict = qualityRollup(entries);
    verdict = technicalVerdict === "FAIL" ? "FAIL" : "BASELINE";
    if (technicalVerdict === "FAIL") {
      const bad = entries.filter((e) => e.failures.length > 0);
      reasons.push(bad.length + " sample(s) failed baseline technical checks: "
        + Array.from(new Set(bad.flatMap((e) => e.failures.map((f) => f.code)))).join(", "));
    } else {
      reasons.push("production baseline reference; technical checks passed");
      if (qualityVerdict === "INCONCLUSIVE") {
        notes.push("baseline quality is not re-assessed for default changes; lossy baseline quality is reported as INCONCLUSIVE");
      }
    }
  } else {
    technicalVerdict = entries.some((e) => e.failures.length > 0) ? "FAIL" : "PASS";
    qualityVerdict = qualityRollup(entries);
    const failedEntries = entries.filter((e) => e.verdict === "FAIL");
    const splitFails = Object.entries(bySplit).filter(([, s]) => !s.savingsThresholdMet);
    savingsThresholdMet = pairs.length > 0 && splitFails.length === 0 && totalRawSavingsPct >= thresholds.minWireSavingsPct;

    if (pairs.length === 0) {
      verdict = "FAIL";
      savingsThresholdMet = false;
      reasons.push("no applicable samples for this candidate selector");
    } else if (failedEntries.length > 0) {
      verdict = "FAIL";
      const codes = Array.from(new Set(failedEntries.flatMap((e) => [
        ...e.failures.map((f) => f.code),
        ...(e.quality.verdict === "FAIL" ? ["quality-fail"] : []),
      ])));
      reasons.push(failedEntries.length + " sample(s) failed: " + codes.join(", "));
    } else if (!savingsThresholdMet) {
      verdict = "FAIL";
      const parts = [];
      for (const [split, s] of Object.entries(bySplit)) {
        if (!s.savingsThresholdMet) {
          parts.push(split + " wire savings vs baseline " + s.wireSavingsPct.toFixed(2)
            + "% < required " + thresholds.minWireSavingsPct.toFixed(2) + "%");
        }
      }
      if (totalRawSavingsPct < thresholds.minWireSavingsPct) {
        parts.push("overall wire savings vs baseline " + totals.wireSavingsPct.toFixed(2)
          + "% < required " + thresholds.minWireSavingsPct.toFixed(2) + "%");
      }
      reasons.push(parts.join("; "));
    } else if (qualityVerdict === "INCONCLUSIVE") {
      verdict = "INCONCLUSIVE";
      const inc = entries.filter((e) => e.quality.verdict === "INCONCLUSIVE").length;
      reasons.push(inc + " sample(s) have lossy encoded output without OCR/vision quality evidence");
      if (!adapterConfigured) {
        reasons.push("lossy candidate requires an OCR/vision adapter; none configured (default offline)");
      }
      reasons.push("INCONCLUSIVE is not approval to change production defaults");
    } else if (qualityVerdict === "FAIL") {
      verdict = "FAIL";
      reasons.push("quality adapter reported FAIL for one or more samples");
    } else if (def.lossy && !adapterConfigured) {
      verdict = "INCONCLUSIVE";
      reasons.push("lossy candidate requires an OCR/vision adapter; none configured (default offline)");
      reasons.push("INCONCLUSIVE is not approval to change production defaults");
    } else {
      verdict = "PASS";
      reasons.push("all experimental checks passed on " + pairs.length + " sample(s)")
      reasons.push("development-only result; production defaults are not modified");
    }
    if (def.optIn) notes.push("opt-in recipe: production code path and defaults remain unchanged");
    if (def.notes) notes.push(def.notes);
  }

  const baseSummary = {
    id: def.id,
    role: def.role,
    recipe: def.recipe,
    label: def.label,
    optIn: def.optIn,
    lossy: def.lossy,
    production: def.production,
    passThrough: def.passThrough,
    applicableSamples: pairs.length,
    skippedSamples: samples.length - pairs.length,
    verdict,
    technicalVerdict,
    qualityVerdict,
    savingsThresholdMet,
    bySplit,
    totals,
    reasons,
    notes,
  };
  return baseSummary;
}

function countEntries(samples) {
  let evaluated = 0;
  let skipped = 0;
  let technicalFailures = 0;
  let baselineTechnicalFailures = 0;
  let baselineQualityInconclusive = 0;
  let exploratoryLossyInconclusive = 0;
  for (const sample of samples) {
    for (const entry of Object.values(sample.candidates)) {
      if (!entry.applicable) {
        skipped++;
        continue;
      }
      evaluated++;
      if (entry.failures && entry.failures.length > 0) {
        technicalFailures++;
        if (entry.role === "baseline") baselineTechnicalFailures++;
      }
      if (entry.role === "baseline" && entry.quality.verdict === "INCONCLUSIVE") baselineQualityInconclusive++;
      if (entry.role === "candidate" && entry.lossy && entry.quality.verdict === "INCONCLUSIVE") exploratoryLossyInconclusive++;
    }
  }
  return {
    evaluated, skipped, technicalFailures, baselineTechnicalFailures,
    baselineQualityInconclusive, exploratoryLossyInconclusive,
  };
}

function buildReport({ manifest, sharp, args, seed, seedSource, adapter, samples, candidateSummaries }) {
  const counts = countEntries(samples);
  const exploratorySummaries = candidateSummaries.filter((c) => c.role === "candidate");
  const baselineSummaries = candidateSummaries.filter((c) => c.role === "baseline");
  const baselineFailures = baselineSummaries.filter((c) => c.technicalVerdict === "FAIL");
  const exploratoryFails = exploratorySummaries.filter((c) => c.verdict === "FAIL");
  const exploratoryInconclusive = exploratorySummaries.filter((c) => c.verdict === "INCONCLUSIVE");

  let verdict;
  let exitCode;
  let exitReason;
  if (baselineFailures.length > 0 || exploratoryFails.length > 0) {
    verdict = "FAIL";
    exitCode = EXIT_CODES.FAIL;
    const parts = [];
    if (baselineFailures.length > 0) parts.push("baseline technical failure");
    if (exploratoryFails.length > 0) parts.push("failed candidates: " + exploratoryFails.map((c) => c.id).join(", "));
    exitReason = parts.join("; ");
  } else if (exploratoryInconclusive.length > 0) {
    verdict = "INCONCLUSIVE";
    exitCode = EXIT_CODES.INCONCLUSIVE;
    exitReason = "no hard failures, but lossy candidates lack OCR/vision quality evidence: "
      + exploratoryInconclusive.map((c) => c.id).join(", ");
  } else {
    verdict = "PASS";
    exitCode = EXIT_CODES.PASS;
    exitReason = exploratorySummaries.length > 0
      ? "all exploratory candidate checks passed; production defaults were not modified"
      : "baseline reference checks passed (no exploratory candidates requested); production defaults were not modified";
  }

  const splits = {
    tune: samples.filter((s) => s.split === "tune").length,
    holdout: samples.filter((s) => s.split === "holdout").length,
  };

  return {
    schema: REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    tool: {
      name: "magpie-squeeze-image-quality",
      version: TOOL_VERSION,
      mode: "development-only",
      offline: true,
      networkUsed: false,
      productionDefaultsModified: false,
    },
    env: {
      node: process.version,
      sharp: sharp.versions?.sharp ?? null,
      libvips: sharp.versions?.vips ?? null,
      platform: process.platform,
      arch: process.arch,
    },
    hashes: {
      manifest: manifest.manifestHash,
      recipes: manifest.recipesHash,
      thresholds: manifest.thresholdsHash,
    },
    thresholds: {
      version: 1,
      gateSavingsPct: manifest.thresholds.gateSavingsPct,
      minWireSavingsPct: manifest.thresholds.minWireSavingsPct,
    },
    config: {
      manifestFile: displayPath(manifest.manifestPath),
      repeat: args.repeat,
      seed,
      seedSource,
      offline: true,
      cache: {
        isolated: true,
        xdgCacheHome: "temporary directory (created before sharp import, removed after run)",
      },
      qualityAdapter: {
        configured: Boolean(adapter),
        name: adapter ? adapter.name : null,
        loading: "explicit --quality-adapter only; never auto-loaded",
      },
    },
    manifest: {
      name: manifest.name,
      schema: manifest.schema,
      description: manifest.description,
      notes: manifest.notes,
      seed: manifest.seed,
      sampleCount: samples.length,
      splits,
    },
    candidates: manifest.candidates.map((def) => ({
      id: def.id,
      role: def.role,
      recipe: def.recipe,
      label: def.label,
      notes: def.notes,
      optIn: def.optIn,
      lossy: def.lossy,
      production: def.production,
      passThrough: def.passThrough,
      requiresOptIn: def.requiresOptIn,
      allowResize: def.allowResize,
      expectedFormat: def.expectedFormat,
      expectedMime: def.expectedMime,
      params: def.params,
      when: def.when,
    })),
    samples,
    summary: {
      verdict,
      exitCode,
      exitReason,
      defaultChangeApplied: false,
      productionDefaultsModified: false,
      candidateSummaries,
      counts: {
        samples: samples.length,
        tune: splits.tune,
        holdout: splits.holdout,
        baselineCandidates: baselineSummaries.length,
        exploratoryCandidates: exploratorySummaries.length,
        evaluatedEntries: counts.evaluated,
        skippedEntries: counts.skipped,
        technicalFailures: counts.technicalFailures,
        passCandidates: exploratorySummaries.filter((c) => c.verdict === "PASS").length,
        failCandidates: exploratorySummaries.filter((c) => c.verdict === "FAIL").length,
        inconclusiveCandidates: exploratoryInconclusive.length,
      },
      baseline: {
        technicalVerdict: baselineFailures.length > 0 ? "FAIL" : "PASS",
        technicalFailures: counts.baselineTechnicalFailures,
        qualityInconclusiveEntries: counts.baselineQualityInconclusive,
        note: "baseline candidates are reference measurements; lossy baseline quality is not treated as a default-change approval",
      },
      qualityEvidence: {
        adapterConfigured: Boolean(adapter),
        adapterName: adapter ? adapter.name : null,
        exploratoryLossyInconclusiveEntries: counts.exploratoryLossyInconclusive,
      },
    },
  };
}

function mdCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function fmtPct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return (value >= 0 ? "+" : "") + value.toFixed(2) + "%";
}

function fmtGate(entry) {
  if (!entry.gate || !entry.gate.applied) return "n/a (pass-through)";
  return (entry.gate.passed ? "pass" : "keep original") + " (" + fmtPct(entry.gate.savingsPct) + ")";
}

function fmtPixels(entry) {
  const p = entry.pixels;
  if (!p || !p.comparable) return p && p.error ? "n/a: " + p.error : "n/a";
  if (p.exact) return "exact";
  const mae = p.mae === null ? "—" : p.mae.toFixed(3);
  const psnr = p.psnrDb === null ? (p.exact ? "exact" : "—") : p.psnrDb.toFixed(2) + " dB";
  return "MAE " + mae + ", " + psnr;
}

function fmtRepeats(entry) {
  const r = entry.repeats;
  if (!r) return "—";
  if (r.stable === null) return "not checked (repeat=1)";
  if (r.stable) return "stable (" + r.count + ")";
  return "UNSTABLE (" + new Set(r.hashes).size + "/" + r.count + ")";
}

function buildSummaryMarkdown(report) {
  const lines = [];
  const s = report.summary;
  lines.push("# Image quality experiment — " + report.manifest.name);
  lines.push("");
  lines.push("**Overall verdict: " + s.verdict + "** (exit code " + s.exitCode + ") — " + s.exitReason);
  lines.push("");
  lines.push("- Development-only, offline, isolated-cache experiment. Production defaults were not modified and no default change is applied.");
  lines.push("- Manifest: \`" + mdCell(report.config.manifestFile) + "\` (" + report.manifest.sampleCount + " samples: "
    + report.summary.counts.tune + " tune, " + report.summary.counts.holdout + " holdout)");
  lines.push("- Quality adapter: " + (report.config.qualityAdapter.configured
    ? "explicit opt-in (" + mdCell(report.config.qualityAdapter.name) + ")"
    : "not configured (default offline; lossy encoded output is INCONCLUSIVE)"));
  lines.push("- Repeat count: " + report.config.repeat + " · Seed: " + report.config.seed + " (" + report.config.seedSource + ")");
  lines.push("- Node " + report.env.node + " · sharp " + (report.env.sharp ?? "unavailable")
    + " · libvips " + (report.env.libvips ?? "unavailable") + " · " + report.env.platform + "/" + report.env.arch);
  lines.push("- Hashes: manifest \`" + report.hashes.manifest + "\`, recipes \`" + report.hashes.recipes
    + "\`, thresholds \`" + report.hashes.thresholds + "\`");
  lines.push("- Thresholds: 5% gate basis = " + report.thresholds.gateSavingsPct + "% raw-byte savings; minimum wire savings vs baseline = "
    + report.thresholds.minWireSavingsPct + "% per split and overall");
  lines.push("");

  lines.push("## Candidate summary");
  lines.push("");
  lines.push("| Candidate | Role | Opt-in | Lossy | Applicable | Tune wire Δ | Holdout wire Δ | Gate pass/keep | Quality (P/F/I) | Verdict | Notes |");
  lines.push("|---|---|---|---|---:|---:|---:|---|---|---|---|");
  for (const c of s.candidateSummaries) {
    const tune = c.bySplit.tune ? fmtPct(c.bySplit.tune.wireSavingsPct) : "—";
    const holdout = c.bySplit.holdout ? fmtPct(c.bySplit.holdout.wireSavingsPct) : "—";
    const q = c.totals.quality;
    const note = [...c.reasons, ...c.notes].join("; ");
    lines.push("| " + mdCell(c.id) + " | " + c.role + " | " + (c.optIn ? "yes" : "no") + " | " + (c.lossy ? "yes" : "no")
      + " | " + c.applicableSamples + "/" + report.manifest.sampleCount + " | " + tune + " | " + holdout
      + " | " + c.totals.gatePassed + "/" + c.totals.gateFailed + " | "
      + q.pass + "/" + q.fail + "/" + q.inconclusive + " | **" + c.verdict + "** | " + mdCell(note) + " |");
  }
  lines.push("");

  lines.push("## Per-sample results");
  for (const sample of report.samples) {
    const src = sample.source;
    lines.push("");
    lines.push("### " + sample.id + " (" + sample.split + ")");
    lines.push("");
    lines.push("- Source: \`" + src.file + "\` — " + src.format + " " + src.width + "×" + src.height
      + (src.hasAlpha ? ", alpha" : ", opaque") + ", " + src.bytes + " B ("
      + formatBytes(src.bytes) + "), sha256 \`" + src.sha256 + "\`, bpp " + (src.bpp === null ? "n/a" : src.bpp)
      + ", screenshotEligible=" + src.screenshotEligible);
    lines.push("- Production baseline: \`" + sample.baseline.candidateId + "\` — effective " + sample.baseline.effectiveBytes
      + " B (" + sample.baseline.effectiveSource + "), gate " + (sample.baseline.gatePassed ? "passed" : "not passed")
      + ", wire " + sample.baseline.effectiveWireBytes + " B, technical " + sample.baseline.technicalVerdict);
    lines.push("");
    lines.push("| Candidate | Bytes orig→enc→eff | Gate | Δ wire vs baseline | Repeats | Pixels | Alpha | Quality | Verdict |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const cdef of report.candidates) {
      const e = sample.candidates[cdef.id];
      if (!e || !e.applicable) continue;
      const bytesText = e.bytes.original + "→" + (e.bytes.encoded === null ? "—" : e.bytes.encoded) + "→" + e.bytes.effective;
      const alphaText = e.pixels && e.pixels.alpha
        ? (e.pixels.alpha.lost ? "LOST" : (e.checks.alphaPreserved ? "preserved" : "changed")
          + (e.pixels.alpha.presentOriginal ? " (max α diff " + e.pixels.alpha.maxAbsDiff + ")" : ""))
        : "n/a";
      const qualityText = e.quality.verdict + (e.quality.adapter ? " [" + e.quality.adapter.name + "]" : "");
      lines.push("| " + mdCell(e.id) + (e.optIn ? " (opt-in)" : "") + " | " + bytesText + " | " + fmtGate(e)
        + " | " + (e.vsBaseline.reference ? "reference" : fmtPct(e.vsBaseline.wireSavingsPct) + " (" + e.vsBaseline.wireSavedBytes + " B)")
        + " | " + fmtRepeats(e) + " | " + mdCell(fmtPixels(e)) + " | " + mdCell(alphaText) + " | "
        + mdCell(qualityText) + " | **" + e.verdict + "** |");
    }
  }
  lines.push("");
  lines.push("## Reading this report");
  lines.push("");
  lines.push("- Production baseline candidates are always included: \`jpeg-q82\`, \`webp-pass\`, \`png-screenshot-filter-none\`, \`pngKeep-default\`.");
  lines.push("- Lossy candidates without an OCR/vision adapter cannot be approved: their encoded samples are marked INCONCLUSIVE, never PASS for a default change.");
  lines.push("- Wire bytes estimate one protocol image as a data-URL prefix plus base64 payload; raw effective bytes are used for the production 5% gate.");
  lines.push("- Reports contain metadata, sizes, hashes and pixel metrics only — never base64 image payloads or real images.");
  lines.push("- Synthetic fixture samples are only a smoke/regression corpus; supply a real corpus manifest for meaningful tuning.");
  return lines.join("\n") + "\n";
}

async function run(args) {
  const tempCache = mkdtempSync(path.join(tmpdir(), "magpie-squeeze-image-quality-"));
  const previousCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = tempCache;
  try {
    let sharp;
    try {
      sharp = (await import("sharp")).default;
    } catch (e) {
      throw new ConfigError("sharp is required for the image quality runner: " + sanitizeText(e?.message ?? e, 200));
    }
    if (!sharp || !sharp.versions) throw new ConfigError("sharp loaded without version metadata");

    const manifest = await loadManifest(args.manifest, sharp);
    const adapter = args.adapter ? await loadAdapter(args.adapter) : null;
    const seed = args.seed !== null ? args.seed : manifest.seed;
    const seedSource = args.seed !== null ? "cli" : (manifest.seedDeclared ? "manifest" : "default");

    const samples = [];
    for (const sample of manifest.samples) {
      const report = await evaluateSample({
        sharp,
        sample,
        candidates: manifest.candidates,
        thresholds: manifest.thresholds,
        repeat: args.repeat,
        adapter,
        seed,
      });
      samples.push(report);
    }

    const candidateSummaries = manifest.candidates.map((def) =>
      summarizeCandidate(def, samples, manifest.thresholds, Boolean(adapter)));

    const report = buildReport({
      manifest, sharp, args, seed, seedSource, adapter, samples, candidateSummaries,
    });

    try {
      await mkdir(args.out, { recursive: true });
      await writeFile(path.join(args.out, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      await writeFile(path.join(args.out, "summary.md"), buildSummaryMarkdown(report), "utf8");
    } catch (e) {
      throw new ConfigError("cannot write output files to " + args.out + ": " + (e?.message ?? String(e)));
    }
    return report;
  } finally {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    try {
      rmSync(tempCache, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the temporary cache directory.
    }
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error("image-quality: config error: " + e.message);
      process.exitCode = EXIT_CODES.CONFIG_ERROR;
      return;
    }
    throw e;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  let report;
  try {
    report = await run(args);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error("image-quality: config error: " + e.message);
      process.exitCode = EXIT_CODES.CONFIG_ERROR;
      return;
    }
    console.error("image-quality: error: " + sanitizeText(e?.stack ?? e, 1000));
    process.exitCode = EXIT_CODES.CONFIG_ERROR;
    return;
  }
  if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else process.stdout.write(buildSummaryMarkdown(report));
  process.exitCode = report.summary.exitCode;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
