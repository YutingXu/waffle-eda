"use strict";
// Generic assemblies: stored rows (docs/format-2.md), W3 (through-hole two ends), W6 (stays empty & grouped
// contact-open), W5 (made / bought / none & partIsBoard), W2 (joint statements opens/at/play & proposeJoint),
// W10 (mounting holes hint & multi-connection seat), W11 refusal, and shared WaffleFindings/WaffleWaivers parity.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs"), N = require("../support/nested-demo.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["stackup-materials", "impedance", "viastack", "ipc2581", "panel", "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step",
  "part-models", "kicad-export", "project-rules", "findings", "waivers", "checks", "assembly-findings", "assembly-cable-route", "assembly-cable-sheet", "assembly-fit", "assembly-build", "assembly-release", "format-2-model"]) {
  require(appFile(m + ".js"));
}

const A = globalThis.Waffle, S = globalThis.WaffleAssembly, Rows = globalThis.WaffleAssemblyRows;
const T = globalThis.WaffleAssemblyTree, Fit = globalThis.WaffleAssemblyFit, X = globalThis.WaffleAssemblyRelease;
const AF = globalThis.WaffleAssemblyFindings, W = globalThis.WaffleWaivers, V = globalThis.WaffleVariants;
const {boardOf, idOf, faceOf, contact, publish, load, reopen} = D, copy = v => JSON.parse(JSON.stringify(v)), uuid = () => globalThis.WaffleUUID.next();
const rect = (w, h) => [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
const near = (a, b, e = 1e-3, msg = "") => assert.ok(Math.abs(a - b) <= e, msg + " expected " + b + " got " + a);

const block = (name, w, h, z1, pads = ["1"], z0 = 0) => {
  const def = D.component(name, pads);
  def.footprint.bodies3d = [{type: "extruded", side: "Top", ownerSide: "Top", minZ: z0, maxZ: z1, sourceRecord: "body", rings: [rect(w, h)]}];
  return def;
};
const part = (def, ref, x, y, pinNets = {}, more = {}) => ({...D.placed(def, ref, x, y, pinNets), ...more});
const board = (name, items, library = [], size = [40, 30]) => {
  const p = D.project(name, items, library);
  boardOf(p).outline = [[0, 0], [size[0], 0], size, [0, size[1]]];
  return p;
};
const hole = (x, y, d = 3.2) => ({id: uuid(), kind: "pad", number: "", x, y, w: d, h: d, drill: d, shape: "round", layer: "Multi", net: "", plated: false});
const thPad = (def, idx = 0) => Object.assign(def.footprint.pads[idx], {w: 1.8, h: 1.8, drill: 1, layer: "Multi", shape: "round", plated: true});

function makeProduct(list) {
  const p = A.project("Product"), owners = [...new Set(list.map(x => x.owner))];
  for (const x of list) S.edit(p, {op: "add_board", name: x.name, project: D.about(x.owner), pcb: boardOf(x.owner).id, revision: x.revision ?? "working", variant: x.variant ?? null,
    ...(x.supply && {supply: x.supply}), ...(x.bought && {bought: x.bought}), ...(x.empty && {empty: x.empty})});
  const id = name => idOf(p, "instance", name), of = name => list.find(x => x.name === name).owner;
  return {
    p, id, owners, children: () => load(p, owners),
    place(name, at, turn = [0, 0, 0], on = null, datum = null) { S.edit(p, {op: "place", instance: id(name), pose: {datum, on: on && {instance: id(on[0]), contact: on[1]}, at, turn}}); return this; },
    connect(name, a, b, more = {}) {
      const [fa, fb] = [a, b].map(([n, f]) => faceOf(of(n), f));
      const pins = more.pins !== undefined ? more.pins : fa.contacts.filter(c => fb.contacts.some(y => y.name === c.name)).map(c => ({from: c.id, to: fb.contacts.find(y => y.name === c.name).id}));
      S.edit(p, {op: "connect", name, from: [id(a[0]), fa.id], to: [id(b[0]), fb.id], ...more, pins});
      return idOf(p, "mate", name);
    },
    joint(boardName, faceName, {opens, at, play, source}) {
      const f = faceOf(of(boardName), faceName);
      S.edit(p, {op: "set_connector", on: [id(boardName), f.id], kind: "joint", opens, at, play, ...(source && {source})}, this.children());
      return this;
    },
    seat(mate, opts) { const pose = Fit.seat(p, this.children(), mate, opts); S.edit(p, {op: "place", instance: opts?.instance ?? S.read(p).mates.get(mate).to[0], pose}); return pose; },
    report(opts) { return S.report(p, this.children(), opts); },
    fit(opts) { return Fit.clearance(p, this.children(), opts); },
    eval(opts) { return AF.evaluate(p, this.children(), opts); }
  };
}

// ================================================================== 1. Stored rows (§6) & W11 refusal
{
  const def = block("J", 4, 4, 2, ["1", "2"]), bA = board("A", [part(def, "J1", 10, 10, {1: "S1", 2: "S2"})], [def]);
  const bB = board("B", [part(def, "J1", 10, 10, {1: "S1", 2: "S2"})], [def]);
  publish(bA, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(bA).items[0].id, n)));
  publish(bB, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(bB).items[0].id, n)));
  const q = makeProduct([{name: "A", owner: bA, supply: "bought", bought: {comment: "Bought Mod", mpn: "BM-1", manufacturer: "Acme"}, empty: ["J1"]}, {name: "B", owner: bB}]);
  const mEmpty = q.connect("StandOff", ["A", "J1"], ["B", "J1"], {pins: []});
  q.joint("A", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1], ref: [1, 0, 0]}, at: 1.5, play: {nearer: 0.2, farther: 0.3, beside: 0.1, bend: 2}});

  // Loose part with W8 fields (on, pose, thickness, body) + harness with W9 length + kind:"table" cable
  S.edit(q.p, {op: "add_part", name: "Interposer", quantity: 1, part: {comment: "3mm interposer", mpn: "INT-3"}, on: mEmpty,
    pose: {datum: null, on: null, at: [10, -10, 2], turn: [0, 0, 0]}, thickness: 3, body: {shape: "box", size: [6, 6, 3]}});
  const mHar = q.connect("Lead", ["A", "J1"], ["B", "J1"], {harness: {name: "Wire", length: 120, parts: []}});
  const e1 = uuid(), e2 = uuid();
  S.edit(q.p, {op: "connect_cable", name: "T1", cable: {name: "Tab1", kind: "table", supply: "ready", ends: [{id: e1, along: 0}, {id: e2, along: 80}],
    wires: [{[e1]: "1", [e2]: "2"}, {[e1]: "2", [e2]: "1"}]}, plugs: [{on: [q.id("A"), faceOf(bA, "J1").id]}, {on: [q.id("B"), faceOf(bB, "J1").id]}]}, q.children());

  // Round-trip through Format 2 preserves every row cleanly; older Waffle 0.8.9 keeps unknown project settings untouched.
  const rt = reopen(q.p);
  assert.equal(globalThis.WaffleFormat2Model.createManifest(q.p).header.formatVersion, "2.0");
  assert.deepEqual(Rows.read(rt).problems, []);
  const r = S.report(rt, load(rt, q.owners));
  assert.equal(r.rows.filter(x => x.mate === mEmpty).length, 0, "pins: [] means stand opposite, not joined");
  assert.equal(r.wires.length, 2, "W9 table cable produces 2 wires");
  assert.equal(r.cables[0].judged.state, "right", "W9 table cable judged cleanly");
  assert.equal(r.notChecked, undefined, "W8 and W9 are now judged, not left unjudged");
  const ev = AF.evaluate(rt, load(rt, q.owners));
  assert.ok(ev.fit, "placed loose part triggers space evaluation cleanly");

  // Unknown enum/field values read as "newer", damaged values as "damaged".
  const stateOf = mut => { const c = copy(q.p); mut(c); return Rows.read(c).problems.map(x => x.reason); };
  const srcKey = Object.keys(q.p).find(k => q.p[k]?.type === "source"), partKey = Object.keys(q.p).find(k => q.p[k]?.type === "part");
  const mateKey = "assembly." + mEmpty, faceKey = Object.keys(q.p).find(k => k.startsWith("interface."));
  assert.deepEqual(stateOf(c => { c[srcKey].supply = "leased"; }), ["newer"]);
  assert.deepEqual(stateOf(c => { c[mateKey].partIsBoard = "middle"; }), ["newer"]);
  assert.deepEqual(stateOf(c => { c[partKey].body.shape = "torus"; }), ["newer"]);
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].states[0].extra = 1; }), ["newer"]);
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].states[2].twist = 5; }), ["newer"]);
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].states[0].dir = [0, 0, 0]; }), ["damaged"]);
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].states[2].bend = 200; }), ["damaged"]);
  assert.deepEqual(stateOf(c => { c["assembly." + mHar].harness.length = -5; }), ["damaged"]);
  assert.deepEqual(stateOf(c => { c["assembly." + mHar].partIsBoard = "from"; }), ["damaged"], "partIsBoard rejected with harness");

  // W11 refusal: connecting a board to itself is refused cleanly everywhere.
  const fa = faceOf(bA, "J1");
  assert.throws(() => S.edit(q.p, {op: "connect", name: "Self", from: [q.id("A"), fa.id], to: [q.id("A"), fa.id], pins: [{from: fa.contacts[0].id, to: fa.contacts[1].id}]}),
    /cannot be connected to itself.*not supported/);
  assert.throws(() => S.edit(q.p, {op: "set", id: mEmpty, values: {to: [q.id("A"), fa.id]}}), /cannot be connected to itself/);
  assert.throws(() => S.edit(q.p, {op: "copy_pairing", mate: mHar, to: [{from: [q.id("A"), fa.id], to: [q.id("A"), fa.id]}]}, q.children()), /cannot be connected to itself/);
  assert.throws(() => S.edit(q.p, {op: "connect_cable", name: "SelfCab", cable: {kind: "ribbon", ways: 6, pitch: 1.27, ends: [{}, {}]}, plugs: [{on: [q.id("A"), fa.id]}, {on: [q.id("A"), fa.id]}]}, q.children()),
    /cannot connect a board to itself.*not supported/);
  assert.deepEqual(stateOf(c => { c[mateKey].to = [...c[mateKey].from]; }), ["newer"], "future self-connection reads as newer (read-only), not damaged");
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].kind = "coax"; }), ["newer"], "unknown connector kind reads as newer");
  assert.deepEqual(stateOf(c => { c[faceKey].connectors[0].states.push({}); }), ["newer"], "extended joint states tuple reads as newer");
  assert.deepEqual(stateOf(c => { c[srcKey].project.name = "Board A"; }), [], "source.project.name is accepted per format-2.md");
  assert.ok(q.p[faceKey].for && !q.p[faceKey].info?.interface, "product-side connector statement carrier uses explicit `for` field, not info.interface");
}

// ================================================================== 2. W3 (Through-hole plated pin has two ends)
{
  const makeTH = (name, net) => {
    const def = block("Stack", 2, 2, 2, ["1", "2"]);
    thPad(def, 0); thPad(def, 1);
    const p = board(name, [part(def, "J1", 10, 10, {1: net, 2: "GND"})], [def]);
    publish(p, "Bus", ["1", "2"].map(n => contact("P" + n, "", boardOf(p).items[0].id, n)));
    return p;
  };
  const b0 = makeTH("Bot", "SIG"), b1 = makeTH("Mid", "SIG"), b2 = makeTH("Top", "SIG"), b3 = makeTH("Extra", "SIG");
  // Stack of 3 boards through plated holes (Bot <-> Mid <-> Top): 0 contact-twice!
  const stack = makeProduct([{name: "Bot", owner: b0}, {name: "Mid", owner: b1}, {name: "Top", owner: b2}]);
  stack.connect("Low", ["Bot", "Bus"], ["Mid", "Bus"]);
  stack.connect("High", ["Mid", "Bus"], ["Top", "Bus"]);
  assert.deepEqual(stack.report().findings.filter(f => f.kind === "contact-twice"), [], "through-hole stack-through allows 1 per side");
  // Place Bot below Mid (-10 mm) and Top above Mid (+10 mm): 3D sides are opposite -> still 0 contact-twice!
  stack.place("Mid", [0, 0, 0]).place("Bot", [0, 0, -10]).place("Top", [0, 0, 10]);
  assert.deepEqual(stack.fit().findings.filter(f => f.kind === "contact-twice"), [], "opposite 3D sides of through-hole are clean");
  // Move Bot onto the SAME side as Top (+8 mm above Mid) -> 3D check catches same-side contact-twice!
  stack.place("Bot", [0, 0, 8]);
  const sameSide = stack.fit().findings.filter(f => f.kind === "contact-twice");
  assert.equal(sameSide.length, 2, "two boards on top side of through-hole emit contact-twice");
  assert.ok(sameSide.every(f => f.reason === "same-side" && /top side at once/.test(f.text)));
  // Waiver on 3D same-side contact-twice holds cleanly!
  const vSame = AF.finding(sameSide[0]), wSame = W.waive(stack.p, vSame, {note: "Test dual top"});
  assert.equal(W.match(stack.p, [vSame]).waived.length, 1);
  assert.equal(W.match(stack.p, [vSame]).states.get(wSame.id), "holds");

  // Star of 3 boards on Mid's through-hole pin -> contact-twice Error!
  const star = makeProduct([{name: "Bot", owner: b0}, {name: "Mid", owner: b1}, {name: "Top", owner: b2}, {name: "Extra", owner: b3}]);
  star.connect("M1", ["Mid", "Bus"], ["Bot", "Bus"]);
  star.connect("M2", ["Mid", "Bus"], ["Top", "Bus"]);
  star.connect("M3", ["Mid", "Bus"], ["Extra", "Bus"]);
  const starF = star.report().findings.filter(f => f.kind === "contact-twice");
  assert.equal(starF.length, 2, "star of 3 boards on 2 through-hole pins emits 2 contact-twice errors");
  assert.ok(starF.every(f => /touches 3 contacts at once/.test(f.text)));

  // Valid 3-board stack-through bus with a +Z joint statement on Mid: 0 false contact-twice in report() & opposite-side fit(),
  // 3D checkThroughHoleSides catches same-side without duplicating keys, and checks:["assembly.contact-twice"] runs 3D checks!
  const jDef = block("J", 2, 2, 2, ["1", "2"]); thPad(jDef, 0); thPad(jDef, 1);
  const jMid = board("JMid", [part(jDef, "J1", 10, 10, {1: "S", 2: "GND"})], [jDef], [30, 30]);
  publish(jMid, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(jMid).items[0].id, n)));
  const jTop = makeTH("JTop", "S"), jBot = makeTH("JBot", "S");
  const jStack = makeProduct([{name: "Mid", owner: jMid}, {name: "Top", owner: jTop}, {name: "Bot", owner: jBot}]);
  jStack.connect("U1", ["Mid", "J1"], ["Top", "Bus"]);
  jStack.connect("U2", ["Mid", "J1"], ["Bot", "Bus"]);
  jStack.joint("Mid", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {}});
  assert.deepEqual(jStack.report().findings.filter(f => f.kind === "contact-twice"), [], "valid stack-through bus with +Z joint statement emits 0 false contact-twice in report()");
  jStack.place("Mid", [0, 0, 0]).place("Bot", [0, 0, -10]).place("Top", [0, 0, 10]);
  assert.deepEqual(jStack.fit().findings.filter(f => f.kind === "contact-twice"), [], "opposite-side 3-board stack with +Z joint statement emits 0 contact-twice in 3D");
  jStack.place("Bot", [0, 0, 8]);
  const jEval = jStack.eval();
  const jTwice = jEval.raw.filter(f => f.kind === "contact-twice");
  assert.equal(jTwice.length, 2, "same-side 3D emits 2 contact-twice with no duplicate keys");
  assert.equal(new Set(jTwice.map(f => f.key)).size, 2, "no duplicate contact-twice keys");
  const chkTwice = globalThis.WaffleChecks.headless("check", {checks: ["assembly.contact-twice"]}, {project: () => jStack.p, children: jStack.children()});
  assert.equal(chkTwice.items.length, 2, "checks:['assembly.contact-twice'] runs 3D checkThroughHoleSides");
  // Also verify checks:["assembly.contact-twice"] without any joint statement catches 3D same-side (1 active + 1 waived)!
  const chkNoJoint = globalThis.WaffleChecks.headless("check", {checks: ["assembly.contact-twice"], include_waived: true}, {project: () => stack.p, children: stack.children()});
  assert.equal(chkNoJoint.items.length, 2, "checks:['assembly.contact-twice'] catches 3D same-side without joint statements");
  assert.equal(chkNoJoint.waived, 1);

  // Surface land still allows only 1 touch!
  const makeSMD = name => {
    const p = board(name, [{...D.land("1", 10, 10, "SIG"), layer: "Top"}]);
    publish(p, "Pad", [contact("P1", "", boardOf(p).items[0].id)]);
    return p;
  };
  const smd = makeProduct([{name: "A", owner: makeSMD("A")}, {name: "B", owner: makeSMD("B")}, {name: "C", owner: makeSMD("C")}]);
  smd.connect("M1", ["A", "Pad"], ["B", "Pad"]);
  smd.connect("M2", ["A", "Pad"], ["C", "Pad"]);
  assert.equal(smd.report().findings.filter(f => f.kind === "contact-twice").length, 1, "surface land still allows only 1");
}

