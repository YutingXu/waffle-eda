"use strict";
// The signal-integrity analysis Design Insights keeps from pass to pass (app/packages/si/si.js
// kept, read by app/packages/insights/insights-pcb.js) against a fresh one. Seeded random edits,
// made the way the editor makes them (declared and undeclared edits, Undo, Redo, a replaced object,
// a renamed id, an object removed and put back, refills), on a board with planes split between
// nets, drawn and poured copper, buses of fast nets, differential pairs, stitching vias, partial
// vias in chains, capacitors and plated holes; a small board and one of thousands of objects (the
// journal indexes lists of 512 and more differently). After every step:
//   * the engine's findings equal a from-scratch pass (WaffleInsights.analyze): every field, the
//     fix of a missing stitching via included;
//   * every net whose kept result the analysis calls current equals a fresh analysis of the net
//     (si.js netSteps on a context of the whole board): its reference events, its return-path
//     rows and their suggested vias, its crosstalk, its pair;
//   * an edit of one object reads the objects around it, not the board;
//   * on an 8-layer board, pour edits and refills of every kind; on a rigid-flex board, copper changed under
//     one track of a run that a flex substack reads;
//   * the cases random edits seldom make: two aggressors of equal coupling, the nearest segment of
//     an aggressor, partial vias in a chain, a suggested via a track comes to, the coupling of two
//     pairs of widths with the same mean, a pass that stops before it ends or whose board changes under it, wide tracks, a pair
//     split where its partner's segments end.
// At the end, what the analysis keeps after the edits equals what one started on the final board
// keeps (nothing is left behind by the edits).
// Run: node tests/checks/insights-si-kept.cjs [--quick]
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), v8 = require("node:v8");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules",
  "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "si", "return-path", "erc", "design-query", "undo-store", "edit-summary", "insights", "insights-pcb", "insights-sch"]) require(P.appFile(m + ".js"));
const A = Waffle, I = WaffleInsights, U = WaffleUndoStore, J = WaffleJournal, S = WaffleStackup, PP = WafflePolygonPour, SI = WaffleSI, SG = WaffleSignals;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
const shown = x => JSON.stringify([x.key, x.check, x.severity, x.title, x.message, x.why, x.objects, x.at, x.net, x.netPair, x.line, x.land, x.box, x.layer, x.value, x.subject, x.fix?.label, x.fix?.preview, x.dismissalKeys]);

// ---------------------------------------------------------------- the board
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const cap = {id: "c0402", name: "C", prefix: "C", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
const tht = {id: "tht", name: "Header", prefix: "J", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}, {number: "2", x: 2.54, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}]}};
const mount = {id: "mount", name: "Mounting hole", prefix: "H", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 6, h: 6, drill: 3.2, shape: "round"}]}};
const library = [cap, tht, mount], defs = new Map(library.map(d => [d.id, d]));
const FAST = ["CLK0", "CLK1", "CLK2", "CLK3", "USB_P", "USB_N", "ETH_P", "ETH_N", "DDR_DQ0", "DDR_DQ1"], SLOW = ["LED_EN", "RESET", "SDA"], POWER = ["GND", "P3V3"];
const NETS = [...FAST, ...SLOW, ...POWER];
let uid = 0;
const fresh = p => p + "-x" + (++uid);
// count: about how many objects. Signal layers Top, Inner 2, Bottom; planes Inner 1 (GND), Inner 3
// split between GND and P3V3, Inner 4 left without copper (a solid plane).
function makeProject(count, seed) {
  const r = rng(seed), d = A.sheet("pcb", "Board"), W = Math.max(60, Math.sqrt(count) * 6), H = W * .6;
  d.outline = rect(0, 0, W, H);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Plane", "Plane", "Signal"]).layers};
  d.items.push({id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, W, H)},
    {id: "g3", kind: "polygon", net: "GND", layer: "Inner 3", points: rect(0, 0, W / 2, H)},
    {id: "p3", kind: "polygon", net: "P3V3", layer: "Inner 3", points: rect(W / 2 + .4, 0, W, H)},
    {id: "cut", kind: "polygon", net: "GND", layer: "Inner 1", cutout: true, points: rect(W * .3, H * .3, W * .36, H * .4)},
    {id: "fill1", kind: "graphic", fill: true, net: "GND", layer: "Inner 2", points: rect(W * .6, H * .6, W * .7, H * .7)});
  const layers = ["Top", "Inner 2", "Bottom"];
  // Buses: fast nets side by side 0.25 mm apart, each a few segments, with a via where it changes layer.
  const buses = Math.max(2, Math.round(count / 120));
  for (let b = 0; b < buses; b++) {
    const x0 = r() * (W - 30) + 2, y0 = r() * (H - 8) + 2, len = 8 + r() * 20, L1 = pick(r, layers), L2 = pick(r, layers.filter(l => l !== L1)), nets = [];
    const pair = pick(r, [["USB_P", "USB_N"], ["ETH_P", "ETH_N"], null]);
    if (pair) nets.push(...pair);
    while (nets.length < 4) nets.push(pick(r, [...FAST.slice(0, 4), ...FAST.slice(8), ...SLOW]));
    nets.forEach((net, k) => {
      const y = y0 + k * .25, xm = x0 + len * (.4 + r() * .2);
      d.items.push({id: "b" + b + "t" + k + "a", kind: "track", net, layer: L1, width: .15, points: [[x0, y], [xm - 1, y], [xm, y + .001 * k]]},
        {id: "b" + b + "v" + k, kind: "via", net, x: xm, y: y + .001 * k, diameter: .45, drill: .2, layer: "Multi", ...(r() < .15 && {fromLayer: L1, toLayer: L2})},
        {id: "b" + b + "t" + k + "b", kind: "track", net, layer: L2, width: .15, points: [[xm, y + .001 * k], [x0 + len, y]]});
    });
  }
  const make = {
    track: () => { const x = r() * (W - 10), y = r() * (H - 4); return {id: fresh("t"), kind: "track", net: pick(r, NETS), layer: pick(r, layers), width: pick(r, [.1, .15, .2, .3]), points: [[x, y], [x + 2 + r() * 6, y + (r() - .5) * .2], [x + 4 + r() * 6, y + r() * 2]]}; },
    via: () => ({id: fresh("v"), kind: "via", net: pick(r, NETS), x: r() * W, y: r() * H, diameter: pick(r, [.45, .6]), drill: .25, layer: "Multi", ...(r() < .1 && {fromLayer: "Top", toLayer: "Inner 2"})}),
    // A blind via and a buried one 1 mm on, joined on Inner 2: one layer change from Top to Bottom.
    chain: () => { const x = r() * (W - 10) + 2, y = r() * (H - 4) + 2, net = pick(r, FAST), a = fresh("v"), b = fresh("v");
      return [{id: fresh("t"), kind: "track", net, layer: "Top", width: .15, points: [[x - 4, y], [x, y]]}, {id: a, kind: "via", net, x, y, diameter: .4, drill: .2, layer: "Multi", fromLayer: "Top", toLayer: "Inner 2"},
        {id: fresh("t"), kind: "track", net, layer: "Inner 2", width: .15, points: [[x, y], [x + 1, y]]}, {id: b, kind: "via", net, x: x + 1, y, diameter: .4, drill: .2, layer: "Multi", fromLayer: "Inner 2", toLayer: "Bottom"},
        {id: fresh("t"), kind: "track", net, layer: "Bottom", width: .15, points: [[x + 1, y], [x + 6, y]]}]; },
    stitch: () => ({id: fresh("s"), kind: "via", net: "GND", x: r() * W, y: r() * H, diameter: .6, drill: .3, layer: "Multi"}),
    cap: () => ({id: fresh("c"), kind: "part", def: "c0402", ref: "C" + (++uid), value: "100n", x: r() * W, y: r() * H, angle: pick(r, [0, 90]), pinNets: {"1": "GND", "2": "P3V3"}}),
    header: () => ({id: fresh("j"), kind: "part", def: "tht", ref: "J" + (++uid), value: "J", x: r() * W, y: r() * H, angle: 0, pinNets: {"1": pick(r, ["GND", ...FAST]), "2": pick(r, NETS)}}),
    pad: () => ({id: fresh("d"), kind: "pad", number: "1", net: pick(r, NETS), layer: "Multi", x: r() * W, y: r() * H, w: 1.2, h: 1.2, shape: "round", drill: .6}),
    silk: () => { const x = r() * (W - 4), y = r() * (H - 2); return {id: fresh("k"), kind: "graphic", layer: "Silk", width: .15, points: [[x, y], [x + 3, y], [x + 3, y + 1]]}; }};
  const share = {track: .45, via: .15, stitch: .1, cap: .08, header: .03, pad: .03, silk: .1, chain: .01};
  for (const [kind, f] of Object.entries(share)) for (let k = 0; k < Math.max(2, Math.round(count * f)); k++) d.items.push(...[make[kind]()].flat());
  d.items.push({id: "h1", kind: "part", def: "mount", ref: "H1", value: "", x: W * .5, y: H * .5, angle: 0, pinNets: {"1": "GND"}});
  const p = A.project("Kept"); p.documents = [d]; p.library = library.slice();
  p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]},
    {id: "s-eth", name: "ETH", kind: "diff", legs: [{polarity: 1, nets: ["ETH_P"]}, {polarity: -1, nets: ["ETH_N"]}]}]};
  SG.attach(p);
  return {project: p, make, W, H};
}

// A small editor over the undo store, as editor.js uses it, and the editor's insights client.
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, touched); },
    derive(fn, touched) { fn(project); J.touch(project, touched); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); return true; }
  };
}
const SI_CHECKS = ["returnPlane", "diffPair", "crosstalk"];
function client(ed, docOf) {
  const e = I.engine();
  const start = opts => e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: SI_CHECKS, ...opts});
  // stop: a pass left after n steps, let go or returned (back), with a clock that has it yield wherever it can.
  // True when it ended before that.
  // between: with it, after the n steps it makes an edit while the pass runs, which takes m steps more (or ends).
  return {e, pass: opts => drain(start(opts)), stop(n, back = false, opts, between = null, m = 0) {
    const real = performance.now;
    let t = performance.now();
    performance.now = () => t += 5;
    try {
      const it = start(opts);
      while (n-- > 0) if (it.next().done) return true;
      if (between) { between(); while (m-- > 0) if (it.next().done) return false; }
      if (back) it.return();
      return false;
    } finally { performance.now = real; }
  }};
}
const standing = (c, doc) => keptOf(c, doc)?.token === c.e.state(doc.id).token;
const keptOf = (c, doc) => c.e.state(doc.id)?.memo?.get("si.kept") || null;

