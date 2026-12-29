"use strict";
// Whole-product AP214 STEP assembly export (ISO 10303-21, AUTOMOTIVE_DESIGN) built above step-export.js.
// Each unique board (child key, pcb ID, variant ID) is written ONCE as a PRODUCT / SHAPE_DEFINITION_REPRESENTATION and
// placed at every instance's 4x4 matrix via NEXT_ASSEMBLY_USAGE_OCCURRENCE + ITEM_DEFINED_TRANSFORMATION.
// Preserves 3D part models (read without mutating cached child designs), folded flexible boards, stack-up solder mask
// colour, flat/table cables, W8 loose parts, child enclosures (with STEP text), and board/instance names.
//
//   WaffleAssemblyStep.step(product, children, opts, tell)   -> STEP string (sets step.last)
//   WaffleAssemblyStep.export(product, children, opts, tell) -> {name, data, stats, notes}
globalThis.WaffleAssemblyStep = (() => {
  const G = globalThis, now = () => G.performance?.now ? performance.now() : Date.now();
  const Z = [0, 0, 1], D2R = Math.PI / 180;
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const fail = msg => { throw Error(msg); };
  const safeName = name => String(name || "Product").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Product";
  function freeName(base, used) {
    let name = base;
    for (let k = 2; used.has(name); k++) name = base + " (" + k + ")";
    used.add(name);
    return name;
  }

  function writeBoardSubAssembly(W, merged, boardName, design, doc, variantId, opts, notes) {
    const STEP = G.WaffleSTEP, FF = G.WaffleFlexFold, defs = new Map((design.library || []).map(d => [d.id, d]));
    let canFold = false;
    if (FF?.hasBends?.(doc)) {
      try {
        const P = FF.plan(doc, defs), badBends = P.bends.filter(b => b.angle && b.joined == null && !b.folds);
        if (badBends.length) notes.push(boardName + ": flexible fold geometry could not be evaluated, so it was exported flat.");
        else canFold = FF.stateOf(P, 1).some(Boolean);
      } catch (err) { // silent: probe. Reported in notes.
        canFold = false;
        notes.push(boardName + ": flexible fold geometry could not be evaluated (" + err.message + "), so it was exported flat.");
      }
    }
    const m = STEP.model(design, doc, {components: opts.components !== false, generated: opts.generated !== false, models: opts.models !== false,
      copper: !!opts.copper, silk: !!opts.silk, holes: opts.holes !== false, vias: !!opts.vias, fold: canFold ? 1 : 0, variant: variantId});
    const sub = W.assembly(boardName, "PCB sub-assembly");
    STEP.writeBoard(W, sub, m, boardName, {merged, modelKey: model => model.text || model.data});
    const e = doc.mcad?.enclosure, attached = G.WaffleMCADStep?.current?.(doc), encText = typeof e?.text === "string" ? e.text : attached?.text;
    if (opts.enclosures !== false && e) {
      if (typeof encText === "string") {
        try {
          const data = STEP.readModel(encText), off = Array.isArray(e.offset) ? e.offset.map(v => +v || 0) : Array.isArray(attached?.offset) ? attached.offset.map(v => +v || 0) : [0, 0, 0];
          const rz = (+(e.rz ?? attached?.rz) || 0) * D2R, pl = STEP.placement(off, Z, [Math.cos(rz), Math.sin(rz), 0]), eName = e.name || attached?.name || "Enclosure";
          W.copy(data, 1).forEach((c, i) => W.place(sub, c, eName + (i ? "-" + (i + 1) : ""), eName, pl));
        } catch (err) { notes.push(boardName + ": enclosure could not be exported (" + err.message + ")."); } // silent: probe. Reported in notes.
      } else {
        notes.push(boardName + ": enclosure \"" + (e.name || "Enclosure") + "\" is referenced but its STEP text is unavailable, so it was omitted.");
      }
    }
    W.closeAssembly(sub);
    for (const note of m.notes) notes.push(boardName + ": " + note);
    return sub;
  }

  // Where the boards of a variant stand. left: a note that names the installed boards which no STEP file can hold, or null.
  function standing(product, children, variant) {
    const {selected, flat: {model, name}} = G.WaffleAssembly.select(product, children, {variant}), {matrices} = G.WaffleAssemblyFit.poses(product, children, {variant});
    const byPath = new Map(selected.map(s => [s.path[0], s])), boards = [...model.places].filter(([, spot]) => spot.pcb !== null);
    const placed = boards.map(([path]) => path).filter(path => byPath.has(path) && matrices.has(path)).sort(order), there = new Set(placed);
    const apart = boards.filter(([path]) => !there.has(path)).map(([path, spot]) => spot.name + (byPath.has(path) ? " has no position" : " cannot be read"));
    return {model, name, matrices, byPath, placed, left: apart.length ? "The STEP file of the product leaves out " + (apart.length === 1 ? "a board" : apart.length + " boards") + ": " + apart.join(", ") + "." : null};
  }

  function step(product, children, opts = {}, tell = null) {
    const t0 = now(), STEP = G.WaffleSTEP, F = G.WaffleAssemblyFit, variant = opts.variant ?? null;
    const {model, name: variantName, matrices, byPath, placed: placedPaths, left} = standing(product, children, variant);
    const extraGroups = (opts.cables !== false || opts.parts !== false)
      ? F.cableBodies(product, children, {variant}).filter(g => g.parts?.length && (g.run ? opts.cables !== false : opts.parts !== false))
      : [];
    if (!placedPaths.length && !extraGroups.length) fail("No boards in this product have a position. Place at least one board before exporting STEP.");

    const W = STEP.createWriter(), merged = new Map(), boardDefs = new Map(), usedNames = new Set(), usedOcc = new Set(), notes = left ? [left] : [];
    const prodName = String(opts.name || product.name || "Product") + (variant !== null ? " (" + variantName + ")" : "");
    const top = W.assembly(prodName, "Product assembly exported by Waffle");
    const totalSteps = placedPaths.length + extraGroups.length;
    let done = 0;

    for (const path of placedPaths) {
      const s = byPath.get(path), spot = model.places.get(path), src = model.sources.get(spot.source);
      const vid = s.variant?.id ?? null, boardKey = JSON.stringify([spot.key, spot.pcb, vid]);
      let sub = boardDefs.get(boardKey);
      if (!sub) {
        const doc = s.project.documents.find(d => d.id === s.board);
        const baseName = (src?.name || doc?.name || "Board") + (s.variant ? " (" + s.variant.name + ")" : "");
        const uniqueName = freeName(baseName, usedNames);
        sub = writeBoardSubAssembly(W, merged, uniqueName, s.project, doc, vid, opts, notes);
        boardDefs.set(boardKey, sub);
      }
      const instName = spot?.name || path, occId = freeName(instName, usedOcc);
      W.place(top, sub, occId, instName, STEP.matrixPlacement(matrices.get(path)), path);
      tell?.({index: ++done, total: totalSteps, label: instName});
    }

    let cables = 0, looseParts = 0;
    for (const g of extraGroups) {
      const isCable = !!g.run, gName = freeName(g.name || (isCable ? "Cable" : "Part"), usedNames);
      const sub = W.assembly(gName, isCable ? "Cable" : "Loose part");
      for (const p of g.parts) {
        const cp = W.solidProduct(p.bodyName || gName, p.name || "", [p.body], p.color);
        W.place(sub, cp, p.bodyRecord || p.bodyName || "part", p.bodyName || gName, STEP.matrixPlacement(p.matrix));
      }
      W.closeAssembly(sub);
      W.place(top, sub, freeName(gName, usedOcc), gName, undefined, g.run || g.part);
      if (isCable) cables++; else looseParts++;
      tell?.({index: ++done, total: totalSteps, label: gName});
    }

    W.closeAssembly(top);
    const file = String(opts.fileName || safeName(prodName) + ".step");
    const frame = "Millimetres, right-handed, Y up, Z up. Z = 0 is the product origin plane.";
    const res = W.finish(file, "Waffle product assembly", frame, {deterministic: true, ...opts, app: "Waffle Assembly STEP export 1.0"});
    const limit = STEP.limits?.bytes;
    if (limit && res.text.length > limit) {
      const mb = n => (n / 1048576).toFixed(1);
      notes.push("The STEP file is " + mb(res.text.length) + " MB, over the " + mb(limit) + " MB Waffle reads: MCAD tools open it, Waffle cannot import it again.");
    }
    lastFile = file;
    step.last = {entities: res.entities, faces: res.faces, instances: res.instances, uniqueBoards: boardDefs.size,
      placedBoards: placedPaths.length, cables, looseParts, bytes: res.text.length, ms: Math.round((now() - t0) * 10) / 10, notes};
    return res.text;
  }

  let lastFile = "";
  function exportStep(product, children, opts = {}, tell = null) {
    const data = step(product, children, opts, tell);
    return {name: lastFile, data, stats: step.last, notes: step.last.notes};
  }

  return Object.freeze({step, export: exportStep, standing});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyStep;
