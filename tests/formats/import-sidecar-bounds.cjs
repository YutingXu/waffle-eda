"use strict";
// An import record is bounded when it is written as well as when it is read (issue 590): a binding too large to
// keep leaves its exact values out and says so, in the record and in later outputs; a record over the reader's limits
// names the limit; and a project whose record cannot be read still opens without it, keeping the record and its
// original in every copy.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const name of ["model","source-file","revisions","zip","shared/encoding-crypto/vendor/zipjs-deflate",
  "format-2-codec","format-2-units","format-2-values","format-2-model","format-2-models","format-2-closure",
  "import-sidecars","project-archive","folder-project-engine"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const installed = [];
globalThis.WaffleImportReports = {retainedForSession:session => installed.find(i=>i.session===session)?.entries || [],
  installRetained:(session, entries, lost) => installed.push({session, entries, lost})};
require(require("../support/app-source-paths.cjs").appFile("project-archive-ui.js"));
WaffleKernelHost.provide("importReports", globalThis.WaffleImportReports);
require("../../mcp/folder-project.js");
const F = WaffleFormat2, M = WaffleFormat2Model, S = WaffleImportSidecars, Z = WaffleProjectArchive, U = WaffleProjectArchiveUI;
const {nativeSave} = require("../support/native-save.cjs"), {exactRows} = require("../support/exact-values.cjs");
const H = WaffleMCPFolder, B = WaffleBase64, enc = new TextEncoder(), MAX_CELLS = 4000000;

const original = enc.encode("original source bytes"), sha256 = F.sha256(original);
const entry = extra => ({scopeId:"scope-1", documents:["doc-1"], names:["Board.PcbDoc"],
  report:{translator:"altium", kinds:[], notes:["Imported."]},
  provenance:{version:1, files:[{name:"Board.PcbDoc", bytes:original, sha256}]}, ...extra});
const row = i => ({owner:"doc-1", id:"item-" + i, recordKind:"track", property:"/width", unit:"nm", nativeValue:i, numerator:"1", denominator:"2"});
const rows = n => Array.from({length:n}, (_, i) => row(i));
const record = written => S.parse(written.files.get(written.refs[0].path), written.refs[0]);

