"use strict";
// Pour clearance verification (app/packages/drc/drc-pours.js): poured copper against
// the Clearance rules. A polygon poured with its own clearance below the rule is reported (both the
// polygon setting and every place its fill comes too close); stale fill that an edit left under other
// copper is reported; a pour that keeps the rule is clean; fab outputs verify before they are made.
// Run: scripts/test-jsc.sh drc-pours   (or node tests/checks/drc-pours.cjs)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "net-ties", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "design-query-record", "rules", "project-rules", "viastack", "polygon-pour", "zip", "vectorize", "pcb-text-rich", "pcb-text", "designator-place", "fab-outputs", "diagnostics", "drc-pours", "drc-online", "drc"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, P = WaffleDRCPours, PP = WafflePolygonPour, R = WaffleRules;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const rules = gap => ({...R.defaults(), defaults: {...R.defaults().defaults, clearance: gap}});
function board(own) {
  const d = A.sheet("pcb", "Board");
  d.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  d.items = [
    {...PP.make([[2, 2], [28, 2], [28, 18], [2, 18]], {net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: false, ...(own != null ? {clearance: own} : {})}), id: "pour"},
    {id: "sig", kind: "track", net: "SIG", layer: "Top", width: .25, points: [[8, 10], [22, 10]]}];
  return d;
}
const pour = (d, gap) => { d.rules = rules(gap); const r = PP.repourAll(d, new Map(), {reuse: false}); d.pcbDrawing = {...(d.pcbDrawing || {}), pours: r.regions}; return d; };

test("a pour that keeps the rule is clean", () => {
  const d = pour(board(), .2);
  assert.ok(d.pcbDrawing.pours.length > 0, "the polygon poured");
  const r = P.verify(d, new Map(), rules(.2));
  assert.deepEqual(r.violations, [], JSON.stringify(r.violations.map(v => v.title + " " + v.actual)));
  assert.ok(r.checked > 0);
});

test("a polygon poured with its own clearance below the rule is reported, setting and copper", () => {
  const d = pour(board(.1), .2);
  const r = P.verify(d, new Map(), rules(.2));
  const own = r.violations.find(v => v.what === "Polygon clearance"), near = r.violations.filter(v => v.what === "Pour clearance");
  assert.ok(own && own.actual === .1 && own.required === .2, "the polygon's clearance 0.1 mm is below the 0.2 mm rule");
  assert.ok(near.length >= 1 && near.every(v => v.otherId === "sig" && v.id === "pour"), "its fill comes too close to the SIG track");
  assert.ok(Math.abs(near[0].actual - .1) < .02, "about 0.1 mm: " + near[0].actual);
  assert.equal(near[0].type, "pourClearance");
});

test("a pour on a board from an Altium file may miss its clearance by 50 nm", () => {
  const seen = (from, short) => { const d = pour({...board(.2 - short), ...from}, .1); return P.verify(d, new Map(), rules(.2)).violations.map(v => v.what); };
  const altium = {sourceArcVersion: 1};
  assert.ok(["Polygon clearance", "Pour clearance"].every(what => seen({}, 25e-6).includes(what)), "another board");
  for (const short of [13e-6, 25e-6]) assert.deepEqual(seen(altium, short), []);
  for (const what of ["Polygon clearance", "Pour clearance"]) assert.ok(seen(altium, 2e-3).includes(what), what);
  const d = pour(board(), .2);
  Object.assign(d, altium); d.items.push({id: "over", kind: "track", net: "OTHER", layer: "Top", width: .25, points: [[8, 5], [22, 5]]});
  assert.ok(P.verify(d, new Map(), rules(.2)).violations.some(v => v.otherId === "over" && v.actual === 0), "copper the pour covers");
});

test("a pour around an arc track is clean, outside and inside the bend", () => {
  for (const r of [1.5, 4, 7.3]) for (const outside of [true, false]) {
    const arc = {kind: "arc", c: [15, 10], r, start: 20, end: 160, ccw: true}, d = board();
    d.items[1] = {id: "sig", kind: "track", net: "SIG", layer: "Top", width: .25, arc, points: A.arcProjection(arc)};
    // The pour lies on one side of the arc's middle only.
    const y = Math.sign(d.items[1].points[d.items[1].points.length >> 1][1] - 10), near = 10 + y * r, far = outside ? 10 + y * 9 : 10;
    d.items[0].points = [[14, near], [16, near], [16, far], [14, far]];
    pour(d, .2);
    assert.ok(d.pcbDrawing.pours.length > 0, "the polygon poured");
    assert.deepEqual(P.verify(d, new Map(), rules(.2)).violations, [], "radius " + r);
    assert.ok(P.verify(d, new Map(), rules(.21)).violations.some(v => v.what === "Pour clearance" && v.otherId === "sig"), "the pour comes up to the arc");
    const all = R.drc(d, new Map(), rules(.2), {types: ["clearance"], limit: Infinity}).violations;
    assert.deepEqual(all.filter(v => [v.id, v.otherId].includes("pour")), [], "radius " + r);
  }
});

test("a refill beside one pad of a part measures the pads near it, not the part's others", () => {
  const D = WaffleDRCOnline, pads = Array.from({length: 23}, (_, k) => ({number: String(k + 1), x: k, y: 0, w: .3, h: .3, shape: "rect", layer: "Top"}));
  const defs = new Map([["j", {id: "j", name: "j", pins: [], footprint: {pads, shapes: []}}]]), doc = board(.2), session = P.session(), book = R.migrate(rules(.2));
  doc.items.push({id: "j1", kind: "part", def: "j", ref: "J1", x: 3, y: 8, angle: 0, layer: "Top", pinNets: Object.fromEntries(pads.map(p => [p.number, "SIG"]))}, {id: "v", kind: "via", net: "SIG", layer: "Multi", x: 24.5, y: 8.7, diameter: .6, drill: .3});
  const fill = () => { doc.rules = rules(.2); doc.pcbDrawing = {...doc.pcbDrawing, pours: PP.repourAll(doc, defs, {reuse: false}).regions}; };
  // (an arc's own clearance, on a board without one: how far a session looks around a change, and no finding here)
  book.list.find(r => r.type === "clearance").objects = {"poly-arc": .6};
  let seq = 0;
  const check = ids => {
    const boxes = new Map(doc.items.map(i => [i.id, D.extent(i, doc, defs)]));
    const it = session.steps(doc, defs, book, {key: "board", seq: seq++, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))}, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(doc), boxes)});
    let step = it.next(); while (!step.done) step = it.next();
    assert.deepEqual(step.value.violations, P.verify(doc, defs, book).violations);
    return step.value;
  };
  fill(); check([]); check([]);
  doc.items = doc.items.map(i => i.id === "v" ? {...i, y: 8.8} : i); fill();
  const r = check(["v"]);
  assert.equal(r.mode, "incremental");
  assert.ok(r.objects > 1 && r.objects < 8, "objects measured: " + r.objects);
});

