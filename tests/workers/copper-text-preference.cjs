"use strict";
// Copper is poured round the ink of text on it, and the Single "\" negation preference changes the ink of \RESET with
// no edit. Every worker that asks whether copper is current letters the text as the editor does: the design rule
// check, a release's worker, the translator worker, and the folder worker that certifies copper on a first save.
// Each is the real worker file behind its real client. All but the last run on while the preference changes.
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {Worker} = require("node:worker_threads"), {pathToFileURL, fileURLToPath} = require("node:url");
const {appFile} = require("../support/app-source-paths.cjs");
const G = globalThis, app = path.resolve(__dirname, "../../app"), entry = require.resolve("./import-worker.cjs");

// A browser's workers and pool, on threads: a script's importScripts() read from the script's own folder.
const live = new Set();
function port(thread) {
  const worker = {postMessage: (data, transfers) => thread.postMessage(data, transfers), terminate() { live.delete(thread); return thread.terminate(); }};
  live.add(thread);
  thread.on("message", data => worker.onmessage?.({data}));
  thread.on("error", error => worker.onerror?.(error));
  return worker;
}
const script = file => port(new Worker(entry, {workerData: {folder: path.dirname(file), source: 'importScripts("' + path.basename(file) + '");'}}));
G.Worker = function (url) { return script(fileURLToPath(url)); };
G.WaffleLazy = {release() {}, async need() {}}; // (all is loaded)
// (a script finds its worker beside itself)
const from = file => { G.document = {currentScript: {src: pathToFileURL(appFile(file)).href}}; require(appFile(file)); delete G.document; };

require(path.join(app, "translator-worker-modules.js"));
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], ...WaffleTranslatorWorkerModules.ipc2581 || []]) require(path.join(app, file));
for (const file of ["query-exchange", "parts", "zip", "part-models", "part-files", "undo-store", "finding-table", "live-pour-client", "zip", "variants", "bom", "fab-outputs", "ipc2581", "panel", "output-jobs",
  "translator-table", "translator-registry", "base64", "source-file", "format-2-codec", "format-2-upgrades", "format-2-units", "format-2-values", "link-record", "format-2-model", "folder-project"]) require(appFile(file + ".js"));
from("release.js"); from("import-worker-client.js");
G.WaffleDiagnostics = {performance: null}; G.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
for (const file of ["worker-source.js", ...WaffleTranslatorWorkerModules.design, "shell/loader-workers/job-host.js", "packages/translator-worker/translator-jobs.js"]) require(path.join(app, file));
require(path.join(app, "drc-worker-source.js"));
G.WaffleWorkerPool = {
  start: file => WaffleWorkerPool.script(file), packaged: async (name, before) => WaffleWorkerPool.blobWorker(before() + G[name]),
  script: name => script(name.startsWith("file:") ? fileURLToPath(name) : path.join(app, name)),
  blobWorker: source => port(new Worker(`
    const {parentPort, workerData} = require("node:worker_threads");
    globalThis.postMessage = (data, transfers) => parentPort.postMessage(data, transfers);
    new Function("require", "module", "process", workerData)();
    parentPort.on("message", data => globalThis.onmessage({data}));`, {eval: true, workerData: source}))
};
const A = Waffle, P = WafflePolygonPour, S = WaffleSchAppearance, U = WaffleUndoStore, J = WaffleJournal, M = WaffleFormat2Model;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], defs = new Map(), date = new Date(Date.UTC(2026, 11, 25));

// A Top pour round \RESET, and a pad it joins by too few spokes.
function design() {
  const project = A.project("Lettering"), doc = project.documents.find(d => d.kind === "pcb"), all = WaffleDesignQueryRecord.selector("all");
  project.documents = [doc]; project.library = []; doc.outline = rect(0, 0, 40, 30);
  const rule = (type, more) => ({id: type, type, name: type, enabled: true, priority: 1, scope: all, ...more});
  project.rules = {version: 3, units: "mm", list: [rule("clearance", {gap: .2, scope2: all}), rule("modifiedPolygon", {allowModified: false, allowShelved: false}),
    rule("polygonConnect", {style: "relief", conductorWidth: .25, entries: 4, angle: 90, airGap: .25, minEntries: 4, scope2: all})]};
  doc.items = [{...P.make(rect(1, 1, 39, 29), {net: "GND", layer: "Top", clearance: .3, removeDeadCopper: false}), id: "pour", name: "Ground"},
    {id: "text", kind: "label", layer: "Top", x: 8, y: 14, angle: 0, size: 2, text: "\\RESET"},
    {id: "pad", kind: "pad", number: "1", layer: "Top", net: "GND", shape: "rect", x: 1.9, y: 1.9, w: 1.4, h: 1.4}];
  WaffleSignals.attach(project);
  return {project, doc, fill(more) { P.apply(doc, defs, {project, reuse: false, ...more}); J.record(project); }, stale: () => P.stale(doc, defs, {project})};
}
const prefer = on => S.singleNegation(on, true);

const cases = [];
const test = (name, run) => cases.push([name, run]);

