"use strict";
// The readers of the change summary (app/kernel/transactions/edit-summary.js) against a fresh build:
// Design Insights (insights.js), the DRC fix extras (drc-fixes.js extras()), the query index
// (design-query-index.js) and the signals netlist index (signals.js). Each keeps indexes between
// passes and brings them up to date from the summary of the undo journal since its own cursor,
// reading every edited object as it was from the journal. After every step of seeded random edits
// made the way the editor makes them (a declared edit, an undeclared one, Undo, Redo, a replaced
// object, a renamed id, an object removed and put back, a change of a part's definition or
// footprint, rule, layer, library and parameter edits, an edit of another document, a journal that
// starts over), what each reader holds must equal what a reader started from nothing holds:
//   Design Insights   its findings (every field shown), its net index, grid and boxes
//   DRC fix extras    its findings (as a set), its net members and the board's objects and boxes it keeps
//   query index       the answers of indexed queries against a scan of the board
//   signals           the netlist index (parts, pins by net) and the model built from it
// Readers run at different intervals, so some read one step and some a range of several, and
// readers at the same position share one summary. On a small board and on one of thousands of
// objects (the journal indexes lists of 512 and more differently).
// Run: node tests/checks/summary-consumers.cjs [--quick]
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "nav-common", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "pcb-draw", "component-classes",
  "net-intent", "signals", "rules", "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "si", "return-path", "erc", "design-query", "query", "undo-store", "edit-summary", "insights", "insights-pcb", "insights-sch",
  "drc-fixes"]) require(P.appFile(m + ".js"));
const A = Waffle, I = WaffleInsights, F = WaffleDRCFixes, U = WaffleUndoStore, J = WaffleJournal, E = WaffleEditSummary, SG = WaffleSignals, Q = WaffleQuery;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
const sorted = list => [...list].sort();
const NETS = ["N0", "N1", "N2", "N3", "N4", "N5", "GND", "CLK_P", "CLK_N", ""], LAYERS = ["Top", "Bottom", "Inner 1"];

// ------------------------------------------------------------------ the board
// Two definitions of its own beside the catalogue's: one with a second footprint a part can be
// placed with (footprintName), whose second one has plated holes, and one with plated holes.
const pad = (number, x, y, extra = {}) => ({number, x, y, w: .6, h: .6, shape: "rect", ...extra});
const library = () => [...WaffleParts.catalogue,
  {id: "two-fp", name: "Two footprints", prefix: "U", footprint: {name: "narrow", shapes: [], pads: [pad("1", -1, 0), pad("2", 1, 0)]},
    footprints: [{name: "narrow", shapes: [], pads: [pad("1", -1, 0), pad("2", 1, 0)]}, {name: "wide", shapes: [], pads: [pad("1", -4, 0, {w: 1.7, h: 1.7, drill: 1, shape: "round"}), pad("2", 4, 0, {w: 1.7, h: 1.7, drill: 1, shape: "round"})]}]},
  {id: "holes", name: "Header", prefix: "J", footprint: {shapes: [], pads: [pad("1", 0, 0, {w: 1.7, h: 1.7, drill: 1, shape: "round"}), pad("2", 2.54, 0, {w: 1.7, h: 1.7, drill: 1, shape: "round"})]}}];
function board(r, count) {
  const doc = A.sheet("pcb", "Board"), W = Math.max(40, Math.sqrt(count) * 5), H = W * .7;
  let uid = 0;
  const id = p => p + (++uid);
  doc.outline = [[0, 0], [W, 0], [W, H], [0, H]];
  doc.stackup = {version: 1, layers: WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]).layers};
  const make = {
    part: () => { const def = pick(r, ["std-r", "std-r", "std-c", "two-fp", "holes"]); return {id: id("p"), kind: "part", def, ref: (def === "std-c" ? "C" : def === "std-r" ? "R" : "U") + uid, value: "1k", x: r() * W, y: r() * H, angle: pick(r, [0, 90]),
      pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}, ...(def === "two-fp" && r() < .5 && {footprintName: "wide"})}; },
    track: () => { const x = r() * (W - 6), y = r() * (H - 3); return {id: id("t"), kind: "track", net: pick(r, NETS), layer: pick(r, LAYERS), width: pick(r, [.12, .2, .3]), points: [[x, y], [x + 1 + r() * 4, y + r() * 2], [x + 2 + r() * 3, y + 2 + r()]]}; },
    via: () => ({id: id("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: r() * W, y: r() * H, diameter: .6, drill: .3}),
    pad: () => ({id: id("d"), kind: "pad", number: "1", net: pick(r, NETS), layer: pick(r, ["Top", "Multi"]), x: r() * W, y: r() * H, w: 1.2, h: 1.2, shape: "round", ...(r() < .5 && {drill: .6})}),
    silk: () => { const x = r() * (W - 4), y = r() * (H - 2); return {id: id("s"), kind: "graphic", layer: "Silk", width: .15, points: [[x, y], [x + 3, y], [x + 3, y + 1]]}; },
    label: () => ({id: id("l"), kind: "label", layer: "Silk", text: "L" + uid, x: r() * W, y: r() * H, size: 1})};
  const share = {part: .16, track: .5, via: .2, pad: .05, silk: .06, label: .03};
  for (const [kind, f] of Object.entries(share)) for (let k = 0; k < Math.max(2, Math.round(count * f)); k++) doc.items.push(make[kind]());
  doc.items.push({id: id("g"), kind: "polygon", net: "GND", layer: "Inner 1", points: [[1, 1], [W - 1, 1], [W - 1, H - 1], [1, H - 1]]},
    {id: id("f"), kind: "graphic", fill: true, net: "N1", layer: "Top", points: [[2, 2], [8, 2], [8, 6], [2, 6]]});
  const sheet = A.sheet("schematic", "Sheet"); sheet.items = [{id: "w1", kind: "wire", points: [[0, 0], [2.54, 0]]}];
  const project = A.project("Readers"); project.documents = [doc, sheet]; project.library = library();
  project.parameters = {Rev: {id: "p-rev", value: "A"}};
  project.rules = {format: "atrium-rules", version: 3, units: "mm", list: [{id: "r-ring", type: "annularRing", name: "Ring", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, min: .1}]};
  project.signals = {version: 1, tags: [], nets: {}, signals: ["N0", "N1", "N2", "N3"].map(n => ({id: "s-" + n, name: "SIG_" + n, kind: "single", legs: [{nets: [n]}]}))
    .concat([{id: "s-clk", name: "CLK", kind: "diff", legs: [{polarity: 1, nets: ["CLK_P"]}, {polarity: -1, nets: ["CLK_N"]}]}])};
  SG.attach(project);
  return {doc, sheet, project, make, W, H};
}

// A small editor over the undo store, as editor.js uses it.
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, touched); J.sync(project); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); J.sync(project); return true; }
  };
}

