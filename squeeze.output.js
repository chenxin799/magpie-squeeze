#!/usr/bin/env node
// magpie-squeeze output recall — explicit, client-side long-output shrinker.
//
// First supported source: one `node --test` TAP run. The command runs the tests once, saves the
// raw output into a caller-private local directory, and prints a shorter result that keeps every
// failing assertion, stack frame, source file/line, the summary stats, and a concrete, bounded
// read command keyed by an opaque record id.
//
// Everything happens locally. No network, no gateway changes, no model calls. The tool only
// replaces what is printed to the console; whatever the console shows is what the gateway would
// forward as a terminal tool result. The exit status of the test run is passed straight through.
//
// Safety rules (see README "客户端长输出回查"):
//   - Raw stdout/stderr bytes are preserved per stream, captured under one shared byte budget.
//     Overflow switches to streaming the complete original through (never a truncated tail), and
//     the run is never executed twice.
//   - Unknown / incomplete output, a save failure, an unreadable-by-line log (any single line
//     longer than the per-read byte limit), or a summary with no real byte benefit → the raw
//     output is delivered unchanged and nothing is saved.
//   - Reads accept only a well-formed opaque id plus an in-range line range, and can only tighten
//     (never raise) the stored line/byte limits.
//   - Records expire; capacity, retention and per-read limits are all bounded. Saves are atomic,
//     serialized across processes, and roll back a partial write.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const BIN_NAME = "magpie-squeeze-output";

const LOCK_WAIT_MS = 4000; // how long a writer/reader waits for the inter-process store lock
const LOCK_STALE_MS = 60000; // a lock older than this is assumed abandoned and reclaimed

const DEFAULTS = {
  retentionDays: 7,
  maxRecords: 32,
  maxStoreBytes: 32 * 1024 * 1024, // 32 MiB across all records for this user
  capBytes: 8 * 1024 * 1024, // shared stdout+stderr capture budget (8 MiB)
  readMaxBytes: 1024 * 1024, // per single read
  readMaxLines: 500, // per single read
  timeoutMs: 15 * 60 * 1000, // test run wall clock
  stackMaxLines: 8,
  errorMaxLines: 14,
  diagMaxLines: 12,
};

const EXIT = {
  OK: 0,
  USAGE: 2,
  NOT_FOUND: 4,
  EXPIRED: 4,
  BAD_RANGE: 4,
};

// ---------------------------------------------------------------------------
// Small helpers

const byteLen = (s) => Buffer.byteLength(s, "utf8");

