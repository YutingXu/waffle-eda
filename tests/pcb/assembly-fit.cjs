"use strict";
// Where the boards of a product stand, whether contacts that touch meet, and the clearance between boards.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step", "assembly-fit"]) require(appFile(m + ".js"));
const A = globalThis.Waffle, S = globalThis.WaffleAssembly, F = globalThis.WaffleAssemblyFit, STEP = globalThis.WaffleSTEP, M = globalThis.WaffleGeometryMaterial, D2R = Math.PI / 180;
const {boardOf, idOf, contact, publish} = D, rect = (w, h) => [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
const near = (a, b, e = 1e-6, why = "") => assert.ok([].concat(a).every((v, i) => Math.abs(v - [].concat(b)[i]) <= e), why + " " + JSON.stringify(a) + " is not " + JSON.stringify(b));
const kinds = r => r.findings.map(f => f.kind + (f.reason ? "/" + f.reason : "")), texts = r => r.findings.map(f => f.text);

// A part whose body is a block of its own, from z0 to z1 over the board. Its one pad has number 1.
const block = (name, w, h, z1, z0 = 0) => {
  const def = D.component(name, ["1"]);
  def.footprint.bodies3d = [{type: "extruded", side: "Top", ownerSide: "Top", minZ: z0, maxZ: z1, sourceRecord: "body", rings: [rect(w, h)]}];
  return def;
};
const part = (def, ref, x, y, more) => ({...D.placed(def, ref, x, y, {"1": "N"}), ...more});
const drill = (x, y, d) => ({id: globalThis.WaffleUUID.next(), kind: "pad", number: "", x, y, w: d, h: d, drill: d, shape: "round", layer: "Multi", net: "", plated: false});
const board = (name, items, library = [], size = [40, 30]) => { const p = D.project(name, items, library); boardOf(p).outline = [[0, 0], [size[0], 0], size, [0, size[1]]]; return p; };
// A product of these boards: list of [name, project]. Each is used at its saved design.
function product(...list) {
  const p = A.project("Product"), owners = [...new Set(list.map(([, owner]) => owner))];
  for (const [name, owner] of list) S.edit(p, {op: "add_board", name, project: D.about(owner), pcb: boardOf(owner).id, revision: "working", variant: null});
  const id = name => idOf(p, "instance", name), face = (owner, name) => D.faceOf(owner, name), of = name => list.find(([n]) => n === name)[1];
  return {
    p, id, children: D.load(p, owners),
    place(name, at, turn = [0, 0, 0], on = null, datum = null) { S.edit(p, {op: "place", instance: id(name), pose: {datum, on: on && {instance: id(on[0]), contact: on[1]}, at, turn}}); return this; },
    // [board, interface] to [board, interface], contacts of one name together
    connect(name, a, b, more) {
      const [from, to] = [a, b].map(([n, f]) => face(of(n), f));
      S.edit(p, {op: "connect", name, from: [id(a[0]), from.id], to: [id(b[0]), to.id], pins: from.contacts.map(c => ({from: c.id, to: to.contacts.find(x => x.name === c.name).id})), ...more});
      return idOf(p, "mate", name);
    },
    fit(o) {
      if (o && o.gap !== undefined) {
        const {gap, ...rest} = o, clone = JSON.parse(JSON.stringify(p));
        S.edit(clone, {op: "set_clearance", gap});
        return F.clearance(clone, this.children, rest);
      }
      return F.clearance(p, this.children, o);
    }, poses() { return F.poses(p, this.children); },
    seat(mate, o) { const pose = F.seat(p, this.children, mate, o); S.edit(p, {op: "place", instance: o?.instance ?? S.read(p).mates.get(mate).to[0], pose}); return pose; }
  };
}
// A point of a board (mm, Y up) in the product, worked out here: X, then Y, then Z.
function moved([x, y, z], at, [a, b, c]) {
  const turn = (u, v, d) => [u * Math.cos(d * D2R) - v * Math.sin(d * D2R), u * Math.sin(d * D2R) + v * Math.cos(d * D2R)];
  [y, z] = turn(y, z, a); [z, x] = turn(z, x, b); [x, y] = turn(x, y, c);
  return [x + at[0], y + at[1], z + at[2]];
}
const through = (matrix, p) => globalThis.WaffleGeometry.affine3D.point(matrix, p);

// ------------------------------------------------------------------ positions
{
  // A contact at (3, 4, 0), turned by 180 degrees about X and moved by (20, 30, 5).
  const card = board("Card", []), {id, ...q} = product(["One", card], ["Two", card]);
  q.place("One", [20, 30, 5], [180, 0, 0]).place("Two", [60, 30, 5], [180, 0, 0]);
  const {matrices, findings} = q.poses();
  assert.deepEqual(findings, []);
  near(through(matrices.get(id("One")), [3, 4, 0]), [23, 26, 5]);
  near(through(matrices.get(id("Two")), [3, 4, 0]), [63, 26, 5]);
  const before = matrices.get(id("One"));
  q.place("Two", [-10, 0, 0], [10, -20.5, 33]);
  near(through(q.poses().matrices.get(id("Two")), [3, 4, 0]), moved([3, 4, 0], [-10, 0, 0], [10, -20.5, 33]));
  assert.deepEqual(q.poses().matrices.get(id("One")), before, "the other board stays");
}
{
  // A card over a spring follows its host. A contact is on the outer face of the copper, whatever is under it.
  const spring = block("Spring", 1, 1, 3), host = board("Host", [part(spring, "X1", 10, 5), {...D.land("1", 20, 8, "N"), layer: "Bottom"}], [spring]), card = board("Card", [D.land("1", 3, 4, "N")], [], [10, 10]);
  const items = boardOf(host).items;
  publish(host, "Top", [contact("P", "", items[0].id, "1")]); publish(host, "Under", [contact("P", "", items[1].id)]); publish(card, "Edge", [contact("P", "", boardOf(card).items[0].id)]);
  const [top, under, edge] = [D.faceOf(host, "Top"), D.faceOf(host, "Under"), D.faceOf(card, "Edge")].map(f => f.contacts[0].id), copper = M.datum(boardOf(host), new Map()).copper;
  const q = product(["Host", host], ["Card", card], ["Below", card]).place("Host", [0, 0, 0]).place("Card", [0, 0, 3], [0, 0, 0], ["Host", top], edge).place("Below", [1, 2, -3], [180, 0, 90], ["Host", under], edge);
  // The card's land is on its bottom face, at (3, -4).
  const land = [3, -4, copper.get("Bottom")[0]], at = name => through(q.poses().matrices.get(q.id(name)), land);
  near(at("Card"), [10, -5, copper.get("Top")[1] + 3]);
  near(at("Below"), [21, -6, copper.get("Bottom")[0] - 3]);
  q.place("Host", [40, 0, 0]);
  near(at("Card"), [50, -5, copper.get("Top")[1] + 3], 1e-6, "it follows");
  q.place("Host", [0, 0, 0], [0, 90, 0]);
  near(at("Card"), moved([10, -5, copper.get("Top")[1] + 3], [0, 0, 0], [0, 90, 0]));

  // Boards that stand on each other have no position, nor has one that stands on them. Each circle is told once. No edit makes one, but a merge of two files can.
  assert.throws(() => q.place("Host", [0, 0, 0], [0, 0, 0], ["Card", edge]), /cannot stand on a board that stands on it/);
  q.p["assembly." + q.id("Host")] = {...q.p["assembly." + q.id("Host")], pose: {datum: null, on: {instance: q.id("Card"), contact: edge}, at: [0, 0, 0], turn: [0, 0, 0]}};
  const round = q.poses();
  assert.equal(round.matrices.size, 0);
  assert.deepEqual(round.findings.map(f => [f.kind, f.reason, f.severity, f.ends.length]), [["pose-unresolved", "circle", "Warning", 2]]);
  assert.match(round.findings[0].text, /^(Host, Card|Card, Host) stand on each other in a circle/);
  const all = q.fit();
  assert.equal(all.complete, false);
  assert.deepEqual(kinds(all), ["pose-unresolved/circle"]);
  assert.match(all.diagnostics[0].text, /^3 boards are not checked for clearance: .*Below has no position/);
  // A contact that is gone, under the board or its own.
  q.place("Host", [0, 0, 0]).place("Card", [0, 0, 3], [0, 0, 0], ["Host", "gone"], edge).place("Below", [0, 0, -30], [0, 0, 0], null, "lost");
  const lost = q.poses();
  assert.deepEqual([...lost.matrices.keys()], [q.id("Host")]);
  assert.deepEqual(lost.findings.map(f => f.text).sort(), ["Below has no position. Its own contact it is placed by is gone or is not one place on the board.",
    "Card has no position. The contact of Host it stands on is gone or is not one place on the board."]);
  // A board that could not be read is not a pose that is wrong, but is not checked either.
  q.place("Card", [0, 0, 3], [0, 0, 0], ["Host", top], edge).place("Below", [0, 0, -30]);
  const read = S.read(q.p).sources, gone = D.keyOf(q.p, [...read.values()].find(s => s.name === "Host").id), unread = new Map(q.children).set(gone, {missing: "not-found"});
  assert.deepEqual(F.poses(q.p, unread).findings, []);
  const partial = F.clearance(q.p, unread);
  assert.equal(partial.complete, false);
  assert.match(partial.diagnostics[0].text, /^2 boards are not checked for clearance: Host cannot be read, Card has no position\.$/);
}

// ------------------------------------------------------------------ seat from a connection
{
  // Three lands in an L, so that only one turn fits. The other board has them turned, moved, and seen from either face.
  const shape = [[0, 0], [6, 0], [0, 4]], names = ["A", "B", "C"];
  const plate = (name, layer, angle, [x, y], mirror) => {
    const p = board(name, shape.map(([u, v], k) => { const [a, b] = A.rotate([mirror ? -u : u, v], angle); return {...D.land(names[k], x + a, y + b, "N" + k), layer, angle}; }));
    publish(p, "Face", boardOf(p).items.map((i, k) => contact(names[k], "", i.id)));
    return p;
  };
  for (const [under, over] of [["Top", "Bottom"], ["Top", "Top"], ["Bottom", "Top"], ["Bottom", "Bottom"]]) for (const angle of [0, 90, -37.5, 180]) {
    // Lands on one face of both boards look the other way round on one of them.
    const q = product(["Host", plate("Host", under, 0, [12, 9], false)], ["Card", plate("Card", over, angle, [15, 14], under === over)]), why = under + " " + over + " " + angle;
    q.place("Host", [5, 6, 7], [20, 0, 30]);
    const mate = q.connect("Seat", ["Host", "Face"], ["Card", "Face"]), pose = q.seat(mate, {height: 2.5}), r = q.fit({gap: 0});
    assert.deepEqual(kinds(r), [], why);
    assert.equal(r.complete, true);
    near(r.mates[0].height, [2.5, 2.5], 1e-6, why);
    near(pose.at, [0, 0, under === "Top" ? 2.5 : -2.5], 1e-6, why);
    // The other board can be the one that moves.
    q.place("Card", [0, 0, 0]);
    S.edit(q.p, {op: "place", instance: q.id("Host"), pose: null});
    q.seat(mate, {instance: q.id("Host"), height: 1});
    assert.deepEqual([kinds(q.fit({gap: 0})), q.fit().mates[0].height], [[], [1, 1]], why);
  }
  // Lands drawn mirrored cannot all lie on each other: seated as well as it goes, and told.
  const faces = [plate("Host", "Top", 0, [12, 9], false), plate("Card", "Bottom", 0, [15, 14], true)], [on, own] = faces.map(p => D.faceOf(p, "Face").contacts[0].id);
  const wrong = product(["Host", faces[0]], ["Card", faces[1]]).place("Host", [0, 0, 0]), bay = wrong.connect("Bay", ["Host", "Face"], ["Card", "Face"]);
  wrong.seat(bay, {height: 3});
  const apart = wrong.fit().findings.filter(f => f.kind === "contact-apart");
  assert.equal(apart.length, 1, "grouped to one contact-apart finding per connection");
  assert.ok(apart[0].severity === "Error" && apart[0].reason === "beside" && apart[0].values[0] > 1 && Math.abs(apart[0].values[1] - 3) < 1e-6 && apart[0].ends.length >= 4);
  assert.match(apart[0].text, /^Bay: \d+ of 3 contacts do not meet \(up to [\d.]+ mm beside each other\)\.$/);
  // Boards that look away from each other, or have passed through each other.
  for (const [at, turn] of [[[0, 0, 5], [180, 0, 0]], [[0, 0, -9], [0, 0, 0]], [[0, 0, 5], [90, 0, 0]]]) {
    wrong.place("Card", at, turn, ["Host", on], own);
    assert.deepEqual(wrong.fit().findings.filter(f => f.kind === "contact-apart").map(f => f.reason), ["turned"], JSON.stringify(turn));
  }
  assert.ok(texts(wrong.fit()).some(t => /^Bay: 3 of 3 contacts do not face each other\.$/.test(t)));

  const refuse = (q, mate, o, why) => assert.throws(() => F.seat(q.p, q.children, mate, o), why);
  refuse(wrong, bay, {height: -1}, /0 or more/);
  refuse(wrong, "none", {}, /There is no connection none/);
  refuse(wrong, bay, {instance: "none"}, /cannot be placed by Bay, which connects Host and Card/);
  refuse(wrong, bay, {instance: wrong.id("Host")}, /^Error: Card stands on Host\. Place Card instead/);
  refuse(wrong, wrong.connect("Lead", ["Host", "Face"], ["Card", "Face"], {id: bay, harness: {name: "Wires", parts: []}}), {}, /Lead is a harness/);
  const both = plate("Both", "Top", 0, [12, 9], false), other = plate("Other", "Bottom", 0, [12, 9], false);
  boardOf(both).items[1].layer = "Bottom";
  const two = product(["Both", both], ["Other", other]);
  refuse(two, two.connect("Mixed", ["Other", "Face"], ["Both", "Face"]), {}, /Both in Mixed are on both faces/);
  refuse({p: two.p, children: new Map()}, idOf(two.p, "mate", "Mixed"), {}, /No contact of Mixed can be read/);
}
{
  // A plated hole can be touched on both faces.
  const pin = (name, layer) => {
    const def = D.component(name, ["1"]), item = part(def, "J1", 10, 10, {layer});
    Object.assign(def.footprint.pads[0], {w: 2, h: 2, drill: 1, layer: "Multi", shape: "round"}); def.footprint.bodies3d = block("b", 2, 2, 2).footprint.bodies3d;
    const p = board(name, [item], [def]);
    publish(p, "Pins", [contact("P", "", item.id, "1")]);
    return p;
  };
  for (const layer of ["Top", "Bottom"]) {
    const q = product(["Host", pin("Host", "Top")], ["Card", pin("Card", layer)]).place("Host", [0, 0, 0]), pose = q.seat(q.connect("Plug", ["Host", "Pins"], ["Card", "Pins"]), {height: 5});
    assert.deepEqual([pose.turn[0], kinds(q.fit())], [layer === "Top" ? 180 : 0, ["fit-unchecked/height"]], "the side its part is on lies on the other board; unstated connector emits Height not checked hint");
    assert.deepEqual(q.fit().mates[0].height, [5, 5]);
  }
}
{
  // A contact with a pad on each face: each is on its own face only, and the board is placed by the one that fits.
  const edge = D.component("Edge", ["1", "2"]), [one, two] = edge.footprint.pads;
  edge.footprint.pads = [{...one, x: 0, layer: "Top"}, {...one, x: 8, layer: "Bottom"}, {...two, x: 8, y: 6, layer: "Bottom"}];
  const card = board("Card", [part(edge, "J1", 10, 10)], [edge]), host = board("Host", [{...D.land("1", 20, 20, "N"), layer: "Top"}, {...D.land("2", 20, 26, "N"), layer: "Top"}]), items = boardOf(host).items;
  publish(card, "One", [{...contact("P", "", boardOf(card).items[0].id, "1"), land: true}]); publish(card, "Both", ["1", "2"].map(n => ({...contact(n, "", boardOf(card).items[0].id, n), land: true})));
  publish(host, "One", [contact("P", "", items[0].id)]); publish(host, "Both", items.map(i => contact(i.number, "", i.id)));
  const q = product(["Host", host], ["Card", card]).place("Host", [0, 0, 0]), met = () => q.fit().findings.filter(f => f.kind === "contact-apart").map(f => [f.reason, f.values?.[0]]);
  const mate = q.connect("Bay", ["Host", "One"], ["Card", "One"]);
  q.place("Card", [2, -10, 10]);
  assert.deepEqual(met(), [], "the Bottom pad over the land");
  q.place("Card", [10, -10, 10]);
  assert.deepEqual(met(), [["beside", 8]], "the Top pad over it looks away");
  q.place("Card", [10, -30, 10], [180, 0, 0]);
  assert.deepEqual(met(), [], "turned over, the Top pad");
  q.place("Card", [2, -30, 10], [180, 0, 0]);
  assert.deepEqual(met(), [["beside", 8]], "only laminate over the land");
  q.seat(mate, {height: 3});
  assert.deepEqual([met(), q.fit().mates[0].height], [[], [3, 3]]);
  // The second contact is on the bottom face only, so the first is touched there too.
  q.place("Card", [0, 0, 50]);
  const pose = q.seat(q.connect("Wide", ["Host", "Both"], ["Card", "Both"]), {height: 3});
  S.edit(q.p, {op: "remove", id: mate});
  assert.deepEqual([pose.turn, met(), q.fit().mates[0].height], [[0, 0, 0], [], [3, 3]]);
}
{
  // A contact with several pads on one face is taken where the other contacts put it, whichever is nearest the origin.
  const single = {1: [[0, 0]], 2: [[3, 1]], S: [[-4, 0], [9, 2]]}, poles = {1: [[0, 0], [0, 10]], 2: [[5, 0], [5, 14]]}, make = (name, side, angle, pattern) => {
    const names = Object.keys(pattern), def = D.component(name, names);
    def.footprint.pads = def.footprint.pads.flatMap(pad => pattern[pad.number].map(([x, y]) => ({...pad, x: side * x, y})));
    const p = board(name, [part(def, "J1", 20, 15, {angle})], [def]);
    publish(p, "All", names.map(n => contact(n, "", boardOf(p).items[0].id, n)));
    return p;
  };
  // The card is turned over, so its pads are drawn as a mirror image. No contact of the poles has one pad only.
  for (const pattern of [single, poles]) for (const angle of [0, 90, 180, -37.5]) {
    const q = product(["Host", make("Host", 1, 0, pattern)], ["Card", make("Card", -1, angle, pattern)]).place("Host", [0, 0, 0]);
    q.seat(q.connect("Bay", ["Host", "All"], ["Card", "All"]), {height: 5});
    assert.deepEqual(q.fit().findings.filter(f => f.kind === "contact-apart").map(f => f.text), [], "at " + angle);
  }
  // Two rows of the same poles: every pad meets, not one row with the other one of the card.
  const rows = {1: [[0, 0], [0, 12]], 2: [[4, 0], [4, 12]]};
  for (const angle of [0, 180]) {
    const q = product(["Host", make("Host", 1, 0, rows)], ["Card", make("Card", -1, angle, rows)]).place("Host", [0, 0, 0]);
    q.seat(q.connect("Bay", ["Host", "All"], ["Card", "All"]), {height: 5});
    near(through(q.poses().matrices.get(q.id("Card")), [20, -15, 0]).slice(0, 2), [20, -15], 1e-6, "part over part at " + angle);
  }
}
{
  // Two boards that are tilted against each other: the same answer whichever of them the connection starts from.
  const plate = (name, layer) => { const p = board(name, [{...D.land("1", 10, 10, "N"), layer, w: 4, h: 4}], [], [20, 20]); publish(p, "Face", [contact("P", "", boardOf(p).items[0].id)]); return p; };
  const low = plate("Low", "Top"), high = plate("High", "Bottom"), [on, own] = [low, high].map(p => D.faceOf(p, "Face").contacts[0].id);
  const [there, back] = [["Low", "High"], ["High", "Low"]].map(names => {
    const q = product(["Low", low], ["High", high]).place("Low", [0, 0, 0]).place("High", [-1.5, -0.22, 0.01], [-0.67, 5.44, 0], ["Low", on], own);
    q.connect("Bay", ...names.map(n => [n, "Face"]));
    return q.fit({gap: 0});
  });
  assert.deepEqual([kinds(there), there.mates[0].height], [kinds(back), back.mates[0].height]);
}

// ------------------------------------------------------------------ clearance
{
  // A post of the card goes through a hole of the host.
  const post = block("Post", 2, 2, 8), host = board("Host", [drill(20, 15, 3)]), solid = board("Solid", []), card = board("Card", [part(post, "H1", 10, 10)], [post], [20, 20]);
  const over = (under, dx = 0, gap) => product(["Under", under], ["Card", card]).place("Under", [0, 0, 0]).place("Card", [10 + dx, -25, 6], [180, 0, 0]).fit({gap});
  assert.deepEqual(kinds(over(host, 0, 0.05)), [], "clear of the hole's wall");
  assert.deepEqual(kinds(over(host, 0, 0.5)), ["boards-close"]);
  // The corner of a 2 mm square is 1.414 mm from the axis of a hole of 1.5 mm radius.
  near(over(host, 0, 0.5).findings[0].values, [0.0858, 0.5], 0.01);
  const hit = over(solid, 0, 0.5).findings, ends = hit[0].ends;
  assert.deepEqual([hit.length, hit[0].kind, hit[0].severity, globalThis.WaffleAssemblyFindings.isWaivable(hit[0])], [1, "boards-collide", "Error", true]);
  assert.match(hit[0].text, /^(Under \(the board\) and Card \(H1\)|Card \(H1\) and Under \(the board\)) go into each other by at least [\d.]+ mm\.$/);
  assert.deepEqual(ends.map(e => e.ref ?? e.part).sort(), ["H1", "board"]);
  assert.equal(ends.find(e => e.ref).object, boardOf(card).items[0].id);
  assert.ok(hit[0].at[0] > 18.9 && hit[0].at[0] < 21.1 && hit[0].at[1] > -16.1 && hit[0].at[1] < -13.9);
  assert.deepEqual(kinds(over(host, 1, 0)), ["boards-collide"], "beside the hole");
  // A board on a spacer touches it and is not in it. It is as near as it can be.
  const spacer = product(["Card", card], ["Lid", solid]).place("Card", [0, 0, 0]).place("Lid", [0, 0, 0]);
  const top = Math.max(...globalThis.WaffleCollision3D.bodies(boardOf(card), new Map([[post.id, post]]), {project: card}).list.map(b => b.box[5]));
  for (const turn of [[0, 0, 0], [0, 0, 33.3]]) {
    const on = spacer.place("Lid", [-5, 15, top], turn);
    assert.deepEqual([kinds(on.fit()), on.fit().findings[0].values, kinds(on.fit({gap: 0}))], [["boards-close"], [0, 1], []]);
    assert.match(texts(on.fit())[0], / touch\. The clearance is 1 mm\.$/);
  }
  assert.deepEqual(kinds(spacer.place("Lid", [-5, 15, top - 0.1]).fit({gap: 0})), ["boards-collide"]);
  // A part with a mark 0.01 mm deep printed in its top, from a STEP file, under a lid with more triangles than the part has.
  const line = points => points.map((a, i) => ({a, b: points[(i + 1) % points.length]})), body = rect(4, 2), print = [[-1.5, -0.5], [-1, -0.5], [-1, 0], [-1.5, 0]];
  const cube = {id: "s", kind: "pcb", name: "Cube", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}, model = STEP.model({name: "Cube", documents: [cube], library: []}, "s", {components: false});
  Object.assign(model, {parts: [], layers: []});
  model.board.bodies = [[[body, [...print].reverse()], 0, 3], [[print], 2.99, 3]].map(([loops, z0, z1], i) => ({name: "S" + i, prism: {loops: loops.map(line), z0, z1}}));
  const marked = D.component("Marked", ["1"]);
  marked.footprint.model3d = {stepText: STEP.step(model, {deterministic: true}), offset: [0, 0, 0], rotation: [0, 0, 0]};
  const chip = board("Chip", [part(marked, "U1", 10, 10)], [marked]), lid = board("Lid", Array.from({length: 40}, (_, i) => drill(25 + i % 8, 3 + Math.floor(i / 8) * 2, 0.5)));
  const face = globalThis.WaffleCollision3D.bodies(boardOf(chip), new Map([[marked.id, marked]]), {project: chip}).list[0].box[5];
  for (const names of [["Chip", "Lid"], ["Lid", "Chip"]]) for (const [z, found] of [[face, "boards-close"], [face - 0.05, "boards-collide"]])
    assert.deepEqual(kinds(product(...names.map(n => [n, n === "Chip" ? chip : lid])).place("Chip", [0, 0, 0]).place("Lid", [0, 0, z]).fit()), [found], names + " " + z);
  assert.equal(globalThis.WaffleProjectRules.betweenBoards(A.project("Def")).gap, 1);
  assert.throws(() => S.edit(spacer.p, {op: "set_clearance", gap: -1}), /clearance distance|0 or more/);
}
{
  // The spring of a direct connection may be pressed by the card it touches. Nothing else may.
  const spring = block("Spring", 1, 1, 3), wall = block("Wall", 1, 1, 3), host = board("Host", [part(spring, "X1", 10, 10), part(wall, "W1", 20, 10)], [spring, wall]), card = board("Card", [D.land("1", 5, 5, "N")], [], [8, 8]);
  publish(host, "Bay", [contact("P", "", boardOf(host).items[0].id, "1")]); publish(card, "Edge", [contact("P", "", boardOf(card).items[0].id)]);
  const q = product(["Host", host], ["Card", card]).place("Host", [0, 0, 0]), mate = q.connect("Bay", ["Host", "Bay"], ["Card", "Edge"]), bodies = r => r.findings.filter(f => f.kind !== "fit-unchecked").map(f => [f.kind, f.ends.map(e => e.ref ?? e.part).sort()]);
  const copper = M.datum(boardOf(card), new Map()).copper.get("Bottom")[0];
  // The spring stands 3 mm over the host's copper. The card's laminate is as far above its land as the copper is thick.
  q.seat(mate, {height: 2.6 + copper});
  const pressed = q.fit();
  assert.deepEqual(bodies(pressed), []);
  near(pressed.mates[0].compression, 0.4, 1e-3);
  assert.equal(pressed.mates[0].mate, mate);
  q.seat(mate, {height: 3.3});
  assert.deepEqual([bodies(q.fit()), q.fit().mates[0].compression], [[], null], "nor is it too near");
  // The same boards with a cable between them do not touch: then the spring is in the way.
  const wires = {id: mate, harness: {name: "Lead", parts: []}};
  q.connect("Bay", ["Host", "Bay"], ["Card", "Edge"], wires);
  assert.deepEqual([bodies(q.fit()), q.fit().mates], [[["boards-close", ["X1", "board"]]], []]);
  q.connect("Bay", ["Host", "Bay"], ["Card", "Edge"], {id: mate});
  // Turned over the wall, the card goes into that.
  boardOf(card).outline = [[0, 0], [20, 0], [20, 8], [0, 8]];
  q.seat(mate, {height: 2.6});
  assert.deepEqual(bodies(q.fit()), [["boards-collide", ["W1", "board"]]]);
  boardOf(host).items[1].layer = "Bottom";
  assert.deepEqual(bodies(q.fit()), []);

  // Pressed through the card and out of it, and wherever the boards stand, the spring is told as deep as it is.
  boardOf(card).outline = [[0, 0], [8, 0], [8, 8], [0, 8]];
  for (const [at, turn] of [[[0, 0, 0], [0, 0, 0]], [[7, -3, 2], [31, -12, 77]], [[0, 0, 0], [180, 0, 0]]]) {
    q.place("Host", at, turn);
    for (const height of [2.4, 2.2, 1.5, 1, 0.1]) for (const instance of [q.id("Card"), q.id("Host")]) {
      if (instance === q.id("Host")) { q.place("Card", at, turn); S.edit(q.p, {op: "place", instance, pose: null}); }
      q.seat(mate, {height, instance});
      near(q.fit().mates[0].compression, 3 - height + copper, 1e-3, JSON.stringify([turn, height]));
      if (instance === q.id("Host")) { q.place("Host", at, turn); }
    }
  }
  // A card that has passed the host's face looks away from it: the spring in it is then a collision.
  q.place("Host", [0, 0, 0]);
  const pose = q.seat(mate, {height: 0});
  S.edit(q.p, {op: "place", instance: q.id("Card"), pose: {...pose, at: [0, 0, -0.5]}});
  assert.ok(bodies(q.fit()).some(([kind, ends]) => kind === "boards-collide" && ends.includes("X1")));
  assert.equal(q.fit().mates[0].compression, null);
  // Two connections on one part both tell how far it is pressed.
  const twin = product(["Host", host], ["Card", card]).place("Host", [0, 0, 0]);
  publish(host, "Again", [contact("P", "", boardOf(host).items[0].id, "1")]);
  twin.children = D.load(twin.p, [host, card]);
  twin.seat(twin.connect("First", ["Host", "Bay"], ["Card", "Edge"]), {height: 2.5});
  twin.connect("Second", ["Host", "Again"], ["Card", "Edge"]);
  assert.deepEqual(twin.fit().mates.map(m => Math.round(m.compression * 1e3)), [465, 465]);
  // A contact that is gone was not compared, and the answer says so.
  const lands = boardOf(card).items;
  twin.place("Card", [0, 0, 20]);
  boardOf(card).items = [];
  const gone = twin.fit();
  assert.deepEqual([gone.complete, kinds(gone), gone.diagnostics.map(d => d.reason)], [false, [], ["contact", "contact"]]);
  assert.match(gone.diagnostics[0].text, /^(First|Second): 1 of 1 contact pair is not compared, because a contact is gone or cannot be read\.$/);
  boardOf(card).items = lands;

  // Two bare lands on each other: the boards may be as near as that, but not in each other.
  const pads = (name, layer) => { const p = board(name, [{...D.land("1", 5, 5, "N"), layer}], [], [10, 10]); publish(p, "Pad", [contact("P", "", boardOf(p).items[0].id)]); return p; };
  const flat = product(["Base", pads("Base", "Top")], ["Module", pads("Module", "Bottom")]).place("Base", [0, 0, 0]), solder = flat.connect("Solder", ["Base", "Pad"], ["Module", "Pad"]);
  flat.seat(solder);
  assert.deepEqual([bodies(flat.fit()), flat.fit().mates[0].height], [[], [0, 0]]);
  const on = S.read(flat.p).instances.get(flat.id("Module")).pose;
  S.edit(flat.p, {op: "place", instance: flat.id("Module"), pose: {...on, at: [0, 0, -0.5]}});
  assert.ok(kinds(flat.fit()).includes("boards-collide"));
  // So are lands that a component holds and nothing stands on, and those of a part that is not fitted.
  const lone = (name, layer, more, def = D.component(name, ["1"])) => { const p = board(name, [part(def, "J1", 5, 5, {layer})], [Object.assign(def, more)], [10, 10]); publish(p, "Pad", [contact("P", "", boardOf(p).items[0].id, "1")]); return p; };
  const soldered = (...two) => { const q = product(["Base", two[0]], ["Module", two[1]]).place("Base", [0, 0, 0]); q.seat(q.connect("Solder", ["Base", "Pad"], ["Module", "Pad"])); return q; };
  const cast = soldered(lone("Base", "Top", {componentKind: "mechanical"}), lone("Module", "Bottom", {componentKind: "netTie"})).fit();
  assert.deepEqual([cast.complete, kinds(cast)], [true, []]);
  const guessed = soldered(lone("Base", "Top"), lone("Module", "Bottom")).fit();
  assert.deepEqual([guessed.complete, kinds(guessed), guessed.mates[0].compression], [false, ["fit-unchecked/size", "fit-unchecked/size", "fit-unchecked/height"], null], "a guessed size tells no compression");
  const bare = lone("Base", "Top", {}, block("Spring", 2, 2, 3)), V = globalThis.WaffleVariants;
  V.create(bare, {name: "Bare"});
  V.setParts(bare, V.find(bare, "Bare").id, [V.keyOf(boardOf(bare).items[0])], {fitted: false});
  const without = soldered(bare, pads("Module", "Bottom"));
  assert.equal(without.fit().mates[0].compression > 2.9, true);
  S.edit(without.p, {op: "set", id: without.id("Base"), values: {variant: V.find(bare, "Bare").id}});
  assert.deepEqual(kinds(without.fit()), []);
}
{
  // A card in a cage: its springs are pressed, and the roof over the card is not counted as depth.
  const cage = block("Cage", 1, 1, 3), roof = {...block("Roof", 4, 4, 6, 5).footprint.bodies3d[0], sourceRecord: "roof"};
  cage.footprint.bodies3d.push(roof);
  const host = board("Host", [part(cage, "X1", 10, 10)], [cage]), card = board("Card", [D.land("1", 5, 5, "N")], [], [10, 10]);
  publish(host, "Bay", [contact("P", "", boardOf(host).items[0].id, "1")]); publish(card, "Edge", [contact("P", "", boardOf(card).items[0].id)]);
  const q = product(["Host", host], ["Card", card]).place("Host", [0, 0, 0]);
  q.seat(q.connect("Bay", ["Host", "Bay"], ["Card", "Edge"]), {height: 2.8});
  near(q.fit().mates[0].compression, 0.165, 1e-3);
}
{
  // A board that rests on many parts is drawn in once at most, whichever of the two comes first.
  const post = block("Post", 1, 1, 3), card = board("Card", Array.from({length: 30}, (_, i) => part(post, "U" + i, 3 + i % 10 * 3, 3 + Math.floor(i / 10) * 3)), [post]), lid = board("Lid", Array.from({length: 60}, (_, i) => drill(4.5 + i % 12 * 3, 4.5 + Math.floor(i / 12) * 3, 0.8)));
  const top = M.datum(boardOf(card), new Map()).copper.get("Top")[1] + 3, MD = globalThis.WaffleMeshDistance;
  assert.ok(MD, "loaded");
  for (const names of [["Lid", "Card"], ["Card", "Lid"]]) {
    const C = globalThis.WaffleCollision3D, big = C.boardBVH(C.bodies(boardOf(lid), new Map(), {project: lid, holes: true}).model, {tolerance: C.CHORD}).count;
    const q = product(...names.map(n => [n, n === "Lid" ? lid : card])).place("Card", [0, 0, 0]).place("Lid", [0, 0, top]), keep = Float64Array.from;
    let drawn = 0;
    // The drawing in copies the triangles it moves.
    Float64Array.from = function (v, ...rest) { if (v?.length === big * 9) drawn++; return keep.call(this, v, ...rest); };
    try { assert.equal(q.fit().findings.length, 30); } finally { Float64Array.from = keep; }
    assert.ok(drawn <= 1, names.join() + ": " + drawn);
  }
}
{
  // Boards anywhere, against a reference that knows nothing of the trees, the search for near bodies or the frames.
  const {triTriDistance} = globalThis.WaffleMeshDistance;
  let seed = 7;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647, pick = (lo, hi) => Math.round((lo + random() * (hi - lo)) * 100) / 100;
  const QUADS = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]], substrate = M.datum(boardOf(board("Any", [])), new Map()).substrate[1];
  const triangles = corners => Float64Array.from(QUADS.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]).flatMap(i => corners[i]));
  const corners = ([x0, y0, z0, x1, y1, z1], at, turn) => [0, 1, 2, 3, 4, 5, 6, 7].map(i => moved([i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0], at, turn));
  const inside = (p, box, at, turn) => { // seen from the box
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(v => moved(v, [0, 0, 0], turn)), d = p.map((v, k) => v - at[k]), q = axes.map(a => a[0] * d[0] + a[1] * d[1] + a[2] * d[2]);
    return q.every((v, k) => v > box[k] && v < box[k + 3]);
  };
  let touching = 0, close = 0, clear = 0;
  for (let round = 0; round < 40; round++) {
    const make = name => {
      const size = [pick(8, 20), pick(8, 20)], defs = [0, 1, 2].map(k => ({w: pick(1, 5), h: pick(1, 5), z: pick(0.5, 6), k})), lib = defs.map(d => block("B" + d.k, d.w, d.h, d.z)), items = lib.map((def, k) => part(def, "U" + k, pick(2, size[0] - 2), pick(2, size[1] - 2)));
      const p = board(name, items, lib, size), up = M.datum(boardOf(p), new Map()).copper.get("Top")[1];
      return {p, boxes: new Map([["board", [0, -size[1], 0, size[0], 0, substrate]], ...items.map((i, k) => [i.id, [i.x - defs[k].w / 2, -i.y - defs[k].h / 2, up, i.x + defs[k].w / 2, -i.y + defs[k].h / 2, up + defs[k].z]])])};
    };
    const list = [make("P"), make("Q")], gap = pick(0.2, 2), poses = [[[0, 0, 0], [0, 0, 0]], [[pick(-10, 10), pick(-10, 10), pick(-9, 9)], [pick(-180, 180), pick(-180, 180), pick(-180, 180)]]];
    const q = product(["P", list[0].p], ["Q", list[1].p]).place("P", ...poses[0]).place("Q", ...poses[1]), got = new Map(q.fit({gap}).findings.map(f => [["P", "Q"].map(n => { const e = f.ends.find(e => e.instance === q.id(n)); return e.object ?? e.part; }).join(), f]));
    for (const [a, one] of list[0].boxes) for (const [b, two] of list[1].boxes) {
      const [P, Q] = [corners(one, ...poses[0]), corners(two, ...poses[1])], [s, t] = [triangles(P), triangles(Q)];
      let d = Infinity;
      for (let i = 0; i < s.length; i += 9) for (let j = 0; j < t.length; j += 9) d = Math.min(d, Math.sqrt(triTriDistance(s, i, t, j, Infinity).dSq));
      if (P.some(p => inside(p, two, ...poses[1])) || Q.some(p => inside(p, one, ...poses[0]))) d = 0;
      if (Math.abs(d - gap) < 0.01 || d > 0 && d < 0.01) continue;
      const f = got.get(a + "," + b), why = JSON.stringify([round, d, gap, f?.text]);
      // What goes in by less than 0.03 mm counts as touching.
      if (d === 0) { touching++; assert.ok(f?.kind === "boards-collide" || f?.values[0] === 0, why); }
      else if (d < gap) { close++; assert.equal(f?.kind, "boards-close", why); near(f.values[0], d, 1e-3, why); }
      else { clear++; assert.equal(f, undefined, why); }
    }
    for (const f of got.values()) assert.ok(f.ends[0].instance < f.ends[1].instance, "in one order, wherever the boards are");
  }
  assert.ok(touching > 40 && close > 20 && clear > 100, [touching, close, clear].join());
}
{
  // Of a part with two bodies the nearer one is told, and the deeper one.
  const two = block("Two", 2, 2, 3), low = block("Low", 2, 2, 5).footprint.bodies3d[0];
  two.footprint.bodies3d.push({...low, sourceRecord: "tall", rings: [rect(1, 1).map(([x, y]) => [x + 5, y])]});
  const card = board("Card", [part(two, "U1", 10, 10)], [two]), lid = board("Lid", []), top = M.datum(boardOf(card), new Map()).copper.get("Top")[1];
  const q = product(["Card", card], ["Lid", lid]).place("Card", [0, 0, 0]), at = (z, gap) => q.place("Lid", [0, 0, top + z]).fit({gap}).findings;
  for (const turn of [0, 1]) {
    if (turn) two.footprint.bodies3d.reverse();
    assert.deepEqual(at(5.5, 4).map(f => [f.kind, f.values]).filter(([, [d]]) => d < 1), [["boards-close", [0.5, 4]]]);
    assert.deepEqual(at(2.8, 0).map(f => f.kind), ["boards-collide"]);
    assert.ok(at(2.8, 0)[0].values[0] > 0.4, "the low one is only 0.2 mm in");
  }
  // Two boards in the same place are in each other, though their faces only touch.
  const same = product(["One", lid], ["Two", lid]).place("One", [0, 0, 0]).place("Two", [0, 0, 0]);
  assert.deepEqual([kinds(same.fit()), same.fit().findings[0].values], [["boards-collide"], []]);
  assert.match(texts(same.fit())[0], /go into each other\.$/, "without a depth of 0");
  // A finding has the same key whichever board stands on the other.
  const pads = board("Pads", [D.land("1", 5, 5, "N")]);
  publish(pads, "Face", [contact("P", "", boardOf(pads).items[0].id)]);
  const land = D.faceOf(pads, "Face").contacts[0].id, stack = product(["One", pads], ["Two", pads]);
  const [under, over] = [["One", "Two"], ["Two", "One"]].map(([a, b]) => stack.place(a, [0, 0, 0]).place(b, [0, 0, 0], [0, 0, 0], [a, land], land).fit().findings);
  assert.deepEqual(under.map(f => f.key), over.map(f => f.key));
  // A mounting hole without a body has no size of its own: nothing is guessed for it.
  const hole = D.component("Hole", ["1"]);
  Object.assign(hole.footprint.pads[0], {drill: 3, w: 3, h: 3, plated: false, layer: "Multi", shape: "round"});
  const held = product(["Plate", board("Plate", [part(hole, "H1", 20, 15)], [hole])], ["Lid", lid]).place("Plate", [0, 0, 0]).place("Lid", [0, 0, top]).fit({gap: 0});
  assert.deepEqual([kinds(held), held.simplified, held.complete], [[], [], true]);
  // A row that cannot be read may be a board in the way.
  const row = "assembly." + globalThis.WaffleUUID.next();
  same.place("Two", [100, 0, 0]);
  assert.equal(same.fit().complete, true);
  same.p[row] = {format: "waffle-assembly-1", type: "screw", name: "M3"};
  assert.deepEqual([S.read(same.p).problems.length, same.fit().complete], [1, false]);
}
{
  // What cannot be looked at is told, and never reads as clear.
  const doc = {id: "s", kind: "pcb", name: "Cube", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}, model = STEP.model({name: "Cube", documents: [doc], library: []}, "s", {components: false});
  const line = pts => pts.map((p, i) => ({a: p, b: pts[(i + 1) % pts.length]}));
  Object.assign(model, {parts: [], layers: []});
  const solid = (...prisms) => { model.board.bodies = prisms.map(([loops, z0, z1], i) => ({name: "Solid" + i, prism: {loops: loops.map(line), z0, z1}})); return STEP.step(model, {deterministic: true}); };
  const text = solid([[rect(4, 4)], 0, 6]), def = id => { const d = D.component(id, ["1"]); d.footprint.model3d = {offset: [0, 0, 0], rotation: [0, 0, 0]}; return d; };
  const kept = def("Kept"), ref = {sha256: "a".repeat(64), byteLength: text.length, mediaType: "model/step"}, guess = D.component("Guess", ["1", "2"]);
  kept.footprint.model3d.model = ref;
  const card = board("Card", [part(kept, "U1", 10, 10), part(guess, "U2", 30, 20)], [kept, guess]), lid = board("Lid", []), q = product(["Card", card], ["Lid", lid]).place("Card", [0, 0, 0]).place("Lid", [0, 0, 5]);
  const unread = q.fit({gap: 0});
  assert.deepEqual([unread.complete, kinds(unread), unread.diagnostics.map(d => d.reason)], [false, ["fit-unchecked/size"], ["model"]], "what was not looked at first");
  assert.match(unread.diagnostics[0].text, /^Card is not checked in full: U1 \(3D model missing or not readable\)\.$/);
  assert.match(texts(unread)[0], /^Card has 1 part without a 3D body or a height, so the size is only a guess: U2\.$/);
  // Its height makes it an estimate.
  card.library.find(d => d.id === guess.id).height = 2;
  assert.deepEqual(unread.simplified.map(s => [s.object, s.ref]), boardOf(card).items.map(i => [i.id, i.ref]), "each part once");
  const asked = [], read = q.fit({gap: 0, modelMesh: (asset, inline) => { asked.push(asset?.model?.sha256 ?? inline); return globalThis.WaffleSTEPImport.ensure(text); }});
  assert.deepEqual([read.complete, kinds(read)], [true, ["boards-collide", "fit-unchecked/estimate"]], "an estimate for a part without a body is told, and is all there is");
  assert.deepEqual([...new Set(asked)], [ref.sha256]);
  // A finding of a part whose size is not its own says so.
  const low = q.place("Lid", [0, 0, 2]).fit({gap: 0, modelMesh: () => globalThis.WaffleSTEPImport.ensure(text)});
  assert.ok(texts(low).some(t => /\(U2, its size estimated\)/.test(t)) && texts(low).some(t => /\(U1\)/.test(t)));
  // The model stands where its board does.
  const far = z => q.place("Card", [300, 0, 50], [90, 0, 0]).place("Lid", [300, z, 50], [90, 0, 0]).fit({gap: 0, modelMesh: () => globalThis.WaffleSTEPImport.ensure(text)});
  assert.deepEqual([kinds(far(-5)), kinds(far(-9))], [["boards-collide", "fit-unchecked/estimate"], ["fit-unchecked/estimate"]]);

  // The enclosure of a child stands with it and is no matter of that child here.
  const box = solid([[rect(60, 50), rect(50, 40).reverse()], -2, 10]);
  boardOf(card).items = [];
  boardOf(card).mcad = {enclosure: {name: "Case", text: box, offset: [20, -15, 0], rz: 0}};
  const cased = at => q.place("Card", [100, 0, 0]).place("Lid", at).fit();
  assert.deepEqual(kinds(cased([100, 0, 5])), [], "inside it");
  assert.match(texts(cased([106, 0, 5]))[0], /(the enclosure Case\) and Lid \(the board\)|Lid \(the board\) and Card \(the enclosure Case\)) go into each other/);
  delete boardOf(card).mcad.enclosure.text;
  const missing = cased([106, 0, 5]);
  assert.deepEqual([missing.complete, missing.diagnostics.map(d => d.text)], [false, ["Card is not checked in full: Case (enclosure not loaded)."]]);
  delete boardOf(card).mcad;

  // A board without an outline has no solid, and one alone has nothing to be near to.
  boardOf(card).outline = [];
  assert.deepEqual([cased([100, 0, 5]).complete, cased([100, 0, 5]).diagnostics.map(d => d.reason)], [false, ["model"]]);
  const alone = product(["Lid", lid]);
  assert.deepEqual([alone.fit().complete, alone.fit().notChecked], [false, ["placement and clearance"]]);
  assert.deepEqual([alone.place("Lid", [0, 0, 0]).fit().complete, kinds(alone.fit())], [true, []]);
}
{
  // The copper of a flexible tail lies lower than that of the rigid part. The board is placed flat, which is said.
  const ST = globalThis.WaffleStackup, RF = globalThis.WaffleRigidFlex, p = board("Tail", [{...D.land("1", 10, 15, "N"), layer: "Top"}, {...D.land("2", 90, 15, "N"), layer: "Top"}], [], [100, 30]), b = boardOf(p), st = ST.preset(4);
  delete st.derived;
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Inner 1", "Inner 2"], st.layers.filter(ST.isCopper))}];
  b.stackup = JSON.parse(JSON.stringify(st));
  ST.splitRegion(b, {a: [50, -1], b: [50, 31]});
  ST.assignStack(b, RF.regions(b).find(g => RF.geometry.inside([80, 15], g.points)).id, "flex");
  publish(p, "Ends", b.items.map(i => contact(i.number, "", i.id)));
  const [rigid, tail] = D.faceOf(p, "Ends").contacts.map(c => c.id), q = product(["Tail", p]), z = id => q.place("Tail", [0, 0, 0], [0, 0, 0], null, id).poses().matrices.get(q.id("Tail"))[14];
  const regions = RF.regionsResolved(b, new Map()), places = M.places(regions, M.datum(b, new Map())), at = x => { const s = places.at([x, 15]); return s.copper.get(s.foil.Top)[1]; };
  near([z(rigid), z(tail)], [-at(10), -at(90)]);
  assert.ok(Math.abs(at(10) - at(90)) > 0.05, "the two heights differ");
  RF.addBend(b, {a: [70, 0], b: [70, 30], angle: 90, radius: 2, name: "B1"});
  // W7: A valid bend folds the board (contact 2 moves up in Z and inward in X; no false fit-unchecked/flexible).
  const bent = q.fit();
  assert.deepEqual([bent.complete, texts(bent)], [true, []]);
  const zFolded = q.place("Tail", [0, 0, 0], [0, 0, 0], null, tail).poses().matrices.get(q.id("Tail"))[14];
  assert.ok(Math.abs(zFolded - (-at(90))) > 5, "folded tail contact shifts significantly in Z after 90-degree bend");
  // An unevaluable bend (inside a rigid region) is reported honestly as not checked (Hint, never an Error).
  RF.addBend(b, {a: [20, 0], b: [20, 30], angle: 90, radius: 2, name: "BadBend"});
  const badFold = q.fit();
  assert.equal(badFold.complete, false);
  assert.deepEqual(kinds(badFold), ["fit-unchecked/flexible"]);
  assert.equal(badFold.findings[0].severity, "Hint");
}

