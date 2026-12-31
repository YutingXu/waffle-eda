"use strict";
// Flat cables in what a product is built from (app/packages/assemblies/assembly-release.js) and the page for the one who
// makes them (assembly-cable-sheet.js).
require("../support/utc.cjs");   // package names carry the local date of a fixed instant
const assert = require("node:assert/strict");
const C = require("../support/cable-demo.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["stackup-materials", "impedance", "viastack", "ipc2581", "panel", "step-export", "flex-fold", "step-import", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "part-models", "assembly-cable-route", "assembly-fit", "assembly-cable-sheet", "assembly-build", "assembly-release"]) require(appFile(name + ".js"));
const S = globalThis.WaffleAssembly, X = globalThis.WaffleAssemblyRelease, Sheet = globalThis.WaffleCableSheet, L = globalThis.WaffleRelease, B = globalThis.WaffleBOM, {header, slot, board, product} = C, DATE = "2026-12-26T12:00:00Z";
const text = data => typeof data === "string" ? data : new TextDecoder().decode(data);
const NET = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "GND", "SPARE", "+3V3"], TEN = header(10), SOCKET = {comment: "Socket 2x5", mpn: "S-10", manufacturer: "Maker"};
const at = (along, more) => ({face: "back", stripe: "first", along, part: SOCKET, ...more});
// Four boards, two equal ribbons between them, one to order from a cable maker, and one that is bought ready.
function build(supply = "parts", more = {}) {
  const made = {A: board("A", TEN, NET), B: board("B", TEN, NET), C: board("C", TEN, NET), D: board("D", TEN, NET)}, q = product(made, {released: true});
  q.run = q.cable("W1", {kind: "ribbon", name: "RC10", supply, tolerance: [2, 5], ribbon: {comment: "Grey ribbon", mpn: "R-10", manufacturer: "Maker"}, ...more}, [["A", at(0)], ["B", at(140)]]);
  q.made = q.row(q.run).cable;
  q.edit({op: "connect_cable", like: q.run, name: "W2", plugs: [{on: q.on("C")}, {on: q.on("D")}]});
  return q;
}
const lines = (q, build = 5) => X.quantities(q.p, q.children, build), cells = (q, which, build = 5) => (t => which === "connections" ? t.connections[0].table : t.quantities)(X.tables(q.p, q.children, {build, date: DATE})).rows;

