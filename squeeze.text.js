import { isToolOutputItem } from "./squeeze.images.js";

export function signed(block) {
  return block && (block.thought === true || block.thoughtSignature != null
    || block.thought_signature != null || block.signature != null);
}

// UTF-8 byte count of a string as the text itself, before JSON quoting — the same rule the
// tool-result byte totals use (squeeze.prune.protocol.js): a valid surrogate pair is 4 bytes, an
// unpaired surrogate 3 because each half is encoded on its own. No Buffer, so Node and the moejs
// no-Buffer hot path count identically. Counting stops once it reaches `room`, so a caller that only
// needs "at or above the threshold" never scans a string past it; the result is then exactly `room`.
// ASCII is the overwhelmingly common case here (tool output, base64 image data), so a whole string of
// it costs one regex scan rather than a per-code-unit loop.
const NON_ASCII = /[^\x00-\x7f]/;
export function utf8Bytes(text, room = Infinity) {
  if (!NON_ASCII.test(text)) return text.length < room ? text.length : room;
  let n = 0;
  const len = text.length;
  for (let i = 0; i < len && n < room; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (d < 0xdc00 || d > 0xdfff) { n += 3; continue; }
      n += 4;
      i++;
    } else n += 3;
  }
  return n > room ? room : n;
}

// Deep clone of a protocol JSON tree, for the middleware/hook transaction (P1): the request is
// snapshotted before the first mutating stage and restored byte-identical if any later stage
// fails, the deadline fires, or the caller cancels. structuredClone is preferred (it keeps
// `undefined` fields and circular shapes); the JSON round-trip is the fallback for runtimes
// without it (moejs has no Buffer and may lack structuredClone). Throws when neither copy works —
// callers must treat that as a failed transaction and fail closed: skip every mutating stage
// instead of writing a request that has no restore point.
export function cloneBody(body) {
  if (typeof structuredClone === "function") {
    try { return structuredClone(body); } catch { /* fall through to the JSON copy */ }
  }
  return JSON.parse(JSON.stringify(body));
}
// Restore a request object in place from a snapshot taken by cloneBody: drop every current
// own key (a stage may have added or replaced rows) and copy the snapshot's keys back, so the
// caller's object identity is preserved and the gateway sees exactly what the client sent.
export function restoreBody(body, snapshot) {
  if (!snapshot) return;
  for (const k of Object.keys(body)) delete body[k];
  Object.assign(body, snapshot);
}

// Plain-text error signals: a tool result whose whole content IS an error message
// ("Error: ENOENT…", "fatal: not a git repository") must never count as a successful
// snapshot or as superseding evidence. Only the FIRST line is inspected (capped at 240
// chars), so a file that merely mentions "error" in passing is never flagged; flagging
// such a result only ever costs a missed compression opportunity, never a loss — the
// safe direction. Unknown / unrecognised text is NOT an error (and is NOT success
// evidence either); callers must require positive success evidence separately.
const PROSE_ERROR_FIRST_LINE = [
  /^error\s*:/i,                                  // "Error: ENOENT: no such file …"
  /^fatal\s*:/i,                                  // "fatal: not a git repository"
  /^exception\s*:/i,                              // "Exception: …"
  /^traceback \(most recent call last\)/i,        // Python traceback
  /^failed\s*:/i,                                 // "Failed: …"
  /^failed to /i,                                 // "failed to open …"
  /^command (?:failed|not found)/i,               // "command failed" / "command not found"
  /\bno such file or directory\b/i,
  /\bpermission denied\b/i,
  /\bcommand not found\b/i,
  /\bexit (?:code|status)\s*[:=]?\s*[1-9]/i,      // "exit code 1" (not 0)
  /\bexited with (?:exit )?code\s*[1-9]/i,
  /\b(?:ENOENT|EACCES|ENOTDIR|EISDIR|EPERM|ENOTFOUND|EADDRINUSE|ECONNREFUSED)\b/,
];
export function isProseError(text) {
  if (typeof text !== "string") return false;
  const firstLine = text.trimStart().split("\n", 1)[0].slice(0, 240);
  if (!firstLine) return false;
  return PROSE_ERROR_FIRST_LINE.some((re) => re.test(firstLine));
}

