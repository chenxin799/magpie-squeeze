// 工具调用入参剪枝（inputPrune）。0.5.0 AC5 新增的独立一步：
//
// 编码代理的助手工具调用（Write / write_file / Edit / MultiEdit / NotebookEdit / replace_file_content /
// Bash 等）把巨大的载荷放在**入参**里（Anthropic 的 tool_use.input、Chat 的 tool_calls[].function.arguments、
// Responses 的 function_call.arguments / custom_tool_call.input、Gemini 的 functionCall.args）。即使工具
// **结果**已被压缩/剪枝，这些 10KB–100KB 的历史写/编辑入参与失败调用的入参仍然原样留存。
//
// 本模块只改「历史」里这些工具调用的入参字段，不动任何工具结果、不动当前轮、不动最近一个完整的
// 历史轮。两个策略：
//
//   A supersedeWrites（默认开）：某历史写/编辑调用在路径 P 上，若之后有**完整成功**的全量 Read 或
//     全量 Write 落在同一 P（该调用无错误），则把该写的臃肿载荷字段替换为一行 ASCII 标记，指明被哪条
//     消息覆盖。覆盖证据所在的结果行会被钉住（guard.pinnedRows / textSourceRows），避免 historyPrune /
//     historyTrim 把它删掉。
//
//   B purgeErrors（默认开）：某历史工具调用配对的**结果**是错误，且在其后又过了 errorTurnDelay 个
//     模型轮，则把该**失败调用**的臃肿入参字段替换为一行 ASCII 标记。错误结果本身原样保留（诊断可见）。
//
// 只替换字段、不改数组下标/块数/顺序；工具调用 JSON 必须仍然合法（可 JSON.parse）。仅在 JSON 线上
// 字节严格变少时才采纳（wireShorter）。
//
// 配置（ctx.options.inputPrune）：
//   缺省 / true      默认开，取默认项。
//   false            关闭。
//   {                对象覆盖：
//     supersedeWrites: true,   // 默认 true
//     purgeErrors: true,       // 默认 true
//     errorTurnDelay: 4,       // >=1，默认 4：失败调用之后再过几个模型轮才清理
//     minBytes: 1024           // >=128，默认 1024：只考虑不小于该字节数的入参/字段
//   }
// 额外安全闸：当 options.historyPrune === false 且 options.inputPrune !== true 时整步跳过，
// 以保证 test/safe-defaults.test.cjs 里 `{toolDedupe:false, historyPrune:false}` 的整包回滚逐字节不变。
// Shared plain-text error check (squeeze.text.js): a result whose whole content IS an
// error message ("Error: ENOENT…", "fatal: not a git repository") must never count as a
// successful snapshot or as superseding evidence. See isProseError.
import { signed, isProseError, geminiEnvelopeFailed } from "./squeeze.text.js";
import { allowWrite } from "./squeeze.images.js";
import { hasProtectedFields, isPinnedField } from "./squeeze.prune.js";
import { hasRewriteMarker } from "./squeeze.chunks.js";
import { recallTokenForField } from "./squeeze.recall.js";

const record = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// 写/编辑类工具（被覆盖的目标）。
const WRITE_TOOLS = new Set([
  "Write", "write", "write_file", "write_to_file",
  "Edit", "edit", "edit_file", "MultiEdit", "NotebookEdit",
  "replace_file_content", "multi_replace_file_content",
]);
// 全量读取类工具（可作覆盖证据；带行范围则不算全量）。
const READ_TOOLS = new Set(["Read", "read", "read_file", "view_file"]);
// 全文件覆盖写（可作覆盖证据）。
const FULL_WRITE_TOOLS = new Set(["Write", "write_file", "write_to_file"]);
// 行范围字段：出现任一个即说明 Read 只读了部分，不能作为整文件覆盖证据。
const RANGE_KEYS = ["offset", "limit", "StartLine", "EndLine", "start_line", "end_line", "startLine", "endLine"];
// 身份/路由/目标键：绝不当载荷删除，保持工具调用可路由与 JSON 合法。
const IDENTITY_KEYS = new Set([
  "id", "call_id", "tool_use_id", "name", "type",
  "file_path", "path", "TargetFile", "AbsolutePath", "NotebookPath", "notebook_path",
  "filePath", "FilePath", "target_file", "targetPath",
  ...RANGE_KEYS,
]);

