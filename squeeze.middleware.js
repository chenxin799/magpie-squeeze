// 同步 moejs 热路径。只写最后一条 user/tool 的内容，可选缓存断点另行处理。
import { planImages, isImagePlaceholder, isToolOutputItem, omitDuplicates, replaceHistoryImages, allowWrite, createImageDescriptorCache } from "./squeeze.images.js";
import { historyTrim, resolveOptions as resolveHistoryTrimOptions, turnStart, cutText } from "./squeeze.history.js";
import { distillToolOutput, structuredTrimHistory } from "./squeeze.structured.js";
import { ChunkSearch, hasRewriteMarker, singleLineWindows } from "./squeeze.chunks.js";
import { preparePrune, planPrune, planPruneCandidatesStrict, pruneEnabled, hasProtectedFields, isPinnedField, isProtectedObj, PRUNE_PASS } from "./squeeze.prune.js";
import { foldSnapshots } from "./squeeze.snapshots.js";
import { pruneToolInputs } from "./squeeze.inputs.js";
import { measureWireBytes, estimateJsonChars, recordMetrics } from "./squeeze.metrics.js";
import { signed, visitText, cloneBody, restoreBody, geminiEnvelopeFailed } from "./squeeze.text.js";
import { buildRecallMap, collectRecallEntries, recallFacetFor, recallLabelFor, recallTokenForField, resolveRecallOptions } from "./squeeze.recall.js";
import { resolveSlimOptions, buildHistoryLabels, slimField, isSlimEligible, isSlimTextCandidate } from "./squeeze.slim.js";
import { applyPreset } from "./squeeze.presets.js";
import { evaluateEgressGate, gatePruneValue, resolveEgressOptions } from "./squeeze.egress.js";
import { collectResults } from "./squeeze.prune.protocol.js";

const TRUNC_SUFFIX = "\n...[truncated]";
// Above this body size `metrics` reports an estimated 0 instead of two full serialize+UTF-8 passes;
// `metricsLog`/`debug` stage counts remain exact. Keeps the default-on metrics safe on large requests.
const METRICS_EXACT_MAX_BYTES = 256 * 1024;
// Wall-clock source for the optional per-request observability line. moejs's hot path has no Buffer;
// use performance.now when present, else Date.now, so timing never throws on a constrained runtime.
const nowMs = (typeof performance !== "undefined" && typeof performance.now === "function")
  ? () => performance.now() : () => Date.now();

// Structural counts for the observability line: messages plus tool-call / tool-result block counts,
// per protocol. Reads only array lengths and `type`/`role` tags — never any text, tool argument,
// tool result or key — so it is safe to log. A counting cost only; never mutates the body.
function structuralCounts(rows, proto) {
  let toolCalls = 0, toolResults = 0;
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i];
    if (!item || typeof item !== "object") continue;
    if (proto === "anthropic" || proto === "chat") {
      if (Array.isArray(item.content)) {
        for (const b of item.content) {
          if (!b || typeof b !== "object") continue;
          if (b.type === "tool_use") toolCalls++;
          else if (b.type === "tool_result") toolResults++;
        }
      }
      if (proto === "chat") {
        if (Array.isArray(item.tool_calls)) toolCalls += item.tool_calls.length;
        if (item.role === "tool") toolResults++;
      }
    } else if (proto === "responses") {
      if (item.type === "function_call" || item.type === "custom_tool_call") toolCalls++;
      else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") toolResults++;
    } else if (proto === "gemini") {
      if (Array.isArray(item.parts)) {
        for (const p of item.parts) {
          if (!p || typeof p !== "object") continue;
          if (p.functionCall || p.function_call) toolCalls++;
          else if (p.functionResponse || p.function_response) toolResults++;
        }
      }
    }
  }
  return { messages: rows.length, toolCalls, toolResults, inputPrune: 0 };
}
const ANCHOR = 48;
const NL = String.fromCharCode(10);
const PER_ANCHOR = 4;
// Bounded history-index window (messages immediately before the current row). The default
// 1024 is already far beyond normal context windows; callers that need a larger window can
// pass `historyWindowMessages` (clamped to 1..4096). Every scan also remains bounded by
// scanMax, MAX_HISTORY_FIELDS and visitText's per-row node limit, so widening the window
// never turns historyIndex into an unbounded full-history pass.
const MAX_HISTORY_MESSAGES = 1024;
const MAX_HISTORY_WINDOW_MESSAGES = 4096;
const MAX_HISTORY_FIELDS = 4096;
const MAX_DIFF_WORK = 256 * 1024;
// 超过 MAX_DIFF_WORK 的结果每端只比这么多字符；两端合计仍不超过 MAX_DIFF_WORK。
const LARGE_WINDOW = MAX_DIFF_WORK / 2;
// 多段差异：每个 hunk 两侧保留的上下文行。
const HUNK_CTX = 8;
// 可省略行少于这个值时不值得引入标记。
const MIN_OMIT_LINES = 8;
// 多段差异每侧行数上限，保护 moejs 时间。
const HUGE_LINES = 20000;
// smartTrim：从中段额外保留的诊断行上限。
const MAX_DIAG = 24;
const DIAG_RE = /\b(error|exception|fatal|panic|warn(?:ing)?|fail(?:ed|ure)?|denied|refused|traceback|stack trace|timeout)\b/i;
// 回退候选：最近保留的完整工具字段数、每次请求最多尝试的多段差异次数。
const MAX_FULL = 16;
const MAX_HUNK_TRIES = 6;
// Multi-hunk marker shape, plain ASCII:  [... <source> lines 3-5 unchanged, 2 lines omitted]
// The legacy 0.3.0 Chinese shape [...<source> 第 3–5 行未变，已省略 2 行] is still reserved by
// RESERVED_MARKER_LINE, so text written by the old version keeps the same ambiguity protection.
const HUNK_MARK = /^\[\.\.\. [^\n]* lines (\d+)-(\d+) unchanged, \d+ lines omitted\]\n$/;
// If a tool result already contains a line that looks exactly like this plugin's omission marker,
// any marker we insert could not be told apart from the original text and could not be rebuilt
// uniquely. In that case skip lossy rewriting and keep the field verbatim: save less, never create
// ambiguity. Both the current ASCII form and the 0.3.0 Chinese form are reserved.
const RESERVED_MARKER_LINE = /^(?:\[\.\.\. [^\n]*lines omitted\]|\[…[^\n]*已省略 \d+ 行\])\n?$/;
function hasReservedMarkerLine(lines) {
  for (const line of lines) if (RESERVED_MARKER_LINE.test(line)) return true;
  return false;
}
function hasReservedMarkerText(text) { return hasRewriteMarker(text); }

function integer(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

// DEFAULT-ON (0.4.0 default-on build, plus the historyTrim trial default-on). Three rewrites are
// now ON when the option is absent, and can be turned OFF explicitly:
//   - `toolDedupe` (default true): exact duplicate collapse + line delta on this turn's tool text.
//     Its mode defaults to "content-chunks" (see the toolDedupeMode resolution in onRequest); set
//     `toolDedupe:false` to restore the byte-for-byte 0.3.1 passthrough. `truncateToolText`'s lossy
//     truncation stays independent and off.
//   - `historyPrune` (default true): old successful tool results may be replaced by a one-line marker
//     when the request's tool text exceeds the default trigger. Set `historyPrune:false` to disable it.
//   - `historyTrim` (default true, trial): historical tool results over maxToolLength (default 2000)
//     are truncated to head + marker. Set `historyTrim:false` to disable it. This is the lossy
//     history rewrite: it changes the history prefix, so the next turn's prompt-prefix cache
//     usually misses from the rewritten point onward (see README).
// Only an explicit boolean `false` disables a default-on switch; any other value (including a typo or a
// non-boolean) keeps the default. `truncateToolText` remains opt-in via a strict `=== true`. The two
// 0.3.0 keys `toolDelta` and `truncateToolAbove` are still deliberately inert (without `truncateToolText`).
function optedIn(value) {
  return value !== false; // default-on: absent/typo/non-boolean keep it on; only explicit false disables
}
// Resolve the `historyPrune` value handed to the prune preflight. Missing means "enabled with defaults"
// (a bare `true`); explicit `false` disables. Any object is passed through unchanged so its sub-options
// (and `protocols`) keep working. This is what makes historyPrune default-on without depending on the
// manifest's declared value being auto-applied by the host (it is not — see README/RELEASE-NOTE).
function resolveHistoryPrune(value) {
  return value === undefined ? true : value;
}
// Same default-on resolution for `historyTrim` (trial default-on: the history tool-text truncation
// is the pass that actually caps growth from new content, and the replay trial shows it is the
// difference between 33.69% and 61.65% saved on the sanitized fixture). Missing means "enabled
// with defaults"; explicit `false` disables; an object passes through unchanged.
function resolveHistoryTrim(value) {
  return value === undefined ? true : value;
}
const SUPPORTED_DEDUPE_MODES = ["content-chunks", "legacy"];

function writable(item, proto) {
  if (!item || signed(item)) return false;
  // Responses 的写入区：message 型 user，或任意工具输出条目。用共享 isToolOutputItem 同时覆盖
  // function_call_output 与 custom_tool_call_output，避免两处类型判断漂移。
  if (proto === "responses") return isToolOutputItem(item, proto)
    || ((!item.type || item.type === "message") && item.role === "user");
  return item.role === "user" || (proto === "chat" && item.role === "tool");
}

function exactKey(s) {
  return s.length + ":" + s.slice(0, ANCHOR) + s.slice(-ANCHOR);
}

function remember(map, key, entry) {
  const bucket = map.get(key);
  if (!bucket) map.set(key, [entry]);
  else if (bucket.length < PER_ANCHOR) bucket.push(entry);
}

function historyIndex(rows, proto, opts, recallMap) {
  const index = { exact: new Map(), heads: new Map(), tails: new Map(), full: [] };
  let budget = opts.scanMax;
  const steps = { left: MAX_HISTORY_FIELDS };
  const windowMessages = integer(opts.historyWindowMessages, MAX_HISTORY_MESSAGES, 1, MAX_HISTORY_WINDOW_MESSAGES);
  const first = Math.max(0, rows.length - 1 - windowMessages);
  for (let i = rows.length - 2; i >= first && budget > 0 && steps.left > 0; i--) {
    let ordinal = 0;
    visitText(rows[i], proto, steps, (obj, key, tool) => {
      ordinal++;
      const text = obj[key];
      if (text.length < opts.dedupeMin || text.length > budget) return;
      budget -= text.length;
      const exact = exactKey(text);
      const ref = "message " + (i + 1) + " text " + ordinal;
      if (!index.exact.has(exact)) index.exact.set(exact, { text, ref });
      if (!tool) return;
      const cut = text.endsWith(TRUNC_SUFFIX) && text.length - TRUNC_SUFFIX.length >= 256;
      if (!cut && !opts.toolDelta) return;
      const visible = cut ? text.slice(0, -TRUNC_SUFFIX.length) : text;
      // Entity-label staleness (squeeze.stale.js): the entity is the facet of
      // the field's recall label, so it agrees with the log's vocabulary. A
      // field the enumerator never logged has no entity and dedupes exactly
      // as before — the entity only orders candidate tries, never what counts
      // as a match (the diff still verifies). Only the facet is needed here, so
      // a lazy recall entry never pays the content hash for entity ordering.
      const facet = recallMap ? recallFacetFor(recallMap, obj, key) : null;
      const entry = { text: visible, ref, cut, entity: facet };
      remember(index.heads, visible.slice(0, ANCHOR), entry);
      if (!cut) {
        if (opts.chunks) opts.chunks.remember(entry);
        remember(index.tails, visible.slice(-ANCHOR), entry);
        // 最近保留的完整工具字段，供无锚点时的有界回退。历史由近及远遍历（i 递减，先遇最近），
        // 故 unshift 前插后：队首是「最不新的保留项」，队尾始终是最新一条；回退从队尾往前取，
        // 即最贴近当前结果的候选优先（nearby-first）。超限时用 shift() 丢掉刚前插的最旧一条，
        // 稳定保留最近 MAX_FULL 条。注意不能用 unshift+pop：pop 会删掉队尾（最新），留下最旧的。
        index.full.unshift(entry);
        if (index.full.length > MAX_FULL) index.full.shift();
      }
    });
  }
  return index;
}

// 每次跳过一个相等块，只在第一个不相等的块二分，保留 moejs 时间给路由。
function commonEdge(a, b, limit, fromEnd) {
  let n = 0;
  while (n < limit) {
    const step = Math.min(1024, limit - n);
    const matches = (width) => fromEnd
      ? a.startsWith(b.slice(b.length - n - width, b.length - n), a.length - n - width)
      : a.startsWith(b.slice(n, n + width), n);
    if (matches(step)) { n += step; continue; }
    let lo = 0, hi = step;
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      if (matches(mid)) lo = mid;
      else hi = mid;
    }
    return n + lo;
  }
  return n;
}

