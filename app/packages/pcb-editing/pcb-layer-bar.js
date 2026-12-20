"use strict";

// The active board's copper tabs, layer visibility and named sets.
globalThis.WafflePCBLayerBar = (() => {
  const groupSize = 16, overflowBars = new WeakMap();
  let group = "auto", renderedDoc, menuTrigger;
  function paintOverflow(bar) {
    if (!bar?.isConnected) return;
    const max = bar.scrollWidth - bar.clientWidth, x = Math.abs(bar.scrollLeft);
    const sides = max >= 1 ? [x >= 1 && "start", x <= max - 1 && "end"].filter(Boolean).join(" ") : "";
    if ((bar.dataset.overflow || "") !== sides) { if (sides) bar.dataset.overflow = sides; else delete bar.dataset.overflow; }
  }
  function watchOverflow(bar) {
    if (!bar || overflowBars.has(bar) || typeof bar.addEventListener !== "function") {
      overflowBars.get(bar)?.();
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      if (typeof requestAnimationFrame !== "function") { paintOverflow(bar); return; }
      frame = requestAnimationFrame(() => { frame = 0; paintOverflow(bar); });
    };
    bar.addEventListener("scroll", schedule, {passive: true});
    bar.addEventListener("wheel", e => {
      if (e.ctrlKey || e.deltaX || !e.deltaY || bar.scrollWidth - bar.clientWidth < 1) return;
      e.preventDefault();
      // Down scrolls toward the end; in RTL scrollLeft runs from 0 to negative.
      const dir = getComputedStyle(bar).direction === "rtl" ? -1 : 1;
      bar.scrollLeft += dir * (e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY);
    }, {passive: false});
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(schedule);
      ro.observe(bar);
    }
    overflowBars.set(bar, schedule);
    schedule();
  }
  globalThis.WaffleI18n?.define({
    "pcb_layers.display": "Layer display · {mode}",
    "pcb_layers.all": "All layers",
    "pcb_layers.dim": "Dim other layers",
    "pcb_layers.single": "Active layer only",
    "pcb_layers.near": "Layers near current",
    "pcb_layers.all_copper": "All copper",
    "pcb_layers.used": "Used layers",
    "pcb_layers.outer": "Top and bottom",
    "pcb_layers.sets": "Visibility sets",
    "pcb_layers.save_set": "Save current set…",
    "pcb_layers.manage_sets": "Manage layer sets…",
    "pcb_layers.select_layer": "Select layer",
    "pcb_layers.copper_tabs": "Copper tabs",
    "pcb_layers.controls": "Layer controls",
    "pcb_layers.make_current": "Make current layer",
    "pcb_layers.show_layer": "Show {layer}",
    "pcb_layers.hide_layer": "Hide {layer}"
  });
  const t = (key, params) => globalThis.WaffleI18n.t(key, params);
  const modes = () => [[t("pcb_layers.all"), "all"], [t("pcb_layers.dim"), "dim"], [t("pcb_layers.single"), "single"]];
  function nameOf(doc, key) {
    const name = doc.layerNames?.[key];
    return typeof name === "string" && name ? name : WafflePCBAppearance.name(key);
  }

  // The layers outside the copper stack that an object names; for a part, those of its footprint.
  function otherNames(item, defs, add, memo) {
    const other = layer => layer && WafflePCBAppearance.index(layer) < 0;
    if (other(item.layer)) add(item.layer);
    if (item.kind !== "part") return;
    const footprint = Waffle.placedFootprint(defs, item);
    if (!footprint) return;
    let names = memo.get(footprint);
    if (!names) {
      const found = new Set();
      for (const shape of footprint.shapes || []) if (other(shape.layer)) found.add(shape.layer);
      for (const pad of footprint.pads || []) if (other(pad.layer)) found.add(pad.layer);
      memo.set(footprint, names = [...found]);
    }
    for (const name of names) add(name);
  }
  // The answer is kept under the board's list of objects, weakly: a closed project is not held by it. (A list
  // that was replaced has no answer yet; the names are then read from the kept tally, not from the board.)
  let layersOf = new WeakMap();
  let otherTally = null, footprintOther = new WeakMap(), footprintOtherAt, summaryAsked = false;
  function otherLayers(host) {
    const doc = host.doc(), defs = host.defs(), revision = host.revision();
    let cachedLayers = layersOf.get(doc.items), tallied = null;
    if (cachedLayers?.items === doc.items && cachedLayers.length === doc.items.length &&
        cachedLayers.defs === defs && cachedLayers.revision === revision) return cachedLayers.names;
    const names = new Set(["Silk", "Multi", "Mechanical", "Keepout"]), E = globalThis.WaffleEditSummary;
    if (E) {
      // Kept from edit to edit by the change summary: the board is not read again after each one.
      const library = globalThis.WaffleUndoStore?.libraryVersion?.();
      if (library !== footprintOtherAt) { footprintOther = new WeakMap(); footprintOtherAt = library; }
      otherTally ??= E.tally({keys: (item, d, f, add) => otherNames(item, f, add, footprintOther),
        outside: o => o.keys.has("*"), definitions: true});
      const state = otherTally.read(doc, {defs, project: host.project?.()});
      if (state.kept && cachedLayers?.state === state && cachedLayers.version === state.version) {
        cachedLayers.items = doc.items; cachedLayers.length = doc.items.length; cachedLayers.defs = defs; cachedLayers.revision = revision;
        return cachedLayers.names;
      }
      for (const name of state.counts.keys()) names.add(name);
      tallied = state;
    } else {
      if (!summaryAsked) { summaryAsked = true; globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(() => { /* silent: optional-cache */ }); }
      const add = name => names.add(name), memo = new Map();
      for (const item of doc.items) otherNames(item, defs, add, memo);
      tallied = null;
    }
    const rank = key => /^Mechanical/.test(key) ? 0 : key === "Silk" ? 1 : key === "Bottom silk" ? 2 :
      /paste/i.test(key) ? 3 : /mask|solder/i.test(key) ? 4 : /drill/i.test(key) ? 5 :
      /keep/i.test(key) ? 6 : key === "Multi" ? 8 : 7;
    cachedLayers = {items:doc.items, length:doc.items.length, defs, revision, state: tallied, version: tallied?.version,
      names:[...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, {numeric:true}))};
    layersOf.set(doc.items, cachedLayers);
    return cachedLayers.names;
  }

  function copperTabs(copper, doc, layer) {
    if (copper.length <= groupSize || group === "all") return copper;
    let shown;
    if (group === "outer") shown = [copper[0], copper.at(-1)];
    else if (group === "used") {
      const used = new Set();
      for (const item of doc.items) for (const key of [item.layer, item.fromLayer, item.toLayer]) if (key) used.add(key);
      shown = copper.filter(key => used.has(key));
    } else {
      const start = group === "auto" ? Math.floor(Math.max(0, copper.indexOf(layer)) / groupSize) * groupSize : +group.slice(1);
      shown = copper.slice(start, start + groupSize);
    }
    return shown.includes(layer) || !copper.includes(layer) ? shown :
      [...shown, layer].sort((a, b) => copper.indexOf(a) - copper.indexOf(b));
  }

  function tabGroups(copper) {
    const labels = [[t("pcb_layers.near"), "auto"], [t("pcb_layers.all_copper"), "all"],
      [t("pcb_layers.used"), "used"], [t("pcb_layers.outer"), "outer"]];
    for (let i = 0; i < copper.length; i += groupSize) {
      labels.push(["L" + (i + 1) + "–L" + Math.min(copper.length, i + groupSize), "g" + i]);
    }
    return labels;
  }

  function bindMenu(trigger, bar, host, actions) {
    trigger.disabled = false;
    let loading = false;
    trigger.onclick = async () => {
      if (loading) return;
      const doc = host.doc();
      loading = true;
      try {
        const [menu, manager] = await WaffleLazy.need(["WaffleContextMenu", "WaffleLayerSets"]);
        if (host.doc() !== doc || !trigger.isConnected) return;
        const mode = bar.closest(".layer-bar").dataset.mode, copper = host.copperLayers();
        const activeSet = manager.active(doc.id), hidden = host.hiddenLayers();
        const visible = copper.filter(layer => !hidden.has(layer));
        const visibleOther = otherLayers(host).filter(layer => !hidden.has(layer));
        const command = (label, run, checked) => ({label, enabled:true, checked, radio:checked != null,
          run:() => { if (host.doc() === doc) run(); }});
        const modeItems = modes().map(([label, value]) => command(label, () => actions.setMode(value), mode === value));
        const sets = [...manager.BUILTIN,
          ...(Array.isArray(doc.layerSets) ? doc.layerSets.map(set => ["custom:" + set.name, set.name]) : [])];
        const entries = [...modeItems, "-", {sub:t("pcb_layers.sets"), items:[
          ...sets.map(([id, label]) => command(label, () => manager.choose(id), activeSet === id)),
          "-", command(t("pcb_layers.save_set"), () => manager.choose("save")),
          command(t("pcb_layers.manage_sets"), () => manager.choose("manage"))
        ]}];
        if (visible.length || visibleOther.length) {
          const selectItems = visible.map(key => command(nameOf(doc, key), () => host.setLayer(key), host.activeLayer() === key));
          if (visible.length && visibleOther.length) selectItems.push("-");
          selectItems.push(...visibleOther.map(key => command(nameOf(doc, key), () => host.setLayer(key), host.activeLayer() === key)));
          entries.push({sub:t("pcb_layers.select_layer"), items:selectItems});
        }
        if (copper.length > groupSize) entries.push({sub:t("pcb_layers.copper_tabs"), items:tabGroups(copper).map(([label, value]) =>
          command(label, () => { group = value; actions.refresh(); }, group === value))});
        entries.push(command(t("pcb_layers.controls"), controls));
        menu.dropdown(trigger, entries, {host, above:true});
      } catch (error) {
        if (host.doc() === doc) host.info(error.message);
      } finally {
        loading = false;
      }
    };
    trigger.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") { event.preventDefault(); trigger.click(); }
    });
    trigger.addEventListener("mousedown", event => {
      if (trigger.getAttribute("aria-expanded") === "true") event.preventDefault();
    });
    host.on?.("document", () => {
      if (trigger.getAttribute("aria-expanded") === "true") globalThis.WaffleContextMenu?.close(false, true);
    });
  }

  function layerModeShortcut(bar) {
    const display = bar?.querySelector(".layer-menu-button");
    if (!display) return;
    const label = modes().find(([, value]) => value === bar.dataset.mode)?.[0];
    if (label) WaffleNavCommon.shortcutTitle(display, t("pcb_layers.display", {mode:label}), globalThis.WaffleKeymap?.hintKey("layer-mode", "pcb"));
  }
  globalThis.WaffleKeymap?.onChange(() => layerModeShortcut(globalThis.document?.querySelector(".layer-bar")));

  function sync(bar, host, copper, mode, actions) {
    const doc = host.doc(), active = host.activeLayer();
    const tabs = copperTabs(copper, doc, active), others = otherLayers(host), hidden = host.hiddenLayers();
    const layer = tabs.includes(active) || (others.includes(active) && !hidden.has(active))
      ? active : tabs[0] || others.find(k => !hidden.has(k)) || "";
    const signature = group + "#" + tabs.join("|") + "/" + others.join("|") + "/" + JSON.stringify(doc.layerNames || null);
    const appearance = WafflePCBAppearance, ui = WaffleNavCommon;
    if (doc !== renderedDoc || bar.dataset.layers !== signature) {
      renderedDoc = doc;
      bar.replaceChildren();
      const activateTab = (key, isCopper) => {
        if (host.liveRoute?.() && !isCopper) { host.setLayer(key); return; }
        const hiddenSet = host.hiddenLayers();
        const wasHidden = hiddenSet.has(key), wasActive = host.activeLayer() === key;
        if (wasHidden) hiddenSet.delete(key);
        host.setLayer(key);
        if (wasHidden && wasActive) actions.visibilityChanged();
      };
      const addTab = (key, isCopper) => {
        const button = ui.button(null, event => {
          activateTab(key, isCopper);
          // A pointer click hands the keys back to what is being drawn; by keyboard the focus stays on the tab.
          if (event?.detail) host.canvas?.()?.focus();
        },
          "layer-tab ui-chrome-action ui-layer-action" + (isCopper ? " copper" : ""));
        button.dataset.layer = key;
        button.addEventListener?.("contextmenu", async event => {
          event.preventDefault();
          event.stopPropagation();
          const currentDoc = host.doc();
          try {
            const menu = await WaffleLazy.need("WaffleContextMenu");
            if (host.doc() !== currentDoc || !button.isConnected) return;
            const hiddenSet = host.hiddenLayers(), shown = !hiddenSet.has(key), label = nameOf(currentDoc, key);
            const entries = [];
            if (host.activeLayer() !== key) {
              entries.push({label:t("pcb_layers.make_current"), run:() => {
                if (host.doc() === currentDoc) activateTab(key, isCopper);
              }});
            }
            entries.push({label:t(shown ? "pcb_layers.hide_layer" : "pcb_layers.show_layer", {layer:label}), run:() => {
              if (host.doc() !== currentDoc) return;
              if (hiddenSet.has(key)) hiddenSet.delete(key); else hiddenSet.add(key);
              actions.visibilityChanged();
            }});
            entries.push("-", {label:t("pcb_layers.controls"), run:() => { if (host.doc() === currentDoc) controls(); }});
            const box = button.getBoundingClientRect();
            const pointer = event.button === 2 || event.pointerType === "touch";
            menu.popup({host, doc:currentDoc}, entries, label, event.clientX || box.left, event.clientY || box.top, button, {pointer});
          } catch (error) {
            if (host.doc() === currentDoc) host.info?.(error.message);
          }
        });
        const swatch = ui.el("i", null, "layer-swatch");
        swatch.style.setProperty("--swatch", appearance.color(key));
        button.append(swatch, ui.el("span", nameOf(doc, key)));
        bar.append(button);
      };
      for (const key of tabs) addTab(key, true);
      if (tabs.length && others.length) {
        const divider = ui.el("span", null, "layer-group-divider ui-toolbar-sep");
        divider.setAttribute("aria-hidden", "true");
        bar.append(divider);
      }
      for (const key of others) addTab(key, false);
      bar.dataset.layers = signature;
    }
    // Each tab is told only what changed (the tooltip host reads every title set, the same or not).
    // (A node that cannot be read is told everything, as before.)
    const set = (button, attr, value) => { if (!button.getAttribute || (button.getAttribute(attr) ?? null) !== value) value == null ? button.removeAttribute(attr) : button.setAttribute(attr, value); };
    const tip = (button, text) => { if (button.title !== text && (!button.getAttribute || button.getAttribute("title") != null || button.getAttribute("data-tooltip") !== text)) button.title = text; };
    for (const button of bar.children) {
      const key = button.dataset.layer;
      if (!key) continue;
      const name = nameOf(doc, key);
      if (button.classList.contains("copper")) {
        set(button, "aria-pressed", String(key === layer));
        set(button, "aria-current", null);
        tip(button, key === layer ? name + " (current layer)" : "Make " + name + " the current layer");
      } else {
        const shown = !hidden.has(key), current = key === layer;
        set(button, "aria-pressed", String(shown));
        set(button, "aria-current", current ? "true" : null);
        tip(button, current ? name + " (current layer)" : (shown ? "Make " : "Show and make ") + name + " the current layer");
      }
    }
    const parent = bar.closest(".layer-bar");
    parent?.setAttribute("data-mode", mode);
    const trigger = parent?.querySelector(".layer-menu-button");
    if (trigger && trigger !== menuTrigger) {
      menuTrigger = trigger;
      bindMenu(trigger, bar, host, actions);
    }
    layerModeShortcut(parent);
    watchOverflow(bar);
    return layer;
  }

  function controls() {
    globalThis.WaffleWorkbench?.revealPanel?.("properties");
    const details = document.getElementById("inspector").querySelector("[data-t=Layers]")?.closest("details");
    if (details) {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
      details.querySelector("summary").focus();
    } else {
      const active = document.querySelector('#layer-tabs button[aria-current="true"], #layer-tabs button.copper[aria-pressed="true"]');
      if (active instanceof HTMLElement) active.focus();
    }
  }
  function release(bar) {
    layersOf = new WeakMap(); renderedDoc = undefined;
    if (menuTrigger?.getAttribute("aria-expanded") === "true") globalThis.WaffleContextMenu?.close(false, true);
    if (bar) {
      bar.replaceChildren();
      delete bar.dataset.layers;
      delete bar.dataset.overflow;
    }
  }
  return {otherLayers, copperTabs, sync, controls, release};
})();
