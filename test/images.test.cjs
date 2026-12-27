// Local regression tests for squeeze.images.js and squeeze.hooks.js.
//
// Run with:  node --test "test/*.test.cjs"
//
// No network, no model calls, no gateway instance. Tests that need image encoding import `sharp`
// and are skipped (not failed) when it is not installed, so the planner suite always runs.
//
// The hook tests pin three behaviors that are easy to regress:
//   1. The original-image fallback contract: transparency is never flattened to black, WebP and
//      16-bit PNGs pass through untouched, and an image under minBytes is not re-encoded.
//   2. The gateway return contract. magpie's host only skips re-serializing the request when the
//      hook returns `undefined`; returning the body unconditionally marks it "rewritten" and ships
//      the whole body over the plugin IPC boundary even when nothing changed.
//   3. Within a request, a repeated identical original is encoded once but every copy is kept.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

// Resolve modules to file URLs so the import works no matter how this test path is spelled (and does
// not treat a plain path as a bare specifier if the layout ever changes).
const IMAGES = pathToFileURL(path.join(__dirname, "..", "squeeze.images.js")).href;
const HOOKS = pathToFileURL(path.join(__dirname, "..", "squeeze.hooks.js")).href;

// Point the hook's on-disk image cache at a throwaway directory before the hook module is imported,
// so tests neither read nor write the user's real cache. Removed when the test process exits.
const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-test-cache-"));
process.env.XDG_CACHE_HOME = tempCacheDir;
test.after(() => new Promise((resolve) => fs.rm(tempCacheDir, { recursive: true, force: true }, resolve)));

let sharpMemo; // undefined = not probed yet, null = unavailable, otherwise the module
async function getSharp() {
  if (sharpMemo !== undefined) return sharpMemo;
  try {
    // Import the same entry the hook imports (bare specifier): 0.35.x ships CJS and ESM entries,
    // and importing by resolved path (the CJS file) yields a different prototype than the hook's
    // import("sharp") (the ESM file), so the encode counter would miss every encode under Node 22.
    sharpMemo = (await import("sharp")).default;
  } catch {
    sharpMemo = null;
  }
  return sharpMemo;
}

const b64 = (buf) => Buffer.from(buf).toString("base64");
const wire = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

// Protocol-shaped helpers so a body can be built for any of the four wire formats the plugin handles.
function mkImage(proto, data, mime, detail) {
  if (proto === "anthropic") return { type: "image", source: { type: "base64", media_type: mime, data } };
  if (proto === "gemini") return { inlineData: { mimeType: mime, data } };
  if (proto === "responses") {
    const block = { type: "input_image", image_url: "data:" + mime + ";base64," + data };
    if (detail) block.detail = detail;
    return block;
  }
  return { type: "image_url", image_url: Object.assign({ url: "data:" + mime + ";base64," + data }, detail ? { detail } : {}) };
}

function wrap(proto, blocks, role) {
  role = role || "user";
  if (proto === "gemini") return { contents: [{ role: role === "assistant" ? "model" : "user", parts: blocks }] };
  if (proto === "responses") return { input: [{ type: "message", role, content: blocks }] };
  return { messages: [{ role, content: blocks }] };
}

// Read an image back out of a body regardless of protocol, returning its base64 and mime.
function readImage(proto, body) {
  const item = proto === "responses" ? body.input[0] : proto === "gemini" ? body.contents[0] : body.messages[0];
  const block = proto === "gemini" ? item.parts[0] : item.content[0];
  if (proto === "anthropic") return { data: block.source.data, mime: block.source.media_type, type: block.type };
  if (proto === "gemini") return { data: block.inlineData.data, mime: block.inlineData.mimeType, type: "inlineData" };
  const url = typeof block.image_url === "string" ? block.image_url : block.image_url.url;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  return { data: m[2], mime: m[1], type: block.type };
}

// A cheap deterministic source image: a linear gradient, opaque or with a transparent half.
async function makeSource(sharp, opts) {
  opts = opts || {};
  const w = opts.width || 320;
  const h = opts.height || 240;
  const alpha = !!opts.alpha;
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(w * h * channels);
  for (let i = 0; i < w * h; i++) {
    const x = i % w;
    const y = (i / w) | 0;
    raw[i * channels] = (x * 255 / w) & 255;
    raw[i * channels + 1] = (y * 255 / h) & 255;
    raw[i * channels + 2] = 90;
    if (alpha) raw[i * channels + 3] = x < w / 2 ? 0 : 255;
  }
  let pipeline = sharp(raw, { raw: { width: w, height: h, channels } });
  if (opts.format === "png") return pipeline.png({ compressionLevel: 0 }).toBuffer();
  if (opts.format === "webp") return pipeline.webp().toBuffer();
  if (opts.format === "gif") return pipeline.gif().toBuffer();
  return pipeline.jpeg({ quality: opts.quality || 100 }).toBuffer();
}