function envInt(name, fallback, min = 0) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function limits() {
  return {
    retentionDays: envInt("MAGPIE_SQUEEZE_OUTPUT_RETENTION_DAYS", DEFAULTS.retentionDays, 0),
    maxRecords: envInt("MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS", DEFAULTS.maxRecords, 0),
    maxStoreBytes: envInt("MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES", DEFAULTS.maxStoreBytes, 1),
    capBytes: envInt("MAGPIE_SQUEEZE_OUTPUT_CAP_BYTES", DEFAULTS.capBytes, 1),
    readMaxBytes: envInt("MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES", DEFAULTS.readMaxBytes, 1),
    readMaxLines: envInt("MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES", DEFAULTS.readMaxLines, 1),
    timeoutMs: envInt("MAGPIE_SQUEEZE_OUTPUT_TIMEOUT_MS", DEFAULTS.timeoutMs, 1),
  };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

// The record store. A caller-private root:
//   $MAGPIE_SQUEEZE_OUTPUT_HOME if set, else
//   ${XDG_CACHE_HOME:-$HOME/.cache}/magpie-squeeze/output-recall
// then a per-user (uid + home) subdirectory so records never leak between local users.
function storeRoot() {
  const explicit = process.env.MAGPIE_SQUEEZE_OUTPUT_HOME;
  if (explicit) return path.resolve(explicit);
  const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(cacheBase, "magpie-squeeze", "output-recall");
}

function userKey() {
  const seed = `${typeof process.getuid === "function" ? process.getuid() : "n/a"}:${os.homedir()}`;
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function storePaths() {
  const dir = path.join(storeRoot(), userKey());
  return {
    dir,
    metaDir: path.join(dir, "meta"),
    rawDir: path.join(dir, "raw"),
    lockDir: path.join(dir, ".lock"),
  };
}

const IS_WINDOWS = process.platform === "win32";

function windowsSystemExe(name) {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return path.join(root, "System32", name);
}

let cachedWindowsSid;

// Current user's SID (locale-independent identity for ACL checks).
function windowsUserSid() {
  if (cachedWindowsSid !== undefined) return cachedWindowsSid;
  try {
    const r = spawnSync(windowsSystemExe("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const m = r.status === 0 ? /"(S-\d+(?:-\d+)+)"/.exec(r.stdout || "") : null;
    cachedWindowsSid = m ? m[1] : null;
  } catch {
    cachedWindowsSid = null;
  }
  return cachedWindowsSid;
}

// Read a directory's DACL as SDDL via `icacls /save` (SIDs, not localized account names) using a
// unique temp file that is always removed. Returns null when the ACL cannot be read.
function windowsDirSddl(dir) {
  const tmp = path.join(
    os.tmpdir(),
    `.magpie-squeeze-acl-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    const r = spawnSync(windowsSystemExe("icacls.exe"), [dir, "/save", tmp], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (r.status !== 0) return null;
    const raw = fs.readFileSync(tmp, "utf16le");
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (/^[OGDS]:/.test(s)) return s;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* never created or already gone */
    }
  }
}

// A Windows store directory is private only when every allow ACE names the current user, SYSTEM,
// or Administrators, and the current user is granted access. POSIX mode bits on Windows are
// synthesized (a writable directory always shows 0666) and cannot express directory privacy.
function windowsDirIsPrivate(dir, sid) {
  const sddl = windowsDirSddl(dir);
  if (!sddl) return false;
  const dStart = sddl.indexOf("D:");
  if (dStart < 0) return false;
  let body = sddl.slice(dStart + 2);
  const sStart = body.indexOf("S:");
  if (sStart !== -1) body = body.slice(0, sStart);
  const allowed = new Set([sid, "SY", "S-1-5-18", "BA", "S-1-5-32-544"]);
  let sawUser = false;
  let sawAllow = false;
  const re = /\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(body))) {
    const parts = m[1].split(";");
    if (parts.length < 6) return false;
    const type = parts[0];
    const trustee = parts[5];
    // Deny/audit/mandatory-label ACEs do not grant access; only allow ACEs widen the boundary.
    if (type !== "A" && type !== "OA" && type !== "XA") continue;
    sawAllow = true;
    if (!allowed.has(trustee)) return false;
    if (trustee === sid) sawUser = true;
  }
  return sawAllow && sawUser;
}

// Replace the directory DACL with an exact protected one: current user + SYSTEM + Administrators.
// /reset clears any explicit entries left by a prior loosening; /inheritance:r then removes
// inherited entries so only the fixed grants remain.
function windowsRestrictDir(dir, sid) {
  const icacls = windowsSystemExe("icacls.exe");
  const reset = spawnSync(icacls, [dir, "/reset"], { encoding: "utf8", windowsHide: true });
  if (reset.status !== 0) return false;
  const grant = spawnSync(
    icacls,
    [
      dir,
      "/inheritance:r",
      "/grant:r",
      `*${sid}:(OI)(CI)F`,
      "*S-1-5-18:(OI)(CI)F",
      "*S-1-5-32-544:(OI)(CI)F",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return grant.status === 0;
}

// Create `dir` (and ancestors) and make sure the leaf itself is a private, user-owned, real
// directory. We only enforce ownership / 0700 on the leaf; ancestors (e.g. ~/.cache) are shared
// by design and are not part of the record boundary. On Windows the equivalent private boundary
// is a restrictive directory DACL (POSIX mode bits there are synthesized and always 0666).
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`store path is not a directory: ${dir}`);
  if (IS_WINDOWS) {
    const sid = windowsUserSid();
    if (!sid || !windowsDirIsPrivate(dir, sid)) {
      if (!sid || !windowsRestrictDir(dir, sid) || !windowsDirIsPrivate(dir, sid)) {
        throw new Error(`store directory is not private: ${dir}`);
      }
    }
    return;
  }
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
    const st2 = fs.lstatSync(dir);
    if ((st2.mode & 0o077) !== 0) throw new Error(`store directory is not private: ${dir}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`store directory is not owned by the current user: ${dir}`);
  }
}

// True only when all three store directories already exist as private, user-owned real dirs.
function verifyStoreBoundary(p) {
  const sid = IS_WINDOWS ? windowsUserSid() : null;
  for (const d of [p.dir, p.metaDir, p.rawDir]) {
    let st;
    try {
      st = fs.lstatSync(d);
    } catch {
      return { ok: false, missing: true };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false };
    if (IS_WINDOWS) {
      if (!sid || !windowsDirIsPrivate(d, sid)) return { ok: false };
      continue;
    }
    if ((st.mode & 0o077) !== 0) return { ok: false };
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return { ok: false };
  }
  return { ok: true };
}

function ensureStore() {
  const p = storePaths();
  ensurePrivateDir(p.dir);
  ensurePrivateDir(p.metaDir);
  ensurePrivateDir(p.rawDir);
  return p;
}

function die(msg, code = EXIT.USAGE) {
  process.stderr.write(`${BIN_NAME}: ${msg}\n`);
  process.exitCode = code;
}

function warn(msg) {
  process.stderr.write(`${BIN_NAME}: ${msg}\n`);
}

function newId() {
  return "r-" + crypto.randomBytes(8).toString("hex"); // r-<16 hex>
}

const ID_RE = /^r-[0-9a-f]{16}$/;

// ---------------------------------------------------------------------------
// Inter-process store lock (a directory, created with mkdir which is atomic).

function lockHeldByOther(lockDir) {
  let st;
  try {
    st = fs.lstatSync(lockDir);
  } catch {
    return false;
  }
  return Date.now() - st.mtimeMs < LOCK_STALE_MS;
}

function acquireLock(p, timeoutMs = LOCK_WAIT_MS) {
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(p.lockDir, { mode: 0o700 });
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let st = null;
      try {
        st = fs.lstatSync(p.lockDir);
      } catch {
        continue;
      }
      if (Date.now() - st.mtimeMs >= LOCK_STALE_MS) {
        // Reclaim an abandoned lock (it may be a leftover dir or a squatting file).
        try {
          if (st.isDirectory()) fs.rmdirSync(p.lockDir);
          else fs.unlinkSync(p.lockDir);
        } catch {
          /* someone else reclaimed it first */
        }
        continue;
      }
      if (Date.now() - start > timeoutMs) return false;
      sleepSync(10);
    }
  }
}

function releaseLock(p) {
  try {
    fs.rmdirSync(p.lockDir);
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------
// Atomic file write: write a 0600 temp file in the same dir, then rename into place. On any
// error the temp file is removed and the error rethrown (never leaves a half-published file).

function atomicWrite(file, data, mode = 0o600) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", mode);
    fs.writeSync(fd, data);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// TAP parser (the exact subset `node --test --test-reporter=tap` emits)

const RE_VERSION = /^TAP version\s+(\d+)\s*$/;
const RE_SUBTEST = /^(\s*)#\s*Subtest:\s?(.*)$/;
const RE_TEST = /^(\s*)(ok|not ok)\s+(\d+)(?:\s*-\s*(.*))?\s*$/;
const RE_PLAN = /^(\s*)(\d+)\.\.(\d+)\s*$/;
const RE_STAT = /^#\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(.+?)\s*$/;
const RE_YAML_OPEN = /^(\s*)---\s*$/;
const RE_YAML_CLOSE = /^(\s*)\.\.\.\s*$/;

const DIAG_NOISE = [
  /MODULE_TYPELESS_PACKAGE_JSON/,
  /^\s*#\s*\(node:\d+\)/,
  /Reparsing as ES module/,
  /To eliminate this warning/,
  /node --trace-warnings/,
];

function unquote(v) {
  const s = v.trim();
  if (s === "~" || s === "null") return null;
  if (
    s.length >= 2 &&
    ((s[0] === "'" && s[s.length - 1] === "'") || (s[0] === '"' && s[s.length - 1] === '"'))
  ) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

// Parse the small YAML block TAP attaches to a test result. The block's top-level keys all share
// the same indentation, so we first strip that common indent, then parse real indentation:
//   - `key: |` block scalars (error, stack)
//   - `key:` followed by an indented mapping (expected / actual objects)
//   - `key: value` flat scalars
// Using indentation (not "the next key wins") keeps an assertion whose objects contain a
// `location` member from being mistaken for the test's own location.
function parseYamlBlock(rawLines) {
  const nonEmpty = rawLines.filter((l) => l.trim() !== "");
  const baseIndent = nonEmpty.length
    ? Math.min(...nonEmpty.map((l) => l.length - l.trimStart().length))
    : 0;
  const lines = rawLines.map((l) => (l.trim() === "" ? "" : l.slice(Math.min(baseIndent, l.length - l.trimStart().length))));

  const out = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = /^([A-Za-z_][\w-]*):(?:\s?(.*))?$/.exec(line);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1];
    const rest = m[2] ?? "";

    if (/^[|>][-+]?\s*$/.test(rest)) {
      const body = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur === "") {
          body.push("");
          i += 1;
          continue;
        }
        const ci = cur.length - cur.trimStart().length;
        if (ci <= 0) break;
        body.push(cur);
        i += 1;
      }
      const ne = body.filter((l) => l.trim() !== "");
      const minI = ne.length ? Math.min(...ne.map((l) => l.length - l.trimStart().length)) : 0;
      out[key] = body
        .map((l) => (l === "" ? "" : l.slice(Math.min(minI, l.length - l.trimStart().length))))
        .join("\n")
        .replace(/\n+$/, "");
      continue;
    }

    if (rest === "") {
      // Nested mapping (object actual/expected) or empty value.
      const body = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur === "") {
          body.push("");
          i += 1;
          continue;
        }
        const ci = cur.length - cur.trimStart().length;
        if (ci <= 0) break;
        body.push(cur);
        i += 1;
      }
      const ne = body.filter((l) => l.trim() !== "");
      if (!ne.length) {
        out[key] = null;
        continue;
      }
      const minI = Math.min(...ne.map((l) => l.length - l.trimStart().length));
      out[key] = body
        .map((l) => (l === "" ? "" : l.slice(Math.min(minI, l.length - l.trimStart().length))))
        .join("\n")
        .replace(/\n+$/, "");
      continue;
    }

    out[key] = unquote(rest);
    i += 1;
  }
  return out;
}

