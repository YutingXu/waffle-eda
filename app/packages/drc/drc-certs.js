"use strict";
// Margin certificates for copper-to-copper Clearance (lazy, with
// drc-view.js). The online DRC keeps one store per open board.
//
// A certificate is a proven lower bound L on the distance between two copper features of different
// nets; with the pair's required gap g its margin is L - g. An edit that moves or grows a feature by
// at most d (Hausdorff distance between its old and new shape) cannot bring any pair closer than
// L - d, so only pairs with L - d < g get the exact narrow phase again; every other certificate is
// advanced by subtracting d and stays a proof.
//
// Pairs farther apart than reach + SLACK (reach: the largest gap any Clearance rule asks for when
// the store is built) are not stored: "no certificate" certifies at least reach + SLACK. Each item
// carries its drift, the displacement since its last local broad phase; while every drift is at
// most SLACK/4 an unstored pair is at least reach + SLACK/2 apart, which proves it under any gap up
// to reach + SLACK/2, so a rule may be tightened by up to SLACK/2 without a new broad phase. An item
// whose drift would pass SLACK/4, or whose net, layer, kind, size, pin or feature count changed, is
// re-queried (local broad phase over a grid of feature boxes, exact narrow phase on its neighbours).
//
// A rule edit needs no geometry while the stored distances are exact and the new reach stays in the
// band: the new verdict is L against the new gap, per stored pair (setRules).
//
// Results are WaffleRules.drc's Clearance results for copper pairs, one for one: the same rule per
// pair (clearanceRule), the same gap (clearanceGap), the same distance and location (pieceGap, measured in
// the orientation the batch DRC visits the pair: board order), one result per object pair (the
// closest), net ties skipped. Not covered (the caller runs them): keep-outs, stale teardrops and the
// hole cells of the clearance matrix (supports() is false for rule sets with hole cells).
//
// The store is built from one extraction of the board (WaffleRules.kit), then edits re-extract only
// the changed items.
globalThis.WaffleDRCCerts = (() => {
  const VERSION = 1;
  const K = () => globalThis.WaffleRules.kit, AR = () => globalThis.WaffleRules;
  // Pair flags: exact (its distance stored), dead, and its closest point held (AT), measured with the pair's
  // features the other way round (SWAP), or none found (NO_POINT).
  const EXACT = 1, DEAD = 2, AT = 4, SWAP = 8, NO_POINT = 16;
  // A column. It doubles while the store is built, then is cut to its rows (fit) and grows by a quarter: a large
  // board holds a million pairs in each of a dozen.
  class Grow {
    constructor(T, n = 1024) {this.T = T; this.a = new T(n); this.n = 0; this.by = 2;}
    fit() {this.a = this.a.slice(0, this.n + 64); this.by = 1.25;}
    push(v) {if (this.n === this.a.length) {const b = new this.T(this.a.length * this.by | 0); b.set(this.a); this.a = b;} this.a[this.n++] = v; return this.n - 1;}
    get bytes() {return this.n * this.a.BYTES_PER_ELEMENT;}
  }
  // Hausdorff bound between a feature and its edited copy with the same number of core points: the
  // largest point displacement plus the radius change, including shrinkage.
  function displacement(a, b) {
    if (a.pieces || b.pieces) {
      const pa = a.pieces || [a], pb = b.pieces || [b];
      if (pa.length !== pb.length) return Infinity;
      let d = 0; for (let k = 0; k < pa.length; k++) d = Math.max(d, displacement(pa[k], pb[k])); return d;
    }
    if (a.core.length !== b.core.length) return Infinity;
    let d = 0;
    for (let k = 0; k < a.core.length; k++) d = Math.max(d, Math.hypot(a.core[k][0] - b.core[k][0], a.core[k][1] - b.core[k][1]));
    return d + Math.abs(b.radius - a.radius);
  }
  // A change to this feature identity re-queries its neighbours. Rule scopes can
  // also read authored fields on the item, even when its feature is unchanged.
  const shape = f => f.net + "|" + f.span[0] + "," + f.span[1] + "|" + f.ck + "|" + f.kind + "|" + (f.component ?? "") + "|" + (f.layer ?? "") + "|" + (f.pin ?? "") +
    "|" + (f.drill ?? "") + "|" + (f.diameter ?? "") + "|" + (f.width ?? "") + "|" + (f.padKind ?? "") + "|" + f.label + "|" + f.id;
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
  // reads a feature: it holds the features while it is built, and none after. Without a table (rows that an edit
  // changes in place) it holds its own.
  // stackKeys: the board's copper layers as the online engine keeps them (rules.js extract).
  function* building(doc, defs, rules, {slack = .5, project = null, features = null, stackKeys = {}} = {}) {
    const X = K();
    let work = 0, t0 = performance.now();
    const pause = () => {work += performance.now() - t0;}, resume = () => {t0 = performance.now();};
    const compile = rules => AR().compiled(doc,{rules,project,defs});
    const readsSubject = rules => rules.some(r => !X.allScope(r.scope) || !X.allScope(r.scope2));
    let R = compile(rules), set = R.set, CR = R.byType.clearance, scoped = readsSubject(CR);
    const reach = Math.max(0, ...CR.map(X.clearanceMax)), band = reach + slack;
    let drcReach = Math.max(0, ...CR.map(X.clearanceMax));
    // Per feature: its item's row, its place in the item, its object (pad, track: the batch DRC reports one
    // result per object pair), its net, copper span and box, its pairs, and whether it is current.
    const featRow = [], featOrd = [], featObj = [], featNet = [], alive = [], SPAN0 = new Grow(Int16Array), SPAN1 = new Grow(Int16Array);
    const BX0 = new Grow(Float64Array), BY0 = new Grow(Float64Array), BX1 = new Grow(Float64Array), BY1 = new Grow(Float64Array);
    let own = [];
    const size0 = f => Math.max(BX1.a[f] - BX0.a[f], BY1.a[f] - BY0.a[f]);
    // Feature f, as it was when the store last read its item.
    const feat = f => own ? own[f] : features.of(doc, defs, featRow[f], project).copper[featOrd[f]];
    const setBox = (f, b) => {BX0.a[f] = b[0]; BY0.a[f] = b[1]; BX1.a[f] = b[2]; BY1.a[f] = b[3];};
    const gapOf = (i, j) => Math.max(BX0.a[i] - BX1.a[j], BX0.a[j] - BX1.a[i], BY0.a[i] - BY1.a[j], BY0.a[j] - BY1.a[i]);
    let objects = 0;
    const byItem = new Map(), drift = new Map(), seq = new Map();
    let nextSeq = 0;
    // Pairs (structure of arrays): feature indices (lower board order first when certified), distance
    // lower bound, required gap, rule index, flags; for a pair measured exactly, the place (PQ) of its
    // closest point and distance in QX, QY, QD (taken when it is first measured, kept with the pair).
    const PA = new Grow(Int32Array), PB = new Grow(Int32Array), PL = new Grow(Float64Array), PG = new Grow(Float64Array), PR = new Grow(Uint16Array), PF = new Grow(Uint8Array);
    const PQ = new Grow(Int32Array), QX = new Grow(Float64Array), QY = new Grow(Float64Array), QD = new Grow(Float64Array);
    // Each feature's pairs, a list threaded through the pairs: its first pair (HEAD), and each pair's next
    // pair of its first feature (NA) and of its second (NB). A dead pair is taken out of a list when the
    // list is next walked.
    const HEAD = new Grow(Int32Array), NA = new Grow(Int32Array), NB = new Grow(Int32Array);
    const nextOf = (p, f) => PA.a[p] === f ? NA.a[p] : NB.a[p];
    const setNext = (p, f, n) => {if (PA.a[p] === f) NA.a[p] = n; else NB.a[p] = n;};
    // fn(p) for each live pair of feature f, in the list's order; true from fn stops.
    function pairsOf(f, fn) {
      for (let prev = -1, p = HEAD.a[f]; p >= 0;) {
        const next = nextOf(p, f);
        if (PF.a[p] & DEAD) {if (prev < 0) HEAD.a[f] = next; else setNext(prev, f, next);}
        else {if (fn(p)) return true; prev = p;}
        p = next;
      }
      return false;
    }
    function holdAt(p, m, swapped) {
      let q = PQ.a[p];
      if (q < 0) {q = PQ.a[p] = QX.push(0); QY.push(0); QD.push(0);}
      if (m.at) {QX.a[q] = m.at[0]; QY.a[q] = m.at[1];}
      QD.a[q] = m.d;
      PF.a[p] = PF.a[p] & ~(SWAP | NO_POINT) | AT | (swapped ? SWAP : 0) | (m.at ? 0 : NO_POINT);
    }
    let ruleIndex = new Map(CR.map((r, k) => [r, k]));
    const stats = {narrow: 0, boxOnly: 0, requeries: 0, advanced: 0, rechecked: 0, arithmetic: 0, resolved: 0};
    let out = null; // cached violations()
    // Net ties (net-ties.js): copper a tie joins is not checked; re-read when a tie part changes.
    const NT = () => globalThis.WaffleNetTies;
    let ties = NT()?.drcTies?.(doc, defs) || null;
    const tiePart = i => !!i && !!NT()?.isTiePart?.(i, defs);
    // ---- uniform grid over feature boxes (local broad phase). Built as sorted cell keys with each cell's
    // features, in board order, in one array (KEYS, START, IDS). A feature an edit adds or moves is listed
    // under its new cells in MORE and stays where it was in the built cells (a visit's box test passes it
    // over there); the grid is built again once MORE and those moves pass a quarter of it. A huge feature
    // (more than 65,536 cells) is in EVERY. fn(list, from, to) visits one cell's features.
    let size = Math.max(reach, .05), indexed = false;
    let KEYS = new Float64Array(0), START = new Int32Array(1), IDS = new Int32Array(0), moved = 0;
    const MORE = new Map(), EVERY = [], OFF = 1048576, SPAN = 2097152, key = (x, y) => (x + OFF) * SPAN + (y + OFF), cell = v => Math.floor(v / size);
    function builtCell(k) {
      let lo = 0, hi = KEYS.length - 1;
      while (lo <= hi) {const mid = (lo + hi) >> 1, v = KEYS[mid]; if (v < k) lo = mid + 1; else if (v > k) hi = mid - 1; else return mid;}
      return -1;
    }
    function cellsOf(f, grow, fn) {
      const x0 = cell(BX0.a[f] - grow), y0 = cell(BY0.a[f] - grow), x1 = cell(BX1.a[f] + grow), y1 = cell(BY1.a[f] + grow);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 65536) {
        for (let c = 0; c < KEYS.length; c++) fn(IDS, START[c], START[c + 1]);
        for (const m of MORE.values()) fn(m, 0, m.length);
        fn(EVERY, 0, EVERY.length);
        return;
      }
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const k = key(x, y), c = builtCell(k), m = MORE.get(k);
        if (c >= 0) fn(IDS, START[c], START[c + 1]);
        if (m) fn(m, 0, m.length);
      }
    }
    function gridEach(f, fn) {
      const x0 = cell(BX0.a[f]), y0 = cell(BY0.a[f]), x1 = cell(BX1.a[f]), y1 = cell(BY1.a[f]);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 65536) {fn(-1); return;} // huge: kept in the "everywhere" list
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
      let n = 0;
      EVERY.length = 0; MORE.clear(); moved = 0;
      for (let f = 0; f < alive.length; f++) if (alive[f]) gridEach(f, k => {if (k === -1) EVERY.push(f); else n++;});
      const keys = new Float64Array(n), ids = new Int32Array(n);
      n = 0;
      for (let f = 0; f < alive.length; f++) if (alive[f]) gridEach(f, k => {if (k !== -1) {keys[n] = k; ids[n++] = f;}});
      const order = new Uint32Array(n);
      for (let k = 0; k < n; k++) order[k] = k;
      order.sort((a, b) => keys[a] - keys[b] || a - b);
      let cells = 0;
      for (let k = 0; k < n; k++) if (!k || keys[order[k]] !== keys[order[k - 1]]) cells++;
      KEYS = new Float64Array(cells); START = new Int32Array(cells + 1); IDS = new Int32Array(n);
      for (let k = 0, c = -1; k < n; k++) {
        const at = order[k];
        if (!k || keys[at] !== keys[order[k - 1]]) {KEYS[++c] = keys[at]; START[c] = k;}
        IDS[k] = ids[at];
      }
      START[cells] = n;
    }
    const gridStale = () => MORE.size + moved > Math.max(4096, KEYS.length >> 2);
    // ---- certificates
    function need(a, b) {
      const r = R.clearanceRule(a, b); if (!r) return null;
      return {r, g: X.clearanceGap(r, a.ck, b.ck)};
    }
    const relevant = (i, j) => featNet[i] !== featNet[j] && !(SPAN1.a[i] < SPAN0.a[j] || SPAN1.a[j] < SPAN0.a[i]);
    // Board order as far as the store knows it (seq of the item, then the feature's place in it);
    // violations() checks the real order and re-measures a pair whose order changed.
    const before = (i, j) => {const si = seq.get(featRow[i].id), sj = seq.get(featRow[j].id); return si < sj || si === sj && featOrd[i] < featOrd[j];};
    const NONE = 0xffff, bad = p => !(PF.a[p] & DEAD) && PL.a[p] + X.EPS < PG.a[p];
    // The exact distance (and closest point, in the stored orientation) of pair p.
    function exact(p, a, b) {
      const m = X.pieceGap(a, b, band);
      PL.a[p] = Math.min(m.d, band); PF.a[p] = m.d < band ? EXACT : 0;
      if (m.d < band) holdAt(p, m, false);
    }
    // Certify one candidate pair: store it unless its boxes alone prove a margin of SLACK. A pair no rule
    // matches is kept too (gap -Infinity, never a violation), so a rule edit that matches it later is
    // answered from the store.
    function certify(i, j) {
      if (!before(i, j)) [i, j] = [j, i];
      if (!relevant(i, j)) return;
      const bg = gapOf(i, j);
      if (bg >= band) return; // no certificate: distance >= reach + SLACK
      const a = feat(i), b = feat(j), n = need(a, b);
      const p = PA.push(i); PB.push(j); PL.push(0); PG.push(n ? n.g : -Infinity); PR.push(n ? ruleIndex.get(n.r) : NONE); PF.push(0); PQ.push(-1); NA.push(HEAD.a[i]); NB.push(HEAD.a[j]); HEAD.a[i] = HEAD.a[j] = p;
      if (!n || bg >= n.g) {PL.a[p] = Math.max(0, bg); stats.boxOnly++;} // the box gap is a proof, not exact
      else {exact(p, a, b); stats.narrow++; if (bad(p)) out = null;}
    }
    function recheck(p) {exact(p, feat(PA.a[p]), feat(PB.a[p])); stats.narrow++; stats.rechecked++;}
    function kill(p) {if (bad(p)) out = null; PF.a[p] |= DEAD;}
    function killPairs(f) {
      pairsOf(f, kill);
      HEAD.a[f] = -1;
    }
    // Local broad phase for an item's features against the grid.
    function query(fs) {
      stats.requeries++;
      for (const i of fs) {
        const seen = new Set();
        const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j !== i && !seen.has(j) && alive[j]) {seen.add(j); if (featRow[j].id === featRow[i].id && featOrd[j] < featOrd[i]) continue; if (gapOf(i, j) < band) certify(i, j);}}};
        cellsOf(i, band, visit);
        visit(EVERY, 0, EVERY.length);
      }
    }
    function featuresOf(item) {return features ? features.of(doc, defs, item, project).copper : X.extract(doc, defs, {items: [item], project, stackKeys}).copper;}
    function addFeatures(item, list) {
      const obj = new Map(), id = item.id;
      const fs = list.map((f, k) => {
        const n = alive.length; let o = obj.get(f.obj); if (o === undefined) obj.set(f.obj, o = objects++);
        own?.push(f); featRow.push(item); featOrd.push(k); featObj.push(o); featNet.push(f.net); SPAN0.push(f.span[0]); SPAN1.push(f.span[1]);
        BX0.push(f.box[0]); BY0.push(f.box[1]); BX1.push(f.box[2]); BY1.push(f.box[3]); HEAD.push(-1); alive.push(true); return n;
      });
      byItem.set(id, fs); drift.set(id, 0);
      if (indexed) for (const f of fs) gridAdd(f);
      return fs;
    }
    function removeItem(id) {
      for (const f of byItem.get(id) || []) {killPairs(f); gridRemove(f); alive[f] = false;}
      byItem.delete(id); drift.delete(id);
    }
    // ---- build: the board's copper features (extracted CHUNK items at a time), then the batch DRC's
    // broad phase at reach + SLACK over the grid, CHUNK features at a time.
    const list = doc.items.slice();
    for (let k = 0; k < list.length; k += CHUNK) {
      const part = list.slice(k, k + CHUNK), groups = features ? null : new Map();
      if (groups) for (const f of X.extract(doc, defs, {items: part, project, stackKeys}).copper) {let g = groups.get(f.id); if (!g) groups.set(f.id, g = []); g.push(f);}
      for (const i of part) {seq.set(i.id, nextSeq++); const g = groups ? groups.get(i.id) : featuresOf(i); if (g?.length) addFeatures(i, g);}
      pause(); yield; resume();
    }
    const featuresMs = work;
    {
      const sample = [], stride = Math.max(1, Math.floor(alive.length / 1024));
      for (let i = 0; i < alive.length; i += stride) sample.push(size0(i));
      sample.sort((a, b) => a - b); size = Math.max(sample[Math.floor(sample.length * .75)] || 0, reach, .05);
    }
    buildGrid();
    indexed = true;
    stats.candidates = 0;
    if (CR.length) {
      const n = alive.length, stamp = new Int32Array(n).fill(-1);
      for (let k = 0; k < n; k += CHUNK) {
        for (let i = k; i < Math.min(n, k + CHUNK); i++) {
          const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j > i && stamp[j] !== i) {stamp[j] = i; if (gapOf(i, j) < band) {stats.candidates++; certify(i, j);}}}};
          cellsOf(i, band, visit); visit(EVERY, 0, EVERY.length);
        }
        pause(); yield; resume();
      }
    }
    for (const column of [PA, PB, PL, PG, PR, PF, PQ, QX, QY, QD, HEAD, NA, NB, SPAN0, SPAN1, BX0, BY0, BX1, BY1]) column.fit();
    if (features) {violations(); own = null;} // (the results of the whole board read a feature for each)
    pause();
    const build = {ms: work, featuresMs, pairsMs: work - featuresMs};

    // ---- edits
    // changed: ids of items whose content changed (the undo journal's ids); items: id -> item (missing
    // = deleted). Item order: a new item goes last (as an added object does); violations() re-checks it.
    let tiesChanged = false;
    function update(changed, items) {
      const t = performance.now(), was = {...stats};
      tiesChanged = false;
      for (const id of changed) {
        const item = items.get(id), old = byItem.get(id);
        if (tiePart(item) || ties?.has(id)) {ties = NT()?.drcTies?.(doc, defs) || null; out = null; tiesChanged = true;}
        if (item && !seq.has(id)) seq.set(id, nextSeq++);
        if (!item) {if (old) removeItem(id); seq.delete(id); continue;}
        if (!old) {const list = featuresOf(item); if (list.length) query(addFeatures(item, list)); continue;}
        const next = featuresOf(item);
        let d = next.length === old.length ? 0 : Infinity;
        for (let k = 0; k < next.length && d < Infinity; k++) {const a = feat(old[k]); if (shape(a) !== shape(next[k])) d = Infinity; else d = Math.max(d, displacement(a, next[k]));}
        const total = (drift.get(id) || 0) + d;
        if (d === Infinity || total > slack / 4) {removeItem(id); if (next.length) query(addFeatures(item, next)); continue;}
        drift.set(id, total);
        const unchanged = d === 0 && next.every(({box}, k) => box[0] === BX0.a[old[k]] && box[1] === BY0.a[old[k]] && box[2] === BX1.a[old[k]] && box[3] === BY1.a[old[k]]);
        for (let k = 0; k < old.length; k++) {
          if (!unchanged) gridRemove(old[k]);
          featRow[old[k]] = item; setBox(old[k], next[k].box); if (own) own[old[k]] = next[k];
          if (!unchanged) gridAdd(old[k]);
        }
        if (unchanged && !scoped) {
          // Results are reported in board order, which can change even when copper does not.
          if (out && old.some(f => pairsOf(f, bad))) out = null;
          continue;
        }
        // An authored field can change the winning rule without moving copper.
        // A moved feature also updates the distance bound. Keep exact distances for unchanged pairs.
        const touched = new Set();
        for (const f of old) pairsOf(f, p => {touched.add(p);});
        for (const p of touched) {
          const n = need(feat(PA.a[p]), feat(PB.a[p])), was = bad(p);
          stats.resolved++;
          PG.a[p] = n ? n.g : -Infinity; PR.a[p] = n ? ruleIndex.get(n.r) : NONE;
          if (!unchanged) {
            // Both ends on this item (pads of one part on different nets): the gap can close by 2d.
            PL.a[p] = Math.max(0, PL.a[p] - d * ((featRow[PA.a[p]].id === id) + (featRow[PB.a[p]].id === id))); PF.a[p] &= ~EXACT;
          }
          if (!(PF.a[p] & EXACT) && PL.a[p] < PG.a[p] + 1e-9) recheck(p);
          else if (!unchanged) stats.advanced++;
          if (was || bad(p)) out = null;
        }
      }
      if (gridStale()) buildGrid();
      return {ms: performance.now() - t, narrow: stats.narrow - was.narrow, rechecked: stats.rechecked - was.rechecked, advanced: stats.advanced - was.advanced, requeries: stats.requeries - was.requeries, resolved: stats.resolved - was.resolved};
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
      for (let p = 0; p < PA.n; p++) {
        if (PF.a[p] & DEAD) continue;
        const a = feat(PA.a[p]), b = feat(PB.a[p]), r = c.clearanceRule(a, b);
        if (!r) {PG.a[p] = -Infinity; PR.a[p] = NONE; arithmetic++; continue;}
        const g = X.clearanceGap(r, a.ck, b.ck);
        PG.a[p] = g; PR.a[p] = idx2.get(r);
        if (PF.a[p] & EXACT || PL.a[p] >= g) arithmetic++; else {exact(p, a, b); narrow++; stats.narrow++;}
      }
      R = c; CR = CR2; set = c.set; scoped = readsSubject(CR); ruleIndex = idx2; rules = next; drcReach = reach2; out = null;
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
      const pos = new Map();
      if (!ids.size) return pos;
      const list = doc.items;
      // For a sparse local result, confirm the saved positions directly. Inserts, deletes and
      // reorders can shift them, even when the edited item's own copper is unchanged.
      if (ids.size * 4 < list.length) {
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
    // The batch DRC's broad phase visits "big" features (boxes over 4096 grid cells) first in their pairs;
    // its grid size follows the board's feature sizes, so it is worked out only when a violation could hold one.
    function bigTest(list) {
      const s0 = Math.max(drcReach, .05), cells = (f, s) => (Math.floor(BX1.a[f] / s) - Math.floor(BX0.a[f] / s) + 1) * (Math.floor(BY1.a[f] / s) - Math.floor(BY0.a[f] / s) + 1);
      if (!list.some(p => cells(PA.a[p], s0) > 4096 || cells(PB.a[p], s0) > 4096)) return () => false;
      const order = [], pos = positions(new Set(byItem.keys()));
      for (const [id, fs] of byItem) order.push([pos.get(id) ?? Infinity, fs]);
      order.sort((a, b) => a[0] - b[0]);
      const F = order.flatMap(x => x[1]), n = F.length, sample = [], stride = Math.max(1, Math.floor(n / 1024));
      for (let i = 0; i < n; i += stride) sample.push(size0(F[i]));
      sample.sort((a, b) => a - b);
      const s = Math.max(sample[Math.floor(sample.length * .75)] || 0, drcReach, .05);
      return f => cells(f, s) > 4096;
    }
    // Violations in WaffleRules.drc's shape: pairs whose exact distance is below the gap, the closest per
    // object pair, measured in board order.
    function violations() {
      if (out) return out;
      const hits = [];
      for (let p = 0; p < PA.n; p++) if (bad(p) && !(ties && ties.skip(feat(PA.a[p]), feat(PB.a[p])))) hits.push(p);
      return out = format(hits);
    }
    // The results that involve these items (every pair of their objects): what an edit of them changed,
    // unless it changed net ties (then null: take violations()).
    function violationsFor(ids) {
      if (tiesChanged) return null;
      const hits = [], seen = new Set();
      for (const id of ids) for (const f of byItem.get(id) || []) pairsOf(f, p => {
        if (seen.has(p)) return; seen.add(p);
        if (bad(p) && !(ties && ties.skip(feat(PA.a[p]), feat(PB.a[p])))) hits.push(p);
      });
      return format(hits);
    }
    function format(hits) {
      const ids = new Set();
      for (const p of hits) {ids.add(featRow[PA.a[p]].id); ids.add(featRow[PB.a[p]].id);}
      const pos = positions(ids), big = hits.length ? bigTest(hits) : null;
      // Board order of a feature as one number (item position, then its place in the item).
      const order = f => pos.get(featRow[f].id) * 65536 + featOrd[f];
      const best = new Map();
      for (const p of hits) {
        let i = PA.a[p], j = PB.a[p];
        const bi = big(i), bj = big(j);
        // The batch DRC's visit: a big feature first when only one is big, else board order.
        const swap = bi !== bj ? bj : order(j) < order(i);
        if (swap) [i, j] = [j, i];
        if (!(PF.a[p] & AT) || !(PF.a[p] & SWAP) !== !swap) {
          // Measured in the other orientation: measure again as the batch DRC does (location, last bits).
          holdAt(p, X.pieceGap(feat(i), feat(j), PG.a[p]), swap);
        }
        const q = PQ.a[p], d = QD.a[q];
        if (!(d + X.EPS < PG.a[p])) continue;
        // One result per object pair (a pad, a whole track): the closest, the first visited on a tie.
        const oa = featObj[i], ob = featObj[j], k = Math.min(oa, ob) * 67108864 + Math.max(oa, ob);
        const v1 = (bi || bj ? 1 : 0), v2 = order(i), v3 = order(j), v = best.get(k);
        if (!v || d < v.d || d === v.d && (v1 < v.v1 || v1 === v.v1 && (v2 < v.v2 || v2 === v.v2 && v3 < v.v3))) best.set(k, {p, i, j, d, v1, v2, v3});
      }
      const list = [...best.values()].sort((x, y) => x.v1 - y.v1 || x.v2 - y.v2 || x.v3 - y.v3);
      const ruleSets = !!set.ruleSets, ruleSetOf = AR().ruleSetOf;
      const out = new Array(list.length);
      for (let n = 0; n < list.length; n++) {
        const {p, i, j, d} = list[n], a = feat(i), b = feat(j), r = CR[PR.a[p]], q = PQ.a[p], at = PF.a[p] & NO_POINT ? null : [QX.a[q], QY.a[q]];
        // WaffleRules.drc's fields, in its order.
        const o = {type: r.type, ruleId: r.id, ruleName: r.name, source: r.label || r.name};
        if (ruleSets) o.ruleSet = ruleSetOf(r);
        o.id = a.id; o.otherId = b.id; o.title = a.label + " ↔ " + b.label; o.actual = d; o.required = PG.a[p]; o.limit = "min"; o.at = at; o.otherAt = at;
        if (r.objects) o.kinds = [a.ck, b.ck];
        out[n] = o;
      }
      return out;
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
      let live = 0, adj = 0; for (let p = 0; p < PA.n; p++) if (!(PF.a[p] & DEAD)) live++;
      for (let f = 0; f < alive.length; f++) pairsOf(f, () => {adj++;});
      return {pairs: PA.n, live, features: alive.length, packedBytes: live * 15 + adj * 4 + alive.length * 4, bytes: PA.bytes + PB.bytes + PL.bytes + PG.bytes + PR.bytes + PF.bytes + PQ.bytes + QX.bytes + QY.bytes + QD.bytes + HEAD.bytes + NA.bytes + NB.bytes};
    }
    return {update, bind, setRules, violations, violationsFor, relabel, memory, stats, build, reach, slack, version: VERSION, size: () => alive.length, pairs: () => PA.n};
  }
  return {create, building, supports, isPair, displacement, VERSION};
})();
