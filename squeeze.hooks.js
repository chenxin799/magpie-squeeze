// magpie 异步网关钩子。先用原图规划写入区，再压缩其中需要保留的图。
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { planImages } from "./squeeze.images.js";
import { cloneBody, restoreBody } from "./squeeze.text.js";
import { collectRecallEntries, recallHashOf, resolveRecallOptions } from "./squeeze.recall.js";
import { appendEntries, listRecords, storeRoot } from "./squeeze.recall.store.js";
import { runSummarization } from "./squeeze.summary.js";
import { applyPreset } from "./squeeze.presets.js";

const DEFAULTS = {
  maxEdge: 1568, quality: 82, minBytes: 65536, keepPng: true, selfTimeoutMs: 2500, debug: false,
  // Bound full-resolution recompression to low-density, opaque 8-bit PNGs.
  losslessScreenshots: true, bppScreenshotMax: 0.5, maxScreenshotPixels: 16000000,
  // Transparency is never flattened onto black: the legacy keepPng=false path would have turned transparent
  // pixels into black JPEG. Flattening is opt-in only, and composites over this background when enabled.
  alphaFlatten: false, alphaBg: "#ffffff"
};
const sharp = await import("sharp").then(mod => mod.default, () => null);
const CODEC = "sharp-v3/" + (sharp ? sharp.versions.sharp + "/" + sharp.versions.vips : "unavailable");
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "magpie-squeeze", "img-v3");
const CACHE_SLOTS = 64;
const MAX_CACHED_BYTES = 1024 * 1024;
// A successful encode that did not reach the 5% saving threshold leaves the request untouched. That
// decision is deterministic for a given original, MIME, recipe and encoder build, so remember it and
// do not re-encode the same image on later requests or after a host restart. Only the verdict and the
// keys are persisted (see loadDecision/storeDecision); the original image is never written to disk.
const DECISION_SUFFIX = ".none";
// Within one request the same original can appear more than once (imageDedupe off, or a duplicate in a
// different detail group whose omission would not have paid for itself). Each occurrence otherwise
// re-enters shrink(): re-decodes base64, re-scans PNG/GIF metadata, re-reads the disk cache, and — when
// the encoder output is too large for the cache (>1 MiB) or the pass-through result is not cached —
// re-encodes. Memoize shrink()'s outcome for the request, bounded so a flood of distinct originals
// cannot retain unbounded memory. All slots in one compress() call share the same options, so the key
// is just the original's base64 text (hashed) and its MIME.
const MEMO_MAX_ENTRIES = 16;
const MEMO_MAX_BYTES = 32 * 1024 * 1024;
const MEMO_MAX_KEY_CHARS = 4 * 1024 * 1024; // do not hash/memoise originals whose base64 alone is this large

