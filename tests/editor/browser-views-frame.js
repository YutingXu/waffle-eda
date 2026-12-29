"use strict";
// What an action does in its own task and what waits for the frame (app/shell/workbench/editor.js
// flushChrome): an edit or a change of selection changes the document, the selection and the journal at
// once, and the views (Properties, the tool controls, the parts list, the unsaved marker, the problems
// count, the listeners registered with {frame: true}) follow in the next animation frame callback, once for
// every action since the last frame. flushChrome() brings all of them up to date at once, and so does a
// control a script clicks. A hidden page, which runs no frames, brings them up to date after its task.
// Online DRC asks its worker in a task right after the edit's, and the edits after it until the next frame
// in that frame, once for all of them; its findings follow the last edit. Associative dimensions follow their objects in the edit's own task.
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

module.exports = async function viewsFrame(browser) {
  const context = await browser.newContext({viewport: {width: 1420, height: 940}, reducedMotion: "reduce"});
  try {
    await context.route(/^https?:/, route => route.abort());
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleUndoStore", "WaffleEditSummary", "WafflePCBEdit", "WafflePCBDrawUI", "WaffleDRCView", "WaffleLivePourClient", "WaffleRules"].filter(n => WaffleLazy.modules().includes(n)));
      globalThis.__frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
      globalThis.__frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))));
      const h = WaffleNavHost, d = h.doc();
      h.select([]); h.flushChrome();
      const vias = d.items.filter(i => i.kind === "via");
      globalThis.__vias = new Proxy(vias, {get: (l, k) => typeof k === "string" && /^\d+$/.test(k) ? l[+k % l.length] : l[k]});
      globalThis.__viaCount = vias.length;
      globalThis.__heard = [];
      h.on("change", detail => __heard.push(detail?.source ?? null), {frame: true});
    });
    await page.evaluate(() => __frames());

    // Frame listeners: several edits in one task reach them once, in the frame; their detail is the edits'
    // source when they share one.
    const once = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[0];
      __heard.length = 0;
      for (let k = 0; k < 5; k++) h.edit(() => { v.x += .1; }, "Move", [v]);
      const during = __heard.length;
      await __frame();
      const after = __heard.slice();
      __heard.length = 0;
      h.derive(() => {}, {source: "pours", touched: []}); h.derive(() => {}, {source: "pours", touched: []});
      await __frame();
      const pours = __heard.slice();
      __heard.length = 0;
      h.edit(() => { v.x -= .1; }, "Move", [v]); h.derive(() => {}, {source: "pours", touched: []});
      await __frame();
      return {during, after, pours, mixed: __heard.slice()};
    });
    // The canvas paints each edit in the frame that brings the views, after them, flushChrome() or not.
    const painted = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[0], seen = [];
      let order = [];
      await __frame();
      const offPaint = h.on("frame", () => order.push("paint")), offViews = h.on("change", () => order.push("views"), {frame: true});
      try {
        for (const flush of [false, true]) {
          await __frame();
          order = [];
          h.edit(() => { v.x += flush ? -.01 : .01; }, "Move", [v]);
          if (flush) h.flushChrome();
          await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
          seen.push(order.slice());
        }
        return seen;
      } finally { offPaint(); offViews(); }
    });
    for (const order of painted) assert.ok(order[0] === "views" && order.includes("paint"), "the edit's frame brings the views and then paints (" + JSON.stringify(painted) + ")");
    assert.equal(once.during, 0, "a frame listener does not run in the edit's task");
    assert.deepEqual(once.after, [null], "five edits in one task reach a frame listener once");
    assert.deepEqual(once.pours, ["pours"], "the detail is the edits' source when they share one");
    assert.deepEqual(once.mixed, [null], "edits of different sources reach it without one");

    // Properties and the tool controls follow a selection in the frame, and at once on flushChrome().
    const panel = await page.evaluate(async () => {
      const h = WaffleNavHost, inspector = document.getElementById("inspector"), read = () => inspector.textContent;
      const before = read(), v = __vias[1];
      h.select([v.id]);
      const sameTask = read();
      h.flushChrome();
      const flushed = read();
      h.select([]); await __frame();
      const cleared = read();
      // (Sections that load on demand join the panel a little later: read once it stops changing.)
      const quiet = async () => { let last = null; for (let k = 0; k < 60; k++) { await __frames(); const now = read(); if (now === last) return now; last = now; } return last; };
      await quiet();
      h.select([]); await __frame();
      h.select([v.id]); await __frame();
      const framed = read();
      // A fresh build of the same selection reads the same.
      h.select([]); h.flushChrome(); h.select([v.id]); h.inspect(); const fresh = read();
      return {before, sameTask, flushed, cleared, framed, fresh, id: v.id};
    });
    assert.equal(panel.sameTask, panel.before, "Properties waits for the frame");
    assert.ok(panel.flushed !== panel.before && /Via/.test(panel.flushed), "flushChrome() shows the selection at once");
    assert.equal(panel.cleared, panel.before, "the frame shows an empty selection again");
    assert.equal(panel.framed, panel.fresh, "the frame shows the selection without flushChrome(), as one built afresh");

    // flushChrome() brings every view up to date: the frame listeners, the unsaved marker and the title.
    const all = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[2];
      h.select([]); await __frame();
      __heard.length = 0;
      h.edit(() => { v.x += .1; }, "Move", [v]);
      const title = document.title, marker = !document.getElementById("unsaved")?.hidden;
      h.flushChrome();
      const heard = __heard.length;
      __heard.length = 0;
      await __frame();
      const again = __heard.length, titleAfter = document.title, markerAfter = !document.getElementById("unsaved")?.hidden;
      // A change of the project's name while it is unsaved: the title follows in the frame, or on flushChrome().
      const p = h.project(), was = p.name;
      h.edit(() => { p.name = "Views Frame"; }, "Rename", [{fields: ["name"]}]);
      const renamedSameTask = document.title.includes("Views Frame");
      h.flushChrome();
      const renamed = document.title.includes("Views Frame");
      h.edit(() => { p.name = was; }, "Rename", [{fields: ["name"]}]);
      await __frame();
      return {heard, again, title, marker, dirty: h.isDirty(), titleAfter, markerAfter, renamedSameTask, renamed, back: document.title.includes(was)};
    });
    assert.equal(all.heard, 1, "flushChrome() runs the frame listeners");
    assert.equal(all.again, 0, "and the frame does not run them again");
    assert.ok(all.dirty && all.marker && all.markerAfter && /^• /.test(all.titleAfter), "the unsaved marker and the title show the edit");
    assert.ok(!all.renamedSameTask && all.renamed && all.back, "the title follows a new name on flushChrome() and in the frame");

    // A hidden page runs no frames: its views follow after the task.
    const hidden = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[3], inspector = document.getElementById("inspector");
      // (No frame comes while the page is hidden.)
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = () => 0;
      Object.defineProperty(document, "visibilityState", {configurable: true, get: () => "hidden"});
      try {
        h.select([]); h.flushChrome();
        const before = inspector.textContent;
        __heard.length = 0;
        h.select([v.id]); h.edit(() => { v.x += .1; }, "Move", [v]);
        await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));
        return {changed: inspector.textContent !== before, heard: __heard.length};
      } finally { delete document.visibilityState; window.requestAnimationFrame = raf; h.select([]); h.flushChrome(); }
    });
    assert.ok(hidden.changed, "a hidden page shows the selection after its task");
    assert.equal(hidden.heard, 1, "and runs its frame listeners");

    // A control a script clicks ends with the views current.
    const clicked = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[4];
      h.select([]); h.flushChrome();
      const inspector = document.getElementById("inspector"), before = inspector.textContent, button = document.createElement("button");
      button.onclick = () => h.select([v.id]);
      document.body.append(button);
      try { button.click(); return inspector.textContent !== before; } finally { button.remove(); }
    });
    assert.ok(clicked, "a scripted click leaves Properties current");

    // A key and a click the browser sends do their work in their task and leave the views to the frame: the via a
    // key nudges has moved when its keydown ends, and Properties shows the move after the frame; what a click
    // selects shows in Properties after the frame too.
    const shown = () => page.evaluate(() => { const i = document.getElementById("inspector"); return i.textContent + "|" + [...i.querySelectorAll("input")].map(x => x.value).join(","); });
    const atKeyEnd = () => page.evaluate(() => {
      globalThis.__atEnd = null;
      // (A listener on the window, after the app's: it runs when the event's own handlers are done.)
      addEventListener("keydown", e => { if (e.key === "ArrowRight") __atEnd = {x: __vias[6].x, views: document.getElementById("inspector").textContent + "|" + [...document.querySelectorAll("#inspector input")].map(x => x.value).join(",")}; }, {once: false});
    });
    await atKeyEnd();
    const keyBefore = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[6];
      h.select([v.id]); h.flushChrome(); h.canvas().focus(); await __frames();
      return v.x;
    });
    const keyViews = await shown();
    await page.keyboard.down("ControlOrMeta"); await page.keyboard.down("ArrowRight");
    await page.evaluate(() => __frames());
    await page.keyboard.up("ArrowRight"); await page.keyboard.up("ControlOrMeta");
    const keyed = await page.evaluate(() => ({atEnd: __atEnd, x: __vias[6].x}));
    const keyAfter = await shown();
    assert.ok(keyed.atEnd && keyed.atEnd.x !== keyBefore, "a nudge key moves the via in its own task (" + JSON.stringify(keyed) + ")");
    assert.equal(keyed.atEnd.views, keyViews, "and leaves Properties to the frame");
    assert.notEqual(keyAfter, keyViews, "which shows the move");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // With a work menu open, a key the canvas gets is not a shortcut (editor.js keyState: modal): the via stays.
    const menuOpen = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[6], m = document.querySelector("details.work-menu");
      h.select([v.id]); h.flushChrome(); m.open = true; h.canvas().focus(); await __frames();
      return {x: v.x, open: m.open, focus: document.activeElement === h.canvas()};
    });
    await page.keyboard.down("ControlOrMeta"); await page.keyboard.down("ArrowRight");
    await page.keyboard.up("ArrowRight"); await page.keyboard.up("ControlOrMeta");
    const menuKey = await page.evaluate(async () => { const m = document.querySelector("details.work-menu"), x = __vias[6].x, open = m.open; m.open = false; await __frames(); return {x, open}; });
    assert.ok(menuOpen.open && menuOpen.focus && menuKey.open, "a work menu stands open while the canvas has the focus (" + JSON.stringify([menuOpen, menuKey]) + ")");
    assert.equal(menuKey.x, menuOpen.x, "a key with a work menu open does not nudge");
    const target = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[7], c = h.canvas(), b = c.getBoundingClientRect(), [x, y] = h.view().worldToScreen([v.x, v.y]);
      h.select([]); h.flushChrome(); await __frames();
      globalThis.__downViews = null;
      addEventListener("pointerdown", () => { __downViews = document.getElementById("inspector").textContent; }, {once: true});
      return {x: b.left + x, y: b.top + y, id: v.id, views: document.getElementById("inspector").textContent};
    });
    await page.mouse.move(target.x, target.y); await page.evaluate(() => __frames());
    // The frame measures the panes before the views write, and paints without reading the layout: no read of a
    // pane canvas's box comes after Properties changed and before the page was laid out again (it would lay
    // the page out in the frame's callbacks, then again after them).
    await page.evaluate(() => {
      const late = [], keys = ["offsetLeft", "offsetTop", "offsetWidth", "offsetHeight"];
      let written = false, on = true;
      const mo = new MutationObserver(() => { written = true; });
      mo.observe(document.getElementById("inspector"), {subtree: true, childList: true, attributes: true, characterData: true});
      const note = what => { if (mo.takeRecords().length) written = true; if (written) late.push(what); };
      const canvases = WaffleNavHost.panes().map(p => p.canvas);
      for (const c of canvases) {
        c.getBoundingClientRect = function () { note("getBoundingClientRect"); return Element.prototype.getBoundingClientRect.call(this); };
        for (const k of keys) { const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, k); Object.defineProperty(c, k, {configurable: true, get() { note(k); return d.get.call(this); }}); }
      }
      // (A task a frame callback queues runs once that frame has laid the page out.)
      const laidOut = () => { if (on) requestAnimationFrame(() => setTimeout(() => { written = false; laidOut(); }, 0)); };
      laidOut();
      globalThis.__layoutReads = {late, stop() { on = false; mo.disconnect(); for (const c of canvases) { delete c.getBoundingClientRect; for (const k of keys) delete c[k]; } }};
    });
    await page.mouse.down();
    const down = await page.evaluate(() => ({views: __downViews, selected: WaffleNavHost.selection()}));
    await page.evaluate(() => __frames());
    await page.mouse.up();
    const clickedViews = await page.evaluate(() => document.getElementById("inspector").textContent);
    const lateReads = await page.evaluate(async () => { await __frames(); __layoutReads.stop(); return __layoutReads.late; });
    assert.ok(down.selected.length === 1, "a click selects what is under it in its pointerdown (" + JSON.stringify(down.selected) + ")");
    assert.equal(down.views, target.views, "and leaves Properties to the frame");
    assert.notEqual(clickedViews, target.views, "which shows it");
    assert.deepEqual(lateReads, [], "the click's frames read no pane's box after Properties changed and before the page was laid out");
    await page.evaluate(async () => { WaffleNavHost.select([]); WaffleNavHost.flushChrome(); await __frames(); });

    // Online DRC: one request for the edits made between two frames, and its findings follow the last edit.
    const drc = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc(), D = WaffleDRCView;
      if (!D.enabled()) D.setEnabled(true);
      const settle = async test => { for (let k = 0; k < 200; k++) { await __frames(); if (test()) return true; } return false; };
      await settle(() => D.status?.() !== "Checking…" && !WaffleFollow.running("drc"));
      const real = globalThis.WaffleLivePourClient;
      let asked = 0;
      globalThis.WaffleLivePourClient = {...real, check(...a) { asked++; return real.check(...a); }};
      try {
        const v = __vias[5], twin = {...JSON.parse(JSON.stringify(v)), id: "views-frame-twin", net: "VIEWS_FRAME_NET"};
        const findings = () => D.violations(d.id).filter(x => x.id === twin.id || x.otherId === twin.id).length;
        const base = D.violations(d.id).length;
        // Six edits in six tasks, counting the frames that pass meanwhile.
        await new Promise(r => requestAnimationFrame(() => r()));
        let frames = 0, counting = true;
        const tick = () => { if (!counting) return; frames++; requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        for (let k = 0; k < 6; k++) {
          if (k === 5) h.edit(() => { d.items.push(twin); }, "Add", [twin]);
          else h.edit(() => { v.x += .01; }, "Move", [v]);
          await new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); });
        }
        const sameFrame = asked, framesPassed = frames; counting = false;
        // The board is painted again once the publication brings the new findings (their markers).
        let shownAt = null;
        const paints = [], offPaint = h.on("frame", () => paints.push(performance.now()));
        const offChecks = WaffleChecks.on(() => { if (shownAt == null && findings() > 0) shownAt = performance.now(); });
        const found = await settle(() => D.violations(d.id).length > base && findings() > 0);
        await __frames();
        offPaint(); offChecks();
        const repainted = shownAt != null && paints.some(t => t > shownAt);
        // Each finding once, a short among them once for its pair, however often the list is published again.
        const once = () => { const l = D.violations(d.id), shorts = l.filter(v => v.type === "short").map(v => JSON.stringify([v.id, v.otherId, v.nets ?? v.net])); return new Set(l).size === l.length && new Set(shorts).size === shorts.length; };
        const single = once(), shortsSeen = D.violations(d.id).filter(v => v.type === "short").length;
        h.edit(() => { v.x += .01; }, "Move", [v]); await settle(() => !D.status?.());
        h.edit(() => { v.x -= .01; }, "Move", [v]); await settle(() => !D.status?.());
        const singleAfter = once();
        h.act("undo"); h.act("undo"); h.act("undo");
        const gone = await settle(() => findings() === 0);
        return {sameFrame, framesPassed, asked, found, gone, single, singleAfter, shortsSeen, repainted};
      } finally { globalThis.WaffleLivePourClient = real; }
    });
    assert.ok(drc.sameFrame >= 1 && drc.sameFrame <= drc.framesPassed + 1, "a check request leaves after the first edit, and one at most in each frame after it (" + drc.sameFrame + " requests, " + drc.framesPassed + " frames)");
    assert.ok(drc.found, "the frame's request finds what the last edit made");
    assert.ok(drc.repainted, "and the board is painted again with its markers");
    assert.ok(drc.single && drc.singleAfter, "each finding is published once, its short too (" + drc.shortsSeen + " shorts)");
    assert.ok(drc.gone, "and the request after the undo finds it gone");

    // The board's settling follows the journal in the frame: an edit after it names its objects and reads no
    // teardrop of the board.
    const settle = await page.evaluate(async () => {
      const h = WaffleNavHost, v = __vias[0], R = globalThis.WaffleRules;
      await __frame();
      if (!R?.staleTeardrops) return {skipped: true};
      let full = 0;
      const real = R.staleTeardrops;
      const wrapped = {...R, staleTeardrops: (doc, defs, o) => { if (!o?.drops) full++; return real(doc, defs, o); }};
      globalThis.WaffleRules = wrapped;
      WaffleKernelHost.provide("rulesEngine", wrapped);
      try {
        h.edit(() => { v.x += .01; }, "Move", [v]); await __frame();
        h.edit(() => { v.x -= .01; }, "Move", [v]);
        return {full};
      } finally { globalThis.WaffleRules = R; WaffleKernelHost.provide("rulesEngine", R); }
    });
    assert.ok(settle.skipped || settle.full === 0, "an edit that names its objects reads no teardrop of the board (" + JSON.stringify(settle) + ")");

    // Associative dimensions follow their objects in the edit's task, also once a board that had none gains one.
    const dims = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc(), P = WafflePCBDraw, a = __vias[0], b = __vias[1];
      const moveA = () => h.edit(() => { a.x += 1; }, "Move", [a]);
      moveA(); await __frame();
      const dim = P.dimensionItem("aligned", [[a.x, a.y], [b.x, b.y]], {offset: -2, refs: [{id: a.id}, {id: b.id}]});
      dim.id ||= "views-frame-dimension";
      h.edit(() => { d.items.push(dim); }, "Add", [dim]);
      moveA();
      const follows = Math.abs(dim.points[0][0] - a.x) < 1e-6;
      await __frame();
      // One undo takes both back, one redo moves both again: the dimension is part of the edit.
      const at = () => [__vias[0].x, d.items.find(i => i.id === dim.id).points[0][0]].map(v => +v.toFixed(6)), moved = at(), steps = h.undoSteps().history.length;
      h.act("undo"); const undone = at(); h.act("redo");
      const oneStep = undone[0] === undone[1] && undone[0] === +(moved[0] - 1).toFixed(6) && String(at()) === String(moved) && h.undoSteps().history.length === steps;
      await __frame();
      // A live number or a collaborator moves the via with no edit: the dimension goes along all the same.
      let told = 0; const off = h.on("change", c => { told += [].concat(c.touched).some(t => t?.items?.includes(dim)); });
      h.derive(() => { a.x += 1; }, {source: "test", touched: [{doc: d, items: [a]}]}); off();
      const derived = Math.abs(dim.points[0][0] - a.x) < 1e-6 && told === 1;
      await __frame();
      // Taken out, then put back by an undo: the frame after the undo finds it, and it follows the via again.
      h.edit(() => { d.items.splice(d.items.indexOf(dim), 1); }, "Delete", [dim]);
      await __frame();
      h.act("undo");
      await __frame();
      const back = d.items.find(i => i.id === dim.id);
      moveA();
      const followsAgain = !!back && Math.abs(back.points[0][0] - a.x) < 1e-6;
      await __frame();
      h.act("undo"); h.act("undo"); h.act("undo");
      await __frame();
      moveA();
      return {follows, oneStep, derived, followsAgain, gone: !d.items.some(i => i.id === dim.id)};
    });
    assert.ok(dims.follows, "a dimension added to a board without one follows its via in the next edit's task");
    assert.ok(dims.oneStep, "one undo and one redo move the via and its dimension together");
    assert.ok(dims.derived, "a change outside an edit takes the dimension along and declares it");
    assert.ok(dims.followsAgain, "one an undo puts back follows its via too");
    assert.ok(dims.gone, "undo takes it out again");

    // The recovery snapshot an edit makes due is asked for in the frame after it, and by flushChrome().
    const autosave = await page.evaluate(async () => {
      const h = WaffleNavHost, A = globalThis.WaffleAutosave, v = __vias[0];
      if (!A?.stats) return {skipped: true};
      for (let k = 0; k < 200 && A.stats().pending; k++) await __frames();
      if (A.stats().pending) return {skipped: true};
      h.edit(() => { v.x += .01; }, "Move", [v]);
      const inTask = A.stats().pending;
      await __frame();
      const inFrame = A.stats().pending;
      for (let k = 0; k < 200 && A.stats().pending; k++) await __frames();
      h.edit(() => { v.x -= .01; }, "Move", [v]);
      h.flushChrome();
      return {inTask, inFrame, flushed: A.stats().pending};
    });
    assert.ok(autosave.skipped || !autosave.inTask && autosave.inFrame && autosave.flushed, "an edit asks for its recovery snapshot in the frame (" + JSON.stringify(autosave) + ")");

    // The board layer on the GPU: an object moved with its connection lines works out the states (selection,
    // highlight, net colour) of its own slots and of the lines, not of every slot on the board.
    const gpu = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc(), G = globalThis.WaffleCanvasGPU, I = h.view().internals();
      const net = Object.values(d.items.find(i => i.kind === "part" && Object.values(i.pinNets || {}).some(Boolean))?.pinNets || {}).find(Boolean);
      await __frames();
      if (!G?.stats?.(I)?.instances || !net) return {skipped: true};
      const lines = () => JSON.stringify(I.airwireConnectivity?.(d, h.defs())?.airwires?.map(w => [w.from, w.to]) ?? null);
      // A via on a part's net, away from its copper: a connection line runs to it, and moves with it.
      const via = {...JSON.parse(JSON.stringify(__vias[0])), id: "views-frame-gpu-via", net, x: __vias[0].x + 7, y: __vias[0].y + 5};
      h.edit(() => { d.items.push(via); }, "Add", [via]);
      await __frames();
      const before = lines(), counted = G.stats(I).stateSlots || 0;
      h.edit(() => { via.x += 2; }, "Move", [via]);
      await __frames();
      const s = G.stats(I), moved = lines() !== before;
      h.act("undo"); h.act("undo"); await __frames();
      return {moved, slots: s.stateSlots - counted, instances: s.instances};
    });
    assert.ok(gpu.skipped || gpu.moved && gpu.slots > 0 && gpu.slots < gpu.instances / 2,
      "moving a via works out the states of its own slots and its connection lines alone (" + JSON.stringify(gpu) + ")");

    assert.deepEqual(errors, []);
    // The coordinate readout follows the pointer in the frame, once for all the moves before it.
    const readout = await page.evaluate(() => {
      globalThis.__coordAtEnd = null;
      addEventListener("pointermove", () => { __coordAtEnd = document.getElementById("coord-x").textContent; }, {once: true});
      return document.getElementById("coord-x").textContent;
    });
    await page.mouse.move(target.x + 60, target.y);
    const readAfter = await page.evaluate(async () => { const atEnd = __coordAtEnd; await __frames(); return {atEnd, after: document.getElementById("coord-x").textContent}; });
    assert.equal(readAfter.atEnd, readout, "a pointer move leaves the readout to the frame");
    assert.notEqual(readAfter.after, readout, "which shows the new point: " + JSON.stringify([readout, readAfter]));
    // A drag that snaps to another via marks it on the overlay in the frame, without painting the board's canvas.
    const snapTo = await page.evaluate(async () => {
      const h = WaffleNavHost, c = h.canvas(), b = c.getBoundingClientRect(), view = h.view(), d = h.doc(), defs = h.defs();
      // Two vias of their own, 60 px apart, where nothing else is near.
      const free = (x, y) => [[0, 0], [60, 0]].every(([dx, dy]) => { const w = view.screenToWorld([x + dx, y + dy]), r = 30 / view.scale(); return !view.query(d, defs, [w[0] - r, w[1] - r, w[0] + r, w[1] + r]).some(i => i.kind !== "polygon"); });
      let at = null;
      for (let y = 60; y < c.clientHeight - 60 && !at; y += 20) for (let x = 60; x < c.clientWidth - 120 && !at; x += 20) if (free(x, y)) at = [x, y];
      const [a, o] = [at, [at[0] + 60, at[1]]].map((s, k) => { const w = view.screenToWorld(s); return {id: "snap-probe-" + k, kind: "via", x: w[0], y: w[1], diameter: .6, drill: .3, net: ""}; });
      h.edit(() => { d.items.push(a, o); }, "Add", [a, o]);
      h.select([]); h.flushChrome(); await __frames();
      const on = v => { const [x, y] = view.worldToScreen([v.x, v.y]); return [b.left + x, b.top + y]; };
      return {from: on(a), to: on(o), canvas: [b.left, b.top]};
    });
    await page.mouse.move(snapTo.from[0], snapTo.from[1]);
    // The overlay is sized and placed from the editor's measure of the canvas: the frame's callbacks read no
    // canvas's size from the page.
    await page.evaluate(() => {
      const raf = requestAnimationFrame, c = WaffleNavHost.canvas(), reads = [];
      let inFrame = 0;
      globalThis.requestAnimationFrame = f => raf.call(globalThis, t => { inFrame++; try { return f(t); } finally { inFrame--; } });
      for (const k of ["clientWidth", "clientHeight"]) { const d = Object.getOwnPropertyDescriptor(Element.prototype, k); Object.defineProperty(c, k, {configurable: true, get() { if (inFrame) reads.push(k); return d.get.call(this); }}); }
      globalThis.__sizeReads = {reads, stop() { globalThis.requestAnimationFrame = raf; delete c.clientWidth; delete c.clientHeight; }};
    });
    await page.mouse.down();
    for (let s = 1; s <= 6; s++) { await page.mouse.move(snapTo.from[0] + (snapTo.to[0] + 3 - snapTo.from[0]) * s / 6, snapTo.from[1] + (snapTo.to[1] + 2 - snapTo.from[1]) * s / 6); await page.evaluate(() => __frames()); }
    const sizeReads = await page.evaluate(() => { __sizeReads.stop(); return __sizeReads.reads; });
    const mark = await page.evaluate(([x, y, left, top]) => {
      const o = document.querySelector(".pcb-edit-overlay"); if (!o) return -1;
      const r = o.getBoundingClientRect(), k = o.width / r.width, g = o.getContext("2d");
      const data = g.getImageData(Math.round((x - r.left - 12) * k), Math.round((y - r.top - 12) * k), Math.round(25 * k), Math.round(25 * k)).data;
      let ink = 0; for (let n = 3; n < data.length; n += 4) if (data[n]) ink++;
      return ink;
    }, [...snapTo.to, ...snapTo.canvas]);
    await page.keyboard.press("Escape"); await page.mouse.up();
    await page.evaluate(async () => { WaffleNavHost.act("undo"); await __frames(); });
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.some(i => i.id.startsWith("snap-probe-"))), false, "the probe vias are gone again");
    assert.ok(mark > 10, "the snap mark is drawn at the via the drag snaps to: " + mark);
    assert.deepEqual(sizeReads, [], "the drag's frames read no canvas size from the page");
    console.log("PASS views follow an action in its frame, once for all actions since the last; flushChrome brings them at once; online DRC asks at once, then once per frame");
  } finally {
    await context.close();
  }
  await failingViews(browser);
};

