// Offline deterministic performance benchmark for magpie-squeeze.
//
//   node scripts/bench.mjs [--smoke] [--json] [--out <path>]
//   npm run bench            # full matrix: 1/10/50 MiB middleware, long history, images, lazy/rollback
//   npm run bench:smoke      # small CI-safe subset
//
// Covers: context middleware on 1/10/50 MiB Anthropic bodies (default options, two turns for prefix
// reuse), long-history prune scan (preparePrune + planPrune), duplicate-image planning and hook
// encoding (icon.png fixture, throwaway image cache), the no-rewrite lazy-snapshot path (all
// rewrite switches off; asserts structuredClone is never called) and the explicit byte-for-byte
// rollback path (all README off switches; asserts the body is unchanged).
//
// Reports timings, wire bytes saved, prefix reuse, approximate process memory and environment info.
// There are NO timing thresholds: CI smoke only fails if a deterministic functional invariant breaks
// (e.g. rollback mutates the body). No network, no model calls, no fixture writes outside os.tmpdir.

import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir, cpus, totalmem, platform, arch, release } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../squeeze.middleware.js";
import { measureWireBytes, getMetricsSnapshot, resetMetrics } from "../squeeze.metrics.js";
import { preparePrune, planPrune } from "../squeeze.prune.js";
import { planImages, omitDuplicates } from "../squeeze.images.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const MIB = 1024 * 1024;
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const percent = (saved, before) => (before > 0 ? Math.round((saved / before) * 10000) / 100 : 0);

const MIDDLEWARE_OPTIONS = { metrics: true, cacheControl: "off" };
// README "one-line byte-for-byte rollback" + imageDedupe:false for images.
const ROLLBACK_OPTIONS = {
  toolDedupe: false, historyPrune: false, inputPrune: false,
  snapshotFold: false, historyTrim: false, imageDedupe: false,
  cacheControl: "off",
};
const NOOP_OPTIONS = { ...ROLLBACK_OPTIONS, recall: false };
const ENCODE_OPTIONS = {
  imageDedupe: false, minBytes: 1, keepPng: false, alphaFlatten: true, alphaBg: "#ffffff",
  quality: 82, maxEdge: 1568, selfTimeoutMs: 2500, recall: false, cacheControl: "off",
};

function parseArgs(argv) {
  const args = { smoke: false, json: false, out: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--smoke") args.smoke = true;
    else if (a === "--json") args.json = true;
    else if (a === "--out") {
      const v = argv[++i];
      if (!v) throw new Error("--out requires a path");
      args.out = resolve(process.cwd(), v);
    } else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error("unknown argument: " + a);
  }
  return args;
}

// Deterministic printable-ASCII filler. Must not start with "{" or "[" so historyPrune's structured
// payload veto does not mistake it for a JSON envelope.
function filler(tag, chars) {
  const unit = tag + " line read value=0123456789 abcdefghijklmnopqrstuvwxyz\n";
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

function quiet(fn) {
  const real = console.log;
  console.log = (...a) => console.error(...a);
  try { return fn(); } finally { console.log = real; }
}

async function quietAsync(fn) {
  const real = console.log;
  console.log = (...a) => console.error(...a);
  try { return await fn(); } finally { console.log = real; }
}

function wireStats(before, after) {
  const saved = Math.max(0, before - after);
  return {
    wireBeforeBytes: before,
    wireAfterBytes: after,
    wireSavedBytes: saved,
    wireSavingsPct: percent(saved, before),
  };
}

// Same semantics as scripts/replay.mjs: turn t reuses turn t-1's prefix only when the whole previous
// rewritten request still appears byte-identical as the leading messages of turn t's request.
function prefixReused(prevMessages, curMessages) {
  if (!prevMessages || prevMessages.length === 0) return null;
  if (!Array.isArray(curMessages) || curMessages.length < prevMessages.length) return false;
  for (let i = 0; i < prevMessages.length; i++) {
    if (JSON.stringify(prevMessages[i]) !== JSON.stringify(curMessages[i])) return false;
  }
  return true;
}

// 12 history Read exchanges + a current duplicate Read. Turn 2 (extra) appends one more exchange
// after turn 1's messages, exactly like a growing transcript.
function buildContextBody(targetBytes, { extra = false } = {}) {
  const H = 12;
  const per = Math.floor(targetBytes / (H + 1));
  const messages = [{ role: "user", content: "go" }];
  let first = "";
  for (let i = 0; i < H; i++) {
    const out = filler("hist" + i, per);
    if (i === 0) first = out;
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "h" + i, name: "Read", input: { file_path: "/src/file" + i + ".js" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "h" + i, content: out }] });
  }
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "Read", input: { file_path: "/src/file0.js" } }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: first }] });
  if (extra) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "next", name: "Read", input: { file_path: "/src/next.js" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "next", content: filler("next", 4096) }] });
  }
  return { model: "claude", system: "You are a careful coding agent.", messages };
}