test("after a refill an object is asked for once, however many of the changed boxes it is near", () => {
  const D = WaffleDRCOnline, defs = new Map(), doc = board(.2), book = R.migrate(rules(.2)), session = P.session(), vias = 40;
  for (let k = 0; k < vias; k++) doc.items.push({id: "v" + k, kind: "via", net: "SIG", layer: "Multi", x: 6 + k % 10 * 1.6, y: 4 + Math.floor(k / 10) * 1.6, diameter: .6, drill: .3});
  const fill = own => { doc.items = doc.items.map(i => i.id === "pour" ? {...i, clearance: own} : i); return pour(doc, .2).pcbDrawing.pours; };
  const tight = fill(.1), wide = fill(.2);
  let seq = 0, asked = 0, near = 0;
  const check = pours => {
    doc.pcbDrawing = {...doc.pcbDrawing, pours};
    const order = WaffleSpatial.boardOrder(doc), objects = WaffleSpatial.boardObjects({...order, get: id => { asked++; return order.get(id); }}, new Map(doc.items.map(i => [i.id, D.extent(i, doc, defs)])));
    asked = near = 0;
    const it = session.steps(doc, defs, book, {key: "board", seq: seq++, changes: {ids: new Set(), items: new Map()}, board: {...objects, near: b => { const l = objects.near(b); near += l.length; return l; }}});
    let step = it.next(); while (!step.done) step = it.next();
    return step.value;
  };
  check(wide); check(wide); assert.equal(check(tight).mode, "incremental");
  assert.ok(near > 3 * vias && asked < near, "asked for " + asked + " times, near the changed boxes " + near + " times");
});

test("a refill's new copper is compared with every object near it, wherever its box is known from", () => {
  // The pour comes closer to a via that has no finding yet: one never edited, or moved by an edit before the refill.
  // The session asks the board's objects it is given (some without a box) or its own, or one source after the other.
  const D = WaffleDRCOnline, defs = new Map(), far = [29.2, 1], here = [15, 14];
  for (const moved of [false, true]) for (const [sources, boxed] of [["given", true], ["given", false], ["given", "until the move"], ["own"], ["given own", true], ["own given", true]]) {
    const what = sources + (boxed === true ? "" : ", box: " + boxed) + (moved ? ", after a move" : ""), via = {id: "v", kind: "via", net: "SIG", layer: "Multi", x: here[0], y: here[1], diameter: .6, drill: .3};
    const doc = board(.2), at = (own, x) => { doc.items = doc.items.map(i => i.id === "pour" ? {...i, clearance: own} : i.id === "v" ? {...i, x: x[0], y: x[1]} : i); return pour(doc, .2).pcbDrawing.pours; };
    doc.items.push(via);
    const tight = at(.1, here), wide = at(.2, here), polygon = doc.items.find(i => i.id === "pour"), session = P.session(), book = R.migrate(rules(.2));
    const place = x => { doc.items = doc.items.map(i => i.id === "v" ? {...i, x: x[0], y: x[1]} : i); };
    if (moved) place(far);
    let seq = 0;
    const check = (source, ids) => {
      const boxes = new Map(doc.items.map(i => [i.id, i.id !== "v" ? D.extent(i, doc, defs) : (boxed === "until the move" ? !moved || seq < 2 : boxed) && [i.x - .3, i.y - .3, i.x + .3, i.y + .3] || null]));
      const it = session.steps(doc, defs, book, {key: "board", seq, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))},
        ...(source === "given" && {board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(doc), boxes)})});
      let step = it.next(); while (!step.done) step = it.next();
      seq++;
      assert.deepEqual(step.value.violations, P.verify(doc, defs, book).violations, what);
      return step.value;
    };
    const [first, last = first] = sources.split(" ");
    doc.pcbDrawing = {...doc.pcbDrawing, pours: wide};
    check(first, []); check(first, []);
    if (moved) { place(here); assert.equal(check(first, ["v"]).mode, "incremental", what); }
    doc.pcbDrawing = {...doc.pcbDrawing, pours: tight};
    assert.equal(doc.items.find(i => i.id === "pour"), polygon);
    const r = check(last, []);
    assert.equal(r.mode, first === last ? "incremental" : "full", what);
    assert.ok(r.violations.some(v => v.otherId === "v"), what + ": the via's finding");
    // An object that leaves has no box among the session's own.
    doc.items = doc.items.filter(i => i.id !== "v");
    assert.equal(check(last, ["v"]).mode, "incremental", what);
    assert.equal(session.size().items, last === "own" ? 1 : 0, what);
  }
});

test("copper that comes within the rule of an object it does not reach is found", () => {
  // The poured copper's edge moves by 0.1 mm toward a via, which stays outside the box of what changed.
  const D = WaffleDRCOnline, defs = new Map(), doc = board(.2), book = R.migrate(rules(.2)), item = doc.items.find(i => i.id === "pour"), session = P.session();
  const edge = x => PP.repourAll({...doc, items: [{...PP.make([[2, 2], [x, 2], [x, 12], [2, 12]], {net: item.net, layer: item.layer, clearance: .2, removeDeadCopper: false}), id: "pour"}]}, defs, {reuse: false}).regions;
  doc.items = [item, {id: "v", kind: "via", net: "SIG", layer: "Multi", x: 10.55, y: 7, diameter: .6, drill: .3}];
  let seq = 0;
  const check = pours => {
    doc.pcbDrawing = {...doc.pcbDrawing, pours};
    const it = session.steps(doc, defs, book, {key: "board", seq: seq++, changes: {ids: new Set(), items: new Map()}, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(doc), new Map(doc.items.map(i => [i.id, D.extent(i, doc, defs)])))});
    let step = it.next(); while (!step.done) step = it.next();
    assert.deepEqual(step.value.violations, P.verify(doc, defs, book).violations);
    return step.value;
  };
  const away = edge(10), close = edge(10.1);
  assert.ok(away.length && close.length);
  check(away); assert.equal(check(away).violations.length, 0);
  for (const {boxes} of WafflePCBPours.copperChange(away, close).changes) for (const b of boxes) assert.ok(b[2] < 10.25, "the change is short of the via: " + b);
  const r = check(close);
  assert.deepEqual([r.mode, r.violations.map(v => v.otherId)], ["incremental", ["v"]]);
});

test("only rule scopes read by pour clearance invalidate its incremental index", () => {
  const scope = WaffleDesignQueryRecord.selector("componentclass", "All Components");
  for (const [type, expected] of [["matchedLengths", "incremental"], ["clearance", "full"]]) {
    const doc = pour(board(.1), .2), defs = new Map(), book = R.migrate(rules(.2));
    book.list.push({id:"class-scope",name:"Components",type,enabled:true,priority:1,scope,
      ...(type === "clearance" ? {scope2:WaffleDesignQueryRecord.selector("all"),gap:.5} : {tolerance:.5})});
    const track = doc.items.find(item => item.id === "sig"), session = P.session();
    for (let seq = 0; seq < 3; seq++) {
      track.width += .02;
      const changes = {ids:new Set([track.id]),items:new Map([[track.id,track]])};
      const it = session.steps(doc,defs,book,{key:"same board",seq,changes});
      let step = it.next();
      while (!step.done) step = it.next();
      if (seq === 2) assert.equal(step.value.mode, expected, type);
      assert.deepEqual(step.value.violations,P.verify(doc,defs,book).violations);
    }
  }
});

