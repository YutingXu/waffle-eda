"use strict";
// Output job sets (app/shell/project-io-staging/output-jobs.js): format and validation, presets with
// board-house layouts, the headless runner, manifest checksums, DRC/ERC
// thresholds, ZIP packaging, path safety.
require("../support/utc.cjs");   // job folders carry the local date of a fixed instant
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape",
  "rigid-flex", "zip", "variants", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom", "step-export", "kicad-export", "sch-objects", "hierarchy", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const J = WaffleOutputJobs, Z = WaffleZip, date = new Date(Date.UTC(2026, 10, 18, 12, 0, 0));
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const project = () => WaffleParts.example();
// The sample passes DRC (tests/checks/sample-drc.cjs). flawed() puts U1's pin-1 dot back over pad 1's mask opening,
// giving exactly one Silk To Solder Mask violation for the gate tests below.
const flawed = () => { const p = project(); p.library.find(d => d.footprint?.name === "SOT-23-5").footprint.shapes.find(s => s.kind === "circle").x = -0.44; return p; };
// ZIP central directory reader: [{name, data}] (stored or not, data only when stored).
function unzip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), end = bytes.length - 22, out = [];
  assert.equal(v.getUint32(end, true), 0x06054b50);
  let cd = v.getUint32(end + 16, true);
  for (let i = 0; i < v.getUint16(end + 10, true); i++) {
    const method = v.getUint16(cd + 10, true), size = v.getUint32(cd + 20, true), n = v.getUint16(cd + 28, true), local = v.getUint32(cd + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(cd + 46, cd + 46 + n)), start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    out.push({name, data: method === 0 ? bytes.subarray(start, start + size) : null});
    cd += 46 + n + v.getUint16(cd + 30, true) + v.getUint16(cd + 32, true);
  }
  return out;
}

