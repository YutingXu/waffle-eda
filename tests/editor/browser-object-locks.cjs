"use strict";
// Locked objects in the editor. Every editing action of the command inventory (docs/headless-parity.json) runs on a
// board and on a sheet, unlocked as the control and then with every object locked: whatever the action does to the
// unlocked objects, the locked ones keep every field a lock holds (Waffle.locks.holds) and the status says why, or
// take the change when it is only to open fields, as a designator's. Where it changes something, it runs
// again with every second object locked: it changes nothing, or the unlocked ones in one undo step. It runs again where
// the design takes no edit (a released revision, a document someone else holds, a folder being opened, a second window
// that may not make it): it changes nothing, its edit is answered false, and the status says why. Neither the status nor
// the dialog says that it worked or that something failed inside. Then gestures, history and the refused edit itself, which starts no check and no pour refill. tests/core/object-locks.cjs has the rule; tests/automation/headless-parity.py the MCP commands.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url"), {isDeepStrictEqual} = require("node:util");
const {watch} = require("../support/follow.cjs");
const {actions} = require("../../docs/headless-parity.json");

const ACTIONS = actions.filter(a => !/^view state only|^navigation between|^per-user editor/.test(a.reason || "") && !a.menus.includes("file")
  && !/^(save|open|new|close|export|import|print|quit|reopen|recover|doc-|selmem|tutorial|ui-gallery|mcp|preferences|update|crash|file-history|project-history|history)/.test(a.action)).map(a => a.action);
// Locked objects are skipped, and the dialog or the status does not name the lock as the reason.
const UNSAID = new Set(["autoplace-proposal", "diffpair-retrace", "route-retrace"]);
// With some of the selection locked, these change the rest (polygon-subtract works on one of it, here an unlocked one). Every other action changes nothing.
const SKIPS = {pcb: new Set(["align-bottom", "align-grid", "align-hcenter", "align-left", "align-right", "align-top", "align-vcenter", "delete", "distribute-h", "distribute-v", "cut", "swap-library", "swap-variant-pick",
  "flip-side", "make-column", "make-row", "rotate", "rotate-ccw", "rotate-cw", "arrange-board", "arrange-room", "autoplace-proposal", "delete-net-copper", "designators-place", "polygon-subtract", "spacing-h-less", "spacing-h-more", "spacing-v-less", "spacing-v-more",
  "testpoint-manager", "unroute-all", "unroute-component", "unroute-connection", "unroute-room"]), schematic: new Set(["align-bottom", "align-hcenter", "align-left", "align-right", "align-top", "align-vcenter", "delete", "distribute-h", "distribute-v",
  "make-column", "make-row", "mirror-x", "mirror-y", "rotate", "rotate-ccw", "rotate-cw", "align-grid", "cut", "swap-library", "swap-variant-pick", "spacing-h-less", "spacing-h-more", "spacing-v-less", "spacing-v-more"])};
// The locked wire on the pin of a part that these move follows it (Waffle.locks.AUTOMATIC, attached).
const FOLLOWS = Object.fromEntries(["spacing-h-more", "spacing-h-less", "spacing-v-more", "spacing-v-less", "align-bottom", "align-hcenter", "align-left", "align-right", "align-vcenter", "distribute-h", "make-column", "make-row", "mirror-x", "mirror-y", "rotate", "rotate-ccw", "rotate-cw"].map(a => [a, ["w1"]]));

// The dialogs that stay open when a control in them edits the design, and report it in their own status line. Every control
// of them is an action of its own where the design takes no edit.
const WORKED = ["revisions", "testpoint-manager", "via-stubs", "rule-sets", "multichannel", "fabProfiles"];
// Where the design takes no edit: how many actions must at least be refused, the reason, and which of the actions that edit are.
const HELD = "Ann is editing this document. It is read-only here.";
const REFUSES = {
  released: {least: 40, reason: /^Rev A is released and read-only/, edits: (_, action) => !/^revision/.test(action)},
  held: {least: 40, reason: /^Ann is editing/, edits: () => true},
  opening: {least: 40, reason: /^Opening…/, edits: () => true},
  window: {least: 6, reason: /^This changes more than the document in this window/, edits: control => control.wrote.includes("other")}
};

