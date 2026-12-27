"use strict";
// Space and L turn and flip every kind of board object in every gesture that moves one: a selection, a drag, Move
// object and a paste, with real keys and pointer. Each result must be the plain gesture's result put through the
// shared plan (WaffleBoardEdit.transformPlan), as one undo step. Then the shared key condition: several selected
// objects, objects that cannot turn, locked objects, and Space with nothing selected.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const DEF = {id: "d1", name: "R", prefix: "R", symbol: {pins: [], shapes: []}, footprint: {name: "R", pads: [
  {number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}],
  shapes: [{kind: "path", layer: "Silk", points: [[-2, -1], [2, -1], [2, 1]], width: .15}]}};
const arc = {c: [20, 20], r: 3, start: 0, end: 90, ccw: true};
const arcPoints = Array.from({length: 16}, (_, k) => { const a = k * 6 * Math.PI / 180; return [+(20 + 3 * Math.cos(a)).toFixed(6), +(20 - 3 * Math.sin(a)).toFixed(6)]; });
// kind: [item, the point a drag takes hold of]
const KINDS = {
  component: [{kind: "part", def: "d1", ref: "R1", value: "", x: 20, y: 20, angle: 0, showRef: false, pinNets: {}}, [20, 20]],
  track: [{kind: "track", layer: "Top", width: .4, net: "", points: [[18, 20], [22, 20], [24, 22]]}, [20, 20]],
  "arc track": [{kind: "track", layer: "Top", width: .4, net: "", points: arcPoints, arc}, [23, 20]],
  via: [{kind: "via", x: 20, y: 20, diameter: 1.2, drill: .4, net: "", fromLayer: "Top", toLayer: "Inner 1"}, [20, 20]],
  pad: [{kind: "pad", number: "1", x: 20, y: 20, w: 2, h: 1, angle: 0, shape: "rect", layer: "Top", net: "", drill: 0}, [20, 20]],
  region: [{kind: "graphic", closed: true, fill: true, width: 0, layer: "Top mask", points: [[18, 18], [22, 18], [22, 21]]}, [21, 19]],
  line: [{kind: "graphic", layer: "Silk", width: .4, points: [[18, 20], [23, 20]]}, [20, 20]],
  text: [{kind: "label", x: 20, y: 20, angle: 0, size: 2, text: "AB", layer: "Silk"}, [20.5, 19.5]],
  dimension: [{kind: "graphic", layer: "Mechanical 2", width: .1, points: [[18, 20], [24, 20]], dimension: {type: "linear", dir: "h", offset: -3, textHeight: 1, units: "mm", export: true}}, [19.5, 17]]
};
const KEYS = {Space: {turn: -90}, l: {mirror: true}};
const FROM = [20, 20], TO = [30, 24];

