"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// The 3D body of a placed part and how high it stands: for the scene (step-export.js), the Height rule and the exchanges.
//
//   WafflePartBody.heights(project, doc, defs, {variant, live}) -> part => {height, reason, sides}
//
// The height is that of the top of the part's 3D body above the board face it stands on, as Altium measures it: a STEP model
// by its shape as placed, an extruded body by its stored height. A part without a body has its component height (its own, its
// symbol's or footprint's, or a Height parameter). An estimate from the package name is not a height here.
globalThis.WafflePartBody = (() => {
  function parseLength(v) {
    const mm = typeof v === "number" ? v : globalThis.Waffle?.units?.parse?.(v, "mm");
    return mm > 0 && mm < 1000 ? mm : null;
  }
  const HEIGHT_KEYS = ["HEIGHT", "COMPONENT HEIGHT", "BODY HEIGHT", "MAX HEIGHT", "3D HEIGHT", "PACKAGE HEIGHT"];
  // The placed model (including its height) belongs to the original package.
  // Keep variant values and parameters when switching to an alternate body, which lies as the part's own would.
  function modelPart(project, doc, item, defs, variant) {
    const variants = globalThis.WaffleVariants;
    const altDef = globalThis.Waffle.pcbMirror.inPlaceOf(variants?.modelDef(project, item, defs, variant), defs.get(item.def), defs, item.layer === "Bottom");
    const display = variants?.displayItem(project, doc, item, defs, variant) || item;
    return {altDef, item: altDef && item.model3d ? Object.create(globalThis.WafflePackedBoard.plain(display), {model3d: {value: null}}) : display};
  }
  // The 3D body a placed part shows: its own body records before its footprint's, and only without any the model it names.
  // A variant's alternate brings all of its own. {def, fp, item (as shown), altDef, altFp, mDef (the definition shown),
  // records (empty when all are hidden), owners: whose bodyModels hold the records' STEP files, first to last, m3: that model, as placed, defM3, models: m3 and the
  // footprint's others (modelsOf)}; null without a footprint.
  function bodySource(project, doc, i, defs, variant) {
    const W = globalThis.Waffle, footprint = def => W?.resolveFootprint ? W.resolveFootprint(def, i) : def?.footprint;
    const def = globalThis.WafflePCBAppearance?.readDefinition(defs, i.def, doc, i) ?? defs.get(i.def), fp = footprint(def);
    if (!fp) return null;
    const {altDef, item} = modelPart(project, doc, i, defs, variant), altFp = altDef ? footprint(altDef) : null, own = !altDef && !!i.bodies3d?.length;
    const ownM3 = (d, f) => (!d?.footprint || f === d.footprint ? d?.model3d : null) || f?.model3d || null;
    const records = altDef ? altFp?.bodies3d : own ? i.bodies3d : fp.bodies3d, defM3 = altDef ? ownM3(altDef, altFp) : ownM3(def, fp);
    const mDef = altDef || def, m3 = records?.length ? null : W.pcbMirror.modelOn(item, mDef, defM3, defs);
    const fpOwned = own && i.bodies3d.some(b => b.type === "step") && i.bodies3d.every(b => b.type !== "step" || b.footprintModel === true);
    return {def, fp, item, altDef, altFp, mDef, records: records?.length ? records.filter(b => b?.hidden !== true) : null, own,
      owners: altDef ? [altFp] : own ? (fpOwned ? [fp] : [doc, fp]) : [fp], defM3, m3, models: modelsOf(item, m3, defM3, altFp || fp)};
  }
  // Normalized iterable list of resolved 3D model entries for a bodySource.
  function resolvedModels(source) {
    if (!source) return [];
    if (Array.isArray(source.models) && source.models.length) return source.models.filter(Boolean);
    if (Array.isArray(source.models3d) && source.models3d.length) return source.models3d.filter(Boolean);
    return source.m3 ? [source.m3] : [];
  }
  // The STEP file a body record names, in its owners' catalogues ([Map id -> asset]): {asset, at: which of them}, or null.
  // An entry that shares a file (assetId) which is not there gives {named}, the entry.
  // idOrBody may be a modelId string or a body record ({modelId, footprintModel}); footprintModel resolves against the
  // footprint catalogue only (last owner when [doc, fp]) so doc.bodyModels cannot shadow Format-2 native footprint assets.
  function bodyAsset(files, idOrBody) {
    const id = typeof idOrBody === "string" ? idOrBody : idOrBody?.modelId;
    const fpOnly = typeof idOrBody === "object" && idOrBody?.footprintModel === true && files.length > 1;
    let named = null;
    for (let at = fpOnly ? files.length - 1 : 0; at < files.length; at++) {
      const assets = files[at], a = assets.get(id), asset = a?.assetId ? assets.get(a.assetId) : a;
      if (asset) return {asset, at};
      named = a || named;
    }
    return named && {named};
  }
  // owner -> its catalogue, made once for each owner.
  function catalogues() {
    const made = new Map();
    return owner => { if (!made.has(owner)) made.set(owner, new Map((owner?.bodyModels || []).map(a => [a.id, a]))); return made.get(owner); };
  }
  // The STEP text of a part's model: inline, in project.blobs (format 1.4), WaffleLibraryStore, or non-mutating WafflePartModels.kept.
  const modelText = (project, m3) => [m3?.stepText, project?.blobs?.[m3?.sha256]?.stepText, globalThis.WaffleLibraryStore?.stepTextOf?.(project, m3), globalThis.WafflePartModels?.keptOf?.(m3?.holder || m3)?.stepText].find(t => typeof t === "string") ?? null;
  // A model's file that KiCad finds through a folder of its own (kicad-records.js modelPath), "${KICAD10_3DMODEL_DIR}/R.3dshapes/R.step", for
  // a slot (a model3d, or a row of a catalogue) that holds no file itself; "" for any other. kicad-models.js opens it.
  const normLink = s => String(s || "").replace(/\\/g, "/");
  const linkOf = slot => {
    if (!slot || slot.model || slot.sha256 || slot.assetId || typeof slot.stepText === "string" || typeof slot.zlib === "string") return "";
    if (slot.link) return normLink(slot.link);
    const f = normLink(slot.file);
    return /^\$\{\w+\}\//.test(f) ? f : "";
  };
  const isProjectLink = link => /^\$\{KIPRJMOD\}\//i.test(normLink(link));
  // Copy model3d (including any footprint bodyModels referenced by model3d.more) from one definition onto another.
  function cloneModels(fromDef, toDef) {
    if (!fromDef || !toDef) return;
    const clone = v => JSON.parse(JSON.stringify(v));
    const srcM3 = fromDef.model3d ?? fromDef.footprint?.model3d;
    if (srcM3 != null && toDef.model3d == null) toDef.model3d = clone(srcM3);
    const more = (toDef.model3d ?? toDef.footprint?.model3d)?.more, srcModels = fromDef.footprint?.bodyModels;
    if (Array.isArray(more) && more.length && Array.isArray(srcModels) && srcModels.length && toDef.footprint) {
      const dst = toDef.footprint.bodyModels ||= [], have = new Set(dst.map(m => m?.id));
      const want = new Set(more.map(m => m?.modelId).filter(Boolean));
      for (const m of srcModels) if (want.has(m.id) && m.assetId) want.add(m.assetId);
      for (const m of srcModels) if (want.has(m.id) && !have.has(m.id)) { dst.push(clone(m)); have.add(m.id); }
    }
  }
  // The poses of the other models of a footprint when its first one, `from`, stands as `to`: they go along with it.
  function along(from, to) {
    const same = ["offset", "rotation"].every(k => [0, 1, 2].every(i => (from[k]?.[i] || 0) === (to[k]?.[i] || 0)));
    if (same) return pose => pose;
    const T = globalThis.WaffleGeometry.affine3D, A = T.pose(from.offset, from.rotation).rigid, B = T.pose(to.offset, to.rotation).rigid, r9 = v => Math.round(v * 1e9) / 1e9 + 0;
    const turn = v => T.direction(B, [0, 4, 8].map(k => A[k] * v[0] + A[k + 1] * v[1] + A[k + 2] * v[2]));
    return pose => {
      const {rigid: C} = T.pose(pose.offset, pose.rotation), axes = [0, 4, 8].flatMap(k => [...turn([C[k], C[k + 1], C[k + 2]]), 0]);
      return {...pose, offset: turn([12, 13, 14].map(k => C[k] - A[k])).map((v, k) => r9(v + B[12 + k])), rotation: T.angles(axes)};
    };
  }
  /** Every model of a part as placed, the first one (m3) and the footprint's others (KiCad lets a footprint have several): each as m3 is,
   *  with holder, the catalogue row that has its file. from: the footprint's model3d as stored; fp has the files. A model of the part's
   *  own (item) takes the place of all that its footprint has, but a copy of the footprint's first one (up to 0.8.9 a height stored it) is a pose. */
  function modelsOf(item, m3, from, fp) {
    const M = globalThis.Waffle.pcbMirror;
    if (!m3 || !from?.more?.length || M.modelHolder(item, from) !== from && !M.sameModel(item.model3d, from)) return m3 ? [m3] : [];
    const place = along(from, m3), files = [catalogues()(fp)];
    return [m3, ...from.more.map(({modelId, ...pose}) => {
      const found = bodyAsset(files, modelId), holder = found?.asset || found?.named || {id: modelId}, {id, ...file} = holder;
      return {...file, ...place(pose), ...(m3.flip && {flip: m3.flip}), holder};
    })];
  }
  /** The models (or body records) that an Altium file shows, which has no hidden and no scaled ones; say(note) tells what is different. */
  function altiumModels(models, say) {
    return models.filter(m => {
      if (m.hidden) say("A hidden 3D model was left out: an Altium file cannot hide one.");
      else if (globalThis.WaffleGeometry.affine3D.pose(m.offset, m.rotation, m.scale).scale) say("A scaled 3D model was written at its own size: an Altium file has no scale for it.");
      return !m.hidden;
    });
  }
  // Why a model that is not here is not, after its name.
  const lacking = slot => linkOf(slot) ? "was not found in a KiCad 3D model folder." : slot?.model ? "was not read from the project." : "is not in the project.";
  // The note of an Altium file for such a one; whose: "A component's".
  const omitted = (slot, whose, corrupt) => linkOf(slot) ? "The 3D model " + linkOf(slot) + " " + lacking(slot) : whose + " STEP model payload was " + (corrupt ? "corrupt" : "unavailable") + " and omitted.";
  // The stored object that holds a model (one of source.models) as the scene reads it: its text, or the packed bytes of a file that is not UTF-8.
  function fileHolder(project, src, m3 = src.m3) {
    const {item, defM3} = src;
    const text = modelText(project, m3), holds = m => m && (text != null ? m.stepText === text : m.zlib && m.zlib === m3.zlib);
    return [project?.blobs?.[m3.sha256], m3.holder, item.model3d, defM3, m3].find(holds);
  }
  function paramHeight(item, def) {
    const fp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, item) : def?.footprint;
    for (const v of [item.height, item.model3d?.height, def?.height, fp?.height]) { const h = parseLength(v); if (h) return h; }
    for (const table of [item.parameters, def?.parameters, fp?.parameters]) {
      if (!table || typeof table !== "object") continue;
      for (const [k, v] of Object.entries(table)) if (HEIGHT_KEYS.includes(String(k).toUpperCase().replace(/[_\s]+/g, " ").trim())) { const h = parseLength(v); if (h) return h; }
    }
    return null;
  }

  // Whether nothing stands where a part is: it is left out of the bill of materials, or a net tie, and has no body, no model and
  // no height (a fiducial, a test point). shown: its bodySource.
  function isEmpty(part, shown) {
    const def = shown.mDef, item = shown.item || part, kind = String(item.componentKind ?? def?.componentKind ?? "");
    if (!shown.fp || shown.records || shown.m3 || paramHeight(item, def)) return false;
    return globalThis.Waffle.partParameters.notInBOM(item, def) || /^(3|net ?tie)$/i.test(kind) || globalThis.WaffleNetTies.isTieDef(def);
  }

  // ---------------------------------------------------------------- height
  const UNREAD = "3D model missing or not readable", PARTLY = "STEP model only partly read", LATER = "3D model not measured yet", NONE = "no 3D body or height";
  // Why the scene lacks a body (its `missing`), beside UNREAD: a record of another kind or without an outline, or no body at all.
  const UNDRAWN = "a 3D body that Waffle cannot draw", NO_BODY = "no 3D body";
  // Whether a reading of a STEP file lacks something: every note but the one on approximated faces tells of a face that is
  // missing or drawn flat, an edge drawn straight, or a solid that is not there.
  const partlyRead = r => (r?.notes?.length || 0) > (r?.stats?.approximated ? 1 : 0);
  // The extents of STEP files, read once: digest of the content -> {box, partly}, box null when it cannot be read. The digest
  // is kept with the object that holds the content, so that neither outlives its project here.
  const extents = new Map(), digests = new WeakMap();
  function digestOf(content, holder) {
    let d = digests.get(holder);
    if (d?.content !== content) digests.set(holder, d = {content, key: globalThis.WaffleGeometry.textDigest(content) + ":" + content.length});
    return d.key;
  }
  const measured = r => ({box: r?.parts?.length && r.bbox ? [...r.bbox] : null, partly: partlyRead(r)});
  // holder: a catalogue's asset or a part's model, {zlib or stepText} or a reference to a file ({model}, part-models.js).
  function extent(holder, live) {
    const learnt = ask => globalThis.WafflePartModels?.shape(holder, ask);
    if (!holder.zlib && !holder.stepText) {
      const shape = learnt(live);
      return shape || !live ? measured(shape) : null;
    }
    const key = digestOf(holder.zlib || holder.stepText, holder);
    if (!extents.has(key)) {
      let r = learnt(live);
      if (live && !r) return null;
      if (!r) try { const t = holder.stepText || globalThis.WaffleImportFormats?.stepText(holder); r = t ? globalThis.WaffleSTEP?.reading(t) : null; } catch { r = null; } // silent: probe. The height tells of a model without an extent.
      if (extents.size >= 512) extents.delete(extents.keys().next().value);
      extents.set(key, measured(r));
    }
    return extents.get(key);
  }
  // part => {height, reason, sides}. sides: the top of what stands on each face, {Top, Bottom}; height: the greatest, or null.
  // reason: why it may be lower than the part is, or is not known; null for a full answer. live: a STEP file that no full check
  // has read yet is not read now, and the body's stored height stands in for it.
  function heights(project, doc, defs, {variant = undefined, live = false} = {}) {
    const A = globalThis.WaffleGeometry.affine3D, files = catalogues();
    const top = ({box}, ...pose) => A.bounds(A.pose(...pose).matrix, box)[5];
    return part => {
      const s = Object.assign({item: part, records: part.bodies3d, owners: [doc]}, bodySource(project, doc, part, defs, variant)), sides = {};
      let reason = null;
      const stands = (side, z) => { if (Number.isFinite(z)) sides[side] = Math.max(sides[side] ?? 0, z); else reason ??= UNREAD; };
      const read = holder => {
        const e = holder?.zlib || holder?.stepText || holder?.model || linkOf(holder) ? extent(holder, live) : {box: null};
        if (!e?.box) reason = e ? UNREAD : LATER; else if (e.partly) reason ??= PARTLY;
        return e?.box ? e : null;
      };
      const own = part.layer === "Bottom" ? "Bottom" : "Top";
      for (const raw of s.records || []) {
        const b = globalThis.Waffle.pcbMirror.bodyOn(part, raw);
        const e = b.type === "step" ? read(bodyAsset(s.owners.map(files), b)?.asset) : null;
        stands(b.side === "Bottom" ? "Bottom" : "Top", e ? top(e, [0, 0, b.dz], b.rotation, b.scale) : b.maxZ);
      }
      for (const m of s.models || []) if (m.hidden !== true) {
        const e = read(fileHolder(project, s, m) || m.holder || m);
        if (e) stands(own, top(e, m.offset, m.rotation, m.scale));
      }
      if (!Object.keys(sides).length) {
        const said = [paramHeight(s.item, s.mDef), s.item.height, s.mDef?.height, (s.altFp || s.fp)?.height].find(Number.isFinite);
        if (said != null) sides[own] = said; else if (!isEmpty(part, s)) reason ??= NONE;
      }
      const all = Object.values(sides);
      return {height: all.length ? Math.max(...all) : null, reason, sides};
    };
  }

  // The Height rule (rules.js) for every placed part: ruleOf(part) -> its rule, least(v) and most(v): the limits with their
  // tolerance. A part whose rule sets no limit it can break is not measured.
  function drc(doc, defs, {ruleOf, least, most, flag, skip, project, live}) {
    const height = heights(project, doc, defs, {live}), missed = new Map();
    for (const part of doc.items) if (part.kind === "part") {
      const r = ruleOf(part), floor = r && least(r.min);
      if (!r || r.max == null && !(floor > 0)) continue;
      const {height: h, reason} = height(part);
      if (reason) missed.set(reason, [...missed.get(reason) || [], part]);
      if (h == null) continue;
      const low = h + 1e-5 < floor;
      if (low || r.max != null && h - 1e-5 > most(r.max)) flag(r, {id: part.id, title: part.ref || "Component", what: "Component height", at: [part.x, part.y], actual: h, required: low ? r.min : r.max, limit: low ? "min" : "max"});
    }
    for (const [reason, parts] of missed) skip("Height is not checked in full", parts, reason);
  }

  // ---------------------------------------------------------------- 2D footprint body outline (shared by STEP and Gerber X3)
  const TAU = 2 * Math.PI, D2R = Math.PI / 180;
  const L = (a, b) => ({a, b});
  const ARC = (c, r, a, b, ccw) => ({a, b, c, r, ccw: !!ccw});
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const up = p => [p[0], -p[1]];
  function sweep(s) {
    let d = Math.atan2(s.b[1] - s.c[1], s.b[0] - s.c[0]) - Math.atan2(s.a[1] - s.c[1], s.a[0] - s.c[0]);
    if (s.ccw) { while (d <= 1e-12) d += TAU; while (d > TAU) d -= TAU; } else { while (d >= -1e-12) d -= TAU; while (d < -TAU) d += TAU; }
    return d;
  }
  function circleLoop(c, r, ccw = true) {
    const e = [c[0] + r, c[1]], w = [c[0] - r, c[1]];
    return [ARC(c, r, e, w, ccw), ARC(c, r, w, e, ccw)];
  }
  function loopArea(loop) {
    let a = 0;
    for (const s of loop) {
      a += (s.a[0] * s.b[1] - s.b[0] * s.a[1]) / 2;
      if (s.c) { const t = sweep(s); a += s.r * s.r / 2 * (t - Math.sin(t)); }
    }
    return a;
  }
  const reverseLoop = loop => loop.slice().reverse().map(s => s.c ? ARC(s.c, s.r, s.b, s.a, !s.ccw) : L(s.b, s.a));
  const orient = (loop, ccw) => (loopArea(loop) > 0) === ccw ? loop : reverseLoop(loop);
  function polyLoop(points) {
    const p = points.filter((q, i, a) => dist(q, a[(i + a.length - 1) % a.length]) > 1e-7);
    if (p.length < 3) return null;
    return p.map((q, i) => L(q, p[(i + 1) % p.length]));
  }
  function flattenLoop(loop, tol, out = [], info = null) {
    for (const s of loop) {
      out.push(...s.a);
      info?.push(s.c ? s : null);
      if (!s.c) continue;
      const start = Math.atan2(s.a[1] - s.c[1], s.a[0] - s.c[0]) / D2R;
      const edge = {kind: "arc", center: up(s.c), radius: s.r, start, sweep: sweep(s) / D2R};
      const points = globalThis.WaffleGeometryCurves.flatten([edge], tol);
      for (let i = 1; i < points.length - 1; i++) { out.push(points[i][0], -points[i][1]); info?.push(s); }
    }
    return out;
  }
  function loopBounds(loop, b = [Infinity, Infinity, -Infinity, -Infinity]) {
    for (const s of loop) {
      const pts = s.c ? [[s.c[0] - s.r, s.c[1] - s.r], [s.c[0] + s.r, s.c[1] + s.r]] : [s.a, s.b];
      for (const p of pts) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }
    }
    return b;
  }
  function weld(loop) {
    const out = loop.filter(s => s.c || dist(s.a, s.b) > 1e-7).map(s => ({...s}));
    for (let i = 0; i < out.length; i++) {
      const s = out[i], n = out[(i + 1) % out.length];
      const p = n.c ? n.a : s.b;
      s.b = p; n.a = p;
    }
    return out.length >= 2 ? out : null;
  }
  function shapeLoop(contour) {
    const S = globalThis.WaffleBoardShape, segs = [];
    for (const g of contour) {
      if (g.kind === "line") { segs.push(L(up(g.a), up(g.b))); continue; }
      if (g.kind === "ellipseArc") {
        const pts = globalThis.WaffleGeometryCurves.flatten([g], 0.005).map(up);
        for (let i = 1; i < pts.length; i++) segs.push(L(pts[i - 1], pts[i]));
        continue;
      }
      const center = g.center ?? g.c, c = up(center), r = g.radius ?? g.r, d = g.sweep ?? S.sweep(g), ccw = d > 0;
      const a = up(S.pointAt(center, r, g.start));
      if (Math.abs(d) === 360) {
        const m = up(S.pointAt(center, r, g.start + d / 2));
        segs.push(ARC(c, r, a, m, ccw), ARC(c, r, m, a, ccw));
      } else {
        const b = up(S.pointAt(center, r, g.start + d));
        if (dist(a, b) < 1e-6) continue;
        segs.push(ARC(c, r, a, b, ccw));
      }
    }
    return weld(segs);
  }
  const COURTYARD = l => /court|crtyd/i.test(l || "") || /^mechanical\s*15$/i.test(l || "");
  const BODY = (l, s) => /body|3d|assembly|package|fab/i.test(l || "") || /^mechanical\s*13$/i.test(l || "") || s?.style === "package";
  function simple(pts) {
    const n = pts.length;
    if (n > 256) return false;
    const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const a = pts[i], b = pts[(i + 1) % n], c = pts[j], d = pts[(j + 1) % n];
      if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return false;
    }
    return true;
  }
  function bodyLoop(fp) {
    const b = [Infinity, Infinity, -Infinity, -Infinity], pads = (fp.pads || []).map(p => {
      const w = p.w || p.diameter || 0, h = p.h || p.diameter || 0, c = Math.abs(Math.cos((p.angle || 0) * D2R)), s = Math.abs(Math.sin((p.angle || 0) * D2R)), r = Math.max(w, h) / 2;
      b[0] = Math.min(b[0], p.x - r); b[1] = Math.min(b[1], -p.y - r); b[2] = Math.max(b[2], p.x + r); b[3] = Math.max(b[3], -p.y + r);
      return [p.x, -p.y, (w * c + h * s) / 2, (w * s + h * c) / 2];
    });
    const over = (box, [x, y, w, h]) => x + w > box[0] && x - w < box[2] && y + h > box[1] && y - h < box[3];
    /** @type {[number, number, number, number]} */
    const middle = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, 0, 0];
    const terminal = loop => { const box = loopBounds(loop); return pads.length > 1 && pads.filter(p => over(box, p)).length === 1 && !over(box, middle); };
    const corners = loop => { const f = flattenLoop(loop, 0.02); return Array.from({length: f.length / 2}, (_, i) => [f[2 * i], f[2 * i + 1]]); };
    for (const [from, test] of /** @type {[string, (s: any) => boolean][]} */ ([["outline", s => BODY(s.layer, s)], ["courtyard", s => COURTYARD(s.layer)]])) {
      let best = null, bestArea = 0;
      const drawn = [], strokes = new Map();
      const offer = loop => { const a = loop ? Math.abs(loopArea(loop)) : 0; if (loop) drawn.push(...corners(loop)); if (a > bestArea + 1e-9) { best = loop; bestArea = a; } };
      for (const s of fp.shapes || []) {
        if (!test(s)) continue;
        if (s.kind === "circle" && s.r > 0) offer(circleLoop([s.x, -s.y], s.r));
        else if (s.kind === "path" && s.points?.length >= 2) {
          const pts = s.points.map(up);
          if (!s.closed && !s.fill && dist(pts[0], pts.at(-1)) >= 1e-6) {
            drawn.push(...pts);
            if (!strokes.has(s.layer)) strokes.set(s.layer, []);
            strokes.get(s.layer).push(...globalThis.WaffleBoardShapeSources.itemSegments({...s, kind: "graphic"}));
            continue;
          }
          if (dist(pts[0], pts.at(-1)) < 1e-6) pts.pop();
          const clean = pts.filter((q, i, a) => dist(q, a[(i + a.length - 1) % a.length]) > 1e-7);
          if (clean.length >= 3) offer(polyLoop(simple(clean) ? clean : globalThis.WaffleGeometry.convexHull(clean)));
        }
      }
      for (const segments of strokes.values()) for (const {contour} of globalThis.WaffleBoardShapeSources.chain(segments).loops) offer(shapeLoop(contour));
      if (best && terminal(best)) {
        const all = polyLoop(globalThis.WaffleGeometry.convexHull(drawn));
        if (!terminal(all)) offer(all); else if (!fp.shapes.some(s => test(s) && s.style === "package")) best = null;
      }
      if (best && bestArea > 1e-4) return {loop: orient(best, true), from};
    }
    if (!(b[2] - b[0] > 1e-3 && b[3] - b[1] > 1e-3)) return null;
    return {loop: polyLoop([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]), from: "pads"};
  }

  return Object.freeze({parseLength, paramHeight, bodySource, resolvedModels, bodyAsset, catalogues, linkOf, isProjectLink, cloneModels, modelsOf, altiumModels, lacking, omitted, modelText, fileHolder, isEmpty, extent, heights, drc, partlyRead, UNREAD, PARTLY, LATER, UNDRAWN, NO_BODY,
    L, ARC, dist, up, sweep, circleLoop, loopArea, reverseLoop, orient, polyLoop, flattenLoop, loopBounds, weld, shapeLoop, bodyLoop});
})();