// These change only open fields (Waffle.locks.OPEN), and so locked objects too.
const OPEN = {pcb: ["union-create"], schematic: ["annotate-reset", "union-create"]};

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
  await page.addInitScript(watch);
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(async ([defs, HELD]) => {
    const host = WaffleNavHost, status = document.querySelector("#status"), wait = ms => new Promise(done => setTimeout(done, ms));
    await WaffleLazy.need(["WafflePCBEdit", "WafflePCBDrawUI", "WaffleUndoStore", "WafflePastePlan", "WaffleRouter", "WafflePolygonPour", "WaffleRevisions", "WaffleRevisionsUI", "WaffleProposal", "WaffleCollabLock"]);
    const baseCollab = globalThis.WaffleKernelHost.get("collab");
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    // Waits that follow the page's own pace: some rendered frames with the timers between them, and an action's end (or
    // the dialog it opened, or 2 s for a tool that stays).
    const frames = async n => { while (n--) await new Promise(done => requestAnimationFrame(() => setTimeout(done))); };
    const ended = async result => {
      let over = false; Promise.resolve(result).catch(() => {}).then(() => { over = true; });
      for (const until = performance.now() + 2000; !over && !document.querySelector("dialog[open]") && performance.now() < until;) await wait(5);
      await frames(3);
    };
    let edits = 0; host.onEdit(() => { edits++; });
    // The project's records of the work on a document, which its own window may change (project-window-client.js OWN_RECORDS).
    const RECORDS = ["rules", "ruleSets", "review", "signals", "insights", "numericExpressions", "simulation", "blobs", "componentFamilies"];
    // What the editor answered each edit asked of it.
    let answers = []; const edit = host.edit; host.edit = (...args) => { const answer = edit(...args); answers.push(answer); return answer; };
    const dialogs = () => [...document.querySelectorAll("dialog[open]")], usable = dialog => [...dialog?.querySelectorAll("button,input,select,textarea") || []].filter(c => !c.disabled && !c.readOnly && c.offsetParent);
    const nameOf = c => (c.getAttribute("aria-label") || c.textContent || c.title).trim();
    const work = c => {
      if (c.matches("button,[type=checkbox],[type=radio]")) return c.click();
      if (c.matches("select")) c.selectedIndex = (c.selectedIndex + 1) % c.options.length; else c.value = c.type === "number" ? "2" : "Z";
      for (const type of ["input", "change"]) c.dispatchEvent(new Event(type, {bubbles: true}));
    };
    globalThis.lockTest = {
      edits: () => edits,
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
        const project = Waffle.project("Locks", defs), doc = project.documents.find(d => d.kind === kind), refuses = this.refuses;
        doc.grid = kind === "pcb" ? .5 : 1.27;
        if (kind === "pcb") { doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; doc.rooms = [{id: "room", name: "Room", points: [[2, 2], [50, 2], [50, 28], [2, 28]]}]; }
        doc.items = items.map(i => locked.includes(i.id) ? {...i, locked: true} : {...i});
        project.revision = {letter: "A", status: refuses === "released" ? "released" : "draft", date: "2026-12-20"};
        this.opened?.(); this.opened = null;
        globalThis.WaffleKernelHost.provide("collab", refuses === "held" ? {guardDocument: () => HELD, isDocumentBlocked: () => true, lockingActive: () => true} : baseCollab);
        if (refuses === "window") await this.showInWindow(project, doc.id);
        else { await host.openProject(project); await host.selectDocument(doc.id); }
        if (refuses === "opening" && !(this.opened = host.beginFolderAdoption({}))) throw Error("The folder did not start to open.");
        host.view().restoreCamera({...host.view().camera(), cx: 30, cy: 20, scale: 14}); host.redraw();
      },
      // The next projects open where the design takes no edit (a mode of REFUSES). "window" is a second window of a main
      // window that has the project (a stand-in, which counts the edits it is sent).
      // reason: what it says of the edit refused, when the action is known to make one.
      refuses: null, reason: null, sent: 0, handed: 0,
      async showInWindow(project, tab) {
        project.id = "main";
        const client = await WaffleLazy.need("WaffleProjectWindowClient");
        globalThis.WaffleHost = {workspaceWindow: async ({operation, value}) => {
          if (operation === "describe") return {writer: false, project: "main", window: "second", tab};
          if (operation === "snapshot") return JSON.parse(JSON.stringify({document: tab, revision: 1, epoch: "main", project}));
          if (value.kind === "tool-action") this.handed++;
          if (value.kind === "edit") { this.sent++; return {refused: "The stand-in main window takes no edit."}; }
          return true;
        }};
        await client.receive({type: "arrival", tab});
      },
      // What changed since `before` (its items): the ids of changed and removed objects, less the lock itself.
      // held: only changes to the fields a lock holds; otherwise all but what a repour derives.
      changed(before, items, held) {
        const now = new Map(items.map(i => [i.id, i])), counts = held ? Waffle.locks.holds : k => k !== "copperBasis";
        return before.filter(was => { const is = now.get(was.id); return !is || Object.keys({...was, ...is}).some(k => k !== "locked" && counts(k) && !same(was[k], is[k])); }).map(i => i.id);
      },
      // Runs one action as its menu item does, or as its key when that does nothing, and the main button of the dialog it
      // opens, or the control of that name.
      async act(action, kind, items, locked, name) {
        for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
        await this.open(kind, items, locked);
        answers = [];
        const failures = () => Object.values(WaffleDiagnostics.failures()).reduce((a, b) => a + b, 0);
        const id = host.doc().id, before = this.items(), design = JSON.parse(JSON.stringify(host.project())), failed = failures(), sent = this.sent, handed = this.handed, steps = host.undoSteps().history.length, edited = edits, idle = () => host.undoSteps().history.length === steps && !document.querySelector("dialog[open]");
        try {
          await ended(host.act(action));
          if (idle() && !(this.refuses && status.textContent)) await ended(host.executeKey(action));
        } catch { /* An action may refuse by throwing; what it did is what counts. */ }
        // What the dialog's own status line says, once the control has changed it.
        const lineOf = () => dialogs().at(-1)?.querySelector(".ui-dialog-status")?.textContent, ready = lineOf();
        // (Not the palette's: it runs what it suggests just then, another action.)
        const controls = usable(dialogs().filter(d => !d.querySelector(".nav-palette-foot")).at(-1));
        const control = name ? controls.find(c => nameOf(c) === name) : controls.filter(b => b.matches("button:is(.primary,[data-variant=primary],[class*=primary])")).at(-1);
        if (control) { work(control); await frames(6); }
        // An action can end before the work it started has its answer (a refill, a route): a refused edit has 10 s to say why.
        const why = () => !this.reason || this.handed > handed || this.reason.test(status.textContent);
        for (const until = performance.now() + 10000; !why() && performance.now() < until;) await wait(10);
        const dialog = dialogs().at(-1), line = lineOf();
        const after = host.docById(id)?.items || [], result = {changed: this.changed(before, after, true), open: this.changed(before, after), said: status.textContent + (dialog ? "\n" + dialog.textContent : ""),
          steps: host.undoSteps().history.length - steps, edits: edits - edited, failed: failures() - failed, sent: this.sent - sent, handed: this.handed - handed, dialog: !!dialog, line: line === ready ? null : line,
          controls: controls.map(nameOf), missing: !!name && !control, made: answers.filter(a => a !== false).length,
          // What the project holds now that it did not, in the open document, its library or its records, or elsewhere. (Undo leaves stored revision chunks too.)
          wrote: WaffleProposal.diff(design, host.project()).filter(o => !/^revision(Store|Assets)$/.test(o.path?.[0])).map(o => (o.target === "item" ? o.document : o.target === "document" && o.op === "set" ? o.id : o.target === "library" || RECORDS.includes(o.path?.[0]) ? id : o.target) === id ? "own" : "other"),
          lost: /unlock in Inspector$/.test(status.textContent) && host.undoSteps().history.length === steps && host.selection().length !== items.length};
        if (!locked.length && !dialog && host.currentId() === id && host.undoSteps().history.length === steps && same(this.items(), before)) this.clean = {kind, project: host.project()};
        for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
        if (result.changed.length && result.steps === 1) { await ended(host.act("undo")); result.undone = !this.changed(before, host.docById(id)?.items || []).length; }
        host.act("select");
        return result;
      }
    };
  }, [DEFS, HELD]);
  return page;
}

