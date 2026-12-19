"use strict";
// An import record is bounded when it is written as well as when it is read (issue 590): a binding too large to
// keep leaves its exact values out and says so, a record over the reader's limits names the limit, and a project
// whose record cannot be read still opens without it.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const name of ["model","source-file","sexpr","revisions","zip","shared/encoding-crypto/vendor/zipjs-deflate",
  "format-2-codec","format-2-units","format-2-values","format-2-model","format-2-models","format-2-closure",
  "import-sidecars","project-archive"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, S = WaffleImportSidecars, Z = WaffleProjectArchive;
const enc = new TextEncoder(), MAX_CELLS = 4000000;

const original = enc.encode("original source bytes"), sha256 = F.sha256(original);
const entry = extra => ({scopeId:"scope-1", documents:["doc-1"], names:["Board.PcbDoc"],
  report:{translator:"altium", kinds:[], notes:["Imported."]},
  provenance:{version:1, files:[{name:"Board.PcbDoc", bytes:original, sha256}]}, ...extra});

// Exact values past the cell limit: the record is kept without them, with a note, and reads back.
const row = i => ({owner:"doc-1", id:"item-" + i, recordKind:"track", property:"/width", unit:"nm", nativeValue:i, numerator:"1", denominator:"2"});
const residuals = [...Array.from({length:999}, (_, i) => row(i)), {...row(999), samples:Array.from({length:MAX_CELLS}, (_, i) => i)}];
const kept = S.prepareSync([entry({residuals})]);
assert.equal(kept.refs.length, 1, "the import record is kept");
assert.equal(kept.notes.length, 1);
assert.match(kept.notes[0], /^Board\.PcbDoc: its 1000 exact source values are more than a project can keep \(\d+ table cells, at most 4000000\) and were left out\. The project opens and edits normally\. Saving back to the source format uses values rounded to 1 nm\.$/);
assert.ok(kept.files.has(S.logical(sha256)), "the original stays retained");
const reread = S.parse(kept.files.get(kept.refs[0].path), kept.refs[0]);
assert.equal(reread.metadata.residuals, undefined, "no exact values were written");
assert.deepEqual(reread.metadata.report.notes, ["Imported.", kept.notes[0]], "the saved report says what was left out");

// Rows that cannot fit by their count alone are left out without packing them first.
const many = Array.from({length:MAX_CELLS / 8 + 1}, (_, i) => row(i));
const counted = S.prepareSync([entry({residuals:many})]);
assert.match(counted.notes[0], /its 500001 exact source values are more than a project can keep \(4000008 table cells or more, at most 4000000\)/);
assert.equal(S.parse(counted.files.get(counted.refs[0].path), counted.refs[0]).metadata.residuals, undefined);

// The same values within the limit are written as before.
const small = S.prepareSync([entry({residuals:residuals.slice(0, 999)})]);
assert.deepEqual(small.notes, []);
assert.equal(S.parse(small.files.get(small.refs[0].path), small.refs[0]).metadata.residuals.length, 999);

// A record past the limits without exact values to drop is left out with its original.
const huge = Array.from({length:MAX_CELLS + 10}, (_, i) => i);
const omitted = S.prepareSync([entry({provenance:{version:1, huge, files:[{name:"Board.PcbDoc", bytes:original, sha256}]}})]);
assert.deepEqual(omitted.refs, []);
assert.equal(omitted.files.size, 0, "neither the record nor its original is written");
assert.match(omitted.notes[0], /^Board\.PcbDoc: its import record is more than a project can keep \(\d+ table cells, at most 4000000\) and was left out, with its copy of the original\./);

// The reader names the bound, before it decodes anything.
const projection = {kind:"projection", id:"projection", documents:["doc-1"], names:["Board.PcbDoc"],
  table:{version:1, strings:["a"], values:{report:{translator:"altium", kinds:[]}, provenance:{version:1}, many:["i", MAX_CELLS + 1, 0, ""]}}};
const header = {kind:S.HEADER_KIND, formatVersion:S.FORMAT, id:"scope-1"};
const inputRow = {kind:"input", id:"input-000000", name:"Board.PcbDoc", sha256, byteLength:original.length, metadata:{}};
const over = enc.encode([header, inputRow, projection].map(S.canonical).join("\n") + "\n");
const overRef = {kind:"importIndex", id:"scope-1", path:".waffle/imports/" + sha256 + "/bindings-scope-1.json"};
assert.throws(() => S.parse(over, overRef), {message:"Import binding table exceeds its row limit: 4000001 cells, at most 4000000."});

// A project whose record cannot be read opens without it: the record stays a member, byte for byte.
async function main() {
  const fixture = path.join(__dirname, "../fixtures/format-2/instrument"), name = "Instrument.waffle";
  const disk = p => new Uint8Array(fs.readFileSync(path.join(fixture, p)));
  const manifest = F.serialize(F.edit(M.parse(disk(name)), {put:[overRef]}));
  const opened = await Z.verifyClosure({manifestPath:name, read:async p => p === name ? manifest : p === overRef.path ? over : disk(p)});
  const plain = await Z.verifyClosure({manifestPath:name, read:async p => disk(p)});
  assert.deepEqual(opened.indexes.map(b => b.ref.id), plain.indexes.map(b => b.ref.id), "the readable records still open");
  assert.deepEqual(opened.unreadable, [{path:overRef.path, id:"scope-1", reason:"Import binding table exceeds its row limit: 4000001 cells, at most 4000000."}]);
  assert.equal(opened.members.find(m => m.path === overRef.path).sha256, F.sha256(over));
  assert.equal(opened.members.some(m => m.path === S.logical(sha256)), false, "its original is not reached without the record");
  assert.match(S.unreadableNote(overRef.path, opened.unreadable[0].reason),
    /could not be read \(Import binding table exceeds its row limit: 4000001 cells, at most 4000000\)\. The project opens without it/);
  console.log("import-sidecar-bounds: ok");
}
main().catch(error => { console.error(error); process.exit(1); });