// What an edit owes the project comes before anything drawn (editor.js applyChange, flushChrome, refresh): each step
// below is made to fail in turn, for the first edit of a saved project, a later edit of an object (the views redo only
// what they show of it), an edit of the project (every view is drawn) and an edit on a sheet. The project is marked
// unsaved and one recovery snapshot asked for, everything the healthy edit draws is still drawn, the listeners hear
// it and the canvas paints. The failure reaches the page as an uncaught error does.
async function failingViews(browser) {
  const context = await browser.newContext({viewport: {width: 1420, height: 940}, reducedMotion: "reduce"});
  try {
    await context.route(/^https?:/, route => route.abort());
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    // __step notes a step and fails the one named in __broken. (The editor keeps these four from its start.)
    await page.addInitScript(() => {
      globalThis.__steps = new Set(); globalThis.__broken = null;
      globalThis.__step = name => { __steps.add(name); if (name === __broken) throw Error("broken: " + name); };
      globalThis.__tapped = (real, names) => Object.create(real, Object.fromEntries(Object.entries(names).filter(([k]) => typeof real[k] === "function").map(([k, name]) =>
        [k, {value(...a) { __step(name); return real[k](...a); }}])));
      const keep = (name, wrap) => { let held; Object.defineProperty(globalThis, name, {configurable: true, get: () => held, set(v) { held = wrap(v); }}); };
      keep("WaffleJournal", v => __tapped(v, {recordLater: "journal", settleLater: "journal followed"}));
      keep("WaffleUndoStore", v => __tapped(v, {prepareMark: "next mark"}));
      keep("WaffleFollow", v => ({...v, edit(...a) { __step("follow"); return v.edit(...a); }}));
      keep("WafflePaneHost", v => Object.create(v, {create: {value: (...a) => __tapped(v.create(...a), {validatePanes: "panes", syncSplit: "split"})}}));
    });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    const seen = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleUndoStore", "WaffleEditSummary", "WafflePCBEdit", "WafflePCBDrawUI", "WaffleNavigator", "WaffleChannelTabs", "WaffleSchAppearance"]);
      const h = WaffleNavHost, G = globalThis, log = {};
      const frames = async n => { for (let k = 0; k < n; k++) await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))); };
      const swap = (name, made) => { const real = G[name]; G[name] = made(real); return () => { G[name] = real; }; };
      const tap = (name, names) => swap(name, real => __tapped(real, names));
      const read = (node, key, name) => { const own = Object.getOwnPropertyDescriptor(node === document ? Document.prototype : Node.prototype, key);
        Object.defineProperty(node, key, {configurable: true, get() { __step(name); return own.get.call(this); }, set(v) { __step(name); own.set.call(this, v); }}); };
      tap("WaffleWorkbench", {sync: "document tabs", syncExplorer: "project tree", reviewScope: "scope review"});
      tap("WaffleKeymap", {needs: "tool controls"}); tap("WaffleCanvas", {edited: "library index"});
      tap("WaffleEditSummary", {of: "edit summary"}); tap("WaffleSchAppearance", {setProject: "sheet look"});
      tap("WaffleChannelTabs", {sync: "channel tabs", hide: "channel tabs"});
      swap("WafflePCBDrawUI", real => Object.create(real, {inspected: {get() { __step("Properties"); return real.inspected; }}}));
      read(document, "title", "title"); read(document.getElementById("part-count"), "textContent", "parts list"); read(document.getElementById("unit-toggle-label"), "textContent", "units");
      h.canvas().getBoundingClientRect = function () { __step("pane size"); return Element.prototype.getBoundingClientRect.call(this); };
      const A = G.WaffleAutosave, snapshots = asked => swap("WaffleAutosave", real => Object.create(real, {schedule: {value() { asked(); return A.schedule(); }}}));
      const restore = snapshots(() => { log.asked++; log.order.push("snapshot"); });
      h.on("frame", () => { log.paints++; log.order.push("paint"); }); h.onEdit(() => log.edits++); h.on("dirty", v => log.told.push(v));
      h.on("change", () => { log.framed++; log.order.push("views"); }, {frame: true});
      const start = () => { Object.assign(log, {asked: 0, order: [], paints: 0, edits: 0, framed: 0, told: [], host: []}); __steps.clear(); };
      start();
      const show = async kind => { h.selectDocument(h.project().documents.find(d => d.kind === kind).id); h.select([]); await frames(4); };
      const clean = async () => { await h.openProject(Waffle.clone(h.project()), {copy: true, dirty: false, forceNewSlot: true}); await show("pcb"); await frames(8); start(); };
      const move = kind => { const o = h.doc().items.find(i => i.kind === kind); return h.edit(() => { o.x += .1; }, "Move", [o]); };
      const edits = {first: () => move("via"), object: () => move("via"), sheet: () => move("part"), project: () => h.edit(() => { h.project().name += "."; }, "Rename", [{fields: ["name"]}])};
      async function run(kind, broken) {
        // The first edit is of a saved project; the others follow two of their own.
        if (kind === "first") await clean(); else { for (let k = 0; k < 2; k++) { edits[kind](); await frames(3); } start(); }
        // (An edit follows the journal itself before it changes anything: that step fails in the frame.)
        const r = {}, late = broken === "journal followed"; __broken = late ? null : broken;
        G.WaffleHost = {setDirty: v => log.host.push(v)};
        try { r.edited = edits[kind](); } catch (error) { r.edited = error.message; } finally { delete G.WaffleHost; }
        Object.assign(r, {dirty: h.isDirty(), host: log.host.at(-1) ?? null}); __broken = broken;
        await frames(3);
        Object.assign(r, {asked: log.asked, edits: log.edits, framed: log.framed, first: log.order[0], drawn: [...__steps].sort(), marker: !document.getElementById("unsaved").hidden, painted: log.paints > 0});
        // A pan paints while the step still fails.
        log.paints = 0; h.view().pan(1, 0); h.redraw(); await frames(2); r.pan = log.paints > 0;
        __broken = null; r.told = log.told.slice();
        if (kind === "first") { edits.first(); await frames(3); r.toldAgain = log.told.length - r.told.length; }
        return r;
      }
      const out = {};
      // The steps that fail for each edit: those named, or all the healthy edit takes. (Components is a tab beside
      // Properties: one of them is drawn.)
      for (const [label, kind, panel, names] of [["first", "first", "properties", ["follow", "journal", "title", "library index"]], ["object", "object", "properties"], ["project", "project", "properties"],
        ["sheet", "sheet", "properties", ["channel tabs"]], ["object, Components", "object", "components", ["parts list"]], ["project, Components", "project", "components", ["parts list"]]]) {
        WaffleWorkbench.revealPanel(panel); await show(kind === "sheet" ? "schematic" : "pcb"); await frames(4);
        const cases = out[label] = {healthy: await run(kind, null)};
        for (const name of names || cases.healthy.drawn) cases[name] = await run(kind, name);
      }
      // The document shown goes, and choosing the next one fails: the views are drawn all the same.
      const sheet = Waffle.sheet("schematic", "Gone"), docs = () => h.project().documents;
      h.edit(() => { docs().push(sheet); }, "Add sheet"); h.selectDocument(sheet.id); await frames(4); start();
      const settle = swap("WaffleExtensions", real => Object.create(real || null, {notify: {value(name, ...a) { if (name === "activeDocumentChanged") __step("next document"); return real?.notify(name, ...a); }}}));
      __broken = "next document"; h.edit(() => { docs().splice(docs().indexOf(sheet), 1); }, "Remove sheet"); await frames(3); __broken = null; settle();
      out.gone = ["next document", "document tabs", "tool controls"].filter(name => !__steps.has(name));
      // A module that loads refreshes every view at once: a failing one stops neither its caller nor the paint.
      await show("pcb"); start(); __broken = "channel tabs";
      try { h.moduleLoaded(); out.loaded = true; } catch (error) { out.loaded = error.message; }
      await frames(2); __broken = null; out.loadedPaints = log.paints > 0;
      // A command that fails after its change is taken back, and its mark with it.
      await clean();
      const units = h.project().units, mend = swap("WaffleKeymap", real => Object.create(real, {phrase: {value(t) { if (/^Units /.test(t)) throw Error("broken: command"); return real.phrase(t); }}}));
      try { h.act("toggle-units"); } catch { /* the command's failure reaches its caller */ } finally { mend(); }
      out.command = {taken: h.project().units === units, dirty: h.isDirty()};
      // Marked unsaved without an edit (a shared session): the next frame asks for the snapshot.
      await clean();
      h.markUnsaved(); await frames(1);
      out.marked = {dirty: h.isDirty(), asked: log.asked};
      // The same while the views are drawn, by a listener that then fails.
      await clean();
      let once = true;
      const off = h.on("selection", () => { if (once) { once = false; h.markUnsaved(); __step("listener"); } }, {frame: true});
      __broken = "listener"; h.select([]); h.select([h.doc().items.find(i => i.kind === "via").id]); await frames(3); __broken = null; off();
      out.markedLate = {dirty: h.isDirty(), asked: log.asked};
      // An edit, then another project before a frame: the snapshot asked for is the project's that was edited.
      await clean();
      const edited = h.activeProjectId(), other = h.sessions().find(s => s.id !== edited).id, asks = [];
      restore();
      const again = snapshots(() => asks.push(h.activeProjectId() === edited)), raf = G.requestAnimationFrame;
      G.requestAnimationFrame = () => 0;
      try { edits.first(); await h.activateProject(other); } finally { G.requestAnimationFrame = raf; again(); }
      out.parked = {left: h.activeProjectId() === other, asks, told: log.told};
      return out;
    });
    const {gone, loaded, loadedPaints, command, marked, markedLate, parked, ...kinds} = seen, tried = new Set();
    for (const [kind, {healthy, ...broken}] of Object.entries(kinds)) {
      const {drawn, ...rest} = healthy, whole = {edited: true, dirty: true, host: kind === "first" ? true : null, asked: 1, edits: 1, framed: 1, first: "snapshot", marker: true, painted: true, pan: true, told: kind === "first" ? [true] : []};
      if (kind === "first") whole.toldAgain = 0;
      assert.deepEqual(rest, whole, "an edit marks the project and asks for one snapshot, before the views (" + kind + ")");
      for (const [name, r] of Object.entries(broken)) {
        tried.add(name);
        // (The status bar's marker is drawn with the title.)
        // An edit whose journal or pipeline fails is put back and not announced, nor painted at once: its caller has the
        // failure. The project stays marked, and the views drawn as it is put back tell the host so at once: a window
        // closed before the next frame still asks to save.
        const fails = name === "journal" || name === "follow", {drawn: still, ...got} = r;
        assert.deepEqual(got, fails ? {...whole, edited: "broken: " + name, edits: 0, framed: 0, painted: got.painted} : name === "title" ? {...whole, marker: got.marker} : whole, "with a failing step (" + kind + ", " + name + ")");
        if (!fails) assert.deepEqual(drawn.filter(d => d !== "edit summary" && !still.includes(d)), [], "every other view is drawn after it (" + kind + ", " + name + ")");
      }
    }
    const steps = ["follow", "journal", "journal followed", "next mark", "scope review", "library index", "pane size", "edit summary", "title", "parts list", "Properties", "tool controls", "sheet look", "panes", "document tabs", "units", "project tree", "split", "channel tabs"];
    assert.deepEqual(steps.filter(name => !tried.has(name)), [], "every step was made to fail");
    for (const name of steps.filter(name => name !== "journal" && name !== "follow")) assert.ok(errors.includes("broken: " + name), "the failure is reported (" + name + ")");
    // (A view that fails is not drawn again without cause: a few reports for each of the runs, not one a frame.)
    assert.ok(errors.length < 150, errors.length + " reports");
    assert.deepEqual([gone, loaded, loadedPaints], [[], true, true], "a refresh goes on after a view that fails");
    assert.deepEqual(command, {taken: true, dirty: false}, "a command taken back leaves the project as saved");
    assert.deepEqual(marked, {dirty: true, asked: 1}, "a project marked unsaved has its snapshot asked for");
    assert.deepEqual(markedLate, {dirty: true, asked: 1}, "also when a listener marks it while the views are drawn");
    assert.ok(errors.includes("broken: listener"), "a failing listener is reported");
    assert.deepEqual(parked, {left: true, asks: [true], told: [true]}, "a project left before the frame has its own snapshot asked for, and the one shown is no change of state");
    assert.deepEqual(errors.filter(e => !e.startsWith("broken: ")), []);
  } finally { await context.close(); }
}

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, channel: process.env.CHROME_CHANNEL || "chrome"});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exit(1); });
}
