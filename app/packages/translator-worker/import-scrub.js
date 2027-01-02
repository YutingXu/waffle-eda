"use strict";
// Hostile-input sanitizer shared across Altium, KiCad, Eagle, EasyEDA and OrCAD importers.
// Drops geometry with non-finite or absurd coordinates and leaves out malformed mask,
// paste or land values so one hostile number cannot make a whole import fail validation.
globalThis.WaffleImportScrub = (() => {
  const LIMIT = 1e6;
  const fin = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < LIMIT;
  const okPoint = p => Array.isArray(p) && p.length === 2 && fin(p[0]) && fin(p[1]);
  const okXY = o => fin(o.x) && fin(o.y) && (o.angle == null || fin(o.angle));
  const okArc = s => !!s && typeof s === "object" && s.kind === "arc" && okPoint(s.c) && fin(s.r) && s.r > 0 && fin(s.start) && fin(s.end) && typeof s.ccw === "boolean";
  const okSchArc = s => !!s && typeof s === "object" && s.kind == null && okXY(s) && fin(s.r) && s.r > 0 && fin(s.start) && fin(s.end);
  const okContour = c => Array.isArray(c) && c.length > 0 && c.length <= 1e6 && c.every(g => g && typeof g === "object" &&
    (g.kind === "line" ? okPoint(g.a) && okPoint(g.b) : g.kind === "arc" && okArc(g)));
  const okRegion = r => !!r && typeof r === "object" && r.version === 1 && Array.isArray(r.cutouts) &&
    (r.sig == null || typeof r.sig === "string") && okContour(r.contour) && r.cutouts.every(okContour);
  const okBoardShape = s => {
    if (!s || typeof s !== "object" || s.version !== 1 || !okContour(s.contour)) return false;
    if (s.cutouts != null && (!Array.isArray(s.cutouts) || !s.cutouts.every(okContour))) return false;
    if (s.cutoutRegions != null) {
      if (typeof s.cutoutRegions !== "object" || Array.isArray(s.cutoutRegions)) return false;
      for (const [k, r] of Object.entries(s.cutoutRegions)) {
        if (!/^(0|[1-9]\d*)$/.test(k) || !s.cutouts?.[+k] || !r || r.cutoutRegions != null || !okRegion(r)) return false;
      }
    }
    return (s.source == null || typeof s.source === "string") && (s.sig == null || typeof s.sig === "string");
  };
  const okRatio = r => r == null || fin(r) && r >= 0 && r <= 0.5;
  const okPadFields = p => okXY(p) && fin(p.w) && p.w > 0 && fin(p.h) && p.h > 0 &&
    (p.drill == null || fin(p.drill) && p.drill >= 0) &&
    (p.holeOnly == null || typeof p.holeOnly === "boolean" && (!p.holeOnly || fin(p.drill) && p.drill > 0)) &&
    (p.slotLength == null || fin(p.slotLength) && fin(p.drill) && p.drill > 0 && p.slotLength >= p.drill) &&
    (p.slotAngle == null || fin(p.slotAngle)) &&
    okRatio(p.roundrectRadiusRatio) &&
    (p.poly == null || Array.isArray(p.poly) && p.poly.every(okPoint));
  const okVec3 = v => Array.isArray(v) && v.length === 3 && v.every(fin);
  const okFontSize = v => typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e4;
  const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
  const TEXT_KINDS = new Set(["label", "netlabel", "power", "port", "offsheet"]);
  const okPaintType = p => (p.type !== "port" || okPoint(p.offset) && fin(p.width) && p.width >= 0 && fin(p.height) && p.height > 0) &&
    (p.type !== "power" || fin(p.direction) && fin(p.style));
  function scrubPaintFields(p) {
    if (p.size != null && !okFontSize(p.size)) delete p.size;
    if (p.angle != null && !fin(p.angle)) delete p.angle;
    if (p.width != null && (!fin(p.width) || p.width < 0)) delete p.width;
  }
  function scrubSchPaint(o) {
    const sp = o.schPaint;
    if (sp == null) return;
    if (!isObj(sp) || !okPaintType(sp)) { delete o.schPaint; return; }
    scrubPaintFields(sp);
    for (const k of ["ref", "value"]) if (sp[k] != null) {
      if (!isObj(sp[k]) || !okPaintType(sp[k])) delete sp[k];
      else { scrubPaintFields(sp[k]); if (sp[k].text != null && typeof sp[k].text !== "string") delete sp[k].text; }
    }
    if (sp.parameters != null) {
      if (!isObj(sp.parameters)) delete sp.parameters;
      else for (const [k, p] of Object.entries(sp.parameters)) {
        if (!isObj(p) || !okPaintType(p) || !okPoint(p.at) || typeof p.text !== "string") delete sp.parameters[k];
        else { scrubPaintFields(p); if (p.caption != null && typeof p.caption !== "string") delete p.caption; }
      }
    }
    if (sp.crossReferences != null) {
      if (!Array.isArray(sp.crossReferences)) delete sp.crossReferences;
      else sp.crossReferences = sp.crossReferences.filter(x => {
        if (!isObj(x) || !okPaintType(x) || !okPoint(x.at) || typeof x.text !== "string") return false;
        delete x.crossReferences; scrubPaintFields(x); return true;
      });
    }
  }
  function scrubModel3d(m) {
    if (!m || typeof m !== "object") return;
    const clean = entry => {
      if (!entry || typeof entry !== "object") return;
      if (entry.offset != null && !okVec3(entry.offset)) entry.offset = [0, 0, 0];
      if (entry.rotation != null && !okVec3(entry.rotation)) entry.rotation = [0, 0, 0];
      if (entry.scale != null && !okVec3(entry.scale)) delete entry.scale;
    };
    clean(m);
    if (Array.isArray(m.more)) {
      m.more = m.more.filter(e => e && typeof e === "object");
      for (const e of m.more) clean(e);
    }
  }
  // Leaves out the mask, paste and land values of one object that are no usable number, so the object itself stays: its
  // openings follow the rules, and a layer has the pad's or via's own size, on the hole. Returns how many.
  function settleLands(o) {
    let left = 0;
    for (const k of ["maskExpansion", "pasteExpansion"]) if (o[k] != null && !fin(o[k])) { delete o[k]; left++; }
    if (o.tent != null) {
      if (typeof o.tent !== "object" || Array.isArray(o.tent)) { delete o.tent; left++; }
      else for (const side of ["top", "bottom"]) if (o.tent[side] != null && typeof o.tent[side] !== "boolean") { delete o.tent[side]; left++; }
    }
    if (o.padStack && typeof o.padStack === "object") for (const land of Object.values(o.padStack)) {
      if (!land) continue;
      const badDim = k => land[k] != null && (!fin(land[k]) || land[k] < 0);
      if (badDim("diameter")) { land.diameter = o.diameter; left++; }
      if (badDim("w") || badDim("h") || (land.w != null && land.h != null && (land.w === 0) !== (land.h === 0))) { land.w = o.w; land.h = o.h; left++; }
      if ((land.x != null && !fin(land.x)) || (land.y != null && !fin(land.y))) { delete land.x; delete land.y; left++; }
      if (land.roundrectRadiusRatio != null && !okRatio(land.roundrectRadiusRatio)) { delete land.roundrectRadiusRatio; left++; }
    }
    return left;
  }
  function scrub(result, fidelity) {
    let dropped = 0, settled = 0;
    const keep = (list, test) => { const out = list.filter(o => { const ok = test(o); if (!ok) fidelity?.reject(o); return ok; }); dropped += list.length - out.length; return out; };
    const widthOk = o => o.width == null || fin(o.width) && o.width >= 0;
    const shapeOk = sh => widthOk(sh) && (sh.size == null || fin(sh.size) && sh.size > 0) && (sh.kind !== "text" || typeof sh.text === "string") &&
      (sh.arc == null || typeof sh.arc === "boolean" || okArc(sh.arc) || okSchArc(sh.arc)) &&
      (sh.regionShape == null || sh.kind === "path" && okRegion(sh.regionShape)) &&
      (sh.points != null ? Array.isArray(sh.points) && sh.points.length > 0 && sh.points.every(okPoint) : okXY(sh) && (sh.kind !== "circle" || fin(sh.r) && sh.r > 0));
    const itemOk = i => {
      if (TEXT_KINDS.has(i.kind) && typeof i.text !== "string") return false;
      if (i.arc != null && typeof i.arc !== "boolean" && !okArc(i.arc)) return false;
      if (i.regionShape != null && !((i.kind === "graphic" || i.kind === "polygon") && okRegion(i.regionShape))) return false;
      if (i.points != null) return Array.isArray(i.points) && i.points.length >= (i.kind === "polygon" ? 3 : 2) && i.points.every(okPoint) && widthOk(i);
      if (!okXY(i)) return false;
      if (i.kind === "pad") return okPadFields(i);
      if (i.kind === "via") return fin(i.diameter) && i.diameter > 0 && (i.drill == null || fin(i.drill) && i.drill >= 0);
      return (i.diameter == null || fin(i.diameter) && i.diameter > 0) &&
        (i.w == null || fin(i.w) && i.w > 0) && (i.h == null || fin(i.h) && i.h > 0) &&
        (i.r == null || fin(i.r) && i.r > 0) && (i.drill == null || fin(i.drill) && i.drill >= 0) &&
        (i.size == null || fin(i.size) && i.size > 0) && widthOk(i);
    };
    const str = (o, k, d = "") => { if (typeof o[k] !== "string") o[k] = o[k] == null ? d : String(o[k]); };
    for (const def of result.library || []) { str(def, "name", "Imported"); str(def, "value"); str(def, "prefix", "U"); scrubModel3d(def.model3d); }
    for (const def of result.library || []) {
      for (const g of [def.symbol, def.footprint, ...(def.footprints || [])].filter(Boolean)) {
        g.shapes = keep(g.shapes || [], shapeOk);
        if (g.pins) { g.pins = keep(g.pins, okXY); for (const pin of g.pins) { str(pin, "number"); str(pin, "name"); } }
        if (g.pads) g.pads = keep(g.pads, p => okPadFields(p) && (p.diameter == null || fin(p.diameter) && p.diameter > 0));
        for (const o of [...g.shapes, ...g.pads || []]) settled += settleLands(o);
        for (const sh of g.shapes) scrubSchPaint(sh);
        scrubModel3d(g.model3d);
      }
      // The text of a skipped pin goes with it.
      if (def.schDrawing?.pins) def.schDrawing.pins = def.schDrawing.pins.filter(t => okPoint(t.start) && okPoint(t.end));
    }
    for (const doc of result.documents || []) {
      for (const i of doc.items) if (i.kind === "part") { str(i, "ref", "U?"); str(i, "value"); scrubModel3d(i.model3d); }
      doc.items = keep(doc.items, itemOk);
      for (const i of doc.items) { settled += settleLands(i); scrubSchPaint(i); }
      if (doc.schDrawing != null) {
        if (!isObj(doc.schDrawing) || doc.kind !== "schematic") delete doc.schDrawing;
        else {
          if (!fin(doc.schDrawing.width) || doc.schDrawing.width <= 0) doc.schDrawing.width = 297;
          if (!fin(doc.schDrawing.height) || doc.schDrawing.height <= 0) doc.schDrawing.height = 210;
          if (!fin(doc.schDrawing.grid) || doc.schDrawing.grid <= 0) doc.schDrawing.grid = doc.grid > 0 && fin(doc.grid) ? doc.grid : 2.54;
          doc.schDrawing.frame = !Array.isArray(doc.schDrawing.frame) ? [] : doc.schDrawing.frame.filter(a => {
            if (!isObj(a)) return false;
            if (a.kind === "path") return Array.isArray(a.points) && a.points.every(okPoint);
            if (a.kind === "text" && okXY(a) && typeof a.text === "string" && okPaintType(a)) { scrubPaintFields(a); return true; }
            return false;
          });
        }
      }
      doc.outline = doc.outline == null ? doc.outline : Array.isArray(doc.outline) && doc.outline.every(okPoint) ? doc.outline : [];
      if (doc.boardShape != null && !okBoardShape(doc.boardShape)) { delete doc.boardShape; dropped++; }
      if (doc.items.length > 4e6) throw Error("The design has too many objects to import.");
    }
    for (const note of [dropped && dropped + (dropped === 1 ? " object with invalid coordinates or sizes was" : " objects with invalid coordinates or sizes were") + " skipped.",
      settled && settled + (settled === 1 ? " mask, paste or land value that is no usable number was" : " mask, paste or land values that are no usable number were") + " left out."].filter(Boolean)) {
      result.notes = [...(result.notes || []), note];
      for (const d of result.documents || []) d.notes = [...(d.notes || []), note];
    }
    return result;
  }
  return Object.freeze({scrub});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleImportScrub;
