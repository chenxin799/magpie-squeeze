// Protocol-specific part of the read-only historyPrune preflight. Field owners are recorded at
// their result site. Pair in one pass over rows, then examine each eligible result once. `spend`
// belongs to the caller's request-wide budget; exhaustion throws before any request mutation.
const isObject = x => x !== null && typeof x === "object" && !Array.isArray(x);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const payloadKeys = new Set(["stdout", "output", "result", "content"]);
const statusKeys = new Set(["exit_code", "exitCode", "returncode", "return_code", "ok", "success", "status", "error", "is_error"]);
const unsupported = () => { throw new Error("unsupported historyPrune payload"); };

// Count UTF-8 as it would appear in the text (before JSON quoting), including unpaired surrogates.
function bytes(text, spend, prepaid = false) {
  const len = text.length;
  if (!prepaid) spend(1 + len);
  // Pure ASCII (no code unit >= 0x80) is one UTF-8 byte per code unit; skip the branchy
  // surrogate/multibyte loop. Anything else resumes the original counting at the first
  // non-ASCII unit, where all preceding ASCII units contributed 1 byte each.
  let i = 0;
  while (i < len && text.charCodeAt(i) < 128) i++;
  if (i === len) return len;
  let n = i;
  for (; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) n++;
    else if (c < 2048) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// null = no success evidence, false = veto (even against an explicit protocol success).
function verdict(o, spend, nestedLevel) {
  let signal = null;
  for (const key in o) {
    spend(1 + key.length);
    const v = o[key];
    if (key === "ok" || key === "success") {
      if (v !== true) return false;
      signal = signal || key + " true";
    } else if (key === "is_error") {
      // Only an Anthropic tool_result wrapper defines this as a success signal.
      if (v !== false) return false;
    } else if (key === "error") {
      if (v !== false) return false;
      signal = signal || "error false";
    } else if (key === "status") {
      if (typeof v !== "string" || v.length > 7 || !["success", "ok", "passed"].includes(v.toLowerCase())) return false;
      signal = signal || "status " + v.toLowerCase();
    } else if (statusKeys.has(key)) {
      if (v !== 0 && v !== "0") return false;
      signal = signal || "exit_code 0";
    } else if (payloadKeys.has(key)) {
      if (typeof v !== "string" || textVerdict(v, spend, nestedLevel + 1) === false) return false;
    } else if (key === "stderr") {
      if (v !== "") return false;
    } else if (key !== "tool" || typeof v !== "string") {
      // Unknown status/termination flags and structured payloads are outside this format.
      return false;
    }
  }
  return signal;
}

function textVerdict(text, spend, level) {
  // Avoid scanning every plain-text stdout just to inspect its first nonblank character.
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) { spend(1); start++; }
  if (text[start] !== "{" && text[start] !== "[") return null;
  if (text[start] !== "{" || level > 2 || text.length > 262144) return false;
  spend(1 + 3 * text.length); // parse, canonical re-encode, compare
  let o;
  try { o = JSON.parse(text); } catch { return false; }
  if (!isObject(o)) return false;
  // Only flat canonical JSON envelopes. Reject duplicate keys (JSON.parse keeps the last), number
  // underflow rounded to zero, and malformed/unknown evidence instead of falling back to is_error.
  for (const key in o) {
    spend(1 + key.length);
    if (typeof o[key] === "object") return false;
  }
  if (JSON.stringify(o) !== text) return false;
  return verdict(o, spend, level);
}

// Count arbitrary textual leaves in a structured Gemini *payload*, including a structured error.
// Identity/status metadata is excluded. Unknown payload fields can contribute bytes but are never
// writable. Arrays/objects from the incoming JSON have already passed the shared depth/node gate.
// Returns both units: UTF-8 bytes (what planPrune's trigger/target count) and UTF-16 chars
// (what the char-denominated stages — the egress gate — count). The two must never be
// confused: for non-ASCII text they differ by up to 3x.
function payloadBytes(value, spend) {
  spend(1);
  if (typeof value === "string") return { bytes: bytes(value, spend), chars: value.length };
  if (!value || typeof value !== "object") return { bytes: 0, chars: 0 };
  let n = 0, c = 0;
  for (const key in value) {
    spend(1 + key.length);
    const sub = payloadBytes(value[key], spend);
    n += sub.bytes;
    c += sub.chars;
  }
  return { bytes: n, chars: c };
}

