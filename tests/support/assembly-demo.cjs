"use strict";
// A small product for the assembly suites, built in code: a host with four bays of three springs, a card with three
// bare lands, and products of one host and four cards. The host's variant "No ID" leaves out the ID spring of bay 3.
//   harness: every bay has a lead of three wires, with one 1k resistor in the ID wire
//   direct:  the springs of every bay touch the lands of a card
const {appFile} = require("./app-source-paths.cjs");
for (const name of ["model", "altium-rules", "rules", "connectivity", "drc", "messages", "multichannel", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup",
  "board-shape", "rigid-flex", "zip", "fab-outputs", "mask-openings", "variants", "bom", "output-jobs", "release", "sch-objects", "hierarchy", "sch-appearance", "diff",
  "source-file", "sexpr", "translator-provenance", "format-2-codec", "format-2-upgrades", "format-2-units", "format-2-values", "format-2-model", "revisions", "findings", "waivers", "net-intent", "assembly-findings", "assembly-cable", "assembly-rows", "assembly-tree", "assembly"]) require(appFile(name + ".js"));
const {nativeRoundTrip: reopen} = require("./native-cad.cjs");
const A = globalThis.Waffle, S = globalThis.WaffleAssembly, R = globalThis.WaffleRevisions, V = globalThis.WaffleVariants, uuid = globalThis.WaffleUUID.next;
const NETS = ["SIG", "GND", "ID"], ROLES = ["signal", "return", "identification"], BAYS = ["Left", "Centre left", "Centre right", "Right"];

// A project with one board. pins: the electrical type of each pin of the part.
function project(name, items, library = [], width = 100) {
  const p = A.project(name, library), board = p.documents.find(d => d.kind === "pcb");
  board.outline = [[0, 0], [width, 0], [width, 40], [0, 40]];
  board.items = items;
  return p;
}
const boardOf = p => p.documents.find(d => d.kind === "pcb");
function component(name, pads, electrical = 4) {
  return {id: uuid(), name, prefix: "X", value: name, symbol: {pins: pads.map((number, k) => ({number, name: "P" + number, x: 0, y: k * 2.54, length: 2.54, orientation: 0, electrical})), shapes: []},
    footprint: {name, pads: pads.map((number, k) => ({number, x: k * 2, y: 0, w: 1, h: 2, shape: "rect", angle: 0, drill: 0, layer: "Top"})), shapes: []}};
}
const placed = (def, ref, x, y, pinNets) => ({id: uuid(), kind: "part", def: def.id, ref, x, y, angle: 0, value: def.value, pinNets});
const land = (number, x, y, net) => ({id: uuid(), kind: "pad", number, x, y, w: 1, h: 2, shape: "rect", angle: 0, layer: "Bottom", net});
const contact = (name, role, ownerId, terminal) => ({name, role, required: true, ownerId, ...(terminal && {terminal})});
const publish = (p, name, contacts, more = {}) => S.edit(p, {op: "publish", name, pcb: boardOf(p).id, contacts, ...more}).keys[0]?.slice("interface.".length);
const release = (p, wanted) => { const {id, root, letter} = R.freeze(p, {date: "2026-12-26", letter: wanted}); return {id, root, letter}; };
const about = p => ({id: p.id, name: p.name, path: p.name + "/" + p.name + ".waffle"});
const idOf = (p, type, name) => Object.keys(p).find(k => k.startsWith("assembly.") && p[k].type === type && p[k].name === name)?.slice("assembly.".length);
// The loaded children of a product and of the products in it: owners is a list of projects, matched by ID.
function load(product, owners) {
  const T = globalThis.WaffleAssemblyTree, children = new Map();
  for (let asked = T.needs(product, children); asked.length; asked = T.needs(product, children)) for (const {key, project} of asked) {
    const owner = owners.find(p => p.id === project.id);
    children.set(key, owner ? {owner} : {missing: "not-found"});
  }
  return children;
}

function boards() {
  const spring = component("Spring", ["1"]);
  let host = project("Host", BAYS.flatMap((_, b) => NETS.map((net, k) => placed(spring, "X" + (b * 3 + k + 1), 10 + b * 20 + k * 3, 5, {"1": net === "GND" ? net : net + "_" + (b + 1)}))), [spring]);
  let card = project("Card", NETS.map((net, k) => land(String(k + 1), 5 + k * 3, 35, net)), [], 20);
  const springs = boardOf(host).items, lands = boardOf(card).items;
  for (let b = 0; b < BAYS.length; b++) publish(host, "Bay " + (b + 1), NETS.map((_, k) => contact("P" + (k + 1), ROLES[k], springs[b * 3 + k].id, "1")));
  publish(card, "Edge", NETS.map((_, k) => contact("P" + (k + 1), ROLES[k], lands[k].id)));
  V.create(host, {name: "No ID"});
  V.setParts(host, V.find(host, "No ID").id, [V.keyOf(springs[8])], {fitted: false});
  host = reopen(host); card = reopen(card);
  return {host, card, revisions: {host: release(host, "A"), card: release(card, "A")}, noId: V.find(host, "No ID").id};
}
// Where the children have the project of a source row.
const keyOf = (p, source) => globalThis.WaffleAssemblyTree.keyOf(p["assembly." + source]);
const faceOf = (p, name) => [...S.read(p).interfaces.values()].find(f => f.name === name);
function build({harness = true} = {}) {
  const made = boards(), {host, card, revisions} = made, product = A.project("Instrument"), owners = [host, card];
  const install = (p, name, revision) => { S.edit(product, {op: "add_board", name, project: about(p), pcb: boardOf(p).id, revision, variant: null}); return idOf(product, "instance", name); };
  const instances = {host: install(host, "Host", revisions.host), cards: BAYS.map(name => install(card, name, revisions.card))};
  const edge = faceOf(card, "Edge"), bay = b => faceOf(host, "Bay " + (b + 1)), resistor = {id: uuid(), comment: "1k", footprint: "0603", mpn: "RC0603FR-071KL", manufacturer: "Yageo", quantity: 1};
  const ends = b => ({from: [instances.host, bay(b).id], to: [instances.cards[b], edge.id]});
  S.edit(product, {op: "connect", name: "Bay 1", ...ends(0), ...(harness && {harness: {name: "Lead", parts: [resistor]}}),
    pins: edge.contacts.map((c, k) => ({from: bay(0).contacts[k].id, to: c.id, ...(harness && k === 2 && {via: resistor.id})}))});
  S.edit(product, {op: "copy_pairing", mate: idOf(product, "mate", "Bay 1"), to: [1, 2, 3].map(b => ({name: "Bay " + (b + 1), ...ends(b)}))}, load(product, owners));
  return {...made, product, owners, instances, children: load(product, owners), mates: [1, 2, 3, 4].map(b => idOf(product, "mate", "Bay " + b))};
}
module.exports = {build, project, boardOf, component, placed, land, contact, publish, release, about, idOf, faceOf, keyOf, load, reopen, NETS, ROLES, BAYS};
