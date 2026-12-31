"use strict";
// Boards with one connector each and products of them joined by flat cables, built in code for the cable suites.
const D = require("./assembly-demo.cjs"), {appFile} = require("./app-source-paths.cjs");
for (const name of ["pcb-draw", "board-edit"]) require(appFile(name + ".js"));
const S = globalThis.WaffleAssembly, A = globalThis.Waffle, {boardOf, idOf} = D;
const pad = (number, x, y, w = 1, h = 1) => ({number: String(number), x, y, w, h, shape: "rect", angle: 0, drill: 0, layer: "Top"});
// A 2.54 mm header of an IDC ribbon: pin 1 top left, 2 to its right, 3 below 1. names: another number for each of these places.
function header(ways, {mirror = false, names = k => k, pitch = 2.54, name = "HDR" + ways, without = []} = {}) {
  const def = D.component(name, Array.from({length: ways}, (_, k) => String(names(k + 1))));
  def.footprint.pads = Array.from({length: ways}, (_, k) => pad(names(k + 1), (mirror ? -1 : 1) * (k % 2 ? 1 : -1) * pitch / 2, ((k >> 1) - (ways / 2 - 1) / 2) * pitch)).filter(p => !without.includes(p.number));
  return def;
}
// An FFC connector: pad 1 at the left, the opening below (towards +y of the board). tabs: the names of its mounting pads.
function slot(ways, {pitch = .5, tabs = ["MP", "MP"], stagger = 0, reversed = false, name = "FFC" + ways} = {}) {
  const def = D.component(name, Array.from({length: ways}, (_, k) => String(k + 1))), edge = (ways - 1) / 2 * pitch;
  def.footprint.pads = [...Array.from({length: ways}, (_, k) => pad(reversed ? ways - k : k + 1, k * pitch - edge, stagger && k % 2 ? stagger : 0, pitch * .6, 1.2)), ...tabs.map((t, k) => pad(t, (k ? 1 : -1) * (edge + 1.6), 3, 1.6, 2))];
  return def;
}
// A project with the connector as J1. nets: the net of pad 1, 2, …. roles: {pad: role}. publish: false, true for all pads, or the pads to publish.
function board(name, def, nets = [], {roles = {}, angle = 0, flip = false, publish = true, x = 30, y = 20, required = false, mpn} = {}) {
  const part = {...D.placed(def, "J1", x, y, Object.fromEntries(nets.flatMap((net, k) => net ? [[String(k + 1), net]] : []))), angle, ...(mpn && {parameters: {MPN: mpn}})}, p = D.project(name, [part], [def], 60);
  if (flip) globalThis.WaffleBoardEdit.flip(boardOf(p), p, [part.id]);
  if (publish) D.publish(p, "J1", def.footprint.pads.filter(q => publish === true ? def.symbol.pins.some(pin => pin.number === q.number) : publish.includes(q.number)).map(q => ({name: q.number, role: roles[q.number] || "", required, ownerId: part.id, terminal: q.number})));
  return p;
}
// A product of boards at their saved design, or at a revision made of it: boards is {name: project}.
function product(boards, {released = false} = {}) {
  const p = A.project("Product"), owners = [...new Set(Object.values(boards))], revisions = new Map(owners.map(o => [o, released ? D.release(o, "A") : "working"]));
  for (const [name, owner] of Object.entries(boards)) S.edit(p, {op: "add_board", name, project: D.about(owner), pcb: boardOf(owner).id, revision: revisions.get(owner), variant: null});
  const q = {
    p, boards, get children() { return D.load(p, owners); }, id: name => idOf(p, "instance", name),
    on: name => [idOf(p, "instance", name), D.faceOf(boards[name], "J1").id],
    edit: op => S.edit(p, op, q.children),
    // cable: its fields. ends and plugs in one: [[board, {along, face, stripe, clamp, part}, {turned, behind, contacts}], …]
    cable(name, fields, places) {
      const {keys} = q.edit({op: "connect_cable", name, cable: {ends: places.map(([, end]) => end ?? {}), ...fields}, plugs: places.map(([at, , plug]) => ({on: q.on(at), ...plug}))});
      return keys.map(k => k.slice(9)).find(id => p["assembly." + id].type === "run");
    },
    describe: (name, facts) => q.edit({op: "set_connector", on: q.on(name), ...facts}),
    place(name, at, turn = [0, 0, 0]) { q.edit({op: "place", instance: q.id(name), pose: {datum: null, on: null, at, turn}}); return q; },
    report: () => S.report(p, q.children), row: id => p["assembly." + id]
  };
  return q;
}
module.exports = {...D, D, header, slot, board, product, pad};