// ---- SHA-256 (FIPS 180-4 vectors) ------------------------------------------
assert.equal(J.sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
assert.equal(J.sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
assert.equal(J.sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
assert.equal(J.sha256("a".repeat(1000)), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
assert.equal(J.sha256("é"), J.sha256(new Uint8Array([0xc3, 0xa9])), "strings hash as UTF-8");
const padded = Uint8Array.of(0xff, 0x61, 0x62, 0x63, 0xff);
assert.equal(J.sha256(new DataView(padded.buffer, 1, 3)), J.sha256("abc"), "only visible view bytes are hashed");
const portion = padded.subarray(1, 4);
portion.subarray = () => { throw Error("A byte view need not supply a working subarray method"); };
assert.equal(J.sha256(portion), J.sha256("abc"));
assert.equal(J.sha256(new Uint16Array(padded.buffer, 2, 1)), J.sha256("bc"), "multibyte views hash physical bytes");
assert.equal(J.sha256(padded.buffer), J.sha256("[object ArrayBuffer]"));
assert.equal(J.sha256(null), J.sha256(""));
assert.equal(J.sha256(123), J.sha256("123"));
assert.equal(J.sha256("\ud800"), J.sha256("\ufffd"), "text follows the output encoder's replacement policy");

// ---- Format, validation, storage ----------------------------------------------
// Resolving or saving a job must never turn a long target ID into another valid ID.
{
  const p = project(), first = p.documents.find(d => d.kind === "pcb");
  first.id = "a".repeat(200);
  const second = {...first, id: first.id + "b", name: "Second"};
  const panel = {kind: "panel", id: "p".repeat(200), name: "First panel", panel: {board:first.id}};
  const next = {...panel, id: panel.id + "q", name: "Next panel", panel: {board:second.id}};
  p.documents.push(second, panel, next);
  const job = {name: "Long IDs", outputs: [{kind: "readme"}]};
  for (const key of ["board", "panel"]) {
    const raw = {...job, [key]: key === "board" ? second.id : next.id};
    assert.equal(J.selection(p, raw).board, second);
    J.save(p, raw);
    assert.equal(J.run(p, job.name, {date}).report.board_id, second.id);
    for (const bad of ["", "  ", false, 0, null, {}]) {
      const invalid = {...job, [key]: bad};
      assert.throws(() => J.selection(p, invalid), /non-empty/);
      assert.throws(() => J.resolve(p, invalid), /non-empty/);
    }
  }
  const variant = "v".repeat(81);
  assert.deepEqual(J.resolve(p, {...job, variants:[variant]}).variants, [variant]);
}
assert.throws(() => J.normalise(null), /must be an object/);
assert.throws(() => J.normalise({name: "", outputs: []}), /needs a name/);
assert.throws(() => J.normalise({name: "x".repeat(81), outputs: []}), /needs a name/);
assert.throws(() => J.normalise({name: "A"}), /outputs must be a list/);
assert.throws(() => J.normalise({name: "A", outputs: [{kind: "Gerber!"}]}), /needs a kind/);
assert.throws(() => J.normalise({name: "A", outputs: Array.from({length: 65}, () => ({kind: "readme"}))}), /at most 64/);
{
  const n = J.normalise({name: "  Mine ", junk: 1, zip: "yes", outputs: [{kind: "gerber", id: "same", options: {units: "in", f: () => 1, deep: {a: {b: {c: {d: 1}}}}, n: NaN}}, {kind: "bom", id: "same", enabled: false, label: "BOM"}]});
  assert.equal(n.name, "Mine"); assert.equal(n.zip, false); assert.equal(n.folder, "{project}-{rev}-{date}");
  assert.equal(n.junk, 1, "a field this build doesn't know is kept (a newer Waffle may have written it; docs/format-versioning.md)");
  assert.equal(n.outputs[0].options.units, "in"); assert.ok(!("f" in n.outputs[0].options)); assert.equal(n.outputs[0].options.n, null);
  assert.deepEqual(n.outputs[0].options.deep, {a: {}}, "options are cut at depth three");
  assert.notEqual(n.outputs[0].id, n.outputs[1].id, "output ids are unique");
  assert.equal(n.outputs[1].enabled, false); assert.equal(n.outputs[1].label, "BOM");
  assert.deepEqual(J.normalise(JSON.parse(JSON.stringify(n))), n, "normalise is idempotent");
  const placed = bottomConvention => J.normalise({name: "P", outputs: [{kind: "pnp", options: {bottomConvention}}]}).outputs[0].options.bottomConvention;
  assert.deepEqual(["bottom-view-x", "top-view"].map(placed), ["bottom-view-mirror", "top-view"], "the second name of a convention becomes the first");
  const p = project();
  J.save(p, n); J.save(p, {...n, outputs: []});
  assert.equal(J.list(p).length, 1, "saving a set with the same name replaces it");
  assert.equal(J.find(p, "MINE").outputs.length, 0, "names match without case");
  assert.equal(J.remove(p, "mine"), true); assert.ok(!("outputJobs" in p), "the key goes away with the last set");
  assert.ok(Waffle.validate(JSON.parse(JSON.stringify({...p, outputJobs: [n]}))), "a project with job sets stays valid");
}

// ---- Templates and path safety ------------------------------------------------
assert.equal(J.expand("{project}-{rev}-{date}/{nope}", {project: "A/B:C", rev: "2", date: "2026-11-18"}), "A-B-C-2-2026-11-18/{nope}");
assert.equal(J.joinPath("../x", "./y/..", "a\\b", "", "c.txt"), "x/y/a/b/c.txt");

// ---- Presets --------------------------------------------------------------------
const presets = J.presets();
assert.deepEqual(presets.map(p => p.name), ["JLCPCB order", "PCBWay order", "Generic fab + assembly", "Release (placeholders resolved)", "Documentation only", "Everything", "ODB++ fabrication"]);
// v1 preset names stay runnable (MCP run_output_job, scripts) but are no longer listed.
assert.deepEqual(J.presets({legacy: true}).slice(7).map(p => p.name), ["Full release", "Review pack"]);
assert.equal(J.resolve(project(), "Full release").zip, true);
for (const s of presets) assert.deepEqual(J.normalise(s).outputs.map(o => o.kind), s.outputs.map(o => o.kind));
assert.equal(WaffleFabProfiles.outputLayout("jlcpcb-2l").vendor, "JLCPCB");
assert.equal(WaffleFabProfiles.outputLayout("PCBWay").pnp.style, "altium");
// The listed vendor orders write Gerbers the way the vendor's fab preset says (JLCPCB: no X2 attributes).
for (const [name, vendor] of [["JLCPCB order", "JLCPCB"], ["PCBWay order", "PCBWay"]]) {
  const gerber = presets.find(p => p.name === name).outputs.find(o => o.kind === "gerber");
  assert.equal(gerber.options.x2, WaffleFabProfiles.outputLayout(vendor).x2, name + " uses the vendor's X2 choice");
}
assert.equal(WaffleFabProfiles.outputLayout("oshpark-2l"), null);

// Auxiliary films can contain artwork entirely owned by placed footprints.
{
  const F = WaffleFabOutputs, C = require("./gerber-compare.cjs");
  const p = project(), pcb = p.documents.find(d => d.kind === "pcb");
  const top = pcb.items.find(i => i.ref === "C1"), bottom = pcb.items.find(i => i.ref === "U1");
  Object.assign(top, {x:5, y:4, angle:0});
  Object.assign(bottom, {x:12, y:7, angle:90, layer:"Bottom"});
  pcb.items = [top, bottom];
  function addArtwork(part, layer, points, width) {
    const def = structuredClone(p.library.find(d => d.id === part.def));
    def.id = part.def = "mechanical-" + part.ref;
    def.footprint.shapes = [{kind:"path", layer, points, width}];
    p.library.push(def);
  }
  addArtwork(top, "Mechanical 13", [[0,0], [2,0]], .1);
  addArtwork(bottom, "Mechanical 15", [[1,0], [1,2]], .2);
  const base = F.build(p, pcb, {date, origin:"absolute"});
  const auxiliary = /^GM1[35]$/;
  assert.deepEqual(F.gerberLayers(base.model).filter(l => auxiliary.test(l.ext)).map(l => [l.ext, l.count]).sort(),
    [["GM13", 1], ["GM15", 1]]);
  assert(!base.files.some(f => /\.GM1[35]$/.test(f.name)), "placed-only mechanical films are opt-in");
  const job = {name:"Mechanical artwork", outputs:[{kind:"gerber", options:{
    origin:"absolute", layers:{GM13:true, GM15:true}, drill:false, readme:false
  }}]};
  J.save(p, job);
  const saved = J.run(p, job.name, {date});
  assert.equal(saved.report.ok, true);
  for (const [ext, path] of [["GM13", [[5,-4], [7,-4]]], ["GM15", [[12,-8], [10,-8]]]]) {
    const film = saved.files.find(f => f.name.endsWith("." + ext));
    const parsed = C.parseGerber(text(film.data));
    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.draws.length, 1);
    assert.deepEqual(parsed.draws[0].points, path, "placed artwork keeps its layer and world coordinates");
  }
}

// ---- A flex board's order says what it is, and is never compared with the limits for rigid boards ----
{
  const S = WaffleStackup, order = (set, change) => {
    const p = Waffle.project("Tail", []), b = p.documents.find(d => d.kind === "pcb"), cu = S.preset(2).layers.filter(S.isCopper);
    b.outline = [[0, 0], [40, 0], [40, 10], [0, 10]];
    b.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], cu), bends: [{id: "b", name: "B", a: [20, 0], b: [20, 10], angle: -90, radius: 2}],
      stiffeners: [{id: "s", name: "Fingers", side: "Bottom", material: "Polyimide", thickness: .2, points: [[30, 0], [40, 0], [40, 10], [30, 10]]}]});
    b.items.push({id: "p", kind: "pad", number: "1", layer: "Top", x: 5, y: 5, w: 1, h: 1, shape: "rect", net: "A"});
    change?.(p, b);
    const out = J.run(p, set, {date});
    return {notes: text(out.files.find(f => /Order-Notes/.test(f.name)).data), zip: unzip(out.files.find(f => /Gerber\.zip$/.test(f.name)).data).map(e => e.name)};
  };
  for (const [set, masks] of [["JLCPCB order", true], ["PCBWay order", false]]) {
    const {notes, zip} = order(set);
    assert.match(notes, /^Board type: +flexible \(FPC\)/m); assert.match(notes, /^Flex base material: +Polyimide/m); assert.match(notes, /^Coverlay: +top and bottom \(GCT, GCB\)/m); assert.match(notes, /^Solder mask: +none/m);
    assert.match(notes, /^Stiffener S1: +Fingers, bottom side, Polyimide, 0\.2 mm thick, 10 x 10 mm \(GSTB\)/m); assert.equal(/, layer name pib_0\.2\r?$/m.test(notes), masks, "JLCPCB names stiffener layers"); assert.match(notes, /^Thickness: +0\.195 mm \(stack-up, without stiffeners\)/m);
    assert.match(notes, /FLEX FABRICATION NOTES/); assert.match(notes, /90 deg toward the bottom side/); assert.match(notes, /Not compared with a fab profile/); assert.doesNotMatch(notes, /Against /);
    // JLCPCB takes a flex board's coverlay openings in the solder mask files.
    assert.deepEqual([zip.some(n => /\.GTS$/.test(n)), zip.some(n => /\.GBS$/.test(n)), zip.some(n => /\.GCT$/.test(n))], [masks, masks, true], set);
  }
  // Its own flexible preset gives the limits to compare with.
  assert.match(order("JLCPCB order", (p, b) => WaffleFabPresets.apply(p, b, "jlcpcb-2l-fpc")).notes, /Against JLCPCB 2-layer FPC/);
  const split = order("JLCPCB order", (p, b) => {
    const cu = S.preset(4);
    b.stackup = S.normalize({version: 1, layers: cu.layers, substacks: [{id: "f", name: "Arm", flex: true, layers: S.flexLayers(["Top", "Bottom"], cu.layers.filter(S.isCopper))}]});
    S.splitRegion(b, {a: [20, 0], b: [20, 10]}); S.assignStack(b, WaffleRigidFlex.regionAt(b, [30, 5]).id, "f");
  }).notes;
  assert.match(split, /^Board type: +rigid-flex/m); assert.match(split, /^Thickness: .*0\.195 mm in Arm/m); assert.match(split, /does not offer rigid-flex/);
}

