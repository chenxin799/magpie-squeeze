#!/usr/bin/env node
// Publish guard for a push to the repo (no git tags involved).
// Publishes the npm package only when package.json's version is not already on npm,
// so ordinary pushes to main are a no-op while a version bump goes out automatically.
import { readFileSync, appendFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const { name, version } = pkg;
const url = `https://registry.npmjs.org/${name}/${version}`;

let exists = false;
try {
  const res = await fetch(url, { headers: { "user-agent": "magpie-squeeze-ci" } });
  if (res.status === 200) exists = true;
  else if (res.status === 404) exists = false;
  else {
    const body = await res.text().catch(() => "");
    const detail = body.replace(/\s+/g, " ").slice(0, 240);
    throw new Error("npm registry returned HTTP " + res.status + (detail ? ": " + detail : ""));
  }
} catch (err) {
  console.error(`Could not query npm for ${name}@${version}: ${err}`);
  process.exit(1); // do not publish blindly if we cannot check
}

const publish = !exists;
console.log(`${name}@${version} is ${exists ? "already on npm — nothing to publish" : "new — will publish"}.`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
