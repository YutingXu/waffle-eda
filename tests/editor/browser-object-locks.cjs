"use strict";
// Locked objects in the editor. Every editing action of the command inventory (docs/headless-parity.json) runs on a
// board and on a sheet, unlocked as the control and then with every object locked: whatever the action does to the
// unlocked objects, the locked ones stay as they were and the status says why. Then gestures, history and the
// refused edit itself. tests/core/object-locks.cjs has the rule; tests/automation/headless-parity.py the MCP commands.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {actions} = require("../../docs/headless-parity.json");

const ACTIONS = actions.filter(a => !/^view state only|^navigation between|^per-user editor/.test(a.reason || "") && !a.menus.includes("file")
  && !/^(save|open|new|close|export|import|print|quit|reopen|recover|doc-|selmem|tutorial|ui-gallery|mcp|preferences|update|crash|file-history|project-history|history)/.test(a.action)).map(a => a.action);
// Waffle.locks.AUTOMATIC: numbering reaches locked parts (a designator has its own lock).
const AUTOMATIC = new Set(["annotate", "annotate-force", "annotate-reset"]);
// Locked objects are skipped, and the dialog or the status does not name the lock as the reason.
const UNSAID = new Set(["cut", "autoplace-proposal", "diffpair-retrace", "route-retrace"]);

