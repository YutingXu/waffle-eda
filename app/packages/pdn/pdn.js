"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleCopperSolver && typeof require === "function") require("../../shared/geometry-graphics/copper-solver.js");
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") require("../../kernel/geometry/board-shape-core.js");
if (!globalThis.WaffleVariants && typeof require === "function") require("../../packages/editor-tools/variants.js");
// PDN Analyzer (Tools › PDN analyser…): DC voltage drop and current density on power nets.
//
// Model (a 2D sheet model; read "Accuracy" before trusting a number)
//  * Each copper layer of the net is a resistive sheet, R□ = ρ(T)/t, with t the layer's copper
//    thickness from the stack-up and ρ(T) = ρ20·(1 + α·(T − 20)), ρ20 = 1.7241·10⁻⁸ Ω·m
//    (annealed copper, IEC 60028), α = 0.00393 /°C. Current is uniform through the thickness.
//  * Area copper (poured polygon regions, unpoured polygons, fills, and tracks at least three
//    cells wide) is rasterised on a square grid whose pitch adapts to the board: the finest
//    pitch the fine-cell cap allows (`maxCells`, default 4 M over all layers; never below
//    `minPitch`, 0.05 mm). Partial cells keep their exact horizontal coverage (4 sub-rows per
//    cell), and the conductance across a cell boundary uses the harmonic mean of the two
//    coverages, so a strip that is not a whole number of cells wide keeps its true width.
//    Interiors of solid copper are then coarsened into quadtree blocks (up to 64 × 64 cells)
//    that stay at least their own size away from any edge, void, pad or via, with
//    two-point flux conductances between neighbours of different size (normal distance).
//  * Tracks narrower than three cells are exact 1D resistors, ρ·L/(w·t), split where they
//    cross pads, meet other tracks and vias, and every two cells where they run over a grid.
//  * Pads and via lands are lumps: the cells under them are one node. Source and load pins are
//    therefore equipotential (a soldered lead). The leads of fitted parts in plated holes
//    join their layers directly; vias, a part's too, the empty holes of parts that are not fitted and free plated pads
//    join consecutive layers through the barrel,
//    R = ρ·Δz / (π·(d + tp)·tp), d the finished hole, tp the plating, Δz between layer centres.
//  * The source pins are held at the net voltage; each load draws its current (per pin, or a
//    total split equally across its pins). The return net is solved the same way with the
//    source's return pins at 0 V and the loads' return pins injecting the load currents.
//    Load voltage = V(supply at the load) − V(return at the load).
//  * The sheet-resistance network is solved with conjugate gradients preconditioned by a
//    modified incomplete Cholesky factorisation (MIC(0)), in a Web Worker in the editor.
//
// Accuracy (tests/pdn.cjs checks the analytic cases)
//  * Uniform strip R = ρL/(wt): within 0.2 %. Two vias in parallel: exact (R_via/2).
//    L-shaped trace with the corner square at 0.559 squares: within 0.5 %.
//  * Not modelled: self-heating (one temperature for the whole board), current crowding
//    through the copper thickness, plating on outer layers (enter the finished thickness in
//    the stack-up), thermal-relief spokes narrower than the grid pitch, via-to-plane spreading
//    below the pitch, component internal resistance, AC effects. Current density next to a
//    small pad or via is resolved only to the grid pitch.
//
// API (DOM-free; the panel is pdn-view.js):
//   WafflePDN.normalize(raw)                 -> saved setup {version, temperature, plating, ..., nets:[...]}
//   WafflePDN.read(doc) / WafflePDN.write(doc, setup)    doc.pdn, saved with the board
//   WafflePDN.guess(doc, defs, net?)         -> a net setup with a likely source, loads and return net
//   WafflePDN.job(doc, defs, netSetup, setup, "supply"|"return") -> worker job (plain + typed arrays)
//   WafflePDN.solve(job)                     -> raw result (synchronous; WafflePDNCore)
//   WafflePDN.analyze(doc, defs, netSetup, setup) -> report (both solves, here and now); analyzeSystem: all rails
//   Jobs "pdn.rail" {doc, defs, net, setup, opts} and "pdn.system" {doc, defs, setup, opts}: the same runs for
//   WaffleJobHost, which solves them in a worker (the panel)
//   WafflePDN.report(...)                    -> loads, densities, vias, violations, notes
//   WafflePDN.headless(args, host)           -> MCP pdn_analyze
// Units: mm, V, A, A/mm², °C.