function bytesOf(b64) {
  return Math.floor(b64.length * 3 / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
}

// Reversible pruning (see squeeze.recall.js / squeeze.recall.store.js): log the originals the
// middleware may destroy, while the body is still pristine — the hook runs before the
// middleware. Best-effort and deadline-guarded; it never throws into the request path.
//
// Every candidate the enumerator can see gets appended, and one it cannot see never carries a
// token either (the middleware builds its label map from the same enumeration), so "logged" and
// "[recall: ...]" are the same set. The old 1 MiB cap broke exactly that: it charged every
// candidate, including the ones already on disk, so once the oldest 1 MiB was logged its
// successors fell outside the budget on every later turn and were never recorded — while the
// middleware still wrote their token. The per-request bound is now the enumerator's own budget
// (maxScanChars, 8 MiB) plus the deadline check below: already-logged labels are skipped and
// cost nothing, so the tail of a long history is logged on the turn that first sees it.
function logRecallCandidates(body, ctx, o, start) {
  const opts = resolveRecallOptions(o.recall);
  if (!opts.enabled) return;
  if (performance.now() - start > 400) {
    // Leave the hook's budget for images — but say so. The middleware cannot read this decision
    // and stamps [recall: ...] from its own enumeration anyway, so skipping the log here leaves
    // tokens with no record behind them: the same user-visible state as an unwritable log, and
    // the same line, so one grep finds every request whose pruning stopped being recoverable.
    console.error("squeeze(hooks): recall log skipped (hook budget exhausted) — stubs will carry tokens that cannot be resolved");
    return;
  }
  let entries;
  try { entries = collectRecallEntries(body, ctx.protocol, o); } catch { return; }
  if (!entries.length) return;
  const root = storeRoot();
  let logged;
  try { logged = new Set(listRecords(root, { limit: Number.MAX_SAFE_INTEGER }).map((m) => m.label)); }
  catch { logged = new Set(); }
  const fresh = entries.filter((e) => !logged.has(e.label));
  if (!fresh.length) return;
  let session = null;
  try { session = ctx.session == null ? null : String(ctx.session).slice(0, 128); } catch { session = null; }
  // A log that cannot be written does not fail the request — but it is NOT silent either. The
  // middleware is synchronous and cannot read disk, so it stamps "[recall: ...]" from this same
  // enumeration whatever happened here: every candidate that did not reach the log is a token
  // the model or the operator will not be able to resolve, and the stub around it still claims
  // the original was kept. That state cannot be prevented from this side of the process
  // boundary (see README, "Known limit: the log can be unavailable"), so it is reported.
  try {
    appendEntries(root, fresh, opts, session);
  } catch (e) {
    const why = e && e.message ? e.message : String(e);
    console.error("squeeze(hooks): recall log unavailable — stubs will carry tokens that cannot be resolved: " + why);
    return;
  }
  // appendEntries swallows per-entry write failures into its counters, so a partial append is
  // the same user-visible loss as a throw and is reported the same way. Its counters are not the
  // check, though: `skipped` also counts an original that was already on disk, and identical
  // originals share one record (README, "Labels") — a duplicate result is a skip with nothing
  // missing. What matters is whether the label a token will name can be read back, so each
  // distinct label this request enumerated is resolved the way `readRecord` resolves it: through
  // its hash, against the record metas the store now holds. Comparing labels would be wrong,
  // because two facets over the same text are two labels but one hash and one record, and both
  // labels do resolve. One listing of the metas (which the filter above already pays for) is the
  // whole cost; no record text is read.
  let storedHashes;
  try {
    storedHashes = new Set(listRecords(root, { limit: Number.MAX_SAFE_INTEGER }).map((m) => m.hash));
  } catch (e) {
    const why = e && e.message ? e.message : String(e);
    console.error("squeeze(hooks): recall log unavailable — stubs will carry tokens that cannot be resolved: " + why);
    return;
  }
  const wanted = new Map(); // label -> hash, one entry per distinct label the tokens will name
  for (const e of fresh) {
    const hash = recallHashOf(e.label);
    if (hash) wanted.set(e.label, hash);
  }
  let missing = 0;
  for (const hash of wanted.values()) if (!storedHashes.has(hash)) missing++;
  if (missing > 0) {
    console.error("squeeze(hooks): recall log incomplete — " + missing + " of " + wanted.size
      + " originals were not stored; stubs will carry tokens that cannot be resolved");
  }
  if (o.debug) console.log(`squeeze(hooks): recall logged ${fresh.length} candidates`);
}

function recipeSettings(mime, o) {
  // Every option that can change the encoder output for a given input must be in the key, or two
  // different recipes would share (and poison) one cache slot. The cached verdict is only reused when
  // the separately computed recipe (which mode is selected) is identical too.
  return JSON.stringify([CODEC, mime, o.maxEdge, o.quality, !!o.keepPng,
    !!o.losslessScreenshots, Number(o.bppScreenshotMax), Number(o.maxScreenshotPixels),
    !!o.alphaFlatten, String(o.alphaBg)]);
}

function cacheKey(data, mime, o) {
  return createHash("sha256").update(recipeSettings(mime, o)).update("\0").update(data).digest("hex");
}

// The planner hands over a MIME the planner validated, but a cached verdict must still bind to the
// normalised MIME that the decision used, so a differently-spelled alias cannot share it.
function decisionKey(key, mime, inputBytes, recipe) {
  return createHash("sha256").update("none\0").update(key).update("\0")
    .update(mime.toLowerCase()).update("\0").update(String(recipe)).update("\0")
    .update(String(inputBytes)).digest("hex");
}

const ALPHA_BG = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

async function loadCached(file, key, mime, inputBytes, signal) {
  try {
    const json = await fs.readFile(file, { encoding: "utf8", signal });
    const rec = JSON.parse(json);
    if (rec.key === key && rec.mime === mime && Number.isInteger(rec.bytes) && rec.bytes > 0
      && rec.bytes <= MAX_CACHED_BYTES && rec.bytes < inputBytes * 0.95 && typeof rec.b64 === "string"
      && rec.b64.length === 4 * Math.ceil(rec.bytes / 3) && bytesOf(rec.b64) === rec.bytes) return rec;
  } catch {
    // Missing, unreadable or partial entries are misses.
  }
  return null;
}

// Verdict record: { v: 1, dkey, key, mime, recipe, bytes, at }. It binds the decision to the exact
// original (via the compression key), the normalised MIME, the recipe settings and the input size, so
// any result-affecting option change or encoder-version change makes it a miss and forces a fresh
// attempt. It expires after DECISION_TTL_MS so a silent encoder behaviour change cannot pin a stale
// verdict forever. No image bytes are stored.
const DECISION_VERSION = 1;
const DECISION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function loadDecision(file, dkey, key, mime, recipe, inputBytes, signal) {
  try {
    const rec = JSON.parse(await fs.readFile(file, { encoding: "utf8", signal }));
    // A verdict for a different original, MIME, recipe or size is a miss: never reuse it.
    if (rec && rec.v === DECISION_VERSION && rec.dkey === dkey && rec.key === key
      && rec.mime === mime.toLowerCase() && rec.recipe === recipe && rec.bytes === inputBytes
      && Number.isFinite(rec.at) && Date.now() - rec.at < DECISION_TTL_MS) return true;
  } catch {
    // Missing, unreadable, truncated or corrupted entries are misses; they must never block encoding.
  }
  return false;
}

async function storeDecision(file, dkey, key, mime, recipe, inputBytes, request) {
  let tmp;
  try {
    await fs.mkdir(CACHE, { recursive: true });
    if (!request.live()) return;
    const rec = {
      v: DECISION_VERSION, dkey, key, mime: mime.toLowerCase(), recipe, bytes: inputBytes, at: Date.now()
    };
    // A dedicated file per decision; concurrent writers to the same original publish the same verdict.
    tmp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(rec), { signal: request.signal, flag: "wx" });
    if (!request.live()) return;
    await fs.rename(tmp, file);
    tmp = undefined;
  } catch {
    // A read-only or full cache must not fail the request; the image simply stays as it is.
  } finally {
    if (tmp) await fs.unlink(tmp).catch(() => {});
  }
}

