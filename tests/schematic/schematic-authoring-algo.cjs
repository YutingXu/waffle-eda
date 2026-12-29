"use strict";
// Independent naive-oracle parity and deterministic scaling regression tests for algorithmic upgrades in
// app/packages/schematic-authoring/:
//   1. WaffleWireEdit: autoJunctions, pruneJunctions, nearItems, joining
//   2. WaffleSchChannels: settle, reconcileArrived, findAttachedIds, outOfStep, buildPlan/linkedOwners
//   3. WaffleSchObjects.hops: Bentley-Ottmann orthogonal sweep-line
//   4. WaffleAltiumTools.connection: spatial BFS for S C / S P
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "spatial", "parts", "placement", "sch-objects", "hierarchy",
  "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel",
  "rooms", "connectivity", "component-match", "channels", "wire-edit",
  "paste-plan", "edit-selection", "pcb-edit", "smart-guides", "altium-tools"
]) require(appFile(m + ".js"));

const A = Waffle, WE = WaffleWireEdit, CH = WaffleSchChannels, SO = WaffleSchObjects, AT = WaffleAltiumTools;
const CONTACT = 0.00011;
const sorted = xs => [...xs].sort();
const clone = x => JSON.parse(JSON.stringify(x));
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

// ------------------------------------------------------------------ independent naive O(N^2) oracles
function naiveNeedsJunction(p, items, defs) {
  const dirs = [], at = [], runs = [], terms = [];
  const passesOver = i => i.kind === "part" || SO.KINDS.has(i.kind);
  const ray = (v, q) => {
    if (!q || A.same(v, q)) return;
    const dx = q[0] - v[0], dy = q[1] - v[1], len = Math.hypot(dx, dy);
    if (!len) return;
    const ux = dx / len, uy = dy / len;
    if (!dirs.some(([vx, vy]) => Math.abs(ux * vy - uy * vx) <= 1e-6 && ux * vx + uy * vy > 0)) dirs.push([ux, uy]);
  };
  for (const w of items) {
    if (passesOver(w)) { terms.push(w); continue; }
    if (w.kind !== "wire" || A.isImplicitWire?.(w) || !(w.points?.length >= 2)) continue;
    const pts = A.wireVertices(w.points);
    runs.push([w, pts]);
    for (let i = 0; i < pts.length; i++) if (A.same(pts[i], p)) { ray(pts[i], pts[i - 1]); ray(pts[i], pts[i + 1]); at.push([w, pts, i]); }
  }
  if (dirs.length >= 3) return true;
  const offLine = (pts, i, a, b) => {
    const v = pts[i], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (!len) return false;
    for (const q of [pts[i - 1], pts[i + 1]]) {
      if (!q || A.same(v, q)) continue;
      const qx = q[0] - v[0], qy = q[1] - v[1];
      if (Math.abs(dx * qy - dy * qx) > 1e-6 * len * Math.hypot(qx, qy)) return true;
    }
    return false;
  };
  for (const [w, pts, i] of at) for (const [o, other] of runs) {
    if (o === w) continue;
    for (let n = 1; n < other.length; n++) {
      const a = other[n - 1], b = other[n];
      if (A.nearSegment(pts[i], a, b) < CONTACT && !A.same(pts[i], a) && !A.same(pts[i], b) && offLine(pts, i, a, b)) return true;
    }
  }
  for (const t of terms) {
    if (!A.terminalContacts(t, defs).some(q => A.same(q, p))) continue;
    for (const [, pts] of runs) if (!pts.some(q => A.same(q, p)) && pts.some((q, n) => n && A.nearSegment(p, pts[n - 1], q) < CONTACT)) return true;
  }
  return false;
}

function naiveAutoJunctionKeys(doc, defs) {
  const existing = new Set(doc.items.filter(i => i.kind === "junction").map(i => A.pointKey([i.x, i.y])));
  const placed = new Set();
  const candidates = new Map();
  for (const i of doc.items) {
    if (i.kind === "wire" && i.points?.length >= 2) {
      for (const p of A.wireVertices(i.points)) candidates.set(A.pointKey(p), p);
    } else if (i.kind === "part" || SO.KINDS.has(i.kind)) {
      for (const p of A.terminalContacts(i, defs)) candidates.set(A.pointKey(p), p);
    }
  }
  for (const [k, p] of candidates) {
    if (existing.has(k)) continue;
    if (naiveNeedsJunction(p, doc.items, defs)) placed.add(k);
  }
  return sorted(placed);
}

function naivePruneAutoJunctionKeys(doc, defs, touchedPolys) {
  const onTouched = p => touchedPolys.some(pts => {
    for (let n = 1; n < pts.length; n++) if (A.nearSegment(p, pts[n - 1], pts[n]) < CONTACT) return true;
    return false;
  });
  const dropped = [];
  for (const item of doc.items) {
    if (item.kind !== "junction" || item.auto !== true || item.schSource) continue;
    const p = [item.x, item.y];
    if (onTouched(p) && !naiveNeedsJunction(p, doc.items, defs)) dropped.push(A.pointKey(p));
  }
  return sorted(dropped);
}

