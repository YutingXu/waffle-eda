"use strict";

// A pointer drag ends when its capture ends (shell/ui/pointer-drag.js, docs/design-system.md › Layers).
//
// Stolen capture, for every handle that drags through WafflePointerDrag.follow: the handle is dragged
// with the mouse, another element takes the pointer's capture and the button is released over it, as
// when a dialog or the system grabs the pointer mid-drag. The handle never hears that release. Moves
// and a release sent to the handle afterwards (the pointer crossing it, a later click on it) must
// leave what it drives as it was: before the fix a handle kept following every hover, or (the notebook
// table grip) applied a stale resize on the next release over it. The handles: the UI kit splitter, a
// dock sash, the split-pane sash, a floating window's title bar, the Messages column and height grips,
// the BOM Columns panel edge and column grips, the Constraint manager column grips, the
// view configuration title bar, the visual comparison's change-list sash and swipe divider, the
// scripting console sash, the PCB List grip, the minimap and the notebook table column grip.
//
// A release the page never hears, for the same handles and for a part on both canvases: the pointer comes back with no
// button held, and nothing follows it. In WebKit the buttons of a move are no such news (the last move of a quick drag
// says none): there the drag goes on to its release.
//
// A drag with nothing to show for itself until its release (a dock tab, a slide) commits on that release alone: a
// lost release, a cancel and Escape (a dock tab) leave everything as it was, and another pointer neither steers nor
// ends it. A tool's tab dragged out of the window still takes the tool with it.
//
// By finger: each handle has touch-action:none, or the browser pans and cancels the drag. The bar of a floating window
// and a column grip are dragged by touch to the end; a finger on a panel's tab stays the strip's.
//
// Release commits, with a mouse, a pen and a touch: the comparison's change-list width is saved, the
// minimap's view jump settles, and the table column takes its new width. Then the helper itself: a
// handle removed mid-drag ends its drag exactly once.
//
// Two handles already ended on a lost capture before they moved to the helper, the Preferences title
// bar and the command palette's swipe grip; reverting them is caught by layer_lint.py (rule 5).
// Run standalone: node tests/ui/browser-pointer-drag.js
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

async function demo(browser, {touch = false, userAgent} = {}) {
  const page = await browser.newPage({userAgent, viewport:{width:1400, height:900}, reducedMotion:"reduce", hasTouch:touch});
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  page.setDefaultTimeout(15000);
  await page.goto(APP);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb" && !!globalThis.WaffleDock?.current?.() && !document.querySelector("dialog.sp-dialog[open]"));
  // The element that takes the capture, away from every handle.
  await page.evaluate(() => {
    const t = Object.assign(document.createElement("div"), {id:"pd-thief"});
    t.style.cssText = "position:fixed;left:1380px;top:880px;width:16px;height:16px;z-index:2147483647";
    document.documentElement.append(t);
  });
  return page;
}

// The first match of selector the pointer reaches at its centre, and its index among the matches, to
// find it again after a re-render replaces it (a header painted afresh on release).
const reach = (page, selector) => page.evaluate(selector => {
  const all = [...document.querySelectorAll(selector)];
  const index = all.findIndex(n => { const r = n.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 0 && r.height > 0 && !!e && (e === n || n.contains(e)); });
  if (index < 0) return null;
  const r = all[index].getBoundingClientRect(); return {selector, index, x:r.left + r.width / 2, y:r.top + r.height / 2};
}, selector);

