#!/usr/bin/env node
// Deterministically generates the small offline synthetic fixture used by the
// image quality framework smoke run. These are synthetic patterns only; no real
// user images are read or written, and no network is used.
import sharp from "sharp";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_THRESHOLDS, MANIFEST_SCHEMA, sha256Hex } from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.join(HERE, "fixtures");
const DEFAULT_SEED = 20261227;

function usage() {
  return [
    "Usage: node scripts/image-quality/make-fixtures.mjs [--out-dir <dir>] [--seed <n>]",
    "",
    "Generates deterministic synthetic samples plus manifest.json (baseline + exploratory",
    "candidates) and smoke.manifest.json (baseline-only) under --out-dir.",
    "Default out-dir: scripts/image-quality/fixtures; default seed: " + DEFAULT_SEED,
  ].join("\n");
}

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT, seed: DEFAULT_SEED, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out-dir") {
      const v = argv[++i];
      if (!v) throw new Error("--out-dir requires a value");
      args.outDir = path.resolve(process.cwd(), v);
    } else if (a === "--seed") {
      const v = argv[++i];
      if (v === undefined || !/^[0-9]+$/.test(String(v))) throw new Error("--seed must be an integer in [0, 4294967295]");
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error("--seed must be an integer in [0, 4294967295]");
      args.seed = n;
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      throw new Error("unknown argument: " + a);
    }
  }
  return args;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function makeJpegRaw(seed, width, height) {
  const random = rng(seed);
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const grad = (x / width) * 120 + (y / height) * 90;
      const noise = (random() - 0.5) * 70;
      let v = grad + noise;
      if (x > width * 0.12 && x < width * 0.44 && y > height * 0.2 && y < height * 0.62) v += 45;
      if ((x - width * 0.7) ** 2 + (y - height * 0.5) ** 2 < (width * 0.14) ** 2) v -= 50;
      raw[i] = clampByte(v + 20);
      raw[i + 1] = clampByte(v + (x > width / 2 ? 15 : -10));
      raw[i + 2] = clampByte(160 - y * 0.25 + noise * 0.6);
    }
  }
  return raw;
}

function makeScreenshotRaw(seed, width, height) {
  const raw = Buffer.alloc(width * height * 3);
  // Keep the synthetic screenshot flat and low-density (no per-pixel random
  // noise) so it stays screenshot-eligible at <= 0.5 bytes per pixel while
  // still exercising filter-none, palette PNG and WebP exploration.
  const n = () => 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      let R = 230 - x * 0.06 + Math.sin(x / 40) * 8 + n();
      let G = 234 - y * 0.05 + Math.cos(y / 35) * 7 + n();
      let B = 240 - x * 0.02 + Math.sin((x + y) / 60) * 6 + n();
      if (y < height * 0.107) {
        R = 36 + x * 0.08 + n();
        G = 86 + n();
        B = 150 + y * 0.5 + n();
      }
      if (x > width * 0.042 && x < width * 0.469 && y > height * 0.173 && y < height * 0.85) {
        R = 247 + n();
        G = 248 + n();
        B = 250 + n();
      }
      if (x > width * 0.531 && x < width * 0.954 && y > height * 0.173 && y < height * 0.483) {
        const t = (y - height * 0.173) / (height * 0.31);
        R = 252 - t * 90 + n();
        G = 150 + t * 70 + n();
        B = 90 + t * 90 + n();
      }
      if (x > width * 0.531 && x < width * 0.954 && y > height * 0.55 && y < height * 0.883) {
        const t = (x - width * 0.531) / (width * 0.423);
        R = 100 + t * 100 + n();
        G = 175 - t * 30 + n();
        B = 225 - t * 80 + n();
      }
      if (y > height * 0.03 && y < height * 0.073
        && ((x > width * 0.063 && x < width * 0.25) || (x > width * 0.292 && x < width * 0.542) || (x > width * 0.583 && x < width * 0.729))
        && ((x + y) % 4 < 2)) {
        R = 245;
        G = 245;
        B = 245;
      }
      if (y > height * 0.233 && y < height * 0.783 && ((y % 14) < 7)
        && x > width * 0.067 && x < Math.min(width * 0.437, width * 0.125 + ((y * 7) % (width * 0.292)))) {
        R = 55;
        G = 60;
        B = 70;
      }
      if (y > height * 0.6 && y < height * 0.85 && ((y % 11) < 5)
        && x > width * 0.558 && x < Math.min(width * 0.927, width * 0.667 + ((y * 5) % (width * 0.229)))) {
        R = 40;
        G = 55;
        B = 75;
      }
      raw[i] = clampByte(R);
      raw[i + 1] = clampByte(G);
      raw[i + 2] = clampByte(B);
    }
  }
  return raw;
}

