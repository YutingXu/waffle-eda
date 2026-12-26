"use strict";
// Tools take commands, not keys (editor.js liveTools commands), pressed for real in every key set and in one with its own
// odd keys: board drawing turns, bends, takes back, finishes and names the keys it has there; Lasso and Annotate leave
// the selection alone; a held key and Caps Lock change nothing; the footprint and symbol editors go by the key set, then
// by their own letters; a presentation moves the view and edits nothing. And the key for Pan: held with a drag it pans in every
// tool and turns nothing, tapped it turns once, and it is over when the window or the page goes.
// Run: node tests/editor/browser-tool-commands.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the checks whose name contains it.
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const PADS = [["1", -1], ["2", 1]].map(([number, x]) => ({number, name: number, x, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}));
const DEF = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: PADS.map((p, k) => ({number: p.number, name: p.number, x: k * 10.16 - 5.08, y: 0})), shapes: [{kind: "path", points: [[-2.54, 0], [2.54, 0]]}]}, footprint: {pads: PADS, shapes: []}};
// Per set: rotate one way and the other, corner direction, corner mode, step back, and Pan. "own" is Altium's with odd keys.
const SPACE = {ccw: ["Space"], cw: ["Shift+Space"], bend: ["Space"], mode: ["Shift+Space"], back: ["Backspace", "Delete"], pan: "Space"};
const SETS = {altium: SPACE, vscode: SPACE, rts: SPACE, classic: {...SPACE, cw: ["Shift+Space", "r"]}, allegro: {...SPACE, ccw: ["Space", "Control+r"]},
  kicad: {...SPACE, ccw: ["Space", "r"], cw: ["Shift+Space", "Shift+R"], bend: ["Space", "/"], mode: ["Shift+Space", "ControlOrMeta+/"]},
  modern: {ccw: ["ControlOrMeta+r", "r"], cw: ["ControlOrMeta+Shift+R", "Shift+R"], bend: ["Shift+Space"], mode: ["m"], back: ["Backspace", "Delete"], pan: "Space"},
  own: {ccw: ["F9"], cw: ["Shift+F9"], bend: ["k"], mode: ["Shift+K"], back: ["y"], pan: "F8"}};
