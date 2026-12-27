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
  const {product, children} = D.build(), given = J.given(product), r = reader(children);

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
  console.log("PASS assembly-jobs: " + report.rows.length + " rows, quantities and edits as the open project gives them");
})().catch(error => { console.error(error); process.exit(1); });