function naiveJoiningKeys(doc, defs, dots) {
  const loose = new Set(dots);
  const groups = A.connectivity({...doc, items: doc.items.filter(i => !(i.kind === "junction" && (i.auto || loose.has(i))))}, defs).wireGroup;
  const wires = doc.items.filter(w => w.kind === "wire" && groups.has(w.id)).map(w => [groups.get(w.id), A.wireVertices(w.points)]);
  const parent = new Map();
  const root = k => { while (parent.has(k)) k = parent.get(k); return k; };
  const kept = new Set();
  for (const j of dots) {
    const p = [j.x, j.y], roots = new Set();
    for (const [g, v] of wires) if (v.some((q, n) => n && A.nearSegment(p, v[n - 1], q) < CONTACT)) roots.add(root(g));
    if (roots.size < 2) continue;
    const [first, ...rest] = roots;
    for (const r of rest) parent.set(r, first);
    kept.add(j);
  }
  return kept;
}

function naiveFindAttachedIds(doc, defs, baseItems) {
  const baseSet = new Set(baseItems.map(i => i.id));
  const anchorKeys = new Set(), wires = [];
  for (const i of baseItems) {
    if (i.kind === "part") for (const pin of A.pins(i, defs.get(i.def), "schematic")) anchorKeys.add(A.pointKey(pin.at));
    else if (i.kind === "wire" && i.points?.length) { wires.push(i); for (const p of i.points) anchorKeys.add(A.pointKey(p)); }
    else if (i.kind === "junction" || i.kind === "netlabel") anchorKeys.add(A.pointKey([i.x, i.y]));
    else for (const p of SO.hotspots(i)) anchorKeys.add(A.pointKey(p));
  }
  if (!anchorKeys.size) return [];
  const onWires = (p, ws) => ws.some(w => w.points.some((q, idx) => idx && A.nearSegment(p, w.points[idx - 1], q) <= 1e-4));
  const touchesBase = p => anchorKeys.has(A.pointKey(p)) || onWires(p, wires);
  const attached = [], attachedSet = new Set(), attachedWires = [];
  const tagKinds = new Set(["junction", "netlabel", "power", "port", "offsheet", "noerc"]);
  for (const item of doc.items) {
    if (baseSet.has(item.id) || SO.isFrame(item)) continue;
    if (item.kind === "wire" && item.points?.length >= 2 && touchesBase(item.points[0]) && touchesBase(item.points.at(-1))) {
      attached.push(item.id); attachedSet.add(item.id); attachedWires.push(item);
    }
  }
  for (const item of doc.items) {
    if (baseSet.has(item.id) || attachedSet.has(item.id) || SO.isFrame(item)) continue;
    if (tagKinds.has(item.kind) && (touchesBase([item.x, item.y]) || onWires([item.x, item.y], attachedWires))) {
      attached.push(item.id); attachedSet.add(item.id);
    }
  }
  return attached;
}

function naiveHops(doc) {
  const HOP = 0.7;
  const wires = doc.items.filter(i => i.kind === "wire");
  const junctions = new Set(doc.items.filter(i => i.kind === "junction").map(i => A.pointKey([i.x, i.y])));
  const H = [], V = [];
  for (const w of wires) {
    const pts = A.wireVertices(w.points);
    for (let n = 1; n < pts.length; n++) {
      const a = pts[n - 1], b = pts[n];
      if (Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[0] - b[0]) > 1e-6) H.push({w, n, y: a[1], x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0])});
      else if (Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) > 1e-6) V.push({w, x: a[0], y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1])});
    }
  }
  V.sort((p, q) => p.x - q.x);
  const map = new Map(), eps = HOP + 1e-3;
  for (const h of H) {
    for (const v of V) {
      if (v.x < h.x0 + eps || v.x > h.x1 - eps) continue;
      if (v.w === h.w || !(h.y > v.y0 + 1e-6 && h.y < v.y1 - 1e-6) || junctions.has(A.pointKey([v.x, h.y]))) continue;
      const key = h.w.id + "/" + h.n;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(v.x);
    }
  }
  return map;
}