// ------------------------------------------------------------------ the demonstration product
{
  const d = D.build({harness: false}), {product: p, children, instances, mates} = d, place = (instance, pose) => S.edit(p, {op: "place", instance, pose});
  place(instances.host, {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]});
  mates.forEach((mate, k) => place(instances.cards[k], F.seat(p, children, mate, {height: 1.5})));
  // The bays are as wide as the cards, so the cards stand edge to edge.
  const r = F.clearance(p, children), saved = D.reopen(p);
  assert.deepEqual([r.complete, kinds(r), r.mates.map(m => m.height)], [false, ["boards-close", "boards-close", "boards-close", "fit-unchecked/size", "fit-unchecked/height", "fit-unchecked/height", "fit-unchecked/height", "fit-unchecked/height"], mates.map(() => [1.5, 1.5])]);
  assert.deepEqual(F.clearance(saved, D.load(saved, d.owners)), r, "the same after save and reopen");
  // Rows in another order, and a board with another name, give the same findings.
  place(instances.cards[1], {...S.read(p).instances.get(instances.cards[0]).pose, at: [2, 0, 0.5]});
  const worse = F.clearance(p, children), turned = Object.fromEntries(Object.entries(p).reverse());
  assert.ok(worse.findings.some(f => f.kind === "boards-collide"));
  assert.deepEqual(F.clearance(turned, D.load(turned, d.owners)), worse);
  S.edit(p, {op: "set", id: instances.cards[1], values: {name: "Another"}});
  assert.deepEqual(F.clearance(p, children).findings.map(f => f.key), worse.findings.map(f => f.key));
  // A part the variant leaves out is not in the way.
  S.edit(p, {op: "set", id: instances.host, values: {variant: d.noId}});
  const refs = x => new Set(x.simplified.map(s => s.ref));
  assert.deepEqual([refs(r).has("X9"), refs(F.clearance(p, children)).has("X9")], [true, false]);
}

