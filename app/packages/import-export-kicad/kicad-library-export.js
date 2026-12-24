"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WaffleKiCadFootprint) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/import-export-kicad/kicad-footprint.js"); else if (typeof require === "function") require("../../packages/import-export-kicad/kicad-footprint.js"); }
if (!globalThis.WaffleSchAppearance && typeof require === "function") require("../schematic-authoring/sch-appearance.js");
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
  const A = () => globalThis.Waffle;
  const KR = globalThis.WaffleKiCadRecords, {writer, stacked, opening, notebook, model, rectangle, footprintModels, noBom} = globalThis.WaffleKiCadFootprint;
  const q = KR.q, r4 = KR.r4, uid = KR.uid;
  const point4 = KR.point4, pts = KR.pts;
  const at = KR.at, stroke = KR.stroke, fill = KR.fill, effects = KR.effects, property = KR.property;
  const symP = KR.symPointToKiCad, normAngle = KR.normAngle, n360 = KR.n360;
  const safeName = KR.safeName, datasheetOf = KR.datasheetOf;

  const SYM_VERSION = "20231120";
  const MOD_VERSION = "20240108";
  const GENERATOR = "waffle";
  const GENERATOR_VERSION = "1.0";

  const footprintsOf = def => {
    if (!def) return [];
    const fn = A()?.footprintsOf || globalThis.WaffleLibraryStore?.footprintsOf;
    if (fn) return fn(def);
    const list = Array.isArray(def.footprints) ? def.footprints.filter(f => f && typeof f === "object") : [];
    if (!list.length) return def.footprint ? [def.footprint] : [];
    if (!def.footprint) return list;
    const activeName = String(def.footprint.name || "").trim().toUpperCase();
    const hasActive = list.some(f => String(f.name || "").trim().toUpperCase() === activeName);
    return hasActive ? list : [def.footprint, ...list];
  };
  const primaryFootprintOf = def => {
    if (!def) return null;
    const resolve = A()?.resolveFootprint || globalThis.WaffleLibraryStore?.resolveFootprint;
    return resolve ? resolve(def) : (def.footprint || footprintsOf(def)[0] || null);
  };
  const displayModesOf = sym => A()?.displayModesOf ? A().displayModesOf(sym) : (Array.isArray(sym?.displayModes) && sym.displayModes.length ? sym.displayModes : sym?.alternate ? ["Normal", "De Morgan"] : ["Normal"]);
  const itemDisplayMode = x => A()?.itemDisplayMode ? A().itemDisplayMode(x) : (Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : (x?.alt === true ? 1 : x?.alt === false ? 0 : null));
  const extractDefs = (input, field) => {
    const raw = Array.isArray(input) ? input : (input?.library || []);
    if (field === "footprint") return raw.filter(d => d && !d.mirrorOf && footprintsOf(d).length > 0);
    return raw.filter(d => d && !d.mirrorOf && d[field]);
  };
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const inRange = v => fin(v) && Math.abs(v) <= KR.KICAD_MAX;
  const okPt = p => Array.isArray(p) && p.length >= 2 && inRange(p[0]) && inRange(p[1]);
  const finOr = (v, fallback) => fin(v) ? v : fallback;
  const nonNegOr = (v, fallback) => fin(v) && v >= 0 && Math.abs(v) <= KR.KICAD_MAX ? v : fallback;
  const posOr = (v, fallback) => fin(v) && v > 0 && Math.abs(v) <= KR.KICAD_MAX ? v : fallback;
  const samePt = (a, b, eps = 1e-4) => Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;
  const sanitizeToken = (s, fallback) => {
    const cleaned = String(s ?? "").replace(/[\x00-\x1f:\\/"<>]/g, "_").trim();
    return cleaned || fallback;
  };
  const sanitizeFileStem = (s, fallback) => safeName(String(s ?? "").replace(/[:/\\*?"<>|\x00-\x1f]/g, "_"), fallback);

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
      const own = String(pad ?? ""), pin = A().pinForPad(part, own);
      return pin ?? (pins.has(own) ? "" : own);
    };
    const pads = (fp.pads || []).map(p => ({...p, number: number(p.number)}));
    if (pads.every((p, i) => p.number === String(fp.pads[i].number ?? ""))) return fp;
    note?.("Pads are numbered after the symbol pins they belong to, because KiCad joins pins and pads by number.");
    const joined = [...pins].flatMap(pin => A().padsForPin(part, pin));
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
        let pattern = base, k = 1;
        while (used.has(pattern.toLowerCase())) pattern = base + "_" + (++k);
        if (pattern !== base) report?.("Different footprints with the same name were given a number each.", pattern);
        used.add(pattern.toLowerCase());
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

  // ---------------------------------------------------------------- .kicad_sym library writer
  function exportSymLib(input, options = {}) {
    const Atr = A(), project = Array.isArray(input) ? options.project || null : input;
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
      let symName = base, k = 1;
      while (usedNames.has(symName.toLowerCase())) symName = base + "_" + (++k);
      if (symName !== base) report("Different symbols with the same name were given a number each.", symName);
      usedNames.add(symName.toLowerCase());
      return {def, symName};
    });

    const symbolBlocks = [];
    for (const {def, symName} of namedDefs) {
      const sym = def.symbol;
      const shapes = sym.shapes || [];
      const pins = sym.pins || [];
      const pinText = Atr.pinTextShown(def, pins);
      const multiUnit = sym.parts > 1;
      const modes = displayModesOf(sym);
      const hasAlt = modes.length > 1;
      const modeOf = o => itemDisplayMode(o);
      const styleOf = o => {
        const m = modeOf(o);
        if (m != null && m >= 2) return null;
        if (!hasAlt) return 1;
        return m == null ? 0 : m === 0 ? 1 : 2;
      };
      const shapeUnit = s => multiUnit && s.part > 0 ? s.part : 0;
      const pinUnit = p => multiUnit ? (p.part > 0 ? p.part : 0) : 1;
      let omittedExtraModes = 0;

      const sections = new Map();
      const putSec = (unit, style, line) => {
        const key = unit + "_" + style;
        if (!sections.has(key)) sections.set(key, []);
        sections.get(key).push(line);
      };

      // Detect 2-point cardinal pin lead segments in Waffle coordinates (Y-down),
      // then convert endpoints to KiCad symbol coordinates (Y-up) for angle & length.
      const usedLeads = new Set();
      const leadIndices = [];
      for (let i = 0; i < shapes.length; i++) {
        const s = shapes[i];
        if (styleOf(s) == null) continue;
        if (s.kind === "path" && !s.arc && !s.closed && !s.fill && Array.isArray(s.points) && s.points.length === 2 &&
            okPt(s.points[0]) && okPt(s.points[1]) && !samePt(s.points[0], s.points[1])) {
          leadIndices.push(i);
        }
      }

      const pinAtKey = p => point4(symP([p.x, p.y])) + "|" + (multiUnit ? (p.part > 0 ? p.part : 0) : 0);
      const pinCoords = new Set(pins.filter(p => !p.hidden && inRange(p.x) && inRange(p.y) && styleOf(p) != null).map(pinAtKey));

      for (const [pinIdx, pin] of pins.entries()) {
        const pStyle = styleOf(pin);
        if (pStyle == null) {
          omittedExtraModes++;
          report("KiCad supports at most 2 symbol body styles (Normal and De Morgan); additional display mode pins and shapes were omitted.");
          onFeature?.("Pin", "dropped", (def.id || symName) + "/Pin[" + pinIdx + "] " + (pin.number ?? ""), "KiCad supports at most 2 symbol body styles (Normal and De Morgan).");
          continue;
        }
        if (pin.number == null || pin.number === "") {
          report("Unnumbered electrical pins were omitted.");
          onFeature?.("Pin", "dropped", (def.id || symName) + "/Pin[" + pinIdx + "]", "Unnumbered pin omitted from KiCad symbol.");
          continue;
        }
        if (!inRange(pin.x) || !inRange(pin.y)) {
          report("Pins with non-finite or out-of-range coordinates were omitted.");
          onFeature?.("Pin", "dropped", (def.id || symName) + "/Pin[" + pinIdx + "] " + pin.number, "Pin coordinates are non-finite or out of range.");
          continue;
        }
        const hotW = [pin.x, pin.y];
        const pUnit = pinUnit(pin);
        const pMode = modeOf(pin);
        let kAngle = 0, length = 0;

        if (!pin.hidden) {
          const cands = [];
          for (const k of leadIndices) {
            if (usedLeads.has(k)) continue;
            const sh = shapes[k];
            const shPart = multiUnit ? (sh.part > 0 ? sh.part : 0) : 0;
            const pPart = multiUnit ? (pin.part > 0 ? pin.part : 0) : 0;
            if (shPart !== pPart) continue;
            const shMode = modeOf(sh);
            if (hasAlt && shMode != null && pMode != null && shMode !== pMode) continue;
            const m0 = samePt(sh.points[0], hotW), m1 = samePt(sh.points[1], hotW);
            if (!m0 && !m1) continue;
            const other = m0 ? sh.points[1] : sh.points[0];
            // Must be cardinal (horizontal or vertical) and not terminate on another pin.
            if (Math.abs(other[0] - hotW[0]) >= 1e-4 && Math.abs(other[1] - hotW[1]) >= 1e-4) continue;
            const otherKey = point4(symP(other)) + "|" + pPart;
            if (pinCoords.has(otherKey)) continue;
            const dist = Math.hypot(other[0] - hotW[0], other[1] - hotW[1]);
            if (inRange(dist)) cands.push({k, other, dist});
          }
          if (cands.length) {
            cands.sort((a, b) => a.dist - b.dist);
            const best = cands[0];
            usedLeads.add(best.k);
            const aK = symP(hotW), bK = symP(best.other);
            length = best.dist;
            kAngle = Math.abs(bK[1] - aK[1]) <= 1e-4 ? (bK[0] > aK[0] ? 0 : 180) : (bK[1] > aK[1] ? 90 : 270);
          } else if (inRange(pin.length) && pin.length > 0) {
            length = pin.length;
            kAngle = n360(-finOr(pin.angle, 0));
          }
        }

        const elec = KR.wafflePinElectricalToKiCad(pin);
        const pShape = KR.wafflePinStyleToKiCad(pin);
        const hotK = symP(hotW);
        const pinName = pin.name ? overbars(pin.name) : "~";
        const nameSize = posOr(pin.nameSize, 1.27);
        const numSize = posOr(pin.numberSize, 1.27);
        const hidePin = pin.hidden ? " hide" : "";
        const hideName = !pin.name || pinText.get(pin).name ? "" : " hide";
        const hideNum = pinText.get(pin).number ? "" : " hide";
        const hasPartSwapGroup = pin.partSwapGroup != null && String(pin.partSwapGroup).trim() !== "" && String(pin.partSwapGroup).trim() !== "0";
        if (hasPartSwapGroup) report("Pin part-swap groups have no KiCad schematic counterpart and were omitted.");
        putSec(pUnit, pStyle,
          "(pin " + elec + " " + pShape + " " + at(hotK, kAngle, {alwaysAngle: true, rawAngle: true, precision: 4}) +
          " (length " + r4(length) + ")" + hidePin +
          " (name " + q(pinName) + " (effects (font (size " + r4(nameSize) + " " + r4(nameSize) + "))" + hideName + "))" +
          " (number " + q(String(pin.number)) + " (effects (font (size " + r4(numSize) + " " + r4(numSize) + "))" + hideNum + ")))"
        );
        counts.pins++;
        onFeature?.("Pin", hasPartSwapGroup ? "approximated" : "kept", (def.id || symName) + "/Pin[" + pinIdx + "] " + pin.number,
          hasPartSwapGroup ? "Pin part-swap groups have no KiCad schematic counterpart and were omitted." : undefined);
      }

      // Export body shapes (rectangles, polylines, arcs, circles, beziers, text).
      const C = globalThis.WaffleSchCurves;
      for (let i = 0; i < shapes.length; i++) {
        if (usedLeads.has(i)) continue;
        const s = shapes[i];
        const unit = shapeUnit(s), style = styleOf(s);
        if (style == null) {
          omittedExtraModes++;
          report("KiCad supports at most 2 symbol body styles (Normal and De Morgan); additional display mode pins and shapes were omitted.");
          continue;
        }
        const fillStr = fill(s.fill ? "background" : "none");
        const strokeStr = stroke(nonNegOr(s.width, 0), "default", {precision: 4});

        if (s.kind === "path") {
          if (!Array.isArray(s.points) || s.points.length < 2 || !s.points.every(okPt)) {
            report("Symbol paths with non-finite or invalid coordinates were omitted.");
            continue;
          }
          const bez = C?.bezier?.(s);
          if (bez && bez.length >= 4 && (bez.length - 1) % 3 === 0 && bez.every(okPt)) {
            for (let k = 0; k + 3 < bez.length; k += 3) {
              putSec(unit, style, "(bezier " + pts(bez.slice(k, k + 4).map(symP), {precision: 4}) + " " + strokeStr + " " + fillStr + ")");
              counts.shapes++;
            }
            continue;
          }
          const pArc = Atr?.pathArc?.(s);
          const sArc = !pArc && C?.arc?.(s);
          if (pArc && Math.abs(Atr.arcSweep(pArc)) < 359.999) {
            const sweep = Atr.arcSweep(pArc);
            const midPt = Atr.arcPoint(pArc, pArc.start + sweep / 2);
            if (okPt(midPt)) {
              const aK = symP(s.points[0]), mK = symP(midPt), bK = symP(s.points[s.points.length - 1]);
              putSec(unit, style, "(arc (start " + point4(aK) + ") (mid " + point4(mK) + ") (end " + point4(bK) + ") " + strokeStr + " " + fillStr + ")");
              counts.shapes++;
              continue;
            }
          }
          if (sArc && Math.abs(sArc.end - sArc.start) < 359.999) {
            const ptAt = deg => [sArc.x + sArc.r * Math.cos(deg * Math.PI / 180), sArc.y + sArc.r * Math.sin(deg * Math.PI / 180)];
            const aW = ptAt(sArc.start), mW = ptAt((sArc.start + sArc.end) / 2), bW = ptAt(sArc.end);
            if (okPt(aW) && okPt(mW) && okPt(bW)) {
              putSec(unit, style, "(arc (start " + point4(symP(aW)) + ") (mid " + point4(symP(mW)) + ") (end " + point4(symP(bW)) + ") " + strokeStr + " " + fillStr + ")");
              counts.shapes++;
              continue;
            }
          }
          const kPts = s.points.map(symP);
          const rect = rectangle(kPts, s.closed || s.fill);
          if (rect) {
            putSec(unit, style, "(rectangle (start " + point4([rect[0], rect[3]]) + ") (end " + point4([rect[2], rect[1]]) + ") " + strokeStr + " " + fillStr + ")");
            counts.shapes++;
            continue;
          }
          const outPts = kPts.slice();
          if ((s.closed || s.fill) && !samePt(outPts[0], outPts[outPts.length - 1])) outPts.push(outPts[0]);
          putSec(unit, style, "(polyline " + pts(outPts, {precision: 4}) + " " + strokeStr + " " + fillStr + ")");
          counts.shapes++;
        } else if (s.kind === "circle") {
          if (!inRange(s.x) || !inRange(s.y) || !inRange(s.r) || !(s.r > 0)) {
            report("Symbol circles with non-finite or invalid geometry were omitted.");
            continue;
          }
          const cK = symP([s.x, s.y]);
          putSec(unit, style, "(circle (center " + point4(cK) + ") (radius " + r4(s.r) + ") " + strokeStr + " " + fillStr + ")");
          counts.shapes++;
        } else if (s.kind === "text" && s.text) {
          if (Atr.isPinText(s)) continue;
          if (!inRange(s.x) || !inRange(s.y)) {
            report("Symbol text with non-finite or out-of-range coordinates was omitted.");
            continue;
          }
          const pK = symP([s.x, s.y]);
          const deg = n360(-finOr(s.angle, 0));
          const align = s.align === "center" ? "" : s.align === "right" ? "right" : "left";
          putSec(unit, style, "(text " + q(s.text) + " " + at(pK, Math.round(deg * 10), {alwaysAngle: true, rawAngle: true, precision: 4}) + " " +
            effects({size: posOr(s.size, 1.27), justify: align, precision: 4}) + ")");
          counts.shapes++;
        } else if (s.kind) {
          report("Unsupported symbol shape " + s.kind + " omitted.");
        }
      }

      if (modes.length > 2 && omittedExtraModes === 0) {
        report("KiCad supports at most 2 symbol body styles (Normal and De Morgan); additional display modes were omitted.");
      }

      // Bounding box in KiCad Y-up coordinates for Reference/Value placement (iterative to avoid stack overflow).
      let minY = Infinity, maxY = -Infinity;
      const trackY = y => { if (inRange(y)) { if (y < minY) minY = y; if (y > maxY) maxY = y; } };
      for (const p of pins) if (styleOf(p) != null && inRange(p.x) && inRange(p.y)) trackY(-p.y);
      for (const s of shapes) {
        if (styleOf(s) == null) continue;
        if (Array.isArray(s.points)) {
          for (const pt of s.points) if (okPt(pt)) trackY(-pt[1]);
        } else if (s.kind === "circle" && inRange(s.x) && inRange(s.y) && inRange(s.r) && s.r > 0) {
          trackY(-s.y - s.r);
          trackY(-s.y + s.r);
        }
      }
      if (!Number.isFinite(minY) || !Number.isFinite(maxY)) { minY = -2.54; maxY = 2.54; }

      // Footprint property resolution.
      const primaryFp = primaryFootprintOf(def);
      const mappedFp = patternMap?.has(def.id || def) ? patternMap.get(def.id || def) : null;
      // The library a footprint came from keeps its name while the footprint has its own (import-kicad.js and
      // library-import-kicad.js source.entry); any other is in the library this project exports.
      const source = def.source?.footprint?.entry || (def.source?.kind === "kicad-footprint" ? def.source.entry : ""), sourceEntry = !primaryFp || primaryFp === def.footprint ? source || "" : "";
      const fpName = mappedFp || sanitizeToken(primaryFp?.name || def.footprint?.name || def.footprintName, "");
      const kept = !fpLibNick && /^[^:]+:./.test(sourceEntry) && (!fpName || sourceEntry.endsWith(":" + fpName));
      const fpValue = kept ? sourceEntry : fpName && (fpLibNick || mappedFp) ? (fpLibNick || libName) + ":" + fpName : fpName;
      if (mappedFp && !fpLibNick && !kept) report("Symbols find their footprints in the library " + libName + ": add the exported footprint library to KiCad under that name.");

      const prefix = String(def.prefix || "U").replace(/[?\d]+$/, "").trim() || "U";
      const valStr = String(def.value || def.name || symName);
      const dsStr = datasheetOf(def) || "~";
      const descStr = String(def.description || "");

      const propLines = [
        property("Reference", prefix, [0, r4(maxY + 2.54)], 0, 1.27, false),
        property("Value", valStr, [0, r4(minY - 2.54)], 0, 1.27, false),
        property("Footprint", fpValue, [0, 0], 0, 1.27, true),
        property("Datasheet", dsStr, [0, 0], 0, 1.27, true),
        property("Description", descStr, [0, 0], 0, 1.27, true)
      ];
      counts.properties += propLines.length;

      const params = def.parameters || {};
      if (params.Keywords) {
        propLines.push(property("ki_keywords", String(params.Keywords), [0, 0], 0, 1.27, true));
        counts.properties++;
      }
      if (params["Footprint filters"]) {
        propLines.push(property("ki_fp_filters", String(params["Footprint filters"]), [0, 0], 0, 1.27, true));
        counts.properties++;
      }
      for (const [pk, pv] of Object.entries(params)) {
        if (!pk || pv == null || pv === "" || /^(Datasheet|Keywords|Footprint filters)$/i.test(pk)) continue;
        // KiCad reads these names, in any case, as its own fields.
        const own = {reference: prefix, value: valStr, footprint: fpValue, description: descStr}[pk.toLowerCase()];
        if (own != null || /^ki_/i.test(pk)) { if (String(pv) !== own) report("Parameters with the name of a KiCad field of its own were left out: " + pk + ".", symName); continue; }
        propLines.push(property(pk, String(pv), [0, 0], 0, 1.27, true));
        counts.properties++;
      }

      // KiCad shows or hides pin names, and pin numbers, for a whole symbol; a hidden pin shows neither.
      const exportedPins = pins.filter(p => styleOf(p) != null && !p.hidden), named = exportedPins.filter(p => p.name);
      const mixed = (list, k) => list.some(p => pinText.get(p)[k]) && list.some(p => !pinText.get(p)[k]);
      const hideAllNames = exportedPins.length > 0 && named.every(p => !pinText.get(p).name);
      const hideAllNumbers = exportedPins.length > 0 && exportedPins.every(p => !pinText.get(p).number);
      if (mixed(named, "name") || mixed(exportedPins, "number"))
        report("KiCad shows or hides pin names and numbers for a whole symbol. Symbols that hide only some of them show them all in KiCad.");
      const isGraphical = def.componentKind === "graphical";
      const headerFlags = [
        hideAllNumbers ? "(pin_numbers hide)" : null,
        "(pin_names (offset " + (hideAllNames ? "0) hide" : "0.508)") + ")",
        "(exclude_from_sim " + (isGraphical ? "yes" : "no") + ")",
        "(in_bom " + (noBom(def) ? "no" : "yes") + ")",
        "(on_board " + (isGraphical ? "no" : "yes") + ")"
      ].filter(Boolean);

      // An empty unit is still one of the part's.
      if (multiUnit) for (let u = 1; u <= sym.parts; u++) if (![...sections.keys()].some(key => key.startsWith(u + "_"))) sections.set(u + "_1", []);
      const sortedKeys = [...sections.keys()].sort((a, b) => {
        const [au, as] = a.split("_").map(Number), [bu, bs] = b.split("_").map(Number);
        return au - bu || as - bs;
      });
      const subBlocks = sortedKeys.map(k => {
        const body = sections.get(k);
        return "    (symbol " + q(symName + "_" + k) + "\n" + body.map(line => "      " + line).join("\n") + "\n    )";
      });

      symbolBlocks.push([
        "  (symbol " + q(symName),
        ...headerFlags.map(f => "    " + f),
        ...propLines.map(p => "    " + p),
        ...subBlocks,
        "  )"
      ].join("\n"));
      counts.symbols++;
      onFeature?.("Library symbol", "kept", def.id || symName);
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
    const target = {library: true, note: report, id: key => KR.uuid(uid(pattern + key)), counts: written, copper: ["*.Cu"], layer: raw => KR.waffleLayerToKiCad(raw, {wildcards: false})};
    const stacks = pads.some(pad => stacked(target, pad)), open = shapes.some(s => opening(s, target.layer(s.layer)) !== undefined);
    const high = [...pads, ...shapes].some(o => /^User\.\d\d$/.test(target.layer(o.layer)));
    target.modern = stacks || open || high;
    if (stacks) report("Footprints with a pad land of their own on each layer need KiCad 9 or later: only its format holds them.", pattern);
    if (high) report("Footprints with drawings on User.10 or above need KiCad 9 or later: only its format holds those layers.", pattern);
    if (open) report("Footprints with solder mask openings over their copper lines need KiCad 9 or later: only its format holds them.", pattern);
    // Bounding box for default Reference/Value positions (iterative to avoid stack overflow).
    let minY = Infinity, maxY = -Infinity;
    const trackY = y => { if (inRange(y)) { if (y < minY) minY = y; if (y > maxY) maxY = y; } };
    for (const p of pads) {
      if (inRange(p.x) && inRange(p.y) && inRange(p.w) && inRange(p.h) && p.w > 0 && p.h > 0) {
        trackY(p.y - p.h / 2);
        trackY(p.y + p.h / 2);
      }
    }
    for (const s of shapes) {
      if (Array.isArray(s.points)) {
        for (const pt of s.points) if (okPt(pt)) trackY(pt[1]);
      } else if (s.kind === "circle" && inRange(s.x) && inRange(s.y) && inRange(s.r) && s.r > 0) {
        trackY(s.y - s.r);
        trackY(s.y + s.r);
      }
    }
    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) { minY = -1.5; maxY = 1.5; }

    const lines = [
      "(footprint " + q(pattern),
      "  (version " + (target.modern ? "20241229" : MOD_VERSION) + ")",
      "  (generator " + q(GENERATOR) + ")",
      "  (generator_version " + q(GENERATOR_VERSION) + ")",
      "  (layer \"F.Cu\")"
    ];
    if (def.description) lines.push("  (descr " + q(def.description) + ")");
    if (def.parameters?.Keywords) lines.push("  (tags " + q(String(def.parameters.Keywords)) + ")");

    lines.push(
      "  " + property("Reference", "REF**", [0, r4(minY - 1.2)], {layer: "F.SilkS", size: 1, thickness: 0.15, uuid: uid(pattern + "/prop/Reference")}),
      "  " + property("Value", pattern, [0, r4(maxY + 1.2)], {layer: "F.Fab", size: 1, thickness: 0.15, uuid: uid(pattern + "/prop/Value")}),
      "  " + property("Datasheet", datasheetOf(def), [0, 0], {layer: "F.Fab", size: 1, thickness: 0.15, hide: true, hideStyle: "prop", uuid: uid(pattern + "/prop/Datasheet")}),
      "  " + property("Description", def.description || "", [0, 0], {layer: "F.Fab", size: 1, thickness: 0.15, hide: true, hideStyle: "prop", uuid: uid(pattern + "/prop/Description")})
    );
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
      const rows = file.pad(pad, frame, [pad.x, pad.y], "/pad/" + i);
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

  // The folder of the 3D models a library's footprints hold themselves, beside its .pretty folder: place(model)
  // is the path its footprint names. KiCad's own libraries are laid out so.
  function modelFolder(libName, project, report) {
    const folder = libName + ".3dshapes", files = [], paths = new Map(), used = new Set();
    let total = 0;
    function place({file, asset}) {
      const data = asset.stepText || asset.zlib ? asset : project?.blobs?.[asset.sha256], key = data?.zlib || data?.stepText;
      if (paths.has(key)) return paths.get(key);
      let bytes;
      try {
        bytes = key && globalThis.WaffleImportFormats?.stepBytes(data);
        if (!bytes) throw Error("its file is not loaded");
        if (total + bytes.length > 128 * 1048576) throw Error("the library's models exceed 128 MB");
      } catch (e) { report("A 3D model was left out (" + e.message + "): " + file + "."); return null; }
      total += bytes.length;
      const stem = sanitizeFileStem(file.split(/[\\/]/).pop().replace(/\.(step|stp)$/i, ""), "model");
      let name = stem, k = 1;
      while (used.has(name.toLowerCase())) name = stem + "_" + (++k);
      used.add(name.toLowerCase());
      if (!files.length) report("The 3D models are in the folder " + folder + ". Keep it next to the KiCad project file: the footprints look for them there.");
      files.push({name: folder + "/" + name + ".step", bytes});
      paths.set(key, "${KIPRJMOD}/" + folder + "/" + name + ".step");
      return paths.get(key);
    }
    return {files, place};
  }

  function exportModLib(input, options = {}) {
    const project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "footprint");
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
      counts.footprints += r.counts.footprints;
      counts.pads += r.counts.pads;
      counts.shapes += r.counts.shapes;
      counts.models += r.counts.models;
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
    SYM_VERSION, MOD_VERSION,
    exportSymLib, exportFootprint, exportModLib, deduplicateFootprints
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadLibraryExport;
