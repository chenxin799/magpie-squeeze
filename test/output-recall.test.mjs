// Acceptance suite for the client-side long-output recall command (`squeeze.output.js`, the
// package `bin`). Offline, isolated: every run uses a throwaway store home and fixture dir, so no
// real user config, gateway, cache or network is touched.
//
// Run: node --test test/output-recall.test.mjs
//
// Contract under test:
//   - `run` executes the tests once, saves the raw log, and prints a shorter result that keeps
//     failing assertions, stack frames, source file/line and the summary stats.
//   - Passing results are folded away; evidence in the middle of the log is recoverable by line
//     range through the printed record id, byte-for-byte.
//   - The test run's exit status is passed straight through.
//   - Unknown format, a save failure, or a summary with no real byte benefit → raw output is
//     delivered unchanged and nothing is saved.
//   - Reads accept only a valid opaque id plus an in-range, size-bounded line range; missing,
//     expired, out-of-range and symlinked records are rejected with clear statuses.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "squeeze.output.js");
const { parseTap, summarizeTap } = await import(pathToFileURL(CLI).href);

// --- helpers -------------------------------------------------------------------------------

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFixture(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

// Invoke the CLI with an isolated store. Returns { status, stdout, stderr }.
function cli(args, opts = {}) {
  const env = {
    ...process.env,
    MAGPIE_SQUEEZE_OUTPUT_HOME: opts.home || tmp("osr-home-"),
    ...(opts.env || {}),
  };
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd || process.cwd(),
    env,
    encoding: "utf8",
    timeout: 60000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, env };
}

function storeHomeOf(env) {
  return env.MAGPIE_SQUEEZE_OUTPUT_HOME;
}

function walkFiles(root, visit) {
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of names) {
    const p = path.join(root, d.name);
    if (d.isDirectory()) walkFiles(p, visit);
    else visit(p);
  }
}

function recordsOf(home) {
  const metas = [];
  walkFiles(home, (p) => {
    if (p.endsWith(".json") && path.basename(path.dirname(p)) === "meta") {
      try {
        metas.push({ meta: JSON.parse(fs.readFileSync(p, "utf8")), path: p });
      } catch {
        /* ignore */
      }
    }
  });
  return metas;
}

// The saved raw log lives at <home>/<userKey>/raw/<id>.log; find it without assuming the key.
function rawPathFor(home, id) {
  let found = null;
  walkFiles(home, (p) => {
    if (!found && p.endsWith(`${id}.log`) && path.basename(path.dirname(p)) === "raw") found = p;
  });
  return found;
}

// Any leftover inter-process lock directories under the store (a hang symptom).
function findLocks(home) {
  const locks = [];
  walkFiles(home, (p) => {
    if (path.basename(p) === ".lock") locks.push(p);
  });
  return locks;
}

const N_PASS = 24;
function bigFailFixture({ withMiddleEvidence = false } = {}) {
  const lines = [];
  lines.push('import test from "node:test";');
  lines.push('import assert from "node:assert/strict";');
  lines.push(`for (let i = 0; i < ${N_PASS}; i++) {`);
  lines.push('  test("case " + i, (t) => {');
  lines.push("    t.diagnostic('case ' + i + ' did something');");
  lines.push("    assert.ok(true);");
  lines.push("  });");
  lines.push("}");
  lines.push('test("final failure", () => {');
  if (withMiddleEvidence) {
    lines.push("  const body = [];");
    lines.push("  for (let i = 0; i < 40; i++) {");
    lines.push("    body.push('detail line ' + i + (i === 26 ? ' <<MIDDLE-EVIDENCE port=9999>>' : ''));");
    lines.push("  }");
    lines.push("  assert.fail(body.join('\\n'));");
  } else {
    lines.push("  assert.equal(1, 2, 'FINAL-ASSERT-MARKER');");
  }
  lines.push("});");
  return lines.join("\n") + "\n";
}

// --- parser / summarizer unit tests ---------------------------------------------------------

