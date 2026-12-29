"use strict";
const {assert, eq, deq, ok, match, load, loadFormat2, utf8, str, fileText, clone} = require("../support/format2-test.cjs");
const {F, M, E} = loadFormat2("import-sidecars", "format-2-closure", "folder-project-engine", "format-2-git", "merge3", "stackup");
const {mergeRecords, run} = WaffleFormat2Git, M3 = WaffleMerge3, S = WaffleStackup;
const sheet = {kind: "schematic", formatVersion: "2.0", id: "sheet", requires: []}, board = {kind: "pcb", formatVersion: "2.0", id: "board"};
const project = {kind: "project", formatVersion: "2.0", id: "project", name: "Project"}, label = (id, f = {}) => ({kind: "label", id, at: [0, 0], text: "A", ...f});
const line = r => F.canonical(r) + "\n", contents = (h, ...rows) => line(h) + rows.sort((a, b) => F.compare(a.id, b.id)).map(line).join("");
const clean = (b, o, t, w) => deq(mergeRecords(b, o, t), {text: w, conflicts: []});
const conflict = (b, o, t, id, f = []) => { const m = mergeRecords(b, o, t); deq([m.text, m.conflicts.length, m.conflicts[0].id, m.conflicts[0].fields], [null, 1, id, f]); };
const baseline = contents(sheet, label("item"), label("remove")), left = contents(sheet, label("item", {at: [4, 2]}), label("left"));
const right = contents(sheet, label("item", {text: "B"}), label("remove"), label("right"));
const expected = contents(sheet, label("item", {at: [4, 2], text: "B"}), label("left"), label("right")), crlf = t => t.replace(/\n/g, "\r\n");
for (const a of [[baseline, left, right, expected], [baseline, right, left, expected], [baseline, left, left, left], [baseline, baseline, "", ""],
  ["", left, left, left], [crlf(baseline), crlf(left), crlf(right), crlf(expected)],
  [contents(sheet), contents(sheet, label("Z"), label("\u{10000}")), contents(sheet, label("a"), label("\ue000")),
    contents(sheet, label("Z"), label("a"), label("\ue000"), label("\u{10000}"))]]) clean(...a);
for (const a of [[baseline, left, contents(sheet, label("item", {at: [9, 2]}), label("remove")), "item", ["at"]],
  [baseline, left, contents(sheet, label("item", {angle: 3}), label("remove")), "item", ["angle", "at"]],
  [baseline, left, contents(sheet, label("item"), label("remove", {text: "Changed"})), "remove"],
  [baseline, left, contents(sheet, label("item"), label("remove"), label("left", {text: "Same ID"})), "left"],
  [baseline, left, contents({...sheet, id: "another"}), "sheet"], [baseline, left, contents({...sheet, formatVersion: "2.1"}), "sheet"]]) conflict(...a);
const resistor = (f = {}) => contents(board, {kind: "part", id: "resistor", at: [10e6, 10e6], angle: 0, layer: "Top", def: "resistor-top", ref: "R1", value: "10k", ...f});
const bottom = {layer: "Bottom", def: "resistor-bottom"}, rotated = {angle: 270e9}, moved = {at: [12e6, 10e6]}, labelOff = {valueAt: [1e6, 2e6]};
for (const [a, b] of [[bottom, rotated], [rotated, bottom], [moved, rotated], [labelOff, moved]]) clean(resistor(), resistor(a), resistor(b), resistor({...a, ...b}));
for (const [a, b, f] of [[moved, {at: [10e6, 14e6]}, ["at"]], [{value: "22k"}, {value: "47k"}, ["value"]],
  [{...bottom, ...rotated}, {angle: 180e9}, ["angle"]], [{mirror: true}, rotated, ["angle", "mirror"]]]) conflict(resistor(), resistor(a), resistor(b), "resistor", f);