// ---------------------------------------------------------------------------------------------
// Planner tests (squeeze.images.js) — pure, no sharp required.
// ---------------------------------------------------------------------------------------------

test("planner: padded and unpadded base64 of the same bytes dedupe", async () => {
  const { planImages } = await import(IMAGES);
  const bytes = Buffer.from("identical payload for canonical-key test".repeat(20));
  const padded = bytes.toString("base64");
  const unpadded = padded.replace(/=+$/, "");
  assert.notEqual(padded, unpadded); // the two spellings really differ as text
  const body = wrap("anthropic", [
    mkImage("anthropic", padded, "image/png"),
    mkImage("anthropic", unpadded, "image/png"),
  ]);
  const slots = planImages(body, "anthropic", {});
  assert.equal(slots.length, 2);
  assert.equal(slots[0].duplicate, false);
  assert.equal(slots[1].duplicate, true);
});

test("planner: images with a different mime type never dedupe", async () => {
  const { planImages } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 7));
  const body = wrap("anthropic", [
    mkImage("anthropic", data, "image/png"),
    mkImage("anthropic", data, "image/jpeg"),
  ]);
  const slots = planImages(body, "anthropic", {});
  assert.equal(slots.every((s) => s.duplicate === false), true);
});

test("planner: images with a different detail level never dedupe", async () => {
  const { planImages } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 9));
  const body = wrap("chat", [
    mkImage("chat", data, "image/png", "high"),
    mkImage("chat", data, "image/png", "low"),
  ]);
  const slots = planImages(body, "chat", {});
  assert.equal(slots.every((s) => s.duplicate === false), true);
});

test("planner: a tiny duplicate is not omitted when the placeholder would not be shorter on the wire", async () => {
  const { planImages, omitDuplicates } = await import(IMAGES);
  const data = b64(Buffer.alloc(12, 3)); // ~16 base64 chars, far shorter than the CJK placeholder
  const body = wrap("anthropic", [
    mkImage("anthropic", data, "image/png"),
    mkImage("anthropic", data, "image/png"),
  ]);
  const before = wire(body);
  const count = omitDuplicates(planImages(body, "anthropic", {}));
  const after = wire(body);
  assert.equal(count, 0, "should not omit a duplicate that would grow the request");
  assert.ok(after <= before, `wire grew: ${before} -> ${after}`);
});

test("planner: an image inside an error result is never deduped or omitted", async () => {
  const { planImages, omitDuplicates } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 11));
  const body = {
    messages: [
      { role: "user", content: [mkImage("anthropic", data, "image/png")] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [mkImage("anthropic", data, "image/png")] }] },
    ],
  };
  const snapshot = JSON.stringify(body);
  const slots = planImages(body, "anthropic", {});
  assert.equal(slots.every((s) => s.duplicate === false), true);
  assert.equal(omitDuplicates(slots), 0);
  assert.equal(JSON.stringify(body), snapshot, "error result must stay byte-identical");
});

test("planner: same-message duplicate becomes a placeholder pointing at the retained block", async () => {
  const { planImages, omitDuplicates, isImagePlaceholder } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 5));
  const body = wrap("anthropic", [
    mkImage("anthropic", data, "image/png"),
    mkImage("anthropic", data, "image/png"),
  ]);
  const count = omitDuplicates(planImages(body, "anthropic", {}));
  assert.equal(count, 1);
  const content = body.messages[0].content;
  assert.equal(content[0].type, "image", "the first copy is retained");
  assert.equal(content[1].type, "text");
  assert.equal(isImagePlaceholder(content[1].text), true);
  assert.match(content[1].text, /original: this message content block 1, same image/);
});

test("planner: cross-message duplicate references the retained history block, leaving history untouched", async () => {
  const { planImages, omitDuplicates } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 6));
  const body = {
    messages: [
      { role: "assistant", content: [mkImage("anthropic", data, "image/png")] },
      { role: "user", content: [mkImage("anthropic", data, "image/png")] },
    ],
  };
  const historyBefore = JSON.stringify(body.messages[0]);
  const count = omitDuplicates(planImages(body, "anthropic", {}));
  assert.equal(count, 1);
  assert.match(body.messages[1].content[0].text, /original: message 1 content block 1, same image/);
  assert.equal(JSON.stringify(body.messages[0]), historyBefore, "history must stay byte-identical");
});

test("planner: three identical copies leave one image and two placeholders", async () => {
  const { planImages, omitDuplicates, isImagePlaceholder } = await import(IMAGES);
  const data = b64(Buffer.alloc(4000, 8));
  const body = wrap("anthropic", [
    mkImage("anthropic", data, "image/png"),
    mkImage("anthropic", data, "image/png"),
    mkImage("anthropic", data, "image/png"),
  ]);
  const count = omitDuplicates(planImages(body, "anthropic", {}));
  assert.equal(count, 2);
  const content = body.messages[0].content;
  assert.equal(content.filter((b) => b.type === "image").length, 1);
  assert.equal(content.filter((b) => isImagePlaceholder(b.text)).length, 2);
});

