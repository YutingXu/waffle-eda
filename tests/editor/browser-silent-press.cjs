"use strict";
// Every command whose title ends in "…", on a board and on a sheet: the main button of the dialog it opens, pressed at
// once with nothing filled in, never leaves the user without an answer. The dialog closes or changes, or something is
// said, chosen, written or started. A press that a dialog cannot take yet is a disabled button or a message.
// Run: node tests/editor/browser-silent-press.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the commands whose name contains it.
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs");

// These leave the project or the page.
const LEAVES = /^(?:new|open|save|close|print|exit|reopen|add-existing|reload|reveal|start-page|tutorial|share)(?:-|$)/;

module.exports = async function silentPress(browser) {
  const silent = []; let pressed = 0;
  for (const kind of ["pcb", "schematic"]) {
    const page = await S.editor(browser);
    try {
      page.on("dialog", d => d.dismiss().catch(() => {}));
      const actions = await page.evaluate(kind => {
        const G = globalThis, H = WaffleNavHost, answered = G.answered = [];
        HTMLAnchorElement.prototype.click = function () { answered.push("a file or page: " + (this.download || this.href)); };
        const click = HTMLInputElement.prototype.click;
        HTMLInputElement.prototype.click = function () { if (this.type === "file") answered.push("a file choice"); else click.call(this); };
        G.front = () => [...document.querySelectorAll("dialog[open]")].at(-1);
        G.seen = () => JSON.stringify([front()?.innerText, [...front()?.querySelectorAll("input,select,textarea") || []].map(f => [f.value, f.checked, f.ariaInvalid]), document.querySelectorAll("dialog[open]").length,
          document.activeElement?.closest("dialog,.dock-panel,body")?.className, document.querySelector("#status").textContent, H.tool(), H.currentId(), H.revision(), answered.length]);
        H.selectDocument(H.project().documents.find(d => d.kind === kind).id);
        return [...new Set(WaffleKeymap.commands().filter(c => !c.owner && c.title.endsWith("…") && c.whenTest?.({kind, tool:"select"}, true) !== false).map(c => c.action))];
      }, kind);
      for (const action of actions) {
        if (LEAVES.test(action) || process.env.ONLY && !action.includes(process.env.ONLY)) continue;
        const press = await page.evaluate(async ([action, kind]) => {
          const H = WaffleNavHost, wait = ms => new Promise(done => setTimeout(done, ms));
          for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
          if (H.doc()?.kind !== kind) H.selectDocument(H.project().documents.find(d => d.kind === kind).id);
          for (const name of WaffleLazy.forAction(action, kind) || []) await WaffleLazy.need(name).catch(() => {});
          H.setTool("select"); H.executeKey(action);
          for (let k = 0; k < 20 && !front(); k++) await wait(25);
          await wait(150);
          const main = [...front()?.querySelectorAll("button[data-variant=primary],button.primary") || []].filter(b => !b.disabled && b.checkVisibility()).at(-1);
          if (!main) return null;
          H.info("-"); await wait(50);
          const before = seen(), label = main.textContent;
          main.click();
          for (let k = 0; k < 100 && seen() === before; k++) await wait(50);
          return {label, silent:seen() === before};
        }, [action, kind]);
        if (press) pressed++;
        if (press?.silent) silent.push(kind + " " + action + ": " + press.label);
      }
    } finally { await page.close(); }
  }
  assert.ok(process.env.ONLY || pressed > 30, "control: " + pressed + " main buttons were pressed");
  assert.deepEqual(silent, []);
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