export function parseTap(text) {
  const lines = String(text ?? "").split("\n");
  const tests = [];
  const diagnostics = [];
  const statLines = {};
  const stats = {};
  const unknown = [];
  let version = null;
  let plan = null;
  let pendingSubtest = null; // {name, indent}

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;

    let m;
    if ((m = RE_VERSION.exec(line))) {
      version = Number(m[1]);
      continue;
    }
    if ((m = RE_SUBTEST.exec(line))) {
      pendingSubtest = { name: m[2].trim(), indent: m[1].length };
      continue;
    }
    if ((m = RE_STAT.exec(line))) {
      stats[m[1]] = m[1] === "duration_ms" ? Number(m[2]) : Number(m[2]);
      statLines[m[1]] = lineNo;
      continue;
    }
    if ((m = RE_TEST.exec(line))) {
      const indent = m[1].length;
      const status = m[2] === "ok" ? "pass" : "fail";
      const num = Number(m[3]);
      const name =
        (m[4] !== undefined && m[4].trim() !== "" ? m[4].trim() : null) ||
        (pendingSubtest && pendingSubtest.indent === indent ? pendingSubtest.name : null) ||
        `test ${num}`;
      pendingSubtest = null;

      const test = {
        status,
        num,
        name,
        depth: Math.floor(indent / 2),
        lineStart: lineNo,
        lineEnd: lineNo,
        yamlStart: null,
        yamlEnd: null,
        yaml: {},
      };
      let j = idx + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j < lines.length && RE_YAML_OPEN.test(lines[j])) {
        const openIdx = j;
        let k = openIdx + 1;
        while (k < lines.length && !RE_YAML_CLOSE.test(lines[k])) k++;
        const closeIdx = Math.min(k, lines.length - 1);
        test.yaml = parseYamlBlock(lines.slice(openIdx + 1, closeIdx));
        test.yamlStart = openIdx + 1; // 1-based
        test.yamlEnd = closeIdx + 1;
        test.lineEnd = closeIdx + 1;
        idx = closeIdx;
      }
      tests.push(test);
      continue;
    }
    if ((m = RE_PLAN.exec(line))) {
      plan = { from: Number(m[2]), to: Number(m[3]) };
      continue;
    }
    if (/^\s*#\s?/.test(line)) {
      const body = line.replace(/^\s*#\s?/, "");
      diagnostics.push({ line: lineNo, text: body });
      continue;
    }
    if (line.trim() !== "") {
      // A non-empty line the subset above does not explain. We keep it so the caller can refuse
      // to summarize output it does not fully understand.
      unknown.push({ line: lineNo, text: line });
    }
  }

  const hasVersion = version !== null;
  const hasResults = tests.length > 0;
  const hasPlan = plan !== null;
  // A run is only summarizable when we can fully account for it: results with a header or plan,
  // or an explicitly empty but complete run (version + plan, no results). A dangling version
  // header with neither results nor plan is an incomplete run and must fall back to raw.
  const ok = hasResults ? hasVersion || hasPlan : hasVersion && hasPlan;

  if (stats.tests === undefined && tests.length) {
    const passed = tests.filter((t) => t.status === "pass").length;
    stats.tests = tests.length;
    stats.pass = passed;
    stats.fail = tests.length - passed;
  }

  return { ok, version, plan, tests, diagnostics, stats, statLines, unknown, lineCount: lines.length, lines };
}

function isSignificantDiagnostic(text) {
  return !DIAG_NOISE.some((re) => re.test(text));
}

