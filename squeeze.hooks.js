// magpie 异步网关钩子。先用原图规划写入区，再压缩其中需要保留的图。
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { planImages, createImageDescriptorCache } from "./squeeze.images.js";
import { cloneBody, restoreBody } from "./squeeze.text.js";
import { collectRecallEntries, recallHashOf, resolveRecallOptions } from "./squeeze.recall.js";
import { appendEntries, listRecords, storeRoot } from "./squeeze.recall.store.js";
import { runSummarization } from "./squeeze.summary.js";
import { applyPreset } from "./squeeze.presets.js";

const DEFAULTS = {
  maxEdge: 1568, quality: 82, minBytes: 65536, keepPng: true, selfTimeoutMs: 2500, debug: false,
  // Bound full-resolution recompression to low-density, opaque 8-bit PNGs.
  losslessScreenshots: true, bppScreenshotMax: 0.5, maxScreenshotPixels: 16000000,
  // Regular RGB PNGs use libvips adaptive lossless filters when the input is small enough and
  // enough request time remains. Screenshot PNGs keep the faster filter-none recipe above.
  pngAdaptiveFiltering: true, pngAdaptiveMaxPixels: 2000000, pngAdaptiveMinRemainingMs: 1100,
  // Transparency is never flattened onto black: the legacy keepPng=false path would have turned transparent
  // pixels into black JPEG. Flattening is opt-in only, and composites over this background when enabled.
  alphaFlatten: false, alphaBg: "#ffffff"
};
const sharp = await import("sharp").then(mod => mod.default, () => null);
// v4 also includes the ordinary PNG adaptive-filter recipe. Recipe settings carry an explicit
// schema version and every output-affecting option (including mode/outputMime/pngFilter), so a
// recipe change invalidates old positive/no-benefit entries through the cache keys themselves while
// keeping the existing cache directory (img-v4) so users do not need a second cache tree.
const CODEC = "sharp-v4/" + (sharp ? sharp.versions.sharp + "/" + sharp.versions.vips : "unavailable");
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "magpie-squeeze", "img-v4");
const CACHE_SLOTS = 64;
// Keep successful encodes up to 4 MiB so full-resolution screenshots and larger resized images
// are reused across turns instead of paying sharp/libvips again. The cache is still bounded by
// the host's per-slot files and never stores an image above this limit. Positive records carry a
// SHA-256 digest of their base64 payload; missing or mismatched digests (old/tampered records) miss.
const MAX_CACHED_BYTES = 4 * 1024 * 1024;
// A successful encode that did not reach the 5% saving threshold leaves the request untouched. That
// decision is deterministic for a given original, MIME, recipe and encoder build, so remember it and
// do not re-encode the same image on later requests or after a host restart. Only the verdict and the
// keys are persisted (see loadDecision/storeDecision); the original image is never written to disk.
const DECISION_SUFFIX = ".none";
// Process-level caches are independent bounded LRUs: content descriptors, positive encodings and
// no-benefit verdicts. Each bounds both entry count and total charge; an oversized entry is not
// retained. Request-local outcomes and inflight descriptor promises have their own hard bounds.
const DESCRIPTOR_MAX_ENTRIES = 128;
const DESCRIPTOR_MAX_CHARS = 32 * 1024 * 1024;
const POSITIVE_MAX_ENTRIES = 64;
const POSITIVE_MAX_CHARS = 32 * 1024 * 1024;
const VERDICT_MAX_ENTRIES = 256;
const VERDICT_MAX_CHARS = 1024 * 1024;
const REQUEST_MAX_ENTRIES = 32;
const REQUEST_MAX_CHARS = 32 * 1024 * 1024;
const INFLIGHT_MAX_ENTRIES = 32;
const INFLIGHT_MAX_CHARS = 32 * 1024 * 1024;
const REQUEST_BYTES_MAX_ENTRIES = 64;
const REQUEST_BYTES_MAX_CHARS = 32 * 1024 * 1024;
const ENCODABLE_MIME = new Set(["image/png", "image/gif", "image/jpeg"]);
const RETRY = Symbol("squeeze-image-retry");
const DESCRIPTOR_ABORTED = Symbol("descriptor-aborted");
// Bounded lifetime of one shared descriptor job. A hung Sharp metadata call cannot pin an inflight
// key or block later requests past this bound; late settlement is ignored if the job expired.
const DESCRIPTOR_JOB_TIMEOUT_MS = 1500;
const DESCRIPTOR_JOB_OVERHEAD = 128;