// Drag the handle by dx, dy; take its capture; release; then cross it and release over it.
// where reads what the drag drives (the handle's own position unless given). live: the drag shows
// while it moves (the table grip only resizes on release). finger: a finger drags the handle too.
async function stolen(page, name, selector, [dx, dy], {where = null, live = true, finger = true} = {}) {
  const box = await reach(page, selector);
  assert.ok(box, name + ": its handle is shown");
  if (finger) assert.equal(await page.evaluate(box => getComputedStyle(document.querySelectorAll(box.selector)[box.index]).touchAction, box), "none", name + ": the browser leaves a finger's drag to it");
  const at = () => page.evaluate(([box, where]) => {
    if (where) return String((0, eval)(where)());
    const r = document.querySelectorAll(box.selector)[box.index].getBoundingClientRect(); return Math.round(r.left) + "," + Math.round(r.top);
  }, [box, where]);
  const start = await at();
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + dx, box.y + dy, {steps:4});
  await frames(page);
  const dragged = await at();
  await page.evaluate(() => document.getElementById("pd-thief").setPointerCapture(1));
  // The next pointer event delivers the capture to the thief; the release goes to it.
  await page.mouse.move(box.x + dx + 1, box.y + dy + 1);
  await page.mouse.up();
  await frames(page);
  const released = await at();
  // The pointer crosses the handle with no button held, then a release lands on it.
  await page.evaluate(([box, dx, dy]) => {
    const h = document.querySelectorAll(box.selector)[box.index], r = h.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const send = (type, k) => h.dispatchEvent(new PointerEvent(type, {bubbles:true, composed:true, pointerId:1, pointerType:"mouse", isPrimary:true, clientX:x + dx * 2 * k, clientY:y + dy * 2 * k}));
    for (let k = 1; k <= 3; k++) send("pointermove", k);
    send("pointerup", 4);
  }, [box, dx, dy]);
  await frames(page);
  const crossed = await at();
  if (live) assert.notEqual(dragged, start, name + ": the drag moves it (" + start + " → " + dragged + ")");
  assert.equal(crossed, released, name + ": once its capture is taken, the drag is over and a hover or release no longer moves it (" + released + " → " + crossed + ")");
  await unheard(page, name, await reach(page, selector), [dx, dy], at);
  return name;
}

// Press at (x, y); the pointer comes back with no button held, before Chromium has reported the capture (it then
// reports no lost one either). at() reads what the press drives. held: the button is down all the same
// (Chromium takes the capture away by such a move, WebKit does not: the page then goes without).
async function unheard(page, name, {x, y}, [dx, dy], at, {held = false} = {}) {
  const cdp = await page.context().newCDPSession(page);
  await page.mouse.move(x, y); await page.mouse.down();
  const pressed = await at();
  for (const k of [1, 2]) await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", x:x + dx * k, y:y + dy * k, button:"none", buttons:0});
  await frames(page);
  if (!held) assert.equal(await at(), pressed, name + ": the pointer back with no button held moves nothing");
  await page.mouse.up(); await cdp.detach(); await frames(page);
  if (held) assert.notEqual(await at(), pressed, name + ": a drag whose moves name no button commits on its release");
}

// The centre of a part that a press on the canvas would take, in the document of that kind.
const partOn = (page, kind) => page.evaluate(async kind => {
  const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === kind).id);
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const c = h.canvas(), b = c.getBoundingClientRect();
  for (const i of h.doc().items) if (i.kind === "part") {
    const s = h.view().worldToScreen([i.x, i.y]), x = b.left + s[0], y = b.top + s[1];
    if (document.elementFromPoint(x, y) === c && h.pressTakes({target:c, clientX:x, clientY:y, pointerType:"mouse"})?.item === i) return {id:i.id, x, y};
  }
}, kind);

// A drag from (x, y) by dx, dy with a mouse, a pen or a touch, as real input through the DevTools protocol.
async function press(page, cdp, kind, {x, y}, [dx, dy]) {
  const steps = 5, at = k => ({x:Math.round(x + dx * k / steps), y:Math.round(y + dy * k / steps)});
  if (kind === "touch") {
    await cdp.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[{...at(0), id:1}]});
    for (let k = 1; k <= steps; k++) await cdp.send("Input.dispatchTouchEvent", {type:"touchMove", touchPoints:[{...at(k), id:1}]});
    await cdp.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
  } else {
    const pointerType = kind === "pen" ? "pen" : "mouse";
    await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...at(0), pointerType});
    await cdp.send("Input.dispatchMouseEvent", {type:"mousePressed", ...at(0), button:"left", buttons:1, clickCount:1, pointerType});
    for (let k = 1; k <= steps; k++) await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...at(k), button:"left", buttons:1, pointerType});
    await cdp.send("Input.dispatchMouseEvent", {type:"mouseReleased", ...at(steps), button:"left", buttons:0, clickCount:1, pointerType});
  }
  await frames(page);
}