// Every action on one document kind. Returns how many changed the unlocked objects.
const EDITS = {pcb: ["delete", "cut", "swap-components", "swap-library", "union-create", "designators-place", "testpoint-manager"], schematic: ["delete", "cut", "annotate-reset"]};
async function everyAction(browser, kind) {
  const items = ITEMS[kind], all = items.map(i => i.id), some = all.filter((_, k) => k % 2), faults = [], changing = [], skipping = new Set(), openOnly = new Set(), controls = new Map(), counts = {};
  let page = await open(browser), refuses = null, reason = null;
  // An action without an answer in 30 s is tried once more in a new page, and is then a fault: it was not tested.
  const run = async (action, locked, name) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let timer;
      try { return await Promise.race([page.evaluate(([refuses, reason, ...a]) => { if (lockTest.refuses !== refuses) { lockTest.refuses = refuses; lockTest.clean = null; } lockTest.reason = reason; return lockTest.act(...a); }, [refuses, reason, action, kind, items, locked, name]), new Promise((_, no) => { timer = setTimeout(() => no(Error("no answer in 30 s")), 30000); })]); }
      catch (error) { if (attempt) faults.push(action + (locked.length ? " on locked objects: " : ": ") + error.message); await page.close().catch(() => {}); page = await open(browser); }
      finally { clearTimeout(timer); }
    }
    return null;
  };
  // Where the design takes no edit: an action that edits it (an undo step in the control) changes nothing and says why,
  // or is handed to the main window; one that asks first (a dialog) does not fail.
  async function refusals(mode, {least, reason: says, edits}) {
    let refused = 0; refuses = mode;
    for (const [label, control] of controls) {
      const {action, name} = control, stops = control.steps && edits(control, action);
      reason = stops ? says : null;
      const got = (stops || control.dialog && !name && mode === "released") && await run(action, [], name);
      if (!got || got.missing) continue;
      const fault = text => faults.push(label + " (" + mode + ") " + text);
      if (got.failed) fault("failed: " + JSON.stringify(got.said));
      if (!stops) continue;
      refused++;
      if (got.handed) continue;
      if (got.steps || got.edits || got.sent || got.wrote.length) fault("edited the design");
      if (got.made) fault("was answered that its edit was made");
      if (!says.test(got.said)) fault("gave no reason: " + JSON.stringify(got.said));
      if (control.line && got.line === control.line) fault("reported in its dialog what it had not done: " + got.line);
    }
    reason = null;
    if (refused < least) faults.push("only " + refused + " actions were refused (" + mode + ")");
    return refused;
  }
  try {
    for (const action of ACTIONS) {
      const control = await run(action, []);
      if (control) controls.set(action, {action, ...control});
      if (!control?.open.length) continue;
      changing.push(action);
      const locked = await run(action, all);
      if (!locked) continue;
      if (locked.changed.length) faults.push(action + " changed " + locked.changed.join(", "));
      else if (!control.changed.length) {
        openOnly.add(action);
        if (String(locked.open) !== String(control.open)) faults.push(action + " changed open fields of " + control.open.join(", ") + ", and locked of " + locked.open.join(", "));
        continue;
      }
      else if (locked.lost) faults.push(action + " lost the selection");
      else if (/unlock in Inspector/.test(locked.said) && (locked.steps || locked.edits)) faults.push(action + " was refused and made " + locked.steps + " undo steps, " + locked.edits + " edits");
      else if (!/lock/i.test(locked.said) && !UNSAID.has(action)) faults.push(action + " gave no reason: " + JSON.stringify(locked.said));
      const mixed = await run(action, some);
      if (!mixed) continue;
      const broken = mixed.changed.filter(id => some.includes(id) && !(kind === "schematic" && FOLLOWS[action]?.includes(id)));
      if (broken.length) faults.push(action + " with some locked changed " + broken.join(", "));
      if (mixed.changed.length) { skipping.add(action); if (mixed.steps !== 1 || !mixed.undone) faults.push(action + " with some locked made " + mixed.steps + " undo steps" + (mixed.steps === 1 ? ", and undo left changes" : "")); }
      else if (/unlock in Inspector/.test(mixed.said) && (mixed.steps || mixed.edits)) faults.push(action + " with some locked was refused and made " + mixed.steps + " undo steps, " + mixed.edits + " edits");
    }
    if (kind === "pcb") for (const action of WORKED) {
      let edits = 0;
      for (const name of new Set(controls.get(action)?.controls.filter(Boolean))) {
        const control = await run(action, [], name);
        if (control?.steps) { edits++; controls.set(action + ", " + name, {action, name, ...control}); }
      }
      if (!edits) faults.push(action + ": no control of its dialog edits the design");
    }
    for (const mode in REFUSES) counts[mode] = await refusals(mode, REFUSES[mode]);
  } finally { await page.close(); }
  // The control runs must really edit, or the table says nothing.
  for (const action of EDITS[kind]) if (!changing.includes(action)) faults.push(action + " changed nothing unlocked");
  assert.deepEqual([...openOnly].sort(), OPEN[kind], kind + ": actions that change open fields only");
  for (const action of changing) if (skipping.has(action) !== SKIPS[kind].has(action)) faults.push(action + (skipping.has(action) ? " changed the unlocked objects of a partly locked selection" : " changed nothing of a partly locked selection"));
  assert.deepEqual(faults, [], kind + ": the design holds against every action");
  return {locked: changing.length, ...counts};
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
      assert.deepEqual(await edit("p1", {value: "9k", x: 33}), [false, "R1 is locked — unlock in Inspector"]);
      assert.deepEqual(await state(), before, kind + ": a refused edit leaves nothing behind");
      // Unlocking, and unlocking or locking along with another change.
      assert.notEqual((await edit("p1", {locked: undefined, value: "3k", angle: 90}))[0], false);
      assert.notEqual((await edit("p1", {locked: true, value: "4k", angle: 0}))[0], false);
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
    // The same with commands that move, turn and mirror the part. (A locked net tag stays, with a wire back to the pin.
    // A mirror would put the other pin on it, so that one is refused.)
    const tagged = [part("p1", "R1", 25.4, 25.4), part("p2", "R2", 55.88, 50.8), {id: "w", kind: "wire", points: [[20.32, 25.4], [10.16, 25.4]]}, {id: "n", kind: "netlabel", x: 30.48, y: 25.4, text: "N"}];
    for (const [action, select] of [["align-right", ["p1", "p2"]], ["rotate", ["p1"]], ["mirror-x", ["p1"]]]) {
      const ended = [];
      for (const locked of [[], ["w", "n"]]) {
        await page.evaluate(a => lockTest.open(...a), ["schematic", tagged, locked, select]);
        await act(action); await page.waitForTimeout(200);
        ended.push((await state()).items.map(({locked: _, ...i}) => i));
      }
      if (action === "mirror-x") {
        assert.deepEqual(ended[1], tagged, "a mirror that would join a locked net tag to the other pin changes nothing");
        assert.ok(await page.evaluate(() => lockTest.status()), "and says why");
        await page.evaluate(a => lockTest.open(...a), ["schematic", tagged, ["w"], select]);
        await act(action); await page.waitForTimeout(200);
        assert.deepEqual((await item("w")).points, ended[0][2].points, "a locked wire stays on the pin of a mirrored part");
        continue;
      }
      const [free, held] = ended;
      assert.notDeepEqual(free[2].points, tagged[2].points, action + " moves the wire on the part's pin");
      assert.deepEqual(held.slice(0, 3), free.slice(0, 3), action + ": a locked wire stays on the pin of a part that moves");
      assert.deepEqual([held[3].x, held[3].y], [30.48, 25.4], action + ": a locked net tag does not move");
    }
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
    // Two parts dragged and turned in the hand, with the track between them: unlocked it goes along, locked it stays.
    const pair = [part("a", "R1", 10, 10, {pinNets: {2: "N"}}), part("b", "R2", 20, 10, {pinNets: {1: "N"}}), {id: "t", kind: "track", layer: "Top", width: .3, net: "N", points: [[11.5, 10], [19, 10]]}];
    for (const locked of [[], ["t"]]) for (const turn of [false, true]) {
      await page.evaluate(a => lockTest.open(...a), ["pcb", pair, locked, ["a", "b"]]);
      const before = await state();
      await page.mouse.move(...await at([10, 10])); await page.mouse.down();
      for (const x of [11, 13, 15]) { await page.mouse.move(...await at([x, 20])); await page.waitForTimeout(40); }
      if (turn) { await page.evaluate(() => WaffleNavHost.act("rotate-cw")); await page.waitForTimeout(60); await page.mouse.move(...await at([15, 20.5])); await page.waitForTimeout(40); }
      await page.mouse.up(); await page.waitForTimeout(100);
      const after = await state(), moved = after.items.map((i, k) => JSON.stringify(i) !== JSON.stringify(before.items[k])), label = (locked.length ? "locked" : "free") + " track" + (turn ? ", turned" : "");
      assert.deepEqual(moved.slice(0, 3), [true, true, !locked.length], label + " between two dragged parts");
      assert.equal(after.items[0].angle, turn ? 90 : 0, label);
      assert.equal(after.steps, before.steps + 1, label + ": one undo step");
      await act("undo"); assert.deepEqual((await state()).items, before.items, label + ": undo");
    }
    // A locked dimension keeps hold of a part that turns.
    const held = [part("a", "R1", 10, 10), {id: "dim", kind: "graphic", layer: "Mechanical", width: .15, points: [[9, 10], [30, 10]], dimension: {type: "linear", offset: 4, refs: [{id: "a", at: [9, 10]}, null]}}];
    await page.evaluate(a => lockTest.open(...a), ["pcb", held, ["dim"], ["a"]]);
    await act("rotate-cw"); assert.equal((await item("a")).angle, 90, "a part with a locked dimension on it turns");
    // It follows the parts it measures however they move, selected or not, and then it is not counted as kept.
    const measured = [part("a", "R1", 10, 10), part("b", "R2", 20, 11.5), part("c", "R3", 30, 13), {...held[1], points: [[10, 10], [20, 11.5]], dimension: {type: "linear", offset: 4, refs: [{id: "a", at: [10, 10]}, {id: "b", at: [20, 11.5]}]}}];
    const measuring = {nudge: () => page.evaluate(() => WaffleNavHost.executeKey("nudge", [1, 0])), drag: () => drag([30, 13], [32, 23]), "align-bottom": () => act("align-bottom"), "spacing-h-more": () => act("spacing-h-more"), rotate: () => act("rotate-cw"), delete: () => act("delete")};
    for (const [name, run] of Object.entries(measuring)) for (const select of [["a", "b", "c", "dim"], ["a", "b", "c"], ["c", "dim"]]) {
      if (select.length === 2 && /align|spacing/.test(name)) continue;
      await page.evaluate(a => lockTest.open(...a), ["pcb", measured, ["dim"], select]); await page.evaluate(() => WaffleNavHost.canvas().focus());
      await run(); await page.waitForTimeout(150);
      const points = (await item("dim")).points, said = await page.evaluate(() => lockTest.status()), label = name + " of " + select;
      const follows = name !== "delete" && select.includes("a");
      assert.equal(!isDeepStrictEqual(points, measured[3].points), follows, label);
      assert.match(said, follows ? / \(1 locked object followed\)/ : select.includes("dim") ? / \(1 locked kept\)/ : /^$/, label);
    }
    // Several objects at once, p1 locked: the others change as one undo step, and the status counts the locked one.
    const X = {p1: ITEMS.pcb[0], p2: ITEMS.pcb[1], p3: ITEMS.pcb[2]};
    const several = {drag: () => drag([20, 11.3], [25, 16]), nudge: () => page.evaluate(() => WaffleNavHost.executeKey("nudge", [1, 0])), "align-left": () => act("align-left"), "spacing-h-more": () => act("spacing-h-more"), rotate: () => act("rotate-cw"), delete: () => act("delete"), cut: () => act("cut")};
    for (const [name, run] of Object.entries(several)) {
      await start("pcb", ["p1"], ["p1", "p2", "p3"]); await page.evaluate(() => WaffleNavHost.canvas().focus());
      const before = await state(); await run(); await page.waitForTimeout(150);
      const after = await state(), now = id => after.items.find(i => i.id === id), where = i => i && [i.x, i.y, i.angle];
      assert.deepEqual(now("p1"), before.items.find(i => i.id === "p1"), name + ": the locked part stays");
      for (const id of ["p2", "p3"]) assert.notDeepEqual(where(now(id)), where(X[id]), name + ": " + id + " changes");
      assert.equal(after.steps, before.steps + 1, name + ": one undo step");
      assert.match(await page.evaluate(() => lockTest.status()), /\(1 locked kept\)/, name);
      await act("undo"); assert.deepEqual((await state()).items, before.items, name + ": undo");
      // All locked, and a union with a locked part in it: nothing changes, and the status says why.
      for (const union of [false, true]) {
        await start("pcb", union ? ["p1"] : ["p1", "p2", "p3"], ["p1", "p2", "p3"]);
        if (union) await page.evaluate(() => { WaffleNavHost.edit(() => { for (const id of ["p1", "p2"]) lockTest.item(id).unionId = "union:1"; }); });
        await page.evaluate(() => { WaffleNavHost.select(["p1", "p2", "p3"], "p2"); WaffleNavHost.canvas().focus(); });
        const was = await state(); await run(); await page.waitForTimeout(150);
        if (union && ["align-left", "spacing-h-more"].includes(name)) { // The union is the leftmost, so only C1 would move.
          const now = await state(); assert.deepEqual(now.items.filter((i, k) => !isDeepStrictEqual(i, was.items[k])).map(i => i.id), ["p3"]); assert.match(await page.evaluate(() => lockTest.status()), /\(1 locked kept\)/); continue;
        }
        assert.deepEqual([(await state()).items, (await state()).steps], [was.items, was.steps], name + (union ? " of a union" : " of locked parts"));
        assert.match(await page.evaluate(() => lockTest.status()), union ? /^Grouped objects stay together\. R1 is locked/ : name === "drag" ? /^R2 is locked/ : /^3 objects are locked/, name);
      }
    }
    // The same on a sheet, s3 locked.
    const sheet = [part("s1", "R1", 20.32, 20.32), part("s2", "R2", 50.8, 30.48), part("s3", "R3", 81.28, 40.64)];
    const onSheet = {drag: () => drag([20.32, 19.32], [25.4, 24.4]), nudge: several.nudge, "align-left": several["align-left"], rotate: () => act("rotate"), "mirror-x": () => act("mirror-x"), delete: several.delete, cut: several.cut};
    for (const [name, run] of Object.entries(onSheet)) for (const union of [undefined, "union:1"]) {
      await page.evaluate(a => lockTest.open(...a), ["schematic", sheet.map(i => ({...i, unionId: union})), ["s3"], ["s1", "s2", "s3"]]);
      await page.evaluate(() => WaffleNavHost.canvas().focus());
      const was = await state(), label = name + " on a sheet" + (union ? ", a union" : ""); await run(); await page.waitForTimeout(150);
      const now = await state(), same = now.items.filter(i => was.items.some(w => isDeepStrictEqual(w, i))).map(i => i.id);
      // (The first part is already at the left edge.)
      assert.deepEqual(same, union ? ["s1", "s2", "s3"] : name === "align-left" ? ["s1", "s3"] : ["s3"], label);
      assert.equal(now.steps - was.steps, union ? 0 : 1, label);
      assert.match(await page.evaluate(() => lockTest.status()), !union ? /\(1 locked kept\)/ : name === "align-left" ? /^Nothing to move\.$/ : /^Grouped objects stay together\. R3 is locked/, label);
    }
    // A cut holds what it took, so that a paste puts back just that.
    await start("pcb", ["p1"], ["p1", "p2"]); await act("cut"); await act("paste");
    await page.mouse.click(...await at([45, 5])); await page.waitForTimeout(150); await page.keyboard.press("Escape");
    assert.deepEqual((await state()).items.filter(i => i.kind === "part").map(i => i.def).sort(), ["c", "r", "r"], "R1, C1 and the pasted R2");
    // A track between a locked part and what moves: the status says that their connection opened. Deleting it says nothing more.
    const wired = [pair[0], pair[1], {...pair[2]}], opens = {drag: () => drag([10, 10], [14, 20]), rotate: () => act("rotate-cw"), "flip-side": () => act("flip-side"), delete: several.delete};
    for (const [locked, name, n] of [["b", "drag", 1], ["b", "rotate", 1], ["b", "flip-side", 1], ["b", "delete", 0], ["t", "drag", 2], ["t", "rotate", 2]]) {
      await page.evaluate(a => lockTest.open(...a), ["pcb", wired, [locked], ["a", "b", "t"]]);
      await opens[name](); await page.waitForTimeout(150);
      assert.match(await page.evaluate(() => lockTest.status()), [/\(1 locked kept\)/, /\(1 locked kept, 1 connection opened\)/, /\(1 locked kept, 2 connections opened\)/][n], name + " with " + locked + " locked");
      assert.deepEqual(await item(locked), {...wired.find(i => i.id === locked), locked: true});
    }
    // On a sheet the wires follow, a locked one too, and every pin keeps its net; or nothing moves, and the status says why.
    const joined = [part("a", "R1", 25.4, 25.4), part("b", "R2", 76.2, 25.4), {id: "w", kind: "wire", points: [[30.48, 25.4], [71.12, 25.4]]}];
    const groups = () => page.evaluate(() => [...Waffle.pinGroups(WaffleNavHost.doc().items.filter(i => i.kind !== "netlabel"), WaffleNavHost.defs())].sort());
    const onWire = {drag: () => drag([25.4, 24.4], [30.48, 34.56]), nudge: several.nudge, rotate: () => act("rotate"), "mirror-x": () => act("mirror-x"), "align-right": () => act("align-right")};
    for (const [name, run] of Object.entries(onWire)) for (const [locked, select] of [["b", ["a", "b", "w"]], ["b", ["a", "b"]], ["w", ["a", "b", "w"]], ["w", ["a", "b"]]]) {
      await page.evaluate(a => lockTest.open(...a), ["schematic", joined, [locked], select]); await page.evaluate(() => WaffleNavHost.canvas().focus());
      const before = await state(), nets = await groups(), label = name + " of " + select + " with " + locked + " locked"; await run(); await page.waitForTimeout(150);
      const after = await state(), refused = name === "align-right";
      assert.deepEqual(await groups(), nets, label + ": the nets"); assert.equal(after.steps - before.steps, refused ? 0 : 1, label);
      if (refused) { assert.deepEqual(after.items, before.items, label); assert.match(await page.evaluate(() => lockTest.status()), /^Nothing moved: /, label); }
      else assert.notDeepEqual(after.items[0], before.items[0], label);
      if (locked === "b") assert.deepEqual(after.items[1], before.items[1], label + ": R2 stays");
      // A locked wire between the moved pins did not stay: it is said, and not counted as kept.
      if (!refused) assert.match(await page.evaluate(() => lockTest.status()), locked === "b" ? / \(1 locked kept\)/ : / \(1 locked wire followed\)/, label);
    }
    // Another library part goes to the unlocked components, of a union too: nothing moves.
    for (const locked of [["a"], ["a", "b"]]) {
      await page.evaluate(a => lockTest.open(...a), ["pcb", [pair[0], pair[1]].map(i => ({...i, unionId: "u"})), locked, ["a", "b"]]);
      const before = await state(); await act("swap-library"); await page.waitForTimeout(200);
      const button = page.locator("dialog[open]").getByRole("button", {name: "Replace", exact: true});
      if (locked.length === 1) await button.click(); else assert.equal(await button.count(), 0);
      await page.waitForTimeout(200);
      const after = await state(), said = await page.evaluate(() => lockTest.status());
      assert.deepEqual(after.items.map(i => i.def), locked.length === 1 ? ["r", "c"] : ["r", "r"]); assert.deepEqual(after.items[0], before.items[0]);
      assert.equal(after.steps - before.steps, 2 - locked.length); assert.match(said, locked.length === 1 ? /\(1 locked kept\)$/ : /^2 objects are locked — unlock in Inspector$/);
    }
    // Side and angle in Properties: what is locked is left alone, as with every other field.
    for (const [key, value] of [["side", "Bottom"], ["angle", 90]]) {
      await start("pcb", ["p1"], ["p1", "p2"]); await page.waitForTimeout(100);
      const before = await state();
      await page.evaluate(([key, value]) => {
        const control = [...document.querySelectorAll("label.ui-prop-row")].find(l => l.textContent.startsWith(key === "side" ? "Side" : "Rotation")).querySelector("select,input");
        control.value = value; control.dispatchEvent(new Event("change", {bubbles: true}));
      }, [key, String(value)]); await page.waitForTimeout(100);
      const after = await state();
      assert.deepEqual(after.items[0], before.items[0], key); assert.equal(key === "side" ? after.items[1].layer : after.items[1].angle, value);
      assert.equal(after.steps, before.steps + 1); assert.equal(await page.evaluate(() => lockTest.status()), "1 object changed (1 locked kept)");
    }
    // A gesture in a released revision is put back, and the status says so, with or without a locked part. (everyAction has the commands.)
    for (const [kind, items, held, move] of [["pcb", ITEMS.pcb.slice(0, 3), "p1", several.drag], ["schematic", sheet, "s3", onSheet.drag]]) for (const locked of [[], [held]]) for (const [name, run] of Object.entries({drag: move, nudge: several.nudge})) {
      const chosen = items.map(i => i.id);
      await page.evaluate(async ([kind, items, locked, ids]) => {
        lockTest.refuses = "released"; await lockTest.openNew(kind, items, locked); lockTest.refuses = null;
        for (let n = 0; n < 8; n++) { WaffleNavHost.select(ids, ids[1]); await lockTest.wait(10); }
        WaffleNavHost.canvas().focus(); document.querySelector("#status").textContent = "";
      }, [kind, items, locked, chosen]);
      const before = await state(); await run(); await page.waitForTimeout(150);
      const after = await state(), label = name + " in a released " + kind + (locked.length ? " with a locked part" : "");
      assert.deepEqual([after.items, after.steps], [before.items, before.steps], label);
      assert.match(await page.evaluate(() => lockTest.status()), /^Rev A is released and read-only/, label);
    }
    // A drag says what became of the tracks, a locked one left behind included, beside the count of the locked objects.
    const row = [part("a", "R1", 10, 10, {pinNets: {1: "X", 2: "A"}}), part("b", "R2", 20, 12, {pinNets: {1: "A", 2: "B"}}), part("c", "R3", 32, 15, {pinNets: {1: "B", 2: "Y"}}),
      {id: "ab", kind: "track", layer: "Top", width: .3, net: "A", points: [[11.5, 10], [15, 10], [15, 12], [19, 12]]}, {id: "bc", kind: "track", layer: "Top", width: .3, net: "B", points: [[21.5, 12], [26, 12], [26, 15], [31, 15]]}];
    for (const [locked, select, kept] of [[["ab"], ["a", "c"], ""], [["ab", "b"], ["a", "b", "c"], "2 objects moved (1 locked kept). "], [["ab"], ["a", "c", "ab"], "2 objects moved (1 locked kept, 1 connection opened). "]]) {
      await page.evaluate(a => lockTest.open(...a), ["pcb", row, locked, select]); await drag([10, 10], [12, 25]); await page.waitForTimeout(100);
      const said = await page.evaluate(() => lockTest.status());
      assert.equal(said, kept + "Re-routed 1 connection · 1 track left behind");
    }
    // What stops an alignment is named: the only objects that would move are locked. A union that stays put stops nothing.
    const [left, right] = [part("a", "R1", 10, 10), part("b", "R2", 20, 14)];
    for (const [items, locked, moved, said] of [[[left, right], ["a"], [], "R1 is locked — unlock in Inspector"], [[left, right, part("c", "R3", 30, 14, {unionId: "u"}), part("d", "R4", 40, 14, {unionId: "u"})], ["d"], ["a"], "1 object moved (1 locked kept)"]]) {
      await page.evaluate(a => lockTest.open(...a), ["pcb", items, locked]); await act("align-bottom");
      assert.deepEqual(await page.evaluate(a => lockTest.changed(a, lockTest.items(), true), items), moved);
      assert.equal(await page.evaluate(() => lockTest.status()), said);
    }
    // So is a locked net label that keeps the parts on its wire from moving.
    const down = () => page.evaluate(() => WaffleNavHost.executeKey("nudge", [0, 1]));
    for (const [name, run, select, x] of [["nudge", down, ["a", "b", "w", "n"], 50.8], ["drag", () => drag([25.4, 24.4], [25.4, 34.56]), ["a", "b", "w", "n"], 50.8], ["mirror", onWire["mirror-x"], ["a", "n"], 30.48]]) {
      const items = [...joined, {id: "n", kind: "netlabel", x, y: 25.4, text: "SIG"}];
      await page.evaluate(a => lockTest.open(...a), ["schematic", items, ["n"], select]); await page.evaluate(() => WaffleNavHost.canvas().focus());
      await run(); await page.waitForTimeout(100);
      assert.deepEqual((await state()).items.slice(0, 3), joined, name); assert.match(await page.evaluate(() => lockTest.status()), /^Not m.*SIG is locked — unlock in Inspector\./, name);
    }
    // Resized by a corner, a sheet symbol takes the wire on its entry along, a locked one too.
    const symbol = [{id: "s", kind: "sheetsymbol", name: "S", x: 20.32, y: 20.32, w: 25.4, h: 15.24, entries: [{name: "IN", side: "right", offset: 5.08}]}, {id: "w", kind: "wire", points: [[45.72, 25.4], [60.96, 25.4]]}];
    for (const locked of [[], ["w"]]) {
      await page.evaluate(a => lockTest.open(...a), ["schematic", symbol, locked, ["s"]]); await page.waitForTimeout(50);
      const before = await state(); await drag([45.72, 35.56], [50.8, 40.64]); await page.waitForTimeout(100);
      const after = await state();
      assert.deepEqual([after.items[0].w, after.items[1].points[0], after.steps - before.steps], [30.48, [50.8, 25.4], 1], "a resized sheet symbol");
      assert.match(await page.evaluate(() => lockTest.status()), locked.length ? /^Resized \(1 locked wire followed\)/ : /^Size /);
    }
    await start("pcb", ["p1"], ["p1", "p2"]);
    const still = await state(); await drag([10, 10], [15, 14]);
    assert.deepEqual([(await state()).items, (await state()).steps], [still.items, still.steps], "a drag by a locked part");
  } finally { await page.close(); }
}