test("batch tallies regular and poured copper under the same rule and cap", () => {
  const d = pour(board(.1), .2), D = WaffleDRC, defs = new Map(), book = rules(.2);
  d.items.push({id: "late", kind: "via", net: "SIG", layer: "Multi", x: 15, y: 5, diameter: .6, drill: .3},
    {id: "sig2", kind: "track", net: "OTHER", layer: "Top", width: .25, points: [[8, 10.3], [22, 10.3]]});
  const types = ["clearance"], base = WaffleRules.drc(d, defs, book, {types}), pours = P.verify(d, defs, book, {types}).violations;
  assert.ok(base.violations.length && pours.length > 1);
  let reported;
  const recording = WaffleDiagnostics.startPerformance();
  let full;
  try {
    full = D.batch(d, defs, book, {types, onPours: v => reported = v});
    const rows = WaffleDiagnostics.performanceSnapshot().rows;
    assert.equal(rows.length,1,"manual DRC records the combined clearance check once");
    assert.equal(rows[0].component,"drc");
    assert.equal(rows[0].operation,"check");
    assert.equal(rows[0].counts.completed,1);
  } finally { recording.stop(); }
  assert.deepEqual(full.violations, [...base.violations, ...pours]);
  assert.deepEqual(reported, pours);
  assert.equal(full.total, base.total + pours.length);
  assert.equal(full.rules[0].count, full.total);

  const capped = D.batch(d, defs, book, {types, limit: 1, onPours: v => reported = v});
  assert.equal(capped.total, full.total);
  assert.equal(capped.rules[0].count, full.total);
  assert.deepEqual(capped.violations, base.violations.slice(0, 1));
  assert.deepEqual(reported, []);
});

test("stale fill under other copper is reported", () => {
  const d = pour(board(), .2);
  d.items.push({id: "late", kind: "via", net: "SIG", layer: "Multi", x: 15, y: 5, diameter: .6, drill: .3}); // after the pour, without a repour
  const r = P.verify(d, new Map(), rules(.2));
  const v = r.violations.find(x => x.otherId === "late");
  assert.ok(v, "the via sits in the poured copper"); assert.equal(v.actual, 0);
});

test("a pour keeps the DRC's gap to an unplated land of another net, and clear of its own net's", () => {
  // The land keeps its pad's net (connectivity.js, rules.js extract): the pour clears it by the rule for that net.
  const set = R.create(), scope = WaffleDesignQueryRecord.selector;
  set.list.unshift({id: "mh-gap", type: "clearance", name: "MH", comment: "", enabled: true, priority: 1, scope: scope("net", "MH"), scope2: scope("all"), gap: .6});
  R.validate(set);
  const mh = net => ({id: "mh", kind: "pad", number: "1", net, x: 15, y: 15, w: 4, h: 4, shape: "round", layer: "Multi", drill: 2, plated: false});
  const make = net => { const d = board(); d.items.push(mh(net)); d.rules = set; d.pcbDrawing = {pours: PP.repourAll(d, new Map(), {reuse: false}).regions}; return d; };
  let d = make("MH");
  assert.deepEqual(P.verify(d, new Map(), set).violations.map(v => v.otherId + " " + v.actual), [], "0.6 mm from the MH land");
  assert.ok(R.kit.extract(d, new Map(), {copperOnly: true}).copper.some(f => f.id === "mh" && f.net === "MH"), "the land is checked");
  d = make("GND");
  assert.deepEqual(P.verify(d, new Map(), set).violations, []);
  require(require("../support/app-source-paths.cjs").appFile("connectivity.js"));
  const C = WaffleConnectivity.inspect(d, new Map());
  assert.deepEqual([C.shorts.length, C.airwires.length], [0, 0], "the pour keeps clear of its own net's land, which the ratsnest does not ask for");
});

test("pour extraction matches full DRC for persisted footprint nets, ties, and stack order", () => {
  const d = pour(board(), .2), tie = WaffleParts.catalogue.find(def => def.id === "std-nettie-2");
  const land = {x:0, y:0, w:.9, h:.9, shape:"round", layer:"Multi", drill:.25};
  const footprint = {id:"footprint-definition", footprint:{pads:[
    {...land, number:"1", net:"Footprint net"}, {...land, number:"2", x:1.2, net:"Overridden net"}, {...land, number:"3", x:2.4},
  ], shapes:[{kind:"path", layer:"Silk", width:.15, points:[[0,-1],[2.4,-1]]},
    {kind:"path", layer:"Inner 2", width:.15, points:[[0,1],[2.4,1]]}]}};
  const stack = {kind:"via", layer:"Multi", fromLayer:"Top", toLayer:"Bottom", diameter:.6, drill:.3,
    stackMode:"tmb", padStack:{Top:{diameter:.6}, Mid:{diameter:.55}, Bottom:{diameter:.6}}};
  d.items.push(
    {...land, kind:"pad", id:"unassigned-stacked-pad", stackMode:"tmb", padStack:{Mid:{w:.7}}},
    {...stack, id:"assigned-via", net:"Via net", x:7, y:5}, {...stack, id:"unassigned-via", x:7, y:7},
    {id:"unassigned-track", kind:"track", layer:"Top", width:.2, points:[[3,4],[6,4],[6.3,4.3]]},
    {id:"silk", kind:"graphic", layer:"Silk", width:.14, points:[[4,2],[6,2]]},
    {id:"fill", kind:"graphic", net:"Fill net", layer:"Top", fill:true, points:[[3,7],[4,7],[4,8],[3,8]]},
    {id:"footprint", kind:"part", def:footprint.id, ref:"U1", x:10, y:8, angle:90, pinNets:{2:"",3:"Initial pin net"}},
    {id:"tie", kind:"part", def:tie.id, ref:"NT1", x:18, y:8, pinNets:{1:"Tie net A",2:"Tie net B"}});
  const stored = JSON.parse(JSON.stringify({d, library:[footprint,tie]}));
  const doc = stored.d, defs = new Map(stored.library.map(def => [def.id,def]));
  function candidates() {
    let actual;
    for (const planeHoles of [false,true]) {
      const full = R.kit.extract(doc, defs, {planeHoles});
      actual = R.kit.extract(doc, defs, {planeHoles, copperOnly:true});
      assert.deepEqual(actual.copper, full.copper.filter(f => f.ck !== "text"), "ordered pour candidates match full extraction");
      assert.deepEqual(actual.holes, full.holes);
      assert.equal(actual.objects, full.objects);
      assert.equal(actual.copper.some(f => f.planeHole), planeHoles);
      for (const name of ["tracks","vias","pads","testpoints","silk"]) assert.equal(actual[name].length, 0);
    }
    return actual.copper;
  }
  const spans = features => features.filter(f => f.id === "assigned-via").map(f => f.span);
  const before = candidates();
  assert.deepEqual(spans(before), [[0,0],[1,1],[2,2],[127,127]], "a via's lands are on the board's layers, one of a footprint's alone included, with a pad first");
  assert.ok(before.some(f => f.net === "Footprint net") && before.some(f => f.net === "Initial pin net"));
  assert.ok(!before.some(f => f.net === "Overridden net"));
  assert.ok(before.some(f => f.id === "tie" && f.kind === "track" && f.net === "Tie net A"));
  assert.ok(P.verify(doc, defs).violations.some(v => v.otherId === "footprint"));

  doc.items.unshift(doc.items.splice(doc.items.findIndex(i => i.id === "unassigned-via"), 1)[0]);
  doc.items.find(i => i.id === "unassigned-track").net = "Edited track net";
  doc.items.find(i => i.id === "footprint").pinNets[3] = "Edited pin net";
  const after = candidates();
  assert.deepEqual(spans(after), [[0,0],[1,1],[2,2],[127,127]], "and with a via first");
  assert.ok(after.some(f => f.net === "Edited pin net") && !after.some(f => f.net === "Initial pin net"));
  assert.ok(P.verify(doc, defs).violations.some(v => v.otherId === "unassigned-track"), "newly assigned copper is checked");
});