const SAMPLE_TAP = [
  "TAP version 13",
  "# (node:1) [MODULE_TYPELESS_PACKAGE_JSON] Warning: noise",
  "# Subtest: alpha",
  "ok 1 - alpha",
  "  ---",
  "  duration_ms: 1.0",
  "  ...",
  "# Subtest: beta",
  "not ok 2 - beta",
  "  ---",
  "  type: 'test'",
  "  location: '/x/beta.test.js:6:1'",
  "  failureType: 'testCodeFailure'",
  "  error: |-",
  "    beta blew up",
  "    + actual - expected",
  "  operator: 'strictEqual'",
  "  actual: 'a'",
  "  expected: 'b'",
  "  code: 'ERR_ASSERTION'",
  "  stack: |-",
  "    TestContext.<anonymous> (file:///x/beta.test.js:8:10)",
  "    Test.run (node:internal/test_runner/test:1047:25)",
  "  ...",
  "1..2",
  "# tests 2",
  "# pass 1",
  "# fail 1",
  "# duration_ms 5.5",
].join("\n");

test("parseTap: recognizes results, failing yaml, plan and stats", () => {
  const p = parseTap(SAMPLE_TAP);
  assert.equal(p.ok, true);
  assert.equal(p.version, 13);
  assert.deepEqual(p.plan, { from: 1, to: 2 });
  assert.equal(p.tests.length, 2);
  assert.equal(p.tests[0].status, "pass");
  assert.equal(p.tests[0].name, "alpha");
  const beta = p.tests[1];
  assert.equal(beta.status, "fail");
  assert.equal(beta.name, "beta");
  assert.equal(beta.yaml.location, "/x/beta.test.js:6:1");
  assert.equal(beta.yaml.operator, "strictEqual");
  assert.equal(beta.yaml.actual, "a");
  assert.equal(beta.yaml.expected, "b");
  assert.match(beta.yaml.error, /beta blew up/);
  assert.match(beta.yaml.stack, /beta\.test\.js:8:10/);
  assert.equal(p.stats.tests, 2);
  assert.equal(p.stats.fail, 1);
  // The node module warning is a diagnostic line but flagged as framework noise.
  assert.ok(p.diagnostics.some((d) => /MODULE_TYPELESS/.test(d.text)));
});

test("parseTap: rejects non-TAP text", () => {
  assert.equal(parseTap("just some logs\nnot tap at all\n").ok, false);
  assert.equal(parseTap("").ok, false);
});

test("summarizeTap: keeps failure facts, folds passing, stays shorter", () => {
  const p = parseTap(SAMPLE_TAP);
  const raw = SAMPLE_TAP;
  const s = summarizeTap(p, {
    id: "r-0123456789abcdef",
    exitCode: 1,
    exitSignal: null,
    rawBytes: Buffer.byteLength(raw),
    rawLines: p.lineCount,
    readMaxBytes: 1048576,
    readMaxLines: 500,
  });
  assert.match(s, /FAIL beta/);
  assert.match(s, /beta\.test\.js:6:1/); // location
  assert.match(s, /beta\.test\.js:8:10/); // stack
  assert.match(s, /operator: strictEqual/);
  assert.match(s, /1 pass/);
  assert.match(s, /passing test/); // folded notice
  assert.match(s, /record r-0123456789abcdef/);
  assert.match(s, /read r-0123456789abcdef --lines/);
  // The passing test name is folded out of the body (it may only appear in the folded count line).
  assert.equal(/(^|\n)\s*(ok 1|## ).*alpha/.test(s), false);
});

// --- end-to-end: pass-through exit status -------------------------------------------------

test("run: passes a passing run's exit 0 through and saves a shorter summary", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "pass.test.mjs", bigFailFixture().replace(/test\("final failure"[\s\S]*$/, ""));
  const { status, stdout } = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(status, 0);
  assert.match(stdout, /node --test summary/);
  assert.match(stdout, /\(exit 0\)/);
  const recs = recordsOf(home);
  assert.equal(recs.length, 1);
  const raw = fs.readFileSync(rawPathFor(home, recs[0].meta.id), "utf8");
  assert.ok(Buffer.byteLength(stdout) < Buffer.byteLength(raw), "summary must be shorter than raw");
});

test("run: passes a failing run's exit 1 through", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "fail.test.mjs", bigFailFixture());
  const { status, stdout } = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(status, 1);
  assert.match(stdout, /\(exit 1\)/);
  assert.match(stdout, /FAIL final failure/);
  assert.match(stdout, /FINAL-ASSERT-MARKER/);
});

test("run: adds the TAP reporter when the caller passes a plain node --test", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "plain.test.mjs", bigFailFixture());
  const { status, stdout } = cli(["run", "--", process.execPath, "--test", file], { home });
  assert.equal(status, 1);
  assert.match(stdout, /node --test summary/);
});

