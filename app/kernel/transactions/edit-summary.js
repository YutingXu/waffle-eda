"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// WaffleEditSummary: shared per-document change summary, rule scopes, tallies, indexes, and object finder.
globalThis.WaffleEditSummary = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, A = () => G.Waffle;
  const stats = {summaries: 0, shared: 0, sides: 0, carried: 0, parses: 0, boxes: 0, compiles: 0, scopeUpdates: 0, scans: 0, tallies: 0, indexes: 0, finders: 0};
  const union = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const finite = b => !!b && b.length === 4 && b.every(Number.isFinite);
  const overlap = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  const addSet = (m, k, v) => { let s = m.get(k); if (!s) m.set(k, s = new Set()); s.add(v); };
  const dropSet = (m, k, v) => { const s = m.get(k); if (s && s.delete(v) && !s.size) m.delete(k); };
  const CONFINED = new Set(["track", "graphic", "label", "text", "polygon"]), NO_DEFINITIONS = Object.freeze(new Map());
  const coppers = new WeakMap(), memo = new WeakMap(), tables = new WeakMap(), finders = new WeakMap(), KEEP = 6, RING = 32;

  function netsOf(item) {
    if (item.kind !== "part") return [item.net || ""];
    const pn = item.pinNets; if (!pn) return [];
    let first, second, set;
    for (const k in pn) {
      if (!Object.prototype.hasOwnProperty.call(pn, k)) continue;
      const n = pn[k] || "";
      if (first === undefined) first = n; else if (n === first) continue;
      else if (second === undefined) second = n; else if (n === second) continue;
      else (set ??= new Set([first, second])).add(n);
    }
    return set ? [...set] : second !== undefined ? [first, second] : first !== undefined ? [first] : [];
  }
  const layersOf = item => typeof item.layer !== "string" || !item.layer || item.layer === "Multi" || item.keepout || item.dimension ? null :
    CONFINED.has(item.kind) || item.kind === "pad" && !(item.drill > 0) ? [item.layer] : null;
  function strokeBox(item) {
    const pts = item.points; if (!Array.isArray(pts) || !pts.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], x = p[0], y = p[1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
    if (x0 === Infinity) return null;
    let m = (+item.width || 0) / 2; const arc = !item.fill && item.arc && A().pathArc?.(item);
    if (arc?.r > 0) {
      let chord = 0; for (let k = 1; k < pts.length; k++) chord = Math.max(chord, Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      const half = Math.min(chord / 2, arc.r); m += arc.r - Math.sqrt(arc.r * arc.r - half * half);
    }
    return [x0 - m, y0 - m, x1 + m, y1 + m];
  }
  const padsOf = (item, doc, defs) => item.kind === "part" ? (G.WaffleResolvedLand?.readDefinition?.(defs, item.def, doc, item) ?? defs?.get?.(item.def))?.footprint?.pads || [] : [item];
  function copperBox(item, doc, defs, copper, placed) {
    if (doc.kind === "pcb" && (item.kind === "via" || item.kind === "pad" || item.kind === "part")) {
      const C = G.WaffleLandContours, part = item.kind === "part" ? item : null;
      if (!C || !G.WaffleResolvedLand) return null;
      let b = null;
      if (placed) for (const q of placed) b = union(b, C.contactBox(q));
      else for (const p of padsOf(item, doc, defs)) for (const q of C.placedCopper(p, part, copper)) b = union(b, C.contactBox(q));
      return finite(b) ? b : null;
    }
    const b = strokeBox(item); return finite(b) ? b : null;
  }
  function extentBox(item, doc, defs, copper, lands) {
    const kind = item.kind;
    const readLands = () => { if (lands === undefined) try { lands = copperBox(item, doc, defs, copper); } catch { lands = null; } return lands; };
    if (!item.dimension && Array.isArray(item.points) && item.points.length && (doc.kind !== "pcb" || kind !== "via" && kind !== "pad" && kind !== "part")) {
      if (finite(readLands()) && !(+item.width < 0)) return lands;
    }
    let b = null;
    const w = kind === "via" || kind === "pad" ? item.w || item.diameter : undefined;
    const h = kind === "via" || kind === "pad" ? item.h || item.diameter : undefined;
    if (!item.dimension && !item.points && (kind === "via" || kind === "pad") &&
        typeof item.x === "number" && typeof item.y === "number" && Number.isFinite(item.x) && Number.isFinite(item.y) &&
        typeof w === "number" && typeof h === "number" && Number.isFinite(w) && Number.isFinite(h) &&
        (item.angle == null || typeof item.angle === "number" && Number.isFinite(item.angle))) {
      const x = item.x, y = item.y, hw = Math.abs(w) / 2, hh = Math.abs(h) / 2, a = item.angle || 0;
      let rx = hw, ry = hh;
      if (a) { const r = a * Math.PI / 180, c = Math.abs(Math.cos(r)), s = Math.abs(Math.sin(r)); rx = hw * c + hh * s; ry = hw * s + hh * c; }
      if (finite(readLands()) && lands[0] <= x - rx && lands[1] <= y - ry && lands[2] >= x + rx && lands[3] >= y + ry) return lands;
      b = [x - rx, y - ry, x + rx, y + ry];
    } else {
      try { const m = A().bounds(A().itemPoints(item, defs?.get?.(item.def), doc.kind)); if (finite(m)) b = m; } catch {}
    }
    if (!b && kind === "part" && defs?.get) try {
      let pBox = null;
      for (const p of A().pins(item, defs.get(item.def), doc.kind)) { const r = Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2 || .3; pBox = union(pBox, [p.at[0] - r, p.at[1] - r, p.at[0] + r, p.at[1] + r]); }
      b = pBox;
    } catch {}
    b = union(b, readLands());
    if (finite(b)) return b;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) return null;
    const r = kind === "part" ? 2 : Math.max(+item.diameter || 0, +item.w || 0, +item.h || 0) / 2 || .5;
    return [item.x - r, item.y - r, item.x + r, item.y + r];
  }
  const BOXES = {copper: copperBox, extent: extentBox};
  const boxOf = (which, item, doc, defs, copper, lands) => { const f = BOXES[which || "copper"]; if (!f) throw Error("WaffleEditSummary: no box named " + which); stats.boxes++; return f(item, doc, defs, copper ?? G.WaffleLandContours?.copperLookup?.(doc, defs), lands); };
  const recorded = v => v === undefined ? null : typeof v === "string" ? (stats.parses++, JSON.parse(v)) : v.table ? {id: v.id, kind: "textframe"} : v;
  class Side {
    constructor(id, rec, slot, live, env, same, twin) {
      this.id = id; this._rec = rec; this._slot = slot; this._live = live; this._env = env; this._item = undefined; this._twin = twin || null;
      this._kind = same?._kind; this._ref = same?._ref; this._nets = same?._nets; this._layers = same?._layers;
      this._copper = same?._copper; this._extent = same?._extent;
      this._boxes = same?._boxes ? new Map(same._boxes) : null; stats.sides++;
    }
    get item() {
      if (this._item === undefined) {
        if (this._twin) this._item = this._twin.item;
        else if (this._live && (this._rec === undefined || this._env.current())) this._item = this._live;
        else if (this._slot && typeof this._rec.readSide === "function") {
          const v = this._rec.readSide(this._slot);
          this._item = v === undefined ? null : typeof v === "string" ? (stats.parses++, JSON.parse(v)) : v.table ? {id: v.id, kind: "textframe"} : (stats.parses++, v);
        } else this._item = recorded(this._slot ? this._rec[this._slot] : this._rec);
      }
      return this._item;
    }
    get kind() { return this._kind ??= this._twin ? this._twin.kind : this.item.kind; }
    get ref() { if (this._ref === undefined) { const i = this.item; this._ref = i.kind === "part" ? i.ref || "" : false; } return this._ref === false ? undefined : this._ref; }
    get nets() { return this._nets ??= this._twin ? this._twin.nets : netsOf(this.item); }
    get layers() { return this._layers === undefined ? this._layers = this._twin ? this._twin.layers : layersOf(this.item) : this._layers; }
    box(which = "copper") {
      if (which === "copper") {
        if (this._copper !== undefined) return this._copper;
        if (this._twin && this._twin._env.defs === this._env.defs) return this._twin.box("copper");
        const e = this._env; return this._copper = boxOf("copper", this.item, e.doc, e.defs, e.copper());
      }
      if (which === "extent") {
        if (this._extent !== undefined) return this._extent;
        if (this._twin && this._twin._env.defs === this._env.defs) return this._twin.box("extent");
        const e = this._env; stats.boxes++;
        let lands; try { lands = this.box("copper"); } catch { lands = null; }
        return this._extent = extentBox(this.item, e.doc, e.defs, e.copper(), lands);
      }
      if (this._twin && this._twin._env.defs === this._env.defs && !this._boxes?.has(which)) return this._twin.box(which);
      const boxes = this._boxes ??= new Map(); let b = boxes.get(which);
      if (b === undefined && !boxes.has(which)) {
        const e = this._env; b = boxOf(which, this.item, e.doc, e.defs, e.copper());
        boxes.set(which, b);
      }
      return b;
    }
  }
  const facts = (item, doc, defs, copper) => new Side(item.id, undefined, null, item, {doc, defs, copper: () => copper ??= G.WaffleLandContours?.copperLookup?.(doc, defs), current: () => true});

  function versionsRead(store, doc, project) { try { return store.documentVersions?.(doc, project, true) ?? null; } catch { return null; } }
  function stampFromVersion(v, store, doc, project, withKeys) {
    if (!v) return null;
    let others = v.others ?? "", otherFields = v.others === undefined ? "" : v.others.slice(v.others.indexOf(",") + 1);
    if (v.others === undefined) for (const d of project?.documents || []) if (d !== doc) {
      let o = null; try { o = store.documentVersions(d, project, true); } catch {} if (!o) return null;
      others += "|" + o.floor + "," + o.items + "," + o.outer; otherFields += "|" + o.floor + "," + o.outer;
    }
    const text = v.floor + "/" + v.outer + "/" + v.project + "/" + v.parameters + "/" + v.library + "/" + (project?.documents?.length || 0) + "/" + others;
    if (!withKeys) return {text};
    let keys = null; try { keys = store.documentKeyVersions?.(doc, project, true) ?? null; } catch {}
    return {floor: v.floor, outer: v.outer, pours: v.pours, project: v.project, parameters: v.parameters, library: v.library, others, otherFields, keys, text};
  }
  const seqOf = (store, doc) => { try { return store.recordedChanges?.(doc, null)?.seq ?? null; } catch { return null; } };
  const projectOf = (store, env) => env.project ?? store.root?.() ?? null;
  const cursor = (doc, env = {}) => {
    const store = env.store || G.WaffleJournal; if (!store || !doc) return null;
    if (env.settle && store.unrecorded?.()) store.changed?.(doc, null);
    const project = projectOf(store, env), v = versionsRead(store, doc, project), seq = v?.seq ?? seqOf(store, doc);
    return seq == null ? null : {seq, stamp: stampFromVersion(v, store, doc, project, true)};
  };
  function outsideOf(before, now, store) {
    if (!before || !now) return null;
    const keys = new Set();
    if (before.keys && now.keys) for (const k of Object.keys(now.keys)) if (now.keys[k] !== before.keys[k]) keys.add(k);
    let definitions;
    const out = {library: before.library !== now.library, project: before.project !== now.project, parameters: before.parameters !== now.parameters,
      pours: before.pours !== now.pours, documents: before.others !== now.others, documentFields: before.otherFields !== now.otherFields, keys,
      get definitions() { if (definitions === undefined) { if (!out.library) definitions = new Set(); else try { definitions = store?.libraryChanges?.(before.library, now.library) ?? null; } catch { definitions = null; } } return definitions; }};
    if (!keys.size && before.outer !== now.outer) keys.add("*");
    out.any = out.library || out.project || out.parameters || out.documents || keys.size > 0;
    out.definitionsBefore = !out.library ? NO_DEFINITIONS : store?.definitionsChanged?.(before.library) ?? null;
    return out;
  }
  const copperFor = (doc, defs, stamp) => { const old = stamp && coppers.get(doc); if (old && old.key === stamp.text && old.defs === defs) return old.lookup; const lookup = G.WaffleLandContours?.copperLookup?.(doc, defs); if (stamp && lookup) coppers.set(doc, {key: stamp.text, defs, lookup}); return lookup; };
  const idIn = (v, id) => typeof v !== "string" ? v.id : v.startsWith('{"id":' + JSON.stringify(id) + ",") ? id : recorded(v).id;
  function of(doc, from, env = {}) {
    const store = env.store || G.WaffleJournal, since = typeof from === "number" ? from : from?.seq;
    if (!store?.recordedSides || !doc || since == null) return null;
    if (env.settle && store.unrecorded?.()) store.changed?.(doc, since);
    const project = projectOf(store, env), v = versionsRead(store, doc, project), to = v?.seq ?? seqOf(store, doc);
    if (to == null) return null;
    const stamp = stampFromVersion(v, store, doc, project, true), defs = env.defs ?? null, before = typeof from === "number" ? null : from.stamp, any = env.defs === undefined;
    let list = memo.get(doc); if (!list) memo.set(doc, list = []);
    const hit = list.find(e => e.store === store && e.project === project && (any || e.defs === defs) && e.from === since && e.to === to && e.stamp === stamp?.text && e.before === before?.text && e.pours === stamp?.pours && e.poursBefore === before?.pours);
    if (hit) { stats.shared++; return hit.summary; }
    const read = store.recordedSides(doc, since, env.limit ?? 8192);
    if (!read?.sides || read.seq !== to) return null;
    let copper, moved = false;
    const side = {doc, defs, copper: () => copper ??= copperFor(doc, defs, stamp), current: () => !moved && !(moved = seqOf(store, doc) !== to)};
    const prior = stamp && list.find(e => e.store === store && e.project === project && e.defs === defs && e.to === since && e.stamp === stamp.text)?.summary.objects;
    const twin = stamp && list.find(e => e.store === store && e.project === project && e.from === since && e.to === to && e.stamp === stamp.text)?.summary.objects;
    const objects = new Map(), gone = new Map();
    for (const e of read.sides) {
      const live = e.item, sid = typeof e.wasId === "function" ? e.wasId() : undefined;
      const wasId = sid !== undefined ? sid : e.was === undefined ? null : idIn(e.was, live.id), nowId = e.present ? live.id : null;
      const oPrior = prior && wasId != null ? prior.get(wasId) : null, same = oPrior && oPrior.live === live && oPrior.now ? (stats.carried++, oPrior.now) : null;
      const was = wasId == null ? null : new Side(wasId, e, "was", null, side, same, twin?.get(wasId)?.was), now = nowId == null ? null : new Side(nowId, e, "now", live, side, null, twin?.get(nowId)?.now);
      const put = (id, w, n) => {
        const o = objects.get(id);
        if (!o) { objects.set(id, {was: w, now: n, live: n ? live : null}); if (!e.present) gone.set(id, live); return true; }
        if (o.was && !o.now && !w && n) { o.now = n; o.live = live; o.left = gone.get(id); return true; }
        if (!o.was && o.now && w && !n) { o.was = w; if (!e.present) o.left = live; return true; }
        return false;
      };
      if (was && now && wasId !== nowId) { if (!put(wasId, was, null) || !put(nowId, null, now)) return null; }
      else if (!put(wasId ?? nowId, was, now)) return null;
    }
    stats.summaries++;
    let ids, items, nets, components;
    const boxes = new Map(), scopes = new Map(), touched = new Map(), compiledMemo = new Map();
    const each = fn => { for (const o of objects.values()) for (const x of [o.was, o.now]) if (x) fn(x); };
    const summary = {from: since, to, cursor: {seq: to, stamp}, objects, outside: outsideOf(before, stamp, store),
      get ids() { return ids ??= new Set(objects.keys()); },
      get items() { if (!items) { items = new Map(); for (const [id, o] of objects) if (o.live) items.set(id, o.live); } return items; },
      get nets() { if (!nets) { nets = new Set(); each(x => { for (const n of x.nets) nets.add(n); }); } return nets; },
      get components() { if (!components) { components = new Set(); each(x => { if (x.ref) components.add(x.ref); }); } return components; },
      boxes(which = "copper") { let out = boxes.get(which); if (!out) { out = []; each(x => { const b = x.box(which); if (b) out.push(b); }); boxes.set(which, out); } return out; },
      compiled(o) {
        const R = Host.get("rulesEngine"); if (!R?.compiled || seqOf(store, doc) !== to) return null;
        const key = o?.rules ?? null, plain = !o || Object.keys(o).every(k => k === "rules"), dragging = !!Host.activeEditor()?.drag?.();
        if (plain && !dragging && compiledMemo.has(key)) return compiledMemo.get(key);
        try { stats.compiles++; const res = R.compiled(doc, {defs: defs ?? undefined, project: project ?? undefined, ...(store && {store}), ...(o || null)}); if (plain && !dragging && res) compiledMemo.set(key, res); return res; } catch { return null; }
      },
      scope(types, o) { const k = typesKey(types, doc, project, o); if (!scopes.has(k)) scopes.set(k, scopeAnswer(summary, store, doc, project, defs, [...types], before, stamp, o)); return scopes.get(k); },
      touched(types, o) { const k = typesKey(types, doc, project, o); if (!touched.has(k)) touched.set(k, touchedBy(summary, summary.scope(types, o), doc, side, store, project)); return touched.get(k); }};
    list.unshift({store, project, defs, from: since, to, stamp: stamp?.text, before: before?.text, pours: stamp?.pours, poursBefore: before?.pours, summary});
    if (list.length > KEEP) list.length = KEEP;
    return summary;
  }

  const isGiven = (doc, project, o) => o?.rules ? o.rules !== Host.get("rulesEngine")?.stored?.(doc, project) : !!o?.compiled;
  const typesKey = (types, doc, project, o) => [...types].sort().join(",") + (isGiven(doc, project, o) ? "|given" : ""), everything = why => ({all: true, why, nets: new Set(), components: new Set(), ids: new Set(), boxes: []});
  function scopeAnswer(S, store, doc, project, defs, types, before, stamp, o) {
    const K = Host.get("rulesEngine")?.kit;
    if (!K?.membership) return everything("rules");
    const vNow = versionsRead(store, doc, project), curSeq = vNow?.seq ?? seqOf(store, doc);
    if (curSeq !== S.to || stampFromVersion(vNow, store, doc, project, false)?.text !== stamp?.text) return everything("stale");
    let byStore = tables.get(doc); if (!byStore) tables.set(doc, byStore = new WeakMap());
    let byDoc = byStore.get(store); if (!byDoc) byStore.set(store, byDoc = new Map());
    const given = isGiven(doc, project, o), key = typesKey(types, doc, project, o);
    let T = byDoc.get(key);
    if (!T || T.store !== store || T.project !== project) byDoc.set(key, T = {store, project, table: K.membership(types, {boxes: true}), seq: null, stamp: null, ring: [], dropped: -1});
    if (T.seq !== S.to || T.stamp !== (stamp?.text ?? null) || !stamp) {
      let compiled = null; try { compiled = o?.compiled ?? S.compiled(given && o?.rules ? {rules: o.rules} : undefined); } catch {}
      let changes = null;
      if (T.seq != null && stamp && T.stamp === stamp.text) {
        if (T.seq === S.from) changes = {ids: S.ids, items: S.items};
        else { let ch = null; try { ch = store.recordedChanges(doc, T.seq, 8192); } catch {} if (ch?.ids && ch.seq === S.to) changes = {ids: ch.ids, items: ch.items}; }
      }
      stats.scopeUpdates++;
      let answer;
      try { answer = compiled ? T.table.update(doc, compiled, changes) : everything("rules"); } catch { answer = everything("rules"); }
      T.ring.push({fromSeq: T.seq, toSeq: S.to, toStamp: stamp?.text ?? null, answer});
      if (T.ring.length > RING) T.dropped = Math.max(T.dropped, T.ring.shift().toSeq);
      T.seq = S.to; T.stamp = stamp?.text ?? null;
    }
    if (!before) return everything("cursor");
    const ring = T.ring; let start = -1;
    for (let k = ring.length - 1; k >= 0; k--) if (ring[k].toSeq === S.from && ring[k].toStamp === before.text) { start = k + 1; break; }
    if (start < 0) { if (T.dropped >= S.from) return everything("history"); start = ring.findIndex(e => e.toSeq >= S.from); if (start < 0) start = ring.length; }
    const out = {all: false, nets: new Set(), components: new Set(), ids: new Set(), boxes: []};
    for (let k = start; k < ring.length; k++) {
      const a = ring[k].answer; if (a.all) return a;
      for (const n of a.nets) out.nets.add(n); for (const n of a.components) out.components.add(n); for (const n of a.ids) out.ids.add(n); out.boxes.push(...a.boxes);
    }
    return out;
  }
  function touchedBy(S, a, doc, side, store, project) {
    if (!a || a.all) return null;
    if (!a.nets.size && !a.components.size && !a.ids.size && !a.boxes.length) return [];
    const F = seqOf(store, doc) === S.to ? finderAt(S, store, doc, project, side) : null;
    if (!F) return scanFor(S, a, doc, side);
    const out = new Set();
    for (const id of a.ids) if (F.facts.has(id)) out.add(id);
    for (const ref of a.components) for (const id of F.byRef.get(ref) || []) out.add(id);
    if (a.nets.size) { for (const n of a.nets) for (const id of F.byNet.get(n) || []) out.add(id); if (a.nets.has("")) { for (const id of F.parts) out.add(id); for (const id of F.keepouts) out.add(id); } }
    if (a.boxes.length) F.extents().reach(a.boxes, out);
    return [...out].filter(id => !S.objects.has(id));
  }
  function scanFor(S, a, doc, side) {
    stats.scans++; const out = [], any = a.nets.has("");
    for (const item of doc.items || []) if (!S.objects.has(item.id)) {
      let hit = a.ids.has(item.id);
      if (!hit && a.boxes.length) { const b = boxOf("extent", item, doc, side.defs, side.copper()); hit = !b || a.boxes.some(x => overlap(x, b)); }
      if (!hit) hit = item.kind === "part" ? a.components.has(item.ref) || a.nets.size > 0 && (any || Object.values(item.pinNets || {}).some(n => a.nets.has(n))) : a.nets.has(item.net || "") || !!item.keepout && any;
      if (hit) out.push(item.id);
    }
    return out;
  }

  function docCache(spec, onFollow, onBuild) {
    const states = new WeakMap(), outside = spec.outside || (o => o.any || o.pours);
    return {forget: doc => states.delete(doc), read(doc, env = {}) {
      const store = env.store || G.WaffleJournal, defs = env.defs ?? null, project = store ? projectOf(store, env) : null;
      let st = states.get(doc); if (st && (st.store !== store || st.project !== project)) st = null;
      if (st) { const S = of(doc, st.cursor, env); if (S && S.outside && !outside(S.outside) && onFollow(st, S, doc, defs, store, project)) { st.cursor = S.cursor; return st; } }
      const next = onBuild(doc, defs, store, project, store ? cursor(doc, env) : null, states.get(doc));
      if (next.kept) states.set(doc, next); else states.delete(doc);
      return next;
    }};
  }
  function tally(spec) {
    const byDef = !!spec.definitions, listed = (item, doc, defs) => { const out = []; spec.keys(item, doc, defs, k => { out.push(k); }); return out; };
    const keep = (st, item, defs, keys) => { st.parts.set(item.id, keys); const from = defs?.get?.(item.def)?.mirrorOf; if (from != null) addSet(st.mirrors, from, item.def); };
    function followLibrary(st, S, doc, defs, store, project, inc, dec) {
      const changed = S.outside.definitions; if (!changed) return false; if (!changed.size) return true;
      let uses = null; try { uses = store?.documentItems?.(doc, project)?.uses ?? null; } catch {} if (!uses) return false;
      const ids = new Set(changed); for (const id of changed) for (const m of st.mirrors.get(id) || []) ids.add(m);
      for (const id of ids) for (const part of uses.get(id)?.values() || []) {
        const was = st.parts.get(part.id); if (!was) return false;
        const now = listed(part, doc, defs); for (const k of now) inc(k); for (const k of was) dec(k); keep(st, part, defs, now);
      }
      return true;
    }
    return docCache(spec, (st, S, doc, defs, store, project) => {
      let moved = false; const counts = st.counts;
      const dec = k => { const n = counts.get(k) - 1; if (n > 0) counts.set(k, n); else { counts.delete(k); moved = true; } };
      const inc = k => { const n = counts.get(k); if (n) counts.set(k, n + 1); else { counts.set(k, 1); moved = true; } };
      if (!byDef) {
        for (const o of S.objects.values()) if (o.now) spec.keys(o.now.item, doc, defs, inc);
        for (const o of S.objects.values()) if (o.was) spec.keys(o.was.item, doc, defs, dec);
        if (st.members) {
          for (const o of S.objects.values()) if (o.was) spec.keys(o.was.item, doc, defs, k => dropSet(st.members, k, o.was.id));
          for (const o of S.objects.values()) if (o.now) spec.keys(o.now.item, doc, defs, k => addSet(st.members, k, o.now.id));
        }
      } else {
        const gone = [];
        for (const o of S.objects.values()) if (o.was) { const was = st.parts.get(o.was.id); if (was) { gone.push(was); st.parts.delete(o.was.id); } else if (o.was.kind === "part") return false; else gone.push(listed(o.was.item, doc, defs)); }
        for (const o of S.objects.values()) if (o.now) { const item = o.now.item, now = listed(item, doc, defs); for (const k of now) inc(k); if (item.kind === "part") { if (st.parts.has(item.id)) return false; keep(st, item, defs, now); } }
        for (const list of gone) for (const k of list) dec(k);
        if (S.outside.library && !followLibrary(st, S, doc, defs, store, project, inc, dec)) return false;
      }
      if (moved) st.version++; return true;
    }, (doc, defs, store, project, at, prev) => {
      stats.tallies++;
      const counts = new Map(), members = spec.members && !byDef ? new Map() : null; let id;
      const add = members ? k => { counts.set(k, (counts.get(k) || 0) + 1); addSet(members, k, id); } : k => counts.set(k, (counts.get(k) || 0) + 1);
      const next = {counts, members, version: (prev?.version || 0) + 1, cursor: at, store, project, kept: !!at?.stamp, parts: byDef ? new Map() : null, mirrors: new Map()};
      for (const item of doc.items || []) {
        id = item.id; if (!byDef || item.kind !== "part") { spec.keys(item, doc, defs, add); continue; }
        const keys = listed(item, doc, defs); for (const k of keys) add(k); if (next.parts.has(item.id)) next.kept = false; keep(next, item, defs, keys);
      }
      return next;
    });
  }
  function index(spec) {
    const none = Object.freeze([]), keysOf = (item, doc, defs) => {
      let out = none, seen = null;
      spec.keys(item, doc, defs, k => {
        if (out === none) { out = [k]; return; }
        if (seen) { if (!seen.has(k)) { seen.add(k); out.push(k); } return; }
        if (out.includes(k)) return;
        out.push(k);
        if (out.length === 8) seen = new Set(out);
      });
      return out;
    };
    const get = (st, doc, key) => { const list = st.lists.get(key); if (!list || !st.loose.has(key)) return list || none; const want = new Set(list), out = doc.items.filter(i => want.has(i)); st.lists.set(key, out); st.loose.delete(key); return out; };
    return docCache(spec, (st, S, doc, defs) => {
      const bulk = S.objects.size > 8;
      let docSet = null;
      const dropByKey = bulk ? new Map() : null, addByKey = bulk ? new Map() : null;
      for (const [id, o] of S.objects) {
        const old = o.was ? st.byId.get(o.was.id) : undefined, now = o.now ? o.live : null, before = old ? st.keys.get(old) : none, after = now ? keysOf(now, doc, defs) : none;
        if (old === now && before.length === after.length && before.every((k, n) => k === after[n])) continue;
        if (old && now && old !== now && (bulk ? (docSet ??= new Set(doc.items)).has(old) : doc.items.includes(old))) return false;
        if (old) {
          if (bulk) for (const k of before) addSet(dropByKey, k, old);
          else for (const k of before) { const l = st.lists.get(k), at = l ? l.indexOf(old) : -1; if (at >= 0 && l.length > 1) l.splice(at, 1); else if (at >= 0) { st.lists.delete(k); st.loose.delete(k); } }
          st.byId.delete(o.was.id); st.keys.delete(old);
        }
        if (now && after.length) {
          if (st.byId.has(id)) return false;
          if (bulk) for (const k of after) { let a = addByKey.get(k); if (!a) addByKey.set(k, a = []); a.push(now); }
          else for (const k of after) { const l = st.lists.get(k); if (l) { l.push(now); st.loose.add(k); } else st.lists.set(k, [now]); }
          st.byId.set(id, now); st.keys.set(now, after);
        }
      }
      if (bulk) {
        for (const [k, gone] of dropByKey) { const l = st.lists.get(k); if (!l) continue; const kept = l.filter(x => !gone.has(x)); if (kept.length) st.lists.set(k, kept); else { st.lists.delete(k); st.loose.delete(k); } }
        for (const [k, added] of addByKey) { const l = st.lists.get(k); if (l) { for (const item of added) l.push(item); st.loose.add(k); } else { st.lists.set(k, added); if (added.length > 1) st.loose.add(k); } }
      }
      return true;
    }, (doc, defs, store, project, at) => {
      stats.indexes++;
      const lists = new Map(), byId = new Map(), keys = new Map(), seen = new Set(); let twins = false;
      for (const item of doc.items || []) {
        if (seen.has(item.id)) twins = true; else seen.add(item.id);
        const own = keysOf(item, doc, defs); if (!own.length) continue;
        byId.set(item.id, item); keys.set(item, own); for (const k of own) { const l = lists.get(k); if (l) l.push(item); else lists.set(k, [item]); }
      }
      const next = {lists, byId, keys, loose: new Set(), cursor: at, store, project, kept: !!at?.stamp && !twins, get: key => get(next, doc, key)}; return next;
    });
  }
  function finderAt(S, store, doc, project, side) {
    let byStore = finders.get(doc); if (!byStore) finders.set(doc, byStore = new WeakMap());
    let F = byStore.get(store); if (F && (F.project !== project || F.defs !== side.defs)) F = null;
    if (F && (F.cursor.seq !== S.to || F.cursor.stamp?.text !== S.cursor.stamp?.text)) {
      const D = F.cursor.stamp ? of(doc, F.cursor, {store, defs: side.defs, project}) : null;
      if (!D || D.to !== S.to || !D.outside) F = null;
      else { if (D.outside.library || D.outside.keys.size) F.grid = null; for (const [id, o] of D.objects) if (!F.file(id, o.live)) { F = null; break; } if (F) F.cursor = D.cursor; }
    }
    if (!F) { stats.finders++; F = finder(doc, project, side, S.cursor); if (!F) { byStore.delete(store); return null; } byStore.set(store, F); }
    return F;
  }
  function finder(doc, project, side, cursor) {
    const F = {project, defs: side.defs, cursor, facts: new Map(), byNet: new Map(), byRef: new Map(), parts: new Set(), keepouts: new Set(), grid: null};
    F.file = (id, item) => {
      const old = F.facts.get(id);
      if (old) { for (const n of old.nets) dropSet(F.byNet, n, id); if (old.ref !== undefined) dropSet(F.byRef, old.ref, id); F.parts.delete(id); F.keepouts.delete(id); F.facts.delete(id); F.grid?.drop(id); }
      if (!item) return true; if (item.id !== id) return false;
      const part = item.kind === "part", nets = part ? [...new Set(Object.values(item.pinNets || {}).filter(n => typeof n === "string" && n))] : [item.net || ""];
      const ref = part && typeof item.ref === "string" ? item.ref : undefined;
      F.facts.set(id, {nets, ref}); for (const n of nets) addSet(F.byNet, n, id); if (ref !== undefined) addSet(F.byRef, ref, id);
      if (part) F.parts.add(id); else if (item.keepout) F.keepouts.add(id); F.grid?.file(id, item); return true;
    };
    for (const item of doc.items || []) { if (F.facts.has(item.id)) return null; F.file(item.id, item); }
    F.extents = () => F.grid ??= extentGrid(doc, side, F.facts.keys());
    return F;
  }
  function extentGrid(doc, side, ids) {
    const items = new Map((doc.items || []).map(i => [i.id, i])), boxes = new Map(), cells = new Map(), wide = new Set();
    const ext = item => { try { return boxOf("extent", item, doc, side.defs, side.copper()); } catch { return null; } };
    let w = 0, n = 0; for (const id of ids) { const b = ext(items.get(id)); boxes.set(id, b); if (b) { w += Math.max(b[2] - b[0], b[3] - b[1]); n++; } }
    const cell = Math.max(n ? 4 * w / n : 1, 1e-3), span = b => [Math.floor(b[0] / cell), Math.floor(b[1] / cell), Math.floor(b[2] / cell), Math.floor(b[3] / cell)];
    const put = (id, b) => { boxes.set(id, b); const c = b && span(b); if (!c || (c[2] - c[0] + 1) * (c[3] - c[1] + 1) > 64) { wide.add(id); return; } for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) addSet(cells, x + "," + y, id); };
    for (const [id, b] of [...boxes]) put(id, b);
    return {drop(id) { if (!boxes.has(id)) return; const b = boxes.get(id), c = b && span(b); boxes.delete(id); if (wide.delete(id)) return; for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) dropSet(cells, x + "," + y, id); },
      file: (id, item) => put(id, ext(item)),
      reach(regions, out) {
        for (const id of wide) { const b = boxes.get(id); if (!b || regions.some(q => overlap(q, b))) out.add(id); }
        for (const q of regions) {
          const c = span(q);
          if ((c[2] - c[0] + 1) * (c[3] - c[1] + 1) > cells.size) { for (const l of cells.values()) for (const id of l) if (overlap(q, boxes.get(id))) out.add(id); continue; }
          for (let x = c[0]; x <= c[2]; x++) for (let y = c[1]; y <= c[3]; y++) for (const id of cells.get(x + "," + y) || []) if (overlap(q, boxes.get(id))) out.add(id);
        }
      }};
  }
  const reset = doc => { if (doc) { memo.delete(doc); tables.delete(doc); coppers.delete(doc); finders.delete(doc); } for (const k of Object.keys(stats)) stats[k] = 0; };
  return Object.freeze({of, cursor, facts, netsOf, layersOf, box: boxOf, tally, index, stats: () => ({...stats}), reset});
})();
