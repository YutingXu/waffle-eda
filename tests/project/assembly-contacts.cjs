"use strict";
// What of a board can be touched, and what is on it (contacts, pinClash and copy_pairing of
// app/packages/assemblies/assembly.js): pads and holes, bare lands, mask, and the symbol behind a pad.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const S = globalThis.WaffleAssembly, V = globalThis.WaffleVariants, A = globalThis.Waffle, uuid = globalThis.WaffleUUID.next;
const {boardOf, idOf, load} = D, copy = v => JSON.parse(JSON.stringify(v));
const pad = (number, more) => ({number, x: 0, y: 0, w: 1, h: 1, shape: "rect", angle: 0, drill: 0, layer: "Top", ...more});
const touch = p => S.contacts(p, boardOf(p).id, null).map(c => [c.ref ?? "land", c.terminal ?? null, c.side]);
// Two projects, each with an interface "F" of one contact "P", in one product and joined. b may be the same as a.
function join(a, b = a, variants = {}) {
  const p = A.project("Pair");
  for (const [name, x] of [["One", a], ["Two", b]]) S.edit(p, {op: "add_board", name, project: D.about(x), pcb: boardOf(x).id, revision: "working", variant: variants[name] ?? null});
  const [f, t] = [a, b].map(x => D.faceOf(x, "F")), find = f => f.contacts.find(c => c.name === "P").id;
  S.edit(p, {op: "connect", name: "Joint", from: [idOf(p, "instance", "One"), f.id], to: [idOf(p, "instance", "Two"), t.id], pins: [{from: find(f), to: find(t)}]});
  return S.report(p, load(p, [a, b]));
}
const single = (def, net = "A", terminal = "1", more = {}) => {
  const p = D.project(def.name, [D.placed(def, "J1", 5, 5, {[terminal]: net})], [def]);
  D.publish(p, "F", [{...D.contact("P", "", boardOf(p).items[0].id, terminal), ...more}]);
  return p;
};
const kinds = r => r.findings.map(f => f.kind).filter(k => k !== "child-unreleased");

// ---- which pads are contacts
{
  const def = D.component("Socket", ["1"]), {pads} = def.footprint;
  pads.push(pad("1", {kind: "via", layer: "Multi", drill: .3, x: 1}), pad("1", {thermalVia: true, layer: "Multi", drill: .3, x: 2}),
    pad("2", {layer: "Multi", drill: 1, w: 2, h: 2, x: 4}), pad("3", {layer: "Multi", drill: 1, w: 2, h: 2, x: 8, plated: false}));
  const p = D.project("Pads", [D.placed(def, "J1", 5, 5, {"1": "A", "2": "B", "3": "C"}), {...D.land("9", 20, 5, "D"), layer: "Multi", drill: 1, plated: false}, D.land("8", 25, 5, "E")], [def]);
  assert.deepEqual(touch(p), [["J1", "1", "Top"], ["J1", "2", "Multi"], ["land", null, "Bottom"]], "no via, no thermal via and no hole without copper");
}

// ---- contacts by designator: one that two components have is refused
{
  const def = D.component("Plug", ["1", "2"]), p = D.project("Named", [D.placed(def, "J1", 5, 5, {}), D.placed(def, "j1 ", 15, 5, {}), D.placed(def, "J2", 25, 5, {})], [def]), {id, items} = boardOf(p);
  const named = (object, more) => S.named(p, id, [{object, ...more}]).map(c => [c.name, c.ownerId]);
  assert.throws(() => named("J1", {pad: "1"}), /contacts\[0\]\.object: Several components are called "J1"/);
  assert.deepEqual([named(items[1].id, {pad: "2"}), named("j2")], [[["2", items[1].id]], [["1", items[2].id], ["2", items[2].id]]]);
}

// ---- a contact marked as a bare land stays when its part is not fitted, and only bare lands are covered by mask
{
  const def = D.component("Header", ["1"]);
  for (const land of [false, true]) {
    const p = single(def, "A", "1", land ? {land} : {});
    V.create(p, {name: "Empty"});
    const variant = V.find(p, "Empty").id;
    V.setParts(p, variant, [V.keyOf(boardOf(p).items[0])], {fitted: false});
    const [r] = join(p, p, {One: variant}).rows;
    assert.deepEqual([r.state, r.reason, r.from.fitted], land ? ["joined", undefined, true] : ["open", "unfitted", false]);
  }
  const masked = copy(def);
  masked.footprint.pads[0].tent = {top: true, bottom: true};
  assert.deepEqual([join(single(masked)).rows[0].state, join(single(masked, "A", "1", {land: true})).rows[0].reason], ["joined", "mask"], "a part is soldered through the mask of its own pad");
}

