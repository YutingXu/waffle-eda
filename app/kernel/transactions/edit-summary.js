"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// WaffleEditSummary: what the edits between two journal positions of one document changed, worked
// out once and read by every consumer (online DRC, pour DRC, the pour engine, Design Insights, the
// DRC fix extras, the query index, signals). Each of them then keeps only what is its own: its
// reach, and which of its cached results to drop.
//
//   S = WaffleEditSummary.of(doc, cursor, {store, defs, project})
//     cursor   S.cursor of the consumer's last pass (or WaffleEditSummary.cursor(doc, env) for a
//              first one); a bare journal position works too, but then S.outside is not known
//     defs     the definitions an object's boxes are read with; a consumer that reads no boxes
//              leaves them out
//     null     the journal cannot say (a gap, too many items, an unrecorded edit): redo everything
//   S.from, S.to      journal positions
//   S.cursor          pass it back next time
//   S.objects         Map<id, {was, now, live, left}>: each edited object as it was at from and as
//                     it is at to (null: not on the document then); live is the object on the board,
//                     left the object that left it when another came under the same id. A side is
//                       {id, item, kind, nets, ref, layers, box(which)}
//                     item    the object: the live one while the journal still stands at S.to,
//                             else its recorded value (was: always its recorded value)
//                     nets    every net it carries; "" for an object or a pin without one
//                     ref     a part's designator
//                     layers  the layers it is confined to, or null for any (a via, a part, a hole)
//                     box     "copper" (default): its lands and strokes, null when it has none;
//                             "extent": everything it draws, body included
//   S.ids, S.items    every id on either side; id -> live object for those present now (the shape
//                     of WaffleJournal.changed, for a consumer that only needs that)
//   S.nets, S.components   every net and designator on either side
//   S.boxes(which)    the old and the new boxes
//   S.outside         what changed outside the items since the cursor: {library, project, parameters,
//                     pours, documents (another document), documentFields (another document's own
//                     fields, not only its objects), keys: Set of the document's own fields (rules,
//                     stackup, rooms, outline …), definitions: Set of the ids of the definitions
//                     the library changes added, removed or changed (null: the journal cannot name
//                     them), definitionsBefore: the definitions changed in place, each with its JSON
//                     text at the cursor (a Map, empty when the library did not change; null when the
//                     journal cannot name them: a definition came or went, a gap), any}; null when not known
//   S.scope(types)    the rule scope table's answer (WaffleRules.kit.membership) for these rule types
//                     over the range: {all, why, rules, nets, components, ids, boxes}. It needs a
//                     whole cursor, and is asked while the journal still stands at S.to
//   S.touched(types)  the ids of the objects that answer names beyond the edited ones (null: all), in no
//                     particular order, found in an index of the document kept from summary to summary
//   S.compiled()      WaffleRules.compiled for the board at S.to, compiled once for every consumer, and
//                     kept for later positions while it still binds the board
//
// Every side is read from the journal (WaffleJournal.recordedSides): the value before the first
// edit of the range and the value after the last. Nothing keeps a copy of the board to compare
// with. Facts are worked out on first read and kept; summaries of the same range are shared, and
// a summary that starts where another ended takes over what that one worked out, so an object
// edited step after step (a drag) costs one reading of it per step.
// A worker's mirror answers the same questions from the rows it replaced (design-worker.js).
//
//   T = WaffleEditSummary.tally({keys, outside})   a count of keys over a document's objects that
//     the summaries keep up to date (see tally below): the layers, classes or nets a board uses,
//     without reading the board after each edit.
//   X = WaffleEditSummary.index({keys, outside})   the objects under each key, kept the same way
//     (see index below): the objects that carry a link, without reading the list for them.
globalThis.WaffleEditSummary = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, A = () => G.Waffle;
  const stats = {summaries: 0, shared: 0, sides: 0, carried: 0, parses: 0, boxes: 0, compiles: 0, scopeUpdates: 0, scans: 0, tallies: 0, indexes: 0, finders: 0};
  const union = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const grow = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  const finite = b => !!b && b.length === 4 && b.every(Number.isFinite);

  // ---------------------------------------------------------------- facts of one object
  // The one definition of each. "" stands for no net: a consumer that wants named nets filters.
  function netsOf(item) {
    if (item.kind !== "part") return [item.net || ""];
    const out = new Set();
    for (const n of Object.values(item.pinNets || {})) out.add(n || "");
    return [...out];
  }
  // A drawn object on one named layer stays on it. A keep-out, a hole and anything without a
  // layer of its own (a via, a part) may reach any.
  const CONFINED = new Set(["track", "graphic", "label", "text", "polygon"]);
  function layersOf(item) {
    const layer = item.layer;
    if (typeof layer !== "string" || !layer || layer === "Multi" || item.keepout || item.dimension) return null;
    if (CONFINED.has(item.kind) || item.kind === "pad" && !(item.drill > 0)) return [layer];
    return null;
  }
  // Points grown by half the stroke; a true arc adds what its chords cut off.
  function strokeBox(item) {
    const pts = item.points;
    if (!Array.isArray(pts) || !pts.length) return null;
    const b = A().bounds(pts);
    if (!b) return null;
    let m = (+item.width || 0) / 2;
    const arc = !item.fill && A().pathArc?.(item);
    if (arc?.r > 0) {
      let chord = 0;
      for (let k = 1; k < pts.length; k++) chord = Math.max(chord, Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      const half = Math.min(chord / 2, arc.r);
      m += arc.r - Math.sqrt(arc.r * arc.r - half * half);
    }
    return grow(b, m);
  }
  // A part's lands are those of the footprint it is placed with (one of several, by its footprintName).
  const padsOf = (item, doc, defs) => item.kind === "part" ?
    (G.WaffleResolvedLand?.readDefinition?.(defs, item.def, doc, item) ?? defs?.get?.(item.def))?.footprint?.pads || [] : [item];
  // Its lands, each with its search radius (land-contours.js), and its strokes. placed: the lands, when the caller
  // holds them (placedCopper of each).
  function copperBox(item, doc, defs, copper, placed) {
    const {kind} = item;
    if (doc.kind === "pcb" && (kind === "via" || kind === "pad" || kind === "part")) {
      const C = G.WaffleLandContours, part = kind === "part" ? item : null;
      if (!C || !G.WaffleResolvedLand) return null;
      let b = null;
      if (placed) for (const q of placed) b = union(b, C.contactBox(q));
      else for (const p of padsOf(item, doc, defs)) for (const q of C.placedCopper(p, part, copper)) b = union(b, C.contactBox(q));
      return finite(b) ? b : null;
    }
    const b = strokeBox(item);
    return finite(b) ? b : null;
  }
  // Everything it draws: the model's outline of it, its strokes and its lands (its copper box,
  // when the caller already has it).
  function extentBox(item, doc, defs, copper, lands) {
    let b = null;
    try { const m = A().bounds(A().itemPoints(item, defs?.get?.(item.def), doc.kind)); if (finite(m)) b = m; } catch { /* the parts below */ }
    if (!b && item.kind === "part") {
      try { for (const p of A().pins(item, defs.get(item.def), doc.kind)) { const r = Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2 || .3; b = union(b, [p.at[0] - r, p.at[1] - r, p.at[0] + r, p.at[1] + r]); } } catch { b = null; }
    }
    if (lands === undefined) { try { lands = copperBox(item, doc, defs, copper); } catch { lands = null; /* a definition that cannot be read has no lands */ } }
    b = union(b, lands);
    if (finite(b)) return b;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) return null;
    const r = item.kind === "part" ? 2 : Math.max(+item.diameter || 0, +item.w || 0, +item.h || 0) / 2 || .5;
    return [item.x - r, item.y - r, item.x + r, item.y + r];
  }
  const BOXES = {copper: copperBox, extent: extentBox};
  function boxOf(which, item, doc, defs, copper, lands) {
    const f = BOXES[which || "copper"];
    if (!f) throw Error("WaffleEditSummary: no box named " + which);
    stats.boxes++;
    return f(item, doc, defs, copper ?? G.WaffleLandContours?.copperLookup?.(doc, defs), lands);
  }
  const recorded = v => v === undefined ? null : typeof v === "string" ? (stats.parses++, JSON.parse(v)) : v.table ? {id: v.id, kind: "textframe"} : v;
  function simpleText(s) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) return false;
    }
    return true;
  }
  // Extracts a provably top-level (depth-0) unescaped string "kind" without JSON.parse.
  function kindIn(v) {
    if (typeof v !== "string") return undefined;
    let val = -1;
    if (v.startsWith('{"kind":"')) val = 9;
    else if (v.startsWith('{"id":"')) {
      for (let i = 7; i < v.length; i++) {
        const c = v.charCodeAt(i);
        if (c === 92) return undefined;
        if (c === 34) {
          if (v.startsWith(',"kind":"', i + 1)) val = i + 10;
          break;
        }
      }
    }
    if (val < 0) return undefined;
    for (let j = val; j < v.length; j++) {
      const c = v.charCodeAt(j);
      if (c === 92) return undefined;
      if (c === 34) {
        const next = v.charCodeAt(j + 1);
        return next === 44 || next === 125 ? v.slice(val, j) : undefined;
      }
    }
    return undefined;
  }
  // One side of an edit: an object at one journal position. Each fact is worked out on first read.
  //   rec    its recorded value there (WaffleJournal.recordedSides), when the journal has one
  //   live   the live object, for a side that is the object as it is now: it is read while
  //          env.current(), and its recorded value after that
  //   same   this object at this position as an earlier summary knew it: the facts that one
  //          worked out are taken over, so an object edited step after step is read once
  //   twin   the same side in a summary of the same range that another reader asked for (with
  //          other definitions, or from a cursor of its own): the object is read through it, so
  //          the two read it once between them. Boxes too, where the definitions are the same.
  class Side {
    constructor(id, rec, live, env, same, twin) {
      this.id = id;
      this._rec = rec; this._live = live; this._env = env; this._item = undefined; this._twin = twin || null;
      this._kind = same?._kind; this._ref = same?._ref; this._nets = same?._nets; this._layers = same?._layers;
      this._boxes = same?._boxes ? new Map(same._boxes) : null;
      stats.sides++;
    }
    get item() { return this._item ??= this._twin ? this._twin.item : this._live && (this._rec === undefined || this._env.current()) ? this._live : recorded(this._rec); }
    get kind() {
      if (this._kind === undefined) {
        const k = this._twin ? this._twin.kind : (!this._item && !this._live && typeof this._rec === "string" ? kindIn(this._rec) : undefined);
        this._kind = k !== undefined ? k : this.item.kind;
      }
      return this._kind;
    }
    // A part's designator; false inside stands for an object that has none.
    get ref() { if (this._ref === undefined) { const i = this.item; this._ref = i.kind === "part" ? i.ref || "" : false; } return this._ref === false ? undefined : this._ref; }
    get nets() { return this._nets ??= this._twin ? this._twin.nets : netsOf(this.item); }
    get layers() { return this._layers === undefined ? this._layers = this._twin ? this._twin.layers : layersOf(this.item) : this._layers; }
    box(which = "copper") {
      if (this._twin && this._twin._env.defs === this._env.defs && !this._boxes?.has(which)) return this._twin.box(which);
      const boxes = this._boxes ??= new Map();
      let b = boxes.get(which);
      if (b === undefined && !boxes.has(which)) {
        const e = this._env;
        // As box("extent", …) of a live object: lands that cannot be read are left out.
        if (which === "extent") { stats.boxes++; let lands; try { lands = this.box("copper"); } catch { lands = null; } b = extentBox(this.item, e.doc, e.defs, e.copper(), lands); }
        else b = boxOf(which, this.item, e.doc, e.defs, e.copper());
        boxes.set(which, b);
      }
      return b;
    }
  }
  // The facts of a live object, for a consumer that indexes objects no edit named.
  // copper: the board's copper layers (WaffleLandContours.copperLookup), when the caller holds one.
  function facts(item, doc, defs, copper) {
    return new Side(item.id, undefined, item, {doc, defs, copper: () => copper ??= G.WaffleLandContours?.copperLookup?.(doc, defs), current: () => true});
  }

  // ---------------------------------------------------------------- positions
  // What a position holds beside the items: the journal's versions of everything else.
  function stampOf(store, doc, project) {
    let v;
    try { v = store.documentVersions?.(doc, project, true); } catch { v = null; }
    if (!v) return null;
    // What the other documents hold: the journal counts their changes together (a folder project keeps
    // the other documents unread, and a position must not read them). A journal that does not (a worker's
    // mirror) is asked for each.
    // otherFields: the same without their objects ("items,fields" from the editor's journal).
    let others = v.others ?? "", otherFields = v.others === undefined ? "" : v.others.slice(v.others.indexOf(",") + 1);
    if (v.others === undefined) for (const d of project?.documents || []) {
      if (d === doc) continue;
      let o;
      try { o = store.documentVersions(d, project, true); } catch { o = null; }
      if (!o) return null;
      others += "|" + o.floor + "," + o.items + "," + o.outer;
      otherFields += "|" + o.floor + "," + o.outer;
    }
    let keys = null;
    try { keys = store.documentKeyVersions?.(doc, project, true) ?? null; } catch { keys = null; }
    return {floor: v.floor, outer: v.outer, pours: v.pours, project: v.project, parameters: v.parameters, library: v.library, others, otherFields, keys,
      text: [v.floor, v.outer, v.project, v.parameters, v.library, (project?.documents || []).length, others].join("/")};
  }
  const seqOf = (store, doc) => { try { return store.recordedChanges?.(doc, null)?.seq ?? null; } catch { return null; } };
  const projectOf = (store, env) => env.project ?? store.root?.() ?? null;
  function cursor(doc, env = {}) {
    const store = env.store || G.WaffleJournal;
    if (!store || !doc) return null;
    if (env.settle && store.unrecorded?.()) store.changed?.(doc, null);
    const seq = seqOf(store, doc);
    return seq == null ? null : {seq, stamp: stampOf(store, doc, projectOf(store, env))};
  }
  function outsideOf(before, now, store) {
    if (!before || !now) return null;
    const keys = new Set();
    if (before.keys && now.keys) for (const k of Object.keys(now.keys)) if (now.keys[k] !== before.keys[k]) keys.add(k);
    let definitions;
    const out = {library: before.library !== now.library, project: before.project !== now.project, parameters: before.parameters !== now.parameters,
      pours: before.pours !== now.pours, documents: before.others !== now.others, documentFields: before.otherFields !== now.otherFields, keys,
      // The ids of the definitions the library changes added, removed or changed (an empty set when the
      // library did not change), or null when the journal cannot name them.
      get definitions() {
        if (definitions === undefined) {
          let ids = null;
          if (!out.library) ids = new Set();
          else try { ids = store?.libraryChanges?.(before.library, now.library) ?? null; } catch { ids = null; }
          definitions = ids;
        }
        return definitions;
      }};
    // "*": a field changed that this thread's journal cannot name (a worker's mirror counts them together).
    if (!keys.size && before.outer !== now.outer) keys.add("*");
    out.any = out.library || out.project || out.parameters || out.documents || keys.size > 0;
    out.definitionsBefore = !out.library ? NO_DEFINITIONS : store?.definitionsChanged?.(before.library) ?? null;
    return out;
  }
  const NO_DEFINITIONS = Object.freeze(new Map());

  // The board's copper layers, read once for as long as nothing outside the items changes (the
  // stack-up is a field of the document, the lands come from the library).
  const coppers = new WeakMap();
  function copperFor(doc, defs, stamp) {
    const old = stamp && coppers.get(doc);
    if (old && old.key === stamp.text && old.defs === defs) return old.lookup;
    const lookup = G.WaffleLandContours?.copperLookup?.(doc, defs);
    if (stamp && lookup) coppers.set(doc, {key: stamp.text, defs, lookup});
    return lookup;
  }

  // ---------------------------------------------------------------- the summary
  const memo = new WeakMap(), KEEP = 6;
  // The id a recorded value carries, without parsing it when it is the live object's.
  function idIn(v, id) {
    if (typeof v !== "string") return v.id;
    if (v.startsWith('{"id":')) {
      if (typeof id === "string" && simpleText(id)) {
        const end = 7 + id.length, next = v.charCodeAt(end + 1);
        if (v.charCodeAt(6) === 34 && v.startsWith(id, 7) && v.charCodeAt(end) === 34 && (next === 44 || next === 125)) return id;
      } else if (id !== undefined) {
        const q = JSON.stringify(id), next = v.charCodeAt(6 + q.length);
        if (v.startsWith(q, 6) && (next === 44 || next === 125)) return id;
      }
      return recorded(v).id;
    }
    return recorded(v).id;
  }
  function of(doc, from, env = {}) {
    const store = env.store || G.WaffleJournal;
    if (!store?.recordedSides || !doc) return null;
    const since = typeof from === "number" ? from : from?.seq;
    if (since == null) return null;
    if (env.settle && store.unrecorded?.()) store.changed?.(doc, since);
    const to = seqOf(store, doc);
    if (to == null) return null;
    const project = projectOf(store, env), stamp = stampOf(store, doc, project), defs = env.defs ?? null;
    const before = typeof from === "number" ? null : from.stamp;
    let list = memo.get(doc);
    if (!list) memo.set(doc, list = []);
    // A reader that gives no definitions reads no boxes, and shares a summary made with any.
    const any = env.defs === undefined;
    // (A refill moves neither the position nor a stamp's text, only its count of poured regions.)
    const hit = list.find(e => e.store === store && e.project === project && (any || e.defs === defs) && e.from === since && e.to === to && e.stamp === stamp?.text && e.before === before?.text &&
      e.pours === stamp?.pours && e.poursBefore === before?.pours);
    if (hit) { stats.shared++; return hit.summary; }
    const read = store.recordedSides(doc, since, env.limit ?? 8192);
    if (!read?.sides || read.seq !== to) return null;
    let copper, moved = false;
    // The journal stands at `to` and nothing is unrecorded: a live object is its recorded value.
    // Positions only grow, so a journal that has moved on stays moved on.
    const current = () => !moved && !(moved = seqOf(store, doc) !== to);
    const side = {doc, defs, copper: () => copper ??= copperFor(doc, defs, stamp), current};
    // A summary that ended where this one starts, with nothing outside the items changed since
    // (the counters of a stamp only grow): its objects as they are now are these as they were.
    const prior = stamp && list.find(e => e.store === store && e.project === project && e.defs === defs && e.to === since && e.stamp === stamp.text)?.summary.objects;
    // A summary of this range that another reader asked for, with other definitions or from its own cursor.
    const twin = stamp && list.find(e => e.store === store && e.project === project && e.from === since && e.to === to && e.stamp === stamp.text)?.summary.objects;
    const objects = new Map(), gone = new Map();
    for (const e of read.sides) {
      const live = e.item, wasId = e.was === undefined ? null : idIn(e.was, live.id), nowId = e.present ? live.id : null;
      let same = null;
      if (prior && wasId != null) { const o = prior.get(wasId); if (o && o.live === live && o.now) { same = o.now; stats.carried++; } }
      const was = wasId == null ? null : new Side(wasId, e.was, null, side, same, twin?.get(wasId)?.was);
      const now = nowId == null ? null : new Side(nowId, e.now, live, side, null, twin?.get(nowId)?.now);
      // Two objects under one id cannot be told apart by it, but for an object replaced under its
      // id: one that left and another that came. They are one entry, as the id was and as it is,
      // and `left` is the live object that left (for a reader that keeps objects by identity).
      const put = (id, was, now) => {
        const o = objects.get(id);
        if (!o) { objects.set(id, {was, now, live: now ? live : null}); if (!e.present) gone.set(id, live); return true; }
        if (o.was && !o.now && !was && now) { o.now = now; o.live = live; o.left = gone.get(id); return true; }
        if (!o.was && o.now && was && !now) { o.was = was; if (!e.present) o.left = live; return true; }
        return false;
      };
      // An object whose id changed left under one id and arrived under the other.
      if (was && now && wasId !== nowId) { if (!put(wasId, was, null) || !put(nowId, null, now)) return null; }
      else if (!put(wasId ?? nowId, was, now)) return null;
    }
    stats.summaries++;
    let ids, items, nets, components;
    const boxes = new Map(), scopes = new Map(), touched = new Map(), compiledMemo = new Map();
    const each = fn => { for (const o of objects.values()) for (const x of [o.was, o.now]) if (x) fn(x); };
    const summary = {
      from: since, to, cursor: {seq: to, stamp}, objects,
      outside: outsideOf(before, stamp, store),
      get ids() { return ids ??= new Set(objects.keys()); },
      get items() { if (!items) { items = new Map(); for (const [id, o] of objects) if (o.live) items.set(id, o.live); } return items; },
      get nets() { if (!nets) { nets = new Set(); each(x => { for (const n of x.nets) nets.add(n); }); } return nets; },
      get components() { if (!components) { components = new Set(); each(x => { if (x.ref) components.add(x.ref); }); } return components; },
      boxes(which = "copper") {
        let out = boxes.get(which);
        if (!out) { out = []; each(x => { const b = x.box(which); if (b) out.push(b); }); boxes.set(which, out); }
        return out;
      },
      // The rules compiled for the board at this position: one compile for every consumer on the thread.
      compiled(o) {
        if (!G.WaffleRules?.compiled || seqOf(store, doc) !== to) return null;
        const key = o?.rules ?? null, plain = !o || Object.keys(o).every(k => k === "rules");
        const dragging = !!Host.activeEditor()?.drag?.();
        if (plain && !dragging && compiledMemo.has(key)) return compiledMemo.get(key);
        try {
          stats.compiles++;
          const res = G.WaffleRules.compiled(doc, {defs: defs ?? undefined, project: project ?? undefined, ...(store && {store}), ...(o || null)});
          if (plain && !dragging && res) compiledMemo.set(key, res);
          return res;
        } catch { return null; }
      },
      scope(types, o) {
        const key = typesKey(types, doc, project, o);
        if (!scopes.has(key)) scopes.set(key, scopeAnswer(summary, store, doc, project, defs, [...types], before, stamp, o));
        return scopes.get(key);
      },
      touched(types, o) {
        const key = typesKey(types, doc, project, o);
        if (!touched.has(key)) touched.set(key, touchedBy(summary, summary.scope(types, o), doc, side, store, project));
        return touched.get(key);
      }
    };
    list.unshift({store, project, defs, from: since, to, stamp: stamp?.text, before: before?.text, pours: stamp?.pours, poursBefore: before?.pours, summary});
    if (list.length > KEEP) list.length = KEEP;
    return summary;
  }

  // ---------------------------------------------------------------- rule scopes
  // One membership table per document, journal and set of rule types on this thread. It is brought up to
  // the journal's position when a consumer asks, one step per call, and the last steps' answers
  // are kept: a consumer that is several steps behind gets them joined.
  // S.scope(types, {rules}) reads a rule set the consumer holds in place of the stored one (as
  // WaffleRules.compiled's own option); such a consumer has a table of its own.
  const tables = new WeakMap(), RING = 32;
  const isGiven = (doc, project, o) => o?.rules ? o.rules !== G.WaffleRules?.stored?.(doc, project) : !!o?.compiled;
  const typesKey = (types, doc, project, o) => [...types].sort().join(",") + (isGiven(doc, project, o) ? "|given" : "");
  const everything = why => ({all: true, why, nets: new Set(), components: new Set(), ids: new Set(), boxes: []});
  function scopeAnswer(S, store, doc, project, defs, types, before, stamp, o) {
    const K = G.WaffleRules?.kit;
    if (!K?.membership) return everything("rules");
    // The table follows the board as it is: a summary the journal has moved past cannot ask.
    if (seqOf(store, doc) !== S.to || stampOf(store, doc, project)?.text !== stamp?.text) return everything("stale");
    // (A table follows one journal: two holders of a board that each keep their own do not share one.)
    let byStore = tables.get(doc);
    if (!byStore) tables.set(doc, byStore = new WeakMap());
    let byDoc = byStore.get(store);
    if (!byDoc) byStore.set(store, byDoc = new Map());
    const given = isGiven(doc, project, o), key = typesKey(types, doc, project, o);
    let T = byDoc.get(key);
    if (!T || T.store !== store || T.project !== project) byDoc.set(key, T = {store, project, table: K.membership(types, {boxes: true}), seq: null, stamp: null, ring: [], dropped: -1});
    // Bring the table to this position.
    if (T.seq !== S.to || T.stamp !== (stamp?.text ?? null) || !stamp) {
      let compiled, changes = null;
      try { compiled = o?.compiled ?? S.compiled(given && o?.rules ? {rules: o.rules} : undefined); } catch { compiled = null; }
      // Only this board's items changed since the table's last step: the journal names them.
      if (T.seq != null && stamp && T.stamp === stamp.text) {
        let ch = null;
        try { ch = store.recordedChanges(doc, T.seq, 8192); } catch { ch = null; }
        if (ch?.ids && ch.seq === S.to) changes = {ids: ch.ids, items: ch.items};
      }
      stats.scopeUpdates++;
      let answer;
      try { answer = compiled ? T.table.update(doc, compiled, changes) : everything("rules"); } catch { answer = everything("rules"); }
      T.ring.push({fromSeq: T.seq, toSeq: S.to, toStamp: stamp?.text ?? null, answer});
      if (T.ring.length > RING) T.dropped = Math.max(T.dropped, T.ring.shift().toSeq);
      T.seq = S.to; T.stamp = stamp?.text ?? null;
    }
    // The steps after the consumer's position, which only a whole cursor names (a rule edit does
    // not move the journal's item position). Where the table made no step that ended there, every
    // step that ended at or after that item position is taken: more than needed, never less.
    if (!before) return everything("cursor");
    const ring = T.ring;
    let start = -1;
    for (let k = ring.length - 1; k >= 0; k--) if (ring[k].toSeq === S.from && ring[k].toStamp === before.text) { start = k + 1; break; }
    if (start < 0) {
      if (T.dropped >= S.from) return everything("history");
      start = ring.findIndex(e => e.toSeq >= S.from);
      if (start < 0) start = ring.length;
    }
    const out = {all: false, nets: new Set(), components: new Set(), ids: new Set(), boxes: []};
    for (let k = start; k < ring.length; k++) {
      const a = ring[k].answer;
      if (a.all) return a;
      for (const n of a.nets) out.nets.add(n);
      for (const n of a.components) out.components.add(n);
      for (const n of a.ids) out.ids.add(n);
      out.boxes.push(...a.boxes);
    }
    return out;
  }
  const overlap = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  // The membership table's own reading of an answer (rules.js touches), with the object's extent:
  // the objects not edited in the range that carry a named net or designator, are named by id, or
  // reach a named region (one that cannot be placed counts as inside). They are found in the
  // document's index (finder), not in document order; without one, by a pass over the objects.
  function touchedBy(S, a, doc, side, store, project) {
    if (!a || a.all) return null;
    if (!a.nets.size && !a.components.size && !a.ids.size && !a.boxes.length) return [];
    const F = seqOf(store, doc) === S.to ? finderAt(S, store, doc, project, side) : null;
    if (!F) return scanFor(S, a, doc, side);
    const out = new Set(), any = a.nets.has("");
    for (const id of a.ids) if (F.facts.has(id)) out.add(id);
    for (const ref of a.components) for (const id of F.byRef.get(ref) || []) out.add(id);
    if (a.nets.size) {
      for (const n of a.nets) for (const id of F.byNet.get(n) || []) out.add(id);
      if (any) { for (const id of F.parts) out.add(id); for (const id of F.keepouts) out.add(id); }
    }
    if (a.boxes.length) F.extents().reach(a.boxes, out);
    const found = [];
    for (const id of out) if (!S.objects.has(id)) found.push(id);
    return found;
  }
  function scanFor(S, a, doc, side) {
    stats.scans++;
    const out = [], any = a.nets.has("");
    for (const item of doc.items || []) {
      if (S.objects.has(item.id)) continue;
      let hit = a.ids.has(item.id);
      if (!hit && a.boxes.length) { const b = boxOf("extent", item, doc, side.defs, side.copper()); hit = !b || a.boxes.some(x => overlap(x, b)); }
      if (!hit) hit = item.kind === "part" ? a.components.has(item.ref) || a.nets.size > 0 && (any || Object.values(item.pinNets || {}).some(n => a.nets.has(n))) :
        a.nets.has(item.net || "") || !!item.keepout && any;
      if (hit) out.push(item.id);
    }
    return out;
  }
  // ---------------------------------------------------------------- tallies
  // A count of keys over a document's objects, kept up to date from the summaries: for a reader
  // that asks "which layers (classes, nets …) does this board use" after every edit, and would
  // otherwise read the whole board to answer.
  //   const T = WaffleEditSummary.tally({keys(item, doc, defs, add), outside(o), definitions})
  //     keys     calls add(key) for each key an object counts under
  //     outside  given S.outside, says whether a change outside the items changes any object's
  //              keys (default: any change does, a refill included)
  //     definitions  true: a part's keys read its definition (and the one a mirrored footprint is
  //              read from, mirrorOf). A library change the journal names (S.outside.definitions)
  //              is then followed by counting the parts of those definitions again, not the board;
  //              outside(o) is asked about the rest of S.outside. Each part's keys are kept for it.
  //     members  true: the ids of the objects under each key are kept too (T.read(...).members, Map<key,
  //              Set<id>>); not with definitions
  //   T.read(doc, env) -> {counts: Map<key, count>, version, kept}
  //     version  changes when a key enters or leaves the tally
  //     kept     false when the journal could not be read: the counts come from reading the
  //              board, and the next read reads it again
  const join = (members, k, id) => { let s = members.get(k); if (!s) members.set(k, s = new Set()); s.add(id); };
  const leave = (members, k, id) => { const s = members.get(k); if (s && s.delete(id) && !s.size) members.delete(k); };
  function tally(spec) {
    const states = new WeakMap(), outside = spec.outside || (o => o.any || o.pours), byDefinition = !!spec.definitions;
    // A part's keys, kept for it (by id) with what it read them from: the definitions it reads (mirrors,
    // by the definition they mirror) are noted on the way.
    function keep(st, item, doc, defs, keys) {
      st.parts.set(item.id, keys);
      const from = defs?.get?.(item.def)?.mirrorOf;
      if (from != null) { let m = st.mirrors.get(from); if (!m) st.mirrors.set(from, m = new Set()); m.add(item.def); }
    }
    const listed = (item, doc, defs) => { const out = []; spec.keys(item, doc, defs, k => { out.push(k); }); return out; };
    // The parts of the definitions a library change named, counted again: false when the journal cannot say which.
    function followLibrary(st, S, doc, defs, store, project, inc, dec) {
      const changed = S.outside.definitions;
      if (!changed) return false;
      if (!changed.size) return true;
      let uses;
      try { uses = store?.documentItems?.(doc, project)?.uses; } catch { uses = null; }
      if (!uses) return false;
      const ids = new Set(changed);
      for (const id of changed) for (const m of st.mirrors.get(id) || []) ids.add(m);
      for (const id of ids) for (const part of uses.get(id)?.values() || []) {
        const was = st.parts.get(part.id);
        if (!was) return false;
        const now = listed(part, doc, defs);
        for (const k of now) inc(k);
        for (const k of was) dec(k);
        keep(st, part, doc, defs, now);
      }
      return true;
    }
    function follow(st, S, doc, defs, store, project) {
      let moved = false;
      const counts = st.counts;
      const dec = k => { const n = counts.get(k) - 1; if (n > 0) counts.set(k, n); else { counts.delete(k); moved = true; } };
      const inc = k => { const n = counts.get(k); if (n) counts.set(k, n + 1); else { counts.set(k, 1); moved = true; } };
      // What the objects count under now, then what they counted under: a key that only moves
      // from one object to another never leaves the tally on the way. A part counted under what it
      // read then is taken out with the keys it was counted under, not read again.
      if (!byDefinition) {
        if (st.members) {
          // Track [item, keys] per member id (st.byId) so edits of objects without keys (e.g. moving 5,000 tracks/vias
          // on a board with few or no teardrops/dimensions) never JSON.parse o.was.item, while still detecting twin-id
          // collisions between keyed and unkeyed objects.
          // Increment new keys before decrementing old ones so a key moving between objects never leaves counts.
          const nextKeys = [];
          for (const o of S.objects.values()) if (o.now) {
            const item = o.live || o.now.item;
            if (!o.was && st.byId.has(o.now.id)) return null;
            let added = null;
            spec.keys(item, doc, defs, key => { inc(key); if (added === null) added = [key]; else added.push(key); });
            if (added) nextKeys.push([o.now.id, item, added]);
          }
          if (st.byId.size) for (const o of S.objects.values()) if (o.was) {
            const prev = st.byId.get(o.was.id);
            if (!prev) continue;
            const [oldItem, oldKeys] = prev;
            if (o.now) {
              const wasItem = o.left || o.live;
              if (!wasItem || oldItem !== wasItem) return null;
            } else if (store?.placeOf ? store.placeOf(doc, oldItem) >= 0 && oldItem.id === o.was.id : (doc.items || []).some(x => x === oldItem && x.id === o.was.id)) {
              return null;
            }
            for (let k = 0; k < oldKeys.length; k++) { const key = oldKeys[k]; dec(key); leave(st.members, key, o.was.id); }
            st.byId.delete(o.was.id);
          }
          for (let i = 0; i < nextKeys.length; i++) {
            const [nowId, item, added] = nextKeys[i];
            if (st.byId.has(nowId)) return null;
            st.byId.set(nowId, [item, added]);
            for (let k = 0; k < added.length; k++) join(st.members, added[k], nowId);
          }
        } else {
          const hadAny = counts.size > 0;
          for (const o of S.objects.values()) if (o.now) spec.keys(o.live || o.now.item, doc, defs, inc);
          if (hadAny) for (const o of S.objects.values()) if (o.was) spec.keys(o.was.item, doc, defs, dec);
        }
      } else {
        // (The parts kept are those on the board at the cursor: an id kept was a part's then.)
        const gone = [];
        const hadAny = counts.size > 0;
        for (const o of S.objects.values()) if (o.was) {
          const was = st.parts.get(o.was.id);
          if (was) { gone.push(was); st.parts.delete(o.was.id); }
          else if (o.was.kind === "part") return null;
          else if (hadAny) gone.push(listed(o.was.item, doc, defs));
        }
        for (const o of S.objects.values()) if (o.now) {
          const item = o.live || o.now.item, now = listed(item, doc, defs);
          for (const k of now) inc(k);
          if (item.kind === "part") { if (st.parts.has(item.id)) return null; keep(st, item, doc, defs, now); }
        }
        for (const list of gone) for (const k of list) dec(k);
        if (S.outside.library && !followLibrary(st, S, doc, defs, store, project, inc, dec)) return null;
      }
      return moved;
    }
    function read(doc, env = {}) {
      const store = env.store || G.WaffleJournal, defs = env.defs ?? null, project = store ? projectOf(store, env) : null;
      // (Another map of the same library gives the same keys: a library change is in S.outside.)
      let st = states.get(doc);
      if (st && (st.store !== store || st.project !== project)) st = null;
      if (st) {
        const S = of(doc, st.cursor, env);
        if (S && S.outside && !outside(S.outside)) {
          const moved = follow(st, S, doc, defs, store, project);
          if (moved !== null) {
            if (moved) st.version++;
            st.cursor = S.cursor;
            return st;
          }
        }
      }
      stats.tallies++;
      const at = store ? cursor(doc, env) : null, counts = new Map(), members = spec.members && !byDefinition ? new Map() : null;
      const byId = members ? new Map() : null, seen = members ? new Set() : null;
      let id, curItem, itemKeys;
      const add = members ? k => {
        counts.set(k, (counts.get(k) || 0) + 1); join(members, k, id);
        if (itemKeys === null) byId.set(id, [curItem, itemKeys = [k]]); else itemKeys.push(k);
      } : k => counts.set(k, (counts.get(k) || 0) + 1);
      const next = {counts, members, byId, version: (states.get(doc)?.version || 0) + 1, cursor: at, store, project, kept: !!at?.stamp, parts: byDefinition ? new Map() : null, mirrors: new Map()};
      for (const item of doc.items || []) {
        id = item.id; curItem = item; itemKeys = null;
        if (seen) { if (seen.has(id)) next.kept = false; else seen.add(id); }
        if (!byDefinition || item.kind !== "part") { spec.keys(item, doc, defs, add); continue; }
        const keys = listed(item, doc, defs);
        for (const k of keys) add(k);
        // Two parts under one id cannot be told apart by it: the board is counted again next time.
        if (next.parts.has(item.id)) next.kept = false;
        keep(next, item, doc, defs, keys);
      }
      if (next.kept) states.set(doc, next); else states.delete(doc);
      return next;
    }
    return {read, forget: doc => states.delete(doc)};
  }
  // ---------------------------------------------------------------- indexes
  // The objects of a document under each key they carry (a link, a group), kept up to date from the
  // summaries as a tally is: for a reader that asks "which objects carry this key" and would
  // otherwise read the whole list to answer.
  //   const X = WaffleEditSummary.index({keys(item, doc, defs, add), outside(o)})
  //   X.read(doc, env) -> {get(key) -> the objects under the key, in the order of the document's list; kept}
  //     kept     false when the journal could not be read or two objects share an id: the index
  //              comes from reading the list, and the next read reads it again
  function index(spec) {
    const states = new WeakMap(), outside = spec.outside || (o => o.any || o.pours), none = Object.freeze([]);
    const keysOf = (item, doc, defs) => { let out = none; spec.keys(item, doc, defs, k => { if (out === none) out = [k]; else if (!out.includes(k)) out.push(k); }); return out; };
    // An object that arrives under a key joins the end of its list. A list of several is put back
    // in the document's order when it is next read: one pass over the document, for that key alone.
    function get(st, doc, key) {
      const list = st.lists.get(key);
      if (!list) return none;
      if (!st.loose.has(key)) return list;
      const want = new Set(list), out = [];
      for (const item of doc.items) if (want.has(item)) out.push(item);
      st.lists.set(key, out); st.loose.delete(key);
      return out;
    }
    // Only the objects that carry a key are held: byId finds the one an edit names, keys what it stands under.
    function follow(st, S, doc, defs) {
      for (const [id, o] of S.objects) {
        const old = o.was ? st.byId.get(o.was.id) : undefined, now = o.now ? o.live : null;
        const before = old ? st.keys.get(old) : none, after = now ? keysOf(now, doc, defs) : none;
        if (old === now && before.length === after.length && before.every((k, n) => k === after[n])) continue;
        // Two objects under one id cannot be told apart by it: the list is read again.
        if (old && now && old !== now && doc.items.includes(old)) return false;
        if (old) {
          for (const k of before) {
            const list = st.lists.get(k), at = list ? list.indexOf(old) : -1;
            if (at >= 0 && list.length > 1) list.splice(at, 1);
            else if (at >= 0) { st.lists.delete(k); st.loose.delete(k); }
          }
          st.byId.delete(o.was.id); st.keys.delete(old);
        }
        if (now && after.length) {
          if (st.byId.has(id)) return false;
          for (const k of after) { const list = st.lists.get(k); if (list) { list.push(now); st.loose.add(k); } else st.lists.set(k, [now]); }
          st.byId.set(id, now); st.keys.set(now, after);
        }
      }
      return true;
    }
    function read(doc, env = {}) {
      const store = env.store || G.WaffleJournal, defs = env.defs ?? null, project = store ? projectOf(store, env) : null;
      let st = states.get(doc);
      if (st && (st.store !== store || st.project !== project)) st = null;
      if (st) {
        const S = of(doc, st.cursor, env);
        if (S && S.outside && !outside(S.outside) && follow(st, S, doc, defs)) { st.cursor = S.cursor; return st; }
      }
      stats.indexes++;
      const at = store ? cursor(doc, env) : null, lists = new Map(), byId = new Map(), keys = new Map(), seen = new Set();
      let twins = false;
      for (const item of doc.items || []) {
        if (seen.has(item.id)) twins = true; else seen.add(item.id);
        const own = keysOf(item, doc, defs);
        if (!own.length) continue;
        byId.set(item.id, item); keys.set(item, own);
        for (const k of own) { const list = lists.get(k); if (list) list.push(item); else lists.set(k, [item]); }
      }
      const next = {lists, byId, keys, loose: new Set(), cursor: at, store, project, kept: !!at?.stamp && !twins, get: key => get(next, doc, key)};
      if (next.kept) states.set(doc, next); else states.delete(doc);
      return next;
    }
    return {read, forget: doc => states.delete(doc)};
  }
  // One document's objects by net (a part by each of its pins' nets; "" for an object without one),
  // by designator, by id, the parts and the keep-outs, and on demand by extent (a grid of cells,
  // with the objects that span many cells or cannot be placed kept aside). Kept per document,
  // journal and definitions on this thread: built with the first answer that names objects, then
  // brought to each later summary's position by the summary from its own, each object edited in
  // between filed again as it is now. The extents are read again when the library or one of the
  // document's own fields changed (they read the footprints and the stack-up).
  const finders = new WeakMap();
  function finderAt(S, store, doc, project, side) {
    let byStore = finders.get(doc);
    if (!byStore) finders.set(doc, byStore = new WeakMap());
    let F = byStore.get(store);
    if (F && (F.project !== project || F.defs !== side.defs)) F = null;
    if (F && (F.cursor.seq !== S.to || F.cursor.stamp?.text !== S.cursor.stamp?.text)) {
      const D = F.cursor.stamp ? of(doc, F.cursor, {store, defs: side.defs, project}) : null;
      if (!D || D.to !== S.to || !D.outside) F = null;
      else {
        if (D.outside.library || D.outside.keys.size) F.grid = null;
        for (const [id, o] of D.objects) if (!F.file(id, o.live)) { F = null; break; }
        if (F) F.cursor = D.cursor;
      }
    }
    if (!F) {
      stats.finders++;
      F = finder(doc, project, side, S.cursor);
      if (!F) { byStore.delete(store); return null; }
      byStore.set(store, F);
    }
    return F;
  }
  function finder(doc, project, side, cursor) {
    const F = {project, defs: side.defs, cursor, facts: new Map(), byNet: new Map(), byRef: new Map(), parts: new Set(), keepouts: new Set(), grid: null};
    const add = (m, k, id) => { let l = m.get(k); if (!l) m.set(k, l = new Set()); l.add(id); };
    const drop = (m, k, id) => { const l = m.get(k); if (l) { l.delete(id); if (!l.size) m.delete(k); } };
    // File an object as it is now (null: it left), in place of what it was filed as.
    F.file = (id, item) => {
      const old = F.facts.get(id);
      if (old) {
        for (const n of old.nets) drop(F.byNet, n, id);
        if (old.ref !== undefined) drop(F.byRef, old.ref, id);
        F.parts.delete(id); F.keepouts.delete(id); F.facts.delete(id);
        F.grid?.drop(id);
      }
      if (!item) return true;
      if (item.id !== id) return false;
      const part = item.kind === "part", nets = part ? [...new Set(Object.values(item.pinNets || {}).filter(n => typeof n === "string" && n))] : [item.net || ""];
      const ref = part && typeof item.ref === "string" ? item.ref : undefined;
      F.facts.set(id, {nets, ref});
      for (const n of nets) add(F.byNet, n, id);
      if (ref !== undefined) add(F.byRef, ref, id);
      if (part) F.parts.add(id); else if (item.keepout) F.keepouts.add(id);
      F.grid?.file(id, item);
      return true;
    };
    for (const item of doc.items || []) { if (F.facts.has(item.id)) return null; F.file(item.id, item); }
    F.extents = () => F.grid ??= extentGrid(doc, side, F.facts.keys());
    return F;
  }
  // The extent of each object in a grid of square cells. An object that spans more than 64 cells,
  // or has no extent, is kept aside and asked of every region (one with no extent is inside every one).
  function extentGrid(doc, side, ids) {
    const items = new Map((doc.items || []).map(i => [i.id, i])), boxes = new Map();
    let w = 0, n = 0;
    for (const id of ids) {
      let b = null;
      try { b = boxOf("extent", items.get(id), doc, side.defs, side.copper()); } catch { b = null; }
      boxes.set(id, b);
      if (b) { w += Math.max(b[2] - b[0], b[3] - b[1]); n++; }
    }
    const cell = Math.max(n ? 4 * w / n : 1, 1e-3), cells = new Map(), wide = new Set();
    const span = b => [Math.floor(b[0] / cell), Math.floor(b[1] / cell), Math.floor(b[2] / cell), Math.floor(b[3] / cell)];
    const key = (x, y) => x + "," + y;
    const put = (id, b) => {
      boxes.set(id, b);
      const c = b && span(b);
      if (!c || (c[2] - c[0] + 1) * (c[3] - c[1] + 1) > 64) { wide.add(id); return; }
      for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) { const k = key(x, y); let l = cells.get(k); if (!l) cells.set(k, l = new Set()); l.add(id); }
    };
    for (const [id, b] of [...boxes]) put(id, b);
    return {
      drop(id) {
        if (!boxes.has(id)) return;
        const b = boxes.get(id), c = b && span(b);
        boxes.delete(id);
        if (wide.delete(id)) return;
        for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) { const k = key(x, y), l = cells.get(k); if (l) { l.delete(id); if (!l.size) cells.delete(k); } }
      },
      file(id, item) { let b = null; try { b = boxOf("extent", item, doc, side.defs, side.copper()); } catch { b = null; } put(id, b); },
      // The objects whose extent meets one of these regions, added to out.
      reach(regions, out) {
        for (const id of wide) { const b = boxes.get(id); if (!b || regions.some(q => overlap(q, b))) out.add(id); }
        for (const q of regions) {
          const c = span(q);
          // A region wider than the grid holds is asked of every object filed in it.
          if ((c[2] - c[0] + 1) * (c[3] - c[1] + 1) > cells.size) { for (const l of cells.values()) for (const id of l) if (overlap(q, boxes.get(id))) out.add(id); continue; }
          for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) for (const id of cells.get(key(x, y)) || []) if (overlap(q, boxes.get(id))) out.add(id);
        }
      }
    };
  }
  function reset(doc) {
    if (doc) { memo.delete(doc); tables.delete(doc); coppers.delete(doc); finders.delete(doc); }
    for (const k of Object.keys(stats)) stats[k] = 0;
  }
  return Object.freeze({of, cursor, facts, netsOf, layersOf, box: boxOf, tally, index, stats: () => ({...stats}), reset});
})();
