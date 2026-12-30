"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// IDX (ProSTEP iViP EDMD, the "Incremental Design Exchange" XML of PSI 5) for ECAD-MCAD collaboration
// with SolidWorks, Creo, NX, Fusion and Altium's MCAD CoDesigner. Written from public knowledge of
// the EDMD 3.0 schemas (IDX 3.0 / 4.0 "simplified" representation, geometryType on items); see
// docs/mcad.md for what is certain and what is not. DOM-free; needs WaffleXML and WaffleMCAD.
//
//   WaffleIDX.baseline(project, doc, opts) -> {name, text, stats, problems}   SendInformation (records the baseline)
//   WaffleIDX.changes(project, doc, opts)  -> {name, text, stats, problems}   SendChanges since the baseline
//   WaffleIDX.response(project, doc, opts) -> {name, text, stats, problems}   accepted / rejected answers to a received file
//   WaffleIDX.read(text)                   -> design (WaffleMCAD.compare input) with header, kind and notes
//   WaffleIDX.validate(text | tree)        -> [{path, message}] structural check against SCHEMA
// opts: {date (ISO; default now), creator, company, record (default true: store the baseline /
//   change sequence in doc.mcad; call inside edit()), pinHoles, vias, batch (response: the received file it answers, by
//   default the last with a decision; record: true marks it answered)}.
//
// Coordinates: IDX is millimetres, Y up; Waffle is Y down. A point (x, y) is written (x, -y). A
// component's 2D transform is its rotation theta = -angle (counter-clockwise, degrees) and, on the
// bottom side, a mirror (determinant -1). zOffset is the seat height: the board top for top parts,
// 0 (the board bottom) for bottom parts, whose bodies extend downward. On a flex board it is the face of
// the region or stiffener under the part; regions, bends and stiffeners carry their own bounds.
globalThis.WaffleIDX = (() => {
  const G = globalThis, X = () => G.WaffleXML, M = () => G.WaffleMCAD;
  const NS = Object.freeze({
    foundation: "http://www.prostep.org/EDMD/3.0/foundation", pdm: "http://www.prostep.org/EDMD/3.0/pdm",
    d2: "http://www.prostep.org/EDMD/3.0/geometry.d2", property: "http://www.prostep.org/EDMD/3.0/property",
    computational: "http://www.prostep.org/EDMD/3.0/computational", administration: "http://www.prostep.org/EDMD/3.0/administration",
    xsi: "http://www.w3.org/2001/XMLSchema-instance"});
  const D2R = Math.PI / 180;
  const GEOMETRY_TYPES = ["BOARD_OUTLINE", "BOARD_AREA_RIGID", "BOARD_AREA_FLEXIBLE", "BOARD_AREA_STIFFENER", "BEND", "COMPONENT", "COMPONENT_MECHANICAL",
    "HOLE_PLATED", "HOLE_NON_PLATED", "VIA", "FILLED_VIA", "KEEPOUT_AREA_ROUTE", "KEEPOUT_AREA_COMPONENT", "KEEPOUT_AREA_VIA", "KEEPOUT_AREA_TESTPOINT",
    "KEEPOUT_AREA_THERMAL", "KEEPOUT_AREA_OTHER", "KEEPIN_AREA_ROUTE", "KEEPIN_AREA_COMPONENT", "KEEPIN_AREA_VIA", "KEEPIN_AREA_TESTPOINT",
    "KEEPIN_AREA_THERMAL", "KEEPIN_AREA_OTHER", "PLACEMENT_GROUP_AREA", "OTHER_OUTLINE", "CONSTRAINT"];
  const UNITS = {UNIT_MM: 1, UNIT_CM: 10, UNIT_M: 1000, UNIT_UM: 0.001, UNIT_IN: 25.4, UNIT_INCH: 25.4, UNIT_MIL: 0.0254, UNIT_THOU: 0.0254};
  const KEEP = {route: "KEEPOUT_AREA_ROUTE", component: "KEEPOUT_AREA_COMPONENT", via: "KEEPOUT_AREA_VIA", other: "KEEPOUT_AREA_OTHER", keepin: "KEEPIN_AREA_COMPONENT"};

  // ---------------------------------------------------------------- schema (structural validation)
  const F = s => "foundation:" + s, P = s => "pdm:" + s, D = s => "d2:" + s, PR = s => "property:" + s, C = s => "computational:" + s;
  const VAL = {children: [PR("Value")], required: [PR("Value")]};
  const IDENT = {children: [F("SystemScope"), F("Number"), F("Version"), F("Revision"), F("Sequence")], required: [F("SystemScope"), F("Number")]};
  const KEYED = {children: [F("SystemScope"), F("ObjectName")], required: [F("ObjectName")]};
  const SCHEMA = Object.freeze({
    root: F("EDMDDataSet"),
    types: {[F("Header")]: [F("EDMDHeader")], [F("Body")]: [F("EDMDDataSetBody")], [F("CartesianPoint")]: [D("EDMDCartesianPoint")], [F("PolyLine")]: [D("EDMDPolyLine")],
      [F("CircleCenter")]: [D("EDMDCircleCenter")], [F("Arc")]: [D("EDMDArc")], [F("CompositeCurve")]: [D("EDMDCompositeCurve")], [F("CurveSet2d")]: [D("EDMDCurveSet2d")],
      [F("ProcessInstruction")]: [C("EDMDProcessInstructionSendInformation"), C("EDMDProcessInstructionSendChanges")], [F("Model3D")]: [P("EDMDModel3D")],
      [F("UserProperty")]: [PR("EDMDUserSimpleProperty")]},
    elements: {
      [F("EDMDDataSet")]: {children: [F("Header"), F("Body"), F("ProcessInstruction")], required: [F("Header"), F("Body"), F("ProcessInstruction")]},
      [F("Header")]: {children: [F("Description"), F("CreatorName"), F("CreatorCompany"), F("CreatorSystem"), F("PostProcessor"), F("PostProcessorVersion"), F("Creator"), F("GlobalUnitLength"), F("CreationDateTime"), F("ModifiedDateTime")],
        required: [F("CreatorSystem"), F("GlobalUnitLength"), F("CreationDateTime")]},
      [F("Description")]: {}, [F("CreatorName")]: {}, [F("CreatorCompany")]: {}, [F("CreatorSystem")]: {}, [F("PostProcessor")]: {}, [F("PostProcessorVersion")]: {}, [F("Creator")]: {},
      [F("GlobalUnitLength")]: {text: Object.keys(UNITS)}, [F("CreationDateTime")]: {}, [F("ModifiedDateTime")]: {},
      [F("Body")]: {children: [F("Item"), F("ShapeElement"), F("CartesianPoint"), F("PolyLine"), F("CircleCenter"), F("Arc"), F("CompositeCurve"), F("CurveSet2d"), F("Model3D")]},
      [F("Item")]: {requiredAttrs: ["id"], attrs: ["id", "geometryType"], enumAttrs: {geometryType: GEOMETRY_TYPES},
        children: [F("Name"), F("Description"), P("ItemType"), P("Identifier"), P("PackageName"), P("Shape"), P("ItemInstance"), P("AssembleToName"), P("BaseLine"), P("EDMD3DModel"), F("UserProperty")],
        required: [P("ItemType")]},
      [F("Name")]: {}, [P("ItemType")]: {text: ["single", "assembly"]}, [P("Identifier")]: IDENT,
      [F("SystemScope")]: {}, [F("Number")]: {}, [F("Version")]: {text: "number"}, [F("Revision")]: {text: "number"}, [F("Sequence")]: {text: "number"}, [F("ObjectName")]: {},
      [P("PackageName")]: KEYED, [P("Shape")]: {ref: true}, [P("AssembleToName")]: {}, [P("BaseLine")]: {text: "boolean"}, [P("EDMD3DModel")]: {ref: true},
      [P("ItemInstance")]: {requiredAttrs: ["id"], attrs: ["id"], children: [P("Item"), P("InstanceName"), P("Transformation"), P("zOffset"), F("UserProperty")], required: [P("Item")]},
      [P("Item")]: {ref: true}, [P("InstanceName")]: KEYED,
      [P("Transformation")]: {children: [P("TransformationType"), P("xx"), P("xy"), P("yx"), P("yy"), P("tx"), P("ty")], required: [P("TransformationType"), P("xx"), P("xy"), P("yx"), P("yy"), P("tx"), P("ty")]},
      [P("TransformationType")]: {text: ["d2"]}, [P("xx")]: {text: "number"}, [P("xy")]: {text: "number"}, [P("yx")]: {text: "number"}, [P("yy")]: {text: "number"},
      [P("tx")]: VAL, [P("ty")]: VAL, [P("zOffset")]: VAL, [PR("Value")]: {},
      [F("UserProperty")]: {children: [PR("Key"), PR("Value")], required: [PR("Key"), PR("Value")]}, [PR("Key")]: KEYED,
      [F("ShapeElement")]: {requiredAttrs: ["id"], attrs: ["id"], children: [P("ShapeElementType"), P("Inverted"), P("DefiningShape")], required: [P("ShapeElementType"), P("DefiningShape")]},
      [P("ShapeElementType")]: {text: ["FeatureShapeElement", "PartShapeElement", "ComponentTermination", "NonFeatureShapeElement"]}, [P("Inverted")]: {text: "boolean"}, [P("DefiningShape")]: {ref: true},
      [F("CartesianPoint")]: {requiredAttrs: ["id"], attrs: ["id"], children: [D("X"), D("Y")], required: [D("X"), D("Y")]}, [D("X")]: VAL, [D("Y")]: VAL,
      [F("PolyLine")]: {requiredAttrs: ["id"], attrs: ["id"], children: [D("Thickness"), D("Point")], required: [D("Point")]}, [D("Point")]: {ref: true}, [D("Thickness")]: VAL,
      [F("CircleCenter")]: {requiredAttrs: ["id"], attrs: ["id"], children: [D("CenterPoint"), D("Diameter")], required: [D("CenterPoint"), D("Diameter")]}, [D("CenterPoint")]: {ref: true}, [D("Diameter")]: VAL,
      [F("Arc")]: {requiredAttrs: ["id"], attrs: ["id"], children: [D("StartPoint"), D("MidPoint"), D("EndPoint")], required: [D("StartPoint"), D("MidPoint"), D("EndPoint")]},
      [D("StartPoint")]: {ref: true}, [D("MidPoint")]: {ref: true}, [D("EndPoint")]: {ref: true},
      [F("CompositeCurve")]: {requiredAttrs: ["id"], attrs: ["id"], children: [D("Curve")], required: [D("Curve")]}, [D("Curve")]: {ref: true},
      [F("CurveSet2d")]: {requiredAttrs: ["id"], attrs: ["id"], children: [P("ShapeDescriptionType"), D("LowerBound"), D("UpperBound"), D("DetailedGeometricModelElement")], required: [D("LowerBound"), D("UpperBound"), D("DetailedGeometricModelElement")]},
      [P("ShapeDescriptionType")]: {text: ["GeometricModel", "Outline"]}, [D("LowerBound")]: VAL, [D("UpperBound")]: VAL, [D("DetailedGeometricModelElement")]: {ref: true},
      [F("Model3D")]: {requiredAttrs: ["id"], attrs: ["id"], children: [P("ModelIdentifier"), P("ModelVersion"), P("ModelLocation"), P("MCADFormat")], required: [P("ModelIdentifier")]},
      [P("ModelIdentifier")]: {}, [P("ModelVersion")]: {}, [P("ModelLocation")]: {}, [P("MCADFormat")]: {},
      [F("ProcessInstruction")]: {children: [C("Changes")]},
      [C("Changes")]: {children: [C("NewItem"), C("PredecessorItem"), C("IsAttributeChanged"), C("Accepted"), C("Comment")]},
      [C("NewItem")]: {ref: true}, [C("PredecessorItem")]: {ref: true}, [C("IsAttributeChanged")]: {text: "boolean"}, [C("Accepted")]: {text: "boolean"}, [C("Comment")]: {}
    }});

  // ---------------------------------------------------------------- writer
  function builder(o) {
    const x = X(), el = x.el, body = [], counters = {}, points = new Map();
    const id = p => p + "_" + (counters[p] = (counters[p] || 0) + 1);
    const val = (q, v) => el(q, null, el("property:Value", null, v));
    const r = v => Math.round(v * 1e6) / 1e6 || 0;
    function point(x0, y0) {
      const k = r(x0) + "," + r(y0);
      let p = points.get(k);
      if (!p) { p = id("CP"); points.set(k, p); body.push(el("foundation:CartesianPoint", {id: p, "xsi:type": "d2:EDMDCartesianPoint"}, val("d2:X", r(x0)), val("d2:Y", r(y0)))); }
      return p;
    }
    // Waffle (Y down) polygon -> closed PolyLine (first point repeated), Y up.
    function polyline(pts) {
      const pl = id("PL"), refs = pts.map(q => point(q[0], -q[1]));
      body.push(el("foundation:PolyLine", {id: pl, "xsi:type": "d2:EDMDPolyLine"}, [...refs, refs[0]].map(p => el("d2:Point", null, p))));
      return pl;
    }
    function circle(c, d) {
      const cc = id("CC");
      body.push(el("foundation:CircleCenter", {id: cc, "xsi:type": "d2:EDMDCircleCenter"}, el("d2:CenterPoint", null, point(c[0], c[1])), val("d2:Diameter", r(d))));
      return cc;
    }
    // An exact Waffle contour (lines and arcs, Y down, screen angles) -> PolyLine or CompositeCurve.
    function contour(segs) {
      const B = G.WaffleBoardShape;
      if (segs.length === 1 && segs[0].kind === "arc" && Math.abs(B.sweep(segs[0])) >= 359.999) { const s = segs[0]; return circle([s.c[0], -s.c[1]], 2 * s.r); }
      if (!segs.some(s => s.kind === "arc")) return polyline(segs.map(s => s.a));
      const curves = [];
      let run = [];
      const flush = () => {
        if (!run.length) return;
        const pl = id("PL"), refs = run.map(q => point(q[0], -q[1]));
        body.push(el("foundation:PolyLine", {id: pl, "xsi:type": "d2:EDMDPolyLine"}, refs.map(p => el("d2:Point", null, p))));
        curves.push(pl); run = [];
      };
      for (const s of segs) {
        if (s.kind !== "arc") { if (!run.length) run.push(s.a); run.push(s.b); continue; }
        flush();
        const [a, b] = B.ends(s), mid = B.pointAt(s.c, s.r, s.start + B.sweep(s) / 2);
        const arc = id("AR");
        body.push(el("foundation:Arc", {id: arc, "xsi:type": "d2:EDMDArc"}, el("d2:StartPoint", null, point(a[0], -a[1])), el("d2:MidPoint", null, point(mid[0], -mid[1])), el("d2:EndPoint", null, point(b[0], -b[1]))));
        curves.push(arc);
      }
      flush();
      const cc = id("CU");
      body.push(el("foundation:CompositeCurve", {id: cc, "xsi:type": "d2:EDMDCompositeCurve"}, curves.map(c => el("d2:Curve", null, c))));
      return cc;
    }
    function curveSet(curves, z0, z1) {
      const cs = id("CS");
      body.push(el("foundation:CurveSet2d", {id: cs, "xsi:type": "d2:EDMDCurveSet2d"}, el("pdm:ShapeDescriptionType", null, "GeometricModel"),
        val("d2:LowerBound", r(z0)), val("d2:UpperBound", r(z1)), [].concat(curves).map(c => el("d2:DetailedGeometricModelElement", null, c))));
      return cs;
    }
    function shape(cs, inverted) {
      const se = id("SE");
      body.push(el("foundation:ShapeElement", {id: se}, el("pdm:ShapeElementType", null, "FeatureShapeElement"), el("pdm:Inverted", null, inverted ? "true" : "false"), el("pdm:DefiningShape", null, cs)));
      return se;
    }
    const ident = (i, version) => el("pdm:Identifier", null, el("foundation:SystemScope", null, i.scope), el("foundation:Number", null, i.number),
      el("foundation:Version", null, version || 1), el("foundation:Revision", null, 0), el("foundation:Sequence", null, o.sequence || 0));
    const prop = (k, v) => el("foundation:UserProperty", {"xsi:type": "property:EDMDUserSimpleProperty"}, el("property:Key", null, el("foundation:SystemScope", null, M().SCOPE), el("foundation:ObjectName", null, k)), el("property:Value", null, v));
    function single(name, shapes, extra = {}) {
      const it = id("IT");
      body.push(el("foundation:Item", {id: it}, el("foundation:Name", null, name), el("pdm:ItemType", null, "single"),
        extra.ident ? ident(extra.ident, extra.version) : null,
        extra.package ? el("pdm:PackageName", null, el("foundation:SystemScope", null, M().SCOPE), el("foundation:ObjectName", null, extra.package)) : null,
        shapes.map(s => el("pdm:Shape", null, s)), el("pdm:BaseLine", null, o.baseline ? "true" : "false"),
        extra.model ? el("pdm:EDMD3DModel", null, extra.model) : null, (extra.props || []).map(([k, v]) => prop(k, v))));
      return it;
    }
    // transform: {theta (deg, CCW, Y up), mirror, tx, ty (Y up), z}
    function assembly(type, name, identity, version, singleId, instanceName, t, props = []) {
      const it = id("IT"), c = Math.cos((t?.theta || 0) * D2R), s = Math.sin((t?.theta || 0) * D2R), m = t?.mirror;
      const xf = el("pdm:Transformation", null, el("pdm:TransformationType", null, "d2"), el("pdm:xx", null, r(c)), el("pdm:xy", null, r(m ? s : -s)), el("pdm:yx", null, r(s)), el("pdm:yy", null, r(m ? -c : c)),
        val("pdm:tx", r(t?.tx || 0)), val("pdm:ty", r(t?.ty || 0)));
      body.push(el("foundation:Item", {id: it, geometryType: type}, el("foundation:Name", null, name), el("pdm:ItemType", null, "assembly"), ident(identity, version),
        el("pdm:ItemInstance", {id: id("II")}, el("pdm:Item", null, singleId), el("pdm:InstanceName", null, el("foundation:SystemScope", null, M().SCOPE), el("foundation:ObjectName", null, instanceName)), xf,
          t?.z != null ? val("pdm:zOffset", r(t.z)) : null),
        el("pdm:BaseLine", null, o.baseline ? "true" : "false"), props.map(([k, v]) => prop(k, v))));
      return it;
    }
    function stub(identity, version, name, props = []) {
      const it = id("IT");
      body.push(el("foundation:Item", {id: it}, el("foundation:Name", null, name || identity.number), el("pdm:ItemType", null, "assembly"), ident(identity, version), props.map(([k, v]) => prop(k, v))));
      return it;
    }
    function model3d(file) {
      const m = id("MD");
      body.push(el("foundation:Model3D", {id: m, "xsi:type": "pdm:EDMDModel3D"}, el("pdm:ModelIdentifier", null, file), el("pdm:MCADFormat", null, "STEP")));
      return m;
    }
    return {body, id, point, polyline, circle, contour, curveSet, shape, single, assembly, stub, model3d, prop};
  }
  // UTC to the second. The header marks it with Z (ISO 8601 §4.2.4; xsd:dateTime): unmarked, a reader takes it as its own local time.
  const isoDate = d => { const t = d ? new Date(d) : new Date(); return (Number.isFinite(t.getTime()) ? t : new Date()).toISOString().slice(0, 19); };
  function dataset(b, o, instruction) {
    const x = X(), el = x.el;
    return el("foundation:EDMDDataSet", null,
      el("foundation:Header", {"xsi:type": "foundation:EDMDHeader"}, el("foundation:Description", null, o.description || "Waffle IDX"),
        el("foundation:CreatorName", null, o.creator || ""), el("foundation:CreatorCompany", null, o.company || ""), el("foundation:CreatorSystem", null, "Waffle"),
        el("foundation:GlobalUnitLength", null, "UNIT_MM"), el("foundation:CreationDateTime", null, isoDate(o.date) + "Z"), el("foundation:ModifiedDateTime", null, isoDate(o.date) + "Z")),
      el("foundation:Body", {"xsi:type": "foundation:EDMDDataSetBody"}, b.body),
      instruction);
  }
  // Writes every object of the snapshot whose key passes `want` (default all). board: the board's identifier and properties.
  function writeObjects(b, snap, doc, versions, board, want = () => true) {
    const MC = M(), out = new Map(), shared = new Map();
    const t = snap.board.thickness, ver = k => versions?.[k] || 1;
    if (want("board")) {
      const bd = snap.board;
      const outer = bd.contour?.length ? b.contour(bd.contour) : b.polyline(bd.outline);
      const shapes = [b.shape(b.curveSet(outer, 0, t), false)];
      const cuts = bd.cutoutContours?.length ? bd.cutoutContours : bd.cutouts;
      for (const c of cuts) shapes.push(b.shape(b.curveSet(bd.cutoutContours?.length ? b.contour(c) : b.polyline(c), 0, t), true));
      const s = b.single(bd.name, shapes);
      out.set("board", b.assembly("BOARD_OUTLINE", bd.name, board.ident, ver("board"), s, bd.name, {theta: 0, tx: 0, ty: 0, z: 0}, [["THICKNESS", t], ...board.props]));
    }
    for (const p of snap.parts) {
      if (!want(p.key)) continue;
      // One package body per footprint, outline, height, model and mirror (and side when asymmetric in Y): shared by every instance.
      const raw = p.body.outline, flipped = p.side === "Bottom" ? raw.map(([x, y]) => [x, -y]) : raw;
      const asym = p.side === "Bottom" && !MC.samePoly(raw, flipped, 1e-4);
      const k = p.def + "|" + p.height + "|" + (p.model || "") + (asym ? "|bottom" : "") + (p.mirror ? "|mirrored" : "") + "|" + raw.join(" ");
      let s = shared.get(k);
      if (!s) {
        const fp = asym ? flipped : raw;
        const cs = b.curveSet(b.polyline(fp), 0, p.height);
        s = b.single(p.package, [b.shape(cs, false)], {package: p.package, model: p.model ? b.model3d(p.model) : null});
        shared.set(k, s);
      }
      const props = [["REFDES", p.ref], ["VALUE", p.value], ["SIDE", p.side.toUpperCase()]];
      if (p.locked) props.push(["LOCKED", "true"]);
      out.set(p.key, b.assembly("COMPONENT", p.ref, MC.identOf(doc, p.key), ver(p.key), s, p.ref,
        {theta: -p.angle, mirror: p.side === "Bottom", tx: p.x, ty: -p.y, z: p.z ?? (p.side === "Bottom" ? 0 : t)}, props));
    }
    for (const h of snap.holes) {
      if (!want(h.key)) continue;
      // A slot is its stadium outline along local X, turned to the slot's axis (theta: degrees CCW, Y up).
      const [sa, sb] = h.slot || [], half = h.slot ? Math.round(Math.hypot(sb[0] - sa[0], sb[1] - sa[1]) * 5e3) / 1e4 : 0;
      const k = "hole|" + h.d + "|" + h.plated + (h.slot ? "|" + 2 * half : "");
      let s = shared.get(k);
      if (!s) {
        const curve = h.slot ? b.contour(MC.slotContour([-half, 0], [half, 0], h.d)) : b.circle([0, 0], h.d);
        s = b.single((h.plated ? "PTH " : "NPTH ") + h.d + (h.slot ? " x " + Math.round((2 * half + h.d) * 1e4) / 1e4 : ""), [b.shape(b.curveSet(curve, 0, t), true)]); shared.set(k, s);
      }
      out.set(h.key, b.assembly(h.via ? "VIA" : h.plated ? "HOLE_PLATED" : "HOLE_NON_PLATED", h.owner ? (snap.index.get(h.owner)?.ref || "") + " " + h.key.split("/").pop() : "Hole",
        MC.identOf(doc, h.key), ver(h.key), s, h.key, {theta: h.slot ? Math.atan2(sa[1] - sb[1], sb[0] - sa[0]) / D2R : 0, tx: h.x, ty: -h.y}));
    }
    for (const k of snap.keepouts) {
      if (!want(k.key)) continue;
      // Heights count from the board's surface: on one side the zOffset says which, under the board they are negative, as a body's are.
      const copper = k.kind === "route" || k.kind === "via", top = !copper && k.layer === "Top", below = !copper && k.layer === "Bottom";
      const bounds = ({z0, z1}) => copper ? [z0 || 0, z1 ?? 0] : below ? [-(z1 ?? 1000), -(z0 || 0)] : [z0 || 0, z1 ?? 1000];
      const s = b.single("Area " + k.key, MC.areasOf(k).map(a => b.shape(b.curveSet(b.polyline(a.points), ...bounds(a)), false)));
      out.set(k.key, b.assembly(GEOMETRY_TYPES.includes(k.type) ? k.type : KEEP[k.kind] || "KEEPOUT_AREA_OTHER", (k.kind === "keepin" ? "Keep-in " : "Keep-out ") + k.key, MC.identOf(doc, k.key), ver(k.key), s, k.key,
        {theta: 0, tx: 0, ty: 0, ...((top || below) && {z: top ? t : 0})}, [["LAYER", k.layer || "All"]]));
    }
    for (const bend of snap.bends) {
      if (!want(bend.key)) continue;
      const s = b.single(bend.name, [b.shape(b.curveSet(b.polyline(bendZone(bend)), ...(bend.z || [0, t])), false)]);
      out.set(bend.key, b.assembly("BEND", bend.name, MC.identOf(doc, bend.key), ver(bend.key), s, bend.name, {theta: 0, tx: 0, ty: 0},
        [["BEND_ANGLE", bend.angle], ["BEND_RADIUS", bend.radius], ["BEND_LINE", [bend.a, bend.b].map(p => p[0] + " " + -p[1]).join(" ")]]));
    }
    for (const a of [...snap.regions, ...snap.stiffeners]) {
      if (!want(a.key)) continue;
      const s = b.single(a.name, [b.shape(b.curveSet(b.polyline(a.area), ...a.z), false)]);
      out.set(a.key, b.assembly(a.side ? "BOARD_AREA_STIFFENER" : a.flex ? "BOARD_AREA_FLEXIBLE" : "BOARD_AREA_RIGID", a.name, MC.identOf(doc, a.key), ver(a.key), s, a.name, {theta: 0, tx: 0, ty: 0},
        a.side ? [["SIDE", a.side.toUpperCase()], ["MATERIAL", a.material]] : []));
    }
    return out;
  }
  function bendZone(bd) {
    const dx = bd.b[0] - bd.a[0], dy = bd.b[1] - bd.a[1], l = Math.hypot(dx, dy) || 1, nx = -dy / l * bd.width / 2, ny = dx / l * bd.width / 2;
    return [[bd.a[0] + nx, bd.a[1] + ny], [bd.b[0] + nx, bd.b[1] + ny], [bd.b[0] - nx, bd.b[1] - ny], [bd.a[0] - nx, bd.a[1] - ny]];
  }
  // The board item says which board of which project it is, so that a file for another one is seen when it comes back.
  const boardProps = (project, doc, snap) => [["DOCUMENT_ID", doc.id], ...(project.id ? [["PROJECT_ID", project.id]] : []), ["FRAME", snap.frame]];
  function finishFile(tree, name, stats, unreadable = "") {
    const text = X().write(tree, {namespaces: NS});
    return {name, text, stats: {...stats, bytes: text.length}, problems: [...(unreadable ? [{message: unreadable + " The file uses a stack derived from the board."}] : []), ...X().validate(X().asParsed(tree), SCHEMA)]};
  }
  function snapFor(project, doc, o) {
    const snap = M().exportSnapshot(project, doc, o);
    o.snapshotResult?.(snap);
    return snap;
  }

  function baseline(project, doc, o = {}) {
    const snap = snapFor(project, doc, o), b = builder({...o, baseline: true, sequence: 0});
    const written = writeObjects(b, snap, doc, M().versionsFor(doc, snap).versions, {ident: {scope: M().SCOPE, number: doc.id}, props: boardProps(project, doc, snap)});
    const tree = dataset(b, {...o, description: o.description || "Waffle IDX baseline: " + snap.board.name},
      X().el("foundation:ProcessInstruction", {"xsi:type": "computational:EDMDProcessInstructionSendInformation"}));
    if (o.record !== false) M().recordSent(doc, snap, {reset: true, at: isoDate(o.date)});
    return finishFile(tree, M().fileBase(project, doc) + "-baseline.idx", {items: written.size, parts: snap.parts.length, holes: snap.holes.length, keepouts: snap.keepouts.length, bends: snap.bends.length}, snap.unreadable);
  }
  function changes(project, doc, o = {}) {
    const MC = M(), snap = snapFor(project, doc, MC.baselineOptions(project, doc, o)), ch = MC.changesSince(doc, snap);
    if (!ch) throw Error("Export an IDX baseline first: changes are sent relative to it.");
    // Against a derived stack the board's own regions and heights would go out as changed.
    if (snap.unreadable) throw Error(snap.unreadable + " Its changes can't be sent to MCAD.");
    const base = MC.peek(doc).baseline, seq = base.seq + 1, {versions} = MC.versionsFor(doc, snap);
    const b = builder({...o, baseline: false, sequence: seq}), want = new Set([...ch.added, ...ch.changed]);
    const written = writeObjects(b, snap, doc, versions, {ident: MC.identOf(doc, "board"), props: boardProps(project, doc, snap)}, k => want.has(k));
    const x = X(), el = x.el, entries = [];
    for (const k of ch.changed) {
      const pred = b.stub(MC.identOf(doc, k), base.versions?.[k] || 1);
      entries.push(el("computational:Changes", null, el("computational:NewItem", null, written.get(k)), el("computational:PredecessorItem", null, pred), el("computational:IsAttributeChanged", null, "false"),
        el("computational:Comment", null, "Changed in Waffle")));
    }
    for (const k of ch.added) entries.push(el("computational:Changes", null, el("computational:NewItem", null, written.get(k)), el("computational:IsAttributeChanged", null, "false"), el("computational:Comment", null, "Added in Waffle")));
    for (const k of ch.removed) {
      const pred = b.stub(MC.identOf(doc, k), base.versions?.[k] || 1);
      entries.push(el("computational:Changes", null, el("computational:PredecessorItem", null, pred), el("computational:IsAttributeChanged", null, "false"), el("computational:Comment", null, "Deleted in Waffle")));
    }
    const tree = dataset(b, {...o, description: o.description || "Waffle IDX changes " + seq + ": " + snap.board.name},
      el("foundation:ProcessInstruction", {"xsi:type": "computational:EDMDProcessInstructionSendChanges"}, entries));
    if (o.record !== false) MC.recordSent(doc, snap, {at: isoDate(o.date)});
    return finishFile(tree, MC.fileBase(project, doc) + "-changes-" + seq + ".idx", {added: ch.added.length, changed: ch.changed.length, removed: ch.removed.length, sequence: seq});
  }
  // The answer to a received file: one Changes entry per decided proposal, Accepted true or false.
  function response(project, doc, o = {}) {
    M().pcbOf(project, doc);
    const MC = M(), m = MC.peek(doc), batch = o.batch || MC.decisions(doc).at(-1)?.batch, list = MC.decisions(doc, batch);
    if (!list.length) throw Error("Accept or reject a received MCAD proposal first.");
    const b = builder({...o, baseline: false, sequence: m.baseline?.seq || 0}), x = X(), el = x.el, entries = [];
    for (const p of list) {
      const s = b.stub({scope: p.ident.scope || "", number: p.ident.number}, p.ident.version || 1, p.ref || p.label, p.instance ? [["INSTANCE", p.instance]] : []);
      entries.push(el("computational:Changes", null, el("computational:NewItem", null, s), el("computational:IsAttributeChanged", null, "false"),
        el("computational:Accepted", null, p.status === "accepted" ? "true" : "false"), el("computational:Comment", null, (p.comment ? p.comment + " · " : "") + p.label)));
    }
    const tree = dataset(b, {...o, description: o.description || "Waffle IDX response"}, el("foundation:ProcessInstruction", {"xsi:type": "computational:EDMDProcessInstructionSendChanges"}, entries));
    const nameOf = batch => (m.received || []).find(r => r.batch === batch)?.file || "", others = MC.unanswered(doc).filter(b => b !== batch);
    if (o.record === true) MC.answered(doc, [batch]);
    return finishFile(tree, MC.fileBase(project, doc) + "-response-" + batch + ".idx", {accepted: list.filter(p => p.status === "accepted").length, rejected: list.filter(p => p.status === "rejected").length, batch, file: nameOf(batch), ...(others.length && {others: others.map(b => ({batch: b, file: nameOf(b)}))})});
  }

  // ---------------------------------------------------------------- reader
  const FLEX = {BEND: "bend", BOARD_AREA_RIGID: "region", BOARD_AREA_FLEXIBLE: "region", BOARD_AREA_STIFFENER: "stiffener"};
  function read(text, opts = {}) {
    const x = X(), root = x.parse(text, {prefixes: NS, limits: opts.limits});
    if (root.local !== "EDMDDataSet") throw Error("This is not an IDX file (its root is <" + root.name + ">, not EDMDDataSet).");
    const header = x.child(root, "Header"), body = x.child(root, "Body");
    if (!body) throw Error("The IDX file has no Body.");
    const unitName = x.text(x.child(header, "GlobalUnitLength")) || "UNIT_MM", k = UNITS[unitName.toUpperCase()];
    const notes = [];
    if (k == null) throw Error("Unsupported IDX length unit " + unitName + ".");
    const byId = new Map();
    for (const c of body.children) {
      const id = c.attrs.id;
      if (id == null) continue;
      if (byId.has(id)) throw Error("Duplicate IDX id " + id + ".");
      byId.set(id, c);
    }
    const ref = (node, q) => { const t = x.text(x.child(node, q)); return t ? byId.get(t) || null : null; };
    const yes = n => /^(?:true|1)$/.test(x.text(n)); // xsd:boolean
    const val = n => { const v = x.num(n); return v == null ? null : v; };
    const okCoord = v => Number.isFinite(v) && Math.abs(v) < 1e100;
    const scaled = n => { const v = val(n); if (v == null) return null; const s = v * k; return okCoord(s) ? s : null; };
    const boundVal = n => { const v = val(n); if (v == null) return 0; const s = v * k; return okCoord(s) ? s : null; };
    const pt = n => { if (!n) return null; const X0 = scaled(x.child(n, "X")), Y0 = scaled(x.child(n, "Y")); return X0 == null || Y0 == null ? null : [X0, Y0]; };
    // A curve -> {loops: [[x,y]...] in its own frame (Y up), circle?: {c, d}, arcs: count}
    const curveCache = new Map();
    // Every shape copies its curve's points: a budget stops a small file from referencing one
    // large curve a million times (reference amplification, security review).
    let budget = 4000000;
    function curve(node, depth = 0) {
      if (!node || depth > 8) return null;
      if (curveCache.has(node)) return curveCache.get(node);
      let r = null;
      const kind = node.local, type = x.typeOf(node, NS);
      if (kind === "PolyLine" || /PolyLine$/.test(type)) {
        const pts = x.children(node, "Point").map(p => pt(byId.get(x.text(p))));
        if (pts.every(Boolean)) r = {pts, closed: pts.length > 2 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 1e-6};
      } else if (kind === "CircleCenter" || /CircleCenter$/.test(type)) {
        const c = pt(ref(node, "CenterPoint")), d = scaled(x.child(node, "Diameter"));
        if (c && d != null && d > 0) r = {circle: {c, d}, pts: ring(c, d / 2), closed: true};
      } else if (kind === "Circle3Point" || /Circle3Point$/.test(type)) {
        const a = pt(ref(node, "Point1")), b = pt(ref(node, "Point2")), c = pt(ref(node, "Point3")), cc = a && b && c && G.WaffleGeometry.circle3(a, b, c);
        if (cc && okCoord(cc.c[0]) && okCoord(cc.c[1]) && okCoord(cc.r) && cc.r > 0) r = {circle: {c: cc.c, d: 2 * cc.r}, pts: ring(cc.c, cc.r), closed: true};
      } else if (kind === "Arc" || /Arc$/.test(type)) {
        const a = pt(ref(node, "StartPoint")), m = pt(ref(node, "MidPoint")), b = pt(ref(node, "EndPoint"));
        if (a && m && b) { const pts = arcPoints(a, m, b); r = {pts, arcs: [{a, m, b, from: 0, to: pts.length - 1}], closed: false}; }
      } else if (kind === "Line" || /Line$/.test(type)) {
        const a = pt(ref(node, "Point")) || pt(ref(node, "StartPoint")), b = pt(ref(node, "EndPoint"));
        if (a && b) r = {pts: [a, b], closed: false};
      } else if (kind === "CompositeCurve" || /CompositeCurve$/.test(type)) {
        const pts = [], arcs = [];
        for (const c of x.children(node, "Curve")) {
          const s = curve(byId.get(x.text(c)), depth + 1);
          // Without one of its pieces it is another curve.
          if (!s?.pts.length) { curveCache.set(node, null); return null; }
          const seq = s.pts.slice();
          const joined = pts.length && Math.hypot(pts.at(-1)[0] - seq[0][0], pts.at(-1)[1] - seq[0][1]) < 1e-6, from = joined ? pts.length - 1 : pts.length;
          if (joined) seq.shift();
          if (pts.length + seq.length > 100000) throw Error("An IDX curve has more than 100000 points.");
          for (const a of s.arcs || []) arcs.push({...a, from: from + a.from, to: from + a.to});
          for (const q of seq) pts.push(q);
        }
        r = {pts, arcs, closed: pts.length > 2 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 1e-6};
      }
      if (r && r.pts.length > 100000) throw Error("An IDX curve has more than 100000 points.");
      curveCache.set(node, r);
      return r;
    }
    // An item's shapes, [{pts (closed, Y up), circle, inverted, z0, z1}], with those of the items inside it at their places.
    // unread: how many of them could not be read, [solid ones, openings].
    function shapesOf(item, depth = 0) {
      const out = [], unread = [0, 0];
      const spend = n => { if ((budget -= n) < 0) throw Error("The IDX file's shapes expand to more than 4000000 outline points."); };
      spend(1);
      for (const s of x.children(item, "Shape")) {
        const se = byId.get(x.text(s)), element = se?.local === "ShapeElement", inverted = element && yes(x.child(se, "Inverted")), cs = element ? ref(se, "DefiningShape") : se;
        const z0 = boundVal(x.child(cs, "LowerBound")), z1 = boundVal(x.child(cs, "UpperBound"));
        if (z0 == null || z1 == null) { unread[+inverted]++; continue; }
        const elems = cs ? x.children(cs, "DetailedGeometricModelElement") : [];
        for (const e of elems.length ? elems : [null]) {
          const c = e && curve(byId.get(x.text(e)));
          if (!c || c.pts.length < 3) { unread[+inverted]++; continue; }
          spend(c.pts.length);
          let pts = c.pts.slice();
          if (c.closed && pts.length > 3) pts.pop();
          out.push({pts, circle: c.circle || null, arcs: c.arcs || [], inverted, z0, z1});
        }
      }
      for (const [inst, target] of inside(item)) if (!target.attrs.geometryType) { // one of a type is an object of its own
        if (depth > 7) { unread[0]++; continue; }
        const T = xfOf(inst), z = boundVal(x.child(inst, "zOffset"));
        if (!T || z == null) { unread[0]++; continue; }
        const at = p => apply(T, p), sh = shapesOf(target, depth + 1);
        for (const s of sh.shapes) {
          const pts = s.pts.map(at), nz0 = s.z0 + z, nz1 = s.z1 + z;
          if (!okCoord(nz0) || !okCoord(nz1) || !pts.every(p => okCoord(p[0]) && okCoord(p[1]))) { unread[+s.inverted]++; continue; }
          const circle = s.circle && {...s.circle, c: at(s.circle.c)};
          if (circle && (!okCoord(circle.c[0]) || !okCoord(circle.c[1]))) { unread[+s.inverted]++; continue; }
          out.push({...s, pts, circle, arcs: s.arcs.map(a => ({...a, a: at(a.a), m: at(a.m), b: at(a.b)})), z0: nz0, z1: nz1});
        }
        sh.unread.forEach((n, i) => { unread[i] += n; });
      }
      return {shapes: out, unread};
    }
    const ident = node => {
      const id = x.child(node, "Identifier");
      if (!id) return null;
      return {scope: x.text(x.child(id, "SystemScope")), number: x.text(x.child(id, "Number")), version: +x.text(x.child(id, "Version")) || undefined};
    };
    const props = node => {
      const out = {};
      for (const u of x.children(node, "UserProperty")) { const key = x.text(x.child(x.child(u, "Key"), "ObjectName")); if (key) out[key.toUpperCase()] = x.text(x.child(u, "Value")); }
      return out;
    };
    const xfOf = inst => {
      const t = x.child(inst, "Transformation");
      if (!t) return {xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0};
      const n = q => { const v = x.num(x.child(t, q)); return v == null ? 0 : v; };
      const xx = n("xx"), xy = n("xy"), yx = n("yx"), yy = n("yy"), tx = n("tx") * k, ty = n("ty") * k;
      if (![xx, xy, yx, yy].every(okCoord) || !okCoord(tx) || !okCoord(ty)) return null;
      return {xx, xy, yx, yy, tx, ty};
    };
    // A shape's exact contour on the board (Y down): the arcs as the file states them, straight edges between.
    function contourOf(s, T) {
      const at = p => { const q = apply(T, p); return [q[0], -q[1]]; };
      if (s.circle) return [G.WaffleBoardShape.arc(at(s.circle.c), s.circle.d / 2, 0, 360, true)];
      const edges = [], point = i => at(s.pts[i % s.pts.length]);
      let i = 0;
      for (const arc of s.arcs) {
        for (; i < arc.from; i++) edges.push({a: point(i), b: point(i + 1)});
        const a = point(arc.from), b = point(arc.to);
        edges.push({a, b, arc: G.WaffleGeometry.arcFrom3(a, at(arc.m), b)});
        i = arc.to;
      }
      for (; i < s.pts.length - 1; i++) edges.push({a: point(i), b: point(i + 1)});
      return M().contourOf(edges);
    }

    // The change list (SendChanges): which items are new, which were removed.
    const instr = x.child(root, "ProcessInstruction"), itype = instr ? x.typeOf(instr, NS) : "";
    const kind = /SendChanges/.test(itype) ? "changes" : /SendInformation/.test(itype) || !itype ? "baseline" : /Accept|Response/i.test(itype) ? "response" : "baseline";
    const rows = [];
    for (const c of x.children(instr, "Changes")) {
      const inner = x.children(c, "Change");
      for (const r of inner.length ? inner : [c]) rows.push(r);
    }
    const listed = new Map(), removed = [], responses = []; // listed: a new item -> its predecessor's identifier
    for (const r of rows) {
      const nw = ref(r, "NewItem"), pred = ref(r, "PredecessorItem"), acc = x.child(r, "Accepted");
      if (acc) { const it = nw || pred; responses.push({ident: it ? ident(it) : null, accepted: yes(acc), comment: x.text(x.child(r, "Comment")).slice(0, 500)}); continue; }
      if (nw) listed.set(nw, pred && ident(pred));
      else if (pred) { const i = ident(pred); if (i) removed.push(i); }
    }
    const isResponse = responses.length > 0 && listed.size === 0;
    const design = {source: "idx", kind: isResponse ? "response" : kind, full: kind === "baseline" && !isResponse, parts: [], holes: [], keepouts: [], flex: [], removed, responses, notes,
      board: null, header: {system: x.text(x.child(header, "CreatorSystem")), creator: x.text(x.child(header, "CreatorName")), transaction: x.text(x.child(header, "Description")).slice(0, 200)}};
    if (isResponse) return design;

    const placedItems = [];
    let skipped = 0;
    const referenced = new Set(), items = x.children(body, "Item"), inside = it => x.children(it, "ItemInstance").map(inst => [inst, ref(inst, "Item")]).filter(([, target]) => target);
    for (const it of items) for (const [, target] of inside(it)) referenced.add(target);
    // Items with a geometry type: placed through their instances (assembly) or directly (single).
    for (const it of items) {
      if (rows.length && kind === "changes" && !listed.has(it)) continue;
      const type = String(it.attrs.geometryType || "").toUpperCase(), insts = inside(it), id0 = ident(it), from = listed.get(it)?.version;
      if (id0 && from) id0.from = from;
      const common = {ident: id0, itemName: x.text(x.child(it, "Name")), source: id0?.number || it.attrs.id, places: insts.length};
      for (const [inst, target] of insts) {
        const T = xfOf(inst), name = x.text(x.child(x.child(inst, "InstanceName"), "ObjectName")), zRaw = x.num(x.child(inst, "zOffset")), z = zRaw == null ? null : zRaw * k;
        if (!T || (z != null && !okCoord(z))) {
          (design.unread ||= []).push({ident: id0});
          notes.push("Item " + common.source + " has an out-of-range placement transform and was skipped.");
          continue;
        }
        // An assembly of assemblies (a device with the board in it) places the board: its items are read on their own. An item
        // of a geometry type is what it says, also when its package is an assembly.
        if (!type && inside(target).length) { (design.occurrences ||= []).push({instance: inst.attrs.id, name, x: T.tx, y: -T.ty, angle: -Math.atan2(T.yx, T.xx) / D2R}); continue; }
        placedItems.push({...common, T, single: target, name, instance: inst.attrs.id, z, props: {...props(target), ...props(inst), ...props(it)}, type: type || String(target.attrs.geometryType || "").toUpperCase()});
      }
      if (!insts.length && !referenced.has(it) && type) placedItems.push({...common, T: {xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0}, single: it, name: common.itemName, z: null, props: props(it), type});
    }
    // What was left out or simplified, by what is said of it: [identifiers].
    const said = {}, say = (what, pl) => (said[what] ||= []).push(pl.source), unreadable = (what, pl) => { say(what, pl); (design.unread ||= []).push({ident: pl.ident}); };
    for (const pl of placedItems) {
      const {shapes: sh, unread} = shapesOf(pl.single), t = pl.type;
      if (t === "BOARD_OUTLINE") readBoard(design, pl, sh, unread, contourOf, opts);
      else if (t === "COMPONENT" || t === "COMPONENT_MECHANICAL" || (!t && x.child(pl.single, "PackageName"))) readComponent(design, pl, sh);
      else if (t === "HOLE_PLATED" || t === "HOLE_NON_PLATED") readHole(design, pl, sh, unread, {say, unreadable, opts});
      else if (/^KEEP(OUT|IN)_AREA_/.test(t)) readArea(design, pl, sh, unread, {say, unreadable, opts});
      else if (FLEX[t]) readFlex(design, pl, sh, unread, unreadable);
      else {
        if (/^(FILLED_)?VIA$/.test(t)) { const c = apply(pl.T, sh[0]?.circle?.c || [0, 0]); if (okCoord(c[0]) && okCoord(c[1])) (design.vias ||= []).push({ident: pl.ident, x: c[0], y: -c[1]}); }
        skipped++;
        opts.trace?.omitted("IDX geometry", pl.source, "The " + String(t).slice(0, 80) + " geometry has no mechanical change proposal.");
      }
    }
    for (const [what, ids] of Object.entries(said)) notes.push(what.replace("#", ids.length > 1 ? ids.length + " items" : "1 item") + ": " + ids.slice(0, 5).join(", ") + (ids.length > 5 ? " and " + (ids.length - 5) + " more" : "") + ".");
    if (skipped) notes.push(skipped + " IDX item" + (skipped === 1 ? "" : "s") + " (vias, other board areas and outlines) were read but have nothing to propose.");
    return design;
  }
  // ---- one placed item of each kind. pl: {ident, source, T, single, type, name, itemName, instance, places, z, props}; sh: its shapes; unread: how many
  // more it has that could not be read, [solid ones, openings]. What is left of an object without one of them is not its shape.
  const apply = (T, p) => [T.xx * p[0] + T.xy * p[1] + T.tx, T.yx * p[0] + T.yy * p[1] + T.ty];
  const world = (pl, s) => s.pts.map(p => apply(pl.T, p)), down = P => P.map(p => [p[0], -p[1]]);
  const finPts = P => P.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) < 1e100 && Math.abs(p[1]) < 1e100);
  const LEFT = "The shape of # could not be read, so the board keeps its own";
  function readBoard(design, pl, sh, [solid, openings], contourOf, opts) {
    const solids = sh.filter(s => !s.inverted), outer = solids.map(s => ({s, a: Math.abs(area(s.pts))})).sort((a, b) => b.a - a.a)[0]?.s;
    // Which of the solid shapes is the outline is known only with all of them.
    if (solid) { opts.trace?.omitted("Mechanical board profile", pl.source, "One of its shapes could not be read."); design.notes.push("A shape of the board could not be read, so the board keeps its own outline and cutouts."); return; }
    if (!outer) { opts.trace?.omitted("Mechanical board profile", pl.source, "No closed outline could be read."); design.notes.push("The board outline item has no closed outline."); return; }
    const outerWorld = world(pl, outer);
    if (!finPts(outerWorld)) { opts.trace?.omitted("Mechanical board profile", pl.source, "Its coordinates are out of range."); design.notes.push("A shape of the board could not be read, so the board keeps its own outline and cutouts."); return; }
    const cuts = [...sh.filter(s => s.inverted), ...solids.filter(s => s !== outer)], own = pl.ident?.scope === M().SCOPE && pl.ident.number !== "board" ? pl.ident.number : null;
    const cutWorlds = openings ? null : cuts.map(s => world(pl, s));
    if (cutWorlds && cutWorlds.some(w => !finPts(w))) { openings++; }
    if (openings) { opts.trace?.omitted("Mechanical board cutout", pl.source, "A cutout could not be read."); design.notes.push(M().unreadCutouts(openings)); }
    const thick = outer.z1 - outer.z0;
    design.board = {ident: pl.ident, name: pl.itemName, document: pl.props.DOCUMENT_ID || own, outline: down(outerWorld), cutouts: openings ? null : cutWorlds.map(down), thickness: Number.isFinite(thick) && thick > 0 ? thick : null,
      contour: contourOf(outer, pl.T), ...(!openings && {cutoutContours: cuts.map(s => contourOf(s, pl.T))})};
  }
  function readComponent(design, pl, sh) {
    const T = pl.T, det = T.xx * T.yy - T.xy * T.yx, theta = Math.atan2(T.yx, T.xx) / D2R;
    const side = det < 0 || /^BOT/i.test(pl.props.SIDE || "") ? "Bottom" : "Top";
    let top = -Infinity, bot = Infinity;
    for (const s of sh) {
      if (s.z1 > top) top = s.z1;
      if (s.z0 < bot) bot = s.z0;
    }
    const h = !sh.length ? null : top > 0 ? top : -bot;
    // In a file of Waffle itself the outline is as the component lies on the side stated beside it.
    const drawn = design.header.system === "Waffle" && pl.props.SIDE && (/^BOT/i.test(pl.props.SIDE) ? "Bottom" : "Top");
    design.parts.push({...(drawn && {drawn}), ident: pl.ident, ref: pl.props.REFDES || pl.name || pl.itemName, x: T.tx, y: -T.ty, angle: -theta, side, mechanical: pl.type === "COMPONENT_MECHANICAL",
      height: Number.isFinite(h) ? h : null, seat: pl.z, instance: pl.instance, places: pl.places});
  }
  function readHole(design, pl, sh, [solid, openings], {say, unreadable, opts}) {
    const [s] = sh;
    if (!s || solid || openings) { opts.trace?.omitted("Drilled hole", pl.source, "The hole has no readable shape."); unreadable(LEFT + " hole", pl); return; }
    if (sh.length > 1) say("Only the first shape was read of # with several hole shapes", pl);
    // A slot (stadium): two semicircles of one radius. Its ends are their centres.
    const semi = s.circle || s.arcs.length !== 2 ? [] : s.arcs.map(a => {
      const [p, m, q] = [a.a, a.m, a.b].map(v => apply(pl.T, v)), o = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], r = Math.hypot(p[0] - q[0], p[1] - q[1]) / 2;
      return Math.abs(Math.hypot(m[0] - o[0], m[1] - o[1]) - r) <= 1e-4 ? {o, r} : null;
    });
    const slot = semi.length === 2 && semi[0] && semi[1] && Math.abs(semi[0].r - semi[1].r) <= 1e-4 ? semi.map(e => e.o) : null;
    let c, d;
    if (s.circle) { c = apply(pl.T, s.circle.c); d = s.circle.d; }
    else if (slot) { c = [(slot[0][0] + slot[1][0]) / 2, (slot[0][1] + slot[1][1]) / 2]; d = semi[0].r + semi[1].r; }
    else { const b = bounds(world(pl, s)); c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; d = Math.min(b[2] - b[0], b[3] - b[1]); design.notes.push("A non-circular hole was read as its inscribed diameter."); }
    if (!Number.isFinite(c[0]) || !Number.isFinite(c[1]) || !Number.isFinite(d) || !(d > 0) || Math.abs(c[0]) >= 1e100 || Math.abs(c[1]) >= 1e100 || d >= 1e100) {
      opts.trace?.omitted("Drilled hole", pl.source, "The hole coordinates or diameter are out of range."); unreadable(LEFT + " hole", pl); return;
    }
    const hole = {ident: pl.ident, x: c[0], y: -c[1], d, plated: pl.type === "HOLE_PLATED", ...(slot && {slot: slot.map(o => [o[0], -o[1]])})};
    design.holes.push(hole);
    if (!s.circle && !slot) opts.trace?.approximate(hole, "The non-circular hole was read as its inscribed diameter.");
  }
  // Each outer loop of an area is an area of its own, together they are one object (WaffleMCAD.areasOf). offset: its zOffset.
  function readArea(design, pl, sh, [solid, openings], {say, unreadable, opts}) {
    const outer = sh.filter(s => !s.inverted), t = pl.type;
    if (!outer.length || solid) { opts.trace?.omitted("Mechanical keep-out", pl.source, "The keep-out has a boundary that could not be read."); unreadable(LEFT + " keep-out or keep-in", pl); return; }
    const worlds = outer.map(s => world(pl, s));
    if (worlds.some(w => !finPts(w))) { opts.trace?.omitted("Mechanical keep-out", pl.source, "The keep-out coordinates are out of range."); unreadable(LEFT + " keep-out or keep-in", pl); return; }
    if (outer.length < sh.length || openings) say("Openings were not kept, so the area covers them, in # (keep-outs and keep-ins)", pl);
    const kind = Object.keys(KEEP).find(k => KEEP[k] === t) || (/^KEEPIN/.test(t) ? "keepin" : "other"), type = KEEP[kind] !== t && GEOMETRY_TYPES.includes(t);
    if (type) say("Waffle keeps # of a kind it does not check (" + t + ")", pl);
    const areas = outer.map((s, i) => ({points: down(worlds[i]), z0: s.z0, z1: s.z1 >= 999 ? null : s.z1}));
    const item = {ident: pl.ident, kind, ...(type && {type: t}), ...areas[0], ...(pl.z != null && {offset: pl.z}), layer: pl.props.LAYER && pl.props.LAYER !== "All" ? WaffleLayers.keyed(pl.props.LAYER) : null, ...(areas.length > 1 && {areas})};
    design.keepouts.push(item);
    if (sh.some(s => s.circle || s.arcs.length)) opts.trace?.approximate(item, "The keep-out's curved edges were sampled into a polygon.");
  }
  function readFlex(design, pl, [s], [solid, openings], unreadable) {
    if (!s || solid || openings) { unreadable(LEFT + " bend, region or stiffener", pl); return; }
    const w = world(pl, s);
    if (!finPts(w)) { unreadable(LEFT + " bend, region or stiffener", pl); return; }
    const number = v => v != null && v !== "" && Number.isFinite(+v) ? +v : null, l = String(pl.props.BEND_LINE || "").trim().split(/\s+/).map(Number);
    design.flex.push({ident: pl.ident, kind: FLEX[pl.type], name: pl.itemName, area: down(w), z: [s.z0, s.z1],
      ...(pl.type === "BEND" ? {angle: number(pl.props.BEND_ANGLE), radius: number(pl.props.BEND_RADIUS), line: l.length === 4 && l.every(Number.isFinite) ? down([[l[0], l[1]], [l[2], l[3]]]) : null}
        : pl.type === "BOARD_AREA_STIFFENER" ? {} : {flex: pl.type === "BOARD_AREA_FLEXIBLE"})});
  }
  function area(P) { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
  function bounds(P) { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const p of P) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); } return b; }
  // A full circle ends on its start point, like a closed PolyLine: shapesOf drops that one repeat.
  const ring = (c, r) => M().projectArc(c, r, 0, 360, 16, 1024);
  // Points along the arc a -> m -> b (Y up), ending at b; a straight line when the three are collinear.
  function arcPoints(a, m, b) {
    const k = G.WaffleGeometry.through3(a, m, b);
    if (!k || !Number.isFinite(k.r) || !(k.r > 0) || !Number.isFinite(k.c[0]) || !Number.isFinite(k.c[1])) return [a, b];
    const out = M().projectArc(k.c, k.r, k.start, k.sweep, 2, 1024);
    out[0] = a; out[out.length - 1] = b;
    return out;
  }
  function validate(input) {
    const x = X(), tree = typeof input === "string" ? x.parse(input, {prefixes: NS}) : input;
    return x.validate(tree, SCHEMA);
  }
  return Object.freeze({NS, SCHEMA, GEOMETRY_TYPES, UNITS, baseline, changes, response, read, validate, bendZone, arcPoints});
})();
