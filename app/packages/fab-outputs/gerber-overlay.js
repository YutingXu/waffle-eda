"use strict";
// Live Gerber-over-PCB Overlay hooking host.addRenderer for both 2D and WebGL2 renderers.
// Converts Y-up CAM coordinates to Waffle Y-down PCB coordinates via WaffleFabOutputs.originFor.
globalThis.WaffleGerberOverlay = (() => {
  const G = globalThis;
  const P = () => G.WaffleGerberParser;
  const U = () => P()?.camUI;
  const K = () => G.WaffleUIKit;
  const FAB = () => G.WaffleFabOutputs;

  const state = {
    active: false,
    panelOpen: false,
    layers: [],       // { id, name, entry, color, opacity, visible }
    opacity: 0.72,
    blend: "tint",    // "tint" | "mismatch"
    originMode: "auto",
    dx: 0,
    dy: 0,
    project: null,
    doc: null,
    unread: 0         // messages of the last load about files that it could not read
  };

  let hostRef = null;
  let offUnreg = null;
  let panelUi = null;
  let fileInput = null;

  // Reusable offscreen buffers for compositing + mismatch mode
  let offA = null, offACtx = null;
  let offB = null, offBCtx = null;
  let offDiff = null, offDiffCtx = null;

  // Cached model/reference FabOutputs keyed per (doc.id, host.revision)
  let cache = { key: "", model: null, refByLayer: null };

  function ensureOffscreens(w, h) {
    if (!G.document?.createElement) return false;
    if (!offA) {
      offA = G.document.createElement("canvas");
      offACtx = offA.getContext("2d");
      offB = G.document.createElement("canvas");
      offBCtx = offB.getContext("2d");
      offDiff = G.document.createElement("canvas");
      offDiffCtx = offDiff.getContext("2d");
    }
    for (const c of [offA, offB, offDiff]) {
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
    }
    return !!(offACtx && offBCtx && offDiffCtx);
  }

  const stageNode = () => G.document?.getElementById("canvas-stage") || G.document?.documentElement;
  const tokenColor = prop => U().tokenColor(prop, stageNode());
  const layerColor = (info, idx = 0) => U().layerColor(info, idx, stageNode());

  function activeDocAndProject(targetDoc = null) {
    const host = hostRef || G.WaffleNavHost;
    const project = state.project || host?.project?.() || null;
    const doc = (targetDoc?.kind === "pcb" ? targetDoc : null)
      || (host?.doc?.()?.kind === "pcb" ? host.doc() : null)
      || state.doc
      || project?.documents?.find?.(d => d.kind === "pcb")
      || null;
    return { host, project, doc };
  }

  function ensureModelCache(withRef = false, targetDoc = null) {
    const fab = FAB();
    const { host, project, doc } = activeDocAndProject(targetDoc);
    if (!fab || !project || !doc || doc.kind !== "pcb") return null;
    const projKey = project.id || project.name || "";
    const rev = host?.revision?.() ?? doc._rev ?? "";
    const baseKey = projKey + ":" + doc.id + ":" + rev;
    if ((cache.key === baseKey || cache.key === baseKey + ":ref") && (!withRef || cache.refByLayer)) return cache;
    try {
      if (withRef) {
        const pkg = fab.build(project, doc);
        const byPcb = new Map();
        const byLayer = new Map();
        for (const f of pkg.files || []) {
          if (!P().isCamFilename(f.name) || typeof f.content !== "string") continue;
          const entry = P().parseFile(f.name, f.content);
          if (entry.pcbLayer && !byPcb.has(entry.pcbLayer)) byPcb.set(entry.pcbLayer, entry);
          if (entry.layer && !byLayer.has(entry.layer)) byLayer.set(entry.layer, entry);
        }
        cache = { key: baseKey + ":ref", model: pkg.model, byPcb, byLayer, refByLayer: true };
      } else {
        const model = fab.analyse(project, doc, {pourCheck: false});
        cache = { key: baseKey, model, byPcb: null, byLayer: null, refByLayer: false };
      }
      return cache;
    } catch {
      return null;
    }
  }

  function datumFor(model) {
    const fab = FAB();
    if (!model || !fab?.originFor) return [0, 0];
    return fab.originFor(model, { origin: state.originMode });
  }

  function mismatchColors() {
    return {
      gerberOnly: tokenColor("--danger") || layerColor({ pcbLayer: "Top" }, 3),
      pcbOnly: tokenColor("--accent") || layerColor({ pcbLayer: "Bottom" }, 0),
      match: tokenColor("--ok-ink") || layerColor({ pcbLayer: "Silk" }, 1)
    };
  }

  const isNegativeCopper = entry => entry?.group === "Copper" && entry?.polarity === "Negative";
  let hadGpuOverlay = false;

  function negativeBoundsFor(layer, model = null) {
    const profile = state.layers.find(l => l.entry?.group === "Profile" && U().entryBox(l.entry));
    const boxes = [profile ? U().entryBox(profile.entry) : null, U().entryBox(layer?.entry)].filter(Boolean);
    const box = U().unionBoxes(boxes);
    if (box) return box;
    if (model?.extents) {
      const [ox, oy] = datumFor(model), bx = model.extents;
      return [bx[0] - ox, oy - bx[3], bx[2] - ox, oy - bx[1]];
    }
    return null;
  }

  function camOverlayProvider(doc) {
    if (!state.active || !state.layers.length || doc?.kind !== "pcb" || doc.panelView != null) return null;
    const host = hostRef || G.WaffleNavHost, hd = host?.doc?.();
    if (hd && hd.kind !== "pcb" && doc.id === hd.id + ":view") return null;
    // WebGL2 renderCamOverlay does not yet invert negative copper planes; fall back to 2D paintLayerBuffer.
    if (state.layers.some(l => l.visible && isNegativeCopper(l.entry))) return null;
    const mc = ensureModelCache(state.blend === "mismatch", doc);
    const model = mc?.model;
    const [ox, oy] = datumFor(model);
    const visible = state.layers.filter(l => l.visible && l.entry?.shapes?.length), flat = P().flatShapes;
    if (state.blend === "mismatch" && mc?.refByLayer) {
      const [refOx, refOy] = FAB()?.originFor ? FAB().originFor(model, { origin: "auto" }) : [ox, oy];
      return {
        mode: "mismatch",
        opacity: state.opacity,
        offset: [ox + state.dx, oy + state.dy],
        refOffset: [refOx, refOy],
        colors: mismatchColors(),
        layers: visible.map(l => {
          const refEntry = (l.entry.pcbLayer && mc.byPcb?.get(l.entry.pcbLayer))
            || (l.entry.layer && mc.byLayer?.get(l.entry.layer))
            || null;
          return {
            shapes: flat(l.entry.shapes),
            refShapes: refEntry?.shapes?.length ? flat(refEntry.shapes) : null,
            color: l.color,
            opacity: l.opacity
          };
        })
      };
    }
    return {
      mode: "tint",
      opacity: state.opacity,
      offset: [ox + state.dx, oy + state.dy],
      layers: visible.map(l => ({
        shapes: flat(l.entry.shapes),
        color: l.color,
        opacity: l.opacity
      }))
    };
  }

  function registerGpuOverlay() {
    G.WaffleCanvasGPU?.setCamOverlay?.(camOverlayProvider);
  }

  // Draws Gerber overlay directly into the active 2D/WebGL2 editor overlay context.
  function drawGerberOverlay(ctx, renderDoc = null) {
    if (!state.active || !state.layers.length || !ctx?.canvas) return;
    const gpu = G.WaffleCanvasGPU;
    if (gpu?.overlays?.()) {
      if (gpu.hasActiveCamOverlay?.(renderDoc)) return;
      if (gpu.setCamOverlay) {
        registerGpuOverlay();
        if (gpu.hasActiveCamOverlay?.(renderDoc)) {
          (hostRef || G.WaffleNavHost)?.redraw?.();
          return;
        }
      }
    }
    const bw = ctx.canvas.width, bh = ctx.canvas.height;
    if (!(bw > 0) || !(bh > 0) || !ensureOffscreens(bw, bh)) return;

    const mc = ensureModelCache(state.blend === "mismatch", renderDoc);
    const model = mc?.model;
    const [ox, oy] = datumFor(model);
    const boardMat = ctx.getTransform();
    const camToCanvas = new DOMMatrix(boardMat).translate(ox + state.dx, oy + state.dy).scale(1, -1);
    const parser = P();
    const viewport = parser.camViewportFor(bw, bh, camToCanvas);

    if (state.blend === "mismatch" && mc?.refByLayer) {
      // PCB reference Gerbers were built with origin: "auto" (zero user nudge/originMode override),
      // so user dx/dy nudges and originMode changes move only the overlaid CAM against the fixed PCB.
      const [refOx, refOy] = FAB()?.originFor ? FAB().originFor(model, { origin: "auto" }) : [ox, oy];
      const pcbToCanvas = new DOMMatrix(boardMat).translate(refOx, refOy).scale(1, -1);
      const refViewport = parser.camViewportFor(bw, bh, pcbToCanvas);
      const { gerberOnly: gerberOnlyColor, pcbOnly: pcbOnlyColor, match: matchColor } = mismatchColors();
      for (const layer of state.layers) {
        const negG = isNegativeCopper(layer.entry);
        if (!layer.visible || (!layer.entry?.shapes?.length && !negG)) continue;
        const refEntry = (layer.entry.pcbLayer && mc.byPcb?.get(layer.entry.pcbLayer))
          || (layer.entry.layer && mc.byLayer?.get(layer.entry.layer))
          || null;
        const hasG = parser.paintLayerBuffer(offACtx, bw, bh, camToCanvas, layer.entry.shapes || [], {
          viewport, monochrome: true, negative: negG, bounds: negG ? negativeBoundsFor(layer, model) : null
        });
        if (!refEntry?.shapes?.length) {
          if (!hasG) continue;
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offA, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.fillStyle = gerberOnlyColor;
          offDiffCtx.fillRect(0, 0, bw, bh);
          blit(ctx, offDiff, state.opacity * layer.opacity);
          continue;
        }
        const hasP = parser.paintLayerBuffer(offBCtx, bw, bh, pcbToCanvas, refEntry.shapes, { viewport: refViewport, monochrome: true });
        if (!hasG && !hasP) continue;

        // Subtle matched copper context
        if (hasG && hasP) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offA, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.drawImage(offB, 0, 0);
          offDiffCtx.fillStyle = matchColor;
          offDiffCtx.fillRect(0, 0, bw, bh);
          blit(ctx, offDiff, state.opacity * layer.opacity * 0.25);
        }
        // Only in Gerber (missing on PCB)
        if (hasG) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offA, 0, 0);
          if (hasP) {
            offDiffCtx.globalCompositeOperation = "destination-out";
            offDiffCtx.drawImage(offB, 0, 0);
          }
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.fillStyle = gerberOnlyColor;
          offDiffCtx.fillRect(0, 0, bw, bh);
          blit(ctx, offDiff, Math.min(1, state.opacity * 1.15));
        }
        // Only on PCB (missing in Gerber)
        if (hasP) {
          offDiffCtx.setTransform(1, 0, 0, 1, 0, 0);
          offDiffCtx.globalCompositeOperation = "source-over";
          offDiffCtx.clearRect(0, 0, bw, bh);
          offDiffCtx.drawImage(offB, 0, 0);
          if (hasG) {
            offDiffCtx.globalCompositeOperation = "destination-out";
            offDiffCtx.drawImage(offA, 0, 0);
          }
          offDiffCtx.globalCompositeOperation = "source-in";
          offDiffCtx.fillStyle = pcbOnlyColor;
          offDiffCtx.fillRect(0, 0, bw, bh);
          blit(ctx, offDiff, Math.min(1, state.opacity * 1.15));
        }
      }
      return;
    }

    for (const layer of state.layers) {
      const neg = isNegativeCopper(layer.entry);
      if (!layer.visible || (!layer.entry?.shapes?.length && !neg)) continue;
      const drawn = parser.paintLayerBuffer(offACtx, bw, bh, camToCanvas, layer.entry.shapes || [], {
        viewport,
        color: layer.color,
        negative: neg,
        bounds: neg ? negativeBoundsFor(layer, model) : null
      });
      if (!drawn) continue;
      blit(ctx, offA, state.opacity * layer.opacity);
    }
  }

  function blit(ctx, src, alpha) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.drawImage(src, 0, 0);
    ctx.restore();
  }

  function invalidateOverlay(topologyChanged = false) {
    const host = hostRef || G.WaffleNavHost;
    G.WaffleNavCommon?.setChecked?.("gerber-overlay", state.active);
    host?.syncChecks?.();
    if (!host) return;
    registerGpuOverlay();
    const nowGpu = !!G.WaffleCanvasGPU?.hasActiveCamOverlay?.(activeDocAndProject().doc);
    if (topologyChanged || nowGpu || hadGpuOverlay) {
      hadGpuOverlay = nowGpu;
      host.redraw?.();
    } else host.invalidate?.({ overlay: true });
  }

  function autoAlignOutline() {
    const mc = ensureModelCache(false);
    const model = mc?.model;
    if (!model?.extents) return false;
    const boxOf = layer => U().entryBox(layer?.entry);
    const outline = state.layers.find(l => l.entry?.group === "Profile" || l.entry?.pcbLayer === "Mechanical")
      || state.layers.find(l => l.visible && boxOf(l))
      || state.layers.find(l => boxOf(l));
    const box = boxOf(outline) || U().unionBoxes(state.layers.map(boxOf).filter(Boolean));
    if (!box) return false;
    const [ox, oy] = datumFor(model);
    const bx = model.extents;
    const pcbCx = (bx[0] + bx[2]) / 2, pcbCy = (bx[1] + bx[3]) / 2;
    const camCx = (box[0] + box[2]) / 2, camCy = (box[1] + box[3]) / 2;
    state.dx = +(pcbCx - ox - camCx).toFixed(4);
    state.dy = +(pcbCy - oy + camCy).toFixed(4);
    refreshPanel();
    invalidateOverlay(false);
    return true;
  }

  function setEntries(entries) {
    const normalized = (entries || []).map((item, idx) => {
      const entry = item.entry || item;
      const name = item.name || String(entry.name || "layer").split("/").pop();
      return {
        id: "ov-" + idx + "-" + name,
        name,
        entry,
        color: item.color || layerColor(entry, idx),
        opacity: item.opacity ?? (entry.group === "Soldermask" ? 0.5 : 0.85),
        visible: item.visible !== false
      };
    });
    const wasActive = state.active;
    state.layers = normalized;
    state.active = normalized.length > 0;
    refreshPanel();
    invalidateOverlay(wasActive !== state.active);
  }

  // A load ends the one before it, its reads too. What it returns says whether this load is still wanted.
  let load = new AbortController(), target = null; // target: what the newest load is for
  function beginLoad() {
    load.abort();
    load = new AbortController();
    target = U()?.captureTarget();
    const {signal} = load;
    return Object.assign(() => !signal.aborted && (!target || target()), {signal});
  }
  async function loadRawFiles(items, current = beginLoad()) {
    const parser = P() || await G.WaffleLazy?.need?.("WaffleGerberParser");
    if (!parser?.camUI || !current()) return [];
    const out = await parser.camUI.parseCamItems(items, {signal: current.signal, isStale: () => !current()});
    if (!current()) return [];
    if (out.parsed.length) setEntries(out.parsed);
    state.unread = out.errors.length;
    (U() || parser.camUI)?.reportLoadOutcome?.(out, false);
    return out.parsed;
  }

  async function loadFileList(fileList) {
    const current = beginLoad();
    const parser = P() || await G.WaffleLazy?.need?.("WaffleGerberParser");
    if (!parser?.camUI || !current()) return [];
    const res = await parser.camUI.readFileList(fileList, {isStale: () => !current()});
    return res.done || !current() ? [] : loadRawFiles(res.loaded, current);
  }

  async function loadFromPCB(current = beginLoad()) {
    await G.WaffleLazy?.need?.(["WaffleFabOutputs", "WaffleGerberParser"]);
    if (!current()) return [];
    const { host, project, doc } = activeDocAndProject();
    // A move in the hand goes back first; a drop that waits for the router lands, which is a new revision to hold.
    host?.putMoveBack?.();
    target = U().captureTarget();
    if (!project || !doc) {
      G.WaffleNavHost?.info?.("Open a PCB layout to generate Gerber overlay layers.");
      return [];
    }
    const pkg = FAB().build(project, doc);
    const cam = (pkg?.files || []).filter(f => P().isCamFilename(f.name) && typeof f.content === "string");
    return loadRawFiles(cam, current);
  }

  // The panel is a card in the active canvas stage, placed clear of the canvas controls by the pane host
  // (WafflePaneHost.placeCard); it follows the active pane.
  const activeStage = () => G.WaffleNavHost.canvas().parentElement;

  function ensurePanel() {
    if (panelUi) return panelUi;
    const stage = activeStage();
    const kit = K();
    if (!stage || !kit) return null;

    fileInput = kit.el("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.accept = P()?.CAM_ACCEPT || ".gbr,.gtl,.gbl,.drl,.zip";
    fileInput.addEventListener("change", () => {
      if (fileInput.files?.length) void loadFileList(fileInput.files);
      fileInput.value = "";
    });

    const closeBtn = kit.closeButton(() => closePanel());
    const activeSwitch = kit.switchRow("Overlay visible", { checked: state.active });
    const activeInput = activeSwitch.querySelector("input");
    activeInput.addEventListener("change", () => {
      const prev = state.active;
      state.active = activeInput.checked;
      invalidateOverlay(prev !== state.active);
    });

    const modeSeg = kit.segmented([["tint", "Tint"], ["mismatch", "Mismatch (XOR)"]], {
      value: state.blend,
      size: "sm",
      label: "Overlay blend mode",
      onChange: v => {
        state.blend = v;
        invalidateOverlay(false);
      }
    });

    const originSel = kit.select([
      ["auto", "Board origin"],
      ["outline", "Lower-left outline"],
      ["absolute", "Design origin"]
    ], { value: state.originMode, label: "CAM origin" });
    originSel.addEventListener("change", () => {
      state.originMode = originSel.value;
      invalidateOverlay(false);
    });

    const opacitySlider = kit.slider({ value: Math.round(state.opacity * 100), min: 10, max: 100, label: "Overlay opacity" });
    opacitySlider.addEventListener("input", () => {
      state.opacity = Math.max(0.1, Math.min(1, Number(opacitySlider.value) / 100));
      invalidateOverlay(false);
    });

    // The offsets are kept in mm, and shown and typed in the project's unit.
    const U = Waffle.units, unit = U.normal(activeDocAndProject().host?.units?.()), step = unit === "mil" ? "any" : 0.05, increment = unit === "mil" ? 1 : 0.05;
    const offset = (key, label) => kit.stepper({ value: String(U.value(state[key], unit)), step, increment, unit, label });
    const dxStepper = offset("dx", "Datum X offset"), dyStepper = offset("dy", "Datum Y offset");
    const wireStep = (node, key) => {
      const inp = node.querySelector("input");
      const update = () => {
        const v = U.toMm(Number(inp?.value), unit);
        if (Number.isFinite(v)) { state[key] = v; invalidateOverlay(false); }
      };
      node.addEventListener("change", update);
      node.addEventListener("input", update);
    };
    wireStep(dxStepper, "dx");
    wireStep(dyStepper, "dy");

    const nudgeGrid = kit.el("div", "go-nudge");
    nudgeGrid.append(kit.propRow("ΔX", dxStepper), kit.propRow("ΔY", dyStepper));

    const layerList = kit.list([], { label: "Overlay layers" });
    layerList.classList.add("go-layer-list");

    const loadFilesBtn = kit.button("Open CAM…", { size: "sm", run: () => fileInput.click() });
    const loadPcbBtn = kit.button("Load PCB", { size: "sm", run: () => void loadFromPCB() });
    const alignBtn = kit.button("Auto-Align", { size: "sm", run: () => autoAlignOutline() });
    const resetNudgeBtn = kit.button("Zero offset", {
      size: "sm", variant: "quiet",
      run: () => { state.dx = 0; state.dy = 0; refreshPanel(); invalidateOverlay(false); }
    });

    const actionsBar = kit.toolbar([loadFilesBtn, loadPcbBtn, alignBtn, resetNudgeBtn], { label: "Overlay actions", wrap: true });

    async function inspect(diff) {
      const current = U().captureTarget(), layers = state.layers;
      const tool = await G.WaffleLazy?.need?.(diff ? "WaffleGerberDiff" : "WaffleGerberViewer");
      if (!state.panelOpen || !current() || layers !== state.layers) return;
      const entries = layers.map(l => l.entry);
      const {project, doc} = activeDocAndProject();
      return tool?.open?.({project, doc, ...(diff ? {afterEntries: entries} : {files: entries})});
    }
    const footViewerBtn = kit.button("Inspect in viewer…", {size: "sm", run: () => inspect(false)});
    const footDiffBtn = kit.button("Visual diff…", {size: "sm", run: () => inspect(true)});

    const panel = kit.panel({
      title: "Gerber overlay",
      actions: [closeBtn],
      foot: [footViewerBtn, footDiffBtn]
    });
    panel.classList.add("go-panel");
    panel.body.append(
      activeSwitch,
      actionsBar,
      kit.propRow("Mode", modeSeg),
      kit.propRow("Origin", originSel),
      kit.propRow("Opacity", opacitySlider),
      kit.section("Datum nudge", { quiet: true }, nudgeGrid),
      kit.section("Layers", { quiet: true }, layerList),
      fileInput
    );
    panel.hidden = true;
    stage.append(panel);
    G.WafflePaneHost.watchCard(panel, panel.body, { follow: true });

    panelUi = { panel, activeInput, modeSeg, originSel, opacitySlider, dxStepper, dyStepper, unit, layerList, footViewerBtn, footDiffBtn };
    return panelUi;
  }

  function refreshPanel() {
    if (!panelUi) return;
    const kit = K();
    panelUi.activeInput.checked = state.active;
    const blendModes = ["tint", "mismatch"];
    panelUi.modeSeg.select(blendModes.includes(state.blend) ? state.blend : null);
    panelUi.opacitySlider.value = String(Math.round(state.opacity * 100));
    panelUi.originSel.value = state.originMode;
    const dxInp = panelUi.dxStepper.querySelector("input");
    const dyInp = panelUi.dyStepper.querySelector("input");
    const show = v => String(Waffle.units.value(v, panelUi.unit));
    if (dxInp) dxInp.value = show(state.dx);
    if (dyInp) dyInp.value = show(state.dy);
    panelUi.footViewerBtn.disabled = !state.layers.length;
    panelUi.footDiffBtn.disabled = !state.layers.length;

    panelUi.layerList.replaceChildren();
    if (!state.layers.length) {
      panelUi.layerList.append(kit.empty({ text: "Open Gerber/Excellon files or a ZIP archive to overlay on this PCB." }));
      return;
    }
    for (const layer of state.layers) {
      const sw = kit.el("span", "gv-swatch");
      sw.style.setProperty("--swatch", layer.color);
      const vis = kit.checkbox("Toggle " + layer.name, { checked: layer.visible, hideLabel: true });
      const visInput = vis.querySelector("input");
      visInput.addEventListener("change", () => {
        layer.visible = visInput.checked;
        invalidateOverlay(false);
      });
      const well = kit.colorWell({ value: layer.color, label: layer.name + " colour" });
      well.addEventListener("input", () => {
        layer.color = well.value;
        sw.style.setProperty("--swatch", layer.color);
        invalidateOverlay(false);
      });
      const tools = kit.el("span", "gv-row-tools");
      tools.append(well, vis);
      panelUi.layerList.append(kit.row({
        title: layer.name,
        detail: layer.entry.pcbLayer || layer.entry.layer || "CAM",
        icon: sw,
        actions: [tools],
        reveal: false
      }));
    }
  }

  function openPanel() {
    const ui = ensurePanel();
    if (!ui) return;
    state.panelOpen = true;
    const stage = activeStage();
    if (ui.panel.parentElement !== stage) stage.append(ui.panel);
    ui.panel.hidden = false;
    refreshPanel();
    G.WafflePaneHost.placeCard(ui.panel);
  }

  function closePanel() {
    state.panelOpen = false;
    if (panelUi) panelUi.panel.hidden = true;
  }

  async function open(options = {}) {
    const current = beginLoad();
    await G.WaffleLazy?.need?.(["WaffleGerberParser", "WaffleFabOutputs", "WaffleUIKit"]);
    if (!current()) return;
    if (options.project) state.project = options.project;
    if (options.doc) state.doc = options.doc;
    ensureHook();
    if (options.entries?.length) setEntries(options.entries);
    else if (options.files?.length) await loadRawFiles(options.files, current);
    else if (options.fromPcb || (!state.layers.length && activeDocAndProject().doc)) {
      await loadFromPCB(current);
    }
    if (!current()) return;
    if (options.blend) state.blend = options.blend;
    if (options.originMode) state.originMode = options.originMode;
    if (Number.isFinite(options.dx)) state.dx = options.dx;
    if (Number.isFinite(options.dy)) state.dy = options.dy;
    if (options.showPanel !== false) openPanel();
    const prev = state.active;
    state.active = state.layers.length > 0 && options.active !== false;
    refreshPanel();
    invalidateOverlay(prev !== state.active);
    return api;
  }

  function setActive(on) {
    const prev = state.active;
    state.active = !!on && state.layers.length > 0;
    refreshPanel();
    invalidateOverlay(prev !== state.active);
  }

  function toggle() {
    if (!state.layers.length) {
      // Building the layers from the board takes a moment; say so, then say what was drawn.
      const host = hostRef || G.WaffleNavHost, hasBoard = !!activeDocAndProject().doc;
      if (hasBoard) host?.info?.("Loading Gerber overlay…");
      return void open({ showPanel: true }).then(opened => {
        if (!opened || state.unread) return; // the load has said what it could not read
        if (state.layers.length) host?.info?.("Gerber overlay: " + WaffleI18n.plural(state.layers.length, "layer") + " generated from this board.");
        else if (hasBoard) host?.info?.("This board has no Gerber layers to overlay.");
      }, error => host?.info?.("Gerber overlay failed: " + (error?.message || error)));
    }
    if (state.panelOpen && state.active) {
      setActive(false);
      closePanel();
    } else {
      setActive(true);
      openPanel();
    }
  }

  function syncVisibilityForDoc() {
    if (!panelUi) return;
    const host = hostRef || G.WaffleNavHost;
    const onPcb = !host?.doc?.() || host.doc().kind === "pcb";
    panelUi.panel.hidden = !(state.panelOpen && onPcb);
    if (!panelUi.panel.hidden) G.WafflePaneHost.placeCard(panelUi.panel);
  }

  function resetForProjectSwitch() {
    load.abort();
    const wasActive = state.active;
    state.layers = [];
    state.active = false;
    state.dx = 0;
    state.dy = 0;
    state.project = null;
    state.doc = null;
    cache = { key: "", model: null, byPcb: null, byLayer: null, refByLayer: false };
    closePanel();
    refreshPanel();
    invalidateOverlay(wasActive);
  }

  function ensureHook(host = G.WaffleNavHost) {
    registerGpuOverlay();
    if (!host?.addRenderer || offUnreg) return;
    hostRef = host;
    offUnreg = host.addRenderer(doc => (doc?.kind === "pcb" && state.active ? { overlay: ctx => drawGerberOverlay(ctx, doc) } : null));
    host.on?.("replace", detail => {
      if (!detail?.sameProject) {
        resetForProjectSwitch();
      } else {
        state.project = null;
        state.doc = null;
        cache = { key: "", model: null, byPcb: null, byLayer: null, refByLayer: false };
        refreshPanel();
        invalidateOverlay(false);
      }
    });
    host.on?.("document", () => {
      state.doc = null;
      syncVisibilityForDoc();
      refreshPanel();
      if (state.active) invalidateOverlay(true);
    });
    host.on?.("panes", () => {
      syncVisibilityForDoc();
      if (state.active) invalidateOverlay(false);
    });
  }

  registerGpuOverlay();

  G.WaffleNavCommon?.ready?.(host => {
    ensureHook(host);
    host.registerAction?.("gerber-overlay", () => toggle());
    G.WaffleNavCommon?.setChecked?.("gerber-overlay", state.active);
    host.syncChecks?.();
  });

  const api = Object.freeze({
    open,
    toggle,
    setActive,
    openPanel,
    closePanel,
    autoAlignOutline,
    setEntries,
    loadRawFiles,
    loadFromPCB,
    drawGerberOverlay,
    datumFor: model => datumFor(model),
    state: () => state
  });
  return api;
})();
