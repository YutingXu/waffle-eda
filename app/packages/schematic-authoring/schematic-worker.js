"use strict";
// Navigator, connection previews and ERC all use the same compiled mirror.
globalThis.WaffleSchematicWorker = (() => {
  const G = globalThis, projectCaches = new WeakMap();
  let titles;
  function stateFor({project, generation}) {
    let state = projectCaches.get(project);
    if (state?.generation !== generation || !state) {
      const library = project.library;
      state = {generation, library, defs:state?.library === library ? state.defs : new Map(library.map(def => [def.id, def])),
        erc:state?.erc ?? new WeakMap(), sent:state?.sent ?? new Map(), topology:new Map(), wire:new WeakMap(), navigator:state?.navigator ?? new Map(), netRows:new Map(),
        insights:state?.insights};
      projectCaches.set(project, state);
    }
    return state;
  }
  function checkCancelled(signal) {
    if (signal?.aborted) throw Object.assign(Error("The schematic request was superseded."), {name:"AbortError"});
  }
  async function drain(it, signal) {
    let until = performance.now() + 8;
    for (;;) {
      checkCancelled(signal);
      const step = it.next();
      if (step.done) return step.value;
      if (performance.now() >= until) {
        await new Promise(resolve => setTimeout(resolve, 0));
        until = performance.now() + 8;
      }
    }
  }
  function check(project, state, topology, args, signal) {
    const store = G.WaffleUndoStore;
    const v0 = project.documents[0] && store?.documentVersions?.(project.documents[0], project);
    const stamp = v0 ? v0.floor + "/" + v0.library + "/" + v0.project : null;
    return drain(G.WaffleERC.steps(project, {cache:state.erc, redate:false, defs:state.defs, stamp, calculationSnapshot:args.calculationSnapshot,
      compileHierarchy: options => topology(options.scope)}), signal);
  }
  async function insights(args, {project, store, signal}, state) {
    const doc = project.documents[store.documentIndex(args.docId)];
    if (doc?.kind !== "schematic") throw Error("The schematic is no longer loaded.");
    const I = G.WaffleI18n;
    if (args.locale !== I.locale()) {
      // Insights are worded in the language they were found in.
      state.insights?.reset();
      if (args.catalogue) I.add(args.locale, args.catalogue);
      await I.setLocale(args.locale);
      checkCancelled(signal);
      G.WaffleInsightsSch.install();
      G.WaffleInsightsIntent.install();
    }
    const engine = state.insights ??= G.WaffleInsights.engine(), since = engine.state(doc.id)?.at;
    // documents: a sheet's checks read the board, so its objects count as well.
    const result = await drain(engine.update(project, doc, state.defs, {store, settle:false}, {
      ...args.options, prefs:false, documents:true,
      sheetChanged: d => {
        const change = store.recordedChanges(d, since);
        return !change.ids || change.ids.size > 0;
      }
    }), signal);
    return {...result, insights:result.insights.map(({fix, ...row}) =>
      fix?.command ? {...row, fix:{label:fix.label, command:fix.command}} : row)};
  }
  async function run(operation, args, context) {
    const {project, signal} = context;
    const H = G.WaffleHierarchy, W = G.WaffleSchematicWire, state = stateFor(context);
    const topology = (scope = H.scopeSetting(project)) => {
      if (!state.topology.has(scope)) state.topology.set(scope, H.compileCached(project, {defs:state.defs, scope, publish:false}));
      return state.topology.get(scope);
    };
    checkCancelled(signal);
    if (operation === "schematic-insights") return insights(args, context, state);
    if (operation === "schematic-navigator") {
      const compiled = args.schematicsReady === false ? null : topology();
      return G.WaffleNavigatorPanel.workerView(project, state.defs, compiled, args, state.navigator, state.generation);
    }
    if (operation === "schematic-nets") {
      const doc = project.documents[context.store.documentIndex(args.docId)];
      if (doc?.kind !== "schematic") return {rows:[], total:0, classes:[]};
      const N = G.WaffleNetsPanel, key = JSON.stringify([doc.id, args.instanceId]);
      let entry = state.netRows.get(key);
      if (!entry) {
        const rows = N.summary(doc, state.defs, {hierarchy:topology(), instanceId:args.instanceId})
          .map(({compiled, ...row}) => ({...row, compiled:!!compiled}));
        entry = {rows, classes:[...new Set(rows.map(row => row.cls).filter(Boolean))].sort()};
        state.netRows.set(key, entry);
      }
      const filter = args.filter?.cls && !entry.classes.includes(args.filter.cls) ? {...args.filter, cls:""} : args.filter;
      return {rows:N.filterRows(entry.rows, filter), total:entry.rows.length, classes:entry.classes};
    }
    if (operation === "schematic-connections") {
      return G.WaffleSheetConnections.workerLookup(topology(), args);
    }
    if (operation === "schematic-live") {
      const compiled = args.hierarchy === false ? null : topology();
      if (compiled && !state.wire.has(compiled)) state.wire.set(compiled, W.hierarchy(compiled, context.store));
      let hierarchy = compiled && state.wire.get(compiled);
      if (args.check && hierarchy && context.progress) {
        context.progress({hierarchy});
        hierarchy = null;
      }
      const result = args.check ? await check(project, state, topology, args, signal) : null;
      checkCancelled(signal);
      if (!result) return {hierarchy, result:null};
      titles ??= Object.fromEntries(G.WaffleERC.CHECKS.map(({id,name}) => [id,name]));
      // The findings of the pass the page holds and of this one: the next pass sends only what differs from either.
      const held = args.from && state.sent.get(args.from);
      state.sent.clear();
      if (held) state.sent.set(args.from, held);
      if (args.pass) state.sent.set(args.pass, result.messages);
      return {hierarchy, result:{...W.erc(result, held), titles}};
    }
    throw Error("Unknown schematic worker operation.");
  }
  return {run};
})();