// ---------------------------------------------------------------- what is compared
function same(where, res, ed, doc) {
  const a = res.insights.map(shown), b = I.analyze(ed.project, doc, defs, {checks: SI_CHECKS}).insights.map(shown);
  if (a.join("\n") === b.join("\n")) return b.length;
  const as = new Set(a), bs = new Set(b);
  let at = 0;
  while (a[at] === b[at]) at++;
  assert.fail(where + " (" + res.mode + (res.why ? " " + res.why : "") + "): incremental differs from a full pass\n  only incremental: " + a.filter(x => !bs.has(x)).slice(0, 3).join("\n    ") +
    "\n  only full: " + b.filter(x => !as.has(x)).slice(0, 3).join("\n    ") + "\n  first difference at " + at + ":\n    " + a.slice(at, at + 2).join("\n    ") + "\n  full:\n    " + b.slice(at, at + 2).join("\n    "));
}
// A net's result as the checks read it.
const plain = v => JSON.stringify(v, (k, x) => k === "item" || k === "src" || k === "k" || k === "cell" || k === "sug" ? undefined : x);
function figures(r) {
  return {
    events: plain(r.events.filter(x => x.kind !== "no-reference")),
    returns: plain(r.returns.filter(x => x.status !== "ok")),
    crosstalk: plain(r.crosstalk),
    diff: r.diff ? plain([r.diff.lengthP, r.diff.lengthN, r.diff.skew, r.diff.uncoupledP, r.diff.uncoupledN, r.diff.uncoupled, r.diff.maxUncoupled, r.diff.runs, r.diff.status]) : "null"
  };
}
// Every net the kept analysis calls current, against a fresh analysis of it.
function kept(where, c, ed, doc) {
  const K = keptOf(c, doc);
  if (!K || K.dead) return 0;
  const s = I.settingsFor(I.check("returnPlane"), {prefs: false}), o = {project: ed.project, returnRadius: s.viaDistance, capRadius: s.capDistance, minVoid: s.minVoid};
  const ctx = drain(SI.contextSteps(doc, defs, o)), RP = WaffleReturnPath;
  let n = 0;
  for (const net of [...ctx.byNet.keys(), ...ctx.viasByNet.keys()]) {
    const mine = K.result(net);
    if (!mine) continue;
    const r = drain(SI.netSteps(ctx, net)), a = figures(mine), b = figures(r);
    for (const k of Object.keys(a)) if (a[k] !== b[k]) {
      let at = 0;
      while (a[k][at] === b[k][at]) at++;
      at = Math.max(0, at - 200);
      assert.fail(where + ": the kept " + k + " of " + net + " differs from a fresh analysis (from character " + at + ")\n  kept:  " + a[k].slice(at, at + 500) + "\n  fresh: " + b[k].slice(at, at + 500));
    }
    for (const row of mine.returns) if (row.kind === "missing-via") {
      const want = RP.suggest(ctx, row, {distance: s.viaDistance, outline: doc.outline});
      assert.equal(JSON.stringify(row.sug), JSON.stringify(want), where + ": the suggested stitching via of " + row.via + " differs from a fresh one");
    }
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- edits
function ops(B, s) {
  const doc = () => s.doc, of = k => doc().items.filter(i => i.kind === k), on = (...items) => ({doc: doc(), items}), {make, W, H} = B;
  const parked = [];
  const tracks = () => of("track").filter(t => t.points?.length > 1);
  return [
    // (Offsets on the bus's pitch as well as off it: two findings of two nets at one place are listed
    // in the same order whichever pass found them.)
    ["move track", r => { const t = pick(r, tracks()), dx = (r() - .5) * 2, dy = pick(r, [-.25, .25, -1, 1, 3]) + (r() < .5 ? 0 : r() * .01); s.ed.edit(() => { t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); }, on(t)); return true; }],
    // A track of another net drawn exactly on another one, and a via exactly on another via.
    ["add track on another", r => { const o = pick(r, tracks()); const t = {...make.track(), layer: o.layer, net: pick(r, NETS.filter(n => n !== o.net)), width: o.width, points: o.points.map(q => q.slice())}; s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, t); }, on(t)); return true; }],
    // A layer change of another fast net on top of a bus's (its two tracks and its via): two nets'
    // findings at one place.
    ["add layer change on another", r => { const v = pick(r, of("via").filter(x => /^b\d+v\d+$/.test(x.id))); if (!v) return false; const k = v.id.replace(/v(\d+)$/, "t$1"), net = pick(r, FAST.filter(n => n !== v.net));
      const parts = [doc().items.find(i => i.id === k + "a"), v, doc().items.find(i => i.id === k + "b")].filter(Boolean).map(o => ({...JSON.parse(JSON.stringify(o)), id: fresh("c"), net}));
      s.ed.edit(() => { doc().items.push(...parts); }, on(...parts)); return true; }],
    ["add via on another", r => { const o = pick(r, of("via")); if (!o) return false; const v = {...make.via(), net: pick(r, NETS.filter(n => n !== o.net)), x: o.x, y: o.y}; s.ed.edit(() => { doc().items.push(v); }, on(v)); return true; }],
    ["nudge track end", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.points[0] = [t.points[0][0] + (r() - .5) * .4, t.points[0][1] + (r() - .5) * .4]; }, on(t)); return true; }],
    ["bend track", r => { const t = pick(r, tracks()), k = Math.floor(r() * t.points.length); s.ed.edit(() => { t.points[k] = [t.points[k][0] + (r() - .5) * 3, t.points[k][1] + (r() - .5) * 2]; }, on(t)); return true; }],
    ["track net", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.net = pick(r, NETS); }, on(t)); return true; }],
    ["track width", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.width = pick(r, [.1, .15, .2, .5, 1]); }, on(t)); return true; }],
    ["track layer", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.layer = pick(r, ["Top", "Inner 2", "Bottom"]); }, on(t)); return true; }],
    ["add track", r => { const t = make.track(); s.ed.edit(() => { doc().items.push(t); }, on(t)); return true; }],
    ["add track beside a bus", r => { const o = pick(r, tracks().filter(t => FAST.includes(t.net))); if (!o) return false; const t = {...make.track(), layer: o.layer, net: pick(r, NETS), points: o.points.map(q => [q[0], q[1] + pick(r, [-.3, .3, .45]) + (r() < .5 ? 0 : r() * .01)])}; s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, t); }, on(t)); return true; }],
    ["move via", r => { const v = pick(r, of("via")); s.ed.edit(() => { v.x += (r() - .5) * 3; v.y += (r() - .5) * 3; }, on(v)); return true; }],
    ["move partial via", r => { const v = pick(r, of("via").filter(x => x.fromLayer)); if (!v) return false; s.ed.edit(() => { v.x += pick(r, [-2, -.5, .5, 2, 4]); }, on(v)); return true; }],
    ["via net and span", r => { const v = pick(r, of("via")); s.ed.edit(() => { v.net = pick(r, NETS); if (r() < .3) { v.fromLayer = "Top"; v.toLayer = pick(r, ["Inner 2", "Bottom"]); } else { delete v.fromLayer; delete v.toLayer; } }, on(v)); return true; }],
    ["add stitching via", r => { const v = make.stitch(); s.ed.edit(() => { doc().items.push(v); }); return true; }],
    ["add via", r => { const v = make.via(); s.ed.edit(() => { doc().items.push(v); }, on(v)); return true; }],
    ["move part", r => { const p = pick(r, of("part")); s.ed.edit(() => { p.x += (r() - .5) * 4; p.y += (r() - .5) * 4; }, on(p)); return true; }],
    ["part nets", r => { const p = pick(r, of("part")); s.ed.edit(() => { p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, NETS)}; }, on(p)); return true; }],
    ["part definition (undeclared)", r => { const p = pick(r, of("part").filter(x => x.def !== "mount")); if (!p) return false; s.ed.edit(() => { p.def = p.def === "tht" ? "c0402" : "tht"; p.ref = (p.def === "tht" ? "J" : "C") + (++uid); }); return true; }],
    ["add capacitor", r => { const c = make.cap(); s.ed.edit(() => { doc().items.push(c); }, on(c)); return true; }],
    ["move pad", r => { const d = pick(r, of("pad")); if (!d) return false; s.ed.edit(() => { d.x += (r() - .5) * 3; d.net = pick(r, NETS); }, on(d)); return true; }],
    ["reshape split", r => { const g = doc().items.find(i => i.id === "g3"); if (!g) return false; const x = W * (.35 + r() * .2); s.ed.edit(() => { g.points = rect(0, 0, x, H); }, on(g)); return true; }],
    ["move cutout", r => { const c = doc().items.find(i => i.id === "cut"); if (!c) return false; const x = r() * (W - 6), y = r() * (H - 6); s.ed.edit(() => { c.points = rect(x, y, x + 2 + r() * 4, y + 2 + r() * 4); }, on(c)); return true; }],
    ["filled shape", r => { const f = doc().items.find(i => i.id === "fill1"); if (!f) return false; const x = r() * (W - 8), y = r() * (H - 8); s.ed.edit(() => { f.points = rect(x, y, x + 3 + r() * 5, y + 3 + r() * 5); f.layer = pick(r, ["Inner 2", "Top", "Inner 4"]); }, on(f)); return true; }],
    ["polygon net", r => { const g = doc().items.find(i => i.id === "p3"); if (!g) return false; s.ed.edit(() => { g.net = g.net === "P3V3" ? "GND" : "P3V3"; }, on(g)); return true; }],
    ["delete (undeclared)", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part", "pad"].includes(i.kind))); if (doc().items.length < 40) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }); return true; }],
    ["remove for later", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }, on(o)); parked.push(o); return true; }],
    ["put back", r => { const o = parked.pop(); if (!o || doc().items.some(i => i.id === o.id)) return false; s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, o); }, on(o)); return true; }],
    ["replace object", r => { const o = pick(r, doc().items.filter(i => ["track", "via"].includes(i.kind))), at = doc().items.indexOf(o), c = JSON.parse(JSON.stringify(o));
      if (c.points) c.points = c.points.map(q => [q[0] + .3, q[1]]); else c.x += .3;
      s.ed.edit(() => { doc().items[at] = c; }, on(o, c)); return true; }],
    ["rename id", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { o.id = o.id + "r" + (++uid); }, on(o)); return true; }],
    ["undo", () => s.ed.go(-1)], ["undo", () => s.ed.go(-1)], ["redo", () => s.ed.go(1)]
  ];
}
// A refill of the planes (a derived change: no object is edited).
function refill(s) {
  const stale = PP.inspectCopper(s.doc, defs, {project: s.ed.project}).stale.slice();
  if (stale.length) s.ed.derive(() => PP.apply(s.doc, defs, {project: s.ed.project, only: stale, derived: true}));
  return stale.length;
}

const how = new Map();
// stops: some edits are followed by a pass that is left part way and by another edit; under: some of those passes
// see an edit land while they run, take more steps (or end), and most of those edits are undone.
function soak(label, count, seed, steps, {poured = false, stops = false, under = false} = {}) {
  const B = makeProject(count, seed), ed = editor(B.project), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  const s = {ed, get doc() { return docOf(); }};
  if (poured) { for (const i of s.doc.items) if (i.kind === "polygon") i.removeDeadCopper = false; ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); }); }
  const r = rng(seed * 7 + 1), list = ops(B, s);
  if (poured) list.push(["refill", () => refill(s) > 0]);
  let res = c.pass(), most = same(label + " open", res, ed, s.doc), checked = 0, stopped = 0;
  for (let step = 1; step <= steps; step++) {
    let kind, guard = 0;
    const edit = () => { do kind = pick(r, list); while (!kind[1](r) && ++guard < 20); };
    edit();
    while (under && r() < .4) {
      if (!c.stop(1 + Math.floor(r() * (r() < .5 ? 12 : 60)), r() < .5, {}, edit, r() < .2 ? 1e9 : Math.floor(r() * 25))) stopped++;
      if (r() < .7) ed.go(-1);
    }
    while (stops && r() < .4) { if (!c.stop(1 + Math.floor(r() * 40), r() < .5)) stopped++; edit(); }
    const K0 = keptOf(c, s.doc), read0 = K0?.read ?? 0, items = s.doc.items.length;
    res = c.pass();
    const where = label + " seed " + seed + " step " + step + " (" + kind[0] + ")", K = keptOf(c, s.doc);
    const h = how.get(kind[0]) || {incremental: 0, none: 0, full: 0, kept: 0, read: []};
    how.set(kind[0], h); h[res.mode]++;
    // An incremental pass the analysis followed reads the objects around the edit, not the board.
    if (res.mode === "incremental" && K === K0 && K && !K.dead) { h.kept++; h.read.push(K.read - read0); if (count >= 2000 && !/delete|definition|net|span|split|polygon|cutout|filled|refill|undo|redo|rename|replace|put back/.test(kind[0])) assert.ok(K.read - read0 < items / 4, where + ": read " + (K.read - read0) + " objects of " + items); }
    most = Math.max(most, same(where, res, ed, s.doc));
    // (after a pass that stopped and an edit since undone, the analysis can stand elsewhere: the next pass moves it)
    if (!stops || standing(c, s.doc)) checked += kept(where, c, ed, s.doc);
  }
  // What the analysis keeps after the edits is what one started on the final board keeps.
  const K = keptOf(c, s.doc);
  if (K && !K.dead && standing(c, s.doc)) {
    const fresh = client(ed, docOf);
    fresh.pass();
    const a = K.stats(), b = keptOf(fresh, s.doc).stats();
    for (const k of ["tracks", "vias", "contributions", "sugs", "aggressors", "links", "victimNets", "caps", "drawn", "bigHoles"]) assert.equal(a[k], b[k], label + " seed " + seed + ": kept " + k + " " + a[k] + ", a fresh analysis keeps " + b[k]);
  }
  console.log("  " + label + " seed " + seed + ": " + steps + " steps, up to " + most + " insights, " + checked + " kept nets compared" + (stops ? ", " + stopped + " passes stopped" : ""));
  return most;
}

