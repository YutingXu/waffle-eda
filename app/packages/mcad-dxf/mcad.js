"use strict";
if (typeof require === "function") {
  if (!globalThis.WaffleStackup) require("../pcb-stackup/stackup.js");
  if (!globalThis.WaffleViaStack) require("../pcb-stackup/viastack.js");
  if (!globalThis.WaffleGeometryMaterial) require("../../kernel/geometry/geometry-material.js");
  if (!globalThis.WaffleSHA256) require("../../shared/encoding-crypto/sha256.js");
  if (!globalThis.WaffleSTEP) require("./step-export.js");
}
// ECAD-MCAD exchange core (docs/mcad.md): the board as MCAD sees it, the IDX
// identity map, the inbox of incoming proposals and how an accepted proposal changes the board.
// DOM-free; the formats live in mcad-idx.js (IDX / EDMD), mcad-idf.js (IDF 3.0) and mcad-step.js
// (enclosure STEP, board outline from STEP); the panel and menu actions in mcad-panel.js.
//
// Stored on the board (format 1.3+, optional): doc.mcad =
//   {version: 1,
//    ids:      {waffleKey: {s: systemScope, n: number, i?}}   objects MCAD created, keyed to the Waffle object. An area of
//              several shapes is several items here with one identifier; i is the place of each, 0 the one that names them all
//    baseline: {seq, at, variant, pinHoles?, vias?, thickness, objects: {key: hash}, versions: {key: n}, added?: {key: n}, below: [key], turned?: [key], board?}
//              the last baseline or change set sent; versions also holds the last one of removed objects, added the one an object
//              went out with as new; below: the components whose outline went out as they lie on the bottom, turned those whose
//              last version changed that; board: the number the board has in it (else "board")
//    inbox:    [proposal]                                 incoming proposals and their decisions
//    received: [{batch, file, kind, source, at, count}]   incoming files (one row each)
//    enclosure: {name, digest, bytes, offset:[x,y,z], rz, gap, text?}  the reference enclosure (text when small)}
// Keys: a part, free pad (hole) or keep-out is keyed by its item id; footprint holes by
// "<part id>/<pad number>" ("#2", "#3" … appended when a number repeats); the board by "board"; bend lines by "bend:<id>", the regions of a
// rigid-flex board by "region:<id>" and its stiffeners by "stiffener:<id>". An object's IDX
// identifier is {SystemScope "ATRIUM", Number key} unless MCAD created it (ids).
// An area on the board: mcadKind (component, route, via, keepin, other), mcadType (the file's own type where Waffle has no kind
// for it: it is kept and sent back, and blocks nothing) and mcadZ [z0, z1], its heights from the board's surface outwards
// (z1 null: no limit). A component keep-out [h, null] bars parts taller than h.
//
// A proposal: {id, batch, source ("idx"|"idf"|"step"|"enclosure"), kind, key, ident, label,
//   before, after, status ("pending"|"accepted"|"rejected"), comment?, answered? (its decision was exported)}
// kinds: place (move / rotate / flip a component), outline (board outline and cutouts),
//   hole-add, hole-change, hole-remove, keepout-add, keepout-change, keepout-remove, info.
//
//   WaffleMCAD.snapshot(project, doc, opts)        -> the MCAD view of the board (see snapshot())
//   WaffleMCAD.compare(project, doc, design)       -> [proposal] (a design is what a reader returns)
//   WaffleMCAD.receive(project, doc, design, meta) -> {batch, proposals} stored in doc.mcad.inbox
//   WaffleMCAD.accept(project, doc, id) / reject(project, doc, id, comment)   (call inside edit())
//   WaffleMCAD.acceptAll(project, doc, ids, report, bulk) -> {results, accepted}, one placement for all (call inside edit())
//   WaffleMCAD.apply(project, doc, proposal)       -> what changed (no status change)
//   WaffleMCAD.affected(project, doc, proposals)   -> for each, the nets its place touches ({nets, near}) or null
//   WaffleMCAD.preview(project, doc, ids)          -> a copy of the project with those proposals applied
//   WaffleMCAD.status(project, doc)                -> counts for the panel and MCP mcad_status
//   WaffleMCAD.changedHere(project, doc)           -> ids of the pending proposals whose object was edited since the import
globalThis.WaffleMCAD = (() => {
  const G = globalThis, VERSION = 1, SCOPE = "ATRIUM", EPS = 1e-4, ANG = 1e-3;
  const MAX_INBOX = 20000, MAX_IDS = 200000;
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const r4 = v => Math.round(v * 1e4) / 1e4;
  const norm = a => { const x = ((a % 360) + 360) % 360; return Math.abs(x - 360) < 1e-9 ? 0 : r4(x); };
  const angDiff = (a, b) => { const d = Math.abs(norm(a) - norm(b)); return Math.min(d, 360 - d); };
  const A = () => G.Waffle, BS = () => G.WaffleBoardShape;
  const KINDS = ["place", "outline", "hole-add", "hole-change", "hole-remove", "keepout-add", "keepout-change", "keepout-remove", "info"];

  // ---------------------------------------------------------------- store
  function validate(m, invalid = () => { throw Error("Invalid MCAD data on the board."); }) {
    if (!obj(m) || m.version !== VERSION) invalid();
    if (m.ids != null && (!obj(m.ids) || Object.keys(m.ids).length > MAX_IDS || !Object.values(m.ids).every(v => obj(v) && typeof v.s === "string" && typeof v.n === "string"))) invalid();
    if (m.baseline != null && (!obj(m.baseline) || !obj(m.baseline.objects) || !Number.isInteger(m.baseline.seq) || (m.baseline.variant != null && typeof m.baseline.variant !== "string"))) invalid();
    if (m.inbox != null && (!Array.isArray(m.inbox) || m.inbox.length > MAX_INBOX || !m.inbox.every(p => obj(p) && typeof p.id === "string" && KINDS.includes(p.kind)))) invalid();
    if (m.received != null && (!Array.isArray(m.received) || m.received.length > 1000)) invalid();
    if (m.enclosure != null && (!obj(m.enclosure) || typeof m.enclosure.name !== "string")) invalid();
    return m;
  }
  const store = doc => { if (!obj(doc.mcad)) doc.mcad = {version: VERSION}; return doc.mcad; };
  const peek = doc => obj(doc?.mcad) ? doc.mcad : null;
  /** The STEP file of the saved enclosure with this digest among the files of an import (its provenance), or undefined. */
  const enclosureFile = ({enclosure, files}, digest) => enclosure?.digest === digest ? files?.find(f => (f.path || f.name) === enclosure.file) : undefined;
  function identOf(doc, key) { const m = peek(doc), v = m?.ids?.[key]; return v ? {scope: v.s, number: v.n} : {scope: SCOPE, number: key === "board" && m?.baseline?.board || key}; }
  const identKey = (scope, number) => scope + "\0" + number;
  function keyOf(doc, ident, snap) {
    if (!ident?.number) return null;
    const own = (ident.scope || SCOPE) === SCOPE && (ident.number === doc.id ? "board" : ident.number);
    if (own && snap.index.has(own)) return own;
    const k = idKeys(doc, snap).get(identKey(ident.scope || "", ident.number));
    return k != null && snap.index.has(k) ? k : null;
  }
  // The key an identifier stands for, on the board or not.
  function keyFor(doc, ident, snap = {}) { return (ident.scope || SCOPE) === SCOPE ? ident.number === doc.id ? "board" : ident.number : idKeys(doc, snap).get(identKey(ident.scope, ident.number)); }
  // The board's keys by MCAD's identifiers.
  function idKeys(doc, snap) {
    if (!snap.idents) {
      snap.idents = new Map();
      for (const [k, v] of Object.entries(peek(doc)?.ids || {})) if (v.i === 0 || !snap.idents.has(identKey(v.s, v.n))) snap.idents.set(identKey(v.s, v.n), k);
    }
    return snap.idents;
  }
  function remember(doc, key, ident) {
    if (!ident?.number || (ident.scope || SCOPE) === SCOPE && ident.number === key) return;
    (store(doc).ids ||= {})[key] = {s: ident.scope || "", n: ident.number};
  }

  // Identifiers of which nothing is left on the board, with the keys they had. What takes one up again (key) takes their
  // place in the record: MCAD has it, so it is neither to be removed there nor new.
  function goneIdents(doc, batch = null) {
    const m = peek(doc), items = batch ? batch.items : new Set(doc.items.map(i => i.id)), here = new Set(), gone = new Map(), of = ({s, n}) => identKey(s, n);
    for (const [k, v] of Object.entries(m?.ids || {})) if (items.has(k)) here.add(of(v)); else if (gone.has(of(v))) gone.get(of(v)).push(k); else gone.set(of(v), [k]);
    return (key, ident) => {
      const id = identKey(ident?.scope || "", ident?.number), base = m?.baseline;
      if (!here.has(id)) for (const k of gone.get(id) || []) {
        const v = m.ids[k];
        delete m.ids[k];
        if (v?.i != null) batch?.delAreaIds(v.s, v.n);
        if (base?.versions?.[k] != null) base.versions[key] = Math.max(base.versions[k], base.versions[key] || 1);
        for (const kept of [base?.objects, base?.versions, base?.added]) if (kept) delete kept[k];
      }
      gone.delete(id);
    };
  }

  // ---------------------------------------------------------------- the board as MCAD sees it
  const keepoutOf = i => i.kind === "graphic" && WaffleLayers.isKeepout(i) && Array.isArray(i.points) && i.points.length >= 3 && (i.fill || i.closed || i.mcadKind);
  const COPPER = l => WaffleLayers.index(l) >= 0, COPPER_KIND = new Set(["route", "via"]);
  function keepoutView(i) {
    const [z0, z1] = Array.isArray(i.mcadZ) && i.mcadZ.length === 2 && fin(i.mcadZ[0]) && (i.mcadZ[1] == null || fin(i.mcadZ[1])) ? i.mcadZ : [0, null];
    return {kind: keepoutKind(i), layer: i.layer, points: i.points.map(p => [r4(p[0]), r4(p[1])]), z0: r4(z0), z1: z1 == null ? null : r4(z1), ...(typeof i.mcadType === "string" && {type: i.mcadType})};
  }
  // The items of one of MCAD's areas in their order, by the key that names it.
  function areaItems(doc, key) {
    const ids = peek(doc)?.ids || {}, v = ids[key];
    if (v?.i == null) return [key];
    return Object.keys(ids).filter(k => ids[k].s === v.s && ids[k].n === v.n).sort((a, b) => ids[a].i - ids[b].i);
  }
  // The board's areas. Those that are one object in MCAD are one here too (areas: each of them), unless single is set.
  function keepoutsOf(doc, single) {
    const ids = !single && peek(doc)?.ids || {}, first = new Map(), groups = new Map(), out = [];
    for (const [k, v] of Object.entries(ids)) if (v.i === 0) first.set(identKey(v.s, v.n), k);
    for (const i of doc.items || []) if (keepoutOf(i)) {
      const v = ids[i.id], view = {key: i.id, id: i.id, ...keepoutView(i)}, key = v?.i != null && first.get(identKey(v.s, v.n));
      if (!key) { out.push(view); continue; }
      if (!groups.has(key)) { groups.set(key, {idx: out.length, list: []}); out.push(null); }
      groups.get(key).list.push({n: v.i, view});
    }
    for (const [key, {idx, list}] of groups) {
      const views = list.sort((a, b) => a.n - b.n).map(v => v.view);
      out[idx] = {...views[0], key, ...(views.length > 1 && {areas: views.map(({points, z0, z1}) => ({points, z0, z1}))})};
    }
    return out;
  }
  const areasOf = k => k.areas || [k];
  const areaState = ({points, kind, z0, z1, layer, type, areas}) => ({points, kind, z0, z1, layer, ...(type && {type}), ...(areas && {areas})});
  // Heights of an area in an IDX file, from the board's surface outwards. It states them so itself, those below the board as
  // negative; one with a zOffset counts from the bottom of the board, as a component does. An area without depth has no height
  // to keep to. thickness: the file's board.
  function areaHeights({z0, z1, offset}, thickness) {
    if (z1 != null && z1 <= z0) return {z0: 0, z1: null};
    const bottom = (lo, hi) => ({z0: r4(-hi) || 0, z1: lo <= -999 ? null : r4(-lo), side: "Bottom"}), at = offset || 0, lo = z0 + at, hi = z1 == null ? Infinity : z1 + at, over = v => v === Infinity ? null : r4(v);
    if (hi <= EPS && lo < -EPS) return bottom(z0 <= -999 ? z0 : lo, hi);
    if (offset == null) return {z0: r4(Math.max(0, lo)), z1: over(hi)};
    if (lo >= thickness - 0.01) return {z0: r4(Math.max(0, lo - thickness)), z1: over(hi - thickness), side: "Top"};
    if (hi <= thickness + 0.01) return {z0: 0, z1: null};
    return lo >= -EPS ? {z0: 0, z1: over(hi - thickness), side: "Top"} : {z0: 0, z1: z0 <= -999 ? null : over(Math.max(-lo, hi - thickness))};
  }
  const heightsText = ({z0, z1}) => z1 == null ? z0 ? [" from ", length(z0), " up"] : "" : z0 ? [" from ", bare(z0), " to ", length(z1)] : [" up to ", length(z1)];
  const AREA_NAME = {KEEPOUT_AREA_TESTPOINT: "Keep-out (test points)", KEEPOUT_AREA_THERMAL: "Keep-out (thermal)", KEEPIN_AREA_ROUTE: "Keep-in (route)", KEEPIN_AREA_VIA: "Keep-in (via)",
    KEEPIN_AREA_TESTPOINT: "Keep-in (test points)", KEEPIN_AREA_THERMAL: "Keep-in (thermal)", KEEPIN_AREA_OTHER: "Keep-in (other)"};
  // What an accepted MCAD area keeps out of the copper. A component keep-out or keep-in bounds bodies, not copper;
  // a route or unspecified one blocks everything, as a keep-out without restrictions does. One of a type of its own blocks nothing.
  function restrict(item, kind, type) {
    const bits = type || kind === "component" || kind === "keepin" ? 0 : kind === "via" ? A().keepoutBits.via : null;
    if (bits == null) delete item.keepoutRestrictions; else item.keepoutRestrictions = bits;
  }
  function keepoutKind(i) {
    if (["component", "route", "via", "keepin", "other"].includes(i.mcadKind)) return i.mcadKind;
    return i.keepout === true && COPPER(i.layer) ? "route" : "component";
  }
  function normSlot(slot) {
    if (!Array.isArray(slot) || slot.length !== 2) return null;
    const p = [r4(slot[0][0]), r4(slot[0][1])], q = [r4(slot[1][0]), r4(slot[1][1])];
    if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= EPS) return null;
    return p[0] < q[0] - 1e-6 || Math.abs(p[0] - q[0]) <= 1e-6 && p[1] <= q[1] ? [p, q] : [q, p];
  }
  function sameSlot(a, b, tol = EPS) {
    const sa = normSlot(a), sb = normSlot(b);
    if (!sa && !sb) return true;
    if (!sa || !sb) return false;
    return Math.hypot(sa[0][0] - sb[0][0], sa[0][1] - sb[0][1]) <= tol && Math.hypot(sa[1][0] - sb[1][0], sa[1][1] - sb[1][1]) <= tol
      || Math.hypot(sa[0][0] - sb[1][0], sa[0][1] - sb[1][1]) <= tol && Math.hypot(sa[1][0] - sb[0][0], sa[1][1] - sb[0][1]) <= tol;
  }
  function slotMetrics(d, slot) {
    const [a, b] = normSlot(slot);
    return {length: r4(Math.hypot(b[0] - a[0], b[1] - a[1]) + d), angle: norm(Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI)};
  }
  function holePayload(h) {
    const slot = normSlot(h.slot);
    return {x: r4(h.x), y: r4(h.y), d: r4(h.d), plated: !!h.plated, ...(slot && {slot})};
  }
  // A proposal says its lengths as parts (Waffle.units), as its board keeps them in mm for whoever reads it.
  const length = v => A().units.length(v, 3), bare = v => A().units.length(v, 3, "#"), where = (x, y) => [bare(x), ", ", bare(y)];
  function holeDesc(h) {
    const slot = normSlot(h.slot);
    return slot ? ["slot ", bare(h.d), "x", length(slotMetrics(h.d, slot).length)] : ["Ø", length(h.d)];
  }
  function holeOf(pad, parent, datum) {
    const M = G.WaffleGeometryMaterial;
    let hit;
    M.visitPad(pad, parent, [...datum.copper.keys()], datum.copper, [], null, (member, bore, {at, endpoints}) => {
      const slot = endpoints && normSlot(endpoints);
      if (bore.operation === "primary") hit = {x: r4(at[0]), y: r4(at[1]), d: r4(bore.cutter.diameter), plated: bore.plated,
        ...(slot && {slot})};
    }, () => {});
    return hit;
  }
  // A slotted hole (slot: its drill centreline [a, b], Y down) has no IDF 3.0 or IDX primitive: it is
  // written as its outline, a stadium of width d, as board-shape segments counter-clockwise from the top.
  function slotContour(a, b, d) {
    const B = BS(), r = d / 2, t = B.angleOf(a, b), at = (c, k) => B.pointAt(c, r, k);
    return [B.line(at(a, t - 90), at(b, t - 90)), B.arc(b, r, t - 90, t + 90, true), B.line(at(b, t + 90), at(a, t + 90)), B.arc(a, r, t + 90, t + 270, true)];
  }
  const holeContour = h => h.slot ? slotContour(h.slot[0], h.slot[1], h.d) : [BS().arc([h.x, h.y], h.d / 2, 0, 360, true)];
  const holeRing = h => BS().flattenContour(holeContour(h), .005);
  const footprintModel = def => def?.model3d || def?.footprint?.model3d;
  // The outline of the body the 3D view makes from a footprint, in the component's own frame.
  function footprintOutline(def, mirror) {
    const S = G.WaffleSTEP, doc = {id: "x", kind: "pcb", name: "x", grid: 1, outline: [[-1, -1], [1, -1], [1, 1], [-1, 1]], items: [{id: "q", kind: "part", def: def.id, ref: "", value: "", x: 0, y: 0, angle: 0, mirror}], notes: []};
    try {
      const library = [{...def, model3d: undefined, footprint: {...def.footprint, bodies3d: undefined, model3d: undefined}}];
      const f = S.flattenLoop(S.model({name: "p", documents: [doc], library}, "x", {holes: false, models: false, estimates: true}).parts[0].body.loops[0], 0.02), out = [];
      for (let i = 0; i < f.length; i += 2) out.push([r4(f[i]), r4(-f[i + 1])]);
      if (out.length > 2) return out;
    } catch { /* silent: probe (a footprint nothing can be drawn from has the box below) */ }
    return [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  }
  // A STEP model's box as placed, seen from its side of the board: {rings, maxZ}. Its Y points up, and down for one seen from below.
  function placedBox(box, bottom, {offset, rotation, scale}, at = {x: 0, y: 0, angle: 0}) {
    const T = G.WaffleGeometry.affine3D, {matrix} = T.pose(offset, rotation, scale), corners = [];
    for (const x of [box[0], box[3]]) for (const y of [box[1], box[4]]) for (const z of [box[2], box[5]]) { const p = T.point(matrix, [x, y, z]); corners.push(A().world([p[0], bottom ? p[1] : -p[1]], at)); }
    return {rings: [G.WaffleGeometry.convexHull(corners)], maxZ: T.bounds(matrix, box)[5]};
  }
  // Which STEP file a catalogue's asset or a part's model has: its SHA-256, by which a saved project names it, so that it is the
  // same before and after a save. Null without a file.
  const fileIds = new WeakMap();
  function fileId(holder) {
    const link = holder.link || G.WafflePartBody.linkOf(holder);
    if (link) return link; // the same whether its folder has been read or not
    const content = holder.zlib || holder.stepText, held = fileIds.get(holder), S = G.WaffleSHA256;
    if (holder.model?.sha256 || !content) return holder.model?.sha256 || null;
    if (held?.content === content) return held.id;
    let id;
    try { id = holder.zlib ? S.bytes(G.WaffleZip.stepBytes(holder)) : S.text(content); } catch { id = digest(content); } // silent: probe. Bytes that cannot be unpacked are told apart as they are.
    fileIds.set(holder, {content, id});
    return id;
  }
  // The one body IDX and IDF have for a component, as the board shows it from its own side: {outline (its own frame, Y down), height
  // (over the board), source ("body", "model" or "generated")}. Several 3D bodies give the outline around them all. Their stored
  // outlines and heights stand for STEP bodies, so that the status of a board does not wait for every model file; one with the
  // 10 mil Altium stores for a height nobody measured is read. stored: what the board has of a component whose shape is in a file,
  // with the file's identity (fileId), for the record of what was sent, as the file may not be loaded; unread: it was not.
  // own: the board item; source: its bodySource, files: the catalogues of the board (part-body.js).
  // generated(): the outline of a body made from the footprint.
  function partBody(own, source, project, files, generated) {
    const {item, mDef, records, owners, models} = source, S = G.WaffleSTEP, P = G.WafflePartBody, M = A().pcbMirror, bottom = own.layer === "Bottom", round = P => P.map(p => p.map(r4));
    const measured = a => a?.zlib || a?.stepText || P.linkOf(a) ? P.extent(a).box : null;
    const bodies = [], stored = [];
    let unread = false;
    for (const raw of records || []) {
      let b = M.bodyOn(own, raw);
      if ((b.side === "Bottom") !== bottom) continue;
      const guess = b.type === "step" && (b.sourceRecord === "waffle/model3d" || Math.abs(b.maxZ - b.minZ - 0.254) < 1e-3), asset = guess && P.bodyAsset(owners.map(files), b)?.asset, box = measured(asset);
      if (guess) { stored.push([asset && fileId(asset) || b.modelId, b.at, b.angle, b.dz, b.rotation]); unread ||= !box; }
      if (box) b = placedBox(box, bottom, {offset: [0, 0, b.dz], rotation: b.rotation, scale: b.scale}, {x: b.at[0], y: b.at[1], angle: -(b.angle || 0)});
      const ring = b.contour?.length ? BS().flattenContour(b.contour, .02) : b.rings?.[0];
      if (ring?.length > 2 && b.maxZ > Math.max(0, b.minZ || 0)) bodies.push({guess, ring: own.mirror === true ? ring.map(([x, y]) => [-x, y]) : ring, top: b.maxZ});
    }
    if (stored.length) for (const b of bodies) if (!b.guess) stored.push([round(b.ring), r4(b.top)]);
    if (bodies.length) return {outline: round(bodies.length > 1 ? G.WaffleGeometry.convexHull(bodies.flatMap(b => b.ring)) : bodies[0].ring), height: r4(Math.max(...bodies.map(b => b.top))), source: "body", ...(stored.length && {stored, unread})};
    // The models of the part: the outline around them all, and the highest.
    const seen = [], sent = models.length ? {stored: [], unread: false} : null;
    for (const m of models) if (m.hidden !== true) {
      const file = P.fileHolder(project, source, m), slot = file || m.holder || m, box = file || P.linkOf(slot) ? P.extent(slot).box : null;
      if (box) seen.push(placedBox(box, bottom, m));
      if (file || slot.model || P.linkOf(slot)) sent.stored.push(fileId(slot), ...round([m.offset || [0, 0, 0], m.rotation || [0, 0, 0], ...(m.scale ? [[].concat(m.scale)] : [])]));
      sent.unread ||= P.linkOf(slot) ? !box : !file;
    }
    const known = sent?.stored.length ? sent : null, points = seen.flatMap(b => b.rings[0]), top = Math.max(...seen.map(b => b.maxZ));
    if (top > 0 && points.length > 2) return {outline: round(seen.length > 1 ? G.WaffleGeometry.convexHull(points) : points), height: r4(Math.max(0.01, top)), source: "model", ...known};
    return {get outline() { return generated(); }, height: r4(P.paramHeight(item, mDef) ?? S.packageHeight(item, mDef)), source: "generated", ...known};
  }
  const modelName = (item, def) => { const m = G.Waffle.pcbMirror.modelHolder(item, footprintModel(def)); return m ? String(m.file || m.name || (def?.footprint?.name || def?.name || "model") + ".step") : null; };
  // The board shape as the files have it: an island in a cutout is cut in to it (board-shape-sources.js).
  const joined = shape => shape?.cutoutRegions ? G.WaffleBoardShapeSources.joinIslands(shape) : shape;
  function outlineOf(doc) {
    const B = BS(), fresh = joined(B?.fresh(doc)), shape = fresh || B?.current(doc), cutoutContours = fresh?.cutouts || [];
    const points = p => p.map(([x,y]) => [r4(x),r4(y)]);
    return {outline: points(shape ? B.flattenContour(shape.contour, .005) : doc.outline || []),
      cutouts: cutoutContours.map(c => points(B.flattenContour(c, .005))), contour: shape?.contour || null, cutoutContours,
      voids: cutoutContours.map((c, i) => points(B.flattenContour(B.cutoutRegion(fresh, i)?.contour || c, .005)))};
  }
  // Interpret legacy baselines as base only when their recorded population permits it.
  // A recorded ID must never fall back to another variant with that name.
  function checkVariant(base, variant) {
    if (base && (base.variant ?? null) !== variant)
      throw Error("The assembly variant differs from the IDX baseline. Export a new baseline first.");
  }
  function baselineVariant(project, doc, opts = {}) {
    const base = peek(doc)?.baseline, id = base?.variant ?? null, V = A().variants;
    if (!base) return opts.variant;
    if (id !== null && !V.find(project, {id}))
      throw Error("The IDX baseline's assembly variant was removed. Export a new baseline.");
    if (project.variantApplied !== undefined) checkVariant(base, project.variantApplied?.id ?? null);
    if (opts.variant !== undefined)
      checkVariant(base, opts.variant === null || opts.variant === "" ? null : V.find(project, opts.variant)?.id);
    return id;
  }
  // Pin and via holes sent once stay part of the exchange: without them the next change set would delete them.
  function baselineOptions(project, doc, opts = {}) {
    const base = peek(doc)?.baseline;
    if (!base) return opts;
    const variant = baselineVariant(project, doc, opts), sent = sentHoles(project, doc, base);
    return {...opts, variant, pinHoles: sent.pinHoles || !!opts.pinHoles, vias: sent.vias || !!opts.vias};
  }
  // Whether a baseline carries pin and via holes. One recorded before it said so shows it by those of its objects the
  // board has now, so the answer is never kept: an edit or its undo can change it. Its non-plated footprint holes were
  // always sent: one plated since then still has the hash of its old state.
  function sentHoles(project, doc, base) {
    const sent = {pinHoles: base.pinHoles === true, vias: base.vias === true};
    const has = key => Object.hasOwn(base.objects || {}, key), owners = new Set();
    if (!sent.vias) sent.vias = (doc.items || []).some(i => i.kind === "via" && has(i.id));
    if (!sent.pinHoles) for (const key of Object.keys(base.objects || {})) if (key.includes("/")) owners.add(key.slice(0, key.indexOf("/")));
    if (owners.size) {
      const defs = new Map((project.library || []).map(d => [d.id, d])), datum = G.WaffleGeometryMaterial.datum(doc, defs);
      sent.pinHoles = doc.items.some(i => i.kind === "part" && owners.has(i.id) &&
        footprintHoles(i, G.WafflePCBAppearance.readDefinition(defs, i.def, doc, i), datum).some(({hole: h}) => h.plated && has(h.key) && base.objects[h.key] !== hashOf({...h, plated: false})));
    }
    return sent;
  }
  // A footprint's drilled holes. Footprints repeat pad numbers (shield tabs, mounting holes): the second hole of a number is "<part>/<number>#2".
  // want(plated, key, pad): which of them (default all). The others are not measured.
  function footprintHoles(part, def, datum, want) {
    const repeats = new Map(), out = [];
    for (const pad of def?.footprint?.pads || []) {
      if (!(pad.drill > 0)) continue;
      const k = (repeats.get(pad.number) || 0) + 1;
      repeats.set(pad.number, k);
      const key = part.id + "/" + pad.number + (k > 1 ? "#" + k : "");
      if (want && !want(G.WafflePCBAppearance.padPlated(pad, part), key, pad)) continue;
      const h = holeOf(pad, part, datum);
      if (h) out.push({pad, hole: {key, id: null, owner: part.id, ...h}});
    }
    return out;
  }
  const variantOf = (project, requested) => (project.variantApplied ?? A().variants.current(project, requested))?.id ?? null;
  // opts.pinHoles: also every plated footprint hole (default: free holes and non-plated footprint holes only).
  // opts.single: every area on its own, for formats without identifiers.
  // omitted: the components the files do not have, [{key, ref, reason}]; frame: what their coordinates mean.
  function snapshot(project, doc, opts = {}) {
    pcbOf(project, doc);
    const variant = variantOf(project, opts.variant);
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const datum = G.WaffleGeometryMaterial.datum(doc, defs);
    const include = G.WaffleVariants?.includer(project, variant, defs);
    // The outline of a body made from a footprint: once for each footprint and mirroring, even on a board with many placements.
    const drawn = new Map(), files = G.WafflePartBody.catalogues();
    function footprintBody(def, mirror) {
      if (!drawn.has(def.footprint)) drawn.set(def.footprint, {});
      return drawn.get(def.footprint)[mirror] ||= footprintOutline(def, mirror);
    }
    const {voids, ...shape} = outlineOf(doc);
    const board = {key: "board", name: String(doc.name || project.name || "Board"), thickness: r4(datum.nominal), ...shape};
    const parts = [], omitted = [], holes = [], keepouts = keepoutsOf(doc, opts.single), bends = [], regions = [], stiffeners = [];
    // On a flex board the faces differ from place to place. Heights here are IDX's: from the bottom of the main stack.
    const flex = G.WaffleRigidFlex?.regionsResolved(doc, defs), places = G.WaffleGeometryMaterial.places(flex, datum);
    const up = (z0, z1) => [r4(datum.nominal - z1), r4(datum.nominal - z0)], full = z => z[0] === 0 && z[1] === board.thickness;
    function seatOf(i, side) {
      if (!places) return {};
      const at = [i.x, i.y], bottom = side === "Bottom", over = places.stiffened(side, at), [region] = places.at(at).regions;
      const z = over != null ? r4(over + datum.nominal - datum.top) : up(region.zTop, region.zBottom)[bottom ? 0 : 1];
      return z === (bottom ? 0 : board.thickness) ? {} : {z};
    }
    for (const i of doc.items || []) {
      if (i.kind === "part") {
        const def = globalThis.WafflePCBAppearance.readDefinition(defs, i.def, doc, i);
        const leave = reason => omitted.push({key: i.id, ref: String(i.ref || i.id), reason});
        if (!def?.footprint) { leave("The component has no footprint."); continue; }
        if (include && !include(i, def)) leave("The component is not fitted in this assembly variant.");
        else {
          const source = G.WafflePartBody.bodySource(project, doc, i, defs, variant), {altDef: alt, item: modelItem} = source;
          // An alternate turned over with its part has an outline of its own.
          const altId = alt && (defs.get(alt.id) === alt ? alt.id : alt.id + "|" + (i.layer || "Top") + (A().pcbMirror.turned(alt, defs, i) ? "|over" : ""));
          if (alt && !defs.has(altId)) defs.set(altId, {...alt, id: altId});
          const body = alt ? G.WafflePCBAppearance.readDefinition(defs, altId, doc, i) : def;
          const shown = partBody(i, source, project, files, () => footprintBody(body, i.mirror === true));
          parts.push({key: i.id, id: i.id, ref: String(i.ref || ""), value: String(modelItem.value ?? ""), x: r4(i.x), y: r4(i.y), angle: norm(i.angle || 0),
            side: i.layer === "Bottom" ? "Bottom" : "Top", body: shown, height: shown.height, package: String(body.footprint?.name || body.name || body.id), def: body.id,
            model: modelName(modelItem, body), locked: i.locked === true, ...(i.mirror === true && {mirror: true}), ...seatOf(i, i.layer === "Bottom" ? "Bottom" : "Top")});
        }
        // Assembly variants never change the board's drilled holes.
        for (const {pad, hole} of footprintHoles(i, def, datum, opts.pinHoles || opts.mechanicalHole ? null : plated => !plated)) {
          opts.mechanicalHole?.(pad, i, !hole.plated || !!opts.pinHoles);
          if (!hole.plated || opts.pinHoles) holes.push(hole);
        }
      } else if (i.kind === "pad") {
        const h = holeOf(i, null, datum);
        if (h) opts.mechanicalHole?.(i, null, true);
        if (h) holes.push({key: i.id, id: i.id, owner: null, ...h});
      } else if (i.kind === "via" && (opts.vias || opts.mechanicalHole)) {
        const h = holeOf(i, null, datum);
        if (h) opts.mechanicalHole?.(i, null, !!opts.vias);
        if (h && opts.vias) holes.push({key: i.id, id: i.id, owner: null, via: true, ...h});
      }
    }
    if (places) {
      const points = P => P.map(p => p.map(r4)), stack = new Map(flex.regions.map(r => [r.id, up(r.zTop, r.zBottom)]));
      for (const b of flex.bends) {
        const z = stack.get(b.region);
        bends.push({key: "bend:" + b.id, id: b.id, name: String(b.name || b.id), a: b.a.map(r4), b: b.b.map(r4), width: r4(+b.width || 0), angle: r4(+b.angle || 0), radius: r4(+b.radius || 0), ...(z && !full(z) && {z})});
      }
      if (flex.split) for (const r of flex.regions) regions.push({key: "region:" + r.id, id: r.id, name: String(r.name), flex: r.flex, area: points(r.points), z: stack.get(r.id)});
      // A stiffener with a shape of its own has an id; one in a region's stack is named by the region and its place in it.
      const layers = new Map();
      for (const s of flex.stiffeners) {
        const n = layers.get(s.region) || 0;
        if (s.region != null) layers.set(s.region, n + 1);
        stiffeners.push({key: "stiffener:" + (s.region != null ? s.region + "/" + (n + 1) : s.id), id: s.region != null ? null : s.id, name: String(s.name || "Stiffener"), side: s.side, material: String(s.material || ""), area: points(s.points), z: up(s.z0, s.z1)});
      }
    }
    // unreadable: why the heights and regions here are not those of the saved stack (stackup.js), or "". islands: what
    // the files make of one in a cutout (board-shape-core.js islandNote).
    const boardShape = joined(BS()?.fresh(doc)), snap = {frame: G.WaffleGeometryMaterial.frame(datum, opts.single ? "idf" : "idx"), omitted, board, voids, parts, holes, keepouts, bends, regions, stiffeners, variant, pinHoles: !!opts.pinHoles, vias: !!opts.vias, unreadable: flex?.unreadable || "", islands: boardShape ? BS().islandNote(boardShape) : "", index: new Map()};
    snap.index.set("board", board);
    for (const list of [parts, holes, keepouts, bends, regions, stiffeners]) for (const o of list) snap.index.set(o.key, o);
    return snap;
  }
  // What the writers say of a file with the board in it.
  const boardProblems = snap => [snap.unreadable && snap.unreadable + " The file uses a stack derived from the board.", snap.islands].filter(Boolean).map(message => ({message}));
  // Adds those pin and via holes a snapshot was made without whose centre is in one of the boxes, or whose key is asked for.
  function addHoles(project, doc, snap, boxes, keys) {
    const P = G.WafflePCBAppearance, defs = new Map((project.library || []).map(d => [d.id, d])), datum = G.WaffleGeometryMaterial.datum(doc, defs), added = [];
    const all = boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])], [Infinity, Infinity, -Infinity, -Infinity]);
    const holds = (b, x, y) => x >= b[0] && y >= b[1] && x <= b[2] && y <= b[3], grid = boxes.length > 8 && G.WaffleSpatial.create(boxes, b => b, 1);
    const wanted = (key, x, y) => !snap.index.has(key) && (keys.has(key) || holds(all, x, y) && (grid ? grid.query([x, y, x, y]).length > 0 : boxes.some(b => holds(b, x, y))));
    for (const i of doc.items || []) {
      if (i.kind === "part" && !snap.pinHoles) for (const {hole} of footprintHoles(i, P.readDefinition(defs, i.def, doc, i), datum, (plated, key, pad) => plated && wanted(key, ...P.padCenter(pad, i)))) added.push(hole);
      else if (i.kind === "via" && !snap.vias && wanted(i.id, i.x, i.y)) { const h = holeOf(i, null, datum); if (h) added.push({key: i.id, id: i.id, owner: null, via: true, ...h}); }
    }
    for (const h of added) { snap.holes.push(h); snap.index.set(h.key, h); }
    return added;
  }
  // The footprint holes of components where a file has moved them (moves: component id -> its proposal), for a file that
  // moves them along. A grid, made when it is first asked for.
  function carriedHoles(project, doc, moves) {
    let grid = null;
    return () => {
      if (grid) return grid;
      const defs = new Map((project.library || []).map(d => [d.id, d])), datum = G.WaffleGeometryMaterial.datum(doc, defs), out = [];
      for (const i of doc.items || []) {
        const move = moves.get(i.id);
        if (!move) continue;
        const {before, after} = move, mirror = before.side !== after.side;
        const {at} = A().boardTransform([i.x, i.y], [after.x, after.y], after.angle + (mirror ? 1 : -1) * (i.angle || 0), mirror);
        for (const {hole: h} of footprintHoles(i, G.WafflePCBAppearance.readDefinition(defs, i.def, doc, i), datum)) {
          const [x, y] = at([h.x, h.y]);
          out.push({key: h.key, x, y, d: h.d, plated: h.plated, slot: h.slot?.map(at), move});
        }
      }
      return grid = G.WaffleSpatial.create(out, h => [h.x, h.y, h.x, h.y], 1);
    };
  }
  function exportSnapshot(project, doc, opts) {
    const snap = snapshot(project, doc, opts);
    if (!A().validOutline(snap.board.outline))
      throw Object.assign(Error("Define a closed board outline before exporting to MCAD."), {code:"mcad-outline-required"});
    return snap;
  }
  // A stable 32-bit FNV-1a digest of what MCAD cares about for one object.
  function hashOf(o) {
    const pick = o.key === "board" ? {o: o.outline, c: o.cutouts, t: o.thickness, k: {}}
      : o.ref != null ? {x: o.x, y: o.y, a: o.angle, s: o.side, h: o.body.stored || o.height, m: o.model, l: o.locked, p: o.package, r: o.mirror,
        def: o.def, outline: o.body.stored ? "" : digest(o.body.outline), ref: o.ref, value: o.value, z: o.z}
      : o.area ? {p: o.area, z: o.z, f: o.flex, s: o.side, m: o.material}
      : o.points ? {p: o.points, k: o.kind, z: [o.z0, o.z1], l: o.layer, f: o.type, a: o.areas}
      : o.d != null ? {x: o.x, y: o.y, d: o.d, p: o.plated, s: o.slot}
      : {a: o.a, b: o.b, w: o.width, g: o.angle, r: o.radius, z: o.z};
    return digest(pick);
  }
  function digest(value) {
    const s = JSON.stringify(value);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, "0");
  }
  function hashes(snap) {
    if (!snap.hashes) { snap.hashes = {}; for (const [k, o] of snap.index) snap.hashes[k] = hashOf(o); }
    return snap.hashes;
  }
  // Whether an object is not as it was sent: its own state (h: its hash), or the height of the board's top face, which a
  // file states with everything that stands on it.
  function differs(base, snap, key, h) {
    if (base.objects[key] !== h) return true;
    const o = snap.index.get(key);
    return base.thickness != null && base.thickness !== snap.board.thickness && (o.ref != null ? o.side === "Top" && o.z == null : !!o.points && o.layer === "Top" && !COPPER_KIND.has(o.kind));
  }
  // The version each object of the snapshot goes out with: one higher than the last when it changed since, or came back after
  // it was removed. The last version of a removed object is kept for that. added: the version an object came back with.
  function versionsFor(doc, snap) {
    const base = peek(doc)?.baseline, sent = base?.objects || {}, versions = {...base?.versions}, added = {}, now = hashes(snap);
    for (const [k, h] of Object.entries(now)) {
      const back = sent[k] == null && versions[k] != null;
      if (back || sent[k] != null && differs(base, snap, k, h)) versions[k] = (versions[k] || 1) + 1;
      if (back || base?.added?.[k] != null && base.added[k] === versions[k]) added[k] = versions[k];
    }
    for (const k of Object.keys(sent)) if (now[k] == null) versions[k] ||= 1;
    return {versions, ...(Object.keys(added).length && {added})};
  }
  function checkBaseline(doc, base, snap) {
    checkVariant(base, snap.variant);
    // Older exporters included unfitted parts. Reinterpreting that as a deletion
    // would ask MCAD to remove a component that is still present on this board.
    if (base && base.variant === undefined && doc.items.some(i =>
      i.kind === "part" && Object.hasOwn(base.objects, i.id) && !snap.index.has(i.id)))
      throw Error("The legacy IDX baseline includes components now omitted from the assembly. Export a new baseline first.");
  }
  // Record what was sent (a baseline, or a change set on top of it). Versions count changes per object, also over a new baseline.
  function recordSent(doc, snap, o = {}) {
    const m = store(doc), prev = m.baseline;
    if (!o.reset) checkBaseline(doc, prev, snap);
    // below: the components MCAD has the outline of as they lie on the bottom. The side counts of what is sent now.
    // turned: those whose last version changed that.
    const now = hashes(snap), known = !o.reset && Array.isArray(prev?.below), sent = k => known && prev.objects[k] != null, kept = k => sent(k) && !differs(prev, snap, k, now[k]);
    const was = new Set(prev?.below), had = new Set(prev?.turned), keys = want => snap.parts.filter(want).map(p => p.key), bottom = p => p.side === "Bottom";
    const below = keys(p => kept(p.key) ? was.has(p.key) : bottom(p)), turned = keys(p => kept(p.key) ? had.has(p.key) : sent(p.key) && was.has(p.key) !== bottom(p));
    m.baseline = {variant: snap.variant, seq: o.reset ? 1 : (prev?.seq || 0) + 1, at: o.at || "", ...(snap.pinHoles && {pinHoles: true}), ...(snap.vias && {vias: true}), thickness: snap.board.thickness, objects: {...now}, ...versionsFor(doc, snap), below, ...(turned.length && {turned}),
      ...((o.reset || prev?.board) && {board: o.reset ? doc.id : prev.board})};
    return m.baseline;
  }
  // What an object is called in a note. One that is no longer on the board is named by its identifier.
  function nameOf(doc, key, ident, itemsById = null) {
    if (key === "board") return "the board outline";
    const [id, pad] = String(key ?? "").split("/"), i = itemsById ? itemsById.get(id) : (doc.items || []).find(i => i.id === id);
    if (i?.kind === "part") return (pad ? "a footprint hole of " : "") + (i.ref || i.id);
    if (i && (i.kind === "pad" || i.kind === "via")) return ["the hole at ", where(i.x, i.y)];
    if (i && keepoutOf(i)) return ["the " + (keepoutKind(i) === "keepin" ? "keep-in" : "keep-out") + " at ", where(...centroid(i.points))];
    return ident.number;
  }
  // What MCAD refused of the objects sent to it. state: how its baseline entry must change so that the object goes out again
  // ("new": as added, "changed": over the version MCAD has, "removed": as removed), or null when a newer version was sent
  // since or it already waits.
  function refusals(doc, design) {
    const m = peek(doc), base = m?.baseline, out = [], responses = design.responses || [];
    const identSnap = {}, itemsById = responses.length > 4 ? new Map((doc.items || []).map(i => [i.id, i])) : null;
    for (const {ident, accepted, comment} of responses) if (!accepted && ident?.number) {
      const key = keyFor(doc, ident, identSnap), sent = key != null && Object.hasOwn(base?.objects || {}, key), last = base?.versions?.[key] ?? (sent ? 1 : null), first = base?.added?.[key] ?? 1;
      const older = last != null && ident.version < last, waits = sent ? base.objects[key] === "pending" : base?.added?.[key] === last;
      const state = last == null || older || waits ? null : !sent ? "removed" : last === first && !m.ids?.[key] ? "new" : "changed", name = nameOf(doc, key, ident, itemsById), reason = String(comment || "").replace(/[.\s]+$/, "");
      out.push(A().units.record({ident, key, name, comment: String(comment || ""), state, label: ["MCAD refused " + (state === "new" ? "to add " : state === "removed" ? "to remove " : state ? "the change of " : ""), name, (reason && ": " + reason) + "." +
        (state ? " It goes out again with the next IDX changes." : older ? " A newer version was sent since." : "")]}, "name", "label"));
    }
    return out;
  }
  // Puts refused objects back among those to send.
  function resend(doc, list) {
    const base = peek(doc)?.baseline, turned = base?.turned?.length ? new Set(base.turned) : null, below = turned && new Set(base.below || []);
    let flipped = false;
    for (const {key, state} of list) if (state === "new") {
      delete base.objects[key];
      (base.added ||= {})[key] = (base.versions ||= {})[key] ||= 1;
    } else if (state) {
      base.objects[key] = "pending";
      // MCAD keeps the outline it had before a refused flip.
      if (turned?.delete(key)) { flipped = true; if (!below.delete(key)) below.add(key); }
    }
    if (flipped) { base.turned = [...turned]; base.below = [...below]; }
  }
  // Objects added, changed or removed since the recorded baseline.
  function changesSince(doc, snap) {
    const base = peek(doc)?.baseline;
    if (!base) return null;
    checkBaseline(doc, base, snap);
    const now = hashes(snap), out = {added: [], changed: [], removed: []};
    for (const [k, h] of Object.entries(now)) { if (base.objects[k] == null) out.added.push(k); else if (differs(base, snap, k, h)) out.changed.push(k); }
    for (const k of Object.keys(base.objects)) if (now[k] == null) out.removed.push(k);
    return out;
  }

  // ---------------------------------------------------------------- geometry helpers
  const polyDist = (p, P) => { let d = Infinity; for (let i = 0; i < P.length; i++) d = Math.min(d, A().nearSegment(p, P[i], P[(i + 1) % P.length])); return d; };
  // How far apart two outlines may be and still be one. A STEP model is read as a mesh whose chords are up to 0.02 mm off its curves.
  const matchTolerance = source => source === "step" || source === "enclosure" ? 0.03 : 0.01;
  // Two closed polygons describe the same outline within tol (every vertex of each lies on the other).
  function samePoly(a, b, tol = 0.01) {
    if (!a?.length || !b?.length) return !a?.length && !b?.length;
    if (!(tol >= 0)) return false;
    if (a.length === b.length && a.every((p, i) => Math.abs(p[0] - b[i][0]) + Math.abs(p[1] - b[i][1]) <= tol)) return true;
    const box = A().bounds(a), other = A().bounds(b);
    if (!box || !other || box.some((v, k) => Math.abs(v - other[k]) > tol + 1e-9)) return false;
    if (a.length * b.length <= 256) return a.every(p => polyDist(p, b) <= tol) && b.every(p => polyDist(p, a) <= tol);
    return G.WafflePartBody.polyWithin(a, b, tol, A().nearSegment, G.WaffleSpatial) && G.WafflePartBody.polyWithin(b, a, tol, A().nearSegment, G.WaffleSpatial);
  }
  const polyIndex = (list, tol) => G.WafflePartBody.polySetIndex(list, tol, A().bounds, samePoly, G.WaffleSpatial);
  const sameSet = (a, b, tol) => (a || []).length === (b || []).length && (!a?.length || G.WafflePartBody.matchPolySet(a, b, tol, A().bounds, samePoly, G.WaffleSpatial));
  // A closed contour of board-shape segments (Y down) from a reader's edges in order: {a, b, arc?}.
  function contourOf(edges) {
    const out = [], gap = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6;
    for (const e of edges) if (e.arc) out.push(e.arc); else if (gap(e.a, e.b)) out.push(BS().line(e.a, e.b));
    if (edges.length && gap(edges.at(-1).b, edges[0].a)) out.push(BS().line(edges.at(-1).b, edges[0].a));
    return out;
  }
  // An outline less its cutouts: one that meets the edge is a notch in the outline (as STEP writes it).
  const materialOf = (outline, cutouts) => { const {profile, pointsOf} = G.WaffleGeometryMaterial, [a] = profile(outline, cutouts); return {outline: pointsOf(a.outer), cutouts: a.holes.map(pointsOf)}; };
  const boardMaterial = snap => snap.material ||= materialOf(snap.board.outline, snap.board.cutouts);
  const centroid = P => { let x = 0, y = 0; for (const p of P) { x += p[0]; y += p[1]; } return [x / P.length, y / P.length]; };

  // ---------------------------------------------------------------- compare
  // Bends, regions and stiffeners are the board's stack: what MCAD changed is reported, never applied.
  function compareFlex(doc, design, snap, {seen, add, tol, same}) {
    for (const f of design.flex || []) {
      const key = keyOf(doc, f.ident, snap), cur = key && snap.index.get(key), what = f.kind + " " + (f.name || f.ident?.number || "");
      if (!cur || !key.startsWith(f.kind + ":")) { add("info", null, f.ident, "MCAD has a " + what + " that is not on the board (not applied).", null, null); continue; }
      seen.add(key);
      const line = f.line && Math.max(...[[f.line[0], cur.a], [f.line[1], cur.b]].map(([p, q]) => Math.hypot(p[0] - q[0], p[1] - q[1])));
      const changed = f.kind === "bend" ? [f.angle != null && Math.abs(f.angle - cur.angle) > ANG && "angle " + fmt(cur.angle) + "° → " + fmt(f.angle) + "°",
        f.radius != null && Math.abs(f.radius - cur.radius) > same && ["radius ", bare(cur.radius), " → ", length(f.radius)], line > tol && "moved"]
        : [!samePoly(f.area, cur.area, tol) && "shape", f.flex != null && f.flex !== cur.flex && (f.flex ? "now flexible" : "now rigid"),
          Math.hypot(f.z[0] - cur.z[0], f.z[1] - cur.z[1]) > Math.max(same, 1e-3) && "height"];
      const list = changed.filter(Boolean).flatMap((x, i) => i ? [", ", x] : [x]);
      if (list.length) add("info", key, f.ident, ["MCAD changed " + what + ": ", list, " (not applied; edit it in Waffle if intended)."], null, null);
    }
  }
  // A designator the board repeats (REF**, or none) names the nearest of its parts not yet matched; an empty one only a part in place.
  function nearestByRef(parts, seen, normRef = null) {
    const refs = new Map(), alt = normRef && new Map(), trees = new Map(), altTrees = alt && new Map();
    for (const p of parts) {
      const l = refs.get(p.ref); if (l) l.push(p); else refs.set(p.ref, [p]);
      if (alt) { const s = normRef(p.ref); if (s !== p.ref) { const a = alt.get(s); if (a) a.push(p); else alt.set(s, [p]); } }
    }
    const pick = (c, map, tmap) => {
      const list = map.get(c.ref);
      if (!list) return;
      const limit = c.ref ? Infinity : EPS;
      if (list.length > 32) { let tree = tmap.get(c.ref); if (!tree) tmap.set(c.ref, tree = nearestTree(list)); return tree(c, limit, p => seen.has(p.key))?.key; }
      let best, d = limit;
      for (const p of list) { const e = Math.hypot(c.x - p.x, c.y - p.y); if (!seen.has(p.key) && e <= d) { best = p; d = e; } }
      return best?.key;
    };
    return c => pick(c, refs, trees) ?? (alt ? pick(c, alt, altTrees) : undefined);
  }
  // The same search over many parts: a k-d tree (Bentley 1975) whose nodes keep the bounds of the parts still in them, so
  // it stays fast however far off the point is and wherever the parts lie. Of equally near parts the last listed wins, as above.
  function nearestTree(parts) {
    const leaves = [];
    const refresh = n => {
      const from = n.kids || n.ranks.map(r => ({x0: parts[r].x, y0: parts[r].y, x1: parts[r].x, y1: parts[r].y, last: r}));
      n.x0 = n.y0 = Infinity; n.x1 = n.y1 = -Infinity; n.last = -1;
      for (const k of from) { n.x0 = Math.min(n.x0, k.x0); n.y0 = Math.min(n.y0, k.y0); n.x1 = Math.max(n.x1, k.x1); n.y1 = Math.max(n.y1, k.y1); n.last = Math.max(n.last, k.last); }
      return n;
    };
    const build = (ranks, up) => {
      const n = refresh({ranks, up, kids: null});
      if (ranks.length > 8) {
        const axis = n.x1 - n.x0 > n.y1 - n.y0 ? "x" : "y", half = ranks.length >> 1;
        ranks.sort((a, b) => parts[a][axis] - parts[b][axis] || a - b);
        n.kids = [build(ranks.slice(0, half), n), build(ranks.slice(half), n)]; n.ranks = null;
      } else for (const r of ranks) leaves[r] = n;
      return n;
    };
    const root = build(parts.map((_, i) => i), null);
    const drop = r => { let n = leaves[r]; n.ranks = n.ranks.filter(x => x !== r); for (; n; n = n.up) refresh(n); };
    return (c, limit, gone) => {
      const away = n => n.last < 0 ? Infinity : Math.hypot(Math.max(n.x0 - c.x, 0, c.x - n.x1), Math.max(n.y0 - c.y, 0, c.y - n.y1));
      for (;;) {
        let best = -1, d = limit;
        const visit = (n, e) => {
          if (n.last < 0 || e > d || e === d && n.last < best) return;
          if (n.ranks) { for (const r of n.ranks) { const f = Math.hypot(c.x - parts[r].x, c.y - parts[r].y); if (f < d || f === d && r > best) { best = r; d = f; } } return; }
          const [a, b] = n.kids, p = away(a), q = away(b);
          if (p < q || p === q && a.last > b.last) { visit(a, p); visit(b, q); } else { visit(b, q); visit(a, p); }
        };
        visit(root, away(root));
        if (best < 0) return;
        if (!gone(parts[best])) return parts[best];
        drop(best);
      }
    };
  }
  // Board outline, cutouts and thickness.
  function compareBoard(design, snap, {seen, add, tol}) {
    if (design.board?.outline?.length >= 3) {
      seen.add("board");
      // Both sides as the board's material.
      // A STEP file has an island as a body of its own, which is not read: the cutout alone is the board's own.
      const b = snap.board, step = design.source === "step" && design.board.cutouts && polyIndex(snap.voids, tol), once = new Set();
      const file = step ? {...design.board, cutouts: design.board.cutouts.map(c => { const k = step.find(c, once); once.add(k); return b.cutouts[k] || c; })} : design.board;
      const was = boardMaterial(snap), now = materialOf(file.outline, file.cutouts ?? b.cutouts);
      const sameOuter = samePoly(now.outline, was.outline, tol), sameCuts = file.cutouts == null || sameSet(now.cutouts, was.cutouts, tol);
      if (!sameOuter || !sameCuts) {
        const parts = [!sameOuter && "outline", !sameCuts && "cutouts"].filter(Boolean).join(" and ");
        // A contour the file did not change stays the board's own; a changed one is the file's exact lines and arcs.
        const copy = v => JSON.parse(JSON.stringify(v ?? null)), round = P => P.map(p => [r4(p[0]), r4(p[1])]);
        const own = i => ({points: copy(b.cutouts[i]), contour: copy(b.cutoutContours[i])}), used = new Set();
        const outer = samePoly(file.outline, b.outline, tol) ? {points: copy(b.outline), contour: copy(b.contour)} : {points: round(file.outline), contour: copy(file.contour)};
        const cutIndex = file.cutouts && polyIndex(b.cutouts, tol);
        const cuts = file.cutouts ? file.cutouts.map((c, i) => {
          const k = cutIndex.find(c, used);
          if (k >= 0) { used.add(k); return own(k); }
          return {points: round(c), contour: copy(file.cutoutContours?.[i])};
        }) : b.cutouts.map((_, i) => own(i));
        // An island is gone where its place is now in a cutout, and the file has fewer of them.
        const islands = list => list.flatMap(c => G.WaffleBoardShapeSources.cutApart(BS().polySegments(c, true))?.cutouts || []), had = file.cutouts ? islands(b.cutouts) : [];
        const gone = had.filter(c => { const [x0, y0, x1, y1] = BS().contourBounds(c); return file.cutouts.some(f => BS().polyContains(f, [(x0 + x1) / 2, (y0 + y1) / 2])); });
        const lost = had.length ? Math.min(gone.length, had.length - islands(file.cutouts).length) : 0, what = lost + " island" + (lost === 1 ? "" : "s");
        add("outline", "board", file.ident, "Board " + parts + " changed" + (file.cutouts ? " (" + file.cutouts.length + " cutout" + (file.cutouts.length === 1 ? "" : "s") + (lost > 0 ? step ? ", and " + what + " would go: islands are not read from a STEP file" : ", " + what + " removed" : "") + ")" : ""),
          {outline: b.outline, cutouts: b.cutouts}, {outline: outer.points, cutouts: cuts.map(c => c.points), contour: outer.contour, cutoutContours: cuts.map(c => c.contour)});
      }
    }
    // A STEP slab is the substrate alone, thinner than the board by its solder mask.
    if (design.source !== "step" && design.board?.thickness > 0 && Math.abs(design.board.thickness - snap.board.thickness) > tol)
      add("info", null, null, ["MCAD has a board thickness of ", length(design.board.thickness), "; this board is ", length(snap.board.thickness), " (not applied; edit the stackup if intended)."], null, null);
  }
  // Which hole of the board each hole and hole-shaped cutout of the design is: the one its identifier names, else one at
  // its place. Whatever the order of the file's holes, the best fits are paired first.
  // Returns {design: without the cutouts that are holes, keyOf(hole), found: the keys of the board's holes the design has,
  // near, holeGrid}.
  function matchHoles(project, doc, design, snap, {seen, tol, same, ignorePlating}) {
    // A grid of the board's holes keeps position matching linear (spatial hashing, Teschner et al. 2003);
    // query returns hits in snapshot order, so the first match is the one a linear scan finds.
    let grid = null; // made at the first hole without a known identifier
    const holeGrid = () => grid ||= G.WaffleSpatial.create(snap.holes, x => [x.x, x.y, x.x, x.y], 1);
    // The box is widened by more than the rounding of h ± r and of the distance (8 units in the last
    // place of |h| + r, Goldberg 1991), so the distance check alone decides, as the linear scan did.
    const slack = (v, r) => 4 * Number.EPSILON * (Math.abs(v) + r);
    const posTol = Math.max(tol, 0.02), around = (h, ok = () => true) => {
      const mx = slack(h.x, posTol), my = slack(h.y, posTol);
      return holeGrid().query([h.x - posTol - mx, h.y - posTol - my, h.x + posTol + mx, h.y + posTol + my], null, x => {
        const off = seen.has(x.key) ? Infinity : Math.hypot(x.x - h.x, x.y - h.y);
        return off <= posTol && ok(x, off);
      });
    };
    // Pin and via holes take part too, so a file that carries them never proposes them as new holes. A board can have tens
    // of thousands and most files none: only those the file names, or that lie where one of its holes is left over, are added.
    const complete = snap.pinHoles && snap.vias, add = (boxes, names) => {
      if (!complete && (boxes.length || names.size)) { const added = addHoles(project, doc, snap, boxes, names), base = snap.holes.length - added.length; if (grid) added.forEach((h, idx) => grid.insert(h, base + idx)); }
    };
    const keys = new Map(), found = new Set(), take = (h, key) => { keys.set(h, key); seen.add(key); found.add(key); }, names = new Set();
    for (const i of [...(design.holes || []).map(h => h.ident), ...(design.removed || [])]) if (i?.number && !keyOf(doc, i, snap)) {
      const key = (i.scope || SCOPE) === SCOPE ? i.number : idKeys(doc, snap).get(identKey(i.scope, i.number));
      if (key) names.add(key);
    }
    add([], names);
    for (const h of design.holes || []) { const key = keyOf(doc, h.ident, snap); if (key) take(h, key); }
    // How far a board hole is from being the design's, 0 for the same: another kind or size, another plating, a pin or via,
    // not quite in place, in this order.
    const inner = x => !!(x.via || x.owner && x.plated);
    function misfit(h, x, off) {
      const d = Math.abs(x.d - h.d) <= 0.01, slots = !!h.slot && !!x.slot;
      if (!d && !slots) return Infinity;
      return (d ? !!h.slot === !!x.slot ? 0 : 8 : 16) + (!ignorePlating && !h._fromCutout && !!x.plated !== !!h.plated ? 4 : 0) + (inner(x) ? 2 : 0) +
        (off > same || slots && !sameSlot(h.slot, x.slot, Math.max(tol, EPS)) ? 1 : 0);
    }
    // Pairs the holes left with those of the board that misfit by less than the limit. Equal holes share one search.
    function place(holes, limit) {
      const alike = new Map(), fits = [];
      for (const h of holes) if (!keys.has(h)) {
        const name = h.x + "," + h.y + "," + h.d + (h.plated ? "p" : "") + (h._fromCutout ? "c" : "") + (h.slot ? JSON.stringify(h.slot) : "");
        if (!alike.has(name)) alike.set(name, []);
        alike.get(name).push(h);
      }
      for (const [name, group] of alike) {
        const [h] = group, levels = new Set(), found = new Map();
        const hits = around(h, (x, off) => {
          const by = misfit(h, x, off);
          if (by < limit && levels.add(by) && found.size <= 64) found.set(x, by);
          return by < limit;
        });
        if (group.length > 1) group.sort((a, b) => byText(JSON.stringify(a.ident), JSON.stringify(b.ident)));
        // Thousands in reach are looked up again instead of kept.
        for (const by of levels) fits.push({by, name, group, few: found.size <= 64 && hits.filter(x => found.get(x) === by)});
      }
      for (const {by, group, few} of fits.sort((a, b) => a.by - b.by || byText(a.name, b.name))) if (group.length) {
        const [h] = group;
        for (const x of few || around(h, (x, off) => misfit(h, x, off) === by)) if (group.length && !seen.has(x.key)) take(group.shift(), x.key);
      }
    }
    // IDF 3.0 carries a slotted hole as a board cutout, and a STEP section reads a hole wider than 6.5 mm as one:
    // a cutout on a hole's outline is that hole.
    const cutouts = design.board?.cutouts || [], ownIdx = polyIndex(snap.board.cutouts, tol), own = c => ownIdx.find(c) >= 0, rings = new Map(), drop = new Set();
    const ring = h => { let r = rings.get(h.key); if (!r) rings.set(h.key, r = holeRing(h)); return r; };
    const holesAsCutouts = () => cutouts.forEach((c, i) => {
      if (drop.has(i)) return;
      const [x, y] = centroid(c), cb = snap.holes.length > 16 ? A().bounds(c) : null, sx = tol + slack(x, tol) + 1e-6, sy = tol + slack(y, tol) + 1e-6;
      const on = h => h.slot ? samePoly(c, ring(h), tol) : Math.hypot(h.x - x, h.y - y) <= tol && c.every(p => Math.abs(Math.hypot(p[0] - h.x, p[1] - h.y) - h.d / 2) <= tol);
      const hits = (cb ? holeGrid().query([Math.min(x, cb[0]) - sx, Math.min(y, cb[1]) - sy, Math.max(x, cb[2]) + sx, Math.max(y, cb[3]) + sy]) : snap.holes).filter(h => !seen.has(h.key) && on(h)), hit = hits.find(h => !inner(h)) || hits[0];
      if (hit) { seen.add(hit.key); found.add(hit.key); drop.add(i); }
    });
    if (!complete) {
      holesAsCutouts();
      place(design.holes || [], 2);
      const boxes = (design.holes || []).filter(h => !keys.has(h)).map(h => [h.x - posTol, h.y - posTol, h.x + posTol, h.y + posTol]);
      cutouts.forEach((c, i) => { if (!drop.has(i) && !own(c)) boxes.push(c.reduce((a, [x, y]) => [Math.min(a[0], x), Math.min(a[1], y), Math.max(a[2], x), Math.max(a[3], y)], [Infinity, Infinity, -Infinity, -Infinity])); });
      add(boxes, new Set());
    }
    holesAsCutouts();
    // Any other new or edited stadium cutout is a hole of its own.
    const slots = (design.board?.slotCutouts || []).filter(s => !drop.has(s.index) && !own(cutouts[s.index]));
    for (const s of slots) drop.add(s.index);
    const left = list => list?.filter((_, i) => !drop.has(i));
    if (drop.size) design = {...design, board: {...design.board, cutouts: left(cutouts), cutoutContours: left(design.board.cutoutContours)},
      ...(slots.length && {holes: [...(design.holes || []), ...slots.map(s => s.hole)]})};
    if (design.source === "step" && design.full && design.board) design = asExported(design, snap, seen, tol);
    // A section through a STEP board reads every small round loop as a hole: one on a round board cutout
    // that the design does not otherwise carry is that cutout.
    if (design.board?.cutouts && design.holes?.length && snap.board.cutouts.length) {
      const hasCut = polyIndex(design.board.cutouts, tol), free = snap.board.cutouts.filter(bc => hasCut.find(bc) < 0), freeIdx = polyIndex(free, tol), taken = new Set(), moved = [];
      const holes = design.holes.filter(h => {
        if (h.ident || h.slot) return true;
        const r = h.d / 2 + tol + 1e-6, hit = freeIdx.query([h.x - r, h.y - r, h.x + r, h.y + r]).find(e => !taken.has(e.k) && e.q.every(p => Math.abs(Math.hypot(p[0] - h.x, p[1] - h.y) - h.d / 2) <= tol));
        if (!hit) return true;
        taken.add(hit.k); moved.push(free[hit.k]); return false;
      });
      if (moved.length) design = {...design, holes, board: {...design.board, cutouts: [...design.board.cutouts, ...moved]}};
    }
    place(design.holes || [], Infinity);
    return {design, keyOf: h => keys.get(h), found, near: around, holeGrid};
  }
  // The thickness of the board a file's heights count from: its own, else the one MCAD was sent.
  const fileThickness = (doc, design, snap) => design.board?.thickness || design.source === "idx" && peek(doc)?.baseline?.thickness || snap.board.thickness;
  // Components: moved, rotated, flipped. Unknown ones and removals are reported, never applied. Returns component key -> its proposal.
  function compareParts(doc, design, snap, {seen, add}) {
    const normRef = design.source === "idf" ? s => String(s ?? "").replace(/"/g, "'").replace(/[\r\n]/g, " ") : null;
    const byRef = nearestByRef(snap.parts, seen, normRef), heights = new Map(), unread = new Set(), seats = new Map(), moves = new Map(), thickness = fileThickness(doc, design, snap), named = new Map();
    // MCAD has a component's outline as it was sent last, from the side the component was on then. A file of Waffle says so itself.
    const base = peek(doc)?.baseline, below = Array.isArray(base?.below) && new Set(base.below);
    const under = [];   // the angles of components on the bottom of an IDF file: [the file's, the board's]
    const drawnOn = p => !below || !Object.hasOwn(base.objects, p.key) ? p.side : below.has(p.key) ? "Bottom" : "Top";
    for (const c of design.parts || []) {
      // A component in several places is one: they share its identifier.
      let key = keyOf(doc, c.ident, snap) || named.get(c.ident);
      if (!key && c.ref != null) key = byRef(c);
      if (key && c.places > 1) named.set(c.ident, key);
      const cur = key && snap.index.get(key);
      if (!cur || cur.ref == null) { add("info", null, c.ident, "MCAD has a component " + (c.ref || c.ident?.number || "") + " that is not on the board (not applied).", null, null); continue; }
      seen.add(key);
      if (c.height > 0 && Math.abs(c.height - cur.height) > 0.01) if (cur.body.unread) unread.add(cur.ref); else tell(heights, [cur.ref + " ", bare(cur.height), " → ", length(c.height)]);
      const side = c.side || "Top", flipped = side !== cur.side;
      // An IDX matrix turns the outline MCAD has over top to bottom, a flip here left to right: half a turn apart.
      const angle = norm(c.angle + (design.source === "idx" && side !== (c.drawn || drawnOn(cur)) ? 180 : 0));
      const moved = Math.hypot(c.x - cur.x, c.y - cur.y) > EPS, turned = angDiff(angle, cur.angle) > ANG;
      if (design.source === "idf" && side === "Bottom" && !flipped) under.push([angle, cur.angle]);
      // How far the part stands off its seat: IDF says so (lift), IDX gives the seat's height, on its own board
      // or on this one. On a flex board a moved part can have another.
      const lift = c.lift ?? (c.seat == null || cur.z != null && (moved || flipped) ? 0 : side === "Bottom" ? (cur.z ?? 0) - c.seat : cur.z != null ? c.seat - cur.z : Math.abs(c.seat - snap.board.thickness) < 0.01 ? 0 : c.seat - thickness);
      if (Math.abs(lift) > 0.01) tell(seats, [cur.ref + " ", length(lift)]);
      if (!moved && !turned && !flipped) continue;
      const what = [moved && "moved", turned && "rotated", flipped && "flipped to " + side].filter(Boolean).join(", "), several = c.places > 1;
      add("place", key, c.ident, [several ? [cur.ref + " is in more than one place in MCAD, this one at ", where(c.x, c.y)] : cur.ref + " " + what, cur.locked ? " (locked in Waffle)" : ""],
        {x: cur.x, y: cur.y, angle: cur.angle, side: cur.side}, {x: r4(c.x), y: r4(c.y), angle, side},
        {ref: cur.ref, ...(snap.variant && {variant: snap.variant}), ...(design.source === "idx" && {source: "idx"}), ...(c.instance && {instance: c.instance}), ...(several && {choice: true})}, moves);
    }
    // A mechanical tool that writes the file again leaves out that it began as one of an older Waffle (mcad-idf.js), and somebody
    // edited it. So most of the angles that tell the two counts apart decide, and one that is the board's own speaks against it.
    const telling = under.filter(([a, b]) => angDiff(a, b) > ANG || angDiff(b, -b) > ANG);
    if (telling.filter(([a, b]) => angDiff(a, -b) <= ANG).length * 2 > telling.length)
      add("info", null, null, "The angles of components on the bottom look counted the other way round, as in a file that Waffle 0.8.9 or earlier exported. Reject the rotations that nobody made, and export a new IDF file for MCAD.", null, null);
    if (heights.size) add("info", null, null, ["MCAD has another component height: ", few([...heights.values()]), " (not applied; edit it in Waffle if intended)."], null, null);
    if (unread.size) add("info", null, null, ["The heights of these components were not compared, because their 3D models are not loaded: ", few([...unread]), "."], null, null);
    if (seats.size) add("info", null, null, ["MCAD has another mounting height over the board: ", few([...seats.values()]), " (not applied)."], null, null);
    // Parts left out by a full file that has others. One the file lists as unplaced is named in its notes.
    if (design.full && design.parts?.length) {
      const unplaced = new Set(design.unplaced), missing = snap.parts.filter(p => !seen.has(p.key) && !unplaced.has(p.ref) && !(normRef && unplaced.has(normRef(p.ref)))).map(p => p.ref || p.key);
      if (missing.length) add("info", null, null, ["MCAD's file does not have ", few(missing), " (not applied; delete in Waffle if intended)."], null, null);
    }
    return moves;
  }
  const few = list => [list.slice(0, 5).flatMap((x, i) => i ? [", ", x] : [x]), list.length > 5 ? " and " + (list.length - 5) + " more" : ""];
  // Keeps a text made as parts once, by what it says.
  const tell = (texts, said) => texts.set(A().units.sentence(said), said);
  // Keep-outs and keep-ins.
  function compareKeepouts(doc, design, snap, {seen, add, tol}) {
    const idx = design.source === "idx", ids = peek(doc)?.ids || {}, thickness = fileThickness(doc, design, snap), round = P => P.map(p => [r4(p[0]), r4(p[1])]);
    const sameAreas = (a, b) => { const left = areasOf(b).slice(); return areasOf(a).length === left.length && areasOf(a).every(p => { const k = left.findIndex(q => samePoly(p.points, q.points, EPS * 10) && p.z0 === q.z0 && p.z1 === q.z1); return k >= 0 && left.splice(k, 1); }); };
    const keepoutGrid = snap.keepouts.length > 8 ? G.WaffleSpatial.create(snap.keepouts, x => A().bounds(x.points)) : null, pad = tol + 1e-9;
    for (const k of design.keepouts || []) {
      let key = keyOf(doc, k.ident, snap);
      // By position, unless MCAD knows the one there by another identifier.
      if (!key) { const kb = keepoutGrid && k.points?.length ? A().bounds(k.points) : null, near = (kb ? keepoutGrid.query([kb[0] - pad, kb[1] - pad, kb[2] + pad, kb[3] + pad]) : snap.keepouts).find(x => !seen.has(x.key) && x.type === k.type && !(k.ident?.number && ids[x.key]) && samePoly(x.points, k.points, tol)); if (near) key = near.key; }
      const cur = key && snap.index.get(key), kind = k.kind || "component", copper = COPPER_KIND.has(kind);
      const parts = areasOf(k).map(a => {
        const h = idx ? areaHeights({...a, z0: a.z0 || 0, offset: k.offset}, thickness) : {z0: r4(a.z0 || 0), z1: fin(a.z1) ? r4(a.z1) : null};
        // The heights of a copper area mean nothing: the board's stay.
        return {points: round(a.points), z0: copper ? cur?.z0 || 0 : h.z0, z1: copper ? cur?.z1 ?? null : h.z1, side: h.side};
      });
      const after = {points: parts[0].points, kind, z0: parts[0].z0, z1: parts[0].z1, layer: k.layer || parts[0].side || null, ...(k.type && {type: k.type}), ...(parts.length > 1 && {areas: parts.map(({points, z0, z1}) => ({points, z0, z1}))})};
      // What an IDF section can't state stays the board's: "other" areas, the top of a keep-out over its height, the bottom of a keep-in.
      if (design.source === "idf" && cur) {
        if (design.older && kind === "component" && after.z0 === r4(cur.z1 ?? 0)) after.z0 = cur.z0;   // the height it wrote for this area
        if (cur.kind === "other" && after.kind === "component") after.kind = "other";
        if (kind === "keepin") after.z0 = cur.z0; else if (after.z0 === cur.z0) after.z1 = cur.z1;
      }
      const name = AREA_NAME[after.type] || (after.kind === "keepin" ? "Keep-in" : "Keep-out (" + after.kind + ")"), inText = name.replace(/^K/, "k"), extent = [heightsText(after), parts.length > 1 ? ", " + parts.length + " areas" : ""];
      if (!cur) { add("keepout-add", null, k.ident, ["New " + inText, extent], null, after); continue; }
      seen.add(key);
      if (after.layer && after.layer !== WaffleLayers.keyed(cur.layer)) add("info", key, k.ident, ["MCAD has " + inText, extent, " on " + after.layer + ", not " + cur.layer + " (layer not applied; edit it in Waffle if intended)."], null, null);
      if (sameAreas(cur, after) && cur.kind === after.kind && cur.type === after.type) continue;
      add("keepout-change", key, k.ident, [name, extent, " changed"], areaState(cur), after);
    }
  }
  // design: {source, kind ("baseline"|"changes"|"response"), full, board?, parts, holes, keepouts, flex?, removed:[ident], responses, notes, older?}
  // Each design object carries ident {scope, number} (or null) and, for parts, ref.
  function compare(project, doc, design, opts = {}) {
    opts = {...(design.compare || {}), ...opts};
    const everyVia = !!opts.vias; // The design has every via hole: one it lacks was removed. IDX and IDF readers name vias at most.
    if (design.source === "idx") opts = baselineOptions(project, doc, opts);
    else opts.single = true;
    // tolerance: how far apart two objects may be and still be one; precision: the smallest change the design
    // can state (a section through single-precision STEP triangles, rounded to 0.1 um, then fitted, is good to about 1 um).
    const snap = snapshot(project, doc, opts), out = [], tol = opts.tolerance ?? matchTolerance(design.source), same = Math.max(EPS, opts.precision ?? 0);
    const seen = opts.seen || new Set(); // the keys of the board objects the design speaks of
    const add = (kind, key, ident, label, before, after, extra, byKey) => { out.push(A().units.record({kind, key, ident: ident || null, label, before: before ?? null, after: after ?? null, ...extra}, "label")); if (!extra?.choice) byKey?.set(key, out.at(-1)); };
    // What the file has but could not be read is not gone.
    for (const {ident} of design.unread || []) { const key = keyOf(doc, ident, snap); if (key) seen.add(key); }
    if (design.source === "step" && design.full) design = atOrigin(doc, design, snap, tol);
    const matched = matchHoles(project, doc, design, snap, {seen, tol, same, ignorePlating: opts.ignorePlating}), {near, holeGrid} = matched;
    design = matched.design;
    const unlike = partOfTheWay(doc, design, snap, {seen, tol, ...matched});
    if (unlike.length) add("info", null, null, ["MCAD has " + (unlike.length === 1 ? "an opening that goes" : unlike.length + " openings that go") + " only part of the way through the board, " +
      (unlike.length === 1 ? "" : "the first ") + "at ", where(...unlike[0]), " (not applied)."], null, null);
    // Waffle's STEP file has a hole that touches the board's edge or another hole a little smaller, clear of it.
    const clearedHole = (h, cur) => design.source === "step" && !h.slot && cur.d > h.d && cur.d - h.d <= same + G.WaffleGeometryMaterial.CLEARED &&
      [snap.board.outline, ...snap.board.cutouts, ...holeGrid().query([cur.x - cur.d, cur.y - cur.d, cur.x + cur.d, cur.y + cur.d]).filter(o => o !== cur).map(holeRing)]
        .some(ring => Math.abs(polyDist([cur.x, cur.y], ring) - cur.d / 2) <= 0.01);
    const moves = compareParts(doc, design, snap, {seen, add});
    compareBoard(design, snap, {seen, add, tol});
    const freeHoles = snap.holes.filter(h => !h.owner && (!h.via || everyVia));
    const carried = moves.size ? carriedHoles(project, doc, moves) : null;
    for (let h of design.holes || []) {
      const key = matched.keyOf(h);
      const cur = key && snap.index.get(key);
      if (h.partial && !cur) continue;
      if (carried && (!cur || cur.owner)) {
        const c = carried().query([h.x - tol, h.y - tol, h.x + tol, h.y + tol]).find(c => (key ? c.key === key : !seen.has(c.key)) && Math.hypot(c.x - h.x, c.y - h.y) <= tol &&
          Math.abs(c.d - h.d) <= tol && !!c.plated === !!h.plated && sameSlot(c.slot, h.slot, tol));
        if (c) { seen.add(c.key); (c.move.holes ||= []).push([c.key, h.ident?.version]); continue; }
      }
      if (!cur) { add("hole-add", null, h.ident, ["New " + (h.plated ? "plated" : "non-plated") + " ", h.slot ? holeDesc(h) : ["hole Ø", length(h.d)], " at ", where(h.x, h.y)], null, holePayload(h)); continue; }
      seen.add(key);
      if (opts.ignorePlating || h._fromCutout) h = {...h, plated: cur.plated};
      if (Math.hypot(h.x - cur.x, h.y - cur.y) <= same && (Math.abs(h.d - cur.d) <= same || clearedHole(h, cur)) && !!h.plated === !!cur.plated && sameSlot(h.slot, cur.slot, Math.max(tol, EPS))) continue;
      if (cur.owner) { add("info", key, h.ident, "MCAD changed a footprint hole of " + (snap.index.get(cur.owner)?.ref || "a component") + " (edit the footprint; not applied).", null, null); continue; }
      const slotChanged = !sameSlot(h.slot, cur.slot, Math.max(tol, EPS));
      const label = [h.slot || cur.slot ? ["Slot ", holeDesc(cur), " → ", holeDesc(h)] : ["Hole Ø", bare(cur.d), " → Ø", length(h.d)],
        Math.hypot(h.x - cur.x, h.y - cur.y) > same ? ", moved" : slotChanged ? ", changed" : ""];
      add("hole-change", key, h.ident, label, holePayload(cur), holePayload(h));
    }
    // Vias the file has are never proposed: they only tell which it has.
    for (const v of design.vias || []) { const at = keyOf(doc, v.ident, snap) ? [] : near(v), key = keyOf(doc, v.ident, snap) || (at.find(x => x.via) || at[0])?.key; if (key) seen.add(key); }
    compareKeepouts(doc, design, snap, {seen, add, tol});
    compareFlex(doc, design, snap, {seen, add, tol, same});
    // Removals: explicit (a change set's deleted items) or, in a full data set, objects MCAD no longer has.
    const gone = new Set();
    for (const r of design.removed || []) { const key = keyOf(doc, r, snap); if (key) gone.add(key); }
    if (design.full) {
      // Many MCAD tools leave the flex data out altogether: only a file that has some of it can have lost some.
      if ((design.flex || []).some(f => seen.has(keyOf(doc, f.ident, snap)))) for (const o of [...snap.bends, ...snap.regions, ...snap.stiffeners]) if (!seen.has(o.key)) gone.add(o.key);
      // A hole inside one the design has (a via in a mounting hole, a duplicate via) is part of that opening, not removed.
      // So is one that reaches past a slot by less than the outline of the slot in a STEP file is known to.
      const ends = o => o.slot || [[o.x, o.y], [o.x, o.y]], slip = o => o.slot && design.source === "step" ? tol : same, reach = snap.holes.reduce((m, o) => o.slot ? m : Math.max(m, o.d / 2), 0), slots = snap.holes.filter(o => o.slot && seen.has(o.key));
      const within = h => [holeGrid().query([h.x - reach, h.y - reach, h.x + reach, h.y + reach]), slots].some(list => list.some(o => o !== h && seen.has(o.key) &&
        ends(h).every(p => A().nearSegment(p, ...ends(o)) + h.d / 2 <= o.d / 2 + slip(o))));
      // MCAD may have a hole as a cutout: with one that could not be read, none is known to be gone.
      if (design.scope?.holes !== false && design.holes && design.board?.cutouts !== null) {
        const missing = freeHoles.filter(h => !seen.has(h.key) && !within(h)), kept = design.source === "step" ? unstated(design.holes, matched, snap, missing, add) : null;
        for (const h of missing) if (!kept?.has(h)) gone.add(h.key);
      }
      // A pin or via hole was in the file sent (its key is in the baseline) and is not in this one. The IDX reader leaves it to the board.
      const lost = design.source !== "idx" || !design.holes ? 0 : snap.holes.filter(h => (h.owner || h.via) && !seen.has(h.key) && !gone.has(h.key) && Object.hasOwn(peek(doc)?.baseline?.objects || {}, h.key) && !within(h)).length;
      if (lost) add("info", null, null, "MCAD's file does not have " + lost + (lost === 1 ? " footprint or via hole" : " footprint or via holes") + " sent before (not applied; edit the board if intended).", null, null);
      if (design.scope?.keepouts !== false && design.keepouts) for (const k of snap.keepouts) if (!seen.has(k.key) && !(design.source === "idf" && k.type)) gone.add(k.key); // IDF has no section for a type of its own
    }
    for (const key of gone) {
      const cur = snap.index.get(key);
      if (!cur) continue;
      if (cur.owner) add("info", key, identOf(doc, key), "MCAD removed a footprint hole of " + (snap.index.get(cur.owner)?.ref || "a component") + " (edit the footprint; not applied).", null, null);
      else if (cur.d != null) add("hole-remove", key, identOf(doc, key), ["Remove ", cur.slot ? holeDesc(cur) : [cur.via ? "via Ø" : "hole Ø", length(cur.d)], " at ", where(cur.x, cur.y)], holePayload(cur), null);
      else if (cur.points) add("keepout-remove", key, identOf(doc, key), ["Remove " + (cur.kind === "keepin" ? "keep-in" : "keep-out") + " at ", where(...centroid(cur.points))], areaState(cur), null);
      else if (cur.ref != null || cur.a || cur.area) add("info", key, identOf(doc, key), "MCAD removed " + (cur.ref ?? key.split(":")[0] + " " + cur.name) + " (not applied; delete it in Waffle if intended).", null, null);
    }
    for (const r of refusals(doc, design)) add("info", null, r.ident, r.said?.label ?? r.label, null, null);
    for (const n of design.notes || []) add("info", null, null, Array.isArray(n) ? n : String(n), null, null);
    const holds = v => typeof v === "number" ? A().isCoordinate(v) : v === null || typeof v !== "object" || Object.values(v).every(holds);
    for (const p of out) if (p.kind !== "info" && !holds(p.after)) A().units.record(Object.assign(p, {kind: "info", before: null, after: null, label: ["MCAD states a position or size that no board can hold: ", p.said?.label ?? p.label, " (not applied)."]}), "label");
    // A board can be plain "board" in IDX: then only its objects tell whose file this is.
    const ours = objectsOf(design).filter(i => i !== design.board?.ident && i.scope === SCOPE && i.number), base = peek(doc)?.baseline, sent = base?.objects || {};
    // MCAD worked on what it was sent: an object that is otherwise here by now was changed on both sides.
    if (base && design.source === "idx") for (const p of out) if (p.key && p.kind !== "info") {
      if (sent[p.key] !== hashOf(snap.index.get(p.key))) p.unsent = true;
      // The version MCAD started from (else that of its item) is lower than the last one sent: the two changes crossed.
      if ((p.ident?.from ?? p.ident?.version) < (base.versions?.[p.key] || 1)) p.outdated = true;
    }
    const strange = ours.length && !ours.some(i => snap.index.has(i.number) || Object.hasOwn(sent, i.number));
    const known = objectsOf(design).some(i => i !== design.board?.ident && (keyOf(doc, i, snap) || i.scope === SCOPE && Object.hasOwn(sent, i.number))), other = boardOf(project, doc, design, strange && ours, known);
    if (other) for (const p of out) if (p.kind !== "info") p.board = other;
    if (other || strange) out.unshift({kind: "info", key: null, ident: null, label: other ? "This file was made for the board " + other + ", not for this one." : "None of the file's Waffle objects are on this board: it may belong to another board.", before: null, after: null, ...(other && {board: other})});
    return out;
  }
  // The note of a reader about cutouts it could not read: its board has cutouts: null then.
  const unreadCutouts = n => (n === 1 ? "A cutout" : n + " cutouts") + " of the board could not be read, so the board keeps its own cutouts, and holes missing from the file are not proposed for removal.";
  // The name of the board a file was made for when that is another one: the file says which, or its objects are there.
  // known: an identifier in the file is of this board, which may be a copy of the one the file names.
  function boardOf(project, doc, design, objects, known) {
    const id = design.board?.document, ids = new Set((objects || []).map(i => String(i.number).split("/")[0]));
    const found = project.documents.find(d => d !== doc && d.kind === "pcb" && (id ? d.id === id : (d.items || []).some(i => ids.has(i.id))));
    return found || id && ![doc.id, peek(doc)?.baseline?.board].includes(id) && !known ? String(found?.name || design.board?.name || id) : null;
  }
  // Another tool can measure a STEP file from an origin of its own: Altium from the board's, which Waffle keeps, KiCad from
  // the drill origin when asked. The design in the board's coordinates: moved when its outline or its holes only then fit.
  // Waffle's own file is in the board's coordinates, so there an outline that no hole goes with is one that MCAD moved.
  function atOrigin(doc, design, snap, tol) {
    const file = design.board, now = file && materialOf(file.outline, file.cutouts || []).outline, was = boardMaterial(snap).outline;
    if (!now || samePoly(now, was, tol)) return design;
    const corner = P => P.reduce(([a, b], [x, y]) => [Math.min(a, x), Math.min(b, y)], [Infinity, Infinity]), a = corner(now), b = corner(was), moved = (P, [dx, dy]) => P.map(([x, y]) => [r4(x + dx), r4(y + dy)]);
    const grid = G.WaffleSpatial.create(snap.holes, h => [h.x, h.y, h.x, h.y], 1);
    const held = ([dx, dy]) => (design.holes || []).filter(h => grid.query([h.x + dx - tol, h.y + dy - tol, h.x + dx + tol, h.y + dy + tol]).some(o => Math.abs(o.d - h.d) <= 0.01)).length, here = held([0, 0]);
    const proven = by => held(by) > here, fits = by => proven(by) || !here && !design.ours && samePoly(moved(now, by), was, tol);
    const own = Array.isArray(doc.origin) && doc.origin.every(fin) && doc.origin.some(v => v) && fits(doc.origin), by = own ? doc.origin : [b[0] - a[0], b[1] - a[1]];
    if (!own && !(samePoly(moved(now, by), was, tol) && fits(by))) return design;
    const shift = [bare(by[0]), ", ", length(by[1])], from = own ? "the board's origin" : "an origin of its own";
    const all = list => list?.map(c => moved(c, by));
    return {...design, board: {...file, outline: moved(file.outline, by), cutouts: all(file.cutouts), pockets: all(file.pockets), edges: all(file.edges)}, holes: design.holes?.map(h => ({...h, x: r4(h.x + by[0]), y: r4(h.y + by[1])})),
      notes: [...(design.notes || []), proven(by) ? ["The file is measured from " + from + ": it was moved by ", shift, " to compare."]
        : ["The outline in the file has the board's shape at another place, and no hole tells why. The file is taken to be measured from " + from + " and was moved by ", shift, " to compare; if MCAD moved the board, move it in Waffle."]]};
  }
  // Which of the board's holes missing in a STEP file it only leaves out, as an export without vias, without holes or with
  // a smallest drill does: those of a size it has none of, or next to none, when it lacks every smaller size too. Vias are
  // judged by the vias, as the pins may be there without them; the other holes by all that the file has.
  function unstated(holes, {keyOf, found}, snap, missing, add) {
    const lost = new Set(missing), more = holes.filter(h => !keyOf(h)); // one that moved is a new hole of the file
    const leftOut = (list, all) => {
      const sizes = new Map(), at = h => { const d = r4(h.d); if (!sizes.has(d)) sizes.set(d, {d, has: 0, lacks: 0}); return sizes.get(d); };
      for (const h of all) at(h).has += found.has(h.key);
      for (const h of list) at(h).lacks += lost.has(h);
      const bySize = [...sizes.values()].sort((a, b) => a.d - b.d);
      for (const h of more) { const n = bySize.find(n => Math.abs(n.d - h.d) <= 0.01); if (n) n.has++; }
      const known = bySize.find(n => n.has * 10 > n.lacks)?.d ?? Infinity;
      return list.filter(h => lost.has(h) && r4(h.d) < known);
    };
    const vias = snap.holes.filter(h => h.via), kept = [...leftOut(vias, vias), ...leftOut(missing.filter(h => !h.via), snap.holes)];
    for (const [one, many, list] of [["via", "vias", kept.filter(h => h.via)], ["hole", "holes", kept.filter(h => !h.via)]]) if (list.length)
      add("info", null, null, ["The file leaves out " + list.length + " " + (list.length === 1 ? one : many) + " (", [...new Set(list.map(h => r4(h.d)))].slice(0, 5).flatMap((d, i, all) => [i ? ", Ø" : "Ø", i === all.length - 1 ? length(d) : bare(d)]), "), as an export without them does (not applied; delete in Waffle if intended)."], null, null);
    return new Set(kept);
  }
  // What a STEP file shows otherwise than the board has it, so that it is no change made in MCAD: a hole outside the
  // material shows nowhere; slots and holes that meet each other, a cutout or the edge are one opening.
  function asExported(design, snap, seen, tol) {
    const b = snap.board, W = G.WaffleGeometry, file = design.board, at = h => [h.x, h.y, h.x, h.y];
    let drawn = null; // made at the first hole without a match
    const shown = h => (drawn ||= G.WaffleSpatial.create(design.holes || [], at, 1)).query([h.x - tol, h.y - tol, h.x + tol, h.y + tol]).some(d => !d.slot && Math.hypot(d.x - h.x, d.y - h.y) <= tol);
    let lost = snap.holes.filter(h => !seen.has(h.key) && (h.slot || !shown(h)));
    if (!lost.length || !(file?.outline?.length >= 3)) return design;
    const edges = [b.outline, ...b.cutouts], within = (p, rings) => rings.some(r => W.inRingAt(p[0], p[1], r)), solid = p => within(p, [b.outline]) && !within(p, b.cutouts);
    const segments = G.WaffleSpatial.create(edges.flatMap(r => r.map((p, i) => [p, r[(i + 1) % r.length]])), A().bounds);
    // How far (x, y) is from the board's edges, up to r.
    const edge = ([x, y], r) => segments.query([x - r, y - r, x + r, y + r]).reduce((d, [p, q]) => Math.min(d, A().nearSegment([x, y], p, q)), r);
    const filled = p => within(p, [file.outline]) && !within(p, file.cutouts || []) && !(design.holes || []).some(d => Math.hypot(d.x - p[0], d.y - p[1]) <= d.d / 2);
    lost = lost.filter(h => {
      if (h.slot ? !holeRing(h).every(p => !solid(p) || edge(p, tol) < tol) : solid([h.x, h.y]) || edge([h.x, h.y], h.d / 2) < h.d / 2 - tol) return true;
      if (filled([h.x, h.y])) return true;
      seen.add(h.key); return false;
    });
    const ends = h => h.slot || [[h.x, h.y], [h.x, h.y]], far = lost.reduce((m, h) => Math.max(m, h.d / 2 + (h.slot ? Math.hypot(h.slot[1][0] - h.slot[0][0], h.slot[1][1] - h.slot[0][1]) / 2 : 0)), 0);
    const places = G.WaffleSpatial.create(lost, at, 1), meets = (h, o) => W.polylineDistance(ends(h), ends(o)) < (h.d + o.d) / 2;
    const around = h => places.query([h.x - 2 * far, h.y - 2 * far, h.x + 2 * far, h.y + 2 * far]).filter(o => o !== h && meets(h, o));
    let openings = lost.filter(h => h.slot || edge([h.x, h.y], h.d / 2) < h.d / 2 || around(h).length).map(h => ({h, ring: holeRing(h)}));
    // The ones the file has: what shows of an opening in the material, outside the others, is on an edge of the file.
    const rings = [file.outline, ...(file.cutouts || [])], ringAt = new Map(openings.map(o => [o.h, o.ring]));
    openings = openings.filter(({h, ring}) => { const others = around(h).map(o => ringAt.get(o)).filter(Boolean); return ring.every(p => !solid(p) || within(p, others) || edge(p, tol) < tol || rings.some(r => polyDist(p, r) <= tol)); });
    if (!openings.length) return design;
    openings.push(...b.cutouts.map(ring => ({ring})));
    // By their exact contours: chords can miss an edge that the circle just crosses.
    const written = materialOf(b.outline, openings.map(({h, ring}) => h ? holeContour(h) : ring)), plain = boardMaterial(snap), holds = (area, ring) => ring.every(p => within(p, [area]) || polyDist(p, area) <= tol), board = {...file};
    if (board.cutouts) board.cutouts = board.cutouts.flatMap(c => {
      const area = !b.cutouts.some(q => samePoly(c, q, tol)) && written.cutouts.find(w => samePoly(c, w, tol)), parts = area ? openings.filter(o => holds(area, o.ring)) : [];
      for (const {h} of parts) if (h) seen.add(h.key);
      return parts.length ? parts.filter(o => !o.h).map(o => o.ring) : [c];
    });
    if (!samePoly(written.outline, plain.outline, tol) && samePoly(board.outline, written.outline, tol)) {
      board.outline = plain.outline;
      for (const {h} of openings) if (h && !within([h.x, h.y], [written.outline])) seen.add(h.key);
    }
    return {...design, board};
  }
  // A STEP file shows blind and buried holes and back-drills by openings that go only part of the way through the board: round
  // ones (holes marked partial), others where several holes meet (board.pockets), and an outline that is notched at some depths
  // (board.edges). The board's holes in them are seen. Returns the middle of each opening that no holes of the board make up.
  function partOfTheWay(doc, design, snap, {seen, tol, keyOf, found, holeGrid}) {
    const {pockets = [], edges = []} = design.board || {}, round = (design.holes || []).filter(h => h.partial && !keyOf(h)), W = G.WaffleGeometry;
    if (!pockets.length && !edges.length && !round.length) return [];
    let vias = null; // by id, for their back-drills
    const bores = h => { vias ||= new Map(doc.items.filter(i => i.kind === "via").map(i => [i.id, i])); return [h.d, ...A().backdrillsOf(vias.get(h.key)).map(b => b.diameter)]; };
    const off = (p, h, d) => Math.abs(A().nearSegment(p, ...h.slot || [[h.x, h.y], [h.x, h.y]]) - d / 2) <= tol, holds = (area, p) => W.inRingAt(p[0], p[1], area) || polyDist(p, area) <= tol;
    const left = round.filter(h => !holeGrid().query([h.x - tol, h.y - tol, h.x + tol, h.y + tol]).some(o => bores(o).some(d => Math.abs(d - h.d) <= tol))).map(h => [h.x, h.y]);
    for (const area of pockets) {
      const inside = holeGrid().query(A().bounds(area)).filter(h => holeRing(h).every(p => holds(area, p)));
      for (const h of inside) { seen.add(h.key); found.add(h.key); }
      if (!area.every(p => inside.some(h => bores(h).some(d => off(p, h, d))) || snap.board.cutouts.some(c => polyDist(p, c) <= tol))) left.push(centroid(area));
    }
    if (edges.length) for (const h of snap.holes) if (!seen.has(h.key)) {
      const ring = holeRing(h);
      if (edges.some(edge => ring.every(p => !W.inRingAt(p[0], p[1], edge) || polyDist(p, edge) <= tol))) seen.add(h.key);
    }
    return left;
  }
  const byText = (a, b) => a < b ? -1 : +(a > b);
  const fmt = v => String(Math.round(v * 1000) / 1000);
  // The identifiers of every object a design speaks of.
  const objectsOf = design => [design.board, ...["parts", "holes", "keepouts", "flex"].flatMap(k => design[k] || [])].map(o => o?.ident).concat(design.removed || []).filter(Boolean);

  // ---------------------------------------------------------------- inbox
  // Which proposals of earlier files, each without an object of the board, the new ones of a file replace. Without an
  // identifier a new object is known by its kind and place: a keep-out by its shape, a hole by the material it takes.
  // Holes are paired one to one with those of each earlier file, the closest first: one repeated as it was is that hole
  // and no other, one moved or resized is the hole it overlaps most nearly. What is left was not spoken of.
  function restated(list, earlier) {
    const out = new Set(), named = p => !!p.ident?.number, of = (from, kind) => from.filter(p => p.kind === kind && !p.key && p.after);
    const boxOf = (points, m) => points.reduce((b, [x, y]) => [Math.min(b[0], x - m), Math.min(b[1], y - m), Math.max(b[2], x + m), Math.max(b[3], y + m)], [Infinity, Infinity, -Infinity, -Infinity]);
    const outline = p => boxOf(p.after.points, 0.01), areas = G.WaffleSpatial.create(of(list, "keepout-add"), outline, 1);
    for (const p of of(earlier, "keepout-add")) if (areas.query(outline(p)).some(q => !(named(p) && named(q)) && q.after.kind === p.after.kind &&
      outline(p).every((v, i) => Math.abs(v - outline(q)[i]) <= 0.01) && samePoly(q.after.points, p.after.points))) out.add(p);
    const ends = h => h.slot ? [h.slot[0], h.slot.at(-1)] : [[h.x, h.y], [h.x, h.y]], reach = ({after}) => boxOf(ends(after), after.d / 2);
    const span = (p, h) => h.slot ? A().nearSegment(p, ...ends(h)) : Math.hypot(p[0] - h.x, p[1] - h.y);
    // Holes that only touch are two.
    const overlap = (a, b) => Math.min(span([a.x, a.y], b), ...a.slot ? ends(a).map(p => span(p, b)) : [], ...b.slot ? ends(b).map(p => span(p, a)) : []) < (a.d + b.d) / 2 - 0.01;
    const apart = (a, b) => {
      const [p, q] = ends(a), [r, s] = ends(b), d = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]);
      return Math.min(Math.max(d(p, r), d(q, s)), Math.max(d(p, s), d(q, r))) + Math.abs(a.d - b.d) / 2 + (!!a.plated === !!b.plated ? 0 : 0.01);
    };
    // Equal new holes are one entry.
    const equal = new Map(), nameOf = ({after: h}) => JSON.stringify([h.x, h.y, h.d, !!h.plated, h.slot]);
    for (const p of of(list, "hole-add")) { const name = nameOf(p) + named(p), e = equal.get(name); if (e) e.count++; else equal.set(name, {name, after: p.after, named: named(p), count: 1, used: new Map(), repeated: 0}); }
    const pair = (p, e, same) => {
      const n = Math.max(e.used.get(p.batch) || 0, same ? 0 : e.repeated);
      if (out.has(p) || n >= e.count) return;
      out.add(p); e.used.set(p.batch, n + 1);
      if (same) e.repeated = Math.max(e.repeated, n + 1);
    };
    const waiting = equal.size ? of(earlier, "hole-add").map(p => ({p, name: nameOf(p)})) : [];
    for (const {p, name} of waiting) for (const other of [true, false]) { const e = !(other && named(p)) && equal.get(name + other); if (e) pair(p, e, true); }
    const left = waiting.filter(({p}) => !out.has(p)).sort((a, b) => byText(a.name, b.name)), holes = G.WaffleSpatial.create([...equal.values()], reach, 1), pairs = [];
    // Holes overlap few others. Of thousands in one heap not all are compared: one left over only waits on.
    let work = 0;
    for (const {p, name} of left) if (work < 500000) {
      const near = holes.query(reach(p));
      work += near.length;
      for (const e of near) if (!(e.named && named(p)) && overlap(e.after, p.after)) pairs.push({by: apart(e.after, p.after), name, p, e});
    }
    for (const {by, p, e} of pairs.sort((a, b) => a.by - b.by || byText(a.name, b.name) || byText(a.e.name, b.e.name))) pair(p, e, by <= 0.02);
    return out;
  }
  // Store a received design's proposals (call inside edit()). meta: {file, at, source}.
  function receive(project, doc, design, meta = {}) {
    const seen = new Set(), list = compare(project, doc, design, {...meta, seen}), refused = refusals(doc, design), m = store(doc);
    resend(doc, refused);
    m.inbox ||= []; m.received ||= [];
    const batch = "b" + (m.received.reduce((n, r) => Math.max(n, +String(r.batch).slice(1) || 0), 0) + 1);
    let n = m.inbox.reduce((k, p) => Math.max(k, +String(p.id).replace(/^\D+/, "") || 0), 0);
    // A newer file supersedes the pending proposals of earlier files from the same source: all of them when it
    // states the whole board, else only those of the objects it speaks of (a response speaks of none).
    const id = i => identKey(i.scope || "", i.number), spoken = new Set(objectsOf(design).map(id));
    for (const p of list) if (p.key) seen.add(p.key);
    const mine = m.inbox.filter(p => p.source === (design.source || meta.source)), told = p => p.ident?.number && spoken.has(id(p.ident));
    const known = new Set(mine.filter(told).map(p => id(p.ident)));
    const again = design.source === "idx" && !design.full ? restated(list.filter(p => !(told(p) && known.has(id(p.ident)))), mine.filter(p => !told(p))) : null;
    for (const p of mine) if (p.status === "pending" && (!again || told(p) || (p.key ? seen.has(p.key) : again.has(p)))) p.status = "superseded";
    m.inbox = m.inbox.filter(p => p.status !== "superseded");
    const proposals = list.map(p => ({id: "p" + (++n), batch, source: design.source || meta.source || "idx", ...p, status: p.kind === "info" ? "info" : "pending"}));
    m.inbox.push(...proposals);
    if (m.inbox.length > MAX_INBOX) m.inbox = m.inbox.slice(-MAX_INBOX);
    m.received.push({batch, file: String(meta.file || ""), kind: design.kind || "baseline", source: design.source || meta.source || "idx", at: String(meta.at || ""),
      count: proposals.length, header: design.header ? {system: design.header.system || "", creator: design.header.creator || "", transaction: design.header.transaction || ""} : null,
      responses: (design.responses || []).length ? design.responses.slice(0, 2000) : undefined, ...(refused.length && {refused: refused.slice(0, 2000).map(r => ({number: r.ident.number, label: r.name, comment: r.comment}))})});
    if (m.received.length > 1000) m.received = m.received.slice(-1000);
    return {batch, proposals, refused};
  }
  const find = (doc, id) => (peek(doc)?.inbox || []).find(p => p.id === id) || null;
  function pending(doc) { return (peek(doc)?.inbox || []).filter(p => p.status === "pending"); }
  // The decisions a response can carry, all or those on one received file (answered: a response with it was exported), and
  // the files that have some not answered yet.
  const decisions = (doc, batch) => (peek(doc)?.inbox || []).filter(p => (p.status === "accepted" || p.status === "rejected") && p.ident?.number && (!batch || p.batch === batch));
  const unanswered = doc => [...new Set(decisions(doc).filter(p => !p.answered).map(p => p.batch))];
  function answered(doc, batches) { for (const batch of batches) for (const p of decisions(doc, batch)) p.answered = true; }

  // ---------------------------------------------------------------- apply
  const newId = () => A()?.id ? A().id() : "m" + Math.random().toString(36).slice(2, 12);
  // Many tools write a curve as short lines: runs of lines are fitted with arcs, the arcs the file states stay as they are.
  // An arc further from its lines than two outlines may be apart would change the shape, and the file would propose it again.
  function fitRuns(contour, chordTolerance) {
    const B = BS(), at = contour.findIndex(s => s.kind === "arc"), out = [], fit = {fitArcs: true, chordTolerance};
    if (at < 0) return B.polySegments(contour.map(s => s.a), true, fit);
    let run = [];
    const flush = () => { out.push(...B.polySegments(run, false, fit)); run = []; };
    for (const s of [...contour.slice(at), ...contour.slice(0, at)]) if (s.kind === "arc") { flush(); out.push(s); } else run.push(...run.length ? [s.b] : [s.a, s.b]);
    flush();
    return out;
  }
  function setOutline(doc, {after, before, source}) {
    const B = BS();
    if (!B) { doc.outline = after.outline.map(p => [p[0], p[1]]); return; }
    // A contour the proposal leaves alone keeps the board's own segments, points and voids, untouched.
    const tol = matchTolerance(source), own = joined(B.current(doc)), outline = doc.outline, used = new Set(), flat = c => B.flattenContour(c);
    const segments = (points, exact) => exact?.length ? fitRuns(exact, tol) : B.polySegments(points, true, {fitArcs: true, chordTolerance: tol});
    const keep = own && samePoly(flat(own.contour), after.outline), mine = (own?.cutouts || []).map(flat);
    const exact = after.cutoutContours?.length === (after.cutouts || []).length ? after.cutoutContours : [];
    // A proposal made before islands were written has the cutout alone on both of its sides.
    const alone = mine.map((_, i) => { const r = B.cutoutRegion(own, i); return r && flat(r.contour); });
    const kept = (after.cutouts || []).map(c => {
      const same = before?.cutouts?.some(b => samePoly(b, c)), k = mine.findIndex((q, i) => !used.has(i) && (samePoly(q, c) || same && alone[i] && samePoly(alone[i], c)));
      used.add(k); return k;
    });
    // An island in a changed cutout is a loop that the file joins to it. Arcs are fitted to the loops, not to the ring: they would
    // part the two ends of the line that joins them, and the next file would not find the island.
    const raw = i => exact[i]?.length ? exact[i] : B.polySegments(after.cutouts[i], true);
    const apart = (after.cutouts || []).map((c, i) => kept[i] >= 0 ? null : G.WaffleBoardShapeSources.cutApart(raw(i)));
    const shape = B.apply(doc, {contour: keep ? own.contour : segments(after.outline, after.contour),
      cutouts: (after.cutouts || []).map((c, i) => kept[i] >= 0 ? own.cutouts[kept[i]] : apart[i] ? raw(i) : segments(c, exact[i]))}, "mcad");
    if (keep) { shape.contour = own.contour; doc.outline = outline; shape.sig = B.signature(outline); }
    kept.forEach((k, i) => {
      if (k < 0) {
        if (apart[i]) G.WaffleBoardShapeSources.keepIslands(shape, i, fitRuns(apart[i].contour, tol), apart[i].cutouts.map(l => fitRuns(l, tol)), shape.cutouts[i]);
        return;
      }
      shape.cutouts[i] = own.cutouts[k];
      const region = B.cutoutRegion(own, k);
      if (region) (shape.cutoutRegions ||= {})[i] = region;
    });
  }
  function apply(project, doc, p) {
    if (!p.id) pcbOf(project, doc);
    else if (pendingProposal(project, doc, p.id) !== p) throw Error("This MCAD proposal does not belong to this board.");
    const moves = new Map(), done = applyProposal(project, doc, p, moves);
    return moves.size ? placeAll(project, doc, moves) : done;
  }
  function placeAll(project, doc, moves) {
    const base = peek(doc)?.baseline;
    // A baseline up to 0.8.9 does not say which outlines were sent from the bottom: the sides do, until one changes.
    if (base && !Array.isArray(base.below)) base.below = doc.items.filter(i => i.layer === "Bottom" && Object.hasOwn(base.objects, i.id)).map(i => i.id);
    return {placed: G.WaffleBoardEdit.place(doc, project, [...moves].map(([id, to]) => ({id, to})))};
  }
  const batchContext = doc => G.WafflePartBody.itemBatch(doc, d => peek(d)?.ids, identKey);
  // moves: a Map that takes a component's new place (id -> to), for one placement of them all (placeAll).
  function applyProposal(project, doc, p, moves, batch = null) {
    const item = id => batch ? batch.items.get(id) : doc.items.find(i => i.id === id), ownersOf = key => batch ? batch.areaItems(key) : areaItems(doc, key);
    switch (p.kind) {
      case "place": {
        const part = item(p.key);
        if (part?.kind !== "part") throw Error("The component " + (p.ref || p.key) + " is no longer on the board.");
        // A pending move can outlive its baseline, or the fitted state can change in place.
        const variant = variantOf(project, p.source === "idx" ? baselineVariant(project, doc) : undefined);
        if (variant !== (p.variant ?? null) || (G.WaffleVariants && !G.WaffleVariants.includer(project, variant)(part)))
          throw Error("This placement no longer matches the assembly variant. Import the MCAD changes again.");
        moves.set(part.id, p.after); return {};
      }
      case "outline": setOutline(doc, p); return {outline: true};
      case "hole-add": {
        const a = p.after, s = a.slot ? slotMetrics(a.d, a.slot) : null;
        const w = s ? (a.plated ? r4(s.length + 0.6) : s.length) : (a.plated ? r4(a.d + 0.6) : a.d);
        const h = a.plated ? r4(a.d + 0.6) : a.d;
        const it = {id: newId(), kind: "pad", number: "", x: a.x, y: a.y, w, h, drill: a.d,
          ...(s && {slotLength: s.length, angle: s.angle}), shape: s ? "oval" : "round", layer: "Multi", net: ""};
        if (!a.plated) it.plated = false;
        doc.items.push(it); batch?.add([it]);
        remember(doc, it.id, p.ident);
        p.created = it.id;
        return {added: it.id};
      }
      case "hole-change": {
        const pad = item(p.key);
        if (!pad) throw Error("The hole is no longer on the board.");
        const a = p.after, k = pad.drill > 0 ? a.d / pad.drill : 1;
        pad.x = a.x; pad.y = a.y;
        if (pad.kind === "via") { pad.drill = a.d; pad.diameter = r4(Math.max(a.d, pad.diameter * k)); return {changed: pad.id}; }
        if (a.slot) {
          const s = slotMetrics(a.d, a.slot);
          const oldLen = pad.slotLength > pad.drill ? pad.slotLength : pad.drill;
          const curSlotAngle = pad.shape === "rect" && pad.slotAngle != null ? norm((pad.angle || 0) + pad.slotAngle) : norm(pad.angle || 0);
          const turn = norm(s.angle - curSlotAngle);
          const rotated = turn !== 0 && turn !== 180;
          const alongW = pad.shape === "rect" && pad.slotAngle != null ? pad.w >= pad.h : true;
          const lenMargin = Math.max(0, (alongW ? pad.w : pad.h) - oldLen), widMargin = Math.max(0, (alongW ? pad.h : pad.w) - (pad.drill || a.d));
          pad.drill = a.d;
          pad.slotLength = s.length;
          if (pad.shape === "rect" && pad.slotAngle != null && (Math.abs(pad.w - pad.h) <= 1e-6 || !rotated)) {
            pad.slotAngle = norm(s.angle - (pad.angle || 0));
          } else { pad.angle = rotated && pad.shape === "rect" && pad.slotAngle != null ? norm((pad.angle || 0) + turn) : s.angle; if (!rotated || pad.shape !== "rect" || pad.slotAngle == null) delete pad.slotAngle; }
          const newW = r4(Math.max(s.length, s.length + lenMargin)), newH = r4(Math.max(a.d, a.d + widMargin));
          if (pad.shape === "rect" && pad.slotAngle != null && !alongW) { pad.h = newW; pad.w = newH; }
          else { pad.w = newW; pad.h = newH; }
          if (!pad.shape || pad.shape === "round") pad.shape = "oval";
        } else {
          pad.drill = a.d; pad.w = r4(Math.max(a.d, pad.w * k)); pad.h = r4(Math.max(a.d, pad.h * k));
          delete pad.slotLength; delete pad.slotAngle;
        }
        if (a.plated === false) pad.plated = false; else delete pad.plated;
        return {changed: pad.id};
      }
      case "keepout-add": {
        const a = p.after, layer = COPPER(a.layer) ? a.layer : "Keepout";
        const made = areasOf(a).map(area => {
          const it = {id: newId(), kind: "graphic", layer, points: [], fill: true, closed: true, width: 0, mcadKind: a.kind || "component", ...(a.type && {mcadType: a.type})};
          restrict(it, it.mcadKind, a.type);
          if (layer !== "Keepout") it.keepout = true;
          return setArea(it, area);
        });
        doc.items.push(...made); batch?.add(made);
        p.created = made[0].id;
        remember(doc, p.created, p.ident);
        if (made.length > 1) joinAreas(doc, p.created, made, batch);
        return {added: made.map(it => it.id)};
      }
      case "keepout-change": {
        const a = p.after, areas = areasOf(a), mine = (p.source === "idx" ? ownersOf(p.key) : [p.key]).map(item).filter(Boolean), [first] = mine;
        if (!first) throw Error("The keep-out is no longer on the board.");
        // A keep-out drawn here keeps what it blocks until MCAD makes it another kind of area.
        const kind = a.kind || first.mcadKind || "component", other = kind !== keepoutKind(first) || a.type !== first.mcadType;
        const now = areas.map((area, i) => mine[i] || {...A().clone(first), id: newId()}), made = now.slice(mine.length), extra = mine.slice(now.length).map(i => i.id);
        now.forEach((k, i) => {
          if (other || i >= mine.length) restrict(k, kind, a.type);
          k.mcadKind = kind;
          if (a.type) k.mcadType = a.type; else delete k.mcadType;
          setArea(k, areas[i]);
        });
        if (batch) { batch.drop(extra); doc.items.push(...made); batch.add(made); } else doc.items = doc.items.filter(i => !extra.includes(i.id)).concat(made);
        const v0 = doc.mcad?.ids?.[p.key];
        for (const id of extra) if (id !== p.key) delete doc.mcad.ids[id];
        if (extra.length && v0?.i != null) batch?.delAreaIds(v0.s, v0.n);
        if (made.length) joinAreas(doc, p.key, now, batch);
        return {changed: now.slice(0, mine.length).map(k => k.id), ...(made.length && {added: made.map(k => k.id)}), ...(extra.length && {removed: extra})};
      }
      case "hole-remove": case "keepout-remove": {
        const gone = p.source === "idx" ? ownersOf(p.key) : [p.key], prev = doc.items.length;
        const removed = batch ? batch.drop(gone) : (doc.items = doc.items.filter(i => !gone.includes(i.id)), prev - doc.items.length);
        if (!removed) throw Error("It is no longer on the board.");
        // The first of an area's items goes on naming the others, as when it is deleted on the board.
        if (doc.mcad?.ids) { const v0 = doc.mcad.ids[p.key], rest = ownersOf(p.key).some(id => !gone.includes(id) && item(id)); for (const id of gone) if (!rest || doc.mcad.ids[id]?.i !== 0) delete doc.mcad.ids[id]; if (v0?.i != null) batch?.delAreaIds(v0.s, v0.n); }
        return {removed: gone};
      }
      case "info": return {};
      default: throw Error("Unknown MCAD proposal " + p.kind + ".");
    }
  }
  // An area's outline and heights on its item, and the items of one area under the identifier of the one that names it.
  function setArea(it, {points, z0, z1}) {
    it.points = points.map(q => [q[0], q[1]]);
    if (z1 != null || z0) it.mcadZ = [z0 || 0, z1 ?? null]; else delete it.mcadZ;
    // The mark says that the space from the board up to z1 is barred. Without it, [0, z1] may be a height that parts may
    // have: Waffle 0.8.9 and earlier stored that of an IDF file so.
    if (it.mcadKind === "component" && !(z0 > 0) && z1 != null) it.mcadVolume = true; else delete it.mcadVolume;
    return it;
  }
  function joinAreas(doc, key, items, batch = null) {
    const {scope, number} = identOf(doc, key), ids = store(doc).ids ||= {};
    let n = (batch ? batch.areaItems(key) : areaItems(doc, key)).reduce((n, k) => Math.max(n, ids[k]?.i || 0), 0);
    ids[key] = {s: scope, n: number, i: 0};
    for (const {id} of items) if (id !== key) ids[id] ??= {s: scope, n: number, i: ++n};
    batch?.setAreaIds(scope, number, [key, ...items.map(it => it.id)]);
  }
  function pendingProposal(project, doc, id, inboxById = null) {
    if (!inboxById) pcbOf(project, doc);
    const p = inboxById ? inboxById.get(id) : find(doc, id);
    if (!p) throw Error("MCAD proposal " + id + " does not belong to this board.");
    if (p.status !== "pending") throw Error("This proposal was already " + p.status + ".");
    return p;
  }
  // Accepts proposals, the components they move placed together. report(error, id) hears of one that can't be; it stays
  // pending. bulk: the ids are all there are, so none of them was chosen. Returns {results: what they changed, accepted: [id]}.
  function acceptAll(project, doc, ids, report, bulk = ids.length > 1) {
    const done = [], results = [], moves = new Map(), batch = ids.length > 1 ? batchContext(doc) : null, inboxById = batch ? new Map((peek(doc)?.inbox || []).map(p => [p.id, p])) : null;
    const index = () => { batch?.flush(); return snapshot(project, doc, opts).index; };
    let opts, was, now, renew, validBoard = false;
    for (const id of ids) try {
      if (inboxById && !validBoard) { pcbOf(project, doc); validBoard = true; }
      const p = pendingProposal(project, doc, id, inboxById);
      if (p.choice && bulk) throw Error("MCAD has this component in several places. Accept the one you want on its own.");
      const owners = batch ? batch.areaItems(String(p.key).split("/")[0]) : areaItems(doc, String(p.key).split("/")[0]), locked = batch ? owners.map(oid => batch.items.get(oid)).find(i => i && Waffle.locks.is(i)) : doc.items.find(i => owners.includes(i.id) && Waffle.locks.is(i));
      if (locked) throw Error(Waffle.locks.message([locked]));
      // A move shares a hash with the package and height, an outline with the
      // board constraints. Advance only a clean IDX object, so local changes
      // still go out with the next change set. Other imports never settle IDX.
      const base = p.source === "idx" && peek(doc)?.baseline;
      if (base) opts ??= baselineOptions(project, doc);
      const prior = base && p.key && base.objects[p.key];
      const before = prior && (was ??= index()).get(p.key);
      const dirty = before && hashOf(before) !== prior;
      if (p.kind.endsWith("-add")) renew ??= goneIdents(doc, batch);
      results.push(applyProposal(project, doc, p, moves, batch));
      if (p.created) renew(p.created, p.ident);
      p.status = "accepted";
      if (p.choice) for (const q of pending(doc)) if (q.choice && q.batch === p.batch && q.key === p.key) Object.assign(q, {status: "rejected", comment: "Another place was accepted."});
      done.push({p, base, before, dirty});
    } catch (e) { report(e, id); }
    batch?.flush();
    if (moves.size) results.push(placeAll(project, doc, moves));
    for (const {p, base, before, dirty} of done) {
      // The accepted version is MCAD's: the next change sent from here is the one after it.
      const sent = base && (p.created || p.key), version = p.ident?.version;
      if (sent && Number.isSafeInteger(version) && version > ((base.versions ||= {})[sent] || 1)) base.versions[sent] = version;
      if (dirty && (now ??= index()).has(p.key)) {
        // The old hash is no longer MCAD's state either. Force one resend even
        // if the user restores the original placement before the next export.
        base.objects[p.key] = "pending";
      } else if (base && (p.created || before)) {
        const key = p.created || p.key, after = (now ??= index()).get(key);
        if (after) base.objects[key] = hashOf(after);
        else delete base.objects[key];
      }
      // The component's holes that the file has at its new place too are settled with it.
      if (base && was) for (const [key, version] of p.holes || []) {
        const old = was.get(key), after = (now ??= index()).get(key);
        if (!old || !after || hashOf(old) !== base.objects[key]) continue;
        base.objects[key] = hashOf(after);
        if (Number.isSafeInteger(version) && version > ((base.versions ||= {})[key] || 1)) base.versions[key] = version;
      }
    }
    return {results, accepted: done.map(d => d.p.id)};
  }
  const accept = (project, doc, id) => Object.assign({}, ...acceptAll(project, doc, [id], e => { throw e; }).results);
  function reject(project, doc, id, comment) {
    const p = pendingProposal(project, doc, id);
    p.status = "rejected";
    if (comment) p.comment = String(comment).slice(0, 500);
    return {};
  }
  // A copy of the project with the given proposals applied (preview, diff view). Failures are skipped.
  function preview(project, doc, ids) {
    pcbOf(project, doc);
    const copy = JSON.parse(JSON.stringify(project)), d = pcbOf(copy, doc.id);
    const want = new Set(ids || pending(doc).map(p => p.id)), errors = [], moves = new Map(), batch = batchContext(d);
    for (const p of (d.mcad?.inbox || [])) if (want.has(p.id) && p.status === "pending" && (ids || !p.choice)) { try { applyProposal(copy, d, p, moves, batch); p.status = "accepted"; } catch (e) { errors.push(p.id + ": " + e.message); } }
    batch.flush();
    placeAll(copy, d, moves);
    // The review shows the board's changes, not those of the exchange record.
    if (d.mcad) d.mcad = A().clone(doc.mcad);
    return {project: copy, doc: d, errors};
  }
  // The nets each proposed place or hole touches, {nets: those of its own pads, near: [{net, id, distance}]}: the copper of
  // other nets that is closer to it there than its Clearance rule allows, each net once. Poured copper is not counted: it is
  // poured again. Null for a proposal that moves no copper or hole. Needs WaffleRules. The board's copper is read once for all
  // of them, and only that of the objects that can be in reach.
  function affected(project, doc, proposals) {
    const R = G.WaffleRules, grid = features => G.WaffleSpatial.create(features, f => f.box), grow = (b, r) => [b[0] - r, b[1] - r, b[2] + r, b[3] + r];
    const features = (d, library, items) => { const g = R.kit.extract({...d, items}, new Map(library.map(d => [d.id, d])), {silk: false}); return g.copper.concat(g.holes); };
    const items = new Map(doc.items.map(i => [i.id, i]));
    const moved = proposals.map(p => {
      const place = p.kind === "place", item = p.key && items.get(p.key);
      if (!p.after || !(place || p.kind === "hole-add" || p.kind === "hole-change") || !item && p.kind !== "hole-add") return null;
      // The moved object alone, on a board of its own with a library of its own, to which a flip adds.
      const board = {...doc, items: item ? [A().clone(item)] : [], pcbDrawing: undefined, mcad: undefined}, own = {...project, library: [...project.library]};
      if (place) placeAll(own, board, new Map([[p.key, p.after]])); else applyProposal(own, board, {...p});
      return features(board, own.library, board.items);
    });
    if (!moved.some(Boolean)) return moved;
    const resolve = R.resolver(doc, {project}), reach = resolve.clearanceMax, places = grid(moved.flatMap(m => m || []));
    // Lines and fills are most of a large board, and their extent is that of their points. 0.01: the chords of an arc.
    const far = i => (i.kind === "track" || i.kind === "graphic") && i.points?.length && !places.query(grow(A().bounds(WaffleGeometryCurves.pathPoints(i, .01)), reach + (i.width || 0) / 2 + .01)).length;
    const rest = grid(features(doc, project.library, doc.items.filter(i => (i.kind === "part" || i.kind === "pad" || i.kind === "via" || i.kind === "track" || i.net) && !far(i))));
    return moved.map((mine, k) => {
      if (!mine) return null;
      const near = new Map(), {key} = proposals[k];
      for (const a of mine) for (const b of rest.query(grow(a.box, reach))) {
        if ((b.parent || b.item).id === key || a.net && a.net === b.net || a.span && b.span && (a.span[0] > b.span[1] || b.span[0] > a.span[1]) || near.get(b.net)?.distance === 0) continue;
        const limit = resolve.clearanceBetween(a, b);
        if (!(limit > 0)) continue;
        const {d} = R.kit.pieceGap(a, b, limit);
        if (d < limit - EPS && !(near.get(b.net)?.distance <= d)) near.set(b.net, {net: b.net || "", id: b.id, distance: r4(d)});
      }
      return {nets: [...new Set(mine.map(f => f.net).filter(Boolean))].sort(), near: [...near.values()].sort((a, b) => a.distance - b.distance)};
    });
  }
  // Accepting a proposal over a later local edit is allowed (docs/mcad.md), but must not come as a surprise.
  function changedHere(project, doc) {
    const list = pending(doc).filter(p => p.key && p.before), out = new Set();
    if (!list.length) return out;
    const wanted = new Set(list.map(p => p.key)), items = new Map((doc.items || []).filter(i => wanted.has(i.id)).map(i => [i.id, i]));
    let datum, areas, single;
    const now = p => {
      if (p.kind === "outline") return outlineOf(doc);
      if (p.kind.startsWith("keepout")) return (p.source === "idx" ? areas ??= new Map(keepoutsOf(doc).map(k => [k.key, k])) : single ??= new Map(keepoutsOf(doc, true).map(k => [k.key, k]))).get(p.key);
      const i = items.get(p.key);
      if (!i) return null;
      if (p.kind === "place") return {x: r4(i.x), y: r4(i.y), angle: norm(i.angle || 0), side: i.layer === "Bottom" ? "Bottom" : "Top"};
      datum ??= G.WaffleGeometryMaterial.datum(doc, new Map((project.library || []).map(d => [d.id, d])));
      const h = holeOf(i, null, datum);
      return h && holePayload(h);
    };
    for (const p of list) {
      const cur = now(p);
      if (!cur || [...new Set([...Object.keys(p.before), ...(p.before.d != null ? Object.keys(cur) : p.before.points ? ["type", "areas"] : [])])].some(k => JSON.stringify(p.before[k]) !== JSON.stringify(cur[k]))) out.add(p.id);
    }
    return out;
  }
  function status(project, doc, opts) {
    const m = peek(doc) || {}, inbox = m.inbox || [], by = {};
    for (const p of inbox) by[p.status] = (by[p.status] || 0) + 1;
    const snap = snapshot(project, doc, baselineOptions(project, doc, opts)), ch = changesSince(doc, snap);
    return {document_id: doc.id, baseline: m.baseline ? {variant: snap.variant, sequence: m.baseline.seq, at: m.baseline.at, objects: Object.keys(m.baseline.objects).length} : null,
      changes_since_baseline: ch ? {added: ch.added.length, changed: ch.changed.length, removed: ch.removed.length} : null,
      inbox: {pending: by.pending || 0, accepted: by.accepted || 0, rejected: by.rejected || 0, info: by.info || 0}, unanswered: unanswered(doc),
      mapped_ids: Object.keys(m.ids || {}).length, received: (m.received || []).length,
      enclosure: m.enclosure ? {name: m.enclosure.name, bytes: m.enclosure.bytes || 0, digest: m.enclosure.digest || "", offset: m.enclosure.offset || [0, 0, 0], rz: m.enclosure.rz || 0, embedded: typeof m.enclosure.text === "string"} : null,
      board: {parts: snap.parts.length, holes: snap.holes.length, keepouts: snap.keepouts.length, bends: snap.bends.length, thickness: snap.board.thickness}};
  }
  // The name of a board's files. Two boards of one name get their id too, or one's file would replace the other's.
  function fileBase(project, doc) {
    const name = d => String(d.name && d.name !== "Board layout" ? d.name : project.name || "Board").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || "Board";
    return name(doc) + (project.documents.some(d => d !== doc && d.kind === "pcb" && name(d).toLowerCase() === name(doc).toLowerCase()) ? "-" + String(doc.id).replace(/[^\w.-]/g, "-") : "");
  }
  const pcbOf = (project, id) => {
    const d = id == null ? A().boardSelection(project, {}).board : A().findDocument(project, id, "pcb");
    if (!d) throw Error("Choose a PCB layout.");
    return d;
  };

  // Exchange formats supply Y-up coordinates; negate the parameters to
  // keep that frame while using the board sampler's ordinate convention.
  function projectArc(center, radius, start, sweep, minSegments, maxSegments) {
    return WaffleGeometryCurves.project([{kind: "arc", center, radius, start: -start, sweep: -sweep}],
      0.005 * Math.min(1, radius / 0.01), {minSegments, maxSegments, maxStep: 360});
  }
  return Object.freeze({VERSION, SCOPE, KINDS, projectArc, slotContour, contourOf, unreadCutouts, changedHere, validate, store, peek, enclosureFile, identOf, keyOf, remember, snapshot, boardProblems, baselineOptions, exportSnapshot, hashOf, hashes, versionsFor, recordSent, changesSince,
    compare, receive, find, pending, decisions, unanswered, answered, apply, accept, acceptAll, reject, preview, affected, status, pcbOf, fileBase, areasOf, samePoly, keepoutOf, norm, r4});
})();