// ---------------------------------------------------------------------------
// JSON 线上字节：与 squeeze.middleware.js / squeeze.history.js 的 jsonStrBytes 同义（moejs 无 Buffer，
// 逐码元内联计数）。只用来确认替换后 JSON 字符串表示严格变短。
// ---------------------------------------------------------------------------
const BYTE_SCAN_LIMIT = 1 << 20;
function jsonStrBytes(s, stop) {
  let n = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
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
function wireShorter(small, larger) {
  if (small.length > BYTE_SCAN_LIMIT) return false;
  const sb = jsonStrBytes(small, Infinity);
  if (sb < 0) return false;
  return jsonStrBytes(larger, sb) < 0;
}

// ---------------------------------------------------------------------------
// 选项解析
// ---------------------------------------------------------------------------
function resolveOptions(options) {
  const o = options || {};
  const raw = o.inputPrune;
  if (raw === false) return null;
  // 回滚闸：显式关掉 historyPrune 时，除非显式 inputPrune:true，否则整步不动。
  if (o.historyPrune === false && raw !== true) return null;
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    supersedeWrites: cfg.supersedeWrites !== false,
    purgeErrors: cfg.purgeErrors !== false,
    errorTurnDelay: Number.isSafeInteger(cfg.errorTurnDelay) && cfg.errorTurnDelay >= 1 ? cfg.errorTurnDelay : 4,
    minBytes: Number.isSafeInteger(cfg.minBytes) && cfg.minBytes >= 128 ? cfg.minBytes : 1024,
  };
}

// ---------------------------------------------------------------------------
// 路径归一化与摘要
// ---------------------------------------------------------------------------
function normPath(p) {
  if (typeof p !== "string") return null;
  let s = p.trim();
  if (!s) return null;
  s = s.split("\\").join("/").replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}