// --- end-to-end: mid-stream evidence recovery + cumulative bytes ----------------------------

test("run+read: recovers mid-stream evidence at its original line and records cumulative bytes", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "evidence.test.mjs", bigFailFixture({ withMiddleEvidence: true }));
  const run = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(run.status, 1);

  // The long failure message is folded past errorMaxLines in the summary...
  assert.equal(run.stdout.includes("MIDDLE-EVIDENCE"), false, "summary should not carry the buried line");

  const recs = recordsOf(home);
  assert.equal(recs.length, 1);
  const meta = recs[0].meta;
  const raw = fs.readFileSync(rawPathFor(home, meta.id), "utf8");
  const rawLines = raw.split("\n");

  // ...but the exact line is in the saved raw log and locatable by line number.
  const evidenceIdx = rawLines.findIndex((l) => l.includes("MIDDLE-EVIDENCE"));
  assert.ok(evidenceIdx > 0, "evidence should exist in the middle of the raw log");
  const lineNo = evidenceIdx + 1;
  const from = Math.max(1, lineNo - 2);
  const to = Math.min(rawLines.length, lineNo + 2);

  const before = { count: meta.readCount || 0, bytes: meta.readBytes || 0 };
  const read = cli(["read", meta.id, "--lines", `${from}-${to}`, "--numbers"], { home });
  assert.equal(read.status, 0);
  assert.match(read.stdout, /MIDDLE-EVIDENCE port=9999/);
  // Numbered output carries the original line numbers.
  assert.match(read.stdout, new RegExp(`(^|\\n)${lineNo}\\t.*MIDDLE-EVIDENCE`));

  const after = recordsOf(home)[0].meta;
  assert.equal(after.readCount, before.count + 1);
  assert.ok(after.readBytes > before.bytes, "cumulative read bytes should grow");
  assert.equal(after.readBytes - before.bytes, Buffer.byteLength(read.stdout, "utf8"));
});

test("read: a full-range read reproduces the saved raw log byte-for-byte", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "exact.test.mjs", bigFailFixture());
  const run = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(run.status, 1);
  const meta = recordsOf(home)[0].meta;
  const raw = fs.readFileSync(rawPathFor(home, meta.id), "utf8");
  const total = raw.split("\n").length;
  const read = cli(["read", meta.id, "--lines", `1-${total}`], { home });
  assert.equal(read.status, 0);
  assert.equal(read.stdout, raw, "read must reproduce the original bytes exactly");
});

// --- nested TAP ----------------------------------------------------------------------------

test("run: keeps a failing child inside a nested group", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const src = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    "for (let i = 0; i < 24; i++) test('bulk ' + i, () => assert.ok(true));",
    "test('group', async (t) => {",
    "  await t.test('child ok', () => assert.ok(true));",
    "  await t.test('child bad', () => assert.equal('a', 'b', 'NESTED-BAD-MARKER'));",
    "});",
    "",
  ].join("\n");
  const file = writeFixture(dir, "nested.test.mjs", src);
  const { status, stdout } = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(status, 1);
  assert.match(stdout, /NESTED-BAD-MARKER/);
  assert.match(stdout, /child bad/);
});

// --- fallbacks: unknown format, no benefit, save failure -----------------------------------

test("run: unknown format delivers raw output unchanged and keeps the exit status", () => {
  const home = tmp("osr-home-");
  const { status, stdout, stderr } = cli(["run", "--", process.execPath, "-e", "process.stdout.write('plain junk\\n'); process.exit(7)"], { home });
  assert.equal(status, 7);
  assert.equal(stdout, "plain junk\n");
  assert.match(stderr, /not recognisable TAP/);
  assert.equal(recordsOf(home).length, 0, "nothing should be saved for unknown format");
});

test("run: no byte benefit delivers the raw TAP and saves nothing", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "tiny.test.mjs", 'import test from "node:test";\ntest("x", () => {});\n');
  const { status, stdout, stderr } = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(status, 0);
  assert.match(stdout, /^TAP version 13/);
  assert.match(stderr, /no byte benefit/);
  assert.equal(recordsOf(home).length, 0);
});

test("run: save failure delivers the raw output and keeps the exit status", () => {
  const blocker = path.join(tmp("osr-blocker-"), "afile");
  fs.writeFileSync(blocker, "x");
  // Point the store under a regular file so mkdir fails with ENOTDIR.
  const home = path.join(blocker, "sub");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "savefail.test.mjs", bigFailFixture());
  const { status, stdout, stderr } = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(status, 1);
  assert.match(stderr, /could not save raw log/);
  assert.match(stdout, /^TAP version 13/);
});