// ------------------------------------------------------------------ meshes (viewer), folded flex, enclosures, stack-up mask, 20-copy buffer sharing, table cables & loose parts
{
  // Stack-up solder mask colour, board walls array, component meshes, and child enclosure.
  const def = block("IC", 6, 4, 2), card = board("BlueCard", [part(def, "U1", 10, 10)], [def], [30, 20]);
  const doc = boardOf(card), ST = globalThis.WaffleStackup;
  const st = ST.preset(2); delete st.derived;
  for (const l of st.layers) if (l.type === "Solder Mask") l.color = "#123d8a";
  doc.stackup = st;
  const encStep = STEP.export(board("Enc", [], [], [34, 24]), null, {deterministic: true});
  doc.mcad = {enclosure: {name: "Shell", text: encStep, offset: [-2, 2, -1], rz: 0}};
  const q = product(...Array.from({length: 20}, (_, k) => ["Copy " + (k + 1), card]));
  for (let k = 0; k < 20; k++) q.place("Copy " + (k + 1), [k * 40, 0, 0]);
  const srcId = [...S.read(q.p).sources.keys()][0], childKey = D.keyOf(q.p, srcId);
  const m = F.meshes(q.p, q.children, {child: childKey, pcb: doc.id, variant: null});
  assert.equal(m.folded, false);
  assert.equal(m.hasEnclosure, true);
  assert.ok(m.parts.some(p => p.kind === "board"), "has board mesh");
  assert.ok(m.parts.some(p => p.kind === "component"), "has component mesh");
  assert.ok(m.parts.some(p => p.kind === "enclosure" && p.opacity < 1), "has child enclosure mesh");
  const brd = m.parts.find(p => p.kind === "board");
  assert.ok(brd.positions instanceof Float32Array && brd.normals instanceof Float32Array && brd.indices instanceof Uint32Array);
  assert.ok(brd.walls instanceof Float32Array && brd.walls.length === brd.positions.length / 3, "board mesh carries per-vertex walls array");
  assert.ok(brd.walls.some(w => w === 0) && brd.walls.some(w => w === 1), "walls array marks both caps (0) and walls (1)");
  near(brd.color, [0x12 / 255, 0x3d / 255, 0x8a / 255], 1e-3, "stack-up solder mask colour propagates to board mesh");
  // Sharing one mesh across 20 instances uses 1x typed-array buffers (zero duplication).
  const {matrices} = q.poses();
  assert.equal(matrices.size, 20);
  const placed = [...matrices.values()].flatMap(M => m.parts.map(p => ({...p, matrix: Float32Array.from(M)})));
  assert.equal(new Set(placed.filter(p => p.kind === "board").map(p => p.positions)).size, 1, "20 board instances share one positions buffer");

  // Folded rigid-flex board mesh folds via WaffleFlexFold and preserves walls.
  const RF = globalThis.WaffleRigidFlex, flex = board("FlexMesh", [part(def, "U1", 15, 15), part(def, "U2", 85, 15)], [def], [100, 30]);
  const fdoc = boardOf(flex), fst = ST.preset(4); delete fst.derived;
  const cu = fst.layers.filter(ST.isCopper);
  fst.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], cu)}];
  fdoc.stackup = JSON.parse(JSON.stringify(fst));
  ST.splitRegion(fdoc, {a: [35, -1], b: [35, 31]}); ST.splitRegion(fdoc, {a: [65, -1], b: [65, 31]});
  ST.assignStack(fdoc, RF.regions(fdoc).find(g => RF.geometry.inside([50, 15], g.points)).id, "flex");
  RF.addBend(fdoc, {a: [50, 0], b: [50, 30], angle: 90, radius: 3, name: "B1"});
  const fq = product(["Flex", flex]).place("Flex", [0, 0, 0]);
  const fm = F.meshes(fq.p, fq.children, {child: D.keyOf(fq.p, [...S.read(fq.p).sources.keys()][0]), pcb: fdoc.id, variant: null});
  assert.equal(fm.folded, true, "folded flex mesh reports folded: true");
  let maxZ = -Infinity;
  for (const p of fm.parts) if (p.kind === "board") for (let i = 2; i < p.positions.length; i += 3) if (p.positions[i] > maxZ) maxZ = p.positions[i];
  assert.ok(maxZ > 20, "folded flex board mesh rises in Z (" + maxZ + ")");
  assert.ok(fm.parts.some(p => p.kind === "board" && p.walls instanceof Float32Array), "folded board keeps walls array");

  // Table cable bodies + W8 loose part bodies + cableMeshes typed arrays.
  const aDef = D.component("ConnA", ["1", "2"]), bDef = D.component("ConnB", ["1", "2"]);
  const bA = board("EndA", [part(aDef, "J1", 10, 10)], [aDef], [30, 20]), bB = board("EndB", [part(bDef, "J2", 10, 10)], [bDef], [30, 20]);
  publish(bA, "J1", [contact("A", "", boardOf(bA).items[0].id, "1"), contact("B", "", boardOf(bA).items[0].id, "2")]);
  publish(bB, "J2", [contact("A", "", boardOf(bB).items[0].id, "1"), contact("B", "", boardOf(bB).items[0].id, "2")]);
  const tq = product(["EndA", bA], ["EndB", bB]).place("EndA", [0, 0, 0]).place("EndB", [50, 0, 10]);
  const e1 = globalThis.WaffleUUID.next(), e2 = globalThis.WaffleUUID.next();
  S.edit(tq.p, {op: "connect_cable", name: "T1", cable: {kind: "table", name: "HarnessTable", supply: "ready", ends: [{id: e1, along: 0}, {id: e2, along: 80}], wires: [{[e1]: "A", [e2]: "A"}, {[e1]: "B", [e2]: "B"}]},
    plugs: [{id: e1, on: [tq.id("EndA"), D.faceOf(bA, "J1").id]}, {id: e2, on: [tq.id("EndB"), D.faceOf(bB, "J2").id]}]}, tq.children);
  S.edit(tq.p, {op: "add_part", name: "Spacer", part: {comment: "Brass spacer", mpn: "SP-10", manufacturer: "Keystone"}, quantity: 1,
    pose: {datum: null, on: null, at: [25, -10, 5], turn: [0, 0, 0]}, body: {shape: "cylinder", size: [4, 6]}}, tq.children);
  const bodies = F.cableBodies(tq.p, tq.children);
  assert.ok(bodies.some(g => g.kind === "table" && g.parts.length >= 1), "cableBodies exposes table cable bodies");
  assert.ok(bodies.some(g => g.part && g.name === "Spacer" && g.parts.length === 1), "cableBodies exposes W8 loose part bodies");
  const cm = F.cableMeshes(tq.p, tq.children);
  assert.ok(cm.parts.some(p => p.kind === "strip" && p.positions instanceof Float32Array && p.indices.length > 0), "cableMeshes tessellates table cable");
  assert.ok(cm.parts.some(p => p.kind === "part" && p.name === "Spacer" && p.positions instanceof Float32Array && p.indices.length > 0), "cableMeshes tessellates W8 loose part");

  // Finding 5: WaffleAssemblyFit.meshes() renders inline Altium bodyModels STEP components (not silently dropped).
  const altStep = (() => {
    const sDoc = {id: "s", kind: "pcb", name: "Body", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
    const m = globalThis.WaffleSTEP.model({name: "Body", documents: [sDoc], library: []}, "s", {components: false});
    const r = [[-2, -2], [2, -2], [2, 2], [-2, 2]], loop = r.map((p, i) => ({a: p, b: r[(i + 1) % 4]}));
    Object.assign(m, {parts: [], layers: []});
    m.board.bodies = [{name: "Solid0", prism: {loops: [loop], z0: 0, z1: 9}}];
    return globalThis.WaffleSTEP.step(m, {deterministic: true});
  })();
  const altDef = D.component("AltChip", ["1"]);
  altDef.footprint.bodyModels = [{id: "bm-1", file: "alt.step", stepText: altStep}];
  altDef.footprint.bodies3d = [{sourceRecord: "b3d-1", type: "step", modelId: "bm-1", side: "Top", at: [0, 0], dz: 0, angle: 0, rotation: [0, 0, 0]}];
  const altBoard = board("AltBoard", [part(altDef, "U1", 10, 10)], [altDef], [25, 25]);
  const aq = product(["Alt", altBoard]).place("Alt", [0, 0, 0]);
  const am = F.meshes(aq.p, aq.children, {child: D.keyOf(aq.p, [...S.read(aq.p).sources.keys()][0]), pcb: boardOf(altBoard).id, variant: null});
  const altComps = am.parts.filter(p => p.kind === "component" && p.tessellated);
  assert.ok(altComps.length > 0, "inline Altium bodyModels STEP component is meshed in 3D view");
  let altMaxZ = -Infinity;
  for (const p of altComps) for (let i = 0; i < p.positions.length; i += 3) {
    const z = p.matrix[2] * p.positions[i] + p.matrix[6] * p.positions[i + 1] + p.matrix[10] * p.positions[i + 2] + p.matrix[14];
    if (z > altMaxZ) altMaxZ = z;
  }
  assert.ok(altMaxZ > 9, "inline Altium bodyModels STEP height preserved in 3D mesh (maxZ=" + altMaxZ + ")");
}
console.log("assembly-fit: ok");