function naiveConnection(doc, defs, seedIds, o = {}) {
  const {pointSegmentDistance: ptSeg} = WaffleGeometry;
  const copperItem = i => !i.keepout && (i.kind === "via" || i.kind === "track" && Array.isArray(i.points) && i.points.length > 1 && WaffleLayers.index(i.layer) >= 0);
  const ends = i => i.kind === "via" ? [[i.x, i.y]] : [i.points[0], i.points[i.points.length - 1]];
  const pathOf = i => i.kind === "via" ? [[i.x, i.y]] : i.points;
  const reachOf = i => i.kind === "via" ? (i.diameter || 0.6) / 2 : (i.width || 0.2) / 2;
  const distPath = (p, pts) => pts.length === 1 ? Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1])
    : pts.reduce((d, q, k) => k ? Math.min(d, ptSeg(p, pts[k - 1], q)) : d, Infinity);
  const joints = (a, b) => {
    if (a.kind === "track" && b.kind === "track" && a.layer !== b.layer) return [];
    const tol = Math.max(reachOf(a), reachOf(b)) + 1e-4, out = [];
    for (const q of ends(a)) if (distPath(q, pathOf(b)) <= tol) out.push(q);
    for (const q of ends(b)) if (distPath(q, pathOf(a)) <= tol) out.push(q);
    return out;
  };
  const all = [];
  for (const i of doc.items) {
    if (i.kind === "pad") all.push({id: i.id, at: [i.x, i.y], r: Math.max(i.w || i.diameter || 0.5, i.h || i.diameter || 0.5) / 2, layer: WaffleLayers.padLayer(null, i), net: i.net || ""});
    else if (i.kind === "part") for (const p of A.pins(i, defs.get(i.def), "pcb"))
      all.push({id: null, part: i.id, at: p.at, r: Math.max(p.w || p.diameter || 0.5, p.h || p.diameter || 0.5) / 2, layer: WaffleLayers.padLayer(i, p), net: i.pinNets?.[p.number] ?? p.net ?? ""});
  }
  const onPadLayer = (c, pad) => c.kind === "via" || !pad.layer || pad.layer === "Multi" || pad.layer === c.layer;
  const atPad = (c, pad) => onPadLayer(c, pad) && ends(c).some(q => Math.hypot(q[0] - pad.at[0], q[1] - pad.at[1]) <= pad.r + 1e-4);
  const byId = new Map(doc.items.map(i => [i.id, i])), seeds = seedIds.map(id => byId.get(id)).filter(Boolean);
  const seedParts = new Set(seeds.filter(i => i.kind === "part").map(i => i.id));
  const nets = new Set([...seeds.filter(i => i.kind !== "part").map(i => i.net || ""), ...all.filter(p => seedParts.has(p.part)).map(p => p.net)]);
  const pads = all.filter(p => nets.has(p.net) || !p.net);
  const copper = doc.items.filter(i => copperItem(i) && nets.has(i.net || ""));
  const seen = new Set(), out = [], todo = [];
  const visit = c => { if (!seen.has(c.id)) { seen.add(c.id); out.push(c.id); todo.push(c); } };
  for (const s of seeds) {
    if (copperItem(s)) visit(s);
    else if (s.kind === "pad" || s.kind === "part") {
      const mine = pads.filter(p => p.id === s.id || p.part === s.id);
      for (const c of copper) if (mine.some(p => atPad(c, p))) visit(c);
    }
  }
  const padSeen = new Set();
  while (todo.length) {
    const a = todo.pop();
    for (const b of copper) {
      if (seen.has(b.id)) continue;
      const js = joints(a, b); if (!js.length) continue;
      if (!o.physical && js.every(q => pads.some(p => onPadLayer(a, p) && onPadLayer(b, p) && Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) <= p.r + 1e-4))) continue;
      visit(b);
    }
    if (o.physical) for (const p of pads) {
      const key = p.id || p.part + "@" + p.at.join(",");
      if (padSeen.has(key) || !atPad(a, p)) continue;
      padSeen.add(key); if (p.id && !seen.has(p.id)) { seen.add(p.id); out.push(p.id); }
      for (const b of copper) if (!seen.has(b.id) && atPad(b, p)) visit(b);
    }
  }
  return out;
}

