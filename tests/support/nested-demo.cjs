"use strict";
// An instrument with products in it, built in code: a power board, four sensor modules on ribbon cables, one sensor board of its own at
// another revision (Reference) and a mains lead. A sensor module is a carrier and a sensor board, joined by a ribbon cable. It publishes J2 of
// its carrier as "Link".
//   Sensor module   Lite: the sensor board in its variant Low cost, without R5. Carrier only: no sensor board and no cable
//   Instrument      Europe, US (another lead, Module 3 as Lite, a long cable, Reference at Rev A), Demo (without Module 2; its cable stays, or not: tidy)
const C = require("./cable-demo.cjs"), {D, header} = C, S = globalThis.WaffleAssembly, A = globalThis.Waffle, V = globalThis.WaffleVariants, R = globalThis.WaffleRevisions, {boardOf, idOf, faceOf} = D;
const NETS = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "SPARE", "+3V3"], count = n => Array.from({length: n}, (_, k) => k + 1), FLAT = [0, 0, 0];
// A board with 10-way headers in a row. The first eight contacts of each are required.
function connectors(name, def, refs, more = [], library = []) {
  const parts = refs.map((ref, i) => D.placed(def, ref, 15 + i * 16, 20, Object.fromEntries(NETS.map((n, k) => [String(k + 1), n])))), p = D.project(name, [...parts, ...more], [def, ...library], 20 + refs.length * 16);
  refs.forEach((ref, i) => D.publish(p, ref, count(10).map(k => ({...D.contact(String(k), "", parts[i].id, String(k)), required: k < 9}))));
  return D.reopen(p); // As it is read from its folder.
}
const edit = (p, owners, op) => S.edit(p, op, D.load(p, owners));
// Installs a board or, with product, a whole product, and gives its ID.
function install(p, owners, name, owner, revision, {variant = null, product = false, at} = {}) {
  edit(p, owners, {op: "add_board", name, project: D.about(owner), pcb: product ? null : boardOf(owner).id, revision, variant});
  const id = idOf(p, "instance", name);
  if (at) edit(p, owners, {op: "place", instance: id, pose: {datum: null, on: null, at, turn: FLAT}});
  return id;
}
const ribbon = (p, owners, name, plugs, cable) => { edit(p, owners, {op: "connect_cable", name, cable: typeof cable === "string" ? cable : {kind: "ribbon", ways: 10, pitch: 1.27, supply: "parts", name: "RC10", ends: [0, 60].map(along => ({along, face: "front", stripe: "first"})), ...cable}, plugs: plugs.map(on => ({on}))}); return idOf(p, "run", name); };
const choose = (p, owners, id, variant, values) => edit(p, owners, {op: "choose", id, variant, values});
// The module alone. released: at Rev A, with its boards.
function sensorModule() {
  const pins = header(10), res = D.component("R", ["1", "2"]);
  const sensor = connectors("Sensor board", pins, ["J1"], [D.placed(res, "R5", 24, 6, {"1": "SDA", "2": "+3V3"}), D.placed(res, "R6", 24, 10, {"1": "SCL", "2": "+3V3"})], [res]);
  const low = V.create(sensor, {name: "Low cost"}).id;
  V.setParts(sensor, low, [V.keyOf(boardOf(sensor).items.find(i => i.ref === "R5"))], {fitted: false});
  const carrier = connectors("Carrier", pins, ["J1", "J2"]), revisions = {sensor: D.release(sensor, "A"), carrier: D.release(carrier, "A")}, boards = [sensor, carrier];
  const module = A.project("Sensor module"), ids = {};
  ids.carrier = install(module, boards, "Carrier", carrier, revisions.carrier, {at: [0, 0, 0]});
  ids.sensor = install(module, boards, "Sensor", sensor, revisions.sensor, {at: [0, 45, 0]});
  ids.cable = ribbon(module, boards, "W1", [[ids.carrier, faceOf(carrier, "J1").id], [ids.sensor, faceOf(sensor, "J1").id]], {name: "RC10 short"});
  edit(module, boards, {op: "publish", name: "Link", on: [ids.carrier, faceOf(carrier, "J2").id]});
  ids.link = faceOf(module, "Link").id;
  ids.lite = V.create(module, {name: "Lite"}).id;
  choose(module, boards, ids.sensor, ids.lite, {variant: low});
  ids.bare = V.create(module, {name: "Carrier only"}).id;
  for (const id of [ids.sensor, ids.cable]) choose(module, boards, id, ids.bare, {installed: false});
  return {sensor, carrier, module, boards, revisions, ids: {...ids, low}};
}
function build({tidy = false} = {}) {
  const made = sensorModule(), {sensor, carrier, module, revisions} = made, power = connectors("Power board", header(10), count(5).map(k => "J" + k)), owners = [sensor, carrier, module, power];
  revisions.module = D.release(module, "A");
  revisions.power = D.release(power, "A");
  R.newFrom(sensor, revisions.sensor.id, {letter: "B"});
  boardOf(sensor).items.find(i => i.ref === "R6").x += 1;
  sensor.library.find(l => l.footprint?.name === "HDR10").footprint.name = "HDR10-B"; // Another connector: what is said of that of Rev A does not count for it.
  revisions.sensorB = D.release(sensor, "B");
  const product = A.project("Instrument"), ids = {};
  ids.power = install(product, owners, "Power board", power, revisions.power, {at: [0, 0, 0]});
  ids.modules = count(4).map(k => install(product, owners, "Module " + k, module, revisions.module, {product: true, at: [k * 60 - 60, 60, 0]}));
  ids.reference = install(product, owners, "Reference", sensor, revisions.sensorB, {at: [180, 0, 0]});
  const port = k => [ids.power, faceOf(power, "J" + k).id];
  ids.cables = ids.modules.map((id, i) => ribbon(product, owners, "W" + (i + 1), [port(i + 1), [id, made.ids.link]], i ? product["assembly." + idOf(product, "run", "W1")].cable : undefined));
  ids.cables.push(ribbon(product, owners, "W5", [port(5), [ids.reference, faceOf(sensor, "J1").id]], product["assembly." + ids.cables[0]].cable));
  ids.short = product["assembly." + ids.cables[0]].cable;
  ids.long = D.idOf(product, "cable", "RC10 long") ?? (() => { const id = globalThis.WaffleUUID.next(), row = JSON.parse(JSON.stringify(product["assembly." + ids.short])); product["assembly." + id] = {...row, name: "RC10 long", ends: row.ends.map((e, i) => ({...e, along: i * 250}))}; return id; })();
  edit(product, owners, {op: "add_part", name: "Mains lead", part: {comment: "EU mains lead", mpn: "EU-1"}, installed: false});
  ids.lead = idOf(product, "part", "Mains lead");
  [ids.europe, ids.us, ids.demo] = ["Europe", "US", "Demo"].map(name => V.create(product, {name}).id);
  const pick = (id, variant, values) => choose(product, owners, id, variant, values);
  pick(ids.lead, ids.europe, {installed: true});
  pick(ids.lead, ids.us, {installed: true, part: {comment: "US mains lead", mpn: "US-1"}});
  pick(ids.modules[2], ids.us, {variant: made.ids.lite});
  pick(ids.cables[0], ids.us, {cable: ids.long});
  pick(ids.reference, ids.us, {revision: revisions.sensor});
  pick(ids.lead, ids.demo, {installed: true});
  pick(ids.modules[1], ids.demo, {installed: false});
  if (tidy) pick(ids.cables[1], ids.demo, {installed: false});
  return {...made, power, product, owners, revisions, inside: made.ids, ids, get children() { return D.load(product, owners); }, edit: op => edit(product, owners, op), report: variant => S.report(product, D.load(product, owners), {variant})};
}
// The modules of positions, and with release those of releases.
function modules(release) {
  const {appFile} = require("./app-source-paths.cjs");
  for (const name of ["stackup-materials", "impedance", "viastack", "ipc2581", "panel", "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "part-models", "assembly-cable-route", "assembly-fit",
    ...(release ? ["assembly-cable-sheet", "assembly-build", "assembly-release"] : [])]) require(appFile(name + ".js"));
}
module.exports = {...C, modules, build, sensorModule, connectors, install, ribbon, choose, count};
