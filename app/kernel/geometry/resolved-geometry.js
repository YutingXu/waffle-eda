"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("./copper.js");

// The editor, workers and detached output jobs resolve the same authored owners.
// View state (camera, visible layers, selection and render preferences) stays outside this module.
globalThis.WaffleResolvedGeometry = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, bindings = new WeakMap(), views = new WeakMap(), lineage = new WeakMap();
  // The steps a view can answer changes(since) for: this many, and the older ones only while all of
  // them hold fewer rows (each as it was and as it became) than this, or than half the board has. A step
  // of the whole board then serves the readers one step behind it, and the next edit lets it go: a
  // reader further behind is told to read again (cold), which costs it what that step would have.
  const historyLimit = 24, historyRows = 4096;
  let generation = 0;
  const filmFields = ["maskExpansion", "pasteExpansion", "overrideExpansions", "tentVias", "tentTop", "tentBottom"];
  const module = name => {
    const api = G[name];
    if (!api) throw Error(name + " is required to resolve board geometry");
    return api;
  };
  const curves = () => module("WaffleGeometryCurves");
  const material = () => module("WaffleGeometryMaterial");
  const clone = value => G.Waffle.clone(G.WafflePackedBoard.plain(value));
  const immutable = value => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const child of Array.isArray(value) ? value : Object.values(value)) immutable(child);
      Object.freeze(value);
    }
    return value;
  };
  const ownerKey = key => JSON.stringify([key.documentId, key.instancePath, key.kind, key.kind === "item" ? key.id : null]);
  const featureKey = key => JSON.stringify([key.member, key.role, key.layer]);
  const occurrenceKey = occurrence => JSON.stringify([occurrence.documentId, occurrence.instancePath]);
  const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  const sameFeature = (a, b) => a.layer === b.layer && a.role === b.role && same(a.member, b.member);
  const intersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  const boxOf = () => [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (b, f) => [b[0] - f, b[1] - f, b[2] + f, b[3] + f];
  const toLines = (points, close = false) => curves().lineEdges(close && points.length > 2 &&
    (points[0][0] !== points.at(-1)[0] || points[0][1] !== points.at(-1)[1]) ? [...points, points[0]] : points);
  const exactLoop = edges => edges.map(edge => edge.kind === "arc" ? curves().arcEdge(edge) : edge);
  const region = (outer, holes = []) => ({kind: "region", islands: [{outer, holes}]});
  function mapInk(ink, transform) {
    if (!transform) return ink;
    if (ink.kind === "stroke") return {...ink, centerline: ink.centerline.map(edge => curves().placeEdge(edge, transform))};
    if (ink.kind === "region") return {...ink, islands: curves().placeArea(ink.islands, transform)};
    return {...ink, at: transform.at(ink.at),
      clockwiseDegrees: (transform.mirror ? -ink.clockwiseDegrees : ink.clockwiseDegrees) + transform.turn,
      mirrorLocalX: Boolean(ink.mirrorLocalX) !== Boolean(transform.mirror)};
  }

  function inkBounds(ink) {
    const C = curves(), box = boxOf();
    if (ink.kind === "stroke") {
      for (const edge of ink.centerline) C.edgeBounds(edge, box);
      return grow(box, ink.width / 2);
    }
    const placed = ink.kind === "flash" && C.flashFrame(ink);
    for (const island of ink.kind === "flash" ? ink.aperture : ink.islands)
      for (const edge of island.outer) C.edgeBounds(C.placeEdge(edge, placed), box);
    return box;
  }

  function graphic(ctx, shape, member, transform) {
    const L = module("WaffleResolvedLand"), width = L.shapeStrokeWidth(shape);
    const layer = shape.layer || "Top", net = shape.net || null;
    const role = shape.keepout || /^keep-?out/i.test(layer) ? "keepout" :
      /silk|overlay/i.test(layer) ? "legend" : "drawing";
    const polarity = curves().artworkPolarity(shape);
    curves().artworkInk(shape, width, (ink, part) => {
      ctx.emit(part === "outline" ? [...member, "stroke"] : member, role, layer, mapInk(ink, transform), {polarity, net});
    });
  }
  function copperInk(pour) {
    const contours = module("WafflePCBPours").contourEdges(pour);
    return contours[0]?.length ? region(contours[0], contours.slice(1)) : null;
  }
  function collectInk(ctx, geometry) {
    const {doc, item} = ctx, L = module("WaffleResolvedLand");
    if (!item) {
      if (geometry.copperProblem) ctx.diagnose(["pour"], geometry.copperProblem);
      const S = module("WaffleBoardShape"), shape = S.fresh(doc);
      if (geometry.panelProfile) {
        const {outer, holes, cutouts, segs} = geometry.panelProfile;
        for (const [index, contour] of (segs?.outer || outer.map(points => toLines(points, true))).entries())
          ctx.emit(["profile", String(index)], "profile", "Outline", region(exactLoop(contour)));
        for (const [index, contour] of [...(segs?.holes || holes.map(points => toLines(points, true))), ...cutouts].entries())
          ctx.emit(["cutout", String(index)], "profile", "Outline", region(exactLoop(contour)), {polarity: "clear"});
      } else if (shape) {
        ctx.emit([], "profile", "Outline", region(exactLoop(shape.contour)));
        for (const [index, hole] of [...S.profileCutouts(shape)].entries())
          ctx.emit(["cutout", String(index)], "profile", "Outline", region(exactLoop(hole.contour), hole.cutouts.map(exactLoop)), {polarity: "clear"});
      } else if (doc.outline?.length >= 3) ctx.emit([], "profile", "Outline", region(toLines(doc.outline, true)));
      const copper = geometry.copper;
      if (copper) for (const [index, pour] of copper.regions.entries()) {
        // A region the previous board row resolved keeps its ink (pourCopy: the same copy).
        const prior = ctx.priorPour?.(pour);
        if (prior) { ctx.emit(["pour", String(index)], "pour", pour.layer, null, {net: pour.net || null, source: pour, prior}); continue; }
        const ink = copperInk(pour);
        if (ink) ctx.emit(["pour", String(index)], "pour", pour.layer, ink, {net: pour.net || null, source: pour});
      }
      return;
    }
    if (item.kind === "track") {
      // When reading a shared live track without cloning, copy coordinates into fresh edge points
      // so immutable() never freezes the editor's live point arrays.
      const C = curves(), curve = G.Waffle.pathArc(item);
      let centerline;
      if (curve) {
        centerline = [C.arcEdge(ctx.shared && curve.c ? {...curve, c: [curve.c[0], curve.c[1]]} : curve)];
      } else if (ctx.shared) {
        const P = G.WafflePackedBoard;
        if (P?.isPointsPacked?.(item)) {
          const n = P.pointCount(item), flat = new Float64Array(n * 2); P.readPoints(item, flat);
          centerline = n === 1 ? [{kind: "line", a: [flat[0], flat[1]], b: [flat[0], flat[1]]}] :
            Array.from({length: Math.max(0, n - 1)}, (_, i) => ({kind: "line", a: [flat[i * 2], flat[i * 2 + 1]], b: [flat[i * 2 + 2], flat[i * 2 + 3]]}));
        } else {
          const pts = item.points || [];
          centerline = pts.length === 1 ? [{kind: "line", a: [pts[0][0], pts[0][1]], b: [pts[0][0], pts[0][1]]}] :
            Array.from({length: Math.max(0, pts.length - 1)}, (_, i) => ({kind: "line", a: [pts[i][0], pts[i][1]], b: [pts[i + 1][0], pts[i + 1][1]]}));
        }
      } else centerline = C.lineEdges(item.points);
      if (!centerline.length) return;
      const layer = WaffleLayers.boardLayer(item), width = L.boardStrokeWidth(item);
      if (width !== null) ctx.emit([], "track", layer, {kind: "stroke", centerline, width}, {net: item.net || null});
      else ctx.diagnose([], "zero-width-track");
      for (const opening of L.traceOpenings(item, layer))
        ctx.emit([], opening.layer.endsWith(" mask") ? "mask" : "paste", opening.layer, {kind: "stroke", centerline, width: opening.width});
    } else if (item.kind === "graphic") {
      if (item.dimension) {
        if (item.dimension.export !== false)
          for (const [i, g] of module("WafflePCBDraw").dimensionPrimitives(item, {units: ctx.project.units}).entries())
            graphic(ctx, g, ["dimension", String(i)]);
      } else graphic(ctx, item, []);
      for (const opening of L.traceOpenings(item, item.layer)) {
        const role = opening.layer.endsWith(" mask") ? "mask" : "paste";
        if (opening.fill) {
          curves().artworkInk(opening, opening.width, (ink, part) => ctx.emit(part === "outline" ? ["stroke"] : [], role, opening.layer, ink));
          continue;
        }
        const centerline = curves().pathEdges(item);
        if (centerline.length) ctx.emit([], role, opening.layer, {kind: "stroke", centerline, width: opening.width});
      }
    } else if (item.kind === "polygon" && (item.keepout || item.cutout)) {
      if (item.keepout) graphic(ctx, {...item, fill: true}, []);
    } else if (item.kind === "part") {
      const transform = curves().artworkFrame(item);
      const footprint = Waffle.placedFootprint(ctx.defs, item, ctx.doc);
      for (const [index, shape] of (footprint?.shapes || []).entries()) {
        if (shape.kind === "text" || shape.kind === "label") continue;
        graphic(ctx, {...shape, layer: WaffleLayers.shapeLayer(item, shape)}, ["artwork", String(index)], transform);
      }
    }
  }

  function bounded(bounds, owner) {
    if (!bounds.every(Number.isFinite)) throw Error("Unbounded physical geometry for " + ownerKey(owner));
    return bounds;
  }
  const noDrilling = immutable({bores: [], diagnostics: []});
  function resolveDrilling(row, read = null, owner = null, keep = true) {
    if (row.drilling) return row.drilling;
    if (!["pad", "via", "part"].includes(row.item?.kind)) return noDrilling;
    const {geometry} = row, item = read || itemOf(row);
    owner ??= row.owner;
    const {doc, defs, defaults, layers, transform, boreCopper} = geometry;
    const M = material(), bores = [], diagnostics = [];
    M.collect({doc, defs, item, layers, defaults, copper: boreCopper,
      bore(member, value) {
        let cutter = value.cutter;
        if (transform) cutter = cutter.kind === "round" ? {...cutter, at: transform.at(cutter.at)} :
          {...cutter, centerline: cutter.centerline.map(edge => curves().placeEdge(edge, transform))};
        const bore = {...value, cutter, key: {owner, member: [...member]}};
        if (transform?.mirror) {
          bore.from = transform.layer(value.to);
          bore.to = transform.layer(value.from);
          const roof = geometry.substrateTop;
          bore.z = value.z && roof != null ? [roof - value.z[1], roof - value.z[0]] : null;
          if (value.treatment) {
            const {ipcSides, tented} = value.treatment;
            bore.treatment = {...value.treatment, ipcSides: ipcSides === "top" ? "bottom" : ipcSides === "bottom" ? "top" : ipcSides,
              tented: {top: tented.bottom, bottom: tented.top}};
          }
        }
        if (value.operation === "backdrill") bore.primary = {owner, member: [...value.primary]};
        bores.push({bore, bounds: bounded(M.cutterBounds(bore), owner)});
      },
      diagnose(member, code) { diagnostics.push({owner, member: [...member], code}); }
    });
    const drilling = immutable({bores, diagnostics});
    if (keep && keeps(row)) row.drilling = drilling;
    return drilling;
  }

  // keep false: the caller reads the owner's geometry once (the GPU scene uploads it and never reads
  // it again); the row keeps its extent and layers (extentOf), which its changes need, not its features.
  function resolved(row, artworkOnly = false, keep = true) {
    if (row.result) return artworkOnly ? row.result.value.features : row.result;
    const {owner, geometry} = row, item = itemOf(row), {project, doc, defs, defaults, layers, transform, landRules} = geometry;
    const shared = !!row.shared && item === row.item;
    const features = [], nominalLands = [], diagnostics = [];
    const boxes = artworkOnly ? null : boxOf(), affected = artworkOnly ? null : new Set();
    const extent = (bounds, layer) => {
      if (!boxes) return;
      boxes[0] = Math.min(boxes[0], bounds[0]); boxes[1] = Math.min(boxes[1], bounds[1]);
      boxes[2] = Math.max(boxes[2], bounds[2]); boxes[3] = Math.max(boxes[3], bounds[3]);
      if (layer) affected.add(layer);
    };
    // Board rows: the inks of the regions the previous board row resolved (advance(): row.prior).
    const priorInks = !item && !artworkOnly ? row.prior?.result?.pourInks : null, pourInks = !item && !artworkOnly ? new Map() : null;
    if (pourInks) row.prior = null;
    const ctx = {project, doc, defs, defaults, owner, item, shared, layers, landRules,
      priorPour: priorInks ? pour => priorInks.get(pour) : null,
      emit(member, role, layer, artwork, {net = null, polarity = "add", text, source, prior} = {}) {
        const ink = prior ? prior.ink : mapInk(artwork, transform), bounds = prior ? prior.bounds : bounded(inkBounds(ink), owner);
        if (source && pourInks) pourInks.set(source, {ink, bounds});
        const key = {owner, member: [...member], role, layer: transform?.layer(layer) ?? layer};
        const feature = {key, ink, net, polarity, bounds};
        if (text) feature.text = transform ? {...text, origin: transform.at(text.origin),
          clockwiseDegrees: transform.angle(text.clockwiseDegrees), mirrored: text.mirrored !== transform.mirror} : text;
        extent(bounds, key.layer);
        features.push(feature);
      },
      nominal(member, ink) {
        const mapped = mapInk(ink, transform);
        extent(bounded(inkBounds(mapped), owner));
        nominalLands.push({member: [...member], ink: mapped});
      },
      diagnose(member, code) { diagnostics.push({owner, member: [...member], code}); }
    };
    collectInk(ctx, geometry);
    // Tracks publish copper and any explicit trace openings together.
    if (!artworkOnly && item?.kind !== "track") {
      module("WaffleMaskOpenings").collect(ctx);
      module("WafflePCBText").collect(ctx);
    }
    const {bores, diagnostics: drilling} = artworkOnly ? noDrilling : resolveDrilling(row, item, owner, keep);
    if (bores.length) {
      const M = material();
      for (const {bore, bounds} of bores) {
        extent(bounds);
        for (const layer of layers) if (M.overlapsZ(bore.z, layer.z)) affected.add(layer.name);
      }
    }
    for (const diagnostic of drilling) diagnostics.push(diagnostic);
    // Short rows can validate and find members directly. Large footprints keep an
    // owner-local index to bound validation and repeated area lookups.
    let keys;
    if (features.length > 8) {
      keys = new Map(features.map(feature => [featureKey(feature.key), feature]));
      if (keys.size !== features.length) throw Error("Duplicate resolved feature in " + ownerKey(owner));
    } else {
      for (let i = 1; i < features.length; i++) for (let j = 0; j < i; j++)
        if (sameFeature(features[i].key, features[j].key)) throw Error("Duplicate resolved feature in " + ownerKey(owner));
    }
    if (artworkOnly) return immutable(features);
    const value = immutable({owner, features, bores: bores.map(({bore}) => bore), nominalLands});
    const result = {value, keys, bores, diagnostics: immutable(diagnostics),
      bounds: boxes.every(Number.isFinite) ? Object.freeze(boxes) : null, layers: [...affected],
      // A board row without copper (stale until the refill) hands the inks before it on to the next row.
      pourInks: pourInks && !pourInks.size && priorInks ? priorInks : pourInks};
    if (keeps(row)) {
      if (keep) row.result = result;
      else if (row.geometry.extentOwner) {
        const owner = row.geometry.extentOwner;
        owner.extents ??= new ExtentTable(owner.initCap);
        const s = owner.extents.put(row.ext, result.bounds, result.layers);
        if (s >= 0) row.ext = s; else { row.ext = -1; row.extent = extentOf(result); }
      } else row.extent = extentOf(result);
    }
    return result;
  }
  // A row's extent and the layers it reaches, from its kept result or its kept extent, else resolved.
  function extent(row) {
    if (row.result) return row.result;
    if (row.ext >= 0) return row.geometry.extentOwner.extents.get(row.ext);
    return row.extent || resolved(row);
  }
  const extentOf = ({bounds, layers}) => ({bounds, layers: Object.freeze(layers.slice())});
  // Flat typed columns for read-once row extents (bounds + per-table interned layer list id + free-list).
  class ExtentTable {
    constructor(cap = 16) {
      this.bounds = new Float64Array(cap * 4); this.layers = new Uint16Array(cap); this.end = 0; this.free = [];
      this.layerListById = [Object.freeze([])]; this.layerListIds = new Map([["", 0]]);
    }
    layerListId(layers) {
      const key = layers.join("\u0001");
      let id = this.layerListIds.get(key);
      if (id === undefined) {
        if (this.layerListById.length >= 65535) return -1;
        this.layerListIds.set(key, id = this.layerListById.length); this.layerListById.push(Object.freeze(layers.slice()));
      }
      return id;
    }
    release(slot) { if (slot >= 0) { this.layers[slot] = 0; this.bounds[slot * 4] = NaN; this.free.push(slot); } }
    put(slot, bounds, layers) {
      const lid = this.layerListId(layers);
      if (lid < 0) { this.release(slot); return -1; }
      const s = slot >= 0 ? slot : this.free.length ? this.free.pop() : this.end++;
      if (s >= this.layers.length) {
        const cap = this.layers.length + (this.layers.length >> 1) + 16;
        const nb = new Float64Array(cap * 4); nb.set(this.bounds); this.bounds = nb;
        const nl = new Uint16Array(cap); nl.set(this.layers); this.layers = nl;
      }
      const p = s * 4;
      if (bounds) { this.bounds[p] = bounds[0]; this.bounds[p + 1] = bounds[1]; this.bounds[p + 2] = bounds[2]; this.bounds[p + 3] = bounds[3]; }
      else this.bounds[p] = NaN;
      this.layers[s] = lid;
      return s;
    }
    get(slot) {
      const p = slot * 4, b0 = this.bounds[p];
      return {bounds: Number.isNaN(b0) ? null : Object.freeze([b0, this.bounds[p + 1], this.bounds[p + 2], this.bounds[p + 3]]), layers: this.layerListById[this.layers[slot]]};
    }
    intersects(slot, q) { const p = slot * 4, b0 = this.bounds[p]; return Number.isNaN(b0) || (b0 <= q[2] && this.bounds[p + 2] >= q[0] && this.bounds[p + 1] <= q[3] && this.bounds[p + 3] >= q[1]); }
  }
  function releaseRow(row) { if (row && row.ext >= 0) { row.geometry.extentOwner?.extents?.release(row.ext); row.ext = -1; } }

  function defaultsOf(values = {}) {
    return Object.freeze(Object.fromEntries(filmFields.filter(k => values[k] !== undefined).map(k => [k, values[k]])));
  }
  // Board fields outside the items that geometry can read. Stored meander records are counted
  // apart by the Undo store and shape no ink, bore or placement. The imported-copper flag
  // (pcbDrawing.sourceFill) is counted apart too. Geometry reads it with the board's copper alone,
  // so a record that sets or clears it is a copper change: the first Repour All of an imported
  // board resolves the board row again, not every object.
  const outside = v => (G.WaffleJournal?.outerOf ?? G.WaffleFixedJournal?.outerOf)?.(v, {sourceFill: false});
  // Whether geometry derived from a document's items is derived again whole between two of its
  // versions: a new floor (Open, a gap), its own fields, the project or its parameters. This module
  // owns it, not the Undo store: it runs in workers whose journal is a mirror, or that have none.
  const geometryRebuilds = (old, next) => !old || old.floor !== next.floor || outside(old) !== outside(next) ||
    old.project !== next.project || old.parameters !== next.parameters;
  // Both counts only grow, so their sum changes when either does. A version without the flag's
  // count (a worker's mirror) compares its pours as before.
  const copperVersion = v => v && (v.sourceFill ? v.pours + v.sourceFill : v.pours);
  const versionKey = v => [v.floor, v.items, outside(v), copperVersion(v), v.project, v.parameters, v.library];
  // shown: some object prints a field of a named object (group.shown), so an edit to another document
  // (a schematic part it names) is counted too.
  function stamp(project, doc, sources, shown = false) {
    const U = G.WaffleJournal;
    if (!U) return null;
    const docs = [doc, ...sources.filter(src => src !== doc)];
    const versions = docs.map(d => U.documentVersions(d, project, true) || U.verifiedDocumentVersions(d, project));
    if (versions.some(v => !v)) return null;
    const key = versions.flatMap(v => shown ? [...versionKey(v), v.others] : versionKey(v));
    return {versions: new Map(docs.map((d, i) => [d, versions[i]])), key, shown};
  }
  const showsFields = binding => [...binding.groups?.values() || []].some(group => group.shown?.size);
  // Whether a drag is moving the project's live objects outside the journal (it records them when it
  // ends). The navigation host is the page's: in a worker there is none, and nothing is dragged.
  function liveDrag(project) {
    const host = Host.activeEditor();
    return host?.project?.() === project && !!host.drag?.()?.before;
  }
  function stale() {
    const error = Error("The resolved board geometry revision has expired");
    error.name = "StaleGeometryError";
    error.code = "STALE_GEOMETRY";
    return error;
  }

  // Poured regions are replaced, never edited in place (the pour engine writes new region objects;
  // journal.js shares them by reference). A live revision copies each region once: a later
  // revision that keeps the region keeps its copy, so its decoded contours (pcb-pours.js caches them
  // by region), its resolved ink and its identity carry over, and a refill costs the regions it
  // changed, not a serialisation of all poured copper. A region whose fields were reassigned is
  // copied again. The copy is the JSON copy the whole board used to get.
  // A region the pour engine holds as runs reads its data (and arcs) through an accessor that joins
  // and encodes all of its copper as text. Neither the comparison nor the copy reads that text: the
  // copy shares the region's copper (WafflePCBPours.heldFields, as the undo store's shared fields
  // do), and its data still reads as the same text for whoever asks.
  const pourCopies = new WeakMap();
  const jsonValue = value => value !== null && typeof value === "object" ? clone(value) : typeof value === "number" && !Number.isFinite(value) ? null : value;
  function pourCopy(region) {
    if (region == null || typeof region === "function" || typeof region === "symbol") return null; // as in a JSON array
    if (typeof region !== "object" || Array.isArray(region) || typeof region.toJSON === "function") return clone(region);
    const P = G.WafflePCBPours, shared = P?.heldFields?.(region) || null, copper = shared && P.copperOf(region);
    const held = pourCopies.get(region);
    if (held) {
      let k = 0, same = true;
      for (const key of Object.keys(region)) {
        const value = shared?.[key] ? copper : region[key];
        if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
        if (held.fields[k] !== key || held.fields[k + 1] !== value) { same = false; break; }
        k += 2;
      }
      if (same && k === held.fields.length) return held.copy;
    }
    const fields = [], copy = {};
    for (const key of Object.keys(region)) {
      if (shared?.[key]) { fields.push(key, copper); P.withCopper(copy, copper, key); continue; }
      const value = region[key];
      if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
      fields.push(key, value);
      copy[key] = jsonValue(value);
    }
    pourCopies.set(region, {fields, copy});
    return copy;
  }
  function sourceCopy(metadata) {
    const drawing = metadata.pcbDrawing, pours = drawing?.pours;
    if (!Array.isArray(pours) || !pours.length || typeof drawing.toJSON === "function") return clone(metadata);
    const {pcbDrawing, ...rest} = metadata, copy = clone(rest), next = {};
    for (const key of Object.keys(drawing)) {
      const value = drawing[key];
      if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
      next[key] = key === "pours" ? pours.map(pourCopy) : jsonValue(value);
    }
    // The key keeps its place among the document's fields, as in a JSON copy.
    return Object.fromEntries(Object.keys(metadata).filter(key => key === "pcbDrawing" || Object.hasOwn(copy, key))
      .map(key => [key, key === "pcbDrawing" ? next : copy[key]]));
  }
  function boardGeometry(project, doc, binding, transform, instancePath, panelProfile) {
    const {defs, defaults} = binding, {items, ...metadata} = doc;
    // Detached input is already owned by this binding. Live revisions still
    // copy any data whose source may be changed by a later edit.
    const source = binding.detached ? metadata : sourceCopy(metadata);
    const layers = immutable(material().layers(doc, project));
    const substrateTop = layers.find(layer => layer.kind === "dielectric" && layer.z)?.z[1];
    const boreCopper = new Map(layers.filter(layer => layer.kind === "copper").map(layer => [layer.name, layer.z]));
    return {doc: source, project, defs, defaults, layers, transform, substrateTop, boreCopper,
      landRules: module("WaffleMaskOpenings").rulesForView(doc, project),
      documentId: panelProfile ? binding.root.id : doc.id, instancePath: Object.freeze(instancePath), panelProfile};
  }
  function sourceBoard(project, doc, binding, transform, instancePath, panelProfile) {
    return withCopper(boardGeometry(project, doc, binding, transform, instancePath, panelProfile), project, doc, binding);
  }
  // The board again after an edit of its items or poured copper alone. Its other fields, its layers
  // and its rules are those of `geometry` (nothing outside items/pours changed: advance() has
  // compared the journal's versions and the layers), so none of them is copied, walked or compiled
  // again. When pours changed on a live board, only pcbDrawing is updated (using pourCopy).
  function updateDrawingDoc(prevDoc, authored, detached) {
    const drawing = authored.pcbDrawing, sig = authored.sourcePourSignature;
    const syncSig = out => {
      if (sig === undefined) delete out.sourcePourSignature;
      else out.sourcePourSignature = detached ? sig : jsonValue(sig);
      return out;
    };
    if (detached) {
      const out = {...prevDoc};
      if (drawing === undefined) delete out.pcbDrawing;
      else out.pcbDrawing = drawing;
      return syncSig(out);
    }
    if (drawing == null || typeof drawing !== "object") {
      const out = {...prevDoc};
      if (drawing === undefined) delete out.pcbDrawing;
      else out.pcbDrawing = drawing;
      return syncSig(out);
    }
    if (typeof drawing.toJSON === "function") return null;
    const pours = drawing.pours, next = {};
    for (const key of Object.keys(drawing)) {
      const value = drawing[key];
      if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
      next[key] = key === "pours" && Array.isArray(pours) ? pours.map(pourCopy) : jsonValue(value);
    }
    return syncSig({...prevDoc, pcbDrawing: next});
  }
  function sourceBoardAgain(geometry, project, doc, binding, copperChanged = false) {
    const next = {};
    // (copper and copperProblem are read on demand: their accessors are not asked here.)
    for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(geometry))) if (!field.get) next[key] = field.value;
    if (copperChanged) {
      const updated = updateDrawingDoc(geometry.doc, doc, binding.detached);
      if (!updated) return null;
      next.doc = updated;
    }
    return withCopper(next, project, doc, binding);
  }
  function withCopper(geometry, project, doc, binding) {
    const {doc:source, defs} = geometry;
    // The editor's own definition index for the editor's project: the copper report is then the one
    // online DRC and the live refill read (inspectCopper keeps one per revision and definition index).
    const ed = Host.activeEditor();
    const host = !binding.detached && ed?.project?.() === project ? ed : null;
    const inspect = () => {
      if (!G.WaffleCopper.provider() && !G.WaffleCopper.isArtwork(doc)) throw Error("The copper geometry verifier is not loaded.");
      return G.WaffleCopper.inspect(doc, host?.defs?.() ?? defs, {project});
    };
    const U = G.WaffleJournal, at = !binding.detached && source.pcbDrawing?.pours?.length ? U?.documentVersions?.(doc, project, true) : null;
    if (!at) return Object.assign(geometry, currentCopper(binding.outputRegions ? {state:"current", regions:binding.outputRegions} :
      source.pcbDrawing?.pours?.length ? inspect() : null, binding.detached));
    // A live board's copper report (whether its stored copper is current) is read when the board's
    // copper is first read: an item edit that leaves the copper stale until the refill costs readers
    // that need no copper (online DRC reads item extents) no pass over every pour's inputs. Read after
    // the board changed, the report is unknown ("superseded": no copper), as a stale one is.
    let held = null;
    const read = () => held ??= (() => {
      const v = U.documentVersions(doc, project, true);
      if (!v || !same(versionKey(v), versionKey(at)))
        return {copper: null, copperProblem: "superseded"};
      return currentCopper(inspect(), false);
    })();
    return Object.defineProperties(geometry, {copper: {get: () => read().copper, enumerable: true},
      copperProblem: {get: () => read().copperProblem, enumerable: true}});
  }
  function currentCopper(report, owned) {
    if (!report || report.state === "none") return {copper: null, copperProblem: null};
    const current = G.WaffleCopper.currentRegions(report);
    const copper = current.length ? {regions: owned ? current : current.map(pourCopy)} : null;
    if (report.state === "current") return {copper, copperProblem: null};
    return {copper, copperProblem: report.reason || report.state};
  }
  // A row's object, by how the row holds it (hold):
  //   "copy"   a copy made now (a preview's edited object, which a drag goes on changing);
  //   "own"    the object itself, which nothing else changes (a detached snapshot's, a recorded value);
  //   "share"  the editor's live object. It is read through a copy when the row is resolved, so what
  //            the result keeps (and freezes) is the copy's, and a later edit in place leaves it as it
  //            was. Before such a row is replaced, advance() gives it the value its object had at the
  //            row's revision from the journal (holdRecorded): the board is not held twice over.
  const rowFor = (geometry, item, hold = "copy") => new Row(geometry, item, hold);
  class Row {
    constructor(geometry, item, hold) {
      this.id = item?.id; this.item = item && hold === "copy" ? clone(item) : item; this.geometry = geometry;
      this.result = null; this.extent = null; this.ext = -1; this.shared = !!item && hold === "share";
    }
    // Made when it is asked for, and kept by what asks, not by the row. (id: the object's when the row was made.)
    get owner() {
      const {documentId, instancePath} = this.geometry;
      return Object.freeze(this.item ? {documentId, instancePath, kind: "item", id: this.id} : {documentId, instancePath, kind: "board"});
    }
  }
  // A shared live item needs no deep clone when it has no nested objects that immutable() could alias
  // or freeze (vias/pads with flat fields or a flat tent object, non-keepout polygons, simple labels
  // and circles), or when it is a track/polyline whose point coordinates are copied directly.
  function isFlatObject(item) {
    if (!item || typeof item !== "object" || G.WafflePackedBoard.is(item)) return false;
    for (const key in item) {
      const v = item[key];
      if (v === null || typeof v !== "object") continue;
      if (key === "tent" && !Array.isArray(v)) {
        let flat = true;
        for (const tk in v) if (v[tk] !== null && typeof v[tk] === "object") { flat = false; break; }
        if (flat) continue;
      }
      return false;
    }
    return true;
  }
  function isSimplePolylineGraphic(item) {
    if (item.kind !== "graphic" || item.dimension || item.fill || item.arc || item.regionShape || item.text || item.richText || !Array.isArray(item.points)) return false;
    for (const key in item) {
      if (key === "points") continue;
      const v = item[key];
      if (v !== null && typeof v === "object") return false;
    }
    return true;
  }
  function itemOf(row) {
    if (!row.shared) return row.item;
    const item = row.item;
    if (item && !G.WafflePackedBoard.is(item)) {
      if (item.kind === "track" || item.kind === "polygon" && !item.keepout || isFlatObject(item)) return item;
      if (isSimplePolylineGraphic(item)) return {...item, points: item.points.map(p => [p[0], p[1]])};
      if (item.kind === "part" && item.bodies3d !== undefined) { const {bodies3d: _, ...rest} = item; return clone(rest); }
    }
    return clone(item);
  }
  // A shared row's result is not kept while a drag moves live objects outside the journal: it may
  // have read an object the drag has moved, which no journal record will name when the drag ends
  // where it started.
  const keeps = row => !row.shared || !liveDrag(row.geometry.project);
  function pathPlan(binding) {
    const {root, project, defs} = binding;
    if (root.kind === "pcb") return [{doc: root, instancePath: []}];
    const panel = module("WafflePanel").resolvedPlacement(project, root, defs);
    return [{doc: panel.board, realDoc: root, instancePath: [], panelProfile: panel.profile}, ...panel.instances.map(inst => ({
      doc: inst.board, instancePath: inst.instancePath, transform: inst.transform
    }))];
  }
  function snapshotOccurrences(binding, doc) {
    const cached = binding.collisions?.get(doc.id);
    if (cached) return cached.items;
    const original = binding.inputProject.documents.find(source => source.id === doc.id);
    const counts = new Map();
    for (const item of doc.items) counts.set(item.id, (counts.get(item.id) || 0) + 1);
    const used = new Set(counts.keys()), aliases = new WeakMap();
    const items = doc.items.map((item, index) => {
      if (counts.get(item.id) === 1) return item;
      let id = "geometry:" + index + ":" + item.id;
      while (used.has(id)) id += ":";
      used.add(id);
      aliases.set(original.items[index], id);
      return {...G.WafflePackedBoard.plain(item), id};
    });
    binding.collisions ??= new Map();
    binding.collisions.set(doc.id, {items, aliases, counts});
    return items;
  }
  function* orderedRows(groups) {
    for (const group of groups.values()) {
      if (group.unordered) ordered(group);
      yield* group.rows.values();
      // Board-derived regions follow explicit authored paths.
      yield group.board;
    }
  }
  // The rows in the order of the document's list: rows of objects the list holds, in its order, then
  // any others (an object that left after the rows were last brought up to date).
  function ordered(group) {
    const rows = new Map();
    for (const item of group.doc.items) { const row = group.rows.get(item.id); if (row && !rows.has(item.id)) rows.set(item.id, row); }
    for (const [id, row] of group.rows) if (!rows.has(id)) rows.set(id, row);
    group.rows = rows; group.unordered = false;
  }
  function lookupOwner(binding, key) {
    let group;
    if (binding.root.kind === "pcb") {
      if (key.documentId !== binding.root.id || !Array.isArray(key.instancePath) || key.instancePath.length) return;
      group = binding.groups.values().next().value;
    } else group = binding.groups.get(occurrenceKey(key));
    return key.kind === "item" ? group?.rows.get(key.id) : key.kind === "board" ? group?.board : undefined;
  }
  // Preview overlays iterate serialized owner keys and look owners up by key object. The
  // committed view reads the same per-occurrence rows directly and keeps their authored order.
  function keyedRows(binding) {
    return {
      owner: key => lookupOwner(binding, key),
      *[Symbol.iterator]() { for (const row of orderedRows(binding.groups)) yield [ownerKey(row.owner), row]; }
    };
  }
  function cold(binding, plan) {
    const groups = new Map();
    for (const input of plan) {
      const {doc, realDoc = doc, instancePath, transform, panelProfile} = input;
      const geometry = sourceBoard(binding.project, doc, binding, transform, instancePath, panelProfile);
      geometry.extentOwner = {extents: null, initCap: Math.max(16, doc.items.length + 1)};
      const board = rowFor(geometry, null), occurrence = occurrenceKey(board.owner);
      const group = {geometry, board, input, doc: realDoc, rows: new Map(), byDefinition: new Map(), shown: G.WaffleNoteFields?.shownIndex() ?? null};
      for (const item of doc.items) {
        if (group.rows.has(item.id)) {
          if (!binding.inputProject) throw Error("A board has duplicate authored item IDs");
          group.rows.clear();
          group.byDefinition.clear();
          group.shown?.clear();
          for (const localized of snapshotOccurrences(binding, doc)) indexItem(group, rowFor(geometry, localized, "own"));
          break;
        }
        const row = rowFor(geometry, item, binding.detached ? "own" : "share");
        indexItem(group, row);
      }
      groups.set(occurrence, group);
    }
    binding.groups = groups;
    binding.activePlan = plan;
    binding.layers = immutable(unionLayers([...groups.values()].map(g => g.geometry.layers)));
  }
  // The layers of every placed board, each once. A stack may name several dielectrics alike (two "Core" rows), so a
  // layer is told by its name and which one of that name it is in its own board.
  function unionLayers(boards) {
    const union = new Map();
    for (const layers of boards) {
      const met = new Map();
      for (const layer of layers) {
        const nth = met.get(layer.name) || 0;
        met.set(layer.name, nth + 1);
        union.set(JSON.stringify([layer.name, nth]), layer);
      }
    }
    return [...union.values()];
  }
  // byDefinition: the parts of each definition. shown (WaffleNoteFields.shownIndex): the objects whose
  // printed text shows a field of a named object (a label, a part's footprint text or value), resolved
  // again when such an object changes, and all of them when the library or another document changes (the
  // object shown may be a schematic part, the field a library one).
  function indexItem(group, row) {
    const {item} = row;
    group.rows.set(item.id, row);
    group.shown?.file(item, row.geometry.defs, group.doc);
    if (item.kind !== "part") return;
    let linked = group.byDefinition.get(item.def);
    if (!linked) group.byDefinition.set(item.def, linked = new Set());
    linked.add(item.id);
  }
  function unindexItem(group, item) {
    group.byDefinition.get(item.def)?.delete(item.id);
    group.shown?.drop(item.id);
  }
  // A panel places a board by its outline, or by its items' extent when it has none.
  function changedPlacement(doc, old, next) {
    return !next || geometryRebuilds(old, next) ||
      (doc.kind === "pcb" && !doc.outline?.length && (old.items !== next.items || old.library !== next.library));
  }
  function samePolygonGeometry(before, after) {
    const P = G.WafflePackedBoard;
    if (before.kind !== "polygon" || after.kind !== "polygon" ||
        !P.has(before, "copperBasis") && !P.has(after, "copperBasis")) return false;
    const {copperBasis: oldProof, ...oldGeometry} = P.plain(before), {copperBasis: newProof, ...newGeometry} = P.plain(after);
    return oldProof !== newProof && JSON.stringify(oldGeometry) === JSON.stringify(newGeometry);
  }
  function remember(changes, before, after) {
    if (!before && !after) return;
    const key = ownerKey((after || before).owner), previous = changes.get(key);
    changes.set(key, {before: previous ? previous.before : before, after});
  }
  function allRowsChanged(before, after) {
    const changes = new Map();
    for (const [occurrence, prior] of before) {
      const next = after.get(occurrence);
      for (const [id, row] of prior.rows) remember(changes, row, next?.rows.get(id));
      remember(changes, prior.board, next?.board);
    }
    for (const [occurrence, next] of after) {
      const prior = before.get(occurrence);
      for (const [id, row] of next.rows) if (!prior?.rows.has(id)) remember(changes, undefined, row);
      if (!prior) remember(changes, undefined, next.board);
    }
    return changes;
  }
  function journalChanges(history, index) {
    const changes = new Map();
    for (let k = index; k < history.length; k++)
      for (const {before, after} of history[k].owners.values()) remember(changes, before, after);
    const rows = [], boards = [];
    for (const {before, after} of changes.values()) {
      if (before?.owner.kind === "board" && after?.owner.kind === "board") boards.push([before, after]);
      else { if (before) rows.push(before); if (after) rows.push(after); }
    }
    return dirty(rows, boards);
  }
  // Whether an object that came, went or changed layer leaves the board's layers (material.layers)
  // as they are, told from the object alone. The layers are the stack-up's, seven fixed ones, and
  // each other layer an object uses, in the order first met: an object on a copper layer, on Multi
  // or on a fixed layer adds none and is the first on none, and an object appended to the list on
  // a layer the board already has comes after that layer's first. Anything else (a part, whose
  // layers are its footprint's; the last or first object of a layer of its own) is not told here.
  const FIXED_LAYERS = new Set(["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"]);
  function sameLayers(group, a, b, appended) {
    if (a?.kind === "part" || b?.kind === "part") return false;
    const none = name => !name || name === "Multi" || WaffleLayers.index(name) >= 0 || FIXED_LAYERS.has(name);
    if (a && !none(WaffleLayers.boardLayer(a))) return false;
    if (!b) return true;
    const layer = WaffleLayers.boardLayer(b);
    return none(layer) || !a && appended.includes(b) && group.geometry.layers.some(row => row.name === layer);
  }
  // Where the board's layers of their own come from: the object first met on each (material.layers
  // lists them in that order), and its place in the list, kept from edit to edit (group.firsts, read
  // from the list once). The layers stand over an edit when no object that came, went or moved was
  // the first met on one of its layers, none becomes the first (it stands after the first), and none
  // brings a layer the board does not have. The places follow the list through the journal
  // (WaffleJournal.placedItems).
  function firstsStand(group, doc, delta, since, seq) {
    const U = G.WaffleJournal, M = material(), defs = group.geometry.defs ?? M.defsOf(group.input?.project);
    if (!U?.placedItems || !M.itemLayers || seq == null) return false;
    const own = name => !!name && name !== "Multi" && WaffleLayers.index(name) < 0 && !FIXED_LAYERS.has(name);
    const layersOf = item => { const out = new Set(); if (item) M.itemLayers(doc, defs, item, name => { if (own(name)) out.add(name); }); return out; };
    let F = group.firsts;
    const tracked = F?.doc === doc ? new Map([...F.first.values()].map(f => [f.item, f.at])) : null;
    const placed = tracked && U.placedItems(doc, F.seq, Infinity, tracked), now = tracked && U.placedItems(doc, since, Infinity);
    if (!placed || !now || [...F.first.values()].some(f => !tracked.has(f.item))) {
      // Read from the list as it is now: it describes this edit's outcome, not its start.
      const first = new Map();
      for (let k = 0; k < doc.items.length; k++) for (const name of layersOf(doc.items[k])) if (!first.has(name)) first.set(name, {item: doc.items[k], at: k});
      group.firsts = {doc, seq, first};
      return false;
    }
    for (const f of F.first.values()) f.at = tracked.get(f.item);
    F.seq = seq;
    // (Once the layers may have changed, the first objects are read again when next asked.)
    const drop = () => { group.firsts = null; return false; };
    const firstOn = new Map([...F.first.values()].map(f => [f.item, f]));
    // Each object the journal names, as it was (its recorded value) and as it is.
    const read = U.recordedSides?.(doc, since);
    if (!read?.sides || read.seq !== seq) return drop();
    for (const e of read.sides) {
      const ref = e.item, was = typeof e.was === "string" ? JSON.parse(e.was) : e.was === undefined ? null : ref;
      const la = layersOf(was), lb = e.present ? layersOf(ref) : new Set(), at = e.present ? now.get(ref) : undefined;
      for (const name of lb) {
        const f = F.first.get(name);
        // A layer the board does not have, or the object first on it moved in the list.
        if (!f || f.item === ref && (at !== undefined || !la.has(name))) return drop();
        // An object that stayed in place gains a layer, or one is placed before the first.
        if (f.item !== ref && (at === undefined ? !la.has(name) : at < f.at)) return drop();
      }
      // The first object on a layer leaves it.
      if (firstOn.has(ref)) for (const name of la) if (F.first.get(name)?.item === ref && !lb.has(name)) return drop();
    }
    return true;
  }
  // Each shared row of an object the journal names since the previous revision takes the value its
  // object had then (the journal's record of it), so the row resolves as it was even after the object
  // was edited in place. A cost of what changed. False: the journal cannot say.
  function holdRecorded(binding, previous, next) {
    const U = G.WaffleJournal, values = new Map();
    for (const group of binding.groups.values()) {
      const {doc, rows} = group, old = previous.versions.get(doc), v = next.versions.get(doc);
      if (v?.items === old?.items) continue;
      let byId = values.get(doc);
      if (!byId) {
        const read = U?.recordedSides?.(doc, old?.seq);
        if (!read?.sides) return false;
        values.set(doc, byId = new Map());
        for (const {item, was} of read.sides) {
          if (was === undefined) continue;
          if (typeof was !== "string") return false;
          const value = JSON.parse(was);
          byId.set(value.id, {item, value});
        }
      }
      for (const [id, {item, value}] of byId) {
        const row = rows.get(id);
        if (row?.shared && row.item === item) { row.item = value; row.shared = false; }
      }
    }
    return true;
  }
  function advance(binding, next, plan, definitionChanges) {
    const U = G.WaffleJournal, previous = binding.stamp;
    if (!previous || !U) { cold(binding, plan); return null; }
    const rootVersion = next.versions.get(binding.root);
    if (rootVersion.floor !== previous.versions.get(binding.root)?.floor || !holdRecorded(binding, previous, next)) {
      cold(binding, plan);
      return null;
    }
    // Editor bindings keep live library definitions instead of deep-cloning every definition up front.
    // If a definition changed while any affected row (byDefinition, shown, or retained history) was never
    // resolved, fall back to cold so no stale before-extent reads the mutated live definition.
    if (definitionChanges?.size) {
      const unresolved = r => r && !r.result && r.ext < 0 && !r.extent;
      let unsafe = false;
      for (const group of binding.groups.values()) {
        for (const id of definitionChanges) for (const itemId of group.byDefinition.get(id) || []) if (unresolved(group.rows.get(itemId))) { unsafe = true; break; }
        if (!unsafe) for (const itemId of group.shown?.dependents([], true).keys() || []) if (unresolved(group.rows.get(itemId))) { unsafe = true; break; }
        if (unsafe) break;
      }
      if (!unsafe) for (const entry of binding.history) for (const {before, after} of entry.owners.values()) if (unresolved(before) || unresolved(after)) { unsafe = true; break; }
      if (unsafe) { cold(binding, plan); return null; }
    }
    const broadChange = plan !== binding.activePlan || [...next.versions].some(([doc, v]) => geometryRebuilds(previous.versions.get(doc), v));
    if (broadChange) {
      const old = binding.groups;
      cold(binding, plan);
      return allRowsChanged(old, binding.groups);
    }
    const deltas = [];
    for (const group of binding.groups.values()) {
      const {doc, rows, input} = group, old = previous.versions.get(doc), v = next.versions.get(doc);
      const itemsChanged = v?.items !== old?.items;
      const ordered = itemsChanged ? U.orderedItemChanges(doc, old?.seq, id => rows.has(id)) : null;
      const journal = itemsChanged && !ordered ? U.recordedChanges(doc, old?.seq) : null;
      const delta = ordered || (journal?.ids && {change: journal, append: [], reorder: true});
      if (itemsChanged && !delta) {
        cold(binding, plan);
        return null;
      }
      // (An object that moved in the list may now be met first on its layers: one that adds a layer moved.)
      const placed = delta?.reorder ? U.placedItems?.(doc, old?.seq) : null;
      const objectsMay = delta && ([...delta.change.ids].some(id => {
        const a = rows.get(id)?.item, b = delta.change.items.get(id);
        return ["kind", "layer", "fromLayer", "toLayer", "def"].some(key => a?.[key] !== b?.[key]) && !sameLayers(group, a, b, delta.append);
      }) || delta.reorder && (!placed || [...placed.keys()].some(item => !sameLayers(group, item, null, []))));
      const mayChangeLayers = objectsMay && (!!definitionChanges?.size || !firstsStand(group, doc, delta, old?.seq, v?.seq)) || copperVersion(v) !== copperVersion(old) || definitionChanges?.size && [...definitionChanges].some(id => group.byDefinition.has(id));
      if (mayChangeLayers && JSON.stringify(material().layers(input.doc, binding.project)) !== JSON.stringify(group.geometry.layers)) {
        const old = binding.groups;
        cold(binding, plan);
        return allRowsChanged(old, binding.groups);
      }
      deltas.push({group, delta});
    }
    const changed = new Map();
    for (const {group, delta} of deltas) {
      const {doc, rows, input} = group, old = previous.versions.get(doc), v = next.versions.get(doc);
      if (copperVersion(v) !== copperVersion(old) || !input.panelProfile && (v?.items !== old?.items || definitionChanges?.size) &&
          (input.doc.pcbDrawing?.pours?.length || group.geometry.copper || group.geometry.copperProblem)) {
        const {doc: authored, instancePath, transform, panelProfile} = input;
        // Only items or poured copper changed (no field of the board outside pours, no definition):
        // the board's metadata, layers and mask rules stand without deep-cloning doc metadata.
        const copperChanged = copperVersion(v) !== copperVersion(old);
        const reuseBoard = !definitionChanges?.size && outside(v) === outside(old);
        const reused = reuseBoard ? sourceBoardAgain(group.board.geometry, binding.project, authored, binding, copperChanged) : null;
        const nextBoard = rowFor(reused ||
          sourceBoard(binding.project, authored, binding, transform, instancePath, panelProfile), null);
        // Its kept regions reuse the inks of the last resolved board row (resolved(): row.prior).
        nextBoard.prior = group.board.result ? group.board : group.board.prior;
        remember(changed, group.board, nextBoard);
        group.board = nextBoard;
      }
      if (definitionChanges?.size) {
        group.geometry = {...group.geometry, defs: binding.defs};
        for (const id of definitionChanges) for (const itemId of group.byDefinition.get(id) || []) {
          const before = rows.get(itemId), after = rowFor(group.geometry, before.item, before.shared ? "share" : "own");
          rows.set(itemId, after);
          group.shown?.file(after.item, binding.defs, group.doc);
          remember(changed, before, after);
        }
      }
      // The objects that show a field of an object that changed, resolved again below.
      const shown = new Set();
      if (definitionChanges?.size || old?.others !== v?.others) for (const id of group.shown?.dependents([], true).keys() || []) shown.add(id);
      if (delta) {
        const {change, append, reorder} = delta;
        // The edited objects as they were and are: the objects that show their fields follow them.
        const sides = [];
        for (const id of change.ids) {
          const before = group.rows.get(id), item = change.items.get(id);
          sides.push(before?.item, item);
          if (before) {
            unindexItem(group, before.item);
            if (!item) {
              remember(changed, before, undefined);
              group.rows.delete(id);
            } else {
              const row = rowFor(group.geometry, item, "share");
              indexItem(group, row);
              if (samePolygonGeometry(before.item, row.item)) { row.result = before.result; row.extent = before.extent; row.ext = before.ext; before.ext = -1; }
              else remember(changed, before, row);
            }
          } else if (reorder && item) {
            const row = rowFor(group.geometry, item, "share");
            indexItem(group, row);
            remember(changed, undefined, row);
          }
        }
        for (const item of append) {
          const row = rowFor(group.geometry, item, "share");
          indexItem(group, row);
          remember(changed, undefined, row);
          sides.push(item);
        }
        for (const id of group.shown?.dependents(sides).keys() || []) if (!change.ids.has(id)) shown.add(id);
        // A genuine Undo can reinsert a deleted item in the middle. The journal still owns membership;
        // only the order of the rows follows the document's list, and it is read when the rows are
        // walked in order (orderedRows), not after every edit.
        if (reorder) group.unordered = true;
      }
      for (const id of shown) {
        const before = rows.get(id);
        if (!before || delta?.change.ids.has(id)) continue;
        const after = rowFor(group.geometry, before.item, before.shared ? "share" : "own");
        rows.set(id, after);
        remember(changed, before, after);
      }
    }
    return changed;
  }

  function revision(binding, kind) {
    const token = Object.freeze({projectId: binding.project.id, rootId: binding.root.id, kind, generation: String(++generation)});
    lineage.set(token, binding);
    return token;
  }
  // Poured copper is matched by region (pourCopy identity: the same ink), wherever its index moved;
  // a region on one side only is changed without serialising it.
  function* changedPours(before, after) {
    const kept = new Set(), source = new Map();
    for (const [region, entry] of before.pourInks || []) source.set(entry.ink, region);
    const left = [], right = [], ink = new Map();
    for (const feature of before.value.features) if (feature.key.role === "pour") left.push(feature);
    for (const feature of after.value.features) if (feature.key.role === "pour") right.push(feature);
    for (const feature of left) ink.set(feature.ink, feature);
    for (const feature of right) {
      const was = ink.get(feature.ink);
      if (was && source.has(feature.ink) && was.key.layer === feature.key.layer && was.net === feature.net && was.polarity === feature.polarity && !kept.has(was)) kept.add(was);
      else yield feature;
    }
    for (const feature of left) if (!kept.has(feature)) yield feature;
    yield* changedFeatures(before.value.features.filter(f => f.key.role !== "pour"), after.value.features.filter(f => f.key.role !== "pour"));
  }
  function* changedFeatures(before, after) {
    const left = new Map(before.map(feature => [featureKey(feature.key), feature]));
    const right = new Map(after.map(feature => [featureKey(feature.key), feature]));
    for (const id of new Set([...left.keys(), ...right.keys()])) {
      const was = left.get(id), next = right.get(id);
      if (JSON.stringify(was) !== JSON.stringify(next)) { if (was) yield was; if (next) yield next; }
    }
  }
  const noRegions = Object.freeze([]);
  // What a region's true arcs are compared by: the copper that holds them (no list is built from
  // its runs), or the list itself.
  const arcsKey = pour => module("WafflePCBPours").heldField?.(pour, "arcs") || pour.arcs;
  function sameCopperInk(a, b) {
    const P = module("WafflePCBPours");
    // sameData: the pour engine compares a region's data without joining its text.
    if (!(a.layer === b.layer && (a.net || null) === (b.net || null) &&
      a.count === b.count && (P.sameData ? P.sameData(a, b) : a.data === b.data))) return false;
    if (arcsKey(a) === arcsKey(b)) return true;
    const left = a.arcs || noRegions, right = b.arcs || noRegions;
    return left === right || Array.isArray(left) && Array.isArray(right) && same(left, right);
  }
  // The extent of a stored region's copper, kept by region (pourCopy: a kept region keeps its copy),
  // so a board that loses or regains its whole archive costs the regions not seen before.
  const copperBoxes = new WeakMap();
  function copperBounds(pour, row) {
    // A region this row resolved already has its extent (resolved(): pourInks).
    const inked = row.result?.pourInks?.get(pour);
    if (inked) return inked.bounds;
    const P = module("WafflePCBPours"), data = P.dataKey ? P.dataKey(pour) : pour.data, arcs = arcsKey(pour), held = copperBoxes.get(pour);
    if (held && held.data === data && held.count === pour.count && held.arcs === arcs) return held.box;
    let box = null;
    if (pour.arcs?.length) {
      const ink = copperInk(pour);
      box = ink && inkBounds(ink);
    } else {
      // Straight copper uses every point in the outer ring. Read the decoded
      // coordinates directly, avoiding a temporary feature and edges for damage.
      const outer = P.contours(pour)[0];
      if (outer?.length) {
        box = boxOf();
        for (let i = 0; i < outer.length; i += 2) {
          box[0] = Math.min(box[0], outer[i]); box[1] = Math.min(box[1], outer[i + 1]);
          box[2] = Math.max(box[2], outer[i]); box[3] = Math.max(box[3], outer[i + 1]);
        }
      }
    }
    if (box) bounded(box, row.owner);
    copperBoxes.set(pour, {data, count: pour.count, arcs, box});
    return box;
  }
  // The layers and extents a replaced board row changed. A board's copper report is read here, as
  // resolving the row would read it: a row nobody read before the board changed has none (sourceBoard).
  function boardDamage(before, after, note) {
    const a = before.geometry, b = after.geometry;
    // Only plain board rows have precisely the outline and the archived
    // copper below. Panel profile and transformed damage use resolved ink.
    if (!a.transform && !b.transform && !a.panelProfile && !b.panelProfile &&
        (a.doc.outline === b.doc.outline || JSON.stringify(a.doc.outline) === JSON.stringify(b.doc.outline)) &&
        (a.doc.boardShape === b.doc.boardShape || JSON.stringify(a.doc.boardShape) === JSON.stringify(b.doc.boardShape))) {
      const prior = a.copper?.regions || noRegions, next = b.copper?.regions || noRegions;
      // Equal copper (a kept region is the same copy) has no damage and resolves nothing.
      if (prior.length === next.length && prior.every((pour, index) => pour === next[index] || sameCopperInk(pour, next[index]))) return;
      // A freshness transition or partial pour change: match unchanged regions by identity then ink
      // and compute exact bounds only for added/removed regions, without resolving all board pours.
      if (!prior.length || !next.length) {
        const row = prior.length ? before : after;
        for (const pour of prior.length ? prior : next) {
          const box = copperBounds(pour, row);
          if (box) note(pour.layer, box);
        }
        return;
      }
      const leftCounts = new Map();
      for (let i = 0; i < prior.length; i++) leftCounts.set(prior[i], (leftCounts.get(prior[i]) || 0) + 1);
      const rightRem = [];
      for (let i = 0; i < next.length; i++) {
        const p = next[i], c = leftCounts.get(p);
        if (c > 0) leftCounts.set(p, c - 1);
        else rightRem.push(p);
      }
      const leftRem = [];
      for (const [p, c] of leftCounts) for (let k = 0; k < c; k++) leftRem.push(p);
      if (leftRem.length && rightRem.length) {
        const buckets = new Map();
        const keyOf = p => (p.layer || "") + "\u0000" + (p.net || "") + "\u0000" + (p.count || 0);
        for (let i = 0; i < leftRem.length; i++) {
          const k = keyOf(leftRem[i]);
          let list = buckets.get(k);
          if (!list) buckets.set(k, list = []);
          list.push(i);
        }
        const leftUsed = new Uint8Array(leftRem.length);
        for (let i = 0; i < rightRem.length; i++) {
          const p = rightRem[i], list = buckets.get(keyOf(p));
          let matched = false;
          if (list) for (let j = 0; j < list.length; j++) {
            const li = list[j];
            if (!leftUsed[li] && sameCopperInk(leftRem[li], p)) { leftUsed[li] = 1; matched = true; break; }
          }
          if (!matched) { const box = copperBounds(p, after); if (box) note(p.layer, box); }
        }
        for (let i = 0; i < leftRem.length; i++) if (!leftUsed[i]) { const box = copperBounds(leftRem[i], before); if (box) note(leftRem[i].layer, box); }
      } else {
        for (let i = 0; i < leftRem.length; i++) { const box = copperBounds(leftRem[i], before); if (box) note(leftRem[i].layer, box); }
        for (let i = 0; i < rightRem.length; i++) { const box = copperBounds(rightRem[i], after); if (box) note(rightRem[i].layer, box); }
      }
      return;
    }
    // Copper replaced in part: matched by region, the kept regions' inks reused (changedPours).
    const was = resolved(before);
    // The rows between may never have been resolved (the paths above resolve none), so the row
    // made at advance() may hold no inks to reuse: the row just resolved has those of every kept region.
    if (!after.result && !after.prior?.result?.pourInks?.size && a.transform === b.transform) after.prior = before;
    for (const feature of changedPours(was, resolved(after))) note(feature.key.layer, feature.bounds);
  }
  function dirty(rows, boards = []) {
    const owners = new Map(), layers = new Set(), bounds = new Map();
    const noteBounds = box => { if (box) bounds.set(box.join(","), box); };
    for (const row of rows) {
      const result = extent(row);
      owners.set(ownerKey(row.owner), row.owner);
      for (const layer of result.layers) layers.add(layer);
      noteBounds(result.bounds);
    }
    // items: the authored items' layers and extents alone. A reader that needs no board copper
    // (online DRC) reads them without resolving a refilled board.
    const items = immutable({layers: [...layers], bounds: [...bounds.values()]});
    if (!boards.length) return immutable({kind: "incremental", owners: [...owners.values()], layers: items.layers, bounds: items.bounds, items});
    for (const [, after] of boards) owners.set(ownerKey(after.owner), after.owner);
    // Profile, imported copper and solved pours share a board owner. Preserve the
    // layers and extent of each unchanged feature during a copper publication.
    // Resolved on first read of layers or bounds: a refill decodes the regions it changed.
    let whole = null;
    const all = () => whole ??= (() => {
      for (const [before, after] of boards) boardDamage(before, after, (layer, box) => { layers.add(layer); noteBounds(box); });
      return immutable({layers: [...layers], bounds: [...bounds.values()]});
    })();
    return Object.freeze({kind: "incremental", owners: immutable([...owners.values()]), items,
      get layers() { return all().layers; }, get bounds() { return all().bounds; }});
  }
  function mayBeOnLayer(row, layer) {
    const {item, geometry} = row;
    if (!layer) return true;
    const placed = face => geometry.transform?.layer(face) ?? face;
    if (!item) return layer === "Outline" || geometry.copper?.regions.some(pour => placed(pour.layer) === layer);
    if (item.kind === "track" || item.kind === "graphic" && !item.dimension) {
      const face = item.layer || "Top";
      return placed(face) === layer || module("WaffleResolvedLand").traceOpenings(item, face)
        .some(film => placed(film.layer) === layer);
    }
    if (item.kind === "label") return placed(WaffleLayers.boardLayer(item)) === layer;
    return true;
  }

  function makeView(binding, token, assertCurrent, changes, overlay) {
    const lookup = overlay ? key => overlay.owner(key) : key => lookupOwner(binding, key);
    const rows = overlay ? () => overlay.values() : () => orderedRows(binding.groups);
    const deltas = new WeakMap();
    const iterable = build => ({
      [Symbol.iterator]() {
        assertCurrent();
        const source = build();
        return {[Symbol.iterator]() { return this; }, next() { assertCurrent(); return source.next(); }};
      }
    });
    function* features({layer, bounds} = {}) {
      for (const row of rows()) {
        if (!mayBeOnLayer(row, layer)) continue;
        if (bounds) {
          if (row.result) { if (row.result.bounds && !intersects(row.result.bounds, bounds)) continue; }
          else if (row.ext >= 0) { if (!row.geometry.extentOwner.extents.intersects(row.ext, bounds)) continue; }
          else if (row.extent?.bounds && !intersects(row.extent.bounds, bounds)) continue;
        }
        const result = resolved(row);
        for (const feature of result.value.features)
          if ((!layer || feature.key.layer === layer) && (!bounds || intersects(feature.bounds, bounds))) yield feature;
      }
    }
    function* bores({crossesLayer, bounds} = {}) {
      const layer = crossesLayer && binding.layers.find(row => row.name === crossesLayer);
      if (crossesLayer && !layer) return;
      for (const row of rows()) for (const {bore, bounds: b} of resolveDrilling(row).bores)
        if ((!layer || material().overlapsZ(bore.z, layer.z)) && (!bounds || intersects(bounds, b))) yield bore;
    }
    const drillDiagnostics = () => iterable(function* () {
      for (const row of rows()) yield* resolveDrilling(row).diagnostics;
    });
    const view = Object.freeze({
      get revision() { assertCurrent(); return token; },
      get layers() { assertCurrent(); return binding.layers; },
      assertCurrent,
      changes(since) {
        assertCurrent();
        if (since === token) return dirty([]);
        if (!since || typeof since !== "object") return {kind:"cold"};
        let delta = deltas.get(since);
        if (!delta) deltas.set(since, delta = changes(since));
        return delta;
      },
      // once: the caller reads this owner's geometry once and keeps what it needs (resolved(): keep).
      owner(key, once = false) { assertCurrent(); const row = lookup(key); return row ? resolved(row, false, !once).value : undefined; },
      diagnostics() { assertCurrent(); return iterable(function* () { for (const row of rows()) yield* resolved(row).diagnostics; }); },
      features(filter) { assertCurrent(); return iterable(() => features(filter)); },
      bores(filter) { assertCurrent(); return iterable(() => bores(filter)); },
      area(key, stage) {
        assertCurrent();
        const row = lookup(key.owner), result = row && resolved(row);
        const feature = result?.keys ? result.keys.get(featureKey(key)) :
          result?.value.features.find(feature => sameFeature(feature.key, key));
        if (!feature) return Object.freeze([]);
        const drill = stage === "finished" ? [...bores({crossesLayer: key.layer, bounds: feature.bounds})] : [];
        return immutable(material().featureArea(feature, drill, stage, binding));
      },
      layerArea(layer, stage, bounds, z) {
        assertCurrent();
        if (binding.detached && binding.layers.some(occupied => occupied.name === layer && occupied.kind === "copper")) {
          const unready = [...binding.groups.values()].find(group => group.board.geometry.copperProblem);
          if (unready) throw Error("Settle copper before composing a detached copper layer (" + unready.board.geometry.copperProblem + ")");
        }
        const drill = stage === "finished" ? [...bores({bounds})] : [];
        const artwork = [...features({layer, bounds})].filter(feature => feature.key.role !== "keepout");
        return immutable(material().layerArea(artwork, drill, layer, stage, bounds, z, binding));
      }
    });
    views.set(view, {binding, token, rows: overlay || keyedRows(binding), lookup, assertCurrent, drillDiagnostics});
    return view;
  }
  // Output options produce parallel views of the same committed inputs. Compare
  // only film/by-face treatments and keep the physical copper owners out of this delta.
  function filmChanges(binding, since) {
    const old = lineage.get(since);
    if (!old || since !== old.token || old.project !== binding.project || old.root !== binding.root ||
        !old.stamp || !same(old.stamp.key, binding.stamp.key)) return {kind: "cold"};
    const altered = key => old.defaults[key] !== binding.defaults[key];
    const mask = ["maskExpansion", "overrideExpansions", "tentVias", "tentTop", "tentBottom"].some(altered);
    const paste = ["pasteExpansion", "overrideExpansions"].some(altered);
    const owners = [], layers = new Set(), bounds = new Map();
    const relevant = feature => mask && feature.key.role === "mask" || paste && feature.key.role === "paste";
    for (const current of orderedRows(binding.groups)) {
      if (!["part", "pad", "via"].includes(current.item?.kind)) continue;
      const before = lookupOwner(old, current.owner), a = resolved(before), b = resolved(current);
      const left = a.value.features.filter(relevant), right = b.value.features.filter(relevant);
      const treatment = mask && JSON.stringify(a.value.bores.map(bore => bore.treatment)) !==
        JSON.stringify(b.value.bores.map(bore => bore.treatment));
      let ownerChanged = treatment;
      for (const feature of changedFeatures(left, right)) {
        ownerChanged = true;
        layers.add(feature.key.layer);
        bounds.set(feature.bounds.join(","), feature.bounds);
      }
      if (!ownerChanged) continue;
      owners.push(current.owner);
      if (treatment) for (const entry of b.bores) bounds.set(entry.bounds.join(","), entry.bounds);
    }
    return immutable({kind:"incremental", owners, layers:[...layers], bounds:[...bounds.values()]});
  }
  function validateSource(project, root) {
    if (!project?.documents?.includes(root) || root.kind !== "pcb" && root.kind !== "panel")
      throw TypeError("Geometry requires a PCB or panel in the supplied project");
  }
  function captureDefinitions(binding) {
    const versions = new Map(), defs = new Map(), changed = new Set(binding.defs?.keys());
    const U = G.WaffleJournal;
    for (const def of binding.project.library) {
      const version = U?.definitionVersion?.(def) ?? 0, prior = binding.definitionSources?.get(def.id);
      const unchanged = prior?.def === def && prior.version === version;
      versions.set(def.id, {def, version});
      defs.set(def.id, def);
      if (unchanged) changed.delete(def.id);
      else changed.add(def.id);
    }
    binding.definitionSources = versions;
    binding.defs = defs;
    return changed;
  }

  function read(source, values, outputRegions) {
    const {kind, project, root} = source, defaults = defaultsOf(values);
    validateSource(project, root);
    if (kind === "snapshot") {
      if (liveDrag(project) || requiresRuleQuery(project, root)) throw stale();
      if (!source.revision || source.revision.kind === "preview" || source.revision.projectId !== project.id ||
          source.revision.rootId !== root.id || typeof source.revision.generation !== "string")
        throw stale();
      const current = lineage.get(source.revision);
      if ((!current && source.revision.kind !== "snapshot") ||
          (current && (current.project !== project || current.root !== root || current.token !== source.revision))) throw stale();
      current?.view?.assertCurrent();
      const copy = clone(project), snapshot = copy.documents.find(doc => doc.id === root.id);
      const defs = new Map(copy.library.map(def => [def.id, def]));
      const binding = {project: copy, root: snapshot, defs, defaults, detached: true, preview: 0, inputProject: project, outputRegions: outputRegions && clone(outputRegions)};
      cold(binding, pathPlan(binding));
      delete binding.inputProject;
      const token = binding.token = revision(binding, "snapshot");
      return binding.view = makeView(binding, token, () => {}, () => ({kind: "cold"}));
    }
    if (kind !== "editor") throw TypeError("Invalid geometry source");
    let roots = bindings.get(project);
    if (!roots) bindings.set(project, roots = new WeakMap());
    let options = roots.get(root);
    if (!options) roots.set(root, options = new Map());
    const defaultKey = JSON.stringify(defaults);
    let binding = options.get(defaultKey);
    if (!binding) {
      if (options.size >= 8) options.delete(options.keys().next().value);
      options.set(defaultKey, binding = {project, root, defaults, sources: [], history: [], preview: 0});
    }
    const known = stamp(project, root, binding.sources, showsFields(binding));
    if (!known) throw stale();
    if (binding.stamp && same(known.key, binding.stamp.key)) return binding.view;
    if (liveDrag(project) || requiresRuleQuery(project, root)) throw stale();
    const rootVersion = known.versions.get(root), lastVersion = binding.stamp?.versions.get(root);
    const definitionChanges = !binding.defs || rootVersion.library !== lastVersion?.library || rootVersion.floor !== lastVersion?.floor ?
      captureDefinitions(binding) : null;
    if (!binding.plan || root.kind === "panel" &&
        [...known.versions].some(([doc, next]) => changedPlacement(doc, binding.stamp?.versions.get(doc), next)))
      binding.plan = pathPlan(binding);
    binding.sources = [...new Set(binding.plan.map(p => p.realDoc || p.doc))].filter(doc => doc !== root);
    const next = stamp(project, root, binding.sources, showsFields(binding));
    if (!next) throw stale();
    const edited = advance(binding, next, binding.plan, definitionChanges);
    const previous = binding.token;
    binding.stamp = next;
    const token = binding.token = revision(binding, "committed");
    if (!edited) binding.history.length = 0;
    else {
      binding.history.push({previous, owners: edited});
      const count = (list, of) => { let n = 0; for (const x of list) n += of(x); return n; };
      const most = Math.max(historyRows, count(binding.groups.values(), group => group.rows.size) / 2);
      let held = count(binding.history, entry => entry.owners.size);
      while (binding.history.length > historyLimit || held > most && binding.history.length > 1) {
        const evicted = binding.history.shift();
        held -= evicted.owners.size;
        for (const {before} of evicted.owners.values()) releaseRow(before);
      }
    }
    const assertCurrent = () => {
      const v = stamp(project, root, binding.sources, next.shown);
      if (binding.token !== token || !v || !same(next.key, v.key)) throw stale();
    };
    binding.view = makeView(binding, token, assertCurrent, since => {
      const index = binding.history.findIndex(entry => entry.previous === since);
      return index < 0 ? filmChanges(binding, since) : journalChanges(binding.history, index);
    });
    return binding.view;
  }

  function overlayRows(base, entries) {
    return {
      owner(key) { const k = ownerKey(key); return entries.has(k) ? entries.get(k) : base.owner(key); },
      *[Symbol.iterator]() {
        const appended = new Map(entries);
        for (const [key, row] of base) {
          const current = entries.has(key) ? entries.get(key) : row;
          appended.delete(key);
          if (current) yield [key, current];
        }
        for (const pair of appended) if (pair[1]) yield pair;
      },
      *values() { for (const [, row] of this) yield row; }
    };
  }
  function preview(base, edits) {
    const parent = views.get(base);
    if (!parent) throw TypeError("Unknown resolved geometry view");
    parent.assertCurrent();
    const {binding: original} = parent, binding = {...original, detached: false};
    // replace: owner key -> preview row (undefined removes it); owners: the same keys' owner objects.
    const beforeRows = parent.rows, replace = new Map(), owners = new Map(), definitions = new Set();
    const put = (key, owner, row) => { replace.set(key, row); owners.set(key, owner); };
    let fromRows = beforeRows;
    for (const edit of edits) {
      if (edit.kind !== "definition") continue;
      if (!definitions.size) binding.defs = new Map(original.defs);
      definitions.add(edit.id);
      if (edit.value) binding.defs.set(edit.id, clone(edit.value));
      else binding.defs.delete(edit.id);
    }
    for (const edit of edits) {
      if (edit.kind !== "board") continue;
      const occurrence = occurrenceKey(edit.owner), group = binding.groups.get(occurrence);
      if (!group || edit.owner.kind !== "board" || edit.value.id !== group.doc.id || edit.value.kind !== group.doc.kind)
        throw TypeError("Invalid preview board owner");
      const incoming = clone(edit.value);
      const documents = binding.project.documents.map(doc => doc === group.doc ? incoming : doc);
      const boardProject = {...binding.project, documents};
      if (binding.root === group.doc) {
        binding.root = incoming;
        binding.project = boardProject;
        cold(binding, pathPlan(binding));
        fromRows = keyedRows(binding);
        for (const [key, row] of beforeRows) put(key, row.owner, undefined);
        for (const [key, row] of fromRows) put(key, row.owner, row);
      } else {
        const {input} = group, layers = binding.layers;
        const stage = {...binding, project: boardProject};
        cold(stage, [{...input, doc: incoming}]);
        const replacement = stage.groups.get(occurrence);
        for (const row of [group.board, ...group.rows.values()]) put(ownerKey(row.owner), row.owner, undefined);
        for (const [key, row] of keyedRows(stage)) put(key, row.owner, row);
        binding.groups = new Map(binding.groups).set(occurrence, replacement);
        binding.layers = layers;
      }
    }
    const rows = overlayRows(fromRows, replace);
    if (definitions.size) for (const [key, row] of rows) if (definitions.has(row.item?.def))
      put(key, row.owner, rowFor({...row.geometry, defs: binding.defs, extentOwner: null}, row.item));
    for (const edit of edits) {
      if (edit.kind !== "item") continue;
      const group = binding.groups.get(occurrenceKey(edit.owner));
      if (!group || edit.owner.kind !== "item" || edit.value && edit.value.id !== edit.owner.id)
        throw TypeError("Invalid preview item owner");
      put(ownerKey(edit.owner), edit.owner, edit.value ? rowFor({...group.geometry, defs: binding.defs, extentOwner: null}, edit.value) : undefined);
    }
    const changed = [];
    for (const [key, row] of replace) {
      const before = beforeRows.owner(owners.get(key));
      if (before) changed.push(before);
      if (row) changed.push(row);
    }
    const ticket = ++original.preview, token = revision(binding, "preview");
    const assertCurrent = () => {
      parent.assertCurrent();
      if (original.preview !== ticket) throw stale();
    };
    return makeView(binding, token, assertCurrent, since => since === parent.token ? dirty(changed) : {kind: "cold"}, rows);
  }

  function requiresRuleQuery(project, root) {
    const L = G.WaffleLazy, R = G.WaffleRules;
    if (!L || !R || G.WaffleDesignQuery && G.WaffleQueryExchange) return false;
    const sources = root.kind === "panel" ? module("WafflePanel").sourceBoards(project, root, {allowIncomplete: true}) : [root];
    return sources.some(doc => L.needsRuleQuery(R.stored(doc, project), "pcb"));
  }

  function authoredRow(view, item, documentId, instancePath = []) {
    const state = views.get(view);
    if (!state) throw TypeError("Unknown resolved geometry view");
    state.assertCurrent();
    const collision = state.binding.collisions?.get(documentId), alias = collision?.aliases.get(item);
    const ambiguous = (collision?.counts.get(item.id) || 0) > 1;
    if (ambiguous && !alias) throw Error("Use the actual authored object to resolve an ambiguous item ID");
    const row = state.lookup({kind:"item", documentId, instancePath, id:alias || item.id});
    return {row, ambiguous, detached:state.binding.detached};
  }

  // The same resolver for a reader that keeps what each owner makes (WafflePackedStore): its bounds,
  // features and bores (each {bore, bounds}), as the owner's frozen values. Null while the board cannot be read.
  function boardItemGeometry(project, doc, defs) {
    if (liveDrag(project) || requiresRuleQuery(project,doc)) return null;
    const geometry = boardGeometry(project,doc,{detached:true,defs,defaults:defaultsOf()},null,[],false);
    return item => {
      const {bounds, value, bores} = resolved(rowFor(geometry,item));
      return {bounds, features: value.features, bores};
    };
  }
  G.WaffleGeometryReceipts = Object.freeze({
    requiresRuleQuery,
    outputSnapshot(project, root, defaults, regions) {
      const revision = {kind:"snapshot", projectId:project.id, rootId:root.id, generation:"step"};
      return read({kind:"snapshot", project, root, revision}, defaults, regions);
    },
    drillDiagnostics(view) { return views.get(view)?.drillDiagnostics(); },
    itemOwner(view, item, documentId, instancePath) {
      const {row, ambiguous} = authoredRow(view, item, documentId, instancePath);
      return row ? {owner:row.owner, ambiguous} : null;
    },
    // Manufacturing walks authored tracks and graphics once in plot order. Keep
    // the same feature validation, without retaining an unused owner summary.
    itemArtwork(view, item, documentId) {
      const {row, ambiguous, detached} = authoredRow(view, item, documentId);
      if (!detached || !row || row.item.kind !== "track" && row.item.kind !== "graphic")
        throw TypeError("Expected detached track or graphic artwork");
      return {features:resolved(row, true), ambiguous};
    },
    // A synchronous PCB scan can consume each owner's physical bounds immediately. Use the same
    // resolver as a revisioned view, releasing each owner's artwork after its bounds are read.
    boardItemBounds(project, doc, defs) {
      const resolve = boardItemGeometry(project, doc, defs);
      return resolve && (item => resolve(item).bounds);
    },
    boardItemGeometry,
    geometryRebuilds,
    liveDrag,
    ownerBounds(view, owner) {
      const state = views.get(view);
      if (!state) throw TypeError("Unknown resolved geometry view");
      state.assertCurrent();
      const row = state.lookup(owner);
      return row ? extent(row).bounds : null;
    }
  });

  function readEditor(project, root, defaults) {
    if ((root?.kind !== "pcb" && root?.kind !== "panel") || !project.documents.includes(root)) return null;
    try { return read({kind: "editor", project, root}, defaults); }
    catch (error) { if (error.code === "STALE_GEOMETRY") return null; throw error; }
  }

  async function prepareEditor(host, project, root, defaults) {
    const current = () => host.project() === project && project.documents.includes(root);
    if (!current()) return null;
    await G.WaffleLazy.need(root.kind === "panel" ? ["WaffleJournal", "WafflePanel"] : "WaffleJournal");
    if (!current()) return null;
    if (requiresRuleQuery(project, root)) {
      await G.WaffleLazy.need(["WaffleDesignQuery", "WaffleQueryExchange"]);
      if (!current()) return null;
    }
    // A verified folder already has a receipt. A replacement outside a folder may still have
    // the previous project's Undo baseline until the idle journal catches up.
    if (!host.drag() && !stamp(project, root, [])) G.WaffleJournal.sync(project);
    return readEditor(project, root, defaults);
  }

  // For tests: the kept first object of each layer of its own on an editor-bound board, [layer, id, place].
  function keptFirsts(project, root) {
    for (const binding of bindings.get(project)?.get(root)?.values() || []) for (const group of binding.groups?.values() || [])
      if (group.firsts) return {seq: group.firsts.seq, rows: [...group.firsts.first].map(([name, f]) => [name, f.item.id, f.at])};
    return null;
  }
  // For tests: what the rows of an editor-bound board keep, by object kind: {kind: {rows, results, extents, shared}}.
  function keptRows(project, root) {
    const out = {};
    for (const binding of bindings.get(project)?.get(root)?.values() || []) for (const group of binding.groups?.values() || [])
      for (const row of group.rows.values()) {
        const k = out[row.item.kind] ??= {rows: 0, results: 0, extents: 0, shared: 0};
        k.rows++; if (row.result) k.results++; if (row.ext >= 0 || row.extent) k.extents++; if (row.shared) k.shared++;
      }
    return out;
  }
  return Object.freeze({read, preview, readEditor, prepareEditor, keptFirsts, keptRows,
    flatten: (edges, toleranceMm) => curves().flatten(edges, toleranceMm),
    strokeOutline: (stroke, toleranceMm) => curves().strokeOutline(stroke, toleranceMm)
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleResolvedGeometry;