const cont = {...sheet, formatVersion: "2.1", "x-owner": {opaque: "\u00e9"}}, fut = {kind: "futureThing", id: "other", coordinates: [123, 456], "x-content": {escaped: "æ\r\n"}};
const orig = contents(cont, label("item", {"x-row": [true, "ø"]}), fut);
const ours = contents({...cont, entryPoint: "Top"}, label("item", {"x-row": [true, "ø"], text: "New"}), fut);
const theirs = contents(cont, label("item", {"x-row": [false, "ø"]}), fut, label("same"));
clean(orig, ours, theirs, contents({...cont, entryPoint: "Top"}, label("item", {"x-row": [false, "ø"], text: "New"}), fut, label("same")));
conflict(orig, contents(cont, label("item"), {...fut, x: 1}), contents(cont, label("item"), {...fut, y: 1}), "other");
const ext = ' "x-bytewise" : { "escaped":"\\u0061", "number":9007199254740997321 } ', ext2 = ext.replace("9007199254740997321", "9007199254740997999");
const opq = '{"kind":"futureThing","id":"opaque", "data":[1.20e4,"\\u0061"]}\n', withExact = (r, e = ext) => line(cont) + line(r).slice(0, -2) + "," + e + "}\n" + opq;
clean(withExact(label("item")), withExact(label("item", {at: [8, 0]})), withExact(label("item", {text: "B"}), ext2), withExact(label("item", {at: [8, 0], text: "B"}), ext2));
const partEx = f => resistor(f).replace('"2.0"', '"2.1"').slice(0, -2) + "," + ext + "}\n" + opq.replace('"opaque"', '"z-opaque"');
clean(partEx(), partEx(bottom), partEx(rotated), partEx({...bottom, ...rotated}));
const member = id => ({kind: "document", id, docKind: "schematic", name: "Sheet", path: "Sheet.wsch"});
conflict(contents(project), contents(project, member("a")), contents(project, member("b")), "project");
assert.throws(() => mergeRecords(contents(sheet), contents(sheet), "invalid\n"), /Invalid JSON/);
assert.throws(() => mergeRecords(contents(sheet), contents(sheet), contents(sheet), "pcb"), /file kind/);
function flexBoard(copper = 4) {
  const p = Waffle.project("Flex", []), doc = p.documents.find(d => d.kind === "pcb"), stack = S.preset(copper); delete stack.derived;
  Object.assign(doc, {id: "board", outline: [[0, 0], [60, 0], [60, 20], [0, 20]], stackup: clone(stack)}); p.documents = [doc];
  return fileText(M.fromEditor(p).files.find(({file}) => file.header.kind === "pcb").file);
}
const branch = (base, ch) => { const f = M.parse(base), doc = M.document(f, {name: "Board"}), n = clone(doc); ch(n);
  return fileText(F.edit(f, M.documentEdits(f, n, {settings: true, settingsBefore: doc}))); };
const layerStack = cnt => doc => { const kn = new Set(doc.stackup.layers.map(l => l.key));
  const pl = S.plan(doc, new Map(), S.preset(cnt).layers.map(l => l.key && kn.has(l.key) ? {...l, source: l.key} : l), {}); deq(pl.problems, []); S.apply(doc, new Map(), pl); };