// ---- one number on several pads: the place is that of the pad nearest the board's origin
{
  const def = D.component("Shell", ["1"]);
  def.footprint.pads.unshift(pad("1", {x: 6}));
  def.footprint.pads.push(pad("1", {x: -3}));
  assert.deepEqual(join(single(def)).rows[0].from.at, [2, 5]);
}

// ---- the electrical type of a pad: from the symbol behind it, wherever that is
{
  const driver = (electrical, change = () => {}) => { const def = D.component("Driver", ["1"], electrical), p = single(def, "OUT"); change(p, p.library[0], boardOf(p).items[0]); return p; };
  const clash = (a, b) => join(a, b).findings.find(f => f.kind === "pin-conflict");
  const OUT = 2, OC = 3, HIZ = 5, PWR = 7, plain = driver(OUT);
  assert.deepEqual([clash(plain, driver(PWR)).severity, clash(plain, driver(HIZ)).severity, clash(driver(OC), driver(PWR)).severity, clash(plain, driver(4))], ["Error", "Warning", "Warning", undefined], "as in the connection matrix");
  const bare = def => { const {symbol, ...rest} = def; return rest; };
  const variants = {
    "a mirrored copy of a footprint": (p, def, part) => { const id = uuid(); p.library.push({...bare(copy(def)), id, mirrorOf: def.id}); part.def = id; },
    "the linked schematic part": (p, def, part) => { const id = uuid(); p.library.push({...bare(copy(def)), id}); part.def = id; part.link = uuid(); schematic(p).push({...part, id: uuid(), def: def.id}); },
    "the linked part of a repeated channel": (p, def, part) => { const id = uuid(), link = uuid(); p.library.push({...bare(copy(def)), id}); part.def = id; part.link = link + "@" + uuid(); schematic(p).push({...part, id: uuid(), def: def.id, link}); }
  };
  const schematic = p => p.documents.find(d => d.kind === "schematic").items;
  for (const [what, change] of Object.entries(variants)) assert.deepEqual(clash(driver(OUT, change), driver(PWR))?.ends.map(e => e.type), ["Output", "Power"], what);
  // The footprint chosen for the part says which pin its pad is.
  const swapped = driver(OUT, (p, def, part) => {
    def.symbol.pins = [{...def.symbol.pins[0], number: "7", electrical: OUT}, {...def.symbol.pins[0], number: "1", electrical: 4}];
    def.footprints = [{...copy(def.footprint), name: "Other", pinMap: {"7": "1"}}];
    part.footprintName = "Other";
  });
  assert.equal(A.resolveFootprint(swapped.library[0], boardOf(swapped).items[0]).name, "Other");
  assert.deepEqual(clash(swapped, driver(PWR))?.ends.map(e => e.type), ["Output", "Power"], "pin 7 is on pad 1 of the chosen footprint");
  // A part that is not fitted drives nothing.
  assert.deepEqual(kinds(join(driver(OUT, (p, def, part) => { part.dnp = true; }), driver(PWR))), ["contact-open"]);
}

// ---- a part left out on the schematic only, matched by its designator, is neither a contact nor counted
{
  for (const name of ["assembly-cable-sheet", "assembly-build", "assembly-release"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
  const def = D.component("Spring", ["1"]), p = single(def), part = boardOf(p).items[0], gate = {...copy(part), id: uuid(), dnp: true};
  p.documents.find(d => d.kind === "schematic").items.push(gate);
  const counted = p => { const q = A.project("Count"); S.edit(q, {op: "add_board", name: "One", project: D.about(p), pcb: boardOf(p).id, revision: "working", variant: null}); return globalThis.WaffleAssemblyRelease.quantities(q, load(q, [p]), 1).parts.length; };
  assert.deepEqual([S.contacts(p, boardOf(p).id, null)[0].fitted, counted(p)], [false, 0]);
  gate.ref = "J9";
  assert.equal(S.contacts(p, boardOf(p).id, null)[0].fitted, true, "another designator");
}

// ---- wires are copied by contact name, so a name must be one contact
{
  const d = D.build({harness: false}), p = d.product, source = idOf(p, "source", "Card"), face = D.faceOf(d.card, "Edge"), twice = copy(d.card);
  twice["interface." + face.id].contacts[1].name = "P1";
  S.edit(p, {op: "update_revision", source, revision: "working"});
  const bay = p["assembly." + d.mates[1]];
  S.edit(p, {op: "remove", id: d.mates[1]});
  const again = {op: "copy_pairing", mate: d.mates[0], to: [{from: bay.from, to: bay.to}]};
  assert.throws(() => S.edit(p, again, new Map(d.children).set(D.keyOf(p, source), {owner: twice})), /Edge has two contacts with one name/);
  assert.equal(S.edit(p, again, load(p, d.owners)).keys.length, 1);
}
console.log("assembly-contacts: ok");
