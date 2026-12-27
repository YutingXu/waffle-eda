"use strict";
// IDX (EDMD) exchange (mcad-xml.js, mcad.js, mcad-idx.js): the baseline golden and its structural
// validation, the safe XML reader (no DTD, no entities, caps), a round trip where an MCAD edit is
// simulated by editing the XML (component moved, rotated and flipped, outline changed, a new hole
// and a new keep-out) and accepted, so the board then matches MCAD; the reject flow and the IDX
// response; incremental SendChanges; the identity map surviving save and load.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
require("../support/app-source-paths.cjs").need("WaffleMCAD", "WafflePCBEdit");
if (!globalThis.WaffleView3DEdit) require(require("../support/app-source-paths.cjs").appFile("view3d-edit.js"));
require("./mcad-board.js");
const X = WaffleXML, MC = WaffleMCAD, I = WaffleIDX, A = Waffle;
// An instant, not local wall time: the header writes UTC, so a zone-less string would move with the host's TZ.
const DATE = "2026-11-19T12:00:00Z";
const offers = (p, d, design) => MC.compare(p, d, design).map(x => x.label).join("|");
const near = (a, b, e, m) => assert.ok(Math.abs(a - b) <= e, (m ? m + ": " : "") + a + " vs " + b);

// ---- bend lines: a zone width left to follow from the radius reaches the mechanical side ----------
{
  const p = mcadBoard(), d = p.documents[0], S = WaffleStackup, st = S.preset(2); delete st.derived;
  d.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper)), bends: [{id: "b", name: "B", a: [33, 0], b: [33, 40], angle: 90, radius: 2}]});
  const r = I.baseline(p, d, {date: DATE}), t = WaffleRigidFlex.regionsResolved(d, new Map()).bends[0].thickness;
  assert.deepEqual(r.problems, []);
  near(MC.exportSnapshot(p, d, {}).bends[0].width, (2 + t / 2) * Math.PI / 2, 1e-4, "bend zone width");
}

// ---- a rigid-flex board: regions, bends, stiffeners and seat heights go out, and what MCAD did to them is told ----
{
  const S = WaffleStackup, RF = WaffleRigidFlex, d = A.sheet("pcb", "Flex"), st = S.preset(4); delete st.derived;
  d.outline = [[0, 0], [90, 0], [90, 20], [0, 20]];
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: [...S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper))]}];
  st.regions = [["L", "main", 0, 30], ["X", "flex", 30, 90]].map(([id, stack, x, X]) => ({id, name: id, stack, points: [[x, 0], [X, 0], [X, 20], [x, 20]]}));
  d.stackup = S.normalize(JSON.parse(JSON.stringify(st)));
  RF.addBend(d, {name: "B1", a: [50, 0], b: [50, 20], angle: 90, radius: 2});
  RF.addStiffener(d, {name: "Tail", side: "Bottom", thickness: 0.3, material: "FR-4", points: [[75, 1], [89, 1], [89, 19], [75, 19]]});
  const def = {id: "r", name: "R", prefix: "R", footprint: {name: "R", height: 1, pads: [{number: "1", x: -1, y: 0, w: 1, h: 1}], shapes: []}}, p = {name: "Flex", documents: [d], library: [def]};
  const at = {RT: [10, "Top"], RB: [15, "Bottom"], XT: [40, "Top"], XB: [65, "Bottom"], SB: [82, "Bottom"]};
  for (const [ref, [x, layer]] of Object.entries(at)) d.items.push({id: "p" + ref, kind: "part", def: "r", ref, x, y: 10, angle: 0, layer});
  const out = I.baseline(p, d, {date: DATE}), R = RF.regionsResolved(d, new Map()), flex = R.regions[1], t = R.regions[0].thickness;
  assert.deepEqual(out.problems, []);
  assert.deepEqual(I.validate(out.text), []);
  // The heights as the file states them, by component.
  const tree = X.parse(out.text, {prefixes: I.NS}), items = X.children(X.child(tree, "Body"), "Item");
  const seat = ref => X.num(X.child(X.child(items.find(i => i.attrs.geometryType === "COMPONENT" && X.text(X.child(i, "Name")) === ref), "ItemInstance"), "zOffset"));
  near(seat("RT"), t, 1e-4, "rigid top"); near(seat("RB"), 0, 1e-4, "rigid bottom");
  near(seat("XT"), t - flex.zTop, 1e-4, "flex top"); near(seat("XB"), t - flex.zBottom, 1e-4, "flex bottom"); near(seat("SB"), t - flex.zBottom - 0.3, 1e-4, "under the stiffener");
  const read = () => I.read(out.text), design = read(), of = kind => design.flex.filter(f => f.kind === kind);
  assert.deepEqual(design.notes, [], "nothing is skipped");
  assert.deepEqual([of("region").map(f => f.flex), of("bend").map(f => [f.angle, f.radius]), of("stiffener").length], [[false, true], [[90, 2]], 1]);
  near(of("region")[1].z[0], t - flex.zBottom, 1e-4); near(of("region")[1].z[1], t - flex.zTop, 1e-4); near(of("stiffener")[0].z[0], t - flex.zBottom - 0.3, 1e-4);
  near(of("bend")[0].z[1], t - flex.zTop, 1e-4, "the bend is as thick as the flex");
  assert.deepEqual(MC.compare(p, d, design), [], "our own file proposes nothing");
  // Edits on the mechanical side are named one by one; none is applied and none is lost.
  const edited = read(), before = JSON.stringify(d.stackup), [bend] = edited.flex.filter(f => f.kind === "bend"), region = edited.flex.find(f => f.flex);
  bend.angle = 60; region.area = region.area.map(([x, y]) => [x === 90 ? 95 : x, y]); edited.flex = edited.flex.filter(f => f.kind !== "stiffener");
  edited.flex.push({...bend, ident: {scope: "MCAD", number: "7"}, name: "B9"});
  const said = MC.receive(p, d, edited).proposals;
  assert.ok(said.every(q => q.kind === "info" && q.status === "info"));
  for (const words of [/bend B1: angle 90° → 60°/, /region X: shape/, /removed stiffener Tail/, /bend B9 that is not on the board/]) assert.equal(said.filter(q => words.test(q.label)).length, 1, String(words));
  assert.equal(said.length, 4); assert.equal(JSON.stringify(d.stackup), before);
  // A file without any flex data says nothing about it.
  const plain = read(); plain.flex = []; assert.deepEqual(MC.compare(p, d, plain), []);
  // Later edits here go out as changes: the bend, and the part that now sits on the stiffener.
  d.stackup = S.normalize({...JSON.parse(before), bends: JSON.parse(before).bends.map(b => ({...b, angle: 45}))}); d.items.find(i => i.ref === "XB").x = 80;
  const delta = I.changes(p, d, {date: DATE}), sent = I.read(delta.text);
  assert.deepEqual(delta.problems, []); assert.equal(delta.stats.changed, 2);
  assert.deepEqual([sent.flex.map(f => f.angle), sent.parts.map(q => q.ref)], [[45], ["XB"]]);
  // A stack this build cannot read: the baseline says so, and no change set is made of the difference.
  d.stackup = {...JSON.parse(before), version: 99};
  assert.match(I.baseline(p, d, {date: DATE, record: false}).problems[0].message, /newer version of Waffle.*derived from the board/);
  assert.throws(() => I.changes(p, d, {date: DATE}), /newer version of Waffle.*can't be sent/);
}

// ---- the baseline: golden, structure, determinism -------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  const r = I.baseline(p, d, {date: DATE});
  assert.deepEqual(r.problems, [], "the written baseline passes the structural check");
  assert.deepEqual(I.validate(r.text), [], "and so does the parsed text");
  const golden = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/baseline.idx"), "utf8");
  assert.equal(r.text, golden, "IDX baseline golden (tests/fixtures/mcad/baseline.idx)");
  const copy = mcadBoard();
  assert.equal(I.baseline(copy, copy.documents[0], {date: DATE}).text, r.text, "byte-stable for the same design");
  assert.equal(r.stats.parts, 3); assert.equal(r.stats.holes, 3, "two free holes and the connector's non-plated peg"); assert.equal(r.stats.keepouts, 2);
  for (const t of ["BOARD_OUTLINE", "COMPONENT", "HOLE_PLATED", "HOLE_NON_PLATED", "KEEPOUT_AREA_COMPONENT", "KEEPOUT_AREA_ROUTE", "EDMDProcessInstructionSendInformation", "EDMDArc", "UNIT_MM", "REFDES", "LOCKED"])
    assert.ok(r.text.includes(t), t);
  assert.equal(d.mcad.baseline.seq, 1, "the baseline is recorded on the board");
  // Reading our own file proposes nothing.
  assert.deepEqual(MC.compare(p, d, I.read(r.text)), []);
}

// IDX deltas describe the assembly that was sent, independent of subsequent UI selection.
{
  const p = mcadBoard(), d = p.documents[0], other = mcadBoard().documents[0];
  p.variants = [{id: "lite", name: "Lean", parts: {pR1: {fitted: false}}}];
  p.activeVariant = "lite";
  const unchanged = {added: 0, changed: 0, removed: 0};
  assert.throws(() => I.baseline(p, other), /PCB layout/);
  assert.equal(other.mcad, undefined);
  assert.throws(() => WaffleSTEP.model(p, other), /PCB layout/);
  const base = I.baseline(p, d, {variant: null});
  assert.equal(base.stats.parts, 3);
  assert.equal(d.mcad.baseline.variant, null);
  assert.deepEqual(MC.status(p, d).changes_since_baseline, unchanged);
  assert.throws(() => I.changes(p, d, {variant: "Lean"}), /IDX baseline/);
  const incoming = I.read(base.text);
  incoming.parts.find(x => x.ref === "R1").x += 1;
  const {proposals} = MC.receive(p, d, incoming);
  assert.deepEqual(proposals.map(q => q.kind), ["place"]);
  MC.accept(p, d, proposals[0].id);
  assert.deepEqual(MC.status(p, d).changes_since_baseline, unchanged);
  assert.equal(I.changes(p, d).stats.removed, 0);
  delete d.mcad.baseline.variant;
  assert.equal(MC.status(p, d).board.parts, 3, "legacy baseline describes the base design");
  assert.equal(I.baseline(p, d, {variant: "Lean"}).stats.parts, 2);
  assert.equal(d.mcad.baseline.variant, "lite");
  const applied = WaffleVariants.apply(p, "lite");
  assert.equal(MC.status(applied, applied.documents[0]).board.parts, 2);
  delete p.activeVariant;
  p.variants[0].name = "Renamed";
  const saved = require("../support/native-cad.cjs").nativeRoundTrip(p), board = saved.documents[0];
  assert.equal(board.mcad.baseline.variant, "lite");
  assert.deepEqual(MC.status(saved, board).changes_since_baseline, unchanged);
  assert.equal(MC.status(saved, board, {variant: "Renamed"}).board.parts, 2);
  assert.throws(() => MC.status(saved, board, {variant: null}), /IDX baseline/);
  assert.throws(() => MC.changesSince(board, MC.snapshot(saved, board)), /IDX baseline/);
  require("../../mcp/mcad.js");
  const context = {project: () => saved, board: MC.pcbOf};
  const op = (name, args) => WaffleMCADHeadless.headless(name, args, context);
  assert.deepEqual(op("mcad_status", {}).changes_since_baseline, unchanged);
  assert.equal(op("mcad_export", {kind: "changes", record: false})[0].stats.added, 0);
  assert.equal(I.changes(saved, board).stats.added, 0);
  saved.variants = [{id: "replacement", name: "lite", parts: {}}];
  assert.throws(() => I.changes(saved, board), /new baseline/);
  assert.equal(I.baseline(saved, board).stats.parts, 3);
}

// A legacy export could include an unfitted part. Never send that as an ECAD deletion.
{
  const p = mcadBoard(), d = p.documents[0];
  I.baseline(p, d);
  delete d.mcad.baseline.variant;
  d.items[0].dnp = true;
  assert.throws(() => I.changes(p, d), /new baseline/);
  assert.throws(() => MC.status(p, d), /new baseline/);
  assert.equal(d.mcad.baseline.seq, 1);
  assert.equal(I.baseline(p, d).stats.parts, 2);
  assert.equal(I.changes(p, d).stats.removed, 0);
  delete d.mcad.baseline.variant;
  d.items.splice(1, 1);
  assert.equal(I.changes(p, d).stats.removed, 1, "a genuine board deletion still exports");
}

// Decisions and previews must not cross board or assembly ownership.
{
  const p = mcadBoard(), d = p.documents[0], other = mcadBoard();
  p.variants = [{id: "lite", name: "Lean", parts: {pR1: {fitted: false}}}];
  const incoming = I.read(I.baseline(p, d).text);
  incoming.parts.find(x => x.ref === "R1").x += 1;
  const {proposals: [move]} = MC.receive(p, d, incoming);
  for (const decide of [MC.accept, MC.reject]) assert.throws(() => decide(other, d, move.id), /PCB layout/);
  assert.throws(() => MC.apply(other, other.documents[0], move), /belong/);
  assert.equal(move.status, "pending");
  I.baseline(p, d, {variant: "lite"});
  const saved = require("../support/native-cad.cjs").nativeRoundTrip(p), board = saved.documents[0];
  assert.equal(MC.preview(saved, board).errors.length, 1);
  assert.throws(() => MC.accept(saved, board, move.id), /assembly variant/);
  assert.equal(board.items.find(x => x.ref === "R1").x, 10);
  assert.equal(MC.find(board, move.id).status, "pending");
  MC.reject(saved, board, move.id);
  assert.equal(MC.find(board, move.id).status, "rejected");
  assert.throws(() => MC.apply(saved, board, MC.find(board, move.id)), /already rejected/);
  const named = I.read(I.baseline(saved, board, {variant: "lite"}).text);
  named.parts.find(x => x.ref === "U1").x += 1;
  const {proposals: [next]} = MC.receive(saved, board, named);
  assert.equal(MC.preview(saved, board).errors.length, 0);
  WaffleVariants.setParts(saved, "lite", ["pU1"], {fitted: false});
  assert.throws(() => MC.accept(saved, board, next.id), /assembly variant/);
}

