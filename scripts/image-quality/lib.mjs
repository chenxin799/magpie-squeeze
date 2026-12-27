// Shared library for the development-only image quality experiment framework.
// This module never touches production modules, the real image cache, or the network.
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const TOOL_VERSION = "1";
export const MANIFEST_SCHEMA = "magpie-squeeze-image-quality-manifest/1";
export const REPORT_SCHEMA = "magpie-squeeze-image-quality-report/1";
export const RECIPE_VERSION = 1;
export const THRESHOLDS_VERSION = 1;

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  CONFIG_ERROR: 2,
  INCONCLUSIVE: 3,
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export const SUPPORTED_FORMATS = Object.freeze(["jpeg", "png", "webp"]);
export const FORMAT_MIME = Object.freeze({
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
});

// Mirrors staticPng() in squeeze.hooks.js: production buildDescriptor rejects PNGs
// with these rendering-affecting chunks before IDAT (or without an early IDAT)
// and leaves them untouched instead of re-encoding. Return null when the PNG is
// static, otherwise a short rejection reason.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PNG_STATIC_PASSTHROUGH_CHUNKS = Object.freeze([
  "acTL", "gAMA", "cHRM", "sBIT", "bKGD", "cICP", "mDCV", "cLLI",
]);
const PNG_STATIC_PASSTHROUGH = new Set(PNG_STATIC_PASSTHROUGH_CHUNKS);

export function pngStaticGuard(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "invalid PNG signature";
  let offset = 8;
  for (let blocks = 0; blocks < 512 && offset + 12 <= buf.length; blocks++) {
    const length = buf.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buf.length) return "truncated PNG chunk";
    const type = buf.toString("latin1", offset + 4, offset + 8);
    if (PNG_STATIC_PASSTHROUGH.has(type)) return "protected PNG chunk " + type + " before IDAT";
    if (type === "IDAT") return null;
    offset = end;
  }
  return "no IDAT chunk within the first 512 chunks";
}

// Reject UNC/device paths and URL-like strings before any filesystem call. This
// keeps the development tools local (no implicit network shares) and prevents
// Windows device paths such as \\?\C:\... or \\server\share from being resolved.
export function resolveLocalPath(raw, label, cwd = process.cwd()) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ConfigError(label + " requires a non-empty path");
  }
  if (raw.includes("\0")) throw new ConfigError(label + " must not contain NUL");
  if (/^[\\/]{2}/.test(raw)) {
    throw new ConfigError(label + " must be a local path, not a UNC/device path or URL");
  }
  const windowsDrive = /^[A-Za-z]:[\\/]/.test(raw);
  if (/^[A-Za-z]:/.test(raw) && !windowsDrive) {
    throw new ConfigError(label + " must be an absolute drive path or a local relative path");
  }
  if (!windowsDrive && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    throw new ConfigError(label + " must be a local path, not a URL or data URI");
  }
  const abs = path.resolve(cwd, raw);
  if (/^[\\/]{2}/.test(abs)) {
    throw new ConfigError(label + " must resolve to a local path, not a UNC/device path");
  }
  return abs;
}

export function resolveLocalAdapterPath(raw, cwd = process.cwd()) {
  const abs = resolveLocalPath(raw, "--quality-adapter", cwd);
  if (path.extname(abs).toLowerCase() !== ".mjs") {
    throw new ConfigError("--quality-adapter must be a local .mjs file");
  }
  return abs;
}

// Mirrors the production defaults in squeeze.hooks.js DEFAULTS at the time this
// framework was written. The runner never imports or mutates squeeze.hooks.js.
export const PRODUCTION_DEFAULTS = Object.freeze({
  maxEdge: 1568,
  quality: 82,
  minBytes: 65536,
  keepPng: true,
  losslessScreenshots: true,
  bppScreenshotMax: 0.5,
  maxScreenshotPixels: 16000000,
  pngAdaptiveFiltering: true,
  pngAdaptiveMaxPixels: 2000000,
  pngAdaptiveMinRemainingMs: 1100,
  alphaFlatten: false,
  alphaBg: "#ffffff",
});

export const DEFAULT_THRESHOLDS = Object.freeze({
  gateSavingsPct: 5,
  minWireSavingsPct: 2,
});

const INT = "int";
const NUMBER = "number";
const BOOLEAN = "boolean";

const baseWhen = () => ({ format: ["png"] });