// ---- quantities, by where the cable comes from
{
  const parts = build(), amounts = lines(parts);
  assert.deepEqual(amounts.cables.map(({name, supply, length, each, quantity, runs}) => [name, supply, length, each, quantity, runs.length]), [["RC10", "parts", 140, 2, 10, 2]]);
  assert.deepEqual(amounts.parts.filter(l => l.uses.some(u => u.run)).map(l => [l.comment, l.mpn, l.each, l.quantity]), [["Grey ribbon, Flat ribbon, 10 ways, cut 146.1 mm", "R-10", 2, 10], ["Socket 2x5", "S-10", 4, 20]]);
  assert.deepEqual(cells(parts, "quantities").filter(r => r[0] === "Cable" || /W1/.test(r.at(-1))), [["Cable", "RC10, Flat ribbon, 10 ways, cut 146.1 mm. 1.461 m in all", "", "", "", 2, 10, "W1; W2"],
    ["Part", "Grey ribbon, Flat ribbon, 10 ways, cut 146.1 mm", "", "R-10", "Maker", 2, 10, "W1; W2"], ["Part", "Socket 2x5", "", "S-10", "Maker", 4, 20, "W1 (2); W2 (2)"]]);
  // To a drawing: one line, and nothing else is ordered for it.
  assert.deepEqual(cells(build("drawing"), "quantities").filter(r => /W1/.test(r.at(-1))), [["Cable", "RC10, Flat ribbon, 10 ways, 140 mm between the outer sockets, to drawing", "", "", "", 2, 10, "W1; W2"]]);
  // Bought ready: one part number.
  assert.deepEqual(cells(build("ready", {bought: {comment: "Ribbon cable 14 cm", mpn: "RC-10-14", manufacturer: "Maker"}}), "quantities").filter(r => /W1/.test(r.at(-1))), [["Part", "Ribbon cable 14 cm", "", "RC-10-14", "Maker", 2, 10, "W1; W2"]]);
  // A part that nobody chose is still counted.
  const none = build("parts", {ribbon: undefined});
  none.edit({op: "set_cable", id: none.made, values: {ends: none.row(none.made).ends.map(({part, ...e}) => e)}});
  assert.deepEqual(lines(none).parts.filter(l => l.uses.some(u => u.run)).map(l => [l.comment, l.quantity]), [["Flat ribbon, 10 ways, cut 146.1 mm", 10], ["IDC socket, 10 ways", 20]]);
}
// ---- cables that are not the same are not one line, unless one number says that they are, and then that is an error
{
  const two = (more, ends, other = {}) => { const q = product(Object.fromEntries(["A", "B", "C", "D"].map(n => [n, board(n, TEN, NET)])));
    [["W1", "One", ["A", "B"], [at(0), at(100)]], ["W2", "Two", ["C", "D"], ends]].forEach(([run, name, on, e], k) => q.cable(run, {kind: "ribbon", name, ...more, ...(k && other)}, on.map((n, i) => [n, e[i]]))); return q; };
  const ordered = q => cells(q, "quantities", 1).filter(r => r[0] === "Part" && /W/.test(r.at(-1)) && !/Socket/.test(r[1])).map(r => [r[1], r[6], r.at(-1)].join("|")), data = q => X.gate(q.p, q.children, {build: 1}).find(r => (r.kind ?? r.id) === "cable-data"), RC = {supply: "ready", bought: {comment: "Ribbon", mpn: "RC-10"}};
  const last = {stripe: "last"}, front = {face: "front"};
  assert.deepEqual(ordered(two({supply: "ready"}, [at(0), at(100, last)])), ["One, Flat ribbon, 10 ways, 100 mm between the outer sockets|1|W1", "Two, Flat ribbon, 10 ways, 100 mm between the outer sockets|1|W2"]);
  assert.deepEqual(ordered(two({supply: "ready", bought: {comment: "Ribbon"}}, [at(0), at(100)])), ["One, Ribbon|1|W1", "Two, Ribbon|1|W2"]);
  for (const ends of [[at(0), at(100, last)], [at(0), at(250)], [at(0), at(100, front)]]) { const q = two(RC, ends), told = data(q); assert.deepEqual([ordered(q), told.status, told.summary], [["Ribbon|2|W1; W2"], "fail", "RC-10 is the part number of One and Two, which differ in length or wiring."]); }
  // The same cable, drawn from its other end, or with conductor 1 at the bottom, or counted from another place.
  for (const ends of [[at(0), at(100)], [at(30), at(130)], [at(0, front), at(100, front)], [at(0, {...front, ...last}), at(100, {...front, ...last})], [at(0, last), at(100, last)]]) assert.equal(data(two(RC, ends)), undefined, JSON.stringify(ends));
  assert.equal(data(two(RC, [at(0), at(250)], {bought: {comment: "Ribbon", mpn: "RC-25"}})), undefined);
  // Strips of one length are the same piece of ribbon, however their sockets sit.
  assert.deepEqual(ordered(two({supply: "parts"}, [at(0), at(100, last)])), ["Flat ribbon, 10 ways, cut 106.1 mm|2|W1; W2"]);
}
// ---- the connections: one line for each conductor and each two plugs that follow each other
{
  const q = build(), rows = cells(q, "connections"), heads = X.tables(q.p, q.children, {build: 1, date: DATE}).connections[0].table.columns.map(c => c.label);
  assert.deepEqual([heads.slice(0, 3), rows.length], [["Connection", "Wire", "From board"], 20]);
  assert.deepEqual(rows[2], ["W1", 3, "A", "J1", "3", "", "J1.3", "SDA", "", "B", "J1", "3", "", "J1.3", "SDA", "Connected", ""]);
  const three = product({A: board("A", TEN, NET), B: board("B", TEN, NET), C: board("C", TEN, NET)});
  three.cable("W1", {kind: "ribbon"}, [["A", at(0)], ["B", at(60)], ["C", at(120)]]);
  assert.deepEqual(cells(three, "connections").slice(0, 2).map(r => [r[1], r[2], r[9]]), [[1, "A", "B"], [1, "B", "C"]]);
  // The state of a line is that of its two ends. A socket that joins nothing is open, and the next one is told from the last that does.
  const V = globalThis.WaffleVariants, bare = board("B", TEN, NET), key = V.keyOf(C.boardOf(bare).items[0]);
  V.create(bare, {name: "Bare"});
  V.setParts(bare, V.find(bare, "Bare").id, [key], {fitted: false});
  const four = product({A: board("A", TEN, NET), B: bare, C: board("C", TEN, [...NET.slice(0, 8), "", "+3V3"]), D: board("D", header(10, {name: "KEYED", without: ["7"]}), NET)});
  four.cable("W1", {kind: "ribbon", ways: 10, pitch: 1.27}, ["A", "B", "C", "D"].map((n, k) => [n, at(k * 50)]));
  four.edit({op: "set", id: four.id("B"), values: {variant: V.find(bare, "Bare").id}});
  const states = wire => cells(four, "connections").filter(r => r[1] === wire).map(r => [r[2], r[9], r.at(-2), r.at(-1)].join(" "));
  assert.deepEqual([states(3), states(9), states(7)], [["A B Open unfitted", "A C Connected ", "C D Connected "], ["A B Open unfitted", "A C Open no-net", "A D Connected "], ["A B Open unfitted", "A C Connected ", "C  Open no-pad"]]);
  // A product without a flat cable has the table it always had.
  const old = C.build();
  assert.equal(X.tables(old.product, old.children, {build: 1, date: DATE}).connections[0].table.columns.some(c => c.key === "wire"), false);
}
// ---- the gate
{
  const row = (q, id, fit) => X.gate(q.p, q.children, {build: 1, fit}).find(r => (r.kind ?? r.id) === id), change = (q, f) => { q.edit({op: "set_cable", id: q.made, values: {ends: q.row(q.made).ends.map(f)}}); return q; };
  assert.equal(row(build(), "cable-data"), undefined);
  assert.equal(row(build(), "connections").summary, "20 wires checked.");
  assert.equal(row(build(), "cable-plug").status, "warn");
  const long = ({along, ...e}) => e, lost = row(change(build(), long), "cable-data");
  assert.deepEqual([lost.status, lost.overridable, lost.summary], ["fail", true, "RC10: the length is not known."]);
  assert.equal(row(change(build("ready", {bought: {mpn: "RC"}}), long), "cable-data").status, "warn", "its part number tells the length");
  assert.match(row(build("ready"), "cable-data").summary, /has no part number/);
  // A wrong cable stops a release. A reason lets it pass. Wires that are not known stop it whatever the reason.
  const turned = row(change(build(), (e, i) => i ? {...e, stripe: "last"} : e), "cable-wiring"), dark = row(change(build(), ({stripe, ...e}) => e), "cable-unknown");
  assert.deepEqual([[turned.status, turned.overridable], [dark.status, dark.overridable]], [["fail", true], ["fail", false]]);
}
// ---- the release
{
  const q = build("drawing"), reasons = X.gate(q.p, q.children, {build: 5}).filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Accepted for the prototype."})), options = {build: 5, date: DATE, revision: "B", overrides: reasons};
  const made = X.release(q.p, q.children, options), file = name => text(made.files.find(f => f.name.endsWith("/" + name)).data);
  assert.ok(made.files.some(f => f.name === made.name + "/Cables/RC10.html"));
  const page = file("Cables/RC10.html"), about = JSON.parse(file("assembly.json"));
  for (const words of ["Product Rev B", "10 (2 for each of 5 products)", "W1, W2", "Grey ribbon, Maker, R-10", "140 mm between the middles", "140 +5 / -2 mm", "Assumed: contact 1 at pad 1 of A J1, B J1, C J1, D J1"]) assert.ok(page.includes(words), words);
  assert.match(file("Connections.csv"), /\r\nW1,3,A,J1,3,,J1\.3,SDA,,B,J1,3,/);
  const cables = ({things, variants}) => things[variants[0].thing].items.map(([, name, words, quantity]) => [name, words, quantity]), RC = "RC10, Flat ribbon, 10 ways, 140 mm between the outer sockets, to drawing";
  assert.deepEqual([cables(made.record.build), about.build, about.files.some(f => f.path === "Cables/RC10.html")], [[["W1", RC, 1], ["W2", RC, 1]], JSON.parse(JSON.stringify(made.record.build)), true]);
  const kept = C.reopen(q.p);
  L.add(kept, made.record);
  assert.deepEqual(L.list(C.reopen(kept))[0].build, JSON.parse(JSON.stringify(made.record.build)), "after save and open");
  // Another length shows in a comparison, and so does another wiring.
  q.edit({op: "set_cable", id: q.made, values: {ends: q.row(q.made).ends.map((e, i) => ({...e, along: i * 150}))}});
  const next = X.release(q.p, q.children, options);
  assert.deepEqual(L.compare(made.record, next.record).bom.changed.map(c => [c.ref, c.after.comment]), [["RC10 part 1", "Flat ribbon, 10 ways, 150 mm between the outer sockets, to drawing"]]);
  assert.deepEqual(next.record.build.report, made.record.build.report);
  const lines = record => globalThis.WaffleAssemblyBuild.compare(made.record, record).lines.map(l => [l.change, l.what, l.title, l.places]);
  assert.deepEqual(lines(next.record).filter(l => l[0] === "changed"), [["changed", "item", "W1", ["W1"]], ["changed", "item", "W2", ["W2"]]]);
  q.edit({op: "set_cable", id: q.made, values: {ends: q.row(q.made).ends.map(e => ({...e, stripe: "last"}))}});
  const turned = X.release(q.p, q.children, options).record;
  assert.notDeepEqual(turned.build.report, made.record.build.report);
  assert.deepEqual(lines(turned).filter(l => l[0] === "wiring"), [["wiring", "product", "Product", ["Product"]]], "no part changed, and still it is seen");
}

