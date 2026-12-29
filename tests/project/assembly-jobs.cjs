"use strict";
// The works of the Assembly tab (app/packages/assemblies/assembly-jobs.js) as its worker runs them: on copies, for the
// children of one read, with the answers of the functions that MCP calls. Runs under Node and scripts/test-jsc.sh.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["assembly-cable-sheet", "assembly-build", "assembly-release"]) require(appFile(name + ".js"));
require(appFile("assembly-jobs.js"));
const reader = require("../support/assembly-reader.cjs");
const S = globalThis.WaffleAssembly, J = globalThis.WaffleAssemblyJobs, B = globalThis.WaffleAssemblyRelease;
const plain = v => JSON.parse(JSON.stringify(v));

require("../support/async-suite.cjs")(async () => {
  const {product, children, owners} = D.build(), given = J.given(product), r = reader(owners);

  // Before the children are there, and after the worker was lost, a work says so and does not answer for no children.
  assert.equal(J.compute("assembly.report", {product: given, load: "test"}).refused.code, "not-loaded");
  assert.deepEqual(await r.load(product), {load: "test", read: 2, missing: 0});
  assert.equal(J.compute("assembly.report", {product: given, load: "another"}).refused.code, "not-loaded");

  // The answers are those of the open project, though only its rows and the parts it draws were given.
  const {report, boards, missing} = await r.ask("assembly.report", {product: given});
  assert.deepEqual(plain(report), plain(S.report(product, children)));
  assert.equal(boards.length, 5);
  assert.deepEqual(missing, []);
  assert.deepEqual(plain(await r.ask("assembly.quantities", {product: given, build: 5})), plain(B.quantities(product, children, 5)));

  // An edit comes back as rows. The open project takes them, and is then what the edit itself would have made of it.
  const mate = S.read(product).mates.values().next().value, edits = [{op: "set", id: mate.id, values: {name: "Renamed"}}, {op: "remove", id: boards[0].instance}];
  const {label, rows} = await r.ask("assembly.edit", {product: given, edits}), mine = {...product}, theirs = {...product};
  for (const e of edits) S.edit(theirs, e, children);
  for (const [key, row] of Object.entries(rows)) if (row) mine[key] = row; else delete mine[key];
  assert.equal(label, "change assembly");
  assert.deepEqual(plain(mine), plain(theirs));
  assert.equal(product["assembly." + mate.id].name, mate.name, "the open project itself is not changed by the work");
  // Asked as a question, it tells what would change, and changes nothing.
  const asked = await r.ask("assembly.try", {product: given, edits: [edits[1]]});
  assert.ok(asked.changes.length > 0 && asked.changes.every(c => c.after === null));

  // What a work refuses is an answer with its reason, so the worker and its children stay.
  await assert.rejects(r.ask("assembly.edit", {product: given, edits: [{op: "remove", id: "nothing"}]}), /There is no row nothing/);
  await r.ask("assembly.report", {product: given});
  // Every work has the module lists it asks for.
  require(appFile("translator-worker-modules.js"));
  const lists = globalThis.WaffleTranslatorWorkerModules, listed = [...lists["assembly-jobs"], ...["assembly.clearance", "assembly.release"].flatMap(w => J.needs(w)).flatMap(name => lists[name])];
  for (const file of ["assembly-jobs", "assembly-rows", "assembly-tree", "assembly", "assembly-fit", "assembly-build", "assembly-release"]) assert.ok(listed.includes("packages/assemblies/" + file + ".js"), file + ".js is in no list of the worker");
  // A product with products in it: read level by level, and every work for the variant it is asked for.
  const N = require("../support/nested-demo.cjs"), d = N.build(), T = globalThis.WaffleAssemblyTree, X = globalThis.WaffleAssemblyRelease, own = J.given(d.product), {ids} = d, kids = d.children, nested = reader(d.owners);
  N.modules(true);
  assert.deepEqual(await nested.load(own), {load: "test", read: 5, missing: 0});
  const us = await nested.ask("assembly.report", {product: own, variant: ids.us});
  assert.deepEqual(plain(us.report), plain(S.report(d.product, kids, {variant: ids.us})));
  assert.deepEqual([us.boards.length, us.boards.find(b => b.instance === ids.modules[2] + "/" + d.inside.sensor).variant.name], [10, "Low cost"]);
  assert.deepEqual(plain(await nested.ask("assembly.variants", {product: own})), plain(T.table(d.product, kids)));
  assert.equal((await nested.ask("assembly.why", {product: own, variant: ids.us, path: ids.modules[2] + "/" + d.inside.sensor, object: "R5"})).steps.length, 3);
  const choose = {op: "choose", id: ids.modules[0], variant: ids.us, values: {installed: false}};
  assert.deepEqual((await nested.ask("assembly.edit", {product: own, edits: [choose]})).rows["assembly." + ids.modules[0]].choices[ids.us], {installed: false});
  assert.deepEqual((await nested.ask("assembly.try", {product: own, edits: [choose]})).variants.map(v => v.name), ["US"]);
  const build = [{variant: ids.europe, quantity: 2}, {variant: ids.us, quantity: 1}], date = "2026-12-27T12:00:00Z";
  assert.deepEqual(plain(await nested.ask("assembly.quantities", {product: own, build})), plain(X.quantities(d.product, kids, build)));
  assert.deepEqual((await nested.ask("assembly.plan", {product: own, build, options: {}})).jobs.map(j => j.quantity), [13, 2, 12, 3]);
  assert.deepEqual((await nested.ask("assembly.tables", {product: own, build, date})).connections.map(c => c.variant), [ids.europe, ids.us]);
  assert.equal((await nested.ask("assembly.clearance", {product: own, variant: null})).findings.some(f => f.kind === "boards-collide"), false);
  await nested.load(own, {compare: true});
  assert.equal((await nested.ask("assembly.ladder", {product: own})).ready, true);
  const overrides = (await nested.ask("assembly.gate", {product: own, options: {build}})).filter(row => row.status === "fail").map(row => ({check: row.id, reason: "Only a test."}));
  const made = await nested.ask("assembly.release", {product: own, options: {build, date, overrides}}), written = [];
  assert.equal(made.ok, true);
  await X.finish(made, {unchanged: () => true, write: files => { written.push(...files); return true; }, apply: edit => X.apply(d.product, edit)});
  assert.deepEqual([written.length, d.product.releases.length], [made.files.length, 1]);
  // The page of a cable that is asked for alone is the one the release has.
  const drawn = [...S.read(d.product).cables.values()][0], sheet = await nested.ask("assembly.cableSheet", {product: own, cable: drawn.id, build, date});
  assert.equal(sheet.html, Buffer.from(written.find(f => f.name.endsWith("/Cables/" + sheet.name)).data).toString());
  // An installed board that no STEP file can hold is named before the release and in it.
  for (const name of ["step-export", "mcad-step", "assembly-step"]) require(appFile(name + ".js"));
  const apart = structuredClone(own);
  delete apart["assembly." + ids.modules[0]].pose;
  assert.match((await nested.ask("assembly.gate", {product: apart, options: {build}})).find(row => row.id === "product-step")?.summary ?? "", /leaves out .* has no position/);
  const [record] = d.product.releases;
  assert.equal((await nested.ask("assembly.again", {product: own, record})).same, true);
  assert.deepEqual((await nested.ask("assembly.compare", {before: record, after: record})).lines, []);
  // Hard Condition 4: hold() keeps decoded revisions across multi-round loads and single-child updates, and assembly.report opens once.
  const Store = globalThis.WaffleRevisionStore;
  let decodes = 0, opens = 0;
  globalThis.WaffleRevisionStore = {...Store, designOf(...args) { decodes++; return Store.designOf(...args); }};
  globalThis.WaffleAssembly = {...S, open(...args) { opens++; return S.open(...args); }};
  try {
    await nested.load(own);
    assert.equal(decodes, 1, "each nested module revision is decoded once during multi-round load");
    await nested.ask("assembly.report", {product: own, variant: ids.us});
    assert.equal(decodes, 1, "report reuses the decoded module revision");
    assert.equal(opens, 1, "assembly.report opens the product once");
    const sensorKey = [...kids.keys()].find(k => k.startsWith(d.sensor.id + "@"));
    await nested.ask("assembly.child", {keys: [sensorKey], owner: d.sensor});
    await nested.ask("assembly.report", {product: own, variant: ids.us});
    assert.equal(decodes, 1, "updating one child does not re-decode untouched module revisions");
    // assembly.begin({load, keep}) keeps untouched decoded revisions and prunes dropped keys.
    const keepKeys = [...kids.keys()].filter(k => k !== sensorKey);
    assert.ok(J.compute("assembly.begin", {load: "test", keep: keepKeys}).value);
    assert.equal(J.compute("assembly.needs", {product: own, load: "test"}).value.needs.length, 1, "only the dropped child is needed again");
    assert.equal(decodes, 1, "keep preserves decoded revisions across assembly.begin");
  } finally {
    globalThis.WaffleRevisionStore = Store;
    globalThis.WaffleAssembly = S;
  }

  // Raw Format-2 folder decoding in assembly.child (pinned + compare + working), plus assembly.contacts and assembly.seat.
  for (const name of ["import-sidecars", "zipjs-deflate", "format-2-models", "mcad-step"]) require(appFile(name + ".js"));
  const F2 = globalThis.WaffleFormat2, F2M = globalThis.WaffleFormat2Model, FM = globalThis.WaffleFormat2Models;
  const packOf = proj => {
    const conv = F2M.fromEditor(proj, {encodeModel: FM.encode});
    const map = new Map(conv.files.map(({path, file}) => [path, F2.serialize(file)]));
    for (const {path, bytes} of [...conv.models, ...conv.assets]) map.set(path, bytes);
    return {manifestPath: conv.manifestPath, files: map};
  };
  const hDisk = packOf(D.build().host), demo2 = D.build(), cDisk = packOf(demo2.card), hDisk2 = packOf(demo2.host);
  const packInput = (disk, rev, {compare = false, working = false} = {}) => {
    const mBytes = disk.files.get(disk.manifestPath), mf = F2M.manifest(F2M.parse(mBytes, {kind: "project"}));
    const revs = rev === "working" ? (compare ? [Store.releasedOf(mf.project).at(-1)].filter(Boolean) : []) : [mf.project.revisions.find(r => r.id === rev.id)].filter(Boolean);
    const packs = [...new Map(revs.flatMap(r => mf.revisionPacksOf[r.id] || []).map(p => [p.sha256, p])).values()]
      .map(p => ({sha256: p.sha256, bytes: disk.files.get(F2M.assetPath(p))}));
    const files = working || compare ? mf.members.filter(m => Object.hasOwn(F2.documentSuffix, m.kind) || m.kind === "library" || m.kind === "block").map(m => ({path: m.path, bytes: disk.files.get(m.path)})) : undefined;
    return {manifestPath: disk.manifestPath, manifestBytes: mBytes, packs, ...(files && {files}), working, ...(compare && {compared: true})};
  };
  assert.ok(J.compute("assembly.begin", {load: "raw"}).value);
  const hKey = D.keyOf(demo2.product, [...S.read(demo2.product).sources.values()].find(s => s.project.id === demo2.host.id).id);
  const cKey = D.keyOf(demo2.product, [...S.read(demo2.product).sources.values()].find(s => s.project.id === demo2.card.id).id);
  assert.equal(J.compute("assembly.child", {load: "raw", keys: [hKey], ...packInput(hDisk2, demo2.revisions.host, {compare: true})}).value.id, demo2.host.id);
  assert.equal(J.compute("assembly.child", {load: "raw", keys: [cKey], ...packInput(cDisk, demo2.revisions.card, {compare: true})}).value.id, demo2.card.id);
  const rawRep = J.compute("assembly.report", {load: "raw", product: J.given(demo2.product)}).value;
  assert.deepEqual(plain(rawRep.report), plain(S.report(demo2.product, demo2.children)), "decoded raw Format-2 children match direct report");
  assert.equal(J.compute("assembly.ladder", {load: "raw", product: J.given(demo2.product)}).value.ready, true, "decoded compare children make ladder ready");
  const contacts = J.compute("assembly.contacts", {load: "raw", key: cKey, revision: demo2.revisions.card, pcb: D.boardOf(demo2.card).id, variant: null}).value;
  assert.equal(contacts.length, 3, "assembly.contacts returns contacts of decoded child");
  // assembly.seat on a direct mate.
  const direct = D.build({harness: false}), dGiven = J.given(direct.product);
  assert.ok(J.compute("assembly.begin", {load: "seat"}).value);
  for (const [k, c] of direct.children) J.compute("assembly.child", {load: "seat", keys: [k], owner: c.owner});
  S.edit(direct.product, {op: "place", instance: direct.instances.host, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const seated = J.compute("assembly.seat", {load: "seat", product: J.given(direct.product), variant: null, mate: direct.mates[0], instance: direct.instances.cards[0], height: 2}).value;
  assert.ok(Array.isArray(seated.at) && seated.at.length === 3, "assembly.seat returns a pose");

  // Worker parity: given(project) forwards rules (ercPinMatrix), legacy erc, and waivers.
  const parity = D.build();
  const outDef = D.component("Out", ["1"], 2); // electrical 2 = Output
  const pA = D.reopen(D.project("OutA", [D.placed(outDef, "U1", 10, 10, {"1": "BUS"})], [outDef]));
  const pB = D.reopen(D.project("OutB", [D.placed(outDef, "U2", 10, 10, {"1": "BUS"})], [outDef]));
  D.publish(pA, "J1", [D.contact("P1", "signal", D.boardOf(pA).items[0].id, "1")]);
  D.publish(pB, "J1", [D.contact("P1", "signal", D.boardOf(pB).items[0].id, "1")]);
  const rA = D.release(pA, "A"), rB = D.release(pB, "A");
  const pProd = globalThis.Waffle.project("ERC Parity", []);
  S.edit(pProd, {op: "add_board", name: "A", project: D.about(pA), pcb: D.boardOf(pA).id, revision: rA, variant: null});
  S.edit(pProd, {op: "add_board", name: "B", project: D.about(pB), pcb: D.boardOf(pB).id, revision: rB, variant: null});
  const iA = D.idOf(pProd, "instance", "A"), iB = D.idOf(pProd, "instance", "B");
  const fA = D.faceOf(pA, "J1"), fB = D.faceOf(pB, "J1");
  S.edit(pProd, {op: "connect", name: "Link", from: [iA, fA.id], to: [iB, fB.id], pins: [{from: fA.contacts[0].id, to: fB.contacts[0].id}]});
  // Configure product ERC pin matrix so Output-Output is warning instead of error, and waive the finding.
  globalThis.WaffleProjectRules.edit(pProd, b => {
    b.list.push({id: globalThis.Waffle.id(), type: "ercPinMatrix", name: "PinMatrix", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), where: "schematic", matrix: {"2,2": "warning"}});
  });
  const pKids = D.load(pProd, [pA, pB]);
  const directErc = S.report(pProd, pKids);
  const directPin = directErc.findings.find(f => f.kind === "pin-conflict");
  assert.equal(directPin.severity, "Warning", "ERC matrix rule changes Output-Output severity to Warning");
  const pGiven = J.given(pProd);
  assert.ok(pGiven.rules?.list?.some(r => r.type === "ercPinMatrix"), "given() forwards ercPinMatrix rules");
  J.compute("assembly.begin", {load: "erc"});
  for (const [k, c] of pKids) J.compute("assembly.child", {load: "erc", keys: [k], owner: c.owner});
  const workerErc = J.compute("assembly.report", {load: "erc", product: pGiven}).value.report;
  assert.deepEqual(plain(workerErc.findings), plain(directErc.findings), "worker ERC findings match direct report");
  // Add a waiver on the product and verify given() forwards waivers and gate honors them identically.
  const v = globalThis.WaffleAssemblyFindings.finding(directPin);
  globalThis.WaffleWaivers.waive(pProd, v, {note: "Intentional shared bus"});
  assert.equal(J.given(pProd).waivers.list.length, 1, "given() forwards project.waivers");
  assert.deepEqual(plain(J.compute("assembly.gate", {load: "erc", product: J.given(pProd), options: {build: 1}}).value),
    plain(B.gate(pProd, pKids, {build: 1})), "worker gate matches direct gate with forwarded rules & waivers");

  // Shared wantedModels + assembly.wanted + assembly.files for STEP models (use: shape, step, & release) and Format-2 enclosures.
  for (const name of ["step-solids", "assembly-step"]) require(appFile(name + ".js"));
  const boxStep = (w, d, h) => {
    const boxDoc = {id: "s", kind: "pcb", name: "Pin", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
    const boxModel = globalThis.WaffleSTEP.model({name: "Pin", documents: [boxDoc], library: []}, "s", {components: false});
    const boxRect = [[0, 0], [w, 0], [w, d], [0, d]], boxLoop = boxRect.map((p, i) => ({a: p, b: boxRect[(i + 1) % 4]}));
    Object.assign(boxModel, {parts: [], layers: []});
    boxModel.board.bodies = [{name: "Solid0", prism: {loops: [boxLoop], z0: 0, z1: h}}];
    return globalThis.WaffleSTEP.step(boxModel, {deterministic: true});
  };
  const stepText = boxStep(3, 3, 12), encStepText = boxStep(12, 12, 2), encDigest = globalThis.WaffleMCADStep.digest(encStepText);
  const mDef = D.component("Tall", ["1"]);
  mDef.footprint.model3d = {file: "tall.step", stepText, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const mBoard = D.project("TallBoard", [D.placed(mDef, "U1", 5, 5, {"1": "SIG"})], [mDef]);
  D.boardOf(mBoard).mcad = {enclosure: {name: "FrozenLid", digest: encDigest, offset: [0, 0, 18], rz: 0}};
  D.publish(mBoard, "J1", [D.contact("P1", "signal", D.boardOf(mBoard).items[0].id, "1")]);
  const mRev = D.release(mBoard, "A"), mDisk = packOf(mBoard);
  const mProd = globalThis.Waffle.project("ModelProd", []);
  S.edit(mProd, {op: "add_board", name: "Tall", project: D.about(mBoard), pcb: D.boardOf(mBoard).id, revision: mRev, variant: null});
  S.edit(mProd, {op: "place", instance: D.idOf(mProd, "instance", "Tall"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const mKey = D.keyOf(mProd, [...S.read(mProd).sources.values()][0].id);
  globalThis.WafflePartModels.forget(mProd); globalThis.WafflePartModels.clear();
  J.compute("assembly.begin", {load: "models"});
  J.compute("assembly.child", {load: "models", keys: [mKey], ...packInput(mDisk, mRev)});
  const wantedShape = J.compute("assembly.wanted", {load: "models", product: J.given(mProd), use: "shape", variant: null}).value;
  assert.equal(wantedShape.models.length, 1);
  assert.equal(wantedShape.models[0].shape, true);
  assert.equal(wantedShape.enclosures.length, 1);
  const gzBytes = mDisk.files.get(F2M.modelPath({sha256: wantedShape.models[0].sha256, byteLength: wantedShape.models[0].byteLength, mediaType: F2M.MEDIA.step}));
  const encBytes = new TextEncoder().encode(encStepText);
  // First learn shape only (as 3D view / clearance does) + attach Format-2 enclosure:
  const appliedShape = J.compute("assembly.files", {load: "models",
    files: [{...wantedShape.models[0], bytes: gzBytes, stored: true, shape: true, text: false}],
    enclosures: [{...wantedShape.enclosures[0], bytes: encBytes}]}).value;
  assert.deepEqual([appliedShape.learned, appliedShape.kept, appliedShape.attached, appliedShape.failed.length], [1, 0, 1, 0]);
  assert.equal(J.compute("assembly.wanted", {load: "models", product: J.given(mProd), use: "shape", variant: null}).value.models.length, 0, "learnt model is not requested again for shape");
  // Now request use: "step" (as Export › Product 3D (.step)… does) — MUST still ask for text: true even after shape was learned!
  const wantedStep = J.compute("assembly.wanted", {load: "models", product: J.given(mProd), use: "step", variant: null}).value;
  assert.equal(wantedStep.models.length, 1, "use: step still requests text for external model even after shape was learned");
  assert.equal(wantedStep.models[0].text, true);
  const appliedStep = J.compute("assembly.files", {load: "models", files: [{...wantedStep.models[0], bytes: gzBytes, stored: true, shape: false, text: true}]}).value;
  assert.deepEqual([appliedStep.learned, appliedStep.kept, appliedStep.failed.length], [0, 1, 0]);
  const exportedModelStep = J.compute("assembly.step", {load: "models", product: J.given(mProd), variant: null, options: {deterministic: true}}).value;
  assert.equal(exportedModelStep.notes.some(n => n.includes("not read from the project")), false, "no fallback warning for external STEP model: " + JSON.stringify(exportedModelStep.notes));
  const exportedTess = globalThis.WaffleSTEPImport.tessellate(exportedModelStep.data);
  assert.ok(exportedTess.bbox[5] > 19, "STEP export includes both 12 mm external STEP model and z=+18 mm Format-2 attached enclosure (maxZ=" + exportedTess.bbox[5] + ")");

  console.log("PASS assembly-jobs: " + report.rows.length + " rows, raw Format-2 decoding, ERC/waiver parity, wantedModels/files, quantities and edits");
});