const def = (id, prefix) => ({id, name: prefix, category: prefix, prefix, value: "1k",
  symbol: {pins: [{number: "1", name: "1", x: -5.08, y: 0}, {number: "2", name: "2", x: 5.08, y: 0}], shapes: [{kind: "path", points: [[-2.54, -1], [2.54, -1], [2.54, 1], [-2.54, 1]], closed: true}]},
  footprint: {name: prefix, pads: [{number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", layer: "Silk", points: [[-2, -1], [2.5, -1], [2.5, 1], [-2, 1]], closed: true}]}});
const DEFS = [def("r", "R"), def("c", "C")];
const part = (id, ref, x, y, o = {}) => ({id, kind: "part", def: "r", ref, value: "1k", x, y, angle: 0, ...o}), nets = {pinNets: {1: "A", 2: "B"}};
const ITEMS = {
  pcb: [part("p1", "R1", 10, 10, nets), part("p2", "R2", 20, 11.3, nets), part("p3", "C1", 30, 12.1, {...nets, def: "c"}),
    {id: "t1", kind: "track", layer: "Top", width: .3, net: "A", points: [[9, 10], [9, 20], [19, 20], [19, 11.3]]},
    {id: "t2", kind: "track", layer: "Top", width: .3, net: "DP_P", points: [[5, 30], [45, 30]]}, {id: "t3", kind: "track", layer: "Top", width: .3, net: "DP_N", points: [[5, 30.6], [40, 30.6]]},
    {id: "v1", kind: "via", x: 9, y: 20, diameter: .8, drill: .4, net: "A"}, {id: "d1", kind: "pad", number: "1", x: 40, y: 10, w: 1.5, h: 1.5, shape: "rect", layer: "Multi", drill: .6, net: "B"},
    {id: "l1", kind: "label", x: 40, y: 20, angle: 0, size: 1.5, text: "TXT", layer: "Silk"}, {id: "g1", kind: "graphic", layer: "Silk", width: .2, points: [[40, 25], [48, 25]]},
    {id: "y1", kind: "polygon", layer: "Bottom", net: "B", points: [[30, 32], [50, 32], [50, 38], [30, 38]]}, {id: "y2", kind: "polygon", layer: "Bottom", net: "B", points: [[45, 34], [58, 34], [58, 39], [45, 39]]}],
  schematic: [part("p1", "R1", 25.4, 25.4), part("p2", "R2", 50.8, 26.67), part("p3", "C1", 76.2, 27.94, {def: "c"}),
    {id: "w1", kind: "wire", points: [[30.48, 25.4], [45.72, 25.4], [45.72, 26.67]]}, {id: "w2", kind: "wire", points: [[20.32, 25.4], [10.16, 25.4], [10.16, 40.64]]},
    {id: "n1", kind: "netlabel", x: 38.1, y: 25.4, text: "NET1"}, {id: "pw", kind: "power", x: 10.16, y: 40.64, text: "GND", angle: 0, style: "ground"},
    {id: "pt", kind: "port", x: 101.6, y: 50.8, text: "IN", angle: 0, io: "input"}, {id: "l1", kind: "label", x: 60, y: 50, angle: 0, size: 2.54, text: "TXT"},
    {id: "b1", kind: "bus", points: [[60.96, 60.96], [91.44, 60.96]]}, {id: "j1", kind: "junction", x: 10.16, y: 30.48}]};

async function open(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "never"}}));
    globalThis.open = () => null;
  });
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(async defs => {
    const host = WaffleNavHost, status = document.querySelector("#status"), wait = ms => new Promise(done => setTimeout(done, ms));
    await WaffleLazy.need(["WafflePCBEdit", "WafflePCBDraw", "WaffleUndoStore", "WafflePastePlan", "WaffleRouter", "WafflePolygonPour"]);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    // Waits that follow the page's own pace: some rendered frames with the timers between them, and an action's end (or
    // the dialog it opened, or 2 s for a tool that stays).
    const frames = async n => { while (n--) await new Promise(done => requestAnimationFrame(() => setTimeout(done))); };
    const ended = async result => {
      let over = false; Promise.resolve(result).catch(() => {}).then(() => { over = true; });
      for (const until = performance.now() + 2000; !over && !document.querySelector("dialog[open]") && performance.now() < until;) await wait(5);
      await frames(3);
    };
    globalThis.lockTest = {
      wait, status: () => status.textContent, items: () => JSON.parse(JSON.stringify(host.doc().items)),
      item: id => host.doc().items.find(i => i.id === id),
      // Opens a project with these items, `locked` of them locked, and selects `select` (default: all). An unlocked one
      // that the last action left as it was serves again.
      async open(kind, items, locked = [], select = items.map(i => i.id)) {
        if (locked.length || this.clean?.kind !== kind || this.clean.project !== host.project()) await this.openNew(kind, items, locked);
        this.clean = null;
        // A lazy module that arrives just after the document opens clears the selection.
        for (let n = 0, held = 0; n < 40 && held < 3; n++) { if (host.selection().length === select.length) held++; else { held = 0; host.select(select, select[0]); } await wait(5); }
        status.textContent = "";
      },
      async openNew(kind, items, locked) {
        const project = Waffle.project("Locks", defs), doc = project.documents.find(d => d.kind === kind);
        doc.grid = kind === "pcb" ? .5 : 1.27;
        if (kind === "pcb") doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
        doc.items = items.map(i => locked.includes(i.id) ? {...i, locked: true} : {...i});
        await host.openProject(project); await host.selectDocument(doc.id);
        host.view().restoreCamera({...host.view().camera(), cx: 30, cy: 20, scale: 14}); host.redraw();
      },
      // What changed since `before` (its items): the ids of changed and removed objects, less the lock and what a
      // repour derives (Waffle.locks.DERIVED).
      changed(before, items) {
        const now = new Map(items.map(i => [i.id, i]));
        return before.filter(was => { const is = now.get(was.id); return !is || Object.keys({...was, ...is}).some(k => k !== "locked" && k !== "copperBasis" && !same(was[k], is[k])); }).map(i => i.id);
      },
      // Runs one action as its menu item does, or as its key when that does nothing, and the main button of the dialog it opens.
      async act(action, kind, items, locked) {
        for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
        await this.open(kind, items, locked);
        const id = host.doc().id, before = this.items(), steps = host.undoSteps().history.length, idle = () => host.undoSteps().history.length === steps && !document.querySelector("dialog[open]");
        try {
          await ended(host.act(action));
          if (idle()) await ended(host.executeKey(action));
        } catch { /* An action may refuse by throwing; what it did is what counts. */ }
        const button = [...([...document.querySelectorAll("dialog[open]")].at(-1)?.querySelectorAll("button") || [])].filter(b => !b.disabled && b.offsetParent && b.matches(".primary,[data-variant=primary],[class*=primary]")).at(-1);
        if (button) { button.click(); await frames(6); }
        const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
        const result = {changed: this.changed(before, host.docById(id)?.items || []), said: status.textContent + (dialog ? "\n" + dialog.textContent : ""),
          lost: /unlock in Inspector$/.test(status.textContent) && host.undoSteps().history.length === steps && host.selection().length !== items.length};
        if (!locked.length && !dialog && host.currentId() === id && host.undoSteps().history.length === steps && same(this.items(), before)) this.clean = {kind, project: host.project()};
        for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
        host.act("select");
        return result;
      }
    };
  }, DEFS);
  return page;
}

