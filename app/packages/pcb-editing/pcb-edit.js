"use strict";
// PCB editing tools: rotate and flip to the other side, lock and unions, multi-object Properties,
// Find Similar and the selection filter, object snap, the heads-up display and the
// flipped board view's helpers. Units are mm, Y down.
//
// The model functions are DOM-free and return plans: transformPlan / applyTransform, lockPlan,
// unionPlan, sharedFields / applyField, similarProps / findSimilar, objectSnap, hudLines.
// install(ctx) wires them into the editor (editor.js passes accessors; see the patch).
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
//
// Pick-and-place rotation of bottom-side parts follows Altium's convention, which the
// importer also produces: the board is viewed from the top, X is the top-view X, and the
// reported rotation θ is counter-clockwise viewed from the top (the model angle negated,
// as Y points down). IPC-7351B instead views bottom parts from the bottom; for a part
// mirrored about its Y axis, as Waffle flips, that is (360° − θ) mod 360. X is the
// top-view X in both. Assemblers must be told which one a file uses.
// @ts-ignore Node loads the layer stack, which says what a flip swaps, with this module.
if (!globalThis.WaffleStackup && typeof require === "function") require("../pcb-stackup/stackup.js");
globalThis.WafflePCBEdit = (() => {
  const A = () => globalThis.Waffle;
  const norm = a => { const v = ((Math.round((a || 0) * 1e6) / 1e6) % 360 + 360) % 360; return v === 0 ? 0 : v; };
  const mirrorLayer = (layer,inner) => A().pcbMirror.layer(layer,inner);
  const mirrorPad = (pad,inner) => A().pcbMirror.pad(pad,inner);
  const mirrorShape = (shape,inner) => A().pcbMirror.shape(shape,inner);
  const mirrorFootprint = (fp,inner) => A().pcbMirror.footprint(fp,inner);
  const INNER = /^Inner \d+$/;
  const usesInner = fp => [...(fp?.pads || []), ...(fp?.shapes || [])].some(p => INNER.test(p.layer || "") ||
    INNER.test(p.fromLayer || "") || INNER.test(p.toLayer || "") || Object.keys(p.padStack||{}).some(k=>INNER.test(k)));
  const innerCount = (doc, defs) => WaffleStackup.copperLayers(doc, defs).filter(l => INNER.test(l)).length;
  const nm = v => { const r = Math.round(v * 1e6) / 1e6; return Math.abs(r - v) < 1e-9 ? r + 0 : v; };
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };
  const isBottom = part => part?.layer === "Bottom";

  // Signature of everything a mirror copies from its original (and the inner layer count
  // when the footprint has inner-layer copper, which the mirror depends on).
  function signature(def, inner = 0) {
    const {id, mirrorOf, mirrorSig, ...rest} = A().definitionGeometry(def) || {};
    const pads=rest.footprint?.pads||[];
    const allFps=Array.isArray(rest.footprints)?rest.footprints:[];
    const hasInner=usesInner(def?.footprint)||allFps.some(usesInner);
    const version=[rest.footprint,...allFps].some(fp=>fp?.pads?.some(A().pcbMirror.namesSide))?"p4:":pads.some(A().pcbMirror.rotatedSlot)?"p3:":pads.some(p=>p.poly || p.padStack)?"p2:":"";
    return version+hash(JSON.stringify(rest)) + (hasInner ? "/i" + inner : "");
  }
  const sigInner = sig => { const m = /\/i(\d+)$/.exec(sig || ""); return m ? +m[1] : null; };
  const sameMirror = (a, b) => {
    const {mirrorSig: x, ...p} = A().definitionGeometry(a), {mirrorSig: y, ...q} = A().definitionGeometry(b);
    return A().sameGeometry(clone(p), clone(q));
  };
  const poses = def => [def, def.footprint, ...(def.footprints || [])].map(o => o?.model3d && [o.model3d.offset, o.model3d.rotation, o.model3d.flip]);
  // The mirror of `def` made again, or null while m is that mirror. The signature answers at once, but it depends on the
  // order of the fields, which a saved file changes: then the content does, and m stays as it is.
  const proven = new WeakMap();
  function remade(def, m, inner, sig = signature(def, inner)) {
    if (m && (m.mirrorSig === sig || proven.get(m) === sig)) return null;
    const fresh = {...clone(def), id: m?.id || A().id(), mirrorOf: def.id, mirrorSig: sig, footprint: mirrorFootprint(def.footprint, inner)};
    if (Array.isArray(def.footprints)) fresh.footprints = def.footprints.map(fp => mirrorFootprint(fp, inner));
    // Says that the model's half turn is added when it is read (pcbMirror.modelOn). One from 0.8.7 or before does not
    // say so, and goes on that way while its model keeps its pose.
    if (m && m.modelTurned == null && JSON.stringify(poses(m)) === JSON.stringify(poses(def))) delete fresh.modelTurned;
    else fresh.modelTurned = !def.mirrorOf || def.modelTurned === false;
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
  // The definition that puts `def`'s copper on `side` of a board: itself, or its counterpart. library collects
  // what the library gained or changed.
  function definitionOn(doc, project, def, side, library = []) {
    const pads = def.footprint?.pads || [], marks = (pads.some(p => /^(Top|Bottom)$/.test(p.layer || "")) ? pads : def.footprint?.shapes || []).map(p => p.layer || "");
    const faces = marks.some(l => /^Bottom/.test(l)) && !marks.some(l => /^(Top|Silk)/.test(l)) ? "Bottom" : "Top";
    return faces === side ? def : counterpart(project, def, null, {inner: innerCount(doc, new Map(project.library.map(d => [d.id, d]))), library});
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
  // A plan that puts objects on a given side, angle and place. moves: [{id, to: {side, angle, x, y}}]. What `to`
  // leaves out stays as it is; without an angle, a change of side is the flip's own.
  function placePlan(doc, defs, moves) {
    const inner = innerCount(doc, defs), byId = new Map(doc.items.map(i => [i.id, i]));
    return {steps: moves.map(({id, to}) => {
      const item = byId.get(id), mirror = to.side != null && isBottom(item) !== (to.side === "Bottom"), angle = item.angle || 0;
      const turn = to.angle == null ? 0 : to.angle + (mirror ? angle : -angle);
      return {id, T: A().boardTransform([item.x, item.y], [to.x ?? item.x, to.y ?? item.y], turn, mirror, inner)};
    })};
  }
  // Why the layer stack cannot take these objects' copper on the other side (stackup.js), or null. A component's
  // own inner copper goes with its mirrored definition.
  function mirrorProblem(doc, defs, items) {
    const copper = items.filter(i => i.kind !== "part" && /^(Top|Bottom|Inner \d+)$/.test(i.layer || "") || i.fromLayer || i.backdrill), vias = copper.filter(i => i.kind === "via");
    if (!copper.length) return null;
    return WaffleStackup.mirrorProblem(doc, defs, {layers: [...new Set(copper.map(i => i.layer))],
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
   * Apply a plan in place (call inside the editor's edit()). Returns the objects changed: those of the plan and
   * the dimensions attached to them. plan.refreshed lists stale mirrored definitions regenerated on the way (other
   * parts on those definitions change with them: report it); plan.library every library definition the flip changed
   * (added, or regenerated: old and new) and plan.fields the board's fields, for the undo journal;
   * plan.dropped counts the meander records that lost some of their tracks.
   */
  function applyTransform(doc, project, plan, defs) {
    const lookup = defs || new Map(project.library.map(d => [d.id, d])), byId = new Map(doc.items.map(i => [i.id, i]));
    const refreshed = [], library = [], fields = new Set(), placed = new Map();
    for (const {id, T} of [...plan.steps, ...plan.riders || []]) {
      const item = byId.get(id), out = item && A().transformItem(item, T, globalThis.WafflePCBAppearance.boardLayer);
      if (!item) continue;
      if (T.mirror && item.kind === "part") {
        // The library's current object (lookup may hold one replaced by a refresh).
        const def = project.library.find(d => d.id === item.def) || lookup.get(item.def);
        if (!def?.footprint) continue;
        const other = counterpart(project, def, null, {inner: T.inner, refreshed, library}), rows = doc.pcbDrawing?.annotations, key = item.sourceRecord;
        lookup.set?.(other.id, other); out.def = other.id; flipModel(out, def, other, lookup);
        if (key && Array.isArray(rows?.[key])) { rows[key] = A().pcbMirror.labelRows(rows[key], T.inner); fields.add("pcbDrawing"); }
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
    globalThis.WaffleUndoStore?.wrote?.(hintOf(doc, done, plan), project);
    return done;
  }
  /** One call without the editor: plan, refuse what the board cannot take, apply, and settle as an edit does. */
  function transform(doc, project, ids, op) {
    const defs = new Map(project.library.map(d => [d.id, d])), plan = transformPlan(doc, defs, ids, op);
    if (plan.problem) throw Error(transformText(doc, plan));
    const items = applyTransform(doc, project, plan, defs);
    if (items.length) settle(doc, project, defs);
    return {items, plan};
  }
  const flip = (doc, project, ids, op) => transform(doc, project, ids, {...op, mirror: true}).items;
  // What an applied plan changed, for the undo journal.
  const hintOf = (doc, items, plan) => ({doc, items, library: plan.library.length ? plan.library : false, ...(plan.fields.length && {fields: plan.fields})});
  const KEPT = {attached: ["it is attached to objects outside the selection", "they are attached to objects outside the selection"], footprint: ["it has no footprint", "they have no footprint"],
    axis: ["it measures along one axis only", "they measure along one axis only"]};
  // "1 dimension kept: it is attached to objects outside the selection."
  function keptText(kept) {
    return Object.entries(KEPT).map(([why, text]) => {
      const n = kept.filter(k => k.why === why).length;
      return n ? plural(n, why === "footprint" ? "component" : "dimension") + " kept: " + text[n === 1 ? 0 : 1] + "." : "";
    }).filter(Boolean).join(" ");
  }
  // What a plan did, or why it does nothing, for the status bar.
  function transformText(doc, plan) {
    if (plan.problem) return "This board cannot take the flip: " + plan.problem;
    if (!plan.steps.length) return keptText(plan.kept) || (plan.mirror ? "Select objects to flip." : "Select objects to rotate.");
    const n = plan.steps.length, all = plan.parts.length === n, side = all && n && isBottom(doc.items.find(i => i.id === plan.parts[0])) ? "bottom" : "top";
    return [n ? plural(n, all ? "component" : "object") + (!plan.mirror ? " rotated" + (plan.turn % 90 ? " by " + plan.turn + "°." : ".") : all ? " flipped to the " + side + " side." : " flipped.") : "",
      plan.refreshed?.length ? settleText({mirrors: plan.refreshed, teardrops: []}) + "." : "", keptText(plan.kept), A().lostMeanders(plan.dropped)].filter(Boolean).join(" ");
  }

  // ------------------------------------------------------------------ lock and unions
  const isLocked = Waffle.locks.is;
  function lockedIn(doc, ids) { const s = ids instanceof Set ? ids : new Set(ids); return doc.items.filter(i => s.has(i.id) && isLocked(i)); }
  function lockPlan(doc, ids, value) {
    const s = ids instanceof Set ? ids : new Set(ids);
    return {value: !!value, ids: doc.items.filter(i => s.has(i.id) && isLocked(i) !== !!value).map(i => i.id)};
  }
  function applyLock(doc, plan) {
    const s = new Set(plan.ids);
    for (const i of doc.items) if (s.has(i.id)) { if (plan.value) i.locked = true; else delete i.locked; }
    return plan.ids.length;
  }
  // Unions live in their own field, `unionId`, so they never touch the `groupId` of a via
  // fence, a logo or teardrops: breaking a union leaves those groups whole. Documents from
  // earlier builds stored a union as groupId "union:…"; that form is still read and broken.
  const isUnion = g => typeof g === "string" ? g.startsWith("union:") : !!unionOf(g);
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
      return {unionId: u, groupId: u, set: add.map(i => [i.id, u]), message: add.length + " objects added to the union."};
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

  // ------------------------------------------------------------------ kinds and selection filter
  // Selection filter, as Altium's: one set of object kinds per editor, each toggled independently.
  const KINDS = [["parts", "Components"], ["tracks", "Tracks"], ["vias", "Vias"], ["pads", "Pads"], ["polygons", "Polygons"],
    ["regions", "Regions"], ["fills", "Fills"], ["keepouts", "Keepouts"], ["text", "Texts"], ["other", "Other"]];
  const SCH_KINDS = [["parts", "Components"], ["wires", "Wires"], ["buses", "Buses"], ["labels", "Net Labels"], ["ports", "Ports"],
    ["power", "Power Ports"], ["sheets", "Sheet Symbols"], ["text", "Texts"], ["graphics", "Drawing"], ["other", "Other"]];
  const copperName = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  const isKeepout = i => globalThis.WafflePCBAppearance.isKeepout(i);
  function kindOf(i, docKind = "pcb") {
    if (docKind === "schematic") switch (i?.kind) {
      case "part": return "parts"; case "wire": return "wires"; case "bus": case "busentry": return "buses";
      case "netlabel": return "labels"; case "port": case "offsheet": return "ports"; case "power": return "power";
      case "sheetsymbol": case "sheetentry": return "sheets"; case "text": case "note": case "label": return "text";
      case "textframe": return globalThis.Waffle?.isRichTextFrame?.(i) ? "other" : "text";
      case "graphic": case "line": case "rect": case "arc": case "polygon": case "image": return "graphics";
      default: return "other";
    }
    if (i?.keepout || /keep-?out/i.test(i?.layer || "")) return "keepouts";
    switch (i?.kind) {
      case "track": return "tracks"; case "via": return "vias"; case "pad": return "pads"; case "part": return "parts";
      case "polygon": return "polygons"; case "label": return "text";
      case "graphic": return i.fill ? (i.fillRect ? "fills" : "regions") : "other";
      default: return "other";
    }
  }
  const FILTER_KEY = "atrium.selectionFilter.v2";
  const filters = {pcb: Object.fromEntries(KINDS.map(([k]) => [k, true])), schematic: Object.fromEntries(SCH_KINDS.map(([k]) => [k, true]))};
  const filter = filters.pcb;
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(FILTER_KEY) || "null") || {pcb: JSON.parse(globalThis.localStorage?.getItem("atrium.selectionFilter.v1") || "null")};
    for (const kind of ["pcb", "schematic"]) for (const k in filters[kind]) if (typeof saved?.[kind]?.[k] === "boolean") filters[kind][k] = saved[kind][k];
  } catch {}
  function setFilter(k, v, docKind = "pcb") { const f = filters[docKind]; if (!f || !Object.hasOwn(f, k)) return; f[k] = !!v; try { globalThis.localStorage?.setItem(FILTER_KEY, JSON.stringify(filters)); } catch {} }
  const allows = (i, f = filter, docKind = "pcb") => f[kindOf(i, docKind)] !== false && (docKind !== "pcb" || globalThis.WaffleComponentClasses?.allows?.(i) !== false);

  // ------------------------------------------------------------------ multi-object Properties
  const VARIES = Symbol("varies");
  const LABELS = {track: "Tracks", via: "Vias", pad: "Pads", part: "Components", label: "Text", graphic: "Graphics", polygon: "Polygons"};
  // [key, label, type] per item kind. Types: length, number, layer, text, side, bool.
  const FIELDS = {
    track: [["width", "Width", "length"], ["layer", "Layer", "layer"], ["net", "Net", "text"], ["locked", "Locked", "bool"]],
    via: [["diameter", "Diameter", "length"], ["drill", "Drill", "length"], ["net", "Net", "text"], ["locked", "Locked", "bool"]],
    pad: [["net", "Net", "text"], ["slotLength", "Slot length", "length"], ["slotAngle", "Slot angle (°)", "number"], ["plated", "Plated", "bool"], ["locked", "Locked", "bool"]],
    part: [["value", "Comment", "text"], ["angle", "Rotation (°)", "number"], ["side", "Side", "side"], ["locked", "Locked", "bool"]],
    label: [["size", "Text height", "length"], ["layer", "Layer", "anylayer"], ["locked", "Locked", "bool"]],
    graphic: [["layer", "Layer", "anylayer"], ["width", "Width", "length"], ["net", "Net", "text"], ["locked", "Locked", "bool"]],
    polygon: [["layer", "Layer", "layer"], ["net", "Net", "text"], ["locked", "Locked", "bool"]],
    keepout: [["layer", "Layer", "keepout"], ["width", "Width", "length"], ["locked", "Locked", "bool"]]
  };
  const SCH_ROT_OPTS = [["0", "0°"], ["90", "90°"], ["180", "180°"], ["270", "270°"]];
  const SCH_IO_OPTS = [["unspecified", "Unspecified"], ["input", "Input"], ["output", "Output"], ["bidirectional", "Bidirectional"]];
  const SCH_POWER_OPTS = [["gnd", "Power ground"], ["signal", "Signal ground"], ["earth", "Earth"], ["bar", "Bar"], ["arrow", "Arrow"], ["circle", "Circle"], ["wave", "Wave"]];
  const SCH_DIR_OPTS = [["0", "0° · Right"], ["1", "90° · Up"], ["2", "180° · Left"], ["3", "270° · Down"]];
  const SCH_COMP_OPTS = [["standard", "Standard"], ["mechanical", "Mechanical"], ["graphical", "Graphical"], ["netTie", "Net tie"], ["netTieNoBom", "Net tie (no BOM)"], ["standardNoBom", "Standard (no BOM)"], ["jumper", "Jumper"]];
  const SCH_NOERC_OPTS = [["cross", "Cross (×)"], ["thinCross", "Thin cross"], ["triangle", "Triangle"], ["circle", "Circle"], ["checkbox", "Checkbox"]];
  const SCH_POL_OPTS = [["", "Auto"], ["1", "+ (positive)"], ["-1", "− (negative)"]];
  const XY = [["x", "X", "length"], ["y", "Y", "length"]];
  const WH = [["w", "Width", "length"], ["h", "Height", "length"]];
  const ROT = ["angle", "Rotation (°)", "select", SCH_ROT_OPTS];
  const LOCK = ["locked", "Locked", "bool"];
  const SIG_SHORT = [["signal", "Signal", "text"], ["tags", "Tags", "text"]];
  const SIG_FULL = [["signal", "Signal", "text"], ["polarity", "Polarity", "select", SCH_POL_OPTS], ["tags", "Tags", "text"], ["netClass", "Net class", "text"], ["diffPair", "Differential pair", "text"]];
  const SCH_FIELDS = {
    part: [["value", "Comment", "text"], ...XY, ROT, ["mirror", "Mirrored", "bool"], ["showRef", "Show designator", "bool"], ["showValue", "Show comment", "bool"], ["componentKind", "Component type", "select", SCH_COMP_OPTS], LOCK],
    wire: [["width", "Width", "length"], ...SIG_FULL, LOCK],
    bus: [["net", "Net / Bus", "text"], ["width", "Width", "length"], LOCK],
    busentry: [...XY, ROT, ["size", "Size", "length"], LOCK],
    netlabel: [["text", "Text", "text"], ...XY, ROT, ["size", "Text height", "length"], ...SIG_FULL, LOCK],
    power: [["text", "Net", "text"], ["style", "Style", "select", SCH_POWER_OPTS], ["direction", "Rotation (°)", "select", SCH_DIR_OPTS], ["showName", "Show net name", "bool"], ...XY, ...SIG_SHORT, LOCK],
    port: [["text", "Name", "text"], ["io", "I/O type", "select", SCH_IO_OPTS], ["harnessType", "Harness type", "text"], ["width", "Width", "length"], ROT, ...XY, ...SIG_SHORT, LOCK],
    offsheet: [["text", "Name", "text"], ["io", "I/O type", "select", SCH_IO_OPTS], ["harnessType", "Harness type", "text"], ROT, ...XY, ...SIG_SHORT, LOCK],
    junction: [...XY, ["size", "Size", "length"], LOCK],
    sheetsymbol: [["name", "Designator", "text"], ["file", "File", "text"], ...XY, ...WH, LOCK],
    label: [["text", "Text", "text"], ...XY, ROT, ["size", "Text height", "length"], ["url", "URL", "text"], LOCK],
    textframe: [["text", "Text", "text"], ...XY, ...WH, ["size", "Text height", "length"], ["note", "Note style", "bool"], ["border", "Border", "bool"], ["fill", "Fill colour", "color"], ["url", "URL", "text"], LOCK],
    note: [["text", "Text", "text"], ...XY, ...WH, ["size", "Text height", "length"], ["note", "Note style", "bool"], ["border", "Border", "bool"], ["fill", "Fill colour", "color"], LOCK],
    frame: [["text", "Name", "text"], ...XY, ...WH, LOCK],
    noerc: [...XY, ["symbol", "Symbol", "select", SCH_NOERC_OPTS], ["color", "Colour", "color"], LOCK],
    graphic: [["width", "Width", "length"], ["closed", "Closed", "bool"], ["fill", "Filled", "bool"], LOCK],
    image: [...XY, ...WH, LOCK],
    compilemask: [["enabled", "Enabled", "bool"], ["text", "Label", "text"], ...XY, ...WH, LOCK],
    blanket: [["text", "Name", "text"], ...XY, ...WH, ["signal", "Signal", "text"], ["netClass", "Net class", "text"], ["diffPair", "Differential pair", "text"], ["tags", "Tags", "text"], LOCK],
    directive: [["text", "Label", "text"], ...XY, ROT, ["netClass", "Net class", "text"], ["diffPair", "Differential pair", "text"], ["signal", "Signal", "text"], ["polarity", "Polarity", "select", SCH_POL_OPTS], ["tags", "Tags", "text"], LOCK],
    harnessconnector: [["harnessType", "Harness type", "text"], ...XY, ...WH, LOCK],
    signalharness: [["width", "Width", "length"], LOCK]
  };
  const BOOL_FALSE_DEF = new Set(["mirror", "note", "closed"]);
  const BOOL_TRUE_DEF = new Set(["plated", "showRef", "showValue", "showName", "border", "enabled"]);
  function read(i, key, doc) {
    if (key === "side") return isBottom(i) ? "Bottom" : "Top";
    if (key === "locked") return isLocked(i);
    if (BOOL_FALSE_DEF.has(key)) return !!i[key];
    if (BOOL_TRUE_DEF.has(key)) return i[key] !== false;
    if (key === "fill") return doc?.kind === "schematic" && i.kind === "graphic" ? !!i.fill : i.fill || (i.note ? "#ffffd5" : "#ffffff");
    if (key === "color") return i.color || (Array.isArray(i.checks) && i.checks.length ? "#d97706" : "#ff0000");
    if (key === "symbol") return i.symbol || (Array.isArray(i.checks) && i.checks.length ? "triangle" : "cross");
    if (key === "componentKind") return globalThis.WaffleSchObjects?.componentKind?.(i) || i.componentKind || "standard";
    if (key === "io") return A()?.offsheetIO?.(i.io) || i.io || "unspecified";
    if (key === "style") return i.style || "gnd";
    if (key === "direction") return String(i.direction ?? 0);
    if (key === "polarity") return i.polarity === 1 ? "1" : i.polarity === -1 ? "-1" : "";
    if (key === "tags") return Array.isArray(i.tags) ? i.tags.join(", ") : "";
    if (key === "slotLength") return i.drill > 0 && i.slotLength > i.drill ? i.slotLength : 0;
    if (key === "slotAngle") return i.drill > 0 && i.slotLength > i.drill ? norm(i.slotAngle || 0) : 0;
    if (key === "angle") return doc?.kind === "schematic" ? String(norm(i.kind === "offsheet" ? A().offsheetAngle(i) : i.angle || 0)) : norm(i.angle || 0);
    if (key === "net") return i.net || "";
    if (key === "layer") return isKeepout(i) && /^keep-?out/i.test(i.layer || "") ? "Keepout" : i.layer || (i.kind === "label" ? "Silk" : "Top");
    if (key === "size") return i.size ?? (doc?.kind === "schematic" ? (i.kind === "busentry" ? 2.54 : i.kind === "junction" ? 0.6 : 2) : .75);
    if (key === "width") return i.width ?? (doc?.kind === "schematic" ? (i.kind === "bus" ? 0.6 : i.kind === "wire" || i.kind === "graphic" ? 0.254 : null) : i.width);
    if (key === "text" || key === "name" || key === "file" || key === "url" || key === "signal" || key === "netClass" || key === "diffPair" || key === "harnessType") return i[key] ?? "";
    return i[key];
  }
  const bucketKind = (doc, i) => doc?.kind === "schematic" ? (globalThis.WaffleSchObjects?.isFrame?.(i) ? "frame" : A()?.isNoteTextFrame?.(i) ? "note" : i.kind) : i.kind;
  // Why a board object has no such property: no Net off copper, no Width on a fill, no slot without a hole.
  const isCopper = l => globalThis.WafflePCBAppearance.index(l) >= 0;
  function lacks(i, key) {
    if (key === "net") return i.kind === "part" || i.kind === "label" || i.cutout || isKeepout(i) || i.kind === "graphic" && !isCopper(i.layer) ? "Only copper has a net." : "";
    if (key === "width") return i.fill ? "A filled shape has no line width." : "";
    if (key === "plated" || key === "slotLength") return i.drill > 0 ? "" : "The pad has no hole.";
    if (key === "slotAngle") return i.drill > 0 && i.slotLength > i.drill ? "" : "The pad has no slot.";
    return "";
  }
  /** Kinds in the selection and, when they share one kind, the shared fields (VARIES when mixed). A caller that
   *  holds the selected objects gives them (given), in the order they were selected, and the list is not read. */
  function sharedFields(doc, ids, given) {
    const s = ids instanceof Set ? ids : new Set(ids), items = given || doc.items.filter(i => s.has(i.id)), kinds = new Map(), byKind = new Map();
    for (const i of items) {
      const k = bucketKind(doc, i);
      kinds.set(k, (kinds.get(k) || 0) + 1);
      if (!byKind.has(k)) byKind.set(k, []);
      byKind.get(k).push(i);
    }
    const allKeepout = doc?.kind !== "schematic" && items.length > 0 && items.every(isKeepout);
    const single = kinds.size === 1 || allKeepout;
    const kind = single ? (kinds.size === 1 ? [...kinds.keys()][0] : "keepout") : null;
    const board = doc?.kind !== "schematic", tables = board ? FIELDS : SCH_FIELDS, table = k => tables[k] || [LOCK];
    let defs = [];
    if (single) defs = table(allKeepout ? "keepout" : kind);
    else if (!board && items.length > 1) {
      // On schematics, also expose common fields shared across every selected kind (e.g. X, Y, Locked).
      const defsList = [...kinds.keys()].map(table);
      defs = defsList[0].filter(([key, , type]) => defsList.every(d => d.some(f => f[0] === key && f[2] === type)));
    }
    const fields = defs.flatMap(([key, label, type, options]) => {
      const scope = board ? items.filter(i => !lacks(i, key)) : items;
      if (!scope.length) return [];
      if (key === "layer" && kind === "polygon" && items.every(i => i.cutout)) type = "cutoutlayer";
      const first = read(scope[0], key, doc), same = scope.every(i => { const v = read(i, key, doc); return v === first || typeof v === "number" && Math.abs(v - first) < 1e-9; });
      return [{key, label, type, ...(options ? {options} : {}), value: same ? first : VARIES}];
    });
    return {kinds, byKind, kind, ...(allKeepout ? {keepout: true} : {}), items, fields};
  }
  /**
   * Design rules a multi-edit would break (WaffleRules.resolver): track width against the
   * Width rule, via diameter and drill against Routing Via Style and Minimum Annular Ring.
   * Returns {issues:[{id, what, actual, required, limit, rule}], values: Map(id → the nearest
   * value within the rules)} for applyField's o.values ("clamp").
   */
  function ruleCheck(doc, project, ids, key, value) {
    const s = ids instanceof Set ? ids : new Set(ids), out = {issues: [], values: new Map()};
    const Rr = globalThis.WaffleRules;
    if (!Rr?.resolver || !Number.isFinite(value) || !["width", "diameter", "drill"].includes(key)) return out;
    let q; try { q = Rr.resolver(doc, {project}); } catch { return out; }
    const layers = boardLayers(doc, new Map(project.library.map(d => [d.id, d])));
    const EPS = 1e-9, flag = (i, what, required, limit, rule, fix) => { out.issues.push({id: i.id, what, actual: value, required, limit, rule}); out.values.set(i.id, fix); };
    for (const i of doc.items) {
      if (!s.has(i.id)) continue;
      const net = i.net || "";
      if (key === "width" && i.kind === "track" && !isKeepout(i)) {
        const r = q("width", {net, layer: i.layer || "Top"}); if (!r) continue;
        if (r.min != null && value < r.min - EPS) flag(i, "Width", r.min, "min", r.ruleName, r.min);
        else if (r.max != null && value > r.max + EPS) flag(i, "Width", r.max, "max", r.ruleName, r.max);
      } else if (i.kind === "via" && key !== "width") {
        const st = q("viaStyle", {net}), ring = q("annularRing", {net})?.min || 0, RING = "Minimum Annular Ring";
        const limits = key === "diameter"
          ? [[st?.diameterMin, "min", "Via diameter", st?.ruleName], [(i.drill || 0) + 2 * ring, "min", "Annular ring", RING], [st?.diameterMax, "max", "Via diameter", st?.ruleName]]
          : [[st?.holeMin, "min", "Via hole", st?.ruleName], [st?.holeMax, "max", "Via hole", st?.ruleName], [smallestLand(i, layers) - 2 * ring, "max", "Annular ring", RING]];
        let fix = value, first = null;
        for (const [lim, kind, what, rule] of limits) {
          if (lim == null || !Number.isFinite(lim) || (kind === "min" ? fix >= lim - EPS : fix <= lim + EPS)) continue;
          fix = lim; first = first || {what, lim, kind, rule};
        }
        if (first) flag(i, first.what, first.lim, first.kind, first.rule, fix);
      }
    }
    return out;
  }
  // ------------------------------------------------------------------ setting a property
  const NOT_HERE = "The object does not have this property.";
  const setOrDelete = (i, key, value) => { if (value) i[key] = value; else delete i[key]; };
  // The board's layers, read when first asked for and once per edit: without a stored stack-up they are derived
  // from every object. key: the board's name for a layer, null when the board has no such layer.
  function boardLayers(doc, defs) {
    let copper = null, drawn = null; const keys = new Map();
    const read = () => copper ??= WaffleStackup.copperLayers(doc, defs);
    const others = () => drawn ??= new Set(doc.items.flatMap(i => {
      const f = i.kind === "part" ? A().placedFootprint(defs, i, doc) : null;
      return [i, ...f?.shapes || [], ...f?.pads || []].map(x => x.layer).filter(l => !isCopper(l));
    }));
    const find = name => globalThis.WafflePCBAppearance.canonicalLayer(name, read()) ?? (others().has(name) ? name : null);
    return {get copper() { return read(); }, key(name) { if (!keys.has(name)) keys.set(name, find(name)); return keys.get(name); }};
  }
  // A via's smallest land.
  const smallestLand = (via, layers) => via.stackMode && globalThis.WaffleViaStack ? WaffleViaStack.minDiameter(via, layers.copper) : via.diameter || 0;
  // The rows of a pad with a size or shape per layer.
  const padRows = p => p.stackMode && p.stackMode !== "simple" ? Object.values(p.padStack || {}) : [];
  // How far a pad's hole reaches past its smallest land. A layer with a land of no size has none.
  const overhang = p => p.drill - Math.min(...[p, ...padRows(p)].map(r => Math.min(r.w ?? p.w, r.h ?? p.h)).filter(s => s > 0));
  // A plated hole keeps a ring on every layer; one that is not plated may be as large as its land.
  const unplated = p => p.plated === false || !!p.holeOnly;
  const holeFits = p => !(p.drill > 0) || (unplated(p) ? overhang(p) <= 1e-9 : overhang(p) < -1e-9);
  // Grows every land of a via or pad that is smaller than `size`, on each layer that has one.
  function raiseLands(i, size) {
    for (const row of [i, ...Object.values(i.padStack || {})]) for (const k of ["diameter", "w", "h"]) if (row[k] > 0 && row[k] < size) row[k] = size;
  }
  // Whether an object has an angle. A power port points in a direction, and a sheet symbol, a harness connector and a
  // blanket keep only what a turn makes of them.
  const canRotate = (i, doc) => doc?.kind === "pcb" ? ["part", "pad", "label"].includes(i.kind)
    : i.kind === "part" || i.kind !== "power" && !!globalThis.WaffleSchObjects?.rotatable(i);
  // An object's new place, angle and side (on a sheet, mirror) join one placement of them all (place, in applyField).
  function poseOf(c, i, pose) {
    if (c.doc.kind !== "schematic") {
      if (pose.mirror) return "A component on a board is not mirrored in place. Change its side (layer) instead.";
      if ("mirror" in pose) delete i.mirror;
      if (pose.side != null && pose.side !== "Top" && pose.side !== "Bottom") return "A component is on the Top or the Bottom side.";
      if (pose.side != null && !A().placedFootprint(c.defs, i, c.doc)) return "The component has no footprint.";
    } else if (pose.angle != null && !canRotate(i, c.doc)) return NOT_HERE;
    c.moves.push({id: i.id, to: pose});
  }
  function sheetPlace() {
    const S = globalThis.WaffleSchPlace;
    if (!S) throw Error("Moving objects on a sheet is unavailable in this build.");
    return S;
  }
  /** Puts objects of a sheet ({item, to: pose}) at their poses and nothing else. False when one cannot take its pose. */
  function putOnSheet(doc, rows) {
    const S = sheetPlace();
    return [...rows].filter(({item, to}) => to.angle != null && !canRotate(item, doc) || S.put(item, to)).length === 0;
  }
  // Carries out the poses: a board's objects take them as they are, a sheet's keep their wires and their nets
  // (WaffleSchPlace.transformItems). Returns why an object kept its place, by id.
  function place(c, project, o) {
    const {doc, defs, moves, notes, touched} = c;
    if (doc.kind !== "schematic") {
      const plan = placePlan(doc, defs, moves);
      for (const i of applyTransform(doc, project, plan, defs)) touched?.add(i);
      o.library?.push(...plan.library); o.fields?.push(...plan.fields);
      return new Map();
    }
    const S = sheetPlace(), poses = new Map(moves.map(m => [m.id, m.to])), {stay, refused, inserted} = S.transformItems(doc, defs, poses.keys(), poses, undefined, touched, {split: o.split, locked: !!o.includeLocked});
    if (inserted) { c.inserted = inserted; notes.add((inserted.ref || "The part") + " inserted into the wire"); }
    c.refused = !!refused;
    return refused ? new Map(moves.map(m => [m.id, "Nothing moved: " + refused + "."])) : new Map([...stay].map(([id, why]) => [id, why[0].toUpperCase() + why.slice(1) + "."]));
  }
  // A land's size once the size shown goes from `was` to `now`. A smaller land stays, unless it would be the larger
  // now, and a larger one is not cut by making the others larger.
  const landSize = (land, was, now) => land < was ? Math.min(land, now) : now > was && land > now ? land : now;
  function viaSize(c, i, key, value) {
    if (key === "drill") {
      if (!(value > 0)) return "A via needs a drill size above 0.";
      if (!(value < smallestLand(i, c.layers))) return "Drill size must be smaller than the smallest land.";
      if (value > i.drill && A().backdrillsOf(i).some(b => b.diameter <= value)) return "Drill size must be smaller than the back-drill.";
      i.drill = value;
    } else {
      if (!(value > (i.drill || 0))) return "Diameter must exceed drill size.";
      for (const row of Object.values(i.padStack || {})) row.diameter = landSize(row.diameter, i.diameter, value);
      i.diameter = value;
    }
    delete i.template;
  }
  function padSize(i, change) {
    // A hole without copper is its own outline.
    if (i.holeOnly && change.drill > 0) change = {...change, w: Math.max(i.w, change.drill), h: Math.max(i.h, change.drill)};
    let next = {...i, ...change};
    if (padRows(i).length) next.padStack = A().clone(i.padStack);
    for (const row of padRows(next)) for (const k of ["w", "h"]) if (k in change && row[k] != null) row[k] = landSize(row[k], i[k], change[k]);
    // A pad whose hole already does not fit takes an edit that makes that no worse, so it can be repaired.
    if (!holeFits(next) && (holeFits(i) || overhang(next) > overhang(i) + 1e-9)) return unplated(next) ? "The hole must fit inside the pad." : "The hole must fit inside the pad, with a ring on every layer.";
    // The hole is judged: padDimensions has no land to cut it down to.
    const {w, h} = next;
    for (const key of /** @type {any[]} */ (["drill", "slotLength", "slotAngle"])) if (key in change) next = {...A().padDimensions({...next, w: Infinity, h: Infinity}, key, change[key]), w, h};
    for (const key of [...Object.keys(change), "padStack", ...globalThis.WafflePCBAppearance.PAD_DIM_FIELDS]) if (Object.hasOwn(next, key)) i[key] = next[key]; else delete i[key];
  }
  // A pad's shape or corner, on every layer that has the one the pad shows.
  function padOutline(i, key, value) {
    const was = i[key] ?? (key === "shape" ? "round" : undefined);
    for (const row of padRows(i)) if (row[key] != null && row[key] === was) row[key] = value;
    i[key] = value;
  }
  function setLayer(c, i, name) {
    const value = c.layers.key(name);
    if (!value) return "The board has no layer “" + name + "”.";
    if (isKeepout(i)) {
      const all = value === "Keepout";
      if (!all && !isCopper(value)) return "A keep-out covers copper layers only.";
      i.layer = value;
      if (all) delete i.keepout; else i.keepout = true;
      delete i.net;
      return;
    }
    if (["track", "pad", "polygon"].includes(i.kind) && !isCopper(value) && !(value === "Multi" && (i.kind === "pad" || i.cutout))) return "The object must stay on a copper layer.";
    if (i.kind === "pad" && i.drill > 0 && value !== "Multi" && (i.layer || "Multi") === "Multi") c.notes.add("The land on the other side is removed; the hole stays");
    // A plane pour takes its new layer's internal plane number, or turns positive off a plane layer.
    if (i.kind === "polygon" && i.powerPlane) setOrDelete(i, "powerPlane", globalThis.WafflePolygonPour?.planeOnLayer(c.doc, i, value, c.defs));
    i.layer = value;
    if (i.keepout) delete i.keepout;
    if (i.kind === "graphic" && !isCopper(value)) delete i.net;
  }
  // Sets one property of one object. Returns why it could not be set.
  function setOne(c, i, key, value) {
    const {doc, defs} = c, sheet = doc.kind === "schematic", part = i.kind === "part";
    if (!sheet) { const why = lacks(i, key); if (why) return why; }
    if (key.startsWith("parameters.")) { i.parameters[key.slice(11)] = value; return; }
    if (key.startsWith("entries.")) { i.entries[key.split(".")[1]].name = value; return; }
    switch (key) {
      case "pose": return poseOf(c, i, value);
      case "side":
        return part && !sheet ? poseOf(c, i, {side: value}) : NOT_HERE;
      case "x": case "y": case "angle": case "mirror": {
        if (key !== "mirror" && !Number.isFinite(value = Number(value))) return "Enter a number.";
        if (key === "angle") value = norm(value);
        if (part || key !== "mirror" && (Number.isFinite(i.x) || i.kind === "blanket")) return poseOf(c, i, {[key]: key === "mirror" ? !!value : value});
        return NOT_HERE;
      }
      case "diameter": return viaSize(c, i, key, value);
      case "drill": return i.kind === "via" ? viaSize(c, i, key, value) : padSize(i, {drill: value});
      case "slotLength": case "slotAngle": return padSize(i, {[key]: value});
      case "size":
        if (i.kind === "via") return viaSize(c, i, "diameter", value);
        // One size for a pad keeps its proportions.
        if (i.kind === "pad") return padSize(i, {w: value, h: Number(((i.h || value) * (value / (i.w || value))).toFixed(6))});
        break;
      case "w": case "h":
        if (i.kind === "pad") return padSize(i, {[key]: value});
        if (!(value > 0)) return "Enter a size above 0.";
        if (i.kind === "sheetsymbol" || i.kind === "harnessconnector") { for (const o of globalThis.WaffleSchObjects.resizeBox(doc, defs, i, key, value)) c.touched?.add(o); return; }
        break;
      case "minLand": raiseLands(i, value); delete i.template; return;
      case "shape": case "roundrectRadiusRatio": if (i.kind === "pad") return padOutline(i, key, value); break;
      case "layer": return part ? setOne(c, i, "side", value) : setLayer(c, i, value);
      case "net": if (sheet && i.kind === "graphic") return NOT_HERE; setOrDelete(i, "net", value); return;
      case "text":
        if (i.role === "frame" && String(value).length > 300) return "A frame holds up to 300 characters.";
        if (i.kind === "netlabel") delete i.autoName;
        break;
      case "direction": if (!([0, 1, 2, 3].includes(value = Number(value)))) return NOT_HERE; break;
      case "polarity": setOrDelete(i, key, +value); return;
      case "tags": { const t = [...new Set(String(value).split(",").map(x => x.trim()).filter(Boolean))]; setOrDelete(i, key, t.length && t); return; }
      case "plated": case "showRef": case "showValue": case "showName": case "border": case "enabled": if (value) delete i[key]; else i[key] = false; return;
      case "note": case "closed": setOrDelete(i, key, !!value); return;
      case "fill": if (i.kind === "graphic") { setOrDelete(i, key, !!value); return; } break;
      case "componentKind": setOrDelete(i, key, value !== "standard" && value); return;
      case "symbol": setOrDelete(i, key, value !== "cross" && value); return;
      case "io": setOrDelete(i, key, !(i.kind === "offsheet" && value === "unspecified") && value); return;
      case "signal": case "netClass": case "diffPair": case "url": case "file": case "harnessType": case "footprintName": setOrDelete(i, key, String(value ?? "").trim()); return;
      case "number": setOrDelete(i, key, value); return;
      case "name": if (i.kind === "polygon") { setOrDelete(i, key, value); return; } break;
    }
    i[key] = value;
  }
  // Designators are set together and judged on the result, so a set of parts can trade names. Every part whose new
  // name would clash keeps its old one. Returns why each of those was refused.
  function setRefs(c, items, valueOf) {
    const was = new Map(items.map(i => [i, {ref: i.ref, link: i.link}])), refused = new Map();
    for (const i of items) i.ref = String(valueOf(i) ?? "").trim();
    for (let clashes = items; clashes.length;) {
      clashes = items.filter(i => {
        if (refused.has(i) || i.ref === was.get(i).ref || i.ref.includes("?")) return false;
        const share = A().canShareDesignator(c.doc, i, i.ref, c.defs);
        if (i.ref && share.ok && share.link) i.link = share.link;
        return !i.ref || !share.ok;
      });
      for (const i of clashes) {
        refused.set(i, i.ref ? "This designator is already in use." : "Enter a designator.");
        i.ref = was.get(i).ref; setOrDelete(i, "link", was.get(i).link);
      }
    }
    return refused;
  }
  /**
   * The one writer of object properties: sets `key` to `value` on `ids` (call inside edit()). Properties, the
   * List, Find and Replace and the MCP commands all come here. Returns {changed, skipped: [{id, reason}],
   * notes: [what else changed]}. "minLand" grows the lands of a via or pad that are smaller. Locked objects are skipped for a
   * property their lock holds (Waffle.locks.holds).
   * o.values: per-object values (Map id → value) that replace `value`. o.touched: a Set that receives every
   * object changed. o.library, o.fields: lists that receive the footprints and board fields a side change changed.
   * o.includeLocked: write locked objects too. "pose" sets {x, y, angle, side, mirror} together. On a sheet the
   * wires of what moves follow, and nothing moves when a net would change (refused, in the result). A lone part without connections that lands
   * on a wire in line goes into it (inserted, in the result); o.split: true lets a connected one cut a wire too,
   * false keeps every wire whole.
   * @returns {{changed: number, skipped: any[], notes: string[], inserted?: any, refused?: boolean}}
   */
  function applyField(doc, project, ids, key, value, defs, o = {}) {
    const s = ids instanceof Set ? ids : new Set(ids), skipped = [], notes = new Set();
    let items = doc.items.filter(i => s.has(i.id));
    defs = defs || new Map(project.library.map(d => [d.id, d]));
    if (key === "locked") {
      for (const i of items) { setOrDelete(i, "locked", !!value); o.touched?.add(i); }
      return {changed: items.length, skipped, notes: []};
    }
    const locked = o.includeLocked || !Waffle.locks.holds(key.split(".")[0]) ? [] : items.filter(isLocked);
    if (locked.length) {
      const reason = Waffle.locks.message(locked);
      for (const i of locked) skipped.push({id: i.id, reason, locked: true});
      items = items.filter(i => !isLocked(i));
    }
    let changed = 0;
    const done = i => { changed++; o.touched?.add(i); };
    const valueOf = i => o.values?.has(i.id) ? o.values.get(i.id) : value;
    const c = {doc, defs, layers: boardLayers(doc, defs), notes, touched: o.touched, moves: [], inserted: null};
    const refused = key === "ref" ? setRefs(c, items, valueOf) : null;
    for (const i of items) {
      const reason = refused ? refused.get(i) : setOne(c, i, key, valueOf(i));
      if (reason) skipped.push({id: i.id, reason}); else done(i);
    }
    if (c.moves.length) for (const [id, reason] of place(c, project, o)) { skipped.push({id, reason}); changed--; }
    return {changed, skipped, notes: [...notes], ...(c.inserted && {inserted: c.inserted}), ...(c.refused && {refused: true})};
  }
  /** Gives objects their poses (Map id → pose, as applyField takes them) for a program: every one of them, or it
   *  throws why: with the id when one object is at fault, and refused when a net would change. Wires stay whole.
   *  Returns the objects changed. */
  function placeAll(doc, project, values, defs) {
    const touched = new Set(), {skipped, refused} = applyField(doc, project, values.keys(), "pose", undefined, defs, {values, touched, includeLocked: true, split: false});
    if (skipped.length) throw Object.assign(Error(skipped[0].reason), {id: refused && values.size > 1 ? null : skipped[0].id, refused});
    return touched;
  }
  /** What a person is told of applyField's result beyond the change itself: "" when every object took the value. */
  function resultText({changed, skipped, notes}) {
    const why = new Map();
    for (const {reason, locked} of skipped) why.set(reason, locked || !changed ? 0 : (why.get(reason) || 0) + 1);
    return [...[...why].map(([reason, n]) => (n ? n + " skipped: " : "") + reason), ...notes].join(" · ");
  }

  // ------------------------------------------------------------------ property edits by a person
  /** Sets one property of `items` as one undo step and says what could not be set. o.doc: the document they are
   *  on (the one on screen when left out). o.values: per-object values, as applyField takes them.
   *  host: the editor's context (install).
   *  @param {{doc?: any, values?: Map<string, any>}} [o] */
  function setField(host, items, key, value, o = {}) {
    const {doc = host.doc(), values} = o;
    const touched = new Set(), library = [], fields = [], widths = key === "width" && new Map(items.map(i => [i, i.width]));
    const said = Waffle.locks.watch();
    let r = null;
    try {
      const done = host.edit(() => {
        r = applyField(doc, host.project(), items.map(i => i.id), key, value, host.defs(), {values, touched, library, fields});
        const flipped = key === "side" || key === "layer" ? [...touched].filter(i => i.kind === "part").map(i => i.id) : [];
        if (flipped.length) for (const i of host.followDesignators(flipped)) touched.add(i);
        if (!r.changed && r.skipped.length) throw Object.assign(Error(resultText(r)), {quiet: true});
      }, undefined, () => [hintOf(doc, [...touched], {library, fields})]);
      if (done === false) return false;
    } catch (e) {
      if (!e.quiet) throw e;
      host.info(e.message); host.inspect?.();
      return false;
    }
    // What was locked stayed while the others took the value.
    const kept = said(r.skipped.filter(s => s.locked).map(s => s.id));
    const text = [kept && r.changed + (r.changed === 1 ? " object changed" : " objects changed") + kept, resultText({...r, skipped: r.skipped.filter(s => !s.locked)})].filter(Boolean).join(" · ");
    if (text) host.info(text);
    if (widths) recordWidths(host, doc, widths);
    return true;
  }
  // A track width a person set, as macro steps: on the selection when that is what changed, else by id.
  function recordWidths(host, doc, before) {
    const groups = new Map(), here = host.doc() === doc, selected = new Set(host.selection());
    for (const [i, width] of before) if (i.kind === "track" && !isKeepout(i) && i.width !== width) {
      if (!groups.has(i.width)) groups.set(i.width, []);
      groups.get(i.width).push(i.id);
    }
    for (const [width, ids] of groups) {
      const whole = here && ids.length === selected.size && ids.every(id => selected.has(id));
      globalThis.WaffleMacros?.recordCurrent("butter.macros.set-track-width", whole ? {width} : {width, ids, ...(here ? {} : {documentId: doc.id})}, {changed: ids.length}, "write");
    }
  }

  // ------------------------------------------------------------------ Find Similar
  let ccMemo = null; // component classes of one Find Similar run (component-classes.js)
  function ccText(doc, i) { const C = globalThis.WaffleComponentClasses; if (!C || i.kind !== "part") return undefined; if (!ccMemo || ccMemo.doc !== doc) ccMemo = {doc, m: C.map(doc, globalThis.WaffleNavHost?.project?.() || null)}; const out = []; for (const [n, s] of ccMemo.m) if (s.has(i.ref)) out.push(n); return out.sort().join(", "); }
  const field = (key, label, get = (item, _doc, _defs) => read(item, key)) => ({key, label, get});
  const layerField = field("layer", "Layer", item => globalThis.WafflePCBAppearance.boardLayer(item));
  const netField = field("net", "Net");
  const lockedField = field("locked", "Locked");
  const otherFields = [layerField, field("width", "Width", item => item.width ?? undefined), netField];
  const similarFields = {
    track: [layerField, field("width", "Width"), netField],
    via: [field("diameter", "Diameter"), field("drill", "Drill"), netField],
    pad: [layerField, field("w", "Width"), field("h", "Height"), field("shape", "Shape", item => item.shape || "round"),
      field("drill", "Drill", item => item.drill ?? ""),
      field("slotLength", "Slot length", item => item.drill > 0 && item.slotLength > item.drill ? item.slotLength : ""),
      field("slotAngle", "Slot angle", item => item.drill > 0 && item.slotLength > item.drill ? norm(item.slotAngle || 0) : ""),
      field("plated", "Plated", item => item.drill > 0 ? item.plated !== false : ""),
      netField],
    part: [
      field("footprint", "Footprint", (item, doc, defs) => Waffle.placedFootprint(defs, item, doc)?.name || ""),
      field("value", "Comment", item => item.value || ""), field("side", "Side"), field("angle", "Rotation"),
      field("prefix", "Designator prefix", item => (item.ref || "").replace(/\d.*$/, "")),
      field("componentClass", "Component class", (item, doc) => ccText(doc, item)),
    ],
    label: [layerField, field("size", "Text height"), field("text", "Text")],
  };
  const fieldsFor = kind => [...(Object.hasOwn(similarFields, kind) ? similarFields[kind] : otherFields), lockedField];
  function projectSimilar(doc, defs, item, fields) {
    ccMemo = null;
    const out = [];
    for (const {key, label, get} of fields) {
      const value = get(item, doc, defs);
      if (value !== undefined) out.push({key, label, value});
    }
    return out;
  }
  function similarProps(doc, defs, item) {
    return [{key: "kind", label: "Object", value: item.kind}, ...projectSimilar(doc, defs, item, fieldsFor(item.kind))];
  }
  /** criteria: {key: "same"|"different"|"any"}. The object kind is always matched. Returns ids. */
  function findSimilar(doc, defs, item, criteria = {}, o = {}) {
    const fields = fieldsFor(item.kind);
    const getters = new Map(fields.map(({key, get}) => [key, get]));
    const match = A().similarProperties(projectSimilar(doc, defs, item, fields), criteria);
    const scope = o.within ? new Set(o.within) : null, ok = o.selectable || (() => true);
    const out = [];
    for (const i of doc.items) {
      if (i.kind !== item.kind || scope && !scope.has(i.id) || !ok(i)) continue;
      if (match(key => getters.get(key)(i, doc, defs))) out.push(i.id);
    }
    return out;
  }

  // ------------------------------------------------------------------ object snap
  const SNAP_KEY = "atrium.snap.v1";
  const SNAP_PREFERENCES = {grid:"pcb.snapGrid", objects:"pcb.snapObjects", radius:"pcb.snapRadius"};
  const snapPrefs = {grid: true, objects: true, radius: 8, pads: true, vias: true, tracks: true, outline: true};
  try { const s = JSON.parse(globalThis.localStorage?.getItem(SNAP_KEY) || "null"); if (s) for (const k of Object.keys(snapPrefs)) if (typeof s[k] === typeof snapPrefs[k]) snapPrefs[k] = s[k]; } catch {}
  // Read saved overrides even when the Preferences page has not loaded yet.
  const preferences = globalThis.WafflePrefs?.changed?.();
  for (const [key, setting] of Object.entries(SNAP_PREFERENCES)) {
    const value = preferences ? preferences[setting] : globalThis.WafflePref?.get(setting);
    if (typeof value === typeof snapPrefs[key]) snapPrefs[key] = snapValue(key, value);
  }
  let snapChanged;
  function snapValue(key, value) {
    return key === "radius" ? Math.max(2, Math.min(40, +value || 8)) : !!value;
  }
  function setSnap(key, value) {
    if (!Object.hasOwn(snapPrefs, key)) return;
    const next = snapValue(key, value);
    if (snapPrefs[key] === next) return;
    snapPrefs[key] = next;
    try { globalThis.localStorage?.setItem(SNAP_KEY, JSON.stringify(snapPrefs)); } catch {}
    snapChanged?.(key);
  }
  function changeSnap(key, value) {
    const next = snapValue(key, value), setting = SNAP_PREFERENCES[key];
    if (setting) globalThis.WafflePref?.set(setting, next);
    // A loaded Preferences module applies the value synchronously. Otherwise apply it here.
    setSnap(key, next);
  }
  /**
   * Nearest hotspot to p within o.radius (mm): pad centres, via centres, track vertices and
   * board-outline vertices. o.query(box) returns candidate items (the canvas spatial index);
   * o.exclude is a Set of ids; o.kinds overrides the preference toggles; o.visible(item) and
   * o.padVisible(part, pad) drop objects on hidden layers or outside the selection filter.
   * Returns {point, kind, id} or null.
   */
  function objectSnap(doc, defs, p, o = {}) {
    const k = o.kinds || snapPrefs, r = o.radius, x = p[0], y = p[1];
    let best = null, d2 = r * r, item = null, shown = 0;
    // An object's visibility is asked only when one of its hotspots is nearer than the best so far
    // (shown: 0 not asked yet, 1 visible, -1 not).
    const consider = (q, kind, id) => {
      const dx = q[0] - x, dy = q[1] - y, d = dx * dx + dy * dy;
      if (!(d < d2)) return;
      if (!shown) shown = !o.visible || o.visible(item) ? 1 : -1;
      if (shown > 0) { d2 = d; best = {point: [q[0], q[1]], kind, id}; }
    };
    const items = o.query ? o.query([x - r, y - r, x + r, y + r]) : doc.items, ex = o.exclude, Aw = A().world;
    for (let n = 0; n < items.length; n++) {
      const i = items[n];
      if (ex && ex.has(i.id)) continue;
      item = i; shown = 0;
      if (i.kind === "via") { if (k.vias) consider([i.x, i.y], "via", i.id); }
      else if (i.kind === "pad") { if (k.pads) consider([i.x, i.y], "pad", i.id); }
      else if (i.kind === "track") { if (k.tracks) for (let m = 0; m < i.points.length; m++) consider(i.points[m], "track", i.id); }
      else if (i.kind === "part" && k.pads) {
        const fp = Waffle.placedFootprint(defs, i, doc); if (!fp) continue;
        if (Math.abs(i.x - x) > r + 60 || Math.abs(i.y - y) > r + 60) continue;
        // The point in the part's own frame (placing is a rotation, after a mirror): a pad farther than the
        // radius along either axis there is farther in the board too, and is not placed.
        const a = (i.angle || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), dx = x - i.x, dy = y - i.y;
        const lx = (dx * c + dy * s) * (i.mirror ? -1 : 1), ly = dy * c - dx * s, reach = r * (1 + 1e-9) + 1e-9;
        for (const pad of fp.pads || []) {
          if (Math.abs(pad.x - lx) > reach || Math.abs(pad.y - ly) > reach) continue;
          if (!o.padVisible || o.padVisible(i, pad)) consider(Aw([pad.x, pad.y], i), "pad", i.id);
        }
      }
    }
    item = null; shown = 1;
    if (k.outline && Array.isArray(doc.outline)) for (const q of doc.outline) consider(q, "outline", null);
    return best;
  }

  // ------------------------------------------------------------------ heads-up display
  /** Text lines for the HUD. s: {pointer, origin, hit, layerName, len, violation}. */
  function hudLines(s) {
    const lines = [], len = s.len || (v => (+v).toFixed(3) + "mm");
    if (s.origin && s.pointer) lines.push("Δx " + len(s.pointer[0] - s.origin[0]) + "   Δy " + len(s.origin[1] - s.pointer[1]) + "   d " + len(Math.hypot(s.pointer[0] - s.origin[0], s.pointer[1] - s.origin[1])));
    const h = s.hit;
    if (h) {
      const name = s.layerName || (x => x);
      const layer = h.kind === "part" ? (isBottom(h) ? "Bottom Layer" : "Top Layer") : h.layer ? name(h.layer) : h.kind === "via" ? "Multi-Layer" : "";
      const what = h.kind === "part" ? h.ref + " · " + (h.value || "") : h.kind === "track" ? "Track " + len(h.width || 0) : h.kind === "via" ? "Via " + len(h.diameter || 0) + " / " + len(h.drill || 0) : h.kind[0].toUpperCase() + h.kind.slice(1);
      lines.push(what + (isLocked(h) ? " · locked" : ""));
      const net = h.net || s.net || "";
      lines.push((net ? "Net " + net : "No net") + (layer ? " · " + layer : ""));
    }
    if (s.violation) lines.push("⚠ " + (s.violation.ruleName || s.violation.type || "Violation") + ": " + String(s.violation.title || "").slice(0, 80));
    return lines;
  }
  function nearestViolation(list, p, tol) {
    let best = null, d = tol;
    for (const v of list || []) { const at = v.at; if (!at) continue; const e = Math.hypot(at[0] - p[0], at[1] - p[1]); if (e <= d) { d = e; best = v; } }
    return best;
  }

  // ------------------------------------------------------------------ after an edit
  /**
   * Run after an edit, inside the same undo step: regenerate mirrored definitions whose
   * original changed, and remove unlocked teardrops left stale by the edit (their track,
   * pad or via was deleted, moved, flipped or changed net or layer). A removed teardrop that
   * remembers its settings (teardropStyle) is made again for the same track and anchor, with
   * the same id, when WaffleTeardrops is loaded (WaffleTeardrops.rebuild). DRC reports locked
   * stale teardrops. Returns {mirrors:[defs], teardrops:[ids removed or rebuilt], rebuilt:[ids],
   * library:[every library definition changed, old and new]}.
   */
  const mirrorsAt = new WeakMap();
  function settle(doc, project, defs, o) {
    const out = {mirrors: [], teardrops: [], rebuilt: [], library: []};
    if (!project?.library) return out;
    const pcb = doc?.kind === "pcb";
    // A mirrored footprint follows its original in the library and the board's count of inner layers. An
    // edit that names objects alone changes neither, on a board whose layers come from its stackup
    // (without one, the count is read from the objects): the mirrors stand as the last settle left them.
    const named = pcb && o && namedBy(o.touched, doc), M = pcb && mirrorsAt.get(doc);
    if (!(named && !named.wide && M && M.project === project && M.library === project.library && M.stackup === doc.stackup)) {
      let fixed = false;
      if (pcb) try { fixed = !!globalThis.WaffleStackup?.stored?.(doc); } catch {}
      out.mirrors = refreshMirrors(project, pcb ? {inner: innerCount(doc, defs), library: out.library} : {library: out.library});
      if (fixed) mirrorsAt.set(doc, {project, library: project.library, stackup: doc.stackup}); else if (pcb) mirrorsAt.delete(doc);
    }
    if (pcb && globalThis.WaffleRules?.staleTeardrops) {
      const lookup = out.mirrors.length || !defs ? new Map(project.library.map(d => [d.id, d])) : defs;
      const gone = new Set(staleDrops(doc, project, lookup, o, out.mirrors.length > 0).filter(t => !t.locked).map(t => t.id)), drops = [];
      if (gone.size) { doc.items = doc.items.filter(i => !gone.has(i.id) || (out.teardrops.push(i.id), i.teardropStyle && drops.push(i), false)); }
      const T = globalThis.WaffleTeardrops;
      let add = [];
      // A rebuild that fails leaves them removed, as before teardrops remembered their settings.
      if (drops.length && T?.rebuild) try { add = T.rebuild(doc, lookup, drops, {project}).add; } catch { add = []; }
      if (add.length) { doc.items.push(...add); out.rebuilt = add.map(i => i.id); }
    }
    if (pcb) out.meanders = globalThis.Waffle?.settleMeanders?.(doc);
    globalThis.WaffleUndoStore?.wrote?.({doc, items: out.teardrops, library: out.library}, project);
    return out;
  }
  // ---- which teardrops an edit can have left stale
  // The teardrops that hang off each object ("=" + the id of teardropTrack and of teardropAnchor's object),
  // and "*" for every teardrop, kept from edit to edit by the change summary (edit-summary.js). recorded()
  // brings it to the journal's position after each recorded change. settle() then checks the teardrops an
  // edit names and those that hang off an object it names, and reads the board only when the edit does not
  // say what it changed.
  let dropTally = null, dropsAt = null;
  const isDrop = i => i?.kind === "graphic" && i.teardrop === true;
  function dropKeys(item, doc, defs, add) {
    if (!isDrop(item)) return;
    add("*");
    if (item.teardropTrack != null) add("=" + item.teardropTrack);
    const a = String(item.teardropAnchor ?? ""), k = a.search(/[@:]/), id = k < 0 ? a : a.slice(0, k);
    if (id) add("=" + id);
  }
  function recorded(doc, project, defs) {
    dropsAt = null;
    const E = globalThis.WaffleEditSummary, U = globalThis.WaffleUndoStore;
    if (doc?.kind !== "pcb" || !E?.tally || !U?.declaredItems) return;
    dropTally ??= E.tally({keys: dropKeys, outside: () => false, members: true});
    const state = dropTally.read(doc, {project, defs}), byId = state.kept && U.documentItems?.(doc, project)?.byId;
    if (byId) dropsAt = {doc, project, seq: state.cursor.seq, members: state.members, byId};
  }
  // The objects of this document an edit names (the hint of WaffleUndoStore.record), or null when it does not
  // say. wide: it names the library or a field too, or nothing at all: a pad or the layer stack may have changed.
  function namedBy(touched, doc) {
    if (!Array.isArray(touched)) return null;
    if (!touched.some(h => h && !h.kind && (h.doc?.items || h.library === true || h.fields))) return {items: touched, wide: !touched.length};
    const items = [];
    let wide = false;
    for (const h of touched) {
      if (!h) continue;
      if (h.library || h.fields) wide = true;
      if (h.doc === doc) for (const i of h.items || []) items.push(i);
    }
    return {items, wide: wide || !items.length};
  }
  function staleDrops(doc, project, lookup, o, wide) {
    const R = globalThis.WaffleRules, U = globalThis.WaffleUndoStore, B = dropsAt, named = o && namedBy(o.touched, doc);
    const all = () => R.staleTeardrops(doc, lookup);
    if (!named || !B || B.doc !== doc || B.project !== project || U.unrecorded?.() || U.recordedChanges?.(doc, null)?.seq !== B.seq) return all();
    // A board that had no teardrop has none to go stale but one the edit names.
    if (!B.members.size && named.items.every(i => i !== null && typeof i === "object" && !isDrop(i))) return [];
    const told = U.declaredItems(doc, named.items);
    if (!told) return all();
    const now = new Map(), check = new Set();
    for (const [item, here, fresh] of told.items) {
      // An object the index has under another id (the edit gave it a new one): its teardrops name the old one.
      if (typeof item.id !== "string" || !fresh && B.byId.get(item.id) !== item) return all();
      if (here) now.set(item.id, item); else if (!now.has(item.id)) now.set(item.id, null);
    }
    const byId = {get: id => now.has(id) ? now.get(id) ?? undefined : B.byId.get(id)};
    if (wide || named.wide) for (const id of B.members.get("*") || []) check.add(id);
    for (const [id, item] of now) {
      for (const t of B.members.get("=" + id) || []) check.add(t);
      if (isDrop(item)) check.add(id);
    }
    const drops = [];
    for (const id of check) { const t = byId.get(id); if (isDrop(t)) drops.push(t); }
    return drops.length ? R.staleTeardrops(doc, lookup, {drops, byId}) : [];
  }
  const plural = (n, w, p = w + "s") => globalThis.WaffleI18n?.plural?.(n, w, p) ?? n + " " + (n === 1 ? w : p);
  function settleText(r) {
    const notes = [];
    if (r.mirrors.length) notes.push(plural(r.mirrors.length, "bottom-side footprint") + " updated to match the library (" + [...new Set(r.mirrors.map(d => d.footprint?.name || d.name))].slice(0, 4).join(", ") + ")");
    const removed = r.teardrops.length - (r.rebuilt?.length || 0);
    if (removed > 0) notes.push(plural(removed, "stale teardrop") + " removed");
    if (r.meanders?.dropped) notes.push(A().lostMeanders(r.meanders.dropped, true).slice(0, -1));
    return notes.join("; ");
  }

  // ------------------------------------------------------------------ editor integration (DOM)
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, click, cls) {
    const b = el("button", text, cls); b.type = "button"; b.onclick = click;
    return /chip/.test(cls) ? b : (globalThis.WaffleUI?.button(b) ?? b);
  }

  function install(ctx) {
    // ctx: doc, defs, project, pcb, view, canvas, stage, selection, primary, select(ids,primary),
    // edit, info, draw, inspect, refreshDefs, unit, len, parseLength, layers, layerName, mode, drag, revision, hit(p), netAt(p)
    let held = null, hud = globalThis.WafflePref?.get("pcb.hud", false) === true, lastPointer = null, origin = null, snapMark = null, overlay = null, overlayCanvas = null;
    let lockCue = null, lockCueTimer = 0, modHeld = false;
    // Ctrl (Cmd on macOS) held suspends object snap everywhere, as it does while dragging.
    const modifiers = e => { modHeld = !!(e.ctrlKey || e.metaKey); };
    for (const type of ["keydown", "keyup", "pointermove", "pointerdown"]) globalThis.addEventListener?.(type, modifiers, true);
    globalThis.addEventListener?.("blur", () => { modHeld = false; });
    const st = {get held() { return held; }, get hud() { return hud; }};

    // ---------- overlay canvas (HUD + snap mark); redrawn alone, never the board
    function ensureOverlay() {
      const stage = ctx.stage(); if (!stage) return null;
      if (!overlayCanvas || overlayCanvas.parentNode !== stage) {
        overlayCanvas?.remove();
        overlayCanvas = el("canvas", null, "pcb-edit-overlay"); overlayCanvas.setAttribute("aria-hidden", "true");
        stage.append(overlayCanvas); overlay = overlayCanvas.getContext("2d");
      }
      return overlay;
    }
    // What the overlay shows is cleared where it was drawn (the snap mark's square and the HUD's box), not over
    // the whole canvas; with nothing drawn and nothing to draw, it is left as it is.
    let drawn = [];
    function paintOverlay() {
      if (!hud && !snapMark && !overlayCanvas) return;
      if (!hud && !snapMark && !drawn.length) return;
      const g = ensureOverlay(); if (!g) return;
      // Where the board's canvas is, as the editor measured it for the frame (the layout is not read here, in
      // the frame's callbacks); read from the page when it was never measured.
      const c = ctx.canvas(), m = ctx.view().measured?.(), dpr = Math.max(1, Math.min(4, globalThis.devicePixelRatio || 1));
      const w = m ? Math.round(m.width) : c.clientWidth, h = m ? Math.round(m.height) : c.clientHeight;
      if (overlayCanvas.width !== Math.round(w * dpr) || overlayCanvas.height !== Math.round(h * dpr)) { overlayCanvas.width = Math.round(w * dpr); overlayCanvas.height = Math.round(h * dpr); overlayCanvas.style.width = w + "px"; overlayCanvas.style.height = h + "px"; drawn = []; }
      const left = (m ? m.left : c.offsetLeft) + "px", top = (m ? m.top : c.offsetTop) + "px";
      if (overlayCanvas.style.left !== left) overlayCanvas.style.left = left;
      if (overlayCanvas.style.top !== top) overlayCanvas.style.top = top;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const r of drawn) g.clearRect(r[0], r[1], r[2], r[3]);
      drawn = [];
      const view = ctx.view();
      if (snapMark) {
        const [x, y] = view.worldToScreen(snapMark.point);
        g.strokeStyle = "#ffd400"; g.lineWidth = 1.5; g.beginPath();
        if (snapMark.kind === "track" || snapMark.kind === "outline") g.rect(x - 5, y - 5, 10, 10); else g.arc(x, y, 6, 0, Math.PI * 2);
        g.moveTo(x - 9, y); g.lineTo(x + 9, y); g.moveTo(x, y - 9); g.lineTo(x, y + 9); g.stroke();
        drawn.push([Math.floor(x) - 12, Math.floor(y) - 12, 25, 25]);
      }
      if (hud && lastPointer && ctx.pcb()) {
        const p = lastPointer, hit = ctx.hit(p), tol = 8 / view.scale();
        const lines = hudLines({pointer: p, origin, hit, len: ctx.len, layerName: ctx.layerName, net: hit?.kind === "part" ? "" : undefined, violation: nearestViolation(violations(), p, tol)});
        if (lines.length) {
          const [sx, sy] = view.worldToScreen(p);
          g.font = "500 11px ui-monospace, Menlo, monospace"; g.textBaseline = "top";
          let bw = 0; for (const l of lines) bw = Math.max(bw, g.measureText(l).width);
          bw += 12; const bh = lines.length * 15 + 8;
          let bx = sx + 18, by = sy + 18; if (bx + bw > w) bx = sx - 18 - bw; if (by + bh > h) by = sy - 18 - bh;
          g.fillStyle = "rgba(20,24,28,.72)"; g.fillRect(bx, by, bw, bh);
          drawn.push([Math.floor(bx) - 2, Math.floor(by) - 2, Math.ceil(bw) + 4, Math.ceil(bh) + 4]);
          lines.forEach((l, n) => { g.fillStyle = l.startsWith("⚠") ? "#ff8c7a" : n === 0 && origin ? "#9fe6ff" : "#e8eef0"; g.fillText(l, bx + 6, by + 5 + n * 15); });
        }
      }
    }
    // The last published findings: Online DRC's, or with it off the last Manual DRC's.
    const violations = () => globalThis.WaffleDRCView?.published?.(ctx.doc().id) || [];

    // ---------- snapping (editor snapAt hook)
    const snapKind = i => i.kind === "via" || i.kind === "pad" || i.kind === "track" || i.kind === "part";
    function snap(p, o = {}) {
      snapMark = null;
      if (!ctx.pcb() || !snapPrefs.objects || modHeld && !o.force) return null;
      const view = ctx.view(), d = ctx.doc(), defs = ctx.defs(), hidden = ctx.hiddenLayers?.();
      // Only what the user can see and select attracts the cursor; only vias, pads, tracks and parts are asked for.
      const selectable = ctx.selector ? ctx.selector() : ctx.selectable;
      const visible = i => (!selectable || selectable(i)) && (!hidden || i.kind === "part" || !i.layer || i.layer === "Multi" || !hidden.has(i.layer));
      const padVisible = hidden?.size ? (part, pad) => { const l = pad.layer || (pad.drill > 0 ? "Multi" : part.layer || "Top"); return l === "Multi" || !hidden.has(l); } : null;
      const hit = objectSnap(d, defs, p, {radius: snapPrefs.radius / view.scale(), exclude: o.exclude, query: b => view.query(d, defs, b, snapKind), visible, padVisible});
      snapMark = hit; return hit ? hit.point : null;
    }

    // ---------- pointer
    // The overlay follows the pointer in the next frame, once for all the moves before it.
    let overlayDue = false;
    function pointerMove(p) {
      lastPointer = p;
      if (overlayDue || !(hud || snapMark || overlayCanvas)) return;
      overlayDue = true;
      (globalThis.requestAnimationFrame || (f => f(0)))(() => { overlayDue = false; paintOverlay(); });
    }
    function pointerDown(p) { origin = p; }

    // ---------- locks
    function lockedAnchor(item) {
      if (!item) return null;
      if (Number.isFinite(item.x) && Number.isFinite(item.y)) return [item.x, item.y];
      if (Array.isArray(item.points) && item.points.length) {
        const a = item.points[0], b = item.points[item.points.length - 1];
        if (a && b && Number.isFinite(a[0]) && Number.isFinite(b[0])) return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      }
      if (Array.isArray(item.a) && Array.isArray(item.b)) return [(item.a[0] + item.b[0]) / 2, (item.a[1] + item.b[1]) / 2];
      return null;
    }
    function lockGlyph() {
      const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
      svg.setAttribute("class", "icon"); svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", "5"); rect.setAttribute("y", "11"); rect.setAttribute("width", "14"); rect.setAttribute("height", "9"); rect.setAttribute("rx", "1.5");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", "M8 11V8a4 4 0 0 1 8 0v3");
      svg.append(rect, path);
      return svg;
    }
    function showLockCue(locked) {
      if (lockCueTimer) { clearTimeout(lockCueTimer); lockCueTimer = 0; }
      lockCue?.remove(); lockCue = null;
      const stage = ctx.stage?.(), v = ctx.view?.();
      if (!stage || typeof document === "undefined") return;
      const pt = lockedAnchor(locked[0]);
      const screen = pt && v?.worldToScreen ? v.worldToScreen(pt) : null;
      const w = stage.clientWidth || 0, h = stage.clientHeight || 0;
      const sx = screen ? Math.max(24, Math.min((w || screen[0] + 24) - 24, screen[0])) : Math.round(w / 2);
      const sy = screen ? Math.max(28, Math.min((h || screen[1] + 16) - 16, screen[1])) : Math.round(h / 2);
      const cue = el("span", null, "ui-overlay-label pcb-lock-cue");
      cue.setAttribute("aria-hidden", "true");
      cue.style.setProperty("--cue-x", Math.round(sx) + "px");
      cue.style.setProperty("--cue-y", Math.round(sy) + "px");
      cue.append(lockGlyph(), el("span", locked.length === 1 ? (locked[0].ref || "Locked") : locked.length + " locked"));
      const M = globalThis.WaffleMotionUI;
      if (!M || M.moves("pointer")) cue.dataset.motion = "shake";
      else if (M.enabled("pointer")) cue.dataset.motion = "fade";
      stage.append(cue);
      lockCue = cue;
      lockCueTimer = setTimeout(() => { if (lockCue === cue) lockCue = null; cue.remove(); lockCueTimer = 0; }, 1100);
    }
    /** @returns {any[]} */
    function itemsOf(ids) {
      // The journal's index of the document finds the selection without reading the item list
      // (it is withheld while an edit is unrecorded).
      const d = ctx.doc(), view = globalThis.WaffleUndoStore?.documentItems?.(d, ctx.project?.()), want = new Set(ids);
      return view ? [...want].map(id => view.byId.get(id)).filter(Boolean) : d.items.filter(i => want.has(i.id));
    }
    // A side or a rotation set on locked parts shows the padlock cue, as turning them on the board does.
    function turnField(items, key, value, o) {
      const locked = key === "side" || key === "angle" ? items.filter(isLocked) : [];
      if (locked.length) showLockCue(locked);
      return setField(ctx, items, key, value, o);
    }
    function guardLocked(ids) {
      const locked = itemsOf(ids).filter(isLocked);
      if (!locked.length) return true;
      showLockCue(locked);
      ctx.info(Waffle.locks.message(locked));
      return false;
    }
    // The objects of `ids` that an edit of them together changes ({items, kept}: Waffle.locks.group), or null, said why.
    // On a board its kept counts the connections the edit opened to the locked ones.
    function unlocked(ids, options) {
      const g = Waffle.locks.group(itemsOf(ids), options);
      if (g.held.length) showLockCue(g.held);
      if (g.refusal) { ctx.info(g.refusal); return null; }
      g.opened = connections(g);
      return g;
    }
    // Counts, when called, how many of the routed connections there are now between `items` and `held` have opened.
    function connections({items, held}) {
      const d = ctx.doc(), defs = ctx.defs(), C = globalThis.WaffleConnectivity;
      if (!ctx.pcb() || !held.length || !C) return () => 0;
      const around = new Set(held.flatMap(i => ctx.view().query(d, defs, A().bounds(A().itemPoints(i, defs.get(i.def), "pcb")))));
      const near = items.filter(i => around.has(i)), free = new Set(near.map(i => i.id));
      if (!near.length) return () => 0;
      const islands = () => C.islands({...d, items: [...held, ...near]}, ctx.defs(), {project: ctx.project(), pours: false});
      const joined = islands().filter(g => g.some(e => free.has(e.id)) && g.some(e => !free.has(e.id))).map(g => g.map(e => e.key));
      return () => {
        if (!joined.length) return 0;
        const at = new Map(islands().flatMap((g, n) => g.map(e => [e.key, n])));
        return joined.reduce((sum, keys) => sum + new Set(keys.map(k => at.get(k))).size - 1, 0);
      };
    }

    // ---------- rotate and flip
    function transformSelection(op) {
      const d = ctx.doc(), mode = ctx.mode(), drag = ctx.drag();
      if (mode === "hand") { hold(op); return; }
      if (mode === "select" && drag) return;   // another gesture holds the pointer
      // The router knows which tracks belong to what is dragged: while it loads, the turn waits for it.
      if (mode === "drag" && drag.reroutePending) {
        ctx.info("Loading…");
        drag.rerouteLoad.then(() => { if (ctx.drag() === drag) transformSelection(op); });
        return;
      }
      const free = unlocked(ctx.selection()); if (!free) return;
      const ids = free.items.map(i => i.id);
      let plan = transformPlan(d, ctx.defs(), ids, op);
      if (plan.problem || !plan.steps.length) { ctx.info(transformText(d, plan)); return; }
      let left = "";
      if (mode === "drag") left = ctx.turnDrag(riders => {
        plan = transformPlan(d, ctx.defs(), ids, {...op, riders});   // from where the drag began
        return hintOf(d, applyTransform(d, ctx.project(), plan, ctx.defs()), plan);
      }, () => transformSelection(op));
      else {
        let changed;
        if (ctx.edit(() => {
          changed = applyTransform(d, ctx.project(), plan, ctx.defs());
          changed.push(...ctx.followDesignators(plan.parts));
        }, undefined, () => [hintOf(d, changed, plan)]) === false) return;
      }
      ctx.info(transformText(d, plan) + free.kept + left);
    }
    // The objects on the cursor are untouched until the click. What R and L did to them is kept as one transform
    // {turn, mirror}, the flip first: shown by pose, applied where they land by commitHeld.
    let posed = null;
    function hold(op) {
      const was = held, {turn, mirror} = held || {turn: 0, mirror: false};
      held = op.mirror ? {turn: norm(-turn), mirror: !mirror} : {turn: norm(turn + op.turn), mirror};
      if (!held.turn && !held.mirror) held = null;
      const {plan} = pose();
      if (plan && (plan.problem || !plan.steps.length)) { held = was; ctx.info(transformText(ctx.doc(), plan)); return; }
      if (op.mirror || plan?.kept.length) ctx.info([op.mirror ? held?.mirror ? flippedText() : "Flipped back." : "", plan ? keptText(plan.kept) : ""].filter(Boolean).join(" "));
      ctx.draw();
    }
    function flippedText() {
      const key = globalThis.WaffleKeymap?.hintFor("flip-side", "pcb", {carrying: true});
      return "Flipped to the other side." + (key ? " Press " + key + " to flip it back." : "");
    }
    // The objects in the hand as they would land: {items, defs, bounds}.
    function pose() {
      const hand = ctx.inHand(), {source, items, defs, about} = hand;
      if (!held) return hand;
      if (posed?.source === source && posed.held === held && posed.base === defs) return posed;
      // On copies: the mirrored definitions a flip would add or bring up to date are the click's to change.
      const doc = {...ctx.doc(), items: items.map(i => ({...i}))}, lookup = new Map(defs), library = [...defs.values()].map(d => ({...d}));
      const plan = transformPlan(doc, defs, items.map(i => i.id), {...held, about});
      applyTransform(doc, {library}, plan, lookup);
      return posed = {source, held, base: defs, items: doc.items, defs: lookup, plan, bounds: A().docBounds({...doc, outline: []}, lookup)};
    }
    // Applies it to the objects as they are placed, inside their edit. Returns the undo journal's hints.
    function commitHeld(ids, about) {
      if (!held) return [];
      const d = ctx.doc(), plan = transformPlan(d, ctx.defs(), ids, {...held, about});
      const hint = hintOf(d, applyTransform(d, ctx.project(), plan, ctx.defs()), plan);
      if (plan.dropped) ctx.info(A().lostMeanders(plan.dropped));
      return [hint];
    }
    // Whether R would turn anything: of what is in the hand, else of the selection.
    function turns() {
      const hand = ctx.mode() === "hand", items = hand ? ctx.inHand().items : ctx.selectedItems(), ids = new Set(items.map(i => i.id));
      return items.some(i => !keptFor(hand && ctx.inHand().about ? {items} : ctx.doc(), ctx.defs(), i, ids, false));
    }
    // keep: a turn that stays in the hand (the next copy of a rubber stamp).
    const reset = (keep = null) => { held = keep; posed = null; snapMark = null; paintOverlay(); };

    let properties;
    const installProperties = ui => properties ??= ui.install(ctx, {el, button, isBottom, LABELS, plural, guardLocked, setField: turnField, changeSnap});
    let requestedDialog = 0;
    function openPropertiesDialog(show) {
      const request = ++requestedDialog, owner = ctx.doc(), selected = ctx.selectionVersion();
      if (globalThis.WafflePCBSelectionInspector) return show(installProperties(globalThis.WafflePCBSelectionInspector));
      return globalThis.WaffleLazy?.need("WafflePCBSelectionInspector").then(ui => {
        if (request === requestedDialog && ctx.doc() === owner && ctx.selectionVersion() === selected) show(installProperties(ui));
      }, e => ctx.info(e.message));
    }
    function addProperties(parent, fill) {
      const render = (ui, target) => {
        fill(installProperties(ui), target);
      };
      if (globalThis.WafflePCBSelectionInspector) render(globalThis.WafflePCBSelectionInspector, parent);
      else globalThis.WaffleLazy?.appendOnLoad("WafflePCBSelectionInspector", parent, render, ctx.info);
    }
    // group(key): the named Properties group (editor.js inspectBody) for rows that belong elsewhere than the object's section.
    function inspectItem(section, item, group) {
      addProperties(section, (ui, target) => ui.inspectItem(target, item, group));
    }
    function inspectMulti(panel, section) {
      addProperties(panel, (ui, target) => ui.inspectMulti(target, section));
      return true;
    }
    // The section is the same node for as long as it would be built the same: Properties is rebuilt after
    // an edit of the selection and on every selection, and the class list alone can be hundreds of options.
    // (The board it was built for is held weakly: a closed board is not kept by the section kept for it.)
    let filterBuilt = null;
    function filterBar(panel) {
      const docKind = ctx.pcb() ? "pcb" : "schematic", kinds = docKind === "pcb" ? KINDS : SCH_KINDS, f = filters[docKind];
      const CC = docKind === "pcb" ? globalThis.WaffleComponentClasses : null;
      const key = JSON.stringify([docKind, f, CC ? [CC.filterValue?.(), CC.names?.(ctx.doc(), ctx.project())] : null, globalThis.WaffleI18n?.locale?.() ?? null]);
      // (Put back as it was, its tooltips stand: tooltip.js does not read it again.)
      if (filterBuilt?.key === key && filterBuilt.doc.deref() === ctx.doc()) { globalThis.WaffleTooltip?.standing?.([filterBuilt.section]); panel.append(filterBuilt.section); return; }
      const changed = () => {
        ctx.pruneSelection?.();
        ctx.inspect();
      };
      const section = el("section", null, "inspect-section pcb-edit-filter-section");
      section.dataset.collapseKey = "Selection Filter";
      const header = el("div", null, "inspect-section-heading");
      const head = el("h3", "Selection filter"), count = kinds.filter(([k]) => f[k]).length;
      if (count < kinds.length) head.append(el("span", " " + count + "/" + kinds.length, "pcb-edit-filter-count"));
      const bar = el("div", null, "pcb-edit-filter"); bar.setAttribute("role", "group"); bar.setAttribute("aria-label", "Selection filter");
      bar.id = "selection-filter";
      for (const [k, label] of kinds) {
        // Click toggles one kind; Alt/Option-click selects only that kind (Altium's "solo").
        const b = button(label, e => {
          if (e?.altKey) for (const [o] of kinds) setFilter(o, o === k, docKind); else setFilter(k, !f[k], docKind);
          changed();
        }, "ui-chip");
        b.dataset.selectionKind = k;
        b.setAttribute("aria-pressed", String(f[k])); b.title = (f[k] ? "Exclude " : "Include ") + label.toLowerCase() + " (Alt-click: only " + label.toLowerCase() + ")";
        bar.append(b);
      }
      // Select all acts on the whole section: a quiet small button on its heading row.
      const all = WaffleUI.nativeButton("Select all", () => {
        if (count === kinds.length) return;
        for (const [k] of kinds) if (!f[k]) setFilter(k, true, docKind);
        changed();
      }, "selection-filter-all", null, {variant: "quiet", size: "sm"});
      all.dataset.selectionKind = "all";
      header.append(head, all);
      section.append(header, bar);
      if (docKind === "pcb") globalThis.WaffleComponentClasses?.filterControl?.(ctx, section, changed);
      panel.append(section);
      filterBuilt = {key, doc: new WeakRef(ctx.doc()), section};
    }

    // After every editor edit (editor.js calls this inside the same undo step).
    // touched: what the edit names, as it will tell the journal (settle then checks only what hangs off it).
    function settleNow(doc = ctx.doc(), touched) {
      let r; try { r = settle(doc, ctx.project(), ctx.defs(), {touched}); } catch { return null; }
      const text = settleText(r);
      // Shown after the edit's own message (which follows the edit synchronously).
      if (text) setTimeout(() => { const prev = document.getElementById("status")?.textContent || ""; ctx.info((/[.!?]$/.test(prev) && !prev.includes(text) ? prev + " " : "") + text + "."); }, 0);
      return r;
    }
    // Before fab outputs, DRC, BOM or 3D export: a mirrored footprint must not be stale.
    function beforeOutput(a) {
      if (!/^(fab|fab-outputs|drc|bom|step|export|connectivity)$/.test(a || "")) return;
      const project = ctx.project(), lib = project?.library || [];
      const stale = lib.filter(m => m.mirrorOf).some(m => { const o = lib.find(d => d.id === m.mirrorOf && !d.mirrorOf); return o && remade(o, m, sigInner(m.mirrorSig) ?? 0); });
      if (!stale) return;
      let r = [];
      const library = [];
      ctx.edit(() => { const d = ctx.doc(); r = refreshMirrors(project, d?.kind === "pcb" ? {inner: innerCount(d, ctx.defs()), library} : {library}); }, undefined, () => [{library}]);
      if (r.length) ctx.info(settleText({mirrors: r, teardrops: []}) + ".");
    }

    // Schematic Find Similar lives in sch-similar.js (lazy; the editor's gate normally loads it first).
    function schSimilar() {
      const host = {...ctx, selectDocument: id => globalThis.WaffleNavHost?.selectDocument?.(id)};
      const S = globalThis.WaffleSchSimilar;
      if (S) { S.open(host); return; }
      const L = globalThis.WaffleLazy;
      if (!L?.need) { ctx.info("Find Similar Objects is unavailable in this build."); return; }
      L.need("WaffleSchSimilar").then(m => m.open(host), e => ctx.info(e.message));
    }

    function syncSnapButton() {
      const K = globalThis.WaffleKeymap, C = globalThis.WaffleNavCommon;
      const b = document.querySelector('[data-action="snap-options"]');
      if (b) C?.statusSnap(b, !!snapPrefs.objects, "Snap options · object snap " + (snapPrefs.objects ? "on" : "off"), K?.hintKey("snap-object", "pcb"));
      document.body?.classList?.toggle?.("pcb-flipped", !!ctx.view()?.flipped?.());
      let badge = document.getElementById("pcb-flip-badge");
      const flipped = ctx.pcb() && !!ctx.view()?.flipped?.();
      if (flipped && !badge) { badge = el("span", "Bottom view", "pcb-flip-badge"); badge.id = "pcb-flip-badge"; document.getElementById("status")?.before(badge); }
      if (badge) {
        badge.hidden = !flipped;
        if (flipped) C?.shortcutTitle(badge, "Board flipped", K?.hintKey("flip-board", "pcb"));
      }
    }

    function act(a) {
      const d = ctx.doc();
      switch (a) {
        case "flip-side": case "rotate-cw": case "rotate-ccw":
          if (!ctx.pcb()) return a === "flip-side";
          transformSelection(a === "flip-side" ? {mirror: true} : {turn: a === "rotate-cw" ? 90 : -90}); return true;
        case "flip-board": {
          if (!ctx.pcb()) return true;
          const v = ctx.view(); if (!v.setFlipped) { ctx.info("This build cannot flip the board."); return true; }
          v.setFlipped(!v.flipped()); ctx.onFlipBoard?.(v.flipped()); syncSnapButton(); ctx.draw();
          const hint = globalThis.WaffleKeymap?.hintFor("flip-board", "pcb");
          ctx.info(v.flipped() ? "Viewing from the bottom (mirrored)." + (hint ? " " + hint + " flips back." : "") : "Viewing from the top.");
          return true;
        }
        case "lock": case "unlock": {
          const plan = lockPlan(d, ctx.selection(), a === "lock");
          if (plan.ids.length) ctx.edit(() => applyLock(ctx.doc(), plan), undefined, plan.ids);
          ctx.info(plural(plan.ids.length, "object") + (a === "lock" ? " locked." : " unlocked.")); return true;
        }
        case "union-create": case "union-break": case "union-add": {
          const plan = unionPlan(d, ctx.selection(), a.slice(6), ctx.primary());
          if (plan.set.length) { if (ctx.edit(() => applyUnion(ctx.doc(), plan), undefined, plan.set.map(([id]) => id)) === false) return true; if (plan.unionId) ctx.select(ctx.doc().items.filter(i => unionOf(i) === plan.unionId).map(i => i.id)); }
          ctx.info(plan.message); return true;
        }
        case "find-similar": if (ctx.pcb()) openPropertiesDialog(ui => ui.findSimilarDialog()); else if (d?.kind === "schematic") schSimilar(); return true;
        case "snap-object": changeSnap("objects", !snapPrefs.objects); ctx.info("Object snap " + (snapPrefs.objects ? "on" : "off") + "."); return true;
        case "snap-options": openPropertiesDialog(ui => ui.snapPopover(document.querySelector('[data-action="snap-options"]'))); return true;
        case "hud": hud = !hud; if (!hud) { overlay && overlayCanvas && overlay.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height); } else paintOverlay(); { const key = globalThis.WaffleKeymap?.hintFor("hud", "pcb"); ctx.info("Heads-up display " + (hud ? "on" : "off") + (key ? " (" + key + ")" : "") + "."); return true; }
        case "teardrops":
          if (globalThis.WaffleTeardrops) WaffleTeardrops.open({...WaffleProjectSession.command(ctx), selection: [...ctx.selection()]});
          else ctx.info("This feature is unavailable in this build.");
          return true;
      }
      return false;
    }
    snapChanged = key => {
      if (key === "objects") {syncSnapButton(); ctx.syncChecks?.();}
    };
    syncSnapButton();
    installedGuardLocked = guardLocked;
    return {act, transform: transformSelection, snap, pointerMove, pointerDown, guardLocked, unlocked, setField: turnField, pose, commitHeld, turns, reset, inspectItem, inspectMulti, filterBar, settle: settleNow, recorded: () => recorded(ctx.doc(), ctx.project(), ctx.defs()), beforeOutput, mates,
      selectable: i => ctx.pcb() ? allows(i, filters.pcb, "pcb") : allows(i, filters.schematic, "schematic"), sync: syncSnapButton, paint: paintOverlay, state: st, snapPrefs};
  }
  let installedGuardLocked = null;
  const guardLocked = ids => installedGuardLocked ? installedGuardLocked(ids) : true;

  return Object.freeze({mirrorLayer, mirrorFootprint, mirrorPad, mirrorShape, counterpart, refreshMirrors, innerCount, definitionOn, transform, transformPlan, placePlan, applyTransform, hintOf, transformText, keptReason: why => KEPT[why][0], flip, settle, recorded,
    isLocked, lockedIn, lockPlan, applyLock, guardLocked, unionPlan, applyUnion, isUnion, unionOf, mates,
    KINDS, SCH_KINDS, kindOf, filter, filters, setFilter, allows, VARIES, FIELDS, sharedFields, applyField, placeAll, putOnSheet, canRotate, raiseLands, resultText, NOT_HERE, setField, ruleCheck,
    similarProps, findSimilar, snapPrefs, setSnap, objectSnap, hudLines, nearestViolation, install});
})();