// --- read boundaries and lifecycle ---------------------------------------------------------

test("read: rejects out-of-range, oversized, malformed ranges and bad ids", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "bounds.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  const meta = recordsOf(home)[0].meta;

  assert.equal(cli(["read", meta.id, "--lines", `1-${meta.lines + 50}`], { home }).status, 4);
  assert.equal(cli(["read", meta.id, "--lines", "1-99999"], { home }).status, 4);
  assert.equal(cli(["read", meta.id, "--lines", "9-3"], { home }).status, 4);
  assert.equal(cli(["read", meta.id, "--lines", "nope"], { home }).status, 4);
  assert.equal(cli(["read", "not-an-id"], { home }).status, 4);
  assert.equal(cli(["read", "r-0000000000000000"], { home }).status, 4);
  // A read limit smaller than the selection is enforced too.
  const tooBig = cli(["read", meta.id, "--lines", "1-100", "--max-bytes", "10"], { home });
  assert.equal(tooBig.status, 4);
  assert.match(tooBig.stderr, /exceeds per-read limit/);
});

test("read: expired records are pruned and reported", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "exp.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], {
    home,
    env: { MAGPIE_SQUEEZE_OUTPUT_RETENTION_DAYS: "0" },
  });
  const meta = recordsOf(home)[0].meta;
  const expired = cli(["read", meta.id, "--lines", "1-3"], { home });
  assert.equal(expired.status, 4);
  assert.match(expired.stderr, /record expired/);
  assert.equal(recordsOf(home).length, 0, "expired record removed on access");
  assert.equal(cli(["read", meta.id, "--lines", "1-3"], { home }).status, 4); // now missing
});

test("store: enforces the record-count cap", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "cap.test.mjs", bigFailFixture());
  for (let i = 0; i < 3; i++) {
    cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], {
      home,
      env: { MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS: "2" },
    });
  }
  assert.equal(recordsOf(home).length, 2);
});

test("store: rejects a record whose raw file was replaced by a symlink", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "link.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  const meta = recordsOf(home)[0].meta;
  const rawPath = rawPathFor(home, meta.id);
  const outside = path.join(tmp("osr-outside-"), "secret.txt");
  fs.writeFileSync(outside, "SECRET\n");
  fs.rmSync(rawPath);
  fs.symlinkSync(outside, rawPath);
  const res = cli(["read", meta.id, "--lines", "1-2"], { home });
  assert.equal(res.status, 4);
  assert.match(res.stderr, /not a regular file/);
  assert.equal(res.stdout.includes("SECRET"), false);
});

test("gc: --all removes every record for this user", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "gc.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  assert.equal(recordsOf(home).length, 1);
  const res = cli(["gc", "--all"], { home });
  assert.equal(res.status, 0);
  assert.equal(recordsOf(home).length, 0);
});

// --- regressions for review blockers ------------------------------------------------------

const fsx = fs;

// Spawn the packaged CLI asynchronously (for concurrency probes).
function cliAsync(args, opts = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      MAGPIE_SQUEEZE_OUTPUT_HOME: opts.home || tmp("osr-home-"),
      ...(opts.env || {}),
    };
    const { spawn } = requireChild();
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd || process.cwd(), env });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.stdout.on("data", (b) => (stdout = Buffer.concat([stdout, b])));
    child.stderr.on("data", (b) => (stderr = Buffer.concat([stderr, b])));
    child.on("close", (status) => resolve({ status, stdout, stderr, env }));
  });
}
import { createRequire } from "node:module";
function requireChild() {
  return createRequire(import.meta.url)("node:child_process");
}

// Write a reusable emitter fixture that replays exact bytes from files (deterministic replay).
function writeEmitter(dir) {
  const emit = path.join(dir, "emit.mjs");
  fsx.writeFileSync(
    emit,
    `import fs from "node:fs";
const [body, code, err] = process.argv.slice(2);
process.stdout.write(fs.readFileSync(body));
if (err) process.stderr.write(fs.readFileSync(err));
process.exitCode = Number(code);
`,
  );
  return emit;
}
function replay(emit, w, { body, code = 1, err = null, home, env } = {}) {
  const args = ["run", "--", process.execPath, emit, path.join(w, body), String(code)];
  if (err) args.push(path.join(w, err));
  return cli(args, { home, env });
}