// The solver core is one self-contained function so it can be serialised into a Blob worker
// without a build step, even from file:// (the autorouter's pattern). It must not close over
// anything outside itself besides its passed copper raster helper bundle.
function WafflePDNCore(cu) {
  "use strict";
  cu = cu || globalThis.WaffleCopperSolver?.core || WaffleCopperRasterCore();
  const COPPER = 0.02;           // a cell with less coverage is not copper
  const ATTACH = 0.25;           // a point attaches to a cell with at least this coverage
  const MAXB = 64;               // largest quadtree block, in cells
  const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
  const {I32, F64, push, raster, inside, ringBox, ringArea, capsuleRing, micFactor, pcg, platedBarrelArea} = cu;

  // ---------------------------------------------------------------- the solver
  // job: {rho Ω·mm, rho20?, alpha?, tempField?, plating mm, maxCells, minPitch, pitch?, tol, maxIter,
  //   layers:[{key, t, zMid, cuLayer?}], shapes:[{layer, rings}], tracks:[{layer, pts, w}],
  //   pads:[{layers:[li], ring, x, y, lead, barrel, drill, term, via, z?:[the height of each layer, where not zMid]}],
  //   series?:[{ref, padA, padB, r, kind?, netA?, netB?, at?}],
  //   terms:[{kind:"source"|"sink", i}]}
  //   again?: the next job has the same copper and other terms, so this one's mesh is kept for it
  // Calls progress({phase, done?, unknowns?}); returns the result. A plain function, not a
  // generator: V8 does not optimise long loops inside generators (no on-stack replacement).
  let kept = null; // {job, solve}: between two solves of the same copper only
  function compute(job, progress = () => {}) {
    const start = now(), last = kept;
    kept = null;
    const solve = last && sameCopper(last.job, job) ? last.solve : meshed(job, progress);
    const result = solve(job, progress, start);
    if (job.again) kept = {job, solve}; // (not after a solve that fails: another may not follow)
    return result;
  }
  // Whether a mesh made for a fits b: all a mesh is made of is the same, by value. Terms are not in it.
  const TERMS = new Set(["terms", "term", "again"]);
  function sameCopper(a, b) {
    if (a === b || (a !== a && b !== b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || a.constructor !== b.constructor) return false;
    if (Array.isArray(a) || ArrayBuffer.isView(a)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !sameCopper(a[i], b[i])) return false;
      return true;
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!TERMS.has(k) && !sameCopper(a[k], b[k])) return false;
    return true;
  }
  // The copper of a job as a network of conductances (steps 1 to 6), and from it the solve for a job's terms
  // (steps 7 to 9). The mesh does not depend on the terms.
  function meshed(job, progress) {
    const rho = job.rho, L = job.layers, nl = L.length;
    if (!(rho > 0) || !nl) throw Error("No copper layers.");
    // Optional spatially varying copper temperature field T(x, y, cuLayer) -> ρ(T) for electro-thermal coupling.
    const tf = job.tempField && job.rho20 > 0 && Number.isFinite(job.alpha) ? job.tempField : null;
    const sampleTemp = (cuL, x, y) => cu.sampleTempField ? cu.sampleTempField(tf, cuL, x, y) : NaN;
    const localRho = (l, x, y) => {
      if (!tf) return rho;
      const t = sampleTemp(L[l].cuLayer ?? l, x, y);
      return Number.isFinite(t) ? Math.max(1e-7, job.rho20 * (1 + job.alpha * (t - 20))) : rho;
    };
    const gs = L.map(l => l.t / rho);                       // nominal sheet conductance per layer (S)
    // ---- 1. pitch and grids
    const areaBox = L.map(() => [Infinity, Infinity, -Infinity, -Infinity]), areaCu = new Float64Array(nl), hasArea = new Uint8Array(nl);
    const grow = (b, q) => { if (q[0] < b[0]) b[0] = q[0]; if (q[1] < b[1]) b[1] = q[1]; if (q[2] > b[2]) b[2] = q[2]; if (q[3] > b[3]) b[3] = q[3]; };
    const minPitch = job.minPitch > 0 ? job.minPitch : .05, wideMin = 3 * minPitch;
    for (const s of job.shapes) {
      const b = ringBox(s.rings[0]); grow(areaBox[s.layer], b); hasArea[s.layer] = 1;
      let a = ringArea(s.rings[0]); for (let i = 1; i < s.rings.length; i++) a -= ringArea(s.rings[i]);
      areaCu[s.layer] += Math.max(0, a);
    }
    for (const t of job.tracks) if (t.w >= wideMin) {
      const b = ringBox(t.pts); grow(areaBox[t.layer], [b[0] - t.w, b[1] - t.w, b[2] + t.w, b[3] + t.w]); hasArea[t.layer] = 1;
    }
    for (const p of job.pads) { const b = ringBox(p.ring); for (const l of p.layers) if (hasArea[l]) grow(areaBox[l], b); }
    let boxArea = 0;
    for (let l = 0; l < nl; l++) if (hasArea[l]) boxArea += (areaBox[l][2] - areaBox[l][0] + 4 * minPitch) * (areaBox[l][3] - areaBox[l][1] + 4 * minPitch);
    const maxCells = job.maxCells > 0 ? job.maxCells : 4e6;
    let h = Math.max(minPitch, job.pitch > 0 ? job.pitch : 0, Math.sqrt(boxArea / maxCells));
    h = Math.ceil(h / 1e-3 - 1e-9) * 1e-3;                   // a whole micrometre: grids line up with round coordinates
    const wide = 3 * h;
    for (const t of job.tracks) if (t.w >= wide) hasArea[t.layer] = 1; else if (t.w >= wideMin) { /* became a 1D element */ }
    const grids = [];
    let cells = 0;
    for (let l = 0; l < nl; l++) {
      if (!hasArea[l]) { grids.push(null); continue; }
      const b = areaBox[l];
      const x0 = (Math.floor(b[0] / h) - 1) * h, y0 = (Math.floor(b[1] / h) - 1) * h;
      const nx = Math.max(1, Math.ceil((b[2] - x0) / h) + 1), ny = Math.max(1, Math.ceil((b[3] - y0) / h) + 1);
      grids.push({l, x0, y0, nx, ny, h, n: nx * ny, base: cells, cov: new Float32Array(nx * ny)});
      cells += nx * ny;
    }
    if (cells > maxCells * 1.6) throw Error("The copper needs " + cells + " grid cells; the cap is " + maxCells + ".");
    progress({phase: "raster"});
    // ---- 2. area copper
    for (const s of job.shapes) raster(s.rings, grids[s.layer], grids[s.layer].cov);
    const chainsIn = [];
    for (let k = 0; k < job.tracks.length; k++) {
      const t = job.tracks[k], g = grids[t.layer];
      if (g && t.w >= wide) { for (let i = 2; i < t.pts.length; i += 2) raster([capsuleRing(t.pts[i - 2], t.pts[i - 1], t.pts[i], t.pts[i + 1], t.w)], g, g.cov); }
      else chainsIn.push(k);
    }
    // ---- 3. nodes: union-find over grid vertices (bilinear elements), then point nodes
    let verts = 0;
    for (const g of grids) if (g) { g.vx = g.nx + 1; g.vbase = verts; verts += g.vx * (g.ny + 1); }
    let cap = verts + 1024, parent = new Int32Array(cap), nodes = verts;
    (() => { for (let i = 0; i < verts; i++) parent[i] = i; })();
    const corner = (g, c, k) => g.vbase + (Math.floor(c / g.nx) + (k >> 1)) * g.vx + (c % g.nx) + (k & 1);
    const make = () => { if (nodes === cap) { cap *= 2; const p = new Int32Array(cap); p.set(parent); parent = p; } parent[nodes] = nodes; return nodes++; };
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; } return a < b ? a : b; };
    const pinned = grids.map(g => g && new Uint8Array(g.n));
    // Lumps: pads and via lands. On a grid layer, the cells they cover (half or more, and the
    // cell at the centre); on a layer without a grid, one point node each.
    const scratch = grids.map(g => g && new Float32Array(0));
    const lumpNode = job.pads.map(() => new Int32Array(nl).fill(-1));
    const gridless = L.map(() => []);                      // per layer: pad indices for point lookups
    for (let k = 0; k < job.pads.length; k++) {
      const p = job.pads[k];
      for (const l of p.layers) {
        const g = grids[l];
        if (!g) { lumpNode[k][l] = make(); gridless[l].push(k); continue; }
        if (scratch[l].length !== g.n) scratch[l] = new Float32Array(g.n);
        const s = scratch[l], touched = I32(64);
        raster([p.ring], g, s, touched);
        const cx = Math.floor((p.x - g.x0) / h), cy = Math.floor((p.y - g.y0) / h), cc = cx >= 0 && cy >= 0 && cx < g.nx && cy < g.ny ? cy * g.nx + cx : -1;
        let rep = -1, centre = false;
        const take = c => { pinned[l][c] = 1; for (let q = 0; q < 4; q++) rep = rep < 0 ? corner(g, c, q) : union(rep, corner(g, c, q)); if (c === cc) centre = true; };
        for (let i = 0; i < touched.n; i++) { const c = touched.a[i]; g.cov[c] += s[c]; if (s[c] >= .5) take(c); s[c] = 0; }
        if (cc >= 0 && !centre) { if (g.cov[cc] < ATTACH) g.cov[cc] = ATTACH; take(cc); }
        lumpNode[k][l] = rep;
      }
    }
    (() => { for (const g of grids) if (g) for (let c = 0; c < g.n; c++) if (g.cov[c] > 1) g.cov[c] = 1; })();
    // Pad lookup per layer (spatial hash, 2 mm cells) for overlap merging and attaching points.
    const PH = 2, padHash = L.map(() => new Map());
    for (let k = 0; k < job.pads.length; k++) {
      const p = job.pads[k], b = ringBox(p.ring);
      for (const l of p.layers) for (let ix = Math.floor(b[0] / PH); ix <= Math.floor(b[2] / PH); ix++) for (let iy = Math.floor(b[1] / PH); iy <= Math.floor(b[3] / PH); iy++) {
        const key = ix * 65537 + iy, m = padHash[l];
        let a = m.get(key); if (!a) m.set(key, a = []); a.push(k);
      }
    }
    // Lumps on a grid-less layer that overlap (a via in a pad) are one node.
    // Any pad b containing a's centre is in padHash[l] at a's cell; the symmetric case is visited from b.
    for (let l = 0; l < nl; l++) {
      const list = gridless[l], m = padHash[l];
      for (let i = 0; i < list.length; i++) {
        const k = list[i], a = job.pads[k];
        const bucket = m.get(Math.floor(a.x / PH) * 65537 + Math.floor(a.y / PH));
        if (!bucket) continue;
        for (let j = 0; j < bucket.length; j++) {
          const q = bucket[j];
          if (q === k) continue;
          const b = job.pads[q];
          if (Math.abs(a.x - b.x) > 50 || Math.abs(a.y - b.y) > 50) continue;
          if (inside(a.x, a.y, b.ring)) union(lumpNode[k][l], lumpNode[q][l]);
        }
      }
    }
    // Component leads in plated holes join their layers.
    for (let k = 0; k < job.pads.length; k++) { const p = job.pads[k]; if (p.lead && p.layers.length > 1) for (let i = 1; i < p.layers.length; i++) union(lumpNode[k][p.layers[0]], lumpNode[k][p.layers[i]]); }
    const padAt = (l, x, y) => {
      const a = padHash[l].get(Math.floor(x / PH) * 65537 + Math.floor(y / PH));
      if (a) for (const k of a) if (inside(x, y, job.pads[k].ring)) return k;
      return -1;
    };
    const points = new Map();
    // Node for a point on layer l: a copper cell, else the pad under it, else a point node.
    function attach(l, x, y) {
      const g = grids[l];
      if (g) {
        const ix = Math.floor((x - g.x0) / h), iy = Math.floor((y - g.y0) / h);
        if (ix >= 0 && iy >= 0 && ix < g.nx && iy < g.ny) {
          const c = iy * g.nx + ix;
          if (g.cov[c] >= ATTACH) { pinned[l][c] = 1; return g.vbase + Math.round((y - g.y0) / h) * g.vx + Math.round((x - g.x0) / h); }
        }
      }
      const k = padAt(l, x, y);
      if (k >= 0 && lumpNode[k][l] >= 0) return lumpNode[k][l];
      const key = l + ":" + Math.round(x * 1e4) + ":" + Math.round(y * 1e4);
      let id = points.get(key);
      if (id == null) points.set(key, id = make());
      return id;
    }
    // ---- 4. narrow tracks: exact 1D elements
    // Key points where a track may join another: vertices of narrow tracks and pad centres.
    const KH = 1, keyHash = L.map(() => new Map());
    const addKey = (l, x, y) => { const key = Math.floor(x / KH) * 65537 + Math.floor(y / KH), m = keyHash[l]; let a = m.get(key); if (!a) m.set(key, a = []); a.push(x, y); };
    for (const k of chainsIn) { const t = job.tracks[k]; for (let i = 0; i < t.pts.length; i += 2) addKey(t.layer, t.pts[i], t.pts[i + 1]); }
    for (const p of job.pads) for (const l of p.layers) if (!grids[l]) addKey(l, p.x, p.y);
    const CA = I32(64), CB = I32(64), CT = I32(64), CG = F64(64), CX = F64(256);   // chain pieces: nodes, track, conductance, geometry
    for (const k of chainsIn) {
      const t = job.tracks[k], l = t.layer, g = grids[l], w = t.w, gk = w * L[l].t / rho;
      if (!(w > 0)) continue;
      for (let i = 2; i < t.pts.length; i += 2) {
        const ax = t.pts[i - 2], ay = t.pts[i - 1], bx = t.pts[i], by = t.pts[i + 1], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (!(len > 1e-9)) continue;
        // Split parameters: junction key points (snapped onto them), pad edges and grid steps.
        const cut = [[0, ax, ay], [1, bx, by]];
        const r = w / 2 + 1e-6;
        for (let ix = Math.floor((Math.min(ax, bx) - r) / KH); ix <= Math.floor((Math.max(ax, bx) + r) / KH); ix++) for (let iy = Math.floor((Math.min(ay, by) - r) / KH); iy <= Math.floor((Math.max(ay, by) + r) / KH); iy++) {
          const a = keyHash[l].get(ix * 65537 + iy);
          if (a) for (let q = 0; q < a.length; q += 2) {
            const px = a[q], py = a[q + 1], u = ((px - ax) * dx + (py - ay) * dy) / (len * len);
            if (u <= 1e-9 || u >= 1 - 1e-9) continue;
            if (Math.hypot(ax + u * dx - px, ay + u * dy - py) <= r) cut.push([u, px, py]);
          }
        }
        const b0 = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
        const seen = new Set();
        for (let ix = Math.floor(b0[0] / PH); ix <= Math.floor(b0[2] / PH); ix++) for (let iy = Math.floor(b0[1] / PH); iy <= Math.floor(b0[3] / PH); iy++) {
          const a = padHash[l].get(ix * 65537 + iy);
          if (a) for (const pk of a) {
            if (seen.has(pk)) continue;
            seen.add(pk);
            const ring = job.pads[pk].ring, m = ring.length >> 1;
            for (let e = 0; e < m; e++) {
              const f = e + 1 === m ? 0 : e + 1, ex = ring[2 * f] - ring[2 * e], ey = ring[2 * f + 1] - ring[2 * e + 1], den = dx * ey - dy * ex;
              if (Math.abs(den) < 1e-15) continue;
              const wx = ring[2 * e] - ax, wy = ring[2 * e + 1] - ay, u = (wx * ey - wy * ex) / den, v = (wx * dy - wy * dx) / den;
              if (u > 1e-9 && u < 1 - 1e-9 && v >= 0 && v <= 1) cut.push([u, ax + u * dx, ay + u * dy, pk]);
            }
          }
        }
        if (g) { const step = 2 * h, n = Math.floor(len / step); for (let q = 1; q <= n; q++) { const u = q * step / len; if (u < 1 - 1e-9) cut.push([u, ax + u * dx, ay + u * dy]); } }
        cut.sort((p, q) => p[0] - q[0]);
        let prev = attach(l, ax, ay), px = ax, py = ay, pu = 0;
        for (let q = 1; q < cut.length; q++) {
          const [u, x, y, onPad] = cut[q];
          if (u - pu < 1e-9 && q < cut.length - 1) continue;
          const node = onPad != null && lumpNode[onPad][l] >= 0 ? lumpNode[onPad][l] : attach(l, x, y), d = Math.hypot(x - px, y - py);
          // A piece over copper of the net (both ends on cells and its middle too) is already in the sheet.
          let over = false;
          if (g && prev < verts && node < verts) { const mx = Math.floor(((px + x) / 2 - g.x0) / h), my = Math.floor(((py + y) / 2 - g.y0) / h); over = mx >= 0 && my >= 0 && mx < g.nx && my < g.ny && g.cov[my * g.nx + mx] >= ATTACH; }
          if (d > 1e-9 && !over) {
            const gLoc = tf ? w * L[l].t / localRho(l, (px + x) / 2, (py + y) / 2) : gk;
            push(CA, prev); push(CB, node); push(CT, k); push(CG, gLoc / d); push(CX, px); push(CX, py); push(CX, x); push(CX, y); push(CX, l);
          }
          prev = node; px = x; py = y; pu = u;
        }
      }
    }
    // ---- 5. quadtree coarsening of solid interiors
    progress({phase: "mesh"});
    const rep = [], blk = [];
    (() => { for (const g of grids) {
      if (!g) { rep.push(null); blk.push(null); continue; }
      const {nx, ny, n, cov} = g, D = new Uint16Array(n), P = pinned[g.l];
      if (tf) {
        // Keep mesh refined where thermal gradients exceed 2 °C per cell so local ρ(T) stays accurate.
        const cuL = L[g.l].cuLayer ?? g.l;
        for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
          const c = y * nx + x;
          if (P[c] || cov[c] < .999) continue;
          const cx = g.x0 + (x + .5) * h, cy = g.y0 + (y + .5) * h, tc = sampleTemp(cuL, cx, cy);
          if (!Number.isFinite(tc)) continue;
          if ((x + 1 < nx && Math.abs(sampleTemp(cuL, cx + h, cy) - tc) > 2) || (y + 1 < ny && Math.abs(sampleTemp(cuL, cx, cy + h) - tc) > 2)) P[c] = 1;
        }
      }
      for (let c = 0; c < n; c++) D[c] = cov[c] >= .999 && !P[c] ? 65535 : 0;
      // Chessboard distance to the nearest cell that is not solid copper (or is pinned).
      for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const c = y * nx + x; if (!D[c]) continue;
        let v = D[c];
        if (x === 0 || y === 0 || x === nx - 1 || y === ny - 1) v = 0;
        else { const a = D[c - 1] + 1, b = D[c - nx] + 1, d1 = D[c - nx - 1] + 1, d2 = D[c - nx + 1] + 1; v = Math.min(v, a, b, d1, d2); }
        D[c] = v;
      }
      for (let y = ny - 1; y >= 0; y--) for (let x = nx - 1; x >= 0; x--) {
        const c = y * nx + x; if (!D[c]) continue;
        const a = D[c + 1] + 1, b = D[c + nx] + 1, d1 = D[c + nx + 1] + 1, d2 = D[c + nx - 1] + 1;
        D[c] = Math.min(D[c], a, b, d1, d2);
      }
      const R = new Int32Array(n), B = new Uint8Array(n);
      for (let c = 0; c < n; c++) R[c] = c;
      // Min pyramid: level k holds the minimum of D over aligned 2^k blocks.
      const lv = [{w: nx, h: ny, m: D}];
      for (let size = 2; size <= MAXB; size *= 2) {
        const p = lv[lv.length - 1], w = Math.ceil(p.w / 2), hh = Math.ceil(p.h / 2), m = new Uint16Array(w * hh);
        for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
          const x2 = 2 * x, y2 = 2 * y;
          let v = p.m[y2 * p.w + x2];
          v = x2 + 1 < p.w ? Math.min(v, p.m[y2 * p.w + x2 + 1]) : 0;
          v = y2 + 1 < p.h ? Math.min(v, p.m[(y2 + 1) * p.w + x2], x2 + 1 < p.w ? p.m[(y2 + 1) * p.w + x2 + 1] : 0) : 0;
          m[y * w + x] = v;
        }
        lv.push({w, h: hh, m});
      }
      for (let k = job.noBlocks ? 0 : lv.length - 1; k >= 1; k--) {
        const size = 1 << k, q = lv[k];
        for (let by = 0; by < q.h; by++) for (let bx = 0; bx < q.w; bx++) {
          if (q.m[by * q.w + bx] < size) continue;
          const x0 = bx * size, y0 = by * size;
          if (x0 + size > nx || y0 + size > ny) continue;
          const c0 = y0 * nx + x0;
          if (R[c0] !== c0 || B[c0]) continue;               // inside a larger block already
          let k2 = 0; for (let s = size; s > 1; s >>= 1) k2++;
          B[c0] = k2;
          for (let y = y0; y < y0 + size; y++) for (let x = x0; x < x0 + size; x++) R[y * nx + x] = c0;
        }
      }
      rep.push(R); blk.push(B);
    } })();
    // ---- 6. edges: bilinear (Q1) elements on the quadtree, hanging vertices constrained
    // A square Q1 element of sheet conductance G·f is exactly four side conductances G·f/6
    // and two diagonal ones G·f/3, whatever its size. A vertex inside a block's side that a
    // smaller element uses is "hanging": its potential is the linear interpolation of the
    // side's end vertices, substituted into the element (the Galerkin constraint).
    progress({phase: "assemble"});
    const EA = I32(cells), EB = I32(cells), EG = F64(cells), hang = new Map();
    (() => { for (const g of grids) {
      if (!g) continue;
      const B = blk[g.l], R = rep[g.l], vx = g.vx;
      for (let c = 0; c < g.n; c++) {
        const k = B[c];
        if (!k || R[c] !== c) continue;
        const size = 1 << k, x0 = c % g.nx, y0 = Math.floor(c / g.nx), v = (x, y) => g.vbase + y * vx + x;
        const sides = [[x0, y0, 1, 0], [x0, y0 + size, 1, 0], [x0, y0, 0, 1], [x0 + size, y0, 0, 1]];
        for (const [sx, sy, dx, dy] of sides) {
          const a = v(sx, sy), e = v(sx + dx * size, sy + dy * size);
          for (let t = 1; t < size; t++) hang.set(v(sx + dx * t, sy + dy * t), [a, e, t / size]);
        }
      }
    } })();
    const expand = (v, w, out) => { const hg = hang.get(v); if (hg) { expand(hg[0], w * (1 - hg[2]), out); expand(hg[1], w * hg[2], out); } else out.push(find(v), w); };
    const ex1 = [], ex2 = [];
    function link(p, q, gk) {
      if (!hang.has(p) && !hang.has(q)) { const a = find(p), b = find(q); if (a !== b) { push(EA, a); push(EB, b); push(EG, gk); } return; }
      ex1.length = 0; ex2.length = 0; expand(p, 1, ex1); expand(q, -1, ex2);
      const c = ex1.concat(ex2);
      for (let i = 0; i < c.length; i += 2) for (let j = i + 2; j < c.length; j += 2) {
        if (c[i] === c[j]) continue;
        const w = -gk * c[i + 1] * c[j + 1];
        if (w !== 0) { push(EA, c[i]); push(EB, c[j]); push(EG, w); }
      }
    }
    (() => { for (const g of grids) {
      if (!g) continue;
      const {nx, cov} = g, G = gs[g.l], B = blk[g.l], R = rep[g.l], vx = g.vx;
      for (let c = 0; c < g.n; c++) {
        const f = cov[c];
        if (f < COPPER) continue;
        let v00, v10, v01, v11, gk;
        if (B[R[c]]) {
          if (R[c] !== c) continue;
          const size = 1 << B[c], x0 = c % nx, y0 = Math.floor(c / nx);
          v00 = g.vbase + y0 * vx + x0; v10 = v00 + size; v01 = v00 + size * vx; v11 = v01 + size;
          gk = tf ? L[g.l].t / localRho(g.l, g.x0 + (x0 + size * .5) * h, g.y0 + (y0 + size * .5) * h) : G;
        } else {
          v00 = corner(g, c, 0); v10 = v00 + 1; v01 = v00 + vx; v11 = v01 + 1;
          const gloc = tf ? L[g.l].t / localRho(g.l, g.x0 + ((c % nx) + .5) * h, g.y0 + (Math.floor(c / nx) + .5) * h) : G;
          gk = gloc * f;
        }
        link(v00, v10, gk / 6); link(v10, v11, gk / 6); link(v11, v01, gk / 6); link(v01, v00, gk / 6);
        link(v00, v11, gk / 3); link(v10, v01, gk / 3);
      }
    } })();
    const gridEdges = EA.n;
    for (let i = 0; i < CA.n; i++) { push(EA, find(CA.a[i])); push(EB, find(CB.a[i])); push(EG, CG.a[i]); }
    // Barrels: vias and free plated pads, between consecutive layers of their span.
    const tp = job.plating > 0 ? job.plating : .025, barrels = [];
    for (let k = 0; k < job.pads.length; k++) {
      const p = job.pads[k];
      if (!p.barrel || p.lead || p.layers.length < 2) continue;
      const area = platedBarrelArea(p.drill, tp);
      for (let i = 1; i < p.layers.length; i++) {
        const la = p.layers[i - 1], lb = p.layers[i], dz = Math.max(1e-3, Math.abs(p.z ? p.z[i] - p.z[i - 1] : L[lb].zMid - L[la].zMid));
        const rBar = tf ? .5 * (localRho(la, p.x, p.y) + localRho(lb, p.x, p.y)) : rho;
        const gBar = area / (rBar * dz);
        barrels.push({pad: k, a: lumpNode[k][la], b: lumpNode[k][lb], la, lb, g: gBar});
        push(EA, find(lumpNode[k][la])); push(EB, find(lumpNode[k][lb])); push(EG, gBar);
      }
    }
    const copperEdges = EA.n;
    // Series passive elements (ferrite beads, inductors, shunt resistors, fuses, jumpers) bridging nets.
    const seriesEdges = [];
    for (let k = 0; k < (job.series || []).length; k++) {
      const s = job.series[k];
      if (!s || s.padA == null || s.padB == null || s.padA < 0 || s.padB < 0) continue;
      const pA = job.pads[s.padA], pB = job.pads[s.padB];
      if (!pA?.layers?.length || !pB?.layers?.length) continue;
      const nA = lumpNode[s.padA][pA.layers[0]], nB = lumpNode[s.padB][pB.layers[0]];
      if (nA < 0 || nB < 0) continue;
      const gSer = 1 / Math.max(+s.r || 1e-4, 1e-6);
      seriesEdges.push({index: k, a: nA, b: nB, g: gSer, r: 1 / gSer});
      push(EA, find(nA)); push(EB, find(nB)); push(EG, gSer);
    }
    // Compact numbering.
    const total = nodes, cid = new Int32Array(total).fill(-1);
    let N = 0;
    const used = new Uint8Array(total);
    (() => { for (let i = 0; i < EA.n; i++) { used[find(EA.a[i])] = 1; used[find(EB.a[i])] = 1; } })();
    for (const row of lumpNode) for (const v of row) if (v >= 0) used[find(v)] = 1;
    for (let i = verts; i < total; i++) used[find(i)] = 1;
    (() => { for (let i = 0; i < total; i++) if (used[i] && parent[i] === i) cid[i] = N++; })();
    const ne = EA.n, ea = new Int32Array(ne), eb = new Int32Array(ne), eg = EG.a.subarray(0, ne);
    (() => { for (let i = 0; i < ne; i++) { ea[i] = cid[find(EA.a[i])]; eb[i] = cid[find(EB.a[i])]; } })();
    // From here on cid holds every node's number, not only a root's. Vertices that hang are marked, for the reading below.
    (() => { for (let i = 0; i < total; i++) cid[i] = cid[find(i)]; })();
    const hangs = new Uint8Array(verts);
    for (const v of hang.keys()) hangs[v] = 1;
    // Full adjacency (CSR, merged duplicates).
    const deg = new Int32Array(N + 1);
    (() => { for (let i = 0; i < ne; i++) if (ea[i] !== eb[i]) { deg[ea[i] + 1]++; deg[eb[i] + 1]++; } })();
    for (let i = 0; i < N; i++) deg[i + 1] += deg[i];
    const ac = new Int32Array(deg[N]), av = new Float64Array(deg[N]), fillp = deg.slice(0, N);
    (() => { for (let i = 0; i < ne; i++) { const a = ea[i], b = eb[i]; if (a === b) continue; ac[fillp[a]] = b; av[fillp[a]++] = eg[i]; ac[fillp[b]] = a; av[fillp[b]++] = eg[i]; } })();
    // ---- 7. terminals, reachability
    const reach = job => {
      const fixed = new Uint8Array(N), sink = new Float64Array(N), termNode = new Int32Array(job.terms.length).fill(-1);
      for (let k = 0; k < job.pads.length; k++) {
        const p = job.pads[k];
        if (p.term == null || p.term < 0) continue;
        const nd = cid[lumpNode[k][p.layers[0]]];
        termNode[p.term] = nd;
        const t = job.terms[p.term];
        if (t.kind === "source") fixed[nd] = 1; else sink[nd] += t.i;
      }
      if (!fixed.some(v => v)) throw Error("No source pin carries copper of this net.");
      // Reachable from a source.
      const seen = new Uint8Array(N), queue = new Int32Array(N);
      let qh = 0, qt = 0;
      for (let i = 0; i < N; i++) if (fixed[i]) { seen[i] = 1; queue[qt++] = i; }
      while (qh < qt) { const i = queue[qh++]; for (let k = deg[i]; k < deg[i + 1]; k++) { const j = ac[k]; if (!seen[j]) { seen[j] = 1; queue[qt++] = j; } } }
      const unreached = [];
      job.terms.forEach((t, k) => { if (t.kind !== "source" && (termNode[k] < 0 || !seen[termNode[k]])) unreached.push(k); });
      let floating = 0;
      for (let i = 0; i < N; i++) if (!seen[i]) floating++;
      return {fixed, sink, termNode, seen, unreached, floating};
    };
    return (job, progress, start) => {
      const T = {start}, notes = [], {fixed, sink, termNode, seen, unreached, floating} = reach(job);
      // Unknowns: reachable and not fixed.
      const uid = new Int32Array(N).fill(-1);
      let n = 0;
      for (let i = 0; i < N; i++) if (seen[i] && !fixed[i]) uid[i] = n++;
      const urow = new Int32Array(n + 1), mark = new Int32Array(n).fill(-1);
      let nnz = 0;
      (() => { for (let i = 0; i < N; i++) { const u = uid[i]; if (u < 0) continue; let c = 1; for (let k = deg[i]; k < deg[i + 1]; k++) { const v = uid[ac[k]]; if (v >= 0 && mark[v] !== u) { mark[v] = u; c++; } } urow[u + 1] = c; nnz += c; } })();
      for (let u = 0; u < n; u++) urow[u + 1] += urow[u];
      const col = new Int32Array(nnz), val = new Float64Array(nnz), dp = new Int32Array(n), b = new Float64Array(n), at = new Int32Array(n).fill(-1);
      (() => { for (let i = 0; i < N; i++) {
        const u = uid[i];
        if (u < 0) continue;
        let p = urow[u], diag = 0;
        const s = p; col[p] = u; val[p] = 0; at[u] = p; p++;
        for (let k = deg[i]; k < deg[i + 1]; k++) {
          const gk = av[k], v = uid[ac[k]];
          diag += gk;
          if (v < 0) continue;
          if (at[v] >= s && at[v] < p && col[at[v]] === v) val[at[v]] -= gk;
          else { col[p] = v; val[p] = -gk; at[v] = p; p++; }
        }
        val[s] = diag; b[u] = sink[i];
        // Sort the row by column (insertion sort; rows are short except big blocks).
        for (let q = s + 1; q < p; q++) { const cq = col[q], vq = val[q]; let r = q - 1; while (r >= s && col[r] > cq) { col[r + 1] = col[r]; val[r + 1] = val[r]; r--; } col[r + 1] = cq; val[r + 1] = vq; }
        for (let q = s; q < p; q++) if (col[q] === u) dp[u] = q;
      } })();
      T.assembled = now();
      // ---- 8. MIC(0) factorisation and PCG
      progress({phase: "factor", unknowns: n});
      const f = micFactor(n, urow, col, val, dp);
      T.factored = now();
      progress({phase: "solve", done: 0, unknowns: n});
      const tol = job.tol > 0 ? job.tol : 1e-10, maxIter = job.maxIter > 0 ? job.maxIter : 20000;
      const {x, it, res, bn} = pcg(n, urow, col, val, dp, f, b, tol, maxIter, progress);
      if (n && bn > 0 && !(res < Math.max(tol, 1e-6))) notes.push("The solver stopped at a relative residual of " + res.toExponential(1) + ".");
      T.solved = now();
      progress({phase: "post"});
      // ---- 9. results. u = V0 − V (a drop, ≥ 0 on a supply net with loads).
      const U = new Float64Array(N).fill(NaN);
      for (let i = 0; i < N; i++) if (fixed[i]) U[i] = 0; else if (uid[i] >= 0) U[i] = x[uid[i]];
      const power = (() => { let s = 0; for (let i = 0; i < copperEdges; i++) { const a = ea[i], c = eb[i]; if (a !== c && U[a] === U[a] && U[c] === U[c]) s += eg[i] * (U[a] - U[c]) ** 2; } return s; })();
      const seriesOut = [];
      let seriesPower = 0;
      for (const se of seriesEdges) {
        const a = cid[se.a], c = cid[se.b], ua = a >= 0 ? U[a] : NaN, ub = c >= 0 ? U[c] : NaN;
        const ok = ua === ua && ub === ub, dv = ok ? ub - ua : NaN, cur = ok ? se.g * dv : NaN, pw = ok ? se.g * dv * dv : 0;
        if (ok) seriesPower += pw;
        const spec = job.series[se.index];
        seriesOut.push({ref: spec.ref, kind: spec.kind || "series", netA: spec.netA || "", netB: spec.netB || "", r: se.r, ua, ub, drop: ok ? Math.abs(dv) : NaN, current: cur, power: pw, at: spec.at || null, reached: ok});
      }
      // Vertex potentials (hanging vertices interpolated), then per cell: the bilinear field at
      // the cell centre and its current density vector J = -∇V/ρ = (+∇u)/ρ.
      const vU = v => { if (hangs[v]) { const hg = hang.get(v); return vU(hg[0]) * (1 - hg[2]) + vU(hg[1]) * hg[2]; } const id = cid[v]; return id >= 0 ? U[id] : NaN; };
      const layersOut = [];
      let jMaxAll = 0;
      (() => { for (let l = 0; l < nl; l++) {
        const g = grids[l], out = {key: L[l].key, ...(L[l].net ? {net: L[l].net} : {}), ...(L[l].cuLayer != null ? {cuLayer: L[l].cuLayer} : {}), grid: null, jMax: 0, jMaxAt: null, uMin: Infinity, uMax: -Infinity};
        if (g) {
          const {nx, cov} = g, v = new Float32Array(g.n).fill(NaN), j = new Float32Array(g.n), jx = new Float32Array(g.n), jy = new Float32Array(g.n), cv = new Uint8Array(g.n), B = blk[l], R = rep[l], vx = g.vx;
          let bc = -1, b00 = 0, b10 = 0, b01 = 0, b11 = 0;
          for (let c = 0; c < g.n; c++) {
            if (cov[c] < COPPER) continue;
            cv[c] = Math.max(1, Math.round(cov[c] * 255));
            let s0, t0, size, q00, q10, q01, q11;
            const r = R[c], k = B[r];
            if (k) {
              size = 1 << k;
              if (r !== bc) { bc = r; const v00 = g.vbase + Math.floor(r / nx) * vx + r % nx; b00 = vU(v00); b10 = vU(v00 + size); b01 = vU(v00 + size * vx); b11 = vU(v00 + size * vx + size); }
              q00 = b00; q10 = b10; q01 = b01; q11 = b11;
              s0 = ((c % nx) - (r % nx) + .5) / size; t0 = (Math.floor(c / nx) - Math.floor(r / nx) + .5) / size;
            } else {
              size = 1; s0 = .5; t0 = .5;
              const v00 = corner(g, c, 0);
              q00 = vU(v00); q10 = vU(v00 + 1); q01 = vU(v00 + vx); q11 = vU(v00 + vx + 1);
            }
            if (!(q00 === q00 && q10 === q10 && q01 === q01 && q11 === q11)) continue;     // floating copper: shown, no value
            const u = q00 * (1 - s0) * (1 - t0) + q10 * s0 * (1 - t0) + q01 * (1 - s0) * t0 + q11 * s0 * t0;
            const gx = ((q10 - q00) * (1 - t0) + (q11 - q01) * t0) / (size * h), gy = ((q01 - q00) * (1 - s0) + (q11 - q10) * s0) / (size * h);
            const cx = g.x0 + ((c % nx) + .5) * h, cy = g.y0 + (Math.floor(c / nx) + .5) * h;
            const rLoc = tf ? localRho(l, cx, cy) : rho;
            const vxj = gx / rLoc, vyj = gy / rLoc, jj = Math.hypot(vxj, vyj);
            v[c] = u; j[c] = jj; jx[c] = vxj; jy[c] = vyj;
            if (u < out.uMin) out.uMin = u;
            if (u > out.uMax) out.uMax = u;
            if (jj > out.jMax) { out.jMax = jj; out.jMaxAt = [cx, cy]; }
          }
          out.grid = {x0: g.x0, y0: g.y0, nx, ny: g.ny, h, cov: cv, u: v, j, jx, jy};
        }
        layersOut.push(out);
      } })();
      // Chains: current and density per piece.
      const nc = CA.n, chain = {n: nc, layer: new Uint8Array(nc), track: new Int32Array(nc), geo: new Float32Array(nc * 4), ua: new Float32Array(nc), ub: new Float32Array(nc), i: new Float32Array(nc), j: new Float32Array(nc)};
      for (let k = 0; k < nc; k++) {
        const a = cid[CA.a[k]], c = cid[CB.a[k]], l = CX.a[5 * k + 4], t = job.tracks[CT.a[k]];
        chain.layer[k] = l; chain.track[k] = CT.a[k];
        for (let q2 = 0; q2 < 4; q2++) chain.geo[4 * k + q2] = CX.a[5 * k + q2];
        chain.ua[k] = U[a]; chain.ub[k] = U[c];
        const cur = CG.a[k] * (U[a] - U[c]);
        chain.i[k] = cur === cur ? cur : NaN;
        chain.j[k] = cur === cur ? Math.abs(cur) / (t.w * L[l].t) : NaN;
        const out = layersOut[l];
        for (const u of [U[a], U[c]]) if (u === u) { if (u < out.uMin) out.uMin = u; if (u > out.uMax) out.uMax = u; }
        if (chain.j[k] > out.jMax) { out.jMax = chain.j[k]; out.jMaxAt = [(CX.a[5 * k] + CX.a[5 * k + 2]) / 2, (CX.a[5 * k + 1] + CX.a[5 * k + 3]) / 2]; }
      }
      for (const o of layersOut) if (o.jMax > jMaxAll) jMaxAll = o.jMax;
      // Pads and vias: potential per layer, barrel currents.
      const pads = job.pads.map((p, k) => ({u: p.layers.map(l => { const id = lumpNode[k][l] >= 0 ? cid[lumpNode[k][l]] : -1; return id >= 0 ? U[id] : NaN; }), i: 0, sections: []}));
      for (const br of barrels) {
        const a = cid[br.a], c = cid[br.b], cur = br.g * (U[a] - U[c]);
        const o = pads[br.pad];
        o.sections.push({from: br.la, to: br.lb, i: cur === cur ? cur : NaN, power: cur === cur ? cur * cur / br.g : 0});
        if (Math.abs(cur) > Math.abs(o.i)) o.i = cur;
      }
      // Terminals: potential and current (a source's current from its neighbours).
      const terms = job.terms.map((t, k) => {
        const nd = termNode[k];
        if (nd < 0) return {u: NaN, i: 0, reached: false};
        let cur = t.kind === "source" ? 0 : t.i;
        if (t.kind === "source") for (let e = deg[nd]; e < deg[nd + 1]; e++) { const u = U[ac[e]]; if (u === u) cur -= av[e] * (0 - u); }
        return {u: U[nd], i: cur, reached: !!seen[nd], ...(t.kind !== "source" && fixed[nd] ? {onSource: true} : {})};
      });
      // A source node shared by several source pins: split its current equally.
      const share = new Map();
      job.terms.forEach((t, k) => { if (t.kind === "source" && termNode[k] >= 0) share.set(termNode[k], (share.get(termNode[k]) || 0) + 1); });
      job.terms.forEach((t, k) => { if (t.kind === "source" && termNode[k] >= 0) terms[k].i = terms[k].i / share.get(termNode[k]); });
      let uMin = Infinity, uMax = -Infinity;
      for (const o of layersOut) { if (o.uMin < uMin) uMin = o.uMin; if (o.uMax > uMax) uMax = o.uMax; }
      for (const p of pads) for (const u of p.u) if (u === u) { if (u < uMin) uMin = u; if (u > uMax) uMax = u; }
      T.done = now();
      return {ok: true, pitch: h, layers: layersOut, chain, pads, terms, series: seriesOut, unreached, power, seriesPower, totalPower: power + seriesPower, jMax: jMaxAll, uMin: uMin === Infinity ? 0 : uMin, uMax: uMax === -Infinity ? 0 : uMax, notes,
        stats: {cells, nodes: N, unknowns: n, nnz, edges: ne, gridEdges, chainPieces: nc, barrels: barrels.length, series: seriesOut.length, floating, iterations: it, residual: res,
          ms: {mesh: T.assembled - T.start, factor: T.factored - T.assembled, solve: T.solved - T.factored, post: T.done - T.solved, total: T.done - T.start}}};
    };
  }
  function solve(job) { return compute(job); }
  return {compute, solve, raster, capsuleRing, inside, micFactor, pcg, platedBarrelArea};
}

