"use strict";
// Navigator, connection previews and ERC all use the same compiled mirror.
globalThis.AtriumSchematicWorker = (() => {
  const G = globalThis, projectCaches = new WeakMap();
  let titles;
  function stateFor({project, generation}) {
    let state = projectCaches.get(project);
    if (state?.generation !== generation || !state) {
      const library = project.library;
      state = {generation, library, defs:state?.library === library ? state.defs : new Map(library.map(def => [def.id, def])),
        erc:state?.erc ?? new WeakMap(), topology:new Map(), wire:new WeakMap(), navigator:state?.navigator ?? new Map(), netRows:new Map()};
      projectCaches.set(project, state);
    }
    return state;
  }
  function checkCancelled(signal) {
    if (signal?.aborted) throw Object.assign(Error("The schematic request was superseded."), {name:"AbortError"});
  }
  async function check(project, state, topology, args, signal) {
    const store = G.AtriumUndoStore;
    const v0 = project.documents[0] && store?.documentVersions?.(project.documents[0], project);
    const stamp = v0 ? v0.floor + "/" + v0.library + "/" + v0.project : null;
    const it = G.AtriumERC.steps(project, {cache:state.erc, defs:state.defs, stamp, calculationSnapshot:args.calculationSnapshot,
      compileHierarchy: options => topology(options.scope)});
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
  async function run(operation, args, context) {
    const {project, signal} = context;
    const H = G.AtriumHierarchy, W = G.AtriumSchematicWire, state = stateFor(context);
    const topology = (scope = H.scopeSetting(project)) => {
      if (!state.topology.has(scope)) state.topology.set(scope, H.compileCached(project, {defs:state.defs, scope, publish:false}));
      return state.topology.get(scope);
    };
    checkCancelled(signal);
    if (operation === "schematic-navigator") {
      const compiled = args.schematicsReady === false ? null : topology();
      return G.AtriumNavigatorPanel.workerView(project, state.defs, compiled, args, state.navigator, state.generation);
    }
    if (operation === "schematic-nets") {
      const doc = project.documents[context.store.documentIndex(args.docId)];
      if (doc?.kind !== "schematic") return {rows:[], total:0, classes:[]};
      const N = G.AtriumNetsPanel, key = JSON.stringify([doc.id, args.instanceId]);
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
      return G.AtriumSheetConnections.workerLookup(topology(), args);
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
      titles ??= Object.fromEntries(G.AtriumERC.CHECKS.map(({id,name}) => [id,name]));
      return {hierarchy, result:{...W.erc(result), titles}};
    }
    throw Error("Unknown schematic worker operation.");
  }
  return {run};
})();