test("outputs verify poured copper before they are made", () => {
  const d = pour(board(.1), .2), project = {format: "atrium", version: 1, formatVersion: "1.4", name: "P", library: [], documents: [d]};
  d.rules = rules(.2);
  const model = WaffleFabOutputs.analyse(project, d);
  assert.ok(model.pourClearance?.length >= 1, "the model carries the violations");
  assert.ok([...model.notes.keys()].some(m => /Poured copper breaks the board's design rules/.test(m)), "the outputs warn");
});

function observePourWork(d, rules, options = {}) {
  const source = WafflePCBPours;
  const counts = {extract:0,contours:0,grids:0}, geometry = WaffleGeometry;
  globalThis.WaffleGeometry = {...geometry,boxGrid(...args){if(new Error().stack.includes("edgeTable"))counts.grids++;return geometry.boxGrid(...args);}};
  globalThis.WaffleRules = {...R,kit:{...R.kit,extract(...args){
    counts.extract++;return R.kit.extract(...args);
  }}};
  globalThis.WafflePCBPours = {...source,contours(...args){
    counts.contours++;return source.contours(...args);
  }};
  try {
    const it = P.steps(d, new Map(), rules, options), checked = [];
    let result;
    while (!(result = it.next()).done) {
      if (result.value.region && !result.value.part) checked.push(result.value.region);
    }
    return {counts,checked,result:result.value};
  } finally {globalThis.WafflePCBPours=source;globalThis.WaffleRules=R;globalThis.WaffleGeometry=geometry;}
}

test("the check counts the copper regions it can read, and none while a rule query is loading", () => {
  const d = pour(board(.1), 0), r = d.pcbDrawing.pours[0];
  const other = {...r,polygon:"other"}, invalid = {...r,data:"!"}, nonCopper = {...r,layer:"Silk"};
  const options = {regions:[r,other,invalid,nonCopper,{...r,count:0}]};
  const q = observePourWork(d, rules(0), options);
  assert.deepEqual(q.checked,[r,other,invalid,nonCopper]);
  assert.equal(q.result.checked,2);
  assert.deepEqual(q.result.violations,[]);
  // (a scope whose compiler is not loaded: WaffleRules.compiled().waiting)
  const waiting = type => ({...R.compiled(d,{rules:rules(0)}),waiting:new Set([type])});
  const pending = observePourWork(d, rules(0), {...options,compiled:waiting("clearance")});
  assert.deepEqual({...pending.result,ms:0},{violations:[],checked:0,ms:0,pending:true});   // (ms: the clock's)
  assert.deepEqual(pending.counts,{extract:0,contours:0,grids:0});
  assert.equal(observePourWork(d, rules(0), {...options,compiled:waiting("width")}).result.checked,2,"a rule it does not read holds nothing up");
});

test("with a zero clearance rule copper that touches a pour is a short alone", () => {
  require(require("../support/app-source-paths.cjs").appFile("connectivity.js"));
  const d = pour(board(), 0), defs = new Map();
  d.items.push({id:"crossing",kind:"track",net:"OTHER",layer:"Top",width:.2,points:[[15,8],[15,8.5]]});
  const conn = WaffleConnectivity.inspect(d,defs);
  assert.equal(conn.shorts.length,0,"no other object touches the track");
  let onPours;
  const book=R.create();
  book.list.find(r=>r.type==="clearance").gap=0;
  d.rules=book;
  const batch=WaffleDRC.batch(d,defs,book,{types:["clearance","short"],connections:()=>conn,onPours:v=>{onPours=v;}});
  assert.deepEqual(onPours.map(v=>[v.type,v.id,v.otherId,v.subject.nets,v.layer]),[["short","pour","crossing",["GND","OTHER"],"Top"]]);
  assert.deepEqual(batch.violations,onPours);
  assert.equal(batch.rules.find(r=>r.type==="short").count,1);
  assert.deepEqual(WaffleDRC.batch(d,defs,book,{types:["clearance"],connections:()=>conn}).violations,[],"Short-Circuit not selected");
  book.list.find(r=>r.type==="short").allowed=true;
  assert.deepEqual(WaffleDRC.batch(d,defs,book,{types:["short"],connections:()=>conn}).violations,[],"the rule allows the short");
});

test("positive object cells and scoped polygon rules still use the normal clearance path", () => {
  const template=R.create(), clear=template.list.find(r=>r.type==="clearance");
  const defaultRule={...clear,gap:0,priority:9};
  const symbolic=WaffleDesignQueryRecord.selector;
  const cases=[
    [{...defaultRule,objects:{"track-poly":.2}}],
    [{...defaultRule,id:"pour-selective",name:"Ground pour",priority:1,
      scope:symbolic("net","GND"),scope2:symbolic("all"),gap:.2},defaultRule]
  ];
  for(const list of cases){
    const set={...template,list};
    const d=pour(board(.1),0);
    const q=observePourWork(d,set);
    assert.equal(q.counts.extract,1);
    assert.ok(q.counts.grids>0);
    assert.ok(q.result.violations.some(v=>v.what==="Polygon clearance" && v.required===.2));
    assert.ok(q.result.violations.some(v=>v.what==="Pour clearance" && v.otherId==="sig" && v.required===.2));
  }
});

test("an internal plane checks its barrel clearance beyond a zero or smaller global gap", () => {
  const d = board(.6), plane = d.items[0];
  plane.layer = "Inner 1";
  plane.powerPlane = {sourceLayer:"PLANE1"};
  const via = (id, x) => ({id, x, y:7, kind:"via", net:"SIG", layer:"Multi", diameter:.6, drill:.4});
  d.items = [plane, via("contact",20), via("near-edge",28.55), via("clear-edge",28.95)];
  const region = WafflePCBPours.region([plane.points], plane.layer, plane.net, {polygon:plane.id});
  for (const global of [0,.1]) {
    const book = rules(global);
    const result = P.verify(d, new Map(), book, {regions:[region]});
    const hits = new Map(result.violations.filter(row=>row.type===P.TYPE).map(row=>[row.otherId,row]));
    assert.deepEqual(result.violations.filter(row=>row.type!==P.TYPE).map(row=>[row.type,row.otherId]),[["short","contact"]],"the barrel in the plane's copper is a short");
    assert.equal(result.checked,1);
    assert.deepEqual([...hits.keys()].sort(),["contact","near-edge"],
      "local plane clearance must include a barrel beyond the global reach");
    assert.equal(hits.get("contact").actual,0);
    assert.ok(Math.abs(hits.get("near-edge").actual-.35)<1e-8);
    for (const row of hits.values()) {
      assert.equal(row.what,"Plane clearance");
      assert.equal(row.required,.6);
    }
    // The online session gives what the batch gives: the plane's clearance is in its search distance too.
    d.pcbDrawing = {pours:[region]};
    const session = P.session(), defs = new Map();
    const check = o => { const it = session.steps(d, defs, book, o); let step = it.next(); while (!step.done) step = it.next(); return step.value; };
    const first = check({key:"plane", seq:1});
    assert.deepEqual(first.violations, result.violations, "the online pour session reports the same plane clearance findings");
    // A board that is opened and only looked at holds no copper index: the first run keeps its journal
    // position alone, the next one builds the index, and the runs after that are incremental.
    assert.equal(first.mode, "full");
    assert.equal(session.size(), null, "the first run keeps no copper objects");
    assert.equal(session.since(), 1, "the first run keeps its journal position");
    const second = check({key:"plane", seq:2, changes:{ids:new Set(), items:new Map()}});
    assert.equal(second.mode, "full", "the run after the first builds the index");
    assert.ok(session.size().items > 0);
    const third = check({key:"plane", seq:3, changes:{ids:new Set(), items:new Map()}});
    assert.equal(third.mode, "incremental");
    // Repour All records the copper it made on the polygon (copperBasis): no input of the check, so the next
    // run stays incremental.
    plane.copperBasis = {inputs:"refill " + global, contours:"copper " + global};
    const fourth = check({key:"plane", seq:4, changes:{ids:new Set([plane.id]), items:new Map([[plane.id, plane]])}});
    assert.equal(fourth.mode, "incremental", "a polygon's copper record leaves the session incremental: " + fourth.why);
    delete plane.copperBasis;
    for (const run of [second, third, fourth]) assert.deepEqual(run.violations, result.violations);
  }
  delete plane.powerPlane;
  const book = R.create(), clearance = book.list.find(rule=>rule.type==="clearance");
  clearance.gap = 0;
  clearance.objects = {"poly-hole":.6};
  const result = P.verify(d, new Map(), book, {regions:[region],types:["clearance"]});
  assert.deepEqual(result.violations.map(row=>[row.otherId,row.what]).sort(),
    [["contact","Hole clearance"],["near-edge","Hole clearance"]]);
});

test("a query of a region's edges gives each edge near a box once, by columns", () => {
  const ring = Float64Array.from([0, 0, 10, 0, 10, 10, 0, 10]), grid = P.edgeGrid([ring, Float64Array.from([4, 4, 6, 4, 6, 6, 4, 6])], 1), seen = [];
  grid.query([-1, -1, 11, 11], (r, i) => { seen.push(r + ":" + i); });
  assert.deepEqual(seen, ["0:0", "0:3", "0:2", "1:0", "1:3", "1:2", "1:1", "0:1"]);
  grid.query([3, 3, 4.5, 4.5], (r, i) => { seen.push(r + ":" + i); });
  assert.deepEqual(seen.slice(8), ["1:0", "1:3"]);
  const many = Float64Array.from(Array.from({length: 700}, (_, k) => [k < 350 ? k * .02 : 7 - (k - 350) * .02, k < 350 ? 0 : 5]).flat()), all = [];
  P.edgeGrid([many], 1).query([-1, -1, 8, 6], (r, i) => { all.push(i); });
  assert.deepEqual(all.sort((a, b) => a - b), Array.from({length: 700}, (_, k) => k), "however many there are");
});

test("invalid matrix entries and measured zero scopes stay on the existing pair path", () => {
  const d=pour(board(),0), book=rules(0), defs=new Map();
  delete d.items[0].clearance;
  const original=R.compiled(d,{rules:book,defs});
  const zero=original.byType.clearance[0];
  const withRule=(rule,match)=>({...original,byType:{...original.byType,clearance:[rule]},clearanceRule(a,b){return match(a,b);}});
  for(const bad of [NaN,undefined]){
    const invalid={...zero,objects:{"track-poly":bad}};
    const broken=observePourWork(d,book,{compiled:withRule(invalid,()=>invalid)});
    assert.equal(broken.counts.extract,1,"invalid matrix does not qualify for the shortcut");
    assert.ok(broken.result.violations.some(v=>v.otherId==="sig" && Object.is(v.required,bad)));
  }
  const {appFile}=require("../support/app-source-paths.cjs");
  for (const name of ["query-fields","design-query-parser","design-query-geometry","design-query-context",
    "design-query-index","design-query"]) require(appFile(name+".js"));
  const set=R.create(), measured=set.list.find(r=>r.type==="clearance");
  measured.gap=0;
  measured.scope=WaffleDesignQueryRecord.create("track where width < rule(MinWidth)");
  set.list=[measured];
  const compiled=R.compiled(d,{rules:set,defs});
  assert.ok(compiled.byType.clearance[0]?.measured,"the query really uses a geometric rule measurement");
  assert.equal(compiled.measurementIssues.size,0,"no pair has been evaluated yet");
  const deferred=observePourWork(d,set,{compiled});
  assert.equal(deferred.counts.extract,1,"measured zero still checks geometric rule scopes");
  assert.ok([...compiled.measurementIssues.values()].some(issue=>issue.code==="measurement"));
  assert.deepEqual(deferred.result.violations,[]);
});

test("the banded inside test gives the full scan's answer, on vertices and edges too", () => {
  // A ring with holes (a real fill round a track and a via) plus a hand-made ring with horizontal and
  // vertical edges; points at random, on vertices, at edge midpoints and on the band boundaries.
  const d = pour(board(), .2);
  d.items.push({id: "v2", kind: "via", net: "SIG", layer: "Multi", x: 15, y: 5, diameter: .6, drill: .3});
  const regions = PP.repourAll(d, new Map(), {reuse: false}).regions.filter(r => r.count);
  const sets = regions.map(r => WafflePCBPours.contours(r)).filter(r => r?.length);
  sets.push([[0, 0, 4, 0, 4, 2, 2, 2, 2, 4, 0, 4], [1, 1, 1.5, 1, 1.5, 1.5, 1, 1.5]]);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let checked = 0;
  for (const rings of sets) for (const h of [.5, 1, .37]) {
    const fast = P.edgeGrid(rings, h).inside, pts = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const ring of rings) for (let i = 0; i + 1 < ring.length; i += 2) { const x = ring[i], y = ring[i + 1]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); if (i % 6 === 0) pts.push([x, y]); }
    for (const ring of rings) for (let i = 0; i + 3 < ring.length; i += 10) pts.push([(ring[i] + ring[i + 2]) / 2, (ring[i + 1] + ring[i + 3]) / 2]);
    for (let k = 0; k < 2000; k++) pts.push([x0 - 1 + rnd() * (x1 - x0 + 2), y0 - 1 + rnd() * (y1 - y0 + 2)]);
    for (let k = 0; k < 200; k++) pts.push([x0 + rnd() * (x1 - x0), Math.floor(y0 / h + k) * h]);
    for (const [x, y] of pts) { assert.equal(fast(x, y), P.inside(x, y, rings), "at " + x + "," + y); checked++; }
  }
  assert.ok(checked > 10000, "points checked: " + checked);
});

