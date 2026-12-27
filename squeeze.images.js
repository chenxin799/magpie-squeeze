// Synchronous ESM shared by moejs and the hook. Input is a protocol JSON tree.
// Shared write gate for every mutating stage: no callback means the API is invoked directly
// (backward-compatible, write allowed). A callback has explicit success/failure semantics —
// returning false or throwing vetoes the write (fail-closed) so no stage can mutate a body
// before its transaction snapshot succeeded.
export function allowWrite(beforeWrite) {
  if (beforeWrite === undefined || beforeWrite === null) return true;
  if (typeof beforeWrite !== "function") return false;
  try { return beforeWrite() !== false; } catch { return false; }
}
const DEFAULT_SCAN = 8 * 1024 * 1024;
const MAX_CHARS = 32 * 1024 * 1024;
const MAX_NODES = 4096;
const MAX_TOOL_DEPTH = 16;
// Every marker the plugin writes into model-visible text is neutral English. Legacy Chinese markers
// written by 0.3.0 are still recognised so previously-rewritten requests keep their protection and
// their locator pinning; they are never generated again.
const OMITTED = "[duplicate image omitted]";
const HISTORY_OMITTED = "[historical image omitted]";
const LEGACY_OMITTED = "[重复图片，已省略]";
const LEGACY_HISTORY_OMITTED = "[历史图片，已省略]";
// Opt-in Responses history rendering understood by the agy bridge as an image slot. It is only
// emitted for a whole block, one image block for one text block; nothing here claims that the
// block count alone keeps an upstream cache stable, so every protection below still applies.
const IMAGE_SLIM_OPTION = "image-slim";
const IMAGE_SLIM_OMITTED = /^\[\d+(?:\.\d+)? MB image left out here: [^\]\r\n]*\]$/;
// New locators reference `message N content block P`; legacy ones are parsed with the same groups so
// an old marker still pins the original it names. (message, history path) then (this-row path).
const IMAGE_REF = /^(?:\[duplicate image omitted\]\[original: (?:message ([1-9]\d*) content block ([1-9]\d*(?:\/[1-9]\d*)*)|this message content block ([1-9]\d*(?:\/[1-9]\d*)*)), same image\]|\[重复图片，已省略\]\[原件见 (?:消息 ([1-9]\d*) 内容块 ([1-9]\d*(?:\/[1-9]\d*)*)|本条消息内容块 ([1-9]\d*(?:\/[1-9]\d*)*)) 的图片，同一张图\])$/;
const IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const DATA_URL = /^data:(image\/[a-z0-9][a-z0-9.+-]{0,63});base64,/i;
const DETAILS = ["auto", "low", "high", "original"];

// Stable, greppable placeholder prefix. Middleware uses isImagePlaceholder() instead of string equality,
// so it keeps recognizing placeholders (e.g. for cache-boundary injection) however the locator reads.
export function imagePlaceholder(ref) {
  return OMITTED + "[original: " + ref + ", same image]";
}
export function isImagePlaceholder(text) {
  return (typeof text === "string" && (text.startsWith(OMITTED) || text.startsWith(LEGACY_OMITTED)))
    || isHistoryImagePlaceholder(text) || isImageSlimPlaceholder(text);
}
export function isHistoryImagePlaceholder(text) {
  return typeof text === "string"
    && (text.startsWith(HISTORY_OMITTED) || text.startsWith(LEGACY_HISTORY_OMITTED));
}
// Whole-block equality only: the bridge slot must be the entire text block, never a fragment of
// user content that happens to look similar.
export function isImageSlimPlaceholder(text) {
  return typeof text === "string" && IMAGE_SLIM_OMITTED.test(text);
}
// custom_tool_call_output is the freeform sibling of function_call_output. Recognise it only
// under the same strict key set and treat it as a tool continuation so a current turn's parallel
// outputs are protected exactly like function_call_output. Exported so the middleware entry gate
// and the hooks share one definition instead of drifting apart; this checks the type only, the
// strict key set lives in partsOf()/historyParts().
export function isToolOutputItem(item, proto) {
  return proto === "responses" && record(item)
    && (item.type === "function_call_output" || item.type === "custom_tool_call_output");
}

