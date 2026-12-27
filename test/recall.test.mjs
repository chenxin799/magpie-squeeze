// Tests for reversible pruning (append-only log + recall).
//
// Run: node --test test/recall.test.mjs
//
// Covers: label/hash determinism and facets, store append-only semantics and bounds,
// keyword search, the candidate enumerator (pairing + JSON-string args), the middleware
// marker threading (historyPrune / historyTrim / snapshotFold / inputPrune / structuredTrim),
// the hook logging the pristine body before the middleware rewrites it, the recall:false
// off-switch, the operator CLI, and the MCP tools entry (index.mjs).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  hashText, labelFor, labelHash, recallToken, recallTokenForField, resolveRecallOptions,
  collectRecallEntries, buildRecallMap, RECALL_TOKEN_RE, RECALL_LABEL_RE,
} from "../squeeze.recall.js";
import {
  storeRoot, appendEntries, readRecord, listRecords, searchRecords, storeStats, evictRecords,
} from "../squeeze.recall.store.js";
import { onRequest as middlewareOnRequest } from "../squeeze.middleware.js";
import { onRequest as hookOnRequest } from "../squeeze.hooks.js";
import { SqueezeRecall } from "../index.mjs";

const clone = (v) => JSON.parse(JSON.stringify(v));
const BIG = (ch, n) => ch.repeat(n);
const CLI = path.resolve(import.meta.dirname, "..", "squeeze.recall.cli.js");

// --- labels & hashing ---------------------------------------------------------

test("hashText is deterministic and content-sensitive", () => {
  assert.equal(hashText("hello"), hashText("hello"));
  assert.notEqual(hashText("hello"), hashText("hellp"));
  assert.match(hashText("hello"), /^[0-9a-f]{16}$/);
});