// The visual comparison of the working design against itself with one part moved.
async function openCompare(page) {
  await page.evaluate(async () => {
    const [V] = await Promise.all([WaffleLazy.need("WaffleDiffView"), WaffleLazy.need("WaffleGitPicker")]);
    const h = WaffleNavHost, before = JSON.parse(JSON.stringify(h.project())), part = h.doc().items.find(i => i.kind === "part");
    h.edit(() => { part.x += 1.27; }, "Move part", [part]);
    const after = await WaffleGit.readSpec({type:"working"}, h);
    await V.start({project:before, label:"before"}, {project:after.project, label:after.label, working:true});
  });
  await page.waitForFunction(() => !!document.querySelector("section.dv .dv-side-sash")?.getClientRects().length);
}

// The notebook table editor on a schematic, upgraded to a full table.
async function openTable(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    await WaffleLazy.need("WaffleSheetWidgetEditor"); const i = WaffleSheetWidgets.make("table", [12, 20]);
    h.edit(() => { h.doc().items.push(i); }, "Place table", [i]); await WafflePrefs.set("butter.tables", true); h.select([i.id], i.id); WaffleSheetWidgetEditor.open(i.id, h);
  });
  await page.getByRole("button", {name:"Upgrade to full table"}).click();
  await page.getByRole("dialog", {name:"Edit table", exact:true}).getByRole("grid").waitFor();
  await page.waitForFunction(() => !!document.querySelector(".table-resize")?.getClientRects().length);
}
const tableWidth = "() => document.querySelector('.table-resize').closest('.table-col').getBoundingClientRect().width.toFixed(1)";

// A drag that shows a ghost or a line and commits on release: every other end leaves state() as it was, and no trace.
async function onlyRelease(page, name, handle, to, {state, trace, escape = false}) {
  const cdp = await page.context().newCDPSession(page), read = f => page.evaluate(f => (0, eval)(f)(), f), before = await read(state);
  const move = (x, y, buttons = 1) => cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", x, y, button:buttons ? "left" : "none", buttons});
  const other = (type, x, y) => page.evaluate(([type, x, y]) => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent(type, {bubbles:true, composed:true, pointerId:77, pointerType:"touch", clientX:x, clientY:y})), [type, x, y]);
  const ENDS = {
    "a lost release": async at => { await move(to.x + 9, to.y + 9, 0); await move(at.x, at.y, 0); },
    "a cancel": () => page.evaluate(({x, y}) => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent("pointercancel", {bubbles:true, composed:true, pointerId:1})), to),
    ...(escape && {Escape: () => page.keyboard.press("Escape")}),
  };
  for (const [end, act] of Object.entries(ENDS)) {
    const at = await reach(page, handle);
    assert.ok(at, name + ": its handle is shown");
    await page.mouse.move(at.x, at.y); await page.mouse.down(); await move((at.x + to.x) / 2, (at.y + to.y) / 2); await move(to.x, to.y);
    const shown = await read(trace);
    assert.ok(shown, name + ": the drag shows");
    await other("pointermove", 500, 300); await other("pointerup", 500, 300);
    assert.equal(await read(trace), shown, name + ": another pointer neither steers nor ends it");
    await act(at); await frames(page);
    assert.equal(await read(trace), null, name + ": " + end + " ends it");
    await page.mouse.up(); await frames(page);
    assert.equal(await read(state), before, name + ": " + end + " leaves everything as it was");
  }
  const at = await reach(page, handle);
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, {steps:3}); await page.mouse.up();
  await page.waitForFunction(([state, before]) => (0, eval)(state)() !== before, [state, before]);
  assert.equal(await read(trace), null, name + ": the release ends it");
  await cdp.detach();
  return name;
}

