"use strict";
// Gerber visual diff (Gerber vs Gerber and Gerber vs PCB) hosted in WaffleDocViews.
// Reuses packages/history-diff-merge/diff-view.css + WaffleGerberParser worker comparisons + synchronized cameras.
globalThis.WaffleGerberDiff = (() => {
  const G = globalThis;
  const ID = "gerber-diff";
  const P = () => G.WaffleGerberParser;
  const U = () => P()?.camUI;
  const K = () => G.WaffleUIKit;
  const FAB = () => G.WaffleFabOutputs;
  const A = () => G.WafflePCBAppearance;

  const MODES = [
    ["side", "Side by side"],
    ["overlay", "Onion skin"],
    ["swipe", "Swipe"],
    ["blink", "Blink"],
    ["xor", "XOR diff"]
  ];

  const tokenColor = (prop, el) => U().tokenColor(prop, el);
  const camAccept = () => U()?.camAccept?.() || ".gbr,.gtl,.gbl,.drl,.zip";
  const hasOpenPcb = (projectOpt, docOpt) => U().hasOpenPcb(projectOpt, docOpt);
  const syncStandaloneChrome = () => U().syncStandaloneChrome();

  function layerKey(entry) {
    if (!entry) return "";
    if (entry.pcbLayer) return "pcb:" + entry.pcbLayer;
    if (entry.layer) return "cam:" + entry.layer;
    return "file:" + String(entry.name || "").split("/").pop().toLowerCase();
  }

  function pairEntries(beforeEntries, afterEntries) {
    const pairs = [];
    const usedB = new Set();
    const matched = new Array(beforeEntries.length).fill(null);
    const matchFor = (a, predicate) => {
      const idx = afterEntries.findIndex((b, i) => !usedB.has(i) && predicate(a, b));
      if (idx >= 0) { usedB.add(idx); return afterEntries[idx]; }
      return null;
    };
    const normName = n => String(n || "").split("/").pop().toLowerCase();
    const normBase = n => normName(n).replace(/\.[^.]+$/, "");
    const GENERIC_LAYER_RE = /^(?:GBR|GBX|TXT|DRL|XLN|NCD)$/i;
    const specificLayer = l => !!(l && !GENERIC_LAYER_RE.test(l));
    const layersConflict = (x, y) => {
      if (!specificLayer(x.layer) || !specificLayer(y.layer) || x.layer === y.layer) return false;
      // Allow a legacy span-less through-hole drill file ("Plated") to pair with an X2 through-hole PTH file,
      // while never pairing blind/buried/microvia/backdrill spans against through-hole or each other.
      if (x.group === "Drill" && y.group === "Drill" && (x.layer === "Plated" || y.layer === "Plated")
          && x.layer.startsWith("Plated") && y.layer.startsWith("Plated")
          && !/Blind|Buried|Microvia|BackDrill|ViaFill/i.test(x.layer)
          && !/Blind|Buried|Microvia|BackDrill|ViaFill/i.test(y.layer)) return false;
      return true;
    };

    // Multi-pass pairing so an unmatched layer (e.g. Board.GM1) never steals another layer's match (Board.GTL)
    // and distinct coverlay/stiffener/Other/HDI-drill files never cross-pair.
    const passes = [
      (x, y) => x.pcbLayer && x.pcbLayer === y.pcbLayer && specificLayer(x.layer) && x.layer === y.layer && (!x.group || !y.group || x.group === y.group),
      (x, y) => specificLayer(x.layer) && x.layer === y.layer,
      (x, y) => normName(x.name) === normName(y.name) && !layersConflict(x, y),
      (x, y) => x.pcbLayer && x.pcbLayer === y.pcbLayer && (!x.group || !y.group || x.group === y.group) && !layersConflict(x, y),
      (x, y) => x.group && x.group === y.group && normBase(x.name) === normBase(y.name)
        && !(x.pcbLayer && y.pcbLayer && x.pcbLayer !== y.pcbLayer)
        && !layersConflict(x, y)
    ];
    for (const pred of passes) {
      for (let i = 0; i < beforeEntries.length; i++) {
        if (matched[i]) continue;
        matched[i] = matchFor(beforeEntries[i], pred);
      }
    }

    for (let i = 0; i < beforeEntries.length; i++) {
      const a = beforeEntries[i], b = matched[i];
      pairs.push({
        id: layerKey(a) + "::" + (b?.name || "none"),
        title: a.pcbLayer || a.layer || String(a.name).split("/").pop(),
        aName: String(a.name).split("/").pop(),
        bName: b ? String(b.name).split("/").pop() : "—",
        a,
        b,
        kind: a.kind || b?.kind || "gerber",
        result: null,
        computing: false,
        error: null
      });
    }
    afterEntries.forEach((b, i) => {
      if (usedB.has(i)) return;
      pairs.push({
        id: "none::" + layerKey(b),
        title: b.pcbLayer || b.layer || String(b.name).split("/").pop(),
        aName: "—",
        bName: String(b.name).split("/").pop(),
        a: null,
        b,
        kind: b.kind || "gerber",
        result: null,
        computing: false,
        error: null
      });
    });
    return pairs;
  }

  function buildClusters(pair) {
    if (!pair) return [];
    const res = pair.result;
    const boxA = U().entryBox(pair.a), boxB = U().entryBox(pair.b);
    if (!pair.a && boxB) {
      return [{ id: "only-b", kind: "Added layer", side: "B", areaMm2: 0, box: boxB, label: "Only in B (" + pair.bName + ")" }];
    }
    if (pair.a && !pair.b && boxA) {
      return [{ id: "only-a", kind: "Removed layer", side: "A", areaMm2: 0, box: boxA, label: "Only in A (" + pair.aName + ")" }];
    }
    if (!res) return [];
    if (res.kind === "excellon" && res.drills) {
      const out = [];
      let idx = 0;
      for (const m of res.drills.missing || []) {
        const r = Math.max(0.25, m.d || 0.3);
        out.push({ id: "dm-" + idx++, kind: "Missing hole", side: "A", box: [m.at[0] - r, m.at[1] - r, m.at[0] + r, m.at[1] + r], label: `Missing Ø${m.d.toFixed(3)} mm at (${m.at[0].toFixed(2)}, ${m.at[1].toFixed(2)})` });
      }
      for (const ex of res.drills.extra || []) {
        const r = Math.max(0.25, ex.d || 0.3);
        out.push({ id: "de-" + idx++, kind: "Extra hole", side: "B", box: [ex.at[0] - r, ex.at[1] - r, ex.at[0] + r, ex.at[1] + r], label: `Extra Ø${ex.d.toFixed(3)} mm at (${ex.at[0].toFixed(2)}, ${ex.at[1].toFixed(2)})` });
      }
      for (const w of res.drills.wrong || []) {
        const r = Math.max(0.25, w.ref.d, w.out.d);
        out.push({ id: "dw-" + idx++, kind: "Drill mismatch", side: "AB", box: [w.at[0] - r, w.at[1] - r, w.at[0] + r, w.at[1] + r], label: `Ø${w.ref.d.toFixed(3)} → Ø${w.out.d.toFixed(3)} mm` });
      }
      return out;
    }
    const raw = res.raw;
    const clusters = (raw?.components?.largest || []).map((c, idx) => {
      const areaMm2 = (c.onlyA || 0) + (c.onlyB || 0);
      const side = c.onlyA > 0 && c.onlyB > 0 ? "AB" : c.onlyA > 0 ? "A" : "B";
      const cx = (c.box[0] + c.box[2]) / 2, cy = (c.box[1] + c.box[3]) / 2;
      return {
        id: "cl-" + idx,
        kind: side === "AB" ? "Geometry shift / delta" : side === "A" ? "Only in baseline (A)" : "Only in target (B)",
        side,
        onlyA: c.onlyA || 0,
        onlyB: c.onlyB || 0,
        areaMm2,
        thick: c.thick || 0,
        box: c.box,
        label: `Cluster #${idx + 1} · ${areaMm2.toFixed(4)} mm² at (${cx.toFixed(2)}, ${cy.toFixed(2)})`
      };
    });
    return clusters;
  }

  let instance = null;

  function mount(hostEl, initialOpts = {}) {
    const doc = G.document, kit = K(), parser = P();
    const standalone = initialOpts.standalone === true
      || (initialOpts.standalone !== false && !initialOpts.project && !initialOpts.doc && G.WaffleNavHost?.isStarter?.() === true);

    const state = {
      beforeEntries: [],
      afterEntries: [],
      beforeLabel: "Baseline (A)",
      afterLabel: "Target (B)",
      pairs: [],
      selectedPairId: null,
      mode: initialOpts.mode || "xor",
      standalone,
      onion: 0.55,
      swipe: 0.5,
      blinkMs: 550,
      blinkOn: true,
      clusters: [],
      selectedClusterId: null,
      pointer: null,
      project: initialOpts.project || (!standalone ? G.WaffleNavHost?.project?.() : null) || null,
      pcbDoc: initialOpts.doc || (!standalone && G.WaffleNavHost?.doc?.()?.kind === "pcb" ? G.WaffleNavHost.doc() : null),
      disposed: false,
      needsFit: false,
      raf: 0,
      blinkTimer: null
    };

    const offA = doc.createElement("canvas"), offACtx = offA.getContext("2d");
    const offB = doc.createElement("canvas"), offBCtx = offB.getContext("2d");
    const offDiff = doc.createElement("canvas"), offDiffCtx = offDiff.getContext("2d");

    const fileInputA = kit.el("input");
    fileInputA.type = "file"; fileInputA.multiple = true; fileInputA.hidden = true;
    fileInputA.accept = camAccept();
    const fileInputB = kit.el("input");
    fileInputB.type = "file"; fileInputB.multiple = true; fileInputB.hidden = true;
    fileInputB.accept = camAccept();

    // Outer root reusing .dv from packages/history-diff-merge/diff-view.css
    const root = kit.el("div", "dv gd-root mode-" + state.mode);
    root.tabIndex = -1;

    // Header
    const head = kit.el("header", "dv-head");
    const rangeWrap = kit.el("div", "dv-range");
    const badgeA = kit.el("span", "dv-rev dv-rev-before ui-badge", state.beforeLabel);
    const swapBtn = kit.button("⇄", { size: "sm", run: () => swapSets() });
    swapBtn.classList.add("dv-swap");
    swapBtn.title = "Swap baseline and target";
    swapBtn.setAttribute("aria-label", "Swap baseline and target");
    const badgeB = kit.el("span", "dv-rev dv-rev-after ui-badge", state.afterLabel);
    rangeWrap.append(badgeA, swapBtn, badgeB);

    const summaryWrap = kit.el("div", "dv-summary");
    const summaryText = kit.el("span", "dv-sum", "Gerber visual diff");
    const statusBadge = kit.badge("Idle");
    summaryWrap.append(summaryText, statusBadge);

    const actionsWrap = kit.el("div", "dv-actions");
    const loadRefPcbBtn = kit.button("A = Open PCB", { size: "sm", run: () => void loadPcbAs("before") });
    const loadABtn = kit.button("Open A…", { size: "sm", run: () => fileInputA.click() });
    const loadBBtn = kit.button("Open B…", { size: "sm", run: () => fileInputB.click() });
    const fitBtn = kit.iconButton("fit", "Fit view (F)", { run: () => fitAll() });
    const closeDiffBtn = kit.button("Close", { variant: "quiet", size: "sm", run: () => close() });
    loadRefPcbBtn.hidden = !hasOpenPcb(state.project, state.pcbDoc);
    closeDiffBtn.hidden = !state.standalone;
    actionsWrap.append(loadRefPcbBtn, loadABtn, loadBBtn, fitBtn, closeDiffBtn);

    const viewbar = kit.el("div", "dv-viewbar");
    const modeSeg = kit.segmented(MODES, {
      value: state.mode,
      size: "sm",
      label: "Diff mode",
      onChange: m => setMode(m)
    });
    const onionWrap = kit.el("label", "dv-onion");
    const onionSlider = kit.slider({ value: Math.round(state.onion * 100), min: 10, max: 90, label: "Onion skin opacity" });
    onionSlider.addEventListener("input", () => {
      state.onion = Math.max(0.1, Math.min(0.9, Number(onionSlider.value) / 100));
      scheduleDraw();
    });
    onionWrap.append(kit.el("span", null, "Opacity"), onionSlider);

    const xorKey = kit.el("div", "gd-xor-key");
    const swA = kit.el("span", "gv-swatch");
    const swB = kit.el("span", "gv-swatch");
    const xorItemA = kit.el("span", "gd-xor-item");
    xorItemA.append(swA, kit.el("span", null, "Baseline only (A)"));
    const xorItemB = kit.el("span", "gd-xor-item");
    xorItemB.append(swB, kit.el("span", null, "Target only (B)"));
    xorKey.append(xorItemA, xorItemB);

    viewbar.append(modeSeg, onionWrap, xorKey);
    head.append(rangeWrap, summaryWrap, actionsWrap, viewbar, fileInputA, fileInputB);

    // Body: Left layer list | Center stage | Right metrics + defect clusters
    const body = kit.el("div", "dv-body");

    const docsAside = kit.el("aside", "dv-docs");
    const docsTitle = kit.el("h2", "dv-docs-h", "Paired layers");
    const pairList = kit.list([], { label: "Paired CAM layers" });
    docsAside.append(docsTitle, pairList);

    const stage = kit.el("div", "dv-stage");
    const panes = kit.el("div", "dv-panes");
    const paneBefore = kit.el("div", "dv-pane dv-before");
    const canvasBefore = kit.el("canvas", "dv-base gd-canvas");
    const captionBefore = kit.el("span", "dv-caption", state.beforeLabel);
    paneBefore.append(canvasBefore, captionBefore);

    const paneAfter = kit.el("div", "dv-pane dv-after");
    const canvasAfter = kit.el("canvas", "dv-base gd-canvas");
    canvasAfter.tabIndex = 0;
    const captionAfter = kit.el("span", "dv-caption", state.afterLabel);
    paneAfter.append(canvasAfter, captionAfter);

    const handle = kit.el("div", "dv-handle");
    handle.tabIndex = 0;
    handle.setAttribute("role", "slider");
    handle.setAttribute("aria-label", "Swipe comparison divider");
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", "100");
    handle.setAttribute("aria-valuenow", "50");

    const emptyStage = kit.el("div", "dv-pane-empty");
    emptyStage.append(kit.empty({
      title: "Compare Gerber layers",
      text: "Load Baseline (A) and Target (B) CAM packages or compare a CAM package against the active PCB.",
      actions: [
        kit.button("Open A…", { run: () => fileInputA.click() }),
        kit.button("Open B…", { variant: "primary", run: () => fileInputB.click() })
      ]
    }));

    panes.append(paneBefore, paneAfter, handle, emptyStage);
    const coordsHud = kit.el("div", "gv-hud");
    const coordsReadout = kit.el("span", "gv-readout gv-coords", "X 0.000 mm · Y 0.000 mm");
    coordsHud.append(coordsReadout);
    stage.append(panes, coordsHud);

    // Right sidebar: Quantitative metrics + Defect Cluster list + Cluster Detail
    const side = kit.el("aside", "dv-side");
    const metricsBox = kit.el("div", "gd-metrics");
    const clusterList = kit.list([], { label: "Discrepancy clusters" });
    clusterList.classList.add("dv-list");
    const inspectBox = kit.el("div", "dv-inspect is-empty");
    side.append(metricsBox, clusterList, inspectBox);

    body.append(docsAside, stage, side);
    root.append(head, body);
    hostEl.replaceChildren(root);

    // Paint swatches cleanly with CSS custom properties so they track live theme changes
    swA.style.setProperty("--swatch", "var(--danger)");
    swB.style.setProperty("--swatch", "var(--ok-ink)");

    // Synchronized cameras + optional GPU surfaces
    const viewA = parser.createCamView(canvasBefore);
    const viewB = parser.createCamView(canvasAfter);
    const gpuA = G.WaffleCanvasGPU?.createCamSurface?.(canvasBefore, { alpha: true, onChange: scheduleDraw }) || null;
    const gpuB = G.WaffleCanvasGPU?.createCamSurface?.(canvasAfter, { alpha: false, onChange: scheduleDraw }) || null;

    function syncCamera(cam) {
      viewA.restoreCamera(cam);
      viewB.restoreCamera(cam);
      scheduleDraw();
    }

    function currentPair() {
      return state.pairs.find(p => p.id === state.selectedPairId) || state.pairs[0] || null;
    }

    function pairBox(pair) {
      if (!pair) return null;
      const boxOf = entry => entry?.bbox || entry?.contentBox || entry?.parsed?.contentBox || null;
      const ba = boxOf(pair.a), bb = boxOf(pair.b);
      if (ba && bb) return [Math.min(ba[0], bb[0]), Math.min(ba[1], bb[1]), Math.max(ba[2], bb[2]), Math.max(ba[3], bb[3])];
      return ba || bb || null;
    }

    function fitAll() {
      const box = pairBox(currentPair());
      if (!box) return;
      state.needsFit = !(canvasAfter.clientWidth > 0 && canvasAfter.clientHeight > 0);
      viewB.fit(box, 0.14);
      syncCamera(viewB.camera());
    }

    function flyToBox(box) {
      if (!box) return;
      const pad = 0.8;
      const expanded = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
      const cw = Math.max(1, canvasAfter.clientWidth || stage.clientWidth || 800);
      const ch = Math.max(1, canvasAfter.clientHeight || stage.clientHeight || 600);
      const target = G.WaffleNavCommon?.cameraFor
        ? G.WaffleNavCommon.cameraFor(expanded, cw, ch, viewB.camera(), { margin: 0.25 })
        : (() => { viewB.fit(expanded, 0.25); return viewB.camera(); })();
      if (G.WaffleCamera?.flyTo) {
        G.WaffleCamera.flyTo(target, {
          view: viewB,
          canvas: canvasAfter,
          redraw: () => { viewA.restoreCamera(viewB.camera()); scheduleDraw(); }
        });
      } else {
        syncCamera(target);
      }
    }

    function applyModeUi() {
      for (const [m] of MODES) root.classList.remove("mode-" + m);
      root.classList.add("mode-" + state.mode);
      modeSeg.select(state.mode);
      handle.hidden = state.mode !== "swipe";
      onionWrap.hidden = state.mode !== "overlay";
      xorKey.hidden = state.mode !== "xor";
      if (state.mode === "swipe") {
        panes.style.setProperty("--dv-swipe", (state.swipe * 100).toFixed(2) + "%");
        handle.setAttribute("aria-valuenow", String(Math.round(state.swipe * 100)));
      }
      if (state.blinkTimer) { G.clearInterval(state.blinkTimer); state.blinkTimer = null; }
      paneBefore.classList.remove("is-off");
      if (state.mode === "blink") {
        state.blinkOn = true;
        state.blinkTimer = G.setInterval(() => {
          state.blinkOn = !state.blinkOn;
          paneBefore.classList.toggle("is-off", !state.blinkOn);
        }, state.blinkMs);
      }
      scheduleDraw();
    }

    function setMode(m) {
      if (!MODES.some(([id]) => id === m)) return;
      state.mode = m;
      applyModeUi();
    }

    function colorFor(entry, fallbackIdx) {
      const c = entry?.pcbLayer && A()?.color?.(entry.pcbLayer);
      if (c) return c;
      const tokens = ["--accent", "--ok-ink", "--warning", "--danger"];
      return tokenColor(tokens[fallbackIdx % tokens.length], root) || "currentColor";
    }

    function syncOffscreens(w, h) {
      for (const c of [offA, offB, offDiff]) {
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      }
    }

    function boundedSize(canvas) {
      const MAX_BACKING = 4096;
      const cw = Math.max(1, Math.round(canvas.clientWidth || paneAfter.clientWidth || 600));
      const ch = Math.max(1, Math.round(canvas.clientHeight || paneAfter.clientHeight || 400));
      const dpr = Math.min(G.devicePixelRatio || 1, MAX_BACKING / Math.max(cw, ch));
      const bw = Math.max(1, Math.round(cw * dpr)), bh = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
      syncOffscreens(bw, bh);
      return { bw, bh, dpr };
    }

    const isNegativeCopper = entry => entry?.group === "Copper" && entry?.polarity === "Negative";

    function negativeBoundsFor(pair) {
      const profile = state.beforeEntries.find(e => e?.group === "Profile" && U().entryBox(e))
        || state.afterEntries.find(e => e?.group === "Profile" && U().entryBox(e));
      const boxes = [profile ? U().entryBox(profile) : null, U().entryBox(pair?.a), U().entryBox(pair?.b)].filter(Boolean);
      return U().unionBoxes(boxes);
    }

    function paintSingleCanvas(canvas, view, gpu, entry, cam, { transparent = false, color = null, clusterBox = null } = {}) {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const { bw, bh, dpr } = boundedSize(canvas);
      const bg = tokenColor("--canvas-bg", stage) || "#000000";
      const layerColor = color || colorFor(entry, 0);
      const alpha = transparent ? state.onion : 0.92;
      const negative = isNegativeCopper(entry);
      const negBounds = negative ? negativeBoundsFor(currentPair()) : null;
      const layers = (entry?.shapes?.length || negative)
        ? [{ visible: true, shapes: parser.flatShapes(entry?.shapes || []), color: layerColor, opacity: 1, negative, bounds: negBounds }]
        : [];
      const gpuDrawn = !!gpu?.render?.(layers, { ...cam, dpr }, { bg, transparent, alpha });

      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (gpuDrawn || transparent) {
        ctx.clearRect(0, 0, bw, bh);
      } else {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, bw, bh);
      }

      const mat = view.matrix(dpr);

      if (!gpuDrawn && (entry?.shapes?.length || negative)) {
        const viewport = parser.camViewportFor(bw, bh, mat);
        const drawn = parser.paintLayerBuffer(offACtx, bw, bh, mat, entry?.shapes || [], {
          viewport,
          color: layerColor,
          negative,
          bounds: negBounds
        });
        if (drawn) {
          ctx.globalAlpha = alpha;
          ctx.drawImage(offA, 0, 0);
        }
      }

      if (clusterBox) {
        ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
        const px = 1 / Math.max(0.1, Math.hypot(mat.a, mat.b));
        ctx.globalAlpha = 1;
        ctx.strokeStyle = tokenColor("--warning", stage) || "#f0c46a";
        ctx.lineWidth = 2.5 * px;
        ctx.strokeRect(clusterBox[0], clusterBox[1], clusterBox[2] - clusterBox[0], clusterBox[3] - clusterBox[1]);
      }
      ctx.restore();
    }

    function paintXorCanvas(canvas, view, gpu, pair, cam, clusterBox) {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const { bw, bh, dpr } = boundedSize(canvas);
      const bg = tokenColor("--canvas-bg", stage) || "#000000";
      const colorA = tokenColor("--danger", root) || "#f0706a";
      const colorB = tokenColor("--ok-ink", root) || "#9fe0b0";
      const colorMatch = tokenColor("--muted", root) || "#b9b9b9";
      const negA = isNegativeCopper(pair?.a), negB = isNegativeCopper(pair?.b);
      const negBounds = (negA || negB) ? negativeBoundsFor(pair) : null;
      const gpuPair = { a: { shapes: parser.flatShapes(pair?.a?.shapes) }, b: { shapes: parser.flatShapes(pair?.b?.shapes) } };
      const gpuDrawn = !(negA || negB) && !!gpu?.renderDiff?.(gpuPair, { ...cam, dpr }, {
        bg, colorA, colorB, colorMatch, matchAlpha: 0.28, diffAlpha: 0.95
      });

      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (gpuDrawn) {
        ctx.clearRect(0, 0, bw, bh);
      } else {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, bw, bh);
      }

      const mat = view.matrix(dpr);

      if (!gpuDrawn) {
        const viewport = parser.camViewportFor(bw, bh, mat);
        const hasA = !!(pair?.a?.shapes?.length || negA) && parser.paintLayerBuffer(offACtx, bw, bh, mat, pair?.a?.shapes || [], {
          viewport, monochrome: true, negative: negA, bounds: negA ? negBounds : null
        });
        const hasB = !!(pair?.b?.shapes?.length || negB) && parser.paintLayerBuffer(offBCtx, bw, bh, mat, pair?.b?.shapes || [], {
          viewport, monochrome: true, negative: negB, bounds: negB ? negBounds : null
        });

        // Matched region (dimmed reference context)
        if (hasA && hasB) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offA, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.drawImage(offB, 0, 0);
          offDiffCtx.fillStyle = colorMatch;
          offDiffCtx.fillRect(0, 0, bw, bh);
          ctx.globalAlpha = 0.28;
          ctx.drawImage(offDiff, 0, 0);
        }

        // Only in A
        if (hasA) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offA, 0, 0);
          if (hasB) {
            offDiffCtx.globalCompositeOperation = "destination-out";
            offDiffCtx.drawImage(offB, 0, 0);
          }
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.fillStyle = colorA;
          offDiffCtx.fillRect(0, 0, bw, bh);
          ctx.globalAlpha = 0.95;
          ctx.drawImage(offDiff, 0, 0);
        }

        // Only in B
        if (hasB) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offB, 0, 0);
          if (hasA) {
            offDiffCtx.globalCompositeOperation = "destination-out";
            offDiffCtx.drawImage(offA, 0, 0);
          }
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.fillStyle = colorB;
          offDiffCtx.fillRect(0, 0, bw, bh);
          ctx.globalAlpha = 0.95;
          ctx.drawImage(offDiff, 0, 0);
        }
      }

      if (clusterBox) {
        ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
        const px = 1 / Math.max(0.1, Math.hypot(mat.a, mat.b));
        ctx.globalAlpha = 1;
        ctx.strokeStyle = tokenColor("--warning", stage) || "#f0c46a";
        ctx.lineWidth = 2.5 * px;
        ctx.strokeRect(clusterBox[0], clusterBox[1], clusterBox[2] - clusterBox[0], clusterBox[3] - clusterBox[1]);
      }
      ctx.restore();
    }

    function scheduleDraw() {
      if (state.disposed || state.raf) return;
      state.raf = G.requestAnimationFrame(() => {
        state.raf = 0;
        if (!state.disposed) renderCanvases();
      });
    }

    function renderCanvases() {
      const pair = currentPair();
      const hasAny = !!pair;
      emptyStage.hidden = hasAny;
      if (!pair) return;

      const cam = viewB.camera();
      const activeCluster = state.clusters.find(c => c.id === state.selectedClusterId) || null;
      const box = activeCluster?.box || null;

      if (state.mode === "xor") {
        paintXorCanvas(canvasAfter, viewB, gpuB, pair, cam, box);
      } else {
        const distinctOverlay = state.mode === "overlay";
        const colorA = distinctOverlay ? (tokenColor("--danger", root) || colorFor(pair.a, 0)) : colorFor(pair.a, 0);
        const colorB = distinctOverlay ? (tokenColor("--ok-ink", root) || colorFor(pair.b, 1)) : colorFor(pair.b, 1);
        paintSingleCanvas(canvasBefore, viewA, gpuA, pair.a, cam, {
          transparent: distinctOverlay,
          color: colorA,
          clusterBox: box
        });
        paintSingleCanvas(canvasAfter, viewB, gpuB, pair.b, cam, {
          transparent: false,
          color: colorB,
          clusterBox: box
        });
      }

      const pt = state.pointer;
      coordsReadout.textContent = pt
        ? `X ${pt[0].toFixed(3)} mm · Y ${pt[1].toFixed(3)} mm · ${cam.scale.toFixed(1)} px/mm`
        : `${cam.scale.toFixed(1)} px/mm`;
    }

    function wireListboxKeys(listEl, onActivate) {
      listEl.addEventListener("keydown", e => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target !== e.currentTarget && e.target.closest?.("input,button,select,textarea")) return;
        const rows = [...listEl.querySelectorAll(":scope > .ui-row[data-row-id]")];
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
          onActivate(currentRow.dataset.rowId);
          return;
        } else return;
        e.preventDefault();
        e.stopPropagation();
        rows.forEach((r, i) => { r.tabIndex = i === nextIdx ? 0 : -1; });
        rows[nextIdx].focus({ preventScroll: true });
      });
    }

    function restoreListboxFocus(listEl, prevRowId) {
      if (!prevRowId) return;
      const rows = [...listEl.querySelectorAll(":scope > .ui-row[data-row-id]")];
      const match = rows.find(r => r.dataset.rowId === prevRowId) || rows.find(r => r.tabIndex === 0) || rows[0];
      if (!match) return;
      for (const r of rows) r.tabIndex = r === match ? 0 : -1;
      match.focus({ preventScroll: true });
    }

    wireListboxKeys(pairList, id => { if (id) void selectPair(id); });
    wireListboxKeys(clusterList, id => {
      const cl = state.clusters.find(c => c.id === id);
      if (!cl) return;
      state.selectedClusterId = cl.id;
      renderSidebar();
      flyToBox(cl.box);
      scheduleDraw();
    });

    function renderPairs() {
      const prevActive = doc.activeElement;
      const prevRowId = prevActive && pairList.contains(prevActive) ? prevActive.closest?.("[data-row-id]")?.dataset?.rowId || null : null;
      pairList.replaceChildren();
      if (!state.pairs.length) {
        pairList.append(kit.empty({ text: "No layers loaded." }));
        return;
      }
      const focusTargetId = currentPair()?.id || state.pairs[0]?.id || null;
      for (const pair of state.pairs) {
        let tone, badgeText = "Pending";
        if (!pair.a || !pair.b) { badgeText = pair.a ? "A only" : "B only"; tone = "warning"; }
        else if (pair.computing) { badgeText = "…"; }
        else if (pair.error) { badgeText = "Error"; tone = "danger"; }
        else if (pair.result) {
          if (pair.result.kind === "excellon") {
            const d = pair.result.drills;
            const diffs = (d.missing?.length || 0) + (d.extra?.length || 0) + (d.wrong?.length || 0);
            badgeText = diffs === 0 ? "Match" : `${diffs} diff`;
            tone = diffs === 0 ? "success" : "danger";
          } else {
            const r = pair.result.raw;
            const ok = (r?.xorArea || 0) === 0;
            badgeText = ok ? "Match" : `${((r?.maxDev || 0) * 1000).toFixed(0)} µm`;
            tone = ok ? "success" : "warning";
          }
        }
        const row = kit.row({
          title: pair.title,
          detail: `${pair.aName} ↔ ${pair.bName}`,
          meta: kit.badge(badgeText, tone),
          selected: pair.id === state.selectedPairId
        });
        row.dataset.rowId = pair.id;
        row.tabIndex = pair.id === focusTargetId ? 0 : -1;
        row.addEventListener("click", () => void selectPair(pair.id));
        pairList.append(row);
      }
      restoreListboxFocus(pairList, prevRowId);
    }

    function renderSidebar() {
      const prevActive = doc.activeElement;
      const prevClusterId = prevActive && clusterList.contains(prevActive) ? prevActive.closest?.("[data-row-id]")?.dataset?.rowId || null : null;
      const pair = currentPair();
      metricsBox.replaceChildren();
      clusterList.replaceChildren();
      inspectBox.replaceChildren();

      if (!pair) {
        statusBadge.textContent = "Idle";
        delete statusBadge.dataset.tone;
        metricsBox.append(kit.empty({ text: "Select a paired layer to inspect diff metrics." }));
        inspectBox.classList.add("is-empty");
        return;
      }

      if (pair.computing) {
        statusBadge.textContent = "Comparing…";
        statusBadge.dataset.tone = "info";
        metricsBox.append(kit.progress({ label: "Running XOR and Hausdorff comparison…" }));
        return;
      }

      const res = pair.result;
      const rows = [
        kit.propRow("Baseline (A)", pair.aName, { clip: true }),
        kit.propRow("Target (B)", pair.bName, { clip: true })
      ];

      if (pair.a && pair.b && res) {
        if (res.kind === "excellon" && res.drills) {
          const d = res.drills;
          const issues = (d.missing?.length || 0) + (d.extra?.length || 0) + (d.wrong?.length || 0);
          statusBadge.textContent = issues === 0 ? "Match" : WaffleI18n.plural(issues, "drill diff");
          statusBadge.dataset.tone = issues === 0 ? "success" : "danger";
          rows.push(
            kit.propRow("Matched holes", `${d.matched} / ${d.ref}`),
            kit.propRow("Missing / extra", `${d.missing.length} / ${d.extra.length}`),
            kit.propRow("Max pos dev", `${(d.maxPosDev * 1000).toFixed(1)} µm`),
            kit.propRow("Max dia dev", `${(d.maxDiaDev * 1000).toFixed(1)} µm`)
          );
        } else if (res.raw) {
          const r = res.raw;
          const exact = r.xorArea === 0;
          const hausdorffUm = Number.isFinite(r.maxDev) ? (r.maxDev * 1000).toFixed(1) + " µm" : "—";
          statusBadge.textContent = exact ? "Exact match" : `XOR ${r.xorArea.toFixed(3)} mm²`;
          statusBadge.dataset.tone = exact ? "success" : "warning";
          rows.push(
            kit.propRow("Hausdorff maxDev", hausdorffUm),
            kit.propRow("XOR area", `${r.xorArea.toFixed(4)} mm²`),
            kit.propRow("Only A / only B", `${r.onlyA.toFixed(4)} / ${r.onlyB.toFixed(4)} mm²`),
            kit.propRow("Flashes M/E", `${res.flashes?.missing?.length || 0} / ${res.flashes?.extra?.length || 0}`)
          );
        }
      } else if (pair.error) {
        statusBadge.textContent = "Compare failed";
        statusBadge.dataset.tone = "danger";
        rows.push(kit.propRow("Error", pair.error));
      } else {
        statusBadge.textContent = pair.a ? "Only in A" : "Only in B";
        statusBadge.dataset.tone = "warning";
      }
      metricsBox.append(...rows);

      state.clusters = buildClusters(pair);
      if (!state.clusters.length) {
        const emptyText = pair.error ? "Comparison failed for this layer."
          : pair.a && pair.b ? "No geometric discrepancies detected." : "Layer missing on one side.";
        clusterList.append(kit.empty({ text: emptyText }));
      } else {
        const focusClusterId = state.clusters.some(c => c.id === state.selectedClusterId) ? state.selectedClusterId : state.clusters[0]?.id;
        for (const cl of state.clusters) {
          const row = kit.row({
            title: cl.kind,
            detail: cl.label,
            meta: cl.areaMm2 ? kit.badge(cl.areaMm2.toFixed(3) + " mm²", "warning") : undefined,
            selected: cl.id === state.selectedClusterId
          });
          row.dataset.rowId = cl.id;
          row.tabIndex = cl.id === focusClusterId ? 0 : -1;
          row.addEventListener("click", () => {
            state.selectedClusterId = cl.id;
            renderSidebar();
            flyToBox(cl.box);
            scheduleDraw();
          });
          clusterList.append(row);
        }
        restoreListboxFocus(clusterList, prevClusterId);
      }

      const sel = state.clusters.find(c => c.id === state.selectedClusterId);
      if (!sel) {
        inspectBox.classList.add("is-empty");
        inspectBox.append(kit.empty({ text: "Click a discrepancy cluster above to fly the camera to it." }));
      } else {
        inspectBox.classList.remove("is-empty");
        inspectBox.append(
          kit.propRow("Cluster", sel.kind),
          kit.propRow("Bounds X", `${sel.box[0].toFixed(3)} .. ${sel.box[2].toFixed(3)} mm`),
          kit.propRow("Bounds Y", `${sel.box[1].toFixed(3)} .. ${sel.box[3].toFixed(3)} mm`)
        );
      }
    }

    // One load at a time for each side, and the comparisons of the pairs that are listed. What takes its place, and
    // closing the view, ends a load or a comparison.
    const work = { before: new AbortController(), after: new AbortController(), pairs: new AbortController() };
    function begin(key) {
      work[key].abort();
      work[key] = new AbortController();
      return work[key].signal;
    }

    async function computePair(pair) {
      if (!pair || !pair.a || !pair.b || pair.result || pair.computing) return;
      pair.computing = true;
      pair.error = null;
      renderPairs();
      if (pair.id === state.selectedPairId) renderSidebar();
      try {
        const box = pairBox(pair);
        const span = box ? Math.max(box[2] - box[0], box[3] - box[1]) : 10;
        const pixel = Math.max(0.01, Math.min(0.05, +(span / 1200).toFixed(4)));
        const refNegative = isNegativeCopper(pair.a), outNegative = isNegativeCopper(pair.b);
        const bounds = (refNegative || outNegative) ? negativeBoundsFor(pair) : null;
        pair.result = await G.WaffleGerberJobs.compare(pair.a, pair.b, { kind: pair.kind, pixel, refNegative, outNegative, bounds }, { signal: work.pairs.signal });
      } catch (e) {
        pair.error = e?.message || String(e);
      } finally {
        pair.computing = false;
        if (!state.disposed) {
          renderPairs();
          if (pair.id === state.selectedPairId) renderSidebar();
        }
      }
    }

    async function selectPair(pairId) {
      state.selectedPairId = pairId;
      state.selectedClusterId = null;
      const pair = currentPair();
      renderPairs();
      renderSidebar();
      fitAll();
      if (pair) await computePair(pair);
    }

    function rebuildPairs() {
      begin("pairs");
      state.pairs = pairEntries(state.beforeEntries, state.afterEntries);
      const existing = state.selectedPairId && state.pairs.find(p => p.id === state.selectedPairId);
      if (!existing || (!existing.a || !existing.b)) {
        const matched = state.pairs.find(p => p.a && p.b);
        state.selectedPairId = (matched || existing || state.pairs[0])?.id || null;
      }
      state.selectedClusterId = null;
      badgeA.textContent = state.beforeLabel;
      badgeB.textContent = state.afterLabel;
      captionBefore.textContent = state.beforeLabel;
      captionAfter.textContent = state.afterLabel;
      summaryText.textContent = `${state.pairs.length} layer${state.pairs.length === 1 ? "" : "s"}`;
      renderPairs();
      renderSidebar();
      fitAll();
      const first = currentPair();
      if (first) void computePair(first);
    }

    function swapSets() {
      begin("before");
      begin("after");
      [state.beforeEntries, state.afterEntries] = [state.afterEntries, state.beforeEntries];
      [state.beforeLabel, state.afterLabel] = [state.afterLabel, state.beforeLabel];
      rebuildPairs();
    }

    const target = {}; // for each side: whether the open board is still what its newest load is made of
    async function loadPcbAs(sideKey = "before", opts = {}) {
      const signal = begin(sideKey);
      let current = target[sideKey] = U().captureTarget();
      const fab = FAB() || await G.WaffleLazy?.need?.("WaffleFabOutputs");
      if (state.disposed || signal.aborted || !current()) return [];
      const host = G.WaffleNavHost;
      // A move in the hand goes back first; a drop that waits for the router lands, which is a new revision to hold.
      host?.putMoveBack?.();
      current = target[sideKey] = U().captureTarget();
      const project = opts.project || host?.project?.() || state.project;
      const hostDoc = host?.doc?.()?.kind === "pcb" ? host.doc() : null;
      const doc = opts.doc || (hostDoc && (!project?.documents || project.documents.includes(hostDoc)) ? hostDoc : null)
        || (state.pcbDoc && project?.documents?.includes(state.pcbDoc) ? state.pcbDoc : null)
        || project?.documents?.find?.(d => d.kind === "pcb");
      if (!project || !doc) {
        G.WaffleNavHost?.info?.("Open a PCB document first to compare against PCB outputs.");
        return [];
      }
      state.project = project;
      state.pcbDoc = doc;
      const pkg = fab.build(project, doc, opts.fabOptions);
      const cam = (pkg?.files || []).filter(f => parser.isFabCamFile(f));
      return loadFilesFor(sideKey, cam, doc.name + " (PCB)", { signal, current });
    }

    async function loadFilesFor(sideKey, items, label, opts = {}) {
      const signal = opts.signal ?? begin(sideKey);
      const isStale = () => state.disposed || signal.aborted || opts.current?.() === false;
      if (isStale()) return [];
      const out = await U().parseCamItems(items, { filterNonCam: !!opts.filterNonCam, signal, isStale });
      if (out.stale || isStale()) return [];
      U().reportLoadOutcome(out, !!opts.filterNonCam);
      if (!out.parsed.length) return [];
      if (sideKey === "before") {
        state.beforeEntries = out.parsed;
        state.beforeLabel = label || (WaffleI18n.plural(out.parsed.length, "file") + " (A)");
      } else {
        state.afterEntries = out.parsed;
        state.afterLabel = label || (WaffleI18n.plural(out.parsed.length, "file") + " (B)");
      }
      rebuildPairs();
      return out.parsed;
    }

    async function loadFileListFor(list, sideKey, opts = {}) {
      let { signal } = work[sideKey];
      const res = await U().readFileList(list, {
        routeDesigns: !!opts.routeDesigns,
        onStart: () => { signal = begin(sideKey); },
        isStale: () => state.disposed || signal.aborted,
        errPrefix: "Couldn’t read files"
      });
      if (res.done) return;
      const lbl = res.list[0].name + (res.list.length > 1 ? ` +${res.list.length - 1}` : "");
      await loadFilesFor(sideKey, res.loaded, lbl, { filterNonCam: true, signal });
    }

    async function handleInput(input, sideKey) {
      const list = [...(input.files || [])];
      input.value = "";
      await loadFileListFor(list, sideKey);
    }

    fileInputA.addEventListener("change", () => void handleInput(fileInputA, "before"));
    fileInputB.addEventListener("change", () => void handleInput(fileInputB, "after"));

    // Drag and drop fabrication files/ZIPs directly onto Baseline A or Target B panes
    const wireDrop = (target, resolveSide) => {
      target.addEventListener("dragover", e => { e.preventDefault(); });
      target.addEventListener("drop", async e => {
        e.preventDefault();
        e.stopPropagation();
        const list = [...(e.dataTransfer?.files || [])];
        await loadFileListFor(list, resolveSide(), { routeDesigns: true });
      });
    };
    wireDrop(paneBefore, () => "before");
    wireDrop(paneAfter, () => state.beforeEntries.length ? "after" : "before");
    wireDrop(stage, () => state.beforeEntries.length ? "after" : "before");

    // Pan/zoom + synchronized view bindings on both canvases using WafflePointerDrag
    const releases = [];
    for (const [c, v] of [[canvasBefore, viewA], [canvasAfter, viewB]]) {
      const rel = G.WaffleCanvasInput?.registerView?.({
        canvas: c,
        view: v,
        input: {
          navigation: true,
          active: () => !state.disposed && root.isConnected,
          point: (x, y) => { const r = c.getBoundingClientRect(); return v.screenToWorld([x - r.left, y - r.top]); },
          screen: q => v.worldToScreen(q),
          host: { currentId: () => ID, tool: () => "pan", hit: () => ({ doc: { id: ID, kind: "gerber-diff" } }), act: () => {} },
          frame: () => syncCamera(v.camera()),
          hold: () => true,
          zoom: () => {}
        }
      });
      if (rel) releases.push(rel);

      c.addEventListener("contextmenu", e => e.preventDefault());
      c.addEventListener("pointermove", e => {
        const r = c.getBoundingClientRect();
        state.pointer = v.screenToWorld([e.clientX - r.left, e.clientY - r.top]);
        const cam = v.camera();
        coordsReadout.textContent = `X ${state.pointer[0].toFixed(3)} mm · Y ${state.pointer[1].toFixed(3)} mm · ${cam.scale.toFixed(1)} px/mm`;
      });
      c.addEventListener("pointerdown", e => {
        if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
        e.preventDefault();
        c.focus({ preventScroll: true });
        let lastX = e.clientX, lastY = e.clientY;
        G.WafflePointerDrag.follow(c, e, {
          move: me => {
            const dx = me.clientX - lastX, dy = me.clientY - lastY;
            lastX = me.clientX;
            lastY = me.clientY;
            v.pan(dx, dy);
            syncCamera(v.camera());
          }
        });
      });
      c.addEventListener("wheel", e => {
        U().handleWheel(e, v, c, () => syncCamera(v.camera()));
      }, { passive: false });
    }

    // Swipe divider drag & keyboard
    handle.addEventListener("pointerdown", e => {
      e.preventDefault();
      G.WafflePointerDrag.follow(handle, e, {
        move: me => {
          const r = panes.getBoundingClientRect();
          state.swipe = Math.min(1, Math.max(0, (me.clientX - r.left) / Math.max(1, r.width)));
          panes.style.setProperty("--dv-swipe", (state.swipe * 100).toFixed(2) + "%");
          handle.setAttribute("aria-valuenow", String(Math.round(state.swipe * 100)));
        }
      });
    });
    handle.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const step = { ArrowLeft: -0.02, ArrowRight: 0.02, PageDown: -0.1, PageUp: 0.1 }[e.key];
      if (e.key === "Home" || e.key === "End") state.swipe = e.key === "Home" ? 0 : 1;
      else if (step) state.swipe = Math.min(1, Math.max(0, state.swipe + step));
      else return;
      e.preventDefault();
      e.stopPropagation();
      panes.style.setProperty("--dv-swipe", (state.swipe * 100).toFixed(2) + "%");
      handle.setAttribute("aria-valuenow", String(Math.round(state.swipe * 100)));
    });

    root.addEventListener("keydown", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.closest?.("input,textarea,select")) return;
      if (e.key === "f" || e.key === "F" || e.key === "Home") { e.preventDefault(); e.stopPropagation(); fitAll(); }
    });

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (state.needsFit && canvasAfter.clientWidth > 0 && canvasAfter.clientHeight > 0 && currentPair()) fitAll();
      else scheduleDraw();
    }) : null;
    ro?.observe(stage);

    const stopTheme = U().watchTheme(doc, () => scheduleDraw());

    applyModeUi();
    renderPairs();
    renderSidebar();

    function syncActions() {
      const pcbAvailable = hasOpenPcb(state.project, state.pcbDoc);
      loadRefPcbBtn.hidden = !pcbAvailable;
      closeDiffBtn.hidden = !state.standalone;
    }

    function exitStandalone() {
      if (!state.standalone) return;
      state.standalone = false;
      const host = G.WaffleNavHost;
      if (!state.project) state.project = host?.project?.() || null;
      if (!state.pcbDoc && host?.doc?.()?.kind === "pcb") state.pcbDoc = host.doc();
      syncActions();
      syncStandaloneChrome();
    }

    function focus() {
      if (!state.disposed && canvasAfter.isConnected) canvasAfter.focus({ preventScroll: true });
    }

    async function apply(opts = {}) {
      if (typeof opts.standalone === "boolean") state.standalone = opts.standalone;
      if (opts.project) { state.project = opts.project; state.standalone = false; }
      if (opts.doc) { state.pcbDoc = opts.doc; state.standalone = false; }
      const pcbAvailable = hasOpenPcb(state.project, state.pcbDoc);
      syncActions();
      syncStandaloneChrome();
      if (opts.mode) setMode(opts.mode);
      // A newer load or swap on either side supersedes this pairing, and so does an edit of the board while side A is made
      // of it. A side that could not be read is shown empty, never as what an earlier comparison left there.
      const later = work.after.signal;
      const before = opts.beforeEntries?.length ? opts.beforeEntries : opts.beforeFiles;
      const after = opts.afterEntries?.length ? opts.afterEntries : opts.afterFiles;
      const fromBoard = !before?.length && (opts.vsPcb === true || (opts.vsPcb !== false && !state.beforeEntries.length)) && pcbAvailable;
      if (before?.length || fromBoard) {
        const loading = fromBoard ? loadPcbAs("before", opts) : loadFilesFor("before", before, opts.beforeLabel), {signal} = work.before;
        const read = await loading;
        if (signal.aborted || fromBoard && !target.before()) return;
        if (!read.length) { state.beforeEntries = []; state.beforeLabel = "Baseline (A)"; rebuildPairs(); }
      }
      if (state.disposed || later.aborted || !after?.length) return;
      const loading = loadFilesFor("after", after, opts.afterLabel), {signal} = work.after;
      if ((await loading).length || signal.aborted) return;
      state.afterEntries = [];
      state.afterLabel = "Target (B)";
      rebuildPairs();
    }

    function dispose() {
      state.disposed = true;
      for (const running of Object.values(work)) running.abort();
      if (state.raf) { G.cancelAnimationFrame(state.raf); state.raf = 0; }
      if (state.blinkTimer) { G.clearInterval(state.blinkTimer); state.blinkTimer = null; }
      ro?.disconnect();
      stopTheme();
      for (const rel of releases) rel();
      gpuA?.dispose?.();
      gpuB?.dispose?.();
    }

    return {
      root, canvasBefore, canvasAfter, viewA, viewB, apply, dispose, focus, exitStandalone,
      setMode, selectPair, flyToBox, fitAll, swapSets, loadPcbAs, loadFilesFor,
      composite: (which = "after") => {
        if (!state.disposed) renderCanvases();
        const targetGpu = which === "before" ? gpuA : gpuB;
        const targetCanvas = which === "before" ? canvasBefore : canvasAfter;
        return (targetGpu?.status?.()?.renderer === "gpu" && targetGpu.composite?.()) || targetCanvas;
      },
      renderer: () => (gpuB?.status?.()?.renderer === "gpu" ? "gpu" : "2d"),
      state: () => state
    };
  }

  async function open(options = {}) {
    const focusMoved = G.WaffleNavHost.watchFocus();
    let opened = null;
    const current = U()?.captureTarget(!options.standalone && options.vsPcb !== false);
    await G.WaffleLazy?.need?.(["WaffleGerberJobs", "WaffleDocViews", "WaffleCamera", "WaffleCanvasInput", "WaffleFabOutputs", "WaffleUIKit"]);
    if (current && !current()) return null;
    G.WaffleStartPage?.close?.();
    const moved = focusMoved();
    G.WaffleDocViews.open(ID, {
      title: options.title || "Gerber diff",
      tip: "Compare Gerber and Excellon layers visually",
      icon: "branch",
      mount: box => { instance = mount(box, options); },
      onShow: () => {
        syncStandaloneChrome();
        opened?.focus();
      },
      onHide: () => {
        syncStandaloneChrome();
      },
      onClose: detail => {
        const wasStandalone = !!instance?.state?.()?.standalone;
        instance?.dispose();
        instance = null;
        syncStandaloneChrome();
        if (wasStandalone && detail?.reason !== "replace") U().scheduleStandaloneReturn("gerber-viewer", () => !!instance);
      }
    });
    opened = instance;
    if (!opened) return null;
    syncStandaloneChrome();
    if (!moved) opened.focus();
    await opened.apply(options);
    return instance === opened ? opened : null;
  }

  function close() {
    G.WaffleDocViews?.close?.(ID);
  }

  U()?.wireStandaloneHost?.("gerber-diff", () => instance, host => {
    const noProject = host.isStarter?.() === true;
    void open({ vsPcb: !noProject, standalone: noProject });
  });

  return Object.freeze({
    open,
    close,
    pairEntries,
    buildClusters,
    current: () => instance
  });
})();