function buildLongHistoryBody(exchanges, per) {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < exchanges; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "h" + i, name: "Read", input: { file_path: "/src/f" + i + ".js" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "h" + i, content: filler("hist" + i, per) }] });
  }
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "cur", name: "Read", input: { file_path: "/src/cur.js" } }] });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "cur", content: filler("cur", per) }] });
  return { model: "claude", system: "s", messages };
}

function anthropicImage(iconB64) {
  return { type: "image", source: { type: "base64", media_type: "image/png", data: iconB64 } };
}

function buildImagePlanBody(iconB64, currentCopies, historyCopies) {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < historyCopies; i++) {
    messages.push({ role: "assistant", content: [{ type: "text", text: "seen " + i }] });
    messages.push({ role: "user", content: [{ type: "text", text: "history " + i }, anthropicImage(iconB64)] });
  }
  const blocks = [{ type: "text", text: "compare these" }];
  for (let i = 0; i < currentCopies; i++) blocks.push(anthropicImage(iconB64));
  messages.push({ role: "user", content: blocks });
  return { model: "claude", system: "s", messages };
}

function buildChatImageBody(iconB64, copies) {
  const blocks = [{ type: "text", text: "describe these screenshots" }];
  for (let i = 0; i < copies; i++) {
    blocks.push({ type: "image_url", image_url: { url: "data:image/png;base64," + iconB64 } });
  }
  return { model: "gpt-4o", messages: [{ role: "user", content: blocks }] };
}

function buildRollbackBody(iconB64) {
  const long = filler("rollback", 12000);
  const img = () => anthropicImage(iconB64);
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < 3; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "h" + i, name: "Read", input: { file_path: "/src/a.js" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "h" + i, content: long }] });
  }
  messages.push({ role: "assistant", content: [{ type: "text", text: "here are screenshots" }] });
  messages.push({ role: "user", content: [{ type: "text", text: "compare" }, img(), img()] });
  return { model: "claude", system: "s", messages };
}

function middlewareCase({ mb, reps, extraOptions = {} }) {
  const target = mb * MIB;
  const options = { ...MIDDLEWARE_OPTIONS, ...extraOptions };
  let best = Infinity;
  let beforeBytes = 0, afterBytes = 0, lastBody = null, lastMetrics = null;
  for (let r = 0; r < reps; r++) {
    const body = buildContextBody(target);
    beforeBytes = measureWireBytes(body);
    resetMetrics();
    const t0 = performance.now();
    quiet(() => onRequest(body, { protocol: "anthropic", options: { ...options } }));
    const ms = performance.now() - t0;
    afterBytes = measureWireBytes(body);
    if (ms < best) best = ms;
    lastBody = body;
    const snap = getMetricsSnapshot();
    const rec = snap.recent[snap.recent.length - 1] || null;
    lastMetrics = rec ? { skipReason: rec.skipReason, stages: rec.stages } : null;
  }
  const turn2 = buildContextBody(target, { extra: true });
  quiet(() => onRequest(turn2, { protocol: "anthropic", options: { ...options } }));
  return {
    timeMs: round2(best),
    runs: reps,
    nominalMiB: mb,
    ...wireStats(beforeBytes, afterBytes),
    prefixReuse: prefixReused(lastBody.messages, turn2.messages),
    skipReason: lastMetrics ? lastMetrics.skipReason : null,
    stages: lastMetrics ? lastMetrics.stages : null,
  };
}