module.exports = async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  try {
    await page.addInitScript(() => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "never"}}));
    });
    await page.goto(URL);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WafflePCBEdit", "WaffleStackup", "WafflePastePlan", "WafflePCBDrawUI", "WaffleRouter", "WaffleTeardrops", "WaffleKeymapPresets"]));
    const frame = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))));
    const key = async k => { await page.keyboard.press(k); await frame(); };
    const at = p => page.evaluate(p => { const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [box.left + s[0], box.top + s[1]]; }, p);
    const move = async (p, o) => { await page.mouse.move(...await at(p), o); await frame(); };
    const act = async a => { await page.evaluate(a => { WaffleNavHost.act(a); }, a); await frame(); };
    const state = () => page.evaluate(() => ({items: JSON.parse(JSON.stringify(WaffleNavHost.doc().items)), steps: WaffleNavHost.undoSteps().history.length, status: document.querySelector("#status").textContent}));
    const select = ids => page.evaluate(ids => { WaffleNavHost.select(ids, ids[0]); WaffleNavHost.canvas().focus(); }, ids);
    async function open(items, selection = items.map(i => i.id), plane = "", fields = {}) {
      await page.evaluate(async ({items, def, plane, fields}) => {
        const project = Waffle.project("Turns", [def]), d = project.documents.find(x => x.kind === "pcb");
        Object.assign(d, {grid: .5, outline: [[0, 0], [60, 0], [60, 40], [0, 40]], stackup: WaffleStackup.preset(4), items, ...fields});
        for (const l of d.stackup.layers) if (/^Inner/.test(l.key || "") && plane) l.type = l.key === plane ? "Plane" : "Signal";
        await WaffleNavHost.openProject(project); await WaffleNavHost.selectDocument(d.id);
        const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), cx: 30, cy: 20, scale: 14}); WaffleNavHost.redraw();
      }, {items: JSON.parse(JSON.stringify(items)), def: DEF, plane, fields});
      await page.waitForFunction(ids => { WaffleNavHost.select(ids, ids[0]); return WaffleNavHost.selection().length === ids.length; }, selection);
      await frame(); await select(selection);
    }
    // Each gesture runs with or without a key pressed in the middle of it, and says where its objects turn (default: their shared centre).
    const GESTURES = {
      selection: {async run(grab, k) { if (k === "l") await act("flip-side"); else if (k) await key(k); }},
      drag: {async run(grab, k) {
        const to = [grab[0] + TO[0] - FROM[0], grab[1] + TO[1] - FROM[1]];
        await move(grab); await page.mouse.down(); await move([grab[0] + 2, grab[1] + 1]);
        if (k) await key(k);
        await move(to); await page.mouse.up(); await frame();
      }},
      "move object": {async run(grab, k) {
        await act("move-object"); await move(grab); await page.mouse.click(...await at(grab)); await frame();
        await move([grab[0] + 2, grab[1] + 1]); if (k) await key(k);
        const to = [grab[0] + TO[0] - FROM[0], grab[1] + TO[1] - FROM[1]]; await move(to); await page.mouse.click(...await at(to)); await frame();
      }},
      paste: {about: TO, async run(grab, k) {
        await act("copy"); await act("paste"); await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
        await move([25, 22]); if (k) await key(k);
        await move(TO); await page.mouse.click(...await at(TO)); await frame();
      }}
    };
    // The plain result put through the shared plan.
    const expected = (items, op) => page.evaluate(({items, op}) => {
      const doc = {...WaffleNavHost.doc(), items}, project = {...WaffleNavHost.project(), library: JSON.parse(JSON.stringify(WaffleNavHost.project().library))}, defs = new Map(project.library.map(d => [d.id, d]));
      const plan = WaffleBoardEdit.transformPlan(doc, defs, items.map(i => i.id), op);
      WaffleBoardEdit.applyTransform(doc, project, plan, defs);
      return JSON.parse(JSON.stringify(items));
    }, {items, op});
    const plain = items => items.map(({id, ref, def, link, designator, groupId, ...i}) => { if (!i.angle) delete i.angle; if (i.layer === "Top" && i.kind === "part") delete i.layer; return JSON.parse(JSON.stringify(i), (_, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 + 0 : v); });
    const failures = [];
    const only = process.env.BOARD_TRANSFORM_ONLY && new RegExp(process.env.BOARD_TRANSFORM_ONLY);
    const check = async (name, fn) => { if (only && !only.test(name)) return; try { await fn(); } catch (e) { failures.push(name + ": " + e.message.slice(0, 700)); await page.keyboard.press("Escape"); await page.mouse.up(); } };

    for (const [kind, [item, grab]] of Object.entries(KINDS)) for (const [name, gesture] of Object.entries(GESTURES)) {
      const result = async k => {
        await open([{id: "x", ...item}]); const before = await state(); await gesture.run(grab, k);
        const after = await state(), fresh = name === "paste" ? after.items.slice(1) : after.items;
        return {before, after, items: fresh};
      };
      let base;
      await check(kind + ", " + name + ", no key", async () => {
        base = (await result()).items; assert.equal(base.length, 1);
        if (name !== "selection") assert.notDeepEqual(name === "paste" ? base.length : plain(base), name === "paste" ? 0 : plain([item]), "the gesture moved it");
      });
      // A dragged track slides along its neighbours; once turned it moves as it is, like everything else.
      if (kind === "track" && name === "drag" && base) base = [{...base[0], points: item.points.map(p => [p[0] + TO[0] - FROM[0], p[1] + TO[1] - FROM[1]])}];
      if (base) for (const [k, op] of Object.entries(KEYS)) await check(kind + ", " + name + ", " + k, async () => {
        const {before, after, items} = await result(k);
        assert.deepEqual(plain(items), plain(await expected(base, {...op, ...(gesture.about && {about: gesture.about})})));
        assert.equal(after.steps, before.steps + 1, "one undo step");
        await act("undo"); assert.deepEqual((await state()).items, before.items, "undo restores the board");
        await act("redo"); assert.deepEqual((await state()).items, after.items, "redo brings it back");
      });
    }

    const via = (id, x, extra) => ({id, kind: "via", x, y: 20, diameter: 1.2, drill: .4, net: "", ...extra}), two = [via("a", 20), via("b", 26)];
    const part = (id, x) => ({...KINDS.component[0], id, x});
    const places = async () => (await state()).items.map(i => [i.x, i.y]);
    await check("several objects turn about their shared centre", async () => { await open(two); await key("Space"); assert.deepEqual(await places(), [[23, 23], [23, 17]]); });
    await check("four turns while dragging several give the plain drag", async () => {
      await open(two); await move([20, 20]); await page.mouse.down(); await move([22, 21]);
      for (let k = 0; k < 4; k++) await key("Space");
      await move([25, 20]); await page.mouse.up(); await frame(); assert.deepEqual(await places(), [[25, 20], [31, 20]]);
    });
    await check("a selection held by Move selection turns before it has moved", async () => {
      await open(two); await move([20, 20]); await act("move-selection"); await page.waitForFunction(() => /click the reference point/.test(document.querySelector("#status").textContent)); await page.mouse.click(...await at([20, 20])); await page.waitForFunction(() => WaffleNavHost.drag()?.sticky); await key("Space"); await move([21, 20]); await page.mouse.click(...await at([21, 20])); await frame();
      const [a, b] = await places(); assert.deepEqual([b[0] - a[0], b[1] - a[1]], [0, -6]);
    });
    await check("a locked object stays, counted, while the others turn and flip (#703); all locked is refused", async () => {
      const locked = via("a", 20, {locked: true});
      for (const change of [() => key("Space"), () => act("flip-side")]) {
        await open([locked, part("b", 26)]); const before = await state(); await change(); const s = await state();
        assert.deepEqual(s.items[0], before.items[0], "the locked object stays as it is"); assert.notDeepEqual(s.items[1], before.items[1], "the other one changes");
        assert.equal(s.steps, 1); assert.match(s.status, /\(1 locked kept\)/);
      }
      await open([locked, via("b", 26, {locked: true})]); const before = await state(); await key("Space"); await act("flip-side"); const s = await state();
      assert.deepEqual(s.items, before.items); assert.equal(s.steps, 0); assert.match(s.status, /lock/i);
    });
    await check("a kept dimension is named", async () => {
      const dim = {...KINDS.dimension[0], id: "d", points: [[20, 20], [26, 20]]}; dim.dimension = {...dim.dimension, refs: [{id: "a", at: [20, 20]}, {id: "b", at: [26, 20]}]};
      await open([...two, dim], ["a", "d"]); await act("flip-side"); assert.match((await state()).status, /1 object flipped\. 1 dimension kept: it is attached to objects outside the selection\./);
    });
    await check("Space pans when nothing would turn", async () => {
      await open(two); await page.evaluate(() => { WaffleNavHost.select([]); WaffleNavHost.canvas().focus(); }); const before = await state();
      await page.keyboard.down("Space"); await frame(); const camera = () => page.evaluate(() => WaffleNavHost.view().camera().cx), from = await camera();
      await move([40, 20]); await page.mouse.down(); await page.mouse.move(...(await at([40, 20])).map(v => v + 60)); await page.mouse.up(); await page.keyboard.up("Space"); await frame();
      assert.deepEqual((await state()).items, before.items); assert.notEqual(await camera(), from, "the drag panned the view");
    });
    await check("the rotate key of every shortcut set turns two vias, and a dragged pair", async () => {
      for (const [preset, k] of [["altium", "Space"], ["classic", "Space"], ["kicad", "r"], ["allegro", "Control+r"], ["modern", "Meta+r"], ["rts", "Space"]]) {
        await page.evaluate(p => WaffleKeymap.setPreset(p), preset);
        await open(two); await key(k); assert.equal((await places())[0][0], 23, preset + " at rest");
        await open(two); await move([20, 20]); await page.mouse.down(); await move([22, 21]); await key(k); await move([25, 20]); await page.mouse.up(); await frame();
        const [a, b] = await places(); assert.equal(a[0], b[0], preset + " while dragging");
        await open(two); await GESTURES.paste.run([0, 0], k); const copies = (await places()).slice(2); assert.equal(copies.length, 2); assert.equal(copies[0][0], copies[1][0], preset + " while pasting");
      }
      await page.evaluate(() => WaffleKeymap.setPreset("altium"));
    });
    await check("the tracks of a part turned or flipped while dragged end on its pads, or are said to be left", async () => {
      const part = {...KINDS.component[0], id: "r", pinNets: {1: "A", 2: "B"}}, track = (id, net, points) => ({id, kind: "track", layer: "Top", width: .25, net, points});
      const tracks = [track("ta", "A", [[8, 20], [19, 20]]), track("tb", "B", [[21.5, 20], [34, 20]])];
      for (const [keys, follow, angle, side] of [[["Space"], true, 270], [["Space", "Space"], true, 180], [["Space", "Space", "Space"], true, 90], [["l"], false, 0, "Bottom"], [["l", "Space"], false, 270, "Bottom"], [["l", "l"], true, 0]]) {
        await open([part, ...tracks], ["r"]); await move([20, 20]); await page.mouse.down(); await move([21, 21]);
        for (const k of keys) await key(k);
        await move([24, 25]); await page.mouse.up(); await page.waitForFunction(() => !WaffleNavHost.drag());
        const ends = await page.evaluate(() => {
          const h = WaffleNavHost, d = h.doc(), part = d.items.find(i => i.id === "r"), def = h.defs().get(part.def), layer = n => WaffleLayers.padLayer(part, def.footprint.pads.find(p => p.number === n));
          return Waffle.pins(part, def, "pcb").map(p => ({at: p.at, layer: layer(p.number), tracks: d.items.filter(i => i.kind === "track" && i.net === part.pinNets[p.number])}));
        });
        const label = keys.join(" "), s = await state(), held = s.items.find(i => i.id === "r");
        assert.deepEqual([held.x, held.y, held.angle, held.layer], [24, 25, angle, side], label);
        for (const pad of ends) {
          const on = pad.tracks.some(t => t.layer === pad.layer && [t.points[0], t.points.at(-1)].some(q => Math.hypot(q[0] - pad.at[0], q[1] - pad.at[1]) < 1e-6));
          assert.equal(on, follow, label + ": " + JSON.stringify(pad));
        }
        if (!follow) { assert.match(s.status, /2 tracks left behind/, label); assert.deepEqual(s.items.filter(i => i.kind === "track"), tracks, label + ": what is left is untouched"); }
        assert.equal(s.steps, 1, label);
      }
    });
    await check("two joined parts turned or flipped while dragged keep the track between them", async () => {
      const part = (id, x, y, pinNets) => ({...KINDS.component[0], id, ref: id.toUpperCase(), x, y, pinNets}), track = (id, net, points) => ({id, kind: "track", layer: "Top", width: .2, net, points});
      const items = [part("r1", 20, 15, {1: "A", 2: "M"}), part("r2", 27, 18, {1: "M", 2: "B"}), track("m", "M", [[21.5, 15], [24, 15], [26, 18]]), track("a", "A", [[19, 15], [10, 15]]), track("b", "B", [[28.5, 18], [40, 18]])];
      const joined = () => page.evaluate(() => {
        const h = WaffleNavHost, d = h.doc(), out = {};
        for (const part of d.items.filter(i => i.kind === "part")) { const def = h.defs().get(part.def);
          for (const pin of Waffle.pins(part, def, "pcb")) { const layer = WaffleLayers.padLayer(part, def.footprint.pads.find(p => p.number === pin.number)), net = part.pinNets[pin.number];
            (out[net] ||= []).push(d.items.some(t => t.kind === "track" && t.net === net && t.layer === layer && [t.points[0], t.points.at(-1)].some(q => Math.hypot(q[0] - pin.at[0], q[1] - pin.at[1]) < 1e-6))); } }
        return out;
      });
      for (const keys of [[], ["Space"], ["Space", "Space"], ["l"], ["l", "Space"], ["l", "l"]]) {
        const label = keys.join(" ") || "no key", flipped = keys.filter(k => k === "l").length % 2 === 1;
        await open(items, ["r1", "r2"]); const before = (await state()).items; await move([20, 15]); await page.mouse.down(); await move([21, 16]);
        for (const k of keys) await key(k);
        await move([24, 20]); await page.mouse.up(); await page.waitForFunction(() => !WaffleNavHost.drag());
        const s = await state(); assert.deepEqual(await joined(), {A: [!flipped], M: [true, true], B: [!flipped]}, label);
        if (flipped) assert.match(s.status, /2 tracks left behind/, label);
        assert.equal(s.steps, 1, label); await act("undo"); assert.deepEqual((await state()).items, before, label + ": undo");
      }
    });
    await check("a track between dragged vias that cannot change layer is counted as left", async () => {
      const track = {id: "m", kind: "track", layer: "Inner 1", width: .2, net: "A", points: [[20, 15], [27, 18]]};
      await open([via("a", 20, {y: 15, net: "A"}), via("b", 27, {y: 18, net: "A"}), track], ["a", "b"], "Inner 2");
      await move([20, 15]); await page.mouse.down(); await move([21, 16]); await key("l"); await move([24, 20]); await page.mouse.up(); await page.waitForFunction(() => !WaffleNavHost.drag());
      const s = await state(); assert.match(s.status, /1 track left behind/); assert.deepEqual(s.items.find(i => i.id === "m"), track);
    });
    await check("a flip on the cursor says so, with the key that is bound", async () => {
      const held = async run => { await open(two); await act("copy"); await act("paste"); await page.waitForFunction(() => WaffleNavHost.tool() === "paste"); await move([30, 10]); await run(); const {status} = await state(); await page.keyboard.press("Escape"); return status; };
      assert.equal(await held(() => key("l")), "Flipped to the other side. Press L to flip it back.");
      await page.evaluate(() => WaffleKeymap.setBindings("flip-side", []));
      assert.equal(await held(() => act("flip-side")), "Flipped to the other side.");
      await page.evaluate(() => WaffleKeymap.resetCommand("flip-side"));
    });
    await check("W in the modern shortcut set leaves a selection held by Move selection in the hand", async () => {
      await page.evaluate(() => WaffleKeymap.setPreset("modern")); await open(two); await move([20, 20]); await act("move-selection");
      await page.waitForFunction(() => /click the reference point/.test(document.querySelector("#status").textContent)); await page.mouse.click(...await at([20, 20])); await page.waitForFunction(() => WaffleNavHost.drag()?.sticky); await key("w");
      const held = await page.evaluate(() => [WaffleNavHost.tool(), !!WaffleNavHost.drag()?.sticky]); await page.keyboard.press("Escape"); await page.evaluate(() => WaffleKeymap.setPreset("altium"));
      assert.deepEqual(held, ["select", true]);
    });
    await check("a layout block on the cursor turns, flips and places; the keys leave the board's own objects alone", async () => {
      await open([{...KINDS.component[0], id: "r"}, via("v", 24)], ["r"]);
      await page.evaluate(async () => { const h = WaffleNavHost, B = await WaffleLazy.need("WaffleBlocks"); h.project().layoutBlocks = [{...B.capture(h.doc(), h.defs(), [17, 17], [25, 23], "Cell"), id: "block-1"}]; });
      const before = (await state()).items;
      await act("blocks"); const row = page.getByRole("dialog", {name: "Layout blocks"}).locator(".ui-row").first(); await row.hover(); await row.getByRole("button", {name: "Place", exact: true}).click();
      await page.getByRole("button", {name: "Choose position"}).click(); await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
      await move([40, 20]); await key("Space"); await key("l"); await key("Delete");
      assert.deepEqual((await state()).items, before, "nothing on the board changed");
      await page.mouse.click(...await at([40, 20])); await frame();
      const s = await state(), [part, dot] = s.items.slice(2); assert.deepEqual(s.items.slice(0, 2), before); assert.equal(s.steps, 1);
      assert.equal(part.layer, "Bottom"); assert.deepEqual([part.x - 40, part.y - 20, part.angle], [-3, -3, 90]); assert.deepEqual([dot.x - 40, dot.y - 20], [-3, -7]);
    });
    await check("a rubber stamp keeps its turn for the next copy", async () => {
      await open(two); await act("rubber-stamp"); await page.waitForFunction(() => WaffleNavHost.tool() === "paste"); await move([30, 10]); await key("Space");
      for (const p of [[30, 10], [40, 10]]) { await move(p); await page.mouse.click(...await at(p)); await frame(); }
      await page.keyboard.press("Escape"); const all = await places(); assert.equal(all.length, 6); assert.equal(all[2][0], all[3][0]); assert.equal(all[4][0], all[5][0]);
    });
    await check("panning keeps the turn of what is on the cursor", async () => {
      await open(two); await act("copy"); await act("paste"); await page.waitForFunction(() => WaffleNavHost.tool() === "paste"); await move([30, 10]); await key("Space");
      await page.mouse.down({button: "middle"}); await page.mouse.move(700, 500); await page.mouse.up({button: "middle"}); await frame();
      await move([30, 10]); await page.mouse.click(...await at([30, 10])); await frame(); const all = await places(); assert.equal(all[2][0], all[3][0]);
    });
    await check("a copy dragged out by touch turns and flips on the way; the original stays", async () => {
      await open([{...KINDS.component[0], id: "r"}], ["r"]); const before = (await state()).items;
      await page.evaluate(() => WaffleLazy.need(["WaffleEditSelection", "WafflePastePlan"]));
      const touch = async (type, p) => { const [x, y] = await at(p); await page.evaluate(([type, x, y]) => WaffleNavHost.canvas().dispatchEvent(new PointerEvent(type, {bubbles: true, cancelable: true, pointerId: 9, pointerType: "touch", isPrimary: true, ctrlKey: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y})), [type, x, y]); await frame(); };
      await touch("pointerdown", [20, 20]); await touch("pointermove", [22, 22]); await page.waitForFunction(() => WaffleNavHost.drag()?.copy?.plan);
      await key("Space"); await key("l"); await touch("pointermove", [30, 25]); await touch("pointerup", [30, 25]); await page.waitForFunction(() => !WaffleNavHost.drag());
      const s = await state(); assert.deepEqual(s.items.slice(0, 1), before); assert.equal(s.items.length, 2); assert.equal(s.steps, 1);
      assert.deepEqual([s.items[1].x, s.items[1].y, s.items[1].angle, s.items[1].layer], [30, 25, 90, "Bottom"]);
    });
    await check("the 3D view turns and flips two components as the 2D board does, once, and keeps what it refuses", async () => {
      const r = (id, x, extra) => ({...KINDS.component[0], id, ref: id, x, ...extra}), pair = [r("R1", 20), r("R2", 27)], poses = s => s.items.map(i => [i.x, i.y, i.angle, i.layer, i.def === "d1"]);
      const open3D = async () => { await act("view-3d"); await page.waitForFunction(() => { const v = [...globalThis.Waffle3D?.viewers.values() || []][0]; return v?.stats && !v.pending(); }, null, {timeout: 60000}); await page.evaluate(() => WaffleLazy.need("WaffleView3DEdit")); await page.locator(".v3d-canvas").focus(); };
      const results = [];
      for (const in3D of [false, true]) {
        await open(pair); if (in3D) await open3D();
        for (const k of ["Space", "l"]) { if (k === "l" && !in3D) await act("flip-side"); else await key(k); results.push(await state()); }
        if (in3D) await act("view-2d");
      }
      assert.deepEqual(results.slice(2).map(poses), results.slice(0, 2).map(poses)); assert.deepEqual(results.map(r => r.steps), [1, 2, 1, 2]);
      await open([r("R1", 20, {locked: true})]); await open3D(); await key("Space"); await key("l"); const s = await state(); await act("view-2d");
      assert.equal(s.steps, 0); assert.equal(s.items[0].angle, 0);
    });
    for (const k of Object.keys(KEYS)) await check("a part and an arc track turned on the way, " + k + ": the arc stays true", async () => {
      await open([{...KINDS.component[0], id: "r"}, {...KINDS["arc track"][0], arc: {...arc, kind: "arc"}, id: "bend"}]);
      await GESTURES.drag.run([20, 20], k);
      const a = (await state()).items.find(i => i.id === "bend"); assert.notDeepEqual(a.arc.c, arc.c);
      for (const p of a.points) assert.ok(Math.abs(Math.hypot(p[0] - a.arc.c[0], p[1] - a.arc.c[1]) - arc.r) < 2e-3, "centre " + a.arc.c + ", point " + p);
    });
    // A tuned track, its record, and a part on each end (issue 621).
    const bumps = [[12, 20], [18, 20], [18, 18], [20, 18], [20, 20], [28, 20]], tuned = {id: "t", kind: "track", layer: "Top", width: .4, net: "S", points: bumps};
    const meander = {id: "m", kind: "single", net: "S", layer: "Top", width: .4, source: {origin: "waffle", trackId: "t", a: [12, 20], b: [28, 20]}, params: {}};
    const ends = [["R1", 11, {2: "S"}], ["R2", 29, {1: "S"}]].map(([id, x, pinNets]) => ({...KINDS.component[0], id, ref: id, x: x - (id === "R1" ? .5 : 0), pinNets}));
    const MOVES = {
      drag: ["t", async () => { await move([25, 20]); await page.mouse.down(); await move([26, 21]); await move([30, 24]); await page.mouse.up(); await frame(); }],
      "drag, turned on the way": ["t", async () => { await move([25, 20]); await page.mouse.down(); await move([26, 21]); await key("Space"); await move([30, 24]); await page.mouse.up(); await frame(); }],
      nudge: ["t", () => key("ControlOrMeta+ArrowRight")],
      "move object": ["t", async () => { await act("move-object"); for (const p of [[25, 20], [30, 24]]) { await move(p); await page.mouse.click(...await at(p)); await frame(); } }],
      "move object, turned on the way": ["t", async () => { await act("move-object"); await move([25, 20]); await page.mouse.click(...await at([25, 20])); await frame(); await key("Space"); await move([30, 24]); await page.mouse.click(...await at([30, 24])); await frame(); }],
      "drag of the parts on its ends": ["R1,R2", async () => { await move([10.5, 20]); await page.mouse.down(); await move([11.5, 21]); await move([15.5, 24]); await page.mouse.up(); await frame(); }]
    };
    const tuning = () => page.evaluate(() => JSON.parse(JSON.stringify(WaffleNavHost.doc().lengthTuning || null)));
    for (const [name, [selection, run]] of Object.entries(MOVES)) await check("a tuned track's meander goes along: " + name, async () => {
      const parts = selection !== "t", before = {meanders: [meander]};
      await open(parts ? [...ends, tuned] : [tuned], selection.split(","), "", {lengthTuning: before});
      const start = await state(); await run();
      const after = await state(), track = after.items.find(i => i.id === "t"), record = (await tuning()).meanders[0];
      assert.notDeepEqual(track.points, bumps); assert.equal(track.points.length, bumps.length, "moved whole");
      // The meander's two ends are the same points of the track as before.
      assert.deepEqual([record.source.a, record.source.b], [track.points[0], track.points[5]].map(p => p.map(v => +v.toFixed(6))));
      assert.equal(after.steps, start.steps + 1, "one undo step");
      await act("undo"); assert.deepEqual((await state()).items, start.items); assert.deepEqual(await tuning(), before, "undo takes the record back too");
      await act("redo"); assert.deepEqual((await tuning()).meanders[0], record);
    });
    // Only one end moves (issue 640): the record takes the line its bumps still stand on, so the meander can be removed.
    const long = [[12, 20], [22, 20], [22, 18], [24, 18], [24, 20], [25, 20], [25, 18], [26, 18], [26, 20], [28, 20]];
    for (const [name, points] of [["one part dragged", null], ["a corner typed or scripted", [[9, 17], ...long.slice(1)]], ["the track redrawn", [[11, 24], [29, 24]]]])
      await check("a tuned track's meander after one end moved: " + name, async () => {
        const before = {meanders: [meander]};
        await open([...ends, {...tuned, points: long}], ["R1"], "", {lengthTuning: before});
        await page.evaluate(() => WaffleLazy.need("WaffleLength"));
        const start = await state();
        if (points) await page.evaluate(points => { const t = WaffleNavHost.doc().items.find(i => i.id === "t"); WaffleNavHost.edit(() => { t.points = points; }, "Redraw", [t]); }, points);
        else { await move([10.5, 20]); await page.mouse.down(); await move([9.5, 18]); await move([8.5, 16]); await page.mouse.up(); await frame(); }
        const after = await state(), track = after.items.find(i => i.id === "t"), left = (await tuning())?.meanders;
        assert.notDeepEqual(track.points, long); assert.equal(after.steps, start.steps + 1, "one undo step");
        if (name === "the track redrawn") {
          assert.equal(left, undefined);
          await page.waitForFunction(() => /1 meander can no longer be retuned: its track was changed\./.test(document.querySelector("#status").textContent));
        } else {
          for (const end of [left[0].source.a, left[0].source.b]) assert.ok(track.points.some(p => Math.hypot(p[0] - end[0], p[1] - end[1]) < 1e-4), end + " on " + JSON.stringify(track.points));
          const plan = await page.evaluate(() => WaffleLength.removeMeanderPlan(WaffleNavHost.doc(), ["m"])), points = plan.modify[0].set.points;
          assert.deepEqual(plan.failed, []); assert.deepEqual([points[0], points.at(-1)], [track.points[0], track.points.at(-1)]); assert.ok(!points.some(p => p[1] === 18), "no bumps left");
        }
        await act("undo"); assert.deepEqual((await state()).items, start.items); assert.deepEqual(await tuning(), before, "undo takes the record back too");
        await act("redo"); assert.deepEqual((await state()).items, after.items); assert.deepEqual((await tuning())?.meanders, left);
      });
    await check("a tuned track's meander after a drag routed the track away: said, and undo brings it back", async () => {
      const line = (id, points) => ({...tuned, id, points}), before = {meanders: [{...meander, source: {...meander.source, a: [14, 20], b: [22, 20]}}]};
      await open([...ends, line("l", [[12, 20], [14, 20]]), line("t", [[14, 20], [17, 20], [17, 18], [19, 18], [19, 20], [22, 20]]), line("z", [[22, 20], [28, 20]])], ["R1"], "", {lengthTuning: before});
      const start = await state(); await move([10.5, 20]); await page.mouse.down(); await move([14, 16]); await move([22.5, 12]); await page.mouse.up(); await frame();
      const after = await state(); assert.ok(!after.items.some(i => i.id === "t"), "control: the re-route took the tuned track out");
      assert.equal((await tuning())?.meanders, undefined); assert.match(after.status, /1 meander can no longer be retuned: its track was changed\./);
      await act("undo"); assert.deepEqual((await state()).items, start.items); assert.deepEqual(await tuning(), before);
      await act("redo"); assert.deepEqual((await state()).items, after.items); assert.equal((await tuning())?.meanders, undefined);
    });
    // ---- Move leaves the tracks, Drag takes them along
    const grip = async (command, from = [20, 20]) => {
      await move(from); await act(command);
      if (command !== "move-object") await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
      await page.mouse.click(...await at(from)); await frame();
      if (command !== "move-object") await page.waitForFunction(() => WaffleNavHost.drag()?.sticky);
    };
    const drop = async p => { await move(p); await page.mouse.click(...await at(p)); await page.waitForFunction(() => !WaffleNavHost.drag()); await frame(); };
    const wired = [{...KINDS.component[0], id: "r", pinNets: {1: "A", 2: "B"}}, ...[["ta", "A", [[8, 20], [19, 20]]], ["tb", "B", [[21.5, 20], [34, 20]]]].map(([id, net, points]) => ({id, kind: "track", layer: "Top", width: .25, net, points}))];
    const sized = {...KINDS.dimension[0], id: "d", points: [[21.5, 20], [50, 20]], dimension: {...KINDS.dimension[0].dimension, offset: 3, refs: [{id: "r", local: [1.5, 0]}, {id: "far", at: [50, 20]}]}};
    for (const [command, leaves] of [["move-object", true], ["move-selection", true], ["drag-object", false], ["the mouse", false]]) await check(command + (leaves ? " leaves" : " takes along") + " the tracks of a part, in one step", async () => {
      const mouse = command === "the mouse", run = async (keys, end) => {
        if (mouse) { await move([20, 20]); await page.mouse.down(); await move([21, 21]); } else { await grip(command); await move([21, 21]); }
        const {status} = await state();
        for (const k of keys) await key(k);
        if (end) await end(); else if (mouse) { await move([24, 25]); await page.mouse.up(); await page.waitForFunction(() => !WaffleNavHost.drag()); await frame(); } else await drop([24, 25]);
        return status;
      };
      for (const [keys, pad] of [[[], [25.5, 25]], [["Space"], [24, 23.5]], [["l"], [22.5, 25]]]) {
        const label = keys.join() || "no key"; await open([...wired, via("far", 50), sized], ["r"]); const before = await state(), said = await run(keys), s = await state(), tracks = s.items.filter(i => i.kind === "track");
        const held = s.items.find(i => i.id === "r"); assert.deepEqual([held.x, held.y], [24, 25], label);
        assert.equal(s.steps, before.steps + 1, label + ": one undo step");
        assert.deepEqual(s.items.find(i => i.id === "d").points[0], pad, label + ": the attached dimension follows");
        if (leaves) { assert.deepEqual(tracks, wired.slice(1), label + ": the tracks stay"); assert.match(said, /^Move without tracks/); assert.doesNotMatch(s.status, /Re-routed/); }
        else if (!keys.includes("l")) assert.notDeepEqual(tracks, wired.slice(1), label + ": the tracks follow");
        await act("undo"); assert.deepEqual((await state()).items, before.items, label + ": undo");
      }
      await open(wired, ["r"]); await run([], async () => { await key("Escape"); if (mouse) await page.mouse.up(); });
      const s = await state(); assert.deepEqual(s.items, wired); assert.equal(s.steps, 0, "Escape leaves nothing behind");
    });
    await check("Move object takes up what a click selects: the whole group, nothing past a locked member, nothing the filter leaves out", async () => {
      const pair = [via("v", 20, {unionId: "u"}), via("w", 26, {unionId: "u"})], xs = s => s.items.map(i => [i.x, i.y].join());
      await open(pair, []); const before = await state(); await grip("move-object"); await move([21, 21]);
      assert.deepEqual(xs(await state()), ["21,21", "27,21"], "the objects move, not a ghost"); await drop([24, 25]);
      let s = await state(); assert.deepEqual([xs(s), s.steps], [["24,25", "30,25"], before.steps + 1]);
      assert.deepEqual(await page.evaluate(() => [WaffleNavHost.tool(), WaffleNavHost.selection()]), ["select", ["v", "w"]]);
      await act("undo"); assert.deepEqual((await state()).items, before.items);
      for (const [locked, said] of [["w", /^Grouped objects stay together\. .*locked/], ["v", /locked/]]) {
        await open(pair.map(i => ({...i, locked: i.id === locked})), []); await grip("move-object"); assert.match((await state()).status, said); await move([24, 25]);
        s = await state(); assert.deepEqual([xs(s), s.steps, await page.evaluate(() => WaffleNavHost.drag())], [["20,20", "26,20"], 0, null], locked + " locked"); await key("Escape");
      }
      await page.evaluate(() => WafflePCBEdit.setFilter("vias", false, "pcb"));
      try { await open(pair, []); await grip("move-object"); assert.equal(await page.evaluate(() => WaffleNavHost.drag()), null, "vias are filtered out"); await key("Escape"); }
      finally { await page.evaluate(() => WafflePCBEdit.setFilter("vias", true, "pcb")); }
      for (const [how, end] of [["Escape", () => key("Escape")], ["a right click", async () => { await page.mouse.click(...await at([24, 25]), {button: "right"}); await frame(); }], ["another tool", () => act("via")], ["Undo", () => act("undo")]]) {
        await open(pair, []); await grip("move-object"); await move([24, 25]); await end(); await page.waitForFunction(() => !WaffleNavHost.drag());
        s = await state(); assert.deepEqual([xs(s), s.steps], [["20,20", "26,20"], 0], how);
        if (how !== "Undo") assert.notEqual(await page.evaluate(() => WaffleNavHost.tool()), "move-object", how);
      }
    });
    await check("what is shown and predicted while Move selection holds a part is what the drop leaves", async () => {
      await page.evaluate(() => WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleGuides"]));
      const sorted = items => items.sort((a, b) => a.id < b.id ? -1 : 1), q = {...KINDS.component[0], id: "q", x: 30.2, y: 27.3};
      // The part snaps to q's lines, and once turned to other ones: at is where it lands (checked where the grid alone decides).
      for (const [k, to, at] of [["", [28.5, 27]], ["Space", [29.1, 25.1]], ["Space", [27.3, 23.2], [28.5, 23]], ["Space", [31.5, 23], [32.5, 23]], ["l", [30, 24]], ["l", [31.5, 23], [32.5, 23]]]) {
        const label = (k || "no key") + " at " + to; await open([...wired, via("far", 50), sized, k ? q : via("x", 30, {y: 27, net: "C"})], ["r"]); await page.evaluate(() => WaffleDRCView.run({}));
        const before = (await state()).items; await grip("move-selection", k ? [19, 20] : undefined); await move(to); if (k) await key(k);
        const shown = (await state()).items, ahead = await page.evaluate(() => { const h = WaffleNavHost, p = WaffleBoardEdit.afterDrop(h.drag(), h.doc(), h.project(), h.defs(), 64); return p && JSON.parse(JSON.stringify(p)); });
        if (!k) await page.waitForFunction(() => WaffleDRCView.violations(WaffleNavHost.doc().id).some(v => [v.id, v.otherId].includes("r") && [v.id, v.otherId].includes("x")));   // shown while it is held
        await page.mouse.down(); await page.mouse.up(); await page.waitForFunction(() => !WaffleNavHost.drag()); await frame();
        const {items} = await state(), was = new Map(before.map(i => [i.id, JSON.stringify(i)])), part = l => l.find(i => i.id === "r");
        assert.deepEqual(part(items), part(shown), label + ": shown"); if (at) assert.deepEqual([part(items).x, part(items).y], at, label);
        assert.deepEqual(ahead?.removed, [], label); assert.deepEqual(sorted(ahead.rows), sorted(items.filter(i => JSON.stringify(i) !== was.get(i.id))), label + ": predicted");
      }
    });
    await check("one click drops a held Move selection where the preview marks a violation under the pointer", async () => {
      await open([via("v", 20, {net: "A"}), via("x", 30, {net: "C"})], ["v"]); await page.evaluate(() => WaffleDRCView.run({}));
      await grip("move-selection"); await move([29, 20]); const [x, y] = await at([29, 20]);
      await page.waitForFunction(([x, y]) => WaffleDRCView.markerAt(WaffleNavHost.panes().find(p => p.canvas === WaffleNavHost.canvas()), x, y), [x, y]);
      await page.mouse.click(x, y); await frame(); const s = await state();
      assert.equal(await page.evaluate(() => !!WaffleNavHost.drag()), false, "nothing is held any more"); assert.deepEqual([s.items[0].x, s.items[0].y, s.steps], [29, 20, 1]);
    });

    // ---- the board seen from below: a turn and a side are the screen's
    const below = () => page.evaluate(() => { const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), flipped: true}); WaffleNavHost.redraw(); });
    const above = () => page.evaluate(() => { const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), flipped: false}); });
    // How far the only object (or the last) is turned on the screen, clockwise.
    const chip = {...KINDS.component[0], id: "r"}, angle = async () => (await state()).items.at(-1).angle || 0;
    const onScreen = async () => { const a = await angle(), rad = a * Math.PI / 180, [p, q] = [await at([30, 20]), await at([30 + Math.cos(rad), 20 + Math.sin(rad)])], zero = await at([31, 20]);
      const turn = Math.atan2(q[1] - p[1], q[0] - p[0]) - Math.atan2(zero[1] - p[1], zero[0] - p[0]); return Math.round(turn * 180 / Math.PI + 720) % 360; };
    for (const [name, gesture] of Object.entries(GESTURES)) await check("from below, Space and Shift+Space turn as on the screen: " + name, async () => {
      for (const [k, turn] of [["Space", 270], ["Shift+Space", 90]]) { await open([chip]); await below(); await gesture.run([20, 20], k); try { assert.equal(await onScreen(), turn, k); } finally { await above(); } }
    });
    await check("from below, the menu and a part being placed turn as on the screen; a typed angle does not", async () => {
      try {
        for (const [action, turn] of [["rotate", 90], ["rotate-cw", 90], ["rotate-ccw", 270]]) { await open([chip]); await below(); await act(action); assert.equal(await onScreen(), turn, action); }
        await open([chip]); await below(); await page.evaluate(() => { WaffleNavHost.placeDef(WaffleNavHost.defs().get("d1"), "pcb"); }); await move([40, 10]); await key("Space"); await page.mouse.click(...await at([40, 10])); await key("Escape");
        assert.equal((await state()).items.length, 2); assert.equal(await onScreen(), 270, "placing");
        await open([chip]); await below(); await page.evaluate(() => { WaffleNavHost.setField([...WaffleNavHost.doc().items], "angle", 30); }); await frame(); assert.equal(await angle(), 30, "typed");
      } finally { await above(); }
    });
    await check("from below, a pad being drawn turns as on the screen", async () => {
      try { for (const [flip, turn] of [[above, 270], [below, 90]]) { // anticlockwise, as a part turns
        await open([]); await flip(); await act("pcb-pad"); await move([40, 10]); await key("Space"); await page.mouse.click(...await at([40, 10])); await frame(); await key("Escape");
        assert.equal((await state()).items.length, 1); assert.equal(await angle(), turn);
      } } finally { await above(); }
    });
    await check("from below, align and the Align dialog go by the screen's sides", async () => {
      await page.evaluate(() => WaffleLazy.need(["WaffleGuides", "WaffleAltiumTools"]));
      const three = [via("a", 20, {y: 14}), via("b", 28, {y: 20}), via("c", 40, {y: 27})], xs = async () => (await places()).map(p => p[0]), ys = async () => (await places()).map(p => p[1]);
      try {
        for (const [flip, left, right] of [[above, 20, 40], [below, 40, 20]]) {
          for (const [action, x] of [["align-left", left], ["align-right", right]]) { await open(three); await flip(); await act(action); await page.waitForFunction(() => WaffleNavHost.undoSteps().history.length); assert.deepEqual(await xs(), [x, x, x], action); }
          for (const [action, y] of [["align-top", 14], ["align-bottom", 27]]) { await open(three); await flip(); await act(action); await page.waitForFunction(() => WaffleNavHost.undoSteps().history.length); assert.deepEqual(await ys(), [y, y, y], action); }
          await open(three); await flip(); await act("align-dialog"); const dialog = page.getByRole("dialog", {name: /Align/}); await dialog.getByRole("radio", {name: "Left"}).check(); await dialog.getByRole("button", {name: "Align", exact: true}).click(); await page.waitForFunction(() => WaffleNavHost.undoSteps().history.length); assert.deepEqual(await xs(), [left, left, left], "dialog");
        }
      } finally { await above(); }
    });
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);
    console.log("ok board transform: " + Object.keys(KINDS).length + " kinds × " + Object.keys(GESTURES).length + " gestures × rotate and flip, shared centre, locks, kept dimensions, pan, shortcut sets, 3D, Move and Drag, the board from below");
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error.message); process.exitCode = 1;});
}