// One stable file name per decision key, in the same directory and slot layout as the image cache.
function decisionFile(dkey) {
  return join(CACHE, parseInt(dkey.slice(0, 2), 16) % CACHE_SLOTS + DECISION_SUFFIX);
}

async function storeCached(file, rec, request) {
  let tmp;
  try {
    await fs.mkdir(CACHE, { recursive: true });
    if (!request.live()) return;
    // Concurrent writers may share a bucket. Publish a complete entry with its full key.
    tmp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(rec), { signal: request.signal, flag: "wx" });
    if (!request.live()) return;
    await fs.rename(tmp, file);
    tmp = undefined;
  } catch {
    // A read-only or full cache must not discard a successful compression.
  } finally {
    if (tmp) await fs.unlink(tmp).catch(() => {});
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_PASSTHROUGH = new Set(["acTL", "gAMA", "cHRM", "sBIT", "bKGD", "cICP", "mDCV", "cLLI"]);

// Animation and these rendering-affecting PNG chunks occur before the first IDAT. Some are
// dropped by libvips on re-encode, so leave those files alone instead of changing their rendering.
function staticPng(input) {
  if (!input.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let offset = 8;
  for (let blocks = 0; blocks < 512 && offset + 12 <= input.length; blocks++) {
    const end = offset + 12 + input.readUInt32BE(offset);
    if (end > input.length) return false;
    const type = input.toString("latin1", offset + 4, offset + 8);
    if (PNG_PASSTHROUGH.has(type)) return false;
    if (type === "IDAT") return true;
    offset = end;
  }
  return false;
}

// GIF 透明度画像：扫描块头，只要 (a) 有一个设置了透明索引的图形控制扩展，或 (b) 存在局部颜色表，
// 就按“可能透明”处理——保持原样，绝不让它落到黑底 JPEG。无这两种标记的静态 GIF 仍是完全不透明，
// 继续走压缩。
function gifAlphaProfile(input) {
  try {
    if (input.length < 14) return { alpha: true };
    const packed = input[10];
    let pos = 13;
    if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1)); // 全局颜色表
    for (let n = 0; n < 4096 && pos < input.length; n++) {
      const block = input[pos];
      if (block === 0x3b) return { alpha: false }; // Trailer：没有透明标记也没有局部表
      if (block === 0x21) {
        if (input[pos + 1] === 0xf9 && pos + 3 < input.length && (input[pos + 3] & 0x01)) return { alpha: true };
        pos += 2;
        while (pos < input.length) { const size = input[pos]; pos += 1 + size; if (size === 0) break; }
      } else if (block === 0x2c) {
        if (pos + 9 >= input.length) return { alpha: true };
        const ip = input[pos + 9];
        if (ip & 0x80) return { alpha: true }; // 局部颜色表：可能携带透明
        pos += 10;
        pos += 1;
        while (pos < input.length) { const size = input[pos]; pos += 1 + size; if (size === 0) break; }
      } else {
        return { alpha: true }; // 无法解析的块：保守
      }
    }
    return { alpha: true };
  } catch {
    return { alpha: true };
  }
}

