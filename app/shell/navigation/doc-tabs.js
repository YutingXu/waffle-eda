"use strict";
// WaffleDocTabs: closing document tabs, as Altium's document tab menu (lazy; prefetched when the editor is
// idle, so each document's saved state is known from the start). Used by the tab context menu
// (context-menu.js explorer) and by Close Document (Ctrl/⌘+F4, ⌘W in the Mac and VS Code presets).
//
//   close   the clicked tab            others  every other tab in its strip
//   right   the tabs to its right      left    the tabs to its left
//   all     every tab in the strip     kind    Close All <type> Documents (Schematic, PCB, …)
//   saved   the tabs without unsaved changes
//
// A strip is the document strip, or one split pane's strip (split-tabs.js): Left, Right, Others and All count
// in the strip the tab was clicked in. Closing never removes a document from the project: in the document
// strip the tab is hidden (Reopen Closed Document, the Projects panel and Ctrl+Tab bring it back); in a pane
// strip it leaves that pane. When the document strip is left empty, the Start Page opens; the shown document's
// tab returns when it closes. Tabs cannot be pinned, so no tab is exempt from Others, Left, Right or All.
//
// Unsaved changes: the documents in a batch that have changes since the last save and leave every strip are
// listed once, in one dialog, as Altium's "Confirm Save for N Documents": each has a Save box (ticked); Save
// all / Save selected saves the project file (one file holds every document, so other documents' changes are
// saved with it), Don't save takes each unticked document back to its saved state (one undo step), and Cancel
// (or Escape) closes nothing. A document added since the last save has no saved state: Don't save closes its
// tab and the changes stay in the project, unsaved.
//
//   WaffleDocTabs.pick(cmd, id, ids, kindOf, saved) -> ids to close (pure)
//   WaffleDocTabs.run(host, cmd, {id, pane}) -> Promise<boolean>: false when cancelled
//   WaffleDocTabs.modified(id) -> boolean;  kindName(kind) -> "Schematic", "PCB", …
//   WaffleDocTabs.askSave(name) -> Promise<"save"|"discard"|null>: the same question for one named document or editor
globalThis.WaffleDocTabs = (() => {
  const KINDS = {schematic: "Schematic", pcb: "PCB", drawing: "Draftsman", panel: "Panel", library: "Library", schlib: "Schematic Library",
    pcblib: "PCB Library", rules: "Rules", compare: "Compare"};
  const kindName = k => KINDS[k] || (k ? k[0].toUpperCase() + k.slice(1) : "Other");
  const D = () => globalThis.document, V = () => globalThis.WaffleVSKeys, ST = () => globalThis.WaffleSplitTabs;
  globalThis.WaffleI18n?.define?.({"tabs.closed": "Closed {name}", "tabs.closed_n": "Closed {count} documents",
    "tabs.kept": "{name} has no saved copy to go back to: its changes stay in the project, unsaved.",
    "tabs.confirm_one": "Save changes to “{name}” before closing?", "tabs.confirm_n": "Save changes to {count} documents before closing?",
    "tabs.other_revision": "The saved copy belongs to another revision. Your edits are still open.",
    "tabs.lost_one": "Your changes to “{name}” are lost if you close it without saving.",
    "tabs.lost_n": "These documents have unsaved changes. Untick a document to close it without saving.",
    "tabs.one_file": "Saving writes the project file, with the changes in every document.", "tabs.none_saved": "Every open document has unsaved changes."});
  const t = (k, a) => globalThis.WaffleI18n?.t?.(k, a) ?? k;

  function pick(cmd, id, ids, kindOf = () => "", saved = () => false) {
    const at = ids.indexOf(id);
    if (cmd === "close") return at < 0 ? [] : [id];
    if (cmd === "others") return ids.filter(x => x !== id);
    if (cmd === "right") return at < 0 ? [] : ids.slice(at + 1);
    if (cmd === "left") return at < 0 ? [] : ids.slice(0, at);
    if (cmd === "all") return ids.slice();
    if (cmd === "kind") { const k = kindOf(id); return ids.filter(x => kindOf(x) === k); }
    if (cmd === "saved") return ids.filter(x => saved(x));
    return [];
  }

  // ------------------------------------------------------------------ saved state
  // The last clean moment (a save, an open, a clean derive) as a moment of the undo journal
  // (WaffleUndoStore.savedMark): no copy of any document is kept. The journal tells which documents
  // changed since (savedChanges, at a cost of the records between) and reads one as it was then
  // (savedView). null, or a moment the journal no longer holds: unknown, so every document counts as
  // changed while the project is unsaved.
  let host = null, base = null, baseFor = null, pending = 0, pendingIdle = false, captureGen = 0;
  const bases = new WeakMap(), pendingImports = new WeakMap(), U = () => globalThis.WaffleUndoStore;
  function cancelCapture() {
    if (!pending) return;
    if (pendingIdle) globalThis.WaffleIdle?.cancel?.(pending);
    else clearTimeout(pending);
    pending = 0; pendingIdle = false;
  }
  function capture(gen = captureGen, freshImport = false) {
    pending = 0; pendingIdle = false;
    if (gen !== captureGen) return;
    const p = host?.project?.();
    const allowImport = freshImport && !!p && !bases.has(p) && !!host.importSession?.() && !host.fileSession?.()?.imported?.restored;
    if (!host || host.folderProject?.() || (host.isDirty?.() && !allowImport)) {
      if (baseFor !== p) { base = null; baseFor = null; }
      return;
    }
    const undo = U();
    if (!undo) {
      // The journal loads with the tabs (editor-demand.js); the moment is taken when it is there.
      const authRev = host.authoredRevision?.();
      if (allowImport) pendingImports.set(p, authRev);
      globalThis.WaffleLazy?.need?.("WaffleUndoStore").then(() => {
        if (gen === captureGen && !pending && host?.project?.() === p && host.authoredRevision?.() === authRev) capture(gen, allowImport);
      }, () => {});
      return;
    }
    if (allowImport) pendingImports.delete(p);
    // (the journal records the open project; one it does not record yet starts with this state)
    const r = globalThis.WaffleJournal.root();
    const mark = (allowImport || r == null || r === p) ? undo.savedMark(p) : null;
    base = mark ? {mark, draft: WaffleRevisionRecord.draftState(p)} : null; baseFor = base ? p : null;
    if (base) bases.set(p, base);
  }
  function captureImport(h = host) {
    if (h) attach(h);
    const p = host?.project?.();
    if (!host || !p || bases.has(p) || host.folderProject?.() || !host.importSession?.() || host.fileSession?.()?.imported?.restored) return;
    captureGen++; cancelCapture();
    capture(captureGen, true);
  }
  const later = () => {
    if (pending) return;
    const I = globalThis.WaffleIdle, gen = captureGen;
    if (I?.idle) { pendingIdle = true; pending = I.idle(() => capture(gen), {timeout: 500}); }
    else { pendingIdle = false; pending = setTimeout(() => capture(gen), 0); }
  };
  const current = () => base && baseFor === host?.project() && globalThis.WaffleJournal?.root() === baseFor ? base : null;
  // The project at the saved moment, or null.
  const savedView = () => { const b = current(); return b ? U().savedView(b.mark) : null; };
  function modified(id) {
    const folder = host?.folderProject?.();
    if (folder) return folder.modified(id);
    if (!host?.isDirty?.()) return false;
    const b = current(), changed = b && host.docById(id) ? U().savedChanges(b.mark) : null;
    return !changed || changed.has(id);
  }

  // ------------------------------------------------------------------ strips
  const mainTabs = () => [...(D()?.querySelectorAll("#document-tabs [data-tab]") || [])].filter(n => !n.hidden).map(n => n.dataset.tab);
  const split = () => (host?.panes?.() || []).length > 1 && ST()?.groups;
  function strip(pane) {
    const g = split();
    if (g && pane != null) return g[pane] || [];
    return mainTabs();
  }
  // Where a keyboard close applies: the active pane while split, else the document strip.
  function activePane() { const g = split(); if (!g) return null; const k = (host.panes() || []).findIndex(p => p.active); return k < 0 ? 0 : k; }
  // The documents that detached windows hold: a tab of one here is there while the main window shows it.
  const detached = () => globalThis.WaffleProjectWindowClient?.detachedTabs() ?? new Set();
  // Documents that stay open somewhere after these leave strip `pane`.
  function stillOpen(ids, pane) {
    const other = detached(), g = pane == null ? null : split(), shown = g && host.panes()[1 - pane]?.docId;
    for (const id of g?.[1 - pane] || []) other.add(id);
    if (shown) other.add(shown);
    return new Set(ids.filter(id => other.has(id)));
  }

  // ------------------------------------------------------------------ the unsaved dialog
  // The save question: Don't save · Cancel · Save (all, selected); rows are the documents to tick when there are several.
  // It guards unsaved work, so it keeps main's keys: with one document focus starts on Cancel and Enter keeps the work
  // (the owner decides one rule for every such prompt); with several it starts on the first document's box.
  // -> "save", "discard" or null (cancelled)
  async function ask(title, lost, rows = [], boxes = []) {
    const S = globalThis.WaffleShell;
    if (!S?.dialog) return globalThis.confirm?.(title) ? "save" : null;
    const el = (tag, text, cls) => { const n = D().createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
    const body = [el("p", lost), ...rows];
    if (!host?.folderProject?.()) body.push(el("p", t("tabs.one_file"), "side-note"));
    let choice = null;
    const one = !boxes.length;
    const actions = [{label: "Don’t save", run: () => { choice = "discard"; }}, {label: "Cancel", role: "dismiss", focus: one, run: () => { choice = null; }},
      {label: one ? "Save" : "Save all", role: "primary", run: () => { choice = "save"; }}];
    const dlg = S.dialog({title, body, className: "doc-tabs-dialog", actions});
    const primary = actions[2].button;
    for (const b of boxes) b.addEventListener("change", () => { const all = boxes.every(x => x.checked), none = !boxes.some(x => x.checked);
      if (primary) { primary.textContent = all ? "Save all" : none ? "Close without saving" : "Save selected"; } });
    await dlg.done;
    return choice;
  }
  // One document or editor by name (a Library editor tab's ×): the same question.
  const askSave = name => ask(t("tabs.confirm_one", {name}), t("tabs.lost_one", {name}));
  // -> {save: [ids], discard: [ids]} or null (cancelled)
  async function confirm(ids, reviewed) {
    const docs = ids.map(id => host.docById(id)).filter(Boolean);
    if (!docs.length) return {save: [], discard: []};
    const one = docs.length === 1, name = docs[0].name || "Untitled", boxes = [], rows = [];
    if (!one) {
      // The documents as option rows on the text edge: the box, the name, and the kind as the row's meta.
      const K = await WaffleLazy.need("WaffleUIKit"), list = D().createElement("div");
      if (!reviewed()) return null;
      for (const d of docs) {
        const row = K.checkbox(d.name || "Untitled", {checked: true, meta: kindName(d.kind)}), box = row.querySelector("input");
        box.dataset.doc = d.id; list.append(row); boxes.push(box);
      }
      rows.push(list);
    }
    const choice = one ? await askSave(name) : await ask(t("tabs.confirm_n", {count: docs.length}), t("tabs.lost_n"), rows, boxes);
    if (!choice) return null;
    if (choice === "discard") return {save: [], discard: docs.map(d => d.id)};
    const keep = one ? new Set([docs[0].id]) : new Set(boxes.filter(b => b.checked).map(b => b.dataset.doc));
    return {save: docs.filter(d => keep.has(d.id)).map(d => d.id), discard: docs.filter(d => !keep.has(d.id)).map(d => d.id)};
  }
  // Don't Save: each document goes back to its saved state, in one undo step. Its fields are put back as
  // the journal reads them at the saved moment; an item that did not change since is the live object, so
  // the edit names only the items that differ (those it brings back and those it takes out).
  // -> ids without a saved copy, or null when the batch must stop
  async function revert(ids, current, edit) {
    const refuse = () => { host.info(t("tabs.other_revision")); return null; };
    const folder = host.folderProject?.();
    if (folder) {
      // The folder reads each saved owner before calling edit. Do not continue a
      // batch after a refused restore or absorb a later edit into its approval.
      const kept = [];
      for (const id of ids) {
        let attempted = false;
        const target = {docById:host.docById, edit(...args) { attempted = true; return edit(...args); }};
        const restored = await globalThis.WaffleFolderProjectUI.revertOwner(folder, id, target);
        if (restored === null && current()) return refuse();
        if (!current() || !restored && attempted) return null;
        if (!restored) kept.push(id); // A new document has no saved owner to apply.
      }
      return kept;
    }
    if (base && baseFor === host.project() && !WaffleRevisionRecord.returnsToDraft(base.draft, baseFor)) return refuse();
    const view = savedView(), saved = new Map(), none = [];
    for (const id of ids) { const s = host.docById(id) && view?.doc(id); if (s) saved.set(id, s); else none.push(id); }
    if (saved.size) {
      const told = [];
      for (const [id, s] of saved) {
        const d = host.docById(id), was = Array.isArray(d.items) ? d.items : [], now = Array.isArray(s.items) ? s.items : [];
        const live = new Set(was), then = new Set(now);
        told.push({doc: d, items: [...now.filter(x => !live.has(x)), ...was.filter(x => !then.has(x))], fields: true});
      }
      if (edit(Waffle.locks.declared("restored", () => {
        for (const [id, s] of saved) {
          const d = host.docById(id), copy = {...s};
          for (const k of Object.keys(d)) delete d[k];
          Object.assign(d, copy);
        }
      }), "Don’t Save", told) === false) return null;
    }
    return none;
  }

  // ------------------------------------------------------------------ closing
  function hideMain(ids) {
    const K = V(), now = host.currentId();
    K?.hide?.(ids);
    if (!ids.includes(now)) return;
    const next = (K?.order?.() || mainTabs()).find(id => !ids.includes(id));
    if (next) { host.selectDocument(next); return; }
    // The strip is empty: the Start Page, as Altium's Home; the shown document's tab returns when it closes.
    const active = WaffleProjectSession.capture(host);
    const back = () => { if (active() && !mainTabs().length) K?.show?.(host.currentId()); };
    const L = globalThis.WaffleLazy;
    if (!L?.need) { back(); return; }
    L.need("WaffleStartPage").then(S => { if (!active()) return; const d = S.open(); if (d?.addEventListener) d.addEventListener("close", back, {once: true}); else back(); }, back);
  }
  function closeIn(pane, ids) {
    const session = host.folderProject?.(), held = detached();
    if (session) session.setView({openTabs:(session.localState.openTabs || []).filter(id => held.has(id) || !ids.includes(id))});
    if (pane == null) { hideMain(ids); return; }
    const T = ST(), shown = host.panes()[pane]?.docId;
    // The shown tab last, so the pane moves to a remaining tab once.
    for (const id of [...ids.filter(x => x !== shown), ...ids.filter(x => x === shown)]) T.closeTab(pane, id);
  }
  // A detached window closes with its tab, which goes back to the main window: the document has nothing to ask. What is
  // typed is kept, and an editor open there asks, as when the window is closed.
  async function closeWindow(windows, tab) {
    if (await host.commitFields() === false) return false;
    const leave = globalThis.WaffleLeaveProject.begin(host, {reason: "close", settled: true});
    try {
      if (!await leave.ready()) return false;
      await windows.returnTabs({tab});
      return true;
    } finally { leave.cancel(); }
  }
  let busy = false;
  async function run(h, cmd, o = {}) {
    if (h) attach(h);
    if (busy) return false;
    const pane = o.pane != null && split() ? +o.pane : o.pane === undefined ? activePane() : null;
    const id = o.id || host.currentId(), list = strip(pane);
    const kindOf = x => host.docById(x)?.kind || "", ids = pick(cmd, id, list, kindOf, x => !modified(x));
    if (!ids.length) { if (cmd === "saved") host.info(t("tabs.none_saved")); return true; }
    busy = true;
    try {
      const windows = globalThis.WaffleProjectWindowClient;
      if (windows?.isMirror?.()) return await closeWindow(windows, ids[0]);
      const open = stillOpen(ids, pane), ask = ids.filter(x => !open.has(x) && modified(x));
      if (ask.length) {
        const session = WaffleProjectSession.capture(host);
        const stamp = () => WaffleProjectSession.capture(host, {revision:true});
        let reviewed = stamp();
        const current = () => session() && reviewed();
        const r = await confirm(ask, current);
        if (!r || !current()) return false;
        const restore = (...args) => {
          if (!current() || host.edit(...args) === false) return false;
          reviewed = stamp();
          return true;
        };
        const kept = r.discard.length ? await revert(r.discard, current, restore) : [];
        if (!kept || !current()) return false;
        if (r.save.length) {
          // First Save adopts a folder and new objects in the same session and epoch.
          const first = !host.folderProject?.() && WaffleProjectSession.hold(host);
          const saved = await host.saveProject?.({only:r.save});
          if (saved === false) return false;
          if (!current()) {
            const folder = host.folderProject?.();
            if (!first || saved !== true || first()?.id !== host.activeProjectId() || !folder ||
                host.isDirty() || !ids.every(id => folder.getDocumentRef(id))) return false;
          }
          if (r.save.some(modified)) return false;
        }
        for (const x of kept) host.info(t("tabs.kept", {name: host.docById(x)?.name || ""}));
      }
      closeIn(pane, ids);
      const name = host.docById(ids[0])?.name || "";
      host.info(ids.length > 1 ? t("tabs.closed_n", {count: ids.length}) : t(pane == null ? "keys.closed_document" : "tabs.closed", {name}));
      return true;
    } finally { busy = false; }
  }

  function attach(h) {
    if (host === h) return;
    host = h;
    h.on?.("dirty", v => { captureGen++; cancelCapture(); if (!v) later(); });
    // (A project shown is no edit: the saved moment its "replace" asked for is still to take.)
    h.onEdit?.(d => { if (d?.source !== "pours") { pendingImports.delete(h.project()); captureGen++; cancelCapture(); } });
    h.on?.("replace", () => {
      captureGen++; cancelCapture();
      const p = h.project();
      base = bases.get(p) || null; baseFor = base ? p : null;
      if (!base && p && pendingImports.has(p)) {
        if (h.authoredRevision?.() === pendingImports.get(p)) capture(captureGen, true);
        else pendingImports.delete(p);
      } else if (!base && !h.isDirty?.()) later();
    });
    capture();
  }
  if (globalThis.WaffleNavHost) attach(globalThis.WaffleNavHost); else globalThis.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({pick, run, modified, kindName, capture, captureImport, attach, askSave});
})();