// ------------------------------------------------------------------ 1. WaffleWireEdit oracle parity
{
  const def = {
    id: "ic2", name: "IC2", prefix: "U",
    symbol: {
      pins: [
        {number: "1", name: "A", x: -5.08, y: 0},
        {number: "2", name: "B", x: 5.08, y: 0},
        {number: "3", name: "C", x: 0, y: -5.08},
        {number: "4", name: "D", x: 0, y: 5.08}
      ],
      shapes: []
    }
  };
  const defs = new Map([[def.id, def]]);
  const makeWireStressSheet = () => {
    const items = [];
    // Long horizontal trunk wires spanning >2000 mm (>64 * 25.4 mm cells)
    for (let r = 0; r < 6; r++) items.push({id: "trunk" + r, kind: "wire", points: [[0, r * 25.4], [2540, r * 25.4]]});
    for (let c = 0; c < 40; c++) {
      const x = 25.4 + c * 50.8;
      items.push({id: "tap" + c, kind: "wire", points: [[x, 0], [x, 12.7]]});
      items.push({id: "cross" + c, kind: "wire", points: [[x + 5.08, 12.7], [x + 5.08, 38.1]]});
      items.push({id: "col" + c, kind: "wire", points: [[x, 50.8], [x + 10.16, 50.8]]});
      items.push({id: "dmain" + c, kind: "wire", points: [[x, 200], [x + 10, 210]]});
      items.push({id: "dtap" + c, kind: "wire", points: [[x + 5, 205], [x + 8, 202]]});
      items.push({
        id: "u" + c, kind: "part", def: def.id, ref: "U" + (c + 1),
        x, y: 76.2, angle: (c % 4) * 90, ...(c % 2 ? {mirror: true} : {})
      });
      items.push(SO.make("power", [x + 2.54, 101.6], {text: "GND", style: "gnd"}));
      items.push({id: "nl" + c, kind: "netlabel", x: x + 2.54, y: 127.0, text: "SIG" + c});
    }
    items.push({id: "jmanual", kind: "junction", x: 25.4, y: 0});
    return {...A.sheet("schematic", "Stress"), items};
  };

  // 1a. autoJunctions vs independent naive oracle
  const sFast = makeWireStressSheet();
  const expectedDots = naiveAutoJunctionKeys(sFast, defs);
  const fastDots = WE.autoJunctions(sFast, null, {force: true, defs});
  const dotKeys = list => sorted(list.map(j => A.pointKey([j.x, j.y])));
  assert.deepEqual(dotKeys(fastDots), expectedDots, "autoJunctions matches independent naive oracle");
  assert.ok(fastDots.length > 100, "autoJunctions placed expected junctions on stress sheet");

  // 1b. pruneJunctions + nearItems vs independent naive oracle
  const sPrune = clone(sFast), removedPolys = [];
  sPrune.items = sPrune.items.filter(i => {
    if (i.kind === "wire" && i.id.startsWith("tap") && (+i.id.slice(3) % 2 === 0)) {
      removedPolys.push(i.points.map(p => p.slice()));
      return false;
    }
    return true;
  });
  sPrune.items.push({id: "jalt", kind: "junction", x: 999, y: 999, auto: true, schSource: {record: 1}});
  const expectedPruned = naivePruneAutoJunctionKeys(sPrune, defs, removedPolys);
  const outFast = WE.finish(sPrune, defs, [], {beforePolys: removedPolys});
  assert.deepEqual(dotKeys(outFast.filter(i => i.kind === "junction")), expectedPruned, "pruneJunctions matches independent naive oracle");
  assert.ok(sPrune.items.some(i => i.id === "jalt"), "schSource auto junction preserved");

  // 1c. joining() via finish() vs independent naive oracle
  const items = [];
  for (let i = 0; i < 30; i++) {
    items.push({id: "h" + i, kind: "wire", points: [[0, i * 10], [300, i * 10]]});
    items.push({id: "v" + i, kind: "wire", points: [[i * 10 + 5, -5], [i * 10 + 5, 305]]});
  }
  const movedDots = [];
  for (let i = 0; i < 20; i++) {
    const d1 = {id: "jc" + i, kind: "junction", x: i * 10 + 5, y: i * 10, auto: true};
    const d2 = {id: "jd" + i, kind: "junction", x: 500 + i * 10, y: 500, auto: true};
    items.push(d1, d2);
    movedDots.push(d1, d2);
  }
  const dup1 = {id: "jdup1", kind: "junction", x: 15, y: 0, auto: true};
  const dup2 = {id: "jdup2", kind: "junction", x: 15, y: 0, auto: true};
  items.push(dup1, dup2);
  movedDots.push(dup1, dup2);
  const joinDoc = {...A.sheet("schematic", "Join"), items};
  const expectedKept = naiveJoiningKeys(joinDoc, defs, movedDots);
  const expectedKeptKeys = sorted([...expectedKept].map(j => A.pointKey([j.x, j.y])));
  WE.finish(joinDoc, defs, movedDots);
  const actualKept = joinDoc.items.filter(i => i.kind === "junction");
  assert.ok(actualKept.every(j => !j.auto), "kept joining dots become manual");
  assert.deepEqual(dotKeys(actualKept), expectedKeptKeys, "joining() matches independent naive oracle");

  // 1d. Empty and 1-wire edge cases
  assert.deepEqual(WE.autoJunctions({...A.sheet("schematic", "Empty"), items: []}, null, {force: true, defs}), []);
  assert.deepEqual(WE.autoJunctions({...A.sheet("schematic", "One"), items: [{id: "w1", kind: "wire", points: [[0, 0], [10, 0]]}]}, null, {force: true, defs}), []);
}