// One change: [name, apply(ed, r) → true when it was made]. touched names the objects as the
// editor's edits do; an edit without it leaves the journal to compare the project.
function operations(B) {
  const {doc, sheet, make, W, H} = B, of = k => doc.items.filter(i => i.kind === k), on = (...items) => ({doc, items});
  let n = 0;
  const parked = [];
  return [
    ["move part", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.x = r() * W; p.y = r() * H; }, on(p)); return true; }],
    ["rotate part (undeclared)", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.angle = ((p.angle || 0) + 90) % 360; }); return true; }],
    ["part pin net", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, NETS)}; }, on(p)); return true; }],
    ["part pin order", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.pinNets = {"2": p.pinNets["2"], "1": p.pinNets["1"], A: pick(r, NETS)}; }, on(p)); return true; }],
    ["part designator", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.ref = pick(r, ["R", "C", "U", "RN"]) + (900 + ++n); }, on(p)); return true; }],
    ["part definition", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.def = pick(r, ["std-r", "std-c", "two-fp", "holes"].filter(d => d !== p.def)); delete p.footprintName; }, on(p)); return true; }],
    ["part footprint", (ed, r) => { const p = of("part").find(x => x.def === "two-fp"); if (!p) return false; ed.edit(() => { if (p.footprintName === "wide") delete p.footprintName; else p.footprintName = "wide"; }, on(p)); return true; }],
    ["move track", (ed, r) => { const t = pick(r, of("track")), dx = (r() - .5) * 8, dy = (r() - .5) * 6; ed.edit(() => { t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); }, on(t)); return true; }],
    ["bend track", (ed, r) => { const t = pick(r, of("track")); ed.edit(() => { t.points[1] = [t.points[1][0] + (r() - .5) * 3, t.points[1][1] + (r() - .5) * 3]; }, on(t)); return true; }],
    ["track net", (ed, r) => { const t = pick(r, of("track")); ed.edit(() => { t.net = pick(r, NETS); }, on(t)); return true; }],
    // The board-wide polygon: an object too large for the fine grids, reshaped and moved to another net.
    ["reshape polygon", (ed, r) => { const g = of("polygon")[0]; if (!g) return false; const x = 1 + r() * W / 3, y = 1 + r() * H / 3; ed.edit(() => { g.points = [[x, y], [W - 1, 1], [W - 1, H - 1], [1, H - 1]]; if (r() < .3) g.net = pick(r, ["GND", "N2"]); }, on(g)); return true; }],
    ["move polygon", (ed, r) => { const g = of("polygon")[0]; if (!g) return false; const x = 1 + r() * (W - 22), y = 1 + r() * (H - 17); ed.edit(() => { g.points = [[x, y], [x + 20, y], [x + 20, y + 15], [x, y + 15]]; }, on(g)); return true; }],
    // A net only this track is on: it appears with the edit and is gone with the next one.
    ["track on a net of its own", (ed, r) => { const t = pick(r, of("track")); ed.edit(() => { t.net = "ONLY" + (++n); }, on(t)); return true; }],
    ["part pin on a net of its own", (ed, r) => { const p = pick(r, of("part")); ed.edit(() => { p.pinNets = {...p.pinNets, "2": "PIN" + (++n)}; }, on(p)); return true; }],
    ["track layer", (ed, r) => { const t = pick(r, of("track")); ed.edit(() => { t.layer = pick(r, LAYERS); }, on(t)); return true; }],
    ["track width", (ed, r) => { const t = pick(r, of("track")); ed.edit(() => { t.width = pick(r, [.1, .2, .5, 1.2]); }, on(t)); return true; }],
    ["move via", (ed, r) => { const v = pick(r, of("via")); ed.edit(() => { v.x = r() * W; v.y = r() * H; }, on(v)); return true; }],
    ["via net and size", (ed, r) => { const v = pick(r, of("via")); ed.edit(() => { v.net = pick(r, NETS); v.diameter = pick(r, [.45, .6, .8]); }, on(v)); return true; }],
    ["move pad", (ed, r) => { const d = pick(r, of("pad")); if (!d) return false; ed.edit(() => { d.x = r() * W; d.net = pick(r, NETS); }, on(d)); return true; }],
    ["move silk", (ed, r) => { const s = pick(r, doc.items.filter(i => i.layer === "Silk")); if (!s) return false; ed.edit(() => { if (s.points) s.points = s.points.map(q => [q[0] + 1, q[1] + .5]); else { s.x = r() * W; s.y = r() * H; } }, on(s)); return true; }],
    ["two edits", (ed, r) => { const t = pick(r, of("track")), v = pick(r, of("via")); ed.edit(() => { t.net = pick(r, NETS); v.x += .7; }, on(t, v)); return true; }],
    ["add track", (ed, r) => { const t = make.track(); ed.edit(() => { doc.items.push(t); }, on(t)); return true; }],
    ["add via", (ed, r) => { const v = make.via(); ed.edit(() => { doc.items.splice(Math.floor(r() * doc.items.length), 0, v); }, on(v)); return true; }],
    ["add part (undeclared)", (ed, r) => { const p = make.part(); ed.edit(() => { doc.items.push(p); }); return true; }],
    ["delete", (ed, r) => { const o = pick(r, doc.items.filter(i => ["track", "via", "part", "pad", "graphic"].includes(i.kind) && !i.fill)); if (doc.items.length < 40) return false; ed.edit(() => { doc.items.splice(doc.items.indexOf(o), 1); }, on(o)); return true; }],
    // An object removed in one step and put back, unchanged or moved, in a later one.
    ["remove for later", (ed, r) => { const o = pick(r, doc.items.filter(i => ["track", "via", "part"].includes(i.kind))); if (doc.items.length < 40) return false; ed.edit(() => { doc.items.splice(doc.items.indexOf(o), 1); }, on(o)); parked.push(o); return true; }],
    ["put back", (ed, r) => { const o = parked.pop(); if (!o || doc.items.some(i => i.id === o.id)) return false; ed.edit(() => { if (r() < .5 && Number.isFinite(o.x)) o.x += 1; doc.items.push(o); }, on(o)); return true; }],
    ["remove and put back in one step", (ed, r) => { const o = pick(r, of("track")), at = doc.items.indexOf(o); ed.edit(() => { doc.items.splice(at, 1); doc.items.push(o); }, on(o)); return true; }],
    // A new object under the id of the one it replaces: the edit names both.
    ["replace object", (ed, r) => { const o = pick(r, doc.items.filter(i => ["track", "via", "part"].includes(i.kind))), at = doc.items.indexOf(o), fresh = JSON.parse(JSON.stringify(o));
      if (fresh.points) fresh.points = fresh.points.map(q => [q[0] + .5, q[1]]); else fresh.x += .5;
      if ("net" in fresh) fresh.net = pick(r, NETS);
      ed.edit(() => { doc.items[at] = fresh; }, on(o, fresh)); return true; }],
    ["rename id", (ed, r) => { const o = pick(r, doc.items.filter(i => ["track", "via", "part"].includes(i.kind))); ed.edit(() => { o.id = o.id + "r" + (++n); }, on(o)); return true; }],
    ["undo", ed => ed.go(-1)], ["undo", ed => ed.go(-1)], ["redo", ed => ed.go(1)],
    ["rule edit", (ed, r) => { ed.edit(p => { p.rules = {...p.rules, list: p.rules.list.map(x => x.id === "r-ring" ? {...x, min: pick(r, [.05, .1, .15])} : x)}; }); return true; }],
    ["layer names", (ed, r) => { ed.edit(() => { doc.layerNames = {...doc.layerNames, "Mechanical 4": pick(r, ["Top Courtyard", "Notes"])}; }, {doc, items: [], fields: ["layerNames"]}); return true; }],
    ["outline", (ed, r) => { ed.edit(() => { doc.outline = [[0, 0], [W + r(), 0], [W, H], [0, H]]; }, {doc, items: [], fields: ["outline"]}); return true; }],
    ["library edit", (ed, r) => { ed.edit(p => { const d = p.library.find(x => x.id === "two-fp"); d.footprint.pads[0].w = pick(r, [.5, .6, .9]); d.footprints[1].pads[1].x = pick(r, [3.5, 4, 5]); }, {library: true}); return true; }],
    ["parameter", (ed, r) => { ed.edit(p => { p.parameters = {...p.parameters, Rev: {...p.parameters.Rev, value: pick(r, ["A", "B", "C"])}}; }, {fields: ["parameters"]}); return true; }],
    ["other document's object", (ed, r) => { const w = sheet.items[0]; ed.edit(() => { w.points = [[0, 0], [2.54 * (1 + Math.floor(r() * 4)), 0]]; }, {doc: sheet, items: [w]}); return true; }],
    ["other document's field", (ed, r) => { ed.edit(() => { sheet.name = "Sheet " + (++n); }, {doc: sheet, items: [], fields: ["name"]}); return true; }],
    // A change of the document list starts the journal afresh.
    ["journal starts over", (ed, r) => { if (r() < .6) return false; ed.edit(p => { p.documents.push(A.sheet("schematic", "Later " + (++n))); }); return true; }],
    ["nothing", () => true]];
}

