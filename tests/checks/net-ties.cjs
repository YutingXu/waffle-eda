"use strict";
// Net ties (allowed shorts): library flags, connectivity, ratsnest, DRC and ERC.
const assert = require("node:assert/strict");
for (const m of ["model", "net-ties", "parts", "connectivity", "connectivity-live", "undo-store", "altium-rules", "rules", "drc", "messages", "erc"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, NT = WaffleNetTies, C = WaffleConnectivity, R = WaffleRules;

// ---- starter library item -------------------------------------------------------------
const tie = WaffleParts.catalogue.find(d => d.id === "std-nettie-2");
assert.ok(tie, "the starter catalogue has the net tie");
assert.equal(tie.name, "Net Tie 2-pad 0.25 mm");
assert.ok(NT.isTieDef(tie) && NT.tieFootprint(tie) && NT.tieSymbol(tie));
assert.deepEqual(NT.groups(tie, "pcb"), [["1", "2"]]);
assert.deepEqual(NT.check(tie), [], "the starter tie is valid");
assert.equal(tie.footprint.shapes.find(s => s.layer === "Top").width, .25, "0.25 mm bridge");
assert.ok(!WaffleParts.example().library.some(d => d.id === "std-nettie-2"), "the sample project is unchanged");
assert.ok(NT.check({id: "x", name: "x", footprint: {netTie: true, pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}], shapes: []}}).length >= 2, "a one-pad tie without copper is reported");
assert.ok(A.validate(A.project("Ties", WaffleParts.catalogue)), "projects with the tie validate");

// ---- a board with net tie NT1 between AGND and DGND --------------------------------------
const pad = (id, net, x, y) => ({id, kind: "pad", number: "1", x, y, w: .8, h: .8, drill: 0, shape: "rect", layer: "Top", net});
const track = (id, net, ...points) => ({id, kind: "track", layer: "Top", net, width: .2, points});
function board(extra = []) {
  const doc = {id: "b", kind: "pcb", name: "Board", grid: 1, outline: [[0, 0], [30, 0], [30, 20], [0, 20]], notes: [], items: [
    {id: "nt1", kind: "part", def: tie.id, ref: "NT1", value: "Net Tie", x: 15, y: 10, angle: 0, layer: "Top", pinNets: {1: "AGND", 2: "DGND"}},
    pad("pa", "AGND", 5, 10), pad("pd", "DGND", 25, 10),
    track("ta", "AGND", [5, 10], [14.45, 10]), track("td", "DGND", [25, 10], [15.55, 10]), ...extra]};
  return doc;
}
const defs = new Map([[tie.id, tie]]);
{
  const r = C.inspect(board(), defs);
  assert.deepEqual(r.shorts, [], "the tie's own short is allowed");
  assert.deepEqual(r.ties, [{ref: "NT1", id: "nt1", nets: ["AGND", "DGND"]}]);
  assert.deepEqual(r.airwires, [], "both nets are routed");
  assert.deepEqual(r.nets.map(n => [n.name, n.islands, n.shorted]), [["AGND", 1, false], ["DGND", 1, false]]);
}
// A part whose component type says so (Altium's Net Tie types, which its boards store as 3 and 4) is one, whatever its
// footprint says: its copper is no short, and its symbol joins its nets for ERC.
for (const componentKind of ["netTieNoBom", "4"]) {
  const plain = {...tie, footprint: {...tie.footprint, netTie: undefined}}, own = new Map([[tie.id, plain]]);
  const typed = kind => { const b = board(); Object.assign(b.items[0], {componentKind: kind}); return C.inspect(b, own); };
  assert.equal(typed("standard").shorts.length, 1, "an ordinary part with the same copper is a short");
  assert.deepEqual([typed(componentKind).shorts, typed(componentKind).ties.map(t => t.ref)], [[], ["NT1"]], componentKind);
}
{
  // Without the module the same copper is a short (connectivity stays usable without net-ties.js).
  const keep = globalThis.WaffleNetTies; delete globalThis.WaffleNetTies;
  try { assert.equal(C.inspect(board(), defs).shorts.length, 1); } finally { globalThis.WaffleNetTies = keep; }
}
{
  // A third net on the bridge is a short through the tie.
  const r = C.inspect(board([track("sig", "SIG", [15, 8], [15, 12])]), defs);
  assert.equal(r.shorts.length, 1);
  assert.equal(r.shorts[0].netTie, "NT1");
  assert.ok(r.shorts[0].nets.includes("SIG") && r.shorts[0].nets.includes("AGND"));
}
{
  // Any other AGND-DGND contact is still a short.
  const r = C.inspect(board([track("x1", "AGND", [8, 10], [8, 15]), track("x2", "DGND", [8, 15], [22, 15], [22, 10])]), defs);
  assert.ok(r.shorts.some(s => !s.netTie && s.nets.join() === "AGND,DGND"), "a short outside the tie is reported");
}
{
  // Ratsnest: each net keeps its own connections; DGND is not routed "through" AGND.
  const doc = board(); doc.items = doc.items.filter(i => i.id !== "td");
  const r = C.inspect(doc, defs);
  assert.deepEqual(r.airwires.map(w => w.net), ["DGND"]);
  assert.deepEqual(r.shorts, []);
  // Same-net copper that touches the bridge on the AGND side reaches pad 1 through the tie.
  const d2 = board(); d2.items.find(i => i.id === "ta").points = [[5, 10], [14.9, 10]];
  const r2 = C.inspect(d2, defs);
  assert.deepEqual(r2.airwires, [], "AGND track ending on the bridge is connected");
  assert.deepEqual(r2.shorts, []);
}

