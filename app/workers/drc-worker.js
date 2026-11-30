"use strict";
// Manual and online checks share the ordered board mirror and the same rule engines.
globalThis.AtriumDRCWorker = (() => {
  const onlineMode = {checkMode:"online"}, boards = new WeakMap();
  function check(project, doc, defs, request, changes) {
    const {operation, checkMode, preferences, version} = request;
    globalThis.AtriumPref = {get:(key, fallback) => preferences[key] ?? fallback};
    let state = boards.get(doc);
    if (!state) {
      AtriumSignals.attach(project);
      boards.set(doc, state = {engine:AtriumDRCOnline.create({budget:request.budget}), extras:AtriumDRCFixes.extras()});
    }
    const {engine, extras} = state, options = {project,checkMode,ordered:true};
    const online = type => AtriumRules.checkSelected(doc,type,onlineMode);
    const hint = {...changes,project,ordered:true,from:request.from,to:version?.seq,outer:request.outer,
      library:version?.library,pours:version?.pours,floor:version?.floor};
    if (operation === "certificates") {
      for (const _ of engine.buildStore()) { /* build on the worker */ }
      return {};
    }
    if (operation === "extra") return {findings:AtriumDRCFixes.checks(doc,defs,[request.extra])};
    const rules = AtriumRules.stored(doc,project) || AtriumRules.defaults();
    if (operation === "report") return {result:AtriumDRC.batch(doc,defs,rules,{project,types:request.types})};
    if (operation === "online") {
      const result = engine.update(doc,defs,rules,hint);
      const list = Object.keys(AtriumDRCFixes.EXTRA).some(online) ?
        AtriumDRCFixes.online(doc,defs,result.violations,extras,hint).filter(v => online(v.type)) : result.violations;
      let copper;
      if (request.checkPours && online("clearance")) {
        const session = state.copper ??= AtriumDRCPours.session();
        const steps = AtriumDRCOnline.pourSteps(session,doc,defs,rules,project,version,request.from,changes);
        let step = steps.next();
        while (!step.done) step = steps.next();
        copper = step.value;
      }
      return {...result,complete:result.complete !== false && !copper?.pending,violations:list,pours:copper?.violations,
        seeded:engine.seeded(),wantsStore:engine.wantsStore()};
    }
    options.compiled = AtriumRules.compiled(doc,{rules,defs,project});
    let pours;
    const result = AtriumDRC.batch(doc,defs,rules,{...options,onPours:rows => {pours=rows;}});
    const selected = Object.keys(AtriumDRCFixes.EXTRA).filter(t => online(t) || AtriumRules.checkSelected(doc,t,options));
    const findings = AtriumDRCFixes.checks(doc,defs,selected);
    AtriumDRCFixes.augment(result,doc,defs,options,findings);
    const local = engine.seed(doc,defs,rules,result.violations,hint.to,hint.outer,hint.library,hint.pours,project,
      {...options,seedOnline:request.seedOnline},undefined,hint.floor);
    const list = local.filter(v => !Object.hasOwn(AtriumDRCFixes.EXTRA,v.type)).concat(findings.filter(v => online(v.type)));
    return {result,pours,list,seeded:engine.seeded(),wantsStore:engine.wantsStore()};
  }
  return {check};
})();
