// Real Altium Designer project fixture: imports a binary SchDoc + PcbDoc + PrjPcb from an
// open-source design and compares an import report with a snapshot. The report records what
// was imported (parts, pins, nets, wires, labels, tracks, vias, pours, pads, outline) and what
// was not (the importer's notes: omitted records, approximations), so a regression in either
// direction shows up as a diff.
//
// Fixture: tests/fixtures/altium/pidp11-io-expander/ (PiDP-11 I/O Expander by Steven Stallion,
// https://github.com/sstallion/PCB-PiDP11IOExpander at d97b8164, BSD-2-Clause; see its NOTICE
// and LICENSE). The files are unmodified.
//
// Run: scripts/test-jsc.sh import-altium-real   (or node tests/formats/import-altium-real.cjs)
//      add --print to print the current report (to refresh the snapshot after a deliberate change).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "polygon-pour", "import-link", "source-file", "sch-import",
  "altium-rules", "pcb-pours", "pcb-import", "io", "connectivity", "rules", "drc", "pcb-edit"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, DIR = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
const FILES = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"];
const bytes = name => new Uint8Array(fs.readFileSync(path.join(DIR, name)));

// ---------------------------------------------------------------- import (as File › Import › Altium)
const read = FILES.map(name => ({name, r: WaffleIO.read(name, bytes(name))}));
const manifest = read.find(x => x.r.manifest)?.r.manifest;
const p = A.project("PiDP-11 I/O Expander"); p.documents = []; p.library = []; p.importNotes = [];
for (const {r} of read) { p.documents.push(...(r.documents || [])); p.library.push(...(r.library || [])); p.importNotes.push(...(r.notes || [])); }
if (globalThis.WaffleImportLink) WaffleImportLink.reconcile(p, p.documents);
A.validate(p);
const defs = new Map(p.library.map(d => [d.id, d]));
const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
assert.ok(sch && pcb, "the project has one schematic and one board");
assert.equal(pcb.sourceRuleChecks.kinds.length,pcb.sourceRules.length);
assert.ok(pcb.sourceRuleChecks.batch.includes(2)&&!pcb.sourceRuleChecks.batch.includes(11));
assert.ok(pcb.sourceRuleChecks.online.includes(11));
assert.equal(pcb.ruleCheckSelection,undefined,"reading a source board retains its check selection for adoption");
// Component parameters keep Altium's names as written, so Properties, the BOM and an export back
// to Altium show "Manufacturer Part Number", not "MANUFACTURER PART NUMBER".
{
  const u2 = sch.items.find(i => i.kind === "part" && i.ref === "U2"), params = defs.get(u2.def).parameters;
  assert.equal(params["Manufacturer Part Number"], "MCP23016-I/SO");
  assert.equal(params["Supplier Part Number 1"], "MCP23016-I/SO-ND");
  assert.equal(params["Case Code"], "SOIC-28");
  assert.ok(!Object.keys(params).some(k => k !== "" && k === k.toUpperCase() && /[A-Z]{2}/.test(k) && k.includes(" ")), "no name is upper-cased on import");
  const r4 = sch.items.find(i => i.kind === "part" && i.ref === "R4");
  assert.equal(r4.value, defs.get(r4.def).parameters.Value, "=Value still resolves through the renamed key");
}