// Exact values past the cell limit: the record is kept without them, says so, and reads back.
const kept = S.prepareSync([entry({residuals:[...rows(999), {...row(999), samples:new Array(MAX_CELLS).fill(7)}]})]);
assert.equal(kept.refs.length, 1, "the import record is kept");
const [, cells] = /\((\d+) table cells, at most 4000000\)/.exec(kept.notes[0]);
assert.match(kept.notes[0], /^Board\.PcbDoc: its 1000 exact source values are more than a project can keep \(\d+ table cells, at most 4000000\) and were left out\. The project opens and edits normally\. Saving back to the source format uses values rounded to 1 nm\.$/);
assert.ok(kept.files.has(S.logical(sha256)), "the original stays retained");
const reread = record(kept);
assert.equal(reread.metadata.residuals, undefined, "no exact values were written");
assert.deepEqual(reread.metadata.omitted, {exactValues:1000}, "the record says how many were left out");
assert.deepEqual(reread.metadata.report.notes, ["Imported.", kept.notes[0]], "the saved report says what was left out");
// Later outputs from the project repeat it, for its own documents only.
const restored = S.restore(reread), groups = [S.exportProvenance(restored)];
const leftOut = "Board.PcbDoc: 1000 exact source values were left out when it was imported. This output uses them rounded to 1 nm.";
assert.deepEqual(S.exportNotes(groups, new Set(["doc-1"])), [leftOut]);
assert.deepEqual(S.exportNotes(groups, new Set(["doc-2"])), []);
// The files sent to a fabricator do not repeat it: a rounding of at most 1 nm is the designer's to know.
assert.deepEqual(S.manufacturingProvenance(groups, "doc-1"), [], "fabrication outputs carry no note");
assert.deepEqual(record(S.prepareSync([restored])).metadata.omitted, {exactValues:1000}, "a later save keeps the marker");
const grid = {unit:"nm", numerator:127, denominator:50};
// A block of exact values (format-2-units.js exactWriter) stays as it is, and is checked when it is written and when read.
const writer = WaffleFormat2Units.exactWriter(grid);
for (let i = 0; i < 1200; i++) writer.add("doc-1", "item-" + i, "track", ["width"], 0.00000254 * (i % 40 + 1), "length");
const block = writer.text(), inBlock = exactValues => entry({provenance:{version:1, exactValues, files:[{name:"Board.PcbDoc", bytes:original, sha256}]}});
const kept1200 = S.prepareSync([inBlock(block)]), held = record(kept1200);
assert.deepEqual(kept1200.notes, []);
assert.equal(held.metadata.provenance.exactValues, block);
assert.equal(held.metadata.residuals, undefined, "no rows beside it");
assert.equal(S.exportProvenance(S.restore(held)).exactValues, block, "an export reads it");
assert.deepEqual(S.prepareSync([S.restore(held)]).files.get(kept1200.refs[0].path), kept1200.files.get(kept1200.refs[0].path), "a later save writes the same record");
// Past the block's bound the import keeps its record without it, with the same note.
const past = "x1:1234567:" + "A".repeat(64 * 1048576), overBlock = S.prepareSync([inBlock(past)]), lacking = record(overBlock);
assert.match(overBlock.notes[0], /its 1234567 exact source values are more than a project can keep \(exact source values of more than 64 MiB\) and were left out/);
assert.deepEqual([lacking.metadata.omitted, lacking.metadata.provenance.exactValues], [{exactValues:1234567}, undefined]);
// A reader names the bound, or the damage, in a record written by something else.
const withBlock = text => enc.encode([...new TextDecoder().decode(kept1200.files.get(kept1200.refs[0].path)).split("\n").slice(0, 2),
  S.canonical({kind:"projection", id:"projection", documents:["doc-1"], names:["Board.PcbDoc"], report:{translator:"altium", kinds:[]}, provenance:{version:1, exactValues:text}})].join("\n") + "\n");
assert.equal(S.probe(withBlock(block), kept1200.refs[0]), null);
const large = S.probe(withBlock(past), kept1200.refs[0]), broken = S.probe(withBlock(block.slice(0, -4)), kept1200.refs[0]);
assert.deepEqual([large.limit, large.reason], [true, "exact source values of more than 64 MiB"]);
assert.deepEqual([broken.limit, broken.reason], [false, "The exact source values are damaged"]);
// A changed character would decode to another value: the block's digest refuses it, and a block without a digest.
const changed = block.replace(/.{4}$/s, tail => (tail[0] === "A" ? "B" : "A") + tail.slice(1));
for (const text of [changed, block.replace(/^(x1:\d+:)[0-9a-f]{16}:/, "$1")])
  assert.equal(S.probe(withBlock(text), kept1200.refs[0]).reason, "The exact source values are damaged");
// A record this format version wrote (tests/fixtures/compat/stores, never edited) reads back as the same values.
const stored = S.parse(fs.readFileSync(path.join(__dirname, "../fixtures/compat/stores/import-record-exact-values-x1.jsonl")));
assert.deepEqual(exactRows(stored.metadata.provenance.exactValues).map(r => [r.owner, r.id, r.recordKind, r.property, r.unit, r.nativeValue, r.numerator, r.denominator]), [
  ["board", "t1", "track", "/points/0/0", "nm", 64, "127", "2"], ["board", "t1", "track", "/points/0/1", "nm", 3, "127", "50"],
  ["board", "t1", "track", "/width", "nm", 200000, "2000003", "10"], ["board", "p1", "part", "/angle", "nanodeg", 347876543211, "1739382716053", "5"]]);
assert.throws(() => S.parse(withBlock(past), kept1200.refs[0]), {code:"import-record-limit"});

