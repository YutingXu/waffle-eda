"use strict";
// The Assembly tab without its looks: what is read, chosen and shown, the edits, and the commands. assembly-view.js draws
// it, assembly-variants-view.js shows the Variants matrix, assembly-3d.js shows it in 3D and assembly-dialogs.js asks.
// All of them get the same tab object. This file makes no DOM elements.
globalThis.WaffleAssemblyUI = (() => {
  const G = globalThis, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows, Jobs = G.WaffleAssemblyJobs;
  const AF = G.WaffleAssemblyFindings, PS = G.WaffleProjectSession, ID = "assembly";
  const t = G.WaffleI18n.define({
    "assembly.title": "Assembly",
    "assembly.changed": "This product changed while the edit was prepared. Try again.",
    "assembly.readonly": "This assembly has rows from a newer Waffle and is read-only.",
    "assembly.variant_active": "Active variant: {name}",
    "assembly.ui.base_design": "Base design",
    "assembly.open_working": "This is the working design of {name}. The product uses Rev {letter}.",
    "assembly.open_missing": "{name} was not found.",
    "assembly.open_other": "The folder you chose is not {name}.",
    "assembly.waive_removed": "Waiver removed.",
    "assembly.waive_title": "Waive problem",
    "assembly.waive_help": "Required for product releases, for example mechanical review accepted the gap.",
    "assembly.load_failed": "Could not read the boards: {reason}"
  });

  let current = null, windowedTableFn = null;
  const DUE = {report: null, boards: [], missing: [], quantities: null, jobs: null, fit: null, poses: null};
  const activeOf = host => { const v = G.Waffle.variants.current(host.project()); return v ? {id: v.id, name: v.name} : null; };
  const variantsOf = host => G.Waffle.variants.list(host.project()).map(({id, name}) => ({id, name}));
  const defaultBuild = host => { const vs = variantsOf(host); return vs.length ? vs.map(v => ({variant: v.id, quantity: 1})) : 1; };

  function normalizeBuild(host, prev) {
    const vs = variantsOf(host);
    if (!vs.length) return typeof prev === "number" && Number.isInteger(prev) && prev >= 1 ? prev : 1;
    const byId = new Map(Array.isArray(prev) ? prev.map(b => [b.variant ?? null, b.quantity]) : []);
    const list = vs.map(v => ({variant: v.id, quantity: Math.max(0, byId.get(v.id) ?? 1)}));
    if (byId.has(null) && byId.get(null) > 0) list.push({variant: null, quantity: byId.get(null)});
    if (!list.some(b => b.quantity > 0) && list.length) list[0].quantity = 1;
    return list;
  }
  const activeBuild = build => Array.isArray(build) ? build.filter(b => b.quantity > 0) : build;
  const sourcesStamp = model => JSON.stringify([...model.sources.values()].map(s => [s.id, s.project?.id, s.project?.path, s.pcb, s.revision, s.supply]).sort());
  // A released revision takes no edit, as a row of a newer Waffle does.
  const lockedOf = host => G.WaffleRevisionRecord.locked(host.project());
  const modelOf = (host, project = host.project()) => { const model = S.read(project); return {...model, readOnly: model.readOnly || lockedOf(host)}; };
  const modelStamp = project => JSON.stringify([G.WaffleRevisionRecord.locked(project), G.Waffle.variants.current(project)?.id ?? null, Rows.clearance(project),
    Object.keys(project || {}).filter(k => /^(?:assembly|interface)\./.test(k)).sort().map(k => [k, project[k]]),
    project?.variants?.map(v => [v.id, v.name]) || [], (project?.releases || []).length]);

  // What is chosen, or null once its row is gone.
  function present(model, chosen) {
    const rows = {instance: model.instances, source: model.sources, mate: model.mates, run: model.runs, part: model.parts}[chosen?.kind];
    return !rows || rows.has(String(chosen.id).split("/")[0]) ? chosen : null;
  }

  function findingsOf(host) {
    const C = G.WaffleChecks;
    if (!C) return {active: [], waived: [], stale: [], diagnostics: [], notes: [], status: null};
    const p = host.project(), rep = C.problemReport(p);
    const isAsm = v => v?.domain === "assembly" || v?.check?.startsWith?.("assembly.");
    const active = (rep.active || []).filter(isAsm);
    const waived = G.WaffleWaivers.match(p, (rep.waived || []).filter(isAsm)).waived; // {violation, waiver, record}: with its reason
    const stale = (rep.stale || []).filter(s => isAsm(s.record || s));
    const spaceMeta = C.meta("project", "assembly-space");
    return {active, waived, stale, diagnostics: spaceMeta?.diagnostics || [], notes: spaceMeta?.notes || [], status: C.status?.("assembly") || null};
  }

  // Why the product takes no edit now, or null.
  const refusal = (host, {model, locked}) => !model.readOnly ? null : locked ? G.WaffleRevisionRecord.message(host.project()) : t("assembly.readonly");
  function makeActions(ctx) {
    const {host, reader, state, life, put, syncFromProject} = ctx;
    // What a dialog asks for: a refusal is an error, which the dialog shows.
    async function apply(edits) {
      const refused = refusal(host, state);
      if (refused) throw Error(refused);
      const now = PS.capture(host, {revision: true, object: false});
      const {label, rows, notes} = await reader.ask("assembly.edit", {product: Jobs.given(host.project()), variant: activeOf(host)?.id ?? null, edits}, {signal: life.signal});
      if (life.signal.aborted) return false;
      if (!now()) throw Error(t("assembly.changed"));
      const keys = Object.keys(rows);
      G.Waffle.editOrThrow(host, () => {
        const p = host.project();
        for (const [key, row] of Object.entries(rows)) { if (row) p[key] = row; else delete p[key]; }
      }, label, [{fields: keys}]);
      if (notes?.length) host.info(notes.join(" "));
      syncFromProject();
      return true;
    }
    // What the tab itself asks for: a refusal is told, the controls show again what is stored, and the answer is false.
    const edit = edits => apply(edits).catch(error => {
      if (life.signal.aborted) return false;
      if (error?.name !== "AbortError") host.info(error.message);
      put({model: {...state.model}});
      return false;
    });

    function switchVariant(id) {
      const p = host.project();
      G.WaffleRevisionRecord.allow(() => G.Waffle.editOrThrow(host, () => G.WaffleVariants.setActive(p, id || null), undefined, [G.WaffleVariants.FIELDS]), p);
      const v = G.Waffle.variants.current(p);
      host.info(t("assembly.variant_active", {name: v ? v.name : t("assembly.ui.base_design")}));
      host.invalidate();
      syncFromProject();
    }

    async function openChild(sourceOrId, target = {}) {
      const src = typeof sourceOrId === "string" ? state.model.sources.get(sourceOrId) : sourceOrId;
      if (!src) return null;
      if (typeof reader.show !== "function") { host.info(src.name + (src.project?.path ? " (" + src.project.path + ")" : "")); return null; }
      try {
        const shown = await reader.show(src, target), {status} = shown, {name} = src, letter = src.revision?.letter;
        if (status === "ready") { if (letter) host.info(t("assembly.open_working", {name, letter})); }
        else if (status !== "cancelled") host.info(status === "missing-project" ? t("assembly.open_missing", {name}) : status === "project-mismatch" ? t("assembly.open_other", {name}) : (await G.WaffleLazy.need("WaffleLinksDesktop")).message(status));
        return shown;
      } catch (error) { if (error?.name !== "AbortError") host.info(error.message); return null; }
    }

    async function waiveFinding(finding) {
      if (!finding || finding.final) return false;
      const now = PS.capture(host, {object: false});
      const [UI, DW, W] = await G.WaffleLazy.need(["WaffleUIKit", "WaffleDRCWaivers", "WaffleWaivers"]);
      if (!now() || life.signal.aborted) return false;
      const targetObjects = () => (finding.places || []).map(pl => ({doc: null, path: pl.path, id: pl.id}));
      const changes = DW.waiverEdits(host, targetObjects, {
        store: () => host.project().waivers,
        hint: () => W.touched(host.project()),
        document: false,
        changed: t("assembly.changed")
      });
      const list = findingsOf(host).active.filter(x => x.check === finding.check);
      const titleText = finding.title || G.WaffleFindings.title(finding.check) || finding.check;
      const lead = finding.text && finding.text !== titleText ? `${titleText} · ${finding.text}` : (finding.text || titleText);
      let waived = false;
      const dlg = DW.ask(G.WaffleShell, UI, host, {
        title: t("assembly.waive_title"),
        lead,
        help: t("assembly.waive_help"),
        finding,
        list,
        required: true,
        commit(note, report, chosen) {
          const items = chosen?.length ? chosen : [finding];
          if (!changes.edit(() => { for (const x of items) W.waive(host.project(), x, {note}); }, report)) return false;
          waived = true;
          put({findings: findingsOf(host)});
          return true;
        }
      });
      await dlg?.done;
      if (waived && !life.signal.aborted) put({findings: findingsOf(host)});
      return waived;
    }

    function removeWaiver(waiverId) {
      if (!waiverId) return false;
      const p = host.project();
      G.Waffle.editOrThrow(host, () => { G.WaffleWaivers.remove(p, waiverId); }, "Remove waiver", G.WaffleWaivers.touched(p));
      host.info(t("assembly.waive_removed"));
      put({findings: findingsOf(host)});
      return true;
    }
    return {apply, edit, switchVariant, openChild, waiveFinding, removeWaiver};
  }

  function makeLoader(ctx) {
    const {host, reader, state, life, put} = ctx;
    let loadedSources = null, refreshSeq = 0, modelGen = 0;
    const inflight = new Map(), fetchSeq = new Map();

    const drop = names => {
      for (const name of names) {
        fetchSeq.set(name, (fetchSeq.get(name) || 0) + 1);
        inflight.delete(name);
      }
    };
    const invalidate = () => {
      modelGen++;
      drop(new Set([...fetchSeq.keys(), ...inflight.keys()]));
    };

    const requestKeyOf = name => {
      const vid = state.variant?.id ?? null;
      if (name === "quantities" || name === "jobs") return JSON.stringify([name, modelGen, activeBuild(state.build)]);
      if (name === "fit" || name === "poses") return JSON.stringify([name, modelGen, vid, state.gap, state.gapSeverity]);
      return JSON.stringify([name, modelGen, vid]);
    };

    async function publishLive(report, fit, gen = modelGen) {
      const p = host.project();
      if (!AF.hasAssemblyRows(p)) return;
      try {
        const live = G.WaffleAssemblyLive || await G.WaffleLazy.need("WaffleAssemblyLive");
        if (life.signal.aborted || host.project() !== p || gen !== modelGen) return;
        const hasPoses = AF.hasAnyPose(p, report ?? state.report ?? state.model);
        const hadSpace = G.WaffleChecks.violations({scope: "project", source: "assembly-space"}).length > 0;
        const spaceOpts = fit ? {fit} : (!hasPoses && report && !hadSpace ? {notChecked: ["placement and clearance"], notes: ["Placement and clearance not checked (boards have no positions)."]} : {});
        live.publish(p, {report: report ?? undefined, ...spaceOpts, reader, loaded: true});
        put({findings: findingsOf(host)});
      } catch (e) { if (!life.signal.aborted && e?.name !== "AbortError") host.info(e.message); }
    }

    async function runReport(seq) {
      const p = host.project(), product = Jobs.given(p), variant = state.variant?.id ?? null, gen = modelGen;
      const ans = await reader.ask("assembly.report", {product, variant}, {signal: life.signal});
      if (life.signal.aborted || seq !== refreshSeq) return null;
      put({report: ans.report, links: ans.links || [], boards: ans.boards || [], missing: ans.missing || [], readAt: Date.now(), error: null});
      await publishLive(ans.report, null, gen);
      if (life.signal.aborted || seq !== refreshSeq) return ans;
      if (state.view === "variants") void fetch("variants");
      if (state.view === "quantities") { void fetch("quantities"); void fetch("jobs"); }
      if (state.view === "3d" || state.view === "overview") void fetch("poses");
      if (AF.hasAnyPose(p, ans.report)) void fetch("fit");
      return ans;
    }

    async function refresh({compare = false, forceLoad = true, quiet = false} = {}) {
      const seq = ++refreshSeq, p = host.project(), model = modelOf(host, p), srcKey = sourcesStamp(model);
      const needsLoad = forceLoad || !!state.reading || loadedSources !== srcKey; // a reading that this one overtakes is not finished
      if (needsLoad) { loadedSources = null; invalidate(); }
      put({model, variant: activeOf(host), productVariants: variantsOf(host), error: null,
        ...(needsLoad ? {reading: {done: 0, total: Math.max(1, model.sources.size), name: ""},
          quantities: null, jobs: null, fit: null, poses: null, variants: null, before: null} : {})});
      if (!model.sources.size && !model.instances.size && !model.parts.size) {
        loadedSources = srcKey;
        put({reading: null, ...DUE, variants: null, before: null, readAt: Date.now(), findings: findingsOf(host)});
        return null;
      }
      try {
        const product = Jobs.given(p);
        if (needsLoad) {
          await reader.load(product, {compare, fresh: forceLoad, signal: life.signal, progress: prog => { if (!life.signal.aborted && seq === refreshSeq) put({reading: prog}); }});
          if (life.signal.aborted || seq !== refreshSeq) return null;
          loadedSources = srcKey;
          put({reading: null});
        }
        const ans = await runReport(seq);
        if (compare && !life.signal.aborted && seq === refreshSeq) void fetch("before");
        return ans;
      } catch (e) {
        if (life.signal.aborted || seq !== refreshSeq || e?.name === "AbortError") return null;
        const msg = e?.message || String(e);
        put({reading: null, error: msg});
        if (!quiet) host.info(t("assembly.load_failed", {reason: msg}));
        return null;
      }
    }

    async function fetch(name, {force = false} = {}) {
      if (life.signal.aborted) return null;
      const reqKey = requestKeyOf(name);
      if (!force && state[name] != null && !inflight.has(name)) return state[name];
      const cur = inflight.get(name);
      if (!force && cur && cur.reqKey === reqKey) return cur.task;
      const p = host.project(), model = S.read(p);
      if (!model.sources.size && !model.instances.size && !model.parts.size) return null;
      const product = Jobs.given(p), variant = state.variant?.id ?? null;
      const seq = (fetchSeq.get(name) || 0) + 1;
      fetchSeq.set(name, seq);
      const task = (async () => {
        try {
          if (loadedSources !== sourcesStamp(model)) {
            await reader.load(product, {compare: name === "before", signal: life.signal});
            if (life.signal.aborted || fetchSeq.get(name) !== seq) return null;
            loadedSources = sourcesStamp(model);
          }
          let value = null;
          if (name === "quantities") value = await reader.ask("assembly.quantities", {product, build: activeBuild(state.build)}, {signal: life.signal});
          else if (name === "jobs") value = await reader.ask("assembly.plan", {product, build: activeBuild(state.build), options: {}}, {signal: life.signal});
          else if (name === "fit") {
            const gen = modelGen;
            if (typeof reader.models === "function") await reader.models(product, {use: "shape", variant, signal: life.signal});
            if (life.signal.aborted || fetchSeq.get(name) !== seq) return null;
            value = await reader.ask("assembly.clearance", {product, variant}, {signal: life.signal});
            if (!life.signal.aborted && fetchSeq.get(name) === seq) await publishLive(null, value, gen);
          } else if (name === "poses") value = await reader.ask("assembly.poses", {product, variant}, {signal: life.signal});
          else if (name === "variants") value = await reader.ask("assembly.variants", {product, all: true}, {signal: life.signal});
          else if (name === "before") {
            await reader.load(product, {compare: true, signal: life.signal});
            if (life.signal.aborted || fetchSeq.get(name) !== seq) return null;
            value = await reader.ask("assembly.ladder", {product}, {signal: life.signal});
          }
          if (life.signal.aborted || fetchSeq.get(name) !== seq) return null;
          put({[name]: value});
          return value;
        } catch (e) {
          if (!life.signal.aborted && e?.name !== "AbortError" && fetchSeq.get(name) === seq) { put({error: e.message}); if (force) host.info(e.message); }
          return null;
        } finally { if (inflight.get(name)?.seq === seq) inflight.delete(name); }
      })();
      inflight.set(name, {reqKey, seq, task});
      return task;
    }

    return {refresh, fetch, invalidate, drop, sourcesMatch: model => loadedSources === sourcesStamp(model), resetLoaded: () => { loadedSources = null; }};
  }

  function create(host) {
    const listeners = new Set(), life = new AbortController(), reader = G.WaffleAssemblySource.open(host);
    const p0 = host.project(), m0 = modelOf(host), clr0 = Rows.clearance(p0);
    const state = {
      model: m0, locked: lockedOf(host), variant: activeOf(host), productVariants: variantsOf(host), reading: null, ...DUE,
      readAt: null, variants: null, before: null, findings: findingsOf(host),
      view: "overview", filter: "all", build: defaultBuild(host), gap: clr0.gap, gapSeverity: clr0.severity,
      chosen: null, error: null
    };
    let changed = null, lastModelKey = modelStamp(p0);
    function put(values) {
      const names = Object.keys(values).filter(k => state[k] !== values[k]);
      if (!names.length) return;
      Object.assign(state, values);
      if (!changed) {
        changed = new Set();
        queueMicrotask(() => { const told = changed; changed = null; if (!life.signal.aborted) for (const fn of listeners) fn(told); });
      }
      for (const name of names) changed.add(name);
    }

    const loader = makeLoader({host, reader, state, life, put});
    function syncFromProject() {
      if (life.signal.aborted) return;
      const p = host.project(), nextKey = modelStamp(p), nextFindings = findingsOf(host);
      if (nextKey === lastModelKey) { put({findings: nextFindings}); return; }
      lastModelKey = nextKey;
      loader.invalidate();
      // The open Assembly tab drives refresh directly; cancel queued background live passes so the reader never runs duplicates.
      for (const id of WaffleFollow.clients()) if (id === "assembly" || id === "assembly-space") WaffleFollow.cancel(id);
      const nextModel = modelOf(host, p), nextVs = variantsOf(host), clr = Rows.clearance(p), nextVariant = activeOf(host);
      const variantChanged = (nextVariant?.id ?? null) !== (state.variant?.id ?? null);
      const nextView = !nextVs.length && state.view === "variants" ? "overview" : state.view;
      put({
        model: nextModel, locked: lockedOf(host), chosen: present(nextModel, state.chosen), variant: nextVariant, productVariants: nextVs, build: normalizeBuild(host, state.build),
        view: nextView, gap: clr.gap, gapSeverity: clr.severity,
        ...(variantChanged && {report: null, boards: [], missing: []}),
        quantities: null, jobs: null, fit: null, poses: null, variants: null, before: null, findings: nextFindings
      });
      void loader.refresh({forceLoad: !loader.sourcesMatch(nextModel)});
    }

    const actions = makeActions({host, reader, state, life, put, syncFromProject});
    const unsubChange = host.on("change", syncFromProject);
    const unsubReplace = host.on("replace", () => { loader.resetLoaded(); syncFromProject(); });
    const unsubChecks = G.WaffleChecks ? G.WaffleChecks.on(() => { if (!life.signal.aborted) put({findings: findingsOf(host)}); }) : null;

    const tab = Object.freeze({
      host, reader, state, signal: life.signal,
      rows: Rows,
      sourceKey: src => G.WaffleAssemblyTree.keyOf(src),
      given: () => Jobs.given(host.project()),
      windowedTable: windowedTableFn,
      set({view = state.view, filter = state.filter, build = state.build, gap = state.gap} = {}) {
        const safeView = view === "variants" && !state.productVariants.length ? "overview" : view;
        // A list names what is built. A variant that it leaves out is not, and stays so.
        if (Array.isArray(build)) build = [...state.productVariants.filter(v => !build.some(b => b.variant === v.id)).map(v => ({variant: v.id, quantity: 0})), ...build];
        const buildChanged = JSON.stringify(build) !== JSON.stringify(state.build), gapChanged = gap !== state.gap;
        if (buildChanged) loader.drop(["quantities", "jobs"]);
        if (gapChanged) loader.drop(["fit"]);
        put({view: safeView, filter, build, gap, ...(buildChanged && {quantities: null, jobs: null}), ...(gapChanged && {fit: null})});
        if (safeView === "variants") void loader.fetch("variants");
        if (safeView === "quantities") { void loader.fetch("quantities"); void loader.fetch("jobs"); }
        if (safeView === "3d") {
          void loader.fetch("poses");
          if (AF.hasAnyPose(host.project(), state.report ?? state.model)) void loader.fetch("fit");
        }
        if (safeView === "overview") void loader.fetch("poses");
      },
      choose: chosen => put({chosen}),
      ...actions,
      refresh: loader.refresh,
      need: loader.fetch,
      ensure: loader.fetch,
      // of: the row that the command is about, where it is not the chosen one.
      command: (id, of) => run(host, id, of),
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    });

    if (m0.sources.size || m0.instances.size || m0.parts.size) queueMicrotask(() => { if (!life.signal.aborted) void loader.refresh({quiet: true}); });
    return {
      tab,
      close() { life.abort(); unsubChange?.(); unsubReplace?.(); unsubChecks?.(); listeners.clear(); G.WaffleAssemblyLive?.detachReader?.(reader); reader.close(); }
    };
  }

  /** Opens the Assembly tab, or focuses it if already open. */
  async function open(host = G.WaffleNavHost) {
    const now = PS.capture(host, {object: false});
    const [, wt] = await G.WaffleLazy.need(["WaffleImportWorkerSource", "WaffleWindowedTable", "WaffleChecks"]);
    windowedTableFn = wt;
    if (!now()) return null;
    if (current && G.WaffleDocViews.isOpen(ID)) { G.WaffleDocViews.show(ID); return current.tab; }
    let view = null;
    G.WaffleDocViews.open(ID, {
      title: t("assembly.title"), icon: "project",
      onClose() { view?.close(); current?.close(); current = null; },
      mount(box) { current = create(host); view = G.WaffleAssemblyView.mount(box, current.tab); }
    });
    return current?.tab ?? null;
  }

  // What a command is about when it is not told: the chosen row, or the only one there is.
  const only = rows => rows.size === 1 ? [...rows.keys()][0] : null;
  const mateId = tab => tab.state.chosen?.kind === "mate" ? tab.state.chosen.id : only(tab.state.model.mates);
  const sourceId = tab => {
    const c = tab.state.chosen;
    if (c?.kind === "source") return c.id;
    if (c?.kind === "instance") return Rows.settled(tab.state.model.instances.get(String(c.id).split("/")[0]) ?? {}, tab.state.variant?.id ?? null).source ?? null;
    return only(tab.state.model.sources);
  };
  const D = () => G.WaffleLazy.need("WaffleAssemblyDialogs");
  const COMMANDS = {
    "assembly": () => {},
    "assembly-add-board": async tab => (await D()).addBoard(tab),
    "assembly-add-part": async tab => (await D()).addPart(tab),
    "assembly-connect": async tab => (await D()).connect(tab),
    "assembly-copy-pairing": async (tab, id = mateId(tab)) => (await D()).copyPairing(tab, id),
    "assembly-review-update": async (tab, id = sourceId(tab)) => (await D()).reviewUpdate(tab, id),
    "assembly-contacts": async (tab, id = sourceId(tab)) => (await D()).contacts(tab, id),
    "assembly-publish-connector": async tab => (await D()).contacts(tab, null),
    "assembly-locate": async (tab, id = sourceId(tab)) => (await D()).locate(tab, id),
    "assembly-build-numbers": async tab => (await D()).changeBuildNumbers(tab),
    "assembly-release": async tab => (await D()).release(tab),
    "assembly-releases": async tab => (await D()).releases(tab)
  };

  // These only look. A dialog that could save nothing does not open.
  const READS = new Set(["assembly", "assembly-build-numbers", "assembly-release", "assembly-releases"]);

  const running = new Set(); // a second press while a command still reads what its dialog shows does nothing

  async function run(host, id, of) {
    if (running.has(id)) return;
    running.add(id);
    try {
      const tab = await open(host), refused = tab && !READS.has(id) && refusal(host, tab.state);
      if (refused) throw Error(refused);
      if (tab && COMMANDS[id]) await COMMANDS[id](tab, of);
    }
    catch (error) { if (error?.name !== "AbortError") host.info(error.message); }
    finally { running.delete(id); }
  }

  G.WaffleNavCommon.ready(host => {
    for (const id of ["assembly", "assembly-add-board", "assembly-connect", "assembly-copy-pairing", "assembly-review-update", "assembly-locate", "assembly-release"]) {
      host.registerAction(id, () => run(host, id));
    }
  });

  return Object.freeze({open, current: () => current?.tab ?? null});
})();
