// index.mjs — Magpie server entry: exposes the reversible-pruning recall tools over the
// plugin's MCP server (`/mcp/magpie/tools`, see the Magpie docs, "Plugins"). The plugin's
// manifest declares only middleware + hooks, so without this entry the host leaves the plugin
// alone; adding `"main": "./index.mjs"` makes the host load this module once per provider run
// and register the tools below (named `<plugin>_<tool>`, e.g. `magpie-squeeze_recall_history`).
//
// The `tool()` helper comes from `@opencode-ai/plugin`. A folder plugin may not resolve that
// package, so it is imported dynamically with a plain-object fallback (args may be plain JSON
// Schema, per the docs) — the tools work either way.
//
// Tools:
//   recall_history — fetch verbatim original(s) by label, with an offset/maxChars budget.
//   list_labels    — list what the log currently holds (newest first).
//   search_history — literal keyword search over originals, with an excerpt per hit.
//
// All three read the append-only sidecar log on local disk (see squeeze.recall.store.js). They
// never send anything anywhere: the log stays on this machine.

import { storeRoot, readRecord, listRecords, searchRecords, storeStats } from "./squeeze.recall.store.js";
import { resolveRecallOptions } from "./squeeze.recall.js";

// Dynamic import with fallback shim: the tools must register even when @opencode-ai/plugin
// is not resolvable from a folder plugin.
let toolFn = null;
try {
  ({ tool: toolFn } = await import("@opencode-ai/plugin"));
} catch {
  toolFn = null;
}
const defineTool = (def) => (typeof toolFn === "function" ? toolFn(def) : def);

const MAX_LABELS = 5;
const MAX_CHARS = 131072;
const DEFAULT_MAX_CHARS = 32768;

function sliceText(text, offset, maxChars) {
  const start = Math.max(0, offset || 0);
  if (start >= text.length) return { text: "", truncated: false, totalChars: text.length };
  const end = Math.min(text.length, start + maxChars);
  return { text: text.slice(start, end), truncated: end < text.length, totalChars: text.length };
}

export const SqueezeRecall = async (input, options) => {
  // `options` is this entry's options in plugins.json (the manifest defaults merged with the
  // operator's settings); only the recall bounds are read here.
  const limits = resolveRecallOptions(options && options.recall);
  const root = () => storeRoot();

  return {
    tool: {
      recall_history: defineTool({
        description: "Fetch the verbatim original(s) behind magpie-squeeze prune stubs, by label "
          + "(e.g. document:src/app.js#0123abcd4567ef89, from a [recall: ...] token in the "
          + "conversation). Use when a stub names content you need back in full. Returns each "
          + "original's text (budgeted), plus any labels the log does not hold.",
        args: {
          labels: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_LABELS,
            description: "Recall labels from [recall: ...] tokens (at most 5 per call).",
          },
          offset: {
            type: "integer",
            minimum: 0,
            default: 0,
            description: "Characters to skip at the start of each original.",
          },
          maxChars: {
            type: "integer",
            minimum: 1,
            maximum: MAX_CHARS,
            default: DEFAULT_MAX_CHARS,
            description: "Total characters to return across all labels in this call.",
          },
        },
        execute: async (args) => {
          const labels = Array.isArray(args.labels) ? args.labels.slice(0, MAX_LABELS) : [];
          const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
          const maxChars = Number.isSafeInteger(args.maxChars) && args.maxChars > 0
            ? Math.min(args.maxChars, MAX_CHARS) : DEFAULT_MAX_CHARS;
          const found = [];
          const missing = [];
          let budget = maxChars;
          for (const label of labels) {
            const rec = typeof label === "string" ? readRecord(root(), label) : null;
            if (!rec) { missing.push(String(label)); continue; }
            const slice = sliceText(rec.text, offset, budget);
            found.push({
              label: rec.meta.label,
              tool: rec.meta.tool,
              path: rec.meta.path,
              chars: rec.meta.chars,
              offset,
              text: slice.text,
              truncated: slice.truncated,
              totalChars: slice.totalChars,
            });
            budget -= slice.text.length;
            if (budget <= 0) break;
          }
          return { found, missing, limits: { maxStoreBytes: limits.maxStoreBytes, retentionDays: limits.retentionDays } };
        },
      }),

      list_labels: defineTool({
        description: "List what the magpie-squeeze prune log currently holds, newest first: each "
          + "record's recall label, tool, path, size, and time. Use to see what can be recalled "
          + "before asking for a specific label.",
        args: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            default: 10,
            description: "How many records to list.",
          },
          session: {
            type: "string",
            description: "Only records logged under this session id.",
          },
        },
        execute: async (args) => {
          const limit = Number.isSafeInteger(args.limit) ? Math.min(Math.max(1, args.limit), 50) : 10;
          const session = typeof args.session === "string" && args.session ? args.session : undefined;
          const records = listRecords(root(), { limit, session });
          return {
            labels: records.map((m) => ({
              label: m.label, tool: m.tool, path: m.path,
              chars: m.chars, bytes: m.bytes, at: m.at, session: m.session,
            })),
            stats: storeStats(root()),
          };
        },
      }),

      search_history: defineTool({
        description: "Search the magpie-squeeze prune log for a literal keyword (case-insensitive) "
          + "and return an excerpt around the first hit in each matching original, with its recall "
          + "label so it can be fetched in full with recall_history.",
        args: {
          keyword: {
            type: "string",
            minLength: 2,
            maxLength: 200,
            description: "Literal text to find in a pruned original.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            default: 5,
            description: "How many matches to return.",
          },
        },
        execute: async (args) => {
          const keyword = typeof args.keyword === "string" ? args.keyword : "";
          if (keyword.length < 2 || keyword.length > 200) {
            return { error: "keyword must be 2-200 characters" };
          }
          const limit = Number.isSafeInteger(args.limit) ? Math.min(Math.max(1, args.limit), 20) : 5;
          return { matches: searchRecords(root(), keyword, { limit }) };
        },
      }),
    },
  };
};

export default SqueezeRecall;
