// 历史工具结果截断（historyTrim）：把「已读历史」里超过 maxToolLength 的工具结果在词边界处截短。
//
// 移植自 @magpie-community/middleware-history-trim 0.2.0 的「工具结果按长度截断」这一子集
// （history-trim.middleware.js）。只保留该步；空白折叠、系统提示去重、相邻重复消息删除，以及
// body.system / OpenAI Responses / Gemini 的 opt-in 扩展均不纳入。下列截断函数（词边界回退、
// 代理对保护、head / head-tail 两种模式）逐字对应参考实现，以保持相同输入产生相同输出字节。
// 字符串型工具结果与之逐字节相同；数组型结果（anthropic tool_result.content、responses output
// 数组）改为「逐个文本块原地截断、绝不删块」——单文本块数组仍与参考实现一致；多文本块时参考
// 实现会丢弃中段块，这里刻意保留块数与下标（见 cutTextParts），以满足「只替换字段、不改索引」。
//
// 参考实现为 MIT 许可，复制部分保留其版权与许可声明：
//
//   MIT License
//
//   Copyright (c) 2026 diegosouzapw, OmniRoute contributors
//     (the lite engine this middleware is ported from: https://github.com/cheaper-inference/OmniRoute)
//   Copyright (c) 2026 manjughosa
//     (the magpie gateway middleware port)
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// 配置合同（ctx.options.historyTrim，直接调用 historyTrim 时）：
//   false / 缺省  关闭，历史字节完全不动，保持旧行为。
//   true                  开启，取默认项。
// 注意：网关入口（squeeze.middleware.js onRequest）把缺省解析为开启（试用默认，
// 见 resolveHistoryTrim，与 historyPrune 的默认开启方式相同）；直接调用本函数时
// 缺省仍为关闭，单元测试按函数合同断言。
//   {
//     maxToolLength: 2000,               // 256..1000000 之外或非数字回退 2000
//     truncationMode: "head",            // 默认 "head"；"head-tail" 保留 65% 头 + 35% 尾
//     foldBlankLines: false,             // 默认关；独立开关，见下
//     protocols: ["anthropic", "chat", "responses", "gemini"], // 缺省时处理四种协议
//     cacheAlign: false,                 // 默认关（保持即时截断）；仅 true 启用批次对齐
//     batchBytes: 100000                 // cacheAlign 开启时的批次阈值：正整数，上限 16MiB；
//                                        // 缺失/无效值回退 100000，超过上限钳到上限
//   }
//
// 原 history-trim 的 preserveSystemPrompt / preserveToolErrors 默认即为我们的固定行为。
// 迁移启用了 trimResponses、关闭了 trimGemini 的配置时，protocols 须排除 "gemini"。
//
// 边界（与任务要求一致）：
//   - 只作用于历史：最后一条 assistant/model 条目及其之前；当前轮（最后模型条目之后，含并行工具
//     结果）一律不动。
//   - 不碰有签名的条目/块（thought / thoughtSignature / signature 等）。
//   - 不碰带显式缓存的请求：body 顶层、system/tools、消息或块（含 tool_result 内层）出现
//     cache_control 时整体跳过——改写历史会改变已缓存前缀。
//   - 不碰错误输出：Anthropic is_error===true 的 tool_result、Gemini 经共享
//     geminiEnvelopeFailed() 判定为失败的 functionResponse 原样保留（无论截断模式）。
//   - 空行折叠（foldBlankLines，opt-in）只折叠「历史纯文本消息」：system / developer 消息、工具
//     结果（tool / function_call_output / functionResponse）、代码围栏（``` / ~~~）内的文本，以及
//     本插件的 delta / 图片定位标记一律不碰。
//
// 只替换文本字段，不改数组索引、块数或顺序，因此 squeeze 的工具文本 delta 引用（消息号/文本序号）
// 与图片定位（消息号/内容块路径）保持有效。历史文本应先经本步处理，再构建去重索引。
//
// 返回：无改写返回 undefined（网关不重复序列化整包）；有改写返回新的 body（浅拷贝 + 被替换的数组
// 与条目，未改动的条目保持同一引用）。
// 第四个参数 guard（仅 historyPrune 开启时传入）标明仍被活动引用需要的行：这些行整条不改，
// 其余行与 0.3.1 单独开启时完全相同。

import { distillToolOutput } from "./squeeze.structured.js";
import { recallTokenForField } from "./squeeze.recall.js";
import { hasRewriteMarker } from "./squeeze.chunks.js";
import { utf8Bytes, geminiEnvelopeFailed } from "./squeeze.text.js";

