"use strict";
// Browser WebGL2 integration, pixel-parity & pan/zoom test for WaffleCanvasGPUSchematic
// (Option A — Pure Engineering Paper).
// Builds a schematic project with infinite & finite sheets, compile masks (30% fading),
// sheet symbols, hollow frames/blankets, notebook cards (LaTeX math, richText, note, image,
// pen & highlighter ink), and a PCB document. Verifies 2D vs GPU pixel parity (using resolved
// paper/workspace/grid colours so blank paper is never counted as ink), dark theme + dot grid,
// overview -> detail semantic zoom LOD, edit/Undo, Schematic <-> PCB switching, WaffleAgentSnip
// drag capture, real WEBGL_lose_context loss/restore, and deterministic zero-upload pan/zoom.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const standaloneChromium = require("../support/standalone-chromium.cjs");
const {projectZIP, openProjectZIP} = require("../support/browser-native-project.cjs");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/schematic-authoring/sch-curves.js");

const editor = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFUlEQVQYV2NkYGD4z4AHMP7//x8ABb0B/6e8m1sAAAAASUVORK5CYII=";
const REQUIRE_HW = process.argv.includes("--require-hardware");

function buildTestProject() {
  const A = Waffle, S = WaffleSchObjects;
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
  const curveSym = {
    id: "curve-sym", name: "CurveSym",
    symbol: {
      pins: [{number: "1", name: "P1", x: -5, y: 0}, {number: "2", name: "P2", x: 5, y: 0}],
      shapes: [
        // Unfilled zigzag with schPaint.fill (must stay unfilled!)
        {kind: "path", fill: false, closed: false, schPaint: {fill: "#ffffb0"}, points: [[-3, -2], [-1, 2], [1, -2], [3, 2]]},
        // Cubic bezier
        {kind: "path", bezier: {controlPoints: [[-3, -3], [-1, -5], [1, -1], [3, -3]]}, points: WaffleSchCurves.bezierPoints([[-3, -3], [-1, -5], [1, -1], [3, -3]], 8)},
        // Filled 360° ellipse
        {kind: "path", fill: true, ellipse: {a: [1.4, 0], b: [0, 0.9], sweep: 360}, points: Array.from({length: 13}, (_, k) => WaffleSchCurves.ellipsePoint({c: [0, 3], a: [1.4, 0], b: [0, 0.9], sweep: 360}, 30 * k))},
        // pathArc
        {kind: "path", arc: {kind: "arc", c: [0, 0], r: 2.2, start: 20, end: 160, ccw: true}, points: Array.from({length: 9}, (_, k) => Waffle.arcPoint({c: [0, 0], r: 2.2, start: 20, end: 160, ccw: true}, 20 + 17.5 * k))},
        // symbol arc
        {kind: "path", arc: {x: 0, y: 0, r: 1.6, start: 200, end: 340}, points: Array.from({length: 9}, (_, k) => [1.6 * Math.cos((200 + 17.5 * k) * Math.PI / 180), 1.6 * Math.sin((200 + 17.5 * k) * Math.PI / 180)])}
      ]
    },
    footprint: {pads: [], shapes: []}
  };
  const project = A.project("GPU Infinite Schematic Test", [opamp, res, curveSym]);
  const infDoc = {...A.sheet("schematic", "Analogue"), id: "inf-sheet", hopOvers: true, sheet: {infinite: true}};
  const finDoc = {...A.sheet("schematic", "Finite Sheet"), id: "fin-sheet", sheet: {size: "Altium A4", orientation: "landscape"}};
  const pcbDoc = {...A.sheet("pcb", "Board"), id: "pcb-board", outline: [[0, 0], [40, 0], [40, 30], [0, 30]], items: [
    {id: "t1", kind: "track", layer: "Top", width: 0.4, points: [[5, 5], [35, 25]]}
  ]};
  project.documents = [infDoc, finDoc, pcbDoc];

  infDoc.items.push(
    {...S.make("frame", [-12, -16], {w: 72, h: 42, text: "Analogue Front-End"}), id: "fr-1"},
    {id: "u1", kind: "part", def: "opamp", ref: "U1", value: "OPA2134", x: 20, y: 4, angle: 0},
    {id: "u1-mir", kind: "part", def: "opamp", ref: "U2", value: "MIR", x: 48, y: -6, angle: 0, mirror: true},
    {id: "u1-mrot", kind: "part", def: "curve-sym", ref: "U3", value: "CURVE", x: 20, y: -10, angle: 90, mirror: true},
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 4, y: 1.46, angle: 0},
    {id: "w1", kind: "wire", points: [[9.08, 1.46], [14, 1.46]]},
    {id: "w2", kind: "wire", points: [[26, 4], [44, 4]]},
    {id: "w-hop-v", kind: "wire", points: [[30, -2], [30, 12]]},
    {id: "w3", kind: "wire", points: [[34, 4], [34, 16]]},
    {id: "j1", kind: "junction", x: 34, y: 4},
    {id: "nl1", kind: "netlabel", x: 36, y: 4, text: "VOUT"},
    {...S.make("power", [34, 16], {text: "GND", style: "gnd", direction: 3}), id: "pw1"},
    {...S.make("port", [44, 4], {text: "ADC_IN", io: "output"}), id: "pt1"},
    {id: "bus1", kind: "bus", points: [[-6, 18], [24, 18]]},
    {id: "be1", kind: "busentry", x: 10, y: 18, angle: 0, size: 2.54},
    {id: "ne1", kind: "noerc", x: 14, y: 6.54},
    {id: "g1", kind: "graphic", points: [[-8, -10], [-2, -10], [-2, -4], [-8, -4], [-8, -10]], closed: true, fill: true},
    {id: "g-bot", kind: "graphic", layer: "Bottom", points: [[-10, 8], [-4, 8], [-4, 14], [-10, 14], [-10, 8]], closed: true, fill: true},
    // Enabled compile mask enclosing R2, wire, junction (stays opaque!), and netlabel (fades to 30%!)
    {...S.make("compilemask", [-12, 32], {w: 44, h: 24, enabled: true}), id: "cm-on"},
    {id: "r2", kind: "part", def: "res", ref: "R2", value: "2k2", x: 4, y: 42, angle: 0},
    {id: "w-cm", kind: "wire", points: [[9.08, 42], [26, 42]]},
    {id: "j-cm", kind: "junction", x: 18, y: 42},
    {id: "nl-cm", kind: "netlabel", x: 14, y: 42, text: "MASKED"},
    // Sheet symbol card
    {...S.make("sheetsymbol", [38, 32], {w: 22, h: 16, name: "PSU", file: "psu.wsch"}), id: "ss-1"},
    // Notebook cards: LaTeX math, richText, plain note, inline image, pen & highlighter ink
    {id: "math1", kind: "textframe", x: 68, y: -14, w: 34, h: 14, text: "V_{out} = -\\frac{R_f}{R_i} V_{in}", math: true, size: 2.6},
    {id: "rich1", kind: "textframe", x: 68, y: 4, w: 36, h: 18, text: "Gain stage note", richText: {
      font: "sans", blocks: [
        {style: "h2", runs: [{type: "text", text: "Filter Notes"}]},
        {style: "paragraph", runs: [{type: "text", text: "Cutoff f_c = 15.9 kHz, unity gain stable."}]}
      ]
    }},
    {id: "note1", kind: "textframe", x: 68, y: 26, w: 30, h: 12, text: "Check phase margin", note: true},
    {id: "img1", kind: "image", x: 110, y: -14, w: 18, h: 18, src: TINY_PNG},
    {id: "pen1", kind: "textframe", x: 110, y: 10, w: 20, h: 6, text: "", ink: {brush: "pen", width: 0.45, colour: "ink", p: 170, at: [0, 0], path: [6, 4, 180, 8, -3, 175, 6, 5, 160]}},
    {id: "hi1", kind: "textframe", x: 110, y: 20, w: 14, h: 4, text: "", ink: {brush: "highlighter", gesture: "g-hi-1", width: 2.2, colour: "amber", p: 128, at: [0, 2], path: [14, 0, 128]}},
    {id: "hi2", kind: "textframe", x: 120, y: 20, w: 12, h: 4, text: "", ink: {brush: "highlighter", gesture: "g-hi-1", width: 2.2, colour: "amber", p: 128, at: [0, 2], path: [12, 0, 128]}}
  );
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

    // Preload schematic GPU renderer & notebook painters, and check WebGL2 availability
    const webgl = await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePrefs", "WaffleCanvasGPUPref", "WaffleCanvasGPUSchematic", "WaffleMath", "WaffleRichText", "WaffleMarkup", "WaffleSchNoteInk", "WaffleAgentSnip"]);
      await WaffleRichText.ready();
      const d = WaffleCanvasGPUPref.decision(true);
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2");
      const ok = !!gl;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return {ok, use: d.use, software: d.software, device: d.device, reason: d.reason};
    });
    if (!webgl.ok || (REQUIRE_HW && (!webgl.use || webgl.software))) {
      if (REQUIRE_HW) throw Error("Hardware WebGL2 required but unavailable (" + (webgl.device || webgl.reason || "no WebGL2") + ")");
      console.log("SKIP browser-gpu-schematic: WebGL2 unavailable in this Chromium environment");
      return;
    }

    // 1. Pixel-parity check (2D vs GPU): infinite sheet (incl. compile mask & sheet symbol), finite sheet, and dark dot-grid mode
    const parity = await page.evaluate(async () => {
      const H = WaffleNavHost, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic, SCH = WaffleSchAppearance;
      const parseHex = hex => {
        const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
        if (!m) return [255, 252, 248];
        const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      };
      const waitImg = () => new Promise(r => {
        const img = new Image();
        img.onload = img.onerror = () => r();
        const item = H.doc().items.find(i => i.kind === "image" && i.src);
        if (!item) r(); else img.src = item.src;
      });
      const compareDoc = async (docId, cam) => {
        H.selectDocument(docId);
        const tSel = performance.now();
        while (H.currentId() !== docId && performance.now() - tSel < 4000) await new Promise(r => setTimeout(r, 15));
        if (H.currentId() !== docId) throw Error("Timed out selecting " + docId);
        const doc = H.doc(), defs = H.defs();
        await waitImg();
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
        const comp = view.composite();
        if (!comp) throw Error("view.composite() returned null for " + docId);
        const dgpu = comp.getContext("2d").getImageData(0, 0, w, h).data;
        const bgCols = [parseHex(SCH.paper), parseHex(SCH.workspace), parseHex(SCH.grid)];
        const isBg = (r, g, b) => bgCols.some(([br, bg, bb]) => Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb) <= 24);
        let sumDiff = 0, major = 0, total = w * h, inkPx = 0, inkMajor = 0;
        for (let k = 0; k < d2d.length; k += 4) {
          const r = d2d[k], g = d2d[k + 1], b = d2d[k + 2];
          const dr = Math.abs(r - dgpu[k]), dg = Math.abs(g - dgpu[k + 1]), db = Math.abs(b - dgpu[k + 2]);
          const md = Math.max(dr, dg, db);
          sumDiff += (dr + dg + db) / 3;
          if (md > 32) major++;
          if (!isBg(r, g, b) || !isBg(dgpu[k], dgpu[k + 1], dgpu[k + 2])) {
            inkPx++;
            if (md > 48) inkMajor++;
          }
        }
        comp.width = comp.height = 1;
        return {
          docId, w, h, meanAbsDiff: Number((sumDiff / total).toFixed(3)),
          majorPct: Number((major / total * 100).toFixed(3)),
          inkPx, inkMismatchPct: inkPx ? Number((inkMajor / inkPx * 100).toFixed(3)) : 0,
          status: GPU.status(I)
        };
      };
      const inf = await compareDoc("inf-sheet", {cx: 48, cy: 14, scale: 5.0, referenceScale: 4});
      const cm = await compareDoc("inf-sheet", {cx: 12, cy: 42, scale: 7.5, referenceScale: 4});
      const fin = await compareDoc("fin-sheet", {cx: 50, cy: 30, scale: 4.5, referenceScale: 4});
      // Dark paper + dot grid parity (explicitly switch schematic sheet paper to dark #1e222a via SCH.setTheme!)
      const infDoc = H.project().documents.find(d => d.id === "inf-sheet");
      const prevGridStyle = infDoc.visibleGridStyle, prevTheme = WaffleTheme.get();
      const prevPalette = {workspace: SCH.workspace, paper: SCH.paper, grid: SCH.grid};
      let darkDots, darkPaperHex = "";
      try {
        infDoc.visibleGridStyle = "dots";
        WaffleTheme.setPreset("dark");
        SCH.setTheme({workspace: "#111318", paper: "#1e222a", grid: "#334155"});
        darkPaperHex = String(SCH.paper || "").toLowerCase();
        darkDots = await compareDoc("inf-sheet", {cx: 48, cy: 14, scale: 5.0, referenceScale: 4});
      } finally {
        SCH.setTheme(prevPalette);
        WaffleTheme.set(prevTheme);
        infDoc.visibleGridStyle = prevGridStyle;
      }
      return {inf, cm, fin, darkDots, darkPaperHex};
    });
    console.log("PIXEL PARITY:", JSON.stringify(parity));
    assert.equal(parity.darkPaperHex, "#1e222a", "dark-paper test genuinely switches SCH.paper to dark #1e222a");
    for (const label of ["inf", "cm", "fin", "darkDots"]) {
      const r = parity[label];
      assert.equal(r.status.renderer, "gpu", label + " rendered on GPU");
      assert.ok(r.meanAbsDiff < 2.5, `${label} meanAbsDiff=${r.meanAbsDiff} should be < 2.5`);
      assert.ok(r.majorPct < 2.0, `${label} majorPct=${r.majorPct}% should be < 2.0%`);
      assert.ok(r.inkPx > 1500 && r.inkMismatchPct < 8.0, `${label} ink-only mismatch=${r.inkMismatchPct}% over ${r.inkPx} true ink px`);
    }

    // 2. Semantic Zoom LOD + Edit/Undo + Schematic <-> PCB switch + queuePrepare warmup + WaffleAgentSnip + real WEBGL_lose_context
    const workflow = await page.evaluate(async () => {
      const H = WaffleNavHost, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic;
      const waitFor = async (pred, msg, ms = 8000) => {
        const t = performance.now();
        while (!pred()) {
          if (performance.now() - t > ms) throw Error("Timeout: " + msg);
          await new Promise(r => setTimeout(r, 20));
        }
      };
      const selectDoc = async id => {
        H.selectDocument(id);
        await waitFor(() => H.currentId() === id, "selectDocument(" + id + ")");
      };
      await selectDoc("inf-sheet");
      const doc = H.doc(), defs = H.defs();
      WafflePrefs.set("display.renderer", "gpu"); GPU.enable(true);

      // Overview zoom (18%) -> Pin detail zoom (150%)
      view.restoreCamera({cx: 40, cy: 14, scale: 0.68, referenceScale: 4});
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const countTopInk = () => {
        const d = I.canvas.getContext("2d").getImageData(0, 0, I.canvas.width, I.canvas.height).data;
        let n = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 20) n++;
        return n;
      };
      const overviewHasTopInk = countTopInk();
      view.restoreCamera({cx: 20, cy: 4, scale: 5.67, referenceScale: 4});
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const detailTopInk = countTopInk();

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
        const c = view.composite(), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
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

      // Switch Schematic -> PCB -> Schematic: schematic WebGL canvas hides & position="relative" stays intact!
      await WaffleLazy.need("WaffleCanvasGPU");
      WaffleCanvasGPU.enable(true);
      await selectDoc("pcb-board");
      view.render(H.doc(), H.defs(), {reuseBase: true, noReuse: true});
      const schEl = document.querySelector("canvas.atrium-gpu-schematic");
      const schHiddenOnPcb = !schEl || schEl.style.display === "none";
      const pcbEl = [...document.querySelectorAll("canvas.atrium-gpu-board")].find(c => !c.classList.contains("atrium-gpu-schematic"));
      const pcbShownOnPcb = !!pcbEl && pcbEl.style.display !== "none";
      const pcbCanvasRel = I.canvas.style.position === "relative";
      await selectDoc("inf-sheet");
      view.render(H.doc(), H.defs(), {reuseBase: true, noReuse: true});
      const schShownBack = !!schEl && schEl.style.display !== "none";

      // Switch 2D <-> GPU and verify queuePrepare idle warmup
      WafflePrefs.set("display.renderer", "2d"); GPU.enable(null);
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const hasAfter2D = GPU.hasView(I);
      WafflePrefs.set("display.renderer", "gpu");
      view.render(doc, defs, {reuseBase: true});
      await waitFor(() => GPU.hasView(I), "queuePrepare idle warmup", 8000);
      const warmedUp = GPU.hasView(I);
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const hasAfterGPU = GPU.hasView(I) && GPU.status(I).renderer === "gpu";

      // Real WEBGL_lose_context loss + restore recovery + pixel parity check against pre-loss frame
      const preLossHash = snap();
      const oldCanvas = document.querySelector("canvas.atrium-gpu-schematic");
      const loseExt = oldCanvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context");
      let contextRestored = false, postRestoreMatches = false;
      if (loseExt) {
        loseExt.loseContext();
        await waitFor(() => GPU.status(I).renderer === "2d", "context loss observed", 3000);
        loseExt.restoreContext();
        await waitFor(() => {
          view.render(doc, defs, {reuseBase: true, noReuse: true});
          return GPU.status(I).renderer === "gpu";
        }, "context restore recovered", 4000);
        const newCanvas = document.querySelector("canvas.atrium-gpu-schematic");
        contextRestored = !!newCanvas && newCanvas !== oldCanvas && GPU.stats(I).restored >= 1;
        postRestoreMatches = snap() === preLossHash;
      }

      // Real WaffleAgentSnip drag capture over the live GPU schematic canvas
      view.restoreCamera({cx: 20, cy: 4, scale: 5.5, referenceScale: 4});
      view.render(doc, defs, {reuseBase: true, noReuse: true});
      const snipResult = await new Promise(resolve => {
        let timer = 0;
        const done = val => { if (timer) { clearTimeout(timer); timer = 0; } resolve(val); };
        const stop = WaffleAgentSnip.start(H, {onCapture: done, onCancel: () => done(null)});
        const shield = document.querySelector(".agent-snip-shield");
        const r = I.canvas.getBoundingClientRect();
        const x1 = r.left + r.width * 0.25, y1 = r.top + r.height * 0.25;
        const x2 = r.left + r.width * 0.75, y2 = r.top + r.height * 0.75;
        shield.dispatchEvent(new PointerEvent("pointerdown", {bubbles: true, clientX: x1, clientY: y1, button: 0, pointerId: 1, pointerType: "mouse"}));
        window.dispatchEvent(new PointerEvent("pointermove", {bubbles: true, clientX: x2, clientY: y2, buttons: 1, pointerId: 1, pointerType: "mouse"}));
        window.dispatchEvent(new PointerEvent("pointerup", {bubbles: true, clientX: x2, clientY: y2, button: 0, pointerId: 1, pointerType: "mouse"}));
        timer = setTimeout(() => { stop?.(); done(null); }, 1500);
      });
      const snipNonUniform = await new Promise(resolve => {
        if (!snipResult?.thumb) { resolve(false); return; }
        const img = new Image();
        img.onload = () => {
          const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
          const g = c.getContext("2d"); g.drawImage(img, 0, 0);
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let diff = 0;
          for (let k = 0; k < d.length; k += 4) if (Math.abs(d[k] - d[0]) + Math.abs(d[k + 1] - d[1]) + Math.abs(d[k + 2] - d[2]) > 20) diff++;
          resolve(diff > 20);
        };
        img.onerror = () => resolve(false);
        img.src = snipResult.thumb;
      });
      return {overviewHasTopInk, detailTopInk, panUpload, beforeEdit, afterEdit, afterUndo, schHiddenOnPcb, pcbShownOnPcb, pcbCanvasRel, schShownBack, hasAfter2D, warmedUp, hasAfterGPU, contextRestored, postRestoreMatches, snipParts: snipResult?.parts || [], snipNonUniform};
    });
    console.log("WORKFLOW:", JSON.stringify(workflow));
    assert.ok(workflow.overviewHasTopInk > 100, "overview zoom renders Option A cluster header on top 2D canvas");
    assert.equal(workflow.detailTopInk, 0, "pin detail zoom leaves top 2D canvas completely clean (netlabel anchors on GPU level 4!)");
    assert.equal(workflow.panUpload, 0, "0 GPU vector uploads during pan gesture");
    assert.notEqual(workflow.afterEdit, workflow.beforeEdit, "edit visibly updates GPU schematic frame");
    assert.equal(workflow.afterUndo, workflow.beforeEdit, "Undo restores exact pre-edit GPU schematic frame");
    assert.equal(workflow.schHiddenOnPcb, true, "switching Schematic -> PCB hides schematic WebGL canvas");
    assert.equal(workflow.pcbShownOnPcb, true, "PCB WebGL canvas is shown after switching from Schematic");
    assert.equal(workflow.pcbCanvasRel, true, "I.canvas.style.position stays 'relative' on Schematic -> PCB switch");
    assert.equal(workflow.schShownBack, true, "switching PCB -> Schematic restores schematic WebGL canvas");
    assert.equal(workflow.hasAfter2D, false, "switching Renderer to 2D destroys schematic WebGL2 view");
    assert.equal(workflow.warmedUp, true, "queuePrepare idle warmup initializes GPU view");
    assert.equal(workflow.hasAfterGPU, true, "switching Renderer back to GPU activates schematic WebGL2 view");
    assert.equal(workflow.contextRestored, true, "real WEBGL_lose_context loss + restore recovers on fresh canvas");
    assert.equal(workflow.postRestoreMatches, true, "post-restore composited pixels match pre-loss frame");
    assert.ok(workflow.snipParts.includes("U1"), "WaffleAgentSnip captures schematic parts under drag box");
    assert.equal(workflow.snipNonUniform, true, "WaffleAgentSnip thumbnail composites real WebGL2 schematic pixels");

    // 3. Dense Infinite Schematic Pan/Zoom Benchmark (deterministic GPU upload counters + logged p50/p95)
    const bench = await page.evaluate(async () => {
      const H = WaffleNavHost, A = Waffle, view = H.view(), I = view.internals(), GPU = WaffleCanvasGPUSchematic;
      const P = A.project("Dense Infinite Bench", H.project().library);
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
        // Warmup at steady-state camera until all 24 cards are cached (respecting SETTLE_BUDGET_MS) and 0 uploads remain.
        view.restoreCamera({cx: 280, cy: 110, scale: 1.6, referenceScale: 2.2});
        view.render(doc, defs, {reuseBase: true, noReuse: true});
        view.restoreCamera({cx: 280, cy: 110, scale: 2.2, referenceScale: 2.2});
        view.render(doc, defs, {reuseBase: true, noReuse: true});
        if (useGpu) {
          for (let tries = 0; tries < 30; tries++) {
            const up0 = GPU.stats(I).texUploads;
            view.render(doc, defs, {reuseBase: true, noReuse: true});
            const s = GPU.stats(I);
            if (s.texCount >= 24 && s.texUploads === up0) break;
          }
          GPU.finish(I); GPU.stats(I, true);
        }
        const times = [];
        let maxFrameUpload = 0;
        const glDevice = (() => {
          const c = document.querySelector("canvas.atrium-gpu-schematic"), g = c?.getContext?.("webgl2");
          if (!g) return "";
          const e = g.getExtension("WEBGL_debug_renderer_info");
          return String(g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER) || "");
        })();
        for (let step = 0; step < 60; step++) {
          const s = 2.0 + 0.6 * Math.sin(step / 9);
          const x = 280 + 35 * Math.cos(step / 7);
          const y = 110 + 22 * Math.sin(step / 6);
          view.restoreCamera({cx: x, cy: y, scale: s, referenceScale: 2.2});
          view.moving();
          const t0 = performance.now();
          view.render(doc, defs, {reuseBase: true, noReuse: true});
          times.push(performance.now() - t0);
          if (useGpu) maxFrameUpload = Math.max(maxFrameUpload, GPU.stats(I).frameUpload);
        }
        view.settle();
        const st = useGpu ? GPU.stats(I) : null;
        return {times, items: doc.items.length, gpuStats: st, maxFrameUpload, glDevice};
      };
      const r2d = await measure(false);
      const rgpu = await measure(true);
      return {items: r2d.items, t2d: r2d.times, tgpu: rgpu.times, gpuStats: rgpu.gpuStats, maxFrameUpload: rgpu.maxFrameUpload, glDevice: rgpu.glDevice};
    });
    const p2d = percentiles(bench.t2d), pgpu = percentiles(bench.tgpu);
    console.log(`BENCHMARK (${bench.items} items, 60 pan+zoom frames, WebGL=${bench.glDevice || "unknown"}):`);
    console.log("  2D :", JSON.stringify(p2d));
    console.log("  GPU:", JSON.stringify(pgpu), "gpuStats:", JSON.stringify({
      builds: bench.gpuStats.builds, frames: bench.gpuStats.frames, gestureFrames: bench.gpuStats.gestureFrames,
      maxFrameUpload: bench.maxFrameUpload, texUploads: bench.gpuStats.texUploads, texCount: bench.gpuStats.texCount,
      texMB: Number((bench.gpuStats.texBytes / 1048576).toFixed(2)),
      vpMB: Number((bench.gpuStats.vpBytes / 1048576).toFixed(2)),
      gpuMB: Number((bench.gpuStats.gpuBytes / 1048576).toFixed(2))
    }));
    assert.equal(bench.gpuStats.builds, 1, "exactly 1 scene build for the dense infinite sheet");
    assert.equal(bench.maxFrameUpload, 0, "0 vector GPU bytes uploaded across all 60 pan+zoom gesture frames");
    assert.equal(bench.gpuStats.texUploads, 0, "0 card/vp texture uploads during steady-state pan+zoom gesture");
    assert.ok(bench.gpuStats.frames >= 60 && bench.gpuStats.gestureFrames >= 60, "benchmark exercised 60 GPU gesture frames");
    assert.deepEqual(errors, [], "zero console/page errors");
    console.log("PASS browser-gpu-schematic: pixel parity (infinite, compile-mask, finite, dark-dots), semantic zoom LOD, edit/Undo, Schematic<->PCB, context loss/restore, Agent Snip, zero-upload pan/zoom.");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  const args = ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist", "--disable-accelerated-2d-canvas"];
  standaloneChromium(
    process.env.CHROME ? {executablePath: process.env.CHROME, args} : {channel: "chrome", args},
    run,
    err => { console.error(err); process.exitCode = 1; }
  );
}