// ---- JLCPCB order --------------------------------------------------------------
{
  const p = flawed(), frozen = JSON.stringify(p), out = J.run(p, "JLCPCB order", {date});
  assert.equal(JSON.stringify(p), frozen, "running never modifies the project");
  const r = out.report, folder = "Sensor interface-1-JLCPCB-2026-11-18";
  assert.equal(r.folder, folder); assert.equal(r.job, "JLCPCB order"); assert.equal(r.preset, true); assert.equal(r.board, "Sensor board");
  // Fabrication files take the fab dialog's stem (the project name slugified: "Sensor-interface"); reports keep the board name.
  assert.deepEqual(out.files.map(f => f.name), [folder + "/Reports/Sensor board DRC.html", folder + "/Sensor-interface-Gerber.zip", folder + "/BOM-Sensor-interface.csv",
    folder + "/CPL-Sensor-interface.csv", folder + "/Sensor-interface-Order-Notes.txt", folder + "/README.txt", folder + "/SHA256SUMS"]);
  assert.match(text(out.files[4].data), /^Order notes: Sensor board \(JLCPCB\)/);
  // The flawed board has one DRC violation, so the order fails its 0-violation gate.
  assert.equal(r.ok, false); assert.deepEqual(r.failed, ["drc"]);
  assert.equal(r.outputs[0].status, "failed"); assert.match(r.outputs[0].message, /^1 rule violation \(more than 0\)\.$/);
  const gerberZip = unzip(out.files[1].data).map(e => e.name);
  const copper = unzip(out.files[1].data).find(e => e.name === "Sensor-interface.GTL");
  assert.ok(copper && !/^%T[FAOD]/m.test(text(copper.data)), "JLCPCB Gerbers carry no X2 attributes, as its preset asks");
  assert.ok(gerberZip.includes("Sensor-interface.GTL") && gerberZip.includes("Sensor-interface-Plated.TXT") && !gerberZip.some(n => /Readme|csv|svg/i.test(n)), gerberZip.join());
  const bom = text(out.files[2].data).split("\r\n");
  assert.equal(bom[0], "Comment,Designator,Footprint,LCSC Part #", "JLC BOM header, no byte-order mark or title block");
  assert.equal(bom.filter(Boolean).length, 1 + 7);
  assert.ok(r.outputs[2].warnings.some(w => /no LCSC part number/.test(w)));
  const cpl = text(out.files[3].data).split("\r\n");
  assert.equal(cpl[0], "Designator,Mid X,Mid Y,Layer,Rotation");
  assert.match(cpl.find(l => l.startsWith("\"C1\"")), /^"C1",\d+\.\d{4}mm,\d+\.\d{4}mm,Top,270$/);
  // Manifest: every other file with its SHA-256 and size.
  const readme = text(out.files[5].data), sums = text(out.files[6].data).trim().split("\n");
  assert.equal(sums.length, 5);
  for (const f of out.files.slice(0, 5)) {
    const rel = f.name.slice(folder.length + 1), sha = J.sha256(f.data);
    assert.ok(sums.includes(sha + "  " + rel), rel + " in SHA256SUMS");
    assert.ok(readme.includes(sha), rel + " in README");
  }
  assert.match(readme, /\[FAILED\] Design rule check report/);
  // Report rows carry sizes and checksums.
  const row = r.outputs.find(o => o.kind === "pnp");
  assert.deepEqual(row.files.map(f => f.name), ["CPL-Sensor-interface.csv"]);
  assert.equal(row.files[0].sha256, J.sha256(out.files[3].data));
  // Deterministic for a fixed date.
  const again = J.run(flawed(), "JLCPCB order", {date});
  assert.deepEqual(again.files.map(f => J.sha256(f.data)), out.files.map(f => J.sha256(f.data)));
}

