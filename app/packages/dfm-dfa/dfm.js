"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");

if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleMaskOpenings && typeof require === "function") require("../../kernel/geometry/mask-openings.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
// DFM Check (Tools › DFM check, and the DFM gate of File › Release…), driven by a fab preset's limits
// (fab-presets.js). Results go to the Messages panel with zoom-to and a suggested fix. The check in the editor: dfm-live.js.
//
//   WaffleDFM.run(doc, defs, limits, {project, checks}) -> {issues, counts, byCheck, ms, notes}
//   WaffleDFM.steps(doc, defs, limits, {project, checks, inputs, tell})   the same as an iterator, to be paused or left where
//       it yields. The editor's check runs so in the board's design rule worker (drc-worker.js)
//   WaffleDFM.inputs(project, doc, options)  what it reads of the project's other documents and output job sets, as plain
//       data: given where those are not at hand
//   WaffleDFM.messages(result, doc, unit)    Messages panel rows
//   WaffleDFM.limitsFor(project, doc, set)   the limits a board is checked against; .instead says why, when they are not its own
//   WaffleDFM.releaseGate(project, set, check)   a pre-flight check row, or null when no preset, profile or vendor applies
//   WaffleDFM.CHECKS                         [{id, title, fix}]
//
// Issues measured against one limit also carry {actual, required, unit?} (the unified checks compare them
// with the DRC rule of the same question and report the stricter one; docs/design/unified-rules-and-checks.md §0.2).
//
// Speed: one pass builds features (copper, holes, mask openings, silk, text) into a uniform-grid
// spatial index; pair checks only visit neighbours within the largest limit.
//
// Geometry is the board's own: tracks are capsules, pads and vias convex cores grown by a radius
// (as rules.js), text the stroke-text box (pcb-text.js), pours the stored poured regions.
globalThis.WaffleDFM = (() => {
  const EPS = 1e-6, DEG = 180 / Math.PI;
  const CHECKS = Object.freeze([
    {id: "acid", title: "Acid trap", fix: "Open the corner to 90° or more: route with 45° corners, or add a teardrop or fillet where the tracks meet."},
    {id: "sliver", title: "Copper sliver", fix: "Widen the copper or remove it: raise the pour's minimum width or remove necks, and repour."},
    {id: "maskSliver", title: "Solder mask sliver", fix: "Move the opening away from the board edge, or open the mask to the edge."},
    {id: "maskWeb", title: "Solder mask web", fix: "Shrink the mask expansion of these pads, or accept a ganged opening (the fab removes webs below its minimum)."},
    {id: "maskTrace", title: "Trace near mask opening", fix: "Move the track away from the opening, or reduce the pad's mask expansion."},
    {id: "ring", title: "Annular ring", fix: "Enlarge the pad or via land, or use a smaller drill."},
    {id: "silkPad", title: "Silkscreen over exposed copper", fix: "Move the silkscreen away from the pad: the fab clips silkscreen to the mask opening."},
    {id: "drillCopper", title: "Drill to copper", fix: "Move the copper away from the hole, or move the hole."},
    {id: "drillEdge", title: "Drill to board edge", fix: "Move the hole further from the board edge."},
    {id: "holeToHole", title: "Pad hole to hole", fix: "Move the component holes apart."},
    {id: "minHole", title: "Hole size", fix: "Use a drill inside the fab's range (plated and non-plated holes have different minimums)."},
    {id: "slot", title: "Unplated slot", fix: "Widen the cutout or slot to the fab's minimum routed slot width."},
    {id: "thermal", title: "Starved thermal", fix: "Clear the area around the relief, or use more spokes or a direct connection, then repour."},
    {id: "panel", title: "Copper near panel separation", fix: "Keep copper away from V-score lines and mouse-bite tabs, or change the panel separation."},
    {id: "text", title: "Small silkscreen", fix: "Use the fab's minimum text height and stroke width."}
  ]);
  const TITLE = Object.fromEntries(CHECKS.map(c => [c.id, c.title])), FIX = Object.fromEntries(CHECKS.map(c => [c.id, c.fix]));
  const A = () => globalThis.Waffle;
  const M = globalThis.WaffleMaskOpenings, PCB = globalThis.WafflePCBAppearance;
  const MASK_CHECKS = ["maskWeb", "maskSliver", "maskTrace", "silkPad"];
  const r4 = v => Math.round(v * 1e4) / 1e4;

  // ---------------------------------------------------------------- geometry
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const {orient:cross,inRing:inPolygon,segmentDistance:segSeg,projectPointOnSegment:nearest}=globalThis.WaffleGeometry;
  function inConvex(p, poly) {
    if (poly.length < 3) return false;
    let pos = false, neg = false;
    for (let i = 0; i < poly.length; i++) { const c = cross(poly[i], poly[(i + 1) % poly.length], p); if (c > EPS) pos = true; if (c < -EPS) neg = true; if (pos && neg) return false; }
    return true;
  }
  const edgesOf = core => core.length === 1 ? [[core[0], core[0]]] : core.length === 2 ? [[core[0], core[1]]] : core.map((p, i) => [p, core[(i + 1) % core.length]]);
  // A feature: convex core (point, segment or polygon) grown by r.
  function feat(base, core, r) {
    const [x0,y0,x1,y1] = A().bounds(core)||[Infinity,Infinity,-Infinity,-Infinity];
    const edges = edgesOf(core);
    if (base.holes) for (const hole of base.holes) for (const edge of edgesOf(hole)) edges.push(edge);
    return {...base, core, r, edges, box: [x0 - r, y0 - r, x1 + r, y1 + r]};
  }
  // Edge-to-edge gap (0 when they touch or overlap).
  function gap(a, b) {
    const contains = (f, p) => f.core.length > 2 && (f.nonConvex ? inPolygon(p, f.core) : inConvex(p, f.core)) &&
      !f.holes?.some(hole => inPolygon(p, hole));
    if (contains(a, b.core[0]) || contains(b, a.core[0])) return 0;
    let d = Infinity;
    for (const [p, q] of a.edges) for (const [r, s] of b.edges) { d = Math.min(d, segSeg(p, q, r, s)); if (d <= a.r + b.r) return 0; }
    return Math.max(0, d - a.r - b.r);
  }
  // Build a multi-level spatial index only when a pair check requests its first neighbourhood. The checks report the first
  // neighbour that is too close, and a waiver is saved under its id: so the order is part of the result. Neighbours come
  // by the first cell they share with the query, row by row, then in document order; those over 4096 cells come first.
  function grid(features, cell) {
    let index = null;
    const at = v => Math.floor(v / cell);
    return {
      near(box, reach) {
        if (!box || !Number.isFinite(reach) || !box.every(Number.isFinite)) return [];
        if (!index) index = WaffleSpatial.create(features, f => f.box, cell);
        const found = index.query([box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach]);
        if (found.length < 2) return found;
        const qx = at(box[0] - reach), qy = at(box[1] - reach);
        return found.map(f => {
          const x = at(f.box[0]), y = at(f.box[1]), big = (at(f.box[2]) - x + 1) * (at(f.box[3]) - y + 1) > 4096;
          return {f, big, x: big ? 0 : Math.max(x, qx), y: big ? 0 : Math.max(y, qy)};
        }).sort((a, b) => b.big - a.big || a.y - b.y || a.x - b.x).map(n => n.f);
      }
    };
  }
  const boxGap = (a, b) => Math.max(a[0] - b[2], b[0] - a[2], a[1] - b[3], b[1] - a[3], 0);

  // ---------------------------------------------------------------- layers
  const copperIndex = layer => {
    const i = WaffleLayers.index(layer);
    return i < 0 ? null : i;
  };
  const overlap = (a, b) => a[0] <= b[1] && b[0] <= a[1];
  const SILK = {Silk: "top", "Bottom silk": "bottom"};

  // ---------------------------------------------------------------- features of one object
  // {copper:[], holes:[], openings:[], silk:[], text:[], tracks:[]} for one board item.
  function itemFeatures(item, def, doc, copper) {
    const out = {copper: [], holes: [], openings: [], silk: [], text: [], tracks: []}, id = item.id;
    const cu = (base, core, r) => out.copper.push(feat(base, core, r));
    const PCB = globalThis.WafflePCBAppearance;
    const pad = (p, parent, padIndex, padCount) => {
      const center = PCB.padCenter(p, parent);
      const layer = WaffleLayers.padLayer(parent, p);
      const span = layer === "Multi" ? [0, 127] : [copperIndex(layer) ?? 0, copperIndex(layer) ?? 0];
      const net = parent?.pinNets?.[p.number] ?? p.net ?? "";
      const label = "Pad " + (parent ? (parent.ref || "?") + "-" : "") + (p.number ?? "?");
      const size = Math.min(p.w || 0, p.h || 0), plated = PCB.padPlated(p, parent, layer);
      if (p.drill > 0) {
        // A slot's ring is the land left beside the routed slot (the DRC's measure), not (min(w, h) - drill) / 2.
        const core = PCB.padDrillCore(p, parent, center), slotRing = globalThis.WaffleRules?.kit?.slotRing;
        const slot = plated && p.drill < size && core.length === 2 && slotRing ? slotRing(core, p.drill / 2, [p], parent) : undefined;
        out.holes.push({id, label, at: center, core, d: p.drill, plated, via: false, net, span: [0, 127], size,
          ring: !plated || !(p.drill < size) || copper.here(p, parent)?.length === 0 ? null : slot === undefined ? (size - p.drill) / 2 : slot === null ? null : Math.max(0, slot),
          own: parent ? parent.id + ":" + p.number : id, ...(parent ? {def: parent.def, padIndex, padCount} : null), parent, item: p});
      }
      const base = {id, label, net, span, kind: "pad", own: parent ? parent.id + ":" + p.number : id, component: parent?.ref || null, parent, item: p, plated, at: center};
      if (size > 0) {
        out.openings.push({base, source: p, parent});
      }
      // An unplated hole's land is copper too (of the pad's net, as the DRC and connectivity see it): other
      // holes and panel separations keep their distance from it. A land the drill removes is none.
      if(p.drill>0&&!plated&&!(p.plated===false&&(layer==="Multi"||copperIndex(layer)!=null)))return;
      const L=WaffleResolvedLand;
      for(const key of PCB.padPlanes(p,layer,copper,parent)){
        const land=L.geometry(p,key);
        if(!land||land.holeOnly)continue;
        const {at,angle,mirror}=L.place(land,parent),{core,r}=L.core(land,at,angle,mirror);
        const k=key?copperIndex(key):null;
        cu({...base,at,span:k!=null?[k,k]:span,nonConvex:land.shape==="custom"},core,r);
      }
    };
    const track = item.kind === "track", layer = item.layer || (track ? "Top" : null), k = copperIndex(layer);
    if (Array.isArray(item.points) && item.points.length > 1 && (track || item.kind === "graphic" && k != null && item.keepout !== true && !item.fill && item.width > 0)) {
      if (k == null) return out;
      let points;
      try { points = WaffleGeometryCurves.pathPoints(item,.00005); }
      catch (error) {
        if (!(error instanceof RangeError) || error.message !== "Curve point budget exceeded.") throw error;
        return {...out, skippedTrace: "DFM could not measure copper trace " + id + " within its curve point budget."};
      }
      const base = {id, label:track?"Track":"Copper line", net:item.net||"", span:[k,k], kind:"track", width:item.width, layer};
      for (let n=1; n<points.length; n++) cu(base,[points[n-1],points[n]],(item.width||0)/2);
      if (track) out.tracks.push({...base,points,arc:points!==item.points?item.arc:null,closed:points===item.points&&!!item.closed});
    } else if (item.kind === "via") {
      const span = WaffleLayers.copperSpan(item) || [0, 127], at = [item.x, item.y];
      const base = {id, label: "Via", net: item.net || "", span, kind: "via", own: id, at}, VS = globalThis.WaffleViaStack;
      // Per-layer lands (via stacks, and none on back-drilled layers): WaffleViaStack.padOn, as the DRC.
      const here = copper.here(item, null);
      if (here || VS && (item.backdrill || VS.modeOf(item) !== "simple")) {
        for (const key of here ?? copper()) {
          const k = copperIndex(key), land = VS.padOn(item, key);
          if (k != null && land.diameter > 0) cu({...base, span: [k, k]}, [at], land.diameter / 2);
        }
      } else cu(base, [at], (item.diameter || 0) / 2);
      if (item.drill > 0) out.holes.push({id, label: "Via", at, d: item.drill, plated: true, via: true, net: item.net || "", span, size: item.diameter || 0, ring: here?.length !== 0 && item.diameter > item.drill ? (item.diameter - item.drill) / 2 : null, own: id});
      out.openings.push({base, source: item});
    } else if (item.kind === "pad") pad(item, null);
    else if (item.kind === "graphic" && item.keepout !== true) {
      if (SILK[item.layer]) silkShape(out, item, item.layer, id, "Silkscreen line", null);
    } else if (item.kind === "label" && SILK[item.layer]) text(out, item, SILK[item.layer], null, "Text");
    else if (item.kind === "part" && def?.footprint) {
      const fp=def.footprint, ref=item.ref || "?";
      (fp.pads || []).forEach((p, n, pads) => pad(p, item, n, pads.length));
      for (const s of fp.shapes || []) {
        const layer=WaffleLayers.shapeLayer(item,s);
        if (!SILK[layer] || s.keepout || s.cutout) continue;
        if (s.kind === "text") text(out, s, SILK[layer], item, "Text of " + ref, s);
        else silkShape(out, s, layer, id, "Silkscreen of " + ref, item);
      }
      // The preset checks authored text dimensions. Default references keep the editor's generated size.
      for (const row of PCB.partText(doc,item,def))
        if (row.kind !== "reference" && SILK[row.text.layer]) text(out, {...row.text,id}, SILK[row.text.layer], null, "Text of " + ref, {number: row.member.join(":")});
    }
    return out;
  }
  function silkShape(out, shape, layer, id, label, part) {
    if (shape.keepout || shape.cutout || shape.dimension) return;
    const C=globalThis.WaffleGeometryCurves;
    if (C.artworkPolarity(shape)==="clear") return;
    const transform=part&&C.artworkFrame(part), base={id,label,side:SILK[layer],component:part?.ref || null,...(part&&{art:shape,of:part})};
    const project=edge=>{
      const placed=C.placeEdge(edge,transform);
      return placed.kind==="line"?[placed.a,placed.b]:C.flatten([placed],.00005);
    };
    const loop=edges=>edges.flatMap(edge=>project(edge).slice(0,-1));
    const source=shape.layer===layer&&!shape.regionShape?shape:
      {...globalThis.WafflePackedBoard.plain(shape),layer,regionShape:globalThis.WaffleBoardShape?shape.regionShape:null};
    C.artworkInk(source,PCB.shapeStrokeWidth(source), (ink, variant) => {
      if (ink.kind === "stroke") {
        const stroke={...base,width:shape.width||0}, radius=ink.width/2;
        for (const edge of ink.centerline) {
          const points=project(edge);
          for (let i=1;i<points.length;i++) out.silk.push(feat(stroke,[points[i-1],points[i]],radius));
        }
      } else if (variant === "disk") {
        const {center,radius}=ink.islands[0].outer[0];
        out.silk.push(feat(base,[transform?transform.at(center):center],radius));
      } else for (const {outer,holes} of ink.islands) {
        out.silk.push(feat({...base,nonConvex:true,holes:holes.map(loop)},loop(outer),0));
      }
    });
  }
  function text(out, t, side, parent, label, art) {
    const T = globalThis.WafflePCBText, {height:size, width:stroke} = T.props(t);
    const corners = T.corners(t, parent ? {frame:parent} : {});
    const f = feat({id: parent?.id || t.id, label: label + (t.text ? " “" + String(t.text).slice(0, 24) + "”" : ""), side, size, stroke, component: parent?.ref || null, text: true, art, of: parent}, corners, 0);
    out.text.push(f); out.silk.push(f);
  }
  // Placements can share a footprint, read once per check.
  function footprintFor(item, defs, doc, footprints) {
    const key = item.def + "\0" + (item.footprintName || "");
    if (!footprints.has(key)) footprints.set(key, PCB.readDefinition(defs, item.def, doc, item));
    return footprints.get(key);
  }

  // ---------------------------------------------------------------- the run
  function maskCandidates(board, sources, project) {
    const rules = M.rulesFor(board, project);
    const stack = globalThis.WaffleStackup, saved = stack?.stored(board);
    const layers = saved && new Set(saved.layers.filter(stack.isCopper).map(l => l.key));
    const candidates = [];
    const regions = WaffleLayers.regionsOf(board), growth = regions?.coverlayGrowth(project);
    for (const {base, source, parent} of sources) {
      const span = source.kind === "via" && layers && !(layers.has(source.fromLayer) && layers.has(source.toLayer)) ? M.FACES : undefined;
      for (const {mask, land} of M.seedsIn(M.regionOf(regions,source,parent),source,parent,rules,span,growth)) {
        const {at} = WaffleResolvedLand.place(land,parent);
        candidates.push({base:{...base,at},mask,land:M.placedProfile(land,parent)});
      }
    }
    return {candidates, rules};
  }
  function maskFeatures(candidates, policy, ruleDefault) {
    const openings = [];
    for (const {base, mask, land} of candidates) {
      if (policy.faces?.[mask.face] === false) continue;
      const geom = M.aperture(mask, land, policy, ruleDefault);
      if (!geom || !(geom.w > 0 && geom.h > 0)) continue;
      const {core, r} = M.openingShape(geom, base.at), {by, rule} = M.decide(mask, policy);
      const decided = by === "rule" ? "rule “" + rule + "”" : by === "own" ? (mask.via ? "the via's own tenting" : "the pad's own mask settings") : by === "coverlay" ? "the coverlay" :
        "the Gerber output settings" + (mask.via ? " (vias not tented)" : "");
      openings.push(feat({...base, side: mask.face.toLowerCase(), via: mask.via, nonConvex: geom.shape === "custom", decided: base.label + " by " + decided}, core, r));
    }
    return openings;
  }
  const openedBy = (...openings) => " Opened: " + [...new Set(openings.map(o => o.decided))].join("; ") + ".";
  // A stand-alone check reads the openings as the board's first own output job set with a Gerber
  // output plots them, as the release gate reads its set; with none, as the export's defaults. A set
  // for another board is not read; one that cannot be resolved (a missing panel) is passed over, and report(text)
  // says so in the check's notes.
  function maskPolicies(project, doc, report) {
    const J = globalThis.WaffleOutputJobs;
    if (!J || !globalThis.WaffleFabOutputs) {
      if (project?.outputJobs?.length) report("Mask openings follow the Gerber export defaults: the output job sets were not loaded.");
      return [M.DEFAULTS];
    }
    for (const set of J.list(project)) {
      if (!Array.isArray(set.outputs)) continue;
      try {
        if (!set.panel && set.board && set.board !== doc.id) continue;
        const artwork = J.gerberMaskContext(project, set);
        if (artwork?.sourceBoards.includes(doc)) return artwork.settle();
      } catch (e) { report("Mask openings pass over the output job set “" + set.name + "”: " + (e?.message || e)); }
    }
    return [M.DEFAULTS];
  }

  function run(doc, defs, limits, o) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("dfm", "check");
    return span ? span.run(inspectBoard, doc, defs, limits, o) : inspectBoard(doc, defs, limits, o);
  }
  function inspectBoard(...args) { const it = steps(...args); let step; do step = it.next(); while (!step.done); return step.value; }
  const inputs = (project, doc) => ({mask: maskInputs(project, doc), panels: panelEdges(project, doc)});
  function maskInputs(project, doc) {
    const notes = [], policies = maskPolicies(project, doc, text => notes.push(text));
    return {policies, notes};
  }
  // tell({done, total, label}) hears of each part before it begins.
  function* steps(doc, defs, limits, o = {}) {
    const t0 = Date.now(), L = limits || {}, want = new Set(o.checks || CHECKS.map(c => c.id));
    const issues = [], notes = [], errors = [], seen = new Map();
    const skippedTraces=[];
    let done = 0;
    const parts = [["Reading the board", CHECKS.some(c => c.id !== "slot" && want.has(c.id))], ["Copper", ["acid", "sliver", "ring"].some(c => want.has(c))],
      ["Holes", ["drillCopper", "drillEdge", "holeToHole"].some(c => want.has(c))], ["Solder mask and silkscreen", MASK_CHECKS.some(c => want.has(c))],
      ["Cutouts, thermal reliefs and panels", ["slot", "thermal", "panel"].some(c => want.has(c))]].filter(([, on]) => on).map(([label]) => label);
    // Between two checks: the driver may stop here. label: the part that begins.
    function* next(label) {
      if (parts.includes(label)) o.tell?.({done: done++, total: parts.length, label});
      yield;
    }
    const add = (check, level, text, id, at, extra = {}) => {
      const where = check === "ring" ? extra.subject.padIndex ?? "" : at ? r4(at[0]) + "," + r4(at[1]) : "";
      const key = check + "|" + id + "|" + where + "|" + (extra.otherId || "") + "|" + (extra.within || "") + "|" + (extra.maskSide || "");
      const previous = seen.get(key);
      if (previous) {
        if (extra.outputs) {
          for (const label of extra.outputs) previous.outputs.add(label);
          if (extra.actual < previous.actual) { previous.text = text; previous.actual = extra.actual; }
        }
        return;
      }
      const issue = {check, level, title: TITLE[check], text, fix: FIX[check], id: id || null, at: at || null, ...extra};
      if (extra.outputs) issue.outputs = new Set(extra.outputs);
      seen.set(key, issue);
      issues.push(issue);
    };
    const F = {copper: [], holes: [], openings: [], silk: [], text: [], tracks: []};
    // Slots read the board shape. Thermal reliefs read the stored pours and their connections.
    const needItems = CHECKS.some(c => c.id !== "slot" && c.id !== "thermal" && want.has(c.id));
    const thermal = want.has("thermal") && WaffleCopper.regions(doc).some(r => r.polygon != null);
    const drawing = doc.pcbDrawing;
    const hasCopperDrawing = !!(drawing && (WaffleCopper.regions(doc).length || drawing.sourceFill || WaffleCopper.evaluated(doc).size));
    if ((needItems || thermal || (hasCopperDrawing && (want.has("sliver") || want.has("thermal") || want.has("panel")))) && !(defs instanceof Map)) defs = new Map((o.project?.library || []).map(d => [d.id, d]));
    yield* next("Reading the board");
    if (needItems) {
      let count = 0;
      const footprints = new Map(), copper = WaffleLandContours.copperLookup(doc, defs), single = ["minHole", "text", "sliver"].some(c => want.has(c));
      for (const item of doc.items || []) {
        if (!item?.id) continue;
        if (!(++count % 512)) yield;
        const f = itemFeatures(item, item.kind === "part" ? footprintFor(item, defs, doc, footprints) : null, doc, copper);
        for (const k of Object.keys(F)) for (const x of f[k]) F[k].push(x);
        if (f.skippedTrace && ["acid","sliver","maskTrace","drillCopper","panel"].some(c=>want.has(c))) skippedTraces.push(f.skippedTrace);
        if (single) for (const x of singleChecks(f, L)) if (want.has(x.check)) add(x.check, x.level, x.text, x.id, x.at, x.extra);
      }
    }
    const outline = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline : null;
    let cutouts = [];
    const needEdges = want.has("drillEdge") || want.has("maskSliver");
    if (needEdges || want.has("slot")) {
      try { cutouts = (globalThis.WaffleBoardShape?.holes?.(doc) || []).filter(h => h.length >= 3); } catch { cutouts = []; }
    }
    const edges = needEdges && outline ? [outline, ...cutouts].flatMap(ring => ring.map((p, i) => feat({edge: true}, [p, ring[(i + 1) % ring.length]], 0))) : [];
    yield* next("Copper");
    if (want.has("acid")) { acidTraps(F, L, add); yield; }
    if (want.has("sliver")) { slivers(doc, L, add, notes, errors); yield; }
    if (want.has("ring")) ringChecks(F, L, add);
    const copperGrid = grid(F.copper, 2), edgeGrid = edges.length > 16 ? grid(edges, 4) : null;
    const pourGrid = want.has("drillCopper") || want.has("maskTrace") ? pourFeatures(doc, notes, errors) : null;
    yield* next("Holes");
    if (want.has("drillCopper") || want.has("drillEdge") || want.has("holeToHole")) drills(F, L, add, copperGrid, pourGrid, edges, edgeGrid, want);
    if (pourGrid) pourGrid.releaseInner();
    yield* next("Solder mask and silkscreen");
    const plotted = !MASK_CHECKS.some(c => want.has(c)) || !F.openings.length ? null : o.maskPolicies ? {policies: o.maskPolicies, notes: []} : o.inputs?.mask ?? maskInputs(o.project, doc);
    if (plotted) notes.push(...plotted.notes);
    if (plotted?.policies.length) {
      const {candidates, rules} = maskCandidates(doc, F.openings, o.project);
      for (const policy of plotted.policies) {
        yield;
        const openings = maskFeatures(candidates, policy, rules?.defaultExpansion);
        const openGrid = grid(openings, 2);
        const report = policy.outputs ? (check, level, text, id, at, extra) => add(check, level, text, id, at, {...extra, outputs: policy.outputs}) : add;
        if (want.has("maskWeb") || want.has("maskSliver") || want.has("maskTrace")) mask(openings, L, report, openGrid, copperGrid, pourGrid, edges, edgeGrid, want);
        yield;
        if (want.has("silkPad")) silkOverPads(F.silk, L, report, openGrid, policy.silk);
      }
    }
    yield* next("Cutouts, thermal reliefs and panels");
    if (want.has("slot") && cutouts.length) slots(doc, L, add);
    if ((want.has("sliver") || want.has("thermal") || want.has("panel") || want.has("drillCopper") || want.has("maskTrace")) && hasCopperDrawing) {
      const currency = WaffleCopper.currencyNote(doc, defs, {project: o.project});
      if (currency.note) notes.push(currency.note);
    }
    if (thermal) { thermals(doc, defs, L, add, notes, errors, o); yield; }
    if (want.has("panel")) panels(doc, F, L, add, o.inputs?.panels ?? panelEdges(o.project, doc, o.releasePanels), notes, errors);
    if (!outline) notes.push("The board has no outline: edge, mask sliver and panel checks were skipped.");
    const order = Object.fromEntries(CHECKS.map((c, i) => [c.id, i]));
    for (const i of issues) A().units.record(i, "text");
    issues.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1) || order[a.check] - order[b.check]);
    const byCheck = {};
    for (const i of issues) byCheck[i.check] = (byCheck[i.check] || 0) + 1;
    const counts = {error: issues.filter(i => i.level === "error").length, warning: issues.filter(i => i.level === "warning").length};
    return {issues, counts, byCheck, notes:notes.concat(skippedTraces), skippedTraces, errors, ms: Date.now() - t0, preset: L.preset || null, limits: L};
  }

  // Every finding of a single object under these limits. The caller selects the requested rules.
  function singleChecks(f, L) {
    const out = [], add = (check, level, text, id, at, extra) => out.push({check, level, text, id, at, extra});
    for (const h of f.holes) {
      if (h.plated && h.d + EPS < (L.minHole ?? 0)) add("minHole", "error", [h.label + ": plated hole ", h.d, " is below the ", L.minHole, " minimum."], h.id, h.at, A().about(h));
      if (!h.plated && h.d + EPS < (L.npthMin ?? 0)) add("minHole", "error", [h.label + ": non-plated hole ", h.d, " is below the ", L.npthMin, " minimum."], h.id, h.at, A().about(h));
      if (L.maxHole && h.d - EPS > L.maxHole) add("minHole", "error", [h.label + ": hole ", h.d, " is above the ", L.maxHole, " maximum."], h.id, h.at, A().about(h));
    }
    for (const t of f.text) {
      if (L.silkHeight && t.size + EPS < L.silkHeight) add("text", "warning", [t.label + ": height ", t.size, " is below ", L.silkHeight, "."], t.id, t.core[0], A().about(t));
      else if (L.silkWidth && t.stroke + EPS < L.silkWidth) add("text", "warning", [t.label + ": stroke ", t.stroke, " is below ", L.silkWidth, "."], t.id, t.core[0], A().about(t));
      else if (L.silkRatio && t.stroke + EPS < t.size / L.silkRatio) add("text", "warning", [t.label + ": stroke ", t.stroke, " is thinner than 1:" + L.silkRatio + " of the height."], t.id, t.core[0], A().about(t));
    }
    if (L.silkWidth) {
      const thin = f.silk.find(s => !s.text && s.width > 0 && s.width + EPS < L.silkWidth);
      if (thin) add("text", "warning", [thin.label + ": line ", thin.width, " is below ", L.silkWidth, "."], thin.id, thin.core[0]);
    }
    const sliverMin = Math.min(L.copperSliver ?? Infinity, L.track ?? Infinity);
    for (const c of f.copper) if (c.kind === "track" && c.width > 0 && c.width + EPS < sliverMin) { add("sliver", "error", [c.label + ": copper ", c.width, " wide is below ", sliverMin, "."], c.id, c.core[0]); break; }
    return out;
  }

  // Acute copper angles where tracks of one layer meet (corners, joins and T-junctions).
  function acidTraps(F, L, add) {
    const limit = L.acidTrapAngle ?? 90, junctions = new Map(), key = p => Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4);
    const tangent = (p, {c}, direction) => Math.atan2(p[1]-c[1],p[0]-c[0])+direction*Math.PI/2;
    const arm = (layer, p, q, id, net, a = Math.atan2(q[1]-p[1],q[0]-p[0])) => {
      const d = dist(p, q);
      if (d < 1e-6) return;
      const k = layer + "|" + key(p);
      let j = junctions.get(k);
      if (!j) junctions.set(k, j = {at: p, arms: [], layer});
      j.arms.push({a, id, net});
    };
    const segs = [];
    for (const t of F.tracks) {
      const pts = t.closed ? [...t.points, t.points[0]] : t.points;
      const {arc} = t, direction = arc?.ccw ? -1 : 1;
      for (let n = 1; n < pts.length; n++) {
        if (!arc||n===1) arm(t.layer,pts[n-1],pts[n],t.id,t.net,arc?tangent(pts[n-1],arc,direction):undefined);
        if (!arc||n===pts.length-1) arm(t.layer,pts[n],pts[n-1],t.id,t.net,arc?tangent(pts[n],arc,-direction):undefined);
        segs.push(feat({id:t.id,layer:t.layer,net:t.net,...(arc?{arc,start:pts[0],end:pts.at(-1)}:null)},[pts[n-1],pts[n]],0));
      }
    }
    // T-junctions: a track end on the inside of another segment.
    const g = grid(segs, 2);
    for (const j of junctions.values()) {
      if (j.arms.length !== 1) continue;
      for (const s of g.near([j.at[0], j.at[1], j.at[0], j.at[1]], 1e-4)) {
        if (s.layer !== j.layer || s.id === j.arms[0].id) continue;
        const [p, q] = s.core;
        if (dist(j.at,nearest(j.at,p,q))>1e-4||dist(j.at,s.start||p)<1e-4||dist(j.at,s.end||q)<1e-4) continue;
        if(s.arc) j.arms.push({a:tangent(j.at,s.arc,1),id:s.id},{a:tangent(j.at,s.arc,-1),id:s.id});
        else j.arms.push({a: Math.atan2(p[1] - j.at[1], p[0] - j.at[0]), id: s.id}, {a: Math.atan2(q[1] - j.at[1], q[0] - j.at[0]), id: s.id});
      }
    }
    for (const j of junctions.values()) {
      if (j.arms.length < 2) continue;
      const as = j.arms.map(x => x.a).sort((a, b) => a - b);
      for (let i = 0; i < as.length; i++) {
        const next = i + 1 < as.length ? as[i + 1] : as[0] + 2 * Math.PI, ang = (next - as[i]) * DEG;
        if (ang > 1 && ang + 1e-6 < limit) {
          add("acid", "warning", "Copper angle of " + Math.round(ang) + "° on " + j.layer + " (below " + limit + "°).", j.arms[0].id, j.at, {actual: ang, required: limit, unit: "°"});
          break;
        }
      }
    }
  }
  // Thin poured copper: the mean width (2 × area / perimeter) of each poured island.
  function slivers(doc, L, add, notes, errors) {
    const P = globalThis.WafflePCBPours, regs = WaffleCopper.regions(doc), min = Math.min(L.copperSliver ?? Infinity, L.track ?? Infinity);
    if (!regs.length || !Number.isFinite(min)) return;
    if (!P?.contours) { notes.push("Poured copper was not checked for slivers (the pour module is not loaded)."); return; }
    const report = msg => { notes.push(msg); errors.push(msg); };
    for (const g of regs) {
      let rings;
      try { rings = P.contours(g); } catch (e) { report("A poured copper region could not be read: " + (e?.message ?? String(e))); continue; }
      if (!rings?.length) continue;
      let area = 0, per = 0, at = [rings[0][0], rings[0][1]];
      const cArc = P.heldField?.(g, "arcs");
      if ((cArc ? !!cArc.arcs : !!g.arcs?.length) && P.contourEdges) {
        const RAD = Math.PI / 180;
        const pt = (c, r, deg) => [c[0] + r * Math.cos(deg * RAD), c[1] - r * Math.sin(deg * RAD)];
        P.contourEdges(g, rings).forEach((edges, k) => {
          let a = 0;
          for (const e of edges) {
            if (e.kind === "arc") {
              const p0 = pt(e.center, e.radius, e.start), p1 = pt(e.center, e.radius, e.start + e.sweep), sw = e.sweep * RAD;
              a += p0[0] * p1[1] - p1[0] * p0[1] - e.radius * e.radius * (sw - Math.sin(sw));
              per += e.radius * Math.abs(sw);
            } else {
              a += e.a[0] * e.b[1] - e.b[0] * e.a[1];
              per += Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]);
            }
          }
          area += (k ? -1 : 1) * Math.abs(a) / 2;
        });
      } else {
        rings.forEach((r, k) => {
          let a = 0;
          const n = r.length >> 1;
          for (let i = 0, j = n - 1; i < n; j = i++) { a += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1]; per += Math.hypot(r[2 * i] - r[2 * j], r[2 * i + 1] - r[2 * j + 1]); }
          area += (k ? -1 : 1) * Math.abs(a) / 2;
        });
      }
      if (per > 0 && area > 0 && 2 * area / per + EPS < min)
        add("sliver", "warning", ["Poured copper on " + (g.layer || "copper") + " averages ", 2 * area / per, " wide (minimum ", min, ")."], g.polygon || null, at);
    }
  }
  function flatRingBox(ring) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const x = ring[i], y = ring[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
  }
  function pourFeatures(doc, notes, errors) {
    const regs = WaffleCopper.regions(doc);
    if (!regs.length) return null;
    const PC = globalThis.WafflePCBPours;
    if (!PC?.contours) { notes.push("Poured copper was not checked for drill or mask clearance (the pour module is not loaded)."); return null; }
    const list = [], report = msg => { notes.push(msg); errors.push(msg); };
    for (const r of regs) {
      const k = copperIndex(r.layer);
      if (k == null) continue;
      let rings;
      try { rings = PC.contours(r); } catch (e) { report("A poured copper region could not be read: " + (e?.message ?? String(e))); continue; }
      if (!rings?.length) continue;
      const ringBoxes = rings.map(flatRingBox);
      list.push({id: r.polygon || null, label: "Poured copper" + (r.layer ? " on " + r.layer : ""), net: r.net || "", layer: r.layer || "", span: [k, k], rings, ringBoxes, box: r.bounds || ringBoxes[0], segIndex: undefined, bands: undefined, total: undefined});
    }
    return list.length ? Object.assign(grid(list, 4), {releaseInner() { for (const pr of list) if (pr.span[0] > 0 && pr.span[1] < 127) { pr.segIndex = undefined; pr.bands = undefined; } }}) : null;
  }
  function pourGap(f, pr, need) {
    if (pr.total === undefined) {
      let total = 0;
      for (const ring of pr.rings) total += ring.length >> 1;
      pr.total = total;
    }
    if (pr.bands === undefined) {
      pr.bands = pr.total > 32 && globalThis.WafflePCBPours?.edgeBands ? globalThis.WafflePCBPours.edgeBands(pr.rings, 0, pr.box) : null;
    }
    const p0 = f.core[0];
    let inside = false;
    if (pr.bands) inside = pr.bands.inside(p0[0], p0[1]);
    else for (let k = 0; k < pr.rings.length; k++) {
      const rb = pr.ringBoxes[k];
      if (p0[0] >= rb[0] && p0[0] <= rb[2] && p0[1] >= rb[1] && p0[1] <= rb[3] && globalThis.WaffleGeometry.inFlatRing(p0[0], p0[1], pr.rings[k])) inside = !inside;
    }
    if (inside) return 0;
    if (f.core.length > 2) {
      const q0 = [pr.rings[0][0], pr.rings[0][1]];
      if ((f.nonConvex ? inPolygon(q0, f.core) : inConvex(q0, f.core)) && !f.holes?.some(h => inPolygon(q0, h))) return 0;
    }
    let d = Infinity;
    if (pr.segIndex === undefined) {
      if (pr.total > 32) {
        const segs = [];
        for (const ring of pr.rings) {
          const n = ring.length >> 1;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const a = [ring[2 * j], ring[2 * j + 1]], b = [ring[2 * i], ring[2 * i + 1]];
            segs.push({a, b, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]});
          }
        }
        pr.segIndex = WaffleSpatial.create(segs, s => s.box, Math.max(need + f.r, 2));
      } else pr.segIndex = null;
    }
    if (pr.segIndex) {
      const q = [f.box[0] - need, f.box[1] - need, f.box[2] + need, f.box[3] + need];
      for (const s of pr.segIndex.query(q)) {
        for (const [p, q2] of f.edges) { d = Math.min(d, segSeg(p, q2, s.a, s.b)); if (d <= f.r) return 0; }
      }
    } else {
      for (let k = 0; k < pr.rings.length; k++) {
        if (boxGap(f.box, pr.ringBoxes[k]) >= need) continue;
        const ring = pr.rings[k], n = ring.length >> 1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const a = [ring[2 * j], ring[2 * j + 1]], b = [ring[2 * i], ring[2 * i + 1]];
          for (const [p, q2] of f.edges) { d = Math.min(d, segSeg(p, q2, a, b)); if (d <= f.r) return 0; }
        }
      }
    }
    return Math.max(0, d - f.r);
  }
  function inHolePour(hf, pr) {
    if (pr.box[0] < hf.box[0] || pr.box[1] < hf.box[1] || pr.box[2] > hf.box[2] || pr.box[3] > hf.box[3]) return null;
    const a = hf.core[0], b = hf.core[hf.core.length - 1], ring = pr.rings[0];
    let extent = 0;
    for (let i = 0; i < ring.length; i += 2) extent = Math.max(extent, dist(nearest([ring[i], ring[i + 1]], a, b), [ring[i], ring[i + 1]]));
    const d = hf.r - extent;
    return d > 0 ? d : null;
  }
  // Annular rings: below the fab minimum, and (plated component holes) breaking out at drill tolerance.
  function ringChecks(F, L, add) {
    const tol = (L.drillTolPlus ?? 0) / 2 + (L.holePosition ?? 0);
    for (const h of F.holes) {
      if (!h.plated || h.ring == null) continue;
      const min = h.via ? L.viaRing : L.pthRing;
      const ringError = min != null && h.ring + EPS < min;
      const breakout = !h.via && tol > 0 && h.ring - tol < -EPS;
      if (!ringError && !breakout) continue;
      const subject = {ring: h.ring};
      if (h.parent) Object.assign(subject, {padIndex: h.padIndex}, A().footprintPadKeys(h.def, h.item, h.padIndex, h.padCount));
      if (ringError) add("ring", "error", [h.label + ": annular ring ", h.ring, " is below the ", min, " " + (h.via ? "via" : "PTH") + " minimum."], h.id, h.at, {actual: h.ring, required: min, subject});
      else add("ring", "warning", [h.label + ": the ring ", h.ring, " breaks out at drill tolerance (+", L.drillTolPlus, " oversize, ±", L.holePosition, " position)."], h.id, h.at, {subject});
    }
  }
  // Copper wholly inside a hole (round or slotted) is measured to the hole wall, as the DRC
  // (rules.js boreGap) and connectivity (inBore) treat the drill: null when it reaches the wall.
  function inHole(h, c) {
    const a = h.core[0], b = h.core[h.core.length - 1];
    let extent = 0;
    for (const p of c.core) extent = Math.max(extent, dist(nearest(p, a, b), p));
    const d = h.r - extent - c.r;
    return d > 0 ? d : null;
  }
  function drills(F, L, add, copperGrid, pourGrid, edges, edgeGrid, want) {
    const reach = Math.max(L.viaToTrack || 0, L.pthToTrack || 0, L.npthToTrack || 0, L.innerViaToCopper || 0, L.innerPthToCopper || 0);
    const holeF = h => feat(h, h.core || [h.at], h.d / 2);
    for (const h of F.holes) {
      const hf = holeF(h);
      if (want.has("drillCopper") && reach > 0) {
        let worst = null;
        for (const c of copperGrid.near(hf.box, reach)) {
          if (c.own === h.own || !overlap(c.span, h.span)) continue;
          if (h.plated && h.net && c.net === h.net) continue;
          const inner = c.span[0] > 0 && c.span[1] < 127;
          const need = !h.plated ? L.npthToTrack : h.via ? (inner ? L.innerViaToCopper : L.viaToTrack) : (inner ? L.innerPthToCopper : L.pthToTrack);
          if (!(need > 0) || boxGap(hf.box, c.box) >= need) continue;
          const g = inHole(hf, c) ?? gap(hf, c);
          if (g + EPS < need && (!worst || g < worst.g)) worst = {g, c, need};
        }
        if (pourGrid) for (const pr of pourGrid.near(hf.box, reach)) {
          if (!overlap(pr.span, h.span)) continue;
          if (h.plated && h.net && pr.net === h.net) continue;
          const inner = pr.span[0] > 0 && pr.span[1] < 127;
          const need = !h.plated ? L.npthToTrack : h.via ? (inner ? L.innerViaToCopper : L.viaToTrack) : (inner ? L.innerPthToCopper : L.pthToTrack);
          if (!(need > 0) || boxGap(hf.box, pr.box) >= need) continue;
          const g = inHolePour(hf, pr) ?? pourGap(hf, pr, need);
          if (g + EPS < need && (!worst || g < worst.g)) worst = {g, c: pr, need};
        }
        if (worst) add("drillCopper", "error", [h.label + " hole to " + worst.c.label + (worst.c.net ? " (" + worst.c.net + ")" : "") + ": ", worst.g, ", minimum ", worst.need, "."], h.id, h.at, A().about(h, worst.c));
      }
      if (want.has("drillEdge") && edges.length && L.holeToEdge > 0) {
        let g = Infinity;
        for (const e of edgeGrid ? edgeGrid.near(hf.box, L.holeToEdge) : edges) if (boxGap(hf.box, e.box) < L.holeToEdge) g = Math.min(g, gap(hf, e));
        if (g + EPS < L.holeToEdge) add("drillEdge", "warning", [h.label + ": hole edge ", g, " from the board edge (minimum ", L.holeToEdge, ")."], h.id, h.at, A().about(h));
      }
    }
    if (want.has("holeToHole") && L.holeToHolePad > 0) {
      const pads = F.holes.filter(h => !h.via).map((h, i) => ({...holeF(h), n: i})), g = grid(pads, 2);
      for (const a of pads) for (const b of g.near(a.box, L.holeToHolePad)) {
        if (b.n <= a.n || b.own === a.own) continue;
        const d = gap(a, b);
        if (d + EPS < L.holeToHolePad) add("holeToHole", "error", [a.label + " ↔ " + b.label + ": holes ", d, " apart (minimum ", L.holeToHolePad, ")."], a.id, a.at, {...A().about(a, b), actual: d, required: L.holeToHolePad});
      }
    }
  }
  function mask(openings, L, add, openGrid, copperGrid, pourGrid, edges, edgeGrid, want) {
    if (want.has("maskWeb") && L.maskWeb > 0) {
      const done = new Set(), own = o => o.own + A().inFootprint(o); // (pads of one number are apart)
      for (const o of openings) {
        for (const q of openGrid.near(o.box, L.maskWeb)) {
          if (q === o || q.side !== o.side || q.own === o.own) continue;
          const k = o.side + "|" + [own(o), own(q)].sort().join("|");
          if (done.has(k)) continue;
          done.add(k);
          const d = gap(o, q);
          if (d > EPS && d + EPS < L.maskWeb) add("maskWeb", "warning", ["Mask web ", d, " between " + o.label + " and " + q.label + " on the " + o.side + " (minimum ", L.maskWeb, ")." + openedBy(o, q)], o.id, o.at, {...A().about(o, q), maskSide: o.side, actual: d, required: L.maskWeb});
        }
      }
    }
    if (want.has("maskSliver") && L.maskWeb > 0 && edges.length) for (const o of openings) {
      let d = Infinity;
      for (const e of edgeGrid ? edgeGrid.near(o.box, L.maskWeb) : edges) if (boxGap(o.box, e.box) < L.maskWeb) d = Math.min(d, gap(o, e));
      if (d > EPS && d + EPS < L.maskWeb) add("maskSliver", "warning", ["Mask sliver ", d, " between " + o.label + " and the board edge on the " + o.side + " (minimum ", L.maskWeb, ")." + openedBy(o)], o.id, o.at, {...A().about(o), maskSide: o.side, actual: d, required: L.maskWeb});
    }
    if (want.has("maskTrace") && L.maskToTrace > 0) for (const o of openings) {
      if (o.via) continue;
      const k = o.side === "top" ? 0 : 127;
      for (const c of copperGrid.near(o.box, L.maskToTrace)) {
        if (c.kind !== "track" || c.span[0] !== k || c.net && c.net === o.net) continue;
        const d = gap(o, c);
        if (d + EPS < L.maskToTrace) { add("maskTrace", "warning", [c.label + (c.net ? " (" + c.net + ")" : "") + " is ", d, " from the " + o.side + " mask opening of " + o.label + " (minimum ", L.maskToTrace, ")." + openedBy(o)], c.id, o.at, {...A().about(c, o), maskSide: o.side, actual: d, required: L.maskToTrace}); break; }
      }
      if (pourGrid) for (const pr of pourGrid.near(o.box, L.maskToTrace)) {
        if (pr.span[0] !== k || pr.net && pr.net === o.net || boxGap(o.box, pr.box) >= L.maskToTrace) continue;
        const d = pourGap(o, pr, L.maskToTrace);
        if (d + EPS < L.maskToTrace) { add("maskTrace", "warning", [pr.label + (pr.net ? " (" + pr.net + ")" : "") + " is ", d, " from the " + o.side + " mask opening of " + o.label + " (minimum ", L.maskToTrace, ")." + openedBy(o)], pr.id, o.at, {...A().about(pr, o), maskSide: o.side, actual: d, required: L.maskToTrace}); break; }
      }
    }
  }
  function silkOverPads(silks, L, add, openGrid, sides) {
    const need = L.silkToPad || 0, done = new Set();
    for (const s of silks) {
      if (sides?.[s.side] === false) continue;
      for (const o of openGrid.near(s.box, need)) {
        if (o.side !== s.side) continue;
        const k = s.side + "|" + s.id + "|" + o.own + A().inFootprint(o);
        if (done.has(k)) continue;
        const d = gap(s, o);
        if (d + EPS >= need) continue;
        done.add(k);
        add("silkPad", "warning", [s.label, d <= EPS ? " overlaps the mask opening of " + o.label + ": it will be clipped." : [" is ", d, " from the mask opening of " + o.label + " (minimum ", need, ")."], openedBy(o)], s.id, s.core[0], {...A().about(s, o), actual: d, required: need, maskSide: o.side});
      }
    }
  }
  // Routed cutouts narrower than the minimum non-plated slot.
  function slots(doc, L, add) {
    const B = WaffleBoardShape, limit = L.npthSlotMin, chord = 5e-4; // how far a curve's chords may lie inside it, on each side
    if (!(limit > 0) || !Number.isFinite(limit)) return;
    for (const {contour, cutouts} of B.profileCutouts(B.fresh(doc))) {
      const rings = [contour, ...cutouts].map(c => B.flattenContour(c, chord));
      if (rings[0].length < 3) continue;
      const w = slotWidth(rings, limit);
      if (w + 2 * chord + EPS < limit) add("slot", "error", ["Board cutout ", w, " wide is below the ", limit, " minimum unplated slot."], null, rings[0][0]);
    }
  }
  // The narrowest place of a void below limit, else limit. rings: the void, then the islands left in it. It is measured
  // straight across from a wall to the wall that faces it (within 45 degrees), so neighbours on one curve are no slot,
  // and from a corner that makes a neck. An arm that runs to a point is as wide as its mouth.
  function slotWidth(rings, limit) {
    let w = limit;
    const edges = [], FACING = -Math.SQRT1_2 - EPS, dot = (u, v) => u[0] * v[0] + u[1] * v[1], sub = (p, q) => [p[0] - q[0], p[1] - q[1]];
    rings.forEach((ring, k) => {
      const turn = (WaffleBoardShape.polyArea(ring) > 0) === !k ? 1 : -1, own = [];
      const points = ring.filter((p, i) => dist(p, ring[(i + 1) % ring.length]) > EPS);
      // A point on a straight wall is no corner.
      const corners = points.filter((p, i) => { const u = sub(p, points.at(i - 1)), v = sub(points[(i + 1) % points.length], p), d = dot(u, v); return d <= 0 || Math.abs(u[0] * v[1] - u[1] * v[0]) > 1e-4 * d; });
      if (corners.length < 3 && !k) w = 0; // a line has no width
      corners.forEach((a, i) => {
        const b = corners[(i + 1) % corners.length], len = dist(a, b);
        if (len > EPS) { const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; own.push({a, b, len, t, n: [-t[1] * turn, t[0] * turn], box: WaffleBoardShape.boundsOf([a, b])}); }
      });
      own.forEach((e, i) => { e.next = own[(i + 1) % own.length]; e.next.prev = e; });
      edges.push(...own);
    });
    const index = WaffleSpatial.create(edges, e => e.box, Math.max(limit, 1));
    // Corner a stands out into the void, and nothing next to it comes nearer along u.
    const open = (e, u) => dot(e.prev.n, e.t) < 0 && dot(e.t, u) <= EPS && dot(e.prev.t, u) >= -EPS;
    const mouth = (a, b) => dot(a.n, b.t) < 0 && dot(a.t, b.t) < .94; // the wall turns away by 20 degrees or more, as no curve's chords do
    for (const e of edges) {
      const o = e.next;
      if (dot(e.t, o.t) < FACING && dot(e.n, o.t) > 0 && (e.len <= o.len + EPS && mouth(e.prev, e) || o.len <= e.len + EPS && mouth(o, o.next))) w = Math.min(w, Math.min(e.len, o.len) * dot(e.n, o.t));
    }
    for (const e of edges) for (const o of index.query([e.box[0] - w, e.box[1] - w, e.box[2] + w, e.box[3] + w])) {
      if (o === e) continue;
      const c = sub(o.a, e.a);
      if (o !== e.prev) {
        const at = Math.max(0, Math.min(o.len, -dot(c, o.t))), u = [c[0] + o.t[0] * at, c[1] + o.t[1] * at], d = Math.hypot(u[0], u[1]), v = [-u[0], -u[1]];
        if (d < w && (d <= EPS || open(e, u) && (at <= EPS ? open(o, v) : at >= o.len - EPS ? open(o.next, v) : dot(o.n, v) > 0))) w = d;
      }
      if (o === e.next || o === e.prev || dot(e.t, o.t) > FACING) continue;
      // The part of o that is straight across from e, and how far away its two ends are.
      const x = dot(c, e.t), y = dot(c, e.n), dx = o.len * dot(o.t, e.t), dy = o.len * dot(o.t, e.n);
      const from = Math.max(0, (e.len - x) / dx), to = Math.min(1, -x / dx);
      if (from > to) continue;
      const near = Math.min(y + from * dy, y + to * dy);
      if (near > -EPS && near < w) w = Math.max(0, near);
    }
    return w;
  }
  function thermals(doc, defs, L, add, notes, errors, o) {
    const P = globalThis.WafflePolygonPour;
    if (!P?.thermals) { notes.push("Thermal reliefs were not checked (the polygon pour module is not loaded)."); return; }
    let list = [];
    try { list = P.thermals(doc, defs, {project: o.project}); } catch (e) { const msg = "Thermal reliefs were not checked: " + (e?.message ?? String(e)); notes.push(msg); errors.push(msg); return; }
    const need = L.thermalSpokes || 2;
    for (const t of list) {
      const min = Math.min(Math.max(t.minEntries || 0, need), t.entries || need);
      if (t.connected < min) add("thermal", "warning", t.label + (t.net ? " (" + t.net + ")" : "") + " on " + t.layer + ": " + t.connected + " of " + t.entries + (t.entries === 1 ? " relief spoke" : " relief spokes") + (t.entries === 1 || t.connected === 1 ? " reaches" : " reach") + " the pour.", t.id, t.at, A().about({id: t.id, parent: t.parent, item: t.pad}));
    }
  }
  // The panels that place this board (or releasePanels), and what separates it from its neighbours there: sides, each
  // edge by the gap it faces (top, right, bottom, left), the panel engine's answer when single gaps differ (cuts), else
  // the panel's separation. unread: single gaps differ and the engine is not loaded.
  function panelEdges(project, doc, releasePanels) {
    const P = globalThis.WafflePanel;
    const panelsOf = releasePanels ?? (project?.documents || []).filter(d => d.kind === "panel" && (P
      ? P.sourceBoards(project, d, {allowIncomplete: true}).some(board => board.id === doc.id)
      : d.panel?.board === doc.id || Object.values(d.panel?.cells || {}).some(c => c?.board === doc.id)));
    return panelsOf.map(pd => {
      const one = [pd.panel.separation === "vscore" ? "vscore" : "mousebite"];
      const kinds = pd.panel.cuts && Object.keys(pd.panel.cuts).length && P?.boardEdges ? P.boardEdges(project, pd, doc.id) : null;
      return {name: pd.name || pd.id, sides: ["top", "right", "bottom", "left"].map(side => kinds ? kinds[side] : one), hole: pd.panel.tabs?.hole || .5, unread: !!pd.panel.cuts && !kinds};
    });
  }
  // Copper near the panel's V-score lines or mouse-bite tabs.
  function panels(doc, F, L, add, panelsOf, notes, errors) {
    if (!panelsOf.length) return;
    const ol = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline : null;
    if (!ol) return;
    const xs = ol.map(p => p[0]), ys = ol.map(p => p[1]), b = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const lines = [[[b[0], b[1]], [b[2], b[1]]], [[b[2], b[1]], [b[2], b[3]]], [[b[2], b[3]], [b[0], b[3]]], [[b[0], b[3]], [b[0], b[1]]]].map(c => feat({edge: true}, c, 0));
    const PC = globalThis.WafflePCBPours, regs = WaffleCopper.regions(doc), report = msg => { notes.push(msg); errors.push(msg); };
    for (const {name, sides, hole, unread} of panelsOf) {
      if (unread) notes.push("Panel " + name + " separates some gaps differently; its edges were judged by its separation because the panel engine is not loaded.");
      const needOf = kind => kind === "vscore" ? L.vScoreClearance : (L.mouseBiteClearance || 0) + (hole / 2);
      const edges = lines.flatMap((e, k) => sides[k].map(kind => ({e, v: kind === "vscore", need: needOf(kind)}))).filter(x => x.need > 0);
      if (!edges.length) continue;
      const hit = new Set();
      for (const c of F.copper) {
        if (hit.has(c.own || c.id)) continue;
        // The worst edge: a V-score line before a mouse-bite edge, then the closest.
        let w = null;
        for (const x of edges) if (boxGap(c.box, x.e.box) < x.need) { const d = gap(c, x.e); if (d + EPS < x.need && (!w || x.v && !w.v || x.v === w.v && d < w.d)) w = {v: x.v, need: x.need, d}; }
        if (w) { hit.add(c.own || c.id); add("panel", w.v ? "error" : "warning", [c.label + (c.net ? " (" + c.net + ")" : "") + " is ", w.d, " from the " + (w.v ? "V-score line" : "mouse-bite edge") + " of panel " + name + " (minimum ", w.need, ")."], c.id, c.core[0]); }
      }
      if (regs.length && !PC?.contours) {
        notes.push("Poured copper was not checked for panel " + name + " (the pour module is not loaded).");
      } else if (PC?.contours) {
        const hitPour = new Set();
        for (const r of regs) {
          const pk = r.polygon != null ? "p:" + r.polygon : null;
          if (pk && hitPour.has(pk)) continue;
          const rb = r.bounds;
          if (rb && !edges.some(x => boxGap(rb, x.e.box) < x.need)) continue;
          let rings;
          try { rings = PC.contours(r); } catch (e) { report("A poured copper region could not be read: " + (e?.message ?? String(e))); continue; }
          if (!rings?.length) continue;
          let w = null, at = null;
          for (const x of edges) {
            if (rb && boxGap(rb, x.e.box) >= x.need) continue;
            const ea = x.e.core[0], eb = x.e.core[1];
            let best = Infinity, pt = null, inside = false;
            if (globalThis.WaffleGeometry?.inFlatRing) {
              for (const ring of rings) if (WaffleGeometry.inFlatRing(ea[0], ea[1], ring)) inside = !inside;
            }
            if (inside) { best = 0; pt = ea; }
            else for (const ring of rings) {
              const n = ring.length >> 1;
              for (let i = 0, j = n - 1; i < n; j = i++) {
                const pa = [ring[2 * j], ring[2 * j + 1]], pb = [ring[2 * i], ring[2 * i + 1]];
                const d = segSeg(pa, pb, ea, eb);
                if (d < best) { best = d; pt = pa; if (best <= EPS) break; }
              }
              if (best <= EPS) break;
            }
            if (best + EPS < x.need && (!w || x.v && !w.v || x.v === w.v && best < w.d)) { w = {...x, d: best}; at = pt; }
          }
          if (w) {
            if (pk) hitPour.add(pk);
            const label = "Poured copper" + (r.net ? " (" + r.net + ")" : "") + (r.layer ? " on " + r.layer : "");
            add("panel", w.v ? "error" : "warning", [label + " is ", w.d, " from the " + (w.v ? "V-score line" : "mouse-bite edge") + " of panel " + name + " (minimum ", w.need, ")."], r.polygon || null, at);
          }
        }
      }
      if (edges.some(x => !x.v)) notes.push("Mouse-bite clearance is checked along the whole board edge of panel " + name + "; tabs sit on part of it.");
    }
  }

  // ---------------------------------------------------------------- Messages, gate
  function messages(result, doc, unit) {
    const rows = result.issues.map(i => ({class: i.level === "error" ? "Error" : "Warning", source: "DFM · " + i.title, document: doc?.name || "", documentId: doc?.id,
      objectId: i.id || undefined, point: i.at || undefined, text: A().units.told(i, "text", unit) + " Fix: " + i.fix}));
    rows.push({class: "Info", source: "DFM", document: doc?.name || "", text: (result.limits?.instead ? result.limits.instead + " " : result.limits?.name ? "Limits from " + result.limits.name + ". " : "") + result.counts.error + " error" + (result.counts.error === 1 ? "" : "s") + ", " +
      result.counts.warning + " warning" + (result.counts.warning === 1 ? "" : "s") + " in " + result.ms + " ms." + (result.notes.length ? " " + result.notes.join(" ") : "")});
    return rows;
  }
  // Limits for a board: those of its recorded preset or profile, else of the job set's preset, else of the preset nearest
  // its copper count: the vendor's of the job set, or without one any, and then `instead` says so in the words every host
  // shows beside the result, and `skipped` what a check says that is not made against another fab's limits. Null when that
  // vendor has none.
  function limitsFor(project, doc, set) {
    const FP = globalThis.WaffleFabPresets;
    if (!FP) return null;
    const profile = doc?.fabProfile?.id && globalThis.WaffleFabProfiles.get(doc.fabProfile.id);
    const id = [doc?.fabPreset?.id, profile?.preset?.id, set?.fabPreset].find(x => x && FP.get(x));
    if (id) return FP.limits(id);
    const vendor = set?.package?.mode === "vendor" ? set.package.vendor : null;
    let n = 2;
    try { n = globalThis.WaffleStackup?.copperLayers(doc, new Map((project.library || []).map(d => [d.id, d]))).length || 2; } catch { n = 2; }
    const p = FP.nearest(doc, n, vendor);
    if (!p) return null;
    const L = FP.limits(p.id), own = fabOf(doc), board = doc.name || "The board";
    if (!vendor && own) L.skipped = noLimits(own);
    if (!vendor) L.instead = own ? "Waffle has no DFM limits for " + own + ", the fab profile of " + (doc.name || "the board") + ". The board was checked against " + p.name + " instead."
      : board + " has no fab profile. The board was checked against " + p.name + ", the nearest for its layer count. Design › Fab profiles… sets one.";
    return L;
  }
  const fabOf = doc => doc?.fabProfile?.name || doc?.fabPreset?.name || null, noLimits = fab => "Waffle has no DFM limits for " + fab + ". Not checked.";
  function releaseGate(project, set, check) {
    set ??= {};
    if (set.gates?.dfm === false) return null;
    // Only a standalone check takes a panel name. A job set stores its panel ID.
    const opts = set.name ? {} : {panel: set.panel};
    const artwork = set.outputs && globalThis.WaffleOutputJobs?.gerberMaskContext(project, set, opts);
    const {sourceBoards, panel} = artwork || Waffle.boardSelection(project, set, globalThis.WafflePanel?.sourceBoards, opts);
    const releasePanels = panel ? [panel] : [];
    const counts = {error: 0, warning: 0}, items = [], names = new Set(), without = new Set();
    let policies;
    for (const board of sourceBoards) {
      const L = limitsFor(project, board, set);
      // (another fab's limits neither pass nor fail a release)
      if (!L || L.instead) { const fab = fabOf(board) || set.package?.vendor; if (fab) without.add(fab); continue; }
      names.add(L.name);
      policies ??= artwork?.settle();
      const r = run(board, null, L, {project, releasePanels, maskPolicies: policies});
      counts.error += r.counts.error;
      counts.warning += r.counts.warning;
      for (const message of r.skippedTraces.concat(r.errors || [])) { counts.error++; items.push({text:message,level:"fail",target:{doc:board.id}}); }
      for (const i of r.issues) items.push(A().units.record({text: [i.title + ": ", i.said?.text || i.text, artwork?.multiple && i.outputs?.size ? " Gerber outputs: " + [...i.outputs].join(", ") + "." : ""],
        level: i.level === "error" ? "fail" : "warn", target: {doc: board.id, id: i.id, at: i.at}}, "text"));
    }
    const none = without.size ? noLimits([...without].join(", ")) : "", label = "Manufacturability (DFM)";
    if (!names.size) return none ? check("dfm", label, "skip", none) : null;
    const presets = [...names].join(", ");
    const summary = counts.error ? counts.error + " DFM error" + (counts.error === 1 ? "" : "s") + (counts.warning ? ", " + counts.warning + " warning" + (counts.warning === 1 ? "" : "s") : "") + " against " + presets + "."
      : counts.warning ? counts.warning + " DFM warning" + (counts.warning === 1 ? "" : "s") + ", no errors (" + presets + ")." : "No DFM problems against " + presets + ".";
    return check("dfm", label, counts.error ? "fail" : counts.warning ? "warn" : "pass", none ? summary + " " + none : summary, items, {action: "dfm-check", label: "Open DFM check"});
  }
  // MCP dfm_check: {document_id, preset?, checks?, limit?}.
  function headless(a, env) {
    const p = env.project(), doc = a.document_id == null ? A().boardSelection(p, {}).board : A().findDocument(p, a.document_id, "pcb");
    if (!doc) throw Error("No board layout " + (a.document_id || "") + ".");
    const FP = globalThis.WaffleFabPresets;
    const L = a.preset ? FP?.limits(a.preset) : limitsFor(p, doc, null);
    if (!L) throw Error(a.preset ? "Unknown fab preset " + a.preset + "." : "No fab preset is loaded.");
    // An empty or unknown selection would check nothing and read as a pass; the DFM dialog always checks all.
    const names = CHECKS.map(c => c.id), bad = (a.checks || []).filter(c => !names.includes(c));
    if (a.checks && (!a.checks.length || bad.length)) throw Error("checks " + (bad.length ? "has no DFM check " + bad.join(", ") : "is empty") +
      ". Leave it out to run every check, or choose from " + names.join(", ") + ".");
    const r = run(doc, null, L, {project: p, checks: a.checks});
    const limit = Math.max(1, Math.min(a.limit || 200, 5000));
    return {document_id: doc.id, preset: L.preset, passed: !r.counts.error && !r.skippedTraces.length && !(r.errors?.length), errors: r.counts.error, warnings: r.counts.warning, by_check: r.byCheck, examined: A().examined([doc], a.checks || names), notes: L.instead ? [L.instead, ...r.notes] : r.notes, ms: r.ms,
      issues: r.issues.slice(0, limit).map(i => ({check: i.check, level: i.level, text: i.text, fix: i.fix, id: i.id, at: i.at})), truncated: r.issues.length > limit};
  }
  return Object.freeze({CHECKS, run, steps, inputs, messages, releaseGate, limitsFor, headless, geometry: Object.freeze({gap, feat, segSeg})});
})();
