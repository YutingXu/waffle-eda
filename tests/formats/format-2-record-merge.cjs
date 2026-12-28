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

  // Step 1: deterministic projectSetting IDs, key-matched projectSetting merges, 3-way waiver list merges, and 1-line clearance row.
  {
    require("../../app/shared/encoding-crypto/sha256.js");
    require("../../app/kernel/records/design-query-record.js");
    require("../../app/kernel/records/revision-record.js");
    require("../../app/kernel/format2/format-2-upgrades.js");
    require("../../app/packages/translator-worker/translator-provenance.js");
    require("../../app/kernel/model/revision-store.js");
    require("../../app/packages/drc/rules.js");
    require("../../app/kernel/records/project-rules.js");
    require("../../app/packages/insights/net-intent.js");
    require("../../app/packages/assemblies/assembly-cable.js");
    require("../../app/packages/assemblies/assembly-rows.js");
    const P = globalThis.WaffleProjectRules, Rows = globalThis.WaffleAssemblyRows;
    const makeProject = (name = "Demo") => {
      const p = Waffle.project(name, []);
      p.id = "01900000-0000-7000-8000-000000000001";
      return p;
    };
    const manifestText = (p, previous) => previous ? textOf(F.edit(previous, M.manifestEdits(previous, p))) : textOf(M.fromEditor(p).files.find(({file}) => file.header.kind === "project").file);
    const w = (id, key, note, extra = {}) => ({id, key, check: "assembly.contact-apart", holds: "until-changed", note, created: 1700000000000, title: "Contact apart", objects: [], geometry: {}, places: [{path: "", id: "01900000-0000-7000-8000-000000000010"}], ...extra});
    const baseProj = makeProject(), baseText = manifestText(baseProj), baseFile = M.parse(baseText, {kind: "project"});
    const cloneProj = p => JSON.parse(JSON.stringify(p));

    // Deterministic projectSetting ID across two independent branches adding waivers for the first time (0 -> +1 vs +1).
    const oursP = cloneProj(baseProj), theirsP = cloneProj(baseProj);
    oursP.waivers = {version: 1, list: [w("w-a", "k1", "Left note")]};
    theirsP.waivers = {version: 1, list: [w("w-b", "k2", "Right note")]};
    const oursText = manifestText(oursP, baseFile), theirsText = manifestText(theirsP, baseFile);
    const idOfSetting = (txt, key) => [...M.parse(txt, {kind: "project"}).records()].find(r => r.kind === "projectSetting" && r.key === key)?.id;
    assert.equal(idOfSetting(oursText, "waivers"), idOfSetting(theirsText, "waivers"), "new projectSetting gets deterministic ID");
    const merged01 = mergeRecords(baseText, oursText, theirsText, "project");
    assert.deepEqual(merged01.conflicts, []);
    const merged01Proj = M.manifest(M.parse(merged01.text, {kind: "project"})).project;
    assert.deepEqual(merged01Proj.waivers.list.map(x => x.id), ["w-a", "w-b"]);
    assert.equal(mergeRecords(baseText, theirsText, oursText, "project").text, merged01.text, "waiver merge is symmetric");

    // Existing saved projectSetting ID is preserved on re-save, and 0.8.9 random IDs still match by key and merge cleanly.
    const legacyOurs = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000aa", key: "waivers", value: {format: "atrium-waivers", version: 1, list: [w("w-a", "k1", "Left")]}});
    const legacyTheirs = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000bb", key: "waivers", value: {format: "atrium-waivers", version: 1, list: [w("w-b", "k2", "Right")]}});
    const legacyBase = contents(project);
    const legacyMerged = mergeRecords(legacyBase, legacyOurs, legacyTheirs, "project");
    assert.deepEqual(legacyMerged.conflicts, []);
    assert.deepEqual(M.manifest(M.parse(legacyMerged.text, {kind: "project"})).project.waivers.list.map(x => x.id), ["w-a", "w-b"]);
    const savedPrev = M.parse(legacyOurs, {kind: "project"});
    const savedProj = M.manifest(savedPrev).project;
    savedProj.waivers.list.push(w("w-c", "k3", "More"));
    assert.equal(idOfSetting(manifestText(savedProj, savedPrev), "waivers"), "01900000-0000-7000-8000-0000000000aa", "existing saved projectSetting ID is preserved");

    // 1 -> +1 vs +1 concurrent waiver merge.
    const oneBaseP = cloneProj(baseProj); oneBaseP.waivers = {format: "atrium-waivers", version: 1, list: [w("w-0", "k0", "Base")]};
    const oneBaseText = manifestText(oneBaseP, baseFile), oneBaseFile = M.parse(oneBaseText, {kind: "project"});
    const oneOursP = cloneProj(baseProj); oneOursP.waivers = {format: "atrium-waivers", version: 1, list: [w("w-0", "k0", "Base"), w("w-1", "k1", "Ours")]};
    const oneTheirsP = cloneProj(baseProj); oneTheirsP.waivers = {format: "atrium-waivers", version: 1, list: [w("w-0", "k0", "Base"), w("w-2", "k2", "Theirs")]};
    const merged11 = mergeRecords(oneBaseText, manifestText(oneOursP, oneBaseFile), manifestText(oneTheirsP, oneBaseFile), "project");
    assert.deepEqual(merged11.conflicts, []);
    assert.deepEqual(M.manifest(M.parse(merged11.text, {kind: "project"})).project.waivers.list.map(x => x.id), ["w-0", "w-1", "w-2"]);

    // Same key with DIFFERENT meanings merges cleanly; same (key, meaning) with different note conflicts; same id edited differently conflicts.
    const diffMeanO = cloneProj(baseProj); diffMeanO.waivers = {format: "atrium-waivers", version: 1, list: [w("w-eu", "k-same", "EU cable", {meaning: "{\"v\":\"eu\"}"})]};
    const diffMeanT = cloneProj(baseProj); diffMeanT.waivers = {format: "atrium-waivers", version: 1, list: [w("w-us", "k-same", "US cable", {meaning: "{\"v\":\"us\"}"})]};
    const mergedDiffMean = mergeRecords(baseText, manifestText(diffMeanO, baseFile), manifestText(diffMeanT, baseFile), "project");
    assert.deepEqual(mergedDiffMean.conflicts, []);
    assert.deepEqual(M.manifest(M.parse(mergedDiffMean.text, {kind: "project"})).project.waivers.list.map(x => x.id), ["w-eu", "w-us"]);

    const sameTargetO = cloneProj(baseProj); sameTargetO.waivers = {format: "atrium-waivers", version: 1, list: [w("w-1", "k-same", "Note A", {meaning: "{\"v\":1}"})]};
    const sameTargetT = cloneProj(baseProj); sameTargetT.waivers = {format: "atrium-waivers", version: 1, list: [w("w-2", "k-same", "Note B", {meaning: "{\"v\":1}"})]};
    assert.equal(mergeRecords(baseText, manifestText(sameTargetO, baseFile), manifestText(sameTargetT, baseFile), "project").text, null, "conflicting same (key, meaning) must conflict");

    const editIdO = cloneProj(baseProj); editIdO.waivers = {format: "atrium-waivers", version: 1, list: [w("w-0", "k0", "Edited A")]};
    const editIdT = cloneProj(baseProj); editIdT.waivers = {format: "atrium-waivers", version: 1, list: [w("w-0", "k0", "Edited B")]};
    assert.equal(mergeRecords(oneBaseText, manifestText(editIdO, oneBaseFile), manifestText(editIdT, oneBaseFile), "project").text, null, "conflicting edits to same waiver id must conflict");

    // Duplicate non-waiver projectSetting keys with different IDs conflict instead of producing an unopenable manifest.
    const dupA = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000c1", key: "customFlag", value: "a"});
    const dupB = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000c2", key: "customFlag", value: "b"});
    assert.equal(mergeRecords(legacyBase, dupA, dupB, "project").text, null, "duplicate projectSetting keys must conflict");

    // Clearance row: deterministic ID, 1-line manifest change, 0 .wpcb change, merges cleanly alongside PCB rule edit.
    const clrBase = makeProject(), clrBaseFiles = M.fromEditor(clrBase);
    const clrBaseManifestFile = clrBaseFiles.files.find(({file}) => file.header.kind === "project").file;
    const clrBasePcbFile = clrBaseFiles.files.find(({file}) => file.header.kind === "pcb").file;
    const clrBaseManifest = textOf(clrBaseManifestFile);
    assert.deepEqual(P.betweenBoards(clrBase), {gap: 1, severity: "warning", id: null});
    assert.deepEqual(Rows.clearance(clrBase), {gap: 1, severity: "warning", id: null});

    const branchA = cloneProj(clrBase);
    const cid = Rows.clearanceId(branchA);
    assert.equal(cid, Rows.clearanceId(clrBase), "clearance row ID is deterministic from project.id");
    branchA["assembly." + cid] = {format: "waffle-assembly-1", type: "clearance", name: "Clearance between boards", gap: 2.5, severity: "error"};
    assert.deepEqual(P.betweenBoards(branchA), {gap: 2.5, severity: "error", id: cid});
    assert.deepEqual(Rows.clearance(branchA), {gap: 2.5, severity: "error", id: cid});
    const branchAManifest = manifestText(branchA, clrBaseManifestFile);
    const branchAPcbEdits = M.documentEdits(clrBasePcbFile, branchA.documents.find(d => d.kind === "pcb"));
    assert.equal(branchAManifest.trim().split("\n").length - clrBaseManifest.trim().split("\n").length, 1, "clearance adds exactly 1 manifest line");
    assert.deepEqual([branchAPcbEdits.put, branchAPcbEdits.remove], [[], []], "clearance touches 0 lines of .wpcb");

    const branchB = cloneProj(clrBase);
    P.edit(branchB, book => { book.list[0].name = "Custom Clearance Name"; });
    const branchBManifest = manifestText(branchB, clrBaseManifestFile);
    const mergedClrRules = mergeRecords(clrBaseManifest, branchAManifest, branchBManifest, "project");
    assert.deepEqual(mergedClrRules.conflicts, [], "assembly clearance + PCB rule edit merges with 0 conflicts");
    const reopened = M.manifest(M.parse(mergedClrRules.text, {kind: "project"})).project;
    assert.deepEqual(P.betweenBoards(reopened), {gap: 2.5, severity: "error", id: cid});
    assert.ok(reopened.rules.list.some(r => r.name === "Custom Clearance Name"));
  }

  console.log("Native record merge preserves independent edits, ordering, opaque data, and original conflict inputs.");
});
