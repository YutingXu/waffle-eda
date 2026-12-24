"use strict";

const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js"); // merge3 reads net tags from Waffle.isNetTag
require("../../app/kernel/format2/source-file.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/format2/format-2-units.js");
require("../../app/kernel/format2/format-2-values.js");
require("../../app/kernel/format2/format-2-model.js");
require("../../app/packages/translator-worker/import-sidecars.js");
require("../../app/kernel/format2/format-2-closure.js");
require("../../app/kernel/format2/folder-project-engine.js");
require("../../app/packages/history-diff-merge/format-2-git.js");
require("../../app/packages/history-diff-merge/merge3.js");
require("../../app/packages/pcb-stackup/stackup.js");
const F = globalThis.WaffleFormat2;
const {mergeRecords, run} = globalThis.WaffleFormat2Git;
const M3 = globalThis.WaffleMerge3;

const sheet = {kind:"schematic", formatVersion:"2.0", id:"sheet", requires:[]};
const label = (id, fields = {}) => ({kind:"label", id, at:[0, 0], text:"A", ...fields});
const line = row => F.canonical(row) + "\n";
const contents = (header, ...rows) => line(header) + rows.sort((a, b) => F.compare(a.id, b.id)).map(line).join("");
const clean = (base, ours, theirs, wanted) => assert.deepEqual(mergeRecords(base, ours, theirs), {text:wanted, conflicts:[]});

const baseline = contents(sheet, label("item"), label("remove"));
const left = contents(sheet, label("item", {at:[4, 2]}), label("left"));
const right = contents(sheet, label("item", {text:"B"}), label("remove"), label("right"));
const expected = contents(sheet, label("item", {at:[4, 2], text:"B"}), label("left"), label("right"));
clean(baseline, left, right, expected);
clean(baseline, right, left, expected);
clean(baseline, left, left, left);
clean(baseline, baseline, "", "");
clean("", left, left, left);

const sortedOurs = contents(sheet, label("Z"), label("\u{10000}"));
const sortedTheirs = contents(sheet, label("a"), label("\ue000"));
clean(contents(sheet), sortedOurs, sortedTheirs, contents(sheet, label("Z"), label("a"), label("\ue000"), label("\u{10000}")));

const conflict = (base, ours, theirs, id, fields = []) => {
  const merged = mergeRecords(base, ours, theirs);
  assert.equal(merged.text, null);
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.conflicts[0].id, id);
  assert.deepEqual(merged.conflicts[0].fields, fields);
};
conflict(baseline, left, contents(sheet, label("item", {at:[9, 2]}), label("remove")), "item", ["at"]);
conflict(baseline, left, contents(sheet, label("item", {angle:3}), label("remove")), "item", ["angle", "at"]);
conflict(baseline, left, contents(sheet, label("item"), label("remove", {text:"Changed"})), "remove");
conflict(baseline, left, contents(sheet, label("item"), label("remove"), label("left", {text:"Same ID"})), "left");
conflict(baseline, left, contents({...sheet, id:"another"}), "sheet");
conflict(baseline, left, contents({...sheet, formatVersion:"2.1"}), "sheet");

const board = {kind:"pcb", formatVersion:"2.0", id:"board"};
const resistor = (fields = {}) => contents(board, {kind:"part", id:"resistor", at:[10_000_000, 10_000_000],
  angle:0, layer:"Top", def:"resistor-top", ref:"R1", value:"10k", ...fields});
const bottom = {layer:"Bottom", def:"resistor-bottom"}, rotated = {angle:270_000_000_000};
clean(resistor(), resistor(bottom), resistor(rotated), resistor({...bottom, ...rotated}));
clean(resistor(), resistor(rotated), resistor(bottom), resistor({...bottom, ...rotated}));
const moved = {at:[12_000_000, 10_000_000]}, labelOffset = {valueAt:[1_000_000, 2_000_000]};
clean(resistor(), resistor(moved), resistor(rotated), resistor({...moved, ...rotated}));
clean(resistor(), resistor(labelOffset), resistor(moved), resistor({...labelOffset, ...moved}));
conflict(resistor(), resistor(moved), resistor({at:[10_000_000, 14_000_000]}), "resistor", ["at"]);
conflict(resistor(), resistor({value:"22k"}), resistor({value:"47k"}), "resistor", ["value"]);
conflict(resistor(), resistor({...bottom, ...rotated}), resistor({angle:180_000_000_000}), "resistor", ["angle"]);
conflict(resistor(), resistor({mirror:true}), resistor(rotated), "resistor", ["angle", "mirror"]);