// Every action on one document kind. Returns how many changed the unlocked objects.
const EDITS = {pcb: ["delete", "cut", "swap-components", "swap-library", "union-create", "designators-place", "testpoint-manager"], schematic: ["delete", "cut", "annotate-reset"]};
async function everyAction(browser, kind) {
  const items = ITEMS[kind], all = items.map(i => i.id), faults = [], changing = [];
  let page = await open(browser);
  // An action without an answer in 30 s is tried once more in a new page, and is then a fault: it was not tested.
  const run = async (action, locked) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let timer;
      try { return await Promise.race([page.evaluate(a => lockTest.act(...a), [action, kind, items, locked]), new Promise((_, no) => { timer = setTimeout(() => no(Error("no answer in 30 s")), 30000); })]); }
      catch (error) { if (attempt) faults.push(action + (locked.length ? " on locked objects: " : ": ") + error.message); await page.close().catch(() => {}); page = await open(browser); }
      finally { clearTimeout(timer); }
    }
    return null;
  };
  try {
    for (const action of ACTIONS) {
      const control = await run(action, []);
      if (!control?.changed.length) continue;
      changing.push(action);
      const locked = await run(action, all);
      if (!locked) continue;
      if (locked.changed.length && !AUTOMATIC.has(action)) faults.push(action + " changed " + locked.changed.join(", "));
      else if (locked.lost) faults.push(action + " lost the selection");
      else if (!/lock/i.test(locked.said) && !AUTOMATIC.has(action) && !UNSAID.has(action)) faults.push(action + " gave no reason: " + JSON.stringify(locked.said));
    }
  } finally { await page.close(); }
  // The control runs must really edit, or the table says nothing.
  for (const action of EDITS[kind]) if (!changing.includes(action)) faults.push(action + " changed nothing unlocked");
  assert.deepEqual(faults, [], kind + ": locked objects hold against every action");
  return changing.length;
}

