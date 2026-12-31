"use strict";
// The user's own keys in the Keyboard shortcuts dialog, with real keys and clicks: a recording ends when the user goes
// elsewhere, an import is checked and asked about before it replaces anything, a typed context is never lost, and what
// is wrong with a key is said in one sentence. Then the menus of an extension follow the same contexts as its keys.
// Run: node tests/editor/browser-shortcuts-dialog.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the cases whose name contains it.
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failed = [];
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [];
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
      await record("toggle-units"); await row("save").hover(); await row("save").locator(".km-add").click();
      assert.equal(await row("save").locator(".ui-shortcut-recorder").count(), 1); assert.equal(await recorder.count(), 1);
      await page.keyboard.press("F9"); await page.keyboard.press("Enter");
      assert.ok((await keys("save")).includes("F9")); await none("toggle-units");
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

    const context = async text => { await page.evaluate(() => WaffleKeymap.setBindings("toggle-units", [{key: "F9"}])); await row("toggle-units").locator(".km-ctx").last().click(); await page.keyboard.type(text); };
    await test("a typed context is saved when the field is left", async () => { await context("pcb"); await search.click(); assert.ok((await keys("toggle-units")).includes("F9 [pcb]")); });
    await test("a context with a mistake stays open with the reason", async () => {
      await context("pbc"); await search.click(); await page.waitForTimeout(100);
      assert.equal(await row("toggle-units").locator(".km-when input").inputValue(), "pbc"); assert.match(await status(), /Unknown context “pbc”/); assert.ok((await keys("toggle-units")).includes("F9"));
    });

    // One press of the mouse on another control ends the field, saves it, and does what that control says to the row as it is now.
    const press = async (target, delay) => { await target.scrollIntoViewIfNeeded(); const b = await target.boundingBox(); await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, {delay}); };
    const typed = async text => { await page.evaluate(() => WaffleKeymap.setBindings("save", [{key: "F9"}])); await page.waitForTimeout(100); await row("save").locator(".km-ctx").click(); await page.keyboard.type(text); };
    for (const delay of [0, 110]) {
      const how = delay ? ", with a slow press" : ", with a quick press";
      await test("a typed context, then × on its key" + how, async () => {
        await typed("pcb"); await press(row("save").locator(".ui-chip-remove"), delay); await page.waitForTimeout(150);
        assert.deepEqual(await keys("save"), []); assert.match(await status(), /^Removed F9 from Save/);
      });
      await test("a typed context, then a new key" + how, async () => {
        await typed("pcb"); await press(row("save").locator(".ui-shortcut-edit"), delay); await page.keyboard.press("F8"); await page.keyboard.press("Enter"); await page.waitForTimeout(150);
        assert.deepEqual(await keys("save"), ["F8 [pcb]"]);
      });
      await test("a typed context, then another and back" + how, async () => {
        await typed("pcb"); await press(row("undo").locator(".km-ctx").first(), delay); assert.equal(await row("undo").locator(".km-when input").count(), 1);
        await press(row("save").locator(".km-ctx"), delay); const field = row("save").locator(".km-when input"); assert.equal(await field.inputValue(), "pcb");
        await page.keyboard.press("End"); await page.keyboard.type(" && !placing"); await page.keyboard.press("Enter"); assert.deepEqual(await keys("save"), ["F9 [pcb && !placing]"]);
      });
      await test("a typed context, then + of another command" + how, async () => {
        await typed("pcb"); await press(row("undo").locator(".km-add"), delay); assert.equal(await row("undo").locator(".ui-shortcut-recorder").count(), 1); assert.deepEqual(await keys("save"), ["F9 [pcb]"]);
      });
      await test("a typed context, then a category" + how, async () => {
        await typed("pcb"); const edit = page.locator('.km-cat[data-key="Edit"]'); await press(edit, delay); await page.waitForTimeout(100); assert.equal(await edit.getAttribute("aria-checked"), "true"); assert.deepEqual(await keys("save"), ["F9 [pcb]"]);
      });
    }
    await test("a key that another window took away meanwhile is not changed, and the dialog says so", async () => {
      await typed(""); await page.keyboard.press("Escape"); await row("save").locator(".ui-shortcut-edit").click(); await page.evaluate(() => WaffleKeymap.setBindings("save", ["F7"]));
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
