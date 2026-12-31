"use strict";
if (!globalThis.WafflePCBPours && typeof require === "function") require("../../kernel/geometry/pcb-pours.js");
if (!globalThis.WafflePathRecord && typeof require === "function") require("../../shared/geometry-graphics/path-record.js");
if (!globalThis.WaffleIdle && typeof require === "function") require("../loader-workers/idle.js");
if (!globalThis.WafflePower && typeof require === "function") require("../loader-workers/power.js");

// Shell display owner for poured copper: Path2D caching, display LOD simplification,
// frame view/damage tokens, and the live-pour display slot.
globalThis.WafflePourPaint = (() => {
  const P = globalThis.WafflePCBPours;
  const navHost = () => globalThis.WaffleNavHost;
  const pathRecordHost = () => globalThis.WafflePathRecord;
  const idleHost = () => globalThis.WaffleIdle;
  const powerHost = () => globalThis.WafflePower;
  const paths = new Map(), PATH_BUDGET = 400000, RUN_PATH_BUDGET = 600000;
  let pathVertices = 0, runPathVertices = 0;

  // No closePath: the path is only filled, which closes each ring, and Chrome's
  // Path2D.closePath costs time proportional to the whole path (quadratic over many holes).
  // Its commands are not recorded for printing (path-record.js): `again` gives the rings if it is printed.
  function newPath(draw, again) {
    const R = pathRecordHost();
    if (R) return R.rings(draw, again);
    const p = new Path2D(); draw(p); return p;
  }
  function ringsPath(rings, again = () => rings) {
    return newPath(p => {
      for (const xy of rings) {
        p.moveTo(xy[0], xy[1]);
        for (let i = 2; i < xy.length; i += 2) p.lineTo(xy[i], xy[i + 1]);
      }
    }, again);
  }
  // A run's path, kept with the run while the run paths are within their budget.
  function runPath(e) {
    if (e.path) return e.path;
    const p = ringsPath(P.ringsOf(e), () => P.ringsOf(e));
    e.path = p; runPathVertices += e.vertices;
    if (runPathVertices > RUN_PATH_BUDGET) {
      P.forEachCachedRun(x => {
        if (runPathVertices <= RUN_PATH_BUDGET) return false;
        if (x.path && x !== e) { x.path = null; runPathVertices -= x.vertices; }
      });
    }
    return p;
  }
  // A region's path: its runs' paths joined (Path2D.addPath copies a path's verbs and points natively;
  // the even-odd fill of the joined path is the fill of the same rings drawn one by one).
  function joinPaths(list, again) {
    if (list.length === 1) return list[0];
    return newPath(p => { for (const q of list) p.addPath(q); }, again);
  }
  function pathOf(region) {
    let e = paths.get(region);
    if (e && !P.sameGeometry(e, region)) { paths.delete(region); pathVertices -= e.count; e = null; }
    if (!e) {
      try {
        const runs = P.runEntries(region); let count = 0;
        for (const r of runs) count += r.vertices;
        e = {path: typeof Path2D.prototype.addPath === "function"
          ? joinPaths(runs.map(runPath), () => P.runEntries(region).flatMap(P.ringsOf))
          : ringsPath(P.contours(region)), count};
      } catch { e = {path: null, count: 0}; } // silent: optional-cache: unreadable region skips canvas path
      e.data = P.dataKey(region); e.ringCount = region.count;
      paths.set(region, e); pathVertices += e.count;
      if (pathVertices > PATH_BUDGET) {
        const old = Date.now() - 1000;
        for (const [r, x] of paths) {
          if (pathVertices <= PATH_BUDGET) break;
          if (r !== region && (x.used < old || pathVertices > 3 * PATH_BUDGET)) { paths.delete(r); pathVertices -= x.count; }
        }
      }
    } else { paths.delete(region); paths.set(region, e); }
    e.used = Date.now();
    return e.path;
  }
  // Build a region's canvas path ahead of its first paint (live pours do it in an idle slice).
  function warm(region) { if (typeof Path2D === "function" && region && P.hasData(region)) pathOf(region); }
  function paint(ctx, region) { paintWith(ctx, region, () => fill(ctx, region)); }
  // How a region paints, given its fill (canvas-fast.js passes the rings in view): a Repour All reveal
  // (pour-anim.js: an alpha and a sweep clip, while a run shows), then the live pour tile patches.
  function paintWith(ctx, region, fillIt) {
    const slot = P.displaySlot(), a = globalThis.WafflePourAnim?.of?.(region);
    if (!a) { if (!slot?.paint?.(ctx, region, fillIt)) fillIt(); return; }
    if (!(a.alpha > 0)) return;
    ctx.save(); ctx.globalAlpha *= a.alpha;
    if (a.clip) { ctx.beginPath(); ctx.rect(a.clip[0], -1e7, a.clip[1] - a.clip[0], 2e7); ctx.clip(); }
    if (!slot?.paint?.(ctx, region, fillIt)) fillIt();
    ctx.restore();
  }
  function fill(ctx, region) {
    if (typeof Path2D === "function") {
      const e = lodPath(ctx, region);
      if (e) { ctx.fill(e.path, "evenodd"); return; }
      const path = pathOf(region); if (path) ctx.fill(path, "evenodd");
    } else {
      let rings; try { rings = P.contours(region); } catch { return; } // silent: optional-cache: unreadable region skips canvas fill
      ctx.beginPath(); for (const xy of rings) {
        ctx.moveTo(xy[0], xy[1]); for (let i = 2; i < xy.length; i += 2) ctx.lineTo(xy[i], xy[i + 1]); ctx.closePath();
      }
      ctx.fill("evenodd");
    }
  }

  // ---- display LOD
  // A big region whose vertices crowd within a device pixel fills rings simplified to LOD.tolerance px
  // (radial, then Douglas-Peucker; every ring kept, 3+ vertices). Level L is within LOD_BASE*2^L mm of
  // the stored rings; a frame uses the coarsest built level within tolerance, the stored rings below
  // LOD_MIN. Built in idle slices from the stored rings. Display only: hit tests, DRC, Gerber and data
  // never see them; print/PDF fill the stored rings, a raster export its own resolution's level.
  // A canvas keeps the board layer it painted while LOD.version stays, so what the idle slices build is held
  // in lodBuilt (by cached run) and lodDone (jobs) until the queue is empty, and published with a new version.
  const LOD_BASE = .002, LOD_MIN = 4, LOD_MAX = 10, LOD_REGION_MIN = 1500, LOD_BUDGET = 1000000;
  const lodCache = new Map(), lodQueue = [], lodDone = [], lodBuilt = new Map();
  let lodVertices = 0, lodScheduled = false;
  const LOD = {
    enabled: true, tolerance: .5, version: 0, keyAt, levelOf, errorPx: lodErrorPx,
    stats: () => ({regions: lodCache.size, vertices: lodVertices, queued: lodQueue.length, built: LOD.built, buildMs: +LOD.buildMs.toFixed(1), saved: LOD.saved}),
    built: 0, buildMs: 0, saved: 0,
  };
  function lodLevel(ctx) {
    if (!LOD.enabled || typeof ctx?.getTransform !== "function" || typeof ctx.fill !== "function") return -1;
    const C = globalThis.CanvasRenderingContext2D, O = globalThis.OffscreenCanvasRenderingContext2D;
    if (!(C && ctx instanceof C) && !(O && ctx instanceof O)) return -1;
    const m = ctx.getTransform();
    return levelOf(Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)));
  }
  // The level for k device pixels per mm (-1: the stored rings).
  function levelOf(k, region) {
    if (!LOD.enabled || !(k > 0)) return -1;
    if (region && (!(region.count > 0) || P.verticesOf(region) < LOD_REGION_MIN)) return -1;
    const L = Math.floor(Math.log2(LOD.tolerance / k / LOD_BASE));
    return L < LOD_MIN ? -1 : Math.min(L, LOD_MAX);
  }
  function lodErrorPx(level, k) {
    if (level < 0) return 0;
    if (!LOD.enabled) return Infinity;
    return LOD_BASE * (2 ** level) * k;
  }
  function keyAt(k) {
    const level = levelOf(k);
    return level < 0 ? "stored" : level + ":" + LOD.version;
  }
  function lodPath(ctx, region) {
    const best = lodAt(lodLevel(ctx), region);
    if (best && !best.path) best.path = typeof Path2D.prototype.addPath === "function"
      ? joinPaths(best.parts.map(lodRunPath), () => best.rings)
      : ringsPath(best.rings);
    return best;
  }
  // A run's simplified rings at one level, from its decoded rings.
  function lodRun(e, L) {
    let l = e.lod[L];
    if (!l) {
      const tol = LOD_BASE * 2 ** L, stored = P.ringsOf(e), rings = new Array(stored.length); let count = 0;
      for (let i = 0; i < rings.length; i++) { rings[i] = simplify(stored[i], tol); count += rings[i].length >> 1; }
      l = e.lod[L] = {rings, count, path: null}; LOD.built++; if (!e.gone) lodVertices += count;
    }
    return l;
  }
  const lodRunPath = l => l.path ??= ringsPath(l.rings);
  // parts: its runs' levels L, in order.
  function lodAssemble(region, e, L, parts) {
    const rings = []; let count = 0;
    for (const l of parts) { for (const xy of l.rings) rings.push(xy); count += l.count; }
    LOD.saved += P.verticesOf(region) - count;
    return e.lv[L] = {rings, parts, count, path: null, level: L};
  }
  function lodAt(L, region) {
    if (L < 0 || !(region?.count > 0) || P.verticesOf(region) < LOD_REGION_MIN) return null;
    let e = lodCache.get(region);
    if (e && !P.sameGeometry(e, region)) { dropLod(region); e = null; }
    if (!e) { e = {lv: [], want: new Set(), used: 0, data: P.dataKey(region), ringCount: region.count}; lodCache.set(region, e); }
    else { lodCache.delete(region); lodCache.set(region, e); }
    e.used = Date.now();
    if (!e.lv[L] && !e.want.has(L)) {
      let runs = null; try { runs = P.runEntries(region); } catch { runs = null; } // silent: optional-cache: unreadable region skips LOD
      let l = runs ? L : -1; while (l >= LOD_MIN && !runs.some(r => r.lod[l])) l--;
      if (l >= LOD_MIN && !e.lv[l]) { lodAssemble(region, e, l, runs.map(r => lodRun(r, l))); lodTrim(); }
    }
    let best = null; for (let l = L; l >= LOD_MIN && !best; l--) best = e.lv[l] || null;
    if (!e.lv[L] && !e.want.has(L)) { e.want.add(L); lodQueue.push({region, e, L, runs: null, parts: [], j: 0, i: 0, out: null, n: 0}); }
    if (lodQueue.length || lodDone.length) lodSchedule();
    return best;
  }
  // The GPU renderer (canvas-gpu.js) fills the same rings as the 2D path at k device pixels per mm:
  // {rings, level}, or null for the stored rings.
  function lodRingsAt(region, k) { const e = lodAt(levelOf(k), region); return e ? {rings: e.rings, level: e.level} : null; }
  function lodRings(ctx, region) { return lodAt(lodLevel(ctx), region)?.rings || null; }
  function lodSchedule() {
    if (lodScheduled) return; lodScheduled = true;
    const I = idleHost(), run = d => { lodScheduled = false; lodWork(d); };
    if (I?.idle) I.idle(run, {timeout: 1000});
    else if (typeof requestIdleCallback === "function") requestIdleCallback(run, {timeout: 1000});
    else setTimeout(run, 50);
  }
  // Build queued levels for the idle period, 3 to 6 ms; a big run resumes ring by ring.
  function lodWork(deadline) {
    if (powerHost()?.visible?.() === false) return;
    const clock = () => globalThis.performance?.now?.() ?? Date.now(), p0 = clock();
    const idleMs = deadline && typeof deadline.timeRemaining === "function" && !deadline.didTimeout ? deadline.timeRemaining() : 6;
    const budget = Math.max(3, Math.min(6, idleMs)), left = () => budget - (clock() - p0);
    while (lodQueue.length && left() > 1) {
      const j = lodQueue[0];
      if (lodCache.get(j.region) !== j.e) { lodQueue.shift(); continue; }
      if (!P.sameGeometry(j.e, j.region)) { dropLod(j.region); lodQueue.shift(); continue; }
      if (!j.runs) { try { j.runs = P.runEntries(j.region); } catch { /* silent: optional-cache: unreadable region dropped from LOD queue */ lodQueue.shift(); continue; } }
      const tol = LOD_BASE * 2 ** j.L;
      while (j.j < j.runs.length && left() > .5) {
        const r = j.runs[j.j]; let l = r.lod[j.L] || lodBuilt.get(r)?.[j.L];
        if (!l) {
          const rings = P.ringsOf(r);
          j.out ??= new Array(rings.length);
          while (j.i < rings.length && left() > .5) { const x = simplify(rings[j.i], tol); j.out[j.i++] = x; j.n += x.length >> 1; }
          if (j.i < rings.length) break;
          l = {rings: j.out, count: j.n, path: null}; LOD.built++;
          if (!r.gone) { let built = lodBuilt.get(r); if (!built) lodBuilt.set(r, built = []); built[j.L] = l; }
        }
        j.parts.push(l); j.j++; j.i = 0; j.out = null; j.n = 0;
      }
      if (j.j < j.runs.length) break;
      lodQueue.shift(); j.runs = null; lodDone.push(j);
    }
    LOD.buildMs += clock() - p0;
    if (!lodQueue.length && lodDone.length) {
      lodPublish();
      LOD.version++;
      const host = navHost();
      if (host) try { if (host.redrawPourLOD) host.redrawPourLOD(); else if (host.redraw) host.redraw(); } catch { /* silent: best-effort-cleanup: no active editor redraw host */ }
    }
    if (lodQueue.length) lodSchedule(); else lodBuilt.clear();
  }
  function lodPublish() {
    for (const [r, built] of lodBuilt) built.forEach((l, L) => { if (!r.lod[L]) { r.lod[L] = l; lodVertices += l.count; } });
    for (const j of lodDone.splice(0)) {
      j.e.want.delete(j.L);
      // Used from now on, however long the build took: lodTrim() keeps what the next frame draws.
      if (lodCache.get(j.region) === j.e) { lodAssemble(j.region, j.e, j.L, j.parts); j.e.used = Date.now(); }
    }
    lodTrim();
  }
  // Past LOD_BUDGET vertices: the levels of regions no frame used for 2 s, then the levels of the runs
  // used longest ago.
  function lodTrim() {
    if (lodVertices <= LOD_BUDGET) return;
    const old = Date.now() - 2000;
    for (const [r, e] of lodCache) if (e.used < old) lodCache.delete(r);
    P.forEachCachedRun(x => {
      if (lodVertices <= LOD_BUDGET) return false;
      for (let L = 0; L < x.lod.length; L++) if (x.lod[L]) { lodVertices -= x.lod[L].count; x.lod[L] = null; }
    });
  }
  function dropLod(region) { lodCache.delete(region); }
  function releaseDropped(drop) {
    for (const region of drop) {
      const e = paths.get(region); if (e) { pathVertices -= e.count; paths.delete(region); }
      dropLod(region);
    }
    for (let i = lodQueue.length - 1; i >= 0; i--) if (drop.has(lodQueue[i].region)) lodQueue.splice(i, 1);
  }
  function release(previous, current) { P.release(previous, current); }

  // One closed ring (flat x,y) within tol: drop vertices closer than tol to the last kept one, then
  // Douglas-Peucker on the two halves split at the vertex farthest from the first. At least 3 vertices.
  const lodStack = [];
  let lodKeep = new Uint8Array(0), lodCand = new Int32Array(0);
  function simplify(xy, tol) {
    const n = xy.length >> 1;
    if (n <= 4) return xy;
    const t2 = tol * tol;
    if (lodKeep.length < n) lodKeep = new Uint8Array(n);
    if (lodCand.length < n) lodCand = new Int32Array(n);
    try {
      const keep = lodKeep, cand = lodCand;
      keep.fill(0, 0, n);
      cand[0] = 0; let m = 1, lx = xy[0], ly = xy[1];
      for (let i = 1; i < n; i++) { const dx = xy[2 * i] - lx, dy = xy[2 * i + 1] - ly; if (dx * dx + dy * dy > t2) { cand[m++] = i; lx = xy[2 * i]; ly = xy[2 * i + 1]; } }
      if (m < 3) return tiny(xy, n);
      let far = 1, fd = -1; for (let k = 1; k < m; k++) { const i = cand[k], dx = xy[2 * i] - xy[0], dy = xy[2 * i + 1] - xy[1], d = dx * dx + dy * dy; if (d > fd) { fd = d; far = k; } }
      keep[cand[0]] = 1; keep[cand[far]] = 1;
      const dp = (a, b) => {
        lodStack.length = 0; lodStack.push(a, b);
        while (lodStack.length) {
          const z = lodStack.pop(), s = lodStack.pop(); if (z - s < 2) continue;
          const i0 = cand[s], i1 = cand[z % m], ax = xy[2 * i0], ay = xy[2 * i0 + 1], bx = xy[2 * i1], by = xy[2 * i1 + 1], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
          let best = -1, bd = t2;
          for (let k = s + 1; k < z; k++) {
            const i = cand[k], px = xy[2 * i] - ax, py = xy[2 * i + 1] - ay;
            let d;
            if (l2 > 0) { const c = px * dy - py * dx; d = c * c / l2; } else d = px * px + py * py;
            if (d > bd) { bd = d; best = k; }
          }
          if (best >= 0) { keep[cand[best]] = 1; lodStack.push(s, best, best, z); }
        }
      };
      dp(0, far); dp(far, m);
      let c = 0; for (let i = 0; i < n; i++) c += keep[i];
      if (c < 3) return tiny(xy, n);
      if (c >= n * .9) return xy;
      const out = new Float32Array(c * 2); let o = 0;
      for (let i = 0; i < n; i++) if (keep[i]) { out[o++] = xy[2 * i]; out[o++] = xy[2 * i + 1]; }
      return out;
    } finally {
      if (lodKeep.length > 65536) { lodKeep = new Uint8Array(0); lodCand = new Int32Array(0); }
    }
  }
  function tiny(xy, n) {
    let a = 0, ad = -1; for (let i = 1; i < n; i++) { const dx = xy[2 * i] - xy[0], dy = xy[2 * i + 1] - xy[1], d = dx * dx + dy * dy; if (d > ad) { ad = d; a = i; } }
    const ax = xy[0], ay = xy[1], dx = xy[2 * a] - ax, dy = xy[2 * a + 1] - ay;
    let b = a === 1 ? 2 : 1, bd = -1; for (let i = 1; i < n; i++) { if (i === a) continue; const c = Math.abs((xy[2 * i] - ax) * dy - (xy[2 * i + 1] - ay) * dx); if (c > bd) { bd = c; b = i; } }
    const idx = [0, a, b].sort((p, q) => p - q), out = new Float32Array(6);
    idx.forEach((i, k) => { out[2 * k] = xy[2 * i]; out[2 * k + 1] = xy[2 * i + 1]; });
    return out;
  }

  // ---- what a frame shows
  // view(stored) -> a token for the copper a frame shows now: the stored regions and, through
  // the display slot (polygon-pour.js), the live pour tile patches drawn over them. A frame's list holds
  // those patches too: they carry no stored copper to compare, and the slot says where they changed.
  function view(stored) { return {list: P.listCopy(stored?.filter(r => !r.patch)), none: !stored, hook: P.displaySlot()?.version?.() ?? null}; }
  function viewDamage(a, b, k) {
    if (!a || !b || a.none !== b.none) return null;
    /** @type {any[] & {layers?: Set<string>}} */
    const boxes = []; boxes.layers = new Set();
    if (a.hook !== b.hook) {
      const d = P.displaySlot()?.damage?.(a.hook, b.hook); if (!d) return null;
      boxes.push(...d); for (const l of d.layers || []) boxes.layers.add(l);
    }
    if (!a.list.every(P.unedited) || !b.list.every(P.unedited)) return null;
    const same = a.list.length === b.list.length && a.list.every((x, i) => x.r === b.list[i].r);
    if (!same) {
      const c = P.copperChange(a.list.map(x => x.r), b.list.map(x => x.r));
      if (!c) return null;
      const stored = k > 0 && levelOf(k) < 0;
      for (const ch of c.changes) { boxes.push(...(stored || !ch.rings ? ch.boxes : ch.rings)); boxes.layers.add(ch.layer); }
    }
    return boxes;
  }

  P.onRunDrop(e => {
    lodBuilt.delete(e);
    if (e.path) { runPathVertices -= e.vertices; e.path = null; }
    for (const l of e.lod) if (l) lodVertices -= l.count;
  });
  P.onRelease(releaseDropped);
  P.setWarm(warm);
  P.setPainter(paint);
  P.setPaintStats(() => ({pathVertices: runPathVertices, lodVertices, regionPaths: paths.size}));
  P.setProjectProvider(() => { const h = navHost(); return h && h.project ? h.project() : null; });

  return {paint, paintWith, warm, release, lod: LOD, lodRings, lodRingsAt, simplify, view, viewDamage, setDisplaySlot: P.setDisplaySlot, displaySlot: P.displaySlot};
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePourPaint;