const OWN = {"rotate-ccw": "F9", "rotate-cw": "Shift+F9", "route-bend": "K", "route-mode": "Shift+K", "route-back": "Y", delete: "Y", "pan-hold": "F8", undo: "F7", redo: "Shift+F7", save: "F6", "select-all": "Q", fit: "F4", "zoom-in": "F3", "grid-next": "J"};
// "own" is a file from 0.8.7, with the contexts that its keys had there (and Pan everywhere).
const WHEN = {"route-bend": "routing", "route-mode": "routing", "route-back": "routing", delete: "!placing && selection", "pan-hold": ""};
// Per set, in a library editor: what turns the selection at rest and in the hand, fits and steps the grid. ("own" binds each to its odd key alone.)
const LIB = {altium: {}, vscode: {}, rts: {}, classic: {cw: ["Shift+Space", "r"]}, allegro: {ccw: ["Space", "Control+r"], fit: "F2"},
  kicad: {ccw: ["Space", "r"], cw: ["Shift+Space", "Shift+R"], fit: "Home", grid: "n"}, modern: {ccw: ["ControlOrMeta+r"], cw: ["ControlOrMeta+Shift+R"], hand: "r", fit: "ControlOrMeta+0", mirror: "Shift+H"},
  own: {ccw: ["F9"], cw: ["Shift+F9"], fit: "F4", grid: "j", undo: "F7", all: "q", del: "y", zoom: "F3", save: "F6", pan: "F8"}};

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failures = [], errors = [];
  let checks = 0;
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
    page.on("pageerror", e => errors.push(e.stack)); page.setDefaultTimeout(8000);
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WafflePCBDrawUI", "WafflePCBEdit", "WaffleSchPlace", "WaffleLasso", "WaffleReviewAnnotate", "WaffleKeymapPresets"]));
    const wait = (ms = 50) => page.waitForTimeout(ms), run = (f, a) => page.evaluate(f, a);
    const at = p => run(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [r.left + s[0], r.top + s[1]]; }, p);
    const move = async p => page.mouse.move(...await at(p)), click = async p => { await page.mouse.click(...await at(p)); await wait(); };
    const key = async k => { await page.keyboard.press(k); await wait(); };
    // Presses a key for as long as it takes, `times` as a held key repeats.
    const hold = async (k, times, held = () => {}) => {
      const list = k.split("+"), last = list.pop(); for (const m of list) await page.keyboard.down(m);
      for (let n = 0; n < times; n++) { await page.keyboard.down(last); if (!n) { await wait(); await held(); } }
      await page.keyboard.up(last); for (const m of list) await page.keyboard.up(m); await wait();
    };
    const drag = async (from, to) => { const a = await at(from), b = await at(to); await page.mouse.move(...a); await page.mouse.down(); await page.mouse.move(...b, {steps: 4}); await page.mouse.up(); await wait(); };
    const act = async a => { await run(a => { WaffleNavHost.act(a); }, a); await wait(80); };
    const status = () => run(() => document.querySelector("#status").textContent);
    const keys = set => run(([set, OWN, WHEN]) => { const K = WaffleKeymap; K.resetAll(); K.setPreset(set === "own" ? "altium" : set); if (set === "own") K.importJSON({format: "atrium-keys", version: 1, preset: "altium", bindings: Object.fromEntries(Object.entries(OWN).map(([id, key]) => [id, [{key, when: WHEN[id] ?? K.bindingsFor(id)[0].when}]]))}); }, [set, OWN, WHEN]);
    const setup = async (kind = "pcb", ids = [], items = []) => {
      await run(async ({kind, def, items}) => {
        const h = WaffleNavHost; for (let n = 0; n < 4; n++) h.executeKey("escape");
        const p = Waffle.project("Tools", [def]), d = p.documents.find(d => d.kind === kind);
        d.grid = 1; d.items = [{id: "a", kind: "part", def: "r", ref: "R1", value: "", link: "a", x: 20, y: 20, angle: 0, pinNets: {}, ...(kind === "pcb" && {layer: "Top"})}, ...items];
        if (kind === "pcb") d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
        await h.replaceProject(p, {force: true, copy: true}); h.selectDocument(d.id); h.setTool("select"); h.view().restoreCamera({...h.view().camera(), cx: 30, cy: 20, scale: 14}); h.canvas().focus();
      }, {kind, def: DEF, items});
      for (let held = 0; held < 2;) { held = await run(ids => { const h = WaffleNavHost; if (String(h.selection()) === String(ids)) return true; h.select(ids, ids[0] || null); return false; }, ids) ? held + 1 : 0; await wait(20); }
    };
    const shape = () => run(() => { const s = WafflePCBDrawUI.session; return s && {n: s.pts.length, angle: s.angle, knee: !!s.knee, cw: !!s.cw, corner: WafflePCBDrawUI.prefs.corner}; });
    const design = () => run(() => { const h = WaffleNavHost, i = h.doc().items[0]; return [h.doc().items.length, i?.angle || 0, h.selection().length]; });
    const camera = () => run(() => { const c = WaffleNavHost.view().camera(); return [c.cx, c.cy].map(n => n.toFixed(3)).join(); });
    // The held key with a drag: what moved, the view or the design.
    const pans = async (k, where) => {
      const was = await camera(), before = await design();
      await page.keyboard.down(k); await wait(); await page.keyboard.down(k); await drag([40, 30], [46, 34]); assert.deepEqual(await design(), before, where + ": nothing turned or was selected"); await page.keyboard.up(k); await wait();
      assert.notEqual(await camera(), was, where + ": the view moved"); assert.deepEqual(await design(), before, where + ": nothing after the drag either");
    };
    const check = async (name, f) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; checks++; try { await f(); } catch (e) { failures.push(name + ": " + e.message); for (const k of ["Space", "F8", "Shift", "Meta", "Control"]) await page.keyboard.up(k); await page.mouse.up(); } };

    for (const [set, K] of Object.entries(SETS)) {
      await keys(set);
      await check(set + ", pad", async () => {
        await setup(); await move([30, 10]); await act("pcb-pad");
        const first = K.ccw[0], shown = await run(() => WaffleKeymap.display(WaffleKeymap.hintKey("rotate-ccw", "pcb", {tool: "pcb-draw", count: 0})));
        assert.ok((await status()).includes(shown + " rotates"), "the prompt names the key: " + await status());
        for (const [list, by] of [[K.ccw, -90], [K.cw, 90]]) for (const k of list) { const was = (await shape()).angle; await key(k); assert.equal((await shape()).angle, (was + by + 360) % 360, k); }
        const was = (await shape()).angle; await hold(first, 3); assert.equal((await shape()).angle, (was + 270) % 360, first + ", held, turns once");
        await hold("Enter", 4);
        assert.equal((await design())[0], 2, "Enter, held, places one pad");
      });
      await check(set + ", line", async () => {
        await setup(); await run(() => { WafflePCBDrawUI.prefs.corner = "45"; }); await act("pcb-line"); await click([30, 10]); await move([36, 13]);
        for (const k of K.bend) { const {knee} = await shape(); await key(k); assert.equal((await shape()).knee, !knee, k); }
        for (const k of K.mode) { const {corner} = await shape(); await key(k); assert.notEqual((await shape()).corner, corner, k); }
        for (const k of K.back) { if (!(await shape()).n) await click([30, 10]); await key(k); assert.equal((await shape()).n, 0, k); }
        assert.equal((await design())[0], 1);
        await click([30, 10]); await click([36, 10]); await key("Enter"); assert.equal((await design())[0], 2, "Enter finishes the line");
      });
      await check(set + ", fill and arc", async () => {
        await setup(); await act("pcb-fill"); await pans(K.pan, "Place fill"); assert.equal((await shape()).n, 0);
        await click([30, 10]); await key(K.back[0]); assert.equal((await shape()).n, 0, "the corner is taken back"); await act("pcb-arc-center"); await key(K.ccw[0]); assert.equal((await shape()).cw, true);
      });
      await check(set + ", corner of a polygon", async () => {
        const points = [[30, 5], [40, 5], [42, 12], [40, 15], [30, 15]];
        await setup("pcb", ["g"], [{id: "g", kind: "polygon", layer: "Top", net: "", closed: true, clearance: .2, points}]);
        await move([41, 11]); await move([42, 12]); await wait(); await key(K.back.at(-1)); assert.deepEqual(await run(() => WaffleNavHost.doc().items[1]?.points.length), 4);
      });
      await check(set + ", Lasso", async () => {
        await setup("pcb", ["a"]); await act("lasso-select"); await click([30, 10]); await click([36, 10]); for (const k of [K.back[0], K.back.at(-1)]) await key(k);
        await key(K.back[0]); assert.deepEqual(await design(), [1, 0, 1], "the selection stays, also with no point left"); assert.ok(await run(() => WaffleLasso.active()));
        await pans(K.pan, "Lasso"); assert.ok(await run(() => WaffleLasso.active()), "Lasso goes on");
      });
      await check(set + ", Annotate", async () => {
        await setup("pcb", ["a"]); await act("comment-mode"); await wait(200); await run(() => WaffleNavHost.canvas().focus()); await key(K.back[0]); assert.equal((await design())[0], 1, "nothing is deleted");
        await pans(K.pan, "Annotate"); assert.ok(await run(() => WaffleReviewAnnotate.isOn()));
      });
      for (const kind of ["pcb", "schematic"]) await check(set + ", " + kind + ", selected", async () => {
        await setup(kind, ["a"]); await pans(K.pan, "a selected part");
        for (const k of K.ccw.filter(k => k !== "r" || set !== "modern")) {
          await run(() => WaffleNavHost.canvas().focus()); const was = (await design())[1], both = k === K.pan;
          await hold(k, 3, async () => assert.equal((await design())[1], both ? was : (was + 270) % 360, k + ", down")); assert.equal((await design())[1], (was + 270) % 360, k + ", up");
        }
      });
    }
    for (const set of ["altium", "own"]) await check(set + ", panel tab and sheet line", async () => {
      await keys(set); const {back: [back], pan} = SETS[set];
      for (const kind of ["panel", "drawing"]) {
        await setup();
        await run(async kind => {
          await WaffleLazy.need(["WafflePanel", "WafflePanelUI", "WaffleDrawing", "WaffleDrawingUI"]);
          const h = WaffleNavHost, p = structuredClone(h.project()), board = p.documents.find(d => d.kind === "pcb").id, d = kind === "panel" ? WafflePanel.create(p, {board, cols: 2}) : WaffleDrawing.create(p, {preset: "empty", name: "Sheet"});
          p.documents.push(d); await h.replaceProject(p, {force: true, copy: true}); h.selectDocument(d.id); h.canvas().focus();
        }, kind);
        await wait(300); await act("fit"); await wait(300);
        if (kind === "panel") {
          const tabs = () => run(() => JSON.stringify(WaffleNavHost.doc().panel.tabs)), before = await tabs();
          await click(await run(() => { const h = WaffleNavHost, t = WafflePanel.layout(h.project(), h.doc()).tabs[0].rect; return [(t[0] + t[2]) / 2, (t[1] + t[3]) / 2]; })); assert.equal(await tabs(), before); await key(back); assert.notEqual(await tabs(), before, "the picked tab goes");
        } else {
          const [ox, oy] = await run(() => WaffleDrawing.sheetOrigins(WaffleNavHost.doc().drawing)[0]), P = [[30, 230], [80, 230], [80, 260]].map(([x, y]) => [ox + x, oy + y]), lines = () => run(() => (WaffleNavHost.doc().drawing.lines || []).map(l => l.points.length));
          await act("drawing-line"); await wait(150); for (const q of P) await click(q); const was = await camera(); await page.keyboard.down(pan); await drag(P[0], P[1]); await page.keyboard.up(pan); assert.notEqual(await camera(), was, "Pan");
          await key(back); await key("Enter"); assert.deepEqual(await lines(), [2], "one point taken back"); await click([(P[0][0] + P[1][0]) / 2, P[0][1]]); await key(back); assert.deepEqual(await lines(), [], "the selected line goes");
        }
      }
    });
    // The library editors: one pad, or one pin, at the origin and selected.
    const lib = async (kind, select = true) => {
      await run(async ([kind, select]) => {
        await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleFootprintEditor", "WaffleSymbolEditor"]);
        globalThis.lib?.dialog.close(); globalThis.saved = 0;
        const pad = kind === "footprint", pads = [{number: "1", x: 0, y: 0, w: 2, h: 1, shape: "rect", angle: 0}, {number: "2", x: 4, y: 0, w: 1, h: 1, shape: "rect", angle: 0}], pins = [{number: "1", name: "A", x: 0, y: 0, orientation: "left", length: 5.08, electrical: 4}];
        const def = {id: "lib", name: "L", prefix: "U", value: "", state: "draft", footprint: {name: "L", pads, shapes: []}, symbol: {pins, shapes: []}}, L = globalThis.lib = (pad ? WaffleFootprintEditor : WaffleSymbolEditor).open({def, library: [def], commit: () => { saved++; }});
        globalThis.libState = () => { const p = pad ? L.draft.footprint.pads : L.model.pins, d = L.dialog; return {n: p.length, x: p[0]?.x, angle: p[0] && (pad ? p[0].angle || 0 : ["left", "up", "right", "down"].indexOf(p[0].orientation) * 90),
          tool: d.querySelector("[data-tool][aria-pressed=true]").dataset.tool, grid: d.querySelector("select[aria-label=Grid]")?.value, scale: L.stage.scale(), at: L.stage.toScreen([0, 0]).map(Math.round).join(), open: d.open, saved,
          hint: d.querySelector(".fe-hint").textContent, keys: d.querySelector(".fe-keys").innerText, letters: [...d.querySelectorAll("[data-tool] .ui-row-meta")].map(n => n.textContent).join("")}; };
        L.dialog.querySelector(".fe-canvas").focus();
      }, [kind, select]);
      await wait(120);
      if (select) { const [x, y] = await libAt(); await page.mouse.click(x, y); await wait(); }
    };
    const libAt = (dx = 0, dy = 0) => run(([dx, dy]) => { const r = lib.dialog.querySelector(".fe-canvas").getBoundingClientRect(), p = lib.stage.toScreen([0, 0]); return [r.left + p[0] + dx, r.top + p[1] + dy]; }, [dx, dy]);
    const state = () => run(() => libState());
    const libDrag = async (from, to) => { await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...to, {steps: 4}); await page.mouse.up(); await wait(); };
    for (const [set, {ccw = ["Space"], cw = ["Shift+Space"], hand = ccw[0], fit = "f", grid = "g", undo = "ControlOrMeta+z", all = "ControlOrMeta+a", del = "Delete", zoom = "+", save = "ControlOrMeta+s", mirror, pan = "Space"}] of Object.entries(LIB)) for (const kind of ["footprint", "symbol"]) {
      const pads = kind === "footprint";
      await check(set + ", " + kind + " editor", async () => {
        await keys(set); await lib(kind);
        const shown = await run(at => WaffleKeymap.display(WaffleKeymap.hintKey("rotate-ccw", "schematic")), 0), names = (await state()).keys; assert.ok(names.replace(/[\s+]/g, "").includes((pads ? "Rotate" : "Rotatepin") + shown.replace(/[\s+]/g, "")), "the footer names the key: " + names);
        for (const [list, by] of [[ccw, 270], [cw, 90]]) for (const k of list) {
          const was = (await state()).angle, both = k === pan; await hold(k, 3, async () => assert.equal((await state()).angle, both ? was : (was + by) % 360, k + ", down")); assert.equal((await state()).angle, (was + by) % 360, k + ", held, turns once");
        }
        const before = await state(); await page.keyboard.down(pan); await page.keyboard.down(pan); await libDrag(await libAt(150, 120), await libAt(190, 150)); await page.keyboard.up(pan); await wait();
        const after = await state(); assert.notEqual(after.at, before.at, "Pan moves the view"); assert.deepEqual([after.angle, after.x, after.n], [before.angle, before.x, before.n], "and nothing else");
        await key(fit); assert.notEqual((await state()).at, after.at, "Fit"); const {scale} = await state(); await key(zoom); assert.ok((await state()).scale > scale, "Zoom in");
        // In the hand it turns at once, stays turned, and all of it is one step to undo.
        await key(fit); await page.mouse.move(...await libAt()); const {angle, x} = await state(); await page.mouse.down(); await page.mouse.move(...await libAt(260, 0), {steps: 4}); await page.keyboard.down(hand); assert.equal((await state()).angle, (angle + 270) % 360, "in the hand"); await page.keyboard.up(hand);
        await page.mouse.move(...await libAt(300, 0), {steps: 3}); await page.mouse.up(); await wait(); const put = await state(); assert.equal(put.angle, (angle + 270) % 360, "kept by the drop"); assert.notEqual(put.x, x);
        await key(undo); assert.deepEqual(await state().then(s => [s.angle, s.x]), [angle, x], "one step");
        if (pads) {
          const g = (await state()).grid; await key(grid); assert.notEqual((await state()).grid, g, "Grid"); await key("Shift+" + grid.toUpperCase()); if (set !== "own") assert.equal((await state()).grid, g, "and back");
          for (const k of [mirror || "x", ...(mirror ? [] : ["x"])]) { await key(all); const {x} = await state(); await key(k); assert.notEqual((await state()).x, x, k + " mirrors"); }
        }
        await key(all); await key(del); assert.equal((await state()).n, 0, "all of it goes"); await key(undo); assert.ok((await state()).n > 0);
        // Nothing is selected: a letter of a command that has nothing to do is the tool's, and what the set takes names no tool.
        for (const [k, tool] of [["r", "rect"], ["p", pads ? "pad" : "pin"], ["v", "select"], ...(pads ? [] : [["g", "polygon"], ["n", "pin-array"]])]) { await key(k); assert.equal((await state()).tool, tool, k); }
        assert.equal((await state()).letters.includes("N"), !pads || set !== "kicad", (await state()).letters);
        await key("p"); const inHand = await run(() => WaffleKeymap.display(WaffleKeymap.hintKey("rotate-ccw", "schematic", {tool: "place", held: true, count: 0}))); if (!pads) assert.ok((await state()).hint.includes(inHand), (await state()).hint);
        await key(hand); await page.locator("dialog[open] .fe-canvas").click({position: {x: 400, y: 100}}); await wait(); assert.equal(await run(() => { const p = lib.draft?.footprint.pads.at(-1) || lib.model.pins.at(-1); return p.angle ?? p.orientation; }), pads ? 270 : "down", "what is to be placed turns at once"); await key("Escape"); await key(undo);
        await key(save); assert.deepEqual(await state().then(s => [s.saved, s.open]), [1, false], "Save");
      });
    }
    await check("library editors: Caps Lock, a field, a key set changed, a release that never comes", async () => {
      await keys("altium"); await lib("footprint");
      const {grid} = await state(), press = (k, code) => run(([key, code]) => { lib.dialog.querySelector(".fe-canvas").dispatchEvent(new KeyboardEvent("keydown", {key, code, bubbles: true, cancelable: true})); }, [k, code]);
      await press("G", "KeyG"); assert.ok(+(await state()).grid > +grid, "G steps up"); await key("ControlOrMeta+a"); await press("X", "KeyX"); assert.equal(await run(() => lib.dialog.unsaved()), true, "X mirrors");
      await run(() => WaffleKeymap.setPreset("kicad")); assert.match((await state()).keys, /Fit[^F]*Home/); assert.ok(!(await state()).letters.includes("N")); await run(() => WaffleKeymap.setPreset("altium")); assert.ok((await state()).letters.includes("N"));
      const at = (await state()).at; await page.keyboard.down("Space"); await run(() => dispatchEvent(new Event("blur"))); await libDrag(await libAt(150, 120), await libAt(190, 150)); await page.keyboard.up("Space"); await wait(); assert.deepEqual(await state().then(s => [s.at, s.angle]), [at, 0], "neither pans nor turns");
      const field = page.locator("dialog.fe-dialog[open] .ed-props input").first(); await field.focus(); const n = (await state()).n; for (const k of ["g", "Delete", "Space"]) await key(k); assert.equal((await state()).n, n); await key("ControlOrMeta+s"); assert.equal((await state()).open, false, "Save has its key in a field");
      assert.equal(await run(() => document.querySelectorAll("dialog.fe-dialog, dialog.se-dialog").length), 0);
    });
    await check("library editors: zoom with the pointer away, the keys of the palettes, a prompt after another key set", async () => {
      const palette = () => run(() => { const d = document.querySelector("#palette"), mode = d.open && d.dataset.mode; if (d.open) d.close(); return mode; }), scale = async () => (await state()).scale;
      const focus = () => run(() => lib.dialog.querySelector(".fe-canvas").focus());
      for (const kind of ["footprint", "symbol"]) {
        await keys("altium"); await lib(kind); await page.locator("dialog[open] [data-tool=select]").hover(); const from = await scale();
        await key("PageUp"); const near = await scale(); assert.ok(near > from, kind + ", Zoom in with the pointer off the canvas"); await key("PageDown"); assert.ok(await scale() < near);
        for (const [k, mode] of [["F1", "command"], ["/", "insert"], ["ControlOrMeta+Shift+P", "command"]]) { await key(k); assert.equal(await palette(), mode, kind + ", " + k); await focus(); }
        await page.locator("dialog[open] input:visible").first().focus(); await key("/"); assert.equal(await palette(), false, "a field takes the /"); await key("F1"); assert.equal(await palette(), "command", "F1 in a field"); await focus();
        await keys("kicad"); const was = await scale(); await key("F1"); assert.equal(await palette(), false, "F1 is KiCad's Zoom in"); assert.ok(await scale() > was); await key("/"); assert.equal(await palette(), "insert"); await focus();
        await keys("altium"); await run(() => WaffleKeymap.setBindings("undo", [{key: "F1", when: ""}])); await key("ControlOrMeta+a"); await key("Delete"); assert.equal((await state()).n, 0);
        await key("F1"); assert.equal(await palette(), false); assert.ok((await state()).n > 0, "F1 is the user's Undo"); await keys("altium");
        if (kind === "symbol") for (const [tool, words] of [["p", "turns it"], ["n", "rotates pin"]]) {
          await keys("altium"); await key(tool); assert.match((await state()).hint, RegExp("Space " + words)); await keys("modern"); assert.match((await state()).hint, RegExp("R " + words)); await key("v");
        }
      }
      await run(() => lib.dialog.close());
    });
    // Four channels of the part and what one click finds there: the label's card, and the control that stacks the channels.
    const channels = async () => {
      await setup("schematic", ["a"]);
      await run(async () => {
        await WaffleLazy.need("WaffleSchChannels"); const h = WaffleNavHost, C = WaffleSchChannels, p = h.project(), d = h.doc();
        h.edit(() => C.applyPlan(p, d, C.buildPlan(p, d, h.defs(), ["a"], {count: 4})), "Repeat"); h.select([], null); h.view().fit(d, h.defs()); C.startPicker(); C.cancel();
      });
      await wait(300);
      // The labels stand above the first channel's frame: `dx` from its left edge, wherever it is on the screen now.
      const label = dx => run(dx => { const h = WaffleNavHost, d = h.doc(), f = d.items.find(i => i.id === d.channelGroups[0].channels[0].frameId), r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen([f.x, f.y]); return [r.left + a[0] + dx, r.top + a[1] - 13]; }, dx);
      const stacked = () => run(() => !!WaffleNavHost.doc().channelGroups[0].collapsed);
      let dx = 320; for (; dx > 0 && !await stacked(); dx -= 10) { await page.mouse.click(...await label(dx)); await wait(20); }
      assert.ok(dx > 0, "the control is found"); await run(() => { WaffleSchChannels.toggleGroupCollapse(WaffleNavHost.doc().channelGroups[0].id); }); await wait(700); assert.equal(await stacked(), false);
      return {label, press: async dx => { await page.mouse.click(...await label(dx)); await wait(300); }, places: [10, dx + 10], state: () => run(() => [!!WaffleNavHost.doc().channelGroups[0].collapsed, document.querySelectorAll(".sch-channels-card").length, WaffleNavHost.undoSteps().history.length])};
    };
    const present = () => run(async () => { await WaffleLazy.need("WaffleDocsFamily"); await WaffleDocsFamily.present({kind: "views", unit: "view", step() {}, end() {}}); });
    await check("the labels of channels, presenting and with Pan held", async () => {
      await keys("altium"); const {press, places, state} = await channels(), before = await state(); assert.deepEqual(before.slice(0, 2), [false, 0]);
      for (const dx of places) { await present(); await wait(300); await press(dx); assert.deepEqual(await state(), before, "presenting"); await key("Escape"); await wait(300); }
      await run(() => WaffleNavHost.canvas().focus()); await page.keyboard.down("Space"); for (const dx of places) { await press(dx); assert.deepEqual(await state(), before, "Pan held"); } await page.keyboard.up("Space");
      await press(places[0]); assert.equal((await state())[1], 1, "a click opens the card");
    });
    await check("the labels of channels, with another tool in hand", async () => {
      await keys("altium"); const {press, places, state} = await channels(), corner = () => run(() => { const r = WaffleNavHost.canvas().getBoundingClientRect(); return [r.right - 90, r.bottom - 90]; });
      for (const tool of ["route", "netlabel", "measure"]) {
        await run(tool => { WaffleNavHost.setTool(tool); }, tool); await press(places[0]); assert.deepEqual((await state()).slice(0, 2), [false, 1], tool + " opens the card"); assert.equal(await run(() => WaffleNavHost.tool()), tool);
        assert.equal(await run(() => !!WaffleNavHost.liveTool()), false, "nothing was begun"); await page.mouse.click(...await corner()); await wait(300); assert.equal((await state())[1], 0, "a press elsewhere closes it"); await key("Escape"); await key("Escape");
        await run(tool => { WaffleNavHost.setTool(tool); }, tool); await press(places[1]); assert.equal((await state())[0], true, tool + " stacks them"); await run(() => { WaffleSchChannels.toggleGroupCollapse(WaffleNavHost.doc().channelGroups[0].id); }); await wait(700); await key("Escape"); await key("Escape");
      }
      await run(async () => { await WaffleLazy.need("WaffleLasso"); WaffleNavHost.act("lasso-select"); }); await press(places[0]); assert.deepEqual((await state()).slice(0, 2), [false, 0], "a lasso keeps the press"); assert.ok(await run(() => WaffleLasso.active())); await key("Escape"); await key("Escape");
      const parts = () => run(() => WaffleNavHost.doc().items.length); await run(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.kind === "part"); h.setTool("select"); h.select([i.id], i.id); }); await key("ControlOrMeta+c"); await key("ControlOrMeta+v"); await wait(300);
      const count = await parts(); await press(places[0]); assert.deepEqual([await parts(), (await state())[1]], [count + 1, 0], "what is being placed goes down on the label"); await key("Escape");
    });
    await check("the labels of channels, by a finger", async () => {
      await keys("altium"); const {label, places, state} = await channels(), cdp = await page.context().newCDPSession(page);
      const tap = async dx => { const [x, y] = await label(dx); await cdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x, y}]}); await wait(60); await cdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []}); await wait(700); };
      for (const tool of ["select", "netlabel"]) {
        await run(tool => { WaffleNavHost.setTool(tool); }, tool); await tap(places[0]); assert.deepEqual((await state()).slice(0, 2), [false, 1], tool + " opens the card"); await key("Escape"); await wait(300);
        await run(tool => { WaffleNavHost.setTool(tool); }, tool); await tap(places[1]); assert.equal((await state())[0], true, tool + " stacks them"); await run(() => { WaffleSchChannels.toggleGroupCollapse(WaffleNavHost.doc().channelGroups[0].id); }); await wait(700);
      }
      await cdp.detach();
    });
    await check("the region picker of channels ends in steps, and starts on no read-only sheet", async () => {
      await keys("altium"); await setup("schematic"); const on = () => run(() => WaffleSchChannels.active()), start = async () => { await run(async () => { await WaffleLazy.need(["WaffleSchChannels", "WaffleContextMenu", "WaffleCrossProbe"]); WaffleSchChannels.startPicker(); }); assert.ok(await on()); };
      const lose = () => run(() => { WaffleNavHost.canvas().dispatchEvent(new PointerEvent("lostpointercapture", {bubbles: true, pointerId: 1, pointerType: "mouse"})); });
      for (const back of [() => key("Escape"), () => key("ControlOrMeta+z"), lose]) {
        await start(); const before = await design(); await page.mouse.move(...await at([5, 5])); await page.mouse.down(); await page.mouse.move(...await at([25, 22]), {steps: 4}); await back(); await page.mouse.up(); await wait();
        assert.ok(await on(), "the drag alone ended"); assert.deepEqual(await design(), before); await key("Escape"); assert.equal(await on(), false);
      }
      await start(); await page.mouse.click(...await at([5, 5]), {button: "right"}); await wait(300); assert.equal(await on(), false); assert.equal(await run(() => document.querySelectorAll(".nav-menu").length), 0, "no menu");
      await run(() => { globalThis.lockWas = globalThis.WaffleCollabLock; globalThis.WaffleCollabLock = {guard: () => "Someone else edits this."}; WaffleSchChannels.startPicker(); });
      try { assert.equal(await on(), false); assert.match(await status(), /Someone else/); } finally { await run(() => { globalThis.WaffleCollabLock = lockWas; }); }
      await start(); await drag([5, 5], [30, 28]); assert.equal((await design())[2], 1, "a drag picks the region: " + await status()); assert.equal(await run(() => document.querySelectorAll(".sch-channels-card").length), 1); await key("Escape");
    });
    await check("the region picker of channels leaves Pan alone", async () => {
      await keys("altium"); await setup("schematic"); await run(async () => { await WaffleLazy.need("WaffleSchChannels"); WaffleSchChannels.startPicker(); WaffleNavHost.canvas().focus(); }); await pans("Space", "the picker"); assert.ok(await run(() => WaffleSchChannels.active()));
      await click([5, 5]); await pans("Space", "after the first corner"); assert.ok(await run(() => WaffleSchChannels.active())); await click([30, 28]); assert.equal((await design())[2], 1, "the second corner ends it: " + await status()); await key("Escape");
    });
    await check("marks and Alt+click, presenting", async () => {
      const tracks = [[[30, 15], [40, 25]], [[30, 25], [40, 15]]].map((points, n) => ({id: "t" + n, kind: "track", net: "AB"[n], layer: "Top", width: .3, points}));
      await setup("pcb", [], tracks); await run(async () => { await WaffleLazy.need(["WaffleDRC", "WaffleDRCView", "WaffleDRCMarkers", "WaffleCrossProbe"]); WaffleDRCView.focus(null); WaffleNavHost.act("drc"); }); await wait(1200); await run(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
      const mark = () => run(() => { const h = WaffleNavHost, p = h.panes().find(p => p.active), r = p.canvas.getBoundingClientRect(); for (let x = r.left; x < r.right; x += 4) for (let y = r.top; y < r.bottom; y += 4) if (WaffleDRCView.markerAt(p, x, y)) return [x + 1, y + 1]; });
      assert.ok(await mark(), "a violation is marked"); await present(); await wait(300); const spot = await mark(), was = await camera(); await page.mouse.move(...spot); await page.mouse.down(); await page.mouse.move(spot[0] + 60, spot[1] + 40, {steps: 4}); await page.mouse.up(); await wait();
      assert.notEqual(await camera(), was, "a drag on a mark pans"); assert.equal(await run(() => !!WaffleDRCView.focused()), false);
      const said = await status(); await page.keyboard.down("Alt"); await click([31, 16]); await page.keyboard.up("Alt"); await wait(200); assert.equal(await status(), said, "no net is highlighted");
      await key("Escape"); await page.keyboard.down("Alt"); await click([31, 16]); await page.keyboard.up("Alt"); await wait(200); assert.match(await status(), /Net A highlighted/);
    });
    for (const [set, kind] of [["altium", "pcb"], ["modern", "schematic"]]) await check(set + ", " + kind + ", presenting", async () => {
      await keys(set); await setup(kind, ["a"]);
      const place = () => run(() => { const h = WaffleNavHost, i = h.doc().items; return [i.map(i => [i.id, i.x, i.y, i.angle || 0]), h.selection(), h.tool(), document.querySelectorAll("dialog[open], .nav-menu").length, ran]; });
      await run(async () => {
        const {WaffleKeymap: K, WaffleNavHost: h} = globalThis; globalThis.ran = 0; globalThis.offProbe ||= K.registerCommand({id: "probe.run", title: "Probe", run: () => { ran++; }}); K.setBindings("probe.run", [{key: "F9", when: ""}]);
        h.edit(() => { h.doc().items.push({id: "extra", kind: h.doc().kind === "pcb" ? "track" : "wire", ...(h.doc().kind === "pcb" && {net: "", layer: "Top", width: .2}), points: [[5, 5], [10, 5]]}); }, "Add"); h.select(["a"], "a");
        await WaffleLazy.need("WaffleDocsFamily"); await WaffleDocsFamily.present({kind: "views", unit: "view", step() {}, end() {}});
      });
      const before = await place(), was = await camera(); assert.equal(before[0].length, 2);
      for (const k of ["ControlOrMeta+a", "Delete", "w", "ControlOrMeta+z", "ControlOrMeta+x", "ControlOrMeta+v", "ControlOrMeta+d", "ControlOrMeta+r", "ControlOrMeta+k", "Enter", "r", "x", "m", "F9"]) { await key(k); assert.deepEqual(await place(), before, k); }
      await drag([20, 20], [26, 24]); assert.deepEqual(await place(), before, "a drag"); assert.notEqual(await camera(), was, "it pans");
      const spot = await at([20, 20]); await page.mouse.dblclick(...spot); await page.mouse.click(...spot, {button: "right"}); await wait(300); assert.deepEqual(await place(), before, "clicks");
      const scale = () => run(() => WaffleNavHost.view().scale()), s = await scale(); await key("ControlOrMeta++"); assert.ok(await scale() > s, "Zoom in"); assert.equal(await run(() => WaffleNavHost.addLiveTool({mode: true, live: () => false})), false, "no other mode starts");
      await key("Escape"); assert.equal(await run(() => document.documentElement.dataset.presenting ?? WaffleNavHost.panHeld()), false, "ended"); await key("F9"); await key("Delete"); assert.deepEqual([(await place())[0].length, await run(() => ran)], [1, 1], "and the keys are back");
    });
    // One set for the rest: Space there means both.
    await keys("altium");
    const angle = async () => (await design())[1];
    await check("a tap, then another key", async () => {
      await setup("pcb", ["a"]); await page.keyboard.down("Space"); await page.keyboard.press("ControlOrMeta+z"); await wait(); await page.keyboard.up("Space"); await wait(); assert.equal(await angle(), 0, "turned, then undone");
      await page.keyboard.down("Space"); await page.keyboard.press("Escape"); await page.keyboard.up("Space"); await wait(); assert.equal(await angle(), 0, "Escape drops the turn");
    });
    await check("in the hand it turns at once", async () => {
      await setup("pcb", ["a"]); await page.mouse.move(...await at([20, 20])); await page.mouse.down(); await page.mouse.move(...await at([26, 24]), {steps: 4}); await page.keyboard.down("Space"); await wait();
      assert.equal(await run(() => WaffleNavHost.panHeld()), false); await page.mouse.up(); await page.keyboard.up("Space"); await wait(); assert.equal(await angle(), 270);
    });
    await check("Space in a file from 0.8.7 where Pan has one more key", async () => {
      const file = {format: "atrium-keys", version: 1, preset: "altium", bindings: {"pan-hold": [{key: "Space", when: "!routing && !rotatable"}, {key: "Q"}]}};
      await run(file => { WaffleKeymap.importJSON(file); }, file);
      for (const kind of ["pcb", "schematic"]) {
        await setup(kind, ["a"]); await key("Space"); assert.equal(await angle(), 270, "tapped, on a " + kind); await pans("Space", "on a " + kind); await pans("q", "Q on a " + kind);
        await setup(kind); await act("move-object"); await click([20, 20]); await move([24, 22]); await key("Space"); await click([24, 22]); assert.equal(await angle(), 270, "Move Object, on a " + kind); await key("Escape");
      }
      await run(async def => { const h = WaffleNavHost; await WaffleLazy.need("WaffleLibraryPanelUI"); globalThis.ed = WaffleLibraryPanelUI.openFootprintEditor({currentProject: h.project, edit: h.edit, info: h.info}, def); }, DEF); await wait(300);
      const pads = () => run(() => JSON.stringify(ed.draft.footprint.pads.map(p => [p.x, p.y].map(n => Math.round(n * 100) / 100 + 0)))), was = await pads(); await run(() => ed.dialog.querySelector("canvas").focus());
      await key("ControlOrMeta+a"); await key("Space"); assert.notEqual(await pads(), was, "tapped, in the footprint editor"); await run(() => ed.dialog.close()); await keys("altium");
    });
    await check("a release that never comes", async () => {
      for (const [how, turned] of [["blur", 0], ["hidden", 0], ["Meta", 270]]) for (const ids of [[], ["a"]]) {
        await setup("pcb", ids); await page.keyboard.down("Space"); await wait(); assert.ok(await run(() => WaffleNavHost.panHeld()), how);
        await run(how => {
          if (how === "blur") dispatchEvent(new Event("blur"));
          else if (how === "Meta") for (const type of ["keydown", "keyup"]) document.dispatchEvent(new KeyboardEvent(type, {key: "Meta", code: "MetaLeft", bubbles: true}));
          else { Object.defineProperty(document, "hidden", {configurable: true, value: true}); document.dispatchEvent(new Event("visibilitychange")); delete document.hidden; }
        }, how);
        assert.equal(await run(() => WaffleNavHost.panHeld()), false, how); await page.keyboard.up("Space"); await wait(); assert.equal(await angle(), ids.length ? turned : 0, how);
      }
    });
    await check("Caps Lock", async () => {
      await keys("classic"); await setup(); await act("pcb-pad"); await run(() => WaffleNavHost.canvas().dispatchEvent(new KeyboardEvent("keydown", {key: "R", code: "KeyR", bubbles: true, cancelable: true}))); assert.equal((await shape()).angle, 90);
      await keys("modern"); await act("pcb-line"); const {corner} = await shape(); await run(() => WaffleNavHost.canvas().dispatchEvent(new KeyboardEvent("keydown", {key: "M", code: "KeyM", bubbles: true, cancelable: true}))); assert.notEqual((await shape()).corner, corner);
    });
    await check("Allegro's F7 takes back one corner", async () => {
      await keys("allegro"); await setup(); await run(() => { WafflePCBDrawUI.prefs.corner = "any"; }); await act("pcb-line"); for (const p of [[30, 10], [34, 10], [38, 12]]) await click(p); await key("F7"); assert.equal((await shape()).n, 2);
    });
    assert.deepEqual(errors, []); assert.deepEqual(failures, []);
    console.log("PASS " + checks + " checks of the commands that tools take, in " + Object.keys(SETS).length + " key sets, and of the key held for Pan.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
