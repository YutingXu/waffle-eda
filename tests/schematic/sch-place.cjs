"use strict";
// Repeat placement, auto-increment and mirror X/Y on schematics (sch-place.js). Needs the
// schplace integration patches (model.js world() honours part.mirror; sch-objects.js keeps
// the tool armed without a dialog and exposes the floating object).
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "sch-object-tools", "hierarchy", "kicad-export", "kicad-schematic", "sch-place"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, S = WaffleSchObjects, P = WaffleSchPlace;
const R = WaffleParts.catalogue.find(d => d.id === "std-r"), C = WaffleParts.catalogue.find(d => d.id === "std-c");
const defsFor = p => new Map(p.library.map(d => [d.id, d]));
function blank() {const p = A.project("SCH", WaffleParts.catalogue); return {p, sch:p.documents[0]};}
const pinAt = (part, def, n) => A.pins(part, def, "schematic").find(q => q.number === String(n)).at.map(v => +v.toFixed(4));
const near = (a, b, msg) => assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6, msg + ": " + JSON.stringify(a) + " vs " + JSON.stringify(b));

// 1. Names step on their trailing number; buses and plain names stay.
{
  assert.equal(P.increment("R1"), "R2"); assert.equal(P.increment("D0"), "D1"); assert.equal(P.increment("NET_A1"), "NET_A2");
  assert.equal(P.increment("D09"), "D10"); assert.equal(P.increment("C7", 3), "C10"); assert.equal(P.increment("A0", -5), "A0");
  assert.equal(P.increment("GND"), "GND"); assert.equal(P.increment("D[0..7]"), "D[0..7]");
  assert.equal(P.nextFree("R1", new Set(["R1", "R2"])), "R3"); assert.equal(P.nextFree("TP", new Set()), "TP1");
}

// 2. Parts: designators auto-increment from the next free one, or from a typed designator.
{
  const {p, sch} = blank();
  P.setPrefs({autoIncrement:true, step:1});
  P.beginPart(C);
  const placed = [];
  for (let n = 0; n < 3; n++) {
    assert.equal(P.ghostPart(C, p).ref, "C" + (n + 1), "ghost shows the next designator");
    const part = P.decorate(A.instantiate(p, C, [n * 10, 0]), C, p); sch.items.push(part); placed.push(part.ref);
  }
  assert.deepEqual(placed, ["C1", "C2", "C3"], "three clicks place C1-C3");
  // Tab: a typed designator continues from itself (R10, R11) and the comment applies to every copy.
  P.beginPart(R); P.setTemplate({ref:"R10", value:"4k7"});
  assert.equal(P.ghostPart(R, p).ref, "R10");
  for (let n = 0; n < 2; n++) sch.items.push(P.decorate(A.instantiate(p, R, [n * 10, 20]), R, p));
  assert.deepEqual(sch.items.filter(i => i.def === R.id).map(i => i.ref + "=" + i.value), ["R10=4k7", "R11=4k7"]);
  // A typed designator already in use moves on to the next free one.
  P.beginPart(R); P.setTemplate({ref:"R10"});
  assert.equal(P.ghostPart(R, p).ref, "R12");
  // Choosing another component starts afresh from its next free designator.
  assert.equal(P.ghostPart(C, p).ref, "C4");
  P.setPrefs({autoIncrement:false});
  P.beginPart(R);
  assert.equal(P.ghostPart(R, p).ref, "R?", "auto-increment off leaves parts unannotated");
  P.setPrefs({autoIncrement:true});
  A.validate(A.clone(p));
}

// 3. Net labels, ports and off sheet connectors step; power ports keep the net.
{
  const {p, sch} = blank();
  const log = [];
  const ctx = {edit:fn => fn(), doc:() => sch, info:t => log.push(t)};
  P.setLabel("D0");
  for (let n = 0; n < 3; n++) P.placeLabel([n * 5, 0], ctx);
  assert.deepEqual(sch.items.filter(i => i.kind === "netlabel").map(i => i.text), ["D0", "D1", "D2"], "label D0 repeats as D1, D2");
  assert.equal(P.labelGhost([0, 0]).text, "D3");
  P.setLabel("NET_A1"); P.placeLabel([0, 5], ctx); assert.equal(P.label(), "NET_A2");
  // The schematic object tool: no dialog, stays armed, increments ports, remembers power.
  let tool = "select";
  const sctx = {project:() => p, doc:() => sch, edit:fn => fn(), info() {}, draw() {}, setTool:t => {S.cancel(); tool = t;}, choose() {}, selectDocument() {}};
  S.command("sch-port", sctx);
  assert.equal(tool, "sch-place", "port placement starts at once (no modal dialog)");
  S.click([0, 20]); S.click([0, 25]); S.click([0, 30]);
  assert.deepEqual(sch.items.filter(i => i.kind === "port").map(i => i.text), ["PORT1", "PORT2", "PORT3"]);
  S.command("sch-power", sctx);
  S.floating().opts.text = "+3V3"; S.floating().opts.style = "bar"; // Tab popover preset
  S.click([20, 0]); S.click([30, 0]);
  assert.deepEqual(sch.items.filter(i => i.kind === "power").map(i => i.text), ["+3V3", "+3V3"], "power ports keep their net");
  S.command("sch-power", sctx);
  assert.equal(S.floating().opts.text, "+3V3", "the next power port session starts with the last net");
  S.cancel();
  A.validate(p);
}

