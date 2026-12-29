"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// Route Suggestions: autocomplete for copper (lazy module WaffleRouteSuggest; engine in
// route-suggest-engine.js, search off the main thread in route-suggest-worker.js, learned habits
// in route-habits.js). With the Route tool on a board:
//   - hover a connection line (or a pad's) to see a translucent ghost of the best completion;
//     after starting a route from a pad, the ghost completes it from the last anchor to the target;
//   - Tab accepts it as one undo step (when a ghost is visible; otherwise Tab keeps Altium's routing
//     properties: Preferences › Route Suggestions › Properties key), Shift+Tab / Alt+] cycles the
//     alternatives (Alt+[ back), Ctrl/⌘+→ accepts up to the next bend or via, Esc dismisses;
//   - after an accept the next unrouted connection nearby is suggested.
// The ghost is legal by construction (exact checks in the engine) and checked again on accept.
// The chip text ("1/3 · 2 vias · 14.2 mm") and the reason line live in route-feel.js's head tip.
globalThis.WaffleRouteSuggest = (() => {
  const E = () => globalThis.WaffleRouteSuggestEngine, HB = () => globalThis.WaffleRouteHabits, host = () => globalThis.WaffleNavHost;
  const now = () => (globalThis.performance?.now?.() ?? Date.now());
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const pref = (k, d) => { try { const v = (globalThis.WafflePref || globalThis.WafflePrefs)?.get?.(k); return v === undefined ? d : v; } catch { return d; } };
  const PREFS = {on: "routing.suggest", tab: "routing.suggestTab", trigger: "routing.suggestOn", next: "routing.suggestNext"};
  // Suggestions start on the current layer when it is copper, else on the first copper layer that is shown.
  const startLayer = H => {
    const l = H?.activeLayer?.();
    if (WaffleLayers.index(l) >= 0) return l;
    const copper = H?.copperLayers?.() || [], hidden = H?.hiddenLayers?.();
    return copper.find(k => !hidden?.has?.(k)) || copper[0] || "Top";
  };
  const DEBOUNCE = 12, HOVER_PX = 7, IDLE_STOP = 300000, SEARCH_MS = 90;
  const suppressionGate = () => globalThis.WaffleAdaptiveStats?.SuppressionGate;
  const maxDwellMs = () => { const v = suppressionGate()?.MAX_DWELL_MS; return finite(v) && v > 0 ? v : 360; };
  const velocityThreshold = () => { const v = suppressionGate()?.VELOCITY_THRESHOLD; return finite(v) && v > 0 ? v : 0.45; };
  // State: the current query key, the result (alternatives), the chosen one, the remaining part
  // after partial accepts, and the accept flash.
  const S = {key: "", dismissed: "", query: null, result: null, index: 0, pinned: false, seq: 0, wantSeq: 0, timer: 0, trigger: 0,
    lat: [], firstPaint: new Map(), flash: null, lastPointer: null, aw: null, pairIndex: null, waiting: null,
    worker: null, workerState: "none", sentDefs: new Map(), sentStamp: null, pending: 0, left: 0, leftTimer: 0, warmIdle: 0, warmTimer: 0, installed: false, mainMs: []};
  const enabled = () => pref(PREFS.on, true) !== false;
  const efficient = () => !!globalThis.WafflePower?.efficient?.();
  const onscreen = () => globalThis.WafflePower?.visible?.() !== false;
  const boardStamp = () => ({doc: host()?.doc?.(), rev: host()?.revision?.() ?? 0});
  const sameBoard = stamp => stamp?.doc === host()?.doc?.() && stamp?.rev === (host()?.revision?.() ?? 0);
  let trace = null;
  function finishTrace(outcome, replied = false, current = trace) {
    if (!current || current !== trace) return;
    trace = null;
    if (replied) { current.attempt?.ready(); current.request.ready(); }
    current.attempt?.end(outcome);
    current.request.end(outcome);
  }

  // ------------------------------------------------------------------ worker client
  function base() {
    try { const s = globalThis.document?.querySelector?.('script[src$="packages/pcb-routing/route-suggest.js"]'); if (s) return new URL("./", s.src).href; } catch { /* no DOM */ }
    try { return new URL("packages/pcb-routing/", globalThis.document.baseURI).href; } catch { return ""; }
  }
  function armIdleStop() {
    clearTimeout(S.idleStop);
    if (S.worker) S.idleStop = setTimeout(() => { if (!S.pending) stopWorker(); }, efficient() ? 60000 : IDLE_STOP);
  }
  function startWorker() {
    if (S.worker || S.workerState === "broken" || typeof Worker !== "function") return null;
    const make = () => {
      // WKWebView and WebKitGTK never start a file:// URL worker (no exception: an error event later),
      // so the shared Blob bootstrap (worker-pool.js, a lazy dependency) comes first.
      try { if (globalThis.WaffleWorkerPool?.script) return globalThis.WaffleWorkerPool.script(base() + "route-suggest-worker.js"); } catch { /* below */ }
      try { return new Worker(base() + "route-suggest-worker.js"); } catch { /* file:// may refuse */ }
      try {
        const b = base(), src = "self.importScripts=(o=>(...a)=>o(...a.map(f=>new URL(f," + JSON.stringify(b) + ").href)))(self.importScripts);importScripts(\"route-suggest-worker.js\");";
        const url = URL.createObjectURL(new Blob([src], {type: "text/javascript"}));
        try { return new Worker(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 30000); }
      } catch { return null; }
    };
    const w = make();
    if (!w) { S.workerState = "broken"; return null; }
    S.worker = w; S.workerState = "starting";
    w.onmessage = e => { if (S.worker === w) onWorker(e.data || {}); };
    w.onerror = e => {
      e.preventDefault?.(); if (S.worker !== w) return;
      if (trace?.id === S.wantSeq) finishTrace("failed");
      stopWorker(true); S.workerState = "broken";
      if (S.query) schedule(true);
    };
    w.postMessage({type: "ping"});
    armIdleStop();
    return w;
  }
  function cancelWarm() {
    clearTimeout(S.warmTimer); S.warmTimer = 0;
    if (!S.warmIdle) return;
    WaffleIdle.cancel(S.warmIdle);
    S.warmIdle = 0;
  }
  function warmWorker() {
    cancelWarm();
    if (S.worker || S.workerState !== "none" || !enabled() || !routeTool() || !onscreen() || efficient()) return null;
    return startWorker();
  }
  function scheduleWarm(delay = 0) {
    if (S.worker || S.workerState !== "none" || S.warmIdle || S.warmTimer || !enabled() || !routeTool() || !onscreen() || efficient()) return;
    if (typeof Worker !== "function") return;
    const stamp = boardStamp();
    const queue = () => {
      S.warmTimer = 0;
      if (S.worker || S.workerState !== "none" || S.warmIdle || !sameBoard(stamp) || !enabled() || !routeTool() || !onscreen() || efficient()) return;
      S.warmIdle = WaffleIdle.idle(() => { S.warmIdle = 0; if (sameBoard(stamp)) warmWorker(); }, {timeout: 400});
    };
    if (delay > 0) S.warmTimer = setTimeout(queue, delay);
    else queue();
  }
  function stopWorker(preserveRequest = false) {
    cancelWarm();
    const worker = S.worker; S.worker = null;
    if (worker && !preserveRequest) finishTrace("cancelled");
    clearTimeout(S.idleStop); clearTimeout(S.leftTimer); S.pending = S.left = S.leftTimer = 0; S.sentStamp = null; // the next post sends the board and definitions again
    if (S.workerState !== "broken") S.workerState = "none";
    try { worker?.terminate(); } catch { /* gone */ }
  }
  // The worker answers every search it is sent, in order; S.pending is the last one sent, until its answer. A search the
  // pointer left (S.left, the last such) runs on and its answer is dropped, so the next one finds the worker with its scripts
  // loaded. If it still runs after a search's time, counted once the scripts are loaded, the worker is stopped.
  function graceLeft() {
    if (!S.left || S.leftTimer || S.workerState !== "ready") return;
    S.leftTimer = setTimeout(() => {
      const newer = S.pending === S.wantSeq;
      stopWorker(true);
      if (newer) schedule(true);
    }, SEARCH_MS);
  }
  function answered(id) {
    clearTimeout(S.leftTimer); S.leftTimer = 0;
    if (id === S.pending) S.pending = 0;
    if (id >= S.left) S.left = 0;
    graceLeft();
  }
  function onWorker(m) {
    S.lastWorker = {type: m.type, id: m.id, want: S.wantSeq, partial: !!m.partial, stale: !!m.stale, ok: m.result?.ok, reason: m.result?.reason || m.message || null};
    if (m.type === "ready") { S.workerState = "ready"; graceLeft(); return; }
    if (!m.partial) answered(m.id);
    if (m.id !== S.wantSeq) return;
    if (!m.partial && trace?.id === m.id) finishTrace(m.type === "error" ? "failed" : m.stale || m.capped ? "cancelled" : "completed", true);
    if (m.type === "error") globalThis.console?.warn?.("Route suggestion failed: " + m.message);
    if (m.type !== "result" || m.stale) return;
    show(m.result, m.id, !!m.partial);
  }

  // ------------------------------------------------------------------ board window
  // Use the editor's journal-backed spatial index to send only copper near the requested route.
  const fpRadius = new WeakMap();
  // fp: the part's placed footprint (Waffle.placedFootprint).
  function radiusOf(fp) {
    if (!fp) return 0;
    const rev = host()?.revision?.() ?? 0, cached = fpRadius.get(fp);
    if (cached?.rev === rev) return cached.r;
    let r = 0;
    for (const p of fp.pads || []) r = Math.max(r, Math.hypot(p.x || 0, p.y || 0) + Math.max(p.w || 0, p.h || 0, p.diameter || 0));
    for (const s of fp.shapes || []) for (const q of s.points || []) r = Math.max(r, Math.hypot(q[0], q[1]) + (s.width || 0));
    fpRadius.set(fp, {rev, r}); return r;
  }
  function intersectsBox(it, defs, box) {
    if (it.kind === "part") {
      const r = radiusOf(Waffle.placedFootprint(defs, it));
      return r > 0 && it.x - r <= box[2] && it.x + r >= box[0] && it.y - r <= box[3] && it.y + r >= box[1];
    }
    if (it.kind === "track" || it.kind === "graphic") {
      const pts = it.points;
      if (!Array.isArray(pts) || !pts.length) return false;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i][0], py = pts[i][1];
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
      }
      const w = (it.width || 0) / 2;
      return x0 - w <= box[2] && x1 + w >= box[0] && y0 - w <= box[3] && y1 + w >= box[1];
    }
    if (it.kind === "via" || it.kind === "pad") {
      const r = Math.max(it.diameter || 0, it.w || 0, it.h || 0) / 2 + 0.01;
      return it.x - r <= box[2] && it.x + r >= box[0] && it.y - r <= box[3] && it.y + r >= box[1];
    }
    return false;
  }
  const CELL = 4;
  function windowOf(doc, defs, box) {
    const candidates = host()?.view?.()?.query?.(doc, defs, box) ?? doc.items;
    const out = [];
    for (let i = 0; i < candidates.length; i++) {
      const it = candidates[i];
      if (intersectsBox(it, defs, box)) out.push(it);
    }
    return out;
  }

  // ------------------------------------------------------------------ connections
  // The board's airwires, indexed; null until its connections are read (whenWired).
  function airwires() {
    const stamp = boardStamp();
    if (sameBoard(S.aw)) return S.aw;
    const list = host().connections()?.airwires;
    if (!list) return null;
    if (S.aw?.list === list) return Object.assign(S.aw, stamp);
    const grid = new Map();
    list.forEach((w, k) => {
      const x0 = Math.floor(Math.min(w.from[0], w.to[0]) / CELL), x1 = Math.floor(Math.max(w.from[0], w.to[0]) / CELL), y0 = Math.floor(Math.min(w.from[1], w.to[1]) / CELL), y1 = Math.floor(Math.max(w.from[1], w.to[1]) / CELL);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4000) { (grid.get("big") || grid.set("big", []).get("big")).push(k); return; }
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const key = x * 100003 + y; let l = grid.get(key); if (!l) grid.set(key, l = []); l.push(k); }
    });
    S.aw = {...stamp, list, grid}; return S.aw;
  }
  // Runs again() once the board's connections are read: the ratsnest's pass, or one that runs beside the editor's work.
  function whenWired(again) {
    const waiting = S.waiting = {};
    host().readConnections().then(() => { if (S.waiting === waiting) { S.waiting = null; again(); } },
      error => { if (S.waiting === waiting) { S.waiting = null; host()?.info?.(error.message); } });
  }
  function segD(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]); }
  function airwireAt(p, tol) {
    const {list, grid} = airwires(); let best = null, bd = tol;
    const look = k => { const w = list[k], d = segD(p, w.from, w.to); if (d < bd) { bd = d; best = w; } };
    for (let x = Math.floor((p[0] - tol) / CELL); x <= Math.floor((p[0] + tol) / CELL); x++) for (let y = Math.floor((p[1] - tol) / CELL); y <= Math.floor((p[1] + tol) / CELL); y++) for (const k of grid.get(x * 100003 + y) || []) look(k);
    for (const k of grid.get("big") || []) look(k);
    return best;
  }
  // The target of a connection starting at p on net: topology order first, else the nearest
  // unrouted connection end of the net.
  function targetFrom(net, p) {
    const {list} = airwires();
    let best = null, bd = Infinity;
    for (const w of list) {
      if (w.net !== net) continue;
      const a = dist(p, w.from), b = dist(p, w.to), other = a <= b ? w.to : w.from, near = Math.min(a, b);
      const d = near + 0.05 * dist(p, other);
      if (d < bd) { bd = d; best = {from: p, to: other, net, wire: w}; }
    }
    const T = globalThis.WaffleTopology, H = host();
    try {
      const spec = T?.specFor?.(H.doc(), net), seq = spec ? [spec.source, ...(spec.order || [])].filter(Boolean) : [];
      if (best && seq.length > 1) {
        const ref = l => String(l || "").split(".")[0], wire = best.wire, startRef = ref(dist(p, wire.from) <= dist(p, wire.to) ? wire.fromLabel : wire.toLabel), i = seq.indexOf(startRef);
        if (i >= 0) {
          const want = seq[i + 1] ?? seq[i - 1];
          const w2 = list.find(w => w.net === net && (ref(w.fromLabel) === want || ref(w.toLabel) === want));
          if (w2) best = {from: p, to: ref(w2.fromLabel) === want ? w2.from : w2.to, net, wire: w2, topology: true};
        }
      }
    } catch { /* topology optional */ }
    return best;
  }

  // ------------------------------------------------------------------ triggers
  function routeTool() { const H = host(); return !!H && H.doc?.()?.kind === "pcb" && H.tool?.() === "route"; }
  function sessionAnchor() {
    const s = host()?.routeSessionNow?.(); if (!s || typeof s.anchor !== "function") return null;
    try { const a = s.anchor(); return a ? {...a, session: s, net: s.state?.net || ""} : null; } catch { return null; }
  }
  // Called on pointer moves and editor changes: works out what to suggest; requests only when it changed.
  function probe(p) {
    S.lastPointer = p;
    if (!enabled() || !routeTool() || !onscreen() || efficient()) { cancelWarm(); if (S.result || S.key) clear(); return; }
    if (p && !S.worker && S.workerState === "none" && pref(PREFS.trigger, "hover") !== "start") warmWorker();
    if (S.query && !sameBoard(S.query)) clear();
    if (!airwires()) { if (!S.waiting) whenWired(() => probe(S.lastPointer)); return; }
    const H = host(), v = H.view?.();
    let want = null;
    const an = sessionAnchor();
    if (an) {
      if (!an.net) { if (!S.pinned) clear(); return; }
      const t = targetFrom(an.net, an.point);
      if (t) want = {key: "s|" + an.net + "|" + an.point.map(x => x.toFixed(4)) + "|" + t.to.map(x => x.toFixed(4)) + "|" + an.layer + "|" + an.anchors + "|" + an.width, net: an.net, from: an.point, to: t.to, fromLayer: an.layer, fromFree: an.anchors > 0, session: true, width: an.width};
    } else if (p && !efficient() && pref(PREFS.trigger, "hover") !== "start") {
      const tol = HOVER_PX / Math.max(1e-6, v?.scale?.() || 10);
      const w = airwireAt(p, tol);
      if (w) {
        const near = dist(p, w.from) <= dist(p, w.to);
        const from = near ? w.from : w.to, to = near ? w.to : w.from, layer = startLayer(H);
        want = {key: "a|" + w.net + "|" + from.map(x => x.toFixed(4)) + "|" + to.map(x => x.toFixed(4)) + "|" + layer, net: w.net, from, to, fromLayer: layer};
      }
    }
    if (!want) { if (!S.pinned && S.key) clear(); return; }
    if (want.key === S.key || connKey(want) === S.dismissed) return;
    cancelRequest();
    S.pinned = false; S.key = want.key; S.query = {...want, ...boardStamp()}; S.result = null; S.index = 0; S.trigger = now();
    request();
  }
  // A connection's identity, whatever showed it (hover, live route, next after accept): Esc dismisses that connection.
  const connKey = q => q.net + "|" + [q.from, q.to].map(p => p.map(x => x.toFixed(3)).join(",")).sort().join("|");
  const recordMainMs = (tag, ms) => { if (S.mainMs.length >= 400) S.mainMs.shift(); S.mainMs.push([tag, ms]); };
  function cancelRequest() {
    clearTimeout(S.timer); S.timer = 0; clearTimeout(S.nextTimer); S.nextTimer = 0; S.refreshJob?.cancel(); S.refreshJob = null;
    finishTrace("cancelled");
    S.wantSeq = ++S.seq; S.firstPaint.clear();
    if (S.pending) { S.left = S.pending; graceLeft(); }
  }
  function clear() {
    const redraw = !!S.result;
    cancelRequest(); S.key = ""; S.query = null; S.result = null; S.index = 0; S.pinned = false; tipQuery = null;
    if (redraw) host()?.redrawOverlay?.();
  }
  function schedule(retry) {
    clearTimeout(S.timer); S.timer = 0;
    finishTrace("cancelled");
    const recorder = globalThis.WaffleDiagnostics?.performance, request = recorder?.queue("routing", "request");
    if (request) trace = {request, recorder, attempt: null, id: null};
    let delay = retry ? 0 : DEBOUNCE;
    const hover = !retry && !!S.query && !S.query.session && !S.pinned;
    let adaptiveSuppression = false;
    if (hover) {
      try {
        const A = globalThis.WaffleAdaptive;
        if (A?.enabled?.("suppression")) {
          adaptiveSuppression = true;
          const sensors = globalThis.WaffleAdaptiveSensors;
          const maxDwell = maxDwellMs();
          const evalResult = A.suppression?.evaluate?.("route-suggest", "pcb:hover", {
            velocityPxPerMs: sensors?.pointerVelocity?.() ?? 0,
            settledMs: sensors?.stillMs?.() ?? 0,
            baseDwellMs: DEBOUNCE
          });
          if (evalResult && typeof evalResult === "object") {
            const reason = evalResult.reason;
            if (reason === "quiet" || reason === "moving") {
              delay = Math.max(80, Math.min(maxDwell, Math.round(evalResult.dwellMs || 80)));
            } else if (evalResult.suppressed || evalResult.show === false) {
              finishTrace("cancelled");
              return;
            } else {
              const raw = finite(evalResult.dwellMs) && evalResult.dwellMs > 0 ? evalResult.dwellMs : DEBOUNCE;
              delay = Math.max(DEBOUNCE, Math.min(maxDwell, Math.round(raw)));
            }
          }
        }
      } catch { /* adaptive optional */ }
    }
    const query = S.query;
    let deferrals = 0;
    const fire = () => {
      S.timer = 0;
      if (!S.query || S.query !== query) { finishTrace("cancelled"); return; }
      if (hover && adaptiveSuppression && !S.query.session && !S.pinned && deferrals < 2) {
        let vel = 0;
        try { vel = globalThis.WaffleAdaptiveSensors?.pointerVelocity?.() ?? 0; } catch { vel = 0; }
        if (finite(vel) && vel > velocityThreshold()) {
          deferrals++;
          S.timer = setTimeout(fire, delay);
          return;
        }
      }
      send(S.query);
    };
    S.timer = setTimeout(fire, delay);
  }
  function request() { schedule(false); }

  // ------------------------------------------------------------------ queries
  function exitAxisAt(doc, defs, p) {
    const A = globalThis.Waffle, box = [p[0] - 25, p[1] - 25, p[0] + 25, p[1] + 25];
    for (const it of windowOf(doc, defs, box)) {
      if (it.kind !== "part" || Math.hypot(it.x - p[0], it.y - p[1]) > 25) continue;
      const fp = Waffle.placedFootprint(defs, it, doc); if (!fp) continue;
      for (const pad of fp.pads || []) {
        const c = A.world([pad.x, pad.y], it), w = pad.w || pad.diameter || 0, h = pad.h || pad.diameter || 0;
        if (Math.hypot(c[0] - p[0], c[1] - p[1]) > 1e-3) continue;
        const ang = ((it.angle || 0) + (pad.angle || 0)) * Math.PI / 180;
        return {axis: Math.abs(w - h) < 1e-6 ? null : w > h ? [Math.cos(ang), Math.sin(ang)] : [-Math.sin(ang), Math.cos(ang)], centre: [it.x, it.y], part: it};
      }
    }
    return null;
  }
  // Only a user's accepted routes contribute to their personal preferences.
  function biasFor(doc, defs, net, from, project) {
    const Hb = HB(); if (!Hb?.enabled()) return {};
    const p = Hb.load(project); if (p.routes < 3) return {};
    const rules = globalThis.WaffleRouter.core.rulesFor(doc, {}, project, defs);
    const layers = E().routingLayers(doc, defs, rules, net);
    const needExit = p.exit.long + p.exit.short >= 6 || p.fanout.out + p.fanout.in >= 6;
    const at = needExit ? exitAxisAt(doc, defs, from) : null;
    return Hb.bias(p, Hb.classOf(doc, net, project), layers, {exitAxis: at?.axis || null, fanCentre: at?.centre || null});
  }
  function lengthBand(doc, defs, net, project) {
    const L = globalThis.WaffleLength; if (!L?.targetFor) return null;
    try {
      const t = L.targetFor(doc, defs, net, {project}); if (!t || !finite(t.target)) return null;
      const cur = L.netLength(doc, defs, net).length || 0, tol = finite(t.tolerance) ? t.tolerance : 0;
      const remaining = airwires().list.filter(w => w.net === net).length;
      return {min: t.target - tol, max: t.target + tol, offset: cur, final: remaining <= 1, label: t.xSignal ? "xSignal " + (t.xSignal.name || t.xSignal) : null};
    } catch { return null; }
  }
  function diffPairMap(doc, project) {
    const R = globalThis.WaffleRules;
    const rules = typeof R?.stored === "function" ? R.stored(doc, project) || null : null, signals = project?.signals || null;
    if (sameBoard(S.pairIndex) && S.pairIndex.project === project && S.pairIndex.rules === rules && S.pairIndex.signals === signals) return S.pairIndex.map;
    const map = new Map();
    const pairs = globalThis.WaffleRules?.diffPairs?.(doc, {project}) || [];
    for (const p of pairs) {
      if (p.positive) map.set(p.positive, p);
      if (p.negative) map.set(p.negative, p);
    }
    S.pairIndex = {...boardStamp(), project, rules, signals, map};
    return map;
  }
  function pairFor(doc, defs, net, q, project) {
    try {
      const dp = diffPairMap(doc, project).get(net); if (!dp) return null;
      const partner = dp.positive === net ? dp.negative : dp.positive;
      const near = (pt) => { let best = null, bd = Infinity; for (const w of airwires().list) if (w.net === partner) for (const e of [w.from, w.to]) { const d = dist(e, pt); if (d < bd) { bd = d; best = {w, e}; } } return best; };
      const a = near(q.from); if (!a || dist(a.e, q.from) > 3) return null;
      const b = a.w.from === a.e ? a.w.to : a.w.from;
      const r = globalThis.WaffleRouter.core.rulesFor(doc, {}, project, defs).diffPair(dp.positive, dp.negative, dp.name, q.fromLayer || "Top", q.from);
      return {partner, from2: a.e, to2: b, gap: r.gap, width: r.width, maxUncoupled: r.maxUncoupled};
    } catch { return null; }
  }
  function boardPayload(doc, project) {
    // The board's other fields (drawing, stack-up) change only with its revision: send() posts them once
    // per revision. Nothing the worker loads reads the 3D bodies (bodyModels), the larger part of a board.
    // The worker reads a board copy outside the project, so it carries the board's rules (project-rules.js).
    const board = {};
    for (const k of Object.keys(doc)) if (k !== "items" && k !== "bodyModels") board[k] = doc[k];
    if (board.pcbDrawing?.pours) board.pcbDrawing = {...board.pcbDrawing, pours: WaffleCopper.regions(doc)};
    const rules = globalThis.WaffleRules?.stored?.(doc, project); if (rules) board.rules = rules;
    return board;
  }
  // Builds the posted query: the window of copper around the connection and the soft preferences.
  function build(q, needBoard = true) {
    const H = host(), doc = H.doc(), defs = H.defs(), project = H.project?.();
    const span = dist(q.from, q.to), margin = Math.max(2.5, Math.min(25, span * 0.45)) + 2;
    const box = [Math.min(q.from[0], q.to[0]) - margin, Math.min(q.from[1], q.to[1]) - margin, Math.max(q.from[0], q.to[0]) + margin, Math.max(q.from[1], q.to[1]) + margin];
    let items = windowOf(doc, defs, box);
    // A live route's shoved copper is where the router has it.
    if (q.session) {
      try {
        const s = H.routeSessionNow?.(), plan = s?.commit?.({gloss: false, removeLoops: false, keepScene: true, makeId: () => "rs-live"});
        if (plan?.modify?.length) { const m = new Map(plan.modify.map(x => [x.id, x])); items = items.map(it => m.has(it.id) ? {...it, ...m.get(it.id)} : it); }
        if (plan?.add?.length) items = items.concat(plan.add.filter(i => i.kind === "via"));
      } catch { /* keep the board as is */ }
    }
    const board = needBoard ? boardPayload(doc, project) : null;
    const ids = new Set(); for (const it of items) if (it.kind === "part") ids.add(it.def);
    const pair = pairFor(doc, defs, q.net, q, project);
    const query = {net: q.net, from: q.from, to: q.to, fromLayer: q.fromLayer, fromFree: !!q.fromFree, bias: biasFor(doc, defs, q.net, q.from, project), unit: host()?.units?.(), length: pair ? null : lengthBand(doc, defs, q.net, project), pair,
      budgetMs: SEARCH_MS, alternatives: true, shove: !q.session, margin: margin - 2};
    return {board, doc, items, defs, ids, query, project};
  }
  function send(q) {
    if (S.query !== q || !sameBoard(q) || !routeTool() || !enabled() || !onscreen() || efficient()) {
      finishTrace("cancelled");
      return;
    }
    const current = trace;
    current?.request.start();
    const t0 = now();
    const w = S.worker || startWorker();
    const revised = !sameBoard(S.sentStamp);
    let b;
    try { b = build(q, !w || revised); } catch (e) { finishTrace("failed"); globalThis.console?.warn?.(e); return; }
    recordMainMs("build", now() - t0);
    const id = S.wantSeq = ++S.seq;
    if (current) current.id = id;
    // A worker with no query for IDLE_STOP ms (a minute in Efficiency mode) is stopped; the next query restarts it.
    armIdleStop();
    const options = {project: b.project ? {name: b.project.name} : null, locked: []};
    if (w) {
      if (revised) { S.sentDefs.clear(); S.sentStamp = boardStamp(); }
      const fresh = [], defIds = [...b.ids];
      for (const id2 of defIds) { const d = b.defs.get(id2); if (d && S.sentDefs.get(id2) !== d) { fresh.push(d); S.sentDefs.set(id2, d); } }
      S.pending = id;
      if (current) current.attempt = current.recorder.begin("routing", "compute");
      try { (S.worker || w).postMessage({type: "suggest", id, board: revised ? b.board : null, items: b.items, defs: fresh, defIds, query: b.query, options}); recordMainMs("post", now() - t0); return; }
      catch { current?.attempt?.end("failed"); stopWorker(true); S.workerState = "broken"; }
    }
    // No worker (tests, locked-down webviews): run here after the frame, with a small budget.
    if (!b.board) b.board = boardPayload(b.doc, b.project);
    if (current) current.attempt = current.recorder.queue("routing", "fallback");
    setTimeout(() => {
      if (id !== S.wantSeq) { finishTrace("cancelled", false, current); return; }
      let r;
      current?.attempt?.start();
      try { r = globalThis.WaffleRouter.core.realtime(() => E().suggest(WaffleCopper.part(b.board, b.items), b.defs, {...b.query, budgetMs: 40}, options)); }
      catch (error) { finishTrace("failed", false, current); throw error; }
      finishTrace(r?.timeout ? "cancelled" : "completed", true, current);
      show(r, id, false);
    }, 0);
  }
  function show(result, id, partial) {
    if (id !== S.wantSeq || !S.query || !sameBoard(S.query) || !routeTool() || !enabled() || !onscreen()) return;
    if (!result?.ok) { if (!partial) { S.result = null; host()?.redrawOverlay?.(); } return; }
    const span = globalThis.WaffleDiagnostics?.performance?.begin("routing", "publish");
    const keep = S.result && partial === false ? S.result.alternatives[S.index] : null;
    S.result = {...result, net: S.query.net, partial};
    if (keep) { const i = result.alternatives.findIndex(a => a.kind === keep.kind); S.index = i >= 0 ? i : 0; } else if (partial) S.index = 0;
    if (!S.firstPaint.has(id)) {
      S.firstPaint.set(id, {t0: S.trigger, t1: 0, worker: result.ms});
      if (!S.query.session && !S.pinned) {
        try {
          if (globalThis.WaffleAdaptive?.enabled?.("suppression")) {
            globalThis.WaffleAdaptive.suppression?.record?.("route-suggest", "pcb:hover", "shown");
          }
        } catch { /* adaptive optional */ }
      }
    }
    span?.end("completed");
    host()?.redrawOverlay?.();
  }

  // ------------------------------------------------------------------ drawing
  function current() {
    return S.result && sameBoard(S.query) && routeTool() && onscreen() ? S.result.alternatives?.[S.index] || null : null;
  }
  function paint(g, env) {
    const t = now();
    const alt = current();
    if (alt && S.query) {
      const rec = S.firstPaint.get(S.wantSeq);
      if (rec && !rec.t1) { rec.t1 = t; S.lat.push(t - rec.t0); if (S.lat.length > 400) S.lat.shift(); }
      g.save(); g.lineCap = "round"; g.lineJoin = "round";
      const px = 1 / (env.scale || 1), ink = globalThis.WafflePCBAppearance?.system?.selection || "#f0f0f0"; // the theme's selection ink: white on dark boards, dark on light ones
      for (const m of alt.modify || []) {
        if (!m.points) continue;
        g.globalAlpha = .28; g.strokeStyle = ink; g.lineWidth = .2; g.setLineDash([4 * px, 3 * px]);
        g.beginPath(); m.points.forEach((p, k) => k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke();
      }
      g.setLineDash([]);
      for (const l of alt.legs) {
        const col = env.copper ? env.copper(l.layer) : "#d4a017";
        g.globalAlpha = .34; g.strokeStyle = col; g.lineWidth = l.width;
        g.beginPath(); l.points.forEach((p, k) => k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke();
        g.globalAlpha = .9; g.strokeStyle = col; g.lineWidth = 1.2 * px; g.setLineDash([5 * px, 4 * px]);
        g.beginPath(); l.points.forEach((p, k) => k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke(); g.setLineDash([]);
      }
      const pv = globalThis.WaffleRouter?.core?.previewVias ? globalThis.WaffleRouter.core.previewVias(alt.vias) : alt.vias;
      for (const v of pv) {
        g.globalAlpha = .4; g.fillStyle = env.copper ? env.copper("Multi") : "#c0c0c0";
        g.beginPath(); g.arc(v.x, v.y, v.diameter / 2, 0, Math.PI * 2); g.fill();
        g.globalAlpha = .9; g.strokeStyle = ink; g.lineWidth = 1.2 * px; g.beginPath(); g.arc(v.x, v.y, v.drill / 2, 0, Math.PI * 2); g.stroke();
      }
      // The target end.
      const end = S.query.to; g.globalAlpha = .9; g.strokeStyle = ink; g.lineWidth = 1.3 * px;
      g.beginPath(); g.arc(end[0], end[1], 5 * px, 0, Math.PI * 2); g.stroke();
      g.restore();
    }
    // Settle flash of an accepted suggestion (route-feel's settle token; fades only when reduced).
    if (S.flash) {
      const F = globalThis.WaffleRouteFeel, TK = F?.tokens?.() || {settle: 220}, k = (t - S.flash.t0) / (TK.settle || 220);
      if (k >= 1 || F?.fadesOK?.() === false) S.flash = null;
      else {
        g.save(); g.lineCap = "round"; g.lineJoin = "round"; g.globalAlpha = .55 * (1 - k); g.strokeStyle = globalThis.WafflePCBAppearance?.system?.selection || "#ffffff";
        for (const l of S.flash.legs) { g.lineWidth = l.width * (1 + .6 * (1 - k)); g.beginPath(); l.points.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke(); }
        g.restore();
        queueMicrotask(() => host()?.redrawOverlay?.());
      }
    }
  }
  // The key that accepts the suggestion on this canvas, kept so that a pointer redraw does not look it up again.
  let tipQuery, tipAllowsTab, tipKey = "";
  function suggestionKey() {
    const allowsTab = tabAccepts();
    if (tipQuery === S.query && tipAllowsTab === allowsTab) return tipKey;
    tipQuery = S.query; tipAllowsTab = allowsTab;
    const K = globalThis.WaffleKeymap;
    return tipKey = K?.display(K.hintKey("route-suggest-accept", "pcb", {tool: host()?.tool?.(), count: 0, suggestion: visible(), suggestTab: allowsTab})) || "";
  }
  globalThis.WaffleKeymap?.onChange(() => { tipQuery = null; if (visible()) host()?.redrawOverlay?.(); });

  const lengthText = (mm, digits = 2) => globalThis.Waffle.units.readout(mm, host()?.units?.(), digits);
  // Rows for route-feel.js's head tip: "1/3 · 2 vias · 14.2 mm" and why it looks that way.
  function tipRows() {
    const alt = current(); if (!alt || !S.query) return [];
    const n = S.result.alternatives.length, len = lengthText(alt.length, 1);
    const head = (n > 1 ? S.index + 1 + "/" + n + " · " : "") + (alt.viaCount === 1 ? "1 via" : alt.viaCount + " vias") + " · " + len + (alt.kind !== "best" ? " · " + alt.label : "");
    const shortcut = suggestionKey();
    const rows = [{text: (shortcut ? shortcut + " · " : "") + head, a: 1}];
    const why = (alt.reasons || []).find(r => /learned|xSignal|Length|pair|Push/.test(r)) || alt.reasons?.[0];
    if (why) rows.push({text: why, a: .85});
    return rows;
  }

  // ------------------------------------------------------------------ keys
  const visible = () => !!(enabled() && current() && S.query && routeTool());
  const tabAccepts = () => visible() && pref(PREFS.tab, "ghost") !== "altium";
  function validatePush(doc, defs, part, net, pairPartner, project, revision) {
    const R = globalThis.WaffleRouter, C = R?.core, Eg = E();
    if (!R || !C || !Eg) return {ok: false, reason: "router unavailable"};
    const modMap = new Map();
    for (const m of part.modify || []) modMap.set(m.id, m);
    const byId = new Map((doc.items || []).map(it => [it.id, it]));
    for (const id of modMap.keys()) {
      const orig = byId.get(id);
      if (!orig || orig.locked) return {ok: false, reason: "a shoved item changed or is locked"};
    }
    const rules = C.rulesFor(doc, {}, project, defs);
    const W = R.world(doc, defs, {revision: revision ?? host()?.revision?.(), project, rules});
    W.scene.reset();
    try {
      for (const m of part.modify || []) {
        const ow = W.ownerById.get(m.id);
        if (ow == null) return {ok: false, reason: "a shoved item changed or is locked"};
        const orig = byId.get(m.id), it = {...orig, ...m}, rec = W.owners[ow];
        if (it.kind === "track" && Array.isArray(it.points) && it.points.length > 1) {
          W.scene.set(ow, {kind: "track", points: it.points, width: it.width, layer: it.layer, net: rec.net});
        } else if (it.kind === "via") {
          const span = WaffleLayers.copperSpan(it) || [0, 127];
          W.scene.set(ow, {kind: "via", x: it.x, y: it.y, diameter: finite(it.diameter) ? it.diameter : 0.6, lo: span[0], hi: span[1], net: rec.net});
        }
      }
      const baseCheck = Eg.validate(doc, defs, {...part, net, pairPartner}, {world: W, rules, net, project});
      if (!baseCheck.ok) return baseCheck;
      for (const m of part.modify || []) {
        const orig = byId.get(m.id), it = {...orig, ...m}, own = W.ownerById.get(m.id);
        if (it.kind === "track" && Array.isArray(it.points) && it.points.length > 1) {
          const res = R.check(W, rules, {net: it.net || "", layer: it.layer, width: it.width, points: it.points, selfOwner: own});
          if (!res.ok || !it.points.every(p => C.insideOutline(W, p[0], p[1]))) return {ok: false, reason: "a shoved track would violate a clearance"};
        } else if (it.kind === "via") {
          const nid = W.netIds.has(it.net) ? W.netIds.get(it.net) : it.net ? 1e9 : C.NONET;
          if (!C.viaParts(it).every(pt => C.movedViaClear(W, rules, nid, it.net || "", it, pt.diameter / 2, pt.lo, pt.hi, own ?? -2)))
            return {ok: false, reason: "a shoved via would violate a clearance"};
        }
      }
      return {ok: true};
    } finally {
      W.scene.reset();
    }
  }
  function accept(mode = "all") {
    const H = host(), alt0 = current(); if (!alt0 || !H) return false;
    const doc = H.doc(), defs = H.defs(), q0 = S.query, wasHover = !!q0 && !q0.session && !S.pinned, result = S.result, net = q0.net, Eg = E();
    if (mode === "word" && alt0.modify?.length) { H.info?.("Push suggestions apply as a whole.[ {route-suggest-accept} accepts.]"); return true; }
    let part = alt0, rest = null, atVia = false;
    if (mode === "word") { const st = Eg.steps(alt0); if (st.length > 1) { ({head: part, rest} = Eg.prefix(alt0, 0)); atVia = !!st[0].via; } }
    // Re-check on the full board before it becomes copper (the worker saw a window).
    const v = part.modify?.length
      ? validatePush(doc, defs, part, net, S.query.pair?.partner, H.project?.(), H.revision?.())
      : Eg.validate(doc, defs, {...part, net, pairPartner: S.query.pair?.partner}, {revision: H.revision?.(), net, project: H.project?.()});
    if (!v.ok) { H.info?.("Suggestion is out of date (" + v.reason + ") — recomputing."); S.key = ""; probe(S.lastPointer); return true; }
    const plan = Eg.toPlan(part, {net, makeId: () => globalThis.Waffle.id()});
    // A live route ends here: its anchored copper and the suggestion become one undo step.
    let pre = null;
    const s = S.query.session ? H.routeSessionNow?.() : null;
    // A live route moved on (a click, Backspace, a layer change) since this ghost: recompute, never stitch.
    const an = s ? sessionAnchor() : null;
    if (s && (!an || dist(an.point, S.query.from) > 1e-6 || an.layer !== S.query.fromLayer)) { S.key = ""; probe(S.lastPointer); H.info?.("Updating the suggestion…"); return true; }
    if (s) {
      try {
        const sp = s.commit({gloss: false});
        plan.add = [...sp.add, ...plan.add]; plan.modify = [...(sp.modify || []), ...plan.modify]; plan.remove = [...(sp.remove || [])];
      } catch { /* suggestion only */ }
      H.setTool?.("route");   // ends the live route (its copper is in this plan); the tool stays Route
    }
    pre = {preview: part.legs.map(l => ({points: l.points, width: l.width, layer: l.layer}))};
    let placed = false;
    const board = H.doc(), touched = [];
    H.edit(() => { globalThis.WaffleRouter.apply(board, plan, touched); placed = true; }, "Accept route suggestion", () => globalThis.WaffleRouter.planHint(board, plan, touched));
    if (!placed) return true;
    cancelRequest();
    S.accepting = true;
    try { globalThis.WaffleRouteFeel?.committed?.({add: plan.add.filter(i => part.legs.some(l => l.points === i.points || sameLine(l.points, i.points)))}, pre); } catch { /* motion optional */ }
    S.accepting = false;
    S.flash = globalThis.WaffleRouteFeel?.fadesOK?.() === false ? null : {legs: part.legs, t0: now()};
    try { HB()?.observe?.(plan, H.doc(), defs, {source: "accepted", project: H.project?.()}); } catch { /* learning optional */ }
    if (wasHover) {
      try {
        if (globalThis.WaffleAdaptive?.enabled?.("suppression")) {
          globalThis.WaffleAdaptive.suppression?.record?.("route-suggest", "pcb:hover", "accept");
        }
        globalThis.WaffleAdaptiveSensors?.noteAccept?.("route-suggest", "pcb:hover");
      } catch { /* adaptive optional */ }
    }
    const accLen = part.legs.reduce((a, l) => a + Eg.pathLength(l.points), 0);
    H.info?.((rest ? "Accepted up to the " + (atVia ? "via" : "bend") : "Suggestion accepted") + " · " + lengthText(accLen) + (rest ? ".[ {route-suggest-word} accepts the next segment.][ {route-suggest-accept} accepts the rest.]" : ""));
    if (rest && rest.legs.some(l => l.points.length > 1)) {
      rest.length = rest.legs.reduce((a, l) => a + E().pathLength(l.points), 0); rest.viaCount = rest.vias.reduce((n, v) => n + (v.parts?.length || 1), 0);
      S.result = {...result, alternatives: [rest]}; S.index = 0; S.pinned = true; S.key = "p|" + q0.key;
      S.query = {...q0, ...boardStamp(), session: false};
    } else {
      S.result = null; S.query = null; S.key = ""; S.pinned = false;
      if (!efficient() && pref(PREFS.next, true) !== false) {
        const stamp = boardStamp();
        S.nextTimer = setTimeout(() => {if (sameBoard(stamp)) nextNear(q0.to);}, 40);
      }
    }
    H.redrawOverlay?.();
    return true;
  }
  const sameLine = (a, b) => a.length === b.length && a.every((p, i) => Math.abs(p[0] - b[i][0]) < 1e-6 && Math.abs(p[1] - b[i][1]) < 1e-6);
  // Keep going: the unrouted connection nearest the accepted end.
  function nextNear(p) {
    if (!enabled() || !routeTool() || !onscreen() || efficient()) return;
    if (!airwires()) { const stamp = boardStamp(); whenWired(() => { if (sameBoard(stamp)) nextNear(p); }); return; }
    const {list} = airwires(); let best = null, bd = 15;
    for (const w of list) for (const [a, b] of [[w.from, w.to], [w.to, w.from]]) { const d = dist(a, p); if (d < bd) { bd = d; best = {w, from: a, to: b}; } }
    if (!best) { host()?.info?.("No unrouted connection nearby."); return; }
    if (connKey({net: best.w.net, from: best.from, to: best.to}) === S.dismissed) return;
    S.key = "n|" + best.w.net + "|" + best.from.map(x => x.toFixed(4)); S.pinned = true; S.trigger = now();
    const fromLayer = startLayer(host());
    S.query = {...boardStamp(), key: S.key, net: best.w.net, from: best.from, to: best.to, fromLayer};
    S.result = null; S.index = 0; request();
  }
  function cycle(step = 1) {
    if (!current()) return false;
    const n = S.result.alternatives.length; S.index = (S.index + step + n) % n;
    const a = current(); host()?.info?.("Suggestion " + (S.index + 1) + "/" + n + ": " + a.label + " · " + a.viaCount + " via" + (a.viaCount === 1 ? "" : "s") + " · " + lengthText(a.length));
    host()?.redrawOverlay?.(); return true;
  }
  function dismiss() {
    if (!S.key) return false;
    const wasHover = !!S.query && !S.query.session && !S.pinned;
    S.dismissed = S.query ? connKey(S.query) : S.key;
    clear();
    if (wasHover) {
      try {
        if (globalThis.WaffleAdaptive?.enabled?.("suppression")) {
          globalThis.WaffleAdaptive.suppression?.record?.("route-suggest", "pcb:hover", "dismiss");
        }
      } catch { /* adaptive optional */ }
    }
    return true;
  }
  function toggle() {
    const v = !enabled();
    try { (globalThis.WafflePref || globalThis.WafflePrefs)?.set?.(PREFS.on, v); } catch { /* prefs optional */ }
    if (!v) clear();
    syncMenu();
    host()?.info?.(v ? "Route suggestions on" : "Route suggestions off"); return v;
  }

  // ------------------------------------------------------------------ install
  function onPointer(e) {
    // Nothing to do (and no layout read) unless the Route tool is on a board.
    const H = host(); if (!routeTool()) { if (S.key) clear(); return; }
    const c = H.canvas?.(); if (!c || e.target !== c || !enabled()) return;
    S.refreshJob?.cancel(); S.refreshJob = null;
    const r = c.getBoundingClientRect(), p = H.view().screenToWorld([e.clientX - r.left, e.clientY - r.top]);
    const t0 = now(); probe(p); const ms = now() - t0; if (ms > 0.05) recordMainMs("probe", ms);
  }

  function changed() {
    const H = host(); clear();
    if (!enabled() || !routeTool() || !onscreen() || !(sessionAnchor() || !efficient() && S.lastPointer)) return;
    S.refreshJob = WaffleFollow.stage("idle", "route-suggestions", current => {
      S.refreshJob = null;
      if (current()) probe(S.lastPointer);
    });
  }
  // Commands and default keys (lazy, so eager JS stays small; keymap.js only knows the contexts
  // "suggestion" and "suggestTab"). Users rebind them in Keyboard Shortcuts like any command.
  function registerCommands() {
    const K = globalThis.WaffleKeymap; if (!K?.registerCommand || K.command?.("route-suggest-accept")) return;
    const add = spec => { try { K.registerCommand(spec); } catch { /* already there */ } };
    const tip = {category: "Routing", when: "pcb && canvas && suggestion", priority: true};
    add({id: "route-suggest-accept", title: "Accept route suggestion", ...tip, short: "Accept suggestion", defaultKeys: [{key: "Tab", when: "suggestTab"}, "Alt+Enter"]});
    add({id: "route-suggest-next", title: "Next route suggestion", ...tip, defaultKeys: ["Shift+Tab", "Alt+]"]});
    add({id: "route-suggest-prev", title: "Previous route suggestion", ...tip, defaultKeys: ["Alt+["]});
    add({id: "route-suggest-word", title: "Accept route suggestion to the next bend or via", ...tip, defaultKeys: ["Mod+Right"]});
    add({id: "route-suggest-dismiss", title: "Dismiss route suggestion", ...tip, defaultKeys: ["Escape"]});
    add({id: "route-suggest-toggle", title: "Toggle route suggestions", category: "Routing", when: "pcb"});
    add({id: "route-habits", title: "Routing habits…", category: "Routing", when: "pcb"});
  }
  function syncMenu() { globalThis.WaffleNavCommon?.setChecked?.("route-suggest-toggle", enabled()); }
  function install() {
    const H = host(); if (S.installed || !H) return;
    S.installed = true;
    registerCommands();
    const N = globalThis.WaffleNavCommon;
    N?.menuItem?.("route", "route-suggest-toggle", "Route suggestions", {after: "drag-reroute-toggle", scope: "pcb", checkable: true, checked: enabled()});
    N?.menuItem?.("route", "route-habits", "Routing habits…", {after: "route-suggest-toggle", scope: "pcb"});
    syncMenu();
    const watchPrefs = P => P?.on?.("routing.suggest", ({key}) => { if (key === PREFS.on) { syncMenu(); if (!enabled()) { cancelWarm(); clear(); } } });
    if (globalThis.WafflePrefs) watchPrefs(globalThis.WafflePrefs);
    else globalThis.WaffleLazy?.need?.("WafflePrefs")?.then?.(watchPrefs, e => H.info?.(e.message));
    // Clicks and keys change a live route's anchor without moving the pointer.
    const later = e => {
      if (e.target === host()?.canvas?.()) setTimeout(() => probe(S.lastPointer), 0);
      else if (S.key) setTimeout(() => {if (!routeTool()) clear();}, 0);
    };
    globalThis.document?.addEventListener?.("pointerup", later, {capture: true, passive: true});
    globalThis.addEventListener?.("keyup", later, true);
    H.addRenderer?.(() => (current() && S.query) || S.flash ? {overlay: paint} : null);
    H.registerAction?.("route-suggest-accept", () => accept("all")); H.registerAction?.("route-suggest-next", () => cycle(1));
    H.registerAction?.("route-suggest-prev", () => cycle(-1)); H.registerAction?.("route-suggest-word", () => accept("word"));
    H.registerAction?.("route-suggest-dismiss", () => dismiss()); H.registerAction?.("route-suggest-toggle", () => toggle());
    H.registerAction?.("route-habits", () => globalThis.WafflePrefs?.open?.("route-suggestions"));
    globalThis.document?.addEventListener?.("pointermove", onPointer, {capture: true, passive: true});
    globalThis.document?.addEventListener?.("pointerleave", e => {
      if (e.target !== host()?.canvas?.()) return;
      S.lastPointer = null;
      if (!S.query?.session && !S.pinned) clear();
    }, true);
    H.on?.("tool", () => {
      if (routeTool()) scheduleWarm();
      else { cancelWarm(); clear(); }
    });
    // Lazy load via armRouter() runs install() after setTool("route") already emitted "tool":
    // schedule idle warm-up after a short settle so cold-start routing pre-warms without eager startup work.
    if (routeTool()) scheduleWarm(60);
    H.on?.("document", () => { S.lastPointer = null; S.dismissed = ""; S.aw = null; S.pairIndex = null; tipQuery = null; cancelWarm(); clear(); });
    H.on?.("replace", () => { S.lastPointer = null; S.dismissed = ""; S.aw = null; S.pairIndex = null; tipQuery = null; clear(); stopWorker(); });
    H.on?.("change", changed);
    globalThis.WafflePower?.onChange?.(state => {
      if (!state.visible || state.efficient) {
        S.lastPointer = null; clear(); stopWorker();
      }
    });
  }
  function debug() {
    const lat = S.lat.slice().sort((a, b) => a - b), q = p => lat.length ? +lat[Math.min(lat.length - 1, Math.floor(p * (lat.length - 1)))].toFixed(2) : null;
    return {last: S.lastWorker || null, visible: visible(), key: S.key, alternatives: S.result?.alternatives?.length || 0, index: S.index, worker: S.workerState, latency: {n: lat.length, p50: q(.5), p95: q(.95), max: q(1)},
      main: S.mainMs.slice(-200), query: S.query && {net: S.query.net, from: S.query.from, to: S.query.to}};
  }
  // route-feel.js committed(): a hand-routed track (an accepted suggestion learns in accept()).
  function learned(plan) {
    if (S.accepting) return;
    const H = host(); if (!H) return;
    try { HB()?.observe?.(plan, H.doc(), H.defs(), {source: "hand", project: H.project?.()}); } catch { /* learning optional */ }
  }
  // Headless and MCP: suggestions for a connection on a whole board, no UI.
  function suggestFor(doc, defs, q, o = {}) {
    const project = o.project || null, Hb = HB();
    let bias = q.bias;
    if (!bias && Hb && o.habits !== false && (o.profile || Hb.enabled())) {
      const rules = globalThis.WaffleRouter.core.rulesFor(doc, {}, project, defs), layers = E().routingLayers(doc, defs, rules, q.net);
      const prof = o.profile || Hb.load(project);
      bias = prof.routes >= 3 ? Hb.bias(prof, Hb.classOf(doc, q.net, project), layers) : {};
    }
    return E().suggest(doc, defs, {alternatives: true, shove: true, budgetMs: 400, ...q, bias}, {project, revision: o.revision});
  }
  if (globalThis.document) setTimeout(() => { if (host()) install(); else globalThis.WaffleNavCommon?.ready?.(install); }, 0);
  registerCommands();
  return Object.freeze({visible, tabAccepts, accept, cycle, dismiss, toggle, tipRows, probe, paint, debug, suggestFor, install, learned, registerCommands, current: () => current(),
    stopWorker, _state: S, _build: q => build(q)});
})();