const continued = {...sheet, formatVersion:"2.1", "x-owner":{opaque:"\u00e9"}};
const future = {kind:"futureThing", id:"other", coordinates:[123, 456], "x-content":{"escaped":"æ\r\n"}};
const original = contents(continued, label("item", {"x-row":[true, "ø"]}), future);
const ours = contents({...continued, entryPoint:"Top"}, label("item", {"x-row":[true, "ø"], text:"New"}), future);
const theirs = contents(continued, label("item", {"x-row":[false, "ø"]}), future, label("same"));
clean(original, ours, theirs,
  contents({...continued, entryPoint:"Top"}, label("item", {"x-row":[false, "ø"], text:"New"}), future, label("same")));
conflict(original, contents(continued, label("item"), {...future, x:1}),
  contents(continued, label("item"), {...future, y:1}), "other");

const extension = ' "x-bytewise" : { "escaped":"\\u0061", "number":9007199254740997321 } ';
const opaque = '{"kind":"futureThing","id":"opaque", "data":[1.20e4,"\\u0061"]}\n';
const withExactFields = (record, rawExtension = extension) => line(continued) +
  line(record).slice(0, -2) + "," + rawExtension + "}\n" + opaque;
clean(withExactFields(label("item")), withExactFields(label("item", {at:[8, 0]})),
  withExactFields(label("item", {text:"B"}), extension.replace("9007199254740997321", "9007199254740997999")),
  withExactFields(label("item", {at:[8, 0], text:"B"}), extension.replace("9007199254740997321", "9007199254740997999")));
const partWithExactFields = fields => resistor(fields).replace('"2.0"', '"2.1"').slice(0, -2) +
  "," + extension + "}\n" + opaque.replace('"opaque"', '"z-opaque"');
clean(partWithExactFields(), partWithExactFields(bottom), partWithExactFields(rotated),
  partWithExactFields({...bottom, ...rotated}));

const crlf = text => text.replace(/\n/g, "\r\n");
clean(crlf(baseline), crlf(left), crlf(right), crlf(expected));

const project = {kind:"project", formatVersion:"2.0", id:"project", name:"Project"};
const member = id => ({kind:"document", id, docKind:"schematic", name:"Sheet", path:"Sheet.wsch"});
conflict(contents(project), contents(project, member("a")), contents(project, member("b")), "project");
assert.throws(() => mergeRecords(contents(sheet), contents(sheet), "invalid\n"), /Invalid JSON/);
assert.throws(() => mergeRecords(contents(sheet), contents(sheet), contents(sheet), "pcb"), /file kind/);

async function reviewStage(inputs, formatVersion, document = sheet) {
  const encoder = new TextEncoder(), objects = {};
  function put(text) {
    const bytes = encoder.encode(text), hash = F.sha256(bytes);
    objects[hash] = bytes;
    return hash;
  }
  const manifest = "Project.waffle", name = document.kind === "pcb" ? "Board" : "Sheet", path = name + F.documentSuffix[document.kind];
  const root = put(contents({...project, formatVersion}, {...member(document.id), docKind:document.kind, name, path}));
  const revisions = ["base", "ours", "theirs"].map((revision, index) => {
    const doc = put(inputs[index]);
    return {revision, blob:doc, manifest, files:{[manifest]:root, [path]:doc}};
  });
  return (await run({bundle:{objects, revisions}, reviewStages:[{path, stages:["base", "ours", "theirs"]}]})).value;
}