// ---------------------------------------------------------------- report
const count = (d, k) => d.items.filter(i => i.kind === k).length;
const kinds = d => Object.fromEntries(Object.entries(d.items.reduce((m, i) => (m[i.kind] = (m[i.kind] || 0) + 1, m), {})).sort());
function schematicReport(d) {
  const cn = A.connectivity(d, defs);
  let pins = 0, pinsOnNets = 0;
  for (const i of d.items) if (i.kind === "part") for (const pin of A.pins(i, defs.get(i.def), "schematic")) { pins++; if (cn.byPin.has(i.id + "/" + pin.number)) pinsOnNets++; }
  return {name: d.name, kinds: kinds(d), parts: count(d, "part"), pins, pinsOnNets, nets: cn.nets.length, namedNets: cn.nets.filter(n => !/^Net(-|[A-Z]+\d+_)/.test(n.name)).length, // not automatic names (Net-U1-7, Altium NetC1_2)
    conflicts: cn.nets.filter(n => n.conflict).length, sha256: d.sourceSha256 || null};
}
function boardReport(d) {
  let pads = 0; const padNets = new Set();
  for (const i of d.items) if (i.kind === "part") { pads += defs.get(i.def)?.footprint?.pads?.length || 0; for (const v of Object.values(i.pinNets || {})) if (v) padNets.add(v); }
  const nets = new Set([...d.items.map(i => i.net).filter(Boolean), ...padNets]);
  return {name: d.name, kinds: kinds(d), parts: count(d, "part"), bottomParts: d.items.filter(i => i.kind === "part" && i.side === "bottom" || i.layer === "Bottom" && i.kind === "part").length,
    pads, nets: nets.size, tracks: count(d, "track"), arcs: d.items.filter(i => A.pathArc(i)).length + d.items.filter(i => i.kind === "part").reduce((n, i) => n + defs.get(i.def).footprint.shapes.filter(s => A.pathArc(s)).length, 0), vias: count(d, "via"), pours: count(d, "polygon"), storedPours: (d.pcbDrawing?.pours || []).length,
    outlineVertices: Array.isArray(d.outline) ? d.outline.length : 0, layers: [...new Set(d.items.map(i => i.layer).filter(Boolean))].sort(), layerNames: d.layerNames || null,
    sourceRules: (d.sourceRules || []).length, sha256: d.sourceSha256 || null};
}
// Notes say what was not imported or was approximated. Numbers inside them are kept, so a change
// in how much is dropped shows up too.
const notes = [...new Set(p.importNotes)].sort();
// Connectivity with the imported pours (their stored fill, linked on first inspection) and without them.
function unrouted(d) {
  const c = WaffleConnectivity.inspect(d, defs);
  return {airwires: c.airwires.length, shorts: c.shorts.length, nets: c.nets.filter(n => n.missing).map(n => n.name + ":" + n.missing).sort()};
}
const bare = A.clone(pcb); delete bare.pcbDrawing; delete bare.sourcePourSignature; bare.items = bare.items.filter(i => i.kind !== "polygon");
assert.ok(WafflePolygonPour.adopt(pcb,defs,{project:p},false));
const connectivity = {withoutPours: unrouted(bare).airwires, state: WafflePolygonPour.state(pcb, defs), ...unrouted(pcb),
  links: pcb.pcbDrawing.pours.map(r => r.links.length)};
const report = {
  manifest: manifest ? manifest.paths.slice().sort() : null,
  library: p.library.length,
  schematic: schematicReport(sch),
  board: boardReport(pcb),
  connectivity,
  warnings: notes.length,
  notes,
};
if (process.argv.includes("--print")) { console.log(JSON.stringify(report, null, 2)); }