// ------------------------------------------------------------------ 2. WaffleSchChannels oracle parity & batched snapshot
{
  const makeFixture = (nParts, nChannels, designatorMode = "suffix") => {
    const p = WaffleParts.example();
    const sch = p.documents.find(d => d.kind === "schematic");
    const defs = new Map(p.library.map(d => [d.id, d]));
    const rDef = p.library.find(d => d.prefix === "R") || p.library[0];
    sch.items = [];
    for (let i = 0; i < nParts; i++) {
      const x = 10.16 + (i % 5) * 20.32, y = 10.16 + Math.floor(i / 5) * 15.24;
      const part = A.instantiate(p, rDef, [x, y], 0);
      part.ref = "R" + (i + 1);
      sch.items.push(part);
      const pins = A.pins(part, rDef, "schematic");
      if (pins.length >= 2) {
        const [p0, p1] = [pins[0].at, pins[1].at];
        sch.items.push({id: A.id(), kind: "wire", points: [[p0[0], p0[1]], [p0[0] - 5.08, p0[1]]]});
        sch.items.push({id: A.id(), kind: "wire", points: [[p1[0], p1[1]], [p1[0] + 5.08, p1[1]]]});
        sch.items.push({id: A.id(), kind: "netlabel", x: p1[0] + 5.08, y: p1[1], text: "NET_" + i});
      }
    }
    const seedIds = sch.items.map(i => i.id);
    const plan = CH.buildPlan(p, sch, defs, seedIds, {count: nChannels, prefix: "CH", layout: "grid", designatorMode, wrapFrames: true});
    CH.applyPlan(p, sch, plan, {defs});
    return {p, sch, defs, group: sch.channelGroups[0]};
  };

  // 2a. findAttachedIds vs independent naive oracle
  {
    const {sch, defs} = makeFixture(20, 4);
    const allParts = sch.items.filter(i => i.kind === "part");
    const rDef = defs.get(allParts[0].def);
    for (let i = 0; i + 1 < 20; i += 2) {
      const aPins = A.pins(allParts[i], rDef, "schematic"), bPins = A.pins(allParts[i + 1], rDef, "schematic");
      const mid = [(aPins[1].at[0] + bPins[0].at[0]) / 2, aPins[1].at[1]];
      sch.items.push({id: A.id(), kind: "wire", points: [aPins[1].at.slice(), mid, bPins[0].at.slice()]});
      sch.items.push({id: A.id(), kind: "netlabel", x: mid[0], y: mid[1], text: "BR_" + i});
      sch.items.push({id: A.id(), kind: "junction", x: mid[0], y: mid[1]});
    }
    const seedIds = [
      ...allParts.slice(0, 20).map(i => i.id),
      ...sch.items.filter(i => i.kind === "wire").slice(0, 20).map(i => i.id)
    ];
    const seedSet = new Set(seedIds);
    const baseItems = sch.items.filter(i => seedSet.has(i.id));
    const fast = CH.collectSelection(sch, defs, seedIds, {includeAttached: true});
    const expected = naiveFindAttachedIds(sch, defs, baseItems);
    assert.deepEqual(sorted(fast.attachedIds), sorted(expected), "findAttachedIds spatial matches independent naive oracle");
    assert.ok(fast.attachedIds.length >= 30, "findAttachedIds discovered attached bridge wires, junctions and labels");
  }

  // 2a2. findAttachedIds exact IEEE-754 decimal boundary parity when segIndex is active (segs.length > 8)
  // For wire (-5.9, 0)-(4.1, 0) and point (4.1001, 0):
  //   Waffle.nearSegment([4.1001, 0], [-5.9, 0], [4.1, 0]) = 9.999999999976694e-5 <= 1e-4 (true),
  //   while 4.1 + 1e-4 = 4.100099999999999 < 4.1001 (fails zero-slack spatial box query!).
  {
    const baseWires = [
      {id: "bw0", kind: "wire", points: [[-5.9, 0], [4.1, 0]]},
      {id: "bw1", kind: "wire", points: [[1.2, 0], [11.2, 0]]}
    ];
    for (let i = 2; i <= 11; i++) baseWires.push({id: "bw" + i, kind: "wire", points: [[0, i * 10], [10, i * 10]]});
    const nlExact = {id: "nl0", kind: "netlabel", x: 4.1001, y: 0, text: "EDGE"};
    const nlNear = {id: "nl1", kind: "netlabel", x: 11.2001, y: 0, text: "NEAR_OUT"};
    const bridgeExact = {id: "br0", kind: "wire", points: [[4.1001, 0], [0, 20]]};
    const bDoc = {...A.sheet("schematic", "AttachBoundary"), items: [...baseWires, nlExact, nlNear, bridgeExact]};
    const seedIds = baseWires.map(w => w.id);
    const fast = CH.collectSelection(bDoc, new Map(), seedIds, {includeAttached: true});
    const expected = naiveFindAttachedIds(bDoc, new Map(), baseWires);
    assert.deepEqual(sorted(fast.attachedIds), sorted(expected), "findAttachedIds matches naive oracle at IEEE-754 exact decimal boundary");
    assert.ok(fast.attachedIds.includes("nl0"), "netlabel at (4.1001, 0) on wire (-5.9,0)-(4.1,0) is attached");
    assert.ok(fast.attachedIds.includes("br0"), "bridge wire starting at exact boundary (4.1001, 0) is attached");
  }

  // 2b. settle() batches wireSnapshot to O(1) per group instead of O(M * C) and preserves Undo/Redo parity
  {
    const {p, sch, defs, group} = makeFixture(12, 8, "suffix");
    const master = group.channels.find(c => c.role === "master");
    const beforeDoc = clone(sch);
    CH.prepareSettle(sch);
    const masterIds = new Set(Object.values(master.members));
    for (const item of sch.items) if (masterIds.has(item.id)) A.moveItem(item, 2.54, 5.08);
    let snapCalls = 0;
    const origSnap = WE.wireSnapshot;
    WE.wireSnapshot = (...args) => { snapCalls++; return origSnap(...args); };
    let touched;
    try { touched = CH.settle(p, sch, defs); } finally { WE.wireSnapshot = origSnap; }
    assert.equal(snapCalls, 1, "settle() snapshots all moved channel items in ONE batched wireSnapshot call");
    assert.ok(touched.length >= 12 * 7, "all linked channel items settled");
    assert.deepEqual(CH.outOfStep(p, sch, defs, group), [], "all linked channels are in step after settle");

    // Undo/Redo parity
    const afterDoc = clone(sch);
    sch.items = beforeDoc.items;
    sch.channelGroups = beforeDoc.channelGroups;
    CH.prepareSettle(sch);
    const m2 = sch.channelGroups[0].channels.find(c => c.role === "master");
    const m2Ids = new Set(Object.values(m2.members));
    for (const item of sch.items) if (m2Ids.has(item.id)) A.moveItem(item, 2.54, 5.08);
    CH.settle(p, sch, defs);
    assert.equal(sch.items.length, afterDoc.items.length, "undo/redo settles to identical item count");
    assert.deepEqual(CH.outOfStep(p, sch, defs), [], "undo/redo stays in step");
  }

  // 2c. sequence-mode prefix change in settle() & outOfStep()
  {
    const {p, sch, defs, group} = makeFixture(4, 4, "sequence");
    const master = group.channels.find(c => c.role === "master");
    const mPart = sch.items.find(i => i.kind === "part" && Object.values(master.members).includes(i.id));
    CH.prepareSettle(sch);
    mPart.ref = "C1";
    CH.settle(p, sch, defs);
    const chParts = group.channels.map(ch => sch.items.find(i => i.id === ch.members[mPart.id]));
    const refs = chParts.map(x => x.ref);
    assert.equal(new Set(refs).size, 4, "sequence mode assigns 4 distinct C* designators");
    assert.ok(refs.every(r => /^C\d+$/.test(r)), "all linked channels followed Master prefix change");
    assert.deepEqual(CH.outOfStep(p, sch, defs, group), [], "outOfStep agrees in sequence mode");
  }

  // 2d. reconcileArrived() batches wireSnapshot to O(1) per group
  {
    const {p, sch, defs, group} = makeFixture(6, 4, "suffix");
    const master = group.channels.find(c => c.role === "master");
    CH.captureBaselines(sch);
    const masterIds = new Set(Object.values(master.members));
    for (const item of sch.items) if (masterIds.has(item.id)) A.moveItem(item, 5.08, 0);
    let snapCalls = 0;
    const origSnap = WE.wireSnapshot;
    WE.wireSnapshot = (...args) => { snapCalls++; return origSnap(...args); };
    let arrived;
    try { arrived = CH.reconcileArrived(p, {doc: sch}, defs); } finally { WE.wireSnapshot = origSnap; }
    assert.equal(snapCalls, 1, "reconcileArrived() calls wireSnapshot once per group");
    assert.equal(arrived.length, 1);
    assert.deepEqual(CH.outOfStep(p, sch, defs, group), [], "channels in step after reconcileArrived");
  }

  // 2e. linkedOwners and buildPlan overlap guard
  {
    const {p, sch, defs, group} = makeFixture(4, 3);
    const linkedIds = Object.values(group.channels[1].members);
    const targets = sch.items.filter(i => linkedIds.includes(i.id));
    assert.equal(CH.linkedOwners(sch, targets).length, targets.length, "linkedOwners matches every linked target");
    assert.throws(() => CH.buildPlan(p, sch, defs, linkedIds), /already belongs to an existing channel group/);
  }
}