function flagsSafe(wrapper, keys, spend) {
  for (const k in wrapper) {
    spend(1 + k.length);
    if (!keys.includes(k)) return false;
  }
  return true;
}
const anthKeys = ["type", "tool_use_id", "content", "is_error"];
const chatKeys = ["role", "tool_call_id", "name", "content"];
const responsesKeys = ["type", "call_id", "id", "status", "output"];
const geminiKeys = ["id", "name", "response"];
const responseCallKeys = ["id", "type", "status", "call_id", "name", "arguments", "input"];
// A function_call carries `arguments`; a custom_tool_call carries freeform `input`. Both must be
// present and be strings, and the other form must be absent, or the call is not the type it claims (R6).
function callShapeOK(item, spend) {
  const custom = item.type === "custom_tool_call";
  const need = custom ? "input" : "arguments";
  const other = custom ? "arguments" : "input";
  spend(2);
  return own(item, need) && typeof item[need] === "string" && !own(item, other);
}
const namedContentKeys = ["role", "content"];
const chatCallKeys = ["id", "type", "function"];
const functionKeys = ["name", "arguments"];
const toolUseKeys = ["type", "id", "name", "input"];
const geminiRowKeys = ["role", "parts"];
const geminiCallKeys = ["name", "args", "id"];
const geminiPartKeys = ["functionCall", "function_call", "functionResponse", "function_response"];

