"use strict";
// Incremental PCB rules shared by the worker and standalone callers.
globalThis.WaffleDRCOnline = (() => {
  const C = globalThis.WaffleNavCommon;
  const R = () => globalThis.WaffleRules;
  const onlineMode = {checkMode:"online"};
  // Net-wide checks stay in batch DRC; unrouted connections show as ratsnest, not markers.
  const FALLBACK_NET_WIDE = new Set(["unrouted", "modifiedPolygon", "length", "matchedLengths", "delay", "matchedDelays", "componentClearance"]);
  const NET_WIDE = R()?.NET_WIDE || FALLBACK_NET_WIDE;
  // Checks that read poured copper (pcbDrawing.pours): a refill re-runs only these. Creepage Distance
  // (creepage.js regionFeatures) measures poured regions too, so a pour that refills closer to a mains net
  // shows its marker without another edit.
  const COPPER_TYPES = new Set(["polygonConnect", "returnPath", "creepage"]);
  // ------------------------------------------------------------------ online engine
  // Standalone object signature includes every authored field read by rule scopes.
  function signature(i) {return JSON.stringify(i) ?? "";}
  function reachOf(rules) {
    let gap = 0, maskExpansion = 0;
    const silk = rules?.list?.some(r => r.type === "silkToMask" && r.enabled !== false);
    for (const r of rules?.list || []) if (r.enabled !== false) {
      for (const k of ["gap", "clearance", "distance"]) if (Number.isFinite(r[k])) gap = Math.max(gap, r[k]);
      if (r.type === "solderMaskSliver" && Number.isFinite(r.min)) gap = Math.max(gap, r.min);
      if (silk && r.type === "solderMask" && Number.isFinite(r.expansion)) maskExpansion = Math.max(maskExpansion, r.expansion);
      // Clearance object-kind matrix cells (rules.js) can exceed the rule's own gap.
      if (r.objects && typeof r.objects === "object") for (const v of Object.values(r.objects)) if (Number.isFinite(v)) gap = Math.max(gap, v);
      // Creepage Distance (creepage.js): the largest distance its voltages ask.
      if (r.type === "creepage") gap = Math.max(gap, globalThis.WaffleCreepage?.reach?.(r) || 0);
    }
    return Math.max(gap, .25) + Math.max(.5, maskExpansion);
  }
  function dependencies(doc, defs, rules, hint) {
    // The undo journal tracks edits outside items. Headless callers without a journal can
    // change the outline, stackup or a footprint in place, so compare their content instead.
    const geometry = hint?.outer ?? JSON.stringify([doc.outline, doc.boardShape, doc.stackup, doc.layerNames, doc.thickness, doc.layers,
      doc.origin, doc.rooms, doc.hdi, doc.viaTemplates, doc.netClasses, doc.componentClasses, doc.sourceRules, doc.ruleCheckSelection,
      doc.pcbDrawing?.annotations, doc.pcbDrawing?.letterSets, hint?.project?.parameters,
      [...(defs?.values?.() || [])].map(def => [def.id, def.footprint])]);
    const polygons = globalThis.WafflePolygonPour, paths = globalThis.WaffleReturnPath, creepage = globalThis.WaffleCreepage;
    // Clearance reads poured copper too: copper under a keep-out (pcb-draw.js keepoutViolations).
    const keepouts = globalThis.WafflePCBDraw?.keepoutViolations;
    const readsCopper = rules?.list?.some(r => r.enabled !== false &&
      ((polygons && r.type === "polygonConnect") || (paths && r.type === "returnPath") || (creepage && r.type === "creepage") ||
        (keepouts && r.type === "clearance")));
    const copper = readsCopper ? (hint?.pours ?? JSON.stringify(doc.pcbDrawing?.pours)) : undefined;
    return {doc, project:hint?.project, defs:hint?.library ?? defs, geometry, copper, polygons, paths};
  }
  // What DRC reads outside the items and the rules: the board's own fields (outline, stackup, rooms …) and
  // the project's signal model, classes and variants. The journal's outer revision moves with any project
  // edit, a rule edit too; a rule edit that leaves this unchanged keeps the online state (rulesChange).
  const PROJECT_DRC = ["signals", "classes", "viaTemplates", "multichannel", "variants", "activeVariant", "variantApplied", "assignments", "units", "layoutBlocks", "ruleSets", "parameters"];
  function outerPrint(doc, project) {
    const p = {};
    if (project) for (const k of PROJECT_DRC) if (project[k] !== undefined) p[k] = project[k];
    return JSON.stringify([doc.outline, doc.boardShape, doc.stackup, doc.layerNames, doc.thickness, doc.layers, doc.origin, doc.rooms, doc.hdi, doc.viaTemplates, doc.netClasses,
      doc.componentClasses, doc.sourceRules, doc.ruleCheckSelection, doc.pcbDrawing?.annotations, doc.pcbDrawing?.letterSets, p]); // the board fields dependencies() signs without a journal

  }
  // Each board index follows its item bounds. Return candidates in document order for rule tie breaks.
  const spatialPicks = new WeakMap(), unchanged = new Set();
  function pick(doc, boxes, regions, dirty) {
    const spatial = globalThis.WaffleSpatial;
    if (!spatial) return doc.items.filter(i => regions.some(q => C.overlaps(boxes.get(i.id),q)));
    let index = spatialPicks.get(boxes);
    if (!index || !dirty) {
      index = spatial.create([...boxes.keys()],id => boxes.get(id),2);
      spatialPicks.set(boxes,index);
    } else for (const id of dirty) {
      index.remove(id);
      if (boxes.has(id)) index.insert(id,0);
    }
    const ids = new Set(regions.flatMap(q => index.query(q)));
    return doc.items.filter(i => ids.has(i.id));
  }
  // A pour polygon resolves no geometry rows of its own (its copper belongs to the board), so it is
  // found by the extent of its poured regions: a keep-out moved over the copper picks the polygon.
  function pouredExtents(doc) {
    const out = new Map();
    for (const {polygon, bounds:b} of doc.pcbDrawing?.pours || []) {
      if (!polygon || !Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)) continue;
      const u = out.get(polygon);
      out.set(polygon, u ? [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])] : b.slice());
    }
    return out;
  }
  // Board-wide negative-Plane summary: detects when a Plane layer flips between an implicit
  // solid plane and explicit polygons/fills, changes explicit plane nets, or gains/loses the
  // sole board carrier of its label net. Empty string on boards without Plane layers.
  function planeState(doc, defs) {
    const S = globalThis.WaffleStackup;
    if (!S?.get || !S?.planeNet) return "";
    let planes;
    try { planes = (S.get(doc, defs)?.layers || []).filter(l => l.type === "Plane" && l.key); } catch { return ""; }
    if (!planes.length) return "";
    const byLayer = new Map(planes.map(l => [l.key, {explicit: false, nets: new Set()}]));
    for (const i of doc.items || []) {
      const entry = byLayer.get(i.layer);
      if (!entry || !Array.isArray(i.points) || i.points.length < 3 || i.shelved || i.keepout) continue;
      if (i.kind === "polygon") {
        if (i.cutout || !i.net) continue;
        entry.explicit = true; entry.nets.add(i.net);
      } else if ((i.kind === "track" || i.kind === "graphic") && i.fill && i.closed !== false && i.net) {
        entry.explicit = true; entry.nets.add(i.net);
      }
    }
    let nets = null;
    const getBoardNets = () => (nets ??= S.boardNets(doc));
    return planes.map(l => {
      const e = byLayer.get(l.key);
      return l.key + ":" + (e.explicit ? "1:" + [...e.nets].sort().join(",") : "0") + ":" + S.planeNet(doc, defs, l.key, l, {getBoardNets});
    }).join("|");
  }
  function polyBounds(pts) {
    if (!Array.isArray(pts) || !pts.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1];
    }
    return x0 <= x1 ? [x0, y0, x1, y1] : null;
  }
  function withPours(doc, bounds) {
    if (!bounds) return bounds;
    let poured = null;
    return item => bounds(item) ?? (item.kind === "polygon" ? (poured ??= pouredExtents(doc)).get(item.id) ?? polyBounds(item.points) : null);
  }
  // After a refill, move each polygon's box to its new copper (the spatial index follows).
  function repoured(doc, boxes) {
    if (!boxes) return;
    const poured = pouredExtents(doc), index = spatialPicks.get(boxes);
    for (const item of doc.items) {
      if (item.kind !== "polygon" || !boxes.has(item.id)) continue;
      const old = boxes.get(item.id), next = poured.get(item.id) ?? polyBounds(item.points) ?? old;
      if (old === next || old && next && old.every((v, k) => v === next[k])) continue;
      boxes.set(item.id, next);
      if (index) {index.remove(item.id); index.insert(item.id, 0);}
    }
  }
  function online({budget = 30, maxDirty = 400} = {}) {
    let state = null, partMs = 8;
    const types = (doc = state?.doc) => (R().checkedTypes || Object.keys(R().types)).filter(t => !(R()?.NET_WIDE || NET_WIDE).has(t) && R().checkSelected(doc,t,onlineMode));
    const ownerBounds = (geometry, doc, id) => WaffleGeometryReceipts.ownerBounds(geometry,
      {documentId:doc.id,instancePath:[],kind:"item",id});
    function boundsOf(doc, defs, project, view) {
      if (view) return withPours(doc, item => ownerBounds(view,doc,item.id));
      const receipts = globalThis.WaffleGeometryReceipts;
      if (!doc.items.length || !receipts || !globalThis.WaffleGeometryMaterial || !globalThis.WaffleMaskOpenings) return null;
      project ??= globalThis.WaffleSignals?.projectOf?.(doc) ?? {documents:[doc],library:[...defs.values()]};
      return withPours(doc, receipts.boardItemBounds(project,doc,defs));
    }
    function indexBoard(doc, bounds, tracked) {
      const sigs = tracked ? null : new Map(), boxes = bounds ? new Map() : null;
      for (const item of doc.items) {
        sigs?.set(item.id,signature(item));
        if (boxes) boxes.set(item.id,boxes.has(item.id) ? null : bounds(item));
      }
      return {sigs,boxes};
    }
    // The XY candidate index spans every affected layer, including through-holes.
    function indexedChanges(doc, hint, delta, known, physical) {
      const geometry = hint?.geometry, {sigs, boxes} = state, regions = new Map(), dirty = new Set();
      let items = known ? hint.items : null;
      if (geometry) {
        for (const owner of delta?.owners ?? [])
          if (owner.kind === "item" && owner.documentId === doc.id && !owner.instancePath.length) dirty.add(owner.id);
        if ([...dirty].some(id => !known || !hint.ids.has(id)))
          items = new Map(doc.items.filter(item => dirty.has(item.id)).map(item => [item.id,item]));
      } else if (!sigs) {
        // The worker mirror already verified and applied these ordered journal edits.
        // If a different request advanced its cursor, rebuild from the current mirror.
        if (!known) return null;
        for (const id of hint.ids) dirty.add(id);
      } else {
        // A standalone snapshot has no journal of its own. Detect authored record
        // edits before doing any detached geometry work, including on rule-only updates.
        items ??= new Map(doc.items.map(item => [item.id,item]));
        for (const id of known ? hint.ids : new Set([...sigs.keys(),...items.keys()])) {
          const item = items.get(id), next = item && signature(item);
          if (sigs.get(id) === next) continue;
          dirty.add(id);
          if (item) sigs.set(id,next);
          else sigs.delete(id);
        }
      }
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
      return {dirty,regions,items};
    }
    // A large edit is re-checked in parts (CHUNK changed objects each, split at the median along the
    // longer side of their spread), so each idle slice runs one or a few parts; the parts not yet
    // re-checked stay pending (state.pending) and the next update takes them up with its own changes.
    // Each part is an incremental re-check of its own neighbourhood, so the result is the same set of
    // violations as one pass over every change (the incremental check's locality).
    const CHUNK = 512;
    function partsOf(regions) {
      const all = [...regions].map(([id, bs], k) => {const b = bs.reduce((u, x) => C.union(u, x), null); return {id, bs, k, x:b ? (b[0] + b[2]) / 2 : 0, y:b ? (b[1] + b[3]) / 2 : 0};});
      const out = [];
      const split = list => {
        if (list.length <= CHUNK) {out.push(list); return;}
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const e of list) {x0 = Math.min(x0, e.x); x1 = Math.max(x1, e.x); y0 = Math.min(y0, e.y); y1 = Math.max(y1, e.y);}
        const key = x1 - x0 >= y1 - y0 ? "x" : "y", sorted = [...list].sort((a, b) => a[key] - b[key] || a.k - b.k), m = sorted.length >> 1;
        split(sorted.slice(0, m)); split(sorted.slice(m));
      };
      split(all);
      return out;
    }
    // Shorts on the whole board: the editor's incremental connectivity (connectivity-live.js) through the
    // undo journal, the cache the ratsnest keeps, so a check after the airwires were drawn reuses it.
    const connections = (doc, defs, hint) => hint?.journal && globalThis.WaffleConnectivityLive && globalThis.WaffleConnectivity ? () => WaffleConnectivity.inspect(doc, defs, hint.journal) : undefined;
    function full(doc, defs, rules, rulesSig, t0, why, at, deps, hint, bounds) {
      const compiled = hint?.compiled ?? R().compiled(doc,{rules,defs,project:hint?.project});
      const c = hint?.connections ?? connections(doc, defs, hint), r = R().drc(doc, defs, rules, {compiled,project:hint?.project,types:types(doc),checkMode:"online", limit:5000, ...(c ? {connections:c} : null)});
      const geometry = hint?.geometry;
      state = {rulesSig, rulesObj:rules, lib:defs, ...deps, compiled, ...indexBoard(doc, bounds, !!geometry || hint?.ordered), revision:geometry?.revision, floor:hint?.floor,
        violations:r.violations, at, certs:null, print:hint ? outerPrint(doc, hint.project) : null, planeSig:planeState(doc, defs),
        content:hint?.library == null ? (({geometry, copper}) => ({geometry, copper}))(hint?.outer != null ? dependencies(doc, defs, rules, null) : deps) : null};
      return {violations:r.violations, complete:r.complete, mode:"full", why, ms:now() - t0, dirty:doc.items.length};
    }
    // Clearance between copper of different nets from margin certificates (drc-certs.js), when the
    // store is built (idle, after the first check: buildStore): a rule edit is answered by arithmetic on
    // the stored distances and an edit re-measures only the pairs it can have brought too close; the
    // sub-board re-check skips Clearance unless it holds a keep-out or a teardrop (the rest of Clearance).
    const CERTS = () => globalThis.WaffleDRCCerts;
    const isKeepout = i => !!globalThis.WafflePCBDraw?.isKeepout?.(i);
    // A rule-only change: only the checks whose rules changed run
    // again, Clearance from the store; these per-object checks read no other type's rules. Any other
    // change (rule set fields, other rule types) is a full check.
    const SELF = new Set(["clearance", "sameNetClearance", "width", "routingLayers", "viaStyle", "holeSize", "annularRing", "solderMaskSliver", "smtToCorner", "smtToPlane", "smtNeckDown", "viaCount", "fabricationTestpoint", "fabricationTestpointUsage", "assemblyTestpoint", "assemblyTestpointUsage"]);
    function rulesChange(doc, defs, rules, project) {
      const X = R().kit;
      if (!X || state.pending?.length) return null;
      let a, b;
      try {a = X.migrate(JSON.parse(state.rulesSig)); b = X.migrate(rules);} catch {return null;}
      // defaults and nets mirror the list (rules.js normalize); every other field counts.
      const rest = s => JSON.stringify({...s, list:null, defaults:null, nets:null});
      if (rest(a) !== rest(b)) return null;
      const group = s => {const m = new Map(); for (const r of s.list || []) m.set(r.type, (m.get(r.type) || "") + JSON.stringify(r) + "\n"); return m;};
      const ga = group(a), gb = group(b), changed = new Set();
      for (const t of new Set([...ga.keys(), ...gb.keys()])) if (ga.get(t) !== gb.get(t)) changed.add(t);
      const compiled = R().compiled(doc,{rules,defs,project});
      // A winning width/stack rule is an input to every rule using rule(MinWidth).
      if (changed.has("width")) for (const view of [compiled,state.compiled].filter(Boolean)) {
        for (const [type,rs] of Object.entries(view.byType)) if (rs.some(r=>[r.scopePlan,r.scope2Plan].some(p=>p?.dependencies.includes("rule:MinWidth")))) changed.add(type);
      }
      for (const t of changed) if (!SELF.has(t)) return null;
      const local = new Set(types()), run = new Set([...changed].filter(t => local.has(t)));
      let list = state.violations, store = state.certs, fromStore = null;
      if (run.has("clearance") && store && !compiled.diagnostics.some(d=>d.type==="clearance")) {
        const s = store.setRules(rules), kept = !s.rebuild && store.relabel(list.filter(v => v.type === "clearance" && !CERTS().isPair(v)));
        if (kept) {fromStore = store.violations().concat(kept); run.delete("clearance");} else state.certs = store = null;
      }
      if (run.size) {
        const r = R().drc(doc, defs, rules, {compiled,project,types:[...run],checkMode:"online", limit:5000});
        list = list.filter(v => !run.has(v.type)).concat(r.violations);
      }
      if (fromStore) list = list.filter(v => v.type !== "clearance").concat(fromStore);
      state.violations = list; state.rulesObj = rules; state.compiled = compiled;
      if (compiled.diagnostics.some(d=>d.type==="clearance")) state.certs = null;
      return {types:[...changed], store:!!fromStore};
    }
    const now = () => globalThis.performance?.now?.() ?? Date.now();
    // hint (optional): {from, to, ids, items, outer}, the items and outer revision from the journal;
    // used when from is where the last check left off, else every object is re-signed.
    // opts.timeRemaining (optional, an idle deadline's): a large edit is re-checked in parts until it
    // runs low (at least one part); the result is then mode "partial" with `pending` parts left, and the
    // next update continues. Without it every part runs.
    function update(doc, defs, rules, hint, opts) {
      const t0 = now(), rulesSig = JSON.stringify(rules), at = hint?.to;
      const deps = dependencies(doc, defs, rules, hint), geometry = hint?.geometry;
      let bounds;
      const physical = () => bounds === undefined ? (bounds = boundsOf(doc,defs,hint?.project,geometry)) : bounds;
      // A whole-board pass ends in a new state. The old one (its findings, item extents, the spatial index
      // over them and the certificate store) is let go first, so the pass never holds two boards' worth.
      const rebuild = why => {const extents = physical(); state = null; return full(doc, defs, rules, rulesSig, t0, why, at, deps, hint, extents);};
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
      // The outer journal counts both relevant changes (outline, rules, etc.)
      // and unrelated metadata. Only the board's check inputs need a rebuild.
      const bridge = state && state.doc === doc && state.geometry !== deps.geometry &&
        (state.rulesSig !== rulesSig || geometry) && state.print != null && hint?.outer != null &&
        outerPrint(doc, hint.project) === state.print;
      if (bridge) state.geometry = deps.geometry;
      if (!state || state.doc !== doc || !!state.revision !== !!geometry ||
          state.geometry !== deps.geometry || state.polygons !== deps.polygons || state.paths !== deps.paths) {
        return rebuild(state ? "board dependencies changed" : "first check");
      }
      const metadataOnly = bridge && known && !hint.ids.size && state.floor === hint.floor &&
        state.defs === deps.defs && state.copper === deps.copper;
      const delta = geometry && !metadataOnly ? geometry.changes(state.revision) : null;
      if (delta?.kind === "cold")
        return rebuild("geometry history unavailable");
      if (state.defs !== deps.defs && (!geometry || delta?.owners.some(o => o.kind === "item")))
        return rebuild("board dependencies changed");
      let rulesRun = null;
      if (state.rulesSig !== rulesSig) {
        rulesRun = rulesChange(doc, defs, rules, hint?.project);
        if (!rulesRun) return rebuild("rules changed");
        state.rulesSig = rulesSig; state.lib = defs;
      }
      // A refill refreshes the board-wide checks that read poured copper.
      // Local edit slices leave those findings to the final whole-board pass.
      const copperChanged = state.copper !== deps.copper;
      const refreshCopper = violations => {
        const T = types().filter(t => COPPER_TYPES.has(t));
        // Polygon Connect and Return Path read the copper and the items themselves, not the extracted
        // board features (only Creepage Distance does): an empty extraction spares a pass over the board.
        const geo = T.includes("creepage") && state.compiled.byType.creepage?.length || !R().kit?.extract ? null : {geo:R().kit.extract({...doc, items:[]}, defs)};
        const r = T.length ? R().drc(doc, defs, rules, {compiled:state.compiled,project:hint?.project,types:T,checkMode:"online", limit:5000, ...geo}) : {violations:[]};
        repoured(doc, state.boxes);
        return pourKeepouts(violations.filter(v => !COPPER_TYPES.has(v.type)).concat(r.violations));
      };
      // Poured copper under a keep-out (Clearance) reads the copper: after a refill, re-check every
      // poured polygon against the keep-outs, on a board of just those objects.
      const pourKeepouts = violations => {
        const D = globalThis.WafflePCBDraw;
        if (!D?.keepoutViolations || !types().includes("clearance")) return violations;
        const polygons = new Set(), owners = new Set(), items = [];
        for (const i of doc.items) {
          if (i.kind === "polygon") {polygons.add(i.id); items.push(i);}
          else if (D.isKeepout(i) || i.kind === "part" && defs.get(i.def)?.footprint?.shapes?.some(s => D.isKeepout(s))) {owners.add(i.id); items.push(i);}
        }
        const mine = v => v.type === "clearance" && v.what === "Keep-out" && polygons.has(v.id) && owners.has(v.otherId);
        const kept = violations.filter(v => !mine(v));
        if (!polygons.size || !owners.size) return kept;
        const r = R().drc({...doc, items}, defs, rules, {compiled:state.compiled,scopeDoc:doc,project:hint?.project,types:["clearance"],checkMode:"online", limit:5000});
        return kept.concat(r.violations.filter(mine));
      };
      const changes = indexedChanges(doc,hint,delta,known,physical);
      if (!changes) return rebuild("geometry unavailable");
      const {dirty,regions,items:changedItems} = changes, {boxes} = state;
      // An anchor, signal path or broken reference may affect an object outside
      // the edited copper's neighborhood. Rebuild the scope against the full board
      // before reusing geometric certificates or publishing an incremental result.
      if (dirty.size) {
        if (planeState(doc, defs) !== state.planeSig) return rebuild("negative plane state changed");
        // Only the scopes of the rules online DRC runs (rules.js recheckFor): net-wide rules stay in batch DRC.
        const prior=state.compiled, dep=prior.recheckFor?.(types(doc)) ?? prior.recheckBoardItems;
        const scoped=dep.dependencies ?? prior.dependencies, changesGeometry=scoped.has("geometry:body") || scoped.has("geometry:origin");
        if (prior.diagnostics.length || prior.measurementIssues.size || dep.length)
          return rebuild("rule scope dependencies changed");
        if(dep.bound || dep.usesParts || changesGeometry) {
          for(const id of dirty) {
            const item=changedItems.get(id);
            if(dep.anchors.has(id) || dep.names.has(item?.ref) || dep.names.has(item?.name) ||
                dep.usesParts && (!item || item.kind==="part"))
              return rebuild("referenced object changed");
          }
          // The anchor is unchanged. Bind the current revision for the local
          // candidates; a previous revision's prepared predicate cannot be reused.
          state.compiled=R().compiled(doc,{rules,defs,project:hint?.project});
        }
      }
      const pending = state.pending;
      if (!dirty.size && !pending?.length) {
        if (copperChanged) state.violations = refreshCopper(state.violations);
        Object.assign(state, deps, {at, lib:defs, revision:geometry?.revision, floor:hint?.floor});
        return {violations:state.violations, mode:rulesRun ? "rules" : copperChanged ? "copper" : "none", ms:now()-t0,
          dirty:0, tracked:known, ...(rulesRun ? {rules:rulesRun} : null)};
      }
      if (!known && dirty.size > Math.max(maxDirty, doc.items.length * .25)) return rebuild("large edit");
      // This edit's parts first, then those still pending from earlier ones (kept as they were split, so
      // each stays compact).
      const reach = reachOf(rules), parts = (!dirty.size ? [] : dirty.size > CHUNK ? partsOf(regions) : [[...regions].map(([id, bs]) => ({id, bs}))]).concat(pending || []);
      let violations = state.violations, checked = 0, k = 0;
      const store = state.certs, all = types(), local = copperChanged ? all.filter(t => !COPPER_TYPES.has(t)) : all;
      const noClear = store ? local.filter(t => t !== "clearance") : local;
      if (store && dirty.size) store.update(dirty, changedItems);
      const time = typeof opts?.timeRemaining === "function" ? opts.timeRemaining : null;
      for (; k < parts.length; k++) {
        const tp = now();
        if (k && time && time() < 2 * partMs) break;
        const part = new Set(parts[k].map(e => e.id));
        // Merge many small regions into their union to keep the overlap tests cheap.
        let near = parts[k].flatMap(e => e.bs);
        if (near.length > 16) near = [near.reduce((u, b) => C.union(u, b), null)];
        const drop = near.map(b => C.grow(b, reach)), search = near.map(b => C.grow(b, 2 * reach));
        const inDrop = p => !!p && drop.some(b => C.inside(p, b));
        let items = pick(doc,boxes,search,k ? unchanged : dirty);
        // Authored checks (for example component height) also have subjects that
        // emit no physical geometry. Include them by id with no spatial neighbours.
        if ([...part].some(id => boxes.has(id) && !boxes.get(id))) {
          const nearby = new Set(items.map(i => i.id));
          items = doc.items.filter(i => part.has(i.id) || nearby.has(i.id));
        }
        const sub = {...doc, items};
        // With the store, Clearance runs here only for what the store does not cover (keep-outs, teardrops).
        const skip = !!store && !items.some(i => isKeepout(i) || i.kind === "graphic" && i.teardrop === true);
        let runTypes = skip ? noClear : local;
        // Skip new rules that declare explicit `reads` object kinds when neither the edited objects nor
        // their spatial neighbourhood contain any kind those rules read.
        if (R().rulesReadingKinds && items.length) {
          const kinds = new Set();
          for (const it of items) if (it?.kind) kinds.add(it.kind);
          for (const id of part) { const it = changedItems?.get?.(id); if (it?.kind) kinds.add(it.kind); }
          if (kinds.size) runTypes = R().rulesReadingKinds(runTypes, kinds);
        }
        // Same-net clearance uses its dedicated incremental place-index engine when available
        // so edits inspect only the changed objects and their same-net neighbours.
        const useSnInc = !!globalThis.WaffleSameNetClearance?.create && runTypes.includes("sameNetClearance") && state.compiled?.byType?.sameNetClearance?.length;
        if (useSnInc) runTypes = runTypes.filter(t => t !== "sameNetClearance");
        const r = R().drc(sub, defs, rules, {compiled:state.compiled,scopeDoc:doc,project:hint?.project,types:runTypes,checkMode:"online", limit:5000});
        const touches = v => part.has(v.id) || part.has(v.otherId) || inDrop(v.at) || inDrop(v.otherAt);
        const skippedSet = new Set(local.filter(t => !runTypes.includes(t)));
        violations = violations.filter(v => !touches(v) || (copperChanged && COPPER_TYPES.has(v.type)) ||
          (skip && v.type === "clearance") || skippedSet.has(v.type)).concat(r.violations.filter(touches));
        if (useSnInc) {
          const sn = state.sameNet ||= globalThis.WaffleSameNetClearance.create();
          const snRes = sn.update(doc, defs, rules, {ids: part, items: changedItems}, {compiled: state.compiled, project: hint?.project});
          violations = violations.filter(v => v.type !== "sameNetClearance").concat(snRes.violations);
        }
        checked += items.length;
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
      if (copperChanged && !left) violations = refreshCopper(violations);
      state = {...state, ...deps, rulesSig, rulesObj:rules, lib:defs, violations, at,
        copper:left ? state.copper : deps.copper, pending:left, certs:store, revision:geometry?.revision, floor:hint?.floor};
      const ms = now() - t0;
      return {violations, mode:left ? "partial" : "incremental", ms, dirty:parts.reduce((n, p) => n + p.length, 0),
        checked, layers:(delta?.items ?? delta)?.layers, overBudget:ms > budget, tracked:known, ...(left ? {pending:parts.length-k} : null)};
    }
    // Project the batch findings into online marker types, and seed the live engine when needed.
    function seed(doc, defs, rules, violations, at, outer, library, pours, project, batchOptions, geometry, floor) {
      const keep = new Set(types(doc)), local = violations.filter(v => keep.has(v.type));
      // A batch can omit online-only checks. The next online pass must check the whole board.
      if (batchOptions?.seedOnline === false || geometry === null || [...keep].some(t=>!R().checkSelected(doc,t,batchOptions))) {
        state = null;return local;
      }
      const compiled = batchOptions?.compiled ?? R().compiled(doc,{rules,defs,project});
      const deps = dependencies(doc, defs, rules, {outer,library,pours,project});
      // An engine that already follows this board at this journal position holds its item extents, and
      // the spatial index over them: a Manual DRC of a checked board keeps both instead of resolving
      // every object again. Poured polygons follow their copper (repoured), as after a refill.
      const held = state && !geometry && batchOptions?.ordered && state.doc === doc && state.boxes && !state.sigs && !state.revision &&
        at != null && state.at === at && state.floor === floor && state.geometry === deps.geometry && state.defs === deps.defs &&
        !state.pending?.length ? state.boxes : null;
      if (held) repoured(doc, held);
      const index = held ? {sigs:null, boxes:held} : indexBoard(doc, boundsOf(doc,defs,project,geometry), !!geometry || batchOptions?.ordered);
      state = {rulesSig:JSON.stringify(rules), rulesObj:rules, lib:defs, compiled, ...deps,
        ...index, violations:local, at, revision:geometry?.revision, floor, certs:null, print:outerPrint(doc,project), planeSig:planeState(doc, defs)};
      return state.violations;
    }
    // The certificate store: wanted once a board is checked (idle work, buildStore), not for rule sets
    // it does not cover (clearance matrix hole cells) or a board where it disagreed with the check.
    function wantsStore() {
      return !!state && !state.certs && state.noCerts !== state.rulesSig && !!CERTS() && !!R()?.kit && !state.pending?.length && types().includes("clearance");
    }
    // Builds the store in steps (an iterator; each next() one step of drc-certs.js building()). It is
    // dropped when the board, its rules or the engine's state changed meanwhile (stamp(): the board's
    // journal version), and kept only when it gives exactly the copper Clearance results the engine
    // holds (a full check's; more than 5,000 results per rule are capped there, and are not kept).
    function* buildStore(stamp) {
      const st = state, sig = st?.rulesSig, v0 = stamp?.();
      if (!wantsStore()) return null;
      const C = CERTS(), gone = () => state !== st || st.rulesSig !== sig || JSON.stringify(st.rulesObj) !== sig || (stamp && stamp() !== v0);
      if (!C.supports(st.doc, st.rulesObj, st.project, st.lib)) {st.noCerts = sig; return null;}
      const it = C.building(st.doc, st.lib, st.rulesObj, {project:st.project});
      let store = null;
      for (;;) {const r = it.next(); if (r.done) {store = r.value; break;} yield; if (gone()) return null;}
      yield;
      if (gone()) return null;
      const key = v => v.id + "|" + v.otherId + "|" + v.ruleId + "|" + v.title + "|" + v.actual + "|" + v.required;
      const mine = store.violations().map(key).sort(), held = st.violations.filter(C.isPair).map(key).sort();
      if (mine.length !== held.length || mine.some((x, k) => x !== held[k])) {st.noCerts = sig; return null;}
      st.certs = store;
      return store;
    }
    return {update, seed, seeded:()=>state !== null, readsLength:()=>state?.compiled?.dependencies.has("field:length"), reset() {state = null;}, violations:() => state?.violations || [], types, at:() => state?.at, pending:() => (state?.pending || []).reduce((n, p) => n + p.length, 0),
      wantsStore, buildStore, store:() => state?.certs || null};
  }

  // Use the pour checker's own journal position. Other worker requests can advance
  // the board mirror in between two clearance checks.
  function pourSteps(session, doc, defs, rules, project, version, from, changes) {
    if (!session) return WaffleDRCPours.steps(doc,defs,rules,{project});
    return session.steps(doc,defs,rules,{project,seq:version?.seq,
      changes:session.since() === from ? changes : null,
      key:version ? version.floor + "/" + version.library + "/" + outerPrint(doc,project) : null});
  }
  return {create:online,signature,reachOf,pick,pourSteps,NET_WIDE};
})();