// Exactly at the limit, the values are written and read back.
const base = Number(cells) - MAX_CELLS;
const atLimit = S.prepareSync([entry({residuals:[...rows(999), {...row(999), samples:new Array(MAX_CELLS - base).fill(7)}]})]);
assert.deepEqual(atLimit.notes, []);
assert.equal(record(atLimit).metadata.residuals.length, 1000, "4000000 cells are within the limit");

// Rows that cannot fit by their count alone are left out without packing them first.
const counted = S.prepareSync([entry({residuals:rows(MAX_CELLS / 8 + 1)})]);
assert.match(counted.notes[0], /its 500001 exact source values are more than a project can keep \(4000008 table cells or more, at most 4000000\)/);
assert.equal(record(counted).metadata.residuals, undefined);

// Values that expand past 128 MiB once read, though their table is small, are left out the same way.
const long = "x".repeat(50000), wide = S.prepareSync([entry({residuals:rows(2700).map(r => ({...r, note:long}))})]);
assert.match(wide.notes[0], /its 2700 exact source values are more than a project can keep \(more than 128 MiB once read\)/);
assert.equal(record(wide).metadata.residuals, undefined);

// Values within the limit are written as before.
const small = S.prepareSync([entry({residuals:rows(999)})]);
assert.deepEqual(small.notes, []);
assert.equal(record(small).metadata.residuals.length, 999);

// A record past the limits without exact values to drop is left out with its original.
const omitted = S.prepareSync([entry({provenance:{version:1, huge:new Array(MAX_CELLS + 10).fill(7), files:[{name:"Board.PcbDoc", bytes:original, sha256}]}})]);
assert.deepEqual(omitted.refs, []);
assert.equal(omitted.files.size, 0, "neither the record nor its original is written");
assert.match(omitted.notes[0], /^Board\.PcbDoc: its import record is more than a project can keep \(\d+ table cells, at most 4000000\) and was left out, with its copy of the original\./);

// The reader names the bound, before it decodes anything; the probe finds it without decoding at all.
const header = {kind:S.HEADER_KIND, formatVersion:S.FORMAT, id:"scope-1"};
const inputRow = {kind:"input", id:"input-000000", name:"Board.PcbDoc", sha256, byteLength:original.length, metadata:{documents:["doc-1"]}};
const projection = {kind:"projection", id:"projection", documents:["doc-1"], names:["Board.PcbDoc"],
  table:{version:1, strings:["a"], values:{report:{translator:"altium", kinds:[]}, provenance:{version:1}, many:["i", MAX_CELLS + 1, 0, ""]}}};
const over = enc.encode([header, inputRow, projection].map(S.canonical).join("\n") + "\n");
const overRef = {kind:"importIndex", id:"scope-1", path:".waffle/imports/" + sha256 + "/bindings-scope-1.json"};
const limitMessage = "Import binding table exceeds its row limit: 4000001 cells, at most 4000000.";
assert.throws(() => S.parse(over, overRef), {message:limitMessage, code:"import-record-limit"});
const lost = S.probe(over, overRef);
assert.equal(lost.limit, true);
assert.deepEqual(lost.documents, ["doc-1"]);
assert.equal(S.unreadableNote(lost).level, "info");
assert.match(S.unreadableNote(lost).text, /^The import record \.waffle\/imports\/[0-9a-f]{64}\/bindings-scope-1\.json is larger than Waffle reads \(Import binding table exceeds its row limit: 4000001 cells, at most 4000000\)\. The project opens without it and keeps the record and its original file/);
assert.equal(S.probe(small.files.get(small.refs[0].path), small.refs[0]), null, "a readable record passes the probe");
// Any other failure is a warning naming the error, and the record's original is still found.
const truncated = over.slice(0, over.length - 10), damaged = S.probe(truncated, overRef);
assert.equal(damaged.limit, false);
assert.equal(S.unreadableNote(damaged).level, "warning");
assert.match(S.unreadableNote(damaged).text, /could not be read: Incomplete retained import index\. The project opens without it and keeps the record and its original file unchanged\.$/);
assert.deepEqual(damaged.inputs.map(r => r.sha256), [sha256]);
assert.deepEqual(S.unreadable(enc.encode("not json"), overRef, Error("bad")).inputs, [{kind:"input", id:"input-000000", sha256, guessed:true}],
  "a record with no readable header keeps the original its path names");
