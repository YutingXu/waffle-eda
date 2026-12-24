"use strict";
// Tools take commands, not keys (editor.js liveTools commands), pressed for real in every key set and in one with its own
// odd keys: board drawing turns, bends, takes back, finishes and names the keys it has there; Lasso and Annotate leave
// the selection alone; a held key and Caps Lock change nothing. And the key for Pan: held with a drag it pans in every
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
const OWN = {"rotate-ccw": "F9", "rotate-cw": "Shift+F9", "route-bend": "K", "route-mode": "Shift+K", "route-back": "Y", delete: "Y", "pan-hold": "F8"};

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({channel: "chrome"}), failures = [], errors = [];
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
    const keys = set => run(([set, OWN]) => { const K = WaffleKeymap; K.resetAll(); K.setPreset(set === "own" ? "altium" : set); if (set === "own") for (const [id, k] of Object.entries(OWN)) K.setBindings(id, K.bindingsFor(id).slice(0, 1).map(b => ({key: k, when: id === "pan-hold" ? "" : b.when}))); }, [set, OWN]);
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
        const first = K.ccw[0], shown = await run(() => WaffleKeymap.hintFor("rotate-ccw", "pcb", {tool: "pcb-draw", count: 0}));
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
        assert.deepEqual(await design(), [1, 0, 1], "the selection stays"); assert.ok(await run(() => WaffleLasso.active()));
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