test("regression: default summary keeps every failure and a working read command", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const src =
    "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "for (let i=0;i<18;i++) test('failed '+i, () => assert.equal(i,-1,'DIAG-'+i));\n";
  const file = writeFixture(dir, "many.test.mjs", src);
  const run = cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home, env: { MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS: "5" } });
  assert.equal(run.status, 1);
  const raw = fsx.readFileSync(rawPathFor(home, recordsOf(home)[0].meta.id), "utf8");
  assert.ok(Buffer.byteLength(run.stdout) < Buffer.byteLength(raw), "summary must still be shorter");
  // Every one of the 18 failures must appear, including the last.
  assert.equal((run.stdout.match(/## FAIL /g) || []).length, 18, "all 18 failures present");
  assert.match(run.stdout, /## FAIL failed 17\b/);
  const m = /read (r-[0-9a-f]{16}) --lines (\d+-\d+)/.exec(run.stdout);
  assert.ok(m, "a concrete read command must be printed");
  const read = cli(["read", m[1], "--lines", m[2]], { home });
  assert.equal(read.status, 0, "the printed read command must actually work");
});

test("regression: structured assertion keeps the test's own location, not an object member", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const passes = Array.from({ length: 40 }, (_, i) => `# Subtest: pass ${i}\nok ${i + 1} - pass ${i}\n  ---\n  duration_ms: 0.1\n  type: 'test'\n  ...`).join("\n");
  const fail =
    "# Subtest: obj mismatch\nnot ok 41 - obj mismatch\n  ---\n  duration_ms: 1\n  type: 'test'\n" +
    "  location: '/work/sample.test.mjs:9:1'\n  failureType: 'testCodeFailure'\n  error: |-\n    ASSERT-OBJECT\n    + actual - expected\n\n      {\n    +   location: 'ACTUAL-OBJ'\n    -   location: 'EXPECTED-OBJ'\n        n: 1\n      }\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n" +
    "  expected:\n    location: 'EXPECTED-OBJ'\n    n: 1\n  actual:\n    location: 'ACTUAL-OBJ'\n    n: 1\n" +
    "  operator: 'deepStrictEqual'\n  stack: |-\n    TestContext.<anonymous> (file:///work/sample.test.mjs:9:35)\n  ...";
  const tape = `TAP version 13\n${passes}\n${fail}\n1..41\n# tests 41\n# pass 40\n# fail 1\n# duration_ms 20\n`;
  fsx.writeFileSync(path.join(w, "tape"), tape);
  const run = replay(emit, w, { body: "tape", code: 1, home });
  assert.equal(run.status, 1);
  const out = run.stdout.toString("utf8");
  const header = out.split("\n").find((l) => l.startsWith("## FAIL obj mismatch"));
  assert.ok(header, "failure header present (summary was delivered)");
  assert.match(header, /sample\.test\.mjs:9:1/, "header uses the test's own location");
  assert.equal(/@ ACTUAL-OBJ/.test(header), false, "header must not use an object member as location");
  assert.match(out, /actual:/);
  assert.match(out, /ACTUAL-OBJ/);
  assert.match(out, /EXPECTED-OBJ/);
});

test("regression: capture overflow streams the complete original, once, preserving exit", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const big = "TAP version 13\n" + Array.from({ length: 400 }, (_, i) => `# diagnostic line ${i} `.repeat(3)).join("\n") + "\n1..0\n";
  fsx.writeFileSync(path.join(w, "big"), big);
  const run = replay(emit, w, { body: "big", code: 1, home, env: { MAGPIE_SQUEEZE_OUTPUT_CAP_BYTES: "1024" } });
  assert.equal(run.status, 1, "exit status preserved");
  assert.equal(run.stdout, big, "complete original stdout delivered, not a truncated tail");
  assert.equal(run.stderr.toString("utf8").includes("streamed the complete raw output"), true);
  assert.equal(recordsOf(home).length, 0, "overflow is not saved");
});