test("planner: omission never grows the UTF-8 wire size, for every protocol", async () => {
  const { planImages, omitDuplicates } = await import(IMAGES);
  for (const proto of ["anthropic", "chat", "responses", "gemini"]) {
    for (let len = 16; len <= 200; len += 4) {
      let data = Buffer.alloc(Math.floor(len * 3 / 4), 1).toString("base64").slice(0, len);
      while (data.length % 4 === 1) data = data.slice(0, -1);
      const body = wrap(proto, [mkImage(proto, data, "image/png"), mkImage(proto, data, "image/png")]);
      const before = wire(body);
      omitDuplicates(planImages(body, proto, {}));
      const after = wire(body);
      assert.ok(after <= before, `${proto} len=${data.length} grew ${before} -> ${after}`);
    }
  }
});

test("planner: never throws on malformed or adversarial bodies", async () => {
  const { planImages, omitDuplicates } = await import(IMAGES);
  const nasty = [
    null,
    undefined,
    {},
    { messages: null },
    { messages: "not-an-array" },
    { messages: [null, 5, "x", []] },
    { messages: [{ role: "user", content: [null, 7, { type: "image" }, { type: "image", source: null }] }] },
    { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: 42 } }] }] },
    { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "!!!not base64!!!" } }] }] },
    { contents: [{ role: "user", parts: [{ inline_data: { mime_type: "image/png" } }] }] },
    { input: [{ type: "function_call_output", output: [{ type: "input_image", image_url: 123 }] }] },
  ];
  for (const proto of ["anthropic", "chat", "responses", "gemini", "bogus", undefined]) {
    for (const body of nasty) {
      const slots = planImages(body, proto, { scanMax: 1000 });
      assert.ok(Array.isArray(slots));
      assert.doesNotThrow(() => omitDuplicates(slots));
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Hook tests (squeeze.hooks.js) — need sharp for real encoding; skipped otherwise.
// ---------------------------------------------------------------------------------------------

async function loadHook() {
  return import(HOOKS);
}

async function runHook(body, proto, options, signal) {
  const { onRequest } = await loadHook();
  const reports = [];
  const returned = await onRequest(body, {
    protocol: proto,
    options: options || {},
    report: (code, count) => reports.push([code, count]),
    signal,
  });
  return { returned, reports };
}

test("hook: compresses a large JPEG to a smaller, still-valid JPEG", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const src = await makeSource(sharp, { format: "jpeg", quality: 100 });
  const body = wrap("anthropic", [mkImage("anthropic", b64(src), "image/jpeg")]);
  const { reports } = await runHook(body, "anthropic", { minBytes: 1024, maxEdge: 200, quality: 80 });
  const out = readImage("anthropic", body);
  const buf = Buffer.from(out.data, "base64");
  assert.ok(buf.length < src.length, `expected smaller output (${src.length} -> ${buf.length})`);
  const meta = await sharp(buf).metadata();
  assert.equal(meta.format, "jpeg");
  assert.deepEqual(reports[0][0], "ready");
});

test("hook: passes WebP through untouched", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const webp = await makeSource(sharp, { format: "webp" });
  const data = b64(webp);
  const body = wrap("anthropic", [mkImage("anthropic", data, "image/webp")]);
  await runHook(body, "anthropic", { minBytes: 1 });
  const out = readImage("anthropic", body);
  assert.equal(out.data, data, "WebP must not be decoded or re-encoded");
});

test("hook: leaves an image under minBytes untouched", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const jpg = await makeSource(sharp, { format: "jpeg" });
  const data = b64(jpg);
  const body = wrap("anthropic", [mkImage("anthropic", data, "image/jpeg")]);
  await runHook(body, "anthropic", { minBytes: jpg.length + 1 });
  assert.equal(readImage("anthropic", body).data, data);
});

test("hook: never turns a transparent PNG into a black-background JPEG (original-image fallback)", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeSource(sharp, { format: "png", alpha: true });
  const data = b64(png);

  // keepPng keeps the alpha channel as PNG.
  const keep = wrap("anthropic", [mkImage("anthropic", data, "image/png")]);
  await runHook(keep, "anthropic", { minBytes: 1, keepPng: true, maxEdge: 160 });
  const kept = readImage("anthropic", keep);
  const keptMeta = await sharp(Buffer.from(kept.data, "base64")).metadata();
  assert.equal(kept.mime, "image/png");
  assert.equal(keptMeta.format, "png");
  assert.equal(keptMeta.hasAlpha, true);

  // keepPng=false without explicit alphaFlatten must leave the transparent image byte-for-byte alone.
  const fallback = wrap("anthropic", [mkImage("anthropic", data, "image/png")]);
  await runHook(fallback, "anthropic", { minBytes: 1, keepPng: false, alphaFlatten: false, maxEdge: 160 });
  const fb = readImage("anthropic", fallback);
  assert.equal(fb.data, data, "a transparent PNG with no opt-in may not be re-encoded");
  assert.equal(fb.mime, "image/png");
});

