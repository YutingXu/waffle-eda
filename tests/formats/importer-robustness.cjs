"use strict";

// The JSC and Node inventories both exercise the portable regression cases.
// Node also runs every corpus case in its own supervised process.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
require("../../app/packages/fab-outputs/ipc2581.js");
const sample = name => fs.readFileSync(path.join(__dirname, "../fixtures", name), "utf8");
const background = require("../support/inline-worker.cjs")();
for (const name of ["step-import", "step-jobs"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
async function regressions() {
  const ipc = WaffleIPC2581.check(sample("import/robustness/missing-layer-ref.ipc2581.xml"));
  assert.equal(ipc.ok, false);
  assert.match(ipc.errors.join("\n"), /<LayerRef> needs the name attribute/);
  const drill = require("./gerber-compare.cjs").parseExcellon(sample("import/robustness/missing-tool.drl"));
  assert.deepEqual(drill.warnings, ["T1 has no defined diameter"]);
  assert.equal(drill.slots.length, 0);
  assert.deepEqual(drill.hits.map(h => [h.x, h.y, h.d]), [[3, 4, 0.8]]);
  const text = sample("mcad/tray.step"), {cached} = WaffleSTEPImport, {load} = WaffleSTEPJobs;
  const first = load(text);
  assert.strictEqual(load(text), first);
  assert.ok((await first).parts.length);
  const empty = "ISO-10303-21;\nDATA;\nENDSEC;\nEND-ISO-10303-21;", old = await load(empty);
  assert.strictEqual(cached(empty), old);
  for (let i = 1; i <= 64; i++) await load(empty + " ".repeat(i));
  assert.equal(cached(empty), null);
  assert.notEqual(await load(empty), old, "a model that left the cache is read again");
  assert.match((await load(null)).error, /not text/);
  assert.equal(cached(null), null);
  assert.equal(background.started.length, 1, "one worker, kept from model to model");
  const {ensure} = WaffleSTEPImport, lost = text + "\n", a = load(lost);
  for (const n of [1, 2]) { while (!background.started[n - 1]?.asked.length) await null; background.started[n - 1].onerror({}); }
  assert.match((await a).error, /worker stopped twice/); assert.equal((await a).parts.length, 0);
  assert.strictEqual(ensure(lost), await a, "the failed input stays a reported error in synchronous DRC");
  console.log("IPC references, Excellon tools and STEP cache regressions passed.");
}
require("../support/async-suite.cjs")(() => regressions().then(() => {
  if (process.versions.node) require("../importer-robustness/run.cjs").run(process.argv.slice(2));
}));