const DEFAULT_MAX_TOOL_LENGTH = 2000;
const MIN_MAX_TOOL_LENGTH = 256;
const MAX_MAX_TOOL_LENGTH = 1000000;
const TOOL_TRUNCATION_LOOKBACK = 80;
const HEAD_RATIO = 0.65;
const TRUNCATION_SUFFIX = "\n...[truncated]";
const MAX_BLOCKS = 256;
// Cache-aligned historyTrim (opt-in): accumulate actual JSON-wire savings in age order and commit
// only complete batches; leave the trailing incomplete batch original. The default stays
// immediate trimming (cacheAlign:false) so existing byte output is unchanged.
const DEFAULT_ALIGN_BATCH_BYTES = 100000;
const MAX_ALIGN_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_ALIGN_SCAN_CHARS = 16 * 1024 * 1024;
// A field already carrying this plugin's truncation marker and a recall token is a finished stub:
// cutting it again would lose the token (and could churn bytes on later passes).
const OWN_STUB_TOKEN_RE = / \[recall: [A-Za-z0-9._\-/:]+#[0-9a-f]{16}\]$/;
// Structured JSON distillation keeps the document valid JSON with inline completion markers for
// omitted array items / deep objects. hasRewriteMarker deliberately stays unchanged (it also gates
// unrelated safety decisions); these anchored, context-aware recognisers are local to cutText so a
// finished structured JSON stub is idempotent with or without a recall token, without mistaking
// arbitrary user prose/JSON that merely mentions a marker for a plugin stub.
const STRUCTURED_JSON_ITEMS_RE = /^\.\.\.\[([1-9]\d*) more items omitted\]\.\.\.$/;
const STRUCTURED_JSON_DEPTH_RE = /^\.\.\.\[object omitted at depth ([1-9]\d*)\]\.\.\.$/;
// Rows/items named by a live in-request reference when historyPrune shares its preflight.
const NO_KEEP = { has: () => false, isProtected: () => false };

// Build the keep checker from the prune preflight guard (only present when historyPrune is on).
// The guard pins at two granularities, and historyTrim must honour both:
//   - pinnedFields: one field of one object carries a lossy marker or an unparseable reserved
//     fragment — that field stays verbatim, sibling fields in the same row still trim.
//     has(obj, key) answers the field question; has(obj) with no key is the whole-object
//     question (any pinned field on it, or the object itself protected).
//   - protectedObjs: objects carrying signed/thinking/reasoning/cache metadata — never rewritten.
// Without this wiring the keep parameter was dead (always NO_KEEP): a field the preflight had
// pinned verbatim could still be truncated by historyTrim, destroying the marker the pin
// protected. With prune off there is no guard and the behaviour is unchanged.
function keepFromGuard(guard) {
  if (!guard) return NO_KEEP;
  return {
    has(obj, key) {
      if (!obj || typeof obj !== "object") return false;
      if (guard.protectedObjs && guard.protectedObjs.has(obj)) return true;
      if (!guard.pinnedFields) return false;
      const set = guard.pinnedFields.get(obj);
      if (!set) return false;
      return key === undefined ? true : set.has(key);
    },
    isProtected(obj) {
      return !!obj && typeof obj === "object"
        && !!guard.protectedObjs && guard.protectedObjs.has(obj);
    },
  };
}

function resolveMaxToolLength(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_TOOL_LENGTH;
  const n = Math.floor(value);
  if (n < MIN_MAX_TOOL_LENGTH || n > MAX_MAX_TOOL_LENGTH) return DEFAULT_MAX_TOOL_LENGTH;
  return n;
}

function resolveAlignBatchBytes(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return DEFAULT_ALIGN_BATCH_BYTES;
  }
  return Math.min(value, MAX_ALIGN_BATCH_BYTES);
}

// false / 缺省 -> null（关闭）；true -> 默认；对象 -> 检查协议范围并读取自定义选项。
// Exported for the arrival-slimming stage (squeeze.slim.js), which defaults its
// placeholder head to historyTrim's effective maxToolLength so a slimmed re-read
// is byte-identical to what historyTrim produces for the same field next turn.
export function resolveOptions(raw, proto) {
  if (!raw) return null;
  const o = raw === true ? {} : (typeof raw === "object" ? raw : null);
  if (!o) return null;
  const protocols = o.protocols;
  if (protocols !== undefined && !(Array.isArray(protocols) && protocols.includes(proto))) return null;
  return {
    maxToolLength: resolveMaxToolLength(o.maxToolLength),
    // "structured" runs the tool-aware distillation engine; it falls back to "head" when the
    // distillation would not shrink the wire (see cutText).
    truncationMode: o.truncationMode === "head-tail" ? "head-tail"
      : o.truncationMode === "structured" ? "structured" : "head",
    foldBlankLines: o.foldBlankLines === true,
    // Strict opt-in: only boolean true enables aligned batches; absent/false/typos keep the
    // default immediate path byte-identical.
    cacheAlign: o.cacheAlign === true,
    batchBytes: resolveAlignBatchBytes(o.batchBytes),
  };
}

// ---------------------------------------------------------------------------
// 词边界 / 代理对 / head 与 head-tail 截断（对应参考实现的同名函数）
// ---------------------------------------------------------------------------

function isWordChar(char) {
  return char !== undefined && /\S/.test(char);
}

function findWhitespaceBackward(content, cutIndex) {
  const windowStart = Math.max(0, cutIndex - TOOL_TRUNCATION_LOOKBACK);
  for (let i = cutIndex; i > windowStart; i--) {
    if (!isWordChar(content[i - 1])) return i - 1;
  }
  return -1;
}

function findWhitespaceForward(content, cutIndex) {
  const windowEnd = Math.min(content.length, cutIndex + TOOL_TRUNCATION_LOOKBACK);
  for (let i = cutIndex; i < windowEnd; i++) {
    if (!isWordChar(content[i])) return i;
  }
  return -1;
}

function backOffToWordBoundary(content, cutIndex) {
  const onWordBoundary = !isWordChar(content[cutIndex - 1]) || !isWordChar(content[cutIndex]);
  if (onWordBoundary) return cutIndex;
  const backward = findWhitespaceBackward(content, cutIndex);
  if (backward !== -1) return backward;
  const forward = findWhitespaceForward(content, cutIndex);
  if (forward !== -1) return forward;
  return cutIndex;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function avoidSplitSurrogate(text, cutIndex) {
  if (cutIndex <= 0 || cutIndex >= text.length) return cutIndex;
  return isHighSurrogate(text.charCodeAt(cutIndex - 1)) && isLowSurrogate(text.charCodeAt(cutIndex))
    ? cutIndex - 1
    : cutIndex;
}

function avoidSplitSurrogateForward(text, cutIndex) {
  if (cutIndex <= 0 || cutIndex >= text.length) return cutIndex;
  return isHighSurrogate(text.charCodeAt(cutIndex - 1)) && isLowSurrogate(text.charCodeAt(cutIndex))
    ? cutIndex + 1
    : cutIndex;
}

function findHeadCut(text, budget) {
  if (budget < text.length && text[budget] !== "\n" && text[budget - 1] !== "\n") {
    const windowStart = Math.max(0, budget - TOOL_TRUNCATION_LOOKBACK);
    for (let i = budget - 1; i >= windowStart; i--) {
      if (text[i] === "\n") return i;
    }
  }
  return backOffToWordBoundary(text, budget);
}

function findTailCut(text, target) {
  const windowEnd = Math.min(text.length, target + TOOL_TRUNCATION_LOOKBACK);
  for (let i = target; i < windowEnd; i++) {
    if (text[i] === "\n") return i + 1;
  }
  if (!isWordChar(text[target - 1]) || !isWordChar(text[target])) return target;
  const forward = findWhitespaceForward(text, target);
  if (forward !== -1) return forward + 1;
  const backward = findWhitespaceBackward(text, target);
  if (backward !== -1) return backward + 1;
  return target;
}

// JSON 线上字节：与 squeeze.middleware.js 的 jsonStrBytes 同义（moejs 无 Buffer，逐码元内联计数）。
// JSON.stringify 的字符串内容会对 " \ \n \r \t \b \f 记 2 字节、其余 0x00..0x1f 记 6 字节
// （\u00XX）、未配对代理项记 6 字节（\udXXX）；其余按 UTF-8 码元宽度。累计超过 stop 提前返回 -1。
const BYTE_SCAN_LIMIT = 1 << 20;
function jsonStrBytes(s, stop, lowerBound = false) {
  let n = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
    // Each remaining code unit contributes at least 1 wire byte, so once n + remaining > stop
    // the final count is guaranteed to exceed stop and the rest need not be scanned.
    if (lowerBound && n + (len - i) > stop) return -1;
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      if (c === 0x22 || c === 0x5c || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) n += 2;
      else if (c < 0x20) n += 6;
      else n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < len ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; }
      else n += 6;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      n += 6;
    } else {
      n += 3;
    }
    if (n > stop) return -1;
  }
  return n;
}
// small 的 JSON 线上字节是否严格少于 larger 的。larger 只扫到超过 small 的字节数为止。
function wireShorter(small, larger) {
  if (small.length > BYTE_SCAN_LIMIT) return false;
  const sb = jsonStrBytes(small, Infinity);
  if (sb < 0) return false;
  // Wire bytes are a lower bound of code-unit length for any string (1 byte per unit minimum),
  // so a larger string already longer in code units than sb bytes cannot fit in sb bytes.
  if (larger.length > sb) return true;
  return jsonStrBytes(larger, sb, true) < 0;
}

