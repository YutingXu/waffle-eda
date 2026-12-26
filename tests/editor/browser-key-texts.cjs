"use strict";
// The keys that the texts name: in each key set, in a map with every key moved, with the corner keys exchanged and in the
// pseudo-locale, each tool is started, the keys in its status line are read, and each one pressed runs the command that the
// text named. No text shows a raw {id}. Edit > Rotate selection shows the key of what it runs.
// Run: node tests/editor/browser-key-texts.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const PADS = [["1", -1], ["2", 1]].map(([number, x]) => ({number, name: number, x, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}));
const DEF = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: PADS.map((p, k) => ({number: p.number, name: p.number, x: k * 10.16 - 5.08, y: 0})), shapes: [{kind: "path", points: [[-2.54, 0], [2.54, 0]]}]}, footprint: {pads: PADS, shapes: []}};
// What is started, and the clicks after which the text is read. ("tune": its keys work once a track is picked, and "mirror-x" names
// the one for a part in the hand.)
const STARTS = {
  pcb: [["route"], ["pcb-pad"], ["pcb-region", [30, 10]], ["pcb-region", [30, 10], [35, 10], [35, 14]], ["pcb-line", [30, 10]], ["pcb-pour-cutout", [30, 10]], ["polygon-pour", [30, 10]],
    ["pcb-arc-center", [30, 10], [34, 10]], ["pcb-arc-edge", [30, 10]], ["pcb-dim-linear", [30, 10], [36, 10]], ["tune"], ["net-click"], ["place"], ["flip-board"], ["mirror-x"], ["hud"], ["net-colours"], ["move-corner-mode"], ["route-follow"]],
  schematic: [["route"], ["route", [30, 10]], ["place"], ["sch-power"], ["sch-port"], ["sch-offsheet"], ["sch-directive-netclass"], ["select-physical"]]
};
const SETS = ["altium", "classic", "kicad", "vscode", "allegro", "modern", "rts", "moved", "exchanged", "en-XA"];

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [], failures = [], named = new Map();
    page.on("pageerror", e => errors.push(e.stack)); page.setDefaultTimeout(8000);
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePCBDrawUI", "WafflePCBEdit", "WaffleSchPlace", "WaffleLength", "WaffleLengthUI", "WaffleRouter", "WaffleKeymapPresets"]);
      // What each text named, as it was filled in, and what each key ran.
      const K = WaffleKeymap, {phrase, invoke} = K; globalThis.texts = []; globalThis.ran = [];
      K.phrase = (text, options) => { const said = phrase(text, options); if (said !== text) texts.push({text, said}); return said; };
      K.invoke = (binding, ...rest) => { ran.push(binding.id); return invoke(binding, ...rest); };
    });
    const run = (f, a) => page.evaluate(f, a), wait = (ms = 60) => page.waitForTimeout(ms);
    // Moves every key: first those of the commands with one, each to a function key of its own, the rest to sequences.
    const keys = set => run(set => {
      const K = WaffleKeymap, own = K.presets().some(p => p.id === set); K.resetAll(); K.setPreset(own ? set : "altium");
      WafflePrefs.set("routing.spaceCyclesCorner", set === "exchanged"); if (set === "en-XA") return WaffleI18n.setLocale(set).then(() => {}); if (set !== "moved") return;
      const mods = ["", "Shift+", "Ctrl+", "Alt+", "Ctrl+Shift+", "Ctrl+Alt+", "Alt+Shift+", "Ctrl+Alt+Shift+"], free = mods.flatMap(m => [2, 3, 4, 6, 7, 8, 9, 10].map(n => m + "F" + n));
      const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ", rest = [...letters].flatMap(a => [...letters].map(b => "Mod+Alt+Shift+F9 " + a + " " + b));
      const first = /^(rotate-|route-(bend|mode|back)|tool-prop|place-at|flip-|length-|hud|net-col|query-clear|select-net|view-2d|undo|mirror-|pan-hold|toggle-units|delete$)/, bindings = {};
      const list = K.commands().filter(c => !c.focus && c.id !== "escape" && K.bindingsFor(c.id).length).sort((a, b) => first.test(b.id) - first.test(a.id));
      for (const c of list) { const key = (first.test(c.id) && free.shift()) || rest.shift(); bindings[c.id] = K.bindingsFor(c.id).map(x => ({key, when: x.when})).slice(0, 1); }
      const wrong = K.importJSON(JSON.stringify({format: "atrium-keys", version: 1, preset: "altium", bindings})); if (wrong?.length) throw Error(String(wrong));
    }, set);
    const at = p => run(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [r.left + s[0], r.top + s[1]]; }, p);
    const click = async p => { await page.mouse.click(...await at(p)); await wait(); };
    const start = async (kind, [action, ...clicks]) => {
      await run(async ({kind, def}) => {
        const h = WaffleNavHost; for (let n = 0; n < 4; n++) h.executeKey("escape");
        document.querySelector("dialog[open]")?.close();
        const p = Waffle.project("Texts", [def]), d = p.documents.find(d => d.kind === kind), board = kind === "pcb"; d.grid = 1;
        d.items = [{id: "a", kind: "part", def: "r", ref: "R1", value: "", link: "a", x: 20, y: 20, angle: 0, pinNets: {}, ...(board && {layer: "Top"})}, ...(board ? [{id: "t", kind: "track", net: "A", layer: "Top", width: .25, points: [[5, 30], [55, 30]]}] : [{id: "j", kind: "junction", x: 40, y: 10}])];
        if (board) d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
        await h.replaceProject(p, {force: true, copy: true}); h.selectDocument(d.id); h.setTool("select"); h.view().restoreCamera({...h.view().camera(), cx: 30, cy: 20, scale: 14}); h.canvas().focus();
      }, {kind, def: DEF});
      await wait(); await page.mouse.move(...await at(clicks.at(-1) || [30, 14])); await run(() => { texts.length = 0; });
      if (action === "route-follow") await run(() => { WaffleNavHost.act("route"); WaffleNavHost.executeKey("route-follow"); });
      else if (action === "net-click") { await page.keyboard.down("ControlOrMeta"); await click([10, 30]); await page.keyboard.up("ControlOrMeta"); }
      else await run(({action, def}) => { if (action === "place") WaffleNavHost.placeDef(WaffleNavHost.project().library.find(d => d.id === def) || WaffleNavHost.defs().get(def), WaffleNavHost.doc().kind); else WaffleNavHost.act(action); }, {action: action === "tune" ? "length-tune" : action, def: "r"});
      await wait(120); for (const p of clicks) await click(p);
      // The commands of the text on show, and the key that it gave each.
      return run(() => {
        const said = document.querySelector("#status").textContent, K = WaffleKeymap;
        const t = texts.findLast(t => said === t.said); if (!t) return {said, named: []};
        return {said, named: [...new Set([...t.text.matchAll(/\{([\w:-]+)\}/g)].map(m => m[1]))].map(id => { const key = K.parts("{" + id + "}")[0].key; return {id, key, shown: key && said.includes(K.display(key))}; }).filter(x => x.key)};
      });
    };
    // Playwright's names for a key of the map.
    const press = async key => { for (const chord of key.split(" ")) { await page.keyboard.press(chord.replace("Mod+", "ControlOrMeta+").replace("Ctrl+", "Control+").replace(/(^|\+)([A-Z])$/, (all, plus, letter) => plus + letter.toLowerCase())); await wait(20); } };

    let pressed = 0;
    for (const set of SETS) {
      await keys(set);
      for (const [kind, starts] of Object.entries(STARTS)) for (const steps of starts) {
        const where = [set, kind, ...steps.map(String)].join(" "), {said, named: list} = await start(kind, steps);
        if (/\{[\w:-]+\}|\|/.test(said)) failures.push(where + ": raw text: " + said);
        if (set === "en-XA" && steps[0] === "mirror-x") assert.match(said, /Ṁîŕŕöŕ/, "the text is translated before its key is filled in");
        for (const {id, key, shown} of list) {
          named.set(kind + " " + steps.join(" "), true);
          if (!shown) { failures.push(where + ": " + id + " has " + key + ", which the text does not show: " + said); continue; }
          await start(kind, steps); if (steps[0] === "mirror-x") { await run(() => { WaffleNavHost.select(["a"], "a"); WaffleNavHost.act("move-object"); }); await click([20, 20]); await page.mouse.move(...await at([24, 22]), {steps: 3}); await wait(); }
          if (steps[0] === "tune") { await click([10, 30]); await page.mouse.move(...await at([35, 30]), {steps: 5}); await wait(100); } await run(() => { ran.length = 0; });
          await press(key); await wait(30); const did = await run(() => ran.slice()); pressed++;
          // (Mod+K, which begins Modern's sequences, opens Quick search at once.)
          if (did.at(-1) !== id) failures.push(where + ": " + key + " is named for " + id + " and runs " + (did.join() || "nothing") + ": " + said);
        }
      }
    }
    // In the hand, a part turns with the key that changes the corners of a junction: the text names it for the junction only.
    for (const set of SETS.slice(0, 7)) for (const [kind, object, key] of [["pcb", [20, 20], ""], ["schematic", [20, 20], ""], ["schematic", [40, 10], "Shift+Space"]]) {
      await keys(set); await start(kind, ["drag-object"]); await wait(200); await click(object); await page.mouse.move(...await at([object[0] + 4, object[1] + 2]), {steps: 3}); await wait();
      const [said, shown] = await run(key => { WaffleNavHost.act("move-corner-mode"); ran.length = 0; return [document.querySelector("#status").textContent, key && WaffleKeymap.display(key)]; }, key);
      if (!said.startsWith("Move corner mode: ") || (key ? !said.includes(shown + " cycles") : said.includes("cycles"))) failures.push([set, kind, object, said].join(" "));
      if (key) { await press(key); await wait(30); if (await run(() => ran.at(-1)) !== "move-corner-mode") failures.push([set, kind, object, key, "runs", await run(() => ran.join())].join(" ")); }
    }
    // The menu entry shows the key of what it runs, in the map as it is.
    await keys("moved"); await start("pcb", ["hud"]); await page.locator('.work-menu[data-menu="edit"] > summary').click();
    const [badge, key] = await run(() => { const n = document.querySelector('.work-menu[data-menu="edit"] [data-action="rotate-cw"]'); return [n.dataset.hint, WaffleKeymap.display(WaffleKeymap.hintKey("rotate-cw", "pcb"))]; });
    assert.ok(key && badge === key, "Rotate selection shows " + badge + ", not " + key);
    const silent = Object.entries(STARTS).flatMap(([kind, list]) => list.map(steps => kind + " " + steps.join(" "))).filter(x => !named.has(x));
    assert.deepEqual(failures, []); assert.deepEqual(silent, [], "these texts name no key"); assert.deepEqual(errors, []);
    console.log("PASS " + pressed + " keys named by the status texts of tools, in " + SETS.length + " key maps, each run the command they are named for.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