// Accepting a placement must not acknowledge unrelated changes to the same object.
for (const edit of ["alternate", "height", "idf"]) {
  const p = mcadBoard(), d = p.documents[0];
  p.variants = [{id: "v", name: "Assembly", parts: {}}];
  p.activeVariant = "v";
  const base = I.baseline(p, d);
  const idf = edit === "idf" && WaffleIDF.write(p, d);
  const incoming = idf ? WaffleIDF.read(idf.emn.text, idf.emp.text) : I.read(base.text);
  incoming.parts.find(x => x.ref === "R1").x += 1;
  const {proposals: [move]} = MC.receive(p, d, incoming);
  if (edit === "alternate") WaffleVariants.setParts(p, "v", ["pR1"], {alternate: {def: "qfn"}});
  if (edit === "height") p.library.find(x => x.id === "res").footprint.height = 2;
  MC.accept(p, d, move.id);
  const sent = I.changes(p, d);
  assert.equal(sent.stats.changed, 1, edit);
  const part = I.read(sent.text).parts.find(x => x.ref === "R1");
  assert.equal(part.x, 11);
  assert.equal(part.height, edit === "alternate" ? 0.9 : edit === "height" ? 2 : 0.5);
  assert.equal(I.changes(p, d).stats.changed, 0);
}

{
  const p = mcadBoard(), d = p.documents[0];
  const incoming = I.read(mcadEdit(I.baseline(p, d).text));
  const outline = MC.receive(p, d, incoming).proposals.find(x => x.kind === "outline");
  d.stackup = JSON.parse(JSON.stringify(WaffleStackup.derive(d, new Map(p.library.map(x => [x.id, x])))));
  d.stackup.layers.find(l => l.type === "Dielectric").thickness = 0.8;
  MC.accept(p, d, outline.id);
  const sent = I.changes(p, d);
  const {board, parts} = I.read(sent.text);
  assert.ok(board.thickness < 1, "the local thickness goes out");
  assert.deepEqual([sent.stats.changed, parts.map(x => [x.ref, x.seat])], [3, [["R1", board.thickness], ["J1", board.thickness]]], "with the components that stand on the board's top face");
  assert.equal(I.changes(p, d).stats.changed, 0);
}

// Different package bodies can share a name, height and value. Check both
// the delta and the case where a pending placement is accepted first.
for (const accept of [false, true]) {
  const p = mcadBoard(), d = p.documents[0], alt = p.library.find(x => x.id === "qfn");
  Object.assign(alt.footprint, {name: "R0603", height: 0.5});
  p.variants = [{id: "v", name: "Assembly", parts: {}}];
  p.activeVariant = "v";
  const incoming = I.read(I.baseline(p, d).text);
  incoming.parts.find(x => x.ref === "R1").x += 1;
  const {proposals: [move]} = MC.receive(p, d, incoming);
  WaffleVariants.setParts(p, "v", ["pR1"], {alternate: {def: "qfn", value: "10k"}});
  if (accept) MC.accept(p, d, move.id);
  const sent = I.changes(p, d);
  assert.equal(sent.stats.changed, 1);
  const part = I.read(sent.text).parts.find(x => x.ref === "R1");
  assert.equal(part.x, accept ? 11 : 10);
  assert.equal(part.height, 0.5);
  assert.equal(I.changes(p, d).stats.changed, 0);
  alt.footprint.shapes[0].points[0][0] -= 1;
  assert.equal(I.changes(p, d).stats.changed, 2, "both placements use the edited body");
}

// An older placement hash omits the fitted body. Upgrade it on the first
// changes export. Repeated occurrences share the same outline within that export.
{
  const p = mcadBoard(), d = p.documents[0];
  d.items.push({...d.items[0], id: "pR2", ref: "R2", x: 15});
  I.baseline(p, d);
  delete d.mcad.baseline.variant;
  d.mcad.baseline.objects.pR1 = "6b8d3620"; // R1 in the original baseline fixture
  let snap;
  assert.equal(I.changes(p, d, {snapshotResult: x => { snap = x; }}).stats.changed, 1);
  assert.equal(snap.index.get("pR1").body.outline, snap.index.get("pR2").body.outline);
  assert.equal(I.changes(p, d).stats.changed, 0);
}

// A dirty object needs one resend even if restored to its original coordinates.
{
  const p = mcadBoard(), d = p.documents[0], part = d.items.find(x => x.ref === "R1");
  const incoming = I.read(I.baseline(p, d).text);
  incoming.parts.find(x => x.ref === "R1").x += 1;
  part.x += 2;
  const {proposals: [move]} = MC.receive(p, d, incoming);
  MC.accept(p, d, move.id);
  assert.deepEqual(MC.compare(p, d, incoming), []);
  part.x = 10;
  const sent = I.changes(p, d);
  assert.equal(I.read(sent.text).parts.find(x => x.ref === "R1").x, 10);
  assert.equal(I.changes(p, d).stats.changed, 0);
}

// ---- the safe reader -----------------------------------------------------------------------------
{
  assert.throws(() => X.parse('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'), /document type declaration/);
  assert.throws(() => X.parse('<a>&lol;</a>'), /Undeclared entity/);
  assert.throws(() => X.parse('<a>AT&T</a>'), /bare &/);
  assert.equal(X.parse('<a b="&lt;&#65;&#x42;">x &amp; y<![CDATA[<z>]]></a>').text, "x & y<z>");
  assert.equal(X.parse('<a b="&lt;&#65;&#x42;"/>').attrs.b, "<AB");
  assert.throws(() => X.parse("<a>" + "x".repeat(2000) + "</a>", {limits: {bytes: 1000}}), /larger than/);
  assert.throws(() => X.parse("<a>".repeat(200) + "</a>".repeat(200)), /deeper than/);
  assert.throws(() => X.parse("<a><b></a>"), /Mismatched/);
  assert.throws(() => X.parse('<f:a xmlns:g="u"/>'), /Undeclared namespace/);
  // Other prefixes for the same namespaces read the same.
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text.replace(/foundation:/g, "fnd:").replace("xmlns:foundation=", "xmlns:fnd=");
  assert.deepEqual(MC.compare(p, d, I.read(text)), [], "prefix fnd: instead of foundation:");
  assert.throws(() => I.read("<html/>"), /not an IDX file/);
}

// ---- helpers that edit the XML like an MCAD tool would ----------------------------------------
function itemBlock(text, name, type) {
  const re = new RegExp('<foundation:Item id="(IT_\\d+)" geometryType="' + type + '">\\s*<foundation:Name>' + name + "</foundation:Name>[\\s\\S]*?</foundation:Item>");
  const m = re.exec(text); assert.ok(m, type + " " + name); return m;
}
function setValue(block, q, v) { return block.replace(new RegExp("(<" + q + ">\\s*<property:Value>)[^<]*"), "$1" + v); }
function setText(block, q, v) { return block.replace(new RegExp("(<" + q + ">)[^<]*"), "$1" + v); }
function mcadEdit(text) {
  // R1: moved to (12.5, 11) and rotated 90 degrees (Y up: ty = -11; theta = -90).
  let m = itemBlock(text, "R1", "COMPONENT"), b = m[0];
  b = setValue(setValue(b, "pdm:tx", 12.5), "pdm:ty", -11);
  b = setText(setText(setText(setText(b, "pdm:xx", 0), "pdm:xy", 1), "pdm:yx", -1), "pdm:yy", 0);
  text = text.replace(m[0], b);
  // U1: flipped back to the top at angle 0.
  m = itemBlock(text, "U1", "COMPONENT"); b = m[0];
  b = setText(setText(setText(setText(b, "pdm:xx", 1), "pdm:xy", 0), "pdm:yx", 0), "pdm:yy", 1);
  b = setValue(b.replace(/<property:Value>BOTTOM<\/property:Value>/, "<property:Value>TOP</property:Value>"), "pdm:zOffset", 1.6003);
  text = text.replace(m[0], b);
  // The board grows to 65 mm wide at the bottom-right corner (the point (60, -40) Y up).
  const cp = /<foundation:CartesianPoint id="(CP_\d+)" xsi:type="d2:EDMDCartesianPoint">\s*<d2:X>\s*<property:Value>60<\/property:Value>\s*<\/d2:X>\s*<d2:Y>\s*<property:Value>-40<\/property:Value>/.exec(text);
  text = text.replace(cp[0], cp[0].replace("<property:Value>60</property:Value>", "<property:Value>65</property:Value>"));
  // A new non-plated hole from MCAD, using the existing 3.2 mm hole body.
  const npth = /<foundation:Item id="(IT_\d+)">\s*<foundation:Name>NPTH 3.2<\/foundation:Name>/.exec(text)[1];
  const hole = `<foundation:Item id="SW_1" geometryType="HOLE_NON_PLATED"><foundation:Name>MH</foundation:Name><pdm:ItemType>assembly</pdm:ItemType>
<pdm:Identifier><foundation:SystemScope>SOLIDWORKS</foundation:SystemScope><foundation:Number>HOLE-77</foundation:Number><foundation:Version>1</foundation:Version><foundation:Revision>0</foundation:Revision><foundation:Sequence>0</foundation:Sequence></pdm:Identifier>
<pdm:ItemInstance id="SW_2"><pdm:Item>${npth}</pdm:Item><pdm:InstanceName><foundation:SystemScope>SOLIDWORKS</foundation:SystemScope><foundation:ObjectName>MH-77</foundation:ObjectName></pdm:InstanceName>
<pdm:Transformation><pdm:TransformationType>d2</pdm:TransformationType><pdm:xx>1</pdm:xx><pdm:xy>0</pdm:xy><pdm:yx>0</pdm:yx><pdm:yy>1</pdm:yy><pdm:tx><property:Value>30</property:Value></pdm:tx><pdm:ty><property:Value>-36</property:Value></pdm:ty></pdm:Transformation></pdm:ItemInstance></foundation:Item>`;
  // A new component keep-out 3 mm high (an enclosure rib).
  const keep = `<foundation:CartesianPoint id="SW_P1" xsi:type="d2:EDMDCartesianPoint"><d2:X><property:Value>45</property:Value></d2:X><d2:Y><property:Value>-2</property:Value></d2:Y></foundation:CartesianPoint>
<foundation:CartesianPoint id="SW_P2" xsi:type="d2:EDMDCartesianPoint"><d2:X><property:Value>50</property:Value></d2:X><d2:Y><property:Value>-2</property:Value></d2:Y></foundation:CartesianPoint>
<foundation:CartesianPoint id="SW_P3" xsi:type="d2:EDMDCartesianPoint"><d2:X><property:Value>50</property:Value></d2:X><d2:Y><property:Value>-8</property:Value></d2:Y></foundation:CartesianPoint>
<foundation:PolyLine id="SW_L" xsi:type="d2:EDMDPolyLine"><d2:Point>SW_P1</d2:Point><d2:Point>SW_P2</d2:Point><d2:Point>SW_P3</d2:Point><d2:Point>SW_P1</d2:Point></foundation:PolyLine>
<foundation:CurveSet2d id="SW_C" xsi:type="d2:EDMDCurveSet2d"><pdm:ShapeDescriptionType>GeometricModel</pdm:ShapeDescriptionType><d2:LowerBound><property:Value>0</property:Value></d2:LowerBound><d2:UpperBound><property:Value>3</property:Value></d2:UpperBound><d2:DetailedGeometricModelElement>SW_L</d2:DetailedGeometricModelElement></foundation:CurveSet2d>
<foundation:ShapeElement id="SW_S"><pdm:ShapeElementType>FeatureShapeElement</pdm:ShapeElementType><pdm:Inverted>false</pdm:Inverted><pdm:DefiningShape>SW_C</pdm:DefiningShape></foundation:ShapeElement>
<foundation:Item id="SW_I"><foundation:Name>Rib</foundation:Name><pdm:ItemType>single</pdm:ItemType><pdm:Shape>SW_S</pdm:Shape></foundation:Item>
<foundation:Item id="SW_K" geometryType="KEEPOUT_AREA_COMPONENT"><foundation:Name>Rib keep-out</foundation:Name><pdm:ItemType>assembly</pdm:ItemType>
<pdm:Identifier><foundation:SystemScope>SOLIDWORKS</foundation:SystemScope><foundation:Number>RIB-1</foundation:Number></pdm:Identifier>
<pdm:ItemInstance id="SW_KI"><pdm:Item>SW_I</pdm:Item></pdm:ItemInstance></foundation:Item>`;
  return text.replace("</foundation:Body>", hole + "\n" + keep + "\n</foundation:Body>").replace("CreatorSystem>Waffle<", "CreatorSystem>SOLIDWORKS<");
}

