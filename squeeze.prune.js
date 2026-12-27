// Request-wide preflight for historyPrune. No writes until references, budget, success and the
// watermark plan have all been checked. Only keep in-request indexes, never the omitted originals.
import { isInlineOrigin, isToolOutputItem } from "./squeeze.images.js";
import { utf8Bytes, visitText } from "./squeeze.text.js";
import { collectResults } from "./squeeze.prune.protocol.js";
import { recallTokenForField } from "./squeeze.recall.js";
import { orderPruneCandidates } from "./squeeze.stale.js";

// historyPrune.maxNodes: default 65,536 visited nodes, hard ceiling 262,144. Out-of-range policy:
// an absent, non-integer or negative value uses the default; a value above the ceiling is clamped
// to the ceiling (it is never silently lowered to the default). 0 is valid and exhausts the node
// budget on the first visit, which fails closed with PRUNE_PASS.
const DEFAULT_MAX_NODES = 65536;
const MAX_NODES = 262144;
// triggerBytes, targetBytes, batchBytes and the tail watermark keep the fixed 16 MiB ceiling.
const MAX_BYTES = 16 * 1024 * 1024;
// historyPrune.scanMax is separate from the middleware-wide scanMax: default 16 MiB and a scan-only
// ceiling of 32 MiB, so the longer history default can be raised without relaxing trigger/target/
// batch/watermark's 16 MiB limits. Out-of-range policy: absent, non-integer or negative -> default
// 16 MiB; above the 32 MiB ceiling -> clamped to the ceiling (never silently back to the old 8 MiB
// default). 0 stays valid and makes the first spend fail closed with PRUNE_PASS.
const DEFAULT_SCAN_MAX = 16 * 1024 * 1024;
const MAX_SCAN_MAX = 32 * 1024 * 1024;
export const PRUNE_PASS = "PRUNE_PASS";
// A verification/budget failure that must become a whole-request pass-through. Protection is NOT a
// failure here: the walk below records it and finishes its reference/budget checks, so the outcome
// is independent of object key order. The middleware reads `guard.protected` and only then decides
// whether a strictly narrower, independently-guarded pass is safe. Any unsafe/unknown reference or an
// exhausted budget still throws and passes the whole request through unchanged.
const stop = () => {
  const e = new Error("historyPrune: pass through");
  e.code = PRUNE_PASS;
  throw e;
};
// Whether the planner must leave a specific writable field verbatim because the preflight saw a
// lossy marker or a reserved-keyword fragment in it. Which fragments pin is governed by
// `historyPrune.pinMode` ("loose" by default, "strict" restores the 0.4.3 rule): loose pins only
// real squeeze markers and locator-shaped fragments; a bare omission note names no verifiable
// locator and does not pin. See LOCATOR_SHAPE below.
export function isPinnedField(guard, obj, key) {
  if (!guard || !guard.pinnedFields) return false;
  const set = guard.pinnedFields.get(obj);
  return !!(set && set.has(key));
}
// Whether a row lies inside the contiguous cached prefix a message-row breakpoint protects.
export function isProtectedRow(guard, row) {
  return !!guard && row <= guard.protectedThroughRow;
}
// Whether a writable value is owned by an object that carries a signed/thinking/reasoning field.
export function isProtectedObj(guard, obj) {
  return !!(guard && guard.protectedObjs && guard.protectedObjs.has(obj));
}
// Fields whose base text cost (1 + text.length) was already charged by preparePrune's reference
// walk. Each request owns its WeakMap; keys are the original objects, never copied/migrated ones.
export function isPrepaidField(guard, obj, key, text) {
  if (!guard || !guard.chargedFields || obj == null) return false;
  const fields = guard.chargedFields.get(obj);
  return !!fields && fields.get(key) === text && obj[key] === text;
}
export function forgetPrepaidField(guard, obj, key) {
  if (!guard || !guard.chargedFields || obj == null) return;
  const fields = guard.chargedFields.get(obj);
  if (fields) fields.delete(key);
}
export function clearPrepaidFields(guard) {
  if (guard) guard.chargedFields = new WeakMap();
}
// The exact field set the preflight treats as protected. Shared so the middleware can re-scan just
// the current writable row before it considers any narrower pass.
export function hasProtectedFields(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && (
    v.thought === true || v.type === "thinking" || v.type === "redacted_thinking" ||
    v.type === "reasoning" || v.encrypted_content != null || v.signature != null ||
    v.thoughtSignature != null || v.thought_signature != null || v.cache_control != null ||
    v.cachedContent != null || v.cached_content != null);
}
// Signed/thinking/reasoning metadata binds its whole block, so the block itself (not the request) is
// protected. A cache breakpoint instead protects a prefix, and cached content protects the request.
const signedFields = v => v.thought === true || v.type === "thinking" || v.type === "redacted_thinking" ||
  v.type === "reasoning" || v.encrypted_content != null || v.signature != null ||
  v.thoughtSignature != null || v.thought_signature != null;