// Recipe definitions model the production encoder recipes and explicit opt-in
// exploratory recipes. "production: true" recipes must not silently change
// defaults; exploratory recipes require optIn: true in a manifest.
export const RECIPES = {
  jpeg: {
    description: "production JPEG path: rotate, resize inside maxEdge (no enlargement), mozjpeg JPEG",
    production: true,
    lossy: true,
    passThrough: false,
    requiresOptIn: false,
    allowResize: true,
    expectedFormat: "jpeg",
    expectedMime: FORMAT_MIME.jpeg,
    defaultParams: { quality: PRODUCTION_DEFAULTS.quality, mozjpeg: true, maxEdge: PRODUCTION_DEFAULTS.maxEdge },
    paramRules: {
      quality: { type: INT, min: 1, max: 100 },
      mozjpeg: { type: BOOLEAN },
      maxEdge: { type: INT, min: 1, max: 100000 },
    },
    defaultWhen: { format: ["jpeg"] },
  },
  "webp-pass": {
    description: "production WebP pass-through: no decode, no re-encode",
    production: true,
    lossy: false,
    passThrough: true,
    requiresOptIn: false,
    allowResize: false,
    expectedFormat: null,
    expectedMime: null,
    defaultParams: {},
    paramRules: {},
    defaultWhen: { format: ["webp"] },
  },
  "png-screenshot": {
    description: "production lossless screenshot PNG: full-size filter-none PNG level 9 with metadata kept",
    production: true,
    lossy: false,
    passThrough: false,
    requiresOptIn: false,
    allowResize: false,
    expectedFormat: "png",
    expectedMime: FORMAT_MIME.png,
    defaultParams: { compressionLevel: 9, keepMetadata: true },
    paramRules: {
      compressionLevel: { type: INT, min: 0, max: 9 },
      keepMetadata: { type: BOOLEAN },
    },
    defaultWhen: { format: ["png"], screenshotEligible: true },
  },
  "png-keep": {
    description: "production PNG keep default: rotate, resize inside maxEdge, PNG level 9; adaptive filters only for ordinary opaque PNGs within pngAdaptiveMaxPixels and enough remaining time, otherwise filter-none",
    production: true,
    lossy: false,
    passThrough: false,
    requiresOptIn: false,
    allowResize: true,
    expectedFormat: "png",
    expectedMime: FORMAT_MIME.png,
    defaultParams: {
      compressionLevel: 9,
      maxEdge: PRODUCTION_DEFAULTS.maxEdge,
      pngAdaptiveFiltering: PRODUCTION_DEFAULTS.pngAdaptiveFiltering,
      pngAdaptiveMaxPixels: PRODUCTION_DEFAULTS.pngAdaptiveMaxPixels,
      pngAdaptiveMinRemainingMs: PRODUCTION_DEFAULTS.pngAdaptiveMinRemainingMs,
      bppScreenshotMax: PRODUCTION_DEFAULTS.bppScreenshotMax,
    },
    paramRules: {
      compressionLevel: { type: INT, min: 0, max: 9 },
      maxEdge: { type: INT, min: 1, max: 100000 },
      pngAdaptiveFiltering: { type: BOOLEAN },
      pngAdaptiveMaxPixels: { type: INT, min: 1, max: 1000000000 },
      pngAdaptiveMinRemainingMs: { type: NUMBER, min: 0, max: 3600000 },
      bppScreenshotMax: { type: NUMBER, min: 0, max: 1000 },
    },
    defaultWhen: { format: ["png"], screenshotEligible: false },
  },
  webp: {
    description: "opt-in lossy WebP encoder (rotate, resize inside maxEdge, WebP with alpha support)",
    production: false,
    lossy: true,
    passThrough: false,
    requiresOptIn: true,
    allowResize: true,
    expectedFormat: "webp",
    expectedMime: FORMAT_MIME.webp,
    defaultParams: { quality: 80, effort: 4, alphaQuality: 100, maxEdge: PRODUCTION_DEFAULTS.maxEdge },
    paramRules: {
      quality: { type: INT, min: 1, max: 100 },
      effort: { type: INT, min: 0, max: 6 },
      alphaQuality: { type: INT, min: 0, max: 100 },
      maxEdge: { type: INT, min: 1, max: 100000 },
    },
    defaultWhen: baseWhen(),
  },
  "png-palette": {
    description: "opt-in palette PNG encoder (lossy colour quantisation, rotate, resize inside maxEdge)",
    production: false,
    lossy: true,
    passThrough: false,
    requiresOptIn: true,
    allowResize: true,
    expectedFormat: "png",
    expectedMime: FORMAT_MIME.png,
    defaultParams: {
      colours: 256,
      quality: 90,
      effort: 7,
      dither: 1,
      compressionLevel: 9,
      maxEdge: PRODUCTION_DEFAULTS.maxEdge,
    },
    paramRules: {
      colours: { type: INT, min: 2, max: 256 },
      quality: { type: INT, min: 0, max: 100 },
      effort: { type: INT, min: 1, max: 10 },
      dither: { type: NUMBER, min: 0, max: 1 },
      compressionLevel: { type: INT, min: 0, max: 9 },
      maxEdge: { type: INT, min: 1, max: 100000 },
    },
    defaultWhen: baseWhen(),
  },
};

// Production baseline candidates are always present and cannot be removed by a
// manifest. They cover every real production path for supported inputs.
export const BASELINE_SPECS = Object.freeze([
  {
    id: "jpeg-q82",
    recipe: "jpeg",
    params: { quality: PRODUCTION_DEFAULTS.quality },
    label: "production JPEG q82 (mozjpeg)",
  },
  {
    id: "webp-pass",
    recipe: "webp-pass",
    params: {},
    label: "production WebP pass-through",
  },
  {
    id: "png-screenshot-filter-none",
    recipe: "png-screenshot",
    params: {},
    label: "production PNG screenshot filter-none (lossless)",
  },
  {
    id: "pngKeep-default",
    recipe: "png-keep",
    params: {},
    label: "production pngKeep default (adaptive/filter-none by policy)",
  },
]);

export const CANDIDATE_PRESETS = Object.freeze({
  "jpeg-q78": {
    recipe: "jpeg",
    params: { quality: 78 },
    optIn: false,
    label: "JPEG quality 78 (tuning candidate; production is 82)",
  },
  "webp-q80-optin": {
    recipe: "webp",
    params: { quality: 80 },
    optIn: true,
    label: "opt-in WebP q80 for PNG inputs (production never re-encodes to WebP)",
  },
  "png-palette-optin": {
    recipe: "png-palette",
    params: {},
    optIn: true,
    label: "opt-in lossy 256-colour palette PNG (production keeps truecolour PNG)",
  },
});

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) out[key] = canonicalize(v);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Digest(data) {
  return "sha256:" + sha256Hex(data);
}

export function roundNumber(value, digits = 4) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function base64Length(bytes) {
  return 4 * Math.ceil(bytes / 3);
}

// Wire estimate for one protocol image: a compact data-URL prefix plus base64
// payload. Raw bytes are what production's 5% gate compares.
export function wireBytes(bytes, mime) {
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error("wireBytes: invalid byte count");
  if (typeof mime !== "string" || !mime) throw new Error("wireBytes: invalid mime");
  return Buffer.byteLength("data:" + mime + ";base64,", "utf8") + base64Length(bytes);
}