// ---- round trip: export, MCAD edit, import, accept, the board matches ---------------------------
let saved;
{
  const p = mcadBoard(), d = p.documents[0];
  const base = I.baseline(p, d, {date: DATE});
  const edited = mcadEdit(base.text);
  assert.deepEqual(I.validate(edited), [], "the edited file is still structurally valid");
  const design = I.read(edited);
  assert.equal(design.header.system, "SOLIDWORKS");
  const {batch, proposals} = MC.receive(p, d, design, {file: "from-mcad.idx", at: DATE});
  const kinds = proposals.map(x => x.kind + ":" + (x.ref || x.ident?.number || "")).sort();
  assert.deepEqual(kinds, ["hole-add:HOLE-77", "keepout-add:RIB-1", "outline:pcb1", "place:R1", "place:U1"], JSON.stringify(kinds));
  const r1 = proposals.find(x => x.ref === "R1");
  assert.deepEqual(r1.after, {x: 12.5, y: 11, angle: 90, side: "Top"});
  assert.match(r1.label, /R1 moved, rotated/);
  assert.equal(proposals.find(x => x.ref === "U1").after.side, "Top");
  // The preview applies everything to a copy; the board itself is untouched.
  const pv = MC.preview(p, d);
  assert.deepEqual(pv.errors, []);
  assert.equal(pv.doc.items.find(i => i.id === "pR1").x, 12.5); assert.equal(d.items.find(i => i.id === "pR1").x, 10);
  // Accept All places the components in one call, as the preview does, and ends as accepting each one does.
  const all = A.clone(p), place = WaffleBoardEdit.place, calls = [];
  globalThis.WaffleBoardEdit = {...WaffleBoardEdit, place: (doc, project, moves) => { calls.push(moves.length); return place(doc, project, moves); }};
  try {
    const refused = [], {accepted} = MC.acceptAll(all, all.documents[0], [...proposals.map(x => x.id), "none"], (e, id) => refused.push(id));
    assert.deepEqual([accepted, refused], [proposals.map(x => x.id), ["none"]]);
    MC.preview(p, d);
  } finally { globalThis.WaffleBoardEdit = {...WaffleBoardEdit, place}; }
  assert.deepEqual(calls, [2, 2]);
  // A baseline of 0.8.8 does not say which outlines were sent from the bottom. The first side change accepted notes it, so
  // the same file read again proposes nothing.
  {
    const q = A.clone(p), e = q.documents[0]; assert.deepEqual(e.mcad.baseline.below, ["pU1"]); delete e.mcad.baseline.below;
    MC.acceptAll(q, e, proposals.map(x => x.id), err => { throw err; });
    assert.deepEqual(e.mcad.baseline.below, ["pU1"]); assert.notEqual(e.items.find(i => i.id === "pU1").layer, "Bottom");
    assert.deepEqual(MC.compare(q, e, I.read(edited)).map(x => x.label), []);
  }
  // Accept each one (in the editor, each is one undo step).
  for (const x of proposals) MC.accept(p, d, x.id);
  const R1 = d.items.find(i => i.id === "pR1"), U1 = d.items.find(i => i.id === "pU1");
  assert.equal(R1.x, 12.5); assert.equal(R1.y, 11); assert.equal(R1.angle, 90);
  assert.equal(U1.layer, undefined, "U1 is on the top again"); assert.equal(U1.x, 40);
  // The file has U1's outline as the board draws it, with Y up on its own side: unturned on the top it is that outline turned
  // over top to bottom. Pad 1, at -1.4, -0.75 of the footprint, ends there.
  const pin1 = Waffle.pins(U1, p.library.find(x => x.id === U1.def), "pcb").find(q => q.number === "1").at;
  assert.ok(Math.hypot(pin1[0] - (40 - 1.4), pin1[1] - (12 + .75)) < 1e-6, "U1 stands where MCAD turned it: " + pin1);
  assert.ok(d.outline.some(q => Math.abs(q[0] - 65) < 1e-6 && Math.abs(q[1] - 40) < 1e-6), "outline corner moved");
  assert.equal(d.boardShape.cutouts.length, 1, "the cutout stays");
  const hole = d.items.find(i => i.kind === "pad" && i.x === 30 && i.y === 36);
  assert.ok(hole && hole.drill === 3.2 && hole.plated === false, "the MCAD hole is on the board");
  const rib = d.items.find(i => i.mcadKind === "component" && i.id !== "k1");
  assert.deepEqual(rib.mcadZ, [0, 3]); assert.equal(rib.layer, "Keepout");
  assert.deepEqual(d.mcad.ids[hole.id], {s: "SOLIDWORKS", n: "HOLE-77"}, "identity: MCAD's id maps to the new Waffle hole");
  const shape = b => JSON.stringify([b.items.map(({id, def, ...i}) => i), b.outline, b.boardShape]), other = all.documents[0], left = MC.changesSince(other, MC.snapshot(all, other));
  assert.equal(shape(other), shape(d));
  assert.deepEqual([left.added.length, left.changed.length, left.removed.length], [0, 0, 0], "accepted together: MCAD's state too");
  // The board now matches MCAD: reading the edited file again proposes nothing.
  assert.deepEqual(MC.compare(p, d, I.read(edited)).map(x => x.label), []);
  // Nor does it once U1 is turned over here and back by the file: MCAD still has the outline it was sent.
  {
    const q = A.clone(p), e = q.documents[0], u = e.items.find(i => i.id === "pU1"), stands = JSON.stringify(u), same = () => JSON.stringify({...u, def: undefined}) === JSON.stringify({...JSON.parse(stands), def: undefined});
    WaffleBoardEdit.flip(e, q, ["pU1"]); assert.ok(!same());
    const [back, ...none] = MC.receive(q, e, I.read(edited)).proposals; assert.deepEqual([back.ref, none], ["U1", []]);
    MC.accept(q, e, back.id); assert.ok(same(), JSON.stringify(u) + " for " + stands);
    // Sent again, the outline is the one of the side U1 is on now.
    I.baseline(q, e, {date: DATE}); assert.deepEqual(e.mcad.baseline.below, []); assert.deepEqual(MC.compare(q, e, I.read(I.baseline(q, e, {date: DATE}).text)).map(x => x.label), []);
  }
  // And the changes since the baseline are not echoed back: everything accepted is MCAD's state already.
  const ch = MC.changesSince(d, MC.snapshot(p, d));
  assert.deepEqual([ch.added.length, ch.changed.length, ch.removed.length], [0, 0, 0], JSON.stringify(ch));
  // A new baseline names the MCAD hole by MCAD's identifier.
  const again = I.baseline(p, d, {date: DATE, record: false}).text;
  assert.ok(again.includes("<foundation:Number>HOLE-77</foundation:Number>") && again.includes("<foundation:SystemScope>SOLIDWORKS</foundation:SystemScope>"));
  // The response: all accepted.
  const resp = I.response(p, d, {date: DATE, batch});
  assert.deepEqual(resp.problems, []); assert.equal(resp.stats.accepted, 5); assert.equal(resp.stats.rejected, 0);
  assert.equal((resp.text.match(/<computational:Accepted>true</g) || []).length, 5);
  const back = I.read(resp.text);
  assert.equal(back.kind, "response"); assert.equal(back.responses.length, 5);
  saved = require("../support/native-cad.cjs").nativeRoundTrip(p);
}

// ---- reject flow ------------------------------------------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  const edited = mcadEdit(I.baseline(p, d, {date: DATE}).text);
  const {proposals} = MC.receive(p, d, I.read(edited), {file: "x.idx"});
  const r1 = proposals.find(x => x.ref === "R1"), hole = proposals.find(x => x.kind === "hole-add");
  MC.reject(p, d, r1.id, "R1 must stay by the connector");
  MC.accept(p, d, hole.id);
  assert.throws(() => MC.accept(p, d, r1.id), /already rejected/);
  assert.equal(d.items.find(i => i.id === "pR1").x, 10, "a rejected move is not applied");
  const resp = I.response(p, d, {date: DATE});
  assert.equal(resp.stats.accepted, 1); assert.equal(resp.stats.rejected, 1);
  assert.match(resp.text, /<computational:Accepted>false<\/computational:Accepted>\s*<computational:Comment>R1 must stay by the connector/);
  // Still pending: outline, U1, keep-out.
  assert.equal(MC.pending(d).length, 3);
  assert.equal(MC.status(p, d).inbox.rejected, 1);
  // The rejected move is still a difference, so a new change set does not hide it.
  assert.equal(MC.compare(p, d, I.read(edited)).filter(x => x.ref === "R1").length, 1);
}

// ---- incremental changes (SendChanges) -----------------------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  assert.throws(() => I.changes(p, d, {date: DATE}), /baseline first/);
  I.baseline(p, d, {date: DATE});
  d.items.find(i => i.id === "pR1").x = 14;
  d.items = d.items.filter(i => i.id !== "h2");
  d.items.push({id: "h9", kind: "pad", number: "", x: 30, y: 5, w: 2, h: 2, drill: 2, shape: "round", layer: "Multi", net: "", plated: false});
  const c = I.changes(p, d, {date: DATE});
  assert.deepEqual(c.problems, []);
  assert.deepEqual([c.stats.added, c.stats.changed, c.stats.removed, c.stats.sequence], [1, 1, 1, 2]);
  assert.match(c.text, /EDMDProcessInstructionSendChanges/);
  assert.equal((c.text.match(/<computational:Changes>/g) || []).length, 3);
  assert.match(c.text, /<foundation:Number>pR1<\/foundation:Number>\s*<foundation:Version>2</, "the changed component is version 2");
  // Read as MCAD would: one changed component, one new hole, one deleted hole.
  const des = I.read(c.text);
  assert.equal(des.kind, "changes"); assert.equal(des.parts.length, 1); assert.equal(des.holes.length, 1); assert.deepEqual(des.removed.map(r => r.number), ["h2"]);
  assert.equal(d.mcad.baseline.seq, 2);
  const none = I.changes(p, d, {date: DATE});
  assert.deepEqual([none.stats.added, none.stats.changed, none.stats.removed], [0, 0, 0], "nothing new since the last change set");
  // A change set received from MCAD: only its listed items count, removals are proposed.
  const fromMcad = c.text.replace(/<foundation:Number>pR1<\/foundation:Number>/g, "<foundation:Number>pR1</foundation:Number>");
  d.items.find(i => i.id === "pR1").x = 10; d.items.push({id: "h2", kind: "pad", number: "", x: 56, y: 36, w: 4, h: 4, drill: 3, shape: "round", layer: "Multi", net: "GND"});
  d.items = d.items.filter(i => i.id !== "h9");
  const props = MC.compare(p, d, I.read(fromMcad)).map(x => x.kind).sort();
  assert.deepEqual(props, ["hole-add", "hole-remove", "place"]);
}