function makePhotoPngRaw(seed, width, height) {
  const random = rng(seed);
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const n = () => (random() - 0.5) * 14;
      const sky = y < height * 0.55;
      let R;
      let G;
      let B;
      if (sky) {
        R = 120 + (y / height) * 120 + Math.sin(x / 25) * 12 + n();
        G = 170 + (y / height) * 60 + Math.cos(x / 18) * 10 + n();
        B = 235 - (y / height) * 40 + n();
      } else {
        R = 60 + ((x * 3 + y * 5) % 80) * 0.6 + Math.sin(x / 17) * 15 + n();
        G = 130 + ((x + y) % 50) * 0.8 + Math.cos(y / 14) * 12 + n();
        B = 70 + Math.sin((x + y) / 22) * 20 + n();
      }
      raw[i] = clampByte(R);
      raw[i + 1] = clampByte(G);
      raw[i + 2] = clampByte(B);
    }
  }
  return raw;
}

function makeIconAlphaRaw(seed, width, height) {
  const random = rng(seed);
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dx = (x - width / 2) / (width * 0.36);
      const dy = (y - height / 2) / (height * 0.36);
      const d = Math.sqrt(dx * dx + dy * dy);
      const edge = d < 0.88 ? 255 : d < 1 ? Math.round(((1 - d) / 0.12) * 255) : 0;
      const n = (random() - 0.5) * 10;
      raw[i] = clampByte(50 + (x / width) * 150 + Math.sin(y / 12) * 15 + n);
      raw[i + 1] = clampByte(120 + (y / height) * 100 + Math.cos(x / 15) * 15 + n);
      raw[i + 2] = clampByte(210 - (x / width) * 80 + Math.sin((x + y) / 20) * 15 + n);
      raw[i + 3] = edge;
    }
  }
  return raw;
}

const SAMPLE_SPECS = [
  {
    id: "jpeg-photo-tune",
    file: "samples/jpeg-photo-tune.jpg",
    split: "tune",
    tags: ["synthetic", "photo", "jpeg"],
    build: async (seed) => {
      const width = 320;
      const height = 240;
      return sharp(makeJpegRaw(seed + 101, width, height), { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 90 }).toBuffer();
    },
  },
  {
    id: "jpeg-photo-holdout",
    file: "samples/jpeg-photo-holdout.jpg",
    split: "holdout",
    tags: ["synthetic", "photo", "jpeg"],
    build: async (seed) => {
      const width = 300;
      const height = 225;
      return sharp(makeJpegRaw(seed + 102, width, height), { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 90 }).toBuffer();
    },
  },
  {
    id: "screenshot-ui-tune",
    file: "samples/screenshot-ui-tune.png",
    split: "tune",
    tags: ["synthetic", "screenshot", "png"],
    build: async (seed) => {
      const width = 480;
      const height = 300;
      return sharp(makeScreenshotRaw(seed + 201, width, height), { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 9 }).toBuffer();
    },
  },
  {
    id: "screenshot-ui-holdout",
    file: "samples/screenshot-ui-holdout.png",
    split: "holdout",
    tags: ["synthetic", "screenshot", "png"],
    build: async (seed) => {
      const width = 440;
      const height = 280;
      return sharp(makeScreenshotRaw(seed + 202, width, height), { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 9 }).toBuffer();
    },
  },
  {
    id: "photo-png-tune",
    file: "samples/photo-png-tune.png",
    split: "tune",
    tags: ["synthetic", "photo-like", "opaque", "png"],
    build: async (seed) => {
      const width = 160;
      const height = 120;
      return sharp(makePhotoPngRaw(seed + 301, width, height), { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 6 }).toBuffer();
    },
  },
  {
    id: "photo-png-holdout",
    file: "samples/photo-png-holdout.png",
    split: "holdout",
    tags: ["synthetic", "photo-like", "opaque", "png"],
    build: async (seed) => {
      const width = 180;
      const height = 132;
      return sharp(makePhotoPngRaw(seed + 302, width, height), { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 6 }).toBuffer();
    },
  },
  {
    id: "icon-alpha-tune",
    file: "samples/icon-alpha-tune.png",
    split: "tune",
    tags: ["synthetic", "icon", "alpha", "png"],
    build: async (seed) => {
      const width = 96;
      const height = 96;
      return sharp(makeIconAlphaRaw(seed + 401, width, height), { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 0 }).toBuffer();
    },
  },
  {
    id: "icon-alpha-holdout",
    file: "samples/icon-alpha-holdout.png",
    split: "holdout",
    tags: ["synthetic", "icon", "alpha", "png"],
    build: async (seed) => {
      const width = 88;
      const height = 88;
      return sharp(makeIconAlphaRaw(seed + 402, width, height), { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 0 }).toBuffer();
    },
  },
  {
    id: "webp-source-tune",
    file: "samples/webp-source-tune.webp",
    split: "tune",
    tags: ["synthetic", "photo", "webp"],
    build: async (seed) => {
      const width = 240;
      const height = 180;
      return sharp(makeJpegRaw(seed + 501, width, height), { raw: { width, height, channels: 3 } })
        .webp({ quality: 80 }).toBuffer();
    },
  },
  {
    id: "webp-source-holdout",
    file: "samples/webp-source-holdout.webp",
    split: "holdout",
    tags: ["synthetic", "photo", "webp"],
    build: async (seed) => {
      const width = 220;
      const height = 168;
      return sharp(makeJpegRaw(seed + 502, width, height), { raw: { width, height, channels: 3 } })
        .webp({ quality: 80 }).toBuffer();
    },
  },
];

const MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  await mkdir(path.join(args.outDir, "samples"), { recursive: true });
  const samples = [];
  const tuneIds = [];
  const holdoutIds = [];
  for (const spec of SAMPLE_SPECS) {
    const buffer = await spec.build(args.seed);
    const meta = await sharp(buffer, { failOn: "none" }).metadata();
    const outPath = path.join(args.outDir, ...spec.file.split("/"));
    await writeFile(outPath, buffer);
    const sample = {
      id: spec.id,
      file: spec.file,
      mime: MIME[meta.format],
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      format: meta.format,
      width: meta.width,
      height: meta.height,
      hasAlpha: Boolean(meta.hasAlpha),
      split: spec.split,
      tags: spec.tags,
    };
    samples.push(sample);
    (spec.split === "tune" ? tuneIds : holdoutIds).push(spec.id);
    console.log(spec.id.padEnd(24) + " " + String(buffer.length).padStart(7) + " B  "
      + meta.format + " " + meta.width + "x" + meta.height + (meta.hasAlpha ? " alpha" : ""));
  }
  const baseManifest = {
    schema: MANIFEST_SCHEMA,
    description: "Offline synthetic fixture for the development-only image quality framework. No real user images.",
    seed: args.seed,
    thresholds: { ...DEFAULT_THRESHOLDS },
    tune: tuneIds,
    holdout: holdoutIds,
    samples,
  };
  const fullManifest = {
    ...baseManifest,
    name: "synthetic-image-quality-fixture",
    description: baseManifest.description + " Includes exploratory candidates (lossy candidates are INCONCLUSIVE without an adapter).",
    candidates: ["jpeg-q78", "webp-q80-optin", "png-palette-optin"],
  };
  const smokeManifest = {
    ...baseManifest,
    name: "synthetic-baseline-smoke",
    description: baseManifest.description + " Baseline-only smoke manifest (no exploratory candidates).",
    candidates: [],
  };
  await writeFile(path.join(args.outDir, "manifest.json"), JSON.stringify(fullManifest, null, 2) + "\n", "utf8");
  await writeFile(path.join(args.outDir, "smoke.manifest.json"), JSON.stringify(smokeManifest, null, 2) + "\n", "utf8");
  console.log("wrote " + path.join(args.outDir, "manifest.json"));
  console.log("wrote " + path.join(args.outDir, "smoke.manifest.json"));
}

await main();