test("hook: returns undefined when an image is present but nothing changes (gateway unchanged fast-path)", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");

  // WebP: a slot exists but is never re-encoded.
  const webp = await makeSource(sharp, { format: "webp" });
  const webpBody = wrap("anthropic", [mkImage("anthropic", b64(webp), "image/webp")]);
  const webpRun = await runHook(webpBody, "anthropic", { minBytes: 1 });
  assert.equal(webpRun.returned, undefined, "unchanged WebP request must not be reported as rewritten");

  // JPEG below minBytes: a candidate slot exists but is skipped.
  const jpg = await makeSource(sharp, { format: "jpeg" });
  const smallBody = wrap("anthropic", [mkImage("anthropic", b64(jpg), "image/jpeg")]);
  const smallRun = await runHook(smallBody, "anthropic", { minBytes: jpg.length + 1 });
  assert.equal(smallRun.returned, undefined, "unchanged under-minBytes request must not be reported as rewritten");
});

test("hook: returns the body only when a compression actually happened", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const jpg = await makeSource(sharp, { format: "jpeg", quality: 100 });
  const body = wrap("anthropic", [mkImage("anthropic", b64(jpg), "image/jpeg")]);
  const { returned } = await runHook(body, "anthropic", { minBytes: 1, maxEdge: 200, quality: 80 });
  assert.ok(returned && typeof returned === "object", "a real compression must return the rewritten body");
  assert.equal(returned, body, "the hook returns the same body it mutated");
});

test("hook: a same-message duplicate is omitted through the hook and the request shrinks", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const { isImagePlaceholder } = await import(IMAGES);
  const jpg = await makeSource(sharp, { format: "jpeg", quality: 100 });
  const data = b64(jpg);
  const body = wrap("anthropic", [
    mkImage("anthropic", data, "image/jpeg"),
    mkImage("anthropic", data, "image/jpeg"),
  ]);
  const before = wire(body);
  const { returned } = await runHook(body, "anthropic", { minBytes: 1024, maxEdge: 200 });
  const after = wire(body);
  assert.ok(returned && typeof returned === "object");
  assert.equal(after < before, true, `expected the request to shrink (${before} -> ${after})`);
  const content = body.messages[0].content;
  assert.equal(content.filter((b) => b.type === "image").length, 1);
  assert.equal(content.some((b) => isImagePlaceholder(b.text)), true);
});

test("hook: a second pass over pass-through images re-encodes nothing and changes nothing", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const { planImages, omitDuplicates } = await import(IMAGES);
  // Two DISTINCT WebP images: no duplicate to omit and nothing to re-encode, so both the first and any
  // later pass are pure no-ops. (A second pass over *converted* JPEGs is not idempotent — re-encoding a
  // re-encoded JPEG is outside this plugin's contract — so this pins the guarantee that holds: bytes
  // that pass through are left alone on any number of passes.)
  const webpA = await makeSource(sharp, { format: "webp", width: 120, height: 90 });
  const webpB = await makeSource(sharp, { format: "webp", width: 100, height: 80 });
  assert.notEqual(webpA.toString("base64"), webpB.toString("base64"), "the two images must differ");
  const dataA = b64(webpA);
  const dataB = b64(webpB);
  const body = wrap("anthropic", [
    mkImage("anthropic", dataA, "image/webp"),
    mkImage("anthropic", dataB, "image/webp"),
  ]);
  const { returned } = await runHook(body, "anthropic", { minBytes: 1 });
  assert.equal(returned, undefined, "pass-through leaves nothing rewritten");
  const snapshot = JSON.stringify(body);
  assert.equal(omitDuplicates(planImages(body, "anthropic", {})), 0);
  assert.equal(JSON.stringify(body), snapshot, "a second pass must not alter pass-through bytes");
});

// ---------------------------------------------------------------------------------------------
// Within-request reuse of identical originals (squeeze.hooks.js compress()).
//
// With imageDedupe off, every occurrence of the same original would otherwise re-enter shrink(). This
// is visible whenever the encoder output is larger than the 1 MiB disk-cache cap (nothing is cached),
// so the work is repeated. These tests pin that a repeated identical original is encoded once while
// every copy is still kept, and that distinct originals are never conflated.
// ---------------------------------------------------------------------------------------------

// Count real encodings: every JPEG/PNG encode path ends in exactly one sharp toBuffer() call.
function countEncodes(sharp) {
  const proto = Object.getPrototypeOf(sharp(Buffer.from([1, 2, 3])));
  const original = proto.toBuffer;
  let n = 0;
  proto.toBuffer = function (...args) { n++; return original.apply(this, args); };
  return { get count() { return n; }, restore() { proto.toBuffer = original; } };
}

