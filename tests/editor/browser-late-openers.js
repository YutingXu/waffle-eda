"use strict";
// What a command or a canvas-menu entry opens may arrive late, because its code loads with it. It then takes the keyboard
// only if that has not moved: every command and every canvas-menu entry whose code is not loaded yet is run while the files
// wait, the keyboard goes to a field, something is typed there, and the files arrive. Only a modal dialog may take over.
// (The panels that come to the front with the keyboard when nothing moved are browser-panel-chrome.js's.)
// Run: node tests/editor/browser-late-openers.js [command, or "menu"] [--show]
const assert = require("node:assert/strict");
const {chromium} = require("../support/playwright.cjs");
const geometry = require("./browser-dialog-geometry.cjs");
const profile = geometry.profiles.find(item => item.id === "light");

// These say where the keyboard goes: that is what they are for.
const MOVES_KEYBOARD = new Set(["context-menu", "focus-pane-prev", "focus-pane-next", "focus-pane-other"]);
const ITEM = ".nav-menu [role^=menuitem]:not([aria-disabled=true]):not([disabled])";

async function run(browser, only, show) {
  const faults = [], ran = new Set();
  // A window on the demo whose next files can be made to wait. (Its kit is loaded: without it nothing could be typed in.)
  async function open() {
    const fixture = await geometry.openFixture(browser, profile), {page} = fixture, held = [];
    page.on("filechooser", chooser => chooser.setFiles([]).catch(() => {}));
    await geometry.demo(page);
    await page.evaluate(() => WaffleLazy.need("WaffleUIKit"));
    let hold = false;
    await page.route(url => url.protocol === "file:", route => { if (hold) held.push(route); else route.continue().catch(() => {}); });
    // Shows the first object of a kind on a board or a sheet, alone selected, in the design as it was before the last entry
    // (Delete takes the object away, and an entry may name it); says where it is on the screen.
    const object = (kind, item) => page.evaluate(async ([kind, item]) => {
      const h = WaffleNavHost;
      if (h.revision() !== globalThis.lateRevision) {
        globalThis.lateProject ||= structuredClone(h.project());
        await h.replaceProject(structuredClone(globalThis.lateProject), {force:true, dirty:false});
        globalThis.lateDemo = Object.fromEntries(h.project().documents.map(d => [d.kind, d.id]));
        globalThis.lateRevision = h.revision();
      }
      h.selectDocument(globalThis.lateDemo[kind]); if (h.tool?.() !== "select") h.act("select");
      const found = item && h.doc().items.find(i => i.kind === item);
      h.select(found ? [found.id] : [], found?.id); h.canvas().focus();
      const box = h.canvas().getBoundingClientRect(), [a, b] = found?.points || [], at = !found ? null : a ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : [found.x, found.y];
      const [x, y] = at ? h.view().worldToScreen(at) : [box.width - 90, box.height - 90];
      return {x:box.left + x, y:box.top + y};
    }, [kind, item]);
    // Runs what opens something, with the files held, and says whether files were asked for.
    async function late(name, start) {
      hold = true;
      await start();
      await page.waitForTimeout(100);
      const asked = held.length;
      if (asked) {
        await page.evaluate(() => {
          document.getElementById("elsewhere")?.remove();
          document.body.append(Object.assign(document.createElement("input"), {id:"elsewhere"})); document.getElementById("elsewhere").focus();
        });
        await page.keyboard.type("ab");
      }
      hold = false;
      for (const route of held.splice(0)) await route.continue().catch(() => {});
      if (asked) {
        ran.add(name);
        await page.evaluate(() => new Promise(done => { // (until no file has been asked for in 300 ms)
          let count = -1; const look = () => { const now = performance.getEntriesByType("resource").length; if (now === count) done(); else { count = now; setTimeout(look, 300); } }; look();
        }));
        const at = await page.evaluate(() => { const n = document.activeElement; return {field:document.getElementById("elsewhere")?.value, kept:n.id === "elsewhere", modal:!!document.querySelector("dialog:modal"),
          on:n.localName + " " + (n.getAttribute("aria-label") || n.textContent || "").trim().slice(0, 40)}; });
        if (show) console.log(name, JSON.stringify(at));
        if (at.modal) return asked;
        if (!at.kept) faults.push(`${name}: the keyboard went to ${at.on}`);
        else if (at.field !== "ab") faults.push(`${name}: "ab" became "${at.field}"`);
      }
      return asked;
    }
    async function clear() {
      await page.evaluate(() => { document.getElementById("elsewhere")?.remove(); });
      await geometry.dismiss(page);
      await page.evaluate(() => { for (const part of document.querySelectorAll(".ui-popover,.nav-menu,[data-tutorial]")) part.remove(); WaffleStartPage?.close?.(); });
    }
    return {page, late, clear, object, close:() => fixture.context.close()};
  }

  // The commands, by name and in the menus: a window takes each whose code it has not loaded yet, and the next window the rest.
  async function commands(kind) {
    const tried = new Set();
    for (let more = true, windows = 0; more && windows < 60; windows++) {
      const app = await open(), before = tried.size; let first = "";
      try {
        const cold = await app.page.evaluate(kind => [...new Set([...WaffleKeymap.commands().map(c => c.action), ...[...document.querySelectorAll("[data-action]")].map(n => n.dataset.action)].filter(Boolean))].filter(a => {
          const module = WaffleLazy.forAction(a, kind); // (A sheet's commands: those that load something else than on a board.)
          return module && !WaffleLazy.has(module) && (kind === "pcb" || String(WaffleLazy.forAction(a, "pcb")) !== String(module));
        }), kind);
        for (const action of cold.filter(a => !tried.has(a) && !MOVES_KEYBOARD.has(a) && (!only || a === only))) {
          if (await app.page.evaluate(([action, kind]) => WaffleLazy.has(WaffleLazy.forAction(action, kind)), [action, kind])) continue;
          tried.add(action); first ||= action;
          try {
            await app.object(kind, "part");
            await app.late(`${action}, ${kind}`, () => app.page.evaluate(action => { try { void WaffleNavHost.act(action); } catch { /* it may not apply */ } }, action));
            await app.clear();
          } catch (error) {
            if (first === action) faults.push(`${action}, ${kind}: ${error.message.split("\n")[0]}`); else tried.delete(action);
            break;
          }
        }
      } finally { await app.close(); }
      more = tried.size > before;
    }
  }
  // The entries of the canvas menu, on each kind of object that has a menu of its own. (One that asked for nothing after
  // another's code came is asked again in the next window, before any does.)
  async function menus(kind, items) {
    const tried = new Set(), again = new Set();
    for (const item of items) for (let more = true, windows = 0; more && windows < 30; windows++) {
      const app = await open(), before = tried.size; let loaded = false;
      try {
        const menu = async () => { const at = await app.object(kind, item); await app.page.mouse.click(at.x, at.y, {button:"right"}); await app.page.locator(ITEM).first().waitFor(); };
        await menu();
        const names = await app.page.locator(ITEM).evaluateAll(list => list.map(n => (n.querySelector(".ui-row-title,.nav-menu-label")?.textContent || n.textContent).trim()));
        for (const name of names.filter(name => !tried.has(name)).sort((a, b) => again.has(b) - again.has(a))) {
          try {
            await app.clear(); await menu();
            const entry = app.page.locator(ITEM, {hasText:name}).first();
            const asked = await app.late(`${name}, menu of ${item || "nothing"} on ${kind}`, () => entry.evaluate(n => { n.click(); }));
            if (asked || !loaded) tried.add(name); else again.add(name);
            loaded ||= !!asked;
          } catch (error) { // (In a window others have been in, that may be their doing: again in a new one.)
            if (loaded) again.add(name); else { tried.add(name); faults.push(`${name}, menu of ${item || "nothing"} on ${kind}: ${error.message.split("\n")[0]}`); }
            break;
          }
        }
      } finally { await app.close(); }
      more = tried.size > before;
    }
  }
  if (only !== "menu") { await commands("pcb"); await commands("schematic"); }
  if (!only || only === "menu") { await menus("pcb", ["part", "track", "via", "polygon", null]); await menus("schematic", ["part", "wire", "netlabel", null]); }
  console.log(`late openers: ${ran.size} commands and menu entries opened late, ${faults.length} took the keyboard`);
  for (const fault of faults) console.error(fault);
  if (!only) assert.ok(ran.size > 350, `only ${ran.size} commands and menu entries were late`);
  assert.deepEqual(faults, [], "what opens late leaves the keyboard where it went");
}

module.exports = run;
if (require.main === module) (async () => {
  const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files", "--use-mock-keychain"]});
  try { await run(browser, process.argv.slice(2).find(word => word !== "--show"), process.argv.includes("--show")); } finally { await browser.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
