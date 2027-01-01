"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("./copper.js");

// Revisioned board & panel geometry resolver shared by editor, workers and output jobs.
globalThis.WaffleResolvedGeometry = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, bindings = new WeakMap(), views = new WeakMap(), lineage = new WeakMap();
  const pourCopies = new WeakMap(), copperBoxes = new WeakMap();
  const historyLimit = 24, historyRows = 4096, bulkRows = 2000, noRegions = Object.freeze([]), EMPTY_BORES = Object.freeze({query: () => []});
  const filmFields = ["maskExpansion", "pasteExpansion", "overrideExpansions", "tentVias", "tentTop", "tentBottom"];
  const FIXED_LAYERS = new Set(["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"]);
  let generation = 0;

  const module = name => { const api = G[name]; if (!api) throw Error(name + " is required to resolve board geometry"); return api; };
  const service = (slot, label) => { const api = Host.get(slot); if (!api) throw Error(label + " is required to resolve board geometry"); return api; };
  const curves = () => module("WaffleGeometryCurves"), material = () => module("WaffleGeometryMaterial");
  const clone = v => G.Waffle.clone(G.WafflePackedBoard.plain(v));
  const immutable = v => { if (v && typeof v === "object" && !Object.isFrozen(v)) { for (const c of Array.isArray(v) ? v : Object.values(v)) immutable(c); Object.freeze(v); } return v; };
  const noDrilling = immutable({bores: [], diagnostics: []});
  const ownerKey = k => JSON.stringify([k.documentId, k.instancePath, k.kind, k.kind === "item" ? k.id : null]);
  const featureKey = k => JSON.stringify([k.member, k.role, k.layer]), occurrenceKey = o => JSON.stringify([o.documentId, o.instancePath]);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const sameFeature = (a, b) => a.layer === b.layer && a.role === b.role && same(a.member, b.member);
  const intersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  const boxOf = () => [Infinity, Infinity, -Infinity, -Infinity], grow = (b, f) => [b[0] - f, b[1] - f, b[2] + f, b[3] + f];
  const toLines = (pts, close = false) => curves().lineEdges(close && pts.length > 2 && (pts[0][0] !== pts.at(-1)[0] || pts[0][1] !== pts.at(-1)[1]) ? [...pts, pts[0]] : pts);
  const exactLoop = edges => edges.map(e => e.kind === "arc" ? curves().arcEdge(e) : e), region = (outer, holes = []) => ({kind: "region", islands: [{outer, holes}]});
  const bounded = (b, owner) => { if (!b.every(Number.isFinite)) throw Error("Unbounded physical geometry for " + ownerKey(owner)); return b; };
  const skipVal = v => v === undefined || typeof v === "function" || typeof v === "symbol";
  const jsonValue = v => v !== null && typeof v === "object" ? clone(v) : typeof v === "number" && !Number.isFinite(v) ? null : v;
  const copperInk = pour => { const cs = module("WafflePCBPours").contourEdges(pour); return cs[0]?.length ? region(cs[0], cs.slice(1)) : null; };
  const defaultsOf = (v = {}) => Object.freeze(Object.fromEntries(filmFields.filter(k => v[k] !== undefined).map(k => [k, v[k]])));
  const outside = v => (G.WaffleJournal?.outerOf ?? G.WaffleFixedJournal?.outerOf)?.(v, {sourceFill: false});
  const geometryRebuilds = (old, next) => !old || old.floor !== next.floor || outside(old) !== outside(next) || old.project !== next.project || old.parameters !== next.parameters;
  const copperVersion = v => v && (v.sourceFill ? v.pours + v.sourceFill : v.pours), versionKey = v => [v.floor, v.items, outside(v), copperVersion(v), v.project, v.parameters, v.library];
  const showsFields = b => [...b.groups?.values() || []].some(g => g.shown?.size);
  const liveDrag = project => { const h = Host.activeEditor(); return h?.project?.() === project && !!h.drag?.()?.before; };
  const stale = () => Object.assign(Error("The resolved board geometry revision has expired"), {name: "StaleGeometryError", code: "STALE_GEOMETRY"});
  const isFixedOrCopper = n => !n || n === "Multi" || WaffleLayers.index(n) >= 0 || FIXED_LAYERS.has(n);
  const arcsKey = pour => module("WafflePCBPours").heldField?.(pour, "arcs") || pour.arcs;
  const extent = row => row.result || (row.ext >= 0 ? row.geometry.extents.get(row.ext) : resolved(row));
  const sameJSON = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

  function mapInk(ink, transform) {
    if (!transform) return ink;
    if (ink.kind === "stroke") return {...ink, centerline: ink.centerline.map(e => curves().placeEdge(e, transform))};
    if (ink.kind === "region") return {...ink, islands: curves().placeArea(ink.islands, transform)};
    return {...ink, at: transform.at(ink.at), clockwiseDegrees: (transform.mirror ? -ink.clockwiseDegrees : ink.clockwiseDegrees) + transform.turn, mirrorLocalX: Boolean(ink.mirrorLocalX) !== Boolean(transform.mirror)};
  }
  function inkBounds(ink) {
    const C = curves(), box = boxOf();
    if (ink.kind === "stroke") { for (const e of ink.centerline) C.edgeBounds(e, box); return grow(box, ink.width / 2); }
    const placed = ink.kind === "flash" && C.flashFrame(ink);
    for (const island of ink.kind === "flash" ? ink.aperture : ink.islands) for (const e of island.outer) C.edgeBounds(C.placeEdge(e, placed), box);
    return box;
  }
  function graphic(ctx, shape, member, transform) {
    const width = module("WaffleResolvedLand").shapeStrokeWidth(shape), layer = shape.layer || "Top", net = shape.net || null;
    const role = shape.keepout || /^keep-?out/i.test(layer) ? "keepout" : /silk|overlay/i.test(layer) ? "legend" : "drawing", polarity = curves().artworkPolarity(shape);
    let outlines = 0;
    curves().artworkInk(shape, width, (ink, part) => ctx.emit(part === "outline" ? (outlines++ ? [...member, "stroke", String(outlines - 1)] : [...member, "stroke"]) : member, role, layer, mapInk(ink, transform), {polarity, net}));
  }
  function collectInk(ctx, geometry) {
    const {doc, item} = ctx, L = module("WaffleResolvedLand");
    if (!item) {
      if (geometry.copperProblem) ctx.diagnose(["pour"], geometry.copperProblem);
      const S = module("WaffleBoardShape"), shape = S.fresh(doc);
      if (geometry.panelProfile) {
        const {outer, holes, cutouts, segs} = geometry.panelProfile;
        for (const [i, c] of (segs?.outer || outer.map(pts => toLines(pts, true))).entries()) ctx.emit(["profile", String(i)], "profile", "Outline", region(exactLoop(c)));
        for (const [i, c] of [...(segs?.holes || holes.map(pts => toLines(pts, true))), ...cutouts].entries()) ctx.emit(["cutout", String(i)], "profile", "Outline", region(exactLoop(c)), {polarity: "clear"});
      } else if (shape) {
        ctx.emit([], "profile", "Outline", region(exactLoop(shape.contour)));
        for (const [i, h] of [...S.profileCutouts(shape)].entries()) ctx.emit(["cutout", String(i)], "profile", "Outline", region(exactLoop(h.contour), h.cutouts.map(exactLoop)), {polarity: "clear"});
      } else if (doc.outline?.length >= 3) ctx.emit([], "profile", "Outline", region(toLines(doc.outline, true)));
      for (const [i, pour] of (geometry.copper?.regions || noRegions).entries()) {
        const prior = ctx.priorPour?.(pour);
        if (prior) { ctx.emit(["pour", String(i)], "pour", pour.layer, null, {net: pour.net || null, source: pour, prior}); continue; }
        const ink = copperInk(pour); if (ink) ctx.emit(["pour", String(i)], "pour", pour.layer, ink, {net: pour.net || null, source: pour});
      }
      return;
    }
    if (item.kind === "track") {
      const centerline = curves().pathEdges(ctx.live ? {arc: jsonValue(item.arc), points: livePath(item)} : item); if (!centerline.length) return;
      const layer = WaffleLayers.boardLayer(item), width = L.boardStrokeWidth(item);
      if (width !== null) ctx.emit([], "track", layer, {kind: "stroke", centerline, width}, {net: item.net || null}); else ctx.diagnose([], "zero-width-track");
      for (const o of L.traceOpenings(item, layer)) ctx.emit([], o.layer.endsWith(" mask") ? "mask" : "paste", o.layer, {kind: "stroke", centerline, width: o.width});
    } else if (item.kind === "graphic") {
      if (item.dimension) { if (item.dimension.export !== false) for (const [i, g] of service("pcbDraw", "Board drawing support").dimensionPrimitives(item, {units: ctx.project.units}).entries()) graphic(ctx, g, ["dimension", String(i)]); }
      else graphic(ctx, item, []);
      for (const o of L.traceOpenings(item, item.layer)) {
        const role = o.layer.endsWith(" mask") ? "mask" : "paste";
        if (o.fill) { let outlines = 0; curves().artworkInk(o, o.width, (ink, part) => ctx.emit(part === "outline" ? (outlines++ ? ["stroke", String(outlines - 1)] : ["stroke"]) : [], role, o.layer, ink)); continue; }
        const centerline = curves().pathEdges(item); if (centerline.length) ctx.emit([], role, o.layer, {kind: "stroke", centerline, width: o.width});
      }
    } else if (item.kind === "polygon" && item.keepout) graphic(ctx, {...item, fill: true}, []);
    else if (item.kind === "part") {
      const tf = curves().artworkFrame(item), fp = Waffle.placedFootprint(ctx.defs, item, ctx.doc);
      for (const [i, s] of (fp?.shapes || noRegions).entries()) if (s.kind !== "text" && s.kind !== "label") graphic(ctx, {...s, layer: WaffleLayers.shapeLayer(item, s)}, ["artwork", String(i)], tf);
    }
  }
  function resolveDrilling(row, read = null, owner = null, keep = true) {
    if (row.drilling) return row.drilling;
    if (!["pad", "via", "part"].includes(row.item?.kind)) return noDrilling;
    const {geometry} = row, item = read || itemOf(row), {doc, defs, defaults, layers, transform, boreCopper} = geometry, M = material(), bores = [], diagnostics = [];
    owner ??= row.owner;
    M.collect({doc, defs, item, layers, defaults, copper: boreCopper,
      bore(member, value) {
        let cutter = value.cutter;
        if (transform) cutter = cutter.kind === "round" ? {...cutter, at: transform.at(cutter.at)} : {...cutter, centerline: cutter.centerline.map(e => curves().placeEdge(e, transform))};
        const bore = {...value, cutter, key: {owner, member: [...member]}};
        if (transform?.mirror) {
          bore.from = transform.layer(value.to); bore.to = transform.layer(value.from);
          const roof = geometry.substrateTop; bore.z = value.z && roof != null ? [roof - value.z[1], roof - value.z[0]] : null;
          if (value.treatment) { const {ipcSides, tented} = value.treatment; bore.treatment = {...value.treatment, ipcSides: ipcSides === "top" ? "bottom" : ipcSides === "bottom" ? "top" : ipcSides, tented: {top: tented.bottom, bottom: tented.top}}; }
        }
        if (value.operation === "backdrill") bore.primary = {owner, member: [...value.primary]};
        bores.push({bore, bounds: bounded(M.cutterBounds(bore), owner)});
      },
      diagnose(member, code) { diagnostics.push({owner, member: [...member], code}); }
    });
    const drilling = immutable({bores, diagnostics}); if (keep && keeps(row)) row.drilling = drilling; return drilling;
  }
  function resolved(row, artworkOnly = false, keep = true) {
    if (row.result) return artworkOnly ? row.result.value.features : row.result;
    const {owner, geometry} = row, item = itemOf(row), {project, doc, defs, defaults, layers, transform, landRules} = geometry;
    const features = [], nominalLands = [], diagnostics = [], boxes = artworkOnly ? null : boxOf(), affected = artworkOnly ? null : new Set();
    const extentAdd = (b, layer) => { if (!boxes) return; boxes[0] = Math.min(boxes[0], b[0]); boxes[1] = Math.min(boxes[1], b[1]); boxes[2] = Math.max(boxes[2], b[2]); boxes[3] = Math.max(boxes[3], b[3]); if (layer) affected.add(layer); };
    const priorInks = !item && !artworkOnly ? row.prior?.result?.pourInks : null, pourInks = !item && !artworkOnly ? new Map() : null;
    if (pourInks) row.prior = null;
    const ctx = {project, doc, defs, defaults, owner, item, live: row.shared, layers, landRules, priorPour: priorInks ? p => priorInks.get(p) : null,
      emit(member, role, layer, artwork, {net = null, polarity = "add", text, source, prior} = {}) {
        const ink = prior ? prior.ink : mapInk(artwork, transform), bounds = prior ? prior.bounds : bounded(inkBounds(ink), owner);
        if (source && pourInks) pourInks.set(source, {ink, bounds});
        const key = {owner, member: [...member], role, layer: transform?.layer(layer) ?? layer}, feature = {key, ink, net, polarity, bounds};
        if (text) feature.text = transform ? {...text, origin: transform.at(text.origin), clockwiseDegrees: transform.angle(text.clockwiseDegrees), mirrored: text.mirrored !== transform.mirror} : text;
        extentAdd(bounds, key.layer); features.push(feature);
      },
      nominal(member, ink) { const mapped = mapInk(ink, transform); extentAdd(bounded(inkBounds(mapped), owner)); nominalLands.push({member: [...member], ink: mapped}); },
      diagnose(member, code) { diagnostics.push({owner, member: [...member], code}); }
    };
    collectInk(ctx, geometry);
    if (!artworkOnly && item?.kind !== "track") { module("WaffleMaskOpenings").collect(ctx); service("pcbText", "Board text support").collect(ctx); }
    const {bores, diagnostics: drilling} = artworkOnly ? noDrilling : resolveDrilling(row, item, owner, keep);
    if (bores.length) { const M = material(); for (const {bore, bounds} of bores) { extentAdd(bounds); for (const l of layers) if (M.overlapsZ(bore.z, l.z)) affected.add(l.name); } }
    for (const d of drilling) diagnostics.push(d);
    let keys;
    if (features.length > 8) { keys = new Map(features.map(f => [featureKey(f.key), f])); if (keys.size !== features.length) throw Error("Duplicate resolved feature in " + ownerKey(owner)); }
    else for (let i = 1; i < features.length; i++) for (let j = 0; j < i; j++) if (sameFeature(features[i].key, features[j].key)) throw Error("Duplicate resolved feature in " + ownerKey(owner));
    if (artworkOnly) return immutable(features);
    const value = immutable({owner, features, bores: bores.map(({bore}) => bore), nominalLands});
    const result = {value, keys, bores, diagnostics: immutable(diagnostics), bounds: boxes.every(Number.isFinite) ? Object.freeze(boxes) : null,
      layers: [...affected], pourInks: pourInks && !pourInks.size && priorInks ? priorInks : pourInks};
    if (keeps(row)) { if (keep) row.result = result; else row.ext = geometry.extents.put(result, row.ext); }
    return result;
  }
  // What the rows read once keep: a box and the layers it is on, in columns. The lists of layers are few, each is held once.
  class Extents {
    constructor() { this.boxes = new Float64Array(0); this.layers = new Uint32Array(0); this.end = 0; this.free = []; this.lists = []; this.ids = new Map(); }
    put({bounds, layers}, slot = -1) {
      if (slot < 0) slot = this.free.length ? this.free.pop() : this.end++;
      if (slot >= this.layers.length) {
        const {boxes, layers: ids} = this, room = slot + (slot >> 1) + 16;
        (this.boxes = new Float64Array(4 * room)).set(boxes); (this.layers = new Uint32Array(room)).set(ids);
      }
      const key = layers.join("\u0001"); let id = this.ids.get(key);
      if (id === undefined) { this.ids.set(key, id = this.lists.length); this.lists.push(Object.freeze([...layers])); }
      for (let k = 0; k < 4; k++) this.boxes[4 * slot + k] = bounds ? bounds[k] : NaN;
      this.layers[slot] = id; return slot;
    }
    get(slot) { const box = Array.from(this.boxes.subarray(4 * slot, 4 * slot + 4)); return {bounds: Number.isNaN(box[0]) ? null : Object.freeze(box), layers: this.lists[this.layers[slot]]}; }
    misses(slot, q) { const i = 4 * slot, b = this.boxes; return b[i] > q[2] || b[i + 2] < q[0] || b[i + 1] > q[3] || b[i + 3] < q[1]; }
  }
  const dropExtent = row => { if (row?.ext >= 0) { row.geometry.extents.free.push(row.ext); row.ext = -1; } };
  function stamp(project, doc, sources, shown = false) {
    const U = G.WaffleJournal; if (!U) return null;
    const docs = [doc, ...sources.filter(s => s !== doc)], vs = docs.map(d => U.documentVersions(d, project, true) || U.verifiedDocumentVersions(d, project));
    return vs.some(v => !v) ? null : {versions: new Map(docs.map((d, i) => [d, vs[i]])), key: vs.flatMap(v => shown ? [...versionKey(v), v.others] : versionKey(v)), shown};
  }
  function pourCopy(r) {
    if (r == null || typeof r === "function" || typeof r === "symbol") return null;
    if (typeof r !== "object" || Array.isArray(r) || typeof r.toJSON === "function") return clone(r);
    const P = G.WafflePCBPours, shared = P?.heldFields?.(r) || null, copper = shared && P.copperOf(r), held = pourCopies.get(r);
    if (held) {
      let k = 0, eq = true;
      for (const key of Object.keys(r)) { const val = shared?.[key] ? copper : r[key]; if (skipVal(val)) continue; if (held.fields[k] !== key || held.fields[k + 1] !== val) { eq = false; break; } k += 2; }
      if (eq && k === held.fields.length) return held.copy;
    }
    const fields = [], copy = {};
    for (const key of Object.keys(r)) {
      if (shared?.[key]) { fields.push(key, copper); P.withCopper(copy, copper, key); continue; }
      const val = r[key]; if (skipVal(val)) continue;
      fields.push(key, val); copy[key] = jsonValue(val);
    }
    pourCopies.set(r, {fields, copy}); return copy;
  }
  const keepsPours = d => Array.isArray(d?.pours) && d.pours.length > 0 && typeof d.toJSON !== "function";
  function drawingCopy(d) {
    if (!keepsPours(d)) return jsonValue(d);
    const next = {}; for (const k of Object.keys(d)) if (!skipVal(d[k])) next[k] = k === "pours" ? d.pours.map(pourCopy) : jsonValue(d[k]);
    return next;
  }
  function sourceCopy(meta) {
    if (!keepsPours(meta.pcbDrawing)) return clone(meta);
    const {pcbDrawing, ...rest} = meta, copy = clone(rest);
    return Object.fromEntries(Object.keys(meta).filter(k => k === "pcbDrawing" || Object.hasOwn(copy, k)).map(k => [k, k === "pcbDrawing" ? drawingCopy(pcbDrawing) : copy[k]]));
  }
  function boardGeometry(project, doc, binding, transform, instancePath, panelProfile) {
    const {defs, defaults} = binding, {items, ...meta} = doc, source = binding.detached ? meta : sourceCopy(meta);
    G.WaffleCopper.inheritCopper(source, doc, project, project);
    const layers = immutable(material().layers(doc, project)), substrateTop = layers.find(l => l.kind === "dielectric" && l.z)?.z[1];
    return {doc: source, project, defs, defaults, layers, transform, extents: new Extents(), substrateTop, boreCopper: new Map(layers.filter(l => l.kind === "copper").map(l => [l.name, l.z])),
      landRules: module("WaffleMaskOpenings").rulesForView(doc, project), documentId: panelProfile ? binding.root.id : doc.id, instancePath: Object.freeze(instancePath), panelProfile};
  }
  const sourceBoard = (project, doc, binding, tf, ip, pp) => withCopper(boardGeometry(project, doc, binding, tf, ip, pp), project, doc, binding);
  // The board after an edit of its items or its copper alone: nothing else of it is copied, walked or compiled again.
  function copperBaseDiffers(source, authored, project) {
    const want = G.WaffleCopper.baseOf(authored, project), have = G.WaffleCopper.baseOf(source, project);
    const wantShared = want.doc !== authored, haveShared = have.doc !== source;
    return wantShared !== haveShared || (wantShared && (have.doc !== want.doc || have.project !== want.project));
  }
  function sourceBoardAgain(geometry, project, doc, binding, copperChanged) {
    const next = {}; for (const [k, f] of Object.entries(Object.getOwnPropertyDescriptors(geometry))) if (!f.get) next[k] = f.value;
    if (copperChanged || copperBaseDiffers(geometry.doc, doc, project)) {
      next.doc = copperChanged
        ? {...geometry.doc, pcbDrawing: drawingCopy(doc.pcbDrawing), sourcePourSignature: jsonValue(doc.sourcePourSignature)}
        : {...geometry.doc};
      G.WaffleCopper.inheritCopper(next.doc, doc, project, project);
    }
    return withCopper(next, project, doc, binding);
  }
  function withCopper(geometry, project, doc, binding) {
    const {doc: source, defs} = geometry, ed = Host.activeEditor(), host = !binding.detached && ed?.project?.() === project ? ed : null;
    const inspect = () => { if (!G.WaffleCopper.provider() && !G.WaffleCopper.isArtwork(doc)) throw Error("The copper geometry verifier is not loaded."); return G.WaffleCopper.inspect(doc, host?.defs?.() ?? defs, {project}); };
    const U = G.WaffleJournal, at = !binding.detached && source.pcbDrawing?.pours?.length ? U?.documentVersions?.(doc, project, true) : null;
    if (!at) return Object.assign(geometry, currentCopper(binding.outputRegions ? {state: "current", regions: binding.outputRegions} : source.pcbDrawing?.pours?.length ? inspect() : null, binding.detached));
    let held = null;
    const read = () => held ??= (() => { const v = U.documentVersions(doc, project, true); return !v || !same(versionKey(v), versionKey(at)) ? {copper: null, copperProblem: "superseded"} : currentCopper(inspect(), false); })();
    return Object.defineProperties(geometry, {copper: {get: () => read().copper, enumerable: true}, copperProblem: {get: () => read().copperProblem, enumerable: true}});
  }
  function currentCopper(report, owned) {
    if (!report || report.state === "none") return {copper: null, copperProblem: null};
    const cur = G.WaffleCopper.currentRegions(report);
    return {copper: cur.length ? {regions: owned ? cur : cur.map(pourCopy)} : null, copperProblem: report.state === "current" ? null : report.reason || report.state};
  }
  class Row {
    constructor(geometry, item, hold) {
      this.id = item?.id; this.item = item && hold === "copy" ? clone(item) : item; this.geometry = geometry;
      this.result = null; this.ext = -1; this.shared = !!item && hold === "share";
    }
    get owner() { const {documentId, instancePath} = this.geometry; return Object.freeze(this.item ? {documentId, instancePath, kind: "item", id: this.id} : {documentId, instancePath, kind: "board"}); }
  }
  // A live item for collectInk() to read. A feature freezes what it holds, so nested values are copied, but not the path of
  // a track (livePath) nor what no ink reads: a pour polygon's fields and a part's 3D bodies.
  function itemOf({item, shared}) {
    if (!shared || item.kind === "track" || item.kind === "polygon" && !item.keepout) return item;
    const out = {}, own = G.WafflePackedBoard.plain(item); for (const k of Object.keys(own)) if (k !== "bodies3d") out[k] = k === "points" ? livePath(item) : jsonValue(own[k]);
    return out;
  }
  function livePath(item) {
    const flat = [], n = G.WafflePackedBoard.readPoints(item, flat);
    return n < 0 ? jsonValue(item.points) : Array.from({length: n}, (_, i) => [jsonValue(flat[2 * i]), jsonValue(flat[2 * i + 1])]);
  }
  const rowFor = (g, item, hold = "copy") => new Row(g, item, hold), keeps = r => !r.shared || !liveDrag(r.geometry.project);
  function pathPlan({root, project, defs}) {
    if (root.kind === "pcb") return [{doc: root, instancePath: []}];
    const panel = service("panel", "Panelization support").resolvedPlacement(project, root, defs);
    return [{doc: panel.board, realDoc: root, instancePath: [], panelProfile: panel.profile}, ...panel.instances.map(i => ({doc: i.board, instancePath: i.instancePath, transform: i.transform}))];
  }
  function snapshotOccurrences(binding, doc) {
    const cached = binding.collisions?.get(doc.id); if (cached) return cached.items;
    const orig = binding.inputProject.documents.find(s => s.id === doc.id), counts = new Map();
    for (const item of doc.items) counts.set(item.id, (counts.get(item.id) || 0) + 1);
    const used = new Set(counts.keys()), aliases = new WeakMap();
    const items = doc.items.map((item, i) => {
      if (counts.get(item.id) === 1) return item;
      let id = "geometry:" + i + ":" + item.id; while (used.has(id)) id += ":";
      used.add(id); aliases.set(orig.items[i], id); return {...G.WafflePackedBoard.plain(item), id};
    });
    (binding.collisions ??= new Map()).set(doc.id, {items, aliases, counts}); return items;
  }
  function ordered(group) {
    const rows = new Map();
    for (const item of group.doc.items) { const r = group.rows.get(item.id); if (r && !rows.has(item.id)) rows.set(item.id, r); }
    for (const [id, r] of group.rows) if (!rows.has(id)) rows.set(id, r);
    group.rows = rows; group.unordered = false;
  }
  function* orderedRows(groups) { for (const g of groups.values()) { if (g.unordered) ordered(g); yield* g.rows.values(); yield g.board; } }
  function lookupOwner(binding, key) {
    const group = binding.root.kind === "pcb"
      ? (key.documentId === binding.root.id && Array.isArray(key.instancePath) && !key.instancePath.length ? binding.groups.values().next().value : null)
      : binding.groups.get(occurrenceKey(key));
    return key.kind === "item" ? group?.rows.get(key.id) : key.kind === "board" ? group?.board : undefined;
  }
  const keyedRows = b => ({owner: k => lookupOwner(b, k), *[Symbol.iterator]() { for (const r of orderedRows(b.groups)) yield [ownerKey(r.owner), r]; }});
  function unionLayers(boards) {
    const union = new Map();
    for (const ls of boards) { const met = new Map(); for (const l of ls) { const n = met.get(l.name) || 0; met.set(l.name, n + 1); union.set(JSON.stringify([l.name, n]), l); } }
    return [...union.values()];
  }
  function indexItem(g, row) {
    const {item} = row; g.rows.set(item.id, row); g.shown?.file(item, row.geometry.defs, g.doc);
    if (item.kind !== "part") return;
    let linked = g.byDefinition.get(item.def); if (!linked) g.byDefinition.set(item.def, linked = new Set()); linked.add(item.id);
  }
  const unindexItem = (g, item) => { g.byDefinition.get(item.def)?.delete(item.id); g.shown?.drop(item.id); };
  function cold(binding, plan) {
    const groups = new Map();
    for (const input of plan) {
      const {doc, realDoc = doc, instancePath, transform, panelProfile} = input;
      const geometry = sourceBoard(binding.project, doc, binding, transform, instancePath, panelProfile), board = rowFor(geometry, null);
      const group = {geometry, board, input, doc: realDoc, rows: new Map(), byDefinition: new Map(), shown: G.WaffleNoteFields?.shownIndex() ?? null};
      for (const item of doc.items) {
        if (group.rows.has(item.id)) {
          if (!binding.inputProject) throw Error("A board has duplicate authored item IDs");
          group.rows.clear(); group.byDefinition.clear(); group.shown?.clear();
          for (const loc of snapshotOccurrences(binding, doc)) indexItem(group, rowFor(geometry, loc, "own")); break;
        }
        indexItem(group, rowFor(geometry, item, binding.detached ? "own" : "share"));
      }
      groups.set(occurrenceKey(board.owner), group);
    }
    binding.groups = groups; binding.activePlan = plan; binding.layers = immutable(unionLayers([...groups.values()].map(g => g.geometry.layers)));
  }
  const changedPlacement = (doc, old, next) => !next || geometryRebuilds(old, next) || doc.kind === "pcb" && !doc.outline?.length && (old.items !== next.items || old.library !== next.library);
  function samePolygonGeometry(before, after) {
    const P = G.WafflePackedBoard;
    if (before.kind !== "polygon" || after.kind !== "polygon" || !P.has(before, "copperBasis") && !P.has(after, "copperBasis")) return false;
    const {copperBasis: a, ...ga} = P.plain(before), {copperBasis: b, ...gb} = P.plain(after);
    return a !== b && JSON.stringify(ga) === JSON.stringify(gb);
  }
  function remember(changes, before, after) {
    if (!before && !after) return;
    const key = ownerKey((after || before).owner), prev = changes.get(key);
    changes.set(key, {before: prev ? prev.before : before, after});
  }
  function allRowsChanged(before, after) {
    const changes = new Map();
    for (const [occ, prior] of before) { const next = after.get(occ); for (const [id, r] of prior.rows) remember(changes, r, next?.rows.get(id)); remember(changes, prior.board, next?.board); }
    for (const [occ, next] of after) { const prior = before.get(occ); for (const [id, r] of next.rows) if (!prior?.rows.has(id)) remember(changes, undefined, r); if (!prior) remember(changes, undefined, next.board); }
    return changes;
  }
  function journalChanges(history, index) {
    const changes = new Map(), rows = [], boards = [];
    for (let k = index; k < history.length; k++) for (const {before, after} of history[k].owners.values()) remember(changes, before, after);
    for (const {before, after} of changes.values()) { if (before?.owner.kind === "board" && after?.owner.kind === "board") boards.push([before, after]); else { if (before) rows.push(before); if (after) rows.push(after); } }
    return dirty(rows, boards);
  }
  function sameLayers(group, a, b, appended, layerNames) {
    if (a?.kind === "part" || b?.kind === "part" || a && !isFixedOrCopper(WaffleLayers.boardLayer(a))) return false;
    if (!b) return true;
    const layer = WaffleLayers.boardLayer(b);
    return isFixedOrCopper(layer) || !a && (appended instanceof Set ? appended.has(b) : appended.includes(b)) &&
      (layerNames ? layerNames.has(layer) : group.geometry.layers.some(r => r.name === layer));
  }
  function firstsStand(group, doc, delta, since, seq) {
    const U = G.WaffleJournal, M = material(), defs = group.geometry.defs ?? M.defsOf(group.input?.project);
    if (!U?.placedItems || !M.itemLayers || seq == null) return false;
    const layersOf = item => { const out = new Set(); if (item) M.itemLayers(doc, defs, item, n => { if (!isFixedOrCopper(n)) out.add(n); }); return out; };
    let F = group.firsts;
    const tracked = F?.doc === doc ? new Map([...F.first.values()].map(f => [f.item, f.at])) : null;
    const placed = tracked && U.placedItems(doc, F.seq, Infinity, tracked), now = tracked && U.placedItems(doc, since, Infinity);
    if (!placed || !now || [...F.first.values()].some(f => !tracked.has(f.item))) {
      const first = new Map(); for (let k = 0; k < doc.items.length; k++) for (const n of layersOf(doc.items[k])) if (!first.has(n)) first.set(n, {item: doc.items[k], at: k});
      group.firsts = {doc, seq, first}; return false;
    }
    for (const f of F.first.values()) f.at = tracked.get(f.item); F.seq = seq;
    const drop = () => { group.firsts = null; return false; }, firstOn = new Map([...F.first.values()].map(f => [f.item, f])), read = U.recordedSides?.(doc, since);
    if (!read?.sides || read.seq !== seq) return drop();
    for (const e of read.sides) {
      const ref = e.item, was = typeof e.was === "string" ? JSON.parse(e.was) : e.was === undefined ? null : ref;
      const la = layersOf(was), lb = e.present ? layersOf(ref) : new Set(), at = e.present ? now.get(ref) : undefined;
      for (const n of lb) { const f = F.first.get(n); if (!f || f.item === ref && (at !== undefined || !la.has(n)) || f.item !== ref && (at === undefined ? !la.has(n) : at < f.at)) return drop(); }
      if (firstOn.has(ref)) for (const n of la) if (F.first.get(n)?.item === ref && !lb.has(n)) return drop();
    }
    return true;
  }
  function holdRecorded(binding, previous, next) {
    const U = G.WaffleJournal, values = new Map();
    for (const {doc, rows} of binding.groups.values()) {
      const old = previous.versions.get(doc), v = next.versions.get(doc); if (v?.items === old?.items) continue;
      let byId = values.get(doc);
      if (!byId) {
        const read = U?.recordedSides?.(doc, old?.seq); if (!read?.sides) return false;
        values.set(doc, byId = new Map());
        for (const {item, was} of read.sides) { if (was === undefined) continue; if (typeof was !== "string") return false; const val = JSON.parse(was); byId.set(val.id, {item, value: val}); }
      }
      for (const [id, {item, value}] of byId) { const r = rows.get(id); if (r?.shared && r.item === item) { r.item = value; r.shared = false; } }
    }
    return true;
  }
  // The definitions are the live ones too. A row made before one was edited in place, and never resolved, reads it as
  // the journal recorded it; false where the journal does not know.
  function holdDefinitions(binding, since, changed) {
    const was = G.WaffleJournal?.definitionsChanged?.(since), rows = [];
    for (const g of binding.groups.values()) for (const def of changed) for (const id of g.byDefinition.get(def) || []) rows.push(g.rows.get(id));
    for (const {owners} of binding.history) for (const {before, after} of owners.values()) rows.push(before, after);
    for (const r of rows) {
      if (r?.item?.kind !== "part" || r.result || r.ext >= 0 || !changed.has(r.item.def)) continue;
      const {defs} = r.geometry, def = defs.get(r.item.def);
      if (!def || def !== binding.defs.get(r.item.def) || was && !was.has(def)) continue;
      const text = was?.get(def); if (typeof text !== "string") return false;
      defs.set(r.item.def, JSON.parse(text));
    }
    return true;
  }
  function advance(binding, next, plan, defChanges) {
    const U = G.WaffleJournal, previous = binding.stamp;
    if (!previous || !U || next.versions.get(binding.root).floor !== previous.versions.get(binding.root)?.floor || !holdRecorded(binding, previous, next)) { cold(binding, plan); return null; }
    if (plan !== binding.activePlan || [...next.versions].some(([doc, v]) => geometryRebuilds(previous.versions.get(doc), v))) { const old = binding.groups; cold(binding, plan); return allRowsChanged(old, binding.groups); }
    if (defChanges?.size && !holdDefinitions(binding, previous.versions.get(binding.root).library, defChanges)) { cold(binding, plan); return null; }
    const deltas = [];
    for (const group of binding.groups.values()) {
      const {doc, rows, input} = group, old = previous.versions.get(doc), v = next.versions.get(doc), itemsChanged = v?.items !== old?.items;
      const ordered = itemsChanged ? U.orderedItemChanges(doc, old?.seq, id => rows.has(id)) : null;
      const journal = itemsChanged && !ordered ? U.recordedChanges(doc, old?.seq) : null;
      const delta = ordered || (journal?.ids && {change: journal, append: [], reorder: true});
      if (itemsChanged && !delta) { cold(binding, plan); return null; }
      const placed = delta?.reorder ? U.placedItems?.(doc, old?.seq) : null;
      const appended = delta?.append?.length > 16 ? new Set(delta.append) : delta?.append;
      const layerNames = delta ? new Set(group.geometry.layers.map(r => r.name)) : null;
      const objectsMay = delta && ([...delta.change.ids].some(id => { const a = rows.get(id)?.item, b = delta.change.items.get(id); return ["kind", "layer", "fromLayer", "toLayer", "def"].some(k => a?.[k] !== b?.[k]) && !sameLayers(group, a, b, appended, layerNames); })
        || delta.reorder && (!placed || [...placed.keys()].some(i => !sameLayers(group, i, null, [], layerNames))));
      const defsMay = defChanges?.size && [...defChanges].some(id => group.byDefinition.has(id));
      if (defsMay) group.firsts = null; // the layers its parts had are not known any more
      const mayLayers = objectsMay && !firstsStand(group, doc, delta, old?.seq, v?.seq) || copperVersion(v) !== copperVersion(old) || defsMay;
      if (mayLayers && JSON.stringify(material().layers(input.doc, binding.project)) !== JSON.stringify(group.geometry.layers)) { const oldG = binding.groups; cold(binding, plan); return allRowsChanged(oldG, binding.groups); }
      deltas.push({group, delta});
    }
    const changed = new Map();
    for (const {group, delta} of deltas) {
      const {rows, input} = group, old = previous.versions.get(group.doc), v = next.versions.get(group.doc);
      const {doc: authored, instancePath, transform, panelProfile} = input;
      const baseChanged = !panelProfile && copperBaseDiffers(group.geometry.doc, authored, binding.project);
      if (baseChanged) {
        const nextDoc = {...group.geometry.doc};
        G.WaffleCopper.inheritCopper(nextDoc, authored, binding.project, binding.project);
        group.geometry = {...group.geometry, doc: nextDoc};
      }
      if (copperVersion(v) !== copperVersion(old) || !panelProfile && (baseChanged || (v?.items !== old?.items || defChanges?.size) && (authored.pcbDrawing?.pours?.length || group.board.geometry.copper || group.board.geometry.copperProblem))) {
        const stands = !defChanges?.size && outside(v) === outside(old);
        const nextBoard = rowFor(stands ? sourceBoardAgain(group.board.geometry, binding.project, authored, binding, copperVersion(v) !== copperVersion(old)) : sourceBoard(binding.project, authored, binding, transform, instancePath, panelProfile), null);
        nextBoard.prior = group.board.result ? group.board : group.board.prior; remember(changed, group.board, nextBoard); group.board = nextBoard;
      }
      if (baseChanged) {
        for (const [itemId, before] of rows) {
          if (before.item.kind !== "part" && before.item.kind !== "label") continue;
          const after = rowFor(group.geometry, before.item, before.shared ? "share" : "own");
          rows.set(itemId, after); remember(changed, before, after);
        }
      }
      if (defChanges?.size) {
        group.geometry = {...group.geometry, defs: binding.defs};
        for (const id of defChanges) for (const itemId of group.byDefinition.get(id) || []) {
          const before = rows.get(itemId), after = rowFor(group.geometry, before.item, before.shared ? "share" : "own");
          rows.set(itemId, after); group.shown?.file(after.item, binding.defs, group.doc); remember(changed, before, after);
        }
      }
      const shown = new Set();
      if (defChanges?.size || old?.others !== v?.others) for (const id of group.shown?.dependents([], true).keys() || []) shown.add(id);
      if (delta) {
        const {change, append, reorder} = delta, sides = [], addRow = (item, before) => { const row = rowFor(group.geometry, item, "share"); indexItem(group, row); remember(changed, before, row); return row; };
        for (const id of change.ids) {
          const before = rows.get(id), item = change.items.get(id); sides.push(before?.item, item);
          if (before) {
            unindexItem(group, before.item);
            if (!item) { remember(changed, before, undefined); rows.delete(id); }
            else { const row = rowFor(group.geometry, item, "share"); indexItem(group, row); if (samePolygonGeometry(before.item, row.item)) { row.result = before.result; row.ext = before.ext; before.ext = -1; } else remember(changed, before, row); }
          } else if (reorder && item) addRow(item, undefined);
        }
        for (const item of append) { addRow(item, undefined); sides.push(item); }
        for (const id of group.shown?.dependents(sides).keys() || []) if (!change.ids.has(id)) shown.add(id);
        if (reorder) group.unordered = true;
      }
      for (const id of shown) { const before = rows.get(id); if (!before || delta?.change.ids.has(id)) continue; const after = rowFor(group.geometry, before.item, before.shared ? "share" : "own"); rows.set(id, after); remember(changed, before, after); }
    }
    return changed;
  }
  const revision = (b, kind) => { const t = Object.freeze({projectId: b.project.id, rootId: b.root.id, kind, generation: String(++generation)}); lineage.set(t, b); return t; };

  // ---- board damage, incremental dirty boxes & views ----
  function* changedPours(before, after) {
    const kept = new Set(), source = new Map(), left = [], right = [], ink = new Map();
    for (const [r, entry] of before.pourInks || []) source.set(entry.ink, r);
    for (const f of before.value.features) if (f.key.role === "pour") left.push(f);
    for (const f of after.value.features) if (f.key.role === "pour") right.push(f);
    for (const f of left) ink.set(f.ink, f);
    for (const f of right) {
      const was = ink.get(f.ink);
      if (was && source.has(f.ink) && was.key.layer === f.key.layer && was.net === f.net && was.polarity === f.polarity && !kept.has(was)) kept.add(was); else yield f;
    }
    for (const f of left) if (!kept.has(f)) yield f;
    yield* changedFeatures(before.value.features.filter(f => f.key.role !== "pour"), after.value.features.filter(f => f.key.role !== "pour"));
  }
  function* changedFeatures(before, after) {
    const left = new Map(before.map(f => [featureKey(f.key), f])), right = new Map(after.map(f => [featureKey(f.key), f]));
    for (const id of new Set([...left.keys(), ...right.keys()])) { const a = left.get(id), b = right.get(id); if (!sameJSON(a, b)) { if (a) yield a; if (b) yield b; } }
  }
  function sameCopperInk(a, b) {
    const P = module("WafflePCBPours");
    if (!(a.layer === b.layer && (a.net || null) === (b.net || null) && a.count === b.count && (P.sameData ? P.sameData(a, b) : a.data === b.data))) return false;
    if (arcsKey(a) === arcsKey(b)) return true;
    const l = a.arcs || noRegions, r = b.arcs || noRegions; return l === r || Array.isArray(l) && Array.isArray(r) && same(l, r);
  }
  function copperBounds(pour, row) {
    const inked = row.result?.pourInks?.get(pour); if (inked) return inked.bounds;
    const P = module("WafflePCBPours"), data = P.dataKey ? P.dataKey(pour) : pour.data, arcs = arcsKey(pour), held = copperBoxes.get(pour);
    if (held && held.data === data && held.count === pour.count && held.arcs === arcs) return held.box;
    let box = null;
    if (pour.arcs?.length) { const ink = copperInk(pour); box = ink && inkBounds(ink); }
    else { const outer = P.contours(pour)[0]; if (outer?.length) { box = boxOf(); for (let i = 0; i < outer.length; i += 2) { box[0] = Math.min(box[0], outer[i]); box[1] = Math.min(box[1], outer[i + 1]); box[2] = Math.max(box[2], outer[i]); box[3] = Math.max(box[3], outer[i + 1]); } } }
    if (box) bounded(box, row.owner);
    copperBoxes.set(pour, {data, count: pour.count, arcs, box}); return box;
  }
  function boardDamage(before, after, note) {
    const a = before.geometry, b = after.geometry;
    if (!a.transform && !b.transform && !a.panelProfile && !b.panelProfile && sameJSON(a.doc.outline, b.doc.outline) && sameJSON(a.doc.boardShape, b.doc.boardShape)) {
      const prior = a.copper?.regions || noRegions, next = b.copper?.regions || noRegions;
      if (prior.length === next.length && prior.every((p, i) => p === next[i] || sameCopperInk(p, next[i]))) return;
      // Only the regions that came or went are damage. Their boxes need no resolved features.
      const left = new Map(), key = p => [p.layer, p.net || "", p.count].join("\u0000"), damage = (p, row) => { const box = copperBounds(p, row); if (box) note(p.layer, box); };
      for (const p of prior) { const k = key(p); if (left.has(k)) left.get(k).push(p); else left.set(k, [p]); }
      for (const p of next) {
        const alike = left.get(key(p)) || []; let at = alike.indexOf(p); if (at < 0) at = alike.findIndex(q => sameCopperInk(q, p));
        if (at < 0) damage(p, after); else alike.splice(at, 1);
      }
      for (const gone of left.values()) for (const p of gone) damage(p, before);
      return;
    }
    const was = resolved(before);
    if (!after.result && !after.prior?.result?.pourInks?.size && a.transform === b.transform) after.prior = before;
    for (const f of changedPours(was, resolved(after))) note(f.key.layer, f.bounds);
  }
  function dirty(rows, boards = []) {
    const owners = new Map(), layers = new Set(), bounds = new Map(), noteBounds = box => { if (box) bounds.set(box.join(","), box); };
    for (const r of rows) { const res = extent(r); owners.set(ownerKey(r.owner), r.owner); for (const l of res.layers) layers.add(l); noteBounds(res.bounds); }
    const items = immutable({layers: [...layers], bounds: [...bounds.values()]});
    if (!boards.length) return immutable({kind: "incremental", owners: [...owners.values()], layers: items.layers, bounds: items.bounds, items});
    for (const [, after] of boards) owners.set(ownerKey(after.owner), after.owner);
    let whole = null;
    const all = () => whole ??= (() => { for (const [b, a] of boards) boardDamage(b, a, (l, box) => { layers.add(l); noteBounds(box); }); return immutable({layers: [...layers], bounds: [...bounds.values()]}); })();
    return Object.freeze({kind: "incremental", owners: immutable([...owners.values()]), items, get layers() { return all().layers; }, get bounds() { return all().bounds; }});
  }
  function mayBeOnLayer({item, geometry}, layer) {
    if (!layer) return true;
    const placed = f => geometry.transform?.layer(f) ?? f;
    if (!item) return layer === "Outline" || geometry.copper?.regions.some(p => placed(p.layer) === layer);
    if (item.kind === "track" || item.kind === "graphic" && !item.dimension) { const face = item.layer || "Top"; return placed(face) === layer || module("WaffleResolvedLand").traceOpenings(item, face).some(f => placed(f.layer) === layer); }
    return item.kind !== "label" || placed(WaffleLayers.boardLayer(item)) === layer;
  }
  function makeView(binding, token, assertCurrent, changes, overlay) {
    const lookup = overlay ? k => overlay.owner(k) : k => lookupOwner(binding, k), rows = overlay ? () => overlay.values() : () => orderedRows(binding.groups), deltas = new WeakMap();
    const iterable = build => ({[Symbol.iterator]() { assertCurrent(); const src = build(); return {[Symbol.iterator]() { return this; }, next() { assertCurrent(); return src.next(); }}; }});
    function* features({layer, bounds} = {}) {
      for (const row of rows()) {
        if (!mayBeOnLayer(row, layer) || bounds && (row.result ? row.result.bounds && !intersects(row.result.bounds, bounds) : row.ext >= 0 && row.geometry.extents.misses(row.ext, bounds))) continue;
        for (const f of resolved(row).value.features) if ((!layer || f.key.layer === layer) && (!bounds || intersects(f.bounds, bounds))) yield f;
      }
    }
    let boreIndex = null;
    function viewBoreIndex() {
      const dragging = !binding.detached && liveDrag(binding.project);
      if (!dragging && boreIndex) return boreIndex;
      const all = [];
      for (const row of rows()) for (const {bore} of resolveDrilling(row).bores) all.push(bore);
      const idx = all.length ? material().cutterIndex(all) : EMPTY_BORES;
      if (!dragging) boreIndex = idx;
      return idx;
    }
    function* bores({crossesLayer, bounds} = {}) {
      const layer = crossesLayer && binding.layers.find(r => r.name === crossesLayer); if (crossesLayer && !layer) return;
      if (bounds) {
        const hits = viewBoreIndex().query(bounds);
        for (let i = 0; i < hits.length; i++) {
          const {bore} = hits[i];
          if (!layer || material().overlapsZ(bore.z, layer.z)) yield bore;
        }
        return;
      }
      for (const row of rows()) for (const {bore} of resolveDrilling(row).bores) if (!layer || material().overlapsZ(bore.z, layer.z)) yield bore;
    }
    const drillDiagnostics = () => iterable(function* () { for (const r of rows()) yield* resolveDrilling(r).diagnostics; });
    const view = Object.freeze({
      get revision() { assertCurrent(); return token; }, get layers() { assertCurrent(); return binding.layers; }, assertCurrent,
      changes(since) { assertCurrent(); if (since === token) return dirty([]); if (!since || typeof since !== "object") return {kind: "cold"}; let d = deltas.get(since); if (!d) deltas.set(since, d = changes(since)); return d; },
      owner(key, once = false) { assertCurrent(); const r = lookup(key); return r ? resolved(r, false, !once).value : undefined; },
      diagnostics() { assertCurrent(); return iterable(function* () { for (const r of rows()) yield* resolved(r).diagnostics; }); },
      features(filter) { assertCurrent(); return iterable(() => features(filter)); }, bores(filter) { assertCurrent(); return iterable(() => bores(filter)); },
      area(key, stage) {
        assertCurrent(); const r = lookup(key.owner), res = r && resolved(r);
        const f = res?.keys ? res.keys.get(featureKey(key)) : res?.value.features.find(x => sameFeature(x.key, key));
        if (!f) return Object.freeze([]);
        const occ = stage === "finished" ? binding.layers.find(o => o.name === key.layer) : null;
        const opts = occ?.kind === "copper" ? {layers: binding.layers, index: viewBoreIndex()} : binding;
        return immutable(material().featureArea(f, null, stage, opts));
      },
      layerArea(layer, stage, bounds, z) {
        assertCurrent();
        const occ = binding.layers.find(o => o.name === layer);
        if (binding.detached && occ?.kind === "copper") { const u = [...binding.groups.values()].find(g => g.board.geometry.copperProblem); if (u) throw Error("Settle copper before composing a detached copper layer (" + u.board.geometry.copperProblem + ")"); }
        const artwork = [...features({layer, bounds})].filter(f => f.key.role !== "keepout");
        if (!artwork.length) return Object.freeze([]);
        const opts = stage === "finished" && (occ?.kind === "copper" || occ?.kind === "dielectric") ? {layers: binding.layers, index: viewBoreIndex()} : binding;
        return immutable(material().layerArea(artwork, null, layer, stage, bounds, z, opts));
      }
    });
    views.set(view, {binding, token, rows: overlay || keyedRows(binding), lookup, assertCurrent, drillDiagnostics}); return view;
  }
  function filmChanges(binding, since) {
    const old = lineage.get(since);
    if (!old || since !== old.token || old.project !== binding.project || old.root !== binding.root || !old.stamp || !same(old.stamp.key, binding.stamp.key)) return {kind: "cold"};
    const altered = k => old.defaults[k] !== binding.defaults[k], mask = ["maskExpansion", "overrideExpansions", "tentVias", "tentTop", "tentBottom"].some(altered), paste = ["pasteExpansion", "overrideExpansions"].some(altered);
    const owners = [], layers = new Set(), bounds = new Map(), rel = f => mask && f.key.role === "mask" || paste && f.key.role === "paste";
    for (const cur of orderedRows(binding.groups)) {
      if (!["part", "pad", "via"].includes(cur.item?.kind)) continue;
      const a = resolved(lookupOwner(old, cur.owner)), b = resolved(cur), treat = mask && JSON.stringify(a.value.bores.map(x => x.treatment)) !== JSON.stringify(b.value.bores.map(x => x.treatment));
      let hit = treat;
      for (const f of changedFeatures(a.value.features.filter(rel), b.value.features.filter(rel))) { hit = true; layers.add(f.key.layer); bounds.set(f.bounds.join(","), f.bounds); }
      if (!hit) continue;
      owners.push(cur.owner); if (treat) for (const e of b.bores) bounds.set(e.bounds.join(","), e.bounds);
    }
    return immutable({kind: "incremental", owners, layers: [...layers], bounds: [...bounds.values()]});
  }
  function captureDefinitions(binding) {
    const versions = new Map(), defs = new Map(), changed = new Set(binding.defs?.keys()), U = G.WaffleJournal;
    for (const def of binding.project.library) {
      const version = U?.definitionVersion?.(def) ?? null, prior = binding.definitionSources?.get(def.id), sameDef = version != null && prior?.def === def && prior.version === version;
      versions.set(def.id, {def, version}); defs.set(def.id, def); if (sameDef) changed.delete(def.id); else changed.add(def.id);
    }
    binding.definitionSources = versions; binding.defs = defs; return changed;
  }
  function read(source, values, outputRegions) {
    const {kind, project, root} = source, defaults = defaultsOf(values);
    if (!project?.documents?.includes(root) || root.kind !== "pcb" && root.kind !== "panel") throw TypeError("Geometry requires a PCB or panel in the supplied project");
    if (kind === "snapshot") {
      if (liveDrag(project) || requiresRuleQuery(project, root) || !source.revision || source.revision.kind === "preview" || source.revision.projectId !== project.id || source.revision.rootId !== root.id || typeof source.revision.generation !== "string") throw stale();
      const cur = lineage.get(source.revision);
      if ((!cur && source.revision.kind !== "snapshot") || (cur && (cur.project !== project || cur.root !== root || cur.token !== source.revision))) throw stale();
      cur?.view?.assertCurrent();
      const copy = clone(project), snapshot = copy.documents.find(d => d.id === root.id), defs = new Map(copy.library.map(d => [d.id, d]));
      const targets = root.kind === "pcb" ? [root] : service("panel", "Panelization support").sourceBoards(project, root, {allowIncomplete: true});
      const cloneBaseDoc = (doc, dropPours) => {
        if (!dropPours || !doc?.pcbDrawing?.pours?.length) return clone(doc);
        const {pours, ...drawing} = doc.pcbDrawing;
        return clone({...doc, pcbDrawing: drawing});
      };
      let baseProjects = null;
      for (const orig of targets) {
        if (orig?.kind !== "pcb") continue;
        const copyIdx = project.documents.indexOf(orig);
        if (copyIdx < 0) continue;
        const base = G.WaffleCopper.baseOf(orig, project);
        if (base.doc === orig) continue;
        const dropPours = !!outputRegions && orig === root;
        let clonedBaseProj = null, clonedBaseDoc = null;
        if (base.project) {
          if (base.project === project) clonedBaseProj = copy;
          else {
            baseProjects ??= new Map();
            let entry = baseProjects.get(base.project);
            if (!entry) {
              const {library, documents, ...rest} = base.project;
              const sharedLib = library === project.library;
              const docs = (documents || []).map(d => d === base.doc ? null : cloneBaseDoc(d, d?.kind === "pcb"));
              clonedBaseProj = {...clone(rest), library: sharedLib ? copy.library : clone(library), documents: docs};
              entry = {project: clonedBaseProj, docs: new Map()};
              baseProjects.set(base.project, entry);
            }
            clonedBaseProj = entry.project;
            const idx = base.project.documents?.indexOf(base.doc) ?? -1;
            clonedBaseDoc = entry.docs.get(base.doc);
            if (!clonedBaseDoc) {
              clonedBaseDoc = cloneBaseDoc(base.doc, dropPours);
              entry.docs.set(base.doc, clonedBaseDoc);
              if (idx >= 0) clonedBaseProj.documents[idx] = clonedBaseDoc;
            }
          }
          if (!clonedBaseDoc) {
            const idx = base.project.documents?.indexOf(base.doc) ?? -1;
            clonedBaseDoc = idx >= 0 ? clonedBaseProj.documents[idx] : cloneBaseDoc(base.doc, dropPours);
          }
        } else clonedBaseDoc = cloneBaseDoc(base.doc, dropPours);
        G.WaffleCopper.shareCopper(copy.documents[copyIdx], clonedBaseDoc, clonedBaseProj, copy);
      }
      const binding = {project: copy, root: snapshot, defs, defaults, detached: true, preview: 0, inputProject: project, outputRegions: outputRegions && clone(outputRegions)};
      cold(binding, pathPlan(binding)); delete binding.inputProject;
      return binding.view = makeView(binding, binding.token = revision(binding, "snapshot"), () => {}, () => ({kind: "cold"}));
    }
    if (kind !== "editor") throw TypeError("Invalid geometry source");
    let roots = bindings.get(project); if (!roots) bindings.set(project, roots = new WeakMap());
    let options = roots.get(root); if (!options) roots.set(root, options = new Map());
    const dk = JSON.stringify(defaults); let binding = options.get(dk);
    if (!binding) { if (options.size >= 8) options.delete(options.keys().next().value); options.set(dk, binding = {project, root, defaults, sources: [], history: [], preview: 0}); }
    const known = stamp(project, root, binding.sources, showsFields(binding)); if (!known) throw stale();
    if (binding.stamp && same(known.key, binding.stamp.key)) return binding.view;
    if (liveDrag(project) || requiresRuleQuery(project, root)) throw stale();
    const rv = known.versions.get(root), lv = binding.stamp?.versions.get(root);
    const defChanges = !binding.defs || rv.library !== lv?.library || rv.floor !== lv?.floor ? captureDefinitions(binding) : null;
    if (!binding.plan || root.kind === "panel" && [...known.versions].some(([d, nx]) => changedPlacement(d, binding.stamp?.versions.get(d), nx))) binding.plan = pathPlan(binding);
    binding.sources = [...new Set(binding.plan.map(p => p.realDoc || p.doc))].filter(d => d !== root);
    const next = stamp(project, root, binding.sources, showsFields(binding)); if (!next) throw stale();
    const edited = advance(binding, next, binding.plan, defChanges), previous = binding.token;
    binding.stamp = next; const token = binding.token = revision(binding, "committed");
    if (!edited) binding.history.length = 0;
    else {
      binding.history.push({previous, owners: edited});
      const count = (ls, of) => { let n = 0; for (const x of ls) n += of(x); return n; };
      // (An edit of very many objects lets the steps before it go: a reader further behind reads the board again.)
      const most = edited.size > bulkRows ? 0 : Math.max(historyRows, count(binding.groups.values(), g => g.rows.size) / 2);
      let held = count(binding.history, e => e.owners.size); while (binding.history.length > historyLimit || held > most && binding.history.length > 1) {
        const {owners} = binding.history.shift(); held -= owners.size; for (const {before} of owners.values()) dropExtent(before);
      }
    }
    const assertCurrent = () => { const v = stamp(project, root, binding.sources, next.shown); if (binding.token !== token || !v || !same(next.key, v.key)) throw stale(); };
    return binding.view = makeView(binding, token, assertCurrent, since => { const i = binding.history.findIndex(e => e.previous === since); return i < 0 ? filmChanges(binding, since) : journalChanges(binding.history, i); });
  }
  const overlayRows = (base, entries) => ({
    owner(k) { const id = ownerKey(k); return entries.has(id) ? entries.get(id) : base.owner(k); },
    *[Symbol.iterator]() { const app = new Map(entries); for (const [k, r] of base) { const c = entries.has(k) ? entries.get(k) : r; app.delete(k); if (c) yield [k, c]; } for (const pair of app) if (pair[1]) yield pair; },
    *values() { for (const [, r] of this) yield r; }
  });
  function preview(base, edits) {
    const parent = views.get(base); if (!parent) throw TypeError("Unknown resolved geometry view");
    parent.assertCurrent();
    const {binding: orig} = parent, binding = {...orig, detached: false}, beforeRows = parent.rows, replace = new Map(), owners = new Map(), definitions = new Set();
    const put = (k, o, r) => { replace.set(k, r); owners.set(k, o); }; let fromRows = beforeRows;
    for (const e of edits) if (e.kind === "definition") { if (!definitions.size) binding.defs = new Map(orig.defs); definitions.add(e.id); if (e.value) binding.defs.set(e.id, clone(e.value)); else binding.defs.delete(e.id); }
    for (const e of edits) if (e.kind === "board") {
      const occ = occurrenceKey(e.owner), g = binding.groups.get(occ);
      if (!g || e.owner.kind !== "board" || e.value.id !== g.doc.id || e.value.kind !== g.doc.kind) throw TypeError("Invalid preview board owner");
      const inc = clone(e.value), bp = {...binding.project, documents: binding.project.documents.map(d => d === g.doc ? inc : d)};
      G.WaffleCopper.inheritCopper(inc, e.value, binding.project, bp);
      if (binding.root === g.doc) {
        binding.root = inc; binding.project = bp; cold(binding, pathPlan(binding)); fromRows = keyedRows(binding);
        for (const [k, r] of beforeRows) put(k, r.owner, undefined); for (const [k, r] of fromRows) put(k, r.owner, r);
      } else {
        const layers = binding.layers, stage = {...binding, project: bp}; cold(stage, [{...g.input, doc: inc}]);
        for (const r of [g.board, ...g.rows.values()]) put(ownerKey(r.owner), r.owner, undefined);
        for (const [k, r] of keyedRows(stage)) put(k, r.owner, r);
        binding.groups = new Map(binding.groups).set(occ, stage.groups.get(occ)); binding.layers = layers;
      }
    }
    const rows = overlayRows(fromRows, replace);
    if (definitions.size) for (const [k, r] of rows) if (definitions.has(r.item?.def)) put(k, r.owner, rowFor({...r.geometry, defs: binding.defs, extents: new Extents()}, r.item));
    for (const e of edits) if (e.kind === "item") {
      const g = binding.groups.get(occurrenceKey(e.owner));
      if (!g || e.owner.kind !== "item" || e.value && e.value.id !== e.owner.id) throw TypeError("Invalid preview item owner");
      put(ownerKey(e.owner), e.owner, e.value ? rowFor({...g.geometry, defs: binding.defs, extents: new Extents()}, e.value) : undefined);
    }
    const changed = []; for (const [k, r] of replace) { const b = beforeRows.owner(owners.get(k)); if (b) changed.push(b); if (r) changed.push(r); }
    const ticket = ++orig.preview, token = revision(binding, "preview");
    return makeView(binding, token, () => { parent.assertCurrent(); if (orig.preview !== ticket) throw stale(); }, s => s === parent.token ? dirty(changed) : {kind: "cold"}, rows);
  }
  function requiresRuleQuery(project, root) {
    const L = G.WaffleLazy, R = Host.get("rulesEngine");
    if (!L || !R || Host.get("designQuery") && Host.get("queryExchange")) return false;
    const sources = root.kind === "panel" ? service("panel", "Panelization support").sourceBoards(project, root, {allowIncomplete: true}) : [root];
    return sources.some(d => L.needsRuleQuery(R.stored(d, project), "pcb"));
  }
  function authoredRow(view, item, documentId, instancePath = []) {
    const st = views.get(view); if (!st) throw TypeError("Unknown resolved geometry view"); st.assertCurrent();
    const col = st.binding.collisions?.get(documentId), alias = col?.aliases.get(item), ambiguous = (col?.counts.get(item.id) || 0) > 1;
    if (ambiguous && !alias) throw Error("Use the actual authored object to resolve an ambiguous item ID");
    return {row: st.lookup({kind: "item", documentId, instancePath, id: alias || item.id}), ambiguous, detached: st.binding.detached};
  }
  function boardItemGeometry(project, doc, defs) {
    if (liveDrag(project) || requiresRuleQuery(project, doc)) return null;
    const geometry = boardGeometry(project, doc, {detached: true, defs, defaults: defaultsOf()}, null, [], false);
    return item => { const {bounds, value, bores} = resolved(rowFor(geometry, item)); return {bounds, features: value.features, bores}; };
  }
  G.WaffleGeometryReceipts = Object.freeze({
    requiresRuleQuery,
    outputSnapshot: (project, root, defaults, regions) => read({kind: "snapshot", project, root, revision: {kind: "snapshot", projectId: project.id, rootId: root.id, generation: "step"}}, defaults, regions),
    drillDiagnostics: view => views.get(view)?.drillDiagnostics(),
    itemOwner(view, item, docId, ip) { const {row, ambiguous} = authoredRow(view, item, docId, ip); return row ? {owner: row.owner, ambiguous} : null; },
    itemArtwork(view, item, docId) {
      const {row, ambiguous, detached} = authoredRow(view, item, docId);
      if (!detached || !row || row.item.kind !== "track" && row.item.kind !== "graphic") throw TypeError("Expected detached track or graphic artwork");
      return {features: resolved(row, true), ambiguous};
    },
    boardItemBounds(project, doc, defs) { const resolve = boardItemGeometry(project, doc, defs); return resolve && (item => resolve(item).bounds); },
    ownerBounds(view, owner) { const st = views.get(view); if (!st) throw TypeError("Unknown resolved geometry view"); st.assertCurrent(); const r = st.lookup(owner); return r ? extent(r).bounds : null; }
  });
  function readEditor(project, root, defaults) {
    if ((root?.kind !== "pcb" && root?.kind !== "panel") || !project.documents.includes(root)) return null;
    try { return read({kind: "editor", project, root}, defaults); } catch (e) { if (e.code === "STALE_GEOMETRY") return null; throw e; }
  }
  async function prepareEditor(host, project, root, defaults) {
    if (host.project() !== project || !project.documents.includes(root)) return null;
    if (!host.drag() && !stamp(project, root, [])) G.WaffleJournal?.sync?.(project);
    return readEditor(project, root, defaults);
  }
  function keptFirsts(project, root) {
    for (const b of bindings.get(project)?.get(root)?.values() || []) for (const g of b.groups?.values() || [])
      if (g.firsts) return {seq: g.firsts.seq, rows: [...g.firsts.first].map(([n, f]) => [n, f.item.id, f.at])};
    return null;
  }
  function keptRows(project, root) {
    const out = {};
    for (const b of bindings.get(project)?.get(root)?.values() || []) for (const g of b.groups?.values() || [])
      for (const r of g.rows.values()) { const k = out[r.item.kind] ??= {rows: 0, results: 0, extents: 0, shared: 0}; k.rows++; if (r.result) k.results++; if (r.ext >= 0) k.extents++; if (r.shared) k.shared++; }
    return out;
  }
  return Object.freeze({read, preview, readEditor, prepareEditor, keptFirsts, keptRows,
    flatten: (edges, tol) => curves().flatten(edges, tol), strokeOutline: (stroke, tol) => curves().strokeOutline(stroke, tol)});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleResolvedGeometry;