// 4. Mirror X keeps wires on the pins, and connectivity follows the mirrored pins.
{
  const {p, sch} = blank(), defs = defsFor(p);
  const r = A.instantiate(p, R, [10, 10]); sch.items.push(r);
  const p1 = pinAt(r, R, 1), p2 = pinAt(r, R, 2);
  const w1 = {id:A.id(), kind:"wire", points:[p1, [p1[0], p1[1] + 10]]};
  const w2 = {id:A.id(), kind:"wire", points:[p2, [p2[0], p2[1] - 10]]};
  sch.items.push(w1, w2,
    {id:A.id(), kind:"netlabel", x:w1.points[1][0], y:w1.points[1][1], text:"LEFT"},
    {id:A.id(), kind:"netlabel", x:w2.points[1][0], y:w2.points[1][1], text:"RIGHT"});
  const before = A.connectivity(sch, defs);
  assert.equal(before.byPin.get(r.id + "/1"), "LEFT");
  assert.equal(P.mirrorItems(sch, defs, new Set([r.id]), "x"), 1);
  assert.equal(r.mirror, true); assert.equal(r.x, 10); assert.equal(r.y, 10);
  near(pinAt(r, R, 1), [2 * 10 - p1[0], p1[1]], "pin 1 mirrored about the origin");
  near(w1.points[0], pinAt(r, R, 1), "wire 1 still ends on pin 1");
  near(w2.points[0], pinAt(r, R, 2), "wire 2 still ends on pin 2");
  const after = A.connectivity(sch, defs);
  assert.equal(after.byPin.get(r.id + "/1"), "LEFT", "pin 1 keeps its net through the re-routed wire");
  assert.equal(after.byPin.get(r.id + "/2"), "RIGHT");
  // Mirroring twice restores the part exactly (no mirror flag stored).
  P.mirrorItems(sch, defs, new Set([r.id]), "x");
  assert.equal(r.mirror, undefined); near(pinAt(r, R, 1), p1, "double mirror restores pin 1");
  A.validate(A.clone(p));
}

// 4b. In-line wires: the pins swap sides, so the wires loop around instead of shorting.
{
  const {p, sch} = blank(), defs = defsFor(p);
  const r = A.instantiate(p, R, [10, 10]); sch.items.push(r);
  const p1 = pinAt(r, R, 1), p2 = pinAt(r, R, 2);
  sch.items.push({id:A.id(), kind:"wire", points:[p1, [p1[0] - 10, p1[1]]]}, {id:A.id(), kind:"wire", points:[p2, [p2[0] + 10, p2[1]]]},
    {id:A.id(), kind:"netlabel", x:p1[0] - 10, y:p1[1], text:"IN"}, {id:A.id(), kind:"netlabel", x:p2[0] + 10, y:p2[1], text:"OUT"});
  P.mirrorItems(sch, defs, [r.id], "x");
  const c = A.connectivity(sch, defs);
  assert.equal(c.byPin.get(r.id + "/1"), "IN"); assert.equal(c.byPin.get(r.id + "/2"), "OUT", "no short after mirroring an in-line part");
  assert.ok(!c.nets.some(n => n.conflict), "no net joins IN and OUT");
}

{
  const {p, sch} = blank(), defs = defsFor(p);
  const r = A.instantiate(p, R, [0, 0]);
  const p1 = pinAt(r, R, 1), p2 = pinAt(r, R, 2), tail = [p1[0] - 10, p1[1]];
  const w = {id:A.id(), kind:"wire", points:[p1, tail]};
  const power = S.make("power", p2, {text:"GND", style:"gnd"});
  sch.items.push(r, w, power, {id:A.id(), kind:"netlabel", x:tail[0], y:tail[1], text:"IN"});
  const pinNets = () => {
    const c = A.connectivity(sch, defs);
    assert.ok(c.nets.every(n => !n.conflict), "no net joins IN and GND");
    return [1, 2].map(n => c.byPin.get(r.id + "/" + n));
  };
  assert.deepEqual(pinNets(), ["IN", "GND"]);
  const scripted = A.clone(sch);
  P.mirrorItems(scripted, defs, [r.id], "x", undefined, undefined, {avoidPinShorts:false});
  const originalPower = scripted.items.find(i => i.id === power.id);
  assert.deepEqual([originalPower.x, originalPower.y], p2, "avoidPinShorts:false leaves an unselected port in place");
  const touched = new Set(), options = {};
  assert.equal(P.mirrorItems(sch, defs, [r.id], "x", undefined, touched, options), 1);
  assert.equal(r.mirror, true);
  assert.deepEqual(pinNets(), ["IN", "GND"]);
  assert.deepEqual([power.x, power.y], pinAt(r, R, 2));
  assert.deepEqual(w.points.at(-1), tail);
  assert.deepEqual(touched, new Set([r, w, power]));
  P.mirrorItems(sch, defs, [r.id], "x", undefined, undefined, options);
  assert.deepEqual(pinNets(), ["IN", "GND"]);
  assert.deepEqual(w.points, [p1, tail]);
  assert.deepEqual([power.x, power.y], p2);
}