// ------------------------------------------------------------------ 3. WaffleSchObjects.hops sweep-line oracle parity
{
  const HOP = 0.7;
  const canonHops = m => sorted([...m.entries()].map(([k, xs]) => [k, [...xs].sort((a, b) => a - b)]));
  const edgeDoc = {
    ...A.sheet("schematic", "HopEdges"), hopOvers: true, items: [
      {id: "h1", kind: "wire", points: [[0, 10], [100, 10]]},
      {id: "h2", kind: "wire", points: [[0, 20], [100, 20]]},
      {id: "v1", kind: "wire", points: [[25, 0], [25, 30]]},
      {id: "v2", kind: "wire", points: [[25, 5], [25, 25]]},
      {id: "vend", kind: "wire", points: [[35, 0], [35, 10]]},
      {id: "vbd0", kind: "wire", points: [[40, 10 - 1e-6], [40, 30]]},
      {id: "vbd1", kind: "wire", points: [[45, 0], [45, 10 + 1e-6]]},
      {id: "vtiny", kind: "wire", points: [[50, 10 - 5e-7], [50, 10 + 5e-7]]},
      {id: "vnear0", kind: "wire", points: [[HOP + 5e-4, 0], [HOP + 5e-4, 30]]},
      {id: "vnear1", kind: "wire", points: [[HOP + 2e-3, 0], [HOP + 2e-3, 30]]},
      {id: "self", kind: "wire", points: [[60, 0], [60, 30], [80, 30], [80, 15], [50, 15]]},
      {id: "diag", kind: "wire", points: [[10, 0], [90, 30]]},
      {id: "vj", kind: "wire", points: [[70, 0], [70, 30]]},
      {id: "j1", kind: "junction", x: 70, y: 10}
    ]
  };
  assert.deepEqual(canonHops(SO.hops(edgeDoc, true)), canonHops(naiveHops(edgeDoc)), "hops() matches naive oracle on edge cases");
  assert.deepEqual(canonHops(SO.hops({...A.sheet("schematic", "Empty"), hopOvers: true, items: []}, true)), []);

  const rand = rng(20261229);
  const randItems = [];
  for (let i = 0; i < 120; i++) {
    const x0 = Math.floor(rand() * 40) * 2.54, y0 = Math.floor(rand() * 40) * 2.54;
    const len = (1 + Math.floor(rand() * 20)) * 2.54;
    if (i % 2 === 0) randItems.push({id: "rh" + i, kind: "wire", points: [[x0, y0], [x0 + len, y0]]});
    else randItems.push({id: "rv" + i, kind: "wire", points: [[x0, y0], [x0, y0 + len]]});
  }
  for (let j = 0; j < 40; j++) randItems.push({id: "rj" + j, kind: "junction", x: Math.floor(rand() * 40) * 2.54, y: Math.floor(rand() * 40) * 2.54});
  const randDoc = {...A.sheet("schematic", "RandHops"), hopOvers: true, items: randItems};
  assert.deepEqual(canonHops(SO.hops(randDoc, true)), canonHops(naiveHops(randDoc)), "hops() matches naive oracle on randomized stress sheet");
}