const FATAL_RE = /(?:^|\b)(?:Error|Exception|TypeError|ReferenceError|SyntaxError|RangeError|could not|Cannot|unable to|uncaught|fatal)\b/i;

// Largest line range 1..k that a single `read` can return entirely: no individual line may be
// larger than the per-read byte budget, and the whole k-line body must fit both the line and byte
// limits. Returns null when no bounded read can reproduce the log (→ deliver the full raw text).
export function firstReadableRange(text, maxBytes, maxLines) {
  const lines = String(text).split("\n");
  const total = lines.length;
  if (!(maxBytes > 0) || !(maxLines > 0)) return null;
  for (const l of lines) {
    if (l === "") continue;
    if (byteLen(l) > maxBytes) return null;
  }
  const limit = Math.min(total, maxLines);
  let best = 0;
  for (let k = 1; k <= limit; k++) {
    const body = lines.slice(0, k).join("\n") + (k < total ? "\n" : "");
    if (byteLen(body) <= maxBytes) best = k;
    else break;
  }
  if (best === 0) return null;
  return { from: 1, to: best, total };
}

// Compose a bounded, byte-accounted summary from parsed TAP + a record id. Every failing test is
// rendered in full (error, operator/actual/expected, code, stack); nothing evidence-bearing is
// dropped for budget reasons. If this summary is not smaller than the raw log the caller delivers
// the raw log instead — that is the only budget gate.
export function summarizeTap(parsed, opts) {
  const {
    id,
    exitCode,
    exitSignal,
    rawBytes,
    rawLines,
    readMaxBytes,
    readMaxLines,
    readRange,
    recallCmd = BIN_NAME,
    stackMaxLines = DEFAULTS.stackMaxLines,
    errorMaxLines = DEFAULTS.errorMaxLines,
    diagMaxLines = DEFAULTS.diagMaxLines,
    stderrText = "",
  } = opts;

  const failing = parsed.tests.filter((t) => t.status === "fail");
  const passingCount = parsed.tests.filter((t) => t.status === "pass").length;
  const stats = parsed.stats || {};
  const statusText =
    exitCode === 0 && exitSignal == null
      ? "exit 0"
      : exitSignal
        ? `signal ${exitSignal}`
        : `exit ${exitCode}`;

  const out = [];
  const push = (s) => out.push(s);

  const statBits = [];
  if (stats.tests !== undefined) statBits.push(`${stats.tests} tests`);
  if (stats.pass !== undefined) statBits.push(`${stats.pass} pass`);
  if (stats.fail !== undefined) statBits.push(`${stats.fail} fail`);
  if (stats.skipped) statBits.push(`${stats.skipped} skipped`);
  if (stats.todo) statBits.push(`${stats.todo} todo`);
  if (stats.duration_ms !== undefined && Number.isFinite(stats.duration_ms)) {
    statBits.push(`${Math.round(stats.duration_ms)}ms`);
  }

  push(`# node --test summary — record ${id} (${statusText})`);
  if (statBits.length) push(`# ${statBits.join(" · ")}`);

  const sigDiags = parsed.diagnostics.map((d) => d.text).filter(isSignificantDiagnostic);
  // Surface any non-comment, non-test lines too: they are usually test console output / evidence.
  for (const u of parsed.unknown || []) if (String(u.text).trim() !== "") sigDiags.push(u.text);

  const pushField = (name, value) => {
    const s = String(value);
    if (s.includes("\n")) {
      push(`  ${name}:`);
      for (const l of s.split("\n")) push(`    ${l}`);
    } else {
      push(`  ${name}: ${s}`);
    }
  };

  if (failing.length) {
    for (const t of failing) {
      const y = t.yaml || {};
      const loc = y.location != null && String(y.location).trim() !== "" ? String(y.location).trim() : null;
      const kind = y.failureType ? ` [${y.failureType}]` : "";
      push("");
      push(`## FAIL ${t.name}${kind}${loc ? ` @ ${loc}` : ""}`);
      const err = y.error != null ? String(y.error) : "";
      if (err) {
        const errLines = err.split("\n");
        for (const el of errLines.slice(0, errorMaxLines)) push(`  ${el}`);
        if (errLines.length > errorMaxLines)
          push(`  …(${errLines.length - errorMaxLines} more error lines in the full log)`);
      }
      if (y.operator !== undefined && (y.expected !== undefined || y.actual !== undefined)) {
        push(`  operator: ${y.operator}`);
        if (y.actual !== undefined && y.actual !== null) pushField("actual", y.actual);
        if (y.expected !== undefined && y.expected !== null) pushField("expected", y.expected);
      }
      if (y.code) push(`  code: ${y.code}`);
      if (y.stack) {
        const st = String(y.stack).split("\n").filter((l) => l.trim() !== "");
        push(`  stack:`);
        for (const sl of st.slice(0, stackMaxLines)) push(`    ${sl.trim()}`);
        if (st.length > stackMaxLines) push(`    …(${st.length - stackMaxLines} more frames in the full log)`);
      }
    }
  }

  if (sigDiags.length) {
    push("");
    push(`## output`);
    for (const dl of sigDiags.slice(0, diagMaxLines)) push(`  ${dl}`);
    if (sigDiags.length > diagMaxLines)
      push(`  …(${sigDiags.length - diagMaxLines} more output lines in the full log)`);
  }

  if (stderrText && stderrText.trim() !== "") {
    push("");
    push(`## stderr`);
    for (const l of stderrText.replace(/\n$/, "").split("\n")) push(`  ${l}`);
  }

  if (passingCount > 0) {
    push("");
    push(`# ${passingCount} passing test${passingCount === 1 ? "" : "s"} folded (not shown).`);
  }
  if (!failing.length && passingCount === 0 && stats.tests === 0) {
    push("");
    push("# no tests ran");
  }

  const rng = readRange || { from: 1, to: Math.min(rawLines, readMaxLines), total: rawLines };
  push("");
  push(`# full log: ${rawBytes} B / ${rawLines} lines. read any slice with:`);
  push(`#   ${recallCmd} read ${id} --lines ${rng.from}-${rng.to}`);
  push(`#   one read ≤ ${readMaxLines} lines & ${readMaxBytes} B; page with --lines a-b`);
  push(`# local store only; clean up: ${recallCmd} gc`);

  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Record store operations

function listRecords(p = storePaths()) {
  let names = [];
  try {
    names = fs.readdirSync(p.metaDir);
  } catch {
    return [];
  }
  const recs = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!ID_RE.test(id)) continue;
    const meta = safeReadJson(path.join(p.metaDir, name));
    if (!meta) continue;
    recs.push({ id, meta, rawPath: path.join(p.rawDir, `${id}.log`) });
  }
  recs.sort((a, b) => (a.meta.createdAt || 0) - (b.meta.createdAt || 0));
  return recs;
}

