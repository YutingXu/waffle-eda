"use strict";
// EMC Geometric Screening panel (Tools › EMC geometric screening…): runs all 8 quantitative
// geometric EMC checks on PCB copper with click-to-highlight navigation and Messages export.
globalThis.WaffleEMCView = (() => {
  const E = () => WaffleEMC;
  let H = null, isOpen = false, ui = null, owner = null, docId = null, unsubDoc = null, unsubLeave = null;
  const thresholds = {...E().DEFAULTS};
  const view = {filter: "all", selected: null};
  let result = null;

  const CHECK_LABELS = {
    plane_split_crossing: "Plane split crossing",
    switching_loop_area: "Switching loop area",
    return_via_stitching: "Return via stitching",
    decoupling_proximity: "Decoupling proximity",
    board_edge_setback: "Board edge setback",
    parallel_crosstalk: "Parallel crosstalk",
    isolation_barrier: "Isolation barrier",
    stubs_and_islands: "Stubs and islands"
  };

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

  function toMessages(show) {
    const M = WaffleMessages;
    if (!result || !owner?.isCurrent()) return;
    const doc = H.project().documents.find(d => d.id === result.docId), name = doc?.name || "";
    const list = result.res.findings.map(f => ({
      class: f.severity === "error" ? "Error" : f.severity === "warning" ? "Warning" : "Info",
      source: "EMC", document: name, documentId: result.docId,
      objectId: f.itemIds?.[0] || null, point: f.at || null,
      text: f.title + ": " + f.message
    }));
    list.push({class: "Info", source: "EMC", document: name, documentId: result.docId,
      text: "EMC screening: " + WaffleI18n.plural(result.res.summary.total, "finding") + " (score " + result.res.summary.score + "/100)."});
    if (show) M.show(H.messageContext?.(), {title: "EMC screening", group: "EMC", messages: list, focus: true});
    else M.set("EMC", list);
  }

  function runScreen() {
    if (!owner?.isCurrent()) return;
    const doc = board();
    if (!doc) return;
    try {
      H.putMoveBack();
      const res = E().screen(doc, H.defs(), {project: H.project(), thresholds: {...thresholds}});
      result = {docId: doc.id, revision: H.revision(), res};
      view.selected = res.findings[0] || null;
      const s = res.summary;
      setStatus(s.total ? WaffleI18n.plural(s.total, "EMC finding") + " (" + WaffleI18n.plural(s.errors, "error") + ", " + WaffleI18n.plural(s.warnings, "warning") + ")" : "No EMC geometric issues found.",
        s.errors ? "danger" : s.warnings ? "warning" : "success");
      toMessages(false);
      paint();
    } catch (e) {
      setStatus(e.message, "danger");
    }
  }

  function buildControls() {
    const left = el("div", null, "ui-workspace-controls");
    left.append(WaffleUIKit.section("Geometric thresholds", {},
      propRow("Max loop area", numIn(thresholds.maxLoopAreaMm2, v => { thresholds.maxLoopAreaMm2 = v ?? 25; }, {min: "0.1", label: "Max switching loop area (mm²)"}), "mm²"),
      propRow("Max loop L", numIn(thresholds.maxLoopInductanceNH, v => { thresholds.maxLoopInductanceNH = v ?? 15; }, {min: "0.1", label: "Max switching loop inductance (nH)"}), "nH"),
      propRow("Stitch via dist", numIn(thresholds.maxStitchViaDistMm, v => { thresholds.maxStitchViaDistMm = v ?? 3; }, {min: "0.1", label: "Max return via stitching distance (mm)"}), "mm"),
      propRow("Decap distance", numIn(thresholds.maxDecapDistMm, v => { thresholds.maxDecapDistMm = v ?? 5; }, {min: "0.1", label: "Max decoupling capacitor distance (mm)"}), "mm"),
      propRow("Edge setback", numIn(thresholds.edgeSetbackMm, v => { thresholds.edgeSetbackMm = v ?? 1.5; }, {min: "0.1", label: "Board edge setback (mm)"}), "mm"),
      propRow("Parallel run", numIn(thresholds.minParallelLenMm, v => { thresholds.minParallelLenMm = v ?? 5; }, {min: "0.1", label: "Min parallel crosstalk length (mm)"}), "mm"),
      propRow("Coupling gap", numIn(thresholds.maxCouplingGapMm, v => { thresholds.maxCouplingGapMm = v ?? 1; }, {min: "0.05", label: "Max crosstalk gap (mm)"}), "mm"),
      propRow("Isolation gap", numIn(thresholds.minIsolationMm, v => { thresholds.minIsolationMm = v ?? 4; }, {min: "0.1", label: "Minimum primary-secondary isolation (mm)"}), "mm"),
      propRow("Max stub len", numIn(thresholds.maxStubLenMm, v => { thresholds.maxStubLenMm = v ?? 2; }, {min: "0.1", label: "Max dangling stub length (mm)"}), "mm"),
      propRow("Island area", numIn(thresholds.minIslandAreaMm2, v => { thresholds.minIslandAreaMm2 = v ?? 4; }, {min: "0.1", label: "Min floating island area (mm²)"}), "mm²")));
    return left;
  }

  function buildStage(R) {
    const right = el("div", null, "ui-workspace-stage");
    const s = R?.res?.summary;
    const stats = el("div", null, "ui-stat-grid emc-stats");
    stats.append(
      statCell("Score", s ? s.score + "/100" : "—", s ? (s.errors ? "danger" : s.warnings ? "warning" : "success") : ""),
      statCell("Findings", s ? String(s.total) : "—"),
      statCell("Errors", s ? String(s.errors) : "—", s?.errors ? "danger" : ""),
      statCell("Warnings", s ? String(s.warnings) : "—", s?.warnings ? "warning" : ""));
    right.append(stats);

    if (!R) {
      right.append(WaffleUIKit.empty({title: "No EMC screening run yet", centred: true,
        text: "Click Run EMC screening to evaluate all 8 quantitative EMC geometric rules on this board."}));
      return right;
    }

    const filterSel = el("select", null, "ui-compact-field", {"aria-label": "Filter EMC check"});
    const allOpt = el("option", "All checks (" + s.total + ")"); allOpt.value = "all"; if (view.filter === "all") allOpt.selected = true; filterSel.append(allOpt);
    for (const c of E().CHECKS) {
      const o = el("option", (CHECK_LABELS[c] || c) + " (" + (s.byCheck[c] || 0) + ")");
      o.value = c; if (view.filter === c) o.selected = true; filterSel.append(o);
    }
    filterSel.onchange = () => { view.filter = filterSel.value; paint(); };
    const hd = el("div", null, "ui-workspace-stage-hd");
    hd.append(el("span", "EMC findings"), filterSel);
    right.append(hd);

    const rows = R.res.findings.filter(f => view.filter === "all" || f.check === view.filter);
    const rBody = el("div", null, "emc-res-body");
    rBody.append(WaffleUIKit.analysisTable(["Severity", "Check", "Net", "Layer", "Measured", "Limit"], rows, f => {
      const tr = el("tr", null, "ui-tool-row is-" + (f.severity === "error" ? "fail" : f.severity === "warning" ? "warn" : "ok"));
      tr.tabIndex = 0;
      const cells = [WaffleFindings.SEVERITY[f.severity].word, CHECK_LABELS[f.check] || f.check, f.net || "—", f.layer || "—",
        f.measured != null ? f.measured + " " + f.unit : "missing", f.limit + " " + f.unit];
      for (const c of cells) tr.append(el("td", c));
      const go = () => {
        view.selected = f;
        if (f.itemIds?.length) { try { H.select(f.itemIds, f.itemIds[0]); } catch { /* silent: best-effort-cleanup */ } }
        if (f.at) H.centerOn?.(f.at);
        H.invalidate();
        paint();
      };
      tr.onclick = go; tr.onkeydown = e => { if (e.key === "Enter") go(); };
      return tr;
    }, {wrapClass: "ui-tool-table-wrap", tableClass: "ui-tool-table", empty: "No findings match this filter.", emptyClass: "ui-tool-empty", doc: activeDoc()}));
    right.append(rBody);

    if (view.selected) {
      const f = view.selected;
      right.append(el("p", f.title + " — " + f.message + " Fix: " + f.recommendation, "emc-detail"));
    }
    return right;
  }

  function paint() {
    if (!ui) return;
    const doc = board(), R = result && result.docId === doc?.id ? result : null;
    ui.body.replaceChildren();
    ui.footEnd.replaceChildren();
    if (!doc) { ui.body.append(WaffleUIKit.empty({title: "Open a PCB layout"})); return; }
    ui.badge.textContent = R ? (R.res.summary.passed ? "Pass" : WaffleI18n.plural(R.res.summary.total, "finding")) : "8 checks";
    if (R) ui.badge.dataset.tone = R.res.summary.errors ? "danger" : R.res.summary.warnings ? "warning" : "success";
    else delete ui.badge.dataset.tone;
    ui.msgBtn.disabled = !R;
    ui.body.append(buildControls(), buildStage(R));
    const runBtn = btn("Run EMC screening", runScreen, "ui-button", "Run all 8 geometric EMC checks");
    runBtn.dataset.variant = "primary";
    ui.footEnd.append(runBtn);
  }

  function open(host) {
    H = host || H;
    let doc = H.doc();
    if (doc?.kind !== "pcb") {
      const b = Waffle.currentBoard(H.project());
      if (!b) { H.info("Open a board layout for EMC geometric screening."); return null; }
      H.selectDocument(b.id); doc = H.doc();
    }
    if (!isOpen) owner = WaffleProjectSession.command(H, {live: true});
    return WaffleShell.openTool({
      id: "emc", title: "EMC geometric screening", isCurrent: owner.isCurrent, scope: "pcb",
      defaultHost: "float", preferredDockArea: "right", defaultSize: {w: 880, h: 620}, minSize: {w: 320, h: 320},
      rememberPosition: true, tearable: true, className: "ui-split-dialog emc-dialog",
      build(sctx) {
        isOpen = true; docId = doc.id;
        const tDoc = () => sctx.doc();
        const badge = WaffleNavCommon.elementIn(tDoc(), "span", "8 checks", "ui-badge");
        sctx.setBadge(badge);
        const body = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-workspace");
        const msgBtn = WaffleUI.nativeButton("Send to messages", () => toMessages(true), "ui-button", "List EMC findings in messages", {doc: tDoc()});
        const status = WaffleUIKit.statusLine("8 quantitative EMC geometric rules");
        status.setAttribute("aria-live", "polite");
        const footStart = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-foot-start");
        footStart.append(msgBtn, status);
        const footEnd = WaffleNavCommon.elementIn(tDoc(), "div", null, "ui-split-foot-end");
        ui = {tDoc, badge, body, msgBtn, status, footEnd};
        unsubDoc?.();
        unsubDoc = H.on?.("document", () => {
          if (!isOpen || !owner?.isCurrent()) return;
          const d = board();
          if (d && d.id !== docId) { docId = d.id; result = null; view.selected = null; paint(); }
        }) || null;
        unsubLeave?.();
        unsubLeave = WaffleProjectSession.whenLeft(H, () => {
          result = null; view.selected = null; docId = null;
          if (isOpen) paint();
        });
        paint();
        const footer = tDoc().createDocumentFragment();
        footer.append(footStart, footEnd);
        return {content: body, footer};
      },
      onReuse() {
        const d = board();
        if (d && d.id !== docId) { docId = d.id; result = null; view.selected = null; }
        paint();
      },
      onClose() {
        unsubDoc?.(); unsubDoc = null;
        unsubLeave?.(); unsubLeave = null;
        isOpen = false; ui = null;
      }
    });
  }

  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("emc-screen", () => open(host));
  }
  WaffleNavCommon.ready(install);
  return Object.freeze({open, install});
})();