function longHistoryCase({ exchanges, per = 6000, reps }) {
  let best = Infinity, bestPrep = 0, bestPlan = 0, planned = 0;
  let beforeBytes = 0, afterBytes = 0, rows = 0;
  for (let r = 0; r < reps; r++) {
    const body = buildLongHistoryBody(exchanges, per);
    rows = body.messages.length;
    beforeBytes = measureWireBytes(body);
    const t0 = performance.now();
    const guard = preparePrune(body, "anthropic", { triggerBytes: 200000, targetBytes: 100000 });
    if (!guard) throw new Error("long-history-scan: preparePrune returned null");
    const t1 = performance.now();
    const plan = planPrune(guard.rows, "anthropic", guard);
    for (const p of plan) p.obj[p.key] = p.marker;
    const t2 = performance.now();
    afterBytes = measureWireBytes(body);
    const total = (t1 - t0) + (t2 - t1);
    if (total < best) { best = total; bestPrep = t1 - t0; bestPlan = t2 - t1; planned = plan.length; }
  }
  return {
    timeMs: round2(best), runs: reps, exchanges, rows,
    prepareMs: round2(bestPrep), planMs: round2(bestPlan), plannedMarkers: planned,
    ...wireStats(beforeBytes, afterBytes), prefixReuse: null,
  };
}

function imagePlanCase({ iconB64, currentCopies, historyCopies, reps }) {
  let best = Infinity, omitted = 0, slotsCount = 0, beforeBytes = 0, afterBytes = 0;
  for (let r = 0; r < reps; r++) {
    const body = buildImagePlanBody(iconB64, currentCopies, historyCopies);
    beforeBytes = measureWireBytes(body);
    const t0 = performance.now();
    const slots = planImages(body, "anthropic", {});
    const n = omitDuplicates(slots, null);
    const ms = performance.now() - t0;
    afterBytes = measureWireBytes(body);
    if (ms < best) { best = ms; omitted = n; slotsCount = slots.length; }
  }
  return {
    timeMs: round2(best), runs: reps, copies: currentCopies + historyCopies, slots: slotsCount,
    duplicatesOmitted: omitted, ...wireStats(beforeBytes, afterBytes), prefixReuse: null,
  };
}

