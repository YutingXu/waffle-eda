"use strict";
// Keys while objects are held, pressed for real: X and Y mirror a symbol that was picked up or is pressed, also before the
// pointer moves; Tab opens the properties of a held paste; and each state that the editor reports to the key map on the
// way is one of those that the key map checks for clashes (WaffleKeymap.contexts).
// Run: node tests/editor/browser-held-keys.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const G = 2.54;
const DEF = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: [{number: "1", name: "1", x: -2 * G, y: 0}, {number: "2", name: "2", x: 2 * G, y: 0}],
  shapes: [{kind: "path", points: [[-G, -1], [G, -1], [G, 1], [-G, 1]], closed: true}]},
  footprint: {pads: [{number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
const SETS = ["altium", "classic", "kicad", "vscode", "allegro", "rts"];

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [], seen = new Map();
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WaffleSchPlace", "WafflePastePlan", "WafflePCBEdit", "WaffleWireEdit", "WaffleLength", "WaffleKeymapPresets"]));
    const wait = () => page.waitForTimeout(60);
    // Notes the state the next key would meet, on the canvas and beside it.
    const note = async where => {
      for (const s of await page.evaluate(() => [WaffleNavHost.canvas(), document.body].map(target => JSON.stringify({...WaffleNavHost.keyState({target})})))) if (!seen.has(s)) seen.set(s, where);
    };
    const press = async (key, where) => { await note(where); await page.keyboard.press(key); await wait(); };
    const act = async action => { await page.evaluate(a => { WaffleNavHost.act(a); }, action); await wait(); };
    // The left edge of the body.
    const point = () => page.evaluate(G => {
      const h = WaffleNavHost, i = h.doc().items[0], r = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen([i.x - G, i.y]);
      return [r.left + s[0], r.top + s[1]];
    }, G);
    const open = async (kind, set) => {
      await page.evaluate(async ({kind, set, def, G}) => {
        const h = WaffleNavHost, p = Waffle.project("Held", [def]), doc = p.documents.find(d => d.kind === kind);
        WaffleKeymap.setPreset(set);
        doc.grid = G; doc.items = [{id: "a", kind: "part", def: "r", ref: "R1", value: "", link: "a", x: 8 * G, y: 8 * G, pinNets: {}, ...(kind === "pcb" && {layer: "Top", angle: 0})}];
        if (kind === "pcb") doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
        await h.openProject(p); await h.selectDocument(doc.id); h.zoomTo([0, 0, 24 * G, 16 * G], {margin: .02});
      }, {kind, set, def: DEF, G});
      for (let held = 0; held < 3;) { await page.evaluate(() => WaffleNavHost.select(["a"], "a")); await wait(); held = await page.evaluate(() => WaffleNavHost.selection().length) === 1 ? held + 1 : 0; }
      await page.evaluate(() => WaffleNavHost.canvas().focus());
    };
    for (const set of SETS) for (const [key, want] of [["x", [true, 0]], ["y", [true, 180]]]) for (const how of ["picked up", "pressed"]) {
      await open("schematic", set); const [x, y] = await point(), where = set + ", " + key + ", " + how;
      await page.mouse.move(x, y);
      if (how === "pressed") await page.mouse.down();
      else { await act("move-selection"); await note(where); await page.mouse.click(x, y); await wait(); } // the reference point
      assert.equal(await page.evaluate(() => WaffleNavHost.drag()?.kind), "move", where);
      await press(key, where); if (how === "pressed") await page.mouse.up(); else await page.mouse.click(x, y);
      await wait(); assert.deepEqual(await page.evaluate(() => { const {mirror, angle} = WaffleNavHost.doc().items[0]; return [!!mirror, angle || 0]; }), want, where); await note(where + ", dropped");
    }
    // The properties of what is held can be edited once it is placed: Tab says so and leaves the keyboard on the canvas.
    for (const set of ["classic", "kicad"]) for (const kind of ["schematic", "pcb"]) {
      await open(kind, set); const [x, y] = await point(), where = set + ", paste on a " + kind;
      await page.mouse.move(x, y); await act("copy"); await act("paste"); await press("Tab", where);
      assert.deepEqual(await page.evaluate(() => [WaffleNavHost.tool(), document.querySelector("#status").textContent, document.activeElement === WaffleNavHost.canvas()]),
        ["paste", "Place it first, then edit its properties.", true], where);
    }
    // Move Object on a sheet holds what it picked up. Tab stays on the canvas in a mode of a module's and while a box is dragged.
    const beside = async where => {
      await note(where); await page.keyboard.press("Tab"); await wait();
      assert.deepEqual(await page.evaluate(() => [document.activeElement === WaffleNavHost.canvas(), document.querySelector("#status").textContent]), [true, "This tool has no properties."], where + ": Tab"); await note(where + ", after Tab");
    };
    for (const set of [...SETS, "modern"]) for (const kind of ["schematic", "pcb"]) {
      const at = set + ", " + kind + ", ";
      await open(kind, set); let [x, y] = await point();
      await act("move-object"); await page.mouse.click(x, y); await wait(); await note(at + "Move Object"); await page.mouse.move(x + 40, y + 20, {steps: 3}); await note(at + "Move Object, moved"); await act("escape");
      for (const mode of kind === "pcb" ? ["lasso-select", "pin-swap"] : ["lasso-select"]) { await open(kind, set); await page.evaluate(m => WaffleLazy.need(WaffleLazy.forAction(m, WaffleNavHost.doc().kind)), mode); await act(mode); await beside(at + mode); await act("select"); }
      await open(kind, set); await page.mouse.move(x + 200, y + 150); await page.mouse.down(); await page.mouse.move(x + 260, y + 190, {steps: 4}); await beside(at + "a selection box"); await page.mouse.up(); await wait(); await note(at + "after a box");
      // At rest Tab goes on to the next control, as in every window.
      await page.keyboard.press("Tab"); await wait(); assert.equal(await page.evaluate(() => document.activeElement === WaffleNavHost.canvas()), false, at + "at rest: Tab");
    }
    // The states of the other tools, and those the key map knows: a tool without a fact of its own counts as Measure.
    for (const kind of ["schematic", "pcb"]) {
      await open(kind, "altium"); const [x, y] = await point(), tools = {schematic: ["route", "label", "pan", "measure", "junction"], pcb: ["route", "route-diffpair", "via", "pan", "measure", "length-tune", "move-object", "pcb-pad", "pcb-line", "pcb-fill", "lasso-select"]}[kind];
      for (const tool of tools) { await act(tool); await note(kind + ", " + tool); await page.mouse.click(x, y); await wait(); await note(kind + ", " + tool + ", clicked"); await act("escape"); await act("escape"); await act("select"); }
      await act("pan"); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 20, y); await note(kind + ", panning"); await page.mouse.up(); await act("select");
      await page.evaluate(() => WaffleNavHost.select(["a"], "a")); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 50, y + 30, {steps: 4}); await note(kind + ", dragging"); await page.mouse.up(); await note(kind + ", dropped");
      await page.mouse.click(x + 300, y + 200); await note(kind + ", nothing selected");
    }
    const strange = await page.evaluate(states => {
      const K = WaffleKeymap, tools = {}, word = ({__assume, documentId, tool, picked, modal, docView, docked, suggestion, suggestTab, ...rest}) => JSON.stringify([tool, !!suggestion, !!suggestTab, ...Object.entries(rest).sort()]);
      const known = new Set(K.contexts().map(s => { (tools[s.kind] ??= new Set()).add(s.tool); return word(s); }));
      return states.filter(([text]) => { const s = JSON.parse(text); return !known.has(word({...s, tool: tools[s.kind].has(s.tool) ? s.tool : s.tuning ? "length-tune" : "measure"})); });
    }, [...seen]);
    assert.deepEqual(strange, [], "states that the key map does not know");
    assert.ok(seen.size > 40, seen.size + " states");
    assert.deepEqual(errors, []);
    console.log("PASS X and Y mirror held symbols in " + SETS.length + " sets, Tab with a paste in hand, and " + seen.size + " states of the editor that the key map knows.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