// ---- An order sent to the other board house is laid out and worded as that house's own order, and keeps the user's choices ----
for (const [from, to] of [["JLCPCB", "PCBWay"], ["PCBWay", "JLCPCB"]]) {
  const p = project(), kept = f => !/README|SHA256SUMS|DRC|Assembly/i.test(f.name), files = set => J.run(p, set, {date}).files.filter(kept).map(f => [f.name, J.sha256(f.data)]);
  const own = files(to + " order"), order = J.resolve(p, from + " order"), sent = J.repack(order, "vendor", to);
  assert.equal(own.length, 4); assert.deepEqual(files(sent), own, from + " order sent to " + to);
  assert.deepEqual([sent.name, sent.description], [to + " order", J.resolve(p, to + " order").description]);
  assert.deepEqual(files(J.repack(sent, "vendor", from)), files(order), "and back");
  // By way of a folder, which keeps the layout of the house it was made for.
  assert.deepEqual(files(J.repack(J.repack(order, "folder"), "vendor")), files(order));
  const mine = {...structuredClone(order), from: order.name}, of = (set, kind) => set.outputs.find(o => o.kind === kind).options;
  of(mine, "pnp").units = "mil"; of(mine, "notes").name = "Mine.txt";
  const moved = J.repack(mine, "vendor", to);
  assert.deepEqual([of(moved, "pnp").units, of(moved, "notes").name, of(moved, "notes").vendor], ["mil", "Mine.txt", to]);
  assert.deepEqual([mine.package.vendor, moved.name], [from, mine.name], "the set given is not changed, and a set of the user's keeps its name");
  // Order notes for a house without a layout are the user's own.
  for (const vendor of ["Eurocircuits", from.toLowerCase()]) {
    const other = J.repack({...J.repack(mine, "folder"), outputs: [{id: "n", kind: "notes", enabled: true, options: {vendor}}]}, "vendor", to);
    assert.deepEqual([other.package.vendor, of(other, "notes").vendor], [to, vendor]);
  }
  // MCP's release does the same.
  require(require("../support/app-source-paths.cjs").appFile("release.js"));
  const state = {};
  WaffleRelease.headless("release_run", {job: from + " order", package: "vendor", vendor: to, overrides: ["drc", "bom"].map(check => ({check, reason: "Test"})), date: "2026-11-18T12:00:00Z"},
    {project: () => p, board: (_, id) => ({id}), dateOf: t => new Date(t), text: d => ({binary: true, body: d}), state});
  assert.match(text(state.release.files.find(f => /Order-Notes/.test(f.name)).data), new RegExp("^Order notes: Sensor board \\(" + to + "\\)"));
  assert.deepEqual(state.release.files.filter(f => text(f.data).includes(from)).map(f => f.name), [], "no file names " + from);
}

// ---- Full release: one ZIP, every output kind --------------------------------
{
  const p = project();
  WaffleBOM.saveView(p, {name: "Purchasing", columns: ["comment", "quantity", "designator"], groupBy: ["comment"]});
  const set = {...J.presets({legacy: true}).find(s => s.name === "Full release"), name: "Release", revision: "B2"};
  set.outputs = set.outputs.map(o => o.kind === "bom" && o.options.format === "xlsx" ? {...o, options: {...o.options, view: "Purchasing"}} : o);
  set.outputs = set.outputs.map(o => o.kind === "drc" ? {...o, options: {failOver: 5}} : o);
  const out = J.run(p, set, {date}), r = out.report;
  assert.equal(r.ok, true, JSON.stringify(r.outputs.filter(o => o.status === "error" || o.status === "failed")));
  assert.equal(out.files.length, 1); assert.equal(out.files[0].name, "Sensor interface-B2-2026-11-18.zip");
  assert.equal(r.zip.sha256, J.sha256(out.files[0].data));
  const names = unzip(out.files[0].data).map(e => e.name);
  for (const n of ["Gerber/Sensor-interface.GTL", "Gerber/Sensor-interface-Fabrication-Readme.txt", "Assembly/Pick Place for Sensor-interface.csv", "Assembly/Sensor-interface-Assembly-Top.svg",
    "BOM/Sensor interface-BOM.xlsx", "BOM/Sensor interface-BOM.csv", "3D/Sensor board.step", "IPC-2581/Sensor board.ipc2581.xml", "KiCad/Sensor board.kicad_pcb",
    "Reports/Sensor board DRC.html", "Reports/Sensor interface ERC.html", "README.txt", "SHA256SUMS"]) assert.ok(names.includes("Sensor interface-B2-2026-11-18/" + n), n + " in " + names.join());
  assert.ok(names.some(n => n.endsWith(".kicad_sch")), "schematic sheets exported");
  assert.equal(r.outputs.find(o => o.kind === "pdf").status, "skipped", "PDF is skipped without WafflePDF");
  assert.match(r.outputs.find(o => o.kind === "ipc2581").summary, /^rev C:.*structural check passed/);
  assert.match(r.outputs.find(o => o.id === "bom").summary, /view Purchasing/);
  assert.equal(r.revision, "B2");
  const fileOnly = J.run(p, set, {date, files: false});
  assert.deepEqual(fileOnly.files, [{name: "Sensor interface-B2-2026-11-18.zip"}], "files:false returns names only");
}

