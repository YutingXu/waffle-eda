"use strict";
// WebGL2-safe Canvas Region Snip for the Agent view (WaffleAgentSnip).
// Lets the user drag (or 2-tap on touch) a bounding box over the live schematic/PCB canvas,
// captures a WebGL2-safe thumbnail and exact world mm
// bounding box + intersecting component designators and net names in O(N).
// Pure geometry helpers (intersectRegion, formatBoundsLabel) run headless without DOM access.
globalThis.WaffleAgentSnip = (() => {
  const G = globalThis;
  const MIN_DRAG_PX = 12;

  let activeCancel = null;
  // A mode of the editor (editor.js liveTools): Select, Annotate and Lasso end it, as they end each other.
  const mode = {name: "region snip", mode: true, live: () => !!activeCancel, cancel,
    get commands() { return activeCancel ? {delete: () => G.WaffleNavHost.info("Nothing is deleted while you snip a region. Escape ends it.")} : null; }};

  function boxesOverlap(a, b) {
    return a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  }

  /** Whether a line, or a filled ring, comes into the box. half: half the width of the line. */
  function reaches(points, [x0, y0, x1, y1], {ring = false, half = 0} = {}) {
    const frame = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]], Geo = G.WaffleGeometry;
    return points.some(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1) || ring && Geo.inRing(frame[0], points) ||
      Geo.polylineDistance(ring ? [...points, points[0]] : points, frame) <= half;
  }

  /** Whether the whole box lies inside a ring. */
  const holds = (ring, box) => reaches(ring, box, {ring: true}) && !reaches([...ring, ring[0]], box);

  /** What lies in the box: parts by their outline, and nets by the copper, wires, labels and pads that are in it themselves.
   *  sheet: the nets of a sheet (WaffleHierarchy.sheetNets), whose wires and pins hold none of their own. shown: a part with the name it is shown by. */
  function intersectRegion(doc, defs, bounds, sheet = null, shown = part => part) {
    if (!doc || !Array.isArray(doc.items) || !Array.isArray(bounds) || bounds.length < 4 || !bounds.every(Number.isFinite)) return {parts: [], nets: []};
    const box = [Math.min(bounds[0], bounds[2]), Math.min(bounds[1], bounds[3]), Math.max(bounds[0], bounds[2]), Math.max(bounds[1], bounds[3])];
    const parts = new Set(), nets = new Set(), A = G.Waffle, Land = G.WaffleResolvedLand, poured = G.WaffleCopper.evaluated(doc);
    for (const item of doc.items) {
      const b = G.WaffleAgentOverlay.itemBox(doc, defs, item), line = item.kind === "track" || item.kind === "wire" || item.kind === "graphic" && !item.fill, half = line && item.width / 2 || 0;
      if (!b || !boxesOverlap(box, [b[0] - half, b[1] - half, b[2] + half, b[3] + half])) continue;
      if (item.kind === "part") {
        const def = defs?.get(item.def), points = A.itemPoints(item, def, doc.kind);
        if (!reaches(points, box) && !reaches(G.WaffleGeometry.convexHull(points), box, {ring: true})) continue; // the box of a turned part is larger than the part
        if (item.ref) parts.add(shown(item).ref);
        for (const pin of A.pins(item, def, doc.kind)) {
          const net = sheet ? sheet.byPin.get(item.id + "/" + pin.number) : Land.padNet(pin, item), [x, y] = pin.at;
          if (net && !nets.has(net) && reaches(pin.w ? A.itemPoints({...pin, kind: "pad", x, y, angle: Land.padTurn(pin, item)}) : [pin.at], box, {ring: true})) nets.add(net);
        }
        continue;
      }
      // A pour that was filled is where its copper is (below). One that waits for that stands by its outline, as the drawing and the agent's tools have it.
      const net = !poured.has(item.id) && (item.kind !== "polygon" || G.WaffleCopper.isPour(item)) && A.itemNet(doc, item, () => sheet);
      if (!net || nets.has(net)) continue;
      const points = A.itemPoints(item, null, doc.kind), flat = loop => G.WaffleBoardShape.flattenContour(loop);
      if (line ? reaches(item.closed ? [...points, points[0]] : points, box, {half}) : (Land.regionAreas(item) || [null]).some(area =>
        reaches(area ? flat(area.outer) : points, box, {ring: true}) && !area?.holes.some(hole => holds(flat(hole), box)))) nets.add(net);
    }
    for (const r of G.WaffleCopper.regions(doc)) if (r.net && !nets.has(r.net) && G.WafflePCBPours.holdsAny(r, box, box, (...edge) => reaches(edge, box))) nets.add(r.net);
    return {parts: [...parts], nets: [...nets]};
  }

  /** The same for the document that is open, by the names that it shows. */
  const regionOf = (host, doc, bounds) => intersectRegion(doc, host.defs(), bounds, doc.kind === "schematic" ? G.WaffleNavCommon.netsShown(host, doc) : null, part => G.WaffleNavCommon.asShown(host, doc, part));

  function formatBoundsLabel(bounds, unit = "mm") {
    if (!Array.isArray(bounds) || bounds.length < 4 || !bounds.every(Number.isFinite)) return "Region snip";
    const scale = unit === "mil" ? 1 / 0.0254 : 1;
    const w = Math.round(Math.abs(bounds[2] - bounds[0]) * scale * 10) / 10;
    const h = Math.round(Math.abs(bounds[3] - bounds[1]) * scale * 10) / 10;
    return "Snip " + w + "×" + h + " " + unit;
  }

  function cropCoords(canvas, cssW, cssH, rectCss) {
    const rx = canvas.width / cssW, ry = canvas.height / cssH;
    const sx = Math.max(0, Math.round(rectCss.x * rx));
    const sy = Math.max(0, Math.round(rectCss.y * ry));
    const sw = Math.max(1, Math.min(canvas.width - sx, Math.round(rectCss.w * rx)));
    const sh = Math.max(1, Math.min(canvas.height - sy, Math.round(rectCss.h * ry)));
    return [sx, sy, sw, sh];
  }

  /** The region as a small picture for its chip: the board layer under the drawing, as they stand on screen. */
  function thumbnail(srcCanvas, gpuCanvas, rectCss, viewW, viewH) {
    const cssW = Math.max(1, viewW || srcCanvas.clientWidth || srcCanvas.width), cssH = Math.max(1, viewH || srcCanvas.clientHeight || srcCanvas.height);
    const d = srcCanvas.ownerDocument, out = d.createElement("canvas"), g = out.getContext("2d");
    out.width = out.height = 64;
    g.fillStyle = G.getComputedStyle(d.documentElement).getPropertyValue("--canvas-bg").trim() || "#111111";
    g.fillRect(0, 0, 64, 64);
    for (const from of [gpuCanvas, srcCanvas]) if (from?.width && from.height) g.drawImage(from, ...cropCoords(from, cssW, cssH, rectCss), 0, 0, 64, 64);
    try { return out.toDataURL("image/png"); } catch { return ""; /* silent: probe */ } finally { out.width = out.height = 1; }
  }

  function worldBoundsForRect(view, rectCss) {
    const corners = [
      view.screenToWorld([rectCss.x, rectCss.y]),
      view.screenToWorld([rectCss.x + rectCss.w, rectCss.y]),
      view.screenToWorld([rectCss.x, rectCss.y + rectCss.h]),
      view.screenToWorld([rectCss.x + rectCss.w, rectCss.y + rectCss.h])
    ].filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (!corners.length) return null;
    return [
      Math.min(...corners.map(p => p[0])),
      Math.min(...corners.map(p => p[1])),
      Math.max(...corners.map(p => p[0])),
      Math.max(...corners.map(p => p[1]))
    ];
  }

  /** The region with its picture. Called in the frame that paints the board: its canvas is empty at any other time. */
  function capture(host, rectCss) {
    const canvas = host?.canvas?.(), view = host?.view?.(), doc = host?.doc?.();
    if (!canvas || !view || !doc) return null;
    const I = view.internals?.();
    const composite = G.WaffleCanvasGPU?.composite?.(I) || G.WaffleCanvasGPUSchematic?.composite?.(I) || null;
    const gpuCanvas = composite ? null : ([...(canvas.parentElement?.querySelectorAll?.("canvas.atrium-gpu-board") || [])].find(c => c.style.display !== "none") || null);
    const viewW = canvas.clientWidth || canvas.width, viewH = canvas.clientHeight || canvas.height;
    const thumb = composite ? thumbnail(composite, null, rectCss, viewW, viewH) : thumbnail(canvas, gpuCanvas, rectCss, viewW, viewH);
    if (composite) { composite.width = composite.height = 1; }
    const bounds = worldBoundsForRect(view, rectCss);
    const unit = host.units?.() || "mm";
    const hit = bounds ? regionOf(host, doc, bounds) : {parts: [], nets: []};
    const label = formatBoundsLabel(bounds, unit);
    const token = "@region:" + (doc.name || doc.id).replace(/\s+/g, "_") + "(" +
      (bounds ? bounds.map(n => Math.round(n * 10) / 10).join(",") : "view") + ")";
    return {
      kind: "snip",
      token,
      label,
      icon: "snip",
      thumb: thumb || undefined,
      docId: doc.id,
      docName: doc.name || doc.id,
      bounds,
      unit,
      parts: hit.parts,
      nets: hit.nets
    };
  }

  function cancel() {
    if (activeCancel) {
      const fn = activeCancel;
      activeCancel = null;
      fn();
    }
  }

  function start(host, {onCapture, onCancel} = {}) {
    cancel();
    const canvas = host?.canvas?.(), view = host?.view?.();
    if (!canvas || !canvas.parentElement) {
      host?.info?.("Open a schematic or PCB canvas to snip a region.");
      return null;
    }
    if (host.addLiveTool?.(mode) === false) return null;
    G.WaffleDocViews?.showCanvas(); // a tab over the drawing steps aside, as it does for a part that is placed
    const owner = G.WaffleProjectSession.capture(host, {document: true});
    const d = canvas.ownerDocument, win = d.defaultView || G;
    const parent = canvas.parentElement;
    const shield = d.createElement("div");
    shield.className = "agent-snip-shield";
    shield.setAttribute("role", "region");
    shield.setAttribute("aria-label", "Region snip — drag or tap two corners, Escape cancels");
    const boxEl = d.createElement("div");
    boxEl.className = "agent-snip-box";
    boxEl.hidden = true;
    const K = G.WaffleUIKit, sizeEl = K.overlayLabel("");
    sizeEl.classList.add("agent-snip-size");
    boxEl.append(sizeEl);
    const pinEl = d.createElement("div");
    pinEl.className = "agent-snip-pin";
    pinEl.hidden = true;
    shield.append(boxEl, pinEl);

    parent.append(shield);
    const cancelBtn = K.button("Cancel", {variant: "quiet", size: "sm", doc: d, run: () => cleanup(true, true)});
    const banner = K.notice({
      floating: true, title: "Snip a region.",
      text: "Drag across what the agent should see, or tap two corners.", actions: [cancelBtn], doc: d
    });
    banner.classList.add("agent-preview-bar");
    G.WaffleToast.notice(banner);

    let startPt = null, stopDrag = null, offFrame = null, tapFirst = null, done = false;
    const rel = ev => {
      const r = canvas.getBoundingClientRect();
      return [
        Math.max(0, Math.min(r.width, ev.clientX - r.left)),
        Math.max(0, Math.min(r.height, ev.clientY - r.top))
      ];
    };
    const paintBox = (a, b) => {
      const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
      const w = Math.abs(b[0] - a[0]), h = Math.abs(b[1] - a[1]);
      boxEl.hidden = false;
      boxEl.style.left = Math.round(x) + "px";
      boxEl.style.top = Math.round(y) + "px";
      boxEl.style.width = Math.round(w) + "px";
      boxEl.style.height = Math.round(h) + "px";
      // The size on the box itself, and in the bar what it holds.
      const bnd = view && w >= MIN_DRAG_PX && h >= MIN_DRAG_PX ? worldBoundsForRect(view, {x, y, w, h}) : null;
      sizeEl.textContent = bnd ? formatBoundsLabel(bnd, host.units?.() || "mm").replace(/^Snip /, "").replace("×", " × ") : "";
      sizeEl.toggleAttribute("data-inside", y < 28);
      const said = banner.querySelector(".ui-notice-title"), doc = host.doc?.();
      if (said && bnd && doc) {
        const {parts} = regionOf(host, doc, bnd), shown = parts.slice(0, parts.length > 5 ? 4 : 5), more = parts.length - shown.length;
        said.textContent = !parts.length ? "No parts here." : "Holds " + (more ? shown.join(", ") + " and " + more + " more" : shown.length > 1 ? shown.slice(0, -1).join(", ") + " and " + shown.at(-1) : shown[0]) + ".";
        if (said.nextSibling?.nextSibling) said.nextSibling.nextSibling.textContent = "Release to attach the region.";
      }
      return {x, y, w, h};
    };

    const offLeft = G.WaffleProjectSession.whenLeft(host, () => cleanup(true));
    const offTool = host.on("tool", () => cleanup(true));
    const onBlur = () => cleanup(true);
    const onKey = ev => {
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cleanup(true, true); }
    };
    d.addEventListener("keydown", onKey, true);
    win.addEventListener("blur", onBlur);

    // back: the user gave the snip up for the question, and did not take another tool.
    const cleanup = (cancelled = false, back = false) => {
      if (done) return;
      done = true;
      if (activeCancel === stopFn) activeCancel = null;
      stopDrag?.();
      offFrame?.();
      offLeft();
      offTool();
      d.removeEventListener("keydown", onKey, true);
      win.removeEventListener("blur", onBlur);
      shield.remove();
      G.WaffleToast.notice(null, banner);
      if (cancelled) onCancel?.(back);
    };
    const stopFn = () => cleanup(true);
    activeCancel = stopFn;

    const finishRect = rect => {
      offFrame ??= host.on("frame", () => {
        const result = owner() && capture(host, rect);
        cleanup(!result);
        if (!result) return;
        if (result.bounds) G.WaffleAgentOverlay.setInspectionHalo({docId: result.docId, bounds: result.bounds});
        onCapture?.(result);
      });
      host.redraw(true);
    };

    shield.addEventListener("pointerdown", ev => {
      if (ev.button && ev.button !== 0) return;
      ev.preventDefault();
      const pt = rel(ev);
      if (ev.pointerType === "touch" && tapFirst) {
        const rect = paintBox(tapFirst, pt);
        tapFirst = null; pinEl.hidden = true;
        if (rect.w >= MIN_DRAG_PX && rect.h >= MIN_DRAG_PX) { finishRect(rect); return; }
      }
      startPt = pt;
      paintBox(pt, pt);
      stopDrag = G.WafflePointerDrag.follow(shield, ev, {move: e => paintBox(startPt, rel(e)), end: released});
    });
    // A press that ends without a release (cancelled, or the pointer lost) ends the snip.
    function released(ev) {
      stopDrag = null;
      if (done) return;
      if (ev?.type !== "pointerup") { cleanup(true); return; }
      const pt = rel(ev);
      const rect = paintBox(startPt, pt);
      if (rect.w >= MIN_DRAG_PX && rect.h >= MIN_DRAG_PX) {
        finishRect(rect);
      } else if (ev.pointerType === "touch") {
        tapFirst = startPt;
        boxEl.hidden = true;
        pinEl.hidden = false;
        pinEl.style.left = Math.round(startPt[0]) + "px";
        pinEl.style.top = Math.round(startPt[1]) + "px";
        host.info?.("Tap the opposite corner to complete the region snip.");
      } else {
        boxEl.hidden = true;
        startPt = null;
      }
    }

    return stopFn;
  }

  return Object.freeze({
    intersectRegion, formatBoundsLabel, start, cancel,
    isActive: () => !!activeCancel
  });
})();
