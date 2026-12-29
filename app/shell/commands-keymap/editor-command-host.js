"use strict";
// Loaded by Preferences only when the profile opts into a Butter feature.
(() => {
  const G = globalThis, B = G.WaffleButter, L = G.WaffleLazy, prefs = G.WafflePrefs;
  const commands = new Map(), modules = new Map();
  const key = feature => "butter." + feature;
  const enabled = feature => B.state(feature).enabled;
  const metadata = feature => G.WaffleButterCatalog[feature];
  const unsupported = message => {throw Object.assign(Error(message), {code:"unsupported_command"});};
  const writeGrant = Symbol("first-party editor command");

  // The Ask AI, Query, Macros and Links surfaces (butter-intel-ui.js) load only with their flags.
  const intel = new Set(["ai", "query", "macros", "links"]);
  function intelSurfaces(feature) {
    if (!intel.has(feature) || !enabled(feature) && !G.WaffleIntelUI) return;
    L.register("WaffleIntelUI", {scripts:["shell/workbench/workspace-tools.js"], css:["shell/workbench/workspace-tools.css"], deps:["WaffleQueryPresentation"]});
    L.need("WaffleIntelUI").then(ui => G.WaffleNavCommon?.ready(() => ui.install(feature)), error => G.WaffleNavHost?.info(error.message));
  }
  let datasheetInspectorObserver = null, datasheetHostListener = false;
  function syncDatasheets(on) {
    datasheetInspectorObserver?.disconnect(); datasheetInspectorObserver = null;
    const menu = G.document?.querySelector("#sub-window-panels .submenu-items");
    const existingItem = menu?.querySelector('[data-dock-target="datasheet"]');
    const inspector = G.document?.getElementById("inspector");
    if (!on) {
      existingItem?.remove();
      inspector?.querySelector("[data-butter-datasheet]")?.remove();
      if (G.WaffleDock?.register) {
        if (G.WaffleDock.panels?.().some(p => p.id === "datasheet"))
          G.WaffleDock.register({id:"datasheet", title:"Datasheet", area:"right", action:null});
      } else if (Array.isArray(G.WaffleDockPending)) {
        G.WaffleDockPending = G.WaffleDockPending.filter(s => s?.id !== "datasheet");
      }
      return;
    }
    G.WaffleNavCommon?.ready?.(host => {
      if (!enabled("datasheets")) return;
      const items = G.document?.querySelector("#sub-window-panels .submenu-items");
      if (items && !items.querySelector('[data-dock-target="datasheet"]')) {
        const btn = G.WaffleNavCommon.elWithAttributes("button", "Datasheet", null, {
          type:"button", role:"menuitemcheckbox", "aria-checked":"false", "data-action":"butter.datasheets.reader", "data-dock-target":"datasheet", "data-checkable":"true", "data-checked":"false"
        });
        items.append(btn);
      }
      // Opting out leaves the panel registered with action:null, so opting in always (re)registers it with its
      // action; otherwise Window › Panels › Datasheet would do nothing. Dock registration merges by id.
      const spec = {id:"datasheet", title:"Datasheet", area:"right", action:"butter.datasheets.reader"};
      if (G.WaffleDock?.register) G.WaffleDock.register(spec);
      else if (!(G.WaffleDockPending ||= []).some(s => s?.id === "datasheet")) G.WaffleDockPending.push(spec);
      const placeRow = () => {
        const insp = G.document?.getElementById("inspector");
        if (!insp) return;
        if (!enabled("datasheets")) { insp.querySelector("[data-butter-datasheet]")?.remove(); return; }
        const sel = host.selection?.() || [], d = host.doc?.(), p = host.project?.();
        const one = sel.length === 1 ? host.selectedItems ? host.selectedItems()[0] : d?.items?.find(i => i.id === sel[0]) : null;
        const item = one?.kind === "part" ? one : null;
        if (!item) { insp.querySelector("[data-butter-datasheet]")?.remove(); return; }
        const sec = insp.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");
        const target = sec?.querySelector(":scope > .ui-collapse > .ui-collapse-content") || sec;
        if (!target) return;
        const link = Object.values(p?.links || {}).find(l => (l.source?.objectId === item.def || l.source?.objectId === item.id) &&
          (l.label === "Datasheet" || l.target?.kind === "datasheet"));
        const ref = link ? (p?.datasheets || []).find(r => r.id === link.target?.objectId) : null;
        const page = link ? Number(/page=(\d+)/.exec(link.target?.fragment || "")?.[1] || 1) : 1;
        const sheet = (ref?.id || "") + ":" + page, sig = item.id + ":" + sheet;
        const cur = target.querySelector(":scope > [data-butter-datasheet]");
        if (cur?.dataset.butterDatasheet === sig) return;
        // The row shows the datasheet and its page, and nothing of the part: for another part with the same
        // one it stands, and says which part it is for.
        if (cur?._sheet === sheet) { cur.dataset.butterDatasheet = sig; return; }
        insp.querySelector("[data-butter-datasheet]")?.remove();
        const label = ref ? (ref.title || "Datasheet") + (page > 1 ? " · p. " + page : "") : "Assign…";
        const tip = ref ? "Open " + (ref.title || "datasheet") + " in Datasheet Reader" : "Open Datasheet Reader to link a datasheet";
        const btn = G.WaffleUI.nativeButton(label, () => {
          const current = G.WaffleProjectSession.capture(host, {document:true, revision:true}), [part] = host.selection();
          L.need("WaffleDatasheetReader").then(r => {
            const selected = host.selection();
            if (!current() || selected.length !== 1 || selected[0] !== part) return;
            return ref ? r.openLink({id:ref.id, page}) : r.openForSelection();
          }).catch(e => host.info?.(e.message));
        }, "", "", {size:"sm"});
        btn.dataset.tooltip = tip;
        const row = G.WaffleNavCommon.appendPropertyRow(target, "Datasheet", null, btn);
        row.dataset.clip = "";
        row.dataset.butterDatasheet = sig; row._sheet = sheet;
      };
      if (inspector) {
        datasheetInspectorObserver = new MutationObserver(placeRow);
        datasheetInspectorObserver.observe(inspector, {childList:true});
        placeRow();
      }
      if (!datasheetHostListener) {
        datasheetHostListener = true;
        // (After an edit Properties is brought up to date in the frame, and the row follows it there.)
        host.on?.("change", placeRow, {frame: true});
        // Properties took another part without rebuilding its sections (editor.js showForm).
        host.on?.("properties", placeRow);
      }
    });
  }

  function syncViewsPanel() {
    const on = enabled("slides") || enabled("savedViews"), label = enabled("savedViews") ? "Views" : "Slides";
    if (typeof document !== "undefined") {
      const menu = document.querySelector("#sub-window-panels .submenu-items");
      if (menu) {
        let item = menu.querySelector('[data-dock-target="views"]');
        if (!on) item?.remove();
        else {
          if (!item) {
            item = document.createElement("button");
            item.type = "button";
            item.setAttribute("role", "menuitemcheckbox");
            item.dataset.action = "views-panel";
            item.dataset.dockTarget = "views";
            item.dataset.checkable = "true";
            item.setAttribute("aria-checked", "false");
            item.dataset.checked = "false";
            menu.append(item);
          }
          delete item.dataset.label;
          item.textContent = label;
        }
      }
    }
    const spec = {id: "views", title: label, area: "right", action: on ? "views-panel" : null};
    if (G.WaffleDock?.register) {
      if (on || G.WaffleDock.panels().some(p => p.id === "views")) G.WaffleDock.register(spec);
    } else {
      if (Array.isArray(G.WaffleDockPending)) G.WaffleDockPending = G.WaffleDockPending.filter(s => s?.id !== "views");
      if (on) (G.WaffleDockPending ||= []).push(spec);
    }
  }
  // The user's press approves what a command needs no arguments to do: write its file, or act in the editor.
  // Reads and edits give their result to a caller, so here they would plan and show nothing. The drop receiver runs
  // the drop commands itself, on what was dropped.
  const actsAlone = (feature, spec) => feature !== "drop" && !B.argumentSchema(spec).required?.length &&
    (spec.kind === "output" || spec.kind === "state" && spec.editorMode === "write");
  // A command whose result needs a surface runs there: the steps of a stopped recording open in the macro editor.
  const surfaceRuns = {
    "butter.macros.record-stop": () => L.need("WaffleIntelUI").then(ui => ui.view("macros")).then(ui => ui.stopRecording())
  };
  function sync(feature) {
    intelSurfaces(feature);
    if (feature === "slides" || feature === "savedViews") syncViewsPanel();
    if (feature === "datasheets") syncDatasheets(enabled(feature));
    for (const handle of commands.get(feature) ?? []) handle.dispose();
    commands.delete(feature);
    if (!enabled(feature) || !Object.hasOwn(G.WaffleButterCatalog, feature)) return;
    if (feature === "windows" && G.WaffleHost?.workspaceWindow)
      L.need("WaffleProjectWindowClient").then(client => G.WaffleNavCommon?.ready(() => client.install()),
        error => G.WaffleNavHost?.info(error.message));
    const descriptor = metadata(feature), handles = [];
    for (const spec of descriptor.commands) {
      if (!B.eligible(spec, "editor")) continue;
      const id = key(feature) + "." + spec.id, acts = actsAlone(feature, spec);
      handles.push(G.WaffleKeymap.registerCommand({id, action:id, title:spec.title, category:descriptor.title,
        palette:acts, run(args = {}) {
        if (!enabled(feature)) return;
        const host = G.WaffleNavHost, say = message => {if (message) host?.info(message);};
        if (!acts) return say(B.argumentSchema(spec).required?.length ? "This command requires arguments."
          : spec.title + " runs from its panel, a macro or an MCP client, not from a key.");
        void G.WaffleProjectSession.attempt(host, async () => {
          if (surfaceRuns[id]) return surfaceRuns[id]();
          const {result, exported} = await B.run(id, args, {mode:"write", grant:writeGrant});
          say(B.failure(result)?.message ?? result.message ?? (exported && "Exported " + exported));
        });
      }}));
    }
    surfaces(descriptor, handles);
    commands.set(feature, handles);
  }

  // Interfaces of the documents family: lazy, and registered only
  // while their feature is on. Each opens from the palette and Window › Panels once used.
  const editorActionHandlers = {
    "butter.savedViews.panel": m => m.toggle("views"),
    "butter.savedViews.capture-current": (m, current) => m.open("views").then(() => current() && m.captureView()),
    "butter.slides.panel": m => m.toggle("slides"),
    "butter.slides.present": (m, current, from) => m.open("slides").then(() => current() && m.presentSlides(from)),
    "butter.datasheets.reader": m => m.toggle(),
    "butter.datasheets.open-pdf": m => m.choose()
  };
  function surfaces({feature, title, editorActions}, handles) {
    if (!editorActions?.length) return;
    L.register("WaffleViewsPanel", {scripts:["packages/slides-views/views-panel.js"], deps:["WaffleDocsFamily", "WaffleUIKit", "WaffleSlides"]}, ["views-panel"]);
    for (const action of editorActions) {
      const id = key(feature) + "." + action.id, handle = editorActionHandlers[id];
      if (!handle) unsupported("No editor handler for " + id + ".");
      const run = chosen => {
        if (!enabled(feature)) return;
        const current = G.WaffleProjectSession.capture(G.WaffleNavHost, {document:true});
        L.need(action.module).then(m => current() && handle(m, current, chosen)).catch(error => G.WaffleNavHost?.info(error.message));
      };
      G.WaffleNavCommon?.ready?.(host => host.registerAction?.(id, run));
      handles.push(G.WaffleKeymap.registerCommand({id, action:id, title:action.title, category:title, run}));
    }
  }

  async function load(descriptor, spec) {
    const feature=descriptor.feature;
    if (!modules.has(feature)) {
      const name = "WaffleButterFeature_" + feature;
      L.register(name, {scripts:[descriptor.editorHandler]});
      modules.set(feature, name);
    }
    await L.need([...(descriptor.modules?.editor ?? []), ...(spec.modules?.editor ?? [])]);
    await L.need(modules.get(feature));
  }

  async function dispatch(descriptor, spec, args, options) {
    const host = G.WaffleNavHost, source = options.source ?? "editor", feature = descriptor.feature;
    if (!host || !["editor","macro","extension"].includes(source)) unsupported("Butter editor commands are unavailable.");
    const editorDesign = source === "editor" && (spec.kind === "edit" || spec.kind === "output" || feature === "query");
    if (editorDesign) host.putMoveBack?.();
    const PS = G.WaffleProjectSession, project = host.project(), revision = host.revision(), authored = PS.authoredRevision(host), documentId = host.currentId(), selection = host.selection();
    const workspace = host.fileSession?.() ?? project;
    const allowWrite = options.grant === writeGrant && source === "editor";
    const mode = B.check(spec, args, source, options.mode, allowWrite);
    await load(descriptor, spec);
    if (!enabled(feature)) throw Object.assign(Error("This Butter feature is disabled."), {code:"butter_disabled"});
    const sameWorkspace = () => enabled(feature) && workspace === (host.fileSession?.() ?? host.project());
    // What an extension or user edit/output command read during a move may have been taken back since. (move-end says whether it changed the design.)
    let moved = false;
    const guarded = source === "extension" || editorDesign;
    const midMove = () => moved || guarded && !!host.drag?.()?.before;
    const current = () => {
      if (!sameWorkspace()) return false;
      if (spec.workspaceRead === true) return true;
      if (midMove()) return false;
      if (project !== host.project()) return false;
      // Made for the document and selection it was called with. (A pour that lands is no edit.)
      if (spec.kind === "output") return PS.authoredRevision(host) === authored;
      if (revision !== host.revision()) return false;
      if (documentId !== host.currentId()) return false;
      const now = host.selection();
      return now.length === selection.length && now.every((id, index) => id === selection[index]);
    };
    const check = spec.kind === "output" ? G.WaffleProjectSession.exportCheck(current) :
      message => { if (!current()) throw Object.assign(Error(message), {code:"stale_source"}); };
    const proposalAPI = spec.kind === "edit" ? await L.need("WaffleProposal") : null;
    // An extension runs commands by itself: one that loaded while a move was taken up waits for its end.
    if (source === "extension") await options.atRest?.(() => {});
    check("The project or selection changed while opening this command.");
    const signal = {get aborted() {return !current();}};
    async function planCommand(id, args, input = {}) {
      const {descriptor:target, spec:command} = B.resolve(id, "macro");
      B.check(command,args,"macro","plan",false);
      await load(target,command);
      if (!current() || !enabled(target.feature)) unsupported("The macro command is no longer current.");
      return B.invoke(target.feature,command,args,{source:"macro",mode:"plan",scope:workspace,
        project:input.project ?? project,documentId:input.documentId ?? documentId,selection:input.selection ?? selection,
        revision,signal,isCurrent:() => current() && enabled(target.feature)}, B.requireSuccess);
    }
    const off = guarded && host.on?.("move-end", changed => { moved ||= changed; });
    const run = () => B.invoke(feature, spec, args, {source, project, revision, mode, allowWrite, scope:workspace, isCurrent:current,
      signal, plan:planCommand,
      documentId, selection}, async (receipt, {ops, file, commit}) => {
      const stateWrite = spec.kind === "state" && mode === "write", transitioned = stateWrite && spec.editorTransition === true;
      if (!transitioned && !(stateWrite && sameWorkspace())) check("The project changed during this Butter command.");
      if (ops?.length) {
        const proposal = proposalAPI.guarded(project, receipt.command, ops);
        await proposalAPI.ready(proposal, project);
        check("The project changed during this Butter command.");
        const prepared = proposalAPI.prepare(project, proposal, G.Waffle.validate);
        if (mode === "write") {
          if (allowWrite && options.beforeCommit) {
            options.beforeCommit();
            check("The project changed before applying this Butter command.");
          }
          let edit;
          const accepted = prepared.apply((change, touched, scope) => edit = host.edit(change, spec.title, touched, scope));
          // (A detached window has the edit once the main window took it: what comes next may be about what it made.)
          const made = !accepted ? false : edit?.shown ? await edit.shown : true;
          if (!made || made.changed) throw Object.assign(Error("This Butter edit cannot change the current project."), {code:"read_only"});
        } else if (mode === "proposal") receipt.proposal = proposal;
      }
      if (ops) receipt.changes = ops.length;
      if (file) {
        const payload = B.filePayload(file);
        receipt.saved = await host.exportFile(file.name, payload);
        if (receipt.saved !== false) receipt.exported = file.name;
      }
      if (feature === "ai" && spec.id === "ask" && receipt.result.proposal) {
        const binding = G.WaffleAIProvidersDesktop.requestBinding(current);
        G.WaffleAI.bindEditorProposal(receipt.result.proposal,{host,project,revision,documentId,...binding});
      }
      commit();
      if (source === "editor") B.report(workspace,spec,args,receipt);
      return receipt;
    });
    try { return await run(); } finally { if (off) off(); }
  }

  B.bind(dispatch);
  // Available only to first-party workbench handlers after a real user approval.
  globalThis.WaffleButterEditor = Object.freeze({apply: (id, args, {beforeCommit}={}) =>
    B.run(id, args, {mode:"write", grant:writeGrant,beforeCommit})});
  prefs.on("butter.", ({key:changed}) => sync(changed.slice(7)));
  for (const feature of Object.keys(G.WaffleButterCatalog)) if (enabled(feature)) sync(feature);
})();
