"use strict";
// Physical projection for the design query compiler. Rule subjects can pass the
// exact features they already use for clearance. Board scans resolve the same
// geometry lazily by owner and retain it across committed local changes.
globalThis.WaffleDesignQueryGeometry = (() => {
  const K = () => globalThis.WaffleRules?.kit;
  const contexts = new WeakMap(), noDefinitions = new Map(), noAliases = Object.freeze([]);
  const finitePoint = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  const finiteBox = b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] <= b[2] && b[1] <= b[3];
  const isFeature = f => finiteBox(f?.box) && f?.core?.length > 0 && Number.isFinite(f?.radius);
  const ownerId = ref => ref?.ownerId ?? ref?.objectId ?? ref?.itemId ?? ref?.part?.id ?? ref?.parent?.id ?? ref?.id;
  const documentId = ref => ref?.documentId ?? ref?.docId;
  const instanceId = ref => ref?.occurrenceId ?? ref?.instanceId;
  function aliasesFor(item) {
    const {id, ref, name} = item, hasRef = typeof ref === "string" && ref && ref !== id;
    const hasName = typeof name === "string" && name && name !== id && name !== ref;
    if (hasRef && hasName) return [ref, name];
    if (hasRef || hasName) return [hasRef ? ref : name];
    return noAliases;
  }
  const union = (a, b) => a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b.slice();
  const featureBounds = fs => fs.reduce((b, f) => union(b, f.box), null);
  const spatialBounds = (box, radius) => {
    // Cover the compiler's binary64 relative comparison at the broad-phase edge.
    // The exact distance below has no query tolerance.
    const reach = radius + radius * 2e-12 + Number.EPSILON * Math.max(...box.map(Math.abs), radius);
    const bounds = [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach];
    return finiteBox(bounds) ? bounds : undefined;
  };

  function create({doc, defs, lookup, searchOwners, journal, revision, definitionSource, projectId, occurrence, canRead, allows, retained, isDragging} = {}) {
    const projected = new Map(), definitions = new Map();
    const currentDefs = () => (typeof defs === "function" ? defs() : defs) || noDefinitions;
    const dragLive = store => !!(isDragging ? isDragging() : store?.dragging?.(doc));
    let owners, names, frame, index, stackKeys = {};

    const stackKinds = new Set(["via", "part", "pad", "polygon"]), outerLayers = new Set([undefined, null, "", "Top", "Bottom", "Multi"]);
    const shapesStack = item => stackKinds.has(item.kind) || !outerLayers.has(item.layer);

    function sync() {
      if (!doc || doc.kind !== "pcb" || !K() || canRead?.() === false) return null;
      const store = typeof journal === "function" ? journal() : journal;
      if (store?.unrecorded?.() || retained && dragLive(store)) return null;
      const token = typeof revision === "function" ? revision() : revision;
      const state = store?.documentVersions?.(doc, undefined, true);
      const cold = !state && token != null ? store?.verifiedDocumentVersion?.(doc) : undefined;
      if (store?.documentVersions && !state && cold == null) return null;
      const current = {items:doc.items, count:doc.items.length, revision:token, defs:definitionSource?.(), state, store, cold};
      const previous = frame?.state, next = current.state;
      const sameSource = frame && current.items === frame.items && current.defs === frame.defs && store === frame.store && cold === frame.cold;
      const sameLayers = !stackKeys.layers || previous?.pours === next?.pours;
      if (sameSource && current.count === frame.count && current.revision === frame.revision &&
          previous?.seq === next?.seq && previous?.outer === next?.outer &&
          previous?.library === next?.library && sameLayers) {
        // (Copper poured since is noted: with no stacked land measured, it changes nothing that was.)
        frame.state = next;
        return frame;
      }
      const changes = sameSource && previous && next && previous.outer === next.outer && previous.library === next.library &&
        store.recordedChanges?.(doc, previous.seq);
      const stackUntouched = () => !!owners && !!changes?.ids &&
        [...changes.ids].every(id => !owners.get(id)?.shapesStack && !(changes.items.has(id) && shapesStack(changes.items.get(id))));
      const sameStack = !changes?.ids?.size || !stackKeys.layers ||
        store.onlyRecordedItemUpdates?.(doc, previous.seq, (a, b) => a.layer === b.layer && a.fromLayer === b.fromLayer &&
          a.toLayer === b.toLayer && a.def === b.def) ||
        stackUntouched();
      // Another copper layer gives a stacked land another shape. The objects and their names stay as they are.
      if (!changes?.ids || !sameStack || !sameLayers) {
        projected.clear(); definitions.clear(); stackKeys = {}; index = undefined;
        if (!changes?.ids) owners = names = undefined;
      }
      if (changes?.ids) for (const id of changes.ids) {
        projected.delete(id);
        if (owners) {
          removeOwner(id);
          if (changes.items.has(id)) addOwner(changes.items.get(id));
        }
      }
      return frame = current;
    }

    function inScope(ref) {
      return !!ref && (documentId(ref) == null || documentId(ref) === doc.id) &&
        (instanceId(ref) == null || instanceId(ref) === occurrence) &&
        (ref.projectId == null || projectId == null || ref.projectId === projectId) && (!allows || allows(ref));
    }

    function addOwner(item) {
      if (typeof item.id !== "string" || !inScope({id:item.id, docId:doc.id, occurrenceId:occurrence})) return;
      const keys = aliasesFor(item);
      // An edited object is already as it is now when its edit is read: whether it named a layer is kept with it.
      owners.set(item.id, {item, keys, shapesStack:shapesStack(item)});
      for (const name of keys) {
        if (!names.has(name)) names.set(name, new Set());
        names.get(name).add(item.id);
      }
      if (index) index.grid.insert(item, 0);
    }

    function removeOwner(id) {
      const old = owners.get(id);
      if (!old) return;
      index?.grid.remove(old.item);
      index?.unmeasured.delete(id);
      for (const name of old.keys) {
        const matches = names.get(name);
        matches.delete(id);
        if (!matches.size) names.delete(name);
      }
      owners.delete(id);
    }

    function ensureOwners() {
      if (owners) return;
      owners = new Map(); names = new Map();
      for (const item of doc.items) addOwner(item);
    }

    function itemFor(ref) {
      if (!inScope(ref)) return null;
      const id = ownerId(ref);
      if (id == null) return null;
      if (lookup) return lookup(id) || null;
      ensureOwners();
      return owners.get(id)?.item || null;
    }

    function resolveRef({family, binding, name, span}) {
      if (family !== "anchor") return undefined;
      const issue = (code, message) => ({diagnostic:{code, message, span}});
      const unavailable = () => issue("broken-reference", "The nearby anchor is unavailable in this view.");
      if (!sync()) return unavailable();
      const saved = binding?.target;
      let item;
      if (binding) {
        if (!saved || saved.detached || saved.needsRebind) return unavailable();
        item = itemFor(saved);
      } else {
        ensureOwners();
        item = owners.get(name)?.item;
        if (item && !inScope({id:item.id, docId:doc.id, occurrenceId:occurrence})) item = undefined;
        for (const id of names.get(name) || []) {
          if (!inScope({id, docId:doc.id, occurrenceId:occurrence})) continue;
          if (item) return issue("ambiguous-reference", "Choose a unique object for the nearby anchor.");
          item = owners.get(id)?.item;
        }
      }
      return item ? {target:{...saved, id:item.id, docId:doc.id, occurrenceId:occurrence, name:item.ref || item.name || name}} : unavailable();
    }

    function padLandBox(land, box) {
      const L = globalThis.WaffleResolvedLand, g = L?.geometry?.(land);
      if (g) {
        const {core, r} = L.core(g, [g.x || 0, g.y || 0], g.angle || 0, false);
        for (const p of core) {
          box[0] = Math.min(box[0], p[0] - r); box[1] = Math.min(box[1], p[1] - r);
          box[2] = Math.max(box[2], p[0] + r); box[3] = Math.max(box[3], p[1] + r);
        }
        return;
      }
      const w = land.w || land.diameter || (land.holeOnly || land.drill > 0 ? land.drill : 0) || 0;
      const h = land.h || land.diameter || (land.holeOnly || land.drill > 0 ? land.drill : 0) || 0;
      if (!(w > 0 && h > 0)) return;
      const a = (land.angle || 0) * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
      const hx = (w * c + h * s) / 2, hy = (w * s + h * c) / 2, x = land.x || 0, y = land.y || 0;
      box[0] = Math.min(box[0], x - hx); box[1] = Math.min(box[1], y - hy);
      box[2] = Math.max(box[2], x + hx); box[3] = Math.max(box[3], y + hy);
    }

    function padBounds(def) {
      const box = [Infinity, Infinity, -Infinity, -Infinity], L = globalThis.WaffleResolvedLand;
      for (const p of def.footprint?.pads || []) {
        padLandBox(p, box);
        if (p.padStack && p.stackMode && p.stackMode !== "simple") {
          for (const layer of Object.keys(p.padStack)) {
            const row = p.padStack[layer];
            if (!row || typeof row !== "object") continue;
            const land = L?.effective ? L.effective(p, layer === "Mid" ? "Inner 1" : layer) :
              {...p, w:row.w ?? p.w ?? p.diameter, h:row.h ?? p.h ?? p.diameter,
               shape:row.shape ?? p.shape, x:row.x ?? p.x, y:row.y ?? p.y, angle:row.angle ?? p.angle, poly:row.poly ?? p.poly};
            padLandBox(land, box);
          }
        }
      }
      return finiteBox(box) && box[2] > box[0] && box[3] > box[1] ? box : null;
    }

    function partExtent(item) {
      const defs = currentDefs(), def = defs?.get(item.def), fp = Waffle.placedFootprint(defs, item, doc);
      if (!fp) return null;
      // No test for the module: this answer is kept, and "no extent" for want of it would drop a near rule (#776).
      const D = globalThis.WaffleDFA;
      // DFA caches its outline by definition identity. Use a fresh identity per placed footprint, and when
      // the definition journal advances, including an in-place library edit. The copy carries only the
      // part's placed footprint, so DFA's reads (with or without the item) see that footprint.
      let map = definitions.get(fp);
      if (!map) definitions.set(fp, map = new Map());
      if (!map.has(item.def)) map.set(item.def, {...def, footprint: fp, footprints: [fp]});
      const evidence = D.outlineEvidence(map.get(item.def));
      const hasCourt = evidence.courtyardSource === "courtyard" || evidence.courtyardSource === "courtyard-shapes";
      if (!hasCourt && evidence.bodySource !== "body") {
        const box = padBounds(map.get(item.def));
        if (box) {
          const a = (item.angle || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), m = item.mirror ? -1 : 1;
          const poly = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]].map(
            ([x, y]) => [x * m * c - y * s + item.x, x * m * s + y * c + item.y]);
          if (poly.every(finitePoint)) return {basis:"pad-bounds", features:[K().feature({}, poly, 0)]};
        }
      }
      const basis = hasCourt ? evidence.courtyardSource : evidence.bodySource;
      if (!basis) return null;
      const record = D.record(item, map, {measure:hasCourt ? "courtyard" : "body"});
      if (!record?.poly.every(finitePoint) || !finiteBox(record.box)) return null;
      return {basis, features:[K().feature({}, record.poly, 0)]};
    }

    function projection(item) {
      let value = projected.get(item.id);
      if (value?.item !== item) {
        value = {item};
        projected.set(item.id, value);
      }
      return value;
    }

    function boundary(rings, basis) {
      const features = [];
      for (const ring of rings) {
        if (!Array.isArray(ring) || ring.length < 3 || !ring.every(finitePoint)) return null;
        for (let i = 0; i < ring.length; i++) features.push(K().feature({}, [ring[i], ring[(i + 1) % ring.length]], 0));
      }
      return features.length ? {basis, features} : null;
    }

    function boardBoundary(ref) {
      if (ownerId(ref) !== doc.id || !inScope(ref)) return null;
      const holes = globalThis.WaffleBoardShape?.holes(doc) || [];
      if (ref.kind === "cutout") return boundary(holes, "board-cutouts");
      if (ref.kind === "board-edge") return boundary([doc.outline, ...holes], "board-edge");
      return null;
    }

    function copperFor(record) {
      if (record.copper) return record.copper;
      const {item} = record, row = globalThis.WafflePackedBoard.plain(item);
      const geo = K().extract(doc, currentDefs(), {items:[row], physical:true, planeHoles:true, stackKeys});
      // The features name their object. A packed one's plain copy is let go once it is read.
      const name = f => {
        for (const key of ["item", "parent", "part"]) if (f[key] === row) f[key] = item;
        f.pieces?.forEach(name);
      };
      if (row !== item) for (const list of [geo.copper, geo.tracks, geo.vias, geo.holes, geo.pads, geo.testpoints, geo.silk]) list.forEach(name);
      return record.copper = geo;
    }

    function spanOf(item) {
      if (item.keepout || /keep-?out/i.test(item.layer || "") || item.kind === "keepout") {
        const idx = item.layer ? K().copperIndex(item.layer) : null;
        return idx != null ? [idx, idx] : [0, 127];
      }
      if (item.layer === "Multi") return [0, 127];
      if (!item.layer) return undefined;
      const idx = K().copperIndex(item.layer);
      if (idx != null) return [idx, idx];
      if (item.layer === "Silk") return [0, 0];
      if (item.layer === "Bottom silk") return [127, 127];
      return undefined;
    }

    function strokeFeatures(item) {
      const C = globalThis.WaffleGeometryCurves, A = globalThis.Waffle;
      let pts = item.points;
      if (item.arc && typeof item.arc === "object" && (!Array.isArray(pts) || pts.length < 2) && A?.arcProjection) {
        pts = A.arcProjection(item.arc, 5);
      } else if (Number.isFinite(item.r) && item.r > 0 && Number.isFinite(item.start) && Number.isFinite(item.end) && (!Array.isArray(pts) || pts.length < 2) && A?.arcProjection) {
        pts = A.arcProjection({kind:"arc", c:item.c || [item.x || 0, item.y || 0], r:item.r, start:item.start, end:item.end, ccw:!!item.ccw}, 5);
      } else if (C?.pathPoints && (item.points || item.arc)) {
        pts = C.pathPoints(item, .001);
      }
      if (!Array.isArray(pts) || pts.length < 2 || !pts.every(finitePoint)) return null;
      const r = Math.max(0, (item.width || 0) / 2), span = spanOf(item), features = [];
      for (let n = 1; n < pts.length; n++) features.push(K().feature({span}, [pts[n - 1], pts[n]], r));
      if (item.closed && pts.length > 2 && !(pts[0][0] === pts.at(-1)[0] && pts[0][1] === pts.at(-1)[1]))
        features.push(K().feature({span}, [pts.at(-1), pts[0]], r));
      return features.length ? {basis:"clearance", features} : null;
    }

    // A filled outline the convex decomposition cannot cover (cutouts, self-touching
    // rings): its edges plus the filled area, so a point inside measures 0 (pieceGap).
    function filledOutline(span, r, outer, holes = []) {
      const pieces = [];
      for (const ring of [outer, ...holes]) {
        for (let i = 0; i < ring.length; i++) pieces.push(K().feature({span}, [ring[i], ring[(i + 1) % ring.length]], ring === outer ? r : 0));
      }
      const valid = pieces.filter(isFeature);
      if (!valid.length) return null;
      const box = featureBounds(valid);
      return {basis:"clearance", features:[{...valid[0], box, pieces:valid, regions:[{outer, holes}]}]};
    }

    function regionFeatures(item) {
      const S = globalThis.WaffleBoardShape, areas = globalThis.WaffleResolvedLand?.regionAreas(item);
      const span = spanOf(item), r = Math.max(0, (item.width || 0) / 2);
      if (areas) {
        const features = areas.flatMap(area => {
          const outer = S.flattenContour(area.outer, .001), holes = area.holes.map(loop => S.flattenContour(loop, .001));
          if (outer.length < 3 || !outer.every(finitePoint)) return [];
          const pieces = !holes.length && globalThis.WaffleRules?.fillPieces?.(outer);
          if (pieces?.length) return pieces.map(piece => K().feature({span}, piece, r));
          return filledOutline(span, r, outer, holes.filter(ring => ring.length >= 3 && ring.every(finitePoint)))?.features || [];
        });
        return features.length ? {basis:"clearance", features} : null;
      }
      let pts = item.points || item.outline;
      if (!pts && (item.fillRect || item.kind === "keepout" || item.kind === "fill") &&
          Number.isFinite(item.x) && Number.isFinite(item.y) && Number.isFinite(item.w) && Number.isFinite(item.h)) {
        pts = [[item.x, item.y], [item.x + item.w, item.y], [item.x + item.w, item.y + item.h], [item.x, item.y + item.h]];
      }
      if (!pts && finiteBox(item.bounds)) {
        const [l, b, right, t] = item.bounds;
        pts = [[l, b], [right, b], [right, t], [l, t]];
      }
      if (!Array.isArray(pts) || pts.length < 3 || !pts.every(finitePoint)) return null;
      const pieces = globalThis.WaffleRules?.fillPieces?.(pts);
      if (pieces?.length) return {basis:"clearance", features:pieces.map(piece => K().feature({span}, piece, r))};
      return filledOutline(span, r, pts);
    }

    function shapeFeatures(item) {
      const keepout = item.keepout === true || /keep-?out/i.test(item.layer || "") || item.kind === "keepout";
      if (item.kind === "polygon") return regionFeatures(item);
      if (keepout) {
        if (item.fill || item.fillRect || item.regionShape || (!item.points && !item.arc && (finiteBox(item.bounds) || Number.isFinite(item.w) && Number.isFinite(item.h))))
          return regionFeatures(item);
        return strokeFeatures(item);
      }
      if (item.kind === "fill" || item.kind === "region") return regionFeatures(item);
      if (item.kind === "arc" || item.arc) return strokeFeatures(item);
      if (item.kind === "graphic") {
        if (item.fill || item.fillRect || item.regionShape) return regionFeatures(item);
        return strokeFeatures(item);
      }
      return null;
    }

    function boundsFor(item, unmeasured) {
      const record = projection(item);
      if (item.kind === "part" && record.part === undefined) record.part = partExtent(item);
      const geo = copperFor(record);
      const holes = geo.holes.map(f => f.planeHole || f);
      if (item.cutout && record.cutout === undefined) record.cutout = boundary([item.points], "cutout");
      if (!geo.copper.length && !geo.holes.length && item.kind !== "part" && !item.cutout && record.shape === undefined)
        record.shape = shapeFeatures(item);
      const all = [...geo.copper, ...holes, ...(record.part?.features || []), ...(record.cutout?.features || []), ...(record.shape?.features || [])];
      const valid = all.filter(isFeature);
      const excluded = geo.excluded && !record.shape?.features?.length;
      if (!valid.length || valid.length !== all.length || excluded || item.kind === "part" && !record.part) unmeasured.add(item.id);
      return featureBounds(valid);
    }

    function emptyIndex() {
      const unmeasured = new Set();
      const grid = globalThis.WaffleSpatial.create([], item => boundsFor(item, unmeasured));
      return {grid, unmeasured};
    }

    async function prepareSpatial({signal, isCurrent, yieldTask} = {}) {
      if (signal?.aborted || isCurrent?.() === false) return false;
      const snapshot = sync(), current = () => !signal?.aborted && isCurrent?.() !== false && snapshot === sync();
      if (!snapshot) return false;
      if (index || searchOwners || !globalThis.WaffleSpatial) return true;
      ensureOwners();
      const pending = emptyIndex(), now = () => globalThis.performance?.now?.() ?? Date.now();
      let until = now() + 4, i = 0;
      for (const {item} of owners.values()) {
        pending.grid.insert(item, i++);
        if ((i & 31) === 0 && yieldTask && now() >= until) {
          await yieldTask();
          if (!current()) return false;
          if (index) return true;
          until = now() + 4;
        }
      }
      if (!current()) return false;
      index = pending;
      return true;
    }

    function spatial(bounds) {
      if (!finiteBox(bounds) || !sync()) return undefined;
      // A caller can lend its maintained index when its bounds cover physical
      // bodies, courtyard and every land. Headless contexts build once on demand.
      if (searchOwners) {
        const candidates = searchOwners(bounds);
        return candidates == null ? undefined : Array.from(candidates, x => typeof x === "string" ? x : ownerId(x))
          .filter(id => id != null && inScope({id, docId:doc.id, occurrenceId:occurrence}));
      }
      if (!globalThis.WaffleSpatial) return undefined;
      if (!index) {
        ensureOwners();
        index = emptyIndex();
        for (const {item} of owners.values()) index.grid.insert(item, 0);
      }
      const ids = new Set(index.grid.query(bounds).map(item => item.id));
      for (const id of index.unmeasured) ids.add(id);
      return [...ids].filter(id => inScope({id, docId:doc.id, occurrenceId:occurrence}));
    }

    function physical(item, subject) {
      const record = projection(item), kind = subject.kind ?? item.kind;
      if (item.cutout) {
        if (record.cutout === undefined) record.cutout = boundary([item.points], "cutout");
        return record.cutout;
      }
      if (item.kind === "part" && kind !== "pad" && kind !== "hole" && subject.pin == null && subject.ck !== "hole") {
        if (record.part === undefined) record.part = partExtent(item);
        return record.part;
      }
      const geo = copperFor(record);
      let features;
      if (subject.ck === "hole" || kind === "hole") features = geo.holes.map(f => f.planeHole ? {...f, ...f.planeHole} : f);
      else if (kind === "pad") features = geo.pads.filter(f => !f.maskOnly);
      else features = geo.copper.length ? geo.copper : (record.shape ??= shapeFeatures(item))?.features || [];
      const terminal = subject.sub ? subject.item || subject : subject;
      const pin = subject.pin ?? terminal.pin, slot = subject.padIndex ?? terminal.padIndex;
      const padId = subject.padId ?? terminal.padId ?? (!subject.sub && item.kind === "part" && kind === "pad" ? subject.item?.id : undefined);
      if (pin != null || padId != null || slot != null) features = features.filter(f =>
        (pin == null || f.pin === String(pin)) && (padId == null || f.item?.id === padId) && (slot == null || f.padIndex === slot));
      const surface = subject.layer ?? terminal.layer;
      if (surface && surface !== "Multi") {
        const layer = K().copperIndex(surface);
        if (layer !== null) features = features.filter(f => f.span && f.span[0] <= layer && f.span[1] >= layer);
      }
      return features.length && features.every(isFeature) ? {basis:"clearance", features} : null;
    }

    function resolveAnchor(target, mode) {
      if (mode === "body" && ownerId(target) === doc.id && (target.kind === "board-edge" || target.kind === "cutout")) {
        const value = boardBoundary(target);
        return value && {...value, item:doc};
      }
      const item = itemFor(target);
      if (!item) return null;
      if (mode === "origin") {
        if (item.kind !== "part" || !finitePoint([item.x, item.y])) return null;
        return {item, basis:"placement-origin", features:[K().feature({}, [[item.x, item.y]], 0)]};
      }
      if (mode !== "body") return null;
      // A free pad that is only a hole (a mounting hole) has no land: it is where its hole is.
      const value = physical(item, {...target, kind:item.kind}) || item.kind === "pad" && physical(item, {...target, kind:"hole"});
      return value ? {...value, item} : null;
    }

    function distance(subject, anchor, limit = Infinity) {
      if (!anchor || !inScope(subject)) return null;
      const boardSide = (subject.kind === "board-edge" || subject.kind === "cutout") && boardBoundary(subject);
      const exact = isFeature(subject), item = exact || boardSide ? null : itemFor(subject);
      const from = exact ? [subject] : boardSide?.features || item && physical(item, subject)?.features;
      if (!from?.length) return null;
      let least = Infinity;
      const hasLimit = Number.isFinite(limit);
      for (const a of from) for (const b of anchor.features) {
        const cap = Math.min(least, limit);
        if (Number.isFinite(cap)) {
          const dx = Math.max(0, a.box[0] - b.box[2], b.box[0] - a.box[2]);
          const dy = Math.max(0, a.box[1] - b.box[3], b.box[1] - a.box[3]);
          if (dx > cap || dy > cap || dx * dx + dy * dy > cap * cap) continue;
        }
        least = Math.min(least, K().pieceGap(a, b, cap).d);
        if (!least) return 0;
      }
      return Number.isFinite(least) ? least : (hasLimit ? Infinity : null);
    }

    function distanceMm(subject, target, mode = "body") {
      return sync() ? distance(subject, resolveAnchor(target, mode)) : null;
    }

    function prepareNear({anchor:target, mode = "body", radius, resolve = () => target}) {
      let at = sync(), anchor = at && resolveAnchor(target, mode);
      if (!anchor) return {ok:false, diagnostic:{code:"geometry", message:"The bound object has no available geometry in this view."}};
      if (!Number.isFinite(radius) || radius < 0)
        return {ok:false, diagnostic:{code:"geometry", message:"A nearby distance must be finite and nonnegative."}};
      const cap = radius + radius * 2e-12 + 1e-12;
      // The anchor as the board is now. A scope is held past edits, undos and refills (compiled rules, a pour under
      // way): asked on another frame than the one it measured, it finds the object again (resolve: what a name names
      // may be another one by then) and measures it. Where there is none, or the board has gone, asking fails, for
      // "no match" would be read as an answer. In the middle of an edit, and for who may not read the board, the
      // answer is unknown (null).
      const measured = () => {
        const now = sync(), store = typeof journal === "function" ? journal() : journal;
        if (!now && (canRead?.() === false || store?.root?.()?.documents?.includes(doc) || retained && dragLive(store))) return null;
        if (now !== at) { const found = now && resolve(); anchor = found && resolveAnchor(found, mode); at = now; }
        if (!anchor) throw Error("The nearby anchor is unavailable in this view.");
        return anchor;
      };
      return {ok:true, basis:anchor.basis,
        get bounds() { const now = measured(); return now ? spatialBounds(featureBounds(now.features), radius) : undefined; },
        dependencies:["item:" + doc.id + "/" + anchor.item.id, ...(anchor.item.def ? ["definition:" + anchor.item.def] : [])],
        matches(subject) {
          const d = distance(subject, measured(), cap);
          if (d == null) return null;
          if (d === Infinity) return false;
          return d <= radius || d - radius <= 1e-12 * Math.max(d, radius);
        }};
    }

    return Object.freeze({distanceMm, prepareNear, resolveRef, prepareSpatial, spatial});
  }

  function context(project, doc, opts = {}) {
    if (!project || doc?.kind !== "pcb") return undefined;
    const {authority, store, defs:explicitDefs, getRevision:readRevision, revision, allows, lookup, searchOwners, retainGeometry} = opts;
    const occurrence = opts.instanceId ?? opts.occurrenceId;
    const canRead = () => !authority || !authority.revoked && authority.readProject !== false &&
      (!authority.projectId || authority.projectId === project.id) && (!authority.canReadDocument || authority.canReadDocument(doc.id)) &&
      (!authority.documentIds || (authority.documentIds.has?.(doc.id) ?? authority.documentIds.includes(doc.id)));
    const getStore = () => store || (globalThis.WaffleJournal?.root?.() === project ? globalThis.WaffleJournal : undefined);
    const isDragging = () => !!(store || globalThis.WaffleJournal)?.dragging?.(doc);
    const getRevision = () => readRevision?.() ?? (typeof revision === "function" ? revision() : revision);
    const definitionSource = () => explicitDefs || project.library;
    // Never read from or write into a cross-edit retained geometry while a live drag or unrecorded edit is active.
    const retain = retainGeometry !== false && !allows && !lookup && !searchOwners && canRead() &&
      !isDragging() && !getStore()?.unrecorded?.();
    let entry, partition;
    if (retain) {
      let byDocument = contexts.get(project);
      if (!byDocument) contexts.set(project, byDocument = new WeakMap());
      let cache = byDocument.get(doc);
      if (!cache) byDocument.set(doc, cache = {open:new Map(), restricted:new WeakMap()});
      partition = authority ? cache.restricted.get(authority) : cache.open;
      if (!partition) cache.restricted.set(authority, partition = new Map());
      entry = partition.get(occurrence);
      if (entry && entry.store === store && entry.explicitDefs === explicitDefs && entry.readRevision === readRevision) {
        entry.revision = getRevision;
        return entry.geometry;
      }
    }
    entry = {store, explicitDefs, readRevision, revision:getRevision};
    let source, version, definitions;
    const defs = () => {
      if (explicitDefs) return explicitDefs;
      const list = project.library, v = getStore()?.libraryVersion?.() ?? entry.revision();
      if (!definitions || source !== list || version !== v) {
        source = list; version = v;
        definitions = new Map((list || []).map(d => [d.id, d]));
      }
      return definitions;
    };
    entry.geometry = create({doc, defs, definitionSource, projectId:project.id, occurrence, journal:getStore,
      revision:() => entry.revision(), canRead, allows, lookup, searchOwners, retained:retain, isDragging});
    if (partition && partition.size >= 8 && !partition.has(occurrence)) partition.delete(partition.keys().next().value);
    partition?.set(occurrence, entry);
    return entry.geometry;
  }

  return Object.freeze({create, context});
})();
