"use strict";
// Whole-product AP214 STEP assembly export (ISO 10303-21, AUTOMOTIVE_DESIGN) built above step-export.js and step-solids.js.
// Each unique board (child key, pcb ID, variant ID) is written ONCE as a PRODUCT / SHAPE_DEFINITION_REPRESENTATION and
// placed at every instance's 4x4 matrix via NEXT_ASSEMBLY_USAGE_OCCURRENCE + ITEM_DEFINED_TRANSFORMATION.
// Preserves 3D part models, folded flexible boards, stack-up solder mask colour, flat/table cables, W8 loose parts,
// child enclosures (with STEP text), and board/instance names.
//
//   WaffleAssemblyStep.step(product, children, opts, tell)   -> STEP string (sets step.last)
//   WaffleAssemblyStep.export(product, children, opts, tell) -> {name, data, stats, notes}
globalThis.WaffleAssemblyStep = (() => {
  const G = globalThis, now = () => G.performance?.now ? performance.now() : Date.now();
  const Z = [0, 0, 1], X = [1, 0, 0], D2R = Math.PI / 180;
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const fail = msg => { throw Error(msg); };

  function real(v) {
    if (!(Math.abs(v) >= 5e-7)) return "0.";
    const s = String(Math.round(v * 1e7) / 1e7);
    return s.includes("e") ? (+v).toFixed(7) : s.includes(".") ? s : s + ".";
  }
  function unit(v) {
    if (!(Math.abs(v) >= 5e-13)) return "0.";
    const s = String(Math.round(v * 1e12) / 1e12);
    return s.includes(".") || s.includes("e") ? (s.includes("e") ? (+v).toFixed(12) : s) : s + ".";
  }
  function str(s) {
    let out = "";
    for (const ch of String(s ?? "")) {
      const c = ch.codePointAt(0);
      if (ch === "'") out += "''";
      else if (ch === "\\") out += "\\\\";
      else if (c >= 32 && c < 127) out += ch;
      else if (c < 0x10000) out += "\\X2\\" + c.toString(16).toUpperCase().padStart(4, "0") + "\\X0\\";
      else out += "\\X4\\" + c.toString(16).toUpperCase().padStart(8, "0") + "\\X0\\";
    }
    return "'" + out + "'";
  }
  function timestamp(o) {
    if (o.timestamp) return String(o.timestamp);
    if (o.deterministic !== false) return "2000-01-01T00:00:00";
    const d = new Date(), p = n => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }
  const norm = v => { const l = Math.hypot(v[0], v[1], v[2]); return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 1]; };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  function mulMat(A, B) {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += A[k * 4 + r] * B[c * 4 + k];
    return o;
  }
  function placement(origin, axis, ref) {
    const az = norm(axis);
    let rx = [ref[0] - dot(ref, az) * az[0], ref[1] - dot(ref, az) * az[1], ref[2] - dot(ref, az) * az[2]];
    if (Math.hypot(...rx) < 1e-9) { const alt = Math.abs(az[0]) < 0.9 ? X : [0, 1, 0]; rx = [alt[0] - dot(alt, az) * az[0], alt[1] - dot(alt, az) * az[1], alt[2] - dot(alt, az) * az[2]]; }
    const ax = norm(rx), ay = cross(az, ax);
    return {origin: [...origin], axis: az, refDir: ax, matrix: [...ax, 0, ...ay, 0, ...az, 0, ...origin, 1]};
  }
  const matrixPlacement = m => placement(m.slice(12, 15), m.slice(8, 11), m.slice(0, 3));
  function relativePlacement(parent, world) {
    const a = parent.matrix, offset = world.origin.map((v, k) => v - parent.origin[k]);
    const local = v => [0, 4, 8].map(k => v[0] * a[k] + v[1] * a[k + 1] + v[2] * a[k + 2]);
    return placement(local(offset), local(world.axis), local(world.refDir));
  }
  const boxLoop = ([x0, y0, , x1, y1]) => {
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    return [pts.map((a, i) => ({a, b: pts[(i + 1) % 4]}))];
  };
  const safeName = name => String(name || "Product").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Product";
  function freeName(base, used) {
    let name = base;
    for (let k = 2; used.has(name); k++) name = base + " (" + k + ")";
    used.add(name);
    return name;
  }

  // Create one AP214 Part-21 entity emitter sharing WaffleSTEPSolids.writer.
  function createContext() {
    const {point: xform, direction: xdir} = G.WaffleGeometry.affine3D;
    const out = [], dirs = new Map(), styles = new Map(), styled = [];
    let n = 0, instances = 0;
    const E = t => { out.push("#" + (++n) + "=" + t + ";"); return n; };
    const reserve = () => { out.push(null); return {id: ++n, at: out.length - 1}; };
    const fill = (r, t) => { out[r.at] = "#" + r.id + "=" + t + ";"; return r.id; };
    const R = id => "#" + id, list = ids => "(" + ids.map(R).join(",") + ")";

    const app = E("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
    E("APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000," + R(app) + ")");
    const pctx = E("PRODUCT_CONTEXT(''," + R(app) + ",'mechanical')"), dctx = E("PRODUCT_DEFINITION_CONTEXT('part definition'," + R(app) + ",'design')");
    const lu = E("(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))"), au = E("(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))"), su = E("(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())");
    const unc = E("UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06)," + R(lu) + ",'distance_accuracy_value','confusion accuracy')");
    const ctx = E("(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT(" + list([unc]) + ")GLOBAL_UNIT_ASSIGNED_CONTEXT(" + list([lu, au, su]) + ")REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY'))");

    const dir = v => { const k = unit(v[0]) + "," + unit(v[1]) + "," + unit(v[2]); let id = dirs.get(k); if (!id) { id = E("DIRECTION('',(" + k + "))"); dirs.set(k, id); } return id; };
    const pt = (x, y, z) => E("CARTESIAN_POINT('',(" + real(x) + "," + real(y) + "," + real(z) + "))");
    const a2pAt = (p, axis, ref) => E("AXIS2_PLACEMENT_3D(''," + R(p) + "," + R(dir(axis)) + "," + R(dir(ref)) + ")");
    const a2p = (o3, axis = Z, ref = X) => a2pAt(pt(o3[0], o3[1], o3[2]), axis, ref);

    function style(c) {
      const k = c.map(v => v.toFixed(4)).join(",");
      let id = styles.get(k);
      if (!id) {
        const col = E("COLOUR_RGB(''," + c.map(v => real(Math.round(v * 1e4) / 1e4)).join(",") + ")");
        const ssfa = E("SURFACE_STYLE_FILL_AREA(" + R(E("FILL_AREA_STYLE(''," + list([E("FILL_AREA_STYLE_COLOUR(''," + R(col) + ")")]) + ")")) + ")");
        const ssu = E("SURFACE_STYLE_USAGE(.BOTH.," + R(E("SURFACE_SIDE_STYLE(''," + list([ssfa]) + ")")) + ")");
        id = E("PRESENTATION_STYLE_ASSIGNMENT(" + list([ssu]) + ")");
        styles.set(k, id);
      }
      return id;
    }
    const paint = (item, c) => styled.push(E("STYLED_ITEM('color'," + list([style(c)]) + "," + R(item) + ")"));
    const {brep, faces, copy} = G.WaffleSTEPSolids.writer({E, R, list, str, real, unit, pt, dir, a2pAt, xform, xdir,
      ids: {last: () => n, skipTo: id => { n = id; }, write: (id, body) => out.push("#" + id + "=" + body + ";")}});

    function product(name, description) {
      const p = E("PRODUCT(" + str(name) + "," + str(name) + "," + str(description || "") + "," + list([pctx]) + ")");
      const pdf = E("PRODUCT_DEFINITION_FORMATION('',''," + R(p) + ")");
      const pd = E("PRODUCT_DEFINITION('design',''," + R(pdf) + "," + R(dctx) + ")");
      const pds = E("PRODUCT_DEFINITION_SHAPE('',''," + R(pd) + ")");
      E("PRODUCT_RELATED_PRODUCT_CATEGORY('part',$," + list([p]) + ")");
      return {p, pd, pds};
    }
    function solidProduct(name, description, prisms, color) {
      const pr = product(name, description), origin = a2p([0, 0, 0]), items = [];
      prisms.forEach((q, k) => { const b = brep(q, prisms.length > 1 ? name + " " + (k + 1) : name); items.push(b); if (color) paint(b, color); });
      const rep = E("ADVANCED_BREP_SHAPE_REPRESENTATION(" + str(name) + "," + list([...items, origin]) + "," + R(ctx) + ")");
      E("SHAPE_DEFINITION_REPRESENTATION(" + R(pr.pds) + "," + R(rep) + ")");
      return {pd: pr.pd, rep, origin};
    }
    function assembly(name, description) {
      const pr = product(name, description), origin = a2p([0, 0, 0]), rep = reserve();
      E("SHAPE_DEFINITION_REPRESENTATION(" + R(pr.pds) + "," + R(rep.id) + ")");
      return {pd: pr.pd, rep: rep.id, slot: rep, origin, items: [origin], name, ctx};
    }
    const closeAssembly = a => fill(a.slot, "SHAPE_REPRESENTATION(" + str(a.name) + "," + list(a.items) + "," + R(a.ctx) + ")");
    function place(parent, child, id, name, pl, partId = null) {
      const target = pl ? a2p(pl.origin, pl.axis, pl.refDir) : a2p([0, 0, 0]);
      parent.items.push(target);
      const idt = E("ITEM_DEFINED_TRANSFORMATION('',''," + R(child.origin) + "," + R(target) + ")");
      const rr = E("(REPRESENTATION_RELATIONSHIP('',''," + R(child.rep) + "," + R(parent.rep) + ")REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(" + R(idt) + ")SHAPE_REPRESENTATION_RELATIONSHIP())");
      const nauo = E("NEXT_ASSEMBLY_USAGE_OCCURRENCE(" + str(id) + "," + str(name) + ",''," + R(parent.pd) + "," + R(child.pd) + ",$)");
      E("CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(" + R(rr) + "," + R(E("PRODUCT_DEFINITION_SHAPE('Placement','Placement of an item'," + R(nauo) + ")")) + ")");
      instances++;
      if (partId) E("PROPERTY_DEFINITION_REPRESENTATION(" + R(E("PROPERTY_DEFINITION('Waffle ID',''," + R(nauo) + ")")) + "," + R(E("REPRESENTATION('Waffle ID'," + list([E("DESCRIPTIVE_REPRESENTATION_ITEM('Waffle ID'," + str(partId) + ")")]) + "," + R(ctx) + ")")) + ")");
    }
    const finish = (file, frame, opts) => {
      if (styled.length) E("MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION(''," + list(styled) + "," + R(ctx) + ")");
      const head = ["ISO-10303-21;", "HEADER;",
        "FILE_DESCRIPTION(('Waffle product assembly'," + frame.split(/ (?=Z = 0 is)/).map(str).join(",") + "),'2;1');",
        "FILE_NAME(" + str(file) + "," + str(timestamp(opts)) + ",(" + str(opts.author || "") + "),(" + str(opts.organization || "") + "),'Waffle Assembly STEP export 1.0','Waffle','');",
        "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 3 1 1 }'));", "ENDSEC;", "DATA;"];
      return {text: head.join("\n") + "\n" + out.join("\n") + "\nENDSEC;\nEND-ISO-10303-21;\n", entities: n, faces: faces(), instances};
    };
    return {solidProduct, assembly, closeAssembly, place, copy, finish};
  }

  function writeBoardSubAssembly(W, merged, boardName, design, doc, variantId, opts, notes) {
    const STEP = G.WaffleSTEP, FF = G.WaffleFlexFold, defs = new Map((design.library || []).map(d => [d.id, d]));
    G.WafflePartModels?.fill?.(design);
    let canFold = false;
    if (FF?.hasBends?.(doc)) {
      try { const P = FF.plan(doc, defs); canFold = FF.stateOf(P, 1).some(Boolean); }
      catch { canFold = false; } // silent: probe. Fold failure is noted by WaffleSTEP.model.
    }
    const m = STEP.model(design, doc, {components: opts.components !== false, generated: opts.generated !== false, models: opts.models !== false,
      copper: !!opts.copper, silk: !!opts.silk, holes: opts.holes !== false, vias: !!opts.vias, fold: canFold ? 1 : 0, variant: variantId});
    const stretched = p => p.model.placement.scale?.some((s, k, by) => Math.abs(s / by[0] - 1) > 1e-6);
    const mergedModel = p => {
      const {data, text, placement: {scale = [1]}} = p.model, key = text || data;
      let sizes = merged.get(key);
      if (!sizes) merged.set(key, sizes = new Map());
      const box = stretched(p) && STEP.extentOf(text), by = box ? scale.join() : scale[0];
      if (!sizes.has(by)) {
        const [x0, y0, z0, x1, y1, z1] = (box || []).map((v, k) => v * scale[k % 3]);
        sizes.set(by, box ? [W.solidProduct(p.name || p.ref, "", [{loops: boxLoop([x0, y0, z0, x1, y1, z1]), z0, z1}], p.color)] : W.copy(data, by));
      }
      return sizes.get(by);
    };
    const sub = W.assembly(boardName, "PCB sub-assembly"), used = new Map(), owners = new Map(), solids = STEP.boardSolids(m);
    for (const b of solids) {
      const k = (used.get(b.name) || 0) + 1, own = b.name + (k > 1 ? " " + k : "");
      used.set(b.name, k); used.set(own, 1);
      const bp = W.solidProduct(solids.length > 1 ? boardName + " " + own : boardName + " PCB", b.stiffener ? "Stiffener" : "Printed circuit board", [b], b.color || m.board.color);
      W.place(sub, bp, own, own, undefined, doc.id);
    }
    for (const p of m.parts) {
      const desc = [p.value, p.name].filter(Boolean).join(" · ");
      if (p.ownerPlacement) {
        if (!owners.has(p.id)) {
          const owner = W.assembly(p.ref, desc);
          owners.set(p.id, owner);
          W.place(sub, owner, p.ref, p.ref, p.ownerPlacement, p.id);
        }
        const world = p.model ? matrixPlacement(mulMat(p.matrix, p.model.placement.rigid)) : p.placement;
        const kids = p.model ? mergedModel(p) : [W.solidProduct(p.bodyName, desc, [p.body], p.color)], at = relativePlacement(p.ownerPlacement, world);
        kids.forEach((child, i) => W.place(owners.get(p.id), child, p.bodyRecord + (i ? "-" + (i + 1) : ""), p.bodyName, at));
      } else if (p.source === "model") {
        const wrap = W.assembly(p.ref, desc);
        mergedModel(p).forEach((mm, i) => W.place(wrap, mm, p.ref + "-model" + (i ? "-" + (i + 1) : ""), p.name || p.ref, p.model.placement));
        W.closeAssembly(wrap);
        W.place(sub, wrap, p.ref, p.ref, p.placement, p.id);
      } else {
        W.place(sub, W.solidProduct(p.ref, desc, [p.body], p.color), p.ref, p.ref, p.placement, p.id);
      }
    }
    for (const owner of owners.values()) W.closeAssembly(owner);
    for (const l of m.layers) W.place(sub, W.solidProduct(boardName + " " + l.name, l.kind === "copper" ? "Copper" : "Silkscreen", l.prisms, l.color), l.name, l.name);
    const e = doc.mcad?.enclosure, attached = G.WaffleMCADStep?.current?.(doc), encText = typeof e?.text === "string" ? e.text : attached?.text;
    if (opts.enclosures !== false && typeof encText === "string") {
      try {
        const data = STEP.readModel(encText), off = Array.isArray(e?.offset) ? e.offset.map(v => +v || 0) : Array.isArray(attached?.offset) ? attached.offset.map(v => +v || 0) : [0, 0, 0];
        const rz = (+(e?.rz ?? attached?.rz) || 0) * D2R, pl = placement(off, Z, [Math.cos(rz), Math.sin(rz), 0]), eName = e?.name || attached?.name || "Enclosure";
        const copied = W.copy(data, 1);
        copied.forEach((c, i) => W.place(sub, c, eName + (i ? "-" + (i + 1) : ""), eName, pl));
      } catch (err) { notes.push(boardName + ": enclosure could not be exported (" + err.message + ")."); } // silent: probe. Reported in notes.
    }
    W.closeAssembly(sub);
    for (const note of m.notes) notes.push(boardName + ": " + note);
    return sub;
  }

  function step(product, children, opts = {}, tell = null) {
    const t0 = now(), S = G.WaffleAssembly, F = G.WaffleAssemblyFit, variant = opts.variant ?? null;
    const {selected, flat: {model, name: variantName}} = S.select(product, children, {variant});
    const {matrices} = F.poses(product, children, {variant});
    const byPath = new Map(selected.map(s => [s.path[0], s]));
    const placedPaths = [...matrices.keys()].filter(p => byPath.has(p)).sort(order);
    const extraGroups = (opts.cables !== false || opts.parts !== false)
      ? F.cableBodies(product, children, {variant}).filter(g => g.parts?.length && (g.run ? opts.cables !== false : opts.parts !== false))
      : [];
    if (!placedPaths.length && !extraGroups.length) fail("No boards in this product have a position. Place at least one board before exporting STEP.");

    const W = createContext(), merged = new Map(), boardDefs = new Map(), usedNames = new Set(), usedOcc = new Set(), notes = [];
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
      W.place(top, sub, occId, instName, matrixPlacement(matrices.get(path)), path);
      tell?.({index: ++done, total: totalSteps, label: instName});
    }

    let cables = 0, looseParts = 0;
    for (const g of extraGroups) {
      const isCable = !!g.run, gName = freeName(g.name || (isCable ? "Cable" : "Part"), usedNames);
      const sub = W.assembly(gName, isCable ? "Cable" : "Loose part");
      for (const p of g.parts) {
        const cp = W.solidProduct(p.bodyName || gName, p.name || "", [p.body], p.color);
        W.place(sub, cp, p.bodyRecord || p.bodyName || "part", p.bodyName || gName, matrixPlacement(p.matrix));
      }
      W.closeAssembly(sub);
      W.place(top, sub, freeName(gName, usedOcc), gName, undefined, g.run || g.part);
      if (isCable) cables++; else looseParts++;
      tell?.({index: ++done, total: totalSteps, label: gName});
    }

    W.closeAssembly(top);
    const file = String(opts.fileName || safeName(prodName) + ".step");
    const frame = "Millimetres, right-handed, Y up, Z up. Z = 0 is the product origin plane.";
    const res = W.finish(file, frame, opts);
    lastFile = file;
    step.last = {entities: res.entities, faces: res.faces, instances: res.instances, uniqueBoards: boardDefs.size,
      placedBoards: placedPaths.length, cables, looseParts, bytes: res.text.length, ms: Math.round((now() - t0) * 10) / 10, notes};
    return res.text;
  }

  let lastFile = "";
  function exportStep(product, children, opts = {}, tell = null) {
    const data = step(product, children, opts, tell);
    return {name: lastFile, data, stats: {...step.last}, notes: step.last.notes};
  }

  return Object.freeze({step, export: exportStep});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyStep;
