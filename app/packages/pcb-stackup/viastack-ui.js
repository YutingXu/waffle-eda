"use strict";
// Via stack user interface: the Via stack dialog of the selected vias and the Via templates library, with the stack editor
// both share. The engine is WaffleViaStack (viastack.js), which the workers and the MCP server load without this file;
// app/lazy.js loads this file after it.
//   open(ctx)             the selected vias, or the template library with none selected
//   templatesDialog(ctx)  the template library
globalThis.WaffleViaStackUI = (() => {
  const {EPS, MODES, SHAPES, IPC, IPC_IDS, BUILTIN, FIELDS, TEMPLATES, plain, round, copy, spanOf, keysOf, layersIn, modeOf, setMode, sync, ipcOf, ipcCode, ipcApplies,
    backdrilled, backdrillsOf, defaultBackdrillStop, patchBackdrillSide, setBackdrillSide, isMicrovia, physical, validate, section, describe,
    cleanTemplate, applyTemplate, fromVia, cleanLibrary, readLibrary, templates, find, addTemplate} = globalThis.WaffleViaStack;

  // ---------------------------------------------------------------- dialogs
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  function unitsFor(ctx) {
    const U = globalThis.Waffle?.units, unit = U ? U.normal(ctx.project?.units) : "mm";
    return {unit, show:mm => U ? String(U.value(mm, unit)) : String(round(mm)), parse:t => U ? U.parse(t, unit) : Number(t),
      fmt:mm => U ? U.format(mm, unit, unit === "mil" ? 1 : 3) : round(mm) + "mm"};
  }
  // The stack editor shared by the Via stack dialog and the template library: the settings rail beside the
  // cross-section stage (the library's rail and stage). state: a via-like object edited in place. A read-only editor
  // draws its controls disabled. opt.header heads the rail; opt.kit is the UI kit its caller loaded. Returns {node, paint}.
  function stackEditor(state, ctx, onChange, opt = {}) {
    const K = opt.kit, doc = ctx.doc, defs = ctx.defs, u = unitsFor(ctx), keys = keysOf(doc, state, defs), readOnly = !!opt.readOnly;
    const node = el("div", null, "ui-split-workspace vs-editor"), side = el("div", null, "ui-workspace-controls"), blocks = el("div");
    const stage = el("div", null, "ui-workspace-stage");
    const stageChip = K.badge("");
    const well = el("div", null, "ui-cad-well vs-section", {"data-face":"paper"}), metrics = el("div", null, "ui-stat-grid vs-metrics"), msgs = el("div", null, null, {"aria-live":"polite"});
    stage.append(K.section("Cross-section", {actions:[stageChip]}, well, metrics), msgs);
    if (opt.header) blocks.append(opt.header);
    side.append(blocks); node.append(side, stage);
    const changed = () => {if (readOnly) return; onChange?.(); paint();};
    // A length in the board's unit, inside its field.
    const length = (get, set, o = {}) => {
      const box = K.field({value:get() == null ? "" : u.show(get()), unit:u.unit, placeholder:o.placeholder, disabled:readOnly, label:o.label}), i = box.querySelector("input");
      i.classList.add("ui-field-number"); i.inputMode = "decimal"; i.dataset.unit = u.unit;
      i.onchange = () => {
        if (readOnly) return;
        const t = i.value.trim();
        if (!t && o.optional) {set(null); changed(); return;}
        const v = u.parse(t);
        if (!Number.isFinite(v) || v < (o.min ?? 0)) {i.value = get() == null ? "" : u.show(get()); i.setCustomValidity?.("Enter a length"); return;}
        i.setCustomValidity?.(""); set(round(v)); changed(); i.value = u.show(get());
      };
      return box;
    };
    const select = (options, value, label) => K.select(options, {value, label, disabled:readOnly});
    // A captioned on/off: the caption names it, the box stands alone (its qualifier is the row's help).
    const box = (checked, onChange) => {const c = K.checkbox("", {checked, disabled:readOnly, onChange}).querySelector("input"); return c;};
    const cap = s => s ? s[0].toUpperCase() + s.slice(1) : "";
    function paint() {
      const r = validate(state, doc, {defs, project:ctx.project, rules:opt.rules});
      const t = ipcOf(state);
      stageChip.textContent = t.id === "none" ? cap(r.microvia ? "Microvia" : r.kind) : "IPC-4761 " + ipcCode(state);
      well.innerHTML = section(state, doc, defs, {format:u.fmt});
      const minRing = r.rings.filter(x => x.ring != null).reduce((m, x) => Math.min(m, x.ring), Infinity);
      const metric = (lbl, val, bad) => {
        const cell = el("div", null, "ui-stat-cell"), value = el("span", val, "ui-stat-value");
        if (bad) value.dataset.tone = "danger";
        cell.append(el("span", lbl, "ui-stat-label"), value);
        return cell;
      };
      metrics.replaceChildren(
        metric("Aspect ratio", Number.isFinite(r.aspect) ? r.aspect.toFixed(2) + ":1" : "—", r.aspect > r.maxAspect + EPS),
        metric("Annular ring", Number.isFinite(minRing) ? u.fmt(minRing) : "—", r.messages.some(m => m.code === "ring" || m.code === "land")),
        metric("Barrel", u.fmt(r.depth), false));
      // One notice, the most severe first; what is said of several layers is said once and lists them.
      const tone = {error:"danger", warning:"warning", info:"info"}, levels = Object.keys(tone), said = new Map();
      for (const m of r.messages) {
        const text = Waffle.units.told(m, "text", u.unit), [before, after] = m.layer ? text.split(" on " + m.layer + " ") : [text], key = JSON.stringify([m.level, before, after]);
        if (!said.has(key)) said.set(key, {level:m.level, before, after, layers:[]});
        if (after != null) said.get(key).layers.push(m.layer);
      }
      const lines = [...said.values()].sort((a, b) => levels.indexOf(a.level) - levels.indexOf(b.level));
      const words = lines.map(m => m.after == null ? m.before : m.before + " on " + new Intl.ListFormat("en-GB").format(m.layers) + " " + m.after);
      const clean = !lines.some(m => m.level !== "info");
      if (clean) words.unshift("No problems: rings " + (r.rings.filter(x => x.ring != null).map(x => u.fmt(x.ring)).join(", ") || "—") + "; aspect " + (Number.isFinite(r.aspect) ? r.aspect.toFixed(2) : "—") + ":1 (limit " + r.maxAspect + ":1).");
      msgs.replaceChildren(K.notice({tone:clean ? "success" : tone[lines[0].level], ...(words.length > 1 ? {items:words} : {text:words[0]})}));
      table();
    }
    // Dimensions and span.
    const spanOpts = [...keys.map(k => [k, k]), ...spanOf(state).filter(k => !keys.includes(k)).map(k => [k, k + " (not in stack)"])];
    const from = select(spanOpts, spanOf(state)[0], "Start layer"), to = select(spanOpts, spanOf(state)[1], "End layer");
    const setSpan = () => {
      if (readOnly) return;
      const a = from.value, b = to.value;
      if (a === b) {to.value = spanOf(state)[1]; from.value = spanOf(state)[0]; return;}
      if (a === keys[0] && b === keys.at(-1)) {delete state.fromLayer; delete state.toLayer;} else {state.fromLayer = a; state.toLayer = b;}
      if (modeOf(state) !== "simple") setMode(state, modeOf(state), keys);
      changed();
    };
    from.onchange = to.onchange = setSpan;
    const spanBox = el("div", null, "vs-span");
    spanBox.append(from, el("span", "→", "vs-arrow"), to);
    const drillRow = K.propRow("Drill", length(() => state.drill, v => {state.drill = v;}, {min:.01, placeholder:"Drill", label:"Drill"}));
    const diaRow = K.propRow("Pad diameter", length(() => state.diameter, v => {state.diameter = v;}, {min:.01, placeholder:"Pad", label:"Pad diameter"}));
    const simpleShape = select(SHAPES, state.shape || "round");
    simpleShape.onchange = () => {if (readOnly) return; if (simpleShape.value === "round") delete state.shape; else state.shape = simpleShape.value; changed();};
    const shapeRow = K.propRow("Pad shape", simpleShape);
    const MODE_WORDS = {simple:"Simple", tmb:"Top-Mid-Bot", full:"Full stack"};
    const modeSeg = K.segmented(MODES.map(([m]) => [m, MODE_WORDS[m]]), {value:modeOf(state), label:"Pad stack mode", onChange:m => {setMode(state, m, keys); changed(); syncModes();}});
    modeSeg.classList.add("vs-modes");
    for (const b of modeSeg.children) {b.title = MODES.find(([m]) => m === b.value)[1]; b.disabled = readOnly;}
    const tbl = el("table", null, "ui-table vs-table", {"aria-label":"Pad per layer", "data-tight":""});
    const syncModes = () => {
      const mode = modeOf(state);
      modeSeg.select(mode);
      diaRow.hidden = mode !== "simple";
      shapeRow.hidden = mode !== "simple";
      tbl.hidden = mode === "simple";
    };
    const micro = box(isMicrovia(state, keys), on => {if (readOnly) return; state.microvia = on; changed();});
    blocks.append(K.section("Dimensions and span", {}, K.propRow("Layer span", spanBox), drillRow, diaRow, shapeRow, K.propRow("Pad stack", modeSeg), tbl,
      K.propRow("Laser microvia", micro, {help:"Single dielectric."})));
    function table() {
      const mode = modeOf(state), span = layersIn(state, keys);
      if (mode === "simple") {tbl.replaceChildren(); return;}
      const rows = mode === "tmb" ? [[span[0], "Top"], ["Middle", "Mid"], [span.at(-1), "Bottom"]] : span.map(k => [k, k]);
      tbl.replaceChildren();
      const h = el("tr");
      for (const t of ["Layer", "Diameter", "Shape", "Ring"]) h.append(el("th", t, null, {scope:"col"}));
      const thead = el("thead"); thead.append(h); const body = el("tbody"); tbl.append(thead, body);
      for (const [label, key] of rows) {
        if (mode === "tmb" && key === "Mid" && span.length < 3) continue;
        const tr = el("tr"), row = key ? state.padStack?.[key] : null, d = row?.diameter ?? state.diameter;
        const layerFor = key === "Top" && mode === "tmb" ? span[0] : key === "Bottom" && mode === "tmb" ? span.at(-1) : key === "Mid" ? span[1] : key;
        const cut = layerFor && backdrilled(state, layerFor);
        const dia = length(() => d, v => {
          if (!(v > 0)) return;
          if (!key) state.diameter = v; else {(state.padStack ||= {})[key] = {...state.padStack[key], diameter:v}; sync(state, keys);}
        }, {label:"Diameter on " + label, min:1e-9});
        const shape = select(SHAPES, (key ? row?.shape : state.shape) || "round", "Shape on " + label);
        shape.onchange = () => {
          if (readOnly) return;
          if (!key) {if (shape.value === "round") delete state.shape; else state.shape = shape.value;}
          else {
            const r = (state.padStack ||= {})[key] || (state.padStack[key] = {diameter:d});
            if (shape.value === "round") delete r.shape; else r.shape = shape.value;
          }
          changed();
        };
        const ring = round((d - (state.drill || 0)) / 2), bare = cut || !(d > 0);
        tr.append(el("td", label + (cut ? " · cut" : ""), cut ? "vs-bad" : ""), wrapTd(dia), wrapTd(shape), el("td", bare ? "—" : u.fmt(ring), !bare && ring <= 0 ? "vs-bad" : ""));
        body.append(tr);
      }
    }
    const wrapTd = n => {const td = el("td"); td.append(n); return td;};
    // Protection (IPC-4761), tenting and via-in-pad.
    const ipc = select(IPC_IDS.map(id => [id, IPC[id].label]), ipcOf(state).id);
    const sidesSel = select([["both", "Both sides (-b)"], ["top", "Top only (-a)"], ["bottom", "Bottom only (-a)"]], state.ipcSides || "both");
    const sidesRow = K.propRow("Applied sides", sidesSel);
    const tents = {};
    const maskRow = s => {
      const sel = select([["", "Follow output"], ["tented", "Tented"], ["open", "Open"]], typeof state.tent?.[s] === "boolean" ? (state.tent[s] ? "tented" : "open") : "");
      sel.onchange = () => {
        if (readOnly) return;
        state.tent = {...(state.tent || {})};
        if (!sel.value) delete state.tent[s]; else state.tent[s] = sel.value === "tented";
        if (!Object.keys(state.tent).length) delete state.tent;
        changed();
      };
      tents[s] = sel;
      return K.propRow(s === "top" ? "Top mask" : "Bottom mask", sel);
    };
    const topMaskRow = maskRow("top"), botMaskRow = maskRow("bottom");
    const syncIpc = () => {
      const t = ipcOf(state);
      sidesRow.hidden = !t.sided;
      for (const s of ["top", "bottom"]) tents[s].disabled = readOnly || (t.covered && ipcApplies(state, s));
    };
    ipc.onchange = () => {if (readOnly) return; if (ipc.value === "none") {delete state.ipc4761; delete state.ipcSides;} else state.ipc4761 = ipc.value; syncIpc(); changed();};
    sidesSel.onchange = () => {if (readOnly) return; state.ipcSides = sidesSel.value; syncIpc(); changed();};
    const vip = box(!!state.viaInPad, on => {if (readOnly) return; if (on) state.viaInPad = true; else delete state.viaInPad; changed();});
    blocks.append(K.section("Protection (IPC-4761)", {}, K.propRow("IPC-4761 type", ipc), sidesRow, topMaskRow, botMaskRow, K.propRow("Via-in-pad", vip, {help:"Requires Type VII."})));
    // Back-drill: one caption for the two sides, each with its stop layer, stub and tool when ticked.
    const bdRows = [];
    for (const side of ["top", "bottom"]) {
      const curSide = () => backdrillsOf(state).find(b => b.side === side) || null;
      const defaultStop = defaultBackdrillStop(keys, side), cur = curSide(), Side = side === "top" ? "Top" : "Bottom";
      const stopOpts = keys.map(k => [k, "Keep " + k]);
      if (cur?.toLayer && !keys.includes(cur.toLayer)) stopOpts.push([cur.toLayer, "Keep " + cur.toLayer + " (not in stack)"]);
      const stopSel = select(stopOpts, cur?.toLayer || defaultStop, Side + " stop layer (stays connected)");
      const sideFields = el("div");
      const writeSide = patch => {
        if (readOnly) return;
        const c = curSide();
        patchBackdrillSide(state, side, patch, c?.toLayer || stopSel.value || defaultStop);
        changed();
      };
      const on = K.checkbox(side === "top" ? "From top" : "From bottom", {checked:!!cur, disabled:readOnly, onChange:checked => {
        if (readOnly) return;
        if (checked) writeSide({});
        else {setBackdrillSide(state, side, null); changed();}
        sideFields.hidden = !checked;
      }});
      stopSel.onchange = () => writeSide({toLayer:stopSel.value});
      sideFields.append(K.propRow("Stop layer", stopSel), K.propRow("Max stub", length(() => curSide()?.stubMax ?? .2, v => writeSide({stubMax:v}), {placeholder:"Stub", label:Side + " max stub"})),
        K.propRow("Tool ⌀", length(() => curSide()?.diameter ?? null, v => writeSide({diameter:v}), {optional:true, placeholder:"Auto", label:Side + " tool ⌀"})));
      sideFields.hidden = !cur;
      bdRows.push(K.propRow(side === "top" ? "Back-drill" : "", on), sideFields);
    }
    blocks.append(K.section("Back-drill", {}, ...bdRows));
    syncModes(); syncIpc(); paint();
    return {node, paint};
  }

  // Via stack dialog for the selected vias (Altium's via Properties panel).
  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") {ctx.info?.("Open a board layout to edit via stacks."); return null;}
    const ids = new Set(ctx.via ? [ctx.via.id] : ctx.selection?.() || []);
    const selected = () => ctx.doc.items.filter(i => i.kind === "via" && ids.has(i.id)), vias = selected();
    if (!vias.length) return templatesDialog(ctx);
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return null;
    const state = JSON.parse(JSON.stringify(vias[0]));
    const list = templates(doc, ctx.project);
    const tplSel = K.select([["", "No template"], ...list.map(t => [t.id, t.name + (t.source === "builtin" ? " (stock)" : t.source === "project" ? " (project)" : "")])], {value:state.template && find(doc, state.template, ctx.project) ? state.template : ""});
    let d = null;
    // Editing the construction detaches the via from its template.
    const mount = () => {
      const editor = stackEditor(state, ctx, () => {delete state.template; tplSel.value = "";}, {kit:K});
      if (vias.length > 1) editor.node.querySelector(".ui-workspace-controls > div").prepend(el("p", "Edits apply to all."));
      return editor.node;
    };
    tplSel.onchange = () => {
      const t = find(ctx.doc, tplSel.value, ctx.project);
      if (t) applyTemplate(state, t); else delete state.template;
      d.update({body:[mount()]}); tplSel.value = t ? t.id : "";
    };
    const saveAs = K.button("Save as template…", {size:"sm", title:"Store this construction as a board via template", run:async () => {
      const files = await WaffleLazy.need("WaffleEditorFiles");
      files.promptValue("Template name", "Via " + round(state.diameter) + "/" + round(state.drill), saveTemplate, "Save");
    }});
    const saveTemplate = name => {
      if (!d.open || ctx.isCurrent?.() === false) return;
      try {let t; Waffle.editOrThrow(ctx, () => {t = addTemplate(ctx.doc, fromVia(state, {name}));}, undefined, TEMPLATES(ctx.doc)); state.template = t.id; tplSel.add(new Option(t.name, t.id)); tplSel.value = t.id; ctx.info?.("Template " + t.name + " saved on the board");}
      catch (e) {ctx.info?.(Waffle.units.told(e, "message", unitsFor(ctx).unit));}
    };
    const library = K.button("Via templates…", {size:"sm", title:"Open the via template library", run:() => {d.close(); templatesDialog(ctx);}});
    const apply = () => {
      if (!(state.drill > 0) || !(state.diameter > state.drill)) {ctx.info?.("The diameter must exceed the drill."); return false;}
      const doc = ctx.doc, vias = selected();
      if (!vias.length) {ctx.info?.("These vias are no longer on the board."); return false;}
      try {
        Waffle.editOrThrow(ctx, () => {
          for (const v of vias) {
            for (const k of [...FIELDS, "template"]) {if (k === "diameter" || k === "drill") {v[k] = state[k]; continue;} if (state[k] === undefined) delete v[k]; else v[k] = copy(state[k]);}
            if (modeOf(v) !== "simple") sync(v, keysOf(doc, v, ctx.defs));
          }
        }, undefined, [{doc, items:vias}]);
        ctx.info?.("Via stack applied to " + vias.length + " via" + (vias.length === 1 ? "" : "s"));
      } catch (e) {ctx.info?.(Waffle.units.told(e, "message", unitsFor(ctx).unit)); return false;}
    };
    d = WaffleShell.dialog({title:"Via stack · " + (vias.length === 1 ? vias[0].net || "(no net)" : vias.length + " vias"), size:"large", height:720, labelWidth:120, className:"vs-dialog",
      toolbar:[K.toolbarField("Template", tplSel), saveAs, "->", library], body:[mount()], initialFocus:tplSel,
      actions:[{label:"Cancel", role:"dismiss"}, {label:"Apply", role:"primary", default:false, run:apply}]});
    return d;
  }

  // Via template library (Design › Via templates…): the template tree beside the shared stack editor.
  async function templatesDialog(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") {ctx.info?.("Open a board layout to manage via templates."); return null;}
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return null;
    const u = unitsFor(ctx), P = physical(doc, ctx.defs);
    const stored = () => ctx.doc.viaTemplates;
    let lib = cleanLibrary(plain(stored()) ? stored() : null), unchanged = WaffleProjectSession.holdValue(stored), dirty = false, d = null;
    const all = () => [...lib.list.map(t => Object.defineProperty({...t}, "source", {value:"board"})), ...templates(null, ctx.project).filter(t => !lib.list.some(x => x.id === t.id))];
    let current = lib.list[0]?.id || BUILTIN[0].id, query = "";
    const collapsed = new Set();
    const newBtn = K.button("New template", {variant:"quiet", size:"sm", title:"Create a new board via template", run:() => {const t = cleanTemplate({name:uniqueName("New via"), diameter:.6, drill:.3}); lib.list.push(t); current = t.id; touch();}});
    const importBtn = K.button("Import…", {variant:"quiet", size:"sm", run:async () => {
      try {
        const text = await loadText(ctx, [".waffle-vias", ".json"]); if (text == null || ctx.isCurrent?.() === false) return;
        const inc = readLibrary(text);
        for (const t of inc.list) {lib.list = lib.list.filter(x => x.id !== t.id); lib.list.push(t);}
        touch(); ctx.info?.(WaffleI18n.plural(inc.list.length, "via template") + " imported");
      } catch (e) {ctx.info?.(Waffle.units.told(e, "message", unitsFor(ctx).unit));}
    }});
    const exportBtn = K.button("Export…", {variant:"quiet", size:"sm", run:() => {
      saveText(ctx, (doc.name || "board").replace(/[\\/:*?"<>|]/g, "-") + ".waffle-vias", JSON.stringify({format:"atrium-via-templates", version:1, ...cleanLibrary(lib)}, null, 2)).catch(e => ctx.info?.(e.message));
    }});
    // The template tree beside the editor; the splitter on the side list's edge resizes it.
    const side = el("div", null, "ui-manager-side vs-nav"), tree = el("div", null, "ui-list ui-manager-side-list", {role:"tree", "data-wrap":"", "aria-label":"Via templates"});
    const search = K.search({placeholder:"Filter templates", label:"Filter via templates", onInput:value => {query = value.trim().toLowerCase(); paintList();}});
    const main = el("div", null, "ui-manager-main"), body = el("div", null, "ui-split-manager vs-lib-body");
    let navW = 244;
    const applyW = w => {navW = Math.round(Math.max(180, Math.min(380, w))); body.style.setProperty("--ui-manager-side", navW + "px"); splitter.setAttribute("aria-valuenow", String(navW));};
    const splitter = K.splitter({label:"Resize templates list", onResize:dx => applyW(navW + dx)});
    splitter.classList.add("vs-splitter");
    splitter.setAttribute("aria-valuemin", "180"); splitter.setAttribute("aria-valuemax", "380"); applyW(navW);
    splitter.addEventListener("dblclick", () => applyW(244));
    side.append(search, tree, splitter); body.append(side, main);
    function uniqueName(base) {const names = new Set(all().map(t => t.name.toLowerCase())); let n = base, i = 2; while (names.has(n.toLowerCase())) n = base + " " + i++; return n;}
    function touch() {dirty = true; paintList(); paintDetail();}
    function shortMeta(t) {
      if (t.ipc4761 && t.ipc4761 !== "none") return "IPC " + ipcCode(t);
      return round(t.diameter) + "/" + round(t.drill);
    }
    const ids = new Set(ctx.selection?.() || []), selected = () => ctx.doc.items.filter(i => i.kind === "via" && ids.has(i.id)), sel = selected();
    const applyAction = {label:"Apply to " + sel.length + " selected via" + (sel.length === 1 ? "" : "s"), role:"utility", run:() => {
      try {const tt = all().find(x => x.id === current); if (!tt) return false; commit(); const doc = ctx.doc, sel = selected(); Waffle.editOrThrow(ctx, () => {for (const v of sel) {applyTemplate(v, tt); if (modeOf(v) !== "simple") sync(v, keysOf(doc, v, ctx.defs));}}, undefined, [{doc, items:sel}]); ctx.info?.("Template " + tt.name + " applied to " + sel.length + " via" + (sel.length === 1 ? "" : "s"));}
      catch (e) {ctx.info?.(Waffle.units.told(e, "message", ctx.project?.units));}
      return false;
    }};
    const syncApply = () => {
      if (applyAction.button) applyAction.button.disabled = !sel.length || current === "__defaults__" || !all().some(x => x.id === current);
    };
    const treeRows = () => [...tree.querySelectorAll(".ui-tree-row")];
    const focusNode = id => {
      const rows = treeRows(), target = rows.find(r => r.dataset.nodeId === id) || rows[0];
      if (!target) return;
      for (const r of rows) r.tabIndex = r === target ? 0 : -1;
      target.focus();
    };
    function paintList() {
      const prevFocusId = tree.contains(document.activeElement) ? document.activeElement.closest?.(".ui-tree-row")?.dataset.nodeId : null;
      tree.replaceChildren();
      const allItems = all();
      const items = allItems.filter(t => !query || t.name.toLowerCase().includes(query) || describe(t, u.fmt).toLowerCase().includes(query));
      search.setCount(query ? items.length + " of " + allItems.length : "");
      if (query && !items.length) {
        tree.append(K.empty({title:"No matching templates", text:"Try a different name, drill size, or type.", centred:true,
          actions:[K.button("Clear filter", {size:"sm", run:() => {search.input.value = ""; query = ""; search.setCount(""); paintList(); search.input.focus();}})]}));
        return;
      }
      const makeRow = ({nodeId, parentId, depth = 0, title, meta, count, expanded, selected, onSelect}) => {
        const r = K.row({title, meta:count != null ? K.count(count) : meta, depth, expanded, selected});
        r.tabIndex = -1;
        r.dataset.nodeId = nodeId;
        if (parentId) r.dataset.parent = parentId;
        r.onclick = onSelect;
        return r;
      };
      const groups = [
        ["board", "Board templates", items.filter(t => t.source === "board")],
        ["project", "Project templates", items.filter(t => t.source === "project")],
        ["builtin", "Standard library", items.filter(t => t.source === "builtin")]
      ];
      for (const [gid, title, list] of groups) {
        if (!list.length && gid !== "board") continue;
        const isClosed = collapsed.has(gid) && !query;
        tree.append(makeRow({nodeId:"cat:" + gid, title, count:list.length, expanded:!isClosed,
          onSelect:() => {if (collapsed.has(gid)) collapsed.delete(gid); else collapsed.add(gid); paintList();}}));
        if (isClosed) continue;
        for (const t of list) {
          const row = makeRow({nodeId:"tpl:" + t.id, parentId:"cat:" + gid, depth:1, title:t.name, meta:shortMeta(t), selected:t.id === current,
            onSelect:() => {current = t.id; paintList(); paintDetail();}});
          row.dataset.pick = t.id;
          tree.append(row);
        }
      }
      // Board defaults: the via tool's and the pairs' template.
      const defHdr = makeRow({nodeId:"defaults", title:"Board defaults", expanded:true, selected:current === "__defaults__",
        onSelect:() => {current = "__defaults__"; paintList(); paintDetail();}});
      defHdr.dataset.pick = "__defaults__";
      tree.append(defHdr);
      const nameOf = id => allItems.find(t => t.id === id)?.name || "Rules";
      for (const [key, lbl, id] of [["via", "Via tool", lib.defaults.via], ["diffPair", "Diff pairs", lib.defaults.diffPair]]) {
        const sub = makeRow({nodeId:"def:" + key, parentId:"defaults", depth:1, title:lbl, meta:nameOf(id),
          onSelect:() => {current = "__defaults__"; paintList(); paintDetail();}});
        sub.dataset.pick = "__defaults__";
        tree.append(sub);
      }
      const rows = treeRows(), active = rows.find(r => r.dataset.nodeId === prevFocusId) || rows.find(r => r.getAttribute("aria-selected") === "true") || rows[0];
      if (active) active.tabIndex = 0;
      if (prevFocusId) focusNode(active?.dataset.nodeId);
    }
    tree.onkeydown = e => {
      const rows = treeRows(), row = document.activeElement?.closest?.(".ui-tree-row"), i = rows.indexOf(row);
      if (i < 0) return;
      const moveTo = target => {
        if (!target) return;
        e.preventDefault();
        if (target.dataset.pick && target.dataset.pick !== current) {current = target.dataset.pick; paintList(); paintDetail();}
        focusNode(target.dataset.nodeId);
      };
      if (e.key === "ArrowDown") moveTo(rows[Math.min(rows.length - 1, i + 1)]);
      else if (e.key === "ArrowUp") moveTo(rows[Math.max(0, i - 1)]);
      else if (e.key === "Home") moveTo(rows[0]);
      else if (e.key === "End") moveTo(rows.at(-1));
      else if (e.key === "ArrowRight" && row.hasAttribute("aria-expanded") && row.dataset.nodeId.startsWith("cat:")) {
        e.preventDefault();
        if (row.getAttribute("aria-expanded") === "false") {const gid = row.dataset.nodeId.slice(4); collapsed.delete(gid); paintList(); focusNode(row.dataset.nodeId);}
        else if (rows[i + 1]?.dataset.parent === row.dataset.nodeId) moveTo(rows[i + 1]);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (row.getAttribute("aria-expanded") === "true" && row.dataset.nodeId.startsWith("cat:")) {const gid = row.dataset.nodeId.slice(4); collapsed.add(gid); paintList(); focusNode(row.dataset.nodeId);}
        else if (row.dataset.parent) focusNode(row.dataset.parent);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const nid = row.dataset.nodeId;
        row.click();
        focusNode(nid);
      }
    };
    function duplicateCurrent() {
      const t = all().find(x => x.id === current); if (!t) return;
      const {builtin, ...rest} = t;
      const c = cleanTemplate({...rest, id:undefined, name:uniqueName(t.name + " copy")});
      lib.list.push(c); current = c.id; touch();
    }
    function deleteCurrent() {
      const before = lib.list.length;
      lib.list = lib.list.filter(x => x.id !== current);
      if (before === lib.list.length) {ctx.info?.("Standard templates cannot be deleted; duplicate them to edit."); return;}
      for (const k of ["via", "diffPair"]) if (lib.defaults[k] === current) lib.defaults[k] = null;
      for (const [c, id] of Object.entries(lib.defaults.netClasses)) if (id === current) delete lib.defaults.netClasses[c];
      current = lib.list[0]?.id || BUILTIN[0].id; touch();
    }
    function defaultsPane() {
      const opts = [["", "None (rules or stock size)"], ...all().map(t => [t.id, t.name])];
      const row = (label, value, set) => {
        const s = K.select(opts, {value:value || ""});
        s.onchange = () => {set(s.value || null); dirty = true; paintList();};
        return K.propRow(label, s);
      };
      let classes = [];
      try {classes = Object.keys(globalThis.WaffleRules?.netClasses(ctx.doc, {project:ctx.project}) || {});} catch {classes = [];}
      const rail = el("div", null, "ui-workspace-controls"), blocks = el("div");
      blocks.append(K.section("Board defaults", {},
        row("Via tool", lib.defaults.via, v => {lib.defaults.via = v;}),
        row("Differential pairs", lib.defaults.diffPair, v => {lib.defaults.diffPair = v;}),
        ...classes.map(c => row("Net class " + c, lib.defaults.netClasses[c], v => {if (v) lib.defaults.netClasses[c] = v; else delete lib.defaults.netClasses[c];})),
        ...(classes.length ? [] : [el("p", "Net classes defined in Design › Design rules get their own default here.")])));
      rail.append(blocks);
      return rail;
    }
    function paintDetail() {
      syncApply();
      if (current === "__defaults__") {main.replaceChildren(defaultsPane()); return;}
      const t = all().find(x => x.id === current);
      if (!t) {main.replaceChildren(); return;}
      const editable = t.source === "board";
      const header = el("div", null, "vs-title-row");
      if (editable) {
        const name = K.field({value:t.name, label:"Template name"});
        name.onchange = () => {const v = name.value.trim(); if (!v) {name.value = t.name; return;} const tt = lib.list.find(x => x.id === t.id); tt.name = v; dirty = true; paintList();};
        header.append(K.propRow("Name", name), K.button("Duplicate", {size:"sm", run:duplicateCurrent}), K.button("Delete", {size:"sm", run:deleteCurrent}));
      } else {
        header.append(el("h3", t.name, "ui-section-title"), K.badge(t.source === "builtin" ? "Standard · Read-only" : "Project · Read-only"),
          el("span", null, "ui-toolbar-spacer"), K.button("Duplicate to edit", {variant:"quiet", size:"sm", run:duplicateCurrent}));
      }
      const state = {kind:"via", x:0, y:0, layer:"Multi", ...JSON.parse(JSON.stringify(t))};
      const ed = stackEditor(state, ctx, () => {
        if (!editable) return;
        try {const i = lib.list.findIndex(x => x.id === t.id); const raw = {id:t.id, name:lib.list[i].name}; for (const k of FIELDS) if (state[k] !== undefined) raw[k] = copy(state[k]); lib.list[i] = cleanTemplate(raw); dirty = true; paintList();}
        catch (e) {ctx.info?.(Waffle.units.told(e, "message", ctx.project?.units));}
      }, {header, readOnly:!editable, kit:K});
      main.replaceChildren(ed.node);
    }
    function commit() {
      if (!dirty) return;
      if (!unchanged()) throw Error("The board's via templates changed. Reopen Via templates.");
      const next = cleanLibrary(lib), doc = ctx.doc;
      Waffle.editOrThrow(ctx, () => {doc.viaTemplates = next;}, undefined, TEMPLATES(doc));
      unchanged = WaffleProjectSession.holdValue(stored); dirty = false;
    }
    // Cancel, and Escape as Cancel, ask before they drop changes.
    const cancel = {label:"Cancel", role:"dismiss", run:async () => {
      if (dirty && !await WaffleShell.confirm("They are not saved on the board.", {title:"Discard the template changes?", confirmLabel:"Discard", danger:true})) return false;
    }};
    const save = {label:"Save", role:"primary", default:false, run:() => {try {commit(); ctx.info?.("Via templates saved");} catch (e) {ctx.info?.(Waffle.units.told(e, "message", ctx.project?.units)); return false;}}};
    paintList(); paintDetail();
    d = WaffleShell.dialog({title:"Via templates · " + (doc.name || "Board"), meta:P.keys.length + "-layer · " + u.fmt(P.total), size:"large", height:680, labelWidth:96,
      className:"vs-dialog vs-lib", headActions:[newBtn, importBtn, exportBtn], body:[body], actions:[applyAction, cancel, save]});
    syncApply();
    return d;
  }
  // File helpers: the host's exportFile / pickFile when the editor passes them.
  async function saveText(ctx, name, text) {
    if (ctx.exportFile) return ctx.exportFile(name, text);
    const a = document.createElement("a"), url = URL.createObjectURL(new Blob([text], {type:"application/json"}));
    a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }
  async function loadText(ctx, exts) {
    let f = null;
    if (ctx.pickFile) f = await ctx.pickFile(exts);
    else f = await new Promise(resolve => {const i = document.createElement("input"); i.type = "file"; i.accept = exts.join(","); i.onchange = () => resolve(i.files?.[0] || null); i.click();});
    if (!f) return null;
    return f.text ? f.text() : new TextDecoder().decode(await f.arrayBuffer());
  }


  return Object.freeze({stackEditor, open, templatesDialog, ui:{saveText, loadText}});
})();
