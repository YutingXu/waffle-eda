"use strict";
// The board drawing tools in the editor: the tool table and its preferences, snapping, clicks, live operations, vertex,
// board outline and room editing, rendering, and the tools' properties (pcb-draw.css). The item builders, geometry,
// measurement and keep-outs are pcb-draw.js (WafflePCBDraw), which loads first; workers and the MCP server load only
// that file. install(host) wires the tools into the editor through WaffleNavHost.
globalThis.WafflePCBDrawUI = (() => {
  const {D2R, EPS, r6, P, dist, mid, mod, unit, newId, isCopper, KEEPOUT, KEEPOUT_ALL, SHAPES, arcPoints: projectedArc, arcFromCenter, arcFromEdge, arcThrough, arcFit, rectPoints,
    padItem, fillItem, regionItem, pourCutoutItem, lineItem, nativeArc, arcItem, keepoutBit, toggleKeepoutBit, keepoutItem, isKeepout, dimensionItem, dimensionOffset, normalOf,
    linearDir, dimensionGeometry, drawDimension, circleOf, displayUnits, segPoint, featureGap, padFeatures, itemFeatures, measure, measureSelected,
    layersMeet, cleanPoints, selfIntersects, editable, moveVertex, insertVertex, deleteVertex, moveEdge, arcEdge, affectedPours, outlineProblem, area, modifyOutline} = globalThis.WafflePCBDraw;
  const A = () => globalThis.Waffle;
  // What an edit that refills pours changes, for the undo journal: the objects it names (objects or
  // ids, in lists) and the board's poured copper with its signature. A repour also drops the tracks
  // an importer derived from a pour, which the pour engine does not name: the journal finds objects
  // that left a list by comparing the list's members, at no cost per object's content.
  const POURED = ["pcbDrawing", "sourcePourSignature"];
  const pouring = doc => (...lists) => [{doc, items: lists.flat().filter(Boolean), fields: POURED}];
  // The board's outline and exact shape, and its rooms.
  const shapeHint = doc => [{doc, items: [], fields: ["outline", "boardShape"]}];
  const roomsHint = doc => [{doc, items: [], fields: ["rooms"]}];
  // Board regions, bend lines and stiffeners (rigid-flex.js) are kept in the board's layer stack.
  const stackHint = doc => [{doc, items: [], fields: ["stackup"]}];

  // ================================================================== editor integration (DOM)
  let H = null, session = null, result = null, hover = null, vdrag = null, dialog = null, pendingContextTarget = null;
  const prefs = {
    pad: {number: "1", shape: "round", w: 1.5, h: 1.5, drill: .8, slotLength: 0, slotAngle: 0, layer: "Multi", plated: true, net: "", angle: 0},
    copper: {layer: null, net: ""}, cutout: {layer: null}, slice: {gap: 0}, keepout: {layer: KEEPOUT, width: .25, restrictions: KEEPOUT_ALL},
    line: {layer: null, width: .2}, dimension: {layer: "Mechanical 2", width: .1, textHeight: 1, units: "auto", precision: null, export: true},
    room: {bind: ""}, stiffener: {side: "Bottom"}, corner: "45"
  };
  const CORNERS = ["45", "any", "90"], CORNER_NAMES = {"45": "45° snap", any: "Any angle", "90": "90° snap"};
  // Tool table: kind is the click sequence; group picks the preference set.
  const TOOLS = {
    "pcb-pad": {kind: "point", group: "pad", title: "Place pad"},
    "pcb-fill": {kind: "rect", group: "copper", title: "Place fill"},
    "pcb-region": {kind: "poly", group: "copper", title: "Place solid region"},
    "pcb-polygon": {kind: "poly", group: "pour", title: "Place polygon pour"},
    "pcb-pour-cutout": {kind: "poly", group: "cutout", title: "Place polygon pour cutout"},
    "polygon-slice": {kind: "line", group: "polygon-slice", title: "Slice polygon pour"},
    "pcb-keepout-track": {kind: "line", group: "keepout", shape: "track", title: "Place keepout track"},
    "pcb-keepout-arc": {kind: "arc-center", group: "keepout", shape: "arc", title: "Place keepout arc"},
    "pcb-keepout-fill": {kind: "rect", group: "keepout", shape: "fill", title: "Place keepout fill"},
    "pcb-keepout-region": {kind: "poly", group: "keepout", shape: "region", title: "Place keepout region"},
    "pcb-line": {kind: "line", group: "line", title: "Place line"},
    "pcb-arc-center": {kind: "arc-center", group: "line", title: "Place arc (centre)"},
    "pcb-arc-edge": {kind: "arc-edge", group: "line", title: "Place arc (edge)"},
    "pcb-arc-3pt": {kind: "arc-3pt", group: "line", title: "Place arc (3 points)"},
    "pcb-dim-linear": {kind: "dim", dim: "linear", group: "dimension", title: "Place linear dimension"},
    "pcb-dim-aligned": {kind: "dim", dim: "aligned", group: "dimension", title: "Place aligned dimension"},
    "pcb-dim-radial": {kind: "dim", dim: "radial", group: "dimension", title: "Place radial dimension"},
    "pcb-dim-angular": {kind: "dim", dim: "angular", group: "dimension", title: "Place angular dimension"},
    "measure-primitives": {kind: "measure", title: "Measure primitives"},
    "board-edit-vertices": {kind: "board", title: "Edit board shape"},
    "board-cutout-rect": {kind: "rect", group: "board-cutout", title: "Place rectangular board cutout"},
    "board-cutout-poly": {kind: "poly", group: "board-cutout", title: "Place polygonal board cutout"},
    // Rooms (WaffleRooms): drawn like a fill or region, reshaped like the board outline.
    "room-rect": {kind: "rect", group: "room", title: "Place rectangular room"},
    "room-poly": {kind: "poly", group: "room", title: "Place polygonal room"},
    "room-edit-vertices": {kind: "room", title: "Edit room shape"},
    // Board planning (WaffleRigidFlex): the lines that divide and bend the board, and stiffener outlines.
    "split-region": {kind: "line", group: "flex", title: "Split region"},
    "add-bend-line": {kind: "line", group: "flex", ends: 2, title: "Add bend line"},
    "add-stiffener": {kind: "poly", group: "flex", title: "Add stiffener"}
  };
  const ACTIONS = [...Object.keys(TOOLS), "measure-selected", "polygon-pour", "polygon-combine", "polygon-subtract"];

  // Whether a shape is drawn corner by corner, with a direction and a mode for the next one.
  const bends = s => s.def.kind === "poly" || s.def.kind === "line" && !s.def.ends;
  function prompt(s) {
    const n = s.pts.length, k = s.def.kind;
    const corners = "[ {route-back} removes the last vertex.] " + CORNER_NAMES[prefs.corner] + ".[ {route-bend} flips the corner.][ {route-mode} changes the mode.]";
    if (s.def.group === "polygon-slice") {
      const scope = s.sliceIds?.length ? " (" + s.sliceIds.length + " selected)" : "";
      const gapNote = prefs.slice.gap > 0 ? " · gap " + fmt(prefs.slice.gap) : "";
      return (n ? "Click to add a slice corner. Right-click, double-click[ or {place-at-pointer}] slices." : "Click to start the slice line" + scope + ".") + gapNote + "[ {tool-properties} sets the gap width.]" + corners + " Esc cancels.";
    }
    const tail = "[ {tool-properties} opens the properties.] Esc ends.";
    if (s.def.ends) return (n ? "Click the end of the line." : "Click the start of the line.") + " Esc ends.";
    if (s.id === "split-region") return (n ? "Click to add a corner. Double-click, right-click[ or {place-at-pointer}] splits the region." : "Click the start of the split line, on the board edge or outside it.") + corners + " Esc cancels.";
    switch (k) {
      case "point": return "Click to place a pad.[ {rotate-ccw} rotates.]" + tail;
      case "rect": return (n ? "Click the opposite corner." : "Click the first corner.") + (s.def.group === "board-cutout" ? " Esc ends." : tail);
      case "poly": return (n < 3 ? "Click to add vertices." : "Click the first vertex, double-click[, {place-at-pointer}] or Esc to close.") + corners;
      case "line": return (n ? "Click to add a corner. Right-click[, {place-at-pointer}] or Esc finishes." : "Click the start of the line.") + corners;
      case "arc-center": return ["Click the arc centre.", "Click the start point (radius).", "Click the end point.[ {rotate-ccw} reverses the direction.]"][n] + tail;
      case "arc-edge": return (n ? "Click the end point.[ {rotate-ccw} flips the side.]" : "Click the start point.") + tail;
      case "arc-3pt": return ["Click the start point.", "Click the end point.", "Click a point on the arc."][n] + tail;
      case "dim": {
        const t = s.def.dim;
        if (t === "radial") return (n ? "Click to place the leader." : "Click an arc, via or round pad, or the centre.") + tail;
        if (t === "angular") return ["Click the vertex.", "Click a point on the first leg.", "Click a point on the second leg.", "Click to place the arc.[ {rotate-ccw} picks the outer angle.]"][n] + tail;
        return ["Click the first point.", "Click the second point.", "Click to place the dimension line." + (t === "linear" ? "[ {rotate-ccw} toggles horizontal / vertical.]" : "")][n] + tail;
      }
      case "measure": return n ? "Click the second object." : "Click the first object to measure clearance from. Esc clears.";
      case "board": return "Drag vertices to reshape, midpoints to add a vertex (Alt: arc), edges to move them.[ {delete} removes the hovered vertex.] Esc ends.";
      case "room": return s.room ? "Drag vertices to reshape, midpoints to add a vertex, edges to move them.[ {delete} removes the hovered vertex.] Click another room to switch, Esc ends." : "Click inside a room to edit its shape. Esc ends.";
    }
    return "";
  }
  const layerName = l => l === KEEPOUT ? "Keep-Out Layer" : WaffleLayers.name(l);
  const copperLayers = () => { try { return H.copperLayers() || ["Top", "Bottom"]; } catch { return ["Top", "Bottom"]; } };
  const activeCopper = () => { const l = H.activeLayer?.(); return isCopper(l) ? l : copperLayers()[0] || "Top"; };
  const OTHER_LAYERS = ["Silk", "Bottom silk", "Mechanical", "Mechanical 2", "Mechanical 3", "Mechanical 4", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Drill drawing", "Drill guide", KEEPOUT];
  function otherLayers() {
    let extra = [];
    try { extra = globalThis.WafflePCBLayerBar?.otherLayers?.(H) || []; } catch {}
    return [...new Set([...OTHER_LAYERS, ...extra.filter(l => l && l !== "Multi")])];
  }
  const allDrawLayers = () => [...copperLayers(), ...otherLayers()];
  const dimLayers = extra => [...new Set([...(extra ? [extra] : []), "Mechanical", "Mechanical 2", "Mechanical 3", "Mechanical 4", ...otherLayers().filter(l => /^Mechanical/.test(l)), "Silk", "Bottom silk", "Drill drawing"])];
  const activeDrawLayer = () => { const l = H?.activeLayer?.(); return l && l !== "Multi" ? l : activeCopper(); };
  // A Layer preference outlives the board it was chosen on (switching boards keeps it when the current layer
  // is unchanged), so it counts only while this board has that layer.
  const onBoard = l => l && allDrawLayers().includes(l) ? l : null;
  const lineLayer = () => onBoard(prefs.line.layer) || activeDrawLayer();
  const regionLayer = () => onBoard(prefs.copper.layer) || activeDrawLayer();
  const cutoutLayer = () => prefs.cutout.layer === "Multi" ? "Multi" : (prefs.cutout.layer && copperLayers().includes(prefs.cutout.layer) ? prefs.cutout.layer : activeCopper());
  const isPcb = () => H?.doc?.()?.kind === "pcb";

  function active() {
    if (!session || !H) return null;
    if (H.tool() !== "pcb-draw" || !isPcb()) { session = null; vdrag = null; hover = null; clearHandleCursor(); return null; }
    return session;
  }
  // Nets and designator counters belong to a project: reset them when another project is open.
  let prefsProject = null;
  function projectPrefs() {
    const key = (H.project().documents || []).map(d => d.id).join("|");
    if (key === prefsProject) return;
    if (prefsProject !== null) { prefs.copper.net = ""; prefs.pad.net = ""; prefs.pad.number = "1"; prefs.room.bind = ""; }
    prefsProject = key;
  }
  function start(id, extra = {}) {
    projectPrefs();
    const def = TOOLS[id];
    if (def.kind === "board" || def.group === "board-cutout") {
      const S = globalThis.WaffleBoardShape;
      if (!S || !S.current(H.doc())) { H.info("Set the board shape first (Design → Board shape)."); return; }
    }
    if (def.group === "polygon-slice") {
      const d = H.doc(), sel = H.selection?.() || [];
      if (!d.items.some(i => i.kind === "polygon" && !i.cutout)) { notifyPoly("This board has no polygon pours to slice."); return; }
      const selPours = sel.filter(pid => { const it = d.items.find(i => i.id === pid); return it?.kind === "polygon" && !it.cutout; });
      extra = {sliceIds: selPours, ...extra};
    }
    if (def.group === "room" || def.kind === "room") {
      const R = globalThis.WaffleRooms;
      if (!R) { H.info("Rooms are unavailable in this build."); return; }
      if (def.kind === "room" && !R.list(H.doc()).length) { H.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room."); return; }
      // The components selected when the tool starts become the new rooms' members.
      if (def.group === "room") { const sel = new Set(H.selection?.() || []); extra = {members: H.doc().items.filter(i => i.kind === "part" && sel.has(i.id)).map(i => i.id), ...extra}; }
    }
    // The tool first: it ends what was under way (a drag, another shape), which resets this module.
    if (H.setTool("pcb-draw", {reads: def.kind === "measure"}) === false) return;
    if (def.group === "flex") globalThis.WaffleRigidFlex.setPlanning(true);
    session = {id, def, pts: [], refs: [], angle: prefs.pad.angle || 0, cw: false, flip: false, dir: null, reflex: false, ...extra};
    H.inspect?.();
    H.info(def.title + ". " + prompt(session));
    try { H.canvas().focus(); } catch {}
    H.redraw();
  }
  function stop() { session = null; vdrag = null; hover = null; clearHandleCursor(); dialog?.close?.(); if (H.tool() === "pcb-draw") H.setTool("select"); H.redraw(); }
  // Polygon Pour by vertices (Place → Polygon pour with nothing selected).
  function drawPour() { start("pcb-polygon"); }

  // ---------- snapping
  function snapped(p) { try { return H.snapAt(p); } catch { return p; } }
  // Altium corner modes: 45° and 90° lay an orthogonal-plus-diagonal (or two orthogonal) pair of
  // segments that ends at the cursor; Space flips which leg comes first.
  function legs(s, q) {
    const prev = s.pts.at(-1);
    if (!prev || prefs.corner === "any" || s.def.ends) return [P(q)];
    const is45 = prefs.corner === "45", path = s.knee ? A().pathBetween(q, prev, is45).reverse() : A().pathBetween(prev, q, is45);
    return path.slice(1).map(P);
  }
  function cursor() { const p = H.pointer?.(); return p ? snapped(p) : null; }
  function refAt(q) {
    const E = globalThis.WafflePCBEdit; if (!E?.objectSnap) return null;
    const d = H.doc(), view = H.view();
    const hit = E.objectSnap(d, H.defs(), q, {radius: 1 / view.scale(), kinds: {pads: true, vias: true, tracks: true}, query: b => view.query(d, H.defs(), b)});
    if (!hit || !hit.id || dist(hit.point, q) > 1e-6) return null;
    const it = d.items.find(i => i.id === hit.id); if (!it) return null;
    if (hit.kind === "track") { const k = it.points.findIndex(p => dist(p, q) < 1e-6); return k >= 0 ? {id: it.id, vertex: k, at: P(it.points[k])} : null; }
    if (it.kind === "part") { const v = A().rotate([q[0] - it.x, q[1] - it.y], -(it.angle || 0)); return {id: it.id, local: P(v)}; }
    return {id: it.id};
  }

  // ---------- committing
  // What was placed, kept for the live operation to report (live.finish), then what to do next.
  function placed(text) { if (session) session.said = text; H.info(text + ". " + prompt(session)); }
  // Why an outline was not placed.
  function refuse(s, text, hint = "") { s.said = text; H.info(text + hint); H.redraw(); }
  function commit(items, text) {
    const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
    if (!list.length) return;
    // These tools only append items, and say which.
    try {
      if (H.edit(() => { H.doc().items.push(...list); }, undefined, list) === false) return;
      const hidden = H.hiddenLayers?.();
      if (hidden) {
        let unhid = false;
        for (const it of list) if (it.layer && hidden.has(it.layer)) { hidden.delete(it.layer); unhid = true; }
        if (unhid) {
          try { globalThis.dispatchEvent?.(new Event("atrium-pcb-appearance")); } catch { H.redraw?.(); }
        }
      }
      placed(text || session.def.title.replace(/^Place (.)/, (_, c) => c.toUpperCase()) + " placed");
    }
    catch (e) { H.info(e.message); }
  }
  // Copper fills and regions take the Net preference, else the net of the copper under the first click.
  const copperOpts = s => {
    const l = regionLayer();
    return {layer: l, net: isCopper(l) ? (prefs.copper.net || s?.net || "") : ""};
  };
  function netUnder(q) {
    const it = H.hitAt?.(q);
    if (!it || isKeepout(it) || it.holeOnly) return "";
    if (it.kind !== "part" && it.kind !== "pad") return it.net || "";
    const layer = regionLayer(), defs = H.defs();
    if (!isCopper(layer)) return "";
    const parent = it.kind === "part" ? it : null;
    const pads = parent ? Waffle.placedFootprint(defs, it, H.doc())?.pads || [] : [it];
    for (const p of pads) for (const f of padFeatures(p, parent, H.doc(), defs)) {
      if (!f.drillOnly && layersMeet(f.layers, [layer]) && featureGap(f, {pts:[q], r:0}).d <= 0) return parent?.pinNets?.[p.number] ?? p.net ?? "";
    }
    return "";
  }
  const keepOpts = () => ({layer: prefs.keepout.layer || KEEPOUT, width: prefs.keepout.width, keepoutRestrictions: prefs.keepout.restrictions ?? KEEPOUT_ALL});
  const lineOpts = () => ({layer: lineLayer(), width: prefs.line.width});
  const dimOpts = () => ({...prefs.dimension, precision: prefs.dimension.precision ?? undefined});
  function arcSpec(s, q) {
    const p = s.pts;
    if (s.def.kind === "arc-center") return p.length >= 2 ? arcFromCenter(p[0], p[1], q, s.cw) : null;
    if (s.def.kind === "arc-edge") return p.length >= 1 ? arcFromEdge(p[0], q, s.flip) : null;
    if (s.def.kind === "arc-3pt") return p.length >= 2 ? arcThrough(p[0], q, p[1]) : null;
    return null;
  }
  // leaving: the tool is being left, so a pour is placed with the properties its dialog starts from.
  function closePoly(s, leaving) {
    const pts = cleanPoints(s.pts);
    if (pts.length < 3) { refuse(s, "A polygon needs at least three distinct vertices."); return; }
    if (selfIntersects(pts)) { refuse(s, "The outline crosses itself.", "[ {route-back} removes vertices.] Esc twice discards it."); return; }
    if (Math.abs(area(pts)) < 1e-9) { refuse(s, "The outline encloses no area."); return; }
    s.pts = []; s.refs = [];
    if (s.def.group === "pour") {
      const PP = globalThis.WafflePolygonPour, PU = globalThis.WafflePolygonPourUI;
      if (!PU?.open) { H.info("Polygon pours are unavailable in this build."); return; }
      const base = pourBase(), d = H.doc(), count = () => d.items.filter(i => i.kind === "polygon").length, before = count();
      if (leaving) {
        const net = PP.defaultNet(d, H.defs()), hint = pouring(d); let r;
        try { if (H.edit(() => { r = PP.place(d, H.defs(), pts, {layer: base.layer, net}, base.options); }, undefined, () => hint(r.item, PP.affected(d, [r.item.id], H.defs()))) === false) return; }
        catch (e) { s.pts = pts; s.said = e.message; H.info(e.message); return; }
        placed("Polygon pour placed on " + layerName(base.layer) + (net ? " · net " + net : "")); return;
      }
      const dlg = PU.open({...base, doc: d, defs: H.defs(), outline: pts});
      // Cancel keeps the drawn outline so it can be closed again or edited.
      dlg?.addEventListener?.("close", () => { if (count() === before && active() === s && !s.pts.length) { s.pts = pts; s.kept = true; H.info("Pour cancelled; the outline is kept.[ {place-at-pointer} reopens the properties.] Esc discards it."); H.redraw(); } }, {once: true});
      H.info("Polygon outline drawn: set its properties. Then click to draw another, or Esc."); H.redraw(); return;
    }
    if (s.def.group === "cutout") {
      const layer = cutoutLayer(), it = pourCutoutItem(pts, {layer}), d = H.doc(), PP = globalThis.WafflePolygonPour;
      let repoured = 0, err = null, poured = [];
      const hint = pouring(d);
      try {
        H.edit(() => {
          d.items.push(it);
          const ids = poured = PP?.apply ? affectedPours(d, it, H.defs(), {project: H.project()}) : [];
          if (ids.length) {
            try { PP.apply(d, H.defs(), {project: H.project(), only: ids, reuse: false}); repoured = ids.length; }
            catch (e) { err = e.message; }
          }
        }, undefined, () => hint([it], poured));
        const hidden = H.hiddenLayers?.();
        if (hidden && it.layer && hidden.has(it.layer)) {
          hidden.delete(it.layer);
          try { globalThis.dispatchEvent?.(new Event("atrium-pcb-appearance")); } catch { H.redraw?.(); }
        }
        placed("Polygon pour cutout placed on " + (layer === "Multi" ? "All copper layers" : layerName(layer)) +
          (repoured ? " · repoured " + repoured + " pour" + (repoured === 1 ? "" : "s") : "") +
          (err ? " · repour failed (" + err + "); pours are marked stale" : ""));
      } catch (e) { H.info(e.message); }
      H.redraw(); return;
    }
    if (s.def.group === "board-cutout") {
      if (!placeBoardCutout(s, pts)) { s.pts = pts; s.kept = true; }
      H.redraw(); return;
    }
    if (s.def.group === "room") { placeRoom(s, pts); H.redraw(); return; }
    if (s.def.group === "flex") { placeFlex(s, pts); H.redraw(); return; }
    if (s.def.group === "keepout") commit(keepoutItem({type: "region", points: pts}, keepOpts()));
    else commit(regionItem(pts, copperOpts(s)), regionMessage(s));
  }
  const stiffenerOpts = () => { const {material, thickness} = globalThis.WaffleStackup.blank("Stiffener"); return {material, thickness, ...prefs.stiffener}; };
  // Board planning changes the layer stack, each change as one undo step. False when it was refused, which is said.
  function flexEdit(run) {
    const d = H.doc(), kept = planned;
    try { return H.edit(() => run(globalThis.WaffleRigidFlex, d, H.defs()), undefined, stackHint(d)) !== false; }
    catch (e) { planned = kept; if (session) session.said = e.message; H.info(e.message); return false; }
  }
  function placeFlex(s, pts) {
    let made;
    if (!flexEdit((RF, d, defs) => {
      if (s.def.ends) made = RF.addBend(d, {a: pts[0], b: pts[1]}, defs, H.project());
      else if (s.def.kind === "poly") made = RF.addStiffener(d, {...stiffenerOpts(), points: pts}, defs);
      else if (!(made = RF.splitRegion(d, pts, {defs})).ok) throw Object.assign(Error(made.problem), {quiet: true});
    })) return;
    if (s.def.ends) placed(made.name + " added (" + made.angle + "°, inside radius " + fmt(made.radius) + "); select it to edit it in Properties");
    else if (s.def.kind === "poly") placed(made.name + " added on the " + made.side.toLowerCase() + " side (" + made.material + ", " + fmt(made.thickness) + ")");
    else { stop(); H.info("Region split. Select a region " + (substacks().some(x => x.flex) ? "to choose its substack in Properties." : "to name it. To make one flexible, add a flex substack with New flex… in the Layer stack manager.")); }
  }
  function placeBoardCutout(s, pts) {
    const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, d = H.doc();
    const shape = S?.current(d);
    if (!shape || !E?.cutoutProblem) { H.info("Set the board shape first (Design → Board shape)."); return false; }
    const contour = S.fromPolygon(pts).contour;
    const problem = E.cutoutProblem(shape, contour);
    if (problem) { refuse(s, problem); return false; }
    try {
      H.edit(() => S.apply(d, E.addCutout(shape, contour), shape.source), undefined, shapeHint(d));
      placed("Board cutout placed");
      return true;
    } catch (err) { H.info(err.message); return false; }
  }
  function boardContourProblem(before, next, ci) {
    const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing;
    if (!S || !next) return null;
    if (ci != null && ci >= 0 && E?.cutoutProblem) return E.cutoutProblem(before, next.cutouts?.[ci], ci);
    if (!next.contour?.length || !(Math.abs(S.signedArea(next.contour)) >= 1e-9)) return "The board outline encloses no area.";
    const cross = S.crossingProblem(next, next.contour);
    if (cross) return cross;
    const pre = new Set(S.misplacedCutouts(before));
    return S.misplacedCutouts(next).some(i => !pre.has(i)) ? "A cutout would end up outside the board or inside another cutout." : null;
  }
  // Rooms: the Bind to choice (Tab properties), else the components selected when the tool started, else
  // (WaffleRooms.add) the components whose origin lies inside the shape.
  function roomBindings(s) {
    const out = [["", s?.members?.length ? "Selected components (" + s.members.length + ")" : "Components inside the shape"]];
    try { for (const n of globalThis.WaffleComponentClasses?.names?.(H.doc(), H.project(), {rooms: false}) || []) out.push(["class:" + n, "Component class " + n]); } catch {}
    try { for (const c of globalThis.WaffleMultichannel?.channels?.(H.project()) || []) out.push(["channel:" + c.id, "Channel " + c.label]); } catch {}
    for (const e of globalThis.WaffleMultichannel?.inlineChannels?.(H.project()) || []) out.push(["channel:" + e.channel.id, "Channel " + e.name]);
    return out;
  }
  function placeRoom(s, pts) {
    const R = globalThis.WaffleRooms, d = H.doc(), bind = roomBindings(s).some(([v]) => v && v === prefs.room.bind) ? prefs.room.bind : "";
    const spec = bind.startsWith("class:") ? {componentClass: bind.slice(6)} : bind.startsWith("channel:") ? {channel: bind.slice(8)} : s.members?.length ? {members: s.members} : {};
    let room = null;
    try { H.edit(() => { room = R.add(d, {points: pts, ...spec, project: H.project()}); }, undefined, roomsHint(d)); }
    catch (err) { H.info(err.message); return; }
    if (!room) return;
    s.members = [];  // the selection binds the first room only; later ones take the parts inside them
    const n = R.members(d, room).length;
    placed((/^room\b/i.test(room.name) ? "" : "Room ") + room.name + " placed with " + n + " component" + (n === 1 ? "" : "s") + (room.componentClass ? " of class " + room.componentClass : room.channel ? " of its channel" : ""));
  }
  function regionMessage(s) {
    const o = copperOpts(s);
    return (s.id === "pcb-fill" ? "Fill" : "Region") + " placed on " + layerName(o.layer) +
      (isCopper(o.layer) ? (o.net ? " · net " + o.net : " · no net: it joins every net it touches") : "");
  }
  function notifyPoly(msg, kind = "info") {
    if (!msg) return;
    H.info(msg);
    globalThis.WaffleToast?.show?.(msg, {kind});
  }
  function guardLockedIds(ids) {
    const E = globalThis.WafflePCBEdit;
    if (E?.guardLocked) return E.guardLocked(ids);
    const d = H.doc(), set = new Set(ids || []);
    const locked = (d?.items || []).filter(i => set.has(i.id) && i.locked);
    if (!locked.length) return true;
    notifyPoly(locked.length === 1 ? "That polygon pour is locked — unlock in Inspector" : locked.length + " objects are locked — unlock in Inspector", "warning");
    return false;
  }
  function sliceLayerOpts(s) {
    if (s.sliceIds?.length) return {ids: s.sliceIds};
    const activePane = H.panes?.()?.find?.(p => p.active);
    if (activePane?.options?.layerMode === "single") return {layers: [activeCopper()]};
    return {hiddenLayers: H.hiddenLayers?.() || new Set()};
  }
  function sliceCandidates(s) {
    const d = H.doc();
    if (!d?.items) return [];
    const opts = sliceLayerOpts(s);
    if (opts.ids?.length) {
      const set = new Set(opts.ids);
      return d.items.filter(i => i.kind === "polygon" && !i.cutout && set.has(i.id));
    }
    const allow = opts.layers ? new Set(opts.layers) : null;
    const hidden = opts.hiddenLayers ? new Set(opts.hiddenLayers) : null;
    return d.items.filter(i => i.kind === "polygon" && !i.cutout && (!allow || allow.has(i.layer)) && (!hidden || !hidden.has(i.layer)));
  }
  function finishLine(s) {
    const pts = s.pts.slice(); s.pts = [];
    if (pts.length < 2) { H.redraw(); return; }
    if (s.def.group === "polygon-slice") {
      const PP = globalThis.WafflePolygonPour, d = H.doc();
      if (!PP?.slicePolygons) { notifyPoly("Polygon pours are unavailable in this build."); H.redraw(); return; }
      const opts = {...sliceLayerOpts(s), gap: prefs.slice.gap || 0, project: H.project()};
      const check = PP.slicePolygons(d, H.defs(), pts, {...opts, dryRun: true});
      if (!check.ok) {
        if (check.reason === "locked" && check.lockedIds?.length) guardLockedIds(check.lockedIds);
        else notifyPoly(check.message, check.reason === "missed" ? "info" : "warning");
        H.redraw();
        return;
      }
      let res = null;
      const hint = pouring(d);
      try {
        H.edit(() => { res = PP.slicePolygons(d, H.defs(), pts, opts); }, undefined, () => hint(res?.sliced, res?.created, res?.cutouts, res?.repoured));
      } catch (err) {
        notifyPoly(err.message, "danger");
        H.redraw();
        return;
      }
      if (!res?.ok) { notifyPoly(res?.message || "Could not slice polygon.", "warning"); H.redraw(); return; }
      stop();
      if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
      notifyPoly(res.message, "success");
      H.redraw();
      return;
    }
    if (s.def.group === "flex") { placeFlex(s, pts); H.redraw(); return; }
    commit(s.def.group === "keepout" ? keepoutItem({type: "track", points: pts}, keepOpts()) : lineItem(pts, lineOpts()));
  }
  function dimFrom(s, q) {
    const t = s.def.dim, p = s.pts, o = dimOpts();
    if (t === "linear" || t === "aligned") {
      if (p.length < 2) return null;
      const dir = t === "linear" ? s.dir || linearDir(p[0], p[1], q) : undefined;
      return dimensionItem(t, p, {...o, dir, offset: dimensionOffset(t, p, q, dir), refs: s.refs, id: "preview-dim"});
    }
    if (t === "radial") {
      if (!p.length) return null;
      let e = q;
      if (s.circle) { const u = unit([q[0] - p[0][0], q[1] - p[0][1]]); e = [p[0][0] + u[0] * s.circle.r, p[0][1] + u[1] * s.circle.r]; }
      if (dist(p[0], e) < EPS) return null;
      return dimensionItem("radial", [p[0], e], {...o, circle: s.circle?.id, id: "preview-dim"});
    }
    if (t === "angular") {
      if (p.length < 3) return p.length === 2 ? dimensionItem("angular", [p[0], p[1], q], {...o, id: "preview-dim"}) : null;
      return dimensionItem("angular", p, {...o, radius: Math.max(dist(p[0], q), .2), reflex: s.reflex, id: "preview-dim"});
    }
    return null;
  }
  // q: the point, snapped; at: where the pointer is, for what lies under it.
  function click(q, at = q) {
    const s = active(); if (!s) return;
    const k = s.def.kind;
    if (k === "point") {
      const pp = prefs.pad;
      commit(padItem(q, {...pp, angle: s.angle}));
      if (/^\d+$/.test(pp.number)) pp.number = String(+pp.number + 1);
      return;
    }
    if (k === "rect") {
      if (!s.pts.length && s.def.group === "copper" && isCopper(regionLayer())) s.net = netUnder(at);
      s.pts.push(q);
      if (s.pts.length === 2) {
        const [a, b] = s.pts; s.pts = [];
        if (Math.abs(a[0] - b[0]) < EPS || Math.abs(a[1] - b[1]) < EPS) { H.info("Drag out a rectangle with some area."); return; }
        if (s.def.group === "board-cutout") { placeBoardCutout(s, rectPoints(a, b)); H.redraw(); return; }
        if (s.def.group === "room") { placeRoom(s, rectPoints(a, b)); H.redraw(); return; }
        if (s.def.group === "keepout") commit(keepoutItem({type: "fill", a, b}, keepOpts()));
        else commit(fillItem(a, b, copperOpts(s)), regionMessage(s));
        s.net = ""; H.redraw(); return;
      }
      H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "poly") {
      const n = s.pts.length;
      // Clicking the first vertex, or clicking the last one again (the second click of a double-click), closes.
      if (n >= 3 && (nearScreen(q, s.pts[0], 7) || dist(q, s.pts[n - 1]) < EPS)) { closePoly(s); return; }
      if (n && dist(q, s.pts[n - 1]) < EPS) return;
      if (!n && s.def.group === "copper" && isCopper(regionLayer())) s.net = netUnder(at);
      for (const v of n ? legs(s, q) : [P(q)]) if (!s.pts.length || dist(v, s.pts.at(-1)) > EPS) s.pts.push(v);
      s.kept = false; H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "line") {
      const n = s.pts.length;
      if (n >= 2 && dist(q, s.pts[n - 1]) < EPS) { finishLine(s); return; }
      if (n && dist(q, s.pts[n - 1]) < EPS) return;
      for (const v of n ? legs(s, q) : [P(q)]) if (!s.pts.length || dist(v, s.pts.at(-1)) > EPS) s.pts.push(v);
      if (s.pts.length === s.def.ends) { finishLine(s); return; }
      H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "arc-center" || k === "arc-edge" || k === "arc-3pt") {
      const need = k === "arc-edge" ? 2 : 3;
      if (s.pts.length === need - 1) {
        const spec = arcSpec(s, q); s.pts = [];
        if (!spec || !(spec.r > 0)) { H.info("These points do not make an arc."); return; }
        commit(s.def.group === "keepout" ? keepoutItem({type: "arc", arc: spec}, keepOpts()) : arcItem(spec, lineOpts()));
        return;
      }
      if (s.pts.length && dist(q, s.pts.at(-1)) < EPS) return;
      s.pts.push(q); H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "dim") {
      const t = s.def.dim;
      if (t === "radial" && !s.pts.length) {
        const hit = H.hitAt?.(at), c = circleOf(hit);
        if (c && c.r > 0) { s.circle = {id: hit.id, r: c.r}; s.pts = [P(c.c)]; }
        else s.pts = [q];
        H.info(prompt(s)); H.redraw(); return;
      }
      const need = t === "angular" ? 4 : t === "radial" ? 2 : 3;
      if (s.pts.length === need - 1) {
        const it = dimFrom(s, q); s.pts = []; s.refs = []; s.circle = null; s.dir = null;
        if (!it) { H.info("Pick distinct points."); return; }
        it.id = newId(); commit(it, "Dimension placed: " + dimensionGeometry(it, {units: displayUnits()}).label);
        return;
      }
      if (s.pts.length && dist(q, s.pts.at(-1)) < EPS) return;
      if (t === "linear" || t === "aligned") s.refs.push(refAt(q));
      s.pts.push(q); H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "measure") {
      const hit = H.hitAt?.(at);
      if (!hit) { H.info("Click an object."); return; }
      if (!s.first) { s.first = hit; result = null; H.info(prompt({...s, pts: [1]})); H.redraw(); return; }
      try {
        const m = measure(H.doc(), H.defs(), s.first, hit);
        result = {...m, text: (m.overlap ? "Overlapping · clearance 0" : "Clearance " + fmt(m.d)) + " (" + fmt(m.d, "other") + ")" + (m.outline ? " · unpoured polygon: outline" : "")};
        H.info(describe(s.first) + " ↔ " + describe(hit) + ": " + result.text + ". Click another pair, Esc clears.");
      } catch (err) { H.info(err.message); }
      s.first = null; H.redraw();
    }
  }
  const fmt = (mm, which) => { const u = displayUnits(), w = which === "other" ? (u === "mil" ? "mm" : "mil") : u; return A().units.format(mm, w, w === "mil" ? 2 : 4); };
  const describe = i => i.kind === "part" ? i.ref : i.kind === "track" ? "Track" + (i.net ? " " + i.net : "") : i.kind === "via" ? "Via" + (i.net ? " " + i.net : "") :
    i.kind === "pad" ? "Pad" + (i.net ? " " + i.net : "") : i.kind === "polygon" ? (i.cutout ? "Polygon cutout" : "Polygon" + (i.net ? " " + i.net : "")) : isKeepout(i) ? "Keep-out" : i.kind[0].toUpperCase() + i.kind.slice(1);
  function nearScreen(a, b, px) { const v = H.view(), s = v.worldToScreen(a), t = v.worldToScreen(b); return Math.hypot(s[0] - t[0], s[1] - t[1]) <= px; }
  function pourBase() {
    return {doc: H.doc(), defs: H.defs(), unit: H.project().units || "mm", edit: H.edit, info: H.info, layer: activeCopper(), options: {project: H.project()}};
  }

  // ---------- the live operation (editor.js liveTools): the points of a shape, or a handle being dragged
  const closable = s => s.def.kind === "poly" ? s.pts.length >= 3 : s.def.kind === "line" && s.pts.length >= 2;
  const complete = (s, leaving) => s.def.kind === "poly" ? closePoly(s, leaving) : finishLine(s);
  const original = () => {
    const d = H.doc(), {board, room, id} = vdrag;
    if (board) return globalThis.WaffleBoardShape.current(d);
    return (room ? globalThis.WaffleRooms.list(d).find(r => r.id === room) : d.items.find(i => i.id === id))?.points;
  };
  const live = {
    get name() { return vdrag ? "shape edit" : "shape"; },
    tool: "pcb-draw",
    get drag() { return !!vdrag; },
    get holds() { return vdrag && original; },
    live: () => !!vdrag || !!active() && (session.pts.length > 0 || !!session.first),
    back() {
      const s = session;
      if (vdrag || s.first) { live.cancel(); return; }
      s.pts.pop(); s.refs.length = Math.min(s.refs.length, s.pts.length); s.kept = false;
      if (!s.pts.length) s.circle = null;
      H.info(prompt(s)); H.redraw();
    },
    // Escape only cancels a slice or a region split, and discards an outline it could not place or whose pour was cancelled.
    finish(leaving) {
      const s = session;
      if (vdrag || !closable(s) || s.kept || s.def.group === "polygon-slice" || s.id === "split-region") return live.cancel();
      s.said = ""; complete(s, leaving);
      if (!s.pts.length) return s.said;
      if (!leaving) { s.kept = true; return ""; }
      return s.said + " " + live.cancel();
    },
    cancel() {
      if (vdrag) { vdrag = null; hover = null; clearHandleCursor(); H.info("Edit cancelled."); H.redraw(); return "Edit cancelled."; }
      const s = session, shape = s.pts.length > 0;
      s.pts = []; s.refs = []; s.first = null; s.circle = null; s.kept = false;
      H.info("Cancelled. " + prompt(s)); H.redraw();
      return shape ? "The unfinished shape was discarded." : "";
    },
    // What this module does for a command at this moment (editor.js toolCommand).
    get commands() {
      if (vdrag) return {delete: live.cancel};
      const s = active();
      if (!s) {
        // Each is looked up when it is asked for.
        return {
          get delete() { const it = hover?.type === "vertex" && outlineNow(), list = plannedList(); if (it && hover.id === it.id && !(it.open && it.points.length < 3)) return () => removeVertex(it); return list.length ? () => removePlanned(list) : undefined; },
          get nudge() { const list = plannedList(); return list.length ? by => movePlanned(list, H.boardStep(by).map(v => v * H.doc().grid)) : undefined; },
          get "select-all"() { const all = movable(plannedObjects()); return all.length ? () => pickPlanned(all) : undefined; },
          get "select-at-pointer"() { const at = plannedObjects().length && H.pointer?.(), o = at && (plannedAt(at, 6 / H.view().scale()) || plannedAround(at)); return o ? () => pickPlanned([o]) : undefined; }
        };
      }
      const turn = turning(s), kind = s.def.kind, own = {"tool-properties": openProperties};
      if (turn) { own["rotate-ccw"] = () => { turn(-90); H.redraw(); }; own["rotate-cw"] = () => { turn(90); H.redraw(); }; }
      if (bends(s)) {
        own["route-bend"] = () => { s.knee = !s.knee; H.info("Corner flipped · " + CORNER_NAMES[prefs.corner]); H.redraw(); };
        own["route-mode"] = () => { prefs.corner = CORNERS[(CORNERS.indexOf(prefs.corner) + 1) % CORNERS.length]; H.info(CORNER_NAMES[prefs.corner]); H.redraw(); };
        own["route-back"] = () => { if (live.live()) live.back(); };
        if (closable(s)) own["place-at-pointer"] = () => complete(s);
      } else if (kind === "board") own.delete = boardDelete;
      else if (kind === "room") own.delete = () => roomDelete(s);
      else if (live.live()) own.delete = live.back;
      return own;
    },
    enter(p) {
      const s = active();
      if (!s || s.def.kind === "board" || s.def.kind === "room") { H.info("Edit the shape with the pointer; this tool takes no typed points."); return false; }
      click(p, H.pointer?.() || p); H.redraw();
      return true;
    }
  };

  // What Rotate does in a tool, by degrees; undefined where nothing turns.
  function turning(s) {
    const k = s.def.kind, dim = s.def.dim;
    if (k === "point") return deg => { s.angle = mod(s.angle + H.boardTurn(deg), 360); H.info("Rotation " + s.angle + "°"); };
    if (k === "arc-center") return () => { s.cw = !s.cw; H.info(s.cw ? "Clockwise" : "Counter-clockwise"); };
    if (k === "arc-edge") return () => { s.flip = !s.flip; H.info("Arc flipped to the other side"); };
    if (dim === "linear") return () => { const q = cursor(); s.dir = (s.dir || (q && s.pts.length >= 2 ? linearDir(s.pts[0], s.pts[1], q) : "h")) === "h" ? "v" : "h"; H.info(s.dir === "h" ? "Horizontal" : "Vertical"); };
    if (dim === "angular") return () => { s.reflex = !s.reflex; H.info(s.reflex ? "Outer angle" : "Inner angle"); };
  }
  function removeVertex(it) {
    try { applyPoints(it, it.open ? it.points.filter((_, k) => k !== hover.index) : deleteVertex(it.points, hover.index), "Vertex removed"); }
    catch (err) { H.info(err.message); }
    hover = null; clearHandleCursor();
  }

  // ---------- vertex editing on the selected polygon / region / keep-out
  function selectedEditable() {
    if (!H || H.tool() !== "select" || !isPcb()) return null;
    const ids = H.selection(); if (ids.length !== 1) return null;
    // (By the journal's index of the board's objects; the list is read while it has none.)
    const d = H.doc(), it = globalThis.WaffleUndoStore?.documentItems?.(d, H.project?.())?.byId.get(ids[0]) ?? d.items.find(i => i.id === ids[0]);
    return editable(it) && !it.locked ? it : null;
  }

  // ---------- board planning: bend lines, stiffeners, split lines and regions are picked, moved, reshaped and deleted on the board
  // They live in the layer stack, so they are selected here and not among the board's items: {kind, id} each. The
  // selection ends when another object, or nothing, is selected (the "selection" event).
  let planned = [];
  const PLANNED = {
    bends: {title: "Bend line", hint: "Drag the line or an end to move it.", edit: "editBend", remove: "removeBend", shape: (RF, d, o, p, defs) => RF.editBend(d, o.id, {a: p[0], b: p[1]}, defs)},
    stiffeners: {title: "Stiffener", hint: "Drag inside it to move it, a vertex or an edge to reshape it.", edit: "editStiffener", remove: "removeStiffener", shape: (RF, d, o, points, defs) => RF.editStiffener(d, o.id, {points}, defs)},
    splits: {title: "Split line", hint: "Drag the line or an end to move it.", remove: "removeSplit", shape: (RF, d, o, points, defs) => RF.moveSplit(d, o.id, points, defs)},
    regions: {title: "Board region", hint: "Drag a split line to change its shape.", edit: "editRegion", remove: "removeRegion"}
  };
  // {kind, id, row, points, open}: open for a line. Stiffener layers of a substack take their region's outline.
  function plannedObjects() {
    if (!H || !isPcb() || H.tool() !== "select" || !globalThis.WaffleRigidFlex.planning()) return [];
    const RF = globalThis.WaffleRigidFlex, R = RF.regionsResolved(H.doc(), H.defs()), all = (kind, rows, points, open) => rows.map(row => ({kind, id: row.id, row, points: points(row), open}));
    return [...all("bends", R.bends, b => [b.a, b.b], true), ...all("stiffeners", R.stiffeners.filter(s => s.region == null), s => s.points),
      ...all("splits", RF.splitLines(R), l => l.points, true), ...all("regions", R.regions, g => g.points)];
  }
  const same = (p, q) => p.kind === q.kind && p.id === q.id;
  const plannedList = () => planned.length ? plannedObjects().filter(o => planned.some(p => same(p, o))) : [];
  const plannedNow = () => { const list = plannedList(); return list.length === 1 ? list[0] : null; };
  // What a move takes: a region follows its split lines.
  const movable = list => list.filter(o => o.kind !== "regions");
  // The line or outline within reach of p.
  function plannedAt(p, reach) {
    let best = null;
    for (const o of movable(plannedObjects())) for (let k = o.open ? 1 : 0; k < o.points.length; k++) {
      const d = segPoint(p, o.points.at(k - 1), o.points[k]);
      if (d <= reach) { reach = d; best = o; }
    }
    return best;
  }
  // The stiffener or region around p, where no object of the board lies.
  function plannedAround(p) {
    const inside = globalThis.WaffleRigidFlex.geometry.inside, list = plannedObjects().filter(o => !o.open && inside(p, o.points));
    if (!list.length) return null;
    const [x, y] = H.view().worldToScreen(p), c = H.canvas(), r = c.getBoundingClientRect();
    return H.hit?.(c, x + r.left, y + r.top)?.item ? null : list[0];
  }
  function pickPlanned(list) {
    H.select([]);
    planned = list.map(({kind, id}) => ({kind, id})); hover = null; H.inspect?.(); H.redraw();
    if (list.length) H.info(list.length > 1 ? plannedName(list) + " selected. " + plannedHint(list) : list[0].row.name + " selected. " + plannedHint(list));
  }
  const togglePlanned = o => { const list = plannedList(); pickPlanned(list.some(p => same(p, o)) ? list.filter(p => !same(p, o)) : [...list, o]); };
  const plannedName = list => list.length === 1 ? list[0].row.name : list.length + " planning objects";
  const plannedHint = list => (list.length > 1 ? "Drag one to move them." : PLANNED[list[0].kind].hint) + "[ {delete} removes " + (list.length > 1 ? "them" : "it") + ".]";
  // After a change to the regions: the bend lines it left in a rigid one.
  function plannedEdit(run) {
    const stiff = () => globalThis.WaffleRigidFlex.regionsResolved(H.doc(), H.defs()).bends.filter(b => b.region && !b.flex), was = new Set(stiff().map(b => b.id));
    if (!flexEdit(run)) return null;
    const now = stiff().filter(b => !was.has(b.id)).map(b => b.name);
    return now.length ? ". " + now.join(", ") + (now.length > 1 ? " now lie" : " now lies") + " in a rigid region, which does not bend" : "";
  }
  function removePlanned(list) {
    let done = null;
    const order = Object.keys(PLANNED), note = plannedEdit((RF, d, defs) => {
      for (const o of [...list].sort((p, q) => order.indexOf(p.kind) - order.indexOf(q.kind))) {
        const R = list.length > 1 && RF.regionsResolved(d, defs), m = o.kind === "splits" && mid(o.points[0], o.points[1]);
        // Regions that joined gave the lines beside them other ids, and may have taken one of the list with them.
        const now = !R || o.kind === "bends" || o.kind === "stiffeners" ? o : o.kind === "regions" ? R.regions.find(g => g.id === o.id) : RF.splitLines(R).find(l => l.points.some((p, k) => k && segPoint(m, l.points[k - 1], p) < 1e-6));
        if (now) done = RF[PLANNED[o.kind].remove](d, now.id, defs);
      }
    });
    if (note == null) return;
    H.select([]);
    const [o] = list;
    H.info((list.length > 1 ? plannedName(list) + " deleted" : o.kind === "splits" ? "Split line deleted. " + done.gone.name + " is now part of " + done.into.name :
      o.kind === "regions" ? o.row.name + " deleted. Its area is now part of " + done.into.name : o.row.name + " deleted") + note);
  }
  // One undo step for all. Of split lines the one ahead goes first, so that none runs into the next.
  function movePlanned(list, [dx, dy]) {
    const items = movable(list);
    if (!items.length) { H.info("A region has no place of its own. Drag a split line beside it."); return; }
    const ahead = o => o.kind === "splits" ? Math.max(...o.points.map(p => p[0] * dx + p[1] * dy)) : -Infinity;
    const note = plannedEdit((RF, d, defs) => { for (const o of items.sort((p, q) => ahead(q) - ahead(p) || 0)) PLANNED[o.kind].shape(RF, d, o, o.points.map(p => [p[0] + dx, p[1] + dy]), defs); });
    if (note != null) H.info(plannedName(items) + " moved" + note);
    H.redraw();
  }
  // Fields the schema refuses go back to what the board has.
  function setPlanned(o, fields) {
    const note = plannedEdit((RF, d, defs) => RF[PLANNED[o.kind].edit](d, o.id, fields, defs));
    if (note != null) H.info(o.row.name + " changed" + note); else H.inspect?.();
  }
  // The hook of WaffleCanvasInput.documentHit: what the menu, touch and Zoom to Selected Object act on. One of several
  // selected objects stands for them all.
  function inputAt(point, scale) {
    const now = plannedList(), o = point ? plannedAt(point, 6 / scale) || plannedAround(point) : now[0];
    if (!o) return null;
    const list = now.some(p => same(p, o)) ? now : [o];
    return {item: {id: o.id, kind: o.kind}, box: A().bounds(list.flatMap(p => p.points)), label: plannedName(list), pick: () => pickPlanned(list), remove: () => removePlanned(list)};
  }
  const outlineNow = () => { const it = selectedEditable() || plannedNow(); return it?.kind === "regions" ? null : it; };
  // Handles shown at this zoom: vertices at least 6 px apart, midpoints on edges of 16 px or more. A line of two points has no midpoint.
  function visibleHandles(points, toScreen, open) {
    const out = [], n = points.length; let last = null;
    for (let k = 0; k < n; k++) {
      const a = toScreen(points[k]), b = toScreen(points[(k + 1) % n]);
      if (!last || Math.hypot(a[0] - last[0], a[1] - last[1]) >= 6) { out.push({type: "vertex", index: k, at: points[k], s: a}); last = a; }
      if (n > 2 && !(open && k === n - 1) && Math.hypot(b[0] - a[0], b[1] - a[1]) >= 16) { const m = mid(points[k], points[(k + 1) % n]); out.push({type: "mid", index: k, at: m, s: toScreen(m)}); }
    }
    return out;
  }
  function handleAt(points, p, open) {
    const v = H.view(), s = v.worldToScreen(p);
    let best = null, bd = 7;
    for (const h of visibleHandles(points, v.worldToScreen, open)) { const t = h.s, d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d <= bd + (h.type === "vertex" ? .5 : 0)) { bd = d; best = {type: h.type, index: h.index, at: h.at}; } }
    if (best) return best;
    const tol = 5 / v.scale(), n = points.length;
    for (let k = 0; k < (open ? n - 1 : n); k++) if (segPoint(p, points[k], points[(k + 1) % n]) <= tol) return {type: "edge", index: k, at: p};
    return null;
  }
  function dragPoints(d, q) {
    const {pts, h} = d;
    if (h.type === "vertex") return moveVertex(pts, h.index, q);
    if (h.type === "mid") return d.alt ? arcEdge(pts, h.index, q) : insertVertex(pts, h.index, q);
    if (h.type === "edge") return moveEdge(pts, h.index, [q[0] - d.origin[0], q[1] - d.origin[1]]);
    return pts;
  }
  // One undo step: the new outline and, for a polygon, the repour of every pour it affects
  // (Altium's polygon modify). Synchronous, so undo, redo and other edits never interleave.
  function applyPoints(it, pts, msg) {
    const check = it.open ? null : outlineProblem(pts);
    if (check) { H.info(check + " Nothing changed."); H.redraw(); return; }
    if (it.row) {
      const note = plannedEdit((RF, d, defs) => PLANNED[it.kind].shape(RF, d, it, pts, defs));
      if (note != null) H.info((it.open ? it.row.name + " moved" : msg + " · " + it.row.name) + note);
      H.redraw(); return;
    }
    let res = null;
    try {
      const d = H.doc(), hint = pouring(d);
      H.edit(() => { res = modifyOutline(d, H.defs(), it, pts, {project: H.project()}); }, undefined, () => hint([it], res?.touched));
      H.info(msg + (res.repoured.length ? " · repoured " + res.repoured.length + " pour" + (res.repoured.length === 1 ? "" : "s") + " (" + res.ms + " ms)" : "") + (res.error ? " · repour failed (" + res.error + "); pours are marked stale" : ""));
    } catch (err) { H.info(err.message); }
  }

  // ---------- board outline vertex editing (WaffleBoardShape vertex API)
  function boardShape() { return vdrag?.board ? vdrag.preview || vdrag.shape : globalThis.WaffleBoardShape?.current(H.doc()); }
  function boardHandleAt(shape, p) {
    const shapeEdit = globalThis.WaffleBoardShapeEditing, v = H.view(), s = v.worldToScreen(p);
    let best = null, bd = 7;
    for (const h of shapeEdit.vertices(shape)) { const t = v.worldToScreen(h.at), d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d <= bd) { bd = d; best = h; } }
    if (best) return best;
    const tol = 5 / v.scale();
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => c.forEach((g, k) => {
      if (best || g.kind !== "line") return;
      if (segPoint(p, g.a, g.b) <= tol) best = {type: "edge", ref: {contour: ci - 1, index: k}, at: p};
    }));
    return best;
  }
  function touchGrips(p, consider) {
    if (!H || !isPcb()) return;
    if (active()?.def.kind === "board") {
      const shape = boardShape();
      if (shape) {
        for (const h of globalThis.WaffleBoardShapeEditing.vertices(shape)) consider(h.at,null);
        if (boardHandleAt(shape,p)?.type === "edge") consider(p,null,1);
      }
    } else if (active()?.def.kind === "room") {
      const room = sessionRoom(active());
      if (room) for (const h of visibleHandles(room.points,H.view().worldToScreen)) consider(h.at,null);
    } else {
      const item = outlineNow();
      if (item) for (const h of visibleHandles(item.points,H.view().worldToScreen,item.open)) consider(h.at,item.row?null:item);
    }
  }
  function boardDrag(d, q) {
    const S = globalThis.WaffleBoardShapeEditing, h = d.h;
    if (h.type === "vertex") return S.moveVertex(d.shape, h.ref, q);
    if (h.type === "mid") {
      if (d.alt) return S.convertToArc(d.shape, h.ref, {through: q});
      const ins = S.insertVertex(d.shape, h.ref, d.origin);
      return S.moveVertex(ins, {contour: h.ref.contour, index: h.ref.index + 1}, q);
    }
    if (h.type === "edge") {
      const c = h.ref.contour == null || h.ref.contour < 0 ? d.shape.contour : d.shape.cutouts[h.ref.contour], g = c[h.ref.index];
      const nv = normalOf(g.a, g.b), t = (q[0] - d.origin[0]) * nv[0] + (q[1] - d.origin[1]) * nv[1];
      const a = [g.a[0] + nv[0] * t, g.a[1] + nv[1] * t], b = [g.b[0] + nv[0] * t, g.b[1] + nv[1] * t];
      const next = {contour: h.ref.contour, index: (h.ref.index + 1) % c.length};
      return S.moveVertex(S.moveVertex(d.shape, h.ref, a), next, b);
    }
    return d.shape;
  }
  function boardDelete() {
    const S = globalThis.WaffleBoardShape;
    if (hover?.board !== true || hover.type !== "vertex") { H.info("Point at a vertex to delete it."); return; }
    try {
      const cur = S.current(H.doc()), next = globalThis.WaffleBoardShapeEditing.deleteVertex(cur, hover.ref);
      const problem = boardContourProblem(cur, next, hover.ref?.contour ?? -1);
      if (problem) { H.info(problem + " Nothing changed."); hover = null; clearHandleCursor(); H.redraw(); return; }
      H.edit(() => S.apply(H.doc(), next, "vertices"), undefined, shapeHint(H.doc()));
      H.info("Board vertex removed");
    } catch (err) { H.info(err.message); }
    hover = null; clearHandleCursor(); H.redraw();
  }

  // ---------- room vertex editing (WaffleRooms): the polygon handles on room.points, straight edges only
  const sessionRoom = s => s?.room ? globalThis.WaffleRooms?.list(H.doc()).find(r => r.id === s.room) || null : null;
  function roomPick(s, p) {
    const R = globalThis.WaffleRooms, room = sessionRoom(s), h = room && handleAt(room.points, p);
    if (h) { vdrag = {room: room.id, h, pts: room.points.map(q => q.slice()), origin: snapped(p), alt: false, preview: null, moved: false}; return; }
    const hit = R?.roomAt(H.doc(), p);
    if (!hit) { H.info("Click inside a room to edit its shape. Esc ends."); return; }
    if (hit.locked) { H.info("Room " + hit.name + " is locked."); return; }
    s.room = hit.id; hover = null; H.info("Editing room " + hit.name + ". " + prompt(s)); H.redraw();
  }
  // One undo step: the room's new outline, refused when it crosses itself.
  function roomPoints(id, pts, msg) {
    const R = globalThis.WaffleRooms, d = H.doc(), room = R?.list(d).find(r => r.id === id); if (!room) return;
    if (room.locked) { H.info("Room " + room.name + " is locked."); return; }
    const check = outlineProblem(pts);
    if (check) { H.info(check + " Nothing changed."); H.redraw(); return; }
    try { H.edit(() => { R.setPoints(d, room, pts); }, undefined, roomsHint(d)); H.info(msg + " · room " + room.name); }
    catch (err) { H.info(err.message); }
  }
  function roomDelete(s) {
    const room = sessionRoom(s);
    if (!room || hover?.room !== room.id || hover.type !== "vertex") { H.info("Point at a vertex to delete it."); return; }
    try { roomPoints(room.id, deleteVertex(room.points, hover.index), "Room vertex removed"); }
    catch (err) { H.info(err.message); }
    hover = null; clearHandleCursor(); H.redraw();
  }
  function clearHandleCursor() { H?.clearCursor?.("pcb-draw"); }
  function setHandleCursor(h, e) {
    if (H.panHeld?.() || H.drag?.() || (e && (e.buttons & 6))) return;
    if (h) H.setCursor?.("pcb-draw", h.type === "vertex" ? "move" : h.type === "mid" ? "copy" : "ns-resize", {canvas: H.canvas()});
    else clearHandleCursor();
  }
  function roomHover(p, e) {
    const room = sessionRoom(active()), h = room && handleAt(room.points, p), next = h ? {...h, room: room.id} : null;
    if (next?.type !== hover?.type || next?.index !== hover?.index || next?.room !== hover?.room) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }

  // ---------- pointer
  function worldOf(e) { const c = H.canvas(), b = c.getBoundingClientRect(); return H.view().screenToWorld([e.clientX - b.left, e.clientY - b.top]); }
  const ours = e => H && e.target === H.canvas?.() && isPcb();
  let tap = null, box = null;
  function onPointerDown(e) {
    tap = null;
    if (!ours(e) || e.button !== 0 || H.panHeld?.()) return;
    const touch=e.pointerType==="touch", alt=e.altKey && !touch;
    if (touch && (e.ctrlKey || e.shiftKey)) return;
    const s = active(), p = worldOf(e);
    if (s?.def.kind === "board") {
      const shape = globalThis.WaffleBoardShape.current(H.doc()), h = boardHandleAt(shape, p);
      if (h) vdrag = {board: true, h, shape, origin: snapped(p), alt, preview: null};
      swallow(e); grab(e); return;
    }
    if (s?.def.kind === "room") { roomPick(s, p); swallow(e); grab(e); return; }
    if (s) { if (alt) return; swallow(e); grab(e, false); click(snapped(p), p); return; }
    const add = e.shiftKey || e.ctrlKey || e.metaKey, it = !H.drag?.() && outlineNow(), h = it && !(it.row && add) && handleAt(it.points, p, it.open);
    if (!h) {
      // A line or an outline is taken at once and moves with the pointer. Inside a stiffener or a region the press may
      // also be the start of a selection box, so that one is taken when the pointer goes up in place.
      const o = !alt && plannedAt(p, 6 / H.view().scale()), around = !alt && !o && plannedAround(p), now = plannedList(), on = q => now.some(n => same(n, q));
      if (o && add) { togglePlanned(o); swallow(e); grab(e, false); return; }
      if (o || around && !add && around.kind === "stiffeners" && on(around)) {
        const one = o || around;
        if (!on(one)) pickPlanned([one]);
        const list = plannedList();
        // A straight line moves square to itself, which keeps its ends on the board's edges.
        vdrag = list.length === 1 && one.open && one.points.length === 2 ? {id: one.id, plan: one, h: {type: "edge", index: 0}, pts: one.points, origin: snapped(p), preview: null, moved: false}
          : {group: list, origin: snapped(p), preview: null, moved: false};
        swallow(e); grab(e);
      } else if (around) tap = {o: around, add, at: [e.clientX, e.clientY]};
      return;
    }
    vdrag = {id: it.id, plan: it.row && it, h, pts: it.points.map(q => q.slice()), origin: snapped(p), alt, preview: null, moved: false};
    hover = h.type === "vertex" ? {...h, id: it.id} : hover;
    swallow(e); grab(e);
  }
  function grab(e, capture = true) { if (vdrag) H.addLiveTool?.(live); try { H.canvas().focus(); if (capture && !globalThis.WaffleCanvasInput?.isReplay(e)) H.canvas().setPointerCapture(e.pointerId); } catch {} }
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function onPointerMove(e) {
    if (!H || !isPcb()) return;
    if (e.target !== H.canvas?.() && !vdrag) { if (hover) { hover = null; clearHandleCursor(); H.redraw(); } return; }
    const p = worldOf(e);
    if (vdrag) {
      const q = snapped(p);
      vdrag.moved = vdrag.moved || dist(q, vdrag.origin) > 1e-9;
      try { vdrag.preview = vdrag.board ? boardDrag(vdrag, q) : vdrag.group ? [q[0] - vdrag.origin[0], q[1] - vdrag.origin[1]] : dragPoints(vdrag, q); } catch { /* keep the last valid preview */ }
      H.redraw(); return;
    }
    const s = active();
    if (s) { H.redraw(); return; }
    // Hover feedback over handles of the selected editable item.
    if (H.tool?.() !== "select" || H.drag?.()) { setHandleCursor(null, e); return; }
    const it = outlineNow(), h = it && handleAt(it.points, p, it.open);
    const next = h ? {...h, id: it.id} : null;
    if ((next?.type) !== (hover?.type) || next?.index !== hover?.index) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }
  function boardHover(p, e) {
    const shape = globalThis.WaffleBoardShape?.current(H.doc()); if (!shape) return;
    const h = boardHandleAt(shape, p), next = h ? {...h, board: true} : null;
    if (next?.type !== hover?.type || next?.ref?.index !== hover?.ref?.index || next?.ref?.contour !== hover?.ref?.contour) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }
  // The editor's selection box ended: in Board Planning it takes the bend lines, stiffeners and split lines inside it, or
  // where there are none the board's objects.
  function boxPlanned() {
    if (!box) return;
    const {area: [x0, y0, x1, y1], kept} = box, to = H.view().worldToScreen;
    box = null;
    const list = movable(plannedObjects()).filter(o => o.points.map(to).every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1));
    if (list.length || kept.length) pickPlanned([...kept, ...list.filter(o => !kept.some(p => same(p, o)))]);
  }
  function onPointerUp(e) {
    const press = tap, held = H?.drag?.(), marquee = held?.kind === "box" && held.moved;
    tap = null;
    if (press && !marquee) { if (press.add) togglePlanned(press.o); else pickPlanned([press.o]); return; }
    if (marquee && ours(e) && plannedObjects().length) box = {area: A().bounds([held.origin, worldOf(e)].map(H.view().worldToScreen)), kept: plannedList()};
    if (!vdrag) return;
    const d = vdrag; vdrag = null;
    swallow(e);
    if (!d.moved || !d.preview) { H.redraw(); return; }
    if (d.board) {
      const problem = boardContourProblem(d.shape, d.preview, d.h?.ref?.contour ?? -1);
      if (problem) { H.info(problem + " Nothing changed."); H.redraw(); return; }
      try { const S = globalThis.WaffleBoardShape; H.edit(() => S.apply(H.doc(), d.preview, "vertices"), undefined, shapeHint(H.doc())); H.info("Board shape changed"); }
      catch (err) { H.info(err.message); }
      H.redraw(); return;
    }
    if (d.group) { movePlanned(d.group, d.preview); return; }
    if (d.room) { roomPoints(d.room, d.preview, d.h.type === "vertex" ? "Room vertex moved" : d.h.type === "mid" ? "Room vertex added" : "Room edge moved"); H.redraw(); return; }
    const it = d.plan || H.doc().items.find(i => i.id === d.id); if (!it) return;
    applyPoints(it, d.preview, d.h.type === "vertex" ? "Vertex moved" : d.h.type === "mid" ? (d.alt ? "Edge made an arc" : "Vertex added") : "Edge moved");
  }
  function onContext(e) {
    if (!ours(e)) return;
    // Anything less, the editor's right-click ends as Escape does.
    const s = active(); if (s && closable(s)) { swallow(e); complete(s); }
  }
  function onDblClick(e) {
    if (!ours(e)) return;
    const s = active();
    if (s) {
      // Double-click closes a shape or finishes a line (Chrome reports detail 0 on pointerdown).
      if (closable(s)) { swallow(e); complete(s); }
      return;
    }
    if (H.tool() !== "select") return;
    const at = worldOf(e);
    if (plannedNow() && (plannedAt(at, 6 / H.view().scale()) || plannedAround(at))) { swallow(e); globalThis.WaffleWorkbench.revealPanel("properties"); return; }
    const hit = H.hit?.(H.canvas(), e.clientX, e.clientY)?.item;
    if (hit?.kind !== "polygon" || hit.cutout || !globalThis.WafflePolygonPourUI?.open) return;
    swallow(e);
    H.select([hit.id], hit.id);
    WafflePolygonPourUI.open({...pourBase(), polygon: hit});
  }
  // ---------- rendering (navigation host renderer: world-space overlay + board handles)
  function ink(layer) { return globalThis.WafflePCBAppearance?.color?.(layer) || "#ffd400"; }
  function path(ctx, pts, closed) { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]); if (closed) ctx.closePath(); }
  function screenText(ctx, info, at, text, color = "#ffd400") {
    const [x, y] = info.worldToScreen(at);
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0);
    ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif"; const w = ctx.measureText(text).width + 10;
    ctx.fillStyle = "rgba(20,24,28,.82)"; ctx.fillRect(x + 8, y - 22, w, 18);
    ctx.fillStyle = color; ctx.textBaseline = "middle"; ctx.fillText(text, x + 13, y - 13); ctx.restore();
  }
  function drawHandles(ctx, info, pts, hot, open) {
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.lineWidth = 1;
    // Level of detail: crowded handles are thinned; vertices and midpoints each draw as one path.
    const list = visibleHandles(pts, info.worldToScreen, open), vx = new Path2DLike(), mx = new Path2DLike();
    let hotHandle = null;
    for (const h of list) {
      if (hot && hot.type === h.type && hot.index === h.index) { hotHandle = h; continue; }
      const [x, y] = h.s;
      if (h.type === "vertex") vx.rect(Math.round(x) - 3.5, Math.round(y) - 3.5, 7, 7); else mx.circle(Math.round(x) + .5, Math.round(y) + .5, 3);
    }
    ctx.strokeStyle = "#ffffff";
    mx.draw(ctx, "#3b3b3b"); vx.draw(ctx, "#ffffff");
    if (hotHandle) { const [x, y] = hotHandle.s; ctx.beginPath(); if (hotHandle.type === "vertex") ctx.rect(Math.round(x) - 3.5, Math.round(y) - 3.5, 7, 7); else ctx.arc(Math.round(x) + .5, Math.round(y) + .5, 3, 0, Math.PI * 2); ctx.fillStyle = "#ffd400"; ctx.strokeStyle = "#000"; ctx.fill(); ctx.stroke(); }
    if (hot?.type === "edge") { const n = pts.length, a = info.worldToScreen(pts[hot.index]), b = info.worldToScreen(pts[(hot.index + 1) % n]); ctx.strokeStyle = "#ffd400"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
    ctx.restore();
  }
  // Collects rects and circles and fills/strokes them as one canvas path.
  function Path2DLike() { const ops = []; return {rect: (x, y, w, h) => ops.push([0, x, y, w, h]), circle: (x, y, r) => ops.push([1, x, y, r]),
    draw(ctx, fill) { if (!ops.length) return; ctx.beginPath(); for (const o of ops) { if (o[0]) { ctx.moveTo(o[1] + o[3], o[2]); ctx.arc(o[1], o[2], o[3], 0, Math.PI * 2); } else ctx.rect(o[1], o[2], o[3], o[4]); } ctx.fillStyle = fill; ctx.fill(); ctx.stroke(); }}; }
  function vertexMarks(ctx, info, pts, closing) {
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.globalAlpha = 1; ctx.lineWidth = 1;
    pts.forEach((p, k) => { const [x, y] = info.worldToScreen(p), on = closing && k === 0; ctx.beginPath(); ctx.rect(Math.round(x) - (on ? 5.5 : 3.5), Math.round(y) - (on ? 5.5 : 3.5), on ? 11 : 7, on ? 11 : 7);
      ctx.fillStyle = on ? "#ffd400" : "#ffffff"; ctx.strokeStyle = "#000"; ctx.fill(); ctx.stroke(); });
    ctx.restore();
  }
  function ghostPad(ctx, q, pp, angle) {
    const w = pp.w, h = pp.h; ctx.save(); ctx.translate(q[0], q[1]); ctx.rotate(angle * D2R);
    const holeOnly = pp.holeOnly === true || (pp.drill > 0 && pp.drill >= Math.min(w, h) - 1e-5);
    if (!holeOnly) {
      ctx.beginPath();
      if (pp.shape === "rect") ctx.rect(-w / 2, -h / 2, w, h); else if (pp.shape === "roundrect" && ctx.roundRect) ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) * A().padCornerRatio(pp));
      else if (pp.shape === "octagon") { const t = Math.min(w, h) * .25; path(ctx, [[-w / 2 + t, -h / 2], [w / 2 - t, -h / 2], [w / 2, -h / 2 + t], [w / 2, h / 2 - t], [w / 2 - t, h / 2], [-w / 2 + t, h / 2], [-w / 2, h / 2 - t], [-w / 2, -h / 2 + t]], true); }
      else if (w !== h && ctx.roundRect) ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) / 2); else ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    if (pp.drill > 0) {
      const drill = Math.min(pp.drill, w, h);
      ctx.globalAlpha = 1; ctx.fillStyle = "#1d6d8c";
      if (pp.slotLength > drill) {
        const r = drill / 2, half = (pp.slotLength - drill) / 2;
        ctx.save();
        if (pp.slotAngle) ctx.rotate(pp.slotAngle * D2R);
        ctx.beginPath();
        ctx.arc(-half, 0, r, Math.PI / 2, Math.PI * 1.5);
        ctx.arc(half, 0, r, -Math.PI / 2, Math.PI / 2);
        ctx.closePath();
        ctx.fill();
        if (pp.plated === false) { ctx.strokeStyle = "#9c9c9c"; ctx.lineWidth = Math.max(drill * .08, .04); ctx.stroke(); }
        ctx.restore();
      } else {
        ctx.beginPath(); ctx.arc(0, 0, drill / 2, 0, Math.PI * 2); ctx.fill();
        if (pp.plated === false) { ctx.strokeStyle = "#9c9c9c"; ctx.lineWidth = Math.max(drill * .08, .04); ctx.stroke(); }
      }
    }
    ctx.restore();
  }
  function paint(ctx, info) {
    const s = active(), px = 1 / info.scale;
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    // Measurement result: stays until Escape.
    if (result) {
      ctx.strokeStyle = "#ffd400"; ctx.fillStyle = "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([4 * px, 3 * px]);
      path(ctx, [result.pa, result.pb]); ctx.stroke(); ctx.setLineDash([]);
      for (const p of [result.pa, result.pb]) { ctx.beginPath(); ctx.arc(p[0], p[1], 3 * px, 0, Math.PI * 2); ctx.fill(); }
      screenText(ctx, info, mid(result.pa, result.pb), result.text);
    }
    if (vdrag?.group && vdrag.preview) {
      ctx.strokeStyle = "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]);
      for (const o of movable(vdrag.group)) { path(ctx, o.points.map(p => [p[0] + vdrag.preview[0], p[1] + vdrag.preview[1]]), !o.open); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    const edit = !s && outlineNow();
    if (edit) {
      const pts = vdrag && !vdrag.board && vdrag.preview && vdrag.id === edit.id ? vdrag.preview : edit.points;
      if (pts !== edit.points) { ctx.strokeStyle = !edit.open && selfIntersects(pts) ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, !edit.open); ctx.stroke(); ctx.setLineDash([]); if (!edit.open) { ctx.globalAlpha = .18; ctx.fillStyle = "#ffd400"; ctx.fill(); ctx.globalAlpha = 1; } }
      drawHandles(ctx, info, pts, vdrag ? null : hover?.id === edit.id ? hover : null, edit.open);
    }
    if (s) paintSession(ctx, info, s, px);
    ctx.restore();
  }
  function paintSession(ctx, info, s, px) {
    const k = s.def.kind, q = cursor();
    if (k === "board") {
      if (vdrag?.preview) {
        const S = globalThis.WaffleBoardShape, ci = vdrag.h?.ref?.contour ?? -1;
        const target = ci >= 0 ? vdrag.preview.cutouts?.[ci] : vdrag.preview.contour;
        if (target?.length) {
          const pts = S.flattenContour(target);
          ctx.strokeStyle = boardContourProblem(vdrag.shape, vdrag.preview, ci) ? "#ff3b30" : "#ffd400";
          ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, true); ctx.stroke(); ctx.setLineDash([]);
        }
      }
      if (hover?.board && hover.type === "edge") { const S = globalThis.WaffleBoardShape, sh = S.current(H.doc()), c = hover.ref.contour < 0 ? sh.contour : sh.cutouts[hover.ref.contour], g = c?.[hover.ref.index]; if (g?.kind === "line") { ctx.strokeStyle = "#ffd400"; ctx.lineWidth = 3 * px; path(ctx, [g.a, g.b]); ctx.stroke(); } }
      return;
    }
    if (k === "room") {
      const room = sessionRoom(s); if (!room) return;
      const pts = vdrag?.room === room.id && vdrag.preview ? vdrag.preview : room.points;
      if (pts !== room.points) { ctx.strokeStyle = selfIntersects(pts) ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, true); ctx.stroke(); ctx.setLineDash([]); }
      drawHandles(ctx, info, pts, vdrag ? null : hover?.room === room.id ? hover : null);
      return;
    }
    if (!q) return;
    const group = s.def.group, layer = group === "keepout" ? (prefs.keepout.layer === KEEPOUT ? KEEPOUT : prefs.keepout.layer) : group === "cutout" ? cutoutLayer() : group === "line" ? lineLayer() : group === "dimension" ? prefs.dimension.layer : group === "pad" ? (prefs.pad.drill > 0 ? "Multi" : prefs.pad.layer === "Multi" ? "Top" : prefs.pad.layer) : copperOpts().layer;
    const color = group === "pour" ? ink(activeCopper()) : group === "room" ? "#b07cff" : group === "board-cutout" ? "#ff9f1a" : group === "flex" ? "#f2cc60" : ink(layer);  // rooms.js PALETTE[0]
    ctx.globalAlpha = .7; ctx.strokeStyle = ctx.fillStyle = color;
    const width = group === "keepout" ? prefs.keepout.width : group === "line" ? prefs.line.width : 0;
    ctx.lineWidth = Math.max(width, 1.5 * px);
    if (k === "point") { ghostPad(ctx, q, prefs.pad, s.angle); }
    else if (k === "rect") {
      if (s.pts.length) {
        const r = rectPoints(s.pts[0], q);
        if (group === "board-cutout") {
          const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, sh = S?.current(H.doc());
          const bad = Math.abs(q[0] - s.pts[0][0]) >= EPS && Math.abs(q[1] - s.pts[0][1]) >= EPS && sh && E?.cutoutProblem ? !!E.cutoutProblem(sh, S.fromPolygon(r).contour) : false;
          if (bad) ctx.strokeStyle = ctx.fillStyle = "#ff3b30";
          path(ctx, r, true); ctx.globalAlpha = .18; ctx.fill(); ctx.globalAlpha = .9; ctx.lineWidth = 1.5 * px; ctx.setLineDash([4 * px, 3 * px]); ctx.stroke(); ctx.setLineDash([]);
        } else {
          path(ctx, r, true); ctx.globalAlpha = .45; ctx.fill(); ctx.globalAlpha = .9; ctx.lineWidth = 1.5 * px; ctx.stroke();
        }
        screenText(ctx, info, q, fmt(Math.abs(q[0] - s.pts[0][0])) + " × " + fmt(Math.abs(q[1] - s.pts[0][1])));
      }
    } else if (k === "poly" || k === "line") {
      if (s.pts.length) {
        const pts = [...s.pts, ...legs(s, q)];
        let bad = k === "poly" ? (pts.length >= 4 && selfIntersects(pts)) : (group === "polygon-slice" && !!globalThis.WafflePolygonPour?.polylineSelfIntersects?.(pts));
        if (group === "polygon-slice") {
          const PP = globalThis.WafflePolygonPour, gap = prefs.slice.gap || 0;
          if (!bad && PP?.slicePolygonPoints) {
            const cands = sliceCandidates(s);
            const cacheKey = gap + "|" + pts.map(p => p[0] + "," + p[1]).join(";") + "|" + cands.map(p => p.id).join(",");
            let hitIds = s._sliceHi?.key === cacheKey ? s._sliceHi.ids : null;
            if (!hitIds) {
              hitIds = new Set();
              let lx0 = Infinity, ly0 = Infinity, lx1 = -Infinity, ly1 = -Infinity;
              for (const p of pts) { if (p[0] < lx0) lx0 = p[0]; if (p[0] > lx1) lx1 = p[0]; if (p[1] < ly0) ly0 = p[1]; if (p[1] > ly1) ly1 = p[1]; }
              const pad = gap / 2 + 1e-4;
              lx0 -= pad; ly0 -= pad; lx1 += pad; ly1 += pad;
              for (const poly of cands) {
                const outline = poly.points?.length ? poly.points : poly.outline;
                if (!outline?.length) continue;
                let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
                for (const p of outline) { if (p[0] < ox0) ox0 = p[0]; if (p[0] > ox1) ox1 = p[0]; if (p[1] < oy0) oy0 = p[1]; if (p[1] > oy1) oy1 = p[1]; }
                if (ox1 < lx0 || ox0 > lx1 || oy1 < ly0 || oy0 > ly1) continue;
                if (PP.slicePolygonPoints(outline, pts, gap).length > 0) hitIds.add(poly.id);
              }
              s._sliceHi = {key: cacheKey, ids: hitIds};
            }
            for (const poly of cands) {
              if (!hitIds.has(poly.id)) continue;
              const outline = poly.points?.length ? poly.points : poly.outline;
              if (!outline?.length) continue;
              const hi = poly.locked ? "#ff3b30" : "#ffd400";
              path(ctx, outline, true);
              ctx.globalAlpha = .16; ctx.fillStyle = hi; ctx.fill();
              ctx.globalAlpha = .85; ctx.strokeStyle = hi; ctx.lineWidth = 2 * px; ctx.stroke();
            }
          }
          if (gap > 0) {
            ctx.globalAlpha = .22; ctx.strokeStyle = bad ? "#ff3b30" : "#ffd400"; ctx.lineWidth = gap;
            path(ctx, pts); ctx.stroke();
          }
          ctx.globalAlpha = .95; ctx.strokeStyle = bad ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.75 * px;
          ctx.setLineDash([6 * px, 4 * px]); path(ctx, pts); ctx.stroke(); ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          vertexMarks(ctx, info, s.pts, false);
          screenText(ctx, info, q, fmt(dist(s.pts.at(-1), q)) + (gap > 0 ? " · gap " + fmt(gap) : ""));
        } else {
          if (!bad && group === "board-cutout" && pts.length >= 3) {
            const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, sh = S?.current(H.doc()), cp = cleanPoints(pts);
            if (cp.length >= 3 && sh && E?.cutoutProblem) bad = !!E.cutoutProblem(sh, S.fromPolygon(cp).contour);
          }
          if (bad) ctx.strokeStyle = ctx.fillStyle = "#ff3b30";
          const dashed = group === "cutout" || group === "board-cutout";
          if (k === "poly" && pts.length >= 3) { path(ctx, pts, true); ctx.globalAlpha = dashed ? .16 : .25; ctx.fill(); ctx.globalAlpha = .9; }
          ctx.lineWidth = k === "poly" ? 1.5 * px : Math.max(width, 1.5 * px);
          if (dashed) ctx.setLineDash([4 * px, 3 * px]);
          path(ctx, pts); ctx.stroke();
          if (dashed) ctx.setLineDash([]);
          if (k === "poly" && pts.length >= 3) { ctx.setLineDash([4 * px, 3 * px]); ctx.lineWidth = 1 * px; path(ctx, [q, s.pts[0]]); ctx.stroke(); ctx.setLineDash([]); }
          ctx.globalAlpha = 1;
          if (k === "poly") vertexMarks(ctx, info, s.pts, s.pts.length >= 3 && nearScreen(snapped(H.pointer()), s.pts[0], 7));
          screenText(ctx, info, q, fmt(dist(s.pts.at(-1), q)));
        }
      }
    } else if (k.startsWith("arc")) {
      const spec = arcSpec(s, q);
      if (spec && spec.r > 0) { path(ctx, projectedArc(spec.c, spec.r, spec.start, spec.sweep)); ctx.stroke(); screenText(ctx, info, q, "R " + fmt(spec.r) + " · " + Math.abs(spec.sweep).toFixed(1) + "°"); }
      else if (s.pts.length) { ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]); path(ctx, [s.pts.at(-1), q]); ctx.stroke(); ctx.setLineDash([]); }
    } else if (k === "dim") {
      const it = dimFrom(s, q);
      if (it) { ctx.globalAlpha = .85; drawDimension(ctx, it, {scale: info.scale, ink: ink(it.layer), units: displayUnits()}); }
      else if (s.pts.length) { ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]); path(ctx, [s.pts.at(-1), q]); ctx.stroke(); ctx.setLineDash([]); }
    } else if (k === "measure" && s.first) {
      ctx.globalAlpha = .5; ctx.fillStyle = ctx.strokeStyle = "#ffd400";
      for (const f of itemFeatures(s.first, H.defs(), H.doc())) { ctx.lineWidth = Math.max(2 * (f.r || 0), 2 * px); if (f.filled) { path(ctx, f.pts, true); ctx.fill(); } else if (f.pts.length === 1) { ctx.beginPath(); ctx.arc(f.pts[0][0], f.pts[0][1], Math.max(f.r, 2 * px), 0, Math.PI * 2); ctx.fill(); } else { path(ctx, f.pts); ctx.stroke(); } }
    }
    // Cross-hair at the snapped cursor.
    ctx.globalAlpha = 1; ctx.strokeStyle = "#ffd400"; ctx.lineWidth = px; ctx.beginPath();
    ctx.moveTo(q[0] - 6 * px, q[1]); ctx.lineTo(q[0] + 6 * px, q[1]); ctx.moveTo(q[0], q[1] - 6 * px); ctx.lineTo(q[0], q[1] + 6 * px); ctx.stroke();
  }
  function render(d, info) {
    if (d.kind !== "pcb") return null;
    const RF = globalThis.WaffleRigidFlex, lines = !RF.planning() && RF.outlined(d) && ((ctx, view) => { if (!view.options?.hidden?.has("Flex outlines")) { ctx.save(); ctx.globalAlpha = globalThis.WafflePCBAppearance.opacity.flex; RF.drawOutlines(ctx, d, view.scale, H.defs()); ctx.restore(); } });
    if (!info?.active) return lines ? {overlay: lines} : null;
    const s = active(), out = {};
    if (s?.def.kind === "board") {
      const S = globalThis.WaffleBoardShape, shape = vdrag?.board && vdrag.preview ? vdrag.preview : S?.current(d);
      if (shape) { out.boardHandles = globalThis.WaffleBoardShapeEditing.vertices(shape); if (hover?.board && hover.type !== "edge") out.boardHandleActive = hover; }
    }
    const chosen = s ? [] : plannedList();
    const tools = s || result || vdrag?.group || !s && outlineNow();
    if (tools || lines) out.overlay = lines && tools ? (ctx, view) => { lines(ctx, view); paint(ctx, view); } : lines || paint;
    if (chosen.length) out.planning = {selected: chosen.map(o => o.id)};
    return Object.keys(out).length ? out : null;
  }

  // ---------- properties (Tab mid-placement, and the Properties panel while a tool runs)
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  // The board's net names, offered under a net field as it is typed in. The list is filled when such a field
  // takes the focus, and again only when a name came or went: the names are a tally the change summary keeps
  // from edit to edit (edit-summary.js), so that building a field reads no board.
  let netTally = null;
  const netsOf = (i, d, f, add) => { if (i.net) add(i.net); if (i.pinNets) for (const n of Object.values(i.pinNets)) if (n) add(n); };
  const byName = (a, b) => a.localeCompare(b, "en", {numeric: true});
  function offerNets(dl) {
    const E = globalThis.WaffleEditSummary, d = H.doc();
    if (!E?.tally) { const set = new Set(); for (const i of d.items) netsOf(i, d, null, n => set.add(n)); dl.replaceChildren(...[...set].sort(byName).map(n => new Option(n, n))); return; }
    netTally ||= E.tally({keys: netsOf, outside: () => false});
    const T = netTally.read(d, {project: H.project?.(), defs: H.defs?.()});
    // (The list remembers the tally it was filled from weakly: it outlives the project.)
    if (T.kept && dl._filled?.deref() === T && dl._version === T.version) return;
    dl.replaceChildren(...[...T.counts.keys()].sort(byName).map(n => new Option(n, n)));
    dl._filled = new WeakRef(T); dl._version = T.version;
  }
  // One field row. f: {label, value, set, type:"length"|"number"|"text"|"select"|"check"|"net", values:[[v,label]]}
  // A row is a property row and a unit sits inside its field. A check is a switch in Properties and a checkbox with
  // its label in the value column in the tool's properties dialog (.pcbdraw-fields).
  function field(parent, f) {
    const prop = !parent.matches?.(".pcbdraw-fields"), check = f.type === "check";
    if (f.type === "segmented") {
      const row = el("div", null, "ui-prop-row");
      const group = el("div", null, "ui-segmented");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", f.label);
      let first = null;
      for (const [v, text] of f.values) {
        const b = el("button", text, "ui-segment");
        b.type = "button"; b.value = v; b.setAttribute("aria-pressed", String(v === f.value));
        b.onclick = () => {
          if (v === f.value) return;
          const d = parent.ownerDocument || document;
          const scope = parent.closest?.("#inspector, .pcbdraw-props, dialog") || parent.parentNode || d;
          const wasFocused = d.activeElement === b;
          f.value = v;
          for (const btn of group.children) btn.setAttribute("aria-pressed", String(btn.value === v));
          f.set(v);
          H.redraw();
          if (wasFocused && !b.isConnected) {
            scope.querySelector?.(`[aria-label="${f.label}"] button[value="${v}"]`)?.focus?.({preventScroll: true});
          }
        };
        group.append(b);
        first ??= b;
      }
      const name = WaffleNavCommon.elWithAttributes("span", f.label, null, {title: f.label});
      row.append(name, group);
      parent.append(row);
      return first;
    }
    const l = el("label", null, check ? (prop ? "ui-switch-row" : "ui-checkbox-row") : "ui-prop-row"), U = A().units, u = displayUnits();
    let inp;
    if (f.type === "select") { inp = el("select"); for (const [v, t] of f.values) inp.add(new Option(t, v)); inp.value = f.value ?? ""; }
    else if (check) { inp = el("input"); inp.type = "checkbox"; inp.checked = !!f.value; if (prop) inp.setAttribute("role", "switch"); }
    else {
      inp = el("input"); inp.type = "text"; inp.autocomplete = "off"; inp.spellcheck = false;
      if (f.type === "length") { inp.inputMode = "decimal";inp.dataset.unit=u; inp.value = f.value == null ? "" : String(U.value(f.value, u)); if (f.empty != null) inp.placeholder = String(U.value(f.empty, u)); inp.title = "Value in " + u + ". Suffixes such as mil, mm or in are accepted."; }
      else inp.value = f.value ?? "";
      if (f.type === "number" || f.type === "percent") {inp.inputMode="decimal";inp.dataset.numericUnit=f.type==="percent"?"%":f.unit || "";}
      if (f.type === "net") { const id = "pcbdraw-nets"; let dl = document.getElementById(id); if (!dl) { dl = el("datalist"); dl.id = id; document.body.append(dl); } inp.setAttribute("list", id); inp.onfocus = () => offerNets(dl); }
    }
    const label = f.type === "length" ? f.label + " (" + u + ")" : f.label;
    inp.classList.add(check ? (prop ? "ui-switch" : "ui-checkbox") : "ui-field");
    inp.setAttribute("aria-label", label);
    if(f.numeric)globalThis.WaffleLazy?.numericField?.(inp,{...f.numeric,unit:f.type==="length"?u:f.numeric.unit});
    // The field shows another value: that of the next object a kept Properties form serves (inspectItem).
    inp._put = v => {
      f.value = v;
      if (check) inp.checked = !!v;
      else if (f.type === "length") inp.value = v == null ? "" : String(U.value(v, u));
      else inp.value = v ?? "";
    };
    inp.onchange = () => {
      let v = f.type === "check" ? inp.checked : inp.value;
      if (f.type === "length") { v = f.empty != null && !inp.value.trim() ? 0 : U.parse(inp.value, u); if (!Number.isFinite(v) || v < (f.min ?? 0) || v > (f.max ?? Infinity)) { H.info(v > f.max ? f.label + ": enter at most " + fmt(f.max) + "." : "Enter a length such as 0.25mm or 10mil."); inp.value = f.value == null ? "" : String(U.value(f.value, u)); return; } }
      if (f.type === "number") { v = +inp.value; if (!Number.isFinite(v)) { H.info("Enter a number."); inp.value = f.value ?? ""; return; } }
      if (f.type === "percent") { v = +inp.value; if (!inp.value.trim() || !Number.isFinite(v) || v<0 || v>100) { H.info("Enter a percentage from 0 to 100."); inp.value=f.value; return; } }
      f.value = v; f.set(v); H.redraw();
    };
    // A property row: the caption drops a unit suffix such as "(°)" and the unit shows inside the field.
    const m = / \(([^()]{1,4})\)$/.exec(f.label), unit = f.type === "length" ? u : f.type === "select" ? "" : m?.[1], caption = m ? f.label.slice(0, m.index) : f.label;
    const name = WaffleNavCommon.elWithAttributes("span", prop || !check ? caption : "", null, {title: caption}); // a narrow dock ellipsizes it
    if (check) { const row = el("div", null, "ui-prop-row"); l.append(inp); if (!prop) l.append(el("span", f.label)); row.append(name, l); parent.append(row); return inp; }
    l.append(name, unit ? WaffleNavCommon.measure(inp, unit) : inp);
    parent.append(l);
    return inp;
  }
  const layerChoices = list => list.map(l => [l, layerName(l)]);
  const cornerField=(pad,set)=>({label:"Corner radius (%)",value:r6(A().padCornerRatio(pad)*200),type:"percent",set:v=>set(v/200)});
  const defaultSlotLength = pad => globalThis.WafflePCBAppearance.defaultSlotLength(pad);
  function refreshToolProps() {
    H.inspect?.();
    if (dialog?.open && dialog._refresh) dialog._refresh();
  }
  const substacks = () => globalThis.WaffleStackup.substacks(globalThis.WaffleStackup.get(H.doc(), H.defs()));
  const stiffenerFields = (o, put) => [{label: "Side", value: o.side, set: v => put("side", v), type: "select", values: [["Top", "Top"], ["Bottom", "Bottom"]]},
    {label: "Material", value: o.material, set: v => put("material", v.trim() || o.material), type: "text"},
    {label: "Thickness", value: o.thickness, set: v => put("thickness", v), type: "length", min: .001, max: 10}];
  function plannedFields(o) {
    const r = o.row, put = (key, v) => setPlanned(o, {[key]: v}), name = {label: "Name", value: r.name, set: v => put("name", v.trim() || r.name), type: "text"};
    if (o.kind === "splits") return [];
    if (o.kind === "regions") return [name, {label: "Substack", value: r.stack, set: v => put("stack", v), type: "select", values: substacks().map(s => [s.id, s.name])},
      {label: "Stays flat", value: r.fixed, set: v => put("fixed", v), type: "check"}];
    if (o.kind === "stiffeners") return [name, ...stiffenerFields(r, put)];
    // Without a width of its own the zone is as wide as the bend needs, which the empty field shows.
    const own = globalThis.WaffleStackup.get(H.doc(), H.defs()).bends.find(b => b.id === o.id)?.width;
    return [name, {label: "Angle (°)", value: r.angle, set: v => put("angle", v), type: "number", unit: "deg"},
      {label: "Inside radius", value: r.radius, set: v => put("radius", v), type: "length", min: .001, max: 1000},
      {label: "Zone width", value: own || null, empty: r.width, set: v => put("width", v), type: "length", max: 1000, numeric: {optional: true}},
      {label: "Fold order", value: r.order ?? "", set: v => put("order", v || null), type: "number", numeric: {optional: true}},
      {label: "Dynamic", value: r.dynamic, set: v => put("dynamic", v), type: "check"}];
  }
  function toolFields(s) {
    const g = s.def.group, out = [];
    if (g === "pad") {
      const pp = prefs.pad;
      const applyPadPref = (key, v) => {
        const hadDrill = pp.drill > 0, hadSlot = pp.slotLength > pp.drill, prevDrill = pp.drill, prevLayer = pp.layer;
        const next = A().padDimensions(pp, key, v);
        pp[key] = Object.hasOwn(next, key) ? next[key] : 0;
        pp.drill = next.drill || 0;
        pp.layer = next.layer || "Top";
        pp.slotLength = next.slotLength || 0;
        pp.slotAngle = next.slotAngle || 0;
        if (Object.hasOwn(next, "plated")) pp.plated = next.plated;
        else if (!(pp.drill > 0)) pp.plated = true;
        if (hadDrill !== (pp.drill > 0) || hadSlot !== (pp.slotLength > pp.drill) || prevDrill !== pp.drill || prevLayer !== pp.layer || pp[key] !== v) refreshToolProps();
      };
      out.push({label: "Designator", value: pp.number, set: v => pp.number = v, type: "text"},
        {label: "Shape", value: pp.shape, set: v => { pp.shape = v; refreshToolProps(); }, type: "select", values: SHAPES.map(x => [x, x[0].toUpperCase() + x.slice(1)])},
        {label: "X size", value: pp.w, set: v => applyPadPref("w", v), type: "length", min: .001},
        {label: "Y size", value: pp.h, set: v => applyPadPref("h", v), type: "length", min: .001},
        {label: "Hole (0 = SMD)", value: pp.drill, set: v => applyPadPref("drill", v), type: "length"});
      if (pp.drill > 0) {
        const isSlot = pp.slotLength > pp.drill;
        out.push({label: "Hole shape", value: isSlot ? "slot" : "round", type: "segmented", values: [["round", "Round"], ["slot", "Slot"]],
          set: v => applyPadPref("slotLength", v === "slot" ? defaultSlotLength(pp) : 0)});
        if (isSlot) {
          out.push(
            {label: "Slot length", value: pp.slotLength, type: "length", min: 0, set: v => applyPadPref("slotLength", v)},
            {label: "Slot angle (°)", value: pp.slotAngle || 0, type: "number", unit: "deg", set: v => applyPadPref("slotAngle", v)}
          );
        }
      }
      out.push(
        {label: "Layer", value: pp.layer, set: v => pp.layer = v, type: "select", values: layerChoices(["Multi", ...copperLayers()])},
        ...(pp.drill > 0 ? [{label: "Plated", value: pp.plated, set: v => pp.plated = v, type: "check"}] : []),
        {label: "Net", value: pp.net, set: v => pp.net = v, type: "net"},
        {label: "Rotation (°)", value: s.angle, set: v => { s.angle = mod(v, 360); pp.angle = s.angle; }, type: "number", unit: "deg"});
      if (pp.shape === "roundrect") out.push(cornerField(pp, r => pp.roundrectRadiusRatio = r));
    } else if (g === "copper") {
      const rl = regionLayer();
      out.push({label: "Layer", value: rl, set: v => { prefs.copper.layer = v; H.inspect?.(); }, type: "select", values: layerChoices(allDrawLayers())});
      if (isCopper(rl)) out.push({label: "Net", value: prefs.copper.net, set: v => prefs.copper.net = v, type: "net"});
    } else if (g === "cutout") {
      out.push({label: "Layer", value: cutoutLayer(), set: v => { prefs.cutout.layer = v; H.inspect?.(); }, type: "select",
        values: [...layerChoices(copperLayers()), ["Multi", "All copper layers"]]});
    } else if (g === "polygon-slice") {
      out.push({label: "Gap", value: prefs.slice.gap, set: v => { prefs.slice.gap = v; H.inspect?.(); }, type: "length", min: 0});
    } else if (g === "keepout") {
      out.push({label: "Keep-out layer", value: prefs.keepout.layer, set: v => prefs.keepout.layer = v, type: "select", values: [[KEEPOUT, "All layers (Keep-Out Layer)"], ...layerChoices(copperLayers())]});
      if (s.def.shape === "track" || s.def.shape === "arc") out.push({label: "Width", value: prefs.keepout.width, set: v => prefs.keepout.width = v, type: "length"});
    } else if (g === "line") {
      out.push({label: "Layer", value: lineLayer(), set: v => prefs.line.layer = v, type: "select", values: layerChoices(allDrawLayers())},
        {label: "Width", value: prefs.line.width, set: v => prefs.line.width = v, type: "length", min: 0});
    } else if (g === "dimension") {
      const dp = prefs.dimension;
      out.push({label: "Layer", value: dp.layer, set: v => dp.layer = v, type: "select", values: layerChoices(dimLayers())},
        {label: "Line width", value: dp.width, set: v => dp.width = v, type: "length", min: .001}, {label: "Text height", value: dp.textHeight, set: v => dp.textHeight = v, type: "length", min: .05},
        {label: "Units", value: dp.units, set: v => dp.units = v, type: "select", values: [["auto", "Board units"], ["mm", "mm"], ["mil", "mil"], ["in", "in"]]},
        {label: "Decimals", value: dp.precision ?? "", set: v => dp.precision = v === "" ? null : Math.max(0, Math.min(6, Math.round(+v))), type: "text"},
        {label: "Export to Gerber/DXF (Mechanical 2 and up, overlay)", value: dp.export, set: v => dp.export = v, type: "check"});
    }
    if (s.id === "add-stiffener") {
      out.push(...stiffenerFields(stiffenerOpts(), (key, v) => { prefs.stiffener[key] = v; H.inspect?.(); }));
    }
    if (g === "room") out.push({label: "Bind to", value: roomBindings(s).some(([v]) => v === prefs.room.bind) ? prefs.room.bind : "", set: v => prefs.room.bind = v, type: "select", values: roomBindings(s)});
    if (s.def.kind === "poly" || s.def.kind === "line" && !s.def.ends) out.push({label: "Corner mode", value: prefs.corner, set: v => prefs.corner = v, type: "select", values: CORNERS.map(c => [c, CORNER_NAMES[c]])});
    return out;
  }
  const renderKeepoutRestrictions = (parent, itemsOrRead, onToggle, opts) => WaffleNavCommon.renderKeepoutRestrictions(parent, itemsOrRead, onToggle, opts);
  /** Properties panel while a draw tool runs or a planning object is selected (editor inspect() hook). Returns true when shown. */
  function inspectTool(panel) {
    const hintOf = text => { const hint = el("p", null, "pcbdraw-hint"); hint.append(...WaffleNavCommon.shortcutParts(text)); return hint; };
    const s = active(), list = s ? [] : plannedList(), o = list[0]; if (!s && !o) return false;
    const sec = el("section", null, "inspect-section pcbdraw-tool"); sec.append(el("h3", o ? list.length > 1 ? plannedName(list) : PLANNED[o.kind].title : s.def.title.replace(/^Place /, "")));
    if (o) {
      if (list.length === 1) for (const f of plannedFields(o)) field(sec, f).dataset.planned = f.label;
      const about = list.length > 1 ? "" : o.kind === "splits" ? o.row.name + ". " : o.kind === "regions" && !substacks().some(x => x.flex) ? "To make it flexible, add a flex substack with New flex… in the Layer stack manager, then choose it here. " : "";
      sec.append(hintOf(about + plannedHint(list))); panel.append(sec); return true;
    }
    for (const f of toolFields(s)) field(sec, f);
    if (s.def.group === "keepout") {
      renderKeepoutRestrictions(sec, prefs.keepout.restrictions ?? KEEPOUT_ALL, (key, on) => {
        const bit = keepoutBit(key), cur = prefs.keepout.restrictions ?? KEEPOUT_ALL;
        prefs.keepout.restrictions = on ? (cur | bit) : (cur & ~bit);
        if (dialog?.open && dialog._refresh) dialog._refresh();
        H.redraw();
      }, {doc: sec.ownerDocument});
    }
    if (s.def.group === "pour") {
      const b = el("button", "Pour the board outline…"); b.type = "button";
      globalThis.WaffleUI?.button(b, "secondary");
      b.onclick = () => { const d = H.doc(); if (!d.outline?.length) { H.info("Set the board perimeter first."); return; } globalThis.WafflePolygonPourUI?.open({...pourBase(), doc: d, outline: d.outline.map(p => [...p])}); };
      sec.append(b);
    }
    sec.append(hintOf(prompt(s)));
    panel.append(sec); return true;
  }
  function openProperties() {
    const s = active(); if (!s || typeof document === "undefined") return;
    dialog?.close?.();
    const body = el("div", null, "pcbdraw-fields");
    const fillBody = () => {
      body.replaceChildren();
      const list = toolFields(s); let first = null;
      for (const f of list) { const i = field(body, f); first ??= i; }
      if (s.def.group === "keepout") {
        const res = renderKeepoutRestrictions(body, prefs.keepout.restrictions ?? KEEPOUT_ALL, (key, on) => {
          const bit = keepoutBit(key), cur = prefs.keepout.restrictions ?? KEEPOUT_ALL;
          prefs.keepout.restrictions = on ? (cur | bit) : (cur & ~bit);
          H.inspect?.();
          H.redraw();
        }, {doc: body.ownerDocument});
        first ??= res.inputs.track;
      }
      if (!list.length && s.def.group !== "keepout") body.append(el("p", "This tool has no properties."));
      return first;
    };
    const first = fillBody();
    // Every edit applies as it is made, so the one way out is Resume (and Escape). Enter in a field commits that
    // field and leaves the dialog open, as on main.
    const dlg = dialog = WaffleShell.dialog({title: s.def.title, label: s.def.title + " properties", size: "small", labelWidth: 120, className: "pcbdraw-props",
      body: [body], initialFocus: first, actions: [{label: "Resume", role: "primary dismiss", default: false}],
      onClose: () => { if (dialog === dlg) dialog = null; try { H.canvas().focus(); } catch {} H.redraw(); }});
    dlg._refresh = fillBody;
  }
  /** Extra Properties rows for a selected board object (editor inspect() hook). */
  function inspectItem(sec, item) {
    if (!H || !item || !isPcb()) return;
    const d = H.doc();
    const edit = fn => { try { H.edit(fn, undefined, [item]); } catch (e) { H.info(e.message); } };
    const set = (key, v) => H.setField([item], key, v, {doc: d});
    const add = f => field(sec, f);
    // A form built for one object serves the next of its kind (Properties in editor.js, showForm). Each make-up
    // below says which objects it can take, and shows the next one in the fields it built (rebinds).
    const rebinds = H.ui?.rebinds || (() => {});
    if (item.kind === "pad") {
      // The form serves another pad of the same make-up (Properties in editor.js, showForm): its rows follow
      // whether it is a rounded rectangle, has a hole and the hole is a slot. Each field is given that pad's
      // value (shown), and the numeric entries are stored on it (wired).
      const shown = [], wired = [];
      const designator = add({label: "Designator", value: item.number || "", set: v => set("number", v), type: "text"});
      const shape = add({label: "Shape", value: item.shape || "round", set: v => set("shape", v), type: "select", values: SHAPES.map(x => [x, x])});
      shown.push(() => { designator._put(item.number || ""); shape._put(item.shape || "round"); });
      const rounded = item.shape === "roundrect";
      if (rounded) { const corner = add(cornerField(item,r=>set("roundrectRadiusRatio",r))); shown.push(() => corner._put(cornerField(item).value)); }
      const docId=H.doc().id;
      const address=key=>({scope:"item",documentId:docId,itemId:item.id,path:[key]});
      const numeric=(input,spec)=>{wired.push(()=>globalThis.WaffleLazy?.numericField?.(input,spec()));};
      const applyDim=(key,v)=>{
        const hadDrill=item.drill>0, hadSlot=item.slotLength>item.drill;
        set(key,v);
        if(hadDrill!==(item.drill>0) || hadSlot!==(item.slotLength>item.drill)) H.inspect?.();
      };
      for(const [key,label] of /** @type {const} */ ([["w","X size"],["h","Y size"],["drill","Hole"]])) {
        const spec=A().padNumericSpec(key);
        const size=add({label,value:item[key] ?? 0,type:"length",min:spec.min,
          numeric:{...spec,target:address(key),locals:()=>globalThis.WaffleNumericFields.geometryLocals(item,docId)},
          set:v=>applyDim(key,v)});
        numeric(size,()=>({...spec,target:address(key),locals:()=>globalThis.WaffleNumericFields.geometryLocals(item,docId),unit:displayUnits()}));
        shown.push(()=>size._put(item[key] ?? 0));
      }
      const drilled = item.drill > 0, isSlot = drilled && item.slotLength > item.drill;
      if (drilled) {
        add({label: "Hole shape", value: isSlot ? "slot" : "round", type: "segmented", values: [["round", "Round"], ["slot", "Slot"]],
          set: v => applyDim("slotLength", v === "slot" ? defaultSlotLength(item) : 0)});
        if (isSlot) {
          const slSpec = A().padNumericSpec("slotLength"), saSpec = A().padNumericSpec("slotAngle");
          const length = add({label: "Slot length", value: item.slotLength, type: "length", min: slSpec.min,
            numeric: {...slSpec, target: address("slotLength"), locals: () => globalThis.WaffleNumericFields.geometryLocals(item, docId)},
            set: v => applyDim("slotLength", v)});
          const angle = add({label: "Slot angle (°)", value: item.slotAngle || 0, type: "number", unit: "deg",
            numeric: {...saSpec, target: address("slotAngle")},
            set: v => applyDim("slotAngle", v)});
          numeric(length, () => ({...slSpec, target: address("slotLength"), locals: () => globalThis.WaffleNumericFields.geometryLocals(item, docId), unit: displayUnits()}));
          numeric(angle, () => ({...saSpec, target: address("slotAngle")}));
          shown.push(() => { length._put(item.slotLength); angle._put(item.slotAngle || 0); });
        }
      }
      const layer = add({label: "Layer", value: item.layer || "Multi", set: v => set("layer", v), type: "select", values: layerChoices(["Multi", ...copperLayers()])});
      const turn = add({label: "Rotation (°)", value: item.angle || 0, set: v => set("angle", v), type: "number",unit:"deg",
        numeric:{...A().padNumericSpec("angle"),target:address("angle")}});
      numeric(turn, () => ({...A().padNumericSpec("angle"), target: address("angle")}));
      shown.push(() => { layer._put(item.layer || "Multi"); turn._put(item.angle || 0); });
      rebinds({free: "*", can: next => next.kind === "pad" && (next.shape === "roundrect") === rounded && (next.drill > 0) === drilled && (drilled && next.slotLength > next.drill) === isSlot,
        to(next) { item = next; for (const show of shown) show(); for (const wire of wired) wire(); }});
      return;
    }
    if (item.kind === "polygon") {
      if (item.cutout) {
        const layers = copperLayers(), known = l => !l || l === "Multi" || layers.includes(l);
        const name = add({label: "Name", value: item.name || "", set: v => set("name", v), type: "text"});
        const opts = [...layerChoices(layers), ["Multi", "All copper layers"]];
        if (item.layer && item.layer !== "Multi" && !layers.includes(item.layer)) opts.unshift([item.layer, layerName(item.layer)]);
        const layer = add({label: "Layer", value: item.layer || "Top", type: "select", values: opts, set: v => {
          if (v === item.layer) return;
          const PP = globalThis.WafflePolygonPour;
          try {
            let poured = [];
            const hint = pouring(d);
            H.edit(() => {
              const before = PP?.apply ? affectedPours(d, item, H.defs(), {project: H.project()}) : [];
              item.layer = v;
              const after = PP?.apply ? affectedPours(d, item, H.defs(), {project: H.project()}) : [];
              const ids = poured = [...new Set([...before, ...after])];
              if (ids.length) {
                try { PP.apply(d, H.defs(), {project: H.project(), only: ids, reuse: false}); } catch (e) { H.info("Repour failed: " + e.message); }
              }
            }, undefined, () => hint([item], poured));
          } catch (e) { H.info(e.message); }
        }});
        sec.append(el("p", "Drag vertex handles to reshape, midpoints to add a vertex, edges to move them.", "pcbdraw-hint"));
        // Another cutout on a layer the choice offers: its name and its layer are shown.
        if (known(item.layer)) rebinds({free: "*", can: next => !!next.cutout && known(next.layer), to(next) { item = next; name._put(next.name || ""); layer._put(next.layer || "Top"); }});
        return;
      }
      const layer = add({label: "Layer", value: item.layer || "Top", set: v => set("layer", v), type: "select", values: layerChoices([...new Set([...copperLayers(), item.layer || "Top"])])});
      const net = add({label: "Net", value: item.net || "", set: v => set("net", v), type: "net"});
      sec.append(el("p", "Drag vertex handles to reshape, midpoints to add a vertex, edges to move them. Double-click for pour properties.", "pcbdraw-hint"));
      rebinds({free: "*", can: next => !next.cutout && [item, next].every(p => copperLayers().includes(p.layer || "Top")), to(next) { item = next; layer._put(next.layer || "Top"); net._put(next.net || ""); }});
      return;
    }
    // Display the former editor's fitted properties for legacy paths. Only an
    // explicit change to an arc property replaces their stored chords with a curve.
    const arcOf = i => i.arc === true ? nativeArc(arcFit(i.points)) : A().pathArc(i);
    let arc = arcOf(item), curve = null;
    if (arc) {
      const regen = changes => edit(() => {
        const current = A().pathArc(item) || arc;
        item.arc = {...current, ...changes(current)};
        item.points = A().arcProjection(item.arc, 5);
      });
      curve = [add({label:"Center X", value:arc.c[0], set:v=>regen(g=>({c:[v,g.c[1]]})), type:"length"}),
        add({label:"Center Y", value:arc.c[1], set:v=>regen(g=>({c:[g.c[0],v]})), type:"length"}),
        add({label:"Radius", value:arc.r, set:v=>regen(()=>({r:v})), type:"length", min:.001}),
        add({label:"Start angle (°)", value:mod(arc.start,360), set:v=>regen(()=>({start:v})), type:"number",unit:"deg"}),
        add({label:"End angle (°)", value:mod(arc.end,360), set:v=>regen(()=>({end:v})), type:"number",unit:"deg"}),
        add({label:"Direction", value:arc.ccw?"ccw":"cw", set:v=>regen(()=>({ccw:v==="ccw"})), type:"select", values:[["ccw","Counter-clockwise"],["cw","Clockwise"]]})];
    }
    // The curve of the next object, in the fields of this one's.
    const curved = next => { arc = arcOf(next); if (curve) [arc.c[0], arc.c[1], arc.r, mod(arc.start, 360), mod(arc.end, 360), arc.ccw ? "ccw" : "cw"].forEach((v, k) => curve[k]._put(v)); };
    if (isKeepout(item)) {
      const layerOf = i => isCopper(i.layer) ? i.layer : KEEPOUT, filled = !!item.fill, shaped = editable(item);
      const layer = add({label: "Keep-out layer", value: layerOf(item), set: v => set("layer", v), type: "select", values: [[KEEPOUT, "All layers"], ...layerChoices(copperLayers())]});
      const width = filled ? null : add({label: "Width", value: item.width || 0, set: v => set("width", v), type: "length"});
      const own = [item], blocks = renderKeepoutRestrictions(sec, own, (key, on) => edit(() => toggleKeepoutBit([item], key, on)), {doc: sec.ownerDocument});
      if (shaped) sec.append(el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint"));
      // Another keep-out graphic of the same make-up (a stroke or a fill, a curve or none, reshaped by handles
      // or not): its layer, its width and what it keeps out are shown.
      if (item.kind === "graphic") rebinds({free: "*", can: next => isKeepout(next) && !!next.fill === filled && editable(next) === shaped && !!arcOf(next) === !!arc,
        to(next) {
          item = own[0] = next; curved(next);
          layer._put(layerOf(next)); width?._put(next.width || 0);
          for (const key in blocks.inputs) { blocks.inputs[key].checked = A().keepoutBlocks(next, /** @type {keyof WaffleModelAPI["keepoutBits"]} */ (key)); blocks.inputs[key].indeterminate = false; }
        }});
      return;
    }
    // Nothing here is this object's. The form then serves another object that brings nothing here either.
    if (item.kind !== "graphic" && !arc) rebinds({free: "*", can: next => !arcOf(next) && !isKeepout(next), to() {}});
    // A curved track: the next one's curve is shown in the fields of this one's.
    else if (item.kind !== "graphic") rebinds({free: "*", can: next => !!arcOf(next) && !isKeepout(next), to(next) { item = next; curved(next); }});
    if (item.kind !== "graphic") return;
    if (item.dimension) {
      const dim = item.dimension, g = dimensionGeometry(item, {units: displayUnits()});
      WaffleNavCommon.appendPropertyRow(sec, "Dimension", dim.type[0].toUpperCase() + dim.type.slice(1)); WaffleNavCommon.appendPropertyRow(sec, "Value", g.label);
      add({label: "Layer", value: item.layer, set: v => set("layer", v), type: "select", values: layerChoices(dimLayers(item.layer))});
      add({label: "Text height", value: dim.textHeight || 1, set: v => edit(() => dim.textHeight = v), type: "length", min: .05});
      add({label: "Line width", value: item.width || .1, set: v => set("width", v), type: "length", min: .001});
      if (dim.type === "linear" || dim.type === "aligned") add({label: "Offset", value: dim.offset || 0, set: v => edit(() => { dim.offset = v; }), type: "length", min: -1e6});
      if (dim.type === "angular") add({label: "Arc radius", value: dim.radius || 1, set: v => edit(() => { dim.radius = v; }), type: "length", min: .01});
      add({label: "Units", value: dim.units || "auto", set: v => edit(() => dim.units = v), type: "select", values: [["auto", "Board units"], ["mm", "mm"], ["mil", "mil"], ["in", "in"]]});
      add({label: "Export to Gerber/DXF", value: dim.export !== false, set: v => edit(() => dim.export = !!v), type: "check"});
      if (/^Mechanical( 1)?$/.test(item.layer)) WaffleNavCommon.appendPropertyRow(sec, "Note", "Mechanical 1 holds the board profile in Gerber; use Mechanical 2 or later to plot this dimension.");
      if (dim.refs || dim.circle) WaffleNavCommon.appendPropertyRow(sec, "Associative", "follows its objects");
      return;
    }
    // A drawn graphic: its layer, its net on copper, its width when it is a stroke, and the hint when handles
    // reshape it. The layers on offer begin with the graphic's own; the rest keep their order.
    const offered = () => allDrawLayers().filter(l => l !== KEEPOUT);
    const layer = add({label: "Layer", value: item.layer, set: v => set("layer", v), type: "select", values: layerChoices([...new Set([item.layer, ...offered()])])});
    const netRow = () => add({label: "Net", value: item.net || "", set: v => set("net", v), type: "net"});
    const widthRow = () => add({label: "Width", value: item.width || 0, set: v => set("width", v), type: "length"});
    let net = isCopper(item.layer) ? netRow() : null, width = item.fill ? null : widthRow();
    let hint = editable(item) ? sec.appendChild(el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint")) : null;
    // Another drawn graphic: the fields that stand are given its values, a row it has and this one lacked is
    // made in its place, and a row it lacks is taken out. A dimension, a keep-out and a curve have forms of their own.
    const rowOf = input => input.closest(".ui-prop-row"), make = (build, after) => { const input = build(); after.after(rowOf(input)); return input; };
    rebinds({free: "*", can: next => !next.dimension && !isKeepout(next) && !!arcOf(next) === !!arc,
      to(next) {
        const was = item.layer;
        item = next; curved(next);
        if (next.layer !== was) {
          // The layer shown first goes back to its place among the others, and the graphic's own comes first.
          const order = offered(), first = layer.options[0], at = order.indexOf(first.value), find = v => [...layer.options].find(o => o.value === v);
          if (at < 0) first.remove(); else layer.insertBefore(first, at + 1 < order.length ? find(order[at + 1]) : null);
          layer.prepend(find(next.layer) || new Option(layerName(next.layer), next.layer));
        }
        layer._put(next.layer);
        const row = rowOf(layer);
        if (isCopper(next.layer)) { if (net) net._put(next.net || ""); else net = make(netRow, row); } else if (net) { rowOf(net).remove(); net = null; }
        if (!next.fill) { if (width) width._put(next.width || 0); else width = make(widthRow, net ? rowOf(net) : row); } else if (width) { rowOf(width).remove(); width = null; }
        if (editable(next)) { if (!hint) (width ? rowOf(width) : net ? rowOf(net) : row).after(hint = el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint")); } else if (hint) { hint.remove(); hint = null; }
      }});
  }

  // ---------- actions
  // Edit Room Vertices: the selected objects' room (WaffleRooms.roomFor), else the room clicked through the
  // editor's pickPoint (cancelled by Esc, a tool change or another command).
  async function editRoom() {
    const R = globalThis.WaffleRooms, d = H.doc();
    if (!R) { H.info("Rooms are unavailable in this build."); return; }
    if (!R.list(d).length) { H.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room."); return; }
    let room = R.roomFor(d, {selection: H.selection?.() || []});
    if (!room) {
      const held = WaffleProjectSession.capture(H, {document: true});
      const p = await H.pickPoint("Edit room vertices: click inside a room. Escape cancels.");
      if (!p || !held()) return;
      room = R.roomFor(d, {point: H.pointer?.() || p});
      if (!room) { H.info("No room there."); return; }
    }
    if (room.locked) { H.info("Room " + room.name + " is locked."); return; }
    start("room-edit-vertices", {room: room.id});
    if (session) H.info("Editing room " + room.name + ". " + prompt(session));
  }
  function combineAction(primaryId) {
    const PP = globalThis.WafflePolygonPour, d = H.doc();
    if (!PP?.combinePolygons) { notifyPoly("Polygon pours are unavailable in this build."); return; }
    const sel = H.selection?.() || [], byId = new Map(d.items.map(i => [i.id, i]));
    const pours = sel.map(id => byId.get(id)).filter(i => i?.kind === "polygon" && !i.cutout);
    if (pours.length < 2) { notifyPoly("Select at least two polygon pours on the same layer and net to combine."); return; }
    if (!guardLockedIds(pours.map(p => p.id))) return;
    const ids = pours.map(p => p.id);
    const opts = {primaryId: primaryId && ids.includes(primaryId) ? primaryId : ids[0], project: H.project()};
    const check = PP.combinePolygons(d, H.defs(), ids, {...opts, dryRun: true});
    if (!check.ok) { notifyPoly(check.message, "warning"); return; }
    let res = null;
    const hint = pouring(d);
    try {
      if (H.edit(() => { res = PP.combinePolygons(d, H.defs(), ids, opts); }, undefined, () => hint(ids, res?.created, res?.cutouts, res?.repoured)) === false) return;
    } catch (err) {
      notifyPoly(err.message, "danger");
      return;
    }
    if (!res?.ok) { notifyPoly(res?.message || "Could not combine polygons.", "warning"); return; }
    if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
    notifyPoly(res.message, "success");
    H.redraw();
  }
  function pickCutterAt(doc, target, point) {
    const hit = H.hitAt?.(point);
    if (hit?.kind === "polygon" && !hit.cutout && hit.id !== target.id && hit.layer === target.layer) return hit;
    const PP = globalThis.WafflePolygonPour;
    const polyPts = i => i.points?.length ? i.points : i.outline;
    const inside = (pt, ring) => Array.isArray(ring) && ring.length >= 3 && (PP?.pointInPoly?.(pt[0], pt[1], ring) ?? -1) >= 0;
    const sameLayer = doc.items
      .filter(i => i.kind === "polygon" && !i.cutout && i.id !== target.id && i.layer === target.layer && inside(point, polyPts(i)))
      .sort((a, b) => Math.abs(area(polyPts(a))) - Math.abs(area(polyPts(b))));
    if (sameLayer.length) return sameLayer[0];
    const otherLayer = doc.items.find(i => i.kind === "polygon" && !i.cutout && i.id !== target.id && inside(point, polyPts(i)));
    if (otherLayer) return {wrongLayer: otherLayer.layer};
    return null;
  }
  async function subtractAction(contextTargetId) {
    const PP = globalThis.WafflePolygonPour, d = H.doc();
    if (!PP?.subtractPolygons) { notifyPoly("Polygon pours are unavailable in this build."); return; }
    const sel = H.selection?.() || [], byId = new Map(d.items.map(i => [i.id, i]));
    const pours = sel.map(id => byId.get(id)).filter(i => i?.kind === "polygon" && !i.cutout);
    if (!pours.length && contextTargetId) {
      const ctxPour = byId.get(contextTargetId);
      if (ctxPour?.kind === "polygon" && !ctxPour.cutout) pours.push(ctxPour);
    }
    if (!pours.length) { notifyPoly("Select a target polygon pour first."); return; }
    let targetId = null, cutterIds = [];
    if (pours.length === 1) {
      targetId = pours[0].id;
      if (!guardLockedIds([targetId])) return;
      const held = WaffleProjectSession.capture(H, {document: true});
      const p = await H.pickPoint("Subtract Polygons: click the cutter polygon pour on " + layerName(pours[0].layer) + ". Escape cancels.");
      if (!p || !held()) return;
      const picked = pickCutterAt(d, pours[0], H.pointer?.() || p) || pickCutterAt(d, pours[0], p);
      if (!picked) { notifyPoly("No other polygon pour at that point."); return; }
      if (picked.wrongLayer) { notifyPoly("Polygons to subtract must be on the same copper layer.", "warning"); return; }
      cutterIds = [picked.id];
    } else {
      const ids = pours.map(p => p.id);
      targetId = contextTargetId && ids.includes(contextTargetId) ? contextTargetId : ids[0];
      if (!guardLockedIds([targetId])) return;
      cutterIds = ids.filter(id => id !== targetId);
    }
    const opts = {project: H.project()};
    const check = PP.subtractPolygons(d, H.defs(), targetId, cutterIds, {...opts, dryRun: true});
    if (!check.ok) {
      if (check.reason === "locked" && check.lockedIds?.length) guardLockedIds(check.lockedIds);
      else notifyPoly(check.message, "warning");
      return;
    }
    let res = null;
    const hint = pouring(d);
    try {
      if (H.edit(() => { res = PP.subtractPolygons(d, H.defs(), targetId, cutterIds, opts); }, undefined, () => hint([targetId], res?.created, res?.cutouts, res?.repoured)) === false) return;
    } catch (err) {
      notifyPoly(err.message, "danger");
      return;
    }
    if (!res?.ok) { notifyPoly(res?.message || "Could not subtract polygons.", "warning"); return; }
    if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
    notifyPoly(res.message, "success");
    H.redraw();
  }
  function run(a) {
    const ctxTarget = pendingContextTarget;
    pendingContextTarget = null;
    if (a === "room-edit-vertices") { editRoom(); return; }
    if (a === "polygon-pour") { start("pcb-polygon"); return; }
    if (a === "polygon-combine") { combineAction(ctxTarget); return; }
    if (a === "polygon-subtract") { subtractAction(ctxTarget); return; }
    if (a === "polygon-slice") {
      const extra = {};
      if (ctxTarget) {
        const d = H.doc(), sel = H.selection?.() || [];
        const hasSelectedPour = sel.some(id => { const it = d.items.find(i => i.id === id); return it?.kind === "polygon" && !it.cutout; });
        if (!hasSelectedPour && d.items.some(i => i.id === ctxTarget && i.kind === "polygon" && !i.cutout)) extra.sliceIds = [ctxTarget];
      }
      start("polygon-slice", extra);
      return;
    }
    if (a === "measure-selected") {
      const m = measureSelected(H.doc(), H.selection());
      const text = "Total length " + fmt(m.length) + " (" + fmt(m.length, "other") + ")";
      result = {pa: [m.box[0], m.box[1]], pb: [m.box[0], m.box[1]], text};
      H.info(m.count + " track" + (m.count === 1 ? "" : "s") + (m.nets.length ? " on " + m.nets.join(", ") : "") + " · " + text + ". Esc clears.");
      H.redraw(); return;
    }
    start(a);
  }
  let installed = false;
  function install(host) {
    H = host;
    for (const a of ACTIONS) host.registerAction(a, () => run(a));
    if (installed) return api;
    installed = true;
    host.addRenderer(render);
    host.addLiveTool?.(live);
    host.on("move-end", boxPlanned);
    host.on("selection", () => { planned = []; hover = null; clearHandleCursor(); });
    host.on("layer", () => { prefs.line.layer = null; prefs.copper.layer = null; prefs.cutout.layer = null; });
    const resetDraw = () => { session = null; planned = []; tap = box = null; vdrag = null; result = null; hover = null; clearHandleCursor(); };
    host.on("document", resetDraw);
    if (host.onProjectScope) host.onProjectScope(scope => scope.add(resetDraw));
    else host.on("replace", resetDraw);
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("pointermove", e => { onPointerMove(e); const k = !vdrag && !H.drag?.() && e.target === H.canvas?.() && active()?.def.kind; if (k === "board") boardHover(worldOf(e), e); else if (k === "room") roomHover(worldOf(e), e); }, true);
      window.addEventListener("pointerup", onPointerUp, true);
      const cancelDraw = e => {
        if (vdrag && e.target === H.canvas?.()) { vdrag = null; hover = null; clearHandleCursor(); H.redraw(); }
        else if (e.type === "pointercancel" && e.target === H.canvas?.()) clearHandleCursor();
      };
      window.addEventListener("pointercancel", cancelDraw, true);
      window.addEventListener("lostpointercapture", cancelDraw, true);
      window.addEventListener("contextmenu", onContext, true);
      window.addEventListener("dblclick", onDblClick, true);
      // A shown measurement goes with Escape, whatever else the editor ends with it.
      window.addEventListener("keydown", e => { if (e.key === "Escape" && result && (e.target === H.canvas?.() || e.target === document.body)) { result = null; H.redraw(); } }, true);
    }
    return api;
  }

  const api = {
    TOOLS, ACTIONS, prefs, renderKeepoutRestrictions,
    install, drawPour, setContextTarget(id) { pendingContextTarget = id || null; }, startAt(id, point, net) {
      if (!TOOLS[id] || !isPcb()) return;
      run(id);
      if (active()?.id !== id) return;
      const at = snapped(point);
      click(at);
      if (net && session) session.net = net;
      H.redraw();
    }, inspectTool, inspectItem, inputAt, openProperties, touchGrips, get session() { return active(); }, get inspected() { return active() || plannedList()[0]; }, get result() { return result; }
  };
  globalThis.WaffleNavCommon?.ready?.(install);
  return api;
})();