// 4c. A scripted mirror (headless mirror command) keeps pin nets too: a power port or net label
// alone on a pin goes with it, whichever way the other pin's lead leaves.
for (const [kind, lead, axis] of [["power", [-10, 0], "x"], ["power", [0, -10], "x"], ["netlabel", [0, -10], "x"], ["power", [0, -10], "y"]]) {
  const {p, sch} = blank(), defs = defsFor(p);
  const r = A.instantiate(p, R, [0, 0]);
  const p1 = pinAt(r, R, 1), p2 = pinAt(r, R, 2), tail = [p1[0] + lead[0], p1[1] + lead[1]];
  const tag = kind === "power" ? S.make("power", p2, {text:"GND", style:"gnd"}) : {id:A.id(), kind:"netlabel", x:p2[0], y:p2[1], text:"GND"};
  sch.items.push(r, {id:A.id(), kind:"wire", points:[p1, tail]}, tag, {id:A.id(), kind:"netlabel", x:tail[0], y:tail[1], text:"IN"});
  P.mirrorItems(sch, defs, [r.id], axis);
  const c = A.connectivity(sch, defs), what = kind + " with lead " + lead + " mirrored " + axis;
  assert.deepEqual([1, 2].map(n => c.byPin.get(r.id + "/" + n)), ["IN", "GND"], what + " keeps both pin nets");
  assert.ok(c.nets.every(n => !n.conflict), what + " joins no nets");
  near([tag.x, tag.y], pinAt(r, R, 2), what + ": the tag stays on pin 2");
}

// 4d. Mirroring a sheet symbol keeps the parent's wires on its entries.
for (const [side, axis] of [["top", "x"], ["bottom", "x"], ["left", "x"], ["right", "y"], ["left", "y"]]) {
  const {p, sch} = blank(), defs = defsFor(p), child = A.sheet("schematic", "Child");
  p.documents.push(child);
  const r = A.instantiate(p, R, [5.08, 0]); child.items.push(r, S.make("port", pinAt(r, R, 1), {text:"EN", io:"input"}));
  const ss = S.make("sheetsymbol", [0, 0], {w:40.64, h:20.32, name:"U_Child", sheet:child.id, entries:[{id:"e", name:"EN", side, offset:10.16, io:"input"}]});
  const at = S.entryPoint(ss, ss.entries[0]), out = {left:[-10, 0], right:[10, 0], top:[0, -10], bottom:[0, 10]}[side], end = [at[0] + out[0], at[1] + out[1]];
  const wire = {id:A.id(), kind:"wire", points:[at, end]};
  sch.items.push(ss, wire, {id:A.id(), kind:"netlabel", x:end[0], y:end[1], text:"EN_PARENT"});
  const net = () => WaffleHierarchy.compile(p, {defs, scope:"hierarchical"}).netOf(child.id, r.id, "1");
  assert.equal(net(), "EN_PARENT");
  const touched = new Set();
  P.mirrorItems(sch, defs, [ss.id], axis, undefined, touched);
  assert.ok(wire.points.some(q => A.same(q, S.entryPoint(ss, ss.entries[0]))), side + " entry mirrored " + axis + " keeps its wire");
  assert.equal(net(), "EN_PARENT", side + " entry mirrored " + axis + " keeps the parent net");
  assert.ok(touched.has(ss));
}
// Entries whose followed wires would cross into one net keep their wires where they were.
{
  const {p, sch} = blank(), defs = defsFor(p);
  const ss = S.make("sheetsymbol", [0, 0], {w:40.64, h:20.32, name:"U", sheet:"", entries:[10.16, 30.48].map((o, n) => ({id:"e" + n, name:"E" + n, side:"top", offset:o, io:"input"}))});
  sch.items.push(ss);
  const wires = ss.entries.map((e, n) => {
    const at = S.entryPoint(ss, e), w = {id:"w" + n, kind:"wire", points:[at, [at[0], -10]]};
    sch.items.push(w, {id:A.id(), kind:"netlabel", x:at[0], y:-10, text:"N" + n});
    return w;
  });
  const authored = wires.map(w => w.points), count = sch.items.length;
  P.mirrorItems(sch, defs, [ss.id], "x");
  const c = A.connectivity(sch, defs);
  assert.deepEqual(wires.map(w => c.byWire.get(w.id)), ["N0", "N1"], "the two entry nets stay apart");
  assert.deepEqual(wires.map(w => w.points), authored); assert.equal(sch.items.length, count);
}