function ascii(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 32 && c < 127 ? s[i] : "?";
  }
  return out;
}
// 单行 ASCII 短目标：取路径最后一段，超长截断。
function shortTarget(p) {
  const n = normPath(p) || String(p);
  const seg = n.slice(n.lastIndexOf("/") + 1) || n;
  const t = ascii(seg);
  return t.length > 40 ? t.slice(0, 37) + "..." : t;
}
function targetPath(input) {
  if (!record(input)) return null;
  for (const k of ["file_path", "filePath", "FilePath", "TargetFile", "path", "AbsolutePath", "NotebookPath", "notebook_path", "target_file"]) {
    if (typeof input[k] === "string" && input[k]) return normPath(input[k]);
  }
  return null;
}
function hasRange(input) {
  if (!record(input)) return false;
  for (const k of RANGE_KEYS) if (input[k] !== undefined && input[k] !== null) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 协议适配：枚举工具调用与工具结果
// ---------------------------------------------------------------------------
function isModelItem(proto, item) {
  if (!record(item)) return false;
  if (proto === "chat" || proto === "anthropic") return item.role === "assistant";
  if (proto === "responses") {
    return item.role === "assistant" || item.type === "function_call" || item.type === "custom_tool_call";
  }
  if (proto === "gemini") return item.role === "model";
  return false;
}

// 轮（turn）起点：每个模型/助手条目开启一轮；Responses 的连续 function_call/custom_tool_call
// （中间无结果行）属于同一轮，合并进前一轮，与 historyPrune 的分组界限一致。
function groupStarts(proto, rows) {
  const starts = [];
  for (let i = 0; i < rows.length; i++) {
    if (!isModelItem(proto, rows[i])) continue;
    if (proto === "responses" && starts.length && starts[starts.length - 1] === i - 1
      && isModelItem(proto, rows[i - 1])) continue;
    starts.push(i);
  }
  return starts;
}

function safeParseObject(text) {
  if (typeof text !== "string") return null;
  const s = text.trimStart();
  if (!s || s[0] !== "{") return null;
  try {
    const o = JSON.parse(text);
    return record(o) ? o : null;
  } catch {
    return null;
  }
}

// Cache the original `hasRewriteMarker(JSON.stringify(call.payloadObj))` verdict per call so the
// two strategies never stringify/scan the same payload twice. The scan scope stays the whole
// payload object (not just the arguments string). A successful prune inserts a marker, so the
// cached verdict flips to true exactly as a fresh scan of the mutated payload would.
function payloadHasRewriteMarker(call) {
  if (call.markerScan === undefined) call.markerScan = hasRewriteMarker(JSON.stringify(call.payloadObj));
  return call.markerScan;
}

// 扁平 JSON 明确失败信号（用于 chat/responses 无显式错误位的结果）。
function flatFailure(o) {
  if (!record(o)) return false;
  if (o.is_error === true) return true;
  if (o.ok === false || o.success === false) return true;
  if (o.error != null && o.error !== false) return true;
  if (typeof o.status === "string" && /^(failed|error|failure)$/i.test(o.status)) return true;
  if (Object.prototype.hasOwnProperty.call(o, "exit_code") && o.exit_code !== 0 && o.exit_code !== "0") return true;
  return false;
}

// 纯文本报错（"Error: ENOENT…"、"fatal: not a git repository"）：JSON 信封查不到它，但它
// 同样不是成功证据。只看首行，见 squeeze.text.js 的 isProseError。
function contentIsProseError(content) {
  if (typeof content === "string") return isProseError(content);
  if (Array.isArray(content)) {
    for (const p of content) {
      if (record(p) && p.type === "text" && typeof p.text === "string" && isProseError(p.text)) return true;
    }
  }
  return false;
}

function collectCalls(proto, rows) {
  const calls = [];
  if (proto === "anthropic") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "assistant" || !Array.isArray(item.content)) continue;
      for (const b of item.content) {
        if (!record(b) || b.type !== "tool_use") continue;
        calls.push({
          row: i, block: b, id: typeof b.id === "string" ? b.id : null, name: b.name,
          payloadKind: "object", payloadObj: b, payloadKey: "input",
          inputObject: record(b.input) ? b.input : null,
        });
      }
    }
  } else if (proto === "chat") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "assistant" || !Array.isArray(item.tool_calls)) continue;
      for (const c of item.tool_calls) {
        if (!record(c)) continue;
        const fn = record(c.function) ? c.function : null;
        calls.push({
          row: i, block: c, id: typeof c.id === "string" ? c.id : null, name: fn ? fn.name : undefined,
          payloadKind: fn ? "json" : "none", payloadObj: fn, payloadKey: "arguments",
          inputObject: fn ? safeParseObject(fn.arguments) : null,
        });
      }
    }
  } else if (proto === "responses") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item)) continue;
      if (item.type === "function_call") {
        calls.push({
          row: i, block: item, id: typeof item.call_id === "string" ? item.call_id : null, name: item.name,
          payloadKind: "json", payloadObj: item, payloadKey: "arguments",
          inputObject: safeParseObject(item.arguments),
        });
      } else if (item.type === "custom_tool_call") {
        calls.push({
          row: i, block: item, id: typeof item.call_id === "string" ? item.call_id : null, name: item.name,
          payloadKind: "freeform", payloadObj: item, payloadKey: "input",
          // 自由格式入参可能仍是 JSON 对象串；解析仅为取目标路径，替换时整体改写。
          inputObject: safeParseObject(item.input),
        });
      }
    }
  } else if (proto === "gemini") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "model" || !Array.isArray(item.parts)) continue;
      for (const p of item.parts) {
        if (!record(p)) continue;
        const fc = record(p.functionCall) ? p.functionCall : record(p.function_call) ? p.function_call : null;
        if (!fc) continue;
        calls.push({
          row: i, block: fc, id: typeof fc.id === "string" ? fc.id : null, name: fc.name,
          payloadKind: "object", payloadObj: fc, payloadKey: "args",
          inputObject: record(fc.args) ? fc.args : null,
        });
      }
    }
  }
  return calls;
}

