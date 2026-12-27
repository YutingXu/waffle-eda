"use strict";
// The Signals panel (Window › Panels › Signals): the list, the inline Create from nets chooser and the Naming view.
// The view model, the actions and the MCP op live in signals-panel.js (WaffleSignalsPanel); this module is the UI:
// app/lazy.js loads it on demand after WaffleSignalsPanel (action "signals-panel").
//   Create from nets… (Altium's Create From Nets): an inline chooser (no pop-up) of the board's nets, checked
//     from the selection; makes a differential pair, a bus or a tagged group with a preview, in one undo step.
//   WaffleSignalsPanelUI.toggle(host, show), show(host, query), install(host), isOpen()
globalThis.WaffleSignalsPanelUI = (() => {
  const G = globalThis;
  const {rows, actions, lower, boardOf, KIND, KINDS, boardNets} = G.WaffleSignalsPanel;

  // ------------------------------------------------------------------ panel (DOM)
  let host = null, panel = null, ui = null, timer = 0, sel = null;
  const state = {query: "", filter: "all", open: new Set(), input: null, view: "signals"};
  const C = () => G.WaffleNavCommon;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  function btn(text, fn, title, cls = "sig-btn", variant = "secondary") {
    const b = el("button", text, cls);
    b.type = "button"; b.onclick = fn; if (title) b.title = title;
    return cls === "sig-btn" ? (G.WaffleUI?.button(b, variant, "sm") ?? b) : b;
  }
  const ctx = () => { const project = host.project(), board = boardOf(project, host.doc()); return {project, board}; };
  // Every action writes the Signals store (project.signals); Detach also takes the directive fields off sheet
  // objects, which it adds to the list it is handed.
  function run(fn) {
    const {project, board} = ctx();
    if (!board) { host.info("Open a board layout: signals live on the board's nets."); return; }
    let msg = "";
    const touched = [{fields: ["signals"]}];
    try { host.edit(() => { msg = fn(project, board, touched); }, undefined, () => touched); } catch (e) { host.info(e.message); return; }
    if (msg) host.info(msg);
    paint();
  }
  function selectedNets() {
    const d = host.doc(), ids = new Set(host.selection?.() || []), nets = [], sheet = () => G.WaffleHierarchy.sheetNets(host.project(), d, host.defs(), host, G.WaffleNavCommon.paletteInstance(host, d.id));
    for (const i of d.items || []) if (ids.has(i.id)) { const net = G.Waffle.itemNet(d, i, sheet); if (net) nets.push(net.trim()); else for (const n of Object.values(i.pinNets || {})) if (n) nets.push(n); }
    return [...new Set(nets.filter(Boolean))];
  }
  function build() {
    const nav = document.getElementById("properties");
    if (!nav) return false;
    panel = el("section", null, "panel panel-signals"); panel.hidden = true; panel.setAttribute("aria-labelledby", "sig-heading");
    const head = el("header", null, "pane-heading"), h2 = el("h2", "Signals"); h2.id = "sig-heading";
    const count = el("span", null, "ui-search-count"), close = btn("×", () => toggle(false), "Close Signals", "ui-close sig-close"); close.setAttribute("aria-label", "Close Signals");
    head.append(h2, close);
    // Two views: the signals, and Naming (how this project's names are read; naming.js).
    const tabs = el("div", null, "sig-tabs ui-tabs"); tabs.dataset.strip = ""; tabs.setAttribute("role", "tablist");
    const tab = (id, text) => { const b = btn(text, () => { state.view = id; paint(); }, null, "sig-tab ui-tab"); b.setAttribute("role", "tab"); b.dataset.view = id; return b; };
    tabs.append(tab("signals", "Signals"), tab("naming", "Naming"));
    const naming = el("div", null, "sig-naming"); naming.hidden = true; naming.setAttribute("role", "tabpanel");
    const tools = el("div", null, "sig-tools");
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter"; search.setAttribute("aria-label", "Filter signals");
    let searchTimer = 0;
    search.oninput = () => {
      state.query = search.value;
      clearTimeout(searchTimer);
      if (G.WaffleQueryFilter?.looksLikeQuery?.(state.query)) searchTimer = setTimeout(paint, 90);
      else paint();
    };
    const filter = el("select", null, "ui-field"); filter.setAttribute("aria-label", "Show");
    for (const [v, t] of [["all", "All"], ["single", "Single-ended"], ["diff", "Differential"], ["bus", "Buses"], ["tags", "Tags"], ["suggestions", "Advice"], ["issues", "Issues"]]) { const o = el("option", t); o.value = v; filter.append(o); }
    filter.onchange = () => { state.filter = filter.value; paint(); };
    const find = WaffleUI.searchField(search, {cls: "sig-find", type: true, accessory: count});
    G.WaffleLazy?.queryFilter?.(search, {domain: "nets", project: () => host.project(), doc: () => ctx().board, onReady: () => paint(), onAccept: () => { state.query = search.value; paint(); }});
    tools.append(find, filter);
    const actionsBar = el("div", null, "sig-actions");
    const moreBtn = el("button", null, "ui-icon-button sig-more-btn");
    moreBtn.type = "button"; moreBtn.dataset.size = "sm"; moreBtn.dataset.menuIndicator = "custom"; moreBtn.title = "More signal actions"; moreBtn.setAttribute("aria-label", "More signal actions");
    moreBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-more"/></svg>';
    const moreEntries = () => {
      const isSig = sel?.type === "signal", hasSecond = isSig && !!ui.second;
      return [
        {label: "Flip polarity", enabled: isSig && sel.kind === "diff", run: () => isSig && run((p, b) => actions.flip(p, b, {id: sel.id}))},
        {label: "Tag…", enabled: isSig || selectedNets().length > 0, run: () => ask("Tag", v => run((p, b) => actions.tag(p, b, isSig ? {id: sel.id, tag: v} : {net: selectedNets()[0], tag: v})))},
        {label: "Rename…", enabled: isSig && !sel.derived, run: () => isSig && ask("Name", v => run((p, b) => actions.rename(p, b, {id: sel.id, name: v})), sel.name)},
        {label: "Merge", enabled: hasSecond, run: () => hasSecond && run((p, b) => actions.merge(p, b, {ids: [sel.id, ui.second]}))},
        "-",
        {label: "Remove", enabled: isSig && !sel.derived, run: () => isSig && run((p, b) => actions.remove(p, b, {id: sel.id}))}
      ];
    };
    if (G.WaffleNavCommon?.actionMenu) G.WaffleNavCommon.actionMenu(moreBtn, moreEntries);
    else moreBtn.onclick = () => G.WaffleContextMenu?.dropdown?.(moreBtn, moreEntries());
    const flipBtn = btn("Flip", () => sel?.type === "signal" && run((p, b) => actions.flip(p, b, {id: sel.id})), "Swap the polarity of the selected differential signal");
    flipBtn.hidden = true;
    actionsBar.append(
      btn("New", () => run((p, b) => actions.newSignal(p, b, {nets: selectedNets()})), "New signal from the selected nets, tracks or pads"),
      btn("Create from nets…", () => openCreate(), "Create a differential pair, bus or tagged group from board nets"),
      btn("Make diff", () => run((p, b) => sel?.type === "signal" && ui.second ? actions.makeDiff(p, b, {ids: [sel.id, ui.second]}) : actions.makeDiff(p, b, {nets: selectedNets()})), "Two selected nets (or two single-ended signals, Ctrl+click the second) become one differential signal"),
      flipBtn, moreBtn);
    const create = el("div", null, "sig-create"); create.hidden = true;
    const input = el("div", null, "sig-input"); input.hidden = true;
    const list = el("div", null, "sig-list"), body = el("div", null, "sig-body pane-scroll"); list.setAttribute("role", "tree"); list.setAttribute("aria-label", "Signals"); list.tabIndex = 0;
    body.append(create, list);
    panel.append(head, tabs, tools, actionsBar, input, body, naming);
    nav.append(panel);
    ui = {count, find, search, filter, list, body, input, second: null, tabs, tools, actionsBar, flipBtn, naming, create};
    list.addEventListener("keydown", keys);
    const spec = {id: "signals", title: "Signals", element: panel, area: "right", action: "signals-panel"};
    if (G.WaffleDock?.register) G.WaffleDock.register(spec); else (G.WaffleDockPending ||= []).push(spec);
    return true;
  }
  // An inline field (no pop-up): Enter applies, Escape cancels.
  function ask(label, apply, value = "") {
    const box = ui.input, field = el("input", null, "ui-field"); field.type = "text"; field.value = value; field.setAttribute("aria-label", label);
    box.replaceChildren(el("span", label, "sig-input-label"), field, btn("OK", () => done(true), null, "sig-btn", "primary"), btn("Cancel", () => done(false), null, "sig-btn", "quiet"));
    box.hidden = false; field.focus(); field.select();
    function done(ok) { box.hidden = true; box.replaceChildren(); if (ok && field.value.trim()) apply(field.value.trim()); ui.list.focus({preventScroll: true}); }
    field.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); done(true); } else if (e.key === "Escape") { e.preventDefault(); done(false); } };
  }
  // Kinds, tags and parts are library chip tokens; a strong suggestion's kind is a success badge.
  function chip(text, cls, tone) { const c = el("span", text, (tone ? "ui-badge " : "ui-chip ") + (cls || "")); if (tone) c.dataset.tone = tone; return c; }
  function rowFor(r) {
    const li = el("div", null, "sig-row sig-" + r.type); li.setAttribute("role", "treeitem");
    li.dataset.key = r.type + " " + (r.id || r.name);
    if (sel && sel.type === r.type && (sel.id || sel.name) === (r.id || r.name)) li.setAttribute("aria-selected", "true");
    if (r.type === "signal") {
      const open = state.open.has(r.id); li.setAttribute("aria-expanded", String(open));
      const line = el("div", null, "sig-line"), id = el("div", null, "sig-id");
      const twisty = btn("", e => { e.stopPropagation(); if (open) state.open.delete(r.id); else state.open.add(r.id); paint(); }, open ? "Collapse" : "Expand", "sig-twisty");
      twisty.classList.add("ui-disclosure-marker");
      twisty.setAttribute("aria-expanded", String(open));
      twisty.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + r.name);
      id.append(twisty, el("span", r.name, "sig-name"), chip(KIND[r.kind] || r.kind, "sig-kind"), ...r.tags.map(t => chip(t, "sig-tag")), ...(r.derived ? [chip("from schematic", "sig-derived")] : []));
      const spanText = r.kind === "bus" ? (r.members || []).join(", ") : r.span;
      line.append(id);
      if (spanText) {
        const spanEl = el("span", spanText, "sig-span");
        spanEl.title = spanText;
        line.append(spanEl);
      }
      li.append(line);
      if (open) {
        for (const l of r.legs) {
          const leg = el("div", null, "sig-leg");
          leg.append(el("span", l.polarity === 1 ? "+" : l.polarity === -1 ? "−" : "•", "sig-pol"), el("span", l.nets.join(" ─ "), "sig-nets"), ...l.parts.map(p => chip(p, "sig-part")));
          li.append(leg);
        }
        if (r.paths.length) li.append(el("div", "xSignals: " + r.paths.join(", "), "sig-paths"));
        const more = el("div", null, "sig-more");
        if (r.derived) more.append(btn("Go to directive", () => { const o = r.origin; if (o?.doc) { host.selectDocument?.(o.doc); if (o.item) host.select?.(o.item); } }, "Show the schematic directive"),
          btn("Detach", () => run((p, b, touched) => actions.detach(p, b, {id: r.id, touched})), "Make it a stored signal; the directive fields are removed"));
        else for (const l of r.legs) for (const part of l.parts) more.append(btn("Split at " + part, () => run((p, b) => actions.split(p, b, {id: r.id, part})), "Stop this signal crossing " + part));
        for (const t of r.tags) if (!r.derived) more.append(btn("Untag " + t, () => run((p, b) => actions.untag(p, b, {id: r.id, tag: t}))));
        li.append(more);
      }
    } else if (r.type === "tag") {
      const line = el("div", null, "sig-line"), id = el("div", null, "sig-id");
      id.append(el("span", r.name, "sig-name"), chip(r.nets.length + (r.nets.length === 1 ? " net" : " nets"), "sig-kind"));
      const spanText = r.nets.slice(0, 8).join(", ") + (r.nets.length > 8 ? " …" : "");
      line.append(id);
      if (spanText) {
        const spanEl = el("span", spanText, "sig-span");
        spanEl.title = r.nets.join(", ");
        line.append(spanEl);
      }
      li.append(line);
    } else if (r.type === "suggestion") {
      const what = {diff: "pair", bus: "bus", rail: "rail", ground: "ground", series: "pin map"}[r.kind] || r.kind;
      const span = r.kind === "bus" ? r.members.map(m => m.net).slice(0, 6).join(", ") + (r.members.length > 6 ? " … " + r.members.at(-1).net : "")
        : r.kind === "rail" ? (r.intent?.voltage != null ? r.intent.voltage + " V" : "") : r.kind === "ground" ? (r.intent?.domain || "") : r.kind === "series" ? r.signal + ": pins " + r.pins.map(x => x.join("–")).join(", ") : "+ " + r.positive + "  − " + r.negative;
      if (r.level) li.classList.add("sig-level-" + r.level);
      const line = el("div", null, "sig-line sig-suggestion-line"), id = el("div", null, "sig-id"), acts = el("div", null, "sig-row-acts");
      id.append(el("span", r.name, "sig-name"), chip(what, "sig-kind", r.level === "strong" ? "success" : null));
      acts.append(
        btn("Accept", () => run((p, b) => actions.accept(p, b, {suggestion: r})), "Declare it as a signal (one undo step). " + (r.why || "")),
        btn("Decline", () => run((p, b) => actions.decline(p, b, {suggestion: r})), "Not right; don't suggest it again (Signals › Naming lists declined suggestions)", "sig-btn", "quiet"));
      line.append(id, acts);
      li.append(line);
      if (span) li.append(el("span", span, "sig-span"));
      if (r.ask || r.basis) li.append(el("span", r.ask || r.basis, "sig-why"));
    } else li.append(el("span", r.text, "sig-issue-text"));
    li.onclick = e => {
      if (e.ctrlKey || e.metaKey) { ui.second = r.id || null; host.info(r.name ? r.name + " marked as the second signal" : ""); return; }
      sel = r; ui.second = null; const net = r.nets?.[0] || r.positive || r.net; if (net) host.setHighlight?.(net); paint();
    };
    li.ondblclick = () => { const net = r.nets?.[0] || r.positive; const d = host.doc(); const found = net && G.WaffleCrossProbe?.netObjects?.(d, host.defs(), net); if (found?.box) host.zoomTo(found.box); };
    return li;
  }
  // ------------------------------------------------------------------ Create from nets (inline)
  const make = {open: false, kind: "diff", name: "", query: "", nets: new Set()};
  function openCreate() {
    make.open = !make.open;
    if (make.open) { make.nets = new Set(selectedNets()); make.name = ""; make.query = ""; }
    paintCreate();
    if (make.open) ui.body.scrollTop = 0; // the form is above the list
  }
  function paintCreate() {
    const box = ui.create;
    box.hidden = !make.open || state.view === "naming";
    if (box.hidden) { box.replaceChildren(); return; }
    const {project, board} = ctx(), X = G.WaffleNetIntentIndex, out = [];
    const kinds = el("div", null, "sig-create-row");
    kinds.setAttribute("role", "radiogroup"); kinds.setAttribute("aria-label", "Create");
    for (const [v, text] of KINDS) {
      const l = el("label", null, "ui-radio-row sig-radio"), r = el("input", null, "ui-radio");
      r.type = "radio"; r.name = "sig-create-kind"; r.value = v; r.checked = make.kind === v;
      r.onchange = () => { if (r.checked) { make.kind = v; paintCreate(); } };
      l.append(r, el("span", text)); kinds.append(l);
    }
    out.push(kinds);
    const naming = el("label", null, "sig-create-row sig-value-row"), name = el("input", null, "ui-field");
    name.type = "text"; name.value = make.name; name.placeholder = make.kind === "tag" ? "Tag name" : "Taken from the nets"; name.setAttribute("aria-label", make.kind === "tag" ? "Tag" : "Name");
    name.oninput = () => { make.name = name.value; paintPreview(); };
    naming.append(el("span", make.kind === "tag" ? "Tag" : "Name", "sig-input-label"), name);
    out.push(naming);
    const filter = el("input"); filter.type = "search"; filter.placeholder = "Filter nets"; filter.value = make.query; filter.setAttribute("aria-label", "Filter nets");
    const list = el("div", null, "sig-create-nets");
    list.setAttribute("role", "group"); list.setAttribute("aria-label", "Nets");
    const paintNets = () => {
      const q = lower(make.query).trim(), all = boardNets(board), shown = all.filter(n => !q || lower(n).includes(q) || make.nets.has(n)).slice(0, 400);
      list.replaceChildren(...shown.map(n => {
        const l = el("label", null, "ui-checkbox-row sig-create-net"), c = el("input", null, "ui-checkbox");
        c.type = "checkbox"; c.checked = make.nets.has(n);
        c.onchange = () => { if (c.checked) make.nets.add(n); else make.nets.delete(n); paintPreview(); };
        l.append(c, el("span", n)); return l;
      }));
      if (!shown.length) list.append(el("p", all.length ? "No net matches." : "This board has no named nets.", "ui-empty sig-empty"));
    };
    filter.oninput = () => { make.query = filter.value; paintNets(); };
    out.push(WaffleUI.searchField(filter, {cls: "sig-find", type: true}), list);
    const preview = el("div", null, "sig-create-preview");
    preview.setAttribute("aria-live", "polite");
    const createBtn = btn("Create", () => run((p, b) => { const msg = actions.createFromNets(p, b, {kind: make.kind, nets: [...make.nets], name: make.name, tag: make.name}); make.open = false; paintCreate(); return msg; }), null, "sig-btn", "primary");
    const paintPreview = () => {
      const plan = X?.planCreate ? X.planCreate({kind: make.kind, nets: [...make.nets], name: make.name, tag: make.name}) : [];
      const lines = plan.map(g => g.kind === "diff" ? g.name + ": + " + g.positive + "  − " + g.negative + (g.known ? "" : " (polarity as chosen; Flip swaps it)")
        : g.kind === "bus" ? "Bus " + g.name + ": " + g.nets.length + " nets, " + g.nets[0] + " … " + g.nets.at(-1) : (g.name ? "Tag " + g.name : "Name the tag") + " on " + g.nets.length + " net" + (g.nets.length === 1 ? "" : "s"));
      const empty = !make.nets.size ? "Check the nets to use." : make.kind === "diff" && make.nets.size === 1 ? "Check a second net." : make.kind === "diff" && make.nets.size > 2 && !plan.length ? "None of these pair by their names. Check two nets to pair them anyway." : make.kind === "bus" && make.nets.size < 2 ? "Check two or more nets." : "";
      preview.replaceChildren(...(lines.length ? lines.map(x => el("div", x)) : [el("div", empty, "ui-empty sig-empty")]));
      createBtn.disabled = !plan.length || make.kind === "tag" && !make.name.trim();
    };
    const row = el("div", null, "sig-create-row");
    row.append(createBtn, btn("Cancel", () => { make.open = false; paintCreate(); }, null, "sig-btn", "quiet"));
    out.push(preview, row);
    box.replaceChildren(...out);
    paintNets(); paintPreview();
  }
  function paintNaming() {
    const L = G.WaffleLazy, go = N => { if (state.view === "naming" && !panel.hidden) N.render(ui.naming, host); };
    if (G.WaffleNaming) go(G.WaffleNaming);
    else if (L?.need) L.need("WaffleNaming").then(go, e => ui.naming.replaceChildren(el("p", e.message, "ui-empty sig-empty")));
  }
  // Signals, tags, Advice (suggestions) and issues, each under a clean section header.
  function withGroups(list) {
    const out = [], X = G.WaffleNetIntentIndex, {project} = ctx();
    for (const o of X?.offers?.(project) || []) {
      const r = el("div", null, "sig-offer"), what = o.value ? o.value + " " + ({diff: "pair", bus: "bus"}[o.kind] || o.kind) : o.kind;
      r.append(el("span", "You declined " + o.declined + " " + what + (o.declined === 1 ? " suggestion" : " suggestions") + " and accepted none."),
        btn("Stop suggesting them", () => run(p => X.conventionEdits.stopSuggesting(p, o)), "Signals › Naming lists what is not suggested"), btn("Keep suggesting", () => run(p => X.conventionEdits.clearTally(p, o.key)), null, "sig-btn", "quiet"));
      out.push(r);
    }
    const secHead = (title, count, action) => {
      const h = el("div", null, "sig-group" + (out.length ? " sig-group-sep" : ""));
      h.append(el("span", title), el("span", String(count), "ui-count"));
      if (action) h.append(action);
      return h;
    };
    const sigs = list.filter(x => x.type === "signal");
    const tags = list.filter(x => x.type === "tag");
    const advice = list.filter(x => x.type === "suggestion");
    const issues = list.filter(x => x.type === "issue");
    if (sigs.length) {
      out.push(secHead("Signals", sigs.length));
      for (const r of sigs) out.push(rowFor(r));
    }
    if (tags.length) {
      out.push(secHead("Tags", tags.length));
      for (const r of tags) out.push(rowFor(r));
    }
    if (advice.length) {
      const acceptable = advice.filter(x => x.members);
      const acceptAllBtn = acceptable.length > 1 && X ? btn("Accept all", () => run((p, b) => actions.acceptAll(p, b, {suggestions: acceptable})), "Declare all " + acceptable.length + " as signals, as one undo step", "sig-btn", "quiet") : null;
      out.push(secHead("Advice", advice.length, acceptAllBtn));
      for (const r of advice) out.push(rowFor(r));
    }
    if (issues.length) {
      out.push(secHead("Issues", issues.length));
      for (const r of issues) out.push(rowFor(r));
    }
    return out;
  }
  function paint() {
    clearTimeout(timer); timer = 0;
    if (!panel || panel.hidden) return;
    const naming = state.view === "naming";
    for (const b of ui.tabs.children) {
      const selected = b.dataset.view === state.view;
      b.setAttribute("aria-selected", String(selected)); b.tabIndex = selected ? 0 : -1;
    }
    ui.tools.hidden = ui.actionsBar.hidden = ui.body.hidden = ui.list.hidden = naming; ui.naming.hidden = !naming;
    if (ui.flipBtn) ui.flipBtn.hidden = !(sel?.type === "signal" && sel.kind === "diff");
    if (naming || !make.open) ui.create.hidden = true;
    if (naming) { paintNaming(); return; }
    const {project, board} = ctx();
    if (!board) { ui.list.replaceChildren(el("p", "This project has no board layout yet. Signals live on a board's nets; schematic directives (Signal, Polarity, Tags) apply once Update PCB makes the board.", "ui-empty sig-empty")); if (ui.find.setCount) ui.find.setCount(""); else ui.count.textContent = ""; return; }
    let list = [];
    try { list = rows(project, board, state); } catch (e) { ui.list.replaceChildren(el("p", e.message, "ui-empty sig-empty")); return; }
    const counted = String(list.length);
    if (ui.find.setCount) ui.find.setCount(counted); else ui.count.textContent = counted;
    G.WaffleUIKit.keepFocus(ui.list, () => ui.list.replaceChildren(...(list.length ? withGroups(list.slice(0, 2000)) : [el("p", state.query ? "Nothing matches." : "No signals yet. Select two nets and choose Make diff, or accept a suggestion.", "ui-empty sig-empty")])));
  }
  function keys(e) {
    const items = [...ui.list.querySelectorAll(".sig-row")], i = items.findIndex(x => x.getAttribute("aria-selected") === "true");
    const step = {ArrowDown: 1, ArrowUp: -1}[e.key];
    if (step) { e.preventDefault(); items[Math.max(0, Math.min(items.length - 1, i + step))]?.click(); }
    else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && sel?.type === "signal") { e.preventDefault(); if (e.key === "ArrowRight") state.open.add(sel.id); else state.open.delete(sel.id); paint(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && sel?.type === "signal" && !sel.derived) { e.preventDefault(); run((p, b) => actions.remove(p, b, {id: sel.id})); }
  }
  function schedule() { if (!panel || panel.hidden || timer) return; timer = setTimeout(paint, 120); }
  function toggle(show) {
    if (!panel && !build()) return false;
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    if (on && !G.WaffleDock) document.body.classList.remove("hide-right");
    C()?.setChecked?.("signals-panel", on);
    if (on) { paint(); if (!host.focusMoved()) ui.list.focus({preventScroll: true}); } else host.canvas?.()?.focus?.();
    return on;
  }
  function install(h) {
    if (host === h) return;
    host = h;
    h.registerAction?.("signals-panel", () => toggle());
    for (const ev of ["change", "document", "replace"]) h.on?.(ev, schedule);
  }
  if (typeof document !== "undefined") G.WaffleNavCommon?.ready?.(install);

  // The panel open on `query` (a signal or net name): the board's context menu and route bar.
  function show(h, query) {
    if (h) install(h);
    if (!toggle(true)) return false;
    if (query != null) { state.query = String(query); const s = panel.querySelector('input[type="search"]'); if (s) s.value = state.query; paint(); }
    return true;
  }

  return Object.freeze({toggle: (h, show) => { if (h) install(h); return toggle(show); }, show, install, isOpen: () => !!panel && !panel.hidden});
})();