// ------------------------------------------------------------------ what each reader holds
const byKey = map => sorted([...map].map(([k, v]) => k + " = " + sorted(v).join(","))).join("\n");
const boxText = b => b ? b.map(v => Math.round(v * 1e6) / 1e6).join(",") : "none";
// What the user sees of an insight (fix functions by label).
const shown = x => JSON.stringify([x.key, x.check, x.severity, x.title, x.message, x.why, x.objects, x.at, x.net, x.netPair, x.line, x.land, x.box, x.layer, x.value, x.subject, x.fix?.label, x.dismissalKeys]);
const insightsState = x => ({nets: byKey(x.nets), grid: byKey(x.cells), big: x.big.join(","),
  boxes: sorted([...x.boxes].map(([id, b]) => id + " " + boxText(b))).join("\n"), live: sorted(x.live.keys()).join(",")});
const extrasState = st => ({members: byKey(st.members), loose: sorted([...st.loose].map(([id, b]) => id + " " + boxText(b))).join("\n"),
  objects: [...st.own.order.ranks().keys()].sort().map(id => id + " " + boxText(st.own.box(id))).join("\n"), size: st.own.size()});
const netlist = X => ({parts: sorted(X.parts.keys()).join(","), pins: sorted([...X.pinsOf].map(([net, l]) => net + " = " + sorted(l.map(e => e.id + "/" + e.pin)).join(","))).join("\n")});
const QUERIES = ["IsTrack", "IsVia", "IsPad", "IsComponent", "InNet('N1')", "InNet('GND') And OnLayer('Top')", "Width > 0.25mm", "net", "net where name = \"N3\"", "pad where net.name = \"N2\"",
  "resistor", "capacitor", "pad where hasNet", "pad where pin.number = \"2\"", "part where value = \"1k\"", "IsPad And InNet('GND')", "object where component.designator = \"R3\"", "part where designator = \"U5\""];