// ---- DRC waivers: the report and the gate leave waived violations out -------------
{
  const p = flawed(), board = p.documents.find(d => d.kind === "pcb"), defs = new Map(p.library.map(d => [d.id, d]));
  const found = WaffleRules.drc(board, defs, WaffleRules.stored(board, p) || WaffleRules.defaults(), {project: p}).violations;
  assert.equal(found.length, 1, "the flawed board has one violation");
  WaffleDRCWaivers.add(board, found[0], {note: "Pin-1 dot accepted by the fab"});
  const gate = {name: "Gate", folder: "", outputs: [{kind: "drc", options: {failOver: 0}}, {kind: "drc", id: "json", options: {failOver: 0, format: "json"}}]};
  const r = J.run(p, gate, {date}), [html, json] = r.files.map(f => text(f.data));
  assert.equal(r.report.ok, true, "a waived violation does not fail the 0-violation gate");
  assert.match(r.report.outputs[0].summary, /^0 violations \(1 waived\), /);
  assert.match(html, /Rule violations: <b>0<\/b>/); assert.match(html, /Waived violations <small>\(1\)<\/small>/); assert.match(html, /Pin-1 dot accepted/);
  const j = JSON.parse(json);
  assert.deepEqual([j.total, j.violations.length, j.waived.length, j.waived[0].note], [0, 0, 1, "Pin-1 dot accepted by the fab"]);
  // Waivers v2: a measured violation's waiver holds while the value is no worse, so a nudge keeps it;
  // one held until-changed (every waiver made before v2) turns stale and stops hiding the violation.
  const moved = () => board.items.find(i => i.id === WaffleDRCWaivers.list(board)[0].objects[0]);
  const holds = WaffleDRCWaivers.list(board)[0].holds;
  moved().x += 0.01;
  if (holds === "while-not-worse") assert.equal(J.run(p, gate, {date}).report.ok, true, "a nudge that is no worse keeps the waiver");
  WaffleDRCWaivers.add(board, WaffleRules.drc(board, defs, WaffleRules.stored(board, p) || WaffleRules.defaults(), {project: p}).violations[0], {note: "again", holds: "until-changed"});
  moved().x += 0.01;
  assert.equal(J.run(p, gate, {date}).report.ok, false, "an until-changed waiver is stale after its object changed");
}

// ---- Failures, thresholds, skips -----------------------------------------------
{
  const p = flawed();
  const base = {name: "Gate", folder: "", outputs: [{kind: "drc", options: {failOver: 0}}, {kind: "gerber", options: {}}, {kind: "erc", options: {failOver: null, format: "json"}},
    {kind: "bom", options: {view: "Missing"}}, {kind: "future-kind"}, {kind: "assembly", enabled: false}, {kind: "readme", options: {sums: false}}]};
  const r = J.run(p, base, {date}).report, st = r.outputs.map(o => o.kind + ":" + o.status);
  assert.deepEqual(st, ["drc:failed", "gerber:ok", "erc:ok", "bom:error", "future-kind:skipped", "assembly:skipped", "readme:ok"]);
  assert.match(r.outputs[3].message, /no BOM view called Missing/);
  assert.match(r.outputs[4].message, /Unknown output kind/);
  assert.equal(r.ok, false); assert.deepEqual(r.failed.length, 2);
  const erc = JSON.parse(text(J.run(p, {...base, outputs: [base.outputs[2]]}, {date}).files[0].data));
  assert.equal(typeof erc.passed, "boolean");
  // stopOnFailure skips everything after the first failure (the README still runs).
  const stop = J.run(p, {...base, stopOnFailure: true}, {date}).report;
  assert.deepEqual(stop.outputs.map(o => o.status), ["failed", "skipped", "skipped", "skipped", "skipped", "skipped", "ok"]);
  // A raised threshold passes; no board means board outputs are skipped.
  assert.equal(J.run(p, {name: "OK", outputs: [{kind: "drc", options: {failOver: 3}}]}, {date}).report.ok, true);
  const sch = project(); sch.documents = sch.documents.filter(d => d.kind !== "pcb");
  const noBoard = J.run(sch, {name: "S", outputs: [{kind: "gerber"}, {kind: "erc"}, {kind: "bom", options: {source: "schematic"}}]}, {date}).report;
  assert.deepEqual(noBoard.outputs.map(o => o.status), ["skipped", "ok", "ok"]);
  assert.throws(() => J.run(p, "Nope"), /no output job set called Nope.*JLCPCB order \(preset\)/);
  assert.throws(() => J.run(p, {name: "B", board: "missing", outputs: []}), /board missing is not in the project/);
  assert.throws(() => J.run(p, base, {date: "yesterday"}), /ISO 8601/);
  // Two outputs writing the same path: the later one is kept, with a warning.
  const dup = J.run(p, {name: "D", folder: "", outputs: [{kind: "bom"}, {kind: "bom"}]}, {date});
  assert.equal(dup.files.length, 1); assert.ok(dup.report.outputs[1].warnings.some(w => /Two outputs wrote/.test(w)));
  // Path traversal in templates stays inside the folder.
  const trav = J.run(p, {name: "T", folder: "../../{project}", outputs: [{kind: "pnp", folder: "../..", options: {name: "../../evil.csv"}}]}, {date});
  assert.deepEqual(trav.files.map(f => f.name), ["Sensor interface/evil.csv"]);
}

