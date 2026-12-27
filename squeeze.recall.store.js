// squeeze.recall.store.js — the append-only sidecar log on disk (Node/Bun only; NOT imported
// by the moejs middleware). Follows the existing output-recall precedent
// (squeeze.output.js): records under $XDG_CACHE_HOME/magpie-squeeze/prune-log/<user>, one
// record = <hash>.json (metadata) + <hash>.txt (verbatim original), written once via
// tmp-file + rename and never mutated afterwards.
//
// Append-only semantics: a record is keyed by its content hash, so logging the same original
// twice is a no-op (the record already exists). Eviction deletes whole records (oldest first)
// when a bound is crossed; a record is never partially rewritten. A concurrent append of the
// same hash writes the same bytes, so no lock is needed on the append path; eviction takes a
// best-effort lock directory and skips if another process is evicting. `at` is stamped from a
// per-process monotonic clock (see lastAtByRoot) so a same-millisecond burst still has a
// defined insertion order instead of falling back to hash order.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

import { RECALL_DEFAULTS, resolveRecallOptions, recallHashOf, hashText } from "./squeeze.recall.js";

export { RECALL_DEFAULTS };

// Per-root monotonic clock for record timestamps. Date.now() has millisecond granularity,
// so a tight burst can stamp several records with the same `at`; listRecords sorts
// newest-first by `at` and eviction walks oldest-first, so a tie made the victim
// hash-ordered instead of insertion-ordered (flaky `store: bounds are enforced` test:
// it evicted rec3 instead of rec1). Keeping `at` strictly increasing within this process
// gives every burst a defined order. Cross-process same-millisecond ties still fall back
// to the hash tie-break in listRecords — deterministic, and both records are equally old
// at millisecond granularity.
const lastAtByRoot = new Map();

export function storeRoot(env = process.env) {
  if (typeof env.MAGPIE_SQUEEZE_RECALL_HOME === "string" && env.MAGPIE_SQUEEZE_RECALL_HOME.trim()) {
    return path.resolve(env.MAGPIE_SQUEEZE_RECALL_HOME.trim());
  }
  const cache = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim()
    ? env.XDG_CACHE_HOME.trim()
    : path.join(os.homedir(), ".cache");
  const home = os.homedir();
  const seed = (typeof process.getuid === "function" ? String(process.getuid()) : "") + "\n" + home;
  const user = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
  return path.join(cache, "magpie-squeeze", "prune-log", user);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
}

function recordPaths(root, hash) {
  return {
    meta: path.join(root, hash + ".json"),
    text: path.join(root, hash + ".txt"),
  };
}

