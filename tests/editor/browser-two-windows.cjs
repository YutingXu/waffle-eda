"use strict";
// Two windows of one profile, each with its own copy of what the user saved: a change made in either stays, one after the
// other and at the same moment, both windows show it, and neither goes on writing. Then storage that is off, full or not
// readable, and texts as 0.8.7 wrote them. (tests/editor/shared-store.cjs has every order of events.)
// Run: node tests/editor/browser-two-windows.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const PREFS = {format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}};
const THEME = name => ({"atrium-theme": 1, name, type: "dark", colors: {accent: "#ff8800"}});

// Each store: a change `n` (0 to 3), and whether it is there. `set` and `has` run in the page.
const STORES = {
  preferences: {key: "atrium.prefs", set: n => WafflePrefs.set(["pcb.grid", "pcb.trackWidth", "pcb.viaDiameter", "general.units"][n], [.5, .4, .8, "mil"][n]),
    has: n => WafflePrefs.get(["pcb.grid", "pcb.trackWidth", "pcb.viaDiameter", "general.units"][n]) === [.5, .4, .8, "mil"][n]},
  "key map": {key: "atrium-keymap-v1", set: n => n === 3 ? WaffleKeymap.setPreset("rts") : WaffleKeymap.addBinding(["save", "undo", "redo"][n], "Mod+Alt+F" + (n + 5)),
    has: n => n === 3 ? WaffleKeymap.preset() === "rts" : WaffleKeymap.bindingsFor(["save", "undo", "redo"][n]).filter(b => b.key === "Mod+Alt+F" + (n + 5)).length === 1},
  appearance: {key: "atrium.theme", set: n => WaffleTheme.set([{accent: "#112233"}, {density: "compact"}, {fontSize: 14}, {canvas: {follow: false}}][n]),
    has: n => { const t = WaffleTheme.get(); return [t.accent === "#112233", t.density === "compact", t.fontSize === 14, t.canvas.follow === false][n]; }},
  themes: {key: "atrium.themes.user", set: n => WaffleThemes.saveUser({"atrium-theme": 1, name: "Mine " + n, type: "dark", colors: {accent: "#ff880" + n}}), has: n => WaffleThemes.list().filter(t => t.name === "Mine " + n).length === 1},
  "layer colours": {key: "atrium.pcbView.v1", set: n => n === 3 ? WafflePCBAppearance.setLayerOpacity("Bottom", .5) : WafflePCBAppearance.setColor(["Top", "Bottom", "Silk"][n], "#12345" + n),
    has: n => n === 3 ? WafflePCBAppearance.layerAlpha("Bottom") === .5 : WafflePCBAppearance.color(["Top", "Bottom", "Silk"][n]) === "#12345" + n},
  "selection memory": {key: "atrium.selmem.v1", set: n => WaffleSelectionMemory.put("doc" + n % 2, n + 1, () => ["item" + n]), has: n => WaffleSelectionMemory.slot("doc" + n % 2, n + 1)[0] === "item" + n},
  "query favourites": {key: "atrium.query.favourites.v1", set: n => WaffleQueryView.toggleFavourite("Name = 'R" + n + "'"), has: n => WaffleQueryView.favourites().includes("Name = 'R" + n + "'")},
  "supplier keys": {key: "atrium.suppliers", set: n => WaffleBOMOptimiser.changeSettings(s => { (s.providers["test" + n] ||= {}).note = "own"; }), has: n => WaffleBOMOptimiser.loadSettings().providers["test" + n]?.note === "own"},
  "selection filter": {key: "atrium.selectionFilter.v2", set: n => WafflePCBEdit.setFilter(...[["tracks", false], ["vias", false], ["pads", false], ["wires", false, "schematic"]][n]),
    has: n => WafflePCBEdit.filters[n === 3 ? "schematic" : "pcb"][["tracks", "vias", "pads", "wires"][n]] === false},
  "snap points": {key: "atrium.snap.v1", set: n => WafflePCBEdit.setSnap(["pads", "vias", "tracks", "outline"][n], false), has: n => WafflePCBEdit.snapPrefs[["pads", "vias", "tracks", "outline"][n]] === false},
  "clipboard pins": {key: "atrium.clipboard.v1", wait: 700, set: n => { const e = WaffleClipHistory.recordText("clip " + n); WaffleClipHistory.pin(e.id, true); }, has: n => WaffleClipHistory.list("", true).filter(e => e.name === "clip " + n).length === 1},
  "KiCad model folders": {key: "atrium.kicad-model-folders.v1", has: n => WaffleKiCadModels.list().some(([k, f]) => k === "KICAD" + (n + 6) + "_3DMODEL_DIR" && f.name === "models " + n),
    set: n => { const host = globalThis.WaffleHost; globalThis.WaffleHost = {chooseLibraryFolder: async () => ({name: "models " + n, grant: "g" + n})}; const done = WaffleKiCadModels.choose("KICAD" + (n + 6) + "_3DMODEL_DIR").catch(() => {}); globalThis.WaffleHost = host; return done; }}
};
// Two installed extensions, and one from a newer Waffle, as every window starts with them.
const MAIN = 'exports.activate = w => { w.commands.register("x.store.set", (k, v) => w.storage.set(k, v)); w.commands.register("x.store.get", async k => (await w.storage.get(k)) ?? null); };';
const EXTENSION = id => ({manifest: {id, name: id, version: "1.0.0", apiVersion: 1, main: "main.js", permissions: ["ui:command"], activationEvents: [], ...(id === "x.store" ? {contributes: {commands: ["set", "get"].map(c => ({command: "x.store." + c, title: c}))}} : {})}, enabled: true});
const EXTENSIONS = {"atrium.extensions.v1": JSON.stringify([EXTENSION("x.store"), EXTENSION("x.other"), {manifest: {id: "x.later", apiVersion: 99}, enabled: true}]), "atrium.ext.code.x.store": JSON.stringify({"waffle-extension.json": JSON.stringify(EXTENSION("x.store").manifest), "main.js": MAIN}),
  "atrium.ext.grants.v1": JSON.stringify(Object.fromEntries(["x.store", "x.other"].map(id => [id, {acknowledged: true, perms: {"ui:command": true}, declared: ["ui:command"]}])))};

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failed = [], errors = [];
  const open = async (context, before) => {
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on("pageerror", e => errors.push(e.message)); if (before) await page.addInitScript(before);
    await page.goto(url); await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => { for (const n of ["WaffleThemes", "WaffleSelectionMemory", "WaffleQueryView", "WaffleBOM", "WaffleClipHistory", "WaffleExtensions", "WaffleKiCadModels", "WafflePCBEdit"]) if (!globalThis[n]) await WaffleLazy.need(n); WaffleNavHost.act("select"); });
    return page;
  };
  const profile = async stored => {
    const context = await browser.newContext({viewport: {width: 1200, height: 800}, reducedMotion: "reduce"}), page = await context.newPage();
    await page.route("**/*", r => r.fulfill({contentType: "text/html", body: "<title>empty</title>"})); await page.goto(url);
    await page.evaluate(all => { for (const [k, v] of Object.entries(all)) localStorage.setItem(k, v); }, {"atrium.prefs": JSON.stringify(PREFS), ...stored});
    await page.close(); return context;
  };
  const test = async (name, run) => { try { await run(); } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + e.message.split("\n").slice(0, 14).join("\n  ")); } };
  const count = page => page.evaluate(() => { globalThis.writes = 0; const own = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { writes++; return own.call(this, k, v); }; });
  try {
    const context = await profile({}), A = await open(context), B = await open(context);
    await count(A); await count(B);
    const both = async (S, list, why) => { for (const [name, page] of [["the first window", A], ["the second window", B]]) for (const n of list) {
      await page.waitForFunction(([f, n]) => (0, eval)("(" + f + ")")(n), [S.has + "", n], {timeout: 3000}).catch(() => assert.fail(why + ": change " + n + " is not in " + name)); } };
    for (const [name, S] of Object.entries(STORES)) await test(name, async () => {
      await A.evaluate(S.set, 0); await A.waitForTimeout(S.wait || 60); await B.evaluate(S.set, 1); await both(S, [0, 1], "one after the other");
      // At the same moment, as the clock of both pages has it.
      const at = Date.now() + 250, now = ([f, n, at]) => { while (Date.now() < at); (0, eval)("(" + f + ")")(n); };
      await Promise.all([A.evaluate(now, [S.set + "", 2, at]), B.evaluate(now, [S.set + "", 3, at])]);
      await both(S, [0, 1, 2, 3], "at the same moment"); await A.waitForTimeout(1300 + (S.wait || 0)); await both(S, [0, 1, 2, 3], "a while later");
      const writes = async () => await A.evaluate(() => writes) + await B.evaluate(() => writes), was = await writes(); await A.waitForTimeout(400); assert.equal(await writes(), was, "neither window goes on writing");
      const text = await A.evaluate(k => localStorage.getItem(k), S.key); assert.equal(await B.evaluate(k => localStorage.getItem(k), S.key), text);
    });
    await test("many changes in both windows at once, one of them busy at times", async () => {
      const many = async w => { for (let n = 0; n < 60; n++) { WafflePrefs.set("test." + w + n, n); if (w === "b" && n % 20 === 19) for (const end = Date.now() + 700; Date.now() < end;); if (n % 7 < 5) await new Promise(done => setTimeout(done, n * 13 % 37)); } };
      await Promise.all([A.evaluate(many, "a"), B.evaluate(many, "b")]); await A.waitForTimeout(700);
      for (const page of [A, B]) assert.deepEqual(await page.evaluate(() => { const out = []; for (const w of "ab") for (let n = 0; n < 60; n++) if (WafflePrefs.get("test." + w + n) !== n) out.push(w + n); return out; }), []);
    });
    await test("a window that is busy while the others change things", async () => {
      const C = await open(context), show = page => page.evaluate(() => ["pcb.grid", "general.units", "pcb.viaDiameter", "pcb.viaDrill", "pcb.trackWidth", "pcb.hud"].map(k => WafflePrefs.get(k)));
      for (const [others, change] of [[[A, A], () => WafflePrefs.set("pcb.hud", true)], [[A, C], () => WaffleNavHost.act("toggle-left")]]) {
        await B.evaluate(() => { WafflePrefs.reset(["general.units", "pcb.viaDiameter", "pcb.viaDrill", "pcb.hud"]); WafflePrefs.set({"pcb.grid": .5, "pcb.trackWidth": .7}); }); await A.waitForTimeout(2500);
        // Its own change comes at the end of the busy time; the layout's is stored by a timer that comes due in it.
        const busy = B.evaluate(change => { const work = () => { const end = Date.now() + 3000; while (Date.now() < end); }, run = (0, eval)("(" + change + ")"); if (/act/.test(change)) { run(); return new Promise(done => setTimeout(() => { work(); done(); }, 20)); } work(); run(); }, change + "");
        await A.waitForTimeout(500); await others[0].evaluate(() => WafflePrefs.set("pcb.grid", .1)); await A.waitForTimeout(450); await others[1].evaluate(() => WafflePrefs.set("general.units", "mil"));
        await A.waitForTimeout(450); await others[0].evaluate(() => WafflePrefs.set("pcb.viaDiameter", .9)); await others[1].evaluate(() => WafflePrefs.set("pcb.viaDrill", .4)); await busy; await A.waitForTimeout(700);
        for (const page of [A, B, C]) assert.deepEqual((await show(page)).slice(0, 5), [.1, "mil", .9, .4, .7]);
      }
      assert.equal((await show(A))[5], false); await C.close();
      await A.evaluate(() => WafflePrefs.set({"pcb.grid": .5, "pcb.trackWidth": .4, "pcb.viaDiameter": .8, "general.units": "mil"})); await A.waitForTimeout(300);
    });
    await test("clips cleared just before the other window stores", async () => {
      const clip = async (page, name, pin) => page.evaluate(([name, pin]) => { const e = WaffleClipHistory.recordText(name); if (pin) WaffleClipHistory.pin(e.id, true); }, [name, pin]);
      await clip(A, "old"); await A.evaluate(() => WaffleClipHistory.clear()); await A.waitForTimeout(500); await clip(A, "copied after clearing"); await clip(B, "b pin", true); await A.waitForTimeout(700);
      const names = await A.evaluate(() => WaffleClipHistory.list().map(e => e.name)); assert.ok(names.includes("copied after clearing") && names.includes("b pin") && !names.includes("old"), names.join());
    });
    await test("a new theme changed just before the other window stores", async () => {
      const theme = (name, accent) => ({"atrium-theme": 1, name, type: "dark", colors: {accent}});
      await A.evaluate(([one, two]) => WaffleThemes.saveUser(two, WaffleThemes.saveUser(one)), [theme("Own", "#ff8800"), theme("Own", "#00ff00")]); await A.waitForTimeout(200); await B.evaluate(t => WaffleThemes.saveUser(t), theme("Other", "#0000ff")); await A.waitForTimeout(700);
      const own = page => page.evaluate(() => WaffleThemes.list().filter(t => t.name === "Own").map(t => [t.id, WaffleThemes.document(t.id, {flatten: false}).colors.accent]));
      for (const page of [A, B]) assert.deepEqual(await own(page), [["user:own", "#00ff00"]]);
      await A.evaluate(t => WaffleThemes.saveUser(t), theme("Edited", "#ff8800")); await A.waitForTimeout(300); await B.evaluate(t => WaffleThemes.saveUser(t, "user:edited"), theme("Edited", "#00ff00")); await A.waitForTimeout(700);
      for (const page of [A, B]) assert.deepEqual(await page.evaluate(() => WaffleThemes.list().filter(t => t.name === "Edited").map(t => t.id)), ["user:edited"]);
      const at = Date.now() + 250, now = ([t, at]) => { while (Date.now() < at); WaffleThemes.saveUser(t); };
      await Promise.all([A.evaluate(now, [theme("Same", "#111111"), at]), B.evaluate(now, [theme("Same", "#222222"), at])]); await A.waitForTimeout(900);
      for (const page of [A, B]) assert.deepEqual(await page.evaluate(() => WaffleThemes.list().filter(t => t.name === "Same").map(t => WaffleThemes.document(t.id, {flatten: false}).colors.accent).sort()), ["#111111", "#222222"], "two themes made at the same moment under one name");
    });
    await test("a deleted layout stays deleted when the other window changes something", async () => {
      const layouts = page => page.evaluate(() => Object.keys(WafflePrefs.get("workbench.layouts") || {}).join());
      await A.evaluate(() => { const l = WafflePrefs.get("workbench.layout") || {}; WafflePrefs.set("workbench.layouts", {one: l, two: l}); }); await A.waitForTimeout(1300); await A.evaluate(() => WaffleNavHost.act("layout-manage"));
      await A.getByRole("button", {name: "Delete one"}).click(); await A.getByRole("button", {name: "Delete", exact: true}).click(); await A.waitForTimeout(100); await B.evaluate(() => WafflePrefs.set("pcb.snapRadius", 9)); await A.waitForTimeout(200);
      for (const page of [A, B]) assert.equal(await layouts(page), "two"); await A.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close()));
    });
    await test("each window keeps its own layout for boards and for sheets", async () => {
      const context = await profile({"atrium.prefs": JSON.stringify({...PREFS, values: {...PREFS.values, "general.layoutByKind": true}})}), A = await open(context), B = await open(context);
      const go = async (page, kind) => { await page.evaluate(kind => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === kind).id), kind); await page.waitForTimeout(400); };
      const hidden = page => page.evaluate(() => ["left", "right"].filter(s => document.body.classList.contains("hide-" + s)).join());
      for (const page of [A, B]) { await go(page, "schematic"); await go(page, "pcb"); } const start = await hidden(A), turned = side => ["left", "right"].filter(s => start.includes(s) !== (s === side)).join();
      await A.evaluate(() => WaffleNavHost.act("toggle-right")); await A.waitForTimeout(300); await go(A, "schematic"); await A.waitForTimeout(1000); await B.evaluate(() => WaffleNavHost.act("toggle-left")); await B.waitForTimeout(1200); await go(A, "pcb");
      assert.equal(await hidden(A), turned("right")); assert.equal(await hidden(B), turned("left")); await context.close();
    });
    await test("a window opened later has them all", async () => {
      const C = await open(context);
      for (const [name, S] of Object.entries(STORES)) for (const n of [0, 1, 2, 3]) assert.ok(await C.evaluate(S.has, n), name + ", change " + n);
      await C.close();
    });
    await test("extensions", async () => {
      const context = await profile(EXTENSIONS), A = await open(context), B = await open(context), index = () => A.evaluate(() => Object.fromEntries(JSON.parse(localStorage.getItem("atrium.extensions.v1")).map(r => [r.manifest.id, r.enabled])));
      const run = (page, name, ...args) => page.evaluate(([name, args]) => WaffleExtensions.execute(name, ...args), ["x.store." + name, args]);
      await run(A, "set", "a", 1); await A.waitForTimeout(300); await run(B, "set", "b", 2); await A.waitForTimeout(300);
      await Promise.all([run(A, "set", "c", 3), run(B, "set", "d", 4)]); await A.waitForTimeout(500);
      for (const page of [A, B]) for (const [k, v] of [["a", 1], ["b", 2], ["c", 3], ["d", 4]]) assert.equal(await run(page, "get", k), v, k);
      await Promise.all([A.evaluate(() => WaffleExtensions.setEnabled("x.store", false)), B.evaluate(() => WaffleExtensions.setEnabled("x.other", false))]); await A.waitForTimeout(300);
      assert.deepEqual(await index(), {"x.store": false, "x.other": false, "x.later": true});
      // One window updates an extension, and the other, which still has the old version, switches it.
      await A.evaluate(([manifest, main]) => WaffleExtensions.install({"waffle-extension.json": JSON.stringify(manifest), "main.js": main}, {acknowledged: true}), [{...EXTENSION("x.store").manifest, version: "2.0.0"}, MAIN]); await A.waitForTimeout(1200);
      await B.evaluate(() => WaffleExtensions.setEnabled("x.store", true)); await B.evaluate(() => WaffleExtensions.setEnabled("x.store", false)); await A.waitForTimeout(300);
      assert.equal(await A.evaluate(() => JSON.parse(localStorage.getItem("atrium.extensions.v1")).find(r => r.manifest.id === "x.store").manifest.version), "2.0.0"); assert.equal((await index())["x.store"], false);
      await A.evaluate(() => WaffleExtensions.uninstall("x.other")); await B.evaluate(() => WaffleExtensions.setEnabled("x.other", true)); await A.waitForTimeout(300);
      assert.deepEqual(await index(), {"x.store": false, "x.later": true}, "one removed in a window is not put back by the other"); await context.close();
    });
    await test("what another window changes", async () => {
      // It shows without a word to the listeners that would take it for this window's own.
      await A.evaluate(() => { globalThis.told = []; WafflePrefs.on(e => told.push([e.key, e.value, e.remote])); });
      await B.evaluate(() => WafflePrefs.set("pcb.hud", true)); await A.waitForFunction(() => told.length); assert.deepEqual(await A.evaluate(() => told), [["pcb.hud", true, true]]);
      await A.evaluate(() => { told.length = 0; WafflePrefs.set("pcb.hud", false); }); assert.deepEqual(await A.evaluate(() => told), [["pcb.hud", false, false]]);
      // A removal, a reset and a renamed pin arrive too.
      await A.evaluate(() => { WaffleThemes.removeUser(WaffleThemes.list().find(t => t.name === "Mine 1").id); WaffleKeymap.resetAll(); WaffleClipHistory.rename(WaffleClipHistory.list("", true)[0].id, "renamed"); });
      await B.waitForFunction(() => !WaffleThemes.list().some(t => t.name === "Mine 1") && !WaffleKeymap.isModified("save") && WaffleClipHistory.list("", true).some(e => e.name === "renamed"));
    });
    await test("what is open shows a change made in the other window, or by code in this one", async () => {
      const shows = (page, selector, want, why) => page.waitForFunction(([s, want]) => { const n = document.querySelector(s); return !!n && String(n.type === "checkbox" ? n.checked : n.value ?? n.textContent) === want; }, [selector, String(want)], {timeout: 2500})
        .catch(async () => assert.fail(why + ": " + selector + " shows " + await page.evaluate(s => { const n = document.querySelector(s); return n && (n.type === "checkbox" ? n.checked : n.value ?? n.textContent); }, selector) + ", not " + want));
      await A.evaluate(() => { WaffleKeymap.setPreset("altium"); WafflePrefs.reset(["pcb.snapRadius", "checks.liveSeverity", "insights.enabled", "camera.minimap", "clipboard.size", "general.efficiency", "general.units", "pcb.viaDrill", "pcb.viaDiameter"]); }); await A.waitForTimeout(300);
      const go = async id => { await A.evaluate(id => WafflePrefs.open(id), id); await A.waitForTimeout(500); };
      // [page, control, key, value]: rows of the kit's and rows that a module builds itself, also of a section.
      for (const [id, control, key, value] of [["general", "#prf-general-units", "general.units", "mil"], ["pcb", "#prf-pcb-snapRadius", "pcb.snapRadius", 12], ["pcb", "#prf-pcb-hud", "pcb.hud", true], ["checks", "#prf-checks-live-severity", "checks.liveSeverity", "real"],
        ["insights", "#prf-insights-enabled", "insights.enabled", false], ["display", "#prf-energy-efficiency", "general.efficiency", "always"], ["routing", "#prf-routing-spaceCyclesCorner", "routing.spaceCyclesCorner", true]]) for (const [who, page] of [["the other window", B], ["this window's code", A]]) {
        const start = await A.evaluate(key => WafflePrefs.get(key), key); await go(id); await A.locator(control).focus();
        await page.evaluate(([key, value]) => WafflePrefs.set(key, value), [key, value]); await shows(A, control, value, who); assert.equal(await A.evaluate(s => document.activeElement === document.querySelector(s), control), true, control + " keeps the keyboard");
        await page.evaluate(([key, start]) => start === undefined ? WafflePrefs.reset([key]) : WafflePrefs.set(key, start), [key, start]); await A.waitForTimeout(150);
      }
      // What is being typed stays, and is stored when it is done; the rest of the page follows then.
      await go("pcb"); await A.locator("#prf-pcb-viaDiameter").focus(); await A.keyboard.press("ControlOrMeta+a"); await A.keyboard.type("0.95"); await B.evaluate(() => WafflePrefs.set("pcb.snapRadius", 14)); await A.waitForTimeout(250);
      assert.equal(await A.locator("#prf-pcb-viaDiameter").inputValue(), "0.95", "the text being typed"); await A.keyboard.press("Tab"); await shows(A, "#prf-pcb-snapRadius", 14, "after the edit"); assert.equal(await A.evaluate(() => WafflePrefs.get("pcb.viaDiameter")), .95);
      // What a page stores only when it is complete or by a button stays through a change made elsewhere, and what goes with it.
      const field = name => A.locator(".palette-personal-groups").getByLabel(name, {exact: true}), turn = async set => { await B.evaluate(set => WaffleKeymap.setPreset(set), set); await shows(A, "#prf-key-preset", set, "the page around it"); };
      await A.evaluate(() => WafflePrefs.reset(["search.quicklinks", "search.commandAliases"])); await go("search"); await field("Name").fill("Mouser"); await A.keyboard.press("Tab"); await field("Command").focus(); await field("Command").selectOption("cmd:save");
      await turn("kicad"); assert.equal(await field("Name").inputValue(), "Mouser"); assert.equal(await field("Command").inputValue(), "cmd:save");
      await field("Aliases").fill("keep"); await A.keyboard.press("Tab"); await B.evaluate(() => WafflePrefs.set({"search.quicklinks": [{id: "l1", name: "Digikey", template: "https://example.org/{query}"}], "search.commandAliases": {"cmd:save": ["store"]}}));
      await A.waitForFunction(() => document.querySelector(".palette-personal-list").textContent.includes("Digikey"), null, {timeout: 2500}); assert.deepEqual([await field("Aliases").inputValue(), await field("Name").inputValue()], ["keep", "Mouser"]);
      await field("Aliases").fill("store"); await B.evaluate(() => WafflePrefs.set("search.commandAliases", {"cmd:save": ["keep it"]})); await A.getByRole("button", {name: "Save aliases"}).click(); assert.equal(await A.evaluate(() => WafflePalettePersonal.aliases("cmd:save").join()), "store");
      // The later one of two changes is the one stored later: the next is made when this one has arrived.
      await B.waitForFunction(() => WafflePrefs.get("search.commandAliases")["cmd:save"]?.join() === "store", null, {timeout: 2500});
      await B.evaluate(() => WafflePrefs.set("search.commandAliases", {"cmd:save": ["again"]})); await A.waitForFunction(() => [...document.querySelectorAll(".palette-personal-groups input")].some(n => n.value === "again"), null, {timeout: 2500});
      // A link that is being edited is still that link.
      await A.getByRole("button", {name: "Edit Digikey"}).click(); await field("Name").fill("DigiKey UK"); await A.keyboard.press("Tab"); await turn("altium"); await A.getByRole("button", {name: "Save quicklink"}).click(); assert.deepEqual(await A.evaluate(() => WafflePalettePersonal.links().map(l => l.id + " " + l.name)), ["l1 DigiKey UK"]);
      await A.evaluate(() => WaffleLazy.need("WaffleCollabPresence")); await go("collaboration"); const box = A.locator('.prf-page input[type="url"]'); await box.fill("collab.example.org"); await A.keyboard.press("Tab"); await B.evaluate(() => WaffleKeymap.setPreset("kicad")); await A.waitForTimeout(250); assert.equal(await box.inputValue(), "collab.example.org");
      await box.fill(""); await A.keyboard.press("Tab"); await A.waitForTimeout(150); await A.evaluate(() => { WaffleKeymap.setPreset("altium"); WafflePrefs.reset(["search.quicklinks", "search.commandAliases"]); });
      // The keys: the chooser in Preferences, the camera's list, Keyboard Shortcuts and the shortcut reference.
      const camera = () => A.evaluate(() => [...document.querySelectorAll(".prf-page table")].map(t => t.textContent).join()), sheet = () => A.evaluate(() => document.querySelector(".kcs-body").textContent);
      await go("keyboard"); await shows(A, "#prf-key-preset", "altium", "control"); await B.evaluate(() => WaffleKeymap.setPreset("kicad")); await shows(A, "#prf-key-preset", "kicad", "the key preset"); await A.evaluate(() => WaffleKeymap.setPreset("rts")); await shows(A, "#prf-key-preset", "rts", "by code");
      await go("mouse"); const was = await camera(); assert.ok(was); await B.evaluate(() => WaffleKeymap.setPreset("modern")); for (let k = 0; k < 30 && await camera() === was; k++) await A.waitForTimeout(100); assert.notEqual(await camera(), was, "the camera keys"); await A.evaluate(() => WafflePrefs.close());
      await A.evaluate(() => { WaffleKeymap.open({}); }); await A.waitForSelector(".keymap-dialog"); await shows(A, ".keymap-dialog select[aria-label='Key map preset']", "modern", "Keyboard Shortcuts"); await B.evaluate(() => WaffleKeymap.setPreset("altium")); await shows(A, ".keymap-dialog select[aria-label='Key map preset']", "altium", "Keyboard Shortcuts");
      await A.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close())); await A.evaluate(async () => { (await WaffleLazy.need("WaffleVSKeys")).cheatsheet(); }); await shows(A, ".kcs-preset", "Altium-style (default)", "control"); const list = await sheet();
      await B.evaluate(() => WaffleKeymap.setPreset("kicad")); await shows(A, ".kcs-preset", "KiCad-like", "the shortcut reference"); assert.notEqual(await sheet(), list);
      // The start page of a first run: the answer that goes with the set.
      await A.evaluate(() => { WaffleVSKeys.close(true); localStorage.removeItem("atrium.welcome.v1"); }); await A.evaluate(async () => { (await WaffleLazy.need("WaffleStartPage")).open(); });
      const origin = want => A.waitForFunction(want => document.querySelector(".sp-coming input:checked")?.value === want, want, {timeout: 2500}).catch(async () => assert.fail("Coming from shows " + await A.evaluate(() => document.querySelector(".sp-coming input:checked")?.value) + ", not " + want));
      await origin("kicad"); await B.evaluate(() => WaffleKeymap.setPreset("allegro")); await origin("allegro"); await A.evaluate(() => WaffleStartPage.close());
      await A.evaluate(() => WaffleKeymap.setPreset("altium")); await A.waitForTimeout(300);
    });
    await test("a theme that is only looked at", async () => {
      await A.evaluate(() => WaffleTheme.set({preset: "hc"}, {persist: false})); await B.evaluate(() => WaffleTheme.set({fontSize: 12})); await A.waitForTimeout(100);
      assert.equal(await A.evaluate(() => WaffleTheme.get().preset), "hc", "it stays while it is looked at"); assert.notEqual(await B.evaluate(() => WaffleTheme.get().preset), "hc");
      await A.evaluate(() => WaffleTheme.revert()); assert.equal(await A.evaluate(() => WaffleTheme.get().fontSize), 12, "and Cancel brings back what is stored now");
    });
    await context.close();

    // Written by 0.8.7: read as it is, and one change leaves the rest.
    await test("texts from 0.8.7", async () => {
      const pin = id => ({id, name: "", auto: id, kind: "schematic", source: "", time: 1, pinned: true, counts: {}, data: '{"format":"atrium-selection","version":1,"token":"' + id + '","kind":"schematic","items":[],"library":[]}'});
      const old = {"atrium-keymap-v1": JSON.stringify({format: "atrium-keys", version: 1, preset: "kicad", bindings: {save: [{key: "F9"}]}}), "atrium.pcbView.v1": '{"colors":{"Top":"#010203"},"system":{},"opacity":{"layer:Top":0.5}}',
        "atrium.theme": '{"preset":"light","fontSize":13}', "atrium.themes.user": JSON.stringify([{id: "user:old", doc: THEME("Old")}, {id: "user:later", doc: {"atrium-theme": 9}}]), "atrium.selmem.v1": '{"d":{"1":["a"]}}',
        "atrium.suppliers": '{"version":1,"providers":{"mouser":{"apiKey":"k","enabled":true}},"quantity":5}', "atrium.query.favourites.v1": '["IsPad"]', "atrium.clipboard.v1": JSON.stringify({format: "atrium-clip-history", version: 1, entries: [pin("c1"), pin("c2")]}),
        "atrium.extensions.v1": '[{"manifest":{"id":"x.later","apiVersion":99},"enabled":true}]', "atrium.kicad-model-folders.v1": '{"*":{"name":"models","grant":"g","kind":"native"}}'};
      const context = await profile(old), page = await open(context), read = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
      const before = await read(); for (const k in old) assert.equal(before[k], old[k], k + " is not written by reading it");
      for (const S of Object.values(STORES)) await page.evaluate(S.set, 1); await page.waitForTimeout(700);
      const now = await read(), has = (k, ...parts) => { for (const p of parts) assert.ok(now[k].includes(p), k + " keeps " + p); };
      has("atrium-keymap-v1", '"preset":"kicad"', '"F9"'); has("atrium.pcbView.v1", "#010203", '"layer:Top":0.5'); has("atrium.theme", '"preset":"light"', '"fontSize":13'); has("atrium.themes.user", "user:old", "user:later");
      has("atrium.selmem.v1", '"d":{"1":["a"]}'); has("atrium.suppliers", '"apiKey":"k"', '"quantity":5'); has("atrium.query.favourites.v1", "IsPad"); has("atrium.clipboard.v1", '"c1"', '"c2"'); assert.equal(now["atrium.extensions.v1"], old["atrium.extensions.v1"]);
      assert.ok(!Object.keys(now).some(k => k.endsWith(".unread"))); await context.close();
    });

    await test("texts that cannot be read", async () => {
      const bad = Object.fromEntries(Object.values(STORES).map(S => [S.key, '{"cut off'])), context = await profile(bad), page = await open(context);
      for (const S of Object.values(STORES)) assert.equal(await page.evaluate(k => localStorage.getItem(k), S.key), '{"cut off', S.key + " is left until something is changed");
      for (const [name, S] of Object.entries(STORES)) {
        await page.evaluate(S.set, 1); await page.waitForTimeout(S.wait || 60); assert.ok(await page.evaluate(S.has, 1), name);
        assert.deepEqual(await page.evaluate(k => [localStorage.getItem(k + ".unread"), localStorage.getItem(k).startsWith('{"cut')], S.key), ['{"cut off', false], name + ": the text is kept beside the new one");
      }
      await context.close();
    });

    await test("storage that is off", async () => {
      const context = await profile({}), page = await open(context, () => { for (const f of ["getItem", "setItem", "removeItem"]) Storage.prototype[f] = () => { throw Error("off"); }; });
      for (const [name, S] of Object.entries(STORES)) for (const n of [0, 1]) { await page.evaluate(S.set, n); assert.ok(await page.evaluate(S.has, n), name + " lasts until the window closes"); }
      await context.close();
    });

    await test("storage that is full", async () => {
      const context = await profile({}), A = await open(context), B = await open(context);
      for (const S of Object.values(STORES)) await A.evaluate(S.set, 0); await A.waitForTimeout(700);
      const texts = () => A.evaluate(keys => keys.map(k => localStorage.getItem(k)), Object.values(STORES).map(S => S.key)), before = await texts();
      await A.evaluate(() => { globalThis.setItem = Storage.prototype.setItem; Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); }; });
      for (const S of Object.values(STORES)) await A.evaluate(S.set, 1); await A.waitForTimeout(700);
      assert.deepEqual(await texts(), before, "what was stored stays");
      for (const S of Object.values(STORES)) await B.evaluate(S.set, 2); await B.waitForTimeout(900);
      for (const [name, S] of Object.entries(STORES)) for (const n of [0, 1, 2]) assert.ok(await A.evaluate(S.has, n), name + ": the full window has change " + n);
      await A.evaluate(() => { Storage.prototype.setItem = setItem; }); for (const S of Object.values(STORES)) await A.evaluate(S.set, 3); await A.waitForTimeout(900);
      for (const [name, S] of Object.entries(STORES)) for (const n of [0, 1, 2, 3]) assert.ok(await B.evaluate(S.has, n), name + ": change " + n + " is stored once there is room");
      await context.close();
    });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
  if (failed.length) { console.log(failed.length + " failed"); process.exit(1); }
  console.log("PASS two windows: " + Object.keys(STORES).length + " stores, changed in turn and at once, off, full, unreadable and as 0.8.7 wrote them.");
})().catch(e => { console.error(e); process.exit(1); });
