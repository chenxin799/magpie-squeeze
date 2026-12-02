// Child-process fixture for the image no-benefit decision cache tests.
//
// A fresh process simulates a Bun/host restart: it imports squeeze.hooks.js from a clean module graph,
// with the same XDG_CACHE_HOME, and reports how many sharp toBuffer() calls (real encodes) the hook
// made for one request. Usage:
//   node image-nobenefit-child.mjs <hook-url> <image> <options-json> [<abort-ms>|-] [<mime>]
// Image bytes are read from the file; nothing here runs as a test on its own.
import fs from "node:fs";
import sharp from "sharp";

const [hookUrl, pngPath, optionsJson, abortAfter, mimeArg] = process.argv.slice(2);
if (!hookUrl || !pngPath || !optionsJson) {
  process.stderr.write("usage: node image-nobenefit-child.mjs <hook-url> <png> <options-json> [<abort-ms>]\n");
  process.exit(2);
}

// Count encodings before the hook loads so every encode path, however it is reached, is observed.
const proto = Object.getPrototypeOf(sharp(Buffer.from([1, 2, 3])));
const original = proto.toBuffer;
let encodes = 0;
proto.toBuffer = function (...args) {
  encodes++;
  return original.apply(this, args);
};

const hook = await import(hookUrl);
const png = fs.readFileSync(pngPath);
const data = png.toString("base64");
const body = {
  messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: mimeArg || "image/png", data } }] }]
};

let controller;
if (abortAfter !== undefined && abortAfter !== "" && abortAfter !== "-") {
  controller = new AbortController();
  setTimeout(() => controller.abort(), Number(abortAfter));
}

const returned = await hook.onRequest(body, {
  protocol: "anthropic",
  options: JSON.parse(optionsJson),
  report: () => {},
  signal: controller?.signal,
});
const out = body.messages[0].content[0].source.data;

process.stdout.write(JSON.stringify({ encodes, returned: returned === undefined ? "undefined" : "body", changed: out !== data }));