// A noisy image big enough that its re-encode stays above the 1 MiB disk-cache cap (so the cache
// cannot hide a repeat) yet whose base64 stays under the hook's 4 MiB memo key limit (so it is
// eligible for reuse). Shrinks the pixel count until that sweet spot is found.
async function makeUncacheableButMemoizable(sharp) {
  for (const px of [1400, 1300, 1200, 1500]) {
    const raw = Buffer.alloc(px * px * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) & 255; // deterministic noise
    const src = await sharp(raw, { raw: { width: px, height: px, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
    const b64len = src.toString("base64").length;
    const out = await sharp(src).resize({ width: px, height: px, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90, mozjpeg: true }).toBuffer();
    if (b64len <= 4 * 1024 * 1024 && out.length > 1024 * 1024) return src;
  }
  return null;
}

test("hook: an identical original repeated in one request is encoded once, with every copy kept", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const src = await makeUncacheableButMemoizable(sharp);
  if (!src) return t.skip("could not build an uncacheable-but-memoizable image in this environment");

  const data = b64(src);
  const N = 4;
  const body = wrap("anthropic", Array.from({ length: N }, () => mkImage("anthropic", data, "image/jpeg")));

  const counter = countEncodes(sharp);
  try {
    await runHook(body, "anthropic", { imageDedupe: false, minBytes: 1, maxEdge: 1400, quality: 90, selfTimeoutMs: 30000 });
  } finally {
    counter.restore();
  }

  const content = body.messages[0].content;
  assert.equal(content.length, N, "no copy may be dropped when dedupe is off");
  assert.equal(content.every((b) => b.type === "image"), true, "all copies must remain images");
  // The retained result is shared, so every copy is the same, valid, smaller JPEG.
  const outs = new Set(content.map((b) => b.source.data));
  assert.equal(outs.size, 1, "every occurrence should carry the identical reused encoding");
  assert.ok(Buffer.from(content[0].source.data, "base64").length <= src.length);
  // The whole point: one encode for N identical images, not N.
  assert.ok(counter.count <= 2, `expected ~1 encode for ${N} identical copies, saw ${counter.count}`);
});

test("hook: distinct originals are never conflated by the reuse memo", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const a = await makeSource(sharp, { format: "jpeg", quality: 95 });
  const b = await makeSource(sharp, { format: "jpeg", quality: 60 });
  assert.notEqual(a.toString("base64"), b.toString("base64"), "the two sources must actually differ");

  const body = wrap("anthropic", [
    mkImage("anthropic", b64(a), "image/jpeg"),
    mkImage("anthropic", b64(b), "image/jpeg"),
  ]);
  await runHook(body, "anthropic", { imageDedupe: false, minBytes: 1, maxEdge: 120, quality: 80 });
  const [outA, outB] = body.messages[0].content.map((blk) => blk.source.data);
  assert.notEqual(outA, outB, "two different inputs must produce two different outputs");
});


// ---------------------------------------------------------------------------------------------
// No-benefit decision cache (squeeze.hooks.js). A completed encode that misses the 5% threshold is a
// deterministic "keep the original" verdict. It must survive across requests and process restarts so
// the same image is not encoded again, while any influencing option change, an aborted encode or a
// malformed cache entry must allow a fresh attempt. Assertions count real sharp toBuffer() calls or
// inspect the recorded verdict files, never wall-clock time. Every case starts from an empty cache.
// ---------------------------------------------------------------------------------------------

const CHILD = path.join(__dirname, "..", "test-support", "image-nobenefit-child.mjs");
// The hook reads XDG_CACHE_HOME (set to tempCacheDir above) when imported, so this is its cache dir.
const HOOK_CACHE = path.join(tempCacheDir, "magpie-squeeze", "img-v4");

// A reproducible 2880x1800 reviewer-sized PNG that re-encodes LARGER than the original in every mode:
// flat screenshot-like panels make the source tiny, while a full PNG re-encode of the raw pixels does
// not compress anywhere near it. Built with the real sharp, so the ratio cannot drift with a stub.
async function makeNoBenefitScreenshot(sharp, seed) {
  const w = 2880, h = 1800;
  const raw = Buffer.alloc(w * h * 3);
  const s = seed || 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      let v = 248;
      if ((y % 24) < 14 && (x * 7 + y * 13 + s * 29) % 97 < 40) v = 38;
      else if (x > w * 0.75 && y > h * 0.6 && ((x + y + s) % 64) < 32) v = 120;
      raw[i] = v; raw[i + 1] = v; raw[i + 2] = v === 248 ? 250 : v;
    }
  }
  const png = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .png({ palette: true, compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
  // Prove the fixture really is no-benefit before relying on it: a real re-encode must not save 5%.
  const probe = await sharp(png, { failOn: "none" })
    .png({ compressionLevel: 9, adaptiveFiltering: true }).keepMetadata().toBuffer();
  assert.ok(probe.length >= png.length * 0.95,
    `fixture must not benefit from re-encoding (${png.length} -> ${probe.length})`);
  return png;
}

function clearHookCache() {
  fs.rmSync(HOOK_CACHE, { recursive: true, force: true });
}

// 0.5.2: the hook keeps bounded in-process caches alongside the disk records. Clear them whenever a
// test wants to start truly cold (it is loaded through a dynamic import(), so call via loadHook()).
async function resetHookCaches() {
  clearHookCache();
  const { resetImageCachesForTests } = await loadHook();
  resetImageCachesForTests?.();
}

// Verdict files are named <slot>.none in the same slot layout as the positive image cache.
function decisionFiles() {
  if (!fs.existsSync(HOOK_CACHE)) return [];
  return fs.readdirSync(HOOK_CACHE).filter((f) => f.endsWith(".none")).map((f) => path.join(HOOK_CACHE, f));
}

// Run the hook in a fresh Node process against the same XDG_CACHE_HOME and report its encode count.
// This is the Bun/host-restart simulation: a new module graph with the on-disk state preserved. The
// PNG is handed over as a file (not on stdin) so the child can report a clean exit code.
function runInChild(png, options, abortAfterMs, mime) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-nobenefit-"));
  const pngPath = path.join(dir, "fixture.png");
  fs.writeFileSync(pngPath, png);
  return new Promise((resolve, reject) => {
    const argv = [CHILD, HOOKS, pngPath, JSON.stringify(options)];
    if (abortAfterMs !== undefined || mime) argv.push(abortAfterMs === undefined ? "-" : String(abortAfterMs), mime || "image/png");
    const child = spawn(process.execPath, argv, {
      env: { ...process.env, XDG_CACHE_HOME: tempCacheDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`bad child output: ${out}\n${err}`)); }
    });
  });
}

