"use strict";

// Plane planning sizes necks with IPC-2152 through WaffleCalc. The placement bundle (WaffleAutoplace) does not
// carry the calculators: the plane planner loads them before its first plan (WafflePlanePlanner.ready), so
// WaffleAPI.planes() gives IPC-2152 widths without the Calculators panel ever having been opened (#239).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function planePlannerLazy(browser) {
  const page = await browser.newPage({viewport: {width: 1200, height: 800}, reducedMotion: "reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(30000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
    const placement = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleAutoplace");
      return {files: WaffleLazy.files("WaffleAutoplace"), calc: !!globalThis.WaffleCalc, ipc: !!globalThis.WaffleIPC2152};
    });
    assert.ok(!placement.files.includes("packages/calculators/calculators.js"), "placement does not load the calculators");
    assert.deepEqual([placement.calc, placement.ipc], [false, false], "loading the placement bundle leaves WaffleCalc and IPC-2152 unloaded");

    const planned = await page.evaluate(async () => {
      const chip = {id: "c0603", name: "C0603", prefix: "C", value: "100n", footprint: {name: "0603", shapes: [],
        pads: [{number: "1", x: -0.8, y: 0, w: 0.9, h: 0.95, shape: "rect", angle: 0}, {number: "2", x: 0.8, y: 0, w: 0.9, h: 0.95, shape: "rect", angle: 0}]}};
      const doc = Waffle.sheet("pcb", "Planes");
      doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
      for (let n = 1; n <= 4; n++) doc.items.push({id: "c" + n, kind: "part", def: "c0603", ref: "C" + n, value: "100n", x: 8 * n, y: 15, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}});
      const project = {format: "atrium", version: 1, name: "Planes", library: [chip], documents: [doc]};
      const API = globalThis.WaffleAPI || await WaffleLazy.need("WaffleAPI");
      const api = API.headless(project, {extension: {id: "planes", permissions: {"read:project": true, "propose:edits": true}}}).api;
      const {report} = await api.planes({doc: doc.id, dryRun: true});
      const width = globalThis.WaffleCalc?.calculate("track_width", {current: report.nets[0]?.current_a, rise: report.rise_c, copper: 1, layer: "external"}).values.width;
      return {nets: report.nets, width, notes: report.notes};
    });
    assert.ok(planned.nets.length > 0, "the board's supply and ground nets are planned: " + JSON.stringify(planned.notes));
    assert.ok(planned.nets.every(n => n.method === "IPC-2152 (Brooks & Adam, WaffleCalc)"), JSON.stringify(planned.nets));
    assert.equal(planned.nets[0].track_width_mm, Math.round(planned.width * 1000) / 1000, "the width is WaffleCalc's IPC-2152 track width");
    assert.deepEqual(errors, []);
    console.log("PASS plane planner: placement leaves the calculators unloaded; WaffleAPI.planes() loads them and sizes necks by IPC-2152");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, planePlannerLazy, error => { console.error(error); process.exitCode = 1; });
module.exports = planePlannerLazy;
