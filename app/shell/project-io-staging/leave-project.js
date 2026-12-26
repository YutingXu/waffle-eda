"use strict";
// Leave project: the one transaction behind every switch to another project (open, import, new, close, restore,
// join). Every place that holds unsaved work registers a participant with an explicit order, and the switch asks
// each in turn: fields being edited (committed, as their blur would), editor tabs, review-note drafts, notebook
// editors, foreign drafts, then the project's own save prompt.
//
//   const t = WaffleLeaveProject.begin(host, {reason, settled, confirmClean, prompt})
//   if (!await t.ask()) return false;      // the user kept the project (every participant was told: keep)
//   ... load the destination ...
//   if (!await t.ready() || !t.current()) return false;   // asks again about work changed since its answer
//   <the synchronous switch>; t.commit();  // destructive effects (delete a recovery copy, release drafts) run now
//   finally t.cancel();                    // no-op after commit
//
// In a detached window a transaction that would put another project there, or none, is refused at once: ask() answers
// false. The window itself can close.
//
// Prompts only record answers. An answer holds for the state it was given about: ready() calls every participant
// again, and one whose work changed since (edits made while the destination loaded) asks again. ready() returns
// only after a full pass that needed no prompt, so the caller commits in the same task as the last check. A
// cancel at any step calls keep() on every participant. Nothing is deleted before commit().
//
// reason: "switch" (default), "activate" (another open project), "close-project", "close" (the window), "arrival" (a
// detached window's first project), or a switch that keeps the same project, which asks nobody: "branch" (an
// undo-tree branch), "mirror" (a workspace window's refresh), "save-reopen" (a Save reopening its own folder).
// settled (the replaceProject force option): the caller has already settled the project's own unsaved changes, so
// foreign drafts and the save prompt do not ask; tabs, notes and notebook editors still do.
// confirmClean: the save prompt asks even when the project is clean ("Replace current project?").
// prompt({dirty, name}) -> true when the project may go (it may save first); the save prompt participant calls it.
// t.current(): the project being left is still the editor's (a same-project replace keeps it current).
//
//   WaffleLeaveProject.register(name, {order, ask(t), unsaved?(t), label?(t), keep?(t), commit?(t)}) -> unregister
//     ask returns true, false or a promise of one. Asked again with nothing changed, it answers at once (no promise).
//     unsaved(t) says, at once and asking nobody, whether ask(t) would ask about unsaved work; a participant without
//     it never asks (it commits its input, as the Constraint Manager does).
//   WaffleLeaveProject.unsaved(host, o) -> the name of the first participant that holds unsaved work a switch made
//     with options o would ask about, or null. For a step that changes the project but cannot wait for an answer (an
//     undo or redo of an Open), which then does not happen.
//   WaffleLeaveProject.holding(host, o) -> what that participant holds, as its label(t) names it for the user ("Rules
//     and constraints", a symbol's name), "the open editor" when it has none, or null. Install update refuses with it.
//   WaffleLeaveProject.draft(name, order, {state(t), message, label?, discard?(t)}): a participant for one piece of unsaved
//     input. state() is a token for it, or null; confirm(message) asks once per token; discard runs at commit.
//   WaffleLeaveProject.order: {input, tabs, notes, notebook, foreign, project}; same(reason); notebookDialogs().
globalThis.WaffleLeaveProject = (() => {
  const G = globalThis, participants = new Map();
  const order = Object.freeze({input: 0, tabs: 10, notes: 20, notebook: 30, foreign: 40, project: 50});
  const SAME = new Set(["branch", "mirror", "save-reopen"]);
  const same = reason => SAME.has(reason);
  const ordered = () => [...participants.entries()].sort((a, b) => a[1].order - b[1].order || (a[0] < b[0] ? -1 : 1)).map(e => e[1]);

  function register(name, p) {
    const entry = {...p, name, order: typeof p.order === "string" ? order[p.order] : p.order};
    if (!Number.isFinite(entry.order) || typeof entry.ask !== "function") throw Error("A leave-project participant needs an order and ask().");
    participants.set(name, entry);
    return () => { if (participants.get(name) === entry) participants.delete(name); };
  }
  function draft(name, at, {state, message, label, discard}) {
    return register(name, {order: at, label: typeof label === "function" ? label : () => label,
      unsaved: t => !t.sameProject && !t.inactive && state(t) != null,
      ask(t) {
        if (t.sameProject || t.inactive) return true;
        const s = state(t);
        if (s == null || t.answers.get(name) === s) return true;
        if (typeof G.confirm === "function" && !G.confirm(typeof message === "function" ? message(t) : message)) return false;
        t.answers.set(name, state(t));
        return true;
      },
      commit(t) { if (t.answers.has(name)) discard?.(t); }});
  }

  // An editor's own close and the window/project close use the same question. Saving the tab
  // can itself dirty the project. A discard lasts only for this draft and this attempt to leave.
  let editors = 0;
  function editor(dialog, {name, state, save, reveal}) {
    const id = "editor:" + ++editors;
    let dirty = false, typing = null;
    const attached = () => dialog.open && dialog.isConnected;
    const unsaved = () => !!typing?.isConnected || state() != null;
    const notify = () => G.WaffleNavHost.syncHostDirty();
    function sync() {
      const next = unsaved();
      if (dirty !== next) { dirty = next; if (reveal) notify(); }
      return next;
    }
    function settle(answers = new Map()) {
      typing?.blur();
      const asked = state();
      if (asked == null || answers.get(id) === asked) return true;
      reveal?.();
      // Saving another project can temporarily detach this tab while the question is open.
      return G.WaffleLazy.need("WaffleDocTabs").then(T => attached() && T.askSave(name())).then(async choice => {
        if (!attached()) return false;
        // Discard covers only the draft shown. Ask again for newer work, even
        // when the caller closes this editor directly without a transaction.
        if (state() !== asked) return choice === "discard" && settle(answers);
        if (choice === "save") return await save() !== false;
        if (choice !== "discard") return false;
        answers.set(id, asked);
        return true;
      });
    }
    async function tryClose() {
      const answers = new Map();
      while (await settle(answers)) {
        if (!dialog.open) return;
        const now = state();
        if (now == null || now === answers.get(id)) { dialog.close(); return; }
      }
    }
    dialog.requestClose = tryClose;
    dialog.unsaved = unsaved;
    if (reveal) {
      const live = t => !t.sameProject && !t.inactive && attached();
      const off = register(id, {order: "tabs", label: name,
        unsaved: t => live(t) && unsaved(), ask: t => !live(t) || settle(t.answers)});
      // A text field may write its value only on blur, after the native quit request.
      dialog.addEventListener("input", e => {
        if (e.target === G.document.activeElement && e.target.matches("input:not([type=checkbox]),textarea")) {
          typing = e.target;
          sync();
        }
      }, true);
      dialog.addEventListener("focusout", e => { if (typing === e.target) { typing = null; sync(); } }, true);
      dialog.addEventListener("close", () => { off(); notify(); }, {once: true});
    }
    return {tryClose, settle, sync};
  }

  // Standard Save / Don’t save / Cancel prompt shared by Close Project and native window close. Resolves "Save",
  // "Don’t Save" (the value its callers compare, whatever the label says), "Cancel" or null. Focus starts on Cancel.
  async function confirmSave(name) {
    const label = name || "Untitled", S = G.WaffleShell;
    if (S?.dialog && typeof document !== "undefined") {
      const p = document.createElement("p");
      p.textContent = "Your changes to “" + label + "” are lost if you close it without saving.";
      return S.dialog({title: "Save changes to “" + label + "” before closing?", body: [p], className: "close-project-dialog",
        actions: [{label: "Don’t save", value: "Don’t Save"}, {label: "Cancel", role: "dismiss", focus: true}, {label: "Save", role: "primary"}]}).done;
    }
    return G.confirm?.("Close " + label + " without saving?") ? "Don’t Save" : null;
  }

  // Save All, including the first save of a new or imported project, uses the active
  // journal and file session. A temporary activation must not commit the close answers.
  async function saveForClose(host, session) {
    if (!session || session.disposed) return false;
    const owner = host.activeSession(), away = session !== owner;
    const {project, projectEpoch, imported} = session;
    const active = () => host.activeSession() === session && !session.disposed && session.projectEpoch === projectEpoch;
    const resume = away ? G.WaffleDocViews?.parkForClose() : null;
    let saved = false;
    try {
      if (away) {
        // No other draft may be discarded by the temporary project switch.
        const held = holding(host, {reason: "activate", settled: true});
        if (held) { host.info("Finish editing " + held + " before saving " + session.name + "."); return false; }
        if (!await host.activateProject(session.id) || !active() ||
            session.project !== project || session.imported !== imported) return false;
      }
      saved = await host.saveAll() !== false && active() && !host.isDirty();
    } finally {
      try {
        if (away && active()) await host.activateProject(owner.id);
      } finally { resume?.(); }
    }
    return saved && host.activeSession() === owner;
  }

  // What every participant reads of a switch (its reason, the session it leaves, the answers given so far).
  function transaction(host, o, stateOf) {
    const reason = o.reason || "switch";
    const session = o.session || host?.activeSession?.() || null;
    const isInactive = () => !!(o.session && host?.activeSession && o.session !== host.activeSession());
    const targetRevision = () => isInactive()
      ? (session?.authoredRevision ?? session?.revision ?? 0)
      : (host?.authoredRevision?.() ?? host?.revision?.() ?? 0);
    return {host, reason, session, get inactive() { return isInactive(); }, get revision() { return targetRevision(); },
      sameProject: same(reason), settled: !!o.settled, confirmClean: !!o.confirmClean, prompt: o.prompt || null,
      answers: new Map(), get state() { return stateOf(); }};
  }
  function first(host, o) {
    const t = transaction(host, o, () => "open");
    for (const p of ordered()) if (p.unsaved?.(t)) return {p, t};
    return null;
  }
  function unsaved(host, o = {}) { return first(host, o)?.p.name ?? null; }
  function holding(host, o = {}) {
    const found = first(host, o);
    return found ? found.p.label?.(found.t) || "the open editor" : null;
  }

  function begin(host, o = {}) {
    let state = "open", stale = false;
    const t = transaction(host, o, () => state);
    let startProject = o.session?.project;
    // Another project replacing this one ends the transaction; a same-project replace keeps it.
    // Session-targeted transactions survive focus switches between open projects (including promotion to active)
    // and only go stale if that session is closed or replaced by another project object.
    const off = host?.on?.("replace", detail => {
      if (detail?.sameProject) {
        if (o.session && !t.inactive) startProject = o.session.project;
        return;
      }
      if (o.session) { if (o.session.project !== startProject) stale = true; }
      else stale = true;
    });
    const each = fn => { for (const p of ordered()) try { fn(p); } catch (error) { G.console?.error?.(error); } };
    t.current = () => state === "open" && !stale && host?.canLeave?.(t) !== false && (!o.session || !o.session.disposed && (!host?.session || host.session(o.session.id) === o.session));
    t.cancel = () => { if (state !== "open") return; state = "cancelled"; off?.(); each(p => p.keep?.(t)); };
    t.commit = () => { if (state !== "open") return; state = "committed"; off?.(); each(p => p.commit?.(t)); };
    async function pass(final) {
      for (;;) {
        let waited = false;
        for (const p of ordered()) {
          if (!t.current()) { t.cancel(); return false; }
          let ok;
          try {
            ok = p.ask(t);
            if (ok && typeof ok.then === "function") { waited = true; ok = await ok; }
          } catch (error) { host?.info?.(error.message); ok = false; }
          if (ok === false || !t.current()) { t.cancel(); return false; }
        }
        // A prompt took time: work may have changed meanwhile, so the final pass runs again until none asks.
        if (!final || !waited) return true;
      }
    }
    t.ask = () => pass(false);
    t.ready = () => pass(true);
    // A detached window shows one document of the main window's project. Another project there could take no edit, and the
    // next change in the main window would drop it.
    if (!same(t.reason) && !["arrival", "close"].includes(t.reason) && G.WaffleProjectWindowClient?.isMirror?.()) {
      host?.info?.("Open, create and close projects in the main window.");
      t.cancel();
    }
    return t;
  }

  // The project's own unsaved changes, last: the caller's prompt (Save, Don't Save, Cancel), once per state.
  // An unsaved foreign import's review (foreign-drafts.js) is this project's prompt.
  const ownPrompt = t => !(t.sameProject || t.settled ||
    (t.inactive ? !!t.session?.needsForeignReview?.() : !!G.WaffleForeignDrafts?.needsReview?.(t.host)));
  const isDirty = t => t.inactive ? !!t.session?.isDirty?.() : !!t.host.isDirty?.();
  register("project", {order: order.project, unsaved: t => ownPrompt(t) && !!t.prompt && isDirty(t), ask(t) {
    if (!ownPrompt(t)) return true;
    const h = t.host;
    const dirty = isDirty(t), held = t.answers.get("project");
    // An answer covers the revision shown. Edits made while the dialog or save was pending must be checked again.
    const key = (dirty ? "dirty:" : "clean:") + t.revision;
    if (!dirty && (!t.confirmClean || held) || held === key) return true;
    if (!t.prompt) return true;
    const name = (t.inactive ? t.session?.name : h.project?.()?.name) || "Untitled";
    return Promise.resolve(t.prompt({dirty, name})).then(ok => {
      if (ok) t.answers.set("project", key);
      return !!ok;
    });
  }});

  // Notebook dialogs that have no undo of their own until Apply: an open one asks once, and closes at commit.
  const DIALOGS = [["math-editor", "equation"], ["notebook-image-dialog", "image"], ["sw-editor", "sheet widget"], ["calculation-dialog", "calculation"]];
  const notebookDialogs = () => DIALOGS.flatMap(([cls, label]) => [...(G.document?.querySelectorAll?.("dialog." + cls + "[open]") || [])].map(dialog => ({dialog, label})));
  draft("notebook-dialogs", order.notebook, {
    state: () => notebookDialogs()[0]?.dialog || null,
    message: () => "Discard the changes in the open " + notebookDialogs()[0].label + " editor?",
    label: () => "the open " + notebookDialogs()[0].label + " editor",
    discard: () => { for (const {dialog} of notebookDialogs()) try { dialog.close(); } catch { /* already closed */ } }
  });

  return Object.freeze({begin, unsaved, holding, register, draft, editor, same, order, notebookDialogs, confirmSave, saveForClose});
})();