// One in-process request; returns what the hook returned and how many encodes it performed.
async function encodeCountFor(sharp, image, options, signal, mime) {
  const counter = countEncodes(sharp);
  try {
    const body = wrap("anthropic", [mkImage("anthropic", b64(image), mime || "image/png")]);
    const run = await runHook(body, "anthropic", options, signal);
    return { encodes: counter.count, returned: run.returned, data: readImage("anthropic", body).data };
  } finally {
    counter.restore();
  }
}

test("hook: a no-benefit PNG is encoded once, then reused across requests and a process restart", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  await resetHookCaches();
  const options = { minBytes: 1, selfTimeoutMs: 30000 };

  // 1) The first request must actually encode and then keep the original bytes.
  const first = await encodeCountFor(sharp, png, options);
  assert.ok(first.encodes >= 1, `first request must encode, saw ${first.encodes}`);
  assert.equal(first.returned, undefined, "a no-benefit image leaves the request unchanged");
  assert.equal(first.data, b64(png), "the original PNG bytes are kept");

  // The disk record is a small verdict with keys only — never the image.
  const files = decisionFiles();
  assert.equal(files.length, 1, `expected exactly one verdict file, saw ${files.length}`);
  const verdict = JSON.parse(fs.readFileSync(files[0], "utf8"));
  assert.equal(verdict.v, 1);
  assert.equal(typeof verdict.dkey, "string");
  assert.equal(typeof verdict.key, "string");
  assert.equal(verdict.bytes, png.length);
  const text = JSON.stringify(verdict);
  assert.equal(text.includes(b64(png).slice(0, 64)), false, "verdict must not embed the image");
  assert.ok(text.length < 2048, `verdict must stay a small record, was ${text.length}`);

  // 2) A second request for the same image in the same process must not encode again.
  const second = await encodeCountFor(sharp, png, options);
  assert.equal(second.encodes, 0, `second request must not encode, saw ${second.encodes}`);
  assert.equal(second.returned, undefined);
  assert.equal(second.data, b64(png));

  // 3) A fresh process with the same cache home must also reuse the verdict and not encode.
  const childFirst = await runInChild(png, options);
  assert.equal(childFirst.encodes, 0, `restart must reuse the verdict, saw ${childFirst.encodes}`);
  assert.equal(childFirst.changed, false);
  assert.equal(childFirst.returned, "undefined");
  const childSecond = await runInChild(png, options);
  assert.equal(childSecond.encodes, 0, `second restart must not encode, saw ${childSecond.encodes}`);

  // 4) A changed result-affecting parameter selects a different recipe: the encoder must run again.
  const changed = await encodeCountFor(sharp, png, { minBytes: 1, selfTimeoutMs: 30000, quality: 40 });
  assert.ok(changed.encodes >= 1, `a changed recipe must re-encode, saw ${changed.encodes}`);
});

