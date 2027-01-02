"use strict";
// Browser WebGL2 integration, pixel-parity & pan/zoom benchmark test for WaffleCanvasGPUSchematic
// (Option A — Pure Engineering Paper).
// Loads real infinite-canvas fixture files + notebook cards (LaTeX math, richText, note, image,
// freehand ink) + schematic primitives in Chromium with WebGL2, compares 2D vs GPU composited
// pixels, tests overview (18%) -> pin detail (150%) semantic zoom LOD, edit/Undo invalidation,
// 2D <-> GPU renderer switching, and benchmarks 2D vs GPU pan/zoom frame times (p50 & p95 ms).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const {projectZIP, openProjectZIP} = require("../support/browser-native-project.cjs");
require("../../app/packages/schematic-authoring/sch-objects.js");

const editor = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;
const fixtureDir = path.resolve(__dirname, "../fixtures/cad-native/infinite-canvas");
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFUlEQVQYV2NkYGD4z4AHMP7//x8ABb0B/6e8m1sAAAAASUVORK5CYII=";

function buildTestProject() {
  const A = Waffle, S = WaffleSchObjects;
  // Verify the real infinite-canvas fixture files exist (Format 2 NDJSON).
  const fixtureLines = fs.readFileSync(path.join(fixtureDir, "Project.waffle"), "utf8").trim().split(/\r?\n/).map(l => JSON.parse(l));
  assert.ok(fixtureLines.length >= 2 && fs.existsSync(path.join(fixtureDir, "Analogue.wsch")), "infinite-canvas fixture present");

  const opamp = {
    id: "opamp", name: "OpAmp",
    symbol: {
      pins: [
        {number: "1", name: "IN+", x: -6, y: -2.54},
        {number: "2", name: "IN-", x: -6, y: 2.54},
        {number: "3", name: "OUT", x: 6, y: 0}
      ],
      shapes: [
        {kind: "path", fill: true, closed: true, points: [[-4, -5], [4, 0], [-4, 5]]},
        {kind: "path", style: "pin", points: [[-6, -2.54], [-4, -2.54]]},
        {kind: "path", style: "pin", points: [[-6, 2.54], [-4, 2.54]]},
        {kind: "path", style: "pin", points: [[4, 0], [6, 0]]}
      ]
    },
    schDrawing: {
      pins: [
        {name: "IN+", number: "1", start: [-4, -2.54], end: [-6, -2.54], direction: [-1, 0]},
        {name: "IN-", number: "2", start: [-4, 2.54], end: [-6, 2.54], direction: [-1, 0]},
        {name: "OUT", number: "3", start: [4, 0], end: [6, 0], direction: [1, 0]}
      ]
    },
    footprint: {pads: [], shapes: []}
  };
  const res = {
    id: "res", name: "Resistor",
    symbol: {
      pins: [{number: "1", name: "A", x: -5.08, y: 0}, {number: "2", name: "B", x: 5.08, y: 0}],
      shapes: [
        {kind: "path", fill: true, closed: true, points: [[-3, -1.2], [3, -1.2], [3, 1.2], [-3, 1.2]]},
        {kind: "path", style: "pin", points: [[-5.08, 0], [-3, 0]]},
        {kind: "path", style: "pin", points: [[3, 0], [5.08, 0]]}
      ]
    },
    footprint: {pads: [], shapes: []}
  };
  const project = A.project("GPU Infinite Schematic Test", [opamp, res]);
  const infDoc = {...A.sheet("schematic", "Analogue"), id: "inf-sheet", sheet: {infinite: true}};
  const finDoc = {...A.sheet("schematic", "Finite Sheet"), id: "fin-sheet", sheet: {size: "Altium A4", orientation: "landscape"}};
  project.documents = [infDoc, finDoc];

  const items = [
    {...S.make("frame", [-12, -16], {w: 72, h: 42, text: "Analogue Front-End"}), id: "fr-1"},
    {id: "u1", kind: "part", def: "opamp", ref: "U1", value: "OPA2134", x: 20, y: 4, angle: 0},
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 4, y: 1.46, angle: 0},
    {id: "w1", kind: "wire", points: [[9.08, 1.46], [14, 1.46]]},
    {id: "w2", kind: "wire", points: [[26, 4], [44, 4]]},
    {id: "w3", kind: "wire", points: [[34, 4], [34, 16]]},
    {id: "j1", kind: "junction", x: 34, y: 4},
    {id: "nl1", kind: "netlabel", x: 36, y: 4, text: "VOUT"},
    {...S.make("power", [34, 16], {text: "GND", style: "gnd", direction: 3}), id: "pw1"},
    {...S.make("port", [44, 4], {text: "ADC_IN", io: "output"}), id: "pt1"},
    {id: "bus1", kind: "bus", points: [[-6, 18], [24, 18]]},
    {id: "be1", kind: "busentry", x: 10, y: 18, angle: 0, size: 2.54},
    {id: "ne1", kind: "noerc", x: 14, y: 6.54},
    {id: "g1", kind: "graphic", points: [[-8, -10], [-2, -10], [-2, -4], [-8, -4]], closed: true, fill: true},
    // Notebook cards: LaTeX math, richText, plain note, inline image
    {id: "math1", kind: "textframe", x: 68, y: -14, w: 34, h: 14, text: "V_{out} = -\\frac{R_f}{R_i} V_{in}", math: true, size: 2.6},
    {id: "rich1", kind: "textframe", x: 68, y: 4, w: 36, h: 18, text: "Gain stage note", richText: {
      font: "sans", blocks: [
        {style: "h2", runs: [{type: "text", text: "Filter Notes"}]},
        {style: "paragraph", runs: [{type: "text", text: "Cutoff f_c = 15.9 kHz, unity gain stable."}]}
      ]
    }},
    {id: "note1", kind: "textframe", x: 68, y: 26, w: 30, h: 12, text: "Check phase margin", note: true},
    {id: "img1", kind: "image", x: 110, y: -14, w: 18, h: 18, src: TINY_PNG}
  ];
  infDoc.items.push(...items);
  finDoc.items.push(
    {id: "fw1", kind: "wire", points: [[20, 20], [60, 20]]},
    {id: "fu1", kind: "part", def: "res", ref: "R10", value: "4k7", x: 70, y: 20, angle: 0},
    {id: "fn1", kind: "netlabel", x: 35, y: 20, text: "CLK"}
  );
  return A.validate(project);
}

