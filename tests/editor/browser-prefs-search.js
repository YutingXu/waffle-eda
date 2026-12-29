"use strict";
// Preferences search (#385). Each keystroke matches every page against a render taken then, so what
// is listed is what a page shows; only the shown page gets its title, field controls and footer, and
// every other body of the keystroke is released (its render's cleanup runs).
// Counts, not timings: dressed page bodies, a probe page's live preference listeners, Toolbars builds.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function opened(browser, init) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const C = globalThis.__prefsWork = {heads: 0, elements: 0, listening: 0};
    const make = Document.prototype.createElement;
    Document.prototype.createElement = function (...args) { C.elements++; return make.apply(this, args); };
    const name = Object.getOwnPropertyDescriptor(Element.prototype, "className");
    Object.defineProperty(Element.prototype, "className", {configurable: true, get: name.get,
      set(value) { if (value === "prf-content-head") C.heads++; name.set.call(this, value); }});
  });
  if (init) await page.addInitScript(init);
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  const dialog = page.locator("dialog.prf-dialog[open]");
  await page.evaluate(async () => {
    const P = await WaffleLazy.need("WafflePrefs");
    // A page whose render listens to a preference and returns the listener's off.
    P.registerPage({id: "probe-385", title: "Probe", order: 99, render(c, api) {
      const off = api.on("probe.", () => {}); __prefsWork.listening++;
      const row = document.createElement("div"); row.dataset.search = "zz probe row"; row.textContent = "Probe row"; c.append(row);
      return () => { off(); __prefsWork.listening--; };
    }});
    P.open("general");
  });
  // The late page modules have registered and rendered (open's refresh).
  await dialog.getByRole("button", {name: "Design insights", exact: true}).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".prf-nav-item").length >= 15);
  await page.waitForTimeout(300);
  const search = dialog.locator("input.prf-search"); // its name follows the language
  const state = () => page.evaluate(async () => {
    await new Promise(r => setTimeout(r, 30));
    const main = document.querySelector(".prf-page");
    return {count: document.querySelector(".prf-search-box .ui-search-count")?.textContent ?? null, shown: main.dataset.shown ?? null,
      nav: [...document.querySelectorAll(".prf-nav-item")].map(b => b.textContent).join("|"), empty: main.querySelector(".ui-empty")?.textContent ?? null,
      rows: [...main.querySelectorAll("[data-search]")].filter(n => n.getClientRects().length).map(n => n.dataset.search)};
  });
  return {page, dialog, search, state, errors};
}