test("regression: stdout and stderr share one capture budget; both delivered whole", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const out = "TAP version 13\n" + "ok 1 - x\n".repeat(200) + "1..200\n";
  const err = "status line\n".repeat(40);
  fsx.writeFileSync(path.join(w, "o"), out);
  fsx.writeFileSync(path.join(w, "e"), err);
  const cap = Math.max(out.length, err.length) + 1;
  const run = replay(emit, w, { body: "o", code: 1, err: "e", home, env: { MAGPIE_SQUEEZE_OUTPUT_CAP_BYTES: String(cap) } });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, out, "stdout preserved in full");
  assert.equal(run.stderr.toString("utf8"), err, "stderr preserved in full");
  assert.equal(recordsOf(home).length, 0);
});

test("regression: a UTF-8 character split across pipe chunks is saved byte-exact", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const passes = Array.from({ length: 200 }, (_, i) => `ok ${i + 1} - case ${i}`).join("\n");
  const tape = `TAP version 13\n# 汉字 comment\n${passes}\n1..200\n`;
  const tapeFile = path.join(dir, "tape");
  fsx.writeFileSync(tapeFile, tape);
  const split = path.join(dir, "split.mjs");
  fsx.writeFileSync(
    split,
    `import fs from "node:fs";
const b = fs.readFileSync(${JSON.stringify(tapeFile)});
const idx = b.indexOf(Buffer.from("汉")) + 1; // split inside the 3-byte character
process.stdout.write(b.subarray(0, idx));
setTimeout(() => process.stdout.write(b.subarray(idx)), 40);`,
  );
  const run = cli(["run", "--", process.execPath, split], { home });
  assert.equal(run.status, 0);
  const meta = recordsOf(home)[0].meta;
  const saved = fsx.readFileSync(rawPathFor(home, meta.id));
  assert.equal(saved.equals(Buffer.from(tape, "utf8")), true, "saved bytes must equal the original UTF-8 bytes");
});

test("regression: printed read range is actually readable; caller cannot raise stored limits", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const tape = "TAP version 13\n" + Array.from({ length: 60 }, (_, i) => `ok ${i + 1} - case ${i}`).join("\n") + "\n1..60\n";
  fsx.writeFileSync(path.join(w, "tape"), tape);
  const run = replay(emit, w, { body: "tape", code: 0, home, env: { MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES: "80", MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES: "12" } });
  assert.equal(run.status, 0);
  const m = /read (r-[0-9a-f]{16}) --lines (\d+-\d+)/.exec(run.stdout.toString("utf8"));
  assert.ok(m);
  const read = cli(["read", m[1], "--lines", m[2]], { home, env: { MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES: "80", MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES: "12" } });
  assert.equal(read.status, 0, "advertised range must fit the byte limit");
  // Attempting to widen the line limit must not work.
  const widen = cli(["read", m[1], "--lines", "1-60", "--max-lines", "9999"], { home, env: { MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES: "12" } });
  assert.equal(widen.status, 4);
});

test("regression: an over-long line makes the log unrecoverable by line -> deliver raw", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const longLine = "X".repeat(200);
  const tape = `TAP version 13\n# Subtest: bad\nnot ok 1 - bad\n  ---\n  type: 'test'\n  location: 'a.js:1:1'\n  error: |-\n    ${longLine}\n  stack: |-\n    at a.js:1:1\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n`;
  fsx.writeFileSync(path.join(w, "tape"), tape);
  const run = replay(emit, w, { body: "tape", code: 1, home, env: { MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES: "64" } });
  assert.equal(run.status, 1);
  assert.equal(run.stdout.toString("utf8"), tape, "raw delivered exactly");
  assert.equal(recordsOf(home).length, 0, "nothing saved when it cannot be read back by line");
});

