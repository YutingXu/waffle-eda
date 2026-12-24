"use strict";
// Margin certificates for copper-to-copper Clearance (lazy, with
// drc-view.js). The online DRC keeps one store per open board.
//
// A certificate is a pair of copper features of different nets on a common layer whose boxes are nearer than
// REACH, the largest gap a Clearance rule has asked for since the store was built: any other pair keeps every
// rule. It holds the rule and gap the pair must keep, and the pair's distance: measured when the boxes are nearer
// than that gap, else the gap between the boxes, a lower bound that keeps it.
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
  // A column in pages of PAGE rows: it grows by a page and never copies its rows (a copied column stays
  // in memory beside the new one until the next collection).
  const BITS = 13, PAGE = 1 << BITS, IN = PAGE - 1;
  class Column {
    constructor(T) {this.T = T; this.pages = []; this.n = 0;}
    push(v) {const n = this.n++; if (!(n & IN)) this.pages.push(new this.T(PAGE)); this.pages[n >> BITS][n & IN] = v; return n;}
    at(n) {return this.pages[n >> BITS][n & IN];}
    set(n, v) {this.pages[n >> BITS][n & IN] = v;}
    get bytes() {return this.n * this.T.BYTES_PER_ELEMENT;}
  }
  // What a certificate reads of a feature. Rule scopes can also read authored fields on the item, even when its
  // feature is unchanged.
  const shape = f => f.net + "|" + f.span[0] + "," + f.span[1] + "|" + f.ck + "|" + f.kind + "|" + (f.component ?? "") + "|" + (f.layer ?? "") + "|" + (f.pin ?? "") +
    "|" + (f.drill ?? "") + "|" + (f.diameter ?? "") + "|" + (f.width ?? "") + "|" + (f.padKind ?? "") + "|" + f.label + "|" + f.id;
  const points = (a, b) => a.length === b.length && a.every((v, k) => v[0] === b[k][0] && v[1] === b[k][1]);
  // What pieceGap reads: the core and its radius, and where a pad's drill is (its size is in shape(), and a via's
  // is at its core).
  const NONE = [];
  const sameCopper = (a, b) => a.pieces || b.pieces ? a.pieces?.length === b.pieces?.length && a.pieces.every((q, k) => sameCopper(q, b.pieces[k])) :
    a.radius === b.radius && points(a.core, b.core) && points(a.boreAxis || NONE, b.boreAxis || NONE);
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
  function* building(doc, defs, rules, {slack = .5, project = null, features = null, stackKeys = {}} = {}) {
    const X = K();
    let work = 0, t0 = performance.now();
    const pause = () => {work += performance.now() - t0;}, resume = () => {t0 = performance.now();};
    const compile = rules => AR().compiled(doc,{rules,project,defs});
    const readsSubject = rules => rules.some(r => !X.allScope(r.scope) || !X.allScope(r.scope2));
    let R = compile(rules), set = R.set, CR = R.byType.clearance, scoped = readsSubject(CR);
    const reach = Math.max(0, ...CR.map(X.clearanceMax)), band = reach + slack;
    let drcReach = reach, held = reach;
    // Per feature: its item's row, its place in the item, its object (pad, track: the batch DRC reports one
    // result per object pair), its net, copper span and box, its pairs, and whether it is current.
    const featRow = [], featOrd = [], featObj = [], featNet = [], alive = [], SPAN0 = new Column(Int16Array), SPAN1 = new Column(Int16Array);
    const BX0 = new Column(Float64Array), BY0 = new Column(Float64Array), BX1 = new Column(Float64Array), BY1 = new Column(Float64Array);
    let own = [];
    // The items that print text on copper, by id. What a text prints is not its row's alone (another object's field, the
    // board's name, a project parameter, a font), so what its row gave when it was read cannot be asked for again: with
    // a feature table the store keeps these items' features (kept: feature -> it).
    // key: what those texts print, read without making their features (WafflePCBText.inkKey).
    const texts = new Map(), kept = new Map(), T = globalThis.WafflePCBText, onCopper = l => X.copperIndex(l) != null;
    const inkKey = item => item.kind === "label" || item.kind === "part" ? T?.inkKey(item, doc, project, defs, onCopper) : undefined;
    let lettering = T?.lettering();
    const follow = item => {const key = inkKey(item); if (key !== undefined) texts.set(item.id, {item, key}); else texts.delete(item.id);};
    const size0 = f => Math.max(BX1.at(f) - BX0.at(f), BY1.at(f) - BY0.at(f));
    // Feature f, as it was when the store last read its item.
    const feat = f => own ? own[f] : kept.get(f) ?? features.of(doc, defs, featRow[f], project).copper[featOrd[f]];
    const gapOf = (i, j) => Math.max(BX0.at(i) - BX1.at(j), BX0.at(j) - BX1.at(i), BY0.at(i) - BY1.at(j), BY0.at(j) - BY1.at(i));
    let objects = 0;
    const byItem = new Map(), seq = new Map(), spare = [];
    let nextSeq = 0, free = -1;
    // Pairs (structure of arrays): feature indices (lower board order first when certified), distance
    // lower bound, what is required of it (PV: a place in GAP and RULE), flags; for a pair measured exactly, the
    // place (PQ) of its closest point and distance in QX, QY, QD (taken when it is first measured, kept with the pair).
    const PA = new Column(Int32Array), PB = new Column(Int32Array), PL = new Column(Float64Array), PV = new Column(Int32Array), PF = new Column(Uint8Array);
    const PQ = new Column(Int32Array), QX = new Column(Float64Array), QY = new Column(Float64Array), QD = new Column(Float64Array);
    // Each feature's pairs, a list threaded through the pairs both ways: its first pair (HEAD), and each pair's
    // next and previous pair of its first feature (NA, LA) and of its second (NB, LB). A pair let go is taken out of
    // both without a walk (a plane has a pair for every via through it) and its row is used again (free: the first
    // such row, threaded through NA), as a feature's place is (spare).
    const HEAD = new Column(Int32Array), NA = new Column(Int32Array), NB = new Column(Int32Array), LA = new Column(Int32Array), LB = new Column(Int32Array);
    // The required gap and the rule's place in CR, one entry for each pair of them the board has: a rule set asks for
    // few gaps. The first is of a pair no rule matches.
    let GAP = [-Infinity], RULE = [-1], places = new Map();
    function required(rule, gap) {
      let of = places.get(rule);
      if (!of) places.set(rule, of = new Map());
      let v = of.get(gap);
      if (v === undefined) {of.set(gap, v = GAP.length); GAP.push(gap); RULE.push(rule);}
      return v;
    }
    const nextOf = (p, f) => PA.at(p) === f ? NA.at(p) : NB.at(p);
    const setNext = (p, f, n) => {if (PA.at(p) === f) NA.set(p, n); else NB.set(p, n);};
    const setPrev = (p, f, n) => {if (PA.at(p) === f) LA.set(p, n); else LB.set(p, n);};
    // fn(p) for each pair of feature f, in the list's order; true from fn stops.
    function pairsOf(f, fn) {
      for (let p = HEAD.at(f); p >= 0; p = nextOf(p, f)) if (fn(p)) return true;
      return false;
    }
    function unlink(p, f) {
      const next = nextOf(p, f), prev = PA.at(p) === f ? LA.at(p) : LB.at(p);
      if (prev < 0) HEAD.set(f, next); else setNext(prev, f, next);
      if (next >= 0) setPrev(next, f, prev);
    }
    function link(p, f) {
      const next = HEAD.at(f);
      setNext(p, f, next); setPrev(p, f, -1); HEAD.set(f, p);
      if (next >= 0) setPrev(next, f, p);
    }
    function newPair(i, j) {
      let p = free;
      if (p < 0) {p = PA.push(i); PB.push(j); PL.push(0); PV.push(0); PF.push(0); PQ.push(-1); NA.push(-1); NB.push(-1); LA.push(-1); LB.push(-1);}
      else {free = NA.at(p); PA.set(p, i); PB.set(p, j); PF.set(p, 0);}
      link(p, i); link(p, j);
      return p;
    }
    function holdAt(p, m, swapped) {
      let q = PQ.at(p);
      if (q < 0) {PQ.set(p, q = QX.push(0)); QY.push(0); QD.push(0);}
      if (m.at) {QX.set(q, m.at[0]); QY.set(q, m.at[1]);}
      QD.set(q, m.d);
      PF.set(p, PF.at(p) & ~(SWAP | NO_POINT) | AT | (swapped ? SWAP : 0) | (m.at ? 0 : NO_POINT));
    }
    let ruleIndex = new Map(CR.map((r, k) => [r, k]));
    const stats = {narrow: 0, boxOnly: 0, requeries: 0, arithmetic: 0, resolved: 0, candidates: 0};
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
      const x0 = cell(BX0.at(f) - grow), y0 = cell(BY0.at(f) - grow), x1 = cell(BX1.at(f) + grow), y1 = cell(BY1.at(f) + grow);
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
      const x0 = cell(BX0.at(f)), y0 = cell(BY0.at(f)), x1 = cell(BX1.at(f)), y1 = cell(BY1.at(f));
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
    const relevant = (i, j) => featNet[i] !== featNet[j] && !(SPAN1.at(i) < SPAN0.at(j) || SPAN1.at(j) < SPAN0.at(i));
    // Board order as far as the store knows it (seq of the item, then the feature's place in it);
    // violations() checks the real order and re-measures a pair whose order changed.
    const before = (i, j) => {const si = seq.get(featRow[i].id), sj = seq.get(featRow[j].id); return si < sj || si === sj && featOrd[i] < featOrd[j];};
    const bad = p => !(PF.at(p) & DEAD) && PL.at(p) + X.EPS < GAP[PV.at(p)];
    // The exact distance (and closest point, in the stored orientation) of pair p.
    function exact(p, a, b) {
      const m = X.pieceGap(a, b, band);
      PL.set(p, Math.min(m.d, band)); PF.set(p, m.d < band ? EXACT : 0);
      if (m.d < band) holdAt(p, m, false);
    }
    // The rule and gap of pair p under rules c again (index: each Clearance rule's place in them). It is measured, and
    // true returned, when its bound does not keep the gap.
    function resolve(p, c, index) {
      const a = feat(PA.at(p)), b = feat(PB.at(p)), r = c.clearanceRule(a, b), g = r ? X.clearanceGap(r, a.ck, b.ck) : -Infinity;
      PV.set(p, r ? required(index.get(r), g) : 0);
      if (PF.at(p) & EXACT || PL.at(p) >= g) return false;
      exact(p, a, b); stats.narrow++;
      return true;
    }
    // Certify one candidate pair (its boxes nearer than held). A pair no rule matches is kept too (gap -Infinity,
    // never a violation), so a rule edit that matches it later is answered from the store.
    function certify(i, j) {
      if (!before(i, j)) [i, j] = [j, i];
      if (!relevant(i, j)) return;
      const p = newPair(i, j);
      PL.set(p, gapOf(i, j)); // a proof, not exact
      if (!resolve(p, R, ruleIndex)) stats.boxOnly++; else if (bad(p)) out = null;
    }
    function killPairs(f) {
      for (let p = HEAD.at(f), next; p >= 0; p = next) {
        next = nextOf(p, f);
        unlink(p, PA.at(p) === f ? PB.at(p) : PA.at(p));
        if (bad(p)) out = null;
        PF.set(p, DEAD); NA.set(p, free); free = p;
      }
      HEAD.set(f, -1);
    }
    // Local broad phase for an item's features against the grid.
    function query(fs) {
      stats.requeries++;
      for (const i of fs) {
        const seen = new Set();
        const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j !== i && !seen.has(j) && alive[j]) {seen.add(j); if (featRow[j].id === featRow[i].id && featOrd[j] < featOrd[i]) continue; if (gapOf(i, j) < held) certify(i, j);}}};
        cellsOf(i, held, visit);
        visit(EVERY, 0, EVERY.length);
      }
    }
    // The broad phase of the whole board at held, CHUNK features at a time: every pair the store does not have yet.
    function* pairPass() {
      const count = alive.length, stamp = new Int32Array(count).fill(-1);
      for (let k = 0; k < count; k += CHUNK) {
        for (let i = k; i < Math.min(count, k + CHUNK); i++) {
          if (!alive[i]) continue;
          pairsOf(i, p => {stamp[PA.at(p) === i ? PB.at(p) : PA.at(p)] = i;});
          const visit = (c, from, to) => {for (let n = from; n < to; n++) {const j = c[n]; if (j > i && stamp[j] !== i && alive[j]) {stamp[j] = i; if (gapOf(i, j) < held) {stats.candidates++; certify(i, j);}}}};
          cellsOf(i, held, visit); visit(EVERY, 0, EVERY.length);
        }
        yield;
      }
    }
    function featuresOf(item) {return features ? features.of(doc, defs, item, project).copper : X.extract(doc, defs, {items: [item], project, stackKeys}).copper;}
    const place = () => {SPAN0.push(0); SPAN1.push(0); BX0.push(0); BY0.push(0); BX1.push(0); BY1.push(0); return HEAD.push(-1);};
    function addFeatures(item, list) {
      const obj = new Map(), id = item.id;
      const fs = list.map((f, k) => {
        let o = obj.get(f.obj); if (o === undefined) obj.set(f.obj, o = objects++);
        const n = spare.pop() ?? place();
        if (own) own[n] = f;
        if (features && texts.has(id)) kept.set(n, f);
        featRow[n] = item; featOrd[n] = k; featObj[n] = o; featNet[n] = f.net; SPAN0.set(n, f.span[0]); SPAN1.set(n, f.span[1]);
        BX0.set(n, f.box[0]); BY0.set(n, f.box[1]); BX1.set(n, f.box[2]); BY1.set(n, f.box[3]); alive[n] = true; return n;
      });
      byItem.set(id, fs);
      if (indexed) for (const f of fs) gridAdd(f);
      return fs;
    }
    function removeItem(id) {
      for (const f of byItem.get(id) || []) {killPairs(f); gridRemove(f); alive[f] = false; kept.delete(f); spare.push(f);}
      byItem.delete(id);
    }
    // ---- build: the board's copper features (extracted CHUNK items at a time), then the batch DRC's
    // broad phase over the grid.
    const list = doc.items.slice();
    for (let k = 0; k < list.length; k += CHUNK) {
      const part = list.slice(k, k + CHUNK), groups = features ? null : new Map();
      if (groups) for (const f of X.extract(doc, defs, {items: part, project, stackKeys}).copper) {let g = groups.get(f.id); if (!g) groups.set(f.id, g = []); g.push(f);}
      for (const i of part) {seq.set(i.id, nextSeq++); follow(i); const g = groups ? groups.get(i.id) : featuresOf(i); if (g?.length) addFeatures(i, g);}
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
    if (CR.length) for (const _ of pairPass()) {pause(); yield; resume();}
    if (features) {violations(); own = null;} // (the results of the whole board read a feature for each)
    pause();
    const build = {ms: work, featuresMs, pairsMs: work - featuresMs};

    // ---- edits
    const differs = (old, next) => next.length !== old.length || next.some((f, k) => !same(feat(old[k]), f));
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
      tiesChanged = false;
      lettering = T?.lettering();
      for (const id of changed) {
        const item = items.get(id), old = byItem.get(id);
        if (tiePart(item) || ties?.has(id)) {ties = NT()?.drcTies?.(doc, defs) || null; out = null; tiesChanged = true;}
        if (item && !seq.has(id)) seq.set(id, nextSeq++);
        if (!item) {if (old) removeItem(id); seq.delete(id); texts.delete(id); continue;}
        follow(item);
        if (!old) {const list = featuresOf(item); if (list.length) query(addFeatures(item, list)); continue;}
        const next = featuresOf(item);
        if (differs(old, next)) {removeItem(id); if (next.length) query(addFeatures(item, next)); continue;}
        // The copper is the same, and so are its pairs. Results are reported in board order, which can change, and an
        // authored field can change the rule a pair is under.
        for (let k = 0; k < old.length; k++) {featRow[old[k]] = item; if (own) own[old[k]] = next[k]; if (kept.has(old[k])) kept.set(old[k], next[k]);}
        const pairs = new Set();
        for (const f of old) pairsOf(f, p => {if (scoped || bad(p)) pairs.add(p);});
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
      GAP = [-Infinity]; RULE = [-1]; places = new Map();
      const ask = p => {if (resolve(p, c, idx2)) narrow++; else arithmetic++;};
      if (own) {for (let p = 0; p < PA.n; p++) if (!(PF.at(p) & DEAD)) ask(p);}
      else {
        // By cell of the grid, so that the feature table still holds what a pair reads; then the features not in a cell.
        const seen = new Uint8Array(alive.length);
        const each = f => {
          if (seen[f]) return;
          seen[f] = 1;
          pairsOf(f, p => {if (PA.at(p) === f) ask(p);});
        };
        IDS.forEach(each);
        for (let f = 0; f < alive.length; f++) each(f);
      }
      R = c; CR = CR2; set = c.set; scoped = readsSubject(CR); ruleIndex = idx2; rules = next; drcReach = reach2; out = null;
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
      const s0 = Math.max(drcReach, .05), cells = (f, s) => (Math.floor(BX1.at(f) / s) - Math.floor(BX0.at(f) / s) + 1) * (Math.floor(BY1.at(f) / s) - Math.floor(BY0.at(f) / s) + 1);
      if (!list.some(p => cells(PA.at(p), s0) > 4096 || cells(PB.at(p), s0) > 4096)) return () => false;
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
      for (let p = 0; p < PA.n; p++) if (bad(p) && !(ties && ties.skip(feat(PA.at(p)), feat(PB.at(p))))) hits.push(p);
      return out = format(hits);
    }
    // The results that involve these items (every pair of their objects): what an edit of them changed,
    // unless it changed net ties (then null: take violations()).
    function violationsFor(ids) {
      if (tiesChanged) return null;
      const hits = [], seen = new Set();
      for (const id of ids) for (const f of byItem.get(id) || []) pairsOf(f, p => {
        if (seen.has(p)) return; seen.add(p);
        if (bad(p) && !(ties && ties.skip(feat(PA.at(p)), feat(PB.at(p))))) hits.push(p);
      });
      return format(hits);
    }
    function format(hits) {
      const ids = new Set();
      for (const p of hits) {ids.add(featRow[PA.at(p)].id); ids.add(featRow[PB.at(p)].id);}
      const pos = positions(ids), big = hits.length ? bigTest(hits) : null;
      // Board order of a feature as one number (item position, then its place in the item).
      const order = f => pos.get(featRow[f].id) * 65536 + featOrd[f];
      const best = new Map();
      for (const p of hits) {
        let i = PA.at(p), j = PB.at(p);
        const bi = big(i), bj = big(j);
        // The batch DRC's visit: a big feature first when only one is big, else board order.
        const swap = bi !== bj ? bj : order(j) < order(i);
        if (swap) [i, j] = [j, i];
        if (!(PF.at(p) & AT) || !(PF.at(p) & SWAP) !== !swap) {
          // Measured in the other orientation: measure again as the batch DRC does (location, last bits).
          holdAt(p, X.pieceGap(feat(i), feat(j), GAP[PV.at(p)]), swap);
        }
        const q = PQ.at(p), d = QD.at(q);
        if (!(d + X.EPS < GAP[PV.at(p)])) continue;
        // One result per object pair (a pad, a whole track): the closest, the first visited on a tie.
        const oa = featObj[i], ob = featObj[j], k = Math.min(oa, ob) * 67108864 + Math.max(oa, ob);
        const v1 = (bi || bj ? 1 : 0), v2 = order(i), v3 = order(j), v = best.get(k);
        if (!v || d < v.d || d === v.d && (v1 < v.v1 || v1 === v.v1 && (v2 < v.v2 || v2 === v.v2 && v3 < v.v3))) best.set(k, {p, i, j, d, v1, v2, v3});
      }
      const list = [...best.values()].sort((x, y) => x.v1 - y.v1 || x.v2 - y.v2 || x.v3 - y.v3);
      const ruleSets = !!set.ruleSets, ruleSetOf = AR().ruleSetOf;
      const out = new Array(list.length);
      for (let n = 0; n < list.length; n++) {
        const {p, i, j, d} = list[n], a = feat(i), b = feat(j), r = CR[RULE[PV.at(p)]], q = PQ.at(p), at = PF.at(p) & NO_POINT ? null : [QX.at(q), QY.at(q)];
        // WaffleRules.drc's fields, in its order.
        const o = {type: r.type, ruleId: r.id, ruleName: r.name, source: r.label || r.name};
        if (ruleSets) o.ruleSet = ruleSetOf(r);
        o.id = a.id; o.otherId = b.id; o.title = a.label + " ↔ " + b.label; o.actual = d; o.required = GAP[PV.at(p)]; o.limit = "min"; o.at = at; o.otherAt = at; o.subject = X.subjectNets(a, b);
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
      let live = 0, adj = 0; for (let p = 0; p < PA.n; p++) if (!(PF.at(p) & DEAD)) live++;
      for (let f = 0; f < alive.length; f++) pairsOf(f, () => {adj++;});
      return {pairs: PA.n, live, gaps: GAP.length, features: alive.length, packedBytes: live * 15 + adj * 4 + alive.length * 4, bytes: PA.bytes + PB.bytes + PL.bytes + PV.bytes + PF.bytes + PQ.bytes + QX.bytes + QY.bytes + QD.bytes + HEAD.bytes + NA.bytes + NB.bytes + LA.bytes + LB.bytes};
    }
    return {update, changedTexts, bind, setRules, violations, violationsFor, relabel, memory, stats, build, reach, slack, version: VERSION, size: () => alive.length, pairs: () => PA.n};
  }
  return {create, building, supports, isPair, VERSION};
})();