for (const operation of ["batch", "online"]) test("the design rule worker, " + operation, async () => {
  const b = design(), session = {}, seen = [];
  U.reset(); U.mark(b.project);
  const check = async () => {
    const version = J.documentVersions(b.doc, b.project, true);
    const r = await WaffleLivePourClient.check(b.doc, defs, b.project, () => true, {operation, checkMode: operation, ...(operation === "online" && {version, outer: version.outer})}, session);
    return (r.result?.violations ? r.result : r).violations.map(v => v.type).sort();
  };
  const here = () => (operation === "batch" ? WaffleRules.checkBoard : WaffleRules.drc)(b.doc, defs, WaffleRules.stored(b.doc, b.project), {project: b.project, checkMode: operation}).violations.map(v => v.type).sort();
  prefer(true); b.fill();
  for (const on of [true, false, true, false]) {
    prefer(on);
    if (seen.length) assert.deepEqual(b.stale(), ["pour"], "the preference moved the ink");
    // (an online check looks at a pour again when an object or its copper changes)
    const before = operation === "batch" ? await check() : here();
    assert.deepEqual(before, here(), "before the repour");
    b.fill();
    const after = await check();
    assert.deepEqual(after, here(), "after the repour");
    seen.push([before, after]);
  }
  for (const [before, after] of seen.slice(1)) {
    assert.ok(before.includes("modifiedPolygon") && !before.includes("polygonConnect"), String(before));
    assert.ok(!after.includes("modifiedPolygon") && after.includes("polygonConnect"), String(after));
  }
  session.worker.close();
});

const refilled = notes => notes.filter(n => /filled again/.test(n)).length;
test("the worker of a release", async () => {
  const b = design(), set = {name: "Release", board: b.doc.id, folder: "Out", outputs: [{id: "x", kind: "ipc2581", enabled: true, options: {}}]};
  const options = {date, revision: "A", force: true, git: {available: false}};
  const make = async () => {
    const host = WaffleJobHost.open({init: () => WaffleDesignCopy.design(b.project, {files: WaffleTranslatorWorkerModules.design, settings: WaffleTranslatorClient.userSettings()})});
    try {
      const {value} = await host.run("release.package", {ref: set, options, given: [], drawn: []}).done, file = value.files.find(f => /ipc.*xml|\.xml/i.test(f.name));
      return {notes: value.packages[0].report.outputs[0].warnings, text: typeof file.data === "string" ? file.data : new TextDecoder().decode(file.data)};
    } finally { host.close(); }
  };
  U.reset(); U.mark(b.project);
  prefer(true); b.fill();
  const plain = await make();
  assert.equal(refilled(plain.notes), 0);
  prefer(false);
  assert.equal(refilled((await make()).notes), 1, "the pour is out of date here too");
  b.fill();
  const now = await make();
  assert.equal(refilled(now.notes), 0);
  const page = await WaffleOutputJobs.session(b.project, {...set, outputs: []}, {date: date.toISOString(), revision: "A"}).generate(set.outputs[0]);
  assert.equal(now.text, page.files[0].data, "the file the editor makes");
  assert.notEqual(now.text, plain.text);
});

test("the translator worker", async () => {
  const b = design(), make = async () => {
    const r = await WaffleTranslatorClient.export("ipc2581", b.project, {documentId: b.doc.id, date: date.toISOString(), revision: "A"});
    return {notes: r.details.warnings, text: r.files[0].text};
  };
  U.reset(); U.mark(b.project);
  let last = null;
  // (off first: the worker loads the module that letters text while it answers its first request)
  for (const on of [false, true, false]) {
    prefer(on);
    if (last) assert.equal(refilled((await make()).notes), 1, "out of date until the repour");
    b.fill();
    const now = await make();
    assert.equal(refilled(now.notes), 0); assert.notEqual(now.text, last);
    last = now.text;
  }
});

test("the folder worker on a first save", async () => {
  for (const on of [true, false]) {
    const b = design();
    delete b.project.rules;
    const worker = await WaffleFolderProject.conversionWorker(b.project);
    U.reset(); U.mark(b.project);
    prefer(on); b.fill({derived: true}); // (a live refill leaves its basis for the save to write)
    await worker.run("convert", {project: b.project, manifest: "Lettering.waffle", entryDocument: b.doc.id});
    const {plan} = await worker.run("conversionPlan"), read = end => M.parse(new Uint8Array(Buffer.from(plan.find(f => f.path.endsWith(end)).data, "base64")));
    worker.close();
    const project = M.manifest(read(".waffle")).project, doc = M.document(read(".wpcb"), {name: b.doc.name});
    project.documents = [doc]; WaffleSignals.attach(project);
    assert.deepEqual(P.stale(doc, defs, {project}), [], "opened again, preference " + on);
    prefer(!on);
    assert.deepEqual(P.stale(doc, defs, {project}), ["pour"]);
  }
});

require("../support/async-suite.cjs")(async () => {
  let failed = 0;
  for (const [name, run] of cases) {
    try { await run(); console.log("ok " + name); }
    catch (e) { failed++; console.log("FAIL " + name + "\n  " + String(e.stack || e).split("\n").slice(0, 25).join("\n  ")); }
  }
  await Promise.all([...live].map(thread => thread.terminate()));
  if (failed) throw Error(failed + " of " + cases.length + " failed");
  console.log("copper text preference: " + cases.length + " passed");
});