// 4e. A scripted mirror (no options) keeps every net of the bundled example: a wire whose far
// span carries a tap (C1 on FILTER, U1 pin 4 on BUF) keeps it, so nets neither join nor split.
{
  const groups = (doc, defs) => {
    const c = A.connectivity(doc, defs), nets = new Map(), out = new Map();
    for (const i of doc.items) if (i.kind === "part") for (const q of A.pins(i, defs.get(i.def), "schematic")) {
      const pin = (i.ref || i.id) + "/" + q.number, net = c.byPin.get(i.id + "/" + q.number) || "#" + pin;
      if (!nets.has(net)) nets.set(net, []);
      nets.get(net).push(pin); out.set(pin, net);
    }
    return new Map([...out].map(([pin, net]) => [pin, nets.get(net).sort().join(" ")]));
  };
  for (const [ref, axis] of [["R1", "x"], ["R2", "x"]]) {
    const p = WaffleParts.example(), doc = p.documents.find(d => d.kind === "schematic"), defs = defsFor(p);
    const part = doc.items.find(i => i.ref === ref), before = groups(doc, defs);
    assert.equal(P.mirrorItems(doc, defs, new Set([part.id]), axis), 1);
    assert.deepEqual(groups(doc, defs), before, ref + " mirrored " + axis + " keeps every net of the example");
  }
  // Every turn (90°, 180°, 270°) and mirror (X, Y) of every part in the bundled example and the
  // schematic fixtures, as a script runs them, keeps the pin nets. The exceptions cannot be kept
  // by any stretch of the wires: turning U1 180° swaps its inputs and output across the
  // body while its label/branch geometry leaves no clear channel; and in the frame-channel
  // fixtures a half turn or X mirror lands R1 pin 1 on the label and wire pin 2 left behind.
  const fs = require("node:fs"), path = require("node:path"), dir = path.join(__dirname, "../fixtures/compat/projects");
  const projects = [["example", WaffleParts.example()], ["ddr4", JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/bus/ddr4-byte-lane.atrium"), "utf8"))],
    // Listed by name: the JavaScriptCore shim cannot enumerate fixture directories.
    ...["v1.4-calculation-frame", "v1.4-frame-channel-net-hyphen", "v1.4-frame-channel-net-underscore", "v1.4-notebook",
      "v1.4-schematic-canvas", "v1.5-altium-geometry", "v1.5-altium-source-metadata", "v1.5-imported-rule-ledger",
      "v1.5-replaced-source-rules", "v1.6-newer-frame-channel-net", "v1.6-newer-schematic-canvas"]
      .map(n => n + ".waffle").map(f => [f, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))])];
  const expected = ["example U1 r180",
    ...["v1.4-frame-channel-net-hyphen", "v1.4-frame-channel-net-underscore", "v1.6-newer-frame-channel-net"].flatMap(f => [f + ".waffle R1 r180", f + ".waffle R1 mx"])];
  const changed = [];
  let runs = 0;
  for (const [name, project] of projects) for (const [n, sheet] of project.documents.entries()) {
    if (sheet.kind !== "schematic") continue;
    for (const {id, ref} of sheet.items.filter(i => i.kind === "part")) for (const op of ["r90", "r180", "r270", "mx", "my"]) {
      const p = A.clone(project), doc = p.documents[n], defs = defsFor(p), part = doc.items.find(i => i.id === id);
      if (!defs.has(part.def)) continue;
      const before = groups(doc, defs);
      if (op[0] === "r") A.transformPart(doc, part, defs.get(part.def), {angle:((part.angle || 0) + +op.slice(1)) % 360}, undefined, {defs});
      else P.mirrorItems(doc, defs, new Set([id]), op[1]);
      const after = groups(doc, defs);
      runs++;
      if ([...before].some(([pin, net]) => after.get(pin) !== net)) changed.push(name + " " + ref + " " + op);
    }
  }
  assert.ok(runs >= 70, "the sweep covers the example and the fixtures");
  assert.deepEqual(changed, expected, "turns and mirrors keep pin nets");
}

// 5. Mirror Y on a rotated part flips on screen; X then Y equals a half turn.
{
  const {p, sch} = blank(), defs = defsFor(p);
  const r = A.instantiate(p, R, [0, 0], 90); sch.items.push(r);
  const p1 = pinAt(r, R, 1);
  P.mirrorItems(sch, defs, [r.id], "y");
  near(pinAt(r, R, 1), [p1[0], -p1[1]], "Y mirrors the screen vertically");
  P.mirrorItems(sch, defs, [r.id], "x");
  assert.equal(!!r.mirror, false); assert.equal(r.angle, 270, "X after Y is a 180° turn");
  near(pinAt(r, R, 1), [-p1[0], -p1[1]], "half turn");
}

