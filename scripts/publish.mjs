#!/usr/bin/env node
// Guarded publisher: only runs when the pushed tag matches package.json.
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const version = pkg.version;
const ref = process.env.GITHUB_REF || "";
const isTag = ref.startsWith("refs/tags/");
const tag = isTag ? ref.slice("refs/tags/".length) : "";
const expected = `v${version}`;

if (!isTag) { console.error(`Not a tag push (ref=${ref || "<none>"}); refusing to publish.`); process.exit(1); }
if (tag !== expected) { console.error(`Tag ${tag} != package.json ${version} (expected ${expected}); refusing.`); process.exit(1); }
console.log(`OK: publishing ${pkg.name}@${version} for tag ${tag}.`);