export async function encodeCase({ iconB64, copies, sharpAvailable }) {
  if (!sharpAvailable) {
    return { skipped: true, reason: "sharp unavailable", sharp: false, timeMs: null, runs: 0,
      ...wireStats(0, 0), prefixReuse: null };
  }
  const oldCache = process.env.XDG_CACHE_HOME;
  const tmp = mkdtempSync(join(tmpdir(), "magpie-squeeze-bench-"));
  process.env.XDG_CACHE_HOME = tmp;
  try {
    const { onRequest: onHookRequest } = await import("../squeeze.hooks.js");
    const runOnce = async () => {
      const body = buildChatImageBody(iconB64, copies);
      const before = measureWireBytes(body);
      let report = null;
      const t0 = performance.now();
      const ret = await quietAsync(() => onHookRequest(body, {
        protocol: "chat", options: { ...ENCODE_OPTIONS },
        report: (status, saved) => { report = { status, saved }; },
      }));
      const ms = performance.now() - t0;
      const after = measureWireBytes(body);
      if (!report) throw new Error("hook returned without a report status (internal hook error)");
      if (report.status === "unavailable") {
        throw new Error("hook reported sharp unavailable even though sharp imported successfully");
      }
      return { ms, before, after, report, rewritten: ret !== undefined && ret !== null };
    };
    const cold = await runOnce();
    const warm = await runOnce();
    return {
      timeMs: round2(cold.ms), warmMs: round2(warm.ms), runs: 2, images: copies, sharp: true,
      rewritten: cold.rewritten, status: cold.report ? cold.report.status : null,
      reportSavedBytes: cold.report ? cold.report.saved : null,
      ...wireStats(cold.before, cold.after),
      warmWireSavedBytes: Math.max(0, warm.before - warm.after),
      prefixReuse: null,
    };
  } catch (e) {
    // Only an explicit sharp-unavailable environment may produce a skipped case.
    // Hook/encode exceptions are recorded as failures so the check and exit code fail.
    return { skipped: false, error: e && e.message ? String(e.message) : String(e), sharp: true,
      timeMs: null, runs: 0, ...wireStats(0, 0), prefixReuse: null };
  } finally {
    if (oldCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCache;
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function lazySnapshotCase({ mb }) {
  const body = buildContextBody(mb * MIB);
  const originalJson = JSON.stringify(body);
  const before = measureWireBytes(body);
  const native = globalThis.structuredClone;
  const instrumented = typeof native === "function";
  let clones = 0;
  if (instrumented) {
    globalThis.structuredClone = function (...args) { clones++; return native.apply(this, args); };
  }
  let ms = 0;
  try {
    const t0 = performance.now();
    quiet(() => onRequest(body, { protocol: "anthropic", options: { ...NOOP_OPTIONS } }));
    ms = performance.now() - t0;
  } finally {
    if (instrumented) globalThis.structuredClone = native;
  }
  const after = measureWireBytes(body);
  return {
    timeMs: round2(ms), runs: 1, nominalMiB: mb, ...wireStats(before, after),
    prefixReuse: null, snapshotClones: clones, structuredCloneInstrumented: instrumented,
    byteIdentical: JSON.stringify(body) === originalJson,
  };
}

function rollbackCase({ iconB64 }) {
  const body = buildRollbackBody(iconB64);
  const originalJson = JSON.stringify(body);
  const before = measureWireBytes(body);
  const t0 = performance.now();
  quiet(() => onRequest(body, { protocol: "anthropic", options: { ...ROLLBACK_OPTIONS } }));
  const ms = performance.now() - t0;
  const after = measureWireBytes(body);
  return {
    timeMs: round2(ms), runs: 1, ...wireStats(before, after), prefixReuse: null,
    byteIdentical: JSON.stringify(body) === originalJson,
  };
}

function memSnapshot() {
  try {
    if (typeof process === "undefined" || typeof process.memoryUsage !== "function") return null;
    const m = process.memoryUsage();
    return { heapUsedMB: round1(m.heapUsed / MIB), rssMB: round1(m.rss / MIB) };
  } catch { return null; }
}

async function sharpInfo() {
  try {
    const sharp = (await import("sharp")).default;
    return { available: true, version: sharp.versions ? sharp.versions.sharp : null, vips: sharp.versions ? sharp.versions.vips : null };
  } catch {
    return { available: false, version: null, vips: null };
  }
}

function envInfo(sharp) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const c = cpus();
  return {
    package: { name: pkg.name, version: pkg.version },
    node: process.version,
    v8: process.versions ? process.versions.v8 : null,
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    cpu: c.length ? String(c[0].model || "").trim() : null,
    cpuCount: c.length,
    totalMemoryMB: Math.round(totalmem() / MIB),
    sharp: sharp.version,
    vips: sharp.vips,
    memoryMetrics: memSnapshot() !== null,
  };
}

export function makeChecks(cases) {
  const by = Object.fromEntries(cases.map((c) => [c.name, c]));
  const checks = [];
  const add = (name, ok, detail, skipped = false) => checks.push({ name, ok: !!ok, skipped, detail });
  for (const name of ["middleware-1mb", "middleware-10mb", "middleware-50mb-noprune"]) {
    const c = by[name];
    if (!c) continue;
    add(name + " shrinks wire bytes", c.wireSavedBytes > 0, "saved=" + c.wireSavedBytes + "B (" + c.wireSavingsPct + "%)");
  }
  const hist = by["long-history-scan"];
  if (hist) add("long-history-scan plans prunes", hist.plannedMarkers > 0 && hist.wireSavedBytes > 0,
    "planned=" + hist.plannedMarkers + " saved=" + hist.wireSavedBytes + "B");
  const plan = by["duplicate-images-plan"];
  if (plan) add("duplicate-images-plan omits duplicates", plan.duplicatesOmitted > 0 && plan.wireSavedBytes > 0,
    "omitted=" + plan.duplicatesOmitted + "/" + plan.slots + " saved=" + plan.wireSavedBytes + "B");
  const enc = by["duplicate-images-encode"];
  if (enc) {
    if (enc.skipped) {
      const sharpUnavailable = enc.sharp === false && enc.reason === "sharp unavailable";
      add("duplicate-images-encode shrinks wire bytes", false,
        sharpUnavailable ? "skipped: sharp unavailable (not counted as ok)" : "unexpected skip: " + enc.reason,
        sharpUnavailable);
    } else if (enc.error) {
      add("duplicate-images-encode shrinks wire bytes", false, "error: " + enc.error);
    } else {
      add("duplicate-images-encode shrinks wire bytes", enc.wireSavedBytes > 0,
        "status=" + enc.status + " saved=" + enc.wireSavedBytes + "B");
    }
  }
  const lazy = by["lazy-snapshot-noop"];
  if (lazy) add("lazy-snapshot-noop stays untouched with no clones",
    lazy.byteIdentical && (!lazy.structuredCloneInstrumented || lazy.snapshotClones === 0),
    "identical=" + lazy.byteIdentical + " clones=" + lazy.snapshotClones);
  const rb = by["rollback-path"];
  if (rb) add("rollback-path is byte-identical", rb.byteIdentical && rb.wireSavedBytes === 0,
    "identical=" + rb.byteIdentical + " saved=" + rb.wireSavedBytes + "B");
  return checks;
}

async function runBenchmark(args) {
  const sharp = await sharpInfo();
  const iconB64 = readFileSync(join(ROOT, "icon.png")).toString("base64");
  const cases = [];
  const add = async (name, kind, fn) => {
    const m0 = memSnapshot();
    const c = await fn();
    const m1 = memSnapshot();
    const entry = { name, kind, ...c };
    entry.memory = m1
      ? { heapUsedMB: m1.heapUsedMB, heapDeltaMB: m0 ? round1(m1.heapUsedMB - m0.heapUsedMB) : null, rssMB: m1.rssMB }
      : null;
    cases.push(entry);
    return entry;
  };

  const fullSizes = [ { mb: 1, reps: 3 }, { mb: 10, reps: 2 }, { mb: 50, reps: 1 } ];
  const sizes = args.smoke ? [ { mb: 1, reps: 1 } ] : fullSizes;
  for (const s of sizes) {
    await add("middleware-" + s.mb + "mb", "middleware",
      () => middlewareCase({ mb: s.mb, reps: s.reps, extraOptions: {} }));
  }
  if (!args.smoke) {
    await add("middleware-50mb-noprune", "middleware",
      () => middlewareCase({ mb: 50, reps: 1, extraOptions: { historyPrune: false } }));
  }
  await add("long-history-scan", "history-scan",
    () => longHistoryCase(args.smoke ? { exchanges: 120, reps: 1 } : { exchanges: 500, reps: 2 }));
  await add("duplicate-images-plan", "images-plan",
    () => imagePlanCase({ iconB64, currentCopies: args.smoke ? 4 : 6, historyCopies: args.smoke ? 1 : 2, reps: args.smoke ? 1 : 3 }));
  await add("duplicate-images-encode", "images-encode",
    () => encodeCase({ iconB64, copies: 2, sharpAvailable: sharp.available }));
  await add("lazy-snapshot-noop", "lazy-snapshot", () => lazySnapshotCase({ mb: 1 }));
  await add("rollback-path", "rollback", () => rollbackCase({ iconB64 }));

  const checks = makeChecks(cases);
  return {
    schema: "magpie-squeeze-bench/1",
    generatedAt: new Date().toISOString(),
    mode: args.smoke ? "smoke" : "full",
    env: envInfo(sharp),
    cases,
    checks,
    ok: checks.every((c) => c.ok),
  };
}

function pad(s, n) { s = String(s); return s + " ".repeat(Math.max(0, n - s.length)); }
function padL(s, n) { s = String(s); return " ".repeat(Math.max(0, n - s.length)) + s; }
function fmtBytes(n) {
  if (!Number.isFinite(n)) return "-";
  if (n >= MIB) return (n / MIB).toFixed(2) + " MiB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KiB";
  return n + " B";
}
function caseNote(c) {
  const bits = [];
  if (c.error) bits.push("error: " + c.error);
  if (c.skipped) bits.push("skipped: " + c.reason);
  if (c.skipReason) bits.push("skipReason=" + c.skipReason);
  if (c.plannedMarkers !== undefined) bits.push("planned=" + c.plannedMarkers + "/" + c.rows + " rows");
  if (c.duplicatesOmitted !== undefined) bits.push("omitted=" + c.duplicatesOmitted + "/" + c.slots);
  if (c.status !== undefined && c.status !== null) bits.push("status=" + c.status + (c.warmMs !== undefined ? " warm=" + c.warmMs + "ms" : ""));
  if (c.snapshotClones !== undefined) bits.push("clones=" + c.snapshotClones);
  if (c.byteIdentical !== undefined) bits.push(c.byteIdentical ? "byte-identical" : "CHANGED");
  if (c.stages && Object.keys(c.stages).length) bits.push("stages=" + JSON.stringify(c.stages));
  return bits.join(" ");
}

function printHuman(result) {
  const e = result.env;
  console.log("magpie-squeeze bench (" + result.mode + ") — " + result.generatedAt);
  console.log("package " + e.package.name + "@" + e.package.version + " · node " + e.node + " (v8 " + e.v8 + ")");
  console.log(e.platform + "/" + e.arch + " " + e.osRelease + " · CPU " + (e.cpu || "unknown") + " x" + e.cpuCount
    + " · RAM " + e.totalMemoryMB + " MB · sharp " + (e.sharp || "unavailable") + " (vips " + (e.vips || "n/a") + ")");
  console.log("");
  const head = pad("case", 24) + padL("time ms", 9) + padL("wire before", 12) + padL("wire after", 12)
    + padL("saved", 12) + padL("save%", 7) + "  " + pad("prefix", 12) + padL("heap/rss MB", 14) + "  notes";
  console.log(head);
  console.log("-".repeat(head.length));
  for (const c of result.cases) {
    const time = c.error ? "error" : (c.skipped || c.timeMs === null ? "skipped" : c.timeMs.toFixed(2));
    const prefix = c.prefixReuse === null || c.prefixReuse === undefined ? "n/a" : c.prefixReuse ? "reused" : "invalidated";
    const mem = c.memory ? c.memory.heapUsedMB + "/" + c.memory.rssMB : "n/a";
    console.log(
      pad(c.name, 24) + padL(time, 9) + padL(fmtBytes(c.wireBeforeBytes), 12) + padL(fmtBytes(c.wireAfterBytes), 12)
      + padL(fmtBytes(c.wireSavedBytes), 12) + padL(c.wireSavedBytes ? c.wireSavingsPct + "%" : "0%", 7) + "  "
      + pad(prefix, 12) + padL(mem, 14) + "  " + caseNote(c),
    );
  }
  console.log("");
  for (const c of result.checks) {
    console.log((c.ok ? "PASS " : "FAIL ") + c.name + (c.skipped ? " (skipped)" : "") + " — " + c.detail);
  }
  console.log("result: " + (result.ok ? "all functional checks passed" : "FUNCTIONAL CHECK FAILED")
    + " · " + result.checks.filter((c) => c.ok).length + "/" + result.checks.length + " ok");
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exit(2); }
  if (args.help) {
    console.log("usage: node scripts/bench.mjs [--smoke] [--json] [--out <path>]");
    return;
  }
  // Keep stdout reserved for the final JSON document in --json mode even if a
  // hook or dependency logs asynchronously while the benchmark runs.
  const result = args.json ? await quietAsync(() => runBenchmark(args)) : await runBenchmark(args);
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, JSON.stringify(result, null, 2) + "\n", "utf8");
  }
  if (args.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else printHuman(result);
  if (!result.ok) process.exitCode = 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
