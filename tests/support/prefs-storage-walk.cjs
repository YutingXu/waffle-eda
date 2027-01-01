"use strict";
// What every Preferences control writes, and what each page's Restore defaults… takes back, as a storage diff: every
// localStorage entry (atrium.prefs, the theme, the key map, atrium.snap.v1 and the rest) read before and after, JSON
// entries compared key by key. tests/editor/browser-preferences-layout.js compares a walk of this build with
// tests/editor/prefs-storage-walk.json, the same walk of main (regenerate it on the base build:
// node tests/support/prefs-storage-walk.cjs <app/index.html of that build> tests/editor/prefs-storage-walk.json).
const providers = ["WaffleCanvasGPUPref", "WaffleExtensionDev", "WaffleCollabPresence", "WaffleCamera", "WaffleChecks",
  "WaffleExternalTools", "WaffleInsightsUI", "WaffleRouteSuggest", "WaffleClipHistory", "WaffleHistoryPanel", "WaffleThemePicker",
  "WaffleAdaptivePrefs", "WafflePalettePersonal", "WaffleToolbarsPage"];

// In the page: the controls of the shown page, each by a name that is the same on every build (its id, else its
// group and value, else its label), and one change of each.
const pageSide = () => {
  const shown = n => n.getClientRects().length > 0 && !n.disabled;
  const own = n => !n.closest(".prf-search-box,.ui-search,.ui-stepper-button,form");
  const label = n => n.getAttribute("aria-label") || n.labels?.[0]?.textContent.trim() || "";
  globalThis.__walk = {
    controls() {
      return [...document.querySelectorAll(".prf-page input, .prf-page select")].filter(n => shown(n) && own(n) && n.type !== "file").map(n =>
        n.id ? "#" + n.id : n.type === "radio" ? "radio:" + n.name.replace(/-\d+$/, "") + "=" + n.value : n.type + ":" + label(n));
    },
    find(name) {
      return [...document.querySelectorAll(".prf-page input, .prf-page select")].find(n => (n.id ? "#" + n.id : n.type === "radio" ? "radio:" + n.name.replace(/-\d+$/, "") + "=" + n.value : n.type + ":" + label(n)) === name);
    },
    change(name) {
      const n = this.find(name); if (!n) return "missing";
      const fire = (...types) => { for (const type of types) n.dispatchEvent(new Event(type, {bubbles: true})); };
      if (n.type === "checkbox") n.click();
      else if (n.type === "radio") { if (n.checked) return "checked"; n.click(); }
      else if (n.tagName === "SELECT") {
        const options = [...n.options].filter(o => !o.disabled && o.value !== n.value && !/XA/.test(o.value));
        if (!options.length) return "one option";
        n.value = options[0].value; fire("change");
      } else if (n.type === "color") { n.value = n.value === "#123456" ? "#654321" : "#123456"; fire("input", "change"); }
      else if (n.type === "range") { n.value = String(Number(n.value) + Number(n.step || 1) * 2); fire("input", "change"); }
      else if (n.type === "number" || n.inputMode === "decimal" || /^-?[\d.]+$/.test(n.value)) {
        const step = Number(n.step) || 1; n.value = String(Number(n.value || 0) + (n.step === "any" ? 1 : step)); fire("input", "change");
      } else { n.value = n.type === "url" ? "wss://walk.example" : "Walk"; fire("input", "change"); }
      return "changed";
    },
    store() {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i), v = localStorage.getItem(k); try { out[k] = JSON.parse(v); } catch { out[k] = v; } }
      return out;
    }
  };
};
// Entry/path → value for everything that differs between two stores (a removed value reads null; an entry removed or
// added whole is compared key by key). The editor's recovery drafts carry times, and the theme's derived cache fills
// when its worker answers: neither is a preference.
const VOLATILE = new Set(["waffle-editor-drafts-v1", "atrium.theme.cache"]);
function diff(before, after) {
  const out = [], object = v => v && typeof v === "object" && !Array.isArray(v);
  const walk = (a, b, path) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (a === undefined && object(b)) a = {};
    if (b === undefined && object(a)) b = {};
    if (object(a) && object(b)) {
      for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[k], b[k], path.concat(k));
    } else out.push([path.join(" › "), b === undefined ? null : b]);
  };
  for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) if (!VOLATILE.has(k)) walk(before[k], after[k], [k]);
  return out;
}

async function walk(browser, url) {
  const page = await browser.newPage({viewport: {width: 1250, height: 850}, reducedMotion: "reduce"});
  page.setDefaultTimeout(8000);
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(pageSide);
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async providers => { await WaffleLazy.need("WafflePrefs"); await Promise.all(providers.map(m => WaffleLazy.need(m))); WafflePrefs.open("general"); }, providers);
    await page.waitForFunction(() => globalThis.WafflePrefsControls);
    // A choice is stored 20 ms later, and once more 20 ms after that by a window that was busy (WaffleShared, theme.js).
    // Four timers in a row, so that a page busy with the change does not run them all at once, ahead of the store.
    const settle = () => page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 20)); });
    const result = {};
    for (const id of (await page.evaluate(() => WafflePrefs.pages())).map(p => p.id)) {
      await page.evaluate(id => WafflePrefs.open(id), id);
      await page.locator(`.prf-page[data-shown="${id}"]`).waitFor();
      await settle();
      const edits = [];
      for (const name of await page.evaluate(() => __walk.controls())) {
        const before = await page.evaluate(() => __walk.store());
        const how = await page.evaluate(name => __walk.change(name), name);
        await settle();
        edits.push([name, how === "changed" ? diff(before, await page.evaluate(() => __walk.store())) : how]);
        await page.evaluate(id => { for (const d of document.querySelectorAll("dialog[open]:not(.prf-dialog)")) d.close(); if (!document.querySelector(".prf-dialog")?.open) WafflePrefs.open(id); }, id);
      }
      const before = await page.evaluate(() => __walk.store());
      await page.locator(".prf-restore-link").click();
      const prompt = page.getByRole("dialog", {name: /^Restore defaults for /});
      await prompt.getByRole("button", {name: /^Restore defaults$/i}).click();
      await prompt.waitFor({state: "hidden"});
      await settle();
      result[id] = {edits, restore: diff(before, await page.evaluate(() => __walk.store()))};
    }
    result.errors = errors;
    return result;
  } finally { await page.close(); }
}
module.exports = {walk, diff};

if (require.main === module) {
  const [url, out] = process.argv.slice(2);
  const path = require("node:path"), {pathToFileURL} = require("node:url");
  const {chromium} = require("./playwright.cjs");
  (async () => {
    const browser = await chromium.launch({channel: "chrome", headless: true});
    try {
      const result = await walk(browser, url.includes("://") ? url : pathToFileURL(path.resolve(url)).href);
      require("node:fs").writeFileSync(out, JSON.stringify(result, null, 1) + "\n");
    } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
