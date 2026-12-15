"use strict";
// A sheet with a compile mask for the exporter tests (#380). Live: R1 and R2 wired as NET_A, a GND power
// port on R1.1, R4 with a NET_C port on R4.2, a wire from R2.2 into the mask through R3.1 to q, and a wire
// from R4.2 into the mask that ends on the end of a stub. Inside the mask: R3, a GND power port and a NET_C
// port at q, the stub from q with a NET_A label at its end, a junction on the stub and a No ERC marker on
// R3.2, a NET_A off-sheet connector at q and a bus with a bus entry. Waffle compiles none of them, so R2.2 is
// on a net of its own; a format that wrote any of them live would join it to GND, NET_C or NET_A. R3 is linked
// to a part on the board, whose symbol has R3's pins. Two live wires from R5.2 and R6.2 cross inside the mask
// at a junction; the junction is masked, so Waffle compiles them as two nets.
// Needs model, parts and sch-objects loaded.
const A = () => globalThis.Waffle;

function maskedSheet() {
  const project = A().project("Masked", globalThis.WaffleParts.catalogue), doc = project.documents.find(d => d.kind === "schematic");
  const defs = new Map(project.library.map(d => [d.id, d]));
  const res = project.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || ""));
  const place = (id, x, y = 0, extra) => {
    const i = {id, kind: "part", def: res.id, ref: id, value: "1k", x, y, angle: 0, ...extra};
    doc.items.push(i);
    return A().pins(i, res, "schematic").map(q => q.at);
  };
  const r1 = place("R1", 0), r2 = place("R2", 20), r4 = place("R4", 0, 30), r3 = place("R3", 60, 0, {link: "link-R3"});
  project.documents.find(d => d.kind === "pcb").items.push({id: "b-R3", kind: "part", def: res.id, ref: "R3", value: "1k", link: "link-R3", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}});
  // q: where the wire from R2.2 ends, just past R3.1; the stub runs from q.
  const b = r3[0], q = [b[0] + 2.54, b[1]], stub = [q[0], q[1] + 10];
  const mask = {id: "m", kind: "compilemask", x: b[0] - 8, y: b[1] - 15, w: r3[1][0] - b[0] + 16, h: 32, text: "Not fitted"};
  doc.items.push(
    {id: "w1", kind: "wire", points: [r1[1], r2[0]]}, {id: "l1", kind: "netlabel", x: r1[1][0], y: r1[1][1], text: "NET_A"},
    {id: "g1", kind: "power", x: r1[0][0], y: r1[0][1], text: "GND", style: "gnd", direction: 3},
    {id: "c1", kind: "port", x: r4[1][0], y: r4[1][1], text: "NET_C", io: "unspecified", angle: 0},
    {id: "w2", kind: "wire", points: [r2[1], q]},
    {id: "w4", kind: "wire", points: [r4[1], [stub[0], r4[1][1]], stub]},
    {id: "g3", kind: "power", x: q[0], y: q[1], text: "GND", style: "gnd", direction: 3},
    {id: "c3", kind: "port", x: q[0], y: q[1], text: "NET_C", io: "unspecified", angle: 0},
    {id: "w3", kind: "wire", points: [q, stub]}, {id: "l3", kind: "netlabel", x: stub[0], y: stub[1], text: "NET_A"},
    {id: "j3", kind: "junction", x: q[0], y: q[1] + 5}, {id: "n3", kind: "noerc", x: r3[1][0], y: r3[1][1]},
    {id: "o3", kind: "offsheet", x: q[0], y: q[1], text: "NET_A", angle: 0},
    {id: "b3", kind: "bus", points: [[b[0], b[1] + 12], [r3[1][0], b[1] + 12]]}, {id: "e3", kind: "busentry", x: q[0], y: b[1] + 12},
    mask);
  // The crossing: R5.2 runs right into the mask at y = -10 and R6.2 runs down through it at x = cross.
  const cross = b[0] - 4, pinAt = (id, k, at) => { const pins = place(id, 0, at[1]); doc.items.at(-1).x += at[0] - pins[k][0]; return at; };
  const r5 = pinAt("R5", 1, [b[0] - 20, b[1] - 10]), r6 = pinAt("R6", 1, [cross, b[1] - 25]);
  doc.items.push({id: "w5", kind: "wire", points: [r5, [b[0], r5[1]]]}, {id: "w6", kind: "wire", points: [r6, [cross, b[1] - 5]]},
    {id: "jx", kind: "junction", x: cross, y: r5[1]});
  const rect = [mask.x, mask.y, mask.x + mask.w, mask.y + mask.h];
  return {project, doc, defs, mask, rect, masked: ["R3", "b3", "c3", "e3", "g3", "j3", "jx", "l3", "n3", "o3", "w3"]};
}

