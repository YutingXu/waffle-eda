"use strict";
// Margin certificates for copper-to-copper Clearance (lazy, with
// drc-view.js). The online DRC keeps one store per open board.
//
// A certificate is a pair of copper features of different nets on a common layer whose boxes are nearer than
// REACH, the largest gap a Clearance rule has asked for since the store was built: any other pair keeps every
// rule. It holds the rule and gap the pair must keep, and the pair's distance when it was measured, which it is
// when the boxes are nearer than that gap; the gap between the boxes, a lower bound, keeps the others. So only a
// measured pair can be a finding, and only a pair that has been one keeps its closest point.
//
// An edit makes the certificates of the changed items again (local broad phase over a grid of feature boxes, exact
// narrow phase on the neighbours); every other pair is as it was.
//
// A rule edit asks for the rule of every pair held, which reads the pair's two features (from a feature table each
// item's are made about once, as the pairs are visited place by place). The new verdict is the distance against the
// new gap, and a pair is measured only when its bound is below it (setRules). When it asks for a larger gap than
// REACH the pairs between the two are added, by the build's broad phase. Distances are measured up to the first reach
// + SLACK, so a rule may be raised by up to SLACK/2 before the store is built again.
//
// Results are WaffleRules.drc's Clearance results for copper pairs, one for one: the same rule per
// pair (clearanceRule), the same gap (clearanceGap), the same distance and location (pieceGap, measured in
// the batch DRC's order: by object id, rules.js pairGap), one result per object pair (rules.js rank),
// net ties skipped. Not covered (the caller runs them): keep-outs, stale teardrops, copper across a hole
// with no copper round it, and the hole cells of the clearance matrix (supports() is false for rule sets with hole cells).
//
// The store is built from one extraction of the board (WaffleRules.kit), then edits re-extract only
// the changed items.
globalThis.WaffleDRCCerts = (() => {
  const VERSION = 1;
  const K = () => globalThis.WaffleRules.kit, AR = () => globalThis.WaffleRules;
  // Pair flags: exact (its distance stored), dead, and measured but no nearer than the band (its distance is not stored).
  const EXACT = 1, DEAD = 2, FAR = 4;
  // A column in pages of PAGE rows: it grows by a page and never copies its rows (a copied column stays
  // in memory beside the new one until the next collection). The store keeps to four kinds of array: with a fifth
  // V8 no longer inlines at(), and the pairs take a third longer to build.
  const BITS = 13, PAGE = 1 << BITS, IN = PAGE - 1;
  class Column {
    constructor(T) {this.T = T; this.pages = []; this.n = 0;}
    push(v) {const n = this.n++; if (!(n & IN)) this.pages.push(new this.T(PAGE)); this.pages[n >> BITS][n & IN] = v; return n;}
    at(n) {return this.pages[n >> BITS][n & IN];}
    set(n, v) {this.pages[n >> BITS][n & IN] = v;}
    widen(T) {this.T = T; this.pages = this.pages.map(page => new T(page));}
    release() {
      for (const p of this.pages) if (p.buffer.byteLength >= 65536) globalThis.Waffle?.freeBuffer?.(p.buffer);
      this.pages.length = 0; this.n = 0;
    }
    get bytes() {return this.n * this.T.BYTES_PER_ELEMENT;}
  }
  // What a certificate reads of a feature. Rule scopes can also read authored fields on the item, even when its
  // feature is unchanged.
  const shape = f => f.net + "|" + f.span[0] + "," + f.span[1] + "|" + f.ck + "|" + f.kind + "|" + (f.component ?? "") + "|" + (f.layer ?? "") + "|" + (f.pin ?? "") +
    "|" + (f.drill ?? "") + "|" + (f.diameter ?? "") + "|" + (f.width ?? "") + "|" + (f.padKind ?? "") + "|" + f.label + "|" + f.id;
  const points = (a, b) => a.length === b.length && a.every((v, k) => v[0] === b[k][0] && v[1] === b[k][1]);
  // What pieceGap reads: the core and its radius, the centre of its arc, and where a pad's drill is (its size is in shape(), and a via's
  // is at its core).
  const NONE = [];
  const sameCopper = (a, b) => a.pieces || b.pieces ? a.pieces?.length === b.pieces?.length && a.pieces.every((q, k) => sameCopper(q, b.pieces[k])) :
    a.radius === b.radius && points(a.core, b.core) && points(a.arc ? [a.arc.c] : NONE, b.arc ? [b.arc.c] : NONE) && points(a.boreAxis || NONE, b.boreAxis || NONE);
  const same = (a, b) => shape(a) === shape(b) && sameCopper(a, b);
  // rules.js sideSpan(): the copper span of a layer name.
  function sideSpan(layer) {
    if (layer == null || layer === "Multi") return [0, 127];
    const n = K().copperIndex(layer); if (n != null) return [n, n];
    if (/^top|^silk$/i.test(layer)) return [0, 0]; if (/^bottom/i.test(layer)) return [127, 127];
    return null;
  }
  const holeCells = CR => CR.some(r => r.objects && Object.keys(r.objects).some(k => k.endsWith("-hole")));
  // Whether the store gives the whole copper-pair part of Clearance under these rules.
  function supports(doc, rules, project, defs) {const R=AR().compiled(doc,{rules,project,defs}); return !holeCells(R.byType.clearance) && !R.byType.clearance.some(r=>r.measured) && !R.diagnostics.some(d=>d.type==="clearance");}
  // The batch DRC's copper-pair Clearance results among a list (the rest: keep-outs, teardrops, holes).
  const isPair = v => v.type === "clearance" && v.what === undefined && !v.stale && v.otherId != null;

  // The store, built in steps (an iterator: each next() is one step of at most about CHUNK items or
  // features; the result is the store). create() runs every step at once.
  const CHUNK = 4096;
  function create(doc, defs, rules, o) {const it = building(doc, defs, rules, o); for (;;) {const r = it.next(); if (r.done) return r.value;}}
  // features: a thread's feature table (WaffleRules.kit.featureTable), whose copper the store asks for when it
  // reads a feature: it holds the features while it is built, and after it those of the objects with copper text alone.
  // Without a table (rows that an edit changes in place) it holds its own.
  // stackKeys: the board's copper layers as the online engine keeps them (rules.js extract).
  function* building(doc, defs, rules, {slack = .5, project = null, features = null, stackKeys = {}, order = null} = {}) {
    const X = K();
    let work = 0, t0 = performance.now();
    const pause = () => {work += performance.now() - t0;}, resume = () => {t0 = performance.now();};
    const compile = rules => AR().compiled(doc,{rules,project,defs});
    const readsSubject = c => c.byType.clearance.some(r => !X.allScope(r.scope) || !X.allScope(r.scope2)) || c.above().size > 0;
    let R = compile(rules), set = R.set, CR = R.byType.clearance, scoped = readsSubject(R);
    const reach = Math.max(0, ...CR.map(X.clearanceMax)), band = reach + slack;
    let drcReach = reach, held = reach;
    // Per feature: its item's row, its place in the item, its object (pad, track: the batch DRC reports one
    // result per object pair), its net, copper span and box, its pairs, and whether it is current.
    const featRow = [], featNet = [], FEAT_ORD = new Column(Int32Array), FEAT_OBJ = new Column(Int32Array), ALIVE = new Column(Uint8Array);
    const SPAN0 = new Column(Uint16Array), SPAN1 = new Column(Uint16Array);
    const BX0 = new Column(Float64Array), BY0 = new Column(Float64Array), BX1 = new Column(Float64Array), BY1 = new Column(Float64Array);
    let own = [];
    // The items that print text on copper, by id. What a text prints is not its row's alone (another object's field, the
    // board's name, a project parameter, a font), so what its row gave when it was read cannot be asked for again: with
    // a feature table the store keeps these items' features (kept: feature -> it).
    // key: what those texts print, read without making their features (WafflePCBText.inkKey).
    const texts = new Map(), kept = new Map(), T = globalThis.WafflePCBText, onCopper = l => X.copperIndex(l) != null;
    const inkKey = item => {const {kind} = item; return kind === "label" || kind === "part" ? T?.inkKey(item, doc, project, defs, onCopper) : undefined;};
    let lettering = T?.lettering();
    const follow = (item, id = item.id) => {const key = inkKey(item); if (key !== undefined) texts.set(id, {item, key}); else texts.delete(id);};
    const size0 = f => Math.max(BX1.at(f) - BX0.at(f), BY1.at(f) - BY0.at(f));
    // Feature f, as it was when the store last read its item.
    const feat = f => own ? own[f] : kept.get(f) ?? features.of(doc, defs, featRow[f], project).copper[FEAT_ORD.at(f)];
    const gapOf = (i, j) => Math.max(BX0.at(i) - BX1.at(j), BX0.at(j) - BX1.at(i), BY0.at(i) - BY1.at(j), BY0.at(j) - BY1.at(i));
    let objects = 0;
    // byItem stores bare feature index `f` when an item has 1 feature (most tracks/vias/pads), or an Array when >1.
    const byItem = new Map(), seq = order ? null : new Map(), spare = [];
    const itemLen = old => old === undefined ? 0 : typeof old === "number" ? 1 : old.length;
    const itemAt = (old, k) => typeof old === "number" ? old : old[k];
    let nextSeq = 0, free = -1, dead = 0;
    // Pairs (structure of arrays): feature indices (the first by before()), what is required of the pair (PV: a place
    // in GAP and RULE) and flags; for a pair measured nearer than the band, the place (PQ) of its distance in QD.
    const PA = new Column(Int32Array), PB = new Column(Int32Array), PV = new Column(Uint16Array), PF = new Column(Uint8Array);
    const PQ = new Column(Int32Array), QD = new Column(Float64Array);
    // Each feature's pairs, a list threaded through the pairs: its first pair (HEAD), and each pair's next pair of its
    // first feature (NA) and of its second (NB). A pair let go with one feature stays, dead, in the list of the other,
    // for finding its place there would be a walk (a plane has a pair for every via through it). It is in that one list
    // alone, so where it is taken out of it (killPairs, sweep) its row is free to be used again (free: the first such
    // row, threaded through NA; dead: the rows not free yet), as a feature's place is (spare).
    const HEAD = new Column(Int32Array), NA = new Column(Int32Array), NB = new Column(Int32Array);
    // The required gap and the rule's place in CR, one entry for each pair of them the board has: a rule set asks for
    // few gaps. The first is of a pair no rule matches.
    // LEAST: the gap the pair is judged by (rules.js judgement).
    let GAP = [-Infinity], LEAST = [-Infinity], RULE = [-1], places = new Map();
    function required(rule, gap) {
      let of = places.get(rule);
      if (!of) places.set(rule, of = new Map());
      let v = of.get(gap);
      if (v === undefined) {
        of.set(gap, v = GAP.length); GAP.push(gap); LEAST.push(R.least(gap)); RULE.push(rule);
        if (v >= 2 ** (8 * PV.T.BYTES_PER_ELEMENT)) PV.widen(Int32Array); // (until the store is built again)
      }
      return v;
    }
    const nextOf = (p, f) => PA.at(p) === f ? NA.at(p) : NB.at(p);
    const setNext = (p, f, n) => {if (PA.at(p) === f) NA.set(p, n); else NB.set(p, n);};
    // fn(p) for each live pair of feature f, in the list's order; true from fn stops.
    function pairsOf(f, fn) {
      for (let p = HEAD.at(f); p >= 0; p = nextOf(p, f)) if (!(PF.at(p) & DEAD) && fn(p)) return true;
      return false;
    }
    const link = (p, f) => {setNext(p, f, HEAD.at(f)); HEAD.set(f, p);};
    const release = p => {NA.set(p, free); free = p; dead--;};
    function newPair(i, j) {
      let p = free;
      if (p < 0) {p = PA.push(i); PB.push(j); PV.push(0); PF.push(0); PQ.push(-1); NA.push(-1); NB.push(-1);}
      else {free = NA.at(p); PA.set(p, i); PB.set(p, j); PF.set(p, 0);}
      link(p, i); link(p, j);
      return p;
    }
    // Takes the dead pairs out of the lists, CHUNK features at a time. The store is whole after each step, so it may be
    // edited between two, or the rest left for another sweep. It is due, in idle time, when over an eighth of the rows
    // are dead. Edits that leave no idle time let go more: update() sweeps when over half are, so the rows stay bounded.
    const deadOver = part => dead >= 4096 && dead > PA.n * part, sweepDue = () => deadOver(1 / 8);
    function* sweep() {
      for (let f = 0; f < HEAD.n && dead; f++) {
        for (let p = HEAD.at(f), last = -1, next; p >= 0; p = next) {
          next = nextOf(p, f);
          if (!(PF.at(p) & DEAD)) {last = p; continue;}
          if (last < 0) HEAD.set(f, next); else setNext(last, f, next);
          release(p);
        }
        if (f % CHUNK === CHUNK - 1) yield;
      }
    }
    let ruleIndex = new Map(CR.map((r, k) => [r, k]));
    const stats = {narrow: 0, boxOnly: 0, requeries: 0, arithmetic: 0, resolved: 0, candidates: 0};
    let out = null; // cached violations()
    // Net ties (net-ties.js): copper a tie joins is not checked; re-read when a tie part changes.
    const NT = () => globalThis.WaffleNetTies;
    let ties = NT()?.drcTies?.(doc, defs) || null;
    const tiePart = i => !!i && !!NT()?.isTiePart?.(i, defs);
    // ---- uniform grid over feature boxes (local broad phase). Uses an O(N) direct 2D flat counting-sort
    // grid for bounded boards (O(1) cell lookup, zero sort) and an O(N) Map-bucketed counting-sort fallback
    // for extreme sparse coordinates. Dynamically edited features go into MORE until rebuild.
    let size = Math.max(reach, .05), indexed = false;
    let START = new Int32Array(1), IDS = new Int32Array(0), moved = 0;
    let flatMode = false, gMinX = 0, gMinY = 0, gW = 0, gH = 0, cellMap = null, builtCells = 0;
    const MORE = new Map(), EVERY = [], OFF = 1048576, SPAN = 2097152, key = (x, y) => (x + OFF) * SPAN + (y + OFF), cell = v => Math.floor(v / size);
    const safeCell = globalThis.WaffleGeometry?.safeCell || (c => c === c && Math.abs(c) <= Number.MAX_SAFE_INTEGER);
    function cellsOf(f, grow, fn) {
      const x0 = cell(BX0.at(f) - grow), y0 = cell(BY0.at(f) - grow), x1 = cell(BX1.at(f) + grow), y1 = cell(BY1.at(f) + grow);
      if (!safeCell(x0) || !safeCell(y0) || !safeCell(x1) || !safeCell(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 65536) {
        if (IDS.length) fn(IDS, 0, IDS.length);
        for (const m of MORE.values()) fn(m, 0, m.length);
        fn(EVERY, 0, EVERY.length);
        return;
      }
      if (!(x0 <= x1 && y0 <= y1)) return;
      if (flatMode) {
        const fy0 = y0 > gMinY ? y0 : gMinY, fy1 = y1 < gMinY + gH - 1 ? y1 : gMinY + gH - 1;
        const fx0 = x0 > gMinX ? x0 : gMinX, fx1 = x1 < gMinX + gW - 1 ? x1 : gMinX + gW - 1;
        if (fx0 <= fx1 && fy0 <= fy1) {
          for (let y = fy0; y <= fy1; y++) {
            const row = (y - gMinY) * gW - gMinX;
            for (let x = fx0; x <= fx1; x++) {
              const c = row + x, from = START[c], to = START[c + 1];
              if (from < to) fn(IDS, from, to);
            }
          }
        }
        if (MORE.size) {
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const m = MORE.get(key(x, y));
            if (m) fn(m, 0, m.length);
          }
        }
      } else {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const k = key(x, y), c = cellMap ? cellMap.get(k) : undefined, m = MORE.get(k);
          if (c !== undefined) fn(IDS, START[c], START[c + 1]);
          if (m) fn(m, 0, m.length);
        }
      }
    }
    function gridEach(f, fn) {
      const x0 = cell(BX0.at(f)), y0 = cell(BY0.at(f)), x1 = cell(BX1.at(f)), y1 = cell(BY1.at(f));
      if (!safeCell(x0) || !safeCell(y0) || !safeCell(x1) || !safeCell(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 65536) {fn(-1); return;} // huge: kept in the "everywhere" list
      if (!(x0 <= x1 && y0 <= y1)) return;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) fn(key(x, y));
    }
    function gridAdd(f) {gridEach(f, k => {if (k === -1) {EVERY.push(f); return;} let m = MORE.get(k); if (!m) MORE.set(k, m = []); m.push(f);});}
    function gridRemove(f) {
      const out = (l, k) => {const i = l.indexOf(f); if (i >= 0) {l[i] = l[l.length - 1]; l.pop(); if (k != null && !l.length) MORE.delete(k);}};
      gridEach(f, k => {if (k === -1) out(EVERY); else {const m = MORE.get(k); if (m) out(m, k);}});
      moved++;
    }
    // The grid over the live features, in board order within each cell.
    function buildGrid() {
      const freeBuf = b => b && b.byteLength >= 65536 && globalThis.Waffle?.freeBuffer?.(b);
      freeBuf(START.buffer); freeBuf(IDS.buffer);
      const count = ALIVE.n;
      EVERY.length = 0; MORE.clear(); moved = 0; cellMap = null;
      let n = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let f = 0; f < count; f++) {
        if (!ALIVE.at(f)) continue;
        const ax = Math.floor(BX0.at(f) / size), ay = Math.floor(BY0.at(f) / size);
        const bx = Math.floor(BX1.at(f) / size), by = Math.floor(BY1.at(f) / size);
        const span = (bx - ax + 1) * (by - ay + 1);
        if (span > 65536 || !safeCell(ax) || !safeCell(ay) || !safeCell(bx) || !safeCell(by)) {
          EVERY.push(f); continue;
        }
        if (!(ax <= bx && ay <= by)) continue;
        n += span;
        if (ax < minX) minX = ax; if (bx > maxX) maxX = bx;
        if (ay < minY) minY = ay; if (by > maxY) maxY = by;
      }
      if (!n) { flatMode = true; gMinX = gMinY = gW = gH = builtCells = 0; START = new Int32Array(1); IDS = new Int32Array(0); return; }
      const w = maxX - minX + 1, h = maxY - minY + 1, gridCells = w * h;
      if (w > 0 && h > 0 && gridCells <= Math.max(65536, n * 4)) {
        flatMode = true; gMinX = minX; gMinY = minY; gW = w; gH = h; builtCells = gridCells;
        START = new Int32Array(gridCells + 1);
        for (let f = 0; f < count; f++) {
          if (!ALIVE.at(f)) continue;
          const ax = Math.floor(BX0.at(f) / size), ay = Math.floor(BY0.at(f) / size);
          const bx = Math.floor(BX1.at(f) / size), by = Math.floor(BY1.at(f) / size);
          if (!(ax <= bx && ay <= by) || (bx - ax + 1) * (by - ay + 1) > 65536 || !safeCell(ax) || !safeCell(ay) || !safeCell(bx) || !safeCell(by)) continue;
          for (let y = ay; y <= by; y++) {
            const row = (y - minY) * w - minX;
            for (let x = ax; x <= bx; x++) START[row + x]++;
          }
        }
        let acc = 0;
        for (let c = 0; c < gridCells; c++) { acc += START[c]; START[c] = acc; }
        START[gridCells] = acc;
        IDS = new Int32Array(n);
        for (let f = count - 1; f >= 0; f--) {
          if (!ALIVE.at(f)) continue;
          const ax = Math.floor(BX0.at(f) / size), ay = Math.floor(BY0.at(f) / size);
          const bx = Math.floor(BX1.at(f) / size), by = Math.floor(BY1.at(f) / size);
          if (!(ax <= bx && ay <= by) || (bx - ax + 1) * (by - ay + 1) > 65536 || !safeCell(ax) || !safeCell(ay) || !safeCell(bx) || !safeCell(by)) continue;
          for (let y = by; y >= ay; y--) {
            const row = (y - minY) * w - minX;
            for (let x = bx; x >= ax; x--) IDS[--START[row + x]] = f;
          }
        }
      } else {
        flatMode = false;
        cellMap = new Map();
        const counts = [];
        for (let f = 0; f < count; f++) {
          if (!ALIVE.at(f)) continue;
          const ax = Math.floor(BX0.at(f) / size), ay = Math.floor(BY0.at(f) / size);
          const bx = Math.floor(BX1.at(f) / size), by = Math.floor(BY1.at(f) / size);
          if (!(ax <= bx && ay <= by) || (bx - ax + 1) * (by - ay + 1) > 65536 || !safeCell(ax) || !safeCell(ay) || !safeCell(bx) || !safeCell(by)) continue;
          for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) {
            const k = key(x, y);
            let ci = cellMap.get(k);
            if (ci === undefined) { ci = counts.length; cellMap.set(k, ci); counts.push(1); } else counts[ci]++;
          }
        }
        const cells = counts.length;
        builtCells = cells;
        START = new Int32Array(cells + 1);
        let acc = 0;
        for (let c = 0; c < cells; c++) { acc += counts[c]; START[c] = acc; }
        START[cells] = acc;
        IDS = new Int32Array(n);
        for (let f = count - 1; f >= 0; f--) {
          if (!ALIVE.at(f)) continue;
          const ax = Math.floor(BX0.at(f) / size), ay = Math.floor(BY0.at(f) / size);
          const bx = Math.floor(BX1.at(f) / size), by = Math.floor(BY1.at(f) / size);
          if (!(ax <= bx && ay <= by) || (bx - ax + 1) * (by - ay + 1) > 65536 || !safeCell(ax) || !safeCell(ay) || !safeCell(bx) || !safeCell(by)) continue;
          for (let y = by; y >= ay; y--) for (let x = bx; x >= ax; x--) IDS[--START[cellMap.get(key(x, y))]] = f;
        }
      }
    }
    const gridStale = () => MORE.size + moved > Math.max(4096, builtCells >> 2);
    // ---- certificates
    const relevant = (i, j) => featNet[i] !== featNet[j] && !(SPAN1.at(i) < SPAN0.at(j) || SPAN1.at(j) < SPAN0.at(i));
    // The order a pair is held and measured in (rules.js pairGap): no edit of the board's order changes it.
    const before = (i, j) => {const a = featRow[i].id, b = featRow[j].id; return a < b || a === b && FEAT_ORD.at(i) < FEAT_ORD.at(j);};
    const bad = p => (PF.at(p) & EXACT) !== 0 && distance(p) + X.EPS < LEAST[PV.at(p)];
    // The closest point of each pair that has been a finding, until its copper changes: a rule edit lists every finding
    // again. Other pairs hold none, as pointOf can measure it from the same features.
    const closest = new Map();
    const pointOf = p => {
      let at = closest.get(p);
      if (!at) closest.set(p, at = X.pieceGap(feat(PA.at(p)), feat(PB.at(p)), band).at);
      return [at[0], at[1]];
    };
    // The exact distance of pair p.
    function exact(p, a, b) {
      const {d} = X.pieceGap(a, b, band), q = PQ.at(p);
      PF.set(p, d < band ? EXACT : FAR);
      if (d < band) {if (q < 0) PQ.set(p, QD.push(d)); else QD.set(q, d);}
    }
    // near: the exact distance of a pair with an arc whose stored distance, along the arc's chords, is too close to the
    // pair's gap to tell on which side it is (rules.js pieceGap). Another gap makes it again.
    const near = new Map(), distance = p => near.get(p) ?? QD.at(PQ.at(p));
    function settle(p, a, b, g) {
      if (near.size) near.delete(p);
      if (PF.at(p) & EXACT && Math.abs(QD.at(PQ.at(p)) - g) <= X.MAX_SLACK && X.nearLimit(QD.at(PQ.at(p)), g, X.arcSlack(a, b))) near.set(p, X.pieceGap(a, b, g).d);
    }
    // The rule and gap of pair p under rules c again (index: each Clearance rule's place in them). It is measured, and
    // true returned, when its bound does not keep the gap.
    function resolve(p, c, index) {
      const a = feat(PA.at(p)), b = feat(PB.at(p)), r = c.clearanceRule(a, b), g = r ? X.clearanceGap(r, a.ck, b.ck) : -Infinity;
      PV.set(p, r ? required(index.get(r.base ?? r), g) : 0);
      const known = PF.at(p) & EXACT || (PF.at(p) & FAR ? band : gapOf(PA.at(p), PB.at(p))) >= g;
      if (!known) {exact(p, a, b); stats.narrow++;}
      settle(p, a, b, LEAST[PV.at(p)]);
      return !known;
    }
    // Certify one candidate pair (its boxes nearer than held). A pair no rule matches is kept too (gap -Infinity,
    // never a violation), so a rule edit that matches it later is answered from the store.
    function certify(i, j) {
      if (!relevant(i, j)) return;
      if (!before(i, j)) [i, j] = [j, i];
      const p = newPair(i, j);
      if (!resolve(p, R, ruleIndex)) stats.boxOnly++; else if (bad(p)) out = null;
    }
    function killPairs(f) {
      for (let p = HEAD.at(f), next; p >= 0; p = next) {
        next = nextOf(p, f);
        if (PF.at(p) & DEAD) {release(p); continue;}
        if (bad(p)) out = null;
        PF.set(p, DEAD); dead++; closest.delete(p); near.delete(p);
      }
      HEAD.set(f, -1);
    }
    // Local broad phase for an item's features against the grid.
    function query(fs) {
      stats.requeries++;
      const len = itemLen(fs);
      for (let k = 0; k < len; k++) {
        const i = itemAt(fs, k), seen = new Set();
        const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j !== i && !seen.has(j) && ALIVE.at(j)) {seen.add(j); if (gapOf(i, j) < held && !(featRow[j].id === featRow[i].id && FEAT_ORD.at(j) < FEAT_ORD.at(i))) certify(i, j);}}};
        cellsOf(i, held, visit);
        visit(EVERY, 0, EVERY.length);
      }
    }
    // The broad phase of the whole board at held, CHUNK features at a time: every pair the store does not have yet.
    // When backed by the bounded featureTable (!own), walk in spatial cell order so neighbours hit the table cache.
    function* pairPass() {
      const count = ALIVE.n, stamp = new Int32Array(count).fill(-1);
      if (own) {
        for (let k = 0; k < count; k += CHUNK) {
          for (let i = k; i < Math.min(count, k + CHUNK); i++) {
            if (!ALIVE.at(i)) continue;
            pairsOf(i, p => {stamp[PA.at(p) === i ? PB.at(p) : PA.at(p)] = i;});
            const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j > i && stamp[j] !== i && ALIVE.at(j)) {stamp[j] = i; if (gapOf(i, j) < held) {stats.candidates++; certify(i, j);}}}};
            cellsOf(i, held, visit); visit(EVERY, 0, EVERY.length);
          }
          yield;
        }
        return;
      }
      const done = new Uint8Array(count);
      let step = 0;
      const runFeature = i => {
        if (done[i] || !ALIVE.at(i)) return false;
        done[i] = 1;
        pairsOf(i, p => {stamp[PA.at(p) === i ? PB.at(p) : PA.at(p)] = i;});
        const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (!done[j] && stamp[j] !== i && ALIVE.at(j)) {stamp[j] = i; if (gapOf(i, j) < held) {stats.candidates++; certify(i, j);}}}};
        cellsOf(i, held, visit); visit(EVERY, 0, EVERY.length);
        return ++step >= CHUNK;
      };
      for (let n = 0; n < IDS.length; n++) if (runFeature(IDS[n])) {step = 0; yield;}
      for (let i = 0; i < count; i++) if (runFeature(i)) {step = 0; yield;}
      if (step) yield;
    }
    function featuresOf(item) {return features ? features.of(doc, defs, item, project).copper : X.extract(doc, defs, {items: [item], project, stackKeys}).copper;}
    const place = () => {FEAT_ORD.push(0); FEAT_OBJ.push(0); ALIVE.push(0); SPAN0.push(0); SPAN1.push(0); BX0.push(0); BY0.push(0); BX1.push(0); BY1.push(0); return HEAD.push(-1);};
    function addFeatures(item, list, id = item.id) {
      const len = list.length;
      if (len === 1) {
        const f = list[0], o = objects++, n = spare.pop() ?? place();
        if (own) own[n] = f;
        if (features && texts.has(id)) kept.set(n, f);
        featRow[n] = item; FEAT_ORD.set(n, 0); FEAT_OBJ.set(n, o); featNet[n] = f.net; SPAN0.set(n, f.span[0]); SPAN1.set(n, f.span[1]);
        BX0.set(n, f.box[0]); BY0.set(n, f.box[1]); BX1.set(n, f.box[2]); BY1.set(n, f.box[3]); ALIVE.set(n, 1);
        byItem.set(id, n);
        if (indexed) gridAdd(n);
        return n;
      }
      const obj = new Map(), fs = new Array(len);
      for (let k = 0; k < len; k++) {
        const f = list[k];
        let o = obj.get(f.obj); if (o === undefined) obj.set(f.obj, o = objects++);
        const n = spare.pop() ?? place();
        if (own) own[n] = f;
        if (features && texts.has(id)) kept.set(n, f);
        featRow[n] = item; FEAT_ORD.set(n, k); FEAT_OBJ.set(n, o); featNet[n] = f.net; SPAN0.set(n, f.span[0]); SPAN1.set(n, f.span[1]);
        BX0.set(n, f.box[0]); BY0.set(n, f.box[1]); BX1.set(n, f.box[2]); BY1.set(n, f.box[3]); ALIVE.set(n, 1);
        fs[k] = n;
      }
      byItem.set(id, fs);
      if (indexed) for (let k = 0; k < len; k++) gridAdd(fs[k]);
      return fs;
    }
    function removeItem(id) {
      const old = byItem.get(id), len = itemLen(old);
      for (let k = 0; k < len; k++) {const f = itemAt(old, k); killPairs(f); gridRemove(f); ALIVE.set(f, 0); featRow[f] = null; featNet[f] = ""; if (own) own[f] = null; kept.delete(f); spare.push(f);}
      byItem.delete(id);
    }
    // ---- build: the board's copper features (extracted CHUNK items at a time), then the batch DRC's
    // broad phase over the grid.
    const list = doc.items.slice();
    for (let k = 0; k < list.length; k += CHUNK) {
      const part = list.slice(k, k + CHUNK), groups = features ? null : new Map();
      if (groups) for (const f of X.extract(doc, defs, {items: part, project, stackKeys}).copper) {let g = groups.get(f.id); if (!g) groups.set(f.id, g = []); g.push(f);}
      for (const i of part) {const {id} = i; if (seq) seq.set(id, nextSeq++); follow(i, id); const g = groups ? groups.get(id) : featuresOf(i); if (g?.length) addFeatures(i, g, id);}
      pause(); yield; resume();
    }
    const featuresMs = work;
    {
      const sample = [], count = ALIVE.n, stride = Math.max(1, Math.floor(count / 1024));
      for (let i = 0; i < count; i += stride) sample.push(size0(i));
      sample.sort((a, b) => a - b); size = Math.max(sample[Math.floor(sample.length * .75)] || 0, reach, .05);
    }
    buildGrid();
    indexed = true;
    if (CR.length) for (const _ of pairPass()) {pause(); yield; resume();}
    if (features) { violations(); own = null; }
    pause();
    const build = {ms: work, featuresMs, pairsMs: work - featuresMs};

    // ---- edits
    const differs = (old, next) => {
      const len = itemLen(old);
      if (next.length !== len) return true;
      for (let k = 0; k < len; k++) if (!same(feat(itemAt(old, k)), next[k])) return true;
      return false;
    };
    // The items whose copper text prints other ink than the store holds, whatever changed it: to be handed to update()
    // with the edited ones (skip(id): these, whose row here is the one before the edit).
    function changedTexts(skip) {
      const out = [], all = lettering !== T?.lettering();
      for (const [id, {item, key}] of texts) if (!skip(id) && (all || key && inkKey(item) !== key)) out.push(item);
      return out;
    }
    // changed: ids of items whose content changed (the undo journal's ids); items: id -> item (missing
    // = deleted). Item order: a new item goes last (as an added object does); violations() re-checks it.
    let tiesChanged = false;
    function update(changed, items) {
      const t = performance.now(), was = {...stats};
      if (deadOver(1 / 2)) for (const _ of sweep());
      tiesChanged = false;
      lettering = T?.lettering();
      for (const id of changed) {
        const item = items.get(id), old = byItem.get(id);
        if (tiePart(item) || ties?.has(id)) {ties = NT()?.drcTies?.(doc, defs) || null; out = null; tiesChanged = true;}
        if (seq && item && !seq.has(id)) seq.set(id, nextSeq++);
        if (!item) {if (old !== undefined) removeItem(id); if (seq) seq.delete(id); texts.delete(id); continue;}
        follow(item);
        if (old === undefined) {const list = featuresOf(item); if (list.length) query(addFeatures(item, list)); continue;}
        const next = featuresOf(item);
        if (differs(old, next)) {removeItem(id); if (next.length) query(addFeatures(item, next)); continue;}
        // The copper is the same, and so are its pairs. Results are reported in board order, which can change, and an
        // authored field can change the rule a pair is under.
        const len = itemLen(old), pairs = new Set();
        for (let k = 0; k < len; k++) {
          const f = itemAt(old, k);
          featRow[f] = item; if (own) own[f] = next[k]; if (kept.has(f)) kept.set(f, next[k]);
          pairsOf(f, p => {if (scoped || bad(p)) pairs.add(p);});
        }
        for (const p of pairs) {
          if (bad(p)) out = null;
          if (scoped) resolve(p, R, ruleIndex);
          if (bad(p)) out = null;
        }
        if (scoped) stats.resolved += pairs.size;
      }
      if (gridStale()) buildGrid();
      return {ms: performance.now() - t, narrow: stats.narrow - was.narrow, requeries: stats.requeries - was.requeries};
    }
    // A rule edit: resolve each stored pair's rule and gap again. Exact distances give the verdict by
    // arithmetic; inexact (box or clipped) bounds below the new gap get the narrow phase. A new reach
    // beyond reach + SLACK/2, or hole cells, need a rebuild ({rebuild: true}; the store is unchanged).
    function setRules(next) {
      const t = performance.now(), c = compile(next), CR2 = c.byType.clearance;
      const reach2 = Math.max(0, ...CR2.map(X.clearanceMax));
      if (reach2 > reach + slack / 2 + 1e-9) return {rebuild: true, ms: performance.now() - t, reason: "new reach " + reach2 + " > stored " + reach + " + SLACK/2"};
      if (CR2.some(r=>r.measured) || c.diagnostics.some(d=>d.type==="clearance")) return {rebuild:true,ms:performance.now()-t,reason:"scope must read the current measurement"};
      if (holeCells(CR2)) return {rebuild: true, ms: performance.now() - t, reason: "hole cells"};
      if (!CR.length && CR2.length) return {rebuild: true, ms: performance.now() - t, reason: "Clearance was off when the store was built"};
      const idx2 = new Map(CR2.map((r, k) => [r, k]));
      let arithmetic = 0, narrow = 0;
      GAP = [-Infinity]; LEAST = [-Infinity]; RULE = [-1]; places = new Map();
      const ask = p => {if (resolve(p, c, idx2)) narrow++; else arithmetic++;};
      if (own) {for (let p = 0; p < PA.n; p++) if (!(PF.at(p) & DEAD)) ask(p);}
      else {
        // By cell of the grid, so that the feature table still holds what a pair reads; then the features not in a cell.
        const count = ALIVE.n, seen = new Uint8Array(count);
        const each = f => {
          if (seen[f]) return;
          seen[f] = 1;
          pairsOf(f, p => {if (PA.at(p) === f) ask(p);});
        };
        IDS.forEach(each);
        for (let f = 0; f < count; f++) each(f);
      }
      R = c; CR = CR2; set = c.set; scoped = readsSubject(R); ruleIndex = idx2; rules = next; drcReach = reach2; out = null;
      if (reach2 > held) {held = reach2; for (const _ of pairPass());}
      stats.arithmetic += arithmetic;
      return {ms: performance.now() - t, arithmetic, narrow};
    }
    // The same rules, compiled for the board as it is now: a scope that follows other objects (an
    // anchor, a class of parts, a signal) is read through them from here on. update() resolves the
    // rule of every pair of the items it is given, so an unedited item a scope let in or out is
    // handed to it with the edited ones. false when these are not the rules the store holds.
    function bind(compiled) {
      const next = compiled.byType.clearance;
      if (next.length !== CR.length || next.some((r, k) => r.id !== CR[k].id)) return false;
      R = compiled; CR = next; set = compiled.set; ruleIndex = new Map(CR.map((r, k) => [r, k]));
      return true;
    }
    // Find the current board order of the items in the violating pairs.
    function positions(ids) {
      if (order) {
        const ranks = order.ranks();
        if (ranks) return ranks;
      }
      const pos = new Map();
      if (!ids.size) return pos;
      const list = doc.items;
      // For a sparse local result, confirm the saved positions directly. Inserts, deletes and
      // reorders can shift them, even when the edited item's own copper is unchanged.
      if (seq && ids.size * 4 < list.length) {
        for (const id of ids) {
          const k = seq.get(id);
          if (list[k]?.id !== id) break;
          pos.set(id, k);
        }
        if (pos.size === ids.size) return pos;
        pos.clear();
      }
      for (let k = 0; k < list.length; k++) if (ids.has(list[k].id)) pos.set(list[k].id, k);
      return pos;
    }
    // Violations in WaffleRules.drc's shape: pairs whose exact distance is below the gap, the closest per
    // object pair, measured in board order.
    function violations() {
      if (out) return out;
      const hits = [];
      for (let p = 0; p < PA.n; p++) if (bad(p) && !(ties && ties.skip(feat(PA.at(p)), feat(PB.at(p))))) hits.push(p);
      if (closest.size > 2 * hits.length) for (const p of closest.keys()) if (!bad(p)) closest.delete(p);
      return out = format(hits);
    }
    // The results that involve these items (every pair of their objects): what an edit of them changed,
    // unless it changed net ties (then null: take violations()).
    function violationsFor(ids) {
      if (tiesChanged) return null;
      const hits = [], seen = new Set();
      for (const id of ids) {
        const fs = byItem.get(id), len = itemLen(fs);
        for (let k = 0; k < len; k++) pairsOf(itemAt(fs, k), p => {
          if (seen.has(p)) return; seen.add(p);
          if (bad(p) && !(ties && ties.skip(feat(PA.at(p)), feat(PB.at(p))))) hits.push(p);
        });
      }
      return format(hits);
    }
    function buildViolation(p, i, j, d, at, ruleSets, ruleSetOf) {
      const a = feat(i), b = feat(j), r = CR[RULE[PV.at(p)]];
      const o = {type: r.type, ruleId: r.id, ruleName: r.name, source: r.label || r.name};
      if (ruleSets) o.ruleSet = ruleSetOf(r);
      Object.assign(o, Waffle.about(a, b)); o.title = a.label + " ↔ " + b.label; o.actual = d; o.required = GAP[PV.at(p)]; o.limit = "min"; o.at = at; o.otherAt = at; o.subject = X.subjectNets(a, b);
      if (r.objects) o.kinds = [a.ck, b.ck];
      return o;
    }
    function format(hits) {
      if (!hits.length) return [];
      const ruleSets = !!set.ruleSets, ruleSetOf = AR().ruleSetOf;
      if (hits.length === 1) {
        const p = hits[0];
        let i = PA.at(p), j = PB.at(p);
        const ida = featRow[i].id, idb = featRow[j].id;
        let oi, oj;
        if (order) {
          const ranks = order.ranks();
          oi = ranks.get(ida) * 67108864 + FEAT_OBJ.at(i); oj = ranks.get(idb) * 67108864 + FEAT_OBJ.at(j);
        } else {
          const pos = positions(new Set([ida, idb]));
          oi = pos.get(ida) * 67108864 + FEAT_OBJ.at(i); oj = pos.get(idb) * 67108864 + FEAT_OBJ.at(j);
        }
        if (oj < oi) [i, j] = [j, i];
        return [buildViolation(p, i, j, distance(p), pointOf(p), ruleSets, ruleSetOf)];
      }
      const pos = order ? order.ranks() : positions((() => { const ids = new Set(); for (const p of hits) {ids.add(featRow[PA.at(p)].id); ids.add(featRow[PB.at(p)].id);} return ids; })());
      // Board order of a feature's object as one number (item position, then the object's place in the item): not
      // of the feature, for which stroke of a text is the closest does not place its result.
      const rankOf = f => pos.get(featRow[f].id) * 67108864 + FEAT_OBJ.at(f);
      const best = new Map();
      for (let h = 0; h < hits.length; h++) {
        // One result per object pair (a pad, a whole track), as the batch DRC takes it. It names them in board order.
        const p = hits[h], i = PA.at(p), j = PB.at(p), oa = FEAT_OBJ.at(i), ob = FEAT_OBJ.at(j), k = Math.min(oa, ob) * 67108864 + Math.max(oa, ob), was = best.get(k);
        const v = {p, d: distance(p), at: null, first: FEAT_ORD.at(i), second: FEAT_ORD.at(j)};
        if (was?.d === v.d) for (const x of [was, v]) x.at ??= pointOf(x.p); // (the point ranks equally close pairs)
        if (!was || X.rank(v, was) < 0) best.set(k, v);
      }
      const list = [...best.values()];
      for (let n = 0; n < list.length; n++) {
        const v = list[n], i = PA.at(v.p), j = PB.at(v.p), oi = rankOf(i), oj = rankOf(j);
        [v.i, v.j, v.row, v.col] = oj < oi ? [j, i, oj, oi] : [i, j, oi, oj];
      }
      list.sort((x, y) => x.row - y.row || x.col - y.col);
      const res = new Array(list.length);
      for (let n = 0; n < list.length; n++) {
        const {p, i, j, d} = list[n];
        res[n] = buildViolation(p, i, j, d, list[n].at ?? pointOf(p), ruleSets, ruleSetOf);
      }
      return res;
    }
    // The rest of a Clearance result under the store's current rules: keep-outs (the first Clearance rule)
    // and stale teardrops (the rule for their net and layer) keep their geometry; the rule they are
    // reported under is resolved again as WaffleRules.drc does. null for anything else (hole cells).
    function relabel(list) {
      if (!CR.length) return [];
      let byId = null;
      const out = [];
      for (const v of list) {
        let r;
        if (v.what === "Keep-out") r = CR[0];
        else if (v.stale && v.what === "Stale teardrop") {
          byId ??= new Map(doc.items.map(i => [i.id, i]));
          const t = byId.get(v.id), sp = t && sideSpan(t.layer);
          r = t && R.clearanceRule({net: t.net || "", layer: t.layer, span: sp}, {net: "", layer: t.layer, span: sp}) || CR[0];
        } else return null;
        const {type, ruleId, ruleName, source, ruleSet, ...rest} = v;
        const o = {type: r.type, ruleId: r.id, ruleName: r.name, source: r.label || r.name};
        if (set.ruleSets) o.ruleSet = AR().ruleSetOf(r);
        out.push(Object.assign(o, rest));
      }
      return out;
    }
    function memory() {
      const count = ALIVE.n;
      let live = 0, adj = 0; for (let p = 0; p < PA.n; p++) if (!(PF.at(p) & DEAD)) live++;
      for (let f = 0; f < count; f++) pairsOf(f, () => {adj++;});
      return {pairs: PA.n, live, dead, gaps: GAP.length, features: count, packedBytes: live * 15 + adj * 4 + count * 4, bytes: PA.bytes + PB.bytes + PV.bytes + PF.bytes + PQ.bytes + QD.bytes + HEAD.bytes + NA.bytes + NB.bytes};
    }
    function clearCache() { out = null; }
    function releaseStore() {
      out = null; own = null;
      featRow.length = 0; featNet.length = 0; spare.length = 0; EVERY.length = 0;
      byItem.clear(); seq?.clear(); texts.clear(); kept.clear(); closest.clear(); near.clear(); MORE.clear(); cellMap?.clear(); cellMap = null; places.clear(); builtCells = 0;
      const freeBuf = b => b && b.byteLength >= 65536 && globalThis.Waffle?.freeBuffer?.(b);
      freeBuf(START.buffer); freeBuf(IDS.buffer);
      START = new Int32Array(1); IDS = new Int32Array(0);
      for (const col of [FEAT_ORD, FEAT_OBJ, ALIVE, SPAN0, SPAN1, BX0, BY0, BX1, BY1, PA, PB, PV, PF, PQ, QD, HEAD, NA, NB]) col.release();
    }
    return {update, changedTexts, bind, setRules, sweep, sweepDue, violations, violationsFor, relabel, clearCache, release: releaseStore, memory, stats, build, reach, slack, version: VERSION, size: () => ALIVE.n, pairs: () => PA.n};
  }
  return {create, building, supports, isPair, VERSION};
})();