// ---- the identity map survives save and load -------------------------------------------------------
{
  const p = saved;
  A.validate(p);
  const d = p.documents[0];

  MC.validate(d.mcad);
  const hole = d.items.find(i => i.kind === "pad" && i.x === 30 && i.y === 36);
  assert.deepEqual(d.mcad.ids[hole.id], {s: "SOLIDWORKS", n: "HOLE-77"});
  assert.equal(d.mcad.inbox.filter(x => x.status === "accepted").length, 5);
  // MCAD moves its hole: matched by identifier, not position.
  const moved = I.baseline(p, d, {date: DATE}).text.replace(/(<foundation:Number>HOLE-77<\/foundation:Number>[\s\S]*?<pdm:tx>\s*<property:Value>)30</, "$131<");
  const props = MC.compare(p, d, I.read(moved));
  assert.equal(props.length, 1); assert.equal(props[0].kind, "hole-change"); assert.equal(props[0].key, hole.id);
  const unconfigured = require("../support/native-cad.cjs").nativeRoundTrip(mcadBoard());
  assert.equal(unconfigured.documents[0].mcad, undefined, "reading a board without MCAD state does not manufacture it");
  assert.throws(() => MC.validate({version: 1, inbox: [{id: 3}]}), /Invalid MCAD/);
}
// The import path rejects an ambiguous outline point before building geometry.
{
  const golden = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/baseline.idx"), "utf8");
  const point = /<foundation:CartesianPoint id="CP_1"[^>]*>[\s\S]*?<\/foundation:CartesianPoint>/;
  assert.ok(point.test(golden));
  const duplicate = golden.replace(point, node => node + "\n" + node.replace("<property:Value>0<", "<property:Value>9<"));
  assert.equal(I.read(golden).board.outline[0][0], 0);
  assert.throws(() => I.read(duplicate), /Duplicate IDX id CP_1/);
}
// A slot is its stadium outline (two semicircles), not a circle of its width, and reads back as the slot.
{
  const p = mcadBoard(), d = p.documents[0];
  d.items.push({id: "s1", kind: "pad", number: "", x: 10, y: 30, w: 4, h: .8, drill: .8, slotLength: 4, shape: "round", layer: "Multi", net: "", plated: false},
    {id: "s2", kind: "pad", number: "", x: 50, y: 20, w: 4, h: .8, drill: .8, slotLength: 4, slotAngle: 30, shape: "round", layer: "Multi", net: "", plated: false});
  const r = I.baseline(p, d, {date: DATE, record: false});
  assert.deepEqual(r.problems, []);
  assert.doesNotMatch(r.text, /<d2:Diameter>\s*<property:Value>0\.8</, "no 0.8 mm circle");
  assert.match(r.text, /<foundation:Name>NPTH 0\.8 x 4<\/foundation:Name>/);
  const read = I.read(r.text), holes = read.holes.filter(h => h.slot);
  assert.equal(holes.length, 2); assert.ok(!read.notes.length, read.notes.join("\n"));
  for (const h of holes) {
    near(h.d, .8, 1e-6, "slot width"); near(Math.hypot(h.slot[1][0] - h.slot[0][0], h.slot[1][1] - h.slot[0][1]) + h.d, 4, 1e-4, "slot length");
  }
  const turned = holes.find(h => Math.abs(h.x - 50) < 1e-6), dx = turned.slot[1][0] - turned.slot[0][0], dy = turned.slot[1][1] - turned.slot[0][1];
  near(Math.abs(dy / dx), Math.tan(30 * Math.PI / 180), 1e-4, "slot axis");
  near(turned.y, 20, 1e-6);
  assert.deepEqual(MC.compare(p, d, read), []);

  // MCAD changes a slot's length and angle, and adds a new slot: compare proposes slot changes/additions and apply preserves slot geometry.
  const s1Id = MC.identOf(d, "s1").number, s2Id = MC.identOf(d, "s2").number;
  const edited = {
    source: "idx", kind: "changes", full: false, parts: [], keepouts: [], removed: [], responses: [], notes: [], board: null, header: {},
    holes: [
      {ident: {scope: MC.SCOPE, number: s1Id}, x: 10, y: 30, d: .8, plated: false, slot: [[7.5, 30], [12.5, 30]]},
      {ident: {scope: MC.SCOPE, number: s2Id}, x: 50, y: 20, d: .8, plated: false, slot: [[50, 18.4], [50, 21.6]]},
      {ident: {scope: "mcad", number: "NEW_SLOT"}, x: 30, y: 15, d: 1.0, plated: true, slot: [[28, 15], [32, 15]]}
    ]
  };
  const props = MC.compare(p, d, edited);
  assert.deepEqual(props.map(x => x.kind), ["hole-change", "hole-change", "hole-add"]);
  assert.ok(props[0].after.slot && props[1].after.slot && props[2].after.slot);
  for (const pr of props) MC.apply(p, d, pr);
  const pad1 = d.items.find(i => i.id === "s1"), pad2 = d.items.find(i => i.id === "s2"), pad3 = d.items.find(i => i.id === props[2].created);
  near(pad1.slotLength, 5.8, 1e-4, "slot length updated");
  near(Waffle.drillCore(pad2, [pad2.x, pad2.y], pad2.angle)[0][0], 50, 1e-4, "slot rotated to 90 deg");
  near(pad3.slotLength, 5.0, 1e-4, "new slot imported as slot");
  assert.equal(pad3.shape, "oval");
  assert.deepEqual(MC.compare(p, d, I.read(I.baseline(p, d, {date: DATE, record: false}).text)), []);

  // Rect pads (tall rect without slotAngle, and rect with slotAngle) keep copper aligned with slot axis on change.
  const rp = {id: "rp1", kind: "pad", number: "1", x: 20, y: 20, w: 1.6, h: 4.0, drill: 0.8, shape: "rect", layer: "Multi", net: ""};
  const sp = {id: "sp1", kind: "pad", number: "2", x: 35, y: 20, w: 4.0, h: 1.6, drill: 0.8, slotLength: 3.0, slotAngle: 0, angle: 0, shape: "rect", layer: "Multi", net: ""};
  d.items.push(rp, sp);
  const rpId = MC.identOf(d, "rp1").number, spId = MC.identOf(d, "sp1").number;
  const rProps = MC.compare(p, d, {
    source: "idx", kind: "changes", full: false, parts: [], keepouts: [], removed: [], responses: [], notes: [], board: null, header: {},
    holes: [
      {ident: {scope: MC.SCOPE, number: rpId}, x: 20, y: 20, d: 0.8, plated: true, slot: [[20, 18.8], [20, 21.2]]},
      {ident: {scope: MC.SCOPE, number: spId}, x: 35, y: 20, d: 0.8, plated: true, slot: [[35, 18.9], [35, 21.1]]}
    ]
  });
  for (const pr of rProps) MC.apply(p, d, pr);
  assert.ok(rp.w >= rp.slotLength && rp.angle === 90 && rp.slotAngle == null, "tall rect converted to slot aligns pad.w with pad.angle");
  assert.ok(sp.w >= sp.slotLength && sp.angle === 90 && sp.slotAngle === 0, "rotated rect with slotAngle rotates copper with slot");
}

// ---- an unchanged round board or cutout (an EDMDCircleCenter) proposes nothing, r 1 to 500 mm --------
{
  const BS = WaffleBoardShape, square = s => [BS.line([0, 0], [s, 0]), BS.line([s, 0], [s, s]), BS.line([s, s], [0, s]), BS.line([0, s], [0, 0])];
  for (const r of [1, 2, 5, 10, 17, 20, 33, 40, 60, 100, 500]) for (const round of ["cutout", "outline"]) {
    const p = mcadBoard(), d = p.documents[0];
    d.items = d.items.filter(i => !["part", "graphic", "pad"].includes(i.kind));
    const circle = [BS.arc([600, 600], round === "cutout" ? r : r + 30, 0, 360, true)];
    BS.apply(d, round === "cutout" ? {contour: square(1200), cutouts: [circle]} : {contour: circle, cutouts: []}, "test");
    const text = I.baseline(p, d, {date: DATE}).text;
    assert.match(text, /EDMDCircleCenter/, "a full circle is written as a circle");
    const des = I.read(text), ring = round === "cutout" ? des.board.cutouts[0] : des.board.outline;
    const gaps = ring.map((q, i) => Math.hypot(ring[(i + 1) % ring.length][0] - q[0], ring[(i + 1) % ring.length][1] - q[1]));
    near(Math.max(...gaps), Math.min(...gaps), 1e-6, "round " + round + " r " + r + ": evenly spaced, no vertex lost");
    assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "round " + round + " r " + r + " round trip");
  }
}

