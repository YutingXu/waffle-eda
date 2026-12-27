"use strict";
// The worker of the Assembly tab from its packaged source, on a real thread: its module lists hold all that its works
// need, a refusal leaves it and its boards alive, and a cancelled work says so with "not-loaded".
require("../support/utc.cjs");
const assert = require("node:assert/strict"), path = require("node:path");
const threads = require("../support/worker-threads.cjs"), app = path.join(__dirname, "../../app/");
const D = require("../support/assembly-demo.cjs");
for (const name of ["translator-worker-modules", "worker-source", "shell/prefs-theme-i18n/i18n", "packages/assemblies/assembly-jobs", "shell/loader-workers/worker-pool"]) require(app + name + ".js");
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
threads.install();
require(app + "shell/loader-workers/job-host.js");
const S = WaffleAssembly, plain = v => JSON.parse(JSON.stringify(v));

(async () => {
  const {product, children} = D.build(), given = WaffleAssemblyJobs.given(product);
  const held = WaffleJobHost.open({init: () => [{assembly: true, settings: {text: {}}, language: "en", messages: null}]});
  const ask = async (work, input) => (await held.run(work, {...input, load: "one"}).done).value;
  await ask("assembly.begin", {});
  for (const [key, child] of children) await ask("assembly.child", {keys: [key], owner: child.owner});
  assert.deepEqual(plain((await ask("assembly.report", {product: given})).value.report), plain(S.report(product, children)));
  assert.match((await ask("assembly.edit", {product: given, edits: [{op: "remove", id: "nothing"}]})).refused.message, /There is no row nothing/);
  assert.ok((await ask("assembly.poses", {product: given})).value.matrices instanceof Map, "with the modules of the placement");
  assert.ok((await ask("assembly.quantities", {product: given, build: 2})).value.boards.length > 0, "with the modules of the release");
  const cut = held.run("assembly.report", {product: given, load: "one"});
  cut.cancel();
  await assert.rejects(cut.done);
  assert.equal((await ask("assembly.report", {product: given})).refused.code, "not-loaded");
  held.close();
  console.log("PASS assembly-worker: report, edit, placement and quantities on a real thread");
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