// Saved variant choices and per-output overrides must keep the requested assembly.
async function checkVariantJobs() {
  for (const m of ["release"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const R = WaffleRelease, V = WaffleVariants, p = project(), {preview} = require("../support/release-here.cjs");
  const lite = V.create(p, {name:"Lite"}), full = V.create(p, {name:"Full"});
  V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted:false});
  const pick = variant => ({kind:"pnp", options:{style:"jlc", name:variant.name + ".csv", variant:{id:variant.id}}});
  const pinned = J.save(p, {name:"Pinned", outputs:[pick(lite), pick(full)]});
  Waffle.validate(p);
  for (const value of [false, {}, {id:""}, {id:123}, ["Lite"]])
    assert.throws(() => J.normalise({name:"Invalid", outputs:[{kind:"pnp", options:{variant:value}}]}), /invalid output variant/);
  const h = {project:() => p, dateOf:() => date, state:{}};
  R.headless("release_run", {job:pinned.name}, h);
  for (const run of [h.state.release, await preview(p, pinned.name, {date})]) {
    const fitted = v => /^"R1",/m.test(text(run.files.find(f => f.name.endsWith("/" + v.name + ".csv")).data));
    assert.equal(fitted(lite), false);
    assert.equal(fitted(full), true);
  }

  // An explicit base design wins over a view pin, with or without an applied project copy.
  WaffleBOM.saveView(p, {name:"Test", variant:lite.id});
  const view = J.save(p, {name:"View", outputs:[{kind:"bom", options:{view:"Test"}}]});
  const base = {name:"Base", outputs:[{kind:"bom", options:{view:"Test", variant:null}}]};
  const csv = run => text(run.files.find(f => f.name.endsWith(".csv")).data);
  assert.match(csv(J.run(p, view.name, {date})), /Variant,Lite/);
  assert.match(csv(J.run(p, base, {date})), /,R1,/);
  const shown = async () => csv(await preview(p, base, {date, variant:null})), original = await shown();
  assert.match(original, /,R1,/);
  V.setActive(p, lite.id);
  assert.equal(await shown(), original);
  V.setActive(p, null);
  for (const job of [base, view.name]) {
    const run = R.releaseSync(p, job, {date, variants:"base"});
    assert.match(csv(run), /,R1,/);
    assert.equal(run.record.packages[0].bom.length, 7);
    assert.match(run.record.gates.find(g => g.id === "bom").summary, /7 fitted lines/);
  }

  const saved = J.save(p, {name:"Saved", variants:[lite.id], outputs:[{kind:"pnp"}]});
  assert.equal(R.releaseSync(p, saved.name, {date}).record.packages[0].variantId, lite.id);
  V.remove(p, lite.id);
  V.create(p, {name:lite.id});
  // A stale BOM view pin refuses, as an output pinned to it does, even beside a variant named like its ID.
  const stale = J.run(p, view.name, {date}).report.outputs[0];
  assert.deepEqual([stale.status, stale.message], ["error", "There is no assembly variant called " + lite.id + ". Variants: " + V.list(p).map(v => v.name).join(", ") + "."]);
  // A release names each package's variant, which wins over the view.
  assert.match(csv(R.releaseSync(p, view.name, {date})), /,R1,/);
  assert.throws(() => R.releaseSync(p, saved.name, {date, force:true}), /no assembly variant/i);
  assert.throws(() => R.releaseSync(p, pinned.name, {date, force:true}), /no assembly variant/i);
  assert.throws(() => R.targets(p, {variants:[lite.id]}), /no assembly variant/i, "older job with a generated ID");
  assert.equal(R.targets(p, {variants:["Full"]})[0].ref, full.id, "older job with a display name");

  const imported = V.create(p, {name:"Imported"});
  imported.id = "local-id";
  const mixed = J.save(p, {name:"Mixed", variants:[imported.id, full.id, null], variantIds:true, outputs:[{kind:"pnp"}]});
  assert.deepEqual(R.targets(p, mixed).map(v => v.ref), [imported.id, full.id, null]);
  V.remove(p, imported.id);
  const replacement = V.create(p, {name:imported.id});
  assert.throws(() => R.targets(p, Waffle.clone(mixed)), /no assembly variant/i);
  assert.equal(R.targets(p, mixed, [replacement.name])[0].ref, replacement.id, "explicit name override");
  assert.equal(R.targets(p, mixed, "base")[0].ref, null);
}