function bytesOf(b64) {
  return Math.floor(b64.length * 3 / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
}

function createBoundedLru(maxEntries, maxCharge, chargeOf) {
  const map = new Map();
  let charge = 0;
  const stats = { hits: 0, misses: 0, sets: 0, evictions: 0 };
  const snapshot = () => ({ ...stats, entries: map.size, charge });
  function remove(key) {
    const entry = map.get(key);
    if (!entry) return false;
    map.delete(key);
    charge -= entry.charge;
    return true;
  }
  return {
    get(key, validate) {
      const entry = map.get(key);
      if (!entry) {
        stats.misses++;
        return undefined;
      }
      if (validate && !validate(entry.value)) {
        // A corrupted in-memory record is a safe miss and is dropped rather than trusted.
        remove(key);
        stats.misses++;
        return undefined;
      }
      map.delete(key);
      map.set(key, entry);
      stats.hits++;
      return entry.value;
    },
    set(key, value) {
      const cost = chargeOf(value, key);
      if (!Number.isFinite(cost) || cost < 0 || maxEntries <= 0 || cost > maxCharge) return false;
      if (map.has(key)) remove(key);
      while (map.size >= maxEntries || charge + cost > maxCharge) {
        if (!map.size) return false;
        const oldest = map.keys().next().value;
        remove(oldest);
        stats.evictions++;
      }
      map.set(key, { value, charge: cost });
      charge += cost;
      stats.sets++;
      return true;
    },
    delete(key) { return remove(key); },
    clear() {
      map.clear();
      charge = 0;
      stats.hits = 0; stats.misses = 0; stats.sets = 0; stats.evictions = 0;
    },
    corrupt() {
      for (const entry of map.values()) entry.value = { corrupted: true };
      return map.size;
    },
    stats: snapshot
  };
}

const descriptorCache = createBoundedLru(DESCRIPTOR_MAX_ENTRIES, DESCRIPTOR_MAX_CHARS,
  (desc, key) => key.length + 128);
const positiveCache = createBoundedLru(POSITIVE_MAX_ENTRIES, POSITIVE_MAX_CHARS,
  (rec, key) => key.length + (rec && typeof rec.b64 === "string" ? rec.b64.length : 0) + 64);
const verdictCache = createBoundedLru(VERDICT_MAX_ENTRIES, VERDICT_MAX_CHARS,
  (rec, key) => key.length + (rec && typeof rec.recipe === "string" ? rec.recipe.length : 0) + 160);
const descriptorInflight = new Map();
let descriptorInflightCharge = 0;
const testStats = {
  descriptorBuilds: 0, bytesComputations: 0, inflightHits: 0,
  requestOutcomeHits: 0, requestOutcomeMisses: 0
};

function createRequestImageState() {
  const bytesCache = createBoundedLru(REQUEST_BYTES_MAX_ENTRIES, REQUEST_BYTES_MAX_CHARS,
    (value, key) => key.length + 16);
  const descriptors = createBoundedLru(DESCRIPTOR_MAX_ENTRIES, DESCRIPTOR_MAX_CHARS,
    (value, key) => key.length + 160);
  const recipes = createBoundedLru(REQUEST_MAX_ENTRIES, REQUEST_MAX_CHARS,
    (value, key) => key.length + (value && typeof value.recipe === "string" ? value.recipe.length : 0) + 128);
  return {
    bytesOf(data) {
      const hit = bytesCache.get(data);
      if (hit !== undefined) return hit;
      testStats.bytesComputations++;
      const bytes = bytesOf(data);
      bytesCache.set(data, bytes);
      return bytes;
    },
    getDescriptor(data, mime) {
      const hit = descriptors.get(data);
      return hit && hit.mime === mime ? hit.descriptor : undefined;
    },
    setDescriptor(data, mime, descriptor) {
      descriptors.set(data, { mime, descriptor });
    },
    getRecipe(token) {
      return recipes.get(token);
    },
    setRecipe(token, info) {
      recipes.set(token, info);
    }
  };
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
  let appendResult;
  try {
    // Verify only hashes touched by this request after the store's eviction pass. The old path
    // listed every record a second time even though the warning only concerns these fresh entries.
    appendResult = appendEntries(root, fresh, { ...opts, verifyHashes: true }, session);
  } catch (e) {
    const why = e && e.message ? e.message : String(e);
    console.error("squeeze(hooks): recall log unavailable — stubs will carry tokens that cannot be resolved: " + why);
    return;
  }
  // appendEntries swallows per-entry write failures into its counters, so a partial append is
  // the same user-visible loss as a throw and is reported the same way. Its per-request hash
  // verification uses the same metadata/text-file completeness rule as listRecords, while
  // avoiding another full directory scan after the eviction pass. A duplicate result can share
  // one content hash with another facet, so the check is by hash rather than append count.
  const storedHashes = new Set(appendResult && Array.isArray(appendResult.availableHashes)
    ? appendResult.availableHashes : []);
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

const RECIPE_VERSION = 2;

function recipeSettings(mime, o, pngFilter = "", mode = "", outputMime = "") {
  // Every option that can change the encoder output for a given input must be in the key, or two
  // different recipes would share (and poison) one cache slot. Mode/outputMime are explicit, the
  // normalised MIME is lower-case, and remaining time only changes the recipe by selecting the
  // adaptive vs filter-none pngFilter above.
  return JSON.stringify([RECIPE_VERSION, CODEC, mime.toLowerCase(), mode, outputMime.toLowerCase(),
    o.maxEdge, o.quality, !!o.keepPng, !!o.losslessScreenshots, Number(o.bppScreenshotMax),
    Number(o.maxScreenshotPixels), !!o.pngAdaptiveFiltering, Number(o.pngAdaptiveMaxPixels),
    Number(o.pngAdaptiveMinRemainingMs), pngFilter, !!o.alphaFlatten, String(o.alphaBg)]);
}

function cacheKey(dataHash, settings) {
  // dataHash is computed once per encodable original descriptor. Keeping the original digest
  // as the cache input preserves collision resistance while avoiding a second pass over a large
  // base64 payload for the request/process/disk cache key.
  return createHash("sha256").update(settings).update("\0").update(dataHash).digest("hex");
}

// The planner hands over a MIME the planner validated, but a cached verdict must still bind to the
// normalised MIME that the decision used, so a differently-spelled alias cannot share it.
function decisionKey(key, mime, inputBytes, recipe) {
  return createHash("sha256").update("none\0").update(key).update("\0")
    .update(mime.toLowerCase()).update("\0").update(String(recipe)).update("\0")
    .update(String(inputBytes)).digest("hex");
}

const ALPHA_BG = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function validMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  if (meta.width !== undefined && !(typeof meta.width === "number" && Number.isFinite(meta.width) && meta.width > 0)) return false;
  if (meta.height !== undefined && !(typeof meta.height === "number" && Number.isFinite(meta.height) && meta.height > 0)) return false;
  return typeof meta.hasAlpha === "boolean";
}

function validDescriptor(desc, mime) {
  if (!desc || typeof desc !== "object" || Array.isArray(desc)) return false;
  if (desc.mime !== mime || typeof desc.rejected !== "boolean"
    || !Number.isSafeInteger(desc.inputBytes) || desc.inputBytes < 0
    || typeof desc.dataHash !== "string" || !/^[0-9a-f]{64}$/.test(desc.dataHash)) return false;
  if (desc.rejected) return desc.meta === null;
  return mime === "image/jpeg" ? desc.meta === null : validMeta(desc.meta);
}

function positiveDigest(b64) {
  return createHash("sha256").update(b64).digest("hex");
}

function validPositiveRec(rec, key, mime, inputBytes) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  return rec.key === key && rec.mime === mime && Number.isInteger(rec.bytes) && rec.bytes > 0
    && rec.bytes <= MAX_CACHED_BYTES && rec.bytes < inputBytes * 0.95 && typeof rec.b64 === "string"
    && rec.b64.length === 4 * Math.ceil(rec.bytes / 3) && bytesOf(rec.b64) === rec.bytes
    && typeof rec.digest === "string" && /^[0-9a-f]{64}$/.test(rec.digest)
    && positiveDigest(rec.b64) === rec.digest;
}