function removeRecord(rec, p = storePaths()) {
  try {
    fs.unlinkSync(path.join(p.metaDir, `${rec.id}.json`));
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(rec.rawPath || path.join(p.rawDir, `${rec.id}.log`));
  } catch {
    /* ignore */
  }
}

// Remove raw logs that no live meta points at, plus stale temp files, so GC can always reclaim a
// half-written publish. Returns the number of orphan files removed.
function sweepOrphans(p = storePaths(), liveIds = null) {
  const live = liveIds || new Set(listRecords(p).map((r) => r.id));
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(p.rawDir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (name.startsWith(".tmp-")) {
      try {
        fs.unlinkSync(path.join(p.rawDir, name));
        removed++;
      } catch {
        /* ignore */
      }
      continue;
    }
    if (!name.endsWith(".log")) continue;
    const id = name.slice(0, -4);
    if (!live.has(id)) {
      try {
        fs.unlinkSync(path.join(p.rawDir, name));
        removed++;
      } catch {
        /* ignore */
      }
    }
  }
  return removed;
}

// Evict expired records, then enforce count and total-size caps (oldest first). `reserve` leaves
// room for a record about to be written. Callers must hold the store lock when a save is pending.
function prune(limitsObj, p = storePaths(), reserve = { count: 0, bytes: 0 }) {
  const now = Date.now();
  const recs = listRecords(p);
  const removed = [];
  for (const rec of recs) {
    if (rec.meta.expiresAt && rec.meta.expiresAt <= now) {
      removeRecord(rec, p);
      removed.push({ id: rec.id, reason: "expired" });
    }
  }
  let live = listRecords(p);
  while (live.length && live.length + reserve.count > limitsObj.maxRecords) {
    const victim = live.shift();
    removeRecord(victim, p);
    removed.push({ id: victim.id, reason: "over-count" });
  }
  let total = live.reduce((n, r) => n + (r.meta.bytes || 0), 0);
  while (live.length && total + reserve.bytes > limitsObj.maxStoreBytes) {
    const victim = live.shift();
    total -= victim.meta.bytes || 0;
    removeRecord(victim, p);
    removed.push({ id: victim.id, reason: "over-bytes" });
  }
  return removed;
}

// Save a record atomically under the store lock. Returns { id, meta, dir } on success or
// { unsavable: reason, bytes } when the record cannot be stored (caller then delivers the raw
// output). The decision is made *before* evicting anything, so an unsavable record never
// destroys a valid existing record.
function saveRecord({ raw, exitCode, exitSignal, command, format, stats }) {
  const L = limits();
  const p = ensureStore();
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
  const bytes = buf.length;

  if (bytes > L.capBytes) return { unsavable: "cap", bytes };
  if (bytes > L.maxStoreBytes) return { unsavable: "quota", bytes };
  // A record-count limit of zero means "persist nothing". Skip storing entirely: never take the
  // lock, never evict, never touch existing records. The caller delivers the raw output.
  if (L.maxRecords < 1) return { unsavable: "count", bytes };

  const locked = acquireLock(p);
  if (!locked) return { unsavable: "busy", bytes };
  try {
    const now = Date.now();
    const recs = listRecords(p);
    // Plan which records survive after the new one lands: drop expired, then oldest-first for
    // count and bytes. Only commit deletions once the new record definitely fits.
    const planned = recs
      .filter((r) => !(r.meta.expiresAt && r.meta.expiresAt <= now))
      .sort((a, b) => (a.meta.createdAt || 0) - (b.meta.createdAt || 0));
    // (maxRecords >= 1 here, so this loop strictly shrinks `planned` and always terminates.)
    while (planned.length + 1 > L.maxRecords) planned.shift();
    let total = planned.reduce((n, r) => n + (r.meta.bytes || 0), 0);
    while (planned.length && total + bytes > L.maxStoreBytes) {
      const victim = planned.shift();
      total -= victim.meta.bytes || 0;
    }
    // Re-check feasibility after accounting for required evictions. (Reachable only for an
    // over-bytes store that cannot shrink enough; count is already satisfied above.)
    if (planned.length + 1 > L.maxRecords || total + bytes > L.maxStoreBytes) {
      return { unsavable: "quota", bytes };
    }

    // Commit evictions: everything not kept (expired or dropped for count/bytes) is removed.
    const keep = new Set(planned.map((r) => r.id));
    for (const r of recs) {
      if (!keep.has(r.id)) removeRecord(r, p);
    }

    const id = newId();
    const rawPath = path.join(p.rawDir, `${id}.log`);
    const metaPath = path.join(p.metaDir, `${id}.json`);
    const meta = {
      id,
      createdAt: now,
      expiresAt: now + L.retentionDays * 24 * 60 * 60 * 1000,
      exitCode: exitCode === null || exitCode === undefined ? null : exitCode,
      signal: exitSignal || null,
      bytes,
      lines: buf.toString("utf8").split("\n").length,
      capBytes: L.capBytes,
      readMaxBytes: L.readMaxBytes,
      readMaxLines: L.readMaxLines,
      format,
      stats: stats || null,
      command: Array.isArray(command) ? command.slice(0, 32) : [],
      readCount: 0,
      readBytes: 0,
      delivered: "summary",
    };
    try {
      atomicWrite(rawPath, buf, 0o600);
      atomicWrite(metaPath, JSON.stringify(meta, null, 0), 0o600);
    } catch (err) {
      // Roll back a partially published record so GC / quota never see an orphan.
      try {
        fs.unlinkSync(rawPath);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(metaPath);
      } catch {
        /* ignore */
      }
      return { unsavable: "io", error: err.message, bytes };
    }
    return { id, meta, dir: p.dir };
  } finally {
    releaseLock(p);
  }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// Resolve a record only when the store boundary is private and both files are regular files that
// physically live inside the store directories (no symlink escape).
function loadRecord(id) {
  if (!ID_RE.test(String(id || ""))) return { error: "invalid" };
  const p = storePaths();
  const boundary = verifyStoreBoundary(p);
  if (!boundary.ok) return { error: boundary.missing ? "missing" : "untrusted" };
  const metaPath = path.join(p.metaDir, `${id}.json`);
  const rawPath = path.join(p.rawDir, `${id}.log`);

  for (const [file, parent] of [
    [metaPath, p.metaDir],
    [rawPath, p.rawDir],
  ]) {
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      return { error: "missing" };
    }
    if (st.isSymbolicLink()) return { error: "unsafe" };
    if (!st.isFile()) return { error: "missing" };
    let real;
    let realParent;
    try {
      real = fs.realpathSync(file);
      realParent = fs.realpathSync(parent);
    } catch {
      return { error: "missing" };
    }
    if (!isWithin(realParent, real)) return { error: "unsafe" };
  }

  const meta = safeReadJson(metaPath);
  if (!meta) return { error: "missing" };
  return { meta, rawPath, paths: p };
}

