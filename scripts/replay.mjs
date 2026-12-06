// Offline sanitized replay & acceptance harness for magpie-squeeze.
//
//   node scripts/replay.mjs [--fixture <path>] [--options '<json>'] [--json]
//     [--summarize-stub]
//
// Replays `onRequest` sequentially across every turn of a synthetic, sanitized multi-turn
// coding-agent session, measuring per-turn and aggregate compression, stage counts and the
// skipReason breakdown, plus a prefix-cache stability check: whether the serialized historical
// prefix of turn t reuses turn t-1's prefix (so a real prompt cache would still hit) or was
// invalidated by a rewrite. Prints a human-readable table, or raw JSON with `--json`.
//
// No network, no model calls, no sharp: it only exercises the middleware's pure rewrites.
// `--summarize-stub` additionally runs the L2 summarization stage before the middleware on
// each turn, with a deterministic stub summarizer (a stand-in, NOT a model: it returns a
// canned summary derived from the prompt's row count). Gates still come from
// `--options '{"summarize": {...}}'` — with the default gates the stub never fires on this
// tool-heavy fixture, because its prose share is ~0%; pass demo thresholds explicitly to
// measure the mechanism, and label the result as a stub measurement.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest } from "../squeeze.middleware.js";
import { measureWireBytes, getMetricsSnapshot, resetMetrics } from "../squeeze.metrics.js";
import { runSummarization } from "../squeeze.summary.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURE = resolve(HERE, "..", "test", "fixtures", "sanitized-session.json");
const DEFAULT_OPTIONS = { metrics: true, cacheControl: "off" };

function parseArgs(argv) {
  const args = { fixture: DEFAULT_FIXTURE, options: {}, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fixture") {
      args.fixture = resolve(process.cwd(), argv[++i]);
    } else if (a === "--options") {
      const raw = argv[++i];
      try { args.options = raw ? JSON.parse(raw) : {}; }
      catch (e) { throw new Error("--options is not valid JSON: " + e.message); }
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--summarize-stub") {
      args.summarizeStub = true;
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      throw new Error("unknown argument: " + a);
    }
  }
  return args;
}

function loadTurns(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.turns)) return raw.turns;
  throw new Error("fixture must be an array of turns or an object with a `turns` array");
}

const clone = (v) => JSON.parse(JSON.stringify(v));

// All messages of a request (as the provider receives them after rewrite). Cache stability compares
// the previous turn's full request against the current turn's leading messages, because the provider
// caches every message of turn t-1 and can only hit that cache if turn t re-sends them unchanged.
function requestMessages(body) {
  return body.messages || body.input || body.contents || [];
}

// A turn "reuses" the previous turn's prefix when the previous turn's ENTIRE request still appears,
// byte-identical, as the first N messages of the current request (N = previous request length). Any
// in-place rewrite of an already-seen message (prune marker, dedupe, image omission) makes that
// message differ, so indices diverge and the turn is reported as invalidated. Structural JSON
// comparison is used so a length change from a removed message does not hide the divergence.
function prefixReused(prevMessages, curMessages) {
  if (!prevMessages || prevMessages.length === 0) return null; // first turn: nothing to reuse
  if (curMessages.length < prevMessages.length) return false;
  for (let i = 0; i < prevMessages.length; i++) {
    if (JSON.stringify(curMessages[i]) !== JSON.stringify(prevMessages[i])) return false;
  }
  return true;
}

function percent(saved, before) {
  if (before <= 0) return 0;
  return Math.round((saved / before) * 10000) / 100;
}

// Deterministic stub summarizer for `--summarize-stub`: a STAND-IN, not a model. It
// returns a canned summary whose only varying input is the prompt's row count, so replay
// stays deterministic and offline. It proves the gates → span → replace mechanics and the
// byte effect of replacing a span with a short checkpoint; it says nothing about real
// summary quality.
export function stubSummarize(promptBody) {
  const rows = promptBody.messages || promptBody.input || promptBody.contents || [];
  return "[stub summary] Covered " + (rows.length - 1) + " history rows. Progress: the session "
    + "continued across turns with cache-aligned pruning on. Decisions: keep deterministic "
    + "pruning before any summary. Constraints: none recorded. Remaining work: continue the "
    + "session. Critical data: none. Sources: [source: user words] for the task goal; "
    + "[source: tool output] for file contents.";
}