// head 模式：结果（头 + ASCII 后缀）严格短于原文才采用。ASCII 后缀在 JSON 线上恒为
// 14+2=16 字节，「更短则线上必更少」，故按字符长度比较安全。
function cutTextHead(text, maxLength) {
  const cutIndex = avoidSplitSurrogate(text, backOffToWordBoundary(text, maxLength));
  const result = text.slice(0, cutIndex) + TRUNCATION_SUFFIX;
  return result.length < text.length ? result : text;
}

// head-tail 模式：标记含代理项数字，且首尾被删部分可能含大量转义字符——必须按 JSON 线上字节判断
// 是否真省，绝不能只凭较短 1 个 JS 字符就采纳（那可能反而让线上字节变大）。
function cutTextHeadTail(text, maxLength) {
  const headBudget = Math.floor(maxLength * HEAD_RATIO);
  const tailBudget = maxLength - headBudget;
  const headEnd = avoidSplitSurrogate(text, findHeadCut(text, headBudget));
  const tailStart = avoidSplitSurrogateForward(text, findTailCut(text, text.length - tailBudget));
  if (tailStart <= headEnd) return text;
  const omitted = tailStart - headEnd;
  const result = text.slice(0, headEnd) + "\n...[truncated " + omitted + " chars]...\n" + text.slice(tailStart);
  return wireShorter(result, text) ? result : text;
}

// Exported for the arrival-slimming stage (squeeze.slim.js), which reuses the
// head cut so a slimmed re-read is byte-identical to next-turn historyTrim.
// Structured JSON stub evidence: the outer text must be valid JSON (optionally followed by one
// exact recall token), and at least one completion marker must sit in a structural position the
// distiller actually produces (the array omission marker at index 3 of a 5-element shrunk array or
// index 1 of a 2-element depth-capped array; the object-depth marker as a string value). Anchored
// regexes reject arbitrary user marker fragments.
function hasStructuredJsonStubEvidence(root) {
  let nodes = 65536;
  let found = false;
  const walk = (value, depth) => {
    if (found || depth > 64 || --nodes < 0 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      // Normal array shrink (depth < 6): [first3, "...[N more items omitted]...", last1].
      // Depth-capped array shrink (depth >= 6): [first, "...[N more items omitted]..."].
      if ((depth < 6 && value.length === 5 && typeof value[3] === "string"
          && STRUCTURED_JSON_ITEMS_RE.test(value[3]))
        || (depth >= 6 && value.length === 2 && typeof value[1] === "string"
          && STRUCTURED_JSON_ITEMS_RE.test(value[1]))) {
        found = true;
        return;
      }
      for (let i = 0; i < value.length; i++) {
        const child = value[i];
        if (typeof child === "string") {
          if (depth >= 5 && STRUCTURED_JSON_DEPTH_RE.test(child)) { found = true; return; }
        } else if (child && typeof child === "object") walk(child, depth + 1);
        if (found) return;
      }
      return;
    }
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (typeof child === "string") {
        // The distiller returns a depth marker only from an object at depth >= 6, i.e. as a
        // child value of a container at traversal depth >= 5.
        if (depth >= 5 && STRUCTURED_JSON_DEPTH_RE.test(child)) { found = true; return; }
      } else if (child && typeof child === "object") walk(child, depth + 1);
      if (found) return;
    }
  };
  walk(root, 0);
  return found;
}

function isStructuredJsonStub(text) {
  if (typeof text !== "string" || text.length < 16) return false;
  if (!text.includes(" more items omitted]...") && !text.includes("object omitted at depth ")) return false;
  let jsonText = text;
  const tokenMatch = text.match(OWN_STUB_TOKEN_RE);
  if (tokenMatch) jsonText = text.slice(0, -tokenMatch[0].length);
  if (!jsonText || (jsonText[0] !== "{" && jsonText[0] !== "[")) return false;
  let parsed;
  try { parsed = JSON.parse(jsonText); } catch { return false; }
  if (!parsed || typeof parsed !== "object") return false;
  return hasStructuredJsonStubEvidence(parsed);
}

