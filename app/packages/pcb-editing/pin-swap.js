"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Pin and gate swapping on boards, Altium-style (Tools › Pin/Part Swapping), with
// back-annotation to the schematic through the reverse ECO.
//
// Equivalence comes from the library definition:
//   pin swap   pins of one symbol with the same `swapGroup` (alias `pinGroup`, set in the
//              symbol editor's pin table, column "Swap") and the same gate are interchangeable.
//   gate swap  gates (units) of a multi-gate symbol are equivalent when their pins sit at the
//              same positions with the same electrical types (U1A ↔ U1B of a dual op amp),
//              unless symbol.gateSwap === false. symbol.swapGates [[1,2],[3,4]] limits the groups.
//
// On the board a swap exchanges the pads' nets (part.pinNets). Copper on a swapped pad that
// dead-ends there follows the pad to its new net; copper that leads on to other pads is
// unrouted (removed) so no short is left behind. In the same undo step the schematic is
// updated through WaffleECO (direction "sch", actions gateSwap and pinSwap, which this module
// registers with WaffleECO.extendSch): gate swaps exchange the gates' units, pin swaps move the
// wire ends, labels and ports at the two pins, then check the result with the connectivity.
//
// The optimiser (Automatic Net/Pin Optimizer) proposes swaps that shorten the ratsnest and
// remove crossings, per swap group and per pair of equivalent gates, as a reviewable list.
//
// Pure API (tests): info(def), peers(def, n, part), gatePairs(def, u1, u2, part), planPin, planGate,
// applyBoard(board, defs, plan), optimise(board, defs, o), applyPlans(project, board, defs, plans),
// ecoPlanner(cx, add, h), sch handlers SCH.pinSwap / SCH.gateSwap, register().
globalThis.WafflePinSwap = (() => {
  const A = () => globalThis.Waffle;
  const {copperSpan} = WaffleConnectivity;
  const TOL = 1e-6;
  const groupOf = p => { const g = p?.swapGroup ?? p?.pinGroup; return g == null || String(g).trim() === "" ? null : String(g).trim(); };
  const unitOf = p => A().unitOf(p) || 1;
  const letter = u => u <= 26 ? String.fromCharCode(64 + u) : "#" + u;
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const fail = m => { throw Error(m); };
  // part: the placed part, as its footprint may map the pins to other pads than the definition's own does.
  const padsOfPin = (def, n, part) => A().padsForPin(def, n, part);
  const pinOfPad = (def, n, part) => A().pinForPad(def, n, part);

  // ------------------------------------------------------------------ library equivalence
  const infos = new WeakMap();
  function info(def) {
    const sym = def?.symbol;
    if (!sym) return {pins: new Map(), groups: new Map(), gateGroups: [], swappable: false, pairs: () => []};
    const parts = A().unitCount(def) || 1;
    let I = infos.get(sym);
    if (I && I.n === sym.pins?.length && I.parts === parts) return I;
    const pins = new Map();
    for (const p of sym.pins || []) if (p.number != null && p.number !== "" && !(p.alt === true && (sym.pins || []).some(q => q !== p && !q.alt && String(q.number) === String(p.number) && (q.part || 0) === (p.part || 0))))
      pins.set(String(p.number), {number: String(p.number), name: p.name || "", part: p.part > 0 ? p.part : 0, group: groupOf(p), x: p.x, y: p.y, electrical: p.electrical});
    const groups = new Map();
    for (const p of pins.values()) if (p.group) { const k = p.part + "|" + p.group; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p.number); }
    for (const [k, v] of groups) if (v.length < 2) groups.delete(k);
    const sig = new Map();
    const pos = p => Math.round(p.x * 1000) + "," + Math.round(p.y * 1000);
    if (parts > 1 && sym.gateSwap !== false) for (let u = 1; u <= parts; u++) {
      const list = [...pins.values()].filter(p => p.part === u).map(p => pos(p) + ":" + (p.electrical ?? "")).sort();
      if (list.length) { const s = list.join(";"); if (!sig.has(s)) sig.set(s, []); sig.get(s).push(u); }
    }
    let gateGroups = [...sig.values()].filter(g => g.length > 1);
    if (Array.isArray(sym.swapGates)) {
      const allowed = sym.swapGates.map(g => new Set(g.map(Number)));
      gateGroups = gateGroups.flatMap(g => allowed.map(a => g.filter(u => a.has(u))).filter(x => x.length > 1));
    }
    const cache = new Map();
    function pairs(u1, u2) {
      const k = u1 + "/" + u2; if (cache.has(k)) return cache.get(k);
      if (!gateGroups.some(g => g.includes(u1) && g.includes(u2)) || u1 === u2) { cache.set(k, []); return []; }
      const b = new Map([...pins.values()].filter(p => p.part === u2).map(p => [pos(p), p.number]));
      const out = [...pins.values()].filter(p => p.part === u1).map(p => [p.number, b.get(pos(p))]).filter(x => x[1]);
      cache.set(k, out); return out;
    }
    I = {n: sym.pins?.length, pins, groups, gateGroups, parts, pairs, swappable: groups.size > 0 || gateGroups.length > 0};
    infos.set(sym, I);
    return I;
  }
  function peers(def, n, part) {
    const I = info(def), s = String(n), pin = pinOfPad(def, s, part), p = pin != null ? I.pins.get(pin) : null;
    if (!p?.group) return [];
    const sameGroup = (I.groups.get(p.part + "|" + p.group) || []).filter(x => x !== p.number);
    const myPads = padsOfPin(def, pin, part), idx = myPads.indexOf(s);
    if (idx < 0) return [];
    return sameGroup.map(other => { const ps = padsOfPin(def, other, part); return ps.length === myPads.length ? ps[idx] : null; }).filter(Boolean);
  }
  function gatePairs(def, u1, u2, part) {
    return info(def).pairs(u1, u2).flatMap(([a, b]) => {
      const as = padsOfPin(def, a, part), bs = padsOfPin(def, b, part);
      return as.length === bs.length ? as.map((x, k) => [x, bs[k]]) : [];
    });
  }
  const gateOf = (def, n, part) => {
    const pin = pinOfPad(def, n, part);
    return pin != null ? info(def).pins.get(pin)?.part || 0 : 0;
  };
  // The library definition behind a board part (bottom-side parts use a mirrored copy).
  function libDef(defs, part) { const d = defs.get(part.def); return d?.mirrorOf && !d.symbol ? defs.get(d.mirrorOf) || d : d; }

  // ------------------------------------------------------------------ board plans
  const netOf = (part, n) => part.pinNets?.[n] ?? "";
  function planPin(board, defs, partId, a, b) {
    const part = board.items.find(i => i.id === partId && i.kind === "part") || fail("Choose a component on the board.");
    const def = libDef(defs, part); a = String(a); b = String(b);
    if (a === b) fail("Choose two different pads.");
    if (!peers(def, a, part).includes(b)) fail("Pins " + a + " and " + b + " of " + part.ref + " are not swap-equivalent. Give them the same Swap group in the symbol's pin table.");
    if (netOf(part, a) === netOf(part, b)) fail("Pins " + a + " and " + b + " of " + part.ref + " are on the same net.");
    let pairs = [[a, b]];
    const as = padsOfPin(def, pinOfPad(def, a, part), part), bs = padsOfPin(def, pinOfPad(def, b, part), part);
    if (as.length > 1 && as.length === bs.length) pairs = as.map((x, k) => [x, bs[k]]);
    return {kind: "pin", partId, ref: part.ref, pairs, label: part.ref + " pins " + a + " ↔ " + b};
  }
  function planGate(board, defs, partId, u1, u2) {
    const part = board.items.find(i => i.id === partId && i.kind === "part") || fail("Choose a component on the board.");
    const def = libDef(defs, part), pairs = gatePairs(def, u1, u2, part);
    if (!pairs.length) fail("Gates " + letter(u1) + " and " + letter(u2) + " of " + part.ref + " are not equivalent.");
    if (pairs.every(([x, y]) => netOf(part, x) === netOf(part, y))) fail("Gates " + letter(u1) + " and " + letter(u2) + " of " + part.ref + " carry the same nets.");
    return {kind: "gate", partId, ref: part.ref, units: [u1, u2], pairs, label: part.ref + letter(u1) + " ↔ " + part.ref + letter(u2)};
  }
  // `regions`: WaffleLayers.regionsOf the board. Between the ends of a span a layer may be missing: no copper is there.
  function terminal(pad, part, regions) {
    const r = Math.max(pad.w || 0, pad.h || 0, pad.diameter || 0) / 2 || .3;
    const kind = pad.kind === "via" ? "via" : "pad";
    const span = pad.holeOnly || (pad.drill > 0 && pad.plated === false) ? null : spanHere({...pad, kind}, part, regions);
    return {at: pad.at || [pad.x, pad.y], r, span};
  }
  // Pads of the board (part pins and free pads) per net, plus a per-pin registry for batched swaps.
  function terminalRegistry(board, defs) {
    const regions = WaffleLayers.regionsOf(board), terms = new Map(), byPin = new Map();
    const add = (net, t) => { if (!net) return; let l = terms.get(net); if (!l) terms.set(net, l = []); l.push(t); };
    for (const i of board.items) {
      if (i.kind === "part") {
        const d = globalThis.WafflePCBAppearance.readDefinition(defs, i.def, board, i);
        if (!d?.footprint) continue;
        for (const p of A().pins(i, d, "pcb")) {
          const num = String(p.number), defaultNet = p.net || "", net = netOf(i, p.number) || defaultNet;
          const term = {...terminal(p, i, regions), partId: i.id, number: num};
          const key = i.id + "\0" + num;
          let list = byPin.get(key); if (!list) byPin.set(key, list = []);
          list.push({term, defaultNet, net});
          add(net, term);
        }
      } else if (i.kind === "pad") add(i.net, terminal(i, null, regions));
    }
    return {terms, byPin};
  }
  function terminals(board, defs) { return terminalRegistry(board, defs).terms; }
  // The part's pads as terminals by number, placed once per call. Every pad of a repeated number is the
  // pin (pinNets gives them one net): a list, empty for a number with no pad.
  function padsOf(board, defs, part) {
    const regions = WaffleLayers.regionsOf(board), d = A().placedDefinition(defs, part), pins = new Map(), made = new Map();
    if (d?.footprint) for (const p of A().pins(part, d, "pcb")) { const n = String(p.number); if (!pins.has(n)) pins.set(n, []); pins.get(n).push(p); }
    return n => { n = String(n); if (!made.has(n)) made.set(n, (pins.get(n) || []).map(p => terminal(p, part, regions))); return made.get(n); };
  }
  const spanHere = (item, part, regions) => {const span = copperSpan(item, part); return span && WaffleLayers.spanHere(span, item, part, null, regions);};
  const sharesLayer = (a, b) => a && b && a[0] <= b[1] && b[0] <= a[1];
  const touchesPad = (copper, pad) => sharesLayer(copper.span, pad.span) &&
    copper.points.some(q => near(q, pad.at) <= pad.r + TOL);

  // The board's tracks and vias by net, read once for the islands of several pads.
  function copperByNet(board) {
    const out = new Map(), regions = WaffleLayers.regionsOf(board);
    for (const item of board.items) {
      if (item.kind !== "track" && item.kind !== "via") continue;
      const span = item.kind === "via" ? spanHere(item, null, regions) : copperSpan(item);
      if (!span) continue;
      const via = item.kind === "via";
      if (!out.has(item.net)) out.set(item.net, []);
      out.get(item.net).push({item, span, points: via ? [[item.x, item.y]] : item.points || [], reach: via ? Math.max(0, (item.diameter || .6) / 2) : 0});
    }
    return out;
  }
  const netSpatial = new WeakMap();
  function buildVertexIndex(copper) {
    const verts = [];
    for (let i = 0; i < copper.length; i++) {
      const e = copper[i], r = e.reach > 0 ? e.reach : 0;
      for (const p of e.points) verts.push({e, x: p[0], y: p[1], r});
    }
    return globalThis.WaffleSpatial.create(verts, v => [v.x - v.r, v.y - v.r, v.x + v.r, v.y + v.r]);
  }
  function vertexIndex(copper) {
    if (copper.length <= 16 || !globalThis.WaffleSpatial?.create) return null;
    let idx = netSpatial.get(copper);
    if (!idx) netSpatial.set(copper, idx = buildVertexIndex(copper));
    return idx;
  }
  const ulp = (x, y, r = 0) => Math.max(1e-9, (Math.abs(x) + Math.abs(y) + Math.abs(r)) * 1e-12);
  function touchingPad(copper, pad) {
    if (!pad.span) return [];
    const idx = vertexIndex(copper);
    if (!idx) return copper.filter(i => touchesPad(i, pad));
    const lim = pad.r + TOL, px = pad.at[0], py = pad.at[1], q = lim + ulp(px, py, lim);
    const hits = idx.query([px - q, py - q, px + q, py + q]);
    const out = [], seen = new Set();
    for (let k = 0; k < hits.length; k++) {
      const v = hits[k], e = v.e;
      if (seen.has(e) || !sharesLayer(e.span, pad.span)) continue;
      if (Math.hypot(v.x - px, v.y - py) <= lim) { seen.add(e); out.push(e); }
    }
    return out;
  }
  function hasTouchingPad(copper, pad) {
    if (!pad.span) return false;
    const idx = vertexIndex(copper);
    if (!idx) return copper.some(i => touchesPad(i, pad));
    const lim = pad.r + TOL, px = pad.at[0], py = pad.at[1], q = lim + ulp(px, py, lim);
    const hits = idx.query([px - q, py - q, px + q, py + q]);
    for (let k = 0; k < hits.length; k++) {
      const v = hits[k], e = v.e;
      if (sharesLayer(e.span, pad.span) && Math.hypot(v.x - px, v.y - py) <= lim) return true;
    }
    return false;
  }
  // Copper of `net` connected to the pad: shared track vertices and vias on common layers.
  function island(nets, net, pad) {
    if (!pad.span) return [];
    const copper = nets.get(net) || [];
    const queue = touchingPad(copper, pad), seen = new Set(queue);
    const idx = vertexIndex(copper);
    for (let k = 0; k < queue.length; k++) {
      const a = queue[k];
      if (idx) {
        const padR = a.reach + TOL;
        for (const p of a.points) {
          const q = padR + ulp(p[0], p[1], padR);
          const hits = idx.query([p[0] - q, p[1] - q, p[0] + q, p[1] + q]);
          for (let j = 0; j < hits.length; j++) {
            const v = hits[j], b = v.e;
            if (seen.has(b) || !sharesLayer(a.span, b.span)) continue;
            const reach = Math.max(TOL, a.reach, b.reach);
            if (Math.hypot(p[0] - v.x, p[1] - v.y) <= reach) { seen.add(b); queue.push(b); }
          }
        }
      } else {
        for (const b of copper) {
          if (seen.has(b) || !sharesLayer(a.span, b.span)) continue;
          const reach = Math.max(TOL, a.reach, b.reach);
          const join = a.points.some(p => b.points.some(q => near(p, q) <= reach));
          if (join) { seen.add(b); queue.push(b); }
        }
      }
    }
    return queue;
  }
  // touched (optional): a list that receives the board objects the call changed or removed.
  function applyBoard(board, defs, plan, terms = null, touched = null, shared = null) {
    const part = shared?.partById?.get(plan.partId) || board.items.find(i => i.id === plan.partId) || fail("The component is no longer on the board.");
    terms ||= shared?.terms || terminals(board, defs);
    let pads = shared?.padsByPart?.get(part.id);
    if (!pads) { pads = padsOf(board, defs, part); shared?.padsByPart?.set(part.id, pads); }
    const copper = shared?.copper || copperByNet(board);
    const actions = [];
    for (const [a, b] of plan.pairs) for (const [n, to] of [[a, netOf(part, b)], [b, netOf(part, a)]]) {
      const from = netOf(part, n), own = pads(n);
      if (!from || !own.length) { actions.push({n, from, to, copper: [], leads: false}); continue; }
      const reached = [...new Set(own.flatMap(pad => island(copper, from, pad)))];
      // Does that copper reach another pad of the old net?
      const others = (terms.get(from) || []).filter(t => !(t.partId === part.id && t.number === n));
      let leads = false;
      if (others.length && reached.length) {
        if (others.length * reached.length > 64 && globalThis.WaffleSpatial?.create) {
          const rIdx = vertexIndex(reached) || buildVertexIndex(reached);
          for (const t of others) {
            if (!t.span) continue;
            const lim = t.r + TOL, q = lim + ulp(t.at[0], t.at[1], lim);
            const hits = rIdx.query([t.at[0] - q, t.at[1] - q, t.at[0] + q, t.at[1] + q]);
            if (hits.some(v => sharesLayer(v.e.span, t.span) && Math.hypot(v.x - t.at[0], v.y - t.at[1]) <= lim)) { leads = true; break; }
          }
        } else leads = others.some(t => reached.some(i => touchesPad(i, t)));
      }
      actions.push({n, from, to, copper: reached, leads});
    }
    const nets = {...(part.pinNets || {})};
    for (const [a, b] of plan.pairs) {
      const x = nets[a] ?? "", y = nets[b] ?? "";
      nets[a] = y; nets[b] = x;
      if (shared?.byPin && x !== y) {
        const setPinNet = (num, pinNet) => {
          const list = shared.byPin.get(part.id + "\0" + String(num));
          if (!list) return;
          for (let k = 0; k < list.length; k++) {
            const rec = list[k], nextNet = pinNet || rec.defaultNet;
            if (rec.net === nextNet) continue;
            if (rec.net) {
              const src = terms.get(rec.net), idx = src ? src.indexOf(rec.term) : -1;
              if (idx >= 0) src.splice(idx, 1);
            }
            rec.net = nextNet;
            if (nextNet) {
              let dst = terms.get(nextNet); if (!dst) terms.set(nextNet, dst = []);
              dst.push(rec.term);
            }
          }
        };
        setPinNet(a, y);
        setPinNet(b, x);
      }
    }
    part.pinNets = nets;
    touched?.push(part);
    let unrouted = 0, renetted = 0;
    const drop = shared?.deferDrop || new Set(), moved = shared?.copper ? new Map() : null;
    for (const x of actions) for (const entry of x.copper) {
      const i = entry.item;
      if (moved && !moved.has(entry)) moved.set(entry, x.from);
      if (x.leads) { drop.add(i.id); unrouted++; }
      else { i.net = x.to; renetted++; }
      touched?.push(i);
    }
    if (moved) {
      const removedByNet = new Map();
      for (const [entry, fromNet] of moved) {
        const dropped = drop.has(entry.item.id), nextNet = entry.item.net;
        if (!dropped && nextNet === fromNet) continue;
        if (fromNet) {
          let s = removedByNet.get(fromNet); if (!s) removedByNet.set(fromNet, s = new Set());
          s.add(entry);
        }
        if (!dropped && nextNet) {
          let dst = copper.get(nextNet); if (!dst) copper.set(nextNet, dst = []);
          dst.push(entry);
          netSpatial.delete(dst);
        }
      }
      for (const [fromNet, gone] of removedByNet) {
        const list = copper.get(fromNet);
        if (!list) continue;
        netSpatial.delete(list);
        copper.set(fromNet, list.filter(e => !gone.has(e)));
      }
    }
    if (!shared?.deferDrop && drop.size) board.items = board.items.filter(i => !drop.has(i.id));
    return {unrouted, renetted};
  }

  // ------------------------------------------------------------------ optimiser
  function segCross(a, b, c, d) {
    const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }
  // The airwire a pad of `net` at `at` would get: to the nearest pad of the net off this part.
  function target(terms, net, at, partId) {
    let best = null, bd = Infinity;
    for (const t of terms.get(net) || []) { if (t.partId === partId) continue; const d = near(t.at, at); if (d < bd) { bd = d; best = t.at; } }
    return best;
  }
  // lengthOf: the airwire lengths already measured.
  function cost(lines, w, lengthOf) {
    let len = 0, cross = 0;
    for (const l of lines) len += lengthOf(l);
    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) if (segCross(lines[i][0], lines[i][1], lines[j][0], lines[j][1])) cross++;
    return {length: len, crossings: cross, score: len + w * cross};
  }
  // Pads already routed: some copper of the pad's net touches the pad (the seeds of its island).
  function routedPads(nets, part, pads) {
    const out = new Set();
    for (const n of Object.keys(part.pinNets || {})) {
      const net = netOf(part, n), copper = net ? nets.get(net) || [] : [];
      if (pads(n).some(pad => hasTouchingPad(copper, pad))) out.add(n);
    }
    return out;
  }
  // Transpositions that turn `from` (number → net) into `to`, in exact order-first scan order.
  function transpositions(order, from, to) {
    const cur = new Map(from), out = [], heaps = new Map();
    const heapPush = (h, v) => {
      h.push(v);
      for (let i = h.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (h[p] <= h[i]) break;
        const t = h[p]; h[p] = h[i]; h[i] = t; i = p;
      }
    };
    const heapPop = h => {
      const top = h[0], last = h.pop();
      if (h.length) {
        h[0] = last;
        for (let i = 0, n = h.length;;) {
          let s = i, l = 2 * i + 1, r = l + 1;
          if (l < n && h[l] < h[s]) s = l;
          if (r < n && h[r] < h[s]) s = r;
          if (s === i) break;
          const t = h[i]; h[i] = h[s]; h[s] = t; i = s;
        }
      }
      return top;
    };
    const addIdx = (val, idx) => { let h = heaps.get(val); if (!h) heaps.set(val, h = []); heapPush(h, idx); };
    for (let i = 0; i < order.length; i++) {
      const z = order[i], cz = cur.get(z);
      if (cz !== to.get(z)) addIdx(cz, i);
    }
    for (let i = 0; i < order.length; i++) {
      const x = order[i], cx = cur.get(x), tx = to.get(x);
      if (cx === tx) continue;
      const h = heaps.get(tx);
      let j = -1;
      while (h?.length) {
        const cand = heapPop(h), z = order[cand];
        if (z !== x && cur.get(z) === tx && cur.get(z) !== to.get(z)) { j = cand; break; }
      }
      if (j < 0) continue;
      const y = order[j];
      out.push([x, y]);
      cur.set(x, tx); cur.set(y, cx);
      if (cx !== to.get(y)) addIdx(cx, j);
    }
    return out;
  }
  // Pairwise-swap polish with O(N) incremental crossing/length delta per swap (O(N^3) per pass vs O(N^4)).
  function polishSwaps(free, best, lineFor, lengthOf, w) {
    const m = free.length, cur = best.assign.slice();
    const curLines = free.map((n, k) => lineFor(n, cur[k]));
    let curLen = best.c.length, curCross = best.c.crossings, curScore = best.c.score;
    for (let pass = 0, better = true; better && pass < 20; pass++) {
      better = false;
      for (let x = 0; x < m; x++) for (let y = x + 1; y < m; y++) {
        const nx = cur[y], ny = cur[x];
        if (nx === ny) continue;
        const oldX = curLines[x], oldY = curLines[y];
        const newX = lineFor(free[x], nx), newY = lineFor(free[y], ny);
        let dCross = 0;
        if (oldX && oldY && segCross(oldX[0], oldX[1], oldY[0], oldY[1])) dCross--;
        if (newX && newY && segCross(newX[0], newX[1], newY[0], newY[1])) dCross++;
        for (let k = 0; k < m; k++) {
          if (k === x || k === y) continue;
          const lk = curLines[k];
          if (!lk) continue;
          if (oldX && segCross(oldX[0], oldX[1], lk[0], lk[1])) dCross--;
          if (oldY && segCross(oldY[0], oldY[1], lk[0], lk[1])) dCross--;
          if (newX && segCross(newX[0], newX[1], lk[0], lk[1])) dCross++;
          if (newY && segCross(newY[0], newY[1], lk[0], lk[1])) dCross++;
        }
        const dLen = (newX ? lengthOf(newX) : 0) + (newY ? lengthOf(newY) : 0) - (oldX ? lengthOf(oldX) : 0) - (oldY ? lengthOf(oldY) : 0);
        if (curLen + dLen + w * (curCross + dCross) < curScore - 1e-9) {
          cur[x] = nx; cur[y] = ny;
          curLines[x] = newX; curLines[y] = newY;
          let exactLen = 0;
          for (let k = 0; k < m; k++) if (curLines[k]) exactLen += lengthOf(curLines[k]);
          curLen = exactLen; curCross += dCross; curScore = curLen + w * curCross;
          best = {assign: cur.slice(), c: {length: curLen, crossings: curCross, score: curScore}};
          better = true;
        }
      }
    }
    return best;
  }
  // The nets' order on the pads with the least airwire length: the Hungarian method (Kuhn 1955;
  // Munkres 1957) as WaffleComponentMatch solves it. lengths[k][j]: pad k given net j.
  function shortest(lengths) {
    const M = globalThis.WaffleComponentMatch;
    // It maximises weights, so each length is taken from a ceiling above all of them.
    const n = lengths.length, top = 1 + Math.max(0, ...lengths.map(row => Math.max(...row)));
    const owner = M.finish(M.assign({weights: lengths.map(row => new Map(row.map((c, j) => [j + 1, top - c]))), columns: n})), out = new Array(n);
    for (let j = 1; j <= n; j++) out[owner[j] - 1] = j - 1;
    return out;
  }
  function optimise(board, defs, o = {}) {
    const w = o.crossingWeight ?? 2, terms = terminals(board, defs), out = [], copper = o.includeRouted ? null : copperByNet(board);
    const only = o.parts ? new Set(o.parts) : null;
    for (const part of board.items) {
      if (part.kind !== "part" || (only && !only.has(part.id)) || part.locked) continue;
      const def = libDef(defs, part), I = info(def);
      if (!I.swappable) continue;
      const pads = padsOf(board, defs, part), fixed = copper ? routedPads(copper, part, pads) : new Set();
      const at = new Map();
      for (const n of I.pins.keys()) for (const padNum of padsOfPin(def, n, part)) { const p = pads(padNum)[0]; if (p) at.set(padNum, p.at); }
      // Each pad's airwire for each net it may take, found and measured once (the cost table).
      const table = new Map(), lengths = new Map(), lengthOf = l => lengths.get(l);
      const lineFor = (n, net) => {
        const k = n + "\0" + net;
        if (!table.has(k)) {
          const t = net && at.has(n) ? target(terms, net, at.get(n), part.id) : null, l = t ? [at.get(n), t] : null;
          table.set(k, l); if (l) lengths.set(l, near(l[0], l[1]));
        }
        return table.get(k);
      };
      const linesOf = (list, nets) => list.map(n => lineFor(n, nets.get(n))).filter(Boolean);
      // Gates first: each pair of equivalent gates, swapped or not.
      for (const g of I.gateGroups) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const pairs = gatePairs(def, g[i], g[j], part);
        if (!pairs.length || pairs.some(([x, y]) => fixed.has(x) || fixed.has(y))) continue;
        const pins = pairs.flat(), now = new Map(pins.map(n => [n, netOf(part, n)]));
        if (!pins.some(n => now.get(n))) continue;
        const sw = new Map(now); for (const [x, y] of pairs) { sw.set(x, now.get(y)); sw.set(y, now.get(x)); }
        const a = cost(linesOf(pins, now), w, lengthOf), b = cost(linesOf(pins, sw), w, lengthOf);
        if (a.score - b.score > (o.minGain ?? .05)) out.push({kind: "gate", partId: part.id, ref: part.ref, units: [g[i], g[j]], pairs, before: a, after: b, gain: a.score - b.score,
          label: part.ref + letter(g[i]) + " ↔ " + part.ref + letter(g[j]), lines: {before: linesOf(pins, now), after: linesOf(pins, sw)}});
      }
      // Pin groups: the assignment of the group's nets to its pins with the lowest cost.
      for (const list of I.groups.values()) {
        const groupPads = list.flatMap(n => { const ps = padsOfPin(def, n, part); return ps.length === 1 ? ps : []; });
        const free = groupPads.filter(n => !fixed.has(n) && at.has(n));
        if (free.length < 2) continue;
        const now = new Map(free.map(n => [n, netOf(part, n)])), nets = free.map(n => now.get(n));
        if (new Set(nets).size < 2) continue;
        let best = {assign: nets.slice(), c: cost(linesOf(free, now), w, lengthOf)};
        const base = best.c;
        const tryAssign = arr => { const m = new Map(free.map((n, k) => [n, arr[k]])), c = cost(linesOf(free, m), w, lengthOf); if (c.score < best.c.score - 1e-9) best = {assign: arr.slice(), c}; };
        if (free.length <= 7) {
          const a = nets.slice(), c = new Array(a.length).fill(0); let i = 0;
          while (i < a.length) { if (c[i] < i) { const k = i % 2 ? c[i] : 0; [a[k], a[i]] = [a[i], a[k]]; tryAssign(a); c[i]++; i = 0; } else { c[i] = 0; i++; } }
        } else {
          // Start from the shortest assignment, then trade length for crossings by pairwise swaps.
          const seed = shortest(free.map(n => nets.map(net => { const l = lineFor(n, net); return l ? lengthOf(l) : 0; })));
          tryAssign(seed.map(j => nets[j]));
          best = polishSwaps(free, best, lineFor, lengthOf, w);
        }
        if (base.score - best.c.score <= (o.minGain ?? .05)) continue;
        const to = new Map(free.map((n, k) => [n, best.assign[k]])), steps = transpositions(free, now, to);
        if (!steps.length) continue;
        out.push({kind: "pin", partId: part.id, ref: part.ref, pairs: steps, before: base, after: best.c, gain: base.score - best.c.score,
          label: part.ref + " pins " + free.filter(n => now.get(n) !== to.get(n)).join(", "), lines: {before: linesOf(free, now), after: linesOf(free, to)}});
      }
    }
    return out.sort((a, b) => b.gain - a.gain);
  }

  // ------------------------------------------------------------------ apply with back-annotation
  const pairKey = (a, b) => { const x = String(a), y = String(b); return x < y ? x + "\0" + y : y + "\0" + x; };
  const swapCanRun = (defs, plan) => part => {
    const def = libDef(defs, part);
    if (plan.kind === "gate") return gatePairs(def, plan.units[0], plan.units[1]).length > 0;
    return (plan.pairs || []).every(([a, b]) => peers(def, a).includes(String(b)));
  };
  // Expand Master channel-group swaps to eligible linked channel footprints on the board, refusing
  // when a linked channel has partial overrides, an incompatible definition, a locked footprint, or
  // a conflicting swap on the same pins/gates (WaffleSchChannels owns group rules).
  function expandChannelPlans(project, board, defs, plans) {
    const C = globalThis.WaffleSchChannels;
    if (!C?.swapPeers || !project?.documents?.some(d => d.kind === "schematic" && d.channelGroups?.length)) return plans;
    const byPart = new Map();
    const record = (partId, kind, keys, touched) => {
      let e = byPart.get(partId);
      if (!e) byPart.set(partId, e = {keys: new Set(), touched: new Set()});
      for (const k of keys) e.keys.add(kind + "|" + k);
      for (const t of touched) e.touched.add(kind + "|" + t);
    };
    for (const p of plans) {
      if (p.kind === "gate") record(p.partId, "gate", [pairKey(p.units[0], p.units[1])], p.units.map(String));
      else record(p.partId, "pin", p.pairs.map(([a, b]) => pairKey(a, b)), p.pairs.flat().map(String));
    }
    const out = [];
    for (const p of plans) {
      out.push(p);
      const units = p.kind === "gate" ? [p] : p.pairs.map(pair => ({...p, pairs: [pair], label: p.ref + " pins " + pair[0] + " ↔ " + pair[1]}));
      for (const sub of units) {
        const {peers} = C.swapPeers(project, board, defs, sub, {canSwapPeer: swapCanRun(defs, sub)});
        const key = sub.kind === "gate" ? pairKey(sub.units[0], sub.units[1]) : pairKey(sub.pairs[0][0], sub.pairs[0][1]);
        const atoms = sub.kind === "gate" ? sub.units.map(String) : sub.pairs[0].map(String);
        for (const {part} of peers) {
          const cur = byPart.get(part.id);
          if (cur?.keys.has(sub.kind + "|" + key)) continue;
          if (cur && atoms.some(a => cur.touched.has(sub.kind + "|" + a))) {
            fail("Cannot apply conflicting swaps on Master " + p.ref + " and linked channel " + part.ref + " in one step.");
          }
          record(part.id, sub.kind, [key], atoms);
          const peerPlan = sub.kind === "gate"
            ? {kind: "gate", partId: part.id, ref: part.ref, units: sub.units, pairs: sub.pairs, label: part.ref + letter(sub.units[0]) + " ↔ " + part.ref + letter(sub.units[1])}
            : {kind: "pin", partId: part.id, ref: part.ref, pairs: sub.pairs, label: part.ref + " pins " + sub.pairs[0][0] + " ↔ " + sub.pairs[0][1]};
          out.push(peerPlan);
        }
      }
    }
    return out;
  }
  // Applies board plans in order, then back-annotates the schematic (when the project has one).
  // Call inside one editor edit: everything is one undo step.
  // o.touched (optional): a list that receives what the call changed, as the undo journal's hints: the
  // board's objects and sync record and, when the swap was written back, the schematic sheets.
  function applyPlans(project, board, defs, plans, o = {}) {
    let unrouted = 0, renetted = 0;
    const allPlans = expandChannelPlans(project, board, defs, plans);
    const items = o.touched ? [] : null;
    const affected = new Set();
    const partById = new Map();
    let pinsByNet = null;
    for (const i of board.items) if (i?.kind === "part") partById.set(i.id, i);
    // A net's own pins on the board, for names spelled as one of them (Net-U1-1 2).
    const pinsOn = name => {
      if (!pinsByNet) {
        pinsByNet = new Map();
        for (const i of partById.values()) if (i.pinNets) for (const k of Object.keys(i.pinNets)) {
          const nm = i.pinNets[k]; if (!nm) continue;
          let l = pinsByNet.get(nm); if (!l) pinsByNet.set(nm, l = []);
          l.push([i.ref, k]);
        }
      }
      return pinsByNet.get(name) || [];
    };
    for (const p of allPlans) { const part = partById.get(p.partId); for (const n of p.pairs.flat()) { const net = part?.pinNets?.[n]; if (A().isAutoNetName(net) || typeof net === "string" && net.startsWith("Net") && A().isAutoNetName(net, pinsOn(net))) affected.add(net); } }
    const reg = allPlans.length ? terminalRegistry(board, defs) : null;
    const shared = reg ? {partById, terms: reg.terms, byPin: reg.byPin, copper: copperByNet(board), padsByPart: new Map(), deferDrop: new Set()} : null;
    for (const p of allPlans) {
      // Pin plans are transpositions; each is applied on the current nets.
      if (p.kind === "pin") for (const pair of p.pairs) { const r = applyBoard(board, defs, {...p, pairs: [pair]}, shared.terms, items, shared); unrouted += r.unrouted; renetted += r.renetted; }
      else { const r = applyBoard(board, defs, p, shared.terms, items, shared); unrouted += r.unrouted; renetted += r.renetted; }
    }
    if (shared?.deferDrop.size) board.items = board.items.filter(i => !shared.deferDrop.has(i.id));
    if (items) o.touched.push({doc: board, items});
    const back = o.backAnnotate === false ? null : backAnnotate(project, board, affected, o.touched);
    return {unrouted, renetted, back};
  }
  // Automatic net names (Net-U1-3) follow the first pin of a net, so a swap renames them in the
  // schematic. Give the swapped nets the schematic's names on the board too (pads and copper),
  // when every pad of the net agrees, so neither direction shows a difference afterwards.
  function harmonize(project, board, affected, touched = null) {
    const E = globalThis.WaffleECO, plan = E.plan(project, {direction: "pcb", board: board.id}), map = new Map(), bad = new Set();
    for (const c of plan.changes) if (c.action === "padNet" && affected.has(c.before) && c.after) {
      if (map.has(c.before) && map.get(c.before) !== c.after) bad.add(c.before); else map.set(c.before, c.after);
    }
    for (const n of bad) map.delete(n);
    const used = new Set(board.items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(Boolean));
    for (const [from, to] of [...map]) if (used.has(to) && !map.has(to)) map.delete(from);
    if (!map.size) return 0;
    for (const i of board.items) {
      if (i.pinNets) { let ch = false; const n = {...i.pinNets}; for (const k in n) if (map.has(n[k])) { n[k] = map.get(n[k]); ch = true; } if (ch) { i.pinNets = n; touched?.push(i); } }
      if (i.net && map.has(i.net)) { i.net = map.get(i.net); touched?.push(i); }
    }
    return map.size;
  }
  // For back-annotation paths that swapped only Master on the board (e.g. bus-route.js), propagate
  // eligible linked channel footprints on the board before reverse ECO and channel-group settling.
  function propagateChannelBoardSwaps(project, board, defs, ecoPlan, renamed, affected) {
    const C = globalThis.WaffleSchChannels;
    if (!C?.swapPeers) return false;
    const swaps = ecoPlan.changes.filter(c => c.action === "gateSwap" || c.action === "pinSwap");
    if (!swaps.length) return false;
    const already = new Set(swaps.map(c => c.targetId + "|" + c.action + "|" + (c.action === "gateSwap" ? pairKey(c.units[0], c.units[1]) : pairKey(c.pins[0], c.pins[1]))));
    const extra = [];
    for (const c of swaps) {
      const bp = board.items.find(i => i.id === c.targetId && i.kind === "part");
      if (!bp) continue;
      const def = libDef(defs, bp);
      const plan = c.action === "gateSwap"
        ? {kind: "gate", partId: bp.id, ref: bp.ref, units: c.units, pairs: gatePairs(def, c.units[0], c.units[1]), label: c.object}
        : {kind: "pin", partId: bp.id, ref: bp.ref, pairs: [c.pins], label: c.object};
      for (const n of plan.pairs.flat()) { const net = bp.pinNets?.[n]; if (net && A().isAutoNetName(net)) affected?.add(net); }
      const key = c.action + "|" + (c.action === "gateSwap" ? pairKey(c.units[0], c.units[1]) : pairKey(c.pins[0], c.pins[1]));
      const {peers} = C.swapPeers(project, board, defs, plan, {canSwapPeer: swapCanRun(defs, plan)});
      for (const {part} of peers) {
        if (already.has(part.id + "|" + key)) continue;
        already.add(part.id + "|" + key);
        extra.push({plan, part});
      }
    }
    if (!extra.length) return false;
    for (const {plan, part} of extra) {
      for (const n of plan.pairs.flat()) { const net = part.pinNets?.[n]; if (net && A().isAutoNetName(net)) affected?.add(net); }
      const peerPlan = {...plan, partId: part.id, ref: part.ref};
      if (peerPlan.kind === "pin") for (const pair of peerPlan.pairs) applyBoard(board, defs, {...peerPlan, pairs: [pair]}, null, renamed);
      else applyBoard(board, defs, peerPlan, null, renamed);
    }
    return true;
  }
  // touched (optional): a list that receives the undo journal's hints for what the write-back changed:
  // every schematic sheet, with the objects it held before and holds after (re-wiring replaces objects),
  // the board's sync record and the board objects whose net was renamed.
  function backAnnotate(project, board, affected = null, touched = null) {
    const E = globalThis.WaffleECO, C = globalThis.WaffleSchChannels;
    if (!project.documents.some(d => d.kind === "schematic")) return {applied: 0, failed: 0, messages: ["No schematic to update."]};
    if (!E?.update || !register()) return {applied: 0, failed: 0, messages: ["The ECO module is not loaded; use Design › Update schematics from PCB… to back-annotate."]};
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const groupedSheets = C ? project.documents.filter(d => d.kind === "schematic" && d.channelGroups?.length) : [];
    const sheets = touched ? project.documents.filter(d => d.kind === "schematic").map(d => [d, d.items.slice()]) : [];
    const renamed = touched ? [] : null, autoNets = affected ? new Set(affected) : new Set();
    if (groupedSheets.length) {
      const preview = E.plan(project, {direction: "sch", board: board.id});
      propagateChannelBoardSwaps(project, board, defs, preview, renamed, autoNets);
      for (const d of groupedSheets) C.prepareSettle(d);
    }
    const r = E.update(project, {direction: "sch", board: board.id, only: ["gateSwap", "pinSwap"]});
    const rows = r.report.rows.filter(x => x.action === "gateSwap" || x.action === "pinSwap");
    const done = rows.some(x => x.state === "done");
    if (groupedSheets.length && done) {
      for (const d of groupedSheets) C.settle(project, d, defs);
    }
    if (autoNets.size && done) harmonize(project, board, autoNets, renamed);
    if (touched && (done || renamed?.length)) {
      touched.push({doc: board, items: renamed, fields: ["sync"]});
      for (const [d, was] of sheets) touched.push({doc: d, items: [...was, ...d.items], fields: true});
    }
    return {applied: rows.filter(x => x.state === "done").length, failed: rows.filter(x => x.state === "failed").length,
      messages: rows.filter(x => x.state === "failed").map(x => x.object + ": " + x.message), rows};
  }

  // ------------------------------------------------------------------ reverse ECO
  function ecoPlanner(cx, add, h) {
    const changeId = h?.changeId || ((...k) => JSON.stringify(k));
    for (const c of cx.comps.values()) {
      if (c.skip || !c.inScope) continue;
      const m = cx.matched.get(c.key), bp = m?.bp;
      if (!bp || !c.sd?.symbol) continue;
      const I = info(c.sd);
      if (!I.swappable) continue;
      const board = n => { const ps = padsOfPin(c.sd, n, bp), ns = ps.map(p => bp.pinNets?.[p] ?? ""); return ns.length && new Set(ns).size === 1 ? ns[0] : ""; };
      const agree = n => { const ps = padsOfPin(c.sd, n, bp); return ps.length > 0 && new Set(ps.map(p => bp.pinNets?.[p] ?? "")).size === 1; };
      const cur = new Map([...I.pins.keys()].map(n => [n, c.net(n).net || ""]));
      const t = {sheet: c.sheet.id, sheetName: c.sheet.name, component: c.ref, targetId: bp.id, document: c.sheet.name};
      const placed = new Map(c.gates.map(g => [unitOf(g.p), g]));
      for (const g of I.gateGroups) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const u1 = g[i], u2 = g[j], pairs = I.pairs(u1, u2), g1 = placed.get(u1), g2 = placed.get(u2);
        if (!pairs.length || !g1 || !g2 || pairs.some(([x, y]) => !agree(x) || !agree(y))) continue;
        const differs = pairs.some(([x, y]) => board(x) !== cur.get(x) || board(y) !== cur.get(y));
        const crossed = pairs.every(([x, y]) => board(x) === cur.get(y) && board(y) === cur.get(x));
        if (!differs || !crossed) continue;
        add({...t, action: "gateSwap", id: changeId("gateSwap", c.key, u1 + "/" + u2), object: c.ref + letter(u1) + " ↔ " + c.ref + letter(u2),
          sourceIds: [g1.p.id, g2.p.id], units: [u1, u2], before: [c.ref + letter(u1), c.ref + letter(u2)], after: [c.ref + letter(u2), c.ref + letter(u1)]});
        for (const [x, y] of pairs) { const v = cur.get(x); cur.set(x, cur.get(y)); cur.set(y, v); }
        placed.set(u1, g2); placed.set(u2, g1);
      }
      for (const list of I.groups.values()) {
        const valid = list.filter(agree);
        if (valid.length < 2) continue;
        const want = new Map(valid.map(n => [n, board(n)]));
        for (const [x, y] of transpositions(valid, cur, want)) {
          const unit = I.pins.get(x).part, owner = (unit ? placed.get(unit) : c.gates[0]) || c.gates[0];
          add({...t, action: "pinSwap", id: changeId("pinSwap", c.key, x + "/" + y), object: c.ref + " pins " + x + " ↔ " + y, pins: [x, y],
            sourceIds: [owner.p.id], before: [x + " " + (cur.get(x) || "—"), y + " " + (cur.get(y) || "—")], after: [x + " " + (cur.get(y) || "—"), y + " " + (cur.get(x) || "—")]});
          const v = cur.get(x); cur.set(x, cur.get(y)); cur.set(y, v);
        }
      }
    }
  }
  const sheetOf = (project, item) => project.documents.find(d => d.kind === "schematic" && d.items.includes(item));
  const SCH = {
    gateSwap(env, c) {
      const [a, b] = c.sourceIds.map(id => env.sch.get(id));
      if (!a || !b) fail("A gate is no longer on the schematic.");
      if (unitOf(a) !== c.units[0] || unitOf(b) !== c.units[1]) fail("Changed since the comparison. Compare again.");
      for (const [p, u] of [[a, c.units[1]], [b, c.units[0]]]) { p.unit = u; if ("part" in p) delete p.part; }
      return "";
    },
    pinSwap(env, c) {
      const part = env.sch.get(c.sourceIds[0]) || fail("The component is no longer on the schematic.");
      const sheet = sheetOf(env.project, part) || fail("The component's sheet is gone.");
      const def = env.lib.get(part.def), [x, y] = c.pins;
      const pins = A().pins(part, def, "schematic"), px = pins.find(p => String(p.number) === x)?.at, py = pins.find(p => String(p.number) === y)?.at;
      if (!px || !py) fail("Pins " + x + " and " + y + " are not on the same gate of " + part.ref + ".");
      const kx = part.id + "/" + x, ky = part.id + "/" + y;
      // What each pin is connected to (other pins, and the net name unless it is automatic).
      const peersOf = (g, k) => { const n = g.byPin.get(k); if (n == null) return ""; const o = [...g.byPin].filter(([q, m]) => m === n && q !== kx && q !== ky).map(([q]) => q).sort(); return (A().isAutoNetName(n, g) ? "" : n) + "|" + o.join(","); };
      const before = A().connectivity(sheet, env.lib), bx = peersOf(before, kx), by = peersOf(before, ky);
      const saved = sheet.items, WE = globalThis.WaffleWireEdit;
      const beforePolys = WE?.wireSnapshot?.(sheet, env.lib, [part]) || [];
      const moved = rewire(sheet, part, px, py, env.lib);
      // The swap is checked after the wire finish, which can prune a junction.
      if (WE?.finish) {
        const savedSet = new Set(saved);
        WE.finish(sheet, env.lib, sheet.items.filter(i => !savedSet.has(i)), {beforePolys});
      }
      const after = A().connectivity(sheet, env.lib);
      const ok = moved > 0 && peersOf(after, ky) === bx && peersOf(after, kx) === by;
      if (!ok) { sheet.items = saved; fail("Pins " + x + " and " + y + " of " + part.ref + " could not be re-wired automatically; swap their wires by hand."); }
      return moved + " connection" + (moved === 1 ? "" : "s") + " moved";
    }
  };
  // Moves what connects at pin end px to py and back: wire ends (with an orthogonal dogleg
  // when the wire leaves straight), net labels, power ports, ports and junctions.
  function rewire(sheet, part, px, py, defs) {
    const eq = (p, q) => Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;
    const grid = sheet.grid || 1.27;
    let n = 0;
    // The two wires cross over diagonally between one and two grid steps from the pins, so
    // neither gets a vertex on the other: [new end, 1 step out, 2 steps out on the old line, …].
    const repath = (pts, end) => {
      const from = pts[0], to = end, nx = pts[1];
      if (!nx) return [to];
      const horiz = Math.abs(nx[1] - from[1]) < 1e-6 && Math.abs(to[0] - from[0]) < 1e-6, vert = Math.abs(nx[0] - from[0]) < 1e-6 && Math.abs(to[1] - from[1]) < 1e-6, L = near(from, nx);
      if ((horiz || vert) && L > 2 * grid + 1e-6) {
        const u = [(nx[0] - from[0]) / L, (nx[1] - from[1]) / L];
        return [to, [to[0] + u[0] * grid, to[1] + u[1] * grid], [from[0] + u[0] * 2 * grid, from[1] + u[1] * 2 * grid], ...pts.slice(1)];
      }
      return [to, ...pts.slice(1)];
    };
    const movingAt = new Map([[px, new Set([part.id])], [py, new Set([part.id])]]);
    for (const i of sheet.items) {
      if (i === part) continue;
      if (i.kind === "wire" && i.points?.length > 1) {
        const pts = i.points;
        if (A().isImplicitWire?.(i) || pts.every(pt => eq(pt, pts[0]))) continue;
        for (const p of [px, py]) {
          if ((eq(pts[0], p) || eq(pts.at(-1), p)) && A().wireArms(p, pts) === 1) movingAt.get(p).add(i.id);
        }
      } else if (i.kind !== "part" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        if (eq([i.x, i.y], px)) movingAt.get(px).add(i.id);
        else if (eq([i.x, i.y], py)) movingAt.get(py).add(i.id);
      }
    }
    // Changed objects are replaced, never edited: the ECO dry run shares unchanged sheet objects.
    sheet.items = sheet.items.map(i => {
      if (i === part) return i;
      if (i.kind === "wire" && i.points?.length > 1) {
        const pts = i.points;
        if (A().isImplicitWire?.(i)) {
          for (const [p, q] of [[px, py], [py, px]]) {
            if (eq(pts[0], p) && (!defs || A().implicitExclusive(sheet, defs, p, movingAt.get(p), null, 0))) {
              n++; return {...i, points: [q.slice(), q.slice()]};
            }
          }
          return i;
        }
        if (pts.every(pt => eq(pt, pts[0]))) return i;
        for (const [p, q] of [[px, py], [py, px]]) {
          if (eq(pts[0], p)) { n++; return {...i, points: repath(pts, q)}; }
          if (eq(pts.at(-1), p)) { n++; return {...i, points: repath(pts.slice().reverse(), q).reverse()}; }
        }
      } else if (i.kind !== "part" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        if (eq([i.x, i.y], px)) { n++; return {...i, x: py[0], y: py[1]}; }
        if (eq([i.x, i.y], py)) { n++; return {...i, x: px[0], y: px[1]}; }
      }
      return i;
    });
    return n;
  }
  let registered = false;
  function register() {
    const E = globalThis.WaffleECO;
    if (registered) return true;
    if (!E?.extendSch) return false;
    E.extendSch("gateSwap", {group: "Swap gates", label: "Swap gates", run: SCH.gateSwap, plan: ecoPlanner});
    E.extendSch("pinSwap", {group: "Swap pins", label: "Swap pins", run: SCH.pinSwap});
    registered = true;
    return true;
  }
  register();

  // ------------------------------------------------------------------ interactive tool
  let host = null, tool = null, proposal = null;
  const el = (t, x, c) => WaffleNavCommon.el(t, x, c);
  function needECO() { return globalThis.WaffleECO ? Promise.resolve() : globalThis.WaffleLazy?.need?.("WaffleECO") || Promise.resolve(); }
  function board() { const d = host.doc(); return d?.kind === "pcb" ? d : null; }
  // The part pad under a board point.
  function padAt(w) {
    const d = board(); if (!d) return null;
    const view = host.view(), defs = host.defs(), slack = 4 / (view.scale?.() || 1);
    let best = null, bd = Infinity;
    const cand = view.query ? view.query(d, defs, [w[0] - 3, w[1] - 3, w[0] + 3, w[1] + 3]) : d.items;
    for (const i of cand) {
      if (i.kind !== "part") continue;
      const def = globalThis.WafflePCBAppearance.readDefinition(defs, i.def, undefined, i); if (!def?.footprint) continue;
      for (const p of A().pins(i, def, "pcb")) {
        const dd = near(p.at, w), reach = Math.max(p.w || 0, p.h || 0, p.diameter || 0) / 2 + slack;
        if (dd <= reach && dd < bd) { bd = dd; best = {part: i, number: String(p.number), at: p.at}; }
      }
    }
    return best;
  }
  function describe(r) {
    const b = r.back, parts = [];
    if (r.unrouted) parts.push(r.unrouted + " track" + (r.unrouted === 1 ? "" : "s") + " unrouted");
    if (r.renetted) parts.push(r.renetted + " re-netted");
    if (b) parts.push(b.applied ? "schematic updated (" + b.applied + " change" + (b.applied === 1 ? "" : "s") + ")" : b.failed ? "schematic: " + b.messages[0] : b.messages?.[0] || "schematic already matches");
    return parts.join(" · ");
  }
  // The plans were made on the board in front when the swap was asked for (cmd, a WaffleProjectSession command):
  // they apply there or nowhere.
  function commit(plans, what, cmd) {
    let res = null;
    const touched = [];
    try { if (cmd.edit(() => { res = applyPlans(cmd.project, cmd.doc, host.defs(), plans, {touched}); }, undefined, () => touched) === false) return null; }
    catch (e) { host.info(e.message); return null; }
    host.info(what + (describe(res) ? " · " + describe(res) : ""));
    return res;
  }
  const mode = {name: "swap", mode: true, edits: true, live: () => !!tool, press, move, cancel: () => stopTool("Swap ended.")}; // editor.js liveTools
  function startTool(kind) {
    if (!board()) { host.info("Open a PCB layout to swap pins or gates."); return; }
    if (host.addLiveTool?.(mode) === false) return;
    tool = {kind, first: null, hover: null};
    host.info(kind === "gate" ? "Gate swap: click a pin of the first gate, then the matching pin of another gate of the same part. Escape ends."
      : "Pin swap: click the first pad, then a swap-equivalent pad of the same part (highlighted). Escape ends.");
    host.redraw();
  }
  function stopTool(msg) { if (!tool) return; tool = null; if (msg) host.info(msg); host.redraw(); }
  // What a second pad would do with the first: a pin plan, a gate plan or a reason.
  function planFor(a, b) {
    const d = board(), defs = host.defs();
    if (a.part.id !== b.part.id) return {error: "Both pads must belong to " + a.part.ref + "."};
    const def = libDef(defs, a.part), ua = gateOf(def, a.number, a.part), ub = gateOf(def, b.number, b.part);
    try {
      if (tool.kind !== "gate" && peers(def, a.number, a.part).includes(b.number)) return {plan: planPin(d, defs, a.part.id, a.number, b.number)};
      if (ua && ub && ua !== ub) return {plan: planGate(d, defs, a.part.id, ua, ub)};
      if (tool.kind === "gate") return {error: "Click a pin of another gate of " + a.part.ref + "."};
      return {error: "Pin " + b.number + " is not swap-equivalent with pin " + a.number + "."};
    } catch (e) { return {error: e.message}; }
  }
  function candidates(a) {
    const def = libDef(host.defs(), a.part), out = new Set(tool.kind === "gate" ? [] : peers(def, a.number, a.part)), u = gateOf(def, a.number, a.part);
    if (u) for (const g of info(def).gateGroups) if (g.includes(u)) for (const v of g) if (v !== u) for (const [x, y] of gatePairs(def, u, v, a.part)) if (x === a.number) out.add(y);
    return out;
  }
  function press(w) {
    pick(padAt(w));
    return true;
  }
  function pick(hit) {
    if (!hit) { host.info("Click a pad of a component."); return; }
    if (!tool.first) {
      const c = candidates(hit);
      if (!c.size) { host.info(hit.part.ref + "-" + hit.number + " has no " + (tool.kind === "gate" ? "equivalent gate" : "swap-equivalent pins") + ". Set a Swap group in the symbol's pin table (Library › Edit Symbol)."); return; }
      tool.first = hit; host.info("Now click " + (tool.kind === "gate" ? "the matching pin of another gate" : "a highlighted pad") + " of " + hit.part.ref + " (" + c.size + " candidate" + (c.size === 1 ? "" : "s") + ")."); host.redraw(); return;
    }
    const r = planFor(tool.first, hit), cmd = WaffleProjectSession.command(host);
    if (r.error) { host.info(r.error); return; }
    needECO().then(() => { commit([r.plan], "Swapped " + r.plan.label, cmd); if (tool) { tool.first = null; host.redraw(); } }, err => host.info(err.message));
  }
  function move(w) {
    const h = padAt(w);
    if ((h?.number || "") + (h?.part.id || "") !== (tool.hover?.number || "") + (tool.hover?.part.id || "")) { tool.hover = h; host.redraw(); }
  }
  function ring(ctx, at, r, color, px, dash) {
    ctx.beginPath(); ctx.arc(at[0], at[1], r, 0, Math.PI * 2); ctx.strokeStyle = color; ctx.lineWidth = 2 * px;
    if (dash) ctx.setLineDash([4 * px, 3 * px]); ctx.stroke(); ctx.setLineDash([]);
  }
  function lineSet(ctx, lines, color, px, dash) {
    ctx.strokeStyle = color; ctx.lineWidth = 1.5 * px; if (dash) ctx.setLineDash([5 * px, 4 * px]);
    for (const [a, b] of lines) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
    ctx.setLineDash([]);
  }
  // The board's terminals and the picked part's pads for the overlay, which runs on every redraw:
  // kept while the board revision, the board and the library stay the same.
  function frame(d, defs) {
    const rev = host.revision?.(), f = tool.frame;
    if (rev != null && f?.doc === d && f.defs === defs && f.rev === rev && f.part === tool.first?.part) return f;
    let terms = null;
    return tool.frame = {doc: d, defs, rev, part: tool.first?.part, pads: tool.first ? padsOf(d, defs, tool.first.part) : null, terms: () => terms ||= terminals(d, defs)};
  }
  function overlay(ctx, {scale}) {
    const px = 1 / scale, d = board(); if (!d) return;
    ctx.save();
    if (tool) {
      const defs = host.defs();
      if (tool.first) {
        const f = frame(d, defs);
        ring(ctx, tool.first.at, 10 * px, "#ffd33d", px);
        for (const n of candidates(tool.first)) for (const p of f.pads(n)) ring(ctx, p.at, 8 * px, "#7ee787", px, true);
        // Live preview: the airwires after the swap the hovered pad would make.
        const h = tool.hover;
        if (h && h.part.id === tool.first.part.id && h.number !== tool.first.number) {
          const r = planFor(tool.first, h);
          if (r.plan) {
            const terms = f.terms(), lines = {before: [], after: []};
            for (const [x, y] of r.plan.pairs) for (const [n, m] of [[x, y], [y, x]]) {
              const at = f.pads(n)[0]?.at; if (!at) continue;
              const tb = target(terms, netOf(h.part, n), at, h.part.id), ta = target(terms, netOf(h.part, m), at, h.part.id);
              if (tb) lines.before.push([at, tb]); if (ta) lines.after.push([at, ta]);
            }
            lineSet(ctx, lines.before, "rgba(255,107,107,.8)", px, true); lineSet(ctx, lines.after, "#7ee787", px, false);
          }
        }
      } else if (tool.hover) ring(ctx, tool.hover.at, 8 * px, "#ffd33d", px, true);
    }
    if (proposal) for (const p of proposal.list) if (proposal.checked.has(p)) { lineSet(ctx, p.lines.before, "rgba(255,107,107,.75)", px, true); lineSet(ctx, p.lines.after, "#7ee787", px, false); }
    ctx.restore();
  }
  // Automatic net/pin optimiser: a tool with the proposed swaps and a live preview on the board.
  function openOptimiser() {
    const d = board(); if (!d) { host.info("Open a PCB layout to optimise pin and gate assignments."); return null; }
    // The swaps apply to this board even while another document is in front.
    const cmd = WaffleProjectSession.command(host, {document: false});
    let unfollow = null;
    const sel = host.selection().filter(id => d.items.some(i => i.id === id && i.kind === "part"));
    const run = (routed) => optimise(cmd.doc, cmd.defs, {parts: sel.length ? sel : null, includeRouted: routed});
    return WaffleShell.openTool({
      id: "pin-swap",
      isCurrent: cmd.isCurrent,
      title: "Automatic net/pin optimiser",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 470, h: 300},
      minSize: {w: 320, h: 260},
      rememberPosition: true,
      build(sctx) {
        const K = globalThis.WaffleUIKit;
        const intro = K.el("p", null, (sel.length ? sel.length + " selected component" + (sel.length === 1 ? "" : "s") : "All components") + " · equivalent pins (Swap groups) and gates. Red: airwires now; green: after the swap.");
        const routed = K.checkbox("Include routed pads (their tracks are unrouted)", {onChange: paint}), routedBox = routed.querySelector("input");
        const results = K.el("div"), status = K.statusLine(""), statusText = status.querySelector(".ui-status-text");
        const apply = K.button("Apply swaps", {variant: "primary", disabled: true, run: () => {
          const on = proposal.list.filter(p => proposal.checked.has(p));
          needECO().then(() => { if (commit(on, on.length + " swap" + (on.length === 1 ? "" : "s") + " applied", cmd)) sctx.close(); }, e => host.info(e.message));
        }});
        function paint() {
          const off = new Set(proposal?.list.filter(p => !proposal.checked.has(p)).map(p => p.label)), items = run(routedBox.checked);
          proposal = {list: items, checked: new Set(items.filter(p => !off.has(p.label)))};
          results.replaceChildren(items.length ? K.list(items.map(p => {
            const gain = "−" + Waffle.units.readout(p.before.length - p.after.length, host.units?.(), 2) + (p.before.crossings !== p.after.crossings ? " · crossings " + p.before.crossings + " → " + p.after.crossings : "");
            const row = K.checkbox((p.kind === "gate" ? "Gate swap " : "Pin swap ") + p.label, {checked: proposal.checked.has(p), meta: gain,
              onChange: on => { if (on) proposal.checked.add(p); else proposal.checked.delete(p); total(); host.redraw(); }});
            row.onpointerenter = () => host.redraw();
            return row;
          }), {label: "Proposed swaps", role: "group"})
            : K.empty({title: "No swap shortens the ratsnest", text: "Equivalent pins need a Swap group in the symbol's pin table; gates are equivalent when their pins match."}));
          total(); host.redraw();
        }
        function total() {
          const on = proposal.list.filter(p => proposal.checked.has(p)), g = on.reduce((s, p) => s + p.before.length - p.after.length, 0);
          statusText.textContent = on.length ? on.length + " of " + proposal.list.length + (proposal.list.length === 1 ? " swap" : " swaps") + " · ratsnest −" + Waffle.units.readout(g, host.units?.(), 2) : "No swaps chosen";
          apply.disabled = !on.length;
        }
        const content = K.el("div", "pin-swap-tool"), footer = sctx.doc().createDocumentFragment(), start = K.el("div", "ui-split-foot-start"), end = K.el("div", "ui-split-foot-end");
        content.append(intro, routed, results);
        start.append(status); end.append(apply); footer.append(start, end);
        paint();
        unfollow = host.on?.("replace", detail => { if (detail?.sameProject && cmd.isCurrent()) paint(); });
        return {content, footer};
      },
      onClose() { unfollow?.(); proposal = null; host.redraw(); }
    });
  }
  // Diff-pair router hint: is swapping these two pins of a part allowed? (pin swap suggestion)
  function canSwap(board_, defs, partId, a, b) {
    try { planPin(board_, defs, partId, a, b); return true; } catch { return false; }
  }
  function swapNow(partId, a, b) {
    const d = board(); if (!d) return null;
    let plan; try { plan = planPin(d, host.defs(), partId, a, b); } catch (e) { host.info(e.message); return null; }
    const cmd = WaffleProjectSession.command(host);
    return needECO().then(() => commit([plan], "Swapped " + plan.label, cmd));
  }
  // Diff-pair routing that arrives crossed at two swap-equivalent pins: a one-click chip.
  let chip = null, chipKey = "";
  function crossedChip() {
    const live = host.liveRoute?.(), c = live?.preview?.crossed, d = board();
    const ok = c?.partId && d && canSwap(d, host.defs(), c.partId, c.pins[0], c.pins[1]);
    const key = ok ? c.partId + "|" + c.pins.join("|") : "";
    if (key === chipKey) return;
    chipKey = key;
    if (!ok) { if (chip) chip.hidden = true; return; }
    if (!chip) {
      // A small library popover above the canvas: a warning dot, what is crossed and the one action.
      chip = el("div", null, "ui-popover pin-swap-hint"); chip.setAttribute("role", "status");
      const dot = el("span", null, "ui-dot"); dot.dataset.tone = "warning"; chip.append(dot);
      const action = el("button", "Swap pins", "ui-button");
      action.type = "button"; action.dataset.variant = "primary"; action.dataset.size = "sm";
      chip.append(el("span"), action);
    }
    chip.children[1].textContent = "The pair arrives crossed at " + (c.ref || "the part") + " pins " + c.pins[0] + " and " + c.pins[1] + ", which are swappable.";
    const btn = chip.lastChild; btn.textContent = "Swap pins " + c.pins[0] + " ↔ " + c.pins[1]; btn.title = "Finish the routed section and swap the two pins (one undo step for the swap)";
    btn.onclick = () => { chip.hidden = true; chipKey = ""; host.executeKey?.("escape"); swapNow(c.partId, c.pins[0], c.pins[1])?.then?.(() => host.info("Pins " + c.pins[0] + " ↔ " + c.pins[1] + " of " + (c.ref || "the part") + " swapped. Route the last section of the pair again: it now arrives uncrossed.")); };
    // The chip belongs to the active canvas: it joins that canvas's layer (shell/ui/owner-layer.js), so menus,
    // floating panels and dialogs over the canvas cover it too.
    const pane = host.panes().find(p => p.active), layer = globalThis.WaffleLayer;
    if (!pane) { chip.hidden = true; return; }
    layer.attach(chip, pane.canvas);
    const r = pane?.canvas.getBoundingClientRect();
    chip.hidden = false;
    if (r) { const w = chip.getBoundingClientRect().width; layer.at(chip, Math.max(r.left + 8, r.left + r.width / 2 - w / 2), r.top + 52); }
  }
  function attach(h) {
    host = h;
    host.addRenderer(() => { try { if (typeof document !== "undefined") crossedChip(); } catch { /* no live route */ } return null; });
    host.registerAction("pin-swap", () => startTool("pin"));
    host.registerAction("gate-swap", () => startTool("gate"));
    host.registerAction("swap-optimise", openOptimiser);
    host.addRenderer(d => (tool || proposal) && d.kind === "pcb" ? {overlay} : null);
    host.on?.("document", () => { stopTool(); });
    host.on?.("tool", t => { if (t !== "select") stopTool(); });
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({info, peers, gatePairs, gateOf, planPin, planGate, applyBoard, optimise, applyPlans, backAnnotate, ecoPlanner, SCH, rewire, register,
    terminals, canSwap, swapNow, start: k => host && startTool(k === "gate" ? "gate" : "pin"), optimiser: () => host && openOptimiser(), attach});
})();