export function formatBytes(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1048576) return (n / 1048576).toFixed(2) + " MiB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KiB";
  return n + " B";
}

export function sanitizeText(value, max = 300) {
  if (value === null || value === undefined) return "";
  let text = String(value)
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[image-data-redacted]")
    .replace(/[A-Za-z0-9+/]{160,}={0,2}/g, "[base64-like-redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = text.slice(0, Math.max(0, max - 3)) + "...";
  return text;
}

function assertObject(value, label) {
  if (!isPlainObject(value)) throw new ConfigError(label + " must be an object");
}

function assertOnlyKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ConfigError(label + ": unknown field \"" + key + "\"");
  }
}

function parseSelector(raw, label) {
  assertObject(raw, label);
  assertOnlyKeys(raw, ["format", "screenshotEligible", "hasAlpha"], label);
  const out = {};
  if (raw.format !== undefined) {
    if (!Array.isArray(raw.format) || raw.format.length === 0) {
      throw new ConfigError(label + ".format must be a non-empty array");
    }
    const seen = new Set();
    for (const f of raw.format) {
      if (typeof f !== "string" || !SUPPORTED_FORMATS.includes(f)) {
        throw new ConfigError(label + ".format entries must be one of: " + SUPPORTED_FORMATS.join(", "));
      }
      if (seen.has(f)) throw new ConfigError(label + ".format has duplicate entry: " + f);
      seen.add(f);
    }
    out.format = raw.format.slice();
  }
  for (const key of ["screenshotEligible", "hasAlpha"]) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") throw new ConfigError(label + "." + key + " must be a boolean");
      out[key] = raw[key];
    }
  }
  return out;
}

function resolveParams(recipeName, rawParams, label) {
  const recipe = RECIPES[recipeName];
  if (rawParams !== undefined) assertObject(rawParams, label + ".params");
  const supplied = rawParams ?? {};
  const params = { ...recipe.defaultParams };
  const rules = recipe.paramRules;
  for (const key of Object.keys(supplied)) {
    if (!(key in rules)) {
      throw new ConfigError(label + ".params: unknown parameter \"" + key + "\" for recipe \"" + recipeName + "\"");
    }
    const rule = rules[key];
    const value = supplied[key];
    if (rule.type === BOOLEAN) {
      if (typeof value !== "boolean") throw new ConfigError(label + ".params." + key + " must be a boolean");
    } else if (rule.type === INT) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < rule.min || value > rule.max) {
        throw new ConfigError(label + ".params." + key + " must be an integer in [" + rule.min + ", " + rule.max + "]");
      }
    } else if (rule.type === NUMBER) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < rule.min || value > rule.max) {
        throw new ConfigError(label + ".params." + key + " must be a number in [" + rule.min + ", " + rule.max + "]");
      }
    }
    params[key] = value;
  }
  return params;
}

function buildCandidateDef({ id, role, recipeName, rawParams, rawWhen, optIn, label, notes }) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new ConfigError("invalid candidate id: " + JSON.stringify(id));
  }
  const recipe = RECIPES[recipeName];
  if (!recipe) {
    throw new ConfigError("candidate \"" + id + "\": unknown recipe \"" + recipeName + "\" (known: " + Object.keys(RECIPES).join(", ") + ")");
  }
  if (role === "baseline" && !recipe.production) {
    throw new ConfigError("baseline candidate \"" + id + "\" must use a production recipe");
  }
  if (typeof optIn !== "boolean") throw new ConfigError("candidate \"" + id + "\".optIn must be a boolean");
  if (recipe.requiresOptIn && !optIn) {
    throw new ConfigError("candidate \"" + id + "\" uses opt-in recipe \"" + recipeName + "\" and must declare \"optIn\": true");
  }
  if (role === "candidate" && recipe.production && optIn) {
    // Allowed, but a production recipe marked opt-in is still a tuning candidate.
  }
  const params = resolveParams(recipeName, rawParams, "candidate \"" + id + "\"");
  const when = { ...recipe.defaultWhen };
  if (rawWhen !== undefined) {
    const parsed = parseSelector(rawWhen, "candidate \"" + id + "\".when");
    Object.assign(when, parsed);
  }
  if (label !== undefined && (typeof label !== "string" || label.length > 200)) {
    throw new ConfigError("candidate \"" + id + "\".label must be a string up to 200 chars");
  }
  if (notes !== undefined && (typeof notes !== "string" || notes.length > 500)) {
    throw new ConfigError("candidate \"" + id + "\".notes must be a string up to 500 chars");
  }
  return {
    id,
    role,
    recipe: recipeName,
    label: label ?? null,
    notes: notes ?? null,
    params,
    when,
    optIn,
    lossy: recipe.lossy,
    production: recipe.production,
    passThrough: recipe.passThrough,
    requiresOptIn: recipe.requiresOptIn,
    allowResize: recipe.allowResize,
    expectedFormat: recipe.expectedFormat,
    expectedMime: recipe.expectedMime,
  };
}

export function resolveBaselineDefs() {
  return BASELINE_SPECS.map((spec) =>
    buildCandidateDef({
      id: spec.id,
      role: "baseline",
      recipeName: spec.recipe,
      rawParams: spec.params,
      rawWhen: undefined,
      optIn: false,
      label: spec.label,
      notes: undefined,
    }),
  );
}

