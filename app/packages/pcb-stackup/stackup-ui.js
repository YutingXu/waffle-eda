"use strict";
// Layer Stack Manager dialog (Design › Layer stack manager…, and Import stackup with ctx.importStackup): the Stackup,
// Via types, Impedance and Board regions tabs. The model lives in stackup.js (WaffleStackup); this module is the UI.
//   open(ctx)   ctx.doc, project, defs, edit, info; ctx.tab picks the first tab -> the dialog
if (!globalThis.WaffleStackup && typeof require === "function") (0, require)("./stackup.js");
if (!globalThis.WaffleRigidFlex && typeof require === "function") (0, require)("./rigid-flex.js");
globalThis.WaffleStackupUI = (() => {
  const {VERSION, OZ, PRESETS, MAX_COPPER, DIELECTRICS, INSULATING, SOLVER_QUALITIES, SOLVER_POLICY, LEGACY_POLICY, isCopper, hasDkType, hasDfType, round, sum, keyAt, weight, copperIndex, blank, preset, normalize, problems,
    get, total, copperOf, drillPairs, backdrillPairs, usage, describe, plan, apply, substacks, flexLayers,
    r4, policyLimits, fabLimits, fieldSignature, profileGeom, profileGeomOpts, compareKey, packFieldResult, resolveProfileLayer, unreadable, flexCopper} = globalThis.WaffleStackup;

  // ---- Layer Stack Manager dialog ----
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  const button = (text, act, cls, title, opts) => globalThis.WaffleUI.nativeButton(text, act, cls, title, title ? {ariaLabel: title, ...opts} : opts);
  function option(select, value, label, selected) {
    const o = el("option", label ?? value); o.value = value;
    if (selected) o.selected = true;
    select.append(o);
    return o;
  }
  const SIDE_MIN = 260, SIDE_MAX = 440, SIDE_DEFAULT = 272, SIDE_KEY = "atrium-stk-side-w";
  function loadSideW() {
    try { const v = Number(globalThis.localStorage?.getItem(SIDE_KEY)); return Number.isFinite(v) && v >= SIDE_MIN && v <= SIDE_MAX ? v : SIDE_DEFAULT; } catch { return SIDE_DEFAULT; }
  }
  function saveSideW(w) { try { globalThis.localStorage?.setItem(SIDE_KEY, String(Math.round(w))); } catch {} }
  const SWATCH_COLORS = {
    Signal: "#c8873a", Plane: "#9a6526", Prepreg: "#7c9463", Core: "#566e42", Dielectric: "#566e42",
    "Solder Mask": "#2d6a3e", Overlay: "#c2c7ce", "Surface Finish": "#8798ad",
    Coverlay: "#cc8e2e", Adhesive: "#c6a868", Stiffener: "#6f7782"
  };
  const swatchFor = l => l.type === "Dielectric" ? (l.material?.toLowerCase().includes("polyimide") ? "#c88f32" : SWATCH_COLORS[l.dielectric] || SWATCH_COLORS.Dielectric) : (SWATCH_COLORS[l.type] || "#888");
  const shortKey = k => k === "Top" ? "Top" : k === "Bottom" ? "Bot" : k?.replace(/^Inner\s+/, "In") || "";
  function isSymmetric(layers) {
    const core = layers.filter(l => l.type !== "Overlay" && l.type !== "Surface Finish" && l.type !== "Stiffener");
    if (core.length < 2) return true;
    for (let i = 0, j = core.length - 1; i < j; i++, j--) {
      const a = core[i], b = core[j];
      if (isCopper(a) !== isCopper(b)) return false;
      if (!isCopper(a) && a.type !== b.type) return false;
      if (a.type === "Dielectric" && a.dielectric !== b.dielectric) return false;
      if (Math.abs((Number(a.thickness) || 0) - (Number(b.thickness) || 0)) > 0.0025) return false;
    }
    return true;
  }
  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") {ctx.info?.("Open a board layout to edit its layer stack."); return;}
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    const A = globalThis.Waffle, units = A?.units, project = ctx.project, defs = ctx.defs;
    const unit = units ? units.normal(project?.units) : "mm";
    const show = mm => units ? String(units.value(mm, unit, unit === "mil" ? 3 : 5)) : String(round(mm, 5));
    const showShort = mm => {
      if (mm == null || !Number.isFinite(Number(mm))) return "—";
      const v = units ? units.value(mm, unit, unit === "mil" ? 2 : 3) : round(mm, 3);
      return Number(v).toFixed(unit === "mil" ? 1 : 3) + " " + unit;
    };
    // A width the app worked out, short enough for its field.
    const showAuto = mm => units ? String(units.value(mm, unit, unit === "mil" ? 1 : 3)) : String(round(mm, 3));
    const parse = text => units ? units.parse(text, unit) : Number(text);
    const both = mm => units ? units.format(mm, "mm", 3) + " (" + units.format(mm, "mil", 1) + ")" : round(mm, 3) + " mm";
    const start = get(doc, defs);
    let uid = 0;
    let rows = start.layers.map(l => ({uid:++uid, layer:{...l}, orig:isCopper(l) ? l.key : null}));
    const byKey = key => rows.find(r => r.orig === key);
    let pairs = (start.drillPairs || []).map(p => ({a:byKey(p.from), b:byKey(p.to)})).filter(p => p.a && p.b);
    let bdPairsState = (start.backdrillPairs || []).map(p => ({side:p.side, stop:byKey(p.toLayer), stubMax:p.stubMax ?? 0.2, oversize:p.oversize ?? 0.2, ...(p.diameter ? {diameter:p.diameter} : null)})).filter(p => p.stop);
    let moves = new Map(), selected = rows.find(r => isCopper(r.layer)) || rows[0], dirty = false, tab = "stackup";
    let stackSource = start.source || null, pendingRuleLayers = undefined;
    let editingCell = null; // {uid, field} when inline-editing a cell in the flat grid
    // Substacks: their copper rows point at the main-stack row they share (ref),
    // so they follow it when the main stack is reordered or renumbered.
    const mainInfo = {...start.main, name:start.main?.name || "", flex:!!start.main?.flex};
    let subs = (start.substacks || []).map(s => ({...s, id:s.id, name:s.name, flex:!!s.flex,
      rows:s.layers.map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? byKey(l.key) : null})).filter(r => !isCopper(r.layer) || r.ref)}));
    let view = null;
    const cur = () => view ? view.rows : rows;
    // The board regions, bend lines and stiffeners, as WaffleRigidFlex leaves them on the draft board (flexEdit).
    const RF = globalThis.WaffleRigidFlex, flexOf = stack => JSON.parse(JSON.stringify({regions:stack.regions || [], bends:stack.bends || [], stiffeners:stack.stiffeners || []}));
    let flex = flexOf(start), gone = RF.regionsResolved(doc, defs).coverage.gone;
    let customMaterials = JSON.parse(JSON.stringify(start.materials || []));
    const refRow = k => k ? byKey(k) || null : null;
    let profiles = (start.impedanceProfiles || []).map(p => ({...JSON.parse(JSON.stringify(p)),
      layers:new Map(Object.entries(p.layers).map(([k, e]) => [byKey(k), {...e, ...(e.reference ? {reference:e.reference.map(refRow)} : {})}]).filter(([r]) => r))}));
    let profile = profiles[0] || null, profileRow = null;
    const usageCache = new Map();
    const usageOf = key => {if (!usageCache.has(key)) usageCache.set(key, usage(doc, defs, key)); return usageCache.get(key);};
    // Objects that will land on a row: its own plus any moved onto it.
    const objectsOn = row => (row.orig ? usageOf(row.orig).total : 0) + [...moves].filter(([, r]) => r === row).reduce((s, [k]) => s + usageOf(k).total, 0);
    const copperRows = () => rows.filter(r => isCopper(r.layer));
    const keyOfRow = row => {const cu = copperRows(), i = cu.indexOf(row); return i < 0 ? null : keyAt(i, cu.length);};
    const rowLayer = row => row.ref ? {...row.ref.layer, key:keyOfRow(row.ref)} : row.layer;
    const curLayers = () => cur().map(rowLayer);
    const setManualMaterial = (layer, name) => {
      layer.material = name;
      delete layer.materialId;
      if (layer.type === "Surface Finish") {delete layer.rfLossFactor; delete layer.conductivity;}
    };

    // The edited stack-up as a stored record (keys as they will be saved).
    function extras() {
      const out = {}, live = r => r && rows.includes(r) ? keyOfRow(r) : null;
      if (mainInfo.name || mainInfo.flex) out.main = {...mainInfo, name:mainInfo.name || "Main"};
      if (subs.length) out.substacks = subs.map(({rows:own, ...s}) => ({...s,
        layers:own.filter(r => !r.ref || rows.includes(r.ref)).map(r => r.ref
          ? {type:r.ref.layer.type, name:r.ref.layer.name, material:"Copper", thickness:r.ref.layer.thickness, key:live(r.ref),
            ...(r.ref.layer.foil ? {foil:r.ref.layer.foil} : null), ...(r.ref.layer.roughness ? {roughness:r.ref.layer.roughness} : null)}
          : {...r.layer})}));
      if (customMaterials.length) out.materials = customMaterials;
      for (const [k, list] of Object.entries(flex)) if (list.length) out[k] = list;
      if (profiles.length) out.impedanceProfiles = profiles.map(p => {
        const layers = {};
        for (const [r, e] of p.layers) if (live(r)) {
          const copy = {...e, ...(e.reference ? {reference:e.reference.map(live)} : {})};
          if (p.solver !== "field-solver") delete copy.field;
          layers[live(r)] = copy;
        }
        return {...p, layers};
      });
      return JSON.parse(JSON.stringify(out));
    }
    const serializeBdPairs = (validRows = rows) => bdPairsState.filter(p => validRows.includes(p.stop)).map(p => ({side:p.side, toLayer:keyOfRow(p.stop), stubMax:p.stubMax, oversize:p.oversize, ...(p.diameter ? {diameter:p.diameter} : null)}));
    const draft = () => normalize({version:VERSION, ...(stackSource ? {source:stackSource} : {}), layers:rows.map(r => ({...r.layer})), drillPairs:[],
      backdrillPairs:serializeBdPairs(rows), ...extras()});
    const draftDoc = () => ({...doc, items:[], notes:[], stackup:draft()});
    // Regions drawn on an earlier outline show, and are saved, as they lie on the present one; bend lines keep the
    // regions they follow it by.
    const keepRegions = () => {if (flex.regions.length || flex.bends.length) {const board = draftDoc(); RF.setRegions(board, RF.regions(board), defs); flex = flexOf(board.stackup);}};
    keepRegions();

    // The head: the board after the title, the Default stack and symmetry badges, Import… and the Presets menu.
    let d = null;
    const symBadge = K.badge("Symmetric", "success");
    const badges = [symBadge];
    if (start.derived) {const b = K.badge("Default stack", "accent"); b.title = "Default stack · not yet saved with this board"; badges.unshift(b);}
    const importBtn = button("Import…", () => importStackupFile(), "", "Import an Altium .stackup file", {ariaLabel:"Import…", size:"sm"});
    const presetsBtn = K.menuButton("Presets", () => view ? [1, 2].map(n => ({label:"Flex · " + n + " layer" + (n > 1 ? "s" : "") + " (" + sharedRows(n).map(keyOfRow).join(", ") + ")", run:() => useFlexPreset(n)}))
      : PRESETS.map(p => ({label:p.label, run:() => usePreset(p.id)})), {title:"Apply a preset stack"});
    const TABS = [["stackup", "Stackup"], ["vias", "Via types"], ["impedance", "Impedance"], ["regions", "Board regions"]];
    const panels = Object.fromEntries(TABS.map(([id]) => [id, el("div", null, "stk-panel stk-panel-" + id)]));
    // Each tab's commands sit on the dialog's toolbar band; the band shows the front tab's.
    const tools = {stackup:[], vias:[], impedance:[], regions:[]};
    const spacer = () => el("span", null, "ui-toolbar-spacer"), sep = () => el("span", null, "ui-toolbar-sep");
    // The footer status: a message when there is one, otherwise the stack's summary.
    let summaryText = "", summaryTone = null, messageText = "", messageTone = null;
    const statusLine = () => messageText ? K.statusLine(messageText, {tone:messageTone}) : K.statusLine(summaryText, {tone:summaryTone});
    function say(text, kind) {
      messageText = text || ""; messageTone = kind === "error" ? "danger" : null;
      if (!text) moveNotice?.remove();
      d?.update({status:statusLine()});
    }
    let moveNotice = null, importNotice = null;
    let solveEpoch = 0, solveDebounce = null, dialogClosed = false, fieldRun = null;
    function cancelFieldSolve() {solveEpoch++; clearTimeout(solveDebounce); solveDebounce = null; fieldRun = null;}
    function changed() {dirty = true; cancelFieldSolve(); paintSummary(); paintInspector();}

    // Active drill spans resolved to row indices in the current list.
    function resolvedSpans() {
      const cu = copperRows(), top = cu[0], bottom = cu.at(-1), fromRow = new Map(cu.filter(r => r.orig).map(r => [r.orig, r]));
      const out = [], seen = new Set();
      const push = (a, b) => {
        if (!a || !b || a === b) return;
        const [x, y] = rows.indexOf(a) <= rows.indexOf(b) ? [a, b] : [b, a];
        const id = x.uid + "|" + y.uid;
        if (seen.has(id)) return;
        seen.add(id);
        const ix = cu.indexOf(x) + 1, iy = cu.indexOf(y) + 1;
        const kind = x === top && y === bottom ? "through" : x === top || y === bottom ? "blind" : "buried";
        out.push({a:x, b:y, kind, label:(kind === "blind" && iy - ix === 1 ? "µ" : "") + ix + "–" + iy});
      };
      if (top && bottom) push(top, bottom);
      for (const p of pairs) push(p.a, p.b);
      for (const u of drillPairs(doc, defs)) {
        if (!u.used) continue;
        const target = k => fromRow.get(k) || moves.get(k);
        push(target(u.from), target(u.to));
      }
      return out;
    }

    // Stackup tab: split layout (Altium-style flat grid + via spans on left, interactive SVG cross-section + layer properties on right).
    const split = el("div", null, "ui-split stk-split");
    const mainPane = el("div", null, "stk-main");
    const splitter = el("div", null, "ui-splitter stk-splitter", {role:"separator", "aria-orientation":"vertical", "aria-label":"Resize inspector", tabindex:"0"});
    const sidePane = el("aside", null, "stk-side", {"aria-label":"Stackup preview and layer properties"});
    split.append(mainPane, splitter, sidePane);
    panels.stackup = split;

    let sideW = loadSideW();
    const setSideW = (w, persist) => {
      sideW = Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(w)));
      split.style.setProperty("--stk-side-w", sideW + "px");
      splitter.setAttribute("aria-valuenow", String(sideW));
      splitter.setAttribute("aria-valuemin", String(SIDE_MIN));
      splitter.setAttribute("aria-valuemax", String(SIDE_MAX));
      if (persist) saveSideW(sideW);
    };
    setSideW(sideW, false);
    splitter.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      const startX = e.clientX, startW = sideW;
      splitter.dataset.dragging = "";
      globalThis.WafflePointerDrag?.follow(splitter, e, {
        move: ev => setSideW(startW - (ev.clientX - startX), false),
        end: () => {delete splitter.dataset.dragging; saveSideW(sideW);}
      });
    });
    splitter.addEventListener("dblclick", () => setSideW(SIDE_DEFAULT, true));
    splitter.addEventListener("keydown", e => {
      const step = e.shiftKey ? 32 : 12;
      if (e.key === "ArrowLeft") {e.preventDefault(); setSideW(sideW + step, true);}
      else if (e.key === "ArrowRight") {e.preventDefault(); setSideW(sideW - step, true);}
      else if (e.key === "Home") {e.preventDefault(); setSideW(SIDE_MIN, true);}
      else if (e.key === "End") {e.preventDefault(); setSideW(SIDE_MAX, true);}
    });

    // Substack and layer commands (the toolbar band), and a substack's own name, flex and delete when there are substacks.
    const subSelect = K.select([], {label:"Substack"});
    const newFlexBtn = button("New flex…", () => newSub(), "", "Add a flex substack sharing the two copper layers in the middle of the stack", {variant:"quiet", size:"sm"});
    const addMenuItems = () => [
      {label:"Signal layer", run:() => insert(1, "Signal")},
      {label:"Plane layer", run:() => insert(1, "Plane")},
      "-",
      {label:"Dielectric · Prepreg", run:() => insert(1, "Prepreg")},
      {label:"Dielectric · Core", run:() => insert(1, "Core")},
      {label:"Dielectric · Polyimide", run:() => insert(1, "Polyimide")},
      "-",
      {label:"Solder mask", run:() => insert(1, "Solder Mask")},
      {label:"Overlay", run:() => insert(1, "Overlay")},
      {label:"Surface finish", run:() => insert(1, "Surface Finish")},
      "-",
      {label:"Coverlay", run:() => insert(1, "Coverlay")},
      {label:"Adhesive", run:() => insert(1, "Adhesive")},
      {label:"Stiffener", run:() => insert(1, "Stiffener")},
      "-",
      {label:"Insert signal above", run:() => insert(0, "Signal")},
      {label:"Insert dielectric above", run:() => insert(0, "Prepreg")}
    ];
    const addLayerBtn = K.menuButton("Add layer", addMenuItems, {title:"Add a layer to the stack"});
    const upBtn = button("Move up", () => shift(-1), "", "Move the selected layer up", {variant:"quiet", size:"sm"});
    const downBtn = button("Move down", () => shift(1), "", "Move the selected layer down", {variant:"quiet", size:"sm"});
    const delBtn = button("Delete", () => remove(selected), "", "Delete the selected layer", {variant:"quiet", size:"sm"});
    tools.stackup.push(K.toolbarField("Substack", subSelect), newFlexBtn, sep(), addLayerBtn, upBtn, downBtn, delBtn);

    const subName = K.field({label:"Substack name"});
    const flexRow = K.checkbox("Flex"), subFlex = flexRow.querySelector("input");
    subFlex.setAttribute("aria-label", "Flex substack");
    const delSub = button("Delete substack", () => deleteSub(), "", "Delete this substack; its regions return to the main stack", {variant:"danger", size:"sm"});
    const flexLayersBtn = button("Use flex layers", () => useFlexLayers(), "", "Replace the solder mask and dielectrics of the main stack with coverlay and polyimide", {size:"sm"});
    const subEditBar = K.toolbar([K.toolbarField("Name", subName), flexRow, flexLayersBtn, delSub], {label:"Substack properties"});
    subEditBar.classList.add("stk-subbar");

    subSelect.onchange = () => {view = subs.find(s => s.id === subSelect.value) || null; editingCell = null; selected = cur().find(r => isCopper(rowLayer(r))) || cur()[0]; paintSubBar(); paintRows();};
    subName.onchange = () => {const v = subName.value.trim().slice(0, 80); if (view) view.name = v || view.name; else mainInfo.name = v; changed(); paintSubBar();};
    subFlex.onchange = () => {(view || mainInfo).flex = subFlex.checked; changed(); paintSubBar();};
    const stackLabel = s => s.name + (s.flex && !/flex/i.test(s.name) ? " · flex" : "");
    function paintSubBar() {
      subSelect.replaceChildren();
      const mainName = mainInfo.name || (subs.length && !mainInfo.flex ? "Rigid" : "Main");
      option(subSelect, "main", mainInfo.flex ? stackLabel({name:mainName, flex:true}) : mainName + (/^main$/i.test(mainName) ? "" : " (main)"), !view);
      for (const s of subs) option(subSelect, s.id, stackLabel(s), view === s);
      subName.value = view ? view.name : mainName;
      subFlex.checked = view ? view.flex : mainInfo.flex;
      delSub.disabled = !view; delSub.hidden = !subs.length;
      flexLayersBtn.hidden = !!view || !mainInfo.flex;
    }
    // Coverlay for the main stack's solder mask and polyimide between its copper layers; copper, overlays, finishes
    // and stiffeners stay.
    function useFlexLayers() {
      const cu = copperRows(), kept = rows.filter(r => !["Solder Mask", "Coverlay"].includes(r.layer.type) && !INSULATING.has(r.layer.type));
      const made = flexLayers(cu.map(keyOfRow), curLayers()).filter(l => !isCopper(l)).map(l => ({uid:++uid, layer:{...l}, orig:null}));
      const body = r => isCopper(r.layer) || r.layer.type === "Surface Finish", a = kept.findIndex(body), b = kept.findLastIndex(body) + 1, core = made.splice(2, cu.length - 1);
      rows = [...kept.slice(0, a), ...made.slice(0, 2), ...kept.slice(a, b).flatMap(r => cu.indexOf(r) >= 0 && core.length ? [r, core.shift()] : [r]), ...made.slice(2), ...kept.slice(b)];
      editingCell = null; selected = cu[0]; changed(); paintRows(); say("The main stack uses coverlay and polyimide.", "");
    }
    // A flex build-up on the middle copper of the main stack, on n of its layers.
    const sharedRows = n => flexCopper(copperRows()).slice(0, n);
    const flexBuild = refs => flexLayers(refs.map(keyOfRow), refs.map(r => ({...r.layer, key:keyOfRow(r)}))).map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? refs.find(r => keyOfRow(r) === l.key) : null}));
    function newSub() {
      const refs = sharedRows(2), ids = new Set(["main", ...subs.map(s => s.id)]);
      let n = subs.length + 1; while (ids.has("flex-" + n)) n++;
      const s = {id:"flex-" + n, name:"Flex " + n, flex:true, rows:flexBuild(refs)};
      subs.push(s); view = s; editingCell = null; selected = s.rows.find(r => r.ref); changed(); paintSubBar(); paintRows();
      // The flex runs on through the rigid parts, so the main stack needs the same dielectric between these layers (design check flexBuild).
      const between = (list, own) => {const [i, j] = refs.map(r => list.findIndex(l => own(l) === r)); return Math.round(list.slice(i + 1, j).reduce((sum, l) => sum + l.layer.thickness, 0) * 1000);};
      const flexCore = between(s.rows, l => l.ref), mainCore = between(rows, l => l);
      say(s.name + " added on " + refs.map(r => r.layer.name).join(" and ") + ". " + (flexCore === mainCore ? "" : "It has " + flexCore + " µm between them and the main stack " + mainCore + " µm; make them equal. ") + (copperRows().length > 2 ? "" : "The rigid parts then have no copper of their own; for that, start from 4 layers. ") + (tab === "regions" ? "Choose it as a region's substack below." : "Assign it to a region on the Board regions tab."), "");
      if (tab === "regions") paintRegions();
    }
    function deleteSub() {
      if (!view) return;
      const gone = view;
      subs = subs.filter(s => s !== gone);
      for (const r of flex.regions) if (r.stack === gone.id) r.stack = "main";
      for (const p of profiles) if (p.stack === gone.id) delete p.stack;
      view = null; editingCell = null; selected = rows.find(r => isCopper(r.layer)) || rows[0]; changed(); paintSubBar(); paintRows();
      say(gone.name + " deleted. Its regions use the main stack.", "");
    }

    // The layer table, flush in its pane; the via-span graphic is its last column, one cell spanning every row.
    const wrap = el("div", null, "stk-table-wrap");
    const table = el("table", null, "ui-table stk-table", {"aria-label":"Layer stack, top to bottom", "data-flush":""});
    const thead = el("thead"), hr = el("tr"), rightCols = new Set(["#", "Weight", "Thickness", "Dk", "Df"]);
    const viaHead = el("th", "Via spans", "stk-via-head", {scope:"col"});
    for (const h of ["#", "Name", "Material", "Type", "Weight", "Thickness", "Dk", "Df"]) hr.append(el("th", h, rightCols.has(h) ? "is-number" : null, {scope:"col"}));
    hr.append(viaHead, el("th", null, null, {hidden:""})); // the drawing ends the row: no end inset after it
    thead.append(hr); const tbody = el("tbody"); table.append(thead, tbody);
    const viaCol = el("td", null, "stk-via-col", {role:"button", tabindex:"0", "aria-label":"Via spans — edit drill pairs on Via types", title:"Drill pairs — click to edit on Via types"});
    viaCol.onclick = () => select("vias");
    viaCol.onkeydown = e => {if (e.key === "Enter" || e.key === " ") {e.preventDefault(); select("vias");}};
    wrap.append(table);
    const note = el("p", null, "stk-note");
    mainPane.append(subEditBar, wrap, note);

    // The side: the cross-section and the selected layer's properties.
    const visMeta = el("span", "", "ui-split-meta");
    const visStage = el("div", null, "ui-cad-well stk-vis-stage");
    const propBadge = K.badge("", "accent");
    const propBody = el("div");
    sidePane.append(K.section("Cross-section", {actions:[visMeta]}, visStage), K.section("Layer properties", {actions:[propBadge]}, propBody));

    function cell(row, field, input) {input.dataset.uid = row.uid; input.dataset.field = field; return input;}
    function numberInput(row, field, value, label, onValue, opts = {}) {
      const cls = opts.inline ? "ui-field stk-inline-edit stk-r" : "ui-field stk-num";
      const attrs = {type:"text", inputmode:"decimal", "aria-label":label, spellcheck:"false", ...(opts.inline ? {"data-grid-editing":""} : {})};
      const input = cell(row, field, el("input", null, cls, attrs));
      input.value = value;
      if (field === "thickness") input.dataset.unit = unit; else input.dataset.numericUnit = field === "weight" ? "oz/ft²" : "";
      input.onchange = () => {
        const v = opts.parse ? opts.parse(input.value) : Number(input.value);
        if (!Number.isFinite(v) || v < (opts.min ?? 0) || v > (opts.max ?? 1e6) || (opts.positive && !(v > 0))) {
          say(label + ": enter " + (opts.hint || "a valid number") + ".", "error"); input.value = opts.text ? opts.text() : value; input.select(); return;
        }
        onValue(v); say(""); changed();
      };
      return input;
    }

    const svgNS = "http://www.w3.org/2000/svg";
    function svg(tag, attrs, text) {const n = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); if (text != null) n.textContent = text; return n;}

    // The via-span graphic in the table's last column: one cell spanning the rows, each span drawn from row to row.
    // It reads the rows' laid-out positions, so it draws again once the dialog is open while the table is not laid out.
    function paintViaColumn(retry = true) {
      viaCol.replaceChildren();
      const list = cur(), spans = view ? [] : resolvedSpans(), trs = [...tbody.children];
      viaHead.hidden = viaCol.hidden = !!view;
      if (view || !list.length) return;
      // After the rows themselves changed the table still shows the old ones: painting them (paintRows) draws this again.
      if (trs.length !== list.length || trs.some((tr, i) => tr.dataset.uid !== String(list[i].uid))) return;
      if (!trs[0]?.offsetHeight) {if (retry) setTimeout(() => {if (!dialogClosed && trs[0]?.isConnected) paintViaColumn(false);}); return;}
      const top = trs[0].offsetTop, mid = tr => tr.offsetTop - top + tr.offsetHeight / 2;
      // The drawing spans the rows less the cell's own hairline, so the cell adds nothing to the rows' heights.
      const PITCH = 30, colW = Math.max(52, spans.length * PITCH + 18), H = trs.at(-1).offsetTop - top + trs.at(-1).offsetHeight - 1;
      const startX = (colW - (spans.length - 1) * PITCH) / 2;
      const pic = svg("svg", {width:colW, height:H, viewBox:"0 0 " + colW + " " + H, class:"stk-via-svg", role:"img", "aria-label":spans.length + " via span" + (spans.length === 1 ? "" : "s")});
      spans.forEach((sp, sIdx) => {
        const iA = list.indexOf(sp.a), iB = list.indexOf(sp.b);
        if (iA < 0 || iB < 0) return;
        const x = startX + sIdx * PITCH, y1 = mid(trs[iA]), y2 = mid(trs[iB]);
        // Span label above top pad
        pic.append(svg("text", {x, y:Math.max(10, y1 - 8), "text-anchor":"middle", fill:"var(--muted)", "font-size":"9.5", "font-family":"var(--mono)"}, sp.label));
        // Outer copper barrel + inner drill bore
        pic.append(svg("rect", {x:x - 3, y:y1, width:6, height:Math.max(4, y2 - y1), fill:"#c8873a", rx:1}));
        pic.append(svg("rect", {x:x - 1.4, y:y1 + 1, width:2.8, height:Math.max(2, y2 - y1 - 2), fill:"#2b2116"}));
        // Top & bottom copper lands
        pic.append(svg("rect", {x:x - 6, y:y1 - 2.5, width:12, height:5, fill:"#d89640", stroke:"#7a4b16", "stroke-width":"0.6", rx:1}));
        pic.append(svg("rect", {x:x - 6, y:y2 - 2.5, width:12, height:5, fill:"#d89640", stroke:"#7a4b16", "stroke-width":"0.6", rx:1}));
      });
      viaCol.append(pic);
    }

    // Live interactive cross-section SVG for the active stack / substack.
    function paintCrossSection() {
      visStage.replaceChildren();
      const list = cur(), cu = copperRows(), layers = curLayers();
      const totalMm = sum(layers.filter(l => l.type !== "Stiffener").map(l => Number(l.thickness) || 0));
      visMeta.textContent = (units ? units.format(totalMm, "mm", 3) + " · " + units.format(totalMm, "mil", 0) : round(totalMm, 3) + " mm");
      if (!list.length) return;
      const W = 324, BX = 34, BW = 142, RX = BX + BW + 10, MIN_LABEL_GAP = 11;
      // Compute proportional visual heights with legible bounds so thin copper & mask stay crisp.
      const rawH = list.map(r => {
        const l = rowLayer(r);
        if (l.type === "Overlay" || l.type === "Surface Finish") return 5;
        if (l.type === "Solder Mask" || l.type === "Coverlay") return 9;
        if (isCopper(l)) return Math.max(12, Math.min(18, 10 + (l.thickness / OZ) * 3.5));
        if (l.type === "Adhesive") return 8;
        return Math.max(16, Math.min(54, 14 + Math.sqrt(Math.max(0.02, l.thickness)) * 34));
      });
      const targetBody = 178, sumRaw = sum(rawH), scale = sumRaw > targetBody ? targetBody / sumRaw : 1;
      const heights = rawH.map((h, i) => {
        const l = rowLayer(list[i]);
        const minH = l.type === "Overlay" || l.type === "Surface Finish" ? 4 : isCopper(l) ? 10 : l.type === "Solder Mask" || l.type === "Coverlay" ? 7 : 14;
        return Math.max(minH, Math.round(h * scale));
      });
      // Pool-Adjacent-Violators layout pass guarantees >= MIN_LABEL_GAP between adjacent right-hand labels.
      let rawY = 0;
      const rawYs = heights.map(h => {const r = {y:rawY, h, cy:rawY + h / 2}; rawY += h; return r;});
      const blocks = rawYs.map((r, i) => ({sum:r.cy - i * MIN_LABEL_GAP, count:1}));
      for (let i = 0; i < blocks.length - 1; ) {
        if (blocks[i].sum / blocks[i].count > blocks[i + 1].sum / blocks[i + 1].count) {
          blocks[i].sum += blocks[i + 1].sum; blocks[i].count += blocks[i + 1].count;
          blocks.splice(i + 1, 1); if (i > 0) i--;
        } else i++;
      }
      const rawLabelYs = [];
      for (const b of blocks) {
        const v = b.sum / b.count;
        for (let k = 0; k < b.count; k++) rawLabelYs.push(v + rawLabelYs.length * MIN_LABEL_GAP);
      }
      const padTop = Math.max(12, Math.ceil(10 - rawLabelYs[0]));
      const padBot = Math.max(12, Math.ceil(rawLabelYs.at(-1) - rawY + 10));
      const ys = rawYs.map(r => ({y:r.y + padTop, h:r.h, cy:r.cy + padTop}));
      const labelYs = rawLabelYs.map(v => v + padTop);
      const H = rawY + padTop + padBot;
      const pic = svg("svg", {viewBox:"0 0 " + W + " " + H, class:"stk-stack-svg", role:"img", "aria-label":"Interactive layer stack cross-section"});
      const defsNode = svg("defs");
      // Subtle prepreg diagonal hatch & core crosshatch patterns
      const ppPat = svg("pattern", {id:"stk-pat-pp", width:6, height:6, patternUnits:"userSpaceOnUse", patternTransform:"rotate(45)"});
      ppPat.append(svg("rect", {width:6, height:6, fill:"#8fa675"}), svg("line", {x1:0, y1:0, x2:0, y2:6, stroke:"#738a5b", "stroke-width":"1.5"}));
      const corePat = svg("pattern", {id:"stk-pat-core", width:8, height:8, patternUnits:"userSpaceOnUse"});
      corePat.append(svg("rect", {width:8, height:8, fill:"#5c7348"}), svg("path", {d:"M0 4h8M4 0v8", stroke:"#4c613b", "stroke-width":"0.8"}));
      const flexPat = svg("pattern", {id:"stk-pat-flex", width:8, height:8, patternUnits:"userSpaceOnUse", patternTransform:"rotate(45)"});
      flexPat.append(svg("rect", {width:8, height:8, fill:"#c98e30"}), svg("line", {x1:0, y1:0, x2:0, y2:8, stroke:"#b37a22", "stroke-width":"1.2"}));
      defsNode.append(ppPat, corePat, flexPat);
      pic.append(defsNode);

      const dielFill = l => (l.material || "").toLowerCase().includes("polyimide") ? "url(#stk-pat-flex)" : l.dielectric === "Prepreg" ? "url(#stk-pat-pp)" : "url(#stk-pat-core)";
      const spans = view ? [] : resolvedSpans();

      // Left dimension bracket for total board thickness
      const dimX = 18, topY = ys[0].y, botY = ys.at(-1).y + ys.at(-1).h;
      pic.append(
        svg("line", {x1:dimX, x2:dimX, y1:topY + 2, y2:botY - 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("line", {x1:dimX - 3, x2:dimX + 3, y1:topY + 2, y2:topY + 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("line", {x1:dimX - 3, x2:dimX + 3, y1:botY - 2, y2:botY - 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("text", {x:dimX - 4, y:(topY + botY) / 2, "text-anchor":"middle", fill:"var(--muted)", "font-size":"9", "font-family":"var(--mono)",
          transform:"rotate(-90 " + (dimX - 4) + " " + ((topY + botY) / 2) + ")"}, round(totalMm, 2).toFixed(2) + " mm")
      );

      // Draw each layer band (clickable to select the layer!)
      list.forEach((row, i) => {
        const l = rowLayer(row), {y:ly, h:lh, cy} = ys[i], labelY = labelYs[i], isSel = row === selected;
        const g = svg("g", {class:"stk-svg-band", tabindex:"0", role:"button", "aria-pressed":String(isSel), "aria-label":"Select " + l.name});
        g.onclick = () => selectRow(row);
        g.onkeydown = e => {if (e.key === "Enter" || e.key === " ") {e.preventDefault(); selectRow(row);}};

        if (l.type === "Overlay") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"transparent"}));
          for (const ox of [BX + 14, BX + 56, BX + 102]) g.append(svg("rect", {x:ox, y:ly + 1, width:16, height:Math.max(2, lh - 2), fill:"var(--ink)", "fill-opacity":"0.35", stroke:"var(--line-strong)", "stroke-width":"0.5", rx:0.5}));
        } else if (l.type === "Solder Mask") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#2d6a3e"}));
        } else if (l.type === "Coverlay") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#b87d24"}));
        } else if (l.type === "Surface Finish") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#8fa1b5"}));
        } else if (l.type === "Adhesive") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#c6a868"}));
        } else if (l.type === "Stiffener") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#6f7782"}));
        } else if (l.type === "Dielectric") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:dielFill(l)}));
          if (lh >= 22) {
            const label = (l.material || l.dielectric || "Core") + (l.dk ? " · Dk " + round(l.dk, 2) : "");
            g.append(svg("text", {x:BX + BW / 2, y:cy + 3, "text-anchor":"middle", fill:"#eef3ea", "font-size":"8.5", "font-weight":"500"}, label));
          }
        } else if (l.type === "Signal") {
          // Subtle dielectric/mask backdrop + etched copper trace segments
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"var(--soft)"}));
          const segs = [[8, 20], [34, 16], [56, 24], [86, 18], [110, 24]];
          for (const [sx, sw] of segs) g.append(svg("rect", {x:BX + sx, y:ly + 1, width:sw, height:Math.max(4, lh - 2), fill:"#d6923c", stroke:"#855217", "stroke-width":"0.7", rx:0.8}));
        } else if (l.type === "Plane") {
          g.append(svg("rect", {x:BX, y:ly + 0.5, width:BW, height:Math.max(4, lh - 1), fill:"#b8732a", stroke:"#7a4b16", "stroke-width":"0.6"}));
        }

        // Right-hand callout label + subtle leader tick when vertically displaced
        const copperN = cu.indexOf(row.ref || row);
        let rightTxt = "";
        if (copperN >= 0) rightTxt = "L" + (copperN + 1) + " " + shortKey(keyAt(copperN, cu.length)) + " · " + (l.type === "Plane" ? "Plane" : weight(l.thickness) + " oz");
        else if (l.type === "Dielectric") rightTxt = (l.dielectric === "Prepreg" ? "PP" : "Core") + " · " + round(l.thickness, 2).toFixed(2) + " mm";
        else if (l.type === "Solder Mask" || l.type === "Coverlay") rightTxt = (l.type === "Coverlay" ? "Coverlay" : "Mask") + " · " + Math.round(l.thickness * 1000) + " µm";
        else rightTxt = l.name;
        const shownTxt = rightTxt.length > 26 ? rightTxt.slice(0, 25) + "…" : rightTxt;
        if (Math.abs(labelY - cy) > 0.5) {
          g.append(svg("line", {x1:BX + BW + 1, y1:cy, x2:RX - 3, y2:labelY, stroke:isSel ? "var(--accent)" : "var(--line-strong)", "stroke-width":"0.75"}));
        }
        g.append(svg("text", {x:RX, y:labelY + 3, fill:isSel ? "var(--accent-text)" : "var(--muted)", "font-size":copperN >= 0 ? "9" : "8.5", "font-weight":isSel || copperN >= 0 ? "600" : "400"}, shownTxt));

        if (isSel) {
          g.append(svg("rect", {x:BX - 3, y:ly - 1, width:BW + 6, height:lh + 2, fill:"var(--accent)", "fill-opacity":"0.14", stroke:"var(--accent)", "stroke-width":"1.4", rx:2}));
        }
        g.append(svg("rect", {class:"stk-svg-focus", x:BX - 3, y:ly - 1, width:BW + 6, height:lh + 2, rx:2}));
        pic.append(g);
      });

      // Overlay plated via barrels inside the cross-section
      spans.slice(0, 3).forEach((sp, idx) => {
        const iA = list.indexOf(sp.a), iB = list.indexOf(sp.b);
        if (iA < 0 || iB < 0) return;
        const vx = idx === 0 ? BX + 15 : BX + BW - 16 - (idx - 1) * 18;
        const y1 = ys[iA].y + 1, y2 = ys[iB].y + ys[iB].h - 1;
        // Anti-pad clearance cutouts on internal planes match adjacent dielectric
        for (let k = iA + 1; k < iB; k++) {
          if (rowLayer(list[k]).type === "Plane") {
            const adj = [list[k - 1], list[k + 1]].map(x => x && rowLayer(x)).find(x => x?.type === "Dielectric");
            pic.append(svg("rect", {x:vx - 7, y:ys[k].y, width:14, height:ys[k].h, fill:adj ? dielFill(adj) : "var(--surface)"}));
          }
        }
        pic.append(
          svg("rect", {x:vx - 4, y:y1, width:8, height:Math.max(4, y2 - y1), fill:"#d6923c", stroke:"#7a4b16", "stroke-width":"0.6"}),
          svg("rect", {x:vx - 1.8, y:y1, width:3.6, height:Math.max(4, y2 - y1), fill:"var(--surface)"}),
          svg("rect", {x:vx - 7, y:y1 - 1, width:14, height:4, fill:"#e2a14c", stroke:"#7a4b16", "stroke-width":"0.6", rx:0.5}),
          svg("rect", {x:vx - 7, y:y2 - 3, width:14, height:4, fill:"#e2a14c", stroke:"#7a4b16", "stroke-width":"0.6", rx:0.5})
        );
      });

      visStage.append(pic);
    }

    // The selected layer's properties: one field per row, units inside, in step with the table.
    function paintLayerProps() {
      propBody.replaceChildren();
      if (!selected) {propBadge.textContent = "None"; propBody.append(el("p", "Select a layer in the stack to edit its properties.", "stk-note")); return;}
      const row = selected, l = rowLayer(row), shared = !!row.ref, cu = copperRows();
      const copperN = cu.indexOf(shared ? row.ref : row);
      propBadge.textContent = copperN >= 0 ? "L" + (copperN + 1) + " · " + keyAt(copperN, cu.length) : l.type;
      const addProp = (label, control) => propBody.append(K.propRow(label, control));
      // A number in a field with its unit inside; label is its accessible name. Returns the input; the row is added.
      const measure = (caption, label, value, unitText, onChange, o = {}) => {
        const box = K.field({value, unit:unitText, label, placeholder:o.placeholder}), input = box.querySelector?.("input") || box;
        input.inputMode = "decimal"; input.spellcheck = false;
        if (o.unit) input.dataset.unit = o.unit;
        if (o.numericUnit) input.dataset.numericUnit = o.numericUnit;
        input.onchange = () => onChange(input);
        addProp(caption, box);
        return input;
      };
      const pick = (label, entries, value) => {const s = el("select", null, "ui-field", {"aria-label":label}); for (const [v, t] of entries) option(s, v, t, value === v); return s;};
      // Name
      if (shared) addProp("Name", l.name + " (shared)");
      else {
        const nameIn = K.field({value:l.name, label:"Selected layer name"});
        nameIn.spellcheck = false;
        nameIn.onchange = () => {row.layer.name = nameIn.value.trim() || row.layer.type; nameIn.value = row.layer.name; changed(); paintRows();};
        addProp("Name", nameIn);
      }
      // Type
      if (shared) {
        const used = new Set(view.rows.map(r => r.ref).filter(Boolean));
        const s = pick("Shared main-stack copper layer", cu.filter(r => r === row.ref || !used.has(r)).map(r => [String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")"]), String(row.ref.uid));
        s.onchange = () => {row.ref = cu.find(r => String(r.uid) === s.value) || row.ref; changed(); paintRows();};
        addProp("Shares", s);
      } else if (isCopper(l) || l.type === "Dielectric") {
        const s = pick("Selected layer type", (isCopper(l) ? ["Signal", "Plane"] : DIELECTRICS).map(v => [v, v]), isCopper(l) ? l.type : l.dielectric);
        s.onchange = () => {if (isCopper(l)) row.layer.type = s.value; else row.layer.dielectric = s.value; changed(); paintRows();};
        addProp("Type", s);
      } else addProp("Type", l.type);
      // Material and its library preset
      const ML = WaffleStackupMaterials;
      if (shared) addProp("Material", "Copper");
      else if (l.type !== "Overlay") {
        const matList = l.type === "Dielectric" || l.type === "Adhesive" ? ML.list("laminate", customMaterials)
          : l.type === "Coverlay" ? [...ML.list("laminate", customMaterials), ...ML.list("mask", customMaterials).filter(m => /coverlay/i.test(m.id + " " + m.name))]
          : l.type === "Solder Mask" ? ML.list("mask", customMaterials)
          : l.type === "Surface Finish" ? ML.list("finish", customMaterials) : null;
        if (matList) {
          const libSel = pick("Material library preset", [["", "Custom or manual"], ...matList.map(item => [item.id, item.name + (item.dk ? " · Dk " + item.dk + (item.df != null ? " / Df " + item.df : "") : (item.thickness ? " · " + showShort(item.thickness) : ""))])], l.materialId || "");
          libSel.onchange = () => {
            if (!libSel.value) {setManualMaterial(row.layer, row.layer.material); changed(); paintRows(); return;}
            ML.applyToLayer(row.layer, libSel.value, {custom:customMaterials, applyThickness:l.type === "Surface Finish" || l.type === "Solder Mask"});
            changed(); paintRows();
          };
          addProp("Library", libSel);
        }
        const matIn = K.field({value:l.material || "", label:"Selected layer material"});
        matIn.spellcheck = false;
        matIn.onchange = () => {setManualMaterial(row.layer, matIn.value.trim()); changed(); paintRows();};
        addProp("Material", matIn);
      }
      // Dielectric glass weave style and resin content
      if (!shared && l.type === "Dielectric") {
        const gSel = pick("Glass weave style", [["", "None"], ...ML.list("glass", customMaterials).map(g => [g.id, g.name + " (" + g.resinPct + "%)"])], l.glassStyle || "");
        gSel.onchange = () => {
          if (!gSel.value) {delete row.layer.glassStyle; delete row.layer.resinPct; changed(); paintRows(); return;}
          const lam = ML.find(row.layer.materialId || row.layer.material, "laminate", customMaterials) || {dk:row.layer.dk || 4.2, df:row.layer.df ?? 0.02};
          const adj = ML.glassAdjusted(lam, gSel.value, undefined, customMaterials);
          row.layer.glassStyle = gSel.value;
          row.layer.resinPct = adj.resinPct;
          row.layer.dk = adj.dk;
          row.layer.df = adj.df;
          changed(); paintRows();
        };
        addProp("Glass weave", gSel);
        measure("Resin content", "Resin content percent", l.resinPct != null ? String(l.resinPct) : "", "% RC", rcIn => {
          if (!rcIn.value.trim()) {delete row.layer.resinPct; changed(); paintRows(); return;}
          const v = Number(rcIn.value);
          if (!Number.isFinite(v) || v < 10 || v > 95) {say("Resin content: enter a percentage from 10 to 95.", "error"); rcIn.value = row.layer.resinPct ?? ""; return;}
          row.layer.resinPct = round(v, 1);
          if (row.layer.glassStyle) {
            const lam = ML.find(row.layer.materialId || row.layer.material, "laminate", customMaterials) || {dk:row.layer.dk || 4.2, df:row.layer.df ?? 0.02};
            const adj = ML.glassAdjusted(lam, row.layer.glassStyle, v, customMaterials);
            row.layer.dk = adj.dk; row.layer.df = adj.df;
          }
          say(""); changed(); paintRows();
        });
      }
      // Copper foil grade and surface roughness
      if (!shared && isCopper(l)) {
        const foils = ML.list("foil", customMaterials).map(f => [f.id, f.name + (f.rq != null ? " (Rq " + f.rq + " µm)" : f.hurayRadius != null ? " (a " + f.hurayRadius + " µm" + (f.sr != null ? ", SR " + f.sr : "") + ")" : "")]);
        const foilSel = pick("Copper foil grade", [["", "Default (smooth)"], ...(!l.foil && l.roughness ? [["__custom__", "Custom or manual"]] : []), ...foils], l.foil || (l.roughness ? "__custom__" : ""));
        foilSel.onchange = () => {
          if (foilSel.value === "__custom__") return;
          if (!foilSel.value) {delete row.layer.foil; delete row.layer.roughness; changed(); paintRows(); return;}
          ML.applyToLayer(row.layer, foilSel.value, {custom:customMaterials});
          changed(); paintRows();
        };
        addProp("Copper foil", foilSel);
        const rMod = pick("Copper roughness model", [["hammerstad", "Hammerstad"], ["groisse", "Groisse"], ["huray", "Huray"]], l.roughness?.model || "hammerstad");
        rMod.onchange = () => {
          const cur = row.layer.roughness ? {...row.layer.roughness} : {rq:1.0};
          cur.model = rMod.value;
          if (cur.model === "huray" && !(cur.hurayRadius > 0)) {cur.hurayRadius = 0.35; if (cur.sr == null) cur.sr = 2.4;}
          delete row.layer.foil;
          row.layer.roughness = cur; changed(); paintRows();
        };
        addProp("Roughness", rMod);
        const isHuray = l.roughness?.model === "huray";
        const defaultHurayA = l.roughness?.hurayRadius ?? (l.roughness?.rq != null ? round(l.roughness.rq * 0.5, 4) : 0.35);
        measure(isHuray ? "Huray a" : "Rq", isHuray ? "Huray snowball radius in micrometers" : "Copper RMS roughness in micrometers", isHuray ? String(defaultHurayA) : String(l.roughness?.rq ?? 0), "µm", rqIn => {
          const v = Number(rqIn.value);
          if (!Number.isFinite(v) || v < 0 || v > 50) {say("Roughness: enter a value from 0 to 50 µm.", "error"); rqIn.value = isHuray ? String(defaultHurayA) : String(row.layer.roughness?.rq ?? 0); return;}
          const cur = row.layer.roughness ? {...row.layer.roughness} : {model:"hammerstad"};
          if (isHuray) cur.hurayRadius = round(v, 4); else cur.rq = round(v, 4);
          delete row.layer.foil;
          row.layer.roughness = cur; say(""); changed(); paintRows();
        });
        if (isHuray) measure("Huray SR", "Huray matte surface area ratio SR", String(l.roughness?.sr ?? 2.4), undefined, srIn => {
          const v = Number(srIn.value);
          if (!Number.isFinite(v) || v < 0 || v > 100) {say("Huray SR: enter a ratio from 0 to 100.", "error"); srIn.value = String(row.layer.roughness?.sr ?? 2.4); return;}
          const cur = row.layer.roughness ? {...row.layer.roughness} : {model:"huray", hurayRadius:0.35};
          cur.sr = round(v, 3);
          delete row.layer.foil;
          row.layer.roughness = cur; say(""); changed(); paintRows();
        });
      }
      // Surface finish note and RF loss factor
      if (!shared && l.type === "Surface Finish") {
        const finInfo = ML.find(l.materialId || l.material, "finish", customMaterials);
        measure("RF loss", "Surface finish RF loss factor", l.rfLossFactor != null ? String(l.rfLossFactor) : "", "×", rfIn => {
          if (!rfIn.value.trim()) {delete row.layer.rfLossFactor; delete row.layer.materialId; say(""); changed(); paintRows(); return;}
          const v = Number(rfIn.value);
          if (!Number.isFinite(v) || v < 0.5 || v > 5) {say("RF loss factor: enter a value from 0.5 to 5.", "error"); rfIn.value = row.layer.rfLossFactor ?? ""; return;}
          row.layer.rfLossFactor = round(v, 4); delete row.layer.materialId; say(""); changed(); paintRows();
        }, {placeholder:String(finInfo?.rfLossFactor ?? 1)});
        if (finInfo?.note) addProp("Finish notes", finInfo.note);
      }
      // Weight and thickness
      if (shared) {
        addProp("Weight", weight(l.thickness) + " oz");
        addProp("Thickness", showShort(l.thickness));
      } else if (isCopper(l)) {
        let tIn = null;
        const wIn = measure("Weight", "Selected copper weight in ounces", String(weight(l.thickness)), "oz", input => {
          const v = Number(input.value);
          if (!Number.isFinite(v) || !(v > 0) || v > 20) {say("Copper weight: enter a value in oz, such as 0.5, 1 or 2.", "error"); input.value = String(weight(row.layer.thickness)); return;}
          row.layer.thickness = round(v * OZ); tIn.value = show(row.layer.thickness); say(""); changed(); paintRows();
        }, {numericUnit:"oz/ft²"});
        tIn = measure("Thickness", "Selected thickness in " + unit, show(l.thickness), unit, input => {
          const v = parse(input.value);
          if (!Number.isFinite(v) || !(v > 0) || v > 10) {say("Thickness: enter a positive thickness in " + unit + ".", "error"); input.value = show(row.layer.thickness); return;}
          row.layer.thickness = round(v); wIn.value = String(weight(row.layer.thickness)); say(""); changed(); paintRows();
        }, {unit});
      } else if (l.type !== "Overlay") {
        measure("Thickness", "Selected thickness in " + unit, show(l.thickness), unit, input => {
          const v = parse(input.value), pos = l.type !== "Solder Mask" && l.type !== "Surface Finish";
          if (!Number.isFinite(v) || v < 0 || v > 10 || (pos && !(v > 0))) {say("Thickness: enter a valid thickness in " + unit + ".", "error"); input.value = show(row.layer.thickness); return;}
          row.layer.thickness = round(v); say(""); changed(); paintRows();
        }, {unit});
      }
      // Dk and Df, and their frequency dispersion
      const hasDk = !shared && hasDkType(l.type);
      const hasDf = !shared && hasDfType(l.type);
      const dk = () => measure("Dk", "Selected Dk", l.dk ?? "", undefined, input => {const v = Number(input.value); if (!Number.isFinite(v) || v < 1 || v > 20) {say("Dk: enter a value between 1 and 20.", "error"); input.value = row.layer.dk ?? ""; return;} row.layer.dk = v; say(""); changed(); paintRows();});
      if (hasDk) dk();
      if (hasDk && hasDf) {
        measure("Df", "Selected Df", l.df ?? "", undefined, input => {const v = Number(input.value); if (!Number.isFinite(v) || v < 0 || v > 1) {say("Df: enter a value between 0 and 1.", "error"); input.value = row.layer.df ?? ""; return;} row.layer.df = v; say(""); changed(); paintRows();});
        measure("Ref. frequency", "Reference frequency in GHz", String(l.dkFreq ?? 1), "GHz", input => {const v = Number(input.value); if (!Number.isFinite(v) || !(v > 0) || v > 1000) {say("Reference frequency: enter a positive GHz value.", "error"); input.value = String(row.layer.dkFreq ?? 1); return;} row.layer.dkFreq = round(v, 4); say(""); changed(); paintRows();});
        const dSel = pick("Dielectric dispersion model", [["djordjevic-sarkar", "Djordjevic-Sarkar"], ["table", "Tabular"], ["static", "Static"]], l.dispersion || "djordjevic-sarkar");
        dSel.onchange = () => {row.layer.dispersion = dSel.value; changed(); paintRows();};
        addProp("Dispersion", dSel);
        if (globalThis.WaffleImpedance?.dielectricAt && l.dk > 1) {
          const at10 = WaffleImpedance.dielectricAt(l, 10, {dispersion:l.dispersion || "djordjevic-sarkar"});
          addProp("At 10 GHz", "Dk " + round(at10.er, 3) + " · Df " + round(at10.tanD, 5));
        }
      }
    }

    function paintInspector() {paintCrossSection(); paintLayerProps(); paintViaColumn();}

    function selectRow(row) {
      if (!row) return;
      if (selected === row && !editingCell) return;
      selected = row;
      editingCell = null;
      for (const r of tbody.children) {
        const on = r.dataset.uid === String(row.uid);
        r.setAttribute("aria-selected", String(on));
        r.tabIndex = on ? 0 : -1;
      }
      syncButtons();
      paintInspector();
    }

    function startInlineEdit(row, field) {
      selected = row;
      editingCell = {uid:row.uid, field};
      paintRows();
      const target = tbody.querySelector('[data-uid="' + row.uid + '"][data-field="' + field + '"]');
      target?.focus();
      target?.select?.();
    }

    function paintRows() {
      tbody.replaceChildren();
      note.textContent = view ? "Substack " + view.name + ": copper layers are shared with the main stack. Click any cell to edit inline, or edit in Layer properties."
        : "Click any cell to edit inline, or edit the selected layer in Layer properties.";
      const cu = copperRows(), list = cur(), used = view ? new Set(view.rows.map(r => r.ref).filter(Boolean)) : null;
      for (const row of list) {
        const l = rowLayer(row), shared = !!row.ref, tr = el("tr", null, "stk-row stk-" + l.type.toLowerCase().replace(/\s+/g, "-"));
        tr.dataset.uid = row.uid; tr.setAttribute("aria-selected", String(row === selected));
        tr.tabIndex = row === selected ? 0 : -1;
        tr.onclick = e => {
          if (e.target.closest("input,select,button")) return;
          if (selected !== row) selectRow(row);
          if (e.target === tr || e.target.tagName === "TD") tr.focus();
        };
        tr.onkeydown = e => {
          if (e.target !== tr) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            const i = list.indexOf(row) + (e.key === "ArrowUp" ? -1 : 1);
            if (list[i]) {selected = list[i]; editingCell = null; paintRows(); tbody.querySelector('[data-uid="' + list[i].uid + '"]')?.focus();}
            e.preventDefault();
          } else if (e.key === "Delete" || e.key === "Backspace") {remove(row); e.preventDefault();}
        };
        const isEditing = field => editingCell && editingCell.uid === row.uid && editingCell.field === field;
        const finishInline = () => {editingCell = null; paintRows();};
        const attachInlineKeys = ctrl => {
          ctrl.addEventListener("keydown", e => {
            if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); finishInline();}
            else if (e.key === "Enter") {e.preventDefault(); e.stopPropagation(); ctrl.dispatchEvent(new Event("change")); finishInline();}
          });
          ctrl.addEventListener("blur", () => {
            if (ctrl.tagName === "SELECT") {
              setTimeout(() => {
                if (globalThis.WaffleSelectPopup?.field?.() !== ctrl && document.activeElement !== ctrl && editingCell?.uid === row.uid) finishInline();
              }, 0);
              return;
            }
            if (editingCell?.uid === row.uid) finishInline();
          });
        };

        // # column
        const copperN = cu.indexOf(shared ? row.ref : row);
        tr.append(el("td", copperN >= 0 ? String(copperN + 1) : "", "is-number stk-num-cell", copperN >= 0 ? {title:keyAt(copperN, cu.length)} : {}));

        // Name column (with swatch + subtle key)
        const nameCell = el("td", null, "stk-name-cell"), nameLine = el("span", null, "stk-name-line");
        const sw = el("span", null, "stk-swatch"); sw.style.setProperty("--swatch", swatchFor(l));
        nameLine.append(sw);
        if (!shared && isEditing("name")) {
          const inp = cell(row, "name", el("input", null, "ui-field stk-inline-edit", {type:"text", "aria-label":"Layer name", spellcheck:"false", "data-grid-editing":""}));
          inp.value = l.name;
          inp.onchange = () => {row.layer.name = inp.value.trim() || row.layer.type; changed();};
          attachInlineKeys(inp);
          nameLine.append(inp);
        } else {
          // A row title's text, so its capitals stand on the row's centre line beside the swatch, as in a list row.
          const labelSpan = el("span", l.name, (isCopper(l) ? "stk-cell-strong" : "stk-cell-val") + " ui-row-title");
          nameLine.append(labelSpan);
          if (copperN >= 0) nameLine.append(el("small", shortKey(keyAt(copperN, cu.length)) + (shared ? " · shared" : row.orig && row.orig !== keyAt(copperN, cu.length) ? " · was " + shortKey(row.orig) : row.orig ? "" : " · new"), "stk-key"));
          if (!shared) {nameCell.classList.add("stk-editable"); nameCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "name");};}
        }
        nameCell.append(nameLine);
        tr.append(nameCell);

        // Material column
        const mCell = el("td");
        if (shared || l.type === "Overlay") mCell.append(el("span", shared ? "Copper" : "—", "stk-muted"));
        else if (isEditing("material")) {
          const inp = cell(row, "material", el("input", null, "ui-field stk-inline-edit", {type:"text", "aria-label":"Material", spellcheck:"false", "data-grid-editing":""}));
          inp.value = l.material || "";
          inp.onchange = () => {setManualMaterial(row.layer, inp.value.trim()); changed();};
          attachInlineKeys(inp);
          mCell.append(inp);
        } else {
          mCell.append(el("span", l.material || "—", l.material ? "stk-cell-val" : "stk-muted"));
          mCell.classList.add("stk-editable"); mCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "material");};
        }
        tr.append(mCell);

        // Type column
        const typeCell = el("td");
        if (shared && isEditing("shares")) {
          const s = cell(row, "shares", el("select", null, "ui-field stk-inline-edit", {"aria-label":"Shared main-stack copper layer", "data-grid-editing":""}));
          for (const r of cu) if (r === row.ref || !used.has(r)) option(s, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", r === row.ref);
          s.onchange = () => {row.ref = cu.find(r => String(r.uid) === s.value) || row.ref; editingCell = null; changed(); paintRows();};
          attachInlineKeys(s);
          typeCell.append(s);
        } else if (!shared && (isCopper(l) || l.type === "Dielectric") && isEditing("type")) {
          const s = cell(row, "type", el("select", null, "ui-field stk-inline-edit", {"aria-label":"Layer type", "data-grid-editing":""}));
          for (const v of isCopper(l) ? ["Signal", "Plane"] : DIELECTRICS) option(s, v, v, (isCopper(l) ? l.type : l.dielectric) === v);
          s.onchange = () => {if (isCopper(l)) row.layer.type = s.value; else row.layer.dielectric = s.value; editingCell = null; changed(); paintRows();};
          attachInlineKeys(s);
          typeCell.append(s);
        } else {
          const typeText = isCopper(l) ? l.type : l.type === "Dielectric" ? (l.dielectric || "Core") : l.type;
          typeCell.append(el("span", typeText, isCopper(l) ? "stk-cell-val" : "stk-type"));
          if (shared || isCopper(l) || l.type === "Dielectric") {
            typeCell.classList.add("stk-editable");
            typeCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, shared ? "shares" : "type");};
          }
        }
        tr.append(typeCell);

        // Weight column
        const wCell = el("td", null, "is-number");
        if (isCopper(l)) {
          if (!shared && isEditing("weight")) {
            const inp = numberInput(row, "weight", String(weight(l.thickness)), "Copper weight in ounces", v => {row.layer.thickness = round(v * OZ);},
              {inline:true, positive:true, max:20, hint:"a weight in oz, such as 0.5, 1 or 2", text:() => String(weight(row.layer.thickness))});
            attachInlineKeys(inp);
            wCell.append(inp);
          } else {
            wCell.append(el("span", weight(l.thickness) + " oz", "stk-ro"));
            if (!shared) {wCell.classList.add("stk-editable"); wCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "weight");};}
          }
        }
        // Thickness column
        const tCell = el("td", null, "is-number");
        if (l.type === "Overlay") tCell.append(el("span", "—", "stk-muted"));
        else if (!shared && isEditing("thickness")) {
          const inp = numberInput(row, "thickness", show(l.thickness), "Thickness in " + unit, v => {row.layer.thickness = round(v);},
            {inline:true, parse, positive:isCopper(l) || l.type !== "Solder Mask" && l.type !== "Surface Finish", max:10, hint:"a thickness in " + unit, text:() => show(row.layer.thickness)});
          attachInlineKeys(inp);
          tCell.append(inp);
        } else {
          tCell.append(el("span", showShort(l.thickness), isCopper(l) ? "stk-cell-strong" : "stk-ro"));
          if (!shared) {tCell.classList.add("stk-editable"); tCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "thickness");};}
        }
        tr.append(wCell, tCell);

        // Dk & Df columns
        const dkCell = el("td", null, "is-number"), dfCell = el("td", null, "is-number");
        if (!shared && hasDkType(l.type)) {
          if (isEditing("dk")) {
            const inp = numberInput(row, "dk", l.dk ?? "", "Dielectric constant", v => {row.layer.dk = v;}, {inline:true, min:1, max:20, hint:"a Dk between 1 and 20"});
            attachInlineKeys(inp); dkCell.append(inp);
          } else {
            dkCell.append(el("span", l.dk != null ? String(round(l.dk, 2)) : "—", "stk-ro"));
            dkCell.classList.add("stk-editable"); dkCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "dk");};
          }
        }
        if (!shared && hasDfType(l.type)) {
          if (isEditing("df")) {
            const inp = numberInput(row, "df", l.df ?? "", "Loss tangent", v => {row.layer.df = v;}, {inline:true, min:0, max:1, hint:"a Df between 0 and 1"});
            attachInlineKeys(inp); dfCell.append(inp);
          } else {
            dfCell.append(el("span", l.df != null ? String(round(l.df, 4)) : "—", "stk-ro"));
            dfCell.classList.add("stk-editable"); dfCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "df");};
          }
        }
        tr.append(dkCell, dfCell);
        // The via-span cell spans every row; the other rows end in a hidden cell, so their last visible cell is not
        // their last child and keeps a middle cell's padding.
        if (!tbody.children.length) {viaCol.rowSpan = list.length; tr.append(viaCol, el("td", null, null, {hidden:""}));} else tr.append(el("td", null, null, {hidden:""}));
        tbody.append(tr);
      }
      syncButtons(); paintSummary(); paintInspector();
    }
    function syncButtons() {
      const list = cur(), i = list.indexOf(selected);
      upBtn.disabled = i <= 0; downBtn.disabled = i < 0 || i >= list.length - 1; delBtn.disabled = i < 0;
    }
    function viewProblems() {
      const layers = curLayers(), out = problems(layers, view ? 1 : 2);
      if (view) {const k = layers.filter(isCopper).map(l => copperIndex(l.key)); if (k.some((v, i) => i && v <= k[i - 1])) out.push("Shared copper layers must keep the main stack order.");}
      return out;
    }
    function paintSummary() {
      const layers = curLayers(), cu = layers.filter(isCopper).length, issues = viewProblems();
      const sym = isSymmetric(layers);
      symBadge.textContent = sym ? "Symmetric" : "Asymmetric";
      symBadge.dataset.tone = sym ? "success" : "warning";
      const spanCount = view ? 0 : resolvedSpans().length;
      const meta = [
        cu + " copper layer" + (cu === 1 ? "" : "s"),
        layers.filter(l => INSULATING.has(l.type)).length + " dielectric" + (layers.filter(l => INSULATING.has(l.type)).length === 1 ? "" : "s"),
        spanCount ? spanCount + " via span" + (spanCount === 1 ? "" : "s") : null,
        subs.length ? (subs.length + 1) + " substacks" : null
      ].filter(Boolean).join(" · ");
      summaryText = [(view ? view.name + " thickness " : "Total thickness ") + both(sum(layers.filter(l => l.type !== "Stiffener").map(l => Number(l.thickness) || 0))), meta, issues[0]].filter(Boolean).join(" · ");
      summaryTone = issues.length ? "warning" : null;
      if (!messageText) d?.update({status:statusLine()});
    }
    function insert(after, type = "Signal") {
      const list = cur();
      let layer = blank(type), row;
      if (isCopper(layer) && view) {
        const used = new Set(view.rows.map(r => r.ref).filter(Boolean)), ref = copperRows().find(r => !used.has(r));
        if (!ref) {say("Every main-stack copper layer is already in " + view.name + ".", "error"); return;}
        row = {uid:++uid, layer:{...ref.layer}, ref};
      } else {
        if (isCopper(layer) && copperRows().length >= MAX_COPPER) {say("Waffle supports at most " + MAX_COPPER + " copper layers.", "error"); return;}
        if (isCopper(layer)) layer.name = type === "Plane" ? "Plane " + (copperRows().length) : "Signal " + (copperRows().length);
        if (layer.type === "Dielectric") layer.name = (type === "Polyimide" ? "Polyimide " : "Dielectric ") + (list.filter(r => r.layer.type === "Dielectric").length + 1);
        row = {uid:++uid, layer, orig:null};
      }
      const i = selected ? list.indexOf(selected) + after : list.length;
      list.splice(i, 0, row);
      // New copper comes with a dielectric on whichever side keeps the stack valid.
      if (isCopper(layer)) {
        const gap = {uid:++uid, layer:{...blank(view?.flex ? "Polyimide" : "Prepreg"), name:"Dielectric " + (list.filter(r => r.layer.type === "Dielectric").length + 1)}, orig:null};
        const tries = after ? [i, i + 1] : [i + 1, i];
        for (const at of tries) {
          list.splice(at, 0, gap);
          if (!problems(list.map(rowLayer), view ? 1 : 2).length) break;
          list.splice(at, 1);
        }
        if (!list.includes(gap)) list.splice(tries[0], 0, gap);
      }
      selected = row; editingCell = null; changed(); paintRows();
      const issue = viewProblems()[0];
      say(rowLayer(row).name + " added." + (issue ? " " + issue : ""), issue ? "error" : "");
      tbody.querySelector('[data-uid="' + row.uid + '"]')?.focus();
    }
    function pruneBdPairsOuterStops() {
      const cu = copperRows(), top = cu[0], bot = cu.at(-1);
      bdPairsState = bdPairsState.filter(p => rows.includes(p.stop) && (p.side === "top" ? p.stop !== top : p.stop !== bot));
    }
    function shift(step) {
      const list = cur(), i = list.indexOf(selected), j = i + step;
      if (i < 0 || !list[j]) return;
      [list[i], list[j]] = [list[j], list[i]];
      if (!view) pruneBdPairsOuterStops();
      changed(); paintRows(); if (!view) paintVias();
      tbody.querySelector('[data-uid="' + selected.uid + '"]')?.focus();
    }
    function drop(row) {
      const list = cur(), i = list.indexOf(row);
      list.splice(i, 1);
      if (!view) {
        pairs = pairs.filter(p => p.a !== row && p.b !== row);
        pruneBdPairsOuterStops();
        for (const s of subs) s.rows = s.rows.filter(r => r.ref !== row);
        for (const p of profiles) {p.layers.delete(row); for (const e of p.layers.values()) if (e.reference) e.reference = e.reference.map(r => r === row ? null : r);}
      }
      selected = list[Math.min(i, list.length - 1)] || null;
      changed(); paintRows(); paintVias();
    }
    function remove(row) {
      if (!row) return;
      const l = rowLayer(row);
      if (view) {
        if (row.ref && view.rows.filter(r => r.ref).length <= 1) {say("A substack needs at least one copper layer.", "error"); return;}
        drop(row); say(l.name + " removed from " + view.name + ".", ""); return;
      }
      if (isCopper(l) && copperRows().length <= 2) {say("A board needs at least two copper layers. For a one-layer flex, remove the layer from a flex substack and assign that to the board region.", "error"); return;}
      const count = isCopper(l) ? objectsOn(row) : 0;
      if (!count) {
        if (row.orig) moves.delete(row.orig);
        drop(row); say(l.name + " removed." + (subs.some(s => s.rows.some(r => r.ref === row)) ? " Substacks sharing it lose it too." : ""), ""); return;
      }
      // The layer still has objects: removing it is blocked unless they move.
      const u = row.orig ? usageOf(row.orig) : {total:0};
      const others = copperRows().filter(r => r !== row && r.orig);
      // A notice above the table says so and offers to move them.
      moveNotice?.remove();
      const text = l.name + " holds " + count + " object" + (count === 1 ? "" : "s") + (u.total ? " (" + describe(u) + ")" : "") + ". Removing it would orphan them." + (others.length ? "" : " No other existing copper layer can receive them.");
      const target = K.select(others.map(r => [String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")"]), {label:"Move objects to"});
      const go = K.button("Move objects and delete", {size:"sm", run:() => {
        const dest = others.find(r => String(r.uid) === target.value);
        if (!dest) return;
        for (const [k, r] of moves) if (r === row) moves.set(k, dest);
        if (row.orig) moves.set(row.orig, dest);
        moveNotice.remove(); drop(row); say("Objects from " + l.name + " will move to " + dest.layer.name + " when you click Save stackup.", "");
        tbody.querySelector('[aria-selected="true"]')?.focus();
      }});
      const keep = K.button("Keep layer", {size:"sm", run:() => {say(""); tbody.querySelector('[aria-selected="true"]')?.focus();}});
      moveNotice = K.notice({tone:"danger", text, live:true, actions:others.length ? [K.toolbarField("Move them to", target), go, keep] : []});
      mainPane.prepend(moveNotice);
      if (others.length) target.focus();
    }
    function useFlexPreset(n) {
      view.rows = flexBuild(sharedRows(n)); selected = view.rows[0]; changed(); paintRows(); say("Applied the " + (n === 1 ? "one" : "two") + "-layer flex preset to " + view.name + ".", "");
    }
    function usePreset(id) {
      const p = preset(id), cu = p.layers.filter(isCopper), n = cu.length, old = copperRows();
      const next = p.layers.map(l => ({uid:++uid, layer:{...l}, orig:null}));
      const nextCu = next.filter(r => isCopper(r.layer));
      // Outer layers keep their identity; inner layers by position.
      const keep = new Map();
      if (old.length) {keep.set(nextCu[0], old[0]); keep.set(nextCu[n - 1], old.at(-1));}
      for (let i = 1; i < n - 1 && i < old.length - 1; i++) keep.set(nextCu[i], old[i]);
      const dropped = old.filter(r => ![...keep.values()].includes(r));
      const busy = dropped.filter(r => objectsOn(r) > 0);
      if (busy.length) {say("The " + PRESETS.find(v => v.id === id).label.split(" · ")[0] + " preset would remove " + busy.map(r => r.layer.name + " (" + objectsOn(r) + " objects)").join(", ") + ". Move those objects first or choose a larger preset.", "error"); return;}
      for (const [r, was] of keep) {r.orig = was.orig; for (const [k, t] of moves) if (t === was) moves.set(k, r);}
      for (const [k, t] of moves) if (!next.includes(t)) moves.delete(k);
      const into = new Map([...keep].map(([a, b]) => [b, a]));
      const topRow = nextCu[0], botRow = nextCu.at(-1);
      pairs = pairs.map(pr => ({a:into.get(pr.a), b:into.get(pr.b)})).filter(pr => pr.a && pr.b);
      bdPairsState = bdPairsState.map(bp => ({...bp, stop:into.get(bp.stop)})).filter(bp => bp.stop && (bp.side === "top" ? bp.stop !== topRow : bp.stop !== botRow));
      for (const s of subs) s.rows = s.rows.filter(r => !r.ref || into.has(r.ref)).map(r => r.ref ? {...r, ref:into.get(r.ref)} : r);
      for (const pf of profiles) pf.layers = new Map([...pf.layers].filter(([r]) => into.has(r)).map(([r, e]) => [into.get(r), {...e, ...(e.reference ? {reference:e.reference.map(x => x ? into.get(x) || null : null)} : {})}]));
      pendingRuleLayers = null; stackSource = null; fieldRun = null;
      rows = next; selected = nextCu[0]; changed(); paintRows(); paintVias();
      say("Applied the " + PRESETS.find(v => v.id === id).label + " preset. Click Save stackup to keep it.", "");
    }
    function loadImportedStack(parsed, {initial = false} = {}) {
      const impStack = normalize(parsed?.stackup || parsed);
      const impRuleLayers = parsed?.ruleLayers && typeof parsed.ruleLayers === "object" ? parsed.ruleLayers : null;
      const impWarnings = Array.isArray(parsed?.warnings) ? parsed.warnings : [];
      const next = impStack.layers.map(l => ({uid:++uid, layer:{...l}, orig:null}));
      const nextCu = next.filter(r => isCopper(r.layer)), old = copperRows(), keep = new Map();
      if (old.length) {keep.set(nextCu[0], old[0]); keep.set(nextCu.at(-1), old.at(-1));}
      for (let i = 1; i < nextCu.length - 1 && i < old.length - 1; i++) keep.set(nextCu[i], old[i]);
      const dropped = old.filter(r => ![...keep.values()].includes(r)), busy = dropped.filter(r => objectsOn(r) > 0);
      if (busy.length) {
        say("Importing this stackup would remove " + busy.map(r => r.layer.name + " (" + objectsOn(r) + " objects)").join(", ") + ". Move those objects first.", "error");
        return false;
      }
      for (const [r, was] of keep) {r.orig = was.orig; for (const [k, t] of moves) if (t === was) moves.set(k, r);}
      for (const [k, t] of moves) if (!next.includes(t)) moves.delete(k);
      const nextByKey = new Map(nextCu.map((r, i) => [keyAt(i, nextCu.length), r]));
      const nextRef = k => k ? nextByKey.get(k) || null : null;
      pairs = (impStack.drillPairs || []).map(p => ({a:nextByKey.get(p.from), b:nextByKey.get(p.to)})).filter(p => p.a && p.b);
      bdPairsState = (impStack.backdrillPairs || []).map(p => ({side:p.side, stop:nextByKey.get(p.toLayer), stubMax:p.stubMax ?? 0.2, oversize:p.oversize ?? 0.2, ...(p.diameter ? {diameter:p.diameter} : null)})).filter(p => p.stop);
      mainInfo.name = impStack.main?.name || ""; mainInfo.flex = !!impStack.main?.flex;
      subs = (impStack.substacks || []).map(s => ({id:s.id, name:s.name, flex:!!s.flex,
        rows:s.layers.map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? nextByKey.get(l.key) : null})).filter(r => !isCopper(r.layer) || r.ref)}));
      view = null;
      profiles = (impStack.impedanceProfiles || []).map(p => {
        const layers = new Map();
        for (const [k, e] of Object.entries(p.layers || {})) {
          const r = nextByKey.get(k);
          if (r) layers.set(r, {...e, ...(e.reference ? {reference:e.reference.map(nextRef)} : {})});
        }
        return {...JSON.parse(JSON.stringify(p)), layers};
      });
      profile = profiles[0] || null; profileRow = null; fieldRun = null;
      stackSource = impStack.source || null;
      pendingRuleLayers = impRuleLayers && Object.keys(impRuleLayers).length ? {...impRuleLayers} : null;
      // What is drawn on the board stays unless the file brings regions, bends or stiffeners of its own.
      const own = flexOf(impStack), many = o => Object.values(o).some(v => v.length), drawn = many(flex) || gone.length > 0;
      let kept = "";
      if (many(own)) {if (drawn) kept = " Its regions, bend lines and stiffeners replace the ones on this board."; flex = own; gone = [];}
      else if (drawn) {
        const lost = flex.regions.filter(r => r.stack !== "main" && !subs.some(x => x.id === r.stack));
        flex.regions = flex.regions.map(r => lost.includes(r) ? {...r, stack:"main"} : r);
        kept = " The board's regions, bend lines and stiffeners stay." + (lost.length ? " On the main stack now, because the file does not have their substack: " + lost.map(r => r.name).join(", ") + "." : "");
      }
      rows = next; selected = nextCu[0] || rows[0]; editingCell = null;
      if (initial) dirty = true;
      else {changed(); paintSubBar(); paintRows(); paintVias(); if (tab === "impedance") paintImpedance(); if (tab === "regions") paintRegions();}
      const title = parsed?.summary?.name || impStack.main?.name || "stackup";
      say("Imported " + title + " (" + nextCu.length + " copper layers" + (profiles.length ? ", " + profiles.length + " impedance profile" + (profiles.length === 1 ? "" : "s") : "") + ")." + kept + (impWarnings.length ? " See the import notes above the table." : "") + " Click Save stackup to apply.", "");
      importNotice?.remove();
      importNotice = impWarnings.length ? K.notice({tone:"warning", title:"Import notes:", text:impWarnings.join(" ")}) : null;
      if (importNotice) mainPane.prepend(importNotice);
      return true;
    }
    async function importStackupFile() {
      const pick = ctx.pickFile || globalThis.WaffleIO?.pickFile;
      if (!pick) {say("File picking is unavailable in this build.", "error"); return;}
      try {
        const f = await pick([".stackup"]);
        if (!f) return;
        const parser = globalThis.WaffleAltiumStackup || (globalThis.WaffleLazy?.modules?.().includes("WaffleAltiumStackup") ? await WaffleLazy.need("WaffleAltiumStackup") : null);
        if (!parser) throw Error("Altium stackup importer is unavailable.");
        const data = typeof f.arrayBuffer === "function" ? new Uint8Array(await f.arrayBuffer()) : typeof f.text === "function" ? await f.text() : f.bytes || f.data || f.content || "";
        loadImportedStack(parser.parse(data));
      } catch (error) {say(error?.message || String(error), "error");}
    }
    // A table row's actions: shown on the selected row, on hover and on focus (the library's row rule).
    const rowActions = (...buttons) => {const a = el("span", null, "ui-row-actions"); a.dataset.reveal = ""; a.append(...buttons); return a;};
    // Via types tab
    const viaTable = el("table", null, "ui-table stk-vias", {"aria-label":"Drill pairs"});
    const viaBody = el("tbody"), vh = el("tr");
    for (const h of ["Drill pair", "First layer", "Last layer", "Type", "Vias", "Pads", "Status", ""]) vh.append(el("th", h, null, {scope:"col"}));
    const vhead = el("thead"); vhead.append(vh); viaTable.append(vhead, viaBody);
    const fromSel = K.select([], {label:"First layer"}), toSel = K.select([], {label:"Last layer"});
    tools.vias.push(K.toolbarField("Allow span", fromSel), K.toolbarField("to", toSel), button("Add drill pair", () => {
      const a = rows.find(r => String(r.uid) === fromSel.value), b = rows.find(r => String(r.uid) === toSel.value);
      if (!a || !b || a === b) {say("Choose two different copper layers for the drill pair.", "error"); return;}
      const [x, y] = rows.indexOf(a) < rows.indexOf(b) ? [a, b] : [b, a], cu = copperRows();
      if (x === cu[0] && y === cu.at(-1)) {say("The through-hole pair is always available.", ""); return;}
      if (pairs.some(p => p.a === x && p.b === y)) {say("That drill pair is already defined.", ""); return;}
      pairs.push({a:x, b:y}); changed(); paintVias(); say("Drill pair " + x.layer.name + " – " + y.layer.name + " added.", "");
    }, "", null, {variant:"quiet", size:"sm"}));
    // Backdrill Pairs table (top and bottom controlled-depth backdrilling).
    const bdTable = el("table", null, "ui-table stk-vias", {"aria-label":"Backdrill pairs"});
    const bdBody = el("tbody"), bdh = el("tr");
    for (const h of ["Side", "Stop layer", "Removed layers", "Max stub", "Oversize", "Vias", "Status", ""]) bdh.append(el("th", h, null, {scope:"col"}));
    const bdThead = el("thead"); bdThead.append(bdh); bdTable.append(bdThead, bdBody);
    const bdSideSel = K.select([["top", "From top"], ["bottom", "From bottom"]], {value:"top", label:"Backdrill side"});
    const bdStopSel = K.select([], {label:"Backdrill stop layer"});
    const lengthBox = label => {const box = K.field({value:show(0.2), unit, label}), input = box.querySelector("input"); input.inputMode = "decimal"; input.dataset.unit = unit; return [box, input];};
    const [bdStubBox, bdStubIn] = lengthBox("Backdrill max stub in " + unit), [bdOverBox, bdOverIn] = lengthBox("Backdrill oversize in " + unit);
    const bdAddRow = K.toolbar([K.toolbarField("Backdrill", bdSideSel), K.toolbarField("stop at", bdStopSel),
      K.toolbarField("stub", bdStubBox), K.toolbarField("oversize", bdOverBox),
      button("Add backdrill pair", () => {
        const stop = rows.find(r => String(r.uid) === bdStopSel.value), side = bdSideSel.value === "bottom" ? "bottom" : "top", cu = copperRows();
        if (!stop) {say("Choose a copper stop layer for the backdrill pair.", "error"); return;}
        if ((side === "top" && stop === cu[0]) || (side === "bottom" && stop === cu.at(-1))) {say("The stop layer must be inside the board from the drilled side.", "error"); return;}
        if (bdPairsState.some(p => p.side === side && p.stop === stop)) {say("That backdrill pair is already defined.", ""); return;}
        const sm = parse(bdStubIn.value), ov = parse(bdOverIn.value);
        if (!Number.isFinite(sm) || sm < 0 || sm > 10) {say("Max stub: enter a length from 0 to " + showShort(10) + ".", "error"); return;}
        if (!Number.isFinite(ov) || ov < 0 || ov > 5) {say("Oversize: enter a length from 0 to " + showShort(5) + ".", "error"); return;}
        bdPairsState.push({side, stop, stubMax:round(sm, 4), oversize:round(ov, 4)});
        say(""); changed(); paintVias(); say("Backdrill pair " + (side === "top" ? "Top" : "Bottom") + " → " + stop.layer.name + " added.", "");
      }, "", null, {variant:"quiet", size:"sm"})], {label:"Add a backdrill pair", wrap:true});
    panels.vias.append(el("p", "Hole spans used by vias and pads on this board, and the spans you allow for new blind and buried vias. Through holes run from the first to the last copper layer."), viaTable,
      K.section("Backdrill pairs", {}, el("p", "Allowed controlled-depth backdrill pairs from the top and bottom sides. Stop layer stays connected; layers outside it on the drilled side are removed."), bdTable, bdAddRow));
    function paintVias() {
      const cu = copperRows(), top = cu[0], bottom = cu.at(-1), fromRow = new Map(cu.filter(r => r.orig).map(r => [r.orig, r]));
      const used = drillPairs(doc, defs), list = [];
      const find = (a, b) => list.find(p => p.a === a && p.b === b);
      const add = (a, b) => {
        const [x, y] = rows.indexOf(a) <= rows.indexOf(b) ? [a, b] : [b, a];
        return find(x, y) || (list.push({a:x, b:y, vias:0, pads:0, defined:false}), list.at(-1));
      };
      if (top && bottom) add(top, bottom).defined = true;
      for (const p of pairs) add(p.a, p.b).defined = true;
      const orphan = [];
      for (const u of used) {
        if (!u.used) continue;
        const target = k => fromRow.get(k) || moves.get(k);
        const a = target(u.from), b = target(u.to);
        if (!a || !b) {orphan.push(u); continue;}
        const e = add(a, b); e.vias += u.vias; e.pads += u.pads + u.npth;
      }
      viaBody.replaceChildren();
      for (const p of list) {
        const kind = p.a === top && p.b === bottom ? "Through" : p.a === top || p.b === bottom ? "Blind" : "Buried";
        const tr = el("tr");
        tr.append(el("td", p.a.layer.name + " – " + p.b.layer.name), el("td", keyOfRow(p.a)), el("td", keyOfRow(p.b)), el("td", kind),
          el("td", String(p.vias)), el("td", String(p.pads)), el("td", p.defined ? "Allowed" : "In use, not defined", p.defined ? "" : "stk-warn"));
        const act = el("td");
        if (kind !== "Through" && p.defined && pairs.some(v => v.a === p.a && v.b === p.b))
          act.append(rowActions(button("Remove", () => {pairs = pairs.filter(v => !(v.a === p.a && v.b === p.b)); changed(); paintVias();}, "", "Remove drill pair " + p.a.layer.name + " – " + p.b.layer.name, {size:"sm"})));
        else if (!p.defined) act.append(rowActions(button("Allow", () => {pairs.push({a:p.a, b:p.b}); changed(); paintVias();}, "", "Allow drill pair " + p.a.layer.name + " – " + p.b.layer.name, {size:"sm"})));
        tr.append(act); viaBody.append(tr);
      }
      for (const u of orphan) {
        const tr = el("tr");
        tr.append(el("td", u.from + " – " + u.to), el("td", u.from), el("td", u.to), el("td", u.kind), el("td", String(u.vias)), el("td", String(u.pads + u.npth)), el("td", "Layer missing from the stack", "stk-warn"), el("td"));
        viaBody.append(tr);
      }
      for (const s of [fromSel, toSel]) {
        const keep = s.value; s.replaceChildren();
        for (const r of cu) option(s, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", String(r.uid) === keep);
      }
      if (!fromSel.value || fromSel.value === toSel.value) {fromSel.value = String(cu[0]?.uid); toSel.value = String(cu[1]?.uid);}
      // Backdrill pairs table refresh
      const usedBd = backdrillPairs(doc, defs), bdList = [], orphanBd = [];
      const findBd = (side, stop) => bdList.find(p => p.side === side && p.stop === stop);
      const addBd = (side, stop, spec = {}) => findBd(side, stop) || (bdList.push({side, stop, stubMax:spec.stubMax ?? 0.2, oversize:spec.oversize ?? 0.2, ...(spec.diameter > 0 ? {diameter:spec.diameter} : null), vias:0, defined:false}), bdList.at(-1));
      for (const p of bdPairsState) if (rows.includes(p.stop)) addBd(p.side, p.stop, p).defined = true;
      for (const u of usedBd) {
        if (!u.used) continue;
        const stop = fromRow.get(u.toLayer) || moves.get(u.toLayer);
        if (!stop) {orphanBd.push(u); continue;}
        addBd(u.side, stop, u).vias += u.vias;
      }
      bdList.sort((a, b) => (a.side === "bottom" ? 1 : 0) - (b.side === "bottom" ? 1 : 0) || cu.indexOf(a.stop) - cu.indexOf(b.stop));
      bdBody.replaceChildren();
      for (const p of bdList) {
        const idx = cu.indexOf(p.stop);
        const removed = idx >= 0 ? (p.side === "top" ? cu.slice(0, idx) : cu.slice(idx + 1)).map(keyOfRow) : [];
        const tr = el("tr");
        tr.append(
          el("td", p.side === "top" ? "Top" : "Bottom"),
          el("td", p.stop.layer.name + " (" + keyOfRow(p.stop) + ")"),
          el("td", removed.length ? removed.join(", ") : "—"),
          el("td", showShort(p.stubMax)),
          el("td", "+" + showShort(p.oversize)),
          el("td", String(p.vias)),
          el("td", p.defined ? "Allowed" : "In use, not defined", p.defined ? "" : "stk-warn")
        );
        const act = el("td");
        if (p.defined) act.append(rowActions(button("Remove", () => {bdPairsState = bdPairsState.filter(x => !(x.side === p.side && x.stop === p.stop)); changed(); paintVias();}, "", "Remove backdrill pair", {size:"sm"})));
        else act.append(rowActions(button("Allow", () => {bdPairsState.push({side:p.side, stop:p.stop, stubMax:p.stubMax, oversize:p.oversize, ...(p.diameter > 0 ? {diameter:p.diameter} : null)}); changed(); paintVias();}, "", "Allow backdrill pair", {size:"sm"})));
        tr.append(act); bdBody.append(tr);
      }
      for (const u of orphanBd) {
        const tr = el("tr");
        tr.append(
          el("td", u.side === "top" ? "Top" : "Bottom"),
          el("td", u.toLayer),
          el("td", "—"),
          el("td", showShort(u.stubMax)),
          el("td", "+" + showShort(u.oversize)),
          el("td", String(u.vias)),
          el("td", "Layer missing from the stack", "stk-warn"),
          el("td")
        );
        bdBody.append(tr);
      }
      if (!bdList.length && !orphanBd.length) {
        const tr = el("tr"), td = el("td", null, null, {colspan:"8"});
        td.append(K.empty({text:"No backdrill pairs defined."}));
        tr.append(td); bdBody.append(tr);
      }
      const keepStop = bdStopSel.value; bdStopSel.replaceChildren();
      for (const r of cu) option(bdStopSel, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", String(r.uid) === keepStop);
      if ((!keepStop || !cu.some(r => String(r.uid) === keepStop)) && cu.length > 2) bdStopSel.value = String(cu[1].uid);
    }

    // Impedance tab: profiles (Altium's Impedance tab), solved live from the edited stack.
    const TYPE_LABEL = {single:"Single-ended", diff:"Differential", cpw:"Coplanar (CPWG)", "cpw-diff":"Coplanar differential"};
    const QUALITY_LABEL = {fast:"Fast", normal:"Normal", fine:"Fine"};
    const impList = el("div", null, "ui-list stk-imp-list", {role:"listbox", "aria-label":"Impedance profiles"});
    const impMain = el("div", null, "stk-imp-main");
    // The per-layer table and the cross-section span the whole tab under the profile list and form.
    const impWide = el("div", null, "stk-imp-wide");
    const newType = K.select(Object.entries(TYPE_LABEL), {label:"New profile type"});
    const addBtn = button("Add profile · Single-ended", () => addProfile(newType.value), "", "Add an impedance profile of the type chosen on the left", {variant:"quiet", size:"sm"});
    newType.onchange = () => {addBtn.textContent = "Add profile · " + TYPE_LABEL[newType.value];};
    const delProfile = button("Delete profile", () => {if (!profile) return; profiles = profiles.filter(p => p !== profile); profile = profiles[0] || null; fieldRun = null; changed(); paintImpedance();}, "", "Delete the selected profile", {variant:"quiet", size:"sm"});
    tools.impedance.push(newType, addBtn, sep(), delProfile);
    const impBody = el("div", null, "stk-imp");
    const impSide = el("div", null, "stk-imp-side"); impSide.append(impList);
    impBody.append(impSide, impMain, impWide);
    panels.impedance.append(impBody, K.section("About the impedance models", {collapsible:true, open:false}, el("p", "Closed-form models: Hammerstad-Jensen microstrip with a filling-factor solder mask / coverlay model (±3 %), Cohn and Wheeler stripline (0.5 %), Kirschning-Jansen coupled microstrip (about 1 %), Cohn coupled stripline with a field-solver thickness correction (0.6 %), Ghione CPWG (3–5 %). Switch a profile to 2D Field Solver for a graded-mesh finite-volume Laplace solution (dual dielectrics, conformal solder mask, trapezoidal etch, RLGC matrices and frequency-dependent loss). In rigid-flex boards each region is checked against the profile solved on its own substack. Width left blank is solved from the target. Width and Differential Pairs Routing rules can use a profile.")));

    // Dialog-local 2D field solver caches and async worker orchestrator.
    const fieldMemo = new Map();   // fieldSignature -> packed field result
    const compareMemo = new Map(); // compareKey -> packed field result
    const fieldErrors = new Map(); // fieldSignature | compareKey -> error string
    let solverStatusNode = null;
    const fmtDelta = pct => (pct >= 0 ? "+" : "") + pct.toFixed(1) + " %";
    // The library's segmented control (a radio group with arrows); each segment keeps its title.
    function segmented(ariaLabel, items, value, onChange) {
      const grp = K.segmented(items.map(([val, label]) => [val, label]), {value, label:ariaLabel, onChange:val => {if (val !== value) onChange(val);}});
      for (const [n, [, , title]] of items.entries()) if (title) grp.children[n].title = title;
      return grp;
    }
    function setSolverStatus(text, tone, spinning) {
      if (!solverStatusNode) return;
      solverStatusNode.replaceChildren();
      if (tone) solverStatusNode.dataset.tone = tone; else delete solverStatusNode.dataset.tone;
      if (spinning) solverStatusNode.append(el("span", null, "ui-spinner", {"data-size":"sm", "aria-hidden":"true"}));
      if (text) solverStatusNode.append(el("span", text, "ui-status-text"));
    }
    function scheduleFieldSolve(p, opts = {}) {
      if (dialogClosed || tab !== "impedance" || !p || p !== profile) return;
      clearTimeout(solveDebounce);
      const delayMs = opts.immediate ? 0 : 40;
      if (!delayMs) {solveProfileField(p, opts); return;}
      solveDebounce = setTimeout(() => {solveDebounce = null; solveProfileField(p, opts);}, delayMs);
    }
    async function solveProfileField(p, {mode = "field", force = false} = {}) {
      if (dialogClosed || !p || p !== profile) return;
      const I = globalThis.WaffleImpedance;
      if (!I) return;
      let st;
      try {st = draft();} catch (error) {
        fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:0, text:"Fix the layer stack first", tone:"danger", notice:error.message};
        paintImpedance({skipAutoSolve:true});
        return;
      }
      const cleaned = (st.impedanceProfiles || []).find(x => x.id === p.id);
      if (!cleaned) return;
      const sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const subKeys = sub.layers.filter(isCopper).map(l => l.key);
      const cuRows = copperRows();
      const subRows = subKeys.map(k => cuRows[cuRows.findIndex(r => keyOfRow(r) === k)]).filter(Boolean);
      const diff = p.type === "diff" || p.type === "cpw-diff", cop = p.type === "cpw" || p.type === "cpw-diff";
      const fab = cleaned.policy === "fab";
      const limits = fabLimits(doc);
      const L = fab ? policyLimits({limits}) : null;
      const lim = fab ? {min:L.track, max:SOLVER_POLICY.maxWidth} : {min:LEGACY_POLICY.minWidth, max:LEGACY_POLICY.maxWidth};
      const quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const queue = [];
      let restored = false;

      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), cEntry = cleaned.layers?.[key];
        if (!entry || entry.enabled === false || !cEntry) continue;
        if (mode === "field") {
          const g = I.geometry(sub.layers, key, cEntry.reference || undefined, profileGeomOpts(cleaned));
          if (!g || g.structure === "none") continue;
          const fSig = fieldSignature(cleaned, cEntry, g, quality, L);
          if (force) {fieldMemo.delete(fSig); fieldErrors.delete(fSig); delete entry.field;}
          else if (entry.field && entry.field.sig === fSig) continue;
          else if (fieldMemo.has(fSig)) {entry.field = fieldMemo.get(fSig); fieldErrors.delete(fSig); restored = true; continue;}
          else if (fieldErrors.has(fSig)) continue;
          const {geom, hRef} = profileGeom(g, cEntry, diff, cop, fab, L, cleaned);
          queue.push({r, key, entry, cEntry, g, geom, fSig, hRef, sig:fSig});
        } else {
          let v = null;
          try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
          if (!v || v.error || !v.geom) continue;
          const cKey = compareKey(v, quality);
          if (force) {compareMemo.delete(cKey); fieldErrors.delete(cKey);}
          else if (compareMemo.has(cKey)) continue;
          queue.push({r, key, entry, v, cKey, sig:cKey});
        }
      }

      if (!queue.length) {
        if (restored) {
          fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:0, text:"2D field cached · " + quality, tone:"success", notice:null};
          paintImpedance({skipAutoSolve:true});
        } else if (mode === "compare") {
          const deltas = [];
          for (const r of subRows) {
            const key = keyOfRow(r), entry = p.layers.get(r);
            if (!entry || entry.enabled === false) continue;
            let v = null; try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
            if (!v || v.error || !v.geom) continue;
            const cKey = compareKey(v, quality);
            const cmp = compareMemo.get(cKey);
            if (cmp && v.z > 0) deltas.push(Math.abs((cmp.z - v.z) / v.z * 100));
          }
          fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:deltas.length, total:deltas.length,
            text:deltas.length ? "2D comparison ready · max Δ " + Math.max(...deltas).toFixed(1) + " %" : "No enabled layers to compare",
            tone:deltas.length ? "info" : "", notice:null};
          paintImpedance({skipAutoSolve:true});
        }
        return;
      }

      const epoch = ++solveEpoch;
      const pendingSigs = new Set(queue.map(q => q.sig));
      fieldRun = {epoch, profileId:p.id, mode, pendingSigs, done:0, total:queue.length,
        text:"Loading 2D field solver…", tone:"", notice:null};
      paintImpedance({skipAutoSolve:true});

      let FS = globalThis.WaffleFieldSolver;
      try {FS ||= await globalThis.WaffleLazy?.need("WaffleFieldSolver");}
      catch (error) {
        if (dialogClosed || epoch !== solveEpoch) return;
        fieldRun = {epoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:queue.length,
          text:"2D field solver unavailable", tone:"danger", notice:error?.message || String(error)};
        paintImpedance({skipAutoSolve:true});
        return;
      }
      if (dialogClosed || epoch !== solveEpoch) return;
      if (!FS) {
        fieldRun = {epoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:queue.length,
          text:"2D field solver unavailable", tone:"danger", notice:"The 2D field solver (field-solver.js) is not available."};
        paintImpedance({skipAutoSolve:true});
        return;
      }

      let okCount = 0, errCount = 0, totalMs = 0, firstErr = null, maxDelta = null;
      for (const item of queue) {
        if (dialogClosed || epoch !== solveEpoch) return;
        const stepLabel = (mode === "compare" ? "Comparing 2D (" : "Solving 2D field (") + (fieldRun.done + 1) + "/" + queue.length + " · " + item.key + ")…";
        fieldRun.text = stepLabel;
        setSolverStatus(stepLabel, "", true);

        const fEval = cleaned.freq > 0 ? cleaned.freq : 1;
        const fSolveOpts = {quality, fGHz:fEval,
          ...(item.geom?.roughness ? {roughness:item.geom.roughness} : item.v?.geom?.roughness ? {roughness:item.v.geom.roughness} : null),
          ...(cleaned.dispersion && cleaned.dispersion !== "static" && !item.g?._dispersed && !item.v?.geometry?._dispersed ? {dispersion:cleaned.dispersion} : null)};
        if (mode === "compare") {
          let r = null;
          try {r = await FS.async(item.v.geom, fSolveOpts);} catch (e) {r = {ok:false, error:e?.message || String(e)};}
          if (dialogClosed || epoch !== solveEpoch) return;
          if (r?.ok) {
            const packed = packFieldResult(item.cKey, quality, item.v.width, item.v.gap, item.v.ground, item.v.solved, item.v.step, r);
            compareMemo.set(item.cKey, packed);
            fieldErrors.delete(item.cKey);
            okCount++; totalMs += r.ms || 0;
            if (item.v.z > 0) {const dPct = Math.abs((r.z - item.v.z) / item.v.z * 100); maxDelta = maxDelta == null ? dPct : Math.max(maxDelta, dPct);}
          } else {
            const msg = r?.error || "2D field solver failed.";
            fieldErrors.set(item.cKey, msg);
            errCount++; if (!firstErr) firstErr = item.key + ": " + msg;
          }
        } else {
          let packed = null, errMsg = null;
          const cEntry = item.cEntry, geom = item.geom;
          if (cEntry.width > 0) {
            let r = null;
            try {r = await FS.async({...geom, w:cEntry.width}, fSolveOpts);} catch (e) {r = {ok:false, error:e?.message || String(e)};}
            if (dialogClosed || epoch !== solveEpoch) return;
            if (r?.ok) {packed = packFieldResult(item.fSig, quality, cEntry.width, diff ? geom.s : null, cop ? geom.g : null, false, "fixed", r); totalMs += r.ms || 0;}
            else errMsg = r?.error || "2D field solver failed.";
          } else {
            // Auto width: seed from closed-form synthesis so worker converges in ~3 solves.
            let seedW = null;
            try {const cs = I.synthesize(geom, {target:cleaned.target, ...lim}); if (cs.w > 0) seedW = cs.w;} catch { /* optional seed */ }
            let s = null;
            try {s = await FS.synthesizeAsync(geom, {target:cleaned.target, vary:"w", min:lim.min, max:lim.max, ...fSolveOpts, ...(seedW > 0 ? {seed:seedW} : null)});}
            catch (e) {s = {ok:false, error:e?.message || String(e)};}
            if (dialogClosed || epoch !== solveEpoch) return;
            if (s?.ok && s.result?.ok) {
              packed = packFieldResult(item.fSig, quality, s.w, diff ? geom.s : null, cop ? geom.g : null, true, fab ? "gap" : "legacy", s.result);
              totalMs += s.result.ms || 0;
            } else if (!s?.ok && s?.clamped && fab && diff && !(cEntry.gap > 0) && Math.abs((s.w ?? 0) - lim.min) <= 1e-9) {
              // Policy "fab" step 2: pin width at fab minimum and widen differential gap up to maxGapPerH * h.
              const sMax = Math.max(geom.s * 1.001, SOLVER_POLICY.maxGapPerH * item.hRef);
              let seedS = null;
              try {const cs = I.synthesize({...geom, w:lim.min}, {target:cleaned.target, vary:"s", min:geom.s, max:sMax}); if (cs.s > 0) seedS = cs.s;} catch { /* optional seed */ }
              let q = null;
              try {q = await FS.synthesizeAsync({...geom, w:lim.min}, {target:cleaned.target, vary:"s", min:geom.s, max:sMax, ...fSolveOpts, ...(seedS > 0 ? {seed:seedS} : null)});}
              catch (e) {q = {ok:false, error:e?.message || String(e)};}
              if (dialogClosed || epoch !== solveEpoch) return;
              if (q?.ok && q.result?.ok) {
                packed = packFieldResult(item.fSig, quality, lim.min, q.s, cop ? geom.g : null, true, "pin-width", q.result);
                totalMs += q.result.ms || 0;
              } else {
                errMsg = "The target needs a width below the fab minimum " + r4(lim.min) + " mm even at gap " + r4(sMax) + " mm.";
              }
            } else {
              if (fab && s?.clamped) {
                const low = Math.abs((s.w ?? 0) - lim.min) <= 1e-9;
                errMsg = low ? "The target needs a width below the fab minimum " + r4(lim.min) + " mm." : "The target needs a width above the " + lim.max + " mm width limit.";
              } else errMsg = s?.error || "2D field solver could not reach the target impedance.";
            }
          }
          if (packed) {
            fieldMemo.set(item.fSig, packed);
            fieldErrors.delete(item.fSig);
            item.entry.field = packed;
            okCount++;
          } else {
            fieldErrors.set(item.fSig, errMsg);
            delete item.entry.field;
            errCount++; if (!firstErr) firstErr = item.key + ": " + errMsg;
          }
        }
        fieldRun.pendingSigs.delete(item.sig);
        fieldRun.done++;
        paintImpedance({skipAutoSolve:true});
      }

      if (dialogClosed || epoch !== solveEpoch) return;
      if (mode === "field") {
        fieldRun = {
          epoch, profileId:p.id, mode, pendingSigs:new Set(), done:queue.length, total:queue.length,
          text:errCount
            ? "2D field solved · " + okCount + "/" + queue.length + " layers (" + errCount + " failed)"
            : "2D field solved · " + okCount + " layer" + (okCount === 1 ? "" : "s") + (totalMs ? " · " + Math.round(totalMs) + " ms" : ""),
          tone:errCount ? "warning" : "success",
          notice:errCount === queue.length ? firstErr : null
        };
      } else {
        fieldRun = {
          epoch, profileId:p.id, mode, pendingSigs:new Set(), done:queue.length, total:queue.length,
          text:errCount && !okCount
            ? "2D comparison failed"
            : "2D comparison · " + okCount + " layer" + (okCount === 1 ? "" : "s") + (maxDelta != null ? " · max Δ " + maxDelta.toFixed(1) + " %" : ""),
          tone:errCount ? "warning" : "info",
          notice:errCount === queue.length ? firstErr : null
        };
      }
      paintImpedance({skipAutoSolve:true});
    }
    function applySolvedWidths(p, st, cleaned, subRows) {
      const limits = fabLimits(doc), diff = p.type === "diff" || p.type === "cpw-diff", fab = cleaned.policy === "fab";
      const L = fab ? policyLimits({limits}) : null, quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const I = globalThis.WaffleImpedance;
      let applied = 0;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r);
        if (!entry || entry.enabled === false || entry.width > 0) continue;
        let v = null;
        try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
        if (!v || v.error || v.solver !== "field-solver" || v.stale || !(v.width > 0)) continue;
        entry.width = round(v.width, 4);
        if (diff && !(entry.gap > 0) && v.step === "pin-width" && v.gap > 0) entry.gap = round(v.gap, 4);
        // Re-stamp the identical cross-section cache under the new fixed-width signature so it stays fresh without re-solving.
        if (entry.field && I) {
          const refKeys = entry.reference ? entry.reference.map(x => x && rows.includes(x) ? keyOfRow(x) : null) : undefined;
          const g = I.geometry(sub.layers, key, refKeys, profileGeomOpts(cleaned));
          if (g && g.structure !== "none") {
            const nextEntry = {...entry, ...(refKeys ? {reference:refKeys} : null)};
            const newSig = fieldSignature(cleaned, nextEntry, g, quality, L);
            const restamped = {...entry.field, sig:newSig, solved:false, step:"fixed"};
            entry.field = restamped;
            fieldMemo.set(newSig, restamped);
          }
        }
        applied++;
      }
      if (!applied) return;
      changed(); paintImpedance();
      say("Applied 2D solved width" + (applied === 1 ? "" : "s") + " to " + applied + " layer" + (applied === 1 ? "" : "s") + ".", "");
    }
    function addProfile(type) {
      const ids = new Set(profiles.map(p => p.id));
      let n = profiles.length + 1; while (ids.has("profile-" + n)) n++;
      const target = type === "diff" || type === "cpw-diff" ? 90 : 50, layers = new Map();
      for (const r of copperRows().filter(r => r.layer.type === "Signal")) layers.set(r, {enabled:true, etch:0});
      profile = {id:"profile-" + n, name:TYPE_LABEL[type] + " " + target + " Ω", type, target, tolerance:10, policy:"fab", layers};
      profiles.push(profile); profileRow = null; fieldRun = null; changed(); paintImpedance();
    }
    // Cross-section of the line on its layer: references, dielectrics, cover, traces.
    function crossSection(sub, p, v) {
      const g = v.geometry, layers = sub.layers, at = layers.findIndex(l => l.key === g.key);
      const iTop = g.refTop ? layers.findIndex(l => l.key === g.refTop) : 0, iBot = g.refBottom ? layers.findIndex(l => l.key === g.refBottom) : layers.length - 1;
      const band = layers.slice(iTop, iBot + 1).filter(l => l.thickness > 0 && l.type !== "Stiffener"), W = 480, X0 = 64;
      const real = band.reduce((s, l) => s + l.thickness, 0), px = Math.min(130 / real, 1e4), hOf = l => Math.max(isCopper(l) ? 14 : 10, l.thickness * px);
      const H = band.reduce((s, l) => s + hOf(l), 0) + 34, out = svg("svg", {viewBox:"0 0 " + W + " " + H, class:"stk-xsec", role:"img", "aria-label":"Cross-section of " + p.name + " on " + g.key});
      const diff = p.type.includes("diff"), cop = p.type.startsWith("cpw"), w = v.width, s = v.gap || 0, gg = v.ground || 0;
      const span = (diff ? 2 * w + s : w) + (cop ? 2 * (gg + w * 1.2) : 3 * w), sx = (W - X0 - 20) / span, cx = X0 + (W - X0 - 20) / 2;
      let y = 14;
      for (const l of band) {
        const h = hOf(l), signal = layers.indexOf(l) === at, ref = l.key && (l.key === g.refTop || l.key === g.refBottom);
        const cls = isCopper(l) ? (ref ? "stk-x-plane" : "stk-x-air") : l.type === "Solder Mask" || l.type === "Coverlay" ? "stk-x-mask" : "stk-x-diel";
        out.append(svg("rect", {x:X0, y, width:W - X0 - 20, height:h, class:signal ? "stk-x-air" : cls}));
        out.append(svg("text", {x:X0 - 6, y:y + h / 2 + 3, class:"stk-x-label", "text-anchor":"end"}, isCopper(l) ? (l.key || "") : (l.dk ? "Dk " + round(l.dk, 2) : l.type)));
        if (signal) {
          const t = h, top = e => e > 0 ? Math.min(w * sx / 2 - 1, (l.thickness / e) * sx) : 0, etch = top(v.geom?.etch || 0);
          const trace = (x0, ww) => out.append(svg("path", {d:"M" + x0 + " " + (y + t) + "h" + ww + "l" + (-etch) + " " + (-t) + "h" + (-(ww - 2 * etch)) + "z", class:"stk-x-trace"}));
          const left = diff ? cx - (s / 2 + w) * sx : cx - w / 2 * sx;
          trace(left, w * sx); if (diff) trace(cx + s / 2 * sx, w * sx);
          if (cop) {const gx = (diff ? (s / 2 + w + gg) : (w / 2 + gg)) * sx; out.append(svg("rect", {x:X0, y, width:cx - gx - X0, height:t, class:"stk-x-plane"}), svg("rect", {x:cx + gx, y, width:W - 20 - cx - gx, height:t, class:"stk-x-plane"}));}
          out.append(svg("text", {x:left + w * sx / 2, y:y - 3, class:"stk-x-dim", "text-anchor":"middle"}, "W " + show(w)));
          if (diff) out.append(svg("text", {x:cx, y:y + t + 11, class:"stk-x-dim", "text-anchor":"middle"}, "S " + show(s)));
          if (cop) out.append(svg("text", {x:cx + (diff ? (s / 2 + w + gg / 2) : (w / 2 + gg / 2)) * sx, y:y + t + 11, class:"stk-x-dim", "text-anchor":"middle"}, "G " + show(gg)));
        }
        y += h;
      }
      out.append(svg("text", {x:W - 20, y:H - 6, class:"stk-x-dim", "text-anchor":"end"}, g.structure === "stripline" ? "H1 " + show(g.h1) + " · H2 " + show(g.h2) + " · T " + show(g.t) : "H " + show(g.h) + " · T " + show(g.t) + (g.cover ? " · cover " + show(g.cover.t) : "")));
      return out;
    }
    function paintImpedance(opts = {}) {
      impList.replaceChildren();
      for (const p of profiles) {
        // A library list row: the profile, then its type and target as the detail.
        const b = el("button", null, "ui-row stk-imp-item"), text = el("span", null, "ui-row-text"); b.type = "button";
        b.onclick = () => {if (profile !== p) {profile = p; profileRow = null; fieldRun = null; cancelFieldSolve(); paintImpedance();}};
        b.setAttribute("role", "option"); b.setAttribute("aria-selected", String(p === profile));
        text.append(el("span", p.name, "ui-row-title"), el("span", TYPE_LABEL[p.type] + " · " + p.target + " Ω ±" + p.tolerance + " %", "ui-row-detail"));
        b.append(text);
        if (p.solver === "field-solver") b.append(el("span", "2D", "ui-badge ui-row-meta", {"data-tone":"accent", title:"2D Field Solver"}));
        impList.append(b);
      }
      impMain.replaceChildren(); impWide.replaceChildren();
      solverStatusNode = null;
      impSide.hidden = !profiles.length; delProfile.disabled = !profile;
      if (!profile) {impMain.append(K.empty({title:"No impedance profiles yet", text:"Add one, then point Width or Differential pairs routing rules at it.", centred:true,
        actions:[K.button("Add profile", {size:"sm", run:() => addProfile(newType.value)})]})); return;}
      let st = null;
      try {st = draft();} catch (error) {impMain.append(el("p", "Fix the layer stack to calculate impedance: " + error.message, "stk-warn")); return;}
      const p = profile, isField = p.solver === "field-solver", quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const form = el("div", null, "stk-imp-form");
      const field = (label, input, suffix) => {const f = el("label", null, "stk-field"); input.classList.add("ui-field"); f.append(el("span", label)); const box = el("span", null, "stk-field-box"); box.append(input); if (suffix) box.append(el("span", suffix, "stk-unit")); f.append(box); return f;};
      const name = el("input", null, "stk-text", {type:"text", "aria-label":"Profile name"}); name.value = p.name;
      name.onchange = () => {p.name = name.value.trim().slice(0, 80) || p.name; changed(); paintImpedance();};
      const type = el("select", null, "stk-select", {"aria-label":"Profile type"});
      for (const [k, v] of Object.entries(TYPE_LABEL)) option(type, k, v, k === p.type);
      type.onchange = () => {p.type = type.value; changed(); paintImpedance();};
      const num = (value, label, set, lo, hi, u) => {const i = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "aria-label":label});i.dataset.numericUnit=u;i.value = String(value);
        i.onchange = () => {const x = Number(i.value); if (!(x >= lo && x <= hi)) {say(label + ": enter a value from " + lo + " to " + hi + ".", "error"); i.value = String(value); return;} set(x); say(""); changed(); paintImpedance();}; return i;};
      const stackSel = el("select", null, "stk-select", {"aria-label":"Substack"});
      for (const s of substacks(st)) option(stackSel, s.id, s.name, s.id === (p.stack || "main"));
      stackSel.onchange = () => {if (stackSel.value === "main") delete p.stack; else p.stack = stackSel.value; changed(); paintImpedance();};
      const dispSel = el("select", null, "stk-select", {"aria-label":"Dielectric dispersion"});
      for (const [dk, dl] of [["", "Layer default"], ["djordjevic-sarkar", "Djordjevic-Sarkar"], ["table", "Tabular"], ["static", "Static"]]) option(dispSel, dk, dl, (p.dispersion || "") === dk);
      dispSel.onchange = () => {if (!dispSel.value) delete p.dispersion; else p.dispersion = dispSel.value; changed(); paintImpedance();};
      form.append(field("Name", name), field("Type", type), field("Target", num(p.target, "Target impedance in ohms", x => {p.target = x;}, 1, 1000,"Ω"), "Ω"),
        field("Tolerance", num(p.tolerance, "Tolerance in percent", x => {p.tolerance = x;}, 0, 100,"%"), "%"),
        field("Freq", num(p.freq ?? 1, "Evaluation frequency in GHz", x => {p.freq = x;}, 0.001, 1000, "GHz"), "GHz"),
        field("Dispersion", dispSel), field("Substack", stackSel));
      impMain.append(form);

      const cleaned = (st.impedanceProfiles || []).find(x => x.id === p.id), sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const subKeys = sub.layers.filter(isCopper).map(l => l.key), subRows = subKeys.map(k => copperRows()[copperRows().findIndex(r => keyOfRow(r) === k)]).filter(Boolean);
      const diff = p.type.includes("diff"), cop = p.type.startsWith("cpw");
      const limits = fabLimits(doc);
      const activeRun = fieldRun && fieldRun.epoch === solveEpoch && fieldRun.profileId === p.id ? fieldRun : null;
      const solving = !!(activeRun && activeRun.pendingSigs && activeRun.pendingSigs.size > 0);

      // Pre-resolve every layer so toolbar actions (Apply solved widths) know current solved state.
      const resolved = new Map();
      let autoSolvedCount = 0, needsFieldSolve = false;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), on = !!entry && entry.enabled !== false;
        let v = null;
        if (on && cleaned) try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch (error) {v = {error:error.message};}
        resolved.set(r, v);
        if (on && isField && v && v.stale && v.fieldSig && !fieldErrors.has(v.fieldSig)) needsFieldSolve = true;
        if (on && isField && !(entry.width > 0) && v && !v.error && v.solver === "field-solver" && !v.stale && v.width > 0) autoSolvedCount++;
      }

      // Solver control bar (Altium-style solver & quality selector + actions + live status).
      const solverBar = el("div", null, "stk-toolbar stk-solver-bar", {role:"toolbar", "aria-label":"Impedance solver options"});
      const solverSeg = segmented("Impedance solver", [
        ["closed-form", "Closed-form", "Fast analytical quasi-static models"],
        ["field-solver", "2D Field Solver", "Graded-mesh 2D finite-volume Laplace field solver"]
      ], isField ? "field-solver" : "closed-form", next => {
        if (next === "field-solver") {p.solver = "field-solver"; if (!SOLVER_QUALITIES.includes(p.solverQuality)) p.solverQuality = "normal";}
        else delete p.solver;
        fieldRun = null; changed(); paintImpedance({immediate:true});
      });
      solverBar.append(el("span", "Solver", "stk-label"), solverSeg);
      if (isField) {
        const qualSeg = segmented("Field solver quality", [
          ["fast", "Fast", "Coarser graded mesh (~10 ms/layer)"],
          ["normal", "Normal", "Balanced accuracy (~20–100 ms/layer)"],
          ["fine", "Fine", "High-resolution mesh (~150–800 ms/layer)"]
        ], quality, next => {
          p.solverQuality = next; fieldRun = null; changed(); paintImpedance({immediate:true});
        });
        const reSolveBtn = button("Re-solve", () => {fieldRun = null; cancelFieldSolve(); solveProfileField(p, {mode:"field", force:true});}, "", "Re-run the 2D field solver for every enabled layer", {size:"sm", ariaLabel:"Re-solve"});
        const applyBtn = button("Apply solved widths", () => applySolvedWidths(p, st, cleaned, subRows), "", "Lock the 2D field-solved widths into the layer table", {size:"sm", ariaLabel:"Apply solved widths"});
        applyBtn.disabled = solving || !autoSolvedCount;
        solverBar.append(el("span", null, "stk-sep"), el("span", "Quality", "stk-label"), qualSeg, el("span", null, "stk-sep"), reSolveBtn, applyBtn);
      } else {
        const cmpBtn = button("Compare 2D", () => {fieldRun = null; cancelFieldSolve(); solveProfileField(p, {mode:"compare", force:true});}, "", "Compare each enabled layer against the 2D field solver", {size:"sm", ariaLabel:"Compare 2D"});
        solverBar.append(el("span", null, "stk-sep"), cmpBtn);
      }
      solverStatusNode = el("div", null, "ui-status-line stk-solver-status", {role:"status", "aria-live":"polite"});
      if (activeRun && activeRun.text) setSolverStatus(activeRun.text, activeRun.tone, solving);
      else if (isField && needsFieldSolve) setSolverStatus("2D field solve queued…", "", true);
      else if (isField) setSolverStatus("2D field · " + QUALITY_LABEL[quality], "success", false);
      solverBar.append(solverStatusNode);
      impMain.append(solverBar);

      if (activeRun && activeRun.notice) {
        const notice = el("div", activeRun.notice, "ui-notice stk-solver-notice", {"data-tone":activeRun.tone || "danger", role:"alert"});
        impMain.append(notice);
      }

      const t = el("table", null, "ui-table stk-table stk-imp-table", {"aria-label":"Profile values per layer"}), th = el("tr"), tb = el("tbody");
      const fHeader = round(cleaned?.freq ?? p.freq ?? 1, 4);
      for (const h of ["On", "Layer", "Reference above", "Reference below", "Width", diff ? "Gap" : null, cop ? "Ground gap" : null, "Etch E", diff ? "Zdiff" : "Z0", diff ? "Zodd / Zeven" : null, "εeff", "Delay", "Loss @" + fHeader + " GHz", "Model"].filter(Boolean)) th.append(el("th", h, null, {scope:"col"}));
      const thd = el("thead"); thd.append(th); t.append(thd, tb);
      let shown = null, shownCmp = null;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), on = !!entry && entry.enabled !== false, tr = el("tr", null, "stk-row");
        tr.setAttribute("aria-selected", String(r === profileRow));
        const v = resolved.get(r) || null;
        const fErr = isField && v?.fieldSig ? fieldErrors.get(v.fieldSig) || null : null;
        const cKey = !isField && v && !v.error && v.geom ? compareKey(v, quality) : null;
        const cmp = cKey ? compareMemo.get(cKey) || null : null;
        const cErr = cKey ? fieldErrors.get(cKey) || null : null;
        const isPending = on && (
          (isField && v?.fieldSig && (activeRun?.pendingSigs?.has(v.fieldSig) || (v.stale && !fErr && (!v.error || v.unreachable)))) ||
          (!isField && cKey && activeRun?.pendingSigs?.has(cKey))
        );
        if (on && !profileRow) profileRow = r;
        if (r === profileRow && v && !v.error && !fErr) {shown = v; shownCmp = cmp;}
        tr.onclick = e => {if (profileRow !== r && !["INPUT", "SELECT", "BUTTON"].includes(e.target.tagName)) {profileRow = r; paintImpedance({skipAutoSolve:true});}};
        const box = el("input", null, null, {type:"checkbox", "aria-label":"Use " + r.layer.name});
        box.checked = on; box.onchange = () => {if (box.checked) p.layers.set(r, {...(entry || {}), enabled:true, etch:entry?.etch || 0}); else p.layers.delete(r); profileRow = r; changed(); paintImpedance();};
        const c0 = el("td"); c0.append(box); tr.append(c0, el("td", r.layer.name + " (" + key + ")"));
        const refs = [0, 1].map(side => {
          const s = el("select", null, "stk-select", {"aria-label":(side ? "Reference below " : "Reference above ") + r.layer.name});
          option(s, "auto", "Adjacent"); option(s, "none", "None");
          const idx = subKeys.indexOf(key);
          for (const k of side ? subKeys.slice(idx + 1) : subKeys.slice(0, idx)) {const rr = copperRows().find(x => keyOfRow(x) === k); option(s, String(rr.uid), rr.layer.name);}
          const cur = entry?.reference ? entry.reference[side] : undefined;
          s.value = cur === undefined ? "auto" : cur === null ? "none" : String(cur.uid);
          s.disabled = !on;
          s.onchange = () => {
            const val = x => x === "auto" ? undefined : x === "none" ? null : copperRows().find(rr => String(rr.uid) === x);
            const pick = [refsSel[0].value, refsSel[1].value];
            if (pick.every(x => x === "auto")) delete entry.reference;
            else {
              const adj = globalThis.WaffleImpedance?.geometry?.(sub.layers, key);
              const auto = adj ? [adj.refTop, adj.refBottom].map(k => k ? copperRows().find(rr => keyOfRow(rr) === k) : null) : [null, null];
              entry.reference = pick.map((x, i) => x === "auto" ? auto[i] : val(x));
            }
            changed(); paintImpedance();
          };
          const td = el("td"); td.append(s); tr.append(td); return s;
        });
        const refsSel = refs;
        const lenInput = (f, label, placeholder) => {
          const box = K.field({value:entry?.[f] > 0 ? show(entry[f]) : "", unit, label:label + " " + r.layer.name, placeholder, disabled:!on}), i = box.querySelector("input");
          i.inputMode = "decimal"; i.dataset.unit = unit;
          i.onchange = () => {const s = i.value.trim(); if (!s) delete entry[f]; else {const x = parse(s); if (!(x > 0 && x <= 100)) {say(label + ": enter a length.", "error"); return;} entry[f] = round(x);} say(""); changed(); paintImpedance();};
          const td = el("td"); td.append(box); tr.append(td);
        };
        lenInput("width", "Width", v?.solved && v.width ? show(v.width) : "auto");
        if (diff) lenInput("gap", "Gap", v?.gap ? show(v.gap) : "");
        if (cop) lenInput("ground", "Ground gap", v?.ground ? show(v.ground) : "");
        const etch = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "aria-label":"Etch factor " + r.layer.name}); etch.value = entry?.etch ? String(entry.etch) : ""; etch.placeholder = "none"; etch.disabled = !on;
        etch.onchange = () => {const x = Number(etch.value || 0); if (!(x >= 0 && x <= 100)) {say("Etch factor: enter 0 (rectangular) to 100.", "error"); return;} entry.etch = x; changed(); paintImpedance();};
        const te = el("td"); te.append(etch); tr.append(te);

        const errText = fErr || v?.error || null;
        const R = v?.result, ok = !fErr && v && !v.error && R;
        const cellState = errText && !isPending ? "error" : isPending || (isField && v?.stale) ? "stale" : null;
        const markCell = (td, state) => {if (state) td.dataset.state = state; return td;};
        const zc = markCell(el("td", ok ? R.z.toFixed(1) + "\u00a0Ω" : errText ? "—" : "", ok ? (v.within ? "stk-strong" : "stk-warn") : ""), cellState);
        if (errText) zc.title = errText;
        tr.append(zc);
        if (diff) tr.append(markCell(el("td", ok && Number.isFinite(R.zodd) && Number.isFinite(R.zeven) ? R.zodd.toFixed(1) + " / " + R.zeven.toFixed(1) : ""), cellState));
        tr.append(
          markCell(el("td", ok && Number.isFinite(R.eeff) ? R.eeff.toFixed(3) : ""), cellState),
          markCell(el("td", ok && Number.isFinite(R.delay) ? R.delay.toFixed(2) + " ps/mm" : ""), cellState),
          markCell(el("td", ok && Number.isFinite(R.loss?.total) ? (R.loss.total * 1000).toFixed(1) + " dB/m" : ""), cellState)
        );
        const mc = markCell(el("td", null, errText && !isPending ? "stk-warn" : "stk-muted"), cellState);
        if (isPending) {
          mc.textContent = isField ? "Solving 2D…" : "Comparing 2D…";
        } else if (errText) {
          mc.textContent = errText;
          mc.title = errText;
        } else if (ok) {
          mc.append(el("span", R.model));
          if (v.solver === "field-solver" && Number.isFinite(v.deltaPct)) {
            mc.append(el("span", " (" + fmtDelta(v.deltaPct) + ")", "stk-imp-delta"));
          } else if (cmp && v.z > 0) {
            const cmpDelta = (cmp.z - v.z) / v.z * 100;
            mc.append(el("span", " · 2D " + cmp.z.toFixed(1) + " Ω (" + fmtDelta(cmpDelta) + ")", "stk-imp-delta"));
          } else if (cErr) {
            mc.append(el("span", " · 2D err", "stk-warn"));
            mc.title = cErr;
          }
        }
        tr.append(mc);
        tb.append(tr);
      }
      impWide.append(t);
      if (shown) {
        const xs = el("div", null, "stk-xsec-wrap"); xs.append(crossSection(sub, p, shown));
        const facts = el("dl", null, "stk-imp-values"), row = (k, val) => facts.append(el("dt", k), el("dd", val));
        const R = shown.result;
        row("Width range for ±" + p.tolerance + " %", show(shown.minWidth) + " – " + show(shown.maxWidth) + " " + unit);
        if (shown.window < p.tolerance) row("DRC warns outside ±" + round(shown.window, 2) + " %", show(shown.warnMinWidth) + " – " + show(shown.warnMaxWidth) + " " + unit);
        if (diff) row("Gap range", show(shown.minGap) + " – " + show(shown.maxGap) + " " + unit);
        if (Number.isFinite(R.zcommon)) row("Zcommon", R.zcommon.toFixed(1) + " Ω");
        const lc = R.loss?.conductor ?? R.loss?.alpha_c, ld = R.loss?.dielectric ?? R.loss?.alpha_d;
        if (Number.isFinite(lc) && Number.isFinite(ld)) {
          const fRow = round(R.loss?.fGHz ?? R.loss?.freq ?? cleaned?.freq ?? p.freq ?? 1, 4);
          row("Loss @" + fRow + " GHz", (lc * 1000).toFixed(2) + " conductor + " + (ld * 1000).toFixed(2) + " dielectric dB/m");
        }
        if (shown.solver === "field-solver") {
          if (shown.closedForm && Number.isFinite(shown.deltaPct)) {
            row("Δ vs closed-form", fmtDelta(shown.deltaPct) + " (closed-form " + shown.closedForm.z.toFixed(1) + " Ω, εeff " + shown.closedForm.eeff.toFixed(3) + ")");
          }
          if (Number.isFinite(R.c) && Number.isFinite(R.l)) {
            row("C / L", R.c.toFixed(4) + " pF/mm · " + R.l.toFixed(3) + " nH/mm");
          }
          if (diff && Number.isFinite(R.kb) && Number.isFinite(R.kf)) {
            row("Kb / Kf", (R.kb * 100).toFixed(2) + " % / " + (R.kf * 100).toFixed(2) + " %" + (Number.isFinite(R.kfPsPerMm) ? " (" + R.kfPsPerMm.toFixed(3) + " ps/mm)" : ""));
          }
          if (R.mesh) {
            row("Mesh", R.mesh.nx + " × " + R.mesh.ny + " · " + R.mesh.iterations + " iters" + (Number.isFinite(R.ms) ? " · " + R.ms + " ms" : ""));
          }
        } else if (shownCmp && shown.z > 0) {
          const cmpDelta = (shownCmp.z - shown.z) / shown.z * 100;
          row("2D Field Solver", shownCmp.z.toFixed(1) + " Ω (" + fmtDelta(cmpDelta) + " vs closed-form · εeff " + shownCmp.eeff.toFixed(3) + " · " + shownCmp.delay.toFixed(2) + " ps/mm)");
          if (Number.isFinite(shownCmp.c) && Number.isFinite(shownCmp.l)) {
            row("C / L (2D)", shownCmp.c.toFixed(4) + " pF/mm · " + shownCmp.l.toFixed(3) + " nH/mm");
          }
          if (diff && Number.isFinite(shownCmp.kb) && Number.isFinite(shownCmp.kf)) {
            row("Kb / Kf (2D)", (shownCmp.kb * 100).toFixed(2) + " % / " + (shownCmp.kf * 100).toFixed(2) + " %");
          }
          if (shownCmp.mesh) {
            row("Mesh (2D)", shownCmp.mesh.nx + " × " + shownCmp.mesh.ny + " · " + shownCmp.mesh.iterations + " iters" + (Number.isFinite(shownCmp.ms) ? " · " + shownCmp.ms + " ms" : ""));
          }
        }
        if (Array.isArray(R.warnings) && R.warnings.length) row("Note", R.warnings.join(" "));
        xs.append(facts); impWide.append(xs);
      }

      if (!opts.skipAutoSolve && isField && needsFieldSolve) {
        scheduleFieldSolve(p, {mode:"field", immediate:!!opts.immediate});
      }
    }

    // Board regions tab: the regions, bend lines and stiffeners.
    const regionsBody = el("div", null, "stk-regions");
    panels.regions.append(regionsBody);
    // One edit by WaffleRigidFlex on the draft board; what it refuses is said and changes nothing.
    function flexEdit(run, said) {
      let done;
      try {
        const board = draftDoc();
        done = run(board);
        if (done?.problem) throw Error(done.problem);
        flex = flexOf(board.stackup);
      } catch (error) {say(error.message, "error"); return false;}
      changed(); say(said ? said(done) : "", "");
      // Painted once the focus has moved on from the edited field, so Tab goes to the next one, and
      // after a click under way has landed: the press that ends an edit may be on a control in here.
      repaint = true; setTimeout(repaintRegions);
    }
    let repaint = false, pressed = false, typing = null;
    function repaintRegions() {
      // What is already typed in the next field stays: applying it, or leaving the field, paints.
      if (!repaint || pressed || typing && typing === document.activeElement || [...regionsBody.querySelectorAll("input")].some(x => globalThis.WaffleNumericFields?.draft(x))) return;
      repaint = false;
      // The keyboard stays on the same control: the add rows are kept as they are, and a table's field is found again by
      // its object and column. After a row was removed it goes to the one that took its place.
      const on = regionsBody.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
      const tr = /** @type {HTMLTableRowElement} */ (on?.closest("tr[data-row]"));
      const cell = on?.closest("td")?.cellIndex, at = tr?.rowIndex, label = tr?.closest("table").getAttribute("aria-label");
      paintRegions();
      if (!on) return;
      if (on.isConnected) {on.focus(); return;}
      const rows = [...regionsBody.querySelectorAll("table")].find(t => t.getAttribute("aria-label") === label)?.tBodies[0].rows || [];
      const row = [...rows].find(r => tr && r.dataset.row === tr.dataset.row) || rows[Math.min(at - 1, rows.length - 1)];
      (row?.cells[cell]?.querySelector("input,select,button") || regionsBody.querySelector("input"))?.focus();
    }
    regionsBody.addEventListener("input", e => {typing = e.target;}, true);
    regionsBody.addEventListener("change", () => {typing = null;}, true);
    regionsBody.addEventListener("focusout", () => {setTimeout(repaintRegions);});
    regionsBody.addEventListener("pointerdown", () => {
      pressed = true;
      const over = new AbortController(), end = () => {over.abort(); setTimeout(() => {pressed = false; repaintRegions();});};
      for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, end, {signal:over.signal, capture:true});
    });
    // Whether a region can be made flexible by choosing another substack.
    const flexible = () => mainInfo.flex || subs.some(s => s.flex);
    function splitAt(axis, value) {
      if (!Number.isFinite(value)) {say("Enter where to split the board.", "error"); return;}
      const [x0, y0, x1, y1] = RF.geometry.box(doc.outline || []);
      flexEdit(b => RF.splitRegion(b, axis === "x" ? [[value, y0], [value, y1]] : [[x0, value], [x1, value]], {defs}),
        r => "Split " + r.split.length + " region" + (r.split.length === 1 ? "" : "s") + ". " + (flexible() ? "Assign substacks below." : "To make one flexible, choose New flex… below, then give the region that substack."));
    }
    // Split by coordinate and merge: the Board regions tab's toolbar.
    const coord = (label, placeholder) => {const box = K.field({unit, label, placeholder}), input = box.querySelector("input"); input.inputMode = "decimal"; input.dataset.unit = unit; return [box, input];};
    for (const axis of ["x", "y"]) {
      const [box, i] = coord("Split at " + axis.toUpperCase() + " in " + unit);
      tools.regions.push(K.toolbarField("Split at " + axis.toUpperCase(), box), button("Split", () => splitAt(axis, parse(i.value)), "", "Split the regions crossed by a " + (axis === "x" ? "vertical" : "horizontal") + " line", {variant:"quiet", size:"sm"}));
      if (axis === "x") tools.regions.push(sep());
    }
    tools.regions.push(spacer(), button("Merge all", () => {
      flex.regions = []; keepRegions(); changed(); paintRegions();
      say("The board is one region on the main stack." + (flex.bends.length && !mainInfo.flex ? " Its bend lines stay: remove them below if the board does not bend." : ""), "");
    }, "", "Return to one region on the main stack", {variant:"quiet", size:"sm"}));
    // The regions that make one shape with this one.
    function mergeItems(g, regions) {
      const items = regions.filter(o => o.id !== g.id && RF.mergeRegions(draftDoc(), [g.id, o.id], defs).ok)
        .map(o => ({label:o.name, run:() => flexEdit(b => RF.mergeRegions(b, [g.id, o.id], defs), () => o.name + " merged into " + g.name + ", on " + g.stackName + ".")}));
      return items.length ? items : [{label:"No region touches this one", disabled:true}];
    }
    const addRows = {};
    function paintRegions() {
      regionsBody.replaceChildren();
      let res, st;
      try {st = draft(); res = RF.regionsResolved(draftDoc(), defs);} catch (error) {regionsBody.append(el("p", "Fix the layer stack first: " + error.message, "stk-warn")); return;}
      const subsList = substacks(st), warn = text => el("p", text, "stk-warn");
      const table = (label, heads) => {
        const t = el("table", null, "ui-table stk-table", {"aria-label":label}), th = el("tr"), thd = el("thead"), tb = el("tbody");
        for (const h of heads) th.append(el("th", h.replace("#", ""), h.startsWith("#") ? "is-number" : null, {scope:"col"}));
        thd.append(th); t.append(thd, tb);
        return [t, id => {const tr = el("tr", null, "stk-row", {"data-row":id}); tb.append(tr); return [tr, n => {const c = el("td"); c.append(n); tr.append(c); return c;}];}];
      };
      // A table's field: a name or other text, a length in the board's unit, or a plain number.
      /** @type {(value:string, label:string, set:(q:any) => any, kind?:string, options?:{unit?:string, placeholder?:string, optional?:boolean}) => any} */
      const txt = (value, label, set, kind = "text", {unit:suffix, placeholder, optional} = {}) => {
        const box = K.field({value, label, unit:kind === "length" ? unit : suffix, placeholder}), x = box.querySelector("input") || box;
        box.classList.add(kind === "text" ? "stk-text" : "stk-num");
        if (kind !== "text") {x.inputMode = "decimal"; if (kind === "length") x.dataset.unit = unit; else x.dataset.numericUnit = suffix ? "deg" : "";}
        if (optional) WaffleLazy.numericField(x, {optional});
        x.onchange = () => {
          const s = x.value.trim(), q = kind === "text" ? s : kind === "length" ? parse(s || "0") : Number(s);
          if (kind !== "text" && !Number.isFinite(q)) say(label + ": enter a number.", "error");
          else if (set(q) !== false) return;
          x.value = value; // refused: the field shows what the board keeps
        };
        return box;
      };
      const removeBtn = (what, name, run) => rowActions(button("Remove", () => flexEdit(run), "", "Remove " + what + " " + name, {size:"sm"}));
      // Adding by two points: a bend line's ends or a stiffener's opposite corners.
      // The rows are made once: what is typed in them stays while the tables above are painted again.
      const byPoints = (what, from, to, text, make) => addRows[what] ??= (() => {
        const xy = ["X1", "Y1", "X2", "Y2"].map(k => coord(what + " " + k + " in " + unit, k)), pair = (a, b) => {const p = el("div", null, "stk-prop-pair"); p.append(a[0], b[0]); return p;};
        const add = button(text, () => {
          const v = xy.map(([, x]) => parse(x.value));
          if (!v.every(Number.isFinite)) {say(what + ": enter both points.", "error"); return;}
          if (flexEdit(b => make(b, v.slice(0, 2), v.slice(2))) !== false) {for (const [, x] of xy) x.value = ""; xy[0][1].focus();} // ready for the next one
        }, "", null, {size:"sm"});
        return [K.propRow(from, pair(xy[0], xy[1])), K.propRow(to, pair(xy[2], xy[3])), K.propRow("", add)];
      })();

      regionsBody.append(el("p", "Board regions split the outline; each uses one substack. Draw split lines, bend lines and stiffeners on the board with Design › Board planning, or enter them here."));
      const [t, regionRow] = table("Board regions", ["Region", "Substack", "#Area", "Copper layers", "#Thickness", "Stays flat", "Notes", ""]);
      for (const g of res.regions) {
        const [tr, td] = regionRow(g.id), names = g.stiffeners.map(x => x.side + " stiffener " + show(x.thickness) + " " + unit);
        td(txt(g.name, "Region name", q => flexEdit(b => RF.setRegions(b, RF.regions(b).map(r => r.id === g.id ? {...r, name:q.slice(0, 80) || r.name} : r), defs))));
        td(K.select(subsList.map(x => [x.id, stackLabel(x)]), {value:g.stack, label:"Substack of " + g.name, onChange:v => flexEdit(b => {RF.assignStack(b, g.id, v, defs);})}));
        tr.append(el("td", g.area.toFixed(1) + " mm²", "is-number"), el("td", g.copper.join(", ")), el("td", show(g.thickness) + " " + unit, "is-number"));
        // One region stays flat and the rest fold around it (flex-fold.js); without a choice it is the largest rigid one.
        const flat = K.checkbox("", {checked:g.fixed, onChange:v => flexEdit(b => RF.fixRegion(b, g.id, v, defs))}).querySelector("input");
        flat.setAttribute("aria-label", g.name + " stays flat when the board folds"); td(flat);
        flat.disabled = !g.fixed && (res.regions.length < 2 || g.flex && res.regions.some(x => !x.flex));
        tr.append(el("td", [g.flex ? "Flex" : "Rigid", ...names].join(" · ")));
        td(res.regions.length > 1 ? rowActions(K.menuButton("Merge with", () => mergeItems(g, res.regions), {title:"Merge " + g.name + " with a region beside it"})) : "");
      }
      const regions = K.section("Regions", {actions:res.regions.length > 1 && !flexible() ? [button("New flex…", newSub, "", newFlexBtn.title, {ariaLabel:"New flex…", variant:"quiet", size:"sm"})] : []}, t);
      if (gone.length) regions.append(warn("Outside the board outline, and dropped when you save: " + gone.join(", ") + "."));
      if (!res.coverage.ok) regions.append(warn("Regions cover " + res.coverage.regionArea.toFixed(1) + " of " + res.coverage.outlineArea.toFixed(1) + " mm². Redo the splits so every area has exactly one region."));

      const [bt, bendRow] = table("Bend lines", ["Name", "Region", "From", "To", "Angle", "Inside radius", "Zone width", "Fold order", "Dynamic", "Minimum radius", ""]);
      bt.classList.add("stk-bends");
      const bends = K.section("Bend lines", {}, bt), r = RF.bendRatios(doc, project), xy = p => show(p[0]) + ", " + show(p[1]);
      for (const b of res.bends) {
        const [tr, td] = bendRow(b.id), set = k => q => flexEdit(board => {RF.editBend(board, b.id, {[k]:q}, defs);}), own = flex.bends.find(x => x.id === b.id);
        td(txt(b.name, "Bend name", q => set("name")(q || b.name)));
        tr.append(el("td", res.regions.find(g => g.id === b.region)?.name || "Outside"), el("td", xy(b.a)), el("td", xy(b.b)));
        td(txt(String(b.angle), "Bend angle", set("angle"), "number", {unit:"°"}));
        td(txt(show(b.radius), "Inside bend radius", set("radius"), "length"));
        // Without a width of its own the zone is as wide as the bend needs, which the empty field shows.
        td(txt(own.width ? show(own.width) : "", "Bend zone width", set("width"), "length", {placeholder:showAuto(b.width), optional:true}));
        // Fold order (flex-fold.js): lower folds first in the 3D view; empty folds with the first group.
        td(txt(b.order ? String(b.order) : "", "Fold order", q => set("order")(q || null), "number", {optional:true}));
        const dyn = K.checkbox("", {checked:b.dynamic, onChange:set("dynamic")}).querySelector("input");
        dyn.setAttribute("aria-label", "Dynamic flexing"); td(dyn);
        const need = b.flex ? RF.minBendRadius(b.thickness, b.copperCount, b.dynamic, r) : null;
        tr.append(el("td", need ? show(need.radius) + " " + unit + " (" + need.ratio + "×)" : b.region ? "Rigid region" : "—", need && Math.min(b.radius, b.zoneRadius) + 1e-6 < need.radius ? "stk-warn" : "",
          need ? {title:need.ratio + " times the region's " + show(b.thickness) + " " + unit + " thickness"} : undefined));
        td(removeBtn("bend", b.name, board => {RF.removeBend(board, b.id);}));
        if (b.zoneRadius + 1e-6 < b.radius) bends.append(warn(b.name + ": a " + show(b.width) + " " + unit + " zone bends the board to an inside radius of " + show(round(b.zoneRadius, 3)) + " " + unit + ", not " + show(b.radius) + " " + unit + ". That radius needs a zone of " + show(round(b.arcLength, 3)) + " " + unit + "."));
      }
      const stiff = res.bends.filter(b => b.region && !b.flex);
      if (stiff.length) bends.append(warn(stiff.map(b => b.name).join(", ") + (stiff.length === 1 ? " lies" : " lie") + " in a rigid region, which does not bend. Remove " + (stiff.length === 1 ? "it" : "them") + ", or give the region a flex substack."));
      if (!res.bends.length) bends.append(K.empty({title:"No bend lines", text:"Draw one on the board, or add one by its two ends."}));
      bends.append(...byPoints("Bend line", "From", "To", "Add bend", (board, a, b) => RF.addBend(board, {a, b}, defs, project)));

      const [vt, stiffRow] = table("Stiffeners", ["Name", "Side", "Material", "Thickness", "#Size", ""]), stiffeners = K.section("Stiffeners", {}, vt);
      for (const s of flex.stiffeners) {
        const [tr, td] = stiffRow(s.id), set = k => q => flexEdit(board => {RF.editStiffener(board, s.id, {[k]:q}, defs);}), [x0, y0, x1, y1] = RF.geometry.box(s.points);
        td(txt(s.name, "Stiffener name", q => set("name")(q || s.name)));
        td(K.select(["Top", "Bottom"], {value:s.side, label:"Side of " + s.name, onChange:set("side")}));
        td(txt(s.material, "Stiffener material", q => set("material")(q || s.material)));
        td(txt(show(s.thickness), "Stiffener thickness", set("thickness"), "length"));
        tr.append(el("td", show(x1 - x0) + " × " + show(y1 - y0) + " " + unit, "is-number"));
        td(removeBtn("stiffener", s.name, board => {RF.removeStiffener(board, s.id);}));
      }
      if (!flex.stiffeners.length) stiffeners.append(K.empty({title:"No stiffeners", text:"Draw an outline on the board, or add a rectangle by two corners. A stiffener layer in a substack covers its whole region instead."}));
      const {material, thickness} = blank("Stiffener");
      stiffeners.append(...byPoints("Stiffener", "Corner", "Opposite corner", "Add stiffener", (board, a, b) =>
        RF.addStiffener(board, {side:"Bottom", material, thickness, points:[a, [b[0], a[1]], b, [a[0], b[1]]]}, defs)));
      regionsBody.append(regions, bends, stiffeners);
    }

    // A tab shows its panel as the dialog's body and its commands on the toolbar band.
    function select(id) {
      if (tab === "impedance" && id !== "impedance") cancelFieldSolve();
      tab = id;
      for (const [k, nodes] of Object.entries(tools)) for (const n of nodes) n.hidden = k !== id;
      if (d) {d.querySelector(".ui-tabs[data-strip]")?.select?.(id); d.update({body:[panels[id]]});}
      if (id === "stackup") paintViaColumn();
      if (id === "vias") paintVias();
      if (id === "impedance") paintImpedance();
      if (id === "regions") paintRegions();
    }

    function commit() {
      if (ctx.isCurrent?.() === false) {say("The board changed. Reopen the layer stack manager.", "error"); return false;}
      const layers = rows.map(r => ({...r.layer, source:isCopper(r.layer) ? r.orig ?? undefined : undefined}));
      const cu = copperRows(), drill = pairs.map(p => ({from:keyAt(cu.indexOf(p.a), cu.length), to:keyAt(cu.indexOf(p.b), cu.length)}));
      const bdPairs = serializeBdPairs(cu);
      const movesByKey = {};
      for (const [k, r] of moves) if (r.orig) movesByKey[k] = r.orig;
      const result = plan(doc, defs, layers, {moves:movesByKey, drillPairs:drill, backdrillPairs:bdPairs, project, extras:extras(), source:stackSource});
      if (!result.ok) {select("stackup"); say(result.problems.join(" "), "error"); return false;}
      let moved = 0;
      const touched = [{doc, items:[], fields:["sourceRuleLayers"]}];
      try {
        Waffle.editOrThrow(ctx, () => {
          moved = apply(doc, defs, result, touched);
          if (pendingRuleLayers !== undefined) {
            if (pendingRuleLayers && Object.keys(pendingRuleLayers).length) doc.sourceRuleLayers = JSON.parse(JSON.stringify(pendingRuleLayers));
            else delete doc.sourceRuleLayers;
          } else if (doc.sourceRuleLayers) {
            const keptOrig = new Set(rows.filter(r => isCopper(r.layer) && r.orig).map(r => r.orig));
            const remapped = [...result.map].some(([a, b]) => a !== b) || Object.values(doc.sourceRuleLayers).some(v => v != null && !keptOrig.has(v));
            if (remapped) {
              const nextMap = {};
              for (const [k, v] of Object.entries(doc.sourceRuleLayers)) {
                nextMap[k] = v != null && keptOrig.has(v) ? (result.map.get(v) ?? v) : null;
              }
              doc.sourceRuleLayers = nextMap;
            }
          }
        }, undefined, () => touched);
      }
      catch (error) {say(error.message, "error"); return false;}
      ctx.info?.("Layer stack saved · " + copperOf(result.stackup).length + " copper layers · " + both(total(result.stackup)) + (result.stackup.substacks ? " · " + (result.stackup.substacks.length + 1) + " substacks" : "") + (moved ? " · " + moved + " layer references updated" : ""));
      dirty = false;
    }
    // Escape asks before it drops changes, as it did; Cancel closes at once.
    let escaping = false;
    const cancel = {label:"Cancel", role:"dismiss", run:() => {const ask = escaping && dirty; escaping = false; if (ask && !confirmDiscard()) return false;}};
    function confirmDiscard() {return typeof confirm !== "function" || confirm("Discard the layer stack changes?");}
    const preImport = ctx.importStackup || ctx.importedStack;
    if (preImport) {
      try {loadImportedStack(preImport, {initial:true});}
      catch (error) {say(error?.message || String(error), "error");}
    }
    paintSubBar(); paintRows();
    const first = ctx.tab && panels[ctx.tab] ? ctx.tab : "stackup";
    select(first);
    d = WaffleShell.dialog({title:"Layer stack manager · " + (doc.name || "Board"), size:"large", height:680, labelWidth:96, className:"stk-dialog", badges, headActions:[importBtn, presetsBtn],
      tabs:{items:TABS, value:first, onChange:select}, toolbar:Object.values(tools).flat(), body:[panels[first]], status:statusLine(),
      initialFocus:() => tbody.querySelector('[aria-selected="true"]'),
      actions:[cancel, {label:"Save stackup", role:"primary", default:false, run:commit}],
      onClose:() => {dialogClosed = true; cancelFieldSolve();}});
    const closeRequest = () => {escaping = true; setTimeout(() => {escaping = false;});};
    d.addEventListener("keydown", e => {if (e.key === "Escape") closeRequest();}, true);
    d.addEventListener("cancel", closeRequest, true);
    paintViaColumn();
    const why = unreadable(doc), {skipped} = RF.regionsResolved(doc, defs);
    if (skipped) say("Not shown here, and kept when you save, because this version of Waffle cannot read the shape: " + skipped + ".", "error");
    if (why) say(why + " The stack shown is derived from the board, and the saved one can't be changed here.", "error");
    return d;
  }

  return Object.freeze({open});
})();