// ------------------------------------------------------------------ 4. WaffleAltiumTools.connection oracle parity
{
  const fpDef = {
    id: "pkg", name: "PKG", prefix: "U",
    footprint: {
      pads: [
        {number: "1", x: -2, y: 0, w: 1.2, h: 1.2, layer: "Top"},
        {number: "2", x: 2, y: 0, w: 1.2, h: 1.2, layer: "Bottom"},
        {number: "3", x: 0, y: 2, w: 1.4, h: 1.4, layer: "Multi"}
      ],
      shapes: []
    }
  };
  const defs = new Map([[fpDef.id, fpDef]]);
  const items = [];
  for (let i = 0; i < 40; i++) {
    const x = i * 10, y = (i % 4) * 10;
    items.push({id: "p" + i, kind: "pad", x, y, w: 1, h: 1, net: "GND", layer: i % 3 === 0 ? "Multi" : i % 2 ? "Top" : "Bottom"});
    items.push({id: "t" + i, kind: "track", points: [[x, y], [x + 5, y], [x + 5, y + 5]], width: 0.25, layer: i % 2 ? "Top" : "Bottom", net: "GND"});
    items.push({id: "t2_" + i, kind: "track", points: [[x + 5, y + 5], [x + 10, ((i + 1) % 4) * 10]], width: 0.25, layer: i % 2 ? "Top" : "Bottom", net: "GND"});
    if (i % 2 === 0) items.push({id: "v" + i, kind: "via", x: x + 5, y: y + 5, diameter: 0.8, drill: 0.4, layer: "Multi", net: "GND"});
  }
  items.push({id: "bigvia", kind: "via", x: 0, y: 50, diameter: 6.0, drill: 1.0, layer: "Multi", net: "GND"});
  items.push({id: "thintrack", kind: "track", points: [[2.95, 50], [10, 50]], width: 0.15, layer: "Top", net: "GND"});
  items.push({id: "u1", kind: "part", def: "pkg", ref: "U1", x: 20, y: 50, angle: 90, pinNets: {"1": "GND", "2": "GND", "3": "GND"}});
  items.push({id: "u2", kind: "part", def: "pkg", ref: "U2", x: 30, y: 50, angle: 180, mirror: true, pinNets: {"1": "GND", "2": "GND", "3": "GND"}});
  items.push({id: "tu1", kind: "track", points: [[10, 50], [20, 48]], width: 0.2, layer: "Top", net: "GND"});
  items.push({id: "other", kind: "track", points: [[0, 0], [10, 0]], width: 0.25, layer: "Top", net: "VCC"});
  const board = {id: "b", kind: "pcb", items};
  for (const seed of [["t0"], ["t5"], ["p0"], ["v2"], ["bigvia"], ["thintrack"], ["u1"], ["other"], []]) {
    for (const physical of [false, true]) {
      assert.deepEqual(
        sorted(AT.connection(board, defs, seed, {physical})),
        sorted(naiveConnection(board, defs, seed, {physical})),
        "connection(" + seed + ", physical=" + physical + ") matches independent naive oracle"
      );
    }
  }
  assert.ok(AT.connection(board, defs, ["bigvia"]).includes("thintrack"), "huge via joins thin track across reach difference");

  // 4b. Exact IEEE-754 decimal boundary parity when padIndex & copperIndex are active (pads.length > 8, copper.length > 8)
  // Reproduces px=0.1, pr=0.25, qx=0.3501 where 0.1 + 0.25 + 1e-4 = 0.35009999999999997 < 0.3501,
  // while Math.hypot(0.3501 - 0.1, 0) === 0.2501 <= 0.25 + 1e-4 is true.
  {
    const bItems = [
      {id: "p0", kind: "pad", x: 0.1, y: 0, w: 0.5, h: 0.5, net: "N", layer: "Top"},
      {id: "t1", kind: "track", points: [[0.3501, 0], [5, 0]], width: 0.2, layer: "Top", net: "N"},
      {id: "t2", kind: "track", points: [[0.1, 0], [-5, 0]], width: 0.2, layer: "Top", net: "N"},
      // Also test !physical pad-blocking at the exact boundary: t3 & t4 meet strictly at (0.3501, 0) inside p0's boundary
      {id: "t3", kind: "track", points: [[0.3501, 0], [0.3501, 5]], width: 0.2, layer: "Top", net: "N"},
      // Malformed negative dimensions must not produce inverted WaffleSpatial boxes
      {id: "pneg", kind: "pad", x: 50, y: 50, w: -2, h: -2, net: "N", layer: "Top"},
      {id: "tneg", kind: "track", points: [[50, 50], [55, 50]], width: -0.5, layer: "Top", net: "N"},
      {id: "vneg", kind: "via", x: 55, y: 50, diameter: -1, drill: 0.3, layer: "Multi", net: "N"}
    ];
    for (let i = 1; i <= 10; i++) {
      bItems.push({id: "pad_fill_" + i, kind: "pad", x: 100 + i * 5, y: 0, w: 1, h: 1, net: "N", layer: "Top"});
      bItems.push({id: "trk_fill_" + i, kind: "track", points: [[100 + i * 5, 10], [100 + i * 5, 15]], width: 0.2, layer: "Top", net: "N"});
    }
    const bBoard = {id: "b_edge", kind: "pcb", items: bItems};
    for (const seed of [["t1"], ["t2"], ["p0"], ["tneg"]]) {
      for (const physical of [false, true]) {
        assert.deepEqual(
          sorted(AT.connection(bBoard, defs, seed, {physical})),
          sorted(naiveConnection(bBoard, defs, seed, {physical})),
          "IEEE-754 boundary connection(" + seed + ", physical=" + physical + ") matches naive oracle"
        );
      }
    }
    assert.deepEqual(sorted(AT.connection(bBoard, defs, ["t1"], {physical: true})), ["p0", "t1", "t2", "t3"],
      "physical connection crosses pad at exact IEEE-754 boundary px=0.1, pr=0.25, qx=0.3501");
    assert.deepEqual(sorted(AT.connection(bBoard, defs, ["t1"], {physical: false})), ["t1"],
      "non-physical connection stops at pad boundary px=0.1, pr=0.25, qx=0.3501");
  }
}