function splitsPair(text, pos) {
  const left = text.charCodeAt(pos - 1), right = text.charCodeAt(pos);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

// 按换行切分并保留行尾 \n，最后一行可能没有换行。
function splitLines(text) {
  const parts = text.split("\n");
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) parts[i] += "\n";
  if (parts.length && parts[last] === "") parts.pop();
  return parts;
}

// 结构化文本（可被 JSON.parse 的对象/数组）：有损截断会破坏结构，不进入 lossful 模式。
function looksStructured(text) {
  const s = text.trimStart();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return false;
  try { JSON.parse(s); return true; } catch (e) { return false; }
}

// 判断改写是否真的让线上字节变短。线上承载的是 JSON 字符串，不是原始 UTF-8：JSON.stringify 会
// 转义 " \ 和控制字节（\n \t \r \b \f 记 2 字节，其余 0x00..0x1F 记 6 字节 \u00XX），未配对的
// 高代理项也记 6 字节 \udXXX。所以必须比较「字符串在 JSON 里的实际 wire 字节」，否则原始 UTF-8
// 变短（raw 31 < 32）时 wire 反而变长（34 -> 35，标记里的 \n 被转义成 2 字节）——短阈值纯
// ASCII 上会被误导成变短，整包反而更大。
// moejs hot path 没有 Buffer，Node 与 moejs 走同一段确定性计数：
//   1) 精确统计 out 的 JSON 内容字节数（out 通常远小于原文：截断只剩头尾+标记）；
//   2) 统计 text 的 JSON 字节数，一旦超过 out 的字节数就提前判定「更短」。
// 关键：这里不真的 JSON.stringify 巨型原文，而是逐码元内联计算转义后的字节；text 的扫描以
// out 的字节数为停止阈值，常见的「大幅缩短」情形下只需扫原文一小段。out 超过 1M 码元时保守判否。
const BYTE_SCAN_LIMIT = 1 << 20;
// 扫描 s 作为 JSON 字符串内容（不含首尾引号）时的 UTF-8 字节数；累计一旦超过 stop 立即返回 -1，
// 否则返回精确值。转义规则与 JSON.stringify 逐条对应。
function jsonStrBytes(s, stop) {
  let n = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      if (c === 0x22 || c === 0x5c || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) n += 2; // \" \\ \n \r \t \b \f
      else if (c < 0x20) n += 6; // \u00XX（含 0x00..0x07、0x0b、0x0e..0x1f）
      else n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < len ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } // valid surrogate pair -> 4 bytes
      else n += 6;                                     // lone high surrogate -> \udXXX (6)
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      n += 6; // 走到这里必是未配对低代理项（成对已在上面消费）-> well-formed JSON 记为 \udXXX (6)
    } else {
      n += 3; // 0x800..0xd7ff、0xe000..0xffff 普通 BMP -> 3 bytes
    }
    if (n > stop) return -1;
  }
  return n;
}
// true iff `small`'s JSON wire bytes are strictly fewer than `larger`'s. `small` is normally tiny (a
// marker or a rewritten middle); `larger` is scanned only until it exceeds `small`'s size, so its length
// never bounds the work — only `small`'s does.
function wireShorter(small, larger) {
  if (small.length > BYTE_SCAN_LIMIT) return false;
  const sb = jsonStrBytes(small, Infinity);
  if (sb < 0) return false; // defensive; Infinity stop never trips
  return jsonStrBytes(larger, sb) < 0; // larger exceeds sb iff its wire bytes are greater than small's
}
function wireShorterFast(small, larger) {
  if (small.length > BYTE_SCAN_LIMIT) return false;
  const sb = jsonStrBytes(small, Infinity);
  if (sb < 0) return false;
  if (larger.length > sb) return true; // wireBytes(larger) >= larger.length > sb, strictly
  return jsonStrBytes(larger, sb) < 0;
}
// Kept for the dedupe / multiHunk / edge paths, which compare a whole rewritten string to the original.
function byteSavings(out, text) { return wireShorter(out, text); }

// 多段差异：在历史与当前工具结果之间做行级、单调匹配的公共子序列（线性近似）。
// 输出对当前文本精确可逆：变更行原样保留；未变行只在「历史行号连续」时才合并成省略标记，
// 历史位置出现间隙（删除/重排）就在间隙处拆分，因此删除也能逐字重建，绝不谎报连续区间。
// 只在 UTF-8 字节真正变短时返回；单行文本、超大文本、过预算、匹配不足时返回 null。
function multiHunk(text, prev, ref, opts, work, chunks, proof) {
  if (prev.length < 256 || text.length < 256) return null;
  if (!prev.includes("\n") || !text.includes("\n")) return null;
  if (text.length > MAX_DIFF_WORK || prev.length > MAX_DIFF_WORK) return null;
  const aLen = prev.length, bLen = text.length;
  if (work.hunkLeft <= 0) return null;
  const a = splitLines(prev), b = splitLines(text);
  // 结构性不合格（行数过少/过多）在计费之前就判掉：否则一条注定失败的超大结果会白白吃掉满额
  // 共享预算，令同一请求里后面的干净结果无预算可用（被饿死）。
  if (b.length < 6 || a.length < 2 || a.length > HUGE_LINES || b.length > HUGE_LINES) return null;
  // 当前文本里若有一行看起来正是本插件的省略标记，插入的标记将无法与之区分、不能唯一重建：放弃。
  if (hasReservedMarkerLine(b)) return null;
  // 通过结构检查后再按全长占用共享预算（成败都计费，但只有进入真正比较的尝试才计费）。
  work.hunkLeft -= aLen + bLen;
  if (work.hunkLeft < 0) { work.hunkLeft = 0; return null; }
  // 历史每行出现位置（每键上限 64，避免病态重复行放大）。
  const pos = new Map();
  for (let i = 0; i < a.length; i++) {
    let arr = pos.get(a[i]);
    if (!arr) { arr = []; pos.set(a[i], arr); }
    if (arr.length < 64) arr.push(i);
  }
  const matchA = new Int32Array(b.length).fill(-1);
  let nextA = 0, matched = 0;
  for (let j = 0; j < b.length; j++) {
    const cand = pos.get(b[j]);
    if (!cand) continue;
    let k = -1;
    for (const idx of cand) {
      if (chunks && !chunks.take("probes", 1)) return null;
      if (idx < nextA) continue;
      k = idx; break;
    }
    if (k < 0) continue;
    matchA[j] = k; nextA = k + 1; matched++;
  }
  if (matched < 2) return null;
  // 未匹配的连续当前行 = 变更段；相邻变更段间若只隔少量匹配行则合并。
  const hunks = [];
  let j = 0;
  while (j < b.length) {
    if (matchA[j] !== -1) { j++; continue; }
    let e = j; while (e < b.length && matchA[e] === -1) e++;
    hunks.push([j, e]); j = e;
  }
  if (!hunks.length) return null;
  const merged = [];
  for (const h of hunks) {
    const last = merged[merged.length - 1];
    if (last && h[0] - last[1] <= 2 * HUNK_CTX) last[1] = h[1];
    else merged.push([h[0], h[1]]);
  }
  let out = "", omitted = 0;
  const emitEqual = (from, to) => {
    const runLen = to - from;
    const keepFront = Math.min(HUNK_CTX, Math.floor(runLen / 2));
    const keepBack = Math.min(HUNK_CTX, runLen - keepFront);
    for (let t = from; t < from + keepFront; t++) out += b[t];
    // 被省略的中段按「历史行号连续」切段；间隙（删除）处断开，保证引用区间真实连续。
    const omitStart = from + keepFront, omitEnd = to - keepBack;
    let t = omitStart;
    while (t < omitEnd) {
      let e = t + 1;
      while (e < omitEnd && matchA[e] === matchA[e - 1] + 1) e++;
      const seg = b.slice(t, e).join("");
      const marker = "[... " + ref + " lines " + (matchA[t] + 1) + "-" + (matchA[e - 1] + 1)
        + " unchanged, " + (e - t) + " lines omitted]\n";
      if (seg.length > marker.length + 8) { out += marker; omitted += e - t; }
      else out += seg;                       // 省略反而更长时，保留原文
      t = e;
    }
    for (let tt = to - keepBack; tt < to; tt++) out += b[tt];
  };
  let idx = 0;
  for (const [s, e] of merged) {
    if (s > idx) emitEqual(idx, s);
    for (let t = s; t < e; t++) out += b[t];
    idx = e;
  }
  if (idx < b.length) emitEqual(idx, b.length);
  if (omitted < MIN_OMIT_LINES) return null;
  // F-only strict per-segment proof — NO request-level side effect; only reports THIS call's result via the
  // caller-owned `proof` object. Every emitted marker replaced a `seg` with seg.length > marker.length+8;
  // the marker is canonical ASCII "message N text K" + one trailing LF (wire bytes = marker.length+1); any
  // text's JSON wire >= its code-unit length; non-marker parts are byte-identical -> out_wire < text_wire
  // STRICTLY, provided ref is canonical ASCII and out <= BYTE_SCAN_LIMIT. Else use the original byte gate.
  // Only compute the proof when it can actually be delivered (F: chunks truthy AND a per-field proof
  // object was supplied). Otherwise: no regex test, no proof — straight to the original byte gate.
  let __proven = false;
  if (chunks && proof) {
    const __refAscii = /^message [0-9]+ text [0-9]+$/.test(ref);
    __proven = __refAscii && out.length <= BYTE_SCAN_LIMIT;
  }
  if (!__proven && !(chunks ? wireShorterFast(out, text) : byteSavings(out, text))) return null;
  if (proof && chunks) { proof.proven = true; proof.out = out; }
  return out;
}

