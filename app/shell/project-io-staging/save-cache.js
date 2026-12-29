"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// WaffleSaveCache: incremental encoding of private editor snapshots.
//
// The snapshot text follows WaffleECO.serialize(p) (eco.js, "layout 2"): keys sorted at every level;
// the project and its containers down to depth 3 one entry per line (two-space indent); each
// deeper value one minified line unless longer than LINE; non-integer numbers below 1e9 to 12
// significant digits. This module produces exactly that text as a list of segments,
// re-serialising only what changed:
//
//   * Containers above FRONTIER (the project, its documents, each document's fields and arrays)
//     are laid out here, the way JSON.stringify(…, null, 2) lays them out.
//   * Nodes at depth FRONTIER (each board item, each library pad, …) are cached. A node is
//     re-serialised only when its compact JSON.stringify differs from the cached one; the check
//     costs one native stringify per node, the canonical text is reused. Undo (undo-store.js)
//     patches the project in place, so unchanged nodes keep their identity; the second index,
//     keyed by the compact text, covers paths that replace objects (a reload, the editor's
//     whole-project snapshot fallback).
//   * An entry keeps its compact text only, and a document item's is the undo journal's own string
//     for the item where the journal holds the same text (elementText, or the value an edit
//     recorded): the cache adds no copy of it. The canonical text is laid out again from the compact
//     text when a chunk that holds it is written (the journal restores an item from that same text,
//     so the two agree; another node's is checked to agree when its entry is made, else kept), and
//     a recovery draft keeps no node text once its chunks are written.
//
// A state is {segs, bytes, total, ents}: segs.join("") is the canonical text, bytes[i] is the
// UTF-8 length of segs[i] and total their sum. diff(a, b) turns two states into byte-range hunks
// (prefix/suffix trim, then index-aligned or Myers alignment of the segments), so a one-object
// edit on a 25k-object board becomes a patch of a few hundred bytes.
//
//   WaffleSaveCache.state(p)            -> state (urgent, one go)
//   WaffleSaveCache.job(p, {journal})   -> {step(ms) -> done, result()} (sliced)
//   WaffleSaveCache.draft(p, prev, {journal}) -> {step(ms) -> done, result()} (a recovery draft cut
//                                        into chunks, made from the previous one: drafts below)
//   WaffleSaveCache.text(state)         -> canonical text;  serialize(p) -> text
//   WaffleSaveCache.textOf(object)      -> the compact JSON text held for an object read, else undefined
//   WaffleSaveCache.diff(a, b)          -> {size, length, hunks: [[at, del, text]], bytes}
//   WaffleSaveCache.create()            -> an independent instance (tests)
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleSaveCache = (() => {
  const FRONTIER = 4, LINE = 1024, MAX_D = 64, MERGE_GAP = 256, BIG_KEY = 8192;
  const NONASCII = /[^\x00-\x7f]/;
  const NEEDS_QUOTING = /["\\\x00-\x1f\ud800-\udfff]/;
  const PADS = [];
  const pad = n => PADS[n] ??= " ".repeat(n);
  const skip = x => x === undefined || typeof x === "function" || typeof x === "symbol";
  // The same transforms WaffleECO.serialize uses (eco.js num(), sorted(), layout()).
  const num = Waffle.projectNumber;
  const prim = v => JSON.stringify(typeof v === "number" ? num(v) : v);
  function sorted(v) {
    if (typeof v === "number") return num(v);
    if (Array.isArray(v)) return v.map(sorted);
    if (v === null || typeof v !== "object") return v;
    const o = Object.create(null);
    for (const k of Object.keys(v).sort()) o[k] = sorted(v[k]);
    return o;
  }
  // Character (= UTF-8 byte) length of a non-negative integer < 1e9.
  function uintLen(n) {
    return n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : n < 100000 ? 5 : n < 1000000 ? 6 : n < 10000000 ? 7 : n < 100000000 ? 8 : 9;
  }
  // Character (= UTF-8 byte) length of JSON.stringify(num(x)) for a number x, without allocating
  // strings for integers or exact millionths in [1e-6, 1e6).
  function numLen(x) {
    if (!Number.isFinite(x)) return 4;
    const q = num(x);
    if (Number.isInteger(q)) {
      if (q === 0) return 1;
      if (q > 0 && q < 1e9) return uintLen(q);
      if (q < 0 && q > -1e9) return 1 + uintLen(-q);
      return String(q).length;
    }
    const neg = q < 0 ? 1 : 0, abs = neg ? -q : q;
    if (abs >= 1e-6 && abs < 1e6) {
      const m = Math.round(abs * 1e6);
      if (m / 1e6 === abs) {
        const ip = Math.floor(m / 1e6);
        let f = m - ip * 1e6, fl = 6;
        if (f % 1000 === 0) { f /= 1000; fl -= 3; }
        if (f % 100 === 0) { f /= 100; fl -= 2; }
        if (f % 10 === 0) fl -= 1;
        return neg + uintLen(ip) + 1 + fl;
      }
    }
    return String(q).length;
  }
  function arcsLength(n, sum, d) {
    if (!n) return 2;
    const min = n + 1 + sum;
    return d >= FRONTIER && min <= LINE ? min : 2 + 2 * d + n * (2 * d + 4) + sum;
  }
  // Formats a flat numeric array (region arcs) identically to layoutValue(sorted(arr), d)
  // without cloning through sorted(), discarding a minified JSON.stringify on large arrays,
  // or recursing into layoutValue/JSON.stringify per element.
  function formatArcs(arr, d) {
    const n = arr.length;
    if (!n) return "[]";
    const parts = new Array(n);
    const mayInline = d >= FRONTIER && n <= LINE >> 1;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = arr[i];
      if (typeof x !== "number") return layoutValue(sorted(arr), d);
      let s;
      if (Number.isFinite(x)) { const q = num(x); s = q === 0 ? "0" : String(q); }
      else s = "null";
      parts[i] = s;
      if (mayInline) sum += s.length;
    }
    if (mayInline && n + 1 + sum <= LINE) return "[" + parts.join(",") + "]";
    const inner = pad(2 * d + 2);
    return "[\n" + inner + parts.join(",\n" + inner) + "\n" + pad(2 * d) + "]";
  }
  // v is sorted(); d its depth (the project is 0). Values at depth >= FRONTIER fit on one line
  // when their minified text is at most LINE characters.
  function layoutValue(v, d) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (d >= FRONTIER && !(Array.isArray(v) && v.length > LINE >> 1)) { const m = JSON.stringify(v); if (m.length <= LINE) return m; }
    const inner = pad(2 * d + 2), outer = pad(2 * d);
    if (Array.isArray(v)) {
      if (!v.length) return "[]";
      const parts = new Array(v.length);
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        parts[i] = typeof x === "number" ? (Number.isFinite(x) ? (x === 0 ? "0" : String(x)) : "null") : skip(x) ? "null" : layoutValue(x, d + 1);
      }
      return "[\n" + inner + parts.join(",\n" + inner) + "\n" + outer + "]";
    }
    const keys = Object.keys(v).filter(k => !skip(v[k]));
    return keys.length ? "{\n" + inner + keys.map(k => JSON.stringify(k) + ": " + layoutValue(v[k], d + 1)).join(",\n" + inner) + "\n" + outer + "}" : "{}";
  }
  // UTF-8 length of a JSON text (JSON.stringify escapes lone surrogates, so pairs are whole).
  function utf8(s) {
    if (!NONASCII.test(s)) return s.length;
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1; else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }
  // A small string hash for chunk boundaries (stable for an item across edits: its id).
  const hash = s => WaffleGeometry.fnv1a(s);

  function create(env = {}) {
    const G = globalThis;
    // The chunks' boundaries: after a node whose hash has these bits clear, or at this many bytes
    // (env.chunkMask, env.chunkBytes: other sizes, for tests).
    const MASK = env.chunkMask ?? 63, MAX_BYTES = env.chunkBytes ?? 262144;
    let ids = new WeakMap(), byText = new Map(), held = 0;
    // Journal-certified documents (WaffleJournal.documentVersions): the item versions of each
    // document when a whole pass last read it. While the undo journal reports the same versions,
    // none of that document's items changed, so a later pass takes each item's cached entry by
    // identity without stringifying it again. After edits the journal names the items that changed
    // since that pass (recordedChanges): only those are read again, and the rest stay certified. A
    // project the store does not track, an edit it has not recorded yet, or a range of edits it can
    // no longer name reads every item.
    let certified = new WeakMap();
    const journal = () => G.WaffleJournal?.documentVersions ? G.WaffleJournal : null;
    const sameVersion = (a, b) => !!a && !!b && a.floor === b.floor && a.items === b.items;
    const largeEntries = new Set();
    const stats = {passes: 0, nodes: 0, made: 0, reused: 0, shared: 0, relaid: 0, ms: 0};
    const perf = () => G.performance?.now?.() ?? Date.now();

    // ---- serialisation -------------------------------------------------------------------
    // A node's compact text is its key; a long one (poured copper) is keyed by its length and a
    // 64-bit digest instead, so the cache does not hold a second copy of it.
    function keyOf(c) {
      if (c.length <= BIG_KEY) return c;
      return "\u0000" + c.length + ":" + WaffleGeometry.textDigest(c);
    }
    // An entry keeps no canonical text when its compact text is whole and gives it back: a document
    // item's always does (item: the journal restores an item from that text), another node's is
    // checked once, here.
    // madeText: the canonical text of the entry node() made last (null when it took a cached one).
    let madeText = null;
    function make(v, c, depth, raw = c, item = false) {
      const t = layoutValue(sorted(v), depth);
      const id = v && typeof v.id === "string" ? v.id : null;
      const lean = c === raw && (item || layoutValue(sorted(JSON.parse(raw)), depth) === t);
      const e = {c, t: lean ? null : t, b: utf8(t), d: depth, h: hash(id ?? (raw.length > 64 ? raw.slice(0, 32) + raw.slice(-32) : raw))};
      const previous = byText.get(c);
      if (previous) held -= c.length + (previous.t?.length ?? 0);
      byText.set(c, e); held += c.length + (e.t?.length ?? 0);
      if (e.t && e.t.length > BIG_KEY) largeEntries.add(e);
      stats.made++; madeText = t;
      return e;
    }
    // known: the journal's text for v, if any: when it is v's text, the entry keeps that string.
    function node(v, depth, known, item = false) {
      let raw = JSON.stringify(v);
      madeText = null;
      if (known !== undefined && known === raw) { raw = known; stats.shared++; }
      const c = keyOf(raw);
      let e = ids.get(v);
      if (e && e.c === c && e.d === depth) { stats.reused++; return e; }
      e = byText.get(c);
      if (!e || e.d !== depth) e = make(v, c, depth, raw, item); else stats.reused++;
      // A long node (poured copper) is found by its digest: the identity index would keep its text
      // (megabytes) alive for as long as an old copy of the object is (undo, motion), and saves it
      // nothing, since the digest is computed first either way. The content index is pruned.
      if (c === raw && (e.t === null || e.t.length <= BIG_KEY)) ids.set(v, e);
      return e;
    }
    // An entry's canonical text: kept, or laid out again from its compact text.
    // s: the text a segment holds for it, when it holds one.
    // (stats.relaid counts the texts laid out again)
    const layoutOf = (e, s) => s ?? e.t ?? (stats.relaid++, layoutValue(sorted(JSON.parse(e.c)), e.d));
    // The text of segment i of a list of segments (a node whose text is not held is laid out again).
    const segText = (segs, ents, i) => segs[i] ?? (ents[i] ? layoutOf(ents[i]) : segs[i]);
    const joinSegs = (segs, ents) => segs.map((x, i) => x ?? segText(segs, ents, i)).join("");
    // Whether segment i of one list has the very text of segment j of another, laying a node's text out
    // only when two different entries of one size are compared.
    function sameSeg(A, EA, i, B, EB, j) {
      const a = A[i], b = B[j], ea = EA[i], eb = EB[j];
      if (ea && eb) return ea === eb || ea.b === eb.b && layoutOf(ea, a) === layoutOf(eb, b);
      if (!ea && !eb) return a === b;
      return (ea ? layoutOf(ea, a) : a) === (eb ? layoutOf(eb, b) : b);
    }
    // Lays out containers above FRONTIER; frontier nodes become placeholders (filled by fill()).
    // The arcs of a region whose copper holds them (WafflePCBPours.copperArcs): a segment whose text is
    // the node text the arcs array would have here (layoutValue at depth d), made when asked (String()).
    // One per copper and depth, so an island that did not change keeps its segment and its chunk.
    // Its length (chars) is computed lazily from the copper's immutable runs without materialising text.
    let arcsSegments = new WeakMap(), runArcs = new WeakMap();
    function runArcsMeta(r) {
      let m = runArcs.get(r);
      if (m !== undefined) return m;
      const ra = r.arcs, n = ra.length;
      let tail = 0, plainRings = Number.isInteger(r.n) && r.n > 0;
      for (let i = 0; i < n; i += 5) {
        const ring = ra[i], a = ra[i + 1], b = ra[i + 2], c = ra[i + 3], e = ra[i + 4];
        if (typeof ring !== "number" || typeof a !== "number" || typeof b !== "number" || typeof c !== "number" || typeof e !== "number") {
          runArcs.set(r, null); return null;
        }
        if (plainRings && (!Number.isInteger(ring) || ring < 0 || ring >= r.n)) plainRings = false;
        tail += numLen(a) + numLen(b) + numLen(c) + numLen(e);
      }
      runArcs.set(r, m = {tail, count: n, plainRings});
      return m;
    }
    function arcsArrayChars(arr, d) {
      const n = arr.length;
      if (!n) return 2;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const x = arr[i];
        if (typeof x !== "number") return layoutValue(sorted(arr), d).length;
        sum += numLen(x);
      }
      return arcsLength(n, sum, d);
    }
    function arcsChars(copper, d) {
      const C = G.WafflePCBPours, runs = C?.copperRuns?.(copper);
      if (runs) {
        let total = 0, sum = 0, k = 0, ok = true;
        for (let rIdx = 0; rIdx < runs.length; rIdx++) {
          const r = runs[rIdx], ra = r.arcs;
          if (ra) {
            if (ra.length % 5 !== 0) { ok = false; break; }
            const m = runArcsMeta(r);
            if (!m) { ok = false; break; }
            total += m.count;
            sum += m.tail;
            if (m.plainRings && Number.isInteger(k) && k >= 0 && k + r.n <= 1e9 && uintLen(k) === uintLen(k + r.n - 1)) {
              sum += (m.count / 5) * uintLen(k);
            } else {
              for (let i = 0; i < ra.length; i += 5) sum += numLen(ra[i] + k);
            }
          }
          k += r.n;
        }
        if (ok) return arcsLength(total, sum, d);
      }
      return arcsArrayChars(C.copperArcs(copper), d);
    }
    class ArcsText {
      constructor(copper, d) { this.copper = copper; this.d = d; this._chars = -1; }
      get chars() { return this._chars < 0 ? (this._chars = arcsChars(this.copper, this.d)) : this._chars; }
      toString() { return formatArcs(G.WafflePCBPours.copperArcs(this.copper), this.d); }
    }
    function arcsSegment(copper, d) {
      let m = arcsSegments.get(copper);
      if (!m) arcsSegments.set(copper, m = new Map());
      if (!m.has(d)) m.set(d, new ArcsText(copper, d));
      return m.get(d);
    }
    // part: {value, depth}: that value alone, from a segment of its own to the end of its last.
    function layout(root, part = null) {
      const segs = [], nodes = [], owners = [], defs = [];
      const itemsOf = new Map(), library = Array.isArray(root?.library) ? root.library : null;
      if (Array.isArray(root?.documents)) for (const d of root.documents) if (d && Array.isArray(d.items)) itemsOf.set(d.items, d);
      let s = "", owner = null;
      // A region the pour engine holds as runs: each field its copper holds (WafflePCBPours.heldFields,
      // asked once per object) is a segment of its own, made from the copper (WafflePCBPours.copperOf)
      // and joined only if a text is wanted: the data text (role "text", String(copper)), or the true
      // arcs (role "arcs", arcsSegment).
      const copperOf = r => G.WafflePCBPours?.copperOf?.(r) || null, heldOf = r => G.WafflePCBPours?.heldFields?.(r) || null;
      const largeRegion = r => {
        const c = copperOf(r);
        if (c) return c.chars > LINE;
        return r && !Array.isArray(r) && typeof r.data === "string" && r.data.length > LINE && Object.prototype.propertyIsEnumerable.call(r, "data");
      };
      function walk(v, depth, expanded = false) {
        if (v === null || typeof v !== "object") { s += prim(v); return; }
        if (depth >= FRONTIER && !expanded) { segs.push(s); s = ""; nodes.push(v, depth, segs.length); owners.push(owner); segs.push(null); return; }
        const inner = pad(2 * depth + 2);
        if (Array.isArray(v)) {
          if (!v.length) { s += "[]"; return; }
          s += "[\n" + inner;
          // The elements of a document's items list carry that document (journal certification).
          const was = owner; owner = depth + 1 === FRONTIER ? itemsOf.get(v) || null : null;
          // Each definition of the library starts a segment and ends one (defs: [definition, first, end]),
          // so that a draft can lay it out again alone.
          const own = depth === 1 && v === library;
          for (let i = 0; i < v.length; i++) {
            if (i) s += ",\n" + inner;
            const x = v[i];
            if (skip(x)) s += "null";
            else if (own && x && typeof x === "object") { segs.push(s); s = ""; const first = segs.length; walk(x, depth + 1); segs.push(s); s = ""; defs.push(x, first, segs.length); }
            else walk(x, depth + 1, expanded && largeRegion(x));
          }
          owner = was;
          s += "\n" + pad(2 * depth) + "]";
          return;
        }
        let first = true;
        // Expanded frontier objects use the canonical sorted object's enumeration order, including integer keys.
        let keys = Object.keys(v).sort();
        if (expanded) {
          const order = Object.create(null);
          for (const k of keys) order[k] = true;
          keys = Object.keys(order);
        }
        const roles = expanded ? heldOf(v) : null, copper = roles && copperOf(v);
        for (const k of keys) {
          const role = roles?.[k], x = role ? copper : v[k];
          if (skip(x)) continue;
          s += (first ? "{\n" : ",\n") + inner + JSON.stringify(k) + ": ";
          first = false;
          // A long data string guarantees both this region and its pours array exceed LINE.
          // Keep the immutable encoded copper as a segment shared with the model. An edit to one
          // region then leaves the other regions' storage chunks and native patch ranges intact.
          if (role === "text") { segs.push(s + '"', x); s = '"'; }   // copper: base64, no quoting needed
          else if (role === "arcs") { segs.push(s, arcsSegment(x, depth + 1)); s = ""; }
          else if (expanded && k === "data") {
            if (NEEDS_QUOTING.test(x)) { segs.push(s, JSON.stringify(x)); s = ""; }
            else { segs.push(s + '"', x); s = '"'; }
          } else {
            const pours = depth + 1 === FRONTIER && k === "pours" && Array.isArray(x) && x.some(largeRegion);
            walk(x, depth + 1, pours);
          }
        }
        s += first ? "{}" : "\n" + pad(2 * depth) + "}";
      }
      if (part) { walk(part.value, part.depth); segs.push(s); return {segs, nodes, owners, defs}; }
      walk(root, 0);
      segs.push(s + "\n");
      return {segs, nodes, owners, defs};
    }
    // Sliced pass: step(ms) works for about ms and returns true when done.
    // o.journal: certify unchanged documents through the undo journal (autosave). Explicit saves and
    // serialize() read every item.
    // o.texts === false (a draft): a node segment whose entry keeps no text is left null (ents[i] says
    // what it is), and only the text of a node made in this pass is held, until its chunk is written.
    function job(p, o = {}) {
      const t0 = perf(), {segs, nodes, owners, defs} = layout(p), ents = new Array(segs.length), liveLarge = new Set(), texts = o.texts !== false, J = journal();
      // (the texts made in this pass, for equal nodes met again in it)
      const fresh = texts ? null : new Map();
      let i = 0, bj = 0, bytes = null, total = 0, spent = perf() - t0, done = null, owner = null, at = 0;
      stats.made = stats.reused = 0; stats.certified = 0;
      // Versions now, per document; a document whose versions are unchanged since the last pass
      // that read it is certified, and is certified again at the end only if they still hold.
      const U = o.journal ? journal() : null, at0 = new Map(), family0 = U?.familyVersion?.() ?? null;
      const versions = o.documentVersions || (U && (d => U.documentVersions(d, p)));
      if (versions && Array.isArray(p?.documents)) for (const d of p.documents) at0.set(d, versions(d));
      // trusted: per document, true (no item changed since the pass that certified it), a Set of the
      // items the journal says changed since then (every other item is certified), or false.
      const trusted = new Map();
      // still: the documents whose versions hold in this step (no edit is made while a step runs).
      const certifiedNow = (d, v, still) => {
        if (!d || !versions) return false;
        let t = trusted.get(d);
        if (t === undefined) {
          const now = at0.get(d), was = certified.get(d);
          t = sameVersion(now, was);
          if (!t && U && !o.documentVersions && now && was && now.floor === was.floor && was.seq != null) {
            const edits = U.recordedChanges?.(d, was.seq);
            if (edits?.ids && edits.seq === now.seq) t = new Set(edits.items.values());
          }
          trusted.set(d, t);
        }
        if (!t || t !== true && t.has(v)) return false;
        let holds = still.get(d);
        if (holds === undefined) still.set(d, holds = sameVersion(versions(d), at0.get(d)));
        return holds;
      };
      return {
        step(ms = Infinity) {
          if (done) return true;
          const t = perf(), still = new Map();
          while (i < nodes.length) {
            const v = nodes[i], depth = nodes[i + 1], c = ids.get(v), d = owners[i / 3];
            // (where the item is in its document's list, for the journal's text of it)
            if (d !== owner) { owner = d; at = 0; } else at++;
            let e;
            if (c && c.d === depth && certifiedNow(d, v, still)) { stats.reused++; stats.certified++; e = c; madeText = null; }
            else e = node(v, depth, d ? J?.elementText?.(d, v, at) : undefined, !!d);
            const seg = nodes[i + 2];
            if (fresh && madeText) fresh.set(e, madeText);
            segs[seg] = e.t ?? madeText ?? fresh?.get(e) ?? (texts ? layoutOf(e) : null); ents[seg] = e;
            if (e.t && e.t.length > BIG_KEY) liveLarge.add(e);
            i += 3;
            if ((i & 63) === 0 && perf() - t >= ms) { spent += perf() - t; return false; }
          }
          if (!bytes) bytes = new Array(segs.length);
          while (bj < segs.length) {
            const seg = segs[bj], ent = ents[bj];
            const n = ent ? ent.b : typeof seg === "string" ? utf8(seg) : seg.chars;
            bytes[bj++] = n; total += n;
            if ((!ent && typeof seg !== "string" || (bj & 255) === 0) && bj < segs.length && perf() - t >= ms) {
              spent += perf() - t; return false;
            }
          }
          done = {segs, bytes, total, ents};
          spent += perf() - t;
          prune(ents, nodes.length / 3, liveLarge);
          // Every item of each document was read (or certified) in this pass at these versions.
          const held = new Map();
          for (const [d, v0] of at0) { if (v0 && sameVersion(versions(d), v0)) { certified.set(d, v0); held.set(d, v0); } else certified.delete(d); }
          // (for draft(): which segment is which item of which document, and the versions it holds)
          Object.defineProperty(done, "layout", {value: {nodes, owners, defs, versions: o.documentVersions || family0 !== (U?.familyVersion?.() ?? null) ? null : held, family: family0}});
          Object.assign(stats, {passes: stats.passes + 1, nodes: nodes.length / 3, ms: spent});
          return true;
        },
        result() { if (!done) this.step(); return done; },
        get ms() { return spent; }
      };
    }
    // Drop content-index entries no live node uses once the index outgrows the live set by a
    // quarter, in entries or in text (after an undo, priming from the opened file or repours, whose
    // few regions are large, most old entries are dead).
    function prune(ents, live, liveLarge) {
      // A superseded copper link array can be megabytes. Only a recovery snapshot or native
      // journal baseline that actually uses its old bytes needs to retain them after this pass.
      for (const e of largeEntries) if (!liveLarge.has(e)) {
        if (byText.get(e.c) === e) { byText.delete(e.c); held -= e.c.length + e.t.length; }
        largeEntries.delete(e);
      }
      let size = 0;
      if (byText.size <= live * 1.25 + 1024) { for (const e of ents) if (e) size += e.c.length + (e.t?.length ?? 0); if (held <= size * 1.25 + 1048576) return; }
      const keep = new Map();
      held = 0; largeEntries.clear();
      for (const e of ents) if (e && !keep.has(e.c)) {
        keep.set(e.c, e); held += e.c.length + (e.t?.length ?? 0);
        if (e.t && e.t.length > BIG_KEY) largeEntries.add(e);
      }
      byText = keep;
    }
    const state = p => job(p).result();
    const text = st => joinSegs(st.segs, st.ents);
    const serialize = p => text(state(p));

    // ---- diff ------------------------------------------------------------------------------
    function offsets(st) {
      if (st.offsets) return st.offsets;
      const o = new Float64Array(st.segs.length + 1);
      for (let i = 0; i < st.segs.length; i++) o[i + 1] = o[i] + st.bytes[i];
      return st.offsets = o;
    }
    // Myers' O(ND) alignment of A[a0,a1) and B[b0,b1) by ===, at most MAX_D edits; hunks
    // [aStart, aEnd, bStart, bEnd] in order, or null when the sequences differ more than that.
    function myers(A, a0, a1, B, b0, b1) {
      const N = a1 - a0, M = b1 - b0, max = Math.min(MAX_D, N + M), off = max + 1, V = new Int32Array(2 * max + 3), trace = [];
      for (let d = 0; d <= max; d++) {
        trace.push(V.slice());
        for (let k = -d; k <= d; k += 2) {
          let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1, y = x - k;
          while (x < N && y < M && A[a0 + x] === B[b0 + y]) { x++; y++; }
          V[off + k] = x;
          if (x >= N && y >= M) {
            const out = [];
            let cx = N, cy = M;
            for (let e = d; e > 0; e--) {
              const W = trace[e], ck = cx - cy;
              const pk = ck === -e || (ck !== e && W[off + ck - 1] < W[off + ck + 1]) ? ck + 1 : ck - 1;
              const px = W[off + pk], py = px - pk;
              while (cx > px && cy > py) { cx--; cy--; }
              out.push(cx === px ? [px, px, py, py + 1] : [px, px + 1, py, py]);
              cx = px; cy = py;
            }
            out.reverse();
            const merged = [];
            for (const h of out) {
              const prev = merged[merged.length - 1];
              if (prev && prev[1] === h[0] && prev[3] === h[2]) { prev[1] = h[1]; prev[3] = h[3]; } else merged.push(h);
            }
            return merged.map(h => [h[0] + a0, h[1] + a0, h[2] + b0, h[3] + b0]);
          }
        }
      }
      return null;
    }
    function diff(a, b) {
      const A = a.segs, B = b.segs, n = A.length, m = B.length;
      let p = 0, s = 0;
      while (p < n && p < m && A[p] === B[p]) p++;
      while (s < n - p && s < m - p && A[n - 1 - s] === B[m - 1 - s]) s++;
      let spans = [];
      if (n - s - p === m - s - p) {
        for (let i = p; i < n - s; i++) if (A[i] !== B[i]) {
          const prev = spans[spans.length - 1];
          if (prev && prev[1] === i) { prev[1] = prev[3] = i + 1; } else spans.push([i, i + 1, i, i + 1]);
        }
      } else if (p < n - s || p < m - s) spans = myers(A, p, n - s, B, p, m - s) || [[p, n - s, p, m - s]];
      // Merge hunks separated by little unchanged text: fewer, slightly larger hunks.
      const ao = offsets(a), bo = offsets(b), merged = [];
      for (const h of spans) {
        const prev = merged[merged.length - 1];
        if (prev && ao[h[0]] - ao[prev[1]] < MERGE_GAP && h[0] - prev[1] === h[2] - prev[3]) { prev[1] = h[1]; prev[3] = h[3]; } else merged.push(h.slice());
      }
      let bytes = 0;
      const hunks = merged.map(([a0, a1, b0, b1]) => { bytes += bo[b1] - bo[b0]; return [ao[a0], ao[a1] - ao[a0], B.slice(b0, b1).join("")]; });
      return {size: a.total, length: b.total, hunks, bytes};
    }
    // Content-defined chunks of a state for recovery storage: boundaries after nodes whose hash
    // has its low bits clear, so an insertion moves one boundary at most. Each chunk is
    // {segs: [first, end), key}; a chunk whose segments are the same as in `prev` keeps its key.
    function chunks(st, prev, {mask = MASK, maxBytes = MAX_BYTES} = {}) {
      const out = [], before = new Map(), probe = (x, c) => (c.first + 1 < c.end && x.ents[c.first + 1]) || x.ents[c.first] || x.segs[c.first];
      // Equal nodes share one entry, so several chunks can start alike (a board's net classes, a
      // library's pads): each is kept, and a new chunk takes the key of the one with its very segments.
      if (prev) for (const c of prev.list) { const k = probe(prev.state, c), l = before.get(k); if (l) l.push(c); else before.set(k, [c]); }
      let first = 0, size = 0;
      const close = end => {
        const c = {first, end, key: null, bytes: size}, alike = before.get(probe(st, c));
        if (alike) for (const old of alike) {
          if (old.end - old.first !== end - first) continue;
          let same = true;
          for (let i = 0; i < end - first; i++) if (segText(prev.state.segs, prev.state.ents, old.first + i) !== segText(st.segs, st.ents, first + i)) { same = false; break; }
          if (same) { c.key = old.key; break; }
        }
        out.push(c);
        first = end; size = 0;
      };
      for (let i = 0; i < st.segs.length; i++) {
        // A single large payload gets its own key. Changing adjacent metadata needn't join or
        // rewrite a megabyte string in recovery storage. So does a region's copper held as runs
        // (records() writes it as its runs), whatever its size.
        const own = st.bytes[i] >= maxBytes || !st.ents[i] && typeof st.segs[i] !== "string";
        if (own && i > first) close(i);
        size += st.bytes[i];
        const e = st.ents[i];
        if ((e && (e.h & mask) === 0) || size >= maxBytes || own) close(i + 1);
      }
      if (first < st.segs.length || !out.length) close(st.segs.length);
      return {state: st, list: out, prevRuns: prev?.runs || null};
    }
    // (a chunk of a draft holds its own segments, c.segs)
    const chunkText = (st, c) => c.segs ? (c.segs.length === 1 ? String(segText(c.segs, c.ents, 0)) : joinSegs(c.segs, c.ents)) : c.end === c.first + 1 ? String(segText(st.segs, st.ents, c.first)) : joinSegs(st.segs.slice(c.first, c.end), st.ents.slice(c.first, c.end));
    // A chunk that is one region's copper (a segment the pour engine holds as runs): that copper, else null.
    const chunkCopper = (st, c) => c.segs ? (c.segs.length === 1 && !c.ents[0] && typeof c.segs[0] !== "string" ? c.segs[0] : null) : c.end === c.first + 1 && !st.ents[c.first] && typeof st.segs[c.first] !== "string" ? st.segs[c.first] : null;

    // ---- drafts (autosave) -----------------------------------------------------------------
    // A draft is a state cut into its recovery chunks, the chunks() boundaries and keys, each chunk
    // holding its own segments: {list: [chunk], total, prevRuns, runs}, a chunk {segs, ents, items
    // (the document item each node segment is, or the library definition each segment of its text
    // is, else undefined), bytes, size, key}. The draft after edits the undo journal names, of the
    // items of the documents and the definitions of the library changed in place only, rewrites the
    // chunks that hold them: their segments are patched (a node for an item that changed, a node and
    // its separator for one that came or went, a definition laid out again alone), and they are cut
    // again from the first of them until a boundary falls where one fell before, so every other chunk
    // is the previous draft's, key and all. Anything else (a field, a definition that comes or goes,
    // the pours, a list that empties or fills, an edit the journal cannot name, a previous draft that
    // is not the last one made) makes the draft whole, as job() and chunks() make it.
    //   draft(p, prev, o) -> {step(ms) -> done, result() -> draft}   (prev: the previous draft written)
    const DRAFT_ITEMS = 2000;
    // The last draft made of each project: {draft, docs, versions: Map doc -> versions, at: Map item ->
    // chunk, probes: Map probe -> [chunk], nodes}, kept weakly (a closed project is not held by it).
    let lasts = new WeakMap();
    const probeOf = c => (c.segs.length > 1 && c.ents[1]) || c.ents[0] || c.segs[0];
    const sameSegs = (x, y) => { if (x.segs.length !== y.segs.length) return false; for (let i = 0; i < x.segs.length; i++) if (!sameSeg(x.segs, x.ents, i, y.segs, y.ents, i)) return false; return true; };
    // Cuts segments [from, n) into chunks as chunks() does: close(first, end, size) for each chunk.
    // At the end of the state (last) the rest is a chunk; else it is left open. Returns where the
    // open rest starts (n when the last chunk closed at n).
    function cutRange(segs, ents, bytes, from, n, close, last, {mask = MASK, maxBytes = MAX_BYTES} = {}) {
      let first = from, size = 0;
      const end = e => { close(first, e, size); first = e; size = 0; };
      for (let i = from; i < n; i++) {
        const own = bytes[i] >= maxBytes || !ents[i] && typeof segs[i] !== "string";
        if (own && i > first) end(i);
        size += bytes[i];
        const e = ents[i];
        if ((e && (e.h & mask) === 0) || size >= maxBytes || own) end(i + 1);
      }
      if (last && (first < n || n === 0)) end(n);
      return first;
    }
    // A new chunk takes the key of a chunk of prev with its very segments (chunks()).
    function keyFrom(c, probes) {
      const alike = probes?.get(probeOf(c));
      if (alike) for (const old of alike) if (old.key && sameSegs(old, c)) { c.key = old.key; return; }
    }
    function probesOf(list) {
      const m = new Map();
      for (const c of list) { const k = probeOf(c), l = m.get(k); if (l) l.push(c); else m.set(k, [c]); }
      return m;
    }
    function draftOf(st, prev, p) {
      const {segs, ents, bytes} = st, layout = st.layout, items = new Array(segs.length), at = new Map();
      if (layout) for (let i = 0; i < layout.nodes.length; i += 3) if (layout.owners[i / 3]) items[layout.nodes[i + 2]] = layout.nodes[i];
      // (each segment of a definition carries it; the chunk of its first is where it is found)
      if (layout) for (let i = 0; i < layout.defs.length; i += 3) for (let j = layout.defs[i + 1]; j < layout.defs[i + 2]; j++) items[j] = layout.defs[i];
      const prevProbes = prev?.list && prev.list[0]?.segs ? probesOf(prev.list) : null, list = [];
      let total = 0;
      cutRange(segs, ents, bytes, 0, segs.length, (a, b, size) => {
        const c = {segs: segs.slice(a, b), ents: ents.slice(a, b), items: items.slice(a, b), bytes: bytes.slice(a, b), size, key: null};
        keyFrom(c, prevProbes);
        for (const v of c.items) if (v && !at.has(v)) at.set(v, c);
        list.push(c); total += size;
      }, true);
      const d = {list, total, prevRuns: prev?.runs || null};
      // (a definition or an object in the library or a list twice is drafted whole from then on)
      let twice = false;
      if (layout) { const once = new Set(); for (let i = 0; i < layout.defs.length && !twice; i += 3) { if (once.has(layout.defs[i])) twice = true; once.add(layout.defs[i]); }
        for (let i = 0; i < layout.nodes.length && !twice; i += 3) if (layout.owners[i / 3]) { if (once.has(layout.nodes[i])) twice = true; once.add(layout.nodes[i]); } }
      if (layout?.versions && p?.documents && !twice) lasts.set(p, {draft: d, docs: p.documents.slice(), versions: layout.versions, family: layout.family, at, probes: probesOf(list), nodes: layout.nodes.length / 3, library: p.library});
      else if (p && typeof p === "object") lasts.delete(p);
      return d;
    }
    // What else than items a draft holds, as the journal counts it: a gap, the document's own fields
    // and poured regions, the project's fields and parameters, the library (componentFamilies is
    // compared apart, familyVersion). Items alone are patched.
    const VERSION_KEYS = ["floor", "outer", "pours", "meanders", "sourceFill", "project", "parameters"];
    // The draft after the edits since the last one made of p, or null when it is to be made whole.
    function patched(p, prev, o) {
      const L = p && typeof p === "object" ? lasts.get(p) : null, U = journal();
      if (!L || !U || o.documentVersions || prev !== L.draft || !Array.isArray(p?.documents) || p.documents.length !== L.docs.length) return null;
      const versions = new Map(), work = [], family = U.familyVersion?.() ?? null;
      if (family !== L.family || L.library !== p.library) return null;
      // Definitions changed in place, as the journal names them: each is laid out again alone.
      let named = null;
      for (let k = 0; k < p.documents.length; k++) {
        const d = p.documents[k], v0 = L.versions.get(d), v = d === L.docs[k] && v0 ? U.documentVersions(d, p) : null;
        if (!v) return null;
        for (const key of VERSION_KEYS) if (v[key] !== v0[key]) return null;
        if (v.library !== v0.library && !named) { named = U.definitionsChanged?.(v0.library); if (!named) return null; }
        versions.set(d, v);
        if (v.items === v0.items) continue;
        const sides = U.recordedSides?.(d, v0.seq, DRAFT_ITEMS), placed = sides?.sides && U.placedItems?.(d, v0.seq, DRAFT_ITEMS);
        if (!sides?.sides || !placed || sides.seq !== v.seq) return null;
        work.push([d, sides.sides, placed]);
      }
      if (!work.length && !named?.size) { L.versions = versions; return L.draft; }
      // The chunks the edits reach, and one on each side (a node's separator can be in either).
      const index = new Map(L.draft.list.map((c, k) => [c, k])), reach = new Set();
      const touch = c => { const k = index.get(c); if (k === undefined) return false; reach.add(k); return true; };
      for (const [d, sides, placed] of work) {
        for (const e of sides) {
          const c = L.at.get(e.item);
          if (c) touch(c); else if (!(e.was === undefined && e.present)) return null;
          if (e.was === undefined && e.present && !placed.has(e.item)) return null;
        }
        if (!touchPlaced(d, placed, L.at, touch)) return null;
      }
      // (a definition's segments can run over several chunks)
      if (named) for (const def of named.keys()) {
        const c = L.at.get(def); if (!c || !touch(c)) return null;
        for (let k = index.get(c); k + 1 < L.draft.list.length && L.draft.list[k].items[L.draft.list[k].items.length - 1] === def; k++) reach.add(k + 1);
      }
      const runs = [];
      for (const k of [...reach].sort((a, b) => a - b)) {
        const lo = Math.max(0, k - 1), hi = Math.min(L.draft.list.length - 1, k + 1), r = runs[runs.length - 1];
        if (r && lo <= r[1] + 1) r[1] = Math.max(r[1], hi); else runs.push([lo, hi]);
      }
      // Each run of chunks as a doubly-linked list of segments with O(1) item lookup, so batch
      // removals, updates, insertions and definition replacements avoid O(R) indexOf/splice scans.
      const pos = new Map();     // item/def -> [region, nodeIdx]
      const regions = runs.map(([lo, hi]) => makeRegion(L.draft.list, lo, hi, pos));
      const where = new Map();   // item -> region, for the items this draft places
      const SEP = ",\n" + pad(2 * FRONTIER);
      let nodes = 0;
      for (const [d, sides, placed] of work) {
        const nowOf = new Map(sides.map(e => [e.item, e.now]));
        // Items that went, or that come again elsewhere: their node and a separator leave.
        for (const e of sides) {
          if (e.present && !placed.has(e.item)) continue;
          if (e.was === undefined) continue;
          const f = pos.get(e.item); if (!f) return null;
          const [g, j] = f, p = g.prev[j], n = g.next[j];
          if (p >= 0 && g.segs[p] === SEP && !g.items[p] && !g.ents[p]) unlinkSpan(g, p, j);
          else if (n >= 0 && g.segs[n] === SEP && !g.items[n] && !g.ents[n]) unlinkSpan(g, j, n);
          else return null;
          pos.delete(e.item); L.at.delete(e.item); where.delete(e.item); nodes--;
        }
        // Items that changed where they stand: their node again.
        for (const e of sides) {
          if (!e.present || placed.has(e.item)) continue;
          const f = pos.get(e.item); if (!f) return null;
          const [g, j] = f, n = node(e.item, FRONTIER, e.now, true);
          g.segs[j] = n.t ?? madeText; g.ents[j] = n; g.bytes[j] = n.b;
        }
        // Items that came, in the order of the list: after the item before them, else before the first.
        for (const [item, i] of placed) {
          // (an object that is in a list twice is drafted whole)
          if (L.at.has(item) || where.has(item)) return null;
          const n = node(item, FRONTIER, nowOf.get(item), true), t = n.t ?? madeText;
          if (i > 0) {
            const f = pos.get(d.items[i - 1]); if (!f) return null;
            const [g, j] = f, [, at] = linkTwo(g, j, g.next[j], SEP, undefined, undefined, SEP.length, t, n, item, n.b);
            pos.set(item, [g, at]); where.set(item, g);
          } else {
            let k = 1; while (k < d.items.length && placed.has(d.items[k])) k++;
            const f = k < d.items.length ? pos.get(d.items[k]) : null; if (!f) return null;
            const [g, j] = f, [at] = linkTwo(g, g.prev[j], j, t, n, item, n.b, SEP, undefined, undefined, SEP.length);
            pos.set(item, [g, at]); where.set(item, g);
          }
          nodes++;
        }
      }
      if (named) for (const def of named.keys()) {
        const f = pos.get(def); if (!f) return null;
        const [g, j] = f;
        let last = j, cur = j, oldNodes = 0;
        while (cur >= 0 && g.items[cur] === def) { if (g.ents[cur]) oldNodes++; last = cur; cur = g.next[cur]; }
        const out = layout(null, {value: def, depth: 2});
        if (out.defs.length) return null;
        const ents = new Array(out.segs.length), bytes = new Array(out.segs.length);
        for (let i = 0; i < out.nodes.length; i += 3) { const e = node(out.nodes[i], out.nodes[i + 1]), at = out.nodes[i + 2]; out.segs[at] = e.t ?? madeText ?? layoutOf(e); ents[at] = e; }
        for (let i = 0; i < out.segs.length; i++) { const x = out.segs[i]; if (typeof x !== "string") return null; bytes[i] = ents[i] ? ents[i].b : utf8(x); }
        nodes += out.nodes.length / 3 - oldNodes;
        replaceSpan(g, j, last, out.segs, ents, def, bytes, pos);
      }
      for (const g of regions) flattenRegion(g);
      // Cut each region again, going on into the chunks after it until a chunk closes where the
      // region ends (a boundary of the previous draft: every chunk after it stands).
      const list = L.draft.list, out = [], made = [], gone = [];
      let next = 0, total = L.draft.total;
      for (let r = 0; r < regions.length; r++) {
        const g = regions[r];
        if (g.done) continue;
        for (let k = next; k < g.lo; k++) out.push(list[k]);
        for (let k = g.lo; k <= g.hi; k++) { total -= list[k].size; gone.push(list[k]); }
        const cuts = [];
        let from = 0;
        for (;;) {
          from = cutRange(g.segs, g.ents, g.bytes, from, g.segs.length, (a, b, size) => cuts.push([a, b, size]), g.hi === list.length - 1);
          if (from === g.segs.length) break;
          // The rest did not close at the region's end: the next chunk (or region) joins it.
          const h = regions[r + 1], k = g.hi + 1;
          if (h && h.lo === k) { h.done = true; for (let j = h.lo; j <= h.hi; j++) { total -= list[j].size; gone.push(list[j]); } g.hi = h.hi; append(g, h); r++; }
          else { total -= list[k].size; gone.push(list[k]); g.hi = k; append(g, list[k]); }
        }
        for (const [a, b, size] of cuts) {
          const c = {segs: g.segs.slice(a, b), ents: g.ents.slice(a, b), items: g.items.slice(a, b), bytes: g.bytes.slice(a, b), size, key: null};
          keyFrom(c, L.probes);
          out.push(c); made.push(c); total += size;
        }
        next = g.hi + 1;
      }
      for (let k = next; k < list.length; k++) out.push(list[k]);
      for (const c of gone) { const k = probeOf(c), l = L.probes.get(k); if (l) { const at = l.indexOf(c); if (at >= 0) l.splice(at, 1); if (!l.length) L.probes.delete(k); } }
      const placed = new Set();
      for (const c of made) {
        for (const v of c.items) if (v && !placed.has(v)) { placed.add(v); L.at.set(v, c); }
        const k = probeOf(c), l = L.probes.get(k); if (l) l.push(c); else L.probes.set(k, [c]);
      }
      const d = {list: out, total, prevRuns: prev.runs || null};
      L.draft = d; L.versions = versions; L.nodes += nodes;
      stats.made = made.length;
      if (byText.size > L.nodes * 1.25 + 1024) { const live = []; for (const c of out) for (const e of c.ents) if (e) live.push(e); prune(live, L.nodes, new Set(live.filter(e => e.t && e.t.length > BIG_KEY))); }
      return d;
    }
    function append(g, c) {
      for (let i = 0; i < c.segs.length; i++) {
        g.segs.push(c.segs[i]); g.ents.push(c.ents[i]); g.items.push(c.items[i]); g.bytes.push(c.bytes[i]);
      }
    }
    function touchPlaced(d, placed, atMap, touch) {
      let prevIdx = -2, prevAnchor = -1, rightAnchor = -2;
      for (const [, i] of placed) {
        let k;
        if (i === prevIdx + 1) k = prevAnchor;
        else {
          k = i - 1; while (k >= 0 && placed.has(d.items[k])) k--;
          if (k < 0) {
            if (rightAnchor === -2) { rightAnchor = i + 1; while (rightAnchor < d.items.length && placed.has(d.items[rightAnchor])) rightAnchor++; }
            k = rightAnchor;
          }
        }
        prevIdx = i; prevAnchor = k;
        const c = k >= 0 && k < d.items.length ? atMap.get(d.items[k]) : null;
        if (!c || !touch(c)) return false;
      }
      return true;
    }
    function makeRegion(list, lo, hi, pos) {
      const segs = [], ents = [], items = [], bytes = [], prev = [], next = [];
      const g = {lo, hi, segs, ents, items, bytes, prev, next, head: -1, tail: -1, done: false};
      for (let k = lo; k <= hi; k++) {
        const c = list[k];
        for (let i = 0; i < c.segs.length; i++) {
          const idx = segs.length, v = c.items[i];
          segs.push(c.segs[i]); ents.push(c.ents[i]); items.push(v); bytes.push(c.bytes[i]);
          prev.push(idx - 1); next.push(idx + 1);
          if (v && !pos.has(v)) pos.set(v, [g, idx]);
        }
      }
      if (segs.length) { g.head = 0; g.tail = segs.length - 1; next[g.tail] = -1; }
      return g;
    }
    function unlinkSpan(g, first, last) {
      const p = g.prev[first], n = g.next[last];
      if (p < 0) g.head = n; else g.next[p] = n;
      if (n < 0) g.tail = p; else g.prev[n] = p;
    }
    function pushNode(g, seg, ent, item, byte) {
      const idx = g.segs.length;
      g.segs.push(seg); g.ents.push(ent); g.items.push(item); g.bytes.push(byte);
      g.prev.push(-1); g.next.push(-1);
      return idx;
    }
    function linkBetween(g, after, before, first, last) {
      g.prev[first] = after; g.next[last] = before;
      if (after < 0) g.head = first; else g.next[after] = first;
      if (before < 0) g.tail = last; else g.prev[before] = last;
    }
    function linkTwo(g, after, before, s0, e0, i0, b0, s1, e1, i1, b1) {
      const a = pushNode(g, s0, e0, i0, b0), b = pushNode(g, s1, e1, i1, b1);
      g.next[a] = b; g.prev[b] = a;
      linkBetween(g, after, before, a, b);
      return [a, b];
    }
    function replaceSpan(g, first, last, segs, ents, def, bytes, pos) {
      const after = g.prev[first], before = g.next[last];
      if (!segs.length) { unlinkSpan(g, first, last); pos.delete(def); return; }
      let headNew = -1, tailNew = -1;
      for (let i = 0; i < segs.length; i++) {
        const idx = pushNode(g, segs[i], ents[i], def, bytes[i]);
        if (headNew < 0) headNew = idx; else { g.next[tailNew] = idx; g.prev[idx] = tailNew; }
        tailNew = idx;
      }
      linkBetween(g, after, before, headNew, tailNew);
      pos.set(def, [g, headNew]);
    }
    function flattenRegion(g) {
      const segs = [], ents = [], items = [], bytes = [];
      for (let i = g.head; i >= 0; i = g.next[i]) {
        segs.push(g.segs[i]); ents.push(g.ents[i]); items.push(g.items[i]); bytes.push(g.bytes[i]);
      }
      g.segs = segs; g.ents = ents; g.items = items; g.bytes = bytes;
      g.prev = g.next = null;
    }
    function draft(p, prev, o = {}) {
      const t0 = perf();
      let d = null;
      const forget = () => { if (p && typeof p === "object") lasts.delete(p); };
      try { d = patched(p, prev, o); } catch (e) { forget(); throw e; }
      stats.patched = d ? 1 : 0;
      if (d) { stats.ms = perf() - t0; stats.passes++; return {step: () => true, result: () => d, get ms() { return stats.ms; }}; }
      forget();
      const j = job(p, {...o, texts: false});
      let done = null;
      // (the chunks are cut in a step of their own, after the step that ends the pass)
      let read = false;
      return {step(ms) { if (done) return true; if (!read) { read = j.step(ms); return false; } done = draftOf(j.result(), prev, p); return true; },
        result() { while (!this.step()); return done; }, get ms() { return j.ms; }};
    }
    // The records a recovery snapshot writes (autosave.js) for chunks(): each chunk without a key gets
    // one (newKey()) and is written, {id, text}, except a chunk that is one region's poured copper
    // (chunkCopper), written as its run keys {id, runs: ["r~" + key, ...]}. Each run of copper is a
    // record of its own {id: "r~" + key, run} (WafflePCBPours.runRecord), written once: a run the
    // previous snapshot of the slot refers to (its list.runs) is not written again. list.runs (also
    // returned as runs): the run records this snapshot refers to; written: the bytes of the records.
    function records(st, list, newKey) {
      const C = G.WafflePCBPours, stored = new Set(list.prevRuns || []), fresh = [], runs = new Set();
      for (const c of list.list) {
        const seg = C?.copperRuns ? chunkCopper(st, c) : null, arcs = seg instanceof ArcsText, copper = arcs ? seg.copper : seg;
        const ids = copper ? C.copperRuns(copper).map(run => "r~" + run.id) : null;
        if (copper) C.copperRuns(copper).forEach((run, i) => {
          runs.add(ids[i]);
          if (!stored.has(ids[i])) { stored.add(ids[i]); fresh.push({id: ids[i], run: C.runRecord(run)}); }
        });
        if (!c.key) {
          c.key = newKey();
          fresh.push(arcs ? {id: c.key, arcs: ids, d: seg.d} : copper ? {id: c.key, runs: ids} : {id: c.key, text: chunkText(st, c)});
        }
        // A draft's chunk, written or found written, keeps no text its entries can give again.
        if (c.segs && !c.lean) { c.lean = true; for (let i = 0; i < c.segs.length; i++) if (c.ents[i] && !c.ents[i].t) c.segs[i] = null; }
      }
      list.runs = [...runs];
      let written = 0;
      for (const x of fresh) written += x.text?.length ?? (x.run ? x.run.bytes.byteLength + (x.run.arcs?.byteLength || 0) : 16 * (x.runs || x.arcs).length);
      return {fresh, runs: list.runs, written};
    }
    // The texts of stored chunk records (records()): a text as it is, a copper chunk joined from its
    // run records (run(id) -> {run}) by the pour engine, a copper's arcs laid out as they were (depth
    // d); null where a record is missing.
    async function texts(list, run) {
      const C = list.some(x => Array.isArray(x?.runs || x?.arcs)) ? G.WafflePCBPours || await G.WaffleLazy?.need?.("WafflePCBPours") : null;
      return list.map(x => {
        if (typeof x?.text === "string") return x.text;
        const runs = Array.isArray(x?.runs || x?.arcs) && C ? (x.runs || x.arcs).map(id => run(id)?.run) : null;
        if (!runs?.every(r => r?.bytes)) return null;
        return x.arcs ? formatArcs(C.arcsText(runs), x.d) : C.copperText(runs);
      });
    }

    // (a draft's text: its chunks' segments joined)
    const draftText = d => d.list.map(c => joinSegs(c.segs, c.ents)).join("");
    // The compact JSON text the cache holds for an object it read (the undo journal keeps this string
    // instead of an equal copy when its own text of the object is the same), else undefined.
    const textOf = v => ids.get(v)?.c;
    return {state, job, draft, draftText, text, serialize, diff, chunks, chunkText, chunkCopper, records, texts, textOf, utf8, sorted,
      stats: () => {
        // texts: the canonical texts the entries keep (a document item's is laid out when written).
        let cacheChars = 0, texts = 0;
        for (const e of byText.values()) { cacheChars += e.c.length + (e.t?.length ?? 0); if (e.t) texts++; }
        return {...stats,byText:byText.size,cacheChars,texts};
      },
      reset() { ids=new WeakMap(); byText=new Map(); certified=new WeakMap(); largeEntries.clear(); held=0; lasts=new WeakMap(); arcsSegments=new WeakMap(); runArcs=new WeakMap(); }};
  }
  const api = create();
  const exported = Object.freeze({...api, create, constants: {FRONTIER, MAX_D}});
  WaffleKernelHost.provide("saveCache", exported);
  return exported;
})();
