"use strict";

// IPC-2581 revision C (default) and revision B export (File → Release…, MCP run_output_job).
//
// Revision C (IPC-2581C, 2020) is the default output revision and adds
// rigid-flex sub-stackups, Zones/StackupRefs, BendAreas, Backdrill Specs,
// Color/FillDesc dictionaries, component heights, and richer BOM attributes.
// Pass {specRevision: "B"} when a legacy board house requires Revision B.
//
// The board geometry comes from WaffleFabOutputs.analyse, the same model the
// Gerber and drill writers plot, so the XML and the Gerbers agree feature for
// feature: every copper, mask and paste flash becomes a Pad, every track and
// stroke a Line or Polyline, every pour and filled region a Contour (with
// Cutouts for holes), and every drill hit a Hole on its span's drill layer.
// The physical stack-up (materials, Dk/Df, thicknesses, rigid-flex substacks)
// comes from WaffleStackup / WaffleRigidFlex, drill layers from the via spans
// the fab model resolves.
//
// Element order and attribute names follow the IPC-2581C/B schema as far as it
// could be reconstructed without the (paid) XSD, cross-checked against the
// element order of KiCad's IPC-2581 exporter. `check()` is a structural
// checker built from that knowledge: well-formedness, required elements and
// attributes, enumerations, child order and every cross-reference. It is not
// a substitute for XSD validation; see CHECK_NOTES.
//
// Coordinates: millimetres (or inches), Y up, from the same origin as the
// fabrication outputs ("auto": the board origin, else the lower-left corner of
// the outline). Angles are counter-clockwise degrees.
globalThis.WaffleIPC2581 = (() => {
  const REVISION = "C", NS = "http://webstds.ipc.org/2581";
  const CHECK_NOTES = Object.freeze([
    "The IPC-2581C/B XSD is not freely available, so the file was not validated against it.",
    "check() enforces the elements, attributes, enumerations, child order and references this writer relies on, reconstructed from IPC-2581C/B and KiCad's exporter.",
    "Optional details whose exact schema spelling is least certain (impedance Spec, PhyNetPoint attributes) are kept to the common subset; impedance Specs are opt-in."
  ]);
  const F = () => globalThis.WaffleFabOutputs || (() => { throw Error("IPC-2581 export needs the fabrication outputs module."); })();

  // ---------------------------------------------------------------- text helpers
  // Most values are numbers or plain names: one test, and the replacements only when needed.
  const ESC_ANY = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff\ud800-\udfff&<>"\t\n\r]/;
  const XML_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;
  function cleanXml(s) {
    let out = String(s ?? "");
    if (!ESC_ANY.test(out)) return out;
    out = out.replace(XML_CTRL, "");
    if (/[\ud800-\udfff]/.test(out)) {
      let clean = "";
      for (let i = 0; i < out.length; i++) {
        const c = out.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = out.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) { clean += out[i] + out[i + 1]; i++; }
        } else if (c < 0xdc00 || c > 0xdfff) clean += out[i];
      }
      out = clean;
    }
    return out;
  }
  const ESC_MAP = {"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "\t": "&#x9;", "\n": "&#xA;", "\r": "&#xD;"};
  const escAll = s => cleanXml(s).replace(/[&<>"\t\n\r]/g, c => ESC_MAP[c]);
  const esc = s => typeof s === "number" ? String(s) : (s = String(s ?? ""), ESC_ANY.test(s) ? escAll(s) : s);
  const trim = (v, d) => {
    const num = +v;
    if (!Number.isFinite(num)) return "0";
    let s = num.toFixed(d);
    if (s.indexOf(".") >= 0) { let e = s.length; while (s.charCodeAt(e - 1) === 48) e--; if (s.charCodeAt(e - 1) === 46) e--; s = s.slice(0, e); }
    return s === "-0" ? "0" : s;
  };
  const norm360 = a => {
    const raw = ((a % 360) + 360) % 360;
    const q = Math.round(raw * 1e4) % 3600000;
    return q / 1e4;
  };
  const attrs = o => {
    let out = "";
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined || v === null || v === "") continue;
      const ev = esc(v);
      if (ev !== "") out += " " + k + "=\"" + ev + "\"";
    }
    return out;
  };
  const tag = (name, o, inner) => inner == null || inner === "" ? "<" + name + attrs(o || {}) + "/>" : "<" + name + attrs(o || {}) + ">" + inner + "</" + name + ">";
  const ident = s => cleanXml(s).replace(/[^\w.\-+]+/g, "_").replace(/^_+|_+$/g, "") || "X";

  // ---------------------------------------------------------------- export
  // build(project, board, options) -> {name, content, stats, warnings, revision, model}
  // options: fabrication options (origin, mask/paste expansion, tentVias, ...)
  //   plus specRevision ("C" default | "B"), units ("mm" | "in"), date (Date),
  //   impedance (bool: opt-in impedance Specs on controlled nets), phyNets (bool, default true).
  function build(project, requested, options = {}) {
    const specRevision = options.specRevision ?? options.ipcRevision ?? REVISION;
    if (specRevision !== "B" && specRevision !== "C") throw Error("Unsupported IPC-2581 revision " + specRevision + ". Choose B or C.");
    const revC = specRevision === "C";
    const FO = F(), model = options.model || FO.analyse(project, requested, options.variant !== undefined ? {variant: options.variant} : undefined), {model: _m, ...rest} = options, o = FO.settle({...rest, units: options.units === "in" ? "in" : "mm"});
    const doc = model.doc, defs = model.defs, warnings = [...FO.warnings(model)];
    const inch = o.units === "in", k = inch ? 1 / 25.4 : 1, dp = inch ? 7 : 6, unitName = inch ? "INCH" : "MILLIMETER";
    const n = v => trim(v * k, dp);
    const posStr = v => { const s = v > 0 ? n(v) : ""; return s && +s > 0 ? s : undefined; };
    const locate = FO.projectCam(FO.originFor(model, o), n);
    const xy = p => { const [x, y] = locate(p); return {x, y}; };
    const stepName = ident(doc.name || "Board"), stats = {pads: 0, lines: 0, contours: 0, holes: 0, components: 0, packages: 0, nets: 0, layers: 0};
    const date = o.date, when = FO.isoDate(date);

    // ---- layers
    const layerName = new Map(), layerDefs = [];
    const addLayer = (key, name, fn, side, extra) => {
      if (layerName.has(key)) return layerName.get(key);
      layerName.set(key, name);
      layerDefs.push({key, name, fn, side, polarity: "POSITIVE", ...extra});
      return name;
    };
    const copperName = key => key === "Top" ? "TOP" : key === "Bottom" ? "BOTTOM" : "INNER_" + (/\d+/.exec(key)?.[0] || key);
    const ST = globalThis.WaffleStackup;
    let stack = null;
    try { stack = model.physicalStack || (ST ? WaffleRigidFlex.builtStack(doc, defs) : null); } catch { stack = null; }
    const stackCopper = stack ? stack.layers.filter(l => l.type === "Signal" || l.type === "Plane") : [];
    const copperType = key => stackCopper.find(l => l.key === key)?.type === "Plane" ? "PLANE" : "SIGNAL";
    const rf = (!model.panel && globalThis.WaffleRigidFlex?.regionsResolved) ? (() => { try { return WaffleRigidFlex.regionsResolved(doc, defs); } catch { return null; } })() : null;
    // Silk, mask and paste follow the copper and dielectric order of the stack.
    addLayer("Silk", "SILKSCREEN_TOP", "SILKSCREEN", "TOP");
    addLayer("Top paste", "SOLDERPASTE_TOP", "SOLDERPASTE", "TOP");
    // A flex board without a solder mask on a side has no mask layer there.
    const bare = model.flex?.coverOpenings || {};
    if (!bare.Top) addLayer("Top mask", "SOLDERMASK_TOP", "SOLDERMASK", "TOP");
    const stackRows = [], subStackups = [];
    let dielectric = 0;
    const ensureSurface = (kind, bottom) => {
      if (kind === "Coverlay") {
        const key = bottom ? "Bottom coverlay" : "Top coverlay";
        const name = bottom ? "COVERLAY_BOTTOM" : "COVERLAY_TOP";
        return addLayer(key, name, revC ? "COATINGNONCOND" : "DIELBASE", bottom ? "BOTTOM" : "TOP");
      }
      if (kind === "Stiffener") {
        const key = bottom ? "Bottom stiffener" : "Top stiffener";
        const name = bottom ? "STIFFENER_BOTTOM" : "STIFFENER_TOP";
        return addLayer(key, name, revC ? "STIFFENER" : "OTHER", bottom ? "BOTTOM" : "TOP");
      }
      if (kind === "Surface Finish") {
        const key = bottom ? "finish:bottom" : "finish:top";
        const name = bottom ? "SURFACE_FINISH_BOTTOM" : "SURFACE_FINISH_TOP";
        return addLayer(key, name, "COATINGCOND", bottom ? "BOTTOM" : "TOP");
      }
      return bottom ? "SOLDERMASK_BOTTOM" : "SOLDERMASK_TOP";
    };
    const mapStackRows = layers => {
      const rows = [];
      let seenCopper = false;
      for (const l of layers) {
        if (l.type === "Signal" || l.type === "Plane") {
          seenCopper = true;
          const name = addLayer(l.key, copperName(l.key), copperType(l.key), l.key === "Top" ? "TOP" : l.key === "Bottom" ? "BOTTOM" : "INTERNAL");
          rows.push({layer: name, l});
        } else if (l.type === "Dielectric" || l.type === "Adhesive") {
          const name = "DIELECTRIC_" + ++dielectric;
          addLayer("dielectric:" + dielectric, name, l.type === "Adhesive" ? "DIELADHV" : l.dielectric === "Prepreg" ? "DIELPREG" : "DIELCORE", "INTERNAL");
          rows.push({layer: name, l});
        } else if (l.type === "Coverlay") {
          rows.push({layer: ensureSurface("Coverlay", seenCopper), l});
        } else if (l.type === "Solder Mask") {
          // A stack row that no region uses still names its layer.
          const face = seenCopper ? "Bottom" : "Top";
          if (bare[face]) addLayer(face + " mask", "SOLDERMASK_" + face.toUpperCase(), "SOLDERMASK", face.toUpperCase());
          rows.push({layer: seenCopper ? "SOLDERMASK_BOTTOM" : "SOLDERMASK_TOP", l});
        } else if (l.type === "Stiffener") {
          rows.push({layer: ensureSurface("Stiffener", seenCopper), l});
        } else if (l.type === "Surface Finish" && revC && !WaffleStackupMaterials.unknownFinish(l)) {
          rows.push({layer: ensureSurface("Surface Finish", seenCopper), l});
        }
      }
      return rows;
    };
    if (stack && stackCopper.length === model.stack.length && stackCopper.every((l, i) => l.key === model.stack[i])) {
      stackRows.push(...mapStackRows(stack.layers));
      const unknown = revC && WaffleStackupMaterials.unknownFinishNote(stack, "IPC-2581");
      if (unknown) warnings.push(unknown);
      if (revC && ST?.substacks && stack.substacks?.length) {
        const subs = ST.substacks(stack);
        const usedStackupNames = new Set(["PRIMARY"]);
        for (const sub of subs.slice(1)) {
          let sName = "STACKUP_" + ident(sub.id).toUpperCase();
          while (usedStackupNames.has(sName)) sName += "_";
          usedStackupNames.add(sName);
          const gName = sName.replace(/^STACKUP_/, "GROUP_");
          subStackups.push({id: sub.id, name: sName, groupName: gName, flex: !!sub.flex, rows: mapStackRows(sub.layers)});
        }
      }
    } else {
      if (stack) warnings.push("The stored layer stack does not match the copper layers plotted; the IPC-2581 stack-up was left out.");
      for (const key of model.stack) addLayer(key, copperName(key), copperType(key), key === "Top" ? "TOP" : key === "Bottom" ? "BOTTOM" : "INTERNAL");
    }
    if (!bare.Bottom) addLayer("Bottom mask", "SOLDERMASK_BOTTOM", "SOLDERMASK", "BOTTOM");
    addLayer("Bottom paste", "SOLDERPASTE_BOTTOM", "SOLDERPASTE", "BOTTOM");
    addLayer("Bottom silk", "SILKSCREEN_BOTTOM", "SILKSCREEN", "BOTTOM");
    // Rigid-flex coverlay, stiffener and region drawings (fab-outputs flex layers).
    for (const L of model.flex?.layers || []) {
      const film = /^(Top|Bottom) (coverlay|stiffener)$/.exec(L.key);
      if (film) ensureSurface(film[2] === "coverlay" ? "Coverlay" : "Stiffener", film[1] === "Bottom");
      else addLayer(L.key, ident(L.key).toUpperCase(), /region/i.test(L.key) ? "DOCUMENT" : "OTHER", "TOP");
    }
    // V-score lines and the mechanical films, as the Gerber job plots them.
    for (const L of FO.gerberLayers(model)) if (L.group === "Mechanical" && L.count && !L.optIn)
      addLayer(L.key, L.fileFunction === "Vcut" ? "V_CUT" : ident(L.key).toUpperCase(), L.fileFunction === "Vcut" ? "V_CUT" : "DOCUMENT", "ALL");
    // IPC separates routed slots from round holes on the same drill span.
    const groups = FO.drillGroups(model).flatMap(g => {
      const slots = g.hits.filter(h => h.endpoints);
      if (!slots.length) return [g];
      return [{...g, hits: g.hits.filter(h => !h.endpoints)}, {...g, hits: slots, slots: true}].filter(row => row.hits.length);
    }), drillLayer = new Map();
    for (const g of groups) {
      const from = copperName(model.stack[g.stated[0]]), to = copperName(model.stack[g.stated[1]]), last = model.stack.length - 1;
      const kind = g.backdrill ? "BACKDRILL" : g.laser ? "LASER" : !g.plated ? "NPTH" : "PTH";
      let name = (g.slots ? "SLOT_" : "DRILL_") + kind + "_" + from + "_" + to + (g.region ? "_" + ident(g.region.name).toUpperCase() : "");
      while (layerDefs.some(l => l.name === name)) name += "_";
      const side = g.span[0] === 0 && g.span[1] === last ? "ALL" : g.span[0] === 0 ? "TOP" : g.span[1] === last ? "BOTTOM" : "INTERNAL";
      layerDefs.push({key: name, name, fn: g.slots ? "ROUT" : "DRILL", side, polarity: "POSITIVE", span: g.backdrill === "bottom" ? [to, from] : [from, to]});
      drillLayer.set(g, name);
    }
    // A part refers to the outer copper of its side. On a side without copper, such as the back of a one-layer flex, it
    // refers to a component layer.
    const partLayer = side => layerName.get(side) ?? (side === "Bottom" ? addLayer("parts:bottom", "COMPONENT_BOTTOM", "COMPONENT_BOTTOM", "BOTTOM") : addLayer("parts:top", "COMPONENT_TOP", "COMPONENT_TOP", "TOP"));
    for (const part of model.parts) partLayer(part.side === "Bottom" ? "Bottom" : "Top");
    if (groups.some(g => g.backdrill)) warnings.push("Back-drills are written as non-plated DRILL layers spanning the removed stub (from the drilled side).");
    stats.layers = layerDefs.length;

    // ---- dictionaries
    const prims = new Map(), lines = new Map();
    let subGridOmitted = 0;
    function prim(g) {
      const w = posStr(g.w), h = posStr(g.h);
      let key, body;
      if (g.shape === "circle") {
        if (!w) return null;
        key = "CIRCLE_" + w; body = tag("Circle", {diameter: w});
      } else if (g.shape === "custom" && g.poly?.length > 2) {
        // Custom polygon pads: a Contour in pad-local coordinates (Y up), rotated by the Pad's Xform.
        const q = g.poly.map(p => ({x: n(p[0]), y: n(-p[1])})).filter((p, i, a) => !i || p.x !== a[i - 1].x || p.y !== a[i - 1].y);
        if (q.length > 1 && q[0].x === q.at(-1).x && q[0].y === q.at(-1).y) q.pop();
        if (q.length >= 3) {
          const text = q.map(p => p.x + "," + p.y).join(";");
          let hash = 2166136261; for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
          key = "CONTOUR_" + q.length + "_" + hash.toString(16);
          body = "<Contour><Polygon>" + tag("PolyBegin", q[0]) + q.slice(1).map(p => tag("PolyStepSegment", p)).join("") + tag("PolyStepSegment", q[0]) + "</Polygon></Contour>";
        } else if (w && h) { key = "RECT_" + w + "x" + h; body = tag("RectCenter", {width: w, height: h}); }
        else return null;
      } else {
        if (!w || !h) return null;
        if (g.shape === "obround") { key = "OVAL_" + w + "x" + h; body = tag("Oval", {width: w, height: h}); }
        else if (g.shape === "ellipse") { key = "ELLIPSE_" + w + "x" + h; body = tag("Ellipse", {width: w, height: h}); }
        else if (g.shape === "roundrect" && g.r > 1e-9) {
          const r = posStr(Math.min(g.r, g.w / 2, g.h / 2));
          if (r) { key = "RECTROUND_" + w + "x" + h + "_" + r; body = tag("RectRound", {width: w, height: h, radius: r, upperRight: "true", upperLeft: "true", lowerRight: "true", lowerLeft: "true"}); }
          else { key = "RECT_" + w + "x" + h; body = tag("RectCenter", {width: w, height: h}); }
        } else if (g.shape === "octagon" && g.t > 1e-9) {
          const t = posStr(Math.min(g.t, g.w / 2, g.h / 2));
          if (t) { key = "RECTCHAM_" + w + "x" + h + "_" + t; body = tag("RectCham", {width: w, height: h, chamfer: t, upperRight: "true", upperLeft: "true", lowerRight: "true", lowerLeft: "true"}); }
          else { key = "RECT_" + w + "x" + h; body = tag("RectCenter", {width: w, height: h}); }
        } else { key = "RECT_" + w + "x" + h; body = tag("RectCenter", {width: w, height: h}); }
      }
      if (!prims.has(key)) prims.set(key, body);
      return key;
    }
    function line(width) {
      const w = posStr(width > 0 ? width : .1);
      if (!w) return null;
      const key = "LINE_" + w;
      if (!lines.has(key)) lines.set(key, tag("LineDesc", {lineEnd: "ROUND", lineWidth: w}));
      return key;
    }
    const lineRef = width => { const id = line(width); return id ? tag("LineDescRef", {id}) : ""; };
    const rotation = a => { const r = norm360(a); return r ? tag("Xform", {rotation: trim(r, 4)}) : ""; };
    const placing = ({item, def, side}) => {
      const r = globalThis.Waffle.pcbMirror.rotation(item, model.defs, def);
      if (side !== "Bottom") return rotation(r);
      const br = norm360(180 - r);
      return tag("Xform", {...(br ? {rotation: trim(br, 4)} : {}), mirror: "true"});
    };

    // ---- geometry
    const poly = (pts, el = "Polygon") => {
      const q = pts.map(xy).filter((p, i, a) => !i || p.x !== a[i - 1].x || p.y !== a[i - 1].y);
      if (q.length > 1 && q[0].x === q.at(-1).x && q[0].y === q.at(-1).y) q.pop();
      if (q.length < 3) return "";
      return "<" + el + ">" + tag("PolyBegin", q[0]) + q.slice(1).map(p => tag("PolyStepSegment", p)).join("") + tag("PolyStepSegment", q[0]) + "</" + el + ">";
    };
    const contour = (outer, holes = []) => { const p = poly(outer); return p ? "<Contour>" + p + holes.map(h => poly(h, "Cutout")).join("") + "</Contour>" : ""; };
    // Revision B stores the absolute outline of a SlotCavity. Two semicircles
    // preserve its end radii and the straight portion uses the Excellon centres.
    function slotOutline([a, b], diameter) {
      const cutter = {kind: "slot", centerline: [{kind: "line", a, b}], diameter};
      const [{outer}] = globalThis.WaffleGeometryMaterial.cutterArea({cutter});
      return tag("Outline", {}, shapeLoop(outer, "Polygon") + tag("LineDesc", {lineEnd: "ROUND", lineWidth: "0"}));
    }
    const feature = body => "<Features>" + tag("Location", {x: "0", y: "0"}) + body + "</Features>";
    function polyline(points, width) {
      const q = points.map(xy).filter((p, i, a) => !i || p.x !== a[i - 1].x || p.y !== a[i - 1].y);
      if (!q.length) return "";
      if (q.length === 1) {
        const id = prim({shape: "circle", w: width, h: width});
        if (!id) { subGridOmitted++; return ""; }
        return "<Pad>" + tag("Location", q[0]) + tag("StandardPrimitiveRef", {id}) + "</Pad>";
      }
      const lr = lineRef(width);
      if (!lr) { subGridOmitted++; return ""; }
      if (q.length === 2) return feature(tag("Line", {startX: q[0].x, startY: q[0].y, endX: q[1].x, endY: q[1].y}, lr));
      return feature("<Polyline>" + tag("PolyBegin", q[0]) + q.slice(1).map(p => tag("PolyStepSegment", p)).join("") + lr + "</Polyline>");
    }
    function arcFeature(g, width) {
      const lr = lineRef(width);
      if (!lr) { subGridOmitted++; return ""; }
      const center = xy(g.c), sweep = A.arcSweep(g);
      const angles = Math.abs(sweep) === 360 ? [g.start, g.start + sweep / 2, g.start + sweep] : [g.start, g.end];
      return angles.slice(1).map((angle, i) => {
        const a = xy(A.arcPoint(g, angles[i])), b = xy(A.arcPoint(g, angle));
        return feature(tag("Arc", {startX:a.x, startY:a.y, endX:b.x, endY:b.y, centerX:center.x, centerY:center.y,
          clockwise:g.ccw ? "false" : "true"}, lr));
      }).join("");
    }
    // A contour planned by WaffleFabOutputs.contourPlan on the output grid. Cutter arcs
    // ({center, radius, start, sweep}) are read in the Board Shape form first.
    const shapeLoop = (c, el) => {
      const segments = c.map(g => g.kind === "arc" && g.sweep != null ? {kind: "arc", c: g.center, r: g.radius, start: g.start, end: g.start + g.sweep, ccw: g.sweep > 0} : g);
      const plan = F().contourPlan(segments, p => { const v = xy(p); return [v.x, v.y]; });
      if (!plan?.ops.length) return "";
      const at = q => ({x: q[0], y: q[1]}), first = at(plan.first);
      const out = ["<" + el + ">", tag("PolyBegin", first)];
      for (const op of plan.ops) out.push(op.kind === "arc" ? tag("PolyStepCurve", {...at(op.q), centerX: op.c[0], centerY: op.c[1], clockwise: String(!op.ccw)}) : tag("PolyStepSegment", at(op.q)));
      const prev = at(plan.ops.at(-1).q), lastKind = plan.ops.at(-1).kind === "arc" ? "curve" : "segment";
      const prevBeforeLast = plan.ops.length > 1 ? at(plan.ops.at(-2).q) : first;
      if (prev.x !== first.x || prev.y !== first.y) {
        const gap = Math.hypot(Number(prev.x) - Number(first.x), Number(prev.y) - Number(first.y));
        if (lastKind === "segment" && gap <= 1e-4) {
          if (prevBeforeLast && prevBeforeLast.x === first.x && prevBeforeLast.y === first.y) out.pop();
          else out[out.length - 1] = tag("PolyStepSegment", first);
        } else out.push(tag("PolyStepSegment", first));
      }
      if (out.length === 2) return "";
      return out.join("") + "</" + el + ">";
    };
    function profile() {
      const shape = model.boardShape;
      if (shape && globalThis.WaffleBoardShape) {
        const p = shapeLoop(shape.contour, "Polygon");
        const islands = WaffleBoardShape.islandNote(shape);
        if (islands) warnings.push(islands);
        if (p) return p + (shape.cutouts || []).map(c => shapeLoop(c, "Cutout")).join("");
      }
      if (model.outline.length) return poly(model.outline);
      const b = model.extents || [0, 0, 1, 1];
      warnings.push("The board has no closed outline; the IPC-2581 profile is the design extents.");
      return poly([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]);
    }

    // ---- packages and components
    const A = globalThis.Waffle, packages = new Map(), pkgNames = new Set(), refNames = new Map();
    const HEIGHT_KEYS = new Set(["HEIGHT", "COMPONENT HEIGHT", "BODY HEIGHT", "MAX HEIGHT", "3D HEIGHT", "PACKAGE HEIGHT"]);
    const HEIGHT_TO_MM = {mm: 1, mil: 0.0254, mils: 0.0254, th: 0.0254, thou: 0.0254, in: 25.4, inch: 25.4, inches: 25.4, "\"": 25.4, um: 0.001, "µm": 0.001, "μm": 0.001, cm: 10};
    const parseHeight = v => {
      if (typeof v === "number") return Number.isFinite(v) && v > 0 && v < 1000 ? v : null;
      if (typeof v !== "string") return null;
      const s = v.trim();
      if (!s) return null;
      let mm = NaN;
      if (A.units?.parse) {
        mm = A.units.parse(s, "mm");
      } else {
        const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|thou|th|inch(?:es)?|in|"|um|µm|μm|cm)?$/i.exec(s);
        if (m) mm = Number(m[1]) * HEIGHT_TO_MM[(m[2] || "mm").toLowerCase()];
      }
      return Number.isFinite(mm) && mm > 0 && mm < 1000 ? Math.round(mm * 1e6) / 1e6 : null;
    };
    const findHeightParam = src => {
      if (!src || typeof src !== "object") return null;
      for (const [k, v] of Object.entries(src)) {
        if (HEIGHT_KEYS.has(String(k).toUpperCase().replace(/[_\s]+/g, " ").trim())) {
          const h = parseHeight(v);
          if (h) return h;
        }
      }
      return null;
    };
    const partHeight = (item, def, params) => {
      for (const v of [item?.height, item?.model3d?.height, item?.model3d?.size?.[2]]) { const h = parseHeight(v); if (h) return h; }
      const defH = [def?.height, def?.model3d?.size?.[2], def?.footprint?.height].map(parseHeight).find(Boolean) ?? null;
      const paramH = params != null ? findHeightParam(params) : (item ? findHeightParam(item.parameters) : null);
      const defParamH = findHeightParam(def?.parameters);
      if (paramH && (paramH !== defParamH || defH == null)) return paramH;
      if (defH != null) return defH;
      if (params != null) return paramH || findHeightParam(def?.footprint?.parameters);
      for (const src of [item?.parameters, def?.parameters, def?.footprint?.parameters]) {
        const h = findHeightParam(src);
        if (h) return h;
      }
      return null;
    };
    const RL = globalThis.WaffleResolvedLand, pkgFast = new Map();
    function packageOf(part) {
      // A part's mirror flag reflects its footprint (pcb-appearance.js); the reflected footprint is its own package.
      // A package is the footprint as its library draws it: a bottom part's Xform turns it and then mirrors it.
      const M = A.pcbMirror, mirror = part.item.mirror === true, bottom = part.side === "Bottom";
      const baseId = M.original(part.def, model.defs).id;
      const canFast = part.fp === part.def.footprint && !(part.fp.pads || []).some(p => p.drill > 0 && p.plated === undefined && !p.number);
      const fastKey = canFast ? part.def.id + "\0" + (part.fp.name || "") + "\0" + (bottom ? "B" : "T") + (mirror ? "/m" : "") : null;
      if (fastKey && pkgFast.has(fastKey)) return pkgFast.get(fastKey);
      const fp = M.placed(part.item, M.drawing(part.fp, part.def, model.defs, bottom)).footprint;
      const pins = [], seen = new Set(), pinFor = new Map(), pinsByRawId = new Map(), pinByPadIdx = new Map(), pts = [];
      for (let pi = 0; pi < (fp.pads || []).length; pi++) {
        const p = fp.pads[pi], srcPad = part.fp.pads?.[pi] || p;
        if (!FO.isElectricalPad(model, srcPad, part.item)) continue;
        const w = p.w || p.diameter, h = p.h || p.diameter;
        if (!(w > 0 && h > 0)) continue;
        const rawId = p.number == null ? "" : String(p.number);
        const pinLayer = p.layer && p.layer !== "Multi" ? p.layer : "Top";
        const resolved = RL?.geometry?.(p, pinLayer, model.stack) || RL?.fromSource?.(p, p);
        const g = resolved ? {...resolved, angle: 0} : FO.padGeom(FO.padShape(p.shape, w, h) || "rect", w, h, 0, p);
        const primId = prim(g);
        if (!primId) { subGridOmitted++; continue; }
        let num = cleanXml(rawId) || "UNNUMBERED";
        while (seen.has(num)) num += "'";
        seen.add(num);
        if (!pinFor.has(rawId)) pinFor.set(rawId, num);
        let list = pinsByRawId.get(rawId);
        if (!list) pinsByRawId.set(rawId, list = []);
        list.push(num);
        pinByPadIdx.set(pi, {rawId, num});
        const padAngle = resolved?.angle ?? p.angle ?? 0, px = resolved?.x ?? p.x, py = resolved?.y ?? p.y;
        pins.push({number: num, at: [px, -py], angle: -padAngle, prim: primId, thru: p.drill > 0});
        if (g.shape === "custom" && g.poly?.length > 2) {
          for (const v of g.poly) { const rv = A.rotate(v, padAngle); pts.push([px + rv[0], py + rv[1]]); }
        } else {
          pts.push([px - g.w / 2, py - g.h / 2], [px + g.w / 2, py + g.h / 2]);
        }
      }
      for (const s of fp.shapes || []) {
        if (s.kind === "circle" && s.r > 0) pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]);
        else for (const q of s.points || []) pts.push(q);
      }
      const b = pts.length ? A.bounds(pts) : [-.5, -.5, .5, .5];
      const local = p => ({x: n(p[0]), y: n(p[1])});
      let [x0, y0, x1, y1] = b;
      const padHalf = inch ? 0.0254 : 0.01;
      if (n(x0) === n(x1)) { const cx = (x0 + x1) / 2; x0 = cx - padHalf; x1 = cx + padHalf; }
      if (n(-y1) === n(-y0)) { const cy = (y0 + y1) / 2; y0 = cy - padHalf; y1 = cy + padHalf; }
      const outline = [[x0, -y1], [x1, -y1], [x1, -y0], [x0, -y0]].map(local);
      const outlineXML = "<Polygon>" + tag("PolyBegin", outline[0]) + outline.slice(1).map(p => tag("PolyStepSegment", p)).join("") + tag("PolyStepSegment", outline[0]) + "</Polygon>";
      const sig = baseId + "\0" + (part.fp.name || "") + (mirror ? "/mirror" : "") + "\0" + outlineXML + "\0" +
        pins.map(q => q.number + "@" + n(q.at[0]) + "," + n(q.at[1]) + "," + trim(norm360(q.angle), 4) + "," + q.prim + "," + (q.thru ? 1 : 0)).join("|");
      let pkg = packages.get(sig);
      if (!pkg) {
        let name = ident(fp.name || part.def.footprintName || part.def.name || part.def.id) + (mirror ? "_MIRRORED" : "");
        while (pkgNames.has(name)) name += "_" + (pkgNames.size + 1);
        pkgNames.add(name);
        pkg = {name, pins, pinFor, pinsByRawId, pinByPadIdx, thru: pins.some(p => p.thru), pinOne: pins[0]?.number, height: partHeight(null, part.def), outline: outlineXML, local};
        packages.set(sig, pkg);
      }
      if (fastKey) pkgFast.set(fastKey, pkg);
      return pkg;
    }
    const readParams = globalThis.WaffleVariants?.appliedParameters(model.project, model.defs) || A.partParameters?.parameters;
    const readDesc = globalThis.WaffleVariants?.appliedDescription?.(model.project, model.defs);
    const fieldOf = A.partParameters?.fieldOf;
    const comps = [], bomOemByKey = new Map(), usedOems = new Set();
    for (const part of model.parts) {
      const pkg = packageOf(part);
      let ref = cleanXml(part.item.ref || "").trim() || "UNNAMED";
      if (refNames.has(ref)) { let i = 2; while (refNames.has(ref + "_" + i)) i++; warnings.push("Duplicate designator " + ref + " was renamed " + ref + "_" + i + " in IPC-2581."); ref += "_" + i; }
      refNames.set(ref, part);
      const value = cleanXml(part.item.value ?? part.def.parameters?.Value ?? "").trim();
      const params = readParams ? readParams(part.item, part.def) : null;
      const fields = params && fieldOf ? fieldOf(params) : {};
      const mpn = cleanXml(fields.mpn || "").trim();
      const manufacturer = cleanXml(fields.manufacturer || "").trim();
      const description = cleanXml(readDesc?.(part.item, params) || params?.DESCRIPTION || part.def.description || "").trim();
      const height = partHeight(part.item, part.def, params);
      const bomKey = JSON.stringify(revC ? [pkg.name, value, mpn, manufacturer] : [pkg.name, value, mpn]);
      let oem = bomOemByKey.get(bomKey);
      if (!oem) {
        const base = ident([pkg.name, value, mpn, revC ? manufacturer : ""].filter(Boolean).join("_"));
        oem = base;
        let idx = 2;
        while (usedOems.has(oem)) oem = base + "_" + idx++;
        usedOems.add(oem);
        bomOemByKey.set(bomKey, oem);
      }
      comps.push({part, ref, pkg, value, mpn, manufacturer, description, height, oem, dnp: !!model.dnp?.has(part.item)});
    }
    stats.components = comps.length; stats.packages = packages.size;

    // ---- nets (clean XML 1.0 control chars before dedup; preserve clean native names)
    const rawNetSet = new Set();
    const collectRawNet = v => { if (v != null && v !== "") rawNetSet.add(String(v)); };
    for (const c of comps) {
      const it = c.part.item;
      for (const p of c.part.fp.pads || []) {
        if (!FO.isElectricalPad(model, p, it)) continue;
        const rawId = p.number == null ? "" : String(p.number);
        collectRawNet(it.pinNets?.[rawId] ?? p.net);
      }
    }
    for (const L of layerDefs) for (const f of model.layers.get(L.key) || []) collectRawNet(f.net);
    for (const g of groups) for (const h of g.hits) collectRawNet(h.net);
    const netMap = new Map(), usedCleanNets = new Set();
    for (const raw of rawNetSet) {
      const cleaned = cleanXml(raw);
      if (cleaned && cleaned === raw) { netMap.set(raw, cleaned); usedCleanNets.add(cleaned); }
    }
    for (const raw of [...rawNetSet].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
      if (netMap.has(raw)) continue;
      const cleaned = cleanXml(raw);
      if (!cleaned) { netMap.set(raw, ""); continue; }
      let name = cleaned, k = 2;
      while (usedCleanNets.has(name)) name = cleaned + "_" + k++;
      usedCleanNets.add(name);
      netMap.set(raw, name);
      if (name !== cleaned) warnings.push("Net name containing XML control characters collided with " + cleaned + " and was renamed " + name + " in IPC-2581.");
    }
    const netNameOf = raw => raw == null || raw === "" ? "" : (netMap.has(String(raw)) ? netMap.get(String(raw)) : cleanXml(raw));

    const logical = new Map();
    const ensureLogicalNet = net => { if (net && !logical.has(net)) logical.set(net, []); };
    // Map each component pad by deterministic (instance, partId, padIndex) and fallback (rawRef, trimmedRawPin, worldPos, layer).
    const posTag = p => Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4);
    const padIdentityKey = (inst, partId, padIndex) => partId != null && padIndex != null ? (inst == null ? "" : String(inst) + "\0") + String(partId) + "\0" + String(padIndex) : null;
    const padByIdentity = new Map(), padByLayer = new Map(), padByPos = new Map();
    const pushMap = (map, key, val) => { let list = map.get(key); if (!list) map.set(key, list = []); list.push(val); };
    for (const c of comps) {
      const it = c.part.item, rawRef = it.ref ?? "", occ = new Map(), pinSeen = new Set();
      for (let pi = 0; pi < (c.part.fp.pads || []).length; pi++) {
        const p = c.part.fp.pads[pi];
        if (!FO.isElectricalPad(model, p, it)) continue;
        const w = p.w || p.diameter, h = p.h || p.diameter;
        if (!(w > 0 && h > 0)) continue;
        const rawId = p.number == null ? "" : String(p.number);
        const byIdx = c.pkg.pinByPadIdx.get(pi);
        const idx = occ.get(rawId) || 0;
        occ.set(rawId, idx + 1);
        const pin = byIdx && byIdx.rawId === rawId ? byIdx.num : (c.pkg.pinsByRawId.get(rawId)?.[idx] ?? c.pkg.pinFor.get(rawId));
        if (!pin) continue;
        const net = netNameOf(it.pinNets?.[rawId] ?? p.net);
        if (net && !pinSeen.has(net + "\0" + pin)) {
          pinSeen.add(net + "\0" + pin);
          ensureLogicalNet(net);
          logical.get(net).push({componentRef: c.ref, pin});
        }
        const trimmedPin = rawId.trim(), entry = {comp: c, pin, net};
        const idKey = padIdentityKey(c.part.instance, it.id, pi);
        if (idKey) padByIdentity.set(idKey, entry);
        const layer = globalThis.WaffleLayers?.padLayer?.(it, p) || "Top";
        const padLayers = layer === "Multi" ? model.stack : [layer];
        const baseAt = A.world([p.x, p.y], it);
        pushMap(padByPos, rawRef + "\0" + trimmedPin + "\0" + posTag(baseAt), entry);
        for (const l of padLayers) {
          const land = RL?.film?.(p, l, model.stack) || RL?.geometry?.(p, l, model.stack);
          const at = land && RL?.place ? RL.place(land, it).at : baseAt;
          const pt = posTag(at);
          pushMap(padByLayer, rawRef + "\0" + trimmedPin + "\0" + l + "\0" + pt, entry);
          if (pt !== posTag(baseAt)) pushMap(padByPos, rawRef + "\0" + trimmedPin + "\0" + pt, entry);
        }
      }
    }
    const resolvePadPin = (f, layerKey, net) => {
      if (f.use !== "pad" || f.thermalVia) return null;
      const idKey = padIdentityKey(f.instance, f.partId, f.padIndex);
      if (idKey && padByIdentity.has(idKey)) return padByIdentity.get(idKey);
      const rawRef = f.ref ?? "", rawPin = f.pin == null ? "" : String(f.pin), pt = posTag(f.at);
      const list = padByLayer.get(rawRef + "\0" + rawPin + "\0" + layerKey + "\0" + pt) || padByPos.get(rawRef + "\0" + rawPin + "\0" + pt);
      if (!list?.length) return null;
      if (list.length === 1) return list[0];
      return list.find(e => e.net === net) || list[0];
    };

    // ---- impedance specs (opt-in)
    const specs = [], impedance = new Map();
    let zOf = () => null;
    if (options.impedance && globalThis.WaffleRules?.resolver) {
      try {
        const resolve = WaffleRules.resolver(doc, {project});
        zOf = (net, layer) => { try { return resolve("width", {net: model.boardNets?.get(net) ?? net, layer})?.impedance || null; } catch { return null; } };
      } catch { warnings.push("Design rules could not be read; impedance Specs were left out."); }
    }
    const impedanceSpec = (z, width) => {
      const name = "IMPEDANCE_" + ident(z.profile) + "_" + trim(z.target ?? z.z, 2) + "_" + n(width);
      if (!impedance.has(name)) {
        const tol = Number.isFinite(z.tolerance) ? {tolPlus: trim(z.tolerance, 3), tolMinus: trim(z.tolerance, 3), tolPercent: "true"} : {};
        impedance.set(name, tag("Spec", {name}, tag("Impedance", {type: "IMPEDANCE"}, tag("Property", {value: trim(z.target ?? z.z, 3), ...tol})) +
          tag("Impedance", {type: "LINEWIDTH"}, tag("Property", {value: n(width)}))));
      }
      return name;
    };

    const stiffeners = new Map();
    const stiffenerSpec = s => {
      const sName = cleanXml(s.name || "").trim() || "Stiffener";
      const sMat = cleanXml(s.material || "").trim();
      const base = "STIFFENER_" + ident(sName).toUpperCase(), body = tag("General", {type: "OTHER"}, tag("Property", {text: "STIFFENER_NAME=" + sName})) +
        (sMat ? tag("General", {type: "MATERIAL"}, tag("Property", {text: sMat})) : "") + tag("General", {type: "OTHER"}, tag("Property", {text: "STIFFENER_THICKNESS_MM=" + trim(s.thickness, 4)}));
      let name = base;
      for (let i = 2; stiffeners.has(name) && stiffeners.get(name) !== body; i++) name = base + "_" + i;
      stiffeners.set(name, body);
      return name;
    };

    // ---- layer features
    const featureXML = [], phy = new Map();
    const isVia = f => f.use === "via" || Boolean(f.thermalVia);
    // A net point is exposed where the solder mask film exposes its centre, or the coverlay has an opening.
    const exposed = {Top: FO.exposedAt(model, "Top"), Bottom: FO.exposedAt(model, "Bottom")};
    const maskFor = face => options.phyNets !== false && layerDefs.some(l => l.key === face + " mask") ? FO.maskIndex(model, face + " mask", o) : null;
    const mask = {Top: maskFor("Top"), Bottom: maskFor("Bottom")};
    // The faces of the board a land shows on: that of Top or Bottom, and for an inner layer those where it is the outer one of
    // the region its hole lies in, or of the whole stack.
    const regions = WaffleLayers.regionsOf(doc), holeKey = f => f.sourceId + "\0" + (f.instance ?? ""), centres = new Map(regions && model.drills.map(h => [holeKey(h), h.at]));
    const facesOf = (key, f) => {
      if (key === "Top" || key === "Bottom") return [key];
      const copper = regions?.regionAt(centres.get(holeKey(f)) ?? f.at)?.copper ?? model.stack;
      return [...(copper[0] === key ? ["Top"] : []), ...(copper.at(-1) === key ? ["Bottom"] : [])];
    };
    const useOf = f => isVia(f) ? "VIA" : f.use === "pad" ? "TERMINATION" : null;
    for (const L of layerDefs) {
      if (L.fn === "DRILL" || L.fn === "ROUT") continue;
      const list = model.layers.get(L.key);
      if (!list?.length) continue;
      const cu = model.stack.includes(L.key), sets = new Map(), order = [];
      const signed = list.some(f => f.polarity === "clear");
      const rank = key => key.startsWith("pour|") ? 0 : key === "clear" ? 1 : 2;
      let index = 0;
      const set = (key, a) => {
        if (signed && rank(key) === 2) key += "|" + index;
        if (!sets.has(key)) { sets.set(key, {a, pads: [], features: [], specs: new Set()}); order.push(key); }
        return sets.get(key);
      };
      for (const f of list) {
        index++;
        const before = options.plottedFeature ? stats.pads + stats.contours + stats.lines : 0;
        const clear = f.polarity === "clear", net = cu && !clear ? netNameOf(f.net) : "";
        const artwork = () => { ensureLogicalNet(net); return set("art|" + net, clear ? {polarity: "NEGATIVE"} : {net: net || undefined}); };
        if (f.t === "flash") {
          const g = FO.plotPad(f, o);
          const id = g ? prim({...g, angle: 0}) : null;
          if (!id) { if (g) subGridOmitted++; options.plottedFeature?.(f, false, L.key); continue; }
          ensureLogicalNet(net);
          const at = xy(f.at), use = cu ? useOf(f) : null;
          const resolvedPin = cu ? resolvePadPin(f, L.key, net) : null;
          const pinRef = resolvedPin ? tag("PinRef", {componentRef: resolvedPin.comp.ref, pin: resolvedPin.pin}) : "";
          set("pad|" + net + "|" + use, clear ? {polarity: "NEGATIVE"} : {net: net || undefined, padUsage: use || undefined}).pads.push("<Pad>" + rotation(-g.angle) + tag("Location", at) + tag("StandardPrimitiveRef", {id}) + pinRef + "</Pad>");
          stats.pads++;
          const faces = cu && net && options.phyNets !== false ? facesOf(L.key, f) : [];
          if (faces.length) {
            if (!phy.has(net)) phy.set(net, []);
            const via = isVia(f), open = faces.some(face => Boolean(mask[face]?.isOpen([f.at], f)) || exposed[face](f.at));
            phy.get(net).push(tag("PhyNetPoint", {x: at.x, y: at.y, layerRef: L.name, netNode: via ? "MIDDLE" : "END", exposure: open ? "EXPOSED" : "COVERED", via: via ? "true" : undefined},
              tag("StandardPrimitiveRef", {id})));
          }
        } else if (f.t === "clear") {
          const id = prim({shape: "circle", w: f.d, h: f.d});
          if (id) set("clear", {polarity: "NEGATIVE"}).pads.push("<Pad>" + tag("Location", xy(f.at)) + tag("StandardPrimitiveRef", {id}) + "</Pad>");
          else subGridOmitted++;
        } else if (f.t === "pour") {
          // True-arc rings as curves, as the Gerber and ODB++ writers do; the rest as polygons.
          const rings = globalThis.WafflePCBPours.contourSegments(f, f.rings).map((ring, i) => {
            const el = i ? "Cutout" : "Polygon";
            return ring.some(g => g.kind === "arc") ? shapeLoop(ring, el) : poly(ring.map(g => g.a), el);
          });
          const c = rings[0] ? "<Contour>" + rings.join("") + "</Contour>" : "";
          if (c) { ensureLogicalNet(net); set("pour|" + net, {net: net || undefined, geometry: "POUR"}).features.push(feature(c)); stats.contours++; }
        } else if (f.t === "region") {
          const p = f.contour ? shapeLoop(f.contour, "Polygon") : "";
          const c = f.contour ? (p ? "<Contour>" + p + (f.holeContours ? f.holeContours.map(h => shapeLoop(h, "Cutout")) : (f.holes || []).map(h => poly(h, "Cutout"))).join("") + "</Contour>" : "") : contour(f.points, f.holes);
          if (c) {
            const s = f.stiffener ? set("stiffener|" + index, {}) : artwork();
            if (f.stiffener) s.specs.add(stiffenerSpec(f.stiffener));
            s.features.push(feature(c)); stats.contours++;
          }
        } else if (f.t === "stroke") {
          const body = f.arc ? arcFeature(f.arc, f.width) : polyline(f.points, f.width);
          if (!body) { options.plottedFeature?.(f, false, L.key); continue; }
          const s = artwork();
          if (body.startsWith("<Pad>")) { s.pads.push(body); stats.pads++; } else { s.features.push(body); stats.lines++; }
          if (cu && net) { const z = zOf(f.net || net, L.key); if (z) s.specs.add(impedanceSpec(z, f.width)); }
        } else if (f.t === "circle") {
          const body = arcFeature({c:f.c, r:f.r, start:0, end:360, ccw:true}, f.width);
          if (body) { artwork().features.push(body); stats.lines++; }
        }
        options.plottedFeature?.(f, f.t === "clear" || stats.pads + stats.contours + stats.lines > before, L.key);
      }
      // Pours and plane knockouts precede authored film. Signed artwork stays in draw order.
      const body = order.sort((a, b) => rank(a) - rank(b)).map(key => {
        const s = sets.get(key);
        return tag("Set", s.a, s.pads.join("") + [...s.specs].map(id => tag("SpecRef", {id})).join("") + s.features.join(""));
      }).join("");
      if (body) featureXML.push(tag("LayerFeature", {layerRef: L.name}, body));
    }
    let hole = 0;
    const backdrillSpecs = new Map();
    for (const g of groups) {
      const byNet = new Map();
      for (const h of g.hits) {
        const diam = posStr(h.d);
        if (!diam) {
          subGridOmitted++;
          options.plottedFeature?.(h, false, drillLayer.get(g));
          continue;
        }
        const net = netNameOf(h.net), status = g.backdrill || !g.plated ? "NONPLATED" : h.via || h.thermalVia ? "VIA" : "PLATED";
        ensureLogicalNet(net);
        const stub = revC && g.backdrill && Number.isFinite(h.stub) ? n(h.stub) : "";
        const key = net + "|" + status + (stub ? "|" + stub : "");
        if (!byNet.has(key)) byNet.set(key, {net, stub, holes: []});
        const name = "H" + ++hole, finish = {platingStatus: status, plusTol: "0", minusTol: "0"};
        byNet.get(key).holes.push(h.endpoints ? tag("SlotCavity", {name, ...finish}, slotOutline(h.endpoints, h.d))
          : tag("Hole", {name, diameter: diam, ...finish, ...xy(h.at)}));
        stats.holes++;
        options.plottedFeature?.(h, true, drillLayer.get(g));
      }
      const body = [...byNet.values()].filter(s => s.holes.length).map(s => {
        let specTag = "";
        if (s.stub) {
          const id = "SPEC_BACKDRILL_" + ident(drillLayer.get(g)) + "_" + ident(s.stub);
          if (!backdrillSpecs.has(id)) {
            backdrillSpecs.set(id, tag("Spec", {name: id}, tag("Backdrill", {type: "MAX_STUB"}, tag("Property", {value: s.stub}))));
          }
          specTag = tag("SpecRef", {id});
        }
        return tag("Set", {net: s.net || undefined}, s.holes.join("") + specTag);
      }).join("");
      if (body) featureXML.push(tag("LayerFeature", {layerRef: drillLayer.get(g)}, body));
    }
    stats.nets = logical.size;
    if (subGridOmitted) warnings.push(subGridOmitted + " feature" + (subGridOmitted === 1 ? " was" : "s were") + " omitted from IPC-2581 because a dimension rounded to zero in " + o.units + ".");

    // ---- rigid-flex zones and bend areas (Rev C)
    const zoneXML = [], bendXML = [];
    if (revC && rf && rf.flexBoard) {
      const stackupNameById = new Map([["main", "PRIMARY"], ...subStackups.map(s => /** @type {[string, string]} */ ([s.id, s.name]))]);
      const hasPrimary = stackRows.length > 0;
      const usedZoneNames = new Set(), usedBendNames = new Set();
      const uniqueLabel = (set, raw, fallback) => {
        const base = cleanXml(raw || "").trim() || fallback;
        let name = base, idx = 2;
        while (set.has(name)) name = base + "_" + idx++;
        set.add(name);
        return name;
      };
      if (hasPrimary) {
        for (const reg of rf.regions) {
          const sName = stackupNameById.get(reg.stack) || "PRIMARY";
          const p = poly(reg.points);
          if (p) zoneXML.push(tag("Zone", {name: uniqueLabel(usedZoneNames, reg.name, "Zone"), type: reg.flex ? "FLEX" : "RIGID"}, tag("StackupRef", {name: sName}) + p));
        }
      }
      for (const b of rf.bends) {
        const a = xy(b.a), bp = xy(b.b);
        const zPoly = b.width > 1e-6 && b.zone?.length >= 3 ? poly(b.zone) : "";
        const axisLine = tag("Line", {startX: a.x, startY: a.y, endX: bp.x, endY: bp.y}, lineRef(.15));
        bendXML.push(tag("BendArea", {
          name: uniqueLabel(usedBendNames, b.name, "Bend"),
          bendAngle: trim(b.angle, 4),
          innerRadius: posStr(b.radius),
          bendWidth: n(b.width),
          dynamic: b.dynamic ? "true" : "false",
          sequenceNumber: Number.isInteger(b.order) && b.order >= 1 ? String(b.order) : undefined
        }, zPoly + axisLine));
      }
    }

    // ---- stack-up specs
    const specRef = new Map(), specNames = new Set();
    const registerStackSpecs = rows => {
      for (const row of rows) {
        const l = row.l;
        const parts = [];
        if (Number.isFinite(l.dk)) parts.push(tag("Dielectric", {type: "DIELECTRIC_CONSTANT"}, tag("Property", {value: trim(l.dk, 4)})));
        if (Number.isFinite(l.df)) parts.push(tag("Dielectric", {type: "LOSS_TANGENT"}, tag("Property", {value: trim(l.df, 5)})));
        const glassStyle = cleanXml(l.glassStyle || "").trim();
        if (glassStyle) parts.push(tag("Dielectric", {type: "GLASS_STYLE"}, tag("Property", {text: glassStyle})));
        if (Number.isFinite(l.resinPct)) parts.push(tag("Dielectric", {type: "RESIN_CONTENT"}, tag("Property", {value: trim(l.resinPct, 2)})));
        const material = cleanXml(l.material || "").trim();
        if (material) parts.push(tag("General", {type: "MATERIAL"}, tag("Property", {text: material})));
        if (l.roughness) {
          const model = String(l.roughness.model || "hammerstad").toUpperCase();
          if (Number.isFinite(l.roughness.rq)) parts.push(tag("General", {type: "OTHER"}, tag("Property", {text: "COPPER_ROUGHNESS_" + model + "_RQ_UM=" + trim(l.roughness.rq, 3)})));
          if (model === "HURAY") {
            const rUm = l.roughness.hurayRadius ?? l.roughness.radius;
            if (Number.isFinite(rUm)) parts.push(tag("General", {type: "OTHER"}, tag("Property", {text: "COPPER_ROUGHNESS_HURAY_RADIUS_UM=" + trim(rUm, 4)})));
            if (Number.isFinite(l.roughness.sr)) parts.push(tag("General", {type: "OTHER"}, tag("Property", {text: "COPPER_ROUGHNESS_HURAY_SR=" + trim(l.roughness.sr, 3)})));
          }
        }
        if (!parts.length) continue;
        const key = row.layer + "|" + parts.join("");
        if (!specRef.has(key)) {
          let name = "SPEC_" + row.layer;
          let idx = 2;
          while (specNames.has(name)) name = "SPEC_" + row.layer + "_" + idx++;
          specNames.add(name);
          specs.push(tag("Spec", {name}, parts.join("")));
          specRef.set(key, name);
        }
        row.specId = specRef.get(key);
      }
    };
    registerStackSpecs(stackRows);
    for (const sub of subStackups) registerStackSpecs(sub.rows);
    specs.push(...backdrillSpecs.values(), ...impedance.values(), ...[...stiffeners].map(([name, body]) => tag("Spec", {name}, body)));

    // ---- assemble
    const out = [];
    out.push("<?xml version=\"1.0\" encoding=\"UTF-8\"?>");
    out.push("<IPC-2581 revision=\"" + specRevision + "\" xmlns=\"" + NS + "\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">");
    const bomName = stepName + "_BOM";
    const dictColor = revC ? tag("DictionaryColor", {},
      tag("EntryColor", {id: "COLOR_COPPER"}, tag("Color", {r: "184", g: "115", b: "51"})) +
      tag("EntryColor", {id: "COLOR_SOLDERMASK"}, tag("Color", {r: "20", g: "100", b: "40"})) +
      tag("EntryColor", {id: "COLOR_SILKSCREEN"}, tag("Color", {r: "240", g: "240", b: "240"}))) : "";
    const dictFill = revC ? tag("DictionaryFillDesc", {units: unitName},
      tag("EntryFillDesc", {id: "FILL_SOLID"}, tag("FillDesc", {fillProperty: "FILL"}))) : "";
    out.push("<Content roleRef=\"Owner\">" + tag("FunctionMode", {mode: "ASSEMBLY", level: "3"}) + tag("StepRef", {name: stepName}) +
      layerDefs.map(l => tag("LayerRef", {name: l.name})).join("") + (comps.length ? tag("BomRef", {name: bomName}) : "") +
      dictColor +
      (lines.size ? tag("DictionaryLineDesc", {units: unitName}, [...lines].sort().map(([id, b]) => tag("EntryLineDesc", {id}, b)).join("")) : "") +
      dictFill +
      (prims.size ? tag("DictionaryStandard", {units: unitName}, [...prims].sort().map(([id, b]) => tag("EntryStandard", {id}, b)).join("")) : "") + "</Content>");
    out.push("<LogisticHeader>" + tag("Role", {id: "Owner", roleFunction: "SENDER"}) + tag("Enterprise", {id: "Waffle", code: "NONE"}) +
      tag("Person", {name: "Waffle", enterpriseRef: "Waffle", roleRef: "Owner"}) + "</LogisticHeader>");
    out.push(tag("HistoryRecord", {number: "1", origination: when, software: "Waffle " + FO.VERSION, lastChange: when},
      tag("FileRevision", {fileRevisionId: "1", comment: cleanXml(options.comment || "").trim() || "Generated by Waffle", label: cleanXml(options.revision || "").trim() || undefined},
        tag("SoftwarePackage", {name: "Waffle", revision: FO.VERSION, vendor: "Waffle"}, tag("Certification", {certificationStatus: "SELFTEST"})))));
    if (comps.length) {
      const items = new Map();
      for (const c of comps) { if (!items.has(c.oem)) items.set(c.oem, []); items.get(c.oem).push(c); }
      const bomTextuals = c => {
        const list = [];
        if (c.value) list.push(tag("Textual", {definitionSource: "Waffle", textualCharacteristicName: "Value", textualCharacteristicValue: c.value}));
        if (revC) {
          if (c.mpn) list.push(tag("Textual", {definitionSource: "Waffle", textualCharacteristicName: "MPN", textualCharacteristicValue: c.mpn}));
          if (c.manufacturer) list.push(tag("Textual", {definitionSource: "Waffle", textualCharacteristicName: "Manufacturer", textualCharacteristicValue: c.manufacturer}));
          if (c.description) list.push(tag("Textual", {definitionSource: "Waffle", textualCharacteristicName: "Description", textualCharacteristicValue: c.description}));
        }
        return list.join("");
      };
      out.push("<Bom name=\"" + esc(bomName) + "\">" + tag("BomHeader", {assembly: stepName, revision: cleanXml(options.revision || "").trim() || "1"}, tag("StepRef", {name: stepName})) +
        [...items].map(([oem, list]) => tag("BomItem", {OEMDesignNumberRef: oem, quantity: String(list.filter(c => !c.dnp).length), pinCount: String(list[0].pkg.pins.length), category: list[0].pkg.pins.length ? "ELECTRICAL" : "MECHANICAL"},
          list.map(c => tag("RefDes", {name: c.ref, packageRef: c.pkg.name, populate: c.dnp ? "false" : "true", layerRef: partLayer(c.part.side === "Bottom" ? "Bottom" : "Top")})).join("") +
          tag("Characteristics", {category: list[0].pkg.pins.length ? "ELECTRICAL" : "MECHANICAL"}, bomTextuals(list[0])))).join("") + "</Bom>");
    }
    out.push("<Ecad name=\"" + esc(stepName) + "\">");
    out.push(tag("CadHeader", {units: unitName}, specs.join("")));
    out.push("<CadData>");
    for (const l of layerDefs) out.push(tag("Layer", {name: l.name, layerFunction: l.fn, side: l.side, polarity: l.polarity}, l.span ? tag("Span", {fromLayer: l.span[0], toLayer: l.span[1]}) : ""));
    const emitStackup = (name, groupName, rows) => {
      if (!rows.length) return;
      const total = rows.reduce((s, r) => s + (r.l.thickness || 0), 0);
      out.push(tag("Stackup", {name, overallThickness: n(total), tolPlus: "0", tolMinus: "0", whereMeasured: "MASK"},
        tag("StackupGroup", {name: groupName, thickness: n(total), tolPlus: "0", tolMinus: "0"},
          rows.map((r, i) => tag("StackupLayer", {layerOrGroupRef: r.layer, thickness: n(r.l.thickness || 0), tolPlus: "0", tolMinus: "0", sequence: String(i + 1)},
            r.specId ? tag("SpecRef", {id: r.specId}) : "")).join(""))));
    };
    emitStackup("PRIMARY", "PRIMARY_GROUP", stackRows);
    for (const sub of subStackups) emitStackup(sub.name, sub.groupName, sub.rows);
    out.push("<Step name=\"" + esc(stepName) + "\">" + tag("Datum", {x: "0", y: "0"}) + "<Profile>" + profile() + "</Profile>");
    out.push(...zoneXML, ...bendXML);
    for (const p of packages.values()) {
      out.push(tag("Package", {name: p.name, type: "OTHER", pinOne: p.pinOne, pinOneOrientation: "OTHER", height: revC ? posStr(p.height) : undefined},
        "<Outline>" + p.outline + tag("LineDesc", {lineEnd: "ROUND", lineWidth: n(.1)}) + "</Outline>" +
        p.pins.map(q => tag("Pin", {number: q.number, type: q.thru ? "THRU" : "SURFACE", electricalType: "ELECTRICAL"},
          rotation(q.angle) + tag("Location", p.local(q.at)) + tag("StandardPrimitiveRef", {id: q.prim}))).join("")));
    }
    for (const c of comps) {
      const it = c.part.item;
      out.push(tag("Component", {refDes: c.ref, packageRef: c.pkg.name, layerRef: partLayer(c.part.side === "Bottom" ? "Bottom" : "Top"), part: c.oem,
        mountType: c.pkg.thru ? "THMT" : c.pkg.pins.length ? "SMT" : "OTHER", height: revC ? posStr(c.height) : undefined},
        placing(c.part) + tag("Location", xy([it.x, it.y]))));
    }
    for (const [net, pins] of [...logical].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) out.push(tag("LogicalNet", {name: net}, pins.map(p => tag("PinRef", p)).join("")));
    if (phy.size) out.push(tag("PhyNetGroup", {name: "PHYNETS"}, [...phy].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(([net, pts]) => tag("PhyNet", {name: net}, pts.join(""))).join("")));
    out.push(...featureXML);
    out.push("</Step></CadData></Ecad></IPC-2581>", "");
    void _m;
    if (o.tentVias) stats.tentedVias = true;
    return {name: FO.baseName(doc.name) + ".ipc2581.xml", content: out.join("\n"), stats, warnings, revision: specRevision, model};
  }

  // ---------------------------------------------------------------- XML reader
  // check() uses WaffleXML's bounded scanner. The IPC profile keeps source
  // element and attribute names and the line of each "<".
  if (!globalThis.WaffleXML && typeof require === "function") {
    // @ts-ignore: CommonJS side-effect load of a classic script.
    require("../../shared/parsers/mcad-xml.js");
  }
  function parse(text) {
    const xml = globalThis.WaffleXML;
    if (!xml) throw Error("IPC-2581 checking needs the shared XML reader.");
    try { return xml.parse(String(text), {profile: "ipc"}); }
    catch (e) { if (xml.XMLError && e instanceof xml.XMLError) throw Error(e.message); throw e; }
  }

  // ---------------------------------------------------------------- structural check
  const E = (...v) => Object.freeze(v);
  const ENUM = {
    revision: E("B", "C"),
    mode: E("USERDEF", "BOM", "STACKUP", "FABRICATION", "ASSEMBLY", "TEST", "STENCIL", "DFX"),
    roleFunction: E("SENDER", "OWNER", "RECEIVER", "DESIGNER", "ENGINEER", "BUYER", "CUSTOMERSERVICE", "DELIVERTO", "BILLTO", "OTHER"),
    certificationStatus: E("ALPHA", "BETA", "SELFTEST", "CERTIFIED"),
    units: E("MILLIMETER", "MICRON", "INCH"),
    layerFunction: E("ASSEMBLY", "BOARDFAB", "BOARD_OUTLINE", "COATINGCOND", "COATINGNONCOND", "COMPONENT_BOTTOM", "COMPONENT_TOP", "CONDFILM", "CONDFOIL",
      "CONDUCTIVE_ADHESIVE", "CONDUCTOR", "DIELADHV", "DIELBASE", "DIELCORE", "DIELPREG", "DOCUMENT", "DRILL", "EMBEDDED_COMPONENT", "FIXTURE", "GLUE",
      "GRAPHIC", "HOLEFILL", "LANDPATTERN", "LEGEND", "MIXED", "OTHER", "PASTEMASK", "PLANE", "PROBE", "RESISTIVE", "REWORK", "ROUT", "SIGNAL",
      "SILKSCREEN", "SOLDERBUMP", "SOLDERMASK", "SOLDERPASTE", "STIFFENER", "V_CUT"),
    side: E("TOP", "BOTTOM", "BOTH", "INTERNAL", "ALL", "NONE"),
    polarity: E("POSITIVE", "NEGATIVE"),
    whereMeasured: E("METAL", "MASK", "LAMINATE", "OTHER"),
    lineEnd: E("ROUND", "SQUARE", "NONE"),
    pinType: E("THRU", "SURFACE", "BLIND", "BURIED", "PRESSFIT", "OTHER"),
    electricalType: E("ELECTRICAL", "MECHANICAL", "UNDEFINED"),
    mountType: E("SMT", "THMT", "OTHER"),
    netNode: E("END", "MIDDLE"),
    exposure: E("EXPOSED", "COVERED_PRIMARY", "COVERED_SECONDARY", "COVERED"),
    padUsage: E("TERMINATION", "VIA", "PLANE", "MASK", "TOOLING", "THIEVING", "NONE"),
    platingStatus: E("PLATED", "NONPLATED", "VIA"),
    category: E("ELECTRICAL", "MECHANICAL", "PROGRAMMABLE", "DOCUMENT", "MATERIAL", "ASSEMBLY"),
    bool: E("true", "false"),
    dielectricType: E("DIELECTRIC_CONSTANT", "LOSS_TANGENT", "GLASS_TYPE", "GLASS_STYLE", "RESIN_CONTENT", "PROCESSABILITY_TEMP", "OTHER"),
    generalType: E("ELECTRICAL", "THERMAL", "MATERIAL", "INSTRUCTION", "STANDARD", "CONFIGURATION", "OTHER"),
    impedanceType: E("IMPEDANCE", "LINEWIDTH", "SPACING", "REF_PLANE_LAYER_ID", "COPLANAR_GROUND_SPACING"),
    backdrillType: E("MAX_STUB", "MUST_NOT_CUT", "START_LAYER", "OTHER"),
    fillProperty: E("HOLLOW", "FILL", "VOID"),
    zoneType: E("RIGID", "FLEX")
  };
  const NUM = "#num", POS = "#pos", BYTE = "#byte";
  const PRIMS = E("Circle", "RectCenter", "RectRound", "RectCham", "Oval", "Ellipse", "Contour", "Polygon", "Line", "Polyline", "Arc", "Butterfly", "Diamond", "Donut", "Hexagon", "Moire", "Octagon", "RectCorner", "Thermal", "Triangle");
  // element: {a: required attrs {name: enum|NUM|POS|true}, o: optional attrs, c: [[child, min, max]] in order}
  // max: 1 or Infinity. A "|" in the child name accepts any of the names.
  const INF = Infinity, POLY = [["PolyBegin", 1, 1], ["PolyStepSegment|PolyStepCurve", 1, INF]];
  const PRIM = "StandardPrimitiveRef|UserPrimitiveRef|" + PRIMS.join("|");
  const SCHEMA = {
    "IPC-2581": {a: {revision: ENUM.revision}, o: {xmlns: true, "xmlns:xsi": true}, c: [["Content", 1, 1], ["LogisticHeader", 0, 1], ["HistoryRecord", 0, 1], ["Bom", 0, INF], ["Ecad", 0, 1], ["Avl", 0, 1]]},
    Content: {a: {roleRef: true}, c: [["FunctionMode", 1, 1], ["StepRef", 1, INF], ["LayerRef", 1, INF], ["BomRef", 0, INF], ["AvlRef", 0, 1], ["DictionaryColor", 0, 1], ["DictionaryLineDesc", 0, 1],
      ["DictionaryFillDesc", 0, 1], ["DictionaryFont", 0, 1], ["DictionaryStandard", 0, 1], ["DictionaryUser", 0, 1], ["DictionaryFirmware", 0, 1]]},
    FunctionMode: {a: {mode: ENUM.mode}, o: {level: POS, comment: true}, c: []},
    StepRef: {a: {name: true}, c: []}, LayerRef: {a: {name: true}, c: []}, BomRef: {a: {name: true}, c: []},
    DictionaryColor: {c: [["EntryColor", 1, INF]]},
    EntryColor: {a: {id: true}, c: [["Color", 1, 1]]},
    Color: {a: {r: BYTE, g: BYTE, b: BYTE}, c: []},
    DictionaryLineDesc: {a: {units: ENUM.units}, c: [["EntryLineDesc", 1, INF]]},
    EntryLineDesc: {a: {id: true}, c: [["LineDesc", 1, 1]]},
    LineDesc: {a: {lineEnd: ENUM.lineEnd, lineWidth: POS}, o: {lineProperty: true}, c: []},
    DictionaryFillDesc: {a: {units: ENUM.units}, c: [["EntryFillDesc", 1, INF]]},
    EntryFillDesc: {a: {id: true}, c: [["FillDesc", 1, 1]]},
    FillDesc: {a: {fillProperty: ENUM.fillProperty}, o: {lineWidth: NUM, pitch1: NUM, pitch2: NUM, angle1: NUM, angle2: NUM}, c: []},
    DictionaryFirmware: {c: [["EntryFirmware", 1, INF]]},
    EntryFirmware: {a: {id: true}, c: [["CachedFirmware", 1, 1]]},
    CachedFirmware: {a: {hexEncodedBinary: true}, c: []},
    DictionaryStandard: {a: {units: ENUM.units}, c: [["EntryStandard", 1, INF]]},
    EntryStandard: {a: {id: true}, c: [[PRIM.replace("StandardPrimitiveRef|UserPrimitiveRef|", ""), 1, 1]]},
    Circle: {a: {diameter: POS}, c: []},
    RectCenter: {a: {width: POS, height: POS}, c: []},
    Oval: {a: {width: POS, height: POS}, c: []},
    Ellipse: {a: {width: POS, height: POS}, c: []},
    RectRound: {a: {width: POS, height: POS, radius: POS}, o: {upperRight: ENUM.bool, upperLeft: ENUM.bool, lowerRight: ENUM.bool, lowerLeft: ENUM.bool}, c: []},
    RectCham: {a: {width: POS, height: POS, chamfer: POS}, o: {upperRight: ENUM.bool, upperLeft: ENUM.bool, lowerRight: ENUM.bool, lowerLeft: ENUM.bool}, c: []},
    LogisticHeader: {c: [["Role", 1, INF], ["Enterprise", 1, INF], ["Person", 0, INF]]},
    Role: {a: {id: true, roleFunction: ENUM.roleFunction}, c: []},
    Enterprise: {a: {id: true, code: true}, o: {name: true}, c: []},
    Person: {a: {name: true, enterpriseRef: true, roleRef: true}, c: []},
    HistoryRecord: {a: {number: NUM, origination: true, software: true, lastChange: true}, c: [["FileRevision", 1, INF], ["ChangeRec", 0, INF]]},
    FileRevision: {a: {fileRevisionId: true, comment: true}, o: {label: true}, c: [["SoftwarePackage", 1, 1]]},
    SoftwarePackage: {a: {name: true}, o: {revision: true, vendor: true}, c: [["Certification", 1, 1]]},
    Certification: {a: {certificationStatus: ENUM.certificationStatus}, c: []},
    Bom: {a: {name: true}, c: [["BomHeader", 1, 1], ["BomItem", 1, INF]]},
    BomHeader: {a: {assembly: true, revision: true}, c: [["StepRef", 1, INF]]},
    BomItem: {a: {OEMDesignNumberRef: true, quantity: NUM}, o: {pinCount: NUM, category: ENUM.category}, c: [["RefDes", 0, INF], ["Characteristics", 1, 1]]},
    RefDes: {a: {name: true, packageRef: true, populate: ENUM.bool, layerRef: true}, c: []},
    Characteristics: {a: {category: ENUM.category}, c: [["Measured|Ranged|Enumerated|Textual", 0, INF]]},
    Textual: {a: {textualCharacteristicName: true, textualCharacteristicValue: true}, o: {definitionSource: true}, c: []},
    Ecad: {a: {name: true}, c: [["CadHeader", 1, 1], ["CadData", 1, 1]]},
    CadHeader: {a: {units: ENUM.units}, c: [["Spec", 0, INF]]},
    Spec: {a: {name: true}, c: [["Backdrill|Compliance|Conductor|Dielectric|General|Impedance|Technology|Temperature|Tool|V-Cut", 1, INF]]},
    Backdrill: {a: {type: ENUM.backdrillType}, c: [["Property", 1, INF]]},
    Dielectric: {a: {type: ENUM.dielectricType}, c: [["Property", 1, INF]]},
    General: {a: {type: ENUM.generalType}, c: [["Property", 1, INF]]},
    Impedance: {a: {type: ENUM.impedanceType}, c: [["Property", 1, INF]]},
    Property: {o: {value: NUM, text: true, unit: true, tolPlus: NUM, tolMinus: NUM, tolPercent: ENUM.bool}, c: []},
    CadData: {c: [["Layer", 1, INF], ["Stackup", 0, INF], ["Step", 1, INF]]},
    Layer: {a: {name: true, layerFunction: ENUM.layerFunction, side: ENUM.side, polarity: ENUM.polarity}, c: [["Span", 0, 1]]},
    Span: {a: {fromLayer: true, toLayer: true}, c: []},
    Stackup: {a: {name: true, overallThickness: NUM, tolPlus: NUM, tolMinus: NUM, whereMeasured: ENUM.whereMeasured}, c: [["StackupGroup", 1, INF]]},
    StackupGroup: {a: {name: true, thickness: NUM, tolPlus: NUM, tolMinus: NUM}, c: [["StackupLayer", 1, INF]]},
    StackupLayer: {a: {layerOrGroupRef: true, thickness: NUM, tolPlus: NUM, tolMinus: NUM}, o: {sequence: POS}, c: [["SpecRef", 0, INF]]},
    SpecRef: {a: {id: true}, c: []},
    StackupRef: {a: {name: true}, c: []},
    Step: {a: {name: true}, c: [["Datum", 1, 1], ["Profile", 1, 1], ["Zone", 0, INF], ["BendArea", 0, INF], ["Package", 0, INF], ["Component", 0, INF], ["LogicalNet", 0, INF], ["PhyNetGroup", 0, INF], ["LayerFeature", 0, INF]]},
    Zone: {a: {name: true, type: ENUM.zoneType}, c: [["StackupRef", 1, 1], ["Polygon", 1, 1]]},
    BendArea: {a: {name: true, bendAngle: NUM, bendWidth: NUM}, o: {innerRadius: POS, dynamic: ENUM.bool, sequenceNumber: POS}, c: [["Polygon", 0, 1], ["Line", 0, 1]]},
    Datum: {a: {x: NUM, y: NUM}, c: []},
    Profile: {c: [["Polygon", 1, 1], ["Cutout", 0, INF]]},
    Polygon: {c: POLY}, Cutout: {c: POLY},
    PolyBegin: {a: {x: NUM, y: NUM}, c: []},
    PolyStepSegment: {a: {x: NUM, y: NUM}, c: []},
    PolyStepCurve: {a: {x: NUM, y: NUM, centerX: NUM, centerY: NUM, clockwise: ENUM.bool}, c: []},
    Package: {a: {name: true, type: true, pinOneOrientation: true}, o: {pinOne: true, height: POS}, c: [["Outline", 1, 1], ["Pin", 0, INF]]},
    Outline: {c: [["Polygon", 1, 1], ["LineDesc|LineDescRef", 1, 1]]},
    Pin: {a: {number: true, type: ENUM.pinType, electricalType: ENUM.electricalType}, c: [["Xform", 0, 1], ["Location", 1, 1], [PRIM, 1, 1]]},
    Xform: {o: {rotation: NUM, mirror: ENUM.bool, scale: NUM, xOffset: NUM, yOffset: NUM}, c: []},
    Location: {a: {x: NUM, y: NUM}, c: []},
    StandardPrimitiveRef: {a: {id: true}, c: []},
    LineDescRef: {a: {id: true}, c: []},
    Component: {a: {refDes: true, packageRef: true, layerRef: true, part: true, mountType: ENUM.mountType}, o: {height: POS, standoff: NUM}, c: [["Xform", 0, 1], ["Location", 1, 1]]},
    LogicalNet: {a: {name: true}, c: [["PinRef", 0, INF]]},
    PinRef: {a: {componentRef: true, pin: true}, c: []},
    PhyNetGroup: {a: {name: true}, c: [["PhyNet", 1, INF]]},
    PhyNet: {a: {name: true}, c: [["PhyNetPoint", 1, INF]]},
    PhyNetPoint: {a: {x: NUM, y: NUM, layerRef: true, netNode: ENUM.netNode, exposure: ENUM.exposure}, o: {via: ENUM.bool}, c: [[PRIM, 1, 1]]},
    LayerFeature: {a: {layerRef: true}, c: [["Set", 1, INF]]},
    Set: {o: {net: true, polarity: ENUM.polarity, padUsage: ENUM.padUsage, geometry: true}, c: [["Pad", 0, INF], ["Hole|SlotCavity", 0, INF], ["SpecRef", 0, INF], ["Features", 0, INF]]},
    Pad: {c: [["Xform", 0, 1], ["Location", 1, 1], [PRIM, 1, 1], ["PinRef", 0, 1]]},
    Hole: {a: {name: true, diameter: POS, platingStatus: ENUM.platingStatus, plusTol: NUM, minusTol: NUM, x: NUM, y: NUM}, c: []},
    SlotCavity: {a: {name: true, platingStatus: ENUM.platingStatus, plusTol: NUM, minusTol: NUM}, c: [["Outline", 1, 1]]},
    Features: {c: [["Xform", 0, 1], ["Location", 1, 1], ["Contour|Line|Polyline|Arc|" + PRIMS.join("|"), 1, 1]]},
    Contour: {c: [["Polygon", 1, 1], ["Cutout", 0, INF]]},
    Line: {a: {startX: NUM, startY: NUM, endX: NUM, endY: NUM}, c: [["LineDesc|LineDescRef", 1, 1]]},
    Arc: {a: {startX: NUM, startY: NUM, endX: NUM, endY: NUM, centerX: NUM, centerY: NUM, clockwise: ENUM.bool}, c: [["LineDesc|LineDescRef", 1, 1]]},
    Polyline: {c: [["PolyBegin", 1, 1], ["PolyStepSegment|PolyStepCurve", 1, INF], ["LineDesc|LineDescRef", 1, 1]]}
  };
  const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
  const REV_C_ELEMENTS = new Set(["Zone", "StackupRef", "BendArea", "Backdrill", "DictionaryColor", "EntryColor", "Color",
    "DictionaryFillDesc", "EntryFillDesc", "FillDesc", "DictionaryFirmware", "EntryFirmware", "CachedFirmware"]);
  // check(xmlText | tree) -> {ok, errors, warnings, counts, notes}
  function check(input, o = {}) {
    let tree;
    const errors = [], warnings = [], max = o.maxErrors ?? 100;
    const err = (node, m) => { if (errors.length < max) errors.push((node?.line ? "line " + node.line + ": " : "") + m); };
    try { tree = typeof input === "string" ? parse(input) : input; }
    catch (e) { return {ok: false, errors: ["Not well-formed: " + e.message], warnings, counts: null, notes: CHECK_NOTES}; }
    if (tree.name !== "IPC-2581") err(tree, "the root element must be IPC-2581");
    if (tree.attrs.xmlns !== NS) err(tree, "the default namespace must be " + NS);
    const revB = tree.attrs.revision === "B";
    const ids = {layer: new Map(), entry: new Map(), line: new Map(), color: new Set(), fill: new Set(), pkg: new Map(), comp: new Map(),
      step: new Set(), bom: new Set(), spec: new Set(), stackup: new Set(), stackupGroup: new Set(), zone: new Set(), bend: new Set(),
      hole: new Set(), oem: new Set(), net: new Set()};
    const refs = [];
    const counts = {layers: 0, packages: 0, components: 0, logicalNets: 0, phyNets: 0, holes: 0, bomItems: 0, stackups: 0, stackupLayers: 0, zones: 0, bendAreas: 0, byLayer: Object.create(null)};
    function visit(node, parent) {
      const rule = Object.hasOwn(SCHEMA, node.name) && SCHEMA[node.name];
      if (!rule) { err(node, "unexpected element <" + node.name + "> in <" + parent?.name + ">"); return; }
      if (revB && REV_C_ELEMENTS.has(node.name)) err(node, "<" + node.name + "> requires IPC-2581 revision C");
      for (const [a, kind] of Object.entries(rule.a || {})) {
        const v = node.attrs[a];
        if (v == null) { err(node, "<" + node.name + "> needs the " + a + " attribute"); continue; }
        attrCheck(node, a, v, kind);
      }
      for (const [a, v] of Object.entries(node.attrs)) {
        if (rule.a && Object.hasOwn(rule.a, a)) continue;
        if (rule.o && Object.hasOwn(rule.o, a)) {
          if (revB && a === "height" && (node.name === "Package" || node.name === "Component"))
            err(node, a + " on <" + node.name + "> requires IPC-2581 revision C");
          attrCheck(node, a, v, rule.o[a]);
          continue;
        }
        err(node, "<" + node.name + "> has the unexpected attribute " + a);
      }
      if (revB && node.name === "Layer" && node.attrs.layerFunction === "STIFFENER")
        err(node, "layerFunction=\"STIFFENER\" on <Layer> requires IPC-2581 revision C");
      // Child order and cardinality.
      let k = 0;
      for (const [names, min, maxN] of rule.c || []) {
        const ok = new Set(names.split("|"));
        let n = 0;
        while (k < node.children.length && ok.has(node.children[k].name)) { n++; k++; }
        if (n < min) err(node, "<" + node.name + "> needs " + (min === 1 ? "a" : min) + " <" + names.split("|").slice(0, 3).join("|") + "> child" + (k < node.children.length ? " before <" + node.children[k].name + ">" : ""));
        if (n > maxN) err(node, "<" + node.name + "> has more than " + maxN + " <" + names + "> children");
      }
      if (k < node.children.length) err(node.children[k], "<" + node.children[k].name + "> is not allowed here in <" + node.name + "> (order or content)");
      // Identity, references and counts.
      const A = node.attrs;
      const unique = (map, key, what) => { if (map.has(key)) err(node, "duplicate " + what + " " + key); else map.set ? map.set(key, node) : map.add(key); };
      switch (node.name) {
        case "Layer": unique(ids.layer, A.name, "layer"); counts.layers++; break;
        case "Span": refs.push(["layer", A.fromLayer, node], ["layer", A.toLayer, node]); break;
        case "EntryStandard": unique(ids.entry, A.id, "standard primitive"); break;
        case "EntryLineDesc": unique(ids.line, A.id, "line description"); break;
        case "EntryColor": unique(ids.color, A.id, "color entry"); break;
        case "EntryFillDesc": unique(ids.fill, A.id, "fill description"); break;
        case "Package": unique(ids.pkg, A.name, "package"); counts.packages++; node.pins = new Set(node.children.filter(c => c.name === "Pin").map(c => c.attrs.number)); break;
        case "Component": unique(ids.comp, A.refDes, "component"); counts.components++; refs.push(["pkg", A.packageRef, node], ["layer", A.layerRef, node], ["oem", A.part, node]); break;
        case "Step": ids.step.add(A.name); break;
        case "Bom": ids.bom.add(A.name); break;
        case "BomItem": ids.oem.add(A.OEMDesignNumberRef); counts.bomItems++; break;
        case "RefDes": refs.push(["comp", A.name, node], ["pkg", A.packageRef, node], ["layer", A.layerRef, node]); break;
        case "Spec": unique(ids.spec, A.name, "spec"); break;
        case "SpecRef": refs.push(["spec", A.id, node]); break;
        case "StandardPrimitiveRef": refs.push(["entry", A.id, node]); break;
        case "LineDescRef": refs.push(["line", A.id, node]); break;
        case "LayerRef": refs.push(["layer", A.name, node]); break;
        case "StepRef": refs.push(["step", A.name, node]); break;
        case "BomRef": refs.push(["bom", A.name, node]); break;
        case "Stackup": unique(ids.stackup, A.name, "stackup"); counts.stackups++; break;
        case "StackupGroup": unique(ids.stackupGroup, A.name, "stackup group"); break;
        case "StackupRef": refs.push(["stackup", A.name, node]); break;
        case "Zone": unique(ids.zone, A.name, "zone"); counts.zones++; break;
        case "BendArea": unique(ids.bend, A.name, "bend area"); counts.bendAreas++; break;
        case "StackupLayer": refs.push(["layer", A.layerOrGroupRef, node]); counts.stackupLayers++; break;
        case "LogicalNet": unique(ids.net, A.name, "logical net"); counts.logicalNets++; break;
        case "PinRef": refs.push(["pin", A.componentRef + "\u0001" + A.pin, node]); break;
        case "PhyNet": counts.phyNets++; refs.push(["net", A.name, node]); break;
        case "PhyNetPoint": refs.push(["layer", A.layerRef, node]); break;
        case "LayerFeature": refs.push(["layer", A.layerRef, node]); node.tally = counts.byLayer[A.layerRef] = counts.byLayer[A.layerRef] || {pads: 0, lines: 0, contours: 0, arcs: 0, holes: 0, negative: 0}; break;
        case "Set": if (A.net != null) refs.push(["net", A.net, node]); break;
        case "Hole": case "SlotCavity": unique(ids.hole, A.name, "hole"); counts.holes++; break;
        case "Polygon": case "Cutout": {
          const pts = node.children;
          if (pts.length >= 2 && (pts[0].attrs.x !== pts.at(-1).attrs.x || pts[0].attrs.y !== pts.at(-1).attrs.y)) err(node, "<" + node.name + "> must end where it begins");
          break;
        }
      }
      for (const c of node.children) { c.parent = node; c.feature = node.feature || (node.name === "LayerFeature" ? node.tally : null); c.negative = node.negative || node.name === "Set" && A.polarity === "NEGATIVE"; visit(c, node); }
      const t = node.feature;
      if (t) {
        if (node.name === "Pad") node.negative ? t.negative++ : t.pads++;
        else if (node.name === "Hole" || node.name === "SlotCavity") t.holes++;
        else if (node.name === "Contour") t.contours++;
        else if ((node.name === "Line" || node.name === "Polyline") && node.parent.name === "Features") t.lines++;
        else if (node.name === "Arc" && node.parent.name === "Features") t.arcs++;
      }
    }
    function attrCheck(node, a, v, kind) {
      if (kind === BYTE) {
        if (!/^\d+$/.test(v) || +v < 0 || +v > 255) err(node, a + "=\"" + v + "\" on <" + node.name + "> must be an integer from 0 to 255");
      } else if (kind === NUM || kind === POS) {
        if (!NUMBER.test(v) || !Number.isFinite(+v)) err(node, a + "=\"" + v + "\" on <" + node.name + "> is not a number");
        else if (kind === POS && !(+v > 0) && !(+v === 0 && a === "lineWidth" && node.parent?.name === "Outline"))
          err(node, a + " on <" + node.name + "> must be greater than zero");
      } else if (Array.isArray(kind) && !kind.includes(v)) err(node, a + "=\"" + v + "\" on <" + node.name + "> is not one of " + kind.slice(0, 8).join(", ") + (kind.length > 8 ? ", …" : ""));
      else if (kind === true && v === "") err(node, a + " on <" + node.name + "> is empty");
    }
    visit(tree, null);
    // Component pins for PinRef checks.
    const pinOK = key => {
      const [ref, pin] = key.split("\u0001"), comp = ids.comp.get(ref);
      return !!comp && !!ids.pkg.get(comp.attrs.packageRef)?.pins?.has(pin);
    };
    for (const [kind, key, node] of refs) {
      // The required-attribute pass already reported a missing reference.
      if (key == null) continue;
      const ok = kind === "pin" ? pinOK(key) : kind === "step" || kind === "bom" || kind === "spec" || kind === "stackup" || kind === "oem" ? ids[kind].has(key) : ids[kind].has(key);
      if (!ok) err(node, "<" + node.name + "> refers to the unknown " + ({entry: "standard primitive", line: "line description", pkg: "package", comp: "component", oem: "BOM item", pin: "component pin"}[kind] || kind) + " " + JSON.stringify(key.replace("\u0001", " pin ")));
    }
    // Every LayerRef in Content names a layer, and every layer is listed.
    const listed = new Set();
    for (const c of tree.children.find(x => x.name === "Content")?.children || []) if (c.name === "LayerRef") listed.add(c.attrs.name);
    for (const name of ids.layer.keys()) if (!listed.has(name)) warnings.push("Layer " + name + " is not listed in Content (LayerRef).");
    for (const [name, layer] of ids.layer) if (layer.attrs.layerFunction === "DRILL" && !layer.children.some(c => c.name === "Span")) warnings.push("Drill layer " + name + " has no Span.");
    return {ok: !errors.length, errors, warnings, counts, notes: CHECK_NOTES};
  }

  return Object.freeze({REVISION, NS, CHECK_NOTES, SCHEMA, build, parse, check});
})();
