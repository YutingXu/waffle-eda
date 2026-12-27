"use strict";
// The Assembly tab without its looks: what is read, chosen and shown, the edits, and the commands. assembly-view.js draws
// it, assembly-3d.js shows it in 3D and assembly-dialogs.js asks. All of them get the same tab:
//
//   tab.host                the editor (WaffleNavHost)
//   tab.reader              WaffleAssemblySource.open(host): the only way to the worker and to the children
//   tab.state               read-only to everybody but this file:
//     model                 WaffleAssembly.read(project): the rows, always of the open product as it is now
//     variant               the active variant of the project as {id, name}, null for the base design. Every answer below is for it. The tab has
//                           no other: its switch is the one of the status bar (WaffleVariantsUI)
//     reading               null, or {done, total, name} while children are read
//     report, boards, missing   the answer of assembly.report, null until there is one. report.tree is the whole tree, also what is not installed
//     readAt                the time of the last read
//     quantities, jobs      the answers of assembly.quantities and assembly.plan for build, null when they are due again
//     fit                   the answer of assembly.clearance for gap, null when it is due again
//     variants              the answer of assembly.variants, for the view of that name
//     before                the answer of assembly.ladder: what must be released first
//     view                  "connections" | "variants" | "quantities" | "3d". variants only when the product has some
//     filter                "all" | "problems"
//     build                 how many products: a number, or [{variant: id | null, quantity}] of a product with variants
//     gap                   the clearance in mm
//     chosen                null, or {kind: "source" | "instance" | "mate" | "run" | "cable" | "part", id, contact?: {instance, contact}}. id is
//                           the path in report.tree; a path with a "/" is inside a product: it is shown and not edited here
//   tab.set({view, filter, build, gap})     changes what is shown
//   tab.choose(chosen | null)               the one selection of the lists, the table, the connector face and the 3D view
//   tab.edit(edits) -> Promise<boolean>     edits of WaffleAssembly.edit, together one undo step
//   tab.refresh() -> Promise                reads every child again
//   tab.need("quantities" | "jobs" | "fit" | "variants" | "before") asks for an answer that is null, once
//   tab.command(id)                         runs one of the tab's commands
//   tab.on(fn(names: Set of the state's fields that changed)) -> stop()
//   tab.signal                              aborted when the tab closes
globalThis.WaffleAssemblyUI = (() => {
  const G = globalThis, S = G.WaffleAssembly, ID = "assembly", LATER = "This part of the Assembly tab is not built yet.";
  const t = G.WaffleI18n.define({"assembly.title": "Assembly"});
  let current = null;
  const DUE = {report: null, boards: [], missing: [], quantities: null, jobs: null, fit: null}, activeOf = host => { const v = G.Waffle.variants.current(host.project()); return v && {id: v.id, name: v.name}; };

  function create(host) {
    const listeners = new Set(), life = new AbortController(), reader = G.WaffleAssemblySource.open(host);
    const state = {model: S.read(host.project()), variant: activeOf(host), reading: null, ...DUE, readAt: null, variants: null, before: null, view: "connections", filter: "all", build: 1, gap: 1, chosen: null};
    let changed = null;
    // What changed is told once in a microtask, however many fields one step sets.
    function put(values) {
      const names = Object.keys(values).filter(k => state[k] !== values[k]);
      if (!names.length) return;
      Object.assign(state, values);
      if (!changed) { changed = new Set(); queueMicrotask(() => { const told = changed; changed = null; if (!life.signal.aborted) for (const fn of listeners) fn(told); }); }
      for (const name of names) changed.add(name);
    }
    const later = () => Promise.reject(Error(LATER));
    const tab = Object.freeze({host, reader, state, signal: life.signal,
      set({view = state.view, filter = state.filter, build = state.build, gap = state.gap}) {
        put({view, filter, build, gap, ...(build !== state.build && {quantities: null, jobs: null}), ...(gap !== state.gap && {fit: null})});
      },
      choose: chosen => put({chosen}),
      edit: _edits => later(), refresh: later, need: _name => later(),
      command: id => run(host, id),
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    });
    return {tab, close() { life.abort(); listeners.clear(); reader.close(); }};
  }

  /** Opens the tab, or shows it. */
  async function open(host = G.WaffleNavHost) {
    const now = G.WaffleProjectSession.capture(host, {object: false});
    await G.WaffleLazy.need("WaffleImportWorkerSource");   // a page opened from a file starts the worker from it
    if (!now()) return null;
    let view = null;
    G.WaffleDocViews.open(ID, {title: t("assembly.title"), icon: "project", onClose() { view?.close(); current?.close(); current = null; }, mount(box) {
      current = create(host);
      view = G.WaffleAssemblyView.mount(box, current.tab);
    }});
    return current?.tab ?? null;
  }
  const mate = tab => tab.state.chosen?.kind === "mate" ? tab.state.chosen.id : null, source = tab => tab.state.chosen?.kind === "source" ? tab.state.chosen.id : tab.state.model.instances.get(tab.state.chosen?.id)?.source ?? null;
  const D = () => G.WaffleLazy.need("WaffleAssemblyDialogs");
  const COMMANDS = {
    "assembly": () => {},
    "assembly-add-board": async tab => (await D()).addBoard(tab),
    "assembly-connect": async tab => (await D()).connect(tab),
    "assembly-copy-pairing": async tab => (await D()).copyPairing(tab, mate(tab)),
    "assembly-review-update": async tab => (await D()).reviewUpdate(tab, source(tab)),
    "assembly-locate": async tab => (await D()).locate(tab, source(tab)),
    "assembly-release": async tab => (await D()).release(tab)
  };
  async function run(host, id) {
    try { const tab = await open(host); if (tab) await COMMANDS[id](tab); }
    catch (error) { if (error.name !== "AbortError") host.info(error.message); }
  }
  G.WaffleNavCommon.ready(host => { for (const id of Object.keys(COMMANDS)) host.registerAction(id, () => run(host, id)); });
  return Object.freeze({open});
})();
