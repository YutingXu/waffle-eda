"use strict";
// Preferences search work per keystroke (#385). A keystroke builds at most the page it shows; the row
// text of the other pages is read once per open (prefs.js searchText), not rebuilt on every key.
// Counts, not timings: page bodies built, a probe page's renders and DOM elements created.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function prefsSearch(browser) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      const C = globalThis.__prefsWork = {bodies: 0, elements: 0, probe: 0};
      const make = Document.prototype.createElement;
      Document.prototype.createElement = function (...args) { C.elements++; return make.apply(this, args); };
      const name = Object.getOwnPropertyDescriptor(Element.prototype, "className");
      Object.defineProperty(Element.prototype, "className", {configurable: true, get: name.get,
        set(value) { if (value === "prf-page-body") C.bodies++; name.set.call(this, value); }});
    });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    const dialog = page.locator("dialog.prf-dialog[open]");
    await page.evaluate(async () => {
      const P = await WaffleLazy.need("WafflePrefs");
      P.registerPage({id: "probe-385", title: "Probe", order: 99, render(c) {
        __prefsWork.probe++;
        const row = document.createElement("div"); row.dataset.search = "zz probe row"; row.textContent = "Probe row"; c.append(row);
      }});
      P.open("general");
    });
    // The late page modules have registered and rendered (open's refresh).
    await dialog.getByRole("button", {name: "Design Insights", exact: true}).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".prf-nav-item").length >= 15);
    const search = dialog.getByRole("searchbox", {name: "Search preferences"});
    await search.focus();
    // Type "grid" twice (clearing between): the second time every page's rows are already read.
    const typed = [];
    for (const pass of [1, 2]) {
      if (pass === 2) await search.fill("");
      for (const key of "grid") {
        await page.evaluate(() => Object.assign(__prefsWork, {bodies: 0, elements: 0}));
        await search.press(key);
        typed.push(await page.evaluate(pass => ({pass, ...__prefsWork, inDialog: document.querySelector(".prf-dialog").querySelectorAll("*").length,
          shown: document.querySelector(".prf-page").dataset.shown, nav: [...document.querySelectorAll(".prf-nav-item")].map(b => b.textContent).join("|")}), pass));
      }
    }
    for (const k of typed) assert.ok(k.bodies <= 1, "a keystroke builds at most the page it shows: " + JSON.stringify(k));
    for (const k of typed.filter(k => k.pass === 2)) assert.ok(k.elements <= k.inDialog, "a keystroke creates no more elements than the dialog shows: " + JSON.stringify(k));
    assert.equal(typed.at(-1).probe, 1, "a page that does not match by title is rendered once per open for its row text, not per keystroke");
    assert.equal(typed.at(-1).nav, "Toolbars|Schematic|PCB", "the same pages match “grid”");
    assert.equal(typed.at(-1).shown, "schematic");
    assert.equal(await dialog.locator(".prf-search-box .ui-search-count").textContent(), "3");
    // Matching rows of the shown page stay visible and the rest are hidden.
    const rows = () => page.evaluate(() => [...document.querySelectorAll(".prf-page [data-search]")].filter(n => n.getClientRects().length).map(n => n.dataset.search));
    assert.ok((await rows()).every(text => text.includes("grid") || text.includes("schematic")), "only matching rows show");
    // A row only the index has: found from its text alone, and the page it shows is built once.
    await page.evaluate(() => Object.assign(__prefsWork, {bodies: 0, probe: 0}));
    await search.fill("zz probe");
    assert.equal(await page.evaluate(() => document.querySelector(".prf-page").dataset.shown), "probe-385");
    assert.deepEqual(await rows(), ["zz probe row"]);
    assert.deepEqual(await page.evaluate(() => ({bodies: __prefsWork.bodies, probe: __prefsWork.probe})), {bodies: 1, probe: 1}, "the shown page is built once and the index is kept");
    // A page registered while Preferences is open is searchable at once; the next open reads the rows afresh.
    await page.evaluate(() => WafflePrefs.registerPage({id: "late-385", title: "Late", order: 99, render(c) {
      const row = document.createElement("div"); row.dataset.search = "zz late row"; c.append(row);
    }}));
    await search.fill("zz late");
    assert.equal(await page.evaluate(() => document.querySelector(".prf-page").dataset.shown), "late-385");
    await page.evaluate(() => { __prefsWork.probe = 0; WafflePrefs.close(); WafflePrefs.open("general"); });
    await search.fill("zz probe");
    assert.equal(await page.evaluate(() => __prefsWork.probe), 2, "each open reads the rows again (index once, shown page once)");
    assert.deepEqual(errors, []);
    console.log("PASS Preferences search, per keystroke of “grid” typed twice: " + typed.map(k => k.bodies + " page body, " + k.elements + " elements").join("; "));
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({channel: "chrome", headless: true}),
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; });
}