async function shrink(data, mime, inputBytes, o, request, inputKey) {
  const lower = mime.toLowerCase();
  const isPng = lower === "image/png";
  const isGif = lower === "image/gif";
  // WebP is already compressed. Decoding it only to pass the original through wastes the deadline.
  if (!isPng && !isGif && lower !== "image/jpeg") return null;
  const input = Buffer.from(data, "base64");

  let meta = null;
  if (isPng) {
    if (!staticPng(input)) return null;
    meta = await sharp(input).metadata();
    if (meta.format !== "png" || meta.depth !== "uchar") return null; // Avoid downgrading 16-bit samples.
  } else if (isGif) {
    const header = input.toString("latin1", 0, 6);
    if (header !== "GIF87a" && header !== "GIF89a") return null;
    const gif = await sharp(input).metadata();
    if (gif.format !== "gif" || gif.pages !== 1 || gifAlphaProfile(input).alpha) return null;
  } else if (input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) {
    return null;
  }

  const pixels = meta && meta.width && meta.height ? meta.width * meta.height : Infinity;
  const bpp = pixels ? inputBytes / pixels : Infinity;
  const screenshotLossless = isPng && o.losslessScreenshots && meta && !meta.hasAlpha
    && bpp <= Number(o.bppScreenshotMax) && pixels <= Number(o.maxScreenshotPixels);

  let mode;
  if (screenshotLossless) mode = "screenshot";      // full-size lossless PNG, no resize
  else if (isPng && o.keepPng) mode = "pngKeep";    // original behavior: rotate+resize+PNG (alpha kept)
  else mode = "jpeg";                               // JPEG/GIF, or a non-keepPng PNG (alpha-guarded)
  const outputMime = mode === "screenshot" || mode === "pngKeep" ? "image/png" : "image/jpeg";

  // Transparency guard: a JPEG would composite transparent pixels onto black. A PNG that is not kept and
  // carries alpha must NOT become a black-background JPEG; only flatten when the caller opted in AND a
  // background is a valid colour, otherwise leave the image byte-for-byte untouched (no whole-image scan).
  let flatten = false;
  if (mode === "jpeg" && isPng && meta && meta.hasAlpha) {
    if (!o.alphaFlatten || !ALPHA_BG.test(String(o.alphaBg))) return null;
    flatten = true;
  }

  const key = cacheKey(data, mime, o);
  const bucket = parseInt(key.slice(0, 2), 16) % CACHE_SLOTS;
  const file = join(CACHE, bucket + ".json");
  // The positive cache is checked first, exactly as before: a cache hit takes the same single disk read
  // it always did, so the success path does not regress.
  const cached = await loadCached(file, key, outputMime, inputBytes, request.signal);
  if (!request.live() || cached) {
    if (cached && inputKey) request.memo?.put(inputKey, mime, cached); // skip the disk re-read for a repeat
    return cached;
  }

  // A previously recorded "no benefit" verdict is only valid for the same original, normalised MIME,
  // recipe and input size. It skips the encoder entirely: the original is kept, so there is nothing to
  // reuse except the decision itself. Only a completed encode that missed the 5% threshold writes it.
  const recipe = mode + "|" + recipeSettings(mime, o);
  const dkey = decisionKey(key, mime, inputBytes, recipe);
  const dfile = decisionFile(dkey);
  if (!request.live()) return null;
  if (await loadDecision(dfile, dkey, key, mime, recipe, inputBytes, request.signal)) {
    if (inputKey) request.memo?.put(inputKey, mime, null);
    return null;
  }
  // An aborted decision read must not start an encode with no time left.
  if (!request.live()) return null;

  // libvips has whole-second granularity; the caller also gates writes at the actual deadline.
  const seconds = Math.max(1, Math.min(3600, Math.ceil((request.until - performance.now()) / 1000)));
  const resize = s => s.resize({ width: o.maxEdge, height: o.maxEdge, fit: "inside", withoutEnlargement: true });

  let out;
  if (mode === "screenshot") {
    // Preserve the stored samples and their ICC profile, and keep EXIF orientation without rotating.
    out = await sharp(input, { failOn: "none" })
      .png({ compressionLevel: 9, adaptiveFiltering: true }).keepMetadata()
      .timeout({ seconds }).toBuffer();
  } else if (mode === "pngKeep") {
    // Keep the alpha channel when resizing a PNG.
    out = await resize(sharp(input, { failOn: "none" }).rotate()).png({ compressionLevel: 9 })
      .timeout({ seconds }).toBuffer();
  } else {
    let p = sharp(input, { failOn: "none" }).rotate();
    if (flatten) p = p.flatten({ background: String(o.alphaBg) });
    out = await resize(p).jpeg({ quality: o.quality, mozjpeg: true }).timeout({ seconds }).toBuffer();
  }

  if (!request.live()) {
    // The deadline or a cancellation cut the encode short: do not remember this outcome, so a later
    // request with enough budget can try again instead of inheriting a bogus verdict.
    if (inputKey) request.memo?.put(inputKey, mime, undefined);
    return null;
  }
  if (out.length >= inputBytes * 0.95) {
    // The encode completed but did not reach the 5% saving threshold. The original is kept; record the
    // deterministic verdict so the same image is not decoded and encoded again on later requests. The
    // verdict is keyed by the original + MIME + recipe + size; any influencing option change misses it.
    await storeDecision(dfile, dkey, key, mime, recipe, inputBytes, request);
    if (inputKey) request.memo?.put(inputKey, mime, null);
    return null;
  }
  const rec = { key, mime: outputMime, b64: out.toString("base64"), bytes: out.length };
  if (rec.bytes <= MAX_CACHED_BYTES && request.live()) await storeCached(file, rec, request);
  if (inputKey) request.memo?.put(inputKey, mime, rec);
  return rec;
}