function collectResults(proto, rows) {
  const results = [];
  if (proto === "anthropic") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "user" || !Array.isArray(item.content)) continue;
      for (const b of item.content) {
        if (!record(b) || b.type !== "tool_result") continue;
        results.push({ row: i, id: typeof b.tool_use_id === "string" ? b.tool_use_id : null,
          error: b.is_error === true || contentIsProseError(b.content), item: b });
      }
    }
  } else if (proto === "chat") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "tool") continue;
      let error = false;
      error = flatFailure(safeParseObject(item.content)) || contentIsProseError(item.content);
      results.push({ row: i, id: typeof item.tool_call_id === "string" ? item.tool_call_id : null, error, item });
    }
  } else if (proto === "responses") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item)) continue;
      if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") continue;
      let error = item.status === "failed" || item.status === "incomplete";
      if (!error) error = flatFailure(safeParseObject(item.output)) || contentIsProseError(item.output);
      results.push({ row: i, id: typeof item.call_id === "string" ? item.call_id : null, error, item });
    }
  } else if (proto === "gemini") {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!record(item) || item.role !== "user" || !Array.isArray(item.parts)) continue;
      for (const p of item.parts) {
        if (!record(p)) continue;
        const fr = record(p.functionResponse) ? p.functionResponse
          : record(p.function_response) ? p.function_response : null;
        if (!fr) continue;
        results.push({ row: i, id: typeof fr.id === "string" ? fr.id : null,
          // Shared Gemini failure rule (ok:false/success:false/error/status/exit code/nested payload)
          // plus the plain-text prose-error fallback for string outputs.
          error: record(fr.response) && (geminiEnvelopeFailed(fr.response)
            || ["output", "result", "content", "stdout"].some((k) => typeof fr.response[k] === "string" && isProseError(fr.response[k]))), item: fr });
      }
    }
  }
  return results;
}

// 配对：显式 id 优先；Gemini 无 id 时按行序就近配对。
//
// 等价于「对每个 call 线性扫描 results、取第一个 row 更大且未被占用的同 id 结果」，但用每 id 的
// 游标 + 无 id 结果的单一有序指针实现 O(calls + results)。旧实现是 O(calls × results)：一个
// 请求里上百个并列 tool_use / tool_result 时配对本身即二次方，成为同步 middleware 的卡顿来源。
// calls 由 collectCalls 按行升序产出，同一 id 的 call 也按行升序，故游标只前进不回退；
// 每个 id 的结果数组按 results 的枚举行序天然升序，跳过 row <= call.row 的结果与旧的 row 判定一致。
function pairCalls(calls, results) {
  const byId = new Map();
  const idless = [];
  for (const r of results) {
    if (r.id != null) {
      let arr = byId.get(r.id);
      if (!arr) byId.set(r.id, (arr = []));
      arr.push(r);
    } else idless.push(r);
  }
  const cursor = new Map();
  let idlessPtr = 0;
  for (const call of calls) {
    call.result = null;
    if (call.id != null) {
      const arr = byId.get(call.id);
      if (!arr) continue;
      let i = cursor.get(call.id) || 0;
      while (i < arr.length && arr[i].row <= call.row) i++; // 只取严格晚于本调用的结果
      if (i < arr.length) { call.result = arr[i]; i++; }   // 占用后游标前进，等价于旧的 used
      cursor.set(call.id, i);
    } else {
      while (idlessPtr < idless.length && idless[idlessPtr].row <= call.row) idlessPtr++;
      if (idlessPtr < idless.length) { call.result = idless[idlessPtr]; idlessPtr++; }
    }
  }
}

