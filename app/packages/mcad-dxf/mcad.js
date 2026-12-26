"use strict";
if (!globalThis.WaffleGeometryMaterial && typeof require === "function") require("../../kernel/geometry/geometry-material.js");
// ECAD-MCAD exchange core (docs/mcad.md): the board as MCAD sees it, the IDX
// identity map, the inbox of incoming proposals and how an accepted proposal changes the board.
// DOM-free; the formats live in mcad-idx.js (IDX / EDMD), mcad-idf.js (IDF 3.0) and mcad-step.js
// (enclosure STEP, board outline from STEP); the panel and menu actions in mcad-panel.js.
//
// Stored on the board (format 1.3, optional; app/compat.js): doc.mcad =
//   {version: 1,
//    ids:      {atriumKey: {s: systemScope, n: number}}   objects MCAD created, keyed to the Waffle object
//    baseline: {seq, at, variant, objects: {key: hash}, versions: {key: n}}   the last baseline or change set sent
//    inbox:    [proposal]                                 incoming proposals and their decisions
//    received: [{batch, file, kind, source, at, count}]   incoming files (one row each)
//    constraints: {maxHeightTop, maxHeightBottom}         mechanical constraints sent with the baseline
//    enclosure: {name, digest, bytes, offset:[x,y,z], rz, gap, text?}  the reference enclosure (text when small)}
// Keys: a part, free pad (hole) or keep-out is keyed by its item id; footprint holes by
// "<part id>/<pad number>" ("#2", "#3" … appended when a number repeats); the board by "board"; bend lines by "bend:<id>", the regions of a
// rigid-flex board by "region:<id>" and its stiffeners by "stiffener:<id>". An object's IDX
// identifier is {SystemScope "ATRIUM", Number key} unless MCAD created it (ids).
//
// A proposal: {id, batch, source ("idx"|"idf"|"step"|"enclosure"), kind, key, ident, label,
//   before, after, status ("pending"|"accepted"|"rejected"), comment?}
// kinds: place (move / rotate / flip a component), outline (board outline and cutouts),
//   hole-add, hole-change, hole-remove, keepout-add, keepout-change, keepout-remove, info.
//
//   WaffleMCAD.snapshot(project, doc, opts)        -> the MCAD view of the board (see snapshot())
//   WaffleMCAD.compare(project, doc, design)       -> [proposal] (a design is what a reader returns)
//   WaffleMCAD.receive(project, doc, design, meta) -> {batch, proposals} stored in doc.mcad.inbox
//   WaffleMCAD.accept(project, doc, id) / reject(project, doc, id, comment)   (call inside edit())
//   WaffleMCAD.acceptAll(project, doc, ids, report) -> {results, accepted}, one placement for all (call inside edit())
//   WaffleMCAD.apply(project, doc, proposal)       -> what changed (no status change)
//   WaffleMCAD.preview(project, doc, ids)          -> a copy of the project with those proposals applied
//   WaffleMCAD.status(project, doc)                -> counts for the panel and MCP mcad_status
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
  function identOf(doc, key) { const v = peek(doc)?.ids?.[key]; return v ? {scope: v.s, number: v.n} : {scope: SCOPE, number: key}; }
  function keyOf(doc, ident, snap) {
    if (!ident?.number) return null;
    if ((ident.scope || SCOPE) === SCOPE && snap.index.has(ident.number)) return ident.number;
    const ids = peek(doc)?.ids;
    if (ids) for (const [k, v] of Object.entries(ids)) if (v.n === ident.number && v.s === (ident.scope || "")) return snap.index.has(k) ? k : null;
    return null;
  }
  function remember(doc, key, ident) {
    if (!ident?.number || (ident.scope || SCOPE) === SCOPE && ident.number === key) return;
    (store(doc).ids ||= {})[key] = {s: ident.scope || "", n: ident.number};
  }

  // ---------------------------------------------------------------- the board as MCAD sees it
  const keepoutOf = i => i.kind === "graphic" && WaffleLayers.isKeepout(i) && Array.isArray(i.points) && i.points.length >= 3 && (i.fill || i.closed || i.mcadKind);
  const COPPER = l => WaffleLayers.index(l) >= 0;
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
  function holeDesc(h) {
    const slot = normSlot(h.slot);
    return slot ? "slot " + fmt(h.d) + "x" + fmt(slotMetrics(h.d, slot).length) + " mm" : "Ø" + fmt(h.d) + " mm";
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
  const footprintModel = def => def?.model3d || def?.footprint?.model3d;
  function heightOf(item, def, project, defs) {
    const S = G.WaffleSTEP;
    if (!S) return fin(+item.height) ? +item.height : 1;
    const M = G.Waffle.pcbMirror, m3 = M.modelHolder(item, footprintModel(def));
    const p = S.paramHeight?.(item, def);
    if (p != null) return r4(p);
    const text = typeof m3?.stepText === "string" ? m3.stepText : project?.blobs?.[m3?.sha256]?.stepText;
    // The top of the model as placed: its tessellated extent turned and lifted by the pose of its model.
    const b = typeof text === "string" ? S.extentOf(text) : null;
    if (b) {
      const pose = M.modelOn(item, def, footprintModel(def), defs);
      return r4(Math.max(0.01, G.WaffleGeometry.affine3D.bounds(S.eulerPlacement(pose.offset, pose.rotation).matrix, b)[5]));
    }
    return r4(S.packageHeight?.(item, def) ?? 1);
  }
  const modelName = (item, def) => { const m = G.Waffle.pcbMirror.modelHolder(item, footprintModel(def)); return m ? String(m.file || m.name || (def?.footprint?.name || def?.name || "model") + ".step") : null; };
  function outlineOf(doc) {
    const B = BS(), fresh = B?.fresh(doc), shape = fresh || B?.current(doc), cutoutContours = fresh?.cutouts || [];
    const points = p => p.map(([x,y]) => [r4(x),r4(y)]);
    return {outline: points(shape ? B.flattenContour(shape.contour, .005) : doc.outline || []),
      cutouts: cutoutContours.map(c => points(B.flattenContour(c, .005))), contour: shape?.contour || null, cutoutContours};
  }
  // Interpret legacy baselines as base only when their recorded population permits it.
  // A recorded ID must never fall back to another variant with that name.
  function checkVariant(base, variant) {
    if (base && (base.variant ?? null) !== variant)
      throw Error("The assembly variant differs from the IDX baseline. Export a new baseline first.");
  }
  function baselineOptions(project, doc, opts = {}) {
    const base = peek(doc)?.baseline;
    if (!base) return opts;
    const id = base.variant ?? null, V = A().variants;
    if (id !== null && !V.find(project, {id}))
      throw Error("The IDX baseline's assembly variant was removed. Export a new baseline.");
    if (project.variantApplied !== undefined) checkVariant(base, project.variantApplied?.id ?? null);
    if (opts.variant !== undefined)
      checkVariant(base, opts.variant === null || opts.variant === "" ? null : V.find(project, opts.variant)?.id);
    return {...opts, variant: id};
  }
  const variantOf = (project, requested) => (project.variantApplied ?? A().variants.current(project, requested))?.id ?? null;
  // opts.pinHoles: also every plated footprint hole (default: free holes and non-plated footprint holes only).
  function snapshot(project, doc, opts = {}) {
    pcbOf(project, doc);
    const variant = variantOf(project, opts.variant);
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const datum = G.WaffleGeometryMaterial.datum(doc, defs);
    const include = G.WaffleVariants?.includer(project, variant, defs);
    // The writer and baseline compare the same outline. Build it lazily once
    // per package and mirror orientation, even for a board with many placements.
    const bodies = new Map();
    function packageBody(part) {
      const face = part.def + (part.mirror ? "|mirrored" : "|normal");
      if (!bodies.has(face)) {
        const outline = G.WaffleIDX.footprintOutline({defs}, part);
        bodies.set(face, {outline, hash: digest(outline)});
      }
      return bodies.get(face);
    }
    const shape = outlineOf(doc);
    const m = peek(doc) || {};
    const board = {key: "board", name: String(doc.name || project.name || "Board"), thickness: r4(datum.nominal), ...shape,
      constraints: obj(m.constraints) ? {...m.constraints} : {}};
    const parts = [], holes = [], keepouts = [], bends = [], regions = [], stiffeners = [];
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
        if (!def?.footprint) continue;
        if (!include || include(i, def)) {
          const {altDef: alt, item: modelItem} = G.WaffleSTEP?.modelPart(project, doc, i, defs, variant) || {item: i};
          const body = alt ? G.WafflePCBAppearance.readDefinition(defs, alt.id, doc, i) : def;
          parts.push({key: i.id, id: i.id, ref: String(i.ref || ""), value: String(modelItem.value ?? ""), x: r4(i.x), y: r4(i.y), angle: norm(i.angle || 0),
            side: i.layer === "Bottom" ? "Bottom" : "Top", height: heightOf(modelItem, body, project, defs), package: String(body.footprint?.name || body.name || body.id), def: body.id,
            get body() { return packageBody(this); }, model: modelName(modelItem, body), locked: i.locked === true, ...(i.mirror === true && {mirror: true}), ...seatOf(i, i.layer === "Bottom" ? "Bottom" : "Top")});
        }
        // Assembly variants never change the board's drilled holes.
        // Footprints repeat pad numbers (shield tabs, mounting holes): the second hole of a number is "<part>/<number>#2".
        const repeats = new Map();
        for (const p of def.footprint.pads || []) {
          const h = holeOf(p, i, datum);
          if (!h) continue;
          const k = (repeats.get(p.number) || 0) + 1;
          repeats.set(p.number, k);
          opts.mechanicalHole?.(p, i, !h.plated || !!opts.pinHoles);
          if (!h.plated || opts.pinHoles) holes.push({key: i.id + "/" + p.number + (k > 1 ? "#" + k : ""), id: null, owner: i.id, ...h});
        }
      } else if (i.kind === "pad") {
        const h = holeOf(i, null, datum);
        if (h) opts.mechanicalHole?.(i, null, true);
        if (h) holes.push({key: i.id, id: i.id, owner: null, ...h});
      } else if (i.kind === "via" && (opts.vias || opts.mechanicalHole)) {
        const h = holeOf(i, null, datum);
        if (h) opts.mechanicalHole?.(i, null, !!opts.vias);
        if (h && opts.vias) holes.push({key: i.id, id: i.id, owner: null, via: true, ...h});
      } else if (keepoutOf(i)) {
        const z = Array.isArray(i.mcadZ) && i.mcadZ.length === 2 && i.mcadZ.every(fin) ? i.mcadZ.map(r4) : null;
        keepouts.push({key: i.id, id: i.id, kind: keepoutKind(i), layer: i.layer, points: i.points.map(p => [r4(p[0]), r4(p[1])]), z0: z ? z[0] : 0, z1: z ? z[1] : null});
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
    // unreadable: why the heights and regions here are not those of the saved stack (stackup.js), or "".
    const snap = {board, parts, holes, keepouts, bends, regions, stiffeners, variant, unreadable: flex?.unreadable || "", index: new Map()};
    snap.index.set("board", board);
    for (const list of [parts, holes, keepouts, bends, regions, stiffeners]) for (const o of list) snap.index.set(o.key, o);
    return snap;
  }
  function exportSnapshot(project, doc, opts) {
    const snap = snapshot(project, doc, opts);
    if (!A().validOutline(snap.board.outline))
      throw Object.assign(Error("Define a closed board outline before exporting to MCAD."), {code:"mcad-outline-required"});
    return snap;
  }
  // A stable 32-bit FNV-1a digest of what MCAD cares about for one object.
  function hashOf(o) {
    const pick = o.key === "board" ? {o: o.outline, c: o.cutouts, t: o.thickness, k: o.constraints}
      : o.ref != null ? {x: o.x, y: o.y, a: o.angle, s: o.side, h: o.height, m: o.model, l: o.locked, p: o.package, r: o.mirror,
        def: o.def, outline: o.body.hash, ref: o.ref, value: o.value, z: o.z}
      : o.area ? {p: o.area, z: o.z, f: o.flex, s: o.side, m: o.material}
      : o.points ? {p: o.points, k: o.kind, z: [o.z0, o.z1], l: o.layer}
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
  function hashes(snap) { const out = {}; for (const [k, o] of snap.index) out[k] = hashOf(o); return out; }
  function checkBaseline(doc, base, snap) {
    checkVariant(base, snap.variant);
    // Older exporters included unfitted parts. Reinterpreting that as a deletion
    // would ask MCAD to remove a component that is still present on this board.
    if (base && base.variant === undefined && doc.items.some(i =>
      i.kind === "part" && Object.hasOwn(base.objects, i.id) && !snap.index.has(i.id)))
      throw Error("The legacy IDX baseline includes components now omitted from the assembly. Export a new baseline first.");
  }
  // Record what was sent (a baseline, or a change set on top of it). Versions count changes per object.
  function recordSent(doc, snap, o = {}) {
    const m = store(doc), prev = m.baseline, now = hashes(snap), versions = {...(o.reset ? {} : prev?.versions || {})};
    if (!o.reset) checkBaseline(doc, prev, snap);
    for (const [k, h] of Object.entries(now)) if (!o.reset && prev?.objects?.[k] != null && prev.objects[k] !== h) versions[k] = (versions[k] || 1) + 1;
    m.baseline = {variant: snap.variant, seq: o.reset ? 1 : (prev?.seq || 0) + 1, at: o.at || "", objects: now, versions};
    return m.baseline;
  }
  // Objects added, changed or removed since the recorded baseline.
  function changesSince(doc, snap) {
    const base = peek(doc)?.baseline;
    if (!base) return null;
    checkBaseline(doc, base, snap);
    const now = hashes(snap), out = {added: [], changed: [], removed: []};
    for (const [k, h] of Object.entries(now)) { if (base.objects[k] == null) out.added.push(k); else if (base.objects[k] !== h) out.changed.push(k); }
    for (const k of Object.keys(base.objects)) if (now[k] == null) out.removed.push(k);
    return out;
  }

  // ---------------------------------------------------------------- geometry helpers
  const polyDist = (p, P) => { let d = Infinity; for (let i = 0; i < P.length; i++) d = Math.min(d, A().nearSegment(p, P[i], P[(i + 1) % P.length])); return d; };
  // Two closed polygons describe the same outline within tol (every vertex of each lies on the other).
  function samePoly(a, b, tol = 0.01) {
    if (!a?.length || !b?.length) return !a?.length && !b?.length;
    return a.every(p => polyDist(p, b) <= tol) && b.every(p => polyDist(p, a) <= tol);
  }
  function sameSet(a, b, tol) {
    if ((a || []).length !== (b || []).length) return false;
    const used = new Set();
    return a.every(p => { const j = b.findIndex((q, k) => !used.has(k) && samePoly(p, q, tol)); if (j < 0) return false; used.add(j); return true; });
  }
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
        f.radius != null && Math.abs(f.radius - cur.radius) > same && "radius " + fmt(cur.radius) + " → " + fmt(f.radius) + " mm", line > tol && "moved"]
        : [!samePoly(f.area, cur.area, tol) && "shape", f.flex != null && f.flex !== cur.flex && (f.flex ? "now flexible" : "now rigid"),
          Math.hypot(f.z[0] - cur.z[0], f.z[1] - cur.z[1]) > Math.max(same, 1e-3) && "height"];
      const list = changed.filter(Boolean).join(", ");
      if (list) add("info", key, f.ident, "MCAD changed " + what + ": " + list + " (not applied; edit it in Waffle if intended).", null, null);
    }
  }
  // design: {source, kind ("baseline"|"changes"|"response"), full, board?, parts, holes, keepouts, flex?, removed:[ident], responses, notes}
  // Each design object carries ident {scope, number} (or null) and, for parts, ref.
  function compare(project, doc, design, opts = {}) {
    opts = {...(design.compare || {}), ...opts};
    if (design.source === "idx") opts = baselineOptions(project, doc, opts);
    // tolerance: how far apart two objects may be and still be one; precision: the smallest change the design
    // can state (a section through single-precision STEP triangles, rounded to 0.1 um, then fitted, is good to about 1 um).
    const snap = snapshot(project, doc, opts), out = [], tol = opts.tolerance ?? 0.01, same = Math.max(EPS, opts.precision ?? 0);
    const seen = new Set();
    const add = (kind, key, ident, label, before, after, extra) => out.push({kind, key, ident: ident || null, label, before: before ?? null, after: after ?? null, ...extra});
    const refs = new Map();
    for (const p of snap.parts) { const l = refs.get(p.ref); if (l) l.push(p); else refs.set(p.ref, [p]); }
    // A designator the board repeats (REF**, or none) names the nearest of its parts not yet matched; an empty one only a part in place.
    function byRef(c) {
      let best = null, d = c.ref ? Infinity : EPS;
      for (const p of refs.get(c.ref) || []) { const e = Math.hypot(c.x - p.x, c.y - p.y); if (!seen.has(p.key) && e <= d) { best = p; d = e; } }
      return best?.key;
    }
    // Components: moved, rotated, flipped. Unknown ones and removals are reported, never applied.
    for (const c of design.parts || []) {
      let key = keyOf(doc, c.ident, snap);
      if (!key && c.ref != null) key = byRef(c);
      const cur = key && snap.index.get(key);
      if (!cur || cur.ref == null) { add("info", null, c.ident, "MCAD has a component " + (c.ref || c.ident?.number || "") + " that is not on the board (not applied).", null, null); continue; }
      seen.add(key);
      const moved = Math.hypot(c.x - cur.x, c.y - cur.y) > EPS, turned = angDiff(c.angle, cur.angle) > ANG, flipped = (c.side || "Top") !== cur.side;
      if (!moved && !turned && !flipped) continue;
      const what = [moved && "moved", turned && "rotated", flipped && "flipped to " + c.side].filter(Boolean).join(", ");
      add("place", key, c.ident, cur.ref + " " + what + (cur.locked ? " (locked in Waffle)" : ""),
        {x: cur.x, y: cur.y, angle: cur.angle, side: cur.side}, {x: r4(c.x), y: r4(c.y), angle: norm(c.angle), side: c.side || "Top"}, {ref: cur.ref, ...(snap.variant && {variant: snap.variant}), ...(design.source === "idx" && {source: "idx"})});
    }
    // IDF 3.0 carries a slotted hole as a board cutout, and a STEP section reads a hole wider than 6.5 mm as one:
    // a cutout on a hole's outline is that hole, and any new or edited stadium cutout (not matching an existing
    // board cutout) becomes a hole proposal.
    if (design.board?.cutouts?.length) {
      const slots = snap.holes.filter(h => h.slot).map(h => ({h, ring: BS().flattenContour(slotContour(h.slot[0], h.slot[1], h.d), .005)}));
      const round = c => { const [x, y] = centroid(c); return snap.holes.find(h => !h.slot && !seen.has(h.key) && Math.hypot(h.x - x, h.y - y) <= tol && c.every(p => Math.abs(Math.hypot(p[0] - h.x, p[1] - h.y) - h.d / 2) <= tol)); };
      const drop = new Set();
      design.board.cutouts.forEach((c, idx) => {
        const hole = round(c), hit = hole ? {h: hole} : slots.find(s => !seen.has(s.h.key) && samePoly(c, s.ring, tol));
        if (hit) { seen.add(hit.h.key); drop.add(idx); }
      });
      const extraHoles = [];
      for (const sc of design.board.slotCutouts || []) {
        if (drop.has(sc.index)) continue;
        const c = design.board.cutouts[sc.index];
        if (snap.board.cutouts.some(bc => samePoly(c, bc, tol))) continue;
        drop.add(sc.index);
        extraHoles.push(sc.hole);
      }
      if (drop.size) design = {...design, board: {...design.board, cutouts: design.board.cutouts.filter((_, i) => !drop.has(i))},
        ...(extraHoles.length && {holes: [...(design.holes || []), ...extraHoles]})};
    }
    let covered = () => false;
    if (design.source === "step" && design.full && design.board) ({design, covered} = asExported(project, doc, design, snap, seen, tol));
    // A section through a STEP board reads every small round loop as a hole: one on a round board cutout
    // that the design does not otherwise carry is that cutout.
    if (design.board?.cutouts && design.holes?.length && snap.board.cutouts.length) {
      const free = snap.board.cutouts.filter(bc => !design.board.cutouts.some(c => samePoly(c, bc, tol))), moved = [];
      const holes = design.holes.filter(h => {
        const k = h.ident || h.slot ? -1 : free.findIndex(bc => bc.every(p => Math.abs(Math.hypot(p[0] - h.x, p[1] - h.y) - h.d / 2) <= tol));
        if (k < 0) return true;
        moved.push(free.splice(k, 1)[0]); return false;
      });
      if (moved.length) design = {...design, holes, board: {...design.board, cutouts: [...design.board.cutouts, ...moved]}};
    }
    // Board outline and cutouts.
    if (design.board?.outline?.length >= 3) {
      // Both sides as the board's material: a cutout meeting the edge is a notch in the outline (as STEP writes it).
      const material = (outline, cutouts) => { const [a] = G.WaffleGeometryMaterial.profile(outline, cutouts); return {outline: a.outer.map(s => s.a), cutouts: a.holes.map(h => h.map(s => s.a))}; };
      const b = snap.board, was = material(b.outline, b.cutouts), now = material(design.board.outline, design.board.cutouts ?? b.cutouts);
      const sameOuter = samePoly(now.outline, was.outline, tol), sameCuts = design.board.cutouts == null || sameSet(now.cutouts, was.cutouts, tol);
      if (!sameOuter || !sameCuts) {
        const parts = [!sameOuter && "outline", !sameCuts && "cutouts"].filter(Boolean).join(" and ");
        add("outline", "board", design.board.ident, "Board " + parts + " changed" + (design.board.cutouts ? " (" + design.board.cutouts.length + " cutout" + (design.board.cutouts.length === 1 ? "" : "s") + ")" : ""),
          {outline: b.outline, cutouts: b.cutouts}, {outline: design.board.outline.map(p => [r4(p[0]), r4(p[1])]), cutouts: (design.board.cutouts ?? b.cutouts).map(c => c.map(p => [r4(p[0]), r4(p[1])])),
            contour: design.board.contour || null, cutoutContours: design.board.cutoutContours || null});
      }
    }
    // Holes: by identifier, else by position (and diameter, preferring matching slot/round kind).
    // A grid of the board's holes keeps position matching linear (spatial hashing, Teschner et al. 2003);
    // query returns hits in snapshot order, so the first match is the one a linear scan finds.
    const freeHoles = snap.holes.filter(h => !h.owner), holeGrid = G.WaffleSpatial.create(snap.holes, x => [x.x, x.y, x.x, x.y], 1);
    // The box is widened by more than the rounding of h ± r and of the distance (8 units in the last
    // place of |h| + r, Goldberg 1991), so the distance check alone decides, as the linear scan did.
    const slack = (v, r) => 4 * Number.EPSILON * (Math.abs(v) + r);
    const unseenNear = (h, r) => {
      const mx = slack(h.x, r), my = slack(h.y, r);
      return holeGrid.query([h.x - r - mx, h.y - r - my, h.x + r + mx, h.y + r + my]).filter(x => !seen.has(x.key) && Math.hypot(x.x - h.x, x.y - h.y) <= r);
    };
    const posTol = Math.max(tol, 0.02);
    for (let h of design.holes || []) {
      let key = keyOf(doc, h.ident, snap);
      if (!key) {
        const near = unseenNear(h, posTol), sameD = near.filter(x => Math.abs(x.d - h.d) <= 0.01);
        key = (sameD.find(x => Boolean(x.slot) === Boolean(h.slot)) || sameD[0] || (h.slot && near.find(x => x.slot)))?.key;
      }
      const cur = key && snap.index.get(key);
      if (!cur) { add("hole-add", null, h.ident, "New " + (h.plated ? "plated" : "non-plated") + " " + (h.slot ? holeDesc(h) : "hole Ø" + fmt(h.d) + " mm") + " at " + fmt(h.x) + ", " + fmt(h.y), null, holePayload(h)); continue; }
      seen.add(key);
      if (opts.ignorePlating || h._fromCutout) h = {...h, plated: cur.plated};
      if (Math.hypot(h.x - cur.x, h.y - cur.y) <= same && Math.abs(h.d - cur.d) <= same && !!h.plated === !!cur.plated && sameSlot(h.slot, cur.slot, Math.max(tol, EPS))) continue;
      if (cur.owner) { add("info", key, h.ident, "MCAD changed a footprint hole of " + (snap.index.get(cur.owner)?.ref || "a component") + " (edit the footprint; not applied).", null, null); continue; }
      const slotChanged = !sameSlot(h.slot, cur.slot, Math.max(tol, EPS));
      const label = (h.slot || cur.slot ? "Slot " + holeDesc(cur) + " → " + holeDesc(h) : "Hole Ø" + fmt(cur.d) + " → Ø" + fmt(h.d) + " mm")
        + (Math.hypot(h.x - cur.x, h.y - cur.y) > same ? ", moved" : slotChanged ? ", changed" : "");
      add("hole-change", key, h.ident, label, holePayload(cur), holePayload(h));
    }
    // Keep-outs and keep-ins.
    for (const k of design.keepouts || []) {
      let key = keyOf(doc, k.ident, snap);
      if (!key) { const near = snap.keepouts.find(x => !seen.has(x.key) && samePoly(x.points, k.points, tol)); if (near) key = near.key; }
      const cur = key && snap.index.get(key);
      const after = {points: k.points.map(p => [r4(p[0]), r4(p[1])]), kind: k.kind || "component", z0: fin(k.z0) ? r4(k.z0) : 0, z1: fin(k.z1) ? r4(k.z1) : null, layer: k.layer || null};
      const what = (after.kind === "keepin" ? "Keep-in" : "Keep-out (" + after.kind + ")") + (after.z1 != null ? " up to " + fmt(after.z1) + " mm" : "");
      if (!cur) { add("keepout-add", null, k.ident, "New " + what.toLowerCase().replace(/^keep/, "keep"), null, after); continue; }
      seen.add(key);
      if (samePoly(cur.points, after.points, EPS * 10) && cur.kind === after.kind && (cur.z1 ?? null) === (after.z1 ?? null) && (cur.z0 || 0) === (after.z0 || 0)) continue;
      add("keepout-change", key, k.ident, what + " changed", {points: cur.points, kind: cur.kind, z0: cur.z0, z1: cur.z1, layer: cur.layer}, after);
    }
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
      const within = h => covered(h) || [holeGrid.query([h.x - reach, h.y - reach, h.x + reach, h.y + reach]), slots].some(list => list.some(o => o !== h && seen.has(o.key) &&
        ends(h).every(p => A().nearSegment(p, ...ends(o)) + h.d / 2 <= o.d / 2 + slip(o))));
      if (design.scope?.holes !== false && design.holes) for (const h of freeHoles) if (!seen.has(h.key) && !within(h)) gone.add(h.key);
      if (design.scope?.keepouts !== false && design.keepouts) for (const k of snap.keepouts) if (!seen.has(k.key)) gone.add(k.key);
    }
    for (const key of gone) {
      const cur = snap.index.get(key);
      if (!cur) continue;
      if (cur.d != null && !cur.owner) add("hole-remove", key, identOf(doc, key), "Remove " + (cur.slot ? holeDesc(cur) : "hole Ø" + fmt(cur.d) + " mm") + " at " + fmt(cur.x) + ", " + fmt(cur.y), holePayload(cur), null);
      else if (cur.points) add("keepout-remove", key, identOf(doc, key), "Remove " + (cur.kind === "keepin" ? "keep-in" : "keep-out") + " at " + centroid(cur.points).map(fmt).join(", "), {points: cur.points, kind: cur.kind, z0: cur.z0, z1: cur.z1}, null);
      else if (cur.ref != null || cur.a || cur.area) add("info", key, identOf(doc, key), "MCAD removed " + (cur.ref ?? key.split(":")[0] + " " + cur.name) + " (not applied; delete it in Waffle if intended).", null, null);
    }
    for (const n of design.notes || []) add("info", null, null, String(n), null, null);
    return out;
  }
  // What a STEP file shows otherwise than the board has it, so that it is no change made in MCAD: a hole outside the
  // material shows nowhere; slots and holes that meet each other, a cutout or the edge are one opening; and Waffle's own
  // file (step-export.js) leaves out a round hole on the edge and one that overlaps another (covered: part of that one).
  function asExported(project, doc, design, snap, seen, tol) {
    const b = snap.board, B = BS(), W = G.WaffleGeometry, file = design.board, overlapping = new Set(), at = h => [h.x, h.y, h.x, h.y];
    const drawn = G.WaffleSpatial.create(design.holes || [], at, 1), shown = h => drawn.query([h.x - tol, h.y - tol, h.x + tol, h.y + tol]).some(d => !d.slot && Math.hypot(d.x - h.x, d.y - h.y) <= tol);
    let lost = snap.holes.filter(h => !seen.has(h.key) && (h.slot || !shown(h)));
    const covered = h => overlapping.has(h) && snap.holes.some(o => o !== h && !overlapping.has(o) && seen.has(o.key) && Math.hypot(o.x - h.x, o.y - h.y) < (o.d + h.d) / 2 + 0.002);
    if (!lost.length || !(file?.outline?.length >= 3)) return {design, covered};
    const edges = [b.outline, ...b.cutouts], within = (p, rings) => rings.some(r => W.inRingAt(p[0], p[1], r)), solid = p => within(p, [b.outline]) && !within(p, b.cutouts);
    const segments = G.WaffleSpatial.create(edges.flatMap(r => r.map((p, i) => [p, r[(i + 1) % r.length]])), A().bounds);
    // How far (x, y) is from the board's edges, up to r.
    const edge = ([x, y], r) => segments.query([x - r, y - r, x + r, y + r]).reduce((d, [p, q]) => Math.min(d, A().nearSegment([x, y], p, q)), r);
    const ringOf = h => B.flattenContour(h.slot ? slotContour(h.slot[0], h.slot[1], h.d) : [B.arc([h.x, h.y], h.d / 2, 0, 360, true)], .005);
    const filled = p => within(p, [file.outline]) && !within(p, file.cutouts || []) && !(design.holes || []).some(d => Math.hypot(d.x - p[0], d.y - p[1]) <= d.d / 2);
    lost = lost.filter(h => {
      if (h.slot ? !ringOf(h).every(p => !solid(p) || edge(p, tol) < tol) : solid([h.x, h.y]) || edge([h.x, h.y], h.d / 2) < h.d / 2 - tol) return true;
      if (filled([h.x, h.y])) return true;
      seen.add(h.key); return false;
    });
    if (design.ours && lost.some(h => !h.slot)) {
      const omitted = G.WaffleSTEP.model(project, doc, {components: false}).board.omitted;
      // Of holes at one place the first is written.
      for (const h of lost.slice().reverse()) {
        const k = h.slot ? -1 : omitted.findIndex(o => Math.abs(o.x - h.x) <= EPS && Math.abs(-o.y - h.y) <= EPS && Math.abs(o.d - h.d) <= EPS);
        if (k < 0) continue;
        if (omitted.splice(k, 1)[0].reason === "overlap") overlapping.add(h); else seen.add(h.key);
      }
      lost = lost.filter(h => !seen.has(h.key) && !overlapping.has(h));
    }
    const ends = h => h.slot || [[h.x, h.y], [h.x, h.y]], far = lost.reduce((m, h) => Math.max(m, h.d / 2 + (h.slot ? Math.hypot(h.slot[1][0] - h.slot[0][0], h.slot[1][1] - h.slot[0][1]) / 2 : 0)), 0);
    const places = G.WaffleSpatial.create(lost, at, 1), meets = (h, o) => W.polylineDistance(ends(h), ends(o)) < (h.d + o.d) / 2;
    const around = h => places.query([h.x - 2 * far, h.y - 2 * far, h.x + 2 * far, h.y + 2 * far]).filter(o => o !== h && meets(h, o));
    let openings = lost.filter(h => h.slot || edge([h.x, h.y], h.d / 2) < h.d / 2 || around(h).length).map(h => ({h, ring: ringOf(h)}));
    // The ones the file has: what shows of an opening in the material, outside the others, is on an edge of the file.
    const rings = [file.outline, ...(file.cutouts || [])], ringAt = new Map(openings.map(o => [o.h, o.ring]));
    openings = openings.filter(({h, ring}) => { const others = around(h).map(o => ringAt.get(o)).filter(Boolean); return ring.every(p => !solid(p) || within(p, others) || edge(p, tol) < tol || rings.some(r => polyDist(p, r) <= tol)); });
    if (!openings.length) return {design, covered};
    openings.push(...b.cutouts.map(ring => ({ring})));
    const areaOf = rings => { const [a] = G.WaffleGeometryMaterial.profile(b.outline, rings); return {outer: a.outer.map(s => s.a), holes: a.holes.map(h => h.map(s => s.a))}; };
    const written = areaOf(openings.map(o => o.ring)), plain = areaOf(b.cutouts), holds = (area, ring) => ring.every(p => within(p, [area]) || polyDist(p, area) <= tol), board = {...file};
    if (board.cutouts) board.cutouts = board.cutouts.flatMap(c => {
      const area = !b.cutouts.some(q => samePoly(c, q, tol)) && written.holes.find(w => samePoly(c, w, tol)), parts = area ? openings.filter(o => holds(area, o.ring)) : [];
      for (const {h} of parts) if (h) seen.add(h.key);
      return parts.length ? parts.filter(o => !o.h).map(o => o.ring) : [c];
    });
    if (!samePoly(written.outer, plain.outer, tol) && samePoly(board.outline, written.outer, tol)) {
      board.outline = plain.outer;
      for (const {h, ring} of openings) if (h && !holds(written.outer, ring)) seen.add(h.key);
    }
    return {design: {...design, board}, covered};
  }
  const fmt = v => String(Math.round(v * 1000) / 1000);

  // ---------------------------------------------------------------- inbox
  // Store a received design's proposals (call inside edit()). meta: {file, at, source}.
  function receive(project, doc, design, meta = {}) {
    const list = compare(project, doc, design, meta), m = store(doc);
    m.inbox ||= []; m.received ||= [];
    const batch = "b" + (m.received.reduce((n, r) => Math.max(n, +String(r.batch).slice(1) || 0), 0) + 1);
    let n = m.inbox.reduce((k, p) => Math.max(k, +String(p.id).replace(/^\D+/, "") || 0), 0);
    // A newer file supersedes the pending proposals of earlier files from the same source.
    for (const p of m.inbox) if (p.status === "pending" && p.source === (design.source || meta.source)) p.status = "superseded";
    m.inbox = m.inbox.filter(p => p.status !== "superseded");
    const proposals = list.map(p => ({id: "p" + (++n), batch, source: design.source || meta.source || "idx", ...p, status: p.kind === "info" ? "info" : "pending"}));
    m.inbox.push(...proposals);
    if (m.inbox.length > MAX_INBOX) m.inbox = m.inbox.slice(-MAX_INBOX);
    m.received.push({batch, file: String(meta.file || ""), kind: design.kind || "baseline", source: design.source || meta.source || "idx", at: String(meta.at || ""),
      count: proposals.length, header: design.header ? {system: design.header.system || "", creator: design.header.creator || "", transaction: design.header.transaction || ""} : null,
      responses: (design.responses || []).length ? design.responses.slice(0, 2000) : undefined});
    if (m.received.length > 1000) m.received = m.received.slice(-1000);
    return {batch, proposals};
  }
  const find = (doc, id) => (peek(doc)?.inbox || []).find(p => p.id === id) || null;
  function pending(doc) { return (peek(doc)?.inbox || []).filter(p => p.status === "pending"); }

  // ---------------------------------------------------------------- apply
  const newId = () => A()?.id ? A().id() : "m" + Math.random().toString(36).slice(2, 12);
  function setOutline(doc, after) {
    const B = BS();
    if (!B) { doc.outline = after.outline.map(p => [p[0], p[1]]); return; }
    const contour = after.contour && after.contour.length ? after.contour : B.polySegments(after.outline, true, {fitArcs: true});
    const cutouts = after.cutoutContours && after.cutoutContours.length === (after.cutouts || []).length ? after.cutoutContours : (after.cutouts || []).map(c => B.polySegments(c, true, {fitArcs: true}));
    B.apply(doc, {contour, cutouts}, "mcad");
  }
  function apply(project, doc, p) {
    if (!p.id) pcbOf(project, doc);
    else if (pendingProposal(project, doc, p.id) !== p) throw Error("This MCAD proposal does not belong to this board.");
    const moves = new Map(), done = applyProposal(project, doc, p, moves);
    return moves.size ? placeAll(project, doc, moves) : done;
  }
  const placeAll = (project, doc, moves) => ({placed: G.WaffleBoardEdit.place(doc, project, [...moves].map(([id, to]) => ({id, to})))});
  // moves: a Map that takes a component's new place (id -> to), for one placement of them all (placeAll).
  function applyProposal(project, doc, p, moves) {
    const item = id => doc.items.find(i => i.id === id);
    switch (p.kind) {
      case "place": {
        const part = item(p.key);
        if (part?.kind !== "part") throw Error("The component " + (p.ref || p.key) + " is no longer on the board.");
        // A pending move can outlive its baseline, or the fitted state can change in place.
        const variant = variantOf(project, p.source === "idx" ? baselineOptions(project, doc).variant : undefined);
        if (variant !== (p.variant ?? null) || (G.WaffleVariants && !G.WaffleVariants.includer(project, variant)(part)))
          throw Error("This placement no longer matches the assembly variant. Import the MCAD changes again.");
        moves.set(part.id, p.after); return {};
      }
      case "outline": setOutline(doc, p.after); return {outline: true};
      case "hole-add": {
        const a = p.after, s = a.slot ? slotMetrics(a.d, a.slot) : null;
        const w = s ? (a.plated ? r4(s.length + 0.6) : s.length) : (a.plated ? r4(a.d + 0.6) : a.d);
        const h = a.plated ? r4(a.d + 0.6) : a.d;
        const it = {id: newId(), kind: "pad", number: "", x: a.x, y: a.y, w, h, drill: a.d,
          ...(s && {slotLength: s.length, angle: s.angle}), shape: s ? "oval" : "round", layer: "Multi", net: ""};
        if (!a.plated) it.plated = false;
        doc.items.push(it);
        remember(doc, it.id, p.ident);
        p.created = it.id;
        return {added: it.id};
      }
      case "hole-change": {
        const pad = item(p.key);
        if (!pad) throw Error("The hole is no longer on the board.");
        const a = p.after, k = pad.drill > 0 ? a.d / pad.drill : 1;
        pad.x = a.x; pad.y = a.y;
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
        const it = {id: newId(), kind: "graphic", layer, points: a.points.map(q => [q[0], q[1]]), fill: true, closed: true, width: 0, mcadKind: a.kind || "component"};
        if (layer !== "Keepout") it.keepout = true;
        if (a.z1 != null) it.mcadZ = [a.z0 || 0, a.z1];
        doc.items.push(it);
        remember(doc, it.id, p.ident);
        p.created = it.id;
        return {added: it.id};
      }
      case "keepout-change": {
        const k = item(p.key);
        if (!k) throw Error("The keep-out is no longer on the board.");
        const a = p.after;
        k.points = a.points.map(q => [q[0], q[1]]); k.mcadKind = a.kind || k.mcadKind || "component";
        if (a.z1 != null) k.mcadZ = [a.z0 || 0, a.z1]; else delete k.mcadZ;
        return {changed: k.id};
      }
      case "hole-remove": case "keepout-remove": {
        const n = doc.items.length;
        doc.items = doc.items.filter(i => i.id !== p.key);
        if (doc.items.length === n) throw Error("It is no longer on the board.");
        if (doc.mcad?.ids) delete doc.mcad.ids[p.key];
        return {removed: p.key};
      }
      case "info": return {};
      default: throw Error("Unknown MCAD proposal " + p.kind + ".");
    }
  }
  function pendingProposal(project, doc, id) {
    pcbOf(project, doc);
    const p = find(doc, id);
    if (!p) throw Error("MCAD proposal " + id + " does not belong to this board.");
    if (p.status !== "pending") throw Error("This proposal was already " + p.status + ".");
    return p;
  }
  // Accepts proposals, the components they move placed together. report(error, id) hears of one that can't be; it stays
  // pending. Returns {results: what they changed, accepted: [id]}.
  function acceptAll(project, doc, ids, report) {
    const done = [], results = [], moves = new Map(), index = () => snapshot(project, doc, opts).index;
    let opts, was, now;
    for (const id of ids) try {
      const p = pendingProposal(project, doc, id);
      const owner = String(p.key).split("/")[0], locked = doc.items.find(i => i.id === owner && Waffle.locks.is(i));
      if (locked) throw Error(Waffle.locks.message([locked]));
      // A move shares a hash with the package and height, an outline with the
      // board constraints. Advance only a clean IDX object, so local changes
      // still go out with the next change set. Other imports never settle IDX.
      const base = p.source === "idx" && peek(doc)?.baseline;
      if (base) opts ??= baselineOptions(project, doc);
      const prior = base && p.key && base.objects[p.key];
      const before = prior && (was ??= index()).get(p.key);
      const dirty = before && hashOf(before) !== prior;
      results.push(applyProposal(project, doc, p, moves));
      p.status = "accepted";
      done.push({p, base, before, dirty});
    } catch (e) { report(e, id); }
    if (moves.size) results.push(placeAll(project, doc, moves));
    for (const {p, base, before, dirty} of done) {
      if (dirty) {
        // The old hash is no longer MCAD's state either. Force one resend even
        // if the user restores the original placement before the next export.
        base.objects[p.key] = "pending";
      } else if (base && (p.created || before)) {
        const key = p.created || p.key, after = (now ??= index()).get(key);
        if (after) base.objects[key] = hashOf(after);
        else delete base.objects[key];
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
    const want = new Set(ids || pending(doc).map(p => p.id)), errors = [], moves = new Map();
    for (const p of (d.mcad?.inbox || [])) if (want.has(p.id) && p.status === "pending") { try { applyProposal(copy, d, p, moves); p.status = "accepted"; } catch (e) { errors.push(p.id + ": " + e.message); } }
    placeAll(copy, d, moves);
    return {project: copy, doc: d, errors};
  }
  function status(project, doc, opts) {
    const m = peek(doc) || {}, inbox = m.inbox || [], by = {};
    for (const p of inbox) by[p.status] = (by[p.status] || 0) + 1;
    const snap = snapshot(project, doc, baselineOptions(project, doc, opts)), ch = changesSince(doc, snap);
    return {document_id: doc.id, baseline: m.baseline ? {variant: snap.variant, sequence: m.baseline.seq, at: m.baseline.at, objects: Object.keys(m.baseline.objects).length} : null,
      changes_since_baseline: ch ? {added: ch.added.length, changed: ch.changed.length, removed: ch.removed.length} : null,
      inbox: {pending: by.pending || 0, accepted: by.accepted || 0, rejected: by.rejected || 0, info: by.info || 0},
      mapped_ids: Object.keys(m.ids || {}).length, received: (m.received || []).length,
      enclosure: m.enclosure ? {name: m.enclosure.name, bytes: m.enclosure.bytes || 0, digest: m.enclosure.digest || "", offset: m.enclosure.offset || [0, 0, 0], rz: m.enclosure.rz || 0, embedded: typeof m.enclosure.text === "string"} : null,
      board: {parts: snap.parts.length, holes: snap.holes.length, keepouts: snap.keepouts.length, bends: snap.bends.length, thickness: snap.board.thickness}};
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
  return Object.freeze({VERSION, SCOPE, KINDS, projectArc, slotContour, validate, store, peek, identOf, keyOf, remember, snapshot, baselineOptions, exportSnapshot, hashOf, hashes, recordSent, changesSince,
    compare, receive, find, pending, apply, accept, acceptAll, reject, preview, status, pcbOf, samePoly, keepoutOf, norm, r4});
})();