test("regression: an unsavable record does not evict a valid one; MAX_RECORDS=0 saves nothing", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const medium = "TAP version 13\n" + Array.from({ length: 40 }, (_, i) => `ok ${i + 1} - normal`).join("\n") + "\n1..40\n";
  fsx.writeFileSync(path.join(w, "medium"), medium);
  const s = replay(emit, w, { body: "medium", code: 0, home, env: { MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES: "1024" } });
  assert.equal(s.status, 0);
  const first = recordsOf(home)[0].meta.id;
  const big = "TAP version 13\nnot ok 1 - big\n  ---\n  type: 'test'\n  error: |-\n" + "z\n".repeat(700) + "  ...\n1..1\n# fail 1\n";
  fsx.writeFileSync(path.join(w, "big"), big);
  replay(emit, w, { body: "big", code: 1, home, env: { MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES: "1024" } });
  // The old record must still be readable (not evicted for a record that cannot fit).
  const old = cli(["read", first, "--lines", "1-1"], { home, env: { MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES: "1024" } });
  assert.equal(old.status, 0, "existing valid record survives an unsavable save");
  // MAX_RECORDS=0 must return promptly, deliver both raw streams verbatim, pass the exit
  // status through, and store nothing. Assert finite exit + exact bytes so a hang can never be
  // mistaken for "nothing was saved".
  const zeroHome = tmp("osr-home-");
  const zeroStart = Date.now();
  const zeroRun = replay(emit, w, { body: "medium", code: 0, home: zeroHome, env: { MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS: "0" } });
  const zeroElapsed = Date.now() - zeroStart;
  assert.notEqual(zeroRun.status, null, "process must exit (no hang)");
  assert.equal(zeroRun.status, 0, "test exit status is passed straight through");
  assert.ok(zeroElapsed < 5000, `must return promptly (took ${zeroElapsed} ms)`);
  assert.equal(zeroRun.stdout, medium, "raw stdout delivered verbatim");
  // Child wrote no stderr, so the CLI's own "skipped (count)" note is the only stderr content.
  assert.match(zeroRun.stderr, /could not save raw log \(count\)/, "saving skipped via the count limit");
  assert.equal(recordsOf(zeroHome).length, 0, "MAX_RECORDS=0 stores nothing");
  assert.deepEqual(findLocks(zeroHome), [], "no lock left behind");
});

test("regression: MAX_RECORDS=0 with a failing run delivers both streams and keeps existing records", () => {
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  // Seed a normal record under a default store, then point MAX_RECORDS=0 at the same store.
  const home = tmp("osr-home-");
  const medium = "TAP version 13\n" + Array.from({ length: 40 }, (_, i) => `ok ${i + 1} - normal`).join("\n") + "\n1..40\n";
  fsx.writeFileSync(path.join(w, "medium"), medium);
  const seeded = replay(emit, w, { body: "medium", code: 0, home });
  assert.equal(seeded.status, 0);
  const existing = recordsOf(home).map((r) => r.meta.id);
  assert.equal(existing.length, 1);

  // A failing run whose raw would otherwise be summarized: both streams must be delivered whole.
  const out = "TAP version 13\nnot ok 1 - boom\n  ---\n  type: 'test'\n  location: 'a.js:1:1'\n  error: |-\n    KABOOM\n  ...\n1..1\n# tests 1\n# fail 1\n";
  const errText = "late warning line\n";
  fsx.writeFileSync(path.join(w, "o"), out);
  fsx.writeFileSync(path.join(w, "e"), errText);
  const started = Date.now();
  const run = cli(["run", "--", process.execPath, emit, path.join(w, "o"), "1", path.join(w, "e")], {
    home,
    env: { MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS: "0" },
  });
  const elapsed = Date.now() - started;
  assert.equal(run.status, 1, "failing exit passed through");
  assert.ok(elapsed < 5000, `must return promptly (took ${elapsed} ms)`);
  assert.equal(run.stdout, out, "raw stdout delivered verbatim");
  assert.equal(run.stderr, errText, "raw stderr delivered verbatim");
  // Existing record untouched, and no new record / lock left behind.
  assert.deepEqual(recordsOf(home).map((r) => r.meta.id), existing, "existing record not deleted");
  assert.equal(cli(["read", existing[0], "--lines", "1-1"], { home }).status, 0, "existing record still readable");
  assert.deepEqual(findLocks(home), [], "no lock left behind");
});

test("regression: concurrent reads keep the recorded count equal to successful reads", async () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const wide = "TAP version 13\n" + Array.from({ length: 120 }, (_, i) => `ok ${i + 1} - regular\n# ${"detail ".repeat(180)}`).join("\n") + "\n1..120\n";
  fsx.writeFileSync(path.join(w, "wide"), wide);
  const run = replay(emit, w, { body: "wide", code: 0, home });
  assert.equal(run.status, 0);
  const id = recordsOf(home)[0].meta.id;
  const results = await Promise.all(Array.from({ length: 12 }, () => cliAsync(["read", id, "--lines", "1-2"], { home })));
  const ok = results.filter((r) => r.status === 0).length;
  const delivered = results.filter((r) => r.status === 0).reduce((n, r) => n + r.stdout.length, 0);
  const meta = recordsOf(home)[0].meta;
  assert.equal(meta.readCount, ok, "recorded read count must equal successful reads");
  assert.equal(meta.readBytes, delivered, "recorded bytes must equal bytes delivered");
});