// ---------------------------------------------------------------- cases the random edits seldom make
function session(make) {
  const ed = editor(make()), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  const s = {ed, c, get doc() { return docOf(); }, on: items => ({doc: docOf(), items})};
  s.check = where => { const res = c.pass(); same(where, res, ed, s.doc); kept(where, c, ed, s.doc); return res; };
  return s;
}
function plainBoard(items) {
  const d = A.sheet("pcb", "Board");
  d.outline = rect(0, 0, 60, 40);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Plane", "Plane", "Signal"]).layers};
  d.items.push({id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, 60, 40)}, {id: "g3", kind: "polygon", net: "P3V3", layer: "Inner 3", points: rect(0, 0, 60, 40)}, ...items);
  const p = A.project("Cases"); p.documents = [d]; p.library = library.slice();
  return p;
}
const track = (id, net, layer, points, width = .2) => ({id, kind: "track", net, layer, width, points});
test("crosstalk a moved aggressor gives is put back in the order the neighbour search meets it", () => {
  // CLK0 between two slow nets at the same gap: two aggressors of equal coupling, whose order is
  // the order the search met them in. The first is moved and moved back.
  const s = session(() => plainBoard([track("a1", "SDA", "Top", [[5, 10.35], [25, 10.35], [45, 10.35]]), track("v", "CLK0", "Top", [[5, 10], [45, 10]]),
    track("a2", "RESET", "Top", [[5, 9.65], [25, 9.65], [45, 9.65]]), track("a3", "LED_EN", "Top", [[5, 10.7], [45, 10.7]])]));
  s.check("open");
  const a1 = s.doc.items.find(i => i.id === "a1");
  for (const y of [10.4, 10.35]) { s.ed.edit(() => { a1.points = a1.points.map(q => [q[0], y]); }, s.on([a1])); s.check("aggressor at " + y); }
  s.ed.edit(() => { a1.points[2] = [44, 10.35]; }, s.on([a1])); s.check("aggressor shortened");
  s.ed.go(-1); s.check("undo");
});
test("a crosstalk finding names the nearest segment of its aggressor, whichever of the aggressor's tracks that is", () => {
  const s = session(() => plainBoard([track("x", "CLK0", "Top", [[5, 10], [45, 10]]), track("y", "CLK1", "Top", [[5, 10.3], [45, 10.3]])]));
  let res = s.check("open");
  assert.ok(res.insights.some(x => x.check === "crosstalk"), "the pair is found");
  // A short piece of CLK1 across the run: it couples with nothing, and is nearer than the run.
  const z = track("z", "CLK1", "Top", [[25, 9.5], [25, 10.8]], .1);
  s.ed.edit(() => { s.doc.items.push(z); }, s.on([z]));
  res = s.check("a piece of the aggressor across the run");
  assert.ok(res.insights.some(x => x.check === "crosstalk" && x.objects.includes("z")), "the finding names the nearer piece");
  s.ed.edit(() => { z.points = [[40, 9.5], [40, 10.8]]; }, s.on([z])); s.check("moved along");
  s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(z), 1); }, s.on([z])); s.check("removed");
});
test("a via's rows read again after the copper under its track changed read the track's pieces as they are", () => {
  // CLK1 changes from Top to Inner 2 at v1, both over planes; a GND via 1 mm off stitches it. The via
  // is read again when the GND via moves (its tracks' pieces are kept with the net), then the plane
  // under the Top track's end is cut back (the track is read again, the via with it), then the GND
  // via moves again (the via alone is read again, from the pieces kept for its tracks).
  const s = session(() => plainBoard([track("t1", "CLK1", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK1", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK1", "Inner 2", [[20, 10], [40, 10]]), {id: "s1", kind: "via", net: "GND", x: 20, y: 11, diameter: .6, drill: .3, layer: "Multi"}]));
  s.check("open");
  const s1 = s.doc.items.find(i => i.id === "s1");
  s.ed.edit(() => { s1.x = 20.3; }, s.on([s1])); s.check("the stitching via moved");
  const g1 = s.doc.items.find(i => i.id === "g1"), all = g1.points;
  s.ed.edit(() => { g1.points = rect(0, 0, 15, 40); }, s.on([g1])); let res = s.check("the plane cut back from under the track's end");
  const rows = () => res.insights.filter(x => x.check === "returnPlane" && x.objects.includes("v1")).map(x => x.message).join();
  const cut = rows();
  s.ed.edit(() => { s1.x = 20.6; }, s.on([s1])); res = s.check("the stitching via moved again");
  assert.equal(rows(), cut, "the via reads the track over the void");
  s.ed.edit(() => { g1.points = all; }, s.on([g1])); s.check("the plane put back");
  s.ed.edit(() => { s1.x = 20.2; }, s.on([s1])); s.check("the stitching via moved once more");
});
test("a via's references are those of the first piece clear of its antipad, within reach, on the sides that control the return", () => {
  // CLK1 changes from Top (over Inner 1) to Inner 2 (between Inner 1 and P3V3 on Inner 3, 0.12 mm away) at x = 20.
  const refs = (inner1, thick = {}) => {
    const p = plainBoard([track("t1", "CLK1", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK1", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"}, track("t2", "CLK1", "Inner 2", [[20, 10], [40, 10]])]), d = p.documents[0];
    d.items.splice(d.items.findIndex(i => i.id === "g1"), 1, ...inner1.map(([net, points], i) => ({id: "g" + i, kind: "polygon", net, layer: "Inner 1", points})));
    for (const l of d.stackup.layers) l.thickness = thick[l.name] ?? l.thickness;
    const rows = SI.analyzeNet(SI.context(d, defs, {}), "CLK1").returns;
    assert.equal(rows.length, 1);
    return [rows[0].refsFrom, rows[0].refsTo].map(list => list.map(x => x.layer + " " + x.net).join(", "));
  };
  const all = ["GND", rect(0, 0, 60, 40)];
  assert.deepEqual(refs([all]), ["Inner 1 GND", "Inner 3 P3V3"], "the far side of an uneven stripline is no reference");
  assert.deepEqual(refs([all], {"Dielectric 3": .6}), ["Inner 1 GND", "Inner 1 GND, Inner 3 P3V3"], "both sides of an even one are");
  assert.equal(refs([["P3V3", rect(0, 0, 19.2, 40)], ["GND", rect(19.2, 9.95, 60, 40)]])[0], "Inner 1 P3V3", "copper under half the track beside the via is its antipad's edge");
  assert.equal(refs([["GND", rect(0, 0, 18, 40)]])[0], "Inner 1 GND", "past an opening 2 mm long");
  assert.equal(refs([["GND", rect(0, 0, 17, 40)]])[0], "", "an opening 3 mm long ends past the reach");
});
test("what a via reads of its tracks is kept as a few numbers and shared references, not as the tracks' pieces", () => {
  // A pair of nets, 150 vias each 0.5 mm apart, with a Top track and an Inner 2 track from each. The vias edited,
  // so that each is read again and what it reads of its two tracks kept; then the Top tracks of the positive net,
  // which are read again themselves, and the partner's beside them.
  const N = 300, vias = Array.from({length: N}, (_, i) => ({id: "v" + i, kind: "via", net: i % 2 ? "CLK1" : "CLK0", x: 2.1 + (i >> 1) % 75 * .5, y: 2.1 + Math.floor(i / 150) * 2 + i % 2 * .35, diameter: .3, drill: .15, layer: "Multi"}));
  const s = session(() => {
    const p = plainBoard(vias.flatMap((v, i) => [v, ...["Top", "Inner 2"].map(layer => track(layer + i, v.net, layer, [[v.x, v.y], [v.x + .3, v.y]], .15))]));
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-clk", name: "CLK", kind: "diff", legs: [{polarity: 1, nets: ["CLK0"]}, {polarity: -1, nets: ["CLK1"]}]}]}; SG.attach(p);
    return p;
  });
  s.check("open");
  for (const [some, change] of [[i => i.kind === "via", v => { v.diameter = .31; }], [i => i.layer === "Top" && i.net === "CLK0", t => { t.width = .16; }]]) {
    const list = s.doc.items.filter(some);
    s.ed.edit(() => list.forEach(change), s.on(list)); s.check("read again");
  }
  // The heap's plain objects by the names of their properties.
  const file = path.join(os.tmpdir(), "waffle-si-kept-" + process.pid + ".heapsnapshot");
  let h;
  try { h = JSON.parse(fs.readFileSync(v8.writeHeapSnapshot(file), "utf8")); } finally { fs.rmSync(file, {force: true}); }
  const {node_fields: NF, edge_fields: EF, edge_types: [types]} = h.snapshot.meta, field = (n, name) => h.nodes[n + NF.indexOf(name)], objects = new Map();
  for (let n = 0, e = 0; n < h.nodes.length; n += NF.length) {
    const o = {name: h.strings[field(n, "name")], size: field(n, "self_size"), props: {}, list: []};
    objects.set(n, o);
    for (let k = field(n, "edge_count"); k > 0; k--, e += EF.length) {
      const type = types[h.edges[e]];
      if (type === "element") o.list.push(h.edges[e + 2]); else if (type === "property" || type === "internal") o.props[h.strings[h.edges[e + 1]]] = h.edges[e + 2];
    }
  }
  const having = (...names) => [...objects.values()].filter(o => o.name.startsWith("Object") && names.every(k => o.props[k] != null)), of = (o, k) => objects.get(o.props[k]);
  assert.ok(having("checks", "up", "down").length < 5, "no pieces are held between passes");
  const runs = having("ends", "refs").filter(o => of(o, "refs").name === "Array");
  assert.equal(runs.length, 2 * N, "what the vias read of each track is kept");
  const bytes = runs.map(o => ["ends", "refs"].reduce((sum, k) => sum + of(o, k).size + of(of(o, k), "elements").size, o.size));
  assert.ok(Math.max(...bytes) <= 200, "a track of one piece takes " + Math.max(...bytes) + " bytes");
  assert.equal(new Set(runs.flatMap(o => of(o, "refs").list)).size, 2, "one list of references for each of the two layers");
});
test("a capacitor carries a return current only while it is fitted, which its schematic and the variant say too", () => {
  // CLK1 changes from Top (over GND) to Inner 4's side (over P3V3) at v1; C1, 1 mm off, joins the two planes.
  const V = globalThis.WaffleVariants, place = {kind: "part", def: "c0402", ref: "C1", value: "100n", angle: 0, link: "c1"}, s = session(() => {
    const p = plainBoard([track("t1", "CLK1", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK1", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
      track("t2", "CLK1", "Inner 4", [[20, 10], [40, 10]]), {...place, id: "b1", x: 21, y: 11, pinNets: {"1": "GND", "2": "P3V3"}}]), sheet = A.sheet("schematic", "Sheet");
    sheet.items.push({...place, id: "s1", x: 0, y: 0});
    p.documents.push(sheet);
    return p;
  });
  const change = res => res.insights.some(x => x.check === "returnPlane" && x.objects.includes("v1")), told = [change(s.check("open"))];
  const inSheet = dnp => { const sheet = s.ed.project.documents[1]; s.ed.edit(() => { sheet.items[0].dnp = dnp; }, {doc: sheet, items: [sheet.items[0]]}); };
  inSheet(true); told.push(change(s.check("not fitted in the schematic")));
  inSheet(false); told.push(change(s.check("fitted again")));
  s.ed.edit(p => { V.create(p, {name: "Bare"}); V.setParts(p, V.find(p, "Bare").id, ["c1"], {fitted: false}); V.setActive(p, "Bare"); }); told.push(change(s.check("left out by the variant")));
  assert.deepEqual(told, [false, true, false, true]);
});
test("a via reads past an escape stub inside its antipad, and again when the track that carries on from the stub changes", () => {
  // CLK1 changes from Top to Bottom at v1. On Bottom a 0.5 mm stub ends inside the clearance cut in the
  // plane above it (Inner 4), and a separate track carries on from the stub's end: the via's reference
  // on that side is read from that track, which does not touch the via.
  const hole = layer => ({id: "cut" + layer, kind: "polygon", cutout: true, layer, points: rect(19.3, 9.3, 20.7, 10.7)});
  const s = session(() => plainBoard([track("t1", "CLK1", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK1", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK1", "Bottom", [[20, 10], [20.5, 10]]), track("t3", "CLK1", "Bottom", [[20.5, 10], [40, 10]]), hole("Inner 1"), hole("Inner 4")]));
  let res = s.check("open");
  const rows = () => res.insights.filter(x => x.check === "returnPlane" && x.objects.includes("v1")).map(x => x.message).join();
  const open = rows(), item = id => s.doc.items.find(i => i.id === id);
  s.ed.edit(() => { item("t1").width = .21; }, s.on([item("t1")])); res = s.check("the Top track widened");
  assert.equal(rows(), open, "the via still reads past the stub");
  s.ed.edit(() => { item("t3").points = [[22, 10], [40, 10]]; }, s.on([item("t3")])); res = s.check("the track no longer carries on from the stub");
  s.ed.go(-1); res = s.check("undo"); assert.equal(rows(), open);
  const t3 = item("t3");
  s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(t3), 1); }, s.on([t3])); s.check("the track removed");
  s.ed.go(-1); res = s.check("undo"); assert.equal(rows(), open);
  s.ed.edit(() => { item("t2").points = [[20, 10], [20.5, 10], [40, 12]]; }, s.on([item("t2")])); s.check("the stub's own track carries on");
});
test("where a long stub ends at the edge of a via's reach, the walk takes only a track that starts within it", () => {
  // The stub ends 2.45 mm from the via, inside a long clearance. Of the two tracks that carry on from its
  // end, the first listed starts 2.52 mm from the via (past the reach), the second at the stub's end.
  const s = session(() => plainBoard([track("t1", "CLK1", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK1", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK1", "Bottom", [[20, 10], [22.45, 10]]), track("t3a", "CLK1", "Bottom", [[22.52, 10], [35, 10]]), track("t3b", "CLK1", "Bottom", [[22.45, 10], [22.45, 17]]),
    {id: "cut4", kind: "polygon", cutout: true, layer: "Inner 4", points: rect(17.5, 9.6, 22.47, 10.4)}]));
  s.check("open");
  const t1 = s.doc.items.find(i => i.id === "t1");
  s.ed.edit(() => { t1.width = .21; }, s.on([t1])); s.check("the Top track widened");
});
test("copper changed under one track of a net reads the net's other tracks on its layer again (a local pour is a reference by the whole run)", () => {
  // Two CLK1 tracks on Top, 10 mm each, the first over a GND fill on Bottom: half the run, so the fill is the
  // run's reference and the second track is over a void. The fill cut back leaves the run with no reference.
  const s = session(() => {
    const p = plainBoard([track("t1", "CLK1", "Top", [[2, 5], [12, 5]]), track("t2", "CLK1", "Top", [[16, 5], [26, 5]]),
      {id: "f", kind: "graphic", fill: true, net: "GND", layer: "Bottom", points: rect(0, 0, 14, 10)}]), d = p.documents[0];
    d.stackup = {version: 1, layers: S.build(["Signal", "Signal"]).layers};
    d.items = d.items.filter(i => i.kind !== "polygon");
    return p;
  });
  s.check("open");
  const f = s.doc.items.find(i => i.id === "f");
  s.ed.edit(() => { f.points = rect(0, 0, 7, 10); }, s.on([f])); s.check("the fill cut back under the first track");
  s.ed.edit(() => { f.points = rect(0, 0, 14, 10); }, s.on([f])); s.check("the fill put back");
});
test("a refill reads again only the tracks whose pieces read the layer whose copper changed", () => {
  // Poured planes: GND on Inner 1 with a cutout under part of CLK1, P3V3 on Inner 3, GND on part of Top. CLK0
  // (Top) reads Inner 1 alone, CLK1 (Top, over the cutout) reads on past it to Inner 3, CLK2 (Inner 2) reads
  // Inner 1 and Inner 3, CLK3 (Bottom) reads Inner 4. P3V3 refilled smaller reads CLK1 and CLK2 again; the GND
  // on Top refilled reads none of them (a track never reads its own layer), nor does a small P3V3 pour under
  // CLK1 but away from the cutout (past Inner 1, CLK1 reads Inner 3 only over the cutout); the cutout moved
  // off CLK1 and refilled reads CLK1 again, and CLK2 over the cutout's new place.
  const s = session(() => {
    const p = plainBoard([track("a", "CLK0", "Top", [[5, 30], [50, 30]]), track("b", "CLK1", "Top", [[5, 10], [50, 10]]), track("c", "CLK2", "Inner 2", [[5, 20], [50, 20]]),
      track("d", "CLK3", "Bottom", [[5, 25], [50, 25]]), {id: "cut", kind: "polygon", net: "GND", layer: "Inner 1", cutout: true, points: rect(20, 8, 30, 12)},
      {id: "gt", kind: "polygon", net: "GND", layer: "Top", points: rect(0, 33, 60, 40)}, {id: "p3s", kind: "polygon", net: "P3V3", layer: "Inner 3", points: rect(45, 8, 48, 12)}]);
    for (const i of p.documents[0].items) if (i.kind === "polygon") i.removeDeadCopper = false;
    return p;
  });
  s.ed.edit(() => { PP.apply(s.doc, defs, {project: s.ed.project}); });
  s.check("open");
  const item = id => s.doc.items.find(i => i.id === id), results = () => Object.fromEntries(["CLK0", "CLK1", "CLK2", "CLK3"].map(n => [n, keptOf(s.c, s.doc).result(n)]));
  const step = (where, id, edit, reread) => {
    s.ed.edit(edit, s.on([item(id)]));
    s.check(where);
    const before = results();
    assert.ok(refill(s) > 0, where + ": a pour is stale");
    const res = s.check(where + ", refilled"), after = results();
    assert.equal(res.mode, "incremental", where + ": the analysis follows the refill");
    for (const n of Object.keys(before)) assert.equal(after[n] !== before[n], reread.includes(n), where + ": " + n + (reread.includes(n) ? " is read again" : " is kept"));
  };
  step("P3V3 on Inner 3 made smaller", "g3", () => { item("g3").points = rect(0, 0, 40, 40); }, ["CLK1", "CLK2"]);
  step("a small P3V3 pour under CLK1, away from the cutout, made larger", "p3s", () => { item("p3s").points = rect(44, 7, 49, 13); }, []);
  step("GND on Top made smaller", "gt", () => { item("gt").points = rect(0, 35, 60, 40); }, []);
  step("the cutout under CLK1 moved under CLK2", "cut", () => { item("cut").points = rect(20, 18, 30, 22); }, ["CLK1", "CLK2"]);
  s.ed.go(-1); s.check("undo");
});
test("a layer's copper index makes again only the poured regions a refill replaced, and reads as an even-odd count of every ring", () => {
  // Inner 3 (a Plane layer): P3V3 on the left, GND on the right with a cutout, a P3V3 island between them;
  // Inner 2: a drawn fill. P3V3 is made smaller and refilled: its region is new, GND's and the island's stay.
  const p = plainBoard([{id: "g3r", kind: "polygon", net: "GND", layer: "Inner 3", points: rect(46, 0, 60, 40)}, {id: "isl", kind: "polygon", net: "P3V3", layer: "Inner 3", points: rect(42, 2, 44.5, 6)},
    {id: "c3", kind: "polygon", layer: "Inner 3", cutout: true, points: rect(49, 20, 52, 26)}, {id: "f2", kind: "graphic", fill: true, net: "GND", layer: "Inner 2", points: rect(5, 5, 9, 9)}]), doc = p.documents[0];
  doc.items.find(i => i.id === "g3").points = rect(0, 0, 41, 40);
  for (const i of doc.items) if (i.kind === "polygon") i.removeDeadCopper = false;
  PP.apply(doc, defs, {project: p});
  const copper = new Map(), index = key => drain(SI.contextSteps(doc, defs, {project: p, copper, trust: new Set()})).layer(key);
  const before = index("Inner 3"), parts = before.parts, was = (doc.pcbDrawing.pours || []).filter(r => r.layer === "Inner 3");
  assert.equal(parts.size, was.length, "a part for each poured region");
  doc.items.find(i => i.id === "g3").points = rect(0, 0, 30, 40);
  PP.apply(doc, defs, {project: p, only: PP.inspectCopper(doc, defs, {project: p}).stale.slice(), derived: true});
  const after = index("Inner 3"), now = (doc.pcbDrawing.pours || []).filter(r => r.layer === "Inner 3");
  let reused = 0, remade = 0;
  for (const r of now) if (was.includes(r)) { assert.equal(after.parts.get(r), parts.get(r), "an unchanged region keeps its part"); reused++; } else { assert.ok(!parts.has(r)); remade++; }
  assert.ok(reused >= 2 && remade >= 1, "reused " + reused + ", remade " + remade);
  // Against every ring read whole: the first region (poured, then drawn) with an odd number of edges right of
  // a point, and the places a segment crosses an edge; a fresh index of the layer reads the same.
  const fresh = SI.copperIndex(doc, defs, "Inner 3", "Plane"), rings = now.map(r => WafflePCBPours.contours(r)), r = rng(17);
  const odd = (list, x, y) => { let c = 0; for (const q of list) for (let i = 0, n = q.length / 2; i < n; i++) { const j = (i + 1) % n, x1 = q[2 * i], y1 = q[2 * i + 1], x2 = q[2 * j], y2 = q[2 * j + 1]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) c ^= 1; } return c; };
  const crossings = (ax, ay, bx, by) => { const out = []; for (const list of rings) for (const q of list) for (let i = 0, n = q.length / 2; i < n; i++) { const j = (i + 1) % n, ex = q[2 * j] - q[2 * i], ey = q[2 * j + 1] - q[2 * i + 1], dx = bx - ax, dy = by - ay, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-15) continue; const wx = q[2 * i] - ax, wy = q[2 * i + 1] - ay, t = (wx * ey - wy * ex) / den, u = (wx * dy - wy * dx) / den; if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-12 && u <= 1 + 1e-12) out.push(t); } return out.sort((x, y) => x - y); };
  for (let k = 0; k < 3000; k++) {
    const x = r() * 64 - 2, y = r() * 44 - 2, want = rings.findIndex(list => odd(list, x, y));
    assert.equal(after.at(x, y), want, "at " + x + ", " + y);
    assert.equal(fresh.at(x, y), want);
    if (k % 10) continue;
    const bx = x + (r() - .5) * 40, by = y + (r() - .5) * 20, a = after.cuts(x, y, bx, by, []).sort((p, q) => p - q);
    assert.deepEqual(a, crossings(x, y, bx, by), "cuts " + [x, y, bx, by]);
    assert.deepEqual(fresh.cuts(x, y, bx, by, []).sort((p, q) => p - q), a);
  }
  const fill = index("Inner 2");
  assert.ok(fill.at(7, 7) >= 0 && fill.net(fill.at(7, 7)) === "GND" && fill.at(12, 7) < 0, "the drawn fill");
});
test("a layer's drawn copper keeps its index while its rings are the same, and reads as an even-odd count at any size", () => {
  // Inner 2: a strip of 70,000 vertices within one row of the grid (its counts need more than two bytes), and a
  // fill of another net over its left end; a small pour, away from both, is refilled.
  const strip = [[0, 0]], T = 35000; for (let i = 0; i < T; i++) strip.push([i / 700, .1 + (i % 2) * .05]); for (let i = T; i > 0; i--) strip.push([i / 700, -.05 * (i % 2)]);
  const p = plainBoard([{id: "f1", kind: "graphic", fill: true, net: "GND", layer: "Inner 2", points: strip}, {id: "f2", kind: "graphic", fill: true, net: "P3V3", layer: "Inner 2", points: rect(-1, -1, 9, 9)},
    {id: "s2", kind: "polygon", net: "GND", layer: "Inner 2", removeDeadCopper: false, points: rect(54, 30, 59, 39)}]), doc = p.documents[0];
  PP.apply(doc, defs, {project: p});
  const copper = new Map(), index = () => drain(SI.contextSteps(doc, defs, {project: p, copper, trust: new Set()})).layer("Inner 2"), r = rng(5);
  const reads = (c, note) => {
    const fills = doc.items.filter(i => i.fill && i.layer === "Inner 2");
    const odd = (q, x, y) => { let c = 0; for (let i = 0, n = q.length; i < n; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % n]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) c++; } return c & 1; };
    const crossings = (ax, ay, bx, by) => { let c = 0; for (const {points: q} of fills) for (let i = 0, n = q.length; i < n; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % n], s1 = (bx - ax) * (y1 - ay) - (by - ay) * (x1 - ax), s2 = (bx - ax) * (y2 - ay) - (by - ay) * (x2 - ax),
      s3 = (x2 - x1) * (ay - y1) - (y2 - y1) * (ax - x1), s4 = (x2 - x1) * (by - y1) - (y2 - y1) * (bx - x1); if (s1 * s2 < 0 && s3 * s4 < 0) c++; } return c; };
    for (let k = 0; k < 120; k++) {
      const x = r() * 54 - 2, y = k % 3 ? r() * .3 - .1 : r() * 12 - 2, bx = x + r() * 3 - 1.5, by = y + r() - .5, on = fills.findIndex(f => odd(f.points, x, y));
      assert.equal(c.net(c.at(x, y)), on < 0 ? null : fills[on].net, note + ": at " + x + ", " + y);
      assert.equal(c.cuts(x, y, bx, by, []).length, crossings(x, y, bx, by), note + ": cuts " + [x, y, bx, by]);
    }
  };
  const first = index(); reads(first, "as drawn");
  const f2 = doc.items.find(i => i.id === "f2");
  doc.items.find(i => i.id === "s2").points = rect(54, 32, 59, 39); f2.points = f2.points.map(q => [...q]);
  PP.apply(doc, defs, {project: p, only: PP.inspectCopper(doc, defs, {project: p}).stale.slice(), derived: true});
  const refilled = index();
  assert.notEqual(refilled, first, "a refill makes the layer's index again");
  assert.equal(refilled.drawn, first.drawn, "the same rings, in new arrays: kept");
  f2.points = f2.points.map(([x, y]) => [x, y + .02]);
  const moved = index(); assert.notEqual(moved.drawn, first.drawn, "a moved ring: made again"); reads(moved, "moved");
  f2.net = "P5V"; const named = index(); assert.notEqual(named.drawn, moved.drawn, "another net: made again"); reads(named, "renamed");
  f2.points = f2.points.slice(0, -1);
  const cut = index(); assert.notEqual(cut.drawn, named.drawn, "the last ring without its last point: made again"); reads(cut, "cut");
});
// ---------------------------------------------------------------- rigid-flex
// A flex region whose substack has its own copper list: a flex piece takes its reference from the net's whole
// run on the layer as the substack reads it. CLK1 has two Top tracks in the flex region, A and C (and B in the
// rigid part); copper under one of them on a layer the run reads changes the references of both.
function flexBoard(items, main, flex) {
  const p = plainBoard(items), d = p.documents[0], st = {version: 1, layers: S.build(main).layers}, cu = st.layers.filter(S.isCopper);
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(flex, cu)}];
  st.regions = [{id: "rigid", name: "Rigid", stack: "main", points: rect(0, 0, 30, 40)}, {id: "fx", name: "Flex", stack: "flex", points: rect(30, 0, 60, 40)}];
  d.stackup = st;
  d.items = d.items.filter(i => i.id !== "g3");
  return p;
}
const flexRun = () => [track("A", "CLK1", "Top", [[32, 10], [42, 10]]), track("C", "CLK1", "Top", [[46, 10], [56, 10]])];
function flexCase(where, items, main, flex, id, smaller, poured) {
  const s = session(() => flexBoard(items, main, flex));
  if (poured) s.ed.edit(() => { PP.apply(s.doc, defs, {project: s.ed.project}); });
  s.check(where + ": open");
  const o = s.doc.items.find(i => i.id === id);
  s.ed.edit(() => { o.points = smaller; }, s.on([o]));
  s.check(where + ": made smaller");
  if (poured) { assert.ok(refill(s) > 0, where + ": the pour is stale"); s.check(where + ": refilled"); }
  s.ed.go(-1); s.check(where + ": undo");
  if (poured) { refill(s); s.check(where + ": refilled again"); }
}
test("rigid-flex: a refill under one track of a run on a layer the flex substack reads reads the run's other tracks again", () => {
  // Main stack Top, Inner 1 (Plane), Inner 2, Bottom; the flex substack Top, Inner 2, Bottom: a GND pour on Inner 2
  // under A, for half the run, is the run's reference in the flex; C is over nothing.
  flexCase("pour under A", [...flexRun(), {id: "p2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(31, 5, 44, 15), removeDeadCopper: false}],
    ["Signal", "Plane", "Signal", "Signal"], ["Top", "Inner 2", "Bottom"], "p2", rect(31, 5, 37, 15), true);
});
test("rigid-flex: a refill under the run's rigid track only", () => {
  flexCase("pour under B", [...flexRun(), track("B", "CLK1", "Top", [[5, 30], [25, 30]]), {id: "p2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(2, 25, 28, 35), removeDeadCopper: false}],
    ["Signal", "Plane", "Signal", "Signal"], ["Top", "Inner 2", "Bottom"], "p2", rect(2, 25, 12, 35), true);
});
test("rigid-flex: a drawn fill (not poured) edited under one flex track of the run", () => {
  flexCase("fill under A", [...flexRun(), {id: "f2", kind: "graphic", fill: true, net: "GND", layer: "Inner 2", points: rect(31, 5, 44, 15)}],
    ["Signal", "Plane", "Signal", "Signal"], ["Top", "Inner 2", "Bottom"], "f2", rect(31, 5, 37, 15), false);
});
test("rigid-flex: a 4-layer rigid board with a 2-layer flex, a GND pour on Bottom in the flex refilled under one Top track", () => {
  flexCase("Bottom pour under A", [...flexRun(), {id: "pb", kind: "polygon", net: "GND", layer: "Bottom", points: rect(31, 5, 44, 15), removeDeadCopper: false}],
    ["Signal", "Plane", "Plane", "Signal"], ["Top", "Bottom"], "pb", rect(31, 5, 37, 15), true);
});
test("partial vias in a chain are read as one layer change, as the chain gains and loses a via", () => {
  // CLK2 goes Top → Inner 2 through a blind via and on to Bottom through a buried one 1 mm away,
  // joined on Inner 2: one layer change Top → Bottom, read at the chain's first via.
  const s = session(() => plainBoard([track("t1", "CLK2", "Top", [[5, 10], [20, 10]]),
    {id: "b1", kind: "via", net: "CLK2", x: 20, y: 10, diameter: .4, drill: .2, layer: "Multi", fromLayer: "Top", toLayer: "Inner 2"},
    track("t2", "CLK2", "Inner 2", [[20, 10], [21, 10]]),
    {id: "b2", kind: "via", net: "CLK2", x: 21, y: 10, diameter: .4, drill: .2, layer: "Multi", fromLayer: "Inner 2", toLayer: "Bottom"},
    track("t3", "CLK2", "Bottom", [[21, 10], [40, 10]]),
    {id: "b3", kind: "via", net: "CLK2", x: 30, y: 20, diameter: .4, drill: .2, layer: "Multi", fromLayer: "Inner 2", toLayer: "Bottom"}]));
  s.check("open");
  const b2 = s.doc.items.find(i => i.id === "b2"), t2 = s.doc.items.find(i => i.id === "t2"), t3 = s.doc.items.find(i => i.id === "t3"), b3 = s.doc.items.find(i => i.id === "b3");
  s.ed.edit(() => { b2.x = 26; t2.points = [[20, 10], [26, 10]]; t3.points = [[26, 10], [40, 10]]; }, s.on([b2, t2, t3])); s.check("the buried via out of the staggered reach");
  s.ed.edit(() => { b3.x = 21.5; b3.y = 10.5; }, s.on([b3])); s.check("another buried via comes within reach of the blind one");
  s.ed.go(-1); s.check("undo"); s.ed.go(-1); s.check("undo"); s.ed.go(1); s.check("redo");
});
test("a suggested stitching via moves when a track comes where it was suggested", () => {
  // CLK3 changes from Top (over GND on Inner 1) to Bottom (over GND on Inner 4) with no stitching via near.
  const s = session(() => { const p = plainBoard([track("t1", "CLK3", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK3", "Bottom", [[20, 10], [40, 10]])]); p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 60, 40)}); return p; });
  let res = s.check("open");
  const fix = () => res.insights.find(x => x.check === "returnPlane" && x.objects.includes("v1") && x.fix)?.fix.preview.at;
  const before = fix();
  assert.ok(before, "a stitching via is suggested");
  const t = track("t9", "SDA", "Top", [[before[0], 5], [before[0], 15]], .15);
  s.ed.edit(() => { s.doc.items.push(t); }, s.on([t]));
  res = s.check("a track where the via was suggested");
  assert.notDeepEqual(fix(), before, "the suggestion keeps clear of the track");
  s.ed.go(-1); res = s.check("undo");
  assert.deepEqual(fix(), before);
});
test("a suggested stitching via moves when the track over its site leaves the reference net, in place", () => {
  // As above; a GND track (the reference: it keeps no site out) crosses the suggested site, then
  // becomes SDA where it is, and keeps the site out; then GND again.
  const s = session(() => { const p = plainBoard([track("t1", "CLK3", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK3", "Bottom", [[20, 10], [40, 10]])]); p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 60, 40)}); return p; });
  let res = s.check("open");
  const fix = () => res.insights.find(x => x.check === "returnPlane" && x.objects.includes("v1") && x.fix)?.fix.preview.at;
  const before = fix();
  assert.ok(before, "a stitching via is suggested");
  const t = track("t9", "GND", "Top", [[before[0], 5], [before[0], 15]], .15);
  s.ed.edit(() => { s.doc.items.push(t); }, s.on([t]));
  res = s.check("a GND track over the site");
  assert.deepEqual(fix(), before, "the reference's own copper keeps the site");
  s.ed.edit(() => { t.net = "SDA"; }, s.on([t]));
  res = s.check("the track now SDA");
  assert.notDeepEqual(fix(), before, "the suggestion keeps clear of the track");
  s.ed.edit(() => { t.net = "GND"; }, s.on([t]));
  res = s.check("GND again");
  assert.deepEqual(fix(), before);
});
test("suggested stitching vias near edits, wherever the edit lies within their reach, as vias come and go", () => {
  // Four layer changes with no stitching via near, each with a suggestion. Seeded short tracks of
  // another net put in, moved and taken out around the suggested sites (in the site's cell and in
  // cells next to it, within the suggestion's reach); vias moved away, taken out and put back.
  const s = session(() => {
    const items = [];
    ["CLK0", "CLK1", "CLK2", "CLK3"].forEach((net, k) => {
      const x = 12 + 11 * k, y = 8 + 7 * (k & 1);
      items.push(track(net + "a", net, "Top", [[x - 8, y], [x, y]]), {id: "v" + k, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"}, track(net + "b", net, "Bottom", [[x, y], [x + 8, y]]));
    });
    const p = plainBoard(items); p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 60, 40)}); return p;
  });
  let res = s.check("open");
  const r = rng(11), parked = [], added = [];
  const sites = () => res.insights.filter(x => x.check === "returnPlane" && x.fix?.preview?.at).map(x => x.fix.preview.at);
  for (let step = 0; step < (quick ? 24 : 60); step++) {
    const x = r(), here = sites();
    if (x < .4 && here.length) {
      const at = pick(r, here), dx = (r() - .5) * 3, dy = (r() - .5) * 3, t = track(fresh("t"), "SDA", "Top", [[at[0] + dx, at[1] + dy - .6], [at[0] + dx, at[1] + dy + .6]], .15);
      s.ed.edit(() => { s.doc.items.push(t); }, s.on([t])); added.push(t);
      res = s.check("step " + step + " (a track near a site)");
    } else if (x < .6 && added.length) {
      const t = pick(r, added), dx = (r() - .5) * 2;
      s.ed.edit(() => { t.points = t.points.map(q => [q[0] + dx, q[1]]); }, s.on([t]));
      res = s.check("step " + step + " (a track moved)");
    } else if (x < .72 && added.length) {
      const t = added.splice(Math.floor(r() * added.length), 1)[0];
      s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(t), 1); }, s.on([t]));
      res = s.check("step " + step + " (a track taken out)");
    } else if (x < .84) {
      const vs = s.doc.items.filter(i => i.kind === "via");
      if (!vs.length) continue;
      const v = pick(r, vs);
      s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(v), 1); }, s.on([v])); parked.push(v);
      res = s.check("step " + step + " (via " + v.id + " taken out)");
    } else if (parked.length) {
      const v = parked.pop();
      s.ed.edit(() => { s.doc.items.push(v); }, s.on([v]));
      res = s.check("step " + step + " (via " + v.id + " put back)");
    } else {
      const v = pick(r, s.doc.items.filter(i => i.kind === "via")), dx = (r() - .5) * 2;
      s.ed.edit(() => { v.x += dx; }, s.on([v]));
      res = s.check("step " + step + " (via " + v.id + " moved)");
    }
  }
});
test("a coupling worked out for one pair of widths is the one a fresh analysis works out, whichever pair asked first", () => {
  // CLK0 (0.15 mm) beside SDA (0.15 mm), CLK1 (0.1 mm) beside RESET (0.2 mm): the same mean width
  // and gap, one of them as 0.15000000000000002. The pair that asked first goes.
  const s = session(() => plainBoard([track("c0", "CLK0", "Top", [[5, 10], [45, 10]], .15), track("s0", "SDA", "Top", [[5, 10.4], [45, 10.4]], .15),
    track("c1", "CLK1", "Top", [[5, 20], [45, 20]], .1), track("r1", "RESET", "Top", [[5, 20.4], [45, 20.4]], .2)]));
  s.check("open");
  // CLK1 read on its own, in a context of its own: the coupling it asks first is its own.
  const alone = where => {
    const st = I.settingsFor(I.check("returnPlane"), {prefs: false}), ctx = drain(SI.contextSteps(s.doc, defs, {project: s.ed.project, returnRadius: st.viaDistance, capRadius: st.capDistance, minVoid: st.minVoid}));
    assert.equal(figures(keptOf(s.c, s.doc).result("CLK1")).crosstalk, figures(drain(SI.netSteps(ctx, "CLK1"))).crosstalk, where + ": CLK1's crosstalk read alone");
  };
  alone("open");
  const s0 = s.doc.items.find(i => i.id === "s0");
  s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(s0), 1); }, s.on([s0])); s.check("the first pair's aggressor removed"); alone("the first pair's aggressor removed");
  s.ed.go(-1); s.check("undo");
});
test("a pass that stops before it ends: what it worked out with an edit since undone is read again", () => {
  // A GND stitching via comes within reach of CLK3's layer change in one step; a pass works the
  // change out and stops; the via is moved away; the next pass starts from where the last pass
  // that ended stood.
  const s = session(() => { const p = plainBoard([track("t1", "CLK3", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK3", "Bottom", [[20, 10], [40, 10]]), {id: "sv", kind: "via", net: "GND", x: 30, y: 30, diameter: .6, drill: .3, layer: "Multi"},
    {id: "pg", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(30, 25, 40, 35)}]); p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 25, 40)}); return p; });
  let res = s.check("open");
  const sv = s.doc.items.find(i => i.id === "sv"), pg = s.doc.items.find(i => i.id === "pg");
  const stop = () => { const it = s.c.e.update(s.ed.project, s.doc, defs, {store: J}, {prefs: false, checks: SI_CHECKS}); let r; do r = it.next(); while (!r.done && !(r.value?.phase === "check" && r.value.id === "crosstalk")); return r.done; };
  s.ed.edit(() => { sv.x = 21; sv.y = 10.5; pg.points = rect(15, 5, 25, 15); }, s.on([sv, pg]));
  assert.equal(stop(), false, "the pass stopped before it ended");
  s.ed.edit(() => { sv.x = 50; sv.y = 35; pg.points = rect(45, 25, 55, 35); }, s.on([sv, pg]));
  res = s.check("moved away after a pass that stopped");
  assert.ok(res.insights.some(x => x.check === "returnPlane" && x.objects.includes("v1") && /stitching via/.test(x.message)), "the layer change needs its stitching via again");
  s.ed.edit(() => { sv.x = 21; sv.y = 10.5; }, s.on([sv])); stop(); stop();
  s.ed.go(-1); s.check("undone after two passes that stopped");
});
// make: the board, whose first pass ends (opening: is the one stopped); first: an edit, whose pass is stopped after
// its first step, its second, and so on to its last; then: the next edit (none: the same pass again). Every pass that
// ends finds what a fresh one does, in its order, and so does the one after a small edit elsewhere.
function stoppedAnywhere(where, make, first, then, opening = false) {
  for (let n = 1, ended = false; !ended; n++) for (const back of [false, true]) {
    const s = session(make), at = where + ", stopped at step " + n;
    if (!opening) s.c.pass();
    const K = keptOf(s.c, s.doc);
    first(s);
    if (ended = s.c.stop(n, back)) { assert.ok(n > 4, where + ": the pass has steps to stop at"); break; }
    then?.(s);
    same(at, s.c.pass(), s.ed, s.doc);
    if (!opening) assert.ok(keptOf(s.c, s.doc) === K && !K.dead, at + ": the analysis is followed, not started again");
    const far = track("far", "LED_EN", "Top", [[5, 38], [9, 38]]);
    s.ed.edit(() => { s.doc.items.push(far); }, s.on([far])); s.check(at + ", and an edit elsewhere");
  }
}
test("a pass stopped at any step leaves nothing the next pass takes for its own", () => {
  // CLK0 beside SDA, 0.25 mm apart; CLK3 changes layer at v1, with a stitching via 1 mm off; a pair of tracks.
  const board = () => plainBoard([track("c0", "CLK0", "Top", [[5, 10], [25, 10], [45, 10]], .15), track("s0", "SDA", "Top", [[5, 10.4], [45, 10.4]], .15),
    track("t1", "CLK3", "Top", [[5, 20], [20, 20]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 20, diameter: .6, drill: .3, layer: "Multi"}, track("t2", "CLK3", "Inner 2", [[20, 20], [40, 20]]),
    {id: "sv", kind: "via", net: "GND", x: 21, y: 20.5, diameter: .6, drill: .3, layer: "Multi"},
    track("p", "USB_P", "Top", [[5, 30], [30, 30], [45, 30]]), track("n", "USB_N", "Top", [[5, 30.35], [30, 30.35], [45, 30.35]])]);
  const change = (id, f) => s => { const i = s.doc.items.find(i => i.id === id); s.ed.edit(() => f(i), s.on([i])); }, undo = s => s.ed.go(-1);
  const add = s => { const t = track("n0", "RESET", "Top", [[5, 9.6], [45, 9.6]], .15); s.ed.edit(() => { s.doc.items.push(t); }, s.on([t])); };
  const bend = change("c0", t => { t.points[1] = [25, 14]; });
  stoppedAnywhere("a bend, then the same pass", board, bend);
  stoppedAnywhere("a bend undone", board, bend, undo);
  stoppedAnywhere("a bend, then another point", board, bend, change("c0", t => { t.points[1] = [25, 10]; t.points[0] = [5, 9.9]; }));
  stoppedAnywhere("a track added and undone", board, add, undo);
  stoppedAnywhere("a track added and undone, and its neighbour changed", board, add, s => { undo(s); s.c.pass(); change("s0", t => { t.points[1] = [44, 10.4]; })(s); });
  stoppedAnywhere("a net changed and undone", board, change("c0", t => { t.net = "CLK1"; }), undo);
  stoppedAnywhere("a stitching via moved and undone", board, change("sv", v => { v.x = 30; }), undo);
  stoppedAnywhere("a pair's track bent and undone", board, change("n", t => { t.points[1] = [30, 33]; }), undo);
  stoppedAnywhere("a track added, then another changed elsewhere", board, add, change("p", t => { t.points[2] = [44, 30]; }));
  stoppedAnywhere("the first pass, and a bend undone", board, bend, undo, true);
  stoppedAnywhere("two passes stopped", board, bend, s => { change("s0", t => { t.points[1] = [30, 10.4]; })(s); s.c.stop(6); undo(s); });
});
test("a pass whose board changes under it leaves nothing read from the change, once that is undone", () => {
  // CLK0 beside SDA, over a plane; CLK3 changes layer at v1. A first edit; at any step of its pass
  // another one lands, the pass takes some more steps, or runs to its end, and that edit is undone.
  const board = () => plainBoard([track("c0", "CLK0", "Top", [[5, 10], [25, 10], [45, 10]], .15), track("s0", "SDA", "Top", [[5, 10.4], [45, 10.4]], .15),
    track("t1", "CLK3", "Top", [[5, 30], [20, 30]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 30, diameter: .6, drill: .3, layer: "Multi"}, track("t2", "CLK3", "Bottom", [[20, 30], [40, 30]])]);
  const on = (id, f) => s => { const i = s.doc.items.find(i => i.id === id); s.ed.edit(() => f(i), s.on([i])); };
  const bend = on("c0", t => { t.points[1] = [25, 10.02]; }), cut = on("g1", g => { g.points = [[0, 0], [60, 0], [60, 8], [25, 8], [25, 12], [60, 12], [60, 40], [0, 40]]; });
  const cases = [["bent more", bend, on("c0", t => { t.points[1] = [25, 14]; })], ["its neighbour moved off", bend, on("s0", t => { t.points = [[5, 13], [45, 13]]; })], ["the plane cut away under it", bend, cut],
    ["moved off the plane as it was cut away", cut, on("c0", t => { t.points = t.points.map(q => [q[0], q[1] + 35]); })], ["the via moved off", on("t2", t => { t.points[0] = [24, 30]; }), on("v1", v => { v.x = 50; })],
    ["a neighbour added", bend, s => { const t = track("n0", "RESET", "Top", [[5, 9.6], [45, 9.6]], .15); s.ed.edit(() => { s.doc.items.push(t); }, s.on([t])); }]];
  // (with every check too: a pass then takes steps before the first check that reads the analysis)
  for (const checks of [SI_CHECKS, undefined]) for (const [what, first, second] of cases) for (const m of [1, 10, 1e9]) for (let n = 1, ended = false; !ended; n++) {
    const s = session(board), at = what + " at step " + n + ", " + (m > 100 ? "the pass run to its end" : m + " more");
    s.c.pass({checks}); first(s);
    if (ended = s.c.stop(n, m === 1, {checks}, () => second(s), m)) { assert.ok(n > 4, "the pass has steps to edit at"); break; }
    s.ed.go(-1);
    assert.deepEqual(s.c.pass({checks}).insights.map(shown), I.analyze(s.ed.project, s.doc, defs, {checks}).insights.map(shown), at);
    kept(at, s.c, s.ed, s.doc);
  }
});
test("a refill whose pass stopped, put back: the copper is read as it is", () => {
  // The GND plane under CLK0 poured with a hole in it, and without.
  const board = () => { const p = plainBoard([track("c0", "CLK0", "Top", [[5, 10], [45, 10]], .15), {id: "cut", kind: "polygon", net: "GND", layer: "Inner 1", cutout: true, points: rect(20, 8, 24, 12)}]), d = p.documents[0];
    for (const i of d.items) if (i.kind === "polygon") i.removeDeadCopper = false;
    PP.apply(d, defs, {project: p}); return p; };
  let whole, holed;
  const pours = list => s => s.ed.derive(() => { s.doc.pcbDrawing.pours = list(s); });
  stoppedAnywhere("a hole filled and opened", board, s => {
    holed = s.doc.pcbDrawing.pours; const d = JSON.parse(JSON.stringify(s.doc)); d.items = d.items.filter(i => i.id !== "cut"); delete d.pcbDrawing;
    PP.apply(d, defs, {project: s.ed.project}); whole = holed.map(r => r.layer === "Inner 1" ? d.pcbDrawing.pours.find(q => q.layer === "Inner 1") : r);
    pours(() => whole)(s);
  }, pours(() => holed));
  // (the same while a pass runs, and put back after some more steps of it, or after its end)
  for (const opening of [false, true]) for (const m of [1, 5, 1e9]) for (let n = 1, ended = false; !ended; n++) {
    const s = session(board), t = s.doc.items.find(i => i.id === "c0");
    const own = s.doc.pcbDrawing.pours, filled = own.map(r => r.layer === "Inner 1" ? whole.find(q => q.layer === "Inner 1") : r);
    if (!opening) { s.c.pass(); s.ed.edit(() => { t.points[0] = [4, 10]; }, s.on([t])); }
    ended = s.c.stop(n, false, {}, () => { pours(() => filled)(s); if (n % 2) J.changed(s.doc, null); }, m); // (recorded by another reader, or not yet)
    if (!ended) { pours(() => own)(s); s.check((opening ? "the first pass, " : "") + "the hole filled at step " + n + ", " + (m > 100 ? "the pass run to its end" : m + " more")); }
  }
});
test("a net that comes to more partial vias than chains are read for has every via read again, though a pass stopped", () => {
  // 200 layer changes of CLK1, each a blind via and a buried one on it; with one more partial via, none is a chain.
  // With that comes a track on another layer, whose pieces the pass works out before the vias' rows.
  const partial = (id, x, y, fromLayer, toLayer) => ({id, kind: "via", net: "CLK1", x, y, diameter: .4, drill: .2, layer: "Multi", fromLayer, toLayer});
  const s = session(() => plainBoard(Array.from({length: 200}, (_, i) => { const x = 3 + i % 20 * 2.6, y = 2 + Math.floor(i / 20) * 3;
    return [partial("a" + i, x, y, "Top", "Inner 2"), partial("b" + i, x + .1, y, "Inner 2", "Bottom"), track("t" + i, "CLK1", "Top", [[x - 1, y], [x, y]], .15), track("u" + i, "CLK1", "Bottom", [[x + .1, y], [x + 1.2, y]], .15)]; }).flat()));
  const more = [partial("extra", 57, 38, "Top", "Inner 2"), track("long", "CLK1", "Inner 2", [[2, 35], [40, 35]], .15)];
  const add = () => s.ed.edit(() => { s.doc.items.push(...more); }, s.on(more)), take = () => s.ed.edit(() => { for (const i of more) s.doc.items.splice(s.doc.items.indexOf(i), 1); }, s.on(more));
  s.check("open"); add(); s.check("one more partial via"); take(); s.check("taken out");
  for (let n = 1; ; n++) {
    add(); if (s.c.stop(n)) break;
    s.ed.edit(() => { more[0].x -= .01; }, s.on([more[0]])); s.check("one more, its pass stopped at step " + n);
    take(); s.c.pass();
  }
});
test("an object put back at another place in the list is read there", () => {
  // USB_P is two tracks, p1 and p2, in the middle of a list of 17; the finding of the pair's lengths names the first
  // of them in the list. One is taken out and put back at each place around the other.
  const others = (from, n) => Array.from({length: n}, (_, k) => track("x" + (from + k), "LED_EN", "Bottom", [[5, 20 + from + k], [9, 20 + from + k]]));
  const make = lead => () => { const p = plainBoard([]), d = p.documents[0];
    d.items.push(...others(0, lead - d.items.length), track("n", "USB_N", "Top", [[5, 10], [45, 10]]), track("p1", "USB_P", "Top", [[5, 10.35], [10, 10.35]]), track("p2", "USB_P", "Top", [[10, 10.35], [20, 10.35]]), ...others(lead, 14 - lead));
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; };
  for (const lead of [5, 6, 7]) for (const id of ["p1", "p2"]) for (let k = lead; k < lead + 5; k++) {
    const s = session(make(lead)), items = () => s.doc.items, x = items().find(i => i.id === id), edit = f => s.ed.edit(f, s.on([x]));
    s.c.pass(); edit(() => { x.width = .21; }); s.c.pass();
    edit(() => { items().splice(items().indexOf(x), 1); }); s.c.pass();
    edit(() => { items().splice(k, 0, x); });
    assert.ok(s.check(id + " put back at " + k + " of a list with " + lead + " before the pair").insights.some(f => f.check === "diffPair" && f.objects.some(o => o === "p1" || o === "p2")), "the pair's lengths are found");
  }
});
test("an object taken out and put back between two passes is read where it now stands", () => {
  // CLK3 changes layer at v1; the finding names the layers in the order its tracks stand in the list.
  const make = () => plainBoard([track("t1", "CLK3", "Top", [[5, 10], [20, 10], [20, 12]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 12, diameter: .6, drill: .3, layer: "Multi"}, track("x", "LED_EN", "Top", [[5, 30], [9, 30]]),
    track("t2", "CLK3", "Bottom", [[20, 12], [40, 12]])]);
  const direction = res => /Top Layer → Bottom|Bottom Layer → Top/.exec(res.insights.find(x => x.check === "returnPlane" && x.objects.includes("v1")).message)[0];
  // (ahead: a pass stopped before the object went, which left the analysis ahead of the findings)
  for (const ahead of [false, true]) for (const bend of [false, true]) for (const twice of [false, true]) {
    const s = session(make), items = () => s.doc.items, t1 = items().find(i => i.id === "t1"), was = direction(s.check("open"));
    const out = () => { items().splice(items().indexOf(t1), 1); }, back = () => { items().push(t1); if (bend) t1.points[0] = [4, 10]; };
    if (ahead) {
      const t2 = items().find(i => i.id === "t2"), K = keptOf(s.c, s.doc);
      s.ed.edit(() => { t2.points[1] = [41, 12]; }, s.on([t2]));
      assert.equal(s.c.stop(8), false); assert.notEqual(K.token, s.c.e.state(s.doc.id).token, "the pass that stopped took the analysis with it");
    }
    if (twice) { s.ed.edit(out, s.on([t1])); s.ed.edit(back, s.on([t1])); } else s.ed.edit(() => { out(); back(); }, s.on([t1]));
    assert.notEqual(direction(s.check("t1 put last" + (bend ? ", its far end moved" : ""))), was, "the layers are named the other way round");
    s.ed.go(twice ? -2 : -1); assert.equal(direction(s.check("undone")), was);
  }
});
test("two objects that came to stand beside each other under one label are put in the list's order", () => {
  // o is replaced by o2, which takes its label; o comes back beside it, under another id. (The pair's first track is
  // the first of USB_P in the list, however many objects stand before it.)
  for (let lead = 2; lead < 12; lead++) for (const after of [0, 1]) {
    const more = (id, n, y) => Array.from({length: n}, (_, k) => track(id + k, "LED_EN", "Top", [[3, y + k * .4], [8, y + k * .4]]));
    const o = track("o", "USB_P", "Top", [[2, 5.35], [12, 5.35]], .15), items = [...more("x", lead, 15), o, track("n", "USB_N", "Top", [[2, 5], [38, 5]], .15), ...more("y", 13 - lead, 25)];
    const s = session(() => { const p = plainBoard(items); p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; });
    s.c.pass(); s.ed.edit(() => { o.width = .16; }, s.on([o])); s.c.pass();
    const o2 = {...o, width: .15}, list = () => s.doc.items;
    s.ed.edit(() => { list()[list().indexOf(o)] = o2; }, s.on([o, o2])); s.c.pass();
    s.ed.edit(() => { o.id = "o1"; o.points = [[12, 5.35], [24, 5.35]]; list().splice(list().indexOf(o2) + after, 0, o); }, s.on([o]));
    s.check("put back " + (after ? "after" : "before") + " the one in its place, " + lead + " before them");
  }
});
test("what passes that stopped read of objects since undone is let go", () => {
  const s = session(() => plainBoard([{id: "v", kind: "via", net: "CLK0", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"}])), all = {checks: undefined};
  s.c.pass(all);
  for (let k = 0; k < 40; k++) {
    const p = {id: "c" + k, kind: "part", def: "c0402", ref: "C" + k, value: "100n", x: 20.3, y: 10, angle: 0, pinNets: {"1": "GND", "2": "P3V3"}};
    s.ed.edit(() => { s.doc.items.push(p); }, s.on([p]));
    const it = s.c.e.update(s.ed.project, s.doc, defs, {store: J}, {prefs: false});
    for (let r = it.next(); !(r.value?.phase === "check" && r.value.id === "silk"); r = it.next()) assert.ok(!r.done, "the pass stopped");
    if (!k) assert.ok(s.c.e.state(s.doc.id).landBoxes.has("c0"), "the pass read the part's lands");
    s.ed.go(-1);
  }
  const far = track("far", "LED_EN", "Top", [[5, 38], [9, 38]]);
  s.ed.edit(() => { s.doc.items.push(far); }, s.on([far])); s.c.pass(all);
  const st = s.c.e.state(s.doc.id), here = new Set(s.doc.items.map(i => i.id));
  for (const kept of [st.lands, st.landBoxes]) assert.deepEqual([...kept.keys()].filter(id => !here.has(id)), []);
});
test("wide tracks: a moved aggressor finds the victims its coupling reaches, edge to edge", () => {
  const s = session(() => plainBoard([track("v", "CLK0", "Top", [[5, 10], [45, 10]], 1), track("a", "SDA", "Top", [[5, 11.2], [45, 11.2]], 1)]));
  let res = s.check("open");
  const a = s.doc.items.find(i => i.id === "a");
  for (const y of [11.25, 11.3, 11.2]) { s.ed.edit(() => { a.points = a.points.map(q => [q[0], y]); }, s.on([a])); res = s.check("aggressor at " + y); }
});
test("a pair's pieces are split where the partner's segments end, as far as the partner search reaches", () => {
  // USB_P runs beside USB_N to x = 20, then alone but for a wide piece of USB_N from 30 to 35,
  // coupled edge to edge though its centre line is 0.6 mm off.
  const s = session(() => { const p = plainBoard([track("p", "USB_P", "Top", [[5, 10], [45, 10]], .5), track("n1", "USB_N", "Top", [[5, 10.3], [20, 10.3], [20, 12.5], [45, 12.5]]),
    track("n2", "USB_N", "Top", [[30, 10.6], [35, 10.6]], .5)]);
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; });
  let res = s.check("open");
  assert.ok(res.insights.some(x => x.check === "diffPair"), "the pair is found uncoupled");
  const p = s.doc.items.find(i => i.id === "p");
  for (const x of [46, 45]) { s.ed.edit(() => { p.points = [[5, 10], [x, 10]]; }, s.on([p])); s.check("positive net to " + x); }
  // A cutout in the plane under it: the positive net's pieces are read again, and nothing else of it.
  const cut = {id: "cut", kind: "polygon", net: "GND", layer: "Inner 1", cutout: true, points: rect(24, 9, 26, 11)};
  s.ed.edit(() => { s.doc.items.push(cut); }, s.on([cut])); s.check("a cutout under the pair");
  s.ed.edit(() => { cut.points = rect(36, 9, 38, 11); }, s.on([cut])); s.check("the cutout moved along");
});
test("a pair beside a meandering partner: a moved segment re-reads the partner's segments that read it, and they equal a fresh analysis", () => {
  // USB_N meanders beside USB_P in two-point tracks (bumps of 0.6 mm every 1.5 mm), with a run on
  // Bottom under it; seeded nudges of either leg's segments, along, across, onto the other layer
  // and back (the partner's segments that read a segment: its layer, an end along it, or parallel
  // within the gap limit).
  const s = session(() => {
    const items = [track("p0", "USB_P", "Top", [[5, 10], [20, 10]], .15), track("p1", "USB_P", "Top", [[20, 10], [40, 10]], .15), track("pb", "USB_P", "Bottom", [[5, 11], [40, 11]], .15)];
    let x = 5, k = 0;
    while (x < 39) {
      const y = 10.3 + (k & 1 ? .6 : 0);
      items.push(track("m" + k + "a", "USB_N", "Top", [[x, y], [x + 1.5, y]], .15), track("m" + k + "b", "USB_N", "Top", [[x + 1.5, y], [x + 1.5, k & 1 ? 10.3 : 10.9]], .15));
      x += 1.5; k++;
    }
    items.push(track("nb", "USB_N", "Bottom", [[5, 11.3], [40, 11.3]], .15));
    const p = plainBoard(items);
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; });
  s.check("open");
  const r = rng(5), legs = s.doc.items.filter(i => i.kind === "track" && /^USB/.test(i.net));
  for (let step = 0; step < (quick ? 16 : 40); step++) {
    const t = pick(r, legs), k = Math.floor(r() * t.points.length), how = pick(r, ["along", "across", "layer", "end"]);
    s.ed.edit(() => {
      if (how === "along") t.points[k] = [t.points[k][0] + (r() - .5) * 2, t.points[k][1]];
      else if (how === "across") t.points[k] = [t.points[k][0], t.points[k][1] + pick(r, [-.3, -.05, .05, .3])];
      else if (how === "layer") t.layer = t.layer === "Top" ? "Bottom" : "Top";
      else t.points = t.points.map(q => [q[0] + pick(r, [-1.5, 1.5]), q[1]]);
    }, s.on([t]));
    s.check("step " + step + " (" + how + " " + t.id + ")");
  }
  s.ed.go(-1); s.check("undo"); s.ed.go(-1); s.check("undo"); s.ed.go(1); s.check("redo");
  // A run of the positive net moved across the meander as a whole: its ends fall along few of the
  // partner's segments; the others read it as a parallel segment within (or out of) the gap limit.
  const p0 = s.doc.items.find(i => i.id === "p0");
  for (const dy of [.35, .6, -.95, 0]) { s.ed.edit(() => { p0.layer = "Top"; p0.points = [[5, 10 + dy], [20, 10 + dy]]; }, s.on([p0])); s.check("the run at " + (10 + dy)); }
});
test("a pair's walk is spliced as its tracks' ends move: an end detached and joined again, a branch, a loop made and broken", () => {
  // Each leg a chain of tracks with a gap where they part (uncoupled runs along the walk). Each edit
  // reads the leg's walk again from the places kept; the pair's lengths and runs equal a fresh
  // analysis after each.
  const s = session(() => {
    const items = [];
    for (const [net, y] of [["ETH_P", 10], ["ETH_N", 10.35]]) for (let k = 0; k < 6; k++) { const dy = k === 3 && net === "ETH_N" ? 1.5 : 0; items.push(track(net[4] + k, net, "Top", [[5 + 5 * k, y + dy], [10 + 5 * k, y + dy]], .15)); }
    const p = plainBoard(items);
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-eth", name: "ETH", kind: "diff", legs: [{polarity: 1, nets: ["ETH_P"]}, {polarity: -1, nets: ["ETH_N"]}]}]}; SG.attach(p); return p; });
  s.check("open");
  const K = keptOf(s.c, s.doc), at = id => s.doc.items.find(i => i.id === id), before = {...K.walks};
  const edit = (where, id, f) => { const t = at(id); s.ed.edit(() => f(t), s.on([t])); s.check(where); };
  edit("an end detached", "P2", t => { t.points[1] = [t.points[1][0] - 1, t.points[1][1] + .4]; });
  edit("joined again", "P2", t => { t.points[1] = [20, 10]; });
  edit("a whole track moved off its neighbours", "P4", t => { t.points = t.points.map(q => [q[0], q[1] - .8]); });
  edit("and back between them", "P4", t => { t.points = t.points.map(q => [q[0], q[1] + .8]); });
  edit("a branch from a junction", "P5", t => { t.points = [[25, 10], [28, 12]]; });
  edit("a loop made", "P5", t => { t.points = [[25, 10], [27, 12], [5, 12], [5, 10]]; });
  edit("the loop broken", "P5", t => { t.points = [[25, 10], [27, 12], [5, 12], [5.5, 10.2]]; });
  edit("a segment folded away", "P1", t => { t.points = [t.points[0], t.points[0].slice(), t.points[1]]; });
  edit("a point added", "N0", t => { t.points = [t.points[0], [7.5, 10.35], t.points[1]]; });
  edit("the partner's end that left the pair", "N3", t => { t.points[0] = [20, 10.35]; });
  for (let k = 0; k < 3; k++) { s.ed.go(-1); s.check("undo " + k); }
  for (let k = 0; k < 3; k++) { s.ed.go(1); s.check("redo " + k); }
  assert.ok(K.walks.again - before.again >= 10, "the walks read again from the places kept: " + JSON.stringify(K.walks));
});
test("a pair's uncoupled runs read again around the tracks an edit changed, and its lengths taken apart and put together, equal a fresh analysis", () => {
  // USB_N in short tracks beside USB_P, some pulled away (uncoupled runs of one or more tracks, on
  // both nets); seeded edits pull a track away or back, slide it along, split a run or join two,
  // change its layer, take it out and put it back. After each, the kept pair (lengths, uncoupled
  // lengths, runs) equals a fresh analysis, and most passes read only the runs around the edit.
  const s = session(() => {
    const items = [];
    for (let k = 0; k < 16; k++) {
      const x = 4 + 2.5 * k, off = [3, 4, 9, 12, 13].includes(k) ? 1.2 : 0;
      items.push(track("q" + k, "USB_P", "Top", [[x, 10], [x + 2.5, 10]], .15), track("n" + k, "USB_N", "Top", [[x, 10.35 + off], [x + 2.5, 10.35 + off]], .15));
    }
    const p = plainBoard(items);
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; });
  s.check("open");
  const K = keptOf(s.c, s.doc), before = {...K.pairs}, r = rng(17), parked = [];
  // (the kept sums, whole picometres, equal those of a fresh analysis exactly: its runs' lengths and
  // the nets' segments, each rounded to a picometre and summed)
  const pm = x => Math.round(x * 1e9);
  let summed = 0;
  const sums = where => {
    const mine = K.pairSums("USB_P");
    if (!mine) return;
    summed++;
    const st = I.settingsFor(I.check("returnPlane"), {prefs: false}), ctx = drain(SI.contextSteps(s.doc, defs, {project: s.ed.project, returnRadius: st.viaDistance, capRadius: st.capDistance, minVoid: st.minVoid}));
    const d = drain(SI.netSteps(ctx, "USB_P")).diff, len = n => (ctx.byNet.get(n) || []).reduce((t, x) => t + pm(x.len), 0), unc = role => d.runs.filter(x => x.role === role).reduce((t, x) => t + pm(x.length), 0);
    assert.deepEqual(mine, {lp: len("USB_P"), ln: len("USB_N"), uncP: unc("P"), uncN: unc("N")}, where + ": the kept sums in pm");
  };
  for (let step = 0; step < (quick ? 30 : 90); step++) {
    const legs = s.doc.items.filter(i => i.kind === "track" && /^USB/.test(i.net)), how = pick(r, ["away", "back", "along", "layer", "out", "in", "end"]);
    if (how === "in") { if (!parked.length) continue; const t = parked.pop(); s.ed.edit(() => { s.doc.items.push(t); }, s.on([t])); s.check("step " + step + " (" + t.id + " put back)"); continue; }
    const t = pick(r, legs);
    if (how === "out") { s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(t), 1); }, s.on([t])); parked.push(t); s.check("step " + step + " (" + t.id + " taken out)"); continue; }
    s.ed.edit(() => {
      if (how === "away") t.points = t.points.map(q => [q[0], q[1] + (t.net === "USB_N" ? 1.2 : -1.2)]);
      else if (how === "back") t.points = t.points.map(q => [q[0], t.net === "USB_N" ? 10.35 : 10]);
      else if (how === "along") t.points = t.points.map(q => [q[0] + pick(r, [-.4, .4]), q[1]]);
      else if (how === "layer") t.layer = t.layer === "Top" ? "Bottom" : "Top";
      else t.points[1] = [t.points[1][0] + pick(r, [-.6, .6]), t.points[1][1]];
    }, s.on([t]));
    s.check("step " + step + " (" + how + " " + t.id + ")");
    sums("step " + step);
  }
  for (let k = 0; k < 4; k++) { s.ed.go(-1); s.check("undo " + k); }
  for (let k = 0; k < 4; k++) { s.ed.go(1); s.check("redo " + k); }
  assert.ok(summed >= (quick ? 20 : 60), "the kept sums compared " + summed + " times");
  console.log("  pair runs kept, read again around edits, read whole: " + (K.pairs.kept - before.kept) + ", " + (K.pairs.again - before.again) + ", " + (K.pairs.whole - before.whole));
  assert.ok(K.pairs.again - before.again >= (quick ? 8 : 25), "the runs read again around the edits: " + JSON.stringify(K.pairs) + " walks " + JSON.stringify(K.walks));
});
test("a via read again keeps its suggested stitching via while its rows read alike, and the suggestion equals a fresh one", () => {
  // CLK3 changes from Top to Bottom with no stitching via near; a via of another net comes within the
  // return radius (its rows are read again: alike) and goes; a stitching via comes near (unlike).
  const s = session(() => { const p = plainBoard([track("t1", "CLK3", "Top", [[5, 10], [20, 10]]), {id: "v1", kind: "via", net: "CLK3", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    track("t2", "CLK3", "Bottom", [[20, 10], [40, 10]])]); p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 60, 40)}); return p; });
  let res = s.check("open");
  const fix = () => res.insights.find(x => x.check === "returnPlane" && x.objects.includes("v1") && x.fix)?.fix.preview.at;
  const before = fix();
  assert.ok(before, "a stitching via is suggested");
  const away = [Math.sign(20 - before[0]) || 1, Math.sign(10 - before[1]) || 1], o = {id: "o1", kind: "via", net: "SDA", x: 20 + .9 * away[0], y: 10 + .9 * away[1], diameter: .45, drill: .2, layer: "Multi"};
  s.ed.edit(() => { s.doc.items.push(o); }, s.on([o])); res = s.check("a via of another net within the return radius");
  s.ed.edit(() => { o.x += .4; }, s.on([o])); res = s.check("moved");
  const g = {id: "s1", kind: "via", net: "GND", x: 21, y: 11, diameter: .6, drill: .3, layer: "Multi"};
  s.ed.edit(() => { s.doc.items.push(g); }, s.on([g])); res = s.check("a stitching via near");
  s.ed.go(-1); res = s.check("undo");
  assert.deepEqual(fix(), before);
  s.ed.go(-1); s.ed.go(-1); res = s.check("undo twice");
  assert.deepEqual(fix(), before);
  // A via of another net where the stitching via was suggested: the rows read alike, the suggestion moves.
  const q = {id: "q1", kind: "via", net: "SDA", x: before[0], y: before[1], diameter: .45, drill: .2, layer: "Multi"};
  s.ed.edit(() => { s.doc.items.push(q); }, s.on([q])); res = s.check("a via where the stitching via was suggested");
  assert.notDeepEqual(fix(), before, "the suggestion keeps clear of the via");
  s.ed.go(-1); res = s.check("undo");
  // A cutout in the plane under the layer change, and one in the plane on the other side, moved
  // about: the via's rows are read again with other references.
  const cut = {id: "cut1", kind: "polygon", net: "GND", layer: "Inner 1", cutout: true, points: rect(18, 8, 22, 12)};
  s.ed.edit(() => { s.doc.items.push(cut); }, s.on([cut])); res = s.check("a cutout under the via");
  s.ed.edit(() => { cut.points = rect(19.5, 9.5, 20.5, 10.5); }, s.on([cut])); res = s.check("a small cutout at the via");
  s.ed.edit(() => { cut.layer = "Inner 4"; }, s.on([cut])); res = s.check("the cutout on the other side");
  s.ed.edit(() => { cut.points = rect(16, 6, 24, 14); }, s.on([cut])); res = s.check("a wide cutout on the other side");
  s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(cut), 1); }, s.on([cut])); res = s.check("the cutout removed");
  // The layer change moved: its rows read differently, and so does its suggestion.
  const v1 = s.doc.items.find(i => i.id === "v1"), t1 = s.doc.items.find(i => i.id === "t1"), t2 = s.doc.items.find(i => i.id === "t2");
  s.ed.edit(() => { v1.x = 24; t1.points = [[5, 10], [24, 10]]; t2.points = [[24, 10], [40, 10]]; }, s.on([v1, t1, t2])); res = s.check("the layer change moved along");
  assert.notDeepEqual(fix(), before);
});
test("crosstalk between tracks on two signal layers next to each other (broadside), as either moves", () => {
  // Top and Inner 1 are both signal layers: CLK0 on Top over SDA on Inner 1, 0.1 mm aside.
  const s = session(() => { const p = plainBoard([track("c", "CLK0", "Top", [[5, 10], [45, 10]]), track("d", "SDA", "Inner 1", [[5, 10.1], [45, 10.1]]), track("e", "RESET", "Inner 2", [[5, 10.1], [45, 10.1]])]);
    p.documents[0].stackup = {version: 1, layers: S.build(["Signal", "Signal", "Plane", "Signal", "Plane", "Signal"]).layers}; p.documents[0].items = p.documents[0].items.filter(i => i.id !== "g1"); return p; });
  let res = s.check("open");
  assert.ok(res.insights.some(x => x.check === "crosstalk"), "the broadside pair is found");
  const c = s.doc.items.find(i => i.id === "c"), d = s.doc.items.find(i => i.id === "d");
  for (const y of [10.3, 10.05, 12]) { s.ed.edit(() => { d.points = d.points.map(q => [q[0], y]); }, s.on([d])); res = s.check("the victim on Inner 1 at " + y); }
  for (const y of [12.1, 10]) { s.ed.edit(() => { c.points = c.points.map(q => [q[0], y]); }, s.on([c])); res = s.check("the aggressor on Top at " + y); }
  s.ed.go(-1); s.check("undo");
});
test("a part that joins a pair's next stage makes the stage's nets fast for the checks", () => {
  // R1 and R2 join USB_P to LINE_A and USB_N to LINE_B (a series stage) once their pins say so;
  // LINE_A then changes layer with no stitching via near, a finding of a fast net only.
  const two = {id: "r0402", name: "0402", prefix: "R", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
  defs.set(two.id, two);
  const s = session(() => { const p = plainBoard([track("p", "USB_P", "Top", [[5, 10], [20, 10]]), track("n", "USB_N", "Top", [[5, 10.3], [20, 10.3]]),
    track("a1", "LINE_A", "Top", [[22, 10], [30, 10]]), {id: "va", kind: "via", net: "LINE_A", x: 30, y: 10, diameter: .6, drill: .3, layer: "Multi"}, track("a2", "LINE_A", "Bottom", [[30, 10], [45, 10]]),
    track("b1", "LINE_B", "Top", [[22, 20], [45, 20]]),
    {id: "r1", kind: "part", def: "r0402", ref: "R1", value: "0R", x: 21, y: 10, angle: 0, pinNets: {"1": "USB_P", "2": "LED_EN"}}, {id: "r2", kind: "part", def: "r0402", ref: "R2", value: "0R", x: 21, y: 11, angle: 0, pinNets: {"1": "USB_N", "2": "RESET"}}]);
    p.documents[0].items.push({id: "g4", kind: "polygon", net: "GND", layer: "Inner 4", points: rect(0, 0, 60, 40)});
    p.library = [...p.library, two];
    p.signals = {version: 1, tags: [], nets: {}, signals: [{id: "s-usb", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_P"]}, {polarity: -1, nets: ["USB_N"]}]}]}; SG.attach(p); return p; });
  const fast = res => res.insights.some(x => x.check === "returnPlane" && x.objects.includes("va"));
  assert.ok(!fast(s.check("open")), "LINE_A is not read as fast");
  const r1 = s.doc.items.find(i => i.id === "r1"), r2 = s.doc.items.find(i => i.id === "r2");
  s.ed.edit(() => { r1.pinNets = {"1": "USB_P", "2": "LINE_A"}; r2.pinNets = {"1": "USB_N", "2": "LINE_B"}; }, s.on([r1, r2]));
  assert.ok(fast(s.check("the stage joined")), "LINE_A is read as a pair's net");
  s.ed.go(-1); assert.ok(!fast(s.check("undo")));
});

test("Efficiency mode: the heavy pass after skipped ones reads what the edits changed, not the board", () => {
  const B = makeProject(600, 77), ed = editor(B.project), docOf = () => ed.project.documents[0], e = I.engine();
  const s = {ed, get doc() { return docOf(); }}, pass = heavy => drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: SI_CHECKS, skipHeavy: !heavy}));
  pass(true);
  const K = e.state(s.doc.id).memo.get("si.kept"), r = rng(78), list = ops(B, s).filter(([k]) => /track|via|part|undo|redo/.test(k));
  for (let step = 1; step <= (quick ? 12 : 36); step++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
    const res = pass(step % 3 === 0);
    if (step % 3) continue;
    same("efficient step " + step + " (" + kind[0] + ")", res, ed, s.doc);
    assert.equal(e.state(s.doc.id).memo.get("si.kept"), K, "step " + step + ": the analysis followed the skipped passes");
  }
});

// ---------------------------------------------------------------- refill-heavy soaks
// An 8-layer board: Top S, Inner 1 S, Inner 2 P, Inner 3 S, Inner 4 S, Inner 5 P, Inner 6 S, Bottom S, with
// pours on signal layers (small: never plane-like) and on the planes, cutouts and hatched pours; odd seeds
// add impedance profiles that name their references. Pour edits (reshape, add, remove, net, layer, order and
// pourIndex, hatched fill, dead copper, cutouts on signal and plane layers), Repour All and separate refills,
// track and via edits followed by refills, Undo and Redo.
function makeStack(count, seed) {
  const B = makeProject(count, seed), d = B.project.documents[0], r = rng(seed * 13 + 5), W = B.W, H = B.H;
  d.stackup = {version: 1, layers: S.build(["Signal", "Signal", "Plane", "Signal", "Signal", "Plane", "Signal", "Signal"]).layers};
  const L = ["Top", "Inner 1", "Inner 3", "Inner 4", "Inner 6", "Bottom"];
  // tracks on every signal layer
  for (const i of d.items) if (i.kind === "track") i.layer = pick(r, L);
  d.items = d.items.filter(i => i.kind !== "polygon" && !(i.kind === "graphic" && i.fill));
  d.items.push({id: "pl2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(0, 0, W, H)},
    {id: "pl5a", kind: "polygon", net: "GND", layer: "Inner 5", points: rect(0, 0, W * .55, H)},
    {id: "pl5b", kind: "polygon", net: "P3V3", layer: "Inner 5", points: rect(W * .55 + .4, 0, W, H)},
    {id: "c2", kind: "polygon", net: "GND", layer: "Inner 2", cutout: true, points: rect(W * .3, H * .3, W * .4, H * .45)});
  for (let k = 0; k < 6; k++) {
    const layer = pick(r, L), x = r() * W * .7, y = r() * H * .7, w = 3 + r() * W * .25, h = 2 + r() * H * .25;
    d.items.push({id: "lp" + k, kind: "polygon", net: pick(r, ["GND", "GND", "P3V3", "SDA"]), layer, points: rect(x, y, Math.min(W, x + w), Math.min(H, y + h)), removeDeadCopper: r() < .5});
  }
  for (const i of d.items) if (i.kind === "polygon" && i.removeDeadCopper == null) i.removeDeadCopper = false;
  B.layers = L; B.planes = ["Inner 2", "Inner 5"];
  if (seed % 2) {
    d.stackup.impedanceProfiles = [{id: "za", name: "ZA", type: "single", target: 50, tolerance: 10, layers: {Top: {width: .15, reference: [null, "Inner 1"], etch: 0, enabled: true},
      "Inner 3": {width: .15, reference: ["Inner 2", "Inner 6"], etch: 0, enabled: true}, Bottom: {width: .15, reference: ["Inner 4", null], etch: 0, enabled: true}, "Inner 4": {width: .15, reference: ["Inner 1", "Bottom"], etch: 0, enabled: true}}}];
    const R = WaffleRules, book = R.create();
    book.list = book.list.filter(x => x.type !== "width");
    for (const net of ["CLK2", "CLK3", "DDR_DQ0"]) book.list.push({id: "w-" + net, type: "width", name: "W " + net, comment: "", enabled: true, priority: 1, scope: {kind: "net", value: net}, min: .1, preferred: .15, max: 1, impedanceProfile: "ZA"});
    R.store(d, B.project, book);
  }
  return B;
}
function pourOps(B, s) {
  const doc = () => s.doc, pours = () => doc().items.filter(i => i.kind === "polygon" && !i.cutout), cuts = () => doc().items.filter(i => i.kind === "polygon" && i.cutout), {W, H} = B;
  const all = [...B.layers, ...B.planes], maybe = (r) => { if (r() < .6) refill(s); };
  const box = r => { const x = r() * (W - 4), y = r() * (H - 4), w = 1 + r() * W * .3, h = 1 + r() * H * .3; return rect(x, y, Math.min(W, x + w), Math.min(H, y + h)); };
  return [
    ["pour reshape", r => { const p = pick(r, pours().filter(x => !/^pl/.test(x.id) || r() < .3)); if (!p) return false; s.ed.edit(() => { p.points = /^pl/.test(p.id) ? (p.id === "pl2" ? rect(0, 0, W * (.6 + r() * .4), H) : p.id === "pl5a" ? rect(0, 0, W * (.4 + r() * .3), H) : rect(W * (.5 + r() * .2), 0, W, H)) : box(r); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour add", r => { const p = {id: fresh("lp"), kind: "polygon", net: pick(r, ["GND", "P3V3", "SDA", "CLK0"]), layer: pick(r, B.layers), points: box(r), removeDeadCopper: r() < .5}; s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, p); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour remove", r => { const p = pick(r, pours().filter(x => !/^pl/.test(x.id))); if (!p) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(p), 1); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour net", r => { const p = pick(r, pours().filter(x => !/^pl/.test(x.id))); if (!p) return false; s.ed.edit(() => { p.net = pick(r, ["GND", "P3V3", "SDA", "CLK1"]); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour layer", r => { const p = pick(r, pours().filter(x => !/^pl/.test(x.id))); if (!p) return false; s.ed.edit(() => { p.layer = pick(r, B.layers); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour order", r => { const p = pick(r, pours()); if (!p) return false; s.ed.edit(() => { const it = doc().items; it.splice(it.indexOf(p), 1); it.splice(Math.floor(r() * it.length), 0, p); p.pourIndex = Math.floor(r() * 4); }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour hatch", r => { const p = pick(r, pours().filter(x => !/^pl/.test(x.id))); if (!p) return false; s.ed.edit(() => { p.fillMode = p.fillMode === "hatch" ? "solid" : "hatch"; p.hatchPitch = pick(r, [.8, 1.2]); p.hatchWidth = .3; }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["pour dead copper", r => { const p = pick(r, pours()); if (!p) return false; s.ed.edit(() => { p.removeDeadCopper = !p.removeDeadCopper; }, {doc: doc(), items: [p]}); maybe(r); return true; }],
    ["cutout add", r => { const c = {id: fresh("cx"), kind: "polygon", cutout: true, layer: pick(r, all), points: box(r)}; s.ed.edit(() => { doc().items.push(c); }, {doc: doc(), items: [c]}); maybe(r); return true; }],
    ["cutout move", r => { const c = pick(r, cuts()); if (!c) return false; s.ed.edit(() => { c.points = box(r); if (r() < .3) c.layer = pick(r, all); }, {doc: doc(), items: [c]}); maybe(r); return true; }],
    ["cutout remove", r => { const c = pick(r, cuts()); if (!c) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(c), 1); }, {doc: doc(), items: [c]}); maybe(r); return true; }],
    ["repour all", r => { s.ed.edit(() => { PP.apply(doc(), defs, {project: s.ed.project}); }); return true; }],
    ["refill", () => refill(s) > 0], ["refill", () => refill(s) > 0],
  ];
}
function soak2(label, count, seed, steps) {
  const B = makeStack(count, seed), ed = editor(B.project), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  const s = {ed, get doc() { return docOf(); }};
  ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); });
  const r = rng(seed * 7 + 3), base = ops(B, s).filter(([k]) => !/split|cutout|filled|polygon net/.test(k)), mine = pourOps(B, s);
  const list = [...base, ...mine, ...mine];
  for (const o of base) if (/track|via/.test(o[0])) { const f = o[1]; o[1] = rr => { const ok = f(rr); if (ok && rr() < .5) refill(s); return ok; }; }
  let res = c.pass(), most = same(label + " open", res, ed, s.doc), checked = 0, dead = 0, inc = 0;
  for (let step = 1; step <= steps; step++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
    res = c.pass();
    const where = label + " seed " + seed + " step " + step + " (" + kind[0] + ")", K = keptOf(c, s.doc);
    if (!K || K.dead) dead++; else if (res.mode === "incremental") inc++;
    const h = how.get("x " + kind[0]) || {incremental: 0, none: 0, full: 0, kept: 0, read: []}; how.set("x " + kind[0], h); h[res.mode]++; if (res.mode === "incremental" && K && !K.dead) h.kept++;
    most = Math.max(most, same(where, res, ed, s.doc));
    checked += kept(where, c, ed, s.doc);
  }
  const K = keptOf(c, s.doc);
  if (K && !K.dead) {
    const fresh = client(ed, docOf);
    fresh.pass();
    const a = K.stats(), b = keptOf(fresh, s.doc).stats();
    for (const k of ["tracks", "vias", "contributions", "sugs", "aggressors", "links", "victimNets", "caps", "drawn", "bigHoles"]) assert.equal(a[k], b[k], label + " seed " + seed + ": kept " + k + " " + a[k] + ", a fresh analysis keeps " + b[k]);
  }
  console.log("  " + label + " seed " + seed + ": " + steps + " steps, up to " + most + " insights, " + checked + " kept nets compared, " + inc + " incremental passes on the kept analysis, " + dead + " started again");
  return most;
}
const steps = quick ? 20 : 60, seeds = n => Array.from({length: (quick ? 1 : n) + +(process.env.SEEDS || 0)}, (_, i) => i + 1);
test("a small board: the kept analysis equals a fresh one after every random edit", () => {
  let most = 0;
  for (const seed of seeds(4)) most = Math.max(most, soak("small", 300, seed, steps));
  assert.ok(most > 3, "the board has findings to compare");
});
test("a small board with poured planes and refills", () => {
  for (const seed of seeds(2)) soak("poured", 250, 50 + seed, steps, {poured: true});
});
test("small boards with passes left part way between the edits", () => {
  // (seeds whose passes went wrong while a stopped pass left the analysis ahead of the findings)
  for (const [seed, poured] of [[1000, false], [1012, true], [1018, true], [1033, true]].slice(0, quick ? 2 : 4)) soak("stopped", 60 + seed % 4 * 60, seed, steps, {poured, stops: true});
});
test("small boards edited under a running pass, and the edit undone", () => {
  for (const [seed, poured] of [[2000, false], [2001, false], [2002, true], [2003, true]].slice(0, quick ? 2 : 4)) soak("under", 60 + seed % 4 * 60, seed, steps, {poured, stops: true, under: true});
});
test("an 8-layer board with pours on signal and plane layers: refill-heavy random edits", () => {
  for (const seed of seeds(2)) soak2("refills", quick ? 150 : 250, 500 + seed, quick ? 20 : 40);
});
test("a board of thousands of objects", () => {
  for (const seed of seeds(2)) soak("large", quick ? 2500 : 4000, 100 + seed, quick ? 15 : 30);
});

console.log("how each kind of edit reached the analysis (incremental / none / full; passes it followed; median objects read):");
for (const [kind, h] of [...how].sort()) {
  const read = h.read.sort((a, b) => a - b), med = read.length ? read[read.length >> 1] : "-";
  console.log("  " + kind.padEnd(30) + " incremental " + String(h.incremental).padStart(3) + "  none " + String(h.none).padStart(2) + "  full " + String(h.full).padStart(2) + "  followed " + String(h.kept).padStart(3) + "  read " + med);
}
console.log(passed + " kept signal-integrity tests passed");