globalThis.WafflePDN = (() => {
  const VERSION = 1;
  const CS = globalThis.WaffleCopperSolver;
  const {RHO20, ALPHA, rhoAt} = globalThis.WaffleElectricalMaterial;
  const {ipc2221K, ipc2221Current, paletteRamp} = CS;
  const COPPER_KEY = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  function copperStack(doc, defs) {
    const St = globalThis.WaffleStackup;
    if (St?.copperStack) return St.copperStack(doc, defs);
    const keys = new Set(["Top", "Bottom"]);
    for (const i of doc.items || []) for (const k of [i.layer, i.fromLayer, i.toLayer]) if (COPPER_KEY.test(k || "")) keys.add(k);
    const idx = k => k === "Top" ? 0 : k === "Bottom" ? 999 : +k.slice(6);
    const list = [...keys].sort((a, b) => idx(a) - idx(b));
    return list.map((key, i) => ({key, t: .035, zMid: 1.6 * i / Math.max(1, list.length - 1), type: "Signal"}));
  }
  const MIL = 0.0254;
  // net-intent.js (isGround) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const GROUND_RE = /^(?:[ADPSC]?GND\w*|GND\w*|VSS\w*|0V|EARTH\w*|CHASSIS\w*)$/i;
  const GROUND = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isGround ? N.isGround(String(n ?? "")) : GROUND_RE.test(n); }};
  // net-intent.js (isRail) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const SUPPLY_RE = /^(?:VDD\w*|VCC\w*|VEE\w*|VBAT\w*|VBUS\w*|VIN\w*|VSYS|VREF\w*|AVDD\w*|DVDD\w*|PWR\w*|\+?\d+V\d*\w*|\d+V\d+|V\d+(?:V\d+)?|[+-]\d+(?:\.\d+)?V\w*|P\d+V\d*\w*)$/i;
  const SUPPLY = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isRail ? N.isRail(String(n ?? "")) : SUPPLY_RE.test(n); }};
  const SOURCE_REF = /^(?:J|P|CN|X|BT|PS|VR|REG|CON|U)\d/i;
  const DEFAULTS = Object.freeze({temperature: 25, plating: .025, minPitch: .05, maxCells: 4e6, pitch: null, viaRise: 10});
  const NET_DEFAULTS = Object.freeze({voltage: 3.3, maxDropPct: 5, maxDensity: 100, viaCurrent: null});
  const core = WafflePDNCore();
  const fail = m => { throw Error(m); };
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const num = (v, lo, hi, d) => { const x = +v; return v !== null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const str = (v, max = 256) => typeof v === "string" ? v.slice(0, max) : "";
  const r4 = v => fin(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const r6 = v => fin(v) ? Math.round(v * 1e8) / 1e8 + 0 : v;
  const r2 = v => fin(v) ? Math.round(v * 100) / 100 + 0 : v;
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => a < b ? -1 : a > b ? 1 : 0;
  // PDN passes mm²; the conductor kernel uses mil².
  const ipc2221 = (areaMM2, rise) => ipc2221Current(areaMM2 / (MIL * MIL), rise, false);

  const AC_DEFAULTS = Object.freeze({ripplePct: 5, maxTransientA: null, targetOhm: null, fMin: 1e3, fMax: 1e9, fMaxCheck: 1e8, points: 120, vrmR: .005, vrmL: 1e-7});
  // ---------------------------------------------------------------- setup (doc.pdn)
  function pinList(v) { return Array.isArray(v) ? [...new Set(v.filter(x => typeof x === "string" || typeof x === "number").map(x => String(x).slice(0, 32)))].slice(0, 512) : []; }
  function normalizeSeries(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 128).map(s => ({ref: str(s?.ref, 64), r: s?.r == null || s?.r === "" ? null : num(s.r, 1e-5, 1e4, null), enabled: s?.enabled !== false})).filter(s => s.ref);
  }
  function normalizeUpstream(raw) {
    if (raw === "none") return "none";
    if (!raw || typeof raw !== "object") return null;
    const net = str(raw.net, 128), ref = str(raw.ref, 64);
    if (!net) return null;
    const topology = raw.topology === "ldo" || raw.topology === "boost" || raw.topology === "buck" ? raw.topology : "buck";
    return {net, ref, topology, efficiency: num(raw.efficiency, .05, 1, .88), iq: num(raw.iq, 0, 10, 0)};
  }
  function normalizeAC(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      ripplePct: num(raw.ripplePct, .1, 50, AC_DEFAULTS.ripplePct),
      maxTransientA: raw.maxTransientA == null || raw.maxTransientA === "" ? null : num(raw.maxTransientA, 1e-4, 1e4, null),
      targetOhm: raw.targetOhm == null || raw.targetOhm === "" ? null : num(raw.targetOhm, 1e-5, 1e3, null),
      fMin: num(raw.fMin, 10, 1e9, AC_DEFAULTS.fMin),
      fMax: num(raw.fMax, 1e3, 1e11, AC_DEFAULTS.fMax),
      fMaxCheck: num(raw.fMaxCheck, 1e3, 1e11, AC_DEFAULTS.fMaxCheck),
      points: Math.round(num(raw.points, 20, 400, AC_DEFAULTS.points)),
      vrmR: num(raw.vrmR, 1e-5, 10, AC_DEFAULTS.vrmR),
      vrmL: num(raw.vrmL, 1e-12, 1e-3, AC_DEFAULTS.vrmL)
    };
  }
  function normalizeNet(raw, i = 0) {
    const o = raw && typeof raw === "object" ? raw : {};
    const src = o.source && typeof o.source === "object" ? o.source : {};
    const up = normalizeUpstream(o.upstream), ser = normalizeSeries(o.series), ac = normalizeAC(o.ac);
    return {id: str(o.id, 64) || "pdn" + (i + 1), net: str(o.net), voltage: num(o.voltage, -1000, 1000, NET_DEFAULTS.voltage), enabled: o.enabled !== false,
      source: {ref: str(src.ref, 64), pins: pinList(src.pins)},
      loads: (Array.isArray(o.loads) ? o.loads : []).slice(0, 256).map(l => ({ref: str(l?.ref, 64), pins: pinList(l?.pins), current: num(l?.current, 0, 1000, .1), mode: l?.mode === "per-pin" ? "per-pin" : "total"})),
      returnNet: str(o.returnNet), maxDropPct: num(o.maxDropPct, 0, 100, NET_DEFAULTS.maxDropPct), maxDensity: num(o.maxDensity, 0, 1e6, NET_DEFAULTS.maxDensity),
      viaCurrent: o.viaCurrent == null || o.viaCurrent === "" ? null : num(o.viaCurrent, 0, 1000, null),
      autoSeries: o.autoSeries !== false,
      ...(ser.length ? {series: ser} : {}),
      ...(up ? {upstream: up} : {}),
      ...(ac ? {ac} : {})};
  }
  // Results and plans are kept by a setup's id, so no two of a board have the same one. The first keeps its id.
  function uniqueIds(nets) {
    const taken = new Set(nets.map(n => n.id)), used = new Set();
    for (const n of nets) {
      if (used.has(n.id)) {
        const base = n.id.slice(0, 60);
        let k = 2;
        while (taken.has(base + "-" + k)) k++;
        n.id = base + "-" + k; taken.add(n.id);
      }
      used.add(n.id);
    }
    return nets;
  }
  function normalize(raw) {
    const o = raw && typeof raw === "object" ? raw : {}, saved = (Array.isArray(o.nets) ? o.nets : []).slice(0, 64), nets = saved.map(normalizeNet);
    uniqueIds([...nets.filter((n, k) => saved[k]?.id), ...nets.filter((n, k) => !saved[k]?.id)]); // an id made here gives way to a saved one
    return {version: VERSION, temperature: num(o.temperature, -55, 250, DEFAULTS.temperature), plating: num(o.plating, .001, .2, DEFAULTS.plating),
      minPitch: num(o.minPitch, .005, 5, DEFAULTS.minPitch), maxCells: Math.round(num(o.maxCells, 1e4, 2e7, DEFAULTS.maxCells)),
      pitch: o.pitch == null || o.pitch === "" ? null : num(o.pitch, .005, 10, null), viaRise: num(o.viaRise, 1, 100, DEFAULTS.viaRise),
      nets};
  }
  const read = doc => normalize(doc?.pdn);
  function write(doc, setup) { doc.pdn = normalize(setup); return doc.pdn; }

  // ---------------------------------------------------------------- board queries
  const world = (p, parent) => globalThis.Waffle?.world ? Waffle.world(p, parent) : [p[0] + parent.x, p[1] + parent.y];
  const padLayer = (parent, p) => p.layer || (p.kind === "via" || p.drill > 0 ? "Multi" : parent?.layer || "Top");
  const flat = pts => { const a = new Float64Array(pts.length * 2); pts.forEach((p, i) => { a[2 * i] = +p[0]; a[2 * i + 1] = +p[1]; }); return a; };
  // Pad polygon in world coordinates (flat ring).
  function padRing(p,parent,layer){
    const L=WaffleResolvedLand,g=L.geometry(p,layer);
    if(!g||g.holeOnly)return new Float64Array();
    const {at,angle,mirror}=L.place(g,parent),frame={x:at[0],y:at[1],angle,mirror};
    return Float64Array.from(WaffleLandContours.outline(g).flatMap(q=>Waffle.world(q,frame)));
  }
  // Nets with copper or pads on the board, sorted: supplies first, then grounds, then the rest.
  function nets(doc, defs) {
    const s = new Set();
    for (const i of doc.items || []) {
      if (i.net) s.add(i.net);
      if (i.kind === "part" && i.pinNets) for (const n of Object.values(i.pinNets)) if (n) s.add(n);
    }
    for (const r of WaffleCopper.regions(doc)) if (r.net) s.add(r.net);
    const rank = n => SUPPLY.test(n) && !GROUND.test(n) ? 0 : GROUND.test(n) ? 1 : 2;
    return [...s].sort((a, b) => rank(a) - rank(b) || natural(a, b));
  }
  // Parts with pins on a net: [{ref, id, pins:[numbers], value}].
  function partsOn(doc, defs, net) {
    const out = [];
    for (const i of doc.items || []) {
      if (i.kind !== "part" || !i.pinNets) continue;
      const pins = Object.keys(i.pinNets).filter(k => i.pinNets[k] === net).sort(natural);
      if (pins.length) out.push({ref: i.ref || i.id, id: i.id, pins, value: i.value || ""});
    }
    return out.sort((a, b) => natural(a.ref, b.ref));
  }
  const isGround = n => GROUND.test(n || ""), isSupply = n => !!n && !isGround(n) && SUPPLY.test(n);
  // Voltage from a net name: 3V3 → 3.3, +5V → 5, 1V8 → 1.8, 12V → 12, VCC_3.3 → 3.3.
  function voltageOf(name) {
    const s = String(name || ""), N = globalThis.WaffleNetIntent;
    // net-intent.js reads the voltage (3V3, +5V, 1V8, 3,3V; a rail's nominal, VBUS → 5); the parse below is its fallback.
    if (N?.voltage) { const v = N.voltage(s) ?? N.read?.(s)?.nominal ?? null; if (v != null) return v; }
    let m = /(\d+)V(\d+)/i.exec(s);
    if (m) return +(m[1] + "." + m[2]);
    m = /(\d+(?:\.\d+)?)\s*V/i.exec(s) || /_(\d+(?:\.\d+)?)$/.exec(s);
    return m ? +m[1] : null;
  }
  // A starting setup for a net: the likeliest source (a connector or regulator), the other parts
  // as loads (the net's rule current, else 0.1 A each) and a ground net as the return.
  function guess(doc, defs, net, opts = {}) {
    const all = nets(doc, defs);
    net = net || all.find(isSupply) || all.find(n => !isGround(n)) || "";
    const parts = partsOn(doc, defs, net), ground = all.find(isGround) || "";
    const src = parts.find(p => /^(?:J|P|CN|X|BT|PS)\d/i.test(p.ref)) || parts.find(p => /^(?:VR|REG|U)\d/i.test(p.ref)) || parts[0];
    const loads = parts.filter(p => p !== src && /^(?:U|IC|Q|D|LED|M)\d/i.test(p.ref));
    const rules = globalThis.WaffleRules?.stored?.(doc, opts.project) ?? null, total = fin(rules?.netCurrents?.[net]) ? rules.netCurrents[net] : null;
    const each = total && loads.length ? total / loads.length : .1;
    return normalizeNet({id: "pdn-" + net.replace(/[^\w.+-]/g, "_"), net, voltage: voltageOf(net) ?? NET_DEFAULTS.voltage, source: {ref: src?.ref || "", pins: []},
      loads: loads.map(p => ({ref: p.ref, pins: [], current: r4(each), mode: "total"})), returnNet: ground});
  }

  // ---------------------------------------------------------------- series parts & value parsing
  const SERIES_REF = /^(FB|L|R|F|JP|NT)\d/i;
  const SI_MULT = {p: 1e-12, P: 1e-12, n: 1e-9, N: 1e-9, u: 1e-6, U: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9};
  const SI_CL = Object.fromEntries([["C", "[Ff]"], ["L", "[Hh]"]].map(([k, u]) => [k, [
    // RKM shorthand (4u7, 2n2, 4p7, 1n2) with lowercase m milli (rejecting M Mega and 4R7 resistors).
    new RegExp("^(\\d+)\\s*([pPnNuUµμm])\\s*(\\d+)(?:\\s*" + u + ")?(?=$|[\\s,;/±%@)])"),
    // Standard value: requires unit F/H or valid SI prefix (rejects 50V, 0402, 16MHz, 100MF).
    new RegExp("^([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)\\s*(?:([pPnNuUµμm])\\s*" + u + "?|(" + u + "))(?=$|[\\s,;/±%@)])")
  ]]));
  function parseSI(text, kind) {
    if (typeof text === "number") return Number.isFinite(text) ? text : null;
    let s = String(text ?? "").normalize("NFKC").trim();
    if (!s) return null;
    if (/^\d+,\d+/.test(s)) s = s.replace(/^(\d+),(\d+)/, "$1.$2");
    let m;
    const cl = SI_CL[kind];
    if (cl) {
      if ((m = cl[0].exec(s))) return Number(m[1] + "." + m[3]) * SI_MULT[m[2]];
      if ((m = cl[1].exec(s))) return +m[1] * (m[2] ? SI_MULT[m[2]] : 1);
      return null;
    }
    // Resistance ("R") or generic SI: 1R5, 0R05, 4m7, R05, 10R, 120mOhm, .05Ω, 10m, 1M, 1meg.
    if ((m = /^(\d+)\s*([pnuµμmkKMGRr])\s*(\d+)(?:\s*(?:[Oo][Hh][Mm][Ss]?|[Ωω\u2126]))?(?=$|[\s,;/±%@)])/.exec(s))) {
      const p = m[2], mult = p === "R" || p === "r" ? 1 : (SI_MULT[p] ?? 1);
      return Number(m[1] + "." + m[3]) * mult;
    }
    if ((m = /^[Rr](\d+)(?:\s*(?:[Oo][Hh][Mm][Ss]?|[Ωω\u2126]))?(?=$|[\s,;/±%@)])/.exec(s))) {
      return Number("0." + m[1]);
    }
    if ((m = /^(\d+(?:\.\d+)?)\s*[Rr](?:\s*(?:[Oo][Hh][Mm][Ss]?|[Ωω\u2126]))?(?=$|[\s,;/±%@)])/.exec(s))) {
      return Number(m[1]);
    }
    const unitPart = kind === "R" ? "(?:[Oo][Hh][Mm][Ss]?|[Ωω\\u2126]|[Rr])?" : "(?:[Oo][Hh][Mm][Ss]?|[Ωω\\u2126]|[RrFfHh])?";
    const re = new RegExp("^([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)\\s*([Mm][Ee][Gg]|[pnuµμmkKMG])?\\s*" + unitPart + "(?=$|[\\s,;/±%@)])");
    if ((m = re.exec(s))) {
      const p = m[2];
      const mult = !p ? 1 : p.length > 1 ? 1e6 : (SI_MULT[p] ?? 1);
      return +m[1] * mult;
    }
    return null;
  }
  function parsePositiveExplicit(raw, kind) {
    if (raw == null) return null;
    const v = parseSI(raw, kind);
    if (v != null && v > 0) return v;
    const s = typeof raw === "string" ? raw.trim() : raw;
    const n = s === "" ? NaN : +s;
    return fin(n) && n > 0 ? n : null;
  }
  function lookupParam(src, keys, allowNull) {
    if (!src || typeof src !== "object") return undefined;
    const {paramKey, clean} = globalThis.Waffle.partParameters;
    const entries = Object.entries(src).map(([pk, pv]) => { const k = paramKey(pk); return [k, k.replace(/\s+/g, ""), pv]; }).filter(e => e[0]);
    let sawNull = false;
    for (const k of keys) {
      const nk = paramKey(k), compact = nk.replace(/\s+/g, "");
      let hit;
      for (const [pk, ck, pv] of entries) {
        if (pk !== nk && ck !== compact) continue;
        if (pv === null) { if (allowNull) sawNull = true; continue; }
        if (typeof pv !== "object") {
          const s = clean(pv);
          if (s !== "") { if (pk === nk) return s; if (hit === undefined) hit = s; }
        }
      }
      if (hit !== undefined) return hit;
    }
    return sawNull ? null : undefined;
  }
  function partParam(part, def, keys, fit) {
    const r = fit?.resolved || null, e = fit?.entry || null;
    const switched = !!(r?.alternate && r.def && r.def !== part?.def);
    const sources = [
      ...(e?.params ? [[e.params, true]] : []),
      ...(r?.alternate && e?.alternate?.params ? [[e.alternate.params, true]] : []),
      ...(!e && r?.overridden && r?.params ? [[r.params, false]] : []),
      ...(!switched && part?.params ? [[part.params, false]] : []),
      ...(!switched && part?.parameters ? [[part.parameters, false]] : []),
      ...(r?.params && (e || !r.overridden) ? [[r.params, false]] : []),
      ...(!switched && def?.params ? [[def.params, false]] : []),
      ...(!switched && def?.parameters ? [[def.parameters, false]] : [])
    ];
    for (const [src, allowNull] of sources) {
      const v = lookupParam(src, keys, allowNull);
      if (v !== undefined) return v;
    }
    return null;
  }
  function resolveVariants(doc, opts = {}) {
    const V = globalThis.WaffleVariants;
    if (opts.variantState !== undefined) return opts.variantState;
    if (opts.resolved !== undefined) {
      let variant = opts.variant && typeof opts.variant === "object" ? opts.variant : null;
      if (!variant && V?.current && opts.project) {
        try { variant = V.current(opts.project, opts.variant); }
        catch (e) { if (opts.variant != null && opts.variant !== "") throw e; }
      }
      return {resolved: opts.resolved, variant};
    }
    if (!V?.resolve) return {resolved: null, variant: null};
    if (opts.project) {
      try {
        return {
          resolved: V.resolve(opts.project, opts.variant),
          variant: V.current ? V.current(opts.project, opts.variant) : null
        };
      } catch (e) { if (opts.variant != null && opts.variant !== "") throw e; return {resolved: null, variant: null}; }
    }
    if (opts.variant && typeof opts.variant === "object" && doc) {
      try {
        const vid = opts.variant.id || "__tmp_var__";
        return {
          resolved: V.resolve({documents: [doc], library: [], variants: [{...opts.variant, id: vid}]}, vid),
          variant: opts.variant
        };
      } catch { return {resolved: null, variant: null}; }
    }
    return {resolved: null, variant: null};
  }
  function partVariantState(part, def, opts = {}) {
    if (!part) return {fitted: false, def, value: "", resolved: null, entry: null};
    const V = globalThis.WaffleVariants;
    const vs = resolveVariants(null, opts);
    const key = V?.keyOf ? V.keyOf(part) : (part.link || part.id);
    const r = vs?.resolved?.[key] || null;
    if (!r) return {fitted: !(V?.baseDnp && V.baseDnp(part, def)), def, value: part.value ?? "", resolved: null, entry: null};
    const vp = vs?.variant?.parts;
    const entry = vp && Object.prototype.hasOwnProperty.call(vp, key) ? vp[key] : null;
    const rDef = r.alternate && r.def && opts.defs?.get?.(r.def) ? opts.defs.get(r.def) : def;
    const useAltVal = r.alternate && (!entry?.alternate || entry.alternate.value != null || (entry.alternate.def && r.def !== part.def));
    return {fitted: r.fitted !== false, def: rDef, value: useAltVal ? (r.value ?? part.value ?? "") : (part.value ?? ""), resolved: r, entry};
  }
  function seriesPartKind(ref) {
    const m = SERIES_REF.exec(String(ref || ""));
    return m ? m[1].toUpperCase() : null;
  }
  function parseSeriesResistance(part, def, override, fit) {
    if (override != null && fin(+override) && +override > 0) return +override;
    const kind = seriesPartKind(part.ref);
    const pExp = parsePositiveExplicit(partParam(part, def, ["DCR", "RDC", "R_DC", "Resistance", "RdsOn", "ESR", "R"], fit), "R");
    if (pExp != null) return pExp;
    const val = parseSI(fit?.value ?? part.value, "R");
    if (kind === "R") return val != null && val >= 0 ? Math.max(val, 1e-4) : .01;
    if (kind === "JP" || kind === "NT") return .002;
    if (kind === "F") return .05;
    if (kind === "FB") return .08;
    if (kind === "L") return .05;
    return val != null && val > 0 ? val : .05;
  }
  function parseSeriesInductance(part, def, fit) {
    const kind = seriesPartKind(part.ref);
    const pExp = parsePositiveExplicit(partParam(part, def, ["L", "Inductance", "ESL"], fit), "L");
    if (pExp != null) return pExp;
    if (kind === "L") { const v = parseSI(fit?.value ?? part.value, "L"); if (v != null && v > 0) return v; return 1e-6; }
    if (kind === "FB") return 1e-7; // ~60 Ω @ 100 MHz equivalent inductance
    return 1e-9;
  }
  // Discover two-pin series power parts (FB, L, R<=10Ω, F, JP, NT) bridging rootNet to downstream
  // filtered sub-nets (never stepping into ground nets or other declared supply rails).
  function discoverSeries(doc, defs, netSetup, stopNets = new Set(), opts = {}) {
    const N = normalizeNet(netSetup), root = N.net;
    const explicit = new Map((N.series || []).map(s => [s.ref, s]));
    const nets = [root], visited = new Set([root]), parts = [], usedRefs = new Set();
    if (!N.autoSeries && !explicit.size) return {nets, parts};
    const variantState = resolveVariants(doc, opts);
    const fitOpts = {...opts, defs, variantState};
    const sigStore = opts.signals ?? opts.project?.signals ?? doc.signals ?? null;
    // Index candidate series parts by connected net once so BFS visits O(Items + SeriesEdges) instead of O(Nets * Items).
    const partsByNet = new Map();
    for (const i of doc.items || []) {
      if (i.kind !== "part" || !i.pinNets) continue;
      const ref = i.ref || i.id, ex = explicit.get(ref);
      if (ex && ex.enabled === false) continue;
      const kind = seriesPartKind(ref);
      if (!ex && (!N.autoSeries || !kind)) continue;
      const seenNets = new Set();
      for (const pn of Object.values(i.pinNets)) {
        if (!pn || seenNets.has(pn)) continue;
        seenNets.add(pn);
        let list = partsByNet.get(pn);
        if (!list) partsByNet.set(pn, list = []);
        list.push(i);
      }
    }
    const queue = [{net: root, depth: 0}];
    const MAX_DEPTH = 4;
    for (let qh = 0; qh < queue.length; qh++) {
      const {net, depth} = queue[qh];
      if (depth >= MAX_DEPTH) continue;
      for (const i of partsByNet.get(net) || []) {
        const ref = i.ref || i.id;
        if (usedRefs.has(ref)) continue;
        const ex = explicit.get(ref);
        const kind = seriesPartKind(ref);
        const baseDef = defs?.get?.(i.def);
        const fit = partVariantState(i, baseDef, fitOpts);
        if (!fit.fitted) continue;
        const def = fit.def;
        // Call WaffleSignals.series first for SeriesPins, store.series overrides and pad filtering;
        // fall back to 2-pin pinNets when WaffleSignals is unavailable or for fuses / explicit non-SERIES2 parts.
        let pairs = [];
        const sigDisabled = sigStore?.series && Object.prototype.hasOwnProperty.call(sigStore.series, i.id) && sigStore.series[i.id] === false;
        if (globalThis.WaffleSignals?.series) {
          try { pairs = globalThis.WaffleSignals.series(i, Waffle.placedDefinition({[i.def]: def}, i), sigStore) || []; } catch { pairs = []; }
        }
        if (!pairs.length && !sigDisabled && (!globalThis.WaffleSignals?.series || ex || kind === "F")) {
          const pinEntries = Object.entries(i.pinNets).filter(([, n]) => !!n);
          if (pinEntries.length === 2 && pinEntries[0][1] !== pinEntries[1][1]) {
            pairs = [[pinEntries[0][0], pinEntries[1][0]]];
          }
        }
        for (const [pA, pB] of pairs) {
          const nA = i.pinNets[pA], nB = i.pinNets[pB];
          if (!nA || !nB || nA === nB) continue;
          if (nA !== net && nB !== net) continue;
          const other = nA === net ? nB : nA;
          if (isGround(other) || (stopNets.has(other) && other !== root)) continue;
          const r = parseSeriesResistance(i, def, ex?.r, fit);
          // Skip high-value resistors (pull-ups / dividers > 10 Ω) unless explicitly included.
          if (!ex && kind === "R" && r > 10) continue;
          usedRefs.add(ref);
          const pinFrom = nA === net ? pA : pB, pinTo = nA === net ? pB : pA;
          parts.push({ref, id: i.id, kind: kind || "SERIES", netA: net, netB: other, pinA: String(pinFrom), pinB: String(pinTo), r, l: parseSeriesInductance(i, def, fit), at: [r4(i.x), r4(i.y)]});
          if (!visited.has(other)) { visited.add(other); nets.push(other); queue.push({net: other, depth: depth + 1}); }
        }
      }
    }
    return {nets, parts};
  }
  // The rail that an upstream link to a net means: its first enabled setup, else its first.
  const feeder = (nets, net) => nets.find(n => n.net === net && n.enabled) || nets.find(n => n.net === net);
  function buildPartMap(doc) {
    const m = new Map();
    for (const i of doc?.items || []) if (i.kind === "part") { const r = i.ref || i.id; if (r != null && !m.has(r)) m.set(r, i); }
    return m;
  }
  // Auto-detect upstream regulator links between rails in setup.nets (assumed: not the user's choice). A part that is
  // the source of a setup of the other net too, such as a connector with both supplies, does not make one from the other.
  function detectTree(doc, defs, setup, opts = {}) {
    const S = normalize(setup), byRef = opts._partMap || buildPartMap(doc);
    const variantState = resolveVariants(doc, opts), fitOpts = {...opts, defs, variantState};
    return S.nets.map(n => {
      if (n.upstream) return n;
      const srcRef = n.source?.ref;
      if (!srcRef) return n;
      const part = byRef.get(srcRef);
      if (!part?.pinNets) return n;
      const fit = partVariantState(part, defs?.get?.(part.def), fitOpts);
      if (!fit.fitted) return n;
      const parentNet = Object.values(part.pinNets).find(pn => pn && pn !== n.net && pn !== n.returnNet && feeder(S.nets, pn)?.voltage > n.voltage && !S.nets.some(x => x.net === pn && x.source?.ref === srcRef));
      if (!parentNet) return n;
      const label = [fit.value, part.def, fit.def?.name, fit.def?.description].filter(Boolean).join(" ");
      const isLdo = /ldo|ams1117|lm1117|mic5|ap2112|tps7/i.test(label);
      return {...n, upstream: {net: parentNet, ref: srcRef, topology: isLdo ? "ldo" : "buck", efficiency: isLdo ? 1 : .88, iq: 0, assumed: true}};
    });
  }

  // Shared load pin matcher and per-pin current calculator across supply, return and AC analysis.
  function matchedLoadPins(doc, ref, list, allowedNets, byRef) {
    const part = byRef ? byRef.get(ref) : (doc.items || []).find(i => i.kind === "part" && (i.ref || i.id) === ref);
    if (!part) return {error: "No component " + ref + " on the board.", pins: [], missing: []};
    const on = Object.keys(part.pinNets || {}).filter(k => allowedNets.has(part.pinNets[k]));
    const want = list?.length ? list.filter(p => on.includes(p)) : on;
    return {pins: want, missing: (list || []).filter(p => !on.includes(p))};
  }
  function loadCurrent(doc, ld, supplyNets, byRef) {
    const cur = +ld?.current || 0;
    if (ld?.mode !== "per-pin") return cur;
    const mp = matchedLoadPins(doc, ld.ref, ld.pins, supplyNets, byRef);
    if (mp.error) return cur;
    return cur * mp.pins.length;
  }
  function netCurrent(doc, defs, netSetup, opts = {}) {
    const N = normalizeNet(netSetup), loads = opts.loads || N.loads;
    if (!doc || !N.net || !loads.some(l => l.mode === "per-pin")) return loads.reduce((s, l) => s + (+l.current || 0), 0);
    const stopNets = opts.stopNets instanceof Set ? opts.stopNets : new Set(), byRef = opts._partMap || buildPartMap(doc);
    const supplyNets = new Set(discoverSeries(doc, defs, N, stopNets, opts).nets);
    return loads.reduce((s, l) => s + loadCurrent(doc, l, supplyNets, byRef), 0);
  }
  function readPourRings(doc, match, onRings, onError) {
    const P = globalThis.WafflePCBPours, poured = new Set(), pourKey = new Set();
    if (!P?.contours) return {poured, pourKey, missingReader: WaffleCopper.regions(doc).some(match)};
    for (const r of WaffleCopper.regions(doc)) {
      if (!match(r)) continue;
      try {
        const rings = P.contours(r).map(x => Float64Array.from(x));
        if (rings.length) {
          onRings(r, rings);
          if (r.polygon != null) poured.add(r.polygon); else pourKey.add(r.net + "\u0001" + r.layer);
        }
      } catch { onError?.(r); }
    }
    return {poured, pourKey, missingReader: false};
  }
  function bindLoadPins(termOf, bindTerm, loadBindings, railId, ld, li, pins, totalI, sign) {
    const padsFor = pins.flatMap(pin => termOf.get(ld.ref + "\u0001" + pin) || []);
    const per = sign * totalI / Math.max(1, padsFor.length);
    for (const pin of pins) for (const k of termOf.get(ld.ref + "\u0001" + pin) || []) {
      const ti = bindTerm(k, "sink", per, {ref: ld.ref, pin, load: li, railId});
      loadBindings?.push({railId, load: li, ref: ld.ref, pin, termIdx: ti, i: per});
    }
  }

  // How a via of a part is named among the pads of a job and the currents read from it: n, its place in the footprint.
  const partViaKey = (part, n) => part.id + "\u0001" + n;
  // Shared copper/pour/track/pad extraction for supply, return and shared-return jobs.
  function collectCopper(doc, defs, netList, baseLayers, opts = {}) {
    const baseIndex = new Map(baseLayers.map((l, i) => [l.key, i]));
    const netIdx = new Map(netList.map((n, k) => [n, k]));
    const multiNet = netList.length > 1;
    // Virtual layers isolate copper of series-bridged sub-nets while keeping 1-net jobs identical.
    const layers = multiNet
      ? netList.flatMap(n => baseLayers.map((l, ci) => ({...l, net: n, cuLayer: ci})))
      : baseLayers.map((l, ci) => ({...l, cuLayer: ci}));
    const layerOf = (net, key) => {
      const bi = baseIndex.get(key), ni = netIdx.get(net);
      return bi == null || ni == null ? -1 : ni * baseLayers.length + bi;
    };
    const spanFor = (net, a, b) => {
      const ni = netIdx.get(net);
      if (ni == null) return [];
      const off = ni * baseLayers.length, i = baseIndex.get(a), j = baseIndex.get(b);
      if (i == null || j == null) return baseLayers.map((_, k) => off + k);
      const lo = Math.min(i, j), hi = Math.max(i, j);
      return baseLayers.map((_, k) => off + k).filter((_, k) => k >= lo && k <= hi);
    };
    const shapes = [], tracks = [], pads = [], ids = {tracks: [], pads: []}, notes = [];
    const evaluated = WaffleCopper.evaluated(doc), storedRegs = WaffleCopper.regions(doc), corrupt = new Set();
    const byId = new Map((doc.items || []).map(i => [i.id, i]));
    const netPourPolys = new Set();
    for (const x of storedRegs) if (x.polygon != null && netIdx.has(x.net)) netPourPolys.add(x.polygon);
    const currency = WaffleCopper.currencyNote(doc, defs, {project: opts.project ?? null, filter: (id, r) => r ? netIdx.has(r.net) : netIdx.has(byId.get(id)?.net) || netPourPolys.has(id)});
    if (currency.note) notes.push(currency.note);
    const {missingReader} = readPourRings(
      doc,
      r => netIdx.has(r.net) && baseIndex.has(r.layer),
      (r, rings) => shapes.push({layer: layerOf(r.net, r.layer), rings}),
      r => { if (r.polygon != null) corrupt.add(r.polygon); notes.push("A pour region on " + r.layer + " could not be read."); }
    );
    if (missingReader) notes.push("Poured copper could not be read in this build; polygons are assumed solid.");
    let assumed = 0, hatched = 0;
    for (const i of doc.items || []) {
      if (!netIdx.has(i.net)) continue;
      const lk = i.layer || "Top", l = layerOf(i.net, lk);
      if (l < 0 && i.kind !== "via" && i.kind !== "pad") continue;
      if (i.kind === "polygon") {
        if (i.cutout || i.shelved || i.keepout || evaluated.has(i.id) && !corrupt.has(i.id) && !missingReader || !Array.isArray(i.points) || i.points.length < 3) continue;
        if (i.fillMode === "hatched" || i.fillMode === "none") hatched++;
        shapes.push({layer: l, rings: [flat(i.points)]}); assumed++;
      } else if ((i.kind === "track" || i.kind === "graphic") && Array.isArray(i.points) && !i.keepout) {
        if (i.fill && i.closed !== false && i.points.length >= 3) shapes.push({layer: l, rings: [flat(i.points)]});
        else if (i.kind === "track" && i.points.length >= 2 && +i.width > 0) { tracks.push({layer: l, pts: flat(i.points), w: +i.width}); ids.tracks.push(i.id); }
      }
    }
    if (assumed) notes.push(assumed + " unpoured polygon" + (assumed === 1 ? " is" : "s are") + " assumed solid; repour for exact voids and reliefs.");
    if (hatched) notes.push("Hatched polygons are treated as solid copper.");
    const regions = WaffleLayers.regionsOf(doc), unmarked = new Set(), termOf = new Map();   // "ref\u0001pin\u0001net" & "ref\u0001pin" -> [pad indices]
    const fitOpts = {...opts, defs, variantState: resolveVariants(doc, opts)};
    // key: the id of the object, or of a part and its pad. own: all pads of the part.
    const addPad = (p, parent, ref, pin, id, padNet, via, key = id, own = []) => {
      const L0 = padLayer(parent, p), side = parent?.layer === "Bottom" ? "Bottom" : "Top", plated = p.drill > 0 && p.plated !== false && !WaffleResolvedLand.geometry(p)?.holeOnly;
      let ls;
      if (L0 === "Multi") ls = p.kind === "via" ? spanFor(padNet, p.fromLayer, p.toLayer) : spanFor(padNet, null, null);
      else { const li = layerOf(padNet, L0); if (li < 0) return; ls = [li]; }
      // Where the hole's board region has a stack of its own, it joins the layers of that one, at their heights there.
      const here = WaffleLayers.holeLayers(p, parent, doc, regions), rows = WaffleLayers.stackHere(p, parent, doc, regions);
      if (here) ls = ls.filter(l => here.includes(layers[l].key));
      if (!ls.length) return;
      const heights = rows && {z: ls.map(l => {const row = rows.find(r => r.key === layers[l].key); return row ? (row.z0 + row.z1) / 2 : layers[l].zMid;})};
      const ring = padRing(p, parent), c = parent ? world([+p.x || 0, +p.y || 0], parent) : [+p.x || 0, +p.y || 0];
      const k = pads.length, lead = ls.length > 1 && !!parent && !via && partVariantState(parent, defs?.get?.(parent.def), fitOpts).fitted;
      pads.push({layers: ls, ring, x: c[0], y: c[1], lead, barrel: plated && ls.length > 1 && !lead, drill: +p.drill || 0, term: -1, via, ...heights});
      ids.pads.push({id, key, ref: ref || null, pin: pin ?? null, net: padNet, via, soldered: !via && (L0 === "Multi" || L0 === side || ["Top", "Bottom"].includes(L0) && !WaffleResolvedLand.viaLand(p, own, parent)), at: c});
      if (ref != null) {
        const k1 = ref + "\u0001" + pin, k2 = k1 + "\u0001" + padNet;
        if (!termOf.has(k1)) termOf.set(k1, []); termOf.get(k1).push(k);
        if (!termOf.has(k2)) termOf.set(k2, []); termOf.get(k2).push(k);
      }
    };
    for (const i of doc.items || []) {
      if (i.kind === "via" && netIdx.has(i.net) && Number.isFinite(i.x)) addPad({kind: "via", x: i.x, y: i.y, diameter: +i.diameter || .6, drill: +i.drill || .3, shape: "round", fromLayer: i.fromLayer, toLayer: i.toLayer}, null, null, null, i.id, i.net, true);
      else if (i.kind === "pad" && netIdx.has(i.net)) addPad(i, null, null, null, i.id, i.net, false);
      else if (i.kind === "part") {
        const all = Waffle.placedFootprint(defs, i, doc)?.pads || [];
        all.forEach((p, n) => {
          const pn = WaffleResolvedLand.padNet(p, i);
          if (!netIdx.has(pn) || !(+(p.w ?? p.diameter) > 0)) return;
          const via = WaffleResolvedLand.partVia(p, all);
          if (via === "inLand") unmarked.add(i.ref || i.id);
          addPad(p, i, i.ref || i.id, String(p.number), i.id, pn, !!via, partViaKey(i, n), all);
        });
      }
    }
    if (unmarked.size) notes.push("Plated holes inside a surface land of their own pin are read as vias, without a soldered lead: " + [...unmarked].slice(0, 8).join(", ") + (unmarked.size > 8 ? " and " + (unmarked.size - 8) + " more" : "") + ".");
    // The current of a pin enters where the part is soldered, not in a via or a land that vias of the part join on the other side.
    for (const [key, list] of termOf) { const soldered = list.filter(k => ids.pads[k].soldered); if (soldered.length) termOf.set(key, soldered); }
    return {layers, shapes, tracks, pads, ids, termOf, notes, multiNet, copperUnverified: currency.unverified};
  }
  function makeTermBinder(pads, terms) {
    const padTermIdx = new Map();
    return (k, kind, current, meta) => {
      const existing = padTermIdx.get(k);
      if (existing != null) {
        if (kind === "source") { terms[existing].kind = "source"; terms[existing].i = 0; }
        else if (terms[existing].kind !== "source") terms[existing].i += current;
        return existing;
      }
      const idx = terms.length;
      pads[k].term = idx;
      padTermIdx.set(k, idx);
      terms.push({kind, i: kind === "source" ? 0 : current, ref: meta.ref, pin: meta.pin, load: meta.load, railId: meta.railId});
      return idx;
    };
  }

  // ---------------------------------------------------------------- job (board -> solver input)
  // which: "supply" solves netSetup.net (and any series-bridged downstream sub-nets); "return" solves netSetup.returnNet.
  function job(doc, defs, netSetup, setup = {}, which = "supply", opts = {}) {
    if (doc?.kind !== "pcb") fail("Choose a PCB layout for the PDN analysis.");
    const S = normalize(setup), N = normalizeNet(netSetup);
    const rootNet = which === "return" ? N.returnNet : N.net;
    if (!rootNet) fail(which === "return" ? "No return net." : "Choose the power net.");
    const baseLayers = copperStack(doc, defs);
    const stopNets = opts.stopNets instanceof Set ? opts.stopNets : new Set(S.nets.filter(x => x.enabled && x.net && x.net !== rootNet).map(x => x.net));
    const disc = which === "supply" ? discoverSeries(doc, defs, N, stopNets, opts) : {nets: [rootNet], parts: []};
    const netList = disc.nets;
    const {layers, shapes, tracks, pads, ids, termOf, notes, multiNet, copperUnverified} = collectCopper(doc, defs, netList, baseLayers, opts);
    const terms = [], bindTerm = makeTermBinder(pads, terms), loadBindings = [];
    // Series part bridges between padA (on netA) and padB (on netB).
    const series = [];
    for (const sp of disc.parts) {
      const aPads = termOf.get(sp.ref + "\u0001" + sp.pinA + "\u0001" + sp.netA) || [];
      const bPads = termOf.get(sp.ref + "\u0001" + sp.pinB + "\u0001" + sp.netB) || [];
      if (aPads.length && bPads.length) {
        series.push({ref: sp.ref, kind: sp.kind, netA: sp.netA, netB: sp.netB, padA: aPads[0], padB: bPads[0], r: sp.r, at: sp.at});
      }
    }
    // Terminals: source on rootNet; loads on rootNet or any series-bridged sub-net.
    const rootSet = new Set([rootNet]), allSet = new Set(netList), byRef = opts._partMap || buildPartMap(doc);
    const src = N.source;
    if (!src.ref) fail("Choose the source component for " + N.net + ".");
    const sp = matchedLoadPins(doc, src.ref, which === "return" ? [] : src.pins, rootSet, byRef);
    if (sp.error) fail(sp.error);
    if (!sp.pins.length) fail(src.ref + " has no pin on " + rootNet + ".");
    if (sp.missing?.length) notes.push(src.ref + " pins " + sp.missing.join(", ") + " are not on " + rootNet + ".");
    for (const pin of sp.pins) {
      const list = termOf.get(src.ref + "\u0001" + pin + "\u0001" + rootNet) || [];
      for (const k of list) bindTerm(k, "source", 0, {ref: src.ref, pin, load: -1, railId: N.id});
    }
    const loads = opts.loads || N.loads;
    const supplyNets = which === "return" ? new Set(discoverSeries(doc, defs, N, stopNets, opts).nets) : allSet;
    loads.forEach((ld, li) => {
      const lp = matchedLoadPins(doc, ld.ref, which === "return" ? [] : ld.pins, which === "return" ? rootSet : allSet, byRef);
      if (lp.error) { notes.push(lp.error); return; }
      if (!lp.pins.length) { notes.push(ld.ref + " has no pin on " + (multiNet ? netList.join(" / ") : rootNet) + "."); return; }
      const totalI = loadCurrent(doc, ld, supplyNets, byRef);
      // A supply load draws its current out of the copper; the return net receives it.
      bindLoadPins(termOf, bindTerm, loadBindings, N.id, ld, li, lp.pins, totalI, which === "return" ? -1 : 1);
    });
    const tf = opts.tempField || null;
    return {rho: rhoAt(S.temperature), rho20: RHO20, alpha: ALPHA, ...(tf ? {tempField: tf} : {}),
      plating: S.plating, maxCells: S.maxCells, minPitch: S.minPitch, pitch: S.pitch, tol: 1e-10, maxIter: 20000,
      layers, shapes, tracks, pads, series, terms,
      meta: {net: rootNet, nets: netList, which, loadBindings, ids, notes, copperUnverified, voltage: which === "return" ? 0 : N.voltage, trackWidths: tracks.map(t => t.w), layerThickness: layers.map(l => l.t), baseLayers: baseLayers.map(l => l.key)}};
  }

  // Shared-ground return job: superposes return currents from ALL rails sharing `returnNet` in one solve.
  // `railEntries`: [{setup: N, loads: [...], supplyNets?: Set, isRoot: boolean, regReturnCurrent?: number (I_out - I_in)}]
  // An entry's sign (1 when absent) is the direction of its load current: a rail below 0 V returns the other way.
  function jobSharedReturn(doc, defs, returnNet, railEntries, setup = {}, opts = {}) {
    if (doc?.kind !== "pcb") fail("Choose a PCB layout for the PDN analysis.");
    if (!returnNet) fail("No shared return net.");
    const S = normalize(setup), baseLayers = copperStack(doc, defs);
    const {layers, shapes, tracks, pads, ids, termOf, notes, copperUnverified} = collectCopper(doc, defs, [returnNet], baseLayers, opts);
    const terms = [], bindTerm = makeTermBinder(pads, terms), byRef = opts._partMap || buildPartMap(doc);
    const rootSet = new Set([returnNet]);
    const stopNets = opts.stopNets instanceof Set ? opts.stopNets : new Set(railEntries.map(e => e.setup?.net).filter(Boolean));
    const nonRootRailIds = new Set(railEntries.filter(e => !e.isRoot).map(e => e.setup.id));
    const loadBindings = []; // [{railId, load, ref, pin, termIdx, i}]
    let hasSource = false;
    for (const entry of railEntries) {
      const N = entry.setup;
      if (entry.isRoot && N.source?.ref) {
        for (const pin of matchedLoadPins(doc, N.source.ref, [], rootSet, byRef).pins) {
          for (const k of termOf.get(N.source.ref + "\u0001" + pin) || []) { bindTerm(k, "source", 0, {ref: N.source.ref, pin, load: -1, railId: N.id}); hasSource = true; }
        }
      } else if (!entry.isRoot && N.source?.ref && Math.abs(entry.regReturnCurrent || 0) > 1e-9) {
        // Non-isolated intermediate converter KCL on shared GND: draws (I_out - I_in) from GND.
        const gPins = matchedLoadPins(doc, N.source.ref, [], rootSet, byRef).pins;
        bindLoadPins(termOf, bindTerm, null, N.id, {ref: N.source.ref}, -1, gPins, entry.regReturnCurrent, 1);
      }
      const railStop = new Set(stopNets);
      railStop.delete(N.net);
      const supplyNets = entry.supplyNets instanceof Set ? entry.supplyNets : new Set(discoverSeries(doc, defs, N, railStop, opts).nets);
      (entry.loads || []).forEach((ld, li) => {
        // A regulator's input current is in its KCL node above, unless its output returns on another net.
        if (ld.derivedFrom && nonRootRailIds.has(ld.rail)) return;
        const gPins = matchedLoadPins(doc, ld.ref, [], rootSet, byRef).pins;
        if (!gPins.length) { notes.push(ld.ref + " has no pin on shared return net " + returnNet + "."); return; }
        const totalI = loadCurrent(doc, ld, supplyNets, byRef);
        bindLoadPins(termOf, bindTerm, loadBindings, N.id, ld, li, gPins, totalI, -(entry.sign || 1));
      });
    }
    if (!hasSource) fail("No root source pin carries copper of shared return net " + returnNet + ".");
    const tf = opts.tempField || null;
    return {rho: rhoAt(S.temperature), rho20: RHO20, alpha: ALPHA, ...(tf ? {tempField: tf} : {}),
      plating: S.plating, maxCells: S.maxCells, minPitch: S.minPitch, pitch: S.pitch, tol: 1e-10, maxIter: 20000,
      layers, shapes, tracks, pads, series: [], terms,
      meta: {net: returnNet, which: "return", shared: true, rails: railEntries.map(e => e.setup.net), loadBindings, ids, notes, copperUnverified, voltage: 0, trackWidths: tracks.map(t => t.w), layerThickness: layers.map(l => l.t), baseLayers: baseLayers.map(l => l.key)}};
  }
  const solve = j => core.solve(j);

  // ---------------------------------------------------------------- worker
  // How a page starts the PDN's solver: its source as text, which runs from any origin, and the packaged file.
  const worker = Object.freeze({
    source: () => ['"use strict";', CS.coreFactory, WafflePDNCore, CS.serve, 'WaffleSolverServe(self, {"pdn.solve": WafflePDNCore(WaffleCopperRasterCore())});'].join("\n"),
    file: "packages/pdn/pdn-worker.js"});
  // ---------------------------------------------------------------- report
  // supply and ret are solver results (ret may be null). Voltages are absolute.
  function report(netSetup, setup, supply, ret, opts = {}) {
    const N = normalizeNet(netSetup), S = normalize(setup), V0 = N.voltage;
    const notes = [...(supply.meta?.notes || []), ...(ret?.meta?.notes || []), ...(supply.notes || []), ...(ret?.notes || [])];
    const sj = supply.meta || {}, rj = ret?.meta || {}, copperUnverified = !!(sj.copperUnverified || rj.copperUnverified);
    const loadList = opts.loads || N.loads;
    const indexLoadTerms = res => {
      const map = new Map(), firstSink = new Map();
      if (!res) return {map, firstSink};
      const m = res.meta || {};
      if (m.loadBindings) {
        for (const b of m.loadBindings) {
          if (m.shared && b.railId !== N.id) continue;
          let list = map.get(b.load);
          if (!list) map.set(b.load, list = []);
          list.push({b, t: m.terms[b.termIdx], r: res.terms[b.termIdx]});
        }
      } else {
        const ts = m.terms || [];
        for (let k = 0; k < ts.length; k++) {
          const t = ts[k];
          if (t.kind === "sink") {
            const sk = t.ref + "\u0001" + t.pin;
            if (!firstSink.has(sk)) firstSink.set(sk, k);
          }
          let list = map.get(t.load);
          if (!list) map.set(t.load, list = []);
          list.push({t, r: res.terms[k]});
        }
      }
      return {map, firstSink};
    };
    const {map: supplyByLoad, firstSink: supplyFirstSink} = indexLoadTerms(supply), {map: retByLoad} = indexLoadTerms(ret);
    const loads = loadList.map((ld, li) => {
      const st = supplyByLoad.get(li) || [], rt = retByLoad.get(li) || [];
      const vS = st.filter(x => x.r.reached).map(x => V0 - x.r.u), vR = rt.filter(x => x.r.reached).map(x => -x.r.u);
      const vMin = vS.length ? Math.min(...vS) : null, gnd = vR.length ? Math.max(...vR) : null;
      const eff = vMin == null ? null : vMin - (gnd ?? 0), drop = eff == null ? null : V0 - eff;
      const pct = drop == null || !V0 ? null : Math.abs(drop / V0) * 100;
      const unreached = st.some(x => !x.r.reached), retOpen = !!ret && !ld.derivedFrom && rt.some(x => !x.r.reached);
      const current = st.reduce((s, x) => s + (x.b ? x.b.i : x.t.i), 0);
      const worst = st.filter(x => x.r.reached).sort((a, b) => b.r.u - a.r.u)[0];
      const worstPin = worst ? (worst.b ? worst.b.pin : worst.t.pin) : null;
      const atSrc = worst || st[0];
      const termIdx = atSrc?.b ? atSrc.b.termIdx : (supplyFirstSink.get(ld.ref + "\u0001" + worstPin) ?? -1);
      const pk = termIdx < 0 ? -1 : (supply.meta?.padOfTerm || [])[termIdx];
      return {ref: ld.ref, pins: st.map(x => x.b ? x.b.pin : x.t.pin), current: r6(current), supply: r6(vMin), ret: r6(gnd), voltage: r6(eff), drop: r6(drop), dropPct: r4(pct),
        worstPin, at: pk >= 0 ? sj.ids.pads[pk]?.at || null : null, ...(ld.derivedFrom ? {derivedFrom: ld.derivedFrom} : {}),
        status: unreached || retOpen || !st.length ? "fail" : pct != null && pct > N.maxDropPct ? "fail" : copperUnverified ? "unverified" : "ok", unreached, retOpen};
    });
    // Collapse virtual sub-net layers by physical layer key (keeping peak density per physical layer).
    const layerRows = (res, which) => {
      if (!res) return [];
      const best = new Map();
      for (const l of res.layers) {
        if (!(l.jMax > 0)) continue;
        const netName = which === "supply" ? (l.net || N.net) : N.returnNet;
        const k = netName + "\u0001" + l.key;
        const prev = best.get(k);
        if (!prev || l.jMax > prev.jMax) {
          best.set(k, {net: netName, layer: l.key, jMax: r2(l.jMax), at: l.jMaxAt ? [r4(l.jMaxAt[0]), r4(l.jMaxAt[1])] : null,
            status: l.jMax > N.maxDensity && N.maxDensity > 0 ? "fail" : copperUnverified ? "unverified" : "ok"});
        }
      }
      return [...best.values()];
    };
    const density = [...layerRows(supply, "supply"), ...layerRows(ret, "return")];
    const viaRows = (res, which) => {
      if (!res) return [];
      const m = res.meta || {}, out = [], tp = S.plating;
      res.pads.forEach((p, k) => {
        const id = m.ids?.pads?.[k];
        if (!id?.via || !p.sections.length) return;
        const drill = m.padDrill?.[k] ?? .3, limit = N.viaCurrent != null ? N.viaCurrent : ipc2221(core.platedBarrelArea(drill, tp), S.viaRise);
        out.push({net: id.net || (which === "supply" ? N.net : N.returnNet), id: id.id, at: [r4(id.at[0]), r4(id.at[1])], current: r4(Math.abs(p.i)), limit: r4(limit), status: Math.abs(p.i) > limit ? "fail" : copperUnverified ? "unverified" : "ok"});
      });
      return out;
    };
    const vias = [...viaRows(supply, "supply"), ...viaRows(ret, "return")].sort((a, b) => b.current - a.current);
    const series = (supply.series || []).map(s => ({
      ref: s.ref, kind: s.kind, netA: s.netA, netB: s.netB, r: r6(s.r), current: r6(Math.abs(s.current || 0)),
      signedCurrent: r6(s.current || 0), drop: r6(s.drop || 0), power: r6(s.power || 0), at: s.at,
      status: !s.reached ? "fail" : copperUnverified ? "unverified" : "ok"
    }));
    const current = loads.reduce((s, l) => s + (l.current || 0), 0);
    const out = {net: N.net, nets: sj.nets || [N.net], returnNet: ret ? N.returnNet : null, sharedGround: !!rj.shared,
      ...(copperUnverified ? {verdict: "unverified"} : null),
      voltage: V0, current: r6(current), loads, series, density, vias,
      power: {supply: r6(supply.power), series: r6(supply.seriesPower || 0), ret: ret ? r6(ret.power) : null}, pitch: r4(supply.pitch),
      limits: {maxDropPct: N.maxDropPct, maxDensity: N.maxDensity, viaCurrent: N.viaCurrent, viaRule: N.viaCurrent == null ? "IPC-2221 external, " + S.viaRise + " °C rise" : "fixed"},
      stats: {supply: supply.stats, ret: ret?.stats || null}, notes: [...new Set(notes)]};
    if (opts.ac) out.ac = opts.ac;
    out.violations = violations(out, N);
    return out;
  }
  function violations(rep, N) {
    const out = [];
    for (const l of rep.loads) {
      if (l.unreached) out.push({kind: "pdn-open", severity: "Error", net: rep.net, ref: l.ref, at: l.at, title: "PDN " + rep.net + ": " + l.ref + " not connected", detail: l.ref + " has a pin the source's copper does not reach."});
      else if (l.retOpen) out.push({kind: "pdn-open", severity: "Error", net: rep.returnNet, ref: l.ref, at: l.at, title: "PDN " + rep.returnNet + ": " + l.ref + " return not connected", detail: l.ref + " has a " + rep.returnNet + " pin the source's return copper does not reach."});
      else if (l.status === "fail") out.push({kind: "pdn-drop", severity: "Error", net: rep.net, ref: l.ref, at: l.at, title: "PDN " + rep.net + ": drop at " + l.ref,
        detail: l.ref + " sees " + l.voltage + " V, a drop of " + r2(l.drop * 1000) + " mV (" + l.dropPct + " %) against " + N.maxDropPct + " %"});
    }
    for (const d of rep.density) if (d.status === "fail") out.push({kind: "pdn-density", severity: "Warning", net: d.net, ref: null, at: d.at, title: "PDN " + d.net + ": current density on " + d.layer,
      detail: d.jMax + " A/mm² on " + d.layer + " exceeds " + N.maxDensity + " A/mm²"});
    for (const v of rep.vias) if (v.status === "fail") out.push({kind: "pdn-via", severity: "Warning", net: v.net, id: v.id, at: v.at, title: "PDN " + v.net + ": via current",
      detail: "Via carries " + v.current + " A; its limit is " + v.limit + " A (" + rep.limits.viaRule + ")"});
    if (rep.ac && !rep.ac.pass && rep.ac.worst) {
      out.push({kind: "pdn-ac-impedance", severity: "Warning", net: rep.net, ref: null, at: null, title: "PDN " + rep.net + ": AC impedance exceeds target",
        detail: "|Z| peaks at " + r4(rep.ac.worst.zOhm * 1000) + " mΩ at " + fmtFreq(rep.ac.worst.freqHz) + " (target " + r4(rep.ac.zTarget * 1000) + " mΩ)"});
    }
    return out;
  }
  const fmtFreq = f => f >= 1e9 ? (f / 1e9).toFixed(2) + " GHz" : f >= 1e6 ? (f / 1e6).toFixed(2) + " MHz" : f >= 1e3 ? (f / 1e3).toFixed(1) + " kHz" : Math.round(f) + " Hz";
  // Index helpers the report needs: the pad behind each terminal, the drill per pad.
  function decorate(j) {
    const m = j.meta;
    m.terms = j.terms;
    m.padOfTerm = new Int32Array(j.terms.length).fill(-1);
    j.pads.forEach((p, k) => { if (p.term >= 0) m.padOfTerm[p.term] = k; });
    m.padDrill = j.pads.map(p => p.drill);
    return j;
  }

  // ---------------------------------------------------------------- current vector field sampler
  // Returns evenly-spaced current-density vectors [{x, y, jx, jy, j, angle}] for a solved physical layer.
  function sampleVectors(res, layerKeyOrIdx, opts = {}) {
    if (!res?.layers?.length) return [];
    const targetKey = typeof layerKeyOrIdx === "string" ? layerKeyOrIdx : res.layers[layerKeyOrIdx]?.key;
    if (!targetKey) return [];
    const matched = [];
    res.layers.forEach((l, li) => { if (l.key === targetKey) matched.push({l, li}); });
    if (!matched.length) return [];
    const maxArrows = opts.maxArrows || 260, minFrac = opts.minFraction ?? .03;
    let jRef = 0;
    for (const {l} of matched) if (l.jMax > jRef) jRef = l.jMax;
    if (!(jRef > 1e-9)) return [];
    const minJ = jRef * minFrac, out = [];
    for (const {l} of matched) {
      const gr = l.grid;
      if (gr && gr.jx && gr.jy) {
        const area = gr.nx * gr.ny;
        const step = Math.max(1, Math.round(opts.spacingMM ? opts.spacingMM / gr.h : Math.sqrt(area / maxArrows)));
        for (let iy = Math.floor(step / 2); iy < gr.ny; iy += step) {
          for (let ix = Math.floor(step / 2); ix < gr.nx; ix += step) {
            const c = iy * gr.nx + ix;
            if (!gr.cov[c]) continue;
            const jx = gr.jx[c], jy = gr.jy[c], jm = Math.hypot(jx, jy);
            if (!(jm >= minJ)) continue;
            out.push({x: r4(gr.x0 + (ix + .5) * gr.h), y: r4(gr.y0 + (iy + .5) * gr.h), jx: r4(jx), jy: r4(jy), j: r4(jm), angle: Math.atan2(jy, jx)});
          }
        }
      }
    }
    const ch = res.chain;
    if (ch) {
      const matchedIdx = new Set(matched.map(x => x.li));
      const cand = [];
      for (let k = 0; k < ch.n; k++) {
        if (!matchedIdx.has(ch.layer[k])) continue;
        const jm = ch.j[k], cur = ch.i[k];
        if (!(jm >= minJ) || !Number.isFinite(cur)) continue;
        const ax = ch.geo[4 * k], ay = ch.geo[4 * k + 1], bx = ch.geo[4 * k + 2], by = ch.geo[4 * k + 3];
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (!(len > 1e-6)) continue;
        cand.push({ax, ay, bx, by, dx, dy, len, jm, cur});
      }
      if (cand.length) {
        const budget = Math.max(out.length ? Math.min(cand.length, Math.max(4, Math.floor(maxArrows / 4))) : maxArrows, maxArrows - out.length);
        const step = Math.max(1, Math.ceil(cand.length / Math.max(1, budget)));
        for (let q = Math.floor(step / 2); q < cand.length; q += step) {
          const {ax, ay, bx, by, dx, dy, len, jm, cur} = cand[q];
          // ch.i[k] = CG * (Ua - Ub) = -I_{a->b}; actual flow a->b has sign of (Ub - Ua) = -cur.
          const dir = cur <= 0 ? 1 : -1;
          const ux = dir * dx / len, uy = dir * dy / len;
          out.push({x: r4((ax + bx) / 2), y: r4((ay + by) / 2), jx: r4(ux * jm), jy: r4(uy * jm), j: r4(jm), angle: Math.atan2(uy, ux), track: true});
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- AC target impedance (Z(f))
  const EPS0 = 8.8541878128e-12; // F/m
  const PKG_ESL = {"01005": .2e-9, "0201": .25e-9, "0402": .35e-9, "0603": .5e-9, "0805": .7e-9, "1206": 1.0e-9, "1210": 1.1e-9};
  function capValue(part, def, fit) {
    const raw = partParam(part, def, ["C", "Capacitance"], fit);
    if (raw != null) return parsePositiveExplicit(raw, "C");
    return parseSI(fit?.value ?? part.value, "C");
  }
  function capParasitics(part, def, cVal, hPlaneMM, fit) {
    const name = ((def?.id || part.def || "") + " " + (def?.name || "") + " " + (part.footprint || "")).toLowerCase();
    let esl = parsePositiveExplicit(partParam(part, def, ["ESL", "L_ESL", "Lser"], fit), "L");
    if (!(esl > 0)) {
      const hit = Object.keys(PKG_ESL).find(k => name.includes(k));
      esl = hit ? PKG_ESL[hit] : (cVal >= 47e-6 ? 2.5e-9 : cVal >= 4.7e-6 ? 0.8e-9 : 0.5e-9);
    }
    let esr = parsePositiveExplicit(partParam(part, def, ["ESR", "R_ESR", "Rser"], fit), "R");
    if (!(esr > 0)) {
      esr = cVal >= 100e-6 ? .04 : cVal >= 10e-6 ? .008 : cVal >= 1e-6 ? .012 : cVal >= 100e-9 ? .02 : .04;
    }
    // Mounting + via loop inductance from stackup height h (mm) to reference plane:
    // L_via_pair ≈ 0.2 * h * (ln(4*h/d) + 1) nH per via pair (2 vias + pad escape).
    const h = Math.max(.05, hPlaneMM || .2), d = .3;
    const lVia = .2e-9 * h * (Math.log(Math.max(2, 4 * h / d)) + 1) * 1.4;
    const lMount = Math.max(.15e-9, lVia + .15e-9);
    return {esr, esl, lMount};
  }
  function planeCapacitance(doc, defs, supplyNets, returnNet) {
    if (!returnNet || !globalThis.WaffleStackup) return {areaMM2: 0, cF: 0, dMM: 0, er: 4.2, tanD: .02};
    const st = globalThis.WaffleStackup.get(doc, defs);
    const BS = globalThis.WaffleBoardShape;
    const polyAreaOf = pts => Array.isArray(pts) && pts.length >= 3 ? Math.abs(BS.polyArea(pts)) : 0;
    const insidePoly = (outerPts, innerPts) => {
      if (!Array.isArray(outerPts) || outerPts.length < 3 || !Array.isArray(innerPts) || !innerPts.length) return false;
      let sx = 0, sy = 0;
      for (const p of innerPts) { sx += p[0]; sy += p[1]; }
      return BS.polyContains(outerPts, [sx / innerPts.length, sy / innerPts.length]) || BS.polyContains(outerPts, innerPts[0]);
    };
    const holeEntries = BS.holes(doc).map(pts => ({pts, area: polyAreaOf(pts)})).filter(h => h.area > 0);
    const retSet = new Set([returnNet]), areaCache = new Map();
    // Single-pass group pours, cutouts and unpoured/filled polygons by layer so areaOn is O(1) per layer.
    const evaluated = WaffleCopper.evaluated(doc), pourArea = new Map(), corruptByKey = new Map(), missingByKey = new Map();
    const {missingReader} = readPourRings(doc, r => supplyNets.has(r.net) || r.net === returnNet, (r, rings) => {
      let pa = CS.core.ringArea(rings[0]);
      for (let hi = 1; hi < rings.length; hi++) pa -= CS.core.ringArea(rings[hi]);
      const add = Math.max(0, pa);
      if (supplyNets.has(r.net)) pourArea.set(r.layer + "\u00011", (pourArea.get(r.layer + "\u00011") || 0) + add);
      if (r.net === returnNet) pourArea.set(r.layer + "\u00010", (pourArea.get(r.layer + "\u00010") || 0) + add);
    }, r => {
      if (r.polygon == null) return;
      if (supplyNets.has(r.net)) { const k = r.layer + "\u00011"; if (!corruptByKey.has(k)) corruptByKey.set(k, new Set()); corruptByKey.get(k).add(r.polygon); }
      if (r.net === returnNet) { const k = r.layer + "\u00010"; if (!corruptByKey.has(k)) corruptByKey.set(k, new Set()); corruptByKey.get(k).add(r.polygon); }
    });
    if (missingReader) {
      for (const r of WaffleCopper.regions(doc)) {
        if (supplyNets.has(r.net)) missingByKey.set(r.layer + "\u00011", true);
        if (r.net === returnNet) missingByKey.set(r.layer + "\u00010", true);
      }
    }
    const cutoutsByLayer = new Map(), multiCutouts = [], polysByKey = new Map();
    const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
    for (const i of doc.items || []) {
      if (i.kind === "polygon" && i.cutout && !i.shelved && Array.isArray(i.points) && i.points.length >= 3) {
        const entry = {pts: i.points, area: polyAreaOf(i.points), box: BS.boundsOf(i.points)};
        if (i.layer === "Multi") multiCutouts.push(entry);
        else if (i.layer) pushMap(cutoutsByLayer, i.layer, entry);
        continue;
      }
      const inSup = supplyNets.has(i.net), inRet = i.net === returnNet;
      if (!inSup && !inRet) continue;
      const isPoly = i.kind === "polygon" && !i.cutout && !i.shelved && !i.keepout;
      const isFill = (i.kind === "track" || i.kind === "graphic") && i.fill && i.closed !== false;
      if (!isPoly && !isFill) continue;
      const pa = polyAreaOf(i.points);
      if (!(pa > 0)) continue;
      const lk = i.layer || "Top", rec = {id: i.id, isPoly, pts: i.points, area: pa, box: BS.boundsOf(i.points)};
      if (inSup) pushMap(polysByKey, lk + "\u00011", rec);
      if (inRet) pushMap(polysByKey, lk + "\u00010", rec);
    }
    const layerByKey = new Map(st.layers.map(x => [x.key, x]));
    const areaOn = (layerKey, netSet) => {
      const ck = layerKey + "\u0001" + (netSet === retSet ? 0 : 1);
      if (areaCache.has(ck)) return areaCache.get(ck);
      let a = pourArea.get(ck) || 0;
      const corrupt = corruptByKey.get(ck), miss = !!missingByKey.get(ck);
      const layerCutouts = multiCutouts.length ? [...(cutoutsByLayer.get(layerKey) || []), ...multiCutouts] : (cutoutsByLayer.get(layerKey) || []);
      for (const poly of polysByKey.get(ck) || []) {
        if (poly.isPoly && evaluated.has(poly.id) && !corrupt?.has(poly.id) && !miss) continue;
        let pa = poly.area;
        for (const c of layerCutouts) {
          if (c.box[0] > poly.box[2] || c.box[2] < poly.box[0] || c.box[1] > poly.box[3] || c.box[3] < poly.box[1]) continue;
          if (insidePoly(poly.pts, c.pts)) pa = Math.max(0, pa - c.area);
        }
        for (const h of holeEntries) {
          if (insidePoly(poly.pts, h.pts)) pa = Math.max(0, pa - h.area);
        }
        a += pa;
      }
      // Negative Plane layer with no explicit polygons covers board outline (minus board cutouts and cutout polygons).
      const lrec = layerByKey.get(layerKey);
      if (a === 0 && lrec?.type === "Plane" && doc.outline?.length >= 3) {
        const pn = globalThis.WaffleStackup.planeNet(doc, defs, layerKey, lrec);
        if (netSet.has(pn)) {
          const shape = BS.fresh(doc);
          a = shape ? Math.max(0, BS.area(shape)) : polyAreaOf(doc.outline);
          for (const c of layerCutouts) if (insidePoly(doc.outline, c.pts)) a = Math.max(0, a - c.area);
        }
      }
      areaCache.set(ck, a);
      return a;
    };
    let cTotal = 0, areaSum = 0, bestD = 0, bestEr = 4.2, bestDf = .02;
    const cuIdx = [];
    st.layers.forEach((l, idx) => { if (globalThis.WaffleStackup.isCopper(l)) cuIdx.push(idx); });
    for (let i = 0; i < cuIdx.length - 1; i++) {
      const la = st.layers[cuIdx[i]], lb = st.layers[cuIdx[i + 1]];
      let d = 0, erNum = 0, dfNum = 0;
      for (let m = cuIdx[i] + 1; m < cuIdx[i + 1]; m++) {
        const dl = st.layers[m];
        const th = +dl.thickness || 0;
        d += th; erNum += th * (+(dl.dk ?? dl.er) || 4.2); dfNum += th * (+dl.df || .02);
      }
      if (!(d > 0)) continue;
      const er = erNum / d, df = dfNum / d;
      const a1 = areaOn(la.key, supplyNets), b2 = areaOn(lb.key, retSet);
      const a2 = areaOn(lb.key, supplyNets), b1 = areaOn(la.key, retSet);
      const ov = Math.min(a1, b2) + Math.min(a2, b1);
      if (ov > 0) {
        cTotal += EPS0 * er * (ov * 1e-6) / (d * 1e-3);
        areaSum += ov; bestD = d; bestEr = er; bestDf = df;
      }
    }
    return {areaMM2: r2(areaSum), cF: cTotal, dMM: r4(bestD), er: r2(bestEr), tanD: r4(bestDf)};
  }
  // Small complex linear solver (M <= 24): solves A x = b where A is M×M complex (re, im flat arrays).
  function solveComplex(M, re, im, bre, bim) {
    const A_re = Float64Array.from(re), A_im = Float64Array.from(im);
    const x_re = Float64Array.from(bre), x_im = Float64Array.from(bim);
    for (let k = 0; k < M; k++) {
      let piv = k, best = 0;
      for (let i = k; i < M; i++) { const m = Math.hypot(A_re[i * M + k], A_im[i * M + k]); if (m > best) { best = m; piv = i; } }
      if (!(best > 1e-30)) return null;
      if (piv !== k) {
        for (let j = k; j < M; j++) {
          let t = A_re[k * M + j]; A_re[k * M + j] = A_re[piv * M + j]; A_re[piv * M + j] = t;
          t = A_im[k * M + j]; A_im[k * M + j] = A_im[piv * M + j]; A_im[piv * M + j] = t;
        }
        let t = x_re[k]; x_re[k] = x_re[piv]; x_re[piv] = t;
        t = x_im[k]; x_im[k] = x_im[piv]; x_im[piv] = t;
      }
      const dr = A_re[k * M + k], di = A_im[k * M + k], d2 = dr * dr + di * di;
      for (let i = k + 1; i < M; i++) {
        const nr = A_re[i * M + k], ni = A_im[i * M + k];
        const fr = (nr * dr + ni * di) / d2, fi = (ni * dr - nr * di) / d2;
        A_re[i * M + k] = 0; A_im[i * M + k] = 0;
        for (let j = k + 1; j < M; j++) {
          const ar = A_re[k * M + j], ai = A_im[k * M + j];
          A_re[i * M + j] -= fr * ar - fi * ai;
          A_im[i * M + j] -= fr * ai + fi * ar;
        }
        x_re[i] -= fr * x_re[k] - fi * x_im[k];
        x_im[i] -= fr * x_im[k] + fi * x_re[k];
      }
    }
    for (let i = M - 1; i >= 0; i--) {
      let sr = x_re[i], si = x_im[i];
      for (let j = i + 1; j < M; j++) {
        const ar = A_re[i * M + j], ai = A_im[i * M + j];
        sr -= ar * x_re[j] - ai * x_im[j];
        si -= ar * x_im[j] + ai * x_re[j];
      }
      const dr = A_re[i * M + i], di = A_im[i * M + i], d2 = dr * dr + di * di;
      x_re[i] = (sr * dr + si * di) / d2;
      x_im[i] = (si * dr - sr * di) / d2;
    }
    return {re: x_re, im: x_im};
  }
  // AC PDN target impedance analysis Z(f) across VRM, decoupling caps, inter-plane C and series parts:
  // readAC() takes all it needs of the board, sweepAC() adds the solved DC path of the rail.
  const analyzeAC = (doc, defs, netSetup, setup = {}, opts = {}) => sweepAC(readAC(doc, defs, netSetup, setup, opts), opts.dcResistance ?? 0);
  function readAC(doc, defs, netSetup, setup = {}, opts = {}) {
    if (doc?.kind !== "pcb") fail("Choose a PCB layout for the AC PDN analysis.");
    const S = normalize(setup), N = normalizeNet(netSetup);
    const cfg = {...AC_DEFAULTS, ...(N.ac || {}), ...(opts.ac || {})};
    const variantState = resolveVariants(doc, opts), fitOpts = {...opts, defs, variantState};
    const stopNets = opts.stopNets instanceof Set ? opts.stopNets : new Set(S.nets.filter(x => x.enabled && x.net && x.net !== N.net).map(x => x.net));
    const disc = discoverSeries(doc, defs, N, stopNets, fitOpts);
    const supplyNets = new Set(disc.nets), retNet = N.returnNet || "";
    // Stackup distance from Top to nearest inner plane for mounting via loop ESL.
    const layers = copperStack(doc, defs);
    const hPlane = layers.length >= 2 ? Math.abs(layers[1].zMid - layers[0].zMid) : .2;
    // Collect fitted decoupling capacitors bridging any rail net in supplyNets and retNet.
    const decaps = [];
    for (const i of doc.items || []) {
      if (i.kind !== "part" || !i.pinNets || !/^CP?\d/i.test(i.ref || "")) continue;
      const fit = partVariantState(i, defs?.get?.(i.def), fitOpts);
      if (!fit.fitted) continue;
      const pNets = [...new Set(Object.values(i.pinNets).filter(Boolean))];
      const supNet = pNets.find(n => supplyNets.has(n));
      const hasRet = retNet ? pNets.includes(retNet) : pNets.some(isGround);
      if (!supNet || !hasRet) continue;
      const cVal = capValue(i, fit.def, fit);
      if (!(cVal > 0)) continue;
      const {esr, esl, lMount} = capParasitics(i, fit.def, cVal, hPlane, fit);
      const lTot = esl + lMount;
      const fResHz = 1 / (2 * Math.PI * Math.sqrt(lTot * cVal));
      decaps.push({ref: i.ref || i.id, value: fit.value || "", net: supNet, c: cVal, esr, esl, lMount, lTotal: lTot, fResHz: Math.round(fResHz)});
    }
    decaps.sort((a, b) => a.fResHz - b.fResHz);
    const plane = planeCapacitance(doc, defs, supplyNets, retNet);
    const loads = opts.loads || N.loads, byRef = opts._partMap || buildPartMap(doc);
    // Target impedance Z_target = (V * ripple%) / I_transient.
    const totalI = loads.reduce((s, l) => s + loadCurrent(doc, l, supplyNets, byRef), 0);
    const iTrans = cfg.maxTransientA ?? Math.max(.5 * totalI, .1);
    const zTarget = cfg.targetOhm ?? (Math.abs(N.voltage || 3.3) * (cfg.ripplePct / 100) / Math.max(iTrans, 1e-4));
    // Nodes: one per sub-net in disc.nets (node 0 = rootNet with VRM; probe at load's sub-net).
    const nodeOf = new Map(disc.nets.map((n, k) => [n, k]));
    const M = disc.nets.length;
    // Determine probe node: prefer last downstream load sub-net if loads sit past a series bead/inductor.
    let probeNode = 0;
    for (const ld of loads) {
      const part = byRef.get(ld.ref);
      const mp = part ? matchedLoadPins(doc, ld.ref, ld.pins, supplyNets, byRef) : null;
      const candidateNets = mp?.pins?.length ? mp.pins.map(p => part.pinNets[p]) : Object.values(part?.pinNets || {});
      for (const ln of candidateNets) {
        if (ln != null && nodeOf.has(ln) && nodeOf.get(ln) > probeNode) probeNode = nodeOf.get(ln);
      }
    }
    return {N, cfg, disc, retNet, decaps, plane, totalI, iTrans, zTarget, nodeOf, M, probeNode};
  }
  function sweepAC({N, cfg, disc, retNet, decaps, plane, iTrans, zTarget, nodeOf, M, probeNode}, dcPathR) {
    const fMin = Math.max(10, cfg.fMin), fMax = Math.max(fMin * 10, cfg.fMax), pts = Math.max(20, Math.min(400, cfg.points));
    const freqs = [], zMag = [], zPhase = [];
    const logMin = Math.log10(fMin), logMax = Math.log10(fMax);
    const addY = (re, im, a, b, yr, yi) => {
      if (a === b) { re[a * M + a] += yr; im[a * M + a] += yi; return; }
      re[a * M + a] += yr; im[a * M + a] += yi;
      re[b * M + b] += yr; im[b * M + b] += yi;
      re[a * M + b] -= yr; im[a * M + b] -= yi;
      re[b * M + a] -= yr; im[b * M + a] -= yi;
    };
    const invZ = (zr, zi) => { const d = zr * zr + zi * zi || 1e-30; return [zr / d, -zi / d]; };
    for (let k = 0; k < pts; k++) {
      const f = Math.pow(10, logMin + (logMax - logMin) * k / (pts - 1));
      const w = 2 * Math.PI * f;
      const Yre = new Float64Array(M * M), Yim = new Float64Array(M * M);
      // VRM admittance to ground at node 0: R_vrm + R_dc + jω L_vrm.
      const [yvR, yvI] = invZ(cfg.vrmR + dcPathR, w * cfg.vrmL);
      addY(Yre, Yim, 0, 0, yvR, yvI);
      // Decoupling capacitors: each at its sub-net node.
      for (const cap of decaps) {
        const ni = nodeOf.get(cap.net) ?? 0;
        const zr = cap.esr, zi = w * cap.lTotal - 1 / (w * cap.c);
        const [yr, yi] = invZ(zr, zi);
        addY(Yre, Yim, ni, ni, yr, yi);
      }
      // Inter-plane cavity capacitance (with dielectric loss + ~0.15 nH plane spreading inductance).
      if (plane.cF > 0) {
        const zr = plane.tanD / (w * plane.cF) + .002, zi = w * 1.5e-10 - 1 / (w * plane.cF);
        const [yr, yi] = invZ(zr, zi);
        addY(Yre, Yim, probeNode, probeNode, yr, yi);
      }
      // Series passive parts bridging sub-nets: Z_s = R_dc + jω L_s.
      for (const sp of disc.parts) {
        const a = nodeOf.get(sp.netA), b = nodeOf.get(sp.netB);
        if (a == null || b == null || a === b) continue;
        const [yr, yi] = invZ(Math.max(sp.r, 1e-4), w * (sp.l || 1e-9));
        addY(Yre, Yim, a, b, yr, yi);
      }
      const bre = new Float64Array(M), bim = new Float64Array(M);
      bre[probeNode] = 1;
      const sol = M === 1 ? (() => { const d = Yre[0] * Yre[0] + Yim[0] * Yim[0] || 1e-30; return {re: [Yre[0] / d], im: [-Yim[0] / d]}; })() : solveComplex(M, Yre, Yim, bre, bim);
      const zr = sol ? sol.re[probeNode] : NaN, zi = sol ? sol.im[probeNode] : NaN;
      freqs.push(f);
      zMag.push(Math.hypot(zr, zi));
      zPhase.push(Math.atan2(zi, zr) * 180 / Math.PI);
    }
    // Detect anti-resonance peaks and check compliance up to fMaxCheck.
    const peaks = [];
    let worst = null;
    for (let k = 0; k < pts; k++) {
      if (freqs[k] <= cfg.fMaxCheck * 1.001) {
        if (!worst || zMag[k] > worst.zOhm) worst = {freqHz: freqs[k], zOhm: zMag[k], overTarget: zMag[k] > zTarget};
      }
      if (k > 0 && k < pts - 1 && zMag[k] > zMag[k - 1] && zMag[k] > zMag[k + 1] && zMag[k] > zTarget * .5) {
        peaks.push({freqHz: Math.round(freqs[k]), zOhm: r6(zMag[k]), ratio: r2(zMag[k] / zTarget), overTarget: zMag[k] > zTarget});
      }
    }
    peaks.sort((a, b) => b.zOhm - a.zOhm);
    const pass = !worst || !worst.overTarget;
    return {net: N.net, probeNet: disc.nets[probeNode], returnNet: retNet || null, zTarget: r6(zTarget), iTransient: r4(iTrans),
      ripplePct: cfg.ripplePct, fMin, fMax, fMaxCheck: cfg.fMaxCheck, freqs, zMag, zPhase, decaps, plane, series: disc.parts.map(s => ({ref: s.ref, r: s.r, l: s.l, netA: s.netA, netB: s.netB})),
      peaks: peaks.slice(0, 8), worst: worst ? {freqHz: Math.round(worst.freqHz), zOhm: r6(worst.zOhm), overTarget: worst.overTarget} : null, pass};
  }

  // The AC part of a rail. The board is read here, before the solve; the function returned takes the solved supply.
  // A failure is a note on the rail, and the DC result stands.
  function planAC(doc, defs, N, setup, opts) {
    const guarded = (notes, f) => { try { return f(); } catch (e) { notes.push("AC analysis not completed: " + e.message); return null; } };
    const late = [], input = guarded(late, () => readAC(doc, defs, N, setup, opts));
    return supply => {
      supply.meta.notes.push(...late);
      return input && guarded(supply.meta.notes, () => sweepAC(input, supply.power > 0 && input.totalI > 0 ? supply.power / Math.max(1e-6, input.totalI * input.totalI) : 0));
    };
  }

  // ---------------------------------------------------------------- runs (WaffleJobs)
  // A plan holds every job and all else a run needs of the board, which may be edited while a worker solves. The
  // same plan can be solved again with another temperature field, so each solve gets its own notes.
  // again: the next solve has the same copper, so the solver keeps this one's mesh for it.
  const solvePlanned = (j, tempField, again) => CS.step("pdn.solve", {...j, ...(tempField ? {tempField} : {}), ...(again ? {again} : {}), meta: {...j.meta, notes: [...j.meta.notes]}});
  // Progress of a run by itself: its solves, counted. A larger run passes its own tell(label).
  const counted = total => { let done = 0; return label => ({progress: {label, done: done++, total}}); };
  const cutNote = (rails, net) => rails.map(n => n.net).join(", ") + ": part of the return current has no copper path on " + net + " to its supply and is not counted.";
  const returnNote = (net, message) => "Return net " + net + " not analysed: " + message;

  // One rail: its supply net, its return net and the AC impedance.
  function planRail(doc, defs, netSetup, setup = {}, opts = {}) {
    const runOpts = {...opts, variantState: resolveVariants(doc, opts), _partMap: opts._partMap || buildPartMap(doc)}, N = normalizeNet(netSetup);
    const supply = decorate(job(doc, defs, N, setup, "supply", runOpts));
    let ret = null;
    if (N.returnNet) {
      try { ret = decorate(job(doc, defs, N, setup, "return", runOpts)); }
      catch (e) { supply.meta.notes.push(returnNote(N.returnNet, e.message)); }
    }
    return {N, setup, supply, ret, solves: ret ? 2 : 1, ac: opts.includeAC ? planAC(doc, defs, N, setup, runOpts) : null};
  }
  function* solveRail(plan, {tempField, tell = counted(plan.solves)} = {}) {
    const {N, setup} = plan;
    yield tell(N.net);
    const supply = yield* solvePlanned(plan.supply, tempField);
    let ret = null;
    if (plan.ret) {
      yield tell(N.returnNet);
      try { ret = yield* solvePlanned(plan.ret, tempField); }
      catch (e) { supply.meta.notes.push(returnNote(N.returnNet, e.message)); }
    }
    const ac = plan.ac ? plan.ac(supply) : null;
    return {supply, ret, ac, report: report(N, setup, supply, ret, {ac}), sjPads: plan.supply.pads, rjPads: plan.ret?.pads || null};
  }

  // The loads of a rail with the regulators it feeds: drawn is regulator -> its input currents, one for each rail fed.
  function withRegulators(doc, n, drawn, supplyNets, byRef) {
    let loads = n.loads.map(l => ({...l}));
    const texts = [], amps = list => list.reduce((s, l) => s + loadCurrent(doc, l, supplyNets, byRef), 0);
    for (const [ref, derived] of drawn) {
      // A regulator listed as a load too is one part that draws one current: the larger of the two. What the list has
      // above the current worked out stays with the listed loads.
      const listed = loads.filter(l => l.ref === ref), own = amps(listed), fed = amps(derived);
      loads = loads.filter(l => l.ref !== ref);
      if (own > fed) loads.push(...listed.map(l => ({...l, current: l.current * (own - fed) / own})));
      else if (listed.length && listed.every(l => l.pins.length)) for (const l of derived) l.pins = matchedLoadPins(doc, ref, [...new Set(listed.flatMap(x => x.pins))], supplyNets, byRef).pins;
      if (own > 0) texts.push(ref + " is listed as a load of " + n.net + " and feeds " + derived.map(l => l.derivedFrom).join(", ") + ": it is counted once, at the larger current (" + r4(own) + " A listed, " + r4(fed) + " A worked out).");
      loads.push(...derived);
    }
    return {loads, texts};
  }
  // What to say of nets with more than one setup: [{rails, text}].
  function linkNotes(enabled, parentOf) {
    const out = [];
    for (const n of enabled) {
      const same = enabled.filter(x => x.net === n.net), up = parentOf.get(n.id);
      if (up && n.upstream.assumed) out.push({rails: [n], text: "No upstream net is chosen for " + n.net + ". Its source " + n.upstream.ref + " also has a pin on " + up.net + ", so " + n.upstream.ref + " is assumed to make " + n.net + " from " + up.net + ", and its input current is counted in " + up.net + "."});
      if (same.length > 1 && same[0] === n) out.push({rails: same, text: n.net + " has more than one setup: their currents are added in the copper they share, and each drop in " + n.net + " counts the loads of its own setup."});
      if (up && enabled.some(x => x.net === up.net && x !== up)) out.push({rails: [n, up], text: n.net + " is fed by " + up.net + ", which has more than one setup: its input current is counted in the first, with source " + up.source.ref + "."});
    }
    return out;
  }

  // Prepare multi-stage system jobs (upstream current propagation, supply jobs, shared-return jobs).
  // onFail(rail, error): a rail that cannot be solved is left out and the rest planned without it, so that it adds no
  // current to the rail that feeds it or to a shared return either (null when none is left). Without onFail the
  // plan fails.
  // opts.currents: the plan is for the current in the copper (currentsOf), so each return net also has its flows.
  function prepareSystem(doc, defs, setup, opts = {}) {
    const rawSetup = normalize(setup), byRef = opts._partMap || buildPartMap(doc);
    const variantState = resolveVariants(doc, opts), runOpts = {...opts, variantState, _partMap: byRef};
    const enabled = (opts.autoUpstream ? detectTree(doc, defs, rawSetup, runOpts) : rawSetup.nets).filter(n => n.enabled && n.net);
    if (!enabled.length && opts.onFail) return null;
    if (!enabled.length) fail("No enabled power rails in PDN setup.");
    const stopNets = opts.stopNets || new Set(enabled.map(n => n.net));
    // All by id: a net may have more than one setup.
    const childrenOf = new Map(enabled.map(n => [n.id, []])), parentOf = new Map();
    for (const n of enabled) {
      const up = n.upstream?.net && n.upstream.net !== n.net && feeder(enabled, n.upstream.net);
      if (up) { parentOf.set(n.id, up); childrenOf.get(up.id).push(n); }
    }
    const order = [], visiting = new Set(), visited = new Set();
    const visit = n => {
      if (visited.has(n.id) || visiting.has(n.id)) return;
      visiting.add(n.id);
      for (const ch of childrenOf.get(n.id)) visit(ch);
      visiting.delete(n.id); visited.add(n.id);
      order.push(n);
    };
    for (const n of enabled) visit(n);
    const effectiveLoads = new Map(), stageInfo = new Map(), discByRail = new Map(), remarks = [];
    for (const n of order) {
      const railStop = new Set(stopNets);
      railStop.delete(n.net);
      const disc = discoverSeries(doc, defs, n, railStop, runOpts);
      discByRail.set(n.id, disc);
      const supplyNets = new Set(disc.nets);
      const drawn = new Map(); // regulator -> its input currents, one for each rail it feeds
      for (const ch of childrenOf.get(n.id)) {
        const chInfo = stageInfo.get(ch.id);
        const iOut = chInfo?.totalCurrent || 0;
        if (!(iOut > 0)) continue;
        const up = ch.upstream;
        const iIn = up.topology === "ldo"
          ? iOut + (up.iq || 0)
          : (Math.abs(ch.voltage) * iOut) / (Math.max(.05, up.efficiency || .88) * Math.max(.1, Math.abs(n.voltage || 5)));
        const regRef = up.ref || ch.source.ref;
        if (regRef) {
          // Its own load, in total and not per pin.
          drawn.set(regRef, [...drawn.get(regRef) || [], {ref: regRef, pins: [], current: r6(iIn), mode: "total", derivedFrom: ch.net, rail: ch.id}]);
        }
        chInfo.inputCurrent = r6(iIn);
        chInfo.regReturnCurrent = r6(iOut - iIn); // KCL at regulator GND pin
      }
      const {loads: baseLoads, texts} = withRegulators(doc, n, drawn, supplyNets, byRef);
      remarks.push(...texts.map(text => ({rails: [n], text})));
      const totalI = baseLoads.reduce((s, l) => s + loadCurrent(doc, l, supplyNets, byRef), 0);
      effectiveLoads.set(n.id, baseLoads);
      stageInfo.set(n.id, {net: n.net, voltage: n.voltage, upstream: n.upstream?.net || null, regulator: n.upstream?.ref || null, topology: n.upstream?.topology || null, efficiency: n.upstream?.efficiency || null, totalCurrent: r6(totalI), inputCurrent: null, regReturnCurrent: 0});
    }
    const railsOrder = [...order].reverse();
    const supplyJobs = new Map();
    for (const n of railsOrder) {
      const loads = effectiveLoads.get(n.id), disc = discByRail.get(n.id);
      let sj;
      try {
        sj = decorate(job(doc, defs, n, rawSetup, "supply", {...runOpts, stopNets, loads}));
        if (opts.onFail && !sj.terms.some(t => t.kind === "source")) fail("No source pin carries copper of this net."); // as the solver would, but later
      } catch (e) {
        if (!opts.onFail) throw e;
        opts.onFail(n, e);
        return prepareSystem(doc, defs, {...rawSetup, nets: rawSetup.nets.filter(x => x.id !== n.id)}, {...opts, stopNets});
      }
      supplyJobs.set(n.id, {setup: n, job: sj, loads, disc, ac: opts.includeAC ? planAC(doc, defs, n, rawSetup, {...runOpts, stopNets, loads}) : null});
    }
    remarks.push(...linkNotes(enabled, parentOf));
    for (const {rails, text} of remarks) for (const n of rails) supplyJobs.get(n.id).job.meta.notes.push(text);
    const byRet = new Map();
    for (const n of railsOrder) {
      if (!n.returnNet) continue;
      if (!byRet.has(n.returnNet)) byRet.set(n.returnNet, []);
      byRet.get(n.returnNet).push(n);
    }
    const returnJobs = [], notes = remarks.map(r => r.text);
    for (const [rNet, list] of byRet) {
      const entry = n => ({
        setup: n,
        loads: effectiveLoads.get(n.id),
        supplyNets: new Set(discByRail.get(n.id).nets),
        isRoot: !list.includes(parentOf.get(n.id)),
        regReturnCurrent: stageInfo.get(n.id).regReturnCurrent
      });
      try {
        let rj;
        if (list.length === 1) {
          const n = list[0];
          rj = decorate(job(doc, defs, n, rawSetup, "return", {...runOpts, stopNets, loads: effectiveLoads.get(n.id)}));
        } else {
          rj = decorate(jobSharedReturn(doc, defs, rNet, list.map(entry), rawSetup, {...runOpts, stopNets}));
        }
        const flowCtx = {doc, defs, rawSetup, runOpts, stopNets, parentOf, effectiveLoads, stageInfo, discByRail, notes};
        const flows = planFlows(rNet, list, rj, entry, flowCtx);
        const railFlows = opts.byRail ? planRailReturns(rNet, list, rj, flows, flowCtx) : null;
        returnJobs.push({rNet, rails: list, job: rj, error: null, flows, ...(railFlows ? {railFlows} : {})});
      } catch (e) {
        returnJobs.push({rNet, rails: list, job: null, error: e.message});
      }
    }
    if (opts.currents) for (const {setup: n, disc} of supplyJobs.values()) for (const {rNet} of returnJobs) if (disc.nets.length > 1 && disc.nets.includes(rNet)) {
      notes.push(rNet + " is a supply of " + n.net + " through series parts and a return net too: the two currents in it are not added.");
    }
    if (opts.currents) {
      const carried = new Map();
      for (const {setup: n, job: j} of supplyJobs.values()) for (const net of j.meta.nets) {
        const first = carried.get(net);
        if (!first) carried.set(net, {n, key: copperKey(j)});
        else if (first.key !== copperKey(j)) notes.push(net + " is reached by " + first.n.net + " and by " + n.net + " through different series parts: the two currents in it are not added.");
      }
    }
    return {rawSetup, railsOrder, stageInfo, supplyJobs, returnJobs, notes, solves: supplyJobs.size + returnJobs.reduce((s, r) => s + (r.flows?.length || 0), 0)};
  }

  // The solves whose signed sum is the current in a return net with all rails on: one for each supply, with the
  // return of all that it feeds. [{rails, job, sign}]. One supply is the return job as it is.
  function planFlows(rNet, list, whole, entry, {doc, defs, rawSetup, runOpts, stopNets, parentOf, effectiveLoads, stageInfo, notes}) {
    const bySupply = new Map(), sign = n => n.voltage < 0 ? -1 : 1, onNet = ref => whole.terms.some(t => t.kind === "source" && t.ref === ref);
    for (const n of list) {
      let root = n;
      const seen = new Set();
      while (!entry(root).isRoot && !seen.has(root)) { seen.add(root); root = parentOf.get(root.id); }
      const ref = root.source.ref;
      if (!bySupply.has(ref)) bySupply.set(ref, {root, rails: []});
      bySupply.get(ref).rails.push(n);
    }
    const supplies = [...bySupply.values()], others = supplies.filter(s => onNet(s.root.source.ref));
    return supplies.map(({root, rails}) => {
      const mixed = rails.some(n => sign(n) !== sign(rails[0])), own = onNet(root.source.ref);
      if (supplies.length === 1 && !mixed) return {rails, job: whole, sign: sign(rails[0])};
      const entries = rails.map(entry);
      if (mixed) for (const e of entries) {
        const st = stageInfo.get(e.setup.id), up = parentOf.get(e.setup.id);
        e.sign = sign(e.setup);
        if (up) e.regReturnCurrent = r6(e.sign * (st.totalCurrent || 0) - sign(up) * (st.inputCurrent || 0));
      }
      // Nothing says which supply takes a return whose own supply has no pin on the net.
      let assumedNote = null;
      if (!own) {
        const to = [...new Set(others.map(s => s.root.source.ref))].sort(natural).join(", ");
        entries.push(...others.map(s => ({setup: s.root, loads: [], isRoot: true})));
        assumedNote = rails.map(n => n.net).join(", ") + ": " + root.source.ref + " has no pin on " + rNet + ", so the return current is assumed to go to " + to + ".";
        notes.push(assumedNote);
      }
      const job1 = own && rails.length === 1 ? job(doc, defs, rails[0], rawSetup, "return", {...runOpts, stopNets, loads: effectiveLoads.get(rails[0].id)})
        : jobSharedReturn(doc, defs, rNet, entries, rawSetup, {...runOpts, stopNets});
      if (assumedNote) job1.meta.notes.push(assumedNote);
      return {rails, job: decorate(job1), sign: mixed ? 1 : sign(rails[0])};
    });
  }

  // Per-rail basis return flows for a shared return net whose signed sum identically equals the
  // all-rails-on shared return (no double-counting in regulator cascades). Each basis flow models
  // one rail's own non-derived loads plus the KCL return of any ancestor regulators feeding it up
  // to the root supply on rNet (and, for a derived load whose child returns on another net, that
  // derived load alone). Because sum_k (sign_k * basis_k) == all-on, taking max(posSum, negSum)
  // across basis flows gives the exact maximum magnitude over all 2^N rail on/off combinations.
  function planRailReturns(rNet, list, whole, flows, {doc, defs, rawSetup, runOpts, stopNets, parentOf, effectiveLoads, stageInfo, discByRail}) {
    const sign = n => n.voltage < 0 ? -1 : 1;
    const onNet = ref => whole.terms.some(t => t.kind === "source" && t.ref === ref);
    const inList = new Set(list.map(n => n.id));
    const rootOf = n => {
      let cur = n;
      const seen = new Set();
      while (inList.has(parentOf.get(cur.id)?.id) && !seen.has(cur)) { seen.add(cur); cur = parentOf.get(cur.id); }
      return cur;
    };
    const allRoots = [...new Map(list.map(n => { const r = rootOf(n); return [r.source.ref, r]; })).values()];
    const others = allRoots.filter(r => onNet(r.source.ref));
    const out = [];
    for (const f of flows) {
      const root = rootOf(f.rails[0]), own = onNet(root.source.ref);
      const externalDerived = f.rails.flatMap(n => (effectiveLoads.get(n.id) || []).filter(l => l.derivedFrom && !inList.has(l.rail)).map(l => ({parent: n, load: l})));
      if (f.rails.length === 1 && !externalDerived.length) {
        out.push({rail: f.rails[0], rails: f.rails, job: f.job, sign: f.sign});
        continue;
      }
      const group = [];
      const addBasis = (n, loads, labelRails) => {
        const supplyNets = new Set(discByRail.get(n.id).nets);
        const ownI = loads.reduce((s, l) => s + loadCurrent(doc, l, supplyNets, runOpts._partMap), 0);
        if (!(ownI > 0)) return;
        const chain = [n], seen = new Set([n]);
        while (inList.has(parentOf.get(chain.at(-1).id)?.id)) {
          const p = parentOf.get(chain.at(-1).id);
          if (seen.has(p)) break;
          seen.add(p); chain.push(p);
        }
        const r = chain.at(-1);
        if (chain.length === 1) {
          if (own) {
            const j = decorate(job(doc, defs, n, rawSetup, "return", {...runOpts, stopNets, loads}));
            group.push({rail: labelRails[0], rails: labelRails, job: j, sign: sign(n)});
          } else {
            const entries = [{setup: n, loads, supplyNets, isRoot: true, sign: sign(n)}, ...others.map(o => ({setup: o, loads: [], isRoot: true}))];
            const j = decorate(jobSharedReturn(doc, defs, rNet, entries, rawSetup, {...runOpts, stopNets}));
            group.push({rail: labelRails[0], rails: labelRails, job: j, sign: 1});
          }
          return;
        }
        const entries = [];
        let iOut = ownI;
        for (let idx = 0; idx < chain.length - 1; idx++) {
          const c = chain[idx], p = chain[idx + 1], st = stageInfo.get(c.id);
          const iIn = st?.totalCurrent > 0 && st.inputCurrent > 0 ? st.inputCurrent * (iOut / st.totalCurrent) : 0;
          const regReturnCurrent = r6(sign(c) * iOut - sign(p) * iIn);
          entries.push({setup: c, loads: idx === 0 ? loads : [], supplyNets: new Set(discByRail.get(c.id).nets), isRoot: false, sign: sign(c), regReturnCurrent});
          iOut = iIn;
        }
        if (own) entries.push({setup: r, loads: [], isRoot: true, sign: sign(r)});
        else entries.push(...others.map(o => ({setup: o, loads: [], isRoot: true})));
        const j = decorate(jobSharedReturn(doc, defs, rNet, entries, rawSetup, {...runOpts, stopNets}));
        group.push({rail: labelRails[0], rails: labelRails, job: j, sign: 1});
      };
      for (const n of f.rails) addBasis(n, (effectiveLoads.get(n.id) || []).filter(l => !l.derivedFrom), [n]);
      for (const {parent, load} of externalDerived) addBasis(parent, [load], [{id: load.rail, net: load.derivedFrom}]);
      if (group.length === 1) out.push({rail: group[0].rail, rails: group[0].rails, job: f.job, sign: f.sign});
      else if (group.length > 1) out.push(...group);
      else out.push({rail: f.rails[0], rails: f.rails, job: f.job, sign: f.sign});
    }
    return out;
  }

  function trackSharedViolation(seen, rep, v) {
    if (!rep?.sharedGround || v?.net !== rep.returnNet || (v.kind !== "pdn-via" && v.kind !== "pdn-density")) return false;
    const vk = v.kind + "|" + v.net + "|" + (v.id || v.title + "|" + (v.at ? v.at.join(",") : ""));
    if (seen.has(vk)) return true;
    seen.add(vk);
    return false;
  }

  // Solves with the same key are of the same copper and series parts, so their currents can be added.
  const copperKey = job => [...job.meta.nets || [job.meta.net], ...(job.series || []).map(s => [s.ref, s.padA, s.padB, s.r].join("\u0002"))].join("\u0001");
  // The current in the copper with all rails of a plan on, for every reader of it: the PDN analyser, the current
  // capacity check and the temperature maps. The copper is a linear network, so the current and potential in a shared
  // return net are the signed sum of a solve for each supply, in which its return goes to that supply alone.
  // jobs: the solves needed. add(job, result, notes) gives a net's field once its last solve is in, else null; the result
  // null says that the job failed, for the reason given, and its net has no field. The field of a single solve is its result;
  // of more, the superposed field (u, J, chain, pads, series, exact copper power, bounds and stats).
  // left: the return nets whose current is not in any field, [{net, reason}], from the plan and from the solves.
  function currentsOf(plan, opts = {}) {
    const nets = new Map(), of = new Map(), left = (plan?.returnJobs || []).filter(r => r.error).map(r => ({net: r.rNet, reason: r.error}));
    const join = (job, sign, rails) => {
      const key = copperKey(job), net = nets.get(key) || {open: 0, sum: null, lost: false, parts: opts.byRail ? [] : null};
      net.open++; nets.set(key, net); of.set(job, {net, sign, rails});
    };
    for (const s of plan?.supplyJobs.values() || []) join(s.job, s.setup.voltage < 0 ? -1 : 1, [s.setup]);
    for (const r of plan?.returnJobs || []) for (const f of (opts.byRail && r.railFlows) || r.flows || []) join(f.job, f.sign, f.rails);
    const add = (job, res, notes, reason) => {
      const {net, sign, rails} = of.get(job), single = !net.sum && net.open === 1;
      net.open--;
      if (!res && !net.lost) { net.lost = true; if (job.meta.which === "return") left.push({net: job.meta.net, reason}); }
      if (net.lost) { net.sum = null; if (net.parts) net.parts.length = 0; return null; }
      if (job.meta.which === "return" && res.unreached.length) notes?.push(cutNote(rails, job.meta.net));
      if (net.parts) net.parts.push({res, sign, rails});
      if (single) return res;
      net.sum = addSolve(net.sum, res, sign, job);
      return net.open ? null : finishSum(net.sum);
    };
    const takeParts = job => {
      const net = of.get(job)?.net;
      if (!net || net.open || net.lost || !(net.parts?.length > 1)) return null;
      const parts = net.parts;
      net.parts = null;
      return parts;
    };
    return {jobs: [...of.keys()], add, takeParts, left, notes: plan?.notes || []};
  }
  // Copper that a solve's supply does not reach has no potential in it (NaN) and none of its current.
  function plus(a, b, sign) { for (let k = 0; k < a.length; k++) { const v = b[k]; if (v === v) a[k] = a[k] === a[k] ? a[k] + sign * v : sign * v; } }
  function addSolve(sum, res, sign, job) {
    const nan = n => new Float32Array(n).fill(NaN), {chain} = res, meta = res.meta || job?.meta;
    if (!sum) {
      const st = res.stats;
      sum = {ok: true, pitch: res.pitch, meta, notes: [], unreached: [],
        series: (res.series || []).map(s => ({...s, current: 0})),
        layers: res.layers.map(l => ({key: l.key, ...(l.net ? {net: l.net} : {}), ...(l.cuLayer != null ? {cuLayer: l.cuLayer} : {}),
          grid: l.grid && {...l.grid, u: nan(l.grid.u.length), j: null, jx: new Float32Array(l.grid.jx.length), jy: new Float32Array(l.grid.jy.length)},
          jMax: 0, jMaxAt: null, uMin: Infinity, uMax: -Infinity})),
        chain: {n: chain.n, layer: chain.layer, track: chain.track, geo: chain.geo, i: nan(chain.n), ua: nan(chain.n), ub: nan(chain.n), j: nan(chain.n)},
        pads: res.pads.map(p => ({u: p.u.map(() => NaN), i: 0, sections: p.sections.map(s => ({from: s.from, to: s.to, i: NaN, ohms: 0}))})),
        stats: st ? {...st, iterations: 0, residual: 0, ms: {mesh: 0, factor: 0, solve: 0, post: 0, total: 0}} : null,
        _padQ: new Float64Array(res.pads.length), _chainArea: new Float64Array(chain.n)};
    }
    if (res.notes?.length) for (const note of res.notes) if (!sum.notes.includes(note)) sum.notes.push(note);
    if (sum.stats && res.stats) {
      sum.stats.iterations += res.stats.iterations || 0;
      if ((res.stats.residual || 0) > sum.stats.residual) sum.stats.residual = res.stats.residual;
      for (const k of ["mesh", "factor", "solve", "post", "total"]) sum.stats.ms[k] += res.stats.ms?.[k] || 0;
    }
    sum.layers.forEach(({grid}, l) => {
      if (grid) { plus(grid.u, res.layers[l].grid.u, sign); plus(grid.jx, res.layers[l].grid.jx, sign); plus(grid.jy, res.layers[l].grid.jy, sign); }
    });
    for (const k of ["i", "ua", "ub"]) plus(sum.chain[k], chain[k], sign);
    if (chain.j) for (let k = 0; k < chain.n; k++) if (!sum._chainArea[k] && chain.j[k] > 0 && chain.i[k]) sum._chainArea[k] = Math.abs(chain.i[k]) / chain.j[k];
    sum.series.forEach((s, k) => { s.current += sign * (res.series[k].current || 0); });
    sum.pads.forEach((p, k) => {
      const from = res.pads[k];
      plus(p.u, from.u, sign);
      p.sections.forEach((s, q) => { const {i, power} = from.sections[q]; if (i) s.ohms ||= power / (i * i); if (i === i) s.i = (s.i === s.i ? s.i : 0) + sign * i; });
    });
    // Record net injected terminal currents (L·u_g) per pad for exact superposed power u^T·L·u in finishSum.
    if (res.terms && meta?.terms && meta?.padOfTerm) {
      for (let k = 0; k < res.terms.length; k++) {
        const tr = res.terms[k], t = meta.terms[k], pk = meta.padOfTerm[k];
        if (!tr.reached || pk < 0 || tr.onSource) continue;
        sum._padQ[pk] += sign * (t.kind === "source" ? -tr.i : tr.i);
      }
    }
    return sum;
  }
  function finishSum(sum) {
    for (const lay of sum.layers) {
      const g = lay.grid;
      if (!g) continue;
      const j = g.j = new Float32Array(g.jx.length);
      for (let c = 0; c < j.length; c++) {
        const u = g.u[c];
        if (!(u === u)) continue;
        const jj = Math.hypot(g.jx[c], g.jy[c]);
        j[c] = jj;
        if (u < lay.uMin) lay.uMin = u;
        if (u > lay.uMax) lay.uMax = u;
        if (jj > lay.jMax) { lay.jMax = jj; lay.jMaxAt = [g.x0 + ((c % g.nx) + .5) * g.h, g.y0 + (Math.floor(c / g.nx) + .5) * g.h]; }
      }
    }
    const ch = sum.chain, tw = sum.meta?.trackWidths, lt = sum.meta?.layerThickness;
    for (let k = 0; k < ch.n; k++) {
      const cur = ch.i[k];
      if (!(cur === cur)) continue;
      const area = (tw?.[ch.track[k]] || 0) * (lt?.[ch.layer[k]] || 0) || sum._chainArea[k];
      const jk = cur === 0 ? 0 : area > 0 ? Math.abs(cur) / area : NaN;
      ch.j[k] = jk;
      const lay = sum.layers[ch.layer[k]];
      for (const u of [ch.ua[k], ch.ub[k]]) if (u === u) { if (u < lay.uMin) lay.uMin = u; if (u > lay.uMax) lay.uMax = u; }
      if (jk > lay.jMax) { lay.jMax = jk; lay.jMaxAt = [(ch.geo[4 * k] + ch.geo[4 * k + 2]) / 2, (ch.geo[4 * k + 1] + ch.geo[4 * k + 3]) / 2]; }
    }
    let seriesPower = 0;
    for (const s of sum.series) { s.drop = Math.abs(s.current) * s.r; s.power = s.current * s.current * s.r; seriesPower += s.power; }
    for (const p of sum.pads) {
      for (const s of p.sections) { s.power = s.i === s.i ? s.i * s.i * s.ohms : 0; if (Math.abs(s.i) > Math.abs(p.i)) p.i = s.i; }
    }
    let totalP = 0, jMaxAll = 0, uMin = Infinity, uMax = -Infinity;
    for (let pk = 0; pk < sum.pads.length; pk++) {
      const q = sum._padQ[pk], u = sum.pads[pk].u[0];
      if (q && u === u) totalP += u * q;
    }
    delete sum._padQ;
    delete sum._chainArea;
    for (const lay of sum.layers) {
      if (lay.jMax > jMaxAll) jMaxAll = lay.jMax;
      if (lay.uMin < uMin) uMin = lay.uMin;
      if (lay.uMax > uMax) uMax = lay.uMax;
    }
    for (const p of sum.pads) for (const u of p.u) if (u === u) { if (u < uMin) uMin = u; if (u > uMax) uMax = u; }
    sum.seriesPower = seriesPower;
    sum.power = Math.max(0, totalP - seriesPower);
    sum.totalPower = sum.power + seriesPower;
    sum.jMax = jMaxAll;
    sum.uMin = uMin === Infinity ? 0 : uMin;
    sum.uMax = uMax === -Infinity ? 0 : uMax;
    return sum;
  }
  function combineFlows(flows, results) {
    const failed = results.find(r => !r?.res);
    if (failed) return {error: failed.error};
    if (flows.length === 1) return {res: results[0].res, flows: [{flow: flows[0], res: results[0].res}]};
    let sum = null;
    for (let k = 0; k < flows.length; k++) sum = addSolve(sum, results[k].res, flows[k].sign, flows[k].job);
    return {res: finishSum(sum), flows: flows.map((flow, k) => ({flow, res: results[k].res}))};
  }
  // Per-rail view of a superposed shared return field: voltage referenced to this rail's own root supply return pin,
  // and per-load reachability from this rail's own flow, without copying the grid arrays.
  function railReturnView(rRes, wholeJob, {flow, res: fRes}, n) {
    const fm = flow.job.meta;
    let uSum = 0, uCnt = 0;
    for (let k = 0; k < fm.terms.length; k++) {
      if (fm.terms[k].kind !== "source") continue;
      const pk = fm.padOfTerm[k], u = pk >= 0 ? rRes.pads[pk].u[0] : NaN;
      if (u === u) { uSum += u; uCnt++; }
    }
    const uRef = uCnt ? uSum / uCnt : 0, railSign = n.voltage < 0 ? -1 : 1;
    const terms = fRes.terms.map((tr, k) => {
      const pk = fm.padOfTerm[k], uTot = pk >= 0 ? rRes.pads[pk].u[0] : NaN;
      return {u: tr.reached && uTot === uTot ? railSign * (uTot - uRef) : NaN, i: tr.i, reached: tr.reached};
    });
    const notes = [...new Set([...(wholeJob?.meta?.notes || []), ...(fm.notes || [])])];
    return {...rRes, terms, meta: {...rRes.meta, shared: true, voltage: uRef, terms: fm.terms, padOfTerm: fm.padOfTerm, loadBindings: fm.loadBindings, notes}};
  }
  // The fields of a plan, solved. With drops, the rails' reports as solveSystem gives them too.
  function* solveCurrents(plan, {tempField, tell, drops}) {
    const sum = currentsOf(plan), fields = [], notes = [...sum.notes], got = new Map(), jobs = sum.jobs;
    // The solves of one net follow each other: they differ in where current enters and leaves, not in the copper.
    for (const [k, j] of jobs.entries()) {
      yield tell(j.meta.net);
      let res = null, error = null;
      try { res = yield* solvePlanned(j, tempField, k + 1 < jobs.length && copperKey(jobs[k + 1]) === copperKey(j)); }
      catch (e) { if (j.meta.which === "supply") throw e; error = e.message; } // the others' currents include this supply's
      if (drops) got.set(j, res ? {res} : {error});
      const field = sum.add(j, res, notes, error);
      if (field) fields.push(field);
    }
    let reports = [];
    if (drops) {
      const supplies = new Map([...plan.supplyJobs].map(([id, s]) => [id, got.get(s.job).res]));
      const returns = new Map(plan.returnJobs.filter(r => r.flows?.length).map(r => [r.rNet, combineFlows(r.flows, r.flows.map(f => got.get(f.job)))]));
      reports = finalizeSystem(plan, supplies, returns).rails.map(r => r.report);
    }
    return {fields, reports, notes: [...notes, ...sum.left.map(x => returnNote(x.net, x.reason))], left: sum.left};
  }

  // All rails of a plan. A supply the solver refuses ends the run: the others' currents include its own.
  function* solveSystem(plan, {tempField, tell = counted(plan.solves)} = {}) {
    const supplies = new Map(), returns = new Map(), sList = [...plan.supplyJobs];
    for (let k = 0; k < sList.length; k++) {
      const [id, s] = sList[k];
      yield tell(s.setup.net);
      supplies.set(id, yield* solvePlanned(s.job, tempField, k + 1 < sList.length && copperKey(sList[k + 1][1].job) === copperKey(s.job)));
    }
    for (const {rNet, flows} of plan.returnJobs) {
      if (!flows?.length) continue;
      const results = [];
      for (let k = 0; k < flows.length; k++) {
        yield tell(rNet);
        try { results.push({res: yield* solvePlanned(flows[k].job, tempField, k + 1 < flows.length)}); }
        catch (e) { results.push({error: e.message}); break; }
      }
      returns.set(rNet, combineFlows(flows, results));
    }
    return finalizeSystem(plan, supplies, returns);
  }
  function finalizeSystem(plan, suppliesRes, returnsRes) {
    const returns = new Map(), sharedGrounds = [];
    for (const rItem of plan.returnJobs) {
      const resEntry = returnsRes.get(rItem.rNet);
      const err = rItem.error || resEntry?.error;
      const rRes = resEntry?.res || null;
      if (err || !rRes) {
        for (const n of rItem.rails) suppliesRes.get(n.id).meta.notes.push(returnNote(rItem.rNet, err));
        continue;
      }
      const flowByRail = new Map();
      for (const entry of resEntry.flows || []) for (const n of entry.flow.rails) flowByRail.set(n.id, entry);
      returns.set(rItem.rNet, {job: rItem.job, res: rRes, flows: resEntry.flows || [], flowByRail, rails: rItem.rails.map(x => x.net)});
      const maxBounce = (rItem.flows?.length || 0) > 1
        ? Math.max(0, (rRes.uMax || 0) - (rRes.uMin || 0))
        : Math.max(0, Math.abs(rRes.uMin || 0), Math.abs(rRes.uMax || 0));
      sharedGrounds.push({net: rItem.rNet, rails: rItem.rails.map(x => x.net), shared: rItem.rails.length > 1, maxBounceV: r6(maxBounce), powerW: r6(rRes.power), jMax: r2(rRes.jMax)});
    }
    const railResults = [], allViolations = [], seenRetViol = new Set();
    let totalSupplyPower = 0, totalSeriesPower = 0;
    for (const n of plan.railsOrder) {
      const sObj = plan.supplyJobs.get(n.id), sRes = suppliesRes.get(n.id);
      const rObj = n.returnNet ? returns.get(n.returnNet) : null;
      const needView = !!rObj && (rObj.flows.length > 1 || (n.voltage < 0 && rObj.res.meta?.shared && rObj.flows[0]?.flow?.sign > 0));
      const retRes = !rObj ? null : needView ? railReturnView(rObj.res, rObj.job, rObj.flowByRail.get(n.id), n) : rObj.res;
      const ac = sObj.ac ? sObj.ac(sRes) : null;
      const rep = report(n, plan.rawSetup, sRes, retRes, {loads: sObj.loads, ac});
      totalSupplyPower += (rep.power.supply || 0);
      totalSeriesPower += (rep.power.series || 0);
      for (const v of rep.violations) {
        if (!trackSharedViolation(seenRetViol, rep, v)) allViolations.push(v);
      }
      railResults.push({id: n.id, setup: n, supply: sRes, ret: retRes, ac, report: rep, sjPads: sObj.job.pads, rjPads: rObj?.job?.pads || null});
    }
    const totalRetPower = sharedGrounds.reduce((s, g) => s + (g.powerW || 0), 0);
    return {
      rails: railResults,
      stages: plan.railsOrder.map(n => plan.stageInfo.get(n.id)),
      sharedGrounds,
      returns,
      power: {supply: r6(totalSupplyPower), series: r6(totalSeriesPower), ret: r6(totalRetPower), total: r6(totalSupplyPower + totalSeriesPower + totalRetPower)},
      violations: allViolations
    };
  }

  // The solver and the runs, for a page's workers (WaffleJobHost) and for here and now (MCP, tests).
  const J = globalThis.WaffleJobs;
  J.work({id: "pdn.solve", owner: "pdn", compute: core.compute});
  J.kind({id: "pdn.rail", owner: "pdn", name: "analysis", record: "analysis", worker, run: function* ({doc, defs, net, setup, opts}) { return yield* solveRail(planRail(doc, defs, net, setup, opts)); }});
  // Multi-stage analysis across all enabled rails of the setup: upstream currents and shared grounds.
  J.kind({id: "pdn.system", owner: "pdn", name: "analysis", record: "analysis", worker, run: function* ({doc, defs, setup, opts}) { return yield* solveSystem(prepareSystem(doc, defs, setup, opts)); }});
  const analyze = (doc, defs, net, setup, opts) => J.runNow("pdn.rail", {doc, defs, net, setup, opts});
  const analyzeSystem = (doc, defs, setup, opts) => J.runNow("pdn.system", {doc, defs, setup, opts});

  // The setups of a call, as a board saves them. unsaid(net): the voltage of a net that neither the call nor its name gives.
  function setupsOf(setups, unsaid) {
    return setups.map((s, i) => {
      const upRaw = s?.upstream === "none" ? "none"
        : s?.upstream && typeof s.upstream === "object" ? s.upstream
        : s?.upstream_net === "none" ? "none"
        : (s?.upstream_net ? {net: s.upstream_net, ref: s.upstream_ref, topology: s.upstream_topology, efficiency: s.upstream_efficiency, iq: s.upstream_iq} : null);
      const acRaw = s?.ac && typeof s.ac === "object" ? {
        ...s.ac,
        ripplePct: s.ac.ripple_pct ?? s.ac.ripplePct,
        maxTransientA: s.ac.max_transient_a ?? s.ac.maxTransientA,
        targetOhm: s.ac.target_ohm ?? s.ac.targetOhm,
        fMin: s.ac.f_min ?? s.ac.fMin,
        fMax: s.ac.f_max ?? s.ac.fMax,
        fMaxCheck: s.ac.f_max_check ?? s.ac.fMaxCheck,
        vrmR: s.ac.vrm_r ?? s.ac.vrmR,
        vrmL: s.ac.vrm_l ?? s.ac.vrmL
      } : s?.ac;
      return normalizeNet({...s, voltage: s.voltage ?? voltageOf(s.net) ?? unsaid(s.net), returnNet: s.return_net ?? s.returnNet, maxDropPct: s.max_drop_pct ?? s.maxDropPct,
        maxDensity: s.max_density ?? s.maxDensity, viaCurrent: s.via_current ?? s.viaCurrent,
        autoSeries: s.auto_series ?? s.autoSeries, ...(upRaw ? {upstream: upRaw} : {}), ...(acRaw ? {ac: acRaw} : {})}, i);
    });
  }
  const assumedNote = net => "The voltage of " + net + " is not known: " + NET_DEFAULTS.voltage + " V is assumed. Give setups with its voltage.";
  const copperOf = (doc, defs) => Object.fromEntries(copperStack(doc, defs).map(l => [l.key, l.t]));
  // ---------------------------------------------------------------- MCP pdn_analyze
  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p);
    const saved = read(doc), setup = normalize({...saved, ...(a.temperature != null ? {temperature: a.temperature} : {}), ...(a.plating_um != null ? {plating: a.plating_um / 1000} : {}),
      ...(a.pitch != null ? {pitch: a.pitch} : {}), ...(a.max_cells != null ? {maxCells: a.max_cells} : {})});
    // A voltage that neither the call nor the name of the net gives is assumed, and the report of the net says so.
    const assumed = new Set(), unsaid = net => { assumed.add(net); return NET_DEFAULTS.voltage; };
    let list = setup.nets.filter(n => n.enabled);
    if (Array.isArray(a.setups) && a.setups.length) {
      list = setupsOf(a.setups, unsaid);
    }
    if (a.net) { list = list.filter(n => n.net === a.net); if (!list.length) { if (voltageOf(a.net) == null) unsaid(a.net); list = [guess(doc, defs, a.net, {project: p})]; } }
    if (!list.length) fail("No PDN setup is saved with this board. Pass net (a starting setup is guessed) or setups.");
    const includeAC = !!a.include_ac, includeVectors = !!a.include_vectors;
    const sampleAllVectors = supply => {
      const byKey = new Map();
      for (const l of supply.layers || []) if (l.jMax > 0) byKey.set(l.key, Math.max(byKey.get(l.key) || 0, l.jMax));
      const activeKeys = [...byKey.entries()].sort((x, y) => y[1] - x[1]).map(x => x[0]);
      if (!activeKeys.length) return [];
      const perLayer = Math.max(8, Math.floor(48 / activeKeys.length));
      return activeKeys.flatMap(k => sampleVectors(supply, k, {maxArrows: perLayer}).map(v => ({...v, layer: k}))).slice(0, 48);
    };
    const formatRail = (r, n, resObj) => ({
      net: r.net, nets: r.nets, source: n.source, return_net: r.returnNet, shared_ground: r.sharedGround, voltage: r.voltage, current: r.current, pitch_mm: r.pitch, limits: r.limits,
      loads: r.loads.map(l => ({ref: l.ref, pins: l.pins, current: l.current, supply_v: l.supply, return_v: l.ret, voltage: l.voltage, drop_v: l.drop, drop_pct: l.dropPct, status: l.status, ...(l.derivedFrom ? {derived_from: l.derivedFrom} : {})})),
      ...(r.series?.length ? {series: r.series} : {}),
      max_density: r.density, vias: r.vias.slice(0, a.max_vias ?? 20), via_count: r.vias.length, vias_over_limit: r.vias.filter(v => v.status === "fail").length,
      power_w: r.power, violations: r.violations, notes: [...(assumed.has(n.net) ? [assumedNote(n.net) + " Drops in % mean little."] : []), ...r.notes],
      ...(r.ac ? {ac: {z_target_ohm: r.ac.zTarget, i_transient_a: r.ac.iTransient, pass: r.ac.pass, worst: r.ac.worst, peaks: r.ac.peaks, decap_count: r.ac.decaps.length, decaps: r.ac.decaps.slice(0, 20), plane_c_nf: r4(r.ac.plane.cF * 1e9)}} : {}),
      ...(includeVectors && resObj?.supply ? {vectors: sampleAllVectors(resObj.supply)} : {}),
      stats: {supply: summaryStats(r.stats.supply), ret: r.stats.ret ? summaryStats(r.stats.ret) : null}, setup: n
    });
    const runOpts = {includeAC, project: p, variant: a.variant};
    if (a.multi_stage && list.length > 1) {
      const sys = analyzeSystem(doc, defs, {...setup, nets: list}, {...runOpts, autoUpstream: a.auto_upstream !== false});
      return {document_id: doc.id, variant: Waffle.variants.nameOf(p, a.variant), units: {length: "mm", voltage: "V", current: "A", density: "A/mm²", power: "W", impedance: "Ω", frequency: "Hz"},
        model: "Multi-stage DC 2D sheet PDN (series parts, upstream current propagation, shared ground superposition, current vectors) + optional AC target impedance.",
        temperature: setup.temperature, copper_mm: copperOf(doc, defs), plating_mm: setup.plating, saved_setups: saved.nets.length,
        stages: sys.stages, shared_grounds: sys.sharedGrounds, total_power_w: sys.power,
        results: sys.rails.map(rr => formatRail(rr.report, rr.setup, rr))};
    }
    const out = [];
    for (const n of list) {
      try {
        const resObj = analyze(doc, defs, n, setup, runOpts);
        out.push(formatRail(resObj.report, n, resObj));
      } catch (e) { out.push({net: n.net, error: e.message, setup: n}); }
    }
    return {document_id: doc.id, variant: Waffle.variants.nameOf(p, a.variant), units: {length: "mm", voltage: "V", current: "A", density: "A/mm²", power: "W", ...(includeAC ? {impedance: "Ω", frequency: "Hz"} : {})},
      model: "DC 2D sheet model: R□ = ρ(T)/t per copper layer, adaptive quadtree grid, exact 1D tracks, via barrels ρ·Δz/(π(d+t)t), series parts, current vectors, MIC(0)-preconditioned CG.",
      temperature: setup.temperature, copper_mm: copperOf(doc, defs), plating_mm: setup.plating, saved_setups: saved.nets.length, results: out};
  }
  const summaryStats = s => s && ({cells: s.cells, nodes: s.nodes, unknowns: s.unknowns, iterations: s.iterations, residual: s.residual, ms: r2(s.ms.total)});

  // ---------------------------------------------------------------- colour ramp (viridis-like)
  // Perceptually ordered, colour-blind safe (blue-violet to yellow, monotonic lightness).
  const RAMP = [[68, 1, 84], [72, 36, 117], [65, 68, 135], [53, 95, 141], [42, 120, 142], [33, 145, 140], [34, 168, 132], [68, 191, 112], [122, 209, 81], [189, 223, 38], [253, 231, 37]];
  const {ramp, rgb, gradient} = paletteRamp(RAMP);

  return Object.freeze({VERSION, DEFAULTS, NET_DEFAULTS, AC_DEFAULTS, RHO20, ALPHA, rhoAt, ipc2221K, ipc2221Current, ipc2221, normalize, normalizeNet, uniqueIds, read, write, nets, partsOn, guess, voltageOf, isGround, isSupply,
    fmtFreq, discoverSeries, detectTree, sampleVectors, copperStack, copperOf, setupsOf, assumedNote, partViaKey, padRing, padLayer, world, flat, readPourRings, netCurrent, trackSharedViolation, job: (...a) => decorate(job(...a)), jobSharedReturn: (...a) => decorate(jobSharedReturn(...a)), solve, analyze, prepareSystem, returnNote, cutNote, currentsOf, solveCurrents, analyzeSystem, analyzeAC, report, violations, headless, paletteRamp, ramp, rgb, gradient, core,
    worker, coreFactory: WafflePDNCore});
})();
