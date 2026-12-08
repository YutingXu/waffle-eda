"use strict";
// Manual and online checks share the ordered board mirror and the same rule engines.
globalThis.WaffleDRCWorker = (() => {
  const onlineMode = {checkMode:"online"}, boards = new WeakMap(), enclosures = new WeakMap();
  // Each finding object keeps its number while the engine keeps it, so the editor can keep its own copy.
  const numbers = new WeakMap();
  let numbered = 0, defaultRules = null;
  const serials = list => list && Float64Array.from(list, v => numbers.get(v) ?? (numbers.set(v, ++numbered), numbered));
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));
  // The board mirror as the journal WaffleEditSummary reads (as the design worker's store is): its
  // positions are the editor's, and the rows the mirror replaced since the last check are the objects
  // as they were then. Everything outside the objects is the one key the editor sends with a check.
  function mirrorJournal() {
    let project = null, doc = null, from = null, seq = null, version = null, sides = null;
    return {
      at(p, d, request, changes) {
        const v = request.version;
        project = p; doc = d; from = request.from; seq = v?.seq ?? null; sides = null;
        version = v ? {floor:v.floor, outer:request.outer, pours:v.pours, project:0, parameters:0, library:v.library, others:""} : null;
        if (from == null || !changes?.ids || !changes.was) return this;
        sides = [];
        for (const id of changes.ids) {
          // A changed row the mirror did not see change cannot be described.
          if (!changes.was.has(id)) {sides = null; break;}
          const item = changes.items.get(id), was = changes.was.get(id);
          if (was !== undefined || item) sides.push({item:item ?? was, was, now:undefined, present:!!item});
        }
        return this;
      },
      root: () => project,
      recordedChanges: () => ({seq}),
      recordedSides: (d, since) => ({seq, sides:d === doc && since === from ? sides : null}),
      documentVersions: d => d === doc ? version : null
    };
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
  // from its own copies by number. Any other request gets every finding.
  const epoch = Math.random().toString(36).slice(2);
  let marks = 0;
  function marked(state, request, out, lists, partial) {
    const known = partial && state.sent && request.have === state.sent.mark ? state.sent.numbers : null, numbers = new Set();
    for (const [list, serial] of lists) {
      if (!out[list] || !out[serial]) continue;
      for (const n of out[serial]) numbers.add(n);
      if (known) {const all = out[serial]; out[list] = out[list].filter((v, k) => !known.has(all[k]));}
    }
    state.sent = {mark:epoch + "/" + ++marks, numbers};
    return {...out, mark:state.sent.mark, partial:!!known};
  }
  // stopped(): the editor cancelled this request. Only the certificate store, which is idle work
  // with no partial state, stops early; a rule pass always completes so the mirror stays consistent.
  // changes: {ids, items, reader}. reader is the mirror's journal (live-pour-worker.js): the online
  // engine and the pour checker each read the edits since their own last pass from it.
  async function check(project, doc, defs, request, changes, stopped = () => false) {
    const {operation, checkMode, preferences, version} = request;
    globalThis.WafflePref = {get:(key, fallback) => preferences[key] ?? fallback};
    // Project fields and other documents can be replaced between checks.
    WaffleSignals.attach(project);
    let state = boards.get(doc);
    // (request.shorts false: the editor takes the board's shorts from its own connectivity)
    if (!state || state.shorts !== (request.shorts !== false)) boards.set(doc, state = {engine:WaffleDRCOnline.create({budget:request.budget, shorts:request.shorts !== false}), extras:WaffleDRCFixes.extras(), journal:mirrorJournal(), shorts:request.shorts !== false});
    const enc = request.enclosure ? enclosureFor(doc, request.enclosure) : null;
    const {engine, extras} = state, options = {project,checkMode,ordered:true,...(enc ? {enclosure:enc} : null)};
    const online = type => WaffleRules.checkSelected(doc,type,onlineMode);
    const hint = {...changes,project,ordered:true,from:request.from,to:version?.seq,outer:request.outer,
      library:version?.library,pours:version?.pours,floor:version?.floor};
    if (operation === "certificates") {
      let slice = performance.now();
      for (const _ of engine.buildStore()) {
        if (performance.now() - slice < 50) continue;
        await pause();
        if (stopped()) return {};
        slice = performance.now();
      }
      return {};
    }
    if (operation === "extra") return {findings:WaffleDRCFixes.checks(doc,defs,[request.extra])};
    const storedRules = WaffleRules.stored(doc,project), rules = storedRules || (defaultRules ??= WaffleRules.defaults());
    const compiled = () => WaffleRules.compiled(doc,{defs,project,...(storedRules ? {rules} : null),store:changes.reader});
    if (operation === "report") return {result:WaffleDRC.batch(doc,defs,rules,{project,types:request.types,compiled:compiled(),...(enc ? {enclosure:enc} : null)})};
    if (operation === "nets") {
      const nets = Array.isArray(request.nets) ? request.nets : request.net ? [request.net] : [];
      const nwOpts = {project, types: request.types, netWideOnly: request.netWideOnly, compiled: compiled(), ...(enc ? {enclosure: enc} : null)};
      const result = engine.checkNets ? engine.checkNets(doc, defs, rules, nets, nwOpts) : WaffleDRC.checkNets(doc, defs, rules, nets, nwOpts);
      return {result, netWide: result.netWide ?? engine.netWide?.(), nets: result.nets, checkedNets: result.checkedNets};
    }
    if (operation === "online") {
      const result = engine.update(doc,defs,rules,hint);
      const list = Object.keys(WaffleDRCFixes.EXTRA).some(online) ?
        WaffleDRCFixes.online(doc,defs,result.violations,extras,{store:state.journal.at(project,doc,request,changes),project,settle:false})
          .filter(v => online(v.type)) : result.violations;
      let copper;
      if (request.checkPours && online("clearance")) {
        const session = state.copper ??= WaffleDRCPours.session();
        const steps = WaffleDRCOnline.pourSteps(session,doc,defs,rules,project,version,changes.reader);
        let step = steps.next();
        while (!step.done) step = steps.next();
        copper = step.value;
      }
      return marked(state,request,{...result,complete:result.complete !== false && !copper?.pending,violations:list,pours:copper?.violations,
        ...(result.netWide !== undefined ? {netWide:result.netWide} : null),
        serials:serials(list),pourSerials:serials(copper?.violations),seeded:engine.seeded(),wantsStore:engine.wantsStore()},
        [["violations","serials"],["pours","pourSerials"]],true);
    }
    options.compiled = compiled();
    let pours;
    const result = WaffleDRC.batch(doc,defs,rules,{...options,onPours:rows => {pours=rows;}});
    const selected = Object.keys(WaffleDRCFixes.EXTRA).filter(t => online(t) || WaffleRules.checkSelected(doc,t,options));
    const findings = WaffleDRCFixes.checks(doc,defs,selected);
    WaffleDRCFixes.augment(result,doc,defs,options,findings);
    const local = engine.seed(doc,defs,rules,result.violations,hint.to,hint.outer,hint.library,hint.pours,project,
      {...options,seedOnline:request.seedOnline,reader:changes.reader,summary:result.rules},undefined,hint.floor);
    const list = local.filter(v => !Object.hasOwn(WaffleDRCFixes.EXTRA,v.type)).concat(findings.filter(v => online(v.type)));
    return marked(state,request,{result,pours,list,serials:serials(list),pourSerials:serials(pours),seeded:engine.seeded(),wantsStore:engine.wantsStore()},
      [["list","serials"],["pours","pourSerials"]],false);
  }
  return {check, rememberEnclosure, forget:doc => {boards.delete(doc); enclosures.delete(doc);}};
})();