// ---------------------------------------------------------------------------
// 分类
// ---------------------------------------------------------------------------
function isWriteTool(name) { return typeof name === "string" && WRITE_TOOLS.has(name); }
function isReadTool(name) { return typeof name === "string" && READ_TOOLS.has(name); }
function isFullRead(call) {
  return isReadTool(call.name) && record(call.inputObject) && !hasRange(call.inputObject);
}
function isFullWrite(call) {
  return typeof call.name === "string" && FULL_WRITE_TOOLS.has(call.name);
}
function callPath(call) { return targetPath(call.inputObject); }

// ---------------------------------------------------------------------------
// 安全闸：行/块级不可改
// ---------------------------------------------------------------------------
function rowBlocked(guard, row) {
  if (!guard) return false;
  if (guard.pinnedRows && guard.pinnedRows.has(row)) return true;
  if (guard.textSourceRows && guard.textSourceRows.has(row)) return true;
  return false;
}
function blockProtected(block) {
  return signed(block) || hasProtectedFields(block);
}
function fieldPinned(guard, obj, key) {
  return isPinnedField(guard, obj, key);
}

// ---------------------------------------------------------------------------
// 字段替换引擎
// ---------------------------------------------------------------------------
// 对一次调用把 >=minBytes 的非身份字符串/数组字段替换为 makeMarker(size, text, obj, key) 生成的
// 标记。返回实际替换的字段数。先算出全部替换再统一提交：任一字段求值抛错时，同一对象里
// 先算好的字段也不会留下半剪枝的状态（obj 原地修改改为提交时才发生）。
function planFieldReplacements(obj, makeMarker, minBytes, guard) {
  const replacements = [];
  for (const key in obj) {
    if (IDENTITY_KEYS.has(key)) continue;
    if (fieldPinned(guard, obj, key)) continue;
    const v = obj[key];
    if (typeof v === "string") {
      const rawLen = v.length;
      if (rawLen < minBytes) continue;
      const marker = makeMarker(rawLen, v, obj, key);
      if (!wireShorter(marker, v)) continue;
      replacements.push([key, marker]);
    } else if (Array.isArray(v)) {
      // 数组型（edits / ReplacementChunks 等）：仅当整体线上显著变小才换成 1 元素摘要数组。
      let json;
      try { json = JSON.stringify(v); } catch { continue; }
      const size = jsonStrBytes(json, Infinity);
      if (size < minBytes) continue;
      const marker = makeMarker(json.length, json, obj, key);
      const next = [marker];
      if (!wireShorter(JSON.stringify(next), json)) continue;
      replacements.push([key, next]);
    }
  }
  return replacements;
}

function pruneFieldsInObject(obj, makeMarker, minBytes, guard, beforeWrite) {
  const replacements = planFieldReplacements(obj, makeMarker, minBytes, guard);
  if (!replacements.length) return 0;
  if (!allowWrite(beforeWrite)) return 0;
  for (const [key, value] of replacements) obj[key] = value;
  return replacements.length;
}