export function cutText(text, maxLength, mode, toolName, recall) {
  if (text.length <= maxLength) return text;
  // Idempotency: a complete structured JSON stub is kept byte-identical with or without a recall
  // token (recall:false must not re-cut/churn the JSON). Other own stubs still require the exact
  // truncation marker plus a recall token.
  if (isStructuredJsonStub(text)) return text;
  if (OWN_STUB_TOKEN_RE.test(text) && hasRewriteMarker(text)) return text;
  let cut;
  if (mode === "head-tail") cut = cutTextHeadTail(text, maxLength);
  else if (mode === "structured") {
    // Tool-aware distillation only replaces the head cut when it applies and is strictly shorter;
    // otherwise the byte-identical head cut is kept, so this mode never grows the wire.
    const distilled = distillToolOutput(text, toolName, { minBytes: 0 });
    cut = distilled !== null ? distilled : cutTextHead(text, maxLength);
  } else cut = cutTextHead(text, maxLength);
  if (cut === text || !recall) return cut;
  // Reversible pruning: append the recall token for the original, when the pre-pass logged this
  // exact field. If the token would erase the saving, keep the bare cut (old behaviour).
  const token = recallTokenForField(recall.map, recall.obj, recall.key, text, { tool: toolName });
  if (!token) return cut;
  const withToken = cut + token;
  return wireShorter(withToken, text) ? withToken : cut;
}

// 数组型内容（anthropic tool_result.content、responses output 数组）：逐个文本块原地截断，
// 绝不删除/重排任何块——保留块数、顺序与下标，使 squeeze 的工具文本引用与图片定位始终有效。
// 单文本块的数组，其结果与参考实现逐字节相同；多文本块时参考实现会丢弃中段块，这里改为各自
// 按 maxToolLength 截断，是刻意的索引安全差异。
// keep：被活动引用钉住的字段（guard.pinnedFields）按字段跳过，不碰整块——只跳过该文本块，
// 其余块照常截断。
function cutTextParts(parts, maxLength, mode, textPredicate, toolName, keep, recallMap) {
  let changed = false;
  const out = parts.map((part) => {
    if (!textPredicate(part)) return part;
    if (keep && keep.has(part, "text")) return part;
    const cut = cutText(part.text, maxLength, mode, toolName,
      recallMap ? { map: recallMap, obj: part, key: "text" } : null);
    if (cut === part.text) return part;
    changed = true;
    return { ...part, text: cut };
  });
  return { parts: changed ? out : parts, changed };
}

// ---------------------------------------------------------------------------
// 协议适配
// ---------------------------------------------------------------------------

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 任何签名块都不改写。除 thought/thoughtSignature/signature 外，Anthropic 的 thinking /
// redacted_thinking 块同样绑定签名，禁止改写（与图片模块的保留规则一致）。
function signed(x) {
  return record(x) && (x.thought === true || x.thoughtSignature != null
    || x.thought_signature != null || x.signature != null
    || x.type === "thinking" || x.type === "redacted_thinking");
}

function isPlainTextBlock(block) {
  return record(block) && !signed(block) && block.type === "text" && typeof block.text === "string";
}

function isResponsesTextPart(part) {
  return record(part) && !signed(part)
    && (part.type === "input_text" || part.type === "output_text" || part.type === "text")
    && typeof part.text === "string";
}

// ---------------------------------------------------------------------------
// 空行折叠（foldBlankLines，opt-in；默认关）
// 只折叠历史「纯文本消息」里连续 3+ 换行的空行串，不改行尾、不碰工具结果/系统/代码/标记。
// 参考插件 0.2.0 的 foldText 还会去行尾空白并折叠空白块；这里刻意更窄、更安全：
//   - 仅 `\n{3,}` -> `\n\n`；不碰行尾、不碰数组内容块、不碰 tool_result 内层。
//   - 围栏代码块（``` / ~~~）内外按 CommonMark 计：围栏内不折叠。
//   - 命中本插件标记语法的文本（delta / 图片 / 旧 [truncated]）一律不折叠，避免破坏可重建性。
// ---------------------------------------------------------------------------