module.exports = async function prefsSearch(browser) {
  let {page, dialog, search, state, errors} = await opened(browser);
  try {
    await search.focus();
    // "grid", typed twice (clearing between): only the shown page is dressed on each keystroke.
    const typed = [];
    for (const pass of [1, 2]) {
      if (pass === 2) await search.fill("");
      for (const key of "grid") {
        await page.evaluate(() => Object.assign(__prefsWork, {heads: 0, elements: 0}));
        await search.press(key);
        typed.push(await page.evaluate(pass => ({pass, heads: __prefsWork.heads, elements: __prefsWork.elements}), pass));
      }
    }
    for (const k of typed) assert.ok(k.heads <= 1, "a keystroke dresses only the page it shows: " + JSON.stringify(k));
    let s = await state();
    assert.equal(s.nav, "Toolbars|Schematic|PCB", "the same pages match “grid”");
    assert.equal(s.shown, "schematic");
    assert.equal(s.count, "3");
    assert.ok(s.rows.length > 0, "the shown page shows its matching rows");
    assert.ok(s.rows.every(text => text.includes("grid") || text.includes("schematic")), "only matching rows show: " + s.rows);

    // Every page is found by its own title, and listed in the nav.
    for (const {id, title} of await page.evaluate(() => WafflePrefs.pages())) {
      await search.fill(title);
      s = await state();
      assert.ok(s.nav.split("|").includes(title), `searching “${title}” lists its page: ${s.nav}`);
      await page.locator(".prf-nav-item", {hasText: title}).first().click();
      assert.equal((await state()).shown, id, `searching “${title}” shows its page`);
    }
    await search.fill("");

    // A page found by a row alone, and its listener: one body listens while it is shown, none once closed.
    await search.fill("zz probe");
    s = await state();
    assert.deepEqual([s.shown, s.rows], ["probe-385", ["zz probe row"]]);
    // A row that the page itself keeps hidden stays hidden across search filtering and clearing.
    const preHidden = await page.evaluate(() => {
      const n = document.createElement("div");
      n.id = "prf-pre-hidden"; n.dataset.search = "zz hidden probe"; n.hidden = true;
      document.querySelector(".prf-page-body").append(n);
      return n.hidden;
    });
    await search.fill("zz probe row");
    const duringFilter = await page.evaluate(() => document.getElementById("prf-pre-hidden")?.hidden);
    await search.fill("");
    const afterClear = await page.evaluate(() => document.getElementById("prf-pre-hidden")?.hidden);
    assert.deepEqual([preHidden, duringFilter, afterClear], [true, true, true], "search filtering never unhides an already-hidden row");
    await search.fill("zz probe");
    await search.fill("zz prob"); await search.fill("zz pro");
    assert.equal(await page.evaluate(() => __prefsWork.listening), 1, "the bodies a keystroke discards stop listening");
    await search.fill("zz none");
    assert.equal((await state()).empty, "No preferences match “zz none”.");
    assert.equal(await page.evaluate(() => __prefsWork.listening), 0, "a page that is no longer shown stops listening");
    await search.fill("zz probe");
    await page.evaluate(() => WafflePrefs.close());
    await page.waitForTimeout(50); // the dialog's close event
    assert.equal(await page.evaluate(() => __prefsWork.listening), 0, "closing Preferences releases the shown page");

    // Toolbars: a body a search discards before the page code runs is not built; one that was shown cleans up.
    await page.evaluate(() => WafflePrefs.open("toolbars"));
    await page.waitForFunction(() => globalThis.WaffleToolbarsPage && document.querySelector(".prf-page .ui-row"));
    await page.evaluate(() => {
      const T = globalThis.WaffleToolbarsPage, C = Object.assign(__prefsWork, {builds: 0, stops: 0});
      globalThis.WaffleToolbarsPage = {...T, render: (...args) => { C.builds++; const stop = T.render(...args); return () => { if (typeof stop === "function") { C.stops++; stop(); } }; }};
    });
    for (const q of ["zz", "zz p", "zz pr"]) await search.fill(q);
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => [__prefsWork.builds, __prefsWork.stops]), [0, 0], "a search builds no Toolbars page it does not show");
    await search.fill(""); await page.locator(".prf-nav-item", {hasText: "Toolbars"}).click();
    await page.waitForFunction(() => document.querySelector('.prf-page[data-shown="toolbars"] .ui-row'));
    await search.fill("zz probe");
    assert.deepEqual(await page.evaluate(() => [__prefsWork.builds, __prefsWork.stops]), [1, 1], "the Toolbars page it showed cleans up when it leaves");
    assert.equal(await page.evaluate(async () => { await WaffleBars.loadIcons(); return WaffleBars.loadIcons(); }), null, "the bar reports its icons loaded");
    await page.evaluate(() => WafflePrefs.close());

    // A page built afresh puts its sections after its own rows, under its title row.
    await page.evaluate(() => WafflePrefs.open("general"));
    await search.fill("");
    const order = await page.evaluate(() => [...document.querySelector(".prf-page-body").children]
      .map(n => n.classList.contains("prf-content-head") ? "head" : n.dataset.prfSection ? "section" : "rows")
      .filter((kind, i, all) => kind !== all[i - 1]).join(","));
    assert.equal(order, "head,rows,section", "General's Clipboard and History sections follow its own rows");

    // A page registered, and a section added to a parent page, while Preferences is open are found at once;
    // a section cleans up with each body it is discarded with, and when it is disposed while shown.
    await page.evaluate(() => {
      __prefsWork.sections = 0;
      globalThis.__added = {
        late: WafflePrefs.registerPage({id: "late-385", title: "Late", order: 99, render(c) {
          const row = document.createElement("div"); row.dataset.search = "zz late row"; c.append(row);
        }}),
        child: WafflePrefs.registerPage({id: "extension-dev", title: "Probe Section", order: 5.5, render(c) {
          __prefsWork.sections++;
          const row = document.createElement("div"); row.dataset.search = "zz child row"; c.append(row);
          return () => { __prefsWork.sections--; };
        }})};
    });
    for (const q of ["zz l", "zz la", "zz late"]) await search.fill(q);
    assert.equal((await state()).shown, "late-385");
    assert.equal(await page.evaluate(() => __prefsWork.sections), 0, "a section in the bodies a keystroke discards cleans up");
    await search.fill("zz child");
    s = await state();
    assert.equal(s.shown, "extensions", "a section is found on its parent page");
    assert.ok(s.rows.includes("zz child row"), "and its row shows: " + s.rows);
    assert.equal(await page.evaluate(() => __prefsWork.sections), 1);
    // Disposed while shown, the section leaves at the next refresh (here extend's).
    await page.evaluate(() => { __added.child.dispose(); WafflePrefs.extend("probe-385", {render() {}, collect: () => null, restore: () => []}); });
    assert.equal(await page.evaluate(() => __prefsWork.sections), 0, "a section removed by a refresh cleans up");
    await page.evaluate(() => __added.late.dispose());
    await search.fill("zz late");
    assert.equal((await state()).empty, "No preferences match “zz late”.", "a disposed page is not listed");
    await search.fill("zz child");
    assert.equal((await state()).empty, "No preferences match “zz child”.", "a disposed section is not listed");
    assert.deepEqual(errors, []);
    console.log("PASS Preferences search, per keystroke of “grid” typed twice: " + typed.map(k => k.heads + " dressed body, " + k.elements + " elements").join("; "));
    await page.close();

    // Rows that change while Preferences is open, as the user sees them on the next keystroke.
    ({page, search, state, errors} = await opened(browser));
    await search.fill("x"); await search.fill("");
    await page.evaluate(async () => {
      WafflePrefs.set("general.language", "en-XA");
      for (let n = 0; n < 200 && WaffleI18n.locale() !== "en-XA"; n++) await new Promise(r => setTimeout(r, 25));
    });
    await search.fill("check the schematic");
    assert.equal((await state()).empty, "No preferences match “check the schematic”.", "the English rows are gone with the language");
    await search.fill("çĥéçķ ţĥé");
    s = await state();
    assert.equal(s.nav, "Design checks|Design insights", "the language's rows are found");
    assert.ok(s.rows.length > 0, "and the shown page shows them");
    assert.deepEqual(errors, []);
    await page.close();

    ({page, search, state, errors} = await opened(browser, () => localStorage.setItem("atrium.collab.hostToken", JSON.stringify({token: "t", relay: "wss://relay.example", name: "Lab"}))));
    await search.fill("host invitation");
    s = await state();
    assert.deepEqual([s.shown, s.rows], ["collaboration", ["host invitation private relay server"]]);
    await page.evaluate(() => [...document.querySelectorAll(".prf-page [data-search] button")].find(b => b.textContent === "Remove").click());
    await search.fill("host invitatio");
    assert.equal((await state()).empty, "No preferences match “host invitatio”.", "a row its own button removed is not found");
    assert.deepEqual(errors, []);
    await page.close();

    ({page, search, state, errors} = await opened(browser));
    assert.equal(await page.evaluate(() => !!globalThis.WafflePalettePersonal), false);
    await search.fill("x"); await search.fill("");
    await page.locator(".prf-nav-item", {hasText: "Keyboard"}).click();
    await page.waitForFunction(() => globalThis.WafflePalettePersonal && document.querySelector('.prf-page [data-search^="snippet"]'));
    const command = () => page.locator(".prf-page select:has(option[value^='cmd:'])").evaluateAll(n => n.map(x => x.options.length > 100 && !!x.value));
    assert.deepEqual(await command(), [true], "the shown page lists the commands");
    await page.evaluate(() => {
      const list = WaffleKeymap.commands;
      __prefsWork.lists = 0;
      WaffleKeymap.commands = () => {__prefsWork.lists++; return list();};
    });
    for (const q of ["zz", "zz p", "zz pr"]) await search.fill(q);
    assert.equal(await page.evaluate(() => __prefsWork.lists), 0, "a search does not list the commands for a page it does not show");
    await search.fill("reusable");
    s = await state();
    assert.equal(s.nav, "Keyboard", "rows a module loaded after the first keystroke are found");
    assert.deepEqual(await command(), [true], "and its commands are listed once it shows");
    assert.ok(s.rows.some(text => text.includes("reusable")), "and shown: " + s.rows);
    await search.fill("add starter library");
    const added = await page.evaluate(async () => {
      const h = WaffleNavHost, lazy = WaffleLazy, library = await lazy.need("WaffleStarterLibrary");
      const add = () => [...document.querySelectorAll(".prf-page button")].find(b => b.textContent === "Add starter library").click();
      let resume;
      globalThis.WaffleStarterLibrary = undefined;
      globalThis.WaffleLazy = {...lazy, need:(name,opts) => name === "WaffleStarterLibrary" ?
        new Promise(resolve => {resume = resolve;}) : lazy.need(name,opts)};
      try { add(); } finally { globalThis.WaffleLazy = lazy; globalThis.WaffleStarterLibrary = library; }
      await h.openProject(Waffle.clone(h.project()), {forceNewSlot:true, dirty:false});
      const count = () => h.project().library.length;
      const initial = count();
      resume(library);
      await Promise.resolve();
      const untouched = count() === initial && !h.isDirty();
      add();
      await new Promise(requestAnimationFrame);
      return [untouched, count() > initial];
    });
    assert.deepEqual(added, [true,true], "Add starter library only changes its requesting project");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({channel: "chrome", headless: true}),
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; });
}
