"use strict";
// WaffleCanvasGPUPref: which renderer draws the board and schematic views (canvas-gpu.js, sch-gpu-canvas.js,
// canvas-gpu-core.js; docs/design/gpu-renderer.md).
// Loaded by a PCB/schematic view or Preferences › Display and energy › Renderer (key display.renderer):
//   "auto"  Automatic: the GPU (WebGL2) where it is hardware-accelerated, else 2D
//   "gpu"   the GPU wherever WebGL2 exists, a software rasterizer included
//   "2d"    the 2D canvas renderer
// The 2D renderer also draws print, export, previews and thumbnails whatever the choice, and stays the
// fallback (no WebGL2, a lost context that does not come back, too little GPU memory, an error).
// Software rasterizers are told apart by their renderer string (WEBGL_debug_renderer_info: SwiftShader,
// llvmpipe, Microsoft Basic Render Driver, ...) and by failIfMajorPerformanceCaveat. canvas-gpu.js loads
// only when the decision is to use it. Without a page (headless, MCP) nothing here runs: boards stay 2D.
globalThis.WaffleCanvasGPUPref = (() => {
  const G = globalThis, KEY = "display.renderer", OLD = "experimental.gpuBoard", MODES = ["auto", "gpu", "2d"];
  // Automatic picks the GPU on hardware-accelerated WebGL2 (docs/design/gpu-renderer.md "Default").
  const AUTO_GPU = true;
  const SOFT = /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render|mesa offscreen|gdi generic|microsoft basic/i;
  const probes = new Map(), pending = new Map(), requested = new Set(), loadFailures = new Map();
  let cached = null;
  const mode = () => { let v; try { v = G.WafflePrefs?.get?.(KEY); } catch {} return MODES.includes(v) ? v : "auto"; };
  const visible = () => G.WafflePower?.visible?.() ?? G.document?.visibilityState !== "hidden";
  // Automatic leaves adapter selection power-aware. Only an explicit GPU setting requests high performance.
  const powerFor = m => m === "gpu" ? "high-performance" : "low-power";
  // The two power hints may resolve to different adapters. Probe each once, on screen.
  function probe(m = mode()) {
    const powerPreference = powerFor(m);
    const result = {webgl2: false, software: false, device: ""};
    if (m === "2d" || !visible()) return result;
    if (probes.has(powerPreference)) return probes.get(powerPreference);
    probes.set(powerPreference, result);
    const strict = m === "auto";
    let gl;
    try {
      const doc = G.document;
      if (!doc || typeof G.WebGL2RenderingContext !== "function") return result;
      const canvas = doc.createElement("canvas");
      canvas.width = canvas.height = 1;
      gl = canvas.getContext("webgl2", {powerPreference, failIfMajorPerformanceCaveat: strict});
      if (!gl || gl.isContextLost()) return result;
      try {
        const info = gl.getExtension("WEBGL_debug_renderer_info");
        result.device = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
      } catch { if (strict) return result; }
      result.webgl2 = !gl.isContextLost();
      result.software = SOFT.test(result.device);
    } catch {} finally {
      try { gl?.getExtension("WEBGL_lose_context")?.loseContext(); }
      catch { if (strict) result.webgl2 = false; }
    }
    return result;
  }
  // Reason says why the 2D renderer is used or why the board view is paused.
  function decision(allowProbe = false) {
    const m = mode();
    const paused = m !== "2d" && !visible();
    if (!paused && cached?.mode === m) return cached;
    const powerPreference = powerFor(m);
    const options = {mode: m, powerPreference, use: false, reason: "", device: "", software: false};
    if (paused) return {...options, reason: "the editor window is hidden"};
    if (m === "2d") return cached = {...options, reason: "Preferences › Display › Renderer is set to 2D"};
    if (!allowProbe && !probes.has(powerPreference)) return {...options, reason: "no PCB view has requested this renderer"};
    const p = probe(m), out = {...options, device: p.device, software: p.software};
    if (!p.webgl2) out.reason = m === "auto" ? "hardware-accelerated WebGL2 is not available here" : "WebGL2 is not available here";
    else if (m === "gpu") out.use = true;
    else if (p.software) out.reason = "WebGL2 is not hardware-accelerated here (" + (p.device || "software renderer") + ")";
    else if (!AUTO_GPU) out.reason = "Automatic uses the 2D renderer in this version";
    else out.use = true;
    return cached = out;
  }
  function cancel() {
    for (const stop of pending.values()) stop();
    pending.clear();
  }
  const redraw = () => G.WaffleNavHost?.redraw?.(true);
  const rendererFor = kind => WaffleCanvas.rendererFor(kind) || (kind === "pcb" ? G.WaffleCanvasGPU : null);
  const loadedRenderers = () => {
    const list = WaffleCanvas.renderers();
    if (list?.length) return list;
    return G.WaffleCanvasGPU ? [G.WaffleCanvasGPU] : [];
  };
  // Requested by an onscreen editor pane (board or schematic). Paint its first 2D frame before probing for a GPU.
  function requestKind(needed, kind) {
    const m = mode(), L = G.WaffleLazy;
    const name = L?.forAction?.("gpu-renderer", kind)?.[0] || (kind === "pcb" ? "WaffleCanvasGPU" : null);
    if (!L || !name || G[name] || rendererFor(kind) || pending.has(kind) || requested.has(kind) || loadFailures.has(kind) || !visible() || m === "2d" || (cached?.mode === m && !cached.use) || !needed()) return;
    const start = () => {
      pending.delete(kind);
      if (!visible() || !needed() || !decision(true).use) return;
      requested.add(kind);
      loadFailures.delete(kind);
      L.need(name).then(() => {
        if (visible() && needed()) redraw();
      }).catch(e => {
        loadFailures.set(kind, "the GPU renderer could not be loaded" + (e?.message ? ": " + e.message : ""));
        if (visible() && needed()) redraw();
        /* silent: optional-cache */
      });
    };
    const idle = G.WaffleIdle;
    if (idle) {
      const id = idle.idle(start, {timeout: 300});
      pending.set(kind, () => idle.cancel(id));
    } else start();
  }
  const request = needsBoard => requestKind(needsBoard, "pcb");
  const requestSchematic = needsSchematic => requestKind(needsSchematic, "schematic");
  // One line for Preferences and About: "GPU (WebGL2, Apple M2)" or "2D: <reason>".
  function describe() {
    const m = mode();
    if (m === "2d") return "2D: " + decision().reason;
    if (!visible()) return "Paused while the editor window is hidden";
    if (!probes.has(powerFor(m))) return "No PCB view is using a renderer";
    const sBoard = rendererFor("pcb")?.status?.(), sSch = rendererFor("schematic")?.status?.();
    const kind = G.WaffleNavHost?.doc?.()?.kind;
    const schActive = kind === "schematic", boardActive = kind === "pcb" || kind === "panel";
    const activeFail = schActive ? loadFailures.get("schematic") : boardActive ? loadFailures.get("pcb") : null;
    if (activeFail) return "2D: " + activeFail;
    const s = (schActive && sSch) || (boardActive && sBoard) || (sSch?.shown ? sSch : null) || (sBoard?.shown ? sBoard : null) || sBoard || sSch;
    const d = decision();
    const gpu = s ? s.renderer === "gpu" : (!loadFailures.size && d.use);
    const device = s?.device || d.device;
    const failMsg = loadFailures.values().next().value;
    return gpu ? "GPU (WebGL2" + (device ? ", " + device : "") + ")" : "2D: " + (s?.reason || failMsg || d.reason || "the GPU renderer is not in use");
  }
  // Read the existing decision without making a WebGL context or returning a device string.
  function diagnosticState() {
    const preference = mode();
    const known = cached?.mode === preference ? cached : null;
    const capability = preference === "2d" ? "disabled" : !known ? "unknown" :
      known.software ? "software" : known.use ? "available" : "unavailable";
    return {preference, capability};
  }
  function attach() {
    const P = G.WafflePrefs;
    if (!P?.registerPage) return false;
    // The experiment's switch (Preferences › Experimental) becomes Renderer: GPU once.
    try { if (P.get(OLD) === true && P.get(KEY) == null) P.set(KEY, "gpu"); if (P.get(OLD) != null) P.reset([OLD]); } catch {}
    P.registerPage({id: "display", title: "Display and energy", order: 3.2, keywords: "display renderer gpu webgl webgl2 2d canvas hardware acceleration graphics performance board schematic",
      render(c, api) {
        const g = api.group(c, "Board and schematic views");
        const row = api.el("div", "prf-row"); row.dataset.search = "renderer gpu webgl 2d canvas hardware acceleration graphics board schematic view";
        const label = api.el("label", "prf-label", "Renderer"); label.htmlFor = "prf-display-renderer";
        const sel = api.el("select", "ui-field"); sel.id = "prf-display-renderer";
        for (const [v, t] of [["auto", "Automatic"], ["gpu", "GPU (WebGL2)"], ["2d", "2D"]]) { const o = api.el("option", null, t); o.value = v; sel.append(o); }
        sel.value = mode();
        // What the renderer is doing now is a badge after the caption; its full description is the badge's tooltip.
        const now = G.WaffleUI.badge(""); now.id = "prf-display-renderer-now";
        const detail = api.el("span", "visually-hidden"); detail.id = now.id + "-detail";
        now.setAttribute("aria-hidden", "true"); // read as the select's description, not its name
        label.append(" ", now);
        const show = () => {
          const actual = describe();
          now.textContent = actual.startsWith("GPU (") ? "Using GPU (WebGL2)" :
            actual.startsWith("2D:") ? "Using 2D renderer" : actual;
          now.title = actual;
          detail.textContent = actual === now.textContent ? "" : actual;
        };
        sel.onchange = () => { P.set(KEY, sel.value); show(); setTimeout(show, 300); };
        const control = api.el("span", "prf-control"); control.append(sel);
        const help = api.el("small", "prf-help", "Automatic uses the GPU when hardware-accelerated. Exports and previews use 2D.");
        help.id = "prf-display-renderer-help"; sel.setAttribute("aria-describedby", help.id + " " + now.id + " " + detail.id);
        row.append(label, control, help, detail); g.append(row); show();
      }});
    const AUTO_HELP = {
      mac: "Automatic limits animation and background work while Low Power Mode is on.",
      windows: "Automatic limits animation and background work while energy saver or battery saver is on.",
      linux: "Automatic limits animation and background work in the Power Saver power mode.",
      "": "Automatic limits animation and background work while the system saves power. A browser does not report that, so here only Always turns it on."
    };
    const power = G.WafflePower;
    if (power && typeof power.mode === "function") P.registerPage({id: "energy", title: "Energy", order: 3.3, keywords: "energy efficiency power saving low power mode energy saver battery saver power saver animation background",
      render(c, api) {
        const g = api.group(c, "Efficiency"), row = api.el("div", "prf-row");
        row.dataset.search = "efficiency energy power saving low power mode energy saver battery saver power saver animation background";
        const label = api.el("label", "prf-label", "Efficiency mode"); label.htmlFor = "prf-energy-efficiency";
        const sel = api.el("select", "ui-field"); sel.id = "prf-energy-efficiency";
        for (const [v, t] of [["auto", "Automatic"], ["always", "Always"], ["off", "Off"]]) { const o = api.el("option", null, t); o.value = v; sel.append(o); }
        sel.value = power.mode();
        const now = G.WaffleUI.badge(""), show = () => { now.textContent = power.efficient() ? "In effect" : "Not in effect"; };
        now.setAttribute("aria-hidden", "true");
        label.append(" ", now);
        sel.onchange = () => { power.setMode(sel.value); show(); };
        const control = api.el("span", "prf-control"); control.append(sel);
        const help = api.el("small", "prf-help", AUTO_HELP[power.saver()] || AUTO_HELP[""]);
        help.id = "prf-energy-efficiency-help"; now.id = help.id + "-now"; sel.setAttribute("aria-describedby", help.id + " " + now.id);
        row.append(label, control, help); g.append(row); show();
      }});
    G.WafflePower?.onChange?.(s => { if (!s.visible) cancel(); });
    P.on(KEY, () => {
      cancel(); cached = null; requested.clear(); loadFailures.clear();
      const list = loadedRenderers();
      for (const r of list) r.refresh?.(true);
      if (!list.length && visible()) redraw();
    });
    return true;
  }
  if (!attach() && G.document) G.WaffleLazy?.need?.("WafflePrefs").then(attach, () => { /* silent: optional-cache */ });
  return Object.freeze({attach, key: KEY, modes: MODES, decision, describe, diagnosticState, probe, request, requestSchematic, autoGPU: AUTO_GPU});
})();
