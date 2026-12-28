"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// Incremental PCB rules shared by the worker and standalone callers.
// What an edit changed, and which objects a rule may now treat differently, come from the change
// summary (edit-summary.js) of the journal the engine follows: the change journal, a worker's mirror, or,
// for a caller that has neither, a journal the engine keeps of its own (snapshots()).
if (!globalThis.WaffleEditSummary && typeof require === "function") require("../../kernel/transactions/edit-summary.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleDRCOnlineWide && typeof require === "function") require("./drc-online-wide.js");
globalThis.WaffleDRCOnline = (() => {
  const C = globalThis.WaffleNavCommon, W = globalThis.WaffleDRCOnlineWide;
  const {PAIRS, RPV, pairWideFinding, stackFinding, coverlayFinding, signature, snapshots, createBoxStore, tryLeafUnrouted} = W;
  const hasOwn = Object.hasOwn || ((o, k) => Object.prototype.hasOwnProperty.call(o, k));
  const R = () => globalThis.WaffleRules;
  const onlineMode = {checkMode:"online"};
  // Net-wide checks stay in batch DRC; unrouted connections show as ratsnest, not markers.
  const FALLBACK_NET_WIDE = new Set(["unrouted", "modifiedPolygon", "length", "matchedLengths", "delay", "matchedDelays", "relativeDelay", "componentClearance", "viaCount", "smtToPlane", "fabricationTestpointUsage", "assemblyTestpointUsage"]);
  const netWideSet = () => R()?.NET_WIDE || FALLBACK_NET_WIDE;
  const netScopedList = () => R()?.NET_SCOPED_TYPES || [...FALLBACK_NET_WIDE].filter(t => t !== "modifiedPolygon" && t !== "componentClearance");
  // The rule types that read poured copper (pcbDrawing.pours), as rules.js declares them, each with what it reads of it.
  const pouredTypes = (rules, types) => R().rulesReadingPours(rules?.list ?? R().migrate(rules).list, types);
  // What the types that read "layers" see of the copper: which layers have some, of which nets, and the pours that
  // were filled solid for want of hatch openings.
  const carriersOf = doc => [...new Set(WaffleCopper.regions(doc).map(r => r.layer + ":" + (r.net || "") + (r.hatchSkipped ? ":" + r.polygon : "")))].sort().join("\n");
  // Each pour polygon's regions, as the board lists them.
  function regionsBy(doc) {
    const by = new Map();
    for (const g of WaffleCopper.regions(doc)) if (g.polygon != null) (by.get(g.polygon) || by.set(g.polygon, []).get(g.polygon)).push(g);
    return by;
  }
  // The polygons whose regions are not the objects they were (was: regionsBy at the last check; null: all).
  function repouredPolygons(was, now) {
    const out = new Set();
    for (const [id, list] of now) { const old = was?.get(id); if (!old || old.length !== list.length || list.some((g, k) => g !== old[k])) out.add(id); }
    if (was) for (const id of was.keys()) if (!now.has(id)) out.add(id);
    return out;
  }
  // A finding of poured copper: drc-pours.js's, or Z-axis Clearance's of a pour.
  const isPourFinding = v => !!v && (v.poured === true || v.pour != null);
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  function localTypes(doc, shorts = true) {
    const rules = R(), netWide = netWideSet();
    return (rules.checkedTypes || Object.keys(rules.types)).filter(
      t => !netWide.has(t) && (shorts || t !== "short") && rules.checkSelected(doc, t, onlineMode)
    );
  }
  function filterTypesByKinds(ruleTypes, items, extraIds, extraMap) {
    const fn = R()?.rulesReadingKinds;
    if (!fn || !items.length) return ruleTypes;
    const kinds = new Set();
    for (const it of items) if (it?.kind) kinds.add(it.kind);
    if (extraIds && extraMap) for (const id of extraIds) { const it = extraMap.get?.(id); if (it?.kind) kinds.add(it.kind); }
    return kinds.size ? fn(ruleTypes, kinds) : ruleTypes;
  }
  const E = () => globalThis.WaffleEditSummary;
  // The largest solder mask expansion an object's pads carry of their own (it overrides the rules').
  function ownOpening(item, doc, defs) {
    const pads = item?.kind === "part" ? globalThis.Waffle?.placedDefinition?.(defs, item, doc)?.footprint?.pads || [] : [item];
    return pads.reduce((most, pad) => Number.isFinite(pad?.maskExpansion) ? Math.max(most, pad.maskExpansion) : most, 0);
  }
  // An object's own mask openings are part of its extent (as in the engine's, from its resolved geometry): what lies
  // in reach of one is found by it, and no edit elsewhere looks farther for it.
  const opened = (box, item, doc, defs) => { const r = box && ownOpening(item, doc, defs); return r ? C.grow(box, r) : box; };
  const itemExtent = (item, doc, defs) => opened(drawnExtent(item, doc, defs), item, doc, defs);
  const drawnExtent = (item, doc, defs) => {
    if (!item) return null;
    try { const b = E()?.facts?.(item, doc, defs)?.box?.("extent"); if (b) return b; } catch {}
    return C?.itemBox?.(doc, defs, item) ?? (Array.isArray(item.points) ? polyBounds(item.points) : Number.isFinite(item.x) ? [item.x, item.y, item.x, item.y] : null);
  };
  const regionBoxes = (boxes, growBy = 0) => {
    const list = boxes.filter(Boolean);
    const src = list.length > 16 ? [list.reduce((u, b) => C.union(u, b), null)] : list;
    return growBy ? src.map(b => C.grow(b, growBy)) : src;
  };
  const normalizeTracks = list => (list || []).map(i => i?.kind ? i : i && {...i, kind: "track"}).filter(Boolean);
  const toIdSet = sel => sel instanceof Set ? (sel.size ? sel : null) : Array.isArray(sel) && sel.length ? new Set(sel) : null;
  const liveItem = (i, overlayMap, hiddenSet) => i && (!hiddenSet?.has(i.id) || overlayMap.has(i.id)) ? (overlayMap.get(i.id) || i) : null;
  function dragItems(d, board, sel) {
    if (!d) return [];
    const direct = d.translation?.affected || d.resize?.affected;
    if (direct?.length) return direct;
    if (d.segment) return [d.item, ...(d.segment.followers || []).map(f => f.wire)].filter(Boolean);
    const ids = toIdSet(sel), picked = ids && board ? board.items.filter(i => ids.has(i.id)) : [];
    if (picked.length && d.item && !ids.has(d.item.id)) picked.push(d.item);
    return picked.length ? picked : d.item ? [d.item] : [];
  }
  const dragOverlay = dp => { const out = dp ? [...normalizeTracks(dp.preview), ...normalizeTracks(dp.pushed)] : []; return out.length ? out : null; };
  // Whether an object may have a hole with no copper round it (WaffleResolvedLand.bores).
  const mayBore = (i, defs, doc) => i.kind === "part" ? !!globalThis.Waffle.placedDefinition(defs, i, doc)?.footprint?.pads?.some(p => WaffleResolvedLand.mayBore(p, i)) :
    (i.kind === "via" || i.kind === "pad") && WaffleResolvedLand.mayBore(i, null);
  // Shared local-neighborhood rule evaluation for BOTH incremental committed updates and pre-commit drag previews.
  // The features the edited objects produce now or produced before the edit (rules.js featuresOf), or
  // null when an object's state on either side is unknown (every feature).
  function editFeatures(doc, defs, ids, sides) {
    if (!R().featuresOf) return null;
    const items = [];
    for (const id of ids) {
      const side = sides(id);
      if (!side?.some(Boolean)) return null;
      for (const item of side) if (item) items.push(item);
    }
    return R().featuresOf(doc, defs, items);
  }
  function evaluateLocalRegion({doc, defs, rules, compiled, project, nearBoxes, partIds, items, runTypes, stackKeys, hasDeletion = false, features = null, limit = Infinity, listed, withThose}) {
    if (!partIds.size || !runTypes.length) return {fresh: [], runSet: new Set(), touches: () => false, checked: items.length};
    const kinds = !hasDeletion && R().rulesReadingKinds && items.length ? new Set(items.map(i => i?.kind).filter(Boolean)) : null;
    const effective = R().rulesReadingKinds && (kinds?.size || features) ? R().rulesReadingKinds(runTypes, kinds?.size ? kinds : null, features) : runTypes;
    const drop = regionBoxes(nearBoxes, reachOf(rules)), runSet = new Set(effective);
    let inDrop;
    if (!drop.length) inDrop = () => false;
    else if (drop.length === 1) {
      const [d0, d1, d2, d3] = drop[0];
      inDrop = p => !!p && p[0] >= d0 && p[0] <= d2 && p[1] >= d1 && p[1] <= d3;
    } else {
      const dn = drop.length;
      inDrop = p => {
        if (!p) return false;
        const x = p[0], y = p[1];
        for (let i = 0; i < dn; i++) { const b = drop[i]; if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) return true; }
        return false;
      };
    }
    // The findings this measures again, which go for the fresh ones: an edited object's, and those marked near the edit
    // (one may depend on what lies there and is not named: the track that turns a corner). So the objects they name are
    // measured here however far they lie from the edit, and what lies at their marks (that track, when a piece of the
    // way to the corner is edited).
    let touches;
    if (partIds.size === 1) {
      const solo = partIds.values().next().value;
      touches = v => v.id === solo || v.otherId === solo || inDrop(v.at) || inDrop(v.otherAt);
    } else {
      touches = v => partIds.has(v.id) || partIds.has(v.otherId) || inDrop(v.at) || inDrop(v.otherAt);
    }
    const here = new Set(items.map(i => i.id)), marks = [];
    for (let i = 0; i < listed.length; i++) {
      const v = listed[i];
      if (runSet.has(v.type) && touches(v)) { here.add(v.id).add(v.otherId); if (v.at) marks.push([v.at[0], v.at[1], v.at[0], v.at[1]]); }
    }
    if (marks.length) items = withThose(here, marks);
    const r = effective.length ? R().drc(WaffleCopper.part(doc, items), defs, rules, {compiled, scopeDoc: doc, project, types: effective, checkMode: "online", limit, stackKeys, stackNets: null, coverlayLeft: false}) : {violations: []};
    return {fresh: r.violations.filter(v => touches(v) && !pairWideFinding(v)), runSet, touches, checked: items.length};
  }
  const orderPick = (order, wanted, overlayMap, hiddenSet) =>
    order.pick(wanted).filter(i => !hiddenSet?.has(i.id) || overlayMap.has(i.id))
      .map(i => overlayMap.get(i.id) || i).concat([...overlayMap.values()].filter(i => !order.has(i.id)));
  function staticIndexFor(doc, defs, oldBoxes, opts = {}) {
    const cache = opts.boxIndex;
    if (cache?.doc === doc && (!opts.boxes || cache.source === opts.boxes)) return cache;
    let boxes = opts.boxes || null;
    if (!boxes || doc.items.length > boxes.size || doc.items.some(i => !boxes.has(i.id))) {
      boxes = new Map(boxes || undefined);
      for (const i of doc.items) if (!boxes.has(i.id)) boxes.set(i.id, oldBoxes?.get?.(i.id) ?? itemExtent(i, doc, defs));
    }
    const out = {doc, source: opts.boxes || null, boxes, index: spatialFor(boxes, unchanged), order: opts.order || cache?.order || globalThis.WaffleSpatial.boardOrder(doc)};
    opts.boxIndexSink?.(out);
    return out;
  }
  function queryBoxes(doc, boxes, regions, dirty, defs, overlayMap, hiddenSet, extraIds) {
    const index = spatialFor(boxes, dirty), ids = new Set(extraIds);
    const vis = id => !hiddenSet?.has(id) || overlayMap?.has(id);
    if (index) { for (const q of regions) for (const id of index.query(q)) if (vis(id)) ids.add(id); }
    else for (const i of doc.items) if (vis(i.id) && regions.some(q => C.overlaps(boxes.get(i.id) ?? (defs ? itemExtent(overlayMap?.get(i.id) || i, doc, defs) : null), q))) ids.add(i.id);
    return ids;
  }
  // Read-only candidate lookup: uses view.query or committed static spatial index without mutating opts.boxes or caching transient coords.
  function previewNeighbors(doc, defs, search, partIds, overlayMap, hiddenSet, opts = {}) {
    if (opts.query) {
      const items = [], seen = new Set();
      for (const q of search) for (const it of opts.query(q) || []) {
        const cur = it && !seen.has(it.id) && liveItem(it, overlayMap, hiddenSet);
        if (cur) { seen.add(cur.id); items.push(cur); }
      }
      if (opts.order && items.length > 1) return orderPick(opts.order, new Set([...partIds, ...items.map(i => i.id)]), overlayMap, hiddenSet);
      for (const [id, item] of overlayMap) if (!seen.has(id)) items.push(item);
      return items;
    }
    const {boxes, order} = staticIndexFor(doc, defs, opts.oldBoxes, opts);
    return orderPick(opts.order || order, queryBoxes(doc, boxes, search, unchanged, defs, overlayMap, hiddenSet, partIds), overlayMap, hiddenSet);
  }
  const FROZEN_READS = /^(geometry|item|reference|measurement|definition|derived):/;
  const isDragProof = c => !!c?.recheckBoardItems && !c.recheckBoardItems.length && !c.recheckBoardItems.bound && ![...(c.dependencies || [])].some(k => FROZEN_READS.test(k));
  // Shared net-wide finding splice helper for incremental edits, rule edits, and per-net checks.
  function spliceNetWide(doc, currentList, newList, checkedNets, typesSet, prevIdx, compiled, project) {
    let xs;
    const getXs = () => (xs ??= globalThis.WaffleXSignals?.list?.(doc, undefined, project) || []);
    const stale = v => {
      if (typesSet && !typesSet.has(v.type)) return false;
      if (v.type === "unrouted" && v.net) return checkedNets.has(v.net);
      return R().violationNets(v, prevIdx, compiled, v.xSignal ? getXs : null).some(n => checkedNets.has(n));
    };
    const cur = currentList || [], added = typesSet ? newList.filter(v => typesSet.has(v.type)) : newList, kept = cur.filter(v => !stale(v));
    return currentList && kept.length === cur.length && !added.length ? currentList : kept.concat(added);
  }
  // Pre-commit online DRC for dragged/pushed items at transient preview coordinates. Never mutates committed engine state or doc.
  function evaluatePreview(doc, defs, rules, dragInfo = {}, opts = {}) {
    const t0 = now(), empty = {violations: opts.baseViolations || [], local: [], touchedIds: new Set(), mode: "preview", ms: 0};
    if (!doc || doc.kind !== "pcb" || !R()) return empty;
    const project = opts.project ?? dragInfo.project ?? null, rulesObj = rules ?? R().stored?.(doc, project) ?? R().defaults();
    const hiddenSet = toIdSet(dragInfo.hidden), previewList = normalizeTracks(dragInfo.preview), pushed = normalizeTracks(dragInfo.pushed);
    const overlayMap = new Map();
    for (const i of dragInfo.items || []) if (i?.id && !hiddenSet?.has(i.id)) overlayMap.set(i.id, i);
    for (const i of [...previewList, ...pushed]) if (i?.id) overlayMap.set(i.id, i);
    const partIds = new Set([...overlayMap.keys(), ...(hiddenSet || [])]);
    if (!partIds.size) return {...empty, touchedIds: partIds};
    const hasTransient = previewList.length > 0 || pushed.length > 0 || (hiddenSet?.size ?? 0) > 0;
    const canReuse = opts.compiled && !opts.compiled.diagnostics?.length && !opts.recompile && (isDragProof(opts.compiled) || !hasTransient);
    let compileDoc = doc;
    if (!canReuse && hasTransient) {
      const seen = new Set(), items = [];
      for (const item of doc.items) { const cur = liveItem(item, overlayMap, hiddenSet); if (cur) { if (overlayMap.has(cur.id)) seen.add(cur.id); items.push(cur); } }
      for (const [id, item] of overlayMap) if (!seen.has(id)) items.push(item);
      compileDoc = {...doc, items};
    }
    const compiled = canReuse ? opts.compiled : R().compiled(compileDoc, {rules: rulesObj, defs, project}), nwSet = netWideSet();
    const allTypes = (opts.types || R().checkedTypes || Object.keys(R().types)).filter(t => !nwSet.has(t) && R().checkSelected(doc, t, onlineMode) && !opts.capped?.has?.(t));
    const nearBoxes = [];
    for (const id of partIds) {
      const oldBox = dragInfo.oldBoxes?.get?.(id) ?? opts.boxes?.get?.(id), live = overlayMap.get(id);
      if (oldBox) nearBoxes.push(oldBox);
      if (live) { const cur = itemExtent(live, doc, defs); if (cur) nearBoxes.push(cur); }
    }
    let index = dragInfo.boxIndex;
    const neighbors = search => previewNeighbors(doc, defs, search, partIds, overlayMap, hiddenSet, {
      boxes: opts.boxes, order: opts.order, query: opts.query, oldBoxes: dragInfo.oldBoxes, boxIndex: index, boxIndexSink: made => { index = made; opts.boxIndexSink?.(made); }
    });
    const items = neighbors(regionBoxes(nearBoxes, 2 * reachOf(rulesObj)));
    let own = null;
    const order = () => opts.order ?? index?.order ?? (own ??= globalThis.WaffleSpatial.boardOrder(doc)), placed = id => order().get(id);
    const features = editFeatures(doc, defs, partIds, id => [placed(id) ?? null, overlayMap.get(id) ?? null]);
    const wideActive = W.activeHandlers(allTypes, compiled);
    const ev = evaluateLocalRegion({doc, defs, rules: rulesObj, compiled, project, nearBoxes, partIds, items,
      runTypes: allTypes.filter(t => t !== PAIRS && !W.isWideLocalExcluded(t, compiled)),
      stackKeys: opts.stackKeys ?? lazyStack(doc, defs), hasDeletion: !!(hiddenSet && [...hiddenSet].some(id => !overlayMap.has(id))), features, limit: opts.limit ?? Infinity,
      listed: (opts.baseViolations || []).concat(opts.waived || []).filter(v => !isPourFinding(v)), withThose: (ids, marks) => { for (const i of neighbors(marks)) ids.add(i.id); return orderPick(order(), ids, overlayMap, hiddenSet); }});
    let pairViolations = [], touchedPairs = null, netIdx = opts.netIndex || null;
    if (allTypes.includes(PAIRS) && !opts.capped?.has?.(PAIRS) && compiled.pairs?.size) {
      touchedPairs = new Set();
      for (const id of partIds) { const pn = W.pairOfItem(compiled, overlayMap.get(id)) ?? opts.pairTracks?.of?.get?.(id); if (pn != null) touchedPairs.add(pn); }
      if (touchedPairs.size) {
        netIdx ??= opts.getNetIndex?.() ?? null;
        pairViolations = W.runPairWide({doc, defs, rules: rulesObj, compiled, project, items: W.pairTracksOf(doc, compiled, touchedPairs, overlayMap, hiddenSet, opts, netIdx, orderPick, liveItem), limit: opts.limit ?? Infinity});
      }
    }
    const pvBox = i => (overlayMap.has(i.id) ? null : opts.boxes?.get?.(i.id)) ?? itemExtent(i, doc, defs);
    const pvNear = (boxes, ids) => previewNeighbors(doc, defs, boxes, ids, overlayMap, hiddenSet, {boxes: opts.boxes, order: opts.order, query: opts.query, oldBoxes: dragInfo.oldBoxes, boxIndex: index, boxIndexSink: made => { index = made; opts.boxIndexSink?.(made); }});
    const pvNet = id => overlayMap.get(id)?.net ?? placed(id)?.net ?? netIdx?.byId?.get(id);
    // A net's stacks change with any of its own strokes, as they were and as they are now.
    const flex = allTypes.includes("flexRouting") ? W.flexBoxes(doc, defs, compiled) : null, stackNets = new Set();
    let stackViolations = [];
    if (flex && nearBoxes.some(b => W.meetsAny(b, flex))) {
      for (const id of partIds) for (const i of [placed(id), overlayMap.get(id)]) if (W.isStroke(i)) stackNets.add(i.net || "");
      netIdx ??= stackNets.size ? opts.getNetIndex?.() ?? R().itemNetIndex(doc) : null;
      if (stackNets.size) stackViolations = W.stacksOf({doc, defs, rules: rulesObj, compiled, project, flex, nets: stackNets, netIdx, added: [...overlayMap.values()],
        live: i => liveItem(i, overlayMap, hiddenSet), box: pvBox, near: pvNear, limit: opts.limit ?? Infinity});
    }
    const wideDue = wideActive.length ? W.collectDue(doc, defs, [...partIds].map(id => [id, [dragInfo.oldBoxes?.get?.(id) ?? opts.boxes?.get?.(id), overlayMap.has(id) && itemExtent(overlayMap.get(id), doc, defs)].filter(Boolean), [placed(id), overlayMap.get(id)]]), wideActive) : null;
    const wide = W.runChecks({doc, scopeDoc: compileDoc, defs, rules: rulesObj, compiled, project, active: wideActive, due: wideDue,
      getNetIndex: () => netIdx ??= opts.getNetIndex?.() ?? R().itemNetIndex(doc), added: [...overlayMap.values()],
      live: i => liveItem(i, overlayMap, hiddenSet), liveById: id => overlayMap.get(id) ?? (!hiddenSet?.has(id) ? placed(id) : null),
      box: pvBox, near: pvNear, pickIds: ids => orderPick(order(), ids, overlayMap, hiddenSet), netOf: pvNet, limit: opts.limit ?? Infinity});
    const freshLocal = ev.fresh.concat(pairViolations, stackViolations, wide.fresh);
    const touches = v => isPourFinding(v) || coverlayFinding(v) ? false : stackFinding(v) ? W.ofNets(v, stackNets)
      : pairWideFinding(v) ? !!(touchedPairs?.size && touchedPairs.has(W.pairOfFinding(v, compiled, overlayMap, opts.pairTracks?.of, netIdx?.byId)))
      : W.isWideLocalExcluded(v.type, compiled) ? wide.touches(v)
      : (ev.touches(v) && (ev.runSet.has(v.type) || v.type === "clearance"));
    const kept = (opts.baseViolations || []).filter(v => !touches(v));
    return {violations: kept.concat(freshLocal), kept, local: freshLocal, touches, touchedIds: partIds, mode: "preview", ms: now() - t0};
  }
  // ------------------------------------------------------------------ online engine
  // The board's copper layers for a check of a part of it, listed when a land with a stack of its own asks.
  const lazyStack = (doc, defs) => { let layers; return {get layers() { return layers ??= R().boardLayers(doc, defs); }, set layers(v) { layers = v; }}; };
  function reachOf(rules) {
    let gap = 0, maskExpansion = 0, list = rules?.list || [];
    const maskReach = list.some(r => (r.type === "silkToMask" || r.type === "solderMaskSliver") && r.enabled !== false);
    for (const r of list) if (r.enabled !== false) {
      for (const k of ["gap", "clearance", "distance", "defaultGap", "keepout", "bendKeepout", "minStagger"])
        if (Number.isFinite(r[k])) gap = Math.max(gap, r[k]);
      if (r.type === "flexBuild" && Number.isFinite(r.minWeb)) gap = Math.max(gap, r.minWeb + 2 * (r.coverlayExpansion || 0));
      if (r.type === "dfaSpacing" && Array.isArray(r.matrix))
        for (const row of r.matrix) if (Number.isFinite(row?.gap)) gap = Math.max(gap, row.gap);
      if (r.type === "solderMaskSliver" && Number.isFinite(r.min)) gap = Math.max(gap, r.min);
      if (maskReach && r.type === "solderMask" && Number.isFinite(r.expansion)) maskExpansion = Math.max(maskExpansion, r.expansion * 2);
      if (r.objects && typeof r.objects === "object") for (const v of Object.values(r.objects)) if (Number.isFinite(v)) gap = Math.max(gap, v);
      if (r.type === "creepage") gap = Math.max(gap, globalThis.WaffleCreepage?.reach?.(r) || 0);
    }
    return Math.max(gap, .25) + Math.max(.5, maskExpansion);
  }
  const docOuterFields = doc => [doc.parameters, doc.sheet?.params, doc.outline, doc.boardShape, doc.stackup, doc.layerNames, doc.thickness, doc.layers,
    doc.origin, doc.rooms, doc.hdi, doc.viaTemplates, doc.viaFences, doc.timing, doc.pdn, doc.signals, doc.netClasses, doc.componentClasses, doc.sourceRules,
    doc.sourceClasses, doc.sourceLabels, doc.sourceRuleLayers, doc.sourceRulesReplaced,
    doc.sourceArcVersion, doc.fabPreset, doc.mcad, doc.panelView, doc.bodies3d, doc.bodyModels, doc.bodyModelVersion,
    doc.ruleCheckSelection, doc.textAnchors, doc.textJustification, doc.textMirrored,
    doc.partText, doc.partTextLayers, doc.pcbDrawing?.annotations, doc.pcbDrawing?.letterSets, tuningDrcSig(doc)];
  const pourMetaPrint = doc => JSON.stringify([doc.sourcePourSignature, doc.pcbDrawing?.sourceFill, doc.pcbDrawing?.sourceHatchSignature,
    doc.pcbDrawing?.pourSignatures, doc.pcbDrawing?.pourSignatureVersion, doc.pcbDrawing?.unverified]);
  // Explicit conservative allowlist of top-level board keys that Online DRC provably does not read.
  // Any other outer key (or "*" when a journal cannot name keys) triggers a whole-board rebuild.
  const IGNORED_OUTER_KEYS = new Set([
    "drcWaivers", "grid", "layerSets", "thermal", "si", "notes",
    "views", "view3d", "camera", "bookmarks", "comments", "reviewComments", "guides",
    "appliedSourceRuleRecords"
  ]);
  const TUNING_IGNORED = new Set(["version", "meanders", "targets", "groups"]);
  function tuningDrcSig(doc) {
    const t = doc?.lengthTuning;
    if (!t || typeof t !== "object") return "";
    const keys = Object.keys(t).filter(k => !TUNING_IGNORED.has(k) && t[k] !== undefined).sort();
    return keys.length ? JSON.stringify(keys.map(k => [k, t[k]])) : "";
  }
  function readsBoardName(compiled) {
    if (compiled?.recheckBoardItems?.bound) return true;
    const deps = compiled?.dependencies;
    if (!deps) return false;
    for (const d of deps) if (d === "field:sheet" || d.startsWith("field:sheet.") || d === "relation:sheet") return true;
    return false;
  }
  function outerKeysIgnored(doc, state, keys) {
    if (!keys?.size || keys.has("*")) return false;
    for (const k of keys) {
      if (IGNORED_OUTER_KEYS.has(k)) continue;
      if (k === "name") { if (readsBoardName(state.compiled)) return false; continue; }
      if (k === "lengthTuning") { if (tuningDrcSig(doc) !== state.tuningSig) return false; continue; }
      if (k === "pdn") { if (state.compiled?.byType?.currentCapacity?.some(r => r.source === "pdn" || r.source === "both")) return false; continue; }
      return false;
    }
    return true;
  }
  function outerAllowed(doc, state, outside, ruleBridge, rulesChanged, hasGeometry) {
    if (!outside) return false;
    if (!outside.any) return ruleBridge;
    if (outside.library && !hasGeometry) return false;
    if (outside.parameters) return false;
    if (outside.project && !ruleBridge) return false;
    if (outside.keys.size) {
      if (outerKeysIgnored(doc, state, outside.keys)) return true;
      if (ruleBridge && rulesChanged) {
        if (outside.keys.size === 1 && outside.keys.has("*")) return true;
        const rest = new Set(outside.keys);
        if (rest.delete("rules") && (!rest.size || outerKeysIgnored(doc, state, rest))) return true;
      }
      return false;
    }
    return true;
  }
  const SHEET_TEXT_KEY = "\u0000name";
  function hasSheetRef(text) {
    if (typeof text !== "string" || !text.includes(".")) return false;
    const F = globalThis.WaffleNoteFields;
    return !!F?.scanInlineRefs?.(text).some(ref => { const p = F.parse(ref.expr); return p.head?.toLowerCase() === "sheet" || !!p.sheet; });
  }
  function hasSheetText(item, doc, defs) {
    if (item.kind === "label") return hasSheetRef(item.text);
    if (item.kind !== "part") return false;
    if (hasSheetRef(item.value)) return true;
    const A = globalThis.Waffle, def = A?.placedDefinition?.(defs, item, doc) ?? defs?.get?.(item.def);
    const shapes = A?.placedFootprint?.(defs, item, doc)?.shapes || def?.footprint?.shapes;
    if (!shapes?.length) return false;
    for (const s of shapes) if (s.kind === "text" && hasSheetRef(A?.special ? A.special(s, item, def)?.text : s.text)) return true;
    return false;
  }
  function dependencies(doc, defs, rules, hint) {
    // The change journal tracks edits outside items. Headless callers without a journal can
    // change the outline, stackup or a footprint in place, so compare their content instead.
    const geometry = hint?.outer ?? JSON.stringify([...docOuterFields(doc), hint?.project?.parameters,
      [...(defs?.values?.() || [])].map(def => [def.id, def.footprint])]);
    const polygons = globalThis.WafflePolygonPour, paths = globalThis.WaffleReturnPath;
    const copper = pouredTypes(rules).size ? (hint?.pours ?? JSON.stringify(doc.pcbDrawing?.pours)) : undefined;
    return {doc, project:hint?.project, defs:hint?.library ?? defs, geometry, copper, polygons, paths};
  }
  const PROJECT_DRC = ["name", "revision", "signals", "classes", "viaTemplates", "multichannel", "variants", "activeVariant", "variantApplied", "assignments", "units", "layoutBlocks", "ruleSets", "parameters", "atriumCompat", "savedQueries"];
  function outerPrint(doc, project) {
    const p = {};
    if (project) for (const k of PROJECT_DRC) if (project[k] !== undefined) p[k] = project[k];
    return JSON.stringify([...docOuterFields(doc), p, globalThis.WafflePCBText?.lettering?.()]);
  }
  function defsPrint(defs) {
    if (!defs?.size) return "";
    try { return JSON.stringify([...defs.entries()]); }
    catch { /* silent: optional-cache */ return null; }
  }
  const spatialPicks = new WeakMap(), unchanged = new Set();
  function spatialFor(boxes, dirty) {
    if (boxes?.spatial) return boxes.spatial(dirty);
    const spatial = globalThis.WaffleSpatial;
    if (!spatial) return null;
    let index = spatialPicks.get(boxes);
    if (!index || !dirty) {
      index = spatial.create([...boxes.keys()], id => boxes.get(id), 2);
      spatialPicks.set(boxes, index);
    } else for (const id of dirty) {
      index.remove(id);
      if (boxes.has(id)) index.insert(id, 0);
    }
    return index;
  }
  function pick(doc, boxes, regions, dirty, order) {
    const ids = queryBoxes(doc, boxes, regions, dirty);
    return order ? order.pick(ids) : doc.items.filter(i => ids.has(i.id));
  }
  const planeLayers = (doc, defs) => {
    const S = globalThis.WaffleStackup;
    if (!S?.get || !S?.planeNet) return null;
    try { const l = (S.get(doc, defs)?.layers || []).filter(l => l.type === "Plane" && l.key); return l.length ? {S, layers: l} : null; }
    catch { return null; }
  };
  const isExplicitPlaneCopper = i => !!i?.net && Array.isArray(i.points) && i.points.length >= 3 && !i.shelved && !i.keepout &&
    (i.kind === "polygon" ? !i.cutout : (i.kind === "track" || i.kind === "graphic") && !!i.fill && i.closed !== false);
  const formatPlane = (layers, map, netFn) => layers.map(l => {
    const s = map.get(l.key), keys = s instanceof Set ? s : s.keys();
    return l.key + ":" + (s.size ? "1:" + [...keys].sort().join(",") : "0") + ":" + netFn(l, s);
  }).join("|");
  // Board-wide negative-Plane summary: detects when a Plane layer flips between an implicit
  // solid plane and explicit polygons/fills, changes explicit plane nets, or gains/loses the
  // sole board carrier of its label net. Empty string on boards without Plane layers.
  function planeState(doc, defs) {
    const P = planeLayers(doc, defs);
    if (!P) return "";
    const byLayer = new Map(P.layers.map(l => [l.key, new Set()]));
    for (const i of doc.items || []) { const nets = byLayer.get(i.layer); if (nets && isExplicitPlaneCopper(i)) nets.add(i.net); }
    let nets = null;
    const getBoardNets = () => (nets ??= P.S.boardNets(doc));
    return formatPlane(P.layers, byLayer, l => P.S.planeNet(doc, defs, l.key, l, {getBoardNets}));
  }
  const count = (m, k, d) => { const n = (m.get(k) || 0) + d; if (n > 0) m.set(k, n); else m.delete(k); };
  // The copper layers and footprints the board's objects use, following its edits, for the list of its copper
  // layers (rules.js boardLayers): every check of a part of the board, the certificate store and the feature table
  // give a stacked via or pad its lands from this one list.
  function layerKeeper(doc) {
    const stackLayers = new Map(), footprintIds = new Map(), K = R().kit;
    const put = (i, d) => {
      if (!i) return;
      for (const l of [i.layer, i.fromLayer, i.toLayer]) { const n = K.copperIndex(l); if (n != null) count(stackLayers, n, d); }
      if (i.kind === "part") count(footprintIds, i.def, d);
    };
    for (const i of doc.items) put(i, 1);
    return {
      follow(objects) { for (const o of objects.values()) { put(o.was?.item, -1); if (o.now) put(o.live, 1); } },
      list: defs => R().boardLayers(doc, defs, {board: doc, defs, stackLayers, footprintIds})
    };
  }
  function planeKeeper(doc, defs) {
    const P = planeLayers(doc, defs);
    if (!P) return {follow() {}, text: () => ""};
    const byLayer = new Map(P.layers.map(l => [l.key, new Map()])), carried = new Map();
    const put = (i, d) => {
      if (!i) return;
      if (i.net) count(carried, i.net, d);
      if (i.kind === "part" && i.pinNets) for (const n of Object.values(i.pinNets)) if (n) count(carried, n, d);
      const nets = byLayer.get(i.layer);
      if (nets && isExplicitPlaneCopper(i)) count(nets, i.net, d);
    };
    for (const i of doc.items || []) put(i, 1);
    let poured = null;
    const pourNets = () => {
      const list = WaffleCopper.regions(doc);
      if (poured?.list !== list || poured.n !== list.length) {
        poured = {list, n: list.length, nets: new Set(), byLayer: new Map()};
        for (const r of list) { if (r.net) poured.nets.add(r.net); (poured.byLayer.get(r.layer) || poured.byLayer.set(r.layer, []).get(r.layer)).push(r); }
      }
      return poured;
    };
    const boardNets = {has: n => carried.has(n) || pourNets().nets.has(n)};
    return {
      follow(objects, refilled) { if (refilled) poured = null; for (const o of objects.values()) { put(o.was?.item, -1); if (o.now) put(o.live, 1); } },
      text: () => formatPlane(P.layers, byLayer, l => P.S.planeNet(doc, defs, l.key, l, {getBoardNets: () => boardNets, pours: pourNets().byLayer.get(l.key) || []}))
    };
  }
  function polyBounds(pts) {
    if (!Array.isArray(pts) || !pts.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) if (Number.isFinite(x) && Number.isFinite(y)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    return x0 <= x1 ? [x0, y0, x1, y1] : null;
  }
  // A pour polygon or width-less track resolves no geometry rows of its own: it is found by its points.
  const withOutlines = bounds => bounds && (item => bounds(item) ?? ((item.kind === "polygon" || item.kind === "track") ? polyBounds(item.points) : null));
  // limit: the findings a check keeps per rule (rules.js drc's limit). By default every one: a check of
  // the objects near an edit then gives what a full check gives without checking a type on the whole
  // board, as it must for a rule that found more than the limit (a full check keeps the first ones it
  // visits, which a check near an edit cannot tell).
  // shorts: false leaves Short-Circuit to the caller, which takes the whole board's shorts from its own
  // connectivity (drc-view.js): a check of the objects near an edit sees only part of an island. unrouted:
  // false leaves Un-Routed Net to it too (its airwires): the engine's net-wide findings hold none. features:
  // the thread's feature table (WaffleRules.kit.featureTable) the certificate store reads its copper from, which
  // takes the board's copper layers from the engine.
  function online({budget = 30, maxDirty = 400, limit: LIMIT = Infinity, shorts = true, unrouted = true, features = null} = {}) {
    let state = null, partMs = 8;
    const types = (doc = state?.doc) => localTypes(doc, shorts);
    const netScoped = () => unrouted ? netScopedList() : netScopedList().filter(t => t !== "unrouted");
    const activeNetScoped = (doc = state?.doc) => netScoped().filter(t => R().checkSelected(doc, t, onlineMode));
    const ownerBounds = (geometry, doc, id) => WaffleGeometryReceipts.ownerBounds(geometry,
      {documentId:doc.id,instancePath:[],kind:"item",id});
    // The board scan's resolver reads the board's own fields, its stack, the library and the mask and
    // paste rules, not the board's objects (each is handed to it). It is kept from pass to pass for as
    // long as nothing outside the objects changed (key: the journal's versions of everything else, set
    // once a pass knows its position), unless a mask or paste rule has a scope, which may follow
    // other objects.
    let scan = null;
    function boundsOf(doc, defs, project, view, key) {
      if (view) return withOutlines(item => ownerBounds(view,doc,item.id));
      const receipts = globalThis.WaffleGeometryReceipts;
      if (scan && receipts && key != null && scan.key === key && scan.doc === doc && scan.defs === defs && scan.project === project) return withOutlines(scan.bounds);
      scan = null;
      if (!doc.items.length || !receipts || !globalThis.WaffleGeometryMaterial || !globalThis.WaffleMaskOpenings) return null;
      const made = receipts.boardItemBounds(project ?? globalThis.WaffleSignals?.projectOf?.(doc) ?? {documents:[doc],library:[...defs.values()]},doc,defs);
      if (made) scan = {doc, defs, project, key:null, bounds:made};
      return withOutlines(made);
    }
    const keepScan = () => {
      if (!scan || !state || scan.doc !== state.doc) return;
      const plain = ["solderMask", "pasteMask"].every(t => (state.compiled.byType[t] || []).every(r => allScope(r.scope) && allScope(r.scope2)));
      scan.key = plain ? state.reader.cursor.stamp?.text ?? null : null;
    };
    // Every object's extent, for the XY candidate index (pick). It spans every affected layer,
    // including through-holes.
    function indexBoard(doc, bounds) {
      const boxes = bounds ? createBoxStore(doc.items.length) : null;
      if (boxes) for (const item of doc.items) boxes.set(item.id,boxes.has(item.id) ? null : bounds(item));
      return {boxes};
    }
    // The journal the engine reads its changes from, with the engine's position in it: the caller's
    // (hint.reader, else hint.journal: the change journal, or a worker's mirror) when it can place this board,
    // else one the engine keeps itself.
    function follow(doc, store, project, key) {
      const cursor = store?.recordedSides ? E().cursor(doc, {store, project}) : null;
      if (cursor?.stamp) return {store, cursor, own: null};
      const own = snapshots();
      own.record(doc, null, null, key);
      return {store: own, cursor: E().cursor(doc, {store: own, project}), own};
    }
    const storeOf = hint => hint?.reader ?? hint?.journal;
    const outsideKey = (rulesSig, deps) => rulesSig + "\n" + deps.geometry;
    // Whether no rule the engine checks has a scope: then no object can move in or out of one.
    const allScope = s => !s || R().kit?.allScope?.(s) === true;
    const unscoped = (compiled, doc) => [...types(doc), ...activeNetScoped(doc)].every(t => (compiled.byType[t] || []).every(r => allScope(r.scope) && allScope(r.scope2)));
    // The rules for the scope table: compiled for this position (once for every consumer of the
    // summary), or, when no checked rule has a scope, the engine's own, which then still stand.
    const scopeRules = (rules, compiled, doc) => unscoped(compiled, doc) ? {rules, compiled} : {rules};
    // The objects to re-check: the ones the journal says were edited, with the texts that show their
    // fields, or, with a resolved-geometry view, the owners whose geometry changed (that view resolves
    // those texts again itself). After an edit to another document (a schematic part a text names),
    // every text that shows a field. items: id -> the live object (absent when it was removed).
    function editedObjects(doc, hint, delta, S, env) {
      const shown = textsShowing(doc, S, env, !hint?.geometry);
      if (!hint?.geometry) {
        const dirty = new Set(S.ids);
        if (!shown.length) return {dirty, items: S.items};
        const items = new Map(S.items);
        for (const text of shown) { dirty.add(text.id); items.set(text.id, text); }
        return {dirty, items};
      }
      const dirty = new Set();
      let beyond = false;
      for (const owner of delta?.owners ?? []) {
        if (owner.kind !== "item" || owner.documentId !== doc.id || owner.instancePath.length) continue;
        beyond ||= !S.ids.has(owner.id);
        dirty.add(owner.id);
      }
      for (const text of shown) { beyond ||= !S.ids.has(text.id); dirty.add(text.id); }
      return {dirty, items: beyond ? new Map(doc.items.filter(item => dirty.has(item.id)).map(item => [item.id,item])) : S.items};
    }
    // The board objects whose text shows a field (U1.Value; WaffleNoteFields.shownNames): of an edited
    // object (named), or of any object after another document's edit. Their ink follows its value. And those the
    // certificate store finds to print other ink than it holds, whatever a text reads (the board's name, a parameter).
    let shownIndex = null;
    function textsShowing(doc, S, env, named) {
      const F = globalThis.WaffleNoteFields, names = new Set(), every = !!S.outside?.documents, renamed = !!S.outside?.keys?.has("name");
      const changed = state.certs?.changedTexts(id => S.ids.has(id)) ?? [];
      // When the board is renamed, re-check all copper and silkscreen texts showing a sheet field (e.g. {sheet.name}),
      // including footprint text shapes (certs only track copper text, not overlay/silkscreen).
      if (state.docName !== doc.name) {
        const seen = new Set(changed.map(i => i.id)), hasSheetText = s => typeof s === "string" && /sheet\./i.test(s);
        const fpCache = new Map();
        const fpHasSheetText = item => {
          const fp = globalThis.Waffle?.placedFootprint?.(env?.defs, item, doc);
          if (!fp?.shapes?.length) return false;
          let hit = fpCache.get(fp);
          if (hit === undefined) fpCache.set(fp, hit = fp.shapes.some(sh => hasSheetText(sh?.text)));
          return hit;
        };
        for (const item of doc.items) {
          if (S.ids.has(item.id) || seen.has(item.id)) continue;
          if ((item.kind === "label" && hasSheetText(item.text)) ||
              (item.kind === "part" && (hasSheetText(item.value) || hasSheetText(item.ref) || fpHasSheetText(item)))) {
            changed.push(item); seen.add(item.id);
          }
        }
      }
      if (F && named && !every) for (const o of S.objects.values()) for (const side of [o.was, o.now]) if (side) for (const n of F.namesOf(side.item)) names.add(n);
      if (F && renamed && !every) names.add(SHEET_TEXT_KEY);
      if (!F || !names.size && !every) return changed;
      const X = (shownIndex ??= E().index({keys: (item, doc, defs, add) => {
        for (const n of F.shownNames(item, defs, doc)) add(n);
        if (hasSheetText(item, doc, defs)) add(SHEET_TEXT_KEY);
      }, outside: o => o.library})).read(doc, env);
      return [...new Set([...[...every ? X.lists.keys() : names].flatMap(n => X.get(n)), ...changed])];
    }
    // The old and the new extent of each of these objects. The old one is what the candidate index
    // holds; the new one is resolved (the view's, or the board scan's) and takes its place there.
    function extentsOf(dirty, items, delta, physical) {
      const {boxes} = state, regions = new Map();
      const bounds = dirty.size && boxes ? physical() : null;
      if (dirty.size && !bounds) return null;
      const extents = delta && new Map((delta.items ?? delta).bounds.map(box => [box.join(","),box]));
      for (const id of dirty) {
        const old = boxes.get(id), item = items.get(id);
        const current = item && bounds(item);
        // Pair the canonical old and new extents with their owner for idle slicing.
        regions.set(id,[old,current].map(box => !box || !extents ? box : extents.get(box.join(",")) ?? box).filter(Boolean));
        if (item) boxes.set(id,current);
        else boxes.delete(id);
      }
      return regions;
    }
    // A large edit is re-checked in parts (CHUNK changed objects each, split at the median along the
    // longer side of their spread), so each idle slice runs one or a few parts; the parts not yet
    // re-checked stay pending (state.pending) and the next update takes them up with its own changes.
    // Each part is an incremental re-check of its own neighbourhood, so the result is the same set of
    // violations as one pass over every change (the incremental check's locality).
    const CHUNK = 512;
    function partsOf(regions) {
      const all = [...regions].map(([id, bs], k) => { const b = bs.reduce((u, x) => C.union(u, x), null); return {id, bs, k, x: b ? (b[0] + b[2]) / 2 : 0, y: b ? (b[1] + b[3]) / 2 : 0}; }), out = [];
      const split = list => {
        if (list.length <= CHUNK) { out.push(list); return; }
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const e of list) { x0 = Math.min(x0, e.x); x1 = Math.max(x1, e.x); y0 = Math.min(y0, e.y); y1 = Math.max(y1, e.y); }
        const key = x1 - x0 >= y1 - y0 ? "x" : "y", sorted = [...list].sort((a, b) => a[key] - b[key] || a.k - b.k), m = sorted.length >> 1;
        split(sorted.slice(0, m)); split(sorted.slice(m));
      };
      return split(all), out;
    }
    // Shorts on the whole board: the editor's incremental connectivity (connectivity-live.js) through the
    // change journal, the cache the ratsnest keeps, so a check after the airwires were drawn reuses it.
    // (with the project, as a batch check reads them: the stored pours' contacts are read with its rules)
    const connections = (doc, defs, hint) => hint?.journal && globalThis.WaffleConnectivityLive && globalThis.WaffleConnectivity ? () => WaffleConnectivity.inspect(doc, defs, hint.journal, {project:hint.project}) : undefined;
    // A whole-board pass starts the engine's reading of the journal here. The scope table's first step
    // reads the board, so it is made with the pass and the first edit after it is answered narrowly.
    function started(doc, defs, rules, project, store, key, given) {
      const reader = follow(doc, store, project, key);
      journal = reader.store;
      const S = E().of(doc, reader.cursor, {store: reader.store, defs, project});
      const compiled = given ?? S?.compiled({rules}) ?? R().compiled(doc,{rules,defs,project,...(reader.store ? {store: reader.store} : null)});
      S?.scope(types(doc), {rules, compiled});
      return {reader, compiled};
    }
    // With a limit, a full check keeps a rule's first findings in the order it visits the board. A
    // re-check of the objects near an edit cannot tell which those are, so a rule past the limit has
    // its whole type checked on the whole board again (capped: those types).
    // overCap: the checked types with a rule that found more than cap (a summary: rules.js drc().rules).
    const overCap = (summary, doc, cap = LIMIT) => {const T = new Set(types(doc)); return new Set((summary || []).filter(r => r.count > cap && T.has(r.type)).map(r => r.type));};
    // The board's copper layers for a state: kept by layers, listed in stackKeys. A new list is a new state.
    const layersOf = (doc, defs) => { const layers = layerKeeper(doc); return {layers, stackKeys: {layers: layers.list(defs)}}; };
    const initState = (doc, defs, rules, rulesSig, deps, extra) => {
      const plane = planeKeeper(doc, defs);
      features?.layers(extra.stackKeys);
      const order = extra.order ?? globalThis.WaffleSpatial.boardOrder(doc);
      return state = {rulesSig, rulesObj: rules, lib: defs, ...deps, ...extra, docName: doc.name, certs: null, unroutedTrees: null, plane, planeSig: plane.text(), rpvRefSig: W.rpvRefKey(doc, defs, extra.compiled), tuningSig: tuningDrcSig(doc), carriers: carriersOf(doc), order,
        inputs: R().kit.boardInputs(doc, defs, extra.stackKeys)};
    };
    const releaseState = st => {
      if (!st) return;
      st.reader?.own?.release?.();
      st.certs?.release?.();
      st.boxes?.release?.();
      st.unroutedTrees?.clear?.();
    };
    // journal: the one this pass reads the board's edits from, for checks that cache on its versions
    // (Current Capacity's PDN currents).
    let journal = null;
    const drcOptions = (compiled, project, types, extra) => ({compiled, project, types, checkMode: "online", limit: LIMIT, journal, stackKeys: state?.stackKeys, ...extra});
    const runDrc = (doc, defs, rules, ...how) => R().drc(doc, defs, rules, drcOptions(...how));
    // last: the findings before it, of which it keeps those of the types that wait for the copper.
    function* full(doc, defs, rules, rulesSig, t0, why, at, deps, hint, bounds, last = []) {
      const {reader, compiled} = started(doc, defs, rules, hint?.project, storeOf(hint), outsideKey(rulesSig, deps), hint?.compiled);
      const localList = types(doc), nwTypes = activeNetScoped(doc).filter(t => compiled.byType[t]?.length > 0);
      const c = hint?.connections ?? connections(doc, defs, hint);
      let cachedConn;
      // When both Short-Circuit and Un-Routed Net run without an external connectivity cache, compute
      // connectivity with airwires ONCE and share it across both passes (avoids a duplicate whole-board pass).
      const WC = globalThis.WaffleConnectivity;
      const later = hint?.copper === false ? pouredTypes(rules, localList) : new Map();
      const shareConn = !c && localList.includes("short") && hint?.netWide !== false && nwTypes.includes("unrouted") && !!WC;
      const sourceRules = hint?.project ? null : R().stored?.(doc, null);
      const copperRules = !hint?.project && rules && rules !== sourceRules && (Array.isArray(rules?.list) || Object.keys(rules?.nets || {}).length > 0 || rules?.defaults?.clearance !== .2) ? rules : undefined;
      // When sharing connectivity across short and unrouted with no per-rule cap, run connectivity AFTER
      // drcSteps finishes so geo/legend and connectivity never overlap in peak heap/RSS.
      const splitShort = shareConn && LIMIT === Infinity && !later.has("short");
      const lazyConn = c ? () => (cachedConn ??= typeof c === "function" ? c() : c)
        : shareConn ? () => (cachedConn ??= WC.inspect(doc, defs, undefined, {airwires: true, project: hint?.project, ...(copperRules ? {rules: copperRules} : null)}))
        : undefined;
      const order = globalThis.WaffleSpatial.boardOrder(doc);
      const needNetIndex = (hint?.netWide !== false && nwTypes.length > 0) || WaffleCopper.regions(doc).some(r => r.polygon != null);
      const netIndex = needNetIndex ? (R().itemNetIndex?.(doc, order) ?? null) : null;
      const thermals = new Map(), copperLayers = layersOf(doc, defs), {stackKeys} = copperLayers;
      const stepTypes = localList.filter(t => !later.has(t) && (!splitShort || t !== "short"));
      const r = yield* R().drcSteps(doc, defs, rules, drcOptions(compiled, hint?.project, stepTypes, {stackKeys, ...(!splitShort && lazyConn ? {connections: lazyConn} : null), ...(netIndex ? {netIndex} : null), thermalsBy: thermals}));
      const shortRes = splitShort ? runDrc(doc, defs, rules, compiled, hint?.project, ["short"], {stackKeys, connections: lazyConn, scopes: false}) : null;
      const nw = hint?.netWide !== false && nwTypes.length
        ? runDrc(doc, defs, rules, compiled, hint?.project, nwTypes, {stackKeys, ...(cachedConn ? {connections: cachedConn} : lazyConn ? {connections: lazyConn} : null), ...(netIndex ? {netIndex} : null), scopes: false}).violations : [];
      cachedConn = null;
      const index = indexBoard(doc, bounds), here = id => id == null || !!index.boxes?.has(id);
      const baseViols = shortRes?.violations?.length ? r.violations.concat(shortRes.violations) : r.violations;
      const violations = later.size ? baseViols.concat(last.filter(v => later.has(v.type) && here(v.id) && here(v.otherId))) : baseViols;
      const initialRegions = thermals.state === "current" || thermals.state === "stale" ? regionsBy(doc) : null;
      const initialDue = new Set();
      if (thermals.state === "stale" && initialRegions) for (const id of initialRegions.keys()) if (thermals.owners?.[id] !== "poured") initialDue.add(id);
      initState(doc, defs, rules, rulesSig, deps, {
        compiled, reader, order, ...copperLayers, issues: compiled.measurementIssues.size, ...index, revision: hint?.geometry?.revision, floor: hint?.floor,
        violations, netWide: nw, netIndex, reads: R().outsideReads?.(doc, hint?.project) ?? null, at, print: hint ? outerPrint(doc, hint.project) : null,
        pourMetaPrint: pourMetaPrint(doc), defsPrint: hint && hint.library == null ? defsPrint(defs) : null,
        thermals: {by: thermals, regions: initialRegions, due: {polygons: initialDue, nets: new Set()}, state: thermals.state, geometry: deps.geometry, defs: deps.defs, rulesSig},
        capped: new Set([...overCap(r.rules, doc), ...later.keys()]), pairs: W.pairTracks(doc, compiled),
        content: hint?.library == null ? (({geometry, copper}) => ({geometry, copper}))(hint?.outer != null ? dependencies(doc, defs, rules, null) : deps) : null
      });
      keepScan();
      return {violations, netWide: state.netWide, complete: r.complete && (!shortRes || shortRes.complete), mode: "full", why, ms: now() - t0, dirty: doc.items.length};
    }
    // Clearance between copper of different nets from margin certificates (drc-certs.js), when the
    // store is built (idle, after the first check: buildStore): a rule edit is answered by arithmetic on
    // the stored distances and an edit re-measures only the pairs it can have brought too close; the
    // sub-board re-check skips Clearance unless it holds a keep-out or a teardrop (the rest of Clearance).
    const CERTS = () => globalThis.WaffleDRCCerts;
    const isKeepout = i => !!globalThis.WafflePCBDraw?.isKeepout?.(i);
    // A rule-only change: only the checks whose rules changed run again, Clearance from the store;
    // these self-contained non-poured checks read no other type's rules (and batch-only/steering types
    // run zero online checks). Any other change (rule set fields, mask/pour/pair/short/rpv types) is a full check.
    const SELF = new Set([
      "clearance", "sameNetClearance", "width", "routingLayers", "viaStyle", "holeSize", "annularRing",
      "solderMaskSliver", "smtToCorner", "smtToPlane", "smtNeckDown", "viaCount",
      "fabricationTestpoint", "fabricationTestpointUsage", "assemblyTestpoint", "assemblyTestpointUsage",
      "acuteAngle", "viasUnderSmd",
      "componentHeight", "layerPairs", "hdiVias", "boardOutlineClearance",
      "silkToMask", "silkToSilk", "viaStub", "dfaSpacing", "parallelSegment",
      "flexVias", "bendKeepout", "bendCrossing", "bendRadius", "stiffener", "flexRouting",
      "length", "matchedLengths", "delay", "matchedDelays", "relativeDelay",
      "routingPriority", "routingCorners", "fanoutControl", "supplyNets",
      "modifiedPolygon", "componentClearance"
    ]);
    function rulesChange(doc, defs, rules, project, S) {
      const X = R().kit;
      if (!X || state.pending?.length) return null;
      let a, b;
      try { a = X.migrate(JSON.parse(state.rulesSig)); b = X.migrate(rules); } catch { return null; }
      const rest = s => JSON.stringify({...s, list: null, defaults: null, nets: null});
      if (rest(a) !== rest(b)) return null;
      const group = s => { const m = new Map(); for (const r of s.list || []) m.set(r.type, (m.get(r.type) || "") + JSON.stringify(r) + "\n"); return m; };
      const ga = group(a), gb = group(b), changed = new Set();
      for (const t of new Set([...ga.keys(), ...gb.keys()])) if (ga.get(t) !== gb.get(t)) changed.add(t);
      const compiled = S.compiled({rules}) ?? R().compiled(doc, {rules, defs, project, ...(state.reader?.store ? {store: state.reader.store} : null)});
      if (changed.has("width")) for (const view of [compiled, state.compiled].filter(Boolean))
        for (const [type, rs] of Object.entries(view.byType)) if (rs.some(r => [r.scopePlan, r.scope2Plan].some(p => p?.dependencies.includes("rule:MinWidth")))) changed.add(type);
      for (const t of changed) if (!SELF.has(t)) return null;
      const off = (t, set) => R().checkOff(doc.ruleCheckSelection?.online, t, () => set);
      if ([...changed].some(t => off(t, a) !== off(t, b))) return null;
      // The pair check leaves to Clearance the gap of a pair that no Clearance rule governs.
      const pairNeed = [compiled, state.compiled].some(c => c && R().pairClearance(c, doc));
      if (changed.has("clearance") && pairNeed) changed.add("diffPairsRouting");
      const nwSet = new Set(netScoped()), local = new Set(types()), run = new Set([...changed].filter(t => local.has(t)));
      const nwRun = [...changed].filter(t => nwSet.has(t) && R().checkSelected(doc, t, onlineMode));
      let list = state.violations, nwList = state.netWide || [], store = state.certs, fromStore = null;
      if (run.has("clearance") && pairNeed) state.certs = store = null;
      if (run.has("clearance") && store && !compiled.diagnostics.some(d => d.type === "clearance")) {
        const s = store.setRules(rules), kept = !s.rebuild && store.relabel(list.filter(v => v.type === "clearance" && !CERTS().isPair(v)));
        if (kept) { fromStore = store.violations().concat(kept); run.delete("clearance"); } else state.certs = store = null;
      }
      if (run.size) {
        const r = runDrc(doc, defs, rules, compiled, project, [...run]);
        list = list.filter(v => !run.has(v.type)).concat(r.violations);
        for (const t of run) state.capped.delete(t);
        for (const t of overCap(r.rules, doc)) state.capped.add(t);
      }
      if (nwRun.length) {
        const nr = runDrc(doc, defs, rules, compiled, project, nwRun, {scopes: false}), rSet = new Set(nwRun);
        nwList = nwList.filter(v => !rSet.has(v.type)).concat(nr.violations);
      }
      if (fromStore) list = list.filter(v => v.type !== "clearance").concat(fromStore);
      Object.assign(state, {violations: list, netWide: nwList, rulesObj: rules, compiled});
      if (compiled.diagnostics.some(d => d.type === "clearance")) state.certs = null;
      return {types: [...changed], store: !!fromStore};
    }
    // hint.copper false: poured copper is about to be replaced. The types that read it (rules.js poured) are left as they
    // are, and what the edits make due for them is kept (state.owed) until a pass without that hint.
    // hint (optional): {from, to, outer, reader | journal, ids, items}. reader (else journal) is the
    // journal the engine reads the edits since its last pass from; without one the board is compared
    // with what the engine last saw of it: the objects in ids when from is where the last check left
    // off, else every object.
    // opts.timeRemaining (optional, an idle deadline's): a large edit is re-checked in parts until it
    // runs low (at least one part); the result is then mode "partial" with `pending` parts left, and the
    // next update continues. Without it every part runs.
    const update = (...args) => R().drain(updateSteps(...args));
    // The same in steps. An incremental pass has none: it changes the engine's state as it goes. A whole-board one,
    // which has let go of the state before it, can be left at any step; the next pass is then whole again.
    function* updateSteps(...args) {
      const r = pass(...args);
      return r.whole ? yield* r.whole : r;
    }
    function pass(doc, defs, rules, hint, opts) {
      const t0 = now(), rulesSig = JSON.stringify(rules), at = hint?.to;
      const deps = dependencies(doc, defs, rules, hint), geometry = hint?.geometry;
      let bounds;
      // scanKey: the versions of everything outside the objects at this pass, once the journal was read.
      let scanKey = null;
      const physical = () => bounds === undefined ? (bounds = boundsOf(doc,defs,hint?.project,geometry,scanKey)) : bounds;
      // A whole-board pass ends in a new state. The old one (its findings, item extents, the spatial index
      // over them, its own snapshot journal and the certificate store) is let go first, so the pass never holds two boards' worth.
      const rebuild = why => {
        const last = hint?.copper === false ? state?.violations : null;
        const old = state;
        state = null;
        releaseState(old);
        const extents = physical();
        return {whole: full(doc, defs, rules, rulesSig, t0, why, at, deps, hint, extents, last)};
      };
      const known = !!hint?.ids && hint.from != null && state?.at === hint.from;
      // A first check made before the journal knew the project (a board just opened) signed the board's
      // content; when the content is still the same, the journal's versions take over (the first edit
      // after opening is incremental, not a full check).
      if (state && state.doc === doc && state.content && hint?.library != null && hint.outer != null && (state.geometry !== deps.geometry || state.defs !== deps.defs || state.copper !== deps.copper)) {
        const now = dependencies(doc, defs, rules, null);
        if (now.geometry === state.content.geometry) {
          state.geometry = deps.geometry; state.defs = deps.defs;
          if (now.copper === state.content.copper) state.copper = deps.copper;
        }
        state.content = null;
      }
      if (!state || state.doc !== doc || !!state.revision !== !!geometry ||
          state.polygons !== deps.polygons || state.paths !== deps.paths) {
        return rebuild(state ? "board dependencies changed" : "first check");
      }
      // The outer journal counts both DRC-relevant changes (outline, rules, etc.) and unrelated
      // metadata. Check rule/geometry bridges, headless snapshot bridges, and per-key journal versions against the allowlist.
      const outerMoved = state.geometry !== deps.geometry, rulesChanged = state.rulesSig !== rulesSig;
      const reader = state.reader;
      journal = reader.store;
      const canInspectOuter = outerMoved && !reader.own && typeof reader.store?.documentKeyVersions === "function";
      const printMatch = outerMoved && state.print != null && hint?.outer != null &&
        outerPrint(doc, hint.project) === state.print &&
        pourMetaPrint(doc) === state.pourMetaPrint &&
        (hint.library != null || state.defsPrint != null && state.defsPrint === defsPrint(defs));
      const ruleBridge = printMatch && (rulesChanged || !!geometry);
      const snapshotBridge = printMatch && !canInspectOuter && (state.docName === doc.name || !readsBoardName(state.compiled));
      if (outerMoved && !ruleBridge && !canInspectOuter && !snapshotBridge) return rebuild("board dependencies changed");
      // What changed since the engine's last pass (edit-summary.js), from the journal it follows.
      reader.own?.record(doc, known ? hint.ids : null, known ? hint.items : null, outsideKey(rulesSig, deps));
      const S = E().of(doc, reader.cursor, {store:reader.store, defs, project:hint?.project});
      if (!S) return rebuild("change history unavailable");
      if (outerMoved) {
        if (!snapshotBridge && !outerAllowed(doc, state, S.outside, ruleBridge, rulesChanged, !!geometry)) return rebuild("board dependencies changed");
        state.geometry = deps.geometry;
        if (state.print != null) state.print = outerPrint(doc, hint.project);
        state.pourMetaPrint = pourMetaPrint(doc);
      }
      const metadataOnly = outerMoved && known && !hint.ids.size && state.docName === doc.name && !S.outside?.keys?.has("name") &&
        !S.outside?.documents && !S.outside?.documentFields &&
        state.floor === hint.floor && state.defs === deps.defs && state.copper === deps.copper;
      const delta = geometry && !metadataOnly ? geometry.changes(state.revision) : null;
      if (delta?.kind === "cold")
        return rebuild("geometry history unavailable");
      if (state.defs !== deps.defs && (!geometry || delta?.owners.some(o => o.kind === "item")))
        return rebuild("board dependencies changed");
      // Another document's edit reaches the board only through what its rules read there (rules.js outsideReads).
      if ((S.outside?.documents || S.outside?.documentFields) && !R().sameOutsideReads?.(state.reads, R().outsideReads?.(doc, hint?.project)))
        return rebuild("other document changed");
      scanKey = S.cursor.stamp?.text ?? null;
      // The objects by id and place, and the plane summary, follow the edits.
      state.order.follow(S.objects, reader.store.orderedItemChanges?.(doc, reader.cursor.seq, id => state.order.has(id)) ?? null);
      state.plane.follow(S.objects, !S.outside || S.outside.pours || state.copper !== deps.copper);
      // What no edited row says (rules.js boardInputs; the board dependencies were compared above).
      state.layers.follow(S.objects);
      const moved = R().kit.inputMoved(state.inputs, R().kit.boardInputs(doc, defs, {layers: state.layers.list(defs)}));
      if (moved) return rebuild(moved + " changed");
      // The engine has read the journal up to here. A caller's journal that can now place the board
      // takes over from the engine's own (a board first checked before its journal knew it).
      const advance = () => {
        const store = storeOf(hint), next = reader.own && store?.recordedSides ? E().cursor(doc, {store, project:hint.project}) : null;
        state.reader = next?.stamp ? {store, cursor:next, own:null} : {...reader, cursor:S.cursor};
        // The scope table of that journal makes its first step here, as with a whole-board pass.
        if (next?.stamp) E().of(doc, next, {store, defs, project:hint.project})?.scope(types(doc), scopeRules(rules, state.compiled, doc));
      };
      let rulesRun = null;
      if (state.rulesSig !== rulesSig) {
        rulesRun = rulesChange(doc, defs, rules, hint?.project, S);
        if (!rulesRun) return rebuild("rules changed");
        state.rulesSig = rulesSig; state.lib = defs;
      }
      // A refill refreshes the board-wide checks that read poured copper.
      // Local edit slices leave those findings to the final whole-board pass.
      const later = hint?.copper === false, copperChanged = !later && state.copper !== deps.copper;
      const readsPours = pouredTypes(rules, types()), poured = new Set(readsPours.keys()), onLayers = [...readsPours.keys()].filter(t => readsPours.get(t) === "layers");
      // Those that read only which layers have copper run once on the whole board when that changed (boardWide), and
      // near an edit otherwise.
      const carriers = copperChanged ? carriersOf(doc) : state.carriers;
      if (carriers !== state.carriers) {
        state.carriers = carriers;
        for (const t of onLayers) state.capped.add(t);
      }
      // The one that reads each pour's copper alone runs near an edit too, and after a refill for the pours (pourLayers).
      // Short-Circuit is read from the board's connectivity.
      for (const [t, reads] of readsPours) if (reads !== "board" && reads !== "features") readsPours.delete(t);
      // A check that reads the copper and the items themselves, not the extracted board features, is given an empty
      // extraction, which spares a pass over the board.
      const noFeatures = () => R().kit?.extract ? {geo: R().kit.extract(WaffleCopper.part(doc, []), defs)} : null;
      // These types on the whole board, for their findings in the list.
      const wholeTypes = (violations, wide, how) => {
        const r = runDrc(doc, defs, rules, state.compiled, hint?.project, [...wide], how);
        for (const t of wide) state.capped.delete(t);
        for (const t of overCap(r.rules, doc)) state.capped.add(t);
        return violations.filter(v => !wide.has(v.type)).concat(r.violations);
      };
      // A refill: the other types that read poured copper on the whole board, and Polygon Connect for the polygons
      // whose regions were replaced (and those due: edited, or of a net edited).
      const refreshCopper = (violations, due) => {
        const geo = noFeatures();
        for (const reads of ["board", "features"]) {
          const T = [...readsPours].filter(([t, x]) => x === reads && t !== "polygonConnect").map(([t]) => t);
          if (T.length) violations = wholeTypes(violations, new Set(T), reads === "board" ? geo : null);
        }
        return pourLayers(thermalChecks(violations, due, geo));
      };
      // Polygon Connect, polygon by polygon (rules.js thermalsBy). The engine keeps each polygon's findings
      // (state.thermals.by) as of its regions then (regions): a polygon is checked again when its regions
      // were replaced, it was edited, or an edited object is or was on its net (its targets are same-net pads
      // and vias, and its connect style reads its net's parts). While the copper is not verified (stale or
      // pending: an edit not yet refilled) nothing shows and what is due waits; other rules, library or board
      // fields check every polygon.
      const starved = v => v.type === "polygonConnect" && v.what !== "Rule scope";
      const thermalChecks = (violations, due, geo = noFeatures()) => {
        if (!types().includes("polygonConnect")) return violations;
        const held = state.thermals, regions = regionsBy(doc);
        if (!regions.size && !held?.by?.size && !held?.regions?.size && !state.capped.has("polygonConnect")) {
          state.thermals = {by: new Map(), regions: null, due: noneDue(), state: undefined, geometry: deps.geometry, defs: deps.defs, rulesSig};
          return violations;
        }
        const kept = !!held?.regions && held.geometry === deps.geometry && held.defs === deps.defs && held.rulesSig === rulesSig;
        let ids = null, nets = null, list;
        const polygons = () => list ??= globalThis.WafflePackedBoard.ofKind(doc.items, "polygon");
        if (kept) {
          ids = new Set([...held.due.polygons, ...due.polygons, ...repouredPolygons(held.regions, regions)]);
          nets = new Set([...held.due.nets, ...due.nets]);
          if (nets.size) for (const i of polygons()) if (nets.has(i.net || "")) ids.add(i.id);
        }
        const by = new Map(), P = globalThis.WafflePolygonPour;
        // The copper's verification state, as rules.js drc reads it before checking any polygon (undefined when it
        // checks none). With nothing due, or while no polygon was checked since the copper was last verified, it is
        // all a pass reads until the copper is verified again (an edit can make it stale).
        const copperReport = () => state.compiled.byType.polygonConnect?.some(r => r.minEntries > 0) && WaffleCopper.regions(doc).some(r => r.polygon != null) && P
          ? P.inspectCopper(doc, defs, {project: hint?.project}) : null;
        const unverified = !ids && !!held && held.geometry === deps.geometry && held.defs === deps.defs && held.rulesSig === rulesSig && held.state !== "current" && held.state !== "stale";
        if (ids && !ids.size) { const rep = copperReport(); by.state = rep?.state; by.owners = rep?.owners; }
        else if (unverified) {
          const rep = copperReport(); by.state = rep?.state; by.owners = rep?.owners;
          if (by.state === "current" || by.state === "stale") runDrc(doc, defs, rules, state.compiled, hint?.project, ["polygonConnect"], {...geo, netIndex: state.netIndex ??= R().itemNetIndex?.(doc, state.order) ?? null, thermalsBy: by});
        } else if (ids) {
          // The polygons due on a board of their own with the objects on their nets (their possible targets,
          // rules.js thermalTargets), in board order; the rules read the whole board (scopeDoc).
          const netIdx = state.netIndex ??= R().itemNetIndex?.(doc, state.order) ?? null;
          const targets = R().kit.thermalTargets(doc, defs, netIdx), items = new Set(), rank = i => netIdx.rank.get(i.id) ?? Infinity;
          for (const i of polygons()) if (ids.has(i.id)) { items.add(i); for (const t of targets(P.settings(i).net)) items.add(t); }
          runDrc(WaffleCopper.part(doc, [...items].sort((a, b) => rank(a) - rank(b))), defs, rules, state.compiled, hint?.project, ["polygonConnect"], {...geo, scopeDoc: doc, thermalsBy: by, thermalPolygons: ids});
        } else runDrc(doc, defs, rules, state.compiled, hint?.project, ["polygonConnect"], {...geo, netIndex: state.netIndex ??= R().itemNetIndex?.(doc, state.order) ?? null, thermalsBy: by});
        // The list's starved thermals are this check's alone: any finding of the type another pass put there (a
        // Manual DRC's seed, a whole-board pass) is replaced, by type, not by object.
        const keys = {geometry: deps.geometry, defs: deps.defs, rulesSig}, rest = violations.filter(v => !starved(v));
        if (!ids) state.capped.delete("polygonConnect");
        if (by.state !== "current" && by.state !== "stale") {
          state.thermals = kept ? {...held, ...keys, due: {polygons: ids, nets}, state: by.state} : {by: new Map(), regions: null, due: noneDue(), state: by.state, ...keys};
          return rest;
        }
        const next = kept ? new Map(held.by) : new Map();
        if (ids) for (const id of ids) next.delete(id);
        for (const [id, list] of by) next.set(id, list);
        const stillDue = new Set();
        if (by.state === "stale") {
          const owners = by.owners || {};
          for (const id of [...next.keys()]) if (owners[id] !== "poured") { next.delete(id); stillDue.add(id); }
          for (const id of regions.keys()) if (owners[id] !== "poured") stillDue.add(id);
          if (ids) for (const id of ids) if (owners[id] !== "poured") stillDue.add(id);
        }
        state.thermals = {by: next, regions, due: {polygons: stillDue, nets: new Set()}, state: by.state, ...keys};
        return rest.concat([...next.values()].flat());
      };
      // Region Layer Availability reads the copper of the pours, on a board with regions (rigid-flex.js): a refill
      // checks them all again, also one that was only an outline and now holds no copper.
      const pourLayers = violations => {
        const pours = doc.stackup?.regions?.length && types().includes("flexLayers") ? globalThis.WafflePackedBoard.ofKind(doc.items, "polygon") : [];
        if (!pours.length) return violations;
        const ids = new Set(pours.map(i => i.id)), mine = v => v.type === "flexLayers" && ids.has(v.id);
        return violations.filter(v => !mine(v)).concat(runDrc(WaffleCopper.part(doc, pours), defs, rules, state.compiled, hint?.project, ["flexLayers"], {scopeDoc: doc}).violations.filter(mine));
      };
      // What changed objects make due for those checks: the polygons among them and the nets they are and
      // were on (a part's pins, and a footprint pad's own net where the part names none). (A moved keep-out
      // is checked against the copper near it with the other objects near the edit.)
      const noneDue = () => ({polygons: new Set(), nets: new Set()});
      const dueOf = (ids, S, items, into = noneDue()) => {
        const note = i => {
          if (!i) return;
          if (i.kind === "polygon") into.polygons.add(i.id);
          for (const n of E().netsOf(i)) into.nets.add(n);
          if (i.kind === "part") for (const p of Waffle.placedFootprint(defs, i, doc)?.pads || []) if (p.net && !(i.pinNets && Object.hasOwn(i.pinNets, p.number))) into.nets.add(p.net);
        };
        for (const id of ids) { const o = S.objects?.get?.(id); if (o) { note(o.was?.item); note(o.now?.item); } else note(items?.get?.(id) ?? state.order.get(id)); }
        return into;
      };
      const stackNets = new Set(state.stackDue || []);
      // The types with a rule past the limit, on the whole board: those known, then any the edits took there.
      // (Polygon Connect is not among them: thermalChecks checks it polygon by polygon, every polygon after a seed.)
      const boardWide = violations => {
        let wide = new Set(state.capped), checked = new Set(types(doc));
        for (const t of later ? poured : ["polygonConnect"]) { wide.delete(t); checked.delete(t); }
        if (!wide.size && LIMIT === Infinity) return violations;
        for (let round = 0; round < 3; round++) {
          if (wide.size) violations = wholeTypes(violations, wide);
          if (LIMIT === Infinity) break;
          const counts = new Map(), over = new Set();
          for (const v of violations) { const n = (counts.get(v.ruleId) || 0) + 1; counts.set(v.ruleId, n); if (n > LIMIT && !state.capped.has(v.type) && checked.has(v.type)) over.add(v.type); }
          if (!over.size) break;
          wide = over;
        }
        return violations;
      };
      let prevNetDiff = state.pendingPrevNet || null;
      if (state.netIndex && S.objects.size) {
        const out = prevNetDiff ??= {byId: new Map(), partPinNet: new Map()};
        for (const [id, o] of S.objects) {
          if (!out.byId.has(id) && state.netIndex.byId.has(id)) out.byId.set(id, state.netIndex.byId.get(id));
          const was = o.was?.item;
          if (was?.kind === "part") for (const [p, n] of Object.entries(was.pinNets || {})) if (n && !out.partPinNet.has((was.ref || id) + "." + p)) out.partPinNet.set((was.ref || id) + "." + p, n);
        }
        R().updateNetIndex?.(state.netIndex, S.objects);
      }
      const edited = editedObjects(doc,hint,delta,S,{store:reader.store, defs, project:hint?.project}), {dirty} = edited, {boxes} = state;
      const touchedNets = new Set(state.pendingNets || []);
      if (dirty.size && S?.nets) for (const n of S.nets) if (n) touchedNets.add(n);
      let changedItems = edited.items;
      // The rule scopes (rules.js membership, through the summary): asked on every pass, so the table
      // follows each position the engine reads and an answer covers the edits since the pass before.
      // Only the scopes of the rules online DRC runs: net-wide rules stay in batch DRC.
      const kinds = types(doc), given = scopeRules(rules, state.compiled, doc), scope = S.scope(kinds, given);
      if (dirty.size) {
        if (state.plane.text() !== state.planeSig) return rebuild("negative plane state changed");
        // A scope that could not be compiled or measured leaves the check incomplete, which only a
        // whole-board pass reports: before this edit (the rule may read again now), or after it.
        const incomplete = () => rebuild("rule scope incomplete");
        if (state.compiled.diagnostics.length || state.issues) return incomplete();
        // An anchor, a named set or a signal path may put an object outside the edited copper's
        // neighbourhood in or out of a scope: the table names those objects, and they are re-checked
        // with the edited ones. Only an answer of all is a whole-board pass.
        if (scope.all) return rebuild("rule scopes: " + scope.why);
        const named = S.touched(kinds, given).filter(id => !dirty.has(id));
        if (named.length) {
          changedItems = new Map(changedItems);
          for (const id of named) {const item = state.order.get(id); if (item) {changedItems.set(id, item); dirty.add(id);}}
        }
        // The rules as they bind the board now: a scope prepared for an earlier position is not reused.
        if (!given.compiled) {
          const bound = S.compiled(given) ?? R().compiled(doc,{rules,defs,project:hint?.project,...(reader.store ? {store: reader.store} : null)});
          if (bound.diagnostics.length) return incomplete();
          state.compiled = bound;
        }
      }
      // (kept with the parts still pending, until the last part)
      const due = dueOf(dirty, S, changedItems, state.thermalDue ? {polygons: new Set(state.thermalDue.polygons), nets: new Set(state.thermalDue.nets)} : undefined);
      const regions = extentsOf(dirty,changedItems,delta,physical);
      if (!regions) return rebuild("geometry unavailable");
      const sidesOf = id => [S.objects?.get?.(id)?.was?.item, changedItems?.get?.(id) ?? state.order.get(id)];
      const flexNear = dirty.size && kinds.includes("flexRouting") ? W.flexBoxes(doc, defs, state.compiled) : null;
      if (flexNear) W.collectStackNets(regions, flexNear, sidesOf, stackNets);
      const coverlayDue = dirty.size && kinds.includes("flexBuild") && W.isCoverlayDue(doc, defs, state.compiled, regions, sidesOf);
      const pending = state.pending, tracked = known || !reader.own;
      // What the edits of the passes before made due for the types that read poured copper: extents by object.
      const owed = state.owed ? new Map(state.owed) : new Map();
      if (later) for (const [id, bs] of regions) owed.set(id, [...owed.get(id) ?? [], ...bs]);
      if (!dirty.size && !pending?.length && (later || !owed.size)) {
        if (copperChanged) state.violations = refreshCopper(state.violations, due);
        else if (!later && state.capped.has("polygonConnect")) state.violations = thermalChecks(state.violations, due);
        // A type a seed left short (a Manual DRC keeps fewer findings per rule) is checked whole now, as after an edit.
        if (state.capped.size) state.violations = boardWide(state.violations);
        Object.assign(state, deps, {docName: doc.name, pourMetaPrint: pourMetaPrint(doc), at, lib:defs, revision:geometry?.revision, floor:hint?.floor, ...(later ? {copper:state.copper} : {thermalDue:null})});
        if (copperChanged || rulesRun) state.issues = state.compiled.measurementIssues.size;
        advance(); keepScan();
        return {violations:state.violations, netWide:state.netWide || [], mode:rulesRun ? "rules" : copperChanged ? "copper" : "none", ms:now()-t0,
          dirty:0, tracked, ...(rulesRun ? {rules:rulesRun} : null)};
      }
      if (!tracked && dirty.size > Math.max(maxDirty, doc.items.length * .25)) return rebuild("large edit");
      // This edit's parts first, then those still pending from earlier ones (kept as they were split, so
      // each stays compact).
      const reach = reachOf(rules), parts = (!dirty.size ? [] : dirty.size > CHUNK ? partsOf(regions) : [[...regions].map(([id, bs]) => ({id, bs}))]).concat(pending || []);
      let violations = state.violations, checked = 0, k = 0;
      // The certificate store reads scopes through the rules as they bind the board now.
      if (state.certs && dirty.size && !state.certs.bind(state.compiled)) state.certs = null;
      // A Clearance rule past the limit is checked on the whole board below, not from the store.
      if (state.capped.has("clearance")) state.certs = null;
      // The checks of the objects near an edit: not the ones that read poured copper while it changed, and
      // not a type with a rule past the limit.
      // Short-Circuit from the whole board's connectivity when the caller has it (the editor's, through the
      // journal: what the edit changed), not from the objects near the edit, which see part of an island.
      const all = types(), whole = all.includes("short") ? hint?.connections ?? connections(doc, defs, hint) : null;
      const wideActive = W.activeHandlers(all, state.compiled);
      const rpvRefSig = W.rpvRefKey(doc, defs, state.compiled);
      if (rpvRefSig !== state.rpvRefSig) { state.rpvRefSig = rpvRefSig; state.capped.add(RPV); }
      // Polygon Connect is checked polygon by polygon below (thermalChecks); non-local rules delegate to WaffleDRCOnlineWide.
      const store = state.certs, near = all.filter(t => t !== "polygonConnect" && !W.isWideLocalExcluded(t, state.compiled) && !(copperChanged && readsPours.has(t)) && !state.capped.has(t) && !(whole && t === "short"));
      const local = later ? near.filter(t => !poured.has(t)) : near;
      const noClear = store ? local.filter(t => t !== "clearance") : local;
      if (store && dirty.size) store.update(dirty, changedItems);
      const pairNeed = !!store && !!R().pairClearance(state.compiled, doc);
      const time = typeof opts?.timeRemaining === "function" ? opts.timeRemaining : null;
      // A part of the edited objects ({id, bs}), with what lies near it.
      const around = (list, moved) => {
        const part = new Set(list.map(e => e.id)), nearBoxes = regionBoxes(list.flatMap(e => e.bs));
        let items = pick(doc, boxes, nearBoxes.map(b => C.grow(b, 2 * reach)), moved, state.order);
        // Authored checks (for example component height) also have subjects that
        // emit no physical geometry. Include them by id with no spatial neighbours.
        if ([...part].some(id => boxes.has(id) && !boxes.get(id))) items = state.order.pick(new Set([...items.map(i => i.id), ...part]));
        return {doc, defs, rules, compiled: state.compiled, project: hint?.project, nearBoxes, partIds: part, items, stackKeys: state.stackKeys, limit: LIMIT,
          listed: violations, withThose: (ids, marks) => state.order.pick(queryBoxes(doc, boxes, marks, moved, null, null, null, ids))};
      };
      for (; k < parts.length; k++) {
        const tp = now();
        if (k && time && time() < 2 * partMs) break;
        const at = around(parts[k], k ? unchanged : dirty), {partIds: part, items} = at;
        // With the store, Clearance runs here only for what the store does not cover (keep-outs, teardrops, copper across a hole, a pair no Clearance rule governs).
        const skip = !!store && !items.some(i => isKeepout(i) || i.kind === "graphic" && i.teardrop === true || mayBore(i, defs, doc) || pairNeed && i.kind === "track" && state.compiled.pairOfNet.has(i.net)) &&
          !violations.some(v => v.type === "clearance" && !CERTS().isPair(v) && (part.has(v.id) || part.has(v.otherId)));
        const features = editFeatures(doc, defs, part, id => {
          const o = S.objects?.get?.(id);
          if (o) return [o.was?.item ?? null, o.now?.item ?? null];
          const item = changedItems?.get?.(id);
          return item ? [item] : null;
        });
        const ev = evaluateLocalRegion({...at, runTypes: skip ? noClear : local, hasDeletion: [...part].some(id => !changedItems?.get?.(id)), features});
        // A scope that lacked a measurement here leaves the check incomplete.
        if (state.compiled.measurementIssues.size) return rebuild("rule scope incomplete");
        const {touches, runSet, fresh} = ev;
        const dropIdx = [];
        for (let i = 0; i < violations.length; i++) {
          const v = violations[i];
          if (touches(v) && runSet.has(v.type) && !(copperChanged && readsPours.has(v.type)) &&
              !(skip && v.type === "clearance") && !pairWideFinding(v) && !stackFinding(v) && !coverlayFinding(v)) dropIdx.push(i);
        }
        if (dropIdx.length || fresh.length) {
          const nextV = new Array(violations.length - dropIdx.length + fresh.length);
          let w = 0, d = 0, nextDrop = dropIdx.length ? dropIdx[0] : -1;
          for (let i = 0; i < violations.length; i++) {
            if (i === nextDrop) { nextDrop = ++d < dropIdx.length ? dropIdx[d] : -1; continue; }
            nextV[w++] = violations[i];
          }
          for (let i = 0; i < fresh.length; i++) nextV[w++] = fresh[i];
          violations = nextV;
        }
        checked += ev.checked;
        partMs = Math.max(partMs * .5, now() - tp);
      }
      if (store && all.includes("clearance")) {
        // Copper Clearance from the store: the results of the changed objects' pairs (all of them when net
        // ties changed); everything else the store holds is unchanged.
        const isPair = CERTS().isPair, mine = dirty.size ? store.violationsFor(dirty) : [];
        violations = mine ? violations.filter(v => !isPair(v) || !dirty.has(v.id) && !dirty.has(v.otherId)).concat(mine)
          : violations.filter(v => !isPair(v)).concat(store.violations());
      }
      const left = k < parts.length ? parts.slice(k) : null;
      // The types that read poured copper, near the edits they waited for, where the copper did not have them run on the
      // whole board. (Any kind of object may have been there, and may be gone.)
      const waited = !later && !left && owed.size ? near.filter(t => poured.has(t)) : [];
      if (waited.length) for (const list of partsOf(owed)) {
        const ev = evaluateLocalRegion({...around(list, unchanged), runTypes: waited, hasDeletion: true});
        if (state.compiled.measurementIssues.size) return rebuild("rule scope incomplete");
        violations = violations.filter(v => !ev.touches(v) || !ev.runSet.has(v.type) || pairWideFinding(v)).concat(ev.fresh);
      }
      // Those that wait keep their findings, but not of an object that is gone.
      if (later) { const gone = id => dirty.has(id) && !changedItems.get(id); violations = violations.filter(v => !poured.has(v.type) || !gone(v.id) && !gone(v.otherId)); }
      let conn = null;
      if (whole) {
        conn = typeof whole === "function" ? whole() : whole;
        violations = violations.filter(v => v.type !== "short").concat(R().shortFindings(doc, defs, rules, conn, {compiled: state.compiled, project: hint?.project, limit: LIMIT}));
      }
      if (!left && !later) violations = copperChanged ? refreshCopper(violations, due) : thermalChecks(violations, due);
      if (all.includes(PAIRS) && !state.capped.has(PAIRS) && !(later && poured.has(PAIRS))) {
        const pr = W.updatePairWide({doc, defs, rules, compiled: state.compiled, project: hint?.project, violations, pairsState: state.pairs, dirty: new Set([...dirty, ...later ? [] : owed.keys()]), summaryIds: S.ids, order: state.order, limit: LIMIT});
        state.pairs = pr.pairs; violations = pr.violations;
      }
      const wideDue = wideActive.length ? W.collectDue(doc, defs, [...regions].map(([id, bs]) => [id, bs, sidesOf(id)]), wideActive, state.wideDue) : null;
      if (!left && wideActive.length) {
        const wide = W.runChecks({doc, defs, rules, compiled: state.compiled, project: hint?.project, active: wideActive, due: wideDue, capped: state.capped, later, owed,
          getNetIndex: () => state.netIndex ?? R().itemNetIndex(doc), live: i => state.order.get(i.id), liveById: id => state.order.get(id), box: i => boxes.get(i.id),
          near: (qs, ids) => state.order.pick(queryBoxes(doc, boxes, qs, unchanged, null, null, null, ids)), pickIds: ids => state.order.pick(ids),
          netOf: id => state.order.get(id)?.net ?? prevNetDiff?.byId?.get(id), limit: LIMIT});
        if (wide.ran) violations = violations.filter(v => !wide.touches(v)).concat(wide.fresh);
      }
      if (!left && stackNets.size && !state.capped.has("flexRouting")) violations = W.updateStackWide({doc, defs, rules, compiled: state.compiled, project: hint?.project, violations, nets: stackNets,
        netIdx: state.netIndex ?? R().itemNetIndex(doc), live: i => state.order.get(i.id), box: i => boxes.get(i.id), near: (qs, ids) => state.order.pick(queryBoxes(doc, boxes, qs, unchanged, null, null, null, ids)), limit: LIMIT});
      if (coverlayDue && !state.capped.has("flexBuild")) violations = violations.filter(v => !coverlayFinding(v)).concat(W.coverlayLeft({doc, defs, rules, compiled: state.compiled, project: hint?.project, limit: LIMIT}));
      if (!left) violations = boardWide(violations);
      let netWide = state.netWide || [], checkedNets = null;
      if (!left && hint?.netWide !== false && touchedNets.size) {
        const nwTypes = activeNetScoped(doc).filter(t => state.compiled.byType[t]?.length > 0);
        if (nwTypes.length) {
          const netIdx = state.netIndex ??= R().itemNetIndex?.(doc, state.order) ?? null;
          const {checkedNets: expanded, evalNets} = R().expandNetClosure
            ? R().expandNetClosure(doc, defs, state.compiled, touchedNets, {project: hint?.project, netIndex: netIdx, withRefs: true})
            : {checkedNets: touchedNets, evalNets: touchedNets};
          checkedNets = [...expanded];
          const nwConn = conn || (hint?.connections && typeof hint.connections !== "function" ? hint.connections : null);
          const leafUpdated = nwTypes.length === 1 && nwTypes[0] === "unrouted" && !nwConn
            ? tryLeafUnrouted({doc, defs, rules, state, S, dirty, regions, expanded, netWide, hint, spatial: spatialFor(state.boxes, unchanged), runDrc, limit: LIMIT}) : null;
          if (leafUpdated) {
            netWide = leafUpdated;
          } else {
            state.unroutedTrees?.clear();
            const nwDoc = R().netSubDocument ? R().netSubDocument(doc, defs, evalNets, {keepUnassigned: nwTypes.includes("unrouted"), netIndex: netIdx}) : {...doc};
            const nw = runDrc(nwDoc, defs, rules, state.compiled, hint?.project, nwTypes, {
              scopeDoc: doc, netFilter: expanded, expandNets: false, netIndex: netIdx, scopes: false, ...(nwConn ? {connections: nwConn} : null)
            });
            const prevNetIndex = prevNetDiff && netIdx ? {
              byId: {get: id => prevNetDiff.byId.has(id) ? prevNetDiff.byId.get(id) : netIdx.byId.get(id)},
              partPinNet: {get: k => prevNetDiff.partPinNet.has(k) ? prevNetDiff.partPinNet.get(k) : netIdx.partPinNet.get(k)}
            } : netIdx;
            netWide = spliceNetWide(doc, netWide, nw.violations, expanded, null, prevNetIndex, state.compiled, hint?.project);
          }
        }
      }
      state = {...state, ...deps, docName: doc.name, pourMetaPrint: pourMetaPrint(doc), rulesSig, rulesObj:rules, lib:defs, violations, netWide, pendingPrevNet: left ? prevNetDiff : null, pendingNets: left ? touchedNets : null, thermalDue: left || later ? due : null, owed: left || later ? owed : null, stackDue: left ? stackNets : null, wideDue: W.carryDue(wideDue, !!left, later), at, issues:state.compiled.measurementIssues.size,
        copper:left || later ? state.copper : deps.copper, pending:left, certs:store, revision:geometry?.revision, floor:hint?.floor};
      advance(); keepScan();
      const ms = now() - t0;
      return {violations, netWide, ...(checkedNets ? {checkedNets} : null), mode:left ? "partial" : "incremental", ms, dirty:parts.reduce((n, p) => n + p.length, 0),
        checked, layers:(delta?.items ?? delta)?.layers, overBudget:ms > budget, tracked, ...(left ? {pending:parts.length-k} : null)};
    }
    // Project the batch findings into online marker types, and seed the live engine when needed.
    // batchOptions.reader (else .journal): the journal the engine reads later edits from (as update's hint).
    function seed(doc, defs, rules, violations, at, outer, library, pours, project, batchOptions, geometry, floor) {
      const keep = new Set(types(doc)), local = violations.filter(v => keep.has(v.type) && !v.poured);
      const nwKeep = new Set(netScoped()), netWide = violations.filter(v => nwKeep.has(v.type));
      // A batch can omit online-only checks. The next online pass must check the whole board.
      if (batchOptions?.seedOnline === false || geometry === null || [...keep].some(t => !R().checkSelected(doc, t, batchOptions))) { state = null; return local; }
      const deps = dependencies(doc, defs, rules, {outer, library, pours, project});
      // An engine that already follows this board at this journal position holds its item extents, and
      // the spatial index over them: a Manual DRC of a checked board keeps both instead of resolving
      // every object again.
      const held = state && !geometry && batchOptions?.ordered && state.doc === doc && state.boxes && !state.reader.own && !state.revision &&
        at != null && state.at === at && state.floor === floor && state.geometry === deps.geometry && state.defs === deps.defs && !state.pending?.length ? state.boxes : null;
      const index = held ? {boxes: held} : indexBoard(doc, boundsOf(doc, defs, project, geometry, null)), rulesSig = JSON.stringify(rules);
      const {reader, compiled} = started(doc, defs, rules, project, storeOf(batchOptions), outsideKey(rulesSig, deps), batchOptions?.compiled);
      // A batch keeps fewer findings per rule (batchOptions.limit, 2,000 by default) and says how many each
      // rule found (batchOptions.summary): a type cut short there is checked whole at the next pass.
      // (The compile may be one another check already ran, with its own measurement issues: the seed
      // counts none, and the next pass reads them from its own run.)
      const order = globalThis.WaffleSpatial.boardOrder(doc);
      const nwTypes = activeNetScoped(doc).filter(t => compiled.byType[t]?.length > 0);
      const needNetIndex = nwTypes.length > 0 || WaffleCopper.regions(doc).some(r => r.polygon != null);
      initState(doc, defs, rules, rulesSig, deps, {
        compiled, reader, order, ...layersOf(doc, defs), issues: 0, ...index, violations: local, netWide, netIndex: needNetIndex ? (R().itemNetIndex?.(doc, order) ?? null) : null,
        reads: R().outsideReads?.(doc, project) ?? null, at, revision: geometry?.revision, floor, print: outerPrint(doc, project),
        pourMetaPrint: pourMetaPrint(doc), defsPrint: library == null ? defsPrint(defs) : null,
        capped: overCap(batchOptions?.summary, doc, Math.min(LIMIT, batchOptions?.limit ?? 2000)), pairs: W.pairTracks(doc, compiled)
      });
      keepScan();
      return state.violations;
    }
    // The certificate store: wanted once a board is checked (idle work, buildStore), not for rule sets
    // it does not cover (clearance matrix hole cells) or a board where it disagreed with the check. A built one is
    // wanted again when the pairs its edits let go are to be swept, which waits for the same idle time.
    function wantsStore() {
      if (state?.certs) return state.certs.sweepDue();
      return !!state && state.noCerts !== state.rulesSig && !!CERTS() && !!R()?.kit && !state.pending?.length && types().includes("clearance");
    }
    // Builds the store in steps (an iterator; each next() one step of drc-certs.js building()). It is
    // dropped when the board, its rules or the engine's state changed meanwhile (stamp(): the board's
    // journal version), and kept only when it gives exactly the copper Clearance results the engine
    // holds (a full check's; with a limit, a rule's results past it are not kept there, and the store is not kept).
    function* buildStore(stamp) {
      const st = state, sig = st?.rulesSig, v0 = stamp?.();
      if (!wantsStore()) return null;
      if (st.certs) {yield* st.certs.sweep(); return st.certs;}
      const C = CERTS(), gone = () => state !== st || st.rulesSig !== sig || JSON.stringify(st.rulesObj) !== sig || (stamp && stamp() !== v0);
      if (!C.supports(st.doc, st.rulesObj, st.project, st.lib)) { st.noCerts = sig; return null; }
      const it = C.building(st.doc, st.lib, st.rulesObj, {project: st.project, features, stackKeys: st.stackKeys, order: st.order});
      let store = null, r;
      for (; !(r = it.next()).done;) { yield; if (gone()) { r.value?.release?.(); return null; } }
      store = r.value; yield;
      if (gone()) { store?.release?.(); return null; }
      const key = v => v.id + "|" + v.otherId + "|" + v.ruleId + "|" + v.title + "|" + v.actual + "|" + v.required;
      const mine = store.violations().map(key).sort();
      const held = [];
      for (let i = 0; i < st.violations.length; i++) { const v = st.violations[i]; if (C.isPair(v)) held.push(key(v)); }
      held.sort();
      store.clearCache?.();
      if (mine.length !== held.length || mine.some((x, k) => x !== held[k])) { store.release?.(); st.noCerts = sig; return null; }
      return st.certs = store;
    }
    const preview = (doc, defs, rules, dragInfo, pvOpts = {}) => evaluatePreview(doc, defs, rules, dragInfo, {
      ...(state?.doc === doc ? {baseViolations: state.violations, boxes: state.boxes, order: state.order, compiled: state.compiled, capped: state.capped, pairTracks: state.pairs, netIndex: state.netIndex, project: state.project, stackKeys: state.stackKeys} : null),
      ...pvOpts
    });
    function checkNets(doc, defs, rules, nets, nwOpts = {}) {
      const targetNets = typeof nets === "string" ? [nets] : [...(nets || [])].filter(Boolean), sameDoc = state?.doc === doc;
      const project = nwOpts.project ?? (sameDoc ? state.project : null), compiled = nwOpts.compiled ?? (sameDoc ? state.compiled : null);
      const netIdx = nwOpts.netIndex ?? (sameDoc ? (state.netIndex ??= R().itemNetIndex?.(doc, state.order) ?? null) : null);
      const callOpts = {...nwOpts, project, ...(compiled ? {compiled} : null), ...(netIdx ? {netIndex: netIdx} : null)};
      const r = globalThis.WaffleDRC?.checkNets ? globalThis.WaffleDRC.checkNets(doc, defs, rules, targetNets, callOpts) : R().checkBoard(doc, defs, rules, {...callOpts, netFilter: targetNets, scopes: false});
      if (sameDoc && nwOpts.updateNetWide !== false && r.checkedNets?.length) {
        const updatedTypes = new Set((nwOpts.types || netScoped()).filter(t => netWideSet().has(t) && (unrouted || t !== "unrouted")));
        if (updatedTypes.size) { state.unroutedTrees?.clear(); state.netWide = spliceNetWide(doc, state.netWide, r.violations, new Set(r.checkedNets), updatedTypes, netIdx, compiled, project); }
      }
      return {...r, ...(sameDoc ? {netWide: state.netWide || []} : null)};
    }
    return {update, updateSteps, seed, seeded:()=>state !== null, readsLength:()=>state?.compiled?.dependencies.has("field:length"), reset() {const old = state; state = null; releaseState(old);},
      violations:() => state?.violations || [], netWide:() => state?.netWide || [], preview, checkNets,
      // The types whose findings depend on the poured copper, by the rules of the last pass.
      poured:() => state ? [...pouredTypes(state.rulesObj, types()).keys()] : [],
      // The objects the edits took away since the last pass that read it.
      gone:() => [...state?.owed?.keys() ?? []].filter(id => !state.order.has(id)),
      types, at:() => state?.at, pending:() => (state?.pending || []).reduce((n, p) => n + p.length, 0),
      wantsStore, buildStore, store:() => state?.certs || null,
      // The board's objects at journal position seq (WaffleSpatial.boardObjects) and its copper layers, for the pour checker's and the extras' run at it.
      board:(doc, seq) => state?.doc === doc && state.boxes && seq != null && state.at === seq ?
        {...globalThis.WaffleSpatial.boardObjects(state.order, state.boxes, spatialFor(state.boxes, unchanged)), ...state.stackKeys} : null,
      // What the engine keeps of the board, for a test to compare with a fresh engine's: each object's extent.
      extents:() => state?.boxes || null};
  }

  // Non-mutating, budget-bounded incremental preview for tentatively moved PCB items during a drag.
  // Never mutates any committed online engine state, journal cursor, spatial index, or `doc`.
  const PREVIEW_MAX_ITEMS = 64;
  const PREVIEW_DEFAULT_BUDGET_MS = 20;
  function addLandBox(b, g, frame) {
    if (!g) return b;
    const A = globalThis.Waffle;
    const fx = (Number.isFinite(g.x) ? g.x : frame.x) + (Array.isArray(g.offset) ? (+g.offset[0] || 0) : (+g.offset?.x || 0));
    const fy = (Number.isFinite(g.y) ? g.y : frame.y) + (Array.isArray(g.offset) ? (+g.offset[1] || 0) : (+g.offset?.y || 0));
    const f = {x: fx, y: fy, angle: Number.isFinite(g.angle) ? g.angle : (frame.angle || 0)};
    if (Array.isArray(g.poly) && g.poly.length) {
      return C.union(b, polyBounds(A?.world ? g.poly.map(q => A.world(q, f)) : g.poly.map(q => [fx + q[0], fy + q[1]])));
    }
    const w = +g.w || +g.diameter || 0, h = +g.h || +g.diameter || 0;
    if (!(w > 0 || h > 0)) return b;
    const hw = (w || h) / 2, hh = (h || w) / 2;
    return C.union(b, A?.world && f.angle
      ? polyBounds([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(q => A.world(q, f)))
      : [fx - hw, fy - hh, fx + hw, fy + hh]);
  }
  const tentativeItemBox = (doc, defs, item) => opened(tentativeDrawnBox(doc, defs, item), item, doc, defs);
  function tentativeDrawnBox(doc, defs, item) {
    if (!item) return null;
    if (item.kind === "label" && globalThis.WafflePCBText?.hitBox) {
      try { const hb = globalThis.WafflePCBText.hitBox(item); if (hb?.length === 4 && hb.every(Number.isFinite)) return hb; } catch {}
    }
    let b = C?.itemBox?.(doc, defs, item) ?? null;
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) {
      const addDisc = r => { if (r > 0) b = C.union(b, [item.x - r, item.y - r, item.x + r, item.y + r]); };
      if (!b) addDisc(Math.max(item.w || 0, item.h || 0, item.diameter || 0, item.drill || 0) / 2);
      if (item.kind === "pad" || item.kind === "via") {
        const A = globalThis.Waffle, L = globalThis.WaffleResolvedLand;
        if (item.drill > 0 && item.slotLength > item.drill) {
          const core = A?.drillCore ? polyBounds(A.drillCore(item, [item.x, item.y], item.angle || 0)) : null;
          if (core) b = C.union(b, C.grow(core, item.drill / 2)); else addDisc(item.slotLength / 2);
        } else addDisc(Math.max(item.drill || 0, item.slotLength || 0) / 2);
        if (item.backdrill) {
          let bd = item.drill > 0 ? item.drill + 0.2 : 0;
          if (Array.isArray(item.backdrill)) for (const e of item.backdrill) bd = Math.max(bd, +e?.diameter || 0);
          else if (typeof item.backdrill === "object") bd = Math.max(bd, +item.backdrill.diameter || 0, +item.backdrill.top?.diameter || 0, +item.backdrill.bottom?.diameter || 0);
          addDisc(bd / 2);
        }
        if (item.poly) { const nom = L?.geometry?.(item); b = addLandBox(b, nom?.poly ? nom : item, item); }
        if (item.padStack && typeof item.padStack === "object") {
          for (const [layer, row] of Object.entries(item.padStack)) {
            if (!row || typeof row !== "object") continue;
            const g = L?.geometry?.(item, layer);
            b = addLandBox(g ? addLandBox(b, g, item) : b, row, item);
          }
        }
      }
    }
    if (!b) return null;
    const pad = (item.kind === "track" || Array.isArray(item.points)) && Number.isFinite(item.width) && item.width > 0 ? item.width / 2 : 0;
    return pad > 0 ? C.grow(b, pad) : b;
  }
  function previewTentative(doc, defs, rules, changedIds, opts = {}) {
    const t0 = now();
    const skip = reason => ({violations: [], skipped: true, reason, ms: now() - t0, checkedIds: [], partial: false});
    const empty = (checkedIds, partial = false) => ({violations: [], ms: now() - t0, checkedIds, partial});
    const maxItems = Number.isFinite(opts?.maxItems) && opts.maxItems > 0 ? opts.maxItems : PREVIEW_MAX_ITEMS;
    const budgetMs = Number.isFinite(opts?.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : PREVIEW_DEFAULT_BUDGET_MS;
    if (!doc || doc.kind !== "pcb" || !Array.isArray(doc.items)) return skip("not-pcb");
    const rulesApi = R();
    if (!rulesApi?.drc) return skip("no-rules");
    const changedSet = new Set();
    if (changedIds?.[Symbol.iterator]) for (const id of changedIds) {
      if (id == null) continue;
      changedSet.add(id);
      if (changedSet.size > maxItems) return skip("too-many");
    }
    if (!changedSet.size) return skip("empty");
    // opts.next ({rows, removed}): the board to check has these rows for its own objects, and not the removed ones. `doc` stays
    // the board itself, by which the rules find the objects their scopes name.
    const rows = new Map(opts?.next?.rows.map(i => [i.id, i])), gone = new Set(opts?.next?.removed);
    const itemAt = i => { const it = doc.items[i]; return !it || gone.has(it.id) ? null : rows.get(it.id) ?? it; };
    if (budgetMs <= 0) return empty([...changedSet], true);
    const project = opts?.project, sourceRules = rulesApi.stored?.(doc, project);
    const rawRules = rules?.set && rules?.byType ? rules.set : (rules ?? sourceRules ?? rulesApi.defaults());
    // The poured copper is as it was before the drag. A type that measures it with other objects is left out; one that
    // reads only which layers have some is given it; the others get a board without it.
    const readsPours = pouredTypes({list: Object.keys(rulesApi.types).map(type => ({type}))}), onLayers = t => readsPours.get(t) === "layers";
    let candidateTypes = localTypes(doc).filter(t => !["board", "features"].includes(readsPours.get(t)));
    if (!candidateTypes.length) return empty([...changedSet]);
    const reach = reachOf(rawRules);

    // Locate changed items and build their expanded spatial search boxes without mutating `doc`.
    const changedBoxes = [], foundChangedIds = [];
    let hasChangedVia = false;
    for (let i = 0; i < doc.items.length; i++) {
      const it = itemAt(i); if (!it || !changedSet.has(it.id)) continue;
      foundChangedIds.push(it.id); hasChangedVia ||= it.kind === "via";
      const b = tentativeItemBox(doc, defs, it); if (b) changedBoxes.push(b);
      if (foundChangedIds.length === changedSet.size) break;
    }
    if (!foundChangedIds.length) return empty([]);
    const rpvGrow = W.rpvGrowForRules(rawRules, candidateTypes, hasChangedVia);
    const searchBoxes = (changedBoxes.length > 16 ? [changedBoxes.reduce((u, b) => C.union(u, b), null)] : changedBoxes).map(b => C.grow(b, Math.max(reach, rpvGrow)));
    const unionSearch = searchBoxes.reduce((u, b) => C.union(u, b), null);
    const [ux0, uy0, ux1, uy1] = unionSearch || [0, 0, 0, 0];

    // Collect only changed items + nearby spatial neighbors in document order.
    const subItems = [], itemById = new Map();
    for (let i = 0; i < doc.items.length; i++) {
      if ((i & 255) === 255 && now() - t0 > budgetMs) return empty(foundChangedIds, true);
      const it = itemAt(i);
      if (!it) continue;
      if (changedSet.has(it.id)) { subItems.push(it); itemById.set(it.id, it); continue; }
      if (!unionSearch) continue;
      // Fast conservative quick-reject for simple pads/vias/2-point tracks before full itemBox.
      if ((it.kind === "via" || it.kind === "pad") && !it.offset && !it.holeOffset && !it.padStack && !it.poly && !it.slotLength && !it.backdrill && Number.isFinite(it.x) && Number.isFinite(it.y)) {
        const r = Math.max(((it.w || it.diameter || 0) + (it.h || it.diameter || 0)) * 0.5, (it.drill || 0) * 0.5) + ownOpening(it, doc, defs);
        if (it.x + r < ux0 || it.x - r > ux1 || it.y + r < uy0 || it.y - r > uy1) continue;
      } else if (it.kind === "track" && !it.dimension && !it.arc && Array.isArray(it.points) && it.points.length === 2) {
        const [p0, p1] = it.points, hw = Number.isFinite(it.width) && it.width > 0 ? it.width * 0.5 : 0;
        if (p0 && p1 && Number.isFinite(p0[0]) && Number.isFinite(p0[1]) && Number.isFinite(p1[0]) && Number.isFinite(p1[1]) &&
            (Math.max(p0[0], p1[0]) + hw < ux0 || Math.min(p0[0], p1[0]) - hw > ux1 || Math.max(p0[1], p1[1]) + hw < uy0 || Math.min(p0[1], p1[1]) - hw > uy1)) continue;
      }
      const b = tentativeItemBox(doc, defs, it);
      if (!b || !C.overlaps(b, unionSearch)) continue;
      if (searchBoxes.length === 1 || searchBoxes.some(q => C.overlaps(b, q))) { subItems.push(it); itemById.set(it.id, it); }
    }
    if (now() - t0 > budgetMs) return empty(foundChangedIds, true);
    candidateTypes = filterTypesByKinds(candidateTypes, subItems);
    if (!candidateTypes.length) return empty(foundChangedIds);

    // Prioritize clearance & short first so tight budgets still report the most urgent conflicts.
    const priorityRank = t => t === "clearance" ? 0 : t === "short" ? 1 : 2;
    const orderedTypes = candidateTypes.slice().sort((a, b) => priorityRank(a) - priorityRank(b));

    // Compile rules fresh via kit.compile so we NEVER share or mutate the committed compiledAt cache.
    const compiled = rulesApi.kit?.compile
      ? rulesApi.kit.compile((rulesApi.migrate || rulesApi.kit.migrate)(rawRules), {doc, defs, project, explicit: rawRules !== sourceRules})
      : rulesApi.compiled(doc, {rules: rawRules, defs, project});
    if (now() - t0 > budgetMs) return empty(foundChangedIds, true);
    const near = WaffleCopper.part(doc, subItems), sub = doc.pcbDrawing?.pours?.length ? {...near, pcbDrawing: {...doc.pcbDrawing, pours: []}} : near;
    const silk = orderedTypes.some(type => rulesApi.RULE_READS?.[type]?.includes("silk") ?? true);
    const geo = rulesApi.kit?.extract ? rulesApi.kit.extract(sub, defs, {project, stackKeys: lazyStack(doc, defs), ...(orderedTypes.includes("sameNetClearance") && {padSlots: true}), ...(!silk && {silk: false})}) : undefined;
    const inSearch = p => !!p && searchBoxes.some(b => C.inside(p, b));
    const unit = opts?.unit || "mm", limit = Number.isFinite(opts?.limit) && opts.limit > 0 ? opts.limit : 64;

    const violations = [];
    let partial = false;
    for (const type of orderedTypes) {
      if (now() - t0 > budgetMs) { partial = true; break; }
      if (compiled.byType && !compiled.byType[type]?.length) continue;
      const r = rulesApi.drc(onLayers(type) ? near : sub, defs, rawRules, {
        compiled, scopeDoc: doc, project, types: [type], checkMode: "online", limit, ...(geo ? {geo} : null)
      });
      for (const v of r.violations || []) {
        if (!v || pairWideFinding(v)) continue;
        if (!changedSet.has(v.id) && !changedSet.has(v.otherId) &&
            !(v.id == null && v.otherId == null && (inSearch(v.at) || inSearch(v.otherAt)))) continue;
        const at = v.at || v.otherAt || null;
        const items = v.id != null ? (v.otherId != null && v.otherId !== v.id ? [v.id, v.otherId] : [v.id]) : (v.otherId != null ? [v.otherId] : []);
        let message;
        try { message = globalThis.WaffleDRC?.message ? globalThis.WaffleDRC.message(v, unit) : (v.title || v.detail || v.type); }
        catch { message = v.title || v.detail || v.type; }
        violations.push({
          ...v, message, x: at ? at[0] : null, y: at ? at[1] : null,
          layer: v.layer ?? itemById.get(v.id)?.layer ?? itemById.get(v.otherId)?.layer ?? null,
          items, severity: v.warning || v.type === "unrouted" ? "warning" : "error", tentative: true
        });
      }
    }
    return {violations, ms: now() - t0, checkedIds: foundChangedIds, partial};
  }

  // The pour checker reads the journal (the change journal, or a worker's mirror) from its own position:
  // other requests can advance the board in between two clearance checks.
  // order: the online engine's board order at this version, when it has it (engine.order).
  function pourSteps(session, doc, defs, rules, project, version, journal, features = null, board = null) {
    const types = R().pourChecks(doc,onlineMode);
    if (!session) return WaffleDRCPours.steps(doc,defs,rules,{project,types});
    return session.steps(doc,defs,rules,{project,types,seq:version?.seq,journal,features,board,
      key:version ? version.floor + "/" + version.library + "/" + outerPrint(doc,project) : null});
  }
  return {create:online,preview:evaluatePreview,previewTentative,PREVIEW_MAX_ITEMS,extent:itemExtent,signature,snapshots,reachOf,pick,pourSteps,get NET_WIDE() { return netWideSet(); },spliceNetWide,dragItems,dragOverlay,toIdSet,isPourFinding,planeState,planeKeeper};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleDRCOnline;
