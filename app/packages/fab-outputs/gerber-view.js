"use strict";
// Standalone Gerber & Excellon CAM Viewer hosted inside WaffleDocViews.
// Supports both project-free Gerber Viewer Mode (full-viewport standalone workspace)
// and project-tab mode alongside an open PCB.
// Reuses WaffleGerberParser (offscreen LPD/LPC + negative-polarity buffer + worker pool + hitInspect),
// WaffleCamera + WaffleCanvasInput + WafflePointerDrag + WaffleUIKit.
globalThis.WaffleGerberViewer = (() => {
  const G = globalThis;
  const ID = "gerber-viewer";
  const P = () => G.WaffleGerberParser;
  const K = () => G.WaffleUIKit;
  const A = () => G.WafflePCBAppearance;
  const MIL_PER_MM = 1000 / 25.4;

  const camAccept = () => P()?.CAM_ACCEPT || ".gbr,.gtl,.gbl,.drl,.zip";
  const DESIGN_DROP_EXT = /\.(?:waffle|wpcb|wsch|wlib|wdraw|wpanel|prjpcb|pcbdoc|schdoc|kicad_pro|kicad_pcb|kicad_sch|kicad_dru|kicad_sym|kicad_mod|sch|brd|lbr|epro|esch|epcb|eprj|json|dxf|emn|idf|emp|idx|xml|net|frp|stackup|rul|schlib|pcblib|intlib|atrlib|dblib|svndblib|xlsx|tsv)$/i;

  function isDesignDropFile(name) {
    const s = String(name || "");
    if (!s || /\.zip$/i.test(s)) return false;
    if (P()?.CAM_EXT_RE?.test(s)) return false;
    if (G.WaffleDrop?.fileMetadata) {
      try {
        const k = G.WaffleDrop.fileMetadata({ name: s }, true).kind;
        if (k === "design" || k === "library") return true;
      } catch {}
    }
    return DESIGN_DROP_EXT.test(s);
  }

  function hasWaffleManifest(bytes) {
    const unzip = G.WaffleImportFormats?.unzip || G.WaffleSexpr?.unzip;
    if (typeof unzip !== "function") return false;
    try {
      const map = unzip(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      for (const name of map.keys()) {
        if (/\.waffle$/i.test(name) && !/__MACOSX/.test(name)) return true;
      }
    } catch {}
    return false;
  }

  function notifyUser(msg, kind = "warn") {
    if (!msg) return;
    G.WaffleNavCommon?.toast?.(msg, { kind });
    G.WaffleNavHost?.info?.(msg);
  }

  const STACK_ORDER = [
    "Mechanical", "Mechanical 1", "Profile", "Other",
    "Bottom paste", "Bottom mask", "Bottom silk", "Bottom",
    "Inner 9", "Inner 8", "Inner 7", "Inner 6", "Inner 5", "Inner 4", "Inner 3", "Inner 2", "Inner 1",
    "Top", "Top mask", "Top paste", "Silk", "Keepout", "Drill drawing", "Drill guide"
  ];
  const stackRank = info => {
    const idx = STACK_ORDER.indexOf(info?.pcbLayer);
    if (idx >= 0) return idx;
    if (info?.group === "Profile") return 1;
    if (info?.group === "Drill") return STACK_ORDER.length - 1;
    return 10;
  };

  const ROLE_LABELS = {
    "Top": "Top Copper",
    "Bottom": "Bottom Copper",
    "Top mask": "Top Solder Mask",
    "Bottom mask": "Bottom Solder Mask",
    "Silk": "Top Silkscreen",
    "Bottom silk": "Bottom Silkscreen",
    "Top paste": "Top Paste",
    "Bottom paste": "Bottom Paste",
    "Keepout": "Keepout",
    "Drill guide": "Plated Drill",
    "Drill drawing": "Non-Plated Drill"
  };

  function roleLabel(entry) {
    if (!entry) return "CAM";
    if (entry.group === "Profile") return "Board Outline";
    if (entry.group === "Drill") return entry.layer === "NonPlated" ? "Non-Plated Drill" : "Plated Drill";
    if (entry.pcbLayer && ROLE_LABELS[entry.pcbLayer]) return ROLE_LABELS[entry.pcbLayer];
    const inr = /^Inner (\d+)$/.exec(entry.pcbLayer || "");
    if (inr) return "Inner Copper " + inr[1];
    return entry.pcbLayer || entry.layer || "CAM";
  }

  function tokenColor(prop, el) {
    const node = el || G.document?.documentElement;
    if (!node || typeof getComputedStyle !== "function") return "";
    return getComputedStyle(node).getPropertyValue(prop).trim();
  }

  function layerColor(info, index = 0) {
    const ap = A();
    if (ap?.color && info?.pcbLayer) {
      const c = ap.color(info.pcbLayer);
      if (c) return c;
    }
    const fallbacks = ["--accent", "--ok-ink", "--warning", "--danger", "--info", "--insight"];
    const v = tokenColor(fallbacks[index % fallbacks.length]);
    if (v) return v;
    return "currentColor";
  }

  function formatCoord(mm, unit = "mm", decMm = 3) {
    if (unit === "mil") return (mm * MIL_PER_MM).toFixed(Math.max(1, decMm - 2));
    return mm.toFixed(decMm);
  }

  function formatLen(mm, unit = "mm", decMm = 3) {
    return formatCoord(mm, unit, decMm) + " " + unit;
  }

  function formatSize(box, unit = "mm") {
    if (!box) return "Empty";
    const w = Math.max(0, box[2] - box[0]), h = Math.max(0, box[3] - box[1]);
    const dec = unit === "mil" ? 1 : 2;
    const vw = unit === "mil" ? w * MIL_PER_MM : w;
    const vh = unit === "mil" ? h * MIL_PER_MM : h;
    return vw.toFixed(dec) + " × " + vh.toFixed(dec) + " " + unit;
  }

  function layerBox(entry) { return entry?.bbox || entry?.contentBox || entry?.parsed?.contentBox || null; }

  function formatDetail(entry, unit = "mm") {
    const b = formatSize(layerBox(entry), unit);
    if (entry.kind === "excellon") {
      const hits = entry.parsed?.hits?.length || 0;
      const slots = entry.parsed?.slots?.length || 0;
      return `${hits} hole${hits === 1 ? "" : "s"}${slots ? `, ${slots} slot${slots === 1 ? "" : "s"}` : ""} · ${b}`;
    }
    const f = entry.parsed?.flashCount || 0, d = entry.parsed?.drawCount || 0, r = entry.parsed?.regionCount || 0;
    return `${f} flashes, ${d} draws, ${r} regions · ${b}`;
  }

  function hasOpenPcb(projectOpt, docOpt) {
    if (docOpt?.kind === "pcb") return true;
    const host = G.WaffleNavHost;
    if (host?.isStarter?.() && !projectOpt) return false;
    const proj = projectOpt || host?.project?.();
    const activeDoc = host?.doc?.();
    if (activeDoc?.kind === "pcb") return true;
    return !!proj?.documents?.some?.(d => d.kind === "pcb");
  }

  function syncStandaloneChrome() {
    const body = G.document?.body;
    if (!body) return;
    const dv = G.WaffleDocViews;
    const viewerStandalone = !!(dv?.isShown?.(ID) && instance?.state?.()?.standalone);
    const diffStandalone = !!(dv?.isShown?.("gerber-diff") && G.WaffleGerberDiff?.current?.()?.state?.()?.standalone);
    body.classList.toggle("gerber-viewer-mode", viewerStandalone || diffStandalone);
  }

  let instance = null;
  let suppressStartReturn = false;

  function mount(hostEl, initialOpts = {}) {
    const doc = G.document, kit = K(), parser = P();
    const root = kit.el("div", "gv-root");
    root.tabIndex = -1;

    const standalone = initialOpts.standalone === true
      || (initialOpts.standalone !== false && !initialOpts.project && !initialOpts.doc && G.WaffleNavHost?.isStarter?.() === true);

    const state = {
      layers: [],
      selectedId: null,
      mode: "inspect", // "inspect" | "measure"
      unit: initialOpts.unit === "mil" ? "mil" : "mm",
      flipped: !!initialOpts.flipped,
      standalone,
      inspected: null,
      hovered: null,
      hoverPt: null,
      measureStart: null,
      measureEnd: null,
      measuring: false,
      loadGen: 0,
      lastLoadedCount: 0,
      needsFit: false,
      sidebarW: 280,
      sourceLabel: "",
      project: initialOpts.project || (!standalone ? G.WaffleNavHost?.project?.() : null) || null,
      pcbDoc: initialOpts.doc || (!standalone && G.WaffleNavHost?.doc?.()?.kind === "pcb" ? G.WaffleNavHost.doc() : null),
      defs: initialOpts.defs || (!standalone ? G.WaffleNavHost?.defs?.() : null) || null,
      disposed: false,
      raf: 0,
      hoverTimer: 0
    };

    const offCanvas = doc.createElement("canvas");
    const offCtx = offCanvas.getContext("2d");

    // Hidden native file input triggered by toolbar Open Files button.
    const fileInput = kit.el("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.accept = camAccept();

    const stage = kit.el("div", "gv-stage");
    const canvas = kit.el("canvas", "gv-canvas");
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "Gerber CAM canvas");

    const coordsEl = kit.el("span", "gv-readout gv-coords", "X 0.000 mm · Y 0.000 mm");
    const measureEl = kit.el("span", "gv-readout gv-measure-readout");
    measureEl.hidden = true;
    const hoverEl = kit.el("span", "gv-readout gv-hover-readout");
    hoverEl.hidden = true;
    const hud = kit.el("div", "gv-hud");
    hud.append(measureEl, hoverEl, coordsEl);

    const emptyStage = kit.el("div", "gv-stage-empty");
    const emptyOpenBtn = kit.button(
      standalone ? "Open Fabrication Files…" : "Open CAM Files…",
      { variant: "primary", run: () => fileInput.click() }
    );
    const emptyLoadPcbBtn = kit.button("Load Open PCB", { run: () => void loadFromPCB() });
    const emptyDiffBtn = kit.button("Compare Revisions…", { run: () => void openInDiff() });
    const emptyStageCard = kit.empty({
      title: standalone ? "Gerber Viewer" : "Open Gerber or Excellon files",
      text: standalone
        ? "Drop Gerber, Excellon drill files, or a fabrication .zip archive anywhere here to inspect layers without a project."
        : "Drop CAM files or a .zip archive anywhere here, or load fabrication outputs from the open PCB.",
      actions: [emptyOpenBtn, emptyLoadPcbBtn, emptyDiffBtn]
    });
    emptyStage.append(emptyStageCard);
    stage.append(canvas, hud, emptyStage, fileInput);

    // View controller (Y-up CAM, supports horizontal mirror/flip)
    const view = parser.createCamView(canvas, { onChange: scheduleDraw, flipped: state.flipped });
    const camGpu = G.WaffleCanvasGPU?.createCamSurface?.(canvas, { alpha: false, onChange: scheduleDraw }) || null;

    // Toolbar
    let btnOpenFiles, btnInspect, btnMeasure, btnLoadPcb, btnOverlay, btnDiff, btnExit, btnFit, btnShowAll, btnHideAll, btnClear;
    let sideSeg, unitSeg, polaritySeg;

    const syncSeg = (seg, values, activeValue) => {
      if (!seg) return;
      [...seg.children].forEach((b, i) => {
        b.setAttribute("aria-pressed", String(values[i] === activeValue));
      });
    };

    const setMode = m => {
      state.mode = m;
      if (btnInspect) btnInspect.setAttribute("aria-pressed", String(m === "inspect"));
      if (btnMeasure) btnMeasure.setAttribute("aria-pressed", String(m === "measure"));
      if (m !== "measure") {
        state.measuring = false;
        state.measureStart = null;
        state.measureEnd = null;
        updateMeasureHud();
      } else {
        state.hovered = null;
        updateHoverHud();
      }
      scheduleDraw();
    };

    const setFlipped = on => {
      const next = !!on;
      if (state.flipped === next) return;
      state.flipped = next;
      view.setFlipped(next);
      syncSeg(sideSeg, ["top", "bottom"], next ? "bottom" : "top");
      updateCoordsHud();
      scheduleDraw();
    };

    const setUnit = u => {
      const next = u === "mil" ? "mil" : "mm";
      if (state.unit === next) return;
      state.unit = next;
      syncSeg(unitSeg, ["mm", "mil"], next);
      renderSidebar();
      renderInspector();
      updateMeasureHud();
      updateHoverHud();
      updateCoordsHud();
    };

    const setLayerPolarity = (layerId, negative) => {
      const l = state.layers.find(x => x.id === layerId);
      if (!l) return;
      l.negative = !!negative;
      renderSidebar();
      scheduleDraw();
    };

    const setLayerVisible = (layerId, visible) => {
      const l = state.layers.find(x => x.id === layerId);
      if (!l) return;
      l.visible = !!visible;
      renderSidebar();
      scheduleDraw();
    };

    const setLayerColor = (layerId, color) => {
      const l = state.layers.find(x => x.id === layerId);
      if (!l || !color) return;
      l.color = color;
      renderSidebar();
      scheduleDraw();
    };

    btnInspect = kit.iconButton("select", "Inspect objects (click or hover pad, trace, or drill hole)", {
      pressed: true, run: () => setMode("inspect")
    });
    btnMeasure = kit.iconButton("measure", "Measure distance (M)", {
      pressed: false, run: () => setMode(state.mode === "measure" ? "inspect" : "measure")
    });
    btnFit = kit.iconButton("fit", "Fit board in view (F)", { run: () => fitAll() });
    sideSeg = kit.segmented([["top", "Top"], ["bottom", "Bottom"]], {
      value: state.flipped ? "bottom" : "top",
      size: "sm",
      label: "Board viewing side",
      onChange: side => setFlipped(side === "bottom")
    });
    unitSeg = kit.segmented([["mm", "mm"], ["mil", "mil"]], {
      value: state.unit,
      size: "sm",
      label: "Display units",
      onChange: u => setUnit(u)
    });
    btnLoadPcb = kit.button("Load Open PCB", { size: "sm", run: () => void loadFromPCB() });
    btnOverlay = kit.button("Overlay on PCB", { size: "sm", run: () => void sendToOverlay() });
    btnDiff = kit.button("Visual Diff…", { size: "sm", run: () => void openInDiff() });
    btnExit = kit.button("Close Viewer", { variant: "quiet", size: "sm", run: () => close() });

    btnOpenFiles = kit.button("Open Files…", { variant: "primary", size: "sm", run: () => fileInput.click() });
    const toolbar = kit.toolbar([
      btnOpenFiles,
      btnLoadPcb,
      "|",
      btnInspect, btnMeasure, btnFit,
      "|",
      sideSeg, unitSeg,
      "->",
      btnOverlay, btnDiff, btnExit
    ], { label: "Gerber viewer tools", wrap: true });
    toolbar.classList.add("gv-head");

    // Sidebar: Layers, active opacity & polarity, inspected details
    const side = kit.el("aside", "gv-side");
    const layerList = kit.list([], { label: "CAM layers" });
    layerList.classList.add("gv-layer-list");

    btnShowAll = kit.button("All", { variant: "quiet", size: "sm", run: () => setAllVisible(true) });
    btnHideAll = kit.button("None", { variant: "quiet", size: "sm", run: () => setAllVisible(false) });
    btnClear = kit.button("Clear", { variant: "quiet", size: "sm", run: () => clearLayers() });

    const layersSection = kit.section("CAM Layers", {
      actions: [btnShowAll, btnHideAll, btnClear]
    }, layerList);

    const opacitySlider = kit.slider({ value: 85, min: 10, max: 100, label: "Active layer opacity" });
    opacitySlider.oninput = () => {
      const l = activeLayer();
      if (!l) return;
      l.opacity = Math.max(0.1, Math.min(1, Number(opacitySlider.value) / 100));
      scheduleDraw();
    };
    const opacityRow = kit.propRow("Opacity", opacitySlider);

    polaritySeg = kit.segmented([["pos", "Positive"], ["neg", "Negative"]], {
      value: "pos",
      size: "sm",
      label: "Active layer polarity",
      onChange: v => {
        const l = activeLayer();
        if (l) setLayerPolarity(l.id, v === "neg");
      }
    });
    const polarityRow = kit.propRow("Polarity", polaritySeg);

    const inspectBody = kit.el("div");
    const inspectSection = kit.section("Inspected Object", { quiet: true }, inspectBody);
    const sideFoot = kit.el("div", "gv-side-foot");
    sideFoot.append(opacityRow, polarityRow, inspectSection);

    side.append(layersSection, sideFoot);

    const split = kit.el("div", "ui-split gv-split");
    const splitter = kit.splitter({
      label: "Resize CAM layer list",
      onResize: dx => {
        state.sidebarW = Math.max(200, Math.min(480, state.sidebarW + dx));
        split.style.setProperty("--ui-split-list", state.sidebarW + "px");
      }
    });
    split.append(side, splitter, stage);
    root.append(toolbar, split);
    hostEl.replaceChildren(root);

    function activeLayer() {
      return state.layers.find(l => l.id === state.selectedId) || state.layers[0] || null;
    }

    function orderedLayers() {
      return state.flipped ? [...state.layers].reverse() : state.layers;
    }

    function allBox() {
      const visibleBoxes = state.layers.filter(l => l.visible).map(l => layerBox(l.entry)).filter(Boolean);
      const boxes = visibleBoxes.length ? visibleBoxes : state.layers.map(l => layerBox(l.entry)).filter(Boolean);
      if (!boxes.length) return null;
      return [
        Math.min(...boxes.map(b => b[0])),
        Math.min(...boxes.map(b => b[1])),
        Math.max(...boxes.map(b => b[2])),
        Math.max(...boxes.map(b => b[3]))
      ];
    }

    function negativeBoundsFor(layer) {
      const profile = state.layers.find(l => l.entry?.group === "Profile" && layerBox(l.entry));
      const base = profile ? layerBox(profile.entry) : allBox();
      const lb = layerBox(layer?.entry);
      const boxes = [base, lb].filter(Boolean);
      if (!boxes.length) return null;
      const pad = profile ? 0 : 0.5;
      return [
        Math.min(...boxes.map(b => b[0])) - pad,
        Math.min(...boxes.map(b => b[1])) - pad,
        Math.max(...boxes.map(b => b[2])) + pad,
        Math.max(...boxes.map(b => b[3])) + pad
      ];
    }

    function fitAll() {
      const b = allBox();
      if (!b) return;
      state.needsFit = !(canvas.clientWidth > 0 && canvas.clientHeight > 0);
      view.fit(b, 0.14);
      scheduleDraw();
    }

    function setAllVisible(on) {
      for (const l of state.layers) l.visible = !!on;
      renderSidebar();
      scheduleDraw();
    }

    function clearLayers() {
      state.loadGen++;
      state.lastLoadedCount = 0;
      state.layers = [];
      state.selectedId = null;
      state.inspected = null;
      state.hovered = null;
      state.measuring = false;
      state.measureStart = null;
      state.measureEnd = null;
      renderSidebar();
      renderInspector();
      updateMeasureHud();
      updateHoverHud();
      scheduleDraw();
    }

    function syncToolbar() {
      const has = state.layers.length > 0;
      const pcbAvailable = hasOpenPcb(state.project, state.pcbDoc);
      emptyStage.hidden = has;
      if (btnOpenFiles) {
        if (has) btnOpenFiles.dataset.variant = "primary";
        else delete btnOpenFiles.dataset.variant;
      }
      btnLoadPcb.hidden = !pcbAvailable;
      emptyLoadPcbBtn.hidden = !pcbAvailable;
      emptyDiffBtn.hidden = !state.standalone;
      btnOverlay.hidden = !pcbAvailable;
      btnOverlay.disabled = !has || !pcbAvailable;
      btnDiff.disabled = !has && !state.standalone;
      btnExit.hidden = !state.standalone;
      btnFit.disabled = !has;
      btnShowAll.disabled = !has;
      btnHideAll.disabled = !has;
      btnClear.disabled = !has;
      const l = activeLayer();
      opacitySlider.disabled = !l;
      for (const b of polaritySeg.children) b.disabled = !l;
      syncSeg(polaritySeg, ["pos", "neg"], l?.negative ? "neg" : "pos");
    }

    function renderSidebar() {
      const prevActive = doc.activeElement;
      const prevRow = prevActive && layerList.contains(prevActive) ? prevActive.closest?.("[data-row-id]") : null;
      const prevRowId = prevRow?.dataset?.rowId || null;
      const prevSubControl = prevRow && prevActive !== prevRow
        ? (prevActive.matches?.('input[type="checkbox"]') ? 'input[type="checkbox"]'
          : prevActive.matches?.('input[type="color"]') ? 'input[type="color"]' : null)
        : null;

      layerList.replaceChildren();
      const l = activeLayer();
      if (l) opacitySlider.value = String(Math.round(l.opacity * 100));
      if (!state.layers.length) {
        layerList.append(kit.empty({ text: "No layers loaded." }));
        syncToolbar();
        return;
      }
      const focusTargetId = l?.id || state.layers[0]?.id || null;
      for (const item of state.layers) {
        const sw = kit.el("span", "gv-swatch");
        sw.style.setProperty("--swatch", item.color);

        const visLabel = kit.checkbox("", { checked: item.visible });
        const visInput = visLabel.querySelector("input");
        visInput.setAttribute("aria-label", "Toggle " + item.name);
        visLabel.addEventListener("click", e => e.stopPropagation());
        visInput.addEventListener("change", () => {
          item.visible = visInput.checked;
          scheduleDraw();
        });

        const well = kit.colorWell({ value: item.color, label: item.name + " color" });
        well.addEventListener("click", e => e.stopPropagation());
        well.addEventListener("input", () => {
          item.color = well.value;
          sw.style.setProperty("--swatch", item.color);
          scheduleDraw();
        });

        const tools = kit.el("span", "gv-row-tools");
        tools.append(well, visLabel);

        const badgeText = item.negative
          ? "Neg"
          : (item.entry.kind === "excellon" ? "Drill" : (item.entry.group || "CAM"));
        const hasWarnings = !!item.entry.warnings?.length;
        const badgeTone = hasWarnings ? "warning" : item.negative ? "info" : undefined;
        const badge = kit.badge(badgeText, badgeTone);
        if (hasWarnings) badge.title = item.entry.warnings.join("\n");
        const row = kit.row({
          title: item.name,
          detail: roleLabel(item.entry) + " · " + formatDetail(item.entry, state.unit),
          icon: sw,
          meta: badge,
          selected: item.id === state.selectedId,
          actions: [tools],
          reveal: false
        });
        row.dataset.rowId = item.id;
        row.tabIndex = item.id === focusTargetId ? 0 : -1;
        row.addEventListener("click", e => {
          if (e.target.closest(".gv-row-tools")) return;
          state.selectedId = item.id;
          renderSidebar();
          scheduleDraw();
        });
        layerList.append(row);
      }
      if (prevRowId) {
        const rows = [...layerList.querySelectorAll(":scope > .ui-row[data-row-id]")];
        const match = rows.find(r => r.dataset.rowId === prevRowId) || rows.find(r => r.tabIndex === 0) || rows[0];
        if (match) {
          for (const r of rows) r.tabIndex = r === match ? 0 : -1;
          const target = (prevSubControl && match.querySelector(prevSubControl)) || match;
          target.focus({ preventScroll: true });
        }
      }
      syncToolbar();
    }

    layerList.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target !== e.currentTarget && e.target.closest?.("input,button,select,textarea")) return;
      const rows = [...layerList.querySelectorAll(":scope > .ui-row[data-row-id]")];
      if (!rows.length) return;
      const currentRow = e.target.closest?.(".ui-row[data-row-id]");
      const idx = rows.indexOf(currentRow);
      if (idx < 0) return;
      let nextIdx = -1;
      if (e.key === "ArrowDown") nextIdx = Math.min(rows.length - 1, idx + 1);
      else if (e.key === "ArrowUp") nextIdx = Math.max(0, idx - 1);
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = rows.length - 1;
      else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        const id = currentRow.dataset.rowId;
        if (id && id !== state.selectedId) {
          state.selectedId = id;
          renderSidebar();
          scheduleDraw();
        }
        return;
      } else return;
      e.preventDefault();
      e.stopPropagation();
      rows.forEach((r, i) => { r.tabIndex = i === nextIdx ? 0 : -1; });
      rows[nextIdx].focus({ preventScroll: true });
    });

    function renderInspector() {
      inspectBody.replaceChildren();
      const hit = state.inspected;
      if (!hit) {
        inspectBody.append(kit.empty({
          text: "Click any pad, trace, region, or drill hit to inspect its aperture, drill tool, and X2 attributes."
        }));
        return;
      }
      const u = state.unit;
      const rows = [
        kit.propRow("Type", hit.kind),
        kit.propRow("Layer", hit.layer || "—"),
        kit.propRow("Center", `${formatCoord(hit.x, u, 4)}, ${formatCoord(hit.y, u, 4)} ${u}`)
      ];
      if (hit.polarity) rows.push(kit.propRow("Polarity", hit.polarity));
      if (hit.aperture) rows.push(kit.propRow("Aperture", hit.aperture, { clip: true }));
      if (hit.aperFunction) rows.push(kit.propRow("Function", hit.aperFunction, { clip: true }));
      if (hit.tool) rows.push(kit.propRow("Drill Tool", hit.tool));
      if (hit.diameter != null) rows.push(kit.propRow("Diameter", formatLen(hit.diameter, u, 4)));
      if (hit.width != null) rows.push(kit.propRow("Width", formatLen(hit.width, u, 4)));
      if (hit.length != null) rows.push(kit.propRow("Length", formatLen(hit.length, u, 4)));
      if (hit.plated != null) rows.push(kit.propRow("Plating", hit.plated ? "Plated (PTH)" : "Non-plated (NPTH)"));
      if (hit.net) rows.push(kit.propRow("Net (.N)", hit.net, { clip: true }));
      if (hit.component) rows.push(kit.propRow("Part (.C)", hit.component, { clip: true }));
      if (hit.pin) rows.push(kit.propRow("Pin (.P)", hit.pin, { clip: true }));
      inspectBody.append(...rows);
    }

    function updateCoordsHud() {
      const c = view.camera();
      const pt = state.hoverPt;
      const sideTag = state.flipped ? " · Bottom" : "";
      coordsEl.textContent = pt
        ? `X ${formatCoord(pt[0], state.unit, 3)} ${state.unit} · Y ${formatCoord(pt[1], state.unit, 3)} ${state.unit} · ${c.scale.toFixed(1)} px/mm${sideTag}`
        : `${c.scale.toFixed(1)} px/mm${sideTag}`;
    }

    function updateMeasureHud() {
      if (!state.measureStart || !state.measureEnd) {
        measureEl.hidden = true;
        return;
      }
      const dx = state.measureEnd[0] - state.measureStart[0];
      const dy = state.measureEnd[1] - state.measureStart[1];
      const dist = Math.hypot(dx, dy);
      const deg = (Math.atan2(dy, dx) * 180 / Math.PI).toFixed(1);
      const u = state.unit;
      measureEl.textContent = `Dist ${formatLen(dist, u, 3)} · ΔX ${formatCoord(dx, u, 3)} · ΔY ${formatCoord(dy, u, 3)} · ${deg}°`;
      measureEl.hidden = false;
    }

    function updateHoverHud() {
      const h = state.hovered;
      if (!h || state.mode !== "inspect") {
        hoverEl.hidden = true;
        return;
      }
      const parts = [h.kind];
      if (h.aperture) parts.push(h.aperture);
      else if (h.tool) parts.push(h.tool);
      else if (h.diameter != null) parts.push("Ø" + formatLen(h.diameter, state.unit, 3));
      else if (h.width != null) parts.push("W " + formatLen(h.width, state.unit, 3));
      if (h.net) parts.push(h.net);
      if (h.component) parts.push(h.component);
      hoverEl.textContent = parts.join(" · ");
      hoverEl.hidden = false;
    }

    function hitTestAt(worldPt) {
      const tol = Math.max(0.02, 8 / Math.max(0.5, view.scale()));
      const active = activeLayer();
      const ordered = [...orderedLayers()].reverse().filter(l => l.visible);
      if (active?.visible) {
        const i = ordered.indexOf(active);
        if (i >= 0) ordered.splice(i, 1);
        ordered.unshift(active);
      }
      for (const l of ordered) {
        const h = parser.hitInspect(l.entry, worldPt, tol);
        if (h) return { hit: h, layer: l };
      }
      return { hit: null, layer: null };
    }

    function inspectAt(worldPt) {
      const { hit, layer: hitLayer } = hitTestAt(worldPt);
      state.inspected = hit;
      if (hitLayer && hitLayer.id !== state.selectedId) {
        state.selectedId = hitLayer.id;
        renderSidebar();
      }
      renderInspector();
      scheduleDraw();
      return hit;
    }

    function hoverAt(worldPt) {
      const { hit } = hitTestAt(worldPt);
      const prev = state.hovered;
      state.hovered = hit;
      updateHoverHud();
      if (prev?.box !== hit?.box) scheduleDraw();
      return hit;
    }

    function resizeCanvas() {
      const MAX_BACKING = 4096;
      const cw = Math.max(1, Math.round(canvas.clientWidth || stage.clientWidth || 800));
      const ch = Math.max(1, Math.round(canvas.clientHeight || stage.clientHeight || 600));
      const dpr = Math.min(G.devicePixelRatio || 1, MAX_BACKING / Math.max(cw, ch));
      const bw = Math.max(1, Math.round(cw * dpr)), bh = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      if (offCanvas.width !== bw || offCanvas.height !== bh) {
        offCanvas.width = bw;
        offCanvas.height = bh;
      }
      return { cw, ch, bw, bh, dpr };
    }

    function scheduleDraw() {
      if (state.disposed || state.raf) return;
      state.raf = G.requestAnimationFrame(() => {
        state.raf = 0;
        if (!state.disposed) draw();
      });
    }

    function draw() {
      const ctx = canvas.getContext("2d");
      if (!ctx || !offCtx) return;
      const { bw, bh, dpr } = resizeCanvas();
      const mat = view.matrix(dpr);
      const viewport = parser.camViewportFor(bw, bh, mat);
      const bg = tokenColor("--canvas-bg", stage) || "#000000";
      const paintLayers = orderedLayers();
      const gpuLayers = paintLayers.map(layer => ({
        visible: layer.visible,
        shapes: layer.entry.shapes,
        color: layer.color,
        opacity: layer.opacity,
        negative: layer.negative,
        bounds: layer.negative ? negativeBoundsFor(layer) : null
      }));
      const gpuDrawn = !!camGpu?.render?.(gpuLayers, { ...view.camera(), dpr }, { bg });

      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (gpuDrawn) {
        ctx.clearRect(0, 0, bw, bh);
      } else {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, bw, bh);
      }

      // Subtle origin axes
      ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
      const px = 1 / Math.max(0.1, Math.hypot(mat.a, mat.b));
      ctx.strokeStyle = tokenColor("--line", stage) || "#474747";
      ctx.lineWidth = px;
      ctx.beginPath();
      if (viewport) {
        ctx.moveTo(viewport[0], 0); ctx.lineTo(viewport[2], 0);
        ctx.moveTo(0, viewport[1]); ctx.lineTo(0, viewport[3]);
      }
      ctx.stroke();

      if (!gpuDrawn) {
        // Composite each visible CAM layer with accurate LPD/LPC and negative-film polarity offscreen before tinting.
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        for (const layer of paintLayers) {
          if (!layer.visible) continue;
          const negBounds = layer.negative ? negativeBoundsFor(layer) : null;
          if (!layer.entry.shapes?.length && !layer.negative) continue;
          const drawn = parser.paintLayerBuffer(offCtx, bw, bh, mat, layer.entry.shapes, {
            viewport,
            color: layer.color,
            negative: layer.negative,
            bounds: negBounds
          });
          if (!drawn) continue;
          ctx.save();
          ctx.globalAlpha = layer.opacity;
          ctx.drawImage(offCanvas, 0, 0);
          ctx.restore();
        }
      }

      // Subtle highlight for hovered feature
      if (state.hovered?.box && state.hovered.box !== state.inspected?.box) {
        const b = state.hovered.box;
        ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
        ctx.strokeStyle = tokenColor("--accent-text", stage) || "#89c4ff";
        ctx.lineWidth = 1.25 * px;
        ctx.setLineDash([4 * px, 3 * px]);
        ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
        ctx.setLineDash([]);
      }

      // Highlight inspected object box
      if (state.inspected?.box) {
        const b = state.inspected.box;
        ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
        ctx.strokeStyle = tokenColor("--accent", stage) || "#0a84ff";
        ctx.lineWidth = 2 * px;
        ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      }

      // Measure overlay
      if (state.measureStart && state.measureEnd) {
        const a = state.measureStart, b = state.measureEnd;
        ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
        ctx.strokeStyle = tokenColor("--accent-text", stage) || "#89c4ff";
        ctx.lineWidth = 1.75 * px;
        ctx.setLineDash([6 * px, 4 * px]);
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = tokenColor("--accent", stage) || "#0a84ff";
        for (const p of [a, b]) {
          ctx.beginPath();
          ctx.arc(p[0], p[1], 3.5 * px, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();

      updateCoordsHud();
    }

    // Load parsed CAM entries cleanly into state.
    function setEntries(entries, { source = "", append = false } = {}) {
      const baseIndex = append ? state.layers.length : 0;
      const mapped = entries.map((entry, idx) => ({
        id: "cam-" + (baseIndex + idx) + "-" + entry.name,
        name: String(entry.name || "layer").split("/").pop(),
        entry,
        color: layerColor(entry, baseIndex + idx),
        opacity: entry.group === "Soldermask" ? 0.55 : 0.85,
        negative: entry.polarity === "Negative",
        visible: true
      }));
      const combined = append ? [...state.layers, ...mapped] : mapped;
      combined.sort((a, b) => stackRank(a.entry) - stackRank(b.entry) || a.name.localeCompare(b.name));
      state.layers = combined;
      if (!state.selectedId || !combined.some(l => l.id === state.selectedId)) {
        state.selectedId = combined[0]?.id || null;
      }
      state.inspected = null;
      state.hovered = null;
      if (source) state.sourceLabel = source;
      renderSidebar();
      renderInspector();
      updateHoverHud();
      fitAll();
    }

    async function loadRawFiles(items, opts = {}) {
      if (!items?.length) {
        if (opts.gen == null || opts.gen === state.loadGen) state.lastLoadedCount = 0;
        return [];
      }
      const gen = opts.gen ?? ++state.loadGen;
      if (state.disposed || gen !== state.loadGen) return [];
      const toParse = [];
      const errors = [];
      let emptyArchives = 0;
      for (const item of items) {
        if (!item) continue;
        const name = item.name || "layer.gbr";
        const data = item.data ?? item.content ?? item.text ?? item;
        if (/\.zip$/i.test(name)) {
          await G.WaffleLazy?.need?.("WaffleImportFormats");
          if (state.disposed || gen !== state.loadGen) return [];
          const buf = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(0);
          try {
            const zfiles = parser.extractArchive(buf);
            if (!zfiles.length) emptyArchives++;
            for (const zf of zfiles) toParse.push(zf);
          } catch (err) {
            errors.push(`Couldn’t read archive ${name}: ${err?.message || err}`);
          }
        } else if (item.parsed && Array.isArray(item.shapes)) {
          toParse.push({ preParsed: item });
        } else if (opts.filterNonCam && !parser.isCamContent(name, data)) {
          continue;
        } else {
          toParse.push({ name, data });
        }
      }
      const parsed = [];
      const results = await Promise.all(toParse.map(async item => {
        if (item.preParsed) return { ok: true, entry: item.preParsed };
        try {
          const entry = await parser.parseFileAsync(item.name, item.data);
          return { ok: true, entry };
        } catch (err) {
          return { ok: false, name: item.name, error: err?.message || String(err) };
        }
      }));
      if (state.disposed || gen !== state.loadGen) return [];
      for (const r of results) {
        if (r.ok && r.entry) parsed.push(r.entry);
        else if (!r.ok) errors.push(`Couldn’t parse ${r.name}: ${r.error}`);
      }
      state.lastLoadedCount = parsed.length;
      if (parsed.length) {
        setEntries(parsed, { source: opts.source || (parsed.length + " files"), append: !!opts.append });
        if (errors.length) notifyUser(errors[0], "warn");
      } else if (errors.length) {
        notifyUser(errors[0], "error");
      } else if (emptyArchives > 0) {
        notifyUser("No Gerber or Excellon CAM files found in the archive.", "warn");
      } else if (opts.filterNonCam) {
        notifyUser("No Gerber or Excellon CAM files found in the dropped files.", "warn");
      }
      return parsed;
    }

    async function loadFileList(fileList, append = false, opts = {}) {
      const list = [...(fileList || [])];
      if (!list.length) return;
      if (opts.routeDesigns) {
        const hasCam = list.some(f => parser.CAM_EXT_RE?.test(f?.name || ""));
        const hasDesign = list.some(f => isDesignDropFile(f?.name));
        if (hasDesign && !hasCam) {
          void G.WaffleNavHost?.openFiles?.(list, { drop: true });
          return;
        }
      }
      const gen = ++state.loadGen;
      let loaded;
      try {
        loaded = await Promise.all(list.map(async file => ({
          name: file.name,
          data: new Uint8Array(await file.arrayBuffer())
        })));
      } catch (err) {
        if (!state.disposed && gen === state.loadGen) notifyUser(`Couldn’t read dropped files: ${err?.message || err}`, "error");
        return;
      }
      if (state.disposed || gen !== state.loadGen) return;
      if (opts.routeDesigns && loaded.length === 1 && /\.zip$/i.test(loaded[0].name)) {
        await G.WaffleLazy?.need?.("WaffleImportFormats");
        if (state.disposed || gen !== state.loadGen) return;
        if (hasWaffleManifest(loaded[0].data)) {
          let hasCamInZip = false;
          try { hasCamInZip = parser.extractArchive(loaded[0].data).length > 0; } catch {}
          if (!hasCamInZip) {
            void G.WaffleNavHost?.openFiles?.(list, { drop: true });
            return;
          }
        }
      }
      await loadRawFiles(loaded, { source: list.map(f => f.name).join(", "), append, filterNonCam: true, gen });
    }

    async function loadFromPCB(opts = {}) {
      const gen = ++state.loadGen;
      const fab = G.WaffleFabOutputs || await G.WaffleLazy?.need?.("WaffleFabOutputs");
      if (state.disposed || gen !== state.loadGen) return [];
      const host = G.WaffleNavHost;
      if (!opts.project && !opts.doc && host?.isStarter?.()) {
        host?.info?.("Open a PCB document first to inspect generated fabrication outputs.");
        return [];
      }
      const project = opts.project || host?.project?.() || state.project;
      const hostDoc = host?.doc?.()?.kind === "pcb" ? host.doc() : null;
      const doc = opts.doc || (hostDoc && (!project?.documents || project.documents.includes(hostDoc)) ? hostDoc : null)
        || (state.pcbDoc && project?.documents?.includes(state.pcbDoc) ? state.pcbDoc : null)
        || project?.documents?.find?.(d => d.kind === "pcb");
      if (!project || !doc) {
        G.WaffleNavHost?.info?.("Open a PCB document first to inspect generated fabrication outputs.");
        return [];
      }
      state.project = project;
      state.pcbDoc = doc;
      const pkg = fab.build(project, doc, opts.fabOptions);
      const camFiles = (pkg?.files || []).filter(f => parser.isCamFilename(f.name) && typeof f.content === "string");
      return loadRawFiles(camFiles.map(f => ({ name: f.name, data: f.content })), { source: doc.name + " (PCB Outputs)", gen });
    }

    async function sendToOverlay() {
      if (!hasOpenPcb(state.project, state.pcbDoc)) return;
      const ov = await G.WaffleLazy?.need?.("WaffleGerberOverlay");
      ov?.open?.({
        entries: state.layers.map(l => ({ name: l.name, entry: l.entry, color: l.color, opacity: l.opacity, visible: l.visible })),
        project: state.project,
        doc: state.pcbDoc
      });
      G.WaffleDocViews?.showCanvas?.();
    }

    async function openInDiff() {
      const diff = await G.WaffleLazy?.need?.("WaffleGerberDiff");
      const pcbAvailable = hasOpenPcb(state.project, state.pcbDoc);
      if (state.standalone || !pcbAvailable) {
        await diff?.open?.({
          beforeEntries: state.layers.map(l => l.entry),
          beforeLabel: state.sourceLabel || "Revision A",
          vsPcb: false,
          standalone: state.standalone
        });
      } else {
        await diff?.open?.({
          afterEntries: state.layers.map(l => l.entry),
          afterLabel: state.sourceLabel || "Loaded CAM",
          project: state.project,
          doc: state.pcbDoc
        });
      }
    }

    // Pointer, Wheel, Drag-and-Drop, and WaffleCanvasInput registration
    fileInput.addEventListener("change", () => {
      if (fileInput.files?.length) void loadFileList(fileInput.files);
      fileInput.value = "";
    });

    const releaseCanvasInput = G.WaffleCanvasInput?.registerView?.({
      canvas,
      view,
      input: {
        navigation: true,
        active: () => !state.disposed && root.isConnected,
        point: (x, y) => { const r = canvas.getBoundingClientRect(); return view.screenToWorld([x - r.left, y - r.top]); },
        screen: q => view.worldToScreen(q),
        host: {
          currentId: () => ID,
          tool: () => state.mode,
          hit: (_, x, y) => {
            const r = canvas.getBoundingClientRect();
            const pt = view.screenToWorld([x - r.left, y - r.top]);
            return { doc: { id: ID, kind: "gerber" }, point: pt, item: hitTestAt(pt).hit };
          },
          act: () => {}
        },
        frame: () => scheduleDraw(),
        hold: d => { if (d?.point) inspectAt(d.point); return true; },
        zoom: () => {}
      }
    });

    canvas.addEventListener("contextmenu", e => e.preventDefault());
    canvas.addEventListener("pointermove", e => {
      const r = canvas.getBoundingClientRect();
      const pt = view.screenToWorld([e.clientX - r.left, e.clientY - r.top]);
      state.hoverPt = pt;
      if (state.mode === "measure" && state.measuring && state.measureStart && !e.buttons) {
        state.measureEnd = pt;
        updateMeasureHud();
        scheduleDraw();
      } else {
        updateCoordsHud();
        if (state.mode === "inspect" && !e.buttons && state.layers.length && !state.hoverTimer) {
          state.hoverTimer = G.setTimeout(() => {
            state.hoverTimer = 0;
            if (!state.disposed && state.hoverPt && state.mode === "inspect") hoverAt(state.hoverPt);
          }, 32);
        }
      }
    });
    canvas.addEventListener("pointerleave", () => {
      state.hoverPt = null;
      if (state.hoverTimer) { G.clearTimeout(state.hoverTimer); state.hoverTimer = 0; }
      if (state.hovered) {
        state.hovered = null;
        updateHoverHud();
        scheduleDraw();
      }
      updateCoordsHud();
    });

    canvas.addEventListener("pointerdown", e => {
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      let lastX = e.clientX, lastY = e.clientY, moved = false;
      const startX = e.clientX, startY = e.clientY;
      G.WafflePointerDrag.follow(canvas, e, {
        move: me => {
          const dx = me.clientX - lastX, dy = me.clientY - lastY;
          if (!moved && Math.hypot(me.clientX - startX, me.clientY - startY) < 4) return;
          moved = true;
          lastX = me.clientX;
          lastY = me.clientY;
          view.pan(dx, dy);
        },
        end: (ue, cancelled) => {
          if (cancelled || moved || e.button !== 0) return;
          const r = canvas.getBoundingClientRect();
          const pt = view.screenToWorld([ue.clientX - r.left, ue.clientY - r.top]);
          if (state.mode === "measure") {
            if (!state.measuring) {
              state.measureStart = pt;
              state.measureEnd = pt.slice();
              state.measuring = true;
            } else {
              state.measureEnd = pt;
              state.measuring = false;
            }
            updateMeasureHud();
            scheduleDraw();
          } else {
            inspectAt(pt);
          }
        }
      });
    });

    canvas.addEventListener("wheel", e => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      const at = [e.clientX - r.left, e.clientY - r.top];
      const C = G.WaffleCamera;
      let done = false;
      if (typeof C?.wheel === "function") {
        try { done = C.wheel(e, view, at, canvas, () => scheduleDraw()) !== false; } catch { done = false; }
      }
      if (!done) {
        if (e.ctrlKey || e.metaKey || (!e.shiftKey && Math.abs(e.deltaX) < 1)) {
          view.zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.008), at);
        } else {
          view.pan(-(e.shiftKey ? e.deltaY : e.deltaX), e.shiftKey ? 0 : -e.deltaY);
        }
      }
      state.hoverPt = view.screenToWorld(at);
      scheduleDraw();
    }, { passive: false });

    root.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.closest?.("input,textarea,select")) return;
      if (e.key === "f" || e.key === "F" || e.key === "Home") { e.preventDefault(); e.stopPropagation(); fitAll(); }
      else if (e.key === "m" || e.key === "M") { e.preventDefault(); e.stopPropagation(); setMode(state.mode === "measure" ? "inspect" : "measure"); }
      else if (e.key === "v" || e.key === "V") { e.preventDefault(); e.stopPropagation(); setFlipped(!state.flipped); }
      else if (e.key === "u" || e.key === "U") { e.preventDefault(); e.stopPropagation(); setUnit(state.unit === "mm" ? "mil" : "mm"); }
      else if (e.key === "Escape") {
        if (state.measureStart || state.measuring) {
          e.preventDefault(); e.stopPropagation();
          state.measuring = false; state.measureStart = null; state.measureEnd = null;
          updateMeasureHud(); scheduleDraw();
        } else if (state.inspected) {
          e.preventDefault(); e.stopPropagation();
          state.inspected = null; renderInspector(); scheduleDraw();
        }
      }
    });

    // Drag and drop on stage (stopPropagation prevents window drop from double-handling)
    const setDrop = on => kit.dropState?.(stage, on ? "over" : null);
    stage.addEventListener("dragenter", e => { e.preventDefault(); setDrop(true); });
    stage.addEventListener("dragover", e => { e.preventDefault(); setDrop(true); });
    stage.addEventListener("dragleave", e => { if (!stage.contains(e.relatedTarget)) setDrop(false); });
    stage.addEventListener("drop", e => {
      e.preventDefault();
      e.stopPropagation();
      setDrop(false);
      if (e.dataTransfer?.files?.length) void loadFileList(e.dataTransfer.files, false, { routeDesigns: true });
    });
    stage.__waffleReceiveFiles = files => { setDrop(false); if (files?.length) void loadFileList(files, false, { routeDesigns: true }); };

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (state.needsFit && canvas.clientWidth > 0 && canvas.clientHeight > 0 && state.layers.length) fitAll();
      else scheduleDraw();
    }) : null;
    ro?.observe(stage);

    const onTheme = () => scheduleDraw();
    G.addEventListener?.("atrium-theme", onTheme);
    const themeMo = typeof MutationObserver === "function" && doc?.documentElement ? new MutationObserver(onTheme) : null;
    themeMo?.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-id", "data-hc", "style"] });

    renderSidebar();
    renderInspector();
    syncToolbar();
    updateCoordsHud();

    function exitStandalone() {
      if (!state.standalone) return;
      state.standalone = false;
      const host = G.WaffleNavHost;
      if (!state.project) state.project = host?.project?.() || null;
      if (!state.pcbDoc && host?.doc?.()?.kind === "pcb") state.pcbDoc = host.doc();
      if (!state.defs) state.defs = host?.defs?.() || null;
      syncToolbar();
      syncStandaloneChrome();
    }

    function focus() {
      if (!state.disposed && canvas.isConnected) canvas.focus({ preventScroll: true });
    }

    function apply(opts = {}) {
      if (typeof opts.standalone === "boolean") state.standalone = opts.standalone;
      if (opts.project) { state.project = opts.project; state.standalone = false; }
      if (opts.doc) { state.pcbDoc = opts.doc; state.standalone = false; }
      if (opts.defs) state.defs = opts.defs;
      if (typeof opts.flipped === "boolean") setFlipped(opts.flipped);
      if (opts.unit === "mm" || opts.unit === "mil") setUnit(opts.unit);
      syncToolbar();
      syncStandaloneChrome();
      if (opts.zip) return loadRawFiles([{ name: opts.name || "package.zip", data: opts.zip }], opts);
      if (opts.files?.length) return loadRawFiles(opts.files, opts);
      if (opts.fromPcb) return loadFromPCB(opts);
      return Promise.resolve();
    }

    function dispose() {
      state.disposed = true;
      if (state.raf) { G.cancelAnimationFrame(state.raf); state.raf = 0; }
      if (state.hoverTimer) { G.clearTimeout(state.hoverTimer); state.hoverTimer = 0; }
      ro?.disconnect();
      themeMo?.disconnect();
      G.removeEventListener?.("atrium-theme", onTheme);
      releaseCanvasInput?.();
      camGpu?.dispose?.();
    }

    return {
      root, canvas, view, apply, dispose, focus, exitStandalone,
      loadFiles: loadRawFiles,
      loadFromPCB,
      fit: fitAll,
      inspectAt,
      hoverAt,
      setMode,
      setFlipped,
      setUnit,
      setLayerPolarity,
      setLayerVisible,
      setLayerColor,
      composite: () => {
        if (!state.disposed) draw();
        return (camGpu?.status?.()?.renderer === "gpu" && camGpu.composite?.()) || canvas;
      },
      renderer: () => (camGpu?.status?.()?.renderer === "gpu" ? "gpu" : "2d"),
      layers: () => state.layers,
      lastLoadedCount: () => state.lastLoadedCount,
      state: () => state
    };
  }

  async function open(options = {}) {
    await G.WaffleLazy?.need?.(["WaffleGerberParser", "WaffleDocViews", "WaffleCamera", "WaffleCanvasInput", "WaffleUIKit"]);
    G.WaffleStartPage?.close?.();
    let promise;
    G.WaffleDocViews.open(ID, {
      title: options.title || "Gerber Viewer",
      tip: "Inspect Gerber & Excellon CAM layers",
      icon: "board",
      mount: box => { instance = mount(box, options); },
      onShow: () => {
        syncStandaloneChrome();
        instance?.focus?.();
      },
      onHide: () => {
        syncStandaloneChrome();
      },
      onClose: detail => {
        const wasStandalone = !!instance?.state?.()?.standalone;
        const shouldReturn = wasStandalone && detail?.reason !== "replace" && !suppressStartReturn;
        instance?.dispose();
        instance = null;
        syncStandaloneChrome();
        if (shouldReturn) {
          Promise.resolve().then(() => {
            if (G.WaffleDocViews?.isOpen?.("gerber-diff")) {
              G.WaffleDocViews.show("gerber-diff");
            } else if (!instance && G.WaffleNavHost?.isStarter?.()) {
              G.WaffleStartPage?.open?.();
            }
          });
        }
      }
    });
    if (instance) {
      syncStandaloneChrome();
      instance.focus();
      promise = instance.apply(options);
    }
    await promise;
    return instance;
  }

  function close(opts = {}) {
    const prev = suppressStartReturn;
    if (opts?.returnToStart === false) suppressStartReturn = true;
    try {
      G.WaffleDocViews?.close?.(ID);
    } finally {
      suppressStartReturn = prev;
    }
  }

  G.WaffleNavCommon?.ready?.(host => {
    const syncHostState = () => {
      if (instance?.state?.()?.standalone && host.isStarter?.() === false) instance.exitStandalone?.();
      syncStandaloneChrome();
    };
    host.on?.("document", syncHostState);
    host.on?.("change", syncHostState);
    host.registerAction?.("gerber-viewer", () => {
      const noProject = host.isStarter?.() === true;
      void open({
        standalone: noProject,
        fromPcb: !noProject && !instance?.layers?.()?.length && host.doc?.()?.kind === "pcb"
      });
    });
  });

  return Object.freeze({
    open,
    close,
    current: () => instance,
    layerColor,
    roleLabel,
    syncStandaloneChrome,
    get CAM_ACCEPT() { return camAccept(); }
  });
})();