export function resolveExploratoryDefs(rawCandidates, baselineIds) {
  if (rawCandidates === undefined) return [];
  if (!Array.isArray(rawCandidates)) throw new ConfigError("manifest.candidates must be an array");
  const out = [];
  const ids = new Set(baselineIds);
  for (let i = 0; i < rawCandidates.length; i++) {
    const raw = rawCandidates[i];
    const label = "manifest.candidates[" + i + "]";
    let def;
    if (typeof raw === "string") {
      const preset = CANDIDATE_PRESETS[raw];
      if (!preset) {
        throw new ConfigError(label + ": unknown candidate preset \"" + raw + "\" (known presets: " + Object.keys(CANDIDATE_PRESETS).join(", ") + ")");
      }
      def = buildCandidateDef({
        id: raw,
        role: "candidate",
        recipeName: preset.recipe,
        rawParams: preset.params,
        rawWhen: undefined,
        optIn: preset.optIn,
        label: preset.label,
        notes: undefined,
      });
    } else {
      assertObject(raw, label);
      assertOnlyKeys(raw, ["id", "recipe", "params", "when", "optIn", "label", "notes"], label);
      if (typeof raw.id !== "string") throw new ConfigError(label + ".id must be a string");
      if (typeof raw.recipe !== "string") throw new ConfigError(label + ".recipe must be a string");
      if (raw.optIn !== undefined && typeof raw.optIn !== "boolean") {
        throw new ConfigError(label + ".optIn must be a boolean");
      }
      def = buildCandidateDef({
        id: raw.id,
        role: "candidate",
        recipeName: raw.recipe,
        rawParams: raw.params,
        rawWhen: raw.when,
        optIn: raw.optIn === true,
        label: raw.label,
        notes: raw.notes,
      });
    }
    if (ids.has(def.id)) {
      throw new ConfigError("duplicate candidate id \"" + def.id + "\" (baseline ids and manifest candidate ids must be unique)");
    }
    ids.add(def.id);
    out.push(def);
  }
  return out;
}

export function resolveThresholds(raw) {
  if (raw === undefined) return { ...DEFAULT_THRESHOLDS };
  assertObject(raw, "manifest.thresholds");
  assertOnlyKeys(raw, ["gateSavingsPct", "minWireSavingsPct"], "manifest.thresholds");
  const out = { ...DEFAULT_THRESHOLDS };
  if (raw.gateSavingsPct !== undefined) {
    if (typeof raw.gateSavingsPct !== "number" || !Number.isFinite(raw.gateSavingsPct)
      || raw.gateSavingsPct < 0 || raw.gateSavingsPct > 99) {
      throw new ConfigError("manifest.thresholds.gateSavingsPct must be a number in [0, 99]");
    }
    out.gateSavingsPct = raw.gateSavingsPct;
  }
  if (raw.minWireSavingsPct !== undefined) {
    if (typeof raw.minWireSavingsPct !== "number" || !Number.isFinite(raw.minWireSavingsPct)
      || raw.minWireSavingsPct < 0 || raw.minWireSavingsPct > 100) {
      throw new ConfigError("manifest.thresholds.minWireSavingsPct must be a number in [0, 100]");
    }
    out.minWireSavingsPct = raw.minWireSavingsPct;
  }
  return out;
}

export function thresholdsHash(thresholds) {
  return sha256Digest(canonicalJson({ version: THRESHOLDS_VERSION, thresholds }));
}