// ------------------------------------------------------------------ 5. Deterministic scaling proofs (N vs 4N)
{
  const timeMs = fn => {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    fn();
    return (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
  };

  // 5a. WaffleSchObjects.hops scaling on disjoint wide H and short V segments (O(H*V) -> O((H+V) log V))
  const buildDisjointHops = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      items.push({id: "h" + i, kind: "wire", points: [[0, i * 5], [n * 5, i * 5]]});
      items.push({id: "v" + i, kind: "wire", points: [[i * 5 + 2.5, -20], [i * 5 + 2.5, -10]]});
    }
    return {...A.sheet("schematic", "ScaleHops"), hopOvers: true, items};
  };
  const hopsSmall = buildDisjointHops(400), hopsLarge = buildDisjointHops(1600);
  SO.hops(hopsSmall, true);
  const tHopsSmall = timeMs(() => { assert.equal(SO.hops(hopsSmall, true).size, 0); });
  const tHopsLarge = timeMs(() => { assert.equal(SO.hops(hopsLarge, true).size, 0); });
  assert.ok(tHopsLarge < 250, "hops(N=1600) stays sub-quadratic (" + tHopsLarge.toFixed(1) + " ms vs " + tHopsSmall.toFixed(1) + " ms)");

  // 5b. WaffleWireEdit.autoJunctions scaling with W wires + T terminals (O(W*T) -> O((W+T) log N))
  const buildAutoJunctionScale = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      const y = i * 10;
      items.push({id: "w" + i, kind: "wire", points: [[0, y], [10, y]]});
      items.push(SO.make("power", [5, y], {text: "GND", style: "gnd"}));
    }
    return {...A.sheet("schematic", "ScaleAJ"), items};
  };
  const ajSmall = buildAutoJunctionScale(250), ajLarge = buildAutoJunctionScale(1000);
  const tAjSmall = timeMs(() => { assert.equal(WE.autoJunctions(ajSmall, null, {force: true}).length, 250); });
  const tAjLarge = timeMs(() => { assert.equal(WE.autoJunctions(ajLarge, null, {force: true}).length, 1000); });
  assert.ok(tAjLarge < 500, "autoJunctions(N=1000) stays sub-quadratic (" + tAjLarge.toFixed(1) + " ms vs " + tAjSmall.toFixed(1) + " ms)");

  // 5c. WaffleAltiumTools.connection scaling on a long chain of C tracks + P pads (O(C^2+C*P) -> O((C+P) log(C+P)))
  const buildConnScale = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      items.push({id: "t" + i, kind: "track", points: [[i * 5, 0], [(i + 1) * 5, 0]], width: 0.25, layer: "Top", net: "N"});
      items.push({id: "p" + i, kind: "pad", x: i * 5, y: 20, w: 1, h: 1, layer: "Top", net: "N"});
    }
    return {id: "b", kind: "pcb", items};
  };
  const cSmall = buildConnScale(250), cLarge = buildConnScale(1000);
  const tCSmall = timeMs(() => { assert.equal(AT.connection(cSmall, new Map(), ["t0"], {physical: true}).length, 250); });
  const tCLarge = timeMs(() => { assert.equal(AT.connection(cLarge, new Map(), ["t0"], {physical: true}).length, 1000); });
  assert.ok(tCLarge < 500, "connection(N=1000) stays sub-quadratic (" + tCLarge.toFixed(1) + " ms vs " + tCSmall.toFixed(1) + " ms)");

  console.log(
    "PASS schematic-authoring-algo: oracle parity & scaling ok " +
    `(hops 400->1600: ${tHopsSmall.toFixed(1)}ms->${tHopsLarge.toFixed(1)}ms, ` +
    `autoJunctions 250->1000: ${tAjSmall.toFixed(1)}ms->${tAjLarge.toFixed(1)}ms, ` +
    `connection 250->1000: ${tCSmall.toFixed(1)}ms->${tCLarge.toFixed(1)}ms)`
  );
}