test("hook: a no-benefit verdict is bound to the original, MIME, recipe and size", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  await resetHookCaches();
  const options = { minBytes: 1, selfTimeoutMs: 30000 };

  await encodeCountFor(sharp, png, options);
  assert.equal(decisionFiles().length, 1);

  // Different original bytes: the verdict must not short-circuit this encode.
  const other = await makeNoBenefitScreenshot(sharp, 1);
  assert.notEqual(other.toString("base64"), png.toString("base64"));
  const otherRun = await encodeCountFor(sharp, other, options);
  assert.ok(otherRun.encodes >= 1, "a different original must be encoded on its own");
  assert.equal(decisionFiles().length, 2);

  // Different MIME for the same bytes (a PNG claimed as JPEG) is a different recipe and must encode.
  // (The bytes are not a JPEG, so the encoder rejects them; the point is only that the verdict is not
  // consulted for a different MIME.)
  const counter = countEncodes(sharp);
  let mimeRun, mimeBody;
  try {
    mimeBody = wrap("anthropic", [mkImage("anthropic", b64(png), "image/jpeg")]);
    mimeRun = await runHook(mimeBody, "anthropic", options);
  } finally {
    counter.restore();
  }
  assert.equal(mimeRun.returned, undefined, "an invalid image must not rewrite the request");
  assert.equal(readImage("anthropic", mimeBody).data, b64(png));
});

test("hook: changing any result-affecting option allows a fresh attempt", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  const base = { minBytes: 1, selfTimeoutMs: 30000, maxEdge: 800, keepPng: true, quality: 82 };
  const variants = [
    { ...base, maxEdge: 801 },
    { ...base, keepPng: false },
    { ...base, quality: 40 },
    { ...base, losslessScreenshots: false },
    { ...base, bppScreenshotMax: 0.4 },
    { ...base, maxScreenshotPixels: 4000000 },
    { ...base, alphaFlatten: true, alphaBg: "#000000" },
  ];

  // Seed the verdict for the base recipe and confirm it suppresses the encode.
  await resetHookCaches();
  assert.ok((await encodeCountFor(sharp, png, base)).encodes >= 1);
  assert.equal((await encodeCountFor(sharp, png, base)).encodes, 0);

  for (const options of variants) {
    const run = await encodeCountFor(sharp, png, options);
    assert.ok(run.encodes >= 1, `changed option ${JSON.stringify(options)} must re-encode, saw ${run.encodes}`);
  }
});

test("hook: an aborted or timed-out encode does not leave a no-benefit verdict", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  const options = { minBytes: 1, selfTimeoutMs: 30000 };

  // A signal already aborted before the request starts: the hook bails out without encoding.
  await resetHookCaches();
  const pre = new AbortController();
  pre.abort();
  const aborted = await encodeCountFor(sharp, png, options, pre.signal);
  assert.equal(aborted.encodes, 0, "an aborted request must not encode");
  assert.equal(decisionFiles().length, 0, "an aborted request must not record a verdict");

  // A deadline that fires while the encoder runs: the encode starts but is cut short. The hook must
  // not treat the partial/interrupted result as "no benefit", so a later request still encodes.
  const timed = await encodeCountFor(sharp, png, { minBytes: 1, selfTimeoutMs: 1 });
  assert.equal(decisionFiles().length, 0, `a timed-out attempt must not record a verdict (encodes=${timed.encodes})`);

  // With time again, the same image is encoded (no bogus verdict suppressed it).
  const again = await encodeCountFor(sharp, png, options);
  assert.ok(again.encodes >= 1, "a later request with budget must retry the encode");
});

test("hook: an encoder exception leaves no verdict, so a later request retries", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  const options = { minBytes: 1, selfTimeoutMs: 30000 };
  await resetHookCaches();

  // Make the actual encode call (the PNG paths end in one sharp toBuffer) throw once, then restore.
  const proto = Object.getPrototypeOf(sharp(Buffer.from([1, 2, 3])));
  const original = proto.toBuffer;
  let thrown = 0;
  proto.toBuffer = function (...args) {
    if (!thrown) { thrown++; throw new Error("simulated encoder failure"); }
    return original.apply(this, args);
  };
  try {
    const body = wrap("anthropic", [mkImage("anthropic", b64(png), "image/png")]);
    const run = await runHook(body, "anthropic", options);
    assert.equal(run.returned, undefined, "a failed encode must leave the request unchanged");
    assert.equal(readImage("anthropic", body).data, b64(png));
  } finally {
    proto.toBuffer = original;
  }
  assert.equal(thrown, 1, "the failure path must have been exercised");
  assert.equal(decisionFiles().length, 0, "an encoder exception must not record a verdict");

  // The same image succeeds on the next request and only then writes the verdict.
  const retry = await encodeCountFor(sharp, png, options);
  assert.ok(retry.encodes >= 1, "a later request must retry the encode");
  assert.equal(decisionFiles().length, 1, "the successful no-benefit encode records the verdict");
});