// ---- DRC -----------------------------------------------------------------------------------
{
  const doc = board(), rules = R.create(), conn = C.inspect(doc, defs);
  const res = R.drc(doc, defs, rules, {connections: conn});
  assert.equal(res.violations.filter(v => v.type === "short").length, 0, "no short-circuit violation for the tie");
  assert.equal(res.violations.filter(v => v.type === "clearance").length, 0, "no clearance violation inside the tie");
  assert.ok(res.notes.some(n => /Net tie NT1 joins AGND and DGND/.test(n)));
  const bad = board([track("sig", "SIG", [15, 8], [15, 12])]);
  const res2 = R.drc(bad, defs, rules, {connections: C.inspect(bad, defs)});
  assert.equal(res2.violations.filter(v => v.type === "short").length, 1, "a third net on the bridge is a short");
  assert.ok(res2.violations.some(v => v.type === "clearance" && v.title.includes("SIG")), "the bridge keeps clearance from other nets");
}

// A moved footprint bridge can join routes without either pad. Separate pieces can do the
// same through unassigned board copper. Exercise the edit journal and the staged check path.
{
  const U = WaffleUndoStore, J = WaffleJournal, Live = WaffleConnectivityLive, tied = ["AGND", "DGND"];
  const results = {};
  function checkHistory(name, build, edit) {
    const doc = board(), project = A.project("Net tie contact", [A.clone(tie)]), def = project.library[0];
    project.documents = [doc];
    build(doc, def);
    A.validate(project);
    const history = [], future = [], mark = () => U.mark(project, {current: doc.id});
    function read() {
      const defs = new Map(project.library.map(d => [d.id, d])), rules = R.create();
      const near = C.inspect(doc, defs, J), full = C.inspectFull(doc, defs);
      const work = Live.stages(doc, defs, J);
      let state = work.next();
      while (!state.done) state = work.next();
      // (the incremental pass counts the pairs it tested and the contacts it keeps, not the full pass's)
      const answer = r => ({...r, stats: {objects: r.stats.objects, features: r.stats.features}});
      assert.deepEqual(answer(near), answer(full), name + " editor and cold connectivity agree");
      assert.deepEqual(answer(state.value), answer(full), name + " staged and cold connectivity agree");
      const report = WaffleDRC.batch(doc, defs, rules, {connections: () => near});
      const cold = WaffleDRC.batch(doc, defs, rules);
      assert.deepEqual(report.violations, cold.violations, name + " editor and cold DRC agree");
      assert.deepEqual(report.notes, cold.notes);
      assert.deepEqual(near.airwires, []);
      return [near.ties.map(t => t.nets), near.shorts.map(s => [s.netTie, s.nets]),
        report.violations.filter(v => v.type === "short").length];
    }
    U.reset();
    const before = mark(), legal = read();
    U.checkpoint(history, future, before, name);
    edit(doc, def);
    J.record(project);
    const changed = read();
    assert.ok(U.jump(history, future, mark(), -1));
    const undone = read();
    assert.ok(U.jump(history, future, mark(), 1));
    results[name] = [legal, changed, undone, read()];
    U.reset();
  }
  checkHistory("Footprint bridge", () => {}, (doc, def) => {
    def.footprint.shapes[0].points = [[-6, .18], [-6, 3], [6, 3], [6, .18]];
  });
  checkHistory("Unassigned board copper", (doc, def) => {
    const bridge = def.footprint.shapes[0];
    def.footprint.shapes = [
      {...bridge, points: [[-6, .18], [-6, 3], [-2, 3]]},
      {...bridge, points: [[6, .18], [6, 3], [2, 3]]}
    ];
    doc.items.push({...track("link", "", [13, 13], [17, 13]), layer: "Bottom"});
  }, doc => { doc.items.find(i => i.id === "link").layer = "Top"; });
  const legal = [[tied], [], 0], separated = [[], [], 0], short = [[], [["NT1", tied]], 1];
  assert.deepEqual(results, {
    "Footprint bridge": [legal, short, legal, short],
    "Unassigned board copper": [separated, short, separated, short]
  });
}