export function recipesHash(candidates) {
  const defs = candidates
    .map((c) => ({
      id: c.id,
      role: c.role,
      recipe: c.recipe,
      params: c.params,
      when: c.when,
      lossy: c.lossy,
      optIn: c.optIn,
      production: c.production,
      label: c.label,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return sha256Digest(canonicalJson({ recipeVersion: RECIPE_VERSION, candidates: defs }));
}

export function sampleFeatures(source) {
  const pixels = (source.width ?? 0) * (source.height ?? 0);
  const bpp = pixels > 0 ? source.bytes / pixels : null;
  const screenshotEligible = source.format === "png"
    && source.depth === "uchar"
    && !source.hasAlpha
    && (source.pages ?? 1) === 1
    && Number.isFinite(bpp)
    && bpp <= PRODUCTION_DEFAULTS.bppScreenshotMax
    && pixels <= PRODUCTION_DEFAULTS.maxScreenshotPixels;
  return {
    format: source.format,
    hasAlpha: Boolean(source.hasAlpha),
    screenshotEligible,
    pixels,
    bpp: bpp === null ? null : roundNumber(bpp, 6),
  };
}

export function selectorMatches(when, features) {
  if (Array.isArray(when.format) && !when.format.includes(features.format)) return false;
  if (typeof when.screenshotEligible === "boolean" && when.screenshotEligible !== features.screenshotEligible) return false;
  if (typeof when.hasAlpha === "boolean" && when.hasAlpha !== features.hasAlpha) return false;
  return true;
}

function isInside(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function validateSample(raw, index, manifestDir, realManifestDir, split, sharp) {
  const label = "manifest.samples[" + index + "]";
  assertObject(raw, label);
  assertOnlyKeys(raw, ["id", "file", "mime", "bytes", "sha256", "format", "width", "height", "hasAlpha", "split", "tune", "holdout", "tags", "notes"], label);
  if (typeof raw.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(raw.id)) {
    throw new ConfigError(label + ".id must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/");
  }
  if (typeof raw.file !== "string" || raw.file.trim() === "") throw new ConfigError(label + ".file must be a non-empty relative path");
  if (raw.file.includes("\0")) throw new ConfigError(label + ".file must not contain NUL");
  const unixFile = raw.file.replace(/\\/g, "/");
  if (path.isAbsolute(raw.file) || /^[A-Za-z]:/.test(raw.file) || /^[\\/]/.test(raw.file)) {
    throw new ConfigError(label + ".file must be a relative path, not absolute: " + raw.file);
  }
  const absPath = path.resolve(manifestDir, ...unixFile.split("/"));
  if (!absPath.startsWith(manifestDir.endsWith(path.sep) ? manifestDir : manifestDir + path.sep)) {
    throw new ConfigError(label + ".file escapes the manifest directory: " + raw.file);
  }
  let realFile;
  try {
    realFile = await realpath(absPath);
  } catch {
    throw new ConfigError(label + ".file does not exist or cannot be resolved: " + raw.file);
  }
  if (!isInside(realManifestDir, realFile)) {
    throw new ConfigError(label + ".file escapes the manifest directory via symlink: " + raw.file);
  }
  let st;
  try {
    st = await stat(realFile);
  } catch {
    throw new ConfigError(label + ".file cannot be stat'ed: " + raw.file);
  }
  if (!st.isFile()) throw new ConfigError(label + ".file is not a regular file: " + raw.file);
  if (typeof raw.bytes !== "number" || !Number.isInteger(raw.bytes) || raw.bytes < 0) {
    throw new ConfigError(label + ".bytes must be a non-negative integer");
  }
  if (typeof raw.sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(raw.sha256)) {
    throw new ConfigError(label + ".sha256 must be a 64-character hex digest");
  }
  if (typeof raw.format !== "string" || !SUPPORTED_FORMATS.includes(raw.format)) {
    throw new ConfigError(label + ".format must be one of: " + SUPPORTED_FORMATS.join(", "));
  }
  if (raw.mime !== undefined) {
    if (typeof raw.mime !== "string" || raw.mime !== FORMAT_MIME[raw.format]) {
      throw new ConfigError(label + ".mime must equal " + FORMAT_MIME[raw.format] + " for format " + raw.format);
    }
  }
  for (const key of ["width", "height"]) {
    if (raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isInteger(raw[key]) || raw[key] <= 0)) {
      throw new ConfigError(label + "." + key + " must be a positive integer");
    }
  }
  if (raw.hasAlpha !== undefined && typeof raw.hasAlpha !== "boolean") {
    throw new ConfigError(label + ".hasAlpha must be a boolean");
  }
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.length > 32
      || raw.tags.some((t) => typeof t !== "string" || t.length > 60)) {
      throw new ConfigError(label + ".tags must be an array of at most 32 strings up to 60 chars");
    }
  }
  if (raw.notes !== undefined && (typeof raw.notes !== "string" || raw.notes.length > 500)) {
    throw new ConfigError(label + ".notes must be a string up to 500 chars");
  }

  let buffer;
  try {
    buffer = await readFile(realFile);
  } catch (e) {
    throw new ConfigError(label + ".file cannot be read: " + raw.file + " (" + e.message + ")");
  }
  if (buffer.length !== raw.bytes) {
    throw new ConfigError(label + " byte mismatch for " + raw.file + ": manifest=" + raw.bytes + ", actual=" + buffer.length);
  }
  const actualSha = sha256Hex(buffer);
  if (actualSha !== raw.sha256.toLowerCase()) {
    throw new ConfigError(label + " sha256 mismatch for " + raw.file + ": manifest=" + raw.sha256.toLowerCase() + ", actual=" + actualSha);
  }
  let meta;
  try {
    meta = await sharp(buffer, { failOn: "none" }).metadata();
  } catch (e) {
    throw new ConfigError(label + " cannot read image metadata for " + raw.file + ": " + e.message);
  }
  if (meta.format !== raw.format) {
    throw new ConfigError(label + " format mismatch for " + raw.file + ": manifest=" + raw.format + ", actual=" + meta.format);
  }
  if (!SUPPORTED_FORMATS.includes(meta.format)) {
    throw new ConfigError(label + " unsupported detected format: " + meta.format);
  }
  if ((meta.pages ?? 1) > 1) throw new ConfigError(label + " animated/multi-page images are not supported: " + raw.file);
  if (raw.width !== undefined && raw.width !== meta.width) {
    throw new ConfigError(label + " width mismatch for " + raw.file + ": manifest=" + raw.width + ", actual=" + meta.width);
  }
  if (raw.height !== undefined && raw.height !== meta.height) {
    throw new ConfigError(label + " height mismatch for " + raw.file + ": manifest=" + raw.height + ", actual=" + meta.height);
  }
  const actualAlpha = Boolean(meta.hasAlpha);
  if (raw.hasAlpha !== undefined && raw.hasAlpha !== actualAlpha) {
    throw new ConfigError(label + " hasAlpha mismatch for " + raw.file + ": manifest=" + raw.hasAlpha + ", actual=" + actualAlpha);
  }
  if (meta.format === "png") {
    // Production buildDescriptor requires staticPng(input) and depth === "uchar" for
    // every PNG; otherwise the request leaves the image byte-for-byte untouched. The
    // runner models encodable recipes, so reject such inputs instead of pretending a
    // baseline would encode them.
    const guardReason = pngStaticGuard(buffer);
    if (guardReason) {
      throw new ConfigError(label + " PNG would be passed through unchanged by production buildDescriptor ("
        + guardReason + "): " + raw.file);
    }
    if (meta.depth !== "uchar") {
      throw new ConfigError(label + " PNG depth is " + (meta.depth ?? "unknown")
        + " (production buildDescriptor requires 8-bit uchar and passes other depths through unchanged): " + raw.file);
    }
  }
  if (!meta.width || !meta.height) throw new ConfigError(label + " image has no dimensions: " + raw.file);

  const source = {
    file: unixFile,
    absPath: realFile,
    bytes: buffer.length,
    sha256: actualSha,
    format: meta.format,
    mime: FORMAT_MIME[meta.format],
    width: meta.width,
    height: meta.height,
    hasAlpha: actualAlpha,
    channels: meta.channels ?? null,
    depth: meta.depth ?? null,
    space: meta.space ?? null,
    pages: meta.pages ?? 1,
  };
  return {
    id: raw.id,
    split,
    tags: raw.tags ? raw.tags.slice() : [],
    notes: raw.notes ?? null,
    source,
    declared: {
      file: raw.file,
      mime: raw.mime ?? FORMAT_MIME[raw.format],
      bytes: raw.bytes,
      sha256: raw.sha256.toLowerCase(),
      format: raw.format,
      width: raw.width ?? null,
      height: raw.height ?? null,
      hasAlpha: raw.hasAlpha ?? null,
    },
  };
}

export async function loadManifest(manifestOption, sharp) {
  const manifestPath = resolveLocalPath(manifestOption, "manifest path");
  const manifestDir = path.dirname(manifestPath);
  let manifestStat;
  try {
    manifestStat = await stat(manifestPath);
  } catch {
    throw new ConfigError("manifest not found: " + manifestOption);
  }
  if (!manifestStat.isFile()) throw new ConfigError("manifest is not a file: " + manifestOption);
  let rawText;
  try {
    rawText = await readFile(manifestPath, "utf8");
  } catch (e) {
    throw new ConfigError("cannot read manifest: " + e.message);
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (e) {
    throw new ConfigError("manifest is not valid JSON: " + e.message);
  }
  assertObject(raw, "manifest");
  assertOnlyKeys(raw, ["$schema", "schema", "name", "description", "seed", "thresholds", "samples", "candidates", "tune", "holdout", "notes"], "manifest");
  if (raw.schema !== MANIFEST_SCHEMA) {
    throw new ConfigError("manifest.schema must be \"" + MANIFEST_SCHEMA + "\"");
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "" || raw.name.length > 200) {
    throw new ConfigError("manifest.name must be a non-empty string up to 200 chars");
  }
  if (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > 2000)) {
    throw new ConfigError("manifest.description must be a string up to 2000 chars");
  }
  if (raw.notes !== undefined && (typeof raw.notes !== "string" || raw.notes.length > 2000)) {
    throw new ConfigError("manifest.notes must be a string up to 2000 chars");
  }
  if (raw.seed !== undefined) {
    if (typeof raw.seed !== "number" || !Number.isInteger(raw.seed) || raw.seed < 0 || raw.seed > 0xffffffff) {
      throw new ConfigError("manifest.seed must be an integer in [0, 4294967295]");
    }
  }
  if (!Array.isArray(raw.samples) || raw.samples.length === 0) {
    throw new ConfigError("manifest.samples must be a non-empty array");
  }
  if (raw.samples.length > 10000) throw new ConfigError("manifest.samples is too large (max 10000)");

  const thresholds = resolveThresholds(raw.thresholds);
  const baselines = resolveBaselineDefs();
  const exploratory = resolveExploratoryDefs(raw.candidates, new Set(baselines.map((b) => b.id)));
  const candidates = [...baselines, ...exploratory];

  let realManifestDir;
  try {
    realManifestDir = await realpath(manifestDir);
  } catch (e) {
    throw new ConfigError("cannot resolve manifest directory: " + e.message);
  }

  const rawById = new Map();
  for (let i = 0; i < raw.samples.length; i++) {
    const s = raw.samples[i];
    assertObject(s, "manifest.samples[" + i + "]");
    if (typeof s.id !== "string") throw new ConfigError("manifest.samples[" + i + "].id must be a string");
    if (rawById.has(s.id)) throw new ConfigError("duplicate sample id: " + s.id);
    rawById.set(s.id, i);
  }

  const listSplits = new Map();
  for (const field of ["tune", "holdout"]) {
    if (raw[field] === undefined) continue;
    if (!Array.isArray(raw[field])) throw new ConfigError("manifest." + field + " must be an array of sample ids");
    const seenInList = new Set();
    for (const id of raw[field]) {
      if (typeof id !== "string") throw new ConfigError("manifest." + field + " entries must be sample id strings");
      if (!rawById.has(id)) throw new ConfigError("manifest." + field + " references unknown sample id: " + id);
      if (seenInList.has(id)) throw new ConfigError("manifest." + field + " has duplicate sample id: " + id);
      seenInList.add(id);
      if (listSplits.has(id) && listSplits.get(id) !== field) {
        throw new ConfigError("sample \"" + id + "\" cannot be in both manifest.tune and manifest.holdout");
      }
      listSplits.set(id, field);
    }
  }
  if (raw.tune !== undefined && raw.holdout !== undefined) {
    for (const id of listSplits.keys()) {
      // Each id appears in at most one list because the cross-list duplicate check above throws.
    }
  }

  const samples = [];
  for (let i = 0; i < raw.samples.length; i++) {
    const s = raw.samples[i];
    let explicit = null;
    if (s.split !== undefined) {
      if (s.split !== "tune" && s.split !== "holdout") {
        throw new ConfigError("manifest.samples[" + i + "].split must be \"tune\" or \"holdout\"");
      }
      explicit = s.split;
    }
    if (s.tune !== undefined || s.holdout !== undefined) {
      if (s.tune !== undefined && typeof s.tune !== "boolean") {
        throw new ConfigError("manifest.samples[" + i + "].tune must be a boolean");
      }
      if (s.holdout !== undefined && typeof s.holdout !== "boolean") {
        throw new ConfigError("manifest.samples[" + i + "].holdout must be a boolean");
      }
      const flagTune = s.tune === true;
      const flagHoldout = s.holdout === true;
      if (flagTune === flagHoldout) {
        throw new ConfigError("manifest.samples[" + i + "]: exactly one of tune/holdout must be true when either field is present");
      }
      const fromFlags = flagTune ? "tune" : "holdout";
      if (explicit !== null && explicit !== fromFlags) {
        throw new ConfigError("manifest.samples[" + i + "]: split conflicts with tune/holdout field");
      }
      explicit = explicit ?? fromFlags;
    }
    const fromList = listSplits.get(s.id) ?? null;
    if (explicit !== null && fromList !== null && explicit !== fromList) {
      throw new ConfigError("sample \"" + s.id + "\": split conflicts with manifest.tune/manifest.holdout");
    }
    const split = explicit ?? fromList;
    if (split === null) {
      throw new ConfigError("sample \"" + s.id + "\" must declare split (\"tune\" or \"holdout\") or tune/holdout fields");
    }
    const validated = await validateSample(s, i, manifestDir, realManifestDir, split, sharp);
    validated.features = sampleFeatures(validated.source);
    validateBaselineCoverage(validated, baselines);
    samples.push(validated);
  }

  const manifestHash = sha256Digest(canonicalJson(raw));
  return {
    manifestPath,
    manifestDir,
    raw,
    schema: raw.schema,
    name: raw.name,
    description: raw.description ?? null,
    notes: raw.notes ?? null,
    seed: raw.seed ?? 0,
    seedDeclared: raw.seed !== undefined,
    thresholds,
    thresholdsHash: thresholdsHash(thresholds),
    baselines,
    exploratory,
    candidates,
    manifestHash,
    recipesHash: recipesHash(candidates),
    samples,
  };
}

function validateBaselineCoverage(sample, baselines) {
  const matches = baselines.filter((def) => selectorMatches(def.when, sample.features));
  if (matches.length !== 1) {
    throw new ConfigError(
      "sample \"" + sample.id + "\" matched " + matches.length + " production baseline candidates (expected exactly 1); format="
      + sample.features.format + ", screenshotEligible=" + sample.features.screenshotEligible,
    );
  }
  sample.baselineCandidateId = matches[0].id;
}

export function publicSampleSource(sample) {
  return {
    file: sample.source.file,
    sha256: sample.source.sha256,
    bytes: sample.source.bytes,
    format: sample.source.format,
    mime: sample.source.mime,
    width: sample.source.width,
    height: sample.source.height,
    hasAlpha: sample.source.hasAlpha,
    channels: sample.source.channels,
    depth: sample.source.depth,
    space: sample.source.space,
    bpp: sample.features.bpp,
    screenshotEligible: sample.features.screenshotEligible,
  };
}

export function metadataSummary(meta) {
  return {
    format: meta.format ?? null,
    width: meta.width ?? null,
    height: meta.height ?? null,
    hasAlpha: Boolean(meta.hasAlpha),
    channels: meta.channels ?? null,
    depth: meta.depth ?? null,
    space: meta.space ?? null,
  };
}

export async function readImageMetadata(sharp, buffer) {
  const meta = await sharp(buffer, { failOn: "none" }).metadata();
  return {
    ...metadataSummary(meta),
    mime: FORMAT_MIME[meta.format] ?? null,
    pages: meta.pages ?? 1,
  };
}

export async function encodeRecipe(sharp, def, inputBuffer, sampleSource) {
  const recipe = RECIPES[def.recipe];
  const params = def.params;
  if (recipe.passThrough) {
    return {
      output: inputBuffer,
      passThrough: true,
      format: sampleSource.format,
      mime: sampleSource.mime,
      detail: { passThrough: true, note: "WebP pass-through: input bytes are kept unchanged" },
    };
  }
  const base = () => sharp(inputBuffer, { failOn: "none" });
  const resized = (pipeline) => pipeline.resize({
    width: params.maxEdge,
    height: params.maxEdge,
    fit: "inside",
    withoutEnlargement: true,
  });

  let output;
  let detail;
  if (def.recipe === "jpeg") {
    output = await resized(base().rotate())
      .jpeg({ quality: params.quality, mozjpeg: params.mozjpeg })
      .toBuffer();
    detail = { quality: params.quality, mozjpeg: params.mozjpeg, maxEdge: params.maxEdge };
  } else if (def.recipe === "png-screenshot") {
    let pipeline = base();
    if (params.keepMetadata) pipeline = pipeline.keepMetadata();
    output = await pipeline.png({ compressionLevel: params.compressionLevel }).toBuffer();
    detail = {
      compressionLevel: params.compressionLevel,
      keepMetadata: params.keepMetadata,
      filter: "none",
      resized: false,
    };
  } else if (def.recipe === "png-keep") {
    const pixels = sampleSource.width * sampleSource.height;
    const bpp = pixels > 0 ? sampleSource.bytes / pixels : Infinity;
    // Offline evaluation assumes a request has enough remaining time for the
    // adaptive recipe; production skips it when remaining < pngAdaptiveMinRemainingMs.
    const remainingMs = Infinity;
    const adaptive = params.pngAdaptiveFiltering !== false
      && !sampleSource.hasAlpha
      && Number.isFinite(pixels)
      && pixels <= params.pngAdaptiveMaxPixels
      && bpp > params.bppScreenshotMax
      && Number.isFinite(params.pngAdaptiveMinRemainingMs)
      && remainingMs >= params.pngAdaptiveMinRemainingMs;
    const pngOptions = { compressionLevel: params.compressionLevel };
    if (adaptive) pngOptions.adaptiveFiltering = true;
    output = await resized(base().rotate()).png(pngOptions).toBuffer();
    detail = {
      compressionLevel: params.compressionLevel,
      maxEdge: params.maxEdge,
      adaptiveFiltering: adaptive,
      filter: adaptive ? "adaptive" : "none",
      assumedRemainingMs: "infinity (offline)",
      pixels,
      bpp: roundNumber(bpp, 6),
    };
  } else if (def.recipe === "webp") {
    output = await resized(base().rotate())
      .webp({ quality: params.quality, effort: params.effort, alphaQuality: params.alphaQuality })
      .toBuffer();
    detail = {
      quality: params.quality,
      effort: params.effort,
      alphaQuality: params.alphaQuality,
      maxEdge: params.maxEdge,
    };
  } else if (def.recipe === "png-palette") {
    output = await resized(base().rotate())
      .png({
        compressionLevel: params.compressionLevel,
        palette: true,
        colours: params.colours,
        quality: params.quality,
        effort: params.effort,
        dither: params.dither,
      })
      .toBuffer();
    detail = {
      colours: params.colours,
      quality: params.quality,
      effort: params.effort,
      dither: params.dither,
      compressionLevel: params.compressionLevel,
      maxEdge: params.maxEdge,
    };
  } else {
    throw new Error("unhandled recipe: " + def.recipe);
  }
  return {
    output,
    passThrough: false,
    format: recipe.expectedFormat,
    mime: recipe.expectedMime,
    detail,
  };
}

async function decodeRgba(sharp, buffer, target) {
  let pipeline = sharp(buffer, { failOn: "none" });
  if (target) {
    pipeline = pipeline.rotate().resize({ width: target.width, height: target.height, fit: "fill" });
  } else {
    pipeline = pipeline.rotate();
  }
  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) {
    throw new Error("expected 4 decoded channels, got " + info.channels);
  }
  return { data, width: info.width, height: info.height, channels: info.channels };
}