// script: the changes to make, in order, in place of random ones ((B, ed) → [[name, apply(ed, r)], …]).
async function run(label, count, {seed, steps, checks, script}) {
  const r = rng(seed), B = board(r, count), ed = editor(B.project), doc = B.doc, ops = operations(B), scripted = script?.(B, ed);
  if (scripted) steps = scripted.length;
  const defs = new Map(B.project.library.map(d => [d.id, d])), opts = {prefs: false, checks};
  // Readers: [every how many steps it runs, the reader]. Two of each of the first two, at different intervals.
  const readers = [];
  const tally = {steps: 0, insights: {full: 0, incremental: 0, none: 0}, extras: {full: 0, incremental: 0}, shared: 0, objects: 0};
  const insights = every => { const e = I.engine(); let listed = null; readers.push([every, "insights/" + every, async (step, kind) => {
    const res = drain(e.update(ed.project, doc, defs, {store: J}, opts)), st = e.state(doc.id), where = label + " seed " + seed + " step " + step + " (" + kind + ", insights " + res.mode + (res.why ? " " + res.why : "") + ")";
    tally.insights[res.mode]++;
    // The sorted list of findings is kept from pass to pass: a pass that ran no check hands out the same list.
    if (res.mode === "none") assert.equal(res.insights, listed, where + ": the list of findings is kept");
    assert.equal(e.list(doc.id), res.insights);
    listed = res.insights;
    // Where the engine keeps the document's order, it describes the list as it is.
    if (st.order) { assert.equal(st.order.n, doc.items.length, where); let last = -Infinity; for (const x of doc.items) { const at = st.order.at.get(x); assert.ok(at > last, where + ": the kept document order follows the list"); last = at; } }
    const want = I.analyze(ed.project, doc, defs, {checks}).insights.map(shown), got = res.insights.map(shown);
    assert.equal(got.join("\n"), want.join("\n"), where + ": the findings equal a full pass");
    const fresh = I.engine(); drain(fresh.update(ed.project, doc, defs, null, opts));
    const ix = e.indexes(doc.id), fx = fresh.indexes(doc.id);
    assert.deepEqual(insightsState(ix), insightsState(fx), where + ": the net index, grid and boxes equal a fresh engine's");
    for (const [id, item] of ix.live) assert.equal(item, fx.live.get(id), where + ": " + id + " is the live object");
  }]); };
  const extras = every => { const e = F.extras(); let last = null, list = null; readers.push([every, "extras/" + every, async (step, kind) => {
    const got = e.update(doc, defs, {store: J, project: ed.project}), st = e.state(), where = label + " seed " + seed + " step " + step + " (" + kind + ", fix extras)";
    // The list of findings is kept from update to update and changed in place; every finding knows its place in it.
    if (st === last) assert.equal(got, list, where + ": the list of findings is kept");
    assert.ok(st.at.size === got.length && got.every((v, k) => st.at.get(v) === k), where + ": every finding stands where the engine holds it");
    assert.equal(got.length, [...st.byTrack.values()].reduce((n, l) => n + l.length, 0) + st.byPart.size + st.byObsolete.size, where + ": the list holds each object's findings once");
    tally.extras[st === last ? "incremental" : "full"]++; last = st; list = got;
    assert.deepEqual(sorted(got.map(v => JSON.stringify(v))), sorted(F.checks(doc, defs).map(v => JSON.stringify(v))), where + ": the findings equal a full pass");
    const fresh = F.extras(); fresh.update(doc, defs, null);
    assert.deepEqual(extrasState(st), extrasState(fresh.state()), where + ": the net members and the objects' boxes equal a fresh engine's");
    for (const i of doc.items) assert.equal(st.own.order.get(i.id), i, where + ": " + i.id + " is the live object");
  }]); };
  insights(1); insights(4); extras(1); extras(3);
  readers.push([1, "query", async (step, kind) => {
    const seq = J.recordedChanges(doc).seq;
    for (const text of QUERIES) {
      const got = await Q.runIndexed(ed.project, doc, text, {defs, store: J, revision: seq}), want = Q.run(ed.project, doc, text, {defs});
      const where = label + " seed " + seed + " step " + step + " (" + kind + ", query " + text + ")";
      assert.deepEqual(sorted(got.ids), sorted(want.ids), where + ": the indexed objects equal a scan");
      assert.deepEqual(sorted(got.subs.map(x => x.id)), sorted(want.subs.map(x => x.id)), where + ": the indexed pads equal a scan");
    }
  }]);
  readers.push([1, "signals", async (step, kind) => {
    const where = label + " seed " + seed + " step " + step + " (" + kind + ", signals)";
    const X = SG.index(doc, ed.project), copy = A.clone(ed.project), twin = copy.documents.find(d => d.id === doc.id);
    assert.deepEqual(netlist(X), netlist(SG.index(twin, copy)), where + ": the netlist index equals a fresh one");
    for (const [id, part] of X.parts) assert.equal(part, doc.items.find(i => i.id === id), where + ": " + id + " is the live part");
    assert.equal(JSON.stringify(SG.model(ed.project, doc).legacy()), JSON.stringify(SG.model(copy, twin).legacy()), where + ": the model equals a fresh one");
  }]);
  const pass = async (step, kind) => { const before = E.stats(); for (const [every, , read] of readers) if (step % every === 0) await read(step, kind); const after = E.stats(); tally.shared += after.shared - before.shared; tally.objects += after.sides - before.sides; };
  await pass(0, "open");
  for (let s = 1; s <= steps; s++) {
    let kind, guard = 0;
    if (scripted) { kind = scripted[s - 1]; kind[1](ed, r); }
    else do kind = pick(r, ops); while (!kind[1](ed, r) && ++guard < 30);
    tally.steps++;
    await pass(s, kind[0]);
  }
  console.log("  " + label + " seed " + seed + ": " + doc.items.length + " objects, " + steps + " steps; insights " + JSON.stringify(tally.insights) + ", fix extras " + JSON.stringify(tally.extras) + "; " + tally.shared + " summaries shared between readers");
  return tally;
}

