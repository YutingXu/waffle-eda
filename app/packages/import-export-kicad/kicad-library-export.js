"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WaffleKiCadFootprint) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/import-export-kicad/kicad-footprint.js"); else if (typeof require === "function") require("../../packages/import-export-kicad/kicad-footprint.js"); }
if (!globalThis.WaffleSchAppearance && typeof require === "function") require("../schematic-authoring/sch-appearance.js");
if (!globalThis.WaffleSchCurves && typeof require === "function") require("../schematic-authoring/sch-curves.js");
// Native KiCad 8/9 library writers (.kicad_sym symbol libraries and .kicad_mod footprints)
// built on the shared bidirectional WaffleKiCadRecords codec.
//
//   WaffleKiCadLibraryExport.exportSymLib(input, options)    -> {name, content, counts, diagnostics}
//   WaffleKiCadLibraryExport.exportFootprint(def, options)   -> {name, content, pattern, counts, diagnostics}
//   WaffleKiCadLibraryExport.exportModLib(input, options)    -> {name, files, content?, bytes?, counts, diagnostics, patternMap, libraryName}
//
// `input` may be a Waffle project (exports all non-mirror library definitions carrying a
// symbol / footprint) or an array of Waffle library definitions.
globalThis.WaffleKiCadLibraryExport = (() => {
  const A = globalThis.Waffle, {footprintsOf, displayModesOf, itemDisplayMode} = A, primaryFootprintOf = def => A.resolveFootprint(def);
  const KR = globalThis.WaffleKiCadRecords, {writer, stacked, opening, notebook, model, rectangle, footprintModels, modelFolder, unused, sanitizeFileStem, inRange, okPt, heights} = globalThis.WaffleKiCadFootprint;
  const q = KR.q, r4 = KR.r4, uid = KR.uid;
  const point4 = KR.point4, pts = KR.pts;
  const at = KR.at, stroke = KR.stroke, fill = KR.fill, effects = KR.effects, property = KR.property;
  const symP = KR.symPointToKiCad, n360 = KR.n360;
  const safeName = KR.safeName, datasheetOf = KR.datasheetOf;

  const SYM_VERSION = "20231120";
  const MOD_VERSION = "20240108";
  const GENERATOR = "waffle";
  const GENERATOR_VERSION = "1.0";
  const ANGLED = {precision: 4};

  const extractDefs = (input, field, project = Array.isArray(input) ? null : input) => {
    const raw = Array.isArray(input) ? input : (input?.library || []);
    if (field === "footprint") return raw.filter(d => d && !d.mirrorOf && footprintsOf(d).length > 0).map(A.pcbMirror.libraryDrawings(project));
    return raw.filter(d => d && !d.mirrorOf && d[field]);
  };
  const finOr = (v, fallback) => Number.isFinite(v) ? v : fallback;
  const nonNegOr = (v, fallback) => inRange(v) && v >= 0 ? v : fallback;
  const posOr = (v, fallback) => inRange(v) && v > 0 ? v : fallback;
  const samePt = (a, b, eps = 1e-4) => Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;
  const sanitizeToken = (s, fallback) => {
    const cleaned = String(s ?? "").replace(/[\x00-\x1f:\\/"<>]/g, "_").trim();
    return cleaned || fallback;
  };

  // A name drawn with a bar over it (sch-appearance.js negation, or combining overlines) in KiCad's markup.
  function overbars(name) {
    const {text, bars} = WaffleSchAppearance.negation(String(name).replace(/(.)\u0305/gu, "$1\\"));
    if (!bars) return text;
    return [...text].map((c, i) => (bars.includes(i) && !bars.includes(i - 1) ? "~{" : "") + c + (bars.includes(i) && !bars.includes(i + 1) ? "}" : "")).join("");
  }
  // KiCad joins a pin to the pads of its own number. A part whose pin map (model.js) joins them otherwise
  // is written with each pad numbered after its pin.
  function numbered(def, fp, isPrimary, note) {
    const part = {...def, footprint: fp, pinMap: isPrimary ? def?.pinMap : null}, map = fp.pinMap || part.pinMap;
    if (!map || typeof map !== "object") return fp;
    const pins = new Set((def.symbol?.pins || []).map(p => String(p.number ?? ""))), number = pad => {
      const own = String(pad ?? ""), pin = A.pinForPad(part, own);
      return pin ?? (pins.has(own) ? "" : own);
    };
    const pads = (fp.pads || []).map(p => ({...p, number: number(p.number)}));
    if (pads.every((p, i) => p.number === String(fp.pads[i].number ?? ""))) return fp;
    note?.("Pads are numbered after the symbol pins they belong to, because KiCad joins pins and pads by number.");
    const joined = [...pins].flatMap(pin => A.padsForPin(part, pin));
    if (new Set(joined).size < joined.length) note?.("KiCad has one pin for each pad: where several pins share a pad, only the first is joined to it.");
    const ties = Array.isArray(fp.netTieGroups || def.netTieGroups) && {netTieGroups: (fp.netTieGroups || def.netTieGroups).map(list => list.map(number))};
    return {...fp, pads, ...ties};
  }

  // Canonical deduplication for footprints so identical footprints share one .kicad_mod
  // and distinct footprints sharing a name get deterministic disambiguated names.
  function stripNoise(obj) {
    if (typeof obj === "number") return Number.isFinite(obj) ? r4(obj) : obj;
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map(stripNoise);
    const out = {};
    for (const k of Object.keys(obj).sort()) {
      if (k === "net" || k === "sourceDrillTool" || k === "sourceRecord" || k === "shapeRecord" || k === "sourceTextBox") continue;
      let v = obj[k];
      if (k === "angle" && typeof v === "number") v = n360(v);
      out[k] = stripNoise(v);
    }
    return out;
  }
  function canonicalFootprintSig(def, fp, content) {
    const primaryFp = primaryFootprintOf(def);
    const isPrimary = !primaryFp || fp === primaryFp;
    const {models} = footprintModels(def, fp, isPrimary);
    return JSON.stringify([
      (numbered(def, fp, isPrimary).pads || []).map(p => JSON.stringify(stripNoise(p))).sort(),
      (fp.shapes || []).map(s => JSON.stringify(stripNoise(s))).sort(),
      models.map(({asset, ...m}) => JSON.stringify([stripNoise(m), content(asset)])).sort(),
      Array.isArray(fp.bodies3d) && fp.bodies3d.length ? fp.bodies3d.map(b => JSON.stringify(stripNoise(b))).sort() : null
    ]);
  }
  function deduplicateFootprints(defs, report) {
    const byBase = new Map(), used = new Set(), entries = [], defToPattern = new Map(), contents = new Map();
    // Which of the models met so far a footprint holds: the files themselves stay out of its signature.
    const content = asset => {
      const key = asset?.stepText || asset?.zlib || asset?.sha256 || asset?.model?.sha256;
      if (key && !contents.has(key)) contents.set(key, contents.size + 1);
      return contents.get(key) || 0;
    };
    for (const [idx, def] of defs.entries()) {
      const fps = footprintsOf(def);
      if (!fps.length) continue;
      const primaryFp = primaryFootprintOf(def);
      const mapKey = def.id || def;
      let firstPattern = null;
      for (let fi = 0; fi < fps.length; fi++) {
        const fp = fps[fi];
        const isPrimary = primaryFp ? (fp === primaryFp || (!!fp.name && !!primaryFp.name && String(fp.name).trim().toUpperCase() === String(primaryFp.name).trim().toUpperCase())) : fi === 0;
        const base = sanitizeFileStem(fp.name || def.name || ("Footprint_" + (idx + 1) + (fi ? "_" + (fi + 1) : "")), "Footprint_" + (idx + 1));
        const baseKey = base.toLowerCase();
        const sig = canonicalFootprintSig(def, fp, content);
        const group = byBase.get(baseKey);
        const hit = group?.find(x => x.sig === sig);
        if (hit) {
          if (firstPattern == null) firstPattern = hit.pattern;
          if (isPrimary) defToPattern.set(mapKey, hit.pattern);
          continue;
        }
        if (base !== String(fp.name || def.name || base).trim()) report?.("Characters KiCad does not take in a name were replaced.", base);
        const pattern = unused(base, used);
        if (pattern !== base) report?.("Different footprints with the same name were given a number each.", pattern);
        const rec = {def, fp, pattern, sig};
        entries.push(rec);
        if (firstPattern == null) firstPattern = pattern;
        if (isPrimary) defToPattern.set(mapKey, pattern);
        if (group) group.push(rec); else byBase.set(baseKey, [rec]);
      }
      if (!defToPattern.has(mapKey) && firstPattern != null) defToPattern.set(mapKey, firstPattern);
    }
    return {entries, defToPattern};
  }

  // ---------------------------------------------------------------- the units of a symbol
  // A symbol's units, pins and artwork, for a library and for the symbols a sheet embeds (kicad-schematic.js).
  // local: a point of the symbol in KiCad's frame; pinAt: the connection point of pin n there; mode: the one display
  // mode to write, past the two KiCad has; passive: the indices of power pins written as passive; note(text);
  // pinSeen(status, index, pin, reason) -> {lines, flags (how pin names and numbers show), pins, shapes}
  function symbolUnits(def, name, {local = symP, pinAt = n => local([def.symbol.pins[n].x, def.symbol.pins[n].y]), mode = null, passive, note, pinSeen = () => {}}) {
    const {shapes = [], pins = []} = def.symbol, units = A.unitCount(def) || 1, many = units > 1, two = mode == null && displayModesOf(def.symbol).length > 1;
    const sections = new Map(), count = {pins: 0, shapes: 0}, pinText = A.pinTextShown(def, pins), shown = [];
    // Unit 0 holds what every unit has, body style 0 what both styles have.
    const unitOf = o => many && o.part > 0 ? o.part : 0;
    const styleOf = o => { const m = itemDisplayMode(o); return mode != null ? m == null || m === mode ? 1 : null : !two ? m >= 2 ? null : 1 : m == null ? 0 : m < 2 ? m + 1 : null; };
    const put = (unit, style, line) => { const k = unit + "_" + style; if (!sections.has(k)) sections.set(k, []); sections.get(k).push(line); };
    const place = (p, o, style = styleOf(o)) => point4(p) + "|" + unitOf(o) + "|" + style, usable = (pin, n) => styleOf(pin) != null && !!String(pin.number ?? "") && okPt([pin.x, pin.y]) && okPt(pinAt(n));
    // The line from a pin to the body is KiCad's pin: the shortest end of an open path that starts there and runs
    // straight. Pins stacked at one point share it. A pin of both body styles whose lines differ is written in each.
    const ends = new Set(pins.flatMap((pin, n) => !pin.hidden && usable(pin, n) ? (styleOf(pin) ? [styleOf(pin)] : [0, 1, 2]).map(style => place(pinAt(n), pin, style)) : [])), leads = new Map(), cut = new Map();
    const curve = s => A.pathArc(s) || WaffleSchCurves.arc(s) || WaffleSchCurves.bezier(s);
    for (const s of shapes) {
      if (s.kind !== "path" || styleOf(s) == null || s.closed || s.fill || !(s.points?.length > 1) || !s.points.every(okPt) || curve(s)) continue;
      const path = s.points.map(local);
      for (const [end, next] of [[0, 1], [path.length - 1, path.length - 2]]) {
        const [a, b] = [path[end], path[next]], key = place(a, s), length = Math.hypot(b[0] - a[0], b[1] - a[1]), level = Math.abs(b[1] - a[1]) < 1e-4;
        if (!ends.has(key) || ends.has(place(b, s)) || samePt(a, b) || !level && Math.abs(b[0] - a[0]) >= 1e-4) continue;
        const angle = level ? (b[0] > a[0] ? 0 : 180) : b[1] > a[1] ? 90 : 270, best = leads.get(key);
        if (best && r4(best.length) === r4(length) && best.angle === angle) best.drawn.push([s, end]); // each stacked pin's own
        else if (!best || length < best.length) leads.set(key, {drawn: [[s, end]], length, angle});
      }
    }
    for (const [n, pin] of pins.entries()) {
      const drop = (text, reason) => { if (text) note(text); pinSeen("dropped", n, pin, reason); };
      if (styleOf(pin) == null) { drop("", "KiCad supports at most 2 symbol body styles (Normal and De Morgan)."); continue; }
      if (!String(pin.number ?? "")) { drop("Unnumbered electrical pins were omitted. Their source artwork remains visible.", "Unnumbered pin omitted from KiCad symbol."); continue; }
      if (!usable(pin, n)) { drop("Pins with non-finite or out-of-range coordinates were omitted.", "Pin coordinates are non-finite or out of range."); continue; }
      const p = pinAt(n), style = styleOf(pin), text = pinText.get(pin), size = v => posOr(v, 1.27), leadIn = style => pin.hidden ? null : leads.get(place(p, pin, style));
      const swap = String(pin.partSwapGroup ?? "").trim(), swapped = swap && swap !== "0" ? "Pin part-swap groups have no KiCad schematic counterpart and were omitted." : undefined;
      if (swapped) note(swapped);
      if (!pin.hidden) shown.push({name: pin.name ? text.name : null, number: text.number});
      for (const at of !style && !leadIn(0) && (leadIn(1) || leadIn(2)) ? [1, 2] : [style]) {
        const lead = leadIn(at);
        for (const [shape, end] of lead?.drawn || []) cut.set(shape, [...cut.get(shape) || [], end]);
        // An inversion bubble takes its width off the drawn line (Waffle.pinArt).
        const length = lead ? lead.drawn[0][0].pinArt && pin.length || lead.length : 0;
        const orientAngle = (() => {
          if (lead) return lead.angle;
          const dir = pin.orientation && A.PIN_DIR?.[pin.orientation];
          if (!dir) return 0;
          const a = local([pin.x, pin.y]), b = local([pin.x - dir[0], pin.y - dir[1]]);
          return n360(Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI / 90) * 90);
        })();
        const altDefs = Array.isArray(pin.kicadAlternates) && pin.kicadAlternates.length ? pin.kicadAlternates
          : Array.isArray(pin.alternates) ? pin.alternates.map(a => typeof a === "string" ? {name: a} : a) : [];
        const pinElec = passive?.has(n) ? "passive" : KR.wafflePinElectricalToKiCad(pin);
        const alts = altDefs.filter(a => a?.name).map(a => " (alternate " + q(overbars(a.name)) + " " +
          (Object.hasOwn(KR.PIN_ELECTRICAL_FROM_KICAD, a.electrical) ? a.electrical : pinElec) + " " +
          KR.kicadPinStyleToWaffle(a.style || "line") + ")").join("");
        put(many ? unitOf(pin) : 1, at, "(pin " + pinElec + " " + KR.wafflePinStyleToKiCad(pin) + " " + KR.at(p, orientAngle, ANGLED) +
          " (length " + r4(length) + ")" + (pin.hidden ? " hide" : "") + " (name " + q(pin.name ? overbars(pin.name) : "~") + " " + effects({size: size(pin.nameSize), hide: !!pin.name && !text.name, precision: 4}) +
          ") (number " + q(String(pin.number)) + " " + effects({size: size(pin.numberSize), hide: !text.number, precision: 4}) + ")" + alts + ")");
      }
      count.pins++;
      pinSeen(swapped ? "approximated" : "kept", n, pin, swapped);
    }
    for (const s of shapes) {
      const style = styleOf(s);
      // KiCad draws a pin's name, its bubble and its clock wedge from the pin.
      if (style == null || A.isPinText(s) || s.pinArt && s.style === "body") continue;
      const add = line => { put(unitOf(s), style, line); count.shapes++; }, ink = " " + stroke(nonNegOr(s.width, 0), "default", {precision: 4}) + " " + fill(s.fill ? "background" : "none") + ")";
      if (s.kind === "path") {
        if (!(s.points?.length > 1) || !s.points.every(okPt)) { note("Symbol paths with non-finite or invalid coordinates were omitted."); continue; }
        const bezier = WaffleSchCurves.bezier(s);
        if (bezier?.length % 3 === 1 && bezier.every(okPt)) {
          for (let k = 0; k + 3 < bezier.length; k += 3) add("(bezier " + pts(bezier.slice(k, k + 4).map(local), {precision: 4}) + ink);
          continue;
        }
        // The start, middle and end of the arc the path follows, footprint-style (model.js pathArc) or the symbol editor's.
        const pArc = A.pathArc(s), sArc = !pArc && WaffleSchCurves.arc(s), on = deg => [sArc.x + sArc.r * Math.cos(deg * Math.PI / 180), sArc.y + sArc.r * Math.sin(deg * Math.PI / 180)];
        const arc = pArc && Math.abs(A.arcSweep(pArc)) < 359.999 ? [s.points[0], A.arcPoint(pArc, pArc.start + A.arcSweep(pArc) / 2), s.points.at(-1)] :
          sArc && Math.abs(sArc.end - sArc.start) < 359.999 ? [sArc.start, (sArc.start + sArc.end) / 2, sArc.end].map(on) : null;
        if (arc?.every(okPt)) {
          const [from, mid, to] = arc.map(p => point4(local(p)));
          add("(arc (start " + from + ") (mid " + mid + ") (end " + to + ")" + ink);
          continue;
        }
        const path = s.points.map(local).filter((_, n) => !cut.get(s)?.includes(n)), rect = path.length > 1 && rectangle(path, s.closed || s.fill);
        if (path.length < 2) continue;
        if ((s.closed || s.fill) && !samePt(path[0], path.at(-1))) path.push(path[0]);
        add(rect ? "(rectangle (start " + point4([rect[0], rect[3]]) + ") (end " + point4([rect[2], rect[1]]) + ")" + ink : "(polyline " + pts(path, {precision: 4}) + ink);
      } else if (s.kind === "circle") {
        if (!okPt([s.x, s.y]) || !inRange(s.r) || !(s.r > 0)) { note("Symbol circles with non-finite or invalid geometry were omitted."); continue; }
        add("(circle (center " + point4(local([s.x, s.y])) + ") (radius " + r4(s.r) + ")" + ink);
      } else if (s.kind === "text" && s.text) {
        if (!okPt([s.x, s.y])) { note("Symbol text with non-finite or out-of-range coordinates was omitted."); continue; }
        // Anchored at its middle: a part's turn moves only such a text in KiCad as Waffle does, box and all.
        const size = posOr(s.size, 1.27), turn = finOr(s.angle, 0), [dx, dy] = A.rotate([0, -size * KR.textBaseline([])], turn), anchor = [s.x + dx, s.y + dy];
        const [p, along] = [anchor, [anchor[0] + 1, anchor[1]]].map(local), angle = n360(Math.round(Math.atan2(along[1] - p[1], along[0] - p[0]) * 180 / Math.PI - turn));
        add("(text " + q(s.text) + " " + at(p, angle * 10, ANGLED) + " " + effects({size, justify: s.align === "center" ? "" : s.align === "right" ? "right" : "left", precision: 4}) + ")");
      } else if (s.kind && s.kind !== "text") note("Unsupported symbol shape " + s.kind + " omitted.");
    }
    // An empty unit is still one of the part's.
    if (many) for (let u = 1; u <= units; u++) if (![...sections.keys()].some(k => k.startsWith(u + "_"))) sections.set(u + "_1", []);
    // KiCad shows or hides pin names, and pin numbers, for a whole symbol; a hidden pin shows neither. A pin without a name has none to hide.
    const named = shown.filter(p => p.name != null), mixed = list => new Set(list.map(Boolean)).size > 1;
    if (mixed(named.map(p => p.name)) || mixed(shown.map(p => p.number))) note("KiCad shows or hides pin names and numbers for a whole symbol. Symbols that hide only some of them show them all in KiCad.");
    const order = k => { const [u, m] = k.split("_"); return u * 10 + +m; };
    if (def.schDrawing?.pinFont || def.schDrawing?.pins?.some(t => A.PIN_TEXT_PAINT.some(k => t[k] != null))) note("The fonts and margins of pin names and numbers are not written to KiCad, which draws them in its own font.");
    const pnOff = Number.isFinite(def.symbol.pinNamesOffset) ? r4(def.symbol.pinNamesOffset) : null;
    return {...count, flags: [...(shown.length && !shown.some(p => p.number) ? ["(pin_numbers hide)"] : []),
      shown.length && !shown.some(p => p.name) ? "(pin_names (offset " + (pnOff ?? 0) + ") hide)" : "(pin_names (offset " + (pnOff ?? 0.508) + "))"],
      lines: [...sections].sort(([a], [b]) => order(a) - order(b)).flatMap(([k, body]) => ["(symbol " + q(name + "_" + k), ...body.map(line => "  " + line), ")"])};
  }

  // ---------------------------------------------------------------- .kicad_sym library writer
  function exportSymLib(input, options = {}) {
    const project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "symbol");
    if (!defs.length) throw Error("No schematic symbols are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const counts = {symbols: 0, pins: 0, shapes: 0, properties: 0};
    const libName = safeName(options.name || project?.name || "Library", "Library");
    const fpLibNick = options.footprintLibrary ?? null;

    let patternMap = options.patternMap || null;
    if (!patternMap) {
      const fpDefs = extractDefs(project || input, "footprint");
      if (fpDefs.length) patternMap = deduplicateFootprints(fpDefs).defToPattern;
    }

    const usedNames = new Set();
    const namedDefs = defs.map((def, idx) => {
      const base = sanitizeToken(def.name || def.libRef || ("Symbol_" + (idx + 1)), "Symbol_" + (idx + 1));
      if (base !== String(def.name || def.libRef || base).trim()) report("Characters KiCad does not take in a name were replaced.", base);
      const symName = unused(base, usedNames);
      if (symName !== base) report("Different symbols with the same name were given a number each.", symName);
      return {def, symName};
    });

    const symbolBlocks = [];
    for (const {def, symName} of namedDefs) {
      const {pins = [], shapes = []} = def.symbol, object = def.id || symName;
      const units = symbolUnits(def, symName, {note: report, pinSeen: onFeature && ((status, n, pin, reason) => onFeature("Pin", status, object + "/Pin[" + n + "] " + (pin.number ?? ""), reason))});
      if (displayModesOf(def.symbol).length > 2) report("KiCad supports at most 2 symbol body styles (Normal and De Morgan); additional display mode pins and shapes were omitted.");
      counts.pins += units.pins; counts.shapes += units.shapes;

      // Reference and value stand above and below the symbol.
      const drawn = list => list.filter(o => !(itemDisplayMode(o) >= 2)), [top, bottom] = heights(drawn(pins).filter(p => okPt([p.x, p.y])).map(p => p.y), drawn(shapes)) || [-2.54, 2.54];

      // Footprint property resolution.
      const primaryFp = primaryFootprintOf(def);
      const mappedFp = patternMap?.has(def.id || def) ? patternMap.get(def.id || def) : null;
      // The library a footprint came from keeps its name while the footprint has its own (import-kicad.js and
      // library-import-kicad.js source.entry / source.footprintRef); any other is in the library this project exports.
      const source = def.source?.footprint?.entry || (def.source?.kind === "kicad-footprint" ? def.source.entry : "") || def.source?.footprintRef || "", sourceEntry = !primaryFp || primaryFp === def.footprint ? source || "" : "";
      const fpName = mappedFp || sanitizeToken(primaryFp?.name || def.footprint?.name || def.footprintName, "");
      const kept = !fpLibNick && /^[^:]+:./.test(sourceEntry) && (!fpName || sourceEntry.endsWith(":" + fpName));
      const fpValue = kept ? sourceEntry : fpName && (fpLibNick || mappedFp) ? (fpLibNick || libName) + ":" + fpName : fpName;
      if (mappedFp && !fpLibNick && !kept) report("Symbols find their footprints in the library " + libName + ": add the exported footprint library to KiCad under that name.");

      const prefix = String(def.prefix || "U").replace(/[?\d]+$/, "").trim() || "U";
      const valStr = String(def.value || def.name || symName);
      const dsStr = datasheetOf(def) || "~";
      const descStr = String(def.description || "");

      const propLines = [
        property("Reference", prefix, [0, r4(2.54 - top)], 0, 1.27, false),
        property("Value", valStr, [0, r4(-bottom - 2.54)], 0, 1.27, false),
        property("Footprint", fpValue, [0, 0], 0, 1.27, true),
        property("Datasheet", dsStr, [0, 0], 0, 1.27, true),
        property("Description", descStr, [0, 0], 0, 1.27, true)
      ];
      const params = def.parameters || {};
      for (const [field, text] of KR.searchFields(params)) propLines.push(property(field, text, [0, 0], 0, 1.27, true));
      for (const [pk, pv] of Object.entries(params)) {
        if (!pk || pv == null || pv === "" || /^Datasheet$/i.test(pk) || Object.hasOwn(KR.SEARCH_NAMES, pk.toUpperCase())) continue;
        // KiCad reads these names, in any case, as its own fields.
        const own = {reference: prefix, value: valStr, footprint: fpValue, description: descStr}[pk.toLowerCase()];
        if (own != null || /^ki_/i.test(pk)) { if (String(pv) !== own) report("Parameters with the name of a KiCad field of its own were left out: " + pk + ".", symName); continue; }
        propLines.push(property(pk, String(pv), [0, 0], 0, 1.27, true));
      }
      counts.properties += propLines.length;

      const isGraphical = Waffle.componentKind(def) === "graphical";
      const headerFlags = [
        ...units.flags,
        "(exclude_from_sim " + (isGraphical ? "yes" : "no") + ")",
        "(in_bom " + (Waffle.partParameters.leftOutByKind(def) ? "no" : "yes") + ")",
        "(on_board " + (isGraphical ? "no" : "yes") + ")"
      ];

      symbolBlocks.push([
        "  (symbol " + q(symName),
        ...headerFlags.map(f => "    " + f),
        ...propLines.map(p => "    " + p),
        ...units.lines.map(line => "    " + line),
        "  )"
      ].join("\n"));
      counts.symbols++;
      onFeature?.("Library symbol", "kept", object);
    }

    const content = [
      "(kicad_symbol_lib",
      "  (version " + SYM_VERSION + ")",
      "  (generator " + q(GENERATOR) + ")",
      "  (generator_version " + q(GENERATOR_VERSION) + ")",
      ...symbolBlocks,
      ")",
      ""
    ].join("\n");

    return {
      name: libName + ".kicad_sym",
      content,
      counts,
      diagnostics: notes.list()
    };
  }

  // ---------------------------------------------------------------- .kicad_mod footprint library
  function exportFootprint(def, options = {}) {
    const primaryFp = primaryFootprintOf(def);
    const drawn = options.footprint || primaryFp;
    if (!drawn) throw Error("No PCB footprint is available to export.");
    const isPrimary = !primaryFp || drawn === primaryFp;
    const notes = notebook(), report = options.report || notes.add, onFeature = options.onFeature;
    const pattern = sanitizeFileStem(options.pattern || drawn.name || def?.name || "Footprint", "Footprint");
    const fp = numbered(def, drawn, isPrimary, text => report(text, pattern));
    const counts = {footprints: 1, pads: 0, shapes: 0, models: 0};
    const pads = fp.pads || [];
    const shapes = fp.shapes || [];
    const written = {pads: 0, graphics: 0, keepouts: 0};
    const shapeCounts = new Map();
    const shapeKey = body => { const c = (shapeCounts.get(body) || 0) + 1; shapeCounts.set(body, c); return "/fp/" + body + (c > 1 ? "#" + c : ""); };
    const target = {library: true, note: report, id: key => KR.uuid(uid(pattern + key)), shapeKey, counts: written, copper: ["*.Cu"], layer: raw => KR.waffleLayerToKiCad(raw)};
    const stacks = pads.some(pad => stacked(target, pad)), open = shapes.some(s => opening(s, target.layer(s.layer)) !== undefined);
    const high = [...pads, ...shapes].some(o => /^User\.\d\d$/.test(target.layer(o.layer)));
    const bareNpth = p => p.drill > 0 && p.plated === false && !p.plotLand && p.drill >= Math.min(p.w, p.h) - 1e-6;
    const zeroMargin = pads.some(p => !bareNpth(p) && (p.maskExpansion === 0 || p.pasteExpansion === 0) || p.clearance === 0 || p.zoneLayerConnections?.length > 0) || fp.clearance === 0;
    const knockouts = shapes.some(s => (s.kind === "text" || s.kind === "label") && s.inverted === true);
    target.modern = stacks || open || high || zeroMargin || knockouts;
    if (stacks) report("Footprints with a pad land of their own on each layer need KiCad 9 or later: only its format holds them.", pattern);
    if (high) report("Footprints with drawings on User.10 or above need KiCad 9 or later: only its format holds those layers.", pattern);
    if (open) report("Footprints with solder mask openings over their copper lines need KiCad 9 or later: only its format holds them.", pattern);
    // Reference and value stand above and below the footprint.
    const sized = pads.filter(p => okPt([p.x, p.y]) && inRange(p.w) && inRange(p.h) && p.w > 0 && p.h > 0), [top, bottom] = heights(sized.flatMap(p => [p.y - p.h / 2, p.y + p.h / 2]), shapes) || [-1.5, 1.5];

    const lines = [
      "(footprint " + q(pattern),
      "  (version " + (target.modern ? "20241229" : MOD_VERSION) + ")",
      "  (generator " + q(GENERATOR) + ")",
      "  (generator_version " + q(GENERATOR_VERSION) + ")",
      "  (layer \"F.Cu\")"
    ];
    const descr = fp.description || def.description;
    if (descr) lines.push("  (descr " + q(descr) + ")");
    if (def.parameters?.Keywords) lines.push("  (tags " + q(String(def.parameters.Keywords)) + ")");

    lines.push(
      "  " + property("Reference", "REF**", [0, r4(top - 1.2)], {layer: "F.SilkS", size: 1, thickness: 0.15, uuid: uid(pattern + "/prop/Reference")}),
      "  " + property("Value", pattern, [0, r4(bottom + 1.2)], {layer: "F.Fab", size: 1, thickness: 0.15, uuid: uid(pattern + "/prop/Value")}),
      "  " + property("Datasheet", datasheetOf(def), [0, 0], {layer: "F.Fab", size: 1, thickness: 0.15, hide: true, uuid: uid(pattern + "/prop/Datasheet")}),
      "  " + property("Description", def.description || "", [0, 0], {layer: "F.Fab", size: 1, thickness: 0.15, hide: true, uuid: uid(pattern + "/prop/Description")})
    );
    if (inRange(fp.clearance)) lines.push("  (clearance " + KR.n(fp.clearance) + ")");
    if (Number.isInteger(fp.zoneConnect) && fp.zoneConnect >= 0 && fp.zoneConnect <= 3) lines.push("  (zone_connect " + fp.zoneConnect + ")");
    const file = writer(target), frame = {ref: pattern, layer: "Top"};
    lines.push(...[...file.attributes(def, fp), ...file.netTies(def, fp)].map(row => "  " + row));
    shapes.forEach((s, i) => lines.push(...file.graphic(s, frame, "/shape/" + i).map(row => "  " + row)));
    for (const [i, pad] of pads.entries()) {
      const name = (def.id || pattern) + "/Pad[" + i + "]";
      if (pad.kind === "via") {
        report?.("Footprint-owned vias are not supported in .kicad_mod footprints and were omitted.");
        onFeature?.("Pad", "dropped", name, "Footprint-owned via omitted.");
        continue;
      }
      const rows = file.pad(pad, frame, [pad.x, pad.y], "/pad/" + i, undefined, Number.isInteger(pad.zoneConnect) ? pad.zoneConnect : undefined);
      lines.push(...rows.map(row => "  " + row));
      if (rows.length) onFeature?.("Pad", "kept", name + " " + (pad.number || ""));
      else onFeature?.("Pad", "dropped", name, "Pad could not be represented in KiCad.");
    }
    counts.pads = written.pads;
    counts.shapes = written.graphics;

    const {models, extruded, nameless, below} = footprintModels(def, fp, isPrimary);
    for (const [i, m] of models.entries()) {
      const file = m.asset && options.models?.(m);
      if (m.asset && !options.models) report("3D models held in the Waffle project are not part of a single .kicad_mod file, so KiCad cannot show them: " + m.file + ".", pattern);
      lines.push("  " + model(file ? {...m, file} : m));
      counts.models++;
      onFeature?.("3D model", m.asset && !file ? "approximated" : "kept", (def.id || pattern) + "/model" + (i ? "[" + i + "]" : ""), m.asset && !file ? "The footprint names the model, but its file is not exported." : undefined);
    }
    if (extruded > 0) {
      report("Non-STEP 3D body shapes have no KiCad .kicad_mod equivalent and were omitted.", pattern);
      for (let i = 0; i < extruded; i++) {
        onFeature?.("3D body", "dropped", (def.id || pattern) + "/body[" + i + "]", "Non-STEP 3D body shape has no KiCad .kicad_mod equivalent.");
      }
    }
    if (nameless > 0) report("STEP 3D bodies without a model filename were omitted.", pattern);
    if (below > 0) report("STEP 3D bodies on the other side of the board were omitted: their place depends on the board's thickness.", pattern);

    lines.push(")", "");
    onFeature?.("Library footprint", "kept", def.id || pattern);

    return {
      name: pattern + ".kicad_mod",
      pattern,
      content: lines.join("\n"),
      counts,
      diagnostics: notes.list()
    };
  }

  function exportModLib(input, options = {}) {
    const project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "footprint", project);
    if (!defs.length) throw Error("No PCB footprints are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const libName = safeName(options.name || project?.name || "Library", "Library");
    const {entries, defToPattern} = deduplicateFootprints(defs, report);
    const usePrettyDir = options.prettyDir ?? (entries.length > 1);
    const counts = {footprints: 0, pads: 0, shapes: 0, models: 0};
    const files = [], models = usePrettyDir ? modelFolder(libName, project, report) : null;

    for (const {def, fp, pattern} of entries) {
      const r = exportFootprint(def, {footprint: fp, pattern, report, onFeature, models: models?.place});
      const relPath = usePrettyDir ? libName + ".pretty/" + r.name : r.name;
      files.push({name: relPath, fileName: r.name, pattern: r.pattern, content: r.content, counts: r.counts});
      for (const k in counts) counts[k] += r.counts[k];
    }

    if (models) files.push(...models.files);

    const single = files.length === 1 && !usePrettyDir;
    const out = {
      name: single ? files[0].name : libName + ".pretty.zip",
      libraryName: libName,
      files,
      ...(single ? {content: files[0].content} : {}),
      counts,
      diagnostics: notes.list(),
      patternMap: defToPattern
    };
    if (!single && !options.looseFiles && globalThis.WaffleZip?.create) {
      out.bytes = globalThis.WaffleZip.create(files.map(f => ({name: f.name, data: f.bytes ?? f.content})));
    }
    return out;
  }

  return Object.freeze({
    exportSymLib, exportFootprint, exportModLib, symbolUnits
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadLibraryExport;
