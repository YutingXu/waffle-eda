"use strict";
// Web Worker for Route Suggestions (route-suggest.js starts it). It loads the DOM-free model,
// rules, stack-up, via stacks and router, and runs WaffleRouteSuggestEngine on the board window
// the page posts, so no suggestion search ever runs on the main thread.
//
// Latest wins: messages are queued and only the newest query runs; an older one still waiting is
// dropped and answered {stale:true}. A query's best route is posted as soon as it is found
// ({partial:true}), then the full result with the alternatives. A search is bounded by its budget;
// the page terminates and restarts the worker when a newer query waits too long.
// The board's fields beside its items come only when the board's revision changed (board: null
// otherwise), and each definition once per revision (defs lists only those not sent yet); both are
// kept on arrival, since a waiting message can be dropped.
// In:  {type:"suggest", id, board, items, defs:[...], defIds, query, options}   Out: {type:"result", id, result, partial?, capped?} | {type:"error", id, message}
globalThis.WaffleRouteSuggestWorker = (() => {
  let loaded = false;
  function load() {
    if (loaded) return;
    importScripts("../query/design-query-worker-modules.js");
    importScripts("../../kernel/trace/kernel-host.js", "../../shared/encoding-crypto/uuid-v7.js", "../../shared/geometry-graphics/geometry.js", "../../kernel/records/revision-record.js", "../../kernel/model/layers.js", "../../shared/encoding-crypto/base64.js", "../../kernel/geometry/copper.js", "../../kernel/geometry/pcb-pours.js", "../../kernel/model/packed-board.js", "../../kernel/model/sch-semantics.js", "../../kernel/model/model.js", "../../shared/geometry-graphics/polygon-overlay.js", "../../kernel/geometry/resolved-land.js", "../../kernel/geometry/resolved-geometry-curves.js", "../../kernel/model/spatial.js", "../../kernel/geometry/board-shape-core.js", "../../kernel/geometry/geometry-material.js", "../pcb-editing/pcb-appearance.js", "../../kernel/geometry/land-contours.js", "../pcb-stackup/stackup-materials.js", "../pcb-stackup/stackup.js", "../pcb-stackup/viastack.js", "../drc/altium-rules.js", "../../kernel/model/net-ties.js", "../pcb-editing/pcb-draw.js", "../pcb-editing/component-classes.js", "../insights/net-intent.js",
      ...globalThis.WaffleDesignQueryWorkerModules.map(([, file]) => file),
      "../drc/rules.js", "../pcb-stackup/rigid-flex.js", "./region-limits.js", "./router.js", "./route-suggest-engine.js");
    loaded = true;
  }
  if (typeof self === "undefined" || typeof importScripts !== "function" || typeof document !== "undefined") return {};
  let queued = null, busy = false, board = null, scheduled = false, warmed = false;
  const defsCache = new Map();
  // Drain waiting messages before starting a search without setTimeout(0)'s 1-4 ms timer clamp.
  const scheduleRun = (() => {
    if (typeof MessageChannel === "function") {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { scheduled = false; run(); };
      return () => { if (!scheduled) { scheduled = true; ch.port2.postMessage(0); } };
    }
    return () => { if (!scheduled) { scheduled = true; setTimeout(() => { scheduled = false; run(); }, 0); } };
  })();
  // Pre-JIT the hot raster + A* + optimize functions on a tiny synthetic board while idle after ready.
  function warmJIT() {
    if (warmed || busy || queued || !loaded) return;
    warmed = true;
    const E = globalThis.WaffleRouteSuggestEngine;
    if (!E?.suggest) return;
    const wb = {kind: "pcb", outline: [[0, 0], [8, 0], [8, 6], [0, 6]], items: [
      {id: "a", kind: "pad", x: 1, y: 3, w: 0.8, h: 0.8, shape: "round", layer: "Top", net: "N"},
      {id: "b", kind: "pad", x: 7, y: 3, w: 0.8, h: 0.8, shape: "round", layer: "Top", net: "N"},
      {id: "w", kind: "track", layer: "Top", width: 0.25, net: "G", points: [[4, 2], [4, 4]]}
    ]};
    E.suggest(wb, new Map(), {net: "N", from: [1, 3], to: [7, 3], fromLayer: "Top", alternatives: false, shove: false, budgetMs: 20}, {});
  }
  function run() {
    if (busy || !queued) return;
    const msg = queued; queued = null; busy = true; warmed = true;
    try {
      load();
      const defs = new Map(); for (const id of msg.defIds || []) if (defsCache.has(id)) defs.set(id, defsCache.get(id));
      const E = globalThis.WaffleRouteSuggestEngine, q = msg.query, C = globalThis.WaffleRouter.core;
      // A live query: under the router's real-time backstop, which marks a result it stopped timeout:true.
      const result = C.realtime(() => E.suggest(WaffleCopper.part(board, msg.items), defs, q, {...(msg.options || {}), onFirst: r => self.postMessage({type: "result", id: msg.id, result: r, partial: true})}));
      self.postMessage({type: "result", id: msg.id, result, capped: !!result?.timeout});
      busy = false; run();
    } catch (e) {
      self.postMessage({type: "error", id: msg.id, message: String(e?.message || e)});
      busy = false; run();
    }
  }
  self.onmessage = e => {
    const m = e.data || {};
    if (m.type === "ping") { try { load(); self.postMessage({type: "ready"}); if (!warmed && !busy && !queued) setTimeout(warmJIT, 0); } catch (err) { self.postMessage({type: "error", id: 0, message: String(err?.message || err)}); } return; }
    if (m.type === "suggest") {
      if (m.board) board = m.board;
      for (const d of m.defs || []) defsCache.set(d.id, d);
      if (queued) self.postMessage({type: "result", id: queued.id, stale: true});
      queued = m; scheduleRun();
    }
  };
  return {};
})();