// The image work of one request is one transaction. A planner that runs out of traversal budget while
// certifying the history reports that through the caller's `state`, and the middleware then commits no
// image rewrite at all for that request: either the whole image pass stands or the request goes on
// exactly as the client sent it. Otherwise a request whose history exceeded MAX_NODES would come out
// with the history untouched but the current turn's picture replaced.
function failBudget(state) {
  if (state) state.failed = true;
}

function historyImageMode(options) {
  return options && options.historyImagePlaceholder === IMAGE_SLIM_OPTION ? IMAGE_SLIM_OPTION : "text";
}
// The bridge slot is only for Responses history. Other protocols keep the existing Chinese text
// so a reader never gets wording its own host cannot interpret.
function historyPlaceholderText(options, protocol, encodedChars) {
  if (protocol !== "responses" || historyImageMode(options) !== IMAGE_SLIM_OPTION) return HISTORY_OMITTED;
  const bytes = Math.max(0, Number(encodedChars) || 0) * 0.75;
  return "[" + (bytes / 1048576).toFixed(2) + " MB image left out here: omitted]";
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Extra fields can carry a signature, a second modality or a rendering instruction.
function only(obj, keys) {
  if (!record(obj)) return false;
  for (const key in obj) if (!keys.includes(key)) return false;
  return true;
}

function cacheControlOK(value) {
  return value === undefined || (only(value, ["type", "ttl"]) && value.type === "ephemeral"
    && (value.ttl === undefined || value.ttl === "5m" || value.ttl === "1h"));
}

function itemsOf(body, proto) {
  if (proto === "anthropic" || proto === "chat") return body.messages;
  if (proto === "responses") return body.input;
  if (proto === "gemini") return body.contents;
  return null;
}

function partsOf(item, proto, writable) {
  if (!record(item)) return null;
  const role = item.role;
  if (proto === "anthropic") {
    if (only(item, ["role", "content"]) && (role === "user" || (!writable && role === "assistant"))) return item.content;
  } else if (proto === "chat") {
    if (only(item, ["role", "content", "name", "tool_call_id"])
      && (role === "user" || role === "tool" || (!writable && role === "assistant"))) return item.content;
  } else if (proto === "responses") {
    if (isToolOutputItem(item, proto) && only(item, ["type", "output", "call_id", "id", "status"])) return item.output;
    if ((item.type === "message" || item.type === undefined) && only(item, ["type", "role", "content", "id", "status"])
      && (role === "user" || (!writable && role === "assistant"))) return item.content;
  } else if (proto === "gemini") {
    if (only(item, ["role", "parts"]) && (role === "user" || (!writable && role === "model"))) return item.parts;
  }
  return null;
}

function inline(data, mime) {
  if (typeof data !== "string" || typeof mime !== "string" || mime.length > 70 || !IMAGE_MIME.test(mime)) return null;
  return { encoded: data, start: 0, mime, detail: "" };
}

function imageOf(block, proto) {
  if (proto === "anthropic") {
    if (block.type !== "image" || !only(block, ["type", "source", "cache_control"]) || !cacheControlOK(block.cache_control)) return null;
    const src = block.source;
    return only(src, ["type", "media_type", "data"]) && src.type === "base64" ? inline(src.data, src.media_type) : null;
  }
  if (proto === "gemini") {
    const camel = block.inlineData !== undefined;
    const key = camel ? "inlineData" : "inline_data";
    const mimeKey = camel ? "mimeType" : "mime_type";
    const src = block[key];
    return only(block, [key]) && only(src, [mimeKey, "data"]) ? inline(src.data, src[mimeKey]) : null;
  }

  const responses = proto === "responses";
  if (block.type !== (responses ? "input_image" : "image_url")) return null;
  if (!only(block, responses ? ["type", "image_url", "detail"] : ["type", "image_url"])) return null;
  const ref = block.image_url;
  if (typeof ref !== "string" && !only(ref, ["url", "detail"])) return null;
  const nested = typeof ref === "string" ? undefined : ref.detail;
  const outer = block.detail;
  if ((nested !== undefined && !DETAILS.includes(nested)) || (outer !== undefined && !DETAILS.includes(outer))
    || (nested !== undefined && outer !== undefined)) return null;
  const url = typeof ref === "string" ? ref : ref.url;
  const head = typeof url === "string" && DATA_URL.exec(url);
  if (!head) return null;
  return { encoded: url, start: head[0].length, mime: head[1], detail: (outer || "") + "/" + (nested || "") };
}

function base64OK(data) {
  // Standard padded and unpadded base64. Any length whose rem!=1 decodes to whole bytes; padding is
  // legal only when present (rem 0). Newlines/whitespace are rejected by the character class below.
  const n = data.length;
  if (n % 4 === 1 || (data[n - 1] === "=" && n % 4 !== 0)) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

// Request-scoped content facts for one base64 payload. The descriptor holds only what the
// planner can derive from the bytes themselves (validity, canonical key, decoded byte estimate),
// never a recipe or a decoded Buffer. A cache hit never changes any caller's budget charge; the
// walk/isInlineOrigin charges happen before and independently of describeBase64().
const DESCRIPTOR_CACHE_MAX_ENTRIES = 256;
const DESCRIPTOR_CACHE_MAX_CHARS = 8 * 1024 * 1024;
export function createImageDescriptorCache(options) {
  const opts = record(options) ? options : {};
  const maxEntries = Number.isSafeInteger(opts.maxEntries) && opts.maxEntries >= 0
    ? opts.maxEntries : DESCRIPTOR_CACHE_MAX_ENTRIES;
  const maxChars = Number.isSafeInteger(opts.maxChars) && opts.maxChars >= 0
    ? opts.maxChars
    : Number.isSafeInteger(opts.maxBytes) && opts.maxBytes >= 0
      ? opts.maxBytes : DESCRIPTOR_CACHE_MAX_CHARS;
  const map = new Map();
  let chars = 0;
  const stats = { hits: 0, misses: 0, sets: 0, evictions: 0 };
  const chargeOf = (data, desc) => data.length
    + (desc && typeof desc.canonicalKey === "string" && desc.canonicalKey !== data
      ? desc.canonicalKey.length : 0) + 32;
  return {
    get(data) {
      const entry = map.get(data);
      if (!entry) {
        stats.misses++;
        return undefined;
      }
      // Refresh recency so the bound is an LRU, not insertion order.
      map.delete(data);
      map.set(data, entry);
      stats.hits++;
      return entry.desc;
    },
    set(data, desc) {
      if (typeof data !== "string" || !desc) return false;
      if (map.has(data)) {
        chars -= map.get(data).charge;
        map.delete(data);
      }
      const charge = chargeOf(data, desc);
      if (maxEntries === 0 || charge > maxChars) return false;
      while (map.size >= maxEntries || chars + charge > maxChars) {
        if (!map.size) return false;
        const oldest = map.keys().next().value;
        chars -= map.get(oldest).charge;
        map.delete(oldest);
        stats.evictions++;
      }
      map.set(data, { desc, charge });
      chars += charge;
      stats.sets++;
      return true;
    },
    clear() {
      map.clear();
      chars = 0;
    },
    stats() {
      return { ...stats, size: map.size, chars, maxEntries, maxChars };
    }
  };
}

function decodedBase64Bytes(data, ok) {
  if (!ok) return 0;
  const n = data.length;
  const pad = n >= 2 && data.charCodeAt(n - 1) === 61
    ? (data.charCodeAt(n - 2) === 61 ? 2 : 1) : 0;
  return Math.floor(n * 3 / 4) - pad;
}

export function describeBase64(data, cache) {
  if (cache && typeof cache.get === "function") {
    const hit = cache.get(data);
    if (hit !== undefined) return hit;
  }
  const ok = base64OK(data);
  const descriptor = {
    base64OK: ok,
    canonicalKey: ok ? canonicalKey(data) : null,
    bytes: decodedBase64Bytes(data, ok)
  };
  if (cache && typeof cache.set === "function") cache.set(data, descriptor);
  return descriptor;
}

// A locator must resolve to an inline image that the planner could really use as an origin.
export function isInlineOrigin(block, proto, spend, cache) {
  if (!record(block)) return false;
  const image = imageOf(block, proto);
  if (!image) return false;
  spend(2 * image.encoded.length + 1);
  const data = image.encoded.slice(image.start);
  const descriptor = describeBase64(data, cache);
  return descriptor.base64OK && descriptor.canonicalKey !== null;
}

function toolResultParts(block, depth, pruning) {
  if (depth >= MAX_TOOL_DEPTH || !Array.isArray(block.content) || !cacheControlOK(block.cache_control)
    || !only(block, ["type", "tool_use_id", "content", "is_error", "cache_control"])) return null;
  if (pruning && (typeof block.tool_use_id !== "string" || !block.tool_use_id
    || (block.is_error !== undefined && block.is_error !== false))) return null;
  return block.content;
}

function walk(parts, proto, budget, visit, depth, errorResult, parentPath, pruning, cache) {
  for (let i = 0; i < parts.length && budget.nodes > 0 && budget.chars > 0; i++) {
    budget.nodes--;
    const block = parts[i];
    if (!record(block)) continue;
    if (proto === "anthropic" && block.type === "tool_result") {
      const nested = toolResultParts(block, depth, pruning);
      if (nested) walk(nested, proto, budget, visit, depth + 1, errorResult || block.is_error === true,
        parentPath + (i + 1) + "/", pruning, cache);
      continue;
    }
    const image = imageOf(block, proto);
    if (!image) continue;
    const size = image.encoded.length - image.start;
    if (size === 0 || size > budget.chars) continue;
    budget.chars -= size; // Charge before slicing, validating or comparing the payload.
    const data = image.start ? image.encoded.slice(image.start) : image.encoded;
    const descriptor = describeBase64(data, cache);
    if (descriptor.base64OK) {
      visit(parts, i, data, image.mime, image.detail, errorResult, parentPath + (i + 1), descriptor);
    }
  }
}

function textBlock(block, proto, value) {
  const body = typeof value === "string" ? value : OMITTED;
  if (proto === "gemini") return { text: body };
  const text = { type: proto === "responses" ? "input_text" : "text", text: body };
  if (proto === "anthropic" && block.cache_control !== undefined) text.cache_control = block.cache_control;
  return text;
}

function withData(block, proto, data, mime) {
  if (proto === "anthropic") return { ...block, source: { type: "base64", data, media_type: mime } };
  if (proto === "gemini") return block.inlineData
    ? { inlineData: { data, mimeType: mime } } : { inline_data: { data, mime_type: mime } };
  const url = "data:" + mime + ";base64," + data;
  return { ...block, image_url: typeof block.image_url === "string" ? url : { ...block.image_url, url } };
}

// A canonical key identifies the same decoded bytes for valid padded and unpadded base64.
// Keep non-zero unused pad bits out of the index because providers may reject that spelling.
const B64VAL = (() => {
  const v = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) v["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
  return v;
})();
function canonicalKey(data) {
  let end = data.length;
  if (data.charCodeAt(end - 1) === 61) end--; // '='
  if (data.charCodeAt(end - 1) === 61) end--;
  const rest = end % 4;
  const unusedBits = rest === 2 ? 15 : rest === 3 ? 3 : 0;
  if (B64VAL[data.charCodeAt(end - 1)] & unusedBits) return null;
  return end === data.length ? data : data.slice(0, end);
}

function savesWireBytes(block, replacement, size) {
  // Only tiny images can be shorter than the placeholder. The allowed image fields are ASCII.
  if (size >= replacement.text.length * 3 + 96) return true;
  const wire = JSON.stringify(replacement);
  const extra = (wire.match(/[^\x00-\x7f]/g) || []).length * 2;
  return wire.length + extra < JSON.stringify(block).length;
}

function scanChars(options) {
  const scan = options && options.scanMax;
  return Number.isFinite(scan) ? Math.max(0, Math.min(Math.floor(scan), MAX_CHARS)) : DEFAULT_SCAN;
}

// Classify genuine user prompts separately from tool continuations, even when they share a role.
function turnInput(item, proto) {
  if (!record(item)) return 0;
  if ((proto === "chat" && item.role === "tool") || isToolOutputItem(item, proto)) return -1;
  if (item.role !== "user") return 0;
  const parts = partsOf(item, proto, true);
  // Unknown user-shaped rows cannot start a new turn or split a merged user run.
  if (typeof parts !== "string" && !Array.isArray(parts)) return -1;
  if (Array.isArray(parts)) {
    if (!parts.length) return -1;
    if (proto === "anthropic" && parts.some(p => p && p.type === "tool_result")) return -1;
    if (proto === "gemini" && parts.some(p => p && (p.functionResponse || p.function_response))) return -1;
  }
  return 1;
}

function keepTurns(options, protocol) {
  const keep = options && options.historyImageKeepTurns;
  if (!Number.isInteger(keep) || keep < 1 || keep > 32) return 0;
  const protocols = options.historyImageProtocols;
  if (protocols !== undefined && !(Array.isArray(protocols) && protocols.includes(protocol))) return 0;
  return keep;
}

function historyEnd(items, proto, keep, chars, state) {
  if (!keep || !chars) return 0;
  // A bounded traversal that runs out is a budget failure, not a protection verdict: the caller must
  // then leave the whole request's images as sent rather than rewrite only the parts it still reached.
  if (items.length > MAX_NODES) {
    failBudget(state);
    return 0;
  }
  let nodes = MAX_NODES - items.length;
  const turns = [];
  let previous = 0;
  let toolStart = 0;
  let userRunHasPrompt = false;
  const mergeUsers = proto === "anthropic" || proto === "gemini";
  for (let i = 0; i < items.length; i++) {
    const parts = rowContent(items[i], proto);
    if (Array.isArray(parts) && (nodes -= parts.length) < 0) {
      failBudget(state);
      return 0;
    }
    const input = turnInput(items[i], proto);
    if (input === 0) userRunHasPrompt = false;
    if (input === -1 && previous !== -1) toolStart = i;
    if (input === 1 && (!mergeUsers || !userRunHasPrompt)) {
      // Include any contiguous tool outputs immediately before the prompt.
      turns.push(previous === -1 ? toolStart : i);
      userRunHasPrompt = true;
    }
    previous = input;
  }
  return turns.length > keep ? turns[turns.length - keep] : 0;
}

function rowContent(item, proto) {
  if (!record(item)) return null;
  if (proto === "gemini") return item.parts;
  if (proto === "responses" && isToolOutputItem(item, proto)) return item.output;
  return item.content;
}

// Use the same row eligibility in the Bun planner and the middleware's pruning pass.
function historyParts(item, proto) {
  const parts = partsOf(item, proto, true);
  if (!Array.isArray(parts)) return null;
  if (proto === "responses" && item.status !== undefined && item.status !== "completed") return null;
  if (isToolOutputItem(item, proto) && (typeof item.call_id !== "string" || !item.call_id)) return null;
  if (proto === "chat" && item.role === "tool"
    && (typeof item.tool_call_id !== "string" || !item.tool_call_id)) return null;
  if (proto === "gemini" && parts.some(p => {
    const result = p && (p.functionResponse || p.function_response);
    return result && result.response && result.response.error != null;
  })) return null;
  return parts;
}

// A bare legacy omission marker (no locator) or an unrecognised locator pins nothing and blocks the
// whole request, exactly as before. Recognised new and legacy locators form the same (row, path) key.
function markImageReference(text, row, pinned) {
  if (!pinned || typeof text !== "string"
    || (!text.startsWith(OMITTED) && !text.startsWith(LEGACY_OMITTED))) return true;
  const ref = text.length <= 256 && IMAGE_REF.exec(text);
  if (!ref || ref[0] !== text) return false;
  // Groups 1–3 are the English form's (message, history path, this-row path); 4–6 the legacy form's.
  pinned.add((ref[1] || ref[4] || row) + ":" + (ref[2] || ref[3] || ref[5] || ref[6]));
  return true;
}

function inspectHistory(blocks, proto, row, pinned, budget, depth, pruning, state) {
  if (!Array.isArray(blocks)) return markImageReference(blocks, row, pinned);
  // Depth is a format limit (fail closed, the row stays as sent). Running out of nodes is a budget
  // limit: it says nothing about the row, so it must abort the whole image pass instead.
  if (depth > MAX_TOOL_DEPTH) return false;
  if (blocks.length > budget.nodes) {
    failBudget(state);
    return false;
  }
  budget.nodes -= blocks.length;
  for (const block of blocks) {
    if (pruning && proto === "anthropic" && block) {
      // Preserved thinking can bind its signature to the entire preceding prompt.
      if (block.cache_control != null || block.type === "thinking" || block.type === "redacted_thinking") return false;
    }
    if (!record(block)) {
      if (!markImageReference(block, row, pinned)) return false;
      continue;
    }
    if (!markImageReference(block.text, row, pinned)) return false;
    if (proto === "anthropic" && block.type === "tool_result"
      && !inspectHistory(block.content, proto, row, pinned, budget, depth + 1, pruning, state)) return false;
  }
  return true;
}

// Build the history-image policy. With a historyPrune guard, the pruning preflight already decided
// which rows/objects are protected (a message-row breakpoint protects its prefix; signed blocks pin
// themselves), so the coarse "any breakpoint anywhere" bailout is skipped for `system`/`tools` and for
// message rows; those are instead honored row-by-row by the callers below.
function historyPolicy(body, items, proto, keep, chars, guard, state) {
  const end = historyEnd(items, proto, keep, chars, state);
  if (!end) return null;
  const pinned = new Set();
  const inspection = { nodes: MAX_NODES - items.length };
  if (!guard) {
    if (proto === "anthropic") {
      if (body.cache_control != null) return null;
      for (const blocks of [body.system, body.tools]) {
        if (Array.isArray(blocks) && !inspectHistory(blocks, proto, 0, null, inspection, 0, true, state)) return null;
      }
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (proto === "anthropic" && item && item.cache_control != null) return null;
      if (!inspectHistory(rowContent(item, proto), proto, i + 1, pinned, inspection, 0, true, state)) return null;
    }
    return { end, pinned };
  }
  if (body.cache_control != null) return null;
  // Only rows strictly before `end` are ever rewritten by the loop below, so only those need a marker
  // scan. Locators and cache breakpoints in the retained tail are already handled by the preflight
  // (`guard.imagePins`, `guard.pinnedRows`, `protectedThroughRow`). One consequence matters: a rolling
  // `cache_control` on the final row — the very breakpoint the tail watermark bypass ignores — must not
  // abort the whole history-image policy, or enabling the bypass would still leave every old image in
  // place. Signed blocks pin their own objects in the preflight, so the guarded scan does not bail.
  for (let i = 0; i < end; i++) {
    // A row inside the cached prefix is left byte-identical, so its own content never needs pinning.
    if (i <= guard.protectedThroughRow) continue;
    if (guard.pinnedRows.has(i) || guard.textSourceRows.has(i)) continue;
    if (!inspectHistory(rowContent(items[i], proto), proto, i + 1, pinned, inspection, 0, false, state)) return null;
  }
  return { end, pinned };
}

// Replace old inline images in place. A request carrying a cache breakpoint or an unknown repeat
// locator is left intact. Recognized locators pin just their original, including across host stages.
export function replaceHistoryImages(body, protocol, options, guard, state, beforeWrite, cache) {
  if (!record(body)) return 0;
  const keep = keepTurns(options, protocol);
  if (!keep) return 0;
  const items = itemsOf(body, protocol);
  if (!Array.isArray(items)) return 0;
  const chars = scanChars(options);
  const policy = historyPolicy(body, items, protocol, keep, chars, guard, state);
  if (!policy) return 0;
  const { end, pinned } = policy;
  const budget = { nodes: MAX_NODES, chars };
  let count = 0;
  // Scan oldest-first. A stateless client re-sends its whole transcript each turn, and `scanMax` is a
  // single per-request char budget shared with the walk below. Walking newest-first spent that budget
  // on the freshest history rows, so as turns appended the rows an earlier request had already
  // replaced fell outside the scan and reverted to their originals — the marker count plateaued while
  // the request body grew back. Oldest-first always charges the same oldest rows first, so a row that
  // was replaced stays replaced (the marker prefix only grows), and the one-shot per-request cap is
  // still enforced and never loosened.
  for (let i = 0; i < end && budget.nodes > 0 && budget.chars > 0; i++) {
    budget.nodes--;
    // A row inside the cached prefix must stay byte-identical.
    if (guard && i <= guard.protectedThroughRow) continue;
    const parts = historyParts(items[i], protocol);
    if (!parts) continue;
    // Replacing an image with a text block shifts the `text K` ordinals of the same message. If a
    // live text reference points at this row, skip its images so the reference still names the same
    // text (R2). A locator that resolved to a real image (possibly found in tool args) pins that
    // exact block so the planner does not omit the original it names (R3).
    if (guard && guard.textSourceRows.has(i)) continue;
    walk(parts, protocol, budget, (blocks, j, data, _mime, _detail, _error, path, descriptor) => {
      if (pinned.has((i + 1) + ":" + path) || descriptor.canonicalKey === null) return;
      if (guard && guard.imagePins.has(blocks[j])) return;
      const original = blocks[j];
      // One image block becomes one text block. walk() hands us the whole block, so the bridge
      // slot is never spliced into a larger text block or left as a bare URL.
      const value = historyPlaceholderText(options, protocol, data.length);
      const replacement = textBlock(original, protocol, value);
      if (!savesWireBytes(original, replacement, data.length)) return;
      if (!allowWrite(beforeWrite)) return;
      blocks[j] = replacement;
      count++;
    }, 0, false, "", true, cache);
  }
  return count;
}

function writableSlot(parts, i, proto, data, mime, detail, errorResult, descriptor, cache) {
  let block = parts[i];
  let canonical = descriptor ? descriptor.canonicalKey : canonicalKey(data);
  return {
    duplicate: false,
    kind: "compressed",
    origin: null,
    historyOrigin: null,
    ref: null,
    errorResult,
    data: () => data,
    mime: () => mime,
    detail: () => detail,
    key: () => (block && parts[i] === block ? canonical : null),
    omit(beforeWrite) {
      if (errorResult || !block || parts[i] !== block || !this.duplicate || !this.ref) return false;
      if (this.origin && this.origin.key() === null) return false;
      if (this.historyOrigin && !this.historyOrigin()) return false;
      const value = imagePlaceholder(this.ref);
      const replacement = textBlock(block, proto, value);
      if (!savesWireBytes(block, replacement, data.length)) return false;
      if (!allowWrite(beforeWrite)) return false;
      parts[i] = replacement;
      block = data = mime = undefined;
      return true;
    },
    put(nextData, nextMime, beforeWrite) {
      if (errorResult || !block || parts[i] !== block) return false;
      if (!allowWrite(beforeWrite)) return false;
      const nextDescriptor = describeBase64(nextData, cache);
      canonical = nextDescriptor.base64OK ? nextDescriptor.canonicalKey : canonicalKey(nextData);
      block = withData(block, proto, nextData, nextMime);
      parts[i] = block;
      data = nextData;
      mime = nextMime;
      return true;
    }
  };
}

export function planImages(body, protocol, options, state, cache) {
  const slots = [];
  if (!record(body)) return slots;
  const items = itemsOf(body, protocol);
  if (!Array.isArray(items) || !items.length) return slots;
  const last = items.length - 1;
  const zone = partsOf(items[last], protocol, true);
  if (!Array.isArray(zone)) return slots;

  // Match only identical bytes with the same rendering detail and MIME. A path names the content
  // block itself, so replacing any preceding picture with text leaves the reference valid.
  const dedupeEnabled = !options || options.imageDedupe !== false;
  const keep = dedupeEnabled ? keepTurns(options, protocol) : 0;
  const chars = scanChars(options);
  const policy = keep ? historyPolicy(body, items, protocol, keep, chars, null, state) : null;
  const pinned = policy ? policy.pinned : keep ? new Set() : null;
  // A second planner pass must leave the original of a Bun same-message locator in place,
  // even when re-encoding made that original equal to another historical image.
  const locatorsKnown = !keep || policy || inspectHistory(zone, protocol, last + 1, pinned, { nodes: MAX_NODES }, 0, false, state);
  // A history pass that ran out of budget has not established which current images are duplicates:
  // the caller must then drop every planned omission as well as the history rewrite it skipped.
  const dedupe = dedupeEnabled && locatorsKnown && !(state && state.failed);
  const groups = new Map();
  const copies = [];
  let unmatched = 0;
  walk(zone, protocol, { nodes: MAX_NODES, chars: MAX_CHARS }, (parts, i, data, mime, detail, errorResult, path, descriptor) => {
    const slot = writableSlot(parts, i, protocol, data, mime, detail, errorResult, descriptor, cache);
    slots.push(slot);
    if (!dedupe || errorResult) return;
    const canon = slot.key();
    if (canon === null) return;
    const groupKey = mime.toLowerCase() + "|" + detail;
    let group = groups.get(groupKey);
    if (!group) groups.set(groupKey, (group = new Map()));
    let match = group.get(canon);
    const fixed = pinned !== null && pinned.has((last + 1) + ":" + path);
    if (!match) {
      match = { head: slot, path, historyRef: null, fixed };
      group.set(canon, match);
      if (!fixed) unmatched++;
    } else if (fixed && !match.fixed) {
      match.head = slot;
      match.path = path;
      match.fixed = true;
      unmatched--;
    }
    if (!fixed) copies.push([slot, match]);
  }, 0, false, "", undefined, cache);

  // Search newest history first. Error results cannot supply a retained original, and neither
  // history nor unsupported blocks are writable. Stop scanning once all groups have an origin.
  const budget = { nodes: MAX_NODES, chars };
  for (let i = last - 1; i >= 0 && unmatched && budget.nodes > 0 && budget.chars > 0; i--) {
    budget.nodes--;
    // Bun must prefer a real current copy over any origin that middleware could prune.
    if (policy && i < policy.end && historyParts(items[i], protocol)) continue;
    const history = partsOf(items[i], protocol, false);
    if (!Array.isArray(history)) continue;
    walk(history, protocol, budget, (parts, j, data, mime, detail, errorResult, path, descriptor) => {
      if (errorResult) return;
      const group = groups.get(mime.toLowerCase() + "|" + detail);
      if (!group) return;
      const match = group.get(descriptor.canonicalKey);
      if (!match || match.fixed || match.historyRef) return;
      const original = parts[j];
      match.historyRef = "message " + (i + 1) + " content block " + path;
      match.historyOrigin = () => parts[j] === original;
      if (--unmatched === 0) budget.nodes = 0;
    }, 0, false, "", undefined, cache);
  }

  for (const [slot, match] of copies) {
    if (match.historyRef) {
      slot.ref = match.historyRef;
      slot.historyOrigin = match.historyOrigin;
    } else if (match.head !== slot) {
      slot.ref = "this message content block " + match.path;
      slot.origin = match.head;
    } else continue;
    slot.kind = "duplicate";
    slot.duplicate = true;
  }
  return slots;
}

export function omitDuplicates(slots, beforeWrite) {
  let count = 0;
  for (const slot of slots) {
    if (slot.duplicate && slot.omit(beforeWrite)) count++;
  }
  return count;
}