// 对一次调用执行替换：按 payloadKind 分别处理 object / json 字符串 / freeform 字符串。
// 返回替换的字段数。
function pruneCall(call, makeMarker, opts, guard, beforeWrite) {
  const { payloadObj, payloadKey, payloadKind } = call;
  if (!payloadObj) return 0;
  if (payloadKind === "object") {
    if (!record(payloadObj[payloadKey])) return 0;
    return pruneFieldsInObject(payloadObj[payloadKey], makeMarker, opts.minBytes, guard, beforeWrite);
  }
  if (payloadKind === "json") {
    const orig = payloadObj[payloadKey];
    if (typeof orig !== "string") return 0;
    // collectCalls already parsed these arguments into call.inputObject; reuse that parse
    // instead of JSON.parse-ing the same string a second time. It is a fresh private object
    // (safeParseObject), never the body field itself, so fail-closed writes stay behind allowWrite.
    const parsed = record(call.inputObject) ? call.inputObject : null;
    if (!parsed) return 0;
    const replacements = planFieldReplacements(parsed, makeMarker, opts.minBytes, guard);
    if (!replacements.length) return 0;
    // Apply temporarily to serialize the candidate; restore on any rejection so a later
    // strategy retries from the same pristine input the old fresh-parse path saw.
    const previous = new Map();
    for (const [key, value] of replacements) {
      previous.set(key, parsed[key]);
      parsed[key] = value;
    }
    const restore = () => { for (const [key, value] of previous) parsed[key] = value; };
    let next;
    try { next = JSON.stringify(parsed); } catch { restore(); return 0; }
    if (!wireShorter(next, orig)) { restore(); return 0; }
    if (!allowWrite(beforeWrite)) { restore(); return 0; }
    payloadObj[payloadKey] = next;
    return replacements.length;
  }
  if (payloadKind === "freeform") {
    const orig = payloadObj[payloadKey];
    if (typeof orig !== "string" || orig.length < opts.minBytes) return 0;
    const marker = makeMarker(orig.length, orig, payloadObj, payloadKey);
    if (!wireShorter(marker, orig)) return 0;
    if (!allowWrite(beforeWrite)) return 0;
    payloadObj[payloadKey] = marker;
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
export function pruneToolInputs(body, proto, options, guard, recallMap, beforeWrite) {
  if (!record(body)) return 0;
  if (guard && guard.protected) return 0;
  const opts = resolveOptions(options);
  if (!opts) return 0;
  const rows = proto === "responses" ? body.input
    : proto === "gemini" ? body.contents
    : proto === "chat" || proto === "anthropic" ? body.messages
    : null;
  if (!Array.isArray(rows) || rows.length === 0) return 0;

  const starts = groupStarts(proto, rows);
  if (starts.length === 0) return 0;
  const currentStart = starts[starts.length - 1];
  // 保护边界：当前轮（最后一条 model 起）与最近一个完整历史轮（倒数第二条 model 起）都不动。
  const histBoundary = starts.length >= 2 ? starts[starts.length - 2] : currentStart;
  const throughRow = guard && Number.isInteger(guard.protectedThroughRow) ? guard.protectedThroughRow : -1;

  const calls = collectCalls(proto, rows);
  const results = collectResults(proto, rows);
  pairCalls(calls, results);

  // 可编辑判定：在当前轮之前、且早于最近完整历史轮，且未被行级/保护边界钉住。
  const editable = (row) => {
    if (row >= currentStart) return false;   // 当前轮
    if (row >= histBoundary) return false;   // 最近完整历史轮
    if (Number.isInteger(throughRow) && row <= throughRow) return false;
    if (rowBlocked(guard, row)) return false;
    return true;
  };

  let pruned = 0;
  // Recall labels for the markers below. The map is passed explicitly because the guard is null
  // when historyPrune is off, and inputPrune still runs then (with inputPrune: true).
  const recallLabels = recallMap || (guard && guard.recallMap);

  // 覆盖证据索引（Strategy A 用）：只收「完整 Read/Write、非保护、且有成功配对结果」的调用，
  // 按路径分组。每组按行号升序（calls 本身按行升序产出）。这样每个写调用查「之后最近的同路径
  // 成功全量证据」只需二分，而旧实现是每个写调用再线性扫一遍 calls（O(writes × calls) 二次方）。
  // 语义完全一致：证据仍是 fullRead/fullWrite、非 blockProtected、结果存在且无错。
  const evidenceByPath = new Map();
  if (opts.supersedeWrites) {
    for (const c of calls) {
      if (!(isFullRead(c) || isFullWrite(c))) continue;
      if (blockProtected(c.block)) continue;
      if (!c.result || c.result.error) continue;
      const cp = callPath(c);
      if (!cp) continue;
      let arr = evidenceByPath.get(cp);
      if (!arr) evidenceByPath.set(cp, (arr = []));
      arr.push(c);
    }
  }
  // 该路径上严格晚于 row、且行号最小的成功全量证据（arr 行号升序，二分取第一个 > row）。
  const firstEvidenceAfter = (P, row) => {
    const arr = evidenceByPath.get(P);
    if (!arr || !arr.length) return null;
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid].row <= row) lo = mid + 1; else hi = mid; }
    return lo < arr.length ? arr[lo] : null;
  };
  // 失败调用之后、当前轮之前共有几个模型轮（starts 升序；currentStart 是最后一条，故恒 > callRow）。
  const turnsBetween = (callRow) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= callRow) lo = mid + 1; else hi = mid; }
    return (starts.length - lo) - 1; // 排除最后一条 currentStart 自身
  };

  // --- Strategy A: supersedeWrites ---
  if (opts.supersedeWrites) {
    for (const call of calls) {
      if (!isWriteTool(call.name)) continue;
      const P = callPath(call);
      if (!P) continue;
      if (!editable(call.row)) continue;
      if (blockProtected(call.block)) continue;
      // A failed Write is the purgeErrors strategy's job after errorTurnDelay; Strategy A must
      // not supersede it early even when a later successful Read/Write lands on the same path.
      if (call.result && call.result.error) continue;
      if (payloadHasRewriteMarker(call)) continue;
      // 找到之后（行号更大）在同一 P 上的完整成功 Read/Write（O(log n)，语义同旧的全量扫描）。
      const supCall = firstEvidenceAfter(P, call.row);
      if (!supCall) continue;
      const supRow = supCall.row;
      // 若覆盖证据所在轮不早于当前轮/最近完整轮，也仍然可用（它只是证据，不改它）。
      const st = shortTarget(P);
      // Recall: object-kind args hit the pre-pass map by identity; json/freeform payloads are
      // re-parsed into fresh objects, so they need the inline tool-only fallback (the hook logs
      // them under the same tool-faceted label).
      const inlineFallback = call.payloadKind !== "object";
      const makeMarker = (len, text, obj, key) => {
        const marker = "[input pruned: " + len + " chars of \""
          + ascii(String(call.name)) + "\" on \"" + st + "\" superseded by message " + (supRow + 1) + "]";
        const token = recallTokenForField(recallLabels, obj, key, text,
          { tool: call.name, inlineFallback });
        return token ? marker + token : marker;
      };
      const n = pruneCall(call, makeMarker, opts, guard, beforeWrite);
      if (n > 0) {
        pruned += n;
        call.markerScan = true; // the committed marker matches a fresh JSON.stringify scan
        // 钉住覆盖证据：结果行（若存在）与调用行都不许被 historyPrune/historyTrim 删掉。
        if (guard) {
          if (guard.pinnedRows) { guard.pinnedRows.add(supRow); if (supCall.result) guard.pinnedRows.add(supCall.result.row); }
          if (guard.textSourceRows) { guard.textSourceRows.add(supRow); if (supCall.result) guard.textSourceRows.add(supCall.result.row); }
        }
      }
    }
  }

  // --- Strategy B: purgeErrors ---
  if (opts.purgeErrors) {
    for (const call of calls) {
      if (!editable(call.row)) continue;
      if (blockProtected(call.block)) continue;
      if (payloadHasRewriteMarker(call)) continue;
      if (!call.result || !call.result.error) continue;
      // turnsAfter = 失败调用之后、当前轮之前共有几个模型轮。
      const turnsAfter = turnsBetween(call.row);
      if (turnsAfter < opts.errorTurnDelay) continue;
      // Use the threshold (`opts.errorTurnDelay`), not the live `turnsAfter` distance, so the rewritten
      // historic marker stays byte-identical on all later turns and preserves upstream prefix caching.
      const inlineFallback = call.payloadKind !== "object";
      const makeMarker = (len, text, obj, key) => {
        const marker = "[input pruned: " + len + " chars of failed \""
          + ascii(String(call.name)) + "\" purged after " + opts.errorTurnDelay + " turns]";
        const token = recallTokenForField(recallLabels, obj, key, text,
          { tool: call.name, inlineFallback });
        return token ? marker + token : marker;
      };
      // 不修改调用对应的错误结果；只清调用入参。
      const n = pruneCall(call, makeMarker, opts, guard, beforeWrite);
      if (n > 0) { pruned += n; call.markerScan = true; }
    }
  }

  return pruned;
}