function writeOnce(file, data) {
  const tmp = file + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function metaOf(metaPath) {
  try { return JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { return null; }
}

// Check one record using the same completeness rule as listRecords: matching metadata and the
// verbatim text file must both still exist. Append callers only need this for hashes touched by
// the current request, so this avoids a second full directory scan after eviction.
function recordAvailable(root, hash) {
  const { meta, text } = recordPaths(root, hash);
  const m = metaOf(meta);
  return !!(m && m.hash === hash && fs.existsSync(text));
}

// List record metas, newest first. Corrupt/orphan files are ignored (a missing .json means the
// record never committed; a missing .txt means a half-evicted record).
export function listRecords(root, opts = {}) {
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const hash = name.slice(0, -5);
    if (!/^[0-9a-f]{16}$/.test(hash)) continue;
    const meta = metaOf(path.join(root, name));
    if (!meta || meta.hash !== hash) continue;
    if (!fs.existsSync(path.join(root, hash + ".txt"))) continue;
    if (opts.session && meta.session !== opts.session) continue;
    out.push(meta);
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  return out.slice(0, opts.limit || 50);
}

export function storeStats(root) {
  const metas = listRecords(root, { limit: Number.MAX_SAFE_INTEGER });
  let bytes = 0;
  for (const m of metas) bytes += m.bytes || 0;
  return {
    records: metas.length,
    bytes,
    oldestAt: metas.length ? metas[metas.length - 1].at : null,
    newestAt: metas.length ? metas[0].at : null,
  };
}

// Enforce maxRecords / maxStoreBytes / retentionDays, oldest first. Returns what was removed.
// Best-effort: eviction failures are swallowed (a stale record is harmless; the next append
// retries). The lock is advisory — if another process holds it, eviction is skipped this time.
export function evictRecords(root, options) {
  const opts = resolveRecallOptions(options);
  const result = { evicted: 0, freedBytes: 0 };
  let metas;
  try { metas = listRecords(root, { limit: Number.MAX_SAFE_INTEGER }); } catch { return result; }
  if (!metas.length) return result;
  const now = Date.now();
  const cutoff = now - opts.retentionDays * 24 * 60 * 60 * 1000;
  const doomed = new Map(); // hash -> meta
  for (const m of metas) {
    if (m.at && m.at < cutoff) doomed.set(m.hash, m);
  }
  // Count/bytes caps: drop the oldest survivors first (metas is newest-first, so walk it
  // from the end) until both caps hold.
  const survivors = metas.filter((m) => !doomed.has(m.hash));
  let keepCount = survivors.length;
  let keepBytes = survivors.reduce((s, m) => s + (m.bytes || 0), 0);
  for (let i = survivors.length - 1; i >= 0; i--) {
    if (keepCount <= opts.maxRecords && keepBytes <= opts.maxStoreBytes) break;
    doomed.set(survivors[i].hash, survivors[i]);
    keepCount--;
    keepBytes -= survivors[i].bytes || 0;
  }
  if (!doomed.size) return result;
  const lockDir = path.join(root, ".evict.lock");
  try { fs.mkdirSync(lockDir); } catch { return result; } // another process is evicting
  try {
    for (const m of doomed.values()) {
      const { meta, text } = recordPaths(root, m.hash);
      for (const f of [text, meta]) {
        try { const st = fs.statSync(f); fs.unlinkSync(f); result.freedBytes += st.size; } catch { /* gone */ }
      }
      result.evicted++;
    }
  } finally {
    try { fs.rmdirSync(lockDir); } catch { /* stale lock, harmless */ }
  }
  return result;
}

// Append entries [{label, text, tool, path, command, error, session}] verbatim. Returns
// {appended, skipped, bytes, evicted}. `session` is optional context recorded in the meta.
export function appendEntries(root, entries, options, session) {
  const opts = resolveRecallOptions(options);
  const verifyHashes = !!(options && options.verifyHashes === true);
  const touched = verifyHashes ? new Set() : null;
  const result = { appended: 0, skipped: 0, bytes: 0, evicted: 0, freedBytes: 0 };
  if (verifyHashes) result.availableHashes = [];
  if (!Array.isArray(entries) || !entries.length) return result;
  ensureDir(root);
  for (const e of entries) {
    if (!e || typeof e.text !== "string" || !e.text || typeof e.label !== "string") { result.skipped++; continue; }
    const hash = recallHashOf(e.label) || hashText(e.text);
    touched?.add(hash);
    const { meta, text } = recordPaths(root, hash);
    if (fs.existsSync(meta) && fs.existsSync(text)) { result.skipped++; continue; }
    const bytes = Buffer.byteLength(e.text, "utf8");
    // Monotonic timestamp: never reuse the previous `at` for this root, so a
    // same-millisecond burst still orders by insertion (see lastAtByRoot).
    const at = Math.max(Date.now(), (lastAtByRoot.get(root) || 0) + 1);
    lastAtByRoot.set(root, at);
    const metaObj = {
      v: 1,
      hash,
      label: e.label,
      tool: e.tool || null,
      path: e.path || null,
      command: e.command || null,
      error: e.error || null,
      session: session || null,
      chars: e.text.length,
      bytes,
      at,
    };
    try {
      writeOnce(text, e.text);
      writeOnce(meta, JSON.stringify(metaObj));
      result.appended++;
      result.bytes += bytes;
    } catch { result.skipped++; }
  }
  if (result.appended) {
    const ev = evictRecords(root, opts);
    result.evicted = ev.evicted;
    result.freedBytes = ev.freedBytes;
  }
  if (verifyHashes) {
    for (const hash of touched) if (recordAvailable(root, hash)) result.availableHashes.push(hash);
  }
  return result;
}

// Fetch one original verbatim by label (or bare 16-hex hash). Returns {meta, text} or null.
// The label is caller-supplied (the model's tool call, the operator's CLI), and its hash names
// the two files read here, so it is validated by shape first (recallHashOf: a bare 16-hex hash
// or a well-formed label, nothing else) and the record's own meta.hash must equal that hash —
// a lookup can never resolve to a file outside this log, nor to a record whose meta names a
// different hash than the one the label asked for.
export function readRecord(root, label) {
  const hash = recallHashOf(label);
  if (!hash) return null;
  const { meta, text } = recordPaths(root, hash);
  const m = metaOf(meta);
  if (!m || m.hash !== hash) return null;
  try { return { meta: m, text: fs.readFileSync(text, "utf8") }; } catch { return null; }
}

// Literal case-insensitive keyword search over originals, newest first. Stops at `limit`
// matches or after `maxScanBytes` of text scanned, so one query cannot read the whole log.
// Returns [{label, tool, path, chars, excerpt}] with the first hit in context.
export function searchRecords(root, keyword, opts = {}) {
  if (typeof keyword !== "string" || keyword.length < 2 || keyword.length > 200) return [];
  const limit = Math.min(Math.max(1, opts.limit || 5), 20);
  const maxScanBytes = opts.maxScanBytes || 8 * 1024 * 1024;
  const needle = keyword.toLowerCase();
  const metas = listRecords(root, { limit: Number.MAX_SAFE_INTEGER });
  const out = [];
  let scanned = 0;
  for (const m of metas) {
    if (out.length >= limit || scanned >= maxScanBytes) break;
    let text;
    try { text = fs.readFileSync(path.join(root, m.hash + ".txt"), "utf8"); } catch { continue; }
    scanned += Buffer.byteLength(text, "utf8");
    const idx = text.toLowerCase().indexOf(needle);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 80);
    const end = Math.min(text.length, idx + keyword.length + 80);
    out.push({
      label: m.label,
      tool: m.tool,
      path: m.path,
      chars: m.chars,
      excerpt: (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : ""),
    });
  }
  return out;
}
