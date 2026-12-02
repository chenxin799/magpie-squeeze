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
    sharpMemo = (await import(pathToFileURL(require.resolve("sharp")).href)).default;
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
  assert.match(content[1].text, /本条消息内容块 1 的图片/);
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
  assert.match(body.messages[1].content[0].text, /消息 1 内容块 1 的图片/);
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