// Request-scoped reuse of shrink() outcomes for repeated identical originals (see MEMO_MAX_ENTRIES).
// Entries live in memory for the request only; each is bounded by MEMO_MAX_BYTES in total. A miss that
// produced a too-large result (null) is remembered; an attempt cut short by the deadline is not.
function createMemo() {
  const map = new Map();
  let stored = 0;
  return {
    get(ik, mime) { return map.get(ik + "\0" + mime); },
    put(ik, mime, rec) {
      if (rec === undefined) return;
      const k = ik + "\0" + mime;
      if (map.has(k)) return;
      const cost = rec ? rec.b64.length * 3 / 4 : 64;
      if (rec !== null && cost > MEMO_MAX_BYTES) return;
      if (map.size >= MEMO_MAX_ENTRIES) {
        const oldest = map.keys().next().value;
        stored -= map.get(oldest).cost;
        map.delete(oldest);
      }
      map.set(k, { rec, cost });
      stored += cost;
      // Bound total retained bytes: drop oldest until under budget.
      while (stored > MEMO_MAX_BYTES && map.size > 1) {
        const old = map.keys().next().value;
        stored -= map.get(old).cost;
        map.delete(old);
      }
    }
  };
}

function requestDeadline(start, o, parent) {
  const ms = Number(o.selfTimeoutMs);
  const gateway = Number(o.gatewayTimeoutMs);
  const until = start + Math.max(0, Math.min(Number.isFinite(ms) ? ms : DEFAULTS.selfTimeoutMs,
    Number.isFinite(gateway) && gateway > 0 ? gateway : Infinity, 0x7fffffff));
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const stopped = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  const timer = setTimeout(abort, Math.max(0, until - performance.now()));
  parent?.addEventListener("abort", abort, { once: true });
  if (parent?.aborted) abort();
  return {
    until, signal, stopped,
    live() {
      if (!signal.aborted && performance.now() >= until) abort();
      return !signal.aborted;
    },
    close() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
      abort();
    }
  };
}