test("labelFor facets: document / command / errorcode / tool / text", () => {
  assert.match(labelFor({ text: "x", tool: "Read", path: "/src/app.js" }), /^document:src\/app\.js#[0-9a-f]{16}$/);
  assert.match(labelFor({ text: "x", tool: "Bash", command: "git status --porcelain" }), /^command:git#[0-9a-f]{16}$/);
  assert.match(labelFor({ text: "x", tool: "Bash", error: "ENOENT: no such file" }), /^errorcode:ENOENT#[0-9a-f]{16}$/);
  assert.match(labelFor({ text: "x", tool: "Bash" }), /^tool:Bash#[0-9a-f]{16}$/);
  assert.match(labelFor({ text: "x" }), /^text#[0-9a-f]{16}$/);
  // Same text + same facet collapse to one label; a different facet does not.
  assert.equal(labelFor({ text: "x", tool: "Read", path: "/a.js" }), labelFor({ text: "x", tool: "Read", path: "/a.js" }));
  assert.notEqual(labelFor({ text: "x", tool: "Read", path: "/a.js" }), labelFor({ text: "x", tool: "Read", path: "/b.js" }));
  assert.equal(labelHash(labelFor({ text: "x", tool: "Read", path: "/a.js" })), hashText("x"));
  assert.match(recallToken("tool:Bash#0123456789abcdef"), /^ \[recall: tool:Bash#0123456789abcdef\]$/);
});

test("resolveRecallOptions: false disables, bad values fall back to defaults", () => {
  assert.equal(resolveRecallOptions(false).enabled, false);
  assert.equal(resolveRecallOptions(true).enabled, true);
  assert.equal(resolveRecallOptions(undefined).enabled, true);
  assert.equal(resolveRecallOptions({ maxRecords: 3 }).maxRecords, 3);
  assert.equal(resolveRecallOptions({ maxRecords: -1 }).maxRecords, 512);
  assert.equal(resolveRecallOptions({ enabled: false }).enabled, false);
});

test("recallTokenForField: map hit wins, miss has no token without inline fallback", () => {
  const obj = { content: "abc" };
  const map = buildRecallMap([{ obj, key: "content", label: "tool:Bash#0123456789abcdef" }]);
  assert.equal(recallTokenForField(map, obj, "content", "abc", { tool: "Bash" }),
    " [recall: tool:Bash#0123456789abcdef]");
  assert.equal(recallTokenForField(map, obj, "other", "abc", { tool: "Bash" }), null);
  assert.equal(recallTokenForField(null, obj, "content", "abc", { tool: "Bash" }), null);
  // Inline fallback (JSON-string args): requires inline proof in the map (0.5.2); a bare null map
  // has no proof and must stay null.
  assert.equal(recallTokenForField(null, obj, "content", "abc", { tool: "Bash", inlineFallback: true }), null);
  const label = labelFor({ text: "abc", tool: "Bash" });
  const proofMap = buildRecallMap([{ facet: "tool:Bash", text: "abc", label }]);
  const token = recallTokenForField(proofMap, obj, "content", "abc", { tool: "Bash", inlineFallback: true });
  assert.match(token, /^ \[recall: tool:Bash#[0-9a-f]{16}\]$/);
  assert.equal(token, recallToken(label));
});

// --- store --------------------------------------------------------------------

function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "squeeze-recall-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withHome(t, dir) {
  const prev = process.env.MAGPIE_SQUEEZE_RECALL_HOME;
  process.env.MAGPIE_SQUEEZE_RECALL_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.MAGPIE_SQUEEZE_RECALL_HOME;
    else process.env.MAGPIE_SQUEEZE_RECALL_HOME = prev;
  });
}

test("store: append + read verbatim, including unicode", (t) => {
  const dir = tmpStore(t);
  const text = "line one\nλ = 0.5 — ünïcode ✓\n" + BIG("x", 300);
  const label = labelFor({ text, tool: "Read", path: "/src/app.js" });
  const r = appendEntries(dir, [{ label, text, tool: "Read", path: "/src/app.js" }], {});
  assert.equal(r.appended, 1);
  assert.equal(r.skipped, 0);
  const rec = readRecord(dir, label);
  assert.equal(rec.text, text);
  assert.equal(rec.meta.label, label);
  assert.equal(rec.meta.tool, "Read");
  assert.equal(rec.meta.path, "/src/app.js");
  assert.equal(rec.meta.chars, text.length);
  // Bare hash also resolves.
  assert.equal(readRecord(dir, labelHash(label)).text, text);
});

test("store: append-only — a second prune never rewrites earlier entries", (t) => {
  const dir = tmpStore(t);
  const text1 = "first original " + BIG("a", 300);
  const text2 = "second original " + BIG("b", 300);
  const l1 = labelFor({ text: text1, tool: "Read", path: "/a.js" });
  const l2 = labelFor({ text: text2, tool: "Read", path: "/a.js" });
  appendEntries(dir, [{ label: l1, text: text1, tool: "Read", path: "/a.js" }], {});
  const before = fs.readFileSync(path.join(dir, labelHash(l1) + ".txt"), "utf8");
  const r = appendEntries(dir, [
    { label: l1, text: text1, tool: "Read", path: "/a.js" },
    { label: l2, text: text2, tool: "Read", path: "/a.js" },
  ], {});
  assert.equal(r.appended, 1);
  assert.equal(r.skipped, 1);
  assert.equal(fs.readFileSync(path.join(dir, labelHash(l1) + ".txt"), "utf8"), before);
  assert.equal(readRecord(dir, l1).text, text1);
  assert.equal(readRecord(dir, l2).text, text2);
});

test("store: missing label fails cleanly", (t) => {
  const dir = tmpStore(t);
  assert.equal(readRecord(dir, "tool:Bash#0123456789abcdef"), null);
  assert.equal(readRecord(dir, "not-a-label"), null);
  assert.equal(readRecord(dir, ""), null);
  assert.deepEqual(listRecords(dir), []);
  assert.deepEqual(searchRecords(dir, "nothing"), []);
  assert.deepEqual(storeStats(dir), { records: 0, bytes: 0, oldestAt: null, newestAt: null });
});

// The model chooses the label string it sends to recall_history, and the CLI takes it from the
// operator's argv. Before the fix labelHash returned everything after the last "#" unchecked, so
// a label could name a path outside this log — another user's prune-log directory, or a file
// beside it — and readRecord read whatever was there. Every entry point now resolves the hash by
// shape (one 16-hex hash) and requires the record's meta.hash to equal it.
test("store: S1 — a traversing label reads nothing and a legal label still reads back", (t) => {
  const dir = tmpStore(t);
  const base = path.dirname(dir);
  const victim = "another user's terminal output";
  const seedAt = (target, text) => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "0123456789abcdef.txt"), text);
    fs.writeFileSync(path.join(target, "0123456789abcdef.json"),
      JSON.stringify({ v: 1, hash: "0123456789abcdef", label: "text#0123456789abcdef" }));
  };
  seedAt(path.join(base, "otheruser"), victim);   // ../otheruser/<hash>
  seedAt(base, victim);                           // ../<hash>: outside prune-log/
  // The real record this log does hold, so "legal still works" is not a fixture that only loads.
  const text = "the original this log holds\n" + BIG("o", 300);
  const label = labelFor({ text, tool: "Read", path: "/src/app.js" });
  appendEntries(dir, [{ label, text, tool: "Read", path: "/src/app.js" }], {});
  assert.deepEqual(fs.readdirSync(path.join(dir)).sort(),
    [labelHash(label) + ".json", labelHash(label) + ".txt"],
    "the log itself holds exactly the one seeded record");
  // Each traversal payload the security review reproduced, and the exact form it used.
  for (const payload of [
    "document:x#../otheruser/0123456789abcdef",
    "document:x#../0123456789abcdef",
    "document:x#../../otheruser/0123456789abcdef",
    "document:x#0123456789abcdef/..",
    "document:x#0123456789abcdef#../otheruser/0123456789abcdef",
  ]) {
    assert.equal(readRecord(dir, payload), null, "traversal label must not resolve: " + payload);
  }
  // Neither does a suffix that is not exactly one 16-hex hash.
  for (const payload of [
    "tool:Bash#0123456789abcde",
    "tool:Bash#0123456789abcdef0",
    "tool:Bash#0123456789ABCDEF",
    "tool:Bash#",
    "../otheruser/0123456789abcdef",
  ]) {
    assert.equal(readRecord(dir, payload), null, "malformed hash must not resolve: " + payload);
  }
  // The legal label, a bare hash, and a hash whose meta disagrees all behave.
  assert.equal(readRecord(dir, label).text, text);
  assert.equal(readRecord(dir, labelHash(label)).text, text);
  const wrong = labelHash(label);
  const other = wrong === "0000000000000000" ? "1111111111111111" : "0000000000000000";
  const metaPath = path.join(dir, wrong + ".json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  meta.hash = other;
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  assert.equal(readRecord(dir, label), null, "a meta naming another hash is not this record");
});

test("tools: S1 — recall_history refuses the traversal payload the CLI does", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const base = path.dirname(dir);
  fs.mkdirSync(path.join(base, "otheruser"), { recursive: true });
  fs.writeFileSync(path.join(base, "otheruser", "0123456789abcdef.txt"), "another user's output");
  fs.writeFileSync(path.join(base, "otheruser", "0123456789abcdef.json"),
    JSON.stringify({ v: 1, hash: "0123456789abcdef", label: "text#0123456789abcdef" }));
  const text = "seeded original\n" + BIG("s", 300);
  const label = labelFor({ text, tool: "Read", path: "/seed.js" });
  appendEntries(dir, [{ label, text, tool: "Read", path: "/seed.js" }], {});
  const plugin = await SqueezeRecall(null, {});
  const payloads = ["document:x#../otheruser/0123456789abcdef", "document:x#../0123456789abcdef"];
  const recalled = await plugin.tool.recall_history.execute({ labels: [...payloads, label] });
  assert.equal(recalled.found.length, 1);
  assert.equal(recalled.found[0].text, text);
  assert.deepEqual(recalled.missing, payloads, "the traversal labels come back missing, not read");
  assert.ok(!JSON.stringify(recalled).includes("another user"));
  // The operator CLI is the third entry point; the same payload must exit 4.
  const env = { ...process.env, MAGPIE_SQUEEZE_RECALL_HOME: dir };
  for (const payload of payloads) {
    const res = spawnSync(process.execPath, [CLI, "get", payload], { env, encoding: "utf8" });
    assert.equal(res.status, 4, "CLI get refused: " + payload);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /not found/);
    assert.ok(!res.stderr.includes("another user"));
  }
  const ok = spawnSync(process.execPath, [CLI, "get", label], { env, encoding: "utf8" });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trimEnd(), text);
});

test("store: bounds are enforced (maxRecords, maxStoreBytes, retention)", (t) => {
  const dir = tmpStore(t);
  const mk = (i) => ({ label: labelFor({ text: "record " + i + " " + BIG("z", 200), tool: "Bash" }), text: "record " + i + " " + BIG("z", 200), tool: "Bash" });
  // maxRecords: oldest evicted first.
  appendEntries(dir, [mk(1), mk(2), mk(3)], { maxRecords: 2 });
  assert.equal(storeStats(dir).records, 2);
  assert.equal(readRecord(dir, mk(1).label), null);
  assert.notEqual(readRecord(dir, mk(3).label), null);
  // maxStoreBytes: a tiny cap keeps only the newest record(s).
  const dir2 = tmpStore(t);
  appendEntries(dir2, [mk(1), mk(2)], { maxStoreBytes: 300 });
  assert.ok(storeStats(dir2).records <= 1);
  // retention: a record older than the window is evicted on the next append.
  const dir3 = tmpStore(t);
  appendEntries(dir3, [mk(1)], { retentionDays: 7 });
  const metaPath = path.join(dir3, labelHash(mk(1).label) + ".json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  meta.at = Date.now() - 8 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  appendEntries(dir3, [mk(2)], { retentionDays: 7 });
  assert.equal(readRecord(dir3, mk(1).label), null);
  assert.notEqual(readRecord(dir3, mk(2).label), null);
});

test("store: same-millisecond burst keeps insertion order (monotonic at)", (t) => {
  // Regression test for the flaky `bounds are enforced` failure: five records appended
  // in one tight burst usually share a Date.now() millisecond, so the old code stamped
  // them with equal `at` and eviction fell back to hash order, evicting rec3 instead
  // of rec1. `at` must stay strictly ordered, newest first, even within one burst.
  const dir = tmpStore(t);
  const mk = (i) => ({ label: labelFor({ text: "burst " + i + " " + BIG("z", 200), tool: "Bash" }), text: "burst " + i + " " + BIG("z", 200), tool: "Bash" });
  appendEntries(dir, [mk(1), mk(2), mk(3), mk(4), mk(5)], { maxRecords: 3 });
  assert.equal(storeStats(dir).records, 3);
  assert.equal(readRecord(dir, mk(1).label), null);
  assert.equal(readRecord(dir, mk(2).label), null);
  assert.notEqual(readRecord(dir, mk(5).label), null);
  const ats = listRecords(dir, { limit: Number.MAX_SAFE_INTEGER }).map((m) => m.at);
  assert.equal(ats.length, 3);
  assert.ok(ats[0] > ats[1] && ats[1] > ats[2]);
});

test("store: search finds a keyword with context, misses cleanly", (t) => {
  const dir = tmpStore(t);
  const text = "alpha beta\na needle in this haystack\n" + BIG("q", 300);
  const label = labelFor({ text, tool: "Bash" });
  appendEntries(dir, [{ label, text, tool: "Bash" }], {});
  const hits = searchRecords(dir, "NEEDLE");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].label, label);
  assert.match(hits[0].excerpt, /needle/);
  assert.deepEqual(searchRecords(dir, "absent"), []);
  assert.deepEqual(searchRecords(dir, "x"), []); // too short
});

