"use strict";
const {ok, eq, deq, throws, json, clock, load, revFields, denseBoard, measureAsync} = require("../support/history-test.cjs");
load("model", "sch-objects", "parts", "rules", "altium-rules", "blocks", "revision-review");
const A = Waffle, R = WaffleRevisionReview;
const orig = WaffleParts.example(), p = A.clone(orig), [sch, pcb] = p.documents, [oldSch, oldBoard] = orig.documents, defs = new Map(orig.library.map(d => [d.id, d]));
const block = WaffleBlocks.capture(oldBoard, defs, [-10, -10], [50, 50], "Input stage"); block.id = "fixed-block";
p.layoutBlocks = [A.clone(block)]; orig.layoutBlocks = [A.clone(block)]; orig.rules = A.clone(WaffleProjectRules.book(orig)); p.rules = A.clone(orig.rules);
const raw = "RULEKIND=Width|NAME=Power width|UNIQUEID=MYRULEID|ENABLED=TRUE|SCOPE1EXPRESSION=InNet('VIN')|MINLIMIT=10mil";
oldBoard.sourceRules = [raw]; pcb.sourceRules = [raw]; eq(R.compare(orig, p).rows.length, 0);
eq(R.compare(JSON.parse(JSON.stringify(orig, (_, v) => typeof v === "number" ? A.projectNumber(v) : v)), orig).rows.length, 0);
throws(() => R.compare(orig, WaffleParts.example()), /share no document IDs/); throws(() => R.compare({}, p), /Invalid Waffle editor model/);
const part = pcb.items.find(i => i.ref === "R1"), track = pcb.items.find(i => i.kind === "track"), via = pcb.items.find(i => i.kind === "via");
Object.assign(part, {ref: "R47", x: part.x + 2, y: part.y - 1, angle: part.angle + 90, value: "27 kΩ"}); part.pinNets["1"] = "POWER_NEW";
track.width = .46; track.points[0][0] += 2; const def = p.library.find(i => i.id === part.def); def.footprint.pads[0].w += .25;
const oldRef = pcb.items.find(i => i.ref === "J1"); pcb.items = pcb.items.filter(i => i !== oldRef); const added = A.instantiate(p, def, [1, 1]); pcb.items.push(added);
const moving = sch.items.find(i => i.kind === "graphic") || {id: "movable", kind: "label", x: 1, y: 2, text: "data"};
if (moving.id === "movable") oldSch.items.push(A.clone(moving)); sch.items = sch.items.filter(i => i.id !== moving.id); pcb.items.push(moving);
via.layer = "Multi"; p.rules.list.find(r => r.type === "width").min = .25; pcb.sourceRules = [raw.replace("10mil", "12mil")];
p.layoutBlocks[0].name = "Power filter"; p.layoutBlocks[0].items.find(i => i.kind === "track").width = .8; p.name = "Variant A";
const snapshots = [orig, p].map(json), report = R.compare(orig, p), rows = report.rows, find = fn => { const r = rows.find(fn); ok(r); return r; };
const item = (id, status = "Changed") => find(r => r.status === status && (r.next || r.previous).data.id === id), fields = r => revFields(report, r), mv = fields(item(part.id));
ok(mv.filter(f => f.label === "Position").length === 1 && mv.some(f => f.label === "Pin 1 net" && f.after === "POWER_NEW") &&
  mv.some(f => f.label === "Rotation" && f.after.endsWith("°")) && !mv.some(f => f.before === f.after)); eq(item(part.id).oldName, "R1");
ok(fields(item(track.id)).some(f => f.label.includes("Vertex 1") && f.after.endsWith("mm")) && fields(item(track.id)).some(f => f.label === "Width" && f.after === "0.46 mm") &&
  fields(item(def.id)).some(f => f.label.includes("Pad 1") && f.label.includes("Width") && f.after.endsWith("mm")));
deq([item(oldRef.id, "Removed").locate, item(added.id, "Added").locate, item(moving.id).document, rows.filter(r => r.name === "Drawing order").length], [null, added.id, pcb.id, 0]);
ok(fields(item(moving.id)).some(f => f.label === "Document" && f.before === sch.name && f.after === pcb.name) &&
  fields(find(r => r.area === "Blocks")).some(f => f.label.includes("Width") && f.after === "0.8 mm") &&
  fields(find(r => r.name === "Design rules")).some(f => f.label.includes("Minimum") && f.before === "0.15" && f.after === "0.25") &&
  fields(find(r => r.name === "Power width")).some(f => f.before === "10mil" && f.after === "12mil") &&
  R.findRows(report, "PCB", "Changed", "power_new").some(r => r.name === "R47") && R.findRows(report, "PCB", "Changed", "R1").some(r => r.name === "R47"));