export function collectResults(rows, proto, spend, prepaidPredicate) {
  const groups = [];
  const calls = new Map(), outputs = new Map();
  let group = null, lastModel = -1, lastResponseCall = -2, totalBytes = 0, totalChars = 0, row;

  function startModel(i, responseCall = false) {
    lastModel = i;
    if (!(responseCall && i === lastResponseCall + 1)) {
      group = { last: i, open: true, valid: true, pending: new Map(), count: 0, results: [] };
      groups.push(group);
    }
    if (responseCall) lastResponseCall = i;
    group.last = i;
  }
  // Explicit IDs must be globally unambiguous, including duplicates discovered *after* a window
  // closed. An ID-less Gemini match is local to a singleton call followed by a singleton result.
  function note(map, id) {
    if (map.has(id)) {
      const previous = map.get(id);
      if (previous) previous.valid = false;
      if (group) group.valid = false;
    } else map.set(id, group);
  }
  function identity(id) {
    if (id === undefined && proto === "gemini") return true;
    if (typeof id !== "string" || !id.length || id.length > 256) return false;
    spend(4 * id.length + 1); // ID comparisons, global uniqueness and the per-window lookup
    return true;
  }
  function named(name) {
    if (typeof name !== "string" || name.length === 0 || name.length > 128) return false;
    spend(2 * name.length + 1);
    return true;
  }
  function addCall(type, id, name, valid) {
    spend(1);
    group.count++;
    // Record the explicit id *before* validating the name, so a later malformed call that reuses a
    // historical id still invalidates the earlier group instead of letting it prune (R7).
    if (identity(id) && id !== undefined) note(calls, id);
    if (!identity(id) || !named(name)) { group.valid = false; return; }
    if (!valid || group.pending.has(id)) group.valid = false;
    group.pending.set(id, { type, name });
  }
  function addResult(type, id, name, valid, signal, response, finished) {
    spend(1);
    if (finished === undefined) finished = true; // a paired result is a finished exchange even if it failed
    // `valid` = own result row is well-formed; `finished` = the pair is a completed exchange.
    // A non-completed status leaves the window incomplete but must NOT drop byte accounting.
    const r = { row, valid, signal, response, fields: [] };
    if (!identity(id)) {
      if (group) group.valid = false;
      return r;
    }
    if (id !== undefined) note(outputs, id);
    if (!group) return r;
    group.results.push(r);
    const c = group.pending.get(id);
    if (!group.open || !c || c.type !== type || (name !== undefined && (!named(name) || name !== c.name))
      || (proto === "gemini" && (name === undefined || (id === undefined && group.count !== 1)))
      || !finished) {
      // A non-completed output leaves the window unfinished. Keeping the call pending here means the
      // group is *not* a complete "latest" turn, so the real latest complete turn stays protected (R8).
      group.valid = false;
    } else {
      group.pending.delete(id);
      r.name = c.name;
    }
    return r;
  }
  function field(r, obj, key) {
    if (typeof obj[key] !== "string") unsupported();
    const text = obj[key];
    const prepaid = prepaidPredicate ? !!prepaidPredicate(obj, key, text) : false;
    const n = bytes(text, spend, prepaid);
    totalBytes += n;
    totalChars += text.length; // same fields, UTF-16 chars — see totalBytes above
    r.fields.push({ obj, key, bytes: n });
  }
  function content(r, obj, key) {
    if (typeof obj[key] === "string") { field(r, obj, key); return; }
    if (!Array.isArray(obj[key])) unsupported();
    for (const p of obj[key]) {
      spend(1);
      if (!isObject(p)) unsupported();
      if (p.type === "text" || (proto === "responses" && ["input_text", "output_text"].includes(p.type))) {
        field(r, p, "text");
        if (!flagsSafe(p, ["type", "text"], spend)) r.valid = false;
      } else if (p.type === "image" || p.type === "image_url" || p.type === "input_image") {
        r.valid = false; // enumerate its text siblings for the watermark, keep the mixed result
      } else unsupported(); // can't certify either the owner or the tool-text total
    }
  }
  function closeWindow() { if (group) group.open = false; }

  for (let i = 0; i < rows.length; i++) {
    spend(1);
    row = i;
    const item = rows[i];
    if (!isObject(item)) unsupported();
    if (proto === "responses") {
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        startModel(i, true);
        addCall(item.type, item.call_id, item.name, flagsSafe(item, responseCallKeys, spend)
          && callShapeOK(item, spend) && (item.status === undefined || item.status === "completed"));
      } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        const type = item.type === "function_call_output" ? "function_call" : "custom_tool_call";
        const valid = flagsSafe(item, responsesKeys, spend);
        const finished = valid && (item.status === undefined || item.status === "completed");
        content(addResult(type, item.call_id, undefined, valid, null, undefined, finished), item, "output");
      } else if (item.type === "message" || !item.type) {
        if (item.role === "assistant") startModel(i);
        else if (["user", "system", "developer"].includes(item.role)) closeWindow();
        else unsupported();
      } else if (item.type === "reasoning") {
        // Reasoning items carry encrypted/signed state but no tool payload. They neither open nor
        // close a tool window, so pairing around them is unchanged, and they are never rewritten.
      } else unsupported(); // built-in tools or item_reference: boundaries unknown
    } else if (proto === "chat") {
      if (item.role === "assistant") {
        startModel(i);
        if (own(item, "function_call")) group.valid = false;
        if (item.tool_calls !== undefined) {
          if (!Array.isArray(item.tool_calls)) unsupported();
          for (const c of item.tool_calls) {
            spend(1);
            if (!isObject(c)) unsupported();
            addCall("function", c.id, c.function && c.function.name, c.type === "function" && isObject(c.function)
              && flagsSafe(c, chatCallKeys, spend) && flagsSafe(c.function, functionKeys, spend));
          }
        }
      } else if (item.role === "tool" || item.role === "function") {
        // Name-only legacy Chat results still contribute to the watermark.
        content(addResult("function", item.tool_call_id, item.name,
          item.role === "tool" && flagsSafe(item, chatKeys, spend), null), item, "content");
      } else if (["user", "system", "developer"].includes(item.role)) closeWindow();
      else unsupported();
    } else if (proto === "anthropic") {
      if (item.role === "assistant") startModel(i);
      else if (item.role !== "user") unsupported();
      const rowSafe = flagsSafe(item, namedContentKeys, spend);
      let resultRow = false;
      if (Array.isArray(item.content)) {
        for (const b of item.content) {
          spend(1);
          if (!isObject(b)) unsupported();
          if (item.role === "assistant" && b.type === "tool_use") addCall("tool_use", b.id, b.name, rowSafe && flagsSafe(b, toolUseKeys, spend));
          else if (item.role === "user" && b.type === "tool_result") {
            resultRow = true;
            // Anthropic omits `is_error` on success and only sets it on error; `false` is an explicit
            // form of the same signal. Any other value (true, "false", 1, null) is unknown or a failure.
            const succeeded = b.is_error === undefined || b.is_error === false;
            const valid = rowSafe && flagsSafe(b, anthKeys, spend) && succeeded;
            const r = addResult("tool_use", b.tool_use_id, undefined, valid, succeeded ? "is_error false" : null);
            content(r, b, "content");
          } else if (b.type === "thinking" || b.type === "redacted_thinking") {
            // Thinking blocks are preserved verbatim; never rewritten.
          } else if (b.type !== "text" && b.type !== "image") unsupported();
        }
      } else if (typeof item.content !== "string") unsupported();
      if (item.role === "user" && !resultRow) closeWindow();
    } else if (proto === "gemini") {
      if (item.role === "model") startModel(i);
      else if (item.role !== "user") unsupported();
      if (!Array.isArray(item.parts)) unsupported();
      const rowSafe = flagsSafe(item, geminiRowKeys, spend);
      let resultRow = false;
      for (const p of item.parts) {
        spend(1);
        if (!isObject(p)) unsupported();
        const fc = p.functionCall || p.function_call, fr = p.functionResponse || p.function_response;
        if (fc || fr) {
          if ((fc && fr) || (p.functionCall && p.function_call) || (p.functionResponse && p.function_response)) unsupported();
          const partSafe = rowSafe && flagsSafe(p, geminiPartKeys, spend);
          if (fc && item.role === "model" && isObject(fc)) addCall("function", fc.id, fc.name, partSafe && flagsSafe(fc, geminiCallKeys, spend));
          else if (fr && item.role === "user" && isObject(fr.response)) {
            resultRow = true;
            const r = addResult("function", fr.id, fr.name, partSafe && flagsSafe(fr, geminiKeys, spend), null, fr.response);
            for (const key in fr.response) {
              spend(1 + key.length);
              if (payloadKeys.has(key) && typeof fr.response[key] === "string") field(r, fr.response, key);
              else if (key === "error" || (!statusKeys.has(key) && key !== "tool")) {
                const pb = payloadBytes(fr.response[key], spend);
                totalBytes += pb.bytes;
                totalChars += pb.chars;
              }
            }
          } else unsupported();
        } else if (typeof p.text !== "string" && !p.inlineData && !p.inline_data && !p.fileData && !p.file_data) unsupported();
      }
      if (item.role === "user" && !resultRow) closeWindow();
    } else unsupported();
  }

  const complete = g => g.valid && g.count > 0 && g.pending.size === 0 && g.last < lastModel;
  let latest = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    spend(1);
    if (complete(groups[i])) { latest = i; break; }
  }
  const candidates = [];
  for (let i = 0; i < latest; i++) {
    spend(1);
    const g = groups[i];
    if (!complete(g)) continue;
    for (const r of g.results) {
      spend(1);
      if (!r.valid) continue;
      const signal = r.response ? verdict(r.response, spend, 0) : r.signal;
      if (r.response && !signal) continue; // Gemini requires explicit success on the response envelope
      const start = candidates.length;
      for (const f of r.fields) {
        spend(1);
        // Gemini's envelope already checked every payload string, including embedded JSON vetoes.
        const local = r.response ? null : textVerdict(f.obj[f.key], spend, 0);
        if (local === false || !(local || signal)) {
          candidates.length = start; // any contradictory/incomplete sibling keeps the whole result
          break;
        }
        candidates.push({ ...f, row: r.row, signal: local || signal, name: r.name });
      }
    }
  }
  return { totalBytes, totalChars, candidates };
}