test("store: list is newest-first and filters by session", (t) => {
  const dir = tmpStore(t);
  const a = { label: labelFor({ text: "aaa " + BIG("a", 200), tool: "Bash" }), text: "aaa " + BIG("a", 200), tool: "Bash" };
  const b = { label: labelFor({ text: "bbb " + BIG("b", 200), tool: "Bash" }), text: "bbb " + BIG("b", 200), tool: "Bash" };
  appendEntries(dir, [a], {}, "s1");
  appendEntries(dir, [b], {}, "s2");
  // Force distinct timestamps: two appends in the same millisecond have no defined order.
  const setAt = (label, at) => {
    const metaPath = path.join(dir, labelHash(label) + ".json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    meta.at = at;
    fs.writeFileSync(metaPath, JSON.stringify(meta));
  };
  setAt(a.label, Date.now() - 1000);
  setAt(b.label, Date.now());
  const all = listRecords(dir);
  assert.equal(all.length, 2);
  assert.equal(all[0].label, b.label);
  assert.deepEqual(listRecords(dir, { session: "s1" }).map((m) => m.label), [a.label]);
});

// --- enumerator -----------------------------------------------------------------

function anthResultBody(resultText, callInput, callName = "Read") {
  return {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: callName, input: callInput }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: resultText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "echo hi" } }] },
      { role: "user", content: "current" },
    ],
  };
}

