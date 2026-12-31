"use strict";
// Flat cables between the boards of a product (app/packages/assemblies/assembly-cable.js): which contact meets which, read from
// the pads of real boards; whether that is what the user wants; what a missing fact, an edit, a merge or a damaged file does.
// Every case goes through WaffleAssembly.edit and report, as the editor and the MCP server do.
const assert = require("node:assert/strict");
const C = require("../support/cable-demo.cjs"), {appFile} = require("../support/app-source-paths.cjs");
require(appFile("merge3.js"));
const S = globalThis.WaffleAssembly, Cable = globalThis.WaffleAssemblyCable, V = globalThis.WaffleVariants, uuid = globalThis.WaffleUUID.next, {boardOf, faceOf, header, slot, board, product} = C;
const copy = v => JSON.parse(JSON.stringify(v)), count = n => Array.from({length: n}, (_, k) => k + 1);
const flat = r => r.findings.filter(f => f.kind.startsWith("cable-") && f.reason !== "key"), kinds = r => flat(r).map(f => f.kind + (f.reason ? "/" + f.reason : ""));
const only = (r, kind) => { const hit = r.findings.filter(f => f.kind + "/" + f.reason === kind || f.kind === kind); assert.equal(hit.length, 1, kind + " in " + JSON.stringify(r.findings.map(f => f.text))); return hit[0]; };
const RIBBON = {face: "front", stripe: "first"}, LAST = {face: "front", stripe: "last"};
// The pads that meet: for pad 1, 2, … of the first plug, the pad of the second one.
const pairs = (r, a = 0, b = 1) => r.wires.filter(w => w.ends[a]).sort((x, y) => x.ends[a].terminal - y.ends[a].terminal).map(w => w.ends[b] && +w.ends[b].terminal);
const TEN = {straight: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ends: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], rows: [2, 1, 4, 3, 6, 5, 8, 7, 10, 9], both: [9, 10, 7, 8, 5, 6, 3, 4, 1, 2]};
const two = (defs, ends, fields, plugs = [], options = [{}, {}], nets = [[], []]) => {
  const q = product({A: board("A", defs[0], nets[0], options[0]), B: board("B", defs[1] ?? defs[0], nets[1], options[1])});
  q.run = q.cable("W1", fields, [["A", ends[0], plugs[0]], ["B", ends[1], plugs[1]]]);
  return q;
};

// ---- the ribbon table: conductor to pad, for where contact 1 is on the cable, how it is plugged, and how the pads lie
{
  for (const [m, list] of Object.entries(TEN)) assert.deepEqual(count(10).map(k => Cable.MAP[m](k, 10)), list, m);
  const rows = [["first", false, false, "straight"], ["first", true, false, "ends"], ["last", false, false, "ends"], ["last", true, false, "straight"],
    ["first", false, true, "rows"], ["first", true, true, "both"], ["last", false, true, "both"], ["last", true, true, "rows"]];
  const boards = new Map(), made = (ways, mirror, angle, flip) => { const key = [ways, mirror, angle, flip].join(); if (!boards.has(key)) boards.set(key, board("B" + boards.size, header(ways, {mirror}), [], {angle, flip})); return boards.get(key); };
  for (const ways of [6, 10, 64]) for (const [stripe, turned, mirror, want] of rows) for (const [angle, flip] of [[0, false], [90, true], [217, false]]) {
    const q = product({A: made(ways, false, 0, false), B: made(ways, mirror, angle, flip)});
    // Mirrored pads: contact 1 comes to the row of pad 2, at the end of pad 1.
    if (mirror) q.describe("B", {entry: "up", first: "2"});
    q.cable("W", {kind: "ribbon"}, [["A", RIBBON], ["B", {face: "back", stripe}, turned ? {turned} : {}]]);
    assert.deepEqual(pairs(q.report()), count(ways).map(k => Cable.MAP[want](k, ways)), [ways, stripe, turned, mirror, angle, flip].join(" "));
  }
  // The face a socket is pressed on changes no wire. Pads are met by place, whatever they are called.
  assert.deepEqual(pairs(two([header(10)], [{...RIBBON, face: "back"}, RIBBON], {kind: "ribbon"}).report()), TEN.straight);
  const byRow = header(10, {names: k => k % 2 ? (k + 1) / 2 : 5 + k / 2, name: "ROWS"});
  assert.deepEqual(pairs(two([header(10), byRow], [RIBBON, RIBBON], {kind: "ribbon"}).report()), [1, 6, 2, 7, 3, 8, 4, 9, 5, 10]);
  assert.deepEqual(pairs(two([header(10)], [RIBBON, RIBBON], {kind: "ribbon"}, [{}, {behind: true}]).report()), TEN.rows, "plugged on the pins from behind");
  const seven = two([header(10), header(10, {name: "KEYED", without: ["7"]})], [RIBBON, RIBBON], {kind: "ribbon"}).report();
  assert.deepEqual(pairs(seven), [1, 2, 3, 4, 5, 6, null, 8, 9, 10], "a pin that was taken out");
  // Whichever pins were taken out, the cable that fits is read from the pads, and the others keep their wires.
  for (const [ways, without] of [[10, ["1"]], [10, ["7"]], [10, ["9"]], [10, ["10"]], [14, ["3", "8"]], [20, ["1", "7"]], [26, ["26"]], [64, ["64"]]]) for (const angle of [0, 180]) {
    const q = product({A: board("A", header(ways, {name: "KEYED", without}), [], {angle}), B: board("B", header(ways))}), {kind, pitch, ...fit} = S.connector(q.p, q.children, q.on("A"));
    assert.deepEqual([kind, fit.ways, pitch], ["ribbon", ways, 1.27], ways + " without " + without);
    q.cable("W1", {kind: "ribbon"}, [["A", RIBBON], ["B", RIBBON]]);
    assert.deepEqual(pairs(q.report(), 1, 0), count(ways).map(k => without.includes(String(k)) ? null : k), ways + " without " + without);
  }
  // Rows that are numbered one after the other do not tell where a missing pin 1 was.
  assert.deepEqual(kinds(two([header(10), header(10, {names: k => k % 2 ? (k + 1) / 2 : 5 + k / 2, name: "ROWS1", without: ["1"]})], [RIBBON, RIBBON], {kind: "ribbon"}).report()), ["cable-unknown/first"]);
}
// ---- the FFC table: contacts above or below, pin 1 on the same hand or not, contacts on one or both faces of the cable
{
  const rows = [["board", "board", true, "same", "ends"], ["away", "away", true, "same", "ends"], ["board", "away", true, "same", "straight"], ["away", "board", true, "same", "straight"],
    ["board", "board", false, "same", "straight"], ["away", "away", false, "same", "straight"], ["board", "away", false, "same", "ends"], ["away", "board", false, "same", "ends"]];
  for (const [a, b, hand, , map] of rows) for (const type of ["same", "opposite"]) for (const [x, y, stagger] of [[{}, {}, 0], [{angle: 33}, {angle: 180, flip: true}, 1.6]]) {
    const q = product({A: board("A", slot(15), [], x), B: board("B", slot(15, {reversed: !hand, stagger, name: "OTHER"}), [], y)});
    q.describe("A", {entry: "right", contacts: a});
    q.describe("B", {entry: hand ? "right" : "left", contacts: b});
    q.cable("F", {kind: "ffc"}, [["A", {face: "front"}], ["B", {face: type === "same" ? "front" : "back"}]]);
    assert.deepEqual(pairs(q.report()), count(15).map(k => Cable.MAP[(type === "same") === (map === "straight") ? "straight" : "ends"](k, 15)), [a, b, hand, type].join(" "));
  }
  // A connector with contacts on both sides: the run says which of them the cable touches.
  const q = two([slot(15)], [{face: "front"}, {face: "front"}], {kind: "ffc"});
  for (const name of ["A", "B"]) q.describe(name, {entry: "right", contacts: "both"});
  assert.deepEqual(kinds(q.report()), ["cable-unknown/contacts", "cable-unknown/contacts"]);
  q.edit({op: "connect_cable", id: q.run, plugs: ["A", "B"].map((n, k) => ({on: q.on(n), contacts: k ? "away" : "board"}))});
  assert.deepEqual(pairs(q.report()), count(15));
  // An upright connector: its contacts look to the left or the right.
  const up = two([slot(15)], [{face: "front"}, {face: "front"}], {kind: "ffc"}), h = (entry, contacts) => ({"up left": 1, "up right": -1, "right board": -1, "right away": 1})[entry + " " + contacts];
  for (const a of [["up", "left"], ["up", "right"], ["right", "board"], ["right", "away"]]) for (const b of [["up", "left"], ["right", "board"]]) {
    [a, b].forEach(([entry, contacts], k) => up.describe("AB"[k], {entry, contacts}));
    assert.equal(pairs(up.report())[0] === 1, h(...a) * h(...b) === -1, a + " to " + b);
  }
}