async function journeys(browser) {
  const page = await open(browser);
  const state = () => page.evaluate(() => { const h = WaffleNavHost; return {items: lockTest.items(), selection: h.selection(), steps: h.undoSteps().history.length, redo: h.undoSteps().future.length, dirty: h.isDirty()}; });
  const edit = (id, patch) => page.evaluate(async ([id, patch]) => {
    const done = WaffleNavHost.edit(() => Object.assign(lockTest.item(id), patch)); await lockTest.wait(20);
    return [done, lockTest.status()];
  }, [id, patch]);
  const at = point => page.evaluate(p => { const r = WaffleNavHost.canvas().getBoundingClientRect(), [x, y] = WaffleNavHost.view().worldToScreen(p); return [r.left + x, r.top + y]; }, point);
  const drag = async (from, to) => {
    await page.mouse.move(...await at(from)); await page.mouse.down();
    for (const t of [.3, .6, 1]) await page.mouse.move(...await at([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]));
    await page.waitForTimeout(30); await page.mouse.up(); await page.waitForTimeout(60);
  };
  const item = id => page.evaluate(id => JSON.parse(JSON.stringify(lockTest.item(id))), id);
  const start = (kind, locked, select) => page.evaluate(a => lockTest.open(...a), [kind, ITEMS[kind], locked, select]);
  const act = action => page.evaluate(async a => { await WaffleNavHost.act(a); await lockTest.wait(40); }, action);
  try {
    for (const kind of ["pcb", "schematic"]) {
      // A refused edit leaves the project, the selection, both histories and the saved state as they were.
      await start(kind, ["p1"], ["p2", "p1"]);
      await edit("p2", {value: "2k"}); await act("undo");
      await page.evaluate(() => WaffleNavHost.select(["p2", "p1"], "p2"));
      const before = await state();
      assert.equal(before.redo, 1);
      assert.deepEqual(await edit("p1", {value: "9k"}), [false, "R1 is locked — unlock in Inspector"]);
      assert.deepEqual(await state(), before, kind + ": a refused edit leaves nothing behind");
      // Unlocking, and unlocking or locking along with another change.
      assert.notEqual((await edit("p1", {locked: undefined, value: "3k"}))[0], false);
      assert.notEqual((await edit("p1", {locked: true, value: "4k"}))[0], false);
      assert.equal((await item("p1")).value, "4k");
      // Undo and redo pass over a lock in both directions.
      await act("undo"); assert.deepEqual([(await item("p1")).value, (await item("p1")).locked], ["3k", undefined]);
      await act("undo"); assert.deepEqual([(await item("p1")).value, (await item("p1")).locked], ["1k", true]);
      await act("redo"); await act("redo"); assert.deepEqual([(await item("p1")).value, (await item("p1")).locked], ["4k", true]);
      await edit("p2", {value: "5k"});
      await act("undo"); assert.equal((await item("p2")).value, "1k", kind + ": the edit beside a locked part");
    }
    // Neighbours of a locked object, which the edit touches on the way, do not stop it. (A symbol is grabbed by its outline.)
    await start("schematic", ["p1"], ["p2"]);
    await drag([50.8, 25.67], [50.8, 35.83]);
    let wire = await item("w1");
    assert.ok((await item("p2")).y > 30, "a part wired to a locked part moves");
    assert.deepEqual([wire.points[0], wire.points.at(-1)], [[30.48, 25.4], [45.72, (await item("p2")).y]], "and its wire follows");
    await start("schematic", ["w1"], ["p2"]);
    await drag([50.8, 25.67], [50.8, 35.83]);
    wire = await item("w1");
    assert.deepEqual([wire.locked, wire.points.at(-1)[1]], [true, (await item("p2")).y], "a locked wire stays on the pin of a part that moves");
    assert.ok(wire.points.at(-1)[1] > 30);
    await start("schematic", ["p1", "w1"], ["p1"]);
    await drag([25.4, 24.4], [25.4, 34.56]);
    assert.deepEqual([(await item("p1")).y, (await item("w1")).points], [25.4, ITEMS.schematic[3].points], "a locked part does not drag");
    // A part dropped on a wire cuts it between its pins, unless the wire is locked.
    const wires = [{id: "w", kind: "wire", points: [[12.7, 25.4], [50.8, 25.4]]}];
    for (const locked of [[], ["w"]]) {
      await page.evaluate(a => lockTest.open(...a), ["schematic", wires, locked]);
      const before = await state(), [x, y] = await at([30.48, 25.4]);
      await page.evaluate(async ([x, y, def]) => { await WaffleNavHost.placeDef(def, "schematic"); WaffleNavHost.placeAt(x, y); await lockTest.wait(40); }, [x, y, DEFS[0]]);
      const after = await state();
      if (!locked.length) { assert.deepEqual(after.items.map(i => i.kind).sort(), ["part", "wire", "wire"]); continue; }
      assert.deepEqual([after.items, after.steps, after.dirty], [before.items, before.steps, before.dirty]);
      assert.equal(await page.evaluate(() => lockTest.status()), "Wire is locked — unlock in Inspector");
    }
    await start("pcb", ["y1", "y2", "p1", "t1"], ["p2"]);
    await drag([20, 11.3], [25, 16]);
    assert.ok((await item("p2")).x > 23, "a footprint moves among locked copper");
    assert.deepEqual((await item("t1")).points, ITEMS.pcb[3].points);
  } finally { await page.close(); }
}

async function run(browser, {kinds = ["pcb", "schematic"]} = {}) {
  await journeys(browser);
  const edits = {};
  for (const kind of kinds) edits[kind] = await everyAction(browser, kind);
  console.log("PASS locked objects hold: " + Object.entries(edits).map(([kind, n]) => n + " editing actions on a " + kind).join(", ") + "; drags, undo, redo, unlock and a refused edit");
}

if (require.main === module) require("../support/standalone-chromium.cjs")({channel: "chrome"}, run, error => { console.error(error); process.exitCode = 1; });
module.exports = run;
run.everyAction = everyAction;