// Single-line / one-newline char delta, used only by the content-chunks callback when the
// line-hunk verifier declines (no/short lines). It uses the same bounded stable windows as
// the probe, expands one exact contiguous matching block character by character, and emits a
// marker that reconstructs exactly from the history field. Any literal marker in the target
// or source is already rejected upstream by choose(); the byte gate stays mandatory here.
function singleLineDelta(text, prev, ref, opts) {
  if (text.length < 256 || prev.length < 256) return null;
  if (text.length > MAX_DIFF_WORK || prev.length > MAX_DIFF_WORK) return null;
  // Only the L < 3 shape the probe fallback targets; multi-line texts keep multiHunk.
  let first = text.indexOf("\n");
  if (first >= 0 && text.indexOf("\n", first + 1) >= 0) return null;
  if (text === prev) return "[identical to " + ref + ", " + text.length + " chars omitted]";
  const min = Math.max(opts.dedupeMin, 256);
  let bestLen = 0, bestA = 0, bestB = 0;
  for (const { start, probe } of singleLineWindows(text)) {
    if (probe.length < 24) continue;
    const positions = [];
    const p = prev.indexOf(probe);
    if (p >= 0) positions.push(p);
    const last = prev.lastIndexOf(probe);
    if (last >= 0 && last !== p) positions.push(last);
    for (const pos of positions) {
      let a = pos, b = start;
      while (a > 0 && b > 0 && prev.charCodeAt(a - 1) === text.charCodeAt(b - 1)) { a--; b--; }
      let e = pos + probe.length, f = start + probe.length;
      while (e < prev.length && f < text.length && prev.charCodeAt(e) === text.charCodeAt(f)) { e++; f++; }
      const len = e - a;
      if (len > bestLen) { bestLen = len; bestA = a; bestB = b; }
    }
  }
  if (bestLen < min) return null;
  const len = bestLen, a = bestA, b = bestB;
  let out;
  if (b === 0 && a === 0) {
    out = "[leading " + len + " chars repeated from " + ref + ", omitted]\n" + text.slice(len);
  } else if (b + len === text.length && a + len === prev.length) {
    out = text.slice(0, b) + "\n[trailing " + len + " chars repeated from " + ref + ", omitted]";
  } else {
    out = text.slice(0, b) + "[... " + ref + " chars " + (a + 1) + "-" + (a + len)
      + " unchanged, " + len + " chars omitted]" + text.slice(b + len);
  }
  return wireShorterFast(out, text) ? out : null;
}

function delta(text, index, opts, work, proofOut, entityKey) {
  const hit = index.exact.get(exactKey(text));
  if (hit && text.length <= work.exactLeft) {
    work.exactLeft -= text.length;
    if (hit.text === text) return "[identical to " + hit.ref + ", " + text.length + " chars omitted]";
  }
  const heads = index.heads.get(text.slice(0, ANCHOR)) || [];
  const tails = index.tails.get(text.slice(-ANCHOR)) || [];
  const candidates = new Set(heads.concat(tails));
  let best = null;
  for (const entry of candidates) {
    const prev = entry.text;
    const size = Math.min(prev.length, text.length);
    // 小结果照旧整段比较；超过 256Ki 的结果每端只读有限窗口，总工作量仍有界。
    let headLimit, tailLimit, cost;
    if (size > MAX_DIFF_WORK) {
      const half = work.left >> 1;
      headLimit = Math.min(size, LARGE_WINDOW, half);
      tailLimit = entry.cut ? 0 : Math.min(size, LARGE_WINDOW, half);
      cost = headLimit + tailLimit;
      if (cost < 256) continue;
    } else {
      if (size > work.left) continue;
      headLimit = size;
      tailLimit = entry.cut ? 0 : size;
      cost = size;
    }
    work.left -= cost;
    let prefix = 0, suffix = 0;
    if (entry.cut) {
      const raw = commonEdge(text, prev, headLimit, false);
      if (prev.length === size && raw === size) {
        prefix = size;
        if (splitsPair(text, prefix)) prefix--;
      } else if (opts.toolDelta) {
        prefix = raw ? text.lastIndexOf("\n", raw - 1) + 1 : 0;
      }
    } else if (opts.toolDelta) {
      const raw = commonEdge(text, prev, headLimit, false);
      prefix = raw ? text.lastIndexOf("\n", raw - 1) + 1 : 0;
      suffix = commonEdge(text, prev, Math.min(size - prefix, tailLimit), true);
      const a = text.length - suffix, b = prev.length - suffix;
      if ((a > 0 && text[a - 1] !== "\n") || (b > 0 && prev[b - 1] !== "\n")) {
        const next = text.indexOf("\n", a);
        suffix = next < 0 ? 0 : text.length - next - 1;
      }
    }
    const saved = prefix + suffix;
    const min = entry.cut && prefix === prev.length ? 256 : Math.max(opts.dedupeMin, 256);
    if (saved >= min && (!best || saved > best.saved)) best = { entry, prefix, suffix, saved };
  }
  let edge = null, edgeEntry = null;
  if (best) {
    const { entry, prefix, suffix } = best;
    const head = prefix ? "[leading " + prefix + " chars repeated from " + entry.ref + ", omitted]\n" : "";
    const tail = suffix ? "\n[trailing " + suffix + " chars repeated from " + entry.ref + ", omitted]" : "";
    edge = head + text.slice(prefix, text.length - suffix) + tail;
    edgeEntry = entry;
  }
  // 首尾差异只覆盖连续锚点；两端都改、或候选没进 head/tail 前缀索引时它拿不到候选。
  // 因此追加行级多段差异：(a) 先试完整历史候选（有边缘结果时优先它的来源）；
  // (b) 仍无产出时，从最近保留的完整工具字段里做有上限的确定性回退，仅以整段相等校验选用。
  // Entity-label staleness (squeeze.stale.js): within each fallback list,
  // same-entity history fields are tried first (nearest-first inside each
  // class) — a re-read of an edited file shares its lines with its own
  // earlier copy, not with the newest unrelated results, and the 6-try budget
  // would otherwise never reach it. The order only decides which candidates
  // get tried; multiHunk still verifies every one, so a wrong entity match
  // costs a try, never a wrong rewrite. Without an entity key the order is
  // exactly the old one (Array.prototype.sort is stable).
  const entityFirst = (list) => {
    if (!entityKey) return list;
    const same = [], rest = [];
    for (const e of list) (e.entity === entityKey ? same : rest).push(e);
    return same.concat(rest);
  };
  const tried = new Set();
  if (opts.toolDelta) {
    // 预检：明显无法产出多段差异的候选（单行、无换行、过小/过大）不应占用有限的尝试次数，
    // 否则它们会耗尽 6 次共享配额，令后面的干净候选无机会产出。预检只用 O(1) 判定，不计入配额。
    const tryFull = (c) => {
      if (!c || c.cut || work.hunkTriesLeft <= 0) return null;
      if (c.text.length < 256 || text.length < 256) return null;
      if (c.text.indexOf(NL) < 0 || text.indexOf(NL) < 0) return null;
      if (c.text.length > MAX_DIFF_WORK || text.length > MAX_DIFF_WORK) return null;
      tried.add(c);
      work.hunkTriesLeft--;
      return multiHunk(text, c.text, c.ref, opts, work);
    };
    let hunk = tryFull(edgeEntry);
    if (hunk === null) for (const c of entityFirst([...candidates])) {
      if (c.cut) continue;
      hunk = tryFull(c);
      if (hunk !== null) break;
    }
    if (hunk === null && index.full) {
      for (const c of entityFirst([...index.full].reverse())) {
        if (work.hunkTriesLeft <= 0) break;
        hunk = tryFull(c);
        if (hunk !== null) break;
      }
    }
    if (hunk !== null && (edge === null || byteSavings(hunk, edge))) return hunk;
  }
  if (edge === null && opts.chunks && !opts.chunks.stopped) {
    // Only sources middleware actually handed to tryFull/multiHunk are marked tried;
    // index.full is NOT wholesale-tried, so F can still probe sources beyond the 6-try window.
    return opts.chunks.choose(text, text, tried, (target, entry, budget, p) => {
      const hunk = multiHunk(target, entry.text, entry.ref, opts, { hunkLeft: target.length + entry.text.length }, budget, p);
      if (hunk !== null) return hunk;
      return singleLineDelta(target, entry.text, entry.ref, opts);
    }, wireShorter, true, proofOut, entityKey);
  }
  return edge;
}

// head/tail 截断。返回 { out, m0, m1, mark }：m0..m1 是被删掉的中段在原文中的下标，mark 是插入的
// 确切标记。首尾在 out 与 text 中逐字相同，JSON 字节相消，只有中段被换成 mark——这是判断截断
// 是否真的省字节的依据（见 truncateBeneficial），无须扫描整条原文，也不受 head/tail 大小或
// BYTE_SCAN_LIMIT 影响。
function truncateText(text, opts) {
  let start = opts.head, end = text.length - opts.tail;
  if (start >= end) return null;
  if (splitsPair(text, start)) start--;
  if (splitsPair(text, end)) end++;
  const mark = "\n...[truncated " + (end - start) + " chars]...\n";
  return { out: text.slice(0, start) + mark + text.slice(end), m0: start, m1: end, mark };
}
// 截断是否真的让线上字节变短：只比较「被删中段」与「确切标记」，首尾相消；中段必须严格长于标记。
// 中段极长时以标记长度为停止阈值扫描（只扫一小段即判定），故不受 BYTE_SCAN_LIMIT 限制。
function truncateBeneficial(text, t) {
  return wireShorter(t.mark, text.slice(t.m0, t.m1));
}

