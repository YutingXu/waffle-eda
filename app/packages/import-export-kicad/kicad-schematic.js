"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
globalThis.WaffleKiCadSchematic = (() => {
  const A = Waffle, KR = globalThis.WaffleKiCadRecords, q = KR.q;
  const datasheet = KR.datasheetOf;
  const rounded = KR.r4;
  const positiveAngle = KR.n360;
  const point = KR.point4;
  const pos = (p, angle = 0) => KR.at(p, angle, {alwaysAngle: true, rawAngle: true, precision: 4});
  const pts = points => KR.pts(points, {precision: 4});
  const stroke = width => KR.stroke(width, "default", {precision: 4});
  const effects = (size = 1.27, align = "", hide = false) => KR.effects({size, justify: align, hide, precision: 4});
  const property = (name, value, location, angle, size, hide, align = "") => KR.property(name, value, location, angle, size, hide, align);
  const same = (a,b) => point(a) === point(b);

  // KiCad refuses a sheet whose symbol names hold these characters.
  const symbolName = s => String(s).replace(/[\x00-\x20:\/\\"<>]/g, "_");
  // KiCad reads a space in the name of a power symbol's pin as an underscore unless written so.
  const powerPinName = s => String(s).replaceAll(" ", "{space}");

  // passive: indices of hidden power pins written as passive (see the part export below).
  // forcedMode: when non-null (>= 2), emit a single-style library symbol containing only that display mode's items.
  // cached: the symbol's name in lib_symbols ("Waffle:<entry>", or the entry itself for a variant placed by lib_name).
  function makeLibrary(def, entry, local, pinPoints, report, passive, forcedMode = null, cached = "Waffle:" + entry) {
    const lines = [], symbol = def.symbol, pinLines = [];
    // Multi-gate symbols become KiCad units (unit 0 holds pins shared by every gate) and De Morgan
    // art becomes body style 2 (style 0 = both). Sections are "<unit>_<style>".
    const multiMode = A.displayModesOf(symbol).length > 1;
    const activeMode = o => {
      const m = A.itemDisplayMode(o);
      if (forcedMode != null) return m == null || m === forcedMode;
      return !(multiMode && m != null && m >= 2);
    };
    const gated = (A.unitCount(def) || 1) > 1 || (forcedMode == null && multiMode), sections = new Map();
    const unitOf = o => gated && o.part > 0 ? o.part : 0;
    const sec = o => {
      if (!gated) return "1_1";
      if (forcedMode != null || !multiMode) return unitOf(o) + "_1";
      const m = A.itemDisplayMode(o);
      return unitOf(o) + "_" + (m == null ? 0 : m === 0 ? 1 : 2);
    };
    const modeKey = o => forcedMode != null || !multiMode ? "" : "|" + (A.itemDisplayMode(o) ?? "");
    const put = (k, line) => { if (!sections.has(k)) sections.set(k, []); sections.get(k).push(line); };
    // Claim existing cardinal lead segments as native KiCad pins. A lead with
    // unrecorded direction retains its graphic and an editable zero-length pin.
    const leads = new Map();
    const pinAt = new Set();
    for (let i = 0; i < symbol.pins.length; i++) {
      if (!activeMode(symbol.pins[i])) continue;
      pinAt.add(point(pinPoints[i]) + "|" + unitOf(symbol.pins[i]) + modeKey(symbol.pins[i]));
    }
    const paths = symbol.shapes.map(shape => shape.points?.map(local));
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      if (!activeMode(symbol.shapes[i]) || !path || path.length < 2 || symbol.shapes[i].closed || symbol.shapes[i].fill) continue;
      for (const [end, next] of [[0,1],[path.length-1,path.length-2]]) {
        const a = path[end], b = path[next], u = "|" + unitOf(symbol.shapes[i]) + modeKey(symbol.shapes[i]), key = point(a) + u;
        if (!pinAt.has(key) || pinAt.has(point(b) + u) || same(a,b) || a[0] !== b[0] && a[1] !== b[1]) continue;
        // Multiple geometries at the same terminal make direction ambiguous.
        const value = {path:i, end, angle:a[1] === b[1] ? (b[0]>a[0]?0:180) : (b[1]>a[1]?90:270), length:Math.hypot(b[0]-a[0],b[1]-a[1])};
        leads.set(key, leads.has(key) ? null : value);
      }
    }
    // Pin names and numbers show as on the sheet (Waffle.pinTextShown); names an import drew as text go on the pins.
    // A pin without a name has none to hide: KiCad's symbol-wide hide reads back on it, and the next export would differ.
    const trim = new Map(), seenNumbers = new Set(), pinText = A.pinTextShown(def, symbol.pins), written = [];
    for (const [index,pin] of symbol.pins.entries()) {
      if (!activeMode(pin)) continue;
      if (!pin.number) { report("Unnumbered electrical pins were omitted. Their source artwork remains visible."); continue; }
      const p = pinPoints[index], lead = pin.hidden ? null : leads.get(point(p) + "|" + unitOf(pin) + modeKey(pin));
      if (lead) {
        if (!trim.has(lead.path)) trim.set(lead.path,new Set());
        trim.get(lead.path).add(lead.end);
      }
      if (seenNumbers.has(pin.number) && !gated) report("Repeated pin numbers in a symbol require review of stacked pins or multiple units.");
      seenNumbers.add(pin.number);
      const type = passive?.has(index) ? "passive" : KR.wafflePinElectricalToKiCad(pin);
      if (type === "unspecified") report("Pins without an unambiguous electrical type use KiCad unspecified. Review their ERC types.");
      if (pin.partSwapGroup != null && String(pin.partSwapGroup).trim() && String(pin.partSwapGroup).trim() !== "0")
        report("Pin part-swap groups have no KiCad schematic counterpart and were omitted.");
      const style = KR.wafflePinStyleToKiCad(pin), shown = pinText.get(pin);
      if (!pin.hidden) written.push({named: shown.name && !!pin.name, unnamed: !shown.name && !!pin.name, numbered: shown.number, unnumbered: !shown.number});
      const length = lead ? symbol.shapes[lead.path].pinArt && pin.length || lead.length : 0;
      put(sec(pin), "(pin " + type + " " + style + " " + pos(p, lead?.angle || 0) + " (length " + rounded(length) +
        ")" + (pin.hidden ? " hide" : "") + " (name " + q(pin.name || "~") + " " + effects(1.27, "", !!pin.name && !shown.name) + ") (number " + q(pin.number) + " " + effects(1.27, "", !shown.number) + "))");
    }
    for (const [index,s] of symbol.shapes.entries()) {
      // KiCad draws a pin's bubble and clock wedge from its style.
      if (!activeMode(s) || s.pinArt && s.style === "body") continue;
      const fill = "(fill (type " + (s.fill ? "background" : "none") + "))";
      if (s.kind === "path") {
        const path = paths[index].filter((_,j)=>!trim.get(index)?.has(j));
        if (path.length < 2) continue;
        if ((s.closed || s.fill) && !same(path[0],path.at(-1))) path.push(path[0]);
        put(sec(s), "(polyline " + pts(path) + " " + stroke(s.width) + " " + fill + ")");
      } else if (s.kind === "circle") {
        put(sec(s), "(circle (center " + point(local([s.x,s.y])) + ") (radius " + rounded(s.r) + ") " + stroke(s.width) + " " + fill + ")");
      } else if (s.kind === "text") {
        if (A.isPinText(s)) continue;
        const p = local([s.x,s.y]);
        const a = local([s.x+1,s.y]), angle = positiveAngle(Math.round(Math.atan2(a[1]-p[1],a[0]-p[0])*180/Math.PI-(s.angle||0)));
        put(sec(s), "(text " + q(s.text) + " " + pos(p,angle*10) + " " + effects(s.size || 1.27, s.align==="center"?"bottom":s.align==="right"?"right bottom":"left bottom") + ")");
      } else report("Unsupported library shape " + s.kind + " omitted.");
    }
    const props = [["Reference",def.prefix||"U"],["Value",def.value||def.name],["Footprint",def.footprint?.name?KR.footprintId(def.footprint.name):""],["Datasheet",datasheet(def)]];
    // KiCad shows or hides pin names, and pin numbers, for a whole symbol: a symbol that hides some of either shows them all.
    if (written.some(p => p.named) && written.some(p => p.unnamed) || written.some(p => p.numbered) && written.some(p => p.unnumbered))
      report("KiCad shows or hides pin names and numbers for a whole symbol. Symbols that hide only some of them show them all in KiCad.");
    const names = written.some(p => p.named) ? "(pin_names (offset 0.508))" : "(pin_names (offset 0) hide)";
    return ["(symbol "+q(cached),names+(written.some(p => p.numbered) ? "" : " (pin_numbers hide)")+" (in_bom yes) (on_board yes)",
      ...props.map(([key,value],i)=>property(key,value,[0,0],0,1.27,i>1)),
      ...[...sections].sort(([a],[b])=>a<b?-1:a>b?1:0).flatMap(([k,body])=>["(symbol "+q(entry+"_"+k),...body,")"]),...lines,...pinLines,")"].join("\n      ");
  }

  // KiCad power symbols for Waffle power ports: a hidden power-in pin whose name, like the
  // Value field, is the global net name. Graphics follow the port style.
  const POWER_ART = {
    gnd:["(polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27))"],
    signal:["(polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27))"],
    earth:["(polyline (pts (xy 0 0) (xy 0 -1.27))","(polyline (pts (xy -1.27 -1.27) (xy 1.27 -1.27))","(polyline (pts (xy -1.27 -1.27) (xy -1.9 -2.2))","(polyline (pts (xy 0 -1.27) (xy -0.63 -2.2))","(polyline (pts (xy 1.27 -1.27) (xy 0.63 -2.2))"],
    bar:["(polyline (pts (xy 0 0) (xy 0 1.27))","(polyline (pts (xy -0.762 1.27) (xy 0.762 1.27))"],
    arrow:["(polyline (pts (xy 0 0) (xy 0 1.27))","(polyline (pts (xy -0.762 0.762) (xy 0 1.27) (xy 0.762 0.762))"],
    circle:["(polyline (pts (xy 0 0) (xy 0 1.27))","(circle (center 0 1.778) (radius 0.508))"],
    wave:["(polyline (pts (xy 0 0) (xy 0 1.27))","(polyline (pts (xy -0.762 1.27) (xy -0.381 1.524) (xy 0.381 1.016) (xy 0.762 1.27))"]
  };
  // Imported Altium tags are net labels that carry their port or power style as paint.
  const powerStyle = i => i.kind === "power" ? i.style || "bar" : Object.keys(WaffleSchObjects.POWER).find(k => WaffleSchObjects.POWER[k] === (i.schPaint.style ?? 2)) || "bar";
  const powerDirection = i => i.kind === "power" ? i.direction || 0 : i.schPaint.direction ?? 1;
  const onLine = (p, points) => points.some((v, n) => n && A.nearSegment(p, points[n - 1], v) < .00011);
  // Where a connector connects and the way its text runs from there. A painted port may connect at its far end.
  // The Altium import moves it there for a wire; a bus is looked up here.
  function connector(i, buses) {
    const paint = i.kind === "netlabel" && i.schPaint.type === "port" && i.schPaint, at = [i.x, i.y];
    if (!paint) return {at, angle: A.offsheetAngle(i)};
    const upright = paint.style >= 4, angle = upright ? 270 : 0;
    if (paint.offset?.some(v => Math.abs(v) > 1e-6)) return {at, angle: angle + 180};
    const far = upright ? [i.x, i.y - paint.width] : [i.x + paint.width, i.y], on = p => buses.some(b => onLine(p, b.points));
    return WaffleSchObjects.isBus(i.text) && !on(at) && on(far) ? {at: far, angle: angle + 180} : {at, angle};
  }
  const DOWN_STYLES = new Set(["gnd","signal","earth"]);
  function powerLibrary(entry, net, style) {
    // Each art string lacks its final ")" when it is a polyline; a circle arrives closed.
    const art = (POWER_ART[style] || POWER_ART.bar).map(a => {
      const open = (a.match(/\(/g) || []).length - (a.match(/\)/g) || []).length;
      return (open > 0 ? a : a.slice(0, -1)) + " " + stroke(0) + " (fill (type none)))";
    });
    const down = DOWN_STYLES.has(style);
    return ["(symbol "+q("Atrium_Power:"+entry)+" (power) (pin_names (offset 0)) (in_bom no) (on_board no)",
      property("Reference","#PWR",[0,down?-3.81:3.81],0,1.27,true),property("Value",net,[0,down?-3.81:2.54],0,1.27),
      "(symbol "+q(entry+"_0_1"),...art,")",
      "(symbol "+q(entry+"_1_1"),"(pin power_in line (at 0 0 "+(down?270:90)+") (length 0) hide (name "+q(powerPinName(net))+" "+effects()+") (number \"1\" "+effects()+"))",")",
      ")"].join("\n      ");
  }
  // How KiCad keeps the connections Waffle's compiler makes under the project's net identifier scope, planned once
  // for all sheets of an export. KiCad's labels join on their own sheet, its global labels and power symbols by name
  // across the project, and its hierarchical labels to the sheet symbol's pin of that name.
  function connectionPlan(project) {
    const H = globalThis.WaffleHierarchy, compiled = H.compile(project), scope = compiled.effective;
    const strict = scope === "strict-hierarchical", hier = strict || scope === "hierarchical";
    const at = (map, k, make) => map.get(k) ?? map.set(k, make()).get(k);
    // Each sheet's names, with the kinds of tag that write them and their nets; the nets each name is on, with the
    // number of placed sheets where it is; the sheets with a net label of a name; the sheet net of each pin; the net
    // of each sheet entry whose wire has no name.
    const sheets = new Map(), users = new Map(), labelled = new Map(), pins = new Map(), unnamed = new Map();
    for (const {doc, symbol} of compiled.instances) {
      const sheet = at(sheets, doc.id, () => ({doc, placed: 0, entries: new Set(), names: new Map(), written: new Map()}));
      sheet.placed++;
      for (const e of symbol?.entries || []) sheet.entries.add(e.name);
    }
    function use({id, doc}, name, type, net, bus) {
      at(at(users, name, () => new Map()), net, () => new Set()).add(id);
      const tag = at(sheets.get(doc.id).names, name, () => ({types: new Set(), nets: new Set()}));
      tag.types.add(type); tag.nets.add(net); tag.bus ||= bus;
      if (type === "label" && !bus) at(labelled, name, () => new Set()).add(doc.id);
    }
    for (const n of compiled.nets) for (const {inst, net} of n.local) {
      for (const s of net.sources) use(inst, s.name, s.type, n, false);
      for (const {i, pin} of net.pins) pins.set(inst.doc.id + "/" + i.id + "/" + pin.number, net);
      if (!net.sources.length) for (const {entry} of net.entries) at(unnamed, entry, () => n);
    }
    const byKey = new Map(compiled.nets.map(n => [n.key, n]));
    for (const {inst, item, entry, keys} of compiled.busLinks) if (!entry) {
      const members = WaffleSchObjects.busMembers(item.text);
      if (members.length === keys.length) members.forEach((m, k) => byKey.has(keys[k]) && use(inst, m, H.sourceType(item), byKey.get(keys[k]), true));
    }
    // Whether KiCad joins such a tag by its name across the project. Under the global scope a net label joins its
    // name on every sheet, except inside a channel.
    const wide = (sheet, name, type) => type === "power" ? !strict : type === "offsheet" ? true : type === "port" ? !hier
      : scope === "global" && sheet.placed < 2 && labelled.get(name)?.size > 1;
    // The nets that need more than one project-wide name to hold together.
    const mixed = new Set();
    for (const n of compiled.nets) {
      const sets = n.local.map(({inst, net}) => net.sources.filter(s => wide(sheets.get(inst.doc.id), s.name, s.type)).map(s => s.name)).filter(l => l.length), joined = H.dsu();
      for (const l of sets) for (const name of l) joined.join(l[0], name);
      if (sets.some(l => joined.root(l[0]) !== joined.root(sets[0][0]))) mixed.add(n);
    }
    const across = (sheet, name) => [...sheet.names.get(name)?.types || []].some(type => wide(sheet, name, type));
    // A net's name, numbered when another net has it across the project or on one of the net's sheets.
    function ownName(n) {
      const taken = name => [...sheets.values()].some(sheet => [...sheet.names.get(name)?.nets || []].some(o => o !== n) &&
        (across(sheet, name) || n.local.some(l => l.inst.doc === sheet.doc)));
      let name = n.name;
      for (let k = 2; taken(name); k++) name = n.name + "_" + k;
      return name;
    }
    // What a sheet's tags of one name are written as: the name, unless KiCad would join it otherwise than Waffle.
    // Then the name its net goes by here alone is a label (local), and other tags have the net's own name. KiCad may
    // join two nets that have the name even where a better name names each, so a second name counts too.
    // A sheet read from KiCad keeps its names, as they were compiled by KiCad's rules.
    function written(sheet, name) {
      const tag = sheet.names.get(name), nets = [...tag?.nets || []];
      if (sheet.doc.netNaming === "kicad" || !across(sheet, name) ||
        !nets.some(n => mixed.has(n) || users.get(name).size > 1 && ownName(n) !== name)) return {text: name};
      if (!tag.bus && (nets.length > 1 || nets[0].sourceName === name) && nets.every(n => users.get(name).get(n).size === 1)) return {text: name, local: true};
      return tag.bus || nets.length > 1 ? {text: name, differs: true} : {text: ownName(nets[0])};
    }
    // The KiCad tags [{kind, text}] that write a sheet's tag; kind "power" is a power symbol.
    function tags(id, type, name, report) {
      const sheet = sheets.get(id), isBus = WaffleSchObjects.isBus(name), {text, local, differs} = at(sheet.written, name, () => written(sheet, name));
      if (differs || isBus && WaffleSchObjects.busMembers(name).some(m => written(sheet, m).differs))
        report("KiCad joins the name " + name + " across the project, which Waffle keeps on separate nets here. Check that net in KiCad.");
      const label = {kind: "label", text}, across = local ? label : {kind: "global_label", text}, pin = {kind: "hierarchical_label", text: name};
      if (type === "power") return [strict || local ? label : {kind: "power", text}];
      if (type === "label") return [!isBus && wide(sheet, name, type) ? across : label];
      if (type === "offsheet") return [across];
      if (hier) return text === name ? [pin] : [pin, label];
      return scope === "global" && sheet.entries.has(name) ? [across, pin] : [across];
    }
    // KiCad joins a hidden power_in pin to the global net of its name. Returns whether that is the pin's net and, for
    // another pin that Waffle joins to a net by itself, the tag that does so.
    function hiddenPin(id, part, pin, report) {
      const sources = pins.get(id + "/" + part.id + "/" + pin.number)?.sources || [], joins = A.implicitPowerNet(pin);
      if (sources.some(s => s.item.id === part.id && s.name === joins)) {
        const [tag] = tags(id, "power", joins, report), power = tag.kind === "power";
        return power && tag.text === pin.name && !/\s/.test(pin.name) ? {named: true} : {tag: power ? {...tag, kind: "global_label"} : tag};
      }
      return {named: !/\s/.test(pin.name) && sources.some(s => s.name === pin.name && (users.get(pin.name).size === 1 || s.type === "power" && tags(id, "power", pin.name, report)[0].text === pin.name))};
    }
    // KiCad joins a sheet pin on a wire with no name to a net that has the pin's name as a second one. Returns the
    // label that keeps such a pin on its own net.
    function entryLabel(id, entry) {
      const sheet = sheets.get(id), net = unnamed.get(entry);
      return net && sheet.doc.netNaming !== "kicad" && [...sheet.names.get(entry.name)?.nets || []].some(n => n !== net) ? {kind: "label", text: ownName(net)} : null;
    }
    return {tags, hiddenPin, entryLabel};
  }
  const labelShape = io => ({input:"input", output:"output", bidirectional:"bidirectional"})[io] || "passive";

  // What the sheets of one export share: the compile-mask plan (WaffleSchObjects.maskedExport) and the connections.
  const exportPlan = project => ({masks: WaffleSchObjects.maskedExport(project.documents, new Map(project.library.map(d => [d.id, d])), {sheets: true}), connections: connectionPlan(project)});

  // shared: the project export's exportPlan. A sheet exported on its own makes its own.
  function exportSheet(project, requested, observer, hierarchy, snapshot, shared = exportPlan(project)) {
    const doc = typeof requested === "string" ? project.documents.find(d=>d.id===requested) : requested;
    if (doc?.kind !== "schematic") throw Error("Choose a schematic sheet to export.");
    const defs = new Map(project.library.map(d=>[d.id,d])), diagnostics = new Set(doc.notes || []);
    const notebookValues = globalThis.WaffleCalculationRecords, fidelity = [];
    const evaluations = snapshot || notebookValues?.frozen(project,doc);
    const note = message => diagnostics.add(message), report = observer ? observer.diagnostics(note) : note, lib = new Map(), objects = [], entries = new Map();
    const counts = {symbols:0, pins:0, wires:0, junctions:0, labels:0, graphics:0, librarySymbols:0};
    const usedSources = new Set(doc.items.map(i=>defs.get(i.def)?.sourceName).filter(Boolean));
    for (const note of project.importNotes || []) if (usedSources.has(note.split(" — ")[0])) report(note);
    const hierarchical = project.documents.some(d=>d.kind==="schematic"&&d.items.some(i=>i.kind==="sheetsymbol"));
    if (project.documents.filter(d=>d.kind==="schematic"&&d.items.length).length>1)
      report(hierarchical?"Only the selected sheet is exported. Export each child sheet too; sheet symbols name them as <sheet>.kicad_sch.":
        "Only the selected sheet is exported. Sheet hierarchy and cross-sheet connections require reconstruction.");
    // Power symbols are numbered across the project's sheets, once per placement: KiCad reads a #PWR
    // reference repeated anywhere in the hierarchy as an annotation error.
    const power = hierarchy?.power || {count:0};
    const inView = (def,part,unit,pin) => {
      if ((A.unitCount(def) || 1) > 1 && pin.part > 0 && pin.part !== unit) return false;
      const pm = A.itemDisplayMode(pin);
      return !(A.displayModesOf(def.symbol).length > 1 && pm != null && pm !== A.partDisplayMode(part));
    };
    const extents = A.docBounds(doc,defs), positions = [extents.slice(0,2),extents.slice(2)];
    for (const part of doc.items.filter(i=>i.kind==="part")) {
      positions.push([part.x,part.y]);
      if (part.refAt) positions.push(A.world(part.refAt,part));
      if (part.valueAt) positions.push(A.world(part.valueAt,part));
    }
    const box = A.bounds(positions), layout = globalThis.WaffleSchematicOutput?.page(doc,defs,"kicad");
    // A common whole-grid translation keeps negative SchDoc coordinates on the
    // page and preserves the grid phase of the source drawing.
    const offset = layout ? [-layout.left,-layout.top] : box.slice(0,2).map(v=>rounded(Math.ceil((16-v)/1.27)*1.27));
    const page = p => p.map((v,k)=>rounded(v+offset[k]));
    const width = Math.ceil(box[2]+offset[0]+30), height = Math.ceil(box[3]+offset[1]+25);
    const format = [["A4",297,210],["A3",420,297],["A2",594,420],["A1",841,594],["A0",1189,841]].find(([,w,h])=>w>=width && h>=height);
    let paper;
    if (layout) {
      const {width:w,height:h} = layout;
      /** @type {Array<[string, number, number]>} */
      const standards = [["A5",210,148],["A4",297,210],["A3",420,297],["A2",594,420],["A1",841,594],["A0",1189,841],
        ["A",279.4,215.9],["B",431.8,279.4],["C",558.8,431.8],["D",863.6,558.8],["E",1117.6,863.6],["USLegal",355.6,215.9]];
      const named = !layout.infinite && standards.find(([,a,b]) => Math.abs(a-Math.max(w,h))<.001 && Math.abs(b-Math.min(w,h))<.001);
      paper = named ? q(named[0]) + (w<h ? " portrait" : "") : '"User" '+w+' '+h;
      report(layout.note);
    } else {
      paper = format ? q(format[0]) : '"User" '+Math.min(3048,width)+' '+Math.min(3048,height);
      if (width>3048||height>3048) report("The drawing extends beyond KiCad’s maximum custom paper size. Its full geometry is exported.");
    }
    // Records of an object read from KiCad derive their UUIDs from its UUID (kicad-records.js keyOf).
    const root = KR.sheetUuid(doc), stamp = key=>KR.uuid(KR.keyUuid(key)||KR.uid(KR.sourceKey(key)?key:doc.id+"\u001f"+key)), repeated = KR.repeatedSources(doc);
    const self = i=>KR.sourceUuid(i,repeated) ? KR.uuid(i.kicadSourceId) : stamp(i.id);
    const baseName = observer?.fileStem?.(doc) || KR.nameFor(doc.name,""), labels = new Set(), anchors = new Map(), joints = new Map(), degree = new Map(), pinsAt = new Map();
    // A part on a sheet placed more than once carries each placement's designator (multichannel.js).
    const paths = hierarchy?.paths || ["/"+root];
    const instances = (ref,unit,part,refs) => "(instances (project "+q(hierarchy?.name || baseName)+" "+
      paths.map((path,k)=>"(path "+q(path)+" (reference "+q(refs?.[k]||(part&&hierarchy?.instances?.[k]?.designator?.(part))||ref)+") (unit "+unit+"))").join(" ")+"))";
    const tagsOf = (type,name)=>shared.connections.tags(doc.id,type,name,report), tagOf = globalThis.WaffleHierarchy.sourceType;
    const anchor = p=>{anchors.set(point(p),p);return p;};
    const addLabel=(name,p,uuid,angle=0,tag=name&&tagsOf("label",name)[0])=>{
      if (!name) return;
      const key=JSON.stringify([point(p),name]);
      if(labels.has(key))return;
      labels.add(key);anchor(p);
      // A wire's net name is one label where it starts, whichever wire there writes it: its UUID follows
      // from the sheet, the place and the name, so a sheet read back writes the same.
      const {kind,text}=tag;
      objects.push("("+kind+" "+q(text)+(kind==="label"?" ":" (shape passive) ")+pos(p,angle)+" "+effects(1.27,kind==="label"?"left bottom":"left")+" "+(uuid||KR.uuid(KR.uid(root+"\u001f"+key)))+")");counts.labels++;
    };
    // A wire's or label's net class directive (import-kicad.js netClassDirectives) is a KiCad netclass_flag
    // where it connects: on a label at the label, on a wire at the middle of its first segment. They are
    // written in text order after the wires, so the order a sheet read back lists its items does not matter.
    const flags=[],classFlag=(i,p)=>{
      if(!i.netClass||!p)return;
      flags.push("(netclass_flag \"\" (length 2.54) (shape round) "+pos(p,0)+" "+effects(1.27,"left bottom")+" "+stamp(KR.keyOf(i,repeated)+"/netclass")+
        " (property \"Netclass\" "+q(i.netClass)+" (at "+point([p[0],p[1]-2.54])+" 0) "+effects(1.27,"left")+"))");
    };
    const linked=new Map(),names=new Set(),bases=new Map();
    for(const board of project.documents.filter(d=>d.kind==="pcb"))
      for(const i of board.items.filter(i=>i.kind==="part"&&i.link)){
        const bd=defs.get(i.def);
        linked.set(i.link,linked.has(i.link)?null:(A.placedFootprint(defs,i,board)?.name||i.footprintName));
      }
    const refs=new Set();
    // KiCad has no compile mask: what one covers is written as WaffleSchObjects.maskedExport plans it,
    // so KiCad compiles the nets Waffle does. A part with no live unit is also left off the BOM, board and simulation.
    const mask=shared.masks.of(doc),masked=mask.ids;
    const buses=doc.items.filter(i=>i.kind==="bus"&&!masked.has(i.id));
    const drawn=g=>{
      if(g.kind==="label")objects.push("(text "+q(g.text)+" "+pos(page([g.x,g.y]),0)+" "+effects(1.27,"left bottom")+" "+stamp(g.id)+")");
      else objects.push("(polyline "+pts(g.points.map(page))+" "+KR.stroke(0,g.dash?"dash":"default",{precision:4})+" "+stamp(g.id)+")");
      counts.graphics++;
    };
    for (const i of observer ? observer.items(doc,doc.items,() => objects.length) : doc.items) {
      const art=observer?.notebook?.(doc,i);
      if(art?.type==="child"){
        observer.observed(doc,i,i.kind,art.represented?"approximated":"dropped",art.represented?art.reason:"The owner has no drawable image.");continue;
      }
      if(art || i.kind==="image"&&i.asset){
        const box=art?.box||[i.x,i.y,i.x+i.w,i.y+i.h];
        if(art?.type==="image"){
          const center=page([(box[0]+box[2])/2,(box[1]+box[3])/2]);
          const bytes=Uint8Array.from(atob(art.data),c=>c.charCodeAt(0));
          const density=globalThis.WaffleSexpr?.pngInfo(bytes)?.ppi||300;
          const size=(box[2]-box[0])*density/(25.4*art.width);
          objects.push("(image (at "+point(center)+") (scale "+size.toFixed(9)+") "+stamp(i.id)+" (data "+
            art.data.match(/.{1,76}/g).map(q).join("\n    ")+"))");
          report("The notebook object is flattened into a static PNG.");
        }else{
          objects.push("(text "+q(art?.text||i.alt||i.caption||i.name||"Image")+" "+pos(page(box.slice(0,2)),0)+" "+effects(1.27,"left top")+" "+stamp(i.id)+")");
          report(art?.reason||"Image pixels unavailable. The text identifies the source.");
        }
        counts.graphics++;continue;
      }
      const plan=mask.plan(i);
      if(plan&&(plan.as==="drawn"||plan.as==="dropped")){
        plan.items?.forEach(drawn);
        // The observer gives a row only to what items() yields while it is written; a wire is written in
        // the deferred pass and a dropped object not at all, so their rows are recorded here.
        if(plan.as==="dropped"||i.kind==="wire")observer?.observed(doc,i,i.kind,plan.as==="dropped"?"dropped":"approximated",plan.reason);
        else report(plan.reason);
      }else if(i.kind==="wire"){
        const vertices=A.wireVertices(i.points).map(p=>anchor(page(p))),k=vertices.findIndex((p,n)=>n&&!same(p,vertices[n-1]));
        if(i.net && i.points.length)addLabel(i.net,page(i.points[0]));
        if(k>0)classFlag(i,vertices[k-1].map((v,d)=>rounded((v+vertices[k][d])/2)));
      }else if(i.kind==="junction"){
        const p=anchor(page([i.x,i.y]));joints.set(point(p),{p,id:i.id,item:i});
      }else if(tagOf(i)==="label"||tagOf(i)==="power"&&tagsOf("power",i.text)[0].kind==="label"){
        if(tagOf(i)==="power")report("KiCad's power symbols join across the project, so a power port that joins only its own sheet was written as a net label.");
        if(i.autoName)report("Pin-based automatic net names export as literal net labels. Review the net names in repeated channels.");
        const angle=positiveAngle(-(i.angle||0));
        addLabel(i.text,page([i.x,i.y]),self(i),Math.round(angle/90)*90%360);
        classFlag(i,page([i.x,i.y]));
        if(angle%90)report("Net-label text rotations were rounded to the nearest KiCad cardinal angle.");
      }else if(i.kind==="label"){
        objects.push("(text "+q(i.text)+" "+pos(page([i.x,i.y]),observer?.precision?.angle(i) ?? globalThis.WaffleTranslatorPrecision?.angle(i.angle) ?? positiveAngle(-(i.angle||0)))+" "+effects(i.size||1.6,"left bottom")+" "+self(i)+")");counts.graphics++;
      }else if(i.kind==="graphic"){
        const ps=i.points.map(page);
        if((i.closed||i.fill)&&!same(ps[0],ps.at(-1)))ps.push(ps[0]);
        objects.push("(polyline "+pts(ps)+" "+stroke(i.width)+" "+self(i)+")");counts.graphics++;
        if(i.fill)report("Sheet-level filled paths are exported as editable outlines.");
      }else if(i.kind==="part"){
        const def=defs.get(i.def);
        if(!def?.symbol){report("Components with missing symbol geometry were omitted.");continue;}
        const angle=positiveAngle(i.angle||0),cardinal=angle%90===0?angle:0,bake=angle-cardinal;
        if(bake)report("Non-cardinal placements use orientation-specific embedded symbols to preserve their electrical endpoints.");
        const unit=(A.unitCount(def)||1)>1?(A.unitOf(i)||1):1;if(refs.has(i.ref+"\u0000"+unit)||!i.ref||i.ref.includes("?"))report("Duplicate or unannotated references require annotation or unit assignment in KiCad.");
        refs.add(i.ref+"\u0000"+unit);
        // Every unit of a part with masked units shares one symbol without their pins; a part with no live
        // unit is also kept off the BOM, board and simulation.
        const origin=page([i.x,i.y]),symbolDef=mask.partDef(i,def),off=mask.offBoard(i);
        if(plan)report(plan.reason+(off?" KiCad leaves it off the BOM, board and simulation.":""));
        // KiCad mirrors a symbol about its Y axis, (mirror y) at the angle Waffle turns it (import-kicad.js
        // reads it so); a mirrored part at a non-cardinal angle keeps the mirror in its embedded symbol.
        const flip=!!i.mirror&&!bake;
        const local=p=>{const r=A.rotate(i.mirror&&!flip?[-p[0],p[1]]:p,bake);return [rounded(r[0]),rounded(-r[1])];};
        for(const pin of A.pins(i,symbolDef,"schematic"))if(pin.number){const p=page(pin.at);anchor(p);pinsAt.set(point(p),(pinsAt.get(point(p))||0)+1);}
        const pinPoints=symbolDef.symbol.pins.map(pin=>{
          const p=page(A.world([pin.x,pin.y],flip?{...i,mirror:false}:i));
          const r=A.rotate([p[0]-origin[0],p[1]-origin[1]],-cardinal);
          return [rounded(r[0]),rounded(-r[1])];
        });
        // A hidden power_in pin that is not on the net KiCad would join it to is written as passive, with a label
        // for the net Waffle joins it to by itself.
        const passive=new Set();
        for(const [j,p] of symbolDef.symbol.pins.entries())if(p.hidden&&p.number&&inView(def,i,unit,p)){
          const {named,tag}=shared.connections.hiddenPin(doc.id,i,p,report);
          if(!named&&KR.wafflePinElectricalToKiCad(p)==="power_in")passive.add(j);
          if(tag)addLabel(tag.text,page(A.world([p.x,p.y],i)),undefined,0,tag);
        }
        if(passive.size)report("Hidden power pins not on the net named after the pin were written as KiCad passive pins, so KiCad does not join them to that global net.");
        const multiMode=A.displayModesOf(def.symbol).length>1,partMode=multiMode?A.partDisplayMode(i):0,forcedMode=partMode>=2?partMode:null;
        if(forcedMode!=null)report("The KiCad format written has at most 2 symbol body styles (Normal and De Morgan); display mode "+(forcedMode+1)+" was exported as a mode-specific embedded library symbol.");
        const key=JSON.stringify([symbolDef.id,bake,pinPoints,!!i.mirror&&!flip,...(forcedMode!=null?["mode",forcedMode]:[]),...(passive.size?[[...passive]]:[])]);
        let entry=entries.get(key);
        if(!entry){
          // The definition's own name, numbered when another variant on this sheet has it: a sheet read
          // back writes the same names (a hash of the definition's id grew a suffix on every round trip).
          // A variant drawn the same as one already written is that one: read back, its parts share a definition.
          // A numbered variant is placed as KiCad places an edited copy of a library symbol: (lib_name "<entry>")
          // (lib_id "Waffle:<name>"), so read back it keeps the definition's name.
          const base=symbolName(def.name||"Symbol"),draw=name=>makeLibrary(symbolDef,name,local,pinPoints,report,passive,forcedMode,name===base?undefined:name);
          entry=[...names].find(n=>(n===base||n.startsWith(base+"_"))&&lib.get(n)===draw(n));
          if(!entry){entry=base;for(let n=2;names.has(entry);n++)entry=base+"_"+n;names.add(entry);lib.set(entry,draw(entry));}
          entries.set(key,entry);bases.set(entry,base);
        }
        const bounds=A.bounds(A.itemPoints(i,def,"schematic"))||[i.x,i.y,i.x,i.y],vertical=angle%180===90;
        const fallback=(j)=>vertical?[bounds[2]+.9,i.y+(j?1.65:-.4)]:[(bounds[0]+bounds[2])/2,bounds[1]-2.75+(j?1.85:0)];
        const textAt=(off,j)=>page(off?A.world(off,i):fallback(j));
        // A symbol read from KiCad keeps its own Footprint field, as Waffle's netlist and BOM read it, even where
        // the source board places another footprint; other parts name the footprint their linked board embeds.
        const kicadOwn=!i.footprintName&&!def.footprint&&/\.kicad_sch$/i.test(def.sourceName||"")&&def.footprintName;
        const footprint=kicadOwn||linked.get(i.link)||i.footprintName||A.resolveFootprint(def,i)?.name||def.footprint?.name||def.footprintName||"";
        if(footprint)report("Assigned footprints use the Waffle library nickname. Linked exported boards embed their footprints. Adding fresh footprints in KiCad requires a matching footprint library or reassignment.");
        // The part's own fields and those its definition gives every part.
        const propAngle=cardinal%180,named=new Set(Object.keys(i.parameters||{}).map(k=>k.toUpperCase()));
        const own={...Object.fromEntries(Object.entries(def.parameters||{}).filter(([k])=>!named.has(k.toUpperCase()))),...i.parameters};
        const fields=[property("Reference",i.ref,textAt(i.refAt,0),propAngle,1.72,i.showRef===false,i.refAt||vertical?"left":""),
          property("Value",i.value,textAt(i.valueAt,1),propAngle,1.45,i.showValue===false,i.valueAt||vertical?"left":""),
          property("Footprint",footprint?KR.footprintId(footprint):"",origin,0,1.27,true),property("Datasheet",own.DATASHEET||datasheet(def),origin,0,1.27,true),
          // KiCad 7 leaves a symbol out of simulation with Sim.Enable 0; KiCad 8 and later read it as exclude_from_sim.
          ...(off?[property("Sim.Enable","0",origin,0,1.27,true)]:[]),
          // The part's own fields (manufacturer, supplier, description ...), hidden, as the importer reads them.
          ...Object.entries(own).filter(([k,v])=>typeof v==="string"&&v&&!/^(reference|value|footprint|datasheet|sim\.enable)$/i.test(k)).map(([k,v])=>property(k,v,origin,0,1.27,true))];
        const uuid=KR.symbolUuid(doc,i,repeated),ik=KR.keyOf(i,repeated);
        const pinIds=symbolDef.symbol.pins.flatMap((p,j)=>p.number&&inView(def,i,unit,p)?["(pin "+q(p.number)+" "+stamp(ik+"/pin/"+p.number+"/"+j)+")"]:[]);
        objects.push(["(symbol "+(bases.get(entry)===entry?"":"(lib_name "+q(entry)+") ")+"(lib_id "+q("Waffle:"+bases.get(entry))+") "+pos(origin,positiveAngle(flip?cardinal:-cardinal))+(flip?" (mirror y)":"")+" (unit "+unit+")"+(multiMode&&partMode===1?" (convert 2)":"")+" (in_bom "+(off||A.partParameters.notInBOM(i,def)?"no":"yes")+") (on_board "+(off?"no":"yes")+")"+(A.partParameters.isDnp(i,def)?" (dnp yes)":"")+" (uuid "+uuid+")",
          ...fields,...pinIds,instances(i.ref,unit,i)+")"].join("\n    "));
        counts.symbols++;counts.pins+=pinIds.length;
      }else if(tagOf(i)==="power"){
        const [{text}]=tagsOf("power",i.text),style=powerStyle(i),base=symbolName(text)+"_"+style;
        // Two names that spell the same entry ("+5V A" and "+5V_A") are two symbols: the symbol's pin names the net.
        let entry=base,art=powerLibrary(entry,text,style);
        for(let n=2;lib.has("power/"+entry)&&lib.get("power/"+entry)!==art;n++)art=powerLibrary(entry=base+"_"+n,text,style);
        lib.set("power/"+entry,art);
        const p=anchor(page([i.x,i.y])),refs=paths.map(()=>"#PWR"+String(++power.count).padStart(3,"0")),ref=refs[0];
        const angle=positiveAngle((powerDirection(i)-(DOWN_STYLES.has(style)?3:1))*90);
        objects.push(["(symbol (lib_id "+q("Atrium_Power:"+entry)+") "+pos(p,angle)+" (unit 1) (in_bom no) (on_board no) "+self(i),
          property("Reference",ref,p,0,1.27,true),property("Value",text,p,0,1.27,(i.kind==="power"?i:i.schPaint).showName===false),
          "(pin \"1\" "+stamp(KR.keyOf(i,repeated)+"/pin")+")",instances(ref,1,null,refs)+")"].join("\n    "));
        counts.labels++;
      }else if(tagOf(i)==="port"||tagOf(i)==="offsheet"){
        const end=connector(i,buses),p=anchor(page(end.at)),turn=positiveAngle(-end.angle),angle=Math.round(turn/90)*90%360;
        const shape=labelShape(i.io);
        if(A.isOffsheet(i)&&shape==="passive"&&i.io!=null&&i.io!=="unspecified")report("Unknown off-sheet connector direction was written as a passive KiCad global label.");
        if(turn%90)report("Connector rotation was rounded to the nearest KiCad cardinal angle.");
        for(const [n,{kind,text}] of tagsOf(tagOf(i),i.text).entries())
          objects.push("("+kind+" "+q(text)+(kind==="label"?" ":" (shape "+shape+") ")+pos(p,angle)+" "+effects(1.27,angle===180||angle===270?"right":"left")+" "+(n?stamp(KR.keyOf(i,repeated)+"/"+kind):self(i))+")");
        classFlag(i,p);
        counts.labels++;
      }else if(i.kind==="sheetsymbol"){
        const at=page([i.x,i.y]),child=A.childSheet(project,doc,i);
        const stem=child?observer?.fileStem?.(child)||KR.nameFor(child.name,""):String(i.file||"sheet").replace(/\.[^.]*$/,"");
        let file=child&&hierarchy?.files.get(child.id)||stem+".kicad_sch";
        // A symbol that opens no sheet in Waffle must not open one of the same name in KiCad.
        if(!child&&hierarchy){
          const taken=new Set([...hierarchy.files.values()].map(f=>f.toLowerCase()));
          for(let n=2;taken.has(file.toLowerCase());n++)file=stem+"-"+n+".kicad_sch";
          report("Sheet symbol "+(i.name||i.file||"without a name")+" opens no sheet in the project, so KiCad finds no file for it.");
        }
        // A masked sheet symbol keeps its child sheet; its entries are drawn and do not connect.
        if(plan){plan.items.forEach(drawn);report(plan.reason);}
        // KiCad moves a sheet pin beyond the sheet's edge onto its corner, where pins would join: the sheet grows to hold them.
        const ends=(plan?[]:i.entries||[]).map(e=>page(WaffleSchObjects.entryPoint(i,e)));
        const size=[i.w,i.h].map((v,k)=>rounded(Math.max(v,...ends.map(p=>p[k]-at[k]+(p[k]-at[k]>v+.0001?1.27:0)))));
        if(size[0]>i.w&&i.entries.some(e=>e.side==="right")||size[1]>i.h&&i.entries.some(e=>e.side==="bottom"))
          report("Sheet symbol "+(i.name||"without a name")+" has entries beyond its edge. Check its sheet pins in KiCad.");
        const pins=(plan?[]:i.entries||[]).map((e,j)=>{
          const pt=anchor(ends[j]),own=shared.connections.entryLabel(doc.id,e);
          if(own)addLabel(own.text,pt,undefined,0,own);
          const angle={left:180,right:0,top:90,bottom:270}[e.side]??180;
          return "(pin "+q(e.name)+" "+labelShape(e.io)+" "+pos(pt,angle)+" "+effects(1.27,e.side==="right"?"right":"left")+" "+stamp(KR.keyOf(i,repeated)+"/entry/"+e.name+"/"+j)+")";
        });
        if(/^\s*repeat\s*\(/i.test(i.name||"")||i.repeat)report("Repeated (multi-channel) sheet symbols export as one sheet instance.");
        const paths=hierarchy?.children.get(i.id);
        const placed=paths ? ["(instances (project "+q(hierarchy.name)+" "+paths.map(x=>"(path "+q(x.path)+" (page "+q(String(x.page))+"))").join(" ")+"))"] : [];
        objects.push(["(sheet "+"(at "+point(at)+") (size "+size.join(" ")+") (fields_autoplaced) "+stroke(0.1524)+" (fill (color 0 0 0 0.0000)) "+KR.uuid(KR.sheetSymbolUuid(doc,i,repeated)),
          "(property \"Sheetname\" "+q(i.name||"Sheet")+" (at "+point([at[0],at[1]-0.7])+" 0) "+effects(1.27,"left bottom")+")",
          "(property \"Sheetfile\" "+q(file)+" (at "+point([at[0],at[1]+size[1]+0.6])+" 0) "+effects(1.27,"left top")+")",...pins,...placed,")"].join("\n    "));
        counts.graphics++;
      }else if(i.kind==="bus"){
        objects.push("(bus "+pts(i.points.map(page))+" "+stroke(0)+" "+self(i)+")");counts.wires++;
      }else if(i.kind==="busentry"){
        const a=page([i.x,i.y]),b=page(WaffleSchObjects.busEntryEnd(i));anchor(a);
        objects.push("(bus_entry (at "+point(a)+") (size "+point([b[0]-a[0],b[1]-a[1]])+") "+stroke(0)+" "+self(i)+")");counts.graphics++;
      }else if(i.kind==="noerc"){
        objects.push("(no_connect (at "+point(anchor(page([i.x,i.y])))+") "+self(i)+")");counts.graphics++;
      }else if(i.kind==="textframe" && i.math===true){
        const value=globalThis.WaffleMath?.layout(i.text,{display:true}).plain || i.text;
        objects.push("(text "+q(value)+" (at "+point(page([i.x,i.y]))+" 0) "+effects(i.size||3.5,"left top")+" "+stamp(i.id)+")");
        counts.graphics++;report("Equation "+i.id+" was converted to static text.");
      }else if(i.kind==="textframe"){
        if (i.role==="frame") report("Named frame written as an editable graphical text box.");
        let frameText = i.text;
        if (i.calculation && notebookValues) {
          const projected = notebookValues.staticOutput(notebookValues.read(i),evaluations.get(i.id),"KiCad");
          frameText = projected.text; fidelity.push(projected.fidelity); report(projected.message);
        }
        const rich=i.richText || i.math || i.widget || i.sticky || i.callout;
        const note=rich && !i.calculation && globalThis.WaffleNotebook?.describe(project,doc,i);
        if(rich)report(note?"Notebook content was exported as a static text box with its current field values.":"Notebook content used its plain-text projection because its field reader was unavailable.");
        objects.push("(text_box "+q(note?.text ?? frameText)+" (at "+point(page([i.x,i.y]))+" 0) (size "+rounded(i.w)+" "+rounded(i.h)+") "+stroke(0)+
          " (fill (type "+(i.note?"background":"none")+")) "+effects(i.size||1.27,"left top")+" "+stamp(i.id)+")");counts.graphics++;
      }else if(i.kind==="image"){
        report("Embedded images are not exported. Place them again in KiCad.");
      }else report("Unsupported sheet item "+i.kind+" omitted.");
    }
    // KiCad requires explicit wire endpoints at T connections. Split at source
    // electrical anchors only, so an unmarked wire crossing stays separate.
    const rows=new Map(),cols=new Map();
    const add=(m,k,v)=>{if(!m.has(k))m.set(k,[]);m.get(k).push(v);};
    for(const p of anchors.values()){add(rows,p[1],p);add(cols,p[0],p);}
    const edges=new Set();
    function neighbor(p,k){const key=point(p);if(!degree.has(key))degree.set(key,new Set());degree.get(key).add(k);}
    const wires=doc.items.filter(i=>i.kind==="wire"&&!masked.has(i.id));
    for(const w of observer?observer.items(doc,wires,()=>objects.length,"wire"):wires){
      // The first piece of a wire read from KiCad keeps the wire's UUID; the others derive theirs from it.
      const P=A.wireVertices(w.points),source=KR.sourceUuid(w,repeated),wk=KR.keyOf(w,repeated);
      let first=!!source;
      for(let n=1;n<P.length;n++){
        const a=page(P[n-1]),b=page(P[n]);
        if(same(a,b))continue;
        const points=a[0]===b[0]?cols.get(a[0]):a[1]===b[1]?rows.get(a[1]):anchors.values();
        const dx=b[0]-a[0],dy=b[1]-a[1],order=p=>(p[0]-a[0])*dx+(p[1]-a[1])*dy;
        const line=[...points].filter(p=>order(p)>=0&&order(p)<=dx*dx+dy*dy&&A.nearSegment(p,a,b)<.00011).sort((l,r)=>order(l)-order(r));
        for(let j=1;j<line.length;j++){
          const p=line[j-1],r=line[j],pk=point(p),rk=point(r),edge=[pk,rk].sort().join("|");
          if(edges.has(edge))continue;
          edges.add(edge);neighbor(p,rk);neighbor(r,pk);
          objects.push("(wire "+pts([p,r])+" "+stroke(w.width)+" "+(first?KR.uuid(source):stamp(wk+"/wire/"+n+"/"+j))+")");counts.wires++;first=false;
        }
      }
    }
    // A bus joins another where it ends on it, and KiCad needs a junction there.
    const runs=buses.map(i=>i.points.map(page));
    for(const run of runs)for(const p of [run[0],run.at(-1)])
      if(!joints.has(point(p))&&runs.some(other=>other!==run&&!other.some(v=>same(v,p))&&onLine(p,other)))joints.set(point(p),{p,id:"junction/"+point(p)});
    for(const [key,neighbors] of degree)if(neighbors.size+(pinsAt.get(key)||0)>2&&!joints.has(key))joints.set(key,{p:anchors.get(key),id:"junction/"+key});
    for(const {p,id,item} of joints.values()){
      if(item)observer?.observed(doc,item,"junction","kept");
      objects.push("(junction (at "+point(p)+") (diameter 0) (color 0 0 0 0) "+(item?self(item):stamp(id))+")");counts.junctions++;
    }
    objects.push(...flags.sort());
    if(A.connectivity(doc,defs).nets.some(n=>n.conflict))report("A connected net has conflicting source labels. Resolve its name in KiCad.");
    counts.librarySymbols=lib.size;
    const content=["(kicad_sch (version 20230121) (generator waffle)","  (uuid "+root+")","  (paper "+paper+")","  (title_block (title "+q(doc.name)+"))",
      "  (lib_symbols",...[...lib.values()].map(s=>"    "+s),"  )",...objects.map(s=>"  "+s),'  (sheet_instances (path "/" (page "1")))',")",""].join("\n");
    return {name:baseName+".kicad_sch",content,diagnostics:[...diagnostics],counts,offset,...(layout ? {page:layout} : {}),...(fidelity.length ? {fidelity} : {})};
  }
  return {exportSheet, exportPlan};
})();
