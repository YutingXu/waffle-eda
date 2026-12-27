"use strict";
// Via fencing user interface: the Via fencing tool surface (Place › Via fencing…), the Properties section for a
// selected fence and the menu commands that open them. The planner is WaffleViaFence (via-fence.js), which the
// workers and the MCP server load without this file; lazy.js loads this file, after the engine, for a fence command.
globalThis.WaffleViaFenceUI = (() => {
  const {DEFAULTS, KINDS, KIND_NAMES, plan, regenerate, removePlan, applyPlan, status, fences, fenceById, fenceOfItem, fenceOfSelection,
    suggestPitch, boardNets, isGround, copperKeys, touchedBy, draw} = globalThis.WaffleViaFence;
  const GROUND = {test: isGround};
  // ---------------------------------------------------------------- tool surface (DOM)
  function ensureCss() {
    if (typeof document === "undefined" || !document.head || document.querySelector?.('link[href="packages/pcb-editing/via-fence.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/pcb-editing/via-fence.css"; document.head.append(l);
  }
  function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "text") n.textContent = v; else if (k === "class") n.className = v; else if (k.startsWith("on")) n[k] = v; else if (k in n && typeof v !== "string") n[k] = v; else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids) if (c != null) n.append(c);
    return n;
  }
  const MODE_TITLES = {path:"Fence", edge:"Edge", area:"Area", return:"Return path"};
  // open(ctx, {mode, polygonId, fenceId}) — ctx: {doc, defs, project, edit, info, revision(), selection(), preview(p), select(ids), units}
  async function open(ctx, o = {}) {
    let doc = ctx.doc, defs = ctx.defs;
    if (!doc || doc.kind !== "pcb") { ctx.info?.("Open a board layout first."); return null; }
    ensureCss();
    const focusMoved = WaffleNavHost.watchFocus(), K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;

    let closed = false, timer = 0, reuseFn = null, repaintFn = null, winFn = () => globalThis.window, offs = [];
    // The tool stays open while the design changes under it. Undo, redo and a Mirror's forwarded
    // edits replace the project object, so the board and its definitions are looked up again
    // before every use; a captured document would take edits nobody sees. Once the tool's project
    // or draft is no longer in front there is no board to find, and the tool closes.
    const NH = () => globalThis.WaffleNavHost;
    const proj = () => ctx.isCurrent() ? NH().project() : null;
    const len = (mm, digits) => Waffle.units.readout(mm, NH().units(), digits);
    const rebind = () => {
      const live = proj()?.documents?.find(x => x.id === doc.id);
      if (!live) return false;
      doc = live;
      defs = NH()?.defs?.() || defs;
      return true;
    };

    return globalThis.WaffleShell.openTool({
      id: "via-fence",
      isCurrent: ctx.isCurrent,
      focusMoved,
      title: "Via fencing",
      labelWidth: 120,
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 840, h: 620},
      minSize: {w: 340, h: 320},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog via-fence-panel",
      args: {...o, docId: doc.id},
      build(sctx) {
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        winFn = tWin;
        const vel = (tag, attrs = {}, ...kids) => {
          const n = tDoc().createElement(tag);
          for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === "text") n.textContent = v; else if (k === "class") n.className = v; else if (k.startsWith("on")) n[k] = v; else if (k in n && typeof v !== "string") n[k] = v; else n.setAttribute(k, v === true ? "" : v);
          }
          for (const c of kids) if (c != null) n.append(c);
          return n;
        };
        const addOpt = (s, text, value) => {
          const opt = vel("option", {text});
          opt.value = String(value);
          s.append(opt);
        };

        let nets = [], classes = [], pairs = [], templates = [], choices = "";
        // The lists the form offers. Returns whether they changed, so a design edit rebuilds the
        // form only when its choices did.
        function loadBoard() {
          nets = boardNets(doc, defs);
          classes = Object.keys((() => { try { return globalThis.WaffleRules?.netClasses?.(doc, {project:proj()}) || {}; } catch { return {}; } })());
          pairs = (() => { try { return globalThis.WaffleRules?.diffPairs?.(doc, {project:proj()}) || []; } catch { return []; } })();
          templates = (() => { try { return globalThis.WaffleViaStack?.templates?.(doc, proj()) || []; } catch { return []; } })();
          const polygons = (doc.items || []).filter(i => i.kind === "polygon").map(i => [i.id, i.name, i.net, i.layer]);
          const next = JSON.stringify([nets, classes, pairs.map(x => [x.name, x.positive, x.negative]), templates.map(x => [x.id, x.name]), polygons]);
          const changed = next !== choices;
          choices = next;
          return changed;
        }
        loadBoard();

        let editing = null, sel = new Set(), selTracks = [], selPoly = null, polys = [], regions = [];
        const state = {mode:"path", P:{...DEFAULTS}, source:{}};
        function initState(opts = {}) {
          const items = doc.items || [];
          sel = new Set(ctx.selection?.() || []);
          selTracks = items.filter(i => sel.has(i.id) && i.kind === "track").map(i => i.id);
          selPoly = items.find(i => sel.has(i.id) && i.kind === "polygon");
          polys = items.filter(i => i.kind === "polygon");
          regions = items.filter(i => i.kind === "graphic" && i.fill && Array.isArray(i.points) && i.points.length >= 3 && /^(Top|Bottom|Inner \d+)$/.test(i.layer || ""));
          editing = opts.fenceId ? fenceById(doc, opts.fenceId) : null;
          state.mode = editing?.kind || opts.mode || (selPoly ? "area" : "path");
          state.P = {...DEFAULTS, ...(editing?.params || {})};
          state.source = editing?.source ? {...editing.source} : null;
          if (!state.source) {
            if (state.mode === "path") state.source = selTracks.length ? {trackIds:selTracks} : nets.length ? {net:items.find(i => sel.has(i.id) && i.net && !GROUND.test(i.net))?.net || nets.find(n => !GROUND.test(n)) || nets[0]} : {};
            else if (state.mode === "area") state.source = {polygonId:opts.polygonId || selPoly?.id || polys[0]?.id};
            else state.source = {};
          }
          if (!state.P.net) state.P.net = editing?.net || "";
        }
        initState(o);

        let current = null;
        const headBadge = vel("span", {class:"ui-badge", text:"0 vias"});
        sctx.setBadge(headBadge);

        const tabs = vel("div", {class:"vf-tabs ui-tabs", "data-strip":"", role:"tablist", "aria-label":"Via fencing mode"});
        function switchMode(k) {
          state.mode = k;
          if (k === "area" && !state.source?.polygonId) state.source = {polygonId:selPoly?.id || polys[0]?.id};
          else if (k === "path" && !(state.source?.trackIds || state.source?.net || state.source?.netClass || state.source?.pair)) state.source = selTracks.length ? {trackIds:selTracks} : {net:nets.find(n => !GROUND.test(n)) || ""};
          else if (k === "return" || k === "edge") state.source = {};
          build(); schedule();
        }
        for (const k of KINDS) tabs.append(vel("button", {type:"button", class:"ui-tab", role:"tab", "data-mode":k, text:MODE_TITLES[k], "aria-selected":String(k === state.mode), tabIndex:k === state.mode ? 0 : -1, onclick:() => switchMode(k)}));
        tabs.onkeydown = e => {
          const i = KINDS.indexOf(state.mode);
          let next = -1;
          if (e.key === "ArrowRight") next = (i + 1) % KINDS.length;
          else if (e.key === "ArrowLeft") next = (i - 1 + KINDS.length) % KINDS.length;
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = KINDS.length - 1;
          if (next < 0) return;
          e.preventDefault();
          switchMode(KINDS[next]);
          tabs.children[next]?.focus();
        };

        const body = vel("div", {class:"ui-split-workspace"});
        // (One block in the rail: the sections keep the library's spacing between them, not the rail's gap as well.)
        const rail = vel("div", {class:"ui-workspace-controls vf-form"}), formPane = vel("div");
        rail.append(formPane);
        const stagePane = vel("div", {class:"ui-workspace-stage vf-stage"});
        const stageBadge = vel("span", {class:"ui-split-meta", text:"Live preview"});
        const cadWell = vel("div", {class:"ui-cad-well"});
        const canvas = vel("canvas", {class:"vf-canvas", role:"img", "aria-label":"Live PCB via fence preview"});
        cadWell.append(canvas);
        const statGrid = vel("div", {class:"ui-stat-grid"});
        const mkStat = (lbl) => {
          const v = vel("span", {class:"ui-stat-value", text:"—"});
          statGrid.append(vel("div", {class:"ui-stat-cell"}, vel("span", {class:"ui-stat-label", text:lbl}), v));
          return v;
        };
        const stPlaced = mkStat("Placed"), stSkipped = mkStat("Skipped"), stGap = mkStat("Largest gap"), stNet = mkStat("Stitch net");
        const reason = vel("p", {class:"vf-reason", role:"status", "aria-live":"polite", text:"Preview updates live with mode and geometry. Vias also preview directly on the active board canvas."});
        const list = vel("div", {class:"vf-list"});
        stagePane.append(K.section("Fence preview", {actions:[stageBadge]}, cadWell, statGrid, reason), list);
        body.append(rail, stagePane);

        const rootWrap = vel("div", {class:"vf-root"});
        rootWrap.append(tabs, body);

        const footFrag = tDoc().createDocumentFragment ? tDoc().createDocumentFragment() : vel("div");
        const footMeta = vel("span", {class:"ui-split-meta", text:"Live preview active on board canvas"});
        const footStart = vel("div", {class:"ui-split-foot-start"}, footMeta);
        const place = vel("button", {type:"button", class:"vf-primary ui-button", "data-variant":"primary", text:editing ? "Regenerate" : "Place", onclick:commit});
        const footEnd = vel("div", {class:"work-actions ui-split-foot-end"}, place);
        globalThis.WaffleUI?.orderActions?.(footEnd);
        footFrag.append(footStart, footEnd);

        const propRow = (label, control, unit) => {
          if (control.matches?.("input,select,textarea")) {
            control.classList.add("ui-field");
            if (unit) control.classList.add("ui-field-number");
          }
          return vel("label", {class:"ui-prop-row"}, vel("span", {text:label}), unit ? vel("span", {class:"ui-field-measure"}, control, vel("span", {class:"ui-field-unit", text:unit})) : control);
        };
        const num = (key, step = "0.05", min = "0", placeholder = "", onChange) => {
          const i = vel("input", {type:"number", step, min, placeholder, "data-numeric-unit":key==="frequency"?"GHz":key==="fraction"?"":"ea", value:state.P[key] ?? ""});
          i.oninput = () => { state.P[key] = i.value === "" ? null : +i.value; onChange?.(); schedule(); };
          return i;
        };
        // A length is kept in mm, and shown and typed in the project's unit.
        const lengthRow = (label, key, step, min, placeholder = "") => {
          const U = Waffle.units, unit = U.normal(NH().units()), shown = v => v == null || v === "" || !Number.isFinite(+v) ? v ?? "" : String(U.value(+v, unit));
          const i = vel("input", {type:"number", step:unit === "mil" ? "any" : step, min:shown(min), placeholder:shown(placeholder), "data-numeric-unit":unit, value:shown(state.P[key])});
          i.oninput = () => { state.P[key] = i.value === "" ? null : U.toMm(+i.value, unit); schedule(); };
          return propRow(label, i, unit);
        };
        const choice = (key, options, onChange, ariaLabel) => {
          const s = vel("select", {class:"ui-field"});
          if (ariaLabel) s.setAttribute("aria-label", ariaLabel);
          for (const [v, t] of options) addOpt(s, t, v);
          s.value = String(state.P[key]);
          s.onchange = () => { state.P[key] = s.value === "true" ? true : s.value === "false" ? false : s.value; onChange?.(); schedule(); };
          return s;
        };
        // An option applied with Place, in the value column.
        const check = (key, label) => K.propRow("", K.checkbox(label, {checked:!!state.P[key], onChange:on => { state.P[key] = on; schedule(); }}));
        const section = (titleText, ...kids) => K.section(titleText, {}, ...kids.filter(Boolean));
        const note = text => vel("p", {class:"ui-section-note", text});
        // Rows: a stepper of whole rows.
        const rowsRow = rowsInput => { rowsInput.classList.add("ui-field"); rowsInput.setAttribute("aria-label", "Rows"); return K.propRow("Rows", K.adoptStepper(rowsInput, {label:"Rows"})); };
        function netSelect(value, onChange, auto, ariaLabel) {
          const s = vel("select", {class:"ui-field"});
          if (ariaLabel) s.setAttribute("aria-label", ariaLabel);
          if (auto) addOpt(s, auto, "");
          for (const n of nets) addOpt(s, n, n);
          if (value && !nets.includes(value)) addOpt(s, value, value);
          s.value = value || "";
          s.onchange = () => { onChange(s.value); schedule(); };
          return s;
        }
        function sourceSection() {
          const S = state.source || {}, kind = S.trackIds ? "tracks" : S.netClass != null ? "class" : S.pair != null ? "pair" : "net";
          const which = vel("select", {class:"ui-field", "aria-label":"Fence source type"});
          addOpt(which, "Selected tracks (" + selTracks.length + ")", "tracks"); addOpt(which, "Net", "net");
          if (classes.length) addOpt(which, "Net class", "class"); if (pairs.length) addOpt(which, "Differential pair", "pair");
          which.value = kind;
          const pick = vel("span", {class:"vf-pick"});
          const fill = () => {
            pick.replaceChildren();
            if (which.value === "net") pick.append(netSelect(state.source.net, v => { state.source = {net:v}; }, null, "Fence net"));
            if (which.value === "class") { const s = vel("select", {class:"ui-field", "aria-label":"Fence net class"}); for (const c of classes) addOpt(s, c, c); s.value = state.source.netClass || classes[0]; state.source = {netClass:s.value}; s.onchange = () => { state.source = {netClass:s.value}; schedule(); }; pick.append(s); }
            if (which.value === "pair") { const s = vel("select", {class:"ui-field", "aria-label":"Fence differential pair"}); for (const p of pairs) addOpt(s, p.name + " (" + p.positive + " / " + p.negative + ")", p.name); s.value = state.source.pair || pairs[0].name; state.source = {pair:s.value}; s.onchange = () => { state.source = {pair:s.value}; schedule(); }; pick.append(s); }
          };
          which.onchange = () => { state.source = which.value === "tracks" ? {trackIds:selTracks} : which.value === "net" ? {net:nets.find(n => !GROUND.test(n)) || ""} : which.value === "class" ? {netClass:classes[0]} : {pair:pairs[0]?.name}; build(); schedule(); };
          fill();
          return section("Source", propRow("Fence", which), which.value !== "tracks" ? propRow("Object", pick) : null);
        }
        function viaSection() {
          const t = vel("select", {class:"ui-field", "aria-label":"Via template"}); addOpt(t, "Board default / rule", "");
          for (const x of templates) addOpt(t, x.name, x.id);
          t.value = state.P.template || ""; t.onchange = () => { state.P.template = t.value || null; schedule(); };
          return section("Via",
            propRow("Stitch net", netSelect(state.P.net, v => { state.P.net = v; }, "Auto (GND / pour net)", "Stitch net")),
            propRow("Template", t),
            lengthRow("Diameter", "diameter", "0.01", "0.05", "0.60"),
            lengthRow("Hole", "drill", "0.01", "0.05", "0.30"));
        }
        function pitchRows() {
          const lam = note("");
          const upd = () => {
            lam.textContent = "";
            if (state.P.pitchMode !== "lambda") return;
            const items = doc.items || [];
            const t = items.find(i => i.kind === "track" && (state.source?.trackIds?.includes(i.id) || i.net === state.source?.net)) || {};
            const s = suggestPitch(doc, defs, {layer:t.layer, width:t.width, frequency:state.P.frequency, fraction:state.P.fraction});
            lam.textContent = "Dk " + s.dk + " (εeff " + s.eeff + ", " + s.source + ") · λ " + len(s.lambda, 2) + " · pitch λ/" + s.fraction + " = " + len(s.pitch);
          };
          const freq = num("frequency", "0.5", "0.01", "", upd);
          const fr = num("fraction", "1", "4", "", upd);
          const mode = choice("pitchMode", [["fixed", "Fixed"], ["lambda", "λ / n"]], () => { upd(); build(); }, "Pitch mode");
          upd();
          if (state.P.pitchMode === "lambda") {
            return [
              propRow("Pitch", mode),
              propRow("Max frequency", freq, "GHz"),
              propRow("Fraction n", fr),
              lam
            ];
          }
          return [propRow("Pitch", mode), lengthRow("Spacing", "pitch", "0.05", "0.1", "1.0")];
        }
        function pourSection() {
          const selEl = vel("select", {class:"ui-field", "aria-label":"Stitch copper"});
          for (const [v, t] of [["auto", "Auto (where stitch net pours)"], ["none", "Not required"], ...copperKeys(doc, defs).map(k => [k, "Only " + k])]) addOpt(selEl, t, v);
          selEl.value = Array.isArray(state.P.pourLayers) ? state.P.pourLayers[0] : state.P.pourLayers;
          selEl.onchange = () => { state.P.pourLayers = selEl.value === "auto" || selEl.value === "none" ? selEl.value : [selEl.value]; schedule(); };
          return section("Copper and keep-outs",
            propRow("Stitch copper", selEl),
            check("avoidOtherPours", "Keep out of other nets' pours"),
            check("avoidFlex", "Keep out of flex regions"),
            check("nudge", "Nudge blocked vias to legal spot"));
        }
        function build() {
          for (const b of tabs.children) {
            const selected = b.dataset.mode === state.mode;
            b.setAttribute("aria-selected", String(selected));
            b.tabIndex = selected ? 0 : -1;
          }
          formPane.replaceChildren();
          const multiRows = Number(state.P.rows || 1) > 1;
          const isPair = state.source?.pair != null;
          if (state.mode === "path") {
            const rowsInput = num("rows", "1", "1", "1", () => { if ((Number(state.P.rows || 1) > 1) !== multiRows) build(); });
            formPane.append(
              sourceSection(),
              viaSection(),
              section("Pitch and placement",
                ...pitchRows(),
                propRow("Layout", choice("sides", [["both", "Both sides"], ["left", "Left"], ["right", "Right"], ["outer", "Outer (pairs)"]], null, "Layout")),
                rowsRow(rowsInput),
                multiRows ? lengthRow("Row spacing", "rowSpacing", "0.05", "0") : null,
                lengthRow("Extra offset", "offset", "0.05", "0"),
                propRow("Track ends", choice("ends", [["cap", "Cap around the end"], ["terminate", "Stop abreast of the end"]], null, "Track ends")),
                check("useRuleClearance", "Start at rule clearance"),
                multiRows ? check("stagger", "Stagger rows") : null,
                check("cornerVias", "Via at every corner"),
                isPair ? check("between", "Pairs: also between P and N") : null),
              pourSection());
          } else if (state.mode === "edge") {
            const along = vel("select", {class:"ui-field", "aria-label":"Fence along"});
            addOpt(along, "Board outline and cutouts", "");
            for (const q of polys) { addOpt(along, "Pour outline · " + (q.name || "Polygon") + " · " + (q.net || "no net") + " · " + q.layer, "poly:" + q.id); addOpt(along, "Poured copper edges · " + (q.name || "Polygon") + " · " + q.layer, "pour:" + q.id); }
            for (const q of regions) addOpt(along, "Region · " + (q.net || "no net") + " · " + q.layer, "region:" + q.id);
            const S0 = state.source || {};
            along.value = S0.polygonId ? (S0.poured ? "pour:" : "poly:") + S0.polygonId : S0.regionId ? "region:" + S0.regionId : "";
            along.onchange = () => { const [k, id] = along.value.split(/:(.*)/s); state.source = !k ? {} : k === "region" ? {regionId:id} : {polygonId:id, ...(k === "pour" ? {poured:true} : {})}; schedule(); };
            const rowsInput = num("rows", "1", "1", "1", () => { if ((Number(state.P.rows || 1) > 1) !== multiRows) build(); });
            formPane.append(
              section("Follow", propRow("Along", along), note("Pour and region fences sit inside the copper, a via radius plus the pour margin from its edge.")),
              viaSection(),
              section("Pitch and edge",
                ...pitchRows(),
                lengthRow("Inset", "inset", "0.05", "0", "auto"),
                rowsRow(rowsInput),
                multiRows ? lengthRow("Row spacing", "rowSpacing", "0.05", "0") : null,
                multiRows ? check("stagger", "Stagger rows") : null,
                check("cutouts", "Also around cutouts"),
                check("cornerVias", "Via at every corner")),
              pourSection());
          } else if (state.mode === "area") {
            const p = vel("select", {class:"ui-field", "aria-label":"Polygon region"}); for (const q of polys) addOpt(p, (q.name || "Polygon") + " · " + (q.net || "no net") + " · " + q.layer, q.id);
            addOpt(p, "Whole board outline", ""); p.value = state.source?.polygonId || "";
            p.onchange = () => { state.source = p.value ? {polygonId:p.value} : {}; schedule(); };
            formPane.append(
              section("Region",
                propRow("Polygon", p),
                propRow("Grid", choice("pattern", [["hex", "Hexagonal"], ["grid", "Grid"]], null, "Grid")),
                lengthRow("Pitch", "pitch", "0.1", "0.2", "2.0"),
                lengthRow("Edge margin", "margin", "0.05", "0")),
              viaSection(),
              pourSection());
          } else {
            const scope = vel("select", {class:"ui-field", "aria-label":"Check scope"}); addOpt(scope, "All signal nets", ""); for (const n of nets) addOpt(scope, "Net " + n, "net:" + n); for (const c of classes) addOpt(scope, "Class " + c, "class:" + c);
            scope.value = state.source?.nets ? "net:" + state.source.nets[0] : state.source?.netClass ? "class:" + state.source.netClass : "";
            scope.onchange = () => { const v = scope.value; state.source = v.startsWith("net:") ? {nets:[v.slice(4)]} : v.startsWith("class:") ? {netClass:v.slice(6)} : {}; schedule(); };
            formPane.append(
              section("Signal vias",
                propRow("Check", scope),
                lengthRow("Distance", "distance", "0.1", "0.1", "2.0"),
                propRow("Count", choice("count", [["1", "1 via"], ["2", "2 (both sides)"]], () => { state.P.count = +state.P.count; }, "Count")),
                note("Signal vias that change reference planes need a reference via within D. Missing ones are proposed at the nearest legal spot.")),
              viaSection(),
              pourSection());
          }
        }
        function paintPreview() {
          if (closed || !canvas.isConnected || canvas.clientWidth === 0) return;
          const items = doc.items || [];
          // The stylesheet sets the height (shorter when the tool is narrow): draw at that size.
          const W = Math.max(260, Math.round(canvas.clientWidth || 360)), H = Math.max(120, Math.round(canvas.clientHeight || 218)), dpr = Math.min(2, tWin()?.devicePixelRatio || globalThis.devicePixelRatio || 1);
          if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
            canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
          }
          const g = canvas.getContext("2d");
          if (!g) return;
          g.save();
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.fillStyle = "#13171d";
          g.fillRect(0, 0, W, H);

          // Compute world bounding box from actual PCB outline + planned fence vias.
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          const grow = (x, y, r = 0) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            if (x - r < minX) minX = x - r; if (y - r < minY) minY = y - r;
            if (x + r > maxX) maxX = x + r; if (y + r > maxY) maxY = y + r;
          };
          const pv = current?.preview;
          const targetNet = state.mode === "path" ? state.source?.net : null;
          const targetIds = new Set(state.source?.trackIds || []);
          const focusPts = [];
          for (const v of pv?.placed || []) focusPts.push([v.x, v.y, (v.d || 0.6) / 2]);
          for (const v of pv?.skipped || []) focusPts.push([v.x, v.y, (v.d || 0.6) / 2]);
          for (const p of pv?.paths || []) for (const q of p.pts || []) focusPts.push([q[0], q[1], 0.5]);
          if (focusPts.length >= 2) {
            for (const [x, y, r] of focusPts) grow(x, y, r);
            const pad = Math.max(2.5, Math.max(maxX - minX, maxY - minY) * 0.28);
            minX -= pad; minY -= pad; maxX += pad; maxY += pad;
          } else {
            for (const p of doc.outline || []) grow(p[0], p[1], 1);
            for (const it of items) {
              if (it.kind === "track") { grow(it.x1 ?? it.a?.[0], it.y1 ?? it.a?.[1], 1); grow(it.x2 ?? it.b?.[0], it.y2 ?? it.b?.[1], 1); }
              else if (it.kind === "part" || it.kind === "via") grow(it.x, it.y, 2);
            }
          }
          if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 40; maxY = 25; }
          const bw = Math.max(4, maxX - minX), bh = Math.max(4, maxY - minY);
          const scale = Math.min((W - 24) / bw, (H - 28) / bh);
          const ox = (W - bw * scale) / 2 - minX * scale, oy = (H - bh * scale) / 2 - minY * scale;

          // Subtle background grid
          g.strokeStyle = "rgba(255,255,255,0.035)"; g.lineWidth = 1;
          for (let gx = 0; gx < W; gx += 16) { g.beginPath(); g.moveTo(gx, 0); g.lineTo(gx, H); g.stroke(); }
          for (let gy = 0; gy < H; gy += 16) { g.beginPath(); g.moveTo(0, gy); g.lineTo(W, gy); g.stroke(); }

          g.save();
          g.translate(ox, oy);
          g.scale(scale, scale);
          const px = 1 / scale;

          // Board outline
          if (doc.outline?.length >= 3) {
            g.beginPath();
            doc.outline.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]));
            g.closePath();
            g.fillStyle = "#17231e"; g.fill();
            g.strokeStyle = "rgba(74,222,128,0.48)"; g.lineWidth = 1.2 * px; g.stroke();
          }
          // Copper pours
          for (const it of items) {
            if (it.kind !== "polygon" || !it.points?.length) continue;
            g.beginPath();
            it.points.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]));
            g.closePath();
            g.fillStyle = "rgba(45,134,89,0.16)"; g.fill();
            g.strokeStyle = "rgba(74,222,128,0.28)"; g.lineWidth = 0.8 * px; g.stroke();
          }
          // Tracks (other nets muted, fenced target bright copper)
          g.lineCap = "round"; g.lineJoin = "round";
          for (const it of items) {
            if (it.kind !== "track") continue;
            const pts = Array.isArray(it.points) && it.points.length >= 2 ? it.points
              : (Number.isFinite(it.x1) && Number.isFinite(it.x2) ? [[it.x1, it.y1], [it.x2, it.y2]] : null);
            if (!pts) continue;
            const isTarget = (targetIds.size && targetIds.has(it.id)) || (targetNet && it.net === targetNet);
            g.strokeStyle = isTarget ? "#e05d44" : "rgba(224,93,68,0.28)";
            g.lineWidth = Math.max(it.width || 0.25, (isTarget ? 2.8 : 1.4) * px);
            g.beginPath();
            pts.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]));
            g.stroke();
          }
          // Existing vias
          for (const it of items) {
            if (it.kind !== "via") continue;
            const r = Math.max((it.diameter || 0.6) / 2, 2.2 * px);
            g.beginPath(); g.arc(it.x, it.y, r, 0, Math.PI * 2); g.fillStyle = "rgba(192,132,77,0.65)"; g.fill();
            g.beginPath(); g.arc(it.x, it.y, r * 0.48, 0, Math.PI * 2); g.fillStyle = "#13171d"; g.fill();
          }
          // Footprints (pads & ref labels)
          for (const it of items) {
            if (it.kind !== "part") continue;
            g.fillStyle = "rgba(192,132,77,0.72)";
            const box = WafflePCBAppearance.paintPads(g, it, WafflePCBAppearance.readDefinition(defs, it.def, doc, it));
            if (box) {
              g.strokeStyle = "rgba(148,163,184,0.45)"; g.lineWidth = 0.8 * px;
              g.strokeRect(box[0] - 0.4, box[1] - 0.4, box[2] - box[0] + 0.8, box[3] - box[1] + 0.8);
            }
            if (it.ref) {
              g.fillStyle = "rgba(226,232,240,0.72)";
              g.font = `600 ${Math.max(8, Math.min(10, 9.5)) * px}px ui-monospace, Menlo, monospace`;
              g.textAlign = "center"; g.textBaseline = "middle";
              g.fillText(it.ref, it.x, it.y);
            }
          }
          // Planned stitching vias & dashed paths (reuses canonical draw())
          if (pv) draw(g, pv, {scale, dpr});
          g.restore();

          // Subtle HUD pill
          const s = current?.stats;
          const hud = "Live PCB" + (targetNet ? " · " + targetNet : " · " + MODE_TITLES[state.mode]) + (s?.pitch ? " · " + len(+s.pitch, 2) + " pitch" : "");
          g.font = "500 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          const tw = g.measureText(hud).width + 22;
          g.fillStyle = "rgba(19,23,29,0.86)";
          g.beginPath(); g.roundRect(10, H - 26, tw, 18, 4); g.fill();
          g.strokeStyle = "rgba(255,255,255,0.12)"; g.lineWidth = 1; g.stroke();
          g.beginPath(); g.arc(20, H - 17, 3.2, 0, Math.PI * 2); g.fillStyle = "#d9a441"; g.fill();
          g.beginPath(); g.arc(20, H - 17, 1.3, 0, Math.PI * 2); g.fillStyle = "#13171d"; g.fill();
          g.fillStyle = "#e2e8f0"; g.textAlign = "left"; g.textBaseline = "middle";
          g.fillText(hud, 28, H - 16.5);
          g.restore();
        }
        repaintFn = paintPreview;
        function specNow() { return {kind:state.mode, id:editing?.id, name:editing?.name, source:state.source || {}, params:Object.fromEntries(Object.entries(state.P).filter(([k, v]) => v !== DEFAULTS[k] || k === "net"))}; }
        let planDue = false;
        function run() {
          if (closed) return;
          planDue = false;
          if (!rebind()) { sctx.close(); return; }
          try {
            current = plan(doc, defs, specNow(), {project:proj(), revision:ctx.revision?.()});
            const s = current.stats, rs = Object.entries(s.reasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => v + " " + (REASONS[k] || k)).join(", ");
            headBadge.textContent = s.placed + " via" + (s.placed === 1 ? "" : "s") + " · " + s.skipped + " skipped";
            if (s.placed && !s.skipped) headBadge.dataset.tone = "success";
            else if (s.skipped) headBadge.dataset.tone = "warning";
            else delete headBadge.dataset.tone;
            stageBadge.textContent = state.mode === "path" ? (({both:"Both sides", left:"Left side", right:"Right side", outer:"Outer sides"})[state.P.sides] || "Fence") + " · " + (state.P.rows || 1) + " row" + ((state.P.rows || 1) > 1 ? "s" : "")
              : state.mode === "edge" ? "Perimeter · " + (state.P.rows || 1) + " row" + ((state.P.rows || 1) > 1 ? "s" : "")
              : state.mode === "area" ? (state.P.pattern === "grid" ? "Grid stitch" : "Hex stitch") : "Return vias";
            stPlaced.textContent = s.placed + " via" + (s.placed === 1 ? "" : "s");
            if (s.placed) stPlaced.dataset.tone = "success"; else delete stPlaced.dataset.tone;
            stSkipped.textContent = String(s.skipped) + (s.nudged ? " (" + s.nudged + " nudged)" : "");
            if (s.skipped) stSkipped.dataset.tone = "warning"; else delete stSkipped.dataset.tone;
            stGap.textContent = len(+s.largestGap || 0, 2);
            stNet.textContent = s.net || "—";
            footMeta.textContent = "Net " + (s.net || "—") + (s.pitch ? " · pitch " + len(+s.pitch) : "");
            reason.textContent = rs ? "Skipped: " + rs : state.mode === "return" ? WaffleI18n.plural(s.checked || 0, "signal via") + " checked for return via within D." : "Preview updates live with mode and geometry. Vias also preview directly on the active board canvas.";
            delete reason.dataset.state;
            place.disabled = !s.placed && !(editing && current.remove.length);
            place.textContent = editing ? "Regenerate" : (s.placed ? "Place " + WaffleI18n.plural(s.placed, "via") : "Place");
            ctx.preview?.(current.preview);
            paintPreview();
          } catch (e) {
            current = null;
            headBadge.textContent = "No vias"; delete headBadge.dataset.tone;
            stPlaced.textContent = "0"; delete stPlaced.dataset.tone;
            stSkipped.textContent = "0"; delete stSkipped.dataset.tone;
            stGap.textContent = "—"; stNet.textContent = "—";
            reason.textContent = e.message; reason.dataset.state = "error";
            place.disabled = true; place.textContent = editing ? "Regenerate" : "Place";
            ctx.preview?.(null);
            paintPreview();
          }
        }
        function schedule() {
          const ct = tWin()?.clearTimeout || clearTimeout;
          const st = tWin()?.setTimeout || setTimeout;
          planDue = true;
          ct(timer); timer = st(run, 60);
        }
        function commit() {
          // Place what the current board yields: a plan still waiting on its debounce, or made
          // before the last design edit, is recomputed first.
          if (planDue) { (tWin()?.clearTimeout || clearTimeout)(timer); run(); }
          if (closed || !current || !rebind()) return;
          const p = current;
          if (ctx.edit(() => applyPlan(doc, p, {defs, repour:true, project:proj()}), undefined, touchedBy(doc, p)) === false) return;
          ctx.info?.((editing ? "Fence regenerated" : "Placed " + WaffleI18n.plural(p.stats.placed, "fence via")) + (p.stats.skipped ? " · " + WaffleI18n.plural(p.stats.skipped, "position") + " skipped" : "") + unfilled(p));
          ctx.preview?.(null);
          sctx.close();
        }
        function paintList() {
          if (!rebind()) return;
          const st = status(doc, defs, {project:proj()});
          list.replaceChildren();
          if (!st.length) return;
          const t = vel("table", {class:"ui-table vf-table"}), tb = vel("tbody");
          t.append(vel("thead", {}, vel("tr", {}, vel("th", {text:"Fence"}), vel("th", {text:"Net"}), vel("th", {text:"Vias", class:"is-number"}), vel("th", {text:""}), vel("th", {}, vel("span", {class:"visually-hidden", text:"Actions"})))), tb);
          // A fence's commands follow the row rule: on the selected row, on hover and on focus, always on touch.
          for (const f of st) tb.append(vel("tr", {"data-stale":String(f.stale)}, vel("td", {text:f.name}), vel("td", {text:f.net || ""}), vel("td", {text:String(f.vias), class:"is-number"}),
            vel("td", {}, f.stale ? vel("span", {class:"ui-badge", "data-tone":"warning", text:"stale"}) : null),
            vel("td", {}, vel("span", {class:"ui-row-actions", "data-reveal":""},
              vel("button", {type:"button", class:"ui-button", "data-size":"sm", text:"Select", onclick:() => ctx.select?.((doc.items || []).filter(i => fenceOfItem(i) === f.id).map(i => i.id))}),
              vel("button", {type:"button", class:"ui-button", "data-size":"sm", text:"Regenerate", onclick:() => { if (!rebind()) return; const p = regenerate(doc, defs, [f.id], {project:proj(), revision:ctx.revision?.()}); ctx.edit(() => applyPlan(doc, p, {defs, repour:true, project:proj()}), undefined, touchedBy(doc, p)); ctx.info?.("Fence regenerated · " + WaffleI18n.plural(p.stats.placed, "via") + unfilled(p)); paintList(); run(); }}),
              vel("button", {type:"button", class:"ui-button", "data-size":"sm", text:"Remove", onclick:() => { if (!rebind()) return; const p = removePlan(doc, [f.id]); ctx.edit(() => applyPlan(doc, p, {defs, repour:true, project:proj()}), undefined, touchedBy(doc, p)); if (editing?.id === f.id) editing = null; ctx.info?.("Fence removed" + unfilled(p)); paintList(); run(); }})))));
          list.append(K.section("Fences on this board", {collapsible:true, actions:[K.count(st.length)]}, vel("div", {class:"vf-table-wrap"}, t)));
        }
        reuseFn = nextOpts => {
          if (closed) return;
          if (!rebind()) { sctx.close(); return; }
          loadBoard();
          initState(nextOpts || {});
          build();
          paintList();
          run();
        };
        // A design edit, undo or redo: plan again against the board as it is now. The form is
        // rebuilt only when its choices changed, so a field being edited keeps the focus.
        const follow = () => {
          if (closed) return;
          if (!rebind()) { sctx.close(); return; }
          // Hidden behind another document: plan again when the board is back in front.
          const front = NH()?.doc?.();
          if (front && front.id !== doc.id) { planDue = true; return; }
          if (editing && !(editing = fenceById(doc, editing.id))) { initState({}); loadBoard(); build(); }
          else if (loadBoard()) build();
          paintList();
          schedule();
        };
        const host = NH();
        offs = [
          host?.on?.("change", follow),
          host?.on?.("replace", detail => { if (detail?.sameProject) follow(); }),
          // Another board came to the front: the fence belongs to that board now. On any other
          // document the tool is hidden, and its preview leaves the canvas with it.
          host?.on?.("document", () => {
            if (closed) return;
            const cur = host.doc?.();
            if (cur?.kind === "pcb" && cur.id !== doc.id) { doc = cur; ctx.preview?.(null); reuseFn({}); }
            else if (cur?.id === doc.id) follow();
            else ctx.preview?.(null);
          })
        ];
        build(); paintList(); run();
        return {content: rootWrap, footer: footFrag};
      },
      // A second open (Edit… on a fence, a Fence command) re-reads the selection and options.
      // One for another board cannot reuse this instance's context: the surface rebuilds.
      onReuse(sctx, nextOpts) {
        if (nextOpts?.docId && nextOpts.docId !== doc.id) return false;
        reuseFn?.(nextOpts);
      },
      onHostChange() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) repaintFn?.(); });
      },
      onResize() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) repaintFn?.(); });
      },
      onClose() {
        closed = true;
        const ct = winFn()?.clearTimeout || clearTimeout;
        ct(timer);
        ctx.preview?.(null);
        offs.forEach(f => f?.());
        offs = [];
        reuseFn = null;
        repaintFn = null;
      }
    });
  }
  const REASONS = {edge:"at the board edge", hole:"hole spacing", track:"track clearance", via:"via clearance", pad:"pad clearance", graphic:"copper clearance", copper:"copper clearance",
    keepout:"keep-out", pour:"outside stitch copper", otherPour:"in another net's pour", flex:"flex region", noRoom:"no legal spot within D"};
  // The pours the plan's edit could not fill again, for the message that tells of the edit.
  const unfilled = p => p.pours?.why || "";
  // Inspector section for a selected fence group (editor patch), built with the Properties
  // panel's own helpers (WaffleNavHost.ui) so it looks like the editor's sections.
  function inspector(panel, ctx) {
    const ui = ctx.ui || globalThis.WaffleNavHost?.ui;
    if (!ui) return null;
    const doc = ctx.doc, id = ctx.fenceId, f = fenceById(doc, id), vias = (doc.items || []).filter(i => fenceOfItem(i) === id);
    const st = f ? status(doc, ctx.defs, {project:ctx.project}).find(x => x.id === id) : null;
    const s = ui.section(panel, f ? f.name : "Via fence"), row = (k, v) => ui.row(s, k, v);
    s.classList.add("vf-inspect");
    row("Kind", KIND_NAMES[f?.kind] || "Fence"); row("Net", f?.net || vias[0]?.net || ""); row("Vias", String(vias.length));
    if (f?.params?.pitch) row("Pitch", Waffle.units.format(f.params.pitch, ctx.project?.units));
    if (st) row("Source", st.stale ? "Changed — regenerate" : "Up to date");
    const acts = el("div", {class:"inspect-actions"});
    if (f) acts.append(ui.button("Edit…", () => open(ctx, {fenceId:id})),
      ui.button("Regenerate", () => { const p = regenerate(doc, ctx.defs, [id], {project:ctx.project, revision:ctx.revision?.()}); ctx.edit(() => applyPlan(doc, p, {defs:ctx.defs, repour:true, project:ctx.project}), undefined, touchedBy(doc, p)); ctx.select?.((doc.items || []).filter(i => fenceOfItem(i) === id).map(i => i.id)); ctx.info?.("Fence regenerated · " + WaffleI18n.plural(p.stats.placed, "via") + unfilled(p)); }));
    acts.append(ui.button("Remove fence", () => { const p = f ? removePlan(doc, [id]) : {remove:vias.map(v => v.id)}; ctx.edit(() => applyPlan(doc, p, {defs:ctx.defs, repour:true, project:ctx.project}), undefined, touchedBy(doc, p)); ctx.select?.([]); ctx.info?.("Fence removed" + unfilled(p)); }));
    s.append(acts);
    return s;
  }
  // Menu commands: via-fence | fence-selected | fence-edge | fence-area | fence-return | fence-regenerate | fence-remove
  function command(a, ctx) {
    const doc = ctx.doc;
    if (!doc || doc.kind !== "pcb") { ctx.info?.("Open a board layout first."); return; }
    const sel = new Set(ctx.selection?.() || []);
    if (a === "fence-regenerate") {
      if (!fences(doc).length) { ctx.info?.("This board has no via fences."); return; }
      const p = regenerate(doc, ctx.defs, null, {project:ctx.project, revision:ctx.revision?.()});
      ctx.edit(() => applyPlan(doc, p, {defs:ctx.defs, repour:true, project:ctx.project}), undefined, touchedBy(doc, p));
      ctx.info?.("Regenerated " + p.fences.set.length + " fence" + (p.fences.set.length === 1 ? "" : "s") + " · " + WaffleI18n.plural(p.stats.placed, "via") + unfilled(p)); return;
    }
    if (a === "fence-remove") {
      const ids = [...new Set((doc.items || []).filter(i => sel.has(i.id)).map(fenceOfItem).filter(Boolean))];
      if (!ids.length) { if (fences(doc).length) open(ctx, {mode:"path"}); ctx.info?.("Select a fence via to remove its fence, or use the list in Via Fencing."); return; }
      const p = removePlan(doc, ids);
      ctx.edit(() => applyPlan(doc, p, {defs:ctx.defs, repour:true, project:ctx.project}), undefined, touchedBy(doc, p));
      ctx.select?.([]); ctx.info?.("Removed " + ids.length + " fence" + (ids.length === 1 ? "" : "s") + unfilled(p)); return;
    }
    const fid = fenceOfSelection(doc, sel);
    if (a === "via-fence" && fid && fenceById(doc, fid)) return open(ctx, {fenceId:fid});
    return open(ctx, {mode:{"fence-selected":"path", "fence-edge":"edge", "fence-area":"area", "fence-return":"return"}[a]});
  }

  return Object.freeze({open, inspector, command});
})();
