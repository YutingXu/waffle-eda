"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Manual and online checks share the ordered board mirror and the same rule engines.
globalThis.WaffleDRCWorker = (() => {
  const onlineMode = {checkMode:"online"}, boards = new WeakMap(), enclosures = new WeakMap();
  // Each finding object keeps its number while the engine keeps it, so the editor can keep its own copy.
  const numbers = new WeakMap();
  let numbered = 0, defaultRules = null, activePrefs = null;
  const prefsService = {get: (key, fallback) => activePrefs?.[key] ?? fallback};
  const serials = list => list && Float64Array.from(list, v => numbers.get(v) ?? (numbers.set(v, ++numbered), numbered));
  // Runs an iterator, SLICE_MS at a time, and hears of a cancel in between: the one place where a check stops.
  // -> what it returns, or undefined when it was stopped.
  const SLICE_MS = 50;
  async function inSlices(steps, stopped) {
    let slice = performance.now(), step;
    while (!(step = steps.next()).done) {
      if (performance.now() - slice < SLICE_MS) continue;
      await WafflePolygonPour._internal.yieldTurn();
      if (stopped()) return void steps.return();
      slice = performance.now();
    }
    return step.value;
  }
  function enclosureFor(doc, raw) {
    if (!raw || typeof raw !== "object") return raw || null;
    const off = Array.isArray(raw.offset) ? raw.offset.map(v => +v || 0) : [0, 0, 0];
    const rz = Number.isFinite(+raw.rz) ? +raw.rz : 0;
    const id = raw.digest || ((raw.name || "") + ":" + (raw.bbox ? raw.bbox.join(",") : ""));
    const key = raw.key || (id + "|" + off.join(",") + "|" + rz);
    const held = enclosures.get(doc);
    if (raw.cached) {
      if (held && held.key === key) return {...held.enc, name: raw.name || held.enc.name, gap: raw.gap};
      return null;
    }
    if (raw.tris?.length) {
      if (held && held.key === key && held.enc.tris?.length === raw.tris.length) {
        return {...held.enc, name: raw.name || held.enc.name, gap: raw.gap};
      }
      const enc = {...raw, offset: off, rz};
      enclosures.set(doc, {key, enc});
      return enc;
    }
    return raw;
  }
  function rememberEnclosure(doc, raw) {
    if (!doc || !raw || typeof raw !== "object" || raw.cached || !raw.tris?.length) return null;
    return enclosureFor(doc, raw);
  }
  // Every reply that carries findings is marked. The editor names the marked reply whose findings it
  // still holds (request.have); an online reply then leaves those out, since the editor fills them in
  // from its own copies by number. Any other request gets every finding. The editor drops a reply whose
  // request an edit overtook, many times a second while editing, and goes on holding the one it named:
  // the worker keeps the numbers (as typed arrays) of that reply and of its last, the one the editor
  // names next if it takes it.
  const epoch = Math.random().toString(36).slice(2);
  let marks = 0;
  function marked(state, request, out, lists, partial) {
    const named = request.have != null ? state.sent?.get(request.have) : null, known = partial && named ? new Set(named) : null, parts = [];
    for (const [list, serial] of lists) {
      if (!out[list] || !out[serial]) continue;
      parts.push(out[serial]);
      if (known) {const all = out[serial]; out[list] = out[list].filter((v, k) => !known.has(all[k]));}
    }
    const numbers = new Float64Array(parts.reduce((n, a) => n + a.length, 0));
    parts.reduce((at, a) => (numbers.set(a, at), at + a.length), 0);
    const mark = epoch + "/" + ++marks;
    // (a request that names no reply, such as a Manual DRC's, keeps what the editor may still hold)
    const sent = state.sent || new Map();
    state.sent = new Map([...(named ? [[request.have, named]] : [...sent].slice(-2)), [mark, numbers]]);
    // A list no longer kept gives its memory back now: this thread's heap does not grow with it, so a collection may be long in coming.
    for (const [m, list] of sent) if (!state.sent.has(m)) Waffle.freeBuffer(list.buffer);
    return {...out, mark, partial:!!known};
  }
  // stopped(): the editor cancelled this request. -> null when it stopped before the online engine had read the
  // edits: they stay in the mirror for the next check. Every engine keeps its state until a pass is complete.
  // wasted(): the next check does not start from what this one makes for the first time (the engine's whole-board pass,
  // the pour checker's first run and index build). Else that is finished, cancelled or not, for the next check would make it again.
  // changes: {ids, items, reader}. reader is the mirror's journal (live-pour-worker.js): the online
  // engine and the pour checker each read the edits since their own last pass from it.
  async function check(project, doc, defs, request, changes, stopped = () => false, wasted = () => true) {
    const {operation, checkMode, preferences, version} = request;   // tell(value): how far it is, for the editor
    const prevPrefs = activePrefs, prevSlot = WaffleKernelHost.get("prefs");
    const restoreSlot = prevSlot !== null && prevSlot !== prefsService;
    activePrefs = preferences;
    if (prevSlot !== prefsService) WaffleKernelHost.provide("prefs", prefsService);
    try {
    // Project fields and other documents can be replaced between checks.
    WaffleSignals.attach(project);
    let state = boards.get(doc);
    // (request.shorts and .unrouted false: the editor takes the board's shorts and un-routed nets from its own connectivity)
    const shorts = request.shorts !== false, unrouted = request.unrouted !== false;
    if (!state || state.shorts !== shorts || state.unrouted !== unrouted) {
      // The copper features the certificate store and the pour clearance session read, made as they are read and
      // let go at the end of each request, so none outlives the inputs it was made from.
      const features = state?.features ?? WaffleRules.kit.featureTable();
      boards.set(doc, state = {engine:WaffleDRCOnline.create({budget:request.budget, shorts, unrouted, features}), extras:WaffleDRCFixes.extras(), shorts, unrouted, features});
    }
    const enc = request.enclosure ? enclosureFor(doc, request.enclosure) : null;
    const {engine, extras, features} = state, options = {project,checkMode,ordered:true,...(enc ? {enclosure:enc} : null)};
    const online = type => WaffleRules.checkSelected(doc,type,onlineMode);
    // (request.copper false: a refill is owed. What reads poured copper is not checked, and its last findings are told again.)
    const hint = {...changes,project,ordered:true,copper:request.copper,from:request.from,to:version?.seq,outer:request.outer,
      library:version?.library,pours:version?.pours,floor:version?.floor};
    if (operation === "certificates") {
      await inSlices(engine.buildStore(), stopped);
      features.release();
      return {};
    }
    if (operation === "extra") return {findings:WaffleDRCFixes.checks(doc,defs,[request.extra])};
    const storedRules = WaffleRules.stored(doc,project), rules = storedRules || (defaultRules ??= WaffleRules.defaults());
    // Pass `rules` only when storedRules exists; omitting it lets compiled() see `rules === source` (null === null) and keep its cache.
    const compiled = () => WaffleRules.compiled(doc,{defs,project,...(storedRules ? {rules} : null),store:changes?.reader});
    const models = globalThis.WafflePartModels, bodies = globalThis.WaffleDRCBodies;
    if (operation === "bodies") {
      const v = version, key = v ? [v.floor,v.outer - (v.meanders || 0),v.project,v.parameters,v.library].join("/") : request.outer;
      const made = await inSlices((state.bodies ??= bodies.session()).steps(doc,defs,rules,{project,journal:changes?.reader,version:v,key,enclosure:enc,order:engine.board(doc,v?.seq)?.order}), stopped);
      if (made === undefined) return {};
      // (again: the heights that the online check reported may be others, now that files have been read)
      return {...made,lacking:models.lacking(project,doc),again:online("componentHeight") && state.learnt !== models.learnt()};
    }
    if (operation === "report") {
      const result = await inSlices(WaffleRules.checkBoardSteps(doc,defs,rules,{project,types:request.types,compiled:compiled(),...(request.limit != null ? {limit:request.limit} : null),...(enc ? {enclosure:enc} : null)}),stopped);
      return result ? {result} : null;
    }
    if (operation === "pours") {
      const result = await inSlices(WaffleDRCPours.steps(doc,defs,null,{project,compiled:compiled()}),stopped);
      return result ? {result} : null;
    }
    if (operation === "dfm") {
      const result = await inSlices(WaffleDFM.steps(doc,defs,request.limits,{project,inputs:request.inputs,tell:request.tell}),stopped);
      return result ? {result} : null;
    }
    if (operation === "nets") {
      const nets = Array.isArray(request.nets) ? request.nets : request.net ? [request.net] : [];
      const nwOpts = {project, types: request.types, netWideOnly: request.netWideOnly, compiled: compiled(), ...(enc ? {enclosure: enc} : null)};
      const result = engine.checkNets ? engine.checkNets(doc, defs, rules, nets, nwOpts) : WaffleDRC.checkNets(doc, defs, rules, nets, nwOpts);
      return {result, netWide: result.netWide ?? engine.netWide?.(), nets: result.nets, checkedNets: result.checkedNets};
    }
    if (operation === "online") {
      if (state.learnt !== models?.learnt()) engine.recheck(["componentHeight"]);
      state.learnt = models?.learnt();
      const clears = !!bodies?.checks(doc,rules);
      if (!clears) state.bodies = void state.bodies?.drop();
      const first = () => stopped() && wasted();
      const result = await inSlices(engine.updateSteps(doc,defs,rules,hint),first);
      if (!result) return features.release(), null;
      const board = engine.board(doc,version?.seq);
      const list = Object.keys(WaffleDRCFixes.EXTRA).some(online) ?
        WaffleDRCFixes.online(doc,defs,result.violations,extras,{store:changes?.reader,project,settle:false,board,copper:request.copper})
          .filter(v => online(v.type)) : result.violations;
      const later = request.copper === false, here = id => id == null || !board || board.order.has(id);
      let copper;
      if (request.checkPours && !later && WaffleRules.pourChecks(doc,onlineMode).length) {
        const session = state.copper ?? WaffleDRCPours.session();
        copper = await inSlices(WaffleDRCOnline.pourSteps(session,doc,defs,rules,project,version,changes.reader,features,board),state.copper?.size() ? stopped : first);
        // (the engine has read the edits, and a session reads them from its own last complete run)
        if (!copper) return features.release(), {};
        state.copper = session; state.pours = copper.violations;
      }
      const pours = later ? state.pours?.filter(v => here(v.id) && here(v.otherId)) : copper?.violations;
      features.release();
      return marked(state,request,{...result,complete:result.complete !== false && !copper?.pending,violations:list,pours,poured:engine.poured(),...(later ? {gone:engine.gone()} : null),
        ...(result.netWide !== undefined ? {netWide:result.netWide} : null),
        serials:serials(list),pourSerials:serials(pours),seeded:engine.seeded(),wantsStore:engine.wantsStore(),
        // (a "bodies" request is due: bodies to judge against each other, or files that a height was read without)
        wantsBodies:clears || models?.lacking(project,doc).length ? {clears} : null},
        [["violations","serials"],["pours","pourSerials"]],true);
    }
    state.learnt = models?.learnt();
    const clears = !!bodies?.checks(doc,rules);
    if (!clears) state.bodies = void state.bodies?.drop();
    options.compiled = compiled();
    let pours;
    const result = await inSlices(WaffleRules.checkBoardSteps(doc,defs,rules,{...options,onPours:rows => {pours=rows;}}),stopped);
    if (!result) return null;
    const selected = Object.keys(WaffleDRCFixes.EXTRA).filter(t => online(t) || WaffleRules.checkSelected(doc,t,options));
    const findings = WaffleDRCFixes.checks(doc,defs,selected);
    WaffleDRCFixes.augment(result,doc,defs,options,findings);
    const local = engine.seed(doc,defs,rules,result.violations,hint.to,hint.outer,hint.library,hint.pours,project,
      {...options,seedOnline:request.seedOnline,reader:changes.reader,summary:result.rules},undefined,hint.floor);
    const list = local.filter(v => !Object.hasOwn(WaffleDRCFixes.EXTRA,v.type)).concat(findings.filter(v => online(v.type)));
    state.pours = pours;
    return marked(state,request,{result,pours,poured:engine.poured(),list,serials:serials(list),pourSerials:serials(pours),seeded:engine.seeded(),wantsStore:engine.wantsStore(),
      wantsBodies:clears || models?.lacking(project,doc).length ? {clears} : null,
      ...(doc.mcad?.enclosure || rules.list?.some(r => (r.impedanceProfile || ["componentClearance","returnPath","currentCapacity"].includes(r.type)) && r.enabled !== false) ? {unfit:WaffleVariants.leftOut(project,doc,defs).join()} : null)},
      [["list","serials"],["pours","pourSerials"]],false);
    } finally {
      activePrefs = prevPrefs;
      if (restoreSlot && WaffleKernelHost.get("prefs") === prefsService) WaffleKernelHost.provide("prefs", prevSlot);
    }
  }
  return {check, rememberEnclosure, forget:doc => {
    const st = boards.get(doc);
    if (st) {
      st.engine?.reset?.();
      st.features?.release?.();
      if (st.sent) for (const list of st.sent.values()) Waffle.freeBuffer?.(list.buffer);
      st.sent?.clear();
      boards.delete(doc);
    }
    enclosures.delete(doc);
  }};
})();