{
  // A named route can join two independent legal groups without sharing their exemptions.
  const def = A.clone(tie), doc = board(), part = doc.items[0], fp = def.footprint;
  fp.pads.push({...fp.pads[0], number: "3", y: 4}, {...fp.pads[1], number: "4", y: 4});
  fp.netTieGroups.push(["3", "4"]);
  fp.shapes.push({...fp.shapes[0], points: [[-.55, 4], [.55, 4]]});
  Object.assign(part.pinNets, {3: "DGND", 4: "SIG"});
  doc.items.push(track("return", "DGND", [25, 10], [25, 17], [11, 17], [11, 14], [14.45, 14]));
  const graph = C.inspectFull(doc, new Map([[def.id, def]]));
  assert.deepEqual(graph.shorts, []);
  assert.deepEqual(graph.airwires, []);
  assert.deepEqual(graph.ties.map(t => t.nets), [["AGND", "DGND"], ["DGND", "SIG"]]);
}

{
  // The answer does not depend on the order of the board's list: two other nets on the bridge, the
  // short through the tie names the same contact whichever copper the pass meets first.
  const doc = board([track("s1", "SIG", [15, 8], [15, 12]), track("s2", "SIG2", [14.9, 8], [14.9, 12]), track("s3", "SIG3", [15.1, 12], [15.1, 8])]);
  const reversed = {...doc, items: [...doc.items].reverse()}, a = C.inspectFull(doc, defs), b = C.inspectFull(reversed, defs);
  assert.ok(a.shorts.some(x => x.netTie), "a short through the tie");
  assert.deepEqual(b.shorts, a.shorts, "the shorts of the board in another order");
  assert.deepEqual(b.ties, a.ties);
}
{
  // An island a tie joins to another of its net (AGND copper on the bridge) is not kept from one pass to
  // the next: an edit of it assembles the board again, and equals the full pass.
  const U = WaffleUndoStore, J = WaffleJournal, Live = WaffleConnectivityLive, doc = board([track("up", "AGND", [15, 10], [15, 15]), track("far", "AGND", [15, 15], [20, 15])]);
  const project = {documents: [doc], library: [tie]}, up = doc.items.find(i => i.id === "up"), far = doc.items.find(i => i.id === "far");
  const answer = r => JSON.stringify([r.nets, r.airwires, r.shorts, r.ties]);
  const check = label => {
    const w = Live.stages(doc, defs, J); let s = w.next(); while (!s.done) s = w.next();
    const copy = A.clone(doc); copy.id += "-copy";
    assert.equal(answer(s.value), answer(C.inspectFull(copy, defs)), label);
    return s.value;
  };
  U.reset(); U.mark(project);
  assert.deepEqual(check("first").airwires, [], "the tie joins the AGND copper on its bridge to pad 1");
  for (const [label, edit] of [["the AGND copper on the bridge moves", () => { far.points = [[15, 15], [21, 15]]; return [far]; }],
    ["and leaves the bridge", () => { up.points = [[15, 11], [15, 15]]; return [up]; }],
    ["and comes back", () => { up.points = [[15, 10], [15, 15]]; return [up]; }],
    ["the copper beyond it moves", () => { far.points = [[15, 15], [22, 15]]; return [far]; }]]) {
    J.record(project, {doc, items: edit()});
    check(label);
  }
  U.reset();
  // Copper of another net on the bridge (a short through the tie): an edit of its island away from the tie
  // changes the nets the tie sees there.
  const other = board([track("s1", "SIG", [15, 8], [15, 12]), track("s4", "SIG", [15, 8], [20, 8])]), s4 = other.items.find(i => i.id === "s4");
  const run = label => { const w = Live.stages(other, defs, J); let s = w.next(); while (!s.done) s = w.next(); const copy = A.clone(other); copy.id += "-copy"; assert.equal(answer(s.value), answer(C.inspectFull(copy, defs)), label); return s.value; };
  const otherProject = {documents: [other], library: [tie]};
  U.reset(); U.mark(otherProject);
  assert.ok(run("first").shorts.some(x => x.netTie), "a short through the tie");
  for (const [label, edit] of [["the far copper takes another net", () => { s4.net = "OTHER"; }], ["and moves", () => { s4.points = [[15, 8], [21, 8]]; }], ["and takes its net back", () => { s4.net = "SIG"; }]]) {
    edit(); J.record(otherProject, {doc: other, items: [s4]});
    run(label);
  }
  U.reset();
}