deq([R.findRows(report, "Rules", "Removed", "").length, [orig, p].map(json)], [0, snapshots]);
const reordered = A.clone(orig); reordered.documents[1].items.reverse(); reordered.library.reverse(); reordered.documents.reverse();
deq(R.compare(orig, reordered).rows.map(r => r.name).sort(), ["Document order", "Drawing order", "Library order"]);
const rawOrder = A.clone(orig); rawOrder.documents[1].sourceRules = [raw.split("|").reverse().join("|")];
const src = R.compare(orig, rawOrder); deq([src.rows.length, revFields(src, src.rows[0])[0].label], [1, "Source record"]);
const ext = A.clone(orig); ext.documents[0].custom = {enabled: false, zero: 0, unset: null, empty: [], flags: {}};
const extR = R.compare(orig, ext); deq([revFields(extR, extR.rows[0]).length, R.compare(orig, orig).rows.length], [5, 0]);
const projectRow = rows.find(r => r.area === "Project" && r.name === "Variant A");
for (const side of [projectRow.previous, projectRow.next]) ok(!Object.hasOwn(side.data, "documents") && !Object.hasOwn(side.data, "library"));
deq([item(part.id).previous.geometry, item(part.id).next.geometry, report.oldDefs.get(part.def)], [defs.get(part.def).footprint, def.footprint, defs.get(part.def).name]);
ok(R.findRows(report, "", "Changed", "r47", pcb.id).some(r => r.name === "R47"));
deq([R.findRows(report, "", "Changed", "r47", sch.id), R.findRows(report, "PCB", "Changed", "r47", pcb.id).map(r => r.key)],
  [[], rows.filter(r => r.name === "R47" && r.document === pcb.id).map(r => r.key)]);
const tagged = A.clone(orig), tags = [["power", "GND"], ["power", "VCC"], ["port", "CLK"], ["offsheet", "CLK"], ["netlabel", "CLK"]];
tagged.documents[0].items.push(...tags.map(([k, text], n) =>
  ({...(WaffleSchObjects.KINDS.has(k) ? WaffleSchObjects.make(k, [n * 10, 90], {text}) : {kind: k, x: n * 10, y: 90, text}), id: "tag" + n})));
deq(R.compare(orig, tagged).rows.filter(r => r.status === "Added").map(r => r.name), ["Power port GND", "Power port VCC", "Port CLK", "Off sheet connector CLK", "CLK"]);
const ordered = A.project("Ordered"), left = ordered.documents[1], mk = n => ({kind: "label", id: "mark" + n, text: String(n), x: n, y: 0});
left.name = "Left"; left.items = [1, 2, 3, 4, 5, 6, 7, 8].map(mk); ordered.documents.push(A.sheet("pcb", "Right"));
const edited = A.clone(ordered); edited.documents[1].items = [1, 12, 5, 4, 2, 6, 8].map(mk); edited.documents[2].items = [mk(3)];
const shifted = R.compare(ordered, edited);
deq(revFields(shifted, shifted.rows.find(r => r.name === "Drawing order")),
  [{label: "Order · 2", before: "Text (mark2)", after: "Text (mark5)"}, {label: "Order · 4", before: "Text (mark5)", after: "Text (mark2)"}]);
deq([shifted.rows.filter(r => r.status === "Removed").map(r => r.previous.data.id), shifted.rows.filter(r => r.status === "Added").map(r => r.locate),
  revFields(shifted, shifted.rows.find(r => r.locate === "mark3"))], [["mark7"], ["mark12"], [{label: "Document", before: "Left", after: "Right"}]]);