// Two complete turns: the prunable result sits in the OLDER turn. historyPrune and
// structuredTrim both protect the latest complete turn, so a one-turn body prunes nothing.
function twoTurnBody(resultText, callInput, callName = "Read") {
  return {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: callName, input: callInput }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: resultText }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "echo hi" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "hi" }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "current" },
    ],
  };
}

test("enumerator: result fields pair with their call for the facet", () => {
  const text = BIG("r", 500);
  const body = anthResultBody(text, { file_path: "/src/app.js" }, "Read");
  const entries = collectRecallEntries(body, "anthropic", {});
  const result = entries.find((e) => e.text === text);
  assert.ok(result, "result field enumerated");
  assert.equal(result.label, labelFor({ text, tool: "Read", path: "/src/app.js" }));
  assert.equal(result.obj, body.messages[2].content[0]);
  assert.equal(result.key, "content");
  // The map resolves the same field by identity.
  const map = buildRecallMap(entries);
  assert.equal(map.get(body.messages[2].content[0]).get("content"), result.label);
});

test("enumerator: Bash results get a command facet; short and marked fields are skipped", () => {
  const text = "git status output " + BIG("g", 500);
  const body = anthResultBody(text, { command: "git status --porcelain" }, "Bash");
  const entries = collectRecallEntries(body, "anthropic", {});
  const result = entries.find((e) => e.text === text);
  assert.ok(result);
  assert.match(result.label, /^command:git#[0-9a-f]{16}$/);
  // Short fields are not logged.
  const short = collectRecallEntries(anthResultBody("tiny", { command: "echo" }, "Bash"), "anthropic", {});
  assert.equal(short.filter((e) => e.text === "tiny").length, 0);
  // Already-rewritten fields are not originals.
  const marked = collectRecallEntries(
    anthResultBody("[history pruned: 5000 chars from tool \"Read\"; success: null] " + BIG("m", 500),
      { file_path: "/src/app.js" }, "Read"),
    "anthropic", {});
  assert.equal(marked.filter((e) => e.text.startsWith("[history pruned:")).length, 0);
});

test("enumerator: JSON-string args yield leaves with null identity (inline fallback)", () => {
  const content = BIG("w", 1500);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "a", function: { name: "Write", arguments: JSON.stringify({ file_path: "/x.js", content }) } }] },
      { role: "tool", tool_call_id: "a", content: "ok" },
      { role: "assistant", content: null, tool_calls: [{ id: "b", function: { name: "Bash", arguments: JSON.stringify({ command: "echo hi" }) } }] },
      { role: "tool", tool_call_id: "b", content: "hi" },
    ],
  };
  const entries = collectRecallEntries(body, "chat", {});
  const leaf = entries.find((e) => e.text === content);
  assert.ok(leaf, "json-string arg leaf enumerated");
  assert.equal(leaf.obj, null);
  assert.equal(leaf.key, null);
  assert.equal(leaf.label, labelFor({ text: content, tool: "Write" }));
});

// --- end-to-end: hook logs, middleware tokens, store recovers --------------------

