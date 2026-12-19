"use strict";
// Turning, mirroring, moving and aligning schematic objects (WaffleSchPlace.transformItems, WaffleEditSelection.translation,
// WaffleGuides): every kind, alone and wired, and seeded random sequences. What shares a net never changes; a result
// that would change it is refused and leaves the sheet as it was. The editor's own routes to these are in
// browser-sch-transform.js.
const assert = require("node:assert/strict");
const {load, defsOf} = require("./support/helpers.cjs");
load(["model", "parts", "sch-objects", "sch-harness", "hierarchy", "wire-edit", "auto-wire", "edit-selection", "sch-place", "pcb-edit",
  "smart-guides", "legacy-command-contract", "commands-headless"]);
const A = Waffle, S = WaffleSchObjects, G = 2.54, run = WaffleCommandsHeadless.run;
const R = WaffleParts.catalogue.find(d => d.id === "std-r");
const IC = {id:"ic", name:"IC", prefix:"U", value:"", symbol:{shapes:[{kind:"path", points:[[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed:true}],
  pins:[[-3, -1], [-3, 1], [3, -1], [3, 1], [0, -3]].map(([x, y], n) => ({number:String(n + 1), name:"P" + (n + 1), x:x * G, y:y * G}))}};
const sheet = () => {const p = A.project("Transform", [R, IC]); return {p, doc:p.documents[0], defs:defsOf(p)};};
const part = (id, def, x, y, angle = 0) => ({id, kind:"part", def:def.id, ref:id.toUpperCase(), value:"", link:id, x:x * G, y:y * G, angle, pinNets:{}});
const wire = (id, ...points) => ({id, kind:"wire", points:points.map(p => p.map(v => +(v * G).toFixed(6)))});
const label = (id, x, y, text) => ({id, kind:"netlabel", x:x * G, y:y * G, text});
// No angle and 0° are the same.
const rounded = items => JSON.parse(JSON.stringify(items, (key, v) => key === "angle" && !v ? undefined : typeof v === "number" ? +v.toFixed(6) : v));
// A net label may be moved off its wire, as long as the pins stay joined.
const groups = ({doc, defs}, ids = []) => A.pinGroups(doc.items, defs, new Set(ids.filter(id => doc.items.find(i => i.id === id).kind === "netlabel")));
// The moves of drag and nudge, and the commands an assistant runs; each returns why it was refused, else "".
const command = (s, name, args) => {
  try {run(s.p, name, {document_id:s.doc.id, ...args}); return "";}
  catch (error) {const why = /^Nothing changed: (.*)\.$/.exec(error.message); if (!why) throw error; return why[1];}
};
const OPS = {
  rotate:(s, ids) => command(s, "rotate", {ids, angle:90}), "rotate back":(s, ids) => command(s, "rotate", {ids, angle:-90}),
  "mirror x":(s, ids) => command(s, "mirror", {ids, axis:"x"}), "mirror y":(s, ids) => command(s, "mirror", {ids, axis:"y"}),
  move:(s, ids, dx = G, dy = 0) => {
    const t = WaffleEditSelection.translation(s.doc, s.defs, s.doc.items.filter(i => ids.includes(i.id)));
    const before = WaffleWireEdit.wireSnapshot(s.doc, s.defs, t.affected);
    t.apply(dx, dy);
    const refused = t.conflict();
    if (refused) t.restore(); else {t.finish(); WaffleWireEdit.finish(s.doc, s.defs, t.affected, {beforePolys:before});}
    return refused;
  },
  align:(s, ids) => command(s, "align", {ids:[...ids, "ruler"], mode:"top"}),
};

// 1. Each kind with wires on it, by itself and with a part beside it.
const box = {w:8 * G, h:6 * G}, entry = (id, side, offset) => ({id, name:id.toUpperCase(), side, offset:offset * G, io:"input"});
const KINDS = {
  part:[part("a", R, 8, 8)], wire:[wire("a", [8, 8], [12, 8], [12, 10])], bus:[{id:"a", kind:"bus", points:[[8 * G, 8 * G], [12 * G, 8 * G]]}],
  busentry:[S.make("busentry", [8 * G, 8 * G])], netlabel:[label("a", 8, 8, "SIG")], label:[{id:"a", kind:"label", x:8 * G, y:8 * G, text:"Note"}],
  power:[S.make("power", [8 * G, 8 * G], {text:"GND", style:"gnd"})], port:[S.make("port", [8 * G, 8 * G], {text:"IO"})],
  offsheet:[S.make("offsheet", [8 * G, 8 * G], {text:"OFF"})], junction:[{id:"a", kind:"junction", x:8 * G, y:8 * G}], noerc:[S.make("noerc", [8 * G, 8 * G])],
  directive:[S.make("directive", [8 * G, 8 * G], {directiveKind:"netClass", netClass:"PWR"})],
  sheetsymbol:[S.make("sheetsymbol", [8 * G, 8 * G], {...box, name:"CPU", entries:[entry("in", "left", 1), entry("out", "right", 2), entry("top", "top", 3)]})],
  harnessconnector:[S.make("harnessconnector", [8 * G, 8 * G], {...box, harnessType:"SPI", entries:[entry("clk", "left", 1), entry("cs", "left", 2)]})],
  signalharness:[{id:"a", kind:"signalharness", points:[[8 * G, 8 * G], [12 * G, 8 * G]]}],
  textframe:[S.make("textframe", [8 * G, 8 * G], {...box, text:"Text"})], image:[{id:"a", kind:"image", x:8 * G, y:8 * G, ...box, data:"data:image/png;base64,iVBORw0KGgo="}],
  compilemask:[S.make("compilemask", [40 * G, 40 * G], box)], blanket:[S.make("blanket", [8 * G, 8 * G], {...box, text:"B"})],
  graphic:[{id:"a", kind:"graphic", points:[[8 * G, 8 * G], [12 * G, 8 * G], [12 * G, 10 * G]]}],
};
// What an operation leaves alone, by kind: these look the same.
const SAME = {junction:/rotate|mirror/, noerc:/rotate|mirror/, netlabel:/mirror/, label:/mirror/, textframe:/rotate|mirror/, image:/rotate|mirror/, compilemask:/mirror/, blanket:/mirror/,
  bus:/mirror y/, signalharness:/mirror y/, port:/mirror y/, offsheet:/mirror y/, directive:/mirror y/, power:/mirror x/};
const LINES = new Set(["wire", "bus", "signalharness", "junction"]);
for (const [kind, [item]] of Object.entries(KINDS)) for (const lone of [true, false]) for (const [op, act] of Object.entries(OPS)) {
  const s = sheet(), what = kind + (lone ? "" : " and a part") + ": " + op, a = {...A.clone(item), id:"a"};
  s.doc.items.push(a, part("b", R, 9, -6), part("ruler", R, 30, 1));
  // A wire from every contact to a pin of its own.
  A.terminalContacts(a, s.defs).forEach((at, n) => {
    if (kind === "junction") return;
    const x = at[0] / G, y = at[1] / G, column = kind === "netlabel" ? x : x < 10 ? 4 - n : 19 + n;
    s.doc.items.push(wire("w" + n, [x, y], [column, y], [column, 24 + 3 * n], [26, 24 + 3 * n]), part("t" + n, R, 28, 24 + 3 * n));
  });
  const ids = lone ? ["a"] : ["a", "b"], start = rounded(s.doc.items), before = groups(s, ids);
  assert.equal(act(s, ids), "", what + " is not refused");
  assert.ok(A.sameGroups(before, groups(s, ids)), what + " keeps every net");
  const same = lone && (op === "align" ? LINES.has(kind) : SAME[kind]?.test(op));
  (same ? assert.deepEqual : assert.notDeepEqual)(rounded(s.doc.items), start, what + (same ? " changes nothing" : " changes something"));
  if (!same && op !== "align") {
    const back = {rotate:3, "rotate back":3, "mirror x":1, "mirror y":1, move:1}[op];
    for (let n = 0; n < back; n++) assert.equal(act(s, ids, -G), "", what + " again is not refused");
    assert.deepEqual(rounded(s.doc.items), start, what + " undone by " + back + " more");
  }
  for (const i of s.doc.items = A.clone(start)) if (ids.includes(i.id)) i.locked = true;
  if (/rotate|mirror/.test(op)) {act(s, ids); assert.deepEqual(s.doc.items.filter(i => !i.locked), start.filter(i => !ids.includes(i.id)), what + " leaves locked objects");}
}

// 2. Turned, then moved, then mirrored, a wired part keeps its nets and its pins stay apart.
for (const turn of [["rotate"], ["rotate", "rotate"], ["mirror x"], ["mirror y"], ["rotate", "mirror x"]]) for (const ids of [["a"], ["a", "b"], ["a", "w", "b"]])
  for (const [dx, dy] of [[0, 1], [1, 0], [-2, 0], [-3, -3], [0, -4]]) {
    const s = sheet(), before = (s.doc.items.push(part("a", R, 8, 8), part("b", R, 16, 8), wire("w", [10, 8], [14, 8]), part("c", R, 8, 16), part("ruler", R, 30, 1), wire("v", [10, 16], [14, 16], [14, 8])), groups(s));
    for (const op of [...turn, "move", "mirror x", "move", "align"]) {
      const refused = OPS[op](s, ids, dx * G, dy * G), where = [...turn, "move", op].join(", ") + " of " + ids + " by " + [dx, dy];
      if (ids.length === 1) assert.equal(refused, "", where);
      assert.ok(A.sameGroups(before, groups(s)), where + " keeps every net");
    }
  }

// 3. Seeded random sheets and sequences.
let seed = 0;
const random = () => {seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296;};
const int = n => Math.floor(random() * n), pick = list => list[int(list.length)];
function randomSheet() {
  const s = sheet(), {doc, defs} = s;
  for (let n = 0; n < 6; n++) {
    const x = 10 + 14 * (n % 3), y = 10 + 14 * Math.floor(n / 3);
    doc.items.push(n === 4 ? {...S.make("sheetsymbol", [(x - 3) * G, (y - 3) * G], {w:6 * G, h:6 * G, name:"CPU", entries:[entry("in", "left", 2), entry("out", "right", 4), entry("up", "top", 3)]}), id:"p4"}
      : n === 5 ? {...S.make("harnessconnector", [(x - 3) * G, (y - 3) * G], {w:6 * G, h:6 * G, harnessType:"SPI", entries:[entry("clk", "left", 1), entry("cs", "left", 3)]}), id:"p5"}
        : part("p" + n, n % 2 ? IC : R, x, y, 90 * int(4)));
  }
  const ends = doc.items.flatMap(i => A.terminalContacts(i, defs));
  for (let n = 0; n < 8; n++) {
    const from = pick(ends), to = random() < .7 ? pick(ends) : null;
    if (to) {
      const points = A.same(from, to) ? null : WaffleAutoWire.route(doc, defs, from, to, {grid:G});
      if (points) doc.items.push({id:"w" + n, kind:"wire", points});
    } else if (!doc.items.some(i => A.same([i.x, i.y], from))) doc.items.push(random() < .5 ? {...S.make("power", from, {text:pick(["GND", "VCC"]), style:"bar"}), id:"g" + n} : {id:"l" + n, kind:"netlabel", x:from[0], y:from[1], text:"N" + n});
  }
  WaffleWireEdit.autoJunctions(doc, doc.items.filter(i => i.kind === "wire"), {force:true});
  return s;
}
let done = 0, refusals = 0;
for (let n = 1; n <= 80; n++) {
  seed = n;
  const s = randomSheet(), log = [];
  for (let k = 0; k < 8; k++) {
    const owners = s.doc.items.filter(i => i.kind !== "junction"), ids = [...new Set(Array.from({length:1 + int(3)}, () => pick(owners).id))];
    const op = pick(["rotate", "rotate back", "mirror x", "mirror y", "move", "move", "align"]), was = JSON.stringify(s.doc.items), before = groups(s, ids);
    log.push(op + " " + ids);
    const refused = op === "align" ? command(s, "align", {ids:[...new Set([...ids, "p0", "p1"])], mode:pick(["top", "left", "hcenter"])}) : OPS[op](s, ids, G * (int(9) - 4), G * (int(9) - 4));
    const where = "seed " + n + ": " + log.join("; ");
    if (refused) {refusals++; assert.equal(JSON.stringify(s.doc.items), was, where + " was refused (" + refused + ") and changes nothing");}
    else done++;
    assert.ok(A.sameGroups(before, groups(s, ids)), where + " keeps every net");
  }
  A.validate(A.clone(s.p));
}
assert.ok(done > 1.5 * refusals, "most steps are carried out: " + done + " done, " + refusals + " refused");
console.log("PASS sch-transform: every kind keeps its nets turned, mirrored, moved and aligned; " + done + " random steps done, " + refusals + " refused");
