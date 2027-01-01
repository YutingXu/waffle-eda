"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
// Board edits: mirror definitions, rotate/flip/place plans, locks, unions, and post-edit settle().
globalThis.WaffleBoardEdit = (() => {
  const Host = globalThis.WaffleKernelHost, A = () => globalThis.Waffle, INNER = /^Inner \d+$/;
  const usesInner = fp => [...(fp?.pads || []), ...(fp?.shapes || [])].some(p => INNER.test(p.layer || "") || INNER.test(p.fromLayer || "") || INNER.test(p.toLayer || "") || Object.keys(p.padStack || {}).some(k => INNER.test(k)));
  const hasInner = def => usesInner(def?.footprint) || Array.isArray(def?.footprints) && def.footprints.some(usesInner);
  const stackup = () => Host.get("stackup") || (() => { throw Error("Layer stack support is required for board flips."); })();
  const innerCount = (doc, defs) => stackup().copperLayers(doc, defs).filter(l => INNER.test(l)).length;
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  const isBottom = part => part?.layer === "Bottom", defMap = (p, d) => d || new Map(p.library.map(x => [x.id, x]));
  const replaceProps = (item, row) => { for (const k of Object.keys(item)) if (!(k in row)) delete item[k]; Object.assign(item, row); };
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const sigInner = sig => { const m = /\/i(\d+)$/.exec(sig || ""); return m ? +m[1] : null; };
  const poses = def => [def, def.footprint, ...(def.footprints || [])].map(o => o?.model3d && [o.model3d.offset, o.model3d.rotation, o.model3d.flip, ...(o.model3d.more || []).map(m => [m.offset, m.rotation])]);
  const proven = new WeakMap(), mirrorsAt = new WeakMap(), planned = new WeakMap();

  const signature = (def, inner = 0) => {
    const {id, mirrorOf, mirrorSig, ...rest} = A().definitionGeometry(def) || {}, pads = rest.footprint?.pads || [], allFps = Array.isArray(rest.footprints) ? rest.footprints : [];
    const ver = [rest.footprint, ...allFps].some(fp => fp?.pads?.some(A().pcbMirror.namesSide)) ? "p4:" : pads.some(A().pcbMirror.rotatedSlot) ? "p3:" : pads.some(p => p.poly || p.padStack) ? "p2:" : "";
    return ver + WaffleGeometry.fnv1a(JSON.stringify(rest)).toString(16) + (hasInner(def) ? "/i" + inner : "");
  };
  const sameMirror = (a, b) => { const {mirrorSig: x, ...p} = A().definitionGeometry(a), {mirrorSig: y, ...q} = A().definitionGeometry(b); return A().sameGeometry(clone(p), clone(q)); };
  function remade(def, m, inner, sig = signature(def, inner)) {
    if (m && (m.mirrorSig === sig || proven.get(m) === sig)) return null;
    const fresh = {...A().pcbMirror.mirrored(clone(def), inner), id: m?.id || A().id(), mirrorSig: sig}; delete fresh.layerSpellings;
    if (m && m.modelTurned == null && JSON.stringify(poses(m)) === JSON.stringify(poses(def))) delete fresh.modelTurned;
    if (!m || !sameMirror(m, fresh)) return fresh;
    proven.set(m, sig); return null;
  }
  function libraryIndex(lib) {
    const byId = new Map(), origById = new Map(), mirrorOf = new Map(), indexOf = new Map();
    for (let i = 0; i < lib.length; i++) {
      const d = lib[i]; if (!d) continue;
      if (!byId.has(d.id)) byId.set(d.id, d);
      if (!d.mirrorOf && !origById.has(d.id)) origById.set(d.id, d);
      if (d.mirrorOf && !mirrorOf.has(d.mirrorOf)) mirrorOf.set(d.mirrorOf, d);
      indexOf.set(d, i);
    }
    return {byId, origById, mirrorOf, indexOf};
  }
  function counterpart(project, def, created, o = {}) {
    const lib = project.library, ix = o._index;
    if (def.mirrorOf) { const orig = ix ? ix.byId.get(def.mirrorOf) : lib.find(d => d.id === def.mirrorOf); if (orig) return orig; }
    const m = ix ? ix.mirrorOf.get(def.id) : lib.find(d => d.mirrorOf === def.id), fresh = remade(def, m, o.inner ?? sigInner(m?.mirrorSig) ?? 0);
    if (!fresh) return m;
    if (m) {
      const idx = ix ? ix.indexOf.get(m) : lib.indexOf(m);
      lib[idx] = fresh;
      if (ix) {
        ix.indexOf.delete(m); ix.indexOf.set(fresh, idx);
        if (ix.byId.get(m.id) === m) ix.byId.set(fresh.id, fresh);
        if (ix.mirrorOf.get(m.mirrorOf) === m) ix.mirrorOf.set(fresh.mirrorOf, fresh);
      }
      o.refreshed?.push(fresh); o.library?.push(m, fresh);
    } else {
      const idx = lib.length; lib.push(fresh);
      if (ix) {
        ix.indexOf.set(fresh, idx);
        if (!ix.byId.has(fresh.id)) ix.byId.set(fresh.id, fresh);
        if (fresh.mirrorOf && !ix.mirrorOf.has(fresh.mirrorOf)) ix.mirrorOf.set(fresh.mirrorOf, fresh);
      }
      created?.push(fresh); o.library?.push(fresh);
    }
    return fresh;
  }
  function leaveBody(part, before, def, edited = false) {
    const was = A().resolveFootprint(before.def, before), fp = A().resolveFootprint(def, part), text = JSON.stringify;
    const name = f => String(f?.name || "").trim().toUpperCase(), drawn = f => text([f?.pads, f?.shapes]);
    const bodies = (d, f) => text([f?.bodies3d, d?.model3d || f?.model3d]), height = (d, f) => text(f?.height ?? d?.height);
    const brings = says => ![says(null, null), says(before.def, was)].includes(says(def, fp)), body = brings(bodies), tall = brings(height);
    const all = edited && name(was) === name(fp) ? false : body || tall || drawn(was) !== drawn(fp);
    const lost = [...all || body ? ["bodies3d", "model3d"] : [], ...all || tall ? ["height"] : []].filter(key => part[key] != null);
    for (const key of lost) delete part[key];
    return lost.length > 0;
  }
  function lostBodies(refs) {
    const list = [...new Set(refs)], more = list.length - 5;
    if (!list.length) return "";
    return "Removed the 3D " + (list.length === 1 ? "body or height" : "bodies or heights") + " that " + list.slice(0, 5).join(", ") + (more > 0 ? " and " + more + " more" : "") + " had of " + (list.length === 1 ? "its" : "their") + " own.";
  }
  function chooseFootprint(part, def, name, board = true) {
    const before = {def, footprintName: part.footprintName}, same = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();
    if (!name || def?.footprint && same(def.footprint.name, name)) delete part.footprintName; else part.footprintName = name;
    if (!board) return false;
    const pads = new Set((A().resolveFootprint(def, part)?.pads || []).map(p => String(p.number)));
    if (part.pinNets) part.pinNets = Object.fromEntries(Object.entries(part.pinNets).filter(([k]) => pads.has(k)));
    return leaveBody(part, before, def);
  }
  const definitionOn = (doc, project, def, side, library = [], lies = A().pcbMirror.lying(project)) =>
    lies(def) === side ? def : counterpart(project, def, null, {inner: innerCount(doc, defMap(project)), library});
  function redefine(doc, project, part, def, library, lies) {
    const M = A().pcbMirror, on = definitionOn(doc, project, def, isBottom(part) ? "Bottom" : "Top", library, lies);
    const defs = defMap(project), was = defs.get(part.def), rows = doc.pcbDrawing?.annotations;
    if (was && M.turned(was, defs, part) !== M.turned(on, defs, part)) {
      Object.assign(part, M.halfTurnedPart(part, was.model3d || A().placedFootprint(defs, part, doc)?.model3d));
      if (Array.isArray(rows?.[part.sourceRecord])) rows[part.sourceRecord] = M.labelsTurned(rows[part.sourceRecord]);
    }
    part.def = on.id;
    return on;
  }
  function refreshMirrors(project, o = {}) {
    const lib = project?.library || [], refreshed = [], mirrors = lib.filter(d => d?.mirrorOf);
    if (!mirrors.length) return refreshed;
    const ix = libraryIndex(lib);
    for (const m of mirrors) { const orig = ix.origById.get(m.mirrorOf); if (orig) counterpart(project, orig, null, {inner: hasInner(orig) ? o.inner ?? sigInner(m.mirrorSig) ?? 0 : 0, refreshed, library: o.library, _index: ix}); }
    return refreshed;
  }
  const mirrorsStale = project => {
    const lib = project?.library || [], mirrors = lib.filter(m => m?.mirrorOf);
    if (!mirrors.length) return false;
    const byId = new Map();
    for (const d of lib) if (d && !d.mirrorOf && !byId.has(d.id)) byId.set(d.id, d);
    return mirrors.some(m => { const o = byId.get(m.mirrorOf); return o && remade(o, m, sigInner(m.mirrorSig) ?? 0); });
  };

  const anchorsOf = i => Number.isFinite(i.x) && Number.isFinite(i.y) ? [[i.x, i.y]] : ((pts, arc) => !arc ? pts : A().same(pts[0], pts.at(-1)) ? [arc.c] : [pts[0], pts.at(-1)])(i.points || [], A().pathArc(i));
  /** @param {Point[][]} groups  @param {number} grid */
  function turnCentre(groups, grid) {
    const on = v => Math.abs(v / grid - Math.round(v / grid)) < 1e-6;
    const step = (grid > 0 && groups.some(g => g.every(q => q.every(on))) ? grid : 1e-6) / 2;
    const all = groups.flat().map(q => [q[0] / step, q[1] / step]), b = A().bounds(all), middle = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    const farther = (at, p, q) => (q[0] - p[0]) * (2 * at[0] - p[0] - q[0]) + (q[1] - p[1]) * (2 * at[1] - p[1] - q[1]);
    const [x, y] = middle.map(Math.floor), near = [], order = [middle, ...all];
    for (let i = x - 1; i <= x + 2; i++) for (let j = y - 1; j <= y + 2; j++) if ((i + j) % 2 === 0) near.push([i, j]);
    return near.reduce((best, q) => { const at = order.find(a => Math.abs(farther(a, best, q)) > 1e-4); return at && farther(at, best, q) > 0 ? q : best; }).map(v => v * step);
  }
  const standsOn = d => [...(d.refs || []), d.circle].filter(Boolean).map(r => r.id);
  const keptFor = (doc, defs, item, set, mirror, turn, docIds = null) => item.dimension?.type === "linear" && turn % 90 && !A().alongAxis(item.dimension, item.points) ? "axis" :
    item.dimension && standsOn(item.dimension).some(id => !set.has(id) && (docIds ? docIds.has(id) : doc.items.some(i => i.id === id))) ? "attached" :
    mirror && item.kind === "part" && !A().placedFootprint(defs, item, doc) ? "footprint" : null;
  function transformPlan(doc, defs, ids, {turn = 0, mirror = false, about, riders = []} = /** @type {{turn?: number, mirror?: boolean, about?: Point | "each", riders?: string[]}} */ ({})) {
    const set = ids instanceof Set ? ids : new Set(ids || []), items = [], kept = [];
    let docIds = null;
    for (const i of doc.items) if (set.has(i.id)) { const why = keptFor(doc, defs, i, set, mirror, turn, i.dimension ? (docIds ??= new Set(doc.items.map(x => x.id))) : null); if (why) kept.push({id: i.id, kind: i.dimension ? "dimension" : i.kind, why}); else items.push(i); }
    const inner = mirror && items.length ? innerCount(doc, defs) : 0, groups = items.map(anchorsOf);
    const singlePt = g => { let n = 0; for (const a of g) if ((n += a.length) > 1) return false; return n === 1; };
    const midX = g => { let lo = Infinity, hi = -Infinity; for (const a of g) for (const q of a) { if (q[0] < lo) lo = q[0]; if (q[0] > hi) hi = q[0]; } return [(lo + hi) / 2, g[0][0][1]]; };
    const centre = g => turn || singlePt(g) ? (g.length === 1 && g[0].length === 1 ? g[0][0] : turnCentre(g, A().snapStep(doc))) : midX(g);
    const place = at => A().boardTransform(at, at, turn, mirror, inner), shared = about === "each" || !items.length ? null : place(Array.isArray(about) ? about : centre(groups));
    const riderSet = riders.length ? new Set(riders) : null, along = !shared || !riderSet ? [] : doc.items.filter(i => riderSet.has(i.id)), rides = !mirror || !mirrorProblem(doc, defs, along);
    return {steps: items.map((i, k) => ({id: i.id, T: shared || place(centre([groups[k]]))})), riders: rides ? along.map(i => ({id: i.id, T: shared})) : [],
      parts: items.filter(i => i.kind === "part").map(i => i.id), kept, problem: mirror ? mirrorProblem(doc, defs, items) : null, turn, mirror, dropped: 0};
  }
  const itemsOf = (doc, rows) => { const ids = new Set(rows.map(r => r.id)); return new Map(doc.items.filter(i => ids.has(i.id)).map(i => [i.id, i])); };
  function placePlan(doc, defs, moves) {
    const byId = itemsOf(doc, moves); let inner;
    return {steps: moves.map(({id, to}) => {
      const item = byId.get(id), mirror = to.side != null && isBottom(item) !== (to.side === "Bottom"), angle = item.angle || 0;
      const other = to.over != null && A().pcbMirror.turned(defs.get(item.def), defs, item) !== (to.over !== mirror);
      const turn = to.angle == null ? 0 : to.angle + (other ? 180 : 0) + (mirror ? angle : -angle);
      return {id, T: A().boardTransform([item.x, item.y], [to.x ?? item.x, to.y ?? item.y], turn, mirror, mirror ? inner ??= innerCount(doc, defs) : 0)};
    })};
  }
  const mirrorProblem = (doc, defs, items) => {
    const copper = items.filter(i => i.kind !== "part" && /^(Top|Bottom|Inner \d+)$/.test(i.layer || "") || i.fromLayer || i.backdrill), vias = copper.filter(i => i.kind === "via");
    return copper.length ? stackup().mirrorProblem(doc, defs, {layers: [...new Set(copper.map(i => i.layer))], spans: vias.filter(i => i.fromLayer || i.toLayer).map(i => [i.fromLayer || "Top", i.toLayer || "Bottom"]), backdrills: vias.filter(i => i.backdrill)}) : null;
  };
  function flipModel(part, def, other, defs) {
    const M = A().pcbMirror, model = d => d.model3d || A().resolveFootprint(d, part)?.model3d, own = part.model3d, to = model(other);
    const placed = M.modelPlaced(part, model(def)), old = !placed && !!to && M.keepsOldPose(other, to, defs);
    if (!own && !old || (own?.flip || to?.flip) === "y") return;
    const {offset = [0, 0, 0], rotation, placed: mark} = placed ? {...M.halfTurn(M.modelOn(part, def, model(def), defs)), placed} : old ? M.halfTurn(to) : M.modelOn(null, other, to, defs);
    part.model3d = {...own, offset: [offset[0], offset[1], own?.offset?.[2] ?? offset[2]], rotation, placed: mark};
    if (mark == null) delete part.model3d.placed;
  }
  function turnOver(out, def, defs, mirrors, inner = 0) {
    const from = def.mirrorOf && defs.get(def.mirrorOf), id = def.id + ":over" + (usesInner(def.footprint) ? inner : "");
    const other = from?.footprint ? from : mirrors.get(id) || {...A().pcbMirror.mirrored(def, inner), id};
    mirrors.set(other.id, other); out.def = other.id;
    flipModel(out, def, other, defs);
    return other;
  }
  function applyTransform(doc, project, plan, defs) {
    const rows = [...plan.steps, ...plan.riders || []], lookup = defMap(project, defs), byId = itemsOf(doc, rows);
    const refreshed = [], library = [], fields = new Set(), placed = new Map();
    let libIx = null;
    for (const {id, T} of rows) {
      const item = byId.get(id), out = item && A().transformItem(item, T, WaffleLayers.boardLayer);
      if (!item) continue;
      if (T.mirror && item.kind === "part") {
        libIx ??= libraryIndex(project.library);
        const def = libIx.byId.get(item.def) || lookup.get(item.def);
        if (!def || !A().placedFootprint(libIx.byId.has(item.def) ? libIx.byId : lookup, item, doc)) continue;
        const other = counterpart(project, def, null, {inner: T.inner, refreshed, library, _index: libIx}), labels = doc.pcbDrawing?.annotations, key = item.sourceRecord;
        lookup.set?.(other.id, other); out.def = other.id; flipModel(out, def, other, lookup);
        if (key && Array.isArray(labels?.[key])) { labels[key] = A().pcbMirror.labelRows(labels[key], T.inner); fields.add("pcbDrawing"); }
      }
      replaceProps(item, out); placed.set(id, T);
    }
    const done = [...placed.keys()].map(id => byId.get(id));
    for (const i of doc.items) if (i.dimension?.refs && !placed.has(i.id) && i.dimension.refs.some(r => r && placed.has(r.id))) {
      A().locks.automatic("attached", [i]);
      i.dimension = {...i.dimension, refs: i.dimension.refs.map(r => r && placed.has(r.id) ? A().transformRef(r, placed.get(r.id)) : r)};
      done.push(i);
    }
    for (const d of refreshed) lookup.set?.(d.id, d);
    const tuned = A().transformMeanders(doc, placed);
    if (tuned) fields.add("lengthTuning");
    Object.assign(plan, {refreshed, library, fields: [...fields], dropped: tuned?.dropped || 0});
    globalThis.WaffleJournal?.wrote?.(hintOf(doc, done, plan), project);
    return done;
  }
  const place = (doc, project, moves, defs = defMap(project)) => { const plan = placePlan(doc, defs, moves); return {doc, items: applyTransform(doc, project, plan, defs), library: plan.library, fields: plan.fields}; };
  const refusal = plan => plan.problem ? "This board cannot take the flip: " + plan.problem : "";
  function transform(doc, project, ids, op) { const defs = defMap(project), plan = transformPlan(doc, defs, ids, op); if (plan.problem) throw Error(refusal(plan)); return {items: applyTransform(doc, project, plan, defs), plan}; }
  const flip = (doc, project, ids, op) => transform(doc, project, ids, {...op, mirror: true}).items;
  const hintOf = (doc, items, plan) => ({doc, items, library: plan.library.length ? plan.library : false, ...(plan.fields.length && {fields: plan.fields})});
  const KEPT = {attached: ["it is attached to objects outside the selection", "they are attached to objects outside the selection"], footprint: ["it has no footprint", "they have no footprint"], axis: ["it measures along one axis only", "they measure along one axis only"]};
  const keptReason = why => KEPT[why][0];

  const lockPlan = (doc, ids, value) => { const s = ids instanceof Set ? ids : new Set(ids); return {value: !!value, ids: doc.items.filter(i => s.has(i.id) && A().locks.is(i) !== !!value).map(i => i.id)}; };
  const applyLock = (doc, plan) => { const s = new Set(plan.ids); for (const i of doc.items) if (s.has(i.id)) { if (plan.value) i.locked = true; else delete i.locked; } return plan.ids.length; };
  const unionOf = i => i?.unionId || (typeof i?.groupId === "string" && i.groupId.startsWith("union:") ? i.groupId : null);
  function closure(doc, seeds) {
    const groups = new Set(), unions = new Set(), ids = new Set(seeds.map(i => i.id)), qGroups = [], qUnions = [];
    const note = i => {
      if (i.groupId != null && !groups.has(i.groupId)) { groups.add(i.groupId); qGroups.push(i.groupId); }
      const u = unionOf(i); if (u && !unions.has(u)) { unions.add(u); qUnions.push(u); }
    };
    for (const i of seeds) note(i);
    const byGroup = new Map(), byUnion = new Map();
    for (const i of doc.items) {
      if (ids.has(i.id)) note(i);
      if (i.groupId != null) { let l = byGroup.get(i.groupId); if (!l) byGroup.set(i.groupId, l = []); l.push(i); }
      const u = unionOf(i); if (u) { let l = byUnion.get(u); if (!l) byUnion.set(u, l = []); l.push(i); }
    }
    for (let gi = 0, ui = 0; gi < qGroups.length || ui < qUnions.length;) {
      while (gi < qGroups.length) for (const i of byGroup.get(qGroups[gi++]) || []) note(i);
      while (ui < qUnions.length) for (const i of byUnion.get(qUnions[ui++]) || []) note(i);
    }
    return doc.items.filter(i => ids.has(i.id) || i.groupId != null && groups.has(i.groupId) || unions.has(unionOf(i)));
  }
  const mates = (doc, items) => closure(doc, [].concat(items));
  function unionPlan(doc, ids, op, primary) {
    const s = ids instanceof Set ? ids : new Set(ids), chosen = doc.items.filter(i => s.has(i.id));
    if (op === "create") {
      if (chosen.length < 2) return {set: [], message: "Select two or more objects to make a union."};
      const unionId = "union:" + A().id(), members = closure(doc, chosen);
      return {unionId, groupId: unionId, set: members.map(i => [i.id, unionId]), message: plural(members.length, "object") + " joined in a union."};
    }
    if (op === "break") {
      const unions = new Set(chosen.map(unionOf).filter(Boolean)), members = doc.items.filter(i => unions.has(unionOf(i)));
      return {set: members.map(i => [i.id, null]), message: members.length ? plural(unions.size, "union") + " broken." : "The selection has no union."};
    }
    if (op === "add") {
      const first = chosen.find(i => i.id === primary && unionOf(i)) || chosen.find(i => unionOf(i));
      if (!first) return {set: [], message: "Select a union member and the objects to add."};
      const u = unionOf(first), add = closure(doc, chosen.filter(i => unionOf(i) !== u)).filter(i => unionOf(i) !== u);
      return {unionId: u, groupId: u, set: add.map(i => [i.id, u]), message: plural(add.length, "object") + " added to the union."};
    }
    throw Error("Unknown union operation " + op);
  }
  const applyUnion = (doc, plan) => {
    const m = new Map(plan.set);
    for (const i of doc.items) if (m.has(i.id)) { const u = m.get(i.id); if (typeof i.groupId === "string" && i.groupId.startsWith("union:")) delete i.groupId; if (u) i.unionId = u; else delete i.unionId; }
    return m.size;
  };
  function followPlan(doc, project, defs, o) {
    const out = {changed: [], removed: [], stale: [], rebuilt: []}; if (doc?.kind !== "pcb") return out;
    const lookup = defMap(project, defs), edited = editedNow(doc, project, o), td = Host.get("teardrops");
    const gone = new Set(staleDrops(doc, lookup, edited, o?.wide).filter(t => !A().locks.is(t)).map(t => t.id));
    if (gone.size) {
      const rest = [], drops = [];
      for (const i of doc.items) if (!gone.has(i.id) || i.teardropStyle && !td) rest.push(i); else { out.stale.push(i.id); if (i.teardropStyle) drops.push(i); }
      if (drops.length) try { out.changed = td.rebuild({...doc, items: rest}, lookup, drops, {project}).add; } catch (e) { o?.report?.(e); }
      out.rebuilt = out.changed.map(i => i.id); const made = new Set(out.rebuilt); out.removed = out.stale.filter(id => !made.has(id));
    }
    out.changed.push(...dimensionsBehind(doc, edited, out.changed));
    const des = o?.designators?.length ? Host.get("designators") : null;
    if (des) { const to = new Map(des.relayout(doc, lookup, o.designators, {project}).moves.map(m => [m.id, m.designator])); if (to.size) for (const i of doc.items) if (to.has(i.id)) out.changed.push({...i, designator: {...to.get(i.id)}}); }
    return out;
  }
  function applyFollow(doc, plan) {
    const rows = new Map(plan.changed.map(r => [r.id, r])), gone = new Set(plan.removed), L = A().locks, done = [];
    if (gone.size) doc.items = doc.items.filter(i => !gone.has(i.id));
    if (rows.size) for (const i of doc.items) { const row = rows.get(i.id); if (!row) continue; const before = {...i}; replaceProps(i, row); done.push(i); if (L.is(i)) { L.automatic("attached", [i]); L.settled([{before, after: i}]); } }
    return done;
  }
  function settle(doc, project, defs, o) {
    const out = {mirrors: [], teardrops: [], rebuilt: [], followed: [], library: []}, pcb = doc?.kind === "pcb";
    if (pcb) WaffleCopper.drop(doc);
    if (!project?.library) return out;
    const named = pcb && o && namedBy(o.touched, doc), M = pcb && mirrorsAt.get(doc);
    if (!(named && !named.wide && M && M.project === project && M.library === project.library && M.stackup === doc.stackup)) {
      const fixed = pcb && !!Host.get("stackup")?.stored(doc);
      if (project.library.some(d => d?.mirrorOf)) out.mirrors = refreshMirrors(project, pcb ? {inner: innerCount(doc, defs), library: out.library} : {library: out.library});
      if (fixed) mirrorsAt.set(doc, {project, library: project.library, stackup: doc.stackup}); else if (pcb) mirrorsAt.delete(doc);
    }
    if (!pcb) return out;
    const plan = followPlan(doc, project, out.mirrors.length ? null : defs, {...o, wide: out.mirrors.length > 0});
    out.teardrops = plan.stale; out.rebuilt = plan.rebuilt; out.followed = applyFollow(doc, plan); out.meanders = A().settleMeanders(doc);
    globalThis.WaffleJournal?.wrote?.(hintOf(doc, [...out.followed, ...plan.removed], {library: out.library, fields: []}), project);
    return out;
  }
  function followDimensions(project, touched) {
    if (WaffleRevisionRecord.locked(project)) return [];
    const hints = touched ? [touched].flat() : project.documents.map(doc => ({doc})), moved = [];
    for (const doc of new Set(hints.map(h => h?.doc))) if (doc?.kind === "pcb") {
      const whole = hints.some(h => h?.doc === doc && !h.items && !h.fields);
      const items = applyFollow(doc, {changed: dimensionsBehind(doc, whole ? null : editedNow(doc, project, {touched: hints}), []), removed: []});
      if (items.length) moved.push({doc, items});
    }
    return moved;
  }
  const inHand = drag => !drag?.before || drag.kind && drag.kind !== "move" || drag.slide || drag.reroute && (!drag.reroute.state || drag.reroute.state.connections || drag.reroute.state.rigid || drag.reroute.state.buses) ? null :
    [...new Set([...(drag.segment ? [drag.item, ...(drag.segment.followers || []).map(f => f.wire)] : drag.translation?.affected || drag.items || [drag.item]), ...drag.mirrorItems || []])];
  const designatorsOf = drag => drag.designators && drag.translation ? drag.translation.affected.filter(i => i.kind === "part").map(i => i.id) : [];
  function afterDrop(drag, doc, project, defs, cap) {
    const held = inHand(drag); if (!held || held.length > cap) return null;
    const U = globalThis.WaffleJournal, seq = U?.unrecorded?.() ? null : U?.recordedChanges?.(doc, null)?.seq, key = seq == null ? null : JSON.stringify([doc.id, seq, held]);
    let next = planned.get(drag);
    if (!key || next?.key !== key) {
      const {changed, removed} = followPlan(doc, project, defs, {touched: [{doc, items: held, library: drag.flipLibrary}], designators: designatorsOf(drag)});
      const rows = new Map([...held, ...changed].map(i => [i.id, i])); for (const id of removed) rows.delete(id);
      planned.set(drag, next = {key, rows: [...rows.values()], removed});
    }
    return next.rows.length + next.removed.length > cap ? null : next;
  }
  let hangTally = null, hangsAt = null;
  const isDrop = i => i?.kind === "graphic" && i.teardrop === true, isAttached = i => !!i?.dimension && standsOn(i.dimension).length > 0;
  function hangKeys(item, doc, defs, add) {
    if (isAttached(item)) for (const id of standsOn(item.dimension)) add("@" + id);
    if (!isDrop(item)) return;
    add("*"); if (item.teardropTrack != null) add("=" + item.teardropTrack);
    const a = String(item.teardropAnchor ?? ""), k = a.search(/[@:]/), id = k < 0 ? a : a.slice(0, k); if (id) add("=" + id);
  }
  function recorded(doc, project, defs) {
    hangsAt = null; const E = globalThis.WaffleEditSummary, U = globalThis.WaffleJournal;
    if (doc?.kind !== "pcb" || !E?.tally || !U?.declaredItems) return;
    hangTally ??= E.tally({keys: hangKeys, outside: () => false, members: true});
    const state = hangTally.read(doc, {project, defs}), byId = state.kept && U.documentItems?.(doc, project)?.byId;
    if (byId) hangsAt = {doc, project, seq: state.cursor.seq, members: state.members, byId};
  }
  function namedBy(touched, doc) {
    if (!Array.isArray(touched)) return null;
    if (!touched.some(h => h && !h.kind && (h.doc?.items || h.library === true || h.fields))) return {items: touched, wide: !touched.length};
    const items = []; let wide = false;
    for (const h of touched) if (h) { if (h.library === true || h.library?.length || h.fields) wide = true; if (h.doc === doc) for (const i of h.items || []) items.push(i); }
    return {items, wide: wide || !items.length};
  }
  function editedNow(doc, project, o) {
    const U = globalThis.WaffleJournal, H = hangsAt, named = o && namedBy(o.touched, doc);
    if (!named || !H || !U || H.doc !== doc || H.project !== project || U.unrecorded?.() || U.recordedChanges?.(doc, null)?.seq !== H.seq) return null;
    const {members} = H, now = new Map();
    if (!members.size && named.items.every(i => i !== null && typeof i === "object" && !isDrop(i) && !isAttached(i))) return {now, members, wide: false, byId: H.byId};
    const told = U.declaredItems(doc, named.items); if (!told) return null;
    for (const [item, here, fresh] of told.items) { if (typeof item.id !== "string" || !fresh && H.byId.get(item.id) !== item) return null; if (here) now.set(item.id, item); else if (!now.has(item.id)) now.set(item.id, null); }
    return {now, members, wide: named.wide, byId: {get: id => now.has(id) ? now.get(id) ?? undefined : H.byId.get(id)}};
  }
  function staleDrops(doc, lookup, edited, wide) {
    const stale = Host.get("rulesEngine")?.staleTeardrops; if (!stale) return []; if (!edited) return stale(doc, lookup);
    const {now, members, byId} = edited, check = new Set(), drops = [];
    if (wide || edited.wide) for (const id of members.get("*") || []) check.add(id);
    for (const [id, item] of now) { for (const t of members.get("=" + id) || []) check.add(t); if (isDrop(item)) check.add(id); }
    for (const id of check) { const t = byId.get(id); if (isDrop(t)) drops.push(t); }
    return drops.length ? stale(doc, lookup, {drops, byId}) : [];
  }
  function dimensionsBehind(doc, edited, rows) {
    const follow = Host.get("pcbDraw")?.followDimension, planned = new Map(rows.map(r => [r.id, r])); if (!follow) return [];
    let dims, byId;
    if (edited) { const check = new Set([...edited.now.keys(), ...planned.keys()]); byId = edited.byId; for (const id of check) for (const d of edited.members.get("@" + id) || []) check.add(d); dims = [...check].map(byId.get).filter(isAttached); }
    else if ((dims = doc.items.filter(isAttached)).length) byId = new Map(doc.items.map(i => [i.id, i]));
    const at = {get: id => planned.get(id) ?? byId.get(id)}, placed = new Set(), out = [];
    const place = d => { if (!isAttached(d) || placed.has(d.id)) return; placed.add(d.id); for (const id of standsOn(d.dimension)) place(byId.get(id)); const row = follow(d, at); if (row) { planned.set(d.id, row); out.push(row); } };
    dims.forEach(place); return out;
  }
  return Object.freeze({innerCount, counterpart, definitionOn, redefine, turnOver, leaveBody, lostBodies, chooseFootprint, refreshMirrors, mirrorsStale, keptFor, transformPlan, applyTransform, place, refusal, KEPT, keptReason, hintOf, transform, flip,
    lockPlan, applyLock, unionOf, mates, unionPlan, applyUnion, followPlan, settle, followDimensions, recorded, inHand, designatorsOf, afterDrop});
})();