// ------------------------------------------------------------------ single cases
// Nets and designators that only one object carries: each appears with one edit and is gone with the
// next, by a change of the object, its removal, its replacement or Undo.
// Series parts that carry the CLK pair on to a next stage: the stage's nets become a pair (and high
// speed) without being edited themselves, and stop being one when a part leaves the chain.
const seriesStage = (B, ed) => {
  const {doc} = B, rs = doc.items.filter(i => i.kind === "part" && i.def === "std-r"), [p, q] = rs, on = (...items) => ({doc, items});
  const tracks = doc.items.filter(i => i.kind === "track").slice(0, 4);
  const staged = (pos, neg) => () => { const pairs = WaffleRules.diffPairs(doc, {project: ed.project}); assert.equal(pairs.some(x => x.positive === pos && x.negative === neg), true, "a pair stage " + pos + "/" + neg + ": " + JSON.stringify(pairs)); };
  // Other parts on the pair's nets leave them first, so that each leg's next stage is one net; the
  // next stage's nets are routed (tracks on two nets of their own).
  const others = doc.items.filter(i => i.kind === "part" && i !== p && i !== q && Object.values(i.pinNets || {}).some(n => /^CLK_/.test(n)));
  return [
    ["the pair's nets left to two resistors", () => ed.edit(() => { for (const o of others) o.pinNets = Object.fromEntries(Object.entries(o.pinNets).map(([k, n]) => [k, /^CLK_/.test(n) ? "" : n])); }, on(...others))],
    ["tracks on the next stage's nets", () => ed.edit(() => { tracks.forEach((t, k) => { t.net = ["STG_P", "STG_N", "STG_N", "STG_M"][k]; }); }, on(...tracks))],
    ["positive leg through a resistor", () => ed.edit(() => { p.pinNets = {"1": "CLK_P", "2": "STG_P"}; }, on(p))],
    ["negative leg through another", () => { ed.edit(() => { q.pinNets = {"1": "CLK_N", "2": "STG_N"}; }, on(q)); staged("STG_P", "STG_N")(); }],
    ["the stage moved to another net", () => { ed.edit(() => { q.pinNets = {"1": "CLK_N", "2": "STG_M"}; }, on(q)); staged("STG_P", "STG_M")(); }],
    ["undo", () => ed.go(-1)], ["redo", () => ed.go(1)],
    ["moved", () => ed.edit(() => { p.x += 1; }, on(p))],
    ["the positive leg leaves the chain", () => ed.edit(() => { p.pinNets = {"1": "N0", "2": "N1"}; }, on(p))],
    ["undo", () => ed.go(-1)]];
};
const comeAndGo = (B, ed) => {
  const {doc, make} = B, of = k => doc.items.filter(i => i.kind === k), on = (...items) => ({doc, items});
  const t = of("track")[3], v = of("via")[2], p = of("part")[1], q = of("part")[4], d = of("pad")[0];
  const added = {...make.track(), net: "ADDED"}, twin = {...JSON.parse(JSON.stringify(v)), net: "TWIN"};
  return [
    ["track on a net of its own", () => ed.edit(() => { t.net = "ONLY-T"; }, on(t))],
    ["track back on a shared net", () => ed.edit(() => { t.net = "N1"; }, on(t))],
    ["via on a net of its own", () => ed.edit(() => { v.net = "ONLY-V"; }, on(v))],
    ["via replaced by one on another net", () => ed.edit(() => { doc.items[doc.items.indexOf(v)] = twin; }, on(v, twin))],
    ["the replacement removed", () => ed.edit(() => { doc.items.splice(doc.items.indexOf(twin), 1); }, on(twin))],
    ["pin on a net of its own", () => ed.edit(() => { p.pinNets = {...p.pinNets, "1": "ONLY-P", "2": "ONLY-P2"}; }, on(p))],
    ["pins unconnected", () => ed.edit(() => { p.pinNets = {"1": "", "2": null}; }, on(p))],
    ["part with nets of its own removed", () => ed.edit(() => { q.pinNets = {"1": "ONLY-Q", "2": "GND"}; }, on(q))],
    ["undo", () => ed.go(-1)], ["redo", () => ed.go(1)],
    ["that part deleted", () => ed.edit(() => { doc.items.splice(doc.items.indexOf(q), 1); }, on(q))],
    ["pad on a net of its own", () => ed.edit(() => { d.net = "ONLY-D"; }, on(d))],
    ["pad without a net", () => ed.edit(() => { delete d.net; }, on(d))],
    ["object added on a net of its own", () => ed.edit(() => { doc.items.push(added); }, on(added))],
    ["undo", () => ed.go(-1)], ["redo", () => ed.go(1)], ["undo", () => ed.go(-1)],
    ["renamed with its net", () => ed.edit(() => { t.id = "t-renamed"; t.net = "ONLY-R"; }, on(t))],
    ["renamed back off it", () => ed.edit(() => { t.id = "t-again"; t.net = "N2"; }, on(t))]];
};
// Signals: a move of a part is no change of the netlist (the model stays the same object), and an
// edit made beside the journal (not recorded yet) is taken up, then the journal is followed again.
async function signalCases() {
  const B = board(rng(77), 60), ed = editor(B.project), doc = B.doc, p = doc.items.find(i => i.kind === "part");
  const X = SG.index(doc, ed.project), gen = X.gen;
  ed.edit(() => { p.x += 1; }, {doc, items: [p]});
  assert.equal(SG.index(doc, ed.project), X); assert.equal(X.gen, gen, "a moved part leaves the netlist as it is");
  const t = doc.items.find(i => i.kind === "track");
  ed.edit(() => { t.net = "N5"; doc.items.push({id: "new-via", kind: "via", net: "N1", layer: "Multi", x: 3, y: 3, diameter: .6, drill: .3}); }, {doc, items: [t, doc.items.at(-1)]});
  assert.equal(SG.index(doc, ed.project), X); assert.equal(X.gen, gen, "objects that are no parts leave it as it is");
  // Pins that are not numbers keep the order they were written in, which is part of what a part contributes.
  const named = doc.items.filter(i => i.kind === "part")[2];
  ed.edit(() => { named.pinNets = {A: "N1", K: "N2"}; }, {doc, items: [named]});
  const g1 = SG.index(doc, ed.project).gen;
  ed.edit(() => { named.x += 2; }, {doc, items: [named]});
  assert.equal(SG.index(doc, ed.project).gen, g1);
  ed.edit(() => { named.pinNets = {K: "N2", A: "N1"}; }, {doc, items: [named]});
  assert.equal(SG.index(doc, ed.project).gen, g1 + 1, "the same nets on the same pins, written in another order");
  const gen2 = X.gen;
  ed.edit(() => { p.pinNets = {...p.pinNets, "1": p.pinNets["1"] === "N4" ? "N5" : "N4"}; }, {doc, items: [p]});
  assert.equal(SG.index(doc, ed.project), X); assert.equal(X.gen, gen2 + 1, "a pin's net is a change of it");
  assert.ok(X.pinsOf.get(p.pinNets["1"]).some(e => e.id === p.id));
  // Undo and Redo are read from the journal like any edit: the index is neither rebuilt nor compared whole.
  const before = X.gen;
  assert.ok(ed.go(-1)); assert.equal(SG.index(doc, ed.project), X); assert.equal(X.gen, before + 1); assert.equal(X.loose, false, "Undo is read from the journal");
  assert.ok(ed.go(1)); assert.equal(SG.index(doc, ed.project), X); assert.equal(X.gen, before + 2); assert.equal(X.loose, false);
  assert.deepEqual(netlist(X), netlist(SG.index(A.clone(ed.project).documents[0], A.clone(ed.project))));
  // Not recorded yet: the journal has no position, and the parts are compared as they are.
  const q = doc.items.filter(i => i.kind === "part")[1], net = q.pinNets["2"] === "N0" ? "N1" : "N0";
  q.pinNets = {...q.pinNets, "2": net}; J.touch(ed.project, {doc, items: [q]});
  assert.equal(J.documentVersions(doc, ed.project), null, "an edit that is not recorded yet");
  assert.equal(SG.index(doc, ed.project), X); assert.ok(X.pinsOf.get(net).some(e => e.id === q.id && e.pin === "2"));
  J.sync(ed.project);
  const again = SG.index(doc, ed.project), copy = A.clone(ed.project);
  assert.equal(again, X, "the index follows the journal again without being rebuilt");
  assert.deepEqual(netlist(again), netlist(SG.index(copy.documents[0], copy)));
  assert.equal(again.pinsOf.get(net).filter(e => e.id === q.id && e.pin === "2").length, 1, "the part stands under its net once");
  ed.edit(() => { q.pinNets = {...q.pinNets, "2": "N3"}; }, {doc, items: [q]});
  assert.deepEqual(netlist(SG.index(doc, ed.project)), netlist(SG.index(A.clone(ed.project).documents[0], A.clone(ed.project))));
}
// Design Insights walks the board in slices. An edit that lands between two slices of a walk the
// caller does not abandon leaves indexes of no one position: the next pass starts over.
async function editDuringWalk() {
  const B = board(rng(79), 400), ed = editor(B.project), doc = B.doc, defs = new Map(B.project.library.map(d => [d.id, d]));
  const e = I.engine(), opts = {prefs: false, checks: ["acuteAngle"]}, real = performance.now;
  const late = doc.items.filter(i => i.kind === "track").at(-1);
  let clock = 0, mid = 0;
  // A clock that moves a millisecond with every reading, so the walk yields every few objects.
  performance.now = () => ++clock;
  try {
    const it = e.update(ed.project, doc, defs, {store: J}, opts);
    let r = it.next();
    assert.equal(r.value?.phase, "snapshot");
    // The walk has not reached the last track yet: it is indexed as the edit leaves it.
    ed.edit(() => { late.net = "DURING"; late.points = late.points.map(q => [q[0] + 20, q[1]]); }, {doc, items: [late]});
    while (!r.done) { r = it.next(); mid++; }
    assert.ok(mid > 3, "the walk was in slices");
  } finally { performance.now = real; }
  ed.edit(() => { late.net = "AFTER"; late.points = late.points.map(q => [q[0] - 9, q[1] + 6]); }, {doc, items: [late]});
  const res = drain(e.update(ed.project, doc, defs, {store: J}, opts)), fresh = I.engine();
  assert.equal(res.mode + " " + res.why, "full journal", "the pass after an interrupted walk starts over");
  drain(fresh.update(ed.project, doc, defs, null, opts));
  assert.deepEqual(insightsState(e.indexes(doc.id)), insightsState(fresh.indexes(doc.id)));
  ed.edit(() => { late.net = "N1"; }, {doc, items: [late]});
  assert.equal(drain(e.update(ed.project, doc, defs, {store: J}, opts)).mode, "incremental", "and the one after reads the journal again");
}
// An edit of a part costs the query index that part: in every projection its rows are replaced and
// the nets it stood under or stands under are read again, and nothing else is.
async function partEdits() {
  const B = board(rng(80), 3000), ed = editor(B.project), doc = B.doc, defs = new Map(B.project.library.map(d => [d.id, d]));
  const DQ = WaffleDesignQuery, QI = WaffleDesignQueryIndex, parts = () => doc.items.filter(i => i.kind === "part");
  const ctx = DQ.context(ed.project, doc, {defs, store: J}), plans = {};
  for (const text of ["part", "pad", "object", "net", "track", "resistor"]) { const p = await DQ.prepare(text, ctx); assert.ok(p.ok, text); plans[text] = p.plan; }
  // The projection of each kind, brought up to date: the rows it changed (null: built whole).
  const changed = async text => { const index = await QI.documentIndex(ed.project, doc, ctx, plans[text], {project: ed.project, revision: J.recordedChanges(doc).seq, store: J}); assert.ok(!index.diagnostic, text); return index.changed; };
  const answers = async () => { for (const text of ["IsComponent", "pad where hasNet", "net", "resistor", "pad where pin.number = \"2\"", "part where value = \"1k\""]) {
    const got = await Q.runIndexed(ed.project, doc, text, {defs, store: J, revision: J.recordedChanges(doc).seq}), want = Q.run(ed.project, doc, text, {defs});
    assert.deepEqual(sorted(got.ids), sorted(want.ids), text); assert.deepEqual(sorted(got.subs.map(x => x.id)), sorted(want.subs.map(x => x.id)), text); } };
  for (const text of Object.keys(plans)) assert.equal(await changed(text), null, "the first projection of " + text + " reads the board");
  const p = parts()[7], fresh = B.make.part(), gone = parts()[20];
  const edits = [
    ["moved", () => ed.edit(() => { p.x += 3; p.y -= 2; }, {doc, items: [p]})],
    ["renamed", () => ed.edit(() => { p.ref = "R7001"; }, {doc, items: [p]})],
    ["given another definition", () => ed.edit(() => { p.def = p.def === "std-r" ? "holes" : "std-r"; delete p.footprintName; }, {doc, items: [p]})],
    ["given other pin nets", () => ed.edit(() => { p.pinNets = {"1": "ONLY-HERE", "2": "N2"}; }, {doc, items: [p]})],
    ["added", () => ed.edit(() => { doc.items.push(fresh); }, {doc, items: [fresh]})],
    ["removed", () => ed.edit(() => { doc.items.splice(doc.items.indexOf(gone), 1); }, {doc, items: [gone]})],
    ["restored by Undo", () => ed.go(-1)]];
  for (const [what, apply] of edits) {
    apply();
    for (const text of Object.keys(plans)) {
      const rows = await changed(text);
      assert.ok(rows, "a part " + what + ": the projection of " + text + " was built whole");
      // The part and its pads, or the nets it stood under and stands under; the projection of tracks has nothing to change.
      assert.ok(rows.size <= (text === "track" ? 0 : 8), "a part " + what + ": " + text + " changed " + rows.size + " rows");
    }
    await answers();
  }
  // What every projection depends on still rebuilds it: here the library.
  ed.edit(pr => { pr.library.find(d => d.id === "two-fp").footprint.pads[0].w = 1.1; }, {library: true});
  assert.equal(await changed("pad"), null, "a library edit rebuilds the projection");
  await answers();
}
// Design Insights keeps the order of the document's objects from pass to pass: an object added at
// the end, removed, put back by Undo or put in place of another costs that object. Only one placed
// elsewhere inside the list makes the order be read from the list again.
async function documentOrder() {
  const B = board(rng(81), 600), ed = editor(B.project), doc = B.doc, defs = new Map(B.project.library.map(d => [d.id, d]));
  const e = I.engine(), opts = {prefs: false, checks: ["acuteAngle", "viaInPad", "silk", "edgeCopper"]};
  const pass = what => { const r = drain(e.update(ed.project, doc, defs, {store: J}, opts)), want = I.analyze(ed.project, doc, defs, {checks: opts.checks}).insights.map(shown);
    assert.equal(r.insights.map(shown).join("\n"), want.join("\n"), what); return r; };
  const tracks = () => doc.items.filter(i => i.kind === "track");
  pass("open");
  // A bend among other tracks: the check sorts what it finds there, so the order is read once.
  const t = tracks()[5];
  ed.edit(() => { t.points[1] = [t.points[1][0] + .4, t.points[1][1] + .3]; }, {doc, items: [t]});
  assert.equal(pass("bend").mode, "incremental");
  const order = e.state(doc.id).order;
  assert.ok(order && order.n === doc.items.length, "the document's order is kept once a check asked for it");
  const kept = what => { assert.equal(e.state(doc.id).order, order, what + ": the order was read from the list again"); assert.equal(order.n, doc.items.length, what); };
  const added = {...B.make.track(), points: t.points.map(q => [q[0] + .2, q[1] + .2])}, gone = tracks()[9];
  ed.edit(() => { doc.items.push(added); }, {doc, items: [added]}); pass("added at the end"); kept("an object added at the end");
  ed.edit(() => { doc.items.splice(doc.items.indexOf(gone), 1); }, {doc, items: [gone]}); pass("removed"); kept("an object removed");
  assert.ok(ed.go(-1)); pass("undo"); kept("an object put back where it was");
  assert.ok(ed.go(1)); pass("redo"); kept("removed again");
  const old = tracks()[12], twin = JSON.parse(JSON.stringify(old)); twin.points = twin.points.map(q => [q[0] + .3, q[1]]);
  ed.edit(() => { doc.items[doc.items.indexOf(old)] = twin; }, {doc, items: [old, twin]}); pass("replaced"); kept("an object put in place of another");
  ed.edit(() => { added.id = "renamed-track"; added.width = .3; }, {doc, items: [added]}); pass("renamed"); kept("a renamed object");
  // A new object inside the list: where it stands is not known from the edit, and the order is read again.
  const inside = {...B.make.track(), points: t.points.map(q => [q[0] - .2, q[1] + .1])};
  ed.edit(() => { doc.items.splice(40, 0, inside); }, {doc, items: [inside]}); pass("put inside the list");
  const again = e.state(doc.id).order;
  assert.ok(again !== order, "an object placed inside the list");
  if (again) assert.equal(again.n, doc.items.length);
}
// A check that finds one key twice lists it once, whichever pass found it.
async function keyFoundTwice() {
  I.register({id: "testTwice", kind: "pcb", severity: "tip", title: "Twice", why: "test", scope: "area", reach: 1,
    run: (ctx, scope) => ctx.itemsIn(scope?.boxes || null).filter(i => i.kind === "track" && i.points?.length > 1 && i.width > .25)
      .flatMap(i => [i.points[0], i.points[0]].map(at => ({objects: [i.id], at: at.slice(), net: i.net || null, message: "wide " + i.id, sig: "wide"})))});
  const B = board(rng(82), 200), ed = editor(B.project), doc = B.doc, defs = new Map(B.project.library.map(d => [d.id, d])), ops = operations(B), r = rng(83);
  const e = I.engine(), checks = ["testTwice", "acuteAngle", "viaInPad"];
  for (let step = 0; step <= 60; step++) {
    if (step) { let kind, guard = 0; do kind = pick(r, ops); while (!kind[1](ed, r) && ++guard < 30); }
    const res = drain(e.update(ed.project, doc, defs, {store: J}, {prefs: false, checks})), want = I.analyze(ed.project, doc, defs, {checks}).insights;
    assert.equal(res.insights.map(shown).join("\n"), want.map(shown).join("\n"), "step " + step + " (" + res.mode + ")");
    assert.equal(new Set(res.insights.map(x => x.key)).size, res.insights.length, "one finding per key");
  }
  assert.ok(e.list(doc.id).some(x => x.check === "testTwice"), "the check found something");
}
// The edited objects are read from the journal once, whichever reader comes first.
async function oneReading() {
  const B = board(rng(78), 300), ed = editor(B.project), doc = B.doc, defs = new Map(B.project.library.map(d => [d.id, d]));
  const ins = I.engine(), fix = F.extras(), opts = {prefs: false, checks: ["acuteAngle"]}, seq = () => J.recordedChanges(doc).seq;
  const all = async () => { drain(ins.update(ed.project, doc, defs, {store: J}, opts)); fix.update(doc, defs, {store: J, project: ed.project}); await Q.runIndexed(ed.project, doc, "net", {defs, store: J, revision: seq()}); SG.index(doc, ed.project); };
  await all();
  for (const kind of ["part", "via", "track"]) {
    const o = doc.items.find(i => i.kind === kind);
    ed.edit(() => { if (o.points) o.points = o.points.map(q => [q[0] + .1, q[1]]); else o.x += .1; }, {doc, items: [o]});
    const before = E.stats(); await all(); const after = E.stats();
    assert.equal(after.parses - before.parses, 1, "a moved " + kind + " is read from the journal once for the four readers");
    assert.equal(after.summaries - before.summaries, 1, "a moved " + kind + " makes one summary: readers with the same definitions, and the one that reads no boxes, share it");
  }
}