// ---------------------------------------------------------------- snapshot
const SNAPSHOT = {
  "manifest": ["PiDP11IOExpander.PcbDoc", "PiDP11IOExpander.SchDoc"],
  "library": 38,
  "schematic": {
    "name": "PiDP11IOExpander",
    "kinds": {"graphic":3, "junction":16, "label":3, "netlabel":74, "noerc":1, "part":23, "textframe":1, "wire":69},
    "parts": 23,
    "pins": 96,
    "pinsOnNets": 95,
    "nets": 30,
    "namedNets": 28,
    "conflicts": 0,
    "sha256": "8555c4ece52cebd911b6152bd211d4e8b7dc59f003fc5a031e1c7d525ff4325d"
  },
  "board": {
    "name": "PiDP11IOExpander",
    "kinds": {"graphic":24, "label":19, "pad":4, "part":23, "polygon":2, "track":194, "via":59},
    "parts": 23,
    "bottomParts": 0,
    "pads": 96,
    "nets": 30,
    "tracks": 194,
    "arcs": 3,
    "vias": 59,
    "pours": 2,
    "storedPours": 5,
    "outlineVertices": 5,
    "layers": ["Bottom", "Bottom silk", "Mechanical", "Multi", "Silk", "Top"],
    "layerNames": {"Mechanical":"Board Shape", "Mechanical 2":"Top Assembly", "Mechanical 4":"Top Courtyard"},
    "sourceRules": 41,
    "sha256": "1ff7234670ec5e20092d23ecf0cd5e7380e842ef7efff2b5cb992f53f84c9c69"
  },
  "connectivity": {
    "withoutPours": 48,
    "state": "source",
    "airwires": 2,
    "shorts": 0,
    "nets": ["GP0.3:1", "VCC_3V3:1"],
    "links": [2, 3, 32, 1, 46]
  },
  "warnings": 31,
  "notes": [
    "19 free region(s) imported as filled shapes (Bottom 1, Silk 18).",
    "2 polygon pours imported as editable Waffle pours (outline, net, pour order, island removal). Clearance and connect style come from the design rules.",
    "2 pours set Altium's Remove Necks option; a repour removes the necks narrower than its width.",
    "24 paired region record(s) reconciled with their shape-based contours.",
    "5 stored polygon fill region(s) kept as the pours' current copper. They count for connectivity until a repour regenerates them.",
    "Components with Altium library links (source libraries, library reference, descriptions), which Waffle does not keep (23).",
    "Components with an Altium designator or comment autoposition, which Waffle does not keep (23).",
    "Imported 3D bodies (0 extruded, 23 STEP references).",
    "Kept 1 net class (signals and tags).",
    "Locks on primitives inside components not kept (13).",
    "Mechanical layer kinds are not kept: Mechanical 1 BoardShape, Mechanical 2 AssemblyTop, Mechanical 3 AssemblyBottom, Mechanical 4 CourtyardTop, Mechanical 5 CourtyardBottom, Mechanical 6 3DBodyTop, Mechanical 7 3DBodyBottom.",
    "Mechanical layer pairs are not kept: Mechanical 4 and Mechanical 5, Mechanical 2 and Mechanical 3, Mechanical 6 and Mechanical 7. Flipping a part in Waffle leaves its mechanical shapes on their layer.",
    "Names of layers that hold only 3D bodies are not kept: Mechanical 6 Top 3D Body.",
    "Omitted 2 × template images, 1 × template text frames, 2 × embedded images.",
    "Omitted advanced placer options6 (1).",
    "Omitted boardregions (1).",
    "Omitted constraintmanager (1).",
    "Omitted embeddedfonts6 (1).",
    "Omitted fileversioninfo (1).",
    "Omitted layerkindmapping (1).",
    "Omitted pin swap options6 (1).",
    "Omitted unionnames (1).",
    "Omitted uniqueidprimitiveinformation (100).",
    "Omitted waivedviolations (15).",
    "Omitted widestrings6 (65).",
    "PCB import includes 3D bodies. Layer-specific pad stacks, pours and manufacturing settings require review in the source design.",
    "Pin descriptions are not kept (36 pins).",
    "Pours set to pour over same-net polygons only (Altium's pour-over style 2), which Waffle does not keep (2).",
    "Pours with Altium's Optimal Void Rotation setting, which Waffle does not keep (2).",
    "Read 4 component classes. 4 of them follow component placement in Altium; Waffle keeps their members from the import.",
    "The layer stack comes from the board's layer table. Altium's Layer Stack Manager data is not imported: surface finish, copper orientation and the material and impedance properties it stores."
  ]
};
assert.deepEqual(report, SNAPSHOT);

