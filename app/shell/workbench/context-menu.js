"use strict";
// Object context menus, Altium style: right-click on the canvas, Shift+F10 or the Menu key.
// crossprobe.js owns the trigger (it ends any live tool, selects what was clicked, and keeps
// Cross Probe / Cross Select); once this module has loaded (lazy, on the first right-click) it
// delegates the menu to open() here, which builds the entries for the object under the pointer:
//
//   part          Properties, Find Similar, Cross Probe, Edit Footprint / Symbol, Lock, Flip, Swap ▸
//   wire / label  Select Net, Highlight Net, Split Wire, Find Similar, Cross Probe (schematic)
//   track / net   Select Net, Highlight Net, Length Tune, Net Properties, Delete Net Copper, Constraints
//   via / pad     Properties, Via Stack, Select Net, Highlight Net, Via Fence
//   pour          Repour (this pour), Repour All, Edit Outline, Pour Properties, Polygon Manager, Live Pours
//   DRC marker    Fix, Explain, Ignore Until Next Check, Waive… (saved with the board), Show in Messages, Rules
//   empty canvas  Paste, Place ▸, View ▸ (with the overlay toggles checked), Select All
//   every object and the canvas end with Add Comment (Annotate mode's composer on what was clicked)
//
// Every entry names an action id, the same one the menus, palette and keymap use, so the menu
// shows the key hint and scripts/reachability.py can list it. A few net and DRC actions are
// registered here (highlight-net, net-properties, drc-fix,
// drc-explain, drc-ignore, drc-waive); the rest dispatch through the editor (host.act).
// Repour runs repour-selected (polygon-pour.js) on the pour under the pointer, which the
// trigger has selected.
globalThis.WaffleContextMenu = (() => {
  const G = globalThis;
  const NC = () => G.WaffleNavCommon;
  const XP = () => G.WaffleCrossProbe;
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : G.document) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const isEl = n => G.WaffleHostDocuments?.isElement ? G.WaffleHostDocuments.isElement(n) : (!!n && n.nodeType === 1);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (G.document) fn({type: "attach", doc: G.document, win: G.window || G});
    return () => {};
  };
  // i18n (docs/translating.md): fixed labels match by text inside .nav-menu ("menu" namespace, extracted by
  // scripts/i18n-extract.py); labels and messages built from parts use t(). tx() shows one English string
  // as the current locale has it.
  globalThis.WaffleI18n?.scope?.(".nav-menu", ["menu"]);
  const t = globalThis.WaffleI18n?.define?.({
    "ctx.select_net": "Select net {net}",
    "ctx.drc_net": "Run DRC on net {net}",
    "ctx.net_history": "Show history of net {net}",
    "ctx.net_label": "Net {net}",
    "ctx.repour": "Repour {name}",
    "ctx.head_drc": "DRC · {rule}",
    "ctx.filter": "Filter: {query}",
    "ctx.net_highlight": "Highlighting net {net}.",
    "ctx.net_highlight_one": "Highlighting net {net}. One net is highlighted at a time, so {rest} is not.",
    "ctx.signal_show": "Show signal {name}",
    "ctx.signal_declare": "Declare signal from {net}",
    "ctx.pair_declare": "Declare differential pair {name} ({positive}, {negative})",
    "ctx.ask_agent": "Ask Agent about {target}…"
  }) || ((k, a) => k + " " + Object.values(a || {}).join(" "));
  const tx = s => globalThis.WaffleI18n?.text?.(s, "menu") ?? s;
  const sub = (label, items, o = {}) => ({sub: label, items, ...o});
  const SEP = "-";
  // Entries: [label, action, {when, enabled, check, label, run, kind, borrowed}]. `kind` limits an entry
  // to the schematic or the board; `when(ctx)` hides it, `enabled(ctx)` greys it out, as does the action's own
  // refusal (keymap.js SELECTION). `borrowed`: the entry does something else than its action, so it shows no key.
  const net = ctx => !!ctx.net;
  const EDIT = [SEP, ["Cut", "cut"], ["Copy", "copy"], ["Duplicate", "duplicate"], ["Delete", "delete"]];
  const SHEET_TURN = [["Rotate selection", "rotate-cw"], ["Mirror horizontally", "mirror-x", {kind:"schematic"}], ["Mirror vertically", "mirror-y", {kind:"schematic"}]];
  const TURN = [["Flip to other side", "flip-side", {kind:"pcb"}], ...SHEET_TURN];
  // Git (blame.js): who changed the object under the pointer, every change listed.
  const TAIL = [SEP, ["Ask Agent…", "agent-toggle", {borrowed:true, when:ctx => !!(ctx.item || ctx.net), label:ctx => t("ctx.ask_agent", {target:ctx.item?.ref || ctx.net || "selection"}), run:askAgent}], ["Show history of this object", "object-history", {when:ctx => !!ctx.item, run:ctx => objectHistory(ctx)}], ["Add comment", "comment-add", {run:addComment}], ["Cross select mode", "cross-select", {check:() => !!XP()?.crossSelect?.()}], ["Rules for this…", "rules", {when:ctx => !!(ctx.item || ctx.net), run:rulesForThis}], ["Properties", "toggle-right", {borrowed:true, run:showProperties}]];
  // Filter panel (query-view.js): the query that matches this object and objects like it.
  const FILTER = ["Filter by this", "query-panel", {borrowed:true, run:filterByThis, enabled:ctx => ctx.item !== null}];
  const meanderIdOf = ctx => ctx._meanderId !== undefined ? ctx._meanderId : (ctx._meanderId = ctx.doc && ctx.item ? globalThis.WaffleLength?.meanderOfItem?.(ctx.doc, ctx.item, ctx.point) || null : null);
  const hitMeander = ctx => !!meanderIdOf(ctx);
  const runMeander = (ctx, action) => {
    const id = meanderIdOf(ctx);
    if (id) globalThis.WaffleLength?.setContextTarget?.(id, ctx.point);
    return ctx.host.act(action);
  };
  const EDIT_OUTLINE = ["Edit outline", "board-edit-vertices", {kind:"pcb", borrowed:true, label:() => "Edit outline", run:editOutline}];
  const NET = [
    ["Select net", "select-net", {when:net, label:ctx => t("ctx.select_net", {net:ctx.net}),
      run:ctx => globalThis.WaffleLazy.need("WaffleAltiumKeys").then(K => {if (ctx.isCurrent()) K.selectNet(ctx.net);}, e => ctx.host.info(e.message))}],
    ["Highlight net", "highlight-net", {when:net, check:ctx => ctx.host.highlight() === ctx.net}],
    ["Net properties", "net-properties", {when:net}],
    ["Show net history", "object-history", {when:net, label:ctx => t("ctx.net_history", {net:ctx.net}), run:ctx => objectHistory(ctx, {net:ctx.net, label:t("ctx.net_label", {net:ctx.net})})}],
    ["Run DRC on net", "drc-check-net", {kind:"pcb", when:net, label:ctx => t("ctx.drc_net", {net:ctx.net}),
      run:ctx => {
        if (globalThis.WaffleDRCView?.checkNet) return WaffleDRCView.checkNet(ctx.net);
        return globalThis.WaffleLazy?.need?.("WaffleDRCView")?.then?.(() => ctx.isCurrent() && WaffleDRCView.checkNet?.(ctx.net));
      }}],
    // Signals (signals.js, signals-panel.js; the panel is signals-panel-ui.js): the net's signal, or declaring one; a name-matched pair is offered, never applied.
    ["Show signal", "signals-panel", {kind:"pcb", when:ctx => !!signalOf(ctx), label:ctx => t("ctx.signal_show", {name:signalOf(ctx).name}), run:ctx => signalsPanel(ctx, P => P.show(ctx.host, signalOf(ctx).name), "WaffleSignalsPanelUI")}],
    ["Declare signal from net", "signals-panel", {kind:"pcb", when:ctx => net(ctx) && !!globalThis.WaffleSignals && !signalOf(ctx) && !pairOffer(ctx), label:ctx => t("ctx.signal_declare", {net:ctx.net}),
      run:ctx => signalsPanel(ctx, P => edit(ctx, () => P.actions.newSignal(ctx.host.project(), ctx.doc, {nets:[ctx.net]}), SIGNALS))}],
    ["Declare differential pair", "signals-panel", {kind:"pcb", when:ctx => !signalOf(ctx) && !!pairOffer(ctx), label:ctx => { const g = pairOffer(ctx); return t("ctx.pair_declare", {name:g.name, positive:g.positive, negative:g.negative}); },
      run:ctx => { const g = pairOffer(ctx); signalsPanel(ctx, P => edit(ctx, () => P.actions.accept(ctx.host.project(), ctx.doc, {suggestion:g}), SIGNALS)); }}],
  ];
  const LOCK = [
    ["Lock", "lock", {kind:"pcb", when:ctx => !!ctx.item && !ctx.item.locked}],
    ["Unlock", "unlock", {kind:"pcb", when:ctx => !!ctx.item?.locked}]
  ];
  const TYPES = {
    part: [
      ["Properties", "toggle-right", {borrowed:true, run:showProperties}],
      ["Find similar objects…", "find-similar"],
      FILTER,
      ["Cross probe", "cross-probe", {label:ctx => ctx.kind === "pcb" ? "Show in schematic" : "Show on board", run:ctx => XP()?.probe(ctx.target)}],
      SEP,
      ["Edit footprint…", "edit-footprint", {kind:"pcb"}],
      ["Edit symbol…", "edit-symbol", {kind:"schematic"}],
      ["Dynamic connector pins…", "dynamic-connector-pins", {kind:"schematic", when:ctx => !!ctx.def?.dynamic || /conn/i.test(ctx.def?.name || "")}],
      SEP,
      ...LOCK,
      ...TURN,
      sub("Swap", [["Swap components", "swap-components"], ["Next footprint size", "swap-variant", {kind:"pcb"}], ["Change footprint…", "swap-variant-pick"],
        ["Replace component…", "swap-library"], ["Pin swap", "pin-swap", {when:hasAction}], ["Gate swap", "gate-swap", {when:hasAction}]]),
      SEP,
      ["Component classes…", "component-classes", {kind:"pcb"}],
      ["Component stress…", "component-stress"],
      ...NET,
      ...EDIT, ...TAIL
    ],
    track: [
      ...NET,
      ["Find similar objects…", "find-similar", {kind:"pcb"}],
      FILTER,
      ["Interactive length tuning", "length-tune", {kind:"pcb"}],
      ["Retune meander", "meander-retune", {kind:"pcb", when:hitMeander, run:runMeander}],
      ["Regenerate meander", "meander-regenerate", {kind:"pcb", when:hitMeander, run:runMeander}],
      ["Remove meander", "meander-remove", {kind:"pcb", when:hitMeander, run:runMeander}],
      ["Interactive bus routing", "route-bus", {kind:"pcb"}],
      ["Tune bus group", "bus-tune-group", {kind:"pcb", when:ctx => ctx.sel.length > 1}],
      ["Re-route bus", "bus-reroute", {kind:"pcb", when:ctx => !!globalThis.WaffleBusRoute?.owns?.(ctx.item?.id)}],
      ["Retrace differential pair…", "diffpair-retrace", {kind:"pcb", when:ctx => /[_-]?[PN]$|\+$|-$/.test(ctx.net || "")}],
      ["Delete net copper", "delete-net-copper", {kind:"pcb", when:net}],
      SEP,
      ...LOCK,
      ["Constraint manager…", "constraints"],
      ["Signal integrity analysis…", "si-analysis", {kind:"pcb"}],
      ["Timing vision", "timing-vision", {kind:"pcb", check:checked}],
      ["Fence selected…", "fence-selected", {kind:"pcb"}],
      ["Teardrops…", "teardrops", {kind:"pcb"}],
      SEP, ...TURN,
      ...EDIT, ...TAIL
    ],
    via: [
      ["Properties", "toggle-right", {borrowed:true, run:showProperties}],
      ["Edit via stack…", "viaStack", {kind:"pcb", when:ctx => ctx.item.kind === "via"}],
      ["Interactive bus routing", "route-bus", {kind:"pcb", when:ctx => ctx.item.kind === "via" || ctx.sel.length > 1}],
      ["Via templates…", "viaTemplates", {kind:"pcb", when:ctx => ctx.item.kind === "via"}],
      SEP,
      ...NET,
      ["Find similar objects…", "find-similar", {kind:"pcb"}],
      FILTER,
      ["Delete net copper", "delete-net-copper", {kind:"pcb", when:net}],
      ["Fence selected…", "fence-selected", {kind:"pcb"}],
      ...LOCK,
      SEP, ...TURN,
      ...EDIT, ...TAIL
    ],
    pour: [
      ["Repour", "repour-selected", {kind:"pcb", when:ctx => !ctx.item?.cutout, label:ctx => ctx.item?.name ? t("ctx.repour", {name:ctx.item.name}) : tx("Repour this pour"), run:repourThis}],
      ["Repour all", "repour", {kind:"pcb"}],
      EDIT_OUTLINE,
      ["Pour properties…", "polygon-pour", {kind:"pcb", borrowed:true, when:ctx => !ctx.item?.cutout, run:pourProperties}],
      SEP,
      ["Slice polygon pour", "polygon-slice", {kind:"pcb", when:ctx => ctx.item?.kind === "polygon" && !ctx.item?.cutout, run:runPourOp}],
      ["Combine selected polygons", "polygon-combine", {kind:"pcb", when:ctx => ctx.item?.kind === "polygon" && !ctx.item?.cutout, run:runPourOp}],
      ["Subtract polygons from selected", "polygon-subtract", {kind:"pcb", when:ctx => ctx.item?.kind === "polygon" && !ctx.item?.cutout, run:runPourOp}],
      SEP,
      ["Polygon pour manager", "pour-manager", {kind:"pcb"}],
      ["Live pours", "pour-live", {kind:"pcb", check:checked, when:hasAction}],
      ...NET.map(([label, action, opts]) => [label, action, {...opts, when:ctx => !ctx.item?.cutout && (!opts?.when || opts.when(ctx))}]),
      FILTER,
      ...LOCK,
      SEP, ...TURN,
      ...EDIT, ...TAIL
    ],
    frame: [
      // A frame of a channel group opens that group's card (channels.js), so the entry says so.
      ["Repeat frame as channels…", "sch-repeat-channels", {kind:"schematic", label:ctx => tx(globalThis.WaffleSchChannels?.repeatLabel?.(ctx.doc, ctx.defs, ctx.sel.length ? ctx.sel : [ctx.item.id], {frame:true}) ?? "Repeat frame as channels…")}],
      ["Convert frame to sheet", "sch-convert-frame", {kind:"schematic", run:convertFrame}],
      ...EDIT, ...TAIL
    ],
    wire: [
      ...NET,
      ["Split wire", "split-wire", {kind:"schematic", when:ctx => ctx.item.kind === "wire"}],
      ["Find similar objects…", "find-similar", {kind:"schematic"}],
      FILTER,
      ...SHEET_TURN.map(([label, action, options]) => [label, action, {...options, kind:"schematic"}]),
      ["Cross probe", "cross-probe", {label:() => "Show on board", run:ctx => XP()?.probe(ctx.target), enabled:ctx => !!ctx.target}],
      ...EDIT, ...TAIL
    ],
    marker: [
      ["Fix", "drc-fix", {enabled:ctx => fixable(ctx.marker), label:ctx => fixable(ctx.marker) ? "Fix…" : "Fix (no automatic fix)"}],
      ["Explain", "drc-explain"],
      ["Ask Agent…", "agent-toggle", {borrowed:true, label:() => "Ask Agent about this violation…", run:askAgent}],
      ["Ignore until next check", "drc-ignore"],
      ["Waive…", "drc-waive", {enabled:ctx => waivable(ctx.marker)}],
      SEP,
      ["Show in messages", "messages", {run:ctx => {
        const at = ctx.host.messageContext?.();
        const show = () => {if (ctx.isCurrent() && !globalThis.WaffleMessages?.revealProblem?.(ctx.marker, at)) ctx.host.act("messages");};
        const L = globalThis.WaffleLazy;
        if (globalThis.WaffleMessages || !L?.need) show(); else L.need("WaffleMessages").then(show, e => ctx.host.info?.(e.message));
      }}],
      ["Rules…", "rules"], ["Run design rule check", "drc"], ["Clear DRC markers", "drc-clear"],
      ["DRC markers", "drc-markers", {check:checked}]
    ],
    object: [...NET, FILTER, ...TURN, ...LOCK, ...EDIT, ...TAIL],
    canvas: [
      ["Paste", "paste"],
      sub("Place", [
        ["Component", "library"], ["Wire", "route", {kind:"schematic"}], ["Net label", "label", {kind:"schematic"}], ["Power port", "sch-power", {kind:"schematic"}],
        ["Port", "sch-port", {kind:"schematic"}], ["Junction", "junction", {kind:"schematic"}], ["Dynamic connector", "dynamic-connector", {kind:"schematic"}],
        ["Text string…", "sch-text", {kind:"schematic"}],
        ["Track", "route", {kind:"pcb"}], ["Differential pair", "route-diffpair", {kind:"pcb"}], ["Via", "via", {kind:"pcb"}],
        ["Polygon pour", "polygon-pour", {kind:"pcb"}], ["Polygon pour cutout", "pcb-pour-cutout", {kind:"pcb"}], ["Fill", "pcb-fill", {kind:"pcb"}], ["String", "label", {kind:"pcb"}], ["Linear dimension", "pcb-dim-linear", {kind:"pcb"}]]),
      sub("View", [
        WaffleKeymap.documentFitEntry(), ["Fit all objects", "fit-objects"], SEP,
        ["Board planning mode", "view-planning", {kind:"pcb"}], ["2D layout mode", "view-2d", {kind:"pcb"}], ["3D layout mode", "view-3d", {kind:"pcb"}],
        ["View configuration…", "view-config", {kind:"pcb"}], ["Layer sets…", "layer-sets", {kind:"pcb", when:hasAction}], SEP,
        ["Show grid", "grid", {check:checked}], ["Hop-over wire crossings", "sch-hop-overs", {kind:"schematic", check:checked}],
        ["Unrouted connections", "unrouted", {kind:"pcb", check:checked}], ["DRC markers", "drc-markers", {kind:"pcb", check:checked}],
        ["Timing vision", "timing-vision", {kind:"pcb", check:checked}], ["Rooms", "rooms-show", {kind:"pcb", check:checked, when:hasAction}]]),
      SEP,
      ["Select all", "select-all"], ["Filter panel", "query-panel", {check:checked, when:hasAction}], ["Navigator", "navigator-panel", {check:checked, when:hasAction}],
      ["Update PCB document…", "eco", {kind:"schematic"}], ["Annotate schematics…", "annotate", {kind:"schematic"}],
      ["Run design rule check", "drc", {kind:"pcb"}], ["Board shape…", "board-dimensions", {kind:"pcb"}], ["Board cutouts…", "board-cutouts", {kind:"pcb"}],
      ["Compare with…", "diff-compare-with"],
      ...TAIL
    ]
  };
  TYPES.pad = TYPES.via;
  TYPES.region = [EDIT_OUTLINE, SEP, ...TYPES.object];

  // ------------------------------------------------------------------ helpers
  // A toggle's state is the one the menu bar shows (the editor and modules keep those in sync).
  function checked(ctx, action) {
    const b = document.querySelector('.menubar [data-action="' + action + '"]');
    return !!b && (b.getAttribute("aria-checked") === "true" || b.dataset.checked === "true" || b.getAttribute("aria-pressed") === "true");
  }
  function hasAction(ctx, action) {
    return !!document.querySelector('[data-action="' + action + '"]') || !!globalThis.WaffleKeymap?.command?.(action) || !!globalThis.WaffleLazy?.forAction?.(action, ctx.kind);
  }
  function showProperties() {globalThis.WaffleWorkbench?.revealPanel?.("properties"); document.getElementById("inspector")?.focus?.();}
  function editOutline(ctx) {ctx.host.select([ctx.item.id], ctx.item.id); ctx.host.info("Drag a vertex handle to move it, or a midpoint to add a vertex. Escape ends.");}
  function pourProperties(ctx) {
    const P = globalThis.WafflePolygonPourUI, h = ctx.host;
    if (!P) {h.act("polygon-pour"); return;}
    P.openOn(h, {polygon:ctx.item});
  }
  function runPourOp(ctx, action) {
    const targetId = ctx.item?.id || null, focusMoved = ctx.host.watchFocus();
    const go = () => {
      if (!ctx.isCurrent()) return;
      globalThis.WafflePCBDrawUI?.setContextTarget?.(targetId);
      ctx.host.afterWait(focusMoved, () => ctx.host.act(action));
    };
    const L = globalThis.WaffleLazy, mods = L?.forAction?.(action, ctx.kind);
    if (mods && !L.has(mods)) L.need(mods).then(go, err => ctx.host.info(err.message));
    else go();
  }
  // The signal the net under the pointer belongs to, and a name-matched pair it could declare (signals.js).
  function signalOf(ctx) {
    const S = globalThis.WaffleSignals;
    if (!ctx.net || !S?.model || ctx.doc?.kind !== "pcb") return null;
    try { return S.model(ctx.host.project(), ctx.doc).signalOf(ctx.net); } catch { return null; }
  }
  function pairOffer(ctx) {
    const P = globalThis.WaffleSignalsPanel, N = globalThis.WaffleNetIntent, S = globalThis.WaffleSignals;
    if (!ctx.net || ctx.doc?.kind !== "pcb") return null;
    try {
      if (P?.suggestionFor) return P.suggestionFor(ctx.host.project(), ctx.doc, ctx.net);
      // The panel not loaded yet: the same name-based suggestion from net-intent.js (declined ones stay hidden).
      if (!N?.pairs || !S?.model) return null;
      const p = ctx.host.project(), M = S.model(p, ctx.doc), nets = new Set();
      for (const i of ctx.doc.items || []) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
      const g = N.pairs([...nets].filter(n => !M.signalOf(n))).find(x => x.positive === ctx.net || x.negative === ctx.net);
      if (!g || p.signals?.declined?.["diff:" + S.hash([g.positive, g.negative].sort()).slice(3)]) return null;
      return {key: "diff:" + S.hash([g.positive, g.negative].sort()).slice(3), kind: "diff", name: g.name, positive: g.positive, negative: g.negative};
    } catch { return null; }
  }
  async function signalsPanel(ctx, fn, name = "WaffleSignalsPanel") {
    const L = globalThis.WaffleLazy, focusMoved = ctx.host.watchFocus();
    if (!globalThis[name] && L?.modules?.().includes(name)) await L.need(name);
    if (!ctx.isCurrent()) return;
    const P = globalThis[name];
    ctx.host.afterWait(focusMoved, () => P ? fn(P) : ctx.host.act("signals-panel"));
  }
  // touched: what fn changes, for the undo journal. A Signals action writes the Signals store (project.signals).
  const SIGNALS = [{fields:["signals"]}];
  function edit(ctx, fn, touched) { let msg = ""; try { ctx.host.edit(() => { msg = fn(); }, undefined, touched); } catch (e) { ctx.host.info(e.message); return; } if (msg) ctx.host.info(msg); }
  // Rules and Constraints Editor (rules-editor.js) opened on the rules that apply to the object under the pointer.
  async function rulesForThis(ctx) {
    const L = globalThis.WaffleLazy, i = ctx.item, focusMoved = ctx.host.watchFocus();
    // rulesFor stages a one-shot subject. Finish loading its consumer before staging it.
    if (L?.modules?.().includes("WaffleRulesEditor")) {
      const modules = [...(L.forAction?.("rules", ctx.kind) || ["WaffleRulesEditor"]), "WaffleEditorWorkflows", "WaffleUIKit"];
      if (!L.has?.(modules)) await L.need(modules);
    }
    if (!ctx.isCurrent()) return;
    const component = i?.kind === "part" ? i.ref || undefined : undefined;
    globalThis.WaffleRulesEditor?.rulesFor?.({net:ctx.net || undefined, component, layer:ctx.kind === "pcb" ? i?.layer || undefined : undefined});
    ctx.host.afterWait(focusMoved, () => ctx.host.act("rules"));
  }
  async function filterByThis(ctx) {
    const L = globalThis.WaffleLazy, focusMoved = ctx.host.watchFocus();
    if (!globalThis.WaffleQueryView && L?.modules?.().includes("WaffleQueryView")) await L.need("WaffleQueryView");
    if (!ctx.isCurrent()) return;
    const Q = globalThis.WaffleQuery, V = globalThis.WaffleQueryView;
    if (!Q?.fromItem || !V) {ctx.host.act("query-panel"); return;}
    const project=ctx.host.project();
    const text = Q.fromItem(ctx.doc, ctx.item, {project, defs:ctx.defs});
    ctx.host.afterWait(focusMoved, () => V.toggle(true));
    if (!text) return;
    const r=await V.applyIndexed(text);
    if (!ctx.isCurrent()) return;
    if (r?.ok) ctx.host.info(t("ctx.filter", {query:text}));
    else if(r) ctx.host.info(r.diagnostics[0]?.message || globalThis.WaffleDesignQuery.unavailable());
  }
  async function objectHistory(ctx, target) {
    const session = ctx.host.fileSession?.();
    try {
      const history = await globalThis.WaffleLazy.need("WaffleHistoryEntry");
      if (!ctx.isCurrent() || ctx.host.fileSession?.() !== session) return;
      if (!target && ctx.item) {
        ctx.host.select([ctx.item.id], ctx.item.id);
        target = history.targetFor(ctx.doc, ctx.item);
      }
      await history.open({target});
    } catch (error) { ctx.host.info(error.message); }
  }
  // Add Comment: Annotate mode (review-annotate.js, lazy) opens its composer beside the clicked object or point.
  async function askAgent(ctx) {
    const L = globalThis.WaffleLazy, focusMoved = ctx.host.watchFocus();
    const mod = L?.forAction?.("agent-toggle")?.[0];
    if (!mod) return;
    const UI = await L.need(mod);
    if (!ctx.isCurrent() || !UI?.open) return;
    if (ctx.marker) {
      const m = ctx.marker;
      const finding = {key: m.key || m.id || m.ruleName || m.type, kind: "drc", severity: m.severity || "error",
        title: m.typeTitle || m.ruleName || m.type || "DRC", text: m.detail || "", documentId: ctx.doc?.id || null, at: m.at || null};
      ctx.host.afterWait(focusMoved, () => { void UI.open({finding, focusMoved}); });
      return;
    }
    const item = ctx.item, ref = item?.ref || ctx.net || (item ? item.kind + ":" + String(item.id).slice(-4) : "");
    const attachment = ref ? {
      kind: item?.kind === "part" ? "part" : ctx.net ? "net" : "item",
      token: "@" + ref, label: "@" + ref,
      icon: item?.kind === "part" ? "chip" : ctx.net ? "netlabel" : "locate",
      docId: ctx.doc?.id || null, itemId: item?.id || null, net: ctx.net || null
    } : null;
    ctx.host.afterWait(focusMoved, () => { void UI.open({attachment, focusMoved}); });
  }
  async function addComment(ctx) {
    const L = globalThis.WaffleLazy, focusMoved = ctx.host.watchFocus();
    if (!globalThis.WaffleReviewAnnotate && L?.modules?.().includes("WaffleReviewAnnotate")) await L.need("WaffleReviewAnnotate");
    if (!ctx.isCurrent()) return;
    const M = globalThis.WaffleReviewAnnotate;
    ctx.host.afterWait(focusMoved, () => { if (M?.commentOn) M.commentOn(ctx.item, ctx.point); else ctx.host.act("comment-add"); });
  }
  function fixes() {return globalThis.WaffleDRCFixesUI || null;}
  // A violation can be waived when it names an object (drc-waivers.js keeps rule + object IDs).
  function waivable(v) {return !!v && !!v.type && !!(v.id || v.otherId || v.copper);}
  // Repour this pour: select it (the trigger usually has) and run repour-selected.
  function repourThis(ctx) {
    if (ctx.item?.id && !ctx.sel.includes(ctx.item.id)) ctx.host.select([ctx.item.id], ctx.item.id);
    ctx.host.act("repour-selected");
  }
  function fixable(v) {
    const F = globalThis.WaffleDRCFixes;
    return F ? !!F.canFix(v) : !!globalThis.WaffleLazy?.modules?.().includes("WaffleDRCFixesUI");
  }
  async function convertFrame(ctx) {
    const project = ctx.host.project();
    try {
      const module = await WaffleLazy.need("WaffleFrameConversion");
      if (ctx.host.project() === project && ctx.host.doc() === ctx.doc) await module.run(ctx.host, ctx.doc.id, ctx.item.id);
    } catch (error) {ctx.host.info(error.message);}
  }
  function kindOfItem(item) {
    if (!item) return "";
    const k = item.kind;
    if (globalThis.WaffleSchObjects?.isFrame?.(item)) return "frame";
    if (k === "part") return "part";
    if (k === "track" || k === "arc") return "track";
    if (k === "via" || k === "pad") return "via";
    if (k === "polygon") return "pour";
    if (k === "graphic" && !item.dimension && item.points?.length > 2 && (item.fill || item.closed)) return "region";
    if (k === "wire" || k === "bus" || globalThis.Waffle.isNetTag(item)) return "wire";
    return "object";
  }
  const canvasTarget = host => G.WaffleProjectSession.capture(host, {document:true, revision:true});
  function context(host, opts = {}) {
    const doc = host.doc(), defs = host.defs(), sel = host.selection(), hit = opts.hit || null;
    let item = hit?.item && hit.doc === doc ? hit.item : null;
    if (!item && !opts.hit && sel.length) item = doc.items.find(i => i.id === sel[0]) || null;
    const target = opts.target || (item ? XP()?.targetAt?.(doc, defs, item, hit?.point || null) : XP()?.targetForSelection?.(doc, defs, sel, ""));
    const marker = doc.kind === "pcb" && hit?.pane && opts.clientX != null ? globalThis.WaffleDRCView?.markerAt(hit.pane, opts.clientX, opts.clientY) : null;
    const netName = target?.net || (item ? XP()?.netOf?.(doc, defs, item) : "") || "";
    const type = marker ? "marker" : item ? kindOfItem(item) : sel.length ? "object" : "canvas";
    return {host, doc, defs, isCurrent:canvasTarget(host), kind:doc.kind, sel, item, def:item?.def ? defs.get(item.def) : null, target, marker, net:netName, type, point:hit?.point || null};
  }
  function headOf(ctx) {
    const R = globalThis.WaffleRules;
    if (ctx.type === "marker") {const v = ctx.marker; return t("ctx.head_drc", {rule:v.ruleName || R?.types?.[v.type]?.title || v.type});}
    if (ctx.type === "canvas") return tx(ctx.kind === "pcb" ? "Board" : "Sheet");
    const i = ctx.item, names = {frame:"Frame", part:ctx.kind === "pcb" ? "Component" : "Part", track:"Track", via:i?.kind === "pad" ? "Pad" : "Via", pour:i?.cutout ? "Polygon pour cutout" : "Polygon pour", region:"Region", wire:globalThis.Waffle.isNetTag(i) ? globalThis.WaffleSchObjects.kindLabel(i.kind, "title") : "Wire", object:ctx.sel.length + (ctx.sel.length === 1 ? " Object" : " Objects")};
    return tx(names[ctx.type] || "Object") + (ctx.type === "frame" ? " " + i.text : i?.ref ? " " + i.ref : i?.name ? " " + i.name : "") + (ctx.net ? " · " + ctx.net : "");
  }

  // ------------------------------------------------------------------ table (reachability)
  function resolve(list, ctx) {
    const out = [];
    for (const e of list) {
      if (e === SEP) {if (out.length && out.at(-1) !== SEP) out.push(SEP); continue;}
      if (e.sub) {const items = resolve(e.items, ctx); if (items.some(x => x !== SEP)) out.push({sub:e.sub, items:trim(items)}); continue;}
      const [label, action, o = {}] = e;
      if (o.kind && o.kind !== ctx.kind) continue;
      if (o.when && ctx.item !== undefined && !o.when(ctx, action)) continue;
      out.push({label:o.label && ctx.item !== undefined ? o.label(ctx) : label, action, run:o.run, borrowed:o.borrowed, keepInactive:!!o.keepInactive, enabled:ctx.item === undefined || (!o.enabled || o.enabled(ctx)) && (o.borrowed || !ctx.host.refusal?.(action)),
        checked:o.check && ctx.item !== undefined ? !!o.check(ctx, action) : null});
    }
    return trim(out);
  }
  // One entry per action and level (the shared tails repeat Properties and the edit commands).
  function dedupe(list) {const seen = new Set(); return list.filter(e => e === SEP || e.sub || (seen.has(e.action + e.label) ? false : (seen.add(e.action + e.label), true)));}
  function trim(list) {list = dedupe(list); list.splice(0, list.length, ...list.filter((e, i) => !(e === SEP && list[i - 1] === SEP)));while (list[0] === SEP) list.shift(); while (list.at(-1) === SEP) list.pop(); return list;}
  // Static view for scripts/reachability.py: {type: [action ids]} for one editor kind.
  function table(kind) {
    const ctx = {kind, sel:[], item:undefined}, out = {};
    const flat = l => l.flatMap(e => e === SEP ? [] : e.sub ? flat(e.items) : [e.action]);
    for (const [t, list] of Object.entries(TYPES)) {const a = [...new Set(flat(resolve(list, ctx)))]; if (a.length) out[t] = a;}
    return out;
  }
  // Labels for the "…" audit (scripts/reachability.py): [{type, action, label, custom}] for one
  // editor kind. `custom` marks entries that run their own function instead of the action.
  function labels(kind) {
    const ctx = {kind, sel:[], item:undefined}, out = [];
    const walk = (t, l) => {for (const e of l) if (e !== SEP) {if (e.sub) walk(t, e.items); else out.push({type:t, action:e.action, label:e.label, custom:!!e.run});}};
    for (const [t, list] of Object.entries(TYPES)) walk(t, resolve(list, ctx));
    return out;
  }

  // A row with a function of its own, handed over by a detached window: this window runs its row for its selection.
  function runRow(host, action) {
    const ctx = context(host), row = resolve(TYPES[ctx.type] || TYPES.object, ctx).findLast(e => e.action === action);
    return row?.run ? row.run(ctx, action) : host.act(action);
  }

  // ------------------------------------------------------------------ menu UI
  // menu-fit: keep a menu inside the window (also used by the menu bar, workbench.js). A submenu (`row`
  // = its trigger) is fixed beside its parent menu: after it, else before it, else on the roomier side;
  // level with the row, shifted up to fit. A menu taller than the window scrolls (.menu-scroll shadows).
  // The top edge stays below the macOS title bar (--window-caption-height, docs/ui-library.md).
  const captionTop = (d = document) => (parseFloat((winOf(d)?.getComputedStyle || getComputedStyle)(d.documentElement).getPropertyValue("--window-caption-height")) || 0);
  const shifted = new WeakSet(); // the menus moved sideways: their own right end is off
  function fitMenu(menu, row) {
    const d = docOf(menu) || document, w = winOf(d);
    const s = menu.style, M = 4, W = w.innerWidth, H = w.innerHeight, T = M + captionTop(d);
    s.maxHeight = "";
    if (row) {
      // A parent still running its open animation (translate/scale) would hold the fixed submenu. A finished
      // shared-motion effect still fills its transform and stays the containing block until its promise
      // settles, so end those at once (shell/ui/motion.js) and the submenu is measured against the window.
      for (let n = menu.parentElement; n && n !== d.body; n = n.parentElement) {
        globalThis.WaffleMotionUI?.cancel(n, {finish:true});
        for (const a of n.getAnimations?.() || []) a.finish();
      }
      s.position = "fixed"; s.left = s.top = "0px"; s.right = s.bottom = "auto";
    } else if (shifted.delete(menu)) s.right = "";
    // Use the menu's settled dimensions to fit it even while its entrance scales the box.
    const box = menu.getBoundingClientRect(), r = {left:box.left, top:box.top, width:menu.offsetWidth || box.width, height:menu.offsetHeight || box.height};
    r.right = r.left + r.width; r.bottom = r.top + r.height;
    const wd = r.width, h = Math.min(r.height, H - T - M);
    if (row) {
      const p = row.parentElement.parentElement.getBoundingClientRect(), a = p.right - 2, b = p.left + 2 - wd;
      s.left = (a + wd <= W - M ? a : b >= M ? b : Math.max(M, Math.min(W - p.right > p.left ? a : b, W - M - wd))) - r.left + "px";
      s.top = Math.max(T, Math.min(row.getBoundingClientRect().top - 5, H - M - h)) - r.top + "px";
      if (r.height > h) s.maxHeight = h + "px";
    } else {
      // An app-bar menu hangs from a title-bar row and may start in the caption band; it only stops at
      // the bottom. A menu that opens upward past the band keeps its bottom and ends at the band.
      const top = menu.closest(".appbar") ? M : T;
      if (r.top < top || r.bottom > H - M) s.maxHeight = (r.top < top ? r.bottom - top : H - r.top - M) + "px";
      const dx = Math.max(M - r.left, Math.min(0, W - M - r.right));
      if (dx) {s.left = menu.offsetLeft + dx + "px"; s.right = "auto"; shifted.add(menu);}
    }
    menu.classList.toggle("menu-scroll", menu.scrollHeight > menu.clientHeight + 1);
  }
  // The menu bar's own menus, which CSS places: fitted now, and again with the window.
  const keepFitted = (menu, row) => globalThis.WaffleLayer.placed(menu, () => fitMenu(menu, row));
  // `marked`: the row a context menu was opened on (Projects panel, document tabs). It keeps a ring for
  // as long as its menu is open, as in Finder: the menu covers the pointer and takes focus, so neither
  // :hover nor :focus can carry it, and the selection (aria-current) is not changed by a right-click.
  // `trigger`: the button a dropdown hangs from. Its menu toggles: a second press on it closes the menu
  // and it stays closed. `pressing` is that button while a press on it is under way: WebKit (the Mac app)
  // does not focus a pressed button, so focus leaves the menu for the body before the click arrives, and
  // closing on that focusout would let the click open the menu again (a flash, not a close).
  let root = null, back = null, portal = null, marked = null, trigger = null, pressing = null;
  function close(refocus = true, instant = false) {
    if (!root) return;
    const r = root, parent = portal;
    root = portal = null;
    const done = () => {
      try { if (r.matches?.(":popover-open")) r.hidePopover(); } catch {}
      r.remove(); parent?.remove();
    };
    const surface = globalThis.WaffleSurfaceMotion;
    if (surface) surface.popover(r, false, {done, instant});
    else done();
    trigger?.setAttribute("aria-expanded", "false");
    marked?.removeAttribute("data-context-target"); marked = null;
    if (refocus) back?.focus?.();
    back = trigger = null;
  }
  function build(list, ctx, level, targetDoc = document) {
    const menu = NC().elementIn(targetDoc, "div", null, "nav-menu" + (level ? " nav-submenu" : ""));
    globalThis.WaffleWorkbench?.wholePixels(menu);
    menu.setAttribute("role", "menu");
    const K = globalThis.WaffleKeymap, kind = ctx.kind || ctx.doc?.kind;
    for (const e of list) {
      if (e === SEP) {menu.append(NC().elementIn(targetDoc, "hr")); continue;}
      if (e.sub) {
        const wrap = NC().elementIn(targetDoc, "div", null, "nav-sub"); wrap.setAttribute("role", "none");
        const t = NC().elementIn(targetDoc, "button", null, "nav-menu-item"); t.type = "button"; t.tabIndex = -1; t.setAttribute("role", "menuitem"); t.setAttribute("aria-haspopup", "menu"); t.setAttribute("aria-expanded", "false");
        t.append(NC().elementIn(targetDoc, "span", e.sub));
        const inner = build(e.items, ctx, level + 1, targetDoc); inner.setAttribute("aria-label", e.sub);
        t.onclick = () => openSub(wrap, true);
        wrap.addEventListener("pointerenter", ev => {if (ev.pointerType !== "touch") openSub(wrap, false);});
        wrap.addEventListener("pointerleave", ev => {
          if (ev.pointerType === "touch") return;
          if (inner.contains(targetDoc.activeElement)) t.focus({preventScroll:true});
          closeSub(wrap);
        });
        wrap.append(t, inner); menu.append(wrap); continue;
      }
      const b = NC().elementIn(targetDoc, "button", null, "nav-menu-item"); b.type = "button"; b.tabIndex = -1; if (e.action) b.dataset.menuAction = e.action; if (e.borrowed) b.dataset.borrowed = "";
      b.setAttribute("role", e.checked == null ? "menuitem" : e.radio ? "menuitemradio" : "menuitemcheckbox");
      if (e.checked != null) b.setAttribute("aria-checked", String(e.checked));
      b.disabled = !e.enabled;
      b.append(NC().elementIn(targetDoc, "span", e.label));
      // An entry's title explains it: the one tooltip owner (tooltip.js) shows it on hover and on keyboard focus, and
      // it is the entry's description. A title that only repeats the label adds nothing and is not shown.
      if (e.title && e.title.trim() !== String(e.label).trim()) { b.dataset.tooltip = e.title; b.dataset.tooltipDescribe = ""; b.setAttribute("aria-description", e.title); }
      // The key comes only from the keymap: a command shows its `action`'s binding (tests/maintenance/shortcut_lint.py).
      NC().shortcutBadge(b, e.action && !e.borrowed && K?.hintKey(e.action, kind));
      b.onclick = () => {
        close();
        const run = async () => {
          try {
            if (ctx.isCurrent?.() === false) return;
            if (ctx.project) {
              // A project menu acts on its project as it is now: undo, redo, Add Existing or a mirror refresh while
              // the menu was open replaced the project object but kept the project. A project closed since, or one
              // another project took the place of (WaffleProjectSession.hold), leaves its menu with nothing to act on.
              const session = ctx.held();
              if (!session) return;
              ctx.project = session.project;
              if (ctx.host.activeProjectId() !== ctx.projectId && !e.keepInactive) {
                if (!await ctx.host.activateProject?.(ctx.projectId) || !activeProject(ctx)) return;
                ctx.project = ctx.host.project();
              }
            }
            // (In a detached window the main window runs what is about the whole project, also an entry with a function of its own.)
            if (!e.run) await ctx.host.act(e.action);
            else if (e.borrowed || !ctx.host.handOver?.(e.action, {row:true}, run)) await e.run(ctx, e.action);
          } catch (err) { ctx.host.info(err.message); }
        };
        const L = globalThis.WaffleLazy, modules = ctx.project && !e.run && L?.forAction(e.action, kind);
        if (modules && !L.has(modules)) L.need(modules).then(run, err => ctx.host.info(err.message));
        else run();
      };
      menu.append(b);
    }
    return menu;
  }
  function items(menu) {return [...menu.children].map(n => n.classList.contains("nav-sub") ? n.firstChild : n).filter(n => n.tagName === "BUTTON" && !n.disabled);}
  function openSub(wrap, focus) {
    for (const s of wrap.parentElement.querySelectorAll(":scope > .nav-sub.open")) if (s !== wrap) closeSub(s);
    wrap.classList.add("open"); wrap.firstChild.setAttribute("aria-expanded", "true");
    const inner = wrap.lastChild;
    keepFitted(inner, wrap.firstChild); // menu-fit: replaces the right-edge flip and bottom nudge
    // As a top menu does: a submenu with no enabled item takes the focus itself, so Escape closes only the submenu.
    if (focus) { const first = items(inner)[0]; if (first) first.focus(); else { inner.tabIndex = -1; inner.focus(); } }
  }
  function closeSub(wrap) {wrap.classList.remove("open"); wrap.firstChild.setAttribute("aria-expanded", "false"); for (const s of wrap.querySelectorAll(".nav-sub.open")) closeSub(s);}
  function keys(ev) {
    const d = docOf(ev.target) || document;
    const at = d.activeElement, level = at?.closest?.(".nav-menu"), list = level ? items(level) : [], i = list.indexOf(at), k = ev.key;
    const wrap = at?.parentElement?.classList.contains("nav-sub") ? at.parentElement : null, parent = level?.parentElement?.classList.contains("nav-sub") ? level.parentElement : null;
    const stop = () => {ev.preventDefault(); ev.stopPropagation();};
    if (k === "Escape") {stop(); if (parent) {closeSub(parent); parent.firstChild.focus();} else close(); return;}
    if (k === "Tab") {ev.stopPropagation(); close(); return;}
    if (k === "ArrowRight" && wrap) {stop(); openSub(wrap, true); return;}
    if (k === "ArrowLeft" && parent) {stop(); closeSub(parent); parent.firstChild.focus(); return;}
    const step = {ArrowDown:1, ArrowUp:-1}[k];
    if (step && list.length) {stop(); list[(i + step + list.length) % list.length].focus(); return;}
    if ((k === "Home" || k === "End") && list.length) {stop(); (k === "Home" ? list[0] : list.at(-1)).focus(); return;}
    ev.stopPropagation();
  }
  // opts: {hit, target, clientX, clientY, returnFocus, pointer} from crossprobe.js. opts.pointer: a
  // right-click or touch hold opened the menu at [x, y] (Shift+F10 and the menu key do not).
  function open(host, x, y, opts = {}) {
    const doc=host.doc();
    if (opts.hit?.doc && opts.hit.doc !== doc) return null;
    // What a drawing, a panel or Board Planning keeps outside the document's items is picked by its own tool,
    // which loads WaffleCanvasInput.
    const input=globalThis.WaffleCanvasInput,canvas=host.canvas(),view=host.view();
    const local=opts.hit?.pick?opts.hit:input&&host.toolAt(opts.hit?.point,view.scale());
    if(local?.pick){
      local.pick();
      const list=[{label:tx("Properties"),enabled:true,run:()=>showProperties({host})},
        {label:tx("Zoom to selected object"),enabled:!!local.box,run:()=>input.zoomBox({canvas,view},local.box,()=>host.redraw())},
        ...(local.remove?[{label:tx("Layer stack manager…"),action:"stackup",enabled:true},SEP,{label:tx("Delete"),action:"delete",enabled:true,run:local.remove}]:[])];
      return popup({host, isCurrent:canvasTarget(host)},list,tx(local.label),x,y,opts.returnFocus||canvas,false,false,!!opts.pointer);
    }
    const ctx = lastCtx = context(host, opts), list = resolve(TYPES[ctx.type] || TYPES.object, ctx);
    return popup(ctx, list, headOf(ctx), x, y, opts.returnFocus || host.canvas(), false, false, !!opts.pointer);
  }

  // The Projects panel and the document tabs (workbench.js), as Altium's Projects
  // panel: the project (validate, add new or existing documents, save, reveal, close, options) or one
  // document (open, rename, save, reveal, compare, check). Nothing is listed that cannot run here.
  // opts.returnFocus: where Escape or a command returns focus (default the target). A pointer menu passes
  // what was focused before the right-click, so dismissing it does not move focus or ring the row.
  // opts.pointer: a right-click opened the menu at [x, y]; a keyboard menu hangs from the row.
  function activeProject(ctx) {
    return ctx.host.activeProjectId() === ctx.projectId && !!ctx.held();
  }
  const projectAction = (modules, run) => async ctx => {
    const loaded = await G.WaffleLazy.need(modules);
    if (activeProject(ctx)) return run(loaded);
  };
  // Project windows (butter.windows): a main-window tab can leave for its own native window.
  function detach(id, strip) {
    const W = globalThis.WaffleProjectWindowClient;
    if (globalThis.WafflePrefs?.get("butter.windows") !== true || !W || !globalThis.WaffleHost?.workspaceWindow || strip?.id !== "document-tabs") return [];
    return [["Move to new window", "butter.windows.move-tab-to-new-window", {run:projectAction("WaffleWindowsUI",
      ui => ui.liveSource().run("move-tab-to-new-window", {tab:id}))}], SEP];
  }
  function explorer(host, target, x, y, opts = {}) {
    const project = opts.project ?? host.project();
    const projectId = opts.projectId ?? (host.project() === project ? host.activeProjectId?.() : host.projects?.().find(p => p.project === project)?.id);
    const active = host.project() === project;
    const isOpen = active || !!host.projects?.().some(p => p.project === project);
    if (!target.isConnected || !isOpen) return;
    const id = target.dataset.doc || target.dataset.tab;
    const entry = projectId ? host.projects?.().find(p => p.id === projectId) : null;
    const doc = id && (active ? host.docById(id) : project.documents.find(d => d.id === id) || entry?.refs?.documents?.find(d => d.id === id));
    const H = globalThis.WaffleHost, starter = active && (host.projects?.()?.length || 1) <= 1 && !!host.isStarter?.();
    const grant = active ? host.folderProject?.()?.grant : host.projectEntryInfo?.(projectId)?.folderProject?.grant;
    // An undo while the menu was open can take the document away: say so rather than do nothing.
    const onDocument = action => async ctx => {
      await host.selectDocument(id);
      if (!activeProject(ctx)) return;
      if (host.currentId() === id) host.act(action);
      else if (!host.documentRefs().some(d => d.id === id)) host.info(doc.name + " is no longer in the project.");
    };
    const compare = fn => projectAction("WaffleDiffView", fn);
    const reveal = revealable(host, projectId) ? [["Reveal in Finder", "reveal-project"]] : [];
    const save = [["Save project", "save"], ["Save project as…", "save-as"]];
    // A document tab (the document strip or a split pane's strip, split-tabs.js): Altium's Close commands
    // first (doc-tabs.js, lazy), counted in the strip the tab is in.
    const strip = active && doc && target.dataset.tab ? target.closest?.(".pane-tabs, #document-tabs") : null;
    const tabs = strip ? [...strip.querySelectorAll("[data-tab]")].filter(n => !n.hidden).map(n => n.dataset.tab) : [], at = tabs.indexOf(id);
    const pane = strip?.classList.contains("pane-tabs") ? +strip.dataset.pane : null, kinds = tabs.map(x => host.docById(x)?.kind);
    const close = cmd => projectAction("WaffleDocTabs", T => T.run(host, cmd, {id, pane}));
    const ofKind = {schematic:"Close all schematic documents", pcb:"Close all PCB documents", drawing:"Close all Draftsman documents",
      panel:"Close all panel documents"}[doc?.kind] || "Close all " + (doc?.kind || "") + " documents";
    const closing = strip ? [
      ["Close", "close-document", {run:close("close")}],
      ["Close others", "close-others", {run:close("others"), enabled:() => tabs.length > 1}],
      ["Close documents to the right", "close-right", {run:close("right"), enabled:() => at >= 0 && at < tabs.length - 1}],
      ["Close documents to the left", "close-left", {run:close("left"), enabled:() => at > 0}],
      ["Close all", "close-all", {run:close("all")}],
      [ofKind, "close-kind", {run:close("kind"), enabled:() => kinds.includes(doc.kind)}],
      ["Close saved documents", "close-saved", {run:close("saved")}],
      SEP, ...detach(id, strip)] : [];
    const actions = doc ? [...closing,
      ["Open document", "select", active ? {run:() => host.selectDocument(id)} : {keepInactive:true, run:() => host.activateProject?.(projectId, {docId:id})}],
      ["Rename document…", "rename-document", {run:onDocument("rename-document")}],
      SEP, ...save, ...reveal,
      SEP,
      ["Compare with…", "diff-compare-with", {run:compare(v => v.open({doc:id}))}],
      ...(grant && (H?.ownsFolderGrant ? H.ownsFolderGrant(grant) : grant === H?.folderGitGrant) && H?.gitHead
        ? [["Compare with HEAD", "diff-compare", {run:compare(v => v.quick({type:"head"}, {type:"working"}, id))}]] : []),
      ...(doc.kind === "pcb" ? [["Run design rule check", "drc", {run:onDocument("drc")}]]
        : doc.kind === "schematic" ? [["Validate project (ERC)", "compile", {run:onDocument("compile")}]] : [])
    ] : [
      ...(!active ? [["Switch to project", "activate-project", {keepInactive:true, run:() => host.activateProject?.(projectId)}], SEP] : []),
      ["Validate project", "compile"],
      SEP,
      sub("Add new to project", [["Schematic sheet…", "add-schematic"], ["PCB layout…", "add-pcb"], ["Drawing…", "add-drawing"]]),
      ["Add existing to project…", "add-existing"],
      SEP, ...save, ...reveal,
      SEP, ...projectControl(starter, active ? null : projectId),
      SEP,
      ["Compare revisions…", "diff-compare"],
      SEP,
      ["Project options…", "erc"]
    ];
    const ctx = {host, project, projectId, doc:doc || (active ? host.doc() : project.documents[0]), item:null};
    const menu = popup(ctx, resolve(actions, ctx), doc?.name || (starter ? "Untitled" : project.name), x, y,
      opts.returnFocus === undefined ? target : opts.returnFocus, false, false, !!opts.pointer, target);
    if (menu && target.matches?.("[data-doc], [data-tab], summary")) {marked = target; target.setAttribute("data-context-target", "");}
    return menu;
  }
  // The File menu's project commands (same actions, so the same shortcuts and handlers).
  function projectControl(starter, inactiveId = null) {
    return [
      ["New project…", "new", {keepInactive:true}],
      ["Open project…", "open", {keepInactive:true}],
      SEP,
      inactiveId
        ? ["Close project", "close-project", {keepInactive:true, enabled:() => !starter, run:ctx => closeProject(ctx.host, inactiveId)}]
        : ["Close project", "close-project", {enabled:() => !starter}]
    ];
  }
  function projectActions(host, trigger, project, projectId = null) {
    const active = host.project() === project;
    const isOpen = active || !!host.projects?.().some(p => p.project === project);
    if (!isOpen || !trigger.isConnected || !trigger.getClientRects().length) return;
    if (hangs(trigger)) {close(); return;}
    const pid = projectId ?? (active ? host.activeProjectId?.() : host.projects?.().find(p => p.project === project)?.id);
    const starter = active && (host.projects?.()?.length || 1) <= 1 && !!host.isStarter?.();
    const ctx = {host, project, projectId:pid, doc:active ? host.doc() : project.documents[0], item:null};
    const add = trigger.dataset.projectMenu === "add";
    const actions = add ? [
      ["Add new schematic…", "add-schematic"], ["Add new PCB…", "add-pcb"], ["Add drawing…", "add-drawing"],
      SEP, ["Add existing to project…", "add-existing"],
      SEP, ...projectControl(starter, active ? null : pid),
    ] : [
      ...(!active ? [["Switch to project", "activate-project", {keepInactive:true, run:() => host.activateProject?.(pid)}], SEP] : []),
      ["Validate project", "compile"], ["Project options…", "erc"],
      ...(importable(host, project, pid) ? [["Import report", "import-report"]] : []),
      ...(revealable(host, pid) ? [["Reveal in Finder", "reveal-project"]] : []),
    ];
    const list = resolve(actions, ctx);
    if (!add) {
      const label = globalThis.WaffleProjectTree?.connectionLabel(project) ?? t("project.connection_scope", {value:"Global"});
      list.splice(active ? 0 : 2, 0, {label, action:"project-connection-scope", enabled:true}, SEP);
    }
    const box = trigger.getBoundingClientRect();
    popup(ctx, list, trigger.getAttribute("aria-label"), box.left, box.bottom, trigger, true);
    hang(trigger);
  }
  // An imported design keeps its import report here and in Reports, not in Properties.
  function importable(host, target = null, projectId = null) {
    const R = globalThis.WaffleImportReports, project = target || host.project?.();
    if (target && target !== host.project?.()) {
      const info = host.projectEntryInfo?.(projectId ?? target);
      if (R?.availableForSession) return R.availableForSession(info?.fileSession, project, info?.folderProject);
      return !!(project?.importNotes?.length || project?.documents?.some(d => d.sourceName || d.sourceRules?.length || d.notes?.length) || info?.folderProject?.hasImportIndexes?.());
    }
    return R ? R.available() : !!(project?.importNotes?.length || project?.documents?.some(d => d.sourceName || d.sourceRules?.length || d.notes?.length));
  }
  function revealable(host, projectId = null) {
    const H = globalThis.WaffleHost;
    const grant = projectId && projectId !== host.activeProjectId?.()
      ? host.projectEntryInfo?.(projectId)?.folderProject?.grant : host.folderProject?.()?.grant;
    const owns = H?.ownsFolderGrant ? H.ownsFolderGrant(grant) : grant === H?.folderGitGrant;
    return !!(H?.canRevealProject && H.revealProject && grant && owns);
  }

  // ------------------------------------------------------------------ project actions
  // Close Project: one leave-project transaction (shell/project-io-staging/leave-project.js, reason "close"). Editor tabs, notes and
  // notebook editors ask first, then a foreign import's review, then this dialog (Save, Don’t Save, Cancel); when
  // other projects are open in the window, closing switches to an adjacent open project; closing the last project
  // returns to the empty starter and Home. Answers only record: a Discard deletes the import's recovery copy at
  // the commit, so a later Cancel keeps it. The closed project is no longer reopened at the next launch.
  const closingProjects = new Set();
  async function closeProject(host, targetId = null) {
    const list = host.projects?.() || [];
    if (list.length <= 1 && host.isStarter?.()) return true;
    const entry = targetId != null ? host.projectEntryInfo?.(targetId) : host.projectEntryInfo?.();
    if (targetId != null && !entry) return false;
    const lockKey = entry?.id || "__active__";
    if (closingProjects.has(lockKey)) return false;
    closingProjects.add(lockKey);
    const session = entry ? host.session?.(entry.id) || null : host.activeSession?.() || null;
    let returnTo;
    const restoreReturnTo = async () => {
      const previous = returnTo?.();
      if (previous && previous.id !== host.activeProjectId()) await host.activateProject(previous.id);
    };
    const closeEntry = (id, label, onCommit) => {
      lastCtx = null;
      if (!host.closeProjectEntry?.(id)) return false;
      onCommit?.();
      host.info?.("Closed " + label);
      return true;
    };
    const closeLastProject = async (label, extra) => {
      lastCtx = null;
      const empty = globalThis.Waffle.project(globalThis.WaffleProjectSession.untitledName(), globalThis.WaffleParts?.catalogue || []);
      if (!await host.replaceProject(empty, {copy:true, starter:true, closeProject:true, ...extra})) return false;
      globalThis.WaffleAutosave?.closed?.();
      host.info?.("Closed " + label);
      host.act("start-page");
      return true;
    };
    try {
      const t = globalThis.WaffleLeaveProject.begin(host, {
        ...(session ? {session} : {}),
        reason: "close-project",
        async prompt({name}) {
          const choice = await globalThis.WaffleLeaveProject.confirmSave(name);
          if (!t.current()) return false;
          if (choice !== "Save") return choice === "Don’t Save";
          if (t.inactive) {
            const previous = G.WaffleProjectSession.hold(host);
            if (!await host.activateProject?.(session.id) || !t.current() || t.inactive) return false;
            returnTo = previous;
          }
          const saved = await host.saveProject?.();
          if (t.inactive || !t.current()) { returnTo = null; return false; }
          return saved !== false && !host.isDirty();
        }
      });
      try {
        if (!await t.ask()) {
          await restoreReturnTo();
          return false;
        }
        const label = (session?.name || host.project?.()?.name) || "Untitled";
        if ((host.projects?.()?.length || 1) > 1) {
          if (!await t.ready() || !t.current()) {
            await restoreReturnTo();
            return false;
          }
          const id = session?.id || host.activeProjectId?.();
          if (!closeEntry(id, label, () => t.commit())) {
            await restoreReturnTo();
            return false;
          }
          await restoreReturnTo();
          return true;
        }
        if (!t.current()) return false;
        return await closeLastProject(label, {leave:t, current:t.current});
      } finally { t.cancel(); }
    } finally {
      closingProjects.delete(lockKey);
    }
  }
  // Add Existing to Project…: a schematic, board or library document joins the open project. While the chooser is
  // open, an undo, redo or mirror refresh keeps the project (the documents join it as it is now, as a project menu
  // acts); another project in its place, or the project closed, gets nothing, and the status line says so.
  async function addExisting(host) {
    const held = globalThis.WaffleProjectSession.hold(host), H = globalThis.WaffleHost;
    const gone = () => { if (held()) return false; host.info(tx("The project changed.")); return true; };
    const current = () => { if (held() !== host.session()) throw new DOMException("The project changed.", "AbortError"); };
    const add = async files => {
      if (!files?.length || gone()) return;
      const session = held();
      if (session !== host.session() && (!await host.activateProject(session.id) || held() !== host.session())) return;
      return host.openFiles(files, {into:true, current});
    };
    const [registry,files] = await WaffleLazy.need(["WaffleTranslatorRegistry","WaffleEditorFiles"]);
    if (gone()) return;
    const kinds = [...files.nativeMemberSuffixes,...registry.list("import").filter(row => row.group === "design")
      .flatMap(row => row.extensions.filter(ext => !row.projectExtensions?.includes(ext)))];
    if (H?.open) { H.open(kinds, {into: true}).then(add, e => host.info(e.message)); return; }
    const input = document.createElement("input");
    input.type = "file"; input.multiple = true; input.accept = kinds.join(",");
    input.onchange = () => add(Array.from(input.files || []));
    input.click();
  }
  function revealProject(host) {
    if (!revealable(host)) return;
    globalThis.WaffleHost.revealProject().catch(e => { if (e.name !== "AbortError") host.info(e.message); });
  }

  // A menu opened at the pointer starts this far up and left of it, so the pointer lands inside the
  // menu's rounded corner instead of falling through to the row or object under it (which would show
  // its hover fill beside the context ring). `pointer` says the menu was opened at the pointer (a
  // right-click or a touch hold). A keyboard menu (Shift+F10, the menu key) and a dropdown hang flush
  // from their element, so they never take the inset.
  const POINTER_INSET = 2;
  function popup(ctx, list, heading, x, y, focus, dropdown = false, above = false, pointer = false, anchor = focus) {
    // A context menu dismissed with Escape while it was still loading does not open after all (workbench.js).
    if (globalThis.WaffleWorkbench.consumeContextRequest(docOf(anchor || focus) || document)) return null;
    // A menu opens over the page as the last action left it: the views an action still owes (the selection a
    // right press made) are drawn first, so the frame after it does not redraw what the menu stands on.
    (ctx?.host || globalThis.WaffleNavHost)?.flushChrome?.();
    const switching = !!root;
    close(false, true);
    const targetDoc = docOf(anchor || focus) || document, targetWin = winOf(targetDoc);
    root = build(list, ctx, 0, targetDoc);
    root.setAttribute("aria-label", heading);
    if (!dropdown) {
      const head = NC().elementIn(targetDoc, "div", heading, "nav-menu-head"); head.setAttribute("role", "presentation"); root.prepend(head);
    } else root.classList.add("action-menu");
    root.addEventListener("keydown", keys);
    // The pointer moves focus between rows through the library's one-active-item rule (shell/ui/dialog.js).
    root.addEventListener("focusout", ev => {
      const menu = ev.currentTarget;
      if (root !== menu || menu.contains(ev.relatedTarget) ||
          (trigger && (trigger === ev.relatedTarget || pressing === trigger))) return;
      if (focus?.tagName === "CANVAS" && !ev.relatedTarget) {
        // A secondary click can leave focus on the body in WebKit. An outside press or
        // window blur already dismisses the menu, so keep keyboard focus for this case.
        queueMicrotask(() => {
          if (root === menu && targetDoc.activeElement === targetDoc.body) ev.target.focus({preventScroll:true});
        });
        return;
      }
      close(false);
    });
    // WebKit (the Mac app) does not focus a button on click: the press would move focus to the body,
    // the focusout above would close the menu, and the click would never reach the item.
    root.addEventListener("mousedown", ev => ev.preventDefault());
    const dialog = focus?.closest?.("dialog[open]");
    if (dialog) {
      if (typeof root.showPopover === "function") {
        root.popover = "manual";
        root.style.inset = "auto";
        root.style.margin = "0";
      }
      dialog.append(root);
      if (root.popover === "manual") try { root.showPopover(); } catch {}
    } else {
      portal = NC().elementIn(targetDoc, "nav", null, "nav-menu-portal");
      portal.setAttribute("aria-label", tx("Context commands"));
      portal.append(root);
      targetDoc.body.append(portal);
    }
    // Fit the menu to the pointer before the entrance starts.
    if (pointer) {x -= POINTER_INSET; y -= POINTER_INSET;}
    const menu = root;
    globalThis.WaffleLayer.placed(menu, () => {
      const width = menu.offsetWidth, height = menu.offsetHeight;
      const left = Math.max(4, Math.min(x, targetWin.innerWidth - width - 4));
      const top = Math.max(4 + captionTop(targetDoc), Math.min(above ? y - height : y, targetWin.innerHeight - height - 4));
      menu.style.left = left + "px";
      menu.style.top = top + "px";
      const at = menu.getBoundingClientRect();
      if (Math.abs(at.left - left) > .01 || Math.abs(at.top - top) > .01) {
        menu.style.left = Math.round(2 * left - at.left) + "px";
        menu.style.top = Math.round(2 * top - at.top) + "px";
      }
      fitMenu(menu); // menu-fit: a menu taller than the window scrolls
    });
    root.addEventListener("scroll", ev => {for (const s of ev.target.querySelectorAll?.(":scope > .nav-sub.open") || []) fitMenu(s.lastChild, s.firstChild);}, true);
    back = globalThis.WaffleShell.opener(focus);
    lastCtx = ctx;
    if (ctx?.project) ctx.held = globalThis.WaffleProjectSession.holdDraft(ctx.host, ctx.projectId);
    if (anchor?.nodeType === 1) globalThis.WaffleLayer?.watch?.(menu, anchor, () => { if (root === menu) close(false, true); });
    // The focus moves into the menu even when no item is enabled: the menu itself takes it, so Escape closes the menu
    // and only the menu, never the dialog behind it.
    const first = items(root)[0];
    if (first) first.focus(); else { root.tabIndex = -1; root.focus(); }
    globalThis.WaffleSurfaceMotion?.popover(root, true, {instant:switching});
    return root;
  }
  // A press outside the menu closes it, except a press on its trigger: that press's click closes it.
  const docCleanups = new WeakMap();
  onDoc(({type, doc: d, win: w}) => {
    if (!d?.addEventListener) return;
    const win = w || d.defaultView || G;
    if (type === "detach") {
      docCleanups.get(d)?.();
      docCleanups.delete(d);
      if (root && docOf(root) === d) close(false, true);
      return;
    }
    if (docCleanups.has(d)) return;
    const onDown = e => {
      pressing = trigger?.contains(e.target) ? trigger : null;
      if (root && !root.contains(e.target) && !pressing) close(false);
    };
    // A touch press focuses (or, in WebKit, blurs) only after pointerup: the press ends with its click.
    const onClick = () => { pressing = null; };
    const onBlur = () => { if (back?.tagName === "CANVAS") close(false); };
    // A menu bar menu keeps Escape when WebKit left focus on the body after its title was clicked.
    // (The menu bar loads this module when its first menu opens.)
    const onKey = e => {
      const menu = e.key === "Escape" && !root && d.querySelector(".work-menu[open] > .menu-items:not([inert])")?.parentElement;
      if (!menu || menu.contains(e.target) || e.target.closest?.("dialog[open]")) return;
      e.preventDefault(); e.stopPropagation();
      globalThis.WaffleWorkbench?.dismiss?.(true);
    };
    d.addEventListener("pointerdown", onDown, true);
    d.addEventListener("click", onClick, true);
    win?.addEventListener?.("blur", onBlur);
    win?.addEventListener?.("keydown", onKey, true);
    docCleanups.set(d, () => {
      d.removeEventListener("pointerdown", onDown, true);
      d.removeEventListener("click", onClick, true);
      win?.removeEventListener?.("blur", onBlur);
      win?.removeEventListener?.("keydown", onKey, true);
    });
  });
  // A menu that hangs from a button: the button shows it as expanded and a second press closes it.
  const hangs = button => !!root && trigger === button;
  function hang(button) {
    trigger = button;
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "true");
  }

  // ------------------------------------------------------------------ actions
  let lastCtx = null;
  globalThis.WaffleKeymap?.onChange(() => {
    if (!root || !lastCtx) return;
    const kind = lastCtx.kind || lastCtx.doc?.kind;
    for (const b of root.querySelectorAll("[data-menu-action]:not([data-borrowed])")) {
      NC().shortcutBadge(b, WaffleKeymap.hintKey(b.dataset.menuAction, kind));
    }
    fitMenu(root);
  });
  // The net of the selection (or the highlight) when an action runs from the palette or a key.
  const menuNet = host => lastCtx?.net && lastCtx.doc === host.doc() ? lastCtx.net : "";
  function netNow(host) {
    return menuNet(host) || XP()?.netsOf(host.doc(), host.defs(), host.selection())[0] || host.highlight() || "";
  }
  function markerNow(host) {
    if (lastCtx?.marker) return lastCtx.marker;
    return globalThis.WaffleDRCView?.violations?.(host.currentId())?.[0] || null;
  }
  function highlightNet(host) {
    const n = netNow(host);
    const on = host.highlight() !== n; host.setHighlight(on ? n : "");
    const rest = XP().netsOf(host.doc(), host.defs(), host.selection()).filter(other => other !== n).join(", ");
    host.info(!on ? tx("Net highlight cleared.") : rest ? t("ctx.net_highlight_one", {net:n, rest}) : t("ctx.net_highlight", {net:n}));
  }
  function netProperties(host) {
    const n = netNow(host);
    const N = globalThis.WaffleNetsPanel;
    if (N?.reveal) N.reveal(n); else host.act("nets-panel");
  }
  async function drcFix(host) {
    const v = markerNow(host); if (!v) {host.info("Right-click a DRC marker to fix it."); return;}
    const current = canvasTarget(host);
    if (!fixes() && globalThis.WaffleLazy?.modules?.().includes("WaffleDRCFixesUI")) await WaffleLazy.need("WaffleDRCFixesUI");
    if (!current()) return;
    const F = fixes();
    if (!F) {host.info("No automatic fix for this violation. Explain shows the rule and the measured value."); return;}
    return F.fix(host, v);
  }
  async function drcExplain(host) {
    const v = markerNow(host); if (!v) {host.info("Right-click a DRC marker to explain it."); return;}
    const M = globalThis.WaffleDRCMarkers, d = M?.describe ? M.describe(v, host.units()) : {title:v.ruleName || v.type, measured:v.detail || "", objects:[], where:""};
    const S = globalThis.WaffleShell;
    if (!S?.dialog) {host.info(d.title + ": " + d.measured); return;}
    const current = canvasTarget(host);
    const K = await globalThis.WaffleLazy.need("WaffleUIKit"), el = NC().el;
    if (!current()) return;
    // The facts as rows: what was measured, then the objects and the place when the marker has them.
    const facts = el("div");
    // describe() starts the measurement with "Measured", which the caption already says.
    facts.append(K.propRow("Measured", (d.measured || "").replace(/^Measured /, "") || "No measurement recorded."));
    if (d.objects?.length) facts.append(K.propRow("Objects", d.objects.join(", ")));
    if (d.where) facts.append(K.propRow("Where", d.where.replace(/^at /, "")));
    // describe() titles a marker "<rule name> · <rule kind>"; the dialog names the violation, then the rule when it has its own name.
    const [name, kind = name] = d.title.split(" · ");
    S.dialog({title:kind + " violation" + (name === kind ? "" : " · " + name), labelWidth:120, body:[facts, ...(d.detail ? [el("p", d.detail)] : []),
      el("p", "The rule comes from Design › Rules. Fix applies a suggested change when one exists. Ignore until next check hides this marker.")],
    actions:[{label:"Rules…", role:"utility", run:() => {if (current()) host.act("rules");}}, {label:"Close", role:"primary"}]});
  }
  function drcIgnore(host) {
    const v = markerNow(host), list = globalThis.WaffleDRCView?.violations?.(host.currentId());
    const i = list ? list.indexOf(v) : -1;
    if (i < 0) {host.info("Right-click a DRC marker to ignore it."); return;}
    list.splice(i, 1); lastCtx = null; host.invalidate();
    host.info("Marker hidden until the next design rule check.");
  }
  // Waive…: a persistent waiver (drc-waivers.js, lazy) with an optional note.
  async function drcWaive(host) {
    const v = markerNow(host), list = globalThis.WaffleDRCView?.violations?.(host.currentId()) || [];
    if (!v || !list.includes(v)) {host.info("Right-click a DRC marker to waive it."); return;}
    if (!waivable(v)) {host.info("This violation names no object, so it cannot be waived. Ignore until next check hides it for this session."); return;}
    const current = canvasTarget(host);
    if (!globalThis.WaffleDRCWaivers && globalThis.WaffleLazy?.modules?.().includes("WaffleDRCWaivers")) await WaffleLazy.need("WaffleDRCWaivers");
    if (!current()) return;
    const W = globalThis.WaffleDRCWaivers;
    if (!W) {host.info("Waivers are unavailable in this build."); return;}
    lastCtx = null;
    W.waiveDialog(host, v, () => globalThis.WaffleDRCView?.refresh?.(), list);
  }
  function attach(host) {
    host.registerAction("drc-waive", () => drcWaive(host));
    host.registerAction("highlight-net", () => highlightNet(host));
    host.registerAction("net-properties", () => netProperties(host));
    host.registerAction("drc-fix", () => drcFix(host));
    host.registerAction("drc-explain", () => drcExplain(host));
    host.registerAction("drc-ignore", () => drcIgnore(host));
    host.registerAction("close-project", () => closeProject(host));
    host.registerAction("add-existing", () => addExisting(host));
    host.registerAction("project-connection-scope", async () => {
      const current = G.WaffleProjectSession.capture(host);
      await G.WaffleLazy.need(["WaffleProjectConnections", "WaffleRules"]);
      if (current()) return G.WaffleProjectConnections.open(host);
    });
    host.registerAction("reveal-project", () => revealProject(host));
    host.on?.("document", () => {lastCtx = null;});
    host.on?.("replace", () => {lastCtx = null;});
    host.on?.("selection", () => {if (lastCtx && !root) lastCtx = null;});
  }
  // The browser's editing menu also contains page navigation or inspection commands.
  // Snapshot the user's selection before focusing the menu. Let the editing engine
  // perform text mutations so input events and the field's native undo stack survive.
  // pointer: a right-click opened the menu at [x, y]; a keyboard menu hangs from the field.
  function editing(target, field, x, y, pointer = false) {
    const host = globalThis.WaffleNavHost, doc = target.ownerDocument;
    const selection = doc.getSelection(), range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    const input = field && (field.tagName === "INPUT" || field.tagName === "TEXTAREA");
    const start = input ? field.selectionStart : null, end = input ? field.selectionEnd : null;
    const text = start != null ? field.value.slice(start, end) : selection?.toString() || "";
    const writable = !!field && !field.readOnly && !field.disabled;
    const readable = !!text && field?.type !== "password";
    function restore() {
      field?.focus({preventScroll:true});
      if (start != null) field.setSelectionRange(start, end);
      else if (range) { selection.removeAllRanges(); selection.addRange(range); }
    }
    const shortcut = name => host?.info("Use " + (NC().isMac() ? "⌘" : "Ctrl+") + name + " to use the system clipboard.");
    async function transfer(op) {
      restore();
      try { if (doc.execCommand(op)) return; } catch { /* Try the system clipboard. */ }
      const unchanged = () => field?.isConnected && doc.activeElement === field &&
        (!input || (field.selectionStart === start && field.selectionEnd === end && field.value.slice(start, end) === text));
      const clipboard = winOf(doc)?.navigator?.clipboard || globalThis.navigator?.clipboard;
      try {
        if (op === "paste") {
          const value = await clipboard.readText();
          if (unchanged()) doc.execCommand("insertText", false, value);
        } else {
          await clipboard.writeText(text);
          if (op === "cut" && unchanged()) doc.execCommand("delete");
        }
      } catch { shortcut({copy:"C", cut:"X", paste:"V"}[op]); }
    }
    const list = [];
    const add = (label, enabled, run) => list.push({label:tx(label), enabled, run});
    if (writable) add("Cut", readable, () => transfer("cut"));
    add("Copy", readable, () => transfer("copy"));
    if (writable) add("Paste", true, () => transfer("paste"));
    if (field) add("Select all", true, () => {
      restore(); if (input) field.select(); else doc.execCommand("selectAll");
    });
    popup({host}, list, tx("Text"), x, y, target, true, false, pointer);
  }
  // A caller's entry for dropdown() and the exported popup(): a command object is enabled unless it says
  // enabled:false (as callers that normalised it themselves did); a button runs its click.
  const command = entry => isEl(entry) ? {label:entry.textContent, title:entry.getAttribute("data-tooltip") || entry.title || undefined, enabled:!entry.disabled, run:() => entry.click()}
    : !entry || typeof entry !== "object" ? entry // the "-" separator: a string, whose legacy String.prototype.sub is truthy
    : entry.sub ? {...entry, items:entry.items.map(command)} : {...entry, enabled:entry.enabled ?? true};
  // heading names a menu whose button is named by its value. A menu above a button in a bar (the status bar's
  // inset pills) clears the bar's top edge by the gap a bar's menu keeps.
  const MENU_GAP = 2; // var(--s-2), as the Grid menu (style.css #status-grid-menu)
  function dropdown(trigger, entries, {host = globalThis.WaffleNavHost, above = false, heading} = {}) {
    if (hangs(trigger)) {close(); return;}
    const box = trigger.getBoundingClientRect(), label = heading || trigger.getAttribute("aria-label") || trigger.textContent.trim();
    const commands = entries.map(command), bar = above && trigger.closest("footer");
    const y = !above ? box.bottom : bar ? Math.min(box.top, bar.getBoundingClientRect().top - MENU_GAP) : box.top;
    popup({host, doc:host?.doc?.()}, commands, label, box.left, y, trigger, true, above);
    hang(trigger);
  }
  function statusItems(statusMore) {
    const bar = statusMore.closest(".statusbar"), items = [];
    for (const control of bar.querySelectorAll(":is(.status-sync,.hv-status,.variant-switch,.revision-chip):not([hidden],[data-sb-hidden])")) {
      if (control.matches(".variant-switch")) {
        const select = control.querySelector("select");
        items.push({sub:"Assembly variant", items:[...select.options].filter(option => !option.disabled).map(option => ({
          label:option.textContent, enabled:!select.disabled, checked:option.value === "@manage" ? null : option.selected, radio:true,
          run:() => {
            if (option.parentElement !== select) return;
            select.value = option.value;
            select.dispatchEvent(new Event("change", {bubbles:true}));
          }
        }))});
      } else {
        const label = control.textContent.trim();
        if (!label) continue;
        items.push({label, enabled:!control.disabled, run:() => {
          if (control.isConnected && !control.hidden) control.click();
        }});
      }
    }
    return items;
  }
  // The zoom level's menu: presets (off in 3D, which has no absolute zoom) and the View menu's commands, by its labels.
  function zoomItems() {
    const h = globalThis.WaffleNavHost, pct = h?.zoomPercent?.(), [fit, fitAction] = WaffleKeymap.documentFitEntry();
    const preset = (n, label = n + "%") => ({label:tx(label), checked:pct != null && Math.round(pct) === n, radio:true, enabled:pct != null, run:() => h.setZoomPercent(n)});
    return [
      preset(50), preset(100, "100% (Actual size)"), preset(200), preset(400), preset(800),
      "-",
      {label:tx(fit), action:fitAction},
      {label:tx("Fit all objects"), action:"fit-objects"},
      {label:tx("Zoom to selected object"), action:"camera-zoom-selection", enabled:!h?.refusal?.("camera-zoom-selection")}
    ];
  }
  NC()?.ready?.(attach);

  // A panel's own context menu at [x, y], headed `heading`; focus returns to `focus` when it closes.
  // Entries as for dropdown() (docs/ui-library.md › Menus). opts.pointer: a right-click or touch hold
  // opened it there, so it takes POINTER_INSET; a keyboard menu passes the element's corner and no pointer.
  const contextPopup = (ctx, entries, heading, x, y, focus, {pointer = false, above = false} = {}) =>
    popup(ctx, entries.map(command), heading, x, y, focus, false, above, pointer);
  return Object.freeze({open, explorer, projectActions, closeProject, editing, dropdown, popup:contextPopup, statusItems, zoomItems, close, isOpen:() => !!root, table, labels, context, runRow, net:menuNet, TYPES, attach, fitMenu, keepFitted});
})();
