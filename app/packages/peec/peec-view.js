"use strict";
// PEEC Layout Parasitics panel (Tools › PEEC layout parasitics…): extracts DC resistance,
// Grover/Rosa partial self & mutual inductance, switching loop inductance, and a SPICE .subckt.
globalThis.WafflePEECView = (() => {
  const P = () => WafflePEEC;
  let H = null, isOpen = false, ui = null, owner = null, docId = null, offDoc = null, offLeave = null;
  const opts = {nets: [], returnNet: "", temperature: 25, kMin: 0.01, subcktName: "PCB_PARASITICS"};
  const view = {tab: "segments"};
  let result = null;

  const activeDoc = () => ui?.tDoc?.() || document;
  const board = () => { const d = H?.doc?.(); return d?.kind === "pcb" ? d : null; };
  function el(tag, text, cls, attrs) {
    const n = WaffleNavCommon.elementIn(activeDoc(), tag, text, cls);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    return n;
  }
  const btn = (text, act, cls, title) => WaffleUI.nativeButton(text, act, cls, title, {doc: activeDoc()});
  const numIn = (v, onV, o) => WaffleUIKit.nullableNumber(v, onV, {...o, doc: activeDoc()});
  const withUnit = (inp, unit) => { const m = WaffleUIKit.field({unit, doc: activeDoc()}); m.querySelector("input").replaceWith(inp); return m; };
  const propRow = (label, inp, unit) => { inp.classList?.add("ui-field"); return WaffleUIKit.propRow(label, unit ? withUnit(inp, unit) : inp); };
  const setStatus = (t, tone) => {
    if (!ui) return;
    ui.status.querySelector(".ui-status-text").textContent = t;
    if (tone) ui.status.dataset.tone = tone; else delete ui.status.dataset.tone;
  };
  const statCell = (label, value, tone) => {
    const c = el("div", null, "ui-stat-cell"), v = el("span", value, "ui-stat-value");
    if (tone) v.dataset.tone = tone;
    c.append(el("span", label, "ui-stat-label"), v);
    return c;
  };

  function seedNets(doc) {
    const all = P().netsOf(doc);
    opts.nets = opts.nets.filter(n => all.includes(n));
    if (!opts.nets.length) {
      const pwr = all.filter(n => /^(?:v|sw|phase|lx|gnd|pgnd|vin|vbus|out|bst)/i.test(n));
      opts.nets = (pwr.length ? pwr : all).slice(0, 4);
    }
    if (!opts.returnNet || !all.includes(opts.returnNet)) {
      opts.returnNet = all.find(n => /^(?:pgnd|gnd|vss)$/i.test(n)) || "";
    }
  }

  function runExtract() {
    if (!owner?.isCurrent()) return;
    const doc = board();
    if (!doc) return;
    if (!opts.nets.length) { setStatus("Select at least one net to extract.", "warning"); return; }
    try {
      H.putMoveBack();
      const res = P().extract(doc, H.defs(), {...opts});
      result = {docId: doc.id, revision: H.revision(), res};
      setStatus("Extracted " + WaffleI18n.plural(res.summary.filaments, "filament") + " · Loop L = " + res.summary.loopInductanceNH + " nH · R = " + res.summary.loopResistanceMOhm + " mΩ", "success");
      paint();
    } catch (e) {
      setStatus(e.message, "danger");
    }
  }

  function buildControls(doc) {
    const left = el("div", null, "ui-workspace-controls");
    const allNets = P().netsOf(doc);
    const netList = el("div", null, "peec-nets");
    let netSection = null;
    for (const n of allNets) {
      netList.append(WaffleUIKit.checkbox(n, {
        checked: opts.nets.includes(n),
        onChange: on => {
          if (on && !opts.nets.includes(n)) opts.nets.push(n);
          else if (!on) opts.nets = opts.nets.filter(x => x !== n);
          const hd = netSection?.querySelector(".ui-section-title");
          if (hd) hd.textContent = "Loop nets (" + opts.nets.length + ")";
        }
      }));
    }
    netSection = WaffleUIKit.section("Loop nets (" + opts.nets.length + ")", {},
      allNets.length ? netList : WaffleUIKit.empty({text: "No routed nets on this board."}));
    left.append(netSection);

    const retSel = el("select", null, "ui-field", {"aria-label": "Return net"});
    const noneOpt = el("option", "Auto-detect ground"); noneOpt.value = ""; if (!opts.returnNet) noneOpt.selected = true; retSel.append(noneOpt);
    for (const n of allNets) { const o = el("option", n); o.value = n; if (n === opts.returnNet) o.selected = true; retSel.append(o); }
    retSel.onchange = () => { opts.returnNet = retSel.value; };

    const nameIn = el("input", null, "ui-field", {type: "text", "aria-label": "Subcircuit name"});
    nameIn.value = opts.subcktName;
    nameIn.onchange = () => { opts.subcktName = nameIn.value.trim() || "PCB_PARASITICS"; };

    left.append(WaffleUIKit.section("Extraction parameters", {},
      propRow("Return net", retSel),
      propRow("Temperature", numIn(opts.temperature, v => { opts.temperature = v ?? 25; }, {label: "Copper temperature (°C)"}), "°C"),
      propRow("Min |k|", numIn(opts.kMin, v => { opts.kMin = Math.max(0, Math.min(0.99, v ?? 0.01)); }, {min: "0", max: "0.99", label: "Coupling pruning threshold"})),
      propRow("SPICE .subckt", nameIn)));
    return left;
  }

  function buildStage(R) {
    const right = el("div", null, "ui-workspace-stage");
    const s = R?.res?.summary;
    const stats = el("div", null, "ui-stat-grid peec-stats");
    stats.append(
      statCell("Loop L", s ? s.loopInductanceNH + " nH" : "—"),
      statCell("Loop Rdc", s ? s.loopResistanceMOhm + " mΩ" : "—"),
      statCell("Segments", s ? String(s.filaments) : "—"),
      statCell("Couplings", s ? String(s.couplings) : "—"));
    right.append(stats);

    if (!R) {
      right.append(WaffleUIKit.empty({title: "No parasitics extracted yet", centred: true,
        text: "Select power/switching loop nets on the left and click Extract parasitics to compute R, L, mutual M, and a SPICE .subckt."}));
      return right;
    }

    const rBody = el("div", null, "peec-res-body");
    const rTabs = WaffleUIKit.tabs([
      ["segments", "Segments (" + R.res.filaments.length + ")"],
      ["couplings", "Couplings (" + R.res.couplings.length + ")"],
      ["subckt", "SPICE .subckt"]
    ], {value: view.tab, label: "PEEC results", panel: rBody, onChange: k => { view.tab = k; paint(); }});
    rTabs.dataset.underline = "";

    const mkTable = (cols, rows, empty) => WaffleUIKit.analysisTable(cols, rows, row => {
      const tr = el("tr", null, "ui-tool-row");
      tr.tabIndex = 0;
      for (const c of row.cells) tr.append(el("td", c));
      const go = () => {
        if (row.id) { try { H.select([row.id], row.id); } catch { /* silent: best-effort-cleanup */ } }
        if (row.at) H.centerOn?.(row.at);
        H.invalidate();
      };
      tr.onclick = go; tr.onkeydown = e => { if (e.key === "Enter") go(); };
      return tr;
    }, {wrapClass: "ui-tool-table-wrap", tableClass: "ui-tool-table", empty, emptyClass: "ui-tool-empty", doc: activeDoc()});

    if (view.tab === "segments") {
      rBody.append(mkTable(["ID", "Net", "Kind", "Layer", "Length", "Rdc", "Lself"],
        R.res.filaments.map(f => ({
          id: f.itemId, at: [(f.p1[0] + f.p2[0]) * 0.5, (f.p1[1] + f.p2[1]) * 0.5],
          cells: [f.id, f.net, f.kind, f.layer, f.lengthMm.toFixed(2) + " mm", (f.rOhm * 1e3).toFixed(3) + " mΩ", (f.lH * 1e9).toFixed(3) + " nH"]
        })), "No filaments extracted."));
    } else if (view.tab === "couplings") {
      rBody.append(mkTable(["Pair", "k", "M (nH)"],
        R.res.couplings.map(c => ({cells: [c.f1 + " ↔ " + c.f2, c.k.toFixed(4), c.mutualNH.toFixed(4) + " nH"]})),
        "No mutual couplings above |k| threshold."));
    } else {
      rBody.append(el("pre", R.res.subckt.text, "peec-subckt"));
    }
    right.append(rTabs, rBody);
    return right;
  }

  function paint() {
    if (!ui) return;
    const doc = board(), R = result && result.docId === doc?.id ? result : null;
    ui.body.replaceChildren();
    ui.footEnd.replaceChildren();
    if (!doc) { ui.body.append(WaffleUIKit.empty({title: "Open a PCB layout"})); return; }
    ui.badge.textContent = R ? R.res.summary.loopInductanceNH + " nH" : "Ready";
    ui.body.append(buildControls(doc), buildStage(R));
    if (R) {
      const copyBtn = btn("Copy .subckt", () => {
        const cur = owner?.isCurrent;
        navigator.clipboard?.writeText?.(R.res.subckt.text).then(() => { if (cur?.() && isOpen) setStatus("Copied SPICE .subckt to clipboard.", "success"); },
          () => { if (cur?.() && isOpen) setStatus("Clipboard unavailable.", "warning"); });
      }, "ui-button", "Copy SPICE .subckt netlist to clipboard");
      ui.footEnd.append(copyBtn);
    }
    const runBtn = btn("Extract parasitics", runExtract, "ui-button", "Extract DC resistance, partial self/mutual inductance, and SPICE .subckt");
    runBtn.dataset.variant = "primary";
    ui.footEnd.append(runBtn);
  }

  function open(host) {
    H = host || H;
    let doc = H.doc();
    if (doc?.kind !== "pcb") {
      const b = Waffle.currentBoard(H.project());
      if (!b) { H.info("Open a board layout for PEEC parasitics extraction."); return null; }
      H.selectDocument(b.id); doc = H.doc();
    }
    if (!isOpen) owner = WaffleProjectSession.command(H, {live: true});
    return WaffleShell.openTool({
      id: "peec", title: "PEEC layout parasitics", isCurrent: owner.isCurrent, scope: "pcb",
      defaultHost: "float", preferredDockArea: "right", defaultSize: {w: 840, h: 600}, minSize: {w: 320, h: 320},
      rememberPosition: true, tearable: true, className: "ui-split-dialog peec-dialog",
      build(sctx) {
        isOpen = true; docId = doc.id; seedNets(doc);
        const tDoc = () => sctx.doc();
        const badge = WaffleNavCommon.elementIn(tDoc(), "span", "Ready", "ui-badge");
        sctx.setBadge(badge);
        const body = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-workspace");
        const status = WaffleUIKit.statusLine("Grover / Rosa 3D filament PEEC extractor");
        status.setAttribute("aria-live", "polite");
        const footStart = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-foot-start");
        footStart.append(status);
        const footEnd = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-foot-end");
        ui = {tDoc, badge, body, status, footEnd};
        offDoc?.(); offLeave?.();
        offDoc = H.on?.("document", () => {
          const d = board();
          if (d && d.id !== docId) { docId = d.id; seedNets(d); result = null; paint(); }
        }) || null;
        offLeave = WaffleProjectSession.whenLeft(H, () => { result = null; docId = null; });
        paint();
        const footer = tDoc().createDocumentFragment();
        footer.append(footStart, footEnd);
        return {content: body, footer};
      },
      onReuse() {
        const d = board();
        if (d && d.id !== docId) { docId = d.id; seedNets(d); result = null; }
        paint();
      },
      onClose() { offDoc?.(); offDoc = null; offLeave?.(); offLeave = null; isOpen = false; ui = null; }
    });
  }

  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("peec-parasitics", () => open(host));
  }
  WaffleNavCommon.ready(install);
  return Object.freeze({open, install});
})();
