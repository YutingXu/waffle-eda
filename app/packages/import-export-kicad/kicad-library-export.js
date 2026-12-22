"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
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
  const KR = globalThis.WaffleKiCadRecords;
  const q = KR.q, n = KR.n, r4 = KR.r4, uid = KR.uid;
  const point = KR.point, point4 = KR.point4, xy = KR.xy, pts = KR.pts;
  const at = KR.at, stroke = KR.stroke, fill = KR.fill, effects = KR.effects, property = KR.property;
  const symP = KR.symPointToKiCad, normAngle = KR.normAngle, n360 = KR.n360;
  const safeName = KR.safeName, datasheetOf = KR.datasheetOf, parametricPad = KR.parametricPad;

  const SYM_VERSION = "20231120";
  const MOD_VERSION = "20240108";
  const GENERATOR = "waffle";
  const GENERATOR_VERSION = "1.0";

  const notebook = () => {
    const m = new Map();
    return {
      add: s => { if (s) m.set(s, (m.get(s) || 0) + 1); },
      list: () => [...m].map(([s, k]) => s + (k > 1 ? " (" + k + " instances)" : ""))
    };
  };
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
  const rotatePt = (p, deg) => {
    const Atr = A();
    if (Atr?.rotate) return Atr.rotate(p, deg);
    const rad = (deg || 0) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
  };
  const sanitizeToken = (s, fallback) => {
    const cleaned = String(s ?? "").replace(/[\x00-\x1f:\\/"]/g, "_").trim();
    return cleaned || fallback;
  };
  const sanitizeFileStem = (s, fallback) => safeName(String(s ?? "").replace(/[:/\\*?"<>|\x00-\x1f]/g, "_"), fallback);

  // Detect an axis-aligned rectangle from a closed 4-corner path. Returns [minX, minY, maxX, maxY] or null.
  function axisAlignedRect(points, closed) {
    if (!Array.isArray(points) || points.length < 4 || points.length > 5) return null;
    let ps = points;
    const isClosedRing = ps.length === 5 && samePt(ps[0], ps[4]);
    if (isClosedRing) ps = ps.slice(0, 4);
    else if (ps.length !== 4 || !closed) return null;
    const xs = [], ys = [];
    for (const p of ps) {
      if (!xs.some(v => Math.abs(v - p[0]) <= 1e-4)) xs.push(p[0]);
      if (!ys.some(v => Math.abs(v - p[1]) <= 1e-4)) ys.push(p[1]);
    }
    if (xs.length !== 2 || ys.length !== 2) return null;
    // Verify consecutive vertices share either X or Y (no bowtie diagonal).
    for (let i = 0; i < 4; i++) {
      const a = ps[i], b = ps[(i + 1) % 4];
      const sameX = Math.abs(a[0] - b[0]) <= 1e-4, sameY = Math.abs(a[1] - b[1]) <= 1e-4;
      if (sameX === sameY) return null;
    }
    return [Math.min(xs[0], xs[1]), Math.min(ys[0], ys[1]), Math.max(xs[0], xs[1]), Math.max(ys[0], ys[1])];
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
  function collectFootprintModels(def, fp, isPrimary = true) {
    const models = [], seen = new Set();
    let nonStepCount = 0, unreferencedStepCount = 0;
    const addModel = m => {
      if (!m || !m.file) return;
      const off = Array.isArray(m.offset) ? [finOr(m.offset[0], 0), finOr(m.offset[1], 0), finOr(m.offset[2], 0)] : [0, 0, 0];
      const rot = Array.isArray(m.rotation) ? [finOr(m.rotation[0], 0), finOr(m.rotation[1], 0), finOr(m.rotation[2], 0)] : [0, 0, 0];
      const scl = Array.isArray(m.scale) ? [finOr(m.scale[0], 1), finOr(m.scale[1], 1), finOr(m.scale[2], 1)] : [1, 1, 1];
      const key = JSON.stringify([String(m.file), off.map(v => r4(inRange(v) ? v : 0)), rot.map(v => r4(inRange(v) ? v : 0))]);
      if (seen.has(key)) return;
      seen.add(key);
      models.push({file: String(m.file), offset: off, rotation: rot, scale: scl, hidden: !!m.hidden});
    };
    const m3 = fp.model3d || (isPrimary ? def?.model3d : null) || null;
    if (m3?.file) addModel(m3);
    if (Array.isArray(fp.bodies3d)) {
      const bodyModels = new Map((fp.bodyModels || []).filter(a => a && a.id != null).map(a => [a.id, a]));
      const resolveAsset = modelId => {
        if (!modelId || !bodyModels.size) return null;
        let cur = bodyModels.get(modelId);
        const visited = new Set();
        while (cur && cur.assetId && !visited.has(cur.id)) {
          visited.add(cur.id);
          const next = bodyModels.get(cur.assetId);
          if (!next) break;
          cur = next;
        }
        return cur || null;
      };
      for (const b of fp.bodies3d) {
        if (!b) continue;
        if (b.type !== "step") { nonStepCount++; continue; }
        const direct = b.modelId ? bodyModels.get(b.modelId) : null;
        const asset = b.modelId ? resolveAsset(b.modelId) : null;
        const file = b.file || asset?.file || direct?.file;
        if (!file) { unreferencedStepCount++; continue; }
        const rawY = finOr(b.at?.[1], 0);
        const offset = Array.isArray(b.offset)
          ? [finOr(b.offset[0], 0), finOr(b.offset[1], 0), finOr(b.offset[2], 0)]
          : [finOr(b.at?.[0], 0), rawY === 0 ? 0 : -rawY, finOr(b.dz ?? b.standoff ?? b.minZ, 0)];
        const rotation = Array.isArray(b.rotation)
          ? [finOr(b.rotation[0], 0), finOr(b.rotation[1], 0), finOr(b.rotation[2], 0)]
          : [0, 0, finOr(b.angle, 0)];
        addModel({file, offset, rotation, scale: b.scale, hidden: b.hidden});
      }
    }
    return {models, nonStepCount, unreferencedStepCount};
  }
  function canonicalFootprintSig(def, fp) {
    const primaryFp = primaryFootprintOf(def);
    const isPrimary = !primaryFp || fp === primaryFp;
    const {models} = collectFootprintModels(def, fp, isPrimary);
    return JSON.stringify([
      (fp.pads || []).map(p => JSON.stringify(stripNoise(p))).sort(),
      (fp.shapes || []).map(s => JSON.stringify(stripNoise(s))).sort(),
      models.map(m => JSON.stringify(stripNoise(m))).sort(),
      Array.isArray(fp.bodies3d) && fp.bodies3d.length ? fp.bodies3d.map(b => JSON.stringify(stripNoise(b))).sort() : null
    ]);
  }
  function deduplicateFootprints(defs, report) {
    const byBase = new Map(), used = new Set(), entries = [], defToPattern = new Map();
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
        const sig = canonicalFootprintSig(def, fp);
        const group = byBase.get(baseKey);
        const hit = group?.find(x => x.sig === sig);
        if (hit) {
          if (firstPattern == null) firstPattern = hit.pattern;
          if (isPrimary) defToPattern.set(mapKey, hit.pattern);
          continue;
        }
        let pattern = base, k = 1;
        while (used.has(pattern.toLowerCase())) pattern = base + "_" + (++k);
        if (pattern !== base) report?.("Distinct footprint sharing name \"" + base + "\" exported as \"" + pattern + "\".");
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
      let symName = base, k = 1;
      while (usedNames.has(symName.toLowerCase())) symName = base + "_" + (++k);
      if (symName !== base) report("Duplicate symbol name \"" + base + "\" exported as \"" + symName + "\".");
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
      const pinCoords = new Set(pins.filter(p => inRange(p.x) && inRange(p.y) && styleOf(p) != null).map(pinAtKey));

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
        const pinName = pin.name ? String(pin.name) : "~";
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
          const rect = axisAlignedRect(kPts, s.closed || s.fill);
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
      const sourceEntry = (!primaryFp || primaryFp === def.footprint) ? def.source?.footprint?.entry : null;
      let fpValue = "";
      if (mappedFp) {
        fpValue = fpLibNick ? fpLibNick + ":" + mappedFp : (sourceEntry && sourceEntry.includes(":") ? sourceEntry.split(":")[0] + ":" + mappedFp : mappedFp);
      } else if (sourceEntry) {
        fpValue = sourceEntry;
      } else if (primaryFp?.name || def.footprint?.name || def.footprintName) {
        const rawFp = sanitizeToken(primaryFp?.name || def.footprint?.name || def.footprintName, "");
        fpValue = rawFp ? (fpLibNick ? fpLibNick + ":" + rawFp : rawFp) : "";
      }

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
        if (!pk || pv == null || pv === "" || /^(Reference|Value|Footprint|Datasheet|DATASHEET|Description|Keywords|Footprint filters|ki_.*)$/i.test(pk)) continue;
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
      const isNoBom = isGraphical || def.componentKind === "mechanical" || def.componentKind === "standardNoBom" || def.componentKind === "netTieNoBom";
      const headerFlags = [
        hideAllNumbers ? "(pin_numbers hide)" : null,
        "(pin_names (offset " + (hideAllNames ? "0) hide" : "0.508)") + ")",
        "(exclude_from_sim " + (isGraphical ? "yes" : "no") + ")",
        "(in_bom " + (isNoBom ? "no" : "yes") + ")",
        "(on_board " + (isGraphical ? "no" : "yes") + ")"
      ].filter(Boolean);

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

  // ---------------------------------------------------------------- .kicad_mod footprint writer
  function formatPad(o, pattern, idx, report) {
    const Atr = A();
    const w = o.w, h = o.h, d = o.drill == null ? 0 : o.drill;
    if (!inRange(o.x) || !inRange(o.y) || !inRange(w) || !inRange(h) || !(w > 0 && h > 0) ||
        !inRange(d) || d < 0 || d > Math.min(w, h) + 1e-6) {
      report?.("Pads with inconsistent, non-finite or out-of-range dimensions omitted.");
      return null;
    }
    const npth = d > 0 && (o.plated === false || o.layer === "Mechanical" || (o.plated !== true && !o.number && Math.abs(w - d) < 1e-6 && Math.abs(h - d) < 1e-6));
    const layer = o.layer || (d > 0 ? "Multi" : "Top");
    const l = KR.waffleLayerToKiCad(layer, {technical: false, wildcards: false});
    const type = npth ? "np_thru_hole" : d > 0 ? "thru_hole" : o.kicadPadType === "connect" ? "connect" : "smd";
    const film = (type === "smd" || type === "connect") && ["F.Paste", "B.Paste", "F.Mask", "B.Mask"].includes(l);
    if ((type === "smd" || type === "connect") && !film && (!KR.isKiCadCopperLayer(l) || layer === "Multi")) {
      report?.("Surface pads on unresolved copper layers omitted.");
      return null;
    }
    const surf = l?.startsWith("F.") ? "F." : l?.startsWith("B.") ? "B." : "";
    const maskOf = side => o.tent?.[side] !== true;
    const pasteAps = (!film && !(d > 0) && surf && o.noPaste !== true && Array.isArray(o.pasteApertures))
      ? o.pasteApertures.filter(ap => ap && inRange(ap.x) && inRange(ap.y) && inRange(ap.w) && inRange(ap.h) && ap.w > 0 && ap.h > 0)
      : [];
    const hasPasteAps = pasteAps.length > 0;
    const layers = film ? [l] :
      d > 0 ? ["*.Cu", ...(maskOf("top") && maskOf("bottom") ? ["*.Mask"] : maskOf("top") ? ["F.Mask"] : maskOf("bottom") ? ["B.Mask"] : [])] :
      surf ? [l, ...(o.noPaste === true || hasPasteAps ? [] : [surf + "Paste"]), ...(maskOf(surf === "F." ? "top" : "bottom") ? [surf + "Mask"] : [])] : [l];

    const rawShape = String(o.shape || "round").toLowerCase();
    const slot = d > 0 && inRange(o.slotLength) && o.slotLength > d + 1e-6;
    const slotAngle = finOr(o.slotAngle, 0);
    const padAngle = finOr(o.angle, 0);
    const across = slot ? (((slotAngle % 180) + 180) % 180) : 0;
    let turn = slot && Math.abs(across - 90) > 1e-6 && across > 1e-6 && 180 - across > 1e-6 ? slotAngle : 0;
    const spin = v => turn ? rotatePt(v, -turn) : v;

    const land = globalThis.WaffleResolvedLand?.shape
      ? globalThis.WaffleResolvedLand.shape(rawShape, w, Math.abs(w - h) < 1e-6 ? w : h, true)
      : (rawShape === "round" || rawShape === "circle" ? (Math.abs(w - h) < 1e-6 ? "circle" : "obround") : rawShape === "oval" ? "obround" : rawShape);
    const outline = land === "custom" && Array.isArray(o.poly) && o.poly.length > 2 && o.poly.every(okPt) ? o.poly : null;
    const native = outline && !turn && !o.sourceAnchor ? parametricPad(outline) : null;

    let shape, extra = "", size = [w, h];
    if (land === "rect") shape = "rect";
    else if (land === "roundrect") {
      shape = "roundrect";
      extra = " (roundrect_rratio " + n(Atr.padCornerRatio(o)) + ")";
    } else if (land === "circle") shape = "circle";
    else if (land === "obround" && !turn) shape = "oval";
    else if (native) ({shape, size, extra} = native);
    else if (outline) {
      shape = "custom";
      const a = o.sourceAnchor, round = a?.shape !== "rect";
      const kept = a && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0 && Math.min(a.w, a.h) >= d && (round || !turn) && (!Atr?.landWithin || Atr.landWithin(round, a.w, a.h, outline));
      const anchor = Math.max(d, 0.01);
      size = kept ? [a.w, a.h] : [anchor, anchor];
      extra = " (options (clearance outline) (anchor " + (kept && !round ? "rect" : "circle") + ")) (primitives (gr_poly " + pts(outline.map(spin)) + " (width 0) (fill yes)))";
    } else if (land === "ellipse" || land === "octagon" || land === "obround") {
      shape = "custom";
      let vertices;
      if (land === "obround") {
        const r = Math.min(w, h) / 2, len = Math.max(w, h) / 2 - r;
        const cap = i => (i % 33) * Math.PI / 32 + (i < 33 ? -1 : 1) * Math.PI / 2;
        vertices = Array.from({length: 66}, (_, i) => rotatePt([(i < 33 ? len : -len) + r * Math.cos(cap(i)), r * Math.sin(cap(i))], w > h ? 0 : 90));
        report?.("Capsule pads with a slot at an angle to their sides use 64-sided custom outlines.");
      } else if (land === "octagon") {
        const t = Math.min(w, h) * 0.25, x = w / 2, y = h / 2;
        vertices = [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]];
      } else {
        vertices = Array.from({length: 64}, (_, i) => [w / 2 * Math.cos(i * Math.PI / 32), h / 2 * Math.sin(i * Math.PI / 32)]);
        report?.("Elliptical pads with unequal axes use 64-sided custom outlines.");
      }
      const anchor = Math.max(d, Math.min(w, h) * 0.25);
      size = [anchor, anchor];
      extra = " (options (clearance outline) (anchor circle)) (primitives (gr_poly " + pts(vertices.map(spin)) + " (width 0) (fill yes)))";
    } else {
      report?.("Unsupported pad shape " + rawShape + " omitted.");
      return null;
    }

    if (turn && shape !== "circle" && shape !== "custom") {
      turn = 0;
      report?.("Slots at an angle to a rectangular pad's sides follow the nearest pad axis.");
    }
    const along = !slot || (turn ? true : across < 45 || across > 135);
    const drillStr = !d ? "" : slot ? " (drill oval " + (along ? n(o.slotLength) + " " + n(d) : n(d) + " " + n(o.slotLength)) + ")" : " (drill " + n(d) + ")";
    const margins = [
      inRange(o.maskExpansion) ? " (solder_mask_margin " + n(o.maskExpansion) + ")" : "",
      !o.noPaste && !hasPasteAps && inRange(o.pasteExpansion) ? " (solder_paste_margin " + n(o.pasteExpansion) + ")" : ""
    ].join("");
    const padNum = npth ? "" : String(o.number ?? "");
    const out = ["(pad " + q(padNum) + " " + type + " " + shape + " " + at([o.x, o.y], padAngle + turn) +
      " (size " + point(size) + ")" + drillStr + " (layers " + layers.map(q).join(" ") + ")" +
      extra + margins + " " + KR.uuid(uid(pattern + "/pad/" + idx)) + ")"];
    if (hasPasteAps) {
      for (let j = 0; j < pasteAps.length; j++) {
        const ap = pasteAps[j];
        const off = padAngle ? rotatePt([ap.x, ap.y], padAngle) : [ap.x, ap.y];
        const ax = o.x + off[0], ay = o.y + off[1];
        if (!inRange(ax) || !inRange(ay)) continue;
        out.push('(pad "" smd rect ' + at([ax, ay], padAngle) + " (size " + point([ap.w, ap.h]) + ") (layers " +
          q(surf + "Paste") + ") " + KR.uuid(uid(pattern + "/pad/" + idx + "/paste/" + j)) + ")");
      }
    }
    return out;
  }

  function formatFootprintShape(s, pattern, idx, report) {
    const Atr = A();
    const layer = s.layer
      ? KR.waffleLayerToKiCad(s.layer, {technical: true, wildcards: false})
      : s.style === "package" ? "F.Fab" : s.style === "courtyard" ? "F.CrtYd" : "F.SilkS";
    if (!layer) {
      report?.("Footprint graphic on unsupported layer " + String(s.layer) + " omitted.");
      return [];
    }
    const w = nonNegOr(s.width, layer === "F.CrtYd" || layer === "B.CrtYd" ? 0.05 : 0.12);
    const strokeStr = stroke(w, "solid");
    const layerStr = "(layer " + q(layer) + ")";
    const stamp = suffix => KR.uuid(uid(pattern + "/shape/" + idx + (suffix || "")));

    if (s.kind === "text" && s.text) {
      if (!inRange(s.x) || !inRange(s.y)) {
        report?.("Footprint text with non-finite or out-of-range coordinates omitted.");
        return [];
      }
      let textStr = String(s.text);
      if (/^\.designator$/i.test(textStr)) textStr = "${REFERENCE}";
      else if (/^\.comment$/i.test(textStr)) textStr = "${VALUE}";
      const h = posOr(s.size, 1);
      const fw = posOr(s.fontWidth, h);
      const thick = posOr(s.width, Math.min(0.15, h / 6));
      const justParts = [];
      if (s.justify && s.justify !== "center") {
        const parts = String(s.justify).split("-");
        for (const p of parts) if (["left", "right", "top", "bottom"].includes(p)) justParts.push(p);
      } else if (s.align === "left" || s.align === "right") {
        justParts.push(s.align);
      }
      if (s.mirrored) justParts.push("mirror");
      const eff = effects({
        size: h, fontWidth: fw, thickness: thick,
        face: s.font === "truetype" && s.family ? s.family : undefined,
        bold: !!s.bold, italic: !!s.italic,
        lineSpacing: fin(s.lineSpacing) && s.lineSpacing > 0 ? s.lineSpacing * 3 / 5 : undefined,
        justify: justParts.join(" ")
      });
      // "unlocked" belongs inside the position (kicad-export.js text): KiCad 8+ refuses it after (at).
      const place = at([s.x, s.y], finOr(s.angle, 0));
      return ["(fp_text user " + q(textStr) + " " + (s.upright === false ? place.slice(0, -1) + " unlocked)" : place) +
        " " + layerStr + " " + eff + " " + stamp() + ")"];
    }
    if (s.kind === "circle") {
      if (!inRange(s.x) || !inRange(s.y) || !inRange(s.r) || !(s.r > 0) || !inRange(s.x + s.r)) {
        report?.("Footprint circles with non-finite or invalid geometry omitted.");
        return [];
      }
      return ["(fp_circle (center " + point([s.x, s.y]) + ") (end " + point([s.x + s.r, s.y]) + ") " +
        strokeStr + " " + fill(s.fill ? "solid" : "none", {flat: true}) + " " + layerStr + " " + stamp() + ")"];
    }
    if (s.kind === "path") {
      if (!Array.isArray(s.points) || s.points.length < 2 || !s.points.every(okPt)) {
        report?.("Footprint paths with non-finite or invalid coordinates omitted.");
        return [];
      }
      const pArc = Atr?.pathArc?.(s);
      if (pArc && Math.abs(Atr.arcSweep(pArc)) < 359.999) {
        const sweep = Atr.arcSweep(pArc);
        const written = p => point(p).split(" ").map(Number);
        const a = s.points[0], b = s.points[s.points.length - 1], mid = Atr.arcPoint(pArc, pArc.start + sweep / 2);
        const m = okPt(mid) ? KR.settledMid(a, mid, b, written) : mid;
        if (okPt(m)) {
          return ["(fp_arc (start " + point(a) + ") (mid " + point(m) + ") (end " + point(b) + ") " +
            strokeStr + " " + layerStr + " " + stamp() + ")"];
        }
      }
      let ps = s.points;
      const loop = ps.length > 2 && point(ps[0]) === point(ps[ps.length - 1]);
      if (loop) ps = ps.slice(0, -1);
      const rect = axisAlignedRect(ps, s.closed || s.fill || loop);
      if (rect) {
        return ["(fp_rect (start " + point([rect[0], rect[1]]) + ") (end " + point([rect[2], rect[3]]) + ") " +
          strokeStr + " " + fill(s.fill ? "solid" : "none", {flat: true}) + " " + layerStr + " " + stamp() + ")"];
      }
      if ((s.closed || s.fill || loop) && ps.length >= 3) {
        return ["(fp_poly " + pts(ps) + " " + strokeStr + " " + fill(s.fill ? "solid" : "none", {flat: true}) + " " + layerStr + " " + stamp() + ")"];
      }
      const lines = [];
      for (let i = 1; i < ps.length; i++) {
        if (point(ps[i - 1]) === point(ps[i])) continue;
        lines.push("(fp_line (start " + point(ps[i - 1]) + ") (end " + point(ps[i]) + ") " + strokeStr + " " + layerStr + " " + stamp("/" + i) + ")");
      }
      return lines;
    }
    return [];
  }

  function formatModel3d(m3) {
    if (!m3 || !m3.file) return null;
    const off = Array.isArray(m3.offset) ? m3.offset : [0, 0, 0];
    const scl = Array.isArray(m3.scale) ? m3.scale : [1, 1, 1];
    const rot = Array.isArray(m3.rotation) ? m3.rotation : [0, 0, 0];
    const xyz3 = (v, defVal) => "(xyz " + n(inRange(v?.[0]) ? v[0] : defVal) + " " + n(inRange(v?.[1]) ? v[1] : defVal) + " " + n(inRange(v?.[2]) ? v[2] : defVal) + ")";
    return [
      "  (model " + q(String(m3.file)) + (m3.hidden ? " (hide yes)" : ""),
      "    (offset " + xyz3(off, 0) + ")",
      "    (scale " + xyz3(scl, 1) + ")",
      "    (rotate " + xyz3(rot, 0) + ")",
      "  )"
    ].join("\n");
  }

  function exportFootprint(def, options = {}) {
    const primaryFp = primaryFootprintOf(def);
    const fp = options.footprint || primaryFp;
    if (!fp) throw Error("No PCB footprint is available to export.");
    const isPrimary = !primaryFp || fp === primaryFp;
    const notes = notebook(), report = options.report || notes.add, onFeature = options.onFeature;
    const pattern = sanitizeFileStem(options.pattern || fp.name || def?.name || "Footprint", "Footprint");
    const counts = {footprints: 1, pads: 0, shapes: 0, models: 0};

    const pads = fp.pads || [];
    const shapes = fp.shapes || [];
    const hasTht = pads.some(p => fin(p.drill) && p.drill > 0 && p.plated !== false);
    const hasCopperPad = pads.some(p => !["Top paste", "Bottom paste", "Top mask", "Bottom mask"].includes(p.layer));
    const attrs = [];
    if (hasTht) attrs.push("through_hole");
    else if (hasCopperPad) attrs.push("smd");
    if (def.parameters?.["Board only"] === "yes") attrs.push("board_only");
    if (def.excludeFromBOM || def.componentKind === "standardNoBom") attrs.push("exclude_from_bom");
    if (def.dnp) attrs.push("dnp");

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
      "  (version " + MOD_VERSION + ")",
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
    if (attrs.length) lines.push("  (attr " + attrs.join(" ") + ")");

    for (let i = 0; i < shapes.length; i++) {
      const tokens = formatFootprintShape(shapes[i], pattern, i, report);
      for (const tok of tokens) { lines.push("  " + tok); counts.shapes++; }
    }
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (pad.kind === "via") {
        report?.("Footprint-owned vias are not supported in .kicad_mod footprints and were omitted.");
        onFeature?.("Pad", "dropped", (def.id || pattern) + "/Pad[" + i + "]", "Footprint-owned via omitted.");
        continue;
      }
      const toks = formatPad(pad, pattern, i, report);
      if (toks && toks.length) {
        for (const tok of toks) { lines.push("  " + tok); counts.pads++; }
        onFeature?.("Pad", "kept", (def.id || pattern) + "/Pad[" + i + "] " + (pad.number || ""));
      } else {
        onFeature?.("Pad", "dropped", (def.id || pattern) + "/Pad[" + i + "]", "Pad could not be represented in KiCad.");
      }
    }

    const {models, nonStepCount, unreferencedStepCount} = collectFootprintModels(def, fp, isPrimary);
    for (let i = 0; i < models.length; i++) {
      const mBlock = formatModel3d(models[i]);
      if (mBlock) {
        lines.push(mBlock);
        counts.models++;
        onFeature?.("3D model", "kept", (def.id || pattern) + "/model" + (i ? "[" + i + "]" : ""));
      }
    }
    if (nonStepCount > 0) {
      report?.("Non-STEP 3D body shapes have no KiCad .kicad_mod equivalent and were omitted.");
      for (let i = 0; i < nonStepCount; i++) {
        onFeature?.("3D body", "dropped", (def.id || pattern) + "/body[" + i + "]", "Non-STEP 3D body shape has no KiCad .kicad_mod equivalent.");
      }
    }
    if (unreferencedStepCount > 0) {
      report?.("STEP 3D bodies without a model filename were omitted.");
    }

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
    const defs = extractDefs(input, "footprint");
    if (!defs.length) throw Error("No PCB footprints are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const libName = safeName(options.name || project?.name || "Library", "Library");
    const {entries, defToPattern} = deduplicateFootprints(defs, report);
    const usePrettyDir = options.prettyDir ?? (entries.length > 1);
    const counts = {footprints: 0, pads: 0, shapes: 0, models: 0};
    const files = [];

    for (const {def, fp, pattern} of entries) {
      const r = exportFootprint(def, {footprint: fp, pattern, report, onFeature});
      const relPath = usePrettyDir ? libName + ".pretty/" + r.name : r.name;
      files.push({name: relPath, fileName: r.name, pattern: r.pattern, content: r.content, counts: r.counts});
      counts.footprints += r.counts.footprints;
      counts.pads += r.counts.pads;
      counts.shapes += r.counts.shapes;
      counts.models += r.counts.models;
    }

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
      out.bytes = globalThis.WaffleZip.create(files.map(f => ({name: f.name, data: f.content})));
    }
    return out;
  }

  return Object.freeze({
    SYM_VERSION, MOD_VERSION,
    exportSymLib, exportFootprint, exportModLib, deduplicateFootprints
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadLibraryExport;