async function compress(slots, o, request, stats) {
  request.memo = createMemo(); // reused across this request's slots; dropped when the request ends
  for (const slot of slots) {
    if (!request.live()) break;
    const data = slot.data();
    const inputBytes = bytesOf(data);
    try {
      const mime = slot.mime();
      // A repeated identical original reuses the earlier outcome instead of re-encoding it. Every
      // occurrence still gets its own put(), so all images are kept — only the expensive work is shared.
      // Only formats shrink() can act on are keyed: WebP and other pass-through types return without
      // decoding, so hashing their (possibly multi-MB) base64 first would be pure waste. Hash the base64
      // text directly (no second decode; shrink decodes once); skip huge originals not retained anyway.
      const lower = mime.toLowerCase();
      const encodable = lower === "image/png" || lower === "image/gif" || lower === "image/jpeg";
      const ik = encodable && data.length <= MEMO_MAX_KEY_CHARS
        ? createHash("sha256").update(data).digest("base64url") : null;
      let rec;
      const hit = ik ? request.memo.get(ik, mime) : undefined;
      if (hit !== undefined) {
        rec = hit.rec;
      } else {
        rec = await shrink(data, mime, inputBytes, o, request, ik);
      }
      if (rec && request.live()) {
        slot.put(rec.b64, rec.mime);
        stats.saved += inputBytes - rec.bytes;
      }
    } catch (e) {
      // An invalid image affects this slot only. Cancellation never creates a tombstone.
      if (o.debug && request.live()) console.log("squeeze(hooks): " + String(e));
    }
  }
}

