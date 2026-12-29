"use strict";
// A small board for the ECAD-MCAD tests (mcad-idx, mcad-step, mcad-idf): a 60 x 40 mm outline with a
// rounded corner and a rectangular cutout, three components (one on the bottom, one locked), a plated
// and a non-plated mounting hole, a component keep-out with a height and a copper keep-out.
globalThis.mcadBoard = function mcadBoard() {
  const A = Waffle, BS = WaffleBoardShape;
  const body = (w, h, height) => ({kind: "path", layer: "Mechanical 13", closed: true, points: [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]});
  const lib = [
    {id: "res", name: "R0603", prefix: "R", footprint: {name: "R0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9}], shapes: [body(1.6, 0.8)], height: 0.5}},
    {id: "qfn", name: "QFN16", prefix: "U", footprint: {name: "QFN16", pads: [{number: "1", x: -1.4, y: -0.75, w: 0.6, h: 0.3}, {number: "2", x: 1.4, y: 0.75, w: 0.6, h: 0.3}], shapes: [body(3, 3)], height: 0.9}},
    {id: "conn", name: "JST", prefix: "J", footprint: {name: "JST-2", pads: [{number: "1", x: -1, y: 0, w: 1.6, h: 1.6, drill: 0.9}, {number: "2", x: 1, y: 0, w: 1.6, h: 1.6, drill: 0.9},
      {number: "", x: 0, y: 2, w: 1.2, h: 1.2, drill: 1.2, plated: false}], shapes: [body(6, 4.5)], height: 6}}
  ];
  const doc = A.sheet("pcb", "Board");
  doc.id = "pcb1";
  BS.apply(doc, {contour: [BS.line([0, 0], [55, 0]), BS.arc([55, 5], 5, 90, 0, false), BS.line([60, 5], [60, 40]), BS.line([60, 40], [0, 40]), BS.line([0, 40], [0, 0])],
    cutouts: [[BS.line([20, 15], [30, 15]), BS.line([30, 15], [30, 22]), BS.line([30, 22], [20, 22]), BS.line([20, 22], [20, 15])]]}, "test");
  doc.items.push(
    {id: "pR1", kind: "part", def: "res", ref: "R1", value: "10k", x: 10, y: 10, angle: 0},
    {id: "pU1", kind: "part", def: "qfn", ref: "U1", value: "MCU", x: 40, y: 12, angle: 90, layer: "Bottom"},
    {id: "pJ1", kind: "part", def: "conn", ref: "J1", value: "PWR", x: 45, y: 32, angle: 180, locked: true},
    {id: "h1", kind: "pad", number: "", x: 4, y: 36, w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", net: "", plated: false},
    {id: "h2", kind: "pad", number: "", x: 56, y: 36, w: 4, h: 4, drill: 3, shape: "round", layer: "Multi", net: "GND"},
    {id: "k1", kind: "graphic", layer: "Keepout", points: [[5, 20], [15, 20], [15, 30], [5, 30]], fill: true, closed: true, width: 0, mcadKind: "component", mcadZ: [0, 2.5]},
    {id: "k2", kind: "graphic", layer: "Top", keepout: true, points: [[35, 25], [40, 25], [40, 30], [35, 30]], fill: true, closed: true, width: 0}
  );
  return {name: "MCADTest", format: "atrium", version: 1, formatVersion: "1.3", library: lib, documents: [doc]};
};
// A change file as a mechanical tool writes it. rows: {id, scope, ref, type, x, y (Waffle), angle, side, z (zOffset), ver, pred,
// removed, d or shapes: [{points (Waffle) or d, z0, z1, inverted}], at: more places [[x, y], ...], props}. opt: {unit, full}.
globalThis.mcadFile = (rows, opt = {}) => {
  const el = WaffleXML.el, val = (q, v) => el(q, null, el("property:Value", null, v)), body = [], changes = [];
  let n = 0;
  const put = (tag, type, ...content) => { const id = "n" + ++n; body.push(el("foundation:" + tag, type ? {id, ...type} : {id}, ...content)); return id; };
  const xsi = type => ({"xsi:type": type}), ident = (r, version) => el("pdm:Identifier", null, el("foundation:SystemScope", null, r.scope || "ATRIUM"), el("foundation:Number", null, r.id), version && el("foundation:Version", null, version));
  const point = (x, y) => put("CartesianPoint", xsi("d2:EDMDCartesianPoint"), val("d2:X", x), val("d2:Y", -y));
  const item = (r, version) => put("Item", null, el("foundation:Name", null, r.ref || r.id), el("pdm:ItemType", null, "assembly"), ident(r, version));
  for (const r of rows) {
    if (r.removed) { changes.push(el("computational:Changes", null, el("computational:PredecessorItem", null, item(r, r.ver || 1)))); continue; }
    const shapes = (r.shapes || [{d: r.d || 2}]).map(s => {
      const ring = s.points?.map(q => point(...q)), curve = ring ? put("PolyLine", xsi("d2:EDMDPolyLine"), [...ring, ring[0]].map(q => el("d2:Point", null, q))) :
        put("CircleCenter", xsi("d2:EDMDCircleCenter"), el("d2:CenterPoint", null, point(0, 0)), val("d2:Diameter", s.d));
      const set = put("CurveSet2d", xsi("d2:EDMDCurveSet2d"), val("d2:LowerBound", s.z0 ?? 0), val("d2:UpperBound", s.z1 ?? 1.6), el("d2:DetailedGeometricModelElement", null, curve));
      return put("ShapeElement", null, el("pdm:ShapeElementType", null, "FeatureShapeElement"), el("pdm:Inverted", null, s.inverted ? "true" : "false"), el("pdm:DefiningShape", null, set));
    });
    const single = put("Item", null, el("pdm:ItemType", null, "single"), shapes.map(s => el("pdm:Shape", null, s)));
    const t = -(r.angle || 0) * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), below = r.side === "Bottom";
    const places = [[r.x || 0, r.y || 0], ...r.at || []].map(([x, y]) => el("pdm:ItemInstance", {id: "i" + ++n}, el("pdm:Item", null, single), el("pdm:Transformation", null, el("pdm:TransformationType", null, "d2"),
      el("pdm:xx", null, c), el("pdm:xy", null, below ? s : -s), el("pdm:yx", null, s), el("pdm:yy", null, below ? -c : c), val("pdm:tx", x), val("pdm:ty", -y)), r.z != null && val("pdm:zOffset", r.z)));
    const it = put("Item", {geometryType: r.type || "COMPONENT"}, el("foundation:Name", null, r.ref || r.id), el("pdm:ItemType", null, "assembly"), ident(r, r.ver ?? 2), ...places,
      Object.entries(r.props || {}).map(([k, v]) => el("foundation:UserProperty", xsi("property:EDMDUserSimpleProperty"), el("property:Key", null, el("foundation:ObjectName", null, k)), el("property:Value", null, v))));
    changes.push(el("computational:Changes", null, el("computational:NewItem", null, it), r.pred && el("computational:PredecessorItem", null, item(r, r.pred))));
  }
  return WaffleXML.write(el("foundation:EDMDDataSet", null, el("foundation:Header", xsi("foundation:EDMDHeader"), el("foundation:CreatorSystem", null, "MCAD"), el("foundation:GlobalUnitLength", null, opt.unit || "UNIT_MM"),
    el("foundation:CreationDateTime", null, "2026-12-26T00:00:00Z")), el("foundation:Body", xsi("foundation:EDMDDataSetBody"), body), opt.full ? el("foundation:ProcessInstruction", xsi("computational:EDMDProcessInstructionSendInformation")) :
    el("foundation:ProcessInstruction", xsi("computational:EDMDProcessInstructionSendChanges"), changes)), {namespaces: WaffleIDX.NS});
};