async function loadCached(file, key, mime, inputBytes, signal) {
  try {
    const json = await fs.readFile(file, { encoding: "utf8", signal });
    const rec = JSON.parse(json);
    if (validPositiveRec(rec, key, mime, inputBytes)) return rec;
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
// A bounded allowance for a clock that runs slightly ahead; a timestamp further in the future is
// invalid (not a longer TTL). Disk reads and the process verdict LRU share this one rule.
const DECISION_FUTURE_SKEW_MS = 5 * 60 * 1000;

function validDecisionRecord(rec, dkey, key, mime, recipe, inputBytes) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)
    || rec.v !== DECISION_VERSION || rec.dkey !== dkey || rec.key !== key
    || rec.mime !== mime || rec.recipe !== recipe || rec.bytes !== inputBytes
    || !Number.isFinite(rec.at)) return false;
  const age = Date.now() - rec.at;
  return age >= -DECISION_FUTURE_SKEW_MS && age < DECISION_TTL_MS;
}

async function loadDecision(file, dkey, key, mime, recipe, inputBytes, signal) {
  try {
    const raw = await fs.readFile(file, { encoding: "utf8", signal });
    const rec = JSON.parse(raw);
    // A verdict for a different original, MIME, recipe or size is a miss: never reuse it.
    if (validDecisionRecord(rec, dkey, key, mime, recipe, inputBytes)) {
      return { rec, digest: createHash("sha256").update(raw).digest("hex") };
    }
  } catch {
    // Missing, unreadable, truncated or corrupted entries are misses; they must never block encoding.
  }
  return null;
}

// Remove only the exact record this request published. A shared bucket may have been overwritten
// by a concurrent writer with another key/record; that file must be left untouched.
async function removeRecordIfExact(file, json) {
  try {
    const raw = await fs.readFile(file, "utf8");
    if (raw.trim() === json) await fs.unlink(file).catch(() => {});
  } catch {
    // Missing or unreadable bucket: nothing to roll back.
  }
}