test("verification runs in small steps (a large region is many idle slices)", () => {
  const d = pour(board(), .2);
  for (let i = 0; i < 400; i++) d.items.push({id: "t" + i, kind: "via", net: "N" + i, layer: "Multi", x: 3 + (i % 25), y: 3 + Math.floor(i / 25) * .9, diameter: .3, drill: .15});
  const it = P.steps(d, new Map(), rules(.2));
  let n = 0, r = it.next();
  while (!r.done) { n++; r = it.next(); }
  const once = P.verify(d, new Map(), rules(.2));
  assert.ok(n > 6, "steps: " + n);
  assert.deepEqual(r.value.violations, once.violations);
});

test("a track with no usable place takes no other finding of the pours with it", () => {
  const via = k => ({id: "v" + k, kind: "via", net: "SIG", layer: "Multi", x: 2 + k % 9 * 2, y: 2 + Math.floor(k / 9) * 1.5, diameter: .6, drill: .3});
  const copper = [[1, 1], [21, 1], [21, 17], [1, 17]], R0 = rules(.2);
  for (const count of [1, 80]) for (const first of [[NaN, 5], [5, NaN], [5]]) {
    const d = Waffle.sheet("pcb", "damaged"), session = P.session();
    d.items = [{...PP.make(copper, {net: "GND", layer: "Top"}), id: "poly"}, ...Array.from({length: count}, (_, k) => via(k))];
    d.pcbDrawing = {...d.pcbDrawing, pours: [WafflePCBPours.regionLike(null, [copper], "Top", "GND", {polygon: "poly"})]};
    const sound = P.verify(d, new Map(), R0).violations;
    assert.equal(sound.length, 2 * count, "each via is too near and a short");
    const track = {id: "t", kind: "track", net: "SIG", layer: "Top", width: .2, points: [first, [5, 8]]};
    d.items.push(track);
    const check = seq => { const it = session.steps(d, new Map(), R0, {key: "k", seq, changes: {ids: new Set(["t"]), items: new Map([["t", track]])}}); let r = it.next(); while (!r.done) r = it.next(); return r.value; };
    const online = [0, 1, 2].map(check);
    assert.deepEqual(online.map(r => r.mode), ["full", "full", "incremental"]);
    for (const r of [P.verify(d, new Map(), R0), ...online]) assert.deepEqual(r.violations, sound, count + " vias, a track from " + first);
  }
});