// ---------------------------------------------------------------- cross-checks independent of the snapshot
// The source hashes match the NOTICE (the fixture is unmodified and binary OLE).
assert.equal(sch.sourceSha256, "8555c4ece52cebd911b6152bd211d4e8b7dc59f003fc5a031e1c7d525ff4325d");
assert.equal(pcb.sourceSha256, "1ff7234670ec5e20092d23ecf0cd5e7380e842ef7efff2b5cb992f53f84c9c69");
const stacked = pcb.items.flatMap(i => i.kind === "part" ? defs.get(i.def).footprint.pads : [i]).filter(p => p.stackMode === "tmb");
assert.equal(stacked.length, 32, "all Top/Middle/Bottom pad stacks remain editable");
for (const pad of stacked) {
  assert.deepEqual(pad.padStack.Top, pad.padStack.Mid);
  assert.deepEqual(pad.padStack.Top, pad.padStack.Bottom);
}
// Lock state, against the file's own bytes. The independent reader (tests/e2e/altium-oracle.cjs) shares
// no code with the importer: a component and a polygon carry LOCKED in their text record; every binary
// primitive has a flags byte after its layer byte, whose bit 2 is set while the primitive is unlocked.
{
  const oracle = require("../e2e/altium-oracle.cjs"), streams = oracle.compoundFile(bytes("PiDP11IOExpander.PcbDoc"));
  const NONE = 0xffff, expected = new Map(), tally = {}, inComponents = {locked: 0, unlocked: 0};
  const count = (stream, locked) => { const t = tally[stream] ||= {locked: 0, unlocked: 0}; t[locked ? "locked" : "unlocked"]++; };
  for (const stream of ["components6", "polygons6"]) oracle.textRecords(streams.get(stream + "/data")).forEach((r, i) => {
    assert.match(r.LOCKED, /^(TRUE|FALSE)$/, stream + "#" + i + " states its lock");
    expected.set(stream + "/data#" + i, r.LOCKED === "TRUE"); count(stream, r.LOCKED === "TRUE");
  });
  // Blocks per record, and which block is the fixed header (a pad's name and three more come first).
  for (const [stream, type, blocks, header] of [["arcs6", 1, 1, 0], ["pads6", 2, 6, 4], ["vias6", 3, 1, 0], ["tracks6", 4, 1, 0], ["texts6", 5, 2, 0], ["regions6", 11, 1, 0]]) {
    oracle.binaryRecords(streams.get(stream + "/data"), t => t === type ? blocks : 0).forEach((r, i) => {
      const b = r.blocks[header], word = k => b[k] | b[k + 1] << 8, locked = (b[1] & 4) === 0;
      if (word(7) !== NONE) inComponents[locked ? "locked" : "unlocked"]++;       // in a footprint: not a board object
      else if (word(5) === NONE) { expected.set(stream + "/data#" + i, locked); count(stream, locked); }   // not a pour's stored fill
    });
  }
  // The fixture has both states for vias, tracks and regions, so neither "all locked" nor "none" passes.
  assert.deepEqual(tally, {components6: {locked: 23, unlocked: 0}, polygons6: {locked: 2, unlocked: 0}, pads6: {locked: 4, unlocked: 0},
    vias6: {locked: 36, unlocked: 23}, tracks6: {locked: 5, unlocked: 194}, texts6: {locked: 19, unlocked: 0}, regions6: {locked: 18, unlocked: 1}});
  assert.deepEqual(inComponents, {locked: 13, unlocked: 354});
  const imported = {}, seen = new Set();
  for (const i of pcb.items) {
    assert.ok(expected.has(i.sourceRecord), i.kind + " " + i.sourceRecord + " is a free source object");
    assert.equal(i.locked === true, expected.get(i.sourceRecord), i.sourceRecord + " keeps its lock");
    assert.ok(i.locked === true || !Object.hasOwn(i, "locked"), "an unlocked object has no lock field");
    seen.add(i.sourceRecord);
    const t = imported[i.sourceRecord.split("/")[0]] ||= {locked: 0, unlocked: 0}; t[i.locked ? "locked" : "unlocked"]++;
  }
  assert.equal(seen.size, expected.size, "every free source object was imported once");
  assert.deepEqual(imported, tally, "locked and unlocked objects of each source kind");
  // The editor's own test for a lock (move, delete and the Properties switch all ask it).
  const ids = pcb.items.map(i => i.id), locked = pcb.items.filter(Waffle.locks.is);
  assert.equal(locked.length, 107);
  assert.deepEqual(new Set(locked.map(i => i.sourceRecord)), new Set([...expected].filter(([, value]) => value).map(([key]) => key)));
  assert.equal(WaffleBoardEdit.lockPlan(pcb, ids, true).ids.length, 218, "Lock would change only the unlocked objects");
  // The board is stamped as imported with its locks, so the Altium copy can tell an unlock from an earlier
  // import (source-copy.js). Read as an earlier import was, it has neither the locks nor the stamp.
  assert.equal(pcb.sourceLockVersion, 1);
  const earlier = WafflePCB.read("PiDP11IOExpander.PcbDoc", WaffleIO.streams(bytes("PiDP11IOExpander.PcbDoc")), null, {locks: false}).documents[0];
  assert.ok(!Object.hasOwn(earlier, "sourceLockVersion") && earlier.items.length === pcb.items.length && earlier.items.every(i => !Object.hasOwn(i, "locked")));
  // Union membership the same way: the 18 silkscreen regions of Altium's union 8 (UnionNames "Unions") share one unionId, the
  // editor's union (board-edit.js), and the board is stamped. Read as an earlier import was, there is neither.
  const unions = new Map();
  for (const i of pcb.items) if (i.unionId) unions.set(i.unionId, [...(unions.get(i.unionId) || []), i]);
  assert.equal(pcb.sourceUnionVersion, 1);
  assert.deepEqual([...unions.values()].map(m => [m.length, new Set(m.map(i => i.kind + " " + i.layer + " " + i.sourceRecord.split("#")[0]))].map(x => x instanceof Set ? [...x] : x)),
    [[18, ["graphic Silk regions6/data"]]]);
  assert.equal(WaffleBoardEdit.mates(pcb, unions.values().next().value[0]).length, 18, "clicking one member selects the whole union");
  const before = WafflePCB.read("PiDP11IOExpander.PcbDoc", WaffleIO.streams(bytes("PiDP11IOExpander.PcbDoc")), null, {unions: false}).documents[0];
  assert.ok(!Object.hasOwn(before, "sourceUnionVersion") && before.items.every(i => !Object.hasOwn(i, "unionId")));
  assert.deepEqual(before.items.map(i => i.sourceRecord), pcb.items.map(i => i.sourceRecord));
  // A footprint and a part's designator and comment strings have no lock of their own: counted in the notes.
  assert.ok(p.library.every(d => !(d.footprint?.pads || []).concat(d.footprint?.shapes || []).some(o => Object.hasOwn(o, "locked"))));
  assert.ok(notes.includes("Locks on primitives inside components not kept (" + inComponents.locked + ")."));
}
// The schematic Note record keeps its authored paragraphs as an editable frame.
const importedNote = sch.items.find(i => i.kind === "textframe" && i.note === true);
assert.equal(importedNote?.text, ["Single board operation is assumed by default.",
  "Multiple boards may be connected in series via J2, however one or more address jumpers (A0, A1, A2) must be fitted to avoid I²C bus conflicts.",
  "R2 and R3 may also be fitted to assist the 1.8K pull-up resistors provided by  the Raspberry Pi."].join("\n\n"));