// ---------------------------------------------------------------------------
// run: execute the test command once, capture, summarize, save, print

function looksLikeNodeTest(cmd, args) {
  const base = path.basename(cmd).toLowerCase();
  const isNode = base === "node" || base === "node.exe" || base === process.execPath.toLowerCase();
  return isNode && args.some((a) => a === "--test" || a.startsWith("--test-"));
}

function resolveCommand(rest) {
  if (rest.length === 0) {
    return {
      cmd: process.execPath,
      args: ["--test", "--test-reporter=tap"],
      injected: true,
      label: ["node", "--test"],
    };
  }
  const cmd = rest[0];
  const args = rest.slice(1);
  if (looksLikeNodeTest(cmd, args) && !args.some((a) => a.startsWith("--test-reporter"))) {
    // Insert the reporter next to the `--test` flag rather than appending it. Node stops parsing
    // options at the first positional argument, so a trailing `--test-reporter=tap` (e.g.
    // `node --test file.test.mjs --test-reporter=tap`) is read as an extra test file and the run
    // aborts with "Could not find '.../--test-reporter=tap'" without any TAP to summarize.
    const at = args.findIndex((a) => a === "--test" || a.startsWith("--test-"));
    args.splice(at + 1, 0, "--test-reporter=tap");
  }
  return { cmd, args, injected: false, label: [cmd, ...args] };
}

const writeStream = (kind, buf) => {
  if (kind === "out") process.stdout.write(buf);
  else process.stderr.write(buf);
};

// Capture child output under one shared byte budget. While under budget we buffer (ordered) so we
// can summarize; the moment the budget is exceeded we flush what we have and stream every further
// byte straight to the same process stream, so the complete original is delivered — never a
// truncated tail — and the test is never re-run.
function runTestCommand({ cmd, args, timeoutMs, capBytes }) {
  return new Promise((resolve) => {
    const chunks = []; // { kind: "out"|"err", buf } in arrival order, total <= capBytes
    let captured = 0;
    let capped = false;
    let timedOut = false;
    let settled = false;
    let sawStdout = false;
    let sawStderr = false;

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_TEST_ISOLATION;

    let child;
    try {
      child = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
        cwd: process.cwd(),
        shell: false,
      });
    } catch (err) {
      return resolve({ spawnError: err, code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut, capped });
    }

    const collect = (kind, buf) => {
      if (kind === "out") sawStdout = true;
      else sawStderr = true;
      if (capped) {
        writeStream(kind, buf);
        return;
      }
      captured += buf.length;
      if (captured > capBytes) {
        capped = true;
        for (const c of chunks) writeStream(c.kind, c.buf);
        chunks.length = 0;
        writeStream(kind, buf);
        return;
      }
      chunks.push({ kind, buf });
    };

    let killTimer = null;
    let forceTimer = null;
    // On timeout, bound how long we wait for the child (and any grandchild that inherited its
    // pipes) to release stdio: SIGTERM now, SIGKILL + force-finish shortly after. We never wait
    // unbounded on a pipe held open by a descendant.
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        forceTimer = setTimeout(() => {
          try {
            child.stdout.destroy();
          } catch {
            /* ignore */
          }
          try {
            child.stderr.destroy();
          } catch {
            /* ignore */
          }
          if (!settled) finish(null, "SIGTERM");
        }, 300);
        if (forceTimer.unref) forceTimer.unref();
      }, 300);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout.on("data", (buf) => collect("out", buf));
    child.stderr.on("data", (buf) => collect("err", buf));

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      const outBuf = Buffer.concat(chunks.filter((c) => c.kind === "out").map((c) => c.buf));
      const errBuf = Buffer.concat(chunks.filter((c) => c.kind === "err").map((c) => c.buf));
      resolve({ spawnError: null, code, signal, stdout: outBuf, stderr: errBuf, timedOut, capped, sawStdout, sawStderr });
    };

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (!settled) {
        settled = true;
        resolve({ spawnError: err, code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut, capped });
      }
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

// Preserve each stream's bytes; when both are non-empty, join with an explicit, documented
// boundary marker so a single saved file (and a single `read`) can reproduce both streams.
function combineRaw(stdoutBuf, stderrBuf) {
  if (!stderrBuf || stderrBuf.length === 0) return stdoutBuf;
  const sep = stdoutBuf.length === 0 || stdoutBuf[stdoutBuf.length - 1] === 0x0a ? "" : "\n";
  return Buffer.concat([stdoutBuf, Buffer.from(`${sep}# ---- stderr ----\n`, "utf8"), stderrBuf]);
}

function signalExit(sigName) {
  const num = os.constants && os.constants.signals ? os.constants.signals[sigName] : undefined;
  return 128 + (typeof num === "number" ? num : 15);
}