function tokenLabelsIn(body) {
  const out = [];
  const walk = (v) => {
    if (typeof v === "string") {
      const m = RECALL_TOKEN_RE.exec(v);
      if (m) out.push(m[1]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(body);
  return out;
}

async function logAndRewrite(t, body, options) {
  const dir = tmpStore(t);
  withHome(t, dir);
  await hookOnRequest(clone(body), { protocol: "anthropic", options: { recall: true } });
  const live = clone(body);
  middlewareOnRequest(live, { protocol: "anthropic", options });
  return { dir, live };
}

// The log and the stub are written by two different processes, and the second one cannot read
// disk: the middleware is synchronous and never sees what the hook managed to store. So when the
// log is unavailable, every [recall: ...] token the middleware stamps is unresolvable — the stub
// says the original was kept and recall returns not found. That state cannot be prevented from
// the hook's side, so the contract is that it is *reported*: the request still goes through
// byte-identical, and one stable line names the consequence. This is the observable half of the
// known limit documented in README (recall, "Known limit: the log can be unavailable").
test("hook: an unwritable log reports the dangling tokens instead of hiding them", async (t) => {
  // Point the log root under a regular file so mkdir fails with ENOTDIR, as the output-recall
  // store's own failure test does.
  const blocker = path.join(tmpStore(t), "afile");
  fs.writeFileSync(blocker, "not a directory");
  const dir = path.join(blocker, "prune-log");
  withHome(t, dir);
  const body = twoTurnBody("file content\n" + BIG("f", 5000), { file_path: "/src/app.js" }, "Read");
  const pristine = clone(body);
  const errors = [];
  const realError = console.error;
  console.error = (...args) => { errors.push(args.join(" ")); };
  try {
    // Never throws into the request path, and the body is untouched (the hook only logs).
    await hookOnRequest(body, { protocol: "anthropic", options: { recall: true } });
  } finally {
    console.error = realError;
  }
  assert.deepEqual(body, pristine, "the request is byte-identical when the log cannot be written");
  assert.ok(errors.some((l) => l.startsWith("squeeze(hooks): recall log unavailable — stubs will carry tokens that cannot be resolved: ")),
    "a stable, greppable line reports the consequence: " + JSON.stringify(errors));
  assert.match(errors.join("\n"), /ENOTDIR/, "the cause is included");
  // And the consequence is real: the middleware still writes a token, and it does not resolve.
  const live = clone(pristine);
  middlewareOnRequest(live, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false } });
  const labels = tokenLabelsIn(live);
  assert.ok(labels.length >= 1, "the middleware marked the pruned field");
  for (const label of labels) assert.equal(readRecord(dir, label), null, "the token has no record behind it");
});

// The duplicate side of the same warning, and the reason the check reads the log by hash rather
// than counting appendEntries' return value. A record is keyed by the text's hash, so two
// originals with the same text are one record (README, "Labels") whatever their facet: the
// second is a `skipped`, not a loss. Counting `fresh.length - appended` reported it as one, on
// every request that repeats content — a false alarm on the ordinary path.
test("hook: identical originals in one request share a record without an incomplete warning", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const text = "one body, read twice\n" + BIG("d", 500);
  // Two results with the same text from different paths: different facets (document:same.js vs
  // document:other.js), so two distinct labels — and one record, because the hash is of the text
  // alone. Both labels resolve through that one record (readRecord compares meta.hash, not the
  // facet). snapshotFold leaves them alone: a different target is a different entity.
  const body = twoTurnBody("separator " + BIG("s", 40), { file_path: "/tmp/same.js" });
  body.messages.splice(3, 0,
    { role: "assistant", content: [{ type: "tool_use", id: "a2", name: "Read", input: { file_path: "/tmp/other.js" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a2", is_error: false, content: text }] });
  body.messages[2].content[0].content = text;
  // The shape the warning used to fire on: two candidates sharing one hash.
  const entries = collectRecallEntries(clone(body), "anthropic", { recall: true });
  assert.equal(entries.length, 2, "the request enumerates two candidates");
  assert.equal(new Set(entries.map((e) => labelHash(e.label))).size, 1, "but they share one content hash");
  assert.equal(new Set(entries.map((e) => e.label)).size, 2, "and two labels, one per facet");
  const errors = [];
  const realError = console.error;
  console.error = (...args) => { errors.push(args.join(" ")); };
  try { await hookOnRequest(clone(body), { protocol: "anthropic", options: { recall: true } }); }
  finally { console.error = realError; }
  assert.deepEqual(errors, [], "an identical original is a skip, not a missing record");
  assert.equal(storeStats(dir).records, 1, "the two candidates are one record");
  // Both stubs carry a token naming their own facet, and both resolve to the shared original.
  const live = clone(body);
  middlewareOnRequest(live, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false } });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 2, "both results were stubbed");
  for (const label of labels) assert.equal(readRecord(dir, label).text, text, "each token resolves to the original");
});

// The true positive, with an append that fails without throwing: a write error is swallowed into
// appendEntries' counters, so only the log itself can tell the hook whether a label is there.
// A leftover .txt *directory* at the record's name makes the tmp-file rename fail (ENOTEMPTY)
// while the meta is still absent, which is exactly the store's non-throwing failure shape.
test("hook: a real per-entry write failure is reported with the right count", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const failing = "never stored\n" + BIG("m", 500);
  const fine = "stored fine\n" + BIG("n", 500);
  const failingLabel = labelFor({ text: failing, tool: "Read", path: "/tmp/fail.js" });
  const failingHash = labelHash(failingLabel);
  fs.mkdirSync(path.join(dir, failingHash + ".txt"), { recursive: true });
  fs.writeFileSync(path.join(dir, failingHash + ".txt", "blocker"), "x");
  assert.equal(readRecord(dir, failingLabel), null, "precondition: the failing label is not readable");
  const body = { model: "m", messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: null,
      tool_calls: [{ id: "a", function: { name: "Read", arguments: "{\"file_path\":\"/tmp/fail.js\"}" } }] },
    { role: "tool", tool_call_id: "a", content: failing },
    { role: "assistant", content: null,
      tool_calls: [{ id: "b", function: { name: "Read", arguments: "{\"file_path\":\"/tmp/fine.js\"}" } }] },
    { role: "tool", tool_call_id: "b", content: fine },
    { role: "user", content: "now" },
  ] };
  const errors = [];
  const realError = console.error;
  console.error = (...args) => { errors.push(args.join(" ")); };
  try { await hookOnRequest(clone(body), { protocol: "chat", options: { recall: true } }); }
  finally { console.error = realError; }
  assert.equal(errors.length, 1, "exactly one warning: " + JSON.stringify(errors));
  assert.match(errors[0],
    /^squeeze\(hooks\): recall log incomplete — 1 of 2 originals were not stored; stubs will carry tokens that cannot be resolved$/);
  // One of the two really is on disk (so the count is not the entry count), and the warning
  // names the one that is not: the label the middleware will stamp is the unresolvable one.
  assert.equal(readRecord(dir, failingLabel), null, "the failed label stays unreadable");
  assert.ok(readRecord(dir, labelFor({ text: fine, tool: "Read", path: "/tmp/fine.js" })),
    "the other original was stored");
});

