"use strict";
// A sheet with a compile mask for the exporter tests (#380). Live: R1 and R2 wired as NET_A, a GND power
// port on R1.1, R4 with a NET_C port on R4.2, a wire from R2.2 into the mask through R3.1 to q, and a wire
// from R4.2 into the mask that ends on the end of a stub. Inside the mask: R3, a GND power port and a NET_C
// port at q, the stub from q with a NET_A label at its end, a junction on the stub and a No ERC marker on
// R3.2. Waffle compiles none of them, so R2.2 is on a net of its own; a format that wrote any of them live
// would join it to GND, NET_C or NET_A.
// Needs model, parts and sch-objects loaded.
const A = () => globalThis.Waffle;

function maskedSheet() {
  const project = A().project("Masked", globalThis.WaffleParts.catalogue), doc = project.documents.find(d => d.kind === "schematic");
  const defs = new Map(project.library.map(d => [d.id, d]));
  const res = project.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || ""));
  const place = (id, x, y = 0) => {
    const i = {id, kind: "part", def: res.id, ref: id, value: "1k", x, y, angle: 0};
    doc.items.push(i);
    return A().pins(i, res, "schematic").map(q => q.at);
  };
  const r1 = place("R1", 0), r2 = place("R2", 20), r4 = place("R4", 0, 30), r3 = place("R3", 60);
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
    mask);
  const rect = [mask.x, mask.y, mask.x + mask.w, mask.y + mask.h];
  return {project, doc, defs, mask, rect, masked: ["R3", "c3", "g3", "j3", "l3", "n3", "w3"]};
}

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

module.exports = {maskedSheet, nets};