// Two sheets: on the parent a sheet symbol S1 inside a compile mask, its entries SIGA and SIGB wired to R5.1
// and R6.1; in the child Sub, ports SIGA and SIGB on R10.1 and R11.1. Waffle compiles the child (R10, R11)
// but not the entries, so R5.1 and R6.1 are on nets of their own.
function maskedHierarchy() {
  const project = A().project("Hierarchy", globalThis.WaffleParts.catalogue), parent = project.documents.find(d => d.kind === "schematic");
  const child = A().sheet("schematic", "Sub");
  parent.name = "Top"; project.documents.splice(project.documents.indexOf(parent) + 1, 0, child);
  const res = project.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || ""));
  const place = (doc, ref, x, y) => { const i = {id: ref, kind: "part", def: res.id, ref, value: "10k", x, y, angle: 0}; doc.items.push(i); return A().pins(i, res, "schematic").map(q => q.at); };
  const a = place(child, "R10", 76.2, 50.8), b = place(child, "R11", 76.2, 76.2), px = a[0][0] - 15.24;
  child.items.push({id: "pA", kind: "port", x: px, y: a[0][1], text: "SIGA", io: "input", angle: 0}, {id: "wA", kind: "wire", points: [[px, a[0][1]], a[0]]},
    {id: "pB", kind: "port", x: px, y: b[0][1], text: "SIGB", io: "input", angle: 0}, {id: "wB", kind: "wire", points: [[px, b[0][1]], b[0]]});
  const r5 = place(parent, "R5", 152.4, 50.8), r6 = place(parent, "R6", 152.4, 76.2);
  const sheet = {id: "S1", kind: "sheetsymbol", x: 50.8, y: 40.64, w: 25.4, h: 40.64, name: "Sub", sheet: child.id, file: "Sub.SchDoc",
    entries: [{id: "eA", name: "SIGA", side: "right", offset: 10.16, io: "input"}, {id: "eB", name: "SIGB", side: "right", offset: 30.48, io: "input"}]};
  const [eA, eB] = sheet.entries.map(e => globalThis.WaffleSchObjects.entryPoint(sheet, e));
  parent.items.push(sheet, {id: "w5", kind: "wire", points: [eA, [r5[0][0], eA[1]], r5[0]]}, {id: "w6", kind: "wire", points: [eB, [r6[0][0], eB[1]], r6[0]]},
    {id: "mS", kind: "compilemask", x: 40, y: 30, w: 50, h: 62});
  return {project, parent, child, sheet};
}