// A board's stack is a settings row and a row per layer, so two branches can each change it and conflict in no row. The
// merge asks for the rigid-flex module, reads the stack whole and refuses one that does not fit.
const M = globalThis.WaffleFormat2Model, S = globalThis.WaffleStackup;
const textOf = file => new TextDecoder().decode(F.serialize(file));
function flexBoard(copper = 4) {
  const project = Waffle.project("Flex", []), doc = project.documents.find(d => d.kind === "pcb"), stack = S.preset(copper);
  delete stack.derived;
  Object.assign(doc, {id: "board", outline: [[0, 0], [60, 0], [60, 20], [0, 20]], stackup: JSON.parse(JSON.stringify(stack))});
  project.documents = [doc];
  return textOf(M.fromEditor(project).files.find(({file}) => file.header.kind === "pcb").file);
}
function branch(base, change) {
  const file = M.parse(base), doc = M.document(file, {name: "Board"}), next = JSON.parse(JSON.stringify(doc));
  change(next);
  return textOf(F.edit(file, M.documentEdits(file, next, {settings: true, settingsBefore: doc})));
}
const layerStack = count => doc => {
  const known = new Set(doc.stackup.layers.map(l => l.key)), rows = S.preset(count).layers;
  const plan = S.plan(doc, new Map(), rows.map(l => l.key && known.has(l.key) ? {...l, source: l.key} : l), {});
  assert.deepEqual(plan.problems, []);
  S.apply(doc, new Map(), plan);
};
const innerFlex = doc => { doc.stackup.substacks = [{id: "in", name: "Inner flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], doc.stackup.layers.filter(S.isCopper))}]; };
const halves = x => doc => { doc.stackup.regions = [[0, x], [x, 60]].map(([a, b], i) => ({id: i ? "at-" + x : "board", name: "Half " + (i + 1), stack: "main", points: [[a, 0], [b, 0], [b, 20], [a, 20]]})); };
const base4 = flexBoard(), base2 = flexBoard(2);
const misfits = [["inner flex and 2 layers", base4, innerFlex, layerStack(2), /Inner flex: copper layer .* must share a copper layer of the main stack/],
  ["2 layers and inner flex", base4, layerStack(2), innerFlex, /must share a copper layer/],
  ["both add the same inner layers", base2, layerStack(4), layerStack(4), /need a dielectric between them/]]
  .map(([what, base, ours, theirs, reason]) => ({what, inputs: [base, branch(base, ours), branch(base, theirs)], reason}));
for (const {what, inputs} of misfits) assert.equal(mergeRecords(...inputs).needs, "rigid-flex", what);
const thickness = (key, value) => doc => { doc.stackup.layers.find(l => l.key === key).thickness = value; };
const fitting = [base4, branch(base4, thickness("Top", .07)), branch(base4, innerFlex)];
assert.equal(mergeRecords(fitting[0], fitting[1], fitting[0]).needs, undefined, "one side's stack needs no check");
const grid = branch(base4, doc => { doc.grid = .1; }), outline = branch(base4, doc => { doc.outline[1][0] = doc.outline[2][0] = 61; });
for (const [ours, theirs] of [[grid, outline], [fitting[1], outline], [fitting[2], branch(base4, doc => { doc.notes = ["Note"]; })]])
  assert.ok(ours !== base4 && theirs !== base4 && !("needs" in mergeRecords(base4, ours, theirs)), "settings beside the stack need no check");
require("../../app/packages/pcb-stackup/rigid-flex.js");
for (const {what, inputs, reason} of misfits) {
  const merged = mergeRecords(...inputs);
  assert.equal(merged.text, null, what);
  assert.match(merged.conflicts[0].label, reason, what);
}
for (const [ours, theirs] of [[1, 2], [2, 1]]) {
  const merged = mergeRecords(fitting[0], fitting[ours], fitting[theirs]), {stackup} = M.document(M.parse(merged.text), {name: "Board"});
  assert.deepEqual([merged.conflicts, stackup.substacks.length, stackup.layers.find(l => l.key === "Top").thickness], [[], 1, .07]);
}

require("../support/async-suite.cjs")(async () => {
  const competing = contents(sheet, label("item", {angle:3}), label("remove"));
  const review = await reviewStage([baseline, left, competing], "2.0");
  assert.equal(review.exact, false);
  assert.deepEqual(review.atomic.map(({owner, id, fields}) => ({owner, id, fields})),
    [{owner:"sheet", id:"item", fields:["angle", "at"]}]);
  assert.equal(review.stages[0].project.documents[0].id, "sheet");
  assert.deepEqual(await reviewStage([original, ours, theirs], "2.1"), {exact:true});
  const separate = await reviewStage([resistor(), resistor(bottom), resistor(rotated)], "2.0", board);
  assert.deepEqual(separate.atomic, []);
  const reviewMerge = review => M3.merge(...review.stages.map(stage => stage.project), {nativeConflicts:review.atomic});
  const cleanPart = reviewMerge(separate);
  assert.equal(cleanPart.conflicts.length, 0);
  assert.deepEqual(cleanPart.project.documents[0].items.map(({layer, angle}) => [layer, angle]), [["Bottom", 90]]);
  // The merge view decides a stack as a whole, so a conflict in nothing but the stack opens there with both sides to choose.
  const both = [base4, branch(base4, halves(20)), branch(base4, halves(40))];
  assert.deepEqual(mergeRecords(...both).conflicts.map(c => [c.kind, c.fields]), [["documentSettings", ["value"]]]);
  for (const inputs of [both, ...misfits.map(m => m.inputs)]) {
    const stack = await reviewStage(inputs, "2.0", {...board, id: "board"});
    assert.deepEqual([stack.exact, stack.atomic], [false, []]);
    const result = reviewMerge(stack);
    for (const side of ["ours", "theirs"]) {
      const doc = M3.resolve(result, Object.fromEntries(result.conflicts.map(c => [c.id, side]))).documents[0];
      assert.equal(WaffleRigidFlex.misfit(doc), "");
    }
  }
  assert.equal((await reviewStage([both[0], both[1], branch(both[2], doc => { doc.notes = ["Theirs"]; })], "2.0", board)).exact, true,
    "another setting in conflict needs the exact records");
  const partReview = await reviewStage([resistor(), resistor({...bottom, ...rotated}), resistor({angle:180_000_000_000})], "2.0", board);
  assert.equal(partReview.exact, false);
  assert.deepEqual(partReview.atomic.map(({owner, id, fields}) => ({owner, id, fields})),
    [{owner:"board", id:"resistor", fields:["angle"]}]);
  const reviewed = reviewMerge(partReview);
  const chosen = M3.resolve(reviewed, {[reviewed.conflicts[0].id]:"theirs"});
  assert.deepEqual(chosen.documents[0].items.map(({layer, angle}) => [layer, angle]), [["Bottom", 180]]);
  const E = globalThis.WaffleFolderProjectEngine, encode = text => new TextEncoder().encode(text);
  const manifestRaw = contents(project, {...member("other"), name:"Other",path:"Other.wsch"});
  const manifest = {path:"Project.waffle", bytes:encode(manifestRaw), sha256:F.sha256(encode(manifestRaw))};
  const edited = E.dataOf(encode(left)), current = {path:"Sheet.wsch", bytes:encode(crlf(left)), sha256:F.sha256(encode(crlf(left)))};
  const owner = {id:"sheet",kind:"schematic",reference:line(member("sheet"))};
  const request = {path:"Sheet.wsch", owner, edited, manifest, current};
  assert.deepEqual((await run({resolveOwner:{...request,chooseEdit:false}})).value, []);
  const restore = (await run({resolveOwner:{...request,chooseEdit:true}})).value;
  assert.deepEqual(restore.map(({path,expected}) => ({path,expected})), [{path:manifest.path,expected:manifest.sha256}]);
  assert.equal(new TextDecoder().decode(E.bytesOf(restore[0])), manifestRaw + owner.reference);
  const recreate = (await run({resolveOwner:{...request,current:null,chooseEdit:true}})).value;
  assert.deepEqual(recreate[0], {path:"Sheet.wsch",expected:null,data:edited});
  await assert.rejects(run({resolveOwner:{...request,current:{...current,bytes:encode(right)},chooseEdit:true}}), /changed on disk/);
  await assert.rejects(run({resolveOwner:{...request,path:"Unrelated.wsch",chooseEdit:true}}), /membership changed/);
  console.log("Native record merge preserves independent edits, ordering, opaque data, and original conflict inputs.");
});