// ================================================================== 3. W6 ("stays empty" & grouped contact-open)
{
  const makeConn = (name, count, prefix = "S") => {
    const items = Array.from({length: count}, (_, i) => ({...D.land(String(i + 1), 2 + (i % 20) * 1.5, 2 + Math.floor(i / 20) * 1.5, prefix + (i + 1)), layer: "Top"}));
    const p = board(name, items, [], [40, 30]);
    publish(p, "FMC", items.map((it, i) => contact("P" + (i + 1), "", it.id)));
    return p;
  };
  const carrier = makeConn("Carrier", 160), lpc = makeConn("LPC", 124);
  // Empty 160-pin slot: ONE finding, not 160!
  const emptySlot = makeProduct([{name: "Carrier", owner: carrier}]);
  const fEmpty = emptySlot.report().findings.filter(f => f.kind === "contact-open");
  assert.equal(fEmpty.length, 1, "160 unmated contacts collapse to 1 finding per connector");
  assert.equal(fEmpty[0].severity, "Error");
  assert.equal(fEmpty[0].text, "Carrier: 0 of 160 contacts have a partner.");

  // Mark "FMC" as staying empty -> 0 findings (stored fact, not a finding)!
  S.edit(emptySlot.p, {op: "set", id: emptySlot.id("Carrier"), values: {empty: ["FMC"]}});
  assert.deepEqual(emptySlot.report().findings.filter(f => f.kind === "contact-open"), [], "stays empty suppresses contact-open cleanly");

  // Variant choice for "stays empty": Base requires FMC (Error), Lite marks FMC empty (0 findings)!
  const vLite = V.create(emptySlot.p, {name: "Lite"}).id;
  S.edit(emptySlot.p, {op: "set", id: emptySlot.id("Carrier"), values: {empty: null}});
  S.edit(emptySlot.p, {op: "choose", id: emptySlot.id("Carrier"), variant: vLite, values: {empty: ["FMC"]}});
  assert.equal(emptySlot.report({variant: null}).findings.filter(f => f.kind === "contact-open").length, 1);
  assert.deepEqual(emptySlot.report({variant: vLite}).findings.filter(f => f.kind === "contact-open"), []);

  // Partially mated FMC (124 of 160 partnered; partner LPC has 0 unmated contacts -> Hint, not Error!)
  const fmc = makeProduct([{name: "Carrier", owner: carrier}, {name: "LPC", owner: lpc}]);
  fmc.connect("FMC", ["Carrier", "FMC"], ["LPC", "FMC"]);
  const fPartial = fmc.report().findings.filter(f => f.kind === "contact-open");
  assert.equal(fPartial.length, 1);
  assert.equal(fPartial[0].severity, "Hint", "contacts partner does not have are a Hint");
  assert.equal(fPartial[0].text, "Carrier: 124 of 160 contacts have a partner.");
  // Waiver on grouped contact-open holds, then turns stale when count changes (124 -> 120)!
  const vFmc = AF.finding(fPartial[0]), wFmc = W.waive(fmc.p, vFmc, {note: "LPC card on HPC carrier"});
  assert.equal(W.match(fmc.p, [vFmc]).states.get(wFmc.id), "holds");
  const mId = idOf(fmc.p, "mate", "FMC");
  S.edit(fmc.p, {op: "set", id: mId, values: {pins: fmc.p["assembly." + mId].pins.slice(0, 120)}});
  const fLess = fmc.report().findings.find(f => f.kind === "contact-open" && f.text.startsWith("Carrier:"));
  assert.equal(fLess.severity, "Error", "now partner LPC also has unmated contacts -> Error");
  assert.equal(fLess.text, "Carrier: 120 of 160 contacts have a partner.");
  assert.equal(W.match(fmc.p, [AF.finding(fLess)]).states.get(wFmc.id), "stale", "count change invalidates grouped contact-open waiver");

  // Nested module: parent marks published connector "stays empty" -> suppresses contact-open inside module!
  const innerBoard = makeConn("Inner", 8);
  const rInner = D.release(innerBoard, "A");
  const subMod = A.project("SubMod");
  const iIn = N.install(subMod, [innerBoard], "Inner", innerBoard, rInner);
  S.edit(subMod, {op: "publish", name: "Ext", on: [iIn, faceOf(innerBoard, "FMC").id]}, load(subMod, [innerBoard]));
  const rSub = D.release(subMod, "A");
  const topEmpty = A.project("TopEmpty");
  const iMod = N.install(topEmpty, [innerBoard, subMod], "Mod 1", subMod, rSub, {product: true});
  assert.equal(S.report(topEmpty, load(topEmpty, [innerBoard, subMod]), {variant: null}).findings.filter(f => f.kind === "contact-open").length, 1, "unmated published connector emits 1 contact-open in parent");
  S.edit(topEmpty, {op: "set", id: iMod, values: {empty: ["Ext"]}});
  assert.equal(S.report(topEmpty, load(topEmpty, [innerBoard, subMod]), {variant: null}).findings.filter(f => f.kind === "contact-open").length, 0, "parent empty on published connector suppresses contact-open");

  // Backplane with 4 empty 64-pin slots -> 4 findings, not 256!
  const bpItems = [];
  const bp = board("Backplane", [], [], [80, 40]);
  for (let slot = 1; slot <= 4; slot++) {
    const pads = Array.from({length: 64}, (_, i) => ({...D.land("S" + slot + "_" + (i + 1), slot * 15, 2 + i * 0.5, "N" + slot + "_" + i), layer: "Top"}));
    boardOf(bp).items.push(...pads);
    publish(bp, "Slot " + slot, pads.map((it, i) => contact("P" + (i + 1), "", it.id)));
  }
  const rack = makeProduct([{name: "BP", owner: bp}]);
  assert.equal(rack.report().findings.filter(f => f.kind === "contact-open").length, 4, "4 empty 64-pin slots -> 4 findings");
  S.edit(rack.p, {op: "set", id: rack.id("BP"), values: {empty: ["Slot 1", "Slot 2", "Slot 3", "Slot 4"]}});
  assert.equal(rack.report().findings.filter(f => f.kind === "contact-open").length, 0);
}

// ================================================================== 4. W5 (Made / bought / none & partIsBoard)
{
  const rDef = block("R", 2, 1, 0.5, ["1", "2"]), modFoot = block("ESP32", 12, 10, 3, ["1", "2"]);
  const obsDef = block("Wall", 2, 2, 5, ["1"]);
  const host = board("Host", [part(modFoot, "M1", 15, 15, {1: "TX", 2: "GND"}), part(rDef, "R1", 5, 5, {1: "TX", 2: "GND"}), part(obsDef, "W1", 32, 15, {1: "GND"})], [modFoot, rDef, obsDef], [40, 30]);
  publish(host, "ModPads", ["1", "2"].map(n => contact("P" + n, "", boardOf(host).items[0].id, n)));
  const rHost = D.release(host, "A");

  // Bought child module (working/unreleased, has internal R99 that should NOT be expanded into BOM!)
  const mod = board("ESP32Mod", [{...D.land("1", 5, 5, "TX"), layer: "Bottom"}, {...D.land("2", 7, 5, "GND"), layer: "Bottom"}, part(rDef, "R99", 8, 8, {1: "TX", 2: "GND"})], [rDef], [12, 10]);
  publish(mod, "Cast", [contact("P1", "", boardOf(mod).items[0].id), contact("P2", "", boardOf(mod).items[1].id)]);
  // Reference-only foreign board (supply: "none", working/unreleased, has R88 that should NOT be ordered or bought!)
  const foreign = board("Chassis", [part(rDef, "R88", 5, 5, {1: "GND", 2: "GND"})], [rDef], [50, 40]);

  const prod = makeProduct([
    {name: "Host", owner: host, revision: rHost},
    {name: "WiFi", owner: mod, revision: "working", supply: "bought", bought: {comment: "ESP32 WiFi module", mpn: "ESP32-WROOM", manufacturer: "Espressif"}},
    {name: "Chassis", owner: foreign, revision: "working", supply: "none"}
  ]);
  const mMount = prod.connect("SolderMod", ["Host", "ModPads"], ["WiFi", "Cast"], {partIsBoard: "from"});

  // Release ladder & report: neither bought nor none requires a release step!
  const lad = T.ladder(prod.p, prod.children());
  assert.equal(lad.ready, true, "bought and none boards do not block release ladder");
  assert.deepEqual(lad.steps, []);
  assert.deepEqual(prod.report().findings.filter(f => f.kind === "child-unreleased"), []);

  // Plan & Quantities: only Host gets a PCB order; WiFi is listed in Parts to buy; Host's M1 is NOT double-counted; Chassis is omitted!
  const pl = X.plan(prod.p, prod.children(), 5);
  assert.deepEqual(pl.jobs.map(j => j.name), ["Host"], "only made boards get PCB fab jobs");
  const qty = X.quantities(prod.p, prod.children(), 5);
  assert.deepEqual(qty.boards.map(b => [b.name, b.quantity]), [["Host", 5]]);
  const partMap = new Map(qty.parts.map(p => [p.comment || p.mpn, p]));
  assert.ok(partMap.has("ESP32 WiFi module"), "bought board listed in Parts to buy");
  assert.equal(partMap.get("ESP32 WiFi module").mpn, "ESP32-WROOM");
  assert.equal(partMap.get("ESP32 WiFi module").quantity, 5);
  assert.ok(!qty.parts.some(p => p.uses.some(u => u.refs?.includes("M1"))), "Host M1 is NOT double-counted when partIsBoard is set");
  assert.ok(!qty.parts.some(p => p.uses.some(u => u.refs?.includes("R99"))), "bought module internal R99 is NOT expanded");
  assert.ok(!qty.parts.some(p => p.uses.some(u => u.refs?.includes("R88"))), "supply: none board R88 is NOT listed");
  assert.ok(qty.parts.some(p => p.uses.some(u => u.refs?.includes("R1"))), "Host's own R1 IS counted");

  // 3D clearance: Host's M1 does NOT collide with the mounted WiFi board itself!
  prod.place("Host", [0, 0, 0]).place("Chassis", [100, 0, 0]);
  prod.seat(mMount, {height: 0});
  const fitClean = prod.fit({gap: 0});
  assert.deepEqual(fitClean.findings.filter(f => f.kind === "boards-collide"), [], "partIsBoard prevents self-collision between Host M1 and WiFi");
  // Move WiFi over Host's obstacle W1 -> W1 STILL collides!
  prod.place("WiFi", [28, -10, 2]);
  assert.ok(prod.fit({gap: 0}).findings.some(f => f.kind === "boards-collide" && f.ends.some(e => e.ref === "W1")), "other Host parts still collide with WiFi");

  // Release succeeds cleanly with bought & none boards at "working", and build.things records supply!
  const gate = X.gate(prod.p, prod.children(), {build: 1});
  const drcIds = gate.filter(g => g.status === "fail" && g.overridable).map(g => ({check: g.id, reason: "Fixture DRC"}));
  const rel = X.release(prod.p, prod.children(), {build: 1, date: "2026-12-28T00:00:00Z", overrides: drcIds});
  assert.equal(rel.ok, true);
  assert.ok(rel.record.build.things.some(t => t.supply === "bought" && t.bought?.mpn === "ESP32-WROOM"));
  assert.ok(rel.record.build.things.some(t => t.supply === "none"));

  // Build.compare() reports supply and bought MPN changes between releases!
  const prod2 = copy(prod.p);
  const wifiSrcId = [...S.read(prod2).sources.values()].find(s => s.supply === "bought").id;
  S.edit(prod2, {op: "set", id: wifiSrcId, values: {bought: {comment: "ESP32 WiFi module", mpn: "ESP32-S3", manufacturer: "Espressif"}}});
  const rel2 = X.release(prod2, load(prod2, prod.owners), {build: 1, date: "2026-12-28T01:00:00Z", overrides: drcIds});
  const diffMpn = globalThis.WaffleAssemblyBuild.compare(rel.record, rel2.record);
  assert.equal(diffMpn.lines.length, 1, "bought MPN change reported in Build.compare()");
  assert.equal(diffMpn.lines[0].change, "changed");
  assert.match(diffMpn.lines[0].before, /ESP32-WROOM/);
  assert.match(diffMpn.lines[0].after, /ESP32-S3/);

  // Nested frozen module containing a bought/none child at "working" does NOT block parent Tree.ladder() or gate!
  const carrierB = board("CarrierN", [part(rDef, "R1", 5, 5, {1: "S", 2: "GND"})], [rDef], [30, 20]);
  const rCarrier = D.release(carrierB, "A");
  const boughtSensor = board("BoughtSens", [part(rDef, "RS1", 5, 5, {1: "S", 2: "GND"})], [rDef], [15, 15]);
  const noneBracket = board("NoneBrk", [], [], [15, 15]);
  const sensorMod = A.project("SensorMod");
  N.install(sensorMod, [carrierB], "Carrier", carrierB, rCarrier);
  S.edit(sensorMod, {op: "add_board", name: "Sensor", project: D.about(boughtSensor), pcb: boardOf(boughtSensor).id, revision: "working", variant: null, supply: "bought", bought: {comment: "Bought Sensor", mpn: "SENS-1"}});
  S.edit(sensorMod, {op: "add_board", name: "Bracket", project: D.about(noneBracket), pcb: boardOf(noneBracket).id, revision: "working", variant: null, supply: "none"});
  const rSensorMod = D.release(sensorMod, "A");
  const topNestedBought = A.project("TopNestedBought");
  N.install(topNestedBought, [carrierB, boughtSensor, noneBracket, sensorMod], "Mod 1", sensorMod, rSensorMod, {product: true});
  const topKids = load(topNestedBought, [carrierB, boughtSensor, noneBracket, sensorMod]);
  const topLad = T.ladder(topNestedBought, topKids);
  assert.equal(topLad.ready, true, "frozen nested module with bought/none child at working does NOT block Tree.ladder()");
  assert.deepEqual(topLad.steps, []);
  const topGate = X.gate(topNestedBought, topKids, {build: 1});
  assert.ok(!topGate.some(g => g.kind === "child-unavailable"), "gate emits no child-unavailable/unpinned error");

  // Bought / not-supplied nested sub-assembly (pcb: null): NO internal PCB fab orders, NO expanded internal BOM, ONE Parts-to-buy line!
  const innerPcb = board("InnerPCB", [part(rDef, "R_INT", 5, 5, {1: "V", 2: "GND"})], [rDef], [20, 20]);
  const vendorBrick = A.project("VendorBrick");
  S.edit(vendorBrick, {op: "add_board", name: "Inner", project: D.about(innerPcb), pcb: boardOf(innerPcb).id, revision: "working", variant: null});
  const foreignSub = A.project("ForeignSub");
  S.edit(foreignSub, {op: "add_board", name: "Inner2", project: D.about(innerPcb), pcb: boardOf(innerPcb).id, revision: "working", variant: null});
  const topBrick = A.project("TopBrick");
  N.install(topBrick, [carrierB], "Host", carrierB, rCarrier);
  S.edit(topBrick, {op: "add_board", name: "Brick", project: D.about(vendorBrick), pcb: null, revision: "working", variant: null, supply: "bought", bought: {comment: "Vendor Power Brick", mpn: "VPB-1", manufacturer: "PowerCo"}});
  S.edit(topBrick, {op: "add_board", name: "Foreign", project: D.about(foreignSub), pcb: null, revision: "working", variant: null, supply: "none"});
  const brickKids = load(topBrick, [carrierB, innerPcb, vendorBrick, foreignSub]);
  assert.equal(T.ladder(topBrick, brickKids).ready, true);
  assert.deepEqual(S.report(topBrick, brickKids).findings.filter(f => f.kind === "child-unreleased"), [], "no child-unreleased on inner boards of bought/none sub-assemblies");
  const brickPlan = X.plan(topBrick, brickKids, 3);
  assert.deepEqual(brickPlan.jobs.map(j => j.name), ["CarrierN"], "bought/none sub-assembly generates NO internal PCB fab orders");
  const brickQty = X.quantities(topBrick, brickKids, 3);
  assert.deepEqual(brickQty.boards.map(b => b.name), ["CarrierN"]);
  assert.ok(!brickQty.parts.some(p => p.uses.some(u => u.refs?.includes("R_INT"))), "bought/none sub-assembly does NOT expand internal BOM");
  const vpbLine = brickQty.parts.find(p => p.mpn === "VPB-1");
  assert.ok(vpbLine && vpbLine.comment === "Vendor Power Brick" && vpbLine.quantity === 3, "bought sub-assembly emits one Parts-to-buy line");
  const brickGate = X.gate(topBrick, brickKids, {build: 3});
  const brickRel = X.release(topBrick, brickKids, {build: 3, date: "2026-12-28T02:00:00Z", overrides: brickGate.filter(g => g.status === "fail" && g.overridable).map(g => ({check: g.id, reason: "Fixture"}))});
  assert.equal(brickRel.ok, true, "release with bought/none nested sub-assemblies succeeds cleanly");
}

