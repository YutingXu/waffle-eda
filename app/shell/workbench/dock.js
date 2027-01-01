"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Panel docking and named workspace layouts (lazy; index.html loads it once the editor is idle,
// or at once when the saved layout moves the startup panels).
//
//   - Any panel can dock left, right or bottom, or float, by dragging its tab or its title bar.
//     A preview shows where it lands: the middle of a group makes it a tab there, the edge of a
//     group splits it off as a new group, the edges of the editor dock it to that side, and
//     anywhere else on the editor floats it. Escape cancels a drag.
//   - Panels in one group are tabs: every group has its tab strip, one tab or many, so each panel has its tab,
//     its × and the ⋯ menu, and is dragged by its tab. A floating window's tab strip is its title bar. Sashes resize the
//     side bars, the bottom area and the groups; a double click (or Enter) restores the default.
//   - Window › Move panel… does every docking move from the keyboard; F6 / Shift+F6 move focus
//     through the parts (side-bar groups, editor panes, bottom groups, floating windows).
//   - Window › Layouts: Save current…, Manage…, Default, Schematic capture, PCB routing, Review
//     and saved layouts; Switch by document kind (off by default) applies Schematic capture to
//     sheets and PCB routing to boards, remembering changes per kind. Ctrl/⌘+K Z is Zen mode.
//
// Layouts live in the user's preferences (WafflePref / WafflePrefs), never in the project, so
// Export / Import Settings carry them:
//   "workbench.layout"       the current layout (an eager snippet in index.html applies its sizes
//                            and collapsed sides before first paint)
//   "workbench.layouts"      {name: layout} saved by Save Current…
//   "workbench.kindLayouts"  {schematic, pcb} the last layout per document kind (auto switch)
//   "general.layoutByKind"   the auto switch (Preferences › General, Window › Layouts)
//
// Panels register by selector (KNOWN below) or through the API (WaffleKernelHost.when("dock", d => d.register(spec), "dock:<id>")
// when a module may load before this one):
//   WaffleDock.register({id, title, element | match, area: "left"|"right"|"bottom", action, scope})
// Any <section class="panel panel-x"> a module appends to a side bar is adopted as "x".
//
// Pure model (headless, tests/dock.cjs): BUILTINS, builtin(key), builtinName(name), normalize(layout), locate(layout, id),
// remove(layout, id), move(layout, id, target), place(layout, id, area), activate(layout, id), isCustom(layout).
globalThis.WaffleDock = (() => {
  const PREF = "workbench.layout", NAMED = "workbench.layouts", SLOTS = "workbench.kindLayouts", AUTO = "general.layoutByKind", TOOL_SLOTS = "workbench.toolSlots";
  const AREAS = ["left", "right", "bottom"];
  const MIN = {left: 160, right: 180, bottom: 90, group: 64, floatW: 220, floatH: 140};
  const AREA_NAME = {left: "left side bar", right: "right side bar", bottom: "bottom panel", float: "a floating window"};
  // Panels known by selector. startup: in index.html and open at startup, with no module to open or close it
  // (the dock hides it; the layout's "closed" list remembers that); scope: the document kind it needs.
  const KNOWN = [
    {id: "projects", title: "Projects", match: ".panel-projects", area: "left", startup: true},
    {id: "components", title: "Components", match: ".panel-components", area: "right", startup: true},
    {id: "properties", title: "Properties", match: ".panel-properties", area: "right", startup: true},
    {id: "messages", title: "Messages", match: ".msg-panel", area: "right", action: "messages"},
    {id: "pcb-list", title: "List", match: ".pl-panel", area: "right", action: "pcb-list"},
    {id: "navigator", title: "Navigator", match: ".panel-navp", area: "left", action: "navigator-panel"},
    {id: "filter", title: "Filter", match: ".panel-query", area: "right", action: "query-panel"},
    {id: "design-query", title: "Query", match: ".panel-design-query", area: "right", action: "design-query-panel"},
    {id: "comments", title: "Comments", match: '.ui-dock-panel[data-dock="comments"]', area: "right", action: "comments-panel"},
    {id: "library", title: "Library", match: ".panel-library", area: "right", action: "library-panel"},
    {id: "nets", title: "Nets", match: ".panel-nets", area: "right", action: "nets-panel"},
    {id: "signals", title: "Signals", match: ".panel-signals", area: "right", action: "signals-panel"},
    {id: "pours", title: "Polygon pour manager", match: ".panel-pours", area: "right", action: "pour-manager", scope: "pcb"},
    {id: "calculators", title: "Calculators", match: ".panel-calc", area: "right", action: "calculators"},
    {id: "clipboard", title: "Clipboard", match: '.ui-dock-panel[data-dock="clipboard"]', area: "right", action: "clipboard-panel"},
    {id: "history", title: "History", match: '.ui-dock-panel[data-dock="history"]', area: "right", action: "history-panel"},
    {id: "mcad", title: "MCAD", match: ".panel-mcad", area: "right", action: "mcad-panel"},
    {id: "scripting", title: "Scripting console", match: ".script-console", area: "right", action: "scripting-console"},
    {id: "agent", title: "Agent", match: '.ui-tool-surface[data-tool-surface="agent"]', area: "right", action: "agent-toggle"}
  ];
  const known = id => KNOWN.find(k => k.id === id);
  const STARTUP = KNOWN.filter(k => k.startup).map(k => k.id);

  // ------------------------------------------------------------------ model (pure)
  const clone = x => JSON.parse(JSON.stringify(x));
  // Floating windows stay below the macOS title bar (--window-caption-height, docs/ui-library.md).
  const captionTop = () => globalThis.document ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0 : 0;
  const G = (panels, extra) => ({panels: panels.slice(), active: panels[0] || null, size: null, ...extra});
  const BUILTINS = Object.freeze({
    default: {name: "Default", areas: {left: [G(["projects"], {auto: true})], right: [G(["properties", "components", "library", "nets", "messages", "pcb-list", "scripting"])], bottom: []}, floats: [], sizes: {}, hide: {}, open: []},
    // One convention in every layout, as in Altium: the project tree and Navigator on the left; Properties,
    // Components, Library, Nets and the other browse panels on the right.
    schematic: {name: "Schematic capture", areas: {left: [G(["projects"], {auto: true}), G(["navigator"])],
      right: [G(["properties", "components", "library", "comments", "messages", "scripting"])], bottom: []}, floats: [], sizes: {}, hide: {}, open: ["library"]},
    pcb: {name: "PCB routing", areas: {left: [G(["projects"], {auto: true}), G(["navigator"])],
      right: [G(["properties", "components"]), G(["nets", "filter", "messages", "pcb-list", "scripting"])], bottom: []},
      floats: [], sizes: {right: 344}, hide: {left: true}, open: ["nets"]},
    review: {name: "Review", areas: {left: [G(["projects"], {auto: true}), G(["navigator"])],
      right: [G(["comments", "properties", "components", "messages"])], bottom: []}, floats: [], sizes: {right: 344}, hide: {}, open: ["comments", "navigator"]},
    agent: {name: "Agent", areas: {left: [G(["agent", "projects"])],
      right: [G(["properties", "components"])], bottom: []}, floats: [], sizes: {left: 420}, hide: {right: true}, open: ["agent"]}
  });
  const BUILTIN_ACTION = {default: "layout-default", schematic: "layout-schematic", pcb: "layout-pcb", review: "layout-review", agent: "layout-agent"};
  function builtin(key) {const b = BUILTINS[key]; return b ? normalize({...clone(b), name: b.name}) : null;}
  const num = (v, lo, hi) => Number.isFinite(+v) && v !== null && v !== "" ? Math.min(hi, Math.max(lo, +v)) : null;

  // A valid layout: every panel id once, no empty groups, sane sizes; the startup panels always somewhere
  // (closed ones too: "closed" lists them, and they reopen where they were).
  function normalize(input) {
    const src = input && typeof input === "object" ? input : {};
    const out = {v: 1, name: typeof src.name === "string" ? src.name.slice(0, 80) : null, areas: {left: [], right: [], bottom: []}, floats: [], sizes: {}, hide: {}};
    const seen = new Set();
    const group = g => {
      const panels = (Array.isArray(g?.panels) ? g.panels : []).filter(id => typeof id === "string" && id && !seen.has(id) && seen.add(id));
      if (!panels.length) return null;
      const o = {panels, active: panels.includes(g.active) ? g.active : panels[0], size: num(g.size, MIN.group, 4000)};
      if (g.auto) o.auto = true;
      return o;
    };
    for (const a of AREAS) for (const g of Array.isArray(src.areas?.[a]) ? src.areas[a] : []) {const o = group(g); if (o) out.areas[a].push(o);}
    for (const f of Array.isArray(src.floats) ? src.floats : []) {
      const o = group(f); if (!o) continue;
      out.floats.push({...o, x: num(f.x, 0, 8000) ?? 80, y: num(f.y, 0, 8000) ?? 80, w: num(f.w, MIN.floatW, 4000) ?? 320, h: num(f.h, MIN.floatH, 4000) ?? 360});
    }
    for (const a of AREAS) {const s = num(src.sizes?.[a], MIN[a], 4000); if (s != null) out.sizes[a] = Math.round(s);}
    for (const a of ["left", "right"]) if (src.hide?.[a]) out.hide[a] = true;
    if (Array.isArray(src.open)) out.open = src.open.filter(id => typeof id === "string").slice(0, 64);
    if (Array.isArray(src.closed)) {const c = STARTUP.filter(id => src.closed.includes(id)); if (c.length) out.closed = c;}
    // The startup panels are never lost: put a missing one back where Default has it.
    if (!seen.has("projects")) out.areas.left.unshift({panels: ["projects"], active: "projects", size: null, auto: true});
    if (!seen.has("properties")) {const g = out.areas.right[0]; if (g) g.panels.unshift("properties"); else out.areas.right.push({panels: ["properties"], active: "properties", size: null});}
    if (!seen.has("components")) {const g = out.areas.right[0]; if (g) g.panels.push("components"); else out.areas.right.push({panels:["components"], active:"components", size:null});}
    out.custom = isCustom(out);
    return out;
  }
  function groups(L) {
    const all = [];
    for (const a of AREAS) L.areas[a].forEach((g, i) => all.push({where: a, index: i, group: g}));
    L.floats.forEach((g, i) => all.push({where: "float", index: i, group: g}));
    return all;
  }
  function locate(L, id) {for (const x of groups(L)) {const i = x.group.panels.indexOf(id); if (i >= 0) return {...x, at: i};} return null;}
  function prune(L) {for (const a of AREAS) L.areas[a] = L.areas[a].filter(g => g.panels.length); L.floats = L.floats.filter(g => g.panels.length);}
  // Take id out of its group (mutates L; group objects keep their identity).
  function take(L, id) {
    const at = locate(L, id); if (!at) return null;
    const g = at.group; g.panels.splice(at.at, 1);
    if (g.active === id) g.active = g.panels[Math.min(at.at, g.panels.length - 1)] || null;
    return at;
  }
  function remove(L, id) {const o = clone(L); take(o, id); prune(o); return normalize(o);}
  // target: {area, mode: "tab"|"before"|"after", group} | {area, mode: "end"} | {area: "float", rect: {x, y, w, h}}
  function move(L, id, target) {
    const o = clone(L), from = locate(o, id), t = target || {};
    const list = t.area === "float" ? o.floats : o.areas[t.area];
    if (!list) return normalize(o);
    const tg = t.group != null ? list[t.group] : null;
    if ((t.mode === "tab" || t.mode === "before" || t.mode === "after") && !tg) return normalize(o);
    if (from && tg && from.group === tg && (t.mode === "tab" || tg.panels.length === 1)) {tg.active = id; return normalize(o);}
    take(o, id);
    if (t.area === "float" && t.mode !== "tab") {
      const r = t.rect || {};
      const minW = Math.max(MIN.floatW, t.minW || 0), minH = Math.max(MIN.floatH, t.minH || 0);
      o.floats.push({panels: [id], active: id, size: null, x: r.x ?? 120, y: r.y ?? 120, w: Math.max(minW, r.w ?? 320), h: Math.max(minH, r.h ?? 360)});
    } else if (t.mode === "tab") {tg.panels.push(id); tg.active = id;}
    else if (t.mode === "before" || t.mode === "after") {
      const i = list.indexOf(tg); list.splice(t.mode === "before" ? i : i + 1, 0, {panels: [id], active: id, size: null});
    } else list.push({panels: [id], active: id, size: null});
    prune(o);
    const out = normalize(o); out.name = null; return out;
  }
  // A panel the layout does not mention yet joins its area's last group (Library joins Components).
  function place(L, id, area) {
    if (locate(L, id)) return L;
    const o = clone(L), list = o.areas[AREAS.includes(area) ? area : "right"];
    const g = list.filter(x => !x.auto).at(-1);
    if (g) g.panels.push(id); else list.push({panels: [id], active: id, size: null});
    return normalize(o);
  }
  function activate(L, id) {const o = clone(L), at = locate(o, id); if (at) at.group.active = id; return normalize(o);}
  // A built-in's name as saved by an older version ("Schematic Capture") is that built-in's name today.
  function builtinName(name) {return Object.values(BUILTINS).find(b => b.name.toLowerCase() === String(name).toLowerCase())?.name ?? name;}
  function restoreLayout(saved) {
    const layout = saved ? normalize(saved) : builtin("default");
    if (layout.name) layout.name = builtinName(layout.name);
    // Only a stock layout bears the Default name: a move, a sash or a float renames it. Migrate an older
    // version's Default (its tools elsewhere, Components in a group of its own under Properties) to today's,
    // and leave every layout the user arranged as it is.
    if (saved?.name === "Default") {
      const group = locate(layout, "properties").group;
      for (const id of ["components", "library", "nets", "messages", "pcb-list", "scripting", "history", "clipboard", "calculators"]) {
        const at = locate(layout, id);
        if ((!at && ["components", "library", "nets"].includes(id)) || (at && at.where !== "right" && at.where !== "float") ||
          (id === "components" && at && at.where === "right" && at.group !== group)) {
          take(layout, id); group.panels.push(id);
        }
      }
      prune(layout); layout.custom = isCustom(layout);
    }
    return layout;
  }
  // Startup panels placed off Default, or closed (the eager snippet hides the side bars until this module has them).
  function isCustom(L) {
    const p = locate(L, "projects"), c = locate(L, "components"), r = locate(L, "properties");
    return !!L.closed?.length || !(p?.where === "left" && p.index === 0 && p.group.panels.length === 1 && r?.where === "right" && c?.group === r.group && r.group.active === "properties");
  }
  function stripTransient(input, transientIds) {
    if (!input || !transientIds?.size) return normalize(input);
    const o = clone(input);
    for (const a of AREAS) o.areas[a] = (o.areas[a] || []).map(g => ({...g, panels: (g.panels || []).filter(id => !transientIds.has(id))})).filter(g => g.panels.length);
    o.floats = (o.floats || []).map(f => ({...f, panels: (f.panels || []).filter(id => !transientIds.has(id))})).filter(f => f.panels.length);
    const out = normalize(o);
    if (typeof input.name === "string") out.name = input.name.slice(0, 80);
    return out;
  }

  // ------------------------------------------------------------------ DOM
  const D = globalThis.document;
  const live = !!(D && D.getElementById && D.getElementById("workbench"));
  if (!live) return {BUILTINS, KNOWN, MIN, builtin, builtinName, normalize, locate, remove, move, place, activate, isCustom, stripTransient, restoreLayout, register() {}, registerTool() {}, unregisterTool() {}, snapshot: () => null, currentOpen: () => [], current: () => null};

  const reg = new Map(); // id -> {id, title, el, action, startup, area, scope, transient, ...}
  let L = null, host = null, queued = false, saveTimer = 0, drag = null, lastFocused = null, kindSeen = D.body.dataset.kind || "", applying = false, pendingInto = null, floatZ = 1, floatsRoot = null;
  const pref = (k, fallback) => {try {const v = globalThis.WafflePref?.get(k); return v === undefined ? fallback : v;} catch {return fallback;}};
  const setPref = (k, v) => {try {globalThis.WafflePref?.set(k, v);} catch {}};
  // Plain DOM (as classedElement): a saved layout loads this module mid-parse, before nav-common.js.
  function el(tag, cls, text) {const n = D.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n;}
  function info(text) {if (host?.info) host.info(text); else {const s = D.getElementById("status"); if (s) s.textContent = text;}}
  const bottomEl = () => {
    let b = D.getElementById("dock-bottom");
    if (!b) {
      b = el("section", "dock-area dock-bottom"); b.id = "dock-bottom"; b.setAttribute("aria-label", "Bottom panel");
      const foot = D.querySelector("body > .statusbar"); if (foot) foot.before(b); else D.body.append(b);
    }
    return b;
  };
  const areaEl = a => a === "left" ? D.getElementById("navigator") : a === "right" ? D.getElementById("properties") : a === "bottom" ? bottomEl() : null;
  function scopeMatches(p, kind) {
    if (!p?.scope || p.scope === "any") return true;
    if (!kind) return false;
    return Array.isArray(p.scope) ? p.scope.includes(kind) : p.scope === kind;
  }
  const inHostDoc = p => p.el.ownerDocument === D || (p.host === "window" && !!globalThis.WaffleHostDocuments?.has?.(p.el.ownerDocument));
  // A scope hides a transient tool on the wrong document kind. For registered panels (Pour Manager)
  // the scope only gates opening, as before: they stay open across document kinds.
  const isOpen = p => !!p?.el && p.el.isConnected && inHostDoc(p) && (p.host === "window" || (!p.el.hidden && (!p.transient || scopeMatches(p, kindSeen))));
  const title = p => p.title || p.id;

  // ---- registration and adoption
  function slug(s) {return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");}
  function specFor(node) {
    for (const k of KNOWN) if (node.matches?.(k.match)) return {...k};
    if (node.matches?.(".ext-panel[data-extension]")) {
      const t = node.querySelector("h2")?.textContent?.trim() || "Extension";
      return {id: "ext:" + node.dataset.extension + ":" + slug(t), title: t, area: "right"};
    }
    if (node.matches?.("section.panel")) {
      const c = [...node.classList].find(x => x.startsWith("panel-") && x !== "panel");
      const t = node.querySelector("h2")?.textContent?.trim() || node.getAttribute("aria-label") || (c ? c.slice(6) : "Panel");
      return {id: c ? c.slice(6) : slug(t), title: t, area: "right"};
    }
    return null;
  }
  // The group whose ⋯ menu asked for a panel that was not loaded takes it as a tab.
  const joinPending = id => {if (pendingInto?.id === id) {L = move(L, id, pendingInto.target); pendingInto = null;}};
  function register(spec) {
    if (!spec?.id) return null;
    const node = spec.element || (spec.match && D.querySelector(spec.match));
    const prev = reg.get(spec.id), p = {...known(spec.id), ...prev, ...spec, el: node || prev?.el || null};
    delete p.element;
    if (!p.el) {reg.set(spec.id, p); return p;}
    if (!p.el.id) p.el.id = "dock-panel-" + slug(p.id);
    p.el.dataset.dockPanel = p.id;
    // Bottom docks size themselves with their own grips; in a group the group decides.
    if (p.el.matches(".msg-panel,.pl-panel,.script-console")) p.el.style.height = "";
    reg.set(p.id, p);
    if (!locate(L, p.id)) L = place(L, p.id, p.area);
    joinPending(p.id);
    hidden.observe(p.el, {attributes: true, attributeFilter: ["hidden"]});
    // A module usually builds its panel and opens it in one go: the new panel takes its group's tab.
    const fresh = !prev?.el;
    p.wasOpen = isOpen(p);
    if (fresh && p.wasOpen && !p.startup) opened(p);
    schedule();
    return p;
  }
  function adopt(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.dataset.dockPanel && reg.get(node.dataset.dockPanel)?.el === node) {schedule(); return;}
    const s = specFor(node); if (s) register({...s, element: node});
  }
  // A panel's hidden attribute: opening one shows its tab (and its side bar); closing picks the next tab.
  const hidden = new MutationObserver(records => {
    for (const r of records) {
      const p = reg.get(r.target.dataset.dockPanel); if (!p) continue;
      const open = isOpen(p); if (open === p.wasOpen) continue; p.wasOpen = open;
      if (open) opened(p);
      schedule(); save();
    }
  });
  function opened(p) {
    L = activate(L, p.id);
    const at = locate(L, p.id);
    if (at && (at.where === "left" || at.where === "right") && D.body.classList.contains("hide-" + at.where)) collapse(at.where, false);
    // A module's panel docked elsewhere leaves the left side bar as it was.
    if (!matchMedia("(max-width:620px)").matches) for (const side of ["left", "right"]) if (side !== at?.where && L.hide[side] && !D.body.classList.contains("hide-" + side)) collapse(side, true);
  }
  // Panels arrive when their module builds them: side bars, the editor column and the body.
  const arrivals = new MutationObserver(records => {for (const r of records) for (const n of r.addedNodes) adopt(n);});
  function watch(node) {if (node && !node.dataset.dockWatched) {node.dataset.dockWatched = "1"; arrivals.observe(node, {childList: true});}}

  // The Properties pane's heading and inspector become one panel, so it can move like the others.
  function wrapProperties() {
    const aside = D.getElementById("properties"); if (!aside || aside.querySelector(":scope .panel-properties")) return;
    const head = aside.querySelector(":scope > .pane-heading"), ins = D.getElementById("inspector");
    if (!ins) return;
    const sec = el("section", "panel panel-properties");
    const h2 = head?.querySelector("h2"); if (h2) {h2.id ||= "properties-heading"; sec.setAttribute("aria-labelledby", h2.id);} else sec.setAttribute("aria-label", "Properties");
    if (head) sec.append(head);
    const summary = D.getElementById("canvas-selection-summary");
    if (summary) sec.append(summary);
    sec.append(ins); aside.prepend(sec);
  }

  // ---- render
  function schedule() {if (queued) return; queued = true; (globalThis.queueMicrotask || (f => Promise.resolve().then(f)))(() => {queued = false; render();});}
  function groupNode(container, key, cls) {
    let g = container.querySelector(':scope > [data-dock-group="' + key + '"]');
    if (!g) {
      g = el("div", "dock-group " + cls); g.dataset.dockGroup = key;
      const tabs = el("div", "dock-tabs ui-tabs ui-editor-tab-strip"), tablist = el("div", "visually-hidden"); tabs.dataset.tabStrip = "dock";
      tablist.setAttribute("role", "tablist");
      // A front tool's status badge sits here where the strip is wide (toolChrome below); empty otherwise.
      const lead = el("span", "ui-tool-strip-lead");
      tabs.append(tablist, lead, moreButton());
      for (const slot of [lead, tabs.querySelector(".ui-tool-strip-end")]) slotObserver?.observe(slot, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden"]});
      const body = el("div", "dock-body");
      // The outline's heading for the front panel, whose own heading the tab replaces (visually hidden).
      const heading = el("h2", "visually-hidden dock-heading");
      g.append(tabs, heading, body); watch(body); // Library inserts itself after Components, inside this body
    }
    return g;
  }
  // The tab strip's end: the counted overflow button (tabs with no room, shown only then) and ⋯ (every panel).
  function moreButton() {
    const wrap = el("span", "dock-tab-overflow"), b = el("button", "dock-tab-more ui-button");
    wrap.setAttribute("role", "presentation");
    b.type = "button";
    b.dataset.variant = "quiet"; b.dataset.size = "sm";
    b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.dataset.tooltipLabel = "More panels"; // its accessible name adds the strip's place (renderTabs)
    // The same ⋯ as Messages' More message actions: one face for every overflow menu.
    const NS = "http://www.w3.org/2000/svg", icon = D.createElementNS(NS, "svg"), dots = D.createElementNS(NS, "g");
    icon.setAttribute("class", "icon"); icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("aria-hidden", "true");
    dots.setAttribute("fill", "currentColor"); dots.setAttribute("stroke", "none");
    for (const cx of [5, 12, 19]) {const c = D.createElementNS(NS, "circle"); c.setAttribute("cx", cx); c.setAttribute("cy", 12); c.setAttribute("r", 1.7); dots.append(c);}
    icon.append(dots); b.append(icon);
    // The library's counted overflow button (K.overflowButton), built here: the dock loads before the kit.
    const over = el("button", "dock-tab-hidden-button ui-icon-button ui-overflow-button"), chevrons = D.createElementNS(NS, "svg"), use = D.createElementNS(NS, "use");
    over.type = "button"; over.dataset.size = "sm"; over.hidden = true;
    over.setAttribute("aria-haspopup", "menu"); over.setAttribute("aria-expanded", "false");
    chevrons.setAttribute("class", "icon"); chevrons.setAttribute("aria-hidden", "true"); use.setAttribute("href", "#i-chevrons"); chevrons.append(use);
    over.append(chevrons, el("span", "ui-overflow-n"));
    // Between them, a front tool's own controls (toolChrome below); empty for any other panel.
    wrap.append(over, el("span", "ui-tool-strip-end"), b); globalThis.WaffleWorkbench?.wholePixels(over); // on whole pixels, as the tabs are
    return wrap;
  }
  function setOverflow(over, n) {
    over.hidden = !n;
    if (over.lastChild.textContent !== String(n)) over.lastChild.textContent = String(n);
    const label = n + " more " + (n === 1 ? "tab" : "tabs"), name = label + ", " + over.closest(".dock-tabs").dataset.place;
    if (over.getAttribute("aria-label") !== name) {over.setAttribute("aria-label", name); over.title = label;}
  }
  // Tabs that do not fit first shrink: their labels end in an ellipsis (the full name stays the tab's name and is
  // its tooltip, tooltip.js), each down to about eight characters (tabMin; or its own width, if less). Only when the strip cannot hold them at that width do
  // the last ones leave it for the counted overflow button (», how many), which lists them; the active tab never
  // leaves (it takes the last slot). Measured once per render or resize of the strip, never per frame, so neither
  // hover nor the × changes a width.
  // The shortest a shrunk tab gets: about eight characters of its label (dock.css --dock-tab-min, resolved in px).
  const tabMin = tab => parseFloat(tab && getComputedStyle(tab).getPropertyValue("--dock-tab-min")) || 80;
  // Shrunk widths for the tabs kept in a strip: each gives up room in proportion to how far it can shrink, on whole pixels.
  function shrinkTo(tabs, natural, mins, budget) {
    const sum = list => list.reduce((a, b) => a + b, 0), slack = sum(natural.map((w, i) => w - mins[i])), excess = Math.max(0, sum(natural) - budget);
    const widths = natural.map((w, i) => slack ? Math.max(mins[i], Math.floor(w - (w - mins[i]) * Math.min(1, excess / slack))) : mins[i]);
    for (let i = 0, spare = budget - sum(widths); spare > 0 && i < widths.length; i++) if (widths[i] < natural[i]) {widths[i]++; spare--;}
    tabs.forEach((t, i) => t.style.setProperty("--dock-tab-w", widths[i] + "px"));
  }
  // The full width of what a tool put after the tabs (its status badge), however little room it has now.
  function leadWidth(strip) {
    const lead = strip.querySelector(":scope > .ui-tool-strip-lead");
    if (!lead?.firstElementChild) return 0;
    lead.style.flex = "none";
    const w = Math.ceil(lead.getBoundingClientRect().width);
    lead.style.flex = "";
    return w;
  }
  const stripMetrics = new WeakMap(), dirtyTight = new Set();
  let resizing = false, stripEpoch = 0;
  const slotSignature = slot => !slot ? "" : [...slot.children].map(n => (n.hidden ? "0" : "1") + (n.className || "") + ":" + (n.textContent || "") + ":" + n.querySelectorAll("[hidden]").length).join("\u0002");
  function stripSignature(strip, wrap, tabs) {
    const root = D.documentElement.dataset;
    const lead = strip.querySelector(":scope > .ui-tool-strip-lead"), end = wrap.querySelector(":scope > .ui-tool-strip-end");
    let sig = [root.density || "", root.fontSize || "", root.theme || "", root.pointer || "", D.documentElement.dir || "",
      slotSignature(lead), slotSignature(end)].join("\u0001");
    for (const t of tabs) sig += "\u0001" + (t.dataset.tabFor || "") + ":" + (t.querySelector(".dock-tab-label")?.textContent || "") + (t.classList.contains("is-active") ? "*" : "") + (t.querySelector(":scope > .dock-tab-close") ? "x" : "");
    return sig;
  }
  function fitTabs(strip, force = false, measuredW = null) {
    const wrap = strip.querySelector(":scope > .dock-tab-overflow");
    if (!wrap) return;
    const over = wrap.querySelector(".dock-tab-hidden-button"), tabs = [...strip.querySelectorAll(":scope > .dock-tab-wrap")];
    const clearTabs = () => {
      for (const t of tabs) {t.classList.remove("dock-tab-hidden", "dock-tab-squeezed"); t.style.removeProperty("--dock-tab-w");}
      strip.classList.remove("dock-tabs-shrink"); setOverflow(over, 0);
    };
    if (strip.hidden || !tabs.length) {
      stripMetrics.delete(strip);
      dirtyTight.delete(strip);
      clearTabs();
      return;
    }
    let m = !force ? stripMetrics.get(strip) : null;
    if (m && !(resizing && m.epoch === stripEpoch)) {
      if (m.sig !== stripSignature(strip, wrap, tabs)) m = null;
    }
    const stripW = measuredW != null ? measuredW : strip.clientWidth;
    if (m && (!stripW || stripW === m.lastWidth)) return;
    const fresh = !m;
    if (fresh) {
      const sig = stripSignature(strip, wrap, tabs);
      clearTabs();
      // Whole pixels, rounded up as calc-size() (or WaffleWholePixels, without it) lays the tabs out.
      const least = Math.ceil(tabMin(tabs[0].firstElementChild));
      const natural = tabs.map(t => Math.ceil(t.getBoundingClientRect().width - .01)), mins = natural.map(w => Math.min(w, least));
      const sum = list => list.reduce((a, b) => a + b, 0);
      m = {
        sig, epoch: stripEpoch, natural, mins, sumNatural: sum(natural), sumMins: sum(mins),
        wrapBaseW: wrap.offsetWidth, wrapOverW: 0, leadW: leadWidth(strip),
        rtl: !!(tabs[0] && getComputedStyle(tabs[0]).direction === "rtl"),
        tightNatural: null, shrunk: false, lastWidth: 0
      };
    } else {
      m.epoch = stripEpoch;
    }
    let budget = stripW - m.wrapBaseW;
    // A front tool's status badge follows the tabs (toolChrome). It takes the room the tabs can spare above their
    // minimum widths, so a long tab name ends in an ellipsis before the status is cut short.
    budget -= Math.min(m.leadW, Math.max(0, budget - m.sumMins));
    if (!resizing && strip.scrollLeft) strip.scrollLeft = 0;
    if (m.sumNatural <= budget) {
      if (!fresh && !m.shrunk) {m.lastWidth = stripW; return;}
      if (m.shrunk) clearTabs();
      m.shrunk = false;
      dirtyTight.delete(strip);
      if (m.tightNatural) tabs.forEach((w, i) => w.toggleAttribute("data-tight", m.tightNatural[i]));
      else m.tightNatural = markTight(tabs, m.rtl);
    } else {
      const workMins = m.mins.slice();
      strip.classList.add("dock-tabs-shrink");
      let keep = tabs.map((_, i) => i);
      if (m.sumMins > budget) {
        setOverflow(over, 1);
        if (!m.wrapOverW) m.wrapOverW = wrap.offsetWidth; // the button takes its room first
        budget = stripW - m.wrapOverW;
        const active = Math.max(0, tabs.findIndex(t => t.classList.contains("is-active")));
        const kept = new Set();
        let used = 0;
        for (let i = 0; i < tabs.length && used + workMins[i] <= budget; i++) {kept.add(i); used += workMins[i];}
        let squeezed = false;
        if (!kept.has(active)) {
          for (const i of [...kept].reverse()) {if (used + workMins[active] <= budget) break; kept.delete(i); used -= workMins[i];}
          kept.add(active);
          if (used + workMins[active] > budget) {squeezed = true; workMins[active] = Math.max(0, budget - used);} // too narrow for even its minimum
        }
        tabs.forEach((t, i) => {
          t.classList.toggle("dock-tab-squeezed", squeezed && i === active);
          t.classList.toggle("dock-tab-hidden", !kept.has(i));
        });
        setOverflow(over, tabs.length - kept.size);
        keep = [...kept].sort((a, b) => a - b);
      } else {
        for (const t of tabs) t.classList.remove("dock-tab-hidden", "dock-tab-squeezed");
        setOverflow(over, 0);
      }
      shrinkTo(keep.map(i => tabs[i]), keep.map(i => m.natural[i]), keep.map(i => workMins[i]), budget);
      m.shrunk = true;
      if (resizing) dirtyTight.add(strip);
      else markTight(tabs, m.rtl);
    }
    m.lastWidth = stripW;
    if (fresh && stripW > 0 && m.natural.every(w => w > 0)) stripMetrics.set(strip, m);
  }
  // A tight tab: its ×, where it is drawn, would cover the tab's centre or leave its label less room than the × itself,
  // so a press meant for the tab could land on it. controls.css then shows that × only on the selected tab under a
  // pointer, never on touch. Read once the widths are set; the × takes no room, so marking a tab changes no width.
  function markTight(tabs, rtl = tabs[0] && getComputedStyle(tabs[0]).direction === "rtl") {
    const tight = tabs.map(w => {
      const r = w.getBoundingClientRect(), c = w.querySelector(":scope > .dock-tab-close")?.getBoundingClientRect(), l = w.querySelector(".dock-tab-label")?.getBoundingClientRect();
      if (!r.width || !c?.width || !l) return false;
      const start = rtl ? r.right - c.right : c.left - r.left, room = rtl ? l.right - c.right : c.left - l.left;
      return start <= r.width / 2 || room < c.width;
    });
    tabs.forEach((w, i) => w.toggleAttribute("data-tight", tight[i]));
    return tight;
  }
  // The tabs the strip has no room for, in strip order.
  function hiddenTabs(strip) {
    return [...strip.querySelectorAll(":scope > .dock-tab-wrap.dock-tab-hidden > [data-dock-tab]")];
  }
  const toFront = p => {if (!p) return; opened(p); render(); save(); focusPanel(p);};
  function dropdown(button, entries) {
    globalThis.WaffleLazy?.need?.("WaffleContextMenu").then(menu => {if (button.isConnected) menu.dropdown(button, entries, {host: host || globalThis.WaffleNavHost});},
      e => info(e.message));
  }
  // The counted overflow button's list: the tabs with no room, in strip order; choosing one brings it to the front.
  function hiddenMenu(button) {
    dropdown(button, hiddenTabs(button.closest(".dock-tabs")).map(t => ({label: title(reg.get(t.dataset.dockTab) || {id: t.dataset.dockTab}), enabled: true, run: () => toFront(reg.get(t.dataset.dockTab))})));
  }
  // The ⋯ menu: every panel, with a check on each open one. A closed panel opens as a tab of this group; an open one
  // comes to the front where it is.
  function overflowMenu(more) {
    const key = more.closest(".dock-tabs").parentElement.dataset.dockGroup || "";
    dropdown(more, panelChoices().map(id => {
      const p = reg.get(id), on = isOpen(p) && !!locate(L, id);
      return {label: title(p || known(id)), checked: on, enabled: true, run: () => on ? toFront(p) : openInto(id, key)};
    }));
  }
  // Window › Panels' order with Projects first, then any other panel that can open (extensions).
  function panelChoices() {
    const ids = ["projects", ...[...D.querySelectorAll("#sub-window-panels [data-dock-target]:not([hidden])")].map(b => b.dataset.dockTarget)];
    for (const [id, p] of reg) if (!ids.includes(id) && (isOpen(p) || p.action && scopeMatches(p, D.body.dataset.kind))) ids.push(id);
    return [...new Set(ids)].filter(id => (reg.get(id) || known(id)) && (id !== "design-query" || globalThis.WafflePrefs?.get?.("butter.query") !== false));
  }
  // A closed panel joins the group as a tab, then opens; a panel whose module is not loaded yet joins on arrival.
  function openInto(id, key) {
    const [area, group] = key.split(":"), target = {area, mode: "tab", group: +group};
    if (reg.get(id)?.el) {L = move(L, id, target); render(); save();} else pendingInto = {id, target};
    openPanel(id);
  }
  const stripObserver = typeof ResizeObserver === "function" ? new ResizeObserver(entries => {
    for (const en of entries) {
      const box = en.borderBoxSize?.[0]?.inlineSize ?? en.contentRect?.width;
      fitTabs(en.target, false, box != null ? Math.round(box) : null);
    }
  }) : null;
  // A tool changes its badge and its strip controls while it is open: the strip then fits its tabs again, once per frame.
  const refit = new Set();
  const slotObserver = typeof MutationObserver === "function" ? new MutationObserver(list => {
    stripEpoch++;
    const first = !refit.size;
    for (const m of list) {const strip = (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest(".dock-tabs"); if (strip) refit.add(strip);}
    if (first && refit.size) requestAnimationFrame(() => {const strips = [...refit]; refit.clear(); for (const strip of strips) if (strip.isConnected) fitTabs(strip, true);});
  }) : null;
  // A tab is its panel's name, in a label that can end in an ellipsis when the strip shrinks its tabs.
  function tabLabel(t, p) {
    let name = t.querySelector(":scope > .dock-tab-label");
    if (!name) {t.textContent = ""; name = el("span", "dock-tab-label ui-tab-label"); t.append(name);}
    if (name.textContent !== title(p)) name.textContent = title(p);
  }
  // Every group with an open panel shows its strip, one tab or many, in one face (the library's dock strip): the tab
  // names the panel and carries its × (over the label's end, taking no room), its drag and the ⋯ menu, so a lone panel
  // works like one among others.
  function renderTabs(g, gr, openPanels, label, place) {
    const strip = g.firstElementChild;
    strip.dataset.place = place;
    strip.querySelector(".dock-tab-more").setAttribute("aria-label", "More panels, " + place);
    const show = openPanels.length > 0;
    strip.hidden = !show;
    if (!strip.dataset.overflowWatched && stripObserver) {strip.dataset.overflowWatched = "1"; stripObserver.observe(strip);}
    const tablist = strip.firstElementChild;
    tablist.setAttribute("aria-label", label);
    // Each visible close button sits beside its tab. The tablist owns only tabs.
    if (show) tablist.setAttribute("aria-owns", openPanels.map(p => "dock-tab-" + slug(p.id)).join(" "));
    else tablist.removeAttribute("aria-owns");
    g.classList.toggle("is-tabbed", show);
    const want = show ? openPanels : [];
    const have = [...strip.querySelectorAll(":scope > .dock-tab-wrap")];
    have.forEach((w, i) => {if (!want[i] || w.dataset.tabFor !== want[i].id) w.remove();});
    want.forEach((p, i) => {
      let w = strip.children[i + 1];
      if (!w || w.dataset.tabFor !== p.id) {
        w = el("span", "dock-tab-wrap ui-tab-wrap editor-chrome-tab"); w.dataset.tabFor = p.id; w.setAttribute("role", "presentation");
        const t = el("button", "dock-tab ui-tab"); t.type = "button"; t.setAttribute("role", "tab"); t.dataset.dockTab = p.id; t.id = "dock-tab-" + slug(p.id);
        t.setAttribute("aria-controls", p.el.id);
        w.append(t); globalThis.WaffleWorkbench?.wholePixels(t); // the × and the next tab follow on whole pixels
        t.setAttribute("aria-keyshortcuts", "Delete Backspace");
        const x = el("button", "dock-tab-close ui-tab-close ui-chrome-action ui-chrome-action-compact ui-dismiss-glyph", "×"); x.type = "button"; x.dataset.hover = "ink"; x.tabIndex = -1; x.dataset.dockClose = p.id; x.title = "Close " + title(p); x.setAttribute("aria-label", "Close " + title(p)); w.append(x);
        strip.insertBefore(w, strip.children[i + 1] || null);
      }
      const t = w.firstElementChild, on = p.id === gr.active;
      tabLabel(t, p);
      t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; w.classList.toggle("is-active", on);
      const close = w.querySelector(".dock-tab-close");
      if (close) {
        close.tabIndex = on ? 0 : -1;
        const label = "Close " + title(p);
        if (close.getAttribute("aria-label") !== label) { close.title = label; close.setAttribute("aria-label", label); }
      }
    });
  }
  function indicatorRect(strip) {
    const slide = strip.querySelector(".dock-tab-slide");
    if (slide) return slide.getBoundingClientRect();
    const active = strip.querySelector(".dock-tab-wrap.is-active");
    if (!active) return null;
    const {left,width} = active.getBoundingClientRect();
    const inset = parseFloat(getComputedStyle(active,"::after").insetInlineStart) || 0;
    return {left:left + inset,width:Math.max(0,width - inset * 2)};
  }
  function animateTabChange(strip, previous) {
    const motion = globalThis.WaffleMotionUI;
    const old = strip.querySelector(".dock-tab-slide");
    if (old) {motion?.cancel(old); old.remove(); strip.classList.remove("dock-sliding");}
    if (strip.hidden || !previous || !motion?.moves()) return;
    const bounds = strip.getBoundingClientRect(), next = indicatorRect(strip);
    if (!next?.width || !previous.width || next.left === previous.left && next.width === previous.width) return;
    const indicator = el("span","dock-tab-slide");
    indicator.setAttribute("aria-hidden","true");
    indicator.style.width = next.width + "px";
    strip.append(indicator); strip.classList.add("dock-sliding");
    const x = edge => edge.left - bounds.left + strip.scrollLeft;
    const to = "translateX(" + x(next) + "px)";
    indicator.style.transform = to;
    motion.enter(indicator,{from:{transform:"translateX(" + x(previous) + "px) scaleX(" + (previous.width / next.width) + ")"},
      to:{transform:to},duration:"base",done:() => {indicator.remove(); strip.classList.remove("dock-sliding");}});
  }
  function syncHostState(p, hostName, tabbed) {
    if (!p?.el) return;
    const nextHost = hostName || "float";
    const nextTabbed = !!tabbed;
    const prevHost = p.host || p.el.dataset.dockHost || "";
    const prevTabbed = p.el.dataset.dockTabbed === "true";
    p.host = nextHost;
    p.el.dataset.dockHost = nextHost;
    p.el.dataset.dockTabbed = String(nextTabbed);
    if (prevHost !== nextHost || prevTabbed !== nextTabbed) {
      const width = Math.round(p.el.getBoundingClientRect().width) || 0;
      const detail = {host: nextHost, tabbed: nextTabbed, width};
      try { p.onHostChange?.(detail); } catch {}
      try { p.el.dispatchEvent(new CustomEvent("ui-tool-host-change", {detail})); } catch {}
    }
  }
  // A tool's tab strip is its title bar, so the front tool's own chrome rides in it: Float and Pop out with the strip's
  // other actions and, where the strip is wide (a floating window, the bottom bar), its status badge after the tabs and
  // its header actions before Pop out (WaffleToolSurface places them). A side bar has no room beside its tabs, so there
  // the badge and the actions keep a row under them. A tool behind another tab takes its chrome back.
  function toolChrome(strip, ps, front, where) {
    const lead = strip.querySelector(":scope > .ui-tool-strip-lead"), end = strip.querySelector(":scope > .dock-tab-overflow > .ui-tool-strip-end");
    if (!lead || !end) return;
    for (const p of ps) if (p.transient && p !== front) {try {p.placeChrome?.(null);} catch {}}
    if (front?.transient && front.placeChrome) {try {front.placeChrome({lead: where === "left" || where === "right" ? null : lead, end});} catch {}}
    else if (lead.firstChild || end.firstChild) {lead.replaceChildren(); end.replaceChildren();}
  }
  // A panel its module moved into a dialog of its own (Calculators' float button) is left there.
  const panelsIn = gr => gr.panels.map(id => reg.get(id)).filter(p => p?.el && !p.el.closest("dialog") && p.el.ownerDocument === D);
  // Where a group is, for the buttons every strip repeats: its area, and its number among several that show there.
  function placeOf(gr, where) {
    const float = where === "float", shown = (float ? L.floats : L.areas[where]).filter(x => panelsIn(x).some(isOpen));
    return (float ? "floating window" : AREA_NAME[where]) + (shown.length > 1 ? (float ? " " : ", group ") + (shown.indexOf(gr) + 1) : "");
  }
  function fillGroup(g, gr, where) {
    const body = g.lastElementChild, ps = panelsIn(gr);
    // Move only what is out of place: re-parenting resets a panel's scroll position.
    let i = 0;
    for (const p of ps) {if (body.children[i] !== p.el) body.insertBefore(p.el, body.children[i] || null); i++;}
    const open = ps.filter(isOpen);
    if (!open.some(p => p.id === gr.active)) gr.active = open[0]?.id || gr.active;
    const strip = g.firstElementChild, previous = g.dataset.activePanel;
    const switched = previous && previous !== gr.active;
    const priorRect = switched && globalThis.WaffleMotionUI?.moves() && indicatorRect(strip);
    if (previous !== gr.active) g.dataset.activePanel = gr.active || "";
    // Every docked panel is a tab panel named by its tab (dock.css hides a heading that only repeats it).
    for (const p of ps) {
      p.el.classList.toggle("dock-inactive", p.id !== gr.active);
      p.el.classList.add("dock-tabbed");
      if (!p.el.hasAttribute("role")) {p.el.dataset.dockRole = "1"; p.el.setAttribute("role", "tabpanel");}
      if (p.el.dataset.dockRole) p.el.setAttribute("aria-labelledby", "dock-tab-" + slug(p.id));
      // Every panel has its tab, so a tool is always "tabbed": the tab carries its title and its close.
      syncHostState(p, where, true);
    }
    renderTabs(g, gr, open, (where === "float" ? "Floating" : AREA_NAME[where].replace(/^./, c => c.toUpperCase())) + " tabs", placeOf(gr, where));
    toolChrome(strip, ps, open.find(p => p.id === gr.active), where);
    nameGroup(g, reg.get(gr.active));
    if (switched) animateTabChange(strip,priorRect);
    g.classList.toggle("dock-empty", !open.length);
    // Sized to its content only while a group below it shares the area: dock-fill (render(), the drop preview) wins in dock.css.
    g.classList.toggle("dock-auto", !!gr.auto && !gr.size);
    g.style.flex = gr.size ? "0 0 " + gr.size + "px" : "";
    return {open, count: open.length};
  }
  // The group's hidden h2 names its front panel for the outline (dock.css hides the panel's own title), unless a
  // heading of its own still shows (an extension panel that titles itself further down).
  function nameGroup(g, p) {
    const h = g.querySelector(":scope > .dock-heading"); if (!h) return;
    const front = p && isOpen(p) ? p : null, label = front ? title(front) : "";
    if (h.textContent !== label) h.textContent = label;
    const tabbed = !!front?.el.classList.contains("dock-tabbed");
    const own = front && [...front.el.querySelectorAll(":scope > :is(header,.pane-heading,.msg-head,.script-bar) h2")].some(n => {
      // dock.css hides direct h2 headings inside a tabbed panel's header/.pane-heading without needing a layout check.
      if (tabbed && n.parentElement?.parentElement === front.el && n.parentElement.matches("header,.pane-heading")) return false;
      return n.checkVisibility?.() ?? !!n.getClientRects().length;
    });
    h.hidden = !front || !!own;
  }
  function sash(kind, extra) {
    const s = el("div", "dock-sash dock-sash-" + kind); s.setAttribute("role", "separator"); s.tabIndex = 0;
    s.dataset.sash = kind; if (extra) Object.assign(s.dataset, extra);
    return s;
  }
  function revealActiveTabs() {
    for (const strip of D.querySelectorAll(".dock-tabs")) fitTabs(strip);
  }
  function render() {
    if (!L) return;
    stripEpoch++;
    const focus = D.activeElement;
    for (const a of AREAS) {
      const box = areaEl(a); if (!box) continue;
      box.classList.add("dock-area"); box.dataset.dockArea = a;
      const list = L.areas[a], keys = new Set();
      let visible = 0, prevVisible = null;
      list.forEach((gr, i) => {
        const key = a + ":" + i; keys.add(key);
        const g = groupNode(box, key, "dock-in-" + a);
        const anchor = box.querySelector(":scope > .dock-sash-" + a);
        const want = [...box.querySelectorAll(":scope > .dock-group")][i];
        if (want !== g) box.insertBefore(g, want || anchor || null);
        const {count: n} = fillGroup(g, gr, a);
        // A sash between this group and the visible one before it.
        let s = g.previousElementSibling?.matches?.(".dock-sash-group") ? g.previousElementSibling : null;
        if (n && prevVisible != null) {
          if (!s) {s = sash("group", {area: a}); g.before(s);}
          s.dataset.group = String(prevVisible); s.setAttribute("aria-orientation", a === "bottom" ? "vertical" : "horizontal");
          s.setAttribute("aria-label", "Resize " + title(reg.get(list[prevVisible].active) || {id: "panel"}) + " group");
        } else s?.remove();
        if (n) {prevVisible = i; visible++;}
      });
      for (const g of box.querySelectorAll(":scope > .dock-group")) if (!keys.has(g.dataset.dockGroup)) {
        // Panels still inside a dropped group go back to the area (the next render places them).
        if (g.previousElementSibling?.matches?.(".dock-sash-group")) g.previousElementSibling.remove();
        for (const p of [...g.lastElementChild.children]) box.append(p);
        g.remove();
      }
      for (const s of box.querySelectorAll(":scope > .dock-sash-group")) if (!s.nextElementSibling?.matches?.(".dock-group")) s.remove();
      // The last visible group fills what is left.
      const vis = [...box.querySelectorAll(":scope > .dock-group:not(.dock-empty)")];
      vis.forEach((g, i) => g.classList.toggle("dock-fill", i === vis.length - 1));
      if (!box.querySelector(":scope > .dock-sash-" + a)) box.append(sash(a));
      const edge = box.querySelector(":scope > .dock-sash-" + a);
      edge.setAttribute("aria-orientation", a === "bottom" ? "horizontal" : "vertical");
      edge.setAttribute("aria-label", "Resize " + AREA_NAME[a]);
      box.append(edge);
      const titles = vis.map(g => title(reg.get(L.areas[a][+g.dataset.dockGroup.split(":")[1]]?.active) || {id: ""})).filter(Boolean);
      if (a !== "bottom") D.body.classList.toggle("dock-empty-" + a, !visible);
      // A side bar left with nothing open is also collapsed, so the commands that show it (Properties panel,
      // F2, Show in Properties) reach toggle-right, which opens Properties again when it was closed.
      if (a !== "bottom" && !visible && !D.body.classList.contains("hide-" + a)) collapse(a, true);
      else box.hidden = !visible;
      if (titles.length) box.setAttribute("aria-label", titles.join(", "));
    }
    renderFloats();
    sizes();
    for (const border of D.querySelectorAll(".dock-sash-group")) syncGroupSash(border);
    revealActiveTabs();
    syncMenus();
    // Settle deferred Properties before a newly shown field can take an edit.
    host?.revealInspector?.();
    if (focus && focus !== D.activeElement && focus.isConnected && !focus.closest(".dock-inactive")) try {focus.focus({preventScroll: true});} catch {}
  }
  function ensureFloatsRoot() {
    if (!floatsRoot || !floatsRoot.isConnected) {
      floatsRoot = D.getElementById("dock-floats") || el("div", "dock-floats");
      floatsRoot.id = "dock-floats";
      if (!floatsRoot.isConnected) {
        const foot = D.querySelector("body > .statusbar");
        if (foot) foot.before(floatsRoot); else D.body.append(floatsRoot);
      }
    }
    return floatsRoot;
  }
  function promoteFloat(w) {
    if (w) w.style.zIndex = String(++floatZ);
  }
  // Where a float is drawn: its own size and place, as far as the window holds them. The layout keeps what the user set,
  // so a float that a smaller window pressed in grows back with it. A move or a resize starts from what is drawn, and
  // stores only the side it changes.
  function floatBox(w, f) {
    const vw = innerWidth || 1200, vh = innerHeight || 800, y = captionTop();
    const width = Math.min(Math.max(f.w, parseFloat(w.style.minWidth) || 0), vw - 16), height = Math.min(Math.max(f.h, parseFloat(w.style.minHeight) || 0), vh - 16 - y);
    return {left: Math.max(0, Math.min(f.x, vw - width)), top: Math.max(y, Math.min(f.y, vh - height)), width, height};
  }
  function placeFloats() {
    for (const w of D.querySelectorAll(".dock-float")) {
      const {f} = floatOf(w);
      if (f) for (const [side, px] of Object.entries(floatBox(w, f))) w.style[side] = px + "px";
    }
  }
  function renderFloats() {
    const keep = new Set();
    const container = L.floats.length ? ensureFloatsRoot() : null;
    L.floats.forEach((f, i) => {
      const key = "float:" + i; keep.add(key);
      let w = D.querySelector('.dock-float[data-dock-float="' + key + '"]');
      // The window's tab strip is its title bar: its empty space moves the window (arrows from the keyboard,
      // Alt+arrows resize), and Dock sits before the ⋯ at its end.
      if (!w) {
        w = el("div", "dock-float"); w.dataset.dockFloat = key; w.setAttribute("role", "region");
        const g = groupNode(w, key, "dock-in-float"), strip = g.firstElementChild;
        strip.tabIndex = 0; strip.setAttribute("role", "group");
        const back = el("button", "dock-float-dock ui-chrome-action ui-chrome-action-compact", "Dock"); back.type = "button"; back.dataset.hover = "ink";
        strip.querySelector(":scope > .dock-tab-overflow > .dock-tab-more").before(back);
        w.append(g); container.append(w);
        promoteFloat(w);
        floatObserver?.observe(w);
      } else if (container && w.parentElement !== container) {
        container.append(w);
      }
      const g = w.querySelector(":scope > .dock-group");
      const {open, count: n} = fillGroup(g, f, "float");
      const t = title(reg.get(f.active) || {id: "Panel"});
      const back = w.querySelector(".dock-float-dock"); back.title = "Dock " + t + " back to its side bar"; back.setAttribute("aria-label", back.title);
      g.firstElementChild.setAttribute("aria-label", t + " floating window: arrows move, Alt+arrows resize");
      w.setAttribute("aria-label", t + " (floating)");
      w.hidden = !n;
      const minW = Math.max(MIN.floatW, ...open.map(p => p.minSize?.w || 0));
      const minH = Math.max(MIN.floatH, ...open.map(p => p.minSize?.h || 0));
      w.style.minWidth = minW + "px"; w.style.minHeight = minH + "px";
    });
    for (const w of D.querySelectorAll(".dock-float")) if (!keep.has(w.dataset.dockFloat)) {
      for (const p of [...w.querySelectorAll(":scope > .dock-group > .dock-body > *")]) (areaEl(reg.get(p.dataset.dockPanel)?.area || "left") || D.body).append(p);
      w.remove();
    }
    placeFloats();
  }
  // Each size is a CSS variable on the one element it sizes: index.html sets the side bars' before first paint.
  function applySize(a) {
    const el = a === "bottom" ? bottomEl() : D.getElementById("workbench");
    if (!el) return;
    const name = a === "bottom" ? "--dock-bottom-h" : "--dock-" + a, px = L.sizes[a];
    const next = px ? "min(" + px + "px," + (a === "bottom" ? "70vh" : "45vw") + ")" : "";
    if (el.style.getPropertyValue(name) === next) return;
    if (next) el.style.setProperty(name, next); else el.style.removeProperty(name);
  }
  function sizes() {for (const a of AREAS) applySize(a);}
  function collapse(side, hide) {
    D.body.classList.toggle("hide-" + side, hide);
    for (const t of D.querySelectorAll('[data-action="toggle-' + side + '"]')) {
      if (t.getAttribute("role") !== "menuitemcheckbox" && !t.hasAttribute("data-checkable")) t.setAttribute("aria-expanded", String(!hide));
    }
    if (L) syncMenus();
    try {globalThis.dispatchEvent(new Event("resize"));} catch {}
  }

  // ---- persistence
  function readToolSlots() {
    const raw = pref(TOOL_SLOTS, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? {...raw} : {};
  }
  function saveWindowSlot(id, bounds) {
    const p = reg.get(id);
    if (!p?.transient || p.rememberPosition === false) return;
    if (bounds) {
      p.windowBounds = {
        x: Math.round(bounds.x ?? 80),
        y: Math.round(bounds.y ?? 80),
        w: Math.round(bounds.w ?? 480),
        h: Math.round(bounds.h ?? 420),
      };
    }
    if (!p.windowBounds) return;
    const slots = readToolSlots();
    slots[id] = {where: "window", ...p.windowBounds};
    setPref(TOOL_SLOTS, slots);
  }
  function saveToolSlot(id) {
    const p = reg.get(id);
    if (!p?.transient || p.rememberPosition === false) return;
    if (p.host === "window") { saveWindowSlot(id); return; }
    const at = locate(L, id);
    if (!at) return;
    const slots = readToolSlots();
    // The last OS window rectangle outlives a dock-back, so Pop out reopens the window where it was.
    const prev = slots[id], win = prev?.where === "window" ? {x: prev.x, y: prev.y, w: prev.w, h: prev.h} : prev?.win;
    if (at.where === "float") {
      slots[id] = {where: "float", x: Math.round(at.group.x), y: Math.round(at.group.y), w: Math.round(at.group.w), h: Math.round(at.group.h)};
    } else {
      slots[id] = {where: at.where, group: at.index};
    }
    if (win && Number.isFinite(win.x) && Number.isFinite(win.y)) slots[id].win = win;
    setPref(TOOL_SLOTS, slots);
  }
  function toolSlot(id) { return readToolSlots()[id] || null; }
  function snapshot() {
    const transientIds = new Set([...reg.values()].filter(p => p.transient).map(p => p.id));
    const o = transientIds.size ? stripTransient(L, transientIds) : clone(L);
    // A narrow window hides both side bars by itself: keep the collapsed state chosen at full width.
    if (!matchMedia("(max-width:620px)").matches) {o.hide = {}; for (const a of ["left", "right"]) if (D.body.classList.contains("hide-" + a)) o.hide[a] = true;}
    delete o.open; delete o.closed;
    const closed = STARTUP.filter(id => reg.get(id)?.el && !isOpen(reg.get(id)));
    if (closed.length) o.closed = closed;
    o.custom = isCustom(o);
    return o;
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!L) return;
      const o = snapshot(); L.hide = o.hide;
      lastSaved = JSON.stringify(o); setPref(PREF, o);
      if (pref(AUTO, false) && kindSeen) keepKind(kindSeen, o);
    }, 150);
  }
  let lastSaved = "";
  // This window's layout for each kind of document. What is stored counts when a window opens.
  let kinds = pref(SLOTS, null) || {};
  function keepKind(kind, layout) {kinds = {...kinds, [kind]: layout}; setPref(SLOTS, kinds);}
  // A layout from Import Settings applies at once. One that another window stored is that window's own arrangement.
  function prefChanged({key, value, remote}) {
    if (key === SLOTS && !remote) kinds = value || {};
    if (key === AUTO && remote) kinds = {};
    if (key === PREF && !remote && value && JSON.stringify(value) !== lastSaved) apply(value, {quiet: true});
    if (key === NAMED || key === AUTO || key === "butter.query") syncMenus();
  }

  // ---- applying layouts
  function opener(p) {
    const close = p.el?.querySelector(':scope > header button[aria-label^="Close"], :scope > header button[title^="Close"], :scope > .pane-heading button[aria-label^="Close"]');
    return close;
  }
  function closePanel(id) {
    const p = reg.get(id); if (!p || (!p.transient && !isOpen(p))) return;
    const current = D.activeElement, group = current?.closest?.(".dock-group");
    const back = current?.dataset.dockTab === id || current?.dataset.dockClose === id || p.el?.contains(current);
    // A tool closes itself. A startup panel has no module: the dock hides it (a side bar left with nothing
    // open folds away).
    if (p.transient && typeof p.requestClose === "function") p.requestClose();
    else if (p.startup) p.el.hidden = true;
    else {
      const b = opener(p);
      if (b) b.click(); else if (p.action) host?.act?.(p.action);
    }
    if (back) requestAnimationFrame(() => {
      if (isOpen(p) || (D.activeElement !== D.body && D.activeElement !== current)) return;
      if (!group?.getClientRects().length) {globalThis.WaffleShell?.focusEditor(); return;}
      const tab = group.querySelector(".dock-tabs:not([hidden]) .dock-tab[aria-selected=true]");
      if (tab) tab.focus(); else globalThis.WaffleShell?.focusEditor();
    });
  }
  function defaultFloatRect(spec) {
    const vw = innerWidth || 1200, vh = innerHeight || 800, top = captionTop();
    const minW = Math.max(MIN.floatW, spec.minSize?.w || 0), minH = Math.max(MIN.floatH, spec.minSize?.h || 0);
    const w = Math.min(vw - 24, Math.max(minW, spec.defaultSize?.w || 480));
    const h = Math.min(vh - top - 24, Math.max(minH, spec.defaultSize?.h || 420));
    const x = Math.max(0, Math.round((vw - w) / 2));
    const y = Math.max(top, Math.round(top + (vh - top - h) * 0.35));
    return {x, y, w: Math.round(w), h: Math.round(h)};
  }
  function registerTool(spec) {
    if (!spec?.id || !spec.element) return null;
    const id = spec.id, node = spec.element;
    node.id ||= "dock-panel-" + slug(id);
    node.dataset.dockPanel = id;
    node.hidden = false;
    const p = {
      id,
      title: spec.title || id,
      el: node,
      area: spec.preferredDockArea || "right",
      scope: spec.scope || "any",
      transient: true,
      defaultHost: spec.defaultHost || "float",
      defaultSize: spec.defaultSize || null,
      minSize: spec.minSize || null,
      rememberPosition: spec.rememberPosition !== false,
      tearable: spec.tearable !== false,
      onHostChange: spec.onHostChange || null,
      placeChrome: spec.placeChrome || null,
      requestClose: spec.requestClose || null,
    };
    reg.set(id, p);
    const saved = p.rememberPosition ? readToolSlots()[id] : null;
    if (saved?.where === "float") {
      const vw = innerWidth || 1200, vh = innerHeight || 800, top = captionTop();
      const minW = Math.max(MIN.floatW, p.minSize?.w || 0), minH = Math.max(MIN.floatH, p.minSize?.h || 0);
      const w = Math.min(vw - 16, Math.max(minW, saved.w || p.defaultSize?.w || 480));
      const h = Math.min(vh - top - 16, Math.max(minH, saved.h || p.defaultSize?.h || 420));
      const x = Math.max(0, Math.min(saved.x ?? 80, vw - w));
      const y = Math.max(top, Math.min(saved.y ?? top + 40, vh - h));
      L = move(L, id, {area: "float", rect: {x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h)}, minW, minH});
    } else if (saved && AREAS.includes(saved.where)) {
      const list = L.areas[saved.where];
      let g = typeof saved.group === "number" && list[saved.group] && !list[saved.group].auto ? saved.group : -1;
      if (g < 0) list.forEach((x, i) => { if (!x.auto) g = i; });
      L = move(L, id, g >= 0 ? {area: saved.where, mode: "tab", group: g} : {area: saved.where, mode: "end"});
    } else if (AREAS.includes(p.defaultHost)) {
      L = place(L, id, p.defaultHost);
    } else {
      const rect = defaultFloatRect(saved?.where === "window" ? {...p, defaultSize: {w: saved.w || p.defaultSize?.w, h: saved.h || p.defaultSize?.h}} : p);
      L = move(L, id, {area: "float", rect, minW: p.minSize?.w, minH: p.minSize?.h});
    }
    joinPending(id);
    p.wasOpen = isOpen(p);
    opened(p);
    render();
    focusTool(id, spec.takesFocus);
    if (p.tearable) globalThis.WaffleLazy?.prefetch?.(["WaffleToolWindow"]);
    return p;
  }
  function unregisterTool(id) {
    const p = reg.get(id); if (!p) return;
    saveToolSlot(id);
    L = remove(L, id);
    reg.delete(id);
    if (p.el?.isConnected && p.el.ownerDocument === D) p.el.remove();
    render();
  }
  function setToolTitle(id, nextTitle) {
    const p = reg.get(id); if (!p) return;
    const next = nextTitle || id;
    if (p.title === next) return;
    p.title = next;
    render();
  }
  function setHostState(id, hostName, extra = {}) {
    const p = reg.get(id); if (!p) return;
    if (hostName === "window") {
      const prev = locate(L, id);
      if (prev) {
        p.preDetachSlot = {
          where: prev.where,
          index: prev.index,
          rect: prev.where === "float" ? {x: prev.group.x, y: prev.group.y, w: prev.group.w, h: prev.group.h} : null,
        };
        L = remove(L, id);
      }
      if (extra.bounds) {
        p.windowBounds = {
          x: Math.round(extra.bounds.x ?? 80),
          y: Math.round(extra.bounds.y ?? 80),
          w: Math.round(extra.bounds.w ?? 480),
          h: Math.round(extra.bounds.h ?? 420),
        };
      }
    }
    // In its own window the tool is no tab panel: drop the role and the label that named a dock tab
    // (the surface's own aria-label names it there). Docking back makes it a tab panel again.
    if (hostName === "window" && p.el.dataset.dockRole) {
      p.el.removeAttribute("role"); p.el.removeAttribute("aria-labelledby"); delete p.el.dataset.dockRole;
      p.el.classList.remove("dock-inactive");
    }
    syncHostState(p, hostName, !!extra.tabbed);
    if (hostName === "window") render();
  }
  function dockTool(id, area) {
    const p = reg.get(id); if (!p) return;
    const dest = AREAS.includes(area) ? area : (p.area || "right");
    const list = L.areas[dest];
    let g = -1;
    if (p.preDetachSlot?.where === dest && list[p.preDetachSlot.index] && !list[p.preDetachSlot.index].auto) {
      g = p.preDetachSlot.index;
    } else {
      list.forEach((x, i) => { if (!x.auto) g = i; });
    }
    p.preDetachSlot = null;
    moveTo(id, g >= 0 ? {area: dest, mode: "tab", group: g} : {area: dest, mode: "end"});
    focusTool(id);
  }
  function floatTool(id, rect) {
    const p = reg.get(id); if (!p) return;
    const saved = p.rememberPosition ? readToolSlots()[id] : null;
    const r = rect || (saved?.where === "float" ? saved : defaultFloatRect(p));
    moveTo(id, {area: "float", rect: {x: r.x, y: r.y, w: r.w, h: r.h}, minW: p.minSize?.w, minH: p.minSize?.h});
    focusTool(id);
  }
  // Brings a tool to the front, with the keyboard unless focus is false.
  function focusTool(id, focus = true) {
    const p = reg.get(id); if (!p) return false;
    const at = locate(L, id);
    if (at?.where === "float") promoteFloat(D.querySelector('.dock-float[data-dock-float="float:' + at.index + '"]'));
    if (at) { L = activate(L, id); render(); }
    return !focus || focusPanel(p);
  }
  // Show a panel (WaffleWorkbench.revealPanel, for every command that shows a panel: the Properties menu item, F2
  // rename; Place › Component): a closed startup panel opens, its side bar unfolds and its tab comes to the front.
  // Rendered at once, so the caller can focus a field in it. A module's panel opens through its module (which may
  // call this while it opens), so a closed one is left closed and this returns false. {front: false} leaves the
  // group's front tab as it is (the DRC inspector fills Properties while Messages, beside it, keeps the keyboard).
  function reveal(id, {front = true} = {}) {
    const p = reg.get(id);
    if (p?.startup && !isOpen(p)) {
      if (!front) p.wasOpen = true; // the hidden observer then leaves the front tab alone
      openPanel(id);
    }
    if (!isOpen(p)) return false;
    const at = locate(L, id);
    if (front) opened(p);
    else if ((at?.where === "left" || at?.where === "right") && D.body.classList.contains("hide-" + at.where)) collapse(at.where, false);
    if (matchMedia("(max-width:620px)").matches && (at?.where === "left" || at?.where === "right")) {
      collapse(at.where, false); collapse(at.where === "left" ? "right" : "left", true); // a narrow window shows one side bar
    }
    render(); save();
    return true;
  }
  function openPanel(id) {
    const p = reg.get(id) || known(id), kind = D.body.dataset.kind;
    if (!p || isOpen(reg.get(id))) return;
    if (p.startup) {if (p.el) p.el.hidden = false; return;}
    if (!p.action || p.scope && p.scope !== kind) return;
    host?.act?.(p.action);
  }
  // Projects panel / Properties panel (toggle-left, toggle-right) unfolding their side bar: a closed startup panel opens too.
  function reopen(id) {const p = reg.get(id); return !!p?.startup && !!p.el && !isOpen(p) && reveal(id);}
  // A layout's closed startup panels close, and the others open (a built-in layout closes none).
  function applyClosed(closed) {for (const id of STARTUP) {const p = reg.get(id); if (p?.el) p.el.hidden = !!closed?.includes(id);}}
  // Window › Panels: open a closed panel, bring one behind a tab to the front, or close the front one.
  function toggle(id) {
    const p = reg.get(id);
    // A torn-off tool has no slot in the layout: bring its window forward.
    if (p?.transient && p.host === "window") {globalThis.WaffleToolWindow?.focus?.(id); return;}
    if (!isOpen(p)) {openPanel(id); return;}
    const at = locate(L, id);
    if (!at) return;
    const side = at.where === "left" || at.where === "right";
    if (at.group.active === id && (!side || !D.body.classList.contains("hide-" + at.where))) closePanel(id);
    else {
      opened(p);
      render();
      focusPanel(p);
    }
    syncMenus();
    save();
  }
  function apply(layout, {quiet = false, name = null} = {}) {
    applying = true;
    const preserved = [];
    if (L) {
      // Every registered tool keeps its place, including one its scope hides on this document
      // kind: dropping it from the layout would leave its node unmanaged in the side bar.
      for (const p of reg.values()) {
        if (!p.transient || p.host === "window" || !p.el?.isConnected) continue;
        const at = locate(L, p.id);
        if (at) preserved.push({p, at});
      }
    }
    let want = normalize(layout);
    const windowed = new Set([...reg.values()].filter(p => p.transient && p.host === "window").map(p => p.id));
    if (windowed.size) {
      want = stripTransient(want, windowed);
      if (Array.isArray(want.open)) want.open = want.open.filter(id => !windowed.has(id));
    }
    if (name) want.name = name;
    L = reg.size ? [...reg.values()].filter(p => !p.transient).reduce((acc, p) => place(acc, p.id, p.area), want) : want;
    for (const {p, at} of preserved) {
      if (locate(want, p.id)) continue;
      if (at.where === "float") {
        L = move(L, p.id, {area: "float", rect: {x: at.group.x, y: at.group.y, w: at.group.w, h: at.group.h}, minW: p.minSize?.w, minH: p.minSize?.h});
      } else {
        const list = L.areas[at.where];
        let g = typeof at.index === "number" && list[at.index] && !list[at.index].auto ? at.index : -1;
        if (g < 0) list.forEach((x, i) => { if (!x.auto) g = i; });
        L = move(L, p.id, g >= 0 ? {area: at.where, mode: "tab", group: g} : {area: at.where, mode: "end"});
      }
    }
    if (name) L.name = name;
    const narrow = matchMedia("(max-width:620px)").matches;
    if (!narrow) for (const a of ["left", "right"]) collapse(a, !!want.hide[a]);
    applyClosed(want.closed);
    if (Array.isArray(want.open)) {
      const keep = new Set(want.open), typing = host?.focusMoved?.() ? D.activeElement : null;
      for (const p of reg.values()) if (!p.startup && !p.transient && isOpen(p) && !keep.has(p.id)) closePanel(p.id);
      typing?.focus({preventScroll: true});   // (a panel that closes gives the keyboard to the drawing: not from where the person put it meanwhile)
      for (const id of want.open) openPanel(id);
    }
    render(); save();
    applying = false;
    if (!quiet) info("Layout: " + (L.name || "custom"));
  }
  function named() {const n = pref(NAMED, {}); return n && typeof n === "object" && !Array.isArray(n) ? n : {};}
  function applyBuiltin(key) {const b = builtin(key); if (b) apply(b, {name: b.name});}
  function applyNamed(name) {const n = named()[name]; if (n) apply({...n, open: n.open || []}, {name}); else info("No layout named " + name + ".");}
  function currentOpen() {return [...reg.values()].filter(p => !p.startup && !p.transient && isOpen(p)).map(p => p.id);}

  // ---- menus
  function syncMenus() {
    const C = globalThis.WaffleNavCommon;
    // Window › Panels: a check on each open panel.
    for (const b of D.querySelectorAll(".menu-items [data-dock-target]")) {
      const id = b.dataset.dockTarget, at = locate(L, id), p = reg.get(id);
      const allowed = id !== "design-query" || globalThis.WafflePrefs?.get?.("butter.query") !== false;
      if (id === "design-query") b.hidden = b.disabled = !allowed; // a scoped row (Pours) follows the document
      const on = allowed && isOpen(p) && (p.host === "window" || !!at && !D.body.classList.contains("hide-" + at.where));
      b.setAttribute("role", "menuitemcheckbox"); b.setAttribute("aria-checked", String(on)); b.dataset.checked = String(on);
    }
    for (const [key, action] of Object.entries(BUILTIN_ACTION)) for (const b of D.querySelectorAll('[data-action="' + action + '"]'))
      b.setAttribute("aria-checked", String(L?.name === BUILTINS[key].name));
    C?.setChecked?.("layout-auto", !!pref(AUTO, false));
    C?.setChecked?.("zen-mode", D.body.classList.contains("dock-zen"));
    const marker = D.querySelector(".menubar hr[data-dock-user]"); if (!marker) return;
    const list = marker.parentElement, names = Object.keys(named()).sort((a, b) => a.localeCompare(b));
    for (const b of list.querySelectorAll(":scope > [data-dock-layout]")) if (!names.includes(b.dataset.dockLayout)) b.remove();
    let after = marker.previousElementSibling;
    for (const n of names) {
      let b = list.querySelector(':scope > [data-dock-layout="' + CSS.escape(n) + '"]');
      if (!b) {b = el("button", null, n); b.type = "button"; b.setAttribute("role", "menuitemradio"); b.dataset.dockLayout = n; after.after(b);}
      b.setAttribute("aria-checked", String(L?.name === n)); after = b;
    }
  }

  // ---- dialogs (Save Current…, Manage…, Move Panel…)
  const kit = () => globalThis.WaffleLazy.need("WaffleUIKit");
  function dialog(opts) {return globalThis.WaffleShell.dialog({size: "small", labelWidth: 120, scope: "app", ...opts});}
  async function saveDialog() {
    const K = await kit();
    const input = K.field({value: L.name && !BUILTINS[Object.keys(BUILTINS).find(k => BUILTINS[k].name === L.name)] ? L.name : "", placeholder: "My layout", label: "Layout name"});
    input.maxLength = 80;
    // One field, so no caption (the title names it). The note sits under it; an error takes the note's place.
    const note = el("p", null, "Saved with your preferences (not the project), so Export settings carries it. The open panels are saved too.");
    let shown = note;
    const show = next => { shown.replaceWith(next); shown = next; };
    const refuse = text => { show(K.statusLine(text, {tone: "danger"})); shown.setAttribute("role", "alert"); input.setAttribute("aria-invalid", "true"); return false; };
    input.addEventListener("input", () => { show(note); input.removeAttribute("aria-invalid"); });
    const run = () => {
      const name = input.value.trim();
      if (!name) return refuse("Enter a name.");
      if (Object.values(BUILTINS).some(b => b.name.toLowerCase() === name.toLowerCase())) return refuse("“" + name + "” is a built-in layout: choose another name.");
      const o = snapshot(); o.name = name; o.open = currentOpen();
      setPref(NAMED, {...named(), [name]: o}); L.name = name; syncMenus(); save();
      info("Saved layout “" + name + "”. Window › Layouts lists it."); return true;
    };
    const slot = el("div");
    slot.append(note);
    const d = dialog({title: "Save current layout", body: [input, slot],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Save", role: "primary", run}]});
    input.focus(); input.select();
    return d;
  }
  async function manageDialog() {
    const K = await kit(), place = el("div");
    const draw = () => {
      const names = Object.keys(named()).sort((a, b) => a.localeCompare(b));
      if (!names.length) { place.replaceChildren(K.empty({title: "No saved layouts yet", text: "Window › Layouts › Save current… adds one."})); return; }
      const rows = names.map(name => {
        const use = K.button("Apply", {size: "sm", run: () => {applyNamed(name); place.closest("dialog")?.close();}});
        const del = K.button("Delete…", {size: "sm", run: async () => {
          if (!await WaffleShell.confirm("This cannot be undone.", {title: "Delete the layout " + name + "?", scope: "app", confirmLabel: "Delete", danger: true})) return;
          const m = named(); delete m[name]; setPref(NAMED, m); if (L.name === name) L.name = null; syncMenus(); draw();
          (place.querySelector(".ui-row") || place.closest("dialog")?.querySelector(".ui-dialog-actions button"))?.focus();
        }});
        use.setAttribute("aria-label", "Apply " + name); del.setAttribute("aria-label", "Delete " + name);
        const row = K.row({title: name, role: "listitem", actions: [use, del]});
        row.tabIndex = -1;
        return row;
      });
      place.replaceChildren(K.list(rows, {role: "list", label: "Saved layouts"}));
    };
    draw();
    const auto = K.switchRow("Switch layout by document kind", {checked: !!pref(AUTO, false), hideLabel: true, onChange: setAuto});
    // A layout saved or deleted in another window, and the switch, however it was changed.
    const off = globalThis.WafflePrefs?.on?.(({key, remote}) => {
      if (!place.isConnected) off?.();
      else if (key === NAMED && remote) draw();
      else if (key === AUTO) auto.querySelector("input").checked = !!pref(AUTO, false);
    });
    return dialog({title: "Workspace layouts", body: [place,
      K.settingRow("Switch layout by document kind", auto, {help: "Schematic capture for sheets, PCB routing for boards"})],
    actions: [{label: "Close", role: "primary"}]});
  }
  function panelAt(node) {const n = node?.closest?.("[data-dock-panel]"); return n ? reg.get(n.dataset.dockPanel) : null;}
  async function moveDialog(preset) {
    const K = await kit();
    const panels = [...reg.values()].filter(isOpen).sort((a, b) => title(a).localeCompare(title(b)));
    const which = K.select(panels.map(p => [p.id, title(p)]), {label: "Panel"});
    const cur = preset || panelAt(D.activeElement)?.id || lastFocused; if (cur && panels.some(p => p.id === cur)) which.value = cur;
    const where = K.select([], {label: "Destination"});
    const fill = () => {
      where.replaceChildren();
      const id = which.value, from = locate(L, id);
      for (const a of AREAS) {
        const og = el("optgroup"); og.label = AREA_NAME[a].replace(/^./, c => c.toUpperCase());
        L.areas[a].forEach((g, i) => {
          const names = g.panels.filter(x => x !== id && isOpen(reg.get(x))).map(x => title(reg.get(x)));
          if (names.length && !(from && from.where === a && from.index === i && g.panels.length === 1)) og.append(new Option("Tab with " + names.join(", "), JSON.stringify({area: a, mode: "tab", group: i})));
        });
        og.append(new Option("New group", JSON.stringify({area: a, mode: "end"})));
        where.append(og);
      }
      where.append(new Option("Floating window", JSON.stringify({area: "float"})));
    };
    which.onchange = fill; fill();
    const run = () => {
      const id = which.value; if (!id) return true;
      let t = JSON.parse(where.value || "null"); if (!t) return true;
      if (t.area === "float") t = {area: "float", rect: {x: Math.round((innerWidth - 340) / 2), y: Math.round((innerHeight - 380) / 3), w: 340, h: 380}};
      const p = reg.get(id);
      if (p?.host === "window" && globalThis.WaffleToolWindow?.redock) {
        globalThis.WaffleToolWindow.redock(id, t);
      } else {
        moveTo(id, t);
        setTimeout(() => focusPanel(reg.get(id)), 0);
      }
      return true;
    };
    const note = el("p");
    note.append(...WaffleNavCommon.shortcutParts("Drag a tab or a panel's title bar to do the same with the mouse.[ {focus-part-next} moves focus between panels.]"));
    const rows = el("div");
    rows.append(K.propRow("Panel", which), K.propRow("Move to", where));
    const d = dialog({title: "Move panel", body: [rows, note],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Move", role: "primary", run}]});
    if (!panels.length) info("Open a panel first (Window › Panels).");
    which.focus();
    return d;
  }
  // Back to the panel's own side, as a tab in that side's last group (where it would open by default).
  function dockBack(id) {
    const area = reg.get(id)?.area || known(id)?.area || "left", list = L.areas[area];
    let g = -1; list.forEach((x, i) => {if (!x.auto && !x.panels.includes(id)) g = i;});
    moveTo(id, g >= 0 ? {area, mode: "tab", group: g} : {area, mode: "end"});
  }
  function moveTo(id, target) {
    const before = locate(L, id);
    L = move(L, id, target);
    const at = locate(L, id);
    if (at && (at.where === "left" || at.where === "right") && D.body.classList.contains("hide-" + at.where)) collapse(at.where, false);
    render();
    if (reg.get(id)?.transient) saveToolSlot(id);
    else save();
    if (at && (!before || before.where !== at.where || before.index !== at.index)) info("Moved " + title(reg.get(id) || {id}) + " to " + (target.mode === "tab" ? "a tab in the " : target.mode === "before" || target.mode === "after" ? "a new group in the " : at.where === "float" ? "" : "the ") + AREA_NAME[at.where] + ".");
  }

  // ---- focus: F6 / Shift+F6 through side-bar groups, editor panes, bottom groups and floating windows
  function parts() {
    const out = [], visible = n => n && n.isConnected && n.getClientRects().length && !n.closest("[hidden]");
    const grp = a => [...(areaEl(a)?.querySelectorAll(":scope > .dock-group:not(.dock-empty)") || [])].filter(visible).map(g => ({kind: "group", el: g}));
    out.push(...grp("left"));
    const panes = host?.panes?.() || [];
    if (panes.length) for (const p of panes) {if (visible(p.canvas)) out.push({kind: "pane", el: p.canvas});}
    else {const c = D.getElementById("canvas"); if (visible(c)) out.push({kind: "pane", el: c});}
    out.push(...grp("bottom"), ...grp("right"));
    for (const w of D.querySelectorAll(".dock-float:not([hidden]) > .dock-group")) if (visible(w)) out.push({kind: "group", el: w});
    // Non-modal tool windows (the extension console) and the menu bar are parts too; Input diagnostics only watches.
    for (const w of D.querySelectorAll("dialog.work-dialog[open]:not(.input-diagnostics-dialog)")) if (!w.matches(":modal") && visible(w)) out.push({kind: "window", el: w});
    const bar = D.querySelector(".menubar");
    if (visible(bar?.querySelector(".work-menu > summary"))) out.push({kind: "menu", el: bar});
    return out;
  }
  const FOCUSABLE = 'input:not([type=hidden]):not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"],button:not(:disabled),a[href],summary';
  function focusPanel(p) {
    if (!p?.el) return false;
    if (p.id === "properties") host?.revealInspector?.();
    const vis = n => n.getClientRects().length && !n.closest("[hidden],.dock-inactive");
    const inner = [...p.el.querySelectorAll(FOCUSABLE)].filter(n => vis(n) && !n.closest("header,.pane-heading,.msg-head,.pl-head"));
    const t = inner[0] || [...p.el.querySelectorAll(FOCUSABLE)].find(vis);
    if (t) t.focus(); else {p.el.tabIndex = -1; p.el.focus();}
    lastFocused = p.id;
    return true;
  }
  function focusPart(step) {
    const list = parts(); if (!list.length) return;
    const a = D.activeElement;
    let at = list.findIndex(x => x.el === a || x.el.contains?.(a) || x.kind === "pane" && x.el.parentElement?.contains(a) && !a.closest?.(".dock-group"));
    const next = list[at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length];
    if (next.kind === "pane") {
      if (next.el.inert && globalThis.WaffleDocViews?.focusPane) globalThis.WaffleDocViews.focusPane(next.el);
      else next.el.focus();
      const panes = list.filter(x => x.kind === "pane");
      info("Focus: editor" + (panes.length > 1 ? " pane " + (panes.indexOf(next) + 1) : ""));
    }
    else if (next.kind === "menu") {next.el.querySelector(".work-menu > summary").focus(); info("Focus: menu bar");}
    else if (next.kind === "window") {
      const all = [...next.el.querySelectorAll(FOCUSABLE)].filter(n => n.tabIndex >= 0 && n.getClientRects().length && !n.closest("[hidden]"));
      (all.find(n => !n.closest("[class$=-head]")) || all[0] || next.el).focus();
      info("Focus: " + (next.el.querySelector("h2")?.textContent || "window"));
    }
    else {
      const key = next.el.dataset.dockGroup, [w, i] = key.split(":"), gr = w === "float" ? L.floats[+i] : L.areas[w][+i], p = reg.get(gr?.active);
      focusPanel(p); info("Focus: " + title(p || {id: "panel"}));
    }
  }

  // ---- zen mode: only the editor and the menu bar
  function zen(on) {
    const now = on ?? !D.body.classList.contains("dock-zen");
    D.body.classList.toggle("dock-zen", now);
    syncMenus();
    try {globalThis.dispatchEvent(new Event("resize"));} catch {}
    info(now ? "Zen mode: [{zen-mode}|Window › Zen mode] again restores the panels." : "Zen mode off.");
    if (now) (host?.canvas?.() || D.getElementById("canvas"))?.focus();
  }

  // ---- drag and drop
  const HANDLE = ".dock-tab, [data-dock-panel] > .ui-tool-head, [data-dock-panel] > .ui-split-head, [data-dock-panel] > header, [data-dock-panel] > .pane-heading, [data-dock-panel] > .script-bar";
  const NOT_HANDLE = "input,select,textarea,a,[contenteditable],[role=tab],[data-no-drag],.dock-tab-close,button:not(.dock-tab)";
  function startDrag(e) {
    if (e.button !== 0 || e.pointerType === "touch" || drag || matchMedia("(max-width:620px)").matches) return;
    const h = e.target.closest?.(HANDLE); if (!h || (e.target.closest(NOT_HANDLE) && !e.target.closest(".dock-tab"))) return;
    const id = h.dataset.dockTab || h.closest("[data-dock-panel]")?.dataset.dockPanel;
    const p = id && reg.get(id);
    if (!p) return;
    if (p.tearable) globalThis.WaffleLazy?.need?.("WaffleToolWindow")?.catch?.(e => info(e.message));
    const fw = h.closest(".dock-float"), fr = fw?.getBoundingClientRect();
    drag = {id, x: e.clientX, y: e.clientY, started: false, target: null, outsideDetach: false,
      baseTitle: title(p), offX: fr ? e.clientX - fr.left : 40, offY: fr ? e.clientY - fr.top : 12};
    // On what was pressed, not on the handle around it: a plain click keeps its target.
    drag.stop = globalThis.WafflePointerDrag.follow(e.target, e, {move: dragMove, end: dragEnd});
    addEventListener("keydown", dragKey, true);
  }
  function setGhostDetach(ghost, baseTitle, detach) {
    if (!ghost) return;
    const text = detach ? "Detach to window" : baseTitle;
    if (ghost.textContent !== text) ghost.textContent = text;
    ghost.toggleAttribute("data-detach", !!detach);
  }
  function showPreview(preview, t) {
    const r = t?.rect;
    preview.hidden = !r;
    const motion = globalThis.WaffleMotion;
    if (motion?.butterEnabled()) {
      if (drag) drag.hasMotionGuide = true;
      motion.placeBox(preview, r, {direct: t?.target?.area === "float"});
    } else {
      if (drag?.hasMotionGuide) { motion?.placeBox(preview, null); drag.hasMotionGuide = false; }
      if (r) Object.assign(preview.style, {left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px"});
    }
    preview.dataset.mode = t?.target?.mode || t?.target?.area || "";
  }
  function dragMove(e) {
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      drag.started = true; D.body.classList.add("dock-dragging");
      drag.ghost = el("div", "dock-ghost", drag.baseTitle); drag.ghost.setAttribute("aria-hidden", "true");
      drag.preview = el("div", "dock-preview"); drag.preview.setAttribute("aria-hidden", "true");
      D.body.append(drag.preview, drag.ghost);
    }
    e.preventDefault();
    const p = reg.get(drag.id);
    const outsideDetach = !!p?.tearable && (e.clientX < -24 || e.clientX > innerWidth + 24 || e.clientY < -24 || e.clientY > innerHeight + 24);
    drag.outsideDetach = outsideDetach;
    setGhostDetach(drag.ghost, drag.baseTitle, outsideDetach);
    const gx = outsideDetach ? Math.max(8, Math.min(e.clientX + 12, (innerWidth || 1200) - 160)) : e.clientX + 12;
    const gy = outsideDetach ? Math.max(8, Math.min(e.clientY + 10, (innerHeight || 800) - 36)) : e.clientY + 10;
    drag.ghost.style.transform = "translate(" + gx + "px," + gy + "px)";
    if (outsideDetach) {
      drag.target = null;
      showPreview(drag.preview, null);
      return;
    }
    const t = hitTest(e.clientX, e.clientY);
    drag.target = t?.target || null;
    showPreview(drag.preview, t);
  }
  function box(l, t, w, h) {return {left: l, top: t, width: Math.max(0, w), height: Math.max(0, h)};}
  // Where a drop at (x, y) lands, and the rectangle the preview shows.
  function hitTest(x, y, allowFloat = true) {
    const stack = D.elementsFromPoint ? D.elementsFromPoint(x, y) : [D.elementFromPoint(x, y)];
    const from = locate(L, drag.id);
    const selfFloat = from?.where === "float" && from.group.panels.length === 1
      ? D.querySelector('.dock-float[data-dock-float="float:' + from.index + '"]')
      : null;
    const n = stack.find(s => s && !s.closest?.(".dock-ghost,.dock-preview") && (!selfFloat || !selfFloat.contains(s)));
    if (!n) return null;
    const g = n.closest?.(".dock-group:not(.dock-empty)");
    if (g) {
      const [where, i] = g.dataset.dockGroup.split(":"), r = g.getBoundingClientRect(), idx = +i;
      const gr = where === "float" ? L.floats[idx] : L.areas[where][idx];
      const self = from && from.where === where && from.index === idx;
      if (where === "float" || n.closest(".dock-tabs") || n.closest("[data-dock-panel] > header, .pane-heading, .ui-tool-head, .ui-split-head")) {
        if (self && gr.panels.length === 1) return null;
        return {target: {area: where, mode: "tab", group: idx}, rect: box(r.left, r.top, r.width, r.height)};
      }
      const row = where === "bottom", f = row ? (x - r.left) / r.width : (y - r.top) / r.height;
      if (f < .28 || f > .72) {
        if (self && gr.panels.length === 1) return null;
        const before = f < .28;
        return landing({area: where, mode: before ? "before" : "after", group: idx});
      }
      if (self && gr.panels.length === 1) return null;
      return {target: {area: where, mode: "tab", group: idx}, rect: box(r.left, r.top, r.width, r.height)};
    }
    const area = n.closest?.(".dock-area");
    if (area && area.dataset.dockArea) return landing({area: area.dataset.dockArea, mode: "end"});
    const ed = D.getElementById("editor-area");
    if (ed && ed.contains(n)) {
      const r = drag.editor || (drag.editor = ed.getBoundingClientRect()), side = Math.max(48, r.width * .14), low = Math.max(48, r.height * .2);
      if (x < r.left + side) return landing({area: "left", mode: "end"});
      if (x > r.right - side) return landing({area: "right", mode: "end"});
      if (y > r.bottom - low) return landing({area: "bottom", mode: "end"});
      if (!allowFloat) return null;
      const p = reg.get(drag.id);
      const fromFloat = from?.where === "float" && from.group.panels.length === 1 ? from.group : null;
      const minW = Math.max(MIN.floatW, p?.minSize?.w || 0), minH = Math.max(MIN.floatH, p?.minSize?.h || 0);
      const fw = Math.min(innerWidth - 16, Math.max(minW, fromFloat ? fromFloat.w : (p?.defaultSize?.w || 320)));
      const fh = Math.min(innerHeight - captionTop() - 16, Math.max(minH, fromFloat ? fromFloat.h : (p?.defaultSize?.h || 360)));
      const fx = Math.max(0, Math.min(x - (drag.offX ?? 40), innerWidth - fw)), fy = Math.max(captionTop(), Math.min(y - (drag.offY ?? 12), innerHeight - fh));
      return {target: {area: "float", rect: {x: Math.round(fx), y: Math.round(fy), w: Math.round(fw), h: Math.round(fh)}, minW, minH}, rect: box(fx, fy, fw, fh)};
    }
    return null;
  }
  let extPreview = null;
  function previewExternalDrop(panelId, vx, vy) {
    if (!extPreview) {
      extPreview = el("div", "dock-preview"); extPreview.setAttribute("aria-hidden", "true");
      D.body.append(extPreview);
    }
    const was = drag;
    drag = {id: panelId || "", landings: was?.landings};
    try {
      const t = hitTest(vx, vy, false);
      showPreview(extPreview, t);
      return t?.target || null;
    } finally { drag = was; }
  }
  function clearExternalDrop() {
    if (!extPreview) return;
    globalThis.WaffleMotion?.placeBox(extPreview, null);
    extPreview.remove();
    extPreview = null;
  }
  // The preview shows exactly where the panel lands: the layout after the move is laid out once per
  // target (the source group emptied, the target area shown, a stand-in group where the new one goes),
  // measured, and put back before anything paints. The panels themselves never move, so iframes and
  // canvases are untouched, and observers see no size change. Cached for the rest of the drag.
  function landing(target) {
    const key = target.area + ":" + target.mode + ":" + (target.group ?? "");
    const memo = drag.landings || (drag.landings = new Map());
    if (!memo.has(key)) {let rect = null; try {rect = simulate(target);} catch {} memo.set(key, rect);}
    const rect = memo.get(key);
    return rect ? {target, rect} : null;
  }
  function simulate(target) {
    const a = target.area, area = areaEl(a); if (!area) return null;
    const undo = [], from = locate(L, drag.id), groups = n => [...n.querySelectorAll(":scope > .dock-group:not(.dock-empty)")];
    const flip = (n, c, on) => {if (n && n.classList.contains(c) !== on) {n.classList.toggle(c, on); undo.push(() => n.classList.toggle(c, !on));}};
    const hide = (n, on) => {if (n && n.hidden !== on) {n.hidden = on; undo.push(() => {n.hidden = !on;});}};
    const stand = el("div", "dock-group dock-in-" + a);
    try {
      // The panel leaves its group; a group left with no open panel folds, and so does an emptied area.
      if (from && from.where !== "float") {
        const src = areaEl(from.where), g = src?.querySelector(':scope > [data-dock-group="' + from.where + ":" + from.index + '"]');
        if (g && !from.group.panels.some(id => id !== drag.id && isOpen(reg.get(id)))) {
          flip(g, "dock-empty", true);
          if (src && !groups(src).length && from.where !== a) {if (from.where === "bottom") hide(src, true); else flip(D.body, "dock-empty-" + from.where, true);}
        }
      }
      if (a === "bottom") hide(area, false); else {flip(D.body, "dock-empty-" + a, false); flip(D.body, "hide-" + a, false);}
      const vis = groups(area), at = target.group != null ? area.querySelector(':scope > [data-dock-group="' + a + ":" + target.group + '"]') : null;
      if (target.mode === "before" && at) at.before(stand);
      else if (target.mode === "after" && at) at.after(stand);
      else area.insertBefore(stand, area.querySelector(":scope > .dock-sash-" + a));
      // The last visible group fills what is left (render() does the same).
      const last = groups(area).at(-1);
      for (const g of vis) if (g !== last) flip(g, "dock-fill", false);
      flip(last, "dock-fill", true);
      const r = stand.getBoundingClientRect();
      return r.width && r.height ? box(Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)) : null;
    } finally {
      stand.remove();
      for (const f of undo.reverse()) f();
      arrivals.takeRecords(); bodyObserver.takeRecords();
    }
  }
  // Only a release drops the panel; a cancel, a lost release and Escape leave it where it was.
  function dragEnd(e) {
    const d = drag; drag = null;
    removeEventListener("keydown", dragKey, true);
    if (!d.started) return;
    globalThis.WaffleMotion?.placeBox(d.preview, null);
    d.ghost.remove(); d.preview.remove(); D.body.classList.remove("dock-dragging");
    if (e?.type !== "pointerup") return;
    e.preventDefault();
    // The click that follows a drag must not activate a tab or a header button.
    const eat = ev => {ev.stopPropagation(); ev.preventDefault();};
    addEventListener("click", eat, {capture: true, once: true});
    setTimeout(() => removeEventListener("click", eat, true), 60);
    if (d.outsideDetach) {
      const p = reg.get(d.id);
      const from = locate(L, d.id);
      const fromFloat = from?.where === "float" && from.group.panels.length === 1 ? from.group : null;
      const r = p?.el?.getBoundingClientRect?.();
      const minW = Math.max(MIN.floatW, p?.minSize?.w || 0), minH = Math.max(MIN.floatH, p?.minSize?.h || 0);
      const w = Math.max(minW, Math.round(fromFloat?.w || p?.defaultSize?.w || r?.width || 480));
      const h = Math.max(minH, Math.round(fromFloat?.h || p?.defaultSize?.h || r?.height || 420));
      const bounds = {x: Math.round((globalThis.screenX || 0) + e.clientX - w / 2), y: Math.round((globalThis.screenY || 0) + e.clientY - 16), w, h};
      const TW = globalThis.WaffleToolWindow;
      if (TW?.detach) {
        const winTitle = globalThis.WaffleToolSurface?.formatTitle ? globalThis.WaffleToolSurface.formatTitle(title(p)) : title(p);
        TW.detach(d.id, bounds, {title: winTitle, minSize: p?.minSize, defaultSize: p?.defaultSize, preferredArea: p?.area, fromDrag: true});
        return;
      }
      floatTool(d.id);
      return;
    }
    if (d.target) moveTo(d.id, d.target);
  }
  function dragKey(e) {if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); drag.stop(); info("Move cancelled.");}}

  // ---- sashes
  const sizeOf = a => {const n = areaEl(a); return n ? (a === "bottom" ? n.getBoundingClientRect().height : n.getBoundingClientRect().width) : 0;};
  const maxOf = a => a === "bottom" ? Math.max(MIN.bottom, innerHeight * .7) : Math.max(MIN[a], innerWidth * .45);
  const setAttr = (el, name, val) => {if (el.getAttribute(name) !== val) el.setAttribute(name, val);};
  function setArea(a, px, sashEl, maxPx) {
    const lim = maxPx ?? maxOf(a), next = Math.round(Math.min(lim, Math.max(MIN[a], px)));
    if (L.sizes[a] === next) return;
    L.sizes[a] = next; L.name = null; applySize(a); syncSash(a, sashEl, lim);
  }
  function syncSash(a, s = areaEl(a)?.querySelector(":scope > .dock-sash-" + a), maxPx = maxOf(a)) {
    if (!s) return;
    setAttr(s, "aria-valuemin", String(MIN[a])); setAttr(s, "aria-valuemax", String(Math.round(maxPx)));
    setAttr(s, "aria-valuenow", String(Math.round(L.sizes[a] || sizeOf(a))));
  }
  function groupPair(s) {
    const a = s.dataset.area, i = +s.dataset.group, gr = L.areas[a]?.[i], prev = s.previousElementSibling?.closest?.(".dock-group");
    const g = [...areaEl(a).querySelectorAll(":scope > .dock-group")][i];
    return {a, gr, g: g || prev};
  }
  function syncGroupSash(s) {
    const {a, g} = groupPair(s);
    if (!g) return;
    const side = a === "bottom" ? "width" : "height";
    const current = Math.round(g.getBoundingClientRect()[side]), total = Math.round(areaEl(a).getBoundingClientRect()[side]);
    s.setAttribute("aria-valuemin", String(Math.min(current, MIN.group)));
    s.setAttribute("aria-valuemax", String(Math.max(current, MIN.group, total - MIN.group)));
    s.setAttribute("aria-valuenow", String(current));
  }
  function setGroup(s, px) {
    const {a, gr, g} = groupPair(s); if (!gr || !g) return;
    const box = areaEl(a).getBoundingClientRect(), total = a === "bottom" ? box.width : box.height;
    gr.size = Math.round(Math.min(total - MIN.group, Math.max(MIN.group, px))); gr.auto = false; L.name = null;
    g.style.flex = "0 0 " + gr.size + "px"; g.classList.remove("dock-auto");
    syncGroupSash(s);
  }
  function sashDown(e) {
    const s = e.target.closest?.(".dock-sash"); if (!s || e.button !== 0 || resizing) return;
    e.preventDefault(); s.classList.add("is-dragging"); D.body.classList.add("dock-resizing");
    resizing = true;
    const kind = s.dataset.sash, startX = e.clientX, startY = e.clientY;
    const start = kind === "group" ? (() => {const {a, g} = groupPair(s); const r = g?.getBoundingClientRect(); return a === "bottom" ? r?.width : r?.height;})() : sizeOf(kind);
    const maxPx = kind === "group" ? 0 : maxOf(kind);
    // Isolate layout/style/paint of docked groups and the editor area during an active sash drag so moving
    // one edge does not invalidate untouched panes; restored immediately on release so fixed popovers are unaffected.
    const contained = [];
    const isolate = (node, mode) => { if (node) { contained.push([node, node.style.contain]); node.style.contain = mode; } };
    isolate(D.getElementById("editor-area"), "layout style paint");
    for (const g of D.querySelectorAll(".dock-area > .dock-group:not(.dock-empty)")) isolate(g, "layout style paint");
    // One layout change per frame however fast the pointer reports: the canvases and panels then follow
    // it in that frame (editor.js redraws a resized pane before paint).
    let last = null, frame = 0;
    const apply = () => {
      frame = 0; const m = last; if (!m) return; last = null;
      const dx = m.clientX - startX, dy = m.clientY - startY;
      if (kind === "left") setArea("left", start + dx, s, maxPx); else if (kind === "right") setArea("right", start - dx, s, maxPx);
      else if (kind === "bottom") setArea("bottom", start - dy, s, maxPx);
      else setGroup(s, start + (s.dataset.area === "bottom" ? dx : dy));
    };
    const follow = m => {last = {clientX: m.clientX, clientY: m.clientY}; if (!frame) frame = requestAnimationFrame(apply);};
    // The resize ends when its capture does, even when a render removes a group sash mid-drag (Escape
    // closed the panel beside it): the body must not keep dock-resizing (no cursors, no text selection).
    const done = () => {
      if (frame) cancelAnimationFrame(frame);
      apply();
      resizing = false;
      for (const [node, prev] of contained) node.style.contain = prev;
      if (dirtyTight.size) {
        const list = [...dirtyTight]; dirtyTight.clear();
        for (const strip of list) if (strip.isConnected) markTight([...strip.querySelectorAll(":scope > .dock-tab-wrap")], stripMetrics.get(strip)?.rtl);
      }
      s.classList.remove("is-dragging"); D.body.classList.remove("dock-resizing"); save();
      try {globalThis.dispatchEvent(new Event("resize"));} catch {}
    };
    globalThis.WafflePointerDrag.follow(s, e, {move: follow, end: done});
  }
  function sashReset(s) {
    const kind = s.dataset.sash;
    if (kind === "group") {const {gr} = groupPair(s); if (gr) {gr.size = null; const def = builtin("default"); if (s.dataset.area === "left" && +s.dataset.group === 0 && locate(def, gr.active)?.group?.auto) gr.auto = true;}}
    else delete L.sizes[kind];
    L.name = null; render(); save(); syncSash(kind);
    try {globalThis.dispatchEvent(new Event("resize"));} catch {}
    info("Restored the default size.");
  }
  function sashKey(e) {
    const s = e.target.closest?.(".dock-sash"); if (!s) return;
    const kind = s.dataset.sash, step = e.shiftKey ? 50 : 10;
    if (e.key === "Enter") {e.preventDefault(); e.stopPropagation(); sashReset(s); return;}
    const horiz = kind === "left" || kind === "right" || kind === "group" && s.dataset.area === "bottom";
    const keys = horiz ? {ArrowLeft: -1, ArrowRight: 1} : {ArrowUp: -1, ArrowDown: 1};
    let d = keys[e.key];
    if (e.key === "Home" || e.key === "End") d = e.key === "Home" ? -1e4 : 1e4;
    if (d == null) return;
    e.preventDefault(); e.stopPropagation();
    const mul = Math.abs(d) > 1 ? 1 : step;
    if (kind === "group") {const {a, g} = groupPair(s); const r = g?.getBoundingClientRect(); setGroup(s, (a === "bottom" ? r.width : r.height) + d * mul);}
    else {const cur = sizeOf(kind), sign = kind === "right" ? -1 : kind === "bottom" ? -1 : 1; setArea(kind, cur + sign * d * mul);}
    save(); try {globalThis.dispatchEvent(new Event("resize"));} catch {}
  }

  // ---- floating windows: drag the tab strip's empty space to move; arrows move, Alt+arrows resize; Dock returns the panel
  function floatOf(n) {const w = n.closest?.(".dock-float"); return w ? {w, f: L.floats[+w.dataset.dockFloat.split(":")[1]]} : null;}
  const FLOAT_BAR = ".dock-float > .dock-group > .dock-tabs";
  function floatDown(e) {
    const bar = e.target.closest?.(FLOAT_BAR); if (!bar || e.button !== 0 || e.target.closest("button, input, select, a, [data-dock-tab]")) return;
    const {w, f} = floatOf(bar) || {}; if (!f) return;
    e.preventDefault();
    const {left, top} = floatBox(w, f), sx = e.clientX - left, sy = e.clientY - top;
    const follow = m => {f.x = Math.max(0, Math.min(innerWidth - 60, m.clientX - sx)); f.y = Math.max(captionTop(), Math.min(innerHeight - 30, m.clientY - sy)); w.style.left = f.x + "px"; w.style.top = f.y + "px";};
    const saveFloatMove = () => {
      L.name = null;
      let nonTransient = false;
      for (const id of f.panels) {
        if (reg.get(id)?.transient) saveToolSlot(id);
        else nonTransient = true;
      }
      if (nonTransient) save();
    };
    // Ends with its capture, so a capture taken elsewhere does not leave the window following a hover.
    globalThis.WafflePointerDrag.follow(bar, e, {move: follow, end: saveFloatMove});
  }
  function floatKey(e) {
    const bar = e.target.closest?.(FLOAT_BAR); if (!bar || e.target !== bar) return;
    const {w, f} = floatOf(bar) || {}; if (!f) return;
    const v = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[e.key]; if (!v) return;
    e.preventDefault(); e.stopPropagation();
    const step = e.shiftKey ? 50 : 10, {left, top, width, height} = floatBox(w, f);
    const [side, from, least] = e.altKey ? v[0] ? ["w", width, MIN.floatW] : ["h", height, MIN.floatH] : v[0] ? ["x", left, 0] : ["y", top, captionTop()];
    f[side] = Math.max(least, from + (v[0] + v[1]) * step);
    L.name = null; renderFloats();
    let nonTransient = false;
    for (const id of f.panels) {
      if (reg.get(id)?.transient) saveToolSlot(id);
      else nonTransient = true;
    }
    if (nonTransient) save();
  }
  const floatObserver = typeof ResizeObserver === "function" ? new ResizeObserver(entries => {
    let changed = false, toolChanged = [];
    for (const en of entries) {
      const w = en.target, f = L?.floats[+w.dataset.dockFloat?.split(":")[1]]; if (!f || w.hidden) continue;
      const r = w.getBoundingClientRect(), own = floatBox(w, f); if (!r.width || !r.height) continue;
      const wide = Math.abs(r.width - own.width) > 2, high = Math.abs(r.height - own.height) > 2;
      if (wide) f.w = Math.round(r.width);
      if (high) f.h = Math.round(r.height);
      if (wide || high) {
        const p = reg.get(f.active);
        if (p?.transient) toolChanged.push(p.id);
        else changed = true;
      }
    }
    for (const id of toolChanged) saveToolSlot(id);
    if (changed) save();
  }) : null;

  // ---- tabs: click, keys, close
  function tabClick(e) {
    const x = e.target.closest?.("[data-dock-close]");
    if (x) {
      e.stopPropagation();
      // A tight tab's close appears over its centre once the tab is selected, so the second click of a
      // double-click that selected it would land there: that click is still for the tab.
      if (!(e.detail > 1 && x.closest("[data-tight]"))) closePanel(x.dataset.dockClose);
      return;
    }
    const more = e.target.closest?.(".dock-tab-more");
    if (more) {e.stopPropagation(); overflowMenu(more); return;}
    const hidden = e.target.closest?.(".dock-tab-hidden-button");
    if (hidden) {e.stopPropagation(); hiddenMenu(hidden); return;}
    const back = e.target.closest?.(".dock-float-dock");
    if (back) {const {f} = floatOf(back) || {}; if (f) dockBack(f.active); return;}
    const t = e.target.closest?.("[data-dock-tab]");
    if (t) {L = activate(L, t.dataset.dockTab); render(); save(); return;}
    const lay = e.target.closest?.("[data-dock-layout]");
    if (lay) {e.stopPropagation(); globalThis.WaffleWorkbench?.dismiss?.(); applyNamed(lay.dataset.dockLayout);}
  }
  function tabKey(e) {
    const t = e.target.closest?.("[data-dock-tab]"); if (!t) return;
    const strip = t.closest(".dock-tabs"), list = [...strip.querySelectorAll("[data-dock-tab]")], at = list.indexOf(t);
    const go = {ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: list.length - 1}[e.key];
    if (go != null) {e.preventDefault(); e.stopPropagation(); const n = list[(go + list.length) % list.length]; L = activate(L, n.dataset.dockTab); render(); save(); D.getElementById(n.id)?.focus(); return;}
    if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "Delete" || e.key === "Backspace")) {e.preventDefault(); e.stopPropagation(); closePanel(t.dataset.dockTab);}
    else if (e.key === "Enter" || e.key === " ") {e.preventDefault(); e.stopPropagation(); focusPanel(reg.get(t.dataset.dockTab));}
  }
  // F6 inside panels whose own key handlers stop propagation (search boxes, grids).
  function partKey(e) {
    if (e.key !== "F6" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!e.target.closest?.(".dock-group,.dock-float,dialog.work-dialog,.menubar") || e.target.closest("dialog:modal")) return;
    const KM = globalThis.WaffleKeymap, id = e.shiftKey ? "focus-part-prev" : "focus-part-next";
    const bound = KM?.bindingsFor?.(id);
    if (bound && !bound.some(b => KM.normalize(b.key) === (e.shiftKey ? "Shift+F6" : "F6"))) return;
    e.preventDefault(); e.stopPropagation(); focusPart(e.shiftKey ? -1 : 1);
  }

  // ---- document kind: auto layout switch
  const kindObserver = new MutationObserver(() => {
    const k = D.body.dataset.kind || ""; if (k === kindSeen) return;
    const was = kindSeen;
    if (pref(AUTO, false) && was && L) {clearTimeout(saveTimer); keepKind(was, snapshot());}
    kindSeen = k;
    if (pref(AUTO, false) && k && was) {
      const slot = kinds[k];
      if (slot) apply(slot, {quiet: true, name: slot.name && builtinName(slot.name)}); else applyBuiltin(k === "pcb" ? "pcb" : "schematic");
      info("Layout for " + (k === "pcb" ? "boards" : "schematics") + ": " + (L.name || "custom") + " (Window › Layouts)");
    } else if ([...reg.values()].some(p => p.transient && p.scope && p.scope !== "any")) {
      render();
    }
  });
  // Turning the switch on starts each kind from its built-in layout; later changes are kept per kind.
  function setAuto(v) {
    setPref(AUTO, v);
    if (v) {kinds = {}; setPref(SLOTS, kinds); const k = D.body.dataset.kind; if (k) applyBuiltin(k === "pcb" ? "pcb" : "schematic");}
    syncMenus();
    info(v ? "Layouts now follow the document kind: " + (L.name || "custom") + "." : "Layouts no longer follow the document kind.");
  }
  const bodyObserver = new MutationObserver(() => {if (!applying) save();});

  // Escape in a panel that did not handle it: a filled search field clears first; then the Library (a
  // picker, like Altium's Components panel) or a transient tool closes, and the keyboard goes back to the editor.
  function panelEscape(e) {
    if (e.key !== "Escape" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const t = e.target, node = t.closest?.("[data-dock-panel]");
    if (!node || t.closest("dialog[open], select, [contenteditable=true], .nav-menu, .ui-select-list, :popover-open")) return;
    if (t.matches("input[type=search], .ui-search input") && t.value) {
      e.preventDefault(); e.stopPropagation();
      t.value = ""; t.dispatchEvent(new Event("input", {bubbles: true}));
      return;
    }
    const id = node.dataset.dockPanel, p = reg.get(id);
    const floating = locate(L, id)?.where === "float";
    if (p?.transient && floating && t.matches("input, textarea")) {
      // Leave the field but keep the keyboard in the tool, so the next Escape closes it.
      e.preventDefault(); e.stopPropagation();
      node.tabIndex = -1;
      node.focus({preventScroll: true});
      return;
    }
    const refocus = () => {
      if (globalThis.WaffleShell?.focusEditor) globalThis.WaffleShell.focusEditor();
      else host?.canvas?.()?.focus();
    };
    if (id === "library" || (p?.transient && floating)) {
      e.preventDefault(); e.stopPropagation();
      closePanel(id);
      refocus();
    } else {
      e.preventDefault();
      refocus();
    }
  }
  const api = {BUILTINS, KNOWN, MIN, builtin, builtinName, normalize, locate, remove, move, place, activate, isCustom, stripTransient,
    register, registerTool, unregisterTool, setToolTitle, setHostState, dockTool, floatTool, focusTool, toolSlot, saveToolSlot, saveWindowSlot,
    adopt, apply, applyBuiltin, applyNamed, moveTo, focusPart, toggle, reveal, zen, render, syncMenus,
    previewExternalDrop, clearExternalDrop,
    reopen, snapshot, currentOpen, current: () => L && clone(L), panels: () => [...reg.values()].map(p => ({id: p.id, title: title(p), open: isOpen(p), startup: !!p.startup, transient: !!p.transient, where: p.host === "window" ? "window" : (locate(L, p.id)?.where || null)})),
    hitTest: (x, y) => {const was = drag; drag = drag || {id: ""}; try {return hitTest(x, y);} finally {drag = was;}}};

  // ---- start
  function init() {
    wrapProperties();
    const stored = pref(PREF, null);
    L = restoreLayout(stored);
    lastSaved = stored ? JSON.stringify(stored) : "";
    WaffleKernelHost.provide("dock", api);
    for (const a of ["left", "right"]) {const box = areaEl(a); watch(box); for (const n of [...(box?.children || [])]) adopt(n);}
    watch(D.body); watch(D.getElementById("editor-area")); watch(bottomEl());
    for (const n of D.querySelectorAll("body > .msg-panel, body > .pl-panel, #editor-area > .script-console, body > .ext-panel")) adopt(n);
    for (const k of KNOWN) {const n = D.querySelector(k.match); if (n) adopt(n);}
    applyClosed(L.closed);
    render();
    for (const a of AREAS) syncSash(a);
    D.addEventListener("pointerdown", e => {const fw = e.target.closest?.(".dock-float"); if (fw) promoteFloat(fw); startDrag(e); sashDown(e); floatDown(e);}, true);
    D.addEventListener("dblclick", e => {const s = e.target.closest?.(".dock-sash"); if (s) {e.preventDefault(); sashReset(s);}});
    D.addEventListener("keydown", e => {sashKey(e); floatKey(e);});
    D.addEventListener("keydown", tabKey, true);
    // On the document, after the handlers that were there first: an open menu or popup takes its
    // own Escape (and prevents the default) before this closes the panel under it, and the
    // editor's Escape has already run.
    D.addEventListener("keydown", panelEscape);
    D.addEventListener("keydown", partKey, true);
    D.addEventListener("click", tabClick, true);
    D.addEventListener("focusin", e => {const p = panelAt(e.target); if (p) lastFocused = p.id;});
    // The window's own resize. The resize event the dock sends after each sash step changes only strips the
    // strip observer already fits: measuring every strip again there cost 3 ms per keyboard step.
    globalThis.addEventListener("resize", e => {if (e.isTrusted) {placeFloats(); revealActiveTabs();}});
    kindObserver.observe(D.body, {attributes: true, attributeFilter: ["data-kind"]});
    bodyObserver.observe(D.body, {attributes: true, attributeFilter: ["class"]});
    globalThis.WaffleWorkbench?.onOpen?.(() => syncMenus());
    const prefs = P => P?.on?.(prefChanged);
    if (globalThis.WafflePrefs) prefs(globalThis.WafflePrefs); else globalThis.WaffleLazy?.need?.("WafflePrefs").then(prefs, () => {});
    const ready = h => {
      host = h;
      const on = (id, f) => h.registerAction(id, f);
      on("move-panel", () => moveDialog()); on("zen-mode", () => zen());
      on("layout-save", saveDialog); on("layout-manage", manageDialog);
      for (const [key, action] of Object.entries(BUILTIN_ACTION)) on(action, () => applyBuiltin(key));
      on("layout-auto", () => setAuto(!pref(AUTO, false)));
      on("focus-part-next", () => focusPart(1)); on("focus-part-prev", () => focusPart(-1));
    };
    const C = globalThis.WaffleNavCommon;
    if (C) C.ready(ready); else addEventListener("DOMContentLoaded", () => globalThis.WaffleNavCommon?.ready(ready), {once: true});
  }
  init();

  return api;
})();
