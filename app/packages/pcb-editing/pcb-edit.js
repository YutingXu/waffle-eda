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
    return JSON.stringify(p) === JSON.stringify(q);
  };
  /**
   * The definition a part uses on the other side; created in `project.library` when new.
   * A stale mirror (its original changed) is regenerated in place under the same id, so
   * every part using it follows; o.refreshed collects those. o.inner: the board's inner
   * copper layer count (used only by footprints with inner-layer copper). o.library collects
   * every definition the call changed, for the undo journal: one added, one restamped, and
   * both the old and the new object of one regenerated.
   */
  function counterpart(project, def, created, o = {}) {
    const lib = project.library;
    if (def.mirrorOf) {
      const orig = lib.find(d => d.id === def.mirrorOf);
      if (orig) return orig;
    }
    const m = lib.find(d => d.mirrorOf === def.id);
    const inner = o.inner ?? sigInner(m?.mirrorSig) ?? 0, sig = signature(def, inner);
    if (m && m.mirrorSig === sig) return m;
    const fresh = {...clone(def), id: m?.id || A().id(), mirrorOf: def.id, mirrorSig: sig, footprint: mirrorFootprint(def.footprint, inner)};
    if (Array.isArray(def.footprints)) fresh.footprints = def.footprints.map(fp => mirrorFootprint(fp, inner));
    if (m) {
      // A signature from an older build with the same content: just restamp it.
      if (sameMirror(m, fresh)) { m.mirrorSig = sig; o.library?.push(m); return m; }
      lib[lib.indexOf(m)] = fresh; o.refreshed?.push(fresh); o.library?.push(m, fresh);
    } else { lib.push(fresh); created?.push(fresh); o.library?.push(fresh); }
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
  // A plan that puts components on a given side, angle and place. moves: [{id, to: {side, angle, x, y}}].
  function placePlan(doc, defs, moves) {
    const inner = innerCount(doc, defs), byId = new Map(doc.items.map(i => [i.id, i]));
    return {steps: moves.map(({id, to}) => {
      const part = byId.get(id), mirror = isBottom(part) !== (to.side === "Bottom"), angle = part.angle || 0;
      return {id, T: A().boardTransform([part.x, part.y], [to.x, to.y], to.angle + (mirror ? angle : -angle), mirror, inner)};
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
  /**
   * Apply a plan in place (call inside the editor's edit()). Returns the objects changed: those of the plan and
   * the dimensions attached to them. plan.refreshed lists stale mirrored definitions regenerated on the way (other
   * parts on those definitions change with them: report it); plan.library every library definition the flip changed
   * (added, restamped, or regenerated: old and new) and plan.fields the board's fields, for the undo journal;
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
        lookup.set?.(other.id, other); out.def = other.id;
        if (key && Array.isArray(rows?.[key])) { rows[key] = A().pcbMirror.labelRows(rows[key], T.inner); fields.add("pcbDrawing"); }
      }
      for (const k of Object.keys(item)) if (!(k in out)) delete item[k];
      placed.set(id, T); Object.assign(item, out);
    }
    const done = [...placed.keys()].map(id => byId.get(id));
    // A dimension that stays keeps hold of the same points of the objects that turned.
    for (const i of doc.items) if (i.dimension?.refs && !placed.has(i.id) && i.dimension.refs.some(r => r && placed.has(r.id))) {
      i.dimension = {...i.dimension, refs: i.dimension.refs.map(r => r && placed.has(r.id) ? A().transformRef(r, placed.get(r.id)) : r)};
      done.push(i);
    }
    for (const d of refreshed) lookup.set?.(d.id, d);
    const tuned = A().transformMeanders(doc, placed);
    if (tuned) fields.add("lengthTuning");
    Object.assign(plan, {refreshed, library, fields: [...fields], dropped: tuned?.dropped || 0});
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
  const droppedText = ({dropped: n}) => n ? plural(n, "meander") + " can no longer be retuned: some of " + (n === 1 ? "its" : "their") + " tracks stayed." : "";
  // What a plan did, or why it does nothing, for the status bar.
  function transformText(doc, plan) {
    if (plan.problem) return "This board cannot take the flip: " + plan.problem;
    if (!plan.steps.length) return keptText(plan.kept) || (plan.mirror ? "Select objects to flip." : "Select objects to rotate.");
    const n = plan.steps.length, all = plan.parts.length === n, side = all && n && isBottom(doc.items.find(i => i.id === plan.parts[0])) ? "bottom" : "top";
    return [n ? plural(n, all ? "component" : "object") + (!plan.mirror ? " rotated" + (plan.turn % 90 ? " by " + plan.turn + "°." : ".") : all ? " flipped to the " + side + " side." : " flipped.") : "",
      plan.refreshed?.length ? settleText({mirrors: plan.refreshed, teardrops: []}) + "." : "", keptText(plan.kept), droppedText(plan)].filter(Boolean).join(" ");
  }

  // ------------------------------------------------------------------ lock and unions
  const isLocked = i => i?.locked === true;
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
    pad: [["net", "Net", "text"], ["locked", "Locked", "bool"]],
    part: [["value", "Comment", "text"], ["angle", "Rotation (°)", "number"], ["side", "Side", "side"], ["locked", "Locked", "bool"]],
    label: [["size", "Text height", "length"], ["layer", "Layer", "anylayer"], ["locked", "Locked", "bool"]],
    graphic: [["layer", "Layer", "anylayer"], ["width", "Width", "length"], ["net", "Net", "text"], ["locked", "Locked", "bool"]],
    polygon: [["layer", "Layer", "layer"], ["net", "Net", "text"], ["locked", "Locked", "bool"]]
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
  function padSharedDefs(items) {
    const out = [["net", "Net", "text"]];
    if (items.some(i => i.drill > 0)) {
      out.push(["slotLength", "Slot length", "length"]);
      if (items.some(i => i.drill > 0 && i.slotLength > i.drill)) out.push(["slotAngle", "Slot angle (°)", "number"]);
      out.push(["plated", "Plated", "bool"]);
    }
    out.push(["locked", "Locked", "bool"]);
    return out;
  }
  function keepoutSharedDefs(items) {
    const out = [["layer", "Layer", "keepout"]];
    if (items.some(i => !i.fill)) out.push(["width", "Width", "length"]);
    out.push(["locked", "Locked", "bool"]);
    return out;
  }
  function polygonSharedDefs(items) {
    const allCutout = items.every(i => i.cutout);
    const out = [["layer", "Layer", allCutout ? "cutoutlayer" : "layer"]];
    if (!allCutout) out.push(["net", "Net", "text"]);
    out.push(["locked", "Locked", "bool"]);
    return out;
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
    let defs = [];
    if (single) {
      const table = doc?.kind === "schematic" ? SCH_FIELDS : FIELDS;
      defs = allKeepout ? keepoutSharedDefs(items)
        : doc?.kind !== "schematic" && kind === "pad" ? padSharedDefs(items)
        : doc?.kind !== "schematic" && kind === "polygon" ? polygonSharedDefs(items)
        : (table[kind] || [LOCK]);
    } else if (doc?.kind === "schematic" && items.length > 1) {
      // On schematics, also expose common fields shared across every selected kind (e.g. X, Y, Locked).
      const defsList = [...kinds.keys()].map(k => SCH_FIELDS[k] || [LOCK]);
      defs = defsList[0].filter(([key, , type]) => defsList.every(d => d.some(f => f[0] === key && f[2] === type)));
    }
    const fields = defs.map(([key, label, type, options]) => {
      const scope = single && allKeepout && key === "width" ? items.filter(i => !i.fill)
        : single && doc?.kind !== "schematic" && kind === "pad" && (key === "plated" || key === "slotLength") ? items.filter(i => i.drill > 0)
        : single && doc?.kind !== "schematic" && kind === "pad" && key === "slotAngle" ? items.filter(i => i.drill > 0 && i.slotLength > i.drill)
        : single && doc?.kind !== "schematic" && kind === "polygon" && key === "net" ? items.filter(i => !i.cutout)
        : items;
      const first = read(scope[0], key, doc), same = scope.every(i => { const v = read(i, key, doc); return v === first || typeof v === "number" && Math.abs(v - first) < 1e-9; });
      return {key, label, type, ...(options ? {options} : {}), value: same ? first : VARIES};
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
          : [[st?.holeMin, "min", "Via hole", st?.ruleName], [st?.holeMax, "max", "Via hole", st?.ruleName], [(i.diameter || 0) - 2 * ring, "max", "Annular ring", RING]];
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
  /**
   * Set `key` to `value` on every selected object of the shared kind (call inside edit()).
   * o.values: per-object values (from ruleCheck) that replace `value`. o.library: a list that
   * receives the library definitions a side change made or regenerated (mirrored footprints).
   */
  function applyField(doc, project, ids, key, value, defs, o = {}) {
    const s = ids instanceof Set ? ids : new Set(ids), items = doc.items.filter(i => s.has(i.id));
    defs = defs || new Map(project.library.map(d => [d.id, d]));
    let n = 0;
    const base = value;
    if (key === "side") {
      const flipIds = items.filter(i => i.kind === "part" && (isBottom(i) ? "Bottom" : "Top") !== value).map(i => i.id);
      const plan = transformPlan(doc, defs, flipIds, {mirror: true, about: "each"}), flipped = applyTransform(doc, project, plan, defs);
      o.library?.push(...plan.library); for (const i of flipped) o.touched?.add(i);
      return plan.parts.length;
    }
    const WE = doc?.kind === "schematic" && ["angle", "mirror", "x", "y"].includes(key) ? globalThis.WaffleWireEdit : null;
    const beforePolys = WE?.wireSnapshot ? WE.wireSnapshot(doc, defs, items.filter(i => i.kind === "part")) : [];
    const schMoved = [];
    for (const i of items) {
      value = o.values?.has(i.id) ? o.values.get(i.id) : base;
      if (key === "locked") { if (value) i.locked = true; else delete i.locked; n++; continue; }
      if (key === "plated" && i.kind === "pad") { if (!(i.drill > 0)) continue; if (value) delete i.plated; else i.plated = false; n++; continue; }
      if ((key === "slotLength" || key === "slotAngle") && i.kind === "pad") {
        if (!(i.drill > 0)) continue;
        const next = A().padDimensions(i, key, value);
        for (const f of globalThis.WafflePCBAppearance.PAD_DIM_FIELDS) {
          if (Object.hasOwn(next, f)) i[f] = next[f]; else delete i[f];
        }
        n++; continue;
      }
      if (key === "angle" && i.kind === "part") {
        const num = Number(value);
        if (!Number.isFinite(num)) continue;
        const deg = doc?.kind === "schematic" ? norm(Math.round(num / 90) * 90) : norm(num);
        const moved = A().transformPart(doc, i, defs.get(i.def), {angle: deg}, undefined, {defs});
        if (WE) schMoved.push(...moved);
        if (o.touched) for (const obj of moved) o.touched.add(obj);
        n++; continue;
      }
      if (doc?.kind === "schematic") {
        if (key === "angle") {
          const num = Number(value); if (!Number.isFinite(num)) continue;
          const deg = norm(Math.round(num / 90) * 90);
          if (i.kind === "offsheet" && i.schPaint?.offSheet) i.angle = deg + (i.schPaint.direction || 0) * 90;
          else i.angle = deg;
          n++; continue;
        }
        if (key === "direction" && i.kind === "power") {const d = Number(value); if ([0, 1, 2, 3].includes(d)) {i.direction = d; n++;} continue;}
        if (key === "mirror" && i.kind === "part") {
          const moved = A().transformPart(doc, i, defs.get(i.def), {mirror: !!value}, undefined, {defs, avoidPinShorts: true});
          if (!i.mirror) delete i.mirror;
          if (WE) schMoved.push(...moved);
          if (o.touched) for (const obj of moved) o.touched.add(obj);
          n++; continue;
        }
        if (key === "x" || key === "y") {
          if (!Number.isFinite(value)) continue;
          if (i.kind === "part") {
            const moved = A().transformPart(doc, i, defs.get(i.def), {[key]: value}, undefined, {defs});
            if (WE) schMoved.push(...moved);
            if (o.touched) for (const obj of moved) o.touched.add(obj);
          } else if (i.kind === "blanket" && Array.isArray(i.points) && i.points.length >= 3) {
            const dx = key === "x" ? value - (i.x || 0) : 0, dy = key === "y" ? value - (i.y || 0) : 0;
            A().moveItem(i, dx, dy);
          } else if (key in i) i[key] = value;
          n++; continue;
        }
        if ((key === "w" || key === "h") && (i.kind === "sheetsymbol" || i.kind === "harnessconnector")) {
          if (!(value > 0)) continue;
          const affected = globalThis.WaffleSchObjects?.resizeBox?.(doc, defs, i, key, value) || (i[key] = value, [i]);
          if (o.touched) for (const obj of affected) o.touched.add(obj);
          n++; continue;
        }
        if (key === "showRef" || key === "showValue" || key === "showName" || key === "border" || key === "enabled") {
          if (value) delete i[key]; else i[key] = false;
          n++; continue;
        }
        if (key === "note" || key === "closed" || (key === "fill" && i.kind === "graphic")) {
          if (value) i[key] = true; else delete i[key];
          n++; continue;
        }
        if (key === "componentKind" && i.kind === "part") {if (value === "standard") delete i.componentKind; else i.componentKind = value; n++; continue;}
        if (key === "io" && (i.kind === "port" || i.kind === "offsheet")) {if (i.kind === "offsheet" && value === "unspecified") delete i.io; else i.io = value; n++; continue;}
        if (key === "symbol" && i.kind === "noerc") {if (value === "cross") delete i.symbol; else i.symbol = value; n++; continue;}
        if (key === "polarity") {if (!value) delete i.polarity; else i.polarity = +value; n++; continue;}
        if (key === "tags") {const t = [...new Set(String(value).split(",").map(x => x.trim()).filter(Boolean))]; if (t.length) i.tags = t; else delete i.tags; n++; continue;}
        if (["signal", "netClass", "diffPair", "url", "file", "harnessType"].includes(key)) {const s = String(value ?? "").trim(); if (s) i[key] = s; else delete i[key]; n++; continue;}
        if (key === "text" && i.kind === "netlabel" && i.autoName) delete i.autoName;
      }
      if (doc?.kind === "schematic" && key === "net" && i.kind === "graphic") continue;
      if ((key === "diameter" && !(value > (i.drill || 0))) || (key === "drill" && !(value < i.diameter))) continue;
      if (key === "layer" && isKeepout(i)) {
        const all = !value || value === "all" || value === "Keepout" || /^keep-?out/i.test(value);
        i.layer = all ? "Keepout" : value;
        if (all) delete i.keepout; else i.keepout = true;
        delete i.net;
        n++; continue;
      }
      if (key === "width" && isKeepout(i) && i.fill) continue;
      if (key === "net" && i.kind === "polygon" && i.cutout) continue;
      if (key === "net" && !value) { delete i.net; n++; continue; }
      // A plane pour takes its new layer's internal plane number, or turns positive off a plane layer.
      const PP = key === "layer" && i.kind === "polygon" && i.powerPlane ? globalThis.WafflePolygonPour : null;
      if (PP) { const plane = PP.planeOnLayer(doc, i, value, defs); if (plane) i.powerPlane = plane; else delete i.powerPlane; }
      i[key] = value; n++;
    }
    if (WE?.finish && (schMoved.length || beforePolys.length)) {
      const wired = WE.finish(doc, defs, schMoved, {allowSplit: s.size === 1, beforePolys});
      if (o.touched) for (const obj of wired) o.touched.add(obj);
    }
    return n;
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
    if (pcb) globalThis.Waffle?.pruneOrphanMeanders?.(doc);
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
    function lockedItemLabel(item) {
      if (!item) return "Object";
      if (item.ref) return item.ref;
      if (item.kind === "via") return item.net ? item.net + " via" : "Via";
      const k = item.kind ? item.kind[0].toUpperCase() + item.kind.slice(1) : "Object";
      return item.net ? k + " (" + item.net + ")" : k;
    }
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
    function guardLocked(ids) {
      // The journal's index of the document finds the selection without reading the item list
      // (it is withheld while an edit is unrecorded).
      const d = ctx.doc(), view = globalThis.WaffleUndoStore?.documentItems?.(d, ctx.project?.());
      const locked = view ? [...new Set(ids)].map(id => view.byId.get(id)).filter(isLocked) : lockedIn(d, ids);
      if (!locked.length) return true;
      showLockCue(locked);
      const msg = locked.length === 1 ?
        lockedItemLabel(locked[0]) + " is locked — unlock in Inspector" :
        plural(locked.length, "object") + " are locked — unlock in Inspector";
      ctx.info(msg);
      return false;
    }

    // ---------- rotate and flip
    function transformSelection(op) {
      const d = ctx.doc(), mode = ctx.mode(), ids = ctx.selection(), drag = ctx.drag();
      if (mode === "hand") { hold(op); return; }
      if (mode === "select" && drag) return;   // another gesture holds the pointer
      // The router knows which tracks belong to what is dragged: while it loads, the turn waits for it.
      if (mode === "drag" && drag.reroutePending) {
        ctx.info("Loading…");
        drag.rerouteLoad.then(() => { if (ctx.drag() === drag && !drag.finishing) transformSelection(op); });
        return;
      }
      let plan = transformPlan(d, ctx.defs(), ids, op);
      if (plan.problem || !plan.steps.length) { ctx.info(transformText(d, plan)); return; }
      if (!guardLocked(ids)) return;
      let left = "";
      if (mode === "drag") left = ctx.turnDrag(riders => {
        plan = transformPlan(d, ctx.defs(), ids, {...op, riders});   // from where the drag began
        return hintOf(d, applyTransform(d, ctx.project(), plan, ctx.defs()), plan);
      });
      else {
        let changed;
        ctx.edit(() => {
          changed = applyTransform(d, ctx.project(), plan, ctx.defs());
          changed.push(...ctx.followDesignators(plan.parts));
        }, undefined, () => [hintOf(d, changed, plan)]);
      }
      ctx.info(transformText(d, plan) + left);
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
      if (plan.dropped) ctx.info(droppedText(plan));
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
    const installProperties = ui => properties ??= ui.install(ctx, {el, button, isBottom, LABELS, plural, guardLocked, changeSnap});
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
      const stale = lib.filter(m => m.mirrorOf).some(m => { const o = lib.find(d => d.id === m.mirrorOf && !d.mirrorOf); return o && signature(o, sigInner(m.mirrorSig) ?? 0) !== m.mirrorSig; });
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
          if (plan.set.length) { ctx.edit(() => applyUnion(ctx.doc(), plan), undefined, plan.set.map(([id]) => id)); if (plan.unionId) ctx.select(ctx.doc().items.filter(i => unionOf(i) === plan.unionId).map(i => i.id)); }
          ctx.info(plan.message); return true;
        }
        case "find-similar": if (ctx.pcb()) openPropertiesDialog(ui => ui.findSimilarDialog()); else if (d?.kind === "schematic") schSimilar(); return true;
        case "snap-object": changeSnap("objects", !snapPrefs.objects); ctx.info("Object snap " + (snapPrefs.objects ? "on" : "off") + "."); return true;
        case "snap-options": openPropertiesDialog(ui => ui.snapPopover(document.querySelector('[data-action="snap-options"]'))); return true;
        case "hud": hud = !hud; if (!hud) { overlay && overlayCanvas && overlay.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height); } else paintOverlay(); { const key = globalThis.WaffleKeymap?.hintFor("hud", "pcb"); ctx.info("Heads-up display " + (hud ? "on" : "off") + (key ? " (" + key + ")" : "") + "."); return true; }
        case "teardrops": if (globalThis.WaffleTeardrops) WaffleTeardrops.open({doc: ctx.doc(), defs: ctx.defs(), project: ctx.project(), selection: [...ctx.selection()], edit: ctx.edit, info: ctx.info}); else ctx.info("This feature is unavailable in this build."); return true;
      }
      return false;
    }
    snapChanged = key => {
      if (key === "objects") {syncSnapButton(); ctx.syncChecks?.();}
    };
    syncSnapButton();
    installedGuardLocked = guardLocked;
    return {act, snap, pointerMove, pointerDown, guardLocked, pose, commitHeld, turns, reset, inspectItem, inspectMulti, filterBar, settle: settleNow, recorded: () => recorded(ctx.doc(), ctx.project(), ctx.defs()), beforeOutput, mates,
      selectable: i => ctx.pcb() ? allows(i, filters.pcb, "pcb") : allows(i, filters.schematic, "schematic"), sync: syncSnapButton, paint: paintOverlay, state: st, snapPrefs};
  }
  let installedGuardLocked = null;
  const guardLocked = ids => installedGuardLocked ? installedGuardLocked(ids) : true;

  return Object.freeze({mirrorLayer, mirrorFootprint, mirrorPad, mirrorShape, counterpart, refreshMirrors, innerCount, definitionOn, transform, transformPlan, placePlan, applyTransform, hintOf, transformText, keptReason: why => KEPT[why][0], flip, settle, recorded,
    isLocked, lockedIn, lockPlan, applyLock, guardLocked, unionPlan, applyUnion, isUnion, unionOf, mates,
    KINDS, SCH_KINDS, kindOf, filter, filters, setFilter, allows, VARIES, FIELDS, sharedFields, applyField, ruleCheck,
    similarProps, findSimilar, snapPrefs, setSnap, objectSnap, hudLines, nearestViolation, install});
})();