// ---- a change file speaks only of its own objects ----------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  I.baseline(p, d, {date: DATE});
  const part = (key, x) => ({ident: {scope: "ATRIUM", number: key, version: 2}, ref: null, x, y: 10, angle: 0, side: "Top"});
  const send = (kind, o = {}) => MC.receive(p, d, {source: "idx", kind, full: kind === "baseline", parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [], ...o}, {file: kind});
  const waiting = () => MC.pending(d).map(x => (x.key || x.ident.number) + "@" + x.after?.x);
  send("changes", {parts: [part("pR1", 12)], holes: [{ident: {scope: "MCAD", number: "h9", version: 1}, x: 30, y: 5, d: 2, plated: false}]});
  assert.deepEqual(waiting(), ["pR1@12", "h9@30"]);
  send("changes", {parts: [{...part("pU1", 42), y: 12, angle: 90, side: "Bottom"}]});
  assert.deepEqual(waiting(), ["pR1@12", "h9@30", "pU1@42"], "another object's change leaves the first waiting");
  send("response", {responses: [{ident: {scope: "ATRIUM", number: "pJ1"}, accepted: true, comment: ""}]});
  assert.equal(waiting().length, 3, "a response answers, it proposes nothing");
  send("changes", {parts: [part("pR1", 13)]});
  assert.deepEqual(waiting(), ["h9@30", "pU1@42", "pR1@13"], "a newer change of the same object replaces the older");
  send("changes", {parts: [part("pR1", 10)]});
  assert.deepEqual(waiting(), ["h9@30", "pU1@42"], "MCAD put it back: nothing is left to decide");
  // An edit made here after the import is allowed to be overwritten, and is pointed out.
  assert.deepEqual([...MC.changedHere(p, d)], []);
  d.items.find(i => i.id === "pU1").x = 41;
  assert.deepEqual([...MC.changedHere(p, d)], [MC.pending(d).find(x => x.key === "pU1").id]);
  send("baseline", {parts: MC.snapshot(p, d).parts.map(x => ({ident: null, ref: x.ref, x: x.x, y: x.y, angle: x.angle, side: x.side}))});
  assert.deepEqual(waiting().filter(x => /^(pU1|h9)/.test(x)), [], "a whole board replaces everything");
}
// ---- pin and via holes that were sent once stay in the exchange ----------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  d.items.push({id: "v1", kind: "via", x: 25, y: 35, diameter: .6, drill: .3, net: "GND"});
  const own = I.baseline(p, d, {date: DATE, pinHoles: true, vias: true});
  assert.ok(MC.compare(p, d, I.read(own.text)).every(x => x.kind === "info"), "our own file proposes no hole");
  const now = MC.status(p, d).changes_since_baseline;
  assert.deepEqual([now.added, now.changed, now.removed], [0, 0, 0]);
  d.items.find(i => i.id === "pR1").x = 11;
  const {stats} = I.changes(p, d, {date: DATE});
  assert.deepEqual([stats.added, stats.changed, stats.removed], [0, 1, 0]);
  assert.deepEqual([d.mcad.baseline.pinHoles, d.mcad.baseline.vias], [true, true]);
  I.baseline(p, d, {date: DATE});
  assert.ok(!("pinHoles" in d.mcad.baseline) && !("vias" in d.mcad.baseline));
}
// ---- accepted areas keep out what they are for -----------------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], square = x => [[x, 2], [x + 3, 2], [x + 3, 5], [x, 5]];
  const kinds = ["component", "keepin", "via", "route", "other"];
  const {proposals} = MC.receive(p, d, {source: "idx", kind: "changes", full: false, keepouts: kinds.map((kind, i) => ({ident: {scope: "MCAD", number: kind, version: 1}, kind, points: square(2 + 5 * i), z0: 0, z1: null}))});
  const made = Object.fromEntries(proposals.map(x => [x.after.kind, (MC.accept(p, d, x.id), d.items.at(-1))]));
  assert.deepEqual(kinds.map(k => made[k].keepoutRestrictions), [0, 0, 1, undefined, undefined]);
  assert.ok(!Waffle.keepoutBlocks(made.keepin, "copper") && !Waffle.keepoutBlocks(made.via, "track") && Waffle.keepoutBlocks(made.via, "via") && Waffle.keepoutBlocks(made.route, "copper"));
  // One drawn here keeps what it blocks when MCAD only reshapes it.
  const k1 = d.items.find(i => i.id === "k1");
  MC.apply(p, d, {kind: "keepout-change", key: "k1", after: {points: square(30), kind: "component", z0: 0, z1: 2.5}});
  assert.ok(!("keepoutRestrictions" in k1));
  MC.apply(p, d, {kind: "keepout-change", key: "k1", after: {points: square(30), kind: "keepin", z0: 0, z1: 2.5}});
  assert.equal(k1.keepoutRestrictions, 0);
}
// ---- exact arcs, xs:boolean 1, versions, notes, another board ---------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], BS = WaffleBoardShape, q = mcadBoard(), e = q.documents[0];
  BS.apply(e, {contour: [BS.line([0, 0], [57, 0]), BS.arc([57, 3], 3, 90, 0, false), BS.line([60, 3], [60, 40]), BS.line([60, 40], [0, 40]), BS.line([0, 40], [0, 0])],
    cutouts: [d.boardShape.cutouts[0], [BS.arc([45, 20], 2, 0, 360, true)], MC.slotContour([10, 35], [14, 35], 2)]}, "test");
  const text = I.baseline(q, e, {date: DATE}).text.replaceAll("<pdm:Inverted>true<", "<pdm:Inverted>1<");
  const [out] = MC.compare(p, d, I.read(text)), cut = JSON.stringify(d.boardShape.cutouts[0]);
  assert.equal(out.kind, "outline");
  MC.apply(p, d, out);
  const radii = c => c.filter(g => g.kind === "arc").map(g => Math.round(g.r * 1e5) / 1e5);
  assert.deepEqual([d.boardShape.contour, ...d.boardShape.cutouts].map(radii), [[3], [], [2], [1, 1]]);
  assert.equal(JSON.stringify(d.boardShape.cutouts[0]), cut);
}
{
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text;
  const say = change => { const des = I.read(text); change(des); return MC.compare(p, d, des).map(x => x.kind + ": " + x.label); };
  assert.match(say(x => { x.board.thickness = .8; }).join("|"), /^info: MCAD has a board thickness of 0\.8 mm; this board is 1\.6 mm[^|]*$/);
  assert.match(say(x => { x.parts[0].height = 9; }).join("|"), /^info: MCAD has another component height: R1 0\.5 → 9 mm[^|]*$/);
  assert.match(say(x => { x.keepouts.find(k => k.kind === "route").layer = "Bottom"; }).join("|"), /^info: MCAD has keep-out \(route\) on Bottom, not Top[^|]*$/);
  assert.match(say(x => { x.parts.shift(); }).join("|"), /^info: MCAD's file does not have R1[^|]*$/);
  // The version after MCAD's is one more than MCAD's.
  MC.receive(p, d, {source: "idx", kind: "changes", full: false, parts: [{ident: {scope: "ATRIUM", number: "pR1", version: 5}, ref: "R1", x: 12, y: 10, angle: 0, side: "Top"}]});
  MC.accept(p, d, MC.pending(d)[0].id);
  d.items.find(i => i.id === "pR1").x = 14;
  const sent = [...I.changes(p, d, {date: DATE}).text.matchAll(/<foundation:Number>pR1<\/foundation:Number>\s*<foundation:Version>(\d+)</g)].map(m => +m[1]);
  assert.deepEqual(sent.sort(), [5, 6]);
  const other = mcadBoard().documents[0];
  other.id = "pcb2"; other.items = other.items.filter(i => i.id === "h1").map(i => ({...i, id: "zz"})); p.documents.push(other);
  // The file names its board: another one of the project, one of another project, or none in a file with plain "board" (0.8.7).
  const said = (project, t) => { const list = MC.compare(project, other, I.read(t)); return [list[0].label, new Set(list.filter(x => x.kind !== "info").map(x => x.board))]; };
  other.name = "Second";
  assert.deepEqual(said(p, text), ["This file was made for the board Board, not for this one.", new Set(["Board"])]);
  // The outline alone, of a board nobody here knows: only the document says so. A copy goes on with its original's exchange.
  const bare = {...I.read(text), full: false, kind: "changes", parts: [], holes: [], keepouts: []}, nowhere = mcadBoard(), here = nowhere.documents[0];
  here.id = "elsewhere"; bare.board = {...bare.board, outline: bare.board.outline.map(([x, y]) => [x === 0 ? -3 : x, y]), contour: null};
  assert.match(offers(nowhere, here, bare), /^This file was made for the board Board, not for this one\.\|Board outline changed/);
  I.baseline(nowhere, here, {date: DATE}); here.mcad.baseline.board = "pcb1";
  assert.match(offers(nowhere, here, bare), /^Board outline changed/);
  const alone = {...p, documents: [other]}, old = text.replace("<foundation:Number>pcb1<", "<foundation:Number>board<").replace(/<foundation:UserProperty [^>]*>(?:(?!<\/foundation:UserProperty>)[\s\S])*DOCUMENT_ID[\s\S]*?<\/foundation:UserProperty>/, "");
  assert.deepEqual(said(alone, text)[0], "This file was made for the board Board, not for this one.");
  assert.match(said(alone, old)[0], /may belong to another board/);
  assert.deepEqual(said(p, old)[1], new Set(["Board"]), "its objects are on that board");
}
// ---- thousands of mapped identifiers and equal designators are matched without a scan for each -------
{
  const N = 4000, p = mcadBoard(), d = p.documents[0], at = i => [1 + (i % 100) * .5, 1 + Math.floor(i / 100) * .4];
  d.items = Array.from({length: N}, (_, i) => ({id: "r" + i, kind: "part", def: "res", ref: "REF**", x: at(i)[0], y: at(i)[1], angle: 0}));
  const ids = MC.store(d).ids = {}, holes = [];
  for (let i = 0; i < N; i++) {
    d.items.push({id: "h" + i, kind: "pad", number: "", x: at(i)[0] + .2, y: at(i)[1], w: .3, h: .3, drill: .3, shape: "round", layer: "Multi", net: "", plated: false});
    ids["h" + i] = {s: "MCAD", n: "H" + i}; holes.push({ident: {scope: "MCAD", number: "H" + i}, x: at(i)[0] + .2, y: at(i)[1], d: .3, plated: false});
  }
  const parts = MC.snapshot(p, d).parts.map(x => ({ident: null, ref: x.ref, x: x.x + .01, y: x.y, angle: x.angle, side: x.side})).reverse();
  const hypot = Math.hypot; let calls = 0;
  Math.hypot = (...a) => { calls++; return hypot(...a); };
  const out = MC.compare(p, d, {source: "idx", kind: "changes", parts, holes});
  Math.hypot = hypot;
  assert.equal(out.length, N);
  assert.ok(out.every(x => x.kind === "place" && Math.abs(x.after.x - x.before.x - .01) < 1e-9), "each part takes the one beside it");
  assert.ok(calls < 60 * N, "distance checks: " + calls);
}
// ---- a number that no board can hold is named, never proposed ----------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text, far = {ident: null, x: 1e9, y: 0, d: 1, plated: false};
  const file = I.read(text.replace(/(<pdm:tx>\s*<property:Value>)10(<)/, "$11e9$2"));
  assert.equal(file.parts.filter(x => x.x === 1e9).length, 1);
  const keepouts = [{ident: null, kind: "component", points: [[0, 0], [1e308, 0], [0, 5]], z0: 0, z1: null}];
  const {proposals} = MC.receive(p, d, {...file, holes: [...file.holes, far], keepouts: [...file.keepouts, ...keepouts]});
  assert.deepEqual(proposals.map(x => [x.kind, /^MCAD states a position or size that no board can hold: .* \(not applied\)\.$/.test(x.label)]), [["info", true], ["info", true], ["info", true]]);
  A.validate(p);
}
// ---- a change file without identifiers, read again -----------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], square = [[2, 2], [4, 2], [4, 4], [2, 4]];
  const send = (o = {}) => MC.receive(p, d, {source: "idx", kind: "changes", full: false, parts: [{ident: null, ref: "R1", x: 12, y: 10, angle: 0, side: "Top"}],
    holes: [{ident: null, x: 30, y: 5, d: 2, plated: false}], keepouts: [{ident: null, kind: "component", points: square, z0: 0, z1: null}], ...o});
  const waiting = () => MC.pending(d).map(x => x.kind);
  for (let i = 0; i < 3; i++) send();
  assert.deepEqual(waiting(), ["place", "hole-add", "keepout-add"]);
  send({parts: [], keepouts: [], holes: [{ident: null, x: 30, y: 9, d: 2, plated: false}]});
  assert.deepEqual(waiting(), ["place", "hole-add", "keepout-add", "hole-add"], "another hole leaves the first waiting");
  send({parts: [{ident: null, ref: "R1", x: 10, y: 10, angle: 0, side: "Top"}], holes: [], keepouts: []});
  assert.deepEqual(waiting(), ["hole-add", "keepout-add", "hole-add"], "the part is back in place");
  // One moved or resized still overlaps the hole it was.
  const hole = (x, y, d = 2) => ({parts: [], keepouts: [], holes: [{ident: null, x, y, d, plated: false}]});
  send(hole(30.5, 5)); send(hole(30.5, 9, 3));
  assert.deepEqual(MC.pending(d).filter(x => x.kind === "hole-add").map(x => [x.after.x, x.after.y, x.after.d]), [[30.5, 5, 2], [30.5, 9, 3]]);
  // An outline put back takes its proposal along, with or without an identifier.
  const board = {...I.read(I.baseline(p, d, {date: DATE, record: false}).text).board, ident: null}, offered = b => { send({parts: [], holes: [], keepouts: [], board: b}); return waiting().includes("outline"); };
  assert.deepEqual([offered({...board, outline: board.outline.map(([x, y]) => [x, y > 39 ? 42 : y]), contour: null}), offered(board)], [true, false]);
}
// ---- an export that was not recorded, read again: the file says how its outlines lie, not the baseline --------
{
  const p = mcadBoard(), d = p.documents[0];
  I.baseline(p, d, {date: DATE}); WaffleBoardEdit.flip(d, p, ["pR1"]);
  for (const record of [false, true]) assert.equal(offers(p, d, I.read(I.baseline(p, d, {date: DATE, record}).text)), "");
}
// ---- a component that MCAD moves takes its own holes along ---------------------------------------------
{
  const over = {x: 20, y: 33, angle: 30, layer: "Bottom"};
  for (const [to, mode, ids, own] of [[{x: 45.5}, "changes", true], [{x: 45.5, angle: 90}, "baseline", true], [over, "baseline", false], [over, "baseline", false, true], [over, "changes", true, true]]) {
    const p = mcadBoard(), d = p.documents[0], j = d.items.find(i => i.id === "pJ1"), label = JSON.stringify([to, mode, ids, own]);
    delete j.locked; I.baseline(p, d, {date: DATE, pinHoles: true});
    const q = A.clone(p), {layer, ...place} = to; if (layer) WaffleBoardEdit.flip(q.documents[0], q, ["pJ1"]);
    Object.assign(q.documents[0].items.find(i => i.id === "pJ1"), place);
    const file = I.read(I[mode](q, q.documents[0], {date: DATE, pinHoles: true, record: false}).text);
    // MCAD turns over the outline it was sent, not the one a flip here makes: half a turn apart. Another copy of the project
    // (own) sends the one the flip there made.
    if (layer && !own) { const j1 = file.parts.find(x => x.ref === "J1"); j1.angle += 180; delete j1.drawn; }
    if (!ids) for (const x of [...file.parts, ...file.holes, ...file.keepouts]) x.ident = null;
    const got = () => MC.receive(p, d, file).proposals.map(x => x.kind + ":" + x.key), holes = d.items.length;
    assert.deepEqual(got(), ["place:pJ1"], label);
    MC.accept(p, d, MC.pending(d)[0].id);
    assert.deepEqual([d.items.length, MC.status(p, d).changes_since_baseline], [holes, {added: 0, changed: 0, removed: 0}], label + ": nothing is left to send");
    assert.deepEqual(got(), [], label + ": the same file again");
    if (own) { const at = doc => { const i = doc.items.find(i => i.id === "pJ1"); return [i.layer, i.x, i.y, i.angle]; }; assert.deepEqual(at(d), at(q.documents[0]), label + ": both copies agree"); }
  }
  // MCAD moved the component alone: its holes still go out with the next change set.
  const p = mcadBoard(), d = p.documents[0];
  delete d.items.find(i => i.id === "pJ1").locked; I.baseline(p, d, {date: DATE});
  MC.receive(p, d, {source: "idx", kind: "changes", full: false, parts: [{ident: {scope: "ATRIUM", number: "pJ1", version: 2}, ref: "J1", x: 45.5, y: 32, angle: 180, side: "Top"}]});
  MC.accept(p, d, MC.pending(d)[0].id);
  assert.equal(MC.status(p, d).changes_since_baseline.changed, 1);
}
// ---- an object edited here since the export is a conflict to review ------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], item = id => d.items.find(i => i.id === id);
  const file = I.read(I.baseline(p, d, {date: DATE}).text), part = (number, x) => ({...file.parts.find(o => o.ident.number === number), x});
  item("pR1").x = 14; d.items.push({...item("h1"), id: "h9", x: 30, y: 5});
  file.parts = [part("pR1", 10), part("pU1", 41), part("pJ1", 45)];
  MC.receive(p, d, file);
  assert.deepEqual(MC.pending(d).map(x => [x.key, !!x.unsent]).sort(), [["h9", true], ["pR1", true], ["pU1", false]]);
  assert.equal(item("pR1").x, 14, "nothing is applied before the decision");
  // The review compares the boards, not the exchange record.
  assert.equal(JSON.stringify(MC.preview(p, d).doc.mcad), JSON.stringify(d.mcad));
}
// ---- new holes without identifiers replace waiting ones one to one, the closest first -------------------
{
  const H = (x, d, o) => ({ident: null, x, y: 5, d, plated: false, ...o}), slot = H(32.5, 2, {slot: [[31, 5], [34, 5]]}), named = (h, number) => ({...h, ident: {scope: "MCAD", number}});
  const after = (files, between = () => {}) => {
    const p = mcadBoard(), d = p.documents[0];
    files.forEach((holes, i) => { if (i) between(p, d); MC.receive(p, d, {source: "idx", kind: "changes", full: false, parts: [], keepouts: [], holes}); });
    return MC.pending(d).map(x => (x.after.slot ? "slot " : "") + x.after.x + "/" + x.after.d).sort();
  };
  for (const [name, files, left] of [
    ["a keyhole, its round repeated", [[H(30, 4), slot], [H(30, 4)]], ["30/4", "slot 32.5/2"]],
    ["a keyhole, its round moved", [[H(30, 4), slot], [H(30.5, 4)]], ["30.5/4", "slot 32.5/2"]],
    ["a keyhole, its round repeated twice", [[H(30, 4), slot], [H(30, 4)], [H(30, 4)]], ["30/4", "slot 32.5/2"]],
    ["a keyhole, its round under an identifier", [[named(H(30, 4), "7"), slot], [named(H(30, 4), "7")]], ["30/4", "slot 32.5/2"]],
    ["a hole inside another", [[H(30, 6), H(31, 3)], [H(31, 3)]], ["30/6", "31/3"]],
    ["the outer hole resized", [[H(30, 6), H(31, 3)], [H(30, 6.5), H(31, 3)]], ["30/6.5", "31/3"]],
    ["two that touch", [[H(30, 2), H(32, 2)], [H(32, 2)]], ["30/2", "32/2"]],
    ["one that touches", [[H(30, 2)], [H(32, 2)]], ["30/2", "32/2"]],
    ["two equal ones", [[H(30, 2), H(30, 2)], [H(30, 2), H(30, 2)]], ["30/2", "30/2"]]
  ]) for (const order of [files, files.map(f => [...f].reverse())]) assert.deepEqual(after(order), left, name);
  const reject = (p, d) => MC.reject(p, d, MC.pending(d).find(x => !x.after.slot).id);
  assert.deepEqual(after([[H(30, 4), slot], [H(30, 4)]], reject), ["30/4", "slot 32.5/2"], "a rejected hole, stated again, is no other");
}
// ---- thousands of holes in one place are one search ----------------------------------------------------
{
  const N = 2000, p = mcadBoard(), d = p.documents[0], hypot = Math.hypot, holes = Array.from({length: N}, () => ({ident: null, x: 30, y: 5, d: 1, plated: false}));
  d.items = holes.map((h, i) => ({id: "h" + i, kind: "pad", number: "", x: h.x, y: h.y, w: 1, h: 1, drill: h.d, shape: "round", layer: "Multi", net: "", plated: false}));
  let calls = 0;
  Math.hypot = (...a) => { calls++; return hypot(...a); };
  const out = MC.compare(p, d, {source: "idx", kind: "changes", full: false, parts: [], holes});
  Math.hypot = hypot;
  assert.deepEqual(out.filter(x => x.kind !== "info"), []);
  assert.ok(calls < 60 * N, "distance checks: " + calls);
}
// ---- thousands of new objects without identifiers, read again ------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], near = Waffle.nearSegment, N = 1500, at = i => [1 + (i % 50) * .9, 1 + Math.floor(i / 50) * .9];
  const des = () => ({source: "idx", kind: "changes", full: false, parts: [], holes: Array.from({length: N}, (_, i) => ({ident: null, x: at(i)[0], y: at(i)[1], d: .3, plated: false})),
    keepouts: Array.from({length: N}, (_, i) => ({ident: null, kind: "component", points: [[0, 0], [.4, 0], [.4, .4], [0, .4]].map(([x, y]) => [x + at(i)[0], y + at(i)[1]]), z0: 0, z1: null}))});
  MC.receive(p, d, des());
  let calls = 0;
  globalThis.Waffle = {...Waffle, nearSegment: (...a) => { calls++; return near(...a); }};
  MC.receive(p, d, des());
  globalThis.Waffle = {...Waffle, nearSegment: near};
  assert.equal(MC.pending(d).length, 2 * N);
  assert.ok(calls < 60 * N, "distance checks: " + calls);
}
// ---- objects in one place: the identifier decides, then the best fit, whatever the order of the file ----
{
  const p = mcadBoard(), d = p.documents[0], pad = (id, x, o) => ({id, kind: "pad", number: "", x, y: 32, w: 2, h: 2, drill: .9, shape: "round", layer: "Multi", net: "", ...o});
  d.items.push(pad("bare", 46, {plated: false}), pad("twin1", 30, {plated: false}), pad("twin2", 30), {id: "v1", kind: "via", x: 30, y: 32, diameter: 1.5, drill: .9, net: "GND"});
  const des = I.read(I.baseline(p, d, {date: DATE, record: false, pinHoles: true, vias: true}).text), offers = o => MC.compare(p, d, {...des, ...o}).filter(x => x.kind !== "info").map(x => x.kind + ":" + x.key);
  assert.ok(des.holes.some(h => h.ident.number === "pJ1/1" && h.x === 46), "a pin lies on the free pad");
  for (const holes of [des.holes, des.holes.map(h => ({...h, ident: null}))]) for (const order of [holes, [...holes].reverse()]) assert.deepEqual(offers({holes: order}), []);
  assert.deepEqual(offers({kind: "changes", full: false, holes: des.holes.filter(h => h.ident.number === "pJ1/1")}), [], "a file about the pin alone");
}
// ---- a baseline recorded before it said which holes it has ------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0], now = () => { const c = MC.status(p, d).changes_since_baseline; return [c.added, c.changed, c.removed]; };
  d.items.push({id: "v1", kind: "via", x: 25, y: 35, diameter: .6, drill: .3, net: "GND"});
  const old = o => { I.baseline(p, d, {date: DATE, ...o}); d.mcad.baseline = {...d.mcad.baseline}; delete d.mcad.baseline.pinHoles; delete d.mcad.baseline.vias; };
  old({pinHoles: true, vias: true});
  assert.deepEqual(now(), [0, 0, 0]);
  assert.deepEqual([I.changes(p, d, {date: DATE}).stats.removed, d.mcad.baseline.pinHoles, d.mcad.baseline.vias], [0, true, true]);
  old({});
  assert.deepEqual(now(), [0, 0, 0]);
  // A non-plated footprint hole was always sent. Plated since then, it does not mean that pin holes were.
  // What an old baseline shows is read from the board as it is: an edit and its undo leave no trace.
  old({vias: true});
  const via = d.items.pop();
  assert.deepEqual(now(), [0, 0, 1]);
  d.items.push(via);
  assert.deepEqual(now(), [0, 0, 0]);
  const pads = p.library.find(x => x.id === "conn").footprint.pads, bare = {number: "M", x: 3, y: 0, w: 1, h: 1, drill: 1, shape: "round", plated: false};
  pads.push(bare); old({}); delete bare.plated;
  assert.deepEqual(now(), [0, 0, 1]);
}
// ---- pin and via holes missing from a full file are counted, never proposed ---------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  for (const x of [25, 27]) d.items.push({id: "v" + x, kind: "via", x, y: 35, diameter: .6, drill: .3, net: "GND"});
  const said = (all, change) => { const des = I.read(I.baseline(p, d, {date: DATE, pinHoles: all, vias: all}).text); change(des); return MC.compare(p, d, des).map(x => x.kind + ": " + x.label).filter(x => !/nothing to propose/.test(x)); };
  assert.deepEqual(said(true, () => {}), []);
  // A via under another tool's identifier, or none, is the board's via at its place; one elsewhere is not.
  const unnamed = by => x => { assert.equal(x.vias.length, 2); x.vias.forEach((v, i) => { v.ident = i ? null : {scope: "MCAD", number: "7"}; v.x += by; }); };
  assert.deepEqual(said(true, unnamed(0)), []);
  assert.match(said(true, unnamed(1)).join("|"), /^info: MCAD's file does not have 2 footprint or via holes[^|]*$/);
  assert.deepEqual(said(true, x => { x.vias?.pop(); x.holes = x.holes.filter(h => h.ident.number !== "pJ1/1"); }), ["info: MCAD's file does not have 2 footprint or via holes sent before (not applied; edit the board if intended)."]);
  assert.deepEqual(said(false, () => {}), [], "holes that were never sent are not missed");
}
// ---- equal designators far from all of the file's components, or all in one place ----------------------
{
  const N = 3000, p = mcadBoard(), d = p.documents[0], hypot = Math.hypot;
  for (const [name, on, at] of [["far", i => [1 + (i % 100) * .5, 1 + Math.floor(i / 100) * .4], i => [1e6 + i, 1e6]], ["one place", () => [1, 1], () => [1, 1]]]) {
    d.items = Array.from({length: N}, (_, i) => ({id: "r" + i, kind: "part", def: "res", ref: "REF**", x: on(i)[0], y: on(i)[1], angle: 0}));
    const parts = d.items.map((_, i) => ({ident: null, ref: "REF**", x: at(i)[0], y: at(i)[1], angle: 0, side: "Top"}));
    let calls = 0;
    Math.hypot = (...a) => { calls++; return hypot(...a); };
    const out = MC.compare(p, d, {source: "idf", parts, holes: []});
    Math.hypot = hypot;
    assert.equal(new Set(out.map(x => x.key)).size, name === "far" ? N : 0);
    assert.ok(calls < 300 * N, name + ": " + calls);
  }
}
// ---- versions, crossed changes and refusals -------------------------------------------------------------
const versionOf = (text, number) => new RegExp("<foundation:Number>" + number + "</foundation:Number>\\s*<foundation:Version>(\\d+)<").exec(text)?.[1];
const labels = list => list.map(x => x.kind + ": " + x.label), at = (d, id) => d.items.find(i => i.id === id);
{
  const p = mcadBoard(), d = p.documents[0], send = () => I.changes(p, d, {date: DATE});
  I.baseline(p, d, {date: DATE});
  at(d, "pR1").x = 20;
  assert.equal(versionOf(send().text, "pR1"), "2");
  assert.equal(versionOf(I.baseline(p, d, {date: DATE}).text, "pR1"), "2", "a new baseline keeps the versions");
  const part = d.items.splice(d.items.indexOf(at(d, "pR1")), 1)[0];
  send();
  d.items.push(part);
  const back = send();
  assert.deepEqual([back.stats.added, versionOf(back.text, "pR1")], [1, "3"], "a restored component is a new version");

  // MCAD's change is made from the version it says it had: an older one crosses ours. The same version, or none, does not.
  const read = row => MC.compare(p, d, I.read(mcadFile([{id: "pR1", ref: "R1", x: 12, y: 10, ...row}]))).find(x => x.kind === "place")?.outdated;
  assert.deepEqual([{pred: 1}, {pred: 3, ver: 4}, {ver: 2}, {ver: 3}, {ver: 0}].map(read), [true, undefined, true, undefined, undefined]);
  at(d, "h1").x = 5; send();
  const hole = {id: "h1", type: "HOLE_NON_PLATED", d: 3, x: 6, y: 36};
  assert.deepEqual([1, 2].map(pred => MC.compare(p, d, I.read(mcadFile([{...hole, pred}])))[0].outdated), [true, undefined]);
}
{
  const p = mcadBoard(), d = p.documents[0], send = () => I.changes(p, d, {date: DATE}).stats, left = () => MC.status(p, d).changes_since_baseline;
  const counts = s => [s.added, s.changed, s.removed], none = [0, 0, 0];
  // MCAD's answer to a file of ours: Waffle's own writer for responses, for the versions it was sent.
  const refuse = (number, comment, version = d.mcad.baseline.versions[number] || 1) => {
    const other = mcadBoard();
    other.documents[0].mcad = {version: 1, inbox: [{id: "p1", batch: "b1", kind: "place", ident: {scope: "ATRIUM", number, version}, status: "rejected", comment, label: "x"}]};
    return MC.receive(p, d, I.read(I.response(other, other.documents[0], {date: DATE}).text), {file: "answer.idx"});
  };
  I.baseline(p, d, {date: DATE});
  at(d, "pR1").x = 20; at(d, "h1").x = 6;
  d.items.push({id: "h9", kind: "pad", number: "", x: 30, y: 5, w: 2, h: 2, drill: 2, shape: "round", layer: "Multi", net: "", plated: false});
  d.items = d.items.filter(i => i.id !== "h2");
  send();
  assert.deepEqual(counts(left()), none);
  const [first] = refuse("pR1", "hits the rib").proposals;
  assert.equal(first.status, "info");
  assert.match(first.label, /^MCAD refused the change of R1: hits the rib.*It goes out again with the next IDX changes\.$/);
  assert.deepEqual(counts(left()), [0, 1, 0], "a refused move waits to be sent again");
  assert.match(refuse("h9", "").proposals[0].label, /^MCAD refused to add the hole at 30, 5/);
  assert.match(refuse("h2", "needed").proposals[0].label, /^MCAD refused to remove h2: needed/);
  assert.deepEqual(counts(left()), [1, 1, 1], "a refused hole goes out as added again, a refused removal as removed");
  refuse("h9", ""); refuse("h2", "needed");
  assert.deepEqual(counts(left()), [1, 1, 1], "the same answers read again change nothing");
  assert.deepEqual(MC.peek(d).received[0].refused, [{number: "pR1", label: "R1", comment: MC.peek(d).received[0].refused[0].comment}]);
  const again = I.changes(p, d, {date: DATE});
  assert.deepEqual([counts(again.stats), versionOf(again.text, "h9"), versionOf(again.text, "pR1")], [[1, 1, 1], "2", "3"]);
  assert.match(refuse("pR1", "late", 2).proposals[0].label, /A newer version was sent since\.$/);
  assert.deepEqual(counts(left()), none);
  // A refused flip leaves MCAD with the outline it had, also when the answer comes after another change set.
  const original = I.baseline(p, d, {date: DATE}).text, was = {...at(d, "pU1")};
  WaffleBoardEdit.flip(d, p, ["pU1"]); send(); at(d, "pR1").x = 21; send();
  assert.deepEqual([d.mcad.baseline.below, d.mcad.baseline.turned], [[], ["pU1"]]);
  refuse("pU1", "no room"); refuse("pU1", "no room");
  const back = MC.compare(p, d, I.read(original)).find(x => x.key === "pU1").after;
  assert.deepEqual([back.side, back.angle], ["Bottom", was.angle]);
}
// ---- a response for each received file with decisions not sent yet ---------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  MC.receive(p, d, I.read(mcadFile([{id: "pR1", ref: "R1", x: 12, y: 10}])), {file: "one.idx"});
  MC.receive(p, d, I.read(mcadFile([{id: "pU1", ref: "U1", x: 41, y: 12, angle: 90, side: "Bottom"}])), {file: "two.idx"});
  MC.acceptAll(p, d, MC.pending(d).map(x => x.id), e => { throw e; });
  assert.deepEqual(MC.unanswered(d), ["b1", "b2"]);
  const last = I.response(p, d, {date: DATE, record: true});
  assert.deepEqual([last.stats.batch, last.stats.others], ["b2", [{batch: "b1", file: "one.idx"}]]);
  assert.deepEqual(MC.unanswered(d), ["b1"]);
  const first = I.response(p, d, {date: DATE, batch: "b1", record: true});
  assert.equal(versionOf(first.text, "pR1"), "2");
  assert.deepEqual([first.stats.others, MC.unanswered(d)], [undefined, []]);
}
// ---- what a file has and Waffle can't read, or keeps in another form, is said and never taken for a removal ----
{
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text;
  // The hole h1 and the keep-out k1 lose their curve.
  const without = (t, name) => { const [, id] = new RegExp('<foundation:Item id="(\\w+)">\\s*<foundation:Name>' + name + "<").exec(t), at = t.indexOf('<foundation:Item id="' + id + '">'), end = t.indexOf("</foundation:Item>", at); return t.slice(0, at) + t.slice(at, end).replace(/<pdm:Shape>[^<]*<\/pdm:Shape>/g, "") + t.slice(end); };
  const design = I.read(without(without(text, "NPTH 3.2"), "Area k1"));
  assert.equal(design.full, true);
  assert.deepEqual(MC.compare(p, d, design).map(x => x.kind), ["info", "info"]);
  assert.match(offers(p, d, design), /The shape of 1 item could not be read, so the board keeps its own hole: h1\.\|.*own keep-out or keep-in: k1\./);
}
// So is a curve of a kind that can't be read, whatever it is part of.
const spline = (text, n, tag = "PolyLine") => { let k = 0; return text.replace(new RegExp("<foundation:" + tag + " ([^>]*)>([^]*?)</foundation:" + tag + ">", "g"), (all, attrs, inner) => k++ === n ? "<foundation:BSplineCurve " + attrs.replace("d2:EDMD" + tag, "d2:EDMDBSplineCurve") + ">" + inner + "</foundation:BSplineCurve>" : all); };
{
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text, cutout = text.split("<foundation:CurveSet2d")[0].split("<foundation:PolyLine").length - 1;
  const design = I.read(spline(text, cutout));
  assert.deepEqual([design.board.outline.length > 3, design.board.cutouts], [true, null]);
  assert.match(offers(p, d, design), /^A cutout of the board could not be read, so the board keeps its own cutouts[^|]*$/);
  // MCAD may have a hole as a cutout, so with one unread none is taken for a removed one.
  design.holes = design.holes.filter(h => h.ident.number !== "h1");
  assert.doesNotMatch(offers(p, d, design), /Remove/);
  // An outline without its rounded corner is not the outline.
  assert.match(offers(p, d, I.read(spline(text, 0, "Arc"))), /^A shape of the board could not be read, so the board keeps its own outline and cutouts\.$/);
  const file = (n, ...shapes) => I.read(spline(mcadFile([{id: "k1", type: "KEEPOUT_AREA_COMPONENT", shapes}]), n)), a = {points: [[5, 5], [7, 5], [7, 7]], z1: 1000}, b = {points: [[10, 5], [12, 5], [12, 7]], z1: 1000};
  assert.match(offers(p, d, file(1, a, b)), /^The shape of 1 item could not be read, so the board keeps its own keep-out or keep-in: k1\.$/);
  assert.match(offers(p, d, file(1, a, {...b, inverted: true})), /changed\|Openings were not kept/);
}
// A component or hole whose package is an assembly is where its item says, with the shapes inside at their places.
{
  const p = mcadBoard(), d = p.documents[0];
  I.baseline(p, d, {date: DATE});
  const nested = (row, tx) => { const t = mcadFile([row]), [, inner] = /geometryType="[^]*?<pdm:Item>(\w+)</.exec(t); return I.read(t.replace(/(geometryType="[^]*?<pdm:Item>)\w+</, "$1PKG<").replace("</foundation:Body>", '<foundation:Item id="PKG"><pdm:ItemType>assembly</pdm:ItemType><pdm:ItemInstance id="PKG_I"><pdm:Item>' + inner +
    '</pdm:Item><pdm:Transformation><pdm:TransformationType>d2</pdm:TransformationType><pdm:xx>1</pdm:xx><pdm:xy>0</pdm:xy><pdm:yx>0</pdm:yx><pdm:yy>1</pdm:yy><pdm:tx><property:Value>' + tx + '</property:Value></pdm:tx><pdm:ty><property:Value>0</property:Value></pdm:ty></pdm:Transformation></pdm:ItemInstance></foundation:Item></foundation:Body>')); };
  const part = nested({id: "pR1", ref: "R1", x: 20, y: 10, shapes: [{d: 1, z1: .5}]}, 0);
  assert.deepEqual([part.parts[0].height, part.occurrences, offers(p, d, part)], [.5, undefined, "R1 moved"]);
  const [hole] = nested({id: "h1", type: "HOLE_NON_PLATED", x: 4, y: 36, d: 3.2}, 2).holes;
  assert.deepEqual([hole.x, hole.y, hole.d], [6, 36, 3.2]);
}
// An area of several shapes is several items on the board and one object in MCAD.
{
  const p = mcadBoard(), d = p.documents[0], ring = (x, y, w) => [[x, y], [x + w, y], [x + w, y + 2], [x, y + 2]], from = d.items.length;
  I.baseline(p, d, {date: DATE});
  const file = (ver, ...shapes) => I.read(mcadFile([{id: "RIBS", scope: "SW", type: "KEEPOUT_AREA_COMPONENT", ver, shapes}]));
  const areas = () => d.items.slice(from).map(i => [i.points[0][0], i.mcadZ]), accept = design => { const {proposals} = MC.receive(p, d, design); assert.equal(proposals.length, 1, proposals.map(x => x.label).join()); MC.accept(p, d, proposals[0].id); return proposals[0]; };
  const two = [{points: ring(5, 5, 2), z0: 2, z1: 1000}, {points: ring(10, 5, 2), z0: 3, z1: 6}];
  assert.match(accept(file(1, ...two)).label, /from 2 mm up, 2 areas/);
  assert.deepEqual(areas(), [[5, [2, null]], [10, [3, 6]]]);
  assert.equal(offers(p, d, file(1, ...two)), "", "the same file proposes nothing more");
  assert.deepEqual(MC.status(p, d).changes_since_baseline, {added: 0, changed: 0, removed: 0});
  // One shape moved and one more; then one shape alone; then none.
  accept(file(2, two[0], {...two[1], points: ring(20, 5, 2)}, {points: ring(30, 5, 2), z1: 1000}));
  assert.deepEqual(areas(), [[5, [2, null]], [20, [3, 6]], [30, undefined]]);
  // Moved here, it goes out as one object with every shape, and comes back as it is.
  d.items.at(-1).points = ring(31, 5, 2);
  const sent = I.changes(p, d, {date: DATE}), back = I.read(sent.text).keepouts;
  assert.deepEqual([sent.stats.changed, sent.stats.added, back.length, back[0].ident.number, back[0].areas.map(a => a.points[0][0]).sort()], [1, 0, 1, "RIBS", [20, 31, 5]]);
  assert.equal(offers(p, d, I.read(sent.text)), "");
  accept(file(9, two[0]));
  assert.deepEqual(areas(), [[5, [2, null]]]);
  accept(I.read(mcadFile([{id: "RIBS", scope: "SW", removed: true, ver: 9}])));
  assert.equal(d.items.length, from);
  // The first of its items deleted here: the others are still that object.
  accept(file(10, ...two)); d.items.splice(from, 1);
  assert.deepEqual([MC.snapshot(p, d).keepouts.at(-1).key, MC.status(p, d).changes_since_baseline], [Object.keys(d.mcad.ids).find(k => d.mcad.ids[k].i === 0), {added: 0, changed: 1, removed: 0}]);
  // So they are when IDF, which has each shape on its own, takes away the first.
  accept(I.read(mcadFile([{id: "RIBS", scope: "SW", removed: true, ver: 10}])));
  accept(file(11, ...two, {points: ring(15, 5, 2), z1: 1000}));
  const w = WaffleIDF.write(p, d, {date: DATE}), idf = WaffleIDF.read(w.emn.text, w.emp.text), has = x => k => Math.min(...k.points.map(q => q[0])) === x && Math.min(...k.points.map(q => q[1])) === 5;
  assert.equal(idf.keepouts.filter(has(5)).length, 1);
  accept({...idf, keepouts: idf.keepouts.filter(k => !has(5)(k))});
  const next = I.read(I.baseline(p, d, {date: DATE, record: false}).text);
  assert.deepEqual([next.keepouts.filter(k => k.ident.number === "RIBS").map(k => k.areas.length), offers(p, d, next)], [[2], ""]);
  // With all of them gone, the object MCAD sends again takes its place in the record: it is no longer to be removed there, nor new once more.
  d.items.splice(from);
  assert.equal(MC.status(p, d).changes_since_baseline.removed, 1);
  accept(file(12, two[0]));
  assert.deepEqual([offers(p, d, file(12, two[0])), MC.status(p, d).changes_since_baseline], ["", {added: 0, changed: 0, removed: 0}]);
  // Openings can't be kept; a component's height is that of its tallest shape.
  assert.match(offers(p, d, I.read(mcadFile([{id: "FRAME", scope: "SW", type: "KEEPOUT_AREA_COMPONENT", shapes: [{points: ring(40, 5, 9)}, {points: ring(42, 5, 2), inverted: true}]}]))), /the area covers them, in 1 item \(keep-outs and keep-ins\): FRAME/);
  assert.equal(I.read(mcadFile([{id: "pJ1", ref: "J1", x: 45, y: 32, angle: 180, shapes: [{points: ring(0, 0, 2), z1: 2}, {points: ring(1, 0, 2), z1: 7}]}])).parts[0].height, 7);
}
// The kinds of area Waffle has no check for keep their type and block nothing here.
{
  const p = mcadBoard(), d = p.documents[0], n = d.items.length, shapes = [{points: [[5, 5], [9, 5], [9, 9]], z1: 0}];
  I.baseline(p, d, {date: DATE});
  for (const type of ["KEEPIN_AREA_ROUTE", "KEEPIN_AREA_VIA", "KEEPOUT_AREA_TESTPOINT", "KEEPOUT_AREA_THERMAL"]) {
    const {proposals} = MC.receive(p, d, I.read(mcadFile([{id: type, scope: "SW", type, shapes}])));
    assert.match(proposals.map(x => x.label).join("|"), new RegExp("^New keep-" + (type.startsWith("KEEPIN") ? "in" : "out") + " \\([a-z ]+\\)\\|.*of a kind it does not check \\(" + type + "\\)"));
    MC.accept(p, d, proposals.find(x => x.kind === "keepout-add").id);
    const item = d.items.at(-1);
    assert.deepEqual([item.mcadType, item.mcadKind, item.keepoutRestrictions, Waffle.keepout?.(item)?.track ?? false], [type, type.startsWith("KEEPIN") ? "keepin" : "other", 0, false]);
    assert.match(I.baseline(p, d, {date: DATE, record: false}).text, new RegExp('geometryType="' + type + '"'));
  }
  assert.equal(d.items.length, n + 4);
  const w = WaffleIDF.write(p, d, {date: DATE});
  assert.equal(w.emn.text.match(/KEEPOUT ECAD|PLACE_OUTLINE ECAD/g).length, 2, "IDF has no section for them");
  assert.equal(offers(p, d, WaffleIDF.read(w.emn.text, w.emp.text)), "", "and their absence from it is no removal");
}
// A file without a board counts its heights on the board MCAD was sent, not on the one that is here by now.
{
  const p = mcadBoard(), d = p.documents[0], k = d.items.find(i => i.id === "k1");
  Object.assign(k, {layer: "Top", keepout: true, mcadZ: [5, 8]});
  const design = {...I.read(I.baseline(p, d, {date: DATE}).text), full: false, kind: "changes", board: null};
  d.stackup = JSON.parse(JSON.stringify(WaffleStackup.derive(d, new Map(p.library.map(x => [x.id, x])))));
  d.stackup.layers.find(l => l.type === "Dielectric").thickness = .8;
  assert.equal(offers(p, d, design), "");
  // The next changes give MCAD the new heights of what stands on the board, and its answer is read with them.
  const sent = I.read(I.changes(p, d, {date: DATE}).text);
  assert.deepEqual([sent.parts.map(x => x.ref), sent.keepouts.map(x => x.ident.number)], [["R1", "J1"], ["k1"]]);
  assert.equal(offers(p, d, {...sent, board: null}), "");
}
// Heights of an area count from the board's surface outwards, whichever way the file states them.
{
  const p = mcadBoard(), d = p.documents[0], shape = (z0, z1) => ({points: [[25, 30], [29, 30], [29, 34]], z0, z1});
  const read = row => { const x = MC.compare(p, d, I.read(mcadFile([{id: "K", scope: "SW", type: "KEEPOUT_AREA_COMPONENT", ...row}]))).find(x => x.kind === "keepout-add"); return [x.after.z0, x.after.z1, x.after.layer]; };
  assert.deepEqual(read({shapes: [shape(5, 1000)]}), [5, null, null]);
  assert.deepEqual(read({z: 1.6003, shapes: [shape(5, 8)]}), [5, 8, "Top"]);
  assert.deepEqual(read({z: 0, shapes: [shape(6.6003, 9.6003)]}), [5, 8, "Top"]);
  assert.deepEqual(read({z: 0, shapes: [shape(-8, -5)]}), [5, 8, "Bottom"]);
  assert.deepEqual(read({shapes: [shape(-8, -5)]}), [5, 8, "Bottom"]);
  for (const [layer, mcadZ] of [["Top", [5, null]], ["Bottom", [5, null]], ["Top", [2, 4]], ["Bottom", [2, 4]], ["Keepout", [5, null]], ["Keepout", undefined]]) {
    const q = mcadBoard(), e = q.documents[0], k = e.items.find(i => i.id === "k1");
    delete k.mcadZ; Object.assign(k, {layer, keepout: true, ...(mcadZ && {mcadZ})});
    const text = I.baseline(q, e, {date: DATE}).text, area = I.read(text).keepouts.find(x => x.ident.number === "k1");
    assert.equal(offers(q, e, I.read(text)), "", layer + " " + mcadZ);
    if (mcadZ?.[1] === 4) assert.deepEqual([area.offset, area.z0, area.z1], layer === "Top" ? [1.6003, 2, 4] : [0, -4, -2]);
  }
}
// A component in several places in MCAD is a choice, not a move; one in a device assembly is where it was.
{
  const p = mcadBoard(), d = p.documents[0];
  I.baseline(p, d, {date: DATE});
  const {proposals} = MC.receive(p, d, I.read(mcadFile([{id: "pR1", ref: "R1", x: 12, y: 10, at: [[33, 10]]}, {id: "pU1", ref: "U1", x: 41, y: 12, angle: 90, side: "Bottom"}]))), places = proposals.filter(x => x.kind === "place"), [first, second, u1] = places;
  assert.match(first.label, /R1 is in more than one place in MCAD, this one at 12, 10/);
  const errors = [], all = MC.acceptAll(p, d, places.map(x => x.id), e => errors.push(e.message));
  assert.deepEqual([all.accepted, errors.length], [[u1.id], 2]); assert.match(errors[0], /Accept the one you want/);
  MC.accept(p, d, second.id);
  assert.deepEqual([d.items.find(i => i.id === "pR1").x, first.status], [33, "rejected"]);
  assert.equal(MC.pending(d).length, 0);
  assert.match(I.response(p, d, {date: DATE}).text, new RegExp(">INSTANCE<[^]*Value>" + second.instance + "<"));
}
// Known by its designator alone, it is one component all the same; and one place left to choose is no less a choice.
{
  const p = mcadBoard(), d = p.documents[0], row = {id: "X1", scope: "SW", ref: "R1", y: 10, at: [[33, 10]]};
  I.baseline(p, d, {date: DATE});
  const labels = offers(p, d, I.read(mcadFile([{...row, x: 12}])));
  assert.match(labels, /^R1 is in more than one place in MCAD, this one at 12, 10\|R1 is in more than one place in MCAD, this one at 33, 10\|[^|]*height: R1 0\.5 → 1\.6 mm \([^|]*$/);
  const {proposals: [place]} = MC.receive(p, d, I.read(mcadFile([{...row, x: 10}]))), errors = [];
  assert.deepEqual([MC.pending(d).length, MC.acceptAll(p, d, [place.id], e => errors.push(e.message), true).accepted, errors.length], [1, [], 1]);
  MC.accept(p, d, place.id);
  assert.equal(d.items[0].x, 33);
}
{
  const p = mcadBoard(), d = p.documents[0], text = I.baseline(p, d, {date: DATE}).text;
  const board = /<foundation:Item id="(\w+)" geometryType="BOARD_OUTLINE">/.exec(text)[1];
  const device = text.replace("</foundation:Body>", '<foundation:Item id="DEV"><foundation:Name>Device</foundation:Name><pdm:ItemType>assembly</pdm:ItemType><pdm:Identifier><foundation:SystemScope>SW</foundation:SystemScope><foundation:Number>DEVICE</foundation:Number></pdm:Identifier><pdm:ItemInstance id="DEV_I"><pdm:Item>' + board + "</pdm:Item></pdm:ItemInstance></foundation:Item></foundation:Body>");
  const design = I.read(device);
  assert.deepEqual([offers(p, d, design), design.notes, design.occurrences.map(o => o.instance)], ["", [], ["DEV_I"]]);
}
// A height over the board that is not the seat's is said; the file's unit counts.
{
  const p = mcadBoard(), d = p.documents[0], row = {id: "pR1", ref: "R1", x: 10, y: 10, shapes: [{d: 1, z1: 0.5}]};
  assert.equal(offers(p, d, I.read(mcadFile([{...row, z: 1.6003}]))), "");
  assert.match(offers(p, d, I.read(mcadFile([{...row, z: 2.6003}]))), /another mounting height over the board: R1 1 mm/);
  assert.match(offers(p, d, I.read(mcadFile([{id: "pU1", ref: "U1", x: 40, y: 12, angle: 90, side: "Bottom", z: -0.5}]))), /U1 0\.5 mm/);
  assert.equal(offers(p, d, I.read(mcadFile([{...row, x: 10 / 25.4, y: 10 / 25.4, z: 1.6003 / 25.4, shapes: [{d: 1, z1: 0.5 / 25.4}]}], {unit: "UNIT_INCH"}))), "");
  const w = WaffleIDF.write(p, d, {date: DATE});
  assert.match(offers(p, d, WaffleIDF.read(w.emn.text.replace("10 -10 0 0 TOP", "10 -10 1.5 0 TOP"), w.emp.text)), /R1 1\.5 mm/);
}
// The outline and height sent are those of the 3D bodies the board shows, on the component's own side.
{
  const p = mcadBoard(), d = p.documents[0], box = (x, y) => [[[-x, -y], [x, -y], [x, y], [-x, y]]], body = (x, y, maxZ, more) => ({type: "extruded", sourceRecord: "b" + maxZ, side: "Top", rings: box(x, y), minZ: 0, maxZ, ...more});
  const sent = () => { const s = MC.snapshot(p, d), b = k => { const v = s.index.get(k); return [Waffle.bounds(v.body.outline), v.height, v.body.source]; }; return b("pR1"); };
  assert.deepEqual(sent(), [[-.8, -.4, .8, .4], .5, "generated"]);
  p.library[0].footprint.bodies3d = [body(1, 1, 3)];
  assert.deepEqual(sent(), [[-1, -1, 1, 1], 3, "body"]);
  d.items[0].bodies3d = [body(2, 1, 8), body(1, 3, 2, {side: "Bottom"}), body(1, 2, 4)];
  assert.deepEqual(sent(), [[-2, -2, 2, 2], 8, "body"], "its own bodies on its side");
  // One footprint, two bodies: two packages in both files.
  d.items.push({...d.items[0], id: "pR9", ref: "R9", x: 16, bodies3d: undefined});
  const parts = WaffleIDF.write(p, d, {date: DATE}).emn.text.match(/^"R0603" .*$/gm);
  assert.equal(new Set(parts.map(l => l.split('" "')[1])).size, 2, parts.join());
  assert.deepEqual(I.read(I.baseline(p, d, {date: DATE}).text).parts.filter(x => /^R/.test(x.ref)).map(x => x.height), [8, 3]);
  // The scene of the 3D view has the same extents.
  const scene = WaffleSTEP.model(p, d, {}).parts.filter(x => x.ref === "R1" && x.side === "Top");
  assert.equal(Math.max(...scene.map(x => x.body.z1)), 8);
}
// Altium stores 10 mil for a STEP body nobody measured: its file has the height. A file that is not loaded is named as such, its
// height is not compared, and loading it is no change to send.
{
  const p = mcadBoard(), d = p.documents[0], cube = mcadBoard();
  cube.library[0].footprint.bodies3d = [{type: "extruded", sourceRecord: "c", side: "Top", rings: [[[-2, -1], [2, -1], [2, 1], [-2, 1]]], minZ: 0, maxZ: 3}];
  cube.documents[0].items = cube.documents[0].items.filter(i => i.id === "pR1").map(i => ({...i, x: 0, y: 0, angle: 0}));
  const scene = WaffleSTEP.model(cube, cube.documents[0], {}), stepText = WaffleSTEP.step({...scene, board: {...scene.board, bodies: []}}, {}), top = WaffleSTEP.extentOf(stepText)[5];
  const saved = text => ({sha256: WaffleSHA256.text(text), byteLength: new TextEncoder().encode(text).length}), other = stepText + "\n", packed = text => WaffleImportFormats.stepZlib(new TextEncoder().encode(text)), changed = () => MC.changesSince(d, MC.snapshot(p, d)).changed;
  const asset = {id: "m", file: "cube.step", stepText}, part = () => MC.snapshot(p, d).index.get("pR1");
  Object.assign(p.library[0].footprint, {bodyModels: [asset], bodies3d: [{type: "step", modelId: "m", sourceRecord: "s", side: "Top", rings: [[[-.1, -.1], [.1, -.1], [.1, .1]]], minZ: 0, maxZ: .254, at: [0, 0], angle: 0, dz: 0, rotation: [0, 0, 0]}]});
  assert.deepEqual([part().height, part().body.unread], [Math.round(top * 1e4) / 1e4, false]);
  assert.deepEqual(Waffle.bounds(part().body.outline).map(v => Math.round(v * 1e3) / 1e3), [-2, -1, 2, 1]);
  const text = I.baseline(p, d, {date: DATE}).text;
  // Another file of the same name is a change, loaded or not.
  asset.stepText = other; assert.deepEqual(changed(), ["pR1"]);
  delete asset.stepText; asset.zlib = packed(other); assert.deepEqual(changed(), ["pR1"]);
  asset.zlib = packed(stepText); assert.deepEqual(changed(), []);
  delete asset.zlib; asset.model = saved(other); assert.deepEqual(changed(), ["pR1"]);
  asset.model = saved(stepText);
  assert.deepEqual([part().height, part().body.unread], [.254, true]);
  const unread = /^The heights of these components were not compared, because their 3D models are not loaded: R1\.$/;
  assert.match(offers(p, d, I.read(text)), unread);
  assert.deepEqual(MC.changesSince(d, MC.snapshot(p, d)), {added: [], changed: [], removed: []});
  // Beside it, a body with a height of its own is still compared.
  const own = {type: "extruded", sourceRecord: "e", side: "Top", rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]], minZ: 0, maxZ: 3};
  p.library[0].footprint.bodies3d.push(own);
  I.baseline(p, d, {date: DATE});
  own.maxZ = 8;
  assert.deepEqual(MC.changesSince(d, MC.snapshot(p, d)).changed, ["pR1"]);
  // The same for a part that names its model instead: read, from its text or its packed bytes, and then only a reference.
  Object.assign(p.library[0].footprint, {bodyModels: [], bodies3d: []});
  const slot = p.library[0].model3d = {file: "cube.step", stepText, offset: [0, 0, 0], rotation: [0, 0, 0]};
  assert.deepEqual([part().height, part().body.source, part().body.unread], [Math.round(top * 1e4) / 1e4, "model", false]);
  const read = I.baseline(p, d, {date: DATE}).text;
  assert.equal(offers(p, d, I.read(read)), "");
  delete slot.stepText; slot.zlib = packed(stepText); assert.deepEqual(changed(), [], "packed bytes that are not saved yet"); slot.model = saved(stepText);
  assert.deepEqual([part().height, part().body.unread], [Math.round(top * 1e4) / 1e4, false]);
  assert.deepEqual(changed(), []);
  delete slot.zlib; assert.deepEqual(changed(), []);
  slot.model = saved(other); assert.deepEqual(changed(), ["pR1"]);
  delete slot.model; slot.stepText = other; assert.deepEqual(changed(), ["pR1"]);
  delete slot.stepText; slot.model = saved(stepText);
  assert.deepEqual([part().body.source, part().body.unread], ["generated", true]);
  assert.match(offers(p, d, I.read(read)), unread);
  assert.deepEqual(MC.changesSince(d, MC.snapshot(p, d)), {added: [], changed: [], removed: []});
  slot.offset = [0, 0, 1];
  assert.deepEqual(MC.changesSince(d, MC.snapshot(p, d)).changed, ["pR1"], "moved, whether it is loaded or not");
}
// Raised in 3D, a STEP body stands higher in the exchange too, on either side of the board.
for (const layer of ["Top", "Bottom"]) {
  const p = mcadBoard(), d = p.documents[0], r1 = d.items.find(i => i.id === "pR1");
  p.library[0].footprint.bodies3d = [{type: "step", modelId: "m", sourceRecord: "s", side: "Top", rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]], minZ: 0, maxZ: 3, at: [0, 0], angle: 0, dz: 0, rotation: [0, 0, 0]}];
  r1.layer = layer;
  I.baseline(p, d, {date: DATE});
  const height = () => MC.snapshot(p, d).index.get("pR1").height, raise = (z, absolute) => assert.ok(WaffleView3DEdit.setPartStandoff({doc: d, project: p}, new Set(["pR1"]), z, {absolute}).ok);
  assert.equal(height(), 3);
  raise(5, true); assert.equal(height(), 8);
  raise(layer === "Bottom" ? 1 : -1, false); assert.equal(height(), 7);
  assert.deepEqual(MC.changesSince(d, MC.snapshot(p, d)).changed, ["pR1"]);
}
// The nets a proposed place touches: its own, and those whose copper is too close there.
{
  const p = mcadBoard(), d = p.documents[0], r1 = d.items[0];
  p.library[0].footprint.pads.forEach((pad, i) => { pad.layer = "Top"; });
  Object.assign(r1, {pinNets: {1: "A", 2: "B"}});
  d.items.push({id: "t1", kind: "track", layer: "Top", net: "GND", width: .2, points: [[20, 5], [20, 12]]}, {id: "t2", kind: "track", layer: "Bottom", net: "VCC", width: .2, points: [[20, 5], [20, 12]]});
  const affected = x => MC.affected(p, d, [x])[0], place = x => ({kind: "place", key: "pR1", before: {x: 10, y: 10, angle: 0, side: "Top"}, after: {x, y: 10, angle: 0, side: "Top"}}), move = x => affected(place(x));
  const before = JSON.stringify(p), hit = move(20.8);
  assert.deepEqual([hit.nets, hit.near.map(n => [n.net, n.id, n.distance])], [["A", "B"], [["GND", "t1", 0]]]);
  assert.deepEqual(move(25).near, []);
  assert.deepEqual(affected({kind: "place", key: "pR1", before: {side: "Top"}, after: {x: 20.8, y: 10, angle: 0, side: "Bottom"}}).near.map(n => n.net), ["VCC"], "flipped, it meets the other side's copper");
  assert.equal(affected({kind: "hole-add", after: {x: 20, y: 8, d: 1, plated: true}}).near.length, 2);
  assert.equal(affected({kind: "outline", after: {}}), null);
  // Asked for many at once, the board is read once, and only what is in reach of one of them.
  for (let i = 0; i < 400; i++) d.items.push({id: "far" + i, kind: "track", layer: "Top", net: "N" + i, width: .2, points: [[20, 45 + i], [30, 45 + i]]});
  const rules = WaffleRules, asked = [], list = [20.8, 25, 20.8].map(place), alone = list.map(x => affected(x));
  globalThis.WaffleRules = {...rules, kit: {...rules.kit, extract: (doc, ...rest) => { asked.push(doc.items.length); return rules.kit.extract(doc, ...rest); }}};
  assert.deepEqual(MC.affected(p, d, list), alone);
  globalThis.WaffleRules = rules;
  assert.ok(asked.length === 4 && asked.at(-1) < 12, asked.join());
  d.items.splice(-400);
  assert.equal(JSON.stringify(p), before, "asking changes nothing");
}
console.log("SHIM-OK");
