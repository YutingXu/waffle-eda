"use strict";
// Hostile-input sanitizer shared across Altium, KiCad, Eagle and EasyEDA importers.
// Drops geometry with non-finite or absurd coordinates and leaves out malformed mask,
// paste or land values so one hostile number cannot make a whole import fail validation.
globalThis.WaffleImportScrub = (() => {
  const LIMIT = 1e6;
  const fin = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < LIMIT;
  const okPoint = p => Array.isArray(p) && p.length === 2 && fin(p[0]) && fin(p[1]);
  const okXY = o => fin(o.x) && fin(o.y) && (o.angle == null || fin(o.angle));
  // Leaves out the mask, paste and land values of one object that are no usable number, so the object itself stays: its
  // openings follow the rules, and a layer has the pad's or via's own size, on the hole. Returns how many.
  function settleLands(o) {
    let left = 0;
    for (const k of ["maskExpansion", "pasteExpansion"]) if (o[k] != null && !fin(o[k])) { delete o[k]; left++; }
    if (o.padStack && typeof o.padStack === "object") for (const land of Object.values(o.padStack)) {
      if (!land) continue;
      const bad = k => land[k] != null && !fin(land[k]);
      if (bad("diameter")) { land.diameter = o.diameter; left++; }
      if (bad("w") || bad("h")) { land.w = o.w; land.h = o.h; left++; }
      if (bad("x") || bad("y")) { delete land.x; delete land.y; left++; }
    }
    return left;
  }
  function scrub(result, fidelity) {
    let dropped = 0, settled = 0;
    const keep = (list, test) => { const out = list.filter(o => { const ok = test(o); if (!ok) fidelity?.reject(o); return ok; }); dropped += list.length - out.length; return out; };
    const widthOk = o => o.width == null || fin(o.width) && o.width >= 0;
    const shapeOk = sh => widthOk(sh) && (sh.size == null || fin(sh.size) && sh.size > 0) && (sh.kind !== "text" || typeof sh.text === "string") &&
      (sh.points != null ? Array.isArray(sh.points) && sh.points.length > 0 && sh.points.every(okPoint) : okXY(sh) && (sh.kind !== "circle" || fin(sh.r) && sh.r > 0));
    const str = (o, k, d = "") => { if (typeof o[k] !== "string") o[k] = o[k] == null ? d : String(o[k]); };
    for (const def of result.library || []) { str(def, "name", "Imported"); str(def, "value"); str(def, "prefix", "U"); }
    for (const def of result.library || []) {
      for (const g of [def.symbol, def.footprint].filter(Boolean)) {
        g.shapes = keep(g.shapes || [], shapeOk);
        if (g.pins) { g.pins = keep(g.pins, okXY); for (const pin of g.pins) { str(pin, "number"); str(pin, "name"); } }
        if (g.pads) g.pads = keep(g.pads, p => okXY(p) && fin(p.w) && p.w > 0 && fin(p.h) && p.h > 0 && (p.drill == null || fin(p.drill) && p.drill >= 0) &&
          (p.poly == null || Array.isArray(p.poly) && p.poly.every(okPoint)));
        for (const o of [...g.shapes, ...g.pads || []]) settled += settleLands(o);
      }
      // The text of a skipped pin goes with it.
      if (def.schDrawing?.pins) def.schDrawing.pins = def.schDrawing.pins.filter(t => okPoint(t.start) && okPoint(t.end));
    }
    for (const doc of result.documents || []) {
      for (const i of doc.items) if (i.kind === "part") { str(i, "ref", "U?"); str(i, "value"); }
      doc.items = keep(doc.items, i => (!["label", "netlabel", "power", "port", "offsheet"].includes(i.kind) || typeof i.text === "string") &&
        (i.points != null ? Array.isArray(i.points) && i.points.length >= (i.kind === "polygon" ? 3 : 2) && i.points.every(okPoint) && widthOk(i) : okXY(i) &&
        (i.diameter == null || fin(i.diameter) && i.diameter > 0) && (i.w == null || fin(i.w) && i.w > 0) && (i.h == null || fin(i.h) && i.h > 0) &&
        (i.r == null || fin(i.r)) && (i.size == null || fin(i.size) && i.size > 0) && (i.width == null || fin(i.width) && i.width >= 0)));
      for (const i of doc.items) settled += settleLands(i);
      doc.outline = doc.outline == null ? doc.outline : Array.isArray(doc.outline) && doc.outline.every(okPoint) ? doc.outline : [];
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
