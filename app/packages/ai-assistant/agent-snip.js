"use strict";
// WebGL2-safe Canvas Region Snip for Agent Workbench (WaffleAgentSnip).
// Lets the user drag (or 2-tap on touch) a bounding box over the live schematic/PCB canvas,
// captures a WebGL2-safe thumbnail (plus optional bounded PNG crop) and exact world mm
// bounding box + intersecting component designators and net names in O(N).
// Pure geometry helpers (intersectRegion, formatBoundsLabel) run headless without DOM access.
globalThis.WaffleAgentSnip = (() => {
  const G = globalThis;
  const MAX_SIDE = 1600;
  const MAX_DATA_URL_BYTES = Math.round(1.5 * 1024 * 1024);
  const MIN_DRAG_PX = 12;
  const MAX_PARTS = 24;
  const MAX_NETS = 24;

  let activeCancel = null;

  function boxesOverlap(a, b) {
    return a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  }

  function intersectRegion(doc, defs, bounds) {
    if (!doc || !Array.isArray(doc.items) || !Array.isArray(bounds) || bounds.length < 4 || !bounds.every(Number.isFinite)) {
      return {parts: [], nets: [], itemIds: []};
    }
    const norm = [Math.min(bounds[0], bounds[2]), Math.min(bounds[1], bounds[3]), Math.max(bounds[0], bounds[2]), Math.max(bounds[1], bounds[3])];
    const parts = [], seenParts = new Set();
    const nets = [], seenNets = new Set();
    const itemIds = [];
    for (const item of doc.items) {
      const b = G.WaffleAgentOverlay.itemBox(doc, defs, item);
      if (!b || !boxesOverlap(norm, b)) continue;
      if (itemIds.length < 64) itemIds.push(item.id);
      if (item.kind === "part" && item.ref && !seenParts.has(item.ref)) {
        seenParts.add(item.ref);
        if (parts.length < MAX_PARTS) parts.push(item.ref);
      }
      const netName = item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
      if (netName && !seenNets.has(netName)) {
        seenNets.add(netName);
        if (nets.length < MAX_NETS) nets.push(netName);
      }
      if (item.pinNets && typeof item.pinNets === "object") {
        for (const pn of Object.values(item.pinNets)) {
          if (pn && !seenNets.has(pn)) {
            seenNets.add(pn);
            if (nets.length < MAX_NETS) nets.push(pn);
          }
        }
      }
    }
    return {parts, nets, itemIds};
  }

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

  function safeToDataURL(canvas) {
    try { return canvas.toDataURL("image/png"); } catch { return ""; } // silent: probe
  }

  function encodeCroppedPng(srcCanvas, gpuCanvas, rectCss, {includePng = false} = {}) {
    const cssW = Math.max(1, srcCanvas.clientWidth || srcCanvas.width);
    const cssH = Math.max(1, srcCanvas.clientHeight || srcCanvas.height);
    const [sx, sy, sw, sh] = cropCoords(srcCanvas, cssW, cssH, rectCss);

    const renderCrop = sideCap => {
      const k = Math.min(1, sideCap / Math.max(sw, sh));
      const dw = Math.max(1, Math.round(sw * k));
      const dh = Math.max(1, Math.round(sh * k));
      const out = srcCanvas.ownerDocument.createElement("canvas");
      out.width = dw; out.height = dh;
      const g = out.getContext("2d");
      const bg = G.getComputedStyle?.(srcCanvas.ownerDocument.documentElement)?.getPropertyValue("--canvas-bg")?.trim() || "#111111";
      g.fillStyle = bg;
      g.fillRect(0, 0, dw, dh);
      if (gpuCanvas && !gpuCanvas.hidden && gpuCanvas.width > 0 && gpuCanvas.height > 0) {
        const [gsx, gsy, gsw, gsh] = cropCoords(gpuCanvas, cssW, cssH, rectCss);
        try { g.drawImage(gpuCanvas, gsx, gsy, gsw, gsh, 0, 0, dw, dh); } catch { /* silent: probe */ }
      }
      try { g.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, dw, dh); } catch { /* silent: probe */ }
      return out;
    };

    let side = includePng ? MAX_SIDE : 128;
    let crop = renderCrop(side);
    let pngDataUrl = includePng ? safeToDataURL(crop) : "";
    while (includePng && pngDataUrl.length > MAX_DATA_URL_BYTES && side > 320) {
      crop.width = crop.height = 1;
      side = Math.round(side * 0.72);
      crop = renderCrop(side);
      pngDataUrl = safeToDataURL(crop);
    }

    const thumb = srcCanvas.ownerDocument.createElement("canvas");
    thumb.width = 32; thumb.height = 32;
    thumb.getContext("2d").drawImage(crop, 0, 0, 32, 32);
    const thumbDataUrl = safeToDataURL(thumb);
    crop.width = crop.height = 1;
    thumb.width = thumb.height = 1;
    return {pngDataUrl, thumbDataUrl};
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

  function captureRegionPNG(host, rectCss, opts = {}) {
    const canvas = host?.canvas?.(), view = host?.view?.(), doc = host?.doc?.();
    if (!canvas || !view || !doc) return null;
    // Force a synchronous redraw immediately before copying so WebGL2's backbuffer is live in this frame.
    try { host.redraw?.(true); } catch { /* silent: probe */ }
    const gpuCanvas = canvas.parentElement?.querySelector?.("canvas.atrium-gpu-board") || null;
    const {pngDataUrl, thumbDataUrl} = encodeCroppedPng(canvas, gpuCanvas, rectCss, opts);
    const bounds = worldBoundsForRect(view, rectCss);
    const unit = host.units?.() || "mm";
    const hit = bounds ? intersectRegion(doc, host.defs?.(), bounds) : {parts: [], nets: [], itemIds: []};
    const label = formatBoundsLabel(bounds, unit);
    const token = "@region:" + (doc.name || doc.id).replace(/\s+/g, "_") + "(" +
      (bounds ? bounds.map(n => Math.round(n * 10) / 10).join(",") : "view") + ")";
    return {
      kind: "snip",
      token,
      label,
      icon: "snip",
      thumb: thumbDataUrl || undefined,
      ...(pngDataUrl ? {pngDataUrl} : {}),
      docId: doc.id,
      docName: doc.name || doc.id,
      bounds,
      unit,
      parts: hit.parts,
      nets: hit.nets,
      itemIds: hit.itemIds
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
    const sizeEl = G.WaffleUIKit?.overlayLabel?.("");
    if (sizeEl) { sizeEl.classList.add("agent-snip-size"); boxEl.append(sizeEl); }
    const pinEl = d.createElement("div");
    pinEl.className = "agent-snip-pin";
    pinEl.hidden = true;
    shield.append(boxEl, pinEl);

    parent.append(shield);
    let banner = null;
    if (G.WaffleUIKit?.notice) {
      const cancelBtn = G.WaffleUIKit.button("Cancel", {variant: "quiet", size: "sm", doc: d, run: () => cleanup(true)});
      banner = G.WaffleUIKit.notice({
        floating: true, title: "Snip a region.",
        text: "Drag across what the agent should see, or tap two corners.", actions: [cancelBtn], doc: d
      });
      banner.classList.add("agent-preview-bar");
      parent.append(banner);
    }

    let startPt = null, dragging = false, tapFirst = null, done = false;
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
      if (sizeEl) { sizeEl.textContent = bnd ? formatBoundsLabel(bnd, host.units?.() || "mm").replace(/^Snip /, "").replace("×", " × ") : ""; sizeEl.toggleAttribute("data-inside", y < 28); }
      const said = banner?.querySelector(".ui-notice-title"), doc = host.doc?.();
      if (said && bnd && doc) {
        const {parts} = intersectRegion(doc, host.defs?.(), bnd), shown = parts.slice(0, parts.length > 5 ? 4 : 5), more = parts.length - shown.length;
        said.textContent = !parts.length ? "No parts here." : "Holds " + (more ? shown.join(", ") + " and " + more + " more" : shown.length > 1 ? shown.slice(0, -1).join(", ") + " and " + shown.at(-1) : shown[0]) + ".";
        if (said.nextSibling?.nextSibling) said.nextSibling.nextSibling.textContent = "Release to attach the region.";
      }
      return {x, y, w, h};
    };

    const offLeft = G.WaffleProjectSession.whenLeft(host, () => cleanup(true));
    const onBlur = () => cleanup(true);
    const onKey = ev => {
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cleanup(true); }
    };
    d.addEventListener("keydown", onKey, true);
    win.addEventListener?.("blur", onBlur);

    const cleanup = (cancelled = false) => {
      if (done) return;
      done = true;
      if (activeCancel === stopFn) activeCancel = null;
      offLeft?.();
      d.removeEventListener("keydown", onKey, true);
      win.removeEventListener?.("blur", onBlur);
      shield.remove();
      banner?.remove();
      if (cancelled) onCancel?.();
    };
    const stopFn = () => cleanup(true);
    activeCancel = stopFn;

    const finishRect = rect => {
      cleanup(false);
      if (!owner()) { onCancel?.(); return; }
      const result = captureRegionPNG(host, rect);
      if (result) {
        if (result.bounds) {
          G.WaffleAgentOverlay.setInspectionHalo({
            docId: result.docId, bounds: result.bounds, label: "Agent · " + result.label
          });
        }
        onCapture?.(result);
      } else {
        onCancel?.();
      }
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
      dragging = true;
      try { shield.setPointerCapture?.(ev.pointerId); } catch { /* silent: probe */ }
      paintBox(pt, pt);
    });
    shield.addEventListener("pointermove", ev => {
      if (!dragging || !startPt) return;
      paintBox(startPt, rel(ev));
    });
    shield.addEventListener("pointerup", ev => {
      if (!dragging || !startPt) return;
      dragging = false;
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
    });
    shield.addEventListener("pointercancel", () => cleanup(true));

    return stopFn;
  }

  return Object.freeze({
    MAX_SIDE, MAX_DATA_URL_BYTES,
    intersectRegion, formatBoundsLabel, captureRegionPNG, start, cancel,
    isActive: () => !!activeCancel
  });
})();