test("pour gaps treat drill holes as voids rather than solid copper", () => {
  const encodeIsland = (layer, net, pts) => {
    const v = new DataView(new ArrayBuffer(4 + 16 * pts.length));
    v.setUint32(0, pts.length, true);
    pts.forEach(([x, y], i) => { v.setFloat64(4 + 16 * i, x / .00000254, true); v.setFloat64(12 + 16 * i, -y / .00000254, true); });
    let s = ""; for (const b of new Uint8Array(v.buffer)) s += String.fromCharCode(b);
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    return {layer, net, bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], count: 1, data: btoa(s)};
  };
  const d = board();
  d.items.push(
    {id: "big", kind: "pad", number: "1", net: "SIG", x: 15, y: 15, w: 6, h: 6, shape: "round", layer: "Multi", drill: 4},
    {id: "slot", kind: "pad", number: "2", net: "SIG", x: 30, y: 15, w: 10, h: 6, shape: "oval", layer: "Multi", drill: 4, slotLength: 8}
  );
  // Two pour islands inside the 4 mm round and 8x4 mm slotted holes, 0.5 mm clear of the hole walls.
  d.pcbDrawing = {pours: [
    encodeIsland("Top", "GND", [[14, 14], [15, 14], [15, 15], [14, 15]]),
    encodeIsland("Top", "GND", [[31, 14.5], [32, 14.5], [32, 15.5], [31, 15.5]])
  ]};
  // 0.3 mm rule passes (actual gap inside holes is 2 - sqrt(2) = 0.586 mm and 2 - sqrt(1^2 + 0.5^2) = 0.882 mm).
  assert.deepEqual(P.verify(d, new Map(), rules(.3)).violations, []);
  // 0.8 mm rule fails against round bore with actual ~0.586 mm (not 0!).
  const v = P.verify(d, new Map(), rules(.8)).violations.find(x => x.otherId === "big");
  assert.ok(v && Math.abs(v.actual - (2 - Math.SQRT2)) < .01, "round bore gap ~0.586, got " + v?.actual);

  // Submerged obround pad with round drill and large-radius roundrect pad still report 0 mm shorts inside a solid pour.
  const dSub = board();
  dSub.items.push(
    {id: "ob-round", kind: "pad", number: "1", net: "SIG", x: 15, y: 15, w: 10, h: 6, shape: "oval", layer: "Multi", drill: 4},
    {id: "rr-large", kind: "pad", number: "2", net: "SIG", x: 35, y: 15, w: 6, h: 6, shape: "roundrect", roundrectRadiusRatio: .45, layer: "Multi", drill: 4}
  );
  dSub.pcbDrawing = {pours: [encodeIsland("Top", "GND", [[2, 2], [48, 2], [48, 28], [2, 28]])]};
  const subs = P.verify(dSub, new Map(), rules(.2)).violations.filter(x => x.type === P.TYPE && (x.otherId === "ob-round" || x.otherId === "rr-large"));
  assert.equal(subs.length, 2);
  assert.ok(subs.every(x => x.actual === 0), "submerged oval and large-radius roundrect report 0 mm shorts");
});

test("every drilled hole keeps the Poly-Hole gap from poured copper the pour did not clear", () => {
  const hole = (id, x, extra) => ({id, kind: "pad", number: "1", x, y: 6, w: 1.2, h: 1.2, shape: "round", layer: "Multi", drill: 1.2, ...extra});
  const holes = [hole("npth", 6, {plated: false}), hole("npth-gnd", 10, {plated: false, net: "GND"}), hole("other", 14, {net: "SIG"}),
    hole("named", 18, {plated: false, layer: "Multi-Layer"}), hole("own", 22, {net: "GND"})];
  const found = d => P.verify(d, new Map(), rules(.2)).violations.filter(v => v.what === "Hole clearance").map(v => [v.otherId, v.actual, v.at, v.required]);
  // Poured before the holes were drilled: unplated holes of any net and a plated hole of another net are in the copper.
  const stale = pour(board(), .2);
  stale.items.push(...holes);
  assert.deepEqual(found(stale), [["npth", 0, [6, 6], .2], ["npth-gnd", 0, [10, 6], .2], ["other", 0, [14, 6], .2], ["named", 0, [18, 6], .2]]);
  // Poured around them: clean, but for the hole on a layer the pour does not know (it pours over it).
  const poured = board();
  poured.items.push(...holes);
  assert.deepEqual(found(pour(poured, .2)).map(v => v[0]), ["named"]);
  // A plated pad of the pour's net joins it.
  const joined = board();
  joined.items.push(hole("pth", 6, {net: "GND", w: 2, h: 2}));
  assert.deepEqual(P.verify(pour(joined, .2), new Map(), rules(.2)).violations, []);
  // A drilled pad put on a mechanical layer is not copper, as before holes were checked against pours.
  const mechanical = board();
  mechanical.items.push(hole("mech", 6, {layer: "Mechanical", w: 2, h: 2, drill: 1}));
  assert.deepEqual(P.verify(pour(mechanical, .2), new Map(), rules(.2)).violations, []);
  // Under the pour of another net, one finding per object: an unplated pad's land (its hole is inside it), a via
  // with no land its hole.
  const landed = pour(board(), .2);
  landed.items.push(hole("npth-land", 6, {plated: false, w: 2.4, h: 2.4}), hole("via-land", 12, {kind: "via", diameter: 1.2, drill: 1.2, net: "SIG"}));
  assert.deepEqual(P.verify(landed, new Map(), rules(.2), {types: ["clearance"]}).violations.map(v => [v.otherId, v.what]), [["npth-land", "Pour clearance"], ["via-land", "Hole clearance"]]);
});

test("a pour keeps the rule from copper of no net: the pour engine clears it, the check reads it", () => {
  const free = {id: "free", kind: "pad", number: "1", x: 6, y: 6, w: 1, h: 1, shape: "rect", layer: "Top"};
  const stale = pour(board(), .2);
  stale.items.push(free);
  assert.deepEqual(P.verify(stale, new Map(), rules(.2)).violations.map(v => [v.otherId, v.what, v.actual]), [["free", "Pour clearance", 0]]);
  // (it touches the pour's net alone: no short)
  const poured = board();
  poured.items.push(free);
  assert.deepEqual(P.verify(pour(poured, .2), new Map(), rules(.2)).violations, []);
});