async function storeDecision(file, dkey, key, mime, recipe, inputBytes, request) {
  let tmp;
  try {
    await fs.mkdir(CACHE, { recursive: true });
    if (!request.live()) return null;
    const rec = {
      v: DECISION_VERSION, dkey, key, mime: mime.toLowerCase(), recipe, bytes: inputBytes, at: Date.now()
    };
    const json = JSON.stringify(rec);
    // A dedicated file per decision; concurrent writers to the same original publish the same verdict.
    tmp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, json, { signal: request.signal, flag: "wx" });
    if (!request.live()) return null;
    await fs.rename(tmp, file);
    tmp = undefined;
    // rename() cannot take an abort signal: if the request died while it was in flight, withdraw
    // this request's record only if the bucket still contains our exact payload.
    if (!request.live()) {
      await removeRecordIfExact(file, json);
      return null;
    }
    return json;
  } catch {
    // A read-only or full cache must not fail the request; the image simply stays as it is.
    return null;
  } finally {
    if (tmp) await fs.unlink(tmp).catch(() => {});
  }
}

// A cheap identity for the on-disk verdict so a corrupted or externally replaced file is a miss even
// when the process-level verdict LRU still holds the earlier decision.
async function decisionFileSignature(file) {
  try {
    const st = await fs.stat(file, { bigint: true });
    return st.size + ":" + st.mtimeNs + ":" + st.ctimeNs + ":" + st.ino;
  } catch {
    return null;
  }
}

