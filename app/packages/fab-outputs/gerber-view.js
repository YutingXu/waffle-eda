"use strict";
// Standalone Gerber & Excellon CAM Viewer hosted inside WaffleDocViews.
// Reuses WaffleGerberParser (offscreen LPD/LPC buffer + worker pool + hitInspect),
// WaffleCamera + WaffleCanvasInput + WafflePointerDrag + WaffleUIKit.
globalThis.WaffleGerberViewer = (() => {
  const G = globalThis;
  const ID = "gerber-viewer";
  const P = () => G.WaffleGerberParser;
  const K = () => G.WaffleUIKit;
  const A = () => G.WafflePCBAppearance;

  const STACK_ORDER = [
    "Mechanical", "Profile", "Other", "Bottom paste", "Bottom mask", "Bottom silk", "Bottom",
    "Inner 6", "Inner 5", "Inner 4", "Inner 3", "Inner 2", "Inner 1",
    "Top", "Top mask", "Top paste", "Silk", "Keepout", "Drill drawing", "Drill guide"
  ];
  const stackRank = info => {
    const idx = STACK_ORDER.indexOf(info?.pcbLayer);
    return idx >= 0 ? idx : 10;
  };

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

  function formatSizeMm(box) {
    if (!box) return "Empty";
    const w = Math.max(0, box[2] - box[0]), h = Math.max(0, box[3] - box[1]);
    return w.toFixed(2) + " × " + h.toFixed(2) + " mm";
  }

  function layerBox(entry) { return entry?.bbox || entry?.contentBox || entry?.parsed?.contentBox || null; }

  function formatDetail(entry) {
    const b = formatSizeMm(layerBox(entry));
    if (entry.kind === "excellon") {
      const hits = entry.parsed?.hits?.length || 0;
      const slots = entry.parsed?.slots?.length || 0;
      return `${hits} hole${hits === 1 ? "" : "s"}${slots ? `, ${slots} slot${slots === 1 ? "" : "s"}` : ""} · ${b}`;
    }
    const f = entry.parsed?.flashCount || 0, d = entry.parsed?.drawCount || 0, r = entry.parsed?.regionCount || 0;
    return `${f} flashes, ${d} draws, ${r} regions · ${b}`;
  }

  let instance = null;

  function mount(hostEl, initialOpts = {}) {
    const doc = G.document, kit = K(), parser = P();
    const root = kit.el("div", "gv-root");
    root.tabIndex = -1;

    const state = {
      layers: [],
      selectedId: null,
      mode: "inspect", // "inspect" | "measure"
      inspected: null,
      hoverPt: null,
      measureStart: null,
      measureEnd: null,
      sidebarW: 280,
      sourceLabel: "",
      project: initialOpts.project || G.WaffleNavHost?.project?.() || null,
      pcbDoc: initialOpts.doc || (G.WaffleNavHost?.doc?.()?.kind === "pcb" ? G.WaffleNavHost.doc() : null),
      defs: initialOpts.defs || G.WaffleNavHost?.defs?.() || null,
      disposed: false,
      raf: 0
    };

    const offCanvas = doc.createElement("canvas");
    const offCtx = offCanvas.getContext("2d");

    // Hidden native file input triggered by toolbar Open Files button.
    const fileInput = kit.el("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.accept = ".gbr,.gtl,.gbl,.gto,.gbo,.gts,.gbs,.gtp,.gbp,.gko,.gm1,.gml,.gd1,.gd2,.gp1,.drl,.xln,.ncd,.txt,.zip";

    const stage = kit.el("div", "gv-stage");
    const canvas = kit.el("canvas", "gv-canvas");
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "Gerber CAM canvas");

    const coordsEl = kit.el("span", "gv-readout gv-coords", "X 0.000 mm · Y 0.000 mm");
    const measureEl = kit.el("span", "gv-readout gv-measure-readout");
    measureEl.hidden = true;
    const hud = kit.el("div", "gv-hud");
    hud.append(measureEl, coordsEl);

    const emptyStage = kit.el("div", "gv-stage-empty");
    const emptyStageCard = kit.empty({
      title: "Open Gerber or Excellon files",
      text: "Drop CAM files or a .zip archive anywhere here, or load fabrication outputs from the open PCB.",
      actions: [
        kit.button("Open CAM Files…", { variant: "primary", run: () => fileInput.click() }),
        kit.button("Load Open PCB", { run: () => void loadFromPCB() })
      ]
    });
    emptyStage.append(emptyStageCard);
    stage.append(canvas, hud, emptyStage, fileInput);

    // View controller (Y-up CAM)
    const view = parser.createCamView(canvas, { onChange: scheduleDraw });
    const camGpu = G.WaffleCanvasGPU?.createCamSurface?.(canvas, { alpha: false, onChange: scheduleDraw }) || null;

    // Toolbar
    let btnInspect, btnMeasure, btnOverlay, btnDiff, btnFit, btnShowAll, btnHideAll, btnClear;
    const setMode = m => {
      state.mode = m;
      if (btnInspect) btnInspect.setAttribute("aria-pressed", String(m === "inspect"));
      if (btnMeasure) btnMeasure.setAttribute("aria-pressed", String(m === "measure"));
      if (m !== "measure") {
        state.measureStart = null;
        state.measureEnd = null;
        updateMeasureHud();
        scheduleDraw();
      }
    };

    btnInspect = kit.iconButton("select", "Inspect objects (click pad, trace, or drill hole)", {
      pressed: true, run: () => setMode("inspect")
    });
    btnMeasure = kit.iconButton("measure", "Measure distance (M)", {
      pressed: false, run: () => setMode(state.mode === "measure" ? "inspect" : "measure")
    });
    btnFit = kit.iconButton("fit", "Fit board in view (F)", { run: () => fitAll() });
    btnOverlay = kit.button("Overlay on PCB", { size: "sm", run: () => void sendToOverlay() });
    btnDiff = kit.button("Visual Diff…", { size: "sm", run: () => void openInDiff() });

    const toolbar = kit.toolbar([
      kit.button("Open Files…", { variant: "primary", size: "sm", run: () => fileInput.click() }),
      kit.button("Load Open PCB", { size: "sm", run: () => void loadFromPCB() }),
      "|",
      btnInspect, btnMeasure, btnFit,
      "->",
      btnOverlay, btnDiff
    ], { label: "Gerber viewer tools", wrap: true });
    toolbar.classList.add("gv-head");

    // Sidebar: Layers, active opacity, inspected details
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

    const inspectBody = kit.el("div");
    const inspectSection = kit.section("Inspected Object", { quiet: true }, inspectBody);
    const sideFoot = kit.el("div", "gv-side-foot");
    sideFoot.append(opacityRow, inspectSection);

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

    function fitAll() {
      const b = allBox();
      if (!b) return;
      if (G.WaffleNavCommon?.cameraFor && G.WaffleCamera?.flyTo && canvas.clientWidth > 0) {
        const target = G.WaffleNavCommon.cameraFor(b, canvas.clientWidth, canvas.clientHeight, view.camera(), { margin: 0.14 });
        view.restoreCamera(target);
      } else {
        view.fit(b, 0.14);
      }
      scheduleDraw();
    }

    function setAllVisible(on) {
      for (const l of state.layers) l.visible = !!on;
      renderSidebar();
      scheduleDraw();
    }

    function clearLayers() {
      state.layers = [];
      state.selectedId = null;
      state.inspected = null;
      state.measureStart = null;
      state.measureEnd = null;
      renderSidebar();
      renderInspector();
      updateMeasureHud();
      scheduleDraw();
    }

    function syncToolbar() {
      const has = state.layers.length > 0;
      emptyStage.hidden = has;
      btnOverlay.disabled = !has;
      btnDiff.disabled = !has;
      btnFit.disabled = !has;
      btnShowAll.disabled = !has;
      btnHideAll.disabled = !has;
      btnClear.disabled = !has;
      opacitySlider.disabled = !activeLayer();
    }

    function renderSidebar() {
      layerList.replaceChildren();
      const l = activeLayer();
      if (l) opacitySlider.value = String(Math.round(l.opacity * 100));
      if (!state.layers.length) {
        layerList.append(kit.empty({ text: "No layers loaded." }));
        syncToolbar();
        return;
      }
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

        const badge = kit.badge(
          item.entry.kind === "excellon" ? "Drill" : (item.entry.group || "CAM"),
          item.entry.warnings?.length ? "warning" : undefined
        );
        const row = kit.row({
          title: item.name,
          detail: (item.entry.pcbLayer ? item.entry.pcbLayer + " · " : "") + formatDetail(item.entry),
          icon: sw,
          meta: badge,
          selected: item.id === state.selectedId,
          actions: [tools],
          reveal: false
        });
        row.addEventListener("click", e => {
          if (e.target.closest(".gv-row-tools")) return;
          state.selectedId = item.id;
          renderSidebar();
          scheduleDraw();
        });
        layerList.append(row);
      }
      syncToolbar();
    }

    function renderInspector() {
      inspectBody.replaceChildren();
      const hit = state.inspected;
      if (!hit) {
        inspectBody.append(kit.empty({
          text: "Click any pad, trace, region, or drill hit to inspect its aperture, drill tool, and X2 attributes."
        }));
        return;
      }
      const rows = [
        kit.propRow("Type", hit.kind),
        kit.propRow("Layer", hit.layer || "—"),
        kit.propRow("Center", `${hit.x.toFixed(4)}, ${hit.y.toFixed(4)} mm`)
      ];
      if (hit.polarity) rows.push(kit.propRow("Polarity", hit.polarity));
      if (hit.aperture) rows.push(kit.propRow("Aperture", hit.aperture, { clip: true }));
      if (hit.aperFunction) rows.push(kit.propRow("Function", hit.aperFunction, { clip: true }));
      if (hit.tool) rows.push(kit.propRow("Drill Tool", hit.tool));
      if (hit.diameter != null) rows.push(kit.propRow("Diameter", hit.diameter.toFixed(4) + " mm"));
      if (hit.width != null) rows.push(kit.propRow("Width", hit.width.toFixed(4) + " mm"));
      if (hit.length != null) rows.push(kit.propRow("Length", hit.length.toFixed(4) + " mm"));
      if (hit.plated != null) rows.push(kit.propRow("Plating", hit.plated ? "Plated (PTH)" : "Non-plated (NPTH)"));
      if (hit.net) rows.push(kit.propRow("Net (.N)", hit.net, { clip: true }));
      if (hit.component) rows.push(kit.propRow("Part (.C)", hit.component, { clip: true }));
      if (hit.pin) rows.push(kit.propRow("Pin (.P)", hit.pin, { clip: true }));
      inspectBody.append(...rows);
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
      measureEl.textContent = `Dist ${dist.toFixed(3)} mm · ΔX ${dx.toFixed(3)} · ΔY ${dy.toFixed(3)} · ${deg}°`;
      measureEl.hidden = false;
    }

    function inspectAt(worldPt) {
      const tol = Math.max(0.02, 8 / Math.max(0.5, view.scale()));
      // Check active layer first if visible, then top-down visible layers
      const active = activeLayer();
      const ordered = [...state.layers].reverse().filter(l => l.visible);
      if (active?.visible) {
        const i = ordered.indexOf(active);
        if (i >= 0) ordered.splice(i, 1);
        ordered.unshift(active);
      }
      let hit = null, hitLayer = null;
      for (const l of ordered) {
        const h = parser.hitInspect(l.entry, worldPt, tol);
        if (h) { hit = h; hitLayer = l; break; }
      }
      state.inspected = hit;
      if (hitLayer && hitLayer.id !== state.selectedId) {
        state.selectedId = hitLayer.id;
        renderSidebar();
      }
      renderInspector();
      scheduleDraw();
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
      const { cw, ch, bw, bh, dpr } = resizeCanvas();
      const mat = view.matrix(dpr);
      const viewport = parser.camViewportFor(bw, bh, mat);
      const bg = tokenColor("--canvas-bg", stage) || "#000000";
      const gpuDrawn = !!camGpu?.render?.(state.layers, { ...view.camera(), dpr }, { bg });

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
        // Composite each visible CAM layer with accurate LPD/LPC polarity offscreen before tinting.
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        for (const layer of state.layers) {
          if (!layer.visible || !layer.entry.shapes?.length) continue;
          const drawn = parser.paintLayerBuffer(offCtx, bw, bh, mat, layer.entry.shapes, {
            viewport,
            color: layer.color
          });
          if (!drawn) continue;
          ctx.save();
          ctx.globalAlpha = layer.opacity;
          ctx.drawImage(offCanvas, 0, 0);
          ctx.restore();
        }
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

      const c = view.camera();
      const pt = state.hoverPt;
      coordsEl.textContent = pt
        ? `X ${pt[0].toFixed(3)} mm · Y ${pt[1].toFixed(3)} mm · ${c.scale.toFixed(1)} px/mm`
        : `${c.scale.toFixed(1)} px/mm`;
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
        visible: true
      }));
      const combined = append ? [...state.layers, ...mapped] : mapped;
      combined.sort((a, b) => stackRank(a.entry) - stackRank(b.entry) || a.name.localeCompare(b.name));
      state.layers = combined;
      if (!state.selectedId || !combined.some(l => l.id === state.selectedId)) {
        state.selectedId = combined[0]?.id || null;
      }
      state.inspected = null;
      if (source) state.sourceLabel = source;
      renderSidebar();
      renderInspector();
      fitAll();
    }

    async function loadRawFiles(items, opts = {}) {
      if (!items?.length) return [];
      const toParse = [];
      for (const item of items) {
        if (!item) continue;
        const name = item.name || "layer.gbr";
        const data = item.data ?? item.content ?? item.text ?? item;
        if (/\.zip$/i.test(name)) {
          await G.WaffleLazy?.need?.("WaffleImportFormats");
          if (state.disposed) return [];
          const buf = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(0);
          for (const zf of parser.extractArchive(buf)) toParse.push(zf);
        } else if (item.parsed && Array.isArray(item.shapes)) {
          toParse.push({ preParsed: item });
        } else {
          toParse.push({ name, data });
        }
      }
      const parsed = await Promise.all(toParse.map(item =>
        item.preParsed ? Promise.resolve(item.preParsed) : parser.parseFileAsync(item.name, item.data)
      ));
      if (state.disposed) return [];
      if (parsed.length) {
        setEntries(parsed, { source: opts.source || (parsed.length + " files"), append: !!opts.append });
      }
      return parsed;
    }

    async function loadFileList(fileList, append = false) {
      const list = [...(fileList || [])];
      if (!list.length) return;
      const loaded = await Promise.all(list.map(async file => ({
        name: file.name,
        data: new Uint8Array(await file.arrayBuffer())
      })));
      if (state.disposed) return;
      await loadRawFiles(loaded, { source: list.map(f => f.name).join(", "), append });
    }

    async function loadFromPCB(opts = {}) {
      const fab = G.WaffleFabOutputs || await G.WaffleLazy?.need?.("WaffleFabOutputs");
      if (state.disposed) return [];
      const host = G.WaffleNavHost;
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
      return loadRawFiles(camFiles.map(f => ({ name: f.name, data: f.content })), { source: doc.name + " (PCB Outputs)" });
    }

    async function sendToOverlay() {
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
      diff?.open?.({
        afterEntries: state.layers.map(l => l.entry),
        afterLabel: state.sourceLabel || "Loaded CAM",
        project: state.project,
        doc: state.pcbDoc
      });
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
            const al = activeLayer();
            return { doc: { id: ID, kind: "gerber" }, point: pt, item: al ? parser.hitInspect(al.entry, pt, 0.05) : null };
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
      if (state.mode === "measure" && state.measureStart && !e.buttons) {
        state.measureEnd = pt;
        updateMeasureHud();
        scheduleDraw();
      } else {
        const c = view.camera();
        coordsEl.textContent = `X ${pt[0].toFixed(3)} mm · Y ${pt[1].toFixed(3)} mm · ${c.scale.toFixed(1)} px/mm`;
      }
    });
    canvas.addEventListener("pointerleave", () => {
      state.hoverPt = null;
      const c = view.camera();
      coordsEl.textContent = `${c.scale.toFixed(1)} px/mm`;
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
            if (!state.measureStart || (state.measureStart && state.measureEnd)) {
              state.measureStart = pt;
              state.measureEnd = pt.slice();
            } else {
              state.measureEnd = pt;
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
      if (e.key === "f" || e.key === "F" || e.key === "Home") { e.preventDefault(); fitAll(); }
      else if (e.key === "m" || e.key === "M") { e.preventDefault(); setMode(state.mode === "measure" ? "inspect" : "measure"); }
      else if (e.key === "Escape") {
        if (state.measureStart) { state.measureStart = null; state.measureEnd = null; updateMeasureHud(); scheduleDraw(); }
        else if (state.inspected) { state.inspected = null; renderInspector(); scheduleDraw(); }
      }
    });

    // Drag and drop on stage
    const setDrop = on => kit.dropState?.(stage, on ? "over" : null);
    stage.addEventListener("dragenter", e => { e.preventDefault(); setDrop(true); });
    stage.addEventListener("dragover", e => { e.preventDefault(); setDrop(true); });
    stage.addEventListener("dragleave", e => { if (!stage.contains(e.relatedTarget)) setDrop(false); });
    stage.addEventListener("drop", e => {
      e.preventDefault();
      setDrop(false);
      if (e.dataTransfer?.files?.length) void loadFileList(e.dataTransfer.files);
    });
    stage.__waffleReceiveFiles = files => { setDrop(false); if (files?.length) void loadFileList(files); };

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleDraw()) : null;
    ro?.observe(stage);

    renderSidebar();
    renderInspector();
    syncToolbar();

    function apply(opts = {}) {
      if (opts.project) state.project = opts.project;
      if (opts.doc) state.pcbDoc = opts.doc;
      if (opts.defs) state.defs = opts.defs;
      if (opts.zip) return loadRawFiles([{ name: opts.name || "package.zip", data: opts.zip }], opts);
      if (opts.files?.length) return loadRawFiles(opts.files, opts);
      if (opts.fromPcb) return loadFromPCB(opts);
      return Promise.resolve();
    }

    function dispose() {
      state.disposed = true;
      if (state.raf) { G.cancelAnimationFrame(state.raf); state.raf = 0; }
      ro?.disconnect();
      releaseCanvasInput?.();
      camGpu?.dispose?.();
    }

    return {
      root, canvas, view, apply, dispose,
      loadFiles: loadRawFiles,
      loadFromPCB,
      fit: fitAll,
      inspectAt,
      setMode,
      composite: () => {
        if (!state.disposed) draw();
        return (camGpu?.status?.()?.renderer === "gpu" && camGpu.composite?.()) || canvas;
      },
      renderer: () => (camGpu?.status?.()?.renderer === "gpu" ? "gpu" : "2d"),
      layers: () => state.layers,
      state: () => state
    };
  }

  async function open(options = {}) {
    await G.WaffleLazy?.need?.(["WaffleGerberParser", "WaffleDocViews", "WaffleCamera", "WaffleCanvasInput", "WaffleUIKit"]);
    let promise;
    G.WaffleDocViews.open(ID, {
      title: options.title || "Gerber Viewer",
      tip: "Inspect Gerber & Excellon CAM layers",
      icon: "board",
      mount: box => { instance = mount(box, options); },
      onClose: () => { instance?.dispose(); instance = null; }
    });
    if (instance) promise = instance.apply(options);
    await promise;
    return instance;
  }

  function close() {
    G.WaffleDocViews?.close?.(ID);
  }

  G.WaffleNavCommon?.ready?.(host => {
    host.registerAction?.("gerber-viewer", () => {
      void open({ fromPcb: !instance?.layers?.()?.length && host.doc?.()?.kind === "pcb" });
    });
  });

  return Object.freeze({
    open,
    close,
    current: () => instance,
    layerColor
  });
})();
