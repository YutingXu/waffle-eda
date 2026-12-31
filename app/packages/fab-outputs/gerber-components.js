"use strict";
// Gerber X3 component files (Ucamco, The Gerber Layer Format Specification 2022.02, 5.6.10, 5.6.13 to 5.6.16 and
// 6.9) and the Gerber job file that names them. fab-outputs.js plans both when its option `x3` is on.
//
// A component file has one flash at the centroid of each fitted component, which carries what is known of the part,
// its outline, and one flash per pin. Placement comes from the pick and place writer, before the angle corrections of
// an assembler: the specification sets the rotation (.CRot) itself. It counts counter-clockwise from the top on both
// sides, and at zero a bottom part is the top one turned over left to right (the picture in 5.6.16).
globalThis.WaffleGerberComponents = (() => {
  const A = Waffle, F = WaffleFabOutputs, PCB = WafflePCBAppearance, field = F.x2Field;
  const turn = Math.PI / 180;
  // The specification gives these apertures as text, in the units of the file.
  const APERTURES = {mm: {main: "C,0.300", outline: "C,0.100", key: "P,0.360X4X0.0", pin: "C,0.100"},
    in: {main: "C,0.012", outline: "C,0.004", key: "P,0.014X4X0.0", pin: "C,0.004"}};
  // What the outline shows, by what bodyLoop (part-body.js) found drawn. The extents of the pads alone are no outline.
  const OUTLINES = {outline: "Body", courtyard: "Courtyard"};
  const MOUNTS = {smd: "SMD", through: "TH"};

  // The object attributes of a component file, in the order they are written.
  const ATTRIBUTES = ["C", "CRot", "CMfr", "CMPN", "CVal", "CMnt", "CFtp", "CHgt", "CSup", "P", "N"];
  const fileFunction = (model, side) => "Component," + (side === "Top" ? "L1,Top" : "L" + model.stack.length + ",Bot");

  // A part's outline on the board, as the edges the Gerber writer draws. The loop is in the part's frame with Y up.
  function outlineOf({item, fp}) {
    const body = WafflePartBody.bodyLoop(A.pcbMirror.placed(item, fp).footprint);
    if (!body || !OUTLINES[body.from]) return null;
    const angle = -(item.angle || 0), c = Math.cos(angle * turn), s = Math.sin(angle * turn);
    const at = ([x, y]) => [item.x + x * c - y * s, item.y - x * s - y * c];
    const bearing = (p, centre) => Math.atan2(p[1] - centre[1], p[0] - centre[0]) / turn + angle;
    return {type: OUTLINES[body.from], contour: body.loop.map(e => e.c
      ? {kind: "arc", c: at(e.c), r: e.r, start: bearing(e.a, e.c), end: bearing(e.b, e.c), ccw: e.ccw}
      : {kind: "line", a: at(e.a), b: at(e.b)})};
  }

  // Height of a fitted part for .CHgt: honors variant Height parameter overrides, variant alternate defs, and stored extruded bodies3d.
  function heightOf(model, item, def, fp) {
    const V = globalThis.WaffleVariants, active = V?.find?.(model.project, model.project?.variantApplied);
    const entry = active && V.partEntry?.(active, item);
    const altDef = V?.modelDef?.(model.project, item, model.defs) || null;
    const effDef = altDef || def, effFp = altDef ? (A.resolveFootprint ? A.resolveFootprint(altDef, item) : altDef.footprint) || fp : fp;
    const override = entry && (WafflePartBody.paramHeight({parameters: entry.params}, null) || WafflePartBody.paramHeight({parameters: entry.alternate?.params}, null));
    if (override) return override;
    const bodies = altDef ? effFp?.bodies3d : item.bodies3d?.length ? item.bodies3d : effFp?.bodies3d;
    const extruded = (bodies || []).reduce((m, b) => b && b.type !== "step" && b.hidden !== true && Number.isFinite(b.maxZ) ? Math.max(m, b.maxZ) : m, 0);
    if (extruded > 0) return extruded;
    return WafflePartBody.paramHeight(altDef ? {...item, height: undefined, model3d: undefined} : item, effDef);
  }

  // The film of one side, for the Gerber writer. rows: the fitted parts (pick-and-place.js fittedPlacements).
  function layer(model, side, title, o, rows) {
    const list = WafflePickAndPlace.computePlacements(model, {...o, pnpBottomConvention: "top-view-add180", pnpDirection: "ccw"}, rows.filter(p => p.side === side)).placements;
    const apertures = APERTURES[o.units], readParams = globalThis.WaffleVariants.appliedParameters(model.project, model.defs) || A.partParameters.parameters;
    const pinName = F.pinNamer(model.defs), refs = new Map(), features = [];
    for (const p of list) {
      const {item, def, fp} = p, C = field(String(p.ref ?? "").trim()) || "UNNAMED";
      refs.set(C, (refs.get(C) || 0) + 1);
      const data = A.partParameters.fieldOf(readParams(item, def)), height = heightOf(model, item, def, fp);
      const text = v => field(String(v ?? "").trim()) || null;
      const supplier = text(data.supplier), order = text(data.supplierPn);
      features.push({t: "flash", at: p.centroid, aperture: apertures.main, fn: "ComponentMain", attributes: {C, CRot: String(+p.sideRotation.toFixed(6)),
        CMfr: text(data.manufacturer), CMPN: text(data.mpn || p.mpn), CVal: text(p.value), CMnt: MOUNTS[PCB.mountOf(fp, item)] || "Other", CFtp: text(p.footprint),
        CHgt: height ? String(+(o.units === "in" ? height / 25.4 : height).toFixed(6)) : null, CSup: supplier && order ? supplier + "," + order : null}});
      const outline = outlineOf(p);
      if (outline) features.push({t: "contour", contour: outline.contour, aperture: apertures.outline, fn: "ComponentOutline," + outline.type, attributes: {C}});
      for (const pad of fp.pads || []) {
        const number = String(pad.number ?? "").trim(), pin = field(number);
        if (!pin || pad.kind === "via" || pad.thermalVia) continue;
        const pName = field(pinName(item, number)), key = /^A?1$/i.test(number);
        features.push({t: "flash", at: PCB.padCenter(pad, item), aperture: key ? apertures.key : apertures.pin, fn: "ComponentPin",
          attributes: {C, P: C + "," + pin + (pName ? "," + pName : ""), N: field(PCB.padNet(pad, item)) || "N/C"}});
      }
    }
    return {title, fileFunction: fileFunction(model, side), polarity: "Positive", attributes: ATTRIBUTES, projectId: projectIdOf(model, o), features,
      count: list.length, warnings: [...refs].filter(([, n]) => n > 1).map(([ref, n]) => n + " fitted components on the " + side.toLowerCase() + " side are named " + ref +
        ". A component file tells components apart by designator, so give each its own.")};
  }

  function projectIdOf(model, o) {
    const stripCtrl = s => String(s ?? "").replace(/[\x00-\x1f\x7f]/g, "");
    const name = stripCtrl(model.doc.name);
    const revision = stripCtrl(o.revision ?? WaffleRevisionRecord.working(model.project)?.letter.trim() ?? "");
    return {Name: field(name) ? name : "Board", GUID: WaffleUUID.v5(model.doc.id), Revision: revision};
  }
  function materialStackup(board, model, round) {
    if (!WaffleStackup.stored?.(board)) return null;
    const layers = model.physicalStack?.layers || WaffleStackup.get(board, model.defs)?.layers || [];
    if (!layers.length) return null;
    let seenCu = 0;
    return layers.map(l => {
      const topSide = seenCu === 0;
      if (WaffleStackup.isCopper(l)) seenCu++;
      const Type = l.type === "Overlay" ? "Legend"
        : l.type === "Solder Mask" ? "SolderMask"
        : l.type === "Coverlay" ? "CoverLay"
        : WaffleStackup.isCopper(l) ? "Copper"
        : l.type === "Dielectric" ? "Dielectric"
        : "Other";
      const fallbackName = l.type === "Overlay" ? (topSide ? "Top Silk Screen" : "Bottom Silk Screen")
        : l.type === "Solder Mask" ? (topSide ? "Top Solder Mask" : "Bottom Solder Mask") : "";
      const entry = {Type};
      if (l.name || fallbackName) entry.Name = l.name || fallbackName;
      if (l.material) entry.Material = l.material;
      if (Number.isFinite(l.thickness) && l.thickness > 0) entry.Thickness = round(l.thickness);
      if (Number.isFinite(l.dk) && l.dk > 0) entry.DielectricConstant = round(l.dk);
      if (Number.isFinite(l.df) && l.df > 0) entry.LossTangent = round(l.df);
      return entry;
    });
  }

  // The Gerber job file (Ucamco, Gerber Job File Format): which file is which layer, and the board's size and thickness.
  // The revision is the output job's (option `revision`), else the project's working revision.
  function jobFile(model, plan) {
    const board = model.panel ? model.panel.instances[0]?.board ?? model.doc : model.doc, b = model.extents || [0, 0, 0, 0], round = v => +v.toFixed(4);
    const gerbers = plan.files.flatMap(f => f.layer ? [[f.name, f.layer.fileFunction, f.layer.polarity]]
      : f.kind === "drillmap" ? [[f.name, "Drillmap", "Positive"]]
      : f.kind === "components" && f.side ? [[f.name, fileFunction(model, f.side), "Positive"]] : []);
    const stackup = materialStackup(board, model, round);
    return JSON.stringify({
      Header: {GenerationSoftware: {Vendor: "Waffle", Application: "Waffle", Version: F.VERSION}, CreationDate: F.isoDate(plan.options.date)},
      GeneralSpecs: {ProjectId: projectIdOf(model, plan.options),
        Size: {X: round(b[2] - b[0]), Y: round(b[3] - b[1])}, LayerNumber: model.stack.length, BoardThickness: round(WaffleStackup.thickness(board, model.defs))},
      ...(stackup ? {MaterialStackup: stackup} : {}),
      FilesAttributes: gerbers.map(([Path, FileFunction, FilePolarity]) => ({Path, FileFunction, FilePolarity}))}, null, 2) + "\n";
  }

  function generate(model, plan, file, prepared) {
    if (!file.side) return {content: jobFile(model, plan), stats: {}};
    const {plottedFeature, ...o} = plan.options;
    const film = layer(model, file.side, file.title, o, prepared?.placements(model) ?? WafflePickAndPlace.fittedPlacements(model));
    const {content, stats} = F.gerber(model, film, o);
    return {content, stats: {...stats, components: film.count}, warnings: film.warnings};
  }
  return Object.freeze({generate});
})();