// ---- what is not known makes the wires unknown, and is said once with the fact that is missing
{
  const N = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "SPARE", "+3V3"], unknown = (q, ...expected) => {
    const r = q.report();
    assert.deepEqual(kinds(r), expected);
    assert.equal(r.complete, false, expected.join());
    assert.ok(r.wires.every(w => w.state === "unknown"), "no wire is called joined");
    assert.deepEqual([r.nets.filter(g => g.members.length > 1), r.cables[0].judged.state], [[], "unknown"]);
    return flat(r);
  };
  unknown(two([header(10)], [RIBBON, {face: "front"}], {kind: "ribbon"}, [], undefined, [N, N]), "cable-unknown/stripe");
  const f = two([slot(6)], [{face: "front"}, {}], {kind: "ffc"});
  unknown(f, "cable-unknown/entry", "cable-unknown/entry");
  for (const name of ["A", "B"]) f.describe(name, {entry: "right", contacts: null, kind: "ffc"});
  unknown(f, "cable-unknown/contacts", "cable-unknown/contacts");
  for (const name of ["A", "B"]) f.describe(name, {contacts: "board"});
  assert.equal(globalThis.WaffleAssemblyFindings.isWaivable(unknown(f, "cable-unknown/face")[0]), false);
  // Mirrored pads: contact 1 comes to pad 2 or to pad 9. Each answer has its own wiring.
  const m = two([header(10), header(10, {mirror: true, name: "MIRROR"})], [RIBBON, RIBBON], {kind: "ribbon"}), [said] = unknown(m, "cable-unknown/first");
  assert.match(said.text, /pad 2 or to pad 9/);
  for (const [first, map] of [["2", "rows"], ["9", "both"]]) { m.describe("B", {first}); assert.deepEqual(pairs(m.report()), TEN[map]); }
  const alike = two([header(10, {mirror: true})], [RIBBON, RIBBON], {kind: "ribbon"}, [], undefined, [N, N]);
  for (const name of ["A", "B"]) alike.describe(name, {first: "2"});
  assert.deepEqual([kinds(alike.report()), alike.report().cables[0].judged.state], [[], "right"], "two headers mirrored alike give the right wires");
  // Another connector than the cable needs.
  const fits = (def, fields, ends = [RIBBON, RIBBON]) => unknown(two([header(10), def], ends, {kind: "ribbon", ways: 10, pitch: 1.27, ...fields}), "cable-plug/" + (fields?.reason ?? "ways"));
  unknown(two([header(10), header(14)], [RIBBON, RIBBON], {kind: "ribbon"}), "cable-plug/ways");
  unknown(two([header(10), header(8)], [RIBBON, RIBBON], {kind: "ribbon"}), "cable-plug/ways");
  assert.match(unknown(two([header(10), header(10, {pitch: 2, name: "SMALL"})], [RIBBON, RIBBON], {kind: "ribbon"}), "cable-plug/pitch")[0].text, /pitch of 1\.27 mm, and the connector needs 1 mm/);
  // Tabs of an FFC connector may have numbers. One more signal is a misfit.
  for (const tabs of [["MP1", "MP2"], ["16", "17"], ["S1", "S2"], ["0", "0"]]) {
    const q = two([slot(15, {tabs})], [{face: "front"}, {face: "back"}], {kind: "ffc", ways: 15, pitch: .5});
    for (const name of ["A", "B"]) q.describe(name, {entry: "right", contacts: "board"});
    assert.deepEqual(pairs(q.report()), count(15), tabs.join());
    assert.deepEqual((({kind, ways, pitch}) => [kind, ways, pitch])(S.connector(q.p, q.children, q.on("A"))), ["ffc", 15, .5], "read from the pads");
  }
  unknown(two([slot(16)], [{face: "front"}, {face: "back"}], {kind: "ffc", ways: 15, pitch: .5}), "cable-plug/ways", "cable-plug/ways");
  // Pads called A1, A2, … are read like 1, 2, …. When two names could be the row, it is asked.
  const named = (...names) => { const def = slot(15, {tabs: [], name: names.join()}), pads = def.footprint.pads; def.footprint.pads = names.flatMap((n, k) => pads.map(p => ({...p, number: n + p.number, y: p.y + 3 * k}))); def.symbol.pins = def.footprint.pads.map(p => ({...def.symbol.pins[0], number: p.number, name: p.number})); return def; };
  for (const names of [["A"], ["A", "B"]]) {
    const q = two([named(...names)], [{face: "front"}, {face: "back"}], {kind: "ffc", ways: 15, pitch: .5});
    for (const name of ["A", "B"]) q.describe(name, {entry: "right", contacts: "board"});
    if (names.length > 1) unknown(q, "cable-unknown/first", "cable-unknown/first"); else assert.deepEqual(q.report().wires.map(w => w.ends.map(e => e.terminal).join()), count(15).map(k => "A" + k + ",A" + k));
  }
  // What somebody said of the first pad of a header does not go without a word when it does not count any more.
  const said_ = two([header(10)], [RIBBON, LAST], {kind: "ribbon"}, [], [{mpn: "M-1"}, {mpn: "M-1"}], [N, N]);
  said_.describe("B", {kind: "ribbon", entry: "up", first: "10"});
  assert.equal(said_.report().cables[0].judged.state, "right");
  const row = Object.keys(said_.p).find(k => k.startsWith("interface.")), other = copy(said_.p[row]);
  other.connectors[0].states[2] = "1";
  said_.p["interface." + uuid()] = other;
  unknown(said_, "cable-unknown/differ");
  said_.describe("B", {kind: "ribbon", first: "10"});
  boardOf(said_.boards.B).items[0].parameters.MPN = "M-2";
  unknown(said_, "cable-unknown/changed");
  said_.describe("B", {kind: "ribbon", entry: "up", first: "1"});
  assert.deepEqual(kinds(said_.report()), ["cable-wiring/names"], "described again, the cable is seen to be the wrong one");
  // The side alone changes no wire of a ribbon.
  const side = two([header(10)], [RIBBON, RIBBON], {kind: "ribbon"}, [], [{mpn: "M-1"}, {mpn: "M-1"}], [N, N]);
  side.describe("B", {kind: "ribbon", entry: "up"});
  boardOf(side.boards.B).items[0].parameters.MPN = "M-2";
  assert.equal(side.report().cables[0].judged.state, "right");
  // The part of the interface was replaced on its board.
  const replaced = two([header(10)], [RIBBON, RIBBON], {kind: "ribbon"}, [], undefined, [N, N]);
  boardOf(replaced.boards.B).items[0].id = uuid();
  assert.match(unknown(replaced, "cable-plug/parts")[0].text, /B J1 is no longer there: the part that its interface names is not on the board/);
  // Several parts in one interface, two cables on one connector, sockets too near, an end plugged nowhere.
  const wide = C.component("ONE", ["1"]), parts = C.project("P", [C.placed(wide, "X1", 5, 5, {}), C.placed(wide, "X2", 9, 5, {})], [wide]), items = boardOf(parts).items;
  C.publish(parts, "J1", items.map((i, k) => ({name: "P" + k, required: false, ownerId: i.id, terminal: "1"})));
  const mix = product({A: board("A", header(10)), P: parts});
  mix.cable("W1", {kind: "ribbon"}, [["A", RIBBON], ["P", RIBBON]]);
  assert.deepEqual(kinds(mix.report()), ["cable-plug/parts"]);
  const twice = product({A: board("A", header(10), N), B: board("B", header(10), N), C: board("C", header(10), N)});
  for (const [name, to] of [["W1", "B"], ["W2", "C"]]) twice.cable(name, {kind: "ribbon"}, [["A", {...RIBBON, along: 0}], [to, {...RIBBON, along: 60}]]);
  assert.match(only(twice.report(), "cable-plug/twice").text, /A J1 holds 2 things at once: W1, W2/);
  const behind = product({A: board("A", header(10), N), B: board("B", header(10), N), C: board("C", header(10), N)});
  behind.cable("W1", {kind: "ribbon"}, [["A", RIBBON], ["B", RIBBON]]);
  behind.cable("W2", {kind: "ribbon"}, [["A", RIBBON, {behind: true}], ["C", RIBBON]]);
  assert.equal(behind.report().findings.some(x => x.reason === "twice"), false, "one from each side of the board");
  const three = product({A: board("A", header(10), N), B: board("B", header(10), N)}), run = three.cable("W1", {kind: "ribbon", ends: [{...RIBBON, along: 40}, {...RIBBON, along: 100}, {...RIBBON, along: 104}]}, [["A"], ["B"]]);
  assert.deepEqual(kinds(three.report()), ["cable-plug/close", "cable-plug/free"]);
  assert.equal(three.row(run).plugs.length, 2);
  // The assumed key is told by the pad that contact 1 really is on.
  const key = q => q.report().findings.find(f => f.reason === "key").text;
  assert.match(key(two([header(10)], [RIBBON, RIBBON], {kind: "ribbon"}, [{}, {behind: true}])), /contact 1 is at pad 1 of A J1 and at pad 2 of B J1, as on/);
  assert.match(key(two([header(10), header(10, {name: "KEYED", without: ["1"]})], [RIBBON, RIBBON], {kind: "ribbon"})), /at pad 1 of A J1 and at a place without a pin of B J1/);
}

