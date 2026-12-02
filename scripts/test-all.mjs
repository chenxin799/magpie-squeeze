#!/usr/bin/env node
// Runs every test file one by one (so one failure cannot hide another) and
// exits non-zero if any of them fails. Cross-platform: no shell globs.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(here, "test");
const files = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.cjs") || f.endsWith(".test.mjs"))
  .sort();

let failed = 0;
for (const f of files) {
  const rel = join("test", f);
  process.stdout.write(`\n=== ${rel} ===\n`);
  const r = spawnSync(process.execPath, ["--test", rel], {
    cwd: here,
    stdio: "inherit",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (r.status !== 0) {
    failed++;
    process.stdout.write(`>>> FAILED: ${rel} (exit ${r.status})\n`);
  }
}
process.stdout.write(`\n${files.length} files, ${failed} failed\n`);
process.exit(failed ? 1 : 0);