test("a pour of no net keeps the rule from copper of a net, checked in full and online", () => {
  const floating = (own, items = []) => {
    const d = board(own), pourItem = d.items[0];
    pourItem.net = "";
    d.items.push(...items);
    return d;
  };
  const found = list => list.map(v => [v.id, v.otherId ?? null, v.what]), book = rules(.2);
  // Poured with a clearance of its own below the rule: the setting and the copper, as for a pour of a net.
  const near = P.verify(pour(floating(.1), .2), new Map(), book).violations;
  assert.deepEqual(found(near), [["pour", null, "Polygon clearance"], ["pour", "sig", "Pour clearance"]]);
  assert.ok(near.every(v => v.title.includes("(no net)")), near.map(v => v.title).join("; "));
  assert.deepEqual(P.verify(pour(floating(), .2), new Map(), book).violations, [], "a pour that keeps the rule is clean");
  // Stored copper that tracks of two nets were then laid on; copper of no net on it is not measured (its conductor is unknown).
  const track = (id, net, y) => ({id, kind: "track", net, layer: "Top", width: .25, points: [[4, y], [10, y]]});
  const stale = pour(floating(), .2), late = [track("a", "A", 5), track("c", "C", 7), track("free", "", 15)];
  const session = P.session(), run = (seq, items) => {
    const it = session.steps(stale, new Map(), book, {key: "board", seq, changes: {ids: new Set(items.map(i => i.id)), items: new Map(items.map(i => [i.id, i]))}});
    let step = it.next();
    while (!step.done) step = it.next();
    assert.deepEqual(step.value.violations, P.verify(stale, new Map(), book).violations, "online as in full");
    return step.value;
  };
  run(0, []); run(1, []);
  stale.items.push(...late);
  const online = run(2, late);
  assert.equal(online.mode, "incremental");
  assert.deepEqual(found(online.violations), [["pour", "a", "Pour clearance"], ["pour", "c", "Pour clearance"], ["pour", "pour", undefined]]);
  assert.deepEqual(online.violations[2].subject, {nets: ["A", "C"], bridge: true}, "it joins the two nets");
  // A region an importer stored without the field is copper of no net too.
  delete stale.pcbDrawing.pours[0].net;
  assert.deepEqual(found(P.verify(stale, new Map(), book).violations), found(online.violations));
});

test("keep-out findings count in full under a per-rule cap", () => {
  const d = board();
  d.items = [WafflePCBDraw.keepoutItem({type: "fill", a: [2, 2], b: [12, 12]}, {layer: "Top"}),
    ...[3, 5, 7].map(y => ({id: "k" + y, kind: "track", net: "K" + y, layer: "Top", width: .25, points: [[4, y], [10, y]]}))];
  const out = R.drc(d, new Map(), rules(.2), {types: ["clearance"], limit: 1});
  assert.deepEqual([out.total, out.violations.length, out.rules.find(r => r.type === "clearance").count], [3, 1, 3]);
});

test("poured copper checks clearance to board, knockout and footprint copper text, and follows poly-text rules", () => {
  const def = {id: "fp", name: "FP", pins: [{number: "1", x: 0, y: 0}], footprint: {name: "FP",
    pads: [{number: "1", x: 0, y: 0, w: .8, h: .8, shape: "rect"}],
    shapes: [{kind: "text", x: 2, y: 0, angle: 0, size: 1.5, text: "FP"}]}};
  const defs = new Map([[def.id, def]]);
  const make = layer => {
    const d = board();
    d.items = [
      {...PP.make([[1, 1], [35, 1], [35, 25], [1, 25]], {net: "GND", layer, removeDeadCopper: false}), id: "pour"},
      {id: "stroke", kind: "label", layer, x: 4, y: 6, angle: 0, size: 2, text: "AB"},
      {id: "knock", kind: "label", layer, x: 4, y: 12, angle: 0, size: 2, text: "KO", inverted: true, margin: .4},
      {id: "silk", kind: "label", layer: "Silk", x: 4, y: 18, angle: 0, size: 2, text: "SILK"},
      {id: "u1", kind: "part", def: def.id, ref: "U1", value: "10k", x: 16, y: 8, angle: 0, layer, pinNets: {1: "GND"}}
    ];
    return d;
  };
  for (const layer of ["Top", "Bottom"]) {
    // Stale pour covers all three copper texts (board stroke, knockout, footprint text); silk is ignored.
    const stale = make(layer);
    stale.pcbDrawing = {pours: [WafflePCBPours.region([[[1, 1], [35, 1], [35, 25], [1, 25]]], layer, "GND", {polygon: "pour"})]};
    const got = P.verify(stale, defs, rules(.2)).violations.map(v => [v.otherId, v.what, v.actual]).sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(got, [["knock", "Pour clearance", 0], ["stroke", "Pour clearance", 0], ["u1", "Pour clearance", 0]], layer + ": stale pour flags each copper text once");
    // Repoured around the texts: completely clean.
    const clean = make(layer);
    PP.apply(clean, defs, {rules: rules(.2), reuse: false});
    assert.deepEqual(P.verify(clean, defs, rules(.2)).violations, [], layer + ": repoured around copper text is clean");
  }
  // Matrix cell poly-text governs the gap (including 0 = no clearance finding).
  const d = make("Top");
  d.items = d.items.filter(i => i.id === "pour" || i.id === "stroke");
  PP.apply(d, defs, {rules: rules(.2), reuse: false});
  const tighter = R.migrate(rules(.2)); tighter.list.find(r => r.type === "clearance").objects = {"poly-text": .5};
  assert.equal(P.verify(d, defs, tighter).violations.filter(v => v.otherId === "stroke").length, 1, "tighter poly-text matrix cell flags 0.2 mm pour");
  const zero = R.migrate(rules(.2)); zero.list.find(r => r.type === "clearance").objects = {"poly-text": 0};
  const submerged = make("Top");
  submerged.items = submerged.items.filter(i => i.id === "pour" || i.id === "stroke");
  submerged.pcbDrawing = {pours: [WafflePCBPours.region([[[1, 1], [35, 1], [35, 25], [1, 25]]], "Top", "GND", {polygon: "pour"})]};
  assert.deepEqual(P.verify(submerged, defs, zero).violations, [], "poly-text = 0 reports no clearance violation and no short when touching one net");
  // No-net pour over copper text reports no clearance violation and no short.
  submerged.items[0].net = "";
  submerged.pcbDrawing.pours[0].net = "";
  assert.deepEqual(P.verify(submerged, defs, rules(.2)).violations, [], "no-net pour over copper text has no clearance violation or short");
});