export async function onRequest(body, ctx) {
  // Transaction snapshot (P1), as in the middleware: the hook mutates slots in place
  // (omit()/put()), so a throw after the first mutation must restore the request as sent.
  let snapshot = null;
  try {
    if (!body || typeof body !== "object" || !ctx || ctx.signal?.aborted) return;
    try { snapshot = cloneBody(body); } catch { snapshot = null; }
    const start = performance.now();
    // Presets resolve here, as in the middleware: `preset: "safe"` fills its values underneath
    // the user's explicit options (see squeeze.presets.js). The resolved options are also what
    // runSummarization sees — it reads `ctx.options.summarize` / `ctx.options.recall` directly,
    // so it gets the same resolved view instead of the raw host options.
    const resolvedOptions = applyPreset(ctx.options || {});
    const o = Object.assign({}, DEFAULTS, resolvedOptions);
    // Log recall candidates before any image work: the hook sees the pristine body, and the
    // early return below (no image slots) must not skip logging.
    logRecallCandidates(body, ctx, o, start);
    // LLM summarization (L2): the only stage that caps absolute growth. It runs here, in the
    // async Bun hook, because the sync moejs middleware cannot call a model. Default off (no
    // summarizer is configured); double-gated, transaction-scoped, fail-closed — a failed,
    // empty or slow summary leaves the request byte-identical. It has its own timeoutMs
    // (default 60 s), separate from the image deadline below: a real summary call takes
    // seconds, and bounding it by the 2500 ms image deadline would abort every call. The
    // gates make it rare (only past 80% of the window), but a slow summary can still starve
    // the image work below, whose deadline is measured from `start`.
    let summarySaved = 0;
    let summaryApplied = false;
    try {
      const res = await runSummarization(body, { ...ctx, options: resolvedOptions });
      if (res.applied) {
        summaryApplied = true;
        summarySaved = Math.max(0, res.savedChars);
        // Audit the summary itself in the recall log (the span's originals were logged
        // above, from the pristine body). Best-effort: logging must never fail the request.
        try {
          let session = null;
          try { session = ctx.session == null ? null : String(ctx.session).slice(0, 128); } catch { session = null; }
          appendEntries(storeRoot(),
            [{ label: res.summaryLabel, text: res.summaryText, tool: "summarize" }],
            resolveRecallOptions(o.recall), session);
        } catch { /* summary audit logging must never fail the request */ }
        if (o.debug) console.log(`squeeze(hooks): summary applied span=${res.spanRows} rows saved=${summarySaved}`);
      }
    } catch { /* summarization must never fail the request */ }
    // The hook runs before the middleware, so its duplicate excavation is governed by the same
    // transaction: a planner that ran out of budget while certifying the history planned nothing.
    const slots = planImages(body, ctx.protocol, o, { failed: false });
    if (!slots.length) {
      // No image work, but a summary may still have rewritten the request: hand the body back
      // so the gateway sees the change instead of taking the `unchanged` fast path.
      ctx.report?.(summaryApplied ? "ready" : "empty", summarySaved);
      if (summaryApplied) return body;
      return;
    }

    const stats = { saved: summarySaved };
    const candidates = [];
    let omitted = 0;
    for (const slot of slots) {
      // An image inside an error result is kept verbatim by the planner; never re-encode it here either.
      if (slot.errorResult) continue;
      const bytes = bytesOf(slot.data());
      // Only count a removal that actually happened: slot.omit() returns false when the retained origin
      // vanished or the slot is no longer writable, in which case the bytes are still sent.
      if (slot.duplicate) {
        if (slot.omit()) {
          stats.saved += bytes; // Removed image bytes, excluding the replacement text.
          omitted++;
        }
      } else if (sharp && bytes >= o.minBytes) {
        candidates.push(slot);
      }
    }
    if (candidates.length) {
      const request = requestDeadline(start, o, ctx.signal);
      try {
        await Promise.race([compress(candidates, o, request, stats), request.stopped]);
      } finally {
        request.close();
      }
    }

    const status = stats.saved > 0 ? "ready" : sharp ? "skipped" : "unavailable";
    ctx.report?.(status, stats.saved);
    if (o.debug) console.log(`squeeze(hooks): ${ctx.protocol} images=${slots.length} omitted=${omitted} saved=${stats.saved}`);
    // Only hand the body back when a slice was actually rewritten or a duplicate omitted. Returning it
    // unconditionally makes the gateway mark the request "rewritten" and re-serialize + ship the whole
    // body over IPC (host: `if (next !== body) rewritten = true`), even when every image was passed
    // through untouched (WebP, under minBytes, an unsupported format, or a deadline that compressed
    // none). stats.saved is incremented by both omit() and a successful re-encode, so it is exactly
    // "something changed"; an unchanged request then takes the gateway's `unchanged` fast path.
    if (stats.saved > 0) return body;
  } catch (e) {
    if (snapshot) restoreBody(body, snapshot);
    console.log("squeeze(hooks): " + String(e));
  }
}