// squeeze 自身插入或识别、且依赖精确字节的标记：命中即放弃折叠该文本。
// 覆盖全部标记族：delta 的 leading/trailing、historyPrune、snapshotFold、inputPrune、
// structuredTrim 的有损标记，以及中英文的 identical / hunk / 图片占位标记。漏掉任一族，
// 折叠就会改写标记所担保的行号/字符数，使重建结果与原文不一致。
const MARKER_RE = /\[…|lines omitted\]|chars omitted\]|chars repeated from|\[truncated|\[leading |\[trailing |\[duplicate image omitted\]|\[historical image omitted\]|\[history pruned:|\[stale snapshot:|\[input pruned:|\[structured trim:|image left out here:|已截断 \d+ 字符|与…|与前文重复|与后文重复|【截断|已省略 \d+ 字符|重复图片，已省略|历史图片，已省略/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

// 按行切分并保留结尾 \n（最后一行可能没有）。供折叠用，避免正则跨行回溯。
function lines(text) {
  const out = [];
  let i = 0;
  for (let j = 0; j < text.length; j++) {
    if (text.charCodeAt(j) === 10) { out.push(text.slice(i, j + 1)); i = j + 1; }
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}

// 返回 { text, changed }：把围栏外的连续 3+ 换行压成 2 个（与参考插件 foldText 的
// /\n{3,}/g -> "\n\n" 逐字一致），围栏代码块内原样保留。逐行扫描，只在「围栏外」的连续
// 文本块上执行该替换，因此代码块里的空行不受影响。
function foldBlankLines(text) {
  if (typeof text !== "string" || text.indexOf("\n\n\n") < 0) return { text, changed: false };
  if (MARKER_RE.test(text)) return { text, changed: false };
  const ls = lines(text);
  let out = "";
  let buf = "";        // 围栏外待折叠的连续文本
  let fence = null;    // 当前围栏标记（如 "````"），null 表示不在围栏内
  const flush = () => { if (buf) { out += buf.replace(/\n{3,}/g, "\n\n"); buf = ""; } };
  for (const line of ls) {
    const m = FENCE_RE.exec(line);
    if (fence === null) {
      if (m) { flush(); fence = m[1]; out += line; } // 开围栏：此前内容先折叠，围栏行起受保护
      else buf += line;
    } else {
      out += line; // 围栏内原样
      if (m && m[1].charCodeAt(0) === fence.charCodeAt(0)
        && m[1].length >= fence.length && /^\s*$/.test(line.slice(m[1].length))) fence = null;
    }
  }
  flush();
  return out === text ? { text, changed: false } : { text: out, changed: true };
}

function isModelItem(proto, item) {
  if (!record(item)) return false;
  if (proto === "chat" || proto === "anthropic") return item.role === "assistant";
  if (proto === "responses") return item.role === "assistant" || item.type === "function_call"
    || item.type === "custom_tool_call";
  if (proto === "gemini") return item.role === "model";
  return false;
}

// 最后一条 model 条目之后即「当前轮」，不碰；没有 model 条目则整段都是当前轮。
// Exported for the arrival-slimming stage (squeeze.slim.js): the history /
// current-turn boundary is the same one historyTrim uses.
export function turnStart(items, proto) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (isModelItem(proto, items[i])) return i + 1;
  }
  return 0;
}

// 请求是否带显式缓存断点；带则整体跳过，避免改动已缓存前缀。传入 guard 时（historyPrune 开启）：
// `system`/`tools` 从不被本步改写，其断点不再阻止消息改写；消息行（含 tool_result 内层）的断点
// 已由前置检查折算为 guard.protectedThroughRow，由调用方逐行跳过，故此处只看顶层断点。
function explicitCache(body, rows, guard) {
  if (record(body) && body.cache_control != null) return true;
  if (guard) return false;
  for (const group of [body && body.system, body && body.tools]) {
    if (Array.isArray(group) && group.some((b) => b && b.cache_control != null)) return true;
  }
  for (const item of rows) {
    if (!record(item)) continue;
    if (item.cache_control != null) return true;
    // 扫描 content / parts，以及 Responses 工具输出条目的 output 数组（内容块上可能带 cache_control）。
    const blocks = Array.isArray(item.content) ? item.content
      : Array.isArray(item.parts) ? item.parts
      : Array.isArray(item.output) ? item.output : null;
    if (!blocks) continue;
    if (blocks.length > MAX_BLOCKS) return true;
    for (const b of blocks) {
      if (!b) continue;
      if (b.cache_control != null) return true;
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        if (b.content.length > MAX_BLOCKS) return true;
        for (const p of b.content) if (p && p.cache_control != null) return true;
      }
    }
  }
  return false;
}

// 截断单个工具文本字段的字符串内容。
function cutStringField(container, key, opts, toolName, recallMap) {
  const cut = cutText(container[key], opts.maxToolLength, opts.truncationMode, toolName,
    recallMap ? { map: recallMap, obj: container, key } : null);
  if (cut === container[key]) return null;
  return { ...container, [key]: cut };
}

// Anthropic 的 user 消息：tool_result 块，字符串或 text 数组，跳过 is_error。
// keep 按字段生效：字符串字段钉住时整块跳过；数组字段钉住时只跳过该文本块（见 cutTextParts）。
function cutAnthropicItem(item, opts, keep, toolName, recallMap) {
  if (!record(item) || item.role !== "user" || !Array.isArray(item.content)) return item;
  if (signed(item) || item.content.length > MAX_BLOCKS) return item;
  if (keep && keep.isProtected(item)) return item;
  let changed = false;
  const content = item.content.map((block) => {
    if (!record(block) || block.type !== "tool_result" || signed(block)) return block;
    // A guarded protected object owns the whole block: neither string nor array inner content may
    // be rewritten just because the inner text part itself carries no protected metadata.
    if (keep && keep.isProtected(block)) return block;
    if (block.is_error === true) return block; // 错误输出不碰
    const inner = block.content;
    if (typeof inner === "string") {
      if (keep && keep.has(block, "content")) return block;
      const replaced = cutStringField(block, "content", opts, toolName, recallMap);
      if (!replaced) return block;
      changed = true;
      return replaced;
    }
    if (Array.isArray(inner)) {
      if (inner.length > MAX_BLOCKS) return block;
      const r = cutTextParts(inner, opts.maxToolLength, opts.truncationMode, isPlainTextBlock, toolName, keep, recallMap);
      if (!r.changed) return block;
      changed = true;
      return { ...block, content: r.parts };
    }
    return block;
  });
  return changed ? { ...item, content } : item;
}

// Chat 的 role:"tool" 消息与 legacy role:"function" 消息，content 为字符串。
// function 是 OpenAI 旧版函数调用形态（assistant function_call + function 结果），
// 与 tool 同为工具结果，之前漏掉导致旧版会话的历史函数结果永远不截断。
function cutChatItem(item, opts, keep, toolName, recallMap) {
  if (!record(item) || (item.role !== "tool" && item.role !== "function")
    || typeof item.content !== "string" || signed(item)) return item;
  if (keep && keep.has(item, "content")) return item;
  const replaced = cutStringField(item, "content", opts, toolName, recallMap);
  return replaced || item;
}

// OpenAI Responses 的 function_call_output / custom_tool_call_output：output 为字符串或 text 数组。
function cutResponsesItem(item, opts, keep, toolName, recallMap) {
  if (!record(item) || (item.type !== "function_call_output" && item.type !== "custom_tool_call_output")
    || signed(item)) return item;
  // A guarded protected output item keeps its whole string or array output untouched.
  if (keep && keep.isProtected(item)) return item;
  const output = item.output;
  if (typeof output === "string") {
    if (keep && keep.has(item, "output")) return item;
    const replaced = cutStringField(item, "output", opts, toolName, recallMap);
    return replaced || item;
  }
  if (Array.isArray(output)) {
    if (output.length > MAX_BLOCKS) return item;
    const r = cutTextParts(output, opts.maxToolLength, opts.truncationMode, isResponsesTextPart, toolName, keep, recallMap);
    if (!r.changed) return item;
    return { ...item, output: r.parts };
  }
  return item;
}

// Gemini：functionResponse.response 里的超长字符串字段按总预算分摊（保留短字段）。
// toolName 会传给 structured 模式的工具感知蒸馏（之前漏传，Gemini 的 structured 截断
// 永远拿不到工具名，只能回退到普通 head 截断）；keep 钉住的字段整字段保留，其长度
// 照样计入预算（视为已保留），其余字段继续按水位分摊。
function cutGeminiFunctionResponse(resp, opts, toolName, keep, recallMap) {
  if (keep && keep.isProtected(resp)) return null;
  const keys = Object.keys(resp);
  const strKeys = [];
  let totalLen = 0;
  for (let i = 0; i < keys.length; i++) {
    const v = resp[keys[i]];
    if (typeof v === "string") { strKeys.push(keys[i]); totalLen += v.length; }
  }
  if (totalLen <= opts.maxToolLength || strKeys.length === 0) return null;

  // 钉住的字段不参与分摊，但长度照占预算；预算被钉住字段占满时整条不改。
  const pinned = new Set();
  let pinnedLen = 0;
  for (const k of strKeys) {
    if (keep && keep.has(resp, k)) { pinned.add(k); pinnedLen += resp[k].length; }
  }
  let budget = opts.maxToolLength - pinnedLen;
  if (budget <= 0) return null;
  let pending = strKeys.filter((k) => !pinned.has(k));
  if (pending.length === 0) return null;
  while (pending.length > 0) {
    const share = Math.floor(budget / pending.length);
    const nextPending = [];
    let kept = 0;
    for (let i = 0; i < pending.length; i++) {
      const k = pending[i];
      if (resp[k].length <= share) kept += resp[k].length;
      else nextPending.push(k);
    }
    if (nextPending.length === pending.length) break;
    budget -= kept;
    pending = nextPending;
  }
  if (pending.length === 0) return null;

  const baseShare = Math.floor(budget / pending.length);
  const extra = budget - baseShare * pending.length;
  const nextResp = { ...resp };
  let changed = false;
  let afterLen = totalLen;
  for (let i = 0; i < pending.length; i++) {
    const k = pending[i];
    const fieldBudget = baseShare + (i === 0 ? extra : 0);
    if (fieldBudget <= 0) continue;
    const cut = cutText(resp[k], fieldBudget, opts.truncationMode, toolName,
      recallMap ? { map: recallMap, obj: resp, key: k } : null);
    if (cut.length < resp[k].length) {
      nextResp[k] = cut;
      afterLen -= resp[k].length - cut.length;
      changed = true;
    }
  }
  if (!changed || afterLen >= totalLen) return null;
  return nextResp;
}

function cutGeminiItem(item, opts, keep, toolName, recallMap) {
  if (!record(item) || !Array.isArray(item.parts) || signed(item) || (keep && keep.has(item))) return item;
  if (item.parts.length > MAX_BLOCKS) return item;
  let changed = false;
  const parts = item.parts.map((part) => {
    if (!record(part) || signed(part)) return part;
    // A guarded protected part keeps its whole functionResponse untouched.
    if (keep && keep.isProtected(part)) return part;
    // 保留原键名（snake_case function_response 或 camelCase functionResponse），不强行改写键。
    const key = part.functionResponse != null ? "functionResponse"
      : part.function_response != null ? "function_response" : null;
    if (!key) return part;
    const fr = part[key];
    if (!record(fr) || !record(fr.response)) return part;
    if (keep && keep.isProtected(fr)) return part;
    if (geminiEnvelopeFailed(fr.response)) return part; // 错误输出不碰（与 squeeze.text.js 共用规则）
    const nextResp = cutGeminiFunctionResponse(fr.response, opts, toolName, keep, recallMap);
    if (!nextResp) return part;
    changed = true;
    return { ...part, [key]: { ...fr, response: nextResp } };
  });
  return changed ? { ...item, parts } : item;
}

function cutItem(proto, item, opts, keep, toolName, recallMap) {
  if (proto === "chat") return cutChatItem(item, opts, keep, toolName, recallMap);
  if (proto === "anthropic") return cutAnthropicItem(item, opts, keep, toolName, recallMap);
  if (proto === "responses") return cutResponsesItem(item, opts, keep, toolName, recallMap);
  if (proto === "gemini") return cutGeminiItem(item, opts, keep, toolName, recallMap);
  return item;
}

// 判断某条目是否是「纯文本消息」——空行折叠的唯一作用对象。工具结果、系统、含图片/签名的消息
// 一律排除。只处理字符串内容或「全部为 text 块」的数组内容。
function humanTextKind(proto, item) {
  if (!record(item) || signed(item)) return null;
  if (proto === "chat" || proto === "anthropic") {
    if (item.role === "tool" || item.role === "system") return null;
    if (item.role !== "user" && item.role !== "assistant") return null;
    if (item.tool_calls != null || item.function_call != null) return null; // 带工具调用的消息不折叠
    if (typeof item.content === "string") return "string";
    if (Array.isArray(item.content)) {
      if (item.content.length === 0 || item.content.length > MAX_BLOCKS) return null;
      for (const b of item.content) if (!isPlainTextBlock(b)) return null; // 含图片/工具块等 -> 排除
      return "blocks";
    }
    return null;
  }
  if (proto === "responses") {
    if (item.type !== undefined && item.type !== "message") return null; // function_call / output 排除
    if (item.role !== "user" && item.role !== "assistant") return null;   // system/developer 排除
    if (typeof item.content === "string") return "string";
    if (Array.isArray(item.content)) {
      if (item.content.length === 0 || item.content.length > MAX_BLOCKS) return null;
      for (const p of item.content) if (!isResponsesTextPart(p)) return null;
      return "blocks";
    }
    return null;
  }
  if (proto === "gemini") {
    if (item.role !== "user" && item.role !== "model") return null;
    if (!Array.isArray(item.parts) || item.parts.length === 0 || item.parts.length > MAX_BLOCKS) return null;
    for (const p of item.parts) {
      if (!record(p) || signed(p) || typeof p.text !== "string") return null; // functionCall/Response、图片等排除
    }
    return "blocks";
  }
  return null;
}

// 对「纯文本消息」做空行折叠；返回原条目或新条目（新对象，块数/顺序不变）。
// keep 与 cutItem 一样遵守 preflight：受保护的 item/block/part 或被字段钉住的文本字段保持原样。
function foldItem(proto, item, keep) {
  if (!record(item) || keep && keep.isProtected(item)) return item;
  const kind = humanTextKind(proto, item);
  if (!kind) return item;
  if (kind === "string") {
    if (keep && keep.has(item, "content")) return item;
    const r = foldBlankLines(item.content);
    return r.changed ? { ...item, content: r.text } : item;
  }
  // blocks 形式：逐块折叠文本（predicate 已保证全是文本块、且非签名）。
  let changed = false;
  const key = proto === "gemini" ? "parts" : "content";
  const list = item[key].map((block) => {
    if (keep && (keep.isProtected(block) || keep.has(block, "text"))) return block;
    const r = foldBlankLines(block.text);
    if (!r.changed) return block;
    changed = true;
    return { ...block, text: r.text };
  });
  return changed ? { ...item, [key]: list } : item;
}

// Pair each result row with the tool name of the call that produced it. Only the structured
// truncation mode consumes this; other modes never build it, so their output stays byte-identical
// to the pre-0.5.0 reference implementation.
// Pairing is by the provider's own id when one exists. Gemini function calls and legacy chat
// function_call carry no id, so those pair by name against the earliest still-unpaired call from
// an earlier row, falling back to the oldest unpaired earlier call (results follow their calls in
// order). A pending call is consumed on use, so two results can never share one call.
function resultToolNames(rows, proto) {
  const byId = new Map();
  const pending = []; // id-less calls, in row order: { name, row }
  const names = new Map();
  const takePending = (resultRow, name) => {
    let idx = -1;
    if (typeof name === "string") idx = pending.findIndex((c) => c.row < resultRow && c.name === name);
    if (idx < 0) idx = pending.findIndex((c) => c.row < resultRow);
    if (idx < 0) return undefined;
    return pending.splice(idx, 1)[0].name;
  };
  rows.forEach((item, index) => {
    if (!record(item)) return;
    if (proto === "responses") {
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        if (typeof item.call_id === "string") byId.set(item.call_id, item.name);
        else if (typeof item.name === "string") pending.push({ name: item.name, row: index });
      } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        if (typeof item.call_id === "string" && byId.has(item.call_id)) names.set(index, byId.get(item.call_id));
        else {
          const n = takePending(index, item.name);
          if (n !== undefined) names.set(index, n);
        }
      }
    } else if (proto === "chat") {
      if (Array.isArray(item.tool_calls)) {
        for (const c of item.tool_calls) {
          if (!record(c) || !record(c.function)) continue;
          if (typeof c.id === "string") byId.set(c.id, c.function.name);
          else if (typeof c.function.name === "string") pending.push({ name: c.function.name, row: index });
        }
      }
      // Legacy OpenAI function_call (no id): pairs with the following role:"function" result.
      if (item.role === "assistant" && record(item.function_call) && typeof item.function_call.name === "string") {
        pending.push({ name: item.function_call.name, row: index });
      }
      if (item.role === "tool" && typeof item.tool_call_id === "string" && byId.has(item.tool_call_id)) {
        names.set(index, byId.get(item.tool_call_id));
      } else if (item.role === "function") {
        const n = takePending(index, item.name);
        if (n !== undefined) names.set(index, n);
      }
    } else if (proto === "anthropic" && Array.isArray(item.content)) {
      for (const b of item.content) {
        if (!record(b)) continue;
        if (b.type === "tool_use" && typeof b.id === "string") byId.set(b.id, b.name);
        else if (b.type === "tool_result" && typeof b.tool_use_id === "string" && byId.has(b.tool_use_id)) {
          names.set(index, byId.get(b.tool_use_id));
        }
      }
    } else if (proto === "gemini" && Array.isArray(item.parts)) {
      for (const p of item.parts) {
        if (!record(p)) continue;
        const fc = p.functionCall || p.function_call;
        if (record(fc)) {
          if (typeof fc.id === "string") byId.set(fc.id, fc.name);
          else if (typeof fc.name === "string") pending.push({ name: fc.name, row: index });
          continue;
        }
        const fr = p.functionResponse || p.function_response;
        if (!record(fr) || names.has(index)) continue;
        if (typeof fr.id === "string" && byId.has(fr.id)) names.set(index, byId.get(fr.id));
        else {
          const n = takePending(index, fr.name);
          if (n !== undefined) names.set(index, n);
        }
      }
    }
  });
  return names;
}

function rowsOf(body, proto) {
  if (!record(body)) return null;
  if (proto === "responses") return Array.isArray(body.input) ? body.input : null;
  if (proto === "gemini") return Array.isArray(body.contents) ? body.contents : null;
  if (proto === "chat" || proto === "anthropic") return Array.isArray(body.messages) ? body.messages : null;
  return null;
}

function withRows(body, proto, rows) {
  const next = { ...body };
  if (proto === "responses") next.input = rows;
  else if (proto === "gemini") next.contents = rows;
  else next.messages = rows;
  return next;
}

// Cache-aligned planning: build every candidate on copies (cutItem/foldItem are copy-on-write),
// measure each candidate's actual JSON wire-byte saving (recall tokens included because cutItem
// already attached them), then commit complete batches in old-to-new order. Any scan-budget,
// serialization or shape failure aborts the whole step before a single row is published.
const ALIGN_ABORT = {};
// Local fail-closed conditions (scan cap, getter/shape failures) return null and commit nothing.
// A shared-budget failure from preparePrune's guard is the whole-request PRUNE_PASS sentinel (see
// squeeze.prune.js) and must propagate to the middleware catch so it restores the snapshot.
const PRUNE_PASS_CODE = "PRUNE_PASS";
function objectPath(root, target, spend) {
  let left = 65536;
  const walk = (value, path, depth) => {
    if (value === target) return path;
    if (!value || typeof value !== "object" || depth > 64 || --left < 0) return null;
    const keys = Object.keys(value);
    spend(1 + keys.length);
    for (const key of keys) {
      const found = walk(value[key], path.concat(Array.isArray(value) ? Number(key) : key), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(root, [], 0);
}

function setAtPath(root, path, key, value) {
  const copy = Array.isArray(root) ? root.slice() : { ...root };
  if (path.length === 0) { copy[key] = value; return copy; }
  const part = path[0];
  copy[part] = setAtPath(root[part], path.slice(1), key, value);
  return copy;
}

function applyPruneEntries(row, originalRow, entries, spend) {
  let next = row;
  for (const entry of entries) {
    const path = objectPath(originalRow, entry.obj, spend);
    if (!path) throw ALIGN_ABORT;
    next = setAtPath(next, path, entry.key, entry.marker);
  }
  return next;
}

function planCacheAlignedTrim(proto, rows, start, opts, keep, names, guard, recallMap, reproRows, pruneEntries) {
  let budgetLeft = MAX_ALIGN_SCAN_CHARS;
  const spend = (n) => {
    if (!Number.isFinite(n) || n < 0) throw ALIGN_ABORT;
    if ((budgetLeft -= n) < 0) throw ALIGN_ABORT;
    if (guard && typeof guard.spend === "function") guard.spend(n);
  };
  const candidates = [];
  const pruneByRow = new Map();
  const pruneList = Array.isArray(pruneEntries) ? pruneEntries
    : pruneEntries && Array.isArray(pruneEntries.entries) ? pruneEntries.entries : [];
  if (pruneList.length) {
    for (const entry of pruneList) {
      if (!Number.isSafeInteger(entry.row) || entry.row < 0 || entry.row >= start
          || (reproRows && reproRows.has(entry.row))) continue;
      let list = pruneByRow.get(entry.row);
      if (!list) pruneByRow.set(entry.row, (list = []));
      list.push(entry);
    }
  }
  try {
    for (let index = 0; index < start; index++) {
      const item = rows[index];
      if (guard && ((guard.pinnedRows && guard.pinnedRows.has(index))
        || index <= guard.protectedThroughRow)) continue;
      if (keep.isProtected(item)) continue;
      const cutNext = cutItem(proto, item, opts, keep,
        names ? names.get(index) : undefined, recallMap);
      let candidate = cutNext;
      let foldChanged = false;
      if (opts.foldBlankLines) {
        candidate = foldItem(proto, cutNext, keep);
        foldChanged = candidate !== cutNext;
      }
      const rowPrunes = pruneByRow.get(index) || [];
      if (rowPrunes.length) candidate = applyPruneEntries(candidate, item, rowPrunes, spend);
      if (candidate === item) continue;
      const oldJson = JSON.stringify(item);
      const newJson = JSON.stringify(candidate);
      if (typeof oldJson !== "string" || typeof newJson !== "string") return null;
      spend(1 + oldJson.length + newJson.length);
      const saving = utf8Bytes(oldJson) - utf8Bytes(newJson);
      if (!(saving > 0)) continue;
      // Arrival-slim force reproduction is only safe when foldItem did not add changes of its own;
      // tool-result rows are never human-text fold targets, so foldBlankLines:true still works.
      const force = !!(guard && guard.foldSupersederRows
        && guard.foldSupersederRows.has(index))
        || (!!(reproRows && reproRows.has(index)) && !foldChanged);
      candidates.push({ index, candidate, saving, force, pruneCount: rowPrunes.length });
    }
  } catch (e) {
    if (e && e.code === PRUNE_PASS_CODE) throw e; // shared guard budget: abort whole request
    return null; // local scan cap, getter/shape failures: fail closed, commit nothing
  }
  // Fixed batches: accumulate from oldest to newest; only a batch that reaches batchBytes commits.
  // Weak fold-superseder rows are an arrival-slim promise: force-reproduce their trim bytes instead
  // of deferring them back to the original, and keep them out of the normal batch accumulator.
  const committed = [];
  let batch = [];
  let accumulated = 0;
  let appliedPrunes = 0;
  for (const c of candidates) {
    if (c.force) {
      committed.push(c);
      appliedPrunes += c.pruneCount;
      continue;
    }
    batch.push(c);
    accumulated += c.saving;
    if (accumulated >= opts.batchBytes) {
      for (const b of batch) { committed.push(b); appliedPrunes += b.pruneCount; }
      batch = [];
      accumulated = 0;
    }
  }
  if (committed.length === 0) return null;
  if (pruneEntries && typeof pruneEntries === "object" && !Array.isArray(pruneEntries)) {
    pruneEntries.applied = appliedPrunes;
  }
  return committed;
}

// 入口。仅改写历史中（最后一条 model 条目之前）的工具结果文本字段；无改写返回 undefined。
export function historyTrim(body, proto, rawOptions, guard, recallMap, reproRows, prunePlan) {
  // `guard` is present only when historyPrune is on: it names the rows a live in-request reference
  // still needs verbatim. Trim then leaves those rows alone; with prune off it is undefined and the
  // 0.3.1 trim behaviour is unchanged (all fields are protected only by the checks above).
  // `recallMap` (from the middleware's pre-pass) maps a live body field to the sidecar-log label
  // its original was stored under, so a cut stub can carry a recall token.
  const opts = resolveOptions(rawOptions, proto);
  if (!opts) return undefined;
  const rows = rowsOf(body, proto);
  if (!rows || rows.length === 0) return undefined;
  if (explicitCache(body, rows, guard)) return undefined;
  const start = turnStart(rows, proto);
  if (start === 0) return undefined; // 没有已读历史

  // Only the structured mode needs the call's tool name; build the pairing once, lazily.
  const names = opts.truncationMode === "structured" ? resultToolNames(rows, proto) : null;
  // The guard's field-level pins (a lossy marker fragment the preflight pinned verbatim) are
  // honoured per field; row-level pins were already applied above.
  const keep = keepFromGuard(guard);
  if (opts.cacheAlign) {
    const committed = planCacheAlignedTrim(proto, rows, start, opts, keep, names, guard, recallMap, reproRows, prunePlan);
    if (!committed) return undefined;
    const out = rows.slice();
    for (const entry of committed) out[entry.index] = entry.candidate;
    return withRows(body, proto, out);
  }
  let changed = false;
  const out = rows.map((item, index) => {
    if (index >= start) return item; // 当前轮不碰
    if (guard && (guard.pinnedRows.has(index) || index <= guard.protectedThroughRow)) return item;
    let next = cutItem(proto, item, opts, keep, names ? names.get(index) : undefined, recallMap);
    if (opts.foldBlankLines) next = foldItem(proto, next, keep);
    if (next !== item) changed = true;
    return next;
  });
  if (!changed) return undefined;
  return withRows(body, proto, out);
}