const cacheFields = v => v.cache_control != null;
const cachedContentFields = v => v.cachedContent != null || v.cached_content != null;
const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
const integer = (n, d, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi ? n : d;
// Clamp-above resolvers for the two budget options that have an explicit default and hard ceiling.
// A value above the ceiling stays at the ceiling rather than reverting to the default (or to the
// legacy 8 MiB scan budget); only an unusable value (missing/non-integer/negative) takes the default.
function resolveBudgetOption(raw, key, def, ceiling) {
  const v = record(raw) ? raw[key] : undefined;
  if (!Number.isSafeInteger(v) || v < 0) return def;
  return Math.min(v, ceiling);
}
export function pruneEnabled(raw, proto) {
  return raw === true || (record(raw) && (raw.protocols === undefined ||
    (Array.isArray(raw.protocols) && raw.protocols.includes(proto))));
}
const rowsOf = (b, p) => p === "gemini" ? b.contents : p === "responses" ? b.input : b.messages;

// Find *each* reserved fragment, not just the first good marker in a field. The second parser is
// anchored at that position and only sees a bounded slice. Bare image placeholders cannot name an
// original. Known lossy markers with no locator just pin their carrier. Unknown forms fail closed.
const TOKEN = /\[identical to|\[leading |\[trailing |\[\.\.\. message|\[与消息|\[与前文|\[…|\[duplicate image|\[重复图片|\[original:|\[原件见|lines omitted\]|chars omitted\]|, omitted\]|chars repeated from|message [0-9]+ (?:text|content block)|已省略|见消息|同一张图\]|\[history pruned:|\[stale snapshot:|\[input pruned:|\[truncated|\[historical image omitted\]|\[历史图片，已省略\]|image left out here:|已截断|【截断|\[structured trim:/g;
const EXACT = /^\[identical to message ([1-9]\d*) text ([1-9]\d*), ([1-9]\d*) chars omitted\]/;
const EDGE = /^\[(?:leading|trailing) ([1-9]\d*) chars repeated from message ([1-9]\d*) text ([1-9]\d*), omitted\]/;
const HUNK = /^\[\.\.\. message ([1-9]\d*) text ([1-9]\d*) lines ([1-9]\d*)-([1-9]\d*) unchanged, ([1-9]\d*) lines omitted\]/;
const ZH_EXACT = /^\[与消息 ([1-9]\d*) 的文本 ([1-9]\d*) 完全重复，已省略 ([1-9]\d*) 字符\]/;
const ZH_EDGE = /^\[与前文重复的[前末] ([1-9]\d*) 字符已省略，见消息 ([1-9]\d*) 的文本 ([1-9]\d*)\]/;
const ZH_HUNK = /^\[…消息 ([1-9]\d*) 的文本 ([1-9]\d*) 第 ([1-9]\d*)–([1-9]\d*) 行未变，已省略 ([1-9]\d*) 行\]/;
const IMAGE = /^\[duplicate image omitted\]\[original: (?:message ([1-9]\d*)|this message) content block ([1-9]\d*(?:\/[1-9]\d*)*), same image\]/;
const ZH_IMAGE = /^\[重复图片，已省略\]\[原件见 (?:消息 ([1-9]\d*) 内容块 |本条消息内容块 )([1-9]\d*(?:\/[1-9]\d*)*) 的图片，同一张图\]/;
const LOSSY = /^(?:\[history pruned:|\[truncated|\[historical image omitted\]|\[历史图片，已省略\]|\[stale snapshot:|\[input pruned:|\[structured trim:|image left out here:|已截断|【截断)/;
// A fragment is *locator-shaped* when it carries the address of a source: a message/text ordinal
// (`message 4 text 2`, `content block 1`, `消息 4 的文本 2`) or a hunk line range (`lines 1-8
// unchanged`, `第 1–8 行未变`). Every squeeze-written locator carries one of these, so a fragment
// that has one might be a malformed locator naming a real source and still pins its field (fail
// closed). A bare omission note has none of them — `[... 42 lines omitted]`, `lines omitted]`,
// `chars omitted]`, `已省略`, `见消息`, `同一张图]` — it names no source, no squeeze pass parses
// it, and trimming it is no different from trimming any other prose in the field. Pinning a whole
// 54 KB field for one such note at its tail is what capped the historyTrim trial at 42.26%: the
// fixture's two largest history fields each end in `[... 42 lines omitted]`. `pinMode:"loose"`
// (default) therefore pins only locator-shaped fragments; `"strict"` keeps the 0.4.3 rule that any
// unparseable reserved-keyword fragment pins its field. LOSSY markers pin in both modes, and a
// *parsed* locator pins its source and carrier rows in both modes — those are live references, not
// pin conservatism, and this mode does not touch them.
const LOCATOR_SHAPE = /message\s+[1-9]\d*|text\s+[1-9]\d*|content block\s+[1-9]\d*|消息\s*[1-9]\d*|文本\s*[1-9]\d*|内容块\s*[1-9]\d*|lines\s+[1-9]\d*\s*-\s*[1-9]\d*\s+unchanged|第\s*[1-9]\d*\s*[–-]\s*[1-9]\d*\s*行未变/;
function resolvePinMode(raw) {
  const v = record(raw) ? raw.pinMode : undefined;
  return v === "strict" ? "strict" : "loose";
}
// Cheap pre-scan for `scan`. Every TOKEN alternative contains at least one of these characters — a
// bracket or space for the Latin markers, "已" (已省略/已截断), "见" (见消息), "同" (同一张图]) or "【"
// (【截断). So a long string containing none of them cannot match any marker, and skipping its TOKEN
// scan cannot change a reference/pin outcome (a real marker still scans and still fails closed). This
// avoids running the alternation over large base64 image data. The budget is still charged by scan.
const SCAN_GATE = /[[\] 已见同【]/;

// Uses the exact delta writer's ordinal traversal (including its error exclusions). The separate
// outer JSON walk finds marker *carriers* even in errors, tool args, system or protected metadata.
function checkReferences(body, rows, proto, spend, budget, msgByteCap, pinMode, maxNodes, cache) {
  const pinnedRows = new Set(), textSourceRows = new Set(), imagePins = new Set();
  // Fields carrying a lossy marker or a locator-shaped reserved-keyword fragment are pinned
  // verbatim; their row is NOT pinned, so sibling fields and other turns still prune. Under
  // pinMode "loose" (default) a bare incidental fragment does not pin at all (see LOCATOR_SHAPE);
  // under "strict" any unparseable fragment pins, as in 0.4.3.
  const pinnedFields = new Map();
  // Direct string fields (row >= 0) whose base text fee scanMaybeJson already charged:
  // object -> Map(key -> original text). Decoded JSON values and system/tools are not recorded.
  const chargedFields = new WeakMap();
  // Objects carrying a signed/thinking/reasoning field. Their siblings stay eligible; the planner
  // only refuses to replace a value owned by one of these (e.g. a signed text part in a tool_result).
  const protectedObjs = new Set();
  const textRows = new Map(), lineCounts = new Map(), images = new Map();
  let nodes = maxNodes, hasReference = false;
  // Narrowed protection (0.5.0). Whole-request protection is reserved for a top-level cache
  // breakpoint or cached content: anything narrower must not disable trimming of the whole request.
  // A breakpoint on a message row protects the contiguous cached prefix up to that row; a breakpoint
  // on `system`/`tools` protects nothing (those are never rewritten). Signed fields pin only their
  // carrier object. Protection is accumulated, not thrown, so the reference and budget checks below
  // still complete regardless of where a protected field sits in key order.
  let wholeProtected = false;
  let protectedThroughRow = -1;
  const cacheRows = new Set();
  // `msgBytes` is the tail watermark's quantity: the UTF-8 bytes of every string leaf under the
  // message array (the `cache_control` bookkeeping below is not part of it). Each string is measured as
  // the text itself, before JSON quoting, which is the same rule the tool-result byte totals use. The
  // `system`/`tools` sections are outside the message array and are never counted. Counting saturates
  // at `msgByteCap` (the watermark threshold), so once the total is at or above it, no further string
  // is scanned character by character.
  let msgBytes = 0;
  const finalRow = rows.length - 1;
  let referenceFinalRow = false, referenceForward = false;
  function source(row, ordinal) {
    if (!textRows.has(row)) {
      // Bound the property reads by what is left of the shared budget: visitText stops after
      // `steps.left` fields, so an eager enumeration of a hostile row cannot outrun the budget.
      const fields = [], steps = { left: maxNodes, spend };
      visitText(rows[row], proto, steps, (obj, key) => { fields.push(obj[key]); });
      if (steps.left < 0) stop();
      textRows.set(row, fields);
    }
    const value = textRows.get(row)[ordinal - 1];
    if (typeof value !== "string") stop();
    return value;
  }
  function sourceLines(row, ordinal, value) {
    const key = row + ":" + ordinal;
    if (!lineCounts.has(key)) {
      spend(1 + value.length);
      let lines = value.length && !value.endsWith("\n") ? 1 : 0;
      for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) === 10) lines++;
      lineCounts.set(key, lines);
    }
    return lineCounts.get(key);
  }
  function image(row, path, selfRow) {
    const key = (selfRow ? "self:" + selfRow : "msg:" + row) + "#" + path;
    if (images.has(key)) return;
    const item = rows[selfRow ? selfRow : row];
    let parts = proto === "gemini" ? item.parts : isToolOutputItem(item, proto) ? item.output : item.content;
    let block, inError = false;
    for (const step of path.split("/")) {
      spend(1 + step.length);
      if (!Array.isArray(parts) || !record(block = parts[Number(step) - 1])) stop();
      // A locator must name an image the planner will actually keep: error results are never used
      // as a retained original, so an image inside one cannot be a valid target (R10).
      if (block.type === "tool_result" && block.is_error === true) inError = true;
      parts = proto === "anthropic" && block.type === "tool_result" ? block.content : null;
    }
    if (inError || !isInlineOrigin(block, proto, spend, cache)) stop();
    images.set(key, true);
    if (!selfRow) imagePins.add(block);
  }
  // `carrier` is the row whose direct fields are being scanned (>= 0), or -1 for `system`/`tools`/
  // keys. An incidental or lossy reserved-keyword hit names no verifiable locator, so it pins only the
  // field it sits in (when that field belongs to a row) and never aborts the whole request.
  function scan(text, carrier, obj, key) {
    spend(1 + text.length);
    // A long string with none of the marker characters (SCAN_GATE) cannot match any TOKEN alternative,
    // so skip the alternation — this is the expensive part on large base64 image payloads. Only a
    // scan that could never match is skipped; a real marker still scans and still fails closed below.
    // The budget above is unchanged, so reference/budget pass-through semantics stay identical.
    if (text.length > 4096 && !SCAN_GATE.test(text)) return;
    TOKEN.lastIndex = 0;
    let hit;
    while ((hit = TOKEN.exec(text))) {
      const width = Math.min(256, text.length - hit.index);
      spend(8 * width + 1);
      const part = text.slice(hit.index, hit.index + width);
      // A lossy marker pins its own carrier field in both pin modes; an incidental fragment pins
      // only in strict mode or when it is locator-shaped (see the unparseable branch below). A
      // parsed locator below pins its source.
      const pinCarrier = () => {
        // A lossy marker or incidental fragment needs only its field left verbatim (no verifiable
        // locator), so pin that exact field and, when unidentifiable, fall back to the whole row.
        if (obj != null) {
          let set = pinnedFields.get(obj);
          if (!set) pinnedFields.set(obj, (set = new Set()));
          set.add(key);
        } else if (carrier >= 0) pinnedRows.add(carrier);
      };
      if (LOSSY.test(part)) { pinCarrier(); continue; }
      let m, row, ordinal;
      if ((m = IMAGE.exec(part) || ZH_IMAGE.exec(part))) {
        if (m[1]) {
          row = Number(m[1]) - 1;
          if (row < 0 || row >= rows.length || (carrier >= 0 && row > carrier)) stop();
          if (carrier >= 0 && row >= carrier) referenceForward = true;
          if (row >= finalRow) referenceFinalRow = true;
          image(row, m[2]);
        } else {
          if (carrier < 0) stop();
          if (carrier >= finalRow) referenceFinalRow = true;
          image(0, m[2], carrier);
        }
      } else {
        let kind;
        if ((m = EXACT.exec(part) || ZH_EXACT.exec(part))) kind = "exact";
        else if ((m = EDGE.exec(part) || ZH_EDGE.exec(part))) kind = "edge";
        else if ((m = HUNK.exec(part) || ZH_HUNK.exec(part))) kind = "hunk";
        else {
          // Unparseable reserved-keyword fragment. Strict mode pins the field, as in 0.4.3. Loose
          // mode (default) pins only when the fragment is locator-shaped — it carries a
          // message/text ordinal or a hunk line range, so it might be a malformed locator naming
          // a real source. A bare omission note (`[9 lines omitted]`, `lines omitted]`, `已省略`)
          // names no source, so it does not pin and the field trims/prunes like any other prose.
          // (`...[truncated]` never reaches here: it matches LOSSY above and pins in both modes.)
          if (pinMode === "strict" || LOCATOR_SHAPE.test(part)) pinCarrier();
          continue;
        }
        // A parsed locator that cannot be validated MUST still fail closed (dangling/out-of-range row,
        // forward reference, char/line mismatch, missing block, text-block-not-image, image-in-error).
        row = Number(m[kind === "edge" ? 2 : 1]) - 1;
        ordinal = Number(m[kind === "edge" ? 3 : 2]);
        if (row < 0 || row >= rows.length || (carrier >= 0 && row >= carrier)) stop();
        if (carrier >= 0 && row >= carrier) referenceForward = true;
        if (row >= finalRow) referenceFinalRow = true;
        pinnedRows.add(row); textSourceRows.add(row);
        const value = source(row, ordinal);
        if (kind === "exact" && Number(m[3]) !== value.length) stop();
        if (kind === "edge" && Number(m[1]) > value.length) stop();
        if (kind === "hunk" && (Number(m[4]) - Number(m[3]) + 1 !== Number(m[5]) ||
          Number(m[4]) > sourceLines(row, ordinal, value))) stop();
      }
      // A parsed locator pins its whole carrier row (the writer must not change the reference itself);
      // only lossy/incidental hits above use the field-level pin.
      if (carrier >= 0) pinnedRows.add(carrier);
      TOKEN.lastIndex = hit.index + m[0].length;
      hasReference = true;
    }
  }
  // Classify one object the walk reached. Whole-request protection comes only from cached content or
  // a top-level breakpoint; a message-row breakpoint extends the protected prefix to that row; signed
  // metadata pins its own object. `system`/`tools` breakpoints protect nothing, because neither is
  // ever rewritten here (injectCacheControl checks `hasCacheControl` itself).
  function classify(value, row, isBody) {
    if (!record(value)) return;
    if (cachedContentFields(value) || (isBody && cacheFields(value))) wholeProtected = true;
    if (cacheFields(value) && row >= 0) {
      cacheRows.add(row);
      if (row > protectedThroughRow) protectedThroughRow = row;
    }
    if (signedFields(value)) protectedObjs.add(value);
  }
  // Tool arguments are often JSON *strings*; a reference inside them is escaped (e.g. `\uXXXX`).
  // Decode a structurally valid JSON object string under the same budget before scanning, so a marker
  // is found whether its non-ASCII was written literally or escaped (R5). Invalid JSON stays a
  // plain string and is scanned as-is.
  // `obj`/`key` name the writable field a decoded marker's outer string lives in, so an unparseable
  // hit inside decoded JSON pins that outer field (not the whole carrier row).
  function scanMaybeJson(text, carrier, obj, key) {
    scan(text, carrier, obj, key);
    const head = text.trimStart();
    if (!head || head[0] !== "{" || text.length > 262144) return;
    spend(1 + text.length);
    let parsed;
    try { parsed = JSON.parse(text); } catch { return; }
    if (record(parsed)) walkDecoded(parsed, carrier, obj, key);
  }
  function walkDecoded(value, carrier, obj, key) {
    spend(1);
    if (--nodes < 0) stop();
    if (typeof value === "string") { scanMaybeJson(value, carrier, obj, key); return; }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      if (value.length > nodes) stop();
      for (const v of value) walkDecoded(v, carrier, obj, key);
      return;
    }
    classify(value, carrier, false);
    for (const k in value) { scan(k, carrier, obj, key); walkDecoded(value[k], carrier, obj, key); }
  }
  function walk(value, row, depth, obj, key, isBody) {
    spend(1);
    if (--nodes < 0 || depth > 48) stop();
    if (typeof value === "string") {
      if (row >= 0 && msgBytes < msgByteCap) msgBytes += utf8Bytes(value, msgByteCap - msgBytes);
      if (row >= 0 && obj != null) {
        let fields = chargedFields.get(obj);
        if (!fields) chargedFields.set(obj, (fields = new Map()));
        fields.set(key, value);
      }
      scanMaybeJson(value, row, obj, key);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      if (value.length > nodes) stop();
      for (let i = 0; i < value.length; i++) walk(value[i], value === rows ? i : row, depth + 1);
      return;
    }
    // Protection is recorded and the walk CONTINUES, so the reference and budget checks below still
    // run to completion. This makes the outcome independent of key order: whether a protected field
    // is seen before or after a reference cannot hide an unsafe reference or a budget overrun.
    classify(value, row, isBody === true);
    for (const k in value) {
      // Object keys can themselves contain model-visible text (notably structured response data).
      scan(k, row);
      // Pass the enclosing (obj, key) so a string field pins itself; nested objects start fresh.
      walk(value[k], row, depth + 1, value, k, false);
    }
  }
  walk(body, -1, 0, null, null, true);
  return { pinnedRows, textSourceRows, imagePins, pinnedFields, chargedFields, protectedObjs, hasReference,
    protected: wholeProtected, protectedThroughRow, cacheRows, msgBytes, pinMode,
    referenceFinalRow, referenceForward };
}

function resolveTailMode(raw, hostOpts) {
  const v = record(raw) && raw.tailCacheControl !== undefined ? raw.tailCacheControl
    : record(hostOpts) ? hostOpts.tailCacheControl : undefined;
  if (v === false || v === "strict" || v === "protect" || v === "off") return "strict";
  if (v === "bypass" || v === "ignore" || v === "always") return "bypass";
  return "watermark";
}

// Find the penultimate model-turn start so rolling tail breakpoints on the active tail
// (current turn + latest complete historical turn) can be distinguished from earlier pinned prefixes.
function tailModelCutoff(rows, proto, spend) {
  let lastModel = -1, prevModel = -1, lastSeq = -2, lastResponseCall = false;
  for (let i = 0; i < rows.length; i++) {
    spend(1);
    const item = rows[i];
    if (!record(item)) { lastSeq = -2; continue; }
    let isModel = false, responseCall = false;
    if (proto === "responses") {
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        isModel = true; responseCall = true;
      } else if ((!item.type || item.type === "message") && item.role === "assistant") {
        isModel = true;
      }
    } else if (proto === "gemini") {
      isModel = item.role === "model";
    } else {
      isModel = item.role === "assistant";
    }
    if (!isModel) { lastSeq = -2; lastResponseCall = false; continue; }
    if (i === lastSeq + 1 && (!responseCall || lastResponseCall)) {
      lastSeq = i; lastResponseCall = responseCall;
      continue;
    }
    lastSeq = i; lastResponseCall = responseCall;
    prevModel = lastModel;
    lastModel = i;
  }
  return prevModel >= 0 ? prevModel : lastModel;
}

export function preparePrune(body, proto, raw, hostOpts, cache) {
  if (!pruneEnabled(raw, proto)) return null;
  const rows = rowsOf(body, proto);
  if (!Array.isArray(rows)) stop();
  const scanMax = resolveBudgetOption(raw, "scanMax", DEFAULT_SCAN_MAX, MAX_SCAN_MAX);
  const maxNodes = resolveBudgetOption(raw, "maxNodes", DEFAULT_MAX_NODES, MAX_NODES);
  const budget = { left: scanMax };
  const spend = n => { if ((budget.left -= n) < 0) stop(); };
  const trigger = integer(raw.triggerBytes, 200000, 1024, MAX_BYTES);
  const target = Math.min(trigger, integer(raw.targetBytes, 100000, 0, MAX_BYTES));
  // Cache-aligned pruning prunes in fixed watermark batches so the pruned prefix stays byte-identical
  // while turns are appended. The batch defaults to the trigger-minus-target watermark (the amount a
  // single legacy pass would have removed). Without a target and without an explicit batch there is
  // no watermark to hold, so the legacy greedy pass is kept.
  const cacheAlign = record(raw) && raw.cacheAlign === false ? false : true;
  const wantBatch = record(raw) && Number.isSafeInteger(raw.batchBytes) && raw.batchBytes > 0;
  const batchBytes = cacheAlign && (wantBatch || target > 0)
    ? integer(raw.batchBytes, Math.max(1, trigger - target), 1, MAX_BYTES) : 0;
  const tailMode = resolveTailMode(raw, hostOpts);
  const rawWatermark = record(raw) && raw.tailWatermarkBytes !== undefined ? raw.tailWatermarkBytes
    : record(hostOpts) ? hostOpts.tailWatermarkBytes : undefined;
  // The rolling tail's high-watermark, in message UTF-8 bytes (`tailWatermarkBytes`). It defaults to
  // the same trigger that prunes tool-result text, and is clamped to the same 1 KiB - 16 MiB range.
  const tailTrigger = integer(rawWatermark, trigger, 1024, MAX_BYTES);
  // The message byte count saturates at the threshold, so a request already above it stops counting
  // its remaining strings. `bypass` never reads the count, so it does not pay for one at all.
  const ref = checkReferences(body, rows, proto, spend, budget, tailMode === "bypass" ? 0 : tailTrigger,
    resolvePinMode(raw), maxNodes, cache);
  const finalRow = rows.length - 1;
  let protectedThroughRow = ref.protectedThroughRow;
  let tailBypassed = false;
  if (!ref.protected && finalRow >= 0 && ref.cacheRows.has(finalRow)
    && (tailMode === "bypass" || (tailMode === "watermark" && ref.msgBytes >= tailTrigger))) {
    const cutoff = tailModelCutoff(rows, proto, spend);
    let mid = -1;
    for (const r of ref.cacheRows) {
      const rolling = cutoff >= 0 ? r > cutoff : r === finalRow;
      if (!rolling && r > mid) mid = r;
    }
    protectedThroughRow = mid;
    tailBypassed = mid < ref.protectedThroughRow;
  }
  return { ...ref, protectedThroughRow, tailBypassed, rows, spend, budget, scanMax, maxNodes,
    trigger, target, batchBytes, min: integer(raw.minFieldBytes, 4096, 256, 1024 * 1024),
    // Weak pin set for fold superseders (squeeze.snapshots.js): rows whose
    // snapshot target survives as a head cut + recall token rather than whole.
    // historyTrim may cut them (the cut is byte-identical to the slim
    // placeholder the row went out as last turn); planPrune must not marker
    // them. Populated by foldSnapshots; empty until then.
    foldSupersederRows: new Set() };
}

// Marker for one prunable field. Printable ASCII with at most two JSON escapes, and shorter than the
// original wire bytes (checked by the caller), so it never lengthens the request. A recall token
// (after the closing bracket) names the sidecar-log label the original was stored under, when the
// pre-pass logged this exact field.
function markerFor(f, guard) {
  const name = String(f.name || "").slice(0, 40).replace(/[^a-zA-Z0-9_.-]/g, "");
  const marker = "[history pruned: " + f.obj[f.key].length + " chars" +
    (name ? ' from tool "' + name + '"' : "") + "; success: " + f.signal + "]";
  const token = recallTokenForField(guard && guard.recallMap, f.obj, f.key, f.obj[f.key], { tool: f.name });
  const full = token ? marker + token : marker;
  guard.spend(1 + full.length);
  return f.bytes <= full.length + 2 ? null : full;
}

// Whether one candidate may be rewritten: big enough, not pinned by a live reference or a lossy
// marker, outside the cached prefix a message-row breakpoint protects, and not owned by a signed block.
// A weak-pinned fold superseder (guard.foldSupersederRows) is also excluded: the fold marker names
// it as the surviving snapshot, so replacing it with a prune marker would leave the marker
// pointing at a stub. historyTrim alone may cut it — the weak pin's whole point is that the cut
// is byte-identical to the form the row already went out as.
function eligible(f, guard) {
  return f.bytes >= guard.min && !guard.pinnedRows.has(f.row)
    && !(guard.foldSupersederRows && guard.foldSupersederRows.has(f.row))
    && !isPinnedField(guard, f.obj, f.key)
    && !isProtectedRow(guard, f.row) && !isProtectedObj(guard, f.obj);
}

// Same as planPrune, but a budget failure throws to the caller instead of being swallowed, so the
// middleware can choose the whole-request fallback. `guard` is null when prune is off.
export function planPruneStrict(rows, proto, guard) {
  if (!guard) return [];
  // A protected request is never pruned, whichever caller reaches here (the middleware already
  // returns earlier; this keeps pruneHistory and any direct caller fail-closed too).
  if (guard.protected) { clearPrepaidFields(guard); return []; }
  let collected;
  try {
    collected = collectResults(rows, proto, guard.spend,
      (obj, key, text) => isPrepaidField(guard, obj, key, text));
  } finally {
    clearPrepaidFields(guard);
  }
  const { candidates: rawCandidates, totalBytes } = collected;
  // Candidate order. The cache-aligned batch path (guard.batchBytes > 0) commits one fixed-size
  // watermark batch at a time and promises the settled pruned prefix stays byte-identical while
  // turns are appended (README, "Cache-aligned batch pruning"). That promise needs an ordering
  // that only ever appends, and none of the staleness score's inputs is monotone: a later, larger
  // result raises the size term, a newer same-entity result turns supersession on (+100), and the
  // focal turn moves forward so sticky flips (−50) — each can lift a candidate that already went
  // out with a marker ahead of one still waiting, reorder a batch, and withdraw that marker while
  // re-sending its original text. The batch path therefore keeps `collectResults`' row order (age
  // order), which never moves a settled row: a candidate that has already been marked stays in the
  // same place, in the same batch, with the same marker. The legacy greedy pass re-cuts the whole
  // prefix on every pass, so nothing is settled there to protect; it keeps the staleness ordering
  // (superseded first, sticky last, larger first) that spends a single pass best.
  const plan = [];
  let remaining = totalBytes;
  if (remaining < guard.trigger) return plan;
  if (guard.batchBytes > 0) {
    // Cache-aligned: commit one fixed-size watermark batch at a time, oldest eligible candidates
    // first. A batch is committed only while the request is still over the trigger, and the batch
    // itself is defined by accumulated saved bytes (not by where the total lands), so the same
    // leading candidates form the same batch — and the same markers — on every later turn until the
    // post-batch total crosses the trigger again. Rows go in age order here (see above).
    let i = 0;
    while (remaining >= guard.trigger && i < rawCandidates.length) {
      const batch = [];
      let saved = 0;
      while (i < rawCandidates.length && saved < guard.batchBytes) {
        guard.spend(1);
        const f = rawCandidates[i++];
        if (!eligible(f, guard)) continue;
        const marker = markerFor(f, guard);
        if (marker === null) continue;
        batch.push({ obj: f.obj, key: f.key, marker, row: f.row, text: f.obj[f.key] });
        saved += f.bytes - marker.length;
      }
      // No eligible candidate left: the watermark can no longer be held.
      if (!batch.length) break;
      for (const entry of batch) plan.push(entry);
      remaining -= saved;
    }
    return plan;
  }
  // Legacy greedy pass (cacheAlign:false): staleness order, best-effort. Any failure in scoring
  // falls back to the collector's row order, so scoring can never abort a prune.
  let candidates = rawCandidates;
  try { candidates = orderPruneCandidates(rawCandidates, rows, proto); } catch { candidates = rawCandidates; }
  for (const f of candidates) {
    guard.spend(1);
    if (remaining <= guard.target) break;
    if (!eligible(f, guard)) continue;
    // A trimmed source that lost its JSON evidence is already excluded above; a truncated one that
    // still says is_error:false is safe to replace in place (block count and ordinals are unchanged).
    const marker = markerFor(f, guard);
    if (marker === null) continue;
    // Marker is printable ASCII with at most two JSON escapes. Original wire bytes >= raw bytes.
    plan.push({ obj: f.obj, key: f.key, marker, row: f.row, text: f.obj[f.key] });
    remaining -= f.bytes - marker.length;
  }
  return plan;
}

// Candidate inventory for the joint historyTrim/cacheAlign planner. It keeps the exact same
// success, size, reference, pin and protection gates as historyPrune, while leaving batch selection
// to the caller so trim and prune savings can be committed in one age-ordered wire-byte batch.
export function planPruneCandidatesStrict(rows, proto, guard) {
  if (!guard || guard.protected) { clearPrepaidFields(guard); return []; }
  let collected;
  try {
    collected = collectResults(rows, proto, guard.spend,
      (obj, key, text) => isPrepaidField(guard, obj, key, text));
  } finally {
    clearPrepaidFields(guard);
  }
  if (collected.totalBytes < guard.trigger) return [];
  const out = [];
  for (const f of collected.candidates) {
    guard.spend(1);
    if (!eligible(f, guard)) continue;
    const marker = markerFor(f, guard);
    if (marker !== null) out.push({ obj: f.obj, key: f.key, marker, row: f.row, text: f.obj[f.key] });
  }
  return out;
}

export const planPrune = planPruneStrict;
export function pruneHistory(body, proto, raw) {
  try {
    const guard = preparePrune(body, proto, raw);
    if (!guard) return 0;
    const plan = planPruneStrict(guard.rows, proto, guard);
    for (const f of plan) f.obj[f.key] = f.marker;
    return plan.length;
  } catch { return 0; }
}
