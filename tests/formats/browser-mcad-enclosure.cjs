"use strict";
// An enclosure in a project folder, opened again in a fresh window of the real app in Chromium: the DRC, a release and
// the 3D view read it from the project's imports before the MCAD panel is ever opened, and the panel shows it where it was placed.
// Run: node tests/formats/browser-mcad-enclosure.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs"), {createStaticServer} = require("../support/browser-app-server.cjs"), {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-enclosure-"))), manifest = path.join(tmp, "Board.waffle");
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try {
    fs.cpSync(path.join(repo, "tests/fixtures/mcad/native"), tmp, {recursive: true});
    const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
    const open = async () => {
      host.pick(manifest);
      const s = await host.session();
      await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
      await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
      await s.page.evaluate(async () => {
        const H = WaffleNavHost, d = H.project().documents.find(d => d.kind === "pcb");
        H.selectDocument(d.id);
        while (!H.folderProject().hasPresented(d.id)) await new Promise(r => setTimeout(r, 20));
      });
      return s;
    };
    // Larger than the 2 MB that the board once held as text.
    const tray = fs.readFileSync(path.join(repo, "tests/fixtures/mcad/tray.step"), "utf8").replace("DATA;", "DATA;\n" + ("/* " + "x".repeat(1000) + " */\n").repeat(2200));
    {
      const {page, errors, close} = await open();
      const status = await page.evaluate(async text => {
        await WaffleLazy.need(["WaffleMCADPanel", "WaffleMCADStep"]);
        const H = WaffleNavHost;
        globalThis.WaffleIO = {...WaffleIO, pickFile: async () => new File([text], "tray.step")};
        await WaffleMCADPanel.importEnclosure();
        const said = document.getElementById("status").textContent, d = H.project().documents.find(d => d.kind === "pcb");
        H.edit(() => { Object.assign(WaffleMCAD.store(d).enclosure, {offset: [0, 0, -0.25], gap: 2}); }, "Place", [{doc: d, items: [], fields: ["mcad"]}]);
        if (!await H.saveProject({all: true})) throw Error(document.getElementById("status").textContent);
        await H.folderProject().flushDrafts();
        return said;
      }, tray);
      assert.match(status, /^Enclosure tray\.step · \d+ triangles\.$/);
      assert.deepEqual(errors, []); await close();
    }
    const {page, errors, close} = await open();
    const r = await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc();
      const before = !!globalThis.WaffleMCADStep?.current(d);
      const drc = await WaffleDRCView.run();
      return {before, notes: drc.notes.filter(n => /nclosure/.test(n)), hits: drc.violations.filter(v => v.ruleId === "enclosure-clearance").length, box: WaffleMCADStep.current(d).bbox};
    });
    assert.equal(r.before, false); assert.deepEqual(r.notes, []); assert.ok(r.hits > 0, "the DRC checks the enclosure"); assert.equal(+r.box[2].toFixed(3), -3.25);
    const panel = await page.evaluate(async () => {
      const text = () => [...document.querySelectorAll(".panel-mcad .ui-section-note, .panel-mcad button")].map(n => n.textContent).join("|"), idle = () => new Promise(r => setTimeout(r, 200));
      await WaffleLazy.need("WaffleMCADPanel"); WaffleMCADPanel.toggle(true); await idle();
      const shown = text(), d = WaffleNavHost.doc();
      WaffleMCADPanel.toggle(false);
      WaffleMCADStep.attach(d, null); d.mcad.enclosure.digest = "0".repeat(16);
      WaffleMCADPanel.toggle(true); await idle();
      return [shown, text(), document.getElementById("status").textContent];
    });
    assert.match(panel[0], /tray\.step · \d+ triangles/); assert.match(panel[1], /\|Import enclosure…\|tray\.step · its STEP file is not in this project/); assert.match(panel[2], /Import it again/);
    assert.deepEqual(errors, []); await close();
    // A release's own check in the background.
    const s = await open();
    const release = await s.page.evaluate(async () => {
      for (const name of ["WaffleOutputJobs", "WaffleReleaseUI"]) await WaffleLazy.need(name);
      const p = WaffleNavHost.project(), W = WaffleReleaseSession.open();
      const {checks} = await W.check(p, WaffleOutputJobs.resolve(p, "Full release", {}), {git: {available: false}}).done.finally(() => W.close());
      return checks.find(c => c.id === "drc").items.map(i => i.text);
    });
    assert.ok(release.some(t => /nclosure/.test(t)), "the release checks the enclosure: " + release);
    assert.deepEqual(s.errors, []); await s.close();
    // The 3D view draws it and checks it for collisions; one whose file is gone is named, and never passes as clear.
    const v = await open();
    const view = await v.page.evaluate(async other => {
      const H = WaffleNavHost, d = H.doc(), hud = () => document.querySelector(".v3d-hud").textContent;
      const until = async test => { for (let end = Date.now() + 20000; !test() && Date.now() < end;) await new Promise(r => setTimeout(r, 50)); };
      H.act("view-3d"); await until(() => globalThis.WaffleMCADStep?.current(d) && document.querySelector(".v3d-hud"));
      const drawn = !!WaffleMCADStep.current(d);
      H.act("view3d-collisions"); await until(() => /tray\.step/.test(hud()));
      const loaded = hud();
      // Undoing the import of another enclosure brings this one back, in the view and in the panel.
      const note = () => [...document.querySelectorAll(".panel-mcad .ui-section-note")].map(n => n.textContent).join("|");
      globalThis.WaffleIO = {...WaffleIO, pickFile: async () => new File([other], "other.step")};
      await WaffleLazy.need("WaffleMCADPanel"); await WaffleMCADPanel.importEnclosure(); await until(() => /other\.step · \d+ triangles/.test(note()));
      const replaced = note();
      H.act("undo"); await until(() => /↔ tray\.step/.test(hud()) && /tray\.step · \d+ triangles/.test(note()));
      const back = [hud(), note()];
      // A value that is being typed stays, over a redraw that already waits and when the enclosure comes back, whose reading is
      // held here until then; the panel follows once the field is left.
      H.act("redo"); await until(() => /other\.step · \d+ triangles/.test(note()));
      const T = await WaffleLazy.need("WaffleTranslatorClient"), z = () => document.querySelector(".panel-mcad [aria-label=Z]"), idle = () => new Promise(r => setTimeout(r, 200));
      let read;
      const gate = new Promise(done => { read = done; });
      globalThis.WaffleTranslatorClient = {...T, import: async (...a) => { await gate; return T.import(...a); }};
      H.act("undo"); await until(() => /tray\.step · not loaded/.test(note())); await idle();
      const field = z(), typing = [], state = () => typing.push([field.isConnected, field.value, note()]);
      H.edit(() => { d.items.find(i => i.kind === "part").x += .01; }, "Move"); field.focus(); field.value = "3"; field.dispatchEvent(new Event("input", {bubbles: true})); await idle(); state();
      read(); await until(() => WaffleMCADStep.current(d)); await idle(); state();
      field.blur(); await until(() => /tray\.step · \d+ triangles/.test(note())); typing.push(note());
      globalThis.WaffleTranslatorClient = T;
      // One that is entered and left is taken, and the panel follows at once.
      const entered = z(); entered.focus(); entered.value = "-0.5"; entered.dispatchEvent(new Event("change", {bubbles: true})); entered.blur();
      await until(() => !entered.isConnected); typing.push([entered.isConnected, z().value, d.mcad.enclosure.offset[2]]);
      WaffleMCADStep.attach(d, null); d.mcad.enclosure.digest = "0".repeat(16);
      H.act("view3d-collisions"); H.act("view3d-collisions"); await until(() => /not loaded/.test(hud()));
      return {drawn, loaded, replaced, back, typing, lost: hud()};
    }, fs.readFileSync(path.join(repo, "tests/fixtures/mcad/tray.step"), "utf8"));
    assert.match(view.replaced, /other\.step · \d+ triangles/);
    assert.equal(view.back[0].replace(/ · [\d.]+ ms$/, ""), view.loaded.replace(/ · [\d.]+ ms$/, "")); assert.match(view.back[1], /tray\.step · \d+ triangles/);
    for (const [held, value, note] of view.typing.slice(0, 2)) { assert.deepEqual([held, value], [true, "3"]); assert.match(note, /tray\.step · not loaded/); }
    assert.match(view.typing[2], /tray\.step · \d+ triangles/); assert.deepEqual(view.typing[3], [false, "-0.5", -.5]);
    assert.equal(view.drawn, true); assert.match(view.loaded, /^\d+ (collision|clearance issue)s? .*↔ tray\.step/); assert.match(view.lost, / · enclosure tray\.step not loaded, not checked · /);
    assert.deepEqual(v.errors, []); await v.close();
    // Real keys and presses as long as a hand's: leaving a field redraws the box, but never under a held button, and what
    // Derive is asked for and the focus stay over a redraw.
    const w = await open(), p = w.page, box = p.locator(".panel-mcad"), control = name => box.locator('[aria-label="' + name + '"]');
    const type = async (name, text) => { await control(name).click(); await p.keyboard.press("ControlOrMeta+a"); await p.keyboard.type(text); };
    const press = name => box.getByRole("button", {name, exact: true}).click({delay: 150});
    const pending = n => p.waitForFunction(n => WaffleMCAD.pending(WaffleNavHost.doc()).length === n, n, {timeout: 10000});
    const left = () => p.evaluate(() => Math.min(...WaffleMCAD.pending(WaffleNavHost.doc())[0].after.outline.map(q => q[0])));
    // Does it and waits until the box is drawn anew.
    const redrawn = async does => {
      await p.evaluate(() => { globalThis.shownField = document.querySelector(".panel-mcad [aria-label=Clearance]"); });
      await does(); await p.waitForFunction(() => !shownField.isConnected);
    };
    const clear = () => redrawn(() => p.evaluate(() => { const H = WaffleNavHost, d = H.doc(); H.edit(() => { WaffleMCAD.store(d).inbox = []; }, "Clear", [{doc: d, items: [], fields: ["mcad"]}]); }));
    await p.evaluate(async () => { await WaffleLazy.need("WaffleMCADPanel"); WaffleMCADPanel.toggle(true); });
    await control("Inset").waitFor();
    await press("Derive"); await pending(1); const before = await left(); await clear();
    await type("Inset", "0.8"); await type("Z", "-0.5"); await press("Derive"); await pending(1);
    assert.ok(Math.abs(await left() - before - .3) < 1e-6, "derived with the inset that was typed"); assert.equal(await control("Inset").inputValue(), "0.8");
    await redrawn(async () => { await type("Z", "-0.25"); await press("Accept all"); await pending(0); });
    // The height of a face turned down moves with the enclosure, also when Derive is pressed before the redraw.
    await control("Derive from").selectOption("face");
    await control("Height").selectOption("4.75|0");
    await clear();
    assert.deepEqual([await control("Derive from").inputValue(), await control("Height").inputValue(), await control("Inset").inputValue()], ["face", "4.75|0", "0.8"]);
    await redrawn(async () => { await type("Z", "0"); await press("Derive"); await pending(1); });
    assert.equal(await control("Height").inputValue(), "5|0"); await clear();
    // Undo from the keyboard right after a value is the design's, as in Properties, whether Enter gave it or Tab.
    const turned = rz => p.waitForFunction(rz => (WaffleNavHost.doc().mcad.enclosure.rz || 0) === rz, rz, {timeout: 10000});
    await redrawn(async () => { await type("Turn", "15"); await p.keyboard.press("Enter"); await turned(15); });
    await redrawn(async () => { await p.keyboard.press("ControlOrMeta+z"); await turned(0); });
    await redrawn(async () => { await type("Turn", "20"); await p.keyboard.press("Tab"); await turned(20); });
    await redrawn(async () => { await p.keyboard.press("ControlOrMeta+z"); await turned(0); });
    await redrawn(async () => { await type("Z", "0.5"); await p.keyboard.press("Tab"); });
    await p.keyboard.type("7"); await p.keyboard.press("Tab"); await p.waitForFunction(() => WaffleNavHost.doc().mcad.enclosure.rz === 7, null, {timeout: 10000});
    // The box follows the project's unit: its numbers, its texts and the inset of Derive. The board keeps mm.
    await redrawn(async () => { await type("Turn", "0"); await p.keyboard.press("Enter"); await turned(0); }); await control("Derive from").selectOption("section");
    const units = () => redrawn(() => p.evaluate(() => { WaffleNavHost.act("toggle-units"); }));
    await units();
    assert.deepEqual([await control("Clearance").inputValue(), await control("Inset").inputValue()], ["78.74", "19.685"]);
    const clrBox = await p.evaluate(() => {
      const inp = document.querySelector('.panel-mcad [aria-label="Clearance"]'), row = inp.closest(".ui-prop-row"), wide = n => Math.round(n.getBoundingClientRect().width);
      return {clientW: inp.clientWidth, scrollW: inp.scrollWidth, rowW: wide(row), sectionW: wide(row.parentElement)};
    });
    assert.ok(clrBox.scrollW <= clrBox.clientW + 1 && Math.abs(clrBox.rowW - clrBox.sectionW) <= 2, "Clearance spans its section without clipping mil values: " + JSON.stringify(clrBox));
    await press("Check clearance"); await box.getByText("with the enclosure (78.74 mil)").waitFor({timeout: 10000}); assert.doesNotMatch(await box.locator(".ui-section", {has: p.locator('[aria-label="Clearance"]')}).first().innerText(), /\d mm/);
    await redrawn(async () => { await type("Z", "10"); await p.keyboard.press("Enter"); await p.waitForFunction(() => Math.abs(WaffleNavHost.doc().mcad.enclosure.offset[2] - .254) < 1e-9, null, {timeout: 10000}); });
    await type("Inset", "40"); await press("Derive"); await pending(1);
    assert.ok(Math.abs(await left() - before - .516) < 1e-3, "derived with an inset of 40 mil"); await clear(); await units();
    // A text that is no number is refused, not taken as no inset.
    await control("Derive from").selectOption("section"); await type("Inset", "wide"); await press("Derive");
    await p.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Inset"); await pending(0);
    // With Numeric fields on, the reason is there after a redraw too.
    await p.evaluate(() => WafflePrefs.set("butter.numericFields", true)); await type("Inset", "0.6"); await p.keyboard.press("Tab");
    await redrawn(() => type("Z", "0.25").then(() => p.keyboard.press("Enter")));
    await type("Inset", "wide"); await press("Derive");
    await box.getByText("Choose a design field for wide.").waitFor({timeout: 10000}); await pending(0);
    assert.deepEqual(w.errors, []); await w.close();
    console.log("PASS a saved enclosure is read again by the DRC, a release, the 3D view and the MCAD panel of a fresh window");
  } finally { await browser.close(); server.close(); fs.rmSync(tmp, {recursive: true, force: true}); }
});