test("regression: a signalled test run exits 128+signal (SIGUSR2 -> 140)", () => {
  const home = tmp("osr-home-");
  const run = cli(["run", "--", process.execPath, "-e", "process.kill(process.pid,'SIGUSR2')"], { home });
  assert.equal(run.status, 140);
});

test("regression: incomplete TAP (no results, no plan) falls back to raw", () => {
  const home = tmp("osr-home-");
  const w = tmp("osr-replay-");
  const emit = writeEmitter(w);
  const body = "TAP version 13\n" + "initializing module\n".repeat(80) + "could not initialize synthetic fixture\n";
  fsx.writeFileSync(path.join(w, "interrupted"), body);
  const run = replay(emit, w, { body: "interrupted", code: 1, home });
  assert.equal(run.status, 1);
  assert.equal(run.stdout.toString("utf8"), body, "raw delivered exactly");
  assert.match(run.stdout.toString("utf8"), /could not initialize/);
  assert.equal(recordsOf(home).length, 0);
});

test("regression: a non-private store directory is refused for reads", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "priv.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  const meta = recordsOf(home)[0].meta;
  // Loosen the raw directory mode; a read must refuse rather than serve from a non-private dir.
  let rawDir = null;
  walkFiles(home, (p) => {
    if (!rawDir && path.basename(path.dirname(p)) === "raw") rawDir = path.dirname(p);
  });
  fsx.chmodSync(rawDir, 0o755);
  const read = cli(["read", meta.id, "--lines", "1-1"], { home });
  assert.equal(read.status, 4);
  assert.match(read.stderr, /not private/);
});

test("regression: gc removes a leftover orphan raw file that no meta points to", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const file = writeFixture(dir, "orphan.test.mjs", bigFailFixture());
  cli(["run", "--", process.execPath, "--test", "--test-reporter=tap", file], { home });
  const meta = recordsOf(home)[0].meta;
  let rawDir = null;
  walkFiles(home, (p) => {
    if (!rawDir && path.basename(path.dirname(p)) === "raw") rawDir = path.dirname(p);
  });
  const orphan = path.join(rawDir, "r-0123456789abcdef.log");
  fsx.writeFileSync(orphan, "orphan bytes");
  const gc = cli(["gc"], { home });
  assert.equal(gc.status, 0);
  assert.equal(fsx.existsSync(orphan), false, "orphan raw file swept");
  assert.equal(cli(["read", meta.id, "--lines", "1-1"], { home }).status, 0, "valid record untouched");
});

test("regression: timeout is bounded even when a descendant holds the pipe", () => {
  const home = tmp("osr-home-");
  const dir = tmp("osr-proj-");
  const child = path.join(dir, "brief-child.mjs");
  fsx.writeFileSync(
    child,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(()=>{},1000)"], { stdio: "inherit" });
setTimeout(()=>{}, 3000);`,
  );
  const start = Date.now();
  const run = cli(["run", "--", process.execPath, child], { home, env: { MAGPIE_SQUEEZE_OUTPUT_TIMEOUT_MS: "400" } });
  const elapsed = Date.now() - start;
  assert.equal(run.status, 124, "timeout exit code");
  assert.ok(elapsed < 1800, `must not wait long on an inherited pipe (took ${elapsed} ms)`);
});

test("regression: default discovery and explicit file each start the suite exactly once", () => {
  const home = tmp("osr-home-");
  const proj = tmp("osr-proj-");
  const counter = path.join(proj, "starts");
  const src =
    `import test from "node:test"; import fs from "node:fs";\n` +
    `fs.appendFileSync(${JSON.stringify(counter)}, "1");\n` +
    `for (let i=0;i<40;i++) test("ok "+i, () => {});\n`;
  fsx.writeFileSync(path.join(proj, "sample.test.mjs"), src);
  for (const args of [[], ["--", process.execPath, "--test", "sample.test.mjs"]]) {
    fsx.rmSync(counter, { force: true });
    const run = cli(["run", ...args], { home, cwd: proj });
    const starts = fsx.existsSync(counter) ? fsx.readFileSync(counter).length : 0;
    assert.equal(starts, 1, `suite must start exactly once (args ${JSON.stringify(args)})`);
    assert.match(run.stdout, /node --test summary/);
  }
});