async function decisionFileDigest(file) {
  try {
    const raw = await fs.readFile(file);
    return createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

// One stable file name per decision key, in the same directory and slot layout as the image cache.
function decisionFile(dkey) {
  return join(CACHE, parseInt(dkey.slice(0, 2), 16) % CACHE_SLOTS + DECISION_SUFFIX);
}

async function storeCached(file, rec, request) {
  let tmp;
  const json = JSON.stringify(rec);
  try {
    await fs.mkdir(CACHE, { recursive: true });
    if (!request.live()) return null;
    // Concurrent writers may share a bucket. Publish a complete entry with its full key.
    tmp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, json, { signal: request.signal, flag: "wx" });
    if (!request.live()) return null;
    await fs.rename(tmp, file);
    tmp = undefined;
    // rename() cannot take an abort signal: roll back our exact record if abort raced the publish.
    if (!request.live()) {
      await removeRecordIfExact(file, json);
      return null;
    }
    return json;
  } catch {
    // A read-only or full cache must not discard a successful compression.
    return null;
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

async function buildDescriptor(data, mime, inputBytes) {
  testStats.descriptorBuilds++;
  const bytes = Number.isSafeInteger(inputBytes) && inputBytes >= 0 ? inputBytes : bytesOf(data);
  const dataHash = createHash("sha256").update(data).digest("hex");
  const input = Buffer.from(data, "base64");
  const rejected = { mime, inputBytes: bytes, dataHash, rejected: true, meta: null };
  if (mime === "image/png") {
    if (!staticPng(input)) return rejected;
    const meta = await sharp(input).metadata();
    if (!meta || meta.format !== "png" || meta.depth !== "uchar") return rejected;
    return { mime, inputBytes: bytes, dataHash, rejected: false, meta: {
      width: meta.width, height: meta.height, hasAlpha: !!meta.hasAlpha
    } };
  }
  if (mime === "image/gif") {
    const header = input.toString("latin1", 0, 6);
    if (header !== "GIF87a" && header !== "GIF89a") return rejected;
    const meta = await sharp(input).metadata();
    if (!meta || meta.format !== "gif" || meta.pages !== 1 || gifAlphaProfile(input).alpha) return rejected;
    return { mime, inputBytes: bytes, dataHash, rejected: false, meta: {
      width: meta.width, height: meta.height, hasAlpha: false
    } };
  }
  if (input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) return rejected;
  return { mime, inputBytes: bytes, dataHash, rejected: false, meta: null };
}

function detachDescriptorEntry(key, entry) {
  if (descriptorInflight.get(key) === entry) {
    descriptorInflight.delete(key);
    descriptorInflightCharge -= entry.charge;
  }
}

// One descriptor job shared by concurrent waiters. Its pending charge is only the key length plus
// fixed overhead (no requestState/bytes/recipe maps), and it owns an independent timeout so a
// never-settling metadata call cannot pin the inflight key forever. Late settlement never publishes
// or overwrites a newer job because publication is gated on this exact entry still being current.
function startDescriptorJob(key, data, mime, inputBytes) {
  const entry = { promise: null, charge: key.length + DESCRIPTOR_JOB_OVERHEAD, timedOut: false, timer: null };
  let settle, fail;
  entry.promise = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  entry.promise.catch(() => {}); // handled even when every waiter aborted
  const raw = buildDescriptor(data, mime, inputBytes);
  entry.timer = setTimeout(() => {
    if (entry.timedOut) return;
    entry.timedOut = true;
    detachDescriptorEntry(key, entry);
    fail(new Error("squeeze(hooks): descriptor metadata timeout"));
  }, DESCRIPTOR_JOB_TIMEOUT_MS);
  raw.then((desc) => {
    if (entry.timedOut) return;
    clearTimeout(entry.timer);
    entry.timer = null;
    if (descriptorInflight.get(key) === entry) {
      descriptorCache.set(key, desc);
      detachDescriptorEntry(key, entry);
    }
    settle(desc);
  }, (err) => {
    if (entry.timedOut) return;
    entry.timedOut = true;
    clearTimeout(entry.timer);
    entry.timer = null;
    detachDescriptorEntry(key, entry);
    fail(err);
  });
  return entry;
}

function waitForDescriptorEntry(key, entry, request) {
  const signal = request && request.signal;
  if (!signal) return entry.promise;
  if (signal.aborted) {
    detachDescriptorEntry(key, entry);
    return Promise.reject(DESCRIPTOR_ABORTED);
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      // Stop sharing this pending job with later requests; a healthy waiter (if any) can still
      // receive the old result, but a new request must be free to start a fresh descriptor job.
      detachDescriptorEntry(key, entry);
      reject(DESCRIPTOR_ABORTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([entry.promise, aborted]).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

async function getDescriptor(data, mime, requestState, request) {
  const local = requestState ? requestState.getDescriptor(data, mime) : undefined;
  if (local) return local;
  const key = mime + "\n" + data;
  const cached = descriptorCache.get(key, desc => validDescriptor(desc, mime));
  if (cached) {
    if (requestState) requestState.setDescriptor(data, mime, cached);
    return cached;
  }
  let entry = descriptorInflight.get(key);
  if (entry) {
    testStats.inflightHits++;
  } else {
    // Capture numeric content facts, never requestState itself, so a shared promise does not retain
    // the first caller's whole request caches.
    const inputBytes = requestState ? requestState.bytesOf(data) : bytesOf(data);
    entry = startDescriptorJob(key, data, mime, inputBytes);
    if (entry.charge <= INFLIGHT_MAX_CHARS && descriptorInflight.size < INFLIGHT_MAX_ENTRIES
      && descriptorInflightCharge + entry.charge <= INFLIGHT_MAX_CHARS) {
      descriptorInflight.set(key, entry);
      descriptorInflightCharge += entry.charge;
    }
  }
  const desc = await waitForDescriptorEntry(key, entry, request);
  if (requestState) requestState.setDescriptor(data, mime, desc);
  return desc;
}

function deriveRecipe(desc, mime, o, request, requestState) {
  const isPng = mime === "image/png";
  const inputBytes = desc.inputBytes;
  const meta = desc.meta;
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
  let alphaRejected = false;
  if (mode === "jpeg" && isPng && meta && meta.hasAlpha) {
    if (!o.alphaFlatten || !ALPHA_BG.test(String(o.alphaBg))) alphaRejected = true;
    else flatten = true;
  }

  // Decide the PNG filter before reading either cache. A request that is near its deadline gets a
  // separate filter-none recipe, so a prior fast fallback cannot prevent a later request with time
  // from trying the adaptive lossless recipe. Within a request the full recipe key (including this
  // filter) is what request-local outcome reuse uses, so adaptive and none never cross-hit.
  let adaptivePng = false;
  if (mode === "pngKeep") {
    const remaining = typeof request.remainingMs === "function"
      ? request.remainingMs() : Math.max(0, request.until - performance.now());
    const adaptiveMaxPixels = Number(o.pngAdaptiveMaxPixels);
    const adaptiveMinRemainingMs = Number(o.pngAdaptiveMinRemainingMs);
    adaptivePng = o.pngAdaptiveFiltering !== false && !(meta && meta.hasAlpha)
      && Number.isFinite(adaptiveMaxPixels) && pixels <= adaptiveMaxPixels
      && inputBytes / pixels > Number(o.bppScreenshotMax)
      && Number.isFinite(adaptiveMinRemainingMs) && remaining >= adaptiveMinRemainingMs;
  }
  const pngFilter = mode === "pngKeep" ? (adaptivePng ? "adaptive" : "none") : "";
  // Within one request the options are fixed, so the full key can be reused for repeated identical
  // originals with the same effective filter recipe without repeating the key digest.
  const token = [desc.dataHash, pngFilter, mode, outputMime, alphaRejected ? "1" : "0", flatten ? "1" : "0"].join("\0");
  const cached = requestState ? requestState.getRecipe(token) : undefined;
  if (cached) return { ...cached, adaptivePng, flatten, alphaRejected };
  const settings = recipeSettings(mime, o, pngFilter, mode, outputMime);
  const key = cacheKey(desc.dataHash, settings);
  const info = { key, recipe: mode + "|" + settings, mode, outputMime, pngFilter, adaptivePng, flatten, alphaRejected };
  if (requestState) requestState.setRecipe(token, info);
  return info;
}

async function shrink(desc, data, mime, info, o, request) {
  const { key, recipe, mode, outputMime, pngFilter, adaptivePng, flatten, alphaRejected } = info;
  if (alphaRejected) return null; // definitive pass-through for this recipe; no verdict/positive write
  const inputBytes = desc.inputBytes;
  // Process-level positive cache first; the record is validated against this exact full recipe key.
  const memCached = positiveCache.get(key, rec => validPositiveRec(rec, key, outputMime, inputBytes));
  if (memCached) return memCached;
  if (!request.live()) return RETRY;

  const dkey = decisionKey(key, mime, inputBytes, recipe);
  const dfile = decisionFile(dkey);
  const verdict = verdictCache.get(dkey, rec => validDecisionRecord(rec, dkey, key, mime, recipe, inputBytes));
  if (verdict) {
    // If the verdict was backed by a file, make sure that file was not corrupted/replaced since.
    if (verdict.fileSig == null) return null;
    const sig = await decisionFileSignature(dfile);
    let hit = sig == null; // a missing disk file does not invalidate the process-level verdict
    if (!hit && sig === verdict.fileSig) {
      // Filesystem timestamps can be too coarse to notice a same-size rewrite in the same tick, so
      // verify the content digest for entries populated very recently before trusting the stat.
      if (verdict.fileDigest && Date.now() - (verdict.cachedAt || 0) < 2000) {
        hit = (await decisionFileDigest(dfile)) === verdict.fileDigest;
      } else {
        hit = true;
      }
    }
    if (hit) return null;
    verdictCache.delete(dkey);
  }
  if (!request.live()) return RETRY;

  const bucket = parseInt(key.slice(0, 2), 16) % CACHE_SLOTS;
  const file = join(CACHE, bucket + ".json");
  // The positive disk cache keeps the 64-slot bucket layout; a cache hit still reuses the stored
  // encoding once its key, shape and content digest all validate.
  const cached = await loadCached(file, key, outputMime, inputBytes, request.signal);
  if (cached) {
    if (request.live()) positiveCache.set(key, cached);
    return cached;
  }
  if (!request.live()) return RETRY;

  // A previously recorded "no benefit" verdict is only valid for the same original, normalised MIME,
  // recipe and input size. It skips the encoder entirely; no image bytes are stored in it.
  const decision = await loadDecision(dfile, dkey, key, mime, recipe, inputBytes, request.signal);
  if (decision) {
    if (request.live()) {
      const sig = await decisionFileSignature(dfile);
      if (request.live()) verdictCache.set(dkey, sig == null ? decision.rec : {
        ...decision.rec, fileSig: sig, fileDigest: decision.digest, cachedAt: Date.now()
      });
    }
    return null;
  }
  // An aborted decision read must not start an encode with no time left.
  if (!request.live()) return RETRY;

  // libvips has whole-second granularity; the caller also gates writes at the actual deadline.
  const seconds = Math.max(1, Math.min(3600, Math.ceil((request.until - performance.now()) / 1000)));
  const resize = s => s.resize({ width: o.maxEdge, height: o.maxEdge, fit: "inside", withoutEnlargement: true });
  const input = Buffer.from(data, "base64");

  let out;
  if (mode === "screenshot") {
    // Preserve the stored samples and their ICC profile, and keep EXIF orientation without rotating.
    out = await sharp(input, { failOn: "none" })
      // Keep the screenshot recipe stable and filter-none. The 5% wire-saving gate below still
      // keeps the original when a particular image does not benefit.
      .png({ compressionLevel: 9 }).keepMetadata()
      .timeout({ seconds }).toBuffer();
  } else if (mode === "pngKeep") {
    // Keep the alpha channel when resizing a PNG. Adaptive filtering is limited to ordinary RGB
    // PNGs outside the screenshot path: transparent images and low-density screenshots retain the
    // stable filter-none recipe, while photo-like PNGs get the lossless compression opportunity.
    const pngOptions = { compressionLevel: 9 };
    if (adaptivePng) pngOptions.adaptiveFiltering = true;
    out = await resize(sharp(input, { failOn: "none" }).rotate()).png(pngOptions)
      .timeout({ seconds }).toBuffer();
  } else {
    let p = sharp(input, { failOn: "none" }).rotate();
    if (flatten) p = p.flatten({ background: String(o.alphaBg) });
    out = await resize(p).jpeg({ quality: o.quality, mozjpeg: true }).timeout({ seconds }).toBuffer();
  }

  if (!request.live()) {
    // The deadline or a cancellation cut the encode short: do not remember this outcome, so a later
    // request with enough budget can try again instead of inheriting a bogus verdict.
    return RETRY;
  }
  if (out.length >= inputBytes * 0.95) {
    // The encode completed but did not reach the 5% saving threshold. The original is kept; record the
    // deterministic verdict so the same image is not decoded and encoded again on later requests. The
    // verdict is keyed by the original + MIME + recipe + size; any influencing option change misses it.
    const stored = await storeDecision(dfile, dkey, key, mime, recipe, inputBytes, request);
    if (!request.live()) {
      if (stored) await removeRecordIfExact(dfile, stored);
      return RETRY;
    }
    const sig = stored ? await decisionFileSignature(dfile) : null;
    if (!request.live()) {
      if (stored) await removeRecordIfExact(dfile, stored);
      return RETRY;
    }
    const digest = stored ? createHash("sha256").update(stored).digest("hex") : null;
    verdictCache.set(dkey, {
      v: DECISION_VERSION, dkey, key, mime, recipe, bytes: inputBytes, at: Date.now(),
      fileSig: sig, fileDigest: digest, cachedAt: Date.now()
    });
    return null;
  }
  const b64 = out.toString("base64");
  const rec = { key, mime: outputMime, b64, bytes: out.length, digest: positiveDigest(b64) };
  let storedPositive = null;
  if (rec.bytes <= MAX_CACHED_BYTES && request.live()) storedPositive = await storeCached(file, rec, request);
  if (!request.live()) {
    if (storedPositive) await removeRecordIfExact(file, storedPositive);
    return RETRY;
  }
  if (rec.bytes <= MAX_CACHED_BYTES) positiveCache.set(key, rec);
  return rec;
}

// imageStart is when the image stage begins (after summarization), so the summary call's
// duration cannot consume the image selfTimeoutMs. gatewayStart is the start of the whole
// request: the host's gatewayTimeoutMs is a cap on the total hook time and stays measured
// from there. If that gateway deadline has already passed, until <= now and live() is false
// before the first encode, so no image encoding starts.
function requestDeadline(imageStart, o, parent, gatewayStart = imageStart) {
  const selfMs = Number(o.selfTimeoutMs);
  const gateway = Number(o.gatewayTimeoutMs);
  const cap = 0x7fffffff;
  const selfUntil = imageStart + Math.max(0, Math.min(
    Number.isFinite(selfMs) ? selfMs : DEFAULTS.selfTimeoutMs, cap));
  const gatewayUntil = Number.isFinite(gateway) && gateway > 0
    ? gatewayStart + Math.min(gateway, cap) : Infinity;
  const until = Math.min(selfUntil, gatewayUntil);
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const stopped = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  const timer = setTimeout(abort, Math.max(0, until - performance.now()));
  parent?.addEventListener("abort", abort, { once: true });
  if (parent?.aborted) abort();
  return {
    until, signal, stopped,
    remainingMs() {
      return Math.max(0, until - performance.now());
    },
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

async function compress(slots, o, request, stats, beforeWrite, imageState) {
  // Request-local outcome reuse is keyed by the full recipe/image key (CODEC + MIME + mode +
  // outputMime + every encoder option + pngFilter + data hash), never by dataHash+MIME alone, so an
  // adaptive and a filter-none recipe cannot reuse each other's result. Bounded like the old memo.
  const outcomes = createBoundedLru(REQUEST_MAX_ENTRIES, REQUEST_MAX_CHARS,
    (entry, key) => key.length + (entry.rec && typeof entry.rec.b64 === "string" ? entry.rec.b64.length : 0) + 64);
  for (const slot of slots) {
    if (!request.live()) break;
    try {
      // Pass-through formats are skipped before touching the payload: no hash, no decode, no
      // descriptor and no cache lookup for WebP or any other non png/gif/jpeg MIME.
      const mime = String(slot.mime()).toLowerCase();
      if (!ENCODABLE_MIME.has(mime)) continue;
      const data = slot.data();
      const desc = await getDescriptor(data, mime, imageState, request);
      if (!request.live()) break;
      if (desc.rejected) continue;
      const info = deriveRecipe(desc, mime, o, request, imageState);
      const cached = outcomes.get(info.key);
      let rec;
      if (cached !== undefined) {
        testStats.requestOutcomeHits++;
        rec = cached.rec;
      } else {
        testStats.requestOutcomeMisses++;
        const result = await shrink(desc, data, mime, info, o, request);
        if (result !== RETRY) {
          if (request.live()) outcomes.set(info.key, { rec: result });
          rec = result;
        } else {
          rec = null;
        }
      }
      if (rec && request.live()) {
        // stats.saved counts only a write that actually committed through the beforeWrite gate.
        if (slot.put(rec.b64, rec.mime, beforeWrite)) {
          stats.saved += desc.inputBytes - rec.bytes;
        } else if (beforeWrite) {
          // A vetoed snapshot write must stop the candidate loop instead of encoding/writing cache
          // entries for later slots after the transaction has already failed closed.
          let allowed = true;
          try { allowed = beforeWrite() !== false; } catch { allowed = false; }
          if (!allowed) break;
        }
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
  let snapshotAttempted = false;
  let snapshotFailed = false;
  try {
    if (!body || typeof body !== "object" || !ctx || ctx.signal?.aborted) return;
    const takeSnapshot = () => {
      if (snapshotAttempted) return !snapshotFailed && snapshot !== null;
      snapshotAttempted = true;
      try {
        snapshot = cloneBody(body);
        return snapshot !== null;
      } catch {
        snapshot = null;
        snapshotFailed = true;
        return false;
      }
    };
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
    // seconds, and bounding it by the 2500 ms image deadline would abort every call. Image
    // selfTimeoutMs starts after the summary finishes (imageStart below), while the host's
    // gatewayTimeoutMs still bounds the whole hook from `start`.
    let summarySaved = 0;
    let summaryApplied = false;
    try {
      const res = await runSummarization(body, { ...ctx, options: resolvedOptions }, takeSnapshot);
      if (res.applied) {
        summaryApplied = true;
        summarySaved = Math.max(0, res.savedChars);
        // Audit the summary itself in the recall log (the span's originals were logged
        // above, from the pristine body). Best-effort: logging must never fail the request,
        // and the audit record must obey the same recall off-switch as every other entry.
        const recallOpts = resolveRecallOptions(o.recall);
        if (recallOpts.enabled) {
          try {
            let session = null;
            try { session = ctx.session == null ? null : String(ctx.session).slice(0, 128); } catch { session = null; }
            appendEntries(storeRoot(),
              [{ label: res.summaryLabel, text: res.summaryText, tool: "summarize" }],
              recallOpts, session);
          } catch { /* summary audit logging must never fail the request */ }
        }
        if (o.debug) console.log(`squeeze(hooks): summary applied span=${res.spanRows} rows saved=${summarySaved}`);
      }
    } catch { /* summarization must never fail the request */ }
    if (snapshotFailed) {
      ctx.report?.("skipped", 0);
      return;
    }
    // Image selfTimeoutMs is budgeted from here, after summarization; the gateway cap is
    // still measured from the request start (`start`).
    const imageStart = performance.now();
    // The hook runs before the middleware, so its duplicate excavation is governed by the same
    // transaction: a planner that ran out of budget while certifying the history planned nothing.
    const planCache = createImageDescriptorCache();
    const slots = planImages(body, ctx.protocol, o, { failed: false }, planCache);
    if (!slots.length) {
      // No image work, but a summary may still have rewritten the request: hand the body back
      // so the gateway sees the change instead of taking the `unchanged` fast path.
      ctx.report?.(summaryApplied ? "ready" : "empty", summarySaved);
      if (summaryApplied) return body;
      return;
    }

    const stats = { saved: summarySaved };
    const candidates = [];
    const imageState = createRequestImageState();
    let omitted = 0;
    for (const slot of slots) {
      // An image inside an error result is kept verbatim by the planner; never re-encode it here either.
      if (slot.errorResult) continue;
      // Only count a removal that actually happened: slot.omit() returns false when the retained origin
      // vanished or the slot is no longer writable, in which case the bytes are still sent.
      if (slot.duplicate) {
        const bytes = imageState.bytesOf(slot.data());
        if (slot.omit(takeSnapshot)) {
          stats.saved += bytes; // Removed image bytes, excluding the replacement text.
          omitted++;
        }
        if (snapshotFailed) break;
      } else if (sharp) {
        // Non-encodable formats (WebP etc.) pass straight through before data(), bytes, hash,
        // descriptor, decode or cache work. bytesOf is memoized per request by payload.
        const mime = String(slot.mime()).toLowerCase();
        if (!ENCODABLE_MIME.has(mime)) continue;
        if (imageState.bytesOf(slot.data()) >= o.minBytes) candidates.push(slot);
      }
    }
    if (snapshotFailed) {
      ctx.report?.("skipped", 0);
      return;
    }
    if (candidates.length) {
      // Fail closed on the transaction snapshot before any Sharp encoding or cache mutation: a
      // single non-duplicate candidate must not be encoded/cached when the body cannot be cloned.
      if (!takeSnapshot()) {
        ctx.report?.("skipped", 0);
        return;
      }
      const request = requestDeadline(imageStart, o, ctx.signal, start);
      try {
        await Promise.race([compress(candidates, o, request, stats, takeSnapshot, imageState), request.stopped]);
      } finally {
        request.close();
      }
    }
    if (snapshotFailed) {
      ctx.report?.("skipped", 0);
      return;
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
// Test-only cache diagnostics/reset. No production configuration is exposed here; the plugin
// options never reach these limits.
export function resetImageCachesForTests() {
  descriptorCache.clear();
  positiveCache.clear();
  verdictCache.clear();
  descriptorInflight.clear();
  descriptorInflightCharge = 0;
  testStats.descriptorBuilds = 0;
  testStats.bytesComputations = 0;
  testStats.inflightHits = 0;
  testStats.requestOutcomeHits = 0;
  testStats.requestOutcomeMisses = 0;
}

export function imageCacheStatsForTests() {
  return {
    descriptor: descriptorCache.stats(),
    positive: positiveCache.stats(),
    verdict: verdictCache.stats(),
    inflight: { entries: descriptorInflight.size, charge: descriptorInflightCharge },
    ...testStats
  };
}

export function corruptImageCacheForTests(kind) {
  if (kind === "descriptor") return descriptorCache.corrupt();
  if (kind === "positive") return positiveCache.corrupt();
  if (kind === "verdict") return verdictCache.corrupt();
  return 0;
}

