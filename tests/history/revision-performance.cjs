"use strict";
// Revision comparison performance benchmark across fresh Node processes.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), {spawnSync} = require("node:child_process");
const {assert, ok, eq, neq, deq, med, clock, appFileFrom, denseBoard, measureAsync} = require("../support/history-test.cjs");
const currentApp = path.resolve(__dirname, "../../app"), mib = 1024 * 1024, source = (app, name) => app === currentApp ? appFileFrom(app, name) : path.join(app, name);
const arg = (name, fb) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fb; };
const loadApp = app => { for (const n of ["model", "parts", "rules", "altium-rules", "blocks", "revision-review"]) require(source(app, n + ".js")); };
function createFixtures(dir, dim) {
  loadApp(currentApp); require(path.join(currentApp, "packages/eco-netlist/eco.js"));
  const {project, d} = denseBoard(dim), counts = {}, firstTrack = d.items.find(i => i.kind === "track"), firstVia = d.items.find(i => i.kind === "via");
  const finalPart = d.items.findLast(i => i.kind === "part"), lastTrack = d.items.findLast(i => i.kind === "track");
  for (const i of d.items) counts[i.kind] = (counts[i.kind] || 0) + 1;
  const save = n => fs.writeFileSync(path.join(dir, n + ".json"), WaffleECO.serialize(project));
  save("before"); firstTrack.width = .35; firstVia.drill = .2286; finalPart.value = "PDN_TRIM_501"; save("sparse");
  const i0 = d.items.indexOf(firstTrack), i1 = d.items.indexOf(lastTrack);
  [d.items[i0], d.items[i1]] = [lastTrack, firstTrack]; save("reordered"); [d.items[i0], d.items[i1]] = [firstTrack, lastTrack];
  for (const i of d.items) i.net = "EDITED_RAIL"; save("dense");
  return {objects: d.items.length, dimensions: dim, counts, finalPart: finalPart.id, header: finalPart.ref,
    bytes: Object.fromEntries(["before", "sparse", "dense", "reordered"].map(n => [n, fs.statSync(path.join(dir, n + ".json")).size]))};
}
async function interactiveCase(app, dir, dom, fixture) {
  const {window, document} = (await import(require("node:url").pathToFileURL(dom).href)).parseHTML("<html><body></body></html>"); globalThis.document = document;
  globalThis.Option = class { constructor(l, v) { const o = document.createElement("option"); o.textContent = l; o.value = v; return o; } };
  window.HTMLElement.prototype.showModal = function () { this.open = true; }; window.HTMLElement.prototype.close = function () { this.open = false; this.onclose(); };
  window.HTMLSelectElement.prototype.add = function (o) { this.append(o); };
  Object.defineProperty(window.HTMLSelectElement.prototype, "value", {configurable: true, get() { return this._v || ""; }, set(v) { this._v = v; }});
  loadApp(app); for (const n of ["revision-present", "revision-geometry", "revision-panel"]) { const f = source(app, n + ".js"); if (fs.existsSync(f)) require(f); }
  const project = JSON.parse(fs.readFileSync(path.join(dir, "dense.json"), "utf8")); global.gc();
  WaffleRevisionReview.open({project, gitHead: async () => ({revision: "0123456789abcdef", text: await fs.promises.readFile(path.join(dir, "before.json"), "utf8")})});
  const dialog = document.querySelector("dialog"), compare = [...dialog.querySelectorAll("button")].find(b => b.textContent.includes("HEAD")); ok(compare);
  const opening = await measureAsync(() => compare.onclick(), {withHeap: true});
  const rows = () => [...dialog.querySelectorAll('[role="option"], details > summary')], first = rows(); ok(first.length > 0 && first.length <= 40);
  const search = dialog.querySelector('input[type="search"]'); ok(search);
  const type = t => { search.value = t; search.dispatchEvent(new window.Event("input", {bubbles: true})); }, delay = t => new Promise(d => setTimeout(d, t));
  const input = await measureAsync(async () => {
    type("pdn_"); await delay(8); type("pdn_trim_501");
    for (const end = clock() + 5000; ; await delay(1)) {
      const s = rows(); if (s.length === 1 && s[0].textContent.includes(fixture.header)) return; if (clock() > end) assert.fail("typed field search timed out");
    }
  }, {withHeap: true});
  return {opening: opening.stats, typing: input.stats, initiallyRendered: first.length};
}
async function runCase(app, dir, scenario, fixture) {
  loadApp(app); const review = WaffleRevisionReview, read = n => JSON.parse(fs.readFileSync(path.join(dir, n + ".json"), "utf8"));
  const baseline = read("before"), current = read(scenario); neq(baseline.documents[0].items[0], current.documents[0].items[0]);
  globalThis.performanceInputs = [baseline, current]; global.gc();
  const res = process.memoryUsage(), peak0 = process.resourceUsage().maxRSS * 1024, phases = {};
  const phase = async (name, op) => {
    const {value, stats} = await measureAsync(op, {withHeap: true}), peak = process.resourceUsage().maxRSS * 1024; global.gc(); const live = process.memoryUsage();
    phases[name] = {wallMs: stats.wallMs, cpuMs: stats.cpuMs, maxGapMs: stats.maxGapMs, ticks: stats.ticks,
      sampledExtraHeapMiB: Math.max(0, stats.peakUsed - res.heapUsed) / mib, retainedExtraHeapMiB: (live.heapUsed - res.heapUsed) / mib, growthInPeakRssMiB: (peak - peak0) / mib};
    return value;
  };
  const report = await phase("compare", () => review.compareAsync(baseline, current));
  const rowCount = scenario === "dense" ? fixture.objects : scenario === "reordered" ? 4 : 3; eq(report.rows.length, rowCount);
  const search = (q, area = "PCB", type = "Changed") => review.findRowsAsync(report, area, type, q), tid = fixture.finalPart;
  const one = hit => { deq(hit.map(r => r.locate), [tid]); return hit[0]; }, part = report.rows.find(r => r.locate === tid); ok(part);
  ok((await phase("drillDown", () => Array.from(review.fields(report, part)))).some(f => f.label === "Value" && f.before === "10 kΩ" && f.after === "PDN_TRIM_501"));
  one(await phase("fieldSearch", () => search("pdn_trim"))); one(await phase("refinedFieldSearch", () => search("pdn_trim_501")));
  one(await phase("headerSearch", () => search(fixture.header))); eq((await phase("absentFieldSearch", () => search("definitely_absent"))).length, 0);
  eq((await phase("statusFilter", () => search("", "PCB", "Removed"))).length, 0);
  if (scenario === "reordered") { const o = report.rows.find(r => r.name === "Drawing order"); ok(o); eq((await phase("orderDetails", () => Array.from(review.fields(report, o)))).length, 2); }
  return {scenario, rows: rowCount, inputHeapMiB: res.heapUsed / mib, inputRssMiB: res.rss / mib, peakRssAfterInputsMiB: peak0 / mib, phases};
}
const fresh = args => {
  const r = spawnSync(process.execPath, ["--expose-gc", __filename, ...args], {encoding: "utf8", maxBuffer: 10 * mib});
  if (r.status) throw Error(r.stderr || r.stdout || String(r.error)); return JSON.parse(r.stdout);
};
function display({implementation, scenario, runs}) {
  console.log("\n" + implementation + " / " + scenario + " (" + runs[0].rows + " rows) heap " + med(runs.map(r => r.inputHeapMiB)).toFixed(1) + " MiB");
  const metrics = ["wallMs", "cpuMs", "maxGapMs", "ticks", "sampledExtraHeapMiB", "retainedExtraHeapMiB", "growthInPeakRssMiB"];
  for (const name of Object.keys(runs[0].phases))
    console.log(name.padEnd(19) + metrics.map((m, i) => med(runs.map(r => r.phases[name][m])).toFixed(i === 3 ? 0 : 2).padStart([9, 10, 10, 8, 16, 15, 21][i])).join(""));
}
require("../support/async-suite.cjs")(async () => {
  if (arg("--ui-child")) { process.stdout.write(JSON.stringify(await interactiveCase(arg("--ui-child"), arg("--dir"), arg("--dom"), JSON.parse(arg("--fixture"))))); return; }
  if (arg("--child")) { process.stdout.write(JSON.stringify(await runCase(arg("--child"), arg("--dir"), arg("--scenario"), JSON.parse(arg("--fixture"))))); return; }
  const runs = Number(arg("--runs", "3")), dim = Number(arg("--dimension", "160")); ok(Number.isInteger(runs) && runs > 0 && Number.isInteger(dim) && dim >= 4);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-revision-perf-"));
  try {
    const fixture = createFixtures(dir, dim), cases = [], ui = [], base = arg("--baseline");
    const versions = [...(base ? [["baseline", path.resolve(base)]] : []), ...(!process.argv.includes("--baseline-only") ? [["current", currentApp]] : [])]; ok(versions.length);
    const environment = {node: process.version, platform: os.platform(), arch: os.arch(), cpu: os.cpus()[0]?.model, runs}; console.log(JSON.stringify({environment, fixture}));
    for (const sc of ["sparse", "dense", "reordered"]) {
      const results = versions.map(([implementation, app]) => ({implementation, app, scenario: sc, runs: []}));
      for (let i = 0; i < runs; i++) for (const r of (i % 2 ? results.slice().reverse() : results))
        r.runs.push(fresh(["--child", r.app, "--dir", dir, "--scenario", sc, "--fixture", JSON.stringify(fixture)]));
      for (const r of results) { cases.push(r); display(r); }
    }
    const dom = arg("--dom");
    if (dom) {
      for (const [implementation, app] of versions) ui.push({implementation, app, runs: []});
      for (let i = 0; i < runs; i++) for (const r of (i % 2 ? ui.slice().reverse() : ui))
        r.runs.push(fresh(["--ui-child", r.app, "--dir", dir, "--dom", path.resolve(dom), "--fixture", JSON.stringify(fixture)]));
      for (const {implementation, runs: samples} of ui) for (const [name, label] of [["opening", "HEAD"], ["typing", "input"]])
        console.log(implementation + " / " + label + ": " + ["wallMs", "cpuMs", "maxGapMs"].map(f => med(samples.map(s => s[name][f])).toFixed(2)).join(" / ") + " ms");
    }
    const out = arg("--json"); if (out) fs.writeFileSync(out, JSON.stringify({environment, fixture, cases, ui}, null, 2) + "\n");
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