// The design checks and the pour refill follow the edits the editor announces. An accepted edit of a part beside a
// pour queues both; the same edit refused queues neither, adds no undo step and is not announced.
async function aftermath(browser) {
  const page = await open(browser);
  try {
    const run = locked => page.evaluate(async ([items, locked]) => {
      const host = WaffleNavHost, wait = lockTest.wait;
      WafflePrefs.set("general.efficiency", "never"); WafflePrefs.set("pcb.livePours", "live");
      await lockTest.openNew("pcb", items, locked);
      host.edit(() => { lockTest.item("l1").text = "First"; }, "First", [lockTest.item("l1")]); await wait(1500);
      __work.stages.length = __work.runs.length = 0;
      const steps = host.undoSteps().history.length, edits = lockTest.edits(), revision = host.revision();
      const done = host.edit(() => { for (const id of ["p1", "v1"]) lockTest.item(id).x += 25; }, "Move", [lockTest.item("p1"), lockTest.item("v1")]);
      await wait(1500); const queued = [...__work.stages, ...__work.runs];
      return {done, queued: [...new Set(queued)].filter(q => /refill|pour|drc/.test(q)).sort(), steps: host.undoSteps().history.length - steps, edits: lockTest.edits() - edits, revised: host.revision() !== revision};
    }, [ITEMS.pcb, locked]);
    const free = await run([]), refused = await run(["p1"]);
    assert.equal(free.steps, 1, "two objects moved by one edit are one undo step");
    assert.ok(free.edits >= 1 && free.queued.some(q => /refill|pour/.test(q)) && free.queued.some(q => /drc/.test(q)), "an accepted edit queues the checks and the refill: " + free.queued);
    assert.deepEqual(refused, {done: false, queued: [], steps: 0, edits: 0, revised: false}, "a refused edit starts nothing");
    // A command is one undo step, one announcement, and one pass of the checks and refill, with or without locked objects to skip.
    const command = (action, locked) => page.evaluate(async ([items, action, locked]) => {
      const host = WaffleNavHost, wait = lockTest.wait;
      await lockTest.openNew("pcb", items, locked); await wait(300);
      host.edit(() => { lockTest.item("l1").text = "First"; }, "First", [lockTest.item("l1")]); await wait(1500);
      host.select(["p1", "p2", "p3"], "p2"); host.canvas().focus(); await wait(100);
      __work.stages.length = __work.runs.length = 0;
      const steps = host.undoSteps().history.length, edits = lockTest.edits();
      if (action === "nudge") host.executeKey("nudge", [0, 1]); else host.act(action);
      await wait(1500); const queued = [...__work.stages, ...__work.runs];
      return {steps: host.undoSteps().history.length - steps, edits: lockTest.edits() - edits, queued: queued.filter(q => /refill|pour|drc/.test(q)).map(q => q.replace(/:.*/, "")).sort()};
    }, [ITEMS.pcb, action, locked]);
    for (const action of ["nudge", "rotate-cw", "align-left", "delete"]) {
      const all = await command(action, []), some = await command(action, ["p1"]);
      assert.deepEqual([all.steps, all.edits], [1, 1], action); assert.ok(all.queued.length, action);
      assert.deepEqual(some, all, action + " with a locked part among the others");
      assert.deepEqual(await command(action, ["p1", "p2", "p3"]), {steps: 0, edits: 0, queued: []}, action + " of locked parts");
    }
  } finally { await page.close(); }
}

async function run(browser, {kinds = ["pcb", "schematic"]} = {}) {
  await journeys(browser); await aftermath(browser);
  const edits = {};
  for (const kind of kinds) edits[kind] = await everyAction(browser, kind);
  console.log("PASS locked objects hold: " + Object.entries(edits).map(([kind, {locked, ...refused}]) => locked + " editing actions on a " + kind + " (refused: " + Object.entries(refused).map(([mode, n]) => n + " " + mode).join(", ") + ")").join(", ") + "; drags, undo, redo, unlock and a refused edit");
}

if (require.main === module) require("../support/standalone-chromium.cjs")({channel: "chrome"}, run, error => { console.error(error); process.exitCode = 1; });
module.exports = run;
Object.assign(run, {open, part, DEFS, ITEMS, everyAction, journeys, aftermath});