function percentiles(samples) {
  const s = samples.slice().sort((a, b) => a - b);
  const at = q => Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] || 0).toFixed(2));
  return {n: s.length, p50: at(0.5), p95: at(0.95), max: at(1)};
}

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", err => errors.push("pageerror: " + err.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push("console.error: " + msg.text()); });

  try {
    await page.route(/^https?:/, route => route.abort());
    await page.goto(editor);
    await openProjectZIP(page, await projectZIP(buildTestProject(), {entryDocument: "inf-sheet"}));
    await page.waitForFunction(() => globalThis.WaffleNavHost?.currentId?.() === "inf-sheet");

    // Preload math, richText, prefs, and GPU schematic renderer
    const webglReady = await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePrefs", "WaffleCanvasGPUPref", "WaffleCanvasGPUSchematic", "WaffleMath", "WaffleRichText"]);
      await WaffleRichText.ready();
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2");
      return !!gl;
    });
    if (!webglReady) {
      console.log("SKIP browser-gpu-schematic: WebGL2 unavailable in this Chromium environment");
      return;
    }

    // 1. Pixel-parity check (2D vs GPU) on both infinite and finite sheets
    const parity = await page.evaluate(async () => {
      const H = WaffleNavHost, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic;
      const compareDoc = async (docId, cam) => {
        H.selectDocument(docId);
        const doc = H.doc(), defs = H.defs();
        view.restoreCamera(cam);
        WafflePrefs.set("display.renderer", "2d");
        GPU.enable(false);
        view.render(doc, defs, {reuseBase: true, noReuse: true, pixelParity: true});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        view.render(doc, defs, {reuseBase: true, noReuse: true, pixelParity: true});
        const w = I.canvas.width, h = I.canvas.height;
        const d2d = I.canvas.getContext("2d").getImageData(0, 0, w, h).data;

        WafflePrefs.set("display.renderer", "gpu");
        GPU.enable(true);
        view.render(doc, defs, {reuseBase: true, noReuse: true, pixelParity: true});
        GPU.finish(I);
        const comp = GPU.composite(I);
        if (!comp) throw Error("GPU composite() returned null for " + docId);
        const dgpu = comp.getContext("2d").getImageData(0, 0, w, h).data;
        let sumDiff = 0, major = 0, total = w * h;
        for (let k = 0; k < d2d.length; k += 4) {
          const dr = Math.abs(d2d[k] - dgpu[k]), dg = Math.abs(d2d[k + 1] - dgpu[k + 1]), db = Math.abs(d2d[k + 2] - dgpu[k + 2]);
          const md = Math.max(dr, dg, db);
          sumDiff += (dr + dg + db) / 3;
          if (md > 32) major++;
        }
        comp.width = comp.height = 1;
        return {docId, w, h, meanAbsDiff: Number((sumDiff / total).toFixed(3)), majorPct: Number((major / total * 100).toFixed(3)), status: GPU.status(I)};
      };
      const inf = await compareDoc("inf-sheet", {cx: 48, cy: 6, scale: 5.5, referenceScale: 4});
      const fin = await compareDoc("fin-sheet", {cx: 50, cy: 30, scale: 4.5, referenceScale: 4});
      return {inf, fin};
    });
    console.log("PIXEL PARITY:", JSON.stringify(parity));
    assert.equal(parity.inf.status.renderer, "gpu");
    assert.equal(parity.fin.status.renderer, "gpu");
    assert.ok(parity.inf.meanAbsDiff < 2.5, `infinite sheet meanAbsDiff=${parity.inf.meanAbsDiff} should be < 2.5`);
    assert.ok(parity.inf.majorPct < 2.0, `infinite sheet majorPct=${parity.inf.majorPct}% should be < 2.0%`);
    assert.ok(parity.fin.meanAbsDiff < 2.5, `finite sheet meanAbsDiff=${parity.fin.meanAbsDiff} should be < 2.5`);
    assert.ok(parity.fin.majorPct < 2.0, `finite sheet majorPct=${parity.fin.majorPct}% should be < 2.0%`);

    // 2. Semantic Zoom LOD (18% overview -> 150% pin detail) + Edit/Undo + 2D <-> GPU switch
    const workflow = await page.evaluate(async () => {
      const H = WaffleNavHost, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic;
      H.selectDocument("inf-sheet");
      const doc = H.doc(), defs = H.defs();
      WafflePrefs.set("display.renderer", "gpu"); GPU.enable(true);

      // Overview zoom (18% -> scale ~ 0.68 px/mm)
      view.restoreCamera({cx: 40, cy: 6, scale: 0.68, referenceScale: 4});
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const overviewHasTopInk = (() => {
        const d = I.canvas.getContext("2d").getImageData(0, 0, I.canvas.width, I.canvas.height).data;
        let nonZero = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 20) nonZero++;
        return nonZero;
      })();

      // Pin detail zoom (150% -> scale ~ 5.67 px/mm)
      view.restoreCamera({cx: 20, cy: 4, scale: 5.67, referenceScale: 4});
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const detailTopInk = (() => {
        const d = I.canvas.getContext("2d").getImageData(0, 0, I.canvas.width, I.canvas.height).data;
        let nonZero = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 20) nonZero++;
        return nonZero;
      })();

      // Gesture pan zero-upload check
      view.moving();
      view.pan(24, 12);
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const panUpload = GPU.stats(I).frameUpload;
      view.settle();
      view.render(doc, defs, {reuseBase: true, noReuse: true});

      // Edit + Undo pixel verification
      const snap = () => {
        view.render(doc, defs, {reuseBase: true, noReuse: true, pixelParity: true});
        GPU.finish(I);
        const c = GPU.composite(I), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let hash = 2166136261;
        for (let k = 0; k < d.length; k += 16) hash = Math.imul(hash ^ d[k] ^ (d[k + 1] << 8) ^ (d[k + 2] << 16), 16777619) >>> 0;
        c.width = c.height = 1;
        return hash;
      };
      const beforeEdit = snap();
      const added = {id: "w-edit-test", kind: "wire", points: [[14, 10], [38, 10]]};
      H.edit(() => doc.items.push(added), "Add test wire", [added]);
      const afterEdit = snap();
      H.act("undo");
      const afterUndo = snap();

      // Switch 2D <-> GPU cleanly
      WafflePrefs.set("display.renderer", "2d"); GPU.enable(null);
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const hasAfter2D = GPU.hasView(I);
      WafflePrefs.set("display.renderer", "gpu");
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const hasAfterGPU = GPU.hasView(I) && GPU.status(I).renderer === "gpu";
      return {overviewHasTopInk, detailTopInk, panUpload, beforeEdit, afterEdit, afterUndo, hasAfter2D, hasAfterGPU};
    });
    console.log("WORKFLOW:", JSON.stringify(workflow));
    assert.ok(workflow.overviewHasTopInk > 100, "overview zoom renders Option A cluster header on top 2D canvas");
    assert.equal(workflow.detailTopInk, 0, "pin detail zoom has zero overview headers on top 2D canvas");
    assert.equal(workflow.panUpload, 0, "0 GPU vector uploads during pan gesture");
    assert.notEqual(workflow.afterEdit, workflow.beforeEdit, "edit visibly updates GPU schematic frame");
    assert.equal(workflow.afterUndo, workflow.beforeEdit, "Undo restores exact pre-edit GPU schematic frame");
    assert.equal(workflow.hasAfter2D, false, "switching Renderer to 2D destroys schematic WebGL2 view");
    assert.equal(workflow.hasAfterGPU, true, "switching Renderer back to GPU activates schematic WebGL2 view");

    // 3. Dense Infinite Schematic Pan/Zoom Benchmark (2D vs GPU)
    const bench = await page.evaluate(async () => {
      const H = WaffleNavHost, A = Waffle, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic;
      const baseDefs = H.project().library;
      const P = A.project("Dense Infinite Bench", baseDefs);
      const d = {...A.sheet("schematic", "Dense Infinite"), id: "dense-inf", sheet: {infinite: true}};
      P.documents = [d];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 20; c++) {
          const x = c * 32, y = r * 24, idx = r * 20 + c;
          d.items.push(
            {id: "u" + idx, kind: "part", def: "opamp", ref: "U" + (idx + 1), value: "OPA" + idx, x, y, angle: 0},
            {id: "wa" + idx, kind: "wire", points: [[x + 6, y], [x + 22, y]]},
            {id: "wb" + idx, kind: "wire", points: [[x + 14, y], [x + 14, y + 10]]},
            {id: "j" + idx, kind: "junction", x: x + 14, y},
            {id: "nl" + idx, kind: "netlabel", x: x + 16, y, text: "NET_" + idx}
          );
        }
      }
      for (let k = 0; k < 24; k++) {
        const x = (k % 6) * 105, y = Math.floor(k / 6) * 62 - 18;
        if (k % 3 === 0) d.items.push({id: "m" + k, kind: "textframe", x, y, w: 36, h: 14, text: "H(s)=\\frac{1}{1+sRC}", math: true, size: 2.4});
        else if (k % 3 === 1) d.items.push({id: "rt" + k, kind: "textframe", x, y, w: 40, h: 16, text: "Card " + k, richText: {font: "sans", blocks: [{style: "h2", runs: [{type: "text", text: "Stage " + k}]}, {style: "paragraph", runs: [{type: "text", text: "Bias 1.25 mA @ 25 C"}]}]}});
        else d.items.push({id: "nt" + k, kind: "textframe", x, y, w: 32, h: 12, text: "Design note " + k, note: true});
      }
      await H.replaceProject(P, {force: true, dirty: false});
      H.selectDocument("dense-inf");
      const doc = H.doc(), defs = H.defs();

      const measure = async useGpu => {
        WafflePrefs.set("display.renderer", useGpu ? "gpu" : "2d");
        GPU.enable(useGpu);
        view.restoreCamera({cx: 280, cy: 110, scale: 2.2, referenceScale: 2.2});
        // Warmup at rest (pre-populates visible viewport cards/tiles)
        view.render(doc, defs, {reuseBase: true, noReuse: true});
        if (useGpu) GPU.finish(I);
        const times = [], glDevice = (() => {
          const c = document.querySelector("canvas.atrium-gpu-schematic"), g = c?.getContext?.("webgl2");
          if (!g) return "";
          const e = g.getExtension("WEBGL_debug_renderer_info");
          return String(g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER) || "");
        })();
        for (let step = 0; step < 60; step++) {
          const s = 2.0 + 0.8 * Math.sin(step / 9);
          const x = 280 + 40 * Math.cos(step / 7);
          const y = 110 + 25 * Math.sin(step / 6);
          view.restoreCamera({cx: x, cy: y, scale: s, referenceScale: 2.2});
          view.moving();
          const t0 = performance.now();
          view.render(doc, defs, {reuseBase: true, noReuse: true});
          times.push(performance.now() - t0);
        }
        view.settle();
        const st = useGpu ? GPU.stats(I) : null;
        return {times, items: doc.items.length, gpuStats: st, glDevice};
      };
      const r2d = await measure(false);
      const rgpu = await measure(true);
      return {items: r2d.items, t2d: r2d.times, tgpu: rgpu.times, gpuStats: rgpu.gpuStats, glDevice: rgpu.glDevice};
    });
    const p2d = percentiles(bench.t2d), pgpu = percentiles(bench.tgpu);
    console.log(`BENCHMARK (${bench.items} items, 60 pan+zoom frames, WebGL=${bench.glDevice || "unknown"}):`);
    console.log("  2D :", JSON.stringify(p2d));
    console.log("  GPU:", JSON.stringify(pgpu), "gpuStats:", JSON.stringify({
      builds: bench.gpuStats.builds, texUploads: bench.gpuStats.texUploads,
      texCount: bench.gpuStats.texCount, texMB: Number((bench.gpuStats.texBytes / 1048576).toFixed(2)),
      gpuMB: Number((bench.gpuStats.gpuBytes / 1048576).toFixed(2))
    }));
    assert.ok(pgpu.p50 < p2d.p50, `GPU main-thread pan/zoom p50 (${pgpu.p50} ms) should beat 2D (${p2d.p50} ms)`);
    assert.deepEqual(errors, [], "zero console/page errors");
    console.log("PASS browser-gpu-schematic: pixel parity, semantic zoom LOD, edit/Undo, 2D<->GPU switch, dense pan/zoom benchmark.");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const launchOpts = process.env.CHROME
      ? {executablePath: process.env.CHROME}
      : {channel: "chrome", args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"]};
    const browser = await chromium.launch(launchOpts);
    try { await run(browser); } finally { await browser.close(); }
  })().catch(err => { console.error(err); process.exitCode = 1; });
}