async function cmdRun(rest) {
  const L = limits();
  const { cmd, args, label } = resolveCommand(rest);

  const res = await runTestCommand({
    cmd,
    args,
    timeoutMs: L.timeoutMs,
    capBytes: L.capBytes,
  });

  if (res.spawnError) {
    warn(`could not start '${cmd}': ${res.spawnError.message}`);
    process.exitCode = res.spawnError.code === "ENOENT" ? 127 : EXIT.USAGE;
    return;
  }

  let childExit;
  if (res.code !== null && res.code !== undefined) childExit = res.code;
  else if (res.signal) childExit = signalExit(res.signal);
  else childExit = res.timedOut ? 124 : 1;

  // Delivering the raw output unchanged is always safe; each stream keeps its own bytes. When the
  // child itself wrote to stderr, do not write our own note there — that would alter the stream.
  const deliverRaw = (note) => {
    if (note && !(res.stderr && res.stderr.length)) warn(note);
    if (res.stdout && res.stdout.length) process.stdout.write(res.stdout);
    if (res.stderr && res.stderr.length) process.stderr.write(res.stderr);
    process.exitCode = res.timedOut ? 124 : childExit;
  };

  // Overflow already streamed the complete original; just finish with the real exit status. Only
  // add a note to stderr when we can do so without disturbing a stderr stream we are preserving.
  if (res.capped) {
    const note = !res.sawStderr
      ? `raw output exceeded ${L.capBytes} B; streamed the complete raw output and did not save it`
      : null;
    return deliverRaw(note);
  }
  if (res.timedOut) return deliverRaw(`test run timed out after ${L.timeoutMs} ms; delivered raw output`);
  if (res.signal) return deliverRaw(`test run terminated by ${res.signal}; delivered raw output`);

  const stdoutText = res.stdout.toString("utf8");
  const stderrText = res.stderr.toString("utf8");
  const raw = combineRaw(res.stdout, res.stderr);
  const rawBytes = raw.length;
  const rawLines = raw.toString("utf8").split("\n").length;

  const parsed = parseTap(stdoutText);
  const failureCount = parsed.tests.filter((t) => t.status === "fail").length;

  if (!parsed.ok) return deliverRaw("output is not recognisable TAP; delivered raw output");
  if (parsed.unknown.length && failureCount === 0) {
    return deliverRaw("output contains lines outside the supported TAP subset; delivered raw output");
  }
  const fatal = parsed.diagnostics.map((d) => d.text).filter(isSignificantDiagnostic).some((t) => FATAL_RE.test(t));
  if (fatal && failureCount === 0) {
    return deliverRaw("output reports an unrecoverable error without test results; delivered raw output");
  }

  // Only advertise a read range we can actually satisfy in one call. `read` indexes the saved
  // file, which is the combined stdout(+stderr) bytes, so compute the range over that same text.
  const rng = firstReadableRange(raw.toString("utf8"), L.readMaxBytes, L.readMaxLines);
  if (!rng) {
    return deliverRaw("cannot provide a bounded exact read for this log (a line exceeds the per-read limit); delivered raw output");
  }

  const placeholderId = newId();
  const summary = summarizeTap(parsed, {
    id: placeholderId,
    exitCode: res.code,
    exitSignal: res.signal,
    rawBytes,
    rawLines,
    readMaxBytes: L.readMaxBytes,
    readMaxLines: L.readMaxLines,
    readRange: rng,
    stderrText,
    recallCmd: process.env.MAGPIE_SQUEEZE_OUTPUT_CMD || BIN_NAME,
  });

  if (byteLen(summary) >= rawBytes) {
    return deliverRaw(
      `summary (${byteLen(summary)} B) has no byte benefit over raw (${rawBytes} B); delivered raw output`,
    );
  }

  let saved;
  try {
    saved = saveRecord({
      raw,
      exitCode: res.code,
      exitSignal: res.signal,
      command: label,
      format: "tap",
      stats: parsed.stats,
    });
  } catch (err) {
    return deliverRaw(`could not save raw log (${err.message}); delivered raw output`);
  }
  if (!saved || saved.unsavable) {
    const why = saved && saved.error ? `: ${saved.error}` : "";
    return deliverRaw(`could not save raw log (${saved ? saved.unsavable : "unknown"}${why}); delivered raw output`);
  }

  const finalSummary = summary.replaceAll(placeholderId, saved.id);
  process.stdout.write(finalSummary);
  process.exitCode = childExit;
}

// ---------------------------------------------------------------------------
// read: fetch an exact, bounded slice of the original log by id + line range

function parseRangeFlags(args, totalLines, meta) {
  let from = 1;
  let to = totalLines;
  let numbers = false;
  // Hard ceilings come from the record (stored at save time). Caller flags may only tighten them.
  const storedMaxBytes = meta.readMaxBytes || DEFAULTS.readMaxBytes;
  const storedMaxLines = meta.readMaxLines || DEFAULTS.readMaxLines;
  let maxBytes = storedMaxBytes;
  let maxLines = storedMaxLines;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--lines" || a === "-l") {
      const v = args[++i];
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(String(v || ""));
      if (!m) return { error: `--lines expects A-B (got '${v}')` };
      from = Number(m[1]);
      to = Number(m[2]);
    } else if (a === "--line") {
      from = to = Number(args[++i]);
    } else if (a === "--max-bytes") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) return { error: "--max-bytes expects a positive integer" };
      maxBytes = Math.min(storedMaxBytes, n); // may tighten, never raise
    } else if (a === "--max-lines") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) return { error: "--max-lines expects a positive integer" };
      maxLines = Math.min(storedMaxLines, n);
    } else if (a === "--numbers") {
      numbers = true;
    } else if (a === "--plain") {
      numbers = false;
    } else {
      return { error: `unknown read option '${a}'` };
    }
  }

  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
    return { error: `invalid line range ${from}-${to}` };
  }
  if (to > totalLines) {
    return { error: `range out of bounds: 1..${totalLines} (requested ${from}-${to})` };
  }
  const count = to - from + 1;
  if (count > maxLines) {
    return { error: `range too large: ${count} lines (max ${maxLines}); narrow the range` };
  }
  return { from, to, maxBytes, maxLines, numbers };
}