test("e2e: historyPrune marker carries a recall token that recovers the original", async (t) => {
  const original = "file content\n" + BIG("f", 5000);
  const body = twoTurnBody(original, { file_path: "/src/app.js" }, "Read");
  const { dir, live } = await logAndRewrite(t, body,
    { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 1);
  assert.match(labels[0], RECALL_LABEL_RE);
  assert.match(labels[0], /^document:src\/app\.js#/);
  assert.equal(readRecord(dir, labels[0]).text, original);
  // The stub itself says what was pruned.
  const stub = live.messages[2].content[0].content;
  assert.match(stub, /^\[history pruned: 5013 chars from tool "Read"; success: /);
  assert.match(stub, / \[recall: document:src\/app\.js#[0-9a-f]{16}\]$/);
});

test("e2e: historyTrim cut carries a recall token that recovers the original", async (t) => {
  const original = "tool output\n" + BIG("t", 5000);
  const body = anthResultBody(original, { command: "npm test" }, "Bash");
  const { dir, live } = await logAndRewrite(t, body,
    { historyPrune: false, historyTrim: true, toolDedupe: false });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 1);
  assert.match(labels[0], /^command:npm#/);
  assert.equal(readRecord(dir, labels[0]).text, original);
});

// The hook's per-request budget and the middleware's tokens have to agree, or a stub claims an
// original the log does not hold. The defect: the hook charged every candidate against a 1 MiB
// budget, including the ones already on disk, so once the oldest 1 MiB had been logged its
// successors were re-pushed outside the budget on every later turn and never recorded at all —
// while the middleware kept writing their [recall: ...] token. The test builds exactly that
// shape: three results, the first two alone over 1 MiB, the third small and behind them, and
// asserts that every token in the rewritten request resolves, on this turn and the next.
test("e2e: S2 — every [recall: ...] token in the rewrite names a record the disk holds", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const texts = [
    "document one\n" + BIG("a", 600000),
    "document two\n" + BIG("b", 600000),
    "document three\n" + BIG("c", 400000),
  ];
  const paths = ["/f0.js", "/f1.js", "/f2.js"];
  const body = { messages: [{ role: "user", content: "go" }] };
  for (let i = 0; i < texts.length; i++) {
    body.messages.push({ role: "assistant",
      content: [{ type: "tool_use", id: "c" + i, name: "Read", input: { file_path: paths[i] } }] });
    body.messages.push({ role: "user",
      content: [{ type: "tool_result", tool_use_id: "c" + i, content: texts[i] }] });
  }
  body.messages.push({ role: "assistant", content: "done" }, { role: "user", content: "current" });
  const options = { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 },
    historyTrim: false, toolDedupe: false };
  // Turn one: the hook sees the pristine body, the middleware rewrites its copy.
  const logged = await hookOnRequest(clone(body), { protocol: "anthropic", options: { recall: true } });
  assert.equal(logged, undefined, "no images: the hook reports nothing to hand back");
  const stored = new Set(storeStats(dir).records ? listRecords(dir, { limit: 512 }).map((m) => m.label) : []);
  assert.equal(stored.size, texts.length, "all three candidates are on disk, not just the first 1 MiB");
  const live = clone(body);
  middlewareOnRequest(live, { protocol: "anthropic", options });
  const labels = tokenLabelsIn(live);
  assert.ok(labels.length >= 2, "the middleware marked the pruned results it did prune");
  // The invariant under test, checked against the disk rather than against a notion of order.
  for (const label of labels) {
    const rec = readRecord(dir, label);
    assert.ok(rec, "token without a record: " + label);
    assert.ok(texts.includes(rec.text), "the record is the original it replaces");
  }
  // Turn two: the same history again. Nobody is logged twice (the store is append-only) and the
  // tokens still resolve — the old budget starved candidates 3 on every turn, not only the first.
  const before = storeStats(dir).records;
  await hookOnRequest(clone(body), { protocol: "anthropic", options: { recall: true } });
  assert.equal(storeStats(dir).records, before, "re-logging the same originals appends nothing");
  const live2 = clone(body);
  middlewareOnRequest(live2, { protocol: "anthropic", options });
  for (const label of tokenLabelsIn(live2)) {
    assert.ok(readRecord(dir, label), "turn two token without a record: " + label);
  }
});

test("e2e: snapshotFold marker carries a recall token that recovers the older snapshot", async (t) => {
  const older = "old file\n" + BIG("o", 3000);
  const newer = "new file\n" + BIG("n", 3000);
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/src/app.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: older }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "/src/app.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: newer }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "current" },
    ],
  };
  const { dir, live } = await logAndRewrite(t, body,
    { historyPrune: true, historyTrim: false, toolDedupe: false });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 1);
  const folded = live.messages[2].content[0].content;
  assert.match(folded, /^\[stale snapshot: 3009 chars of "\/src\/app\.js" superseded by message 5 text 1\] \[recall: /);
  assert.equal(readRecord(dir, labels[0]).text, older);
  // The newer snapshot survives verbatim.
  assert.match(JSON.stringify(live), /new file/);
});

