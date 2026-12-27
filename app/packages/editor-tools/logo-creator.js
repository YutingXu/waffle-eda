"use strict";

// Logo Creator: Place > Graphic / Logo from Image. Converts PNG, JPEG or SVG
// artwork into filled board regions, like Altium's PCB Logo Creator, with a
// live traced preview, minimum-feature checks against fabrication limits,
// multi-colour layer assignment and exposed-copper (copper + mask) output.
//
// The pure parts (process, build) run without a DOM; open(ctx) is the dialog.
// Output items are {kind:"graphic", points, closed:true, fill:true, width:0,
// layer, groupId}: one bridged ring per polygon so holes survive everywhere
// (canvas, Gerber G36 regions, KiCad gr_poly) and the artwork moves as one.
globalThis.WaffleLogo = (() => {
  const V = globalThis.WaffleVectorize;
  const A = () => globalThis.Waffle;
  const TARGETS = [
    {key: "Silk", label: "Top Overlay", layers: ["Silk"], limit: .15},
    {key: "Bottom silk", label: "Bottom Overlay", layers: ["Bottom silk"], limit: .15, bottom: true},
    {key: "Top", label: "Top Layer (copper)", layers: ["Top"], limit: .1},
    {key: "Bottom", label: "Bottom Layer (copper)", layers: ["Bottom"], limit: .1, bottom: true},
    {key: "Top mask", label: "Top Solder (mask opening)", layers: ["Top mask"], limit: .1},
    {key: "Bottom mask", label: "Bottom Solder (mask opening)", layers: ["Bottom mask"], limit: .1, bottom: true},
    {key: "Top+mask", label: "Top copper + mask opening (exposed copper)", layers: ["Top", "Top mask"], limit: .1},
    {key: "Bottom+mask", label: "Bottom copper + mask opening (exposed copper)", layers: ["Bottom", "Bottom mask"], limit: .1, bottom: true},
    {key: "Mechanical", label: "Mechanical 1", layers: ["Mechanical"], limit: 0}
  ];
  const target = key => TARGETS.find(t => t.key === key) || TARGETS[0];
  const VERTEX_WARNING = 20000;

  // ---------------------------------------------------------------------------
  // Tracing with fabrication checks.
  // o: {mode, threshold, invert, colors, smoothing, tolerance, minFeature (mm),
  //     width / height (mm, target ink extent; one sets both unless
  //     `stretch`), enforce (drop features below minimum)}
  // Returns {trace, scale:[sx, sy] (mm per px), bounds (px), size (mm), thin,
  // gaps, stats, warnings}.
  function process(img, o = {}) {
    const w = img.width, h = img.height, tol = o.tolerance ?? .6;
    let trace, mask = null;
    if (o.mode === "color") {
      trace = V.trace(img, {mode: "color", colors: o.colors || 3, smoothing: o.smoothing || 0, tolerance: tol, turdSize: 2, keepMask: true});
      mask = new Uint8Array(w * h);
      const bg = trace.layers.findIndex(l => l.background);
      for (let i = 0; i < mask.length; i++) mask[i] = trace.labels[i] !== 255 && trace.labels[i] !== bg ? 1 : 0;
    } else {
      const {field, level} = V.inkField(img, o);
      if (o.smoothing >= 1) V.blur(field, w, h, o.smoothing);
      mask = V.maskOf(field, level);
      trace = {width: w, height: h, polygons: null};
      trace.field = field; trace.level = level;
    }
    // Scale from the ink extent of a quick bounds pass over the mask.
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) if (mask[row + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    const empty = x1 < 0, bounds = empty ? [0, 0, w, h] : [x0, y0, x1 + 1, y1 + 1];
    const inkW = bounds[2] - bounds[0], inkH = bounds[3] - bounds[1];
    let sx = o.width > 0 ? o.width / inkW : o.height > 0 ? o.height / inkH : .05, sy = sx;
    if (o.stretch && o.width > 0 && o.height > 0) sy = o.height / inkH;
    const scale = [sx, sy], minPx = (o.minFeature || 0) / Math.min(sx, sy);
    // Features thinner than the minimum: ink that does not survive an opening.
    const feat = !empty && minPx > 1 ? V.features(mask, w, h, minPx / 2) : {thinCount: 0, gapCount: 0};
    const turd = Math.max(2, (minPx * minPx) / 2);
    if (o.mode !== "color") {
      let field = trace.field;
      if (o.enforce && feat.opened) {
        // Rebuild the field from the opened mask, keeping anti-aliased edges
        // where the ink survived.
        field = new Uint8Array(field);
        for (let i = 0; i < field.length; i++) if (mask[i] && !feat.opened[i]) field[i] = 0;
      }
      trace = {...V.traceField(field, w, h, trace.level, {tolerance: tol, turdSize: turd, copy: false}), field: undefined};
    } else if (o.enforce || turd > 2) {
      for (const l of trace.layers) l.polygons = l.polygons.filter(p => Math.abs(p.area) >= turd);
      trace.polygons = trace.layers.flatMap(l => l.polygons);
    }
    const stats = V.stats(trace.polygons);
    const inkPixels = mask.reduce((s, v) => s + v, 0);
    const warnings = [];
    if (empty) warnings.push("No artwork was found. Adjust the threshold or invert the image.");
    if (feat.thinCount && o.minFeature) warnings.push([Math.round(100 * feat.thinCount / Math.max(1, inkPixels)) + "% of the artwork is thinner than ", o.minFeature, (o.enforce ? " and was removed." : ". Enable \"Remove thin features\" or enlarge the logo.")]);
    if (feat.gapCount && o.minFeature) warnings.push(["Some gaps are narrower than ", o.minFeature, " and may fill in."]);
    if (stats.vertices > VERTEX_WARNING) warnings.push(stats.vertices.toLocaleString() + " vertices: increase Simplify or Smoothing to keep the board responsive.");
    A().units.record(warnings, ...warnings.keys());
    return {trace, scale, bounds, thin: feat.thin || null, gaps: feat.gaps || null, thinCount: feat.thinCount, gapCount: feat.gapCount, stats,
      size: [inkW * sx, inkH * sy], warnings, empty};
  }

  // ---------------------------------------------------------------------------
  // Board items centred on the origin (or o.at). `o.layer` is a target key; in
  // colour mode o.layers maps a palette index to a target key or "" to skip.
  const round = v => Math.round(v * 1e4) / 1e4 + 0;
  const newId = () => A()?.id ? A().id() : Math.random().toString(36).slice(2);
  // One filled ring on each layer of its target.
  const regions = (ring, t, groupId) => t.layers.map(layer => ({id: newId(), kind: "graphic", points: ring.map(p => p.slice()), closed: true, fill: true, width: 0, layer, groupId}));
  function build(result, o = {}) {
    const {trace, scale, bounds} = result;
    const cx = (bounds[0] + bounds[2]) / 2, cy = (bounds[1] + bounds[3]) / 2, at = o.at || [0, 0];
    const groupId = o.groupId || "logo-" + newId();
    const items = [];
    const groups = trace.layers ? trace.layers.map((l, i) => ({polygons: l.polygons, key: o.layers?.[i] ?? (l.background ? "" : o.layer)})) : [{polygons: trace.polygons, key: o.layer}];
    let vertices = 0;
    for (const g of groups) {
      if (!g.key) continue;
      const t = target(g.key), mirror = o.mirror ?? !!t.bottom;
      for (const poly of g.polygons) {
        let ring = V.bridge(poly).map(([x, y]) => [round(at[0] + (mirror ? -1 : 1) * (x - cx) * scale[0]), round(at[1] + (y - cy) * scale[1])]);
        if (mirror) ring.reverse();
        ring = ring.filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
        if (ring.length < 3) continue;
        vertices += ring.length;
        items.push(...regions(ring, t, groupId));
      }
    }
    return {items, groupId, vertices};
  }

  // ---------------------------------------------------------------------------
  // Image loading: raster through createImageBitmap or <img>; SVG is
  // rasterised at up to `max` px on its long side.
  async function loadImage(file, max = 1600) {
    const name = String(file.name || "image"), type = file.type || "";
    const svg = /svg/i.test(type) || /\.svg$/i.test(name);
    let blob;
    if (file instanceof Blob) blob = file;
    else if (file.arrayBuffer) blob = new Blob([await file.arrayBuffer()], {type: svg ? "image/svg+xml" : type});
    else if (file.text) blob = new Blob([await file.text()], {type: "image/svg+xml"});
    else throw Error("Unsupported file.");
    let source, w, h;
    if (svg) {
      let text = await blob.text();
      const doc = new DOMParser().parseFromString(text, "image/svg+xml"), root = doc.documentElement;
      if (!root || root.nodeName.toLowerCase() !== "svg") throw Error("The SVG file could not be read.");
      const vb = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
      let sw = parseFloat(root.getAttribute("width")), sh = parseFloat(root.getAttribute("height"));
      if (!(sw > 0 && sh > 0)) { sw = vb[2] > 0 ? vb[2] : 512; sh = vb[3] > 0 ? vb[3] : 512; }
      const k = max / Math.max(sw, sh);
      w = Math.max(1, Math.round(sw * k)); h = Math.max(1, Math.round(sh * k));
      root.setAttribute("width", String(w)); root.setAttribute("height", String(h));
      if (!root.getAttribute("viewBox")) root.setAttribute("viewBox", "0 0 " + sw + " " + sh);
      text = new XMLSerializer().serializeToString(root);
      source = await imageFrom(new Blob([text], {type: "image/svg+xml"}));
    } else {
      source = typeof createImageBitmap === "function" ? await createImageBitmap(blob) : await imageFrom(blob);
      const sw = source.width, sh = source.height, k = Math.min(1, max / Math.max(sw, sh));
      w = Math.max(1, Math.round(sw * k)); h = Math.max(1, Math.round(sh * k));
    }
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d", {willReadFrequently: true});
    g.imageSmoothingQuality = "high";
    g.drawImage(source, 0, 0, w, h);
    return {image: g.getImageData(0, 0, w, h), canvas: c, name};
  }
  function imageFrom(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob), img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(Error("The image could not be decoded.")); };
      img.src = url;
    });
  }

  // ---------------------------------------------------------------------------
  // Dialog
  // A banded large dialog: the settings rail beside the preview stage (.ui-split-workspace). The stage is a canvas
  // well (.logo-stage, which the native drop bridge finds); before an image loads it holds the empty state.
  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout first."); return; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    const U = A().units, unit = U.normal(ctx.units || ctx.project?.units);
    const PCB = globalThis.WafflePCBAppearance;
    const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
    const state = {mode: "luminance", threshold: 128, invert: false, colors: 3, smoothing: 1, tolerance: .6, minFeature: .15, enforce: false,
      width: 25, height: 0, sizeBy: "width", lock: true, layer: "Silk", mirror: false, mirrorAuto: true, layers: [], showSource: true, showThin: true};
    let loaded = null, result = null, timer = 0, d = null;

    // Layout.
    const stage = el("div", null, "ui-cad-well logo-stage"), canvas = el("canvas", null, "logo-preview");
    canvas.setAttribute("aria-label", "Traced preview"); canvas.setAttribute("role", "img");
    const empty = K.empty({title: "No image loaded", text: "Drop a PNG, JPEG or SVG here, or choose a file.", centred: true});
    empty.classList.add("logo-empty");
    stage.append(canvas, empty);
    const warnings = el("div");
    const stagePane = el("div", null, "ui-workspace-stage"), controls = el("div", null, "ui-workspace-controls");
    stagePane.append(el("div", "Preview", "ui-workspace-stage-hd"), stage, warnings);
    const split = el("div", null, "ui-split-workspace");
    split.append(controls, stagePane);
    const place = {label: "Place", role: "primary", default: false, disabled: true, run: () => commit()};

    let section = null;
    const row = (label, control, help) => { const r = K.propRow(label, control, {help}); section.append(r); return control; };
    const sectionOf = title => { section = K.section(title, {}); controls.append(section); };
    const box = (label, checked = false) => { const b = el("input", null, "ui-checkbox"); b.type = "checkbox"; b.checked = checked; b.setAttribute("aria-label", label); return b; };
    function slider(label, min, max, step, key, fmt) {
      const s = K.slider({value: state[key], min, max, step, label, output: fmt, onInput: v => { state[key] = +v; schedule(); }});
      return row(label, s);
    }
    function lengthInput(label, key, after) {
      const m = K.field({unit, label}), i = m.querySelector("input");
      i.inputMode = "decimal"; i.autocomplete = "off"; i.dataset.unit = unit;
      const show = () => { i.value = state[key] > 0 ? String(U.value(state[key], unit)) : ""; };
      show();
      i.onchange = () => { const v = U.parse(i.value, unit); if (!(v > 0) || v > 1000) { show(); return; } state[key] = v; after?.(); schedule(); };
      i.refresh = show;
      row(label, m);
      return i;
    }

    // Source.
    sectionOf("Source");
    const file = el("input"); file.type = "file"; file.accept = ".png,.jpg,.jpeg,.svg,.webp,.bmp,.gif,image/*"; file.hidden = true;
    file.onchange = () => { if (file.files[0]) load(file.files[0]); file.value = ""; };
    const choose = K.button("Choose image…", {run: async () => {
      if (ctx.pickFile) { try { const f = await ctx.pickFile([".png", ".jpg", ".jpeg", ".svg", ".webp", ".bmp", ".gif"]); if (f) load(f); } catch (e) { say(e.message); } }
      else file.click();
    }});
    const fileName = el("span", "", "ui-row-detail");
    const pick = el("span", null, "logo-pick"); pick.append(choose, fileName, file);
    row("Image", pick);
    const modeSel = row("Trace", K.select([["luminance", "Brightness"], ["alpha", "Transparency"], ["color", "Colours"]], {value: state.mode, label: "Trace mode",
      onChange: v => { state.mode = v; sync(); schedule(); }}));
    const thresholdRow = slider("Threshold", 1, 255, 1, "threshold", v => String(v));
    const colorsRow = slider("Colours", 2, 8, 1, "colors", v => String(v));
    const inv = row("Invert", box("Invert"));
    inv.onchange = () => { state.invert = inv.checked; schedule(); };
    slider("Smoothing", 0, 6, 1, "smoothing", v => +v ? v + " px" : "off");
    slider("Simplify", .1, 3, .1, "tolerance", v => (+v).toFixed(1) + " px");

    // Size and layer.
    sectionOf("Size and layer");
    const widthIn = lengthInput("Width", "width", () => { state.sizeBy = "width"; });
    const heightIn = lengthInput("Height", "height", () => { state.sizeBy = "height"; });
    const lock = row("Lock aspect", box("Lock aspect ratio", true));
    lock.onchange = () => { state.lock = lock.checked; schedule(); };
    const layerSel = row("Layer", K.select(TARGETS.map(t => [t.key, t.label]), {value: state.layer, label: "Layer", onChange: () => {
      state.layer = layerSel.value; const t = target(state.layer); if (state.mirrorAuto) { state.mirror = !!t.bottom; mir.checked = state.mirror; }
      state.minFeature = t.limit || state.minFeature; minIn.refresh(); schedule(); }}));
    const palette = el("div");
    section.append(palette);
    const mir = row("Mirror", box("Mirror"), "Bottom-side artwork is mirrored so it reads correctly from below.");
    mir.onchange = () => { state.mirror = mir.checked; state.mirrorAuto = false; draw(); };
    const minIn = lengthInput("Minimum feature", "minFeature");
    const enforce = row("Remove thin features", box("Remove thin features"));
    enforce.onchange = () => { state.enforce = enforce.checked; schedule(); };
    const src = K.checkbox("Source", {checked: true, onChange: on => { state.showSource = on; draw(); }});
    src.querySelector("input").setAttribute("aria-label", "Show source");
    const thin = K.checkbox("Thin features", {checked: true, onChange: on => { state.showThin = on; draw(); }});
    thin.querySelector("input").setAttribute("aria-label", "Highlight thin features");
    row("Show", src); row("", thin);

    function sync() {
      const color = state.mode === "color", hide = (control, on) => { control.closest(".ui-prop-row").hidden = on; };
      hide(thresholdRow, color); hide(inv, color);
      hide(colorsRow, !color); hide(layerSel, color); palette.hidden = !color;
    }
    sync();
    d = WaffleShell.dialog({title: "Logo creator", size: "large", labelWidth: 120, body: [split], actions: [{label: "Cancel", role: "dismiss"}, place], initialFocus: choose});
    function say(text) { d.update({status: text}); }

    // Drop target.
    // Drops inside the dialog never reach the editor's project import.
    d.addEventListener("dragover", e => { e.preventDefault(); e.stopPropagation(); stage.classList.toggle("logo-drop", stage.contains(e.target)); });
    d.addEventListener("dragleave", e => { if (!stage.contains(e.relatedTarget)) stage.classList.remove("logo-drop"); });
    d.addEventListener("drop", e => { e.preventDefault(); e.stopPropagation(); stage.classList.remove("logo-drop"); const f = e.dataTransfer?.files?.[0]; if (f) load(f); });
    stage.__waffleReceiveFile = f => { stage.classList.remove("logo-drop"); if (f) load(f); };
    if (typeof ResizeObserver === "function") new ResizeObserver(() => draw()).observe(stage);

    async function load(f) {
      say("Loading " + (f.name || "image") + "…");
      try {
        loaded = await loadImage(f);
        fileName.textContent = loaded.name + " · " + loaded.image.width + " × " + loaded.image.height + " px";
        empty.hidden = true;
        // Transparent artwork traces best by opacity.
        let clear = 0; const data = loaded.image.data;
        for (let i = 3; i < data.length; i += 4 * 16) if (data[i] < 128) clear++;
        if (clear > data.length / 64 * .1 && state.mode === "luminance") {
          let darkInk = 0, opaque = 0;
          for (let i = 0; i < data.length; i += 4 * 16) if (data[i + 3] >= 128) { opaque++; if (data[i] + data[i + 1] + data[i + 2] < 384) darkInk++; }
          if (darkInk < opaque * .5) { state.mode = "alpha"; modeSel.value = "alpha"; sync(); }
        }
        recompute();
      } catch (e) { say(e.message); }
    }
    function schedule() { clearTimeout(timer); timer = setTimeout(recompute, 70); }
    function recompute() {
      if (!loaded) return;
      const t0 = performance.now();
      try {
        const size = state.lock ? (state.sizeBy === "height" ? {width: 0, height: state.height} : {width: state.width, height: 0}) : {width: state.width, height: state.height, stretch: true};
        result = process(loaded.image, {...state, ...size});
      } catch (e) { say(e.message); return; }
      state.width = result.size[0]; state.height = result.size[1];
      widthIn.refresh(); heightIn.refresh();
      if (result.trace.layers) renderPalette();
      const s = result.stats, ms = performance.now() - t0;
      say(WaffleI18n.plural(s.polygons, "polygon") + " · " + s.vertices.toLocaleString() + " vertices · " + U.format(result.size[0], unit, 3) + " × " + U.format(result.size[1], unit, 3) +
        " · pixel " + U.format(Math.min(...result.scale), unit, unit === "mil" ? 2 : 4) + " · traced in " + Math.round(ms) + " ms");
      warnings.replaceChildren(...result.warnings.map((_, i) => K.statusLine(U.told(result.warnings, i, unit), {tone: "warning"})));
      place.button.disabled = result.empty || !s.polygons;
      draw();
    }
    function renderPalette() {
      const layers = result.trace.layers;
      if (state.layers.length !== layers.length) state.layers = layers.map(l => l.background ? "" : "Silk");
      // One row per traced colour: its swatch, hex and region count as the caption, its layer as the value.
      palette.replaceChildren(...layers.map((l, i) => {
        const sw = el("span", null, "logo-swatch"), caption = el("span");
        sw.style.setProperty("--swatch", l.hex); sw.title = l.hex;
        caption.append(sw, " " + l.hex + " · " + l.stats.polygons);
        const sel = K.select([["", l.background ? "Skip (background)" : "Skip"], ...TARGETS.map(t => [t.key, t.label])], {value: state.layers[i], label: "Layer for " + l.hex,
          onChange: v => { state.layers[i] = v; draw(); }});
        const r = K.propRow("", sel); r.firstElementChild.replaceWith(caption);
        return r;
      }));
    }

    // Preview: source dimmed, traced regions in layer colours, thin features red.
    let overlay = null;
    function draw() {
      const dpr = globalThis.devicePixelRatio || 1;
      const W = Math.max(200, stage.clientWidth || 520), H = Math.max(200, stage.clientHeight || 380);
      canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.width = W + "px"; canvas.style.height = H + "px";
      const g = canvas.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Until an image loads the stage shows its own field behind the empty state.
      if (!loaded) return;
      g.fillStyle = PCB?.system?.board || "#000"; g.fillRect(0, 0, W, H);
      const img = loaded.image, k = Math.min((W - 24) / img.width, (H - 24) / img.height), ox = (W - img.width * k) / 2, oy = (H - img.height * k) / 2;
      const mirror = result && (state.mode === "color" ? false : state.mirror);
      g.save(); g.translate(ox, oy); g.scale(k, k);
      if (mirror) { g.translate(img.width, 0); g.scale(-1, 1); }
      if (state.showSource) { g.globalAlpha = .28; g.imageSmoothingEnabled = true; g.drawImage(loaded.canvas, 0, 0); g.globalAlpha = 1; }
      if (result) {
        const groups = result.trace.layers ? result.trace.layers.map((l, i) => [l.polygons, state.layers[i]]) : [[result.trace.polygons, state.layer]];
        for (const [polys, key] of groups) {
          if (!key) continue;
          const layer = target(key).layers[0];
          g.fillStyle = PCB?.color?.(layer) || "#ffff00";
          g.globalAlpha = .9;
          g.beginPath();
          for (const p of polys) for (const ring of [p.outer, ...p.holes]) { ring.forEach((q, i) => i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])); g.closePath(); }
          g.fill("nonzero");
        }
        g.globalAlpha = 1;
        if (state.showThin && (result.thin || result.gaps)) {
          if (!overlay || overlay.result !== result) {
            const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
            const o = c.getContext("2d"), id = o.createImageData(img.width, img.height);
            for (let i = 0; i < img.width * img.height; i++) {
              if (result.thin?.[i]) { id.data[4 * i] = 255; id.data[4 * i + 1] = 40; id.data[4 * i + 2] = 60; id.data[4 * i + 3] = 230; }
              else if (result.gaps?.[i]) { id.data[4 * i] = 40; id.data[4 * i + 1] = 200; id.data[4 * i + 2] = 255; id.data[4 * i + 3] = 200; }
            }
            o.putImageData(id, 0, 0); overlay = {result, canvas: c};
          }
          g.imageSmoothingEnabled = false; g.drawImage(overlay.canvas, 0, 0);
        }
      }
      g.restore();
    }

    function commit() {
      if (!result) return false;
      const keys = result.trace.layers ? state.layers : null;
      const t = target(state.layer);
      const out = build(result, {layer: state.layer, layers: keys, mirror: result.trace.layers ? undefined : state.mirror});
      if (!out.items.length) { say("Nothing to place: assign at least one colour to a layer."); return false; }
      if (ctx.place) { ctx.place(out.items, "Click to place the logo (" + WaffleI18n.plural(out.items.length, "region") + ", " + out.vertices.toLocaleString() + " vertices)."); return; }
      // Fallback: drop the group at the board centre.
      const {doc} = ctx, b = A().bounds(doc.outline) || [0, 0, 0, 0], cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
      ctx.edit(() => { for (const i of out.items) { i.points = i.points.map(p => [round(p[0] + cx), round(p[1] + cy)]); doc.items.push(i); } }, undefined, [{doc, items: out.items}]);
      ctx.info?.("Logo placed on " + t.label + " (" + WaffleI18n.plural(out.items.length, "region") + ").");
    }

    requestAnimationFrame(draw);
    return {dialog: d, load};
  }

  // ---------------------------------------------------------------------------
  // Place > Waffle icon: Waffle's own marks, already traced at silkscreen size (board-marks.js).
  const MARKS = {
    "waffle-icon": {mark: "icon", layer: "Silk"},
    "waffle-typemark": {mark: "typemark", layer: "Silk"},
    "waffle-lockup": {mark: "lockup", layer: "Silk"},
    "waffle-icon-copper": {mark: "icon", layer: "Top+mask", scale: 1.6}
  };
  function markItems(action) {
    const {mark, layer, scale = 1} = MARKS[action], groupId = "logo-" + newId();
    return globalThis.WaffleBoardMarks[mark].flatMap(flat => {
      const ring = [];
      for (let i = 0; i < flat.length; i += 2) ring.push([round(flat[i] * scale / 1000), round(flat[i + 1] * scale / 1000)]);
      return regions(ring, target(layer), groupId);
    });
  }
  const workflows = Object.fromEntries(Object.keys(MARKS).map(action => [action, {open: ctx => ctx.place(markItems(action), "Click to place the mark.")}]));

  return {open, process, build, loadImage, workflows, TARGETS};
})();