// Its input rows are read no further than a readable record's (500 files).
const crowded = enc.encode([header, ...Array.from({length:600}, (_, i) => ({...inputRow, id:"input-" + String(i).padStart(6, "0")})), projection].map(S.canonical).join("\n") + "\n");
assert.equal(S.unreadable(crowded, overRef, Error("bad")).inputs.length, 500);

async function main() {
  // A project whose record cannot be read opens without it, with the record and its original as members.
  const fixture = path.join(__dirname, "../fixtures/format-2/instrument"), name = "Instrument.waffle";
  const disk = p => new Uint8Array(fs.readFileSync(path.join(fixture, p)));
  const manifest = F.serialize(F.edit(M.parse(disk(name)), {put:[overRef]}));
  const folder = new Map([[name, manifest], [overRef.path, over], [S.logical(sha256), original]]);
  const read = async p => folder.get(p) ?? (p === S.IGNORE ? enc.encode(S.ignoreText) : disk(p));
  const opened = await Z.verifyClosure({manifestPath:name, read});
  // Save as ZIP reads a readable record's originals from the import (original) and an unreadable one's from its path.
  const saving = await Z.verifyClosure({manifestPath:name, read, original:async (binding, row) => disk(S.logical(row.sha256))});
  assert.deepEqual(saving.unreadable.map(u => u.path), [overRef.path]);
  assert.deepEqual(saving.files.get(S.logical(sha256)), original);
  assert.equal(saving.version, opened.version);
  const plain = await Z.verifyClosure({manifestPath:name, read:async p => p === S.IGNORE ? enc.encode(S.ignoreText) : disk(p)});
  assert.deepEqual(opened.indexes.map(b => b.ref.id), plain.indexes.map(b => b.ref.id), "the readable records still open");
  assert.deepEqual(opened.unreadable.map(u => [u.path, u.limit, u.reason]), [[overRef.path, true, limitMessage.slice(0, -1)]]);
  assert.equal(opened.members.find(m => m.path === overRef.path).sha256, F.sha256(over));
  assert.equal(opened.members.find(m => m.path === S.logical(sha256)).sha256, sha256, "its original is a member");
  // A record in the form only test builds wrote (a source grid and hashes for its exact values) is unreadable, not one
  // without exact values: the project opens, says so, and keeps the record byte for byte.
  const gridRef = {kind:"importIndex", id:"scope-8", path:overRef.path.replace("scope-1", "scope-8")};
  const gridded = enc.encode([{...header, id:"scope-8"}, inputRow, {kind:"projection", id:"projection", documents:["doc-1"], names:["Board.PcbDoc"],
    report:{translator:"altium", kinds:[]}, provenance:{version:1, exactGrid:grid, exactWitness:"w1:500:AAAAAAAAAAA="}}].map(S.canonical).join("\n") + "\n");
  const griddedManifest = F.serialize(F.edit(M.parse(disk(name)), {put:[gridRef]}));
  const beside = await Z.verifyClosure({manifestPath:name, read:async p => p === name ? griddedManifest : p === gridRef.path ? gridded : read(p)});
  assert.deepEqual(beside.unreadable.map(u => [u.path, u.limit]), [[gridRef.path, false]]);
  assert.deepEqual(beside.files.get(gridRef.path), gridded, "the record is kept as it is");
  assert.ok(beside.members.some(m => m.path === S.logical(sha256)), "and so is its original");
  assert.deepEqual([S.unreadableNote(beside.unreadable[0]).level, S.probe(gridded, gridRef).reason],
    ["warning", "Its exact source values are in a form that only test builds wrote"]);
  assert.match(S.exportNotes([S.unreadableGroup(beside.unreadable[0])])[0], /could not be read\. This output has none of its exact source values/);
  // A project ZIP holds both.
  const zip = await Z.archive({...opened, read:async p => p === S.IGNORE ? enc.encode(S.ignoreText) : opened.files.get(p)});
  const names = Buffer.from(zip.bytes).toString("latin1");
  assert.ok(names.includes("Instrument/" + overRef.path) && names.includes("Instrument/" + S.logical(sha256)), "the ZIP keeps the record and its original");
  // The folder worker probes a project's records at open, off the editor's thread.
  const probed = await WaffleFolderProjectEngine.create().run({op:"probeRecords", records:[{ref:overRef, file:{path:overRef.path, bytes:over}},
    {ref:small.refs[0], file:{path:small.refs[0].path, bytes:small.files.get(small.refs[0].path)}}]});
  assert.deepEqual(probed.map(u => [u.path, u.limit]), [[overRef.path, true]]);
  // A record with an unreadable first line and no original on disk still opens: the original its path names is optional.
  const gone = {kind:"importIndex", id:"scope-9", path:".waffle/imports/" + "a".repeat(64) + "/bindings-scope-9.json"};
  const garbled = F.serialize(F.edit(M.parse(disk(name)), {put:[gone]}));
  const missing = await Z.verifyClosure({manifestPath:name, read:async p => p === name ? garbled : p === gone.path ? enc.encode("garbled\n") :
    p === S.IGNORE ? enc.encode(S.ignoreText) : p.startsWith(".waffle/imports/aaaa") ? null : disk(p)});
  assert.deepEqual(missing.unreadable.map(u => [u.path, u.limit]), [[gone.path, false]]);
  assert.equal(missing.members.some(m => m.path === S.logical("a".repeat(64))), false, "an absent guessed original is no member");
  // Only an absent file is absent: any other failure to read it is reported.
  await assert.rejects(Z.verifyClosure({manifestPath:name, read:async p => p === name ? garbled : p === gone.path ? enc.encode("garbled\n") :
    p === S.IGNORE ? enc.encode(S.ignoreText) : p.startsWith(".waffle/imports/aaaa") ? Promise.reject(Error("permission denied")) : disk(p)}), /permission denied/);
  // A save (and a save-as) keeps both, even when a readable re-import of the same original is discarded.
  const notes = [], again = S.prepareSync([{...entry({residuals:rows(10)}), scopeId:"scope-2"}]);
  for (const [p, data] of again.files) folder.set(p, data);
  const plan = await U.sidecarPlan({host:{info:note => notes.push(note), fileSession:() => "session"}, entries:[],
    prior:[overRef, again.refs[0]], read});
  assert.deepEqual(plan.refs, [overRef], "the unreadable record stays referenced");
  assert.deepEqual(plan.plan.filter(p => p.remove).map(p => p.path), [again.refs[0].path], "the discarded record goes, its shared original stays");
  assert.ok(plan.members.some(m => m.path === S.logical(sha256) && m.sha256 === sha256));
  // A save before the reports load installs the unreadable record with the readable ones, so its note is not lost.
  const alerts = [], first = {};
  let live = first;
  const tell = session => U.announceUnreadable({fileSession:()=>live, info:text=>alerts.push(text)}, session, [lost]);
  await tell({});
  assert.equal(alerts.length,0,"a file session that is no longer open is told nothing");
  await tell(first);
  await tell(first);
  const second = live = {};
  await tell(second);
  live = first;
  await tell(first);
  assert.equal(alerts.length,2,"one notice per file session");
  const parked = await U.sidecarPlan({host:{info(){}, fileSession:() => "active"}, fileSession:"parked",
    prior:[overRef, again.refs[0]], read});
  assert.equal(installed.at(-1).session, "parked");
  assert.ok(parked.refs.some(r=>r.path===again.refs[0].path), "the parked session keeps its own readable import");
  assert.deepEqual(installed.at(-1).lost.map(g => g.exactNote), [S.unreadableGroup(lost).exactNote]);
  // That save marks the reports loaded, so it tells the record itself when the open-time notice never did, once.
  const late = [], fresh = {}, save = () => U.sidecarPlan({host:{info:text => late.push(text), fileSession:() => fresh}, prior:[overRef, again.refs[0]], read});
  await save();
  await save();
  assert.equal(late.filter(text => text.includes(overRef.path)).length, 1, "a save before the reports load tells the unreadable record once");

  // MCP: an import past the limit says so (notes), counts only the inputs it kept, and later outputs repeat it.
  const mini = Waffle.project("Mini"), board = mini.documents.find(d => d.kind === "pcb");
  const write = provenance => {
    const {head, members} = nativeSave(mini, {translator:"altium", kinds:[]},
      {version:1, ...provenance, files:[{name:"Board.PcbDoc", path:"Board.PcbDoc", sha256}]}, [{name:"Board.PcbDoc", path:"Board.PcbDoc", bytes:original}]);
    return [head, members];
  };
  const [made, files] = write({exactValues:past, precision:{version:1, scopeId:"import", documents:[board.id], rows:[]}});
  assert.equal(made.retained_inputs, 1);
  assert.equal(made.bytes, [...files.values()].reduce((n, data) => n + data.length, 0));
  assert.match(made.notes[0], /its 1234567 exact source values are more than a project can keep/);
  const [none, bare] = write({huge:new Array(MAX_CELLS + 10).fill(7)});
  assert.equal(none.retained_inputs, 0, "no record, no retained input");
  assert.deepEqual([none.originals, [...bare.keys()].some(path => path.endsWith("/source"))], [[], false], "nor its original");
  assert.throws(() => H.run({action:"initial_next"}), /Start the new project/);
  // A host that gives up, or a step that fails, leaves no project behind.
  const start = model => H.run({action:"initial", report:{translator:"altium", kinds:[]}, provenance:{version:1}, sources:[]}, JSON.stringify(model));
  start(mini);
  H.run({action:"initial_stop"});
  assert.throws(() => H.run({action:"initial_next"}), /Start the new project/);
  start({...mini, documents:[{...board, items:[{kind:"no such kind", id:"x"}]}]});
  let failed;
  for (let n = 0; n < 100 && !failed; n++) try { H.run({action:"initial_next"}); } catch (error) { failed = error; } // silent: probe
  assert.ok(failed && !/Start the new project/.test(failed.message), "the step fails: " + failed?.message);
  assert.throws(() => H.run({action:"initial_next"}), /Start the new project/);
  // Reopen it with the over-limit record beside its own.
  files.set(made.manifest, F.serialize(F.edit(M.parse(files.get(made.manifest)), {put:[overRef]})));
  files.set(overRef.path, over);
  let step = H.run({action:"start", full:true}, B.encode(files.get(made.manifest)));
  while (step.request) step = H.run({action:"feed", path:step.request.path}, B.encode(files.get(step.request.path)));
  const [head] = H.run({action:"project"});
  assert.equal(head.import_notes.length, 1);
  assert.match(head.import_notes[0], /is larger than Waffle reads/);
  const [proof] = H.run({action:"export_provenance"}), [scoped] = H.run({action:"export_provenance", documentId:board.id});
  const leftOut = "Board.PcbDoc: 1234567 exact source values were left out when it was imported. This output uses them rounded to 1 nm.";
  assert.deepEqual(proof.import_notes, [leftOut,
    "The import record " + overRef.path + " could not be read. This output has none of its exact source values and uses values rounded to 1 nm."]);
  assert.deepEqual(scoped.import_notes, [leftOut], "an output of the board says only what concerns the board");
  // list_source_rules (read_rules): the unreadable record answers with its note.
  assert.match(H.run({action:"read_rules", path:overRef.path, documentId:board.id}, B.encode(over)).note, /is larger than Waffle reads/);
  const own = [...files.keys()].find(p => /bindings-/.test(p) && p !== overRef.path);
  assert.deepEqual(H.run({action:"read_rules", path:own, documentId:board.id}, B.encode(files.get(own))), {rules:undefined});
  console.log("import-sidecar-bounds: ok");
}
require("../support/async-suite.cjs")(main);
