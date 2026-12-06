// Request-local candidate retrieval, QUERY-FIRST: instead of building a cold block index over all
// history, take a few deterministic whole-line probes from the current text and locate history
// fields with a native literal indexOf. A field that contains a whole probe becomes a candidate; the
// caller's v0.3.1 monotone line diff then verifies equality and renders the actual source ranges, so
// the probe is only a candidate filter, never an equality claim. Every budget is charged before the
// corresponding read/allocation and a spent budget stops F (the caller then keeps the verified
// v0.3.1 result).
export const limits = Object.freeze({ index: 1 << 18, scan: 1 << 18, fields: 128, blocks: 8192,
  postings: 1024, lookups: 8192, queries: 64, attempts: 4, probes: 32768, slots: 131072, compare: 1 << 21 });
const FIELD = 65536, BUCKET = 8;
// Query-first probe geometry (deterministic; bounded by existing caps too).
const MAX_PROBES = 8;
const PROBE_LINES = 6;
const PROBE_BYTES = 2048;

// Same reserved marker families as the independent A verifier (textlib.hasRewriteMarker).
// A literal that looks like any of them could be misread as a rewrite, an expanded image
// payload or a truncation, so a field carrying one is never used or rewritten by F.
const MARKERS = [
  /\[identical to [^\n]*?, \d+ chars omitted\]/,
  /\[(?:leading|trailing) \d+ chars repeated from [^\n]*?, omitted\]/,
  /\[\.\.\. [^\n]*?lines omitted\]/,
  /\[…[^\n]*?已省略 \d+ 行\]/,
  /\[与(?:前文重复的[前末] \d+ 字符已省略，见[^\n]*?|[^\n]*?完全重复，已省略 \d+ 字符)\]/,
  /\.\.\.\[(?:truncated\b|\d+ more chars still omitted)/,
  /…\[已截断/,
  /\[(?:duplicate image omitted|historical image omitted|重复图片，已省略|历史图片，已省略)\]/,
  /\[\d+(?:\.\d+)? MB image left out here: [^\]\r\n]*\]/,
  /\[stale snapshot: \d+ chars of "[^"\r\n]*" superseded by message \d+ text \d+\]/,
  // Tool-aware structured distillation (0.5.0 AC3): an omission marker written by
  // squeeze.structured.js. A field carrying one is never used or rewritten by the chunks search.
  /\.\.\.\[structured trim:/,
  /\[input pruned: [^\n]*?\]/,
];
// Search the whole field. This runs only at index-build time (or once per rewritten target),
// always after the field's characters were charged against a budget, so total work is bounded.
export function hasRewriteMarker(text) {
  for (const re of MARKERS) if (re.test(text)) return true;
  return false;
}

// Numeric lookup keys keep engine-internal string comparisons out of F's match
// budget. Collisions can cost recall; the exact comparison in multiHunk cannot omit
// a different line. Hash reads are included in the candidate scan reservation.
export function lineKey(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return hash;
}

// One pass, no split, slice or line array. Charge the entire field before reading its
// first code unit. Keep LF, CR and surrogate halves in the hash.
export function chunks(text, work, emit, budget = "scan") {
  const n = text.length;
  if (n > FIELD || !work.take(budget, n)) return null;
  const P = 16777619, S = 2166136261;
  let lineHash = S, blockHash = S, lines = 0, blockLines = 0, start = 0, i = 0;
  while (i < n) {
    let c = text.charCodeAt(i++);
    // Inlined FNV-1a (a call per code unit dominated the build cost); same math.
    lineHash = Math.imul(lineHash ^ c, P) >>> 0;
    if (c !== 10 && i !== n) continue;
    lines++; blockLines++;
    blockHash = Math.imul(blockHash ^ lineHash, P) >>> 0;
    if ((blockLines >= 3 && lineHash % 13 === 0) || blockLines === 40 || i === n) {
      if (!work.take("blocks", 1)) return null;
      if (i - start >= 40 && emit(blockHash) === false) return null;
      blockHash = S; blockLines = 0; start = i;
    }
    lineHash = S;
  }
  return { lines };
}

export class ChunkSearch {
  constructor(scanMax) {
    this.max = { ...limits, index: Math.min(scanMax, limits.index), scan: Math.min(scanMax, limits.scan) };
    this.used = Object.fromEntries(Object.keys(limits).map(k => [k, 0]));
    this.stopped = null;
    this.sources = [];
    this.accepted = 0;
    this.builtFields = 0;
  }
  take(key, n) {
    if (this.stopped) return false;
    if (n > this.max[key] - this.used[key]) { this.stopped = key; return false; }
    this.used[key] += n;
    return true;
  }
  remember(entry) {
    if (entry.text.length >= 256 && entry.text.length <= FIELD && this.take("fields", 1)) this.sources.push(entry);
  }
  // QUERY-FIRST prototype: do not build a cold block index. Instead, take a few deterministic
  // full-line probes from the current text and run native literal indexOf against history fields,
  // charging every scanned source character BEFORE the read. A field must contain a whole probe
  // (and later pass the exact multiHunk line diff) to win an attempted-diff slot. Marker-bearing
  // fields are only marker-scanned when they actually become candidates (never a wasted full pass).
  // All existing per-request caps still apply; a spent cap stops F and keeps 0.3.1.
  // Entity-label staleness (squeeze.stale.js): when the 6-line probe finds
  // nothing AND the caller passed an entity key, a second pass tries a 3-line
  // probe against same-entity sources only. A re-read of an edited file may
  // share no 6 consecutive lines with its earlier copy, but it still shares
  // 3-line runs — and the entity match already identifies which history field
  // the content came from, so the shorter probe is evidence, not a guess. The
  // multiHunk diff still verifies the candidate afterwards, so a 3-line hit
  // that does not diff costs an attempt, never a wrong rewrite. The fallback
  // never runs when the 6-line pass found anything (existing behaviour is
  // preserved exactly), and it pre-checks the remaining budgets instead of
  // spending them: a source it cannot afford is skipped, never a stop.
  probeCandidates(text, tried, entityKey) {
    // Target line starts (bounded by FIELD); charge one target scan for marker+line work.
    if (!this.take("scan", text.length)) return null;
    const starts = [0];
    for (let i = text.indexOf("\n"); i !== -1 && starts.length <= 4096; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    const L = starts.length;
    if (L < 3) return [];
    const need = Math.min(PROBE_LINES, L);
    // Central-first spread of probe start positions: the middle of a shifted body is most likely to
    // be preserved, so try it first; then quarter points, etc. Deterministic.
    const centers = [];
    const span = L - need;
    const mid = span / 2;
    for (let j = 0; j < MAX_PROBES; j++) {
      const off = j === 0 ? 0 : (j % 2 ? Math.ceil(j / 2) : -Math.ceil(j / 2)) * (span + 1) / (MAX_PROBES);
      centers.push(Math.max(0, Math.min(span, Math.round(mid + off))));
    }
    const candidates = new Map(); // entry -> hit count
    for (const st of centers) {
      if (this.stopped) break;
      if (!this.take("probes", 1)) break;
      // Build the probe: `need` contiguous full lines, capped at PROBE_BYTES, ending at a line end.
      let end = st + need < L ? starts[st + need] : text.length;
      if (end - starts[st] > PROBE_BYTES) end = Math.min(end, starts[st] + PROBE_BYTES);
      let probe = text.slice(starts[st], end);
      if (!probe.endsWith("\n")) { const k = probe.lastIndexOf("\n"); if (k < 0) continue; probe = probe.slice(0, k + 1); }
      if (probe.length < 24) continue;
      for (const entry of this.sources) {
        if (tried.has(entry) || candidates.has(entry) || entry.text.length > FIELD) continue;
        if (!this.take("lookups", 1)) return candidates;
        if (!this.take("index", entry.text.length)) return candidates; // charge BEFORE indexOf
        if (entry.text.indexOf(probe) >= 0) candidates.set(entry, (candidates.get(entry) || 0) + 1);
      }
    }
    if (candidates.size === 0 && entityKey && !this.stopped) {
      // Same-entity 3-line probes. Only sources carrying this entity are
      // scanned, at most 4 centers, and only while the budgets afford them:
      // every charge below is pre-checked against the remaining budget, so
      // this pass can never set `stopped` or disturb the 6-line outcome.
      const same = this.sources.filter((e) => e.entity === entityKey);
      const shortNeed = Math.min(3, L);
      for (let j = 0; j < Math.min(4, centers.length) && same.length; j++) {
        const st = centers[j];
        if (this.used.probes + 1 > this.max.probes) break;
        let end = st + shortNeed < L ? starts[st + shortNeed] : text.length;
        if (end - starts[st] > PROBE_BYTES) end = Math.min(end, starts[st] + PROBE_BYTES);
        let probe = text.slice(starts[st], end);
        if (!probe.endsWith("\n")) { const k = probe.lastIndexOf("\n"); if (k < 0) continue; probe = probe.slice(0, k + 1); }
        if (probe.length < 24) continue;
        this.take("probes", 1);
        for (const entry of same) {
          if (tried.has(entry) || candidates.has(entry) || entry.text.length > FIELD) continue;
          if (this.used.lookups + 1 > this.max.lookups) break;
          if (this.used.index + entry.text.length > this.max.index) continue;
          this.take("lookups", 1);
          this.take("index", entry.text.length);
          if (entry.text.indexOf(probe) >= 0) candidates.set(entry, (candidates.get(entry) || 0) + 1);
        }
      }
    }
    return candidates;
  }
  choose(text, floor, tried, diff, shorter, precheckedAgainstText = false, proofOut, entityKey) {
    if (this.stopped || text.length < 256 || text.length > FIELD || !this.take("queries", 1)
        || !this.sources.some(e => !tried.has(e))) return null;
    if (this.take("index", text.length)) { if (hasRewriteMarker(text)) return null; } else return null;
    const cands = this.probeCandidates(text, tried, entityKey);
    if (cands === null || this.stopped || cands.size === 0) return null;
    const tLines = 1 + (text.match(/\n/g) || []).length;
    const ranked = [...cands.entries()].sort((a, b) => b[1] - a[1] || b[0].text.length - a[0].text.length);
    let best = null, bestProof = null;
    for (const [entry] of ranked) {
      if (this.stopped) break;
      // Marker check only on a real candidate (charge its scan); a marker-bearing source is dropped.
      if (!this.take("index", entry.text.length)) break;
      if (hasRewriteMarker(entry.text)) continue;
      const eLines = 1 + (entry.text.match(/\n/g) || []).length;
      if (!this.take("attempts", 1) || !this.take("slots", 16 * (eLines + tLines) + 16)
          || !this.take("compare", 16 * (entry.text.length + text.length) + 2 * floor.length)) break;
      // Per-candidate local proof only when the caller supplied proofOut (F path); legacy => null, no alloc.
      const candProof = proofOut ? {} : null;
      const out = diff(text, entry, this, candProof);
      if (this.stopped) return null;
      // A candidate is accepted only if byte-shorter. The ONLY shortcut (F-internal via
      // precheckedAgainstText) is the FIRST candidate when multiHunk reported a LOCAL strict proof
      // (candProof && candProof.proven && candProof.out === out). Everything else compares exactly.
      const reuseLocalProof = candProof !== null && precheckedAgainstText && best === null && floor === text
        && candProof.proven === true && candProof.out === out;
      if (out !== null && (reuseLocalProof ? true : shorter(out, best ?? floor))) { best = out; bestProof = candProof; }
    }
    // Fallback contract: if ANY per-request cap was spent mid-search (attempts/slots/compare after a
    // `best` was already found, or a candidate's scan), the search is incomplete — do NOT ship the
    // partial best. Return null so the caller keeps the verified 0.3.1 result. Exhaustion is
    // deterministic (complete-or-fallback), never a budget-dependent subset.
    if (this.stopped) return null; // incomplete -> whole-field fallback; proof NOT delivered
    if (best !== null) {
      this.accepted++;
      // deliver ONLY the winning candidate's local proof, and only when the compared string IS this best
      // (a complete, fully-formed result). Otherwise no proof (the caller uses the byte gate).
      if (proofOut && bestProof && bestProof.proven === true && bestProof.out === best) {
        proofOut.proven = true; proofOut.out = best;
      }
    }
    return best;
  }
}