// Account one successful read in the record meta under the store lock, so concurrent readers
// never lose increments. Returns the updated meta (or null if the lock could not be taken).
function accountRead(id, p, bodyBytes) {
  if (!acquireLock(p)) return null;
  try {
    const metaPath = path.join(p.metaDir, `${id}.json`);
    const meta = safeReadJson(metaPath);
    if (!meta) return null;
    meta.readCount = (meta.readCount || 0) + 1;
    meta.readBytes = (meta.readBytes || 0) + bodyBytes;
    atomicWrite(metaPath, JSON.stringify(meta, null, 0), 0o600);
    return meta;
  } catch {
    return null;
  } finally {
    releaseLock(p);
  }
}

function cmdRead(args) {
  const id = args[0];
  if (!id) return die("read: missing record id");
  if (args[1] === "--help" || args[1] === "-h") return printHelp();

  const loaded = loadRecord(id);
  if (loaded.error === "invalid") return die(`invalid record id '${id}'`, EXIT.BAD_RANGE);
  if (loaded.error === "unsafe") return die(`record rejected: path is not a regular file in the store: ${id}`, EXIT.BAD_RANGE);
  if (loaded.error === "untrusted") return die(`record rejected: store directory is not private: ${id}`, EXIT.BAD_RANGE);
  if (loaded.error === "missing") return die(`record not found: ${id}`, EXIT.NOT_FOUND);

  const { meta, rawPath, paths } = loaded;
  if (meta.expiresAt && meta.expiresAt <= Date.now()) {
    removeRecord({ id, rawPath }, paths);
    return die(`record expired: ${id}`, EXIT.EXPIRED);
  }

  let raw;
  try {
    raw = fs.readFileSync(rawPath, "utf8");
  } catch (err) {
    return die(`cannot read record ${id}: ${err.message}`, EXIT.NOT_FOUND);
  }
  const allLines = raw.split("\n");
  const totalLines = allLines.length;

  const range = parseRangeFlags(args.slice(1), totalLines, meta);
  if (range.error) return die(`read: ${range.error}`, EXIT.BAD_RANGE);

  const slice = allLines.slice(range.from - 1, range.to);
  let body = slice
    .map((line, i) => (range.numbers ? `${range.from + i}\t${line}` : line))
    .join("\n");
  if (range.to < totalLines) body += "\n";

  if (byteLen(body) > range.maxBytes) {
    const got = byteLen(body);
    return die(
      `read: selected range is ${got} B, exceeds per-read limit ${range.maxBytes} B; narrow the range`,
      EXIT.BAD_RANGE,
    );
  }

  const updated = accountRead(id, paths, byteLen(body));
  const shown = updated || meta;

  process.stdout.write(body);
  warn(
    `read ${id} lines ${range.from}-${range.to} (${slice.length} of ${totalLines}) · ` +
      `${byteLen(body)} B · cumulative ${shown.readBytes || 0} B over ${shown.readCount || 0} read(s)`,
  );
  process.exitCode = EXIT.OK;
}

// ---------------------------------------------------------------------------
// gc: purge expired / over-limit (default), one record, or everything for this user

function cmdGc(args) {
  const L = limits();
  const p = storePaths();
  if (args.includes("--all")) {
    const recs = listRecords(p);
    for (const r of recs) removeRecord(r, p);
    const orphans = sweepOrphans(p, new Set());
    warn(`removed ${recs.length} record(s) and ${orphans} orphan file(s) (--all)`);
    process.exitCode = EXIT.OK;
    return;
  }
  const idIdx = args.indexOf("--id");
  if (idIdx !== -1) {
    const id = args[idIdx + 1];
    if (!ID_RE.test(String(id || ""))) return die(`gc: invalid record id '${id}'`);
    const loaded = loadRecord(id);
    if (loaded.error === "missing") return die(`gc: record not found: ${id}`, EXIT.NOT_FOUND);
    removeRecord({ id, rawPath: loaded.rawPath }, p);
    warn(`removed record ${id}`);
    process.exitCode = EXIT.OK;
    return;
  }
  const removed = prune(L, p);
  const orphans = sweepOrphans(p);
  warn(`removed ${removed.length} expired/over-limit record(s) and ${orphans} orphan file(s)`);
  process.exitCode = EXIT.OK;
}

// ---------------------------------------------------------------------------
// CLI entry

function printHelp() {
  const h = `magpie-squeeze output recall (client-side, local only)

Usage:
  ${BIN_NAME} run [-- <command...>]     run tests once, print a shorter result
  ${BIN_NAME} read <id> [--lines A-B] [--max-bytes N] [--max-lines N] [--numbers]
  ${BIN_NAME} gc [--all | --id <id>]    purge expired / all / one record

With no command, \`run\` executes this Node's \`--test\` with the TAP reporter. If you pass your
own node test command, \`--test-reporter=tap\` is added unless you set a reporter yourself.

The raw output is saved under a caller-private local directory (mode 0700); see the README for
the path, retention, capacity and per-read limits. Records expire and are pruned automatically.
The test run's exit status is passed straight through. Unknown output, an unsaveable or
unreadable-by-line log, or a summary with no real byte benefit all fall back to printing the raw
output unchanged; overflow streams the complete original without saving.
`;
  process.stdout.write(h);
}

export function parseArgs(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") return { sub: "help", rest };
  if (sub === "run") {
    let r = rest;
    if (r[0] === "--") r = r.slice(1);
    return { sub: "run", rest: r };
  }
  if (sub === "read") return { sub: "read", rest };
  if (sub === "gc") return { sub: "gc", rest };
  return { sub: "unknown", rest: argv };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  switch (parsed.sub) {
    case "help":
      return printHelp();
    case "run":
      return cmdRun(parsed.rest);
    case "read":
      return cmdRead(parsed.rest);
    case "gc":
      return cmdGc(parsed.rest);
    default:
      warn(`unknown command '${parsed.sub}'`);
      printHelp();
      process.exitCode = EXIT.USAGE;
  }
}

function isMain() {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((err) => {
    warn(`unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}
