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

(async () => {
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
  } finally {
    globalThis.WaffleRevisionStore = Store;
    globalThis.WaffleAssembly = S;
  }
  console.log("PASS assembly-jobs: " + report.rows.length + " rows, quantities and edits as the open project gives them");
})().catch(error => { console.error(error); process.exit(1); });
