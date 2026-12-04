import { isToolOutputItem } from "./squeeze.images.js";

export function signed(block) {
  return block && (block.thought === true || block.thoughtSignature != null
    || block.thought_signature != null || block.signature != null);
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

