"use strict";

// A pointer drag ends when its capture ends (ui/pointer-drag.js, docs/design-system.md › Layers). Each
// handle is dragged with the mouse, then another element takes the pointer's capture and the button is
// released over it, as when a dialog or the system grabs the pointer mid-drag. The handle never hears
// that release. A move sent to the handle afterwards (the pointer crossing it with no button held)
// must leave it where it is: before the fix the handle kept following every hover. The handles: the UI
// kit splitter, a dock sash, the split-pane sash, a floating window's title bar and the Messages
// column and height grips. Then the shared helper itself: a handle removed mid-drag ends its drag on
// the release that lands elsewhere, and a stolen capture ends it at once.
// Run standalone: node tests/ui/browser-pointer-drag.js
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function pointerDrag(browser) {
  const page = await browser.newPage({viewport:{width:1400, height:900}, reducedMotion:"reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.AtriumNavHost?.doc()?.kind === "pcb" && !!globalThis.AtriumDock?.current?.());
    // The element that takes the capture, away from every handle.
    await page.evaluate(() => {
      const t = Object.assign(document.createElement("div"), {id:"pd-thief"});
      t.style.cssText = "position:fixed;left:700px;top:450px;width:20px;height:20px;z-index:9";
      document.body.append(t);
    });

    // Drag the first shown match of selector by dx, dy; take its capture; release; then cross it.
    // where(id) reads what the drag changes (the handle's own position unless given).
    async function stolen(name, selector, [dx, dy], where = null) {
      const box = await page.evaluate(selector => {
        // The first that the pointer can reach at its centre.
        const h = [...document.querySelectorAll(selector)].find(n => { const r = n.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return r.width > 0 && r.height > 0 && !!e && (e === n || n.contains(e)); });
        if (!h) return null;
        h.id ||= "pd-" + Math.random().toString(36).slice(2);
        const r = h.getBoundingClientRect(); return {id:h.id, x:r.left + r.width / 2, y:r.top + r.height / 2};
      }, selector);
      assert.ok(box, name + ": its handle is shown");
      const at = () => page.evaluate(([id, where]) => {
        if (where) return (0, eval)(where)();
        const r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.left) + "," + Math.round(r.top);
      }, [box.id, where]);
      const start = await at();
      await page.mouse.move(box.x, box.y);
      await page.mouse.down();
      await page.mouse.move(box.x + dx, box.y + dy, {steps:4});
      await frames();
      const dragged = await at();
      await page.evaluate(() => document.getElementById("pd-thief").setPointerCapture(1));
      // The next pointer event delivers the capture to the thief; the release goes to it.
      await page.mouse.move(box.x + dx + 1, box.y + dy + 1);
      await page.mouse.up();
      await frames();
      const released = await at();
      // The pointer crosses the handle with no button held.
      await page.evaluate(([id, dx, dy]) => {
        const h = document.getElementById(id), r = h.getBoundingClientRect();
        for (let k = 1; k <= 3; k++) h.dispatchEvent(new PointerEvent("pointermove", {bubbles:true, composed:true, pointerId:1, pointerType:"mouse", isPrimary:true,
          clientX:r.left + r.width / 2 + dx * 2 * k, clientY:r.top + r.height / 2 + dy * 2 * k}));
      }, [box.id, dx, dy]);
      await frames();
      const crossed = await at();
      assert.notEqual(dragged, start, name + ": the drag moves it (" + start + " → " + dragged + ")");
      assert.equal(crossed, released, name + ": once its capture is taken, the drag is over and a hover no longer moves it (" + released + " → " + crossed + ")");
      return name;
    }
    const covered = [];

    // The UI kit splitter between two panes.
    await page.evaluate(async () => {
      const K = await AtriumLazy.need("AtriumUIKit");
      const row = Object.assign(document.createElement("div"), {id:"pd-row"});
      row.style.cssText = "position:fixed;left:200px;top:120px;width:600px;height:200px;display:flex;z-index:9;background:var(--panel-bg,#fff)";
      const left = Object.assign(document.createElement("div"), {id:"pd-left"}); left.style.cssText = "flex:none;width:200px";
      const s = K.splitter({label:"Resize probe", onResize: d => { left.style.width = left.offsetWidth + d + "px"; }}); s.id = "pd-splitter";
      row.append(left, s, document.createElement("div")); document.body.append(row);
    });
    covered.push(await stolen("UI kit splitter", "#pd-splitter", [40, 0]));
    await page.evaluate(() => document.getElementById("pd-row").remove());

    // A dock sash beside a side area.
    covered.push(await stolen("dock sash", ".dock-sash[data-sash=left], .dock-sash[data-sash=right]", [-30, 0]));

    // The split-pane sash between two editor panes.
    await page.evaluate(() => AtriumNavHost.act("split-right"));
    await page.waitForFunction(() => [...document.querySelectorAll(".split-sash")].some(s => s.getClientRects().length && s.checkVisibility()));
    covered.push(await stolen("split-pane sash", ".split-sash", [-40, 0]));
    await page.evaluate(() => AtriumNavHost.act("split-toggle"));

    // A floating window's title bar.
    const id = await page.evaluate(() => document.getElementById("inspector").closest("[data-dock-panel]").dataset.dockPanel);
    await page.evaluate(id => AtriumDock.moveTo(id, {area:"float", rect:{x:40, y:60, w:420, h:360}}), id);
    await page.waitForFunction(() => !!document.getElementById("inspector").closest(".dock-float"));
    covered.push(await stolen("floating window bar", ".dock-float .dock-float-bar", [60, 40]));
    await page.evaluate(id => AtriumDock.moveTo(id, {area:"right", mode:"end"}), id);

    // The Messages column grip, and its height grip (drawn when Messages stands on its own).
    await page.evaluate(() => AtriumNavHost.act("messages"));
    await page.waitForFunction(() => !!document.querySelector(".msg-panel")?.closest("[data-dock-panel]"));
    // Wide enough for its table, whose header has the grips.
    await page.evaluate(() => AtriumDock.moveTo(document.querySelector(".msg-panel").closest("[data-dock-panel]").dataset.dockPanel, {area:"bottom", mode:"end"}));
    await page.waitForFunction(() => [...document.querySelectorAll(".msg-col-grip")].some(g => g.getBoundingClientRect().width > 0));
    covered.push(await stolen("Messages column grip", ".msg-col-grip", [30, 0]));
    await page.evaluate(() => { const g = document.querySelector(".msg-grip"); g.style.cssText = "display:block;position:absolute;left:0;right:0;top:0;height:6px;z-index:9"; });
    covered.push(await stolen("Messages height grip", ".msg-grip", [0, -30], "() => document.querySelector('.msg-grip').parentElement.style.height"));
    await page.evaluate(() => { document.querySelector(".msg-grip").style.cssText = ""; });

    // The helper: a handle removed mid-drag ends its drag on a release elsewhere; a lost capture ends it at once.
    await page.evaluate(() => {
      const h = Object.assign(document.createElement("div"), {id:"pd-handle"});
      h.style.cssText = "position:fixed;left:300px;top:300px;width:40px;height:40px;z-index:9";
      document.body.append(h);
      globalThis.__pd = {moves:0, ends:[]};
      h.addEventListener("pointerdown", e => AtriumPointerDrag.follow(h, e, {move: () => __pd.moves++, end: ev => __pd.ends.push(ev?.type || null)}));
    });
    await page.mouse.move(320, 320); await page.mouse.down(); await page.mouse.move(330, 330, {steps:2});
    await page.evaluate(() => document.getElementById("pd-handle").remove());
    await page.mouse.move(600, 600, {steps:2}); await page.mouse.up();
    const removed = await page.evaluate(() => ({moves:__pd.moves > 0, ends:__pd.ends}));
    assert.equal(removed.moves, true, "the helper follows the pointer's moves");
    assert.equal(removed.ends.length, 1, "a handle removed mid-drag ends its drag exactly once: " + removed.ends.join());
    assert.ok(["pointerup", "lostpointercapture"].includes(removed.ends[0]), "it ends on the release or the lost capture: " + removed.ends[0]);

    assert.deepEqual(errors, []);
    console.log("PASS pointer drags end with their capture: " + covered.join(", ") + "; a removed handle's drag ends once");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({headless:true, ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})}, pointerDrag, error => { console.error(error); process.exitCode = 1; });
module.exports = pointerDrag;