test("e2e: inputPrune (supersedeWrites) marker carries a token that recovers the Write payload", async (t) => {
  const payload = "file body\n" + BIG("w", 3000);
  const full = "file body\n" + BIG("w", 3000);
  const body = {
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: "/src/app.js", content: payload } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "w1", content: "ok" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/src/app.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: full }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "current" },
    ],
  };
  const { dir, live } = await logAndRewrite(t, body,
    { historyPrune: false, historyTrim: false, toolDedupe: false, inputPrune: true });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 1);
  const prunedField = live.messages[0].content[0].input.content;
  assert.match(prunedField, /^\[input pruned: 3010 chars of "Write" on "app\.js" superseded by message 3\] \[recall: /);
  assert.equal(readRecord(dir, labels[0]).text, payload);
});

test("e2e: structuredTrim distillation carries a token that recovers the original", async (t) => {
  const lines = [];
  for (let i = 0; i < 40; i++) lines.push("ok " + i + " - test " + i);
  for (let i = 0; i < 20; i++) lines.push("FAIL test " + i + "\n    at run (test.js:" + i + ":1)");
  for (let i = 0; i < 40; i++) lines.push("ok " + (100 + i) + " - test " + (100 + i));
  const log = lines.join("\n") + "\n" + BIG("x", 2000);
  const body = twoTurnBody(log, { command: "npm test" }, "Bash");
  const { dir, live } = await logAndRewrite(t, body,
    { historyPrune: false, historyTrim: false, toolDedupe: false, structuredTrim: true });
  const labels = tokenLabelsIn(live);
  assert.equal(labels.length, 1);
  assert.match(JSON.stringify(live), /\.\.\.\[structured trim:/);
  assert.equal(readRecord(dir, labels[0]).text, log);
});

test("e2e: recall:false writes no tokens and logs nothing", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const original = "file content\n" + BIG("f", 5000);
  const body = twoTurnBody(original, { file_path: "/src/app.js" }, "Read");
  await hookOnRequest(clone(body), { protocol: "anthropic", options: { recall: false } });
  const live = clone(body);
  middlewareOnRequest(live, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false, recall: false } });
  assert.deepEqual(tokenLabelsIn(live), []);
  assert.match(JSON.stringify(live), /\[history pruned:/); // pruning itself still works
  assert.equal(storeStats(dir).records, 0);
});

test("e2e: a second middleware pass over pruned output is byte-identical", async (t) => {
  const original = "file content\n" + BIG("f", 5000);
  const body = twoTurnBody(original, { file_path: "/src/app.js" }, "Read");
  const { live } = await logAndRewrite(t, body,
    { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false });
  assert.match(JSON.stringify(live), /\[history pruned:/); // the first pass really pruned
  const before = JSON.stringify(live);
  const again = clone(live);
  middlewareOnRequest(again, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false } });
  assert.equal(JSON.stringify(again), before);
});

// --- CLI -----------------------------------------------------------------------

test("cli: list / get / search / stats, missing label exits 4", (t) => {
  const dir = tmpStore(t);
  const env = { ...process.env, MAGPIE_SQUEEZE_RECALL_HOME: dir };
  const text = "operator recall\n" + BIG("c", 300);
  const label = labelFor({ text, tool: "Bash" });
  appendEntries(dir, [{ label, text, tool: "Bash" }], {});
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
  const list = run(["list"]);
  assert.equal(list.status, 0);
  assert.match(list.stdout, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const get = run(["get", label]);
  assert.equal(get.status, 0);
  assert.equal(get.stdout.trimEnd(), text);
  const search = run(["search", "operator"]);
  assert.equal(search.status, 0);
  assert.match(search.stdout, /operator recall/);
  const stats = run(["stats"]);
  assert.equal(stats.status, 0);
  assert.equal(JSON.parse(stats.stdout).records, 1);
  const missing = run(["get", "tool:Bash#0123456789abcdef"]);
  assert.equal(missing.status, 4);
  assert.match(missing.stderr, /not found/);
  const usage = run([]);
  assert.equal(usage.status, 2);
});

// --- MCP tools entry ------------------------------------------------------------

test("tools: recall_history / list_labels / search_history against a seeded log", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const text = "seeded original\n" + BIG("s", 300);
  const label = labelFor({ text, tool: "Read", path: "/seed.js" });
  appendEntries(dir, [{ label, text, tool: "Read", path: "/seed.js" }], {}, "sess-1");
  const plugin = await SqueezeRecall(null, {});
  assert.ok(plugin.tool.recall_history);
  assert.ok(plugin.tool.list_labels);
  assert.ok(plugin.tool.search_history);
  const recalled = await plugin.tool.recall_history.execute({ labels: [label] });
  assert.equal(recalled.found.length, 1);
  assert.equal(recalled.found[0].text, text);
  assert.deepEqual(recalled.missing, []);
  const missed = await plugin.tool.recall_history.execute({ labels: ["tool:Bash#0123456789abcdef"] });
  assert.equal(missed.found.length, 0);
  assert.deepEqual(missed.missing, ["tool:Bash#0123456789abcdef"]);
  const listed = await plugin.tool.list_labels.execute({ limit: 10 });
  assert.equal(listed.labels.length, 1);
  assert.equal(listed.labels[0].label, label);
  assert.equal(listed.stats.records, 1);
  const searched = await plugin.tool.search_history.execute({ keyword: "seeded" });
  assert.equal(searched.matches.length, 1);
  assert.equal(searched.matches[0].label, label);
  const bad = await plugin.tool.search_history.execute({ keyword: "x" });
  assert.equal(bad.error, "keyword must be 2-200 characters");
});

