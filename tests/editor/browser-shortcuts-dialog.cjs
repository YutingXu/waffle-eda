"use strict";
// The user's own keys in the Keyboard shortcuts dialog, with real keys and clicks: a recording ends when the user goes
// elsewhere, an import is checked and asked about before it replaces anything, a place is chosen from a menu, and what
// is wrong with a key is said in one sentence. Then the menus of an extension follow the same contexts as its keys.
// Run: node tests/editor/browser-shortcuts-dialog.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the cases whose name contains it.
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failed = [];
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, hasTouch: true, reducedMotion: "reduce"}), errors = [];
    page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(8000);
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WaffleKeymapEditor", "WaffleKeymapPresets", "WaffleExtensions", "WaffleViewer3D"].filter(n => WaffleLazy.modules().includes(n))));
    const keys = id => page.evaluate(id => WaffleKeymap.bindingsFor(id).map(b => b.key + (b.when ? " [" + b.when + "]" : "")), id);
    const row = id => page.locator('.keymap-dialog tr[data-command="' + id + '"]'), status = () => page.locator(".keymap-dialog .ui-status-text").textContent();
    const recorder = page.locator(".ui-shortcut-recorder"), search = page.locator(".keymap-dialog input[type=search]");
    const record = async id => { await row(id).hover(); await row(id).locator(".km-add").click(); await recorder.waitFor(); };
    // Each case starts from the set's own keys, in a dialog that has just been opened.
    const test = async (name, run, mac = false) => {
      if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
      try {
        await page.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close())); await page.waitForFunction(() => !document.querySelector(".keymap-dialog"));
        await page.evaluate(mac => { WaffleKeymap.setPlatform(mac ? "mac" : ""); WaffleKeymap.resetAll(); WaffleKeymap.setPreset("altium"); WaffleKeymap.open({}); }, mac);
        await search.waitFor(); await run();
      } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + e.message.split("\n").slice(0, 12).join("\n  ")); }
    };
    const none = async id => { assert.equal(await recorder.count(), 0, "the recorder is gone"); assert.deepEqual(await keys(id), await page.evaluate(id => { const own = WaffleKeymap.bindingsFor(id); return own.filter(b => b.source !== "user").map(b => b.key + (b.when ? " [" + b.when + "]" : "")); }, id), "nothing was recorded"); };

    await test("a recording ends when the search box is clicked", async () => {
      await record("toggle-units"); await search.click(); await page.keyboard.type("und"); await page.waitForTimeout(1500);
      assert.equal(await search.inputValue(), "und"); await none("toggle-units");
    });
    for (const [what, pick] of [["a category", () => page.locator('.km-cat[data-key="Edit"]')], ["a segment", () => page.locator(".keymap-dialog .ui-segmented > *", {hasText: /^All \(/})], ["an empty part of the dialog", () => page.locator(".keymap-dialog h2, .keymap-dialog h1").first()]])
      await test("a recording ends when " + what + " is clicked", async () => {
        await record("toggle-units"); await page.keyboard.press("j"); await pick().click(); await page.keyboard.press("k"); await page.waitForTimeout(1500); await none("toggle-units");
      });
    await test("one click goes from a recording to the next", async () => {
      // (The next one stands below as well as above: the row of the first goes only after the press.)
      for (const [from, to] of [["toggle-units", "save"], ["save", "undo"]]) {
        await record(from); const own = await keys(from); await row(to).hover(); await row(to).locator(".km-add").click({delay: 110});
        assert.equal(await page.locator('.keymap-dialog tr[data-more="' + to + '"] .ui-shortcut-recorder').count(), 1, to); assert.equal(await recorder.count(), 1);
        await page.keyboard.press("F9"); await page.keyboard.press("Enter");
        assert.ok((await keys(to)).includes("F9")); assert.deepEqual(await keys(from), own);
      }
    });
    await test("Escape ends a recording and keeps the dialog", async () => {
      await record("toggle-units"); await page.keyboard.press("Escape"); await none("toggle-units"); assert.ok(await search.isVisible());
    });

    // An import: a file that is no key map changes nothing, and one that is asks before it replaces the user's keys.
    const load = async (text, answer) => {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".keymap-dialog").getByRole("button", {name: "Import…"}).click()]);
      await chooser.setFiles({name: "keys.json", mimeType: "application/json", buffer: Buffer.from(text)});
      if (answer) await page.locator("dialog[open]").last().getByRole("button", {name: answer, exact: true}).click({timeout: 3000});
      await page.waitForTimeout(150);
    };
    const file = JSON.stringify({format: "atrium-keys", version: 1, preset: "kicad", bindings: {undo: [{key: "F8"}]}});
    for (const [what, text] of [["{}", "{}"], ["a theme", JSON.stringify({name: "Dark", type: "dark", colors: {"editor.background": "#000"}, tokenColors: []})], ["a list", "[]"], ["another format", JSON.stringify({format: "atrium-prefs", bindings: {}})]])
      await test("importing " + what + " keeps the custom keys", async () => {
        await page.evaluate(() => { WaffleKeymap.setPreset("classic"); WaffleKeymap.addBinding("save", "F9"); }); await load(text);
        assert.ok((await keys("save")).includes("F9")); assert.equal(await page.evaluate(() => WaffleKeymap.preset()), "classic"); assert.match(await status(), /^Import failed: This is not a Waffle key map\./);
      });
    await test("an import over custom keys asks first", async () => {
      await page.evaluate(() => WaffleKeymap.addBinding("save", "F9"));
      await load(file, "Cancel"); assert.ok((await keys("save")).includes("F9")); assert.equal(await page.evaluate(() => WaffleKeymap.preset()), "altium");
      await load(file, "Import"); assert.ok(!(await keys("save")).includes("F9")); assert.deepEqual(await keys("undo"), ["F8"]); assert.equal(await page.evaluate(() => WaffleKeymap.preset()), "kicad");
    });
    await test("an import with no custom keys does not ask", async () => { await load(file); assert.deepEqual(await keys("undo"), ["F8"]); });
    await test("a settings file without a key map in it leaves the keys alone and says so", async () => {
      const r = await page.evaluate(() => { WaffleKeymap.addBinding("save", "F9"); return WafflePrefs.importSettings({format: "atrium-settings", version: 1, prefs: {}, keymap: {}}); });
      assert.ok((await keys("save")).includes("F9")); assert.match(r.skipped.join(), /key map/); assert.ok(!r.applied.includes("key map"));
    });

    await test("a run of new commands draws the list once, and the user's own change at once", async () => {
      const r = await page.evaluate(async () => {
        const row = () => document.querySelector('.keymap-dialog tr[data-command="toggle-units"]'), first = row(), out = {};
        const all = Array.from({length: 20}, (_, i) => WaffleKeymap.registerCommand({id: "test.run-" + i, title: "Run " + i, defaultKeys: ["Mod+Alt+Shift+F" + (i % 12 + 1)]}));
        out.held = row() === first; await new Promise(done => setTimeout(done, 400));
        out.drawn = row() !== first && !!document.querySelector('.keymap-dialog tr[data-command="test.run-19"]');
        const second = row(); WaffleKeymap.addBinding("toggle-units", "F9"); out.own = row() !== second;
        all.forEach(c => c.dispose()); return out;
      });
      assert.deepEqual(r, {held: true, drawn: true, own: true});
    });
    await test("Import all settings asks once before it replaces custom keys", async () => {
      const text = JSON.stringify({format: "atrium-settings", version: 1, prefs: {"pcb.snapRadius": 17}, keymap: JSON.parse(file)});
      const settings = async (own, answer) => {
        await page.evaluate(own => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); WaffleKeymap.resetAll(); WaffleKeymap.setPreset("altium"); if (own) WaffleKeymap.addBinding("save", "F9"); WafflePrefs.reset(["pcb.snapRadius"]); }, own); await page.evaluate(() => WafflePrefs.open("general"));
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", {name: "Import all settings…"}).click()]); await chooser.setFiles({name: "set.json", mimeType: "application/json", buffer: Buffer.from(text)});
        const question = page.locator("dialog[open]").filter({hasText: "Your custom shortcuts and the key preset are replaced"}); if (answer) { await question.getByRole("button", {name: answer, exact: true}).click(); await question.waitFor({state: "detached"}).catch(() => {}); } await page.waitForTimeout(200); assert.equal(await question.count(), 0, "asked once at most");
        assert.equal(await page.evaluate(() => WafflePrefs.get("pcb.snapRadius")), 17, "the other settings are imported"); return page.evaluate(() => [WaffleKeymap.preset(), document.querySelector("dialog[open]").textContent]);
      };
      let [preset, said] = await settings(true, "Cancel"); assert.equal(preset, "altium"); assert.ok((await keys("save")).includes("F9")); assert.match(said, /skipped key map \(your shortcuts are kept\)/);
      [preset, said] = await settings(true, "Import"); assert.equal(preset, "kicad"); assert.deepEqual(await keys("undo"), ["F8"]); assert.match(said, /Imported set\.json: [^·]*key map/);
      [preset] = await settings(false); assert.equal(preset, "kicad");
    });
    await test("what a held modifier key opens closes when its key-up is lost", async () => {
      const lose = how => page.evaluate(how => { if (how === "blur") return dispatchEvent(new Event("blur")); Object.defineProperty(document, "hidden", {configurable: true, value: true}); document.dispatchEvent(new Event("visibilitychange")); delete document.hidden; }, how);
      const at = () => page.evaluate(() => WaffleNavHost.doc().kind), switcher = page.locator(".vsk-switch"), next = () => page.locator('.work-menu[data-menu="window"] [data-action="doc-next"]');
      await page.evaluate(async () => { document.querySelectorAll("dialog[open]").forEach(d => d.close()); await WaffleLazy.need("WaffleVSKeys"); const h = WaffleNavHost; for (const kind of ["schematic", "pcb"]) h.selectDocument(h.project().documents.find(d => d.kind === kind).id); h.canvas().focus(); });
      for (const how of ["blur", "hidden page"]) {
        const was = await at(); await page.keyboard.down("Control"); await lose(how); await page.locator('.work-menu[data-menu="window"] > summary').click(); await next().evaluate(n => n.click()); await page.waitForTimeout(200);
        assert.equal(await switcher.count(), 0, how + ": the switcher stays open"); assert.notEqual(await at(), was, how + ": the menu entry goes to the next document"); await page.keyboard.up("Control");
        // Open when the window is left, it closes without a switch.
        const here = await at(); await page.keyboard.down("Control"); await page.evaluate(() => WaffleNavHost.act("doc-next")); await switcher.waitFor(); await lose(how); await switcher.waitFor({state: "detached"}); assert.equal(await at(), here); await page.keyboard.up("Control"); assert.equal(await at(), here);
      }
    });

    // Where a shortcut works: a menu of places, in the row of each shortcut.
    const keyed = (id, key) => page.locator(`.keymap-dialog tr[data-shortcut^="${id}\\a ${key}\\a "]`), shortcut = (id, n) => page.locator(`.keymap-dialog tr:is([data-command="${id}"],[data-more="${id}"])`).nth(n), place = r => r.locator("[data-key=where]"), menu = page.locator(".nav-menu.action-menu");
    const choose = async (r, name) => { await place(r).click(); await menu.getByRole("menuitemradio", {name, exact: true}).click(); }, stored = () => page.evaluate(() => WaffleKeymap.exportJSON());
    const focused = () => page.evaluate(() => { const a = document.activeElement; return [a.closest("tr")?.querySelector(".ui-shortcut-edit")?.textContent, a.dataset.key || a.className]; });
    await test("a place is chosen by key: the finer rule stays, the keyboard stays in the row, and the old place leaves no trace", async () => {
      const before = await stored(), r = keyed("route", "Ctrl+W"), was = (await place(r).focus(), await focused());
      await page.keyboard.press("Enter"); await menu.waitFor(); assert.deepEqual(await menu.getByRole("menuitemradio").allTextContents(), ["Everywhere", "Schematics", "Boards", "3D view"]);
      assert.equal(await menu.locator("[aria-checked=true]").textContent(), "Boards"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
      assert.ok((await keys("route")).includes("Ctrl+W [schematic && !routing]")); assert.match(await status(), /Route: Control\+W now works on schematics\./); assert.deepEqual(await focused(), was);
      await choose(r, "Boards"); assert.match(await status(), /^Route: Control\+W now works on boards\.$/); assert.equal(await stored(), before); assert.deepEqual(await focused(), was);
    });
    await test("a moved shortcut stays in view until the filter changes", async () => {
      const select = page.locator(".keymap-dialog .ui-sheet-toolbar select"), count = () => page.locator('.keymap-dialog tr:is([data-command="route"],[data-more="route"])').count();
      assert.deepEqual(await select.locator("option").allTextContents(), ["All places", "Schematics", "Boards", "3D view"]);
      await select.selectOption("pcb"); assert.equal(await row("undo").count(), 1, "what works everywhere is listed"); assert.equal(await row("start-wire").count(), 0); assert.match(await status(), /on boards, including/); const n = await count();
      await choose(shortcut("route", 0), "Schematics"); assert.equal(await count(), n); await choose(shortcut("route", 0), "Boards"); await choose(shortcut("route", 0), "Schematics");
      await select.selectOption("view3d"); await select.selectOption("pcb"); assert.equal(await count(), n - 1);
      await choose(shortcut("route", 0), "Schematics"); assert.equal(await count(), n - 1); await search.fill("route"); await page.waitForTimeout(150); assert.equal(await count(), n - 2, "a search is another filter");
    });
    await test("a command that stays in view shows the shortcuts it has elsewhere", async () => {
      await page.evaluate(() => WaffleKeymap.setBindings("toggle-units", [{key: "Q", when: "schematic"}, {key: "F9", when: "pcb"}])); await page.locator(".keymap-dialog .ui-sheet-toolbar select").selectOption("pcb");
      await row("toggle-units").locator(".ui-chip-remove").click(); assert.match(await row("toggle-units").textContent(), /Q.*Schematics/);
    });
    await test("the place that is ticked changes nothing, and two rows that become one keep the keyboard", async () => {
      await page.evaluate(() => { WaffleKeymap.addBinding("undo", "F8", "view3d"); WaffleKeymap.setBindings("toggle-units", [{key: "F9", when: "pcb"}, {key: "F9", when: "schematic"}]); });
      const before = await stored(); await choose(shortcut("undo", 1), "3D view"); assert.equal(await stored(), before); assert.doesNotMatch(await status(), /now works/);
      await choose(shortcut("toggle-units", 0), "Boards"); assert.deepEqual(await keys("toggle-units"), ["F9 [pcb]"]); assert.ok(await place(row("toggle-units")).evaluate(n => n === document.activeElement));
    });
    await test("a key that stands in for another has its place from there", async () => {
      await page.evaluate(async () => { await WaffleLazy.need("WafflePrefs"); WafflePrefs.set("routing.spaceCyclesCorner", true); });
      const r = shortcut("route-bend", 1); assert.equal(await r.locator(".km-place > :first-child").textContent(), "Boards"); assert.equal(await place(r).count(), 0); assert.match(await r.locator(".km-place").getAttribute("data-tooltip"), /stands in for Space\.$/); assert.equal(await place(shortcut("route-bend", 0)).count(), 1);
      await page.evaluate(() => WafflePrefs.reset(["routing.spaceCyclesCorner"]));
    });
    await test("the × of a long shortcut and the end of a long recording are in view in a narrow window", async () => {
      await page.setViewportSize({width: 850, height: 700});
      try {
        await page.evaluate(() => { WaffleKeymap.setPreset("modern"); WaffleKeymap.addBinding("save", "Ctrl+Alt+Shift+K Ctrl+Alt+Shift+S"); });
        for (const r of [row("grid"), shortcut("save", 1)]) await r.locator(".ui-chip-remove").click({trial: true});
        assert.match(await shortcut("save", 1).locator(".ui-shortcut-edit").getAttribute("data-tooltip"), /^Control\+Alt\+Shift\+K, then Control\+Alt\+Shift\+S\n/);
        for (const width of [681, 770, 929]) { await page.setViewportSize({width, height: 700}); await record("undo"); assert.ok(await recorder.evaluate(n => n.scrollWidth <= n.clientWidth), "the hints are whole at " + width); await page.keyboard.press("Escape"); } await page.setViewportSize({width: 850, height: 700});
        await record("undo"); for (const k of ["Control+k", "Control+Alt+Shift+U"]) await page.keyboard.press(k);
        const [box, last] = await recorder.evaluate(n => [n, [...n.querySelectorAll(":scope > span .ui-shortcut-cap")].at(-1)].map(x => { const r = x.getBoundingClientRect(); return [r.left, r.right]; })); assert.ok(last[0] > box[0] && last[1] < box[1], "the last key shows");
        assert.equal(await page.locator('.keymap-dialog tr[data-state="recording"]').evaluate(n => n.getBoundingClientRect().height), 36);
      } finally { await page.setViewportSize({width: 1440, height: 900}); }
    });
    await test("a place chosen while a key is recorded is saved with it, as one change", async () => {
      await record("route"); const r = page.locator('.keymap-dialog tr[data-state="recording"]'), height = () => r.evaluate(n => n.getBoundingClientRect().height); assert.equal(await r.getAttribute("data-more"), "route"); assert.equal(await height(), 36);
      // Without a key yet, the recorder gets the keyboard back and the place is kept.
      await choose(r, "Schematics"); assert.ok(await recorder.evaluate(n => n === document.activeElement)); await page.keyboard.press("Control+j"); assert.equal(await height(), 36);
      await place(r).click(); await menu.waitFor(); await page.waitForTimeout(1500); assert.equal(await recorder.count(), 1, "an open menu stops the clock"); assert.ok(!(await keys("route")).some(k => /\+J/.test(k)));
      const revision = await page.evaluate(() => WaffleKeymap.revision); await menu.getByRole("menuitemradio", {name: "Boards"}).click(); await recorder.waitFor({state: "detached"});
      assert.ok((await keys("route")).includes("Mod+J [pcb]")); assert.equal(await page.evaluate(() => WaffleKeymap.revision), revision + 1); assert.match(await status(), /Route: Control\+J, on boards\./); assert.match((await focused()).join(), /J.*,where$/);
      await record("save"); await page.keyboard.press("Control+Alt+9"); await place(r).click(); await menu.waitFor(); await page.keyboard.press("Escape"); await recorder.waitFor({state: "detached"}); assert.ok((await keys("save")).includes("Mod+Alt+9"), "closing the menu saves too");
      await record("save"); await page.keyboard.press("F9"); await place(r).click(); await menu.waitFor(); await place(r).click(); await recorder.waitFor({state: "detached"}); assert.ok((await keys("save")).includes("F9"), "so does its own button");
      await record("save"); await page.keyboard.press("F8"); await place(r).hover(); await page.mouse.down(); await page.waitForTimeout(1500); assert.equal(await recorder.count(), 1, "a press on it stops the clock"); await page.mouse.move(5, 5); await page.mouse.up(); await recorder.waitFor({state: "detached"}); assert.ok((await keys("save")).includes("F8"), "released elsewhere, the clock goes on");
    });
    await test("the place that is ticked changes nothing while a key is recorded, also after another one", async () => {
      for (const picks of [[], ["Schematics"], ["Boards", "Schematics"]]) {
        await page.evaluate(() => WaffleKeymap.resetAll()); const r = keyed("zoom-in", "+"); await r.locator(".ui-shortcut-edit").click(); await recorder.waitFor();
        for (const name of picks) await choose(page.locator('.keymap-dialog tr[data-state="recording"]'), name);
        await page.keyboard.press("F8"); await page.keyboard.press("Enter"); await recorder.waitFor({state: "detached"}); assert.deepEqual((await keys("zoom-in")).filter(k => /F8/.test(k)), ["F8 [!pcb]"], "chosen: " + picks);
      }
    });
    await test("a press elsewhere ends a recording whose menu is open, and does what it says", async () => {
      await record("library"); await place(page.locator('.keymap-dialog tr[data-state="recording"]')).click(); await menu.waitFor();
      const add = row("route").locator(".km-add"); await row("route").hover(); const b = await add.boundingBox(); // (a row above the menu, which covers the ones below)
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, {delay: 110});
      await page.waitForTimeout(100); assert.equal(await recorder.count(), 1); assert.equal(await page.locator('.keymap-dialog tr[data-state="recording"]').getAttribute("data-more"), "route");
    });
    await test("the widest place comes first, in every category and command, and a row that is changed keeps its seat until the filter changes", async () => {
      const all = () => page.locator(".km-table").evaluate(t => {
        const wide = ["Everywhere", "Schematics", "Boards", "3D view"], of = tr => { const n = tr.querySelector(".km-place > :first-child,.km-ctx-static"), i = wide.indexOf(n?.textContent ?? "Everywhere"); return i < 0 ? 4 : i; }, out = [];
        for (const tr of t.querySelectorAll("tbody tr")) if (tr.matches(".km-group")) out.push([]); else if (tr.dataset.more) out.at(-1).at(-1).push(of(tr)); else out.at(-1).push([of(tr)]);
        return out;
      }), up = list => list.every((x, i) => !i || list[i - 1] <= x);
      for (const mode of [/^Bound/, /^All \(/]) { await page.locator(".keymap-dialog .ui-segmented > *", {hasText: mode}).click();
        for (const set of await page.evaluate(() => WaffleKeymap.presets().map(p => p.id))) { await page.locator(".keymap-dialog header select,.keymap-dialog .ui-dialog-head select").first().selectOption(set); for (const group of await all()) { assert.ok(up(group.map(c => c[0])), set + ": commands"); assert.ok(group.every(up), set + ": shortcuts"); } } }
      await page.evaluate(() => WaffleKeymap.setPreset("altium")); await search.fill("zoom"); await row("save").waitFor({state: "detached"}); const ids = () => page.locator(".keymap-dialog tr[data-command]").evaluateAll(a => a.map(n => n.dataset.command)), seats = () => page.locator(".keymap-dialog tr[data-shortcut]").evaluateAll(a => a.map(n => n.dataset.shortcut.split("\n").slice(0, 2).join())), was = [await ids(), await seats()];
      await choose(keyed("zoom-in", "Mod+="), "Boards"); assert.deepEqual([await ids(), await seats()], was); await search.fill(""); await row("save").waitFor(); await search.fill("zoom"); await row("save").waitFor({state: "detached"}); assert.notDeepEqual(await seats(), was[1]); await page.evaluate(() => WaffleKeymap.resetAll());
      // A key that the command has already moves nothing, and a whole other map is sorted at once.
      await search.fill(""); await row("save").waitFor(); const before = await seats(); await record("zoom-in"); await page.keyboard.press("Control+="); await page.keyboard.press("Enter"); await page.waitForTimeout(100); assert.deepEqual(await seats(), before); assert.match(await status(), /^Zoom in has .+ already\.$/);
      await record("select-net"); await page.keyboard.press("s"); await page.keyboard.press("n"); await page.keyboard.press("Enter"); await page.waitForTimeout(100); assert.deepEqual(await seats(), before, "also where Waffle's own has a finer rule");
      await load(JSON.stringify({format: "atrium-keys", version: 1, preset: "kicad", bindings: {}})); await page.waitForTimeout(150); for (const group of await all()) assert.ok(up(group.map(c => c[0])) && group.every(up), "after an import");
    });
    await test("of two keys of the user the one with the smaller place wins there, and both rows say so without a conflict", async () => {
      await page.evaluate(() => { WaffleKeymap.addBinding("save", "F11", ""); WaffleKeymap.addBinding("undo", "F11", ""); }); assert.equal(await page.locator('.keymap-dialog tr[data-state="conflict"]').count(), 2);
      await choose(keyed("undo", "F11"), "Boards"); assert.match(await status(), /^Undo: F11 now works on boards\. Elsewhere, F11 runs Save project\.$/); assert.equal(await page.locator('.keymap-dialog tr[data-state="conflict"]').count(), 0);
      assert.match(await keyed("save", "F11").locator(".ui-shortcut-edit").getAttribute("aria-description"), /^On boards, F11 runs Undo first\.$/);
      // A key that hides one of Waffle's own is a conflict, also in a smaller place.
      await page.evaluate(() => { WaffleKeymap.resetAll(); WaffleKeymap.addBinding("toggle-units", "Mod+Z", "pcb"); }); await page.waitForTimeout(100); assert.deepEqual(await page.locator('.keymap-dialog tr[data-state="conflict"]').evaluateAll(a => a.map(n => n.dataset.command || n.dataset.more)), ["undo", "toggle-units"]);
    });
    await test("a new key takes the finer rule that Waffle's own keys of the command share, and says so", async () => {
      await record("route-via"); await page.keyboard.press("Control+j"); await page.keyboard.press("Enter"); await page.waitForTimeout(100);
      assert.ok((await keys("route-via")).includes("Mod+J [routing]")); assert.match(await status(), /Add via while routing: Control\+J, on boards, while routing\./); assert.match(await shortcut("route-via", 1).locator(".km-place").getAttribute("data-tooltip"), /^On boards, while routing\n/);
      await page.locator(".keymap-dialog .ui-segmented > *", {hasText: /^All \(/}).click(); await record("route-width-prev"); await page.keyboard.press("Shift+Q"); await page.keyboard.press("Enter"); assert.deepEqual(await keys("route-width-prev"), ["Shift+Q [routing]"], "another set's rule, where this one has no key");
    });
    await test("an imported condition works, reads Custom and is exported unchanged, and a place replaces it", async () => {
      const typed = "pcb && tool == via"; await page.evaluate(() => WaffleKeymap.resetAll()); await load(JSON.stringify({format: "atrium-keys", version: 1, preset: "altium", bindings: {save: [{key: "F9", when: typed}], undo: [{key: "F8", when: "pcb"}]}}));
      assert.equal(await place(row("save")).textContent(), "Custom"); assert.equal(await place(row("undo")).textContent(), "Boards"); assert.deepEqual(JSON.parse(await stored()).bindings.save, [{key: "F9", when: typed}]);
      assert.match(await row("save").locator(".km-place").getAttribute("data-tooltip"), /^On boards, with the Via tool\npcb && tool == via$/);
      assert.deepEqual(await page.evaluate(() => ["via", "select"].map(tool => WaffleKeymap.resolve("F9", WaffleKeymap.stateOf({kind: "pcb", tool, canvas: true})))), ["save", null]);
      await choose(row("save"), "Schematics"); assert.deepEqual(await keys("save"), ["F9 [schematic]"]);
    });
    await test("the words of places and finer rules are found", async () => {
      await search.fill("while length tuning"); await page.waitForTimeout(150); assert.equal(await row("length-gap-up").count(), 1); await search.fill("saved views"); await page.waitForTimeout(150); assert.equal(await row("views-rename").locator(".km-where").textContent(), "Saved views"); assert.equal(await place(row("views-rename")).count(), 0);
      await search.fill("editor"); await page.waitForTimeout(150); assert.equal(await row("undo").count(), 0, "a tooltip's sentences are not searched"); await search.fill("saved views"); await page.waitForTimeout(150);
      await record("views-rename"); await page.keyboard.press("F9"); await page.keyboard.press("Enter"); assert.deepEqual(await keys("views-rename"), ["F2", "F9"], "a list's command takes a key too");
    });
    await test("a place reads the same with and without a menu, and a screen reader gets its whole rule from both", async () => {
      await page.evaluate(() => WaffleKeymap.setPreset("kicad"));
      const places = await page.locator(".km-place").evaluateAll(all => all.map(n => { const own = n.firstChild, css = getComputedStyle(own), b = own.matches("button"); return {menu: b, face: [css.fontSize, css.fontWeight, css.color].join(), list: !b && n.children.length < 2, same: (b ? own.ariaDescription : n.lastChild.textContent) === (n.dataset.tooltip || n.title)}; }));
      assert.ok(places.some(x => x.menu) && places.some(x => !x.menu && !x.list)); assert.equal(new Set(places.map(x => x.face)).size, 1, "one size, weight and colour"); assert.deepEqual(places.filter(x => !x.same && !x.list), []);
      // At rest a row shows no controls; the row in use shows its own.
      const shown = async id => row(id).evaluate(tr => [".ui-chip-remove", ".km-place .icon", ".km-add"].map(q => { let n = tr.querySelector(q), o = 1; for (; n !== tr; n = n.parentElement) o *= getComputedStyle(n).opacity; return o; }));
      await search.hover(); assert.deepEqual(await shown("save"), [0, 0, 0]); await row("save").hover(); assert.deepEqual(await shown("save"), [1, 1, 1]); await search.hover(); await row("save").locator(".ui-shortcut-edit").focus(); assert.deepEqual(await shown("save"), [1, 1, 1]);
      await place(row("save")).click(); await menu.waitFor(); await menu.getByRole("menuitemradio").first().hover(); assert.deepEqual(await shown("save"), [1, 1, 1], "while its menu is open"); await page.keyboard.press("Escape");
      const r = page.locator('.keymap-dialog tr[data-shortcut="pan\\a H\\a !pcb && !schematic"]'); assert.equal(await r.locator(".km-place > :first-child").textContent(), "Drawings and panels"); assert.equal(await place(r).count(), 0);
      // In a narrow window its words end in an ellipsis, within the cell, and words that do not show never scroll the dialog.
      await page.setViewportSize({width: 700, height: 700});
      try {
        const cell = await r.locator(".km-place").evaluate(n => { const own = n.firstChild; return [n.scrollWidth <= n.clientWidth, own.scrollWidth > own.clientWidth, getComputedStyle(own).textOverflow]; }); assert.deepEqual(cell, [true, true, "ellipsis"]);
        const moved = await page.locator(".keymap-dialog").evaluate(d => { d.querySelectorAll(".visually-hidden").forEach(n => n.scrollIntoView()); return [d.scrollWidth - d.clientWidth, d.scrollHeight - d.clientHeight, d.scrollLeft, d.scrollTop]; }); assert.deepEqual(moved, [0, 0, 0, 0]);
      } finally { await page.setViewportSize({width: 1440, height: 900}); }
    });
    await test("nothing is cut beside free space, in any set", async () => {
      try {
        for (const [width, parts] of [[1280, ".ui-row-title,.ui-shortcut-edit,.km-place > :first-child"], [680, ".ui-row-title,.km-place > :first-child"]]) for (const set of await page.evaluate(() => WaffleKeymap.presets().map(p => p.id))) {
          await page.setViewportSize({width, height: 800}); await page.evaluate(set => WaffleKeymap.setPreset(set), set); await page.waitForTimeout(50);
          assert.deepEqual(await page.locator(".km-table").evaluate((t, parts) => [...t.querySelectorAll(parts)].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.textContent), parts), [], set + " at " + width);
        }
      } finally { await page.setViewportSize({width: 1440, height: 900}); }
    });
    await test("the first tap after the mouse does not press a × that could not be seen, and the next one does", async () => {
      const tap = async id => { const b = await row(id).locator(".ui-chip-remove").boundingBox(); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); await page.waitForTimeout(100); return (await keys(id)).length; };
      await page.mouse.move(5, 5); await page.mouse.move(8, 9); const had = (await keys("save")).length, cut = (await keys("cut")).length;
      assert.equal(await tap("save"), had); assert.equal(await tap("cut"), cut - 1); await page.mouse.move(5, 5); await page.mouse.move(8, 9);
    });
    await test("a key that another window took away meanwhile is not changed, and the dialog says so", async () => {
      await page.evaluate(() => WaffleKeymap.setBindings("save", ["F9"])); await row("save").locator(".ui-shortcut-edit").click(); await page.evaluate(() => WaffleKeymap.setBindings("save", ["F7"]));
      await page.keyboard.press("F8"); await page.keyboard.press("Enter"); await page.waitForTimeout(100); assert.deepEqual(await keys("save"), ["F7"]); assert.match(await status(), /changed meanwhile/);
    });

    const said = async (id, ...presses) => { await record(id); for (const k of presses) await page.keyboard.press(k); await page.keyboard.press("Enter"); await page.waitForTimeout(80); return status(); };
    await test("a key that starts many sequences is one sentence", async () => {
      const text = await said("toggle-units", "p"); assert.match(text, /\d+ sequences/); assert.ok(text.length < 160, text.length + " characters");
      const title = await page.locator('.keymap-dialog [data-more="toggle-units"] .ui-chip[data-invalid] .ui-shortcut-edit').getAttribute("aria-description"); assert.ok(title.length < 160, title.length + " characters on the key");
    });
    await test("a taken key names the command that has it", async () => { const text = await said("toggle-units", "Control+z"); assert.match(text, /Undo/); });
    await test("a key that macOS keeps says so", async () => { const text = await said("toggle-units", "Meta+q"); assert.match(text, /macOS/); }, true);
    await test("a free key says nothing more", async () => assert.match(await said("toggle-units", "Control+Alt+9"), /^Toggle[^.]*: [^.]*\.$/));

    // Preferences says what Restore defaults on the Keyboard page keeps.
    await test("Restore defaults on the Keyboard page says that custom shortcuts are kept", async () => {
      await page.evaluate(async () => { document.querySelector("dialog.keymap-dialog").close(); const C = await WaffleLazy.need("WafflePrefsControls"); C.confirmDefaults({id: "keyboard", title: "Keyboard"}); });
      const text = await page.locator("dialog[open] p").last().textContent(); await page.keyboard.press("Escape"); assert.match(text, /custom shortcuts are kept/i);
    });

    // An extension's context reads the same for its key and its menu item, and an Active Bar button follows the tool and the 3D view.
    await test("an extension's menus follow the editor's own contexts", async () => {
      await page.evaluate(async () => {
        document.querySelector("dialog.keymap-dialog").close();
        const p = Waffle.project("Keys", []), pcb = p.documents.find(d => d.kind === "pcb"); await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(pcb.id);
        const X = WaffleExtensions, bar = (command, when) => ({command, title: command, when});
        globalThis.installing = X.install({"waffle-extension.json": JSON.stringify({id: "test.contexts", name: "Contexts", version: "1.0.0", apiVersion: 1, main: "main.js", permissions: ["ui:command"],
          contributes: {commands: [{command: "ctx.go", title: "Go"}], keybindings: [{command: "ctx.go", key: "Alt+F9"}], menus: {tools: [bar("ctx.go", "pcb || schematic")], activeBar: [bar("ctx.go", "tool == measure"), bar("ctx.go", "pcb && !view3d")]}}}), "main.js": "exports.activate=()=>{}"}).then(() => "installed", e => e.message);
      });
      await page.locator("dialog.ext-consent[open], dialog[open]").last().getByRole("button", {name: /Install|Allow|Continue/}).first().click({timeout: 5000});
      assert.equal(await page.evaluate(() => installing), "installed");
      const tools = () => page.evaluate(() => [...document.querySelectorAll('.ext-tool[data-extension="test.contexts"]')].map(n => !n.hidden));
      const item = await page.evaluate(() => { const n = document.querySelector('.ext-menuitem[data-extension="test.contexts"]'), menu = n.closest("details.work-menu"); if (menu) menu.open = true; return new Promise(r => setTimeout(() => { const off = n.disabled; if (menu) menu.open = false; r(off); }, 100)); });
      assert.equal(item, false, "pcb || schematic is live on a board");
      // Its menu entry shows its key, also after the user moved it.
      const hint = () => page.evaluate(() => { WaffleKeymap.applyMenuHints(document.querySelector('.work-menu[data-menu="tools"]'), "pcb"); return document.querySelector('.ext-menuitem[data-extension="test.contexts"]').dataset.hint; });
      const was = await hint(); await page.evaluate(() => WaffleKeymap.setBindings("ctx.go", ["Ctrl+F9"])); const now = await hint();
      assert.ok(/F9/.test(was) && /F9/.test(now) && was !== now, "the extension's menu entry shows " + was + ", then " + now);
      const seen = {}, act = async a => { await page.evaluate(a => WaffleNavHost.act(a), a); await page.waitForTimeout(a === "view-3d" ? 2500 : 250); seen[a] = await tools(); };
      seen.start = await tools(); await act("measure"); await act("select"); await act("view-3d"); await act("view-2d");
      assert.deepEqual(seen, {start: [false, true], measure: [true, true], select: [false, true], "view-3d": [false, false], "view-2d": [false, true]});
    });
    assert.deepEqual(errors, [], "no page errors");
    assert.deepEqual(failed, []);
    console.log("PASS the shortcuts dialog and extension contexts");
  } finally { await browser.close(); }
})().catch(e => { console.error(e.message); process.exit(1); });