// smartTrim：有损，仅在 multiHunk（无损）失败后对超大当前工具输出生效，且必须 opt-in。
// 在纯 head/tail 截断基础上，从被省略的中段额外保留少量「诊断行」（error/fail/warn 等关键字，
// 按行首缩进保留结构）与 JSON 首尾；始终以显式标记披露省略范围，绝不静默丢弃。
function smartTrim(text, opts) {
  const start = opts.head, end = text.length - opts.tail;
  // 普通 head-tail 的结果（已按首尾相消判过是否真省，省则给出 out 字符串，否则 null）。
  const plain = () => {
    const t = truncateText(text, opts);
    return t !== null && truncateBeneficial(text, t) ? t.out : null;
  };
  // 有损会破坏 JSON 结构：结构化文本直接走无损首尾截断。
  if (start >= end || looksStructured(text)) return plain();
  if (text.length > HUGE_LINES * 512) return plain(); // 扫描前先按体量设上限
  const lines = splitLines(text);
  const total = text.length;
  // 计算每个行首偏移，定位被省略区间 [start, end) 覆盖的完整行。
  let off = 0, firstIdx = -1, lastIdx = -1;
  const offsets = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) { offsets[i] = off; off += lines[i].length; }
  for (let i = 0; i < lines.length; i++) {
    const lineStart = offsets[i], lineEnd = lineStart + lines[i].length;
    if (lineEnd > start && lineStart < end) { if (firstIdx < 0) firstIdx = i; lastIdx = i; }
  }
  // 行边界本身就在码点边界上；但 firstIdx===0 / 末尾行时回退到下标的 raw 切片，必须在代理对边界
  // 对齐，否则会切出孤立代理项（isWellFormed 失败、且线上产生非法 UTF-8）。与 truncateText 同策略。
  let headEnd = offsets.length && firstIdx > 0 ? offsets[firstIdx] : start;
  if (splitsPair(text, headEnd)) headEnd--;
  let tailStart = (lastIdx >= 0 && lastIdx + 1 < lines.length) ? offsets[lastIdx + 1] : end;
  if (splitsPair(text, tailStart)) tailStart++;
  const headText = text.slice(0, headEnd);
  const tailText = text.slice(tailStart);
  // 从被省略的中段按出现顺序挑诊断行，去重并限制数量/总长。
  let picked = "";
  let count = 0, pickedBytes = 0;
  if (firstIdx >= 0) {
    for (let i = firstIdx; i <= lastIdx && count < MAX_DIAG; i++) {
      const line = lines[i];
      if (!DIAG_RE.test(line)) continue;
      if (pickedBytes + line.length > 2000) break;
      picked += line; pickedBytes += line.length; count++;
    }
  }
  const omittedAll = total - headText.length - tailText.length;
  if (!picked) return plain();
  const inserted = "\n...[truncated " + omittedAll + " chars; kept " + count
    + " diagnostic lines matching error/fail/warn from the omitted middle]...\n"
    + picked
    + "...[" + (omittedAll - picked.length) + " more chars still omitted]...\n";
  // 诊断版把被删中段 text.slice(headText.length, tailStart) 换成 inserted，首尾相消。只有 inserted
  // 严格短于该中段时诊断版才划算；否则回退普通 head-tail（其本身再按同样方式判定，不划算则 null）。
  // 比较只用 inserted 与中段，中段以 inserted 长度为停止阈值扫描，不受体量与 BYTE_SCAN_LIMIT 影响。
  if (wireShorter(inserted, text.slice(headText.length, tailStart))) return headText + inserted + tailText;
  return plain();
}

// Tool name of the call that produced the current row, for tool-aware distillation. Looks back at
// the nearest preceding call row and pairs it by id (the same identity the providers use). Returns
// undefined when the row cannot be paired, in which case distillation falls back to content shape.
function currentToolName(rows, proto, row) {
  const item = rows[row];
  if (!item) return undefined;
  let id;
  if (proto === "responses") {
    if (!isToolOutputItem(item, proto)) return undefined;
    id = item.call_id;
  } else if (proto === "chat") {
    if (item.role !== "tool" && item.role !== "function") return undefined;
    id = item.tool_call_id;
  } else if (proto === "anthropic") {
    if (!Array.isArray(item.content)) return undefined;
    const block = item.content.find((b) => b && b.type === "tool_result");
    if (!block) return undefined;
    id = block.tool_use_id;
  } else if (proto === "gemini") {
    if (!Array.isArray(item.parts)) return undefined;
    for (const p of item.parts) {
      const fr = p && (p.functionResponse || p.function_response);
      if (fr) { id = fr.id; break; }
    }
  } else return undefined;
  for (let i = row - 1; i >= 0 && row - i <= 8; i--) {
    const rowItem = rows[i];
    if (!rowItem || typeof rowItem !== "object") continue;
    if (proto === "responses" && (rowItem.type === "function_call" || rowItem.type === "custom_tool_call")) {
      if (rowItem.call_id === id) return rowItem.name;
    } else if (proto === "chat" && Object.prototype.hasOwnProperty.call(rowItem, "tool_calls")
      && Array.isArray(rowItem.tool_calls)) {
      for (const c of rowItem.tool_calls) {
        if (c && c.id === id && c.function) return c.function.name;
      }
    } else if (proto === "anthropic" && Array.isArray(rowItem.content)) {
      for (const b of rowItem.content) {
        if (b && b.type === "tool_use" && b.id === id) return b.name;
      }
    } else if (proto === "gemini" && Array.isArray(rowItem.parts)) {
      for (const p of rowItem.parts) {
        const fc = p && (p.functionCall || p.function_call);
        if (fc && fc.id === id) return fc.name;
      }
    }
  }
  return undefined;
}

// Facets of current-row fields that could possibly slim on arrival (same bounded visitText walk
// the current-row loop uses). Lets buildHistoryLabels skip hashing history for fields that can
// never be compared, and lets the middleware avoid building history labels at all when the
// current row has no candidate.
function slimCandidateFacets(rows, proto, recallMap, minChars) {
  const facets = new Set();
  if (!Array.isArray(rows) || !rows.length || !recallMap) return facets;
  visitText(rows[rows.length - 1], proto, { left: MAX_HISTORY_FIELDS }, (obj, key, tool) => {
    if (!tool) return;
    const text = obj[key];
    if (typeof text !== "string" || text.length < minChars) return;
    const facet = recallFacetFor(recallMap, obj, key);
    if (facet !== null) facets.add(facet);
  });
  return facets;
}

// Guarded parent-container protection for the current row. visitText reports only the emitted
// field object; an Anthropic tool_result block (array content), a Responses tool-output item
// (array output) or a Gemini functionResponse part can itself be in guard.protectedObjs while the
// inner text block/response is not. Walk the current row once, carrying ancestor protection, and
// block every descendant field object. Budget overflow fails closed for the whole current row.
const PROTECTED_SCOPE_ALL = {};
function currentProtectedScope(guard, root) {
  if (!guard || !guard.protectedObjs || guard.protectedObjs.size === 0) return null;
  if (!root || typeof root !== "object") return null;
  const blocked = new Set();
  const seen = new Set();
  let nodes = 8192;
  let overflow = false;
  const walk = (value, under, depth) => {
    if (overflow || !value || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (depth > 64 || --nodes < 0) { overflow = true; return; }
    const prot = under || guard.protectedObjs.has(value);
    if (prot) blocked.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i], prot, depth + 1);
    } else {
      for (const k of Object.keys(value)) walk(value[k], prot, depth + 1);
    }
  };
  walk(root, false, 0);
  return overflow ? PROTECTED_SCOPE_ALL : blocked;
}