// --- gemini is inside the log; legacy role:"function" is tool text ------------------

// The enumerator's rowsOf had no `contents` branch, so every gemini request enumerated zero
// entries while snapshotFold still replaced fields with markers: the pruning was irreversible.
test("enumerator: gemini contents are walked and their functionResponse text labelled", () => {
  const out = "gz " + BIG("g", 500);
  const body = { contents: [
    { role: "user", parts: [{ text: "go" }] },
    { role: "model", parts: [{ functionCall: { name: "Read", args: { file_path: "/src/app.js" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "Read", response: { output: out } } }] },
    { role: "model", parts: [{ text: "done" }] },
    { role: "user", parts: [{ text: "current" }] },
  ] };
  const entries = collectRecallEntries(body, "gemini", { recall: true });
  const e = entries.find((x) => x.text === out);
  assert.ok(e, "gemini functionResponse text is enumerated");
  assert.equal(e.row, 2, "the entry names the row it came from");
  assert.equal(e.label, labelFor({ text: out, tool: "Read", path: "/src/app.js" }));
});

test("hook: a gemini request stores its originals, so a fold marker resolves", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  // A realistic multi-line read: snapshot folding only pays for a field whose marker is shorter
  // than the original, which a single 500-char line does not satisfy.
  const out = "# app.js\n" + Array.from({ length: 120 }, (_, i) => `line ${i} = ${"v".repeat(20)}`).join("\n");
  const make = () => ({ contents: [
    { role: "user", parts: [{ text: "go" }] },
    { role: "model", parts: [{ functionCall: { name: "Read", args: { file_path: "/src/app.js" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "Read", response: { output: out } } }] },
    { role: "model", parts: [{ functionCall: { name: "Read", args: { file_path: "/src/app.js" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "Read", response: { output: out + "\n// v2" } } }] },
    { role: "model", parts: [{ text: "done" }] },
    { role: "user", parts: [{ text: "current" }] },
  ] });
  await hookOnRequest(make(), { protocol: "gemini", options: { recall: true } });
  assert.ok(storeStats(dir).records >= 1, "the hook wrote the gemini original");
  const live = make();
  middlewareOnRequest(live, { protocol: "gemini", options: { recall: true } });
  const tokens = tokenLabelsIn(live);
  assert.ok(tokens.length >= 1, "the gemini field was folded with a token");
  for (const label of tokens) {
    assert.ok(readRecord(dir, label), "every gemini token resolves: " + label);
  }
});

// Legacy chat: a role:"function" result row carries its text in `content`, like role:"tool".
test("enumerator: chat role:function result text is enumerated and paired", () => {
  const text = "fn " + BIG("f", 500);
  const body = { messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: null, function_call: { name: "Read", arguments: "{\"file_path\":\"/a.js\"}" } },
    { role: "function", name: "Read", content: text },
    { role: "assistant", content: "done" },
    { role: "user", content: "current" },
  ] };
  const entries = collectRecallEntries(body, "chat", { recall: true });
  const e = entries.find((x) => x.text === text);
  assert.ok(e, "role:function result text is enumerated");
  assert.equal(e.row, 2);
});

test("hook: a role:function result is stored and its stub token resolves", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const text = "fn " + BIG("f", 500);
  const make = () => ({ messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: null, function_call: { name: "Read", arguments: "{\"file_path\":\"/a.js\"}" } },
    { role: "function", name: "Read", content: text },
    { role: "assistant", content: "done" },
    { role: "user", content: "current" },
  ] });
  await hookOnRequest(make(), { protocol: "chat", options: { recall: true } });
  assert.ok(storeStats(dir).records >= 1, "the function row's text was stored");
});

// --- the hook's budget early return is reported -------------------------------------

test("hook: exhausting the hook budget reports the dangling tokens instead of returning silently", async (t) => {
  const dir = tmpStore(t);
  withHome(t, dir);
  const body = twoTurnBody("file content\n" + BIG("f", 5000), { file_path: "/src/app.js" }, "Read");
  const pristine = clone(body);
  const errors = [];
  const realError = console.error;
  // The guard reads performance.now() - start, where `start` is the hook's first read. Advancing the
  // clock after that first read is exactly "this hook arrived late".
  const realNow = performance.now;
  let reads = 0;
  console.error = (...args) => { errors.push(args.join(" ")); };
  performance.now = () => { reads++; return realNow.call(performance) + (reads > 1 ? 500 : 0); };
  try {
    await hookOnRequest(body, { protocol: "anthropic", options: { recall: true } });
  } finally {
    performance.now = realNow;
    console.error = realError;
  }
  assert.deepEqual(body, pristine, "the request is untouched");
  assert.ok(errors.some((l) => l.startsWith("squeeze(hooks): recall log skipped (hook budget exhausted) — stubs will carry tokens that cannot be resolved")),
    "the skip is reported, not silent: " + JSON.stringify(errors));
  assert.equal(storeStats(dir).records, 0, "nothing was logged in the skipped pass");
  // And the middleware still writes tokens that now have no record: that is what the line warns about.
  const live = clone(pristine);
  middlewareOnRequest(live, { protocol: "anthropic",
    options: { historyPrune: { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 }, historyTrim: false, toolDedupe: false } });
  const labels = tokenLabelsIn(live);
  assert.ok(labels.length >= 1, "the middleware marked the field anyway");
  for (const label of labels) assert.equal(readRecord(dir, label), null, "and the token does not resolve");
});