// A two-unit part U1, linked to a part on the board: unit A (pins 1, 2) live and wired to R1 as NET_A; unit B
// (pins 3, 4) inside a compile mask and wired out of it to R2. Waffle compiles U1 with pins 1 and 2 only.
// split: unit B, R2 and the mask on a second sheet. shared: U1 also has hidden power pins VCC (5) and GND (6)
// that every unit shares, with VCC and GND power ports on R3. all: unit A is masked too.
function maskedUnits({split = false, shared = false, all = false} = {}) {
  const project = A().project("Units", globalThis.WaffleParts.catalogue), doc = project.documents.find(d => d.kind === "schematic");
  const res = project.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || ""));
  const dual = structuredClone(res), [p1, p2] = dual.symbol.pins;
  Object.assign(dual, {id: "dual", name: "Dual", prefix: "U", unitCount: 2});
  dual.symbol.pins = [{...p1, number: "1", name: "A1", part: 1}, {...p2, number: "2", name: "A2", part: 1}, {...p1, number: "3", name: "B1", part: 2}, {...p2, number: "4", name: "B2", part: 2},
    ...(shared ? [{...p1, y: (p1.y || 0) - 5.08, number: "5", name: "VCC", part: 0, hidden: true, electrical: 7}, {...p2, y: (p2.y || 0) - 5.08, number: "6", name: "GND", part: 0, hidden: true, electrical: 7}] : [])];
  dual.symbol.shapes = (dual.symbol.shapes || []).flatMap(g => [{...g, part: 1}, {...g, part: 2}]);
  project.library.push(dual);
  const defs = new Map(project.library.map(d => [d.id, d]));
  const put = (id, def, ref, x, y, unit) => { const i = {id, kind: "part", def: def.id, ref, value: "v", x, y, angle: 0, ...(unit ? {unit, link: "link-" + ref} : {})}; doc.items.push(i); return A().pins(i, def, "schematic").map(q => q.at); };
  const ua = put("u1a", dual, "U1", 50.8, 50.8, 1), ub = put("u1b", dual, "U1", 50.8, 101.6, 2), r1 = put("r1", res, "R1", 101.6, 50.8), r2 = put("r2", res, "R2", 101.6, 101.6);
  doc.items.push({id: "wa", kind: "wire", points: [ua[1], r1[0]]}, {id: "la", kind: "netlabel", x: ua[1][0], y: ua[1][1], text: "NET_A"},
    {id: "wb", kind: "wire", points: [ub[1], r2[0]]}, {id: "m", kind: "compilemask", x: ub[0][0] - 5, y: ub[0][1] - 6, w: ub[1][0] - ub[0][0] + 10, h: 12});
  if (shared) {
    const r3 = put("r3", res, "R3", 101.6, 25.4);
    doc.items.push({id: "gv", kind: "power", x: r3[0][0], y: r3[0][1], text: "VCC", style: "bar", direction: 1}, {id: "gg", kind: "power", x: r3[1][0], y: r3[1][1], text: "GND", style: "gnd", direction: 3});
  }
  if (all) doc.items.push({id: "m2", kind: "compilemask", x: ua[0][0] - 5, y: ua[0][1] - 6, w: ua[1][0] - ua[0][0] + 10, h: 12});
  if (split) {
    const other = A().sheet("schematic", "Unit B");
    project.documents.push(other);
    for (const id of ["u1b", "r2", "wb", "m"]) other.items.push(...doc.items.splice(doc.items.findIndex(i => i.id === id), 1));
  }
  project.documents.find(d => d.kind === "pcb").items.push({id: "b-U1", kind: "part", def: dual.id, ref: "U1", value: "v", link: "link-U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}});
  return {project, doc, defs, dual};
}

// The project netlist: the pins on each net, and the net's name unless a tool made it up from a pin (Net-R5-1, NetR5_1).
const projectNets = project => globalThis.WaffleNetlist.extract(project, {source: "schematic"}).nets
  .map(n => n.nodes.map(q => q.ref + "." + q.pin).sort().join(" ") + (/^Net[-_]?[A-Z]+\d+[-_]/.test(n.name) ? "" : " @" + n.name)).sort();

// The pins on each net (by designator) and the named nets: what a re-import must give back.
function nets(project, doc) {
  const defs = new Map(project.library.map(d => [d.id, d])), c = A().connectivity(doc, defs), groups = new Map();
  for (const i of doc.items) if (i.kind === "part") for (const pin of A().pins(i, defs.get(i.def), "schematic")) {
    const n = c.byPin.get(i.id + "/" + pin.number);
    if (n != null) { if (!groups.has(n)) groups.set(n, []); groups.get(n).push(i.ref + "." + pin.number); }
  }
  const named = new Set(c.nets.filter(n => !c.autoNames.has(n.name)).map(n => n.name));
  return {pins: [...groups.entries()].map(([n, g]) => g.sort().join(" ") + (named.has(n) ? " @" + n : "")).sort()};
}

module.exports = {maskedSheet, maskedHierarchy, maskedUnits, nets, projectNets};