// ---- is it the wiring that is wanted
const NET = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "GND", "SPARE", "+3V3"];
const pair = (a, b, {ends = [RIBBON, RIBBON], roles = [{}, {}], kind = "ribbon", ...more} = {}) => two([kind === "ribbon" ? header(a.length) : slot(a.length)], ends, {kind}, [], roles.map(r => ({roles: r, ...more})), [a, b]);
const verdict = q => { const {judged} = q.report().cables[0]; return judged.state + " by " + judged.by; };
{
  const crossed = NET.map(n => n === "TX" ? "RX" : n === "RX" ? "TX" : n), flipped = [RIBBON, LAST];
  assert.equal(verdict(pair(NET, NET)), "right by names");
  assert.equal(verdict(pair(NET, crossed)), "right by names", "TX meets RX");
  const wrong = pair(NET, NET, {ends: flipped}), f = only(wrong.report(), "cable-wiring/names");
  assert.deepEqual([f.severity, f.map, f.repair, f.end], ["Error", "ends", {end: wrong.row(wrong.row(wrong.run).cable).ends[1].id, field: "stripe", value: "first"}, wrong.row(wrong.run).plugs[1].id]);
  assert.match(f.text, /^W1 arrives reversed at B J1: wire 1 joins A J1\.1 \(\+5V\) to B J1\.10 \(\+3V3\)/);
  // The repair that it names makes it right.
  const cable = wrong.row(wrong.run).cable;
  wrong.edit({op: "set_cable", id: cable, values: {ends: wrong.row(cable).ends.map(e => e.id === f.repair.end ? {...e, [f.repair.field]: f.repair.value} : e)}});
  assert.equal(verdict(wrong), "right by names");
  assert.equal(verdict(pair(["TX", "RX", "GND", "VCC", "RTS", "CTS"], ["RX", "TX", "GND", "VCC", "CTS", "RTS"])), "unjudged by null");
  assert.equal(verdict(pair(["A", "B", "C", "D", "E", "F"], ["G", "H", "I", "J", "K", "L"])), "unjudged by null");
  const strange = only(pair(["A", "B", "C", "D", "E", "F"], ["G", "H", "I", "J", "K", "L"]).report(), "cable-unjudged");
  assert.deepEqual([strange.severity, /more equal names/.test(strange.text)], ["Warning", false], "no other cable joins more");
  assert.match(only(pair(["TX", "RX", "GND", "GND", "RTS", "CTS"], ["RX", "TX", "GND", "GND", "CTS", "RTS"]).report(), "cable-unjudged").text, /Another cable would join more equal names/);

  // The boards call their supplies by other names. That they would not clash the other way round shows the fault, and its repair.
  const ours = ["+5V", "TX", "RX", "A", "B", "C", "D", "E", "F", "GND"], theirs = ["VBUS", "U_RX", "U_TX", "P", "Q", "R", "S", "T", "U", "DGND"], back_ = only(pair(ours, theirs, {ends: flipped}).report(), "cable-wiring");
  assert.deepEqual([back_.reason, back_.map, back_.repair.value], ["names", "ends", "first"]);
  assert.match(back_.text, /No wires join equal supplies\. The other way it would be 1\. With contact 1 of that socket at the other edge/);
  assert.equal(verdict(pair(ours, theirs)), "right by names", "GND meets DGND");
  const rails = ["+5V", "A", "B", "C", "D", "E", "F", "G", "H", "+3V3"], named = ["VCC_5V", "P", "Q", "R", "S", "T", "U", "V", "W", "VDD_3V3"];
  assert.match(only(pair(rails, named, {ends: flipped}).report(), "cable-wiring/names").text, /2 wires join supplies that must not meet\. The other way it would be none\. /, "of as many equal supplies, fewer clashes decide");

  // Boards that really differ in one voltage clash there with the right cable too. That hides no reversed cable, and blames no right one.
  const at = (net, nets) => nets.map((n, i) => i ? n : net), H = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "EN", "RST"], twice = ["+5V", "+5V", "GND", "SDA", "TX", "RX", "SCL", "CS", "EN", "RST"], faces = [{face: "front"}, {face: "front"}];
  for (const [a, b, n] of [[H, at("+3V3", H), 1], [twice, ["+3V3", "+3V3", "GND", "SDA", "RX", "TX", "SCL", "CS", "EN", "RST"], 2]]) {
    const flat = pair(a, b, {kind: "ffc", ends: faces});
    for (const name of ["A", "B"]) flat.describe(name, {entry: "right", contacts: "board"});
    for (const [q, value] of [[pair(a, b, {ends: flipped}), "first"], [flat, "back"]]) {
      const f = only(q.report(), "cable-wiring");
      assert.deepEqual([f.severity, f.reason, f.map, f.repair.value], ["Error", "names", "ends", value]);
      assert.match(f.text, /No wires join equal supplies\. The other way it would be 1\. /);
      assert.ok(f.text.endsWith(" Then " + (n > 1 ? "2 wires still join" : "1 wire still joins") + " supplies that must not meet: compare the pins of the two boards."), f.text);
    }
    assert.equal(only(pair(a, b).report(), "supply").reason, "clash");
  }
  const other = only(pair(H, ["+3V3", "DGND", "I2C_D", "I2C_C", "U_RX", "U_TX", "INT", "SEL", "ON", "NRST"]).report(), "supply");
  assert.deepEqual([other.reason, other.values, other.repair], ["clash", [1], undefined], "a right cable is not mirrored for one supply");

  // A few equal roles settle only their own wires.
  const ends = {1: "return", 10: "return"}, S1 = ["GND", "+5V", "SDA", "SCL", "TX", "RX", "IRQ", "RESET", "+3V3", "GND"];
  assert.equal(verdict(pair(S1, S1, {ends: flipped, roles: [ends, ends]})), "wrong by names");
  const S2 = [...S1.slice(0, 8), "+5V", "GND"], coarse = Object.fromEntries(S2.map((n, i) => [i + 1, n === "GND" ? "return" : n === "+5V" ? "supply" : "signal"]));
  assert.equal(verdict(pair(S2, S2, {ends: flipped, roles: [coarse, coarse]})), "unjudged by null", "the roles are the same from both ends");
  const LCD = ["GND", "+3V3", "CLK", "GND", "D0", "D1", "D2", "D3", "GND", "CS", "DC", "RST", "TE", "LED+", "GND"], back = Object.fromEntries([1, 4, 9, 15].map(k => [k, "return"]));
  const ffc = pair(LCD, LCD, {kind: "ffc", ends: [{face: "front"}, {face: "front"}], roles: [back, back]});
  for (const name of ["A", "B"]) ffc.describe(name, {entry: "right", contacts: "board"});
  assert.equal(verdict(ffc), "wrong by names");
  assert.match(only(ffc.report(), "cable-wiring/names").text, /A cable with its contacts on opposite sides would be right, or the pins of B J1/);
  // A role for every wire decides, also against the names. Two different roles are an error.
  const each = Object.fromEntries(NET.map((_, i) => [i + 1, "wire " + (i + 1)])), rev = Object.fromEntries(NET.map((_, i) => [i + 1, "wire " + (10 - i)]));
  assert.equal(verdict(pair(NET, ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"], {roles: [each, each]})), "right by roles");
  assert.equal(verdict(pair(NET, [...NET].reverse(), {ends: flipped, roles: [each, rev]})), "right by roles");
  const role = only(pair(NET, NET, {roles: [{3: "data"}, {3: "clock"}]}).report(), "cable-wiring/role");
  assert.deepEqual([role.values, role.map, role.repair], [[3], null, undefined]);
  assert.match(role.text, /No change of the cable makes every wire right/);

  // A supply on a ground, or on another voltage, is an error whatever the cable, and says when no cable repairs it.
  assert.match(only(pair(["+5V", "A", "B", "C", "D", "E", "F", "G", "H", "GND"], ["+12V", "A", "B", "C", "D", "E", "F", "G", "H", "I"]).report(), "supply/clash").text, /and no cable repairs that/);
  assert.match(only(pair(["+5V", "A", "B", "C", "D", "E", "F", "G", "H", "I"], ["+12V", "A", "B", "C", "D", "E", "F", "G", "H", "I"]).report(), "supply/clash").text, /Compare the pins of the two boards, and which way round the cable is\.$/);
  for (const [k, net] of [[0, "+12V"], [0, "-12V"]]) assert.match(only(pair(NET, NET.map((n, i) => i === k ? net : n)).report(), "supply/clash").text, /wire 1 joins .*The boards disagree on this contact, and no cable repairs that/);
  const swapped = pair(NET, ["GND", "+5V", ...NET.slice(2)]), clash = only(swapped.report(), "supply/clash");
  assert.deepEqual([clash.severity, clash.values, verdict(swapped)], ["Error", [1, 2], "wrong by names"]);
  assert.equal(pair(["GND", "+5V", "A", "B", "C", "GND"], ["AGND", "+5V", "A", "B", "C", "GND"]).report().findings.some(x => x.kind === "supply"), false, "two grounds may meet");
}
// ---- three sockets: all pairs are compared, and the plug that is wrong gets the finding
{
  const all = {A: board("A", header(10), NET), B: board("B", header(10), NET), C: board("C", header(10), NET)}, on = (stripes, boards = all) => { const q = product(boards); q.run = q.cable("W1", {kind: "ribbon"}, Object.keys(boards).map((n, k) => [n, {face: "front", stripe: stripes[k], along: k * 50}])); return q; };
  const blamed = q => q.report().findings.filter(f => f.kind === "cable-wiring").map(f => /at (\w+) J1/.exec(f.text)[1]);
  assert.deepEqual(blamed(on(["last", "first", "first"])), ["A"], "the first socket is the reversed one");
  assert.deepEqual(blamed(on(["first", "last", "first"])), ["B"]);
  assert.deepEqual(blamed(on(["first", "first", "last"])), ["C"]);
  assert.deepEqual(blamed(on(["last", "last", "last"])), [], "all alike is a cable whose mark is on the other edge");
  // The first board has only signals. Only the pair of the other two shows the fault.
  const bare = board("A", header(10), ["", "", "", "", "TX", "RX", "", "", "", ""]);
  assert.deepEqual(blamed(on(["first", "first", "last"], {...all, A: bare})), ["C"]);
  // Its two wires would meet the same nets at pins 5 and 6 of a reversed connector with exchanged rows, so its own plug is not judged.
  assert.match(only(on(["first", "first", "first"], {...all, A: bare}).report(), "cable-unjudged").text, /the wires at A J1 are/);
  // One board has a supply where the others have a ground. The socket of a right board is not blamed for it.
  const SWD = ["+3V3", "SWDIO", "GND", "SWCLK", "GND", "SWO", "KEY", "TDI", "GND", "RESET"], own = SWD.map(n => ({"+3V3": "VDD_3V3", GND: "DGND"})[n] ?? "U_" + n);
  for (const k of [2, 4, 8]) assert.deepEqual(on(["first", "first", "first"], {A: board("A", header(10), SWD), B: board("B", header(10), own), C: board("C", header(10), SWD.map((n, i) => i === k ? "+5V" : n))}).report().findings.filter(f => f.kind === "supply").map(f => f.reason), ["clash"]);
  // Two cards that each use a few wires of a bus share no ground. The host settles it. A reversed one is still seen.
  const BUS = count(10).map(k => k % 2 ? "GND" : "D" + k / 2), some = (...keep) => BUS.map((n, i) => keep.includes(i + 1) ? n : ""), bus = {A: board("A", header(10), BUS), B: board("B", header(10), some(1, 2)), C: board("C", header(10), some(9, 10))};
  const straight = on(["first", "first", "first"], bus).report();
  assert.deepEqual([kinds(straight), straight.cables[0].judged], [[], {state: "right", by: "names"}]);
  assert.deepEqual(blamed(on(["first", "first", "last"], bus)), ["C"]);
  // Two of four are reversed and call their supplies by other names: both are told, and their repairs repair it.
  const PI = "+3V3 +5V SDA +5V SCL GND GPIO4 TXD GND RXD GPIO17 GPIO18 GPIO27 GND GPIO22 GPIO23 +3V3 GPIO24 MOSI GND MISO GPIO25 SCLK CE0 GND CE1 ID_SD ID_SC GPIO5 GND GPIO6 GPIO12 GPIO13 GND GPIO19 GPIO16 GPIO26 GPIO20 GND GPIO21".split(" ");
  const card = PI.map(n => ({"+3V3": "VDD_3V3", "+5V": "VBUS", GND: "DGND"})[n] ?? "U_" + n), hats = Object.fromEntries(["A", "B", "C", "D"].map((n, k) => [n, board(n, header(40), k ? card : PI)])), four = on(["first", "first", "last", "last"], hats), wrongs = four.report().findings.filter(f => f.kind === "cable-wiring"), made = four.row(four.run).cable;
  assert.deepEqual(blamed(four), ["C", "D"]);
  four.edit({op: "set_cable", id: made, values: {ends: four.row(made).ends.map(e => { const f = wrongs.find(f => f.repair.end === e.id); return f ? {...e, [f.repair.field]: f.repair.value} : e; })}});
  assert.deepEqual(blamed(four), []);
  // The middle connector is not fitted: the outer two stay joined.
  const middle = board("B", header(10), NET, {required: true});
  V.create(middle, {name: "Bare"});
  V.setParts(middle, V.find(middle, "Bare").id, [V.keyOf(boardOf(middle).items[0])], {fitted: false});
  const q = on(["first", "first", "first"], {...all, B: middle});
  q.edit({op: "set", id: q.id("B"), values: {variant: V.find(middle, "Bare").id}});
  const r = q.report();
  assert.deepEqual([r.wires[0].state, r.wires[0].ends.map(e => e.fitted), r.nets.find(g => g.members.some(m => m.net === "SDA")).members.length], ["joined", [true, false, true], 2]);
  assert.match(r.findings.find(f => f.kind === "contact-open").text, /^W1, wire (\d+): B \1 is open\. B \1 is not fitted\.$/);
  // One pair has an unrepairable role clash and another is reversed: blame B with its reversible pair, never crash on could.clashes.
  const mix3 = on(["first", "first", "first"], {
    A: board("A", header(10), NET, {roles: {3: "data", 4: "data"}}),
    B: board("B", header(10), [...NET].reverse(), {roles: {3: "clock", 7: "clock"}}),
    C: board("C", header(10), NET)
  }), f3 = only(mix3.report(), "cable-wiring");
  assert.deepEqual([f3.reason, f3.map, f3.repair.value], ["names", "ends", "last"]);
  assert.match(f3.text, /^W1 arrives reversed at B J1: wire 1 joins B J1\.1 \(\+3V3\) to C J1\.1 \(\+5V\)/);
  const c3 = mix3.row(mix3.run).cable;
  mix3.edit({op: "set_cable", id: c3, values: {ends: mix3.row(c3).ends.map(e => e.id === f3.repair.end ? {...e, [f3.repair.field]: f3.repair.value} : e)}});
  assert.deepEqual([only(mix3.report(), "cable-wiring").reason, only(mix3.report(), "cable-wiring").map], ["role", null]);
  // Blamed plug whose only wrong pairs have no repairing map (could is undefined): still reports cleanly without throwing.
  const mix4 = on(["first", "first", "first", "first"], {
    A: board("A", header(10), NET, {roles: {3: "data", 4: "data"}}),
    B: board("B", header(10), NET, {roles: {3: "data", 4: "data"}}),
    C: board("C", header(10), [...NET].reverse()),
    D: board("D", header(10), [...NET].reverse(), {roles: {3: "clock", 7: "clock"}})
  });
  assert.deepEqual(blamed(mix4), ["C", "D"]);
}

// ---- the accepted wiring
const accept = q => q.edit({op: "accept_wiring", run: q.run, wiring: q.report().cables[0].wiring});
{
  const reversed = pair(NET, NET, {ends: [RIBBON, LAST]});
  assert.throws(() => reversed.edit({op: "accept_wiring", run: reversed.run, wiring: "0".repeat(32)}), /is not the one that was looked at/);
  accept(reversed);
  assert.deepEqual([kinds(reversed.report()).filter(k => k !== "supply/clash"), reversed.row(reversed.run).want.length], [[], 10]);
  assert.equal(only(reversed.report(), "supply/clash").severity, "Error", "a supply on another one stays an error after Accept");
  // A role that is accepted and then changes is an error again; a net that changes is a warning.
  const roles = {3: "data", 4: "clock"}, q = pair(NET, NET, {roles: [roles, roles]});
  accept(q);
  assert.deepEqual([kinds(q.report()), verdict(q)], [[], "right by want"]);
  const face = faceOf(q.boards.B, "J1"), was = copy(q.boards.B), rename = more => S.edit(q.boards.B, {op: "publish", id: face.id, name: "J1", pcb: boardOf(q.boards.B).id, contacts: face.contacts.map(c => ({...c, ...more[c.terminal]}))});
  rename({3: {role: "clock"}, 4: {role: "data"}});
  assert.deepEqual([only(q.report(), "cable-wiring/role").values], [[3, 4]]);
  Object.assign(q.boards.B, was);
  boardOf(q.boards.B).items[0].pinNets["3"] = "RESET";
  assert.deepEqual([kinds(q.report()), only(q.report(), "cable-changed/net").values], [["cable-changed/net"], [3]]);
  // It says nothing of contacts that are not there any more: the cable is judged again, and that is said.
  boardOf(q.boards.B).items[0].pinNets["3"] = "SDA";
  const cable = q.row(q.run).cable;
  q.edit({op: "set_cable", id: cable, values: {ends: q.row(cable).ends.map((e, k) => ({...e, stripe: k ? "last" : "first"}))}});
  assert.equal(only(q.report(), "cable-wiring").reason, "wanted");
  for (const p of [q.boards.B]) { const f = faceOf(p, "J1"); p["interface." + f.id].contacts = f.contacts.map(c => ({...c, id: uuid(), name: "N" + c.name, role: ""})); }
  assert.deepEqual(kinds(q.report()), ["cable-wiring/names", "cable-changed/gone"]);
  // One accepted contact is published under another name, or no longer. Nothing else changed, so its wire is judged by itself and that is said.
  for (const change of [cs => cs.map(c => c.terminal === "3" ? {...c, id: uuid(), name: "SDA"} : c), cs => cs.filter(c => c.terminal !== "3")]) {
    const one = pair(NET, NET);
    accept(one);
    const f = faceOf(one.boards.B, "J1");
    one.boards.B["interface." + f.id].contacts = change(f.contacts);
    assert.deepEqual([kinds(one.report()), verdict(one), only(one.report(), "cable-changed/gone").values], [["cable-changed/gone"], "right by want", [3]]);
    assert.match(only(one.report(), "cable-changed").text, /accepted contacts of B J1 are gone\. Wire 3 is judged by roles and net names/);
    // Two others that are exchanged are still an error.
    one.boards.B["interface." + f.id].contacts = one.boards.B["interface." + f.id].contacts.map(c => ({...c, terminal: ({5: "6", 6: "5"})[c.terminal] ?? c.terminal}));
    assert.deepEqual(only(one.report(), "cable-wiring/wanted").values, [5, 6]);
  }
  // Pads that nobody published are joined, accepted and compared too.
  const few = two([header(10)], [RIBBON, RIBBON], {kind: "ribbon"}, [], [{publish: ["1", "2"]}, {publish: ["1", "2"]}], [NET, NET]);
  assert.ok(few.report().nets.some(g => g.members.length === 2 && g.members[0].net === "SDA" && !g.members[0].contacts.length));
  accept(few);
  assert.deepEqual(few.row(few.run).want[2], Object.fromEntries(few.row(few.run).plugs.map(p => [p.id, {pad: "3", net: "SDA"}])));
  boardOf(few.boards.B).items[0].pinNets["3"] = "+5V";
  assert.deepEqual(only(few.report(), "cable-changed/net").values, [3]);
}

// ---- edits
{
  const abc = () => { const q = product({A: board("A", header(10), NET), B: board("B", header(10), NET), C: board("C", header(10), NET), D: board("D", header(10), NET)});
    q.run = q.cable("W1", {kind: "ribbon", name: "RC"}, ["A", "B", "C"].map((n, k) => [n, {...RIBBON, along: 60 * k}])); q.made = q.row(q.run).cable; return q; };
  // A board takes its plug with it, and its part of the accepted wiring. The cable goes on joining the others.
  const q = abc();
  accept(q);
  q.edit({op: "remove", id: q.id("B")});
  assert.deepEqual([q.row(q.run).plugs.length, Object.keys(q.row(q.run).want[0]).length, q.row(q.made).ends.length, q.report().wires[0].state], [2, 2, 3, "joined"]);
  assert.throws(() => q.edit({op: "remove", id: q.made}), /RC is used by W1\. Remove the installed cables first\./);
  assert.throws(() => q.edit({op: "set_cable", id: q.made, values: {ends: q.row(q.made).ends.slice(1)}}), /W1 has a plug for an end that is no longer on RC/);
  assert.equal(q.edit({op: "set_cable", id: q.made, values: {ends: q.row(q.made).ends.filter((_, k) => k !== 1)}}).label, "change RC", "a socket that nothing is plugged into may go");
  // A copy has the same cable, turns and accepted wiring, by contact name.
  const c = abc();
  c.edit({op: "remove", id: c.id("C")});
  accept(c);
  const out = c.edit({op: "connect_cable", like: c.run, name: "W2", plugs: [{on: c.on("D")}]}), second = Object.values(c.p).find(r => r?.name === "W2" && r.type === "run");
  assert.deepEqual([second.cable, second.plugs.length, Object.keys(second.want[0]).length, out.notes], [c.made, 1, 1, undefined]);
  // Joined in another way it is still the same row, with the variants that leave it out and the parts at it, and an unused cable goes.
  const e = abc(), [clip_] = e.edit({op: "add_part", name: "Clip", part: {comment: "Clip", mpn: "C-1"}, on: e.run}).keys, bare = globalThis.WaffleVariants.create(e.p, {name: "Bare"}).id;
  e.edit({op: "remove", id: e.id("C")});
  e.edit({op: "choose", id: e.run, variant: bare, values: {installed: false}});
  e.edit({op: "set", id: e.run, values: {info: {more: 1}}});
  const joined_ = {id: e.run, from: e.on("A"), to: e.on("B")}, lead = copy(e.p);
  S.edit(lead, {op: "connect", ...joined_, harness: {name: "Lead", parts: []}}, e.children);
  assert.deepEqual([lead["assembly." + e.run].type, lead["assembly." + e.run].name, lead["assembly." + e.run].choices, lead["assembly." + e.run].info, lead["assembly." + e.made], lead[clip_].on], ["mate", "W1", {[bare]: {installed: false}}, {more: 1}, undefined, e.run]);
  assert.match(S.edit(copy(lead), {op: "connect", ...joined_}, e.children).notes[0], /^Dropped from W1, .*: the lead of the base design, the installation choice of Bare\.$/);
  S.edit(lead, {op: "connect_cable", id: e.run, cable: {kind: "ribbon"}, plugs: [{on: e.on("A")}, {on: e.on("B")}]}, e.children);
  assert.deepEqual([lead["assembly." + e.run].type, lead["assembly." + e.run].name, lead["assembly." + e.run].choices, lead["assembly." + e.run].info, S.read(lead).cables.size], ["run", "W1", {[bare]: {installed: false}}, {more: 1}, 1]);
  const {plugs: at_} = lead["assembly." + e.run];
  S.edit(lead, {op: "connect_cable", id: e.run, cable: {kind: "table", ends: at_.map(p => ({id: p.id})), wires: [Object.fromEntries(at_.map(p => [p.id, "1"]))]}, plugs: at_}, e.children);
  assert.deepEqual([...S.read(lead).cables.values()].map(r => r.kind), ["table"]);
  // Whatever an edit takes from a variant without being asked to is told, with the variant and the field. What is asked for is not.
  const v = abc(), pair_ = ["A", "B"].map(n => ({on: v.on(n)}));
  assert.equal(v.edit({op: "remove", id: v.id("C")}).notes, undefined);
  accept(v);
  const us = V.create(v.p, {name: "US"}).id, seen = variant => S.report(v.p, v.children, {variant});
  const {id: _i, type: _t, format: _f, ...long} = {...v.row(v.made), name: "RC long"};
  v.edit({op: "choose", id: v.run, variant: us, values: {cable: long}});
  assert.deepEqual([S.read(v.p).cables.get(v.row(v.run).choices[us].cable).name, v.row(v.run).cable], ["RC long", v.made], "a variant gets a new cable of its own");
  v.edit({op: "accept_wiring", run: v.run, wiring: seen(us).cables[0].wiring, variant: us});
  v.edit({op: "choose", id: v.run, variant: us, values: {installed: false}});
  const lost = (from, edit) => { const p = copy(from), {notes = []} = S.edit(p, {id: v.run, ...edit}, v.children); return [notes.join(" "), p]; };
  const wires = {op: "connect", from: v.on("A"), to: v.on("B"), harness: {name: "Lead", parts: [{id: uuid(), quantity: 1, comment: "Wire"}]}};
  const [said, wired] = lost(v.p, wires);
  assert.match(said, /^Dropped from W1, .*: the accepted wiring of the base design, the cable of US, the accepted wiring of US\.$/);
  assert.deepEqual(wired["assembly." + v.run].choices, {[us]: {installed: false}});
  S.edit(wired, {op: "choose", id: v.run, variant: us, values: {harness: {name: "US lead", parts: []}}}, v.children);
  for (const [from, edit, why] of [
    [v.p, {...wires, harness: undefined}, /the installation choice of US, the cable of US, the accepted wiring of US|the cable of US, the accepted wiring of US, the installation choice of US/],
    [v.p, {op: "connect_cable", cable: {kind: "ffc", ways: 10, pitch: 2.54}, plugs: pair_}, /the cable of US/],
    [v.p, {op: "connect_cable", plugs: [{on: v.on("B")}, {on: v.on("A")}]}, /the accepted wiring of US/],
    [wired, {op: "connect_cable", cable: {kind: "ribbon"}, plugs: pair_}, /the lead of US/],
    [v.p, {op: "choose", variant: us, values: {cable: v.made}}, /: the accepted wiring of US\. Look/],
    [v.p, {op: "choose", variant: us, clear: ["cable"]}, /: the accepted wiring of US\. Look/],
    [v.p, {op: "choose", variant: us}, /^$/], [v.p, {op: "set_cable", id: v.made, values: {name: "RC 2"}}, /^$/]
  ]) assert.match(lost(from, edit)[0], why, edit.op);
  // A cable that joins no two boards any more goes with the board, as a direct connection does, and that is told.
  const b = v.edit({op: "remove", id: v.id("B")});
  assert.deepEqual([b.notes, S.read(v.p).runs.size, S.read(v.p).cables.size, seen(us).wires], [["Removed with B: W1."], 0, 0, []]);
  // One of two places of a cable gets a cable of its own, and the other keeps what it had.
  const own = copy(c.p), {id: _id, type: _type, format: _format, ...fields} = {...c.row(c.made)};
  assert.throws(() => S.edit(copy(e.p), {op: "connect_cable", id: e.run, cable: fields, plugs: e.row(e.run).plugs}, e.children), /set_cable/);
  S.edit(own, {op: "connect_cable", id: c.run, cable: {...fields, name: "Short"}, plugs: c.row(c.run).plugs}, c.children);
  assert.deepEqual([S.read(own).cables.get(own["assembly." + c.run].cable).name, own["assembly." + c.made], Object.keys(own["assembly." + c.run].want[0]).length], ["Short", c.row(c.made), 2]);
  // A variant of the same connection is such a place too.
  const mine = copy(own), us_ = V.create(mine, {name: "US"}).id, base = mine["assembly." + c.run].cable, again = {op: "connect_cable", id: c.run, cable: {...fields, name: "Shorter"}, plugs: c.row(c.run).plugs};
  assert.throws(() => S.edit(copy(mine), again, c.children), /set_cable/);
  S.edit(mine, {op: "choose", id: c.run, variant: us_, values: {cable: base}}, c.children);
  S.edit(mine, again, c.children);
  assert.deepEqual([S.read(mine).cables.get(mine["assembly." + c.run].cable).name, mine["assembly." + c.run].choices[us_].cable, mine["assembly." + base].name], ["Shorter", base, "Short"]);
  // The cable goes with the last run of it.
  const second_ = Object.keys(c.p).find(k => c.p[k] === second).slice(9);
  assert.deepEqual(c.edit({op: "remove", id: second_}).keys, ["assembly." + second_]);
  // What is fitted at an installed cable is a part of the product again once that cable is gone.
  const [clip] = c.edit({op: "add_part", name: "Clip", part: {comment: "Clip", mpn: "C-1"}, on: c.run}).keys;
  assert.deepEqual(c.edit({op: "remove", id: c.run}).keys.length, 3);
  assert.equal(Object.hasOwn(c.p[clip], "on"), false);
  assert.equal(c.report().wires.length, 0);
  // What was accepted does not hold for connectors with other nets, though their contacts have the same names.
  for (const like of [true, false]) {
    const t = product({A: board("A", header(10), NET), B: board("B", header(10), NET), C: board("C", header(10), NET), D: board("D", header(10), [...NET].reverse())});
    t.run = t.cable("W1", {kind: "ribbon"}, [["A", RIBBON], ["B", RIBBON]]);
    accept(t);
    const {notes, keys} = t.edit({op: "connect_cable", ...(like ? {like: t.run, name: "W2"} : {id: t.run}), plugs: [{on: t.on(like ? "C" : "A")}, {on: t.on("D")}]}), run = keys.at(-1).slice(9);
    assert.match(notes[0], like ? /The accepted wiring of W1 does not fit these connectors, so it was dropped/ : /^Dropped from W1, .*: the accepted wiring of the base design\./);
    assert.deepEqual([t.row(run).want, t.report().cables.find(x => x.run === run).judged], [undefined, {state: "wrong", by: "names"}]);
  }
  // The ends of a new cable may be listed from the far one. Each plug goes with the end in its place of the list.
  const far = product({A: board("A", header(10), [...NET].reverse()), B: board("B", header(10), NET), C: board("C", header(10), NET)});
  far.cable("W1", {kind: "ribbon"}, [["A", {...LAST, along: 100}], ["B", {...RIBBON, along: 50}], ["C", {...RIBBON, along: 0}]]);
  assert.deepEqual([far.report().cables[0].plugs.map(p => p.instance), far.report().cables[0].judged.state], [["C", "B", "A"].map(far.id), "right"]);
  // To another cable: the ends are matched by their order, and that is said. Plugs on connectors without the names lose the accepted wiring.
  const m = abc();
  accept(m);
  const other = m.cable("Spare", {kind: "ribbon", name: "RC2"}, [["A", {...RIBBON, along: 5}], ["B", {...RIBBON, along: 90}], ["D", {...LAST, along: 200}]]), next = m.row(other).cable;
  const moved = m.edit({op: "connect_cable", id: m.run, cable: next});
  assert.match(moved.notes[0], /ends of RC and RC2 were matched by their order/);
  assert.deepEqual([m.row(m.run).plugs.map(p => p.id), m.row(m.run).plugs.map(p => p.on[0])], [m.row(next).ends.map(e => e.id), ["A", "B", "C"].map(m.id)]);
  assert.equal(Object.keys(m.row(m.run).want[0]).length, 3);
  S.edit(m.boards.D, {op: "publish", id: faceOf(m.boards.D, "J1").id, name: "J1", pcb: boardOf(m.boards.D).id, contacts: faceOf(m.boards.D, "J1").contacts.map(x => ({...x, id: undefined, name: "Z" + x.name}))});
  assert.match(m.edit({op: "connect_cable", id: m.run, plugs: [{on: m.on("D")}, {on: m.on("B")}, {on: m.on("C")}]}).notes[0], /^Dropped from W1, .*: the accepted wiring of the base design\. Look at the wires/);
  assert.equal(m.row(m.run).want, undefined);
  assert.throws(() => m.edit({op: "connect_cable", cable: {kind: "ribbon", ways: 4, pitch: 1.27, ends: [{}, {}]}, plugs: [{on: m.on("A")}, {on: m.on("B")}]}), /even number of ways from 6 to 100.*With 2 or 4 ways/);
  // An interface that a plug uses stays.
  const kept = abc(), face = kept.edit({op: "publish", name: "Kept here", pcb: boardOf(kept.boards.D).id, project: kept.boards.D.id, contacts: faceOf(kept.boards.D, "J1").contacts}).keys[0].slice(10);
  kept.edit({op: "connect_cable", name: "W9", cable: kept.made, plugs: [{on: [kept.id("D"), face]}]});
  assert.throws(() => kept.edit({op: "remove", id: face}), /Kept here is used by W9/);
}
// ---- what is said about a connector
{
  const unsaid = q => kinds(q.report()).filter(k => k.startsWith("cable-unknown"));
  const f = slot(6), q = two([f], [{face: "front"}, {face: "back"}], {kind: "ffc"}, [], [{mpn: "MAKER-6A"}, {}]), {keys} = q.describe("A", {entry: "right", contacts: "board", source: "Datasheet page 4"}), row = q.p[keys[0]];
  // The child is not written to: the product keeps the words, without contacts of its own.
  assert.deepEqual([row.contacts, row.project, row.connectors.map(c => [c.kind, c.states, c.seen, c.source])], [[], q.boards.A.id, [["ffc", ["right", "board", null], {footprint: "FFC6", mpn: "MAKER-6A", pads: "PADS"}, "Datasheet page 4"]].map(([k, s, seen, src]) => [k, s, {...seen, pads: row.connectors[0].seen.pads}, src])]);
  assert.deepEqual(S.select(q.p, q.children).selected[0].interfaces.map(x => x.name), ["J1"], "it is not an interface to connect to");
  // The hash is stored in files: this value does not change.
  assert.equal(Cable.seenOf({footprint: "F", mpn: "", pads: [["2", 1.27, 0], ["1", -1.2700004, 0], ["1", -1.27, 0], ["MP", 9, 9], ["10", 0, 2]]}).pads, globalThis.WaffleRevisionStore.chunkHash("1 -1270000 0\n10 0 2000000\n2 1270000 0"));
  assert.equal(Cable.seenOf({footprint: "F", mpn: "", pads: [["1", -1.27, 0], ["2", 1.27, 0]]}).pads, "2eeb35437f13e858443ab314bdadfa35");
  // Flipping or turning the board changes nothing of it, nor does save and open.
  for (const more of [{angle: 90}, {flip: true}]) assert.equal(product({A: board("A", f, [], more)}).describe("A", {entry: "up", contacts: "left"}).keys.length, 1);
  const flipped = product({A: board("A", f, [], {flip: true}), B: board("B", f)}), seen = n => { const r = flipped.describe(n, {entry: "right", contacts: "board"}); return flipped.p[r.keys[0]].connectors[0].seen.pads; };
  assert.equal(seen("A"), seen("B"));
  // Another part under the connector: what was said does not count any more.
  q.describe("B", {entry: "right", contacts: "board"});
  assert.deepEqual(unsaid(q), []);
  boardOf(q.boards.A).items[0].parameters = {MPN: "MAKER-6B"};
  assert.deepEqual(unsaid(q), ["cable-unknown/changed"]);
  q.describe("A", {entry: "right", contacts: "away"});
  assert.deepEqual([unsaid(q), q.p[keys[0]].connectors.length], [[], 1], "the old words go when nothing installed needs them");
  // Two populations with two parts keep both.
  const p = board("A", slot(6), [], {mpn: "ONE"}), key = V.keyOf(boardOf(p).items[0]);
  V.create(p, {name: "Second source"});
  const second = V.find(p, "Second source").id;
  V.setParts(p, second, [key], {params: {MPN: "TWO"}});
  const both = product({A: p});
  both.edit({op: "add_board", name: "A2", project: C.about(p), pcb: boardOf(p).id, revision: "working", variant: second});
  both.boards.A2 = p;
  both.describe("A", {entry: "right", contacts: "board"});
  both.describe("A2", {entry: "right", contacts: "away"});
  both.cable("F", {kind: "ffc"}, [["A", {face: "front"}], ["A2", {face: "front"}]]);
  assert.deepEqual([unsaid(both), pairs(both.report())], [[], count(6)]);
  // Words kept with the board itself, in its own project. Those of the product go first, and the difference is said.
  const own = board("A", slot(6)), part = boardOf(own).items[0].id;
  S.edit(own, {op: "set_connector", pcb: boardOf(own).id, part, entry: "right", contacts: "board"});
  const c = product({A: own, B: board("B", slot(6))});
  c.describe("B", {entry: "right", contacts: "board"});
  c.cable("F", {kind: "ffc"}, [["A", {face: "front"}], ["B", {face: "back"}]]);
  assert.deepEqual(pairs(c.report()), count(6));
  c.describe("A", {entry: "right", contacts: "away"});
  assert.deepEqual([pairs(c.report()), only(c.report(), "cable-plug/stated").severity], [count(6).reverse(), "Hint"]);
  // Published again on another part, the words go.
  const face = faceOf(own, "J1");
  assert.equal(face.connectors.length, 1);
  boardOf(own).items.push({...copy(boardOf(own).items[0]), id: uuid(), ref: "J2", y: 30});
  S.edit(own, {op: "publish", id: face.id, name: "J1", pcb: boardOf(own).id, contacts: face.contacts.map(x => ({...x, ownerId: boardOf(own).items[1].id}))});
  assert.equal(faceOf(own, "J1").connectors, undefined);
  // What was said once is proposed for the same part elsewhere, with its source. A proposal is never used as a fact.
  const asked = product({A: board("A", slot(6)), B: board("B", slot(6))});
  asked.describe("A", {entry: "right", contacts: "board"});
  assert.deepEqual(S.connector(asked.p, asked.children, asked.on("B")).contacts, {value: "board", source: "Said before for the same part in this product"});
  assert.deepEqual(S.connector(asked.p, asked.children, asked.on("B")).entry.value, "right");
  const fresh = product({A: board("A", slot(6))});
  assert.deepEqual(S.connector(fresh.p, fresh.children, fresh.on("A")), {kind: "ffc", ways: 6, pitch: .5, entry: {value: "right", source: "The mounting pads are on that side"}});
}

// ---- the rows in a file
{
  const q = pair(NET, NET), cable = q.row(q.run).cable, id = "assembly." + cable, run = "assembly." + q.run, base = copy(q.p);
  q.edit({op: "set_cable", id: cable, values: {ribbon: {comment: "Grey", mpn: "R-10", manufacturer: "Maker", thickness: .9, radius: 9.5}, bought: {comment: "Ready", mpn: "C-10"}, tolerance: [2, 5], note: "Tie it.", info: {later: [1]},
    ends: q.row(cable).ends.map((e, k) => ({...e, along: k * 60.5, clamp: true, part: {comment: "Socket", mpn: "S-10", manufacturer: "Maker"}}))}});
  accept(q);
  // A bend tighter than the cable is thick has no shape.
  for (const [radius, thickness, ok] of [[.45, .9, false], [.3, undefined, false], [.46, .9, true], [1, undefined, true]]) {
    const set = () => q.edit({op: "set_cable", id: cable, values: {ribbon: {comment: "Grey", mpn: "R-10", manufacturer: "Maker", ...(thickness && {thickness}), radius}}}), was = copy(q.p[id]);
    if (ok) set(); else assert.throws(set, /least bend radius of .* so it must be more than half the thickness, 0\.45 mm/);
    q.p[id] = was;
  }
  const again = C.reopen(q.p);
  for (const key of [id, run]) assert.deepEqual(copy(again[key]), copy(q.p[key]), "the same after save and open");
  assert.deepEqual(S.report(again, q.children), q.report());
  assert.equal(globalThis.WaffleFormat2Model.createManifest(q.p).header.formatVersion, "2.0");
  const state = (key, change) => { const p = copy(q.p); change(p[key]); return S.read(p).problems.map(x => x.reason).join() || "read"; };
  // Unknown words and fields that may decide the wiring make the row one of a newer Waffle. The rest is kept.
  for (const change of [r => { r.kind = "coax"; }, r => { r.split = 3; }, r => { r.ends[0].twist = 1; }, r => { r.ends[0].face = "edge"; }, r => { r.ends[0].stripe = "middle"; }, r => { r.ribbon.weight = 3; }, r => { r.ends[0].part.colour = "black"; }]) assert.equal(state(id, change), "newer");
  for (const change of [r => { r.lefty = true; }, r => { r.plugs[0].on2 = 1; }, r => { r.plugs[0].contacts = "edge"; }]) assert.equal(state(run, change), "newer");
  for (const change of [r => { delete r.ends[0].face; delete r.ends[0].stripe; delete r.ends[0].along; }, r => { r.info.more = {}; }]) assert.equal(state(id, change), "read");
  for (const change of [r => { r.ribbon = null; }, r => { r.bought = 3; }, r => { r.ways = 4; }, r => { r.ways = 9; }, r => { r.ends = r.ends.slice(1); }, r => { r.ends[1].id = r.ends[0].id; }, r => { r.kind = "ffc"; }]) assert.match(state(id, change), /damaged/);
  for (const change of [r => { r.want = []; }, r => { r.want = [null]; }, r => { r.plugs = null; }, r => { r.plugs[0].on = ["x"]; }]) assert.equal(state(run, change), "damaged");
  // Anything in any place of the rows: the reader and the report never throw.
  const junk = [null, 0, -1, "", "x", [], {}, [null], true, 1e99], places = [];
  const walk = (v, path) => { places.push(path); if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k], [...path, k]); };
  const said = q.describe("A", {entry: "up"}).keys[0];
  for (const key of [id, run, said]) walk(q.p[key], [key]);
  for (const path of places.filter((p, i) => p.length < 5 || i % 7 === 0)) for (const value of junk) {
    const p = copy(q.p), at = path.slice(0, -1).reduce((v, k) => v[k], p);
    at[path.at(-1)] = value;
    const r = S.report(p, q.children);
    assert.ok(r.complete === false || r.wires.length <= 10, path.join("."));
  }

  // Merges without a conflict that leave rows pointing at nothing are told, and nothing reads as joined.
  const merge = (a, b) => { const m = globalThis.WaffleMerge3.merge(copy(base), a, b); assert.equal(m.conflicts.length, 0); return S.report(m.project, q.children); }, edit = change => { const p = copy(base); change(p); return p; };
  const gone = merge(edit(p => { delete p[id]; delete p[run]; }), edit(p => { p["assembly." + uuid()] = {...copy(base[run]), name: "W2"}; }));
  assert.deepEqual([gone.complete, gone.findings.find(f => f.kind === "row-unreadable").text, gone.wires], [false, "W2 uses a cable that is no longer in this product.", []]);
  const extra = uuid(), wide = copy(base);
  wide[id].ends.push({id: extra, ...RIBBON});
  const m = globalThis.WaffleMerge3.merge(copy(wide), (p => { p[id].ends.pop(); return p; })(copy(wide)), (p => { p[run].plugs.push({id: extra, on: p[run].plugs[1].on}); return p; })(copy(wide))), lost = S.report(m.project, q.children);
  assert.deepEqual([m.conflicts.length, lost.complete, lost.findings.find(f => f.kind === "row-unreadable").text], [0, false, "W1 has a plug for an end that is no longer on Ribbon 10."]);
  // Two people who correct one connector differently get a conflict, not a mixture.
  const words = copy(q.p), say = states => { const p = copy(words); p[said].connectors[0].states = states; return p; };
  assert.equal(globalThis.WaffleMerge3.merge(copy(words), say(["left", null, null]), say(["right", null, "1"])).conflicts.length, 1);
  // W9: ready-made kind:"table" cable across bare lands (Tag-Connect TC2030) and a 10-pin header: no pitch/way mismatch, catches supply clashes & crossed supplies!
  const tcLands = [1, 2, 3, 4, 5, 6].map((n, i) => ({...C.land(String(n), 5 + (i % 3) * 1.27, 5 + Math.floor(i / 3) * 1.27, ["3V3", "SWDIO", "RST", "SWCLK", "GND", "SWO"][i]), layer: "Top"}));
  const dut = C.project("DUT", tcLands, []);
  C.publish(dut, "TC2030", tcLands.map((l, i) => ({name: "P" + (i + 1), role: i === 0 ? "pwr" : i === 4 ? "gnd" : "", required: true, ownerId: l.id})));
  const dbg = board("Debugger", header(10), ["3V3", "SWDIO", "GND", "SWCLK", "GND", "SWO", "", "", "GND", "RST"]);
  const tc = product({D: dut, P: dbg}), tcE1 = uuid(), tcE2 = uuid();
  tc.edit({op: "connect_cable", name: "TC", cable: {name: "TC2030-IDC", kind: "table", supply: "ready", ends: [{id: tcE1, along: 0}, {id: tcE2, along: 150}],
    wires: [{[tcE1]: "P1", [tcE2]: "1"}, {[tcE1]: "P2", [tcE2]: "2"}, {[tcE1]: "P3", [tcE2]: "10"}, {[tcE1]: "P4", [tcE2]: "4"}, {[tcE1]: "P5", [tcE2]: "3"}, {[tcE1]: "P6", [tcE2]: "6"}]},
    plugs: [{on: [C.idOf(tc.p, "instance", "D"), faceOf(dut, "TC2030").id]}, {on: [C.idOf(tc.p, "instance", "P"), faceOf(dbg, "J1").id]}]});
  const tcRep = tc.report();
  assert.deepEqual(tcRep.findings.filter(f => f.severity === "Error"), [], "TC2030 table cable across 6 bare lands and 10-pin header has 0 errors");
  assert.equal(tcRep.cables[0].judged.state, "right");
  // Swap GND and SWDIO -> crossed-supply Warning; swap 3V3 and GND -> supply Error!
  const tcCab = [...S.read(tc.p).cables.keys()][0];
  tc.edit({op: "set_cable", id: tcCab, values: {wires: [{[tcE1]: "P1", [tcE2]: "1"}, {[tcE1]: "P2", [tcE2]: "3"}, {[tcE1]: "P5", [tcE2]: "2"}]}});
  assert.ok(tc.report().findings.some(f => f.kind === "supply" && f.severity === "Warning" && f.reason === "crossed"), "table cable catches crossed supply");
  tc.edit({op: "set_cable", id: tcCab, values: {wires: [{[tcE1]: "P1", [tcE2]: "3"}, {[tcE1]: "P5", [tcE2]: "1"}]}});
  assert.ok(tc.report().findings.some(f => f.kind === "supply" && f.severity === "Error" && f.reason === "clash"), "table cable catches supply clash");
  // Missing contact name in table wire -> contact-missing Error!
  tc.edit({op: "set_cable", id: tcCab, values: {wires: [{[tcE1]: "NO_SUCH_PIN", [tcE2]: "1"}]}});
  assert.ok(tc.report().findings.some(f => f.kind === "contact-missing" && f.severity === "Error"), "table cable catches missing contact");
  // A product that has no cable is not told anything about cables.
  const none = C.build();
  assert.deepEqual((({wires, cables}) => [wires, cables])(S.report(none.product, none.children)), [[], []]);
}
// ---- what changed, and the path of a contact
{
  const q = pair(NET, NET, {required: true}), before = q.report();
  for (let k = 2; k < 5; k++) q.cable("W" + k, {kind: "ribbon"}, [["A", RIBBON, {behind: true}], ["B", RIBBON, {behind: true}]]);
  const four = q.report(), cable = q.row(q.run).cable;
  assert.equal(S.changes(before, four).length, 30);
  q.edit({op: "set_cable", id: cable, values: {ends: q.row(cable).ends.map((e, k) => ({...e, stripe: k ? "last" : "first"}))}});
  const changed = S.changes(four, q.report());
  assert.deepEqual([changed.length, new Set(changed.map(c => c.run)).size, changed[0].before.ends[1].terminal, changed[0].after.ends[1].terminal], [10, 1, "1", "10"], "only the wires of that cable");
  const contact = faceOf(q.boards.A, "J1").contacts[2].id, way = S.trace(before, q.id("A"), contact);
  assert.deepEqual([way.wires.map(w => w.wire), way.rows, way.group.members.length], [[3], [], 2]);
}
console.log("assembly-cable: ok");