// Whether a chat row is a tool RESULT row. OpenAI's legacy shape spells it `role:"function"`, and
// the result's text and call id sit directly on the row (content / name), exactly as a `role:"tool"`
// row carries content / tool_call_id — so both are the same kind of row for every reader here
// (visitText's tool flag, the recall enumerator's pairing, the summary's error check, prune's
// pairing). A `role:"function"` row with no content is not a result and is left alone.
export function isChatResultRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.role === "tool") return true;
  return row.role === "function" && typeof row.content === "string";
}

// Whether a Gemini functionResponse envelope reports a failure. The old test was `error != null`
// alone, which missed every failure a host spells any other way, and the three readers that took
// it as "this result is verbatim, never logged, never a superseder" (visitText, the recall
// enumerator, the snapshot fold) disagreed with each other whenever a host used one of those
// spellings. One rule is shared here so they cannot drift: an explicit error (anything but `false`),
// `ok:false` / `success:false`, a status that is not a success word, and a non-zero exit code.
const ENVELOPE_OK_STATUS = new Set(["success", "ok", "passed", "completed", "succeeded"]);
export function geminiEnvelopeFailed(resp) {
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return false;
  if (resp.error != null && resp.error !== false) return true;
  if (resp.ok === false || resp.success === false) return true;
  if (typeof resp.status === "string" && !ENVELOPE_OK_STATUS.has(resp.status.toLowerCase())) return true;
  for (const k of ["exit_code", "exitCode", "returncode", "return_code"]) {
    if (resp[k] !== undefined && resp[k] !== null && resp[k] !== 0 && resp[k] !== "0") return true;
  }
  // A nested structured failure (`payload: { error: … }`) is a payload, not tool text: the
  // enumerator only logs the flat text fields, so a failure hidden inside one is not recoverable
  // and must not be treated as a success either.
  for (const k of ["payload", "detail", "details"]) {
    const v = resp[k];
    if (v && typeof v === "object" && !Array.isArray(v) && (v.error != null && v.error !== false)) return true;
  }
  return false;
}

// 历史和本轮用同一规则枚举文本，保留签名块、错误与结构化元数据。
export function visitText(item, proto, steps, emit) {
  // Charge each field as it is enumerated so a caller can bound the whole pass by the shared budget;
  // when `steps.left` is smaller than the row, enumeration stops early instead of walking it all.
  const take = () => { if (--steps.left < 0) return false; if (steps.spend) steps.spend(1); return true; };
  if (!item || signed(item) || --steps.left < 0) return;
  if (steps.spend) steps.spend(1);
  if (proto === "gemini") {
    if (!Array.isArray(item.parts) || item.parts.length > 256) return;
    for (const p of item.parts) {
      if (!take()) return;
      if (!p || signed(p)) continue;
      if (typeof p.text === "string") emit(p, "text", false);
      const fn = p.functionResponse || p.function_response;
      const r = fn && fn.response;
      if (!r || typeof r !== "object" || geminiEnvelopeFailed(r)) continue;
      for (const key of ["output", "result", "content", "stdout"]) {
        if (typeof r[key] === "string") emit(r, key, true);
      }
    }
    return;
  }
  // 工具输出条目含 function_call_output 与 custom_tool_call_output 两种；文本都在 output 字段。
  const output = proto === "responses" && isToolOutputItem(item, proto);
  if (proto === "responses" && !output && item.type && item.type !== "message") return;
  const tool = output || (proto === "chat" && isChatResultRow(item));
  const key = output ? "output" : "content";
  const content = item[key];
  if (typeof content === "string") { emit(item, key, tool); return; }
  if (!Array.isArray(content) || content.length > 256) return;
  for (const b of content) {
    if (!take()) return;
    if (!b || signed(b)) continue;
    if (proto === "anthropic" && b.type === "tool_result") {
      if (b.is_error === true) continue;
      if (typeof b.content === "string") emit(b, "content", true);
      else if (Array.isArray(b.content) && b.content.length <= 256) {
        for (const p of b.content) {
          if (!take()) return;
          if (p && !signed(p) && p.type === "text" && typeof p.text === "string") emit(p, "text", true);
        }
      }
    } else if ((b.type === "text" || (proto === "responses" && (b.type === "input_text" || b.type === "output_text")))
      && typeof b.text === "string") emit(b, "text", tool);
  }
}

