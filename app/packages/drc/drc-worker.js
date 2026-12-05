"use strict";
// Manual and online checks share the ordered board mirror and the same rule engines.
globalThis.WaffleDRCWorker = (() => {
  const onlineMode = {checkMode:"online"}, boards = new WeakMap(), enclosures = new WeakMap();
  // Each finding object keeps its number while the engine keeps it, so the editor can keep its own copy.
  const numbers = new WeakMap();
  let numbered = 0;
  const serials = list => list && Float64Array.from(list, v => numbers.get(v) ?? (numbers.set(v, ++numbered), numbered));
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));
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
  // stopped(): the editor cancelled this request. Only the certificate store, which is idle work
  // with no partial state, stops early; a rule pass always completes so the mirror stays consistent.
  async function check(project, doc, defs, request, changes, stopped = () => false) {
    const {operation, checkMode, preferences, version} = request;
    globalThis.WafflePref = {get:(key, fallback) => preferences[key] ?? fallback};
    // Project fields and other documents can be replaced between checks.
    WaffleSignals.attach(project);
    let state = boards.get(doc);
    if (!state) boards.set(doc, state = {engine:WaffleDRCOnline.create({budget:request.budget}), extras:WaffleDRCFixes.extras()});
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
    const rules = WaffleRules.stored(doc,project) || WaffleRules.defaults();
    if (operation === "report") return {result:WaffleDRC.batch(doc,defs,rules,{project,types:request.types,...(enc ? {enclosure:enc} : null)})};
    if (operation === "online") {
      const result = engine.update(doc,defs,rules,hint);
      const list = Object.keys(WaffleDRCFixes.EXTRA).some(online) ?
        WaffleDRCFixes.online(doc,defs,result.violations,extras,hint).filter(v => online(v.type)) : result.violations;
      let copper;
      if (request.checkPours && online("clearance")) {
        const session = state.copper ??= WaffleDRCPours.session();
        const steps = WaffleDRCOnline.pourSteps(session,doc,defs,rules,project,version,request.from,changes);
        let step = steps.next();
        while (!step.done) step = steps.next();
        copper = step.value;
      }
      return {...result,complete:result.complete !== false && !copper?.pending,violations:list,pours:copper?.violations,
        serials:serials(list),pourSerials:serials(copper?.violations),seeded:engine.seeded(),wantsStore:engine.wantsStore()};
    }
    options.compiled = WaffleRules.compiled(doc,{rules,defs,project});
    let pours;
    const result = WaffleDRC.batch(doc,defs,rules,{...options,onPours:rows => {pours=rows;}});
    const selected = Object.keys(WaffleDRCFixes.EXTRA).filter(t => online(t) || WaffleRules.checkSelected(doc,t,options));
    const findings = WaffleDRCFixes.checks(doc,defs,selected);
    WaffleDRCFixes.augment(result,doc,defs,options,findings);
    const local = engine.seed(doc,defs,rules,result.violations,hint.to,hint.outer,hint.library,hint.pours,project,
      {...options,seedOnline:request.seedOnline},undefined,hint.floor);
    const list = local.filter(v => !Object.hasOwn(WaffleDRCFixes.EXTRA,v.type)).concat(findings.filter(v => online(v.type)));
    return {result,pours,list,serials:serials(list),pourSerials:serials(pours),seeded:engine.seeded(),wantsStore:engine.wantsStore()};
  }
  return {check, rememberEnclosure, forget:doc => {boards.delete(doc); enclosures.delete(doc);}};
})();
