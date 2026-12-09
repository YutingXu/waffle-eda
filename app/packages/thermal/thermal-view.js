"use strict";
// Thermal panel (Tools › Thermal): Current Capacity Check (IPC-2152, ipc2152.js) and Temperature
// Rise Map (thermal.js). Non-modal and docked at the right like the PDN Analyzer, so the board
// and the temperature overlay stay live. The map is an ESTIMATE: the panel says so, with its
// assumptions. Design › Rules › Current Capacity opens the Rules editor on that rule type.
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
  const view = {tab: "map", show: "on", layer: "active", sub: "hotspots", fade: 1};
  const state = {map: null, check: null, opts: {max_rise: 10, method: "ipc2152", source: "both"}};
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
  const say = (t, kind) => { if (!ui) return; ui.status.textContent = t; ui.status.dataset.kind = kind || ""; };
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
      const b = H.project().documents.find(d => d.kind === "pcb");
      if (!b) { H.info("Open a board layout for the thermal checks."); return null; }
      H.selectDocument(b.id); doc = H.doc();
    }
    if (tab) view.tab = tab;
    return globalThis.WaffleShell.openTool({
      id: "thermal",
      title: "Thermal Analysis",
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

        const tabs = el("div", null, "thm-seg ui-tabs", {role: "tablist", "aria-label": "Thermal check", "data-strip": ""});
        const body = el("div", null, "ui-split-workspace", {id: "thm-mode-panel", role: "tabpanel"});
        const footStart = el("div", null, "ui-split-foot-start");
        const msgBtn = button("Send to Messages", () => { if (view.tab === "current") currentMessages(true); else mapMessages(true); }, "ui-button", "List thermal findings in Messages");
        const status = el("span", "Steady-state thermal estimate", "thm-status", {role: "status", "aria-live": "polite"});
        footStart.append(msgBtn, status);
        const footEnd = el("div", null, "ui-split-foot-end");

        ui = {tDoc, tWin, badge, tabs, status, msgBtn, body, footEnd, readout: null, redrawMap: null};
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
        stamp++;
        job?.cancel(); job = null;
        save();
        isOpen = false;
        ui = null;
        H?.invalidate?.();
      },
    });
  }
  function load(doc) { setup = TH().read(doc); docId = doc.id; }
  function save() {
    const doc = board();
    if (!doc || doc.id !== docId || !setup) return;
    const next = TH().normalize(setup);
    if (JSON.stringify(next) === JSON.stringify(TH().read(doc)) && doc.thermal) return;
    if (!doc.thermal && JSON.stringify(next) === JSON.stringify(TH().normalize({}))) return;   // defaults: nothing to store
    try { H.edit(() => { TH().write(doc, next); }, undefined, [{doc, items: [], fields: ["thermal"]}]); } catch (e) { H.info?.(e.message); }
  }
  function paint() {
    if (!ui) return;
    // The tabs are rebuilt on every paint: a tab chosen by keyboard keeps focus, one tab stop, arrows switch (WAI-ARIA tabs).
    const active = activeDoc().activeElement, had = ui.tabs.contains(active), keys = ["map", "current"];
    const resultTabs = ui.body.contains(active?.closest(".thm-tabs"));
    const overlay = ui.body.contains(active?.closest(".thm-seg[role=radiogroup]"));
    ui.tabs.replaceChildren();
    for (const [k, t] of [["map", "Temperature Rise Map"], ["current", "Current Capacity (IPC-2152)"]]) {
      const b = button(t, () => { view.tab = k; paint(); H.invalidate(); }, "thm-seg-b ui-tab");
      b.setAttribute("role", "tab"); b.id = "thm-mode-" + k;
      const selected = view.tab === k;
      b.setAttribute("aria-selected", String(selected)); b.tabIndex = selected ? 0 : -1;
      if (selected) b.setAttribute("aria-controls", ui.body.id);
      ui.tabs.append(b);
    }
    ui.tabs.onkeydown = e => {
      const step = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[e.key];
      const end = e.key === "Home" ? 0 : e.key === "End" ? keys.length - 1 : -1;
      if (!step && end < 0) return;
      e.preventDefault();
      view.tab = keys[end >= 0 ? end : (keys.indexOf(view.tab) + step + keys.length) % keys.length];
      paint(); H.invalidate();
    };
    ui.body.setAttribute("aria-labelledby", "thm-mode-" + view.tab);
    ui.body.replaceChildren();
    ui.footEnd.replaceChildren();
    ui.redrawMap = null;
    if (view.tab === "current") paintCurrent(); else paintMap();
    if (had) ui.tabs.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});
    if (resultTabs) ui.body.querySelector('.thm-tabs [aria-selected="true"]')?.focus({preventScroll: true});
    if (overlay) ui.body.querySelector('.thm-seg [aria-checked="true"]')?.focus({preventScroll: true});
  }
  function propRow(label, input, unit) {
    if (input.matches?.("input,select,textarea")) {
      input.classList.add("ui-field");
      if (unit) input.classList.add("ui-field-number");
    }
    const row = el("label", null, "ui-prop-row");
    row.append(el("span", label));
    if (unit) {
      const m = el("span", null, "ui-field-measure");
      m.append(input, el("span", unit, "ui-field-unit"));
      row.append(m);
    } else row.append(input);
    return row;
  }
  const numInput = (value, onValue, opts) => globalThis.WaffleUIKit.nullableNumber(value, onValue, {...opts, doc: activeDoc()});
  function select(options, value, onValue, label, cls) {
    const s = el("select", null, cls || "ui-field", {"aria-label": label});
    for (const [k, t] of options) option(s, k, t, k === value);
    s.onchange = () => onValue(s.value);
    return s;
  }
  function check(label, on, onValue) {
    const lab = el("label", null, "ui-checkbox-row"), c = el("input", null, "ui-checkbox", {type: "checkbox"});
    c.checked = !!on; c.onchange = () => onValue(c.checked);
    lab.append(c, el("span", label));
    return lab;
  }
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
      for (const c of row.cells) tr.append(el("td", c));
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

    const left = el("div", null, "ui-workspace-controls thm-form");
    const notice = el("div", null, "ui-notice");
    notice.append(el("span", null, "ui-dot"), el("div", hasRule
      ? "Current Capacity rules set scopes and limits; the settings below apply where no rule matches."
      : "No Current Capacity rule yet. Every net with a current is checked with these defaults.", "ui-notice-text"));
    left.append(notice);

    const sec = el("div", null, "ui-workspace-sec");
    const sh = el("div", null, "ui-workspace-sec-hd"); sh.append(el("span", "IPC-2152 Parameters"));
    sec.append(sh,
      propRow("Allowed rise", numInput(o.max_rise, v => { o.max_rise = v > 0 ? v : 10; }, {min: "1", unit: "Δ°C", label: "Allowed temperature rise (°C)"}), "°C"),
      propRow("Method", select(Object.entries(CC().METHODS), o.method, v => { o.method = v; }, "Method")),
      propRow("Current", select([["both", "Larger of required & PDN"], ["rule", "Required (Net/Class)"], ["pdn", "PDN Analyzer currents"]], o.source, v => { o.source = v; }, "Current source")));
    left.append(sec);

    const ruleRow = el("div", null, "thm-bar-row");
    ruleRow.append(button("Current Capacity Rule…", () => rulesEditor(), "ui-button", "Design › Rules › Current Capacity"));
    left.append(ruleRow);

    const right = el("div", null, "ui-workspace-stage thm-stage");
    const stHd = el("div", null, "ui-workspace-stage-hd");
    stHd.append(el("span", "Conductor Capacity"), el("span", R ? R.res.summary.nets + " net" + (R.res.summary.nets === 1 ? "" : "s") : "Ready", "ui-badge"));
    right.append(stHd);

    const stats = el("div", null, "ui-stat-grid thm-stats");
    const s = R?.res?.summary;
    stats.append(
      statCell("Conductors", s ? String(s.checked) : "—"),
      statCell("Over limit", s ? String(s.failing) : "—", s ? (s.failing ? "danger" : "success") : ""),
      statCell("Worst rise", s ? fmtT(s.worstRise) : "—"));
    right.append(stats);

    if (!R) {
      const emp = el("div", null, "ui-empty", {"data-centred": ""});
      emp.append(el("p", "No capacity check run yet", "ui-empty-title"),
        el("p", "Click Check to evaluate every track, pad and via carrying a net or PDN current against IPC-2152."));
      right.append(emp);
    } else {
      const resBox = el("div", null, "thm-res-body");
      resBox.append(table(["Object", "Net", "Size", "Current", "Allowed", "Rise", ""], R.res.rows.slice(0, 500).map(x => ({id: x.id, at: x.at, status: x.ok ? "ok" : "fail",
        cells: [x.kind === "via" ? "Via" : x.kind === "pad" ? x.label.replace(/ \S+$/, "") : "Track " + x.layer, x.net, x.kind === "via" ? r2(x.drill) + " mm hole" : r2(x.width) + " mm",
          fmtA(x.current) + (x.basis === "pdn" ? " PDN" : ""), fmtA(x.allowed), fmtT(x.rise), x.ok ? "OK" : "Over"]})), "No net has a current. Set one in a Current Capacity rule, or analyse power nets in Tools › PDN Analyzer."));
      const notes = el("ul", null, "ui-tool-notes");
      for (const n of R.res.notes) notes.append(el("li", n));
      notes.append(el("li", "Each conductor is treated as isolated in still air (IPC-2152). Neighbouring heat adds to the rise: see Temperature Rise Map."));
      resBox.append(notes);
      right.append(resBox);
    }

    ui.body.append(left, right);
    ui.msgBtn.disabled = !R;
    const checkBtn = button("Check", () => runCheck(), "ui-button", "Check every track, pad and via of nets with a current");
    checkBtn.dataset.variant = "primary";
    ui.footEnd.append(checkBtn);
    globalThis.WaffleUI?.orderActions?.(ui.footEnd);
  }
  function runCheck() {
    const doc = board();
    if (!doc) return;
    try {
      const res = CC().check(doc, H.defs(), state.opts, H.project());
      state.check = {docId: doc.id, res};
      say("Checked " + res.summary.checked + " conductors in " + res.summary.ms + " ms" + (res.summary.failing ? " · " + res.summary.failing + " over the allowed rise" : ""), res.summary.failing ? "warn" : "ok");
      currentMessages(false);
    } catch (e) { say(e.message, "error"); }
    paint(); H.invalidate();
  }
  function currentMessages(show) {
    const M = globalThis.WaffleMessages, R = state.check;
    if (!M || !R) return;
    const name = H.project().documents.find(x => x.id === R.docId)?.name || "";
    const list = R.res.violations.map(v => ({class: v.severity, source: "Current Capacity", text: v.title + ": " + v.detail, document: name, documentId: R.docId, objectId: v.id || null, point: v.at || null}));
    list.push({class: "Info", source: "Current Capacity", text: "Current capacity: " + R.res.summary.checked + " conductors checked, " + R.res.summary.failing + " over the allowed rise.", document: name, documentId: R.docId});
    if (show) M.show(H.messageContext?.(), {title: "Current Capacity", group: "Current Capacity", messages: list, focus: true}); else M.set("Current Capacity", list);
  }
  // Design › Rules › Current Capacity: the Rules editor, opened on that rule type.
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
  function paintMap() {
    const S = setup, doc = board(), R = current();
    let list = [];
    try { list = TH().powers(doc, H.defs(), H.project(), S); } catch { list = []; }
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
    const left = el("div", null, "ui-workspace-controls thm-form");
    const est = el("div", null, "ui-notice", {"data-tone": "warning"});
    est.append(el("span", null, "ui-dot"), el("div", "Steady-state grid estimate of copper, dielectric & vias with convection. Verify critical parts with full thermal simulation.", "ui-notice-text"));
    left.append(est);

    // Environment & Cooling
    const envSec = el("div", null, "ui-workspace-sec");
    const envHd = el("div", null, "ui-workspace-sec-hd"); envHd.append(el("span", "Environment & Cooling"));
    const airSel = select([["natural", "Natural air (h 10)"], ["forced-1", "Forced air ≈ 1 m/s (h 25)"], ["forced-3", "Forced air ≈ 3 m/s (h 50)"], ["forced-5", "Forced air ≈ 5 m/s (h 80)"], ["custom", "Custom h"]], S.air,
      v => { S.air = v; if (v !== "custom") { S.hTop = S.hBottom = TH().AIR[v]; } paint(); }, "Air");
    envSec.append(envHd,
      propRow("Ambient", numInput(S.ambient, v => { S.ambient = v ?? 25; }, {label: "Ambient temperature (°C)"}), "°C"),
      propRow("Air", airSel));
    if (S.air === "custom") {
      const pair = el("div", null, "thm-two");
      pair.append(
        propRow("h top", numInput(S.hTop, v => { S.hTop = v ?? 10; }, {min: "0.1", label: "Top face h (W/m²·K)"}), "W/m²K"),
        propRow("h bottom", numInput(S.hBottom, v => { S.hBottom = v ?? 10; }, {min: "0.1", label: "Bottom face h (W/m²·K)"}), "W/m²K"));
      envSec.append(pair);
    }
    envSec.append(propRow("Board edges", select([["adiabatic", "Insulated"], ["convective", "Convective"], ["fixed", "Held at ambient"]], S.edge, v => { S.edge = v; paint(); }, "Board edges")));
    if (S.edge === "convective") envSec.append(propRow("h edge", numInput(S.hEdge, v => { S.hEdge = v ?? 10; }, {min: "0", label: "Edge h (W/m²·K)"}), "W/m²K"));
    left.append(envSec);

    // Heat Sources
    const srcSec = el("div", null, "ui-workspace-sec");
    const srcHd = el("div", null, "ui-workspace-sec-hd"); srcHd.append(el("span", "Heat Sources"), el("span", totalPower + " W", "ui-badge"));
    const inc = el("div", null, "thm-checks");
    inc.append(check("Component power", S.includeParts, v => { S.includeParts = v; }), check("PDN I²R losses", S.includePDN, v => { S.includePDN = v; }), check("Coupled electro-thermal (ρ(T))", S.coupled, v => { S.coupled = v; }));
    srcSec.append(srcHd, inc);

    // Component powers disclosure
    const more = el("details", null, "thm-more");
    if (list.length > 0 && list.length <= 6) more.open = true;
    more.append(el("summary", "Component power (" + list.length + " part" + (list.length === 1 ? "" : "s") + ", " + totalPower + " W)", "ui-disclosure-marker"));
    const mBody = el("div", null, "thm-more-body");
    const pFrame = el("div", null, "thm-tbl-frame");
    const pt = el("table", null, "ui-tool-table thm-powers"), tb = el("tbody"), hr = el("tr");
    for (const c of ["Part", "Power", "From"]) hr.append(el("th", c, null, {scope: "col"}));
    const th = el("thead"); th.append(hr); pt.append(th, tb);
    for (const p of list) {
      const tr = el("tr");
      const inp = numInput(p.power, v => { S.power[p.ref] = Math.max(0, v ?? 0); ui?.redrawMap?.(); }, {min: "0", unit: "W", label: p.ref + " power (W)"});
      const m = el("span", null, "ui-field-measure"); m.append(inp, el("span", "W", "ui-field-unit"));
      const td = el("td"); td.append(m);
      tr.append(el("td", p.ref), td, el("td", p.source));
      tb.append(tr);
    }
    if (!list.length) {
      const tr = el("tr");
      tr.append(el("td", "No part has a power. Add \"Power Dissipation\" (W) to parts, or add selected parts below.", "ui-tool-empty", {colspan: "3"}));
      tb.append(tr);
    }
    pFrame.append(pt);
    const pbar = el("div", null, "thm-bar-row");
    pbar.append(button("Add selected", () => {
      const ids = new Set(H.selection()), parts = doc.items.filter(i => ids.has(i.id) && i.kind === "part" && i.ref);
      if (!parts.length) { say("Select parts on the board first."); return; }
      for (const p of parts) if (!(S.power[p.ref] > 0)) S.power[p.ref] = .5;
      paint();
    }, "ui-button", "Give the selected parts a power (0.5 W; edit it in the table)"));
    mBody.append(pFrame, pbar);
    more.append(mBody);
    srcSec.append(more);

    // Heatsinks disclosure
    const hs = el("details", null, "thm-more");
    hs.append(el("summary", "Heatsinks (" + S.sinks.length + ")", "ui-disclosure-marker"));
    const hbody = el("div", null, "thm-more-body");
    S.sinks.forEach((s, i) => {
      const row = el("div", null, "thm-sink-row");
      const valMeasure = el("span", null, "ui-field-measure");
      const valNum = s.mode === "fixed"
        ? numInput(s.rise, v => { s.rise = v ?? 0; }, {unit: "Δ°C", label: "Rise held (°C above ambient)"})
        : numInput(s.h, v => { s.h = v ?? 1000; }, {min: "0", label: "Heatsink h (W/m²·K)"});
      valNum.classList.add("ui-field", "ui-field-number");
      valMeasure.append(valNum, el("span", s.mode === "fixed" ? "°C" : "W/m²K", "ui-field-unit"));
      row.append(el("span", (s.name || "Heatsink " + (i + 1)) + " · " + s.side, "thm-note"),
        select([["h", "h"], ["fixed", "Held at"]], s.mode, v => { s.mode = v; paint(); }, "Heatsink kind"),
        valMeasure,
        button("Remove", () => { S.sinks.splice(i, 1); paint(); }, "ui-button", "Remove this heatsink"));
      hbody.append(row);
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
      paint();
    };
    const sbar = el("div", null, "thm-bar-row");
    sbar.append(button("Add on top", addSink("top"), "ui-button", "Add a heatsink on the top face over selected objects"),
      button("Add on bottom", addSink("bottom"), "ui-button", "Add a heatsink or cold plate on the bottom face"));
    hbody.append(sbar);
    hs.append(hbody);
    srcSec.append(hs);

    // Grid & materials disclosure
    const adv = el("details", null, "thm-more");
    adv.append(el("summary", "Grid & materials", "ui-disclosure-marker"));
    const ag = el("div", null, "thm-more-body");
    ag.append(
      propRow("Grid pitch", numInput(S.pitch, v => { S.pitch = v; }, {min: "0", label: "Grid pitch (mm)", placeholder: "auto"}), "mm"),
      propRow("Node cap", numInput(S.maxNodes / 1000, v => { S.maxNodes = Math.round((v ?? 300) * 1000); }, {min: "1", label: "Grid node cap (thousands)"}), "k"),
      propRow("Dielectric k ⊥", numInput(S.kz, v => { S.kz = v ?? .3; }, {min: "0.01", label: "FR-4 through-plane conductivity (W/m·K)"}), "W/m·K"),
      propRow("Dielectric k ∥", numInput(S.kxy, v => { S.kxy = v ?? .8; }, {min: "0.01", label: "FR-4 in-plane conductivity (W/m·K)"}), "W/m·K"),
      propRow("Via plating", numInput(r2(S.plating * 1000), v => { S.plating = (v ?? 25) / 1000; }, {min: "1", label: "Via plating (µm)"}), "µm"));
    adv.append(ag);
    srcSec.append(adv);
    left.append(srcSec);

    // ---- Right live PCB stage
    const right = el("div", null, "ui-workspace-stage thm-stage");
    const stHd = el("div", null, "ui-workspace-stage-hd");
    stHd.append(el("span", R ? "Temperature Rise Map" : "Live PCB Thermal Map"));
    const stCtl = el("div", null, "thm-stage-ctl");
    if (R) {
      const seg = el("div", null, "thm-seg ui-segmented", {role: "radiogroup", "aria-label": "Overlay"});
      for (const [k, t] of [["on", "Map on"], ["off", "Off"]]) {
        const b = button(t, () => { view.show = k; paint(); H.invalidate(); }, "thm-seg-b ui-segment");
        b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(view.show === k));
        b.tabIndex = view.show === k ? 0 : -1; seg.append(b);
      }
      const layerSel = el("select", null, "ui-field ui-compact-field", {"aria-label": "Layer shown"});
      option(layerSel, "active", "Active layer", view.layer === "active");
      for (const l of R.report.layers) option(layerSel, l.layer, l.layer + " (+" + l.maxRise + " °C)", view.layer === l.layer);
      layerSel.onchange = () => { view.layer = layerSel.value; images.clear(); ui?.redrawMap?.(); H.invalidate(); };
      stCtl.append(seg, layerSel);
    } else {
      const b = boardBounds(doc);
      stCtl.append(el("span", Math.round(b.maxX - b.minX) + " × " + Math.round(b.maxY - b.minY) + " mm · " + list.length + " powered", "ui-badge"));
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
      ui.readout = el("p", (R.revision !== H.revision() ? "Board changed since solve — solve again · " : "") + "Hover over the board for a reading.", "thm-readout", {"aria-live": "off"});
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
      const emp = el("div", null, "ui-empty", {"data-centred": ""});
      emp.append(el("p", "Ready to solve thermal field", "ui-empty-title"),
        el("p", "Click Solve to compute steady-state board temperatures, hotspot locations and copper heat spreading."));
      right.append(emp);
    } else {
      const rKeys = ["hotspots", "parts", "model"];
      const rTabs = el("div", null, "thm-tabs thm-res-tabs ui-tabs", {role: "tablist", "aria-label": "Temperature results", "data-underline": ""});
      for (const [k, t] of [
        ["hotspots", "Hotspots (" + R.report.hotspots.length + ")"],
        ["parts", "Parts (" + R.report.parts.length + ")"],
        ["model", "Model"]
      ]) {
        const b = button(t, () => { view.sub = k; paint(); }, "thm-tab ui-tab");
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(view.sub === k));
        b.id = "thm-results-tab-" + k; b.tabIndex = view.sub === k ? 0 : -1;
        if (view.sub === k) b.setAttribute("aria-controls", "thm-results-panel");
        rTabs.append(b);
      }
      rTabs.onkeydown = e => {
        const step = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[e.key];
        const end = e.key === "Home" ? 0 : e.key === "End" ? rKeys.length - 1 : -1;
        if (!step && end < 0) return;
        e.preventDefault();
        view.sub = rKeys[end >= 0 ? end : (rKeys.indexOf(view.sub) + step + rKeys.length) % rKeys.length];
        paint();
      };
      const rBody = el("div", null, "thm-res-body", {id: "thm-results-panel", role: "tabpanel", "aria-labelledby": "thm-results-tab-" + view.sub});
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
        notes.append(el("li", "Grid " + s.pitch + " mm, " + s.nodes.toLocaleString() + " nodes, " + s.iterations + " CG iterations (MIC(0)), " + Math.round(R.ms) + " ms; energy balance " + (s.balance * 100).toFixed(3) + " %."));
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
    ui.run = button("Solve", () => solveMap(), "ui-button", "Solve the temperature rise");
    ui.run.dataset.variant = "primary";
    if (job) ui.run.disabled = true;
    ui.footEnd.append(ui.run);
    globalThis.WaffleUI?.orderActions?.(ui.footEnd);
  }
  function current() {
    const doc = board(), R = state.map;
    return doc && R && R.docId === doc.id ? R : null;
  }
  function finishSolve(doc, j, res, report, my, t0, msg, kind) {
    state.map = {docId: doc.id, revision: H.revision(), job: j, res, report, stamp: my, ms: now() - t0};
    images.clear();
    say(msg, kind);
    mapMessages(false);
    fadeIn();
    paint(); H.invalidate();
  }
  async function solveMap() {
    const doc = board();
    if (!doc) return;
    if (job) { job.cancel(); job = null; }
    save();
    const S = TH().normalize(setup), defs = H.defs(), t0 = now(), my = ++stamp;
    const phase = {raster: "Rasterising copper", assemble: "Assembling", factor: "Factorising", solve: "Solving", post: "Finishing"};
    if (ui?.run) ui.run.disabled = true;
    try {
      if (S.coupled) {
        say("Running coupled electro-thermal iteration (PDN ρ(T) ↔ Thermal)…");
        job = TH().runCoupled(doc, defs, S, {
          project: H.project(),
          onProgress: v => {
            if (my !== stamp) return;
            const head = "Coupled iter " + (v.iter + (v.phase === "iter" ? 0 : 1)) + "/" + v.maxIter;
            if (v.phase === "pdn") say(head + " · PDN " + v.net + "…");
            else if (v.phase === "iter") say(head + " · max ΔT " + v.maxDeltaT + " °C…");
            else say(head + " · " + (phase[v.phase] || v.phase) + (v.done ? " · " + v.done + " iterations" : v.unknowns ? " · " + v.unknowns.toLocaleString() + " unknowns" : "") + "…");
          }
        });
        const out = await job.promise;
        if (my === stamp) job = null;
        if (my !== stamp) return;
        const c = out.coupled, rs = out.report.summary;
        finishSolve(doc, out.job, out.result, out.report, my, t0,
          "Coupled solved in " + c.iterations + " iter (" + Math.round(now() - t0) + " ms) · peak " + rs.maxTemperature + " °C" + (rs.maxJunction != null ? " · Tj " + rs.maxJunction + " °C" : "") + (c.runaway ? " · RUNAWAY" : ""),
          c.runaway || rs.overJunctionLimit || rs.maxTemperature >= WARN_C ? "warn" : "ok");
        return;
      }
      // PDN I²R: reuse fresh PDN Analyzer results for this board, else solve the saved setups.
      let pdn = [];
      if (S.includePDN && globalThis.WafflePDN) {
        const P = WafflePDN, saved = P.read(doc), rev = H.revision();
        const fresh = [...(globalThis.WafflePDNView?._results?.values?.() || [])].filter(r => r.docId === doc.id && r.revision === rev);
        const seenRet = new Set();
        for (const n of saved.nets.filter(x => x.enabled)) {
          const hit = fresh.find(r => r.report?.net === n.net);
          if (hit) {
            pdn.push(Object.assign(hit.supply, {rho: P.rhoAt(saved.temperature)}));
            if (hit.ret && !seenRet.has(hit.ret)) { seenRet.add(hit.ret); pdn.push(Object.assign(hit.ret, {rho: P.rhoAt(saved.temperature)})); }
            continue;
          }
          for (const which of ["supply", "return"]) {
            if (which === "return" && !n.returnNet) continue;
            if (my !== stamp) return;
            say("PDN " + (which === "return" ? n.returnNet : n.net) + ": solving the current distribution…");
            try {
              const j = P.job(doc, defs, n, saved, which, {project: H.project()});
              job = P.run(j);
              pdn.push(Object.assign(await job.promise, {rho: P.rhoAt(saved.temperature)}));
              if (my === stamp) job = null;
            } catch (e) {
              if (my === stamp) job = null;
              if (my !== stamp || e.message === "Cancelled.") return;
            }
          }
        }
      }
      if (my !== stamp) return;
      const j = TH().job(doc, defs, S, {project: H.project(), pdn});
      job = TH().run(j, {onProgress: v => { if (my === stamp) say((phase[v.phase] || v.phase) + (v.done ? " · " + v.done + " iterations" : v.unknowns ? " · " + v.unknowns.toLocaleString() + " unknowns" : "") + "…"); }});
      const res = await job.promise;
      if (my === stamp) job = null;
      if (my !== stamp) return;
      const report = TH().report(doc, defs, j, res, {project: H.project()}), rs = report.summary;
      finishSolve(doc, j, res, report, my, t0,
        "Solved in " + Math.round(now() - t0) + " ms · peak rise +" + rs.maxRise + " °C (" + rs.maxTemperature + " °C)" + (rs.maxJunction != null ? " · Tj " + rs.maxJunction + " °C" : "") + " · an estimate",
        rs.overJunctionLimit || rs.maxTemperature >= WARN_C ? "warn" : "ok");
    } catch (e) {
      if (my === stamp) job = null;
      if (my === stamp && e.message !== "Cancelled.") say(e.message, "error");
    } finally { if (my === stamp) { job = null; if (ui?.run) ui.run.disabled = false; } }
  }
  // The overlay eases in (WaffleMotion; instant when motion is off).
  function fadeIn() {
    const M = globalThis.WaffleMotion;
    if (!M?.animate || !M.enabled?.()) { view.fade = 1; return; }
    view.fade = 0;
    M.animate({duration: "base", ease: "decelerate", step: t => { view.fade = t; H.redraw?.(); }, done: () => { view.fade = 1; H.redraw?.(); }});
  }
  function mapMessages(show) {
    const M = globalThis.WaffleMessages, R = current();
    if (!M || !R) return;
    const name = H.project().documents.find(x => x.id === R.docId)?.name || "", s = R.report.summary;
    const list = R.report.hotspots.map(h => ({class: h.temperature >= WARN_C ? "Warning" : "Info", source: "Thermal", document: name, documentId: R.docId, objectId: h.id || null, point: h.at,
      text: "Hotspot (estimate) " + (h.ref ? "near " + h.ref + " " : "") + "on " + h.layer + ": +" + h.rise.toFixed(1) + " °C, " + h.temperature.toFixed(1) + " °C at " + s.ambient + " °C ambient"}));
    for (const p of R.report.parts || []) if (p.status === "fail" && p.tj != null) {
      list.push({class: "Warning", source: "Thermal", document: name, documentId: R.docId, objectId: p.id || null, point: p.at,
        text: "Junction temp " + p.ref + ": Tj " + p.tj.toFixed(1) + " °C exceeds max " + p.tjMax + " °C (board " + (p.temperature?.toFixed(1) ?? "—") + " °C, θJB " + p.thetaJB + " °C/W)"});
    }
    list.push({class: "Info", source: "Thermal", document: name, documentId: R.docId, text: "Temperature rise map (estimate): peak +" + s.maxRise + " °C, " + s.power + " W, " + s.pitch + " mm grid."});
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
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);
  return Object.freeze({open: tab => open(H, tab), install, solve: () => solveMap(), check: () => runCheck(), rules: () => rulesEditor(),
    state: () => ({open: isOpen, tab: view.tab, setup, view: {...view}, map: state.map?.report || null, check: state.check?.res?.summary || null})});
})();
