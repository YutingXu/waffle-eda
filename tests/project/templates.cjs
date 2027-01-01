"use strict";
// Template QA and schematic ergonomics: DRC/ERC clean templates, sheet prefs, rigid-flex & FPC bends,
// impedance profiles, start-page thumbnails, power-port glyphs, No ERC on unused pins, and sheet symbol sizing.
const assert = require("node:assert/strict"), {loadApp, clone, withGlobals, boardOf, sheetOf, defsOf} = require("../support/project-test.cjs");
loadApp("model", "connectivity", "parts", "library-panel", "footprint-wizard", "starter-library", "impedance", "stackup", "viastack",
  "polygon-pour", "rules", "rigid-flex", "flex-drc", "mask-openings", "fab-presets", "packages/fab-outputs/presets/jlcpcb",
  "fab-profiles", "messages", "erc", "sch-objects", "sch-place", "labs", "prefs", "templates");
const T = WaffleTemplates, R = WaffleRules, E = WaffleERC, S = WaffleStackup, RF = WaffleRigidFlex, SP = WaffleSchPlace, SO = WaffleSchObjects, A = Waffle;
const problems = p => E.run(p).messages.filter(m => m.class !== "Info");
require("../support/async-suite.cjs")(async () => {
  // 1. All templates DRC/ERC clean with and without starter library
  const ids = T.list().map(t => t.id), built = {};
  assert.deepEqual(ids, ["blank", "sheet-a4", "sheet-a3", "sheet-letter", "sheet-infinite", "2l-100x80-jlc", "4l-impedance", "shield", "rigid-flex", "fpc-2l"]);
  for (const id of ids) for (const starter of [false, true]) {
    const p = await T.build(id, {name: id, starter}); A.validate(clone(p)); const pcb = boardOf(p);
    assert.deepEqual(R.drc(pcb, defsOf(p), R.stored(pcb, p), {project: p}).violations.map(v => v.type + ": " + v.title), [], id);
    assert.deepEqual(problems(p).map(m => m.text), [], id); if (!starter) built[id] = p;
  }

  // 2. New-sheet preferences, rigid-flex, FPC, impedance profiles
  const tunedPrefs = {"schematic.grid": 2.54, "schematic.visibleGrid": 5.08, "schematic.visibleGridStyle": "dots", "schematic.electricalGrid": 2.032,
    "schematic.electricalGridOn": false, "schematic.hopOvers": true, "schematic.sheetSize": "A3", "schematic.orientation": "portrait", "schematic.titleBlock": "iso", "pcb.grid": .5};
  const tuned = await T.build("blank", {name: "G", prefs: tunedPrefs}), ts = sheetOf(tuned), tp = boardOf(tuned);
  const keys = ["grid", "visibleGrid", "visibleGridStyle", "electricalGrid", "electricalGridOn", "hopOvers", "sheet"], pick = d => keys.map(k => d[k]);
  assert.deepEqual([...pick(ts), tp.grid], [2.54, 5.08, "dots", 2.032, false, true, {size: "A3", orientation: "portrait", titleBlock: "iso"}, .5]);
  WafflePrefs.set(tunedPrefs); const added = WafflePrefs.sheetDefaults(A.sheet("schematic", "S")); WafflePrefs.reset(); assert.deepEqual(pick(ts), pick(added)); A.validate(clone(tuned));
  const rf = built["rigid-flex"].documents[1], bend = rf.stackup.bends[0], flex = S.substacks(S.stored(rf)).find(s => s.flex);
  const thick = flex.layers.reduce((t, l) => t + (l.thickness || 0), 0);
  const core = s => s.layers.slice(s.layers.findIndex(l => l.key === "Inner 1"), s.layers.findIndex(l => l.key === "Inner 2") + 1).map(l => [l.type, l.material, l.thickness]);
  assert.ok(bend.radius >= RF.minBendRadius(thick, flex.layers.filter(S.isCopper).length, false).radius && bend.radius >= 1.95);
  assert.deepEqual([RF.regions(rf).map(g => g.name).sort(), flex.layers.filter(S.isCopper).map(l => l.key), core(flex),
    [2, 3, 4, 6, 8].map(n => S.flexCopper(Array.from({length: n}, (_, i) => i + 1)))],
    [["Flex tail", "Left rigid", "Right rigid"], ["Inner 1", "Inner 2"], core(S.stored(rf)), [[1, 2], [1, 2], [2, 3], [3, 4], [4, 5]]]);
  const fpc = built["fpc-2l"].documents[1], fst = S.stored(fpc), ratio = R.stored(fpc, built["fpc-2l"]).list.find(r => r.type === "bendRadius").static2;
  assert.deepEqual([fst.main.flex, fpc.fabPreset.id, fst.bends.length, fst.layers[1].type, fst.layers.at(-2).type,
    WaffleFabPresets.plan(built["fpc-2l"], fpc, "jlcpcb-2l-fpc", {defs: defsOf(built["fpc-2l"])}).noop], [true, "jlcpcb-2l-fpc", 1, "Coverlay", "Coverlay", true]);
  assert.ok(fst.bends[0].radius >= ratio * fst.layers.reduce((t, l) => t + l.thickness, 0));
  for (const id of ["4l-impedance", "rigid-flex"]) {
    const pcb = built[id].documents[1], st = S.stored(pcb), minW = R.stored(pcb, built[id]).list.find(r => r.type === "width")?.min ?? .09, profs = S.impedanceProfiles(pcb);
    for (const sub of S.substacks(st)) assert.ok(profs.every(p => sub.layers.some(l => p.layers[l.key])));
    assert.ok(profs.some(p => p.type === "single" && p.target === 50) && profs.some(p => p.type === "diff" && p.target === 90));
    for (const p of profs) for (const key of Object.keys(p.layers)) for (const sub of S.substacks(st).filter(s => s.layers.some(l => l.key === key))) {
      const v = S.profileValues(pcb, p.id, key, null, sub.id);
      assert.ok(v && !v.error && v.solved && v.within && Math.abs(v.z - p.target) < p.target * .01 && v.width >= minW && (p.type !== "diff" || v.gap >= minW));
    }
  }

  // 3. Thumbnails, contributed template, power-port glyphs, No ERC, sheet symbol sizing
  loadApp("fab-presets-start"); const jlc = await T.build("jlcpcb-2l", {name: "J", prefs: tunedPrefs}); assert.deepEqual([...pick(sheetOf(jlc)), boardOf(jlc).grid], [...pick(ts), .5]);
  for (const t of T.list()) {
    const p = built[t.id] || await T.build(t.id), pcb = boardOf(p), st = pcb.stackup, defs = defsOf(p);
    const flexStacks = new Set([...(st?.main?.flex ? [{id: "main", flex: true}] : []), ...(st?.substacks || [])].filter(s => s.flex).map(s => s.id));
    const expected = pcb.outline.length ? {
      outline: pcb.outline, layers: st.layers.filter(S.isCopper).length, profiles: st.impedanceProfiles?.length || 0,
      regions: st.regions?.length || st.main?.flex ? RF.regions(pcb).map(g => ({points: g.points, flex: flexStacks.has(g.stack)})) : [], bends: (st.bends || []).map(b => [b.a, b.b]),
      parts: pcb.items.filter(i => i.kind === "part").map(i => A.bounds(A.itemPoints(i, defs.get(i.def), "pcb")).map(v => Math.round(v * 100) / 100))
    } : null;
    assert.deepEqual([t.thumbnail, await T.preview(t.id)], [expected, t.thumbnail], t.id);
  }
  let previewBuilds = 0; const outline = [[0, 0], [8, 0], [0, 6]]; const reg = T.register({id: "contributed", outline, build() { previewBuilds++; return A.project("Contributed"); }});
  assert.deepEqual([(await T.preview("contributed")).outline, previewBuilds], [outline, 0]); reg.dispose(); assert.equal(await T.preview("contributed"), null);
  for (const [n, s] of [["GND", "gnd"], ["gnd", "gnd"], ["VSS", "gnd"], ["DGND", "gnd"], ["PGND", "gnd"], ["AGND", "signal"], ["GNDA", "signal"],
    ["EARTH", "earth"], ["CHASSIS", "earth"], ["+3V3", "bar"], ["+5V", "bar"], ["+12V", "bar"], ["VCC", "bar"], ["VDD", "bar"], ["VBUS", "bar"],
    ["3V3", "bar"], ["VIN", "bar"], ["-5V", "arrow"], ["−12V", "arrow"], ["VEE", "arrow"], ["USB_DP", null], ["", null]])
    assert.equal(SO.powerStyleFor(n), s, n);
  SP.placed("power", {text: "GND", style: "circle", styleChosen: true}); assert.deepEqual(SP.power(), {text: "GND", style: "circle", styleChosen: true});
  SP.placed("power", {text: "+3V3", style: "bar"}); assert.deepEqual(SP.power(), {text: "+3V3", style: "bar"});
  const lib = [...WaffleParts.catalogue, ...WaffleStarterLibrary.defs()], p = A.project("MCU", lib), sch = p.documents[0], defs = defsOf(p);
  const place = (def, ref, x, y) => { const i = {id: A.id(), kind: "part", def, ref, value: "", link: "l-" + ref, x, y, angle: 0, pinNets: {}}; sch.items.push(i); return i; };
  const u1 = place("starter-mcu-qfp48", "U1", 101.6, 101.6), c1 = place("starter-c-0402", "C1", 40.64, 40.64);
  const vdd = A.pins(u1, defs.get(u1.def), "schematic").find(q => q.name === "VDD"), c1p1 = A.pins(c1, defs.get(c1.def), "schematic")[0];
  sch.items.push({id: A.id(), kind: "wire", points: [c1p1.at, [c1p1.at[0], 30.48], [vdd.at[0], 30.48], vdd.at]});
  assert.ok(problems(p).length >= 45 && SP.unusedPins(sch, defs, [c1.id]).length === 1);
  const onU1 = SP.noErcUnused(sch, defs, [u1.id]); assert.ok(onU1.length === 47 && !onU1.some(m => A.same([m.x, m.y], vdd.at)));
  assert.deepEqual([problems(p).map(m => m.text), SP.noErcUnused(sch, defs, [u1.id]).length, SP.noErcUnused(sch, defs).length, problems(p)], [["Unconnected pin C1-2"], 0, 1, []]);
  const q = A.project("Q", lib); q.documents[0].items.push({id: "r", kind: "part", def: "starter-r-0603", ref: "R1", value: "", x: 0, y: 0, angle: 0, pinNets: {}});
  withGlobals({WaffleERC: null}, () => assert.equal(SP.unusedPins(q.documents[0], defsOf(q)).length, 2));
  const msgs = [], edits = [], host = {doc: () => sch, defs: () => defs, selection: () => [], info: m => msgs.push(m), edit: fn => { edits.push(1); fn(); }};
  assert.deepEqual([SP.noErcCommand(host), edits.length], [0, 0]); assert.match(msgs.at(-1), /^No unused pins on Schematic/); const c2 = place("starter-c-0402", "C2", 60, 40);
  assert.deepEqual([SP.noErcCommand({...host, selection: () => [c2.id]}), edits.length], [2, 1]); assert.match(msgs.at(-1), /^Placed 2 No ERC markers on unused pins of C2\./);
  const ports = ["USB_DP", "USB_DN", "VBUS_SENSE", "I2C_SCL", "I2C_SDA", "INT"].map((name, i) => ({name, io: i === 5 ? "output" : "input"}));
  const sym = SO.make("sheetsymbol", [0, 0], {name: "U_USB", sheet: "x"}); assert.deepEqual([sym.w, sym.h], [20.32, 15.24]);
  sym.entries = SO.layoutEntries(ports); SO.fitSymbol(sym, {snug: true}); const rows = Math.max(...sym.entries.map(e => e.offset));
  assert.ok(sym.h >= rows + 2.54 && sym.h <= rows + 5.08 + 1e-9 && Math.abs(sym.w / 2.54 - Math.round(sym.w / 2.54)) < 1e-9 && Math.abs(sym.h / 2.54 - Math.round(sym.h / 2.54)) < 1e-9);
  const few = SO.make("sheetsymbol", [0, 0], {}); few.entries = SO.layoutEntries([{name: "A", io: "input"}]); SO.fitSymbol(few, {snug: true});
  const grown = SO.make("sheetsymbol", [0, 0], {w: 40, h: 40}); grown.entries = SO.layoutEntries(ports); SO.fitSymbol(grown);
  const empty = SO.make("sheetsymbol", [0, 0], {}); SO.fitSymbol(empty, {snug: true}); assert.ok(few.w < 20.32 && few.h < 15.24 && few.w >= 10.16 && few.h >= 7.62);
  assert.deepEqual([[grown.w, grown.h], [empty.w, empty.h]], [[40, 40], [20.32, 15.24]]); console.log("SHIM-OK templates");
});