// Every board part has a schematic part with the same designator (the ECO link a real project needs).
const schRefs = new Set(sch.items.filter(i => i.kind === "part").map(i => i.ref));
const unmatched = pcb.items.filter(i => i.kind === "part" && !schRefs.has(i.ref)).map(i => i.ref);
assert.ok(unmatched.length <= 2, "board parts without a schematic part: " + unmatched.join(", "));
// The imported pours are real polygon pours: outline, net GND, Altium pour order and island threshold.
const pours = pcb.items.filter(i => i.kind === "polygon").sort((a, b) => a.pourIndex - b.pourIndex);
assert.deepEqual(pours.map(q => [q.name, q.layer, q.net, q.pourIndex, q.pourOverSameNet, q.removeDeadCopper]),
  [["GND_TOP", "Top", "GND", 0, false, true], ["GND_BOTTOM", "Bottom", "GND", 1, false, true]]);
assert.ok(pours.every(q => WafflePolygonPour.validate(q) && Math.abs(q.islandAreaThreshold - 1.6129) < 1e-4 && Math.abs(q.minPrimLength - .0762) < 1e-9));
assert.deepEqual(WafflePolygonPour.stale(pcb, defs), [], "the stored fill is current for the imported board");
// The two connections left are stub tracks lying wholly inside a pad's drill hole: drilled away, so
// Waffle's connectivity (unlike Altium's) does not count them as touching the pad.
for (const a of WaffleConnectivity.inspect(pcb, defs).airwires) {
  const ends = [[a.fromId, a.fromLabel], [a.toId, a.toLabel]], pad = ends.find(([id]) => pcb.items.find(i => i.id === id)?.kind === "part");
  const t = pcb.items.find(i => i.id === ends.find(e => e !== pad)[0]), part = pcb.items.find(i => i.id === pad[0]), ref = pad[1].split(".");
  const land = defs.get(part.def).footprint.pads.find(q => q.number === ref[1]), c = A.world([land.x, land.y], part);
  assert.ok(t.kind === "track" && t.points.every(q => Math.hypot(q[0] - c[0], q[1] - c[1]) + t.width / 2 < land.drill / 2), a.net + ": stub inside the drill of " + pad[1]);
}
// A repour regenerates the fill with Waffle's engine and keeps the same connectivity.
const repoured = A.clone(pcb), result = WafflePolygonPour.apply(repoured, defs);
assert.ok(result.regions.length > 0 && repoured.pcbDrawing.pours.every(r => r.polygon != null));
assert.equal(WaffleConnectivity.inspect(repoured, defs).airwires.length, 2);
// ... and the same copper: repoured under the board's own rules, each pour matches the fill Altium
// stored, but for tessellation slivers (tests/formats/pour-oracle.cjs explains the measures).
{
  const oracle = require("../support/pour-oracle.cjs"), loaded = oracle.load(FILES.map(name => ({name, bytes: bytes(name)}))), fresh = oracle.repour(loaded);
  let compared = 0;
  for (const polygon of loaded.board.items.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved)) {
    const r = oracle.compare(loaded.stored, fresh, {tol: oracle.settings(polygon).arcApproximation + .002, board: loaded.board.outline, polygon});
    if (r.skipped) continue;   // no stored fill to compare with
    compared++;
    const wide = r.islands.reduce((s, i) => s + i.area, 0);
    assert.ok(Math.abs(r.poured - r.stored) / r.stored < .005 && r.slivers / r.stored < .006 && wide < .4 && r.maxDeviation < .25,
      r.pour + ": repoured copper differs from Altium's (" + JSON.stringify({stored: r.stored, poured: r.poured, slivers: r.slivers, wide, deviation: r.maxDeviation}) + ")");
  }
  assert.ok(compared > 0, "some pour has stored fill to compare with");
}
console.log("PASS real Altium project (PiDP-11 I/O Expander): " + report.schematic.parts + " schematic parts, " + report.board.parts + " board parts, " +
  report.board.nets + " nets, " + report.board.tracks + " tracks, " + report.board.vias + " vias, " + report.board.pours + " editable pours (" + report.board.storedPours + " stored fill regions), unrouted " + report.connectivity.withoutPours + " -> " + report.connectivity.airwires + ", " + report.warnings + " notes");