const idx = orig.documents[1].items.findIndex(i => i.kind === "part"), chItem = {...orig.documents[1].items[idx], x: 1234}, chItems = orig.documents[1].items.slice();
chItems[idx] = chItem; const shared = {...orig, documents: orig.documents.map((d, i) => i === 1 ? {...d, items: chItems} : d)};
deq(R.compare(orig, shared).rows.map(r => r.locate), [chItem.id]);
throws(() => R.compare(shared, {...shared, documents: [shared.documents[0], {...shared.documents[1], items: [...chItems, chItem]}]}), /Invalid Waffle editor model/);
console.log("PASS revision review");
async function benchmarks() {
  if (!process.argv.includes("--benchmark")) return;
  const {project: dense, d: doc} = denseBoard(160, {id: null}), after = A.clone(dense), tr = after.documents[0].items.find(i => i.kind === "track");
  tr.width = .91; const t = clock(); eq(R.compare(dense, after).rows.length, 1); console.log(doc.items.length + " objects compared in " + (clock() - t).toFixed(1) + " ms.");
  for (const it of after.documents[0].items) it.net = it.id === tr.id ? "SPECIAL_RAIL" : "UPDATED_RAIL";
  const all = await measureAsync(() => R.compareAsync(dense, after)); ok(all.stats.ticks > 0 && all.value.rows.length === doc.items.length);
  const found = await measureAsync(() => R.findRowsAsync(all.value, "PCB", "Changed", "special_rail"));
  ok(found.stats.ticks > 0); deq([found.value.map(r => r.locate), found.value], [[tr.id], R.findRows(all.value, "PCB", "Changed", "special_rail")]);
  let active = true; setTimeout(() => { active = false; }, 0); eq(await R.findRowsAsync(all.value, "", "", "absent-value", () => active), null);
}
async function gitFixture() {
  const arg = process.argv.indexOf("--fixtures"); if (arg < 0 && !process.argv.includes("--git")) return;
  const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process"), os = require("node:os");
  const {projectFromRecords} = require("../support/native-cad.cjs"); globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
  load("source-file", "board-shape", "altium-ids", "pcb-import", "io", "zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "import-sidecars", "format-2-closure");
  const source = arg >= 0 ? path.join(process.argv[arg + 1], "qfsae-0.PcbDoc") : path.join(__dirname, "../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc");
  const parsed = WaffleAltiumIO.read(path.basename(source), new Uint8Array(fs.readFileSync(source)));
  const before = A.project("Review board", parsed.library); before.documents = parsed.documents; const after = A.clone(before);
  const brd = after.documents[0], tr = brd.items.find(i => i.kind === "track"), pt = brd.items.find(i => i.kind === "part");
  tr.width += .2; pt.x += 1.5; pt.pinNets["1"] = "TEST_SUPPLY"; after.rules = A.clone(WaffleProjectRules.book(after));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-review-")), manifest = "Review board.waffle";
  const git = (...a) => cp.execFileSync("git", ["-c", "user.name=Waffle test", "-c", "user.email=review@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + os.devNull, ...a], {cwd: tmp, maxBuffer: 32 * 1024 * 1024});
  const writeP = pr => {
    const s = WaffleFormat2Model.fromEditor(pr, {projectId: "review-fixture", manifestPath: manifest});
    for (const [n, b] of [...s.files.map(r => [r.path, WaffleFormat2.serialize(r.file)]), ...[...s.models, ...s.assets].map(r => [r.path, r.bytes])]) {
      const f = path.join(tmp, n); fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, b);
    }
  };
  const readP = async rd => {
    const rt = WaffleFormat2Model.parse(rd(manifest), {kind: "project"}); await WaffleFormat2Closure.verify(rt, rd); return projectFromRecords(rt, rd, {nativeAssets: true});
  };
  try {
    git("init", "-q"); writeP(before); git("add", "--", "."); git("commit", "-qm", "Import board"); writeP(after);
    const res = R.compare(await readP(n => new Uint8Array(git("show", "HEAD:" + n))), await readP(n => new Uint8Array(fs.readFileSync(path.join(tmp, n)))));
    deq([res.rows.length, res.rows.filter(r => r.area === "PCB").map(r => r.locate).sort(), R.findRows(res, "PCB", "Changed", "test_supply").length, R.findRows(res, "Rules", "Added").length],
      [3, [tr.id, pt.id].sort(), 1, 1]);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}
require("../support/async-suite.cjs")(async () => { await gitFixture(); if (process.argv.includes("--dom")) await require("./revision-ui.cjs").run(); await benchmarks(); });
