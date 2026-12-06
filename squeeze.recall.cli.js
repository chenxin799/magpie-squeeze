#!/usr/bin/env node
// magpie-squeeze-recall — operator recall for the append-only prune log.
//
// The hook logs every pruned original verbatim (see squeeze.recall.store.js); this CLI fetches
// them back without needing the model-facing MCP tools:
//
//   magpie-squeeze-recall list [--limit N] [--session S]
//   magpie-squeeze-recall get <label> [--offset N] [--max-chars N]
//   magpie-squeeze-recall search <keyword> [--limit N]
//   magpie-squeeze-recall stats
//   magpie-squeeze-recall prune [--days N] [--max-bytes N] [--max-records N]
//
// The log root is $MAGPIE_SQUEEZE_RECALL_HOME, else
// $XDG_CACHE_HOME/magpie-squeeze/prune-log/<user> (default ~/.cache/...).
// Exit codes: 0 ok, 2 usage error, 4 label not found.

import { storeRoot, readRecord, listRecords, searchRecords, storeStats, evictRecords } from "./squeeze.recall.store.js";

function usage(code) {
  console.error("usage: magpie-squeeze-recall <list|get|search|stats|prune> [options]");
  console.error("  list [--limit N] [--session S]");
  console.error("  get <label> [--offset N] [--max-chars N]");
  console.error("  search <keyword> [--limit N]");
  console.error("  stats");
  console.error("  prune [--days N] [--max-bytes N] [--max-records N]");
  process.exit(code);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < args.length && !args[i + 1].startsWith("--")) flags[a.slice(2)] = args[++i];
      else flags[a.slice(2)] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

function intFlag(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function main() {
  const root = storeRoot();
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd) usage(2);
  const { flags, positional } = parseFlags(rest);

  if (cmd === "list") {
    const limit = intFlag(flags, "limit", 10);
    const session = typeof flags.session === "string" ? flags.session : undefined;
    const records = listRecords(root, { limit, session });
    console.log(JSON.stringify(records.map((m) => ({
      label: m.label, tool: m.tool, path: m.path,
      chars: m.chars, bytes: m.bytes, at: m.at, session: m.session,
    })), null, 2));
    return;
  }

  if (cmd === "get") {
    const label = positional[0];
    if (!label) usage(2);
    const rec = readRecord(root, label);
    if (!rec) {
      console.error("not found: " + label);
      process.exit(4);
    }
    const offset = intFlag(flags, "offset", 0);
    const maxChars = intFlag(flags, "max-chars", 0);
    let text = rec.text;
    if (offset) text = text.slice(offset);
    if (maxChars) text = text.slice(0, maxChars);
    process.stdout.write(text);
    if (!text.endsWith("\n")) process.stdout.write("\n");
    return;
  }

  if (cmd === "search") {
    const keyword = positional[0];
    if (!keyword) usage(2);
    const limit = intFlag(flags, "limit", 5);
    console.log(JSON.stringify(searchRecords(root, keyword, { limit }), null, 2));
    return;
  }

  if (cmd === "stats") {
    console.log(JSON.stringify({ root, ...storeStats(root) }, null, 2));
    return;
  }

  if (cmd === "prune") {
    const bounds = {};
    const days = intFlag(flags, "days", 0);
    const maxBytes = intFlag(flags, "max-bytes", 0);
    const maxRecords = intFlag(flags, "max-records", 0);
    if (days) bounds.retentionDays = days;
    if (maxBytes) bounds.maxStoreBytes = maxBytes;
    if (maxRecords) bounds.maxRecords = maxRecords;
    console.log(JSON.stringify(evictRecords(root, bounds), null, 2));
    return;
  }

  usage(2);
}

main();