// 6. Graphics, power ports, ports, sheet symbols and bus entries mirror about the selection centre.
{
  const {p, sch} = blank(), defs = defsFor(p);
  const line = {id:A.id(), kind:"graphic", points:[[0, 0], [10, 0], [10, 5]]};
  const pw = S.make("power", [0, 10], {text:"VCC", style:"bar", direction:0});
  const port = S.make("port", [10, 10], {text:"IO", io:"input"});
  const be = S.make("busentry", [5, 5], {angle:0});
  sch.items.push(line, pw, port, be);
  P.mirrorItems(sch, defs, new Set([line.id, pw.id, port.id, be.id]), "x", [5, 0]);
  assert.deepEqual(line.points, [[10, 0], [0, 0], [0, 5]]);
  assert.equal(pw.x, 10); assert.equal(pw.direction, 2, "a right-pointing power port now points left");
  assert.equal(port.x, 0); assert.equal(port.angle, 180);
  const end = S.busEntryEnd(be);
  assert.equal(be.angle, 270); near(end, [5 - 2.54, 5 - 2.54], "bus entry end mirrored");
  const ss = S.make("sheetsymbol", [0, 0], {w:20, h:10, name:"U_A", sheet:"", entries:[{id:"e", name:"A", side:"left", offset:2.54, io:"input"}, {id:"t", name:"B", side:"top", offset:5, io:"input"}]});
  sch.items.push(ss);
  P.mirrorItems(sch, defs, [ss.id], "x", [0, 0]);
  assert.equal(ss.x, -20); assert.equal(ss.entries[0].side, "right"); assert.equal(ss.entries[1].offset, 15);
  A.validate(A.clone(p));
}

// 7. Floating objects and the part ghost mirror while placing.
{
  const {p, sch} = blank();
  const sctx = {project:() => p, doc:() => sch, edit:fn => fn(), info() {}, draw() {}, setTool:() => S.cancel(), choose() {}, selectDocument() {}};
  S.command("sch-port", sctx);
  assert.equal(P.mirrorFloating("x"), true); assert.equal(S.preview([0, 0]).angle, 180);
  S.command("sch-power", sctx); S.floating().opts.style = "bar"; S.floating().direction = 1;
  P.mirrorFloating("y"); assert.equal(S.preview([0, 0]).direction, 3, "Y flips an up power port down");
  S.cancel();
  P.beginPart(R);
  assert.equal(P.mirrorGhost("x", 90), 270); assert.equal(P.ghostPart(R, p).mirror, true);
  const part = P.decorate(A.instantiate(p, R, [0, 0], 270), R, p);
  assert.equal(part.mirror, true, "the placed part keeps the ghost's mirror");
}