// ------------------------------------------------------------------ the page
const dot = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0), page = (cable, facts) => Sheet.page({name: "RC", kind: "ribbon", ways: 10, pitch: 1.27, supply: "parts", ends: [], ...cable}, {product: "P", date: "2026-12-26", quantity: 1, ...facts});
{
  // Where contact 1 stands on the page, against where pad 1 of a real board lies in the frame of the cable. Seen from the front with
  // conductor 1 at the top, the cable runs to the right.
  const PLACE = {"front first": "top right", "front last": "bottom left", "back first": "top left", "back last": "bottom right"};
  for (const [key, place] of Object.entries(PLACE)) {
    const [face, stripe] = key.split(" "), q = product({A: board("A", TEN), B: board("B", TEN)});
    q.describe("A", {entry: "up"});
    q.cable("W", {kind: "ribbon"}, [["A", {face, stripe, along: 0}], ["B", {face, stripe, along: 90}]]);
    const {frame: {t, w, middle}} = S.cables(q.p, q.children)[0].plugs[0], one = [30 - 1.27 - middle[0], -(20 - 5.08) - middle[1], 0], real = (dot(one, w) < 0 ? "top " : "bottom ") + (dot(one, t) > 0 ? "right" : "left"), {top, right} = Sheet.firstContact({face, stripe});
    assert.deepEqual([real, (top ? "top " : "bottom ") + (right ? "right" : "left")], [place, place], key);
    // The same on the picture: the socket stands at 120, the strip from 90 to 150.
    const [, x, y] = /<circle cx="([\d.]+)" cy="([\d.]+)"/.exec(page({ends: [{id: "a", face, stripe, along: 0}, {id: "b", face, stripe, along: 90}]})).map(Number);
    assert.equal((y < 120 ? "top " : "bottom ") + (x > 120 ? "right" : "left"), place);
  }
  const table = html => [...html.slice(html.indexOf("<h2>Wires")).matchAll(/<tr>(.*?)<\/tr>/g)].slice(1).map(([, r]) => [...r.matchAll(/<td>(.*?)<\/td>/g)].map(m => m[1]));
  const html = page({ends: [{id: "a", face: "front", stripe: "first", along: 60}, {id: "b", face: "front", stripe: "last", along: 0}]});
  // The sockets are listed as they lie along the cable, whatever the order of the rows.
  assert.deepEqual([table(html)[0], table(html)[9], html.includes("60 mm")], [["1", "10", "1"], ["10", "1", "10"], true]);
  assert.match(html, /This table decides if the drawing and the table disagree/);
  // The strip goes through both outer sockets. Whoever makes the cable to a drawing knows his own sockets.
  assert.match(html, /60 mm between the middles of the outer sockets\. Cut the ribbon to about 66\.1 mm/);
  assert.doesNotMatch(page({supply: "drawing", ends: [{id: "a", face: "front", stripe: "first", along: 60}, {id: "b", face: "front", stripe: "last", along: 0}]}), /Cut the ribbon/);
  // What is not known says so and never shows a default.
  const bare = page({ends: [{id: "a"}, {id: "b", face: "front", stripe: "first"}]});
  assert.match(bare, /Not known: the length, the face of a socket, where contact 1 of a socket is\. Do not make this cable before it is\./);
  assert.deepEqual([table(bare)[0], (bare.match(/data-contact/g) || []).length], [["1", "Not known", "1"], 1]);
  assert.ok(!/undefined|NaN|null/.test(bare + html));
  // Ready-made, FFC, and names that are text.
  const ready = page({kind: "ffc", ways: 15, pitch: .5, supply: "ready", name: "<b>&", bought: {mpn: "F-15"}, note: "Tie \"it\"", ends: [{id: "a", face: "front", along: 0}, {id: "b", face: "back", along: 100}]}, {installed: ["W3"]});
  assert.match(ready, /<h1>&lt;b&gt;&amp;: check on arrival<\/h1>/);
  assert.match(ready, /FFC, 15 ways, 0\.5 mm pitch, contacts on opposite sides.*F-15.*100 mm from tip to tip.*Tie &quot;it&quot;/s);
  assert.equal(B.xml("a<b"), "a&lt;b");
}
console.log("assembly-cable-release: ok");
