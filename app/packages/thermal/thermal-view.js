"use strict";
// Thermal analysis (Tools › Thermal): the current capacity check (IPC-2152, ipc2152.js) and the temperature
// rise map (thermal.js). Non-modal and docked at the right like the PDN analyser, so the board and the
// temperature overlay stay live. The map is an ESTIMATE: the tool says so, with its assumptions.
// Current capacity rule… opens the Rules editor on that rule type.
//
// The overlay draws through WaffleNavHost.addRenderer (no canvas.js change): the renderer
// returns null unless the panel is open, the map is on and a result for this board exists, so a
// hidden overlay costs one function call per frame.
globalThis.WaffleThermalView = (() => {
  const TH = () => globalThis.WaffleThermal, CC = () => globalThis.WaffleIPC2152;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const fin = Number.isFinite;
  const r2 = v => fin(v) ? Math.round(v * 100) / 100 + 0 : v;
  let H = null, isOpen = false, ui = null, setup = null, docId = null, job = null, stamp = 0;
  // The setup belongs to the project and draft the panel opened on (owner, a WaffleProjectSession command). It is
  // written back only when it differs from what it was when last read from or written to the board (synced). The
  // board's own setup when last seen (stored): when Undo, Redo or another window changes it, the panel reads it again.
  let owner = null, synced = null, stored = null, saving = false, unsubLeave = null, spiceReqId = 0;
  const view = {tab: "map", show: "on", layer: "active", sub: "hotspots", fade: 1};
  const state = {map: null, check: null, spiceLosses: null, spiceDocId: null, spiceValid: null, spiceEdited: new Set(), opts: {max_rise: 10, method: "ipc2152", source: "both"}};
  const images = new Map();
  const WARN_C = 100;   // absolute °C at which a hotspot becomes a Warning in Messages

  const activeDoc = () => ui?.tDoc?.() || document;
  const activeWin = () => ui?.tWin?.() || window;
  function el(tag, text, cls, attrs) {
    const n = WaffleNavCommon.elementIn(activeDoc(), tag, text, cls);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    return n;
  }
  const button = (text, act, cls, title) => globalThis.WaffleUI.nativeButton(text, act, cls, title, {doc: activeDoc()});
  function option(sel, value, label, selected) { const o = el("option", label); o.value = value; if (selected) o.selected = true; sel.append(o); return o; }
  const fmtA = v => CC()?.fmtA ? CC().fmtA(v) : String(v);
  const fmtT = v => !fin(v) ? "—" : v.toFixed(1) + " °C";
  const board = () => { const d = H?.doc?.(); return d?.kind === "pcb" ? d : null; };
  const TONE = {error: "danger", warn: "warning", ok: "success"};
  const say = (t, kind) => {
    if (!ui) return;
    ui.status.querySelector(".ui-status-text").textContent = t;
    if (TONE[kind]) ui.status.dataset.tone = TONE[kind]; else delete ui.status.dataset.tone;
  };
  // The rails, and the return nets, whose current an analysis had to leave out: [["1 rail not solved: 3V3", why and what counts]].
  const leftOut = s => {
    const rails = s.railsNotSolved || [], returns = (s.returnsNotSolved || []).filter(r => !r.alone), partly = (s.returnsNotSolved || []).filter(r => r.alone);
    return [[rails, () => WaffleI18n.plural(rails.length, "rail") + " not solved"], [returns, () => WaffleI18n.plural(returns.length, "return net") + " not solved"],
      [partly, () => WaffleI18n.plural(partly.length, "return net") + " not checked for all rails together"]].filter(([list]) => list.length).map(([list, words]) => [words() + ": " + list.map(r => r.net).join(", "),
      [...new Set(list.map(r => r.reason))].join(" ") + (list === partly ? " Checked for single rails only: " + [...new Set(list.flatMap(r => r.alone))].join(", ") + "." : " None of its current is counted.")]);
  };
  // For the status line, before the rest; "" when none was.
  const notSolved = s => leftOut(s).map(([words]) => words + " · ").join("");
  const notSolvedMessage = (s, source, name, documentId) => leftOut(s).map(([words, reasons]) => ({class: "Warning", source, document: name, documentId, text: words + ". " + reasons}));
  // The user may have gone to another board meanwhile: then a run's words name their own.
  const ofBoard = doc => doc.id === docId ? "" : doc.name + ": ";
  // Is the PCB canvas dark? (the ramp runs dark → light on dark canvases, light → dark on light ones)
  function darkCanvas() {
    try {
      const T = globalThis.WaffleTheme, ws = T?.canvasPalette?.("pcb")?.workspace;
      if (ws && T.color?.luminance) return T.color.luminance(T.color.hex ? T.color.hex(ws) : ws) < .3;
    } catch { /* default below */ }
    return true;
  }

  // ---------------------------------------------------------------- dialog
  function open(host, tab) {
    H = host || H;
    let doc = H.doc();
    if (doc?.kind !== "pcb") {
      const b = Waffle.currentBoard(H.project());
      if (!b) { H.info("Open a board layout for the thermal checks."); return null; }
      H.selectDocument(b.id); doc = H.doc();
    }
    if (tab) view.tab = tab;
    if (!isOpen) owner = WaffleProjectSession.command(H, {live: true});
    return globalThis.WaffleShell.openTool({
      id: "thermal",
      title: "Thermal analysis",
      isCurrent: owner.isCurrent,
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 840, h: 620},
      minSize: {w: 320, h: 320},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog thermal-dialog",
      args: {tab: tab || null},
      build(sctx) {
        isOpen = true;
        load(doc);
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        ui = {tDoc, tWin, badge: null, tabs: null, status: null, msgBtn: null, body: null, footEnd: null, readout: null, redrawMap: null};

        const badge = el("span", "Estimate", "ui-badge");
        sctx.setBadge(badge);

        const body = el("div", null, "ui-split-workspace", {id: "thm-mode-panel"});
        const tabs = WaffleUIKit.tabs([["map", "Temperature rise map"], ["current", "Current capacity (IPC-2152)"]],
          {value: view.tab, strip: true, label: "Thermal check", panel: body, onChange: k => { view.tab = k; paint(); H.invalidate(); }});
        const footStart = el("div", null, "ui-split-foot-start");
        const msgBtn = button("Send to messages", () => { if (view.tab === "current") currentMessages(true); else mapMessages(true); }, "ui-button", "List thermal findings in messages");
        const askAgent = button("Ask agent", () => WaffleNavCommon.askAgent(H, () => {
          const raw = status.textContent?.trim() || "", note = raw && raw !== "Steady-state estimate" ? " (" + raw + ")" : "";
          return {prompt: "Review the " + (view.tab === "current" ? "IPC-2152 current capacity" : "thermal temperature rise") + " analysis" + note + " and suggest cooling or copper improvements."};
        }, owner.isCurrent), "ui-button", "Ask the agent about this thermal summary");
        askAgent.dataset.variant = "quiet";
        const status = WaffleUIKit.statusLine("Steady-state estimate");
        status.setAttribute("aria-live", "polite");
        footStart.append(msgBtn, askAgent, status);
        const footEnd = el("div", null, "ui-split-foot-end");

        ui = {tDoc, tWin, badge, tabs, status, msgBtn, body, footEnd, readout: null, redrawMap: null};
        unsubLeave?.();
        unsubLeave = WaffleProjectSession.whenLeft(H, () => {
          state.spiceLosses = null; state.spiceDocId = null; state.spiceValid = null; state.spiceEdited.clear();
        });
        paint();
        (tWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => ui?.redrawMap?.());

        const content = tDoc().createDocumentFragment();
        content.append(tabs, body);
        const footer = tDoc().createDocumentFragment();
        footer.append(footStart, footEnd);
        return {content, footer};
      },
      onReuse(sctx, args) {
        if (args?.tab) view.tab = args.tab;
        const d = board();
        if (d && d.id !== docId) { save(); load(d); }
        paint();
        (sctx.win().requestAnimationFrame || globalThis.requestAnimationFrame)(() => ui?.redrawMap?.());
      },
      onHostChange() {
        (activeWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => ui?.redrawMap?.());
      },
      // A dock sash, float or window resize: the preview bitmap is drawn for the canvas's size.
      onResize() {
        (activeWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => ui?.redrawMap?.());
      },
      onClose() {
        const running = job; job = null; running?.cancel();
        unsubLeave?.(); unsubLeave = null;
        save();
        isOpen = false;
        ui = null;
        H?.invalidate?.();
      },
    });
  }
  function load(doc) {
    setup = TH().read(doc); docId = doc.id;
    stored = JSON.stringify(setup); synced = JSON.stringify(TH().normalize(setup));
  }
  function save() {
    if (!setup || !owner.isCurrent()) return;
    // The board shown here: another tab may already be in front.
    const doc = H.project().documents.find(d => d.id === docId);
    if (!doc) return;
    const next = TH().normalize(setup), text = JSON.stringify(next);
    if (text === synced || text === JSON.stringify(TH().read(doc)) && doc.thermal) return;
    if (!doc.thermal && text === JSON.stringify(TH().normalize({}))) return;   // defaults: nothing to store
    saving = true;
    try { if (owner.editDocument(doc, ["thermal"], () => { TH().write(doc, next); }) === false) return; }
    catch (e) { H.info?.(e.message); return; }
    finally { saving = false; }
    synced = text; stored = JSON.stringify(TH().read(doc));
  }
  function paint() {
    if (!ui) return;
    // The body is rebuilt on every paint; a result tab or overlay segment chosen by keyboard keeps the focus.
    const active = activeDoc().activeElement;
    const resultTabs = ui.body.contains(active?.closest(".thm-res-tabs"));
    const overlay = ui.body.contains(active?.closest(".ui-segmented")), run = active === ui.run;
    ui.tabs.select(view.tab);
    ui.body.replaceChildren();
    ui.footEnd.replaceChildren();
    ui.redrawMap = null;
    if (view.tab === "current") paintCurrent(); else paintMap();
    if (resultTabs) ui.body.querySelector('.thm-res-tabs [aria-selected="true"]')?.focus({preventScroll: true});
    if (overlay) ui.body.querySelector('.ui-segmented [aria-checked="true"]')?.focus({preventScroll: true});
    if (run) ui.run.focus({preventScroll: true});
  }
  // A caption and its field; a number shows its unit inside the field's box.
  function propRow(label, input, unit) {
    if (input.matches?.("input,select,textarea")) input.classList.add("ui-field");
    return WaffleUIKit.propRow(label, unit ? withUnit(input, unit) : input);
  }
  // The library's field box with its unit inside (K.field), holding the tool's own nullable number input.
  const withUnit = (input, unit) => { const m = WaffleUIKit.field({unit, doc: activeDoc()}); m.querySelector("input").replaceWith(input); return m; };
  const meta = text => el("span", text, "ui-split-meta");
  // A quiet small button on a section's heading row.
  const action = (text, run, title) => WaffleUIKit.button(text, {variant: "quiet", size: "sm", run, title});
  const numInput = (value, onValue, opts) => globalThis.WaffleUIKit.nullableNumber(value, onValue, {...opts, doc: activeDoc()});
  function select(options, value, onValue, label, cls) {
    const s = el("select", null, cls || "ui-field", {"aria-label": label});
    for (const [k, t] of options) option(s, k, t, k === value);
    s.onchange = () => onValue(s.value);
    return s;
  }
  const check = (label, on, onValue) => WaffleUIKit.checkbox(label, {checked: on, onChange: onValue});
  function statCell(label, value, tone) {
    const cell = el("div", null, "ui-stat-cell");
    const v = el("span", value, "ui-stat-value");
    if (tone) v.dataset.tone = tone;
    cell.append(el("span", label, "ui-stat-label"), v);
    return cell;
  }
  function table(cols, rows, empty = "Nothing to report.") {
    return WaffleUIKit.analysisTable(cols, rows, row => {
      const tr = el("tr", null, "ui-tool-row" + (row.status ? " is-" + row.status : ""));
      tr.tabIndex = 0;
      for (const c of row.cells) { const [text, title] = [].concat(c); tr.append(el("td", text, null, {title})); }
      const go = () => { if (row.id) { try { H.select([row.id], row.id); } catch { /* gone */ } } if (row.at) H.centerOn?.(row.at); H.invalidate(); };
      tr.onclick = go; tr.onkeydown = e => { if (e.key === "Enter") go(); };
      return tr;
    }, {wrapClass: "ui-tool-table-wrap", tableClass: "ui-tool-table", empty, emptyClass: "ui-tool-empty", doc: activeDoc()});
  }

  // ---------------------------------------------------------------- live PCB preview canvas
  function boardOutline(doc) {
    if (Array.isArray(doc?.outline) && doc.outline.length >= 3) return doc.outline;
    if (Array.isArray(doc?.board?.outline) && doc.board.outline.length >= 3) return doc.board.outline;
    return null;
  }
  function boardBounds(doc) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x, y) => {
      if (!fin(x) || !fin(y)) return;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    };
    const outline = boardOutline(doc);
    if (outline) for (const p of outline) if (Array.isArray(p)) grow(p[0], p[1]); else if (p) grow(p.x, p.y);
    if (!fin(minX) && Array.isArray(doc?.items)) {
      for (const it of doc.items) {
        if (Array.isArray(it.points)) for (const p of it.points) if (Array.isArray(p)) grow(p[0], p[1]);
        if (fin(it.x) && fin(it.y)) grow(it.x, it.y);
      }
    }
    if (!fin(minX)) return {minX: 0, minY: 0, maxX: 80, maxY: 50};
    return {minX, minY, maxX: Math.max(maxX, minX + 10), maxY: Math.max(maxY, minY + 10)};
  }
  function paintBoardCanvas(canvas, doc, poweredList, R) {
    if (!canvas || !doc) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width || 440));
    const h = Math.max(150, Math.round(rect.height || 204));
    const dpr = Math.min(2, activeWin().devicePixelRatio || globalThis.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext("2d");
    g.save();
    g.scale(dpr, dpr);
    const dark = darkCanvas();
    const cs = (activeWin().getComputedStyle || getComputedStyle)(activeDoc().documentElement);
    const bg = cs.getPropertyValue("--canvas-bg").trim() || (dark ? "#161a1e" : "#eff2f6");
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // Subtle CAD dot grid
    g.fillStyle = dark ? "rgba(255,255,255,.07)" : "rgba(15,23,42,.08)";
    for (let gx = 12; gx < w; gx += 16) for (let gy = 12; gy < h; gy += 16) g.fillRect(gx, gy, 1, 1);

    const b = boardBounds(doc);
    const bw = Math.max(1, b.maxX - b.minX), bh = Math.max(1, b.maxY - b.minY);
    const pad = 16;
    const sc = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh);
    const ox = (w - bw * sc) / 2 - b.minX * sc;
    const oy = (h - bh * sc) / 2 - b.minY * sc;
    const tx = x => ox + x * sc, ty = y => oy + y * sc;

    // Board outline substrate
    const outline = boardOutline(doc);
    g.beginPath();
    if (outline) {
      outline.forEach((p, i) => {
        const px = Array.isArray(p) ? p[0] : p.x, py = Array.isArray(p) ? p[1] : p.y;
        if (i === 0) g.moveTo(tx(px), ty(py)); else g.lineTo(tx(px), ty(py));
      });
      g.closePath();
    } else g.rect(tx(b.minX), ty(b.minY), bw * sc, bh * sc);
    g.fillStyle = dark ? "#142620" : "#dfece6";
    g.fill();
    g.strokeStyle = dark ? "rgba(130,210,165,.45)" : "rgba(38,110,76,.45)";
    g.lineWidth = 1.25;
    g.stroke();

    // Copper pours, tracks (it.points polylines), vias and parts
    const items = Array.isArray(doc.items) ? doc.items : [];
    for (const it of items) {
      if ((it.kind === "polygon" || it.kind === "pour") && !it.cutout && !it.shelved && !it.keepout && Array.isArray(it.points) && it.points.length >= 3) {
        g.beginPath();
        it.points.forEach((p, i) => { if (i === 0) g.moveTo(tx(p[0]), ty(p[1])); else g.lineTo(tx(p[0]), ty(p[1])); });
        g.closePath();
        g.fillStyle = dark ? "rgba(86,156,118,.14)" : "rgba(50,120,86,.12)";
        g.fill();
      }
    }
    g.lineCap = "round"; g.lineJoin = "round";
    for (const it of items) {
      if (it.kind === "track" && Array.isArray(it.points) && it.points.length >= 2) {
        g.beginPath();
        g.moveTo(tx(it.points[0][0]), ty(it.points[0][1]));
        for (let i = 1; i < it.points.length; i++) g.lineTo(tx(it.points[i][0]), ty(it.points[i][1]));
        g.strokeStyle = dark ? "rgba(180,210,195,.26)" : "rgba(45,80,68,.24)";
        g.lineWidth = Math.max(1, (it.width || 0.25) * sc);
        g.stroke();
      }
    }
    for (const it of items) {
      if (it.kind === "via" && fin(it.x) && fin(it.y)) {
        g.beginPath();
        g.arc(tx(it.x), ty(it.y), Math.max(1.5, (it.diameter || 0.6) * sc * 0.5), 0, Math.PI * 2);
        g.fillStyle = dark ? "rgba(218,188,112,.55)" : "rgba(165,125,42,.5)";
        g.fill();
      }
    }

    // Heatsinks
    for (const s of (setup?.sinks || [])) {
      if (!Array.isArray(s.box) || s.box.length < 4) continue;
      const x1 = tx(s.box[0]), y1 = ty(s.box[1]), sw = Math.max(6, (s.box[2] - s.box[0]) * sc), sh = Math.max(6, (s.box[3] - s.box[1]) * sc);
      g.fillStyle = dark ? "rgba(76,162,255,.22)" : "rgba(37,99,235,.16)";
      g.strokeStyle = dark ? "rgba(120,190,255,.8)" : "rgba(37,99,235,.7)";
      g.lineWidth = 1;
      g.fillRect(x1, y1, sw, sh); g.strokeRect(x1, y1, sw, sh);
    }

    // Solved thermal heatmap overlay (if solved)
    if (R) {
      const li = layerIndex(R), gr = R.res.grid, img = image(R, li, dark);
      g.save();
      g.imageSmoothingEnabled = true;
      g.globalAlpha = 0.88;
      g.drawImage(img, tx(gr.x0), ty(gr.y0), gr.nx * gr.h * sc, gr.ny * gr.h * sc);
      g.restore();
    }

    // Parts & powered component heat halos
    const powerByRef = new Map((poweredList || []).map(p => [p.ref, p.power]));
    const maxP = Math.max(0.5, ...(poweredList || []).map(p => p.power || 0));
    g.font = "600 10px system-ui, -apple-system, sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    for (const it of items) {
      if (it.kind !== "part" || !fin(it.x) || !fin(it.y)) continue;
      const px = tx(it.x), py = ty(it.y);
      const pw = powerByRef.get(it.ref) || 0;
      if (pw > 0 && !R) {
        const rad = Math.max(12, Math.min(34, 14 + (pw / maxP) * 18));
        const grad = g.createRadialGradient(px, py, 2, px, py, rad);
        grad.addColorStop(0, "rgba(249,115,22,.65)");
        grad.addColorStop(0.55, "rgba(245,158,11,.24)");
        grad.addColorStop(1, "rgba(245,158,11,0)");
        g.fillStyle = grad;
        g.beginPath(); g.arc(px, py, rad, 0, Math.PI * 2); g.fill();
      }
      const box = Math.max(5, Math.min(11, 2.4 * sc));
      g.fillStyle = pw > 0 ? (dark ? "#fb923c" : "#ea580c") : (dark ? "rgba(220,232,240,.35)" : "rgba(51,65,85,.32)");
      g.fillRect(px - box / 2, py - box / 2, box, box);
      if (it.ref) {
        g.fillStyle = pw > 0 ? (dark ? "#fef3c7" : "#7c2d12") : (dark ? "rgba(205,220,232,.55)" : "rgba(51,65,85,.62)");
        g.fillText(pw > 0 ? it.ref + " " + r2(pw) + "W" : it.ref, px, py - box / 2 - 6);
      }
    }

    // Solved peak hotspot marker
    if (R?.report?.hotspots?.length) {
      const hot = R.report.hotspots[0];
      const hx = tx(hot.at[0]), hy = ty(hot.at[1]);
      g.beginPath(); g.arc(hx, hy, 6, 0, Math.PI * 2);
      g.strokeStyle = "#ffffff"; g.lineWidth = 2; g.stroke();
      g.beginPath(); g.arc(hx, hy, 3, 0, Math.PI * 2);
      g.fillStyle = "#ef4444"; g.fill();
    }
    g.restore();
  }

  // ---------------------------------------------------------------- Current Capacity Check
  function paintCurrent() {
    const doc = board(), o = state.opts, R = state.check?.docId === doc?.id ? state.check : null;
    const hasRule = (() => { try { return (globalThis.WaffleRules?.effective?.(doc, H.project())?.list || []).some(r => r.type === "currentCapacity"); } catch { return false; } })();

    // Header badge
    if (R) {
      const f = R.res.summary.failing;
      ui.badge.textContent = f ? f + " over limit" : "All within rise";
      ui.badge.dataset.tone = f ? "danger" : "success";
    } else {
      ui.badge.textContent = "IPC-2152";
      delete ui.badge.dataset.tone;
    }

    const left = el("div", null, "ui-workspace-controls");
    left.append(WaffleUIKit.notice({text: hasRule
      ? "Current capacity rules set scopes and limits; the settings below apply where no rule matches."
      : "No current capacity rule yet. Every net with a current is checked with these defaults.", doc: activeDoc()}));
    left.append(WaffleUIKit.section("IPC-2152 parameters", {},
      propRow("Allowed rise", numInput(o.max_rise, v => { o.max_rise = v > 0 ? v : 10; }, {min: "1", unit: "Δ°C", label: "Allowed temperature rise (°C)"}), "°C"),
      propRow("Method", select(Object.entries(CC().METHODS), o.method, v => { o.method = v; }, "Method")),
      propRow("Current", select([["both", "Larger of required and PDN"], ["rule", "Required (net or class)"], ["pdn", "PDN analyser currents"]], o.source, v => { o.source = v; }, "Current source")),
      WaffleUIKit.propRow("", button("Current capacity rule…", () => rulesEditor(), "ui-button", "Design › Current capacity rules…"))));

    const right = el("div", null, "ui-workspace-stage thm-stage");
    const stHd = el("div", null, "ui-workspace-stage-hd");
    stHd.append(el("span", "Conductor capacity"), el("span", R ? R.res.summary.nets + " net" + (R.res.summary.nets === 1 ? "" : "s") : "Ready", "ui-badge"));
    right.append(stHd);

    const stats = el("div", null, "ui-stat-grid thm-stats");
    const s = R?.res?.summary;
    stats.append(
      statCell("Conductors", s ? String(s.checked) : "—"),
      statCell("Over limit", s ? String(s.failing) : "—", s ? (s.failing ? "danger" : "success") : ""),
      statCell("Worst rise", s ? fmtT(s.worstRise) : "—"));
    right.append(stats);

    if (!R) {
      right.append(WaffleUIKit.empty({title: "No capacity check yet", centred: true,
        text: "Click Analyse current capacity to evaluate every track, pad and via carrying a net or PDN current against IPC-2152."}));
    } else {
      const resBox = el("div", null, "thm-res-body");
      if (R.revision !== H.revision()) resBox.append(el("p", "Board changed since the analysis; analyse again.", "thm-readout"));
      resBox.append(table(["Object", "Net", "Size", "Current", "Allowed", "Rise", ""], R.res.rows.slice(0, 500).map(x => ({id: x.id, at: x.at, status: x.ok ? "ok" : "fail",
        cells: [x.kind === "via" ? "Via" : x.kind === "pad" ? x.label.replace(/ \S+$/, "") : "Track " + x.layer, x.net, x.kind === "via" ? Waffle.units.format(x.drill, H.units(), 2) + " hole" : Waffle.units.format(x.width, H.units(), 2),
          x.partial ? [fmtA(x.current) + " part", "PDN, some rails off" + (x.rails?.length ? " (" + x.rails.join(", ") + ")" : "")] : x.together ? [fmtA(x.current) + " all", "PDN, all rails together"] : fmtA(x.current) + (x.basis === "pdn" ? " PDN" : ""), fmtA(x.allowed), fmtT(x.rise), x.ok ? "OK" : "Over"]})), "No net has a current. Set one in a current capacity rule, or analyse power nets in Tools › PDN analyser."));
      const notes = el("ul", null, "ui-tool-notes");
      for (const n of R.res.notes) notes.append(el("li", n));
      notes.append(el("li", "Each conductor is treated as isolated in still air (IPC-2152). Neighbouring heat adds to the rise: see Temperature rise map."));
      resBox.append(notes);
      right.append(resBox);
    }

    ui.body.append(left, right);
    ui.msgBtn.disabled = !R;
    ui.run = button("Analyse current capacity", () => runCheck(), "ui-button", "Check every track, pad and via of nets with a current");
    ui.run.dataset.variant = "primary";
    if (job) ui.run.disabled = true;
    ui.footEnd.append(ui.run);
  }
  async function runCheck() {
    const doc = board();
    if (!doc) return;
    const out = await analyse("thermal.capacity", {doc, opts: {...state.opts}, project: H.project()});
    if (!out) return;
    const s = out.value.summary;
    state.check = {docId: doc.id, revision: out.revision, res: out.value};
    say(ofBoard(doc) + notSolved(s) + "Checked " + WaffleI18n.plural(s.checked, "conductor") + " in " + s.ms + " ms" + (s.failing ? " · " + s.failing + " over the allowed rise" : ""), s.failing || notSolved(s) ? "warn" : "ok");
    currentMessages(false);
    paint(); H.invalidate();
  }
  function currentMessages(show) {
    const M = globalThis.WaffleMessages, R = state.check;
    if (!M || !R) return;
    const name = H.project().documents.find(x => x.id === R.docId)?.name || "";
    const list = R.res.violations.map(v => ({class: v.severity, source: "Current capacity", text: v.title + ": " + Waffle.units.told(v, "detail", H.units()), document: name, documentId: R.docId, objectId: v.id || null, point: v.at || null}));
    list.unshift(...notSolvedMessage(R.res.summary, "Current capacity", name, R.docId));
    list.push({class: "Info", source: "Current capacity", text: "Current capacity: " + WaffleI18n.plural(R.res.summary.checked, "conductor") + " checked, " + R.res.summary.failing + " over the allowed rise.", document: name, documentId: R.docId});
    if (show) M.show(H.messageContext?.(), {title: "Current capacity", group: "Current capacity", messages: list, focus: true}); else M.set("Current capacity", list);
  }
  // Design › Design rules › Current Capacity: the Rules editor, opened on that rule type.
  function rulesEditor() {
    if (!board()) { H.info("Open a board layout first."); return; }
    H.act("rules");
    let tries = 0;
    const pick = () => {
      const tree = document.querySelector("dialog.rules-editor[open] [role=tree]");
      const item = tree && [...tree.querySelectorAll("[role=treeitem]")].find(n => /^Current Capacity\b/.test(n.textContent.trim()));
      if (item) { item.click(); item.focus?.(); return; }
      if (++tries < 40) setTimeout(pick, 50);
    };
    setTimeout(pick, 0);
  }

  // ---------------------------------------------------------------- Temperature Rise Map
  function fmtWinS(s) {
    if (!fin(s)) return "—";
    const a = Math.abs(s);
    if (a >= 1) return s.toFixed(3) + " s";
    if (a >= 1e-3) return (s * 1e3).toFixed(2) + " ms";
    if (a >= 1e-6) return (s * 1e6).toFixed(1) + " µs";
    return (s * 1e9).toFixed(1) + " ns";
  }
  const activeSpiceLosses = doc => (doc && state.spiceLosses && state.spiceDocId === doc.id && (!state.spiceValid || state.spiceValid()) ? state.spiceLosses : null);
  async function importSpiceLosses() {
    const doc = board();
    if (!doc) return;
    const reqId = ++spiceReqId;
    const held = WaffleProjectSession.capture(H, {document: true});
    const ext = globalThis.WaffleExtensions;
    if (!ext?.execute) {
      say("SPICE extension is not loaded. Run a transient simulation in Design › Simulate first.", "warn");
      return;
    }
    try {
      const pl = await ext.execute("spice.powerLoss", [{}]);
      if (reqId !== spiceReqId || !held() || !isOpen) return;
      if (!pl || pl.error || !Array.isArray(pl.losses) || !pl.losses.length) {
        say(pl?.error || "No SPICE switching losses available. Run a transient (.tran) simulation first.", "warn");
        return;
      }
      state.spiceLosses = pl;
      state.spiceDocId = doc.id;
      state.spiceValid = held;
      state.spiceEdited.clear();
      const matchedList = TH().powers(doc, H.defs(), H.project(), setup, null, {spiceLosses: pl, spiceOverrides: true, manualOverrideRefs: state.spiceEdited});
      const matched = matchedList.spice?.count || 0, matchedW = matchedList.spice?.totalW || 0;
      view.added = "power";
      const w = pl.window;
      if (!matched) {
        say("Imported SPICE losses: 0 of " + pl.losses.length + " part" + (pl.losses.length === 1 ? "" : "s") + " matched on this board.", "warn");
      } else {
        say("Imported SPICE losses: matched " + matched + " of " + pl.losses.length + " part" + (pl.losses.length === 1 ? "" : "s") +
          " (" + r2(matchedW) + " W" + (w ? ", " + fmtWinS(w.startS) + "–" + fmtWinS(w.endS) : "") + ").", "ok");
      }
      paint();
    } catch (e) {
      if (reqId === spiceReqId && held() && isOpen) say(e.message || "Could not import SPICE losses.", "warn");
    }
  }
  function paintMap() {
    const S = setup, doc = board(), R = current(), spice = activeSpiceLosses(doc);
    let list = [];
    try { list = TH().powers(doc, H.defs(), H.project(), S, null, {spiceLosses: spice, spiceOverrides: !!spice, manualOverrideRefs: state.spiceEdited}); } catch { list = []; } // silent: probe
    const totalPower = r2(list.reduce((s, p) => s + p.power, 0));

    // Header badge
    if (R) {
      const s = R.report.summary;
      ui.badge.textContent = "Peak " + s.maxTemperature + " °C";
      ui.badge.dataset.tone = s.maxTemperature >= WARN_C || s.overJunctionLimit ? "danger" : "success";
    } else {
      ui.badge.textContent = "Estimate";
      delete ui.badge.dataset.tone;
    }

    // ---- Left controls pane
    const left = el("div", null, "ui-workspace-controls");
    left.append(WaffleUIKit.notice({tone: "warning", text: "Steady-state grid estimate of copper, dielectric and vias with convection. Verify critical parts with full thermal simulation.", doc: activeDoc()}));

    const airSel = select([["natural", "Natural air (h 10)"], ["forced-1", "Forced air ≈ 1 m/s (h 25)"], ["forced-3", "Forced air ≈ 3 m/s (h 50)"], ["forced-5", "Forced air ≈ 5 m/s (h 80)"], ["custom", "Custom h"]], S.air,
      v => { S.air = v; if (v !== "custom") { S.hTop = S.hBottom = TH().AIR[v]; } paint(); }, "Air");
    const env = [
      propRow("Ambient", numInput(S.ambient, v => { S.ambient = v ?? 25; }, {label: "Ambient temperature (°C)"}), "°C"),
      propRow("Air", airSel)];
    if (S.air === "custom") env.push(
      propRow("h top", numInput(S.hTop, v => { S.hTop = v ?? 10; }, {min: "0.1", label: "Top face h (W/m²·K)"}), "W/m²K"),
      propRow("h bottom", numInput(S.hBottom, v => { S.hBottom = v ?? 10; }, {min: "0.1", label: "Bottom face h (W/m²·K)"}), "W/m²K"));
    env.push(propRow("Board edges", select([["adiabatic", "Insulated"], ["convective", "Convective"], ["fixed", "Held at ambient"]], S.edge, v => { S.edge = v; paint(); }, "Board edges")));
    if (S.edge === "convective") env.push(propRow("h edge", numInput(S.hEdge, v => { S.hEdge = v ?? 10; }, {min: "0", label: "Edge h (W/m²·K)"}), "W/m²K"));
    left.append(WaffleUIKit.section("Environment and cooling", {}, ...env));

    left.append(WaffleUIKit.section("Heat sources", {actions: [meta(totalPower + " W")]},
      check("Component power", S.includeParts, v => { S.includeParts = v; }), check("PDN I²R losses", S.includePDN, v => { S.includePDN = v; }), check("Coupled electro-thermal (ρ(T))", S.coupled, v => { S.coupled = v; })));

    // Part power: each powered part's power, editable
    const pt = el("table", null, "ui-tool-table thm-powers"), tb = el("tbody"), hr = el("tr");
    for (const c of ["Part", "Power", "From"]) hr.append(el("th", c, null, {scope: "col"}));
    const th = el("thead"); th.append(hr); pt.append(th, tb);
    for (const p of list) {
      const tr = el("tr");
      const inp = numInput(p.power, v => {
        S.power[p.ref] = Math.max(0, v ?? 0);
        if (spice) state.spiceEdited.add(p.ref.toUpperCase());
        ui?.redrawMap?.();
      }, {min: "0", unit: "W", label: p.ref + " power (W)"});
      const td = el("td"); td.append(withUnit(inp, "W"));
      const srcTd = el("td");
      if (p.source === "spice") {
        const b = el("span", "SPICE", "ui-badge");
        b.dataset.tone = "accent";
        srcTd.append(b);
      } else srcTd.textContent = p.source;
      tr.append(el("td", p.ref), td, srcTd);
      tb.append(tr);
    }
    const importSpiceBtn = action("Import SPICE", () => { importSpiceLosses(); }, "Import steady-state device power dissipation from the latest SPICE transient run");
    const clearSpiceBtn = spice ? action("Clear SPICE", () => {
      state.spiceLosses = null; state.spiceDocId = null; state.spiceValid = null; state.spiceEdited.clear(); paint();
    }, "Clear imported SPICE switching losses") : null;
    const addSelected = action("Add selected", () => {
      const ids = new Set(H.selection()), parts = doc.items.filter(i => ids.has(i.id) && i.kind === "part" && i.ref);
      if (!parts.length) { say("Select parts on the board first."); return; }
      for (const p of parts) if (!(S.power[p.ref] > 0)) S.power[p.ref] = .5;
      view.added = "power"; paint();
    }, "Give the selected parts a power (0.5 W; edit it in the table)");
    // A section the user just added to opens, so the addition shows.
    const added = view.added; view.added = null;
    const spiceBanner = spice?.window
      ? el("p", "SPICE window " + fmtWinS(spice.window.startS) + "–" + fmtWinS(spice.window.endS) +
          (spice.window.cycles ? " (" + spice.window.cycles + " cycle" + (spice.window.cycles === 1 ? "" : "s") + ")" : "") +
          " · " + (list.spice?.count || 0) + " matched · " + r2(list.spice?.totalW || 0) + " W", "thm-note")
      : null;
    left.append(WaffleUIKit.section("Part power (" + list.length + " part" + (list.length === 1 ? "" : "s") + ", " + totalPower + " W)",
      {collapsible: true, open: added === "power" || list.length > 0 && list.length <= 6, actions: [importSpiceBtn, ...(clearSpiceBtn ? [clearSpiceBtn] : []), addSelected]},
      ...(spiceBanner ? [spiceBanner] : []),
      list.length ? pt : WaffleUIKit.empty({text: "No part has a power. Add \"Power Dissipation\" (W) to parts, import SPICE losses, or add selected parts."})));

    // Heatsinks
    const sinks = S.sinks.map((s, i) => {
      const row = el("div", null, "thm-sink-row");
      const valNum = s.mode === "fixed"
        ? numInput(s.rise, v => { s.rise = v ?? 0; }, {unit: "Δ°C", label: "Rise held (°C above ambient)"})
        : numInput(s.h, v => { s.h = v ?? 1000; }, {min: "0", label: "Heatsink h (W/m²·K)"});
      const valMeasure = withUnit(valNum, s.mode === "fixed" ? "°C" : "W/m²K");
      row.append(el("span", (s.name || "Heatsink " + (i + 1)) + " · " + s.side, "thm-note"),
        select([["h", "h"], ["fixed", "Held at"]], s.mode, v => { s.mode = v; paint(); }, "Heatsink kind"),
        valMeasure,
        button("Remove", () => { S.sinks.splice(i, 1); paint(); }, "ui-button", "Remove this heatsink"));
      return row;
    });
    const addSink = side => () => {
      const ids = new Set(H.selection()), sel = doc.items.filter(i => ids.has(i.id));
      let b = null;
      for (const i of sel) {
        const pts = Array.isArray(i.points) ? i.points : fin(i.x) ? [[i.x - 2, i.y - 2], [i.x + 2, i.y + 2]] : [];
        for (const p of pts) b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]];
      }
      if (!b) { say("Select the objects the heatsink covers first."); return; }
      S.sinks.push({id: "sink" + Date.now().toString(36), name: "", side, box: b, mode: "h", h: 1000, rise: 0});
      view.added = "sinks"; paint();
    };
    left.append(WaffleUIKit.section("Heatsinks (" + S.sinks.length + ")", {collapsible: true, open: added === "sinks", actions: [
      action("Add on top", addSink("top"), "Add a heatsink on the top face over selected objects"),
      action("Add on bottom", addSink("bottom"), "Add a heatsink or cold plate on the bottom face")]}, ...sinks));

    left.append(WaffleUIKit.section("Grid and materials", {collapsible: true, open: false},
      propRow("Grid pitch", numInput(S.pitch, v => { S.pitch = v; }, {min: "0", length: H.units(), label: "Grid pitch (" + H.units() + ")", placeholder: "auto"}), H.units()),
      propRow("Node cap", numInput(S.maxNodes / 1000, v => { S.maxNodes = Math.round((v ?? 300) * 1000); }, {min: "1", label: "Grid node cap (thousands)"}), "k"),
      propRow("Dielectric k ⊥", numInput(S.kz, v => { S.kz = v ?? .3; }, {min: "0.01", label: "FR-4 through-plane conductivity (W/m·K)"}), "W/m·K"),
      propRow("Dielectric k ∥", numInput(S.kxy, v => { S.kxy = v ?? .8; }, {min: "0.01", label: "FR-4 in-plane conductivity (W/m·K)"}), "W/m·K"),
      propRow("Via plating", numInput(r2(S.plating * 1000), v => { S.plating = (v ?? 25) / 1000; }, {min: "1", label: "Via plating (µm)"}), "µm")));

    // ---- Right live PCB stage
    const right = el("div", null, "ui-workspace-stage thm-stage");
    const stHd = el("div", null, "ui-workspace-stage-hd");
    stHd.append(el("span", R ? "Temperature rise map" : "Live PCB thermal map"));
    const stCtl = el("div", null, "thm-stage-ctl");
    if (R) {
      const seg = WaffleUIKit.segmented([["on", "Map on"], ["off", "Off"]], {value: view.show, label: "Overlay", size: "sm", onChange: k => { view.show = k; paint(); H.invalidate(); }});
      const layerSel = el("select", null, "ui-compact-field", {"aria-label": "Layer shown"});
      option(layerSel, "active", "Active layer", view.layer === "active");
      for (const l of R.report.layers) option(layerSel, l.layer, l.layer + " (+" + l.maxRise + " °C)", view.layer === l.layer);
      layerSel.onchange = () => { view.layer = layerSel.value; images.clear(); ui?.redrawMap?.(); H.invalidate(); };
      stCtl.append(seg, layerSel);
    } else {
      const b = boardBounds(doc);
      stCtl.append(meta(Waffle.units.value(b.maxX - b.minX, H.units(), 0) + " × " + Waffle.units.format(b.maxY - b.minY, H.units(), 0) + " · " + list.length + " powered"));
    }
    stHd.append(stCtl);
    right.append(stHd);

    const well = el("div", null, "ui-cad-well");
    const canvas = el("canvas", null, "thm-canvas", {"aria-label": "Board thermal preview"});
    well.append(canvas);
    right.append(well);
    ui.redrawMap = () => paintBoardCanvas(canvas, doc, list, R);
    (activeWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => ui?.redrawMap?.());

    if (R) {
      const rep = R.report, s = rep.summary, dark = darkCanvas();
      const legend = el("div", null, "ui-tool-legend", {role: "img", "aria-label": "Temperature rise " + scale(R).lo.toFixed(1) + " to " + s.maxRise + " °C above " + s.ambient + " °C ambient"});
      const bar = el("div", null, "ui-tool-ramp");
      bar.style.backgroundImage = TH().gradient(dark);
      legend.append(el("span", "+" + scale(R).lo.toFixed(1) + " °C", "ui-tool-tick"), bar, el("span", "+" + s.maxRise + " °C", "ui-tool-tick"));
      right.append(legend);
      ui.readout = el("p", (R.revision !== H.revision() ? "Board changed since the analysis; analyse again · " : "") + "Hover over the board for a reading.", "thm-readout", {"aria-live": "off"});
      right.append(ui.readout);
    } else ui.readout = null;

    // 3-cell summary stats
    const stats = el("div", null, "ui-stat-grid thm-stats");
    const rs = R?.report?.summary;
    stats.append(
      statCell("Peak board", rs ? rs.maxTemperature + " °C" : "—", rs ? (rs.maxTemperature >= WARN_C ? "danger" : "success") : ""),
      statCell("Peak Tj", rs?.maxJunction != null ? rs.maxJunction + " °C" : "—", rs?.overJunctionLimit ? "danger" : (rs?.maxJunction != null ? "success" : "")),
      statCell("Total power", (rs ? rs.power : totalPower) + " W"));
    right.append(stats);

    // Results tabs & table (or clean centered empty state before solve)
    if (!R) {
      right.append(WaffleUIKit.empty({title: "No thermal solution yet", centred: true,
        text: refusal() || "Click Analyse temperatures to compute steady-state board temperatures, hotspot locations and copper heat spreading."}));
    } else {
      const rBody = el("div", null, "thm-res-body");
      const rTabs = WaffleUIKit.tabs([["hotspots", "Hotspots (" + R.report.hotspots.length + ")"], ["parts", "Parts (" + R.report.parts.length + ")"], ["model", "Model"]],
        {value: view.sub, label: "Temperature results", panel: rBody, onChange: k => { view.sub = k; paint(); }});
      rTabs.classList.add("thm-res-tabs");
      rTabs.dataset.underline = "";
      const rep = R.report, s = rep.summary;
      if (view.sub === "hotspots") rBody.append(table(["Where", "Layer", "Rise", "Temp"], rep.hotspots.map(h => ({id: h.id, at: h.at, status: h.temperature >= WARN_C ? "fail" : "",
        cells: [(h.ref ? h.ref + " · " : "") + h.at[0].toFixed(1) + ", " + h.at[1].toFixed(1), h.layer, "+" + h.rise.toFixed(1) + " °C", h.temperature.toFixed(1) + " °C"]}))));
      if (view.sub === "parts") {
        const partStatus = p => p.status === "fail" || (p.temperature != null && p.temperature >= WARN_C) ? ["fail", "Fail"] : p.status === "warn" ? ["warn", "Low margin"] : p.tj != null ? ["ok", "OK"] : ["", "—"];
        rBody.append(table(["Part", "Power", "Board", "Tj", "Max Tj", "Margin", "θJB", "Status"], rep.parts.map(p => {
          const [st, lbl] = partStatus(p);
          return {id: p.id, at: p.at, status: st,
            cells: [p.ref, p.power + " W", p.temperature == null ? "—" : p.temperature.toFixed(1) + " °C", p.tj == null ? "—" : p.tj.toFixed(1) + " °C", p.tjMax != null ? p.tjMax + " °C" : "—", p.margin == null ? "—" : (p.margin >= 0 ? "+" : "") + p.margin.toFixed(1) + " °C", p.thetaJB != null ? p.thetaJB + " °C/W" : "—", lbl]};
        }), "No powered parts."));
      }
      if (view.sub === "model") {
        const notes = el("ul", null, "ui-tool-notes");
        notes.append(el("li", "Grid " + Waffle.units.format(s.pitch, H.units()) + ", " + s.nodes.toLocaleString() + " nodes, " + s.iterations + " CG iterations (MIC(0)), " + Math.round(R.ms) + " ms; energy balance " + (s.balance * 100).toFixed(3) + " %."));
        if (rep.coupled) {
          const c = rep.coupled;
          notes.append(el("li", "Coupled electro-thermal: " + c.iterations + " iteration" + (c.iterations === 1 ? "" : "s") + (c.runaway ? " — thermal runaway detected" : c.converged ? " (converged, max ΔT " + c.maxDeltaT + " °C)" : " (max ΔT " + c.maxDeltaT + " °C)") + "."));
        }
        for (const a of rep.assumptions) notes.append(el("li", a));
        for (const n of rep.notes) notes.append(el("li", n));
        rBody.append(notes);
      }
      right.append(rTabs, rBody);
    }

    ui.body.append(left, right);
    ui.msgBtn.disabled = !R;
    ui.run = button("Analyse temperatures", () => solveMap(), "ui-button", "Solve the temperature rise");
    ui.run.dataset.variant = "primary";
    if (job) ui.run.disabled = true;
    ui.footEnd.append(ui.run);
  }
  // Why the last analysis gave no temperatures, as long as nothing it read has changed.
  const inputs = () => JSON.stringify([docId, H.revision(), TH().normalize(setup)]), refusal = () => state.refused?.inputs === inputs() ? state.refused.reason : "";
  function current() {
    const doc = board(), R = state.map;
    return doc && R && R.docId === doc.id ? R : null;
  }
  // Solves in a worker (WaffleJobHost), one analysis at a time. The answer is of the board as it is now, whatever is
  // edited meanwhile. Null when it was cancelled or failed; a failure has been said.
  async function analyse(kind, input) {
    H.putMoveBack();
    const of = inputs(), handle = WaffleJobHost.run(kind, {defs: H.defs(), ...input}, {key: "thermal", revision: H.revision()});
    job = handle;
    const back = ui && WaffleUIKit.jobProgress(ui.status, handle, WaffleCopperSolver.progressText, ui.run === activeDoc().activeElement ? ui.run : null);
    if (ui?.run) ui.run.disabled = true;
    try { return await handle.done; }
    catch (e) {
      if (job !== handle) return null;
      if (kind === "thermal.map" && !e.cancelled) state.refused = {inputs: of, reason: e.message};
      say(e.cancelled ? "Analysis cancelled." : ofBoard(input.doc) + e.message, e.cancelled ? "" : "error"); return null;
    }
    finally { if (job === handle) { job = null; if (ui?.run) { ui.run.disabled = false; back?.(ui.run); } } }
  }
  async function solveMap() {
    const doc = board();
    if (!doc) return;
    save();
    const spice = activeSpiceLosses(doc);
    const t0 = now(), out = await analyse("thermal.map", {
      doc, setup: TH().normalize(setup),
      opts: {project: H.project(), ...(spice ? {spiceLosses: spice, spiceOverrides: true, manualOverrideRefs: new Set(state.spiceEdited)} : {})}
    });
    if (!out) { if (refusal() && !current()) { say("Not analysed.", "error"); paint(); } return; }
    const {result, report, coupled: c} = out.value, rs = report.summary, ms = now() - t0;
    state.map = {docId: doc.id, revision: out.revision, res: result, report, stamp: ++stamp, ms};
    images.clear();
    const tj = rs.maxJunction != null ? " · Tj " + rs.maxJunction + " °C" : "";
    say(ofBoard(doc) + notSolved(rs) + (c ? "Coupled solved in " + c.iterations + " iter (" + Math.round(ms) + " ms) · peak " + rs.maxTemperature + " °C" + tj + (c.runaway ? " · RUNAWAY" : "")
      : "Solved in " + Math.round(ms) + " ms · peak rise +" + rs.maxRise + " °C (" + rs.maxTemperature + " °C)" + tj + " · an estimate"),
      c?.runaway || notSolved(rs) || rs.overJunctionLimit || rs.maxTemperature >= WARN_C ? "warn" : "ok");
    mapMessages(false);
    fadeIn();
    paint(); H.invalidate();
  }
  // The overlay eases in (WaffleMotion; instant when motion is off).
  function fadeIn() {
    const M = globalThis.WaffleMotion;
    if (!M?.animate || !M.enabled?.()) { view.fade = 1; return; }
    view.fade = 0;
    M.animate({duration: "base", ease: "decelerate", step: t => { view.fade = t; H.redraw?.(); }, done: () => { view.fade = 1; H.redraw?.(); }});
  }
  function mapMessages(show) {
    const M = globalThis.WaffleMessages, R = state.map;
    if (!M || !R) return;
    const name = H.project().documents.find(x => x.id === R.docId)?.name || "", s = R.report.summary;
    const list = R.report.hotspots.map(h => ({class: h.temperature >= WARN_C ? "Warning" : "Info", source: "Thermal", document: name, documentId: R.docId, objectId: h.id || null, point: h.at,
      text: "Hotspot (estimate) " + (h.ref ? "near " + h.ref + " " : "") + "on " + h.layer + ": +" + h.rise.toFixed(1) + " °C, " + h.temperature.toFixed(1) + " °C at " + s.ambient + " °C ambient"}));
    for (const p of R.report.parts || []) if (p.status === "fail" && p.tj != null) {
      list.push({class: "Warning", source: "Thermal", document: name, documentId: R.docId, objectId: p.id || null, point: p.at,
        text: "Junction temp " + p.ref + ": Tj " + p.tj.toFixed(1) + " °C exceeds max " + p.tjMax + " °C (board " + (p.temperature?.toFixed(1) ?? "—") + " °C, θJB " + p.thetaJB + " °C/W)"});
    }
    list.unshift(...notSolvedMessage(s, "Thermal", name, R.docId));
    list.push({class: "Info", source: "Thermal", document: name, documentId: R.docId, text: "Temperature rise map (estimate): peak +" + s.maxRise + " °C, " + s.power + " W, " + Waffle.units.format(s.pitch, H.units()) + " grid."});
    if (show) M.show(H.messageContext?.(), {title: "Thermal", group: "Thermal", messages: list, focus: true}); else M.set("Thermal", list);
  }

  // ---------------------------------------------------------------- overlay
  function layerIndex(R) {
    const key = view.layer === "active" ? (H.activeLayer?.() || "Top") : view.layer;
    let li = R.res.layers.findIndex(l => l.key === key);
    if (li < 0) li = /bottom/i.test(String(key)) ? R.res.layers.length - 1 : 0;   // a non-copper active layer: its side
    return li;
  }
  // One scale for every layer: the coolest to the hottest board cell (rise above ambient).
  function scale(R) { const s = R.report.summary, lo = fin(s.minRise) ? Math.max(0, s.minRise) : 0; return {lo, span: Math.max(1e-6, s.maxRise - lo)}; }
  function image(R, li, dark) {
    const key = R.stamp + "|" + li + "|" + dark;
    if (images.has(key)) return images.get(key);
    // Painted onto the board in the editor's window, so it belongs to the editor's document: one
    // made in a torn-off window would keep that window alive after it closes.
    const g = R.res.grid, lay = R.res.layers[li], c = document.createElement("canvas");
    c.width = g.nx; c.height = g.ny;
    const ctx = c.getContext("2d"), img = ctx.createImageData(g.nx, g.ny), px = img.data, sc = scale(R);
    for (let i = 0; i < g.nx * g.ny; i++) {
      const v = lay.t[i];
      if (!(v === v)) continue;
      const col = TH().ramp((v - sc.lo) / sc.span, dark), o = 4 * i;
      px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2]; px[o + 3] = Math.round(190 * Math.min(1, R.res.board[i]));
    }
    ctx.putImageData(img, 0, 0);
    images.set(key, c);
    while (images.size > 8) images.delete(images.keys().next().value);
    return c;
  }
  function draw(g, info) {
    const R = current();
    if (!R || view.show === "off") return;
    const li = layerIndex(R), dark = darkCanvas(), gr = R.res.grid, c = image(R, li, dark);
    g.save();
    g.imageSmoothingEnabled = true;
    g.globalAlpha = view.fade;
    g.drawImage(c, gr.x0, gr.y0, gr.nx * gr.h, gr.ny * gr.h);
    g.restore();
    hover(g, info, R, li, dark);
  }
  function hover(g, info, R, li, dark) {
    const p = H.pointer?.();
    if (!p) return;
    const v = TH().sample(R.res, li, p), amb = R.report.summary.ambient, key = R.res.layers[li].key;
    const text = v === v && v != null ? key + " · +" + v.toFixed(1) + " °C · " + (amb + v).toFixed(1) + " °C (estimate)" : "";
    if (ui?.readout) { const t = text || "Hover over the board for a reading."; if (ui.readout.textContent !== t) ui.readout.textContent = t; }
    if (!text) return;
    const [sx, sy] = info.worldToScreen(p), dpr = info.dpr || 1;
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.font = "11px system-ui, -apple-system, sans-serif"; g.textAlign = "left"; g.textBaseline = "alphabetic"; g.globalAlpha = .92;
    const w = g.measureText(text).width + 14, x = Math.min(sx + 14, (info.width || 1e4) / dpr - w - 4), y = sy + 16;
    g.fillStyle = dark ? "rgba(20,22,26,.9)" : "rgba(250,250,248,.94)"; g.fillRect(x, y, w, 18);
    const sc = scale(R);
    g.fillStyle = TH().rgb((v - sc.lo) / sc.span, dark); g.fillRect(x, y, 4, 18);
    g.fillStyle = dark ? "#f0efec" : "#1a1a19"; g.fillText(text, x + 9, y + 13);
    g.restore();
  }
  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("thermal-map", () => open(host, "map"));
    host.registerAction("thermal-current-check", () => Promise.resolve(open(host, "current")).then(() => runCheck()));
    host.registerAction("rules-current-capacity", () => { H = host; rulesEditor(); });
    host.addRenderer(d => d?.kind === "pcb" && isOpen && view.show !== "off" && view.tab === "map" && current() ? {overlay: (g, info) => draw(g, info)} : null);
    host.on?.("document", () => {
      if (!isOpen) return;
      const doc = board();
      if (doc && doc.id !== docId) { save(); load(doc); paint(); }
    });
    host.on?.("change", () => {
      const doc = board();
      if (!isOpen || saving || doc?.id !== docId || JSON.stringify(TH().read(doc)) === stored) return;
      load(doc); paint();
    });
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);
  return Object.freeze({open: tab => open(H, tab), install, solve: () => solveMap(), check: () => runCheck(), rules: () => rulesEditor(),
    state: () => ({open: isOpen, tab: view.tab, setup, view: {...view}, map: state.map?.report || null, check: state.check?.res?.summary || null})});
})();
