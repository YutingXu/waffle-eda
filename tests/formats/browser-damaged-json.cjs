"use strict";
// A damaged, an empty and a "null" file given to every import of a Waffle JSON file is refused in Waffle's words, never
// in the JavaScript engine's, and never without a word (Waffle.readJSON):
//   1. through the dialogs and panels that choose the file themselves, which also report a file that cannot be opened;
//   2. through the reader an import dialog shows the message of.
// Run: node tests/formats/browser-damaged-json.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs");

const TEXTS = ['{"format": oops', "", "null"];
const ENGINE = /Unexpected|JSON at position|Cannot (?:read|destructure)|is not (?:a function|an object|iterable|defined)|undefined|\[object|SyntaxError|TypeError/;
const REFUSED = "The file could not be opened.";
// [the command, the buttons and tabs to press in its dialog or panel]
const DIALOGS = [["blocks", "Import block…"], ["rules", "Import rules…"], ["eco", "ECO file", "Open ECO…"], ["mcp", "Review proposal…"], ["fabProfiles", "Import…"],
  ["bom", "Optimise", "Import CSV…"]];
// [the module's global, the reader, the module to load when it has another name]
const READERS = {
  "via templates":["WaffleViaStack", (m, text) => m.readLibrary(text)],
  "rule sets":["WaffleRuleSets", (m, text) => m.importText(text)],
  "fab profiles":["WaffleFabProfiles", (m, text) => m.importText(text)],
  "routing habits":["WaffleRouteHabits", (m, text) => m.importText(text), "WaffleRouteSuggest"],
  "extension index":["WaffleExtensionRegistry", (m, text) => m.loadIndexText(text)],
  "extension package":["WaffleExtensions", (m, text) => m.packageFromFiles([new File([text], "x.waffle-extension")])],
  "extension manifest":["WaffleExtensions", (m, text) => m.install({"waffle-extension.json":text})],
  "library folder":["WaffleLibrarySources", (m, text) => m.rowsOf("atrium-library", new TextEncoder().encode(text), "library.json")],
  "library component":["WaffleLibrarySources", (m, text) => m.rowsOf("component", new TextEncoder().encode(text), "R.json")],
  "group library":["WaffleGroupLibrary", (m, text) => m.readArchiveFile(new File([text], "x.atrgroup")), "WaffleGroupLibraryUI"],
  settings:["WafflePrefs", (m, text) => m.importSettings(text)],
  theme:["WaffleThemes", (m, text) => m.importText(text)],
  keys:["WaffleKeymap", (m, text) => m.importJSON(text)],
  "drawing template":["WaffleDrawingTemplates", (m, text) => m.importTemplateJSON(text)]
};

module.exports = async function damagedJSON(browser) {
  const page = await S.editor(browser), bad = [];
  const judge = (name, text, said) => { if (!said || ENGINE.test(said)) bad.push(name + " " + JSON.stringify(text) + ": " + JSON.stringify(said)); };
  try {
    await page.evaluate(async () => {
      WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "pcb").id);
      await WaffleLazy.need("WaffleBOM"); WaffleBOMOptimiser.changeSettings(s => { s.providers["jlc-library"] = {enabled:true}; });
    });
    for (const [action, ...presses] of DIALOGS) for (const text of [...TEXTS, REFUSED]) {
      await page.evaluate(({action, text, refused}) => {
        for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
        WaffleIO.pickFile = async () => { if (text === refused) throw Error(refused); return new File([text], "damaged.json"); };
        WaffleNavHost.act(action);
      }, {action, text, refused:REFUSED});
      const button = name => page.getByRole("button", {name, exact:true}).or(page.getByRole("menuitem", {name, exact:true})).or(page.getByRole("tab", {name, exact:true})).filter({visible:true}).last();
      for (const name of presses.slice(0, -1)) await button(name).click();
      await button(presses.at(-1)).waitFor();
      const read = () => page.evaluate(() => [document.querySelector("#status").textContent, ...[...document.querySelectorAll(".ui-status-text,[role=status],[role=alert]")].filter(e => e.checkVisibility()).map(e => e.textContent)]);
      await page.evaluate(() => { WaffleNavHost.info("-"); for (const line of document.querySelectorAll(".ui-status-text")) line.textContent = ""; });
      const before = await read();
      await button(presses.at(-1)).click();
      let said = "";
      for (const end = Date.now() + 10000; Date.now() < end && !said;) { await page.waitForTimeout(50); said = (await read()).filter(line => line && !before.includes(line)).join(" | "); }
      judge(action, text, said);
    }
    for (const [name, [module, run, load = module]] of Object.entries(READERS)) for (const text of TEXTS) judge(name, text, await page.evaluate(async ([module, run, load, text]) => {
      const m = (await WaffleLazy.need(load), globalThis[module]);
      try { await (0, eval)("(" + run + ")")(m, text); return ""; } catch (error) { return error.message; }
    }, [module, String(run), load, text]));
    assert.deepEqual(bad, []);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
