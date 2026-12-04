// Last-row structure invariance (R1/R6). F writes tool-output TEXT only. Blanking exactly those
// text fields on every row must leave the rest byte-identical: tool/result IDs (call_id,
// tool_use_id, tool_call_id), signatures, roles/types and non-target fields. A wrong ID or a
// rewritten non-target field changes the digest; a legitimate text-only rewrite does not.

function rowsOf(body, protocol) {
  return protocol === "responses" ? body.input : protocol === "gemini" ? body.contents : body.messages;
}
function isToolOutputItem(item, proto) {
  return proto === "responses" && item && typeof item === "object"
    && (item.type === "function_call_output" || item.type === "custom_tool_call_output");
}
function clone(v) { return JSON.parse(JSON.stringify(v)); }

// Blank only the visitable tool-output TEXT of one row.
export function stripToolText(row, protocol) {
  const c = clone(row);
  if (protocol === "gemini") {
    for (const p of c.parts || []) {
      if (!p || typeof p !== "object") continue;
      if (typeof p.text === "string") p.text = "";
      const r = (p.functionResponse || p.function_response)?.response;
      if (r && typeof r === "object" && r.error == null) for (const k of ["output", "result", "content", "stdout"]) if (typeof r[k] === "string") r[k] = "";
    }
    return c;
  }
  const output = isToolOutputItem(c, protocol);
  const key = output ? "output" : "content";
  const content = c[key];
  if (typeof content === "string") { c[key] = ""; return c; }
  if (!Array.isArray(content)) return c;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (protocol === "anthropic" && b.type === "tool_result") {
      if (typeof b.content === "string") b.content = "";
      else if (Array.isArray(b.content)) for (const p of b.content) if (p && p.type === "text" && typeof p.text === "string") p.text = "";
    } else if (typeof b.text === "string") b.text = "";
  }
  return c;
}

// True iff the two bodies have the same rows and, per row, identical structure after text blanking.
export function structurePreserved(before, after, protocol) {
  const a = rowsOf(before, protocol), b = rowsOf(after, protocol);
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (JSON.stringify(stripToolText(a[i], protocol)) !== JSON.stringify(stripToolText(b[i], protocol))) return false;
  }
  return true;
}
