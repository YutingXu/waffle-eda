"use strict";
// Independent naive-oracle parity and deterministic scaling regression tests for algorithmic upgrades in
// app/packages/schematic-authoring/:
//   1. WaffleWireEdit: autoJunctions, pruneJunctions, nearItems, joining
//   2. WaffleSchChannels: settle, reconcileArrived, findAttachedIds, outOfStep, buildPlan/linkedOwners
//   3. WaffleSchObjects: hops (Bentley-Ottmann), maskedIds, layoutEntries, syncEntries
//   4. WaffleAltiumTools.connection: spatial BFS for S C / S P
//   5. Round 2: channels.js refCounts consistency, multichannel.js, sch-clusters.js, sch-harness.js,
//      sheet-sync.js, dynamic-symbol.js
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "spatial", "parts", "placement", "sch-appearance", "sch-objects", "sch-harness",
  "hierarchy", "net-intent", "sch-clusters", "sheet-sync", "dynamic-symbol",
  "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel",
  "rooms", "connectivity", "component-match", "channels", "wire-edit",
  "paste-plan", "edit-selection", "pcb-edit", "smart-guides", "altium-tools"
]) require(appFile(m + ".js"));

const A = Waffle, WE = WaffleWireEdit, CH = WaffleSchChannels, SO = WaffleSchObjects, AT = WaffleAltiumTools;
const MC = WaffleMultichannel, CL = WaffleSchClusters, SH = WaffleSchHarness, SS = WaffleSheetSync, DS = WaffleDynamicSymbol;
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

  // 2f. Round 2 bug regression: live refCounts sync during settle() when Master renames a sequence-mode
  // part AND another linked part in the same group is directly edited to the newly-taken designator in
  // the same edit (stale refCounts previously missed the taken ref and silently dropped the override).
  {
    const {p, sch, defs, group} = makeFixture(2, 2, "sequence");
    const master = group.channels.find(c => c.role === "master");
    const ch2 = group.channels.find(c => c.role === "linked");
    const mParts = Object.values(master.members).map(id => sch.items.find(i => i.id === id)).filter(i => i?.kind === "part");
    const [m1, m2] = mParts;
    const c1 = sch.items.find(i => i.id === ch2.members[m1.id]);
    const c2 = sch.items.find(i => i.id === ch2.members[m2.id]);
    CH.prepareSettle(sch);
    // Master changes m1: R1 -> C1 (so c1 takes C2) and m2: R2 -> C1 (so c2 expects C3, because C2 is
    // taken by c1). User simultaneously edits c2.ref to "C3" — which matches deriveExpected("C3") iff
    // c1's rename to C2 is visible to refCounts (Round 1's deferred pendingWrites left c1 as R3 so
    // getRefCounts() returned C2 and falsely recorded a spurious override on c2!).
    m1.ref = "C1";
    m2.ref = "C1";
    c2.ref = "C3";
    CH.settle(p, sch, defs);
    assert.equal(c1.ref, "C2", "c1 takes first free C* ref (C2)");
    assert.equal(c2.ref, "C3", "c2 keeps C3");
    assert.ok(!ch2.overrides?.[m2.id]?.includes("ref"), "settle() sees c1's C2 in live refCounts and records no spurious ref override on c2");
  }

  // 2g. Round 2 bug regression: live refCounts sync across multiple groups in reconcileArrived()
  {
    const p = WaffleParts.example();
    const sch = p.documents.find(d => d.kind === "schematic");
    const defs = new Map(p.library.map(d => [d.id, d]));
    const rDef = p.library.find(d => d.prefix === "R") || p.library[0];
    sch.items = [];
    const p1 = A.instantiate(p, rDef, [10.16, 10.16], 0); p1.ref = "R1";
    const p2 = A.instantiate(p, rDef, [10.16, 40.64], 0); p2.ref = "R10";
    sch.items.push(p1, p2);
    const plan1 = CH.buildPlan(p, sch, defs, [p1.id], {count: 2, prefix: "A", layout: "row", designatorMode: "sequence", wrapFrames: true});
    CH.applyPlan(p, sch, plan1, {defs});
    const plan2 = CH.buildPlan(p, sch, defs, [p2.id], {count: 2, prefix: "B", layout: "row", designatorMode: "sequence", wrapFrames: true});
    CH.applyPlan(p, sch, plan2, {defs});
    const [g1, g2] = sch.channelGroups;
    const g1Ch2 = g1.channels.find(c => c.role === "linked");
    const g2Ch2 = g2.channels.find(c => c.role === "linked");
    const g1c = sch.items.find(i => i.id === g1Ch2.members[p1.id]);
    const g2c = sch.items.find(i => i.id === g2Ch2.members[p2.id]);
    // Set g2's baseline ref to "C2" (before g1 takes C2) and master p2 to "C1" so g2's baseline was in-step
    // iff C2 was free; when peer patch changes p1 -> C1 (g1c takes C2) and p2 -> D1, g2c must see updated refCounts.
    CH.captureBaselines(sch);
    p1.ref = "C1";
    p2.ref = "C1";
    CH.reconcileArrived(p, {doc: sch}, defs);
    assert.notEqual(g1c.ref, g2c.ref, "reconcileArrived assigns distinct C* refs across two sequence groups");
    assert.deepEqual([g1c.ref, g2c.ref].sort(), ["C2", "C3"]);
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

  // ------------------------------------------------------------------ 6. Round 2 parity & scaling
  let r2Stats = "";
  // 6a. WaffleSchObjects.maskedIds (>8 compile masks) + layoutEntries / syncEntries parity & scaling
  {
    const naiveMaskedIds = (doc, defs) => {
      const masks = doc.items.filter(i => i.kind === "compilemask" && i.enabled !== false && i.w > 0 && i.h > 0).map(SO.frameBounds);
      const out = new Set();
      for (const i of doc.items) {
        if (i.kind === "compilemask" || i.kind === "blanket") continue;
        let b = null;
        if (["sheetsymbol", "harnessconnector"].includes(i.kind)) b = SO.frameBounds(i);
        else if (["textframe", "image"].includes(i.kind)) b = SO.box(i);
        else if (i.kind === "busentry") b = A.bounds(SO.hotspots(i));
        else if (i.kind === "part" || i.points) b = A.bounds(A.itemPoints(i, defs?.get?.(i.def), "schematic"));
        else if (Number.isFinite(i.x) && Number.isFinite(i.y)) b = [i.x, i.y, i.x, i.y];
        if (b && masks.some(r => b[0] >= r[0] - 1e-6 && b[1] >= r[1] - 1e-6 && b[2] <= r[2] + 1e-6 && b[3] <= r[3] + 1e-6)) out.add(i.id);
      }
      return sorted(out);
    };
    const buildMaskDoc = n => {
      const items = [];
      for (let i = 0; i < n; i++) {
        const x = i * 30;
        items.push(SO.make("compilemask", [x, 0], {w: 20, h: 20, enabled: i % 5 !== 0}));
        items.push({id: "w_in_" + i, kind: "wire", points: [[x + 2, 2], [x + 18, 18]]});
        items.push({id: "w_edge_" + i, kind: "wire", points: [[x, 0], [x + 20, 20]]});
        items.push({id: "w_out_" + i, kind: "wire", points: [[x + 15, 10], [x + 25, 10]]});
        items.push({id: "nl_" + i, kind: "netlabel", x: x + 10, y: 10, text: "N" + i});
      }
      return {...A.sheet("schematic", "MaskScale"), items};
    };
    const mDoc = buildMaskDoc(30);
    assert.deepEqual(sorted(SO.maskedIds(mDoc, new Map())), naiveMaskedIds(mDoc, new Map()), "maskedIds matches naive oracle with 30 masks");
    const mSmall = buildMaskDoc(60), mLarge = buildMaskDoc(240);
    const tMSmall = timeMs(() => { SO.maskedIds(mSmall, new Map()); });
    const tMLarge = timeMs(() => { SO.maskedIds(mLarge, new Map()); });
    assert.ok(tMLarge < 250, "maskedIds(240 masks) stays sub-quadratic (" + tMLarge.toFixed(1) + " ms vs " + tMSmall.toFixed(1) + " ms)");
    r2Stats += `, maskedIds 60->240: ${tMSmall.toFixed(1)}ms->${tMLarge.toFixed(1)}ms`;

    const ports = Array.from({length: 60}, (_, i) => ({id: "p" + i, name: "SIG_" + i, io: i % 2 ? "output" : "input"}));
    const laid = SO.layoutEntries(ports, [{id: "e0", name: "SIG_0", side: "left", offset: 5.08, io: "input"}]);
    assert.equal(laid.length, 59, "layoutEntries skips existing port and lays out remaining 59");
    assert.equal(new Set(laid.filter(e => e.side === "left").map(e => e.offset)).size, laid.filter(e => e.side === "left").length, "left entry offsets distinct");
  }

  // 6b. WaffleSchClusters: frames + Pass 4 localDecor + assignHeadings oracle parity & scaling
  {
    const resDef = {id: "res", name: "R", symbol: {pins: [{number: "1", x: -2, y: 0}, {number: "2", x: 2, y: 0}], shapes: []}, footprint: {pads: [], shapes: []}};
    const cDefs = new Map([[resDef.id, resDef]]);
    const buildClusterDoc = (nFrames, nAuto) => {
      const items = [];
      for (let f = 0; f < nFrames; f++) {
        const fx = f * 80;
        items.push(SO.make("frame", [fx, -120], {w: 40, h: 40, text: "Frame " + f}));
        items.push({id: "fp_" + f, kind: "part", def: "res", ref: "RF" + f, x: fx + 20, y: -100, angle: 0, value: "10k"});
        items.push({id: "fw_" + f, kind: "wire", points: [[fx + 10, -100], [fx + 18, -100]]});
        if (f === 0) {
          items.push(SO.make("busentry", [fx + 12, -90]));
          items.push(SO.make("compilemask", [fx + 5, -115], {w: 8, h: 8}));
          items.push({id: "mk_0", kind: "imageMarkup", x: fx + 25, y: -95});
        }
      }
      for (let i = 0; i < nAuto; i++) {
        const x = (i % 10) * 120, y = Math.floor(i / 10) * 120;
        items.push({id: "ap_" + i, kind: "part", def: "res", ref: "R" + (i + 1), x, y, angle: 0, value: "1k"});
        // Flat wire-only cluster test edge + nearby heading above + attached text note
        items.push({id: "hd_" + i, kind: "textframe", x: x - 5, y: y - 15, w: 20, h: 6, text: "Block " + i});
        items.push({id: "nt_" + i, kind: "label", x: x + 4, y: y + 4, text: "Note " + i});
      }
      return {...A.sheet("schematic", "InfClusters"), sheet: {infinite: true}, items};
    };
    const cDoc = buildClusterDoc(15, 25);
    const fastOut = CL.cluster(cDoc, cDefs);
    // Independent naive O(N^2) oracle for frames, auto-clusters, Pass 4 decor & assignHeadings
    const naiveClusterCheck = (doc, defs) => {
      const frames = doc.items.filter(SO.isFrame);
      const framed = new Set(frames), expected = [];
      for (const f of frames) {
        const contents = SO.frameContents(doc, f, defs);
        for (const m of contents) framed.add(m);
        const fb = SO.frameBounds(f);
        expected.push({id: f.id, kind: "frame", name: f.text, bounds: fb, count: contents.length, itemIds: contents.map(m => m.id)});
      }
      const unframed = doc.items.filter(i => !framed.has(i) && i.kind !== "imageMarkup");
      const parts = unframed.filter(i => i.kind === "part");
      const decors = unframed.filter(i => i.kind === "textframe" || i.kind === "label");
      const near = (a, b, m) => a[0] <= b[2] + m && a[2] >= b[0] - m && a[1] <= b[3] + m && a[3] >= b[1] - m;
      const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
      const clusters = parts.map(p => ({members: [p], bounds: CL.itemBox(p, defs)}));
      const base = clusters.map(c => c.bounds.slice());
      for (const d of decors) {
        const db = CL.itemBox(d, defs);
        const hits = clusters.filter((_, ci) => near(db, base[ci], 18));
        if (hits.length === 1) { hits[0].members.push(d); hits[0].bounds = union(hits[0].bounds, db); }
      }
      const headings = decors.map(d => ({item: d, box: CL.itemBox(d, defs), info: CL.headingInfo(d)})).filter(h => h.info);
      const cands = [];
      clusters.forEach((c, ci) => {
        const [cx0, cy0, cx1, cy1] = c.bounds;
        for (const h of headings) {
          const owner = clusters.findIndex(k => k.members.includes(h.item));
          if (owner >= 0 && owner !== ci) continue;
          const [hx0, hy0, hx1, hy1] = h.box;
          const inside = owner === ci || (hx0 >= cx0 - 2 && hx1 <= cx1 + 2 && hy0 >= cy0 - 2 && hy1 <= cy1 + 2);
          const above = !inside && hx1 >= cx0 - 12 && hx0 <= cx1 + 12 && hy1 >= cy0 - 25 && hy1 <= cy0 + 4 && hy0 <= cy0 + 2;
          if (!inside && !above) continue;
          const gap = inside ? 0 : Math.max(0, cy0 - hy1), ov = Math.max(0, Math.min(cx1, hx1) - Math.max(cx0, hx0));
          cands.push({ci, h, score: (inside ? 0 : 10000) + h.info.rank * 1000 + gap - ov * 0.01});
        }
      });
      cands.sort((a, b) => a.score - b.score || a.ci - b.ci);
      const assigned = new Map(), claimed = new Set();
      for (const {ci, h} of cands) if (!assigned.has(ci) && !claimed.has(h)) { assigned.set(ci, h.info.text); claimed.add(h); }
      clusters.forEach((c, ci) => {
        const itemIds = c.members.map(m => m.id).sort();
        expected.push({id: "auto:" + itemIds[0], kind: "auto", name: assigned.get(ci), bounds: c.bounds, count: c.members.length, itemIds});
      });
      return expected.sort((a, b) => (a.bounds[1] - b.bounds[1]) || (a.bounds[0] - b.bounds[0]) || a.id.localeCompare(b.id));
    };
    assert.deepEqual(fastOut, naiveClusterCheck(cDoc, cDefs), "WaffleSchClusters.cluster spatial matches independent naive oracle bit-for-bit");
    const clSmall = buildClusterDoc(12, 30), clLarge = buildClusterDoc(48, 120);
    const tClSmall = timeMs(() => { CL.cluster(clSmall, cDefs); });
    const tClLarge = timeMs(() => { CL.cluster(clLarge, cDefs); });
    assert.ok(tClLarge < 500, "sch-clusters(168 sections) stays sub-quadratic (" + tClLarge.toFixed(1) + " ms vs " + tClSmall.toFixed(1) + " ms)");
    r2Stats += `, clusters 42->168: ${tClSmall.toFixed(1)}ms->${tClLarge.toFixed(1)}ms`;
  }

  // 6c. WaffleSchHarness.harnessNetworks spatial touching() oracle parity & scaling
  {
    const buildHarnessDoc = n => {
      const items = [];
      for (let i = 0; i < n; i++) {
        const y = i * 20;
        items.push(SH.make("signalharness", [0, y], {points: [[0, y], [40, y]]}));
        items.push(SH.make("harnessconnector", [40, y - 5.08], {harnessType: "BUS_" + i, side: "left", offset: 5.08, entries: ["A", "B"]}));
        // Untyped port sitting directly on the interior of the signal harness
        items.push(SO.make("port", [20, y], {text: "HPORT_" + i, io: "bidirectional"}));
        // Unrelated untyped port away from any harness
        items.push(SO.make("port", [20, y + 10], {text: "FREE_" + i, io: "input"}));
      }
      return {...A.sheet("schematic", "HarnessScale"), items};
    };
    const hDoc = buildHarnessDoc(25);
    const savedSpatial = globalThis.WaffleSpatial;
    let naiveNets, fastNets;
    const canonH = nets => nets.map(g => ({type: g.type, ports: g.ports.map(p => p.name).sort(), members: [...g.members].sort()})).sort((a, b) => a.type.localeCompare(b.type));
    try {
      globalThis.WaffleSpatial = undefined;
      naiveNets = canonH(SH.harnessNetworks(hDoc));
    } finally { globalThis.WaffleSpatial = savedSpatial; }
    fastNets = canonH(SH.harnessNetworks(hDoc));
    assert.deepEqual(fastNets, naiveNets, "harnessNetworks spatial touching() matches naive oracle");
    assert.equal(fastNets.length, 25);
    assert.ok(fastNets.every(g => g.ports.length === 1), "each harness network picked up its untyped interior port");
    const hSmall = buildHarnessDoc(60), hLarge = buildHarnessDoc(240);
    const tHSmall = timeMs(() => { SH.harnessNetworks(hSmall); });
    const tHLarge = timeMs(() => { SH.harnessNetworks(hLarge); });
    assert.ok(tHLarge < 400, "harnessNetworks(240 harnesses) stays sub-quadratic (" + tHLarge.toFixed(1) + " ms vs " + tHSmall.toFixed(1) + " ms)");
    r2Stats += `, harness 60->240: ${tHSmall.toFixed(1)}ms->${tHLarge.toFixed(1)}ms`;
  }

  // 6d. WaffleSheetSync.apply incremental portPlacer + batched remove oracle parity & scaling
  {
    const makeSyncProj = nPorts => {
      const p = WaffleParts.example();
      const parent = p.documents.find(d => d.kind === "schematic");
      const child = A.sheet("schematic", "ChildSync");
      child.items = [];
      for (let i = 0; i < 40; i++) child.items.push({id: "cw_" + i, kind: "wire", points: [[50, i * 2.54], [70, i * 2.54]]});
      // Pre-existing ports to be removed or updated
      for (let i = 0; i < Math.floor(nPorts / 4); i++) {
        child.items.push(SO.make("port", [12.7, 12.7 + i * 5.08], {text: "OLD_" + i, io: "input"}));
      }
      const entries = [];
      for (let i = 0; i < nPorts; i++) {
        entries.push({id: "e_" + i, name: "SIG_" + String(i).padStart(3, "0"), side: i % 3 === 0 ? "right" : "left", offset: (i + 1) * 2.54, io: i % 3 === 0 ? "output" : "input"});
      }
      parent.items = [SO.make("sheetsymbol", [10, 10], {name: "U_CHILD", sheet: child.id, entries})];
      p.documents = [parent, child];
      return {p, parent, child};
    };
    // Exact parity vs independent naive sequential nextPortPoint oracle
    const {p: pFast, child: cFast} = makeSyncProj(32);
    const {p: pRef, child: cRef} = makeSyncProj(32);
    const rowsFast = SS.diff(pFast).rows.map(r => ({...r, action: r.kind === "missing-port" ? "add-port" : r.kind === "missing-entry" ? "remove-port" : "skip"}));
    SS.apply(pFast, rowsFast);
    const naiveApplyChild = (child, rows) => {
      const GRID = 2.54, isPort = i => i.kind === "port";
      for (const r of rows) {
        if (r.action === "add-port" && r.entry) {
          const existing = child.items.filter(isPort), leftSide = r.entry.io !== "output";
          let x = leftSide ? 12.7 : 180.34, y = 12.7;
          if (existing.length) {
            const same = existing.filter(p => leftSide ? (p.angle || 0) !== 180 : (p.angle || 0) === 180);
            const ref = same.length ? same : existing;
            x = leftSide ? Math.min(...ref.map(p => p.x)) : Math.max(...ref.map(p => p.x));
            y = Math.max(...ref.map(p => p.y)) + GRID * 2;
          } else if (child.items.length) {
            const xs = [], ys = [];
            for (const i of child.items) {
              if (Number.isFinite(i.x) && Number.isFinite(i.y)) { xs.push(i.x); ys.push(i.y); }
              else if (Array.isArray(i.points)) for (const q of i.points) { xs.push(q[0]); ys.push(q[1]); }
            }
            if (xs.length) { x = A.snap(leftSide ? Math.min(...xs) - GRID * 4 : Math.max(...xs) + GRID * 4, GRID); y = A.snap(Math.min(...ys), GRID); }
          }
          const occ = new Set(child.items.filter(i => Number.isFinite(i.x) && Number.isFinite(i.y)).map(i => A.pointKey([i.x, i.y])));
          let py = A.snap(y, GRID);
          for (let g = 0; g < 500 && occ.has(A.pointKey([x, py])); g++) py = A.snap(py + GRID * 2, GRID);
          child.items.push(SO.make("port", [A.snap(x, GRID), py], {text: r.name, io: r.entry.io || "unspecified", angle: r.entry.io === "output" ? 180 : 0}));
        } else if (r.action === "remove-port" && r.port) {
          const idx = child.items.findIndex(i => i.id === r.port.id);
          if (idx >= 0) child.items.splice(idx, 1);
        }
      }
    };
    const rowsRef = SS.diff(pRef).rows.map(r => ({...r, action: r.kind === "missing-port" ? "add-port" : r.kind === "missing-entry" ? "remove-port" : "skip"}));
    naiveApplyChild(cRef, rowsRef);
    const portSig = d => d.items.filter(i => i.kind === "port").map(i => [i.text, i.x, i.y, i.angle, i.io]);
    assert.deepEqual(portSig(cFast), portSig(cRef), "WaffleSheetSync.apply matches naive sequential port placement bit-for-bit");

    const {p: ssSmall} = makeSyncProj(50), {p: ssLarge} = makeSyncProj(200);
    const rSmall = SS.diff(ssSmall).rows.map(r => ({...r, action: r.kind === "missing-port" ? "add-port" : r.kind === "missing-entry" ? "remove-port" : "skip"}));
    const rLarge = SS.diff(ssLarge).rows.map(r => ({...r, action: r.kind === "missing-port" ? "add-port" : r.kind === "missing-entry" ? "remove-port" : "skip"}));
    const tSsSmall = timeMs(() => { SS.apply(ssSmall, rSmall); });
    const tSsLarge = timeMs(() => { SS.apply(ssLarge, rLarge); });
    assert.ok(tSsLarge < 300, "sheet-sync.apply(200 ports) stays sub-quadratic (" + tSsLarge.toFixed(1) + " ms vs " + tSsSmall.toFixed(1) + " ms)");
    r2Stats += `, sheetSync 50->200: ${tSsSmall.toFixed(1)}ms->${tSsLarge.toFixed(1)}ms`;
  }

  // 6e. WaffleDynamicSymbol.settle spatial index + mid-settle grow() exact parity & scaling
  {
    const makeDynDoc = (nConns, nWires) => {
      const p = WaffleParts.example();
      const doc = p.documents.find(d => d.kind === "schematic");
      doc.items = [];
      const angles = [0, 90, 180, 270];
      for (let i = 0; i < nConns; i++) {
        const x = (i % 8) * 60 + 20, y = Math.floor(i / 8) * 60 + 20;
        const {def, part} = DS.place(p, doc, [x, y], {width: 4, height: 4, angle: angles[i % 4]});
        if (i % 3 === 1) part.mirror = true;
        // Wire 0 sits at the post-grow slot BEFORE wire 1 triggers grow — must NOT create a pin!
        // Wire 1 hits the bottom slot on left edge, triggering grow(dyn) (+2.54mm on y1).
        // Wire 2 sits at the newly grown slot AFTER wire 1 — MUST create pin 2!
        const [bx0, , , by1] = def.dynamic.body;
        const wPostGrow = A.world([bx0, by1], part), wPostGrowOut = A.world([bx0 - 5.08, by1], part), wPostGrowOut2 = A.world([bx0 - 10.16, by1], part);
        const wTrigger = A.world([bx0, by1 - 2.54], part), wTriggerOut = A.world([bx0 - 5.08, by1 - 2.54], part);
        doc.items.push({id: "w_early_" + i, kind: "wire", points: [wPostGrow, wPostGrowOut]});
        doc.items.push({id: "w_trig_" + i, kind: "wire", points: [wTrigger, wTriggerOut]});
        doc.items.push({id: "w_after_" + i, kind: "wire", points: [wPostGrow, wPostGrowOut2]});
      }
      for (let j = 0; j < nWires; j++) {
        const wx = 1000 + (j % 40) * 10, wy = Math.floor(j / 40) * 10;
        doc.items.push({id: "w_far_" + j, kind: "wire", points: [[wx, wy], [wx + 5, wy]]});
      }
      return {p, doc};
    };
    const {p: pDynFast, doc: dDynFast} = makeDynDoc(12, 40);
    const {p: pDynNaive, doc: dDynNaive} = makeDynDoc(12, 40);
    const savedSpatial = globalThis.WaffleSpatial;
    let nNaive, nFast;
    try {
      globalThis.WaffleSpatial = undefined;
      nNaive = DS.settle(pDynNaive, dDynNaive);
    } finally { globalThis.WaffleSpatial = savedSpatial; }
    nFast = DS.settle(pDynFast, dDynFast);
    const dynSig = proj => proj.library.filter(DS.isDynamic).map(d => ({body: d.dynamic.body, pins: d.dynamic.pins}));
    assert.equal(nFast, nNaive, "dynamic-symbol.settle change count matches naive fallback");
    assert.deepEqual(dynSig(pDynFast), dynSig(pDynNaive), "dynamic-symbol.settle pins & grown bodies match naive fallback bit-for-bit");
    assert.ok(pDynFast.library.filter(DS.isDynamic).every(d => d.dynamic.pins.length === 2), "mid-settle grow() creates pin 1 (trigger) and pin 2 (after) while skipping pre-grow wire");

    const {p: dsSmall, doc: dSmall} = makeDynDoc(15, 200), {p: dsLarge, doc: dLarge} = makeDynDoc(60, 800);
    const tDsSmall = timeMs(() => { DS.settle(dsSmall, dSmall); });
    const tDsLarge = timeMs(() => { DS.settle(dsLarge, dLarge); });
    assert.ok(tDsLarge < 500, "dynamic-symbol.settle(60 connectors, 980 wires) stays sub-quadratic (" + tDsLarge.toFixed(1) + " ms vs " + tDsSmall.toFixed(1) + " ms)");
    r2Stats += `, dynSettle 15->60: ${tDsSmall.toFixed(1)}ms->${tDsLarge.toFixed(1)}ms`;
  }

  // 6f. WaffleMultichannel.syncPlan & ecoRooms scaling (O(C*N + C*P^2) -> O(N + C))
  {
    const makeMCProj = (nCh, nParts) => {
      const p = WaffleParts.example();
      const top = p.documents.find(d => d.kind === "schematic");
      const board = p.documents.find(d => d.kind === "pcb");
      const rDef = p.library.find(d => d.prefix === "R" && d.footprint) || p.library.find(d => d.footprint);
      const child = A.sheet("schematic", "ChSheet");
      child.items = [];
      for (let i = 0; i < nParts; i++) {
        const part = A.instantiate(p, rDef, [10.16 + (i % 10) * 10.16, 10.16 + Math.floor(i / 10) * 10.16], 0);
        part.ref = "R" + (i + 1);
        part.link = "L_" + i;
        child.items.push(part);
      }
      top.items = [SO.make("sheetsymbol", [10, 10], {name: "Repeat(CH,1," + nCh + ")", sheet: child.id, entries: []})];
      board.items = []; board.rooms = [];
      p.documents = [top, child, board];
      return {p, board};
    };
    const {p: mcSmall, board: bSmall} = makeMCProj(16, 20);
    const {p: mcLarge, board: bLarge} = makeMCProj(64, 20);
    let planSmall, planLarge;
    const tMcSmall = timeMs(() => { planSmall = MC.syncPlan(mcSmall, bSmall.id); });
    const tMcLarge = timeMs(() => { planLarge = MC.syncPlan(mcLarge, bLarge.id); });
    assert.equal(planSmall.rooms.length, 16);
    assert.equal(planLarge.rooms.length, 64);
    assert.equal(planLarge.add.length, 64 * 20);
    assert.ok(tMcLarge < 800, "multichannel.syncPlan(64 channels, 1280 parts) stays sub-quadratic (" + tMcLarge.toFixed(1) + " ms vs " + tMcSmall.toFixed(1) + " ms)");

    // ecoRooms scaling (O(C*P^2) -> O(C*P))
    const {p: ecoSmall, board: ebSmall} = makeMCProj(4, 40);
    const {p: ecoLarge, board: ebLarge} = makeMCProj(4, 160);
    const spSmall = MC.syncPlan(ecoSmall, ebSmall.id), spLarge = MC.syncPlan(ecoLarge, ebLarge.id);
    MC.applySync(ecoSmall, {...spSmall, rooms: []});
    MC.applySync(ecoLarge, {...spLarge, rooms: []});
    const tEcoSmall = timeMs(() => { assert.equal(MC.ecoRooms(ecoSmall, ebSmall, spSmall.add.map(x => x.id)).length, 4); });
    const tEcoLarge = timeMs(() => { assert.equal(MC.ecoRooms(ecoLarge, ebLarge, spLarge.add.map(x => x.id)).length, 4); });
    assert.ok(tEcoLarge < 400, "multichannel.ecoRooms(4x160 parts) stays sub-quadratic (" + tEcoLarge.toFixed(1) + " ms vs " + tEcoSmall.toFixed(1) + " ms)");
    r2Stats += `, mcSync 16->64: ${tMcSmall.toFixed(1)}ms->${tMcLarge.toFixed(1)}ms, ecoRooms 40->160: ${tEcoSmall.toFixed(1)}ms->${tEcoLarge.toFixed(1)}ms`;
  }

  console.log(
    "PASS schematic-authoring-algo: oracle parity & scaling ok " +
    `(hops 400->1600: ${tHopsSmall.toFixed(1)}ms->${tHopsLarge.toFixed(1)}ms, ` +
    `autoJunctions 250->1000: ${tAjSmall.toFixed(1)}ms->${tAjLarge.toFixed(1)}ms, ` +
    `connection 250->1000: ${tCSmall.toFixed(1)}ms->${tCLarge.toFixed(1)}ms${r2Stats})`
  );
}