async function pointerDrag(browser) {
  const covered = [], pages = [];
  try {
    const page = await demo(browser);
    pages.push(page);
    const done = name => covered.push(name);

    // A part on each canvas: the canvas follows the pointer itself.
    const webkit = await demo(browser, {userAgent:"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"});
    pages.push(webkit);
    await webkit.evaluate(() => { Element.prototype.setPointerCapture = () => {}; });
    for (const p of [page, webkit]) for (const kind of ["schematic", "pcb"]) {
      const held = p === webkit, name = kind + " part" + (held ? " in WebKit" : "");
      const part = await partOn(p, kind), at = () => p.evaluate(id => { const i = WaffleNavHost.doc().items.find(i => i.id === id); return i.x + "," + i.y + (WaffleNavHost.undoSteps().history.length ? " edited" : ""); }, part.id);
      await unheard(p, name, part, [40, 30], at, {held});
      done(name);
    }

    // The UI kit splitter between two panes.
    await page.evaluate(async () => {
      const K = await WaffleLazy.need("WaffleUIKit");
      const row = Object.assign(document.createElement("div"), {id:"pd-row"});
      row.style.cssText = "position:fixed;left:200px;top:120px;width:600px;height:200px;display:flex;z-index:9;background:var(--panel-bg,#fff)";
      const left = Object.assign(document.createElement("div"), {id:"pd-left"}); left.style.cssText = "flex:none;width:200px";
      const s = K.splitter({label:"Resize probe", onResize: d => { left.style.width = left.offsetWidth + d + "px"; }}); s.id = "pd-splitter";
      row.append(left, s, document.createElement("div")); document.body.append(row);
    });
    done(await stolen(page, "UI kit splitter", "#pd-splitter", [40, 0]));
    await page.evaluate(() => document.getElementById("pd-row").remove());

    // A dock sash beside a side area.
    done(await stolen(page, "dock sash", ".dock-sash[data-sash=left], .dock-sash[data-sash=right]", [-30, 0]));

    // The split-pane sash between two editor panes.
    await page.evaluate(() => WaffleNavHost.act("split-right"));
    await page.waitForFunction(() => [...document.querySelectorAll(".split-sash")].some(s => s.getClientRects().length && s.checkVisibility()));
    done(await stolen(page, "split-pane sash", ".split-sash", [-40, 0]));
    await page.evaluate(() => WaffleNavHost.act("split-toggle"));

    // A floating window's title bar: its tab strip (the empty space between the tab and Dock).
    const id = await page.evaluate(() => document.getElementById("inspector").closest("[data-dock-panel]").dataset.dockPanel);
    await page.evaluate(id => WaffleDock.moveTo(id, {area:"float", rect:{x:40, y:60, w:420, h:360}}), id);
    await page.waitForFunction(() => !!document.getElementById("inspector").closest(".dock-float"));
    done(await stolen(page, "floating window bar", ".dock-float > .dock-group > .dock-tabs", [60, 40], {where:"() => { const r = document.querySelector('.dock-float').getBoundingClientRect(); return Math.round(r.left) + ',' + Math.round(r.top); }"}));
    await page.evaluate(id => WaffleDock.moveTo(id, {area:"right", mode:"end"}), id);

    // A panel's tab: a floating window where it is dropped on the canvas; a window of its own beyond the edge.
    const layout = "() => JSON.stringify(WaffleDock.current())", ghost = "() => document.querySelector('.dock-ghost')?.style.transform || null";
    done(await stolen(page, "panel tab", "[data-dock-tab=components]", [-300, 200], {where:ghost, finger:false}));
    done(await onlyRelease(page, "panel tab's drop", "[data-dock-tab=components]", {x:620, y:420}, {state:layout, trace:ghost, escape:true}));
    await page.evaluate(() => WaffleDock.moveTo("components", {area:"right", mode:"end"}));
    // Only a tool leaves the window.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleToolWindow"); (await WaffleLazy.need("WaffleFindReplace")).open();
      globalThis.__pdOut = []; globalThis.__pdTool = WaffleToolWindow; globalThis.WaffleToolWindow = {...WaffleToolWindow, detach: id => __pdOut.push(id)};
    });
    await page.waitForFunction(() => !!document.querySelector("[data-dock-tab=find-replace]")?.getClientRects().length);
    await frames(page);
    const tool = await reach(page, "[data-dock-tab=find-replace]");
    await page.mouse.move(tool.x, tool.y); await page.mouse.down(); await page.mouse.move(tool.x + 60, tool.y + 60, {steps:3}); await page.mouse.move(1470, 300, {steps:3});
    assert.equal(await page.evaluate(() => document.querySelector(".dock-ghost").textContent), "Detach to window");
    await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => { globalThis.WaffleToolWindow = __pdTool; WaffleToolSurface.get("find-replace").close(); return __pdOut; }), ["find-replace"], "dropped beyond the edge, the tool leaves the window");

    // A slide along its strip.
    await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.project().documents.find(d => d.kind === "schematic"), frame = WaffleSchObjects.make("frame", [0, 0], {w:60, h:40});
      h.edit(() => { d.items.push(frame); }, "Frame", [{doc:d, items:[frame]}]);
      h.act("views-panel");
      await WaffleLazy.need("WaffleButterEditor");
      for (const name of ["One", "Two", "Three"]) await WaffleButterEditor.apply("butter.slides.add", {name, source:{kind:"frame", documentId:d.id, frameId:frame.id}});
    });
    await page.getByRole("tab", {name:"Slides", exact:true}).click();
    await page.waitForFunction(() => document.querySelectorAll(".ui-thumb[data-id]").length === 3);
    // Wide enough for the three.
    await page.evaluate(() => WaffleDock.moveTo(document.querySelector(".ui-thumb[data-id]").closest("[data-dock-panel]").dataset.dockPanel, {area:"float", rect:{x:100, y:100, w:1000, h:400}}));
    await frames(page);
    const last = await page.evaluate(() => { const r = [...document.querySelectorAll(".ui-thumb[data-id]")].at(-1).getBoundingClientRect(); return {x:r.right - 4, y:r.top + r.height / 2}; });
    done(await onlyRelease(page, "slide's drop", ".ui-thumb[data-id]", last, {state:"() => [...document.querySelectorAll('.ui-thumb[data-id]')].map(t => t.dataset.id).join()",
      trace:"() => document.querySelector('.ui-drag-lift, .ui-drop-line') ? 'shown' : null"}));
    await page.evaluate(() => WaffleNavHost.act("views-panel"));

    // The Messages column grip, and its height grip (drawn when Messages stands on its own).
    await page.evaluate(() => WaffleNavHost.act("messages"));
    await page.waitForFunction(() => !!document.querySelector(".msg-panel")?.closest("[data-dock-panel]"));
    // Wide enough for its table, whose header has the grips.
    await page.evaluate(() => WaffleDock.moveTo(document.querySelector(".msg-panel").closest("[data-dock-panel]").dataset.dockPanel, {area:"bottom", mode:"end"}));
    await page.waitForFunction(() => [...document.querySelectorAll(".msg-col-grip")].some(g => g.getBoundingClientRect().width > 0));
    done(await stolen(page, "Messages column grip", ".msg-col-grip", [30, 0]));
    // A grip the dock hides is shown in place, so it can be dragged.
    const showGrip = selector => page.evaluate(selector => { document.querySelector(selector).style.cssText = "display:block;position:absolute;left:0;right:0;top:0;height:6px;z-index:9"; }, selector);
    const hideGrip = selector => page.evaluate(selector => { document.querySelector(selector).style.cssText = ""; }, selector);
    await showGrip(".msg-panel > .msg-grip");
    done(await stolen(page, "Messages height grip", ".msg-panel > .msg-grip", [0, -30], {where:"() => document.querySelector('.msg-panel').style.height"}));
    await hideGrip(".msg-panel > .msg-grip");
    await page.evaluate(() => WaffleNavHost.act("messages"));

    // The PCB List's height grip (drawn when the list stands on its own).
    await page.evaluate(() => WaffleNavHost.act("pcb-list"));
    await page.waitForFunction(() => !!document.querySelector(".pl-panel > .pl-grip"));
    await showGrip(".pl-panel > .pl-grip");
    done(await stolen(page, "PCB List grip", ".pl-panel > .pl-grip", [0, -30], {where:"() => document.querySelector('.pl-panel').style.height"}));
    await hideGrip(".pl-panel > .pl-grip");
    await page.evaluate(() => WaffleNavHost.act("pcb-list"));

    // The scripting console's top edge (drawn when the console stands on its own).
    await page.evaluate(() => WaffleNavHost.act("scripting-console"));
    await page.waitForFunction(() => !!document.querySelector(".script-console > .script-sash"));
    await showGrip(".script-console > .script-sash");
    done(await stolen(page, "scripting console sash", ".script-console > .script-sash", [0, -30], {where:"() => document.querySelector('.script-console').style.height"}));
    await hideGrip(".script-console > .script-sash");
    await page.evaluate(() => WaffleNavHost.act("scripting-console"));

    // The view configuration panel's title bar.
    await page.evaluate(async () => { WaffleNavHost.canvas().focus(); (await WaffleLazy.need("WaffleViewConfig")).open(); });
    await page.waitForFunction(() => !!document.querySelector(".vc-head")?.getClientRects().length);
    done(await stolen(page, "view configuration title bar", ".vc-head", [-60, 40]));
    await page.evaluate(() => WaffleViewConfig.close());

    // The minimap: dragging its view box moves the camera.
    await page.evaluate(() => WaffleNavHost.act("minimap"));
    await page.waitForFunction(() => !!document.querySelector(".cam-minimap-view")?.getClientRects().length);
    const camera = "() => JSON.stringify(WaffleNavHost.view().camera())";
    done(await stolen(page, "minimap", ".cam-minimap-view", [12, 8], {where:camera}));

    // The BOM: the Columns panel edge and a column grip.
    await page.evaluate(() => WaffleNavHost.act("bom"));
    await page.waitForFunction(() => !!document.querySelector("dialog.bom-dialog[open] .bom-panel-edge")?.getClientRects().length);
    done(await stolen(page, "BOM Columns panel edge", "dialog.bom-dialog[open] .bom-panel-edge", [-40, 0]));
    done(await stolen(page, "BOM column grip", "dialog.bom-dialog[open] thead .ui-sheet-resize", [40, 0]));
    await page.evaluate(() => document.querySelector("dialog.bom-dialog[open]").close());

    // The Constraint Manager: a column grip and the panel's height grip.
    // The closed BOM (a modal) leaves first: until then the page under it is inert.
    await page.waitForFunction(() => !document.querySelector("dialog.bom-dialog"));
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    // A tool: wait until the dock has placed it in the bottom area, where its grip stays.
    await page.waitForFunction(() => document.querySelector(".cm-tool")?.closest(".ui-tool-surface")?.dataset.dockHost === "bottom" &&
      !!document.querySelector(".cm-tool thead .ui-sheet-resize")?.getClientRects().length);
    await frames(page);
    done(await stolen(page, "Constraint manager column grip", ".cm-tool thead .ui-sheet-resize", [40, 0]));
    // Its height is the bottom dock's: the dock sash (above) resizes it.
    await page.evaluate(() => document.querySelector(".cm-tool").close());

    // The visual comparison: the change-list sash and, in Swipe, the divider.
    await openCompare(page);
    done(await stolen(page, "comparison change-list sash", "section.dv .dv-side-sash", [-40, 0]));
    await page.evaluate(() => WaffleDiffView.setMode("swipe"));
    await page.waitForFunction(() => !!document.querySelector("section.dv .dv-handle")?.getClientRects().length);
    done(await stolen(page, "comparison swipe divider", "section.dv .dv-handle", [80, 0]));
    await page.evaluate(() => { WaffleDiffView.setMode("side"); WaffleDiffView.close(); });

    // The helper: a handle removed mid-drag ends its drag exactly once, on the release that lands elsewhere.
    await page.evaluate(() => {
      const h = Object.assign(document.createElement("div"), {id:"pd-handle"});
      h.style.cssText = "position:fixed;left:300px;top:300px;width:40px;height:40px;z-index:9";
      document.body.append(h);
      globalThis.__pd = {moves:0, ends:[]};
      h.addEventListener("pointerdown", e => WafflePointerDrag.follow(h, e, {move: () => __pd.moves++, end: ev => __pd.ends.push(ev?.type || null)}));
    });
    await page.mouse.move(320, 320); await page.mouse.down(); await page.mouse.move(330, 330, {steps:2});
    await page.evaluate(() => document.getElementById("pd-handle").remove());
    await page.mouse.move(600, 600, {steps:2}); await page.mouse.up();
    const removed = await page.evaluate(() => ({moves:__pd.moves > 0, ends:__pd.ends}));
    assert.equal(removed.moves, true, "the helper follows the pointer's moves");
    assert.equal(removed.ends.length, 1, "a handle removed mid-drag ends its drag exactly once: " + removed.ends.join());
    assert.ok(["pointerup", "lostpointercapture"].includes(removed.ends[0]), "it ends on the release or the lost capture: " + removed.ends[0]);

    // The notebook table's column grip resizes on release.
    const table = await demo(browser);
    pages.push(table);
    await openTable(table);
    done(await stolen(table, "notebook table column grip", ".table-resize", [40, 0], {where:tableWidth, live:false}));

    // A release commits, with a mouse, a pen and a touch.
    const commits = [];
    for (const kind of ["mouse", "pen", "touch"]) {
      const p = kind === "touch" ? await demo(browser, {touch:true}) : page;
      if (p !== page) pages.push(p);
      const cdp = await p.context().newCDPSession(p);
      // The comparison's change-list width is saved on release.
      await openCompare(p);
      const sash = await reach(p, "section.dv .dv-side-sash");
      const savedBefore = await p.evaluate(() => JSON.parse(localStorage.getItem("atrium.diff.prefs.v1") || "{}").sideW ?? null);
      await press(p, cdp, kind, sash, [-50, 0]);
      const saved = await p.evaluate(() => ({width:WaffleDiffView.session().sideW, saved:JSON.parse(localStorage.getItem("atrium.diff.prefs.v1") || "{}").sideW}));
      assert.notEqual(saved.saved, savedBefore, kind + ": the change list's new width is saved on release");
      assert.equal(saved.saved, saved.width, kind + ": the saved width is the one shown");
      await p.evaluate(() => WaffleDiffView.close());
      // The minimap's view jump settles on release.
      if (!(await p.evaluate(() => !!document.querySelector(".cam-minimap-view")?.getClientRects().length))) await p.evaluate(() => WaffleNavHost.act("minimap"));
      await p.waitForFunction(() => !!document.querySelector(".cam-minimap-view")?.getClientRects().length);
      await p.evaluate(() => { const C = WaffleCamera, settle = C.__pdSettle ||= C.settle; globalThis.__pdSettled = 0; C.settle = (...a) => { __pdSettled++; return settle(...a); }; });
      const view = await reach(p, ".cam-minimap-view");
      const cam0 = await p.evaluate(() => JSON.stringify(WaffleNavHost.view().camera()));
      // Each kind lands somewhere new (the pen follows the mouse on the same page).
      const k = kind === "pen" ? -1 : 1;
      await press(p, cdp, kind, {x:view.x - 20 * k, y:view.y - 10 * k}, [30 * k, 16 * k]);
      const mini = await p.evaluate(() => ({cam:JSON.stringify(WaffleNavHost.view().camera()), settled:__pdSettled}));
      assert.notEqual(mini.cam, cam0, kind + ": dragging the minimap moves the view");
      assert.ok(mini.settled >= 1, kind + ": the minimap's view jump settles on release");
      await cdp.detach();
      commits.push(kind);
    }
    // By finger: a floating window goes where its bar is dragged, a column grip sets its width, a panel's tab stays.
    {
      const p = pages.at(-1), cdp = await p.context().newCDPSession(p);
      const id = await p.evaluate(() => document.getElementById("inspector").closest("[data-dock-panel]").dataset.dockPanel);
      await p.evaluate(id => WaffleDock.moveTo(id, {area:"float", rect:{x:240, y:160, w:420, h:360}}), id);
      await p.waitForFunction(() => !!document.querySelector(".dock-float"));
      const place = () => p.evaluate(() => { const r = document.querySelector(".dock-float").getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), document.querySelectorAll(".dock-float").length].join(); });
      const at = await place(), bar = await reach(p, ".dock-float > .dock-group > .dock-tabs");
      await press(p, cdp, "touch", bar, [100, 80]);
      assert.equal(await place(), at.split(",").map((n, k) => +n + [100, 80, 0][k]).join(), "touch: the floating window follows the finger to the end");
      await press(p, cdp, "touch", await reach(p, ".dock-float [data-dock-tab]"), [200, 150]);
      assert.equal(await place(), at.split(",").map((n, k) => +n + [100, 80, 0][k]).join(), "touch: a finger on its tab moves nothing");
      await p.evaluate(() => WaffleNavHost.act("bom"));
      await p.waitForFunction(() => !!document.querySelector("dialog.bom-dialog[open] thead .ui-sheet-resize")?.getClientRects().length);
      const grip = await reach(p, "dialog.bom-dialog[open] thead .ui-sheet-resize");
      await press(p, cdp, "touch", grip, [60, 0]);
      const moved = await p.evaluate(g => { const r = document.querySelectorAll(g.selector)[g.index].getBoundingClientRect(); return Math.round(r.left + r.width / 2 - g.x); }, grip);
      assert.ok(Math.abs(moved - 60) <= 3, "touch: a column grip follows the finger to the end (" + moved + " of 60 px)");
      await p.evaluate(() => document.querySelector("dialog.bom-dialog[open]").close());
      await cdp.detach();
    }
    // The table column takes its width on release, with each kind of pointer.
    const touchTable = await demo(browser, {touch:true, notebook:true});
    pages.push(touchTable);
    await openTable(touchTable);
    for (const [p, kind] of [[table, "mouse"], [table, "pen"], [touchTable, "touch"]]) {
      const cdp = await p.context().newCDPSession(p);
      const grip = await reach(p, ".table-resize"), w0 = await p.evaluate(where => (0, eval)(where)(), tableWidth);
      await press(p, cdp, kind, grip, [36, 0]);
      await p.waitForFunction(([where, w0]) => (0, eval)(where)() !== w0, [tableWidth, w0], {timeout:5000}).catch(() => {});
      const w1 = await p.evaluate(where => (0, eval)(where)(), tableWidth);
      assert.ok(+w1 > +w0, kind + ": the table column takes its new width on release (" + w0 + " → " + w1 + ")");
      await cdp.detach();
    }
    for (const p of pages) assert.deepEqual(p.errors, []);
    console.log("PASS pointer drags end with their capture: " + covered.join(", ") + "; release commits the comparison width, the minimap jump and the table column with " + commits.join(", ") + "; a removed handle's drag ends once");
  } finally { for (const p of pages) await p.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({headless:true, ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})}, pointerDrag, error => { console.error(error); process.exitCode = 1; });
module.exports = pointerDrag;