// Local arrival-slim reproducibility for cache-aligned historyTrim. The next turn must emit the
// exact head+recall placeholder slimOnArrival sent for a proven re-read, even when cacheAlign would
// otherwise defer that row in an incomplete batch — and even when snapshotFold (or historyPrune)
// is off, so guard.foldSupersederRows does not exist. This rule is pure and local to the request:
//   - the field must have a recall label seen on an earlier history row with the exact same
//     original payload text, and be slim-eligible under the resolved slim/historyTrim options;
//   - the cut must be a unique, complete slim marker (exact head prefix/limit, one truncation
//     marker, and a recall token label matching this field when present);
//   - the previous turn's exact dedupe must not have won first: replay the previous-turn prefix
//     through historyTrim and require that no earlier field with the exact same text would have
//     survived the history pass (otherwise the previous output was [identical to ...], not a slim
//     stub, and forcing a cut stub would break the prefix).
// Rows containing any other field that historyTrim would cut are left to normal batching.
const ARRIVAL_STUB_SUFFIX = "\n...[truncated]";
const ARRIVAL_TOKEN_RE = / \[recall: ([A-Za-z0-9._\-/:]+#[0-9a-f]{16})\]$/;

function recallOriginalText(recallMap, obj, key) {
  if (!recallMap || !obj || key == null) return null;
  const inner = recallMap.get(obj);
  if (!inner) return null;
  const value = inner.get(key);
  return value && typeof value === "object" && typeof value.text === "string" ? value.text : null;
}

function isUniqueArrivalSlimStub(stub, original, label, maxLen) {
  if (typeof stub !== "string" || typeof original !== "string" || typeof label !== "string") return false;
  let base = stub;
  const token = stub.match(ARRIVAL_TOKEN_RE);
  if (token) {
    if (token[1] !== label) return false;
    base = stub.slice(0, -token[0].length);
  }
  if (!base.endsWith(ARRIVAL_STUB_SUFFIX)) return false;
  const head = base.slice(0, base.length - ARRIVAL_STUB_SUFFIX.length);
  if (!head || head.length > maxLen) return false;
  if (base.indexOf(ARRIVAL_STUB_SUFFIX) !== head.length) return false;
  if (!original.startsWith(head)) return false;
  return true;
}

function hasExactTextBefore(rows, proto, beforeIndex, text, dedupeMin) {
  if (!Array.isArray(rows) || !(beforeIndex > 0)) return false;
  if (typeof text !== "string" || text.length < dedupeMin) return false;
  let found = false;
  const steps = { left: MAX_HISTORY_FIELDS };
  for (let i = 0; i < beforeIndex && !found && steps.left >= 0; i++) {
    visitText(rows[i], proto, steps, (obj, key) => {
      const value = obj[key];
      if (!found && typeof value === "string" && value.length >= dedupeMin && value === text) found = true;
    });
  }
  return found || steps.left < 0;
}

function earlierDuplicateSurvivesPreviousTrim(body, rows, proto, index, texts, guard, recallMap, simOptions, forcedRows, dedupeMin) {
  const rowsKey = proto === "responses" ? "input" : proto === "gemini" ? "contents" : "messages";
  const prefixBody = { ...body, [rowsKey]: rows.slice(0, index + 1) };
  const simGuard = guard ? { ...guard, spend: () => {} } : null;
  let simResult;
  try {
    simResult = historyTrim(prefixBody, proto, simOptions, simGuard, recallMap, forcedRows);
  } catch {
    return true; // cannot prove the previous-turn outcome: fail closed, do not force
  }
  if (!simResult) {
    for (const text of texts) if (hasExactTextBefore(rows, proto, index, text, dedupeMin)) return true;
    return false;
  }
  const simRows = proto === "responses" ? simResult.input
    : proto === "gemini" ? simResult.contents : simResult.messages;
  for (const text of texts) if (hasExactTextBefore(simRows, proto, index, text, dedupeMin)) return true;
  return false;
}

function arrivalSlimReproRows(body, rows, proto, recallMap, slimOpts, trimResolved, guard, dedupeMin) {
  const out = new Set();
  if (!Array.isArray(rows) || !recallMap || !slimOpts || !trimResolved) return out;
  if (trimResolved.truncationMode !== "head") return out;
  if (slimOpts.headChars !== trimResolved.maxToolLength) return out;
  const start = turnStart(rows, proto);
  if (start <= 0) return out;
  const trimMax = trimResolved.maxToolLength;
  const simOptions = {
    maxToolLength: trimMax,
    truncationMode: "head",
    foldBlankLines: trimResolved.foldBlankLines,
    cacheAlign: true,
    batchBytes: trimResolved.batchBytes,
  };
  const seenLabels = new Set();
  const seenTexts = new Map();
  const steps = { left: MAX_HISTORY_FIELDS };
  for (let i = 0; i < start; i++) {
    const item = rows[i];
    if (!item || typeof item !== "object") continue;
    let changed = false;
    let allProven = true;
    const candidateTexts = [];
    const rowEvidence = [];
    // historyTrim shares one budget across all string fields of a Gemini functionResponse; a
    // multi-field response can cut at a different length than arrival slim's per-field head cut,
    // so only single-string responses are provably identical. Multi-field ones stay batch-deferred.
    if (proto === "gemini" && Array.isArray(item.parts)) {
      for (const part of item.parts) {
        if (!part || typeof part !== "object") continue;
        const fr = part.functionResponse != null ? part.functionResponse
          : part.function_response != null ? part.function_response : null;
        const resp = fr && typeof fr === "object" ? fr.response : null;
        if (!resp || typeof resp !== "object" || Array.isArray(resp)) continue;
        if (geminiEnvelopeFailed(resp)) continue;
        const strKeys = Object.keys(resp).filter((k) => typeof resp[k] === "string");
        if (strKeys.length === 0) continue;
        let total = 0;
        for (const k of strKeys) total += resp[k].length;
        if (total > trimMax && strKeys.length > 1) allProven = false;
      }
    }
    visitText(item, proto, steps, (obj, key, tool) => {
      if (!tool) return;
      const text = obj[key];
      if (typeof text !== "string") return;
      const label = recallLabelFor(recallMap, obj, key);
      const original = recallOriginalText(recallMap, obj, key) || text;
      if (label) rowEvidence.push({ label, text: original });
      // Would historyTrim's head cut change this field (same cutText call it makes)? If so, it
      // must be an exact proven-re-read arrival placeholder, otherwise forcing the row would
      // overwrite a field that was not slimmed on arrival.
      const cut = cutText(text, trimMax, "head", undefined, { map: recallMap, obj, key });
      if (cut === text) return;
      changed = true;
      const earlierTexts = label ? seenTexts.get(label) : null;
      const proven = !!(label && seenLabels.has(label) && earlierTexts && earlierTexts.has(text)
        && isSlimEligible(text, label, seenLabels, slimOpts.minChars)
        && isUniqueArrivalSlimStub(cut, text, label, trimMax));
      if (proven) candidateTexts.push(text);
      else allProven = false;
    });
    for (const ev of rowEvidence) {
      seenLabels.add(ev.label);
      let set = seenTexts.get(ev.label);
      if (!set) seenTexts.set(ev.label, (set = new Set()));
      set.add(ev.text);
    }
    if (!changed || !allProven || candidateTexts.length === 0) continue;
    if (earlierDuplicateSurvivesPreviousTrim(body, rows, proto, i, candidateTexts,
      guard, recallMap, simOptions, out, dedupeMin)) continue;
    out.add(i);
  }
  return out;
}

function hasCacheControl(body) {
  if (body.cache_control != null) return true;
  for (const blocks of [body.system, body.tools]) {
    if (Array.isArray(blocks) && (blocks.length > 1024 || blocks.some(b => b && b.cache_control != null))) return true;
  }
  if (body.messages.length > MAX_HISTORY_MESSAGES) return true;
  let remaining = MAX_HISTORY_FIELDS;
  for (const m of body.messages) {
    if (!m || !Array.isArray(m.content)) continue;
    if (m.content.length > remaining) return true;
    remaining -= m.content.length;
    for (const b of m.content) {
      if (!b) continue;
      if (b.cache_control != null) return true;
      if (b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      if (b.content.length > remaining || b.content.some(p => p && p.cache_control != null)) return true;
      remaining -= b.content.length;
    }
  }
  return false;
}

// 只给未被本轮改写、且不含图片（Bun 可能先压缩/去重，此处不可见）的纯文本 user 消息补末块断点。
// 用 isImagePlaceholder 前缀识别（而非与旧标记逐字相等），这样 hook 生成的 locator 占位符
// `[duplicate image omitted][original: …]`（以及 0.3.0 的中文旧标记）都不会拿到 message 级 cache_control。
function plainUserText(block) {
  return block && block.type === "text" && typeof block.text === "string"
    && !signed(block) && !isImagePlaceholder(block.text);
}

function injectCacheControl(body, last, allowMessage, beforeWrite) {
  if (hasCacheControl(body)) return false;
  let tool = null;
  if (Array.isArray(body.tools) && body.tools.length) {
    const candidate = body.tools[body.tools.length - 1];
    if (candidate && typeof candidate === "object") tool = candidate;
  }
  const messageBlock = allowMessage && last && last.role === "user" && Array.isArray(last.content)
    && last.content.length > 0 && last.content.every(plainUserText)
    ? last.content[last.content.length - 1] : null;
  if (!tool && !messageBlock) return false;
  if (!allowWrite(beforeWrite)) return false;
  let injected = false;
  if (tool) { tool.cache_control = { type: "ephemeral" }; injected = true; }
  if (messageBlock) { messageBlock.cache_control = { type: "ephemeral" }; injected = true; }
  return injected;
}

// Bounded scan of ONE writable row for anything that forbids a last-message-only image rewrite.
// `protected`: the row (or a nested tool_result) carries an explicit cache breakpoint, a signature,
// a thinking/redacted_thinking block, or an encrypted/reasoning field. `markers`: any plugin marker
// or locator (existing text `text K` reference, image locator, or a previous prune/truncate marker),
// which a type change could invalidate. JSON object strings (tool args) are decoded under the same
// bound so an escaped locator is still seen. Any hit means: do not rewrite this row.
const ROW_SCAN_NODES = 2048;
function rowBlocked(row, proto, steps) {
  let nodes = ROW_SCAN_NODES;
  const seen = new Set();
  const visit = (value, depth) => {
    if (value === null || typeof value !== "object") return false;
    if (depth > 8 || --nodes < 0 || seen.has(value)) return true;
    seen.add(value);
    if (hasProtectedFields(value)) return true;
    return Object.keys(value).some((key) => {
      if (steps && --steps.left < 0) return true;
      let node = value[key];
      if (typeof node === "string") {
        // Every marker/locator contains "[", which base64 image payloads never do; skip the regex
        // pass over multi-MB image data with one cheap character test first.
        if (node.indexOf("[") !== -1 && hasRewriteMarker(node)) return true;
        const head = node.trimStart();
        if (head[0] === "{" && node.length <= 262144) {
          let parsed;
          try { parsed = JSON.parse(node); } catch (e) { return false; }
          if (parsed && typeof parsed === "object") return visit(parsed, depth + 1);
        }
        return false;
      }
      return visit(node, depth + 1);
    });
  };
  return visit(row, 0);
}

// A request is only passed through untouched when the preflight could not certify it. Narrower
// protection (a message-row breakpoint, a signed block) is handled by leaving exactly the affected
// rows/fields verbatim, so the rest of the history may still prune. Only a top-level breakpoint or
// cached content keeps the whole request as sent.
function wholeProtected(guard) {
  return !!(guard && guard.protected);
}

// The only pass allowed after a KNOWN protection stop: standalone dedupe of duplicate images in the
// current writable message. It never touches history, tool text, truncation or cache boundaries, and
// it bails out when the current row itself is protected or carries a marker (fail-closed).
function imageOnlyPass(body, proto, o, guard, state, ensureSnapshot, imageCache) {
  if (o.imageDedupe === false) return 0;
  // A top-level cache breakpoint may cover the current row too, so a type change there is not
  // provably outside its cached prefix. Keep the whole request as sent (system-local and
  // history-only breakpoints are fine: the narrow pass never touches those rows).
  if (body.cache_control != null) return 0;
  // A verified reference that lands on the current row, or forward onto a later row, may name a slot
  // inside the current message; a type change could renumber or delete it. Skip (fail-closed) rather
  // than risk invalidating a reference the full precheck proved is live.
  if (guard && (guard.referenceFinalRow || guard.referenceForward)) return 0;
  const rows = proto === "responses" ? body.input : proto === "gemini" ? body.contents : body.messages;
  if (!Array.isArray(rows) || !rows.length) return 0;
  // The current row is inside the cached prefix if a breakpoint sits on it or on a later row.
  if (guard && rows.length - 1 <= guard.protectedThroughRow) return 0;
  if (rowBlocked(rows[rows.length - 1], proto, { left: MAX_HISTORY_FIELDS })) return 0;
  const slots = planImages(body, proto, o, state, imageCache);
  return omitDuplicates(slots, ensureSnapshot);
}

export function onRequest(body, ctx) {
  let metricsOn = false;
  let t0 = 0, proto = undefined;
  // Transaction snapshot (P1): a deep copy of the request taken before the first mutating stage.
  // Declared here (not inside the try) so the catch block can restore it too. Null when the copy
  // itself failed — then a failure still passes the request through, but without a restore.
  let snapshot = null;
  let snapshotAttempted = false;
  let snapshotFailed = false;
  try {
    if (!body || !ctx) return;
    // Presets resolve here, before any stage reads an option: `preset: "safe"` fills its
    // values underneath the user's explicit options (see squeeze.presets.js). Any other
    // value leaves `o` exactly as the caller passed it.
    const o = applyPreset(ctx.options || {});
    proto = ctx.protocol;
    // Metrics gates: `metrics` turns on exact before/after wire accounting; `metricsLog` or `debug`
    // emit a single-line JSON summary. The shared snapshot is only updated when one of these is set,
    // so the default hot path records nothing.
    metricsOn = o.metrics === true || o.metricsLog === true || o.debug === true;
    // Start of the observable span. Only read when metricsOn, so the default hot path pays nothing.
    t0 = metricsOn ? nowMs() : 0;
    const rows = proto === "responses" ? body.input : proto === "gemini" ? body.contents
      : proto === "chat" || proto === "anthropic" ? body.messages : null;
    if (!Array.isArray(rows) || !rows.length) return;
    const last = rows[rows.length - 1];
    if (!writable(last, proto)) {
      if (metricsOn) {
        recordMetrics({ protocol: proto, skipReason: "not_writable",
          counts: structuralCounts(rows, proto), timing: { onRequestMs: nowMs() - t0 } });
        if (typeof ctx.report === "function") ctx.report("skipped", 0);
      }
      return;
    }
    // Exact pre-rewrite wire size, only when `metrics` is on. Taken before trim/prune/dedupe mutate
    // the body so the "before" reflects what the client actually sent. Exact bytes are measured only
    // below the size gate (METRICS_EXACT_MAX_BYTES); a larger body reports an estimated 0 and skips
    // the full serialize+UTF-8 pass. With `metrics` off (`metricsLog`/`debug` only) both ends stay 0.
    const metricsOff = o.metrics !== true;
    const metricsWire = (b) => {
      if (metricsOff) return { bytes: 0, estimated: false };
      if (estimateJsonChars(b, METRICS_EXACT_MAX_BYTES) <= METRICS_EXACT_MAX_BYTES) return { bytes: measureWireBytes(b), estimated: false };
      return { bytes: 0, estimated: true };
    };
    const before = metricsWire(body);
    const beforeBytes = before.bytes;
    const bytesEstimated = before.estimated;
    // Structural shape of the request as received (before any in-place rewrite), for the observability
    // line. Counts only; never text. `inputPrune` is filled in below once that stage has run.
    const counts = metricsOn ? structuralCounts(rows, proto) : null;
    // P1 transaction + deadline. The request is snapshotted before the first mutating stage
    // (foldSnapshots / imageOnlyPass); any later failure, deadline, cancellation or history-image
    // budget failure restores it byte-identical via abortRequest() / the catch block below, so a
    // "passthrough" really is the request as the client sent it. The deadline mirrors the async
    // hook's requestDeadline(): min(selfTimeoutMs, gatewayTimeoutMs when the host supplies one),
    // 2500 ms by default. There are no timers here (moejs has none) — the deadline is a wall-clock
    // check between stages and inside the current-row loop, using the same nowMs() source as the
    // metrics timing. A snapshot that cannot be taken (uncloneable body) leaves snapshot null and
    // the request still runs; the restore is then best-effort rather than guaranteed.
    const startMs = nowMs();
    const selfMs = Number(o.selfTimeoutMs);
    const gatewayMs = Number(o.gatewayTimeoutMs);
    const effectiveMs = Math.max(0, Math.min(Number.isFinite(selfMs) ? selfMs : 2500,
      Number.isFinite(gatewayMs) && gatewayMs > 0 ? gatewayMs : Infinity, 0x7fffffff));
    const deadlineMs = startMs + effectiveMs;
    const abortReason = () => (ctx.signal && ctx.signal.aborted ? "cancelled" : "timeout");
    const overdue = () => (ctx.signal && ctx.signal.aborted) || nowMs() >= deadlineMs;
    let preparePruneMs = 0;
    let inputPruneMs = 0;
    // Restore the pre-request body and report a whole-request passthrough. Stages report 0: nothing
    // committed survives a restore. `before`/`counts` describe the request as received.
    const abortRequest = (reason) => {
      if (snapshot) restoreBody(body, snapshot);
      if (metricsOn) {
        const r1 = (x) => Math.round(x * 10) / 10;
        const stages = { historyTrim: 0, historyPrune: 0, historyImages: 0, toolDedupe: 0, truncate: 0,
          imgDedupe: 0, snapshotFold: 0, structuredTrim: 0, inputPrune: 0, slim: 0, egressGate: 0 };
        const timing = { onRequestMs: r1(nowMs() - t0), preparePruneMs: r1(preparePruneMs),
          inputPruneMs: r1(inputPruneMs) };
        // Nothing was rewritten (the snapshot was restored), so the measured saving is 0 —
        // except on an estimated body, where there is no measurement at all and savedBytes is null.
        recordMetrics({ protocol: proto, beforeBytes, afterBytes: beforeBytes, savedBytes: bytesEstimated ? null : 0,
          estimated: bytesEstimated, rewritten: false, skipReason: reason, stages, counts, timing });
        if (o.metricsLog === true || o.debug === true) {
          console.log("squeeze: metrics " + JSON.stringify({ protocol: proto, beforeBytes,
            afterBytes: beforeBytes, savedBytes: bytesEstimated ? null : 0, stages, counts, timing, skipReason: reason,
            ...(bytesEstimated ? { estimated: true } : {}) }));
        }
        if (typeof ctx.report === "function") ctx.report("skipped", 0);
      }
      return body;
    };
    // Everything before this point is read-only. Delay the deep copy until immediately before the
    // first mutating stage, so fail-closed preflight and no-op requests do not pay for a full clone.
    // Returns true only when a restore point exists; false (either clone path failed) makes every
    // write gate veto and aborts the request unchanged (fail-closed).
    const takeSnapshot = () => {
      if (snapshotAttempted) return !snapshotFailed && snapshot !== null;
      snapshotAttempted = true;
      try {
        snapshot = cloneBody(body);
        return snapshot !== null;
      } catch {
        snapshot = null;
        snapshotFailed = true;
        return false;
      }
    };
    if (overdue()) return abortRequest(abortReason());
    // Default-on: this turn's tool text is deduped (content-chunks mode) and old tool results are
    // pruned unless explicitly disabled. Exact dedupe and the line delta share one switch (toolDedupe,
    // default true); lossy truncation has its own opt-in switch (truncateToolText, default off).
    // Enabling one never implies the other.
    const toolDedupe = optedIn(o.toolDedupe);
    const truncate = o.truncateToolText === true; // stays opt-in (default off)
    // toolDedupeMode is a supported, effective option. Default "content-chunks"; `"legacy"` reproduces
    // the pre-chunks exact/greedy path; any other value is treated as content-chunks (fail safe = default).
    const toolDedupeMode = SUPPORTED_DEDUPE_MODES.includes(o.toolDedupeMode) ? o.toolDedupeMode : "content-chunks";
    const opts = {
      toolDelta: toolDedupe,
      dedupeMin: integer(o.dedupeMin, 512, 1, 1000000),
      scanMax: integer(o.scanMax, 8388608, 0, 16777216),
      historyWindowMessages: integer(o.historyWindowMessages, MAX_HISTORY_MESSAGES, 1, MAX_HISTORY_WINDOW_MESSAGES),
      truncateToolAbove: integer(o.truncateToolAbove, 24000, 1, 16777216),
      head: integer(o.head, 9000, 0, 16777216), tail: integer(o.tail, 3000, 0, 16777216),
      trim: o.trim === "smart" || o.smartTrim === true,
      // `trim: "structured"` selects tool-aware distillation for this turn's tool text; it only ever
      // replaces smartTrim/head-tail when the distillation itself is strictly shorter on the wire.
      structuredTrim: o.trim === "structured" || o.structuredTrim === true
    };
    // C is a single transaction: prepare (references + budget) → plan prune → commit. If enablement
    // succeeds but any later stage exhausts the shared budget or cannot verify, the whole request is
    // passed through unchanged — no partial trim, prune, image rewrite or new cache breakpoint. This
    // is now enforced, not just intended: the snapshot above is restored by abortRequest() and by the
    // catch block, so a throw after the first mutation cannot leave a half-rewritten request behind.
    // This applies only when prune is on; with prune off the guard is null and the path below is exactly
    // v0.3.1. The one exception is a prune-enabled request whose last row is not writable (e.g. an
    // assistant prefill): there is nothing to prune and no shared state, so it stays fully compatible.
    const pruneValue = resolveHistoryPrune(o.historyPrune);
    const pruneOn = pruneEnabled(pruneValue, proto);
    // Pre-send egress gate (squeeze.egress.js): compare the projected context
    // against the window-anchored line BEFORE the first mutation, and when it
    // crosses, hand preparePrune a gate-adjusted trigger/target so the existing
    // historyPrune pass compacts toward the 0.2 x window retained tail instead
    // of waiting for its fixed 200k tool-text trigger. The gate is off by
    // default (no provider usage is visible to this plugin, so it runs
    // unanchored on the measured request size — see squeeze.egress.js), and
    // inert when historyPrune is off: there is no compaction to run harder.
    // Any measurement failure leaves the gate unfired and the fixed trigger
    // in force; the gate never drops or re-runs a request.
    let egressGate = { enabled: false, fired: false };
    let effectivePruneValue = pruneValue;
    // egressGate is opt-in because the host normally supplies no provider usage anchor. Do not
    // collect the full tool-text inventory when the gate is disabled: the fixed historyPrune path
    // performs its own later scan, and this measurement cannot change the result.
    const egressEnabled = resolveEgressOptions(o.egressGate).enabled;
    if (pruneOn && egressEnabled) {
      try {
        // Units (see squeeze.egress.js): the gate is specified in chars throughout.
        // estimateJsonChars counts UTF-16 length (chars); collectResults reports the
        // tool-result text in BOTH units — totalChars for the gate's retain conversion,
        // totalBytes for the conversion back to planPrune's byte-denominated
        // trigger/target at the boundary. Never pass bytes where chars are expected.
        const measured = estimateJsonChars(body, 64 * 1024 * 1024);
        let toolTextChars = null;
        let toolTextBytes = null;
        try {
          let spendLeft = 16 * 1024 * 1024;
          const spend = (n) => { if ((spendLeft -= n) < 0) throw new Error("egress-measure-budget"); };
          const toolStats = collectResults(rows, proto, spend);
          toolTextChars = toolStats.totalChars;
          toolTextBytes = toolStats.totalBytes;
        } catch { toolTextChars = null; toolTextBytes = null; }
        const hostTokens = typeof ctx.lastPromptTokens === "number"
          && Number.isFinite(ctx.lastPromptTokens) && ctx.lastPromptTokens > 0 ? ctx.lastPromptTokens : null;
        egressGate = evaluateEgressGate({ measuredChars: measured, toolTextChars,
          toolTextBytes, lastPromptTokens: hostTokens, options: o.egressGate });
        if (egressGate.fired) effectivePruneValue = gatePruneValue(pruneValue, egressGate);
      } catch { egressGate = { enabled: false, fired: false }; }
    }
    // One content-fact cache per request: prune preflight, history-image replacement and the
    // duplicate-image planner all receive the same bounded descriptor map, so repeated identical
    // images are validated once without changing any budget charge.
    const imageCache = createImageDescriptorCache();
    let guard = null;
    if (pruneOn) {
      // preparePrune completes its reference and budget checks regardless of where a protected field
      // sits, so `guard.protected` is order-independent. Any unsafe/unknown reference or an exhausted
      // budget still throws PRUNE_PASS and passes the whole request through unchanged.
      const p0 = metricsOn ? nowMs() : 0;
      guard = preparePrune(body, proto, effectivePruneValue, o, imageCache);
      if (metricsOn) preparePruneMs = nowMs() - p0;
    }
    if (overdue()) return abortRequest(abortReason());
    // Only a top-level breakpoint or cached content keeps the whole request as sent. Any other
    // protection handled by the preflight is narrower and leaves just the affected rows/fields verbatim.
    // Handle it before the recall pre-scan and history-label build: a protected request never uses
    // either, so neither should walk or hash the body. The narrow image pass is unchanged.
    if (wholeProtected(guard)) {
      // The whole request stays as sent, so the narrow image pass is a transaction of its own: if it
      // too runs out of budget it commits nothing at all.
      const imgDedupe = imageOnlyPass(body, proto, o, guard, { failed: false }, takeSnapshot, imageCache);
      if (snapshotFailed) return abortRequest("error");
      if (o.debug) console.log("squeeze: " + proto + " protected=historyPrune image-only dedupe=" + imgDedupe);
      if (metricsOn) {
        const after = (!bytesEstimated && imgDedupe > 0) ? metricsWire(body) : before;
        const afterBytes = after.bytes;
        const estimated = bytesEstimated || after.estimated;
        // No measured saving on an estimated body: null, never a stage-hit count.
        const saved = estimated ? null : Math.max(0, beforeBytes - afterBytes);
        recordMetrics({ protocol: proto, beforeBytes, afterBytes, savedBytes: saved, estimated,
          skipReason: "protected", rewritten: imgDedupe > 0, stages: { imgDedupe },
          counts, timing: { onRequestMs: nowMs() - t0, preparePruneMs, inputPruneMs: 0 } });
        if (typeof ctx.report === "function") {
          ctx.report(imgDedupe > 0 ? "ready" : "skipped", Math.min(32768, Math.max(0, Math.round(saved ?? 0))));
        }
      }
      return body;
    }
    // Reversible pruning: enumerate the originals this request may destroy, BEFORE the first
    // mutation (foldSnapshots below). The walk is read-only; the map lets each stage attach the
    // label the hook logged for the exact field it replaces. Skipped entirely when recall is off.
    // The middleware keeps entries lazy: only fields a stage actually rewrites (or compares for
    // the slim re-read proof) pay the O(text) recall hash; the hook/CLI default stays eager.
    let recallMap = null;
    let jointPruneCandidates = null;
    if (resolveRecallOptions(o.recall).enabled) {
      try {
        recallMap = buildRecallMap(collectRecallEntries(body, proto, { recall: o.recall, lazyLabels: true }), { lazyLabels: true });
      } catch { recallMap = null; }
      if (guard) guard.recallMap = recallMap;
    }
    const trimResolved = resolveHistoryTrimOptions(resolveHistoryTrim(o.historyTrim), proto);
    const jointCacheAlign = !!(trimResolved && trimResolved.cacheAlign && pruneOn);
    const reservedPruneFields = new WeakMap();
    if (jointCacheAlign && !wholeProtected(guard)) {
      const rowsForPrune = proto === "responses" ? body.input : proto === "gemini" ? body.contents : body.messages;
      jointPruneCandidates = planPruneCandidatesStrict(rowsForPrune, proto, guard);
      for (const entry of jointPruneCandidates) {
        let keys = reservedPruneFields.get(entry.obj);
        if (!keys) reservedPruneFields.set(entry.obj, (keys = new Set()));
        keys.add(entry.key);
      }
    }
    const slimOpts = resolveSlimOptions(o.slimOnArrival, trimResolved ? trimResolved.maxToolLength : 2000);
    // In-place slimming on arrival (squeeze.slim.js): the history labels are the re-read
    // proof — a current-turn field whose recall label already appears in history is content
    // the model has seen in full, so it may be head-cut on arrival; a first sighting is the
    // working set and stays whole until the next turn's historyTrim. Built from the pristine
    // body, before the first mutation below. Inert without a recall map: no labels, no proof,
    // no recovery path. The placeholder head follows historyTrim's effective maxToolLength,
    // so a slimmed re-read is byte-identical to what historyTrim will produce for the same
    // field next turn (default head mode): slimming adds no prefix-cache invalidation of its
    // own. Under preset:"safe" slimOnArrival resolves to false (see squeeze.presets.js).
    // Only build the history label set when every gate needs it AND the current row has a
    // potential slim candidate; otherwise no field could ever ask whether its label is in history.
    let historyLabels = null;
    if (recallMap && toolDedupe && slimOpts) {
      const slimRows = proto === "responses" ? body.input : proto === "gemini" ? body.contents : body.messages;
      const facets = slimCandidateFacets(slimRows, proto, recallMap, slimOpts.minChars);
      if (facets.size) historyLabels = buildHistoryLabels(slimRows, proto, recallMap, facets);
    }
    // Proven re-read rows whose arrival-slim placeholder must be reproduced by cache-aligned
    // historyTrim regardless of snapshotFold/historyPrune presence. Computed after foldSnapshots/
    // inputPrune so the prior-turn dedupe replay sees the same history text mutations; recallMap
    // still resolves each original field's label/text by object identity.
    let slimReproRows = null;
    // Fold stale same-target snapshots in place first, so trim and prune below see the reduced
    // history bytes, and pin the row each marker points at so they keep it. foldSnapshots calls
    // takeSnapshot only after it has a concrete write plan.
    const folded = foldSnapshots(body, proto, o, guard, recallMap, takeSnapshot,
      jointCacheAlign ? reservedPruneFields : null);
    if (snapshotFailed) return abortRequest("error");
    if (overdue()) return abortRequest(abortReason());
    // Protect every field/row a live in-request reference still needs so neither trim nor prune changes
    // what the reference points at. Trim rewrites a copy-on-write body; prune works on its rows.
    let trimmed, request = body, pruned = [], structured = false;
    // Tool-call input pruning runs before structured/trim/planPrune so it can pin superseding
    // Read/Write evidence rows in `guard` before downstream stages consider rewriting them.
    const ip0 = metricsOn ? nowMs() : 0;
    const inputPruned = pruneToolInputs(request, proto, o, guard, recallMap, takeSnapshot);
    inputPruneMs = metricsOn ? nowMs() - ip0 : 0;
    if (snapshotFailed) return abortRequest("error");
    if (overdue()) return abortRequest(abortReason());
    if (trimResolved && trimResolved.cacheAlign && toolDedupe && slimOpts && recallMap) {
      const reproRows = proto === "responses" ? body.input : proto === "gemini" ? body.contents : body.messages;
      slimReproRows = arrivalSlimReproRows(body, reproRows, proto, recallMap, slimOpts, trimResolved,
        guard, opts.dedupeMin);
    }
    // Tool-aware structured distillation runs on genuinely old history only (strictly before the
    // latest complete turn), never on the current turn or the guarded reference rows. It is a
    // separate opt-in: with `structuredTrim` absent the request path is exactly the 0.4.3 one.
    if (o.structuredTrim === true) {
      const distilled = structuredTrimHistory(request, proto, o, guard, recallMap);
      if (distilled) {
        if (!takeSnapshot()) return abortRequest("error");
        request = distilled;
        if (proto === "responses") body.input = distilled.input;
        else if (proto === "gemini") body.contents = distilled.contents;
        else body.messages = distilled.messages;
        structured = true;
      }
    }
    if (overdue()) return abortRequest(abortReason());
    if (pruneOn) {
      const trimCacheAligned = !!(trimResolved && trimResolved.cacheAlign);
      if (trimCacheAligned) {
        const currentRows = proto === "responses" ? body.input : proto === "gemini" ? body.contents : body.messages;
        // Earlier copy-on-write stages may replace a candidate field. Retain only candidates whose
        // exact original owner and text are still present; never apply a stale marker elsewhere.
        const candidates = (jointPruneCandidates || []).filter((entry) => {
          const root = currentRows[entry.row];
          const pending = [root];
          let left = 65536;
          while (pending.length && --left >= 0) {
            const cur = pending.pop();
            if (cur === entry.obj) return cur[entry.key] === entry.text;
            if (!cur || typeof cur !== "object") continue;
            for (const key of Object.keys(cur)) {
              const value = cur[key];
              if (value && typeof value === "object") pending.push(value);
            }
          }
          return false;
        });
        const prunePlan = { entries: candidates, applied: 0 };
        trimmed = historyTrim(body, proto, resolveHistoryTrim(o.historyTrim), guard,
          recallMap, slimReproRows, prunePlan);
        pruned = { length: prunePlan.applied };
      } else {
        trimmed = historyTrim(body, proto, resolveHistoryTrim(o.historyTrim), guard, recallMap, slimReproRows);
        request = trimmed || body;
        const requestRows = proto === "responses" ? request.input : proto === "gemini" ? request.contents : request.messages;
        const trimMakesPruneImpossible = trimResolved && trimResolved.truncationMode !== "structured"
          && trimResolved.maxToolLength + 1024 < guard.min;
        pruned = trimMakesPruneImpossible ? [] : planPrune(requestRows, proto, guard);
        if (pruned.length && !takeSnapshot()) return abortRequest("error");
        for (const entry of pruned) entry.obj[entry.key] = entry.marker;
      }
      request = trimmed || body;
    } else {
      trimmed = historyTrim(body, proto, resolveHistoryTrim(o.historyTrim), null, recallMap, slimReproRows);
    }
    // historyTrim is copy-on-write. Publish its new protocol array only after the transaction
    // snapshot exists, regardless of whether historyPrune is enabled.
    if (trimmed && !takeSnapshot()) return abortRequest("error");
    if (overdue()) return abortRequest(abortReason());
    let workRows = proto === "responses" ? request.input : proto === "gemini" ? request.contents : request.messages;
    if (trimmed) {
      // Publish the trim rewrite now so later stages and the final return see the same arrays.
      if (proto === "responses") body.input = (workRows = trimmed.input);
      else if (proto === "gemini") body.contents = (workRows = trimmed.contents);
      else body.messages = (workRows = trimmed.messages);
      request = body;
    }
    // Build text locators against the same block order the provider will receive. The history pass and
    // the current row's duplicate-image pass share one verdict object: if certifying the history runs
    // out of budget, the history rewrite is skipped AND the current row's planned omissions are
    // dropped, so the request keeps every image it was sent with instead of losing just the newest one.
    const images = { failed: false };
    const historyImages = replaceHistoryImages(request, proto, o, guard, images, takeSnapshot, imageCache);
    if (snapshotFailed) return abortRequest("error");
    // images.failed is the node-budget verdict (a history too large to certify), not a scanMax
    // exhaustion: it is set before the loop, so no image was replaced, and the shared verdict
    // already drops the current row's planned omissions below (planImages reads it). A scanMax
    // exhaustion is a designed one-shot cap — the pass stops where it is and keeps what it
    // replaced — not a transaction failure, so there is no whole-request abort here.
    if (overdue()) return abortRequest(abortReason());
    let index, deduped = 0, truncated = 0, imgDeduped = 0, slimmed = 0;
    const work = { left: Math.min(opts.scanMax, MAX_DIFF_WORK), exactLeft: opts.scanMax,
      hunkLeft: Math.min(opts.scanMax, MAX_DIFF_WORK), hunkTriesLeft: MAX_HUNK_TRIES };
    if (toolDedupe && !truncate && toolDedupeMode === "content-chunks") opts.chunks = new ChunkSearch(opts.scanMax);
    const currentRow = workRows.length - 1;
    const protectedCurrent = guard ? currentProtectedScope(guard, workRows[currentRow]) : null;
    // The tool name of the current row depends only on workRows/proto/currentRow, which are fixed
    // for this pass; resolve the lookback once and reuse it across fields (recall token, slim,
    // structured distillation) instead of walking the preceding rows per field.
    let currentToolResolved = false;
    let currentToolValue;
    const currentTool = () => {
      if (!currentToolResolved) {
        currentToolResolved = true;
        currentToolValue = currentToolName(workRows, proto, currentRow);
      }
      return currentToolValue;
    };
    // Reversible pruning for the current row's opt-in truncation (truncateToolText): append the
    // recall token for the original, when the pre-pass logged this exact field. If the token
    // would erase the saving, keep the bare cut. The dedupe path above needs no token: its
    // replacement references the original, which stays in the request.
    const recallSuffixed = (obj, key, text, cut) => {
      if (!cut || cut === text || !recallMap) return cut;
      const token = recallTokenForField(recallMap, obj, key, text, { tool: currentTool() });
      if (!token) return cut;
      const withToken = cut + token;
      return wireShorter(withToken, text) ? withToken : cut;
    };
    visitText(workRows[currentRow], proto, { left: MAX_HISTORY_FIELDS }, (obj, key, tool) => {
      // The deadline cannot stop the walk itself (visitText ignores callback returns), but it can
      // skip the expensive per-field work: once overdue, every remaining field is left verbatim
      // and the boundary check below aborts the request. The walk over one row is bounded by
      // MAX_HISTORY_FIELDS, so this cannot block the gateway on its own.
      if (overdue()) return;
      if (!tool) return;
      // A current-turn field that carries a reference (or is a referenced source) is left verbatim, so
      // this turn's truncation/dedupe cannot delete the carrier or the text it points at (R4).
      if (guard && (guard.pinnedRows.has(currentRow) || guard.textSourceRows.has(currentRow))) return;
      // A current-turn field carrying an unparseable reserved-keyword fragment or lossy marker is left
      // verbatim too (field-level pin), without blocking trim/dedupe of any sibling field.
      if (guard && isPinnedField(guard, obj, key)) return;
      // The current row is inside the cached prefix a message-row breakpoint protects, or the field
      // (or any parent container: Anthropic tool_result block, Responses output item, Gemini
      // functionResponse part/row) is a guarded protected object: leave it byte-identical.
      if (guard && (currentRow <= guard.protectedThroughRow || isProtectedObj(guard, obj)
          || protectedCurrent === PROTECTED_SCOPE_ALL
          || (protectedCurrent && protectedCurrent.has(obj)))) return;
      const text = obj[key];
      // Entity-label staleness (squeeze.stale.js): the field's entity is the
      // facet of its recall label, so it agrees with the log's vocabulary and
      // with the entities historyIndex attached to the history fields. A field
      // the enumerator never logged has no entity and dedupes exactly as
      // before; only the facet is read here, never the content hash.
      const fieldFacet = recallMap ? recallFacetFor(recallMap, obj, key) : null;
      const entityKey = fieldFacet;
      if (toolDedupe && text.length >= opts.dedupeMin) {
        if (!index) index = historyIndex(workRows, proto, opts, recallMap);
        // Field-local proof ONLY when F can actually run (chunks + exact content-chunks mode). Legacy
        // dedupe fields allocate nothing and skip the proof path entirely (F-off adds no work).
        const proof = opts.chunks && toolDedupeMode === "content-chunks" ? {} : null;
        const replacement = delta(text, index, opts, work, proof, entityKey);
        if (replacement !== null && ((proof && proof.proven === true && proof.out === replacement) ? true : byteSavings(replacement, text))) {
          if (!takeSnapshot()) return;
          obj[key] = replacement;
          deduped++;
          return;
        }
      }
      // In-place slimming on arrival (squeeze.slim.js): only when dedupe produced no
      // replacement, and only inside the current-turn dedupe family — toolDedupe is the
      // family master switch (toolDedupe:false leaves the current turn verbatim, as the
      // capability matrix pins), so slimOnArrival is a sub-switch of it and has no effect
      // when toolDedupe is off. An exact dedupe collapse ("[identical to ...]") is
      // strictly shorter than the slim placeholder and keeps the content in-request via
      // the reference, so dedupe wins when it applies; slimming fires for the re-reads
      // dedupe cannot collapse (history already trimmed/folded, no exact/line match).
      // A first sighting is the working set and is left whole until compaction.
      // Returns before truncate so a slimmed field is never re-processed in this pass.
      // Inert without a recall map (no label, no proof of a prior sighting, no recovery).
      if (toolDedupe && slimOpts && recallMap && fieldFacet && historyLabels && historyLabels.size
          && isSlimTextCandidate(text, slimOpts.minChars)) {
        // Resolve the lazy label only after the cheap shape/facet gates: a field that cannot
        // slim never pays the content hash just to prove it.
        const label = recallLabelFor(recallMap, obj, key);
        if (label && isSlimEligible(text, label, historyLabels, slimOpts.minChars)) {
          const cut = slimField(text, slimOpts.headChars, currentTool(),
            { map: recallMap, obj, key });
          if (cut && cut !== text && wireShorter(cut, text)) { if (!takeSnapshot()) return; obj[key] = cut; slimmed++; return; }
        }
      }
      if (truncate && text.length > opts.truncateToolAbove) {
        // trim:"structured" 先做工具感知蒸馏；只有它确实让线上更短时才采用，否则照旧回退
        // smartTrim / 普通 head-tail（结构化 JSON 不进入有损 smartTrim）。
        if (opts.structuredTrim) {
          // The turn's truncation threshold is also the distillation floor: only text the caller
          // already wanted cut is considered, so `truncateToolAbove` keeps its meaning.
          const di = distillToolOutput(text, currentTool(),
            { ...opts, minBytes: 0 });
          if (di !== null) { if (!takeSnapshot()) return; obj[key] = recallSuffixed(obj, key, text, di); truncated++; return; }
        }
        // smartTrim 有损且 opt-in；structured JSON 保持结构，走无损首尾截断。smartTrim 内部已保证
        // 只在确实比原文更短、且不比普通 head-tail 更大时才用诊断版，否则回退 head-tail。
        if (opts.trim && !looksStructured(text)) {
          const replacement = smartTrim(text, opts);
          if (replacement !== null) { if (!takeSnapshot()) return; obj[key] = recallSuffixed(obj, key, text, replacement); truncated++; }
        } else {
          // 普通 head-tail：首尾在 out 与原文中逐字相同，JSON 字节相消；只比较被删中段与标记，
          // 不受 head/tail 体量与 BYTE_SCAN_LIMIT 影响（否则 head+tail>1M 时会被误判为不省）。
          const t = truncateText(text, opts);
          if (t !== null && truncateBeneficial(text, t)) { if (!takeSnapshot()) return; obj[key] = recallSuffixed(obj, key, text, t.out); truncated++; }
        }
      }
    });
    // The current row is inside the cached prefix when a breakpoint sits on it or on a later row;
    // then this turn's duplicate-image omission is skipped so the prefix stays byte-identical.
    if (snapshotFailed) return abortRequest("error");
    if (overdue()) return abortRequest(abortReason());
    if (o.imageDedupe !== false && !(guard && currentRow <= guard.protectedThroughRow)) {
      imgDeduped = omitDuplicates(planImages(request, proto, o, images, imageCache), takeSnapshot);
      if (snapshotFailed) return abortRequest("error");
    }
    // Adding a breakpoint after changing history would mark a different prefix for caching. Both
    // history-image omission (historyImages) and historyTrim rewrites change the history prefix, so
    // skip the WHOLE injection (tool breakpoint included), not just the message one. Only an explicit
    // "auto" injects breakpoints: missing options and every other value leave the client's own
    // markers exactly as sent, so installing the plugin never changes cache boundaries on its own.
    // Adding a breakpoint after a real history rewrite would mark a different prefix for caching.
    let cacheInjected = false;
    if (snapshotFailed) return abortRequest("error");
    if (overdue()) return abortRequest(abortReason());
    if (!historyImages && !trimmed && !folded && !structured && !inputPruned && !pruned.length && !(guard && guard.hasReference) && proto === "anthropic" && o.cacheControl === "auto") {
      cacheInjected = injectCacheControl(request, workRows[workRows.length - 1], deduped + truncated + imgDeduped + slimmed === 0, takeSnapshot);
      if (snapshotFailed) return abortRequest("error");
    }
    // 历史截断可能替换了某些条目/块，把它们写回入参的数组；未改动时 rows、request 与 body 同源，
    // 此赋值是幂等的（无改写）。全部逻辑都作用在 request/workRows 上，最后只需回写一次。
    if (o.debug) console.log("squeeze: " + proto + " dedupe=" + deduped + " truncate=" + truncated
      + " slim=" + slimmed + " imgDedupe=" + imgDeduped + " historyImages=" + historyImages + " historyTrim=" + (trimmed ? 1 : 0)
      + " snapshotFold=" + folded + " structured=" + (structured ? 1 : 0) + " inputPrune=" + inputPruned
      + " historyPrune=" + pruned.length
      + " egressGate=" + (egressGate.fired ? 1 : 0)
      + " rows=" + workRows.length + " protectedThrough=" + (guard ? guard.protectedThroughRow : -1)
      + " tailBypass=" + (guard && guard.tailBypassed ? 1 : 0)
      + " hasRef=" + (guard && guard.hasReference ? 1 : 0));
    if (o.debug && opts.chunks) console.log("squeeze: chunks " + JSON.stringify({ ...opts.chunks.used,
      stopped: opts.chunks.stopped, accepted: opts.chunks.accepted, builtFields: opts.chunks.builtFields }));
    if (metricsOn) {
      const stageHits = deduped + truncated + slimmed + imgDeduped + pruned.length + folded + inputPruned
        + (structured ? 1 : 0) + (historyImages ? 1 : 0) + (trimmed ? 1 : 0);
      const after = (!bytesEstimated && (stageHits > 0 || cacheInjected)) ? metricsWire(body) : before;
      const afterBytes = after.bytes;
      const estimated = bytesEstimated || after.estimated;
      // Exact (bytes) only when `metrics` measured both ends below the size gate. An estimated
      // (large) body has no measured saving, so saved is null — never a stage-hit count: the old
      // code wrote Math.max(0, stageHits) here, a small integer that was then aggregated and
      // reported as bytes, which is why estimated totals were unreliable. `metricsLog`/`debug`
      // stay cheap and never touch a second full body.
      const saved = (!metricsOff && !estimated)
        ? Math.max(0, beforeBytes - afterBytes)
        : null;
      const written = stageHits > 0;
      const skipReason = written ? "none" : "no_savings";
      const stages = {
        historyTrim: trimmed ? 1 : 0,
        historyPrune: pruned.length,
        historyImages: historyImages ? 1 : 0,
        toolDedupe: deduped,
        truncate: truncated,
        imgDedupe: imgDeduped,
        snapshotFold: folded,
        structuredTrim: structured ? 1 : 0,
        inputPrune: inputPruned,
        slim: slimmed,
        egressGate: egressGate.fired ? 1 : 0,
      };
      // Structural counts (inputPrune now known) and the wall-clock spans captured above, rounded to
      // 0.1 ms so the line stays compact.
      counts.inputPrune = inputPruned;
      const r1 = (x) => Math.round(x * 10) / 10;
      const timing = { onRequestMs: r1(nowMs() - t0), preparePruneMs: r1(preparePruneMs), inputPruneMs: r1(inputPruneMs) };
      recordMetrics({ protocol: proto, beforeBytes, afterBytes, savedBytes: saved, rewritten: written,
        skipReason, stages, estimated, counts, timing });
      if (o.metricsLog === true || o.debug === true) {
        // 单行 JSON 摘要：仅协议、字节量或估计值、消息/工具调用/结果计数、preparePrune/inputPrune/整体
        // onRequest 耗时、阶段计数与跳过原因；绝不含用户文本、工具参数/结果或密钥。
        console.log("squeeze: metrics " + JSON.stringify({ protocol: proto, beforeBytes, afterBytes, savedBytes: saved,
          stages, counts, timing, skipReason, ...(estimated ? { estimated: true } : {}) }));
      }
      if (typeof ctx.report === "function") {
        // Status is whether the request was rewritten (same convention as the image-only
        // path below); the byte count is the measured saving, or 0 when unmeasured.
        ctx.report(written ? "ready" : "skipped", Math.min(32768, Math.max(0, Math.round(saved ?? 0))));
      }
    }
    return body;
  } catch (e) {
    // A throw after the first mutation must not leave a half-rewritten request behind: restore the
    // snapshot taken before the first mutating stage, so the gateway sees the request as sent.
    if (snapshot) restoreBody(body, snapshot);
    console.log("squeeze: " + (e && e.message ? e.message : String(e)));
    if (metricsOn) {
      const reason = e && e.code === PRUNE_PASS ? "prune_pass" : "error";
      const timing = proto ? { onRequestMs: nowMs() - t0 } : undefined;
      recordMetrics({ protocol: proto, skipReason: reason, ...(timing ? { timing } : {}) });
      // Also emit the single-line summary for a pass-through so the reason is visible without a
      // snapshot scrape. It carries only protocol + skipReason (+ whole-request timing) — never any
      // user text, tool argument, tool result or secret.
      const co = ctx && ctx.options;
      if (co && (co.metricsLog === true || co.debug === true)) {
        console.log("squeeze: metrics " + JSON.stringify({ protocol: proto, skipReason: reason,
          ...(timing ? { timing } : {}) }));
      }
      if (typeof ctx.report === "function") ctx.report("skipped", 0);
    }
  }
}
