"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
// Board edits: turn, flip and place objects, lock them, join them in unions, and what must be put right after any
// edit of a board. The editor, the 3D view, the importers and the headless commands all run them from here.
// DOM-free: a plan reads the document, an apply changes it in place (call it inside the editor's edit()), and
// settle() runs after it in the same undo step. Units are mm, Y down.
//
// Bottom-side parts use the representation the Altium importer already produces: the
// part's `layer` is "Bottom" and its definition is a mirrored copy of the footprint
// (pads on Bottom copper, Bottom paste and mask, overlay on Bottom silk, X mirrored about
// the part origin) tagged {mirrorOf: <original def id>}. Every consumer that reads the
// footprint (canvas, Gerber, drill, DRC, connectivity, router, PnP) therefore needs no
// special case. Flipping back returns the part to the original definition.
//
// A mirrored definition carries mirrorSig, the signature of the original it was made from.
// Whenever the original changes (library edit, update from library, swap), the mirror is
// regenerated in place under the same id (refreshMirrors, run after every editor edit by
// settle and before fab output by the editor), so bottom-side parts never plot stale pads.
globalThis.WaffleBoardEdit = (() => {
  const Host = globalThis.WaffleKernelHost;
  const A = () => globalThis.Waffle;
  const INNER = /^Inner \d+$/;
  const usesInner = fp => [...(fp?.pads || []), ...(fp?.shapes || [])].some(p => INNER.test(p.layer || "") ||
    INNER.test(p.fromLayer || "") || INNER.test(p.toLayer || "") || Object.keys(p.padStack||{}).some(k=>INNER.test(k)));
  const stackup = () => {
    const S = Host.get("stackup");
    if (!S) throw Error("Layer stack support is required for board flips.");
    return S;
  };
  const innerCount = (doc, defs) => stackup().copperLayers(doc, defs).filter(l => INNER.test(l)).length;
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  const isBottom = part => part?.layer === "Bottom";

  // Signature of everything a mirror copies from its original (and the inner layer count
  // when the footprint has inner-layer copper, which the mirror depends on).
  function signature(def, inner = 0) {
    const {id, mirrorOf, mirrorSig, ...rest} = A().definitionGeometry(def) || {};
    const pads=rest.footprint?.pads||[];
    const allFps=Array.isArray(rest.footprints)?rest.footprints:[];
    const hasInner=usesInner(def?.footprint)||allFps.some(usesInner);
    const version=[rest.footprint,...allFps].some(fp=>fp?.pads?.some(A().pcbMirror.namesSide))?"p4:":pads.some(A().pcbMirror.rotatedSlot)?"p3:":pads.some(p=>p.poly || p.padStack)?"p2:":"";
    return version+WaffleGeometry.fnv1a(JSON.stringify(rest)).toString(16) + (hasInner ? "/i" + inner : "");
  }
  const sigInner = sig => { const m = /\/i(\d+)$/.exec(sig || ""); return m ? +m[1] : null; };
  const sameMirror = (a, b) => {
    const {mirrorSig: x, ...p} = A().definitionGeometry(a), {mirrorSig: y, ...q} = A().definitionGeometry(b);
    return A().sameGeometry(clone(p), clone(q));
  };
  const poses = def => [def, def.footprint, ...(def.footprints || [])].map(o => o?.model3d && [o.model3d.offset, o.model3d.rotation, o.model3d.flip, ...(o.model3d.more || []).map(m => [m.offset, m.rotation])]);
  // The mirror of `def` made again, or null while m is that mirror. The signature answers at once, but it depends on the
  // order of the fields, which a saved file changes: then the content does, and m stays as it is.
  const proven = new WeakMap();
  function remade(def, m, inner, sig = signature(def, inner)) {
    if (m && (m.mirrorSig === sig || proven.get(m) === sig)) return null;
    const fresh = {...A().pcbMirror.mirrored(clone(def), inner), id: m?.id || A().id(), mirrorSig: sig};
    delete fresh.layerSpellings;
    // One from 0.8.7 or before does not say how its model lies, and goes on that way while the model keeps its pose.
    if (m && m.modelTurned == null && JSON.stringify(poses(m)) === JSON.stringify(poses(def))) delete fresh.modelTurned;
    if (!m || !sameMirror(m, fresh)) return fresh;
    proven.set(m, sig);
    return null;
  }
  /**
   * The definition a part uses on the other side; created in `project.library` when new.
   * A stale mirror (its original changed) is regenerated in place under the same id, so
   * every part using it follows; o.refreshed collects those. o.inner: the board's inner
   * copper layer count (used only by footprints with inner-layer copper). o.library collects
   * every definition the call changed, for the undo journal: one added, and both the
   * old and the new object of one regenerated.
   */
  function counterpart(project, def, created, o = {}) {
    const lib = project.library;
    if (def.mirrorOf) {
      const orig = lib.find(d => d.id === def.mirrorOf);
      if (orig) return orig;
    }
    const m = lib.find(d => d.mirrorOf === def.id);
    const fresh = remade(def, m, o.inner ?? sigInner(m?.mirrorSig) ?? 0);
    if (!fresh) return m;
    if (m) { lib[lib.indexOf(m)] = fresh; o.refreshed?.push(fresh); o.library?.push(m, fresh); }
    else { lib.push(fresh); created?.push(fresh); o.library?.push(fresh); }
    return fresh;
  }
  /**
   * A part that has got another definition or footprint (before: {def, footprintName} as it was) leaves the 3D bodies,
   * the model's pose and the height it had of its own: an import keeps those of the old package on the part, before
   * anything its definition says. The same footprint again without any body or height leaves the part the ones it has.
   * In Altium too a footprint brings its bodies and its height, and another one replaces them.
   * edited: `def` is the part's own definition after an edit or an update. While its footprint keeps its name, the part
   * loses only what the edit gives it anew. Returns whether the part lost any.
   */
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
  // What to tell of the parts (designators) that lost their own bodies or heights, or "".
  function lostBodies(refs) {
    const list = [...new Set(refs)], more = list.length - 5;
    if (!list.length) return "";
    return "Removed the 3D " + (list.length === 1 ? "body or height" : "bodies or heights") + " that " + list.slice(0, 5).join(", ") + (more > 0 ? " and " + more + " more" : "") + " had of " + (list.length === 1 ? "its" : "their") + " own.";
  }
  /**
   * Gives a placed part another footprint of its definition, by name. On a board it leaves the old body (leaveBody) and
   * the nets of the pads the new one lacks. Returns whether it lost a body or height of its own.
   */
  function chooseFootprint(part, def, name, board = true) {
    const before = {def, footprintName: part.footprintName}, same = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();
    if (!name || def?.footprint && same(def.footprint.name, name)) delete part.footprintName; else part.footprintName = name;
    if (!board) return false;
    const pads = new Set((A().resolveFootprint(def, part)?.pads || []).map(p => String(p.number)));
    if (part.pinNets) part.pinNets = Object.fromEntries(Object.entries(part.pinNets).filter(([k]) => pads.has(k)));
    return leaveBody(part, before, def);
  }
  // The definition that puts `def`'s copper on `side` of a board: itself, or its counterpart. library collects
  // what the library gained or changed. lies: pcbMirror.lying(project), for a caller that asks for many.
  function definitionOn(doc, project, def, side, library = [], lies = A().pcbMirror.lying(project)) {
    return lies(def) === side ? def : counterpart(project, def, null, {inner: innerCount(doc, new Map(project.library.map(d => [d.id, d]))), library});
  }
  /**
   * Gives a board part another definition, on the side the part is on, and leaves it standing as it stood: its angle and
   * texts go with the drawing of the definition (pcbMirror.turned), and an imported bottom footprint is drawn the other
   * way round. library collects as in definitionOn. Returns the definition the part got.
   */
  function redefine(doc, project, part, def, library, lies) {
    const M = A().pcbMirror, on = definitionOn(doc, project, def, isBottom(part) ? "Bottom" : "Top", library, lies);
    const defs = new Map(project.library.map(d => [d.id, d])), was = defs.get(part.def), rows = doc.pcbDrawing?.annotations;
    if (was && M.turned(was, defs, part) !== M.turned(on, defs, part)) {
      Object.assign(part, M.halfTurnedPart(part, was.model3d || A().placedFootprint(defs, part, doc)?.model3d));
      if (Array.isArray(rows?.[part.sourceRecord])) rows[part.sourceRecord] = M.labelsTurned(rows[part.sourceRecord]);
    }
    part.def = on.id;
    return on;
  }
  /**
   * Regenerate every mirrored definition whose original changed since it was made.
   * Returns the regenerated definitions; parts using them keep the same def id. o.library
   * collects every definition changed (see counterpart).
   */
  function refreshMirrors(project, o = {}) {
    const lib = project?.library || [], refreshed = [];
    for (const m of lib.filter(d => d.mirrorOf)) {
      const orig = lib.find(d => d.id === m.mirrorOf && !d.mirrorOf);
      if (orig) counterpart(project, orig, null, {inner: (usesInner(orig.footprint) || (Array.isArray(orig.footprints) && orig.footprints.some(usesInner))) ? o.inner ?? sigInner(m.mirrorSig) ?? 0 : 0, refreshed, library: o.library});
    }
    return refreshed;
  }
  // Whether a mirrored definition is out of date: refreshMirrors would make it again.
  const mirrorsStale = project => {
    const lib = project?.library || [];
    return lib.filter(m => m.mirrorOf).some(m => { const o = lib.find(d => d.id === m.mirrorOf && !d.mirrorOf); return o && remade(o, m, sigInner(m.mirrorSig) ?? 0); });
  };
  // ------------------------------------------------------------------ rotate and flip
  // Every gesture that turns a board object (menu, keys, a drag, the object on the cursor, the 3D view, the
  // headless commands, Copy Room Formats) is a plan of one rigid placement (Waffle.boardTransform) per object
  // and one call of applyTransform, whatever the object is.
  const anchorsOf = i => {
    if (Number.isFinite(i.x) && Number.isFinite(i.y)) return [[i.x, i.y]];
    const points = i.points || [], arc = A().pathArc(i);
    return !arc ? points : A().same(points[0], points.at(-1)) ? [arc.c] : [points[0], points.at(-1)];
  };
  /**
   * The point objects turn about: the middle of their anchors' box. A 90° turn keeps the grid only about a grid
   * point or the middle of a grid cell, so it is the nearest of those. A tie goes to the one nearest the first
   * anchor, then the next: that choice turns with the objects, so four turns put everything back.
   * @param {Point[][]} groups each object's anchors  @param {number} grid the lattice on-grid objects stand on
   */
  function turnCentre(groups, grid) {
    const on = v => Math.abs(v / grid - Math.round(v / grid)) < 1e-6;
    const step = (grid > 0 && groups.some(g => g.every(q => q.every(on))) ? grid : 1e-6) / 2;
    const all = groups.flat().map(q => [q[0] / step, q[1] / step]), b = A().bounds(all), middle = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    // How much farther p is from `at` than q, as a difference of squares that keeps its digits far from the origin.
    const farther = (at, p, q) => (q[0] - p[0]) * (2 * at[0] - p[0] - q[0]) + (q[1] - p[1]) * (2 * at[1] - p[1] - q[1]);
    const [x, y] = middle.map(Math.floor), near = [];
    for (let i = x - 1; i <= x + 2; i++) for (let j = y - 1; j <= y + 2; j++) if ((i + j) % 2 === 0) near.push([i, j]);
    const order = [middle, ...all];
    return near.reduce((best, q) => { const at = order.find(a => Math.abs(farther(a, best, q)) > 1e-4); return at && farther(at, best, q) > 0 ? q : best; }).map(v => v * step);
  }
  const standsOn = d => [...(d.refs || []), d.circle].filter(Boolean).map(r => r.id);
  // Why an object of the selection cannot be transformed with it, or null.
  function keptFor(doc, defs, item, set, mirror, turn) {
    if (item.dimension?.type === "linear" && turn % 90 && !A().alongAxis(item.dimension, item.points)) return "axis";
    if (item.dimension && standsOn(item.dimension).some(id => !set.has(id) && doc.items.some(i => i.id === id))) return "attached";
    return mirror && item.kind === "part" && !A().placedFootprint(defs, item, doc) ? "footprint" : null;
  }
  /**
   * Plan a turn (degrees, +90 clockwise on screen) or a flip to the other side (mirror, about a vertical line)
   * of the objects among `ids`, or both, the flip first. opts.about: a point, "each" (every object about its
   * own origin), or by default one shared centre (turnCentre; a flip's line runs through the middle of the
   * anchors). Returns {steps: [{id, T}], parts: [ids of the components], kept: [{id, kind, why}],
   * problem: why this board cannot take the flip, or null, turn, mirror}. riders: tracks between the objects, which
   * go along without a say in the centre or in problem; plan.riders has those that can.
   */
  function transformPlan(doc, defs, ids, {turn = 0, mirror = false, about, riders = []} = /** @type {{turn?: number, mirror?: boolean, about?: Point | "each", riders?: string[]}} */ ({})) {
    const set = ids instanceof Set ? ids : new Set(ids || []), items = [], kept = [];
    for (const i of doc.items) {
      if (!set.has(i.id)) continue;
      const why = keptFor(doc, defs, i, set, mirror, turn);
      if (why) kept.push({id: i.id, kind: i.dimension ? "dimension" : i.kind, why}); else items.push(i);
    }
    const inner = mirror && items.length ? innerCount(doc, defs) : 0, groups = items.map(anchorsOf);
    const centre = groups => {
      if (turn || groups.flat().length === 1) return groups.length === 1 && groups[0].length === 1 ? groups[0][0] : turnCentre(groups, A().snapStep(doc));
      const xs = groups.flat().map(q => q[0]);
      return [(Math.min(...xs) + Math.max(...xs)) / 2, groups[0][0][1]];
    };
    const place = at => A().boardTransform(at, at, turn, mirror, inner);
    const shared = about === "each" || !items.length ? null : place(Array.isArray(about) ? about : centre(groups));
    const along = !shared ? [] : doc.items.filter(i => riders.includes(i.id)), rides = !mirror || !mirrorProblem(doc, defs, along);
    return {steps: items.map((i, k) => ({id: i.id, T: shared || place(centre([groups[k]]))})), riders: rides ? along.map(i => ({id: i.id, T: shared})) : [], parts: items.filter(i => i.kind === "part").map(i => i.id),
      kept, problem: mirror ? mirrorProblem(doc, defs, items) : null, turn, mirror, dropped: 0};
  }
  // The objects `rows` name, by id; a call for one part of a large board indexes no other.
  function itemsOf(doc, rows) {
    const ids = new Set(rows.map(r => r.id));
    return new Map(doc.items.filter(i => ids.has(i.id)).map(i => [i.id, i]));
  }
  // A plan that puts objects on a given side, angle and place. moves: [{id, to: {side, angle, x, y}}]. What `to`
  // leaves out stays as it is; without an angle, a change of side is the flip's own.
  function placePlan(doc, defs, moves) {
    const byId = itemsOf(doc, moves);
    let inner;
    return {steps: moves.map(({id, to}) => {
      const item = byId.get(id), mirror = to.side != null && isBottom(item) !== (to.side === "Bottom"), angle = item.angle || 0;
      const other = to.over != null && A().pcbMirror.turned(defs.get(item.def), defs, item) !== (to.over !== mirror);
      const turn = to.angle == null ? 0 : to.angle + (other ? 180 : 0) + (mirror ? angle : -angle);
      return {id, T: A().boardTransform([item.x, item.y], [to.x ?? item.x, to.y ?? item.y], turn, mirror, mirror ? inner ??= innerCount(doc, defs) : 0)};
    })};
  }
  // Why the layer stack cannot take these objects' copper on the other side (stackup.js), or null. A component's
  // own inner copper goes with its mirrored definition.
  function mirrorProblem(doc, defs, items) {
    const copper = items.filter(i => i.kind !== "part" && /^(Top|Bottom|Inner \d+)$/.test(i.layer || "") || i.fromLayer || i.backdrill), vias = copper.filter(i => i.kind === "via");
    if (!copper.length) return null;
    return stackup().mirrorProblem(doc, defs, {layers: [...new Set(copper.map(i => i.layer))],
      spans: vias.filter(i => i.fromLayer || i.toLayer).map(i => [i.fromLayer || "Top", i.toLayer || "Bottom"]), backdrills: vias.filter(i => i.backdrill)});
  }
  // Turns the attached model of a part over with it. One placed by hand goes along. Any other goes where the other side's
  // definition has it, at the height the part keeps; the part needs a pose for that when it has one already, or when that
  // definition is an old one that is shown as it is (pcbMirror.keepsOldPose).
  function flipModel(part, def, other, defs) {
    const M = A().pcbMirror, model = d => d.model3d || A().resolveFootprint(d, part)?.model3d, own = part.model3d, to = model(other);
    const placed = M.modelPlaced(part, model(def)), old = !placed && !!to && M.keepsOldPose(other, to, defs);
    if (!own && !old || (own?.flip || to?.flip) === "y") return;
    const {offset = [0, 0, 0], rotation, placed: mark} = placed ? {...M.halfTurn(M.modelOn(part, def, model(def), defs)), placed} : old ? M.halfTurn(to) : M.modelOn(null, other, to, defs);
    part.model3d = {...own, offset: [offset[0], offset[1], own?.offset?.[2] ?? offset[2]], rotation, placed: mark};
    if (mark == null) delete part.model3d.placed;
  }
  /**
   * A part of a board that lies turned over in another drawing (a panel): out, its copy moved there, gets the definition of
   * the other side, which is the one it mirrors or one mirrored definition for all its likes, kept in mirrors. The project
   * stays as it is. def: the part's definition, defs: where the one it mirrors is found. Returns out's definition.
   */
  function turnOver(out, def, defs, mirrors, inner = 0) {
    const from = def.mirrorOf && defs.get(def.mirrorOf), id = def.id + ":over" + (usesInner(def.footprint) ? inner : "");
    const other = from?.footprint ? from : mirrors.get(id) || {...A().pcbMirror.mirrored(def, inner), id};
    mirrors.set(other.id, other); out.def = other.id;
    flipModel(out, def, other, defs);
    return other;
  }
  /**
   * Apply a plan in place (call inside the editor's edit()). Returns the objects changed: those of the plan and
   * the dimensions attached to them. plan.refreshed lists stale mirrored definitions regenerated on the way (other
   * parts on those definitions change with them: report it); plan.library every library definition the flip changed
   * (added, or regenerated: old and new) and plan.fields the board's fields, for the undo journal;
   * plan.dropped counts the meander records that lost some of their tracks.
   */
  function applyTransform(doc, project, plan, defs) {
    const rows = [...plan.steps, ...plan.riders || []], lookup = defs || new Map(project.library.map(d => [d.id, d])), byId = itemsOf(doc, rows);
    const refreshed = [], library = [], fields = new Set(), placed = new Map();
    for (const {id, T} of rows) {
      const item = byId.get(id), out = item && A().transformItem(item, T, WaffleLayers.boardLayer);
      if (!item) continue;
      if (T.mirror && item.kind === "part") {
        // The library's current object (lookup may hold one replaced by a refresh).
        const def = project.library.find(d => d.id === item.def) || lookup.get(item.def);
        if (!def?.footprint) continue;
        const other = counterpart(project, def, null, {inner: T.inner, refreshed, library}), labels = doc.pcbDrawing?.annotations, key = item.sourceRecord;
        lookup.set?.(other.id, other); out.def = other.id; flipModel(out, def, other, lookup);
        if (key && Array.isArray(labels?.[key])) { labels[key] = A().pcbMirror.labelRows(labels[key], T.inner); fields.add("pcbDrawing"); }
      }
      for (const k of Object.keys(item)) if (!(k in out)) delete item[k];
      placed.set(id, T); Object.assign(item, out);
    }
    const done = [...placed.keys()].map(id => byId.get(id));
    // A dimension that stays keeps hold of the same points of the objects that turned.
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
  /** Puts objects on a side, at an angle and a place (placePlan's moves), in place. The tools that move
   *  parts of a board call this. An angle taken from another part comes with over, whether that part's footprint
   *  is drawn turned over (pcbMirror.turned), as seen on the side it is wanted on. Returns what it changed, as the undo journal's hint. */
  function place(doc, project, moves, defs = new Map(project.library.map(d => [d.id, d]))) {
    const plan = placePlan(doc, defs, moves);
    return {doc, items: applyTransform(doc, project, plan, defs), library: plan.library, fields: plan.fields};
  }
  // Why this board cannot take a plan, or "".
  const refusal = plan => plan.problem ? "This board cannot take the flip: " + plan.problem : "";
  /** One call without the editor: plan, refuse what the board cannot take, and apply. The commit it is part of settles it. */
  function transform(doc, project, ids, op) {
    const defs = new Map(project.library.map(d => [d.id, d])), plan = transformPlan(doc, defs, ids, op);
    if (plan.problem) throw Error(refusal(plan));
    const items = applyTransform(doc, project, plan, defs);
    return {items, plan};
  }
  const flip = (doc, project, ids, op) => transform(doc, project, ids, {...op, mirror: true}).items;
  // What an applied plan changed, for the undo journal.
  const hintOf = (doc, items, plan) => ({doc, items, library: plan.library.length ? plan.library : false, ...(plan.fields.length && {fields: plan.fields})});
  // Why transformPlan kept objects, for one and for several.
  const KEPT = {attached: ["it is attached to objects outside the selection", "they are attached to objects outside the selection"], footprint: ["it has no footprint", "they have no footprint"],
    axis: ["it measures along one axis only", "they measure along one axis only"]};
  const keptReason = why => KEPT[why][0];

  // ------------------------------------------------------------------ lock and unions
  function lockPlan(doc, ids, value) {
    const s = ids instanceof Set ? ids : new Set(ids);
    return {value: !!value, ids: doc.items.filter(i => s.has(i.id) && A().locks.is(i) !== !!value).map(i => i.id)};
  }
  function applyLock(doc, plan) {
    const s = new Set(plan.ids);
    for (const i of doc.items) if (s.has(i.id)) { if (plan.value) i.locked = true; else delete i.locked; }
    return plan.ids.length;
  }
  // Unions live in their own field, `unionId`, so they never touch the `groupId` of a via
  // fence, a logo or teardrops: breaking a union leaves those groups whole. Documents from
  // earlier builds stored a union as groupId "union:…"; that form is still read and broken.
  const unionOf = i => i?.unionId || (typeof i?.groupId === "string" && i.groupId.startsWith("union:") ? i.groupId : null);
  /**
   * Everything picking these objects selects: their groups and unions, and transitively the groups and
   * unions of those members (a union holding one via of a fence selects the whole fence).
   */
  function closure(doc, seeds) {
    const groups = new Set(), unions = new Set(), ids = new Set(seeds.map(i => i.id));
    const note = i => { let grew = false; if (i.groupId != null && !groups.has(i.groupId)) { groups.add(i.groupId); grew = true; } const u = unionOf(i); if (u && !unions.has(u)) { unions.add(u); grew = true; } return grew; };
    for (const i of seeds) note(i);
    let out = seeds, grew = true;
    while (grew) {
      grew = false; out = doc.items.filter(i => ids.has(i.id) || i.groupId != null && groups.has(i.groupId) || unions.has(unionOf(i)));
      for (const i of out) if (note(i)) grew = true;
    }
    return out;
  }
  const mates = (doc, items) => closure(doc, [].concat(items));
  /** op "create" | "break" | "add". Returns {set:[[id, unionId|null]], unionId, groupId (same), message}. */
  function unionPlan(doc, ids, op, primary) {
    const s = ids instanceof Set ? ids : new Set(ids), chosen = doc.items.filter(i => s.has(i.id));
    if (op === "create") {
      if (chosen.length < 2) return {set: [], message: "Select two or more objects to make a union."};
      // Whole groups and unions join: a union never splits a fence or a logo.
      const unionId = "union:" + A().id(), members = closure(doc, chosen);
      return {unionId, groupId: unionId, set: members.map(i => [i.id, unionId]), message: members.length + " objects joined in a union."};
    }
    if (op === "break") {
      const unions = new Set(chosen.map(unionOf).filter(Boolean));
      const members = doc.items.filter(i => unions.has(unionOf(i)));
      return {set: members.map(i => [i.id, null]), message: members.length ? unions.size + (unions.size === 1 ? " union" : " unions") + " broken." : "The selection has no union."};
    }
    if (op === "add") {
      const first = chosen.find(i => i.id === primary && unionOf(i)) || chosen.find(i => unionOf(i));
      if (!first) return {set: [], message: "Select a union member and the objects to add."};
      const u = unionOf(first), add = closure(doc, chosen.filter(i => unionOf(i) !== u)).filter(i => unionOf(i) !== u);
      return {unionId: u, groupId: u, set: add.map(i => [i.id, u]), message: add.length + (add.length === 1 ? " object" : " objects") + " added to the union."};
    }
    throw Error("Unknown union operation " + op);
  }
  function applyUnion(doc, plan) {
    const m = new Map(plan.set);
    for (const i of doc.items) if (m.has(i.id)) {
      const u = m.get(i.id);
      if (typeof i.groupId === "string" && i.groupId.startsWith("union:")) delete i.groupId; // earlier builds
      if (u) i.unionId = u; else delete i.unionId;
    }
    return m.size;
  }

  // ------------------------------------------------------------------ after an edit
  // Every edit of a board ends with settle(): followPlan() says what must follow the edit and applyFollow() does it, in
  // the same undo step. A drag that pauses asks followPlan() the same of the board under it (afterDrop), so what is
  // worked out ahead of a drop is what the drop then makes.
  /**
   * What follows an edit on a board, read from the board as the edit left it. Nothing is changed.
   *  changed: new rows for objects the board keeps. An unlocked teardrop left stale (its track, pad or via was deleted,
   *    moved, flipped or changed net or layer) that remembers its settings (teardropStyle) is made again for the same
   *    track and anchor (WaffleTeardrops.rebuild); a dimension goes to the objects it stands on, a locked one too; and
   *    the designators of the parts o.designators names are placed again, with those these parts now cover.
   *  removed: ids of the stale teardrops that cannot be made again. DRC reports a locked stale one.
   *  stale, rebuilt: ids of the teardrops removed or made again, and of those made again.
   * o.touched: what the edit names (namedBy); without it the board is read whole. o.report(e) hears of a rebuild that failed.
   */
  function followPlan(doc, project, defs, o) {
    const out = {changed: [], removed: [], stale: [], rebuilt: []};
    if (doc?.kind !== "pcb") return out;
    const lookup = defs || new Map(project.library.map(d => [d.id, d])), edited = editedNow(doc, project, o);
    const gone = new Set(staleDrops(doc, lookup, edited, o?.wide).filter(t => !A().locks.is(t)).map(t => t.id));
    const td = Host.get("teardrops");
    if (gone.size) {
      const rest = [], drops = [];
      // (One that remembers its settings waits where it is while the code that makes it again is not here.)
      for (const i of doc.items) if (!gone.has(i.id) || i.teardropStyle && !td) rest.push(i); else { out.stale.push(i.id); if (i.teardropStyle) drops.push(i); }
      // A rebuild that fails leaves them removed, as before teardrops remembered their settings.
      if (drops.length) try { out.changed = td.rebuild({...doc, items: rest}, lookup, drops, {project}).add; } catch (e) { o?.report?.(e); }
      out.rebuilt = out.changed.map(i => i.id);
      const made = new Set(out.rebuilt);
      out.removed = out.stale.filter(id => !made.has(id));
    }
    out.changed.push(...dimensionsBehind(doc, edited, out.changed));
    const des = o?.designators?.length ? Host.get("designators") : null;
    if (des) {
      const to = new Map(des.relayout(doc, lookup, o.designators, {project}).moves.map(m => [m.id, m.designator]));
      if (to.size) for (const i of doc.items) if (to.has(i.id)) out.changed.push({...i, designator: {...to.get(i.id)}});
    }
    return out;
  }
  // Does what followPlan() says, each object in its place in the list. Returns the objects changed, for the undo journal.
  function applyFollow(doc, plan) {
    const rows = new Map(plan.changed.map(r => [r.id, r])), gone = new Set(plan.removed), L = A().locks, done = [];
    if (gone.size) doc.items = doc.items.filter(i => !gone.has(i.id));
    if (rows.size) for (const i of doc.items) {
      const row = rows.get(i.id);
      if (!row) continue;
      const before = {...i};
      for (const k of Object.keys(i)) if (!(k in row)) delete i[k];
      Object.assign(i, row); done.push(i);
      // A locked dimension follows its objects: said for a lock check that comes after (automatic) and for one that has been (settled).
      if (L.is(i)) { L.automatic("attached", [i]); L.settled([{before, after: i}]); }
    }
    return done;
  }
  /**
   * Run after an edit, inside the same undo step: take the copper of pours that are gone off the board
   * (WaffleCopper.drop), regenerate the mirrored definitions whose original changed, then
   * plan what follows the edit and do it. Returns {mirrors: [defs], teardrops: [ids removed or made again], rebuilt: [ids],
   * followed: [the objects changed, which the edit names to the undo journal], library: [every library definition
   * changed, old and new], meanders}. o: as followPlan() takes it.
   * The mirrors and the meander records stay outside the plan: they are a library definition and a note about tracks
   * (doc.lengthTuning), and an edit of objects alone changes no copper through them.
   */
  const mirrorsAt = new WeakMap();
  function settle(doc, project, defs, o) {
    const out = {mirrors: [], teardrops: [], rebuilt: [], followed: [], library: []};
    const pcb = doc?.kind === "pcb";
    if (pcb) WaffleCopper.drop(doc);
    if (!project?.library) return out;
    // A mirrored footprint follows its original in the library and the board's count of inner layers. An
    // edit that names objects alone changes neither, on a board whose layers come from its stackup
    // (without one, the count is read from the objects): the mirrors stand as the last settle left them.
    const named = pcb && o && namedBy(o.touched, doc), M = pcb && mirrorsAt.get(doc);
    if (!(named && !named.wide && M && M.project === project && M.library === project.library && M.stackup === doc.stackup)) {
      const fixed = pcb && !!Host.get("stackup")?.stored(doc);
      // (Without mirrors nothing asks for the count, which reads the whole board when no stackup is stored.)
      if (project.library.some(d => d?.mirrorOf)) out.mirrors = refreshMirrors(project, pcb ? {inner: innerCount(doc, defs), library: out.library} : {library: out.library});
      if (fixed) mirrorsAt.set(doc, {project, library: project.library, stackup: doc.stackup}); else if (pcb) mirrorsAt.delete(doc);
    }
    if (!pcb) return out;
    const plan = followPlan(doc, project, out.mirrors.length ? null : defs, {...o, wide: out.mirrors.length > 0});
    out.teardrops = plan.stale; out.rebuilt = plan.rebuilt; out.followed = applyFollow(doc, plan);
    out.meanders = A().settleMeanders(doc);
    globalThis.WaffleJournal?.wrote?.(hintOf(doc, [...out.followed, ...plan.removed], {library: out.library, fields: []}), project);
    return out;
  }
  /**
   * What follows when a board changes or arrives outside an edit (a project shown, a document read from its folder, a live
   * number, a collaborator's change): its attached dimensions, on every host. A released design stays as it was frozen.
   * What moved is part of that change and no edit of this person: the caller tells the journal, and a project that was
   * saved stays so. (A folder's file has it from the next save on: folder-project.js writtenRows.)
   * touched: the change's hints, where {doc} alone stands for the whole board; every board without them.
   * Returns the hints of what moved.
   */
  function followDimensions(project, touched) {
    if (WaffleRevisionRecord.locked(project)) return [];
    const hints = touched ? [touched].flat() : project.documents.map(doc => ({doc})), moved = [];
    for (const doc of new Set(hints.map(h => h?.doc))) {
      if (doc?.kind !== "pcb") continue;
      const whole = hints.some(h => h?.doc === doc && !h.items && !h.fields);
      const items = applyFollow(doc, {changed: dimensionsBehind(doc, whole ? null : editedNow(doc, project, {touched: hints}), []), removed: []});
      if (items.length) moved.push({doc, items});
    }
    return moved;
  }
  /** The objects a drag holds on a board and moves as they are, or null while a drop would do more than that: tracks to
   *  re-route (the router's session is there for every part and via, also one without any), a slide, a resize, or nothing lifted yet. */
  function inHand(drag) {
    if (!drag?.before || drag.kind && drag.kind !== "move" || drag.slide) return null;
    if (drag.reroute) { const s = drag.reroute.state; if (!s || s.connections || s.rigid || s.buses) return null; }
    const held = drag.segment ? [drag.item, ...(drag.segment.followers || []).map(f => f.wire)] : drag.translation?.affected || drag.items || [drag.item];
    return [...new Set([...held, ...drag.mirrorItems || []])];
  }
  /** Ids of the parts whose designators are placed again when this drag is dropped. */
  const designatorsOf = drag => drag.designators && drag.translation ? drag.translation.affected.filter(i => i.kind === "part").map(i => i.id) : [];
  /** What a drop here and now would leave different on the board: {rows: [the objects, as they would be], removed: [ids]}.
   *  Null when that is not known (inHand) or is more than `cap` objects. Read on a pause of the drag, never on a move. */
  function afterDrop(drag, doc, project, defs, cap) {
    const held = inHand(drag);
    if (!held || held.length > cap) return null;
    const U = globalThis.WaffleJournal, seq = U?.unrecorded?.() ? null : U?.recordedChanges?.(doc, null)?.seq;
    const key = seq == null ? null : JSON.stringify([doc.id, seq, held]);
    let next = planned.get(drag);
    if (!key || next?.key !== key) {
      const {changed, removed} = followPlan(doc, project, defs, {touched: [{doc, items: held, library: drag.flipLibrary}], designators: designatorsOf(drag)});
      const rows = new Map([...held, ...changed].map(i => [i.id, i]));
      for (const id of removed) rows.delete(id);
      planned.set(drag, next = {key, rows: [...rows.values()], removed});
    }
    return next.rows.length + next.removed.length > cap ? null : next;
  }
  // What each drag was last told, and for what: the refill and the check ahead of a drop ask at the same pause.
  const planned = new WeakMap();
  // ---- what an edit can have left behind
  // What hangs off each object, kept from edit to edit by the change summary (edit-summary.js): "=" + an id has the
  // teardrops on that object (teardropTrack, and teardropAnchor's object), "@" + an id the dimensions standing on it, and
  // "*" every teardrop. recorded() brings it to the journal's position after each recorded change. What an edit
  // names, and what hangs off that, is then all that is checked: the board is read only when the edit does not
  // say what it changed.
  let hangTally = null, hangsAt = null;
  const isDrop = i => i?.kind === "graphic" && i.teardrop === true, isAttached = i => !!i?.dimension && standsOn(i.dimension).length > 0;
  function hangKeys(item, doc, defs, add) {
    if (isAttached(item)) for (const id of standsOn(item.dimension)) add("@" + id);
    if (!isDrop(item)) return;
    add("*");
    if (item.teardropTrack != null) add("=" + item.teardropTrack);
    const a = String(item.teardropAnchor ?? ""), k = a.search(/[@:]/), id = k < 0 ? a : a.slice(0, k);
    if (id) add("=" + id);
  }
  function recorded(doc, project, defs) {
    hangsAt = null;
    const E = globalThis.WaffleEditSummary, U = globalThis.WaffleJournal;
    if (doc?.kind !== "pcb" || !E?.tally || !U?.declaredItems) return;
    hangTally ??= E.tally({keys: hangKeys, outside: () => false, members: true});
    const state = hangTally.read(doc, {project, defs}), byId = state.kept && U.documentItems?.(doc, project)?.byId;
    if (byId) hangsAt = {doc, project, seq: state.cursor.seq, members: state.members, byId};
  }
  // The objects of this document an edit names (the hint of WaffleJournal.record), or null when it does not
  // say. wide: it names the library or a field too, or nothing at all: a pad or the layer stack may have changed.
  function namedBy(touched, doc) {
    if (!Array.isArray(touched)) return null;
    if (!touched.some(h => h && !h.kind && (h.doc?.items || h.library === true || h.fields))) return {items: touched, wide: !touched.length};
    const items = [];
    let wide = false;
    for (const h of touched) {
      if (!h) continue;
      if (h.library === true || h.library?.length || h.fields) wide = true;
      if (h.doc === doc) for (const i of h.items || []) items.push(i);
    }
    return {items, wide: wide || !items.length};
  }
  // The objects an edit names as they are now (now: id -> object, null once it is gone), with what hung off the board's
  // objects before it (members) and every object by id. null when the board must be read whole.
  function editedNow(doc, project, o) {
    const U = globalThis.WaffleJournal, H = hangsAt, named = o && namedBy(o.touched, doc);
    if (!named || !H || !U || H.doc !== doc || H.project !== project || U.unrecorded?.() || U.recordedChanges?.(doc, null)?.seq !== H.seq) return null;
    const {members} = H, now = new Map();
    // A board on which nothing hangs has nothing to follow but what the edit names.
    if (!members.size && named.items.every(i => i !== null && typeof i === "object" && !isDrop(i) && !isAttached(i))) return {now, members, wide: false, byId: H.byId};
    const told = U.declaredItems(doc, named.items);
    if (!told) return null;
    for (const [item, here, fresh] of told.items) {
      // An object the index has under another id (the edit gave it a new one): what hangs off it names the old one.
      if (typeof item.id !== "string" || !fresh && H.byId.get(item.id) !== item) return null;
      if (here) now.set(item.id, item); else if (!now.has(item.id)) now.set(item.id, null);
    }
    return {now, members, wide: named.wide, byId: {get: id => now.has(id) ? now.get(id) ?? undefined : H.byId.get(id)}};
  }
  function staleDrops(doc, lookup, edited, wide) {
    const stale = Host.get("rulesEngine")?.staleTeardrops;
    if (!stale) return [];
    if (!edited) return stale(doc, lookup);
    const {now, members, byId} = edited, check = new Set(), drops = [];
    if (wide || edited.wide) for (const id of members.get("*") || []) check.add(id);
    for (const [id, item] of now) {
      for (const t of members.get("=" + id) || []) check.add(t);
      if (isDrop(item)) check.add(id);
    }
    for (const id of check) { const t = byId.get(id); if (isDrop(t)) drops.push(t); }
    return drops.length ? stale(doc, lookup, {drops, byId}) : [];
  }
  // New rows for the dimensions that are not where their objects are. rows: what the plan has changed so far. A dimension
  // may stand on another one: that one is placed first.
  function dimensionsBehind(doc, edited, rows) {
    const follow = Host.get("pcbDraw")?.followDimension, planned = new Map(rows.map(r => [r.id, r]));
    if (!follow) return [];
    let dims, byId;
    if (edited) {
      const check = new Set([...edited.now.keys(), ...planned.keys()]);
      byId = edited.byId;
      for (const id of check) for (const d of edited.members.get("@" + id) || []) check.add(d); // what this adds is read too
      dims = [...check].map(byId.get).filter(isAttached);
    } else if ((dims = doc.items.filter(isAttached)).length) byId = new Map(doc.items.map(i => [i.id, i]));
    const at = {get: id => planned.get(id) ?? byId.get(id)}, placed = new Set(), out = [];
    const place = d => {
      if (!isAttached(d) || placed.has(d.id)) return;
      placed.add(d.id);
      for (const id of standsOn(d.dimension)) place(byId.get(id));
      const row = follow(d, at);
      if (row) { planned.set(d.id, row); out.push(row); }
    };
    dims.forEach(place);
    return out;
  }

  return Object.freeze({
    // the definition a part uses on the other side
    innerCount, counterpart, definitionOn, redefine, turnOver, leaveBody, lostBodies, chooseFootprint, refreshMirrors, mirrorsStale,
    // turn, flip and place: plan, apply, and what the undo journal is told
    keptFor, transformPlan, applyTransform, place, refusal, KEPT, keptReason, hintOf, transform, flip,
    // locks and unions (whether an object is locked is Waffle.locks)
    lockPlan, applyLock, unionOf, mates, unionPlan, applyUnion,
    // after an edit, inside its undo step; and ahead of one, while a drag pauses
    followPlan, settle, followDimensions, recorded, inHand, designatorsOf, afterDrop});
})();
