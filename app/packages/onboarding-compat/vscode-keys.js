"use strict";
// WaffleVSKeys: the workbench side of the VS Code keys (docs/shortcuts.md "VS Code keys"). Lazy;
// prefetched once the editor is idle so the document history is recorded from the start.
//
//   quick-open        Ctrl/⌘+P (VS Code preset), the palette's search-everything mode
//   doc-next/prev     Ctrl+Tab / Ctrl+Shift+Tab: hold Ctrl, tap Tab through recent documents, release to switch
//   close-document    Ctrl/⌘+F4 (and Ctrl/⌘+W in the VS Code preset): hides the tab; the document stays in the project
//   reopen-document   Ctrl/⌘+Shift+T in the VS Code preset
//   focus-projects    Ctrl/⌘+Shift+E
//   rename-object     F2: the selection's Designator, label text or Net field in Properties
//   cheatsheet        Ctrl/⌘+? : a cheat sheet overlay built from the live key map and preset
globalThis.WaffleVSKeys = (() => {
  const doc = globalThis.document, KM = () => globalThis.WaffleKeymap;
  // Translatable text (docs/translating.md): each English string is defined once under "keys.<slug>".
  const defined = new Set();
  // i18n-inv: a "keys.*" key is looked up as is; in another locale the English catalogue is loaded, and
  // an English string uses the key it was extracted under.
  let inv = null;
  function t(s, a) {
    if (/^keys\.\w+$/.test(s)) return globalThis.WaffleI18n?.t?.(s, a) ?? s;
    const E = globalThis.WaffleI18n?.catalogue?.("en");
    if (E && !inv) { inv = new Map(); for (const k in E) if (k.startsWith("keys.") && !inv.has(E[k])) inv.set(E[k], k); }
    if (inv?.has(s)) return globalThis.WaffleI18n.t(inv.get(s), a);
    const I = globalThis.WaffleI18n;
    if (!I?.define) return a ? s.replace(/\{(\w+)\}/g, (m, n) => a[n] ?? m) : s;
    const k = "keys." + s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
    if (!defined.has(k)) { defined.add(k); I.define({[k]: s}); }
    return I.t(k, a);
  }
  // i18n-defs: messages with placeholders, and lower-case ones (docs/translating.md).
  globalThis.WaffleI18n?.define?.({"keys.after_keys": "After {keys}",
    "keys.closed_document": "Closed {name}. It stays in the project; reopen it from Projects or with Reopen closed document.",
    "keys.cheatsheet_foot": "{escape}[ or {key}] closes · the list follows your key map and preset", "keys.more": "more…"});
  // Rendered text in these roots is matched against the catalogue, so a live language switch updates it.
  globalThis.WaffleI18n?.scope?.(".vsk-switch, .kcs-dialog", ["keys"]);
  function el(tag, cls, text) { return WaffleNavCommon.classedElement(doc, tag, cls, text); }
  let host = null;
  const info = m => { try { host?.info?.(m); } catch {} };
  const docs = () => host?.project?.()?.documents || [];
  const tabOf = id => doc.querySelector('#document-tabs [data-tab="' + CSS.escape(id) + '"]');

  // ------------------------------------------------------------------ document history
  const fallbackTabs = {mru: [], closed: []};
  function tabsState() {
    const ts = host?.activeSession?.()?.tabState;
    return ts ? (ts.vsk ??= {mru: [], closed: []}) : fallbackTabs;
  }
  function noteDocument() {
    const st = tabsState();
    const id = host?.currentId?.(); if (!id) return;
    const ids = new Set(docs().map(d => d.id));
    st.mru = [id, ...st.mru.filter(x => x !== id && ids.has(x))];
    st.closed = st.closed.filter(x => ids.has(x) && x !== id);
    const tab = tabOf(id); if (tab?.hidden) tab.hidden = false;
  }
  // A native folder may contain hydrated owners with no open tab.
  function openTabs() {
    const byId = new Map(docs().map(d => [d.id,d]));
    return [...doc.querySelectorAll("#document-tabs [data-tab]")].flatMap(tab =>
      !tab.hidden && byId.has(tab.dataset.tab) ? [byId.get(tab.dataset.tab)] : []);
  }
  // Open documents, most recent first, then the rest in tab order.
  function order() {
    const open = openTabs().map(d => d.id), mru = tabsState().mru;
    return [...mru.filter(id => open.includes(id)), ...open.filter(id => !mru.includes(id))];
  }

  // ⌘1…⌘8 go to that document tab and ⌘9 to the last one, as in Safari and Chrome (Modern (Mac) preset).
  function docTab(n) {
    const open = openTabs(), d = n >= 9 ? open.at(-1) : open[n - 1];
    if (!d) { info(t("There is no document tab {n}.", {n})); return; }
    if (d.id !== host.currentId()) host.selectDocument(d.id);
  }
  // ------------------------------------------------------------------ Ctrl+Tab switcher
  let sw = null;
  function switcher(step) {
    const list = order();
    if (list.length < 2) { info(t("Only one document is open.")); return; }
    if (!sw) {
      const box = el("div", "ui-popover vsk-switch"), ul = el("ul", "ui-list");
      ul.setAttribute("role", "listbox"); ul.setAttribute("aria-label", t("Open documents"));
      box.append(el("div", "vsk-switch-head", t("Open documents · release the keys to switch, Esc to cancel")), ul); doc.body.append(box);
      sw = {box, ul, list, at: 0};
      const up = e => { if (e.key === "Control" || e.key === "Meta" || e.key === "Alt") finish(true); };
      const key = e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); } else if (e.key === "Enter") { e.preventDefault(); finish(true); } };
      sw.off = () => { removeEventListener("keyup", up, true); removeEventListener("keydown", key, true); };
      addEventListener("keyup", up, true); addEventListener("keydown", key, true);
      box.addEventListener("pointerdown", e => { const li = e.target.closest?.("[data-doc]"); if (li) { e.preventDefault(); sw.at = sw.list.indexOf(li.dataset.doc); finish(true); } });
      for (const id of list) {
        const d = docs().find(x => x.id === id), li = el("li", "ui-row"); li.dataset.doc = id; li.setAttribute("role", "option");
        const svg = WaffleNavCommon.icon(d.kind === "pcb" ? "board" : "schematic");
        li.append(svg, el("span", null, d.name), el("small", "ui-row-meta", d.kind === "pcb" ? t("Board") : t("Schematic"))); ul.append(li);
      }
      // A quick tap and release switches without the list flashing up.
      sw.timer = setTimeout(() => sw?.box.classList.add("is-shown"), 120);
    }
    sw.at = (sw.at + step + sw.list.length) % sw.list.length;
    [...sw.ul.children].forEach((li, i) => { li.setAttribute("aria-selected", String(i === sw.at)); if (i === sw.at) li.scrollIntoView?.({block: "nearest"}); });
    // Without a held modifier (menu, palette) switch at once.
    if (!heldMods) finish(true);
  }
  function finish(go) {
    if (!sw) return;
    const s = sw; sw = null; s.off(); clearTimeout(s.timer); s.box.remove();
    if (go && s.list[s.at] && s.list[s.at] !== host.currentId()) host.selectDocument(s.list[s.at]);
  }
  let heldMods = false;
  const track = e => { heldMods = e.ctrlKey || e.metaKey || e.altKey; };

  // ------------------------------------------------------------------ close and reopen
  // Close Document goes through the tab closer (doc-tabs.js): unsaved changes ask first, a split closes the
  // active pane's tab, and the last tab opens the Start Page.
  function closeDocument() {
    return globalThis.WaffleLazy.need("WaffleDocTabs").then(T => T.run(host, "close", {id: host.currentId()})).catch(e => info(e.message));
  }
  // The document strip's tabs hide (closed, most recent first) and show again; the documents stay in the project.
  function hide(ids) {
    const apply = () => { for (const id of ids) { const tab = tabOf(id); if (tab) tab.hidden = true; } };
    const motion = globalThis.WaffleSpatialMotion;
    if (motion) motion.tabLayout(doc.getElementById("document-tabs"),apply); else apply();
    const st = tabsState();
    st.closed = [...ids.slice().reverse(), ...st.closed.filter(x => !ids.includes(x))].slice(0, 20);
  }
  function show(id) {
    const tab = tabOf(id), motion = globalThis.WaffleSpatialMotion;
    if (tab?.hidden) {
      const apply = () => { tab.hidden = false; };
      if (motion) motion.tabLayout(tab.parentElement,apply); else apply();
    }
    const st = tabsState();
    st.closed = st.closed.filter(x => x !== id);
  }
  function reopenDocument() {
    const ids = new Set(docs().map(d => d.id));
    const id = tabsState().closed.find(x => ids.has(x));
    if (!id) { info(t("No closed document to reopen.")); return; }
    show(id);
    host.selectDocument(id);
  }

  // ------------------------------------------------------------------ focus and rename
  function focusProjects() {
    globalThis.WaffleWorkbench?.revealPanel?.("projects");
    const panel = doc.querySelector(".panel-projects");
    const isReachable = el => !!(el && !el.closest("[inert], [hidden], details:not([open]) > :not(summary)") && el.getClientRects().length);
    const candidates = [
      panel?.querySelector('.project-entry[data-active="true"] [aria-current="true"]'),
      panel?.querySelector('.project-entry[data-active="true"] [tabindex="0"]'),
      panel?.querySelector('.project-entry[data-active="true"] > .project-tree > summary'),
      panel?.querySelector('#projects-tree [tabindex="0"]'),
      panel?.querySelector('[aria-current="true"]'),
      panel?.querySelector("summary, button")
    ];
    const target = candidates.find(isReachable) || panel;
    if (target) { if (!target.hasAttribute("tabindex") && !/^(BUTTON|A|INPUT|SUMMARY)$/.test(target.tagName)) target.tabIndex = -1; target.focus(); }
  }
  function rename() {
    globalThis.WaffleWorkbench?.revealPanel?.("properties");
    setTimeout(() => {
      host.flushChrome?.();
      const ins = doc.getElementById("inspector");
      const f = ins?.querySelector(':is(input,textarea):is([aria-label="Designator"],[aria-label="Text"],[aria-label="Name"],[aria-label="Net"],[aria-label="Net / Bus"])');
      if (!f) { info(t("This object has no name to change.")); return; }
      f.scrollIntoView?.({block: "nearest"}); f.focus(); f.select?.();
      info(t("Type the new name and press Enter."));
    }, 0);
  }

  // ------------------------------------------------------------------ cheat sheet overlay
  // The live key map, grouped by context: Single keys (tool letters such as W, R, V, with or without Shift), Global,
  // Schematic, PCB, Routing, Chords (sequences), and Lists, whose keys work in the one list that has the keyboard. A key
  // that another command also has says where it applies, and the keys of a command that apply in other places have a row each.
  const GROUPS = ["Single keys", "Global", "Schematic", "PCB", "Routing", "Chords", "Lists"];
  function sheet(kind) {
    const K = KM(), groups = new Map(GROUPS.map(g => [g, new Map()])), users = new Map();
    const shown = K.table().all.filter(rec => K.kinds(rec)[kind]);
    for (const rec of shown) users.set(rec.key, (users.get(rec.key) || new Set()).add(rec.id));
    for (const rec of shown) {
      const k = K.kinds(rec), g = rec.command.focus ? "Lists" : rec.key.includes(" ") ? "Chords" : /routing|tuning/.test(rec.when + " " + rec.command.when) || rec.command.category === "Routing" ? "Routing"
        : /^(Shift\+)?[A-Z]$/.test(rec.key) ? "Single keys"
        : k.pcb && k.schematic ? "Global" : k.pcb ? "PCB" : "Schematic";
      const rows = groups.get(g), title = rec.label && g === "Chords" ? rec.command.title : rec.command.titles?.[kind] || rec.command.title;
      const row = rows.get(rec.id) || {id: rec.id, title, keys: new Map()};
      const where = users.get(rec.key).size > 1 ? K.describeWhen(K.contextOf(rec.command.when, rec.when)) || t("Everywhere else") : "";
      row.keys.set(rec.key, (row.keys.get(rec.key) || new Set()).add(where));
      rows.set(rec.id, row);
    }
    const byPlace = ({id, title, keys}) => {
      const places = new Map();
      for (const [key, at] of keys) { const where = [...at].join("; "); places.set(where, [...places.get(where) || [], key]); }
      return [...places].map(([where, keys]) => ({id, title, keys, where}));
    };
    return GROUPS.map(g => ({group: g, rows: [...groups.get(g).values()].flatMap(byPlace)})).filter(x => x.rows.length);
  }
  // A pending sequence prefix (P, T W …): its continuations, from the keys typed in the last 2 s.
  let typed = [];
  function noteKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "")) { if (!e.ctrlKey && !e.metaKey) typed = []; return; }
    const now = Date.now();
    while (typed.length && (now - typed[0].at >= 2000 || typed.length >= 4)) typed.shift();
    typed.push({key: e.key.toUpperCase(), at: now});
  }
  function pending(kind) {
    const K = KM(), s = K.stateOf({kind, canvas: true});
    const keys = typed.filter(x => Date.now() - x.at < 2000).map(x => x.key);
    for (let i = 0; i < keys.length; i++) {
      const seq = keys.slice(i).join(" ");
      try { if (K.resolve(seq, s) === "prefix") return {prefix: seq, rows: continuations(seq, s)}; } catch {}
    }
    return null;
  }
  function continuations(prefix, s) {
    const K = KM(), out = [];
    for (const L of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") {
      let r; try { r = K.resolve(prefix + " " + L, s); } catch { continue; }
      if (!r) continue;
      const c = r === "prefix" ? null : K.command(r);
      out.push({id: r, title: r === "prefix" ? t("keys.more") : c?.titles?.[s.kind] || c?.title || r, keys: [prefix + " " + L]});
    }
    return out;
  }
  // The keys that open the sheet close it, but for a sequence and a plain character, which the filter takes as text.
  const opens = rec => /^(cheatsheet|shortcuts)$/.test(rec.id) && !/ |^(Shift\+)?.$/.test(rec.key);
  const opener = () => ["cheatsheet", "shortcuts"].flatMap(id => KM().table().byCommand.get(id) || []).find(opens)?.key;
  let cs = null;
  function motionOff() {
    return doc.documentElement.getAttribute("data-motion") === "off";
  }
  function cheatsheet(o = {}) {
    if (cs?.d.open) { closeSheet(); return; }
    const K = KM(), d = el("dialog", "kcs-dialog"); d.setAttribute("aria-labelledby", "kcs-title");
    if (motionOff()) d.classList.add("no-motion");
    const head = el("header", "kcs-head"), h = el("h2", null, t("Shortcut reference")); h.id = "kcs-title";
    const filter = el("input", "kcs-filter ui-field"); filter.type = "search"; filter.placeholder = t("Filter by command or key"); filter.setAttribute("aria-label", t("Filter shortcuts"));
    const scope = WaffleUIKit.select([["schematic", t("Schematic")], ["pcb", t("PCB layout")]], {
      label: t("Shortcut scope"), value: host?.doc?.()?.kind === "pcb" ? "pcb" : "schematic", onChange: render
    });
    const edit = WaffleUIKit.button(t("Customise…"), {variant: "quiet", size: "sm", run: () => {
      closeSheet(true);
      const {exportFile, pickFile} = globalThis.WaffleIO || {};
      K.open({kind: scope.value, exportFile, pickFile});
    }});
    const presetBadge = el("span", "ui-badge kcs-preset"); presetBadge.dataset.tone = "accent";
    head.append(h, presetBadge, scope, WaffleUI.searchField(filter), edit,
      WaffleUIKit.closeButton(() => closeSheet(), t("Close shortcut reference")));
    const body = el("div", "kcs-body"), list = el("div", "kcs-columns"), foot = el("p", "kcs-foot"), none = WaffleUIKit.empty({title: t("No shortcuts match.")});
    body.append(list, none);
    function filterRows() {
      const q = filter.value.trim().toLowerCase();
      for (const r of body.querySelectorAll(".kcs-row")) r.hidden = !!q && !r.dataset.q.includes(q);
      let any = false;
      for (const g of body.querySelectorAll(".kcs-group")) { g.hidden = !g.querySelector(".kcs-row:not([hidden])"); any ||= !g.hidden; }
      none.hidden = any;
    }
    function render() {
      presetBadge.textContent = K.presets().find(p => p.id === K.preset())?.title || K.preset();
      list.replaceChildren();
      const kind = scope.value, pend = pending(kind), groups = sheet(kind);
      if (pend?.rows.length) groups.unshift({group: t("keys.after_keys"), rows: pend.rows, pending: true});
      groups.forEach((g, i) => {
        // Each group under the library's section head (sentence case, no eyebrow); a pending chord's head shows its keys.
        const col = WaffleUIKit.section(t(g.group)); col.classList.add("kcs-group"); if (g.pending) col.classList.add("is-pending"); col.style.setProperty("--i", String(i));
        if (g.pending) col.querySelector(".ui-section-title").replaceChildren(...WaffleNavCommon.shortcutParts(g.group, {keys:pend.prefix}));
        const dl = el("dl");
        for (const r of g.rows) {
          const dt = el("dt", null, r.title), dd = el("dd");
          for (const key of r.keys) { const kb = el("span", "kcs-keys"); kb.append(WaffleShortcut.render(key)); dd.append(kb); }
          if (r.where) dt.append(el("small", "kcs-where", r.where));
          const wrap = el("div", "kcs-row"); wrap.dataset.q = [r.title, r.id, ...r.keys.flatMap(k => [k, K.display(k), K.display(k, true)])].join(" ").toLowerCase(); wrap.append(dt, dd); dl.append(wrap);
        }
        col.append(dl); list.append(col);
      });
      foot.replaceChildren(...WaffleNavCommon.shortcutParts(t("keys.cheatsheet_foot"), {escape:"Escape", key:opener()}));
      filterRows();
    }
    render();
    d.append(head, body, foot);
    WaffleShell.adoptDialog(d, {title:h, body, scope:"app"});
    filter.addEventListener("input", () => {
      d.classList.add("is-filtered"); // columns shown again by the filter do not replay their entrance
      filterRows();
    });
    // A change of the keys elsewhere shows, and a run of them (commands that register while the app loads) draws once.
    let redraw = 0;
    const off = K.onChange(() => { clearTimeout(redraw); redraw = setTimeout(() => { d.classList.add("is-filtered"); render(); }, 60); });
    d.addEventListener("close", () => { off(); clearTimeout(redraw); });
    d.addEventListener("cancel", e => { e.preventDefault(); closeSheet(); });
    d.addEventListener("click", e => { if (e.target === d) closeSheet(); });
    d.addEventListener("keydown", e => {
      const n = K.nodeFor(K.table().root, e, K.stateOf({kind: scope.value}), false);
      if (n?.bindings.some(opens)) { e.preventDefault(); closeSheet(); }
    });
    doc.body.append(d); d.showModal();
    cs = {d, peek: !!o.peek, previous: o.previous || null};
    if (!o.peek) filter.focus(); else d.focus();
    return d;
  }
  // The exit is quicker than the entrance (about 90 ms), then the dialog goes.
  function closeSheet(now) {
    if (!cs) return;
    const {d, previous} = cs; cs = null;
    // Focus goes back only if it was lost with the sheet (as shell/ui/dialog.js does): what opened while the sheet
    // faded out (a popover, another dialog) keeps it.
    const done = () => { const lost = d.contains(doc.activeElement) || !doc.activeElement || doc.activeElement === doc.body;
      if (d.open) d.close(); d.remove(); if (lost) { if (previous?.isConnected) previous.focus?.(); else WaffleShell.focusEditor(); } };
    if (now || d.classList.contains("no-motion") || motionOff()) { done(); return; }
    d.classList.add("is-closing"); let fin = false; const end = () => { if (!fin) { fin = true; done(); } };
    d.addEventListener("animationend", e => { if (e.target === d) end(); }); setTimeout(end, 250); // fallback if no animation runs
  }
  // Optional peek: hold Ctrl/⌘ (with Shift) for about 600 ms and no other key (Preferences › Keyboard).
  let peekTimer = 0;
  const PEEK = "keyboard.peekCheatsheet";
  function peekDown(e) {
    clearTimeout(peekTimer);
    if (!(e.key === "Control" || e.key === "Meta") || e.repeat || cs || doc.querySelector("dialog[open]:not(.doc-view dialog)")) return;
    if (!globalThis.WafflePref?.get?.(PEEK, false)) return;
    peekTimer = setTimeout(() => cheatsheet({peek: true, previous: doc.activeElement}), 600);
  }
  function peekUp(e) {
    clearTimeout(peekTimer);
    if (cs?.peek && (e.key === "Control" || e.key === "Meta")) closeSheet();
  }

  // ------------------------------------------------------------------ boot
  function quickOpen() {
    globalThis.WaffleNavCommon?.openPalette("files");
  }
  function attach(h) {
    host = h;
    const on = (id, f) => h.registerAction(id, f);
    on("quick-open", quickOpen); on("doc-next", () => switcher(1)); on("doc-prev", () => switcher(-1));
    on("close-document", closeDocument); on("reopen-document", reopenDocument); on("focus-projects", focusProjects);
    on("rename-object", rename);
    for (const id of ["shortcuts", "cheatsheet"]) on(id, () => cheatsheet({previous: doc.activeElement}));
    for (let n = 1; n <= 9; n++) on("doc-tab-" + n, () => docTab(n));
    h.on?.("document", noteDocument);
    // The current document's tab shows while the canvas shows it. A view that covers the canvas may keep it
    // closed: an imported project opens on its report with every tab closed (import-reports.js showImport).
    const syncHiddenTabs = () => {
      const cur = host.currentId?.(), hidden = new Set(tabsState().closed);
      const covered = doc.body.classList.contains("document-view-active");
      for (const tab of doc.querySelectorAll("#document-tabs [data-tab]")) {
        const id = tab.dataset.tab;
        tab.hidden = hidden.has(id) && (id !== cur || covered);
      }
    };
    h.on?.("replace", () => {
      finish(false);
      noteDocument();
      syncHiddenTabs();
      const target = host?.project?.();
      queueMicrotask(() => { if (host?.project?.() === target) syncHiddenTabs(); });
    });
    noteDocument();
    addEventListener("keydown", e => { track(e); noteKey(e); peekDown(e); }, true);
    addEventListener("keyup", e => { track(e); peekUp(e); }, true);
    WaffleEditorKeys.onLost(() => { heldMods = false; finish(false); clearTimeout(peekTimer); if (cs?.peek) closeSheet(); });
    const C = globalThis.WaffleNavCommon;
    C?.menuItem?.("edit", "rename-object", "Rename designator or net", {after: "goto-location"});
  }
  if (doc) { if (globalThis.WaffleNavHost) attach(globalThis.WaffleNavHost); else globalThis.WaffleNavCommon?.ready?.(attach); }
  return Object.freeze({sheet, switcher, closeDocument, reopenDocument, hide, show, cheatsheet, close: closeSheet, order: () => order(), isOpen: () => !!cs});
})();
