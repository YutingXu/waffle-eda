"use strict";

// Layers (docs/design-system.md › Layers, shell/ui/owner-layer.js): an open app bar menu draws above floating
// panels; decorations that belong to one element join that element's layer, so what covers the element
// covers them, and they follow and are cut to the visible part of it (net-name completion over a field
// in a scrolled Properties panel, the pin-swap chip and timing readout over the canvas). A select's list
// leaves with its select, and a dock sash drag ends with its capture even when the sash is removed.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function ownerLayers(browser) {
  const page = await browser.newPage({viewport:{width:1400, height:900}, reducedMotion:"reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb" && !!globalThis.WaffleDock?.current?.());
    const top = (x, y) => page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e && (e.closest(".menu-items") ? "menu" : e.closest(".dock-float") ? "float" : e.className); }, [x, y]);

    // The placement hint and a card opened at the canvas's end leave each other uncovered.
    assert.deepEqual(await page.evaluate(async () => {
      const [hints] = await WaffleLazy.need(["WaffleSyncStatus"]), h = WaffleNavHost, box = n => n.getBoundingClientRect(), out = [];
      const over = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      await hints.hint({board:h.doc().id});
      for (const [id, card] of [["view-config", ".vc-panel"], ["selection-memory", ".selection-memory-card"]]) {
        const need = WaffleLazy.forAction(id, "pcb"); if (need) await WaffleLazy.need(need);
        h.act(id); let n; while (!(n = document.querySelector(card))?.checkVisibility()) await new Promise(done => setTimeout(done, 20));
        out.push(!over(box(document.querySelector(".sync-hint")), box(n))); h.act(id);
      }
      hints.closeHint(); return out;
    }), [true, true], "the placement hint and another card do not cover each other");

    // Floating notices, from their real callers: one shows at a time, a warning before the others, and none covers the
    // layer bar or the status bar, in a small window and over an open bottom dock too.
    const notices = await page.evaluate(async () => {
      const [recover] = await WaffleLazy.need(["WaffleRecover", "WaffleRevisionsUI", "WaffleFaultNotice", "WaffleSyncStatus"]), h = WaffleNavHost, seen = {};
      const shown = () => [...document.querySelectorAll(".ui-notice[data-floating]")].filter(n => n.checkVisibility()).map(n => n.className.replace(/ui-notice ?/, "") || "fault");
      WaffleRevisionRecord.allow(() => h.edit(() => { h.project().revision = {letter:"A", status:"released"}; }, "Release", [{fields:["revision"]}]), h.project()); WaffleRevisionsUI.sync(true);
      seen.released = shown();
      // The placement hint is a card, not a notice: it covers none and no control floats over it.
      await WaffleSyncStatus.hint({board:h.doc().id}); const card = document.querySelector(".sync-hint"), c = card.getBoundingClientRect();
      seen.hint = [...shown(), card.matches(".ui-popover") && card.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2)), document.activeElement === card.querySelector("button")];
      recover.warning({}, h, "Autosave stopped."); seen.warning = shown();
      const key = WaffleFaults.service({id:"qa-notice", owner:"test", recovery:"rebuild", restarts:0, name:"qa", says:"A test worker stopped."});
      WaffleFaults.lost(key, "crash"); seen.fault = shown(); WaffleFaults.close(key); seen.back = shown();
      return seen;
    });
    assert.deepEqual(notices, {released:["revision-banner"], hint:["revision-banner", true, false], warning:["recover-warning"], fault:["fault-notice"], back:["recover-warning"]}, "one floating notice at a time");
    // The keyboard in a notice that another covers, or that goes, moves to the one shown, else to the drawing: never to
    // the page, and never onto a command that the next key would run.
    const keyboard = await page.evaluate(async () => {
      const at = () => { const n = document.activeElement; return n === WaffleNavHost.canvas() ? "drawing" : n === document.body ? "page" : n.className.replace(/ui-notice ?/, ""); };
      const settled = () => new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))), out = [], after = async run => { await run(); await settled(); out.push(at()); };
      WaffleSyncStatus.closeHint(); WaffleRecover.hideWarning(); document.querySelector(".revision-banner-more").focus();
      await after(() => WaffleRecover.warning({}, WaffleNavHost, "Autosave stopped."));
      document.querySelector(".recover-warning button:last-child").focus();
      await after(() => document.activeElement.click());
      document.querySelector(".revision-banner-more").focus();
      await after(() => { delete WaffleNavHost.project().revision; WaffleRevisionsUI.sync(true); });
      await WaffleSyncStatus.hint({board:WaffleNavHost.doc().id}); document.querySelector(".sync-hint [data-variant=primary]").focus();
      await after(() => document.activeElement.click());
      const key = WaffleFaults.service({id:"qa-keys", owner:"test", recovery:"rebuild", restarts:0, name:"qa", says:"A test worker stopped."});
      WaffleFaults.lost(key, "crash"); document.querySelector(".fault-notice button").focus();
      await after(() => document.activeElement.click()); WaffleFaults.close(key);
      // Elsewhere, a notice takes nothing.
      document.querySelector(".statusbar button:not([hidden])").focus(); const own = document.activeElement;
      WaffleRecover.warning({}, WaffleNavHost, "Autosave stopped."); await settled(); out.push(document.activeElement === own);
      return out;
    });
    assert.deepEqual(keyboard, ["recover-warning", "revision-banner", "drawing", "drawing", "drawing", true], "the keyboard after a notice is covered or goes");
    // A notice that comes or goes beside a split leaves the second pane as it is.
    assert.equal(await page.evaluate(async () => {
      WaffleNavHost.openSplit("right"); await new Promise(done => setTimeout(done, 400));
      const pane = [...document.querySelectorAll("#editor-panes > .split-pane")].at(-1); let played = 0;
      pane.addEventListener("animationstart", e => { if (e.target === pane) played++; });
      WaffleRecover.hideWarning(); await new Promise(done => setTimeout(done, 200)); WaffleRecover.warning({}, WaffleNavHost, "Autosave stopped.");
      await new Promise(done => setTimeout(done, 200)); WaffleNavHost.closeSplit?.(); return played;
    }), 0, "the second pane does not fade in again");
    const covered = () => page.evaluate(() => { const notice = [...document.querySelectorAll(".ui-notice[data-floating]")].find(n => n.checkVisibility()), r = notice.getBoundingClientRect();
      const bars = [...document.querySelectorAll(".layer-bar, .statusbar, #dock-bottom")].map(n => [n.className, n.getBoundingClientRect()]).filter(([, b]) => b.height);
      return {inView:r.height > 0 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(".ui-notice") === notice, over:bars.filter(([, b]) => r.bottom > b.top && r.top < b.bottom).map(([name]) => name)}; });
    for (const [width, height] of [[1400, 900], [1024, 720]]) {
      await page.setViewportSize({width, height});
      assert.deepEqual(await covered(), {inView:true, over:[]}, "a floating notice covers no bar at " + width + " px");
    }
    await page.setViewportSize({width:1400, height:900});
    await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("constraints", "pcb")); WaffleNavHost.act("constraints"); });
    await page.waitForFunction(() => document.getElementById("dock-bottom").offsetHeight > 60);
    assert.deepEqual(await covered(), {inView:true, over:[]}, "nor the bottom dock");
    await page.evaluate(() => { document.querySelector(".cm-tool").close(); WaffleRecover.hideWarning(); WaffleSyncStatus.closeHint(); delete WaffleNavHost.project().revision; WaffleRevisionsUI.sync(true); });
    await page.waitForFunction(() => ![...document.querySelectorAll(".ui-notice[data-floating]")].some(n => n.checkVisibility()));

    // An open File menu draws above a floating panel under it.
    await page.evaluate(() => WaffleNavHost.act("messages"));
    const id = await page.evaluate(() => document.getElementById("inspector").closest("[data-dock-panel]").dataset.dockPanel);
    await page.evaluate(id => WaffleDock.moveTo(id, {area:"float", rect:{x:0, y:30, w:420, h:420}}), id);
    await page.waitForFunction(() => document.getElementById("inspector").closest(".dock-float"));
    await page.locator(".appbar .work-menu > summary").first().click();
    const item = await page.locator(".appbar .work-menu[open] .menu-items button").first().boundingBox();
    assert.equal(await top(item.x + item.width / 2, item.y + item.height / 2), "menu", "an open menu draws above a floating panel");
    await page.keyboard.press("Escape");
    // A scroll thumb in a floating panel moves with the panel.
    await page.evaluate(async () => { await WaffleLazy.need("WaffleOverlayScroll"); const i = document.getElementById("inspector");
      i.append(Object.assign(document.createElement("div"), {id:"tall-probe", style:"height:2000px"})); i.scrollTop = 50; WaffleOverlayScroll.show(i); });
    await page.waitForFunction(() => document.querySelector(".dock-float .ui-scroll-thumb[data-axis=v]"));
    const offset = () => page.evaluate(() => { const t = document.querySelector(".dock-float .ui-scroll-thumb[data-axis=v]").getBoundingClientRect(),
      i = document.getElementById("inspector").getBoundingClientRect(); return [Math.round(i.right - t.right), Math.round(t.top - i.top)]; });
    const before = await offset();
    await page.evaluate(() => { const f = document.querySelector(".dock-float"); f.style.left = parseFloat(getComputedStyle(f).left) + 150 + "px"; f.style.top = parseFloat(getComputedStyle(f).top) + 80 + "px"; });
    assert.deepEqual(await offset(), before, "a floating panel's scroll thumb moves with the panel");
    await page.evaluate(() => document.getElementById("tall-probe").remove());
    await page.evaluate(id => WaffleDock.moveTo(id, {area:"right", mode:"end"}), id);
    await page.waitForFunction(() => !document.getElementById("inspector").closest(".dock-float"));

    // Net-name completion over a field in Properties: in the field's layer (not the body), following the
    // panel as it scrolls and cut to what can be seen of the field.
    await page.setViewportSize({width:1400, height:460});
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleNaming"); await WaffleLazy.need("WaffleSignals");
      const p = Waffle.project("Naming", []), sch = p.documents[0];
      ["USB_DP", "USB_DM", "SPI_MOSI"].forEach((n, k) => sch.items.push({id:"l" + k, kind:"netlabel", text:n, x:0, y:k * 5}));
      WaffleSignals.attach(p);
      const inspector = document.getElementById("inspector");
      const pad = Object.assign(document.createElement("div"), {style:"height:900px"});
      const label = document.createElement("label"), input = Object.assign(document.createElement("input"), {id:"nm-probe"});
      label.append(input); inspector.append(pad, label);
      WaffleNaming.attach(input, {kind:"netlabel", project:() => p});
      inspector.scrollTop = inspector.scrollHeight;
      input.focus(); input.value = "USB_D";
      input.dispatchEvent(Object.assign(new Event("input", {bubbles:true}), {inputType:"insertText"}));
    });
    await page.waitForSelector(".nm-ghost");
    const ghost = () => page.evaluate(() => { const g = document.querySelector(".nm-ghost"), i = document.getElementById("nm-probe");
      const gr = g.getBoundingClientRect(), ir = i.getBoundingClientRect();
      return {parent:g.parentElement === document.body ? "body" : g.parentElement.id || g.parentElement.className, dy:Math.round(gr.top - ir.top),
        hidden:getComputedStyle(g).visibility === "hidden", clip:g.style.clipPath}; });
    const g0 = await ghost();
    assert.notEqual(g0.parent, "body", "the completion joins the field's layer, not the body");
    assert.equal(g0.dy, 0, "the completion sits on its field");
    await page.evaluate(() => { const i = document.getElementById("inspector"); i.scrollTop -= 40; });
    await page.waitForFunction(() => { const g = document.querySelector(".nm-ghost"), i = document.getElementById("nm-probe");
      return Math.round(g.getBoundingClientRect().top - i.getBoundingClientRect().top) === 0; }, null, {timeout:2000});
    await page.evaluate(() => { const i = document.getElementById("inspector"); i.scrollTop -= 4000; });
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".nm-ghost")).visibility === "hidden", null, {timeout:2000});
    await page.evaluate(() => { const i = document.getElementById("inspector"), f = document.getElementById("nm-probe");
      const fr = f.getBoundingClientRect(), ir = i.getBoundingClientRect(); i.scrollTop += fr.top + fr.height / 2 - (ir.top + i.clientTop + i.clientHeight); });
    await page.waitForFunction(() => /inset\(/.test(document.querySelector(".nm-ghost")?.style.clipPath || ""), null, {timeout:2000});
    assert.equal((await ghost()).hidden, false, "a half-shown field shows the part of its completion that can be seen");
    await page.evaluate(() => { document.getElementById("nm-probe").closest("label").previousElementSibling.remove(); document.getElementById("nm-probe").closest("label").remove(); });
    await page.setViewportSize({width:1400, height:900});

    // A decoration leaves with its owner at once, with no pointer event after it: a select's option list
    // in the body goes when the select is removed while the list has focus (an inspector rebuilt).
    const list = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleSelectPopup");
      const s = document.createElement("select"); s.id = "leave-probe";
      for (const n of ["One", "Two", "Three"]) s.append(new Option(n));
      document.getElementById("inspector").append(s);
      WaffleSelectPopup.open(s);
      const box = WaffleSelectPopup.element(), inBody = box?.parentElement === document.body;
      s.remove();
      await new Promise(r => setTimeout(r, 0));
      return {inBody, open:WaffleSelectPopup.isOpen(), shown:!!box?.isConnected};
    });
    assert.deepEqual(list, {inBody:true, open:false, shown:false}, "a select's list leaves with its select");
    // An open select popup consumes Delete/Backspace/Meta+Z without leaking them to the editor.
    const selectKeys = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleSelectPopup");
      const h = WaffleNavHost, d = h.doc(), first = d.items[0];
      if (first) h.select?.([first.id], first.id);
      const countBefore = d.items.length;
      const s = document.createElement("select"); s.id = "key-probe";
      for (const n of ["One", "Two"]) s.append(new Option(n));
      document.getElementById("inspector").append(s);
      WaffleSelectPopup.open(s);
      return {countBefore, hadItem: !!first, open: WaffleSelectPopup.isOpen()};
    });
    assert.equal(selectKeys.open, true);
    await page.keyboard.press("Delete");
    await page.keyboard.press("Backspace");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    const afterKeys = await page.evaluate(() => {
      const h = WaffleNavHost, count = h.doc().items.length;
      WaffleSelectPopup.close(false);
      document.getElementById("key-probe")?.remove();
      return count;
    });
    assert.equal(afterKeys, selectKeys.countBefore, "select popup stops Delete/Backspace/Undo from reaching the editor");

    // Context menu and Active Bar flyouts close when their anchor is removed asynchronously.
    const floating = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleContextMenu", "WaffleActiveBarMenu"]);
      const host = document.getElementById("inspector");
      const trigger = document.createElement("button"); trigger.textContent = "Menu"; host.append(trigger);
      WaffleContextMenu.dropdown(trigger, [{label:"Item", enabled:true, run() {}}]);
      const ctxOpen = WaffleContextMenu.isOpen();
      trigger.remove();
      await new Promise(r => setTimeout(r, 0));
      const ctxClosed = !WaffleContextMenu.isOpen();

      const barBtn = document.createElement("button");
      barBtn.dataset.toolGroup = "select";
      barBtn.setAttribute("aria-label", "Probe");
      host.append(barBtn);
      const fly = WaffleActiveBar.open(barBtn);
      await new Promise(r => setTimeout(r, 0));
      const flyOpen = !!fly?.isConnected;
      barBtn.remove();
      await new Promise(r => setTimeout(r, 0));
      const flyClosed = !fly?.isConnected;
      return {ctxOpen, ctxClosed, flyOpen, flyClosed};
    });
    assert.deepEqual(floating, {ctxOpen:true, ctxClosed:true, flyOpen:true, flyClosed:true},
      "context menu and active bar flyout close when their anchor leaves the DOM");

    // Spatial-motion tab drag ends on window blur, capture dragend, or removed tab/strip.
    const tabDrag = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleSpatialMotion");
      const strip = document.createElement("div"); strip.style.display = "flex";
      const t1 = document.createElement("button"); t1.className = "document-tab"; t1.dataset.tab = "tab1"; t1.draggable = true;
      const t2 = document.createElement("button"); t2.className = "document-tab"; t2.dataset.tab = "tab2"; t2.draggable = true;
      strip.append(t1, t2); document.body.append(strip);
      WaffleSpatialMotion.tabs(strip, () => {});
      const start = el => { const e = new DragEvent("dragstart", {bubbles:true, cancelable:true, dataTransfer:new DataTransfer()}); el.dispatchEvent(e); };
      start(t1);
      const active1 = !!WaffleSpatialMotion.dragOrder(strip);
      window.dispatchEvent(new Event("blur"));
      const afterBlur = WaffleSpatialMotion.dragOrder(strip);
      start(t1);
      const active2 = !!WaffleSpatialMotion.dragOrder(strip);
      document.dispatchEvent(new DragEvent("dragend", {bubbles:true}));
      const afterDragEnd = WaffleSpatialMotion.dragOrder(strip);
      start(t1);
      const active3 = !!WaffleSpatialMotion.dragOrder(strip);
      t1.remove();
      await new Promise(r => setTimeout(r, 0));
      const afterRemove = WaffleSpatialMotion.dragOrder(strip);
      strip.remove();
      return {active1, afterBlur, active2, afterDragEnd, active3, afterRemove};
    });
    assert.deepEqual(tabDrag, {active1:true, afterBlur:null, active2:true, afterDragEnd:null, active3:true, afterRemove:null},
      "tab drag session cleans up on blur, capture dragend and DOM removal");

    // A drag ends with its capture: a dock sash removed mid-drag (a render after Escape closed the panel
    // beside it) gets no release, and the body must not keep dock-resizing (no cursors, no selection).
    const sash = await page.evaluate(() => { const s = [...document.querySelectorAll(".dock-sash")].find(s => s.getClientRects().length && s.getBoundingClientRect().height > 40);
      const r = s.getBoundingClientRect(); s.id = "sash-probe"; return {x:r.left + r.width / 2, y:r.top + r.height / 2}; });
    await page.mouse.move(sash.x, sash.y);
    await page.mouse.down();
    await page.mouse.move(sash.x - 10, sash.y, {steps:2});
    assert.equal(await page.evaluate(() => document.body.classList.contains("dock-resizing")), true, "a sash drag marks the body");
    await page.evaluate(() => document.getElementById("sash-probe").remove());
    await page.mouse.move(sash.x - 20, sash.y, {steps:2});
    await page.mouse.up();
    assert.equal(await page.evaluate(() => document.body.classList.contains("dock-resizing")), false, "a sash removed mid-drag leaves the body as it was");
    await page.evaluate(() => WaffleDock.render());

    // Canvas decorations join the canvas's layer: the pin-swap chip and the timing readout.
    const layered = await page.evaluate(async () => {
      const canvas = WaffleNavHost.canvas(), body = document.body;
      const host = WaffleLayer.layer(canvas);
      return {host:host === body ? "body" : host.id || host.className};
    });
    assert.notEqual(layered.host, "body", "a canvas's layer is inside the workbench, not the body");
    assert.deepEqual(errors, []);
    console.log("PASS layers: menus above floating panels; completion, canvas hints and readouts join their owner's layer");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel:"chrome"}, ownerLayers, error => { console.error(error); process.exitCode = 1; });
module.exports = ownerLayers;
