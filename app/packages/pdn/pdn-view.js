"use strict";
// PDN Analyzer panel (Tools › PDN Analyzer…): the setup (power net, source, loads, return net,
// limits), the solve in a Web Worker (pdn.js), a heat map overlay of voltage or current density
// per layer with a legend and a hover readout, a results table and findings in Messages.
// Non-modal: the board stays live under the overlay. The setup is saved with the board (doc.pdn).
globalThis.WafflePDNView = (() => {
  const P = () => globalThis.WafflePDN;
  const r4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  let H = null, isOpen = false, ui = null, setup = null, cur = 0, docId = null, job = null;
  // Results per net-setup id: {report, supply, ret, docId, revision, stamp}
  const results = new Map();
  const view = {show: "voltage", which: "supply", layer: "active", vectors: true};
  const images = new Map();   // cache: key -> canvas
  const vectorCache = new Map(); // cache: key -> sampled vectors
  let stamp = 0;

  const activeDoc = () => ui?.tDoc?.() || document;
  const activeWin = () => ui?.tWin?.() || window;
  function el(tag, text, cls, attrs) {
    const n = WaffleNavCommon.elementIn(activeDoc(), tag, text, cls);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    return n;
  }
  const button = (text, act, cls, title) => globalThis.WaffleUI.nativeButton(text, act, cls, title, {doc: activeDoc()});
  function option(sel, value, label, selected) { const o = el("option", label); o.value = value; if (selected) o.selected = true; sel.append(o); return o; }
  const fmtV = v => v == null || !Number.isFinite(v) ? "—" : (Math.abs(v) < 1 ? (v * 1000).toFixed(2) + " mV" : v.toFixed(4) + " V");
  const fmtmV = v => v == null || !Number.isFinite(v) ? "—" : (v * 1000).toFixed(2) + " mV";
  const fmtA = v => v == null || !Number.isFinite(v) ? "—" : (Math.abs(v) < 1 ? (v * 1000).toFixed(1) + " mA" : v.toFixed(3) + " A");
  const fmtJ = v => v == null || !Number.isFinite(v) ? "—" : (v < 10 ? v.toFixed(2) : v.toFixed(1)) + " A/mm²";
  const board = () => { const d = H?.doc?.(); return d?.kind === "pcb" ? d : null; };
  const netSetup = () => setup?.nets[cur] || null;

  // ---------------------------------------------------------------- data
  function load(doc) {
    setup = P().read(doc);
    docId = doc.id;
    if (!setup.nets.length) setup.nets.push(P().guess(doc, H.defs(), null, {project: H.project()}));
    cur = Math.min(cur, setup.nets.length - 1);
  }
  function save() {
    const doc = board();
    if (!doc || doc.id !== docId || !setup) return;
    const next = P().normalize(setup);
    if (JSON.stringify(next) === JSON.stringify(P().read(doc)) && doc.pdn) return;
    try { H.edit(() => { P().write(doc, next); }); } catch (e) { H.info?.(e.message); }
  }

  // ---------------------------------------------------------------- dialog
  function open(host) {
    H = host || H;
    let doc = H.doc();
    if (doc?.kind !== "pcb") {
      const b = H.project().documents.find(d => d.kind === "pcb");
      if (!b) { H.info("Open a board layout for the PDN analysis."); return null; }
      H.selectDocument(b.id); doc = H.doc();
    }
    return globalThis.WaffleShell.openTool({
      id: "pdn",
      title: "PDN Analyzer",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 840, h: 620},
      minSize: {w: 320, h: 320},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog pdn-dialog",
      build(sctx) {
        isOpen = true;
        load(doc);
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        ui = {tDoc, tWin, strip: null, headBadge: null, headMeta: null, status: null, setupBox: null, resultBox: null, run: null, msgs: null, readout: null, canvas: null};

        const headBadge = el("span", "Ready", "ui-badge");
        const headMeta = el("span", "", "ui-split-meta");
        sctx.setBadge(headBadge);

        const strip = el("div", null, "pdn-strip");
        const body = el("div", null, "ui-split-workspace");
        const setupBox = el("section", null, "ui-workspace-controls pdn-form", {"aria-label": "Setup"});
        const resultBox = el("section", null, "ui-workspace-stage pdn-results", {"aria-label": "Results"});
        body.append(setupBox, resultBox);

        const status = el("span", "", "pdn-status", {role: "status", "aria-live": "polite"});
        const footStart = el("div", null, "ui-split-foot-start");
        const msgs = button("Send to Messages", () => toMessages(true), "ui-button", "List the PDN findings in the Messages panel");
        footStart.append(msgs, status);
        const actions = el("div", null, "work-actions ui-split-foot-end");
        const runAll = button("Analyse All", () => analyseSystem(), "ui-button", "Solve all enabled rails together with upstream stages and shared ground");
        const run = button("Analyse", () => analyse(), "ui-button", "Solve the power net, series parts, return net and AC impedance");
        run.dataset.variant = "primary";
        actions.append(runAll, run);
        globalThis.WaffleUI?.orderActions?.(actions);

        ui = {tDoc, tWin, strip, headBadge, headMeta, status, setupBox, resultBox, run, runAll, msgs, readout: null, canvas: null};
        paintSetup(); paintResults();
        (tWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => paintMap());
        if (results.get(netSetup()?.id)) say("Showing last result for " + netSetup().net + ".");
        else say("Check setup, then click Analyse.");

        const content = tDoc().createDocumentFragment();
        content.append(strip, body);
        const footer = tDoc().createDocumentFragment();
        footer.append(footStart, actions);
        return {content, footer};
      },
      onReuse(sctx) {
        const d = board();
        if (d && d.id !== docId) { save(); load(d); paintSetup(); paintResults(); }
        else (sctx.win().requestAnimationFrame || globalThis.requestAnimationFrame)(() => paintMap());
      },
      onHostChange() {
        (activeWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => paintMap());
      },
      // A dock sash, float or window resize: the preview bitmap is drawn for the canvas's size.
      onResize() {
        (activeWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => paintMap());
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
  const say = (t, kind) => { if (!ui) return; ui.status.textContent = t; ui.status.dataset.kind = kind || ""; };

  const numInput = (value, onValue, opts) => globalThis.WaffleUIKit.nullableNumber(value, onValue, {...opts, doc: activeDoc()});
  function propRow(label, control, unit) {
    control.classList.add("ui-field");
    if (unit) control.classList.add("ui-field-number");
    const r = el("label", null, "ui-prop-row");
    r.append(el("span", label));
    if (unit) {
      const m = el("span", null, "ui-field-measure");
      m.append(control, el("span", unit, "ui-field-unit"));
      r.append(m);
    } else r.append(control);
    return r;
  }
  function updateHeadSummary() {
    if (!ui) return;
    const N = netSetup(), res = N && results.get(N.id);
    const totalI = (N?.loads || []).reduce((s, l) => s + (+l.current || 0), 0);
    ui.headMeta.textContent = N ? [N.net || "No net", N.voltage != null ? N.voltage + " V" : "", totalI ? fmtA(totalI) : "", N.returnNet ? "Return " + N.returnNet : ""].filter(Boolean).join(" · ") : "";
    if (!res) { ui.headBadge.textContent = "Ready"; delete ui.headBadge.dataset.tone; return; }
    const v = res.report.violations.length;
    ui.headBadge.textContent = v ? v + " finding" + (v === 1 ? "" : "s") : "Within limits";
    ui.headBadge.dataset.tone = v ? "warning" : "success";
  }
  function paintSetup() {
    const box = ui.setupBox, strip = ui.strip, doc = board(), defs = H.defs(), S = setup, N = netSetup();
    box.replaceChildren(); strip.replaceChildren();
    if (!doc) { box.append(el("p", "Open a board layout.", "ui-tool-empty")); return; }
    const nets = P().nets(doc, defs);
    updateHeadSummary();

    // Rail strip
    const stripLeft = el("div", null, "pdn-strip-left");
    const pick = el("select", null, "ui-field", {"aria-label": "Net setup"});
    S.nets.forEach((n, i) => option(pick, String(i), (n.net || "(no net)") + (n.voltage != null ? " · " + n.voltage + " V" : ""), i === cur));
    pick.onchange = () => { cur = +pick.value; paintSetup(); paintResults(); H.invalidate(); };
    const add = button("Add net", () => {
      const used = new Set(S.nets.map(n => n.net)), next = nets.find(n => P().isSupply(n) && !used.has(n)) || nets.find(n => !P().isGround(n) && !used.has(n)) || nets[0];
      S.nets.push(P().guess(doc, defs, next, {project: H.project()})); cur = S.nets.length - 1; paintSetup(); paintResults(); H.invalidate();
    }, "ui-button", "Add a setup for another power net");
    const del = button("Remove", () => {
      if (S.nets.length <= 1) return;
      const removedNet = N.net;
      results.delete(N.id);
      S.nets.splice(cur, 1);
      if (removedNet && !S.nets.some(r => r.net === removedNet)) {
        for (const r of S.nets) if (r.upstream?.net === removedNet) delete r.upstream;
      }
      cur = Math.max(0, cur - 1);
      paintSetup(); paintResults(); H.invalidate();
    }, "ui-button", "Remove this net setup");
    del.dataset.variant = "quiet"; del.disabled = S.nets.length <= 1;
    stripLeft.append(el("span", "Rail setup", "pdn-kicker"), pick, add, del);
    const stripRight = el("div", null, "pdn-strip-right");
    const limSummary = el("span", "Max " + (N?.maxDropPct ?? 5) + "% drop · " + (N?.maxDensity ?? 100) + " A/mm² · " + (S.temperature ?? 25) + " °C", "ui-split-meta");
    stripRight.append(ui.headMeta, limSummary);
    strip.append(stripLeft, stripRight);
    if (!N) return;

    // Section 1: Source & Return
    const secSrc = el("section", null, "ui-workspace-sec");
    secSrc.append(el("div", null, "ui-workspace-sec-hd"));
    secSrc.firstChild.append(el("span", "Source & Return"));
    const netSel = el("select", null, "ui-field", {"aria-label": "Power net"});
    if (!nets.includes(N.net)) option(netSel, N.net, N.net || "Choose…", true);
    for (const n of nets) option(netSel, n, n, n === N.net);
    netSel.onchange = () => {
      const prevNet = N.net;
      const g = P().guess(doc, defs, netSel.value, {project: H.project()});
      Object.assign(N, {net: g.net, voltage: g.voltage, source: g.source, loads: g.loads, returnNet: N.returnNet && N.returnNet !== g.net ? N.returnNet : g.returnNet});
      if (N.upstream) {
        if (N.upstream.net === N.net) delete N.upstream;
        else N.upstream.ref = N.source?.ref || "";
      }
      if (prevNet && prevNet !== N.net && !S.nets.some(r => r.net === prevNet)) {
        for (const r of S.nets) if (r.upstream?.net === prevNet) delete r.upstream;
      }
      results.delete(N.id); paintSetup(); paintResults(); H.invalidate();
    };
    const volt = numInput(N.voltage, v => { N.voltage = v ?? 0; updateHeadSummary(); }, {label: "Voltage (V)"});
    const parts = P().partsOn(doc, defs, N.net);
    const srcSel = el("select", null, "ui-field", {"aria-label": "Source component"});
    option(srcSel, "", "Choose…", !N.source.ref);
    if (N.source.ref && !parts.some(p => p.ref === N.source.ref)) option(srcSel, N.source.ref, N.source.ref + " (missing)", true);
    for (const p of parts) option(srcSel, p.ref, p.ref + (p.value ? " · " + p.value : ""), p.ref === N.source.ref);
    srcSel.onchange = () => {
      N.source = {ref: srcSel.value, pins: []};
      N.loads = N.loads.filter(l => l.ref !== srcSel.value);
      if (N.upstream) N.upstream.ref = srcSel.value || "";
      paintSetup(); paintMap();
    };
    const srcPins = el("input", null, "ui-field", {type: "text", "aria-label": "Source pins", placeholder: "all on net", spellcheck: "false"});
    srcPins.value = N.source.pins.join(", ");
    srcPins.onchange = () => { N.source.pins = pins(srcPins.value); };
    const retSel = el("select", null, "ui-field", {"aria-label": "Return net"});
    option(retSel, "", "None (supply only)", !N.returnNet);
    for (const n of nets) if (n !== N.net) option(retSel, n, n, n === N.returnNet);
    retSel.onchange = () => { N.returnNet = retSel.value; updateHeadSummary(); };
    const upSel = el("select", null, "ui-field", {"aria-label": "Upstream rail"});
    option(upSel, "", "None (root supply)", !N.upstream?.net);
    if (N.upstream?.net && !S.nets.some(r => r.net === N.upstream.net && r.net !== N.net)) {
      option(upSel, N.upstream.net, N.upstream.net + " (missing)", true);
    }
    for (const r of S.nets) if (r.net && r.net !== N.net) option(upSel, r.net, r.net + " (" + r.voltage + " V)", N.upstream?.net === r.net);
    upSel.onchange = () => {
      if (!upSel.value) { delete N.upstream; }
      else N.upstream = {net: upSel.value, ref: N.source.ref || "", topology: N.upstream?.topology || "buck", efficiency: N.upstream?.efficiency ?? .88, iq: N.upstream?.iq ?? 0};
      paintSetup();
    };
    const row1 = el("div", null, "pdn-two"); row1.append(propRow("Power net", netSel), propRow("Voltage", volt, "V"));
    const row2 = el("div", null, "pdn-two"); row2.append(propRow("Source", srcSel), propRow("Pins", srcPins));
    const row3 = el("div", null, "pdn-two"); row3.append(propRow("Return net", retSel), propRow("Upstream", upSel));
    secSrc.append(row1, row2, row3);
    if (N.upstream?.net) {
      const topoSel = el("select", null, "ui-field", {"aria-label": "Regulator stage topology"});
      option(topoSel, "buck", "DC-DC", N.upstream.topology !== "ldo");
      option(topoSel, "ldo", "LDO", N.upstream.topology === "ldo");
      topoSel.onchange = () => { N.upstream.topology = topoSel.value; paintSetup(); };
      const effIn = numInput(Math.round((N.upstream.efficiency ?? .88) * 100), v => { N.upstream.efficiency = Math.max(.05, Math.min(1, (v ?? 88) / 100)); }, {min: "5", max: "100", label: "Stage efficiency (%)"});
      const rowUp = el("div", null, "pdn-two");
      rowUp.append(propRow("Stage", topoSel), N.upstream.topology === "ldo"
        ? propRow("Iq", numInput((N.upstream.iq || 0) * 1000, v => { N.upstream.iq = Math.max(0, (v ?? 0) / 1000); }, {min: "0", label: "Quiescent current (mA)"}), "mA")
        : propRow("Efficiency", effIn, "%"));
      secSrc.append(rowUp);
    }
    box.append(secSrc);

    // Section 2: Loads
    const secLoads = el("section", null, "ui-workspace-sec");
    const loadsHd = el("div", null, "ui-workspace-sec-hd");
    const loadsTitle = el("span"); loadsTitle.append("Loads ", el("span", String(N.loads.length), "ui-count"));
    const loadActs = el("div", null, "pdn-load-acts");
    const addLoadBtn = button("Add load", () => {
      const p = parts.find(q => q.ref !== N.source.ref && !N.loads.some(l => l.ref === q.ref));
      N.loads.push({ref: p?.ref || "", pins: [], current: .1, mode: "total"}); paintSetup(); paintMap();
    }, "ui-button");
    addLoadBtn.dataset.variant = "quiet"; addLoadBtn.dataset.size = "sm";
    const addSelBtn = button("Add selected", () => {
      const ids = new Set(H.selection()), refs = doc.items.filter(i => ids.has(i.id) && i.kind === "part" && parts.some(p => p.ref === i.ref) && i.ref !== N.source.ref && !N.loads.some(l => l.ref === i.ref)).map(i => i.ref);
      if (!refs.length) { say("Select parts with a pin on " + N.net + " first."); return; }
      for (const r of refs) N.loads.push({ref: r, pins: [], current: .1, mode: "total"});
      paintSetup(); paintMap();
    }, "ui-button", "Add the selected components as loads");
    addSelBtn.dataset.variant = "quiet"; addSelBtn.dataset.size = "sm";
    loadActs.append(addLoadBtn, addSelBtn);
    loadsHd.append(loadsTitle, loadActs);

    const frame = el("div", null, "pdn-tbl-frame");
    const lt = el("table", null, "ui-table pdn-loads"), th = el("thead"), hr = el("tr"), tb = el("tbody");
    for (const c of ["Part", "Pins", "Current", "Mode", ""]) hr.append(el("th", c, null, {scope: "col"}));
    th.append(hr); lt.append(th, tb);
    N.loads.forEach((ld, i) => {
      const tr = el("tr");
      const ref = el("select", null, "ui-field", {"aria-label": "Load " + (i + 1) + " component"});
      if (!parts.some(p => p.ref === ld.ref)) option(ref, ld.ref, ld.ref || "Choose…", true);
      for (const p of parts) if (p.ref !== N.source.ref) option(ref, p.ref, p.ref, p.ref === ld.ref);
      ref.onchange = () => { ld.ref = ref.value; ld.pins = []; paintMap(); };
      const pin = el("input", null, "ui-field", {type: "text", "aria-label": "Load " + (i + 1) + " pins", placeholder: "all", spellcheck: "false"});
      pin.value = ld.pins.join(", "); pin.onchange = () => { ld.pins = pins(pin.value); };
      const amps = numInput(ld.current, v => { ld.current = Math.max(0, v ?? 0); updateHeadSummary(); }, {min: "0", unit: "A", label: "Load " + (i + 1) + " current (A)"});
      amps.classList.add("ui-field", "ui-field-number");
      const amtRow = el("div", null, "ui-prop-row pdn-loads-amt");
      const amtMeasure = el("span", null, "ui-field-measure"); amtMeasure.append(amps, el("span", "A", "ui-field-unit"));
      amtRow.append(amtMeasure);
      const mode = el("select", null, "ui-field", {"aria-label": "Load " + (i + 1) + " current applies to"});
      option(mode, "total", "Total", ld.mode !== "per-pin"); option(mode, "per-pin", "Each pin", ld.mode === "per-pin");
      mode.onchange = () => { ld.mode = mode.value; };
      const rm = el("button", null, "ui-icon-button", {type: "button", title: "Remove load", "aria-label": "Remove load " + (ld.ref || i + 1)});
      rm.dataset.size = "sm";
      if (globalThis.WaffleUIKit?.icon) rm.append(WaffleUIKit.icon("delete", activeDoc())); else rm.textContent = "×";
      rm.onclick = () => { N.loads.splice(i, 1); paintSetup(); paintMap(); };
      for (const node of [ref, pin, amtRow, mode, rm]) { const td = el("td"); td.append(node); tr.append(td); }
      tb.append(tr);
    });
    if (!N.loads.length) { const tr = el("tr"), td = el("td", "No loads yet — add parts that draw current.", "ui-tool-empty", {colspan: "5"}); tr.append(td); tb.append(tr); }
    frame.append(lt);
    secLoads.append(loadsHd, frame);
    box.append(secLoads);

    // Section 3: Limits & Model (collapsible)
    const secLim = el("section", null, "ui-workspace-sec");
    const more = el("details", null, "pdn-more");
    more.append(el("summary", "Limits & model", "ui-disclosure-marker"));
    const lim = el("div", null, "pdn-lim-grid");
    lim.append(
      propRow("Max drop", numInput(N.maxDropPct, v => { N.maxDropPct = v ?? 5; paintSetup(); }, {min: "0", label: "Maximum drop (%)"}), "%"),
      propRow("Max density", numInput(N.maxDensity, v => { N.maxDensity = v ?? 100; paintSetup(); }, {min: "0", label: "Maximum current density (A/mm²)"}), "A/mm²"),
      propRow("Via limit", numInput(N.viaCurrent, v => { N.viaCurrent = v; }, {min: "0", label: "Via current limit (A)", placeholder: "IPC-2221"}), "A"),
      propRow("Via rise", numInput(S.viaRise, v => { S.viaRise = v ?? 10; }, {min: "1", unit: "Δ°C", label: "Via temperature rise (°C)"}), "°C"),
      propRow("AC ripple", numInput(N.ac?.ripplePct ?? P().AC_DEFAULTS.ripplePct, v => { N.ac = {...(N.ac || {}), ripplePct: v ?? 5}; }, {min: "0.1", label: "Allowed AC ripple (%)"}), "%"),
      propRow("Transient", numInput(N.ac?.maxTransientA ?? null, v => { N.ac = {...(N.ac || {}), maxTransientA: v}; }, {min: "0.001", label: "AC transient step (A)", placeholder: "50% I"}), "A"),
      propRow("Copper temp", numInput(S.temperature, v => { S.temperature = v ?? 25; paintSetup(); }, {label: "Copper temperature (°C)"}), "°C"),
      propRow("Via plating", numInput(r4(S.plating * 1000), v => { S.plating = (v ?? 25) / 1000; }, {min: "1", label: "Via barrel plating (µm)"}), "µm"),
      propRow("Grid pitch", numInput(S.pitch, v => { S.pitch = v; }, {min: "0", label: "Grid pitch (mm)", placeholder: "auto"}), "mm"),
      propRow("Cell cap", numInput(S.maxCells / 1e6, v => { S.maxCells = Math.round((v ?? 4) * 1e6); }, {min: "0.01", label: "Grid cell cap (millions)"}), "M")
    );
    more.append(lim, el("p", "DC 2D sheet model (with series parts, shared ground and current vectors) plus AC Z(f) target impedance across VRM, decaps and inter-plane capacitance.", "pdn-note"));
    secLim.append(more);
    box.append(secLim);
  }
  const pins = t => String(t || "").split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);

  // ---------------------------------------------------------------- live actual-PCB drawn net map
  function paintMap() {
    const canvas = ui?.canvas, doc = board();
    if (!canvas || !doc) return;
    const W = Math.max(280, Math.round(canvas.clientWidth || 420)), Hh = canvas.clientHeight || 204, dpr = Math.min(2, activeWin().devicePixelRatio || globalThis.devicePixelRatio || 1);
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(Hh * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(Hh * dpr);
    }
    const g = canvas.getContext("2d");
    if (!g) return;
    const N = netSetup(), res = N && results.get(N.id), defs = H.defs();
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#15191f";
    g.fillRect(0, 0, W, Hh);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x, y, r = 0) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x - r < minX) minX = x - r; if (y - r < minY) minY = y - r;
      if (x + r > maxX) maxX = x + r; if (y + r > maxY) maxY = y + r;
    };
    for (const pt of doc.outline || []) grow(pt[0], pt[1], 1);
    for (const it of doc.items || []) {
      if (it.kind === "part" || it.kind === "via") grow(it.x, it.y, 2);
      else if (it.kind === "track" && Array.isArray(it.points)) for (const pt of it.points) grow(pt[0], pt[1], 1);
    }
    if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 50; maxY = 30; }
    const bw = Math.max(4, maxX - minX), bh = Math.max(4, maxY - minY);
    const padB = res && view.show !== "off" ? 34 : 18;
    const sc = Math.min((W - 28) / bw, (Hh - padB - 14) / bh);
    const ox = (W - bw * sc) / 2 - minX * sc, oy = (Hh - padB + 6 - bh * sc) / 2 - minY * sc;

    g.save();
    g.translate(ox, oy); g.scale(sc, sc);
    const px = 1 / sc;

    // Board outline
    if (doc.outline?.length >= 3) {
      g.beginPath();
      doc.outline.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
      g.closePath();
      g.fillStyle = "#1d242d"; g.fill();
      g.strokeStyle = "#475569"; g.lineWidth = 1.2 * px; g.stroke();
    }
    // Faint uninvolved components
    const loadRefs = new Set((N?.loads || []).map(l => l.ref));
    for (const it of doc.items || []) {
      if (it.kind !== "part") continue;
      const def = defs?.get?.(it.def), fp = def?.footprint;
      const rot = (it.rot || 0) * Math.PI / 180, co = Math.cos(rot), si = Math.sin(rot);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const pad of fp?.pads || []) {
        const wx = it.x + pad.x * co - pad.y * si, wy = it.y + pad.x * si + pad.y * co;
        const rw = (pad.w || pad.size || 0.8) / 2, rh = (pad.h || pad.size || 0.8) / 2;
        if (wx - rw < x0) x0 = wx - rw; if (wy - rh < y0) y0 = wy - rh;
        if (wx + rw > x1) x1 = wx + rw; if (wy + rh > y1) y1 = wy + rh;
      }
      if (!Number.isFinite(x0)) { x0 = it.x - 1.2; y0 = it.y - 1.2; x1 = it.x + 1.2; y1 = it.y + 1.2; }
      const isSrc = it.ref === N?.source?.ref, isLd = loadRefs.has(it.ref);
      g.fillStyle = isSrc ? "rgba(239,68,68,0.18)" : isLd ? "rgba(59,130,246,0.18)" : "rgba(148,163,184,0.06)";
      g.strokeStyle = isSrc ? "#f87171" : isLd ? "#60a5fa" : "rgba(148,163,184,0.24)";
      g.lineWidth = (isSrc || isLd ? 1.4 : 0.9) * px;
      g.fillRect(x0 - 0.3, y0 - 0.3, (x1 - x0) + 0.6, (y1 - y0) + 0.6);
      g.strokeRect(x0 - 0.3, y0 - 0.3, (x1 - x0) + 0.6, (y1 - y0) + 0.6);
      if (it.ref) {
        g.fillStyle = isSrc ? "#fecaca" : isLd ? "#dbeafe" : "rgba(148,163,184,0.45)";
        g.font = `${isSrc || isLd ? 700 : 500} ${8.5 * px}px ui-monospace, Menlo, monospace`;
        g.textAlign = "center"; g.textBaseline = "middle";
        g.fillText(it.ref, (x0 + x1) / 2, (y0 + y1) / 2);
      }
    }

    // Drawn power net copper: solved heatmap when available, else highlighted actual net geometry
    const shownNet = view.which === "return" && N?.returnNet ? N.returnNet : N?.net;
    if (res && view.show !== "off") {
      const which = view.which === "return" && res.ret ? res.ret : res.supply;
      const key = layerKey(), scale = scaleFor(res);
      const lis = which.layers.map((l, idx) => l.key === key ? idx : -1).filter(idx => idx >= 0);
      if (!lis.length && which.layers.length) lis.push(0);
      for (const li of lis) {
        const c = image(res, which, li, scale), gr = which.layers[li].grid;
        if (c) { g.imageSmoothingEnabled = false; g.drawImage(c, gr.x0, gr.y0, gr.nx * gr.h, gr.ny * gr.h); }
        const ch = which.chain;
        g.lineCap = "round";
        for (let k = 0; k < ch.n; k++) {
          if (ch.layer[k] !== li) continue;
          const u = (ch.ua[k] + ch.ub[k]) / 2;
          if (!(u === u)) continue;
          g.strokeStyle = P().rgb((scale.value(u, ch.j[k]) - scale.lo) / (scale.hi - scale.lo));
          g.lineWidth = Math.max(trackWidth(which, ch.track[k]), 2.6 * px);
          g.beginPath(); g.moveTo(ch.geo[4 * k], ch.geo[4 * k + 1]); g.lineTo(ch.geo[4 * k + 2], ch.geo[4 * k + 3]); g.stroke();
        }
      }
      if (view.vectors) drawVectors(g, res, which, key, px, 120);
      const shownNets = view.which === "return" && res.ret ? new Set([res.report.returnNet]) : new Set(res.report.nets || [res.report.net]);
      for (const v of res.report.vias) if (v.status === "fail" && shownNets.has(v.net)) {
        g.strokeStyle = "#ff5cf0"; g.lineWidth = 2 * px; g.beginPath(); g.arc(v.at[0], v.at[1], 5 * px, 0, Math.PI * 2); g.stroke();
      }
    } else if (shownNet) {
      for (const it of doc.items || []) {
        if (it.kind === "polygon" && it.net === shownNet && it.points?.length) {
          g.beginPath(); it.points.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1])); g.closePath();
          g.fillStyle = "rgba(56,189,248,0.28)"; g.fill();
          g.strokeStyle = "rgba(56,189,248,0.65)"; g.lineWidth = 1 * px; g.stroke();
        }
      }
      g.lineCap = "round"; g.lineJoin = "round";
      for (const it of doc.items || []) {
        if (it.kind !== "track" || !Array.isArray(it.points) || it.points.length < 2) continue;
        const hit = it.net === shownNet;
        g.strokeStyle = hit ? "#38bdf8" : "rgba(148,163,184,0.2)";
        g.lineWidth = Math.max(it.width || 0.25, (hit ? 2.6 : 1.1) * px);
        g.beginPath();
        it.points.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
        g.stroke();
      }
      for (const it of doc.items || []) {
        if (it.kind !== "via" || it.net !== shownNet) continue;
        g.beginPath(); g.arc(it.x, it.y, Math.max((it.diameter || 0.6) / 2, 2.5 * px), 0, Math.PI * 2);
        g.fillStyle = "#38bdf8"; g.fill();
        g.beginPath(); g.arc(it.x, it.y, Math.max((it.drill || 0.3) / 2, 1.1 * px), 0, Math.PI * 2);
        g.fillStyle = "#15191f"; g.fill();
      }
    }
    g.restore();

    // Ramp legend or live topology HUD pill along the bottom edge
    if (res && view.show !== "off") {
      const scale = scaleFor(res);
      const loTxt = scale.label(scale.lo), hiTxt = (scale.clipped ? "≥ " : "") + scale.label(scale.hi);
      g.fillStyle = "rgba(15,20,27,0.88)";
      g.beginPath(); g.roundRect(12, Hh - 26, W - 24, 18, 4); g.fill();
      g.strokeStyle = "rgba(255,255,255,0.12)"; g.lineWidth = 1; g.stroke();
      g.font = "600 9px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      g.fillStyle = "#cbd5e1"; g.textBaseline = "middle";
      g.textAlign = "left"; g.fillText(loTxt, 20, Hh - 16.5);
      g.textAlign = "right"; g.fillText(hiTxt, W - 20, Hh - 16.5);
      const barX = 76, barW = Math.max(40, W - 152);
      const grad = g.createLinearGradient(barX, 0, barX + barW, 0);
      for (let i = 0; i <= 8; i++) grad.addColorStop(i / 8, P().rgb(i / 8));
      g.fillStyle = grad;
      g.beginPath(); g.roundRect(barX, Hh - 21, barW, 8, 4); g.fill();
    } else {
      const hud = (shownNet ? "Live PCB · " + shownNet : "Live PCB") + (N?.source?.ref ? " · Source " + N.source.ref : "") + " · Click Analyse to solve";
      g.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      const tw = Math.min(W - 24, g.measureText(hud).width + 18);
      g.fillStyle = "rgba(15,20,27,0.86)";
      g.beginPath(); g.roundRect(12, Hh - 25, tw, 17, 4); g.fill();
      g.strokeStyle = "rgba(255,255,255,0.12)"; g.lineWidth = 1; g.stroke();
      g.fillStyle = "#cbd5e1"; g.textAlign = "left"; g.textBaseline = "middle";
      g.fillText(hud, 21, Hh - 16);
    }
    g.restore();
  }

  // ---------------------------------------------------------------- analysis
  async function analyse() {
    const doc = board(), N = netSetup();
    if (!doc || !N) return;
    if (job) { job.cancel(); job = null; }
    save();
    const S = P().normalize(setup), defs = H.defs(), t0 = now(), my = ++stamp, runOpts = {project: H.project()};
    let sj, rj = null;
    try { sj = P().job(doc, defs, N, S, "supply", runOpts); } catch (e) { say(e.message, "error"); return; }
    if (N.returnNet) { try { rj = P().job(doc, defs, N, S, "return", runOpts); } catch (e) { sj.meta.notes.push("Return net " + N.returnNet + " not analysed: " + e.message); } }
    if (ui) { ui.run.disabled = true; if (ui.runAll) ui.runAll.disabled = true; }
    const phase = {raster: "Rasterising copper", mesh: "Meshing", assemble: "Assembling", factor: "Factorising", solve: "Solving", post: "Computing currents"};
    const progress = which => v => { if (my === stamp) say((which === "return" ? N.returnNet + ": " : N.net + ": ") + (phase[v.phase] || v.phase) + (v.done ? " · " + v.done + " iterations" : v.unknowns ? " · " + v.unknowns.toLocaleString() + " unknowns" : "") + "…"); };
    try {
      job = P().run(sj, {onProgress: progress("supply")});
      const supply = await job.promise;
      let ret = null;
      if (rj && my === stamp) { job = P().run(rj, {onProgress: progress("return")}); try { ret = await job.promise; } catch (e) { if (my !== stamp) return; supply.meta.notes.push("Return net " + N.returnNet + " not analysed: " + e.message); } }
      job = null;
      if (my !== stamp) return;
      const dcResistance = P().dcPathResistance ? P().dcPathResistance(doc, defs, N, supply, N.loads, undefined, runOpts) : 0;
      const ac = (() => {
        try { return P().analyzeAC(doc, defs, N, S, {...runOpts, dcResistance}); }
        catch (e) { supply.meta.notes.push("AC analysis not completed: " + e.message); return null; }
      })();
      const report = P().report(doc, N, S, supply, ret, {ac});
      results.set(N.id, {railId: N.id, report, supply, ret, ac, docId: doc.id, revision: H.revision(), stamp: my, ms: now() - t0, sjPads: sj.pads, rjPads: rj?.pads || null});
      images.clear(); vectorCache.clear();
      const v = report.violations.length, st = supply.stats;
      say(N.net + " solved in " + Math.round(now() - t0) + " ms · " + st.unknowns.toLocaleString() + " unknowns · " + (v ? v + " finding" + (v === 1 ? "" : "s") : "within limits"), v ? "warn" : "ok");
      toMessages(false);
      updateHeadSummary();
      paintResults(); H.invalidate();
    } catch (e) {
      job = null;
      if (my === stamp && e.message !== "Cancelled.") say(e.message, "error");
    } finally { if (ui && my === stamp) { ui.run.disabled = false; if (ui.runAll) ui.runAll.disabled = false; } }
  }
  async function analyseSystem() {
    const doc = board();
    if (!doc || !setup) return;
    if (job) { job.cancel(); job = null; }
    save();
    const S = P().normalize(setup), defs = H.defs(), t0 = now(), my = ++stamp;
    const opts = {includeAC: true, autoUpstream: true, project: H.project()};
    let plan;
    try { plan = P().prepareSystem(doc, defs, S, opts); } catch (e) { say(e.message, "error"); return; }
    if (ui) { ui.run.disabled = true; if (ui.runAll) ui.runAll.disabled = true; }
    const phase = {raster: "Rasterising copper", mesh: "Meshing", assemble: "Assembling", factor: "Factorising", solve: "Solving", post: "Computing currents"};
    const progress = label => v => { if (my === stamp) say(label + ": " + (phase[v.phase] || v.phase) + (v.done ? " · " + v.done + " iterations" : v.unknowns ? " · " + v.unknowns.toLocaleString() + " unknowns" : "") + "…"); };
    say("Solving multi-stage PDN across " + plan.railsOrder.length + " rail" + (plan.railsOrder.length === 1 ? "" : "s") + "…");
    try {
      const suppliesRes = new Map(), returnsRes = new Map();
      for (const [id, sObj] of plan.supplyJobs) {
        if (my !== stamp) return;
        say(sObj.setup.net + ": starting…");
        job = P().run(sObj.job, {onProgress: progress(sObj.setup.net)});
        const sup = await job.promise;
        if (my !== stamp) return;
        suppliesRes.set(id, sup);
      }
      for (const rItem of plan.returnJobs) {
        if (my !== stamp) return;
        if (!rItem.job) { returnsRes.set(rItem.rNet, {error: rItem.error}); continue; }
        say(rItem.rNet + ": starting…");
        job = P().run(rItem.job, {onProgress: progress(rItem.rNet)});
        try {
          const rRes = await job.promise;
          if (my !== stamp) return;
          returnsRes.set(rItem.rNet, {res: rRes});
        } catch (e) {
          if (my !== stamp || e.message === "Cancelled.") return;
          returnsRes.set(rItem.rNet, {error: e.message});
        }
      }
      job = null;
      if (my !== stamp) return;
      const sys = P().finalizeSystem(doc, defs, plan, suppliesRes, returnsRes, opts);
      for (const rr of sys.rails) {
        results.set(rr.id, {railId: rr.id, report: rr.report, supply: rr.supply, ret: rr.ret, ac: rr.ac, docId: doc.id, revision: H.revision(), stamp: my, ms: now() - t0, sjPads: rr.sjPads, rjPads: rr.rjPads, system: sys});
      }
      images.clear(); vectorCache.clear();
      const v = sys.violations.length;
      const gndNote = sys.sharedGrounds.some(g => g.shared) ? " · shared GND solved" : "";
      say(sys.rails.length + " rail" + (sys.rails.length === 1 ? "" : "s") + " solved in " + Math.round(now() - t0) + " ms" + gndNote + " · " + (v ? v + " finding" + (v === 1 ? "" : "s") : "within limits"), v ? "warn" : "ok");
      toMessages(false);
      updateHeadSummary();
      paintResults(); H.invalidate();
    } catch (e) {
      job = null;
      if (my === stamp && e.message !== "Cancelled.") say(e.message, "error");
    } finally { if (ui && my === stamp) { ui.run.disabled = false; if (ui.runAll) ui.runAll.disabled = false; } }
  }
  function toMessages(showPanel) {
    const M = globalThis.WaffleMessages;
    if (!M) { if (showPanel) H.info("Messages are not available."); return; }
    const all = [], seenRetViol = new Set();
    const name = H.project().documents.find(x => x.id === docId)?.name || "";
    for (const [, res] of results) {
      for (const v of res.report.violations) {
        if (res.report.sharedGround && v.net === res.report.returnNet && (v.kind === "pdn-via" || v.kind === "pdn-density")) {
          const vk = v.kind + "|" + v.net + "|" + (v.id || v.title + "|" + (v.at ? v.at.join(",") : ""));
          if (seenRetViol.has(vk)) continue;
          seenRetViol.add(vk);
        }
        const part = v.ref ? board()?.items.find(i => i.kind === "part" && i.ref === v.ref) : null;
        all.push({class: v.severity, source: "PDN", text: v.title + ": " + v.detail, document: name, documentId: res.docId, objectId: v.id || part?.id || null, point: v.at || null});
      }
      const rp = res.report;
      all.push({class: "Info", source: "PDN", text: "PDN " + rp.net + ": " + rp.loads.length + " load" + (rp.loads.length === 1 ? "" : "s") + ", worst drop " +
        (Math.max(0, ...rp.loads.map(l => l.dropPct || 0))).toFixed(2) + " %, peak density " + Math.max(0, ...rp.density.map(x => x.jMax || 0)).toFixed(1) + " A/mm²", document: name, documentId: res.docId});
    }
    if (showPanel || all.some(m => m.class === "Error")) M.show(H.messageContext?.(), {title: "PDN Analyzer", group: "PDN", messages: all, focus: !!showPanel});
    else M.set("PDN", all);
  }

  // ---------------------------------------------------------------- results
  function paintResults() {
    const box = ui?.resultBox;
    if (!box) return;
    const activeGroup = activeDoc().activeElement?.closest(".pdn-seg, .pdn-tabs");
    const focusGroup = box.contains(activeGroup) ? activeGroup.classList.contains("pdn-tabs") ? "tab" : "radio" : null;
    box.replaceChildren();
    const N = netSetup(), res = N && results.get(N.id);
    if (ui.msgs) ui.msgs.disabled = !results.size;
    updateHeadSummary();

    // Stage header + controls
    const shd = el("div", null, "ui-workspace-stage-hd");
    const netTitle = view.which === "return" && N?.returnNet ? N.returnNet : (N?.net || "Power net");
    shd.append(el("span", "Drawn net map · " + netTitle));
    const ctl = el("div", null, "pdn-stage-ctl");
    let show;
    if (res) {
      if (res.ret) {
        const which = el("select", null, "ui-compact-field", {"aria-label": "Net shown"});
        option(which, "supply", res.report.net, view.which === "supply");
        option(which, "return", res.report.returnNet, view.which === "return");
        which.onchange = () => { view.which = which.value; paintResults(); H.invalidate(); };
        ctl.append(which);
      } else view.which = "supply";
      const layerSel = el("select", null, "ui-compact-field", {"aria-label": "Layer shown"});
      option(layerSel, "active", "Active", view.layer === "active");
      const seenLayers = new Set();
      for (const l of res.supply.layers) { if (!seenLayers.has(l.key)) { seenLayers.add(l.key); option(layerSel, l.key, l.key, view.layer === l.key); } }
      layerSel.onchange = () => { view.layer = layerSel.value; paintResults(); H.invalidate(); };
      ctl.append(layerSel);
      const vecBtn = button("Vectors", () => { view.vectors = !view.vectors; paintResults(); H.invalidate(); }, "ui-button", "Show current-density flow vectors");
      vecBtn.dataset.size = "sm"; vecBtn.setAttribute("aria-pressed", String(!!view.vectors));
      vecBtn.dataset.variant = view.vectors ? "secondary" : "quiet";
      ctl.append(vecBtn);
      show = el("div", null, "pdn-seg ui-segmented", {role: "radiogroup", "aria-label": "Heat map"});
      for (const [k, t] of [["voltage", "Voltage"], ["density", "Current"], ["off", "Off"]]) {
        const b = button(t, () => { view.show = k; paintResults(); H.invalidate(); }, "pdn-seg-b ui-segment");
        b.dataset.size = "sm"; b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(view.show === k));
        b.tabIndex = view.show === k ? 0 : -1; show.append(b);
      }
      ctl.append(show);
    } else {
      ctl.append(el("span", (N?.loads?.length || 0) + " load" + (N?.loads?.length === 1 ? "" : "s") + " · pre-solve", "ui-badge"));
    }
    shd.append(ctl);

    const well = el("div", null, "ui-cad-well");
    const canvas = el("canvas", null, "pdn-canvas", {role: "img", "aria-label": "Drawn power net map on PCB"});
    ui.canvas = canvas; well.append(canvas);

    // 4-cell summary stat strip
    const stats = el("div", null, "ui-stat-grid pdn-stats");
    const mkStat = (lbl, val, tone) => {
      const v = el("span", val, "ui-stat-value");
      if (tone) v.dataset.tone = tone;
      const cell = el("div", null, "ui-stat-cell");
      cell.append(el("span", lbl, "ui-stat-label"), v);
      stats.append(cell);
    };
    if (res) {
      const R = res.report;
      const worstDrop = R.loads.reduce((m, l) => l.drop != null && l.drop > m ? l.drop : m, 0);
      const anyDropFail = R.loads.some(l => l.status === "fail");
      const peakJ = Math.max(0, ...R.density.map(d => d.jMax || 0));
      const anyJFail = R.density.some(d => d.status === "fail");
      const peakVia = Math.max(0, ...R.vias.map(v => v.current || 0));
      const anyViaFail = R.vias.some(v => v.status === "fail");
      const totalP = (R.power.supply || 0) + (R.power.series || 0) + (R.power.ret || 0);
      mkStat("Worst IR drop", fmtmV(worstDrop), anyDropFail ? "danger" : "success");
      mkStat("Peak density", fmtJ(peakJ), anyJFail ? "danger" : null);
      mkStat("Peak via", R.vias.length ? fmtA(peakVia) : "—", anyViaFail ? "danger" : null);
      mkStat("Power loss", (totalP * 1000).toFixed(2) + " mW", null);
    } else {
      mkStat("Worst IR drop", "—");
      mkStat("Peak density", "—");
      mkStat("Peak via", "—");
      mkStat("Power loss", "—");
    }
    box.append(shd, well, stats);

    if (!res) {
      const emp = el("div", null, "ui-empty"); emp.dataset.centred = "";
      emp.append(el("p", "No DC solution yet", "ui-empty-title"), el("p", "Verify source and loads on the left, then click Analyse to solve voltage drop and current density."));
      box.append(emp);
      paintMap();
      return;
    }

    const R = res.report;
    ui.readout = el("p", "Hover over the board canvas for live voltage and density readings.", "pdn-readout", {"aria-live": "off"});
    box.append(ui.readout);

    const tabs = el("div", null, "pdn-tabs ui-tabs pdn-res-tabs", {role: "tablist", "aria-label": "Analysis results", "data-strip": ""});
    const body = el("div", null, "pdn-res-body");
    const T = [["loads", "Loads (" + R.loads.length + ")"], ...(R.series?.length ? [["series", "Series (" + R.series.length + ")"]] : []), ["density", "Density"], ["vias", "Vias (" + R.vias.length + ")"], ...(res.ac ? [["ac", "AC Z(f)"]] : []), ["model", "Model"]];
    if (!T.some(x => x[0] === view.tab)) view.tab = "loads";
    for (const [k, t] of T) {
      const b = button(t, () => { view.tab = k; paintResults(); }, "pdn-tab ui-tab");
      b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(view.tab === k));
      b.id = "pdn-tab-" + k; b.tabIndex = view.tab === k ? 0 : -1;
      if (view.tab === k) b.setAttribute("aria-controls", "pdn-tab-panel");
      tabs.append(b);
    }
    tabs.onkeydown = e => {
      const keys = T.map(x => x[0]), i = keys.indexOf(view.tab);
      let next = -1;
      if (e.key === "ArrowRight") next = (i + 1) % keys.length;
      else if (e.key === "ArrowLeft") next = (i - 1 + keys.length) % keys.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = keys.length - 1;
      if (next < 0) return;
      e.preventDefault(); view.tab = keys[next]; paintResults();
      tabs.children[next]?.focus();
    };
    body.id = "pdn-tab-panel"; body.setAttribute("role", "tabpanel"); body.setAttribute("aria-labelledby", "pdn-tab-" + view.tab);
    box.append(tabs, body);
    if (focusGroup === "tab") tabs.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});
    if (focusGroup === "radio") show?.querySelector('[aria-checked="true"]')?.focus({preventScroll: true});
    const st = s => ({ok: "OK", fail: "Fail"})[s] || s;
    if (view.tab === "loads") body.append(table(["Load", "Current", N.net, R.returnNet || "Return", "At load", "Drop", "Status"], R.loads.map(l => ({status: l.status, at: l.at, ref: l.ref,
      cells: [l.ref + (l.pins.length ? " (" + l.pins.length + " pin" + (l.pins.length === 1 ? "" : "s") + ")" : ""), fmtA(l.current), l.unreached ? "open" : fmtV(l.supply), l.retOpen ? "open" : l.ret == null ? "—" : fmtmV(l.ret), fmtV(l.voltage),
        l.drop == null ? "—" : fmtmV(l.drop) + " (" + l.dropPct.toFixed(2) + " %)", st(l.status)]}))));
    if (view.tab === "density") body.append(table(["Net", "Layer", "Peak density", "At", "Status"], R.density.map(dd => ({status: dd.status, at: dd.at,
      cells: [dd.net, dd.layer, fmtJ(dd.jMax), dd.at ? dd.at[0].toFixed(2) + ", " + dd.at[1].toFixed(2) : "—", st(dd.status)]}))));
    if (view.tab === "vias") body.append(table(["Net", "Via at", "Current", "Limit", "Status"], R.vias.slice(0, 500).map(v => ({status: v.status, at: v.at, id: v.id,
      cells: [v.net, v.at[0].toFixed(2) + ", " + v.at[1].toFixed(2), fmtA(v.current), fmtA(v.limit), st(v.status)]}))));
    if (view.tab === "series") body.append(table(["Part", "Between", "R", "Current", "Drop", "Power", "Status"], (R.series || []).map(s => ({status: s.status, at: s.at, ref: s.ref,
      cells: [s.ref, s.netA + " → " + s.netB, (s.r * 1000).toFixed(1) + " mΩ", fmtA(s.current), fmtmV(s.drop), (s.power * 1000).toFixed(2) + " mW", st(s.status)]}))));
    if (view.tab === "ac" && res.ac) body.append(renderACPanel(res.ac));
    if (view.tab === "model") {
      const s = R.stats.supply, list = el("ul", null, "ui-tool-notes");
      list.append(el("li", "Grid " + R.pitch + " mm, " + s.cells.toLocaleString() + " cells → " + s.nodes.toLocaleString() + " nodes (quadtree), " + s.iterations + " CG iterations (MIC(0)), residual " + s.residual.toExponential(1) + ", " + Math.round(res.ms) + " ms."));
      list.append(el("li", "Power: " + (R.power.supply * 1000).toFixed(1) + " mW in " + R.net + (R.power.series ? ", " + (R.power.series * 1000).toFixed(1) + " mW in series parts" : "") + (R.power.ret != null ? ", " + (R.power.ret * 1000).toFixed(1) + " mW in " + R.returnNet + (R.sharedGround ? " (shared)" : "") : "") + "."));
      list.append(el("li", "Via limit: " + (R.limits.viaCurrent != null ? R.limits.viaCurrent + " A" : R.limits.viaRule) + "."));
      for (const n of R.notes) list.append(el("li", n));
      list.append(el("li", "Model: 2D sheet DC PDN with series parts, shared-ground superposition, current vectors and AC Z(f) target impedance."));
      body.append(list);
    }
    paintMap();
  }
  function table(cols, rows) {
    return WaffleUIKit.analysisTable(cols, rows, row => {
      const tr = el("tr", null, "ui-tool-row is-" + (row.status || "ok"));
      tr.tabIndex = 0;
      for (const c of row.cells) tr.append(el("td", c));
      const go = () => {
        if (row.id) { try { H.select([row.id], row.id); } catch { /* gone */ } }
        else if (row.ref) { const p = board()?.items.find(i => i.kind === "part" && i.ref === row.ref); if (p) try { H.select([p.id], p.id); } catch { /* gone */ } }
        if (row.at) H.centerOn?.(row.at);
        H.invalidate();
      };
      tr.onclick = go; tr.onkeydown = e => { if (e.key === "Enter") go(); };
      return tr;
    }, {wrapClass: "ui-tool-table-wrap", tableClass: "ui-tool-table", emptyClass: "ui-tool-empty", doc: activeDoc()});
  }

  // ---------------------------------------------------------------- heat map
  // Value range for the shown net and quantity, over every layer (one legend for all layers).
  function scaleFor(res) {
    const which = view.which === "return" && res.ret ? res.ret : res.supply, V0 = which.meta?.voltage ?? 0;
    if (view.show === "density") {
      // Top of the scale at the 99.5th percentile, so one hot cell does not wash out the map.
      const all = [];
      for (const l of which.layers) if (l.grid) { const j = l.grid.j, step = Math.max(1, Math.floor(j.length / 200000)); for (let i = 0; i < j.length; i += step) if (j[i] > 0) all.push(j[i]); }
      for (let i = 0; i < which.chain.n; i++) if (which.chain.j[i] > 0) all.push(which.chain.j[i]);
      all.sort((a, b) => a - b);
      const top = all.length ? all[Math.min(all.length - 1, Math.floor(all.length * .995))] : 1, hi = Math.max(top, 1e-9);
      return {lo: 0, hi, clipped: (which.jMax || 0) > hi * 1.0001, value: (u, j) => j, label: fmtJ};
    }
    const a = V0 - which.uMax, b = V0 - which.uMin, lo = Math.min(a, b), hi = Math.max(a, b);
    return {lo, hi: hi > lo ? hi : lo + 1e-6, clipped: false, value: u => V0 - u, label: v => Math.abs(hi - lo) < .1 && Math.abs(v) >= 1 ? v.toFixed(4) + " V" : fmtV(v)};
  }
  function layerKey() { return view.layer === "active" ? (H.activeLayer?.() || "Top") : view.layer; }
  function image(res, which, li, scale) {
    const key = (res.railId || res.report?.net || "") + "|" + res.stamp + "|" + view.which + "|" + view.show + "|" + li;
    if (images.has(key)) return images.get(key);
    const g = which.layers[li].grid;
    if (!g) { images.set(key, null); return null; }
    // These bitmaps are painted onto the board in the editor's window, so they belong to the
    // editor's document: one made in a torn-off window would keep that window alive after it closes.
    const c = document.createElement("canvas");
    c.width = g.nx; c.height = g.ny;
    const ctx = c.getContext("2d"), img = ctx.createImageData(g.nx, g.ny), px = img.data, span = scale.hi - scale.lo;
    for (let i = 0; i < g.nx * g.ny; i++) {
      const cov = g.cov[i];
      if (!cov) continue;
      const u = g.u[i], o = 4 * i;
      if (!(u === u)) { px[o] = 128; px[o + 1] = 128; px[o + 2] = 128; px[o + 3] = 90; continue; }   // floating copper
      const t = (scale.value(u, g.j[i]) - scale.lo) / span, col = P().ramp(t);
      px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2]; px[o + 3] = Math.round(235 * Math.min(1, cov / 200));
    }
    ctx.putImageData(img, 0, 0);
    images.set(key, c);
    while (images.size > 12) images.delete(images.keys().next().value);
    return c;
  }
  function current() {
    const doc = board(), N = netSetup(), res = N && results.get(N.id);
    return doc && res && res.docId === doc.id ? res : null;
  }
  // Draw current-density flow vectors on a solved layer (canvas overlay & preview map).
  function drawVectors(g, res, which, key, px, maxArrows = 200) {
    const ckey = (res.railId || res.report?.net || "") + "|" + res.stamp + "|" + view.which + "|" + key + "|" + maxArrows;
    let vecs = vectorCache.get(ckey);
    if (!vecs) {
      vecs = P().sampleVectors(which, key, {maxArrows});
      vectorCache.set(ckey, vecs);
      while (vectorCache.size > 24) vectorCache.delete(vectorCache.keys().next().value);
    }
    if (!vecs.length) return;
    let jMax = 0;
    for (const v of vecs) if (v.j > jMax) jMax = v.j;
    if (!(jMax > 1e-9)) return;
    g.save();
    g.strokeStyle = "rgba(255,255,255,0.88)";
    g.fillStyle = "rgba(255,255,255,0.88)";
    g.lineWidth = Math.max(1.1 * px, 0.04);
    g.lineCap = "round";
    for (const v of vecs) {
      const scaleLen = (5 + 10 * Math.sqrt(Math.min(1, v.j / jMax))) * px;
      const ux = Math.cos(v.angle), uy = Math.sin(v.angle);
      const x0 = v.x - ux * scaleLen * .45, y0 = v.y - uy * scaleLen * .45;
      const x1 = v.x + ux * scaleLen * .55, y1 = v.y + uy * scaleLen * .55;
      const head = Math.max(2.6 * px, scaleLen * .34);
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      g.beginPath();
      g.moveTo(x1, y1);
      g.lineTo(x1 - ux * head - uy * head * .55, y1 - uy * head + ux * head * .55);
      g.lineTo(x1 - ux * head + uy * head * .55, y1 - uy * head - ux * head * .55);
      g.closePath(); g.fill();
    }
    g.restore();
  }
  // AC target impedance Bode plot & decoupling table.
  function renderACPanel(ac) {
    const wrap = el("div", null, "pdn-ac-wrap");
    const fmtF = f => P().fmtFreq ? P().fmtFreq(f) : String(Math.round(f)) + " Hz";
    const fmtZ = z => z < 1 ? (z * 1000).toFixed(1) + " mΩ" : z.toFixed(3) + " Ω";
    const trimAxis = s => s.replace(/(\.\d*?[1-9])0+(?= )|\.0+(?= )/g, "$1");
    const summary = el("p", "Target " + fmtZ(ac.zTarget) + " (" + ac.ripplePct + "% / " + fmtA(ac.iTransient) + ") · " + ac.decaps.length + " decap" + (ac.decaps.length === 1 ? "" : "s") +
      (ac.plane.cF > 0 ? " · Plane C " + (ac.plane.cF * 1e9).toFixed(2) + " nF" : "") +
      (ac.worst ? " · Peak " + fmtZ(ac.worst.zOhm) + " @ " + fmtF(ac.worst.freqHz) + (ac.pass ? " (OK)" : " (over target)") : ""), "pdn-note");
    wrap.append(summary);
    // Log-log SVG Bode plot of |Z(f)| vs Z_target.
    const NS = "http://www.w3.org/2000/svg", svg = activeDoc().createElementNS(NS, "svg");
    const W = 420, Hh = 152, pl = 46, pr = 12, pt = 10, pb = 22, pw = W - pl - pr, ph = Hh - pt - pb;
    svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`); svg.setAttribute("class", "pdn-ac-plot");
    const logF0 = Math.log10(ac.fMin), logF1 = Math.log10(ac.fMax);
    const zVals = ac.zMag.filter(v => v > 0);
    const minZ = Math.min(ac.zTarget * .2, ...zVals, 1e-4), maxZ = Math.max(ac.zTarget * 5, ...zVals, 1e-3);
    const logZ0 = Math.floor(Math.log10(minZ)), logZ1 = Math.ceil(Math.log10(maxZ));
    const sx = f => pl + (Math.log10(Math.max(ac.fMin, f)) - logF0) / Math.max(.1, logF1 - logF0) * pw;
    const sy = z => pt + (1 - (Math.log10(Math.max(1e-6, z)) - logZ0) / Math.max(.5, logZ1 - logZ0)) * ph;
    const add = (tag, attrs, text) => { const n = activeDoc().createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); if (text != null) n.textContent = text; svg.append(n); return n; };
    for (let e = Math.ceil(logF0); e <= Math.floor(logF1); e++) {
      const x = sx(Math.pow(10, e));
      add("line", {x1: x, y1: pt, x2: x, y2: pt + ph, class: "pdn-ac-grid"});
      add("text", {x, y: Hh - 6, "text-anchor": "middle", class: "pdn-ac-axis"}, trimAxis(fmtF(Math.pow(10, e))));
    }
    for (let e = logZ0; e <= logZ1; e++) {
      const y = sy(Math.pow(10, e));
      add("line", {x1: pl, y1: y, x2: pl + pw, y2: y, class: "pdn-ac-grid"});
      add("text", {x: pl - 4, y: y + 3, "text-anchor": "end", class: "pdn-ac-axis"}, trimAxis(fmtZ(Math.pow(10, e))));
    }
    const yt = sy(ac.zTarget);
    add("line", {x1: pl, y1: yt, x2: pl + pw, y2: yt, class: "pdn-ac-target"});
    let d = "";
    ac.freqs.forEach((f, i) => { if (ac.zMag[i] > 0) d += (d ? " L" : "M") + sx(f).toFixed(1) + "," + sy(ac.zMag[i]).toFixed(1); });
    if (d) add("path", {d, class: "pdn-ac-curve"});
    for (const pk of ac.peaks.slice(0, 4)) if (pk.overTarget) add("circle", {cx: sx(pk.freqHz).toFixed(1), cy: sy(pk.zOhm).toFixed(1), r: "3", class: "pdn-ac-peak"});
    wrap.append(svg);
    if (ac.decaps.length) {
      wrap.append(table(["Decap", "Value", "Net", "ESR", "ESL+Mount", "f_res"], ac.decaps.map(c => ({ref: c.ref, status: "ok",
        cells: [c.ref, c.value || (c.c * 1e6).toFixed(2) + " µF", c.net, (c.esr * 1000).toFixed(1) + " mΩ", (c.lTotal * 1e9).toFixed(2) + " nH", fmtF(c.fResHz)]}))));
    }
    return wrap;
  }

  function draw(g, info) {
    const res = current();
    if (!res || view.show === "off") return;
    const which = view.which === "return" && res.ret ? res.ret : res.supply, key = layerKey();
    const lis = which.layers.map((l, idx) => l.key === key ? idx : -1).filter(idx => idx >= 0);
    if (!lis.length && which.layers.length) lis.push(0);
    const scale = scaleFor(res), px = 1 / (info.scale || 1);
    g.save();
    for (const li of lis) {
      const c = image(res, which, li, scale), gr = which.layers[li].grid;
      if (c) { g.imageSmoothingEnabled = false; g.globalAlpha = 1; g.drawImage(c, gr.x0, gr.y0, gr.nx * gr.h, gr.ny * gr.h); }
      // Narrow tracks (1D elements) and pads on layers without a grid.
      const ch = which.chain;
      g.lineCap = "round";
      for (let k = 0; k < ch.n; k++) {
        if (ch.layer[k] !== li) continue;
        const u = (ch.ua[k] + ch.ub[k]) / 2;
        if (!(u === u)) continue;
        const w = trackWidth(which, ch.track[k]);
        g.strokeStyle = P().rgb((scale.value(u, ch.j[k]) - scale.lo) / (scale.hi - scale.lo));
        g.lineWidth = Math.max(w, 2 * px);
        g.beginPath(); g.moveTo(ch.geo[4 * k], ch.geo[4 * k + 1]); g.lineTo(ch.geo[4 * k + 2], ch.geo[4 * k + 3]); g.stroke();
      }
      const pads = view.which === "return" ? res.rjPads : res.sjPads;
      if (!which.layers[li].grid && pads) pads.forEach((p, k) => {
        const at = p.layers.indexOf(li);
        if (at < 0) return;
        const u = which.pads[k].u[at];
        if (!(u === u)) return;
        g.fillStyle = P().rgb((scale.value(u, 0) - scale.lo) / (scale.hi - scale.lo));
        g.beginPath(); for (let i = 0; i < p.ring.length; i += 2) (i ? g.lineTo : g.moveTo).call(g, p.ring[i], p.ring[i + 1]); g.closePath(); g.fill();
      });
    }
    if (view.vectors) drawVectors(g, res, which, key, px, 220);
    // Vias over their limit get a ring.
    const shownNets = view.which === "return" && res.ret ? new Set([res.report.returnNet]) : new Set(res.report.nets || [res.report.net]);
    for (const v of res.report.vias) if (v.status === "fail" && shownNets.has(v.net)) {
      g.strokeStyle = "#ff5cf0"; g.lineWidth = 2 * px; g.beginPath(); g.arc(v.at[0], v.at[1], 6 * px, 0, Math.PI * 2); g.stroke();
    }
    g.restore();
    hover(g, info, res, which, lis, scale);
  }
  const widths = new WeakMap();
  function trackWidth(which, k) {
    let w = widths.get(which);
    if (!w) { w = which.meta?.trackWidths || []; widths.set(which, w); }
    return w[k] || .1;
  }
  // Reading at a world point: {value text, density, layer} or null.
  function readAt(res, which, lis, p) {
    const list = Array.isArray(lis) ? lis : (lis >= 0 ? [lis] : []);
    if (!list.length) return null;
    const V0 = which.meta?.voltage ?? 0, fallbackNet = view.which === "return" ? res.report.returnNet : res.report.net;
    for (const li of list) {
      const gr = which.layers[li]?.grid;
      if (!gr) continue;
      const ix = Math.floor((p[0] - gr.x0) / gr.h), iy = Math.floor((p[1] - gr.y0) / gr.h);
      if (ix >= 0 && iy >= 0 && ix < gr.nx && iy < gr.ny) {
        const c = iy * gr.nx + ix;
        if (gr.cov[c] && gr.u[c] === gr.u[c]) return {v: V0 - gr.u[c], j: gr.j[c], net: which.layers[li].net || fallbackNet};
      }
    }
    const ch = which.chain, liSet = new Set(list);
    let best = null, bd = Infinity;
    for (let k = 0; k < ch.n; k++) {
      if (!liSet.has(ch.layer[k])) continue;
      const ax = ch.geo[4 * k], ay = ch.geo[4 * k + 1], bx = ch.geo[4 * k + 2], by = ch.geo[4 * k + 3], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2)) : 0, d = Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy);
      if (d < bd && d <= trackWidth(which, ch.track[k]) / 2 + .05) {
        bd = d;
        best = {v: V0 - (ch.ua[k] + (ch.ub[k] - ch.ua[k]) * t), j: ch.j[k], i: ch.i[k], net: which.layers[ch.layer[k]]?.net || fallbackNet};
      }
    }
    return best;
  }
  function hover(g, info, res, which, lis, scale) {
    const p = H.pointer?.();
    if (!p) return;
    const r = readAt(res, which, lis, p);
    const text = r ? (r.net || (view.which === "return" ? res.report.returnNet : res.report.net)) + " · " + layerKey() + " · " + fmtV(r.v) + " · " + fmtJ(r.j) + (r.i != null ? " · " + fmtA(Math.abs(r.i)) : "") : "";
    if (ui?.readout && ui.readout.textContent !== (text || "Hover over the board for a reading.")) ui.readout.textContent = text || "Hover over the board for a reading.";
    if (!r) return;
    const [sx, sy] = info.worldToScreen(p), dpr = info.dpr || 1;
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.font = "12px system-ui, -apple-system, sans-serif"; g.textAlign = "left"; g.textBaseline = "alphabetic"; g.globalAlpha = 1;
    const w = g.measureText(text).width + 12, x = Math.min(sx + 14, (info.width || 1e4) / dpr - w - 4), y = sy + 18;
    g.fillStyle = "rgba(20,24,28,.88)"; g.fillRect(x, y, w, 20);
    g.fillStyle = P().rgb(((view.show === "density" ? r.j : r.v) - scale.lo) / (scale.hi - scale.lo)); g.fillRect(x, y, 4, 20);
    g.fillStyle = "#f2f2f2"; g.fillText(text, x + 8, y + 14);
    g.restore();
  }

  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("pdn-analysis", () => open(host));
    host.addRenderer(d => d?.kind === "pcb" && isOpen && view.show !== "off" && current() ? {overlay: (g, info) => draw(g, info)} : null);
    // A different board or project: the panel follows it.
    host.on?.("document", () => {
      if (!isOpen) return;
      const doc = board();
      if (doc && doc.id !== docId) { save(); load(doc); paintSetup(); paintResults(); }
    });
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);
  return Object.freeze({open: () => open(H), install, analyse, state: () => ({open: isOpen, setup, cur, view: {...view}, result: results.get(netSetup()?.id)?.report || null}), _results: results});
})();