// ================================================================== 5. W2 (Joint statements: parallel, card-edge, angled, non-contact, unstated, proposeJoint)
{
  // (a) Parallel mezzanine (3 mm total = 1.5 + 1.5, play +/-0.2 mm): plug & mirror-image receptacle!
  const mezPlug = block("MezzPlug", 6, 3, 1.5, ["1", "2", "3", "4"]);
  mezPlug.footprint.pads = [{number: "1", x: -2, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}, {number: "2", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"},
    {number: "3", x: 2, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}, {number: "4", x: 2, y: 1, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}];
  const mezRec = block("MezzRec", 6, 3, 1.5, ["1", "2", "3", "4"]);
  mezRec.footprint.pads = [{number: "1", x: -2, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}, {number: "2", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"},
    {number: "3", x: 2, y: 0, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}, {number: "4", x: 2, y: -1, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}];
  const mHost = board("MHost", [part(mezPlug, "J1", 20, 15, {1: "A", 2: "B", 3: "C", 4: "D"})], [mezPlug], [40, 30]);
  const mMod = board("MMod", [part(mezRec, "J1", 10, 10, {1: "A", 2: "B", 3: "C", 4: "D"})], [mezRec], [20, 20]);
  publish(mHost, "J1", ["1", "2", "3", "4"].map(n => contact("P" + n, "", boardOf(mHost).items[0].id, n)));
  publish(mMod, "J1", ["1", "2", "3", "4"].map(n => contact("P" + n, "", boardOf(mMod).items[0].id, n)));

  const mz = makeProduct([{name: "Host", owner: mHost}, {name: "Mod", owner: mMod}]);
  const mateMz = mz.connect("Mez", ["Host", "J1"], ["Mod", "J1"]);
  mz.place("Host", [0, 0, 0]).place("Mod", [5, 0, 25]); // way off before joint statement

  // Without joint statement on part-mounted connectors: emit "Height not checked" Hint and NO false contact-apart!
  const unstated = mz.fit({gap: 0});
  assert.deepEqual(unstated.findings.filter(f => f.kind === "contact-apart"), [], "no false contact-apart without joint statement");
  const hHint = unstated.findings.find(f => f.kind === "fit-unchecked" && f.reason === "height");
  assert.ok(hHint && hHint.severity === "Hint" && /Height not checked/.test(hHint.text), "Height not checked hint emitted");

  // proposeJoint proposes vertical opening with 3D body height (1.5 mm) without changing anything!
  const prop = Fit.proposeJoint(mz.p, mz.children(), [mz.id("Host"), faceOf(mHost, "J1").id]);
  assert.equal(prop.proposal, true);
  assert.deepEqual(prop.states[0].dir, [0, 0, 1]);
  near(prop.states[1], 1.5, 0.05, "proposeJoint reads 3D body height");

  // Now store joint statements on both halves (1.5 + 1.5 = 3.0 mm nominal, play 0.2 mm).
  mz.joint("Host", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.1, farther: 0.1, beside: 0.1, bend: 1}});
  mz.joint("Mod", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.1, farther: 0.1, beside: 0.1, bend: 1}});
  // Second proposeJoint on another instance of Host recognizes equal seen!
  const mHost2 = makeProduct([{name: "H1", owner: mHost}, {name: "H2", owner: mHost}]);
  mHost2.joint("H1", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.1, farther: 0.1, beside: 0.1, bend: 1}});
  const propReuse = Fit.proposeJoint(mHost2.p, mHost2.children(), [mHost2.id("H2"), faceOf(mHost, "J1").id]);
  assert.match(propReuse.source, /Said before/);

  // Seat at exact nominal 3.0 mm -> 0 findings! Mating connector bodies allowed to touch/interpenetrate without boards-collide!
  mz.seat(mateMz);
  assert.deepEqual(mz.fit({gap: 0}).findings, [], "seated mezzanine with joint statements is clean");

  // Wrong heights caught as ONE grouped contact-apart Error (far & near) with while-not-worse waiver!
  const basePose = copy(S.read(mz.p).instances.get(mz.id("Mod")).pose);
  S.edit(mz.p, {op: "place", instance: mz.id("Mod"), pose: {...basePose, at: [basePose.at[0], basePose.at[1], basePose.at[2] + 3]}});
  const farF = mz.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart");
  assert.equal(farF.length, 1);
  assert.equal(farF[0].reason, "far");
  assert.ok(Math.abs(farF[0].values[0] - 3) < 0.05);
  // Waive at +3 mm, nudge closer (+2 mm -> holds!), pull farther (+5 mm -> stale!)
  const vFar3 = AF.finding(farF[0]), wFar = W.waive(mz.p, vFar3, {note: "3mm gap"});
  S.edit(mz.p, {op: "place", instance: mz.id("Mod"), pose: {...basePose, at: [basePose.at[0], basePose.at[1], basePose.at[2] + 2]}});
  assert.equal(W.match(mz.p, [AF.finding(mz.fit({gap: 0}).findings.find(f => f.kind === "contact-apart"))]).states.get(wFar.id), "holds", "better axial distance holds");
  S.edit(mz.p, {op: "place", instance: mz.id("Mod"), pose: {...basePose, at: [basePose.at[0], basePose.at[1], basePose.at[2] + 5]}});
  assert.equal(W.match(mz.p, [AF.finding(mz.fit({gap: 0}).findings.find(f => f.kind === "contact-apart"))]).states.get(wFar.id), "stale", "worse axial distance turns stale");

  // Too close (2.5 mm instead of 3.0 mm -> 0.5 mm too close > 0.2 mm play)
  S.edit(mz.p, {op: "place", instance: mz.id("Mod"), pose: {...basePose, at: [basePose.at[0], basePose.at[1], basePose.at[2] - 0.5]}});
  assert.equal(mz.fit({gap: 0}).findings.find(f => f.kind === "contact-apart")?.reason, "near");

  // Mirrored/turned 180° around the connector center at exact height -> caught as "mirrored"!
  const Mmod = Fit.poses(mz.p, mz.children()).matrices.get(mz.id("Mod"));
  // Place Mod centered at Host's J1 (20, -15) but rotated 180° about Z (same height and connector center, pins reversed!)
  S.edit(mz.p, {op: "place", instance: mz.id("Mod"), pose: {datum: null, on: null, at: [30, -5, Mmod[14] + 0.5], turn: [180, 0, 180]}});
  assert.equal(mz.fit({gap: 0}).findings.find(f => f.kind === "contact-apart")?.reason, "mirrored");

  // (b) Card-edge / PCIe / AMC (90° upright card sliding into vertical socket, with socket pad fanout)
  const sockDef = block("Slot", 4, 14, 8, ["1", "2", "3", "4"]);
  sockDef.footprint.pads = [{number: "1", x: -1.5, y: -4, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: -1.5, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"},
    {number: "3", x: -1.5, y: 4, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "4", x: 1.5, y: 4, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}];
  const cardDef = D.component("Fingers", ["1", "2", "3", "4"]);
  cardDef.componentKind = "mechanical"; // bare edge fingers, no body
  cardDef.footprint.pads = [{number: "1", x: 0, y: -4, w: 1, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: 0, y: 0, w: 1, h: 0.6, layer: "Top", shape: "rect"},
    {number: "3", x: 0, y: 4, w: 1, h: 0.6, layer: "Top", shape: "rect"}, {number: "4", x: 0, y: 4, w: 1, h: 0.6, layer: "Bottom", shape: "rect"}];
  const pcieHost = board("PCIeHost", [part(sockDef, "J1", 20, 15, {1: "A", 2: "B", 3: "C", 4: "D"})], [sockDef], [40, 30]);
  const pcieCard = board("PCIeCard", [part(cardDef, "E1", 0.5, 10, {1: "A", 2: "B", 3: "C", 4: "D"})], [cardDef], [25, 20]);
  publish(pcieHost, "Slot", ["1", "2", "3", "4"].map(n => contact("P" + n, "", boardOf(pcieHost).items[0].id, n)));
  publish(pcieCard, "Edge", ["1", "2", "3", "4"].map(n => ({...contact("P" + n, "", boardOf(pcieCard).items[0].id, n), land: true})));
  const pcie = makeProduct([{name: "Host", owner: pcieHost}, {name: "Card", owner: pcieCard}]);
  const matePcie = pcie.connect("PCIe", ["Host", "Slot"], ["Card", "Edge"]);
  pcie.place("Host", [0, 0, 0]);
  // Socket opens upward (+Z) at z=4 inside slot; Card edge opens toward -X along board edge!
  pcie.joint("Host", "Slot", {opens: {at: [0, 0, 4], dir: [0, 0, 1], ref: [0, 1, 0]}, at: 0, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
  pcie.joint("Card", "Edge", {opens: {at: [0, 0, 0], dir: [-1, 0, 0], ref: [0, 1, 0]}, at: 0, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
  pcie.seat(matePcie);
  const pcieM = Fit.poses(pcie.p, pcie.children()).matrices.get(pcie.id("Card"));
  // Assert true 90° upright orientation with 0° tilt (card +X points up along +Z, card +Y along +Y, card +Z horizontal along -X)!
  near(pcieM[0], 0, 1e-4, "PCIe cardX.x"); near(pcieM[1], 0, 1e-4, "PCIe cardX.y"); near(pcieM[2], 1, 1e-4, "PCIe cardX.z upright");
  near(pcieM[4], 0, 1e-4, "PCIe cardY.x"); near(pcieM[5], 1, 1e-4, "PCIe cardY.y"); near(pcieM[6], 0, 1e-4, "PCIe cardY.z");
  near(pcieM[8], -1, 1e-4, "PCIe cardZ.x horizontal"); near(pcieM[9], 0, 1e-4, "PCIe cardZ.y"); near(pcieM[10], 0, 1e-4, "PCIe cardZ.z");
  const pcieFit = pcie.fit({gap: 0});
  assert.deepEqual(pcieFit.findings, [], "seated 90° card-edge has 0 false contact-apart and 0 false socket-card collision");
  // Pull AMC/PCIe card 3 mm out along +Z -> measured as 3 mm!
  const pciePose = copy(S.read(pcie.p).instances.get(pcie.id("Card")).pose);
  S.edit(pcie.p, {op: "place", instance: pcie.id("Card"), pose: {...pciePose, at: [pciePose.at[0], pciePose.at[1], pciePose.at[2] + 3]}});
  const amcOut = pcie.fit({gap: 0}).findings.find(f => f.kind === "contact-apart");
  assert.ok(amcOut && amcOut.reason === "far");
  near(amcOut.values[0], 3, 0.05, "3 mm partial insertion measured as 3 mm");
  // Mirrored card-edge slot (pin pairing reversed on the same 90° seated pose) -> caught as "mirrored"!
  const pcieMir = copy(pcie.p), origPins = pcieMir["assembly." + matePcie].pins;
  S.edit(pcieMir, {op: "place", instance: pcie.id("Card"), pose: pciePose});
  S.edit(pcieMir, {op: "set", id: matePcie, values: {pins: origPins.map((p, k) => ({from: p.from, to: origPins[origPins.length - 1 - k].to}))}});
  assert.equal(Fit.clearance(pcieMir, load(pcieMir, pcie.owners)).findings.find(f => f.kind === "contact-apart")?.reason, "mirrored", "mirrored 90° card-edge slot caught");

  // (b1b) Horizontal asymmetric double-sided edge connectors: M.2 Key A+E (30 Top + 29 Bottom) and USB-C (12 Top + 10 Bottom)
  const testEdgeHorizontal = (label, nTop, nBot, pitch) => {
    const names = [...Array.from({length: nTop}, (_, i) => "T" + (i + 1)), ...Array.from({length: nBot}, (_, i) => "B" + (i + 1))];
    const sDef = block(label + "Sock", 6, Math.max(nTop, nBot) * pitch + 4, 4.5, names);
    sDef.footprint.pads = [
      ...Array.from({length: nTop}, (_, i) => ({number: "T" + (i + 1), x: 1, y: (i - (nTop - 1) / 2) * pitch, w: 0.3, h: 0.3, layer: "Top", shape: "rect"})),
      ...Array.from({length: nBot}, (_, i) => ({number: "B" + (i + 1), x: -1, y: (i - (nTop - 1) / 2) * pitch, w: 0.3, h: 0.3, layer: "Top", shape: "rect"}))
    ];
    const cDef = D.component(label + "Edge", names); cDef.componentKind = "mechanical";
    cDef.footprint.pads = [
      ...Array.from({length: nTop}, (_, i) => ({number: "T" + (i + 1), x: 0, y: (i - (nTop - 1) / 2) * pitch, w: 1, h: 0.3, layer: "Top", shape: "rect"})),
      ...Array.from({length: nBot}, (_, i) => ({number: "B" + (i + 1), x: 0, y: (i - (nTop - 1) / 2) * pitch, w: 1, h: 0.3, layer: "Bottom", shape: "rect"}))
    ];
    const nets = Object.fromEntries(names.map(n => [n, "N_" + n]));
    const hB = board(label + "Host", [part(sDef, "J1", 35, 20, nets)], [sDef], [40, 40]);
    const cB = board(label + "Card", [part(cDef, "E1", 0.5, 20, nets)], [cDef], [30, 40]);
    publish(hB, "Slot", names.map(n => contact(n, "", boardOf(hB).items[0].id, n)));
    publish(cB, "Edge", names.map(n => ({...contact(n, "", boardOf(cB).items[0].id, n), land: true})));
    const ep = makeProduct([{name: "Host", owner: hB}, {name: "Card", owner: cB}]);
    const em = ep.connect(label, ["Host", "Slot"], ["Card", "Edge"]);
    ep.place("Host", [0, 0, 0]);
    ep.joint("Host", "Slot", {opens: {at: [3, 0, 3.0], dir: [1, 0, 0], ref: [0, 1, 0]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
    ep.joint("Card", "Edge", {opens: {at: [0, 0, 0], dir: [-1, 0, 0], ref: [0, 1, 0]}, at: 0, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
    ep.seat(em);
    const cm = Fit.poses(ep.p, ep.children()).matrices.get(ep.id("Card"));
    near(cm[0], 1, 1e-4, label + " cardX.x"); near(cm[5], 1, 1e-4, label + " cardY.y"); near(cm[10], 1, 1e-4, label + " cardZ.z horizontal");
    assert.deepEqual(ep.fit({gap: 0}).findings, [], label + " asymmetric double-sided edge connector gives 0 false mirrored errors");
    // Reversing all pins catches mirrored!
    const epMir = copy(ep.p), ps0 = epMir["assembly." + em].pins;
    S.edit(epMir, {op: "set", id: em, values: {pins: ps0.map((p, k) => ({from: p.from, to: ps0[ps0.length - 1 - k].to}))}});
    assert.equal(Fit.clearance(epMir, load(epMir, ep.owners)).findings.find(f => f.kind === "contact-apart")?.reason, "mirrored", label + " reversed pins caught");
  };
  testEdgeHorizontal("M2", 30, 29, 0.5);
  testEdgeHorizontal("USBC", 12, 10, 0.5);

  // (b2) Side-by-side 2x6 right-angle Pmod (edge-to-edge +X facing -X in the same plane): right pose horizontal + swapped rows 1..6 <-> 7..12 caught!
  const pmodPins = Array.from({length: 12}, (_, i) => String(i + 1));
  const pmodDef = block("Pmod2x6", 5.08, 16, 5, pmodPins);
  pmodDef.footprint.pads = pmodPins.map((n, i) => ({number: n, x: i < 6 ? 1.27 : -1.27, y: ((i % 6) - 2.5) * 2.54, w: 0.9, h: 0.9, layer: "Top", shape: "rect"}));
  const pmodCardDef = block("PmodCard2x6", 5.08, 16, 5, pmodPins);
  pmodCardDef.footprint.pads = pmodPins.map((n, i) => ({number: n, x: i < 6 ? -1.27 : 1.27, y: ((i % 6) - 2.5) * 2.54, w: 0.9, h: 0.9, layer: "Top", shape: "rect"}));
  const pmodNets = Object.fromEntries(pmodPins.map(n => [n, "S" + n]));
  const pmA = board("PmHost", [part(pmodDef, "J1", 37.5, 15, pmodNets)], [pmodDef], [40, 30]);
  const pmB = board("PmCard", [part(pmodCardDef, "J1", 2.5, 15, pmodNets)], [pmodCardDef], [30, 30]);
  publish(pmA, "Pmod", pmodPins.map(n => contact("P" + n, "", boardOf(pmA).items[0].id, n)));
  publish(pmB, "Pmod", pmodPins.map(n => contact("P" + n, "", boardOf(pmB).items[0].id, n)));
  const pm = makeProduct([{name: "Host", owner: pmA}, {name: "Card", owner: pmB}]);
  const matePm = pm.connect("Pmod", ["Host", "Pmod"], ["Card", "Pmod"]);
  pm.place("Host", [0, 0, 0]);
  const edgeProp = Fit.proposeJoint(pm.p, pm.children(), [pm.id("Host"), faceOf(pmA, "Pmod").id]);
  assert.equal(edgeProp.proposal, true);
  assert.deepEqual(edgeProp.states[0].dir, [1, 0, 0], "proposeJoint detects edge-mounted connector opening +X");
  pm.joint("Host", "Pmod", {opens: {at: [2.54, 0, 2.5], dir: [1, 0, 0], ref: [0, 1, 0]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
  pm.joint("Card", "Pmod", {opens: {at: [-2.54, 0, 2.5], dir: [-1, 0, 0], ref: [0, 1, 0]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
  pm.seat(matePm);
  const pmM = Fit.poses(pm.p, pm.children()).matrices.get(pm.id("Card"));
  near(pmM[0], 1, 1e-4, "Pmod cardX.x"); near(pmM[5], 1, 1e-4, "Pmod cardY.y"); near(pmM[10], 1, 1e-4, "Pmod cardZ.z horizontal");
  assert.deepEqual(pm.fit().findings, [], "side-by-side 2x6 Pmod seats cleanly with 0 errors");
  // Swap Row 1 (pins 1..6) with Row 2 (pins 7..12) on 2x6 Pmod -> caught as mirrored (12 of 12)!
  const pmSwap = copy(pm.p), pmOrig = pmSwap["assembly." + matePm].pins;
  S.edit(pmSwap, {op: "set", id: matePm, values: {pins: pmOrig.map((p, k) => ({from: p.from, to: pmOrig[(k + 6) % 12].to}))}});
  const pmSwapF = Fit.clearance(pmSwap, load(pmSwap, pm.owners)).findings.find(f => f.kind === "contact-apart");
  assert.ok(pmSwapF && pmSwapF.reason === "mirrored" && pmSwapF.values[0] === 12, "2x6 Pmod swapped rows 1..6 <-> 7..12 caught on all 12 contacts");

  // (c) Angled solder joint (41.8 degrees)
  const rad = 41.8 * Math.PI / 180;
  const angA = board("AngA", [part(mezPlug, "J1", 20, 15, {1: "A", 2: "B", 3: "C", 4: "D"})], [mezPlug], [30, 20]);
  const angB = board("AngB", [part(mezRec, "J1", 10, 10, {1: "A", 2: "B", 3: "C", 4: "D"})], [mezRec], [30, 20]);
  publish(angA, "J1", ["1", "2", "3", "4"].map(n => contact("P" + n, "", boardOf(angA).items[0].id, n)));
  publish(angB, "J1", ["1", "2", "3", "4"].map(n => contact("P" + n, "", boardOf(angB).items[0].id, n)));
  const ang = makeProduct([{name: "A", owner: angA}, {name: "B", owner: angB}]);
  const mateAng = ang.connect("Edge42", ["A", "J1"], ["B", "J1"]);
  ang.place("A", [0, 0, 0]);
  ang.joint("A", "J1", {opens: {at: [0, 0, 2], dir: [0, Math.sin(rad), Math.cos(rad)], ref: [1, 0, 0]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
  ang.joint("B", "J1", {opens: {at: [0, 0, 2], dir: [0, 0, 1], ref: [1, 0, 0]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
  ang.seat(mateAng);
  assert.deepEqual(ang.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart"), [], "41.8° angled joint seats with 0 errors");

  // (d) Non-contact magnet over sensor (pins: [], contact-less interface with kind:"joint")
  const magDef = block("Magnet", 4, 4, 2, []), hallDef = block("Hall", 3, 3, 1, ["1"]);
  const bMag = board("MagBoard", [part(magDef, "M1", 10, 10)], [magDef], [20, 20]);
  const bHall = board("HallBoard", [part(hallDef, "U1", 10, 10, {1: "OUT"})], [hallDef], [20, 20]);
  // Publish contact-less joint statement directly on the child board (contacts: [])!
  S.edit(bMag, {op: "set_connector", pcb: boardOf(bMag).id, part: boardOf(bMag).items[0].id, kind: "joint", opens: {at: [0, 0, 2], dir: [0, 0, 1]}, at: 0, play: {}});
  S.edit(bHall, {op: "set_connector", pcb: boardOf(bHall).id, part: boardOf(bHall).items[0].id, kind: "joint", opens: {at: [0, 0, 1], dir: [0, 0, 1]}, at: 2, play: {nearer: 1, farther: 2, beside: 1.5, bend: 10}});
  const fMag = [...S.read(bMag).interfaces.values()][0], fHall = [...S.read(bHall).interfaces.values()][0];
  const magProd = makeProduct([{name: "Hall", owner: bHall}, {name: "Mag", owner: bMag}]);
  const mateMag = magProd.connect("Sense", ["Hall", fHall.name], ["Mag", fMag.name], {pins: []});
  magProd.place("Hall", [0, 0, 0]);
  magProd.seat(mateMag);
  assert.deepEqual(magProd.fit({gap: 0}).findings, [], "seated magnet over sensor is within range");
  // Move magnet 12 mm away -> caught as "far"!
  const magPose = copy(S.read(magProd.p).instances.get(magProd.id("Mag")).pose);
  S.edit(magProd.p, {op: "place", instance: magProd.id("Mag"), pose: {...magPose, at: [magPose.at[0], magPose.at[1], magPose.at[2] + 10]}});
  assert.equal(magProd.fit({gap: 0}).findings.find(f => f.kind === "contact-apart")?.reason, "far");
  // Move magnet 4 mm beside -> caught as "beside"!
  S.edit(magProd.p, {op: "place", instance: magProd.id("Mag"), pose: {...magPose, at: [magPose.at[0] + 4, magPose.at[1], magPose.at[2]]}});
  assert.equal(magProd.fit({gap: 0}).findings.find(f => f.kind === "contact-apart")?.reason, "beside");
  // Flip magnet behind -> caught as "turned"!
  S.edit(magProd.p, {op: "place", instance: magProd.id("Mag"), pose: {...magPose, turn: [0, 0, 0]}});
  assert.equal(magProd.fit({gap: 0}).findings.find(f => f.kind === "contact-apart")?.reason, "turned");

  // (e) Product-side contact-less interface (child has NO connectors; product publishes contacts:[] and sets joint statement via set_connector with part)!
  const bMagRaw = board("MagRaw", [part(magDef, "M1", 10, 10)], [magDef], [20, 20]);
  const bHallRaw = board("HallRaw", [part(hallDef, "U1", 10, 10, {1: "OUT"})], [hallDef], [20, 20]);
  const magProdSide = makeProduct([{name: "Hall", owner: bHallRaw}, {name: "Mag", owner: bMagRaw}]);
  S.edit(magProdSide.p, {op: "publish", name: "HallFace", pcb: boardOf(bHallRaw).id, project: bHallRaw.id, contacts: []});
  S.edit(magProdSide.p, {op: "publish", name: "MagFace", pcb: boardOf(bMagRaw).id, project: bMagRaw.id, contacts: []});
  const pHallFace = [...S.read(magProdSide.p).interfaces.values()].find(f => f.name === "HallFace");
  const pMagFace = [...S.read(magProdSide.p).interfaces.values()].find(f => f.name === "MagFace");
  S.edit(magProdSide.p, {op: "set_connector", on: [magProdSide.id("Hall"), pHallFace.id], part: boardOf(bHallRaw).items[0].id, kind: "joint", opens: {at: [0, 0, 1], dir: [0, 0, 1]}, at: 2, play: {nearer: 1, farther: 2, beside: 1.5, bend: 10}}, magProdSide.children());
  S.edit(magProdSide.p, {op: "set_connector", on: [magProdSide.id("Mag"), pMagFace.id], part: boardOf(bMagRaw).items[0].id, kind: "joint", opens: {at: [0, 0, 2], dir: [0, 0, 1]}, at: 0, play: {}}, magProdSide.children());
  S.edit(magProdSide.p, {op: "connect", name: "ProdSense", from: [magProdSide.id("Hall"), pHallFace.id], to: [magProdSide.id("Mag"), pMagFace.id], pins: []});
  const mProdSense = idOf(magProdSide.p, "mate", "ProdSense");
  magProdSide.place("Hall", [0, 0, 0]);
  magProdSide.seat(mProdSense);
  assert.deepEqual(magProdSide.fit({gap: 0}).findings, [], "product-side contact-less joint statement resolves via stated and seats cleanly");

  // (f) Single-row headers (1x2, 1x4, 1x10) and right-angle 1x6 Pmod rotated in-plane (15-85 deg) must not collapse onto 1D uAxis!
  {
    const {eulerPlacement} = globalThis.WaffleSTEP, {direction} = globalThis.WaffleGeometry.affine3D;
    const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const zTopOf = proj => {
      const M = globalThis.WaffleGeometryMaterial, d = boardOf(proj), defs = new Map(proj.library.map(x => [x.id, x]));
      const dat = M.datum(d, defs);
      return (dat.copper.get("Top") || dat.substrate)[1];
    };
    // Vertical 1xN headers rotated in-plane around mating Z axis
    const testVertical1xN = (n, angles, withRef = true) => {
      const pins = Array.from({length: n}, (_, i) => String(i + 1));
      const def = block("Hdr1x" + n, 2.54, n * 2.54, 2, pins);
      def.footprint.pads = pins.map((p, i) => ({number: p, x: 0, y: (i - (n - 1) / 2) * 2.54, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}));
      const nets = Object.fromEntries(pins.map(p => [p, "N" + p]));
      const bA = board("VH" + n + "A", [part(def, "J1", 20, 20, nets)], [def], [40, 40]);
      const bB = board("VH" + n + "B", [part(def, "J1", 10, 10, nets)], [def], [20, 20]);
      publish(bA, "J1", pins.map(p => contact("P" + p, "", boardOf(bA).items[0].id, p)));
      publish(bB, "J1", pins.map(p => contact("P" + p, "", boardOf(bB).items[0].id, p)));
      const q = makeProduct([{name: "A", owner: bA}, {name: "B", owner: bB}]);
      const m = q.connect("H1x" + n, ["A", "J1"], ["B", "J1"]);
      const opens = {at: [0, 0, 0], dir: [0, 0, 1], ...(withRef && {ref: [0, 1, 0]})};
      q.joint("A", "J1", {opens, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
      q.joint("B", "J1", {opens, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
      q.place("A", [0, 0, 0]);
      q.seat(m);
      assert.deepEqual(q.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart"), [], "1x" + n + " seated at 0 deg has 0 contact-apart");
      const zA = zTopOf(bA), zB = zTopOf(bB), mA = [20, -20, zA + 2], mB = [10, -10, zB + 2];
      for (const deg of angles) {
        const turn = [180, 0, 180 + deg], R = eulerPlacement([0, 0, 0], turn).matrix, at = sub3(mA, direction(R, mB));
        q.place("B", at, turn);
        const ca = q.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart");
        assert.equal(ca.length, 1, "1x" + n + (withRef ? " (explicitRef)" : " (implicitRef)") + " twisted " + deg + " deg must emit contact-apart");
        assert.equal(ca[0].reason, "mirrored");
      }
    };
    testVertical1xN(2, [15, 30, 45, 60, 75, 85], true);
    testVertical1xN(4, [15, 30, 45, 60], true);
    testVertical1xN(4, [15, 45], false);
    testVertical1xN(10, [15], true);

    // Right-angle 1x6 Pmod rotated around its mating X axis (pz = 2.0) at 15, 30, 40 deg
    const p6 = ["1", "2", "3", "4", "5", "6"], p6Nets = Object.fromEntries(p6.map(n => [n, "S" + n]));
    const raHost = block("RA1x6H", 2.54, 16, 4, p6), raCard = block("RA1x6C", 2.54, 16, 4, p6);
    raHost.footprint.pads = p6.map((n, i) => ({number: n, x: 0, y: (i - 2.5) * 2.54, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}));
    raCard.footprint.pads = p6.map((n, i) => ({number: n, x: 0, y: (i - 2.5) * 2.54, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}));
    const bRaH = board("Ra1x6H", [part(raHost, "J1", 37.5, 15, p6Nets)], [raHost], [40, 30]);
    const bRaC = board("Ra1x6C", [part(raCard, "J1", 2.5, 15, p6Nets)], [raCard], [30, 30]);
    publish(bRaH, "Pmod", p6.map(n => contact("P" + n, "", boardOf(bRaH).items[0].id, n)));
    publish(bRaC, "Pmod", p6.map(n => contact("P" + n, "", boardOf(bRaC).items[0].id, n)));
    const ra = makeProduct([{name: "Host", owner: bRaH}, {name: "Card", owner: bRaC}]);
    const mRa = ra.connect("Pmod1x6", ["Host", "Pmod"], ["Card", "Pmod"]);
    ra.joint("Host", "Pmod", {opens: {at: [2.54, 0, 2.0], dir: [1, 0, 0], ref: [0, 1, 0]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    ra.joint("Card", "Pmod", {opens: {at: [-2.54, 0, 2.0], dir: [-1, 0, 0], ref: [0, 1, 0]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    ra.place("Host", [0, 0, 0]);
    ra.seat(mRa);
    assert.deepEqual(ra.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart"), [], "right-angle 1x6 Pmod seated at 0 deg is clean");
    const mRaA = [37.5 + 2.54 + 1, -15, zTopOf(bRaH) + 2.0], mRaB = [2.5 - 2.54 - 1, -15, zTopOf(bRaC) + 2.0];
    for (const deg of [15, 30, 40]) {
      const R = eulerPlacement([0, 0, 0], [deg, 0, 0]).matrix, at = sub3(mRaA, direction(R, mRaB));
      ra.place("Card", at, [deg, 0, 0]);
      const ca = ra.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart");
      assert.equal(ca.length, 1, "right-angle 1x6 Pmod rolled " + deg + " deg around mating axis must emit contact-apart");
      assert.equal(ca[0].reason, "mirrored");
    }
  }

  // (g) Contact-less statedJointPart() must NEVER steal a contact-bearing connector's joint statement, and product-side set_connector must link to target child interface ID!
  {
    // (g1) HostMix: normal connector J1 has kind:'joint' statement, MagFace (contacts:[]) is unstated -> emit fit-unchecked/height Hint, NO false contact-apart Error!
    const j1Def = block("J1Mix", 4, 4, 2, ["1", "2"]);
    const bHostMix = board("HostMix", [part(j1Def, "J1", 10, 10, {1: "A", 2: "B"})], [j1Def], [30, 20]);
    publish(bHostMix, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(bHostMix).items[0].id, n)));
    S.edit(bHostMix, {op: "publish", name: "MagFace", pcb: boardOf(bHostMix).id, contacts: []});
    const bMagMix = board("MagMix", [part(magDef, "M1", 10, 10)], [magDef], [20, 20]);
    S.edit(bMagMix, {op: "set_connector", pcb: boardOf(bMagMix).id, part: boardOf(bMagMix).items[0].id, kind: "joint", opens: {at: [0, 0, 2], dir: [0, 0, 1]}, at: 0, play: {}});
    const fMagMix = [...S.read(bMagMix).interfaces.values()][0];
    const mix = makeProduct([{name: "Host", owner: bHostMix}, {name: "Mag", owner: bMagMix}]);
    mix.joint("Host", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {}});
    mix.connect("MagRel", ["Host", "MagFace"], ["Mag", fMagMix.name], {pins: []});
    mix.place("Host", [0, 0, 0]).place("Mag", [0, 0, 5], [180, 0, 0]);
    const mixFit = mix.fit({gap: 0});
    assert.deepEqual(mixFit.findings.filter(f => f.kind === "contact-apart"), [], "unstated contact-less MagFace must NOT steal J1's joint statement");
    assert.ok(mixFit.findings.some(f => f.kind === "fit-unchecked" && f.reason === "height" && f.severity === "Hint"), "unstated contact-less MagFace emits fit-unchecked/height Hint");

    // (g2) Child publishes two contact-less interfaces (CoilA, CoilB) plus unstated CoilC; product calls set_connector on [Host, CoilA] with L1 (x=10) and [Host, CoilB] with L2 (x=30)
    const coilDef = block("Coil", 6, 6, 1, []);
    const bCoilHost = board("CoilHost", [part(coilDef, "L1", 10, 10), part(coilDef, "L2", 30, 10)], [coilDef], [40, 20]);
    S.edit(bCoilHost, {op: "publish", name: "CoilA", pcb: boardOf(bCoilHost).id, contacts: []});
    S.edit(bCoilHost, {op: "publish", name: "CoilB", pcb: boardOf(bCoilHost).id, contacts: []});
    S.edit(bCoilHost, {op: "publish", name: "CoilC", pcb: boardOf(bCoilHost).id, contacts: []});
    const bSub = board("CoilSub", [part(coilDef, "L1", 10, 10)], [coilDef], [16, 16]);
    S.edit(bSub, {op: "set_connector", pcb: boardOf(bSub).id, part: boardOf(bSub).items[0].id, kind: "joint", opens: {at: [0, 0, 1], dir: [0, 0, 1]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    const fSubCoil = [...S.read(bSub).interfaces.values()][0];
    const coils = makeProduct([{name: "Host", owner: bCoilHost}, {name: "Sub1", owner: bSub}, {name: "Sub2", owner: bSub}, {name: "Sub3", owner: bSub}]);
    const fCoilA = faceOf(bCoilHost, "CoilA"), fCoilB = faceOf(bCoilHost, "CoilB"), fCoilC = faceOf(bCoilHost, "CoilC");
    S.edit(coils.p, {op: "set_connector", on: [coils.id("Host"), fCoilA.id], part: boardOf(bCoilHost).items[0].id, kind: "joint", opens: {at: [0, 0, 1], dir: [0, 0, 1]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}}, coils.children());
    S.edit(coils.p, {op: "set_connector", on: [coils.id("Host"), fCoilB.id], part: boardOf(bCoilHost).items[1].id, kind: "joint", opens: {at: [0, 0, 1], dir: [0, 0, 1]}, at: 1, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}}, coils.children());
    const mA = coils.connect("LinkA", ["Host", "CoilA"], ["Sub1", fSubCoil.name], {pins: []});
    const mB = coils.connect("LinkB", ["Host", "CoilB"], ["Sub2", fSubCoil.name], {pins: []});
    coils.connect("LinkC", ["Host", "CoilC"], ["Sub3", fSubCoil.name], {pins: []});
    coils.place("Host", [0, 0, 0]).place("Sub3", [80, 0, 10]);
    const pose1 = coils.seat(mA), pose2 = coils.seat(mB);
    near(pose1.at[0], 0, 1e-3, "Sub1 seated over L1 (x=10) at x=0");
    near(pose2.at[0], 20, 1e-3, "Sub2 seated over L2 (x=30) at x=20");
    const cFit = coils.fit({gap: 0});
    assert.deepEqual(cFit.findings.filter(f => f.kind === "contact-apart"), [], "CoilA and CoilB both resolve to their own parts with 0 contact-apart");
    assert.ok(cFit.findings.some(f => f.kind === "fit-unchecked" && f.reason === "height" && /LinkC/.test(f.text)), "unstated CoilC does NOT steal CoilA or CoilB's statement");
    // Format-2 round-trip preserves product-side interface links!
    const coilsRt = reopen(coils.p), kidsRt = load(coilsRt, coils.owners);
    near(Fit.seat(coilsRt, kidsRt, mA).at[0], 0, 1e-3, "reopened CoilA still seats at x=0");
    near(Fit.seat(coilsRt, kidsRt, mB).at[0], 20, 1e-3, "reopened CoilB still seats at x=20");
    assert.deepEqual(Fit.clearance(coilsRt, kidsRt, {gap: 0}).findings.filter(f => f.kind === "contact-apart"), [], "reopened multi-coil fit stays clean");
  }
}

// ================================================================== 6. W10 (Unmatched mounting holes & multi-connection seat)
{
  // (a) Unmatched mounting holes between parallel stacked boards -> Hint, waivable!
  const hHost = board("Host", [{...D.land("1", 20, 15, "S"), layer: "Top"}, hole(5, 5), hole(35, 5), hole(5, 25), hole(35, 25)], [], [40, 30]);
  const hHat = board("HAT", [{...D.land("1", 20, 15, "S"), layer: "Bottom"}, hole(5, 5), hole(35, 5), hole(5, 25), hole(30, 25)], [], [40, 30]); // 4th hole shifted 5 mm!
  publish(hHost, "J1", [contact("P1", "", boardOf(hHost).items[0].id)]);
  publish(hHat, "J1", [contact("P1", "", boardOf(hHat).items[0].id)]);
  const mh = makeProduct([{name: "Host", owner: hHost}, {name: "HAT", owner: hHat}]);
  const mateMh = mh.connect("Stack", ["Host", "J1"], ["HAT", "J1"]);
  mh.place("Host", [0, 0, 0]);
  mh.seat(mateMh, {height: 5});
  const mhF = mh.fit({gap: 0}).findings.filter(f => f.kind === "mounting-hole");
  assert.equal(mhF.length, 1);
  assert.equal(mhF[0].severity, "Hint");
  assert.match(mhF[0].text, /2 of 8 mounting holes do not line up/);
  // Waive mounting-hole Hint cleanly through shared WaffleFindings / WaffleWaivers!
  const vMh = AF.finding(mhF[0]), wMh = W.waive(mh.p, vMh, {note: "3 standoffs only"});
  assert.equal(W.match(mh.p, [vMh]).states.get(wMh.id), "holds");
  // Fix 4th hole -> 0 mounting-hole hints!
  boardOf(hHat).items[4].x = 35;
  assert.deepEqual(mh.fit({gap: 0}).findings.filter(f => f.kind === "mounting-hole"), [], "aligned mounting holes emit 0 hints");

  // (b) Dual single-pin coax bullets: seat(bullet1) uses BOTH touching connections to pin exact rotation!
  const coaxDef = block("Coax", 3, 3, 2, ["1"]);
  const cHost = board("RFHost", [part(coaxDef, "J1", 10, 10, {1: "RF1"}), part(coaxDef, "J2", 30, 10, {1: "RF2"})], [coaxDef], [40, 30]);
  const cMod = board("RFMod", [part(coaxDef, "J1", 10, 5, {1: "RF1"}), part(coaxDef, "J2", 10, 25, {1: "RF2"})], [coaxDef], [40, 30]);
  publish(cHost, "J1", [contact("RF", "", boardOf(cHost).items[0].id, "1")]);
  publish(cHost, "J2", [contact("RF", "", boardOf(cHost).items[1].id, "1")]);
  publish(cMod, "J1", [contact("RF", "", boardOf(cMod).items[0].id, "1")]);
  publish(cMod, "J2", [contact("RF", "", boardOf(cMod).items[1].id, "1")]);
  const rf = makeProduct([{name: "Host", owner: cHost}, {name: "Mod", owner: cMod}]);
  const mCoax1 = rf.connect("Coax1", ["Host", "J1"], ["Mod", "J1"]);
  rf.connect("Coax2", ["Host", "J2"], ["Mod", "J2"]);
  rf.place("Host", [0, 0, 0]);
  for (const [b, f] of [["Host", "J1"], ["Host", "J2"], ["Mod", "J1"], ["Mod", "J2"]])
    rf.joint(b, f, {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
  rf.seat(mCoax1);
  assert.deepEqual(rf.fit({gap: 0}).findings, [], "dual coax bullets seated by seat(Coax1) align BOTH connectors with 0 errors");
}

// ================================================================== 7. W7 (Folded flexible boards stand folded)
{
  const ST = globalThis.WaffleStackup, RF = globalThis.WaffleRigidFlex;
  const makeRigidFlex = (angle, badBend = false) => {
    const pDef = block("Plug", 4, 4, 1.5, ["1", "2"]), sDef = block("Sock", 4, 4, 1.5, ["1", "2"]);
    pDef.footprint.pads = [{number: "1", x: -1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: 1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}];
    sDef.footprint.pads = [{number: "1", x: -1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: 1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}];
    const gen = board("Generator", [part(pDef, "J1", 88, 15, {1: "SDA", 2: "GND"}, {layer: "Bottom"})], [pDef], [100, 30]);
    const doc = boardOf(gen), st = ST.preset(2);
    delete st.derived;
    const cu = st.layers.filter(ST.isCopper);
    st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], cu)}];
    doc.stackup = copy(st);
    ST.splitRegion(doc, {a: [60, -1], b: [60, 31]});
    ST.splitRegion(doc, {a: [74, -1], b: [74, 31]});
    ST.assignStack(doc, RF.regions(doc).find(g => RF.geometry.inside([67, 15], g.points)).id, "flex");
    if (angle) RF.addBend(doc, {a: [67, 0], b: [67, 30], angle, radius: 2, name: "Fold1"});
    if (badBend) RF.addBend(doc, {a: [20, 0], b: [20, 30], angle: 90, radius: 2, name: "BadRigidBend"});
    publish(gen, "J1", ["1", "2"].map(n => contact("P" + n, "", doc.items[0].id, n)));
    const chg = board("Charger", [part(sDef, "J1", 20, 20, {1: "SDA", 2: "GND"})], [sDef], [40, 40]);
    publish(chg, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(chg).items[0].id, n)));
    const q = makeProduct([{name: "Generator", owner: gen}, {name: "Charger", owner: chg}]);
    const m = q.connect("Dock", ["Generator", "J1"], ["Charger", "J1"]);
    q.joint("Generator", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
    q.joint("Charger", "J1", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
    q.place("Generator", [0, 0, 0]);
    return {q, m, gen, chg};
  };
  // Rigid-flex at 90° and 180°: 0 errors in folded pose, errors in flat pose, and folded meshes generated!
  for (const angle of [90, 180]) {
    const {q, m, gen} = makeRigidFlex(angle);
    q.seat(m);
    const fitFolded = q.fit({gap: 0});
    assert.deepEqual(fitFolded.findings, [], "folded rigid-flex at " + angle + "° has 0 errors in folded pose");
    assert.equal(fitFolded.complete, true);
    // Mesh generation produces folded geometry!
    const srcKey = T.keyOf([...S.read(q.p).sources.values()].find(s => s.name === "Generator"));
    const mesh = Fit.meshes(q.p, q.children(), {child: srcKey, pcb: boardOf(gen).id});
    assert.equal(mesh.folded, true);
    assert.ok(mesh.parts.length > 0);
    // Placing Charger in the FALSE flat position (under x=88, z=-3) fails with contact-apart!
    q.place("Charger", [68, 5, -3], [0, 0, 0]);
    assert.ok(q.fit({gap: 0}).findings.some(f => f.kind === "contact-apart"), "flat pose on folded " + angle + "° rigid-flex emits contact-apart error");
  }
  // Unevaluable fold (bend inside rigid region): reported honestly as not checked (Hint, NEVER an Error!),
  // and emits unassessed diagnostic so clearance(), AF.evaluate(), and WaffleChecks.headless("check") all agree on complete: false!
  {
    const {q, m} = makeRigidFlex(90, true);
    q.place("Charger", [68, 5, -3], [0, 0, 0]);
    const fitBad = q.fit({gap: 0});
    assert.equal(fitBad.complete, false);
    assert.deepEqual(fitBad.findings.filter(f => f.severity === "Error"), [], "unevaluable fold never emits a false Error");
    assert.ok(fitBad.findings.some(f => f.kind === "fit-unchecked" && f.reason === "flexible" && f.severity === "Hint"));
    assert.ok(fitBad.notChecked.some(s => /not checked/.test(s)));
    assert.ok(fitBad.diagnostics.some(d => d.code === "unassessed" && d.reason === "flexible"), "unevaluable fold emits unassessed diagnostic");
    const evBad = q.eval();
    assert.ok(evBad.diagnostics.some(d => d.code === "unassessed" && d.reason === "flexible"), "AF.evaluate propagates flexible unassessed diagnostic");
    const chkBad = globalThis.WaffleChecks.headless("check", {domains: ["assembly"]}, {project: () => q.p, children: q.children()});
    assert.equal(chkBad.complete, false, "check() reports complete:false for unevaluable flexible board");
    assert.equal(chkBad.passed, false, "check() reports passed:false when unassessed diagnostic present");
  }

  // Flexible jumper folded 180°: both plugs on Bottom face -> 0 errors and NO collision when folded 180°!
  {
    const plug = block("JPlug", 4, 4, 1.5, ["1", "2"]), sock = block("JSock", 4, 4, 1.5, ["1", "2"]);
    plug.footprint.pads = [{number: "1", x: -1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: 1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}];
    sock.footprint.pads = [{number: "1", x: -1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}, {number: "2", x: 1, y: 0, w: 0.6, h: 0.6, layer: "Top", shape: "rect"}];
    const mainB = board("Main", [part(sock, "J1", 30, 15, {1: "S1", 2: "GND"})], [sock], [40, 30]);
    const trigB = board("Trigger", [part(sock, "J1", 10, 10, {1: "S1", 2: "GND"})], [sock], [20, 20]);
    const flexB = board("Jumper", [part(plug, "J1", 6, 6, {1: "S1", 2: "GND"}, {layer: "Bottom"}), part(plug, "J2", 34, 6, {1: "S1", 2: "GND"}, {layer: "Bottom"})], [plug], [40, 12]);
    const st = ST.preset(2); delete st.derived;
    st.main = {...st.main, flex: true}; st.layers = ST.flexLayers(["Top", "Bottom"], st.layers.filter(ST.isCopper));
    boardOf(flexB).stackup = copy(st);
    RF.addBend(boardOf(flexB), {a: [20, 0], b: [20, 12], angle: 180, radius: 3, name: "Fold180"});
    publish(mainB, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(mainB).items[0].id, n)));
    publish(trigB, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(trigB).items[0].id, n)));
    publish(flexB, "J1", ["1", "2"].map(n => contact("P" + n, "", boardOf(flexB).items[0].id, n)));
    publish(flexB, "J2", ["1", "2"].map(n => contact("P" + n, "", boardOf(flexB).items[1].id, n)));
    const jmp = makeProduct([{name: "Main", owner: mainB}, {name: "Flex", owner: flexB}, {name: "Trigger", owner: trigB}]);
    const m1 = jmp.connect("MainFlex", ["Main", "J1"], ["Flex", "J1"]), m2 = jmp.connect("FlexTrig", ["Flex", "J2"], ["Trigger", "J1"]);
    for (const [b, f] of [["Main", "J1"], ["Flex", "J1"], ["Flex", "J2"], ["Trigger", "J1"]])
      jmp.joint(b, f, {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 1.5, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 1}});
    jmp.place("Main", [0, 0, 0]);
    jmp.seat(m1);
    jmp.seat(m2);
    assert.deepEqual(jmp.fit({gap: 0}).findings, [], "180° folded flex jumper between Main and Trigger has 0 errors and 0 collisions");
  }

  // Spring pins on a bent ring: bare land on a multi-bend flex ring seats and mates cleanly!
  {
    const ring = board("Ring", [{...D.land("1", 40, 5, "CHG"), layer: "Top"}], [], [60, 10]);
    const st = ST.preset(2); delete st.derived;
    st.main = {...st.main, flex: true}; st.layers = ST.flexLayers(["Top", "Bottom"], st.layers.filter(ST.isCopper));
    boardOf(ring).stackup = copy(st);
    for (const x of [15, 30, 45]) RF.addBend(boardOf(ring), {a: [x, 0], b: [x, 10], angle: 60, radius: 5, name: "B" + x});
    publish(ring, "Pad", [contact("P1", "", boardOf(ring).items[0].id)]);
    const dock = board("Dock", [{...D.land("1", 5, 5, "CHG"), layer: "Top"}], [], [10, 10]);
    publish(dock, "Pin", [contact("P1", "", boardOf(dock).items[0].id)]);
    const rg = makeProduct([{name: "Ring", owner: ring}, {name: "Dock", owner: dock}]);
    const mRing = rg.connect("Spring", ["Ring", "Pad"], ["Dock", "Pin"]);
    rg.place("Ring", [0, 0, 0]);
    rg.seat(mRing, {height: 2});
    assert.deepEqual(rg.fit({gap: 0}).findings, [], "spring pin seated on bent flex ring at 120° has 0 errors");
  }
}

// ================================================================== 8. W8 (Loose parts with a place)
{
  // (a) Compression interposer (3 mm) between two bare-land boards: auto-seats at 3 mm, in poses/clearance/cableBodies/quantities!
  const bA = board("Base", [{...D.land("1", 10, 10, "S1"), layer: "Top"}, {...D.land("2", 14, 10, "GND"), layer: "Top"}], [], [30, 20]);
  const bB = board("Top", [{...D.land("1", 10, 10, "S1"), layer: "Bottom"}, {...D.land("2", 14, 10, "GND"), layer: "Bottom"}], [], [30, 20]);
  publish(bA, "Pad", boardOf(bA).items.map((it, i) => contact("P" + (i + 1), "", it.id)));
  publish(bB, "Pad", boardOf(bB).items.map((it, i) => contact("P" + (i + 1), "", it.id)));
  const q = makeProduct([{name: "Base", owner: bA}, {name: "Top", owner: bB}]);
  const mInt = q.connect("Comp", ["Base", "Pad"], ["Top", "Pad"]);
  S.edit(q.p, {op: "add_part", name: "Interposer 3mm", quantity: 1, part: {comment: "Compression interposer", mpn: "ZA8H-3", manufacturer: "Samtec"}, on: mInt, thickness: 3});
  q.place("Base", [0, 0, 0]);
  q.seat(mInt); // defaults height to interposer thickness (3 mm)!
  const ps = Fit.poses(q.p, q.children());
  assert.equal(ps.parts.size, 1, "interposer included in poses().parts");
  assert.deepEqual(q.fit().findings, [], "seated at 3 mm interposer height: 0 collisions and 0 boards-close");
  const bodies = Fit.cableBodies(q.p, q.children());
  assert.equal(bodies.length, 1, "interposer included in cableBodies()");
  assert.equal(bodies[0].name, "Interposer 3mm");
  assert.equal(bodies[0].parts[0].source, "part");
  const qty = X.quantities(q.p, q.children(), 4);
  assert.equal(qty.parts.find(x => x.mpn === "ZA8H-3")?.quantity, 4, "interposer counted in quantities");
  // Squeeze to 0 mm -> boards-collide AND contact-apart/near!
  q.seat(mInt, {height: 0});
  const sq = q.fit();
  assert.ok(sq.findings.some(f => f.kind === "boards-collide"), "0 mm collides with 3 mm interposer");
  assert.ok(sq.findings.some(f => f.kind === "contact-apart" && f.reason === "near"), "0 mm is too close for 3 mm interposer");
  // Pull to 30 mm -> contact-apart/far!
  q.seat(mInt, {height: 30});
  assert.ok(q.fit().findings.some(f => f.kind === "contact-apart" && f.reason === "far"), "30 mm is too far for 3 mm interposer");

  // (b) Power busbar (explicit pose + size), coax bullet (on + cylinder body), and magnet over sensor (pose on contact + cylinder)!
  const pBus = board("Power", [part(block("Cap", 4, 4, 4, ["1"]), "C1", 20, 10, {1: "GND"})], [], [40, 20]);
  const capDef = block("Cap", 4, 4, 4, ["1"]);
  pBus.library = [capDef]; boardOf(pBus).items[0].def = capDef.id;
  publish(pBus, "Hall", [contact("S", "", boardOf(pBus).items[0].id, "1")]);
  const lp = makeProduct([{name: "Power", owner: pBus}]);
  lp.place("Power", [0, 0, 0]);
  // Busbar clear of C1 (y = -18, z = 2, box [30, 2, 3])
  S.edit(lp.p, {op: "add_part", name: "Busbar +48V", quantity: 2, part: {comment: "Copper busbar", mpn: "BUS-48"}, pose: {datum: null, on: null, at: [20, -18, 3], turn: [0, 0, 0]}, body: {shape: "box", size: [30, 2, 3]}});
  // Magnet 5 mm above C1 (clear by 1 mm+)
  S.edit(lp.p, {op: "add_part", name: "Magnet", quantity: 1, part: {comment: "NdFeB D5x2", mpn: "MAG-52"},
    pose: {datum: null, on: {instance: lp.id("Power"), contact: faceOf(pBus, "Hall").contacts[0].id}, at: [0, 0, 6], turn: [0, 0, 0]}, body: {shape: "cylinder", size: [5, 2]}});
  assert.equal(Fit.poses(lp.p, lp.children()).parts.size, 2);
  assert.equal(Fit.partBodies(lp.p, lp.children()).length, 2);
  assert.deepEqual(lp.fit({gap: 1}).findings, [], "busbar and magnet clear of board and cap");
  // Drop magnet into C1 -> boards-collide Error, and waiver holds on real loose-part anchor!
  const magId = idOf(lp.p, "part", "Magnet");
  S.edit(lp.p, {op: "set", id: magId, values: {pose: {datum: null, on: {instance: lp.id("Power"), contact: faceOf(pBus, "Hall").contacts[0].id}, at: [0, 0, 2], turn: [0, 0, 0]}}});
  const colF = lp.fit({gap: 1}).findings.find(f => f.kind === "boards-collide");
  assert.ok(colF && /Magnet/.test(colF.text), "magnet colliding with C1 caught");
  const vMag = AF.finding(colF), wMag = W.waive(lp.p, vMag, {note: "Magnet sits in sensor recess"});
  assert.equal(W.match(lp.p, [vMag]).states.get(wMag.id), "holds", "loose part waiver holds cleanly");
  S.edit(lp.p, {op: "remove", id: magId});
  assert.equal(W.match(lp.p, []).states.get(wMag.id), "stale", "removing loose part turns its waiver stale");

  // (c) Coax bullet (cylinder loose part on a joint-stated mate between two SMP connector housings): engages receptacles cleanly, still catches collisions with unrelated parts!
  const smpDef = block("SMP", 3, 3, 2, ["1"]), tallDef = block("Tall", 4, 4, 3, ["1"]);
  const cxA = board("CxHost", [part(smpDef, "J1", 10, 10, {1: "RF"}), part(tallDef, "U1", 25, 10, {1: "RF"})], [smpDef, tallDef], [40, 20]);
  const cxB = board("CxCard", [part(smpDef, "J1", 10, 10, {1: "RF"})], [smpDef], [40, 20]);
  publish(cxA, "RF", [contact("RF", "", boardOf(cxA).items[0].id, "1")]);
  publish(cxB, "RF", [contact("RF", "", boardOf(cxB).items[0].id, "1")]);
  const cx = makeProduct([{name: "Host", owner: cxA}, {name: "Card", owner: cxB}]);
  const mCx = cx.connect("BulletLink", ["Host", "RF"], ["Card", "RF"]);
  cx.joint("Host", "RF", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
  cx.joint("Card", "RF", {opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
  S.edit(cx.p, {op: "add_part", name: "SMP Bullet", quantity: 1, part: {comment: "SMP bullet 4mm", mpn: "SMP-BUL-4"}, on: mCx, body: {shape: "cylinder", size: [3, 4]}});
  cx.place("Host", [0, 0, 0]);
  cx.seat(mCx);
  assert.deepEqual(cx.fit({gap: 0}).findings, [], "coax bullet seated between two SMP housings has 0 collisions");
  // Move unrelated tall component U1 into the bullet -> boards-collide Error!
  boardOf(cxA).items[1].x = 11;
  assert.ok(cx.fit({gap: 0}).findings.some(f => f.kind === "boards-collide" && /SMP Bullet/.test(f.text)), "unrelated part hitting coax bullet still caught");

  // (d) EDITS.remove clears dangling part.on and part.pose.on (including variant choices)!
  {
    const rmP = copy(q.p), vAlt = V.create(rmP, {name: "Alt"}).id;
    const intId = idOf(rmP, "part", "Interposer 3mm");
    S.edit(rmP, {op: "add_part", name: "OnTop", quantity: 1, part: {comment: "Magnet", mpn: "M1"},
      pose: {datum: null, on: {instance: q.id("Top"), contact: faceOf(bB, "Pad").contacts[0].id}, at: [0, 0, 2], turn: [0, 0, 0]}, body: {shape: "box", size: [4, 4, 2]}});
    const onTopId = idOf(rmP, "part", "OnTop");
    S.edit(rmP, {op: "choose", id: intId, variant: vAlt, values: {on: mInt}});
    S.edit(rmP, {op: "choose", id: onTopId, variant: vAlt, values: {pose: {datum: null, on: {instance: q.id("Top"), contact: faceOf(bB, "Pad").contacts[0].id}, at: [0, 0, 4], turn: [0, 0, 0]}}});
    S.edit(rmP, {op: "remove", id: q.id("Top")});
    assert.equal(rmP["assembly." + intId].on, undefined, "removing board clears part.on referencing dropped mate");
    assert.equal(rmP["assembly." + intId].choices?.[vAlt]?.on, undefined, "removing board clears choice.on referencing dropped mate");
    assert.equal(rmP["assembly." + onTopId].pose, undefined, "removing board clears part.pose referencing removed board");
    assert.equal(rmP["assembly." + onTopId].choices?.[vAlt]?.pose, undefined, "removing board clears choice.pose referencing removed board");
    assert.deepEqual(Rows.read(rmP).problems, [], "no orphan/damaged rows left after removing board with loose parts");
  }

  // (e) WaffleAssembly.folded() keeps top-level loose-part collisions with nested-module boards owned by parent product!
  {
    const uDef = block("Chip", 6, 6, 4, ["1"]);
    const inB = board("InnerL", [part(uDef, "U1", 10, 10, {1: "S"})], [uDef], [20, 20]);
    const rIn = D.release(inB, "A");
    const subM = A.project("SubLoose");
    const iIn = N.install(subM, [inB], "Inner", inB, rIn);
    S.edit(subM, {op: "place", instance: iIn, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    const rSub = D.release(subM, "A");
    const topL = A.project("TopLoose");
    const m1 = N.install(topL, [inB, subM], "Mod 1", subM, rSub, {product: true});
    const m2 = N.install(topL, [inB, subM], "Mod 2", subM, rSub, {product: true});
    S.edit(topL, {op: "place", instance: m1, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    S.edit(topL, {op: "place", instance: m2, pose: {datum: null, on: null, at: [60, 0, 0], turn: [0, 0, 0]}});
    S.edit(topL, {op: "add_part", name: "TopBar", quantity: 1, part: {comment: "Bar", mpn: "BAR-1"},
      pose: {datum: null, on: null, at: [10, -10, 2], turn: [0, 0, 0]}, body: {shape: "box", size: [8, 8, 4]}});
    const topBarId = idOf(topL, "part", "TopBar");
    const kidsL = load(topL, [inB, subM]);
    const fitL = Fit.clearance(topL, kidsL);
    const colL = fitL.findings.find(f => f.kind === "boards-collide" && /TopBar/.test(f.text));
    assert.ok(colL, "collision between Mod 1 > Inner and TopBar found");
    assert.equal(colL.owner, undefined, "top-level loose-part collision is NOT folded into nested module");
    const vCol = AF.finding(colL);
    assert.ok(vCol.places.some(p => p.path === topBarId), "waiver.places includes TopBar anchor");
    const wCol = W.waive(topL, vCol, {note: "Intentional bar overlap"});
    assert.equal(W.match(topL, [vCol]).states.get(wCol.id), "holds");
    S.edit(topL, {op: "remove", id: topBarId});
    assert.equal(W.match(topL, []).states.get(wCol.id), "stale", "deleting TopBar turns its waiver stale, not unused");
  }
}

// ================================================================== 9. W9 (Table cables, loose lead length, flex finger tail)
{
  // (a) Ready-made table cable: Eurorack 10-to-16 adapter & Tag-Connect TC2030 (unequal connectors, pitches, way counts, bare lands)!
  const makeBus = (name, nets, pitch) => {
    const def = block("H" + nets.length, 4, nets.length * pitch, 5, nets.map((_, i) => String(i + 1)));
    def.footprint.pads = nets.map((_, i) => ({number: String(i + 1), x: (i % 2 ? 1 : -1) * pitch / 2, y: Math.floor(i / 2) * pitch, w: 0.8, h: 0.8, layer: "Top", shape: "rect"}));
    const pinNets = Object.fromEntries(nets.map((n, i) => [String(i + 1), n]));
    const p = board(name, [part(def, "J1", 15, 15, pinNets)], [def], [40, 40]);
    publish(p, "J1", nets.map((_, i) => contact("P" + (i + 1), i === 0 ? "neg" : i === 4 ? "pos" : "", boardOf(p).items[0].id, String(i + 1))));
    return p;
  };
  const bus16 = makeBus("Bus16", ["-12V", "-12V", "GND", "GND", "+12V", "+12V", "+5V", "+5V"], 2.54);
  const mod10 = makeBus("Mod10", ["-12V", "-12V", "GND", "GND", "+12V", "+12V"], 1.27);
  const tab = makeProduct([{name: "Bus", owner: bus16}, {name: "Mod", owner: mod10}]);
  const eA = uuid(), eB = uuid();
  S.edit(tab.p, {op: "connect_cable", name: "Euro10-16", cable: {name: "EuroAdapter", kind: "table", supply: "ready",
    bought: {comment: "Eurorack 10 to 16", mpn: "EURO-1016"},
    ends: [{id: eA, along: 0}, {id: eB, along: 150}],
    wires: [1, 2, 3, 4, 5, 6].map(k => ({[eA]: "P" + k, [eB]: "P" + k}))},
    plugs: [{on: [tab.id("Bus"), faceOf(bus16, "J1").id]}, {on: [tab.id("Mod"), faceOf(mod10, "J1").id]}]}, tab.children());
  const rOk = tab.report();
  assert.deepEqual(rOk.findings.filter(f => f.severity === "Error"), [], "table cable across different pitches (2.54 vs 1.27) and way counts (8 vs 6) has 0 errors");
  assert.equal(rOk.cables[0].judged.state, "right");
  // Cable sheet page renders cleanly for table cable!
  const sheetHtml = globalThis.WaffleCableSheet.page(S.read(tab.p).cables.values().next().value, {product: "Rack", revision: "A", date: "2026-12-28", quantity: 1});
  assert.match(sheetHtml, /Table cable, 6 wires/);
  // Reversed table cable (-12V on +12V) -> supply Error with board instance anchors in waiver.places!
  const cabId = [...S.read(tab.p).cables.keys()][0];
  S.edit(tab.p, {op: "set_cable", id: cabId, values: {wires: [{[eA]: "P1", [eB]: "P5"}, {[eA]: "P5", [eB]: "P1"}, {[eA]: "P3", [eB]: "P3"}]}});
  const rBad = tab.report();
  const supTab = rBad.findings.find(f => f.kind === "supply" && f.severity === "Error");
  assert.ok(supTab, "table cable catches -12V on +12V supply clash");
  const vSupTab = AF.finding(supTab);
  assert.ok(vSupTab.places.some(p => p.path === tab.id("Bus")) && vSupTab.places.some(p => p.path === tab.id("Mod")), "META.supply keeps both plugged board instance anchors for table cables");
  assert.ok(rBad.findings.some(f => f.kind === "cable-wiring" && f.reason === "role"), "table cable catches role mismatch");
  // Table cable length checked in BOTH Fit.clearance() and Fit.cables()!
  tab.place("Bus", [0, 0, 0]).place("Mod", [200, 0, 0]);
  assert.ok(tab.fit().findings.some(f => f.kind === "cable-length" && f.severity === "Error" && f.reason === "short"), "table cable too short caught in clearance()");
  const fitCabs = Fit.cables(tab.p, tab.children());
  assert.equal(fitCabs.cables.length, 1, "Fit.cables() includes kind:'table' cables");
  assert.ok(fitCabs.findings.some(f => f.kind === "cable-length" && f.severity === "Error" && f.reason === "short"), "Fit.cables() catches short kind:'table' cable");

  // WaffleCableSheet.alike() compares wires on kind:'table' cables, catching conflicting pinouts with same MPN at release!
  const Sheet = globalThis.WaffleCableSheet;
  const e1a = uuid(), e1b = uuid(), e2a = uuid(), e2b = uuid();
  const cStraight = {name: "C1", kind: "table", supply: "ready", bought: {mpn: "CAB-100", manufacturer: "Acme"}, ends: [{id: e1a, along: 0}, {id: e1b, along: 100}], wires: [{[e1a]: "1", [e1b]: "1"}, {[e1a]: "2", [e1b]: "2"}]};
  const cCrossed = {name: "C2", kind: "table", supply: "ready", bought: {mpn: "CAB-100", manufacturer: "Acme"}, ends: [{id: e2a, along: 0}, {id: e2b, along: 100}], wires: [{[e2a]: "1", [e2b]: "2"}, {[e2a]: "2", [e2b]: "1"}]};
  const cSameRev = {name: "C3", kind: "table", supply: "ready", bought: {mpn: "CAB-100", manufacturer: "Acme"}, ends: [{id: e2a, along: 0}, {id: e2b, along: 100}], wires: [{[e2b]: "2", [e2a]: "2"}, {[e2a]: "1", [e2b]: "1"}]};
  assert.equal(Sheet.alike(cStraight, cCrossed), false, "Sheet.alike() rejects table cables with different wire tables");
  assert.equal(Sheet.alike(cStraight, cSameRev), true, "Sheet.alike() accepts equivalent table cables regardless of wire row order");
  // End-to-end release gate catches two differently-wired table cables sharing MPN CAB-100!
  {
    const tcA = makeBus("TcA", ["S1", "S2"], 2.54), tcB = makeBus("TcB", ["S1", "S2"], 2.54);
    const tcP = makeProduct([{name: "A1", owner: tcA}, {name: "B1", owner: tcB}, {name: "A2", owner: tcA}, {name: "B2", owner: tcB}]);
    const x1 = uuid(), x2 = uuid(), y1 = uuid(), y2 = uuid();
    S.edit(tcP.p, {op: "connect_cable", name: "Run1", cable: {name: "CabA", kind: "table", supply: "ready", bought: {mpn: "CAB-100", manufacturer: "Acme"},
      ends: [{id: x1, along: 0}, {id: x2, along: 100}], wires: [{[x1]: "P1", [x2]: "P1"}, {[x1]: "P2", [x2]: "P2"}]},
      plugs: [{on: [tcP.id("A1"), faceOf(tcA, "J1").id]}, {on: [tcP.id("B1"), faceOf(tcB, "J1").id]}]}, tcP.children());
    S.edit(tcP.p, {op: "connect_cable", name: "Run2", cable: {name: "CabB", kind: "table", supply: "ready", bought: {mpn: "CAB-100", manufacturer: "Acme"},
      ends: [{id: y1, along: 0}, {id: y2, along: 100}], wires: [{[y1]: "P1", [y2]: "P2"}, {[y1]: "P2", [y2]: "P1"}]},
      plugs: [{on: [tcP.id("A2"), faceOf(tcA, "J1").id]}, {on: [tcP.id("B2"), faceOf(tcB, "J1").id]}]}, tcP.children());
    const tcGate = X.gate(tcP.p, tcP.children(), {build: 1});
    assert.ok(tcGate.some(g => g.id === "cable-data" && g.status === "fail" && /CAB-100/.test(g.summary)), "release gate catches duplicate MPN on differently-wired table cables");
  }

  // verdictTable() skips supply & role checks on unfitted (DNP) contacts, matching direct mates!
  {
    const dnpA = makeBus("DnpA", ["+5V", "GND"], 2.54), dnpB = makeBus("DnpB", ["GND", "+5V"], 2.54);
    boardOf(dnpB).items[0].dnp = true;
    // Mark contacts optional (required: false) so open wires don't trigger contact-open
    for (const b of [dnpA, dnpB]) for (const c of faceOf(b, "J1").contacts) c.required = false;
    const dnpP = makeProduct([{name: "A", owner: dnpA}, {name: "B", owner: dnpB}]);
    const da = uuid(), db = uuid();
    S.edit(dnpP.p, {op: "connect_cable", name: "TabDNP", cable: {name: "DnpCab", kind: "table", supply: "ready",
      ends: [{id: da, along: 0}, {id: db, along: 50}], wires: [{[da]: "P1", [db]: "P1"}, {[da]: "P2", [db]: "P2"}]},
      plugs: [{on: [dnpP.id("A"), faceOf(dnpA, "J1").id]}, {on: [dnpP.id("B"), faceOf(dnpB, "J1").id]}]}, dnpP.children());
    const rDnp = dnpP.report();
    assert.ok(rDnp.wires.every(w => w.state === "open" && w.reason === "unfitted"), "DNP table cable wires are open/unfitted");
    assert.deepEqual(rDnp.findings.filter(f => f.kind === "supply" || f.kind === "cable-wiring"), [], "verdictTable() emits 0 false supply/role errors on DNP contacts");
  }

  // (b) Loose lead (harness.length): ok, tight (Warning + while-not-worse waiver), short (Error), and obstacle (cable-route/through)!
  const qCtrl = board("Ctrl", [{...D.land("1", 10, 10, "GND"), layer: "Top"}, {...D.land("2", 12, 10, "3V3"), layer: "Top"}], [], [20, 20]);
  const qSens = board("Sens", [{...D.land("1", 10, 10, "GND"), layer: "Top"}, {...D.land("2", 12, 10, "3V3"), layer: "Top"}], [], [20, 20]);
  const qWall = board("Wall", [], [], [5, 30]);
  publish(qCtrl, "Q", boardOf(qCtrl).items.map((it, i) => contact("P" + (i + 1), "", it.id)));
  publish(qSens, "Q", boardOf(qSens).items.map((it, i) => contact("P" + (i + 1), "", it.id)));
  const leadP = makeProduct([{name: "Ctrl", owner: qCtrl}, {name: "Sens", owner: qSens}, {name: "Wall", owner: qWall}]);
  leadP.connect("Qwiic1", ["Ctrl", "Q"], ["Sens", "Q"], {harness: {name: "Qwiic 100mm", length: 100, parts: []}});
  leadP.place("Ctrl", [0, 0, 0]).place("Sens", [50, 0, 0]).place("Wall", [200, 0, 0]);
  assert.deepEqual(leadP.fit().findings, [], "100 mm lead across 50 mm gap has 0 findings");
  // Tight (99 mm gap with 100 mm lead -> within 3 mm tolerance -> Warning, while-not-worse waiver holds at 98 mm, stale at 105 mm!)
  leadP.place("Sens", [99, 0, 0]);
  const tightF = leadP.fit().findings.find(f => f.kind === "cable-length" && f.reason === "tight");
  assert.ok(tightF && tightF.severity === "Warning", "tight loose lead emits cable-length Warning");
  const vTight = AF.finding(tightF), wTight = W.waive(leadP.p, vTight, {note: "Direct run"});
  leadP.place("Sens", [98, 0, 0]);
  assert.equal(W.match(leadP.p, [AF.finding(leadP.fit().findings.find(f => f.kind === "cable-length"))]).states.get(wTight.id), "holds", "closer boards hold tight-lead waiver");
  // Short (120 mm gap with 100 mm lead -> Error!)
  leadP.place("Sens", [120, 0, 0]);
  const shortF = leadP.fit().findings.find(f => f.kind === "cable-length" && f.reason === "short");
  assert.ok(shortF && shortF.severity === "Error", "short loose lead emits cable-length Error");
  // Obstacle: place Wall upright right between Ctrl (x=11, y=-10, z~3) and Sens (x=61, y=-10, z~3) at x=35 -> cable-route/through Warning!
  leadP.place("Sens", [50, 0, 0]).place("Wall", [35, 5, 0], [0, -90, 0]);
  const thruF = leadP.fit().findings.find(f => f.kind === "cable-route" && f.reason === "through");
  assert.ok(thruF && thruF.severity === "Warning", "loose lead through wall emits cable-route Warning");

  // (c) Flex finger tail as a valid FFC connector end (both 1-part finger footprint AND bare free SMD pads)!
  const ST = globalThis.WaffleStackup;
  const ffcNets = ["GND", "D1", "D2", "GND", "3V3", "D3"];
  const fhDef = D.component("FH12-6", ffcNets.map((_, i) => String(i + 1)));
  fhDef.footprint.pads = ffcNets.map((_, i) => ({number: String(i + 1), x: (i - 2.5) * 0.5, y: -1.5, w: 0.3, h: 1.2, layer: "Top", shape: "rect"}));
  const ffcHost = board("Jetson", [part(fhDef, "J1", 20, 20, Object.fromEntries(ffcNets.map((n, i) => [String(i + 1), n])))], [fhDef], [40, 30]);
  publish(ffcHost, "J1", ffcNets.map((_, i) => contact("P" + (i + 1), "", boardOf(ffcHost).items[0].id, String(i + 1))));

  // Form 1: 1-part bare finger footprint on Bottom of a flex board
  const finDef = D.component("Fingers6", ffcNets.map((_, i) => String(i + 1)));
  finDef.footprint.pads = ffcNets.map((_, i) => ({number: String(i + 1), x: (i - 2.5) * 0.5, y: 0, w: 0.3, h: 3.5, layer: "Bottom", shape: "rect"}));
  const flexTail1 = board("CamFlex1", [part(finDef, "J1", 10, 2, Object.fromEntries(ffcNets.map((n, i) => [String(i + 1), n])))], [finDef], [20, 60]);
  const fst = ST.preset(2); delete fst.derived; fst.main = {...fst.main, flex: true}; fst.layers = ST.flexLayers(["Top", "Bottom"], fst.layers.filter(ST.isCopper));
  boardOf(flexTail1).stackup = copy(fst);
  publish(flexTail1, "Tail", ffcNets.map((_, i) => ({...contact("P" + (i + 1), "", boardOf(flexTail1).items[0].id, String(i + 1)), land: true})));

  // Form 2: 6 bare free SMD pads on Top edge of a flex board
  const freePads = ffcNets.map((n, i) => ({id: uuid(), kind: "pad", number: String(i + 1), x: 8.75 + i * 0.5, y: 2, w: 0.3, h: 3.5, layer: "Top", shape: "rect", drill: 0, net: n}));
  const flexTail2 = board("CamFlex2", freePads, [], [20, 60]);
  boardOf(flexTail2).stackup = copy(fst);
  publish(flexTail2, "Tail", freePads.map((pd, i) => contact(String(i + 1), "", pd.id)));

  for (const [label, tailBoard, rightFace] of [["footprint fingers", flexTail1, "front"], ["free-pad fingers", flexTail2, "back"]]) {
    const cam = makeProduct([{name: "Jetson", owner: ffcHost}, {name: "Flex", owner: tailBoard}]);
    S.edit(cam.p, {op: "set_connector", on: [cam.id("Jetson"), faceOf(ffcHost, "J1").id], kind: "ffc", entry: "right", contacts: "board"}, cam.children());
    S.edit(cam.p, {op: "connect_cable", name: "Tail", cable: {kind: "ffc", ends: [{face: "front", along: 0}, {face: rightFace, along: 50}]},
      plugs: [{on: [cam.id("Jetson"), faceOf(ffcHost, "J1").id]}, {on: [cam.id("Flex"), faceOf(tailBoard, "Tail").id]}]}, cam.children());
    const repRight = cam.report();
    assert.deepEqual(repRight.findings.filter(f => f.kind !== "child-unreleased"), [], label + " right orientation: 0 errors, auto-detected ways/pitch/edge/copper side");
    assert.equal(repRight.cables[0].judged.state, "right");
    // Flip the finger tail face -> reversed wiring caught as cable-wiring Error!
    const cabId = [...S.read(cam.p).cables.keys()][0], cabRow = S.read(cam.p).cables.get(cabId);
    S.edit(cam.p, {op: "set_cable", id: cabId, values: {ends: [cabRow.ends[0], {...cabRow.ends[1], face: rightFace === "front" ? "back" : "front"}]}});
    assert.ok(cam.report().findings.some(f => f.kind === "cable-wiring" && f.severity === "Error"), label + " flipped tail caught as cable-wiring Error");
  }

  // Board-owned contact-less set_connector replaces the previous kind:"joint" statement when reassigning part.
  {
    const coilDef = block("Coil", 4, 4, 2, ["1"]);
    const bOwn = board("OwnCoil", [part(coilDef, "L1", 10, 10, {1: "N1"}), part(coilDef, "L2", 30, 10, {1: "N2"})], [coilDef], [40, 20]);
    const bSub = board("SubCoil", [part(coilDef, "L1", 10, 10, {1: "N1"})], [coilDef], [20, 20]);
    const pcbId = boardOf(bOwn).id, l1 = boardOf(bOwn).items[0].id, l2 = boardOf(bOwn).items[1].id;
    publish(bOwn, "CoilA", []);
    const faceId = faceOf(bOwn, "CoilA").id;
    S.edit(bOwn, {op: "set_connector", pcb: pcbId, interface: faceId, part: l1, kind: "joint", opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    S.edit(bOwn, {op: "set_connector", pcb: pcbId, interface: faceId, part: l2, kind: "joint", opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    const ownFace = faceOf(bOwn, "CoilA");
    assert.deepEqual(ownFace.connectors.map(c => c.part), [l2], "board-owned contact-less set_connector replaces prior joint statement");
    publish(bSub, "CoilA", []);
    S.edit(bSub, {op: "set_connector", pcb: boardOf(bSub).id, interface: faceOf(bSub, "CoilA").id, part: boardOf(bSub).items[0].id, kind: "joint", opens: {at: [0, 0, 0], dir: [0, 0, 1]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    const pOwn = makeProduct([{name: "Host", owner: bOwn}, {name: "Sub", owner: bSub}]);
    const mOwn = pOwn.connect("Link", ["Host", "CoilA"], ["Sub", "CoilA"]);
    pOwn.place("Host", [0, 0, 0]);
    pOwn.seat(mOwn);
    const subM = Fit.poses(pOwn.p, pOwn.children()).matrices.get(pOwn.id("Sub"));
    assert.ok(Math.abs(subM[12] - 20) < 1e-4, "Sub seats at L2 (x=20), not stale L1 (x=0): got " + subM[12]);
  }

  // Bottom-layer (pcbMirror) connector has a right-handed frame in partToBoard() and seats W2 joints on the true pad side.
  {
    const offDef = block("OffHdr", 2, 2, 2, ["1"]);
    offDef.footprint.pads = [{number: "1", x: 5, y: 0, w: 1, h: 1, layer: "Top", shape: "rect"}];
    const botDef = {...copy(offDef), id: uuid(), mirrorOf: offDef.id, footprint: A.pcbMirror.footprint(offDef.footprint)};
    const bBot = board("BotHost", [{...part(botDef, "J1", 10, 10, {1: "SIG"}), layer: "Bottom"}], [offDef, botDef], [30, 20]);
    const bMate = board("BotCard", [part(offDef, "J1", 10, 10, {1: "SIG"})], [offDef], [30, 20]);
    publish(bBot, "J1", [contact("P1", "", boardOf(bBot).items[0].id, "1")]);
    publish(bMate, "J1", [contact("P1", "", boardOf(bMate).items[0].id, "1")]);
    const bp = makeProduct([{name: "Host", owner: bBot}, {name: "Card", owner: bMate}]);
    const bm = bp.connect("Link", ["Host", "J1"], ["Card", "J1"]);
    bp.joint("Host", "J1", {opens: {at: [5, 0, 0], dir: [0, 0, 1], ref: [1, 0, 0]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    bp.joint("Card", "J1", {opens: {at: [5, 0, 0], dir: [0, 0, 1], ref: [1, 0, 0]}, at: 2, play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}});
    bp.place("Host", [0, 0, 0]);
    bp.seat(bm);
    assert.deepEqual(bp.fit({gap: 0}).findings.filter(f => f.kind === "contact-apart"), [], "Bottom-layer pcbMirror connector seats with 0 contact-apart errors");
  }

  // W3 flush (height = 0) Top-side two-board contact-twice detection + harness meta: {mate} + board-origin pose & variant choice pose.
  {
    const thDef = D.component("THPin", ["1"]);
    thDef.footprint.pads = [{number: "1", x: 0, y: 0, w: 1.5, h: 1.5, drill: 0.8, layer: "Multi", shape: "circle"}];
    const smdDef = D.component("SmdPin", ["1"]);
    smdDef.footprint.pads = [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, layer: "Top", shape: "rect"}];
    const bMain = board("Main", [part(thDef, "P1", 10, 10, {1: "S"})], [thDef], [25, 20]);
    const bTop1 = board("Top1", [part(smdDef, "P1", 10, 10, {1: "S"})], [smdDef], [25, 20]);
    const bTop2 = board("Top2", [part(smdDef, "P1", 10, 10, {1: "S"})], [smdDef], [25, 20]);
    publish(bMain, "J1", [contact("1", "", boardOf(bMain).items[0].id, "1")]);
    publish(bTop1, "J1", [contact("1", "", boardOf(bTop1).items[0].id, "1")]);
    publish(bTop2, "J1", [contact("1", "", boardOf(bTop2).items[0].id, "1")]);
    const w3p = makeProduct([{name: "Main", owner: bMain}, {name: "Top1", owner: bTop1}, {name: "Top2", owner: bTop2}]);
    const m1 = w3p.connect("M1", ["Main", "J1"], ["Top1", "J1"]);
    const m2 = w3p.connect("M2", ["Main", "J1"], ["Top2", "J1"]);
    w3p.place("Main", [0, 0, 0]);
    w3p.seat(m1, {height: 0});
    w3p.seat(m2, {height: 2});
    assert.ok(w3p.fit({gap: 0}).findings.some(f => f.kind === "contact-twice" && /top side/.test(f.text)), "W3 detects flush height=0 + height=2 double contact on Top side");

    // pose.on.contact: null (board origin) & pose inside instance.choices
    const vShift = V.create(w3p.p, {name: "Shifted"}).id;
    S.edit(w3p.p, {op: "place", instance: w3p.id("Top1"), pose: {datum: null, on: {instance: w3p.id("Main"), contact: null}, at: [30, 0, 0], turn: [0, 0, 0]}});
    S.edit(w3p.p, {op: "choose", id: w3p.id("Top1"), variant: vShift, values: {pose: {datum: null, on: {instance: w3p.id("Main"), contact: null}, at: [50, 0, 0], turn: [0, 0, 0]}}});
    assert.deepEqual(Rows.read(w3p.p).problems, [], "pose.on.contact: null and instance.choices.pose validate cleanly");
    assert.equal(Fit.poses(w3p.p, w3p.children(), {variant: null}).matrices.get(w3p.id("Top1"))[12], 30);
    assert.equal(Fit.poses(w3p.p, w3p.children(), {variant: vShift}).matrices.get(w3p.id("Top1"))[12], 50);

    // Harness findings emit meta: {mate: mate.id}, never meta: {run: mate.id}.
    S.edit(w3p.p, {op: "remove", id: m1});
    const mShort = w3p.connect("ShortH", ["Main", "J1"], ["Top1", "J1"], {harness: {name: "Lead", length: 5, parts: []}});
    const hFind = w3p.fit({gap: 0, variant: null}).findings.find(f => f.kind === "cable-length");
    assert.equal(hFind.meta.mate, mShort, "harness cable-length emits meta.mate");
    assert.equal(hFind.meta.run, undefined, "harness cable-length omits meta.run");
  }
}

console.log("assembly-generic: ok");