require("../support/async-suite.cjs")(async () => {
  const pcb = I.checks("pcb");
  const steps = quick ? 40 : 120, light = pcb.filter(c => !c.heavy).map(c => c.id), every = pcb.map(c => c.id);
  await test("small board: every reader equals a fresh one after each random edit", async () => {
    for (const seed of quick ? [1] : [1, 2, 3]) { const t = await run("small board", 140, {seed, steps, checks: every}); assert.ok(t.insights.incremental > steps / 3 && t.extras.incremental > steps / 2, "most edits are read from the journal"); }
  });
  await test("board of thousands: every reader equals a fresh one after each random edit", async () => {
    const t = await run("large board", quick ? 1500 : 3000, {seed: 9, steps: quick ? 20 : 50, checks: light});
    assert.ok(t.insights.incremental > 5 && t.extras.incremental > 10, "most edits are read from the journal");
  });
  await test("nets that only one object carries come and go with it", async () => {
    await run("nets of their own", 140, {seed: 21, checks: light, script: comeAndGo});
  });
  await test("a part that carries a pair to a next stage concerns the stage's nets", async () => {
    for (const seed of [31, 32]) await run("series stage", 140, {seed, checks: every, script: seriesStage});
  });
  await test("signals: a move is no change, and an unrecorded edit is taken up", signalCases);
  await test("an edit that lands while Design Insights walks the board", editDuringWalk);
  await test("an edit of a part costs the query index that part", partEdits);
  await test("the edited objects are read once for every reader", oneReading);
  await test("Design Insights keeps the document's order across edits", documentOrder);
  await test("a key found twice is listed once", keyFoundTwice);
  console.log(passed + " change summary reader tests passed");
});