async function checkBOMViews() {
  for (const m of ["part-choices", "design-query", "query", "butter-query-service"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const p = project(), B = WaffleBOM, R = WaffleRelease, V = WaffleVariants;
  const job = {name:"Purchasing", outputs:[{kind:"bom", options:{view:"Purchase"}}]};
  const save = query => B.saveView(p, {name:"Purchase", source:"pcb", query});
  const query = "part where fitted";
  save(query);
  const settings = B.viewSettings(p, {view:"Purchase"}), collected = B.collect(p, settings);
  const hits = await B.queryMatches(WaffleQueryService, collected, query, {enabled:true, revision:1});
  const expected = B.report(p, settings, collected, hits);
  assert.equal(expected.lineCount, 7);
  for (const run of [R.releaseSync(p, job, {date}), await require("../support/release-here.cjs").release(p, job, {date})]) {
    assert.equal(run.record.gates.find(g => g.id === "bom").status, "warn");
    assert.equal(run.record.packages[0].bom.length, expected.lineCount);
    assert.match(text(run.files.find(f => f.name.endsWith(".csv")).data), /R1/);
  }
  const engine = globalThis.WaffleDesignQuery;
  try {
    delete globalThis.WaffleDesignQuery;
    assert.match(R.preflight(p, job).checks.find(c => c.id === "bom").summary, /query engine is unavailable/);
  } finally { globalThis.WaffleDesignQuery = engine; }
  save("part where dnp");
  assert.deepEqual(R.releaseSync(p, job, {date}).record.packages[0].bom, []);
  for (const [source, count] of [["R1", 1], ["made in china", 0], ['ref = "R1"', 1], ["IsComponent", 7], ['?part where ref = "R1"', 1]]) {
    save(source);
    assert.equal(R.releaseSync(p, job, {date}).record.packages[0].bom.length, count, source);
  }
  save("part where (");
  assert.equal(R.preflight(p, job).checks.find(c => c.id === "bom").status, "fail");
  assert.equal(J.run(p, job, {date}).report.ok, false);

  const [sheet, board] = p.documents, r1 = doc => doc.items.find(i => i.ref === "R1");
  const base = p.library.find(d => d.id === r1(sheet).def);
  const variant = V.create(p, {name:"Replacement"});
  const choice = (mpn, supplierPn) => ({id:mpn, mpn, supplierPn, manufacturer:mpn, rank:1, status:"preferred"});
  base.partChoices = [choice("BASE", "C111111")];
  r1(board).partChoices = [choice("PLACEMENT", "C333333")];
  const alt = {...Waffle.clone(base), id:"alternate", value:"15k", parameters:{MPN:"ALT"}, partChoices:[choice("ALT", "C222222")]};
  alt.footprint.name = "Different";
  p.library.push(alt);
  V.setParts(p, variant.id, [r1(sheet).link], {alternate:{def:alt.id}});
  for (const source of ["pcb","schematic"]) {
    const part = B.collect(p, {source, variant:variant.id}).parts.find(e => e.ref === "R1");
    assert.deepEqual([part.mpn, part.manufacturer, part.supplierPn, part.partChoices[0].id], ["ALT","ALT","C222222","ALT"]);
  }
  const jlc = {name:"JLC", outputs:[{kind:"bom", options:{style:"jlc", variant:variant.id}}]};
  const csv = text(J.run(p, jlc, {date}).files[0].data);
  assert.match(csv, /^15k,R1,R_0603,C222222/m);
  delete alt.partChoices;
  assert.equal(B.collect(p, {source:"pcb", variant:variant.id}).parts.find(e => e.ref === "R1").supplierPn, "");
}

// ---- The performance record, a PDF that the page draws, and sessions -----------------
require("../support/async-suite.cjs")(async () => {
  await checkVariantJobs();
  await checkBOMViews();
  const p = project();
  require("../../app/shell/problems-diagnostics/diagnostics.js");
  const one = {name:"Synthetic",outputs:[{kind:"readme"}]}, original = J.run(p, one, {date});
  const recording = WaffleDiagnostics.startPerformance();
  try {
    assert.deepEqual(J.run(p, one, {date}).files, original.files);
    assert.throws(()=>J.run(p,"missing synthetic job"),/There is no output job/);
    const rows = WaffleDiagnostics.performanceSnapshot().rows;
    assert.deepEqual(rows.map(({component,operation,counts})=>[component,operation,counts.completed,counts.failed]),
      [["manufacturing","build",1,1]]);
  } finally {recording.stop();}
  // Only a page can draw a PDF: a run without one says so, session() makes it there.
  const drawing = new Uint8Array([37, 80, 68, 70, 45]);
  const print = async (proj, o) => ({name: proj.name + ".pdf", data: drawing, board: o.board});
  globalThis.WafflePrint = {exportPDF: print, preparePDF: print};
  try {
    const set = {name: "Review", folder: "{job}", outputs: [{kind: "pdf"}, {kind: "assembly"}, {kind: "readme"}]};
    const sync = J.run(p, set, {date}).report.outputs[0];
    assert.equal(sync.status, "error"); assert.match(sync.message, /only the editor/);
    const page = J.session(p, set, {date}), drawn = await page.generate(page.set.outputs[0]);
    const out = J.run(p, set, {date, made: o => o.kind === "pdf" ? drawn : undefined});
    assert.equal(out.report.ok, true);
    assert.deepEqual(out.files.map(f => f.name), ["Review/PDF/Sensor interface.pdf", "Review/Assembly/Sensor-interface-Assembly-Top.svg", "Review/README.txt", "Review/SHA256SUMS"]);
    assert.ok(text(out.files[3].data).includes(J.sha256(drawing) + "  PDF/Sensor interface.pdf"));
  } finally { delete globalThis.WafflePrint; }
  // Consecutive requests share only the matching panel geometry, even within a variant.
  const panels = project(), board = panels.documents.find(d => d.kind === "pcb");
  const first = WafflePanel.create(panels,{board:board.id,rows:1,cols:1});
  const second = WafflePanel.create(panels,{board:board.id,rows:1,cols:2,name:"Two-up"});
  panels.documents.push(first,second);
  const variant = WaffleVariants.create(panels,{name:"Assembly alternate"}).id;
  const films = {name:"Dated panels", outputs:[{kind:"gerber",options:{variant,drill:false,readme:false}}, {kind:"ipc2581",options:{variant}}]};
  const session = J.session(panels, films, {panel:first.id,date});
  const filesOf = async job => (await Promise.all(job.set.outputs.map(out => job.generate(out)))).flatMap(result => result.files);
  const before = await filesOf(session);
  for (const [panel, stamp] of [[first,new Date(+date + 86400000)],[second,new Date(+date + 86400000)]]) {
    session.ctx.panel = panel;
    session.ctx.date = stamp;
    const files = await filesOf(session);
    assert.deepEqual(files, await filesOf(J.session(panels,films,{panel:panel.id,date:stamp})));
    assert.notEqual(files.find(f=>f.name.endsWith(".GTO")).data, before.find(f=>f.name.endsWith(".GTO")).data);
  }
  // describe() plans without generating.
  const d = J.describe(p, "Full release", {date});
  assert.equal(d.zip, "Sensor interface-1-2026-11-18.zip");
  assert.equal(d.outputs.find(o => o.kind === "pdf").available, false);
  // Speed: the full release on a dense board.
  const big = project(), pcb = big.documents.find(x => x.kind === "pcb");
  for (let i = 0; i < 3000; i++) pcb.items.push({id: "bv" + i, kind: "via", x: 2 + (i % 60) * .4, y: 2 + Math.floor(i / 60) * .4, diameter: .3, drill: .15, layer: "Multi", net: "N" + (i % 20)});
  const t0 = Date.now(), res = J.run(big, {name: "Big", outputs: [{kind: "gerber"}, {kind: "ipc2581"}, {kind: "readme"}]}, {date}), ms = Date.now() - t0;
  assert.ok(res.report.outputs.every(o => o.status !== "error"), JSON.stringify(res.report.outputs.map(o => o.message)));
  assert.ok(ms < 5000, "dense job took " + ms + " ms");
  // The real PDF path: print.js through the editor's renderer, synchronous and headless.
  for (const m of ["sch-appearance", "canvas", "path-record", "pdf", "print"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const pdfFields = new Map(J.KINDS.pdf.fields.map(f => [f[0], f]));
  for (const [key, label] of [["viewerLayers", "Viewer layers"], ["properties", "Part property notes"], ["searchable", "Searchable text"]]) {
    const f = pdfFields.get(key);
    assert.ok(f, "KINDS.pdf.fields includes " + key);
    assert.equal(f[1], label);
    assert.equal(f[2], "bool");
    assert.equal(f[3], true);
  }
  const pdf = J.run(project(), {name: "P", folder: "", outputs: [{kind: "pdf", options: {paper: "A3", name: "{project}-{rev}"}}]}, {date});
  assert.equal(pdf.report.outputs[0].status === "ok" || pdf.report.outputs[0].status === "warning", true, JSON.stringify(pdf.report.outputs[0]));
  assert.equal(pdf.files[0].name, "PDF/Sensor interface-1.pdf");
  assert.equal(text(pdf.files[0].data.subarray(0, 8)), "%PDF-1.4");
  const rawPdf = d => new TextDecoder("latin1").decode(d);
  const smartOn = J.run(project(), {name: "SmartOn", folder: "", outputs: [{kind: "pdf", options: {compress: false, attachments: false}}]}, {date});
  assert.equal(smartOn.report.outputs[0].status, "ok");
  const smartOnText = rawPdf(smartOn.files[0].data);
  assert.ok(smartOnText.includes("/OCProperties"), "default pdf output job emits viewer layers");
  assert.ok(smartOnText.includes("/Subtype /Text"), "default pdf output job emits part property notes");
  assert.match(smartOnText, /3 Tr/, "default pdf output job emits searchable text");
  const smartOff = J.run(project(), {name: "SmartOff", folder: "", outputs: [{kind: "pdf", options: {compress: false, attachments: false, viewerLayers: false, properties: false, searchable: false}}]}, {date});
  assert.equal(smartOff.report.outputs[0].status, "ok");
  const smartOffText = rawPdf(smartOff.files[0].data);
  assert.ok(!smartOffText.includes("/OCProperties"), "viewerLayers: false suppresses /OCProperties in pdf output job");
  assert.ok(!smartOffText.includes("/Subtype /Text"), "properties: false suppresses /Subtype /Text in pdf output job");
  assert.ok(!/3 Tr/.test(smartOffText), "searchable: false suppresses 3 Tr in pdf output job");
  const pagesProject = project(), sheet = pagesProject.documents.find(d=>d.kind==="schematic");
  sheet.sheet={infinite:true};
  sheet.items=["First","Second"].map((text,k)=>({id:"frame"+k,kind:"textframe",role:"frame",text,x:-350+450*k,y:0,w:100,h:70}));
  for (const layout of ["frames","fit","tile"]) {
    const options={documents:[sheet.id],infiniteLayout:layout,infiniteScale:1.25,compress:false};
    const set={name:"Pages",outputs:[{kind:"pdf",options}]};
    J.save(pagesProject,set);
    const restored=JSON.parse(JSON.stringify(pagesProject)), saved=J.find(restored,"Pages");
    assert.equal(saved.outputs[0].options.infiniteLayout,layout);
    const out=J.run(restored,"Pages",{date}), expected=WafflePrint.build(restored,{...options,date,title:restored.name});
    assert.equal(out.report.outputs[0].status,"ok");
    assert.deepEqual(out.files[0].data,expected.bytes());
  }
  for(const options of [{infiniteLayout:"unknown"},{infiniteScale:NaN},{infiniteScale:0}])
    assert.throws(()=>J.save(pagesProject,{name:"Invalid",outputs:[{kind:"pdf",options}]}),/tile scale/);
  assert.equal(J.KINDS.ipc2581.label, "IPC-2581");
  // Early-boot WafflePref fallback respects "butter.odb": false before WafflePrefs loads.
  const prevPrefs = globalThis.WafflePrefs, prevPref = globalThis.WafflePref;
  try {
    delete globalThis.WafflePrefs;
    globalThis.WafflePref = {get: k => k === "butter.odb" ? false : undefined};
    assert.ok(!J.presets().some(s => s.outputs.some(o => o.kind === "odb")), "WafflePref butter.odb=false hides ODB++ preset");
  } finally {
    if (prevPrefs === undefined) delete globalThis.WafflePrefs; else globalThis.WafflePrefs = prevPrefs;
    if (prevPref === undefined) delete globalThis.WafflePref; else globalThis.WafflePref = prevPref;
  }
  console.log("PASS output-jobs: format, presets (JLCPCB, PCBWay, Full release, Review pack), manifest, thresholds, zip, paths, async + PDF; dense job " + ms + " ms");
});
