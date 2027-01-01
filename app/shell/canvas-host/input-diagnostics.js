"use strict";
// Help › Troubleshooting › Input diagnostics: what this computer's mouse, trackpad, touch display or pen
// sends. A small panel that stays open beside the
// canvas (not modal), so the user can touch, click and scroll while it lists the latest 20 events:
//   host   the macOS app's AppKit events: NSEvent type and subtype, the source it was classified as
//          (mouse or trackpad, touch, pen) and where it went (WebKit, the touch scheme, dropped);
//   page   the pointer events the canvas saw: pointerType, trusted or forwarded by the host, and whether
//          the touch scheme (canvas-input.js) took them.
// The share action opens the standard report preview.
globalThis.WaffleInputDiagnostics = (() => {
  const LIMIT = 20;
  let open = null;
  const el = (tag, text) => Object.assign(document.createElement(tag), {textContent: text});
  const pad = (s, n) => String(s).padEnd(n) + " ";
  const known = (value, values) => values.includes(value) ? value : "other";
  const counted = n => Number.isSafeInteger(n) && n > 1 ? " ×" + Math.min(n, 1000) : "";
  const POINTER_EVENTS = ["pointerdown", "pointerup", "pointermove", "pointercancel", "pointerleave",
    "pointerout", "pointerenter", "lostpointercapture", "wheel"];
  const POINTER_TYPES = ["", "mouse", "touch", "pen"];
  const PAGE_SOURCES = ["host touch", "WebKit", "page"];
  const HOST_EVENTS = ["leftMouseDown", "leftMouseDragged", "leftMouseUp", "mouseMoved", "rightMouseDown", "otherMouseDown",
    "scrollWheel", "scrollWheel momentum", "pinch", "rotate", "tabletProximity", "WebKit touch recognizers",
    "NSTouch began", "NSTouch moved", "NSTouch ended", "NSTouch cancelled"];
  const HOST_SOURCES = ["host", "mouse or trackpad", "pen or tablet", "touch", "touch (direct)", "touch (mouse subtype)",
    "touch (emulated mouse)", "trackpad or Magic Mouse", "precise wheel", "mouse wheel", "trackpad"];
  const HOST_ROUTES = ["-", "WebKit", "WebKit wheel", "WebKit gesture", "WebKit (not on a canvas)", "deciding",
    "touch scheme", "dropped: fingers already on the canvas", "dropped: a finger never hovers"];

  // One row per event; repeated moves and wheel steps of the same kind fold into a count.
  function pageRecorder() {
    const rows = [];
    return {rows, trace(e, taken, pane) {
      if (!pane && !(e.target instanceof HTMLCanvasElement)) return;
      const host = e.pointerId >= 1e6 && !e.isTrusted;
      const row = {type: known(e.type, POINTER_EVENTS), pointer: known(e.pointerType || "", POINTER_TYPES),
        from: host ? "host touch" : e.isTrusted ? "WebKit" : "page", taken: !!taken, count: 1};
      const last = rows.at(-1);
      if (last && last.type === row.type && last.pointer === row.pointer && last.from === row.from && last.taken === row.taken) {
        last.count = Math.min(last.count + 1, 1000); return;
      }
      rows.push(row); if (rows.length > LIMIT) rows.shift();
    }};
  }
  function text(host, page) {
    const out = ["Waffle input diagnostics"];
    if (host) {
      out.push("", "Host events (newest last)");
      const rows = Array.isArray(host.rows) ? host.rows.slice(-LIMIT) : [];
      for (const r of rows) out.push("  " + pad(known(r?.event, HOST_EVENTS) + counted(r?.count), 28) +
        pad(known(r?.source, HOST_SOURCES), 26) + "→ " + known(r?.route, HOST_ROUTES));
      if (!rows.length) out.push("  none yet");
    } else out.push("", "Host events: not available in this browser (the macOS app lists them).");
    out.push("", "Canvas pointer events (newest last; taken = the touch scheme handled it)");
    for (const r of page.slice(-LIMIT)) out.push("  " + pad(known(r?.type, POINTER_EVENTS) + counted(r?.count), 22) +
      pad(known(r?.pointer || "", POINTER_TYPES) || "-", 8) + pad(known(r?.from, PAGE_SOURCES), 12) + (r?.taken === true ? "taken" : "not taken"));
    if (!page.length) out.push("  none yet: touch, click or drag on a sheet or board");
    return out.join("\n");
  }
  async function show() {
    if (open?.open) { open.querySelector("[role=log]")?.focus(); return open; }
    const focusMoved = WaffleNavHost.watchFocus(), K = await WaffleLazy.need("WaffleUIKit");
    if (open?.open) return open;
    const log = K.codeBlock("");
    log.classList.add("input-diagnostics-log");
    log.setAttribute("role", "log"); log.setAttribute("aria-label", "Input events"); log.tabIndex = 0;
    const page = pageRecorder(), bridge = globalThis.WaffleHost?.inputDiagnostics;
    let host = null, timer = 0, fetching = false, frozen = false, stopped = false;
    const pause = {label: "Pause", role: "utility", run: () => {
      frozen = !frozen;
      pause.button.textContent = frozen ? "Resume" : "Pause";
      clearTimeout(timer);
      if (!frozen) poll();
      return false;
    }};
    const share = {label: "Preview shareable report…", role: "utility", run: () => {
      stop();
      d.close();
      globalThis.WaffleNavHost?.act?.("crash-diagnostics");
    }};
    /** @param {"start" | "read"} [operation] */
    const poll = async (operation = "read") => {
      if (stopped || frozen || fetching || !d.open) return;
      fetching = true;
      try { if (bridge) host = await bridge(operation); } catch { host = null; }
      finally { fetching = false; }
      if (stopped || frozen || !d.open) return;
      log.textContent = text(host, page.rows);
      timer = setTimeout(poll, 250);
    };
    async function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (globalThis.__waffleInputTrace === page.trace) delete globalThis.__waffleInputTrace;
      try { await bridge?.("stop"); } catch { /* older or closed host */ }
    }
    globalThis.__waffleInputTrace = page.trace;
    // Bottom right (style.css), clear of the canvas centre; the editor stays usable underneath.
    const d = open = WaffleShell.dialog({title: "Input diagnostics", scope: "app", modeless: true, focusMoved, className: "input-diagnostics-dialog",
      body: [el("p", "Touch, click, drag and scroll on a sheet or board to see the latest 20 events and how they were handled."), log],
      actions: [pause, share, {label: "Close", role: "dismiss"}], initialFocus: log, onClose: () => { stop(); if (open === d) open = null; }});
    poll("start");
    return d;
  }
  globalThis.WaffleNavHost?.registerAction?.("input-diagnostics", show);
  return {show, text};
})();
