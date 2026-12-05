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
      if (!r || typeof r !== "object" || r.error != null) continue;
      for (const key of ["output", "result", "content", "stdout"]) {
        if (typeof r[key] === "string") emit(r, key, true);
      }
    }
    return;
  }
  // 工具输出条目含 function_call_output 与 custom_tool_call_output 两种；文本都在 output 字段。
  const output = proto === "responses" && isToolOutputItem(item, proto);
  if (proto === "responses" && !output && item.type && item.type !== "message") return;
  const tool = output || (proto === "chat" && item.role === "tool");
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