// ---- ERC -------------------------------------------------------------------------------------
{
  const p = A.project("Tie ERC", WaffleParts.catalogue), sch = p.documents[0], pdefs = new Map(p.library.map(d => [d.id, d]));
  const nt = {id: A.id(), kind: "part", def: tie.id, ref: "NT1", value: "Net Tie", link: "l1", x: 50, y: 50, angle: 0, pinNets: {}};
  sch.items.push(nt);
  const [p1, p2] = A.pins(nt, pdefs.get(tie.id), "schematic").map(q => q.at);
  sch.items.push({id: A.id(), kind: "wire", points: [[40, 50], p1]}, {id: A.id(), kind: "wire", points: [p2, [60, 50]]},
    {id: A.id(), kind: "netlabel", text: "AGND", x: 40, y: 50}, {id: A.id(), kind: "netlabel", text: "DGND", x: 60, y: 50});
  const ties = r => r.messages.filter(m => m.check === "netTies");
  assert.deepEqual(ties(WaffleERC.run(p)), [], "a tie between two nets is fine");
  // A wire joining AGND to DGND elsewhere is a short outside the tie.
  sch.items.push({id: A.id(), kind: "wire", points: [[40, 50], [40, 60]]}, {id: A.id(), kind: "netlabel", text: "DGND", x: 40, y: 60});
  const short = ties(WaffleERC.run(p));
  assert.equal(short.length, 1);
  assert.match(short[0].text, /Nets AGND and DGND are shorted outside net tie NT1/);
  assert.equal(short[0].class, "Error");
  // A tie whose pins share one net ties it to itself.
  const q = A.project("Self", WaffleParts.catalogue), s2 = q.documents[0], qdefs = new Map(q.library.map(d => [d.id, d]));
  const n2 = {id: A.id(), kind: "part", def: tie.id, ref: "NT2", value: "Net Tie", link: "l2", x: 50, y: 50, angle: 0, pinNets: {}};
  s2.items.push(n2);
  const [a1, a2] = A.pins(n2, qdefs.get(tie.id), "schematic").map(x => x.at);
  s2.items.push({id: A.id(), kind: "wire", points: [a1, [a1[0], 40], [a2[0], 40], a2]}, {id: A.id(), kind: "netlabel", text: "GND", x: a1[0], y: 40});
  assert.match(ties(WaffleERC.run(q))[0].text, /Net tie NT2 connects net GND to itself/);
}
{
  // drcTies detects pads structurally (not by visible "Pad " label prefix) and isolates per-group ties.
  const ntDef = {id: "nt-struct", name: "NT", netTie: true, netTieGroups: [["1", "2"], ["3", "4"]], footprint: {pads: [
    {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "3", x: -1, y: 2, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "4", x: 1, y: 2, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
  ], shapes: [{kind: "poly", layer: "Top", fill: true, points: [[-1, -0.3], [1, -0.3], [1, 0.3], [-1, 0.3]]}]}};
  const ntBoard = {id: "b-nt-struct", kind: "pcb", items: [
    {id: "nt1", kind: "part", def: "nt-struct", ref: "NT1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {1: "AGND", 2: "DGND", 3: "V1", 4: "V2"}},
  ]};
  const dt = WaffleNetTies.drcTies(ntBoard, new Map([["nt-struct", ntDef]]));
  assert.equal(dt.skip({id: "nt1", kind: "pad", pin: "1", net: "AGND", label: "Custom1"}, {id: "nt1", kind: "pad", pin: "2", net: "DGND", label: "Custom2"}), true,
    "drcTies matches same-group pads structurally without 'Pad ' label prefix");
  assert.equal(dt.skip({id: "nt1", kind: "pad", pin: "1", net: "AGND", label: "Custom1"}, {id: "nt1", kind: "pad", pin: "3", net: "V1", label: "Custom3"}), false,
    "drcTies isolates separate netTieGroups");
  assert.equal(dt.skip({id: "nt1", kind: "pad", pin: "1", net: "AGND", label: "Custom1"}, {id: "other", kind: "track", net: "DGND", label: "Track"}), false,
    "drcTies never treats a pad with custom label as bridge copper");
  // Multi-group shared-net and unnetted bridges carry explicit tieGroups from partShapes.
  const mgDef = {id: "nt-mg", name: "NT", netTie: true, netTieGroups: [["1", "2"], ["3", "4"]], footprint: {pads: [
    {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "3", x: -1, y: 5, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "4", x: 1, y: 5, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
  ], shapes: [
    {kind: "poly", layer: "Top", fill: true, points: [[-1, -0.2], [1, -0.2], [1, 0.2], [-1, 0.2]]},
    {kind: "poly", layer: "Top", fill: true, points: [[-1, 4.8], [1, 4.8], [1, 5.2], [-1, 5.2]]},
  ]}};
  const mgPart = {id: "nt-mg1", kind: "part", def: "nt-mg", ref: "NT2", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {1: "AGND", 2: "DGND", 3: "AGND", 4: "PGND"}};
  const mgBoard = {id: "b-mg", kind: "pcb", items: [mgPart]}, mgDefs = new Map([["nt-mg", mgDef]]);
  const [s0, s1] = WaffleLandContours.partShapes(mgPart, mgDefs, mgBoard);
  const mgDt = WaffleNetTies.drcTies(mgBoard, mgDefs);
  assert.equal(mgDt.skip({id: "nt-mg1", item: s0, net: s0.net}, {id: "ext", kind: "track", net: "PGND"}), false, "group 0 bridge sharing AGND does not skip external PGND");
  assert.equal(mgDt.skip({id: "nt-mg1", item: s0, net: s0.net}, {id: "nt-mg1", kind: "pad", pin: "4", net: "PGND"}), false, "group 0 bridge does not skip group 1 pad 4");
  assert.equal(mgDt.skip({id: "nt-mg1", item: s1, net: s1.net}, {id: "ext", kind: "track", net: "PGND"}), true, "group 1 bridge allows external PGND");
  // Unnetted group 1 bridge stays isolated from group 0's bridgeNet.
  const unPart = {...mgPart, id: "nt-un", pinNets: {1: "AGND", 2: "DGND"}};
  const unBoard = {id: "b-un", kind: "pcb", items: [unPart]};
  const [, u1] = WaffleLandContours.partShapes(unPart, mgDefs, unBoard);
  const unDt = WaffleNetTies.drcTies(unBoard, mgDefs);
  assert.equal(u1.net, undefined, "unnetted group 1 bridge does not inherit group 0 bridgeNet");
  assert.equal(unDt.skip({id: "nt-un", item: u1, net: ""}, {id: "nt-un", kind: "pad", pin: "3", net: ""}), true, "unnetted group 1 bridge skips its own pad 3");
  assert.equal(unDt.skip({id: "nt-un", item: u1, net: ""}, {id: "ext", kind: "track", net: "DGND"}), false, "unnetted group 1 bridge does not skip external DGND");
}
console.log("net ties: library, connectivity, ratsnest, DRC and ERC OK");