const innerFlex = doc => { doc.stackup.substacks = [{id: "in", name: "Inner flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], doc.stackup.layers.filter(S.isCopper))}]; };
const halves = x => doc => { doc.stackup.regions = [[0, x], [x, 60]].map(([a, b], i) => ({id: i ? "at-" + x : "board", name: "Half " + (i + 1), stack: "main",
  points: [[a, 0], [b, 0], [b, 20], [a, 20]]})); };
const base4 = flexBoard(), base2 = flexBoard(2);
const misfits = [["inner flex and 2 layers", base4, innerFlex, layerStack(2), /Inner flex: copper layer .* must share a copper layer of the main stack/],
  ["2 layers and inner flex", base4, layerStack(2), innerFlex, /must share a copper layer/],
  ["both add the same inner layers", base2, layerStack(4), layerStack(4), /need a dielectric between them/]]
  .map(([what, b, o, t, reason]) => ({what, inputs: [b, branch(b, o), branch(b, t)], reason}));
for (const {what, inputs} of misfits) eq(mergeRecords(...inputs).needs, "rigid-flex", what);
const fitting = [base4, branch(base4, d => { d.stackup.layers.find(l => l.key === "Top").thickness = .07; }), branch(base4, innerFlex)];
eq(mergeRecords(fitting[0], fitting[1], fitting[0]).needs, undefined);
const grid = branch(base4, d => { d.grid = .1; }), outline = branch(base4, d => { d.outline[1][0] = d.outline[2][0] = 61; });
for (const [o, t] of [[grid, outline], [fitting[1], outline], [fitting[2], branch(base4, d => { d.notes = ["Note"]; })]]) ok(o !== base4 && t !== base4 && !("needs" in mergeRecords(base4, o, t)));
require("../../app/packages/pcb-stackup/rigid-flex.js");
for (const {what, inputs, reason} of misfits) { const m = mergeRecords(...inputs); eq(m.text, null, what); match(m.conflicts[0].label, reason, what); }
for (const [o, t] of [[1, 2], [2, 1]]) {
  const m = mergeRecords(fitting[0], fitting[o], fitting[t]), {stackup} = M.document(M.parse(m.text), {name: "Board"});
  deq([m.conflicts, stackup.substacks.length, stackup.layers.find(l => l.key === "Top").thickness], [[], 1, .07]);
}
async function reviewStage(inputs, fv, doc = sheet) {
  const objects = {}, put = t => { const b = utf8(t), h = F.sha256(b); objects[h] = b; return h; };
  const man = "Project.waffle", name = doc.kind === "pcb" ? "Board" : "Sheet", p = name + F.documentSuffix[doc.kind];
  const root = put(contents({...project, formatVersion: fv}, {...member(doc.id), docKind: doc.kind, name, path: p}));
  const revisions = ["base", "ours", "theirs"].map((revision, i) => { const d = put(inputs[i]); return {revision, blob: d, manifest: man, files: {[man]: root, [p]: d}}; });
  return (await run({bundle: {objects, revisions}, reviewStages: [{path: p, stages: ["base", "ours", "theirs"]}]})).value;
}
require("../support/async-suite.cjs")(async () => {
  const review = await reviewStage([baseline, left, contents(sheet, label("item", {angle: 3}), label("remove"))], "2.0");
  const reviewMerge = r => M3.merge(...r.stages.map(s => s.project), {nativeConflicts: r.atomic});
  const separate = await reviewStage([resistor(), resistor(bottom), resistor(rotated)], "2.0", board), cleanPart = reviewMerge(separate);
  deq([review.exact, review.atomic.map(({owner, id, fields}) => ({owner, id, fields})), review.stages[0].project.documents[0].id,
    await reviewStage([orig, ours, theirs], "2.1"), separate.atomic, cleanPart.conflicts.length, cleanPart.project.documents[0].items.map(({layer, angle}) => [layer, angle])],
  [false, [{owner: "sheet", id: "item", fields: ["angle", "at"]}], "sheet", {exact: true}, [], 0, [["Bottom", 90]]]);
  const both = [base4, branch(base4, halves(20)), branch(base4, halves(40))];
  deq(mergeRecords(...both).conflicts.map(c => [c.kind, c.fields]), [["documentSettings", ["value"]]]);
  for (const inputs of [both, ...misfits.map(m => m.inputs)]) {
    const st = await reviewStage(inputs, "2.0", {...board, id: "board"}), res = reviewMerge(st); deq([st.exact, st.atomic], [false, []]);
    for (const side of ["ours", "theirs"]) eq(WaffleRigidFlex.misfit(M3.resolve(res, Object.fromEntries(res.conflicts.map(c => [c.id, side]))).documents[0]), "");
  }
  const partRev = await reviewStage([resistor(), resistor({...bottom, ...rotated}), resistor({angle: 180e9})], "2.0", board), revd = reviewMerge(partRev);
  deq([(await reviewStage([both[0], both[1], branch(both[2], d => { d.notes = ["Theirs"]; })], "2.0", board)).exact, partRev.exact,
    partRev.atomic.map(({owner, id, fields}) => ({owner, id, fields})), M3.resolve(revd, {[revd.conflicts[0].id]: "theirs"}).documents[0].items.map(({layer, angle}) => [layer, angle])],
  [true, false, [{owner: "board", id: "resistor", fields: ["angle"]}], [["Bottom", 180]]]);
  const manRaw = contents(project, {...member("other"), name: "Other", path: "Other.wsch"}), man = {path: "Project.waffle", bytes: utf8(manRaw), sha256: F.sha256(utf8(manRaw))};
  const edited = E.dataOf(utf8(left)), current = {path: "Sheet.wsch", bytes: utf8(crlf(left)), sha256: F.sha256(utf8(crlf(left)))};
  const owner = {id: "sheet", kind: "schematic", reference: line(member("sheet"))}, req = {path: "Sheet.wsch", owner, edited, manifest: man, current};
  const restore = (await run({resolveOwner: {...req, chooseEdit: true}})).value;
  deq([(await run({resolveOwner: {...req, chooseEdit: false}})).value, restore.map(({path, expected}) => ({path, expected})),
    str(E.bytesOf(restore[0])), (await run({resolveOwner: {...req, current: null, chooseEdit: true}})).value[0]],
  [[], [{path: man.path, expected: man.sha256}], manRaw + owner.reference, {path: "Sheet.wsch", expected: null, data: edited}]);
  await assert.rejects(run({resolveOwner: {...req, current: {...current, bytes: utf8(right)}, chooseEdit: true}}), /changed on disk/);
  await assert.rejects(run({resolveOwner: {...req, path: "Unrelated.wsch", chooseEdit: true}}), /membership changed/);
  { // Key-matched projectSetting merges, 3-way waiver list merges, and 1-line clearance row
    load("sha256", "design-query-record", "revision-record", "format-2-upgrades", "translator-provenance",
      "revision-store", "rules", "project-rules", "net-intent", "assembly-cable", "assembly-rows");
    const P = WaffleProjectRules, Rows = WaffleAssemblyRows, pid = "01900000-0000-7000-8000-000000000001";
    const makeProj = (n = "Demo") => Object.assign(Waffle.project(n, []), {id: pid});
    const manText = (p, prev) => prev ? fileText(F.edit(prev, M.manifestEdits(prev, p))) : fileText(M.fromEditor(p).files.find(({file}) => file.header.kind === "project").file);
    const w = (id, key, note, extra = {}) => ({id, key, check: "assembly.contact-apart", holds: "until-changed", note, created: 1700000000000, title: "Contact apart",
      objects: [], geometry: {}, places: [{path: "", id: "01900000-0000-7000-8000-000000000010"}], ...extra});
    const baseProj = makeProj(), baseText = manText(baseProj), baseFile = M.parse(baseText, {kind: "project"});
    const idOf = (t, k) => [...M.parse(t, {kind: "project"}).records()].find(r => r.kind === "projectSetting" && r.key === k)?.id;
    const wIds = t => M.manifest(M.parse(t, {kind: "project"})).project.waivers.list.map(x => x.id);
    const withW = (list, fmt = true) => Object.assign(clone(baseProj), {waivers: {...(fmt && {format: "atrium-waivers"}), version: 1, list}});
    const oText = manText(withW([w("w-a", "k1", "Left note")], false), baseFile), tText = manText(withW([w("w-b", "k2", "Right note")], false), baseFile);
    assert.notEqual(idOf(oText, "waivers"), idOf(tText, "waivers"));
    const m01 = mergeRecords(baseText, oText, tText, "project");
    deq([m01.conflicts, wIds(m01.text), mergeRecords(baseText, tText, oText, "project").text], [[], ["w-a", "w-b"], m01.text]);
    const legBase = contents(project), mkLeg = (id, item) => contents(project, {kind: "projectSetting", id, key: "waivers", value: {format: "atrium-waivers", version: 1, list: [item]}});
    const legO = mkLeg("01900000-0000-7000-8000-0000000000aa", w("w-a", "k1", "Left")), legT = mkLeg("01900000-0000-7000-8000-0000000000bb", w("w-b", "k2", "Right"));
    const legM = mergeRecords(legBase, legO, legT, "project"), savedPrev = M.parse(legO, {kind: "project"}), savedProj = M.manifest(savedPrev).project;
    savedProj.waivers.list.push(w("w-c", "k3", "More"));
    deq([legM.conflicts, wIds(legM.text), idOf(manText(savedProj, savedPrev), "waivers")], [[], ["w-a", "w-b"], "01900000-0000-7000-8000-0000000000aa"]);
    const b1 = manText(withW([w("w-0", "k0", "Base")]), baseFile), b1f = M.parse(b1, {kind: "project"});
    const m11 = mergeRecords(b1, manText(withW([w("w-0", "k0", "Base"), w("w-1", "k1", "Ours")]), b1f), manText(withW([w("w-0", "k0", "Base"), w("w-2", "k2", "Theirs")]), b1f), "project");
    const mDm = mergeRecords(baseText, manText(withW([w("w-eu", "k-same", "EU cable", {meaning: '{"v":"eu"}'})]), baseFile),
      manText(withW([w("w-us", "k-same", "US cable", {meaning: '{"v":"us"}'})]), baseFile), "project");
    deq([m11.conflicts, wIds(m11.text), mDm.conflicts, wIds(mDm.text)], [[], ["w-0", "w-1", "w-2"], [], ["w-eu", "w-us"]]);
    const dupA = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000c1", key: "customFlag", value: "a"});
    const dupB = contents(project, {kind: "projectSetting", id: "01900000-0000-7000-8000-0000000000c2", key: "customFlag", value: "b"});
    deq([mergeRecords(baseText, manText(withW([w("w-1", "k-same", "Note A", {meaning: '{"v":1}'})]), baseFile),
      manText(withW([w("w-2", "k-same", "Note B", {meaning: '{"v":1}'})]), baseFile), "project").text,
      mergeRecords(b1, manText(withW([w("w-0", "k0", "Edited A")]), b1f), manText(withW([w("w-0", "k0", "Edited B")]), b1f), "project").text,
      mergeRecords(legBase, dupA, dupB, "project").text], [null, null, null]);
    const clrBase = makeProj(), clrFiles = M.fromEditor(clrBase);
    const clrManFile = clrFiles.files.find(({file}) => file.header.kind === "project").file, clrPcbFile = clrFiles.files.find(({file}) => file.header.kind === "pcb").file;
    const clrMan = fileText(clrManFile), brA = clone(clrBase), cid = Rows.clearanceId(brA);
    brA["assembly." + cid] = {format: "waffle-assembly-1", type: "clearance", name: "Clearance between boards", gap: 2.5, severity: "error"};
    const brAMan = manText(brA, clrManFile), brAPcb = M.documentEdits(clrPcbFile, brA.documents.find(d => d.kind === "pcb")), brB = clone(clrBase);
    P.edit(brB, book => { book.list[0].name = "Custom Clearance Name"; });
    const mClr = mergeRecords(clrMan, brAMan, manText(brB, clrManFile), "project"), re = M.manifest(M.parse(mClr.text, {kind: "project"})).project;
    deq([P.betweenBoards(clrBase), Rows.clearance(clrBase), cid, P.betweenBoards(brA), Rows.clearance(brA),
      brAMan.trim().split("\n").length - clrMan.trim().split("\n").length, [brAPcb.put, brAPcb.remove], mClr.conflicts, P.betweenBoards(re),
      re.rules.list.some(r => r.name === "Custom Clearance Name")],
    [{gap: 1, severity: "warning", id: null}, {gap: 1, severity: "warning", id: null}, Rows.clearanceId(clrBase), {gap: 2.5, severity: "error", id: cid},
      {gap: 2.5, severity: "error", id: cid}, 1, [[], []], [], {gap: 2.5, severity: "error", id: cid}, true]);
  }
  console.log("Native record merge preserves independent edits, ordering, opaque data, and original conflict inputs.");
});
