"use strict";
if (!globalThis.WaffleMultichannel && typeof require === "function") require("../schematic-authoring/multichannel.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
// File › Export › Altium project (ASCII, preview)… (action "export-altium"). PREVIEW.
//
// Writes an Altium Designer® project as plain text: a .PrjPcb project file, one ASCII .SchDoc per
// schematic sheet and one ASCII .PcbDoc per board, in a store-only zip. The record layout
// (|KEY=value| lines; schematic RECORD numbers; PCB RECORD names; 10 mil schematic units with
// _FRAC parts; mil PCB units with Y up) comes from public descriptions of the format and from
// Waffle's own Altium importers (sch-import.js, pcb-import.js), which serve as the round-trip
// oracle in tests/altium-export.cjs. Native Designer checks PiDP-11 schematic records and the
// names, kinds, priorities and scopes of modern DXPRule records. See docs/importing.md for the
// native controls and CONTRIBUTING.md for permitted sources.
//
// Lazy: app/lazy.js loads this file on the first use of the action; the editor's lazy gate runs
// the action once it has registered. DOM-free except open().
//
//   WaffleAltiumExport.exportProject(project) -> {name, files:[{name, content, bytes}], bytes (zip),
//                                                 diagnostics, counts}
//   WaffleAltiumExport.exportSchematic(project, doc) / exportBoard(project, doc) -> {name, content, bytes, diagnostics, counts}
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleRigidFlex && typeof require === "function") require("../pcb-stackup/rigid-flex.js");
globalThis.WaffleAltiumExport = (() => {
  const A = () => globalThis.Waffle;
  const AR = globalThis.WaffleAltiumRecords;
  const MIL = AR.MIL, DXP = AR.DXP, FRAC = AR.TICK;
  const stepNotice = "Altium Designer can open ASCII STEP body references as plain extrusions, even with the STEP files beside the board. To restore a body in Altium, open its 3D Body properties, choose Embed Model and select its STEP file. Check the position and rotation.";
  const nativeBodyRoute = "For an imported binary PCB, choose File → Export → Export design… → Altium source copy and select the original .PcbDoc to preserve embedded models with supported edits.";
  const encode = s => AR.encodeCp1252(s, true), clean = AR.cleanField, record = AR.record;
  const T = AR.T, TRUE = AR.TRUE, n4 = AR.n4, uniqueId = AR.uniqueId, mod = AR.mod, dxp = AR.dxp;
  const notebook = () => { const m = new Map(); return {add: s => m.set(s, (m.get(s) || 0) + 1), list: () => [...m].map(([s, k]) => s + (k > 1 ? " (" + k + " instances)" : ""))}; };
  const fileName = (s, ext) => (String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Document") + ext;

  // ---------------------------------------------------------------- schematic (.SchDoc)
  const SHEETS = [[1150, 760, 0], [1550, 1110, 1], [2230, 1570, 2], [3150, 2230, 3], [4460, 3150, 4]];
  const POWER_STYLE = {circle: 0, arrow: 1, bar: 2, wave: 3, gnd: 4, signal: 5, earth: 6};
  const IO = {unspecified: 0, output: 1, input: 2, bidirectional: 3};
  // No ERC symbols by Altium's names (sch-import.js reads them back); Altium has no circle.
  const NOERC_SYMBOL = {cross: "Thick Cross", thinCross: "Thin Cross", triangle: "Triangle", checkbox: "Checkbox"};
  // A port or sheet entry of a signal harness names its harness type.
  const harness = o => String(o.harnessType || "").trim() ? [["HARNESSTYPE", clean(o.harnessType).trim()]] : [];
  // Signal directive fields (signals.js §7) as Altium parameter sets (record 43), each with its parameters
  // (record 41) as children, at a point of the wire or at the label that carries them: the import reads a
  // set there back onto the same net (sch-import.js directives). Each net class is a set of its own, as
  // Altium places them; a differential pair leg is one set with DifferentialPair=True and its pair classes.
  const DIRECTIVE_KINDS = new Set(["netlabel", "power", "port", "offsheet", "wire", "directive"]);
  function directivePoint(i, doc) {
    if (i.kind !== "wire") return Number.isFinite(i.x) && Number.isFinite(i.y) ? [i.x, i.y] : null;
    // A point inside one of the wire's segments, clear of the junctions at its ends, that no other wire passes
    // through: the import gives a directive to the first wire under it. The middle of the first segment if it can be.
    const pts = i.points || [], W = A(), others = (doc?.items || []).filter(o => o !== i && o.kind === "wire" && o.points?.length > 1);
    const crossed = p => W?.nearSegment && others.some(o => o.points.some((q, k) => k > 0 && W.nearSegment(p, o.points[k - 1], q) < .0001));
    let first = null;
    for (const t of [1 / 2, 1 / 4, 3 / 4]) for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k];
      if (a[0] === b[0] && a[1] === b[1]) continue;
      const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      first ||= p;
      if (!crossed(p)) return p;
    }
    return first;
  }
  function directiveRecords(doc, push, at, text, report) {
    const list = v => (Array.isArray(v) ? v : String(v ?? "").split(",")).map(x => String(x).trim()).filter(Boolean);
    for (const i of doc.items) {
      if (!DIRECTIVE_KINDS.has(i.kind)) continue;
      const classes = [...new Set(list(i.netClass))], tags = [...new Set(list(i.tags))];
      const pair = i.polarity === 1 || i.polarity === -1 || i.directiveKind === "diffPair" || typeof i.diffPair === "string" && !!i.diffPair.trim();
      if (!classes.length && !pair && !tags.length && !(typeof i.signal === "string" && i.signal.trim())) continue;
      const p = directivePoint(i, doc);
      if (!p) { report("Signal directives on an item without a location were not written."); continue; }
      const set = (name, params) => {
        const owner = push([["RECORD", 43], ["OWNERPARTID", -1], ...at("LOCATION", p), ["COLOR", 1930808], ["NAME", name]]);
        for (const [k, v] of params) push([["RECORD", 41], ["OWNERINDEX", owner], ["OWNERPARTID", -1], ...at("LOCATION", p), ["COLOR", 8388608], ["FONTID", 1],
          ["ISHIDDEN", "T"], ["TEXT", text(v)], ["NAME", k]]);
      };
      for (const c of classes) set("NETCLASS", [["ClassName", c]]);
      if (pair) set("DIFFPAIR", [["DifferentialPair", "True"], ...tags.map(t => ["DifferentialPairClassName", t])]);
      else if (tags.length) report("Tags on a net that is not a differential pair leg have no Altium directive and were not written.");
      if (!pair && i.signal) report("A signal name without a differential pair has no Altium directive and was not written.");
    }
  }
  // A board part's SOURCEUNIQUEID as its import read it, while the part keeps the link made from it
  // (pcb-import.js). The path's last id is its schematic symbol's UNIQUEID.
  const heldPath = i => typeof i.altiumSourcePath === "string" && i.altiumSourceId && i.altiumSourceId === baseLink(i.link) ? i.altiumSourcePath : "";
  const baseLink = link => WaffleMultichannel.baseLink(link);
  // The unique id of a sheet symbol in a written sheet: the source's, except where the sheet is written more than once. Else
  // its place among the sheet's symbols gives one, which a re-import keeps.
  const symbolId = (file, doc, i, copied) => !copied && i.altiumSourcePath?.replace(/^\\/, "") ||
    uniqueId(["sheetsymbol", file, i.name, doc.items.filter(s => s.kind === "sheetsymbol").findIndex(s => s.id === i.id)].join("\0"));
  // The unique id a symbol, board part and variant row name a linked part by: the source's, else a deterministic one
  // derived from stable semantic fields (so unlinked/mechanical parts and re-imports stay idempotent).
  function linkIds(project) {
    const held = new Map(), semantic = new Map(), seen = new Map();
    const take = base => {
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return uniqueId(base + "\0" + n);
    };
    for (const d of project.documents || []) for (const i of d.items || [])
      if (i.kind === "part" && heldPath(i)) held.set(baseLink(i.link), heldPath(i).split(/[\\/]/).filter(Boolean).pop());
    for (const d of project.documents || []) if (d.kind === "schematic") {
      const docTag = fileName(d.name, ".SchDoc");
      for (const i of d.items || []) if (i.kind === "part") {
        const k = i.link || i.id;
        if (!k || held.has(k) || semantic.has(k)) continue;
        const unit = i.unit || i.part || i.schPaint?.designatorUnit || 1;
        semantic.set(k, take("sch-part\0" + docTag + "/" + (i.ref || "") + "/" + unit));
      }
    }
    for (const d of project.documents || []) if (d.kind === "pcb") {
      const docTag = fileName(d.name, ".PcbDoc");
      for (const i of d.items || []) if (i.kind === "part") {
        const k = i.link || i.id;
        if (!k || held.has(k) || semantic.has(k)) continue;
        semantic.set(k, take("pcb-part\0" + docTag + "/" + (i.ref || "")));
      }
    }
    return key => held.get(key) || semantic.get(key) || uniqueId(key);
  }
  const isPlaneSentinel = name => /^\((?:no net|multiple nets)\)$/i.test(String(name || "").trim());
  // The footprint names of a project: names(definition, footprint) -> {name, fullName} (altium-library-export.js). A
  // document exported alone names them as its whole project does.
  const footprintNames = (project, observer, report) => libraryExport().footprintNames(observer?.project || project, report);
  // The nets of a board, by name.
  function boardNets(doc, defs, copper) {
    const nets = new Set();
    for (const i of doc.items) { if (i.net) nets.add(i.net); for (const v of Object.values(i.pinNets || {})) if (v) nets.add(v); }
    for (const i of doc.items) if (i.kind === "part") {
      const fp = A().placedFootprint(defs, i, doc);
      for (const p of fp?.pads || []) if (p.net) nets.add(p.net);
      for (const s of fp?.shapes || []) if (s.net) nets.add(s.net);
    }
    for (const l of copper || []) {
      if (l.planeNet && !isPlaneSentinel(l.planeNet)) nets.add(l.planeNet);
      if (l.net && !isPlaneSentinel(l.net)) nets.add(l.net);
    }
    for (const r of WaffleCopper.regions(doc)) if (r.net) nets.add(r.net);
    return nets;
  }
  const listed = list => list.slice(0, 8).join(", ") + (list.length > 8 ? " and " + (list.length - 8) + " more" : "");
  const caseNote = list => "Altium does not tell capital from small letters in net names. To stay apart, these nets are written changed: " + listed(list) + ".";
  // The net names of a project's sheets and boards (net-case.js), one map for all its files as footprintNames is.
  function netNames(project, observer, report) {
    if (!globalThis.WaffleAltiumNetCase && typeof require === "function") require("./net-case.js");
    const whole = observer?.project || project, defs = new Map(whole.library.map(d => [d.id, d]));
    const nets = WaffleAltiumNetCase.apartNames(whole, whole.documents.filter(d => d.kind === "pcb").flatMap(d => [...boardNets(d, defs, d.stackup?.layers)]));
    if (nets.joined.length) report("Altium does not tell capital from small letters in net names and joins these nets, which could not be renamed safely: " +
      listed(nets.joined.map(n => n.join(" and "))) + ". Rename one of each.");
    return nets;
  }
  function exportSchematic(project, requested, observer, snapshot, names, nets, instanceOpts = null) {
    const Atr = A(), doc = typeof requested === "string" ? project.documents.find(d => d.id === requested) : requested;
    if (doc?.kind !== "schematic") throw Error("Choose a schematic sheet to export.");
    const defs = new Map(project.library.map(d => [d.id, d])), notes = notebook(), report = observer ? observer.diagnostics(notes.add) : notes.add;
    const notebookValues = globalThis.WaffleCalculationRecords, fidelity = [];
    const evaluations = snapshot || notebookValues?.frozen(project,doc);
    const counts = {components: 0, pins: 0, wires: 0, junctions: 0, labels: 0, graphics: 0, sheetSymbols: 0};
    const uidSeen = new Map(), stableUid = (tag, key) => {
      const k = tag + "\0" + key, n = (uidSeen.get(k) || 0) + 1;
      uidSeen.set(k, n);
      return uniqueId(k + "\0" + n);
    };
    const pKey = p => { const q = P(p); return Math.round(q[0] * 1000) + "," + Math.round(q[1] * 1000); };
    for (const m of doc.notes || []) notes.add(m);
    const box = Atr.docBounds(doc, defs) || [0, 0, 100, 100], layout = globalThis.WaffleSchematicOutput?.page(doc,defs,"altium");
    // Shift so the drawing's lower left sits 1 inch inside the sheet, on a 100 mil grid.
    const step = 2.54, ox = layout ? -layout.left : Math.ceil((25.4 - box[0]) / step) * step, top = box[3];
    const height = Math.max(box[3] - box[1], 1), width = Math.max(box[2] - box[0], 1);
    const fixed = layout && !layout.infinite && SHEETS.find(([w,h]) => Math.abs(w*DXP-layout.width)<.0001 && Math.abs(h*DXP-layout.height)<.0001);
    const sheet = layout ? fixed : SHEETS.find(([w, h]) => w * DXP >= width + 50.8 && h * DXP >= height + 50.8) || null;
    const sheetH = sheet ? sheet[1] * DXP : Math.ceil((height + 50.8) / step) * step;
    const oy = layout ? layout.top+layout.height : Math.ceil((25.4 + top) / step) * step;      // Altium y = oy - y
    if (layout) report(layout.note);
    const P = p => [p[0] + ox, oy - p[1]];
    const at = (stem, p) => { const q = P(p); return [...dxp(stem + ".X", q[0]), ...dxp(stem + ".Y", q[1])]; };
    const xys = (list, e = "", from = 1) => list.flatMap((p, i) => { const q = P(p); return [...dxp(e + "X" + (i + from), q[0]), ...dxp(e + "Y" + (i + from), q[1])]; });
    const pts = list => [["LOCATIONCOUNT", list.length], ...xys(list)];
    // push returns the record's OWNERINDEX: its position among the records after the header line.
    let topLevelLines = 0;
    const lines = [], push = fields => { const line = record(fields, report); lines.push(line); if (!/\|OWNERINDEX=/i.test(line)) topLevelLines++; return lines.length - 1; };
    const linkId = linkIds(project), {strokeFields: stroke, fillFields: fill} = AR, fonts = AR.fontTable();
    const text = s => String(s ?? ""); // record cleans it, and says so
    names ||= footprintNames(project, observer, report);
    nets ||= netNames(project, observer, report);
    const renamedNets = new Set(), netText = name => {
      const own = nets.name(name);
      if (own !== name) renamedNets.add('"' + name + '" as "' + own + '"');
      return text(own);
    };
    const labelText = name => netText(instanceOpts?.label?.(name) ?? name);
    // Altium lists a part's Links from ComponentLink<N>URL / ComponentLink<N>Description and HelpURL in
    // this spelling. An import may have changed their case; any other name is written as it is.
    const linkName = k => String(k).replace(/^componentlink(\d+)(url|description)$/i, (_, n, f) => "ComponentLink" + n + (f.length === 3 ? "URL" : "Description"))
      .replace(/^helpurl$/i, "HelpURL");
    // The sheet's snap, visible and electrical grids (Altium Document Options). Altium writes a metric
    // grid with _FRAC (1 mm: 3, 93701); an unset electrical grid keeps Altium's default range, 4 (1.016 mm).
    // Altium writes a grid flag only when it is on (none of 159,018 corpus records has one =F).
    const snapGrid = doc.grid > 0 ? doc.grid : 2.54, paper = doc.schDrawing || doc.schRestored?.sheet, flag = (key, on) => on ? [[key, "T"]] : [];
    // Header, then the sheet record (index 0). Child records name their owner by OWNERINDEX,
    // the owner's position among the records after the header.
    // It is written last, when the fonts of the sheet's texts are known.
    push([]);
    const sheetRecord = () => record([["RECORD", 31], ...fonts.fields(), ["USEMBCS", "T"], ["ISBOC", "T"], ...flag("HOTSPOTGRIDON", doc.electricalGridOn !== false), ...dxp("HOTSPOTGRIDSIZE", doc.electricalGrid > 0 ? doc.electricalGrid : 4 * DXP),
      ["SHEETSTYLE", sheet ? sheet[2] : 0], ["SYSTEMFONT", 1], ["BORDERON", "T"], ["SHEETNUMBERSPACESIZE", 4], ["AREACOLOR", 16317695], ...flag("SNAPGRIDON", Atr.snapStep(doc) > 0), ...dxp("SNAPGRIDSIZE", snapGrid),
      ...flag("VISIBLEGRIDON", paper?.showGrid !== false), ...dxp("VISIBLEGRIDSIZE", WaffleSchAppearance.visibleGrid(doc)), ...(sheet ? [] : [["USECUSTOMSHEET", "T"], ...dxp("CUSTOMX", layout?.width ?? Math.ceil((width + 50.8)/DXP)*DXP), ...dxp("CUSTOMY", layout?.height ?? Math.ceil(sheetH/DXP)*DXP), ["CUSTOMXZONES", 6], ["CUSTOMYZONES", 4], ["CUSTOMMARGINWIDTH", 20]]),
      ["DISPLAY_UNIT", 4]], report);
    const owned = (owner, part, fields, mode = 0) => push(owner < 0 ? [...fields.slice(0, 1), ["OWNERPARTID", -1], ...fields.slice(1)] : [...fields.slice(0, 1), ["OWNERINDEX", owner], ["ISNOTACCESIBLE", "T"], ["OWNERPARTID", part], ...(mode ? [["OWNERPARTDISPLAYMODE", mode]] : []), ...fields.slice(1)]);
    // Exact curves (model.js pathArc, sch-curves.js) as Altium arcs, ellipses, elliptical arcs and
    // Bézier curves.
    // Altium's angles turn counterclockwise on its Y-up sheet from STARTANGLE to ENDANGLE.
    // A curve that is not axis-aligned after placement stays a polyline.
    const deg = v => Math.round(((v % 360) + 360) % 360 * 1000) / 1000;
    function curveRecords(owner, partId, s, world, mode = 0) {
      const vec = (c, d) => { const p = world([c[0] + d[0], c[1] + d[1]]), q = world(c); return [p[0] - q[0], p[1] - q[1]]; };
      let c, a, b, sweep;
      const C = globalThis.WaffleSchCurves, arc = Atr.pathArc(s), bezier = !arc && C?.bezier(s);
      if (bezier) return owned(owner, partId, [["RECORD", 5], ...stroke(s.schPaint), ...pts(bezier.map(world))], mode);
      const sym = !arc && C?.arc(s), el = !arc && !sym && C?.ellipse(s);
      // Every curve as c + a·cos t + b·sin t over sweep degrees, in sheet coordinates.
      if (arc) { const t = Atr.rad(arc.start); c = arc.c; a = [arc.r * Math.cos(t), -arc.r * Math.sin(t)]; b = [-arc.r * Math.sin(t), -arc.r * Math.cos(t)]; sweep = Atr.arcSweep(arc); }
      else if (sym) { const t = Atr.rad(sym.start); c = [sym.x, sym.y]; a = [sym.r * Math.cos(t), sym.r * Math.sin(t)]; b = [-sym.r * Math.sin(t), sym.r * Math.cos(t)]; sweep = sym.end - sym.start; }
      else if (el) ({c, a, b, sweep} = el);
      else return -1;
      [a, b] = [vec(c, a), vec(c, b)]; c = world(c);
      const scale = Math.max(Math.hypot(...a), Math.hypot(...b));
      if (!(scale > 0) || Math.abs(a[0] * a[1] + b[0] * b[1]) > scale * (scale * 1e-5 + 4e-6)) return -1;
      const rx = Math.hypot(a[0], b[0]), ry = Math.hypot(a[1], b[1]);
      const angle = t => { const r = Atr.rad(t), x = a[0] * Math.cos(r) + b[0] * Math.sin(r), y = a[1] * Math.cos(r) + b[1] * Math.sin(r); return Math.atan2(-y / ry, x / rx) * 180 / Math.PI; };
      // On screen (Y down), a negative cross product turns counterclockwise as t grows.
      const ccw = (a[0] * b[1] - a[1] * b[0]) * sweep < 0, full = Math.abs(sweep) >= 360 - 1e-9;
      const [from, to] = full ? [0, 360] : ccw ? [deg(angle(0)), deg(angle(sweep))] : [deg(angle(sweep)), deg(angle(0))];
      const round = Math.abs(rx - ry) <= 1e-6 * scale + 2e-6, centre = P(c);
      if (full && (s.closed || s.fill)) return owned(owner, partId, [["RECORD", 8], ...dxp("LOCATION.X", centre[0]), ...dxp("LOCATION.Y", centre[1]), ...dxp("RADIUS", rx), ...dxp("SECONDARYRADIUS", ry),
        ...stroke(s.schPaint), ...fill(s)], mode);
      return owned(owner, partId, [["RECORD", round ? 12 : 11], ...dxp("LOCATION.X", centre[0]), ...dxp("LOCATION.Y", centre[1]), ...dxp("RADIUS", rx),
        ...(round ? [] : dxp("SECONDARYRADIUS", ry)), ...stroke(s.schPaint), ["STARTANGLE", from], ["ENDANGLE", to]], mode);
    }
    // placed: the part that a symbol's shape belongs to.
    function shapeRecords(owner, partId, s, world, mode = 0, placed = {}) {
      const exact = s.kind === "path" ? curveRecords(owner, partId, s, world, mode) : -1;
      if (exact >= 0) return exact;
      if (s.kind === "path" && s.points?.length >= 2) {
        let ps = s.points.map(world);
        const closed = s.closed || s.fill;
        if (closed && ps.length >= 3) {
          if (Atr.same(ps[0], ps.at(-1))) ps = ps.slice(0, -1);
          // A filled axis-aligned rectangle stays a rectangle record; anything else is a polygon.
          return owned(owner, partId, [["RECORD", 7], ...stroke(s.schPaint), ...fill(s), ...pts(ps)], mode);
        }
        return owned(owner, partId, [["RECORD", 6], ...stroke(s.schPaint), ...pts(ps)], mode);
      }
      if (s.kind === "circle") {
        const c = world([s.x, s.y]), q = P(c);
        return owned(owner, partId, [["RECORD", 8], ...dxp("LOCATION.X", q[0]), ...dxp("LOCATION.Y", q[1]), ...dxp("RADIUS", s.r), ...dxp("SECONDARYRADIUS", s.r), ...stroke(s.schPaint), ...fill(s)], mode);
      }
      if (s.kind === "text" && s.text) {
        if (Atr.isPinText(s)) return -1;
        return owned(owner, partId, [["RECORD", 4], ...at("LOCATION", world([s.x, s.y])), ...fonts.text(s.schPaint, 8388608, placed.angle, !!placed.mirror), ["TEXT", text(s.text)]], mode);
      }
      report("Unsupported symbol shapes (" + (s.kind || "unknown") + ") omitted.");
      return -1;
    }
    const sideCode = side => Math.max(0, ["left", "right", "top", "bottom"].indexOf(side));
    // Imports before sourceSheetVersion read the fraction ten times too long. What they read is written back the same way,
    // with the mark of those entries (sch-import.js entryProps). An item from a binary file tells by itself which import
    // read it, as a merge can bring items of both to one sheet. A text file's items have no schSource.
    const olderText = /\.schdoc$/i.test(doc.sourceName || "") && !doc.sourceSheetVersion && !doc.items.some(i => i.schSource);
    // The record of an entry, with the fields that Altium has on every one.
    const entry = (owner, record, i, e, ink, fields) => {
      const older = i.schSource ? i.schSource.entries !== 1 : olderText, entryUnit = older ? 100000 : 1000000;
      const total = Math.round((e.offset || 0) / 2.54 * entryUnit), whole = Math.trunc(total / entryUnit), frac = total - whole * entryUnit;
      push([["RECORD", record], ["OWNERINDEX", owner], ...(older ? [["ISNOTACCESIBLE", "T"]] : []), ["OWNERPARTID", -1], ["SIDE", sideCode(e.side)], ["DISTANCEFROMTOP", whole], ...(frac ? [["DISTANCEFROMTOP_FRAC1", frac]] : []),
        ...fields, ["COLOR", ink], ["AREACOLOR", 8454143], ["TEXTCOLOR", ink], ["TEXTFONTID", 1], ...(older ? [] : [["TEXTSTYLE", "Full"]]), ["NAME", netText(e.name || "")], ...harness(e)]);
    };
    const harnessNote = "Signal harnesses are written as harness records in the text form of a sheet. Check them in Altium: its own files keep them in a separate stream.";
    const pcbPartByLink = new Map();
    for (const d of project.documents) if (d.kind === "pcb") for (const b of d.items)
      if (b.kind === "part" && b.link && !pcbPartByLink.has(b.link)) pcbPartByLink.set(b.link, b);
    const imageCompanions=[], imageCompanionNames=new Set();
    // Altium joins a hidden power pin to the net of the pin's name only, so a pin on another net gets a power port.
    for (const {pin, name} of globalThis.WaffleHierarchy.hiddenPower(doc, defs)) {
      const {kind, hidden, electrical, kicadElectrical, name: pinName} = pin, net = netText(name);
      if (net.toUpperCase() === Waffle.implicitPowerNet({kind, hidden, electrical, kicadElectrical, name: pinName}).toUpperCase()) continue;
      push([["RECORD", 17], ["STYLE", 2], ["SHOWNETNAME", "T"], ...at("LOCATION", pin.at), ["ORIENTATION", 1], ["COLOR", 128], ["TEXT", net]]);
      report("Altium joins a hidden power pin to the net of the pin's name only. Hidden pins on other nets are written with a power port.");
    }
    for (const i of observer ? observer.items(doc,doc.items,() => lines.length) : doc.items) {
      const art=observer?.notebook?.(doc,i);
      if(art?.type==="child"){
        const visible=art.represented&&!observer.primaryOnly;
        observer.observed(doc,i,i.kind,visible?"approximated":"dropped",visible?art.reason:"The exported sheet uses a textual image description.");continue;
      }
      if(art || i.kind==="image"&&i.asset){
        const box=art?.box||[i.x,i.y,i.x+i.w,i.y+i.h];
        if(art?.type==="image" && !observer.primaryOnly){
          const data=Uint8Array.from(atob(art.data),c=>c.charCodeAt(0));
          const leaf="notebook-"+globalThis.WaffleSourceFile.sha256(data)+".png";
          push([["RECORD",30],...at("LOCATION",[box[0],box[3]]),...at("CORNER",[box[2],box[1]]),
            ["FILENAME",leaf],["EMBEDIMAGE","F"],["KEEPASPECT","T"],["UNIQUEID",stableUid("img",leaf+"/"+pKey([box[0],box[3]]))]]);
          if(!imageCompanionNames.has(leaf)){imageCompanionNames.add(leaf);imageCompanions.push({name:leaf,bytes:data,document:leaf});}
          report("The image is flattened into its accompanying PNG.");
        }else{
          const value=art?.text||art?.alt||i.caption||i.alt||i.name||"Image";
          push([["RECORD",4],...at("LOCATION",box.slice(0,2)),["COLOR",128],["FONTID",1],["TEXT",text(value)],["UNIQUEID",stableUid("imgtxt",value+"/"+pKey(box.slice(0,2)))]]);
          report(art?.reason||"This single schematic retains the textual description of the image.");
        }
        counts.graphics++;continue;
      }
      if (i.kind === "part") {
        const def = defs.get(i.def), sym = def?.symbol;
        if (!sym) { report("Components with missing symbol geometry omitted."); continue; }
        const angle = mod(i.angle || 0, 360), q = Math.round(angle / 90) % 4;
        if (angle % 90) report("Non-cardinal component rotations were rounded to the nearest 90°.");
        const placed = {...i, angle: q * 90}, world = p => Atr.world(p, placed);
        const {part: gate, partCount} = AR.placedPart(Atr.unitCount(def) || 1, i), view = Atr.gate ? Atr.gate(sym, i, def) : sym;
        const modes = Atr.displayModesOf ? Atr.displayModesOf(sym) : (sym.alternate ? ["Normal", "De Morgan"] : ["Normal"]);
        const activeMode = Atr.partDisplayMode ? Atr.partDisplayMode(i) : (Number.isInteger(i.displayMode) && i.displayMode >= 0 ? i.displayMode : (i.alt ? 1 : 0));
        const modeCount = Math.max(modes.length, activeMode + 1, 1);
        if (i.mirror) report("Mirrored components are written with ISMIRRORED; check their pins in Altium.");
        // Altium turns a symbol and then mirrors it; Waffle mirrors and then turns, so a mirrored
        // part's turn is reversed in ORIENTATION (sch-import.js componentAngle).
        const footprint = i.link ? pcbPartByLink.get(i.link) : undefined;
        // A board component without a PATTERN gets its designator as footprint name (pcb-import.js
        // newPart); the schematic's own footprint is the real one then.
        const boardFp = footprint && Atr.placedFootprint(defs, footprint)?.name;
        const boardFpName = boardFp !== footprint?.ref || !(i.footprintName || def.footprintName) ? boardFp : "";
        const wantSchFp = String(i.footprintName || "").trim();
        const schResolved = Atr.placedFootprint(defs, i);
        const matchedSchFp = wantSchFp && schResolved && String(schResolved.name || "").trim().toLowerCase() === wantSchFp.toLowerCase() ? String(schResolved.name).trim() : wantSchFp;
        // Footprint names match without regard to case (as matchedSchFp): the board's footprint keeps the schematic's spelling.
        const schFp = String(matchedSchFp || schResolved?.name || def.footprintName || "").trim(), boardName = String(boardFpName || "").trim();
        // Both files name the footprint as the library does, and in the schematic's spelling where that differs in case only.
        const onBoard = boardName && names(defs.get(footprint.def), Atr.placedFootprint(defs, footprint));
        const model = !onBoard ? schFp && names(def, String(schResolved?.name || "").trim() === schFp ? schResolved : {name: schFp}) :
          onBoard.name.toLowerCase() === AR.plainName(schFp).toLowerCase() ? {name: AR.plainName(schFp), fullName: schFp} : onBoard;
        const owner = push([["RECORD", 1], ["LIBREFERENCE", text(def.name || "Symbol")], ["COMPONENTDESCRIPTION", text(def.description || "")], ["PARTCOUNT", partCount],
          ["DISPLAYMODECOUNT", modeCount], ...(activeMode > 0 ? [["DISPLAYMODE", activeMode]] : []), ["INDEXINSHEET", counts.components + 1], ["OWNERPARTID", -1], ...at("LOCATION", [i.x, i.y]), ["CURRENTPARTID", gate], ["ORIENTATION", i.mirror ? q : (4 - q) % 4],
          ...(i.mirror ? [["ISMIRRORED", "T"]] : []), ["LIBRARYPATH", "*"], ["SOURCELIBRARYNAME", "Atrium.SchLib"], ["SHEETPARTFILENAME", "*"], ["TARGETFILENAME", "*"],
          ["UNIQUEID", linkId(instanceOpts?.link?.(i) || i.link || i.id)], ["AREACOLOR", 11599871], ["COLOR", 128], ["PARTIDLOCKED", "F"], ["DESIGNITEMID", text(def.name || "Symbol")],
          ...AR.componentKindFields(Waffle.componentKind(i, def), sym.netTie)]);
        counts.components++;
        // Pins: a two-point lead ending on a shown pin becomes the pin's length (Altium draws the
        // lead); other pins get length 0 at their connection point. A hidden pin draws nothing, so
        // a lead it took would vanish.
        const used = new Set(), leadsAt = AR.pinLeads(view.shapes), pinText = Atr.pinTextShown(def, view.pins || []);
        for (const pin of view.pins || []) {
          const hot = [pin.x, pin.y];
          const cands = pin.hidden ? [] : leadsAt(hot).filter(k => !used.has(k));
          let body = hot, len = 0;
          if (cands.length === 1) {
            const s = view.shapes[cands[0]], other = Atr.same(s.points[0], hot) ? s.points[1] : s.points[0];
            if (other[0] === hot[0] || other[1] === hot[1]) { used.add(cands[0]); body = other; len = Math.hypot(hot[0] - other[0], hot[1] - other[1]); }
          }
          const wb = world(body), wh = world(hot), d = [wh[0] - wb[0], wh[1] - wb[1]];
          // Rotation 0 right, 1 up, 2 left, 3 down (Waffle screen directions: up is -y).
          const rot = len ? (Math.abs(d[0]) >= Math.abs(d[1]) ? (d[0] > 0 ? 0 : 2) : (d[1] < 0 ? 1 : 3)) : 0;
          const flags = rot | (pin.hidden ? 4 : 0) | (pinText.get(pin).name ? 8 : 0) | (pinText.get(pin).number ? 16 : 0);
          const swap = pin.swapGroup ?? pin.pinGroup;
          const swapId = swap == null ? "" : clean(swap).trim();
          const swapPart = AR.formatSwapIdPart(pin.partSwapGroup, pin.partSwapSeq);
          owned(owner, gate, [["RECORD", 2], ["OWNERPARTDISPLAYMODE", activeMode], ["ELECTRICAL", AR.pinElectricalCode(pin.electrical)], ["PINCONGLOMERATE", flags],
            ...dxp("PINLENGTH", len), ...at("LOCATION", wb), ["NAME", text(pin.name || "")], ["DESIGNATOR", text(pin.number || "")],
            ...(swapId && swapId !== "0" ? [["SWAPIDPIN", swapId]] : []), ...(swapPart ? [["SWAPIDPART", swapPart]] : []), ...AR.pinFunctions(pin)]);
          counts.pins++;
        }
        view.shapes.forEach((s, k) => { if (!used.has(k)) shapeRecords(owner, gate, s, world, activeMode, placed); });
        const textAt = (off, dy) => off ? Atr.world(off, placed) : [i.x, i.y + dy];
        const partRef = instanceOpts?.ref?.(i) ?? i.ref ?? "";
        owned(owner, -1, [["RECORD", 34], ...at("LOCATION", textAt(i.refAt, -5)), ...fonts.text(i.schPaint?.ref, 8388608, i.schPaint?.ref && placed.angle), ["TEXT", text(partRef)], ["NAME", "Designator"], ["READONLYSTATE", 1],
          ...(i.showRef === false ? [["ISHIDDEN", "T"]] : [])]);
        for (const f of AR.componentParameters(def, i, i.value ?? "")) {
          const paint = f.shown ? i.schPaint?.value : i.schPaint?.parameters?.[f.name], hidden = f.shown ? i.showValue === false : !i.paramShow?.[f.name];
          owned(owner, -1, [["RECORD", 41], ...at("LOCATION", f.shown ? textAt(i.valueAt, 5) : paint?.at ? Atr.world(paint.at, placed) : [i.x, i.y]), ...fonts.text(paint, 8388608, paint && placed.angle),
            ...(hidden ? [["ISHIDDEN", "T"]] : []), ...(!f.shown && paint?.caption ? [["SHOWNAME", "T"]] : []), ["TEXT", text(f.text)], ["NAME", text(linkName(f.name))]]);
        }
        const current = String(boardName || schFp).toLowerCase(), others = [def.footprint, {name: def.footprintName}, ...(def.footprints || []), ...(def.footprintModels || [])]
          .filter(fp => fp?.name && String(fp.name).trim().toLowerCase() !== current).map(fp => ({...fp, ...names(def, fp)}));
        AR.modelRecords((list, fields) => owned(list, -1, fields), owner, def, [model, ...others]);
      } else if (i.kind === "wire" || i.kind === "bus") {
        if (i.points?.length < 2) continue;
        const fields = [["RECORD", i.kind === "wire" ? 27 : 26], ["INDEXINSHEET", lines.length + 1], ...stroke(i.schPaint, 8388608)], more = i.kind === "wire" ? i.points.slice(50) : [];
        // Altium keeps a wire's points past the fiftieth apart, and repeats them for its versions that do not read those.
        if (!more.length) push([...fields, ...pts(i.points)]);
        else {
          fields.push(["UNIQUEID", stableUid("wire", pKey(i.points[0]) + "/" + pKey(i.points.at(-1)) + "/" + i.points.length)]);
          push([...fields, ...pts(i.points.slice(0, 50)), ["EXTRALOCATIONCOUNT", more.length], ...xys(more, "E", 51)]);
          push([...fields, ["IGNOREONLOAD", "T"], ...pts(i.points.slice(49))]);
        }
        counts.wires++;
        if (i.kind === "wire" && i.net) { push([["RECORD", 25], ...at("LOCATION", i.points[0]), ["COLOR", 128], ["FONTID", 1], ["TEXT", labelText(i.net)]]); counts.labels++; }
      } else if (i.kind === "junction") {
        push([["RECORD", 29], ...at("LOCATION", [i.x, i.y]), ["COLOR", AR.colorRef(i.schPaint?.ink, 128)], ["LOCKED", "F"]]); counts.junctions++;
      } else if (i.kind === "netlabel" || i.kind === "power" || i.kind === "port" || i.kind === "offsheet") {
        if (i.kind === "netlabel" && i.autoName) report("Pin-based automatic net names export as literal net labels. Review the net names in repeated channels.");
        const paint = i.schPaint || {}, name = netText(i.text || "");
        if (Atr.isOffsheet(i)) {
          const angle = mod(-Atr.offsheetAngle(i), 360);
          push([["RECORD", 17], ["ISCROSSSHEETCONNECTOR", "T"], ["STYLE", paint.style ?? 1], ["SHOWNETNAME", T(paint.showName !== false)], ...at("LOCATION", [i.x, i.y]), ["ORIENTATION", Math.round(angle / 90) % 4], ["COLOR", AR.colorRef(paint.ink, 128)], ["TEXT", name]]);
          if (i.io != null && i.io !== "unspecified") report("Off-sheet connector direction " + i.io + " was dropped. Altium off-sheet connectors have no I/O type.");
          if (angle % 90) report("Off-sheet connector rotation was rounded to the nearest 90°.");
        } else if (i.kind === "power" || paint.type === "power") {
          const style = i.kind === "power" ? POWER_STYLE[i.style] ?? 2 : paint.style ?? 2, dir = i.kind === "power" ? i.direction ?? 1 : mod((paint.direction ?? 1) - Math.round((i.angle || 0) / 90), 4);
          push([["RECORD", 17], ["STYLE", style], ["SHOWNETNAME", T((i.kind === "power" ? i.showName : paint.showName) !== false)], ...at("LOCATION", [i.x, i.y]), ["ORIENTATION", dir], ["COLOR", AR.colorRef(paint.ink, 128)], ...(paint.family ? [["FONTID", fonts.id(paint)]] : []), ["TEXT", name]]);
        } else if (i.kind === "port" || paint.type === "port") {
          // Imported ports can connect at the far end. The paint offset is the
          // source origin relative to the connected terminal. Native ports use i.angle.
          const w = i.width || paint.width || 10.16;
          let style = paint.style ?? 3, origin;
          if (paint.offset) {
            origin = [i.x + paint.offset[0], i.y + paint.offset[1]];
            if (mod(i.angle || 0, 360)) report("Ports turned in Waffle are written as they were in Altium. Check their connections.");
          } else {
            const q = Math.round(mod(i.angle || 0, 360) / 90) % 4;
            if (mod(i.angle || 0, 90)) report("Port rotation was rounded to the nearest 90°.");
            if (q === 2) origin = [i.x - w, i.y];
            else if (q === 1) { style = paint.style >= 4 ? paint.style : 7; origin = [i.x, i.y + w]; }
            else if (q === 3) { style = paint.style >= 4 ? paint.style : 7; origin = [i.x, i.y]; }
            else origin = [i.x, i.y];
          }
          push([["RECORD", 18], ["STYLE", style], ["IOTYPE", IO[i.io] ?? 0], ["ALIGNMENT", {right: 1, left: 2}[paint.type === "port" && paint.align] ?? 0], ...dxp("WIDTH", w), ...dxp("HEIGHT", paint.height || 2.54), ...at("LOCATION", origin),
            ["COLOR", AR.colorRef(paint.ink, 128)], ["AREACOLOR", AR.colorRef(paint.paper, 8454143)], ["TEXTCOLOR", AR.colorRef(paint.textInk, 128)], ...(paint.family ? [["FONTID", fonts.id(paint)]] : []), ["NAME", name], ...harness(i), ["UNIQUEID", stableUid("port", name + "/" + pKey(origin) + "/" + style)]]);
        } else {
          push([["RECORD", 25], ...at("LOCATION", [i.x, i.y]), ...fonts.text(i.schPaint, 128, i.angle), ["TEXT", labelText(i.text || "")]]);
        }
        counts.labels++;
      } else if (i.kind === "label") {
        push([["RECORD", 4], ...at("LOCATION", [i.x, i.y]), ...fonts.text(i.schPaint, 8388608, i.angle), ["TEXT", text(i.text || "")],
          ...(i.url ? [["URL", text(i.url)]] : [])]);
        counts.graphics++;
      } else if (i.kind === "graphic") {
        if (shapeRecords(-1, -1, {...i, kind: "path"}, p => p) >= 0) counts.graphics++;
      } else if (i.kind === "busentry") {
        const end = WaffleSchObjects.busEntryEnd(i);
        push([["RECORD", 37], ...at("LOCATION", [i.x, i.y]), ...at("CORNER", end), ["LINEWIDTH", 1], ["COLOR", 8388608]]); counts.graphics++;
      } else if (i.kind === "noerc") {
        const symbol = NOERC_SYMBOL[i.symbol || "cross"];
        if (!symbol) report("No ERC markers drawn as a circle are written as Altium's thick cross.");
        if (i.checks?.length) report("No ERC markers limited to some checks are written to suppress every violation at their point.");
        push([["RECORD", 22], ...at("LOCATION", [i.x, i.y]), ["COLOR", AR.colorRef(i.color, 255)], ["SYMBOL", symbol || NOERC_SYMBOL.cross], ["ISACTIVE", "T"], ["SUPPRESSALL", "T"]]); counts.graphics++;
      } else if (i.kind === "sheetsymbol") {
        const child = Atr.childSheet(project, doc, i), file = instanceOpts?.childFiles?.get(i.id) || (child ? fileName(child.name, ".SchDoc") : String(i.file || "Sheet.SchDoc"));
        const owner = push([["RECORD", 15], ...at("LOCATION", [i.x, i.y]), ...dxp("XSIZE", i.w), ...dxp("YSIZE", i.h), ["COLOR", 128], ["AREACOLOR", 8454016], ["ISSOLID", "T"], ["UNIQUEID", instanceOpts?.symbolId?.(i) || symbolId(fileName(doc.name, ".SchDoc"), doc, i)]]);
        for (const e of i.entries || []) entry(owner, 16, i, e, 128, [["IOTYPE", ({unspecified: 0, output: 1, input: 2, bidirectional: 3})[e.io] ?? 0]]);
        owned(owner, -1, [["RECORD", 32], ...at("LOCATION", [i.x, i.y - 1.5]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", text(i.name || "Sheet")]]);
        owned(owner, -1, [["RECORD", 33], ...at("LOCATION", [i.x, i.y + i.h + 2]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", text(file)]]);
        if (/^\s*repeat\s*\(/i.test(i.name || "") || i.repeat) report("Repeated (multi-channel) sheet symbols keep their Repeat() name; check the channel setup in Altium.");
        counts.sheetSymbols++;
      } else if (i.kind === "signalharness") {
        if (!(i.points?.length > 1)) continue;
        push([["RECORD", 218], ["INDEXINSHEET", lines.length + 1], ["OWNERPARTID", -1], ["LINEWIDTH", 2], ["COLOR", 15187117], ...pts(i.points), ["UNIQUEID", stableUid("signalharness", pKey(i.points[0]) + "/" + pKey(i.points.at(-1)) + "/" + i.points.length)]]);
        counts.wires++; report(harnessNote);
      } else if (i.kind === "harnessconnector") {
        const owner = push([["RECORD", 215], ["INDEXINSHEET", lines.length + 1], ["OWNERPARTID", -1], ...at("LOCATION", [i.x, i.y]), ...dxp("XSIZE", i.w), ...dxp("YSIZE", i.h), ["LINEWIDTH", 1], ["COLOR", 13213327], ["AREACOLOR", 16511725],
          ...dxp("PRIMARYCONNECTIONPOSITION", WaffleSchHarness.pinOffset(i)), ["HARNESSCONNECTORSIDE", sideCode(WaffleSchHarness.pinSide(i))], ["UNIQUEID", stableUid("harnessconnector", (i.harnessType || "") + "/" + pKey([i.x, i.y]))]]);
        for (const e of i.entries || []) entry(owner, 216, i, e, 7354880, []);
        owned(owner, -1, [["RECORD", 217], ...at("LOCATION", [i.x, i.y - 1.5]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", text(i.harnessType || "HARNESS")]]);
        counts.graphics++; report(harnessNote);
      } else if (i.kind === "textframe" && i.role === "frame") {
        push([["RECORD",14], ...at("LOCATION",[i.x,i.y+i.h]), ...at("CORNER",[i.x+i.w,i.y]), ["COLOR",128], ["ISSOLID","F"]]);
        push([["RECORD",4], ...at("LOCATION",[i.x+1.27,i.y+2.54]), ["COLOR",128], ["FONTID",1], ["TEXT",text(i.text)]]);
        counts.graphics += 2; report("Named frame written as an editable rectangle and title.");
      } else if (i.kind === "textframe" && i.math === true) {
        const value = globalThis.WaffleMath?.layout(i.text, {display:true}).plain || i.text;
        push([["RECORD", 4], ...at("LOCATION", [i.x, i.y]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", text(value)], ["UNIQUEID", stableUid("math", value + "/" + pKey([i.x, i.y]))]]);
        counts.graphics++; report("Equation " + i.id + " was converted to static text.");
      } else if (i.kind === "textframe") {
        if (i.calculation && notebookValues) {
          const projected = notebookValues.staticOutput(notebookValues.read(i),evaluations.get(i.id),"Altium");
          for (const [n,line] of projected.text.split("\n").entries())
            push([["RECORD",4],...at("LOCATION",[i.x,i.y+3*n]),["FONTID",1],["TEXT",text(line)]]);
          counts.graphics++; fidelity.push(projected.fidelity); report(projected.message); continue;
        }
        // A hyperlinked one-line text (an Altium text with a field, read as a text frame) stays a linked text.
        if (i.url && !i.widget && !i.sticky && !i.callout && !String(i.text ?? "").includes("\n")) {
          push([["RECORD", 4], ...at("LOCATION", [i.x, i.y]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", text(i.text || "")], ["URL", text(i.url)], ["UNIQUEID", stableUid("url", i.url + "/" + pKey([i.x, i.y]))]]);
          counts.graphics++; continue;
        }
        const rich=i.richText || i.math || i.widget || i.calculation || i.sticky || i.callout;
        const note=rich && globalThis.WaffleNotebook?.describe(project,doc,i);
        const value=note?.text ?? i.text ?? "",x0=Math.min(i.x,i.x+i.w),x1=Math.max(i.x,i.x+i.w),y0=Math.min(i.y,i.y+i.h),y1=Math.max(i.y,i.y+i.h);
        push([["RECORD",i.note?209:28],...at("LOCATION",[x0,y1]),...at("CORNER",[x1,y0]),["FONTID",i.size>0?fonts.id({family:"Times New Roman",size:i.size}):1],...(i.fill?[["AREACOLOR",AR.colorRef(i.fill,16777215)],["ISSOLID","T"]]:[]),["COLOR",AR.colorRef(i.schPaint?.ink,i.note?40371:0)],["TEXTCOLOR",AR.colorRef(i.schPaint?.textInk,8388608)],["WORDWRAP","T"],["CLIPTORECT","T"],
          ["SHOWBORDER",T(i.border!==false)],["ALIGNMENT",1],["TEXT",text(value.replace(/\r?\n/g,"~1"))]]);counts.graphics++;
        if(rich) report(note?"Notebook content was exported as a static text frame with its current field values.":"Notebook content used its plain-text projection because its field reader was unavailable.");
      } else if (i.kind === "compilemask") {
        // Altium's own Compile Mask (lower left, upper right); a collapsed one is not applied. The objects it covers stay as they are.
        // As in Altium's files, IndexInSheet counts the sheet's own objects before it (records with no owner, less the sheet record).
        const [x0, y0, x1, y1] = WaffleSchObjects.frameBounds(i), index = topLevelLines - 1;
        push([["RECORD", 211], ["INDEXINSHEET", index], ["OWNERPARTID", -1], ["UNIQUEID", stableUid("compilemask", pKey([x0, y1]) + "/" + pKey([x1, y0]))], ...at("LOCATION", [x0, y1]), ...at("CORNER", [x1, y0]),
          ["COLOR", 128], ["AREACOLOR", 16448250], ...(i.enabled === false ? [["COLLAPSED", "T"]] : [])]);
        counts.graphics++;
        if (i.text) report("Altium compile masks have no caption; the caption was dropped.");
      } else if (i.kind === "image") report("Embedded images were omitted.");
      else report("Unsupported sheet item " + i.kind + " omitted.");
    }
    directiveRecords(doc, push, at, text, report);
    if (doc.items.some(i => i.kind === "part" && (defs.get(i.def)?.symbol?.alternate || defs.get(i.def)?.symbol?.displayModes?.length > 1))) report("De Morgan (alternate) symbol views export the view placed on the sheet only.");
    if (renamedNets.size) report(caseNote([...renamedNets]));
    // WEIGHT counts the numbered design records, including the sheet itself and all component children.
    lines[0] = sheetRecord();
    const header = record([["HEADER", "Protel for Windows - Schematic Capture Ascii File Version 5.0"], ["WEIGHT", lines.length]]);
    const content = header + "\r\n" + lines.join("\r\n") + "\r\n";
    return {name: fileName(doc.name, ".SchDoc"), content, bytes: encode(content), diagnostics: notes.list(), counts, offset: [ox, oy],imageCompanions, ...(layout ? {page:layout} : {}), ...(fidelity.length ? {fidelity} : {})};
  }

  // ---------------------------------------------------------------- board (.PcbDoc)
  // PCB coordinates: mil with up to four decimals (Altium's 1/10000 mil), Y up.
  const mil = AR.mil;
  const COPPER = /^(Top|Bottom|Inner (\d+))$/;
  function layerOf(l) {
    return AR.pcbLayerToName(l);
  }
  const SHAPES = {...AR.PAD_SHAPE_TO_NAME, rounded: "ROUNDEDRECTANGLE", roundedrect: "ROUNDEDRECTANGLE"};
  // A rule scope as an Altium query. Signals and tags (format 1.4) have no Altium keyword: a tag is the net
  // class it exports as; a signal is its nets. layer: a layer's name in the file. netQuery: a net's query, where the
  // board's nets are written with other names.
  function altiumScope(scope, project, doc, layer = null, netQuery = null) {
    const q = v => "'" + String(v).replace(/'/g, "''") + "'", inNet = x => netQuery?.(x) ?? "InNet(" + q(x) + ")";
    const env = globalThis.WaffleSignals?.scopeEnv?.(doc, project), S = globalThis.WaffleSignals;
    const nets = name => { const n = env ? [...env.netsOfSignal(name)].sort() : []; return n.length ? "(" + n.map(inNet).join(" Or ") + ")" : "InDifferentialPair(" + q(name) + ")"; };
    // A tag is the class it exports as (its net class, else its pair class), else its nets.
    const tag = name => { const t = env?.model.store.tags?.find(x => x.name.toLowerCase() === String(name).toLowerCase()) || {name}, nc = S ? S.exportName(t, "net") : name, pc = S ? S.exportName(t, "pair") : null;
      if (nc !== null) return "InNetClass(" + q(nc) + ")"; if (pc !== null) return "InDifferentialPairClass(" + q(pc) + ")";
      const n = env ? [...env.netsOfTag(name)].sort() : []; return n.length ? "(" + n.map(inNet).join(" Or ") + ")" : "InNetClass(" + q(name) + ")"; };
    // Altium's InDifferentialPair is one pair: a diff signal of several stages is each stage's pair.
    const pair = name => { const st = env ? env.model.stages().filter(x => x.signal.toLowerCase() === String(name).toLowerCase()) : []; return st.length > 1 ? "(" + st.map(x => "InDifferentialPair(" + q(x.name) + ")").join(" Or ") + ")" : "InDifferentialPair(" + q(name) + ")"; };
    const exchange=globalThis.WaffleQueryExchange, design=globalThis.WaffleDesignQuery;
    if (!exchange || !design) return {ok:false,diagnostics:[{message:"The Altium scope translator is unavailable."}]};
    let native=scope;
    if (!native?.languageVersion) {
      try {native=scope?.kind==="query" ? exchange.fromClassic(scope.value).scope : globalThis.WaffleDesignQueryRecord.fromSelector(scope);}
      catch(e){return {ok:false,diagnostics:[{message:e.message}]};}
    }
    return exchange.toAltium(native,design.context(project,doc),{layer,expand(family,name){
      if(family==="net")return netQuery?.(name);
      if(family==="tag")return tag(name);
      if(family==="signal")return nets(name);
      if(family==="diffpair")return pair(name);
    }});
  }
  function sourceRuleFields(line) {
    const fields = new Map(), utf = [];
    for (const part of line.split("|")) {
      const at = part.indexOf("="); if (at < 1) continue;
      const key = part.slice(0,at).trim().toUpperCase(), value = part.slice(at + 1);
      if (key === "RECORD" || key === "INDEXFORSAVE") continue;
      if (key.startsWith("%UTF8%")) utf.push([key.slice(6),value]); else fields.set(key,value);
    }
    for (const [key,value] of utf) if (key !== "RECORD" && key !== "INDEXFORSAVE") fields.set(key,value);
    return fields;
  }
  // A number as Altium writes one that has no unit: 60 is " 6.00000000000000E+0001".
  const altiumReal = n => " " + n.toExponential(14).replace(/e([+-])(\d+)$/, (_, sign, power) => "E" + sign + power.padStart(4, "0"));
  // The fields every rule record has beside its values.
  const HEADER = new Set(["RULEKIND","NAME","ENABLED","PRIORITY","COMMENT","UNIQUEID","SCOPE1EXPRESSION","SCOPE2EXPRESSION","LAYERKIND","NETSCOPE","DEFINEDBYLOGICALDOCUMENT"]);
  // Names Waffle wrote for a rule's values before it wrote Altium's own. A record that has one gets all its values anew when
  // one changes, so that no earlier name keeps an old value.
  const EARLIER = {DiffPairsRouting: ["MINWIDTH","PREFEREDWIDTH","PREFERREDWIDTH","MAXWIDTH","MINGAP","PREFEREDGAP","PREFERREDGAP","MAXGAP"], AcuteAngle: ["MINIMUMANGLE","MINANGLE","ANGLE"]};
  // Scopes by expression take the place of a rule's Version 4 conditions.
  const setScopes = (target, scopes) => {
    for (const key of target.keys()) if (/^SCOPE[12](?:COUNT|_\d+_\w+)$/.test(key)) target.delete(key);
    scopes.forEach((scope, k) => target.set("SCOPE" + (k + 1) + "EXPRESSION", scope));
  };
  // Designer 26 reads DXPRule as the authoritative constraints. Its own ASCII
  // writer also emits a Protel legacy Rule that can disable a complex query.
  function writeBoardRules(doc, project, set, encode, write, skipped, report, observer, scopeProblems, layerField, sourceScopes, layerName) {
    const R = globalThis.WaffleRules, conversion = globalThis.WaffleAltiumRuleConversion, sources = doc.sourceRules || [], current = (set?.list || []).map(r => observer?.precision?.rule(doc,r) || r);
    const renamed = fields => new Map([...fields].flatMap(([k, v]) => { const key = layerField(k); return key ? [[key, v]] : []; }));
    const records = sources.map(line => { const fields = renamed(sourceRuleFields(line)); sourceScopes?.(line, fields, setScopes); return fields; });
    const legacyRows = new Set(records.filter((fields,i)=>fields.has("SCOPE1COUNT") || /(?:^|\|)RECORD=Rule(?:\||$)/i.test(sources[i])));
    const writeSource = fields => write(fields,!fields.has("SCOPE1EXPRESSION") && legacyRows.has(fields));
    if (records.length && (!set || !conversion || !globalThis.WaffleAltiumRules ||
          project.rules?.list && !globalThis.WaffleProjectRules?.originRecords)) {
      for (const [i,fields] of records.entries()) {
        writeSource(fields);
        observer?.observed(doc,"Rules record " + (i+1),"Source design rule","kept");
      }
      if (set) report?.("The retained Altium rules were written because the editable rule book was unavailable.");
      return;
    }
    let fallback = null; // the Clearance rule an import adds for what the converted rules do not hold: no authored rule
    const originals = new Map(), stock = new Map(), controlled = new Set(set ? doc.appliedSourceRuleRecords : []);
    const origins = new Map(), byName = new Map(), sourcePriorities = new Map();
    const projectRules = globalThis.WaffleProjectRules;
    const owned = new Map((project.rules?.list || []).filter(rule => projectRules?.appliesToBoard(rule, doc.id)).map(rule => [rule.id, rule]));
    const stockByTypeAndName = new Map();
    const identity = f => (f.get("RULEKIND") || "").toLowerCase() + "\0" + (f.get("NAME") || "").toLowerCase();
    const slot = r => r.type + "\0" + r.name;
    const signature = ({id, ...fields}) => JSON.stringify(fields, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value);
    if (records.length && conversion && globalThis.WaffleAltiumRules) {
      const defaults = R.migrate(null);
      for (const rule of defaults.list) {stock.set(rule.id, rule); stockByTypeAndName.set(slot(rule), rule);}
      if (set) for (const [id,n] of projectRules?.originRecords(doc,project.rules?.list || []) || []) {
        origins.set(id,n); controlled.add(n);
      }
      const board = conversion.followRenamedLayers(records, sources, doc, new Map(current.filter(r => origins.has(r.id)).map(r => [origins.get(r.id),r])), layerName);
      const baseline = conversion.replaceWithSource(defaults, sources, board, doc.appliedSourceRuleRecords?.length ? new Set(doc.appliedSourceRuleRecords) : undefined);
      fallback = baseline.fallback && encode(baseline.fallback);
      for (const rule of baseline.set.list) {
        const n = baseline.origins.get(rule.id);
        if (n) {
          originals.set(n,rule);
          const priority = Number(records[n-1].get("PRIORITY"));
          if (Number.isInteger(priority) && priority > 0) {
            if (!sourcePriorities.has(rule.type)) sourcePriorities.set(rule.type,[]);
            sourcePriorities.get(rule.type)[rule.priority-1] = priority;
          }
        }
      }
      records.forEach((f,i) => {
        const key = identity(f);
        byName.set(key, byName.has(key) ? null : i + 1);
      });
    }
    const updated = new Set(), appended = [];
    function mergeChanges(target, before, after) {
      const keys = [...new Set([...before.keys(),...after.keys()])].filter(k => k !== "UNIQUEID" && before.get(k) !== after.get(k));
      const earlier = (EARLIER[after.get("RULEKIND")] || []).filter(k => target.has(k));
      if (earlier.length && keys.some(k => !HEADER.has(k))) {
        for (const k of earlier) target.delete(k);
        for (const k of after.keys()) if (!HEADER.has(k) && !keys.includes(k)) keys.push(k);
      }
      for (const k of keys) {
        // Altium repeats a layer's value for each layer stack (TOPLAYER_{...}_MINWIDTH): one that repeats it follows it.
        const at = /^(?:TOPLAYER|BOTTOMLAYER|MIDLAYER\d+)_/.exec(k)?.[0], was = target.get(k);
        if (at && was != null) for (const [copy, value] of [...target]) if (value === was && copy.startsWith(at + "{") && copy.endsWith("}_" + k.slice(at.length))) {
          if (after.has(k)) target.set(copy,after.get(k)); else target.delete(copy);
        }
        if (after.has(k)) target.set(k,after.get(k)); else target.delete(k);
      }
    }
    function sourcePriority(r) {
      const slots = sourcePriorities.get(r.type);
      return slots?.[r.priority-1] ?? (slots?.length && r.priority>slots.length ? slots[slots.length-1]+r.priority-slots.length : r.priority);
    }
    for (const r of current) {
      const active = R.ruleActive(set,r);
      const local = active === r.enabled ? r : {...r,enabled:active};
      const record = owned.get(r.id), origin = record?.origin;
      const proven = stock.get(origin?.kind === "default" ? origin.key : r.id);
      // Early UUID-based books have no default provenance. Recover an unchanged
      // template only if its complete rule still matches and the source owns that name.
      const older = record && !origin && !record.boards && !record.exceptBoards && !record.severity && !record.where &&
        globalThis.WaffleUUID?.isV7(r.id) && stockByTypeAndName.get(slot(r));
      const olderFields = older && encode(older);
      const inherited = proven?.type === r.type ? proven : olderFields && byName.get(identity(olderFields)) &&
        signature(older) === signature(local) ? older : null;
      const fields = encode(local), n = origins.get(r.id);
      if (n) {
        updated.add(n);
        const original = originals.get(n);
        if (!original || original.type !== r.type) {
          observer?.observed(doc,r,"Design rule","approximated","The original constraints were retained.");
          report("The source constraints for “" + r.name + "” were retained because its original editable rule could not be reconstructed.");
          continue;
        }
        const base = encode(original,!fields), next = fields || encode(local,true);
        if (base && next) {
          const target = records[n-1], legacy = !target.has("SCOPE1EXPRESSION") && target.has("SCOPE1COUNT");
          mergeChanges(target,base,next);
          if (original.priority !== r.priority) target.set("PRIORITY",sourcePriority(r));
          if (legacy && ["SCOPE1EXPRESSION","SCOPE2EXPRESSION"].some(k=>base.get(k)!==next.get(k))) {
            setScopes(target,[next.get("SCOPE1EXPRESSION"),next.get("SCOPE2EXPRESSION")]);
          }
        }
        observer?.observed(doc,r,"Design rule",fields && base && next ? "kept" : "approximated",fields && base && next ? undefined : scopeProblems?.get(r.id) || "The original rule options were retained.");
        if (!fields) report("The original Altium constraint options were kept for “" + r.name + "”. Its current Waffle options have no Altium encoding.");
      } else if (!fields) {
        if (!inherited) { skipped(r); observer?.observed(doc,r,"Design rule","dropped",scopeProblems?.get(r.id) || "No Altium rule encoding."); }
      } else if (fallback && r.type === "clearance" && [fallback,inherited && encode(inherited)].some(f => f &&
          ![...f.keys(),...fields.keys()].some(k => k !== "UNIQUEID" && k !== "PRIORITY" && f.get(k) !== fields.get(k)))) {
        continue;
      } else if (inherited && !(fallback && r.type === "clearance")) {
        const defaultFields = encode(inherited);
        if (!defaultFields) continue;
        const changed = [...new Set([...defaultFields.keys(),...fields.keys()])].some(k => k !== "UNIQUEID" && defaultFields.get(k) !== fields.get(k));
        if (!changed) continue; // Checking an imported board against local defaults is not an authored export edit.
        observer?.observed(doc,r,"Design rule","kept");
        const source = byName.get(identity(defaultFields));
        if (source && !controlled.has(source)) mergeChanges(records[source-1],defaultFields,fields);
        else appended.push(fields);
      } else {
        // The import's own Clearance rule comes after every one of the file's, also those not converted.
        if (fallback && inherited) fields.set("PRIORITY",1 + Math.max(...records.filter(f => f.get("RULEKIND") === fields.get("RULEKIND")).map(f => Number(f.get("PRIORITY")) || 0)));
        else if (origins.size) fields.set("PRIORITY",sourcePriority(r));
        appended.push(fields);
        observer?.observed(doc,r,"Design rule",r.type === "fanoutControl" ? "approximated" : "kept",r.type === "fanoutControl" ? "Only the rule scope is encoded." : undefined);
        if (r.type === "fanoutControl") report("Fanout Control rules are written with their scope only. Set their options in Altium.");
      }
    }
    const names = new Set();
    for (const [i,f] of records.entries()) {
      const removed = controlled.has(i+1) && !updated.has(i+1);
      observer?.observed(doc,"Rules record " + (i+1),"Source design rule",removed ? "dropped" : "kept",removed ? "The adopted rule was removed from this board." : undefined);
      if (removed) continue;
      names.add((f.get("NAME") || "").toLowerCase());
      // Preserve an actual Version 4-only rule as such. Never widen an unknown legacy scope.
      writeSource(f);
    }
    for (const fields of appended) {
      const name = fields.get("NAME");let unique = name, suffix = 1;
      while (names.has(unique.toLowerCase())) unique = name + "_" + suffix++;
      if (unique !== name) report("The added rule “" + name + "” is written as “" + unique + "” because another source rule uses its name.");
      names.add(unique.toLowerCase());fields.set("NAME",unique);write(fields,false);
    }
  }
  // xSignals as Altium keeps them ("pin pairs", indexed keys of the Board record): PINPAIRPINSi is the path of
  // pads, start pad, both pads of each series part in order, end pad. The GUID and pad UNIQUEIDs of an
  // imported xSignal are kept; a new one gets a GUID only.
  function pinPairFields(project, doc, defs, src = {ids: {}}) {
    const S = globalThis.WaffleSignals;
    const raw = new Map((doc.sourceClasses || []).filter(l => /^RECORD=xSignal\|/i.test(l)).map(l => { const f = Object.fromEntries(l.split("|").map(x => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)])); return [f.NAME, f]; }));
    let list = [];
    try { list = S ? S.model(project, doc).xSignals() : []; } catch { list = []; }
    if (!list.length) return [];
    const parts = new Map(doc.items.filter(i => i.kind === "part" && i.ref).map(i => [i.ref, i])), out = [["PINPAIRCOUNT", String(list.length)]];
    const pairsOf = part => {
      const pn = part?.pinNets;
      if (!pn) return [];
      if (S?.seriesPairs) return S.seriesPairs(part, A().placedDefinition(defs, part), project?.signals, {through: true});
      const ps = Object.keys(pn).filter(p => pn[p]);
      return ps.length === 2 ? [ps] : [];
    };
    const pads = x => {
      const start = x.from.ref + "-" + x.from.pin, end = x.to.ref + "-" + x.to.pin;
      const startNet = parts.get(x.from.ref)?.pinNets?.[x.from.pin], endNet = parts.get(x.to.ref)?.pinNets?.[x.to.pin];
      const allowed = [...new Set(x.through || [])];
      if (!startNet || !allowed.length) return start + "," + end;
      const maxHops = Math.max(8, allowed.length * 4);
      const queue = [{net: startNet, hops: [], refs: new Set(), usedPins: new Set(), seenNets: new Set([startNet])}];
      let bestReach = null, bestPartial = null, guard = 0;
      while (queue.length && guard++ < 256) {
        const cur = queue.shift();
        if (cur.hops.length && (!bestPartial || cur.refs.size > bestPartial.refs.size || (cur.refs.size === bestPartial.refs.size && cur.hops.length > bestPartial.hops.length))) bestPartial = cur;
        if (endNet && cur.net === endNet && cur.hops.length) {
          if (!bestReach || cur.refs.size > bestReach.refs.size) bestReach = cur;
          if (cur.refs.size === allowed.length) break;
          continue;
        }
        if (cur.hops.length >= maxHops) continue;
        for (const ref of allowed) {
          const part = parts.get(ref), pn = part?.pinNets;
          if (!pn) continue;
          for (const [p0, p1] of pairsOf(part)) {
            const dirs = pn[p0] === cur.net ? [[p0, p1]] : pn[p1] === cur.net ? [[p1, p0]] : [];
            for (const [a, b] of dirs) {
              const nextNet = pn[b], ka = ref + "\0" + a, kb = ref + "\0" + b;
              if (!nextNet || nextNet === cur.net || cur.seenNets.has(nextNet) || cur.usedPins.has(ka) || cur.usedPins.has(kb)) continue;
              const refs = new Set(cur.refs); refs.add(ref);
              const usedPins = new Set(cur.usedPins); usedPins.add(ka); usedPins.add(kb);
              const seenNets = new Set(cur.seenNets); seenNets.add(nextNet);
              queue.push({net: nextNet, hops: [...cur.hops, [ref, a, b]], refs, usedPins, seenNets});
            }
          }
        }
      }
      const chosen = bestReach || bestPartial;
      const path = [start];
      for (const [ref, a, b] of chosen?.hops || []) path.push(ref + "-" + a, ref + "-" + b);
      path.push(end);
      return path.join(",");
    };
    const docKey = fileName(doc.name, ".PcbDoc");
    list.forEach((x, i) => {
      const r = raw.get(x.name), pinStr = pads(x);
      out.push(["PINPAIRNAME" + i, clean(x.name)], ["PINPAIRCOLOR" + i, String(r?.COLOR ?? 7709086)], ["PINPAIROVERRIDECOLORFORDRAW" + i, r?.OVERRIDECOLORFORDRAW ?? "FALSE"], ["PINPAIRPINS" + i, clean(pinStr)]);
      if (r?.PINUNIQUEIDS && r.PINS === pinStr) out.push(["PINPAIRPINUNIQUEIDS" + i, clean(r.PINUNIQUEIDS)]);
      out.push(["PINPAIRGUID" + i, src.ids["xsignal:" + x.name] || "{" + uniqueId(docKey + "/xsignal/" + x.name) + "}"]);
    });
    return out;
  }
  // The mask and overlay colours of the stack, as the 3D view that Altium saves with a board. The view replaces all of
  // Altium's own 3D settings, so the rest of it is what Altium itself writes: without it a layer could be black or hidden.
  const VIEW_3D = "`RECORD=Board`CFGALL.CONFIGURATIONKIND=3`CFG3D.POSITIVETOPSOLDERMASK=TRUE`CFG3D.POSITIVEBOTTOMSOLDERMASK=TRUE`CFG3D.SHOWCOMPONENTBODIES=TRUE`CFG3D.SHOWCOMPONENTSTEPMODELS=TRUE" +
    "`CFG3D.SHOWBOARDCORE=TRUE`CFG3D.SHOWBOARDPREPREG=TRUE`CFG3D.SHOWTOPSILKSCREEN=TRUE`CFG3D.SHOWBOTSILKSCREEN=TRUE`CFG3D.SHOWCUTOUTS=TRUE`CFG3D.USESYSCOLORSFOR3D=FALSE" +
    "`CFG3D.WORKSPACECOLOR=16777215`CFG3D.BOARDCORECOLOR=13491161`CFG3D.BOARDPREPREGCOLOR=0`CFG3D.COPPERCOLOR=2402753`CFG3D.WORKSPACECOLOROPACITY=1.000000`CFG3D.BOARDCORECOLOROPACITY=0.500000" +
    "`CFG3D.BOARDPREPREGCOLOROPACITY=0.500000`CFG3D.TOPSOLDERMASKCOLOROPACITY=0.900000`CFG3D.BOTSOLDERMASKCOLOROPACITY=0.900000`CFG3D.COPPERCOLOROPACITY=1.000000" +
    "`CFG3D.TOPSILKSCREENCOLOROPACITY=1.000000`CFG3D.BOTSILKSCREENCOLOROPACITY=1.000000`CFG3D.BOARDTHICKNESSSCALING=1.000000`CFG3D.EYEDIST=2000";
  function viewFields(doc, {mask, silk}) {
    if (!(mask.Top || mask.Bottom || silk.Top || silk.Bottom)) return [];
    const drawn = WaffleStackup.boardColors(doc), color = side => "`CFG3D." + side.toUpperCase().slice(0, 3);
    return [["3DCONFIGTYPE", ".config_3d"], ["3DCONFIGURATION", VIEW_3D + ["Top", "Bottom"].map(side =>
      color(side) + "SOLDERMASKCOLOR=" + AR.colorRef(mask[side] || drawn.mask, 0x26540d) + color(side) + "SILKSCREENCOLOR=" + AR.colorRef(silk[side] || drawn.silk[side], 0xf0f0f0)).join("")]];
  }
  function exportBoard(project, requested, modelFiles = new Map(), observer, names, nets, sourcePaths = null) {
    const Atr = A(), doc = typeof requested === "string" ? project.documents.find(d => d.id === requested) : requested;
    if (doc?.kind !== "pcb") throw Error("Choose a PCB layout to export.");
    const docKey = fileName(doc.name, ".PcbDoc");
    const defs = new Map(project.library.map(d => [d.id, d])), notes = notebook(), report = observer ? observer.diagnostics(notes.add) : notes.add, text = s => clean(s), length = mm => Atr.units.format(mm, project.units, 4);
    const linkId = linkIds(project);
    names ||= footprintNames(project, observer, report);
    nets ||= netNames(project, observer, report);
    const counts = {components: 0, pads: 0, tracks: 0, arcs: 0, vias: 0, fills: 0, texts: 0, regions: 0, polygons: 0, rules: 0, nets: 0};
    for (const m of doc.notes || []) notes.add(m);
    // Altium's workspace starts at its absolute origin, so a board with negative Altium coordinates
    // (any Waffle board drawn below and right of its origin, Y down) moves up by a whole 100 mil
    // step. The relative origin takes the same shift as the artwork. Boards
    // already in Altium's workspace keep their absolute coordinates.
    const ext = Atr.docBounds?.(doc, defs) || Atr.bounds(doc.outline?.length ? doc.outline : [[0, 0]]) || [0, 0, 0, 0];
    const step = 2.54, sx = ext[0] < 0 ? Math.ceil((25.4 - ext[0]) / step) * step : 0, sy = -ext[3] < 0 ? Math.ceil((25.4 + ext[3]) / step) * step : 0;
    if (sx || sy) report("Board coordinates were shifted by (" + length(sx) + ", " + length(-sy) + ") to keep all primitives in Altium's positive workspace.");
    const X = v => mil(v + sx), Y = v => mil(sy - v), XY = (kx, ky, p) => [[kx, X(p[0])], [ky, Y(p[1])]];
    // Two vertices are one only when the file writes them as one: a closing vertex a few nanometres from the first is the source's own.
    const sameTick = (a, b) => X(a[0]) === X(b[0]) && Y(a[1]) === Y(b[1]);
    const rot = a => globalThis.WaffleTranslatorPrecision?.angle(a) ?? n4(mod(-(a || 0), 360));
    // Unions: an imported union keeps its Altium index, from which its unionId was made (pcb-import.js
    // unionOf); a union made in Waffle takes the next free index.
    const unionIndex = new Map(), unionIds = new Set(doc.items.map(i => i.unionId).filter(Boolean));
    const ids = unionIds.size && globalThis.WaffleAltiumIds?.scope(fileName(doc.name, ".PcbDoc"));
    for (let n = 1; ids && n <= 65535 && unionIndex.size < unionIds.size; n++) {
      const id = "union:" + ids.link("union:" + n);
      if (unionIds.has(id)) unionIndex.set(id, n);
    }
    let nextUnion = Math.max(0, ...unionIndex.values());
    for (const id of unionIds) if (!unionIndex.has(id)) unionIndex.set(id, ++nextUnion);
    // A locked free object: every record written for it (its Polygon record, or each primitive it is
    // drawn with) carries LOCKED=TRUE, and a union member its UNIONINDEX. A component states its own lock; its primitives have none.
    let lockedObject = false, unionObject;
    const writeLocked = (item, write) => {
      lockedObject = item.locked === true; unionObject = unionIndex.get(item.unionId);
      try { return write(); } finally { lockedObject = false; unionObject = undefined; }
    };
    // Objects on a mechanical layer above 16, as Altium writes them (AR.highMechanical): the layer's name in the file to the board's keys for it.
    const highLayers = new Map();
    const onHighLayer = fields => {
      const name = fields.find(f => f[0] === "LAYER")?.[1];
      if (!AR.highMechanical(name)) return fields;
      if (!highLayers.has(name)) highLayers.set(name, new Set());
      return fields.flatMap(f => f[0] === "LAYER" || f[0] === "DIMENSIONLAYER" ? [[f[0], "MECHANICAL16"], [f[0] + "_V7", name]] : [f]);
    };
    const lines = [], push = fields => {
      const row = onHighLayer(fields);
      return lines.push(record(lockedObject || unionObject ? [...row, ...lockedObject ? [["LOCKED", "TRUE"]] : [], ...unionObject ? [["UNIONINDEX", unionObject]] : []] : row, report));
    };
    let stack = null;
    try { stack = doc.stackup ? globalThis.WaffleStackup?.get?.(doc, defs) || doc.stackup : null; } catch { stack = doc.stackup || null; }
    const copper = (stack?.layers || []).filter(l => COPPER.test(l.key || ""));
    // Nets in name order; IDs are positions.
    const netList = [...boardNets(doc, defs, copper)].sort(), netId = new Map(netList.map((s, k) => [s, k]));
    const netField = net => net && netId.has(net) ? [["NET", netId.get(net)]] : [];
    // Each net's name in the file. The format cannot hold a line break or a "|", nor a space at an end, and Altium does
    // not tell capital from small letters: two names that differ only there get a number, so that they stay two nets.
    // Names that need no change keep theirs.
    const netText = new Map(), plain = name => text(name).trim(), up = name => name.toUpperCase(), taken = new Map(), renamedNets = [], respelledNets = [];
    for (const name of netList) if (plain(nets.net(name)) === name && !taken.has(up(name))) taken.set(up(name), name);
    for (const name of netList) {
      const base = plain(nets.net(name));
      let own = base;
      if (taken.get(up(name)) !== name) {
        for (let n = 2; !own || taken.has(up(own)); n++) own = base + "_" + n;
        taken.set(up(own), name);
        (plain(name) === name ? respelledNets : renamedNets).push('"' + name.replace(/\s/g, " ") + '" as "' + own + '"');
      }
      netText.set(name, own);
    }
    if (renamedNets.length) report("Net names a text board cannot hold are written changed: " + listed(renamedNets) + ".");
    if (respelledNets.length) report(caseNote(respelledNets));
    const netLabel = name => netText.get(name) ?? text(name);
    // A rule's net by its written name. In an Altium query a name means the nets of every letter case.
    const netQuery = !renamedNets.length && !respelledNets.length ? null : (name, anyCase) => {
      const list = netList.filter(n => anyCase ? up(n) === up(name) : n === name).map(n => "InNet('" + netLabel(n).replace(/'/g, "''") + "')");
      return list.length > 1 ? "(" + list.join(" Or ") + ")" : list[0];
    };
    // The scopes of a source rule with the written names, where it compares a net with one name. Any other word in them
    // that meant a net by its former name is left, and the rule is named in the notes.
    const respelled = netList.filter(name => netLabel(name) !== name), openRules = new Set();
    const scopeNets = /\{[^}]*\}|'(?:[^']|'')*'|\bInNet\s*\(\s*(?:'((?:[^']|'')*)'\s*|([^'(),]*))\)|\bNet\s*(=|<>)\s*(?:'((?:[^']|'')*)'|([^\s'(),<>=]+)(?=\s*(?:$|\)|&&|\|\||(?:And|Or|Xor)\b)))/gi;
    const rewriteScope = query => {
      let rest = "", last = 0;
      const out = query.replace(scopeNets, (whole, quoted, plainName, op, value, word, at) => {
        const name = (quoted ?? value)?.replace(/''/g, "'") ?? (plainName ?? word)?.trim(), found = name && netQuery(name, true);
        rest += query.slice(last, at) + (found || whole[0] === "{" ? " " : whole); last = at + whole.length;
        return !found || !respelled.some(n => up(n) === up(name)) ? whole : op === "<>" ? "Not (" + found + ")" : found;
      });
      return {out, rest: rest + query.slice(last)};
    };
    const matcher = globalThis.WaffleDesignQuery?.glob || (word => name => up(word) === up(name));
    const namesFormer = scope => (scope.match(/'(?:[^']|'')*'|[^\s'(),<>=]+/g) || []).some(word => {
      const meets = matcher(word.replace(/^'|'$/g, "").replace(/''/g, "'"));
      return respelled.some(n => meets(n) !== meets(netLabel(n)));
    });
    const sourceScopes = !respelled.length ? null : (line, fields, setScopes) => {
      const native = fields.has("SCOPE1EXPRESSION") || fields.has("SCOPE2EXPRESSION"), row = native ? null : globalThis.WaffleAltiumRules?.describe(line);
      const before = native ? [1, 2].map(n => fields.get("SCOPE" + n + "EXPRESSION") ?? "All") : row ? [row.first, row.second] : [];
      const after = before.map(rewriteScope), known = !before.some(scope => /^Legacy scope/.test(scope));
      if (known && after.some((scope, k) => scope.out !== before[k])) setScopes(fields, after.map(scope => scope.out));
      const left = known && before.length ? after.map(scope => scope.rest) : [...fields].filter(([key]) => /^SCOPE[12]_\d+_VALUE$/.test(key)).map(([, value]) => "'" + value.replace(/'/g, "''") + "'");
      if (left.some(namesFormer)) openRules.add(fields.get("NAME") || fields.get("RULEKIND"));
    };
    // Board: outline and layer stack.
    const checkSel = doc.ruleCheckSelection || globalThis.WaffleAltiumRuleConversion?.sourceCheckSelection?.(doc);
    const board = [["RECORD", "Board"], ["KIND", "Protel_Advanced_PCB"], ["VERSION", "5.00"], ["FILENAME", text(fileName(doc.name, ".PcbDoc"))],
      ...(doc.origin ? XY("ORIGINX", "ORIGINY", doc.origin) : []),
      ...(checkSel?.batch?.length || checkSel?.online?.length ? [["WAFFLE.DRC.BATCHOFF", (checkSel.batch || []).join(",")], ["WAFFLE.DRC.ONLINEOFF", (checkSel.online || []).join(",")]] : [])];
    const sourceClasses = globalThis.WaffleAltiumRules?.classes?.(doc.sourceClasses || []);
    board.push(...pinPairFields(project, doc, defs, sourceClasses));
    const outline = doc.outline || [];
    const contourFields = (segments, vertices) => AR.contourFields(segments, X, Y, vertices);
    const perimeter = globalThis.WaffleBoardShape?.fresh(doc)?.contour;
    if (outline.length >= 3) {
      // A Board uses consecutive vertex pairs. The last row terminates its last edge.
      const edges = perimeter ? perimeter.slice() : outline.map(a => ({kind:"line",a}));
      const vertices = edges.map((edge, k) => edge.kind === "arc" ? AR.arcStart(edges, k) : edge.a);
      const start = vertices[0];
      // Board6 and saved projects can already include the closing row as a zero-length line.
      while (edges.length > 1) {
        const last = edges.at(-1);
        if (last.kind !== "line" || X(last.a[0]) !== X(start[0]) || Y(last.a[1]) !== Y(start[1])) break;
        edges.pop(); vertices.pop();
      }
      edges.push({kind:"line",a:start}); vertices.push(start);
      for (const field of contourFields(edges,vertices)) board.push(field);
    } else report("No closed board outline available.");
    // Copper layers in stack order: Top (1), Mid n (n+1), Internal Plane p (38+p), Bottom (32).
    const explicitStack = !!(doc.stackup && copper.length >= 2);
    const inner = new Set(), itemInner = new Set();
    const markInto = set => l => { const m = /^Inner (\d+)$/.exec(l || ""); if (m) set.add(+m[1]); };
    const mark = markInto(inner), markItem = markInto(explicitStack ? itemInner : inner);
    const markObj = o => {
      if (!o) return;
      markItem(o.layer); markItem(o.fromLayer); markItem(o.toLayer);
      for (const bd of A().backdrillsOf(o)) markItem(bd.toLayer);
      if (o.padStack && typeof o.padStack === "object") for (const k of Object.keys(o.padStack)) markItem(k);
    };
    for (const i of doc.items) {
      markObj(i);
      if (i.kind === "part") {
        const fp = Atr.placedFootprint(defs, i, doc);
        for (const p of fp?.pads || []) markObj(p);
        for (const s of fp?.shapes || []) markItem(s.layer);
      }
    }
    for (const l of copper) mark(l.key);
    if (!explicitStack) {
      for (const dp of stack?.drillPairs || []) { mark(dp?.from); mark(dp?.to); }
      for (const bp of stack?.backdrillPairs || []) mark(bp?.toLayer);
    }
    const chain = ["Top", ...[...inner].sort((a, b) => a - b).filter(k => k >= 1 && k <= 30).map(k => "Inner " + k), "Bottom"];
    if (explicitStack) {
      const offStack = [...itemInner].filter(k => !inner.has(k)).sort((a, b) => a - b).map(k => "Inner " + k);
      if (offStack.length) report("Items on inner layers outside the board stackup (" + offStack.join(", ") + ") were left outside the exported layer stack.");
    }
    if ([...inner].some(k => k > 30)) report("Inner layers beyond 30 have no Altium mid layer and were left out.");
    // A layer with plane pours (or stackup type "Plane") is an internal plane, numbered by its
    // pours' PLANE<n>. In stack order a layer keeps its number unless an earlier layer has it;
    // that layer, and one with no usable number, takes the next free one.
    const chainSet = new Set(chain);
    const planePours = doc.items.filter(i => i.kind === "polygon" && i.powerPlane && chainSet.has(i.layer));
    const depth = l => +(/^Inner (\d+)$/.exec(l || "")?.[1] || 0);
    const planes = new Map(), used = new Set(), later = [], unplaced = [];
    for (const l of [...new Set(planePours.map(i => i.layer))].sort((a, b) => depth(a) - depth(b))) {
      if (l === "Top" || l === "Bottom") continue;
      const n = planePours.find(i => i.layer === l && /^PLANE(?:[1-9]|1[0-6])$/.test(i.powerPlane.sourceLayer || ""))?.powerPlane.sourceLayer;
      if (n && !used.has(n)) { planes.set(l, n); used.add(n); } else later.push([l, n]);
    }
    for (const [l, n] of later) {
      const free = Array.from({length: 16}, (_, k) => "PLANE" + (k + 1)).find(x => !used.has(x));
      if (!free) { unplaced.push(l); continue; }
      planes.set(l, free); used.add(free);
      if (n) report("Internal plane " + n + " is set on more than one layer: " + l + " exports as " + free + ".");
    }
    let planeOverflow = unplaced.length;
    for (const key of chain) {
      if (planes.has(key) || key === "Top" || key === "Bottom") continue;
      const layer = copper.find(l => l.key === key);
      if (layer?.type !== "Plane") continue;
      const free = Array.from({length: 16}, (_, k) => "PLANE" + (k + 1)).find(x => !used.has(x));
      if (free) { planes.set(key, free); used.add(free); }
      else planeOverflow++;
    }
    if (planeOverflow) report("Internal planes beyond 16 export as signal (mid) layers; Altium supports at most 16 internal planes.");
    // The pullback is the board edge clearance the layer's plane pours set (the largest), or
    // stackup layer.pullback, left out when none sets one. Altium has no signal copper on a plane layer.
    const pullback = new Map();
    for (const l of planes.keys()) {
      const pours = planePours.filter(i => i.layer === l), values = [...new Set(pours.map(i => +i.boardClearance || 0))].sort((a, b) => a - b);
      const stackLayer = copper.find(c => c.key === l);
      if (pours.some(i => typeof i.boardClearance === "number" && Number.isFinite(i.boardClearance))) pullback.set(l, values.at(-1));
      else if (Number.isFinite(stackLayer?.pullback) && stackLayer.pullback >= 0) pullback.set(l, stackLayer.pullback);
      if (pullback.has(l) && values.length > 1) report("The plane pours on " + l + " have different board edge clearances (" + values.map(length).join(", ") + "); its pullback is the largest.");
      const signal = doc.items.filter(i => i.layer === l && (i.kind === "track" || (i.kind === "graphic" && !i.planeVoid) || i.kind === "polygon" && !i.powerPlane && !i.cutout && stackLayer?.type !== "Plane")).length;
      if (signal) report(l + " is internal plane " + planes.get(l) + " but also holds " + signal + (signal === 1 ? " track, shape or positive pour; it is" : " tracks, shapes or positive pours; they are") + " written to " + layerOf(l) + ", which is not in the layer stack.");
    }
    const copperLayerOf = l => planes.has(l) ? planes.get(l) : layerOf(l);
    const idOf = key => planes.has(key) ? 38 + Number(planes.get(key).slice(5)) : key === "Top" ? 1 : key === "Bottom" ? 32 : +key.slice(6) + 1;
    const planePolys = new Map();
    for (const i of doc.items) if (i.kind === "polygon" && !i.cutout && planes.has(i.layer)) {
      if (!planePolys.has(i.layer)) planePolys.set(i.layer, []);
      planePolys.get(i.layer).push(i);
    }
    const planeNetByKey = new Map();
    const layerName = key => text(copper.find(l => l.key === key)?.name || (key === "Top" ? "Top Layer" : key === "Bottom" ? "Bottom Layer" :
      planes.has(key) ? "Internal Plane " + planes.get(key).slice(5) : "Mid-Layer " + key.slice(6)));
    // A layer as a rule scope names it: as this file calls it.
    const OTHER_LAYERS = {Silk: "Top Overlay", "Bottom silk": "Bottom Overlay", "Top mask": "Top Solder", "Bottom mask": "Bottom Solder", Multi: "Multi-Layer"};
    const scopeLayerName = key => chainSet.has(key) ? layerName(key) : OTHER_LAYERS[key] || key;
    chain.forEach((key, k) => {
      const id = idOf(key), next = k < chain.length - 1 ? idOf(chain[k + 1]) : 0, layer = copper.find(l => l.key === key);
      const planeNum = id >= 39 ? id - 38 : 0;
      board.push(["LAYER" + id + "NAME", layerName(key)], ["LAYER" + id + "NEXT", next],
        ["LAYER" + id + "PREV", k ? idOf(chain[k - 1]) : 0], ["LAYER" + id + "MECHENABLED", "TRUE"], ["LAYER" + id + "COPTHICK", mil(layer?.thickness || .035)]);
      if (planeNum) {
        if (pullback.has(key)) board.push([planes.get(key) + "PULLBACK", mil(pullback.get(key))], ["LAYER" + id + "PULLBACKDISTANCE", mil(pullback.get(key))]);
        const list = planePolys.get(key) || [];
        const distinctNets = new Set(list.map(z => z.net).filter(Boolean));
        const multiSplit = list.length > 1 || distinctNets.size > 1;
        const rawPlaneNet = layer?.planeNet || layer?.net || "";
        const cleanPlaneNet = rawPlaneNet && !isPlaneSentinel(rawPlaneNet) ? rawPlaneNet : "";
        const planeNet = multiSplit ? "" : (cleanPlaneNet || (list.length === 1 && list[0].net) || "");
        if (planeNet && list.length <= 1) planeNetByKey.set(key, planeNet);
        const headerNet = distinctNets.size > 1 ? "(Multiple Nets)"
          : (list.length > 0 && distinctNets.size === 1 && list.every(z => z.net)) ? netLabel([...distinctNets][0])
          : planeNet ? netLabel(planeNet) : "(No Net)";
        board.push(["PLANE" + planeNum + "NETNAME", headerNet]);
      }
      if (next) {
        const list = stack?.layers || [], a = list.indexOf(layer), b = list.findIndex(l => l.key === chain[k + 1]);
        const diel = a >= 0 && b > a ? list.slice(a + 1, b).filter(l => /^(?:Dielectric|Adhesive|Coverlay)$/.test(l.type) && l.thickness > 0) : [];
        const h = diel.reduce((s, l) => s + l.thickness, 0) || (chain.length === 2 ? 1.5 : 1.5 / (chain.length - 1));
        // These fields hold one dielectric between two copper layers. For several, Altium puts the whole height here,
        // the constant of the layers in series, and one type and material only where all agree.
        const materials = new Set(diel.map(l => l.material || "FR-4")), dk = l => l.dk || 4.8;
        const constant = diel.length > 1 ? h / diel.reduce((s, l) => s + l.thickness / dk(l), 0) : dk(diel[0] || {});
        board.push(["LAYER" + id + "DIELTYPE", diel.length && diel.every(l => l.dielectric === "Prepreg") ? 2 : 1], ["LAYER" + id + "DIELCONST", n4(constant)], ["LAYER" + id + "DIELHEIGHT", mil(h)],
          ["LAYER" + id + "DIELMATERIAL", text(materials.size > 1 ? "Composite dielectric" : [...materials][0] || "FR-4")]);
        if (diel.length > 1) report("The " + diel.length + " dielectrics between " + (layer.name || key) + " and " + (list[b].name || chain[k + 1]) + " are written as one of the same height and capacitance (" +
          diel.map(l => (l.name || l.type) + " " + length(l.thickness) + ", Dk " + dk(l)).join("; ") + " as " + length(h) + ", Dk " + +constant.toFixed(3) + ").");
        else if (stack && !diel.length) report("No dielectric is set below " + (layer?.name || key) + ". The file gives it " + length(h) + " of FR-4.");
      }
    });
    // Drill pairs (real Altium LAYERPAIR<n>LOW / LAYERPAIR<n>HIGH) and backdrill pairs.
    const chainRank = new Map(chain.map((k, idx) => [k, idx]));
    const drillPairMap = new Map(), backdrillPairMap = new Map();
    const recordDrillPair = (fromKey, toKey) => {
      if (!fromKey || !toKey || fromKey === toKey) return;
      let loKey = fromKey, hiKey = toKey;
      if ((chainRank.get(loKey) ?? 0) > (chainRank.get(hiKey) ?? 0)) [loKey, hiKey] = [hiKey, loKey];
      const a = copperLayerOf(loKey), b = copperLayerOf(hiKey);
      if (!a || !b || a === b) return;
      const pairKey = a + "\0" + b;
      if (!drillPairMap.has(pairKey)) drillPairMap.set(pairKey, [a, b]);
    };
    const hasDeclaredPairs = !!(stack?.drillPairs?.length);
    if (globalThis.WaffleStackup?.drillPairs && stack) {
      for (const dp of globalThis.WaffleStackup.drillPairs(doc, defs, stack)) if (!hasDeclaredPairs || dp.defined) recordDrillPair(dp.from, dp.to);
    } else {
      for (const dp of stack?.drillPairs || []) recordDrillPair(dp?.from, dp?.to);
    }
    const recordBackdrillPair = (side, toLayer, spec) => {
      const from = side === "bottom" ? "Bottom" : "Top", to = copperLayerOf(toLayer);
      if (!to) return;
      const bk = from + "\0" + to;
      if (!backdrillPairMap.has(bk)) backdrillPairMap.set(bk, {from, to, stubMax: spec.stubMax, diameter: spec.diameter});
    };
    for (const bp of stack?.backdrillPairs || []) if (bp) recordBackdrillPair(bp.side, bp.toLayer, bp);
    const collectViaPairs = v => {
      if (!hasDeclaredPairs) recordDrillPair(v.fromLayer || "Top", v.toLayer || "Bottom");
      for (const bd of A().backdrillsOf(v)) recordBackdrillPair(bd.side, bd.toLayer, bd);
    };
    for (const i of doc.items) {
      if (i.kind === "via") collectViaPairs(i);
      else if (i.kind === "pad" && i.drill > 0) recordDrillPair("Top", "Bottom");
      else if (i.kind === "part") {
        const fp = Atr.placedFootprint(defs, i, doc);
        for (const p of fp?.pads || []) {
          if (p.kind === "via") collectViaPairs(p);
          else if (p.drill > 0) recordDrillPair("Top", "Bottom");
        }
      }
    }
    const allPairs = [...drillPairMap.values()];
    const hasNonThroughPair = allPairs.some(([a, b]) => !(a === "TOP" && b === "BOTTOM"));
    if (hasNonThroughPair) {
      allPairs.forEach(([a, b], idx) => {
        board.push(["LAYERPAIR" + idx + "LOW", a], ["LAYERPAIR" + idx + "HIGH", b],
          ["LAYERPAIR" + idx + "DRILLGUIDE", "FALSE"], ["LAYERPAIR" + idx + "DRILLDRAWING", "FALSE"]);
      });
    }
    const backdrillPairs = [...backdrillPairMap.values()];
    if (backdrillPairs.length) {
      board.push(["BACKDRILLPAIRCOUNT", backdrillPairs.length]);
      backdrillPairs.forEach((bp, idx) => {
        board.push(["BACKDRILLPAIR" + idx + "FROM", bp.from], ["BACKDRILLPAIR" + idx + "TOLAYER", bp.to]);
        if (Number.isFinite(bp.stubMax) && bp.stubMax >= 0) board.push(["BACKDRILLPAIR" + idx + "STUBMAX", mil(bp.stubMax)]);
        if (Number.isFinite(bp.diameter) && bp.diameter > 0) board.push(["BACKDRILLPAIR" + idx + "DIAMETER", mil(bp.diameter)]);
      });
    }
    // A side without a solder mask has one of no height: a reader takes missing fields for a usual mask.
    const firstCopper = stack ? stack.layers.indexOf(copper[0]) : 0;
    if (stack) for (const side of ["TOP", "BOTTOM"]) {
      const mask = stack.layers.find((l, k) => l.type === "Solder Mask" && k < firstCopper === (side === "TOP"));
      board.push([side + "HEIGHT", mil(mask ? mask.thickness ?? .01016 : 0)], [side + "MATERIAL", text(mask?.material || "Solder Resist")], [side + "CONST", n4(mask?.dk || 3.5)]);
    }
    for (let k = 1; k <= 16; k++) { const name = doc.layerNames?.[AR.pcbLayerFromAltium(56 + k)]; if (name) board.push(["LAYER" + (56 + k) + "NAME", text(name)]); }
    const colors = stack ? WaffleStackup.painted(stack) : null;
    if (colors) board.push(...viewFields(doc, colors));
    push(board);
    const boardLine = lines.length - 1;
    netList.forEach((name, k) => { push([["RECORD", "Net"], ["ID", k], ["NAME", netText.get(name)], ...(AR.colorRef(doc.netColors?.[name]) != null ? [["COLOR", AR.colorRef(doc.netColors[name])], ["OVERRIDECOLORFORDRAW", "TRUE"]] : [])]); counts.nets++; });
    // Primitives. owner: component ID or null.
    const ownerField = owner => owner == null ? [] : [["COMPONENT", owner]];
    const zones = doc.items.filter(i => i.kind === "polygon" && !i.cutout && i.points?.length >= 3 && COPPER.test(i.layer || "") && copperLayerOf(i.layer));
    const zoneRecords = new Map(zones.map((p,n) => [p.id,n]));
    const pourParent = i => zoneRecords.has(i.sourcePour) ? [["POLYGON",zoneRecords.get(i.sourcePour)]] : [];

    // Parent IDs precede every primitive which references them. A Polygon has
    // a repeated closing vertex, a UTF-16 code-unit list for its name, and
    // AREATHRESHOLD in square 1/10000 mil (not square mil).
    for (const zone of observer ? observer.items(doc,zones,() => counts.polygons) : zones) {
      const id = zoneRecords.get(zone.id), isPlane = planes.has(zone.layer);
      const layer = copperLayerOf(zone.layer);
      const exact = globalThis.WaffleBoardShape?.regionOf(zone)?.contour;
      const edges = exact ? exact.slice() : zone.points.map(a => ({kind:"line",a}));
      const first = edges[0].kind === "arc" ? Atr.arcPoint(edges[0],edges[0].start) : edges[0].a;
      if (exact || !Atr.same(first,edges.at(-1).a)) edges.push({kind:"line",a:first});
      const name = String(zone.name || "").split("").map(ch => ch.charCodeAt(0)).join(",");
      const outlined = zone.fillMode === "outline", hatched = zone.fillMode === "hatched";
      const zoneNet = zone.net || (isPlane ? planeNetByKey.get(zone.layer) || "" : "");
      const settings = [["RECORD","Polygon"],["ID",id],...netField(zoneNet),["INDEXFORSAVE",id],["LAYER",layer],
        ["POLYGONTYPE",isPlane ? "Split Plane" : "Polygon"],["POUROVER",TRUE(zone.pourOverSameNet !== false)],["REMOVEDEAD",TRUE(zone.removeDeadCopper !== false)],
        ["GRIDSIZE",mil(zone.hatchPitch || (hatched ? .5 : .254))],["TRACKWIDTH",mil(zone.hatchWidth || (hatched || outlined ? .15 : .254))],
        ["HATCHSTYLE",outlined ? "None" : hatched ? zone.hatchAngle === 45 ? "45Degree" : zone.hatchAngle === 0 ? "Horizontal" : "90Degree" : "Solid"],
        ["MINPRIMLENGTH",mil(zone.minPrimLength ?? .0762)]];
      for (const pair of contourFields(edges)) settings.push(pair);
      if (zone.sourcePourOver?.sameNet === zone.pourOverSameNet && [0,1,2].includes(zone.sourcePourOver?.style))
        settings.push(["POUROVERSTYLE",zone.sourcePourOver.style]);
      settings.push(["SHELVED",TRUE(!!zone.shelved)],["RESTORELAYER","UNKNOWN"],["RESTORENET",netLabel(zone.net || "")],
        ["ARCRESOLUTION",mil(zone.arcApproximation ?? .0127)], ["REMOVEISLANDSBYAREA",TRUE(zone.islandAreaThreshold > 0)],
        ["AREATHRESHOLD",zone.islandAreaThreshold > 0 ? zone.islandAreaThreshold / AR.TICK_SQ : 0],
        ["REMOVENECKS",TRUE(zone.neckWidth > 0)],["NECKWIDTHTHRESHOLD",mil(zone.neckWidth || 0)],
        ["NAME",name],["POURINDEX",Math.round(+zone.pourIndex || 0)]);
      writeLocked(zone, () => push(settings));counts.polygons++;
      if (zone.connectStyle && zone.connectStyle !== "relief" || zone.clearance != null)
        report("Pour connect styles and clearances come from Altium's design rules. Per-pour overrides require review after repouring in Altium.");
    }
    const drawing = doc.pcbDrawing, P = globalThis.WafflePolygonPour, archive = globalThis.WafflePCBPours;
    let saved = WaffleCopper.regions(doc), replaced = new Set();
    if (saved.length || drawing?.sourceHatchSignature || Object.keys(drawing?.pourSignatures || {}).length || doc.items.some(i => i.sourcePour != null)) {
      if (P && archive) {
        const current = P.outputCopper(doc, defs, {project, evaluatedOnly:true});
        saved = current.regions; replaced = new Set(current.filled);
      } else if (!archive?.matchesSignature(doc,defs,project)) {
        throw Error("Stored polygon copper could not be verified. Load the polygon pour engine before exporting this board.");
      }
    }

    function track(points, width, layer, net, owner, extra = []) {
      for (let k = 1; k < points.length; k++) {
        const a = points[k - 1], b = points[k];
        // A two-point stroke is one track even when its ends meet: Altium draws it as a round dot. A
        // longer path skips only a vertex that repeats the previous one in the file's own ticks, so a
        // segment shorter than the model's connection key still reads back.
        if (points.length > 2 && sameTick(a, b)) continue;
        push([["RECORD", "Track"], ["LAYER", layer], ...ownerField(owner), ...netField(net), ...XY("X1", "Y1", a), ...XY("X2", "Y2", b), ["WIDTH", mil(width)], ...extra]);
        counts.tracks++;
      }
    }
    // A Fill is a rectangle before its optional rotation around the centre.
    function filled(points, layer, net, owner, extra = []) {
      let ps = points;
      if (ps.length === 5 && Atr.same(ps[0], ps[4])) ps = ps.slice(0,-1);
      if (ps.length !== 4) return false;
      const [a,b,c,d] = ps, u=[b[0]-a[0],b[1]-a[1]], v=[c[0]-b[0],c[1]-b[1]];
      const w=Math.hypot(...u), h=Math.hypot(...v);
      if (!(w>0 && h>0) || Math.abs(u[0]*v[0]+u[1]*v[1])>1e-7*w*h ||
          Math.hypot(c[0]-u[0]-d[0],c[1]-u[1]-d[1])>1e-6) return false;
      const x=(a[0]+c[0])/2, y=(a[1]+c[1])/2, angle=Math.atan2(u[1],u[0])*180/Math.PI;
      push([["RECORD","Fill"],["LAYER",layer],...ownerField(owner),...netField(net),
        ...XY("X1","Y1",[x-w/2,y+h/2]),...XY("X2","Y2",[x+w/2,y-h/2]),["ROTATION",rot(angle)],...extra]);
      counts.fills++; return true;
    }
    function regionRecord(points, shape, layer, net, owner, kind, extra = [], raw = null, sub = -1) {
      const S = globalThis.WaffleBoardShape;
      // Straight native hole vertices are already precise. Display flattening
      // rounds to a nanometre, enough to push a tangential hole beyond its wall.
      const holes = raw ? raw.slice(1) : (shape?.cutouts || []).map(c =>
        c.every(e => e.kind === "line") ? c.map(e => e.a) : S.flattenContour(c));
      const fields = [["RECORD", "Region"], ["INDEXFORSAVE", counts.regions], ["LAYER", layer], ["V7_LAYER", layer], ...ownerField(owner), ...netField(net),
        ["KIND", kind === "polygon cutout" ? 1 : 0], ["ISBOARDCUTOUT", TRUE(kind === "board cutout")],
        // Designer selects typed VX/Y edges when the field is present, even
        // when the text says FALSE. Its flat MVX/Y records omit it entirely.
        ["ISSHAPEBASED", shape ? "TRUE" : undefined], ["SUBPOLYINDEX", sub], ...extra];
      // A hole coordinate the contour's vertices also have takes whole ticks, as the contour's mil fields do, so a
      // hole on the contour's line stays on it when read. Other coordinates keep their position to a millionth of
      // a tick, which reads back to the same value.
      const lines = (shape?.contour || []).filter(e => e.kind === "line").flatMap(e => [e.a, e.b]);
      const xs = new Set(lines.map(p => p[0])), ys = new Set(lines.map(p => p[1]));
      const at = (v, own, shared) => shared.has(own) ? Math.round(v / MIL * 1e4) : Math.round(v / FRAC * 1e6) / 1e6;
      const vertices = (ring, prefix) => {
        for (let k = 0; k < ring.length; k++) {
          const [x,y] = ring[k];
          fields.push([prefix+"VX"+k,raw ? x+sx/FRAC : at(sx+x,x,xs)], [prefix+"VY"+k,raw ? y+sy/FRAC : at(sy-y,y,ys)]);
        }
      };
      if (shape) {
        fields.push(["MAINCONTOURVERTEXCOUNT", shape.contour.length]);
        for (const pair of contourFields(shape.contour)) fields.push(pair);
      } else {
        let ring = raw ? raw[0] : points.length > 3 && sameTick(points[0], points.at(-1)) ? points.slice(0,-1) : points;
        if (!raw && ring.length >= 3 && !extra.some(f => f[0] === "WAFFLE.CUSTOMPAD")) {
          // The winding pcb-import.js bridgeHoles gives a ring; where it starts is left as it is.
          let area = 0;
          for (let k = 0; k < ring.length; k++) { const a = ring[k], b = ring[(k + 1) % ring.length]; area += a[0] * b[1] - b[0] * a[1]; }
          if (area < 0) ring = ring.slice().reverse();
        }
        fields.push(["MAINCONTOURVERTEXCOUNT",ring.length]);vertices(ring,"M");
      }
      fields.push(["HOLECOUNT",holes.length]);
      holes.forEach((ring,h) => {
        fields.push(["HOLE"+h+"VERTEXCOUNT",ring.length]);vertices(ring,"H"+h);
      });
      push(fields); counts.regions++;
    }
    const shapeAPI = globalThis.WaffleBoardShape, boardShape = shapeAPI?.fresh(doc);
    for (const [i, contour] of (boardShape?.cutouts || []).entries())
      regionRecord([], shapeAPI.cutoutRegion(boardShape,i) || {contour}, "MULTILAYER", "", null, "board cutout");
    function textRecord(o, layer, owner, extra = [], source) {
      const size=o.size>0?o.size:1, width=o.width>0?o.width:Math.min(.25,size/8);
      const ttf=o.font==="truetype", angle=o.angle||0, fields=[];
      // Part text (.Designator) is laid out as the part shows it; TEXT keeps the special string.
      const {mirrored:mirror,code,box,at:baseline}=AR.textPlacement(o, /^BOTTOM/i.test(layer), globalThis.WafflePCBText, o.shown ?? o.text);
      if(code)fields.push(["TTFINVERTEDTEXTJUSTIFY",code],["ADVANCESNAPPING","TRUE"],...XY("JUSTIFICATIONCENETERX","JUSTIFICATIONCENETERY",[o.x,o.y]));
      if(box && box.width>0 && box.height>0){
        const pen=ttf?0:width;
        fields.push(["INVRECTWIDTH",mil(box.width+pen)],["INVRECTHEIGHT",mil(box.height+pen)],["USEINVERTEDRECTANGLE",TRUE(box.mode==="frame")]);
      }
      const value=String(o.text??"");
      push([["RECORD","Text"],["LAYER",layer],...ownerField(owner),...XY("X","Y",baseline),["HEIGHT",mil(size)],["WIDTH",mil(width)],
        ["ROTATION",observer?.precision?.angle(source) ?? rot(angle)],["MIRROR",TRUE(mirror)],["FONT",o.strokeFont==="sans"?"SansSerif":o.strokeFont==="serif"?"Serif":"DEFAULT"],
        ["USETTFONTS",TRUE(ttf)],["TEXTKIND",ttf?1:0],["FONTNAME",text(o.family||"Arial")],["BOLD",TRUE(!!o.bold)],["ITALIC",TRUE(!!o.italic)],
        ["INVERTED",TRUE(!!o.inverted)],["INVERTEDTTTEXTBORDER",o.margin!=null?mil(o.margin):undefined],
        ["TEXT",text(value)],["WIDESTRING",value.split("").map(c=>c.charCodeAt(0)).join(",")],...fields,...extra]);
      counts.texts++;
    }
    function arcRecord(g, layer, width, net, owner, extra = []) {
      // Altium arcs always run counter-clockwise. Swap the endpoints of a clockwise path
      // and retain its traversal sense for an editable Waffle round trip.
      const start = mod(g.ccw ? g.start : g.end, 360), full = Math.abs(Atr.arcSweep(g)) === 360;
      const end = full ? start + 360 : mod(g.ccw ? g.end : g.start, 360);
      // Designer reads the dotted fields. X/Y keep older Waffle readers interoperable.
      push([["RECORD", "Arc"], ["LAYER", layer], ...ownerField(owner), ...netField(net), ...XY("LOCATION.X", "LOCATION.Y", g.c),
        ...XY("X", "Y", g.c), ["RADIUS", mil(g.r)], ["STARTANGLE", start], ["ENDANGLE", end], ["WIDTH", mil(width)],
        ...(!g.ccw ? [["WAFFLECLOCKWISE", "TRUE"]] : []), ...extra]);
      counts.arcs++;
    }
    function dimensionRecord(o, layer, owner, world, angle) {
      const dim = o.dimension || {}, type = dim.type || "linear";
      const pts = (o.points || []).map(world);
      if (pts.length < (type === "angular" ? 3 : 2)) return;
      const gLocal = globalThis.WafflePCBDraw?.dimensionGeometry?.(o, {units: project.units || "mm"});
      const drawLocal = globalThis.WafflePCBDraw?.dimensionPoints?.(o, {units: project.units || "mm"}) || [];
      const th = dim.textHeight || 1, lw = o.width > 0 ? o.width : .1, arrow = Math.max(th * .6, .3);
      const kind = type === "angular" ? 2 : type === "radial" ? 3 : 1;
      let dimAngle = 0;
      if (type === "linear") dimAngle = mod((dim.dir === "v" ? 90 : 0) - (angle || 0), 360);
      else if (type === "aligned" || type === "radial") dimAngle = mod(-(Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]) * 180 / Math.PI), 360);
      const localPts = gLocal ? [...gLocal.lines.flat(), ...gLocal.arrows.flat(), ...drawLocal, ...(gLocal.text ? [gLocal.text.at] : [])] : drawLocal;
      const allPts = [...pts, ...localPts.map(world)];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of allPts) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
      const textAt = gLocal?.text ? world(gLocal.text.at) : pts[0];
      const textAng = rot((gLocal?.text?.angle || 0) + (angle || 0));
      const altHeight = type === "angular" ? Math.abs(dim.radius || 0) : type === "aligned" ? (dim.offset || 0) : -(dim.offset || 0);
      const fields = [["RECORD", "Dimension"], ["LAYER", layer], ["DIMENSIONLAYER", layer], ...ownerField(owner),
        ["PRIMITIVELOCK", "TRUE"], ["DIMENSIONLOCKED", TRUE(!!o.locked)], ["OBJECTID", 13], ["DIMENSIONKIND", kind],
        ...XY("LX", "LY", [minX, maxY]), ...XY("HX", "HY", [maxX, minY]),
        ...XY("X1", "Y1", pts[0]), ...XY("X2", "Y2", pts[1]),
        ["HEIGHT", mil(altHeight)], ["LINEWIDTH", mil(lw)],
        ["TEXTHEIGHT", mil(th)], ["TEXTWIDTH", mil(th * .12)], ["TEXTLINEWIDTH", mil(th * .12)],
        ["FONT", "DEFAULT"], ["STYLE", "None"], ["TEXTPOSITION", "Auto"], ["TEXTGAP", mil(th * .25)],
        ["TEXTDIMENSIONUNIT", AR.DIM_UNIT_TO_ALTIUM[dim.units] || "Automatic"],
        ...(dim.precision != null ? [["TEXTPRECISION", Math.max(0, Math.round(dim.precision))]] : []),
        ["ARROWSIZE", mil(arrow)], ["ARROWLINEWIDTH", mil(lw)], ["ARROWLENGTH", mil(arrow)], ["ARROWPOSITION", "Inside"],
        ["EXTENSIONOFFSET", mil(th * .25)], ["EXTENSIONLINEWIDTH", mil(lw)], ["EXTENSIONPICKGAP", mil(th * .25)],
        ["REFERENCES_COUNT", pts.length],
        ...pts.flatMap((p, k) => [
          ["REFERENCE" + k + "PRIM", -1], ["REFERENCE" + k + "OBJECTID", -1], ["REFERENCE" + k + "OBJECTSTRING", "NoObject"],
          ...XY("REFERENCE" + k + "POINTX", "REFERENCE" + k + "POINTY", p), ["REFERENCE" + k + "ANCHOR", -1]
        ]),
        ...XY("TEXT1X", "TEXT1Y", textAt), ["TEXT1ANGLE", textAng], ["TEXT1MIRROR", "FALSE"],
        ["ANGLE", n4(dimAngle)], ["TEXTLOCATIONS_COUNT", 1], ...XY("TEXTLOCATIONSX0", "TEXTLOCATIONSY0", textAt),
        ["WAFFLE.DIMTYPE", type],
        ...(type === "linear" ? [["WAFFLE.DIMDIR", dim.dir === "v" ? "v" : "h"]] : []),
        ...(Number.isFinite(dim.offset) ? [["WAFFLE.DIMOFFSET", mil(dim.offset)]] : []),
        ...(Number.isFinite(dim.radius) ? [["WAFFLE.DIMRADIUS", mil(dim.radius)]] : []),
        ...(dim.reflex ? [["WAFFLE.DIMREFLEX", "TRUE"]] : []),
        ...(dim.export === false ? [["WAFFLE.DIMEXPORT", "FALSE"]] : [])];
      push(fields);
      counts.dimensions = (counts.dimensions || 0) + 1;
    }
    function graphic(o, owner, world = p => p, angle = 0, partLayer = "Top", mirror = false) {
      const keep = !o.planeVoid && (o.keepout === true || /^keep-?out/i.test(o.layer || ""));
      const side = partLayer === "Bottom" ? "Bottom" : "Top";
      const raw = o.layer || (o.style === "package" ? "Mechanical 13" : side === "Bottom" ? "Bottom silk" : "Silk");
      const layer = planes.has(raw) ? planes.get(raw) : keep && o.keepout !== true ? "KEEPOUT" : layerOf(raw);
      if (!layer) { report("Graphics on layers Altium has no equivalent for (" + raw + ") omitted."); return; }
      if (AR.highMechanical(raw)) highLayers.set(layer, (highLayers.get(layer) || new Set()).add(raw));
      const extra = keep ? [["KEEPOUT", "TRUE"], ["KEEPOUTRESTRICTIONS", o.keepoutRestrictions]] : [...pourParent(o), ...maskFields(o)];
      if (keep && o.keepout === true) report("Single-layer keep-outs are written as keep-out primitives on their copper layer (KEEPOUT=TRUE).");
      if (o.dimension) { dimensionRecord(o, layer, owner, world, angle); return; }
      if (o.kind === "text" || o.kind === "label") {
        if (o.kind === "text" && !o.text) return;
        textRecord({...o, ...(() => { const q = world([o.x, o.y]); return {x: q[0], y: q[1]}; })(), angle: (o.angle || 0) + angle}, layer, owner, extra, owner == null ? o : undefined);
        return;
      }
      if (o.kind === "circle") {
        const r = o.r + (o.width > 0 ? o.width / 2 : 0), c = world([o.x, o.y]);
        if (o.fill && r > 0) {
          // A full arc is only a ring: the disc is a region of two half circles, up to the outer edge of its line.
          const half = (start, end) => ({kind: "arc", c, r, start, end, ccw: true});
          regionRecord([], {contour: [half(0, 180), half(180, 360)], cutouts: []}, layer, o.net, owner, "region", extra); return;
        }
        arcRecord({kind:"arc", c, r:o.r, start:0, end:360, ccw:true}, layer, o.width ?? .12, o.net, owner, extra); return;
      }
      const arc = Atr.pathArc(o);
      if (arc && !o.fill) { arcRecord(Atr.transformArc(arc, world, angle, mirror), layer, o.width ?? .1, o.net, owner, extra); return; }
      const pts = (o.points || []).map(world);
      if (pts.length < 2) return;
      if ((o.fill || o.cutout) && pts.length >= 3) {
        for (const edge of AR.edgeStrokes(o, globalThis.WaffleBoardShape)) graphic(edge, owner, world, angle, partLayer, mirror);
        let shape = shapeAPI?.regionOf(o);
        if (!shape && !o.cutout && (o.fillRect || o.width !== 0) && filled(pts, layer, o.net, owner, extra)) return;
        if (shape && owner != null) {
          const move = c => shapeAPI.placeContour(c, world, angle, mirror);
          shape = {contour:move(shape.contour), cutouts:shape.cutouts.map(move)};
        }
        regionRecord(pts, shape, layer, o.net, owner, o.cutout ? "polygon cutout" : "region", extra);
        return;
      }
      const closed = (o.closed || o.fill) && pts.length >= 3 && !sameTick(pts[0], pts.at(-1)) ? [...pts, pts[0]] : pts;
      // A width of zero is the source's own (Altium keeps it); only a missing width takes the default.
      track(closed, o.width >= 0 ? o.width : .1, layer, COPPER.test(raw) ? o.net : "", owner, extra);
    }
    const testpointFields = o => o.fabTestpoint ? [["TESTPOINTTOP", TRUE(o.fabTestpoint !== "Bottom")], ["TESTPOINTBOTTOM", TRUE(o.fabTestpoint !== "Top")]] : [];
    const altiumCopperIndex = key => AR.pcbCopperStackIndex(key, planes);
    let customPadSeq = 0;
    function pad(o, owner, world, angle, partLayer, net, source) {
      const layer = o.drill > 0 ? "MULTILAYER" : copperLayerOf(o.layer || partLayer || "Top");
      if (!layer) { report("Pads on unsupported layer " + (o.layer || partLayer) + " omitted."); return; }
      const at = world([o.x, o.y]), drill = o.drill || 0, rawShape = String(o.shape || "round").toLowerCase();
      const customPoly = rawShape === "custom" && Array.isArray(o.poly) && o.poly.length >= 3 && o.poly.every(q => Number.isFinite(q?.[0]) && Number.isFinite(q?.[1])) ? o.poly : null;
      const shape = customPoly ? "ROUND" : SHAPES[rawShape];
      let w = o.w || 0, h = o.h || 0;
      if (customPoly && !(w > 0 && h > 0)) {
        const b = Atr.bounds(customPoly);
        if (b) { if (!(w > 0)) w = b[2] - b[0]; if (!(h > 0)) h = b[3] - b[1]; }
      }
      if (!(w > 0 && h > 0) && !(o.holeOnly && drill > 0)) { report("Pads without copper size omitted."); return; }
      if (customPoly && drill > 0 && (o.stackMode === "tmb" || o.stackMode === "full") && o.padStack) {
        report("Through-hole custom pad exported with a uniform custom polygon across copper layers; per-layer padStack overrides are not preserved.");
      }
      if (!shape) { report("Custom-shaped pads export as rectangles of their extent; redraw them in Altium."); }
      if (!customPoly && shape === "ROUND" && Math.abs(w - h) > 1e-9 && /ellipse|oval/.test(o.shape || "")) report("Oval pads export as Altium rounded (obround) pads.");
      const stack = [];
      if (!customPoly && o.stackMode === "tmb" && ["Top", "Mid", "Bottom"].every(k => o.padStack?.[k])) {
        stack.push(["PADMODE", "TopMiddleBottom"]);
        for (const [k, prefix] of [["Top", "TOP"], ["Mid", "MID"], ["Bottom", "BOT"]]) {
          const row = o.padStack[k];
          stack.push([prefix + "XSIZE", mil(row.w)], [prefix + "YSIZE", mil(row.h)], [prefix + "SHAPE", SHAPES[row.shape] || shape || "RECTANGLE"]);
        }
      } else if (!customPoly && o.stackMode === "full" && o.padStack && typeof o.padStack === "object") {
        stack.push(["PADMODE", "FullStack"]);
        for (const [k, row] of Object.entries(o.padStack)) {
          const idx = altiumCopperIndex(k);
          if (idx < 0 || !row || !(row.w >= 0 && row.h >= 0)) continue;
          stack.push(["XSTACK" + idx, mil(row.w)], ["YSTACK" + idx, mil(row.h)], ["SHAPESTACK" + idx, SHAPES[row.shape] || shape || "RECTANGLE"]);
        }
        const topRow = o.padStack.Top, botRow = o.padStack.Bottom;
        const midRow = Object.entries(o.padStack).find(([k]) => altiumCopperIndex(k) > 0 && altiumCopperIndex(k) < 31)?.[1] || topRow;
        if (topRow) stack.push(["TOPXSIZE", mil(topRow.w)], ["TOPYSIZE", mil(topRow.h)], ["TOPSHAPE", SHAPES[topRow.shape] || shape || "RECTANGLE"]);
        if (midRow) stack.push(["MIDXSIZE", mil(midRow.w)], ["MIDYSIZE", mil(midRow.h)], ["MIDSHAPE", SHAPES[midRow.shape] || shape || "RECTANGLE"]);
        if (botRow) stack.push(["BOTXSIZE", mil(botRow.w)], ["BOTYSIZE", mil(botRow.h)], ["BOTSHAPE", SHAPES[botRow.shape] || shape || "RECTANGLE"]);
      }
      // Where a component pad's land is off its hole, in the pad's own turned axes: mid layers 1 to 30 alike in a tmb stack.
      if (!customPoly && owner != null) for (const [k, row] of Object.entries(o.padStack || {})) {
        if (!Number.isFinite(row?.x) || !Number.isFinite(row.y)) continue;
        const [dx, dy] = Atr.rotate([row.x - o.x, row.y - o.y], -(o.angle || 0)), first = k === "Mid" ? 1 : altiumCopperIndex(k);
        if (first >= 0 && Math.hypot(dx, dy) > 1e-6) for (let n = first; n <= (k === "Mid" ? 30 : first); n++)
          stack.push(["PADXOFFSET" + n, mil(dx)], ["PADYOFFSET" + n, mil(-dy)]);
      }
      // One corner stands for the whole pad (CRPERCENTAGE). Altium keeps the corner of a layer that has another in fields of its own.
      const corner = shape === "ROUNDEDRECTANGLE" && o.roundrectRadiusRatio != null ? +AR.cornerPercent(o, o).toFixed(6) : null;
      const corners = !stack.length || customPoly ? [] : Object.entries(o.padStack || {}).filter(([, row]) => AR.isRoundRectShape(row?.shape)).map(([k, row]) => [k, +AR.cornerPercent(o, row).toFixed(6)]);
      if (corners.some(([, pct]) => pct !== corner)) for (const [k, pct] of corners) {
        const first = k === "Mid" ? 1 : altiumCopperIndex(k);
        if (first >= 0) for (let n = first; n <= (k === "Mid" ? 30 : first); n++) stack.push([(n === 0 ? "TOPLAYER" : n === 31 ? "BOTTOMLAYER" : "MIDLAYER" + n) + "CRPCT", pct]);
      }
      const customTag = customPoly ? "cp" + (++customPadSeq) : null;
      const anchorSize = customPoly ? AR.inscribedPadSize(customPoly, w, h, drill) : null;
      const padW = o.holeOnly ? 0 : (customPoly ? anchorSize : w);
      const padH = o.holeOnly ? 0 : (customPoly ? anchorSize : h);
      push([["RECORD", "Pad"], ...ownerField(owner), ...netField(net), ["NAME", text(o.number ?? "")], ["LAYER", layer], ...XY("X", "Y", at),
        ["XSIZE", mil(padW)], ["YSIZE", mil(padH)], ...stack, ...maskFields(o),
        ["SHAPE", shape || "RECTANGLE"], ...(corner != null ? [["CRPERCENTAGE", corner]] : []),
        ["HOLESIZE", mil(drill)], ...(o.slotLength > drill ? [["HOLETYPE", 2], ["HOLEWIDTH", mil(o.slotLength)], ["HOLEROTATION", observer?.precision?.angle(source, "slotAngle") ?? rot(o.slotAngle || 0)]] : []),
        ["ROTATION", observer?.precision?.angle(source) ?? rot((o.angle || 0) + angle)], ["PLATED", TRUE(o.plated !== false)], ...testpointFields(o), ["DAISYCHAIN", "Load"],
        ...(customTag ? [["WAFFLE.CUSTOMPAD", customTag], ["WAFFLE.CUSTOMPADW", mil(w)], ["WAFFLE.CUSTOMPADH", mil(h)]] : [])]);
      counts.pads++;
      if (customPoly) {
        const padFrame = {x: o.x, y: o.y, angle: o.angle || 0};
        const worldPts = customPoly.map(q => world(Atr.world(q, padFrame)));
        const signalLayers = chain.filter(k => !planes.has(k)).map(copperLayerOf).filter(Boolean);
        const layers = drill > 0 ? (signalLayers.length ? signalLayers : ["TOP", "BOTTOM"]) : [layer];
        for (const targetLayer of layers) {
          regionRecord(worldPts, null, targetLayer, net, owner, "region", [["WAFFLE.CUSTOMPAD", customTag], ...AR.expansionFields(o)]);
        }
      }
    }
    function maskFields(o) {
      const fields=[];
      for(const [side,key] of [["top","TENTINGTOP"],["bottom","TENTINGBOTTOM"]]){
        if(typeof o.tent?.[side]==="boolean")fields.push([key,TRUE(o.tent[side])]);
      }
      fields.push(...AR.expansionFields(o));
      return fields;
    }
    function via(o, p, net, owner = null) {
      if (!(o.diameter > 0 && o.drill > 0)) { report("Vias without a valid diameter and drill omitted."); return; }
      const from = o.fromLayer ? copperLayerOf(o.fromLayer) : "TOP", to = o.toLayer ? copperLayerOf(o.toLayer) : "BOTTOM";
      const extra = [];
      if (o.shape && o.shape !== "round" && SHAPES[o.shape]) extra.push(["SHAPE", SHAPES[o.shape]]);
      if (o.stackMode === "tmb" && o.padStack) {
        extra.push(["DIAMETERSTACKMODE", 1]);
        for (const [k, prefix] of [["Top", "TOP"], ["Mid", "MID"], ["Bottom", "BOT"]]) {
          const row = o.padStack[k];
          if (row && Number.isFinite(row.diameter)) extra.push([prefix + "DIA", mil(row.diameter)]);
          if (row?.shape && row.shape !== "round" && SHAPES[row.shape]) extra.push([prefix + "SHAPE", SHAPES[row.shape]]);
        }
      } else if (o.stackMode === "full" && o.padStack) {
        extra.push(["DIAMETERSTACKMODE", 2]);
        for (const [k, row] of Object.entries(o.padStack)) {
          const idx = altiumCopperIndex(k);
          if (idx < 0 || !row || !Number.isFinite(row.diameter)) continue;
          extra.push(["DIAMETERSTACK" + idx, mil(row.diameter)]);
          if (row.shape && row.shape !== "round" && SHAPES[row.shape]) extra.push(["SHAPESTACK" + idx, SHAPES[row.shape]]);
        }
        if (Number.isFinite(o.padStack.Top?.diameter)) extra.push(["TOPDIA", mil(o.padStack.Top.diameter)]);
        if (Number.isFinite(o.padStack.Bottom?.diameter)) extra.push(["BOTDIA", mil(o.padStack.Bottom.diameter)]);
      }
      if (o.ipc4761 && o.ipc4761 !== "none") {
        extra.push(["IPC4761", o.ipc4761]);
        if (o.ipcSides) extra.push(["IPCSIDES", o.ipcSides]);
      }
      if (o.viaInPad) extra.push(["VIAINPAD", "TRUE"]);
      if (o.microvia) extra.push(["MICROVIA", "TRUE"]);
      const bds = A().backdrillsOf(o);
      if (bds.length === 1) {
        const b = bds[0], bdTo = copperLayerOf(b.toLayer) || layerOf(b.toLayer);
        if (bdTo) {
          extra.push(["BACKDRILL", "TRUE"], ["BACKDRILLFROM", b.side === "bottom" ? "Bottom" : "Top"], ["BACKDRILLTOLAYER", bdTo]);
          if (Number.isFinite(b.diameter) && b.diameter > 0) extra.push(["BACKDRILLDIAMETER", mil(b.diameter)]);
          if (Number.isFinite(b.stubMax) && b.stubMax >= 0) extra.push(["BACKDRILLSTUBMAX", mil(b.stubMax)]);
        }
      } else if (bds.length === 2) {
        extra.push(["BACKDRILL", "TRUE"], ["BACKDRILLFROM", "Both"]);
        for (const b of bds) {
          const tag = b.side === "bottom" ? "BOTTOM" : "TOP";
          const bdTo = copperLayerOf(b.toLayer) || layerOf(b.toLayer);
          if (bdTo) {
            extra.push(["BACKDRILL" + tag + "TOLAYER", bdTo]);
            if (Number.isFinite(b.diameter) && b.diameter > 0) extra.push(["BACKDRILL" + tag + "DIAMETER", mil(b.diameter)]);
            if (Number.isFinite(b.stubMax) && b.stubMax >= 0) extra.push(["BACKDRILL" + tag + "STUBMAX", mil(b.stubMax)]);
          }
        }
      }
      push([["RECORD", "Via"], ["LAYER", "MULTILAYER"], ...ownerField(owner), ...netField(net), ...XY("X", "Y", p), ["DIAMETER", mil(o.diameter)],
        ["HOLESIZE", mil(o.drill)], ["STARTLAYER", from || "TOP"], ["ENDLAYER", to || "BOTTOM"], ...extra, ...maskFields(o), ...testpointFields(o)]);
      counts.vias++;
    }
    const catalogues = new Map();
    let stepBodies = 0, missingBodyFiles = 0;
    function componentBody(authored, owner, i, source = doc) {
      const b = Atr.pcbMirror.bodyOn(i, authored);
      if (!catalogues.has(source)) catalogues.set(source, new Map((source.bodyModels || []).map(a => [a.id, a])));
      const asset = b._modelAsset || catalogues.get(source).get(b.modelId);
      // world() reflects a mirrored part's local X (pcb-appearance.js); its arcs turn to 180 - angle with it.
      const world = q => i ? Atr.world(q, i) : q, mirror = i?.mirror === true;
      const turn = v => (mirror ? 180 - v : v) - (i?.angle || 0);
      const outer = b.contour?.length ? b.contour.map(g => g.kind === "line" ? {kind: "line", a: world(g.a)} :
        {...g, c: world(g.c), start: turn(g.start), end: turn(g.end), ccw: mirror ? !g.ccw : g.ccw}) :
        (b.rings?.[0] || []).map(q => ({kind: "line", a: world(q)}));
      const holes = (b.rings || []).slice(1);
      const isNativeBodyRec = s => typeof s === "string" && /^(?:(?:shapebased)?componentbodies6|footprint)\/data#\d{1,6}$/.test(s);
      const srcRec = isNativeBodyRec(b.sourceRecord) ? b.sourceRecord : undefined;
      const shapeRec = typeof b.shapeRecord === "string" && /^shapebasedcomponentbodies6\/data#\d{1,6}$/.test(b.shapeRecord) ? b.shapeRecord : undefined;
      const rawModelId = b.modelId;
      const ephemeralModelId = b.type !== "step" && typeof rawModelId === "string" && !isNativeBodyRec(rawModelId) && /^(?:body|waffle\/body)\//.test(rawModelId);
      const modelIdOut = ephemeralModelId ? AR.guid(docKey + "/body/" + (i?.ref || "board") + "/" + (counts.bodies3d || 0)) : rawModelId;
      const fields = [["RECORD", "ComponentBody"], ["COMPONENT", owner], ["LAYER", layerOf(b.layer) || b.layer],
        ["INDEXFORSAVE", counts.bodies3d || 0], ["KIND", 0], ["SUBPOLYINDEX", -1], ["ARCRESOLUTION", "0.5mil"],
        ["ISSHAPEBASED", "TRUE"], ["MAINCONTOURVERTEXCOUNT", outer.length], ...contourFields(outer), ["HOLECOUNT", holes.length],
        ["MODEL.MODELTYPE", b.type === "step" ? 1 : b.type === "extruded" ? 0 : b.modelType], ["MODELID", modelIdOut],
        ["WAFFLE.SOURCERECORD", srcRec], ["WAFFLE.SHAPERECORD", shapeRec],
        ["BODYPROJECTION", b.side === "Bottom" ? 1 : 0], ["IDENTIFIER", (b.identifier || "").split("").map(c => c.charCodeAt(0)).join(",")],
        ["STANDOFFHEIGHT", mil(b.minZ)], ["OVERALLHEIGHT", mil(b.maxZ)],
        ["BODYCOLOR3D", b.color], ["BODYOPACITY3D", b.opacity], ...XY("MODEL.2D.X", "MODEL.2D.Y", world(b.at)),
        ["MODEL.2D.ROTATION", 0], ["MODEL.3D.DZ", mil(b.dz)], ["MODEL.3D.ROTX", b.rotation[0]], ["MODEL.3D.ROTY", b.rotation[1]],
        ["MODEL.3D.ROTZ", AR.bodyRotZ(b.type === "extruded", b.side, (mirror && b.type !== "step" ? -1 : 1) * b.angle - (i?.angle || 0), b.rotation[2])]];
      if (b.type === "extruded") fields.push(["MODEL.EXTRUDED.MINZ", mil(b.minZ)], ["MODEL.EXTRUDED.MAXZ", mil(b.maxZ)]);
      if (b.type === "step") {
        const member = modelFiles.get(asset), path = asset?.file || "";
        const name = member || path.split(/[\\/]/).pop() || "";
        fields.push(["MODEL.EMBED", "FALSE"], ["MODEL.CHECKSUM", asset?.checksum], ["MODEL.NAME", name], ["MODEL.MODELSOURCE", "Undefined"]);
        // Keep the original locator so the Waffle resolver can distinguish a safe
        // project-relative path from an unresolved absolute or parent path.
        if (!member && path !== name) fields.push(["WAFFLE.MODELPATH", path]);
        stepBodies++;
        if (!member) missingBodyFiles++;
        const bodyRef = (i?.id || doc.id) + "/" + (b.sourceRecord || b.id || b.modelId);
        observer?.observed(doc,bodyRef,"STEP body","approximated",member ? "The native record and accompanying STEP file are recoverable; check model appearance in Altium Designer." : "The body retains a reference but no STEP companion was available.");
      }
      for (const [h, ring] of holes.entries()) {
        fields.push(["HOLE" + h + "VERTEXCOUNT", ring.length]);
        for (const [n, q] of ring.entries()) {
          const [x,y] = world(q);
          fields.push(["H" + h + "VX" + n, n4((x + sx)/FRAC)], ["H" + h + "VY" + n, n4((sy - y)/FRAC)]);
        }
      }
      push(fields);
      counts.bodies3d = (counts.bodies3d || 0) + 1;
    }
    const nativeAssets = new WeakMap();
    function nativeModelBody(m3, pose, fp, def, i, box) {
      const resolved = AR.resolveStepModel(m3, project);
      if (!resolved || resolved.corrupt) { report(WafflePartBody.omitted(m3, "A component's", resolved?.corrupt)); return null; }
      if (!resolved.key && WafflePartBody.linkOf(m3)) report(WafflePartBody.omitted(m3));
      const side = i.layer === "Bottom" ? "Bottom" : "Top";
      const off = Array.isArray(pose.offset) ? pose.offset : [0, 0, 0];
      const rot3 = Array.isArray(pose.rotation) ? pose.rotation : [0, 0, 0];
      const ox = Number(off[0]) || 0, oy = Number(off[1]) || 0, oz = Number(off[2]) || 0;
      let bx = ox, by = side === "Bottom" ? oy : -oy, bodyAngle = 0;
      if (side === "Bottom" && pose.flip === "y") { bx = -ox; by = -oy; bodyAngle = 180; }
      if (i.mirror === true) bx = -bx;
      const x0 = box[0], y0 = box[1], x1 = box[2] > box[0] ? box[2] : box[0] + 1, y1 = box[3] > box[1] ? box[3] : box[1] + 1;
      const height = Number(i.height) || Number(m3.height) || Number(fp?.height) || Number(def?.height) || 1;
      const checksum = resolved.rawBytes && globalThis.WaffleZip?.crc32 ? globalThis.WaffleZip.crc32(resolved.rawBytes) : undefined;
      const file = m3.file || (fp?.name || def?.name || "model") + ".step";
      const payloadKey = m3.sha256 || (resolved.key ? AR.uniqueId(resolved.key) + ":" + resolved.key.length : (m3 === i.model3d ? (i.ref || "") : ""));
      const modelId = AR.guid((fp?.name || def?.name || i.ref || "model") + "/model3d/" + payloadKey + "/" + file);
      let asset = nativeAssets.get(m3);
      if (!asset) { asset = {id: modelId, file, ...(checksum != null ? {checksum} : {})}; nativeAssets.set(m3, asset); }
      if (modelFiles.has(m3) && !modelFiles.has(asset)) modelFiles.set(asset, modelFiles.get(m3));
      return {
        type: "step", layer: "Mechanical 13", side, ownerSide: side,
        rings: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]],
        identifier: fp?.name || def?.name || "", modelId,
        at: [bx, by], angle: bodyAngle,
        rotation: [Number(rot3[0]) || 0, Number(rot3[1]) || 0, Number(rot3[2]) || 0],
        dz: oz, minZ: 0, maxZ: height, _modelAsset: asset
      };
    }
    const hasSchOrVariant = project.documents.some(d => d.kind === "schematic") || !!(project.variants?.length);
    for (const b of doc.bodies3d || []) componentBody(b, null, null);
    let componentId = 0;
    for (const i of observer ? observer.items(doc,doc.items,() => lines.length) : doc.items) {
      if (i.sourcePour != null && replaced.has(i.sourcePour)) continue;
      if (i.kind === "part") {
        const def = defs.get(i.def);
        const resolvedFp = Atr.placedFootprint(defs, i, doc);
        const fp = (!i.footprintName || Atr.resolveFootprint(def, i) === def?.footprint) && observer?.precision?.footprint(doc, def) || resolvedFp;
        if (!fp) { report("Components without a footprint omitted."); continue; }
        const id = componentId++, side = i.layer === "Bottom" ? "Bottom" : "Top", world = p => Atr.world(p, i);
        const pattern = names(def, fp) || {name: "Footprint", fullName: "Footprint"};
        const linked=Array.isArray(i.boardLabels)?i.boardLabels:doc.pcbDrawing?.annotations && /^components(?:6)?\/data#\d+$/.test(i.sourceRecord||"") ?
          (doc.pcbDrawing.annotations[i.sourceRecord]||[]) : null;
        const hidden=i.hiddenBoardLabels||[];
        const nameOn=i.showRef ?? (!!i.designator || (linked?linked.some(a=>a.field==="ref"):true));
        const commentOn=i.showValue ?? (linked?linked.some(a=>a.field==="value"):false);
        const srcUid = sourcePaths?.get(i.link) || heldPath(i) || (hasSchOrVariant ? "\\" + linkId(baseLink(i.link) || i.id) : undefined);
        push([["RECORD", "Component"], ["ID", id], ["LAYER", layerOf(i.layer) || "TOP"], ...XY("X", "Y", [i.x, i.y]), ["ROTATION", Atr.pcbMirror.turned(def, defs, i) ? rot((i.angle || 0) + 180) : observer?.precision?.angle(i) ?? rot(i.angle)], ["PATTERN", pattern.name], ["HEIGHT", Number.isFinite(i.height) ? mil(i.height) : undefined], ...AR.componentKindFields(Waffle.componentKind(i, def)),
          ["SOURCEDESIGNATOR", text(i.ref || "")], ["SOURCECOMMENT", text(i.value || "")], ...(srcUid ? [["SOURCEUNIQUEID", srcUid]] : []), ["SOURCEFOOTPRINTLIBRARY", "Atrium.PcbLib"], ["FOOTPRINTDESCRIPTION", pattern.fullName === pattern.name ? undefined : AR.nameFirst(pattern.fullName, text(fp.description || ""))],
          ["NAMEON", TRUE(nameOn)], ["COMMENTON", TRUE(commentOn)], ["LOCKED", TRUE(!!i.locked)], ["UNIONINDEX", unionIndex.get(i.unionId)]]);
        counts.components++;
        for (const [name, value] of Object.entries({...def?.parameters, ...i.parameters}))
          if (name && value != null && typeof value !== "object") push([["RECORD", "ParamItem"], ["PRIMITIVEINDEX", "Component#" + id], ["NAME", text(name)], ["VALUE", text(value)], ["ISIMPORTED", "TRUE"]]);
        const box = Atr.bounds(Atr.symbolPoints(fp)) || [0,0,0,0];
        const partBodies = i.bodies3d?.length ? i.bodies3d : fp.bodies3d;
        if (partBodies?.length) {
          for (const b of WafflePartBody.altiumModels(partBodies, report)) componentBody(b, id, i, i.bodies3d?.length && !b.footprintModel ? doc : fp);
        } else {
          const base = ((!def?.footprint || fp === def?.footprint) ? def?.model3d : null) || fp.model3d, models = WafflePartBody.modelsOf(i, Atr.pcbMirror.modelOn(i, def, base, defs), base, fp);
          for (const m of WafflePartBody.altiumModels(models, report)) {
            const synthetic = nativeModelBody(m.holder || Atr.pcbMirror.modelHolder(i, base), m, fp, def, i, box);
            if (synthetic) componentBody(synthetic, id, i, doc);
          }
        }
        // Keep the component's text objects even when their visibility is off.
        for(const field of ["ref","value"]){
          const isRef=field==="ref", role=[[isRef?"DESIGNATOR":"COMMENT","TRUE"]];
          const placed=isRef && i.designator && globalThis.WaffleDesignators?.label(i,def);
          if(placed){
            textRecord({x:placed.anchor[0],y:placed.anchor[1],angle:placed.angle,size:placed.height,width:placed.stroke,
              mirrored:placed.mirror,justify:"bottom-center",text:placed.text},layerOf(placed.layer),id,role);
            continue;
          }
          const rows=[...(linked||[]),...hidden].filter(a=>a.field===field);
          if(rows.length){
            for(const a of rows){
              const q=world(a.at), textLayer=layerOf(a.layer);
              if(textLayer)textRecord({...a,x:q[0],y:q[1],angle:(i.angle||0)+(a.angle||0),text:i[field]||""},textLayer,id,role);
            }
          }else if(isRef ? (nameOn || (!linked && i.showRef !== false)) : (commentOn || (!linked && i.showValue !== false))){
            const local=isRef?(i.refAt||[(box[0]+box[2])/2,box[1]-.7]):(i.valueAt||[(box[0]+box[2])/2,box[3]+1]);
            const q=world(local), layer=isRef?(side==="Bottom"?"BOTTOMOVERLAY":"TOPOVERLAY"):"MECHANICAL13";
            textRecord({x:q[0],y:q[1],text:i[field]||"",size:1,angle:i.angle||0},layer,id,role);
          }
        }
        // PcbDoc primitives have no mirror flag: a mirrored part writes its reflected footprint.
        const {item: frame, footprint: local} = Atr.pcbMirror.placed(i, fp), place = p => Atr.world(p, frame);
        // Footprint text such as an assembly-layer .Designator is a free text of the component, apart from its
        // designator and comment records above; Altium resolves the special string where it draws it.
        const shapes = local.shapes || [];
        for (const s of observer ? observer.items(doc,shapes,() => lines.length,"Footprint graphic",i.id) : shapes) {
          graphic(s.kind === "text" ? {...s, shown: Atr.partText(s.text, i, def)} : s, id, place, i.angle || 0, side, false);
        }
        for (const p of observer ? observer.items(doc,local.pads || [],() => counts.pads + counts.vias,"Footprint pad",i.id) : local.pads || []) {
          const net = i.pinNets?.[p.number] ?? p.net ?? "";
          if (p.kind === "via") { via(p, place([p.x, p.y]), net, id); continue; }
          pad(p, id, place, i.angle || 0, side, net, !i.angle && !i.mirror ? p : undefined);
        }
      } else writeLocked(i, () => {
        if (i.kind === "pad") pad({...i, x: 0, y: 0}, null, p => [p[0] + i.x, p[1] + i.y], 0, i.layer, i.net || "", i);
        else if (i.kind === "via") via(i, [i.x, i.y], i.net || "");
        else if (i.kind === "track") {
          const layer = copperLayerOf(i.layer);
          if (!layer || !COPPER.test(i.layer || "")) { report("Tracks on unsupported layers omitted."); return; }
          const extra = [...pourParent(i), ...maskFields(i)];
          const arc = Atr.pathArc(i);
          if (arc) arcRecord(arc, layer, i.width ?? .25, i.net, null, extra);
          else track(i.points || [], i.width ?? .25, layer, i.net, null, extra);
        } else if (i.kind === "graphic" || i.kind === "label") {
          if (i.kind === "label" && !i.layer) { textRecord(i, "TOPOVERLAY", null, [], i); return; }
          graphic(i, null);
        } else if (i.kind === "polygon") {
          if (i.cutout) graphic(i, null);
          else if (!zoneRecords.has(i.id)) report("Polygon pours on unsupported layers or without a closed outline omitted.");
        } else report("Unsupported board item " + i.kind + " omitted.");
      });
    }
    // Altium's own keys for substacks and board regions are not documented, and a file it refuses is worse than a
    // stated loss. The regions and bend lines are drawn on a mechanical layer nothing else is on; courtyards are on 15 and 16.
    const flexLoss = WaffleFlexTransfer.loss(doc, "Altium"), drawnOn = new Set();
    if (flexLoss) for (const l of lines) drawnOn.add(Number((/\|LAYER_V7=MECHANICAL(\d+)/.exec(l) || /\|LAYER=MECHANICAL(\d+)/.exec(l))?.[1]));
    const free = flexLoss ? WaffleRigidFlex.drawingNumber(n => drawnOn.has(n) || !!doc.layerNames?.["Mechanical " + n], 16) : 0, flexLayer = "Mechanical " + (free > 32 ? 15 : free);
    const flexDrawing = flexLoss ? WaffleFlexTransfer.drawing(WaffleRigidFlex.regionsResolved(doc, defs), flexLayer) : [];
    for (const o of flexDrawing) graphic(o, null);
    if (flexLoss) {
      report(flexLoss + (flexDrawing.length ? " Their outlines and bend lines are drawn on " + flexLayer + " for reference." : ""));
      observer?.observed(doc, {id: "rigid-flex"}, "Rigid-flex data", "dropped", flexLoss);
    }
    if (stack?.impedanceProfiles?.length) {
      const n = stack.impedanceProfiles.length, msg = n + (n === 1 ? " stackup impedance profile was" : " stackup impedance profiles were") + " not written (ASCII PcbDoc uses V7 stackup fields only).";
      report(msg);
      observer?.observed(doc, {id: "impedance-profiles"}, "Impedance profile", "dropped", msg);
    }
    const unwritten = WaffleStackupMaterials.unwritten(doc.stackup, ["dk", "material", ...(colors && !colors.rest ? ["color"] : [])]);
    if (unwritten) { report(unwritten); observer?.observed(doc, {id: "stack-fields"}, "Layer stack", "approximated", unwritten); }
    if (doc.lengthTuning?.meanders?.length) {
      const n = doc.lengthTuning.meanders.length, msg = n + (n === 1 ? " parametric length-tuning meander was" : " parametric length-tuning meanders were") + " written as static copper tracks without SmartUnion accordion metadata.";
      report(msg);
      observer?.observed(doc, {id: "length-tuning-meanders"}, "Length-tuning meander", "dropped", msg);
    }
    const nextIsland = new Map();
    // A board saved by a previous Waffle version may mix numbered source
    // islands with unnumbered derived copper. Reserve every existing index.
    for (const r of saved) if (r.polygon != null && Number.isSafeInteger(r.subPolygonIndex) && r.subPolygonIndex >= 0)
      nextIsland.set(r.polygon, Math.max(nextIsland.get(r.polygon) || 0, r.subPolygonIndex+1));
    const exportableSaved = saved.filter(r => {
      const parent = zoneRecords.get(r.polygon), zone = parent == null ? null : zones[parent];
      return !(r.polygon != null && (!zone || zone.shelved || zone.powerPlane || planes.has(zone.layer)));
    });
    for (const r of observer ? observer.items(doc,exportableSaved,() => counts.regions,"Filled copper region",doc.id + "/pours") : exportableSaved) {
      const parent = zoneRecords.get(r.polygon), zone = parent == null ? null : zones[parent];
      if (zone?.fillMode === "hatched" || zone?.fillMode === "outline") {
        report("Repour edited hatch and outline polygons in Altium to regenerate their native track primitives.");
        continue;
      }
      const layer = copperLayerOf(r.layer);
      if (!layer || !archive) throw Error("A stored copper region could not be written.");
      let sub = -1;
      if (zone) {
        sub = r.subPolygonIndex;
        if (!Number.isSafeInteger(sub) || sub < 0) {
          sub = nextIsland.get(zone.id) || 0;
          nextIsland.set(zone.id, sub+1);
        }
      }
      regionRecord([], null, layer, zone ? "" : r.net, null, "region", zone ? [["POLYGON",parent]] : [], archive.nativeContours(r), sub);
    }
    // Design rules: Waffle's rules as Altium rule records, scoped with Altium query expressions.
    const R = globalThis.WaffleRules;
    const writeRule = (fields, legacy) => push([["RECORD", legacy ? "Rule" : "DXPRule"], ["INDEXFORSAVE", counts.rules++], ...fields]);
    // A retained rule record's per-layer fields (MIDLAYER2_MINWIDTH, MID LAYER 2_V5) count mid layers as its source
    // board did, and this board is written in stack order (idOf): each field moves to the number its layer is written
    // as. A field for a layer the board does not have keeps its number while no written layer takes that number.
    const sourceLayer = globalThis.WaffleAltiumRuleConversion?.sourceLayerOf(doc), writtenMids = new Set(chain.map(copperLayerOf).filter(l => /^MID\d+$/.test(l || "")).map(l => +l.slice(3)));
    const ruleLayerField = key => {
      const m = /^(MIDLAYER|MID LAYER )(\d+)(_.+)$/.exec(key);
      if (!m || !sourceLayer) return key;
      const layer = sourceLayer(m[1] + m[2]), out = layer && !planes.has(layer) ? copperLayerOf(layer) : null;
      if (/^MID\d+$/.test(out || "")) return m[1] + out.slice(3) + m[3];
      return layer || writtenMids.has(+m[2]) ? null : key;
    };
    if (R?.effective) {
      let set = null; try { set = R.effective(doc, project); } catch (e) { report("Design rules could not be read: " + e.message); }
      const FIELDS = {componentClearance:{GAP:"gap", VERTICALGAP:"vertical"}, supplyNets: {}, modifiedPolygon: {}, layerPairs: {}, componentHeight: {MINHEIGHT:"min", PREFHEIGHT:"preferred", MAXHEIGHT:"max"},
        fabricationTestpoint:{MINSIZE:"minSize", PREFEREDSIZE:"preferredSize", MAXSIZE:"maxSize", MINHOLESIZE:"minHole", PREFEREDHOLESIZE:"preferredHole", MAXHOLESIZE:"maxHole"},
        clearance: {GAP: "gap", GENERICCLEARANCE: "gap"}, width: {MINLIMIT: "min", PREFEREDWIDTH: "preferred", MAXLIMIT: "max"},
        viaStyle: {MINWIDTH: "diameterMin", WIDTH: "diameterPreferred", MAXWIDTH: "diameterMax", MINHOLEWIDTH: "holeMin", HOLEWIDTH: "holePreferred", MAXHOLEWIDTH: "holeMax"},
        diffPairsRouting: {MINLIMIT: "gapMin", MOSTFREQGAP: "gapPreferred", MAXLIMIT: "gapMax", MAXUNCOUPLEDLENGTH: "maxUncoupled"},
        routingCorners: {MINSETBACK: "setbackMin", MAXSETBACK: "setbackMax"}, solderMask: {EXPANSION: "expansion"}, pasteMask: {EXPANSION: "expansion"}, annularRing: {MINIMUMRING: "min"},
        holeSize: {MINLIMIT: "min", MAXLIMIT: "max"}, polygonConnect: {RELIEFCONDUCTORWIDTH: "conductorWidth", AIRGAPWIDTH: "airGap"}, holeToHole: {GAP: "gap"}, silkToMask: {MINSILKSCREENTOMASKGAP: "gap"},
        silkToSilk: {SILKTOSILKCLEARANCE: "gap"}, length: {MINLIMIT: "min", MAXLIMIT: "max"}, matchedLengths: {TOLERANCE: "tolerance"}, boardOutlineClearance: {GAP: "gap", GENERICCLEARANCE: "gap"}};
      const skipped = new Map(),scopeProblems=new Map();
      function ruleFields(r, headerOnly=false) {
        const t = R.types[r.type];
        if (!t?.altium || !headerOnly && ((r.type === "componentClearance" && r.mode !== "authored") ||
            !(FIELDS[r.type] || ["short", "unrouted", "routingTopology", "routingPriority", "routingLayers", "fanoutControl", "acuteAngle", "viasUnderSmd"].includes(r.type)))) return null;
        const native=scope=>altiumScope(scope,project,doc,scopeLayerName,netQuery),first=native(r.scope),second=r.scope2 ? native(r.scope2) : {ok:true,source:"All"};
        if(!first.ok || !second.ok){
          const error=!first.ok ? first : second, side=!first.ok ? 1 : 2;
          const d=error.diagnostics[0],reason="Scope "+side+(d?.span ? " ["+d.span.join(",")+"]" : "")+". "+(d?.message || "No Altium expression.");
          scopeProblems.set(r.id,reason);report("“"+r.name+"”. "+reason);
          return null;
        }
        /** @type {Array<[string, string | number]>} */
        const fields = [["RULEKIND", t.altium], ["NAME", text(r.name || t.altium)], ["ENABLED", TRUE(r.enabled !== false)], ["PRIORITY", r.priority], ["COMMENT", text(r.comment || "")],
          ["UNIQUEID", uniqueId(docKey + "/rule/" + t.altium + "/" + (r.name || "") + "/" + r.priority + "/" + first.source + "/" + second.source)], ["SCOPE1EXPRESSION", text(first.source)], ["SCOPE2EXPRESSION", text(second.source)],
          ["LAYERKIND", "SameLayer"], ["NETSCOPE", r.type === "clearance" || r.type === "short" ? "DifferentNets" : "AnyNet"], ["DEFINEDBYLOGICALDOCUMENT", "FALSE"]];
        if (headerOnly) return new Map(fields);
        for (const [key, field] of Object.entries(FIELDS[r.type] || {})) if (Number.isFinite(r[field])) fields.push([key, mil(r[field])]);
        if (r.type === "componentClearance") fields.push(["COLLISIONCHECKMODE", "3"], ["DONOTCHECKWITHOUT3DBODY", TRUE(!!r.skipMissingBody)]);
        if (r.type === "silkToMask") fields.push(["CLEARANCETOEXPOSEDCOPPER", TRUE(!!r.exposedCopper)]);
        if (r.type === "supplyNets") fields.push(["VOLTAGE", r.voltage]);
        if (r.type === "modifiedPolygon") fields.push(["ALLOWMODIFIED", TRUE(r.allowModified)], ["ALLOWSHELVED", TRUE(r.allowShelved)]);
        if (r.type === "fabricationTestpoint") fields.push(["ALLOWSIDETOP", TRUE(r.allowTop)], ["ALLOWSIDEBOTTOM", TRUE(r.allowBottom)]);
        if (r.type === "layerPairs") fields.push(["ENFORCE", TRUE(r.enforce)]);
        if (r.type === "solderMask") for (const [key, source] of [["tentTop","ISTENTINGTOP"], ["tentBottom","ISTENTINGBOTTOM"]]) if (r[key] != null) fields.push([source, TRUE(r[key])]);
        if (r.type === "clearance" && r.ignoreFootprintPadPairs) fields.push(["IGNOREPADTOPADCLEARANCEINFOOTPRINT", "TRUE"]);
        if (r.type === "clearance" && r.objects) {
          const map = {track: "Track", arc: "Arc", smd: "SMDPad", th: "THPad", via: "Via", fill: "Fill", poly: "Poly", region: "Region", text: "Text", hole: "Hole"};
          fields.push(["OBJECTCLEARANCES", Object.entries(r.objects).map(([k, v]) => { const [a, b] = k.split("-"); return "ClearanceObj_" + map[a] + "-ClearanceObj_" + map[b] + ":" + Math.round(v / MIL * 10000); }).join(";")]);
        }
        if (r.type === "polygonConnect") fields.push(["CONNECTSTYLE", r.style === "direct" ? "Direct" : r.style === "none" ? "NoConnect" : "Relief"], ["RELIEFENTRIES", r.entries || 4], ["POLYGONRELIEFANGLE", (r.angle || 90) + " Angle"]);
        if (r.type === "polygonConnect" && Object.keys(r.kinds || {}).length) {
          for (const [kind,prefix] of [["th","THPAD."],["smd","SMDPAD."],["via","VIA."]]) {
            const row = {...r,...r.kinds[kind]};
            fields.push([prefix+"CONNECTSTYLE", row.style === "none" ? "NoConnect" : row.style === "direct" ? "Direct" : "Relief"],
              [prefix+"AIRGAPWIDTH",mil(row.airGap)], [prefix+"RELIEFCONDUCTORWIDTH",mil(row.conductorWidth)],
              [prefix+"RELIEFENTRIES",row.entries], [prefix+"POLYGONRELIEFANGLE",row.angle+" Angle"]);
          }
        }
        if (r.type === "width" || r.type === "diffPairsRouting") {
          const names={widthMin:"MINWIDTH",widthPreferred:"PREFWIDTH",widthMax:"MAXWIDTH",gapMin:"MINGAP",gapPreferred:"PREFGAP",gapMax:"MAXGAP"};
          // Altium has no width for a whole pair rule: each signal layer has its own.
          // When Top overrides the base widths, also write base MINWIDTH/PREFEREDWIDTH/MAXWIDTH so re-import keeps both.
          const {widthMin,widthPreferred,widthMax}=r, rows=r.type==="width" ? r.layers||{} :
            Object.fromEntries(chain.map(layer=>[layer,{widthMin,widthPreferred,widthMax,...r.layers?.[layer]}]));
          if (r.type === "diffPairsRouting" && ["widthMin", "widthPreferred", "widthMax"].some(k => r.layers?.Top?.[k] != null && r.layers.Top[k] !== r[k])) {
            for (const [k, alt] of [["widthMin", "MINWIDTH"], ["widthPreferred", "PREFEREDWIDTH"], ["widthMax", "MAXWIDTH"]])
              if (Number.isFinite(r[k])) fields.push([alt, mil(r[k])]);
          }
          for(const [layer,row] of Object.entries(rows)){
            if (planes.has(layer)) continue;
            const altLayer = copperLayerOf(layer);
            const prefix=layer==="Top"?"TOPLAYER":layer==="Bottom"?"BOTTOMLAYER":/^MID(\d+)$/.test(altLayer||"")?"MIDLAYER"+altLayer.slice(3):null;
            if (!prefix) continue;
            for(const [key,value] of Object.entries(row))if(names[key]&&value!=null)fields.push([prefix+"_"+names[key],mil(value)]);
          }
        }
        if (r.type === "short") fields.push(["ALLOWED", TRUE(!!r.allowed)]);
        if (r.type === "acuteAngle") fields.push(["MINIMUM", altiumReal(r.minAngle)]);
        if (r.type === "viasUnderSmd") fields.push(["ALLOWVIASUNDERSMD", TRUE(!!r.allowed)], ["ALLOWFILLEDVIAS", TRUE(!!r.allowFilled)]);
        if (r.type === "routingPriority") fields.push(["ROUTINGPRIORITY", r.value || 0]);
        if (r.type === "routingTopology") fields.push(["TOPOLOGY", (({flyBy: "daisyChainSimple", tBranch: "starburst"})[r.topology] /* hs-topology */ || r.topology || "shortest").replace("daisyChain", "Daisy_").replace(/^[a-z]/, c => c.toUpperCase())]);
        if (r.type === "routingCorners") fields.push(["CORNERSTYLE", r.style === "90" ? "90-Degree" : r.style === "rounded" ? "Round" : "45-Degree"]);
        if (r.type === "matchedLengths") fields.push(["CHECKNETSINDIFFPAIR", TRUE(!!r.withinPair)]);
        if (r.type === "holeToHole" && r.allowStackedMicrovias != null) fields.push(["ALLOWSTACKEDMICROVIAS", TRUE(r.allowStackedMicrovias)]);
        if (r.type === "holeSize") fields.push(["ABSOLUTEVALUES", "TRUE"]);
        if (r.type === "routingLayers") {
          const keys = ["Top", ...Array.from({length:30}, (_,i) => "Inner "+(i+1)), "Bottom"];
          for(const key of keys){
            if (planes.has(key)) continue;
            const altLayer = copperLayerOf(key);
            const name=key==="Top"?"TOP LAYER":key==="Bottom"?"BOTTOM LAYER":/^MID(\d+)$/.test(altLayer||"")?"MID LAYER "+altLayer.slice(3):null;
            if (!name) continue;
            fields.push([name+"_V5", TRUE(!(r.excluded||[]).includes(key))]);
          }
        }
        return new Map(fields);
      }
      const noteSkipped = r => {const name = R.types[r.type]?.title || r.type; skipped.set(name, (skipped.get(name) || 0) + 1);};
      if (project.rules?.list?.length || doc.rules?.list?.length || doc.sourceRules?.length) {
        writeBoardRules(doc, project, set, ruleFields, writeRule, noteSkipped, report, observer, scopeProblems, ruleLayerField, sourceScopes, scopeLayerName);
      }
      if (skipped.size) report("Design rules with no Altium rule kind written here were left out: " + [...skipped.keys()].join(", ") + ".");
      // Classes and pairs (signals.js views: tags are net / pair classes, a diff signal is one pair per stage),
      // as Class (KIND 0 nets, 6 pairs, 10 xSignals) and DifferentialPair records; UNIQUEIDs from the import.
      // docs/design/altium-pairs-xsignals-format.md (Designer 26.12); xSignals go in the Board record (pinPairFields).
      const src = sourceClasses?.ids || {};
      const cls = (kind, name, members) => { push([["RECORD", "Class"], ["NAME", text(name)], ["KIND", kind], ["SUPERCLASS", "FALSE"], ...members.map((m, k) => ["M" + k, text(m)]),
        ["UNIQUEID", src[kind + ":" + name] || uniqueId(docKey + "/class/" + kind + "/" + name)]]); counts.classes = (counts.classes || 0) + 1; };
      if (set) {
        const pairs = R.diffPairs(doc, {project}), pairClasses = {};
        for (const p of pairs) for (const c of p.classes || []) (pairClasses[c] ||= []).push(p.name);
        for (const [name, nets] of Object.entries(R.netClasses(doc, {project}))) if (!/^all nets$/i.test(name)) cls(0, name, nets.map(netLabel));
        for (const p of pairs) { push([["RECORD", "DifferentialPair"], ["NAME", text(p.name)], ["POSITIVENETNAME", netLabel(p.positive)], ["NEGATIVENETNAME", netLabel(p.negative)],
          ["UNIQUEID", src["pair:" + p.name] || uniqueId(docKey + "/pair/" + p.name)]]); counts.pairs = (counts.pairs || 0) + 1; }
        for (const [name, list] of Object.entries(pairClasses)) cls(6, name, list);
        const S = globalThis.WaffleSignals, M = S ? S.model(project, doc) : null;
        for (const [name, list] of Object.entries(M ? M.xSignalClasses() : {})) cls(10, name, list);
        if (pairs.length) report("Differential pairs are written as DifferentialPair records; check them in Altium's PCB panel (Differential Pairs Editor).");
      }
    } else {
      writeBoardRules(doc, project, null, null, writeRule, undefined, undefined, observer, undefined, ruleLayerField, sourceScopes);
      report("Only retained Altium source rules could be exported because the editable rule book was unavailable.");
    }
    if (openRules.size) report("Source design rules may name a net by its former name in a form that is written unchanged: " + listed([...openRules].map(name => "“" + name + "”")) + ". Check their scopes.");
    // Component classes (KIND=1): user-defined doc.componentClasses plus parameter, room and sheet classes.
    {
      const srcInfo = sourceClasses || {ids: {}, autoGenerated: {}};
      const src = new Map(), autoGen = new Set();
      for (const [k, v] of Object.entries(srcInfo.ids || {})) src.set(k.toLowerCase(), v);
      for (const [k, v] of Object.entries(srcInfo.autoGenerated || {})) if (v) autoGen.add(k.toLowerCase());
      const merged = new Map(); // lowerName -> {name, members: Set, auto: boolean}
      const addMembers = (name, members, isAuto = false) => {
        if (!name || /^all components$/i.test(name)) return;
        const key = String(name).toLowerCase();
        let entry = merged.get(key);
        if (!entry) { entry = {name: String(name), members: new Set(), auto: isAuto || autoGen.has("1:" + key)}; merged.set(key, entry); }
        else if (isAuto) entry.auto = true;
        for (const m of members || []) if (m) entry.members.add(String(m));
      };
      if (doc.componentClasses && typeof doc.componentClasses === "object") {
        for (const [name, members] of Object.entries(doc.componentClasses)) addMembers(name, members, false);
      }
      const CC = globalThis.WaffleComponentClasses;
      if (CC?.list) {
        for (const entry of CC.list(doc, observer?.project || project, {defs})) {
          if (entry.source === "parameter" || entry.source === "room" || entry.source === "sheet") addMembers(entry.name, entry.members, entry.source !== "parameter");
        }
      }
      // In name order, members in designator order: a stored class that the import then finds equal to its sheet's
      // generated class (import-link.js settleComponentClasses) is written the same when exported again.
      const natural = new Intl.Collator("en", {numeric: true}).compare;
      for (const {name, members, auto} of [...merged.values()].sort((a, b) => natural(a.name, b.name))) {
        push([["RECORD", "Class"], ["NAME", text(name)], ["KIND", 1], ["SUPERCLASS", "FALSE"],
          ...(auto ? [["AUTOGENERATEDCLASS", "TRUE"]] : []),
          ...[...members].sort(natural).map((m, k) => ["M" + k, text(m)]),
          ["UNIQUEID", src.get("1:" + name.toLowerCase()) || uniqueId(docKey + "/class/1/" + name)]]);
        counts.classes = (counts.classes || 0) + 1;
      }
    }
    // Source class records of the kinds Waffle keeps but does not edit (polygon, pad, from-to and layer classes) are
    // written back as they were read: a retained rule scoped InPolygonClass('Name') still finds its class.
    for (const line of doc.sourceClasses || []) {
      if (!/^RECORD=Class\|/i.test(line)) continue;
      const fields = sourceRuleFields(line);
      if (/^(0|1|6|10)$/.test(fields.get("KIND") ?? "0")) continue;
      push([["RECORD", "Class"], ...fields]); counts.classes = (counts.classes || 0) + 1;
    }
    if (stepBodies) {
      report(stepNotice);
      if (doc.sourceEncoding !== "ascii" && /\.pcbdoc$/i.test(doc.sourceName || "")) report(nativeBodyRoute);
      if (missingBodyFiles) report(missingBodyFiles + (missingBodyFiles === 1 ? " STEP body reference has" : " STEP body references have") + " no STEP companion in this export.");
    }
    if (highLayers.size) {
      // Altium's table of these layers, Mechanical 17 first, with the names the designer gave them.
      const named = k => doc.layerNames?.["Mechanical " + k] || doc.layerNames?.["MECHANICAL" + k];
      const used = [...highLayers.keys()].map(AR.highMechanical).sort((a, b) => a - b);
      for (const [n, k] of [...Array.from({length: 16}, (_, i) => i + 17), ...used.filter(k => k > 32)].entries()) board.push(["LAYERV7_" + n + "LAYERID", AR.v7LayerId(AR.pcbLayerToByte("Mechanical " + k))],
        ["LAYERV7_" + n + "NAME", text(named(k) || "Mechanical " + k)], ["LAYERV7_" + n + "MECHENABLED", TRUE(highLayers.has("MECHANICAL" + k))]);
      lines[boardLine] = record(board, report);
      report(used.map(k => "Mechanical " + k + (named(k) ? " \"" + named(k) + "\"" : "")).join(", ") +
        ": written on the same layers in Altium. A program that knows only 16 mechanical layers shows them on Mechanical 16.");
      for (const [name, keys] of highLayers) if (keys.size > 1) report([...keys].join(" and ") + " are one layer in Altium, " + name + ".");
    }
    const content = lines.join("\r\n") + "\r\n";
    return {name: fileName(doc.name, ".PcbDoc"), content, bytes: encode(content), diagnostics: notes.list(), counts, offset: [sx, -sy]};
  }

  // ---------------------------------------------------------------- project (.PrjPcb)
  // The file of each sheet and board. Altium names the parts of a sheet that is placed more than once by the designator and the
  // channel, and under the global net scope joins its net labels. Where Waffle has other designators or nets the sheet is written
  // once for each place, and so are the repeated sheets above and below it, as a sheet symbol opens one file. Repeat() channels
  // are one symbol, so they keep one sheet, and so do the repeated sheets next to them.
  function placedSheets(project, docs, reserveName, nets, report) {
    const H = globalThis.WaffleHierarchy, SO = globalThis.WaffleSchObjects, places = new Map(docs.map(d => [d.id, []])), copied = new Map(), word = s => String(s || "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    const {instances} = H.instances(project), inRepeat = inst => !!inst && (inst.channel != null || inRepeat(inst.parent));
    for (const inst of instances) places.get(inst.doc.id)?.push(inst);
    const repeated = [...places].filter(([, insts]) => insts.length > 1), free = new Set(repeated.filter(([, insts]) => !insts.some(inRepeat)).map(([id]) => id));
    const stays = i => !!i && places.get(i.doc.id)?.length > 1 && !free.has(i.doc.id);
    for (let size = -1; size !== free.size;) {
      size = free.size;
      for (const [id, insts] of repeated) if (insts.some(i => stays(i.parent) || i.children.some(stays))) free.delete(id);
    }
    const {texts, joined} = WaffleAltiumNetCase.channelNames(project, inst => free.has(inst.doc.id), nets.name);
    for (const [id, insts] of repeated) {
      const named = insts.some(inst => inst.doc.items.some(i => i.kind === "part" && H.refIn(inst, i) !== (i.ref || "") + inst.suffix));
      if (!free.has(id)) { if (named) report(insts[0].doc.name + ": " + (insts.some(inRepeat) ? "Repeat() multi-channel sheet" : "a sheet next to a Repeat() multi-channel sheet") + " keeps a single Altium sheet; per-instance designators require Altium channel annotation."); }
      else if (named) copied.set(id, "its parts have other designators in each");
      else if (insts.some(inst => texts.has(inst.id))) copied.set(id, "its net labels are on other nets in each");
    }
    for (let size = -1; size !== copied.size;) {
      size = copied.size;
      for (const [id, insts] of repeated) if (free.has(id) && !copied.has(id) && insts.some(i => copied.has(i.parent?.doc.id) || i.children.some(c => copied.has(c.doc.id)))) copied.set(id, "a sheet above or below it is");
    }
    for (const [id, why] of copied) report(places.get(id)[0].doc.name + ": written as one Altium sheet for each place it is used (" + places.get(id).length + "), because " + why + ".");
    for (const inst of instances) for (const i of texts.has(inst.id) ? inst.doc.items : []) if (i.text && SO.isBus(i.text) && SO.busMembers(i.text).some(m => texts.get(inst.id).has(m)))
      report(inst.doc.name + ": the nets of bus " + i.text + " have the channel's name in their labels and the bus has not. Check the bus in Altium.");
    if (joined.length) report("Altium joins the net labels of one name on all sheets, also these nets, which Waffle keeps apart: " + listed(joined.map(n => n.join(" and "))) + ". Rename their labels, or use another net scope.");
    const names = new Map(), childFiles = new Map(instances.map(i => [i.id, new Map()]));
    for (const d of docs) if (!copied.has(d.id)) names.set(d.id, reserveName(fileName(d.name, d.kind === "pcb" ? ".PcbDoc" : ".SchDoc")));
    for (const d of docs) if (copied.has(d.id)) for (const [k, inst] of places.get(d.id).entries()) {
      const path = [];
      for (let i = inst; i.parent; i = i.parent) path.unshift(word(i.symbol.name));
      names.set(inst.id, reserveName(fileName(d.name + "-" + (path.filter(Boolean).join("-") || k + 1), ".SchDoc")));
    }
    const fileOf = i => names.get(i.id) || names.get(i.doc.id), idOf = (i, symbol) => symbolId(fileOf(i), i.doc, symbol, copied.has(i.doc.id));
    for (const i of instances) if (i.parent) childFiles.get(i.parent.id).set(i.symbol.id, fileOf(i));
    // Altium names a board part's symbol by the ids of the sheet symbols above it and its own.
    const paths = new Map(), linkId = linkIds(project), above = i => i.parent ? above(i.parent) + "\\" + idOf(i.parent, i.symbol) : "";
    for (const inst of instances) for (const i of inst.doc.items) if (i.kind === "part") {
      const own = placedLink(i, inst);
      if (!paths.has(own)) paths.set(own, above(inst) + "\\" + linkId(copied.has(inst.doc.id) ? own : i.link || i.id));
    }
    if (instances.some(i => i.channel && places.has(i.doc.id))) report("Altium's own ids for the parts of Repeat() channels are not known. The board's parts have the ids of the sheet symbol and the part, the same in every channel. Check Project > Component Links in Altium.");
    return {copied, paths, single: new Map(docs.map(d => [d.id, {name: names.get(d.id), options: d.kind === "schematic" ? {childFiles: childFiles.get(places.get(d.id)[0]?.id), symbolId: i => symbolId(names.get(d.id), d, i)} : null}])),
      copies: docs.filter(d => copied.has(d.id)).flatMap(doc => places.get(doc.id).map(inst => ({doc, inst, name: names.get(inst.id), options: {childFiles: childFiles.get(inst.id), symbolId: i => idOf(inst, i), ref: i => H.refIn(inst, i), link: i => placedLink(i, inst), label: name => texts.get(inst.id)?.get(name)}})))};
  }
  const placedLink = (part, inst) => WaffleMultichannel.chLink(part.link || part.id, inst);
  // The written parts that an entry of a variant is for, by its key: a part's link stands for all placements of its sheet, and
  // link@placement for one (own). Altium has a row for each placement.
  function variantParts(project, paths) {
    const H = globalThis.WaffleHierarchy, linkId = linkIds(project), out = new Map();
    const add = (key, own, ref) => { const list = out.get(key) || []; if (!list.some(p => p.own === own)) list.push({own, ref: clean(ref || ""), uid: paths.get(own) || "\\" + linkId(own)}); out.set(key, list); };
    for (const inst of H.instances(project).instances) for (const i of inst.doc.items) if (i.kind === "part") {
      const key = i.link || i.id, own = placedLink(i, inst);
      add(own, own, H.refIn(inst, i));
      if (own !== key) add(key, own, H.refIn(inst, i));
    }
    for (const d of project.documents) if (d.kind === "pcb") for (const i of d.items) if (i.kind === "part" && !out.has(i.link || i.id)) add(i.link || i.id, i.link || i.id, i.ref);
    return out;
  }
  function exportProject(project, observer) {
    const Atr = A();
    const drawn = d => (d.kind === "schematic" || d.kind === "pcb") && (d.items.length || d.outline?.length || d.sheet?.infinite === true);
    if (!project.documents.some(drawn)) throw Error("This project has no schematic or board to export.");
    // An empty sheet of a drawn schematic is still one of its sheets (Altium keeps it in the project). An empty board,
    // and the empty sheet of a project that has only a board, are left out.
    const schematic = project.documents.some(d => d.kind === "schematic" && drawn(d));
    const docs = project.documents.filter(d => drawn(d) || schematic && d.kind === "schematic");
    const files = [], diagnostics = [], counts = {sheets: 0, boards: 0}, taken = new Set();
    const evaluated = globalThis.WaffleCalculationRecords?.frozenProject(project), fidelity = [];
    const sidecars = [], modelNames = new Map(), usedModelNames = new Set(), defs = new Map(project.library.map(d => [d.id,d]));
    let modelBytes = 0;
    function registerStepSidecar(key, rawFile, getPayload) {
      if (!modelNames.has(key)) {
        try {
          const {bytes, content} = getPayload();
          if (!bytes) throw Error("The STEP decoder is unavailable.");
          if (modelBytes + bytes.length > 128 * 1048576) throw Error("The project exceeds the 128 MB STEP output limit.");
          const original = (rawFile || "body.step").split(/[\\/]/).pop();
          const ext = /\.(?:stp|step)$/i.exec(original)?.[0] || ".step";
          let stem = fileName(original.replace(/\.(?:stp|step)$/i, "").slice(0, 100), "").replace(/[. ]+$/, "") || "body";
          if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = "_" + stem;
          let name = stem + ext, n = 1;
          while (usedModelNames.has(name.toLowerCase())) name = stem + "-" + (++n) + ext;
          usedModelNames.add(name.toLowerCase());
          modelBytes += bytes.length; modelNames.set(key, name); sidecars.push({name, content, bytes, document: name});
        } catch (e) { modelNames.set(key, null); diagnostics.push("STEP model omitted. " + e.message); }
      }
      return modelNames.get(key);
    }
    const names = footprintNames(project, observer, m => diagnostics.push(m)), nets = netNames(project, observer, m => diagnostics.push(m));
    const reserveName = rawName => {
      let name = rawName, k = 1;
      while (taken.has(name.toLowerCase())) name = rawName.replace(/(\.[^.]+)$/, "-" + (++k) + "$1");
      taken.add(name.toLowerCase());
      return name;
    };
    const {copied, paths, single, copies} = placedSheets(project, docs, reserveName, nets, m => diagnostics.push(m));
    const boardOffsets = {};
    for (const d of docs) {
      if (copied.has(d.id)) continue;
      const modelFiles = new Map();
      if (d.kind === "pcb") {
        const sources = new Set([d]);
        for (const item of d.items) {
          if (item.kind !== "part") continue;
          const def = defs.get(item.def), fp = Atr.placedFootprint(defs, item, d);
          if ((!item.bodies3d?.length && fp?.bodies3d?.length) || (item.bodies3d?.some(b => b.footprintModel) && fp?.bodyModels?.length)) sources.add(fp);
          if (!item.bodies3d?.length && !fp?.bodies3d?.length) {
            const base = ((!def?.footprint || Atr.resolveFootprint(def, item) === def.footprint) ? def?.model3d : null) || fp?.model3d, own = Atr.pcbMirror.modelHolder(item, base);
            for (const {holder: m3 = own, hidden} of WafflePartBody.modelsOf(item, own, base, fp)) if (!hidden && !modelFiles.has(m3)) {
              const resolved = AR.resolveStepModel(m3, project);
              if (resolved?.corrupt) {
                diagnostics.push("STEP model omitted. " + (resolved.error || "Corrupt STEP payload."));
              } else if (resolved?.key) {
                const member = registerStepSidecar(resolved.key, m3.file || (fp?.name || def?.name || "model") + ".step", () => ({
                  bytes: resolved.rawBytes,
                  content: resolved.text || (resolved.rawBytes ? new TextDecoder().decode(resolved.rawBytes) : "")
                }));
                if (member) modelFiles.set(m3, member);
              }
            }
          }
        }
        for (const source of sources) {
          const byId = new Map((source.bodyModels || []).map(a => [a.id, a])), bodies = [source.bodies3d, ...(source === d ? d.items.map(i => i.bodies3d) : [])].flatMap(b => b || []);
          const hidden = new Set(bodies.filter(b => b.hidden).map(b => b.modelId)), visible = new Set(bodies.filter(b => !b.hidden).map(b => b.modelId));
          for (const a of byId.values()) {
            if (hidden.has(a.id) && !visible.has(a.id)) continue;
            const actual = a.assetId ? byId.get(a.assetId) : a;
            const key = actual?.zlib || actual?.stepText;
            if (!key) continue;
            const member = registerStepSidecar(key, a.file || "body.step", () => {
              const bytes = globalThis.WaffleZip?.stepBytes(actual);
              return {bytes, content: actual.stepText || (bytes ? new TextDecoder().decode(bytes) : "")};
            });
            modelFiles.set(a, member);
          }
        }
      }
      const {name, options} = single.get(d.id);
      const r = d.kind === "pcb" ? exportBoard(project, d, modelFiles, observer, names, nets, paths) : exportSchematic(project, d, observer, evaluated, names, nets, options);
      if ("fidelity" in r && r.fidelity) fidelity.push(...r.fidelity.map(f => ({documentId:d.id,...f})));
      observer?.written(d,name,r);
      if (d.kind === "pcb" && r.offset) boardOffsets[d.id] = r.offset;
      if ("imageCompanions" in r) {
        for (const f of r.imageCompanions) if (!sidecars.some(v=>v.name===f.name)) sidecars.push(f);
      }
      files.push({name, content: r.content, bytes: r.bytes, counts: r.counts, document: d.id});
      for (const m of r.diagnostics) diagnostics.push(d.name + ": " + m);
      if (d.kind === "pcb") counts.boards++; else counts.sheets++;
    }
    for (const {doc: d, name, options} of copies) {
      const r = exportSchematic(project, d, observer, evaluated, names, nets, options);
      if ("fidelity" in r && r.fidelity) fidelity.push(...r.fidelity.map(f => ({documentId: d.id, ...f})));
      observer?.written(d, name, r);
      if ("imageCompanions" in r) for (const f of r.imageCompanions) if (!sidecars.some(v => v.name === f.name)) sidecars.push(f);
      files.push({name, content: r.content, bytes: r.bytes, counts: r.counts, document: d.id});
      for (const m of r.diagnostics) diagnostics.push(d.name + ": " + m);
      counts.sheets++;
    }
    // By name, so the project lists them in one order whichever board item first used each model.
    files.push(...sidecars.sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
    const base = fileName(project.name || "Project", "");
    // Altium resolves board and sheet special strings from these literal INI values.
    // Pipes, equals signs, quotes and Unicode are data here, unlike primitive records.
    const parameters=Array.isArray(project.parameters)?project.parameters.filter(p=>p && typeof p.name==="string").map(p=>[p.name,p.value??""]):Object.entries(project.parameters||{});
    const parameterLines=[], named=new Map();
    for(const [name,value] of parameters){
      if(!name.trim() || /^(?:__proto__|prototype|constructor)$/.test(name) || !["string","number","boolean"].includes(typeof value))continue;
      if(/[\r\n\0]/.test(name+String(value)) || name!==name.trim()){
        diagnostics.push("A project parameter was omitted because its name or value cannot be represented on a single Altium INI line.");
        continue;
      }
      named.set(name.toLowerCase(),[name,String(value)]);
    }
    let parameterIndex=0;
    for(const [name,value] of named.values())parameterLines.push("[Parameter"+(++parameterIndex)+"]","Name="+name,"Value="+value,"");
    // The colours of nets on the sheets. (A board's are in its own file.)
    const colourLines=[], unwritten=[], written=project.netColors&&WaffleAltiumNetCase.writtenNames(project,nets.name,copies);
    for(const [net,color] of Object.entries(project.netColors||{}))for(const name of written.get(net)||[net]){
      const ref=AR.colorRef(color);
      if(ref==null || name!==name.trim() || /[|\r\n\0]/.test(name)){unwritten.push(net);continue;}
      colourLines.push("Net"+(colourLines.length+1)+"=NetName="+name+"|NetColor=$"+ref.toString(16).toUpperCase().padStart(8,"0"));
    }
    if(colourLines.length){colourLines.unshift("[NetInfos]");colourLines.push("");}
    if(unwritten.length)diagnostics.push("The colours of these nets were left out, as an Altium project file cannot hold them: "+listed(unwritten)+".");
    const variantLines=[];
    if(Array.isArray(project.variants)&&project.variants.length){
      const written=variantParts(project,paths);
      const safeIni=s=>String(s??"").replace(/[\r\n\0]+/g," ").trim();
      for(const [vi,variant] of project.variants.entries()){
        if(!variant||typeof variant!=="object")continue;
        const variations=[],paramVariations=[];
        const entries=Object.entries(variant.parts||{}),left=entries.filter(([key])=>!written.has(key)).length;
        if(left)diagnostics.push("Variant "+(variant.name||vi+1)+": "+left+" part"+(left===1?"":"s")+" that no sheet or board has "+(left===1?"was":"were")+" not written.");
        // The entry of one placement counts before the one of all.
        for(const [key,entry] of entries)for(const {own,ref,uid} of written.get(key)||[]){
          if(!ref||!entry||typeof entry!=="object"||own!==key&&variant.parts[own])continue;
          if(entry.fitted===false){
            variations.push("Designator="+ref+"|UniqueId="+uid+"|Kind=1|AlternatePart=");
          }else if(entry.alternate&&typeof entry.alternate==="object"){
            const alt=entry.alternate,ad=alt.def?defs.get(alt.def):null;
            const altVal=alt.value!=null?String(alt.value):(ad?String(ad.value??ad.name??""):"");
            variations.push("Designator="+ref+"|UniqueId="+uid+"|Kind=2|AlternatePart="+clean(altVal));
            const merged={};
            if(ad?.description)merged.Description=ad.description;
            if(ad?.parameters&&typeof ad.parameters==="object")Object.assign(merged,ad.parameters);
            if(alt.params&&typeof alt.params==="object")Object.assign(merged,alt.params);
            if(entry.params&&typeof entry.params==="object")Object.assign(merged,entry.params);
            if(altVal)paramVariations.push({ref,name:"Comment",value:altVal});
            for(const [pk,pv] of Object.entries(merged)){
              if(/^comment$/i.test(pk))continue;
              paramVariations.push({ref,name:pk,value:pv==null?"":String(pv)});
            }
          }else{
            if(entry.fitted===true)variations.push("Designator="+ref+"|UniqueId="+uid+"|Kind=0|AlternatePart=");
            if(entry.params&&typeof entry.params==="object")for(const [pk,pv] of Object.entries(entry.params)){
              paramVariations.push({ref,name:pk,value:pv==null?"":String(pv)});
            }
          }
        }
        variantLines.push(
          "[ProjectVariant"+(vi+1)+"]",
          "Description="+safeIni(variant.name||"Variant "+(vi+1)),
          "AllowFabrication=0",
          "ParameterCount=0",
          "VariationCount="+variations.length,
          ...variations.map((v,k)=>"Variation"+(k+1)+"="+v),
          "ParamVariationCount="+paramVariations.length,
          ...paramVariations.flatMap((p,k)=>[
            "ParamVariation"+(k+1)+"=ParameterName="+clean(p.name)+"|VariantValue="+clean(p.value),
            "ParamDesignator"+(k+1)+"="+clean(p.ref)
          ]),
          ""
        );
      }
    }
    const H = globalThis.WaffleHierarchy, scope = H?.scopeSetting(project) || "global";
    const sourceAutomatic = H?.sourceAutomatic(project);
    const retainAutomatic = sourceAutomatic && H.effectiveScope(project, "automatic") === scope;
    const mode = retainAutomatic ? 0 : {automatic:0, flat:1, hierarchical:2, global:3, "strict-hierarchical":4}[scope];
    if (sourceAutomatic && !retainAutomatic) diagnostics.push("Net identifier scope exported as " + scope + " to preserve the imported connections after schematic edits.");
    const prj = ["[Design]", "Version=1.0", "HierarchyMode=" + mode, "ChannelRoomNamingStyle=0", "OutputPath=Project Outputs for " + clean(base), "LogFolderPath=",
      "ManagedProjectGUID=", "", ...files.flatMap((f, k) => ["[Document" + (k + 1) + "]", "DocumentPath=" + clean(f.name), "AnnotationEnabled=1", "AnnotateStartValue=1",
        "AnnotationIndexControlEnabled=0", "AnnotateSuffix=", "AnnotateScope=All", "AnnotateOrder=-1", "DoLibraryUpdate=1", "DoDatabaseUpdate=1", "ClassGenCCAutoEnabled=1",
        "ClassGenCCAutoRoomEnabled=1", "ClassGenNCAutoScope=None", "DItemRevisionGUID=", "GenerateClassCluster=0", "DocumentUniqueId=" + uniqueId(f.name), ""]),
      ...variantLines, ...parameterLines, ...colourLines].join("\r\n") + "\r\n";
    // Native projects use a UTF-8 BOM to identify Unicode INI values.
    const prjBytes=/[^\x00-\x7f]/.test(prj)?new TextEncoder().encode("\ufeff"+prj):encode(prj);
    files.unshift({name:base+".PrjPcb",content:prj,bytes:prjBytes});
    diagnostics.unshift("Preview export. Extract the complete ZIP and open its .PrjPcb in Altium Designer. Review the exported sheets, board layers and output details.");
    const bytes = !observer?.looseFiles && globalThis.WaffleZip?.create(files.map(f => ({name: base + "/" + f.name, data: f.bytes})));
    const offsetVals = Object.values(boardOffsets);
    const primaryOffset = offsetVals.length === 1 ? offsetVals[0] : offsetVals.find(o => o[0] || o[1]);
    return {name: base + "-altium-ascii.zip", files, diagnostics: [...new Set(diagnostics)], counts,
      ...(primaryOffset ? {offset: primaryOffset} : {}), ...(offsetVals.length ? {offsets: boardOffsets} : {}),
      ...(fidelity.length ? {fidelity} : {}), ...(bytes ? {bytes} : {})};
  }

  function libraryExport() {
    if (!globalThis.WaffleAltiumLibraryExport && typeof require === "function") require("./altium-library-export.js");
    if (!globalThis.WaffleAltiumLibraryExport) throw Error("The Altium library exporter is unavailable.");
    return globalThis.WaffleAltiumLibraryExport;
  }
  const exportSchLib = (input, options) => libraryExport().exportSchLib(input, options);
  const exportPcbLib = (input, options) => libraryExport().exportPcbLib(input, options);

  function open(ctx = globalThis.WaffleNavHost) {
    if (!globalThis.document?.createElement) return ctx?.project ? exportProject(ctx.project()) : null;
    return globalThis.WaffleLazy.need("WaffleAltiumProjectExport").then(ui => ui.open(ctx));
  }
  function attach(h) { h.registerAction("export-altium", () => open(h)); }
  return Object.freeze({exportProject, exportSchematic, exportBoard, exportSchLib, exportPcbLib, open, attach, encode, uniqueId});
})();
