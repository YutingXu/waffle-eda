"use strict";
// File > Open and its "Cancel import" button, for each kind of file that the button is shown for, on real threads. It is
// pressed while the worker has each request of that import, and just as each answer has come: nothing may be applied.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const threads = require("../support/worker-threads.cjs"), {appFile} = require("../support/app-source-paths.cjs");
const stored = new Map();
globalThis.localStorage = {getItem: key => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, String(value)); }, removeItem: key => { stored.delete(key); }};
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
globalThis.WaffleLazy = {need: async names => Array.isArray(names) ? names.map(name => globalThis[name]) : globalThis[names], validatorsFor: () => [], forProject: async () => []};
for (const name of ["model", "parts", "sch-objects", "hierarchy", "source-file", "altium-ids", "altium-rules", "pcb-pours", "pcb-import", "sch-import", "zip", "io", "stackup", "board-shape", "board-shape-sources", "rigid-flex",
  "polygon-pour", "import-link", "connectivity", "rules", "pcb-appearance", "erc", "eco", "netlist", "translator-table", "translator-registry", "translator-provenance", "sch-appearance", "worker-pool", "library-panel", "library-panel-ui",
  "jobs", "job-host", "import-worker-client", "translator-jobs", "design-reader"]) require(appFile(name + ".js"));
globalThis.WaffleImportReports = {provenance: () => [], sourceDocument: doc => doc, remember: () => ({}), show() {}, showImport() {}, recent: () => null};
WaffleKernelHost.provide("importReports", globalThis.WaffleImportReports);
let button = null, press = () => {};   // press(moment, operation): a request was sent, or its answer has come
const page = threads.install();
document.createElement = tag => tag === "button" ? button = {remove() {}} : {};
document.body = {append() {}};
const {Worker} = globalThis;
globalThis.Worker = class extends Worker {
  postMessage(message, transfer) { super.postMessage(message, transfer); this.operation = message.job.operation; queueMicrotask(() => press("sent", this.operation)); }
  set onmessage(hear) { this.hear = hear; }
  get onmessage() { return this.hear && (event => { this.hear(event); if (event.data.type === "result") press("answered", this.operation); }); }
};
const bytes = name => new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures", name)));
const file = (name, data, more) => ({name, size: data.length, slice: (a, b) => ({arrayBuffer: async () => data.slice(a, b).buffer}), arrayBuffer: async () => data.slice().buffer, ...more});
const netlist = '(export (version D) (design (source x)) (components (comp (ref R1) (value 10k) (footprint R:R_0402)) (comp (ref R2) (value 10k) (footprint R:R_0402))) (nets (net (code 1) (name A) (node (ref R1) (pin 1)) (node (ref R2) (pin 1)))))';
const altium = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(name => file(name, bytes("altium/pidp11-io-expander/" + name), {altiumPath: name}));

require("../support/async-suite.cjs")(async () => {
  const text = (await WaffleTranslatorClient.export("waffle-library", {...Waffle.project("Lib X"), documents: [], library: WaffleParts.catalogue.slice(0, 1)}, {library: {id: "lib-x", name: "Lib X", fileName: "x.atrlib"}})).files[0].text;
  // The project file alone: the user is asked for its folder, which the desktop's own file picker gives.
  const manifest = file(altium[0].name, bytes("altium/pidp11-io-expander/" + altium[0].name));
  globalThis.WaffleShell = {dialog({actions, onClose}) { const d = {close: onClose}; queueMicrotask(() => actions.at(-1).run()); return d; }};
  const KINDS = [
    {files: [file("demo.kicad_pcb", bytes("import/demo.kicad_pcb"))], asks: ["translate-import"], says: /^Imported demo\.kicad_pcb/},
    {files: [file("a.net", new TextEncoder().encode(netlist))], asks: ["detect", "translate-import"], says: /^Imported 2 components/},
    {files: [file("x.atrlib", new TextEncoder().encode(text))], asks: ["detect", "translate-import"], says: /^Opened Lib X: 1 component/},
    {files: [manifest], asks: ["inspect-manifest", "source-digest", "translate-import"], says: /^Imported PCB-PiDP11IOExpander\.PrjPcb/}
  ];
  for (const {files, asks, says} of KINDS) {
    const open = async when => {
      stored.clear();
      const project = Waffle.project("Mine", WaffleParts.catalogue), before = JSON.stringify(project), said = [], reports = [], asked = [], session = {};
      let revision = 0, adopted = null;
      const host = {project: () => project, doc: () => project.documents[0], currentId: () => project.documents[0].id, revision: () => revision, authoredRevision: () => revision, isStarter: () => true, isDirty: () => false,
        info: text => said.push(text), on() {}, registerAction() {}, async selectDocument() {}, async showImportReport() {}, act() {}, fileSession: () => session, folderProject: () => null, lastInfo: () => said.at(-1), edit(change) { change(); revision++; }};
      globalThis.WaffleNavHost = host; WaffleNetlist.attach(host);
      globalThis.WaffleHost = files[0] === manifest ? {open: async () => altium} : undefined;
      press = (moment, operation) => {
        if (moment === "sent") asked.push(operation);
        if (when === moment + " " + operation) button.onclick();
      };
      const opened = await WaffleDesignReader.open(files, {}, host, {leave: () => ({ask: async () => true, ready: async () => true, current: () => true, commit() {}, cancel() {}}), prepareImported: async () => null,
        adopt(plan) { adopted = plan.after; }, fitOpened() {}, report: rows => reports.push(...rows)});
      press = () => {};
      return {opened, said, reports, asked, changed: !!adopted || JSON.stringify(project) !== before || JSON.stringify([...stored]).includes("Lib X")};
    };
    const whole = await open();
    assert.deepEqual([whole.opened, whole.changed, whole.reports, whole.asked], [true, true, [], asks], files[0].name + " " + whole.said.join(" | "));
    assert.match(whole.said.join("\n"), new RegExp(says.source, "m"));
    for (const operation of asks) for (const moment of ["sent", "answered"]) {
      const when = moment + " " + operation, {opened, said, reports, asked, changed} = await open(when), label = files[0].name + ", cancelled when: " + when;
      assert.deepEqual([opened, changed, reports], [false, false, []], label + ": " + said.join(" | "));
      assert.equal(said.at(-1), "Import cancelled.", label);
      assert.deepEqual(asked, asks.slice(0, asks.indexOf(operation) + 1), label + ": nothing more is asked");
    }
  }
  for (const worker of page.started) worker.terminate();
  await Promise.all(page.started.map(w => w.ended)); page.restore();
  console.log("PASS cancel import: " + KINDS.length + " kinds of file");
});