// 8. KiCad export draws a mirrored symbol with its own embedded library entry.
{
  const {p, sch} = blank();
  const a = A.instantiate(p, R, [0, 0]); sch.items.push(a);
  const b = A.instantiate(p, R, [20, 0]); sch.items.push(b);
  P.mirrorItems(sch, defsFor(p), [b.id], "x");
  const out = WaffleKiCadSchematic.exportSheet(p, sch.id).content;
  const libs = new Set(out.match(/\(symbol "[^"\s]+_[0-9a-f]{8}"/g) || []);
  assert.equal(libs.size, 2, "plain and mirrored resistors get their own embedded symbols");
}

// 9. Multi-pin parts (4-pin and 6-pin) keep crossing wires separated without shorting on X/Y mirrors.
{
  const mkIc = (id, count) => {
    const pins = [];
    if (count === 4) {
      pins.push({number:"1", name:"P1", x:-5.08, y:-2.54}, {number:"2", name:"P2", x:-5.08, y:2.54},
        {number:"3", name:"P3", x:5.08, y:2.54}, {number:"4", name:"P4", x:5.08, y:-2.54});
    } else {
      pins.push({number:"1", name:"L1", x:-7.62, y:-5.08}, {number:"2", name:"L2", x:-7.62, y:0},
        {number:"3", name:"L3", x:-7.62, y:5.08}, {number:"4", name:"R1", x:7.62, y:-5.08},
        {number:"5", name:"R2", x:7.62, y:0}, {number:"6", name:"R3", x:7.62, y:5.08});
    }
    return {id, name:"IC" + count, prefix:"U", symbol:{pins, shapes:[]}};
  };
  for (const count of [4, 6]) for (const axis of ["x", "y"]) {
    const def = mkIc("ic-" + count, count);
    const p = A.project("Multi-pin", [def]), sch = p.documents[0], defs = defsFor(p);
    const u = A.instantiate(p, def, [20, 20]); sch.items.push(u);
    for (const q of A.pins(u, def, "schematic")) {
      const dx = q.at[0] < u.x ? -10.16 : 10.16;
      sch.items.push({id:A.id(), kind:"wire", points:[q.at.slice(), [q.at[0] + dx, q.at[1]]]});
    }
    const before = A.pinGroups(sch.items, defs);
    P.mirrorItems(sch, defs, [u.id], axis);
    assert.ok(A.sameGroups(before, A.pinGroups(sch.items, defs)),
      count + "-pin mirror " + axis + " keeps all pin nets isolated");
  }
}
// 10. Interactive multi-part package completion (ghostPart, decorate, sheet preference, collisions, templates).
{
  const dual = {
    id:"dual-opamp", name:"Dual OpAmp", prefix:"U", value:"LM358",
    symbol:{parts:2, pins:[
      {number:"1", name:"OUTA", x:5.08, y:0, part:1}, {number:"2", name:"INA-", x:-5.08, y:-2.54, part:1},
      {number:"7", name:"OUTB", x:5.08, y:0, part:2}, {number:"6", name:"INB-", x:-5.08, y:-2.54, part:2}
    ], shapes:[]}
  };
  const fp = {name:"FP", pads:[{number:"1", x:0, y:0, w:1, h:1, shape:"rect"}], shapes:[]};
  const quad = {
    id:"quad-gate", name:"Quad Gate", prefix:"U", value:"74HC00",
    symbol:{parts:4, pins:[{number:"1", name:"A", x:-5.08, y:0, part:1}, {number:"4", name:"B", x:-5.08, y:0, part:2},
      {number:"9", name:"C", x:-5.08, y:0, part:3}, {number:"12", name:"D", x:-5.08, y:0, part:4}], shapes:[]},
    footprint:fp
  };
  const otherU = {id:"mcu", name:"MCU", prefix:"U", value:"STM32", symbol:{pins:[{number:"1", name:"VDD", x:0, y:0}], shapes:[]}, footprint:fp};
  const {p, sch} = blank();
  p.library.push(dual, quad, otherU);
  P.setPrefs({autoIncrement:true, step:1});

  // 10a. Sequential clicks complete U1A -> U1B -> U2A, sharing link and value within each package.
  P.beginPart(dual);
  const g1 = P.ghostPart(dual, p, sch);
  assert.deepEqual([g1.ref, g1.unit, A.gateLabel({...g1, def:dual.id}, dual).ref], ["U1", 1, "U1A"]);
  const u1a = P.decorate(A.instantiate(p, dual, [10, 10]), dual, p, sch); sch.items.push(u1a);
  const g2 = P.ghostPart(dual, p, sch);
  assert.deepEqual([g2.ref, g2.unit, A.gateLabel({...g2, def:dual.id}, dual).ref], ["U1", 2, "U1B"]);
  const u1b = P.decorate(A.instantiate(p, dual, [30, 10]), dual, p, sch); sch.items.push(u1b);
  assert.equal(u1b.link, u1a.link, "completed gate shares package link");
  assert.equal(u1b.value, u1a.value, "completed gate keeps package comment");
  const g3 = P.ghostPart(dual, p, sch);
  assert.deepEqual([g3.ref, g3.unit, A.gateLabel({...g3, def:dual.id}, dual).ref], ["U2", 1, "U2A"], "full U1 is skipped");
  const u2a = P.decorate(A.instantiate(p, dual, [50, 10]), dual, p, sch); sch.items.push(u2a);
  assert.notEqual(u2a.link, u1a.link, "new package gets a new component link");

  // 10b. Single-part components still increment normally without setting unit.
  P.beginPart(R);
  const r1 = P.decorate(A.instantiate(p, R, [0, 30]), R, p, sch); sch.items.push(r1);
  const r2 = P.decorate(A.instantiate(p, R, [10, 30]), R, p, sch); sch.items.push(r2);
  assert.deepEqual([r1.ref, r1.unit, r2.ref, r2.unit], ["R1", undefined, "R2", undefined]);

  // 10c. Does NOT auto-join pre-existing incomplete packages on the same or other sheets;
  // skips incompatible / colliding / PCB-only refs and starts a fresh package for the current run.
  const {p:p2, sch:s2} = blank();
  const s3 = A.sheet("schematic", "Sheet2"), pcb = A.sheet("pcb", "Board");
  p2.documents.push(s3, pcb);
  p2.library.push(dual, quad, otherU);
  // U1 is another definition; U2 has a duplicate-unit collision; U3 is PCB-only;
  // U4 has units 1 and 3 on Sheet1; U5 has unit 1 on Sheet2.
  s2.items.push(
    {id:A.id(), kind:"part", def:otherU.id, ref:"U1", value:"STM32", link:"l-u1", x:0, y:0, angle:0, pinNets:{}},
    {id:A.id(), kind:"part", def:quad.id, ref:"U2", unit:1, value:"74HC00", link:"l-u2", x:10, y:0, angle:0, pinNets:{}},
    {id:A.id(), kind:"part", def:quad.id, ref:"U2", unit:1, value:"74HC00", link:"l-u2", x:20, y:0, angle:0, pinNets:{}},
    {id:A.id(), kind:"part", def:quad.id, ref:"U4", unit:1, value:"74HC00-custom", link:"l-u4", x:30, y:0, angle:0, pinNets:{}},
    {id:A.id(), kind:"part", def:quad.id, ref:"U4", unit:3, value:"74HC00-custom", link:"l-u4", x:40, y:0, angle:0, pinNets:{}}
  );
  s3.items.push({id:A.id(), kind:"part", def:quad.id, ref:"U5", unit:1, value:"74HC00-s2", link:"l-u5", x:0, y:0, angle:0, pinNets:{}});
  pcb.items.push(
    {id:A.id(), kind:"part", def:otherU.id, ref:"U3", value:"STM32", link:"l-u3", x:0, y:0, angle:0, pinNets:{}},
    {id:A.id(), kind:"part", def:quad.id, ref:"U4", value:"74HC00-custom", link:"l-u4", x:10, y:0, angle:0, pinNets:{}}
  );
  P.beginPart(quad);
  // New placement run starts a fresh package (U6A -> U6B -> U6C -> U6D -> U7A) without stealing U4 or U5.
  const q6a = P.decorate(A.instantiate(p2, quad, [50, 0]), quad, p2, s2); s2.items.push(q6a);
  const q6b = P.decorate(A.instantiate(p2, quad, [60, 0]), quad, p2, s2); s2.items.push(q6b);
  assert.deepEqual([q6a.ref, q6a.unit, q6b.ref, q6b.unit, q6b.link], ["U6", 1, "U6", 2, q6a.link]);
  // Explicitly naming a gate designator ("U5B" or "U4B") joins that existing package and copies link/value.
  P.beginPart(quad); P.setTemplate({ref:"U4B"});
  const q4b = P.decorate(A.instantiate(p2, quad, [70, 0]), quad, p2, s2); s2.items.push(q4b);
  assert.deepEqual([q4b.ref, q4b.unit, q4b.link, q4b.value], ["U4", 2, "l-u4", "74HC00-custom"]);
  const q4d = P.decorate(A.instantiate(p2, quad, [80, 0]), quad, p2, s2); s2.items.push(q4d);
  assert.deepEqual([q4d.ref, q4d.unit, q4d.link], ["U4", 4, "l-u4"]);
  // Explicitly naming U5B joins U5 on Sheet2, then continues U5C -> U5D -> U7A (skipping U6).
  P.beginPart(quad); P.setTemplate({ref:"U5B"});
  const q5b = P.decorate(A.instantiate(p2, quad, [90, 0]), quad, p2, s2); s2.items.push(q5b);
  assert.deepEqual([q5b.ref, q5b.unit, q5b.link, q5b.value], ["U5", 2, "l-u5", "74HC00-s2"]);

  // 10d. Typed template designators: numbered (U10, U20B) and prefix-only (IC, U).
  P.beginPart(dual); P.setTemplate({ref:"U10"});
  const t1 = P.decorate(A.instantiate(p2, dual, [0, 40]), dual, p2, s2); s2.items.push(t1);
  const t2 = P.decorate(A.instantiate(p2, dual, [20, 40]), dual, p2, s2); s2.items.push(t2);
  const t3 = P.decorate(A.instantiate(p2, dual, [40, 40]), dual, p2, s2); s2.items.push(t3);
  assert.deepEqual([[t1.ref, t1.unit], [t2.ref, t2.unit], [t3.ref, t3.unit]], [["U10", 1], ["U10", 2], ["U11", 1]]);
  P.beginPart(dual); P.setTemplate({ref:"U20B"});
  const e1 = P.decorate(A.instantiate(p2, dual, [0, 60]), dual, p2, s2); s2.items.push(e1);
  const e2 = P.decorate(A.instantiate(p2, dual, [20, 60]), dual, p2, s2); s2.items.push(e2);
  assert.deepEqual([[e1.ref, e1.unit], [e2.ref, e2.unit]], [["U20", 2], ["U20", 1]]);
  // Prefix-only template ("IC", "U") appends "1" rather than leaving a bare unnumbered prefix.
  P.beginPart(quad); P.setTemplate({ref:"IC"});
  const ic1a = P.decorate(A.instantiate(p2, quad, [0, 80]), quad, p2, s2); s2.items.push(ic1a);
  const ic1b = P.decorate(A.instantiate(p2, quad, [10, 80]), quad, p2, s2); s2.items.push(ic1b);
  assert.deepEqual([[ic1a.ref, ic1a.unit], [ic1b.ref, ic1b.unit]], [["IC1", 1], ["IC1", 2]]);
  P.beginPart(dual); P.setTemplate({ref:"U"});
  const uNew = P.decorate(A.instantiate(p2, dual, [20, 80]), dual, p2, s2); s2.items.push(uNew);
  assert.ok(/^U\d+$/.test(uNew.ref), "prefix-only 'U' is numbered: " + uNew.ref);

  // 10e. Auto-increment off leaves ref as U? and unit unset for later annotation,
  // and keeps an explicit template like "U10B" unchanged across placements.
  P.setPrefs({autoIncrement:false});
  P.beginPart(dual);
  const offG = P.ghostPart(dual, p2, s2);
  assert.equal(offG.ref, "U?"); assert.equal(offG.unit, undefined);
  const offP = P.decorate(A.instantiate(p2, dual, [60, 60]), dual, p2, s2);
  assert.equal(offP.ref, "U?"); assert.equal(offP.unit, undefined);
  P.beginPart(dual); P.setTemplate({ref:"U10B"});
  const k1 = P.decorate(A.instantiate(p2, dual, [70, 60]), dual, p2, s2);
  const gAfter = P.ghostPart(dual, p2, s2);
  const k2 = P.decorate(A.instantiate(p2, dual, [80, 60]), dual, p2, s2);
  assert.deepEqual([[k1.ref, k1.unit], [gAfter.ref, gAfter.unit], [k2.ref, k2.unit]], [["U10", 2], ["U10", 2], ["U10", 2]]);
  P.setPrefs({autoIncrement:true});
  A.validate(A.clone(p2));

  // 10f. Drop placement preserves nextRef numbering (even with auto-increment off) and
  // does not clobber an in-progress WaffleSchPlace template.
  const savedButter = globalThis.WaffleButter;
  const routes = {};
  globalThis.WaffleButter = {register(ns, map) { routes[ns] = map; }};
  try {
    require(require("../support/app-source-paths.cjs").appFile("design-drop-service.js"));
    const p4 = A.project("DropSvc", WaffleParts.catalogue), [sSvc] = p4.documents;
    p4.library.push(dual);
    P.beginPart(R); P.setTemplate({ref:"R99"});
    P.setPrefs({autoIncrement:false});
    const dRes = routes.drop["place-library"]({documentId:sSvc.id, definitionId:R.id, x:0, y:0}, {project:p4});
    assert.equal(dRes.ops[0].value.ref, "R1", "drop uses nextRef even with auto-increment off");
    assert.equal(P.ghostPart(R, p4, sSvc).ref, "R99", "drop preserves in-progress placement template");
    const dDual = routes.drop["place-library"]({documentId:sSvc.id, definitionId:dual.id, x:10, y:0}, {project:p4});
    sSvc.items.push(dDual.ops[0].value);
    const dDual2 = routes.drop["place-library"]({documentId:sSvc.id, definitionId:dual.id, x:20, y:0}, {project:p4});
    sSvc.items.push(dDual2.ops[0].value);
    assert.deepEqual([sSvc.items[0].ref, sSvc.items[0].unit, sSvc.items[1].ref, sSvc.items[1].unit], ["U1", 1, "U2", 1]);
    P.setPrefs({autoIncrement:true});
    A.validate(A.clone(p4));
  } finally {
    P.setPrefs({autoIncrement:true});
    if (savedButter === undefined) delete globalThis.WaffleButter; else globalThis.WaffleButter = savedButter;
  }
  // 10g. Out-of-range gate designators clamp cleanly instead of mangling into U20C1A/U20CA;
  // unitCount-only definitions gate pins properly; nextRef is case-insensitive and strips "?".
  {
    const {p:p5, sch:s5} = blank();
    const ucDual = {
      id:"uc-dual", name:"UC Dual", prefix:"U?", value:"LM358", unitCount:2,
      symbol:{pins:[
        {number:"1", name:"OUTA", x:5.08, y:0, part:1},
        {number:"7", name:"OUTB", x:5.08, y:0, part:2}
      ], shapes:[]}
    };
    p5.library.push(ucDual);
    s5.items.push({id:A.id(), kind:"part", def:R.id, ref:"r1", value:"10k", link:A.id(), x:0, y:0, angle:0, pinNets:{}});
    assert.equal(A.nextRef(p5, "R"), "R2", "nextRef skips lowercase r1 case-insensitively");
    assert.equal(A.nextRef(p5, "U?"), "U1", "nextRef strips '?' from prefix");
    const u1a = {id:A.id(), kind:"part", def:ucDual.id, ref:"U1", unit:1, value:"LM358", link:A.id(), x:10, y:10, angle:0, pinNets:{}};
    const u1b = {id:A.id(), kind:"part", def:ucDual.id, ref:"U1", unit:2, value:"LM358", link:u1a.link, x:30, y:10, angle:0, pinNets:{}};
    assert.deepEqual(A.pins(u1a, ucDual, "schematic").map(x => x.number), ["1"], "unitCount-only gate 1 exposes only part 1 pins");
    assert.deepEqual(A.pins(u1b, ucDual, "schematic").map(x => x.number), ["7"], "unitCount-only gate 2 exposes only part 2 pins");
    P.beginPart(ucDual); P.setTemplate({ref:"U20E"});
    const clamped = P.decorate(A.instantiate(p5, ucDual, [50, 10]), ucDual, p5, s5);
    assert.deepEqual([clamped.ref, clamped.unit], ["U20", 2], "out-of-range gate letter clamps to unitCount instead of mangling ref");
  }
}
console.log("PASS sch-place: auto-increment, repeat placement, mirror X/Y with connected wires");
