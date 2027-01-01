"use strict";
// Preferences › Toolbars: the Active bar for each document kind and the status bar, two groups on one page
// (docs/design/customisable-bars.md).
// Lazy (bars.js registers the page and loads this when it first renders). Every control is from the
// UI kit; the button list is K.reorderable (keyboard, mouse, pen and touch). Each edit is stored in
// "workbench.bars" at once, so the real bar follows while Preferences stays open.
globalThis.WaffleToolbarsPage = (() => {
  const G = globalThis, D = G.document, K = G.WaffleUIKit, B = () => G.WaffleBars, S = () => G.WaffleStatusBar, SEP = "|";
  const t = G.WaffleI18n.define({
    "toolbars.bar": "Active bar",
    "toolbars.status_bar": "Status bar",
    "toolbars.of": "{count} of {total}",
    "toolbars.side": "Side",
    "toolbars.status_side": "Status bar side",
    "toolbars.side_left": "Left",
    "toolbars.side_right": "Right",
    "toolbars.status_items": "Status bar items",
    "toolbars.status_shown": "{shown} of {total} shown",
    "toolbars.status_reset_title": "Put the status bar back to the default",
    "toolbars.status_toggle": "Show {name}",
    "toolbars.status_help": "Drag an item by its handle, or select it and press {up} or {down}. Right-click the status bar to toggle items quickly.",
    "toolbars.kind": "Document kind",
    "toolbars.kind_schematic": "Schematic",
    "toolbars.kind_pcb": "PCB",
    "toolbars.kind_drawing": "Drawing",
    "toolbars.buttons": "Active bar buttons",
    "toolbars.separator": "Separator", "toolbars.separator_number": "Separator {number}",
    "toolbars.add_separator": "Add separator",
    "toolbars.reset": "Reset",
    "toolbars.reset_title": "Put this kind’s bar back to the default",
    "toolbars.add": "Add a button",
    "toolbars.search": "Search commands and macros",
    "toolbars.remove": "Remove {name}",
    "toolbars.more": "More actions for {name}",
    "toolbars.move_up": "Move up",
    "toolbars.move_down": "Move down",
    "toolbars.into_flyout": "Add to flyout of previous button",
    "toolbars.out_of_flyout": "Move out of flyout",
    "toolbars.flyout": "Flyout: {names}",
    "toolbars.unavailable": "Not available now; kept for when it returns",
    "toolbars.not_here": "Not shown on this kind",
    "toolbars.count": "{count} of {limit} buttons",
    "toolbars.full": "The bar holds at most {limit} buttons. Remove one to add another.",
    "toolbars.flyout_full": "A flyout holds at most {limit} commands.",
    "toolbars.help": "Drag a button by its handle, or select it and press {up} or {down}. Right-click a button on the bar for its flyout.",
    "toolbars.no_match": "No commands match.",
    "toolbars.provided": "Its flyout lists what the notebook can insert"
  });
  const object = v => !!v && typeof v === "object" && !Array.isArray(v);
  const idOf = x => object(x) ? x.face : x;
  const clone = x => JSON.parse(JSON.stringify(x));
  const kinds = () => [["schematic", t("toolbars.kind_schematic")], ["pcb", t("toolbars.kind_pcb")], ["drawing", t("toolbars.kind_drawing")]];
  let kind = (D.body.dataset.kind && kinds().some(([k]) => k === D.body.dataset.kind)) ? D.body.dataset.kind : "schematic";
  let statusSide = "left", wanted = "active", groups = null;
  // Expanded groups, by the item's face id: a move or an edit above keeps the same group expanded.
  const open = new Set();

  // Reset disables its own button and Preferences redraws the page for a reset key, so focus goes to the first
  // row of the group's list once it has settled, not to the dialog body.
  const focusFirstRow = list => requestAnimationFrame(() => /** @type {HTMLElement} */ (list.querySelector(":scope > .ui-row"))?.focus());
  // A group's heading: its title, a count after it, and its actions at the end.
  const group = (into, title, count, actions) => {
    const g = K.settingGroup(title, {actions});
    g.querySelector(".ui-settings-group-title").append(" ", count);
    into.append(g);
    return g;
  };
  // Help keys (Alt+Up, Alt+Down) are inline keycaps.
  const note = key => {
    const p = K.el("p", "ui-settings-note");
    p.append(...G.WaffleNavCommon.shortcutParts(t(key, {up:"{up}", down:"{down}"}), {up:"Alt+Up", down:"Alt+Down"}, {variant:"inline-keycap"}));
    return p;
  };

  // Customise opens the page at the bar it came from: the Active bar's or the status bar's group.
  function selectTab(tab) {
    if (tab !== "active" && tab !== "status") return;
    wanted = tab;
    if (groups?.[tab]?.isConnected) groups[tab].scrollIntoView({block:"start"});
  }

  function render(into) {
    if (S()?.consumePendingTab?.()) wanted = "status";
    const stops = [renderActiveBar(into), renderStatusBar(into)];
    selectTab(wanted);
    return () => { for (const stop of stops) stop?.(); groups = null; };
  }

  function renderStatusBar(into) {
    const sides = [["left", t("toolbars.side_left")], ["right", t("toolbars.side_right")]];
    const seg = K.segmented(sides, {value: statusSide, label: t("toolbars.status_side"), onChange: v => { statusSide = v; draw(); }});
    const reset = K.button(t("toolbars.reset"), {variant: "quiet", size: "sm", title: t("toolbars.status_reset_title"), run: () => { S().reset(); draw(); focusFirstRow(list); }});
    const count = K.count("");
    const list = K.list([], {label: t("toolbars.status_items")});
    const card = group(into, t("toolbars.status_bar"), count, [reset]);
    card.append(K.settingRow(t("toolbars.side"), seg), list, note("toolbars.status_help"));
    (groups ||= {}).status = card;
    card.dataset.search = (t("toolbars.status_bar") + " status bar coordinates grid snap zoom problems variant revision git branch").toLowerCase();

    function move(from, to) {
      const eff = S().effective(), items = eff[statusSide].slice();
      if (from < 0 || to < 0 || from >= items.length || to >= items.length || from === to) return undefined;
      const [moved] = items.splice(from, 1);
      items.splice(to, 0, moved);
      S().setOrder(statusSide, items);
      draw();
      return to;
    }
    K.reorderable(list, {canMove: (from, to) => from !== to, onMove: move});

    function draw() {
      const eff = S().effective(), ids = eff[statusSide];
      seg.select(statusSide);
      const shown = ids.filter(id => !eff.hidden.has(id)).length;
      count.textContent = t("toolbars.of", {count: shown, total: ids.length});
      count.setAttribute("aria-label", t("toolbars.status_shown", {shown, total: ids.length}));
      reset.disabled = !eff.customized;
      const rows = ids.map((id, i) => {
        const title = S().labelOf(id), detail = S().detailOf(id), visible = !eff.hidden.has(id);
        const toggleWrap = K.switchRow(t("toolbars.status_toggle", {name: title}), {checked: visible, hideLabel: true, onChange: on => { S().setVisible(id, on); draw(); }});
        toggleWrap.addEventListener("click", e => e.stopPropagation());
        const menu = K.iconButton("more", t("toolbars.more", {name: title}), {size: "sm"});
        G.WaffleNavCommon.actionMenu(menu, () => [
          {label: t("toolbars.move_up"), enabled: i > 0, run: () => move(i, i - 1)},
          {label: t("toolbars.move_down"), enabled: i < ids.length - 1, run: () => move(i, i + 1)}
        ]);
        return K.row({title, detail, meta: toggleWrap, actions: [menu]});
      });
      // A redraw keeps focus on the same row, and on its switch when the switch had it (Space toggles again).
      const active = /** @type {Element} */ (D.activeElement), onSwitch = !!active?.matches?.(".ui-switch");
      const focus = list.contains(active) ? [...list.children].indexOf(active.closest(".ui-row")) : -1;
      list.replaceChildren(...rows);
      if (focus >= 0) queueMicrotask(() => {
        const row = list.children[Math.min(focus, list.children.length - 1)];
        /** @type {HTMLElement} */ ((onSwitch && row?.querySelector(".ui-switch")) || row)?.focus();
      });
    }
    const off = G.WafflePrefs?.on?.(S().PREF, () => { if (card.isConnected) draw(); else off?.(); });
    draw();
    return () => off?.();
  }

  function renderActiveBar(into) {
    const status = K.el("p", "ui-settings-note"); status.setAttribute("role", "status");
    const seg = K.segmented(kinds(), {value:kind, label:t("toolbars.kind"), onChange:v => { kind = v; draw(); }});
    const reset = K.button(t("toolbars.reset"), {variant:"quiet", size:"sm", title:t("toolbars.reset_title"), run:() => { B().reset(kind); open.clear(); draw(); focusFirstRow(list); }});
    const addSep = K.button(t("toolbars.add_separator"), {variant:"quiet", size:"sm", run:() => edit(list => list.push(SEP))});
    const count = K.count("");
    const list = K.list([], {label:t("toolbars.buttons"), role:"tree"});
    const results = K.list([], {label:t("toolbars.add")});
    const search = K.search({placeholder:t("toolbars.search"), onInput:() => found()});
    const card = group(into, t("toolbars.bar"), count, [addSep, reset]);
    search.style.flex = "1"; // the search fills the control column, as a field does (.ui-settings-control sizes only fields)
    card.append(K.settingRow(t("toolbars.kind"), seg), list, note("toolbars.help"), K.settingRow(t("toolbars.add"), search), results, status);
    (groups ||= {}).active = card;
    card.dataset.search = (t("toolbars.bar") + " toolbar active bar buttons " + t("toolbars.add")).toLowerCase();
    let meta = [];
    K.reorderable(list, {canMove:(from, to) => target(from, to) != null, onMove:(from, to) => move(from, target(from, to))});

    // ---------------------------------------------------------------- the list
    const current = () => clone(B().effective(kind));
    function edit(change) {
      const next = current();
      if (change(next) === false) return;
      if (next.length > B().LIMITS.bar) { say(t("toolbars.full", {limit:B().LIMITS.bar})); return; }
      B().setList(kind, next); say(""); draw();
    }
    const say = text => { status.textContent = text || ""; };
    // A group item in place of a markup button with a built-in flyout, so its members can change.
    const asGroup = (x, k) => object(x) ? x : {face:x, more:B().flyoutOf(x, k)};
    function draw() {
      const items = B().effective(kind), rows = [];
      meta = [];
      seg.select(kind);
      count.textContent = t("toolbars.of", {count:items.length, total:B().LIMITS.bar});
      count.setAttribute("aria-label", t("toolbars.count", {count:items.length, limit:B().LIMITS.bar}));
      reset.disabled = !B().listFor(kind) && !Object.keys(B().faces(kind)).length;
      items.forEach((x, i) => {
        if (x === SEP) {
          const number = items.slice(0, i + 1).filter(y => y === SEP).length;
          meta.push({top:i}); rows.push(itemRow({title:t("toolbars.separator"), name:t("toolbars.separator_number", {number}), depth:0}, i, null)); return;
        }
        const id = idOf(x), info = B().info(id, kind), flyout = B().flyoutOf(x, kind), group = flyout.length > 1;
        const provided = !object(x) && info.provided;
        const names = flyout.filter(m => m !== id).map(m => B().info(m, kind).label);
        const detail = !info.known ? t("toolbars.unavailable") : !info.drawable ? t("toolbars.not_here") : group ? t("toolbars.flyout", {names:names.join(", ")}) : provided ? t("toolbars.provided") : "";
        meta.push({top:i});
        rows.push(itemRow({title:info.label, detail, icon:info.icon, key:info.key, state:info.known ? undefined : "pending", depth:0, expanded:group ? open.has(id) : undefined}, i, null, id));
        if (group && open.has(id)) flyout.forEach((m, j) => {
          const mi = B().info(m, kind);
          meta.push({top:i, member:j});
          rows.push(itemRow({title:mi.label, detail:mi.known ? "" : t("toolbars.unavailable"), icon:mi.icon, key:mi.key, depth:1}, i, j));
        });
      });
      const focus = list.contains(D.activeElement) ? [...list.children].indexOf(/** @type {Element} */ (D.activeElement).closest(".ui-row")) : -1;
      list.replaceChildren(...rows);
      if (focus >= 0) queueMicrotask(() => list.children[Math.min(focus, list.children.length - 1)]?.focus());
      found();
    }
    function itemRow({title, name = title, detail, icon, key, state, depth, expanded}, i, j, id) {
      const toggle = on => { if (on ?? !open.has(id)) open.add(id); else open.delete(id); draw(); };
      const actions = [];
      const menu = K.iconButton("more", t("toolbars.more", {name}), {size:"sm"});
      G.WaffleNavCommon.actionMenu(menu, () => commands(i, j));
      actions.push(menu, K.iconButton("close", t("toolbars.remove", {name}), {size:"sm", run:() => remove(i, j)}));
      const badge = key ? G.WaffleShortcut.render(key, {variant:"inline"}) : undefined;
      const r = K.row({title, detail, icon:icon || undefined, meta:badge, actions, depth, expanded, state, role:"treeitem"});
      if (expanded != null) r.addEventListener("click", e => { if (!e.target.closest(".ui-row-actions,.ui-drag-handle")) toggle(); });
      r.addEventListener("keydown", e => {
        if (e.target !== r) return;
        if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(i, j); }
        if (expanded != null && (e.key === "ArrowRight" || e.key === "ArrowLeft")) { e.preventDefault(); toggle(e.key === "ArrowRight"); }
      });
      return r;
    }
    // The menu of one row: moves for touch and keyboard users, flyout grouping, removal.
    function commands(i, j) {
      const items = B().effective(kind), x = items[i];
      if (j != null) {
        const members = B().flyoutOf(x, kind), face = members[j] === idOf(x);
        return [
          {label:t("toolbars.move_up"), enabled:j > 0, run:() => moveMember(i, j, j - 1)},
          {label:t("toolbars.move_down"), enabled:j < members.length - 1, run:() => moveMember(i, j, j + 1)},
          {label:t("toolbars.out_of_flyout"), enabled:!face, run:() => outOfFlyout(i, j)}
        ];
      }
      const prev = items[i - 1];
      return [
        {label:t("toolbars.move_up"), enabled:i > 0, run:() => move(flat(i), i - 1)},
        {label:t("toolbars.move_down"), enabled:i < items.length - 1, run:() => move(flat(i), i + 1)},
        {label:t("toolbars.into_flyout"), enabled:x !== SEP && prev != null && prev !== SEP, run:() => intoFlyout(i)}
      ];
    }
    const flat = i => meta.findIndex(m => m.top === i && m.member == null);
    // Where a drag or Alt+arrow from one row lands: another top item, or a place in the same flyout.
    function target(from, to) {
      const a = meta[from], b = meta[to];
      if (!a || !b || from === to) return null;
      if (a.member != null) return b.member != null && b.top === a.top ? b.member : null;
      const top = b.member == null ? b.top : b.top === a.top ? a.top + (to > from ? 1 : 0) : b.top;
      return top === a.top ? null : top;
    }
    // Returns the moved row's place in the redrawn list, so focus stays on it (K.reorderable).
    function move(from, to) {
      const a = meta[from];
      if (to == null || !a) return undefined;
      if (a.member != null) { moveMember(a.top, a.member, to); return meta.findIndex(m => m.top === a.top && m.member === to); }
      edit(list => { const [x] = list.splice(a.top, 1); list.splice(to, 0, x); });
      return flat(to);
    }
    function moveMember(i, j, to) {
      edit(list => {
        const g = list[i] = asGroup(list[i], kind), m = B().members(g);
        const [x] = m.splice(j, 1); m.splice(to, 0, x);
        g.more = m;
      });
    }
    function remove(i, j) {
      edit(list => {
        if (j == null) { open.delete(idOf(list[i])); list.splice(i, 1); return; }
        const g = list[i] = asGroup(list[i], kind), m = B().members(g);
        m.splice(j, 1);
        if (!m.length) { list.splice(i, 1); return; }
        if (!m.includes(g.face)) { if (open.delete(g.face)) open.add(m[0]); g.face = m[0]; }
        g.more = m;
      });
    }
    function intoFlyout(i) {
      edit(list => {
        const g = list[i - 1] = asGroup(list[i - 1], kind), m = B().members(g), x = list[i];
        for (const id of object(x) ? B().members(x) : [x]) if (!m.includes(id)) m.push(id);
        if (m.length > B().LIMITS.flyout) { say(t("toolbars.flyout_full", {limit:B().LIMITS.flyout})); return false; }
        g.more = m; list.splice(i, 1); open.add(g.face);
      });
    }
    function outOfFlyout(i, j) {
      edit(list => {
        const g = list[i] = asGroup(list[i], kind), m = B().members(g), [id] = m.splice(j, 1);
        g.more = m; list.splice(i + 1, 0, id);
      });
    }

    // ---------------------------------------------------------------- adding
    // The palette's search (aliases, keywords, acronyms) for this kind, then every command and Place ›
    // Power Port net it does not list, so commands for another kind can be added too.
    let palette = null;
    G.WaffleLazy.need("WafflePalette").then(P => P.loadIndex().then(() => { palette = P; found(); })).catch(() => {});
    function candidates(q) {
      const out = new Map(), want = q.trim().toLowerCase();
      const keep = (id, label, detail) => { if (id && !out.has(id) && B().drawable(id, kind)) out.set(id, {id, label, detail}); };
      if (want && palette && kind === (D.body.dataset.kind || "schematic")) {
        for (const e of palette.searchAll(q, ">") || []) {
          const m = /^(?:cmd|menu):(.+)$/.exec(e.key || "");
          keep(m ? m[1] : /^power:/.test(e.key) ? e.key : null, e.label, e.detail);
        }
      }
      for (const n of D.querySelectorAll(".menubar [data-power-net]:not([data-power-net=''])")) {
        const id = "power:" + n.dataset.powerNet, label = B().info(id, kind).label;
        if (!want || label.toLowerCase().includes(want)) keep(id, label, "Place › Power port");
      }
      for (const c of G.WaffleKeymap?.commands() || []) {
        if (c.palette === false) continue;
        const label = G.WaffleKeymap.nameOf(c, kind, true);
        if (want && (label + " " + c.id + " " + c.category).toLowerCase().includes(want)) keep(c.id, label, c.category);
      }
      return [...out.values()];
    }
    function found() {
      const q = search.input.value, onBar = new Set(B().effective(kind).flatMap(x => x === SEP ? [] : [idOf(x), ...B().members(x)]));
      if (!q.trim()) { results.replaceChildren(); search.setCount(""); return; }
      const list = candidates(q).filter(c => !onBar.has(c.id)).slice(0, 12);
      search.setCount(list.length ? String(list.length) : "");
      results.replaceChildren(...(list.length ? list.map(c => {
        const info = B().info(c.id, kind);
        return K.row({title:c.label || info.label, detail:c.detail, icon:info.icon || undefined, meta:info.key ? G.WaffleShortcut.render(info.key, {variant:"inline"}) : undefined,
          run:() => edit(list => list.push(c.id))});
      }) : [K.el("p", "ui-settings-note", t("toolbars.no_match"))]));
    }
    const offs = [B().PREF, B().FACES].map(key => G.WafflePrefs?.on?.(key, () => { if (card.isConnected) draw(); else for (const off of offs) off?.(); }));
    draw();
    B().loadIcons?.()?.then(() => { if (card.isConnected) draw(); });
    return () => { for (const off of offs) off?.(); };
  }
  return Object.freeze({render, selectTab});
})();