// Per-sample pixel context caches the decoded original and any resized-for-
// comparison variants so candidate comparisons stay cheap.
export async function createPixelContext(sharp, originalBuffer, originalSource) {
  let baseRaw = null;
  let baseError = null;
  const resized = new Map();
  async function getBase() {
    if (baseRaw || baseError) return baseRaw;
    try {
      baseRaw = await decodeRgba(sharp, originalBuffer, null);
    } catch (e) {
      baseError = e;
    }
    return baseRaw;
  }
  async function getResized(target) {
    const key = target.width + "x" + target.height;
    if (!resized.has(key)) {
      try {
        resized.set(key, { raw: await decodeRgba(sharp, originalBuffer, target), error: null });
      } catch (e) {
        resized.set(key, { raw: null, error: e });
      }
    }
    return resized.get(key);
  }
  const originalAlpha = Boolean(originalSource.hasAlpha);
  return {
    async compare(effectiveBuffer, effectiveMeta, isOriginal) {
      const presentOutput = Boolean(effectiveMeta.hasAlpha);
      if (isOriginal) {
        return {
          comparable: true,
          resizedForComparison: false,
          exact: true,
          mae: 0,
          psnrDb: null,
          maxAbsDiff: 0,
          alpha: {
            presentOriginal: originalAlpha,
            presentOutput: originalAlpha,
            preserved: true,
            lost: false,
            mae: 0,
            maxAbsDiff: 0,
          },
        };
      }
      let rawOut;
      try {
        rawOut = await decodeRgba(sharp, effectiveBuffer, null);
      } catch (e) {
        return {
          comparable: false,
          error: "cannot decode effective output: " + sanitizeText(e?.message ?? e, 160),
          resizedForComparison: false,
          exact: false,
          mae: null,
          psnrDb: null,
          maxAbsDiff: null,
          alpha: {
            presentOriginal: originalAlpha,
            presentOutput,
            preserved: !originalAlpha || presentOutput,
            lost: originalAlpha && !presentOutput,
            mae: null,
            maxAbsDiff: null,
          },
        };
      }
      const base = await getBase();
      let rawOrig = base;
      let resizedForComparison = false;
      let decodeError = baseError;
      if (rawOrig && (rawOrig.width !== rawOut.width || rawOrig.height !== rawOut.height)) {
        const variant = await getResized({ width: rawOut.width, height: rawOut.height });
        rawOrig = variant.raw;
        decodeError = variant.error;
        resizedForComparison = true;
      }
      if (!rawOrig) {
        return {
          comparable: false,
          error: "cannot decode original for comparison: " + sanitizeText(decodeError?.message ?? decodeError, 160),
          resizedForComparison,
          exact: false,
          mae: null,
          psnrDb: null,
          maxAbsDiff: null,
          alpha: {
            presentOriginal: originalAlpha,
            presentOutput,
            preserved: !originalAlpha || presentOutput,
            lost: originalAlpha && !presentOutput,
            mae: null,
            maxAbsDiff: null,
          },
        };
      }
      if (rawOrig.data.length !== rawOut.data.length) {
        return {
          comparable: false,
          error: "decoded pixel buffers differ in length",
          resizedForComparison,
          exact: false,
          mae: null,
          psnrDb: null,
          maxAbsDiff: null,
          alpha: {
            presentOriginal: originalAlpha,
            presentOutput,
            preserved: !originalAlpha || presentOutput,
            lost: originalAlpha && !presentOutput,
            mae: null,
            maxAbsDiff: null,
          },
        };
      }
      const pixels = rawOut.width * rawOut.height;
      const a = rawOrig.data;
      const b = rawOut.data;
      let sum = 0;
      let sumSq = 0;
      let maxDiff = 0;
      let alphaSum = 0;
      let alphaMax = 0;
      for (let i = 0; i < b.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(a[i + c] - b[i + c]);
          sum += d;
          sumSq += d * d;
          if (d > maxDiff) maxDiff = d;
        }
        const da = Math.abs(a[i + 3] - b[i + 3]);
        alphaSum += da;
        if (da > alphaMax) alphaMax = da;
      }
      const rgbCount = pixels * 3;
      const mse = rgbCount > 0 ? sumSq / rgbCount : 0;
      const psnrDb = mse === 0 ? null : 10 * Math.log10((255 * 255) / mse);
      const exact = maxDiff === 0 && alphaMax === 0;
      const preserved = !originalAlpha || presentOutput;
      return {
        comparable: true,
        resizedForComparison,
        exact,
        mae: roundNumber(sum / Math.max(1, rgbCount), 4),
        psnrDb: psnrDb === null ? null : roundNumber(psnrDb, 3),
        maxAbsDiff: maxDiff,
        alpha: {
          presentOriginal: originalAlpha,
          presentOutput,
          preserved,
          lost: originalAlpha && !presentOutput,
          mae: roundNumber(alphaSum / Math.max(1, pixels), 4),
          maxAbsDiff: alphaMax,
        },
      };
    },
  };
}