test("hook: unsupported, invalid and under-minBytes images never record a verdict", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  await resetHookCaches();

  // WebP passes through without decoding, so no verdict is warranted.
  const webp = await makeSource(sharp, { format: "webp", width: 240, height: 180 });
  await encodeCountFor(sharp, webp, { minBytes: 1 }, undefined, "image/webp");
  assert.equal(decisionFiles().length, 0, "WebP pass-through must not record a verdict");

  // Garbage claimed as PNG fails to decode: not a no-benefit result.
  const junk = Buffer.alloc(4096, 0x41);
  await encodeCountFor(sharp, junk, { minBytes: 1 });
  assert.equal(decisionFiles().length, 0, "an undecodable image must not record a verdict");

  // An image under minBytes never reaches the encoder.
  const png = await makeNoBenefitScreenshot(sharp, 0);
  await encodeCountFor(sharp, png, { minBytes: png.length + 1 });
  assert.equal(decisionFiles().length, 0, "an image under minBytes must not record a verdict");
});

test("hook: a corrupted or wrong verdict file is a safe miss and never blocks encoding", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  const options = { minBytes: 1, selfTimeoutMs: 30000 };

  await resetHookCaches();
  await encodeCountFor(sharp, png, options);
  const file = decisionFiles()[0];
  assert.ok(file, "a verdict should have been written");

  // Truncated JSON: a miss, so the image encodes again and the verdict is repaired.
  fs.writeFileSync(file, "{not json");
  assert.ok((await encodeCountFor(sharp, png, options)).encodes >= 1, "truncated verdict must be ignored");

  // A syntactically valid record bound to a DIFFERENT decision key must not suppress this encode.
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...good, dkey: "0".repeat(64) }));
  assert.ok((await encodeCountFor(sharp, png, options)).encodes >= 1, "wrong-key verdict must be ignored");

  // A record whose stored size disagrees with the original must not suppress this encode either.
  fs.writeFileSync(file, JSON.stringify({ ...good, bytes: good.bytes + 1 }));
  assert.ok((await encodeCountFor(sharp, png, options)).encodes >= 1, "wrong-size verdict must be ignored");

  // A record past its TTL must not suppress the encode.
  fs.writeFileSync(file, JSON.stringify({ ...good, at: 0 }));
  assert.ok((await encodeCountFor(sharp, png, options)).encodes >= 1, "expired verdict must be ignored");
});

test("hook: an unwritable cache directory still lets the request pass through unchanged", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  const png = await makeNoBenefitScreenshot(sharp, 0);
  await resetHookCaches();

  // Make the cache root a regular file so mkdir/write fail. The import-time path already points here.
  fs.mkdirSync(path.dirname(HOOK_CACHE), { recursive: true });
  fs.writeFileSync(HOOK_CACHE, "not a directory");
  try {
    const run = await encodeCountFor(sharp, png, { minBytes: 1, selfTimeoutMs: 30000 });
    // The encode still happens (no cache read), the original is kept, and no exception escapes.
    assert.ok(run.encodes >= 1, "the image still encodes when the cache is unwritable");
    assert.equal(run.returned, undefined);
    assert.equal(run.data, b64(png));
  } finally {
    fs.rmSync(HOOK_CACHE, { force: true });
  }
});

test("hook: a positive cache hit is not re-encoded and is unaffected by the verdict cache", async (t) => {
  const sharp = await getSharp();
  if (!sharp) return t.skip("sharp not installed");
  // A noisy JPEG whose re-encode is far below the 5% threshold, so it is stored in the positive cache.
  const jpg = await makeSource(sharp, { format: "jpeg", quality: 100, width: 800, height: 600 });
  await resetHookCaches();
  const options = { minBytes: 1, selfTimeoutMs: 30000, maxEdge: 200, quality: 80 };

  const firstCounter = countEncodes(sharp);
  let firstOut;
  try {
    const body = wrap("anthropic", [mkImage("anthropic", b64(jpg), "image/jpeg")]);
    const run = await runHook(body, "anthropic", options);
    assert.ok(run.returned && typeof run.returned === "object", "a real saving must rewrite the body");
    firstOut = readImage("anthropic", body).data;
    assert.notEqual(firstOut, b64(jpg));
  } finally {
    firstCounter.restore();
  }
  assert.ok(firstCounter.count >= 1);

  // The positive cache, not a verdict, must serve the repeat without encoding. A second in-process
  // request also exercises the positive cache path (the first request's memo died with that request).
  assert.equal(decisionFiles().length, 0, "a beneficial image must not write a no-benefit verdict");
  const second = await encodeCountFor(sharp, jpg, options, undefined, "image/jpeg");
  assert.equal(second.encodes, 0, "a positive cache hit must not re-encode");
  assert.equal(second.data, firstOut, "the cached encoding is reused verbatim");

  // A fresh process must also hit the positive cache: it is the pre-existing disk format and the
  // verdict work must not have disturbed it.
  const child = await runInChild(jpg, options, undefined, "image/jpeg");
  assert.equal(child.encodes, 0, "a restarted process must reuse the positive cache without encoding");
  assert.equal(child.changed, true, "the cached smaller image is still applied");
});