test("copper text conducts per touching stroke or glyph, never across disconnected letters", () => {
  const defs = new Map(), book = rules(.2);
  // Two disconnected letters "I I": first letter inside GND pour, second letter touching a VCC track.
  const separate = board();
  separate.items = [
    {...PP.make([[1, 1], [10, 1], [10, 20], [1, 20]], {net: "GND", layer: "Top"}), id: "pour"},
    {id: "txt", kind: "label", layer: "Top", x: 6, y: 10, angle: 0, size: 3, text: "I   I"},
    {id: "vcc", kind: "track", net: "VCC", layer: "Top", width: .4, points: [[11, 5], [22, 5], [22, 12], [11, 12]]}
  ];
  const ink = WafflePCBText.physicalInk(separate.items[1], separate, null, {layer: "Top"});
  const xs = ink.strokes.map(s => s.points[0][0]), leftX = Math.min(...xs), rightX = Math.max(...xs);
  assert.ok(leftX < 9 && rightX > 11, "letters sit apart: " + leftX + " vs " + rightX);
  separate.items[2].points = [[rightX - .5, 8.5], [rightX + 2, 8.5]];
  separate.pcbDrawing = {pours: [WafflePCBPours.region([[[1, 1], [leftX + 1, 1], [leftX + 1, 20], [1, 20]]], "Top", "GND", {polygon: "pour"})]};
  const sepV = P.verify(separate, defs, book).violations;
  assert.equal(sepV.filter(v => v.type === "short").length, 0, "separate letters of one label do not bridge two nets");
  assert.equal(sepV.filter(v => v.type === P.TYPE && v.otherId === "txt").length, 1, "clearance finding still reported once");

  // Single letter "T" (two touching strokes): top bar touches GND pour, vertical stem touches VCC track -> real short.
  const bridged = board();
  bridged.items = [
    {...PP.make([[1, 1], [20, 1], [20, 20], [1, 20]], {net: "GND", layer: "Top"}), id: "pour"},
    {id: "t", kind: "label", layer: "Top", x: 8, y: 12, angle: 0, size: 4, text: "T"}
  ];
  const tInk = WafflePCBText.physicalInk(bridged.items[1], bridged, null, {layer: "Top"});
  const ys = tInk.strokes.flatMap(s => s.points.map(p => p[1])), yTop = Math.min(...ys), yBot = Math.max(...ys);
  const midX = (Math.min(...tInk.strokes.flatMap(s => s.points.map(p => p[0]))) + Math.max(...tInk.strokes.flatMap(s => s.points.map(p => p[0])))) / 2;
  bridged.items.push({id: "vcc", kind: "track", net: "VCC", layer: "Top", width: .4, points: [[midX - 2, yBot], [midX + 2, yBot]]});
  bridged.pcbDrawing = {pours: [WafflePCBPours.region([[[1, yTop - 2], [20, yTop - 2], [20, yTop + .4], [1, yTop + .4]]], "Top", "GND", {polygon: "pour"})]};
  const brV = P.verify(bridged, defs, book).violations;
  assert.deepEqual(brV.filter(v => v.type === "short").map(v => v.subject.nets), [["GND", "VCC"]], "touching strokes of one letter bridge GND and VCC");
});

test("online pour session re-checks copper text when a shown field, another document or negation preference changes", () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const m of ["undo-store", "edit-summary", "drc-online"]) require(appFile(m + ".js"));
  const U = WaffleUndoStore, J = WaffleJournal, O = WaffleDRCOnline, S = WaffleSchAppearance;
  const project = Waffle.project("TextSession"), doc = project.documents.find(d => d.kind === "pcb"), sheet = project.documents.find(d => d.kind === "schematic");
  const def = {id: "r1", name: "R", pins: [{number: "1", x: 0, y: 0}], footprint: {name: "R", pads: [{number: "1", x: 0, y: 0, w: .6, h: .6, shape: "rect", layer: "Top"}], shapes: []}};
  project.library.push(def);
  const defs = new Map([[def.id, def]]), book = rules(.2);
  sheet.items = [{id: "sr1", kind: "part", def: def.id, ref: "R9", value: "1", x: 0, y: 0, angle: 0}];
  doc.outline = [[0, 0], [50, 0], [50, 30], [0, 30]];
  doc.items = [
    {...PP.make([[16, 1], [48, 1], [48, 28], [16, 28]], {net: "GND", layer: "Top"}), id: "pour"},
    {id: "u1", kind: "part", def: def.id, ref: "U1", value: "1", x: 4, y: 20, angle: 0, layer: "Top", pinNets: {1: "GND"}},
    {id: "lbl", kind: "label", layer: "Top", x: 10, y: 8, angle: 0, size: 2, text: "{U1.Value}"},
    {id: "neg", kind: "label", layer: "Top", x: 13.8, y: 16, angle: 0, size: 2, text: "\\A"},
    {id: "ext", kind: "label", layer: "Top", x: 10, y: 24, angle: 0, size: 2, text: "{R9.Value}"},
    {id: "docp", kind: "label", layer: "Top", x: 10, y: 4, angle: 0, size: 2, text: "{sheet.MyParam}"},
    {id: "prev", kind: "label", layer: "Top", x: 10, y: 12, angle: 0, size: 2, text: "{project.Revision}"},
    {id: "shf", kind: "label", layer: "Top", x: 10, y: 27, angle: 0, size: 2, text: "{" + sheet.name + "::sheet.Title}"}
  ];
  doc.parameters = {MyParam: "1"};
  project.revision = "1";
  sheet.sheet = {params: {Title: "1"}};
  doc.pcbDrawing = {pours: [WafflePCBPours.region([[[16, 1], [48, 1], [48, 28], [16, 28]]], "Top", "GND", {polygon: "pour"})]};
  U.reset(); U.mark(project);
  const session = P.session();
  const run = () => {
    const v = J.documentVersions(doc, project, true);
    const it = O.pourSteps(session, doc, defs, book, project, v, J);
    let r = it.next(); while (!r.done) r = it.next();
    assert.deepEqual(r.value.violations, P.verify(doc, defs, book, {project}).violations, "online matches verify");
    return r.value;
  };
  const wasNeg = S.singleNegation();
  try {
    S.singleNegation(true, true);
    assert.deepEqual(run().violations, [], "initial short values stay clear of the pour");
    assert.equal(run().mode, "full"); // second run builds index
    // 1. Growing U1.value makes {U1.Value} reach into the pour incrementally without editing lbl.
    doc.items[1].value = "100000000";
    J.record(project);
    const r1 = run();
    assert.equal(r1.mode, "incremental");
    assert.deepEqual(r1.violations.map(v => v.otherId), ["lbl"]);
    // Shrinking U1.value clears it again incrementally.
    doc.items[1].value = "1";
    J.record(project);
    const r2 = run();
    assert.equal(r2.mode, "incremental");
    assert.deepEqual(r2.violations, []);
    // 2. Editing another document (schematic R9.value and sheet title) reaches into the pour incrementally.
    sheet.items[0].value = "100000000";
    J.record(project);
    const r3 = run();
    assert.equal(r3.mode, "incremental");
    assert.deepEqual(r3.violations.map(v => v.otherId), ["ext"]);
    sheet.items[0].value = "1";
    sheet.sheet = {params: {Title: "LONG_SHEET_TITLE_12345"}};
    J.record(project);
    const r3b = run();
    assert.equal(r3b.mode, "incremental");
    assert.deepEqual(r3b.violations.map(v => v.otherId), ["shf"]);
    sheet.sheet = {params: {Title: "1"}};
    J.record(project);
    assert.deepEqual(run().violations, []);
    // 3. Editing doc.parameters or project.revision invalidates outerPrint and re-checks.
    doc.parameters = {MyParam: "100000000"};
    J.record(project);
    assert.deepEqual(run().violations.map(v => v.otherId), ["docp"]);
    doc.parameters = {MyParam: "1"};
    project.revision = "LONG_REVISION_12345";
    J.record(project);
    assert.deepEqual(run().violations.map(v => v.otherId), ["prev"]);
    project.revision = "1";
    J.record(project);
    assert.deepEqual(run().violations, []);
    // 4. Toggling singleNegation (even without redraw=true) makes \A wider so it reaches into the pour.
    S.singleNegation(false);
    const r4 = run();
    assert.equal(r4.mode, "full");
    assert.deepEqual(r4.violations.map(v => v.otherId), ["neg"]);
  } finally { S.singleNegation(wasNeg, true); U.reset(); }
});

console.log(passed + " pour clearance tests passed");