export async function runReplay(fixturePath, userOptions, { summarizeStub = false } = {}) {
  const turns = loadTurns(fixturePath);
  const baseOptions = { ...DEFAULT_OPTIONS, ...(userOptions || {}) };
  // Use the shared collector the middleware records into; reset first so a caller sees only this run.
  resetMetrics();
  const perTurn = [];
  let prevRewrittenHistory = null;

  for (let t = 0; t < turns.length; t++) {
    const turn = turns[t];
    const protocol = turn.protocol || "anthropic";
    const body = clone(turn.body);
    const beforeBytes = measureWireBytes(body);
    let reportCode, reportCount;
    const ctx = {
      protocol,
      options: clone(baseOptions),
      report(code, count) { reportCode = code; reportCount = count; },
    };
    let crashed = false;
    let summarized = false;
    let summarySavedChars = 0;
    // L2 summarization runs before the middleware, like the Bun hook does in production
    // (the middleware is sync and cannot call a model). Only with --summarize-stub, and
    // only when the gates in ctx.options.summarize pass.
    if (summarizeStub) {
      ctx.summarize = stubSummarize;
      try {
        const res = await runSummarization(body, ctx);
        summarized = res.applied === true;
        summarySavedChars = summarized ? res.savedChars : 0;
      } catch {
        summarized = false;
      }
    }
    // The middleware may emit `squeeze: ...` debug/metrics lines to stdout. Keep the harness's own
    // output (table or pure JSON) clean by diverting those to stderr for the duration of the call.
    const realLog = console.log;
    console.log = (...a) => console.error(...a);
    try {
      onRequest(body, ctx);
    } catch (e) {
      crashed = true;
    } finally {
      console.log = realLog;
    }
    const afterBytes = measureWireBytes(body);
    // The prefix the PROVIDER sees is the rewritten request. Cache stability is judged on that: turn
    // t reuses turn t-1's cache only if its rewritten request still contains the prior rewritten
    // request byte-for-byte (an in-place prune/dedupe of an earlier message invalidates it).
    const rewrittenMessages = clone(requestMessages(body));

    // Pull this turn's compact summary out of the shared collector's bounded ring buffer.
    const snap = getMetricsSnapshot();
    const recent = snap.recent[snap.recent.length - 1] || {
      skipReason: "error", stages: {}, rewritten: false,
    };

    const suffix = percent(Math.max(0, beforeBytes - afterBytes), beforeBytes);
    const reused = prefixReused(prevRewrittenHistory, rewrittenMessages);
    perTurn.push({
      turn: t,
      name: turn.name || "turn-" + (t + 1),
      beforeBytes,
      afterBytes,
      savedBytes: beforeBytes - afterBytes,
      savingsPct: suffix,
      skipReason: recent.skipReason,
      rewritten: recent.rewritten,
      stages: recent.stages,
      prefixReused: reused,
      reportCode,
      reportCount,
      crashed,
      summarized,
      summarySavedChars,
    });
    prevRewrittenHistory = rewrittenMessages;
  }

  const agg = {
    turns: perTurn.length,
    beforeBytes: 0,
    afterBytes: 0,
    savedBytes: 0,
    savingsPct: 0,
    prefixReusedTurns: 0,
    prefixInvalidatedTurns: 0,
    crashes: 0,
    summaries: 0,
    summarySavedChars: 0,
    skipReasons: {},
    stages: {},
  };
  for (const r of perTurn) {
    agg.beforeBytes += r.beforeBytes;
    agg.afterBytes += r.afterBytes;
    agg.savedBytes += r.savedBytes;
    agg.crashes += r.crashed ? 1 : 0;
    if (r.summarized) { agg.summaries += 1; agg.summarySavedChars += r.summarySavedChars || 0; }
    if (r.prefixReused === true) agg.prefixReusedTurns += 1;
    else if (r.prefixReused === false) agg.prefixInvalidatedTurns += 1;
    agg.skipReasons[r.skipReason] = (agg.skipReasons[r.skipReason] || 0) + 1;
    for (const [k, v] of Object.entries(r.stages || {})) {
      if (v > 0) agg.stages[k] = (agg.stages[k] || 0) + v;
    }
  }
  agg.savedBytes = Math.max(0, agg.savedBytes);
  agg.savingsPct = percent(agg.savedBytes, agg.beforeBytes);

  return { fixture: fixturePath, options: baseOptions, perTurn, aggregate: agg };
}

function pad(s, n) { s = String(s); return s + " ".repeat(Math.max(0, n - s.length)); }
function padL(s, n) { s = String(s); return " ".repeat(Math.max(0, n - s.length)) + s; }

function printHuman(result) {
  const { perTurn, aggregate } = result;
  console.log("magpie-squeeze replay — " + result.fixture);
  console.log("options: " + JSON.stringify(result.options));
  console.log("");
  const head = pad("#", 3) + pad("turn", 14) + padL("before", 9) + padL("after", 9)
    + padL("saved", 9) + padL("save%", 7) + "  " + pad("skip", 12) + pad("prefix", 12) + pad("report", 16);
  console.log(head);
  console.log("-".repeat(head.length));
  for (const r of perTurn) {
    const prefix = r.prefixReused === null ? "first" : r.prefixReused ? "reused" : "INVALIDATED";
    const report = r.reportCode ? r.reportCode + "/" + r.reportCount : "-";
    console.log(
      pad(r.turn, 3) + pad(r.name, 14) + padL(r.beforeBytes, 9) + padL(r.afterBytes, 9)
      + padL(r.savedBytes, 9) + padL(r.savingsPct + "%", 7) + "  " + pad(r.skipReason, 12)
      + pad(prefix, 12) + pad(report, 16)
    );
  }
  console.log("-".repeat(head.length));
  console.log(
    "TOTAL".padEnd(15) + padL(aggregate.beforeBytes, 9) + padL(aggregate.afterBytes, 9)
    + padL(aggregate.savedBytes, 9) + padL(aggregate.savingsPct + "%", 7)
  );
  console.log("");
  console.log("prefix-cache stability: " + aggregate.prefixReusedTurns + " reused, "
    + aggregate.prefixInvalidatedTurns + " invalidated");
  console.log("skip reasons: " + JSON.stringify(aggregate.skipReasons));
  console.log("stages: " + JSON.stringify(aggregate.stages));
  if (aggregate.summaries > 0) {
    console.log("summaries (stub): " + aggregate.summaries + " applied, "
      + aggregate.summarySavedChars + " chars replaced by checkpoints");
  }
  console.log("crashes: " + aggregate.crashes);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (args.help) {
    console.log("usage: node scripts/replay.mjs [--fixture <path>] [--options '<json>'] [--json] [--summarize-stub]");
    return;
  }
  const result = await runReplay(args.fixture, args.options, { summarizeStub: !!args.summarizeStub });
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    printHuman(result);
  }
}

// Run when invoked directly (not when imported by a test).
const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
