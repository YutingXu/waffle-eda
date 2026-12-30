"use strict";
// Console scripts in the editor against a live copper refill: a derived change advances the render revision but not
// the design, so neither a transaction nor a read that waits on its module goes stale. Overlapping transactions each
// apply, and a sibling refused by a lock leaves the other one applying; a read-only script's empty transaction
// returns its result. A user edit, an Undo or a project switch while a transaction waits refuses it.
// In a workspace window (preference butter.windows) each edit goes to the project's main window and comes back as a
// refresh with a new project object: a script's and an extension's later edits still apply there, and an edit made in
// another window still refuses them. The real window client talks to a scripted main window (window.__main).
// Run: node tests/extensions/browser-script-transactions.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

async function editor(browser, use) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  try {
    await page.addInitScript(() => {if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));});
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await use(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function ownWindow(page) {
  const {tracks, scripts, other} = await page.evaluate(async () => {
    const h = WaffleNavHost, project = name => Object.assign(WaffleParts.example(), {name});
    await h.openProject(project("Other"), {copy: true, dirty: false});
    await h.openProject(project("Scripts"), {copy: true, dirty: false, forceNewSlot: true});
    await h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id);
    await WaffleLazy.need("WaffleExtensions");
    const id = name => h.projects().find(p => p.name === name).id;
    return {tracks: h.doc().items.filter(i => i.kind === "track").map(i => i.id), scripts: id("Scripts"), other: id("Other")};
  });
  // Runs a console script. When it logs "refill", a live copper refill lands; "widen <id>", the user sets that
  // track's width to 0.77; "undo", the user undoes; "switch", the project `to` comes to the front.
  const run = (source, {write, to} = {}) => page.evaluate(async ({source, write, to}) => {
    const h = WaffleNavHost, before = {render: h.revision(), authored: h.authoredRevision()};
    const steps = {
      refill: () => h.derive(() => {}, {source: "pours"}),
      widen: id => h.edit(() => { h.doc().items.find(i => i.id === id).width = 0.77; }, "Widen"),
      undo: () => h.act("undo"),
      switch: () => h.activateProject(to)};
    const step = text => { const [what, id] = text.split(" "); steps[what]?.(id); };
    const r = await WaffleExtensions.runScript(source, {write, timeoutMs: 6000, onLog: (_, text) => step(text)});
    return {...r, render: h.revision() - before.render, authored: h.authoredRevision() - before.authored};
  }, {source, write, to});
  const x = id => page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).points[0][0], id);
  const width = id => page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).width, id);

  const moved = await x(tracks[0]);
  let r = await run(`return api.transaction("Move", async tx => {
    console.log("refill");
    await api.selection.get();
    tx.move(${JSON.stringify(tracks[0])}, 1, 0);
  });`);
  assert.equal(r.ok, true, r.error?.message);
  assert.equal(r.value.applied, 1, "a copper refill while the callback waits leaves the transaction current");
  assert.deepEqual([r.authored, r.render > r.authored], [1, true], "the refill advanced only the render revision");
  assert.equal(await x(tracks[0]), moved + 1);

  assert.equal(await page.evaluate(() => !globalThis.WaffleERC && WaffleLazy.modules().includes("WaffleERC")), true, "ERC is not loaded yet");
  r = await run(`const report = api.erc();
    console.log("refill");
    await report;`);
  assert.equal(r.ok, true, r.error?.message || "a copper refill while a read waits on its module");

  r = await run(`const ids = ${JSON.stringify(tracks.slice(1, 3))};
    return Promise.all(ids.map((id, n) => api.transaction("Move " + n, async tx => {
      for (let i = 0; i <= n; i++) await api.selection.get();
      tx.move(id, 1, 0);
    })));`);
  assert.deepEqual(r.value.map(t => t.applied), [1, 1], "overlapping transactions both apply");

  // The script doubles the width it read; the user sets 0.77 meanwhile.
  r = await run(`const id = ${JSON.stringify(tracks[4])};
    return api.transaction("Double", async tx => {
      const seen = (await api.items.get(id)).width;
      console.log("widen " + id);
      await api.selection.get();
      tx.update(id, {width: seen * 2});
    });`);
  assert.deepEqual(r.value, {applied: 0, stale: true, result: undefined}, "a user edit while the callback waits refuses the transaction");
  assert.equal(await width(tracks[4]), 0.77);
  r = await run(`return api.transaction("After undo", async tx => {
    console.log("undo");
    await api.selection.get();
    tx.move(${JSON.stringify(tracks[4])}, 1, 0);
  });`);
  assert.deepEqual(r.value, {applied: 0, stale: true, result: undefined}, "an Undo while the callback waits refuses the transaction");
  assert.notEqual(await width(tracks[4]), 0.77, "the Undo took the width back");

  await page.evaluate(id => WaffleNavHost.edit(() => { WaffleNavHost.doc().items.find(i => i.id === id).locked = true; }, "Lock"), tracks[5]);
  const free = await x(tracks[6]);
  r = await run(`return Promise.all([
    api.transaction("Free", async tx => { for (let i = 0; i < 3; i++) await api.selection.get(); tx.move(${JSON.stringify(tracks[6])}, 1, 0); }),
    api.transaction("Locked", async tx => { await api.selection.get(); tx.move(${JSON.stringify(tracks[5])}, 1, 0); })]);`);
  assert.deepEqual(r.value.map(t => [t.applied, !!t.blocked]), [[1, false], [0, true]], "a sibling refused by a lock leaves the other applying");
  assert.equal(await x(tracks[6]), free + 1);

  r = await run("return api.transaction(tx => 42)", {write: false});
  assert.deepEqual(r.value, {applied: 0, result: 42}, "a read-only script's empty transaction returns its result");

  const kept = await x(tracks[3]);
  r = await run(`return api.transaction("Late", async tx => {
    console.log("switch");
    while ((await api.project.info()).name === "Scripts");
    tx.move(${JSON.stringify(tracks[3])}, 1, 0);
  });`, {to: other});
  assert.deepEqual([r.value.applied, r.value.stale], [0, true], "a project switch while the callback waits refuses the transaction");
  await page.evaluate(id => WaffleNavHost.activateProject(id), scripts);
  assert.equal(await x(tracks[3]), kept);
}

async function workspaceWindow(page) {
  const tracks = await page.evaluate(async () => {
    const h = WaffleNavHost, project = Object.assign(WaffleParts.example(), {name: "Main"});
    project.revision = {id: "draft-a", letter: "A", status: "draft"};
    const board = project.documents.find(d => d.kind === "pcb"), id = project.id ||= WaffleUUID.next();
    await WaffleLazy.need(["WaffleExtensions", "WaffleProjectWindowClient", "WaffleProposal"]);
    const main = window.__main = {project, revision: 1,
      // The user edits in the main window; the change reaches this window with its refresh.
      user(edit) { edit(main.project.documents.find(d => d.id === board.id)); main.revision++; },
      refresh: () => WaffleProjectWindowClient.receive({type: "change"}),
      track: id => board.items.find(i => i.id === id), said: []};
    const status = document.getElementById("status");
    new MutationObserver(() => main.said.push(status.textContent)).observe(status, {childList: true, characterData: true, subtree: true});
    globalThis.WaffleHost = {async workspaceWindow({operation, value}) {
      if (operation === "describe") return {writer: false, project: id, window: "second", tab: board.id};
      if (operation === "snapshot") return JSON.parse(JSON.stringify({document: value.document, revision: main.revision, epoch: "main", project: main.project}));
      if (operation !== "command" || value.kind !== "edit") return true;
      const {revision, ops} = value.data;
      const refused = {refused: "The project changed. Review the current tab before editing again."};
      if (revision !== main.revision) return refused;
      try { WaffleProposal.applyChecked(main.project, {format: "atrium-ai", version: 2, tool: "workspace-edit", project: main.project.name, source_sha256: null, ops}, {designators: false, trial: false}); }
      catch { return refused; }
      const receipt = {id: value.data.id, revision: ++main.revision};
      const after = main.afterEdit; main.afterEdit = null; after?.();
      setTimeout(main.refresh, 40);
      if (main.gone) throw Error("The project writer is unavailable.");
      return {...receipt, error: main.unkept};
    }};
    await h.openProject(project, {copy: true, dirty: false});
    await WaffleProjectWindowClient.receive({type: "arrival", tab: board.id});
    if (!WaffleProjectWindowClient.isMirror() || h.currentId() !== board.id) throw Error("not a workspace window");
    return board.items.filter(i => i.kind === "track").map(i => i.id);
  });
  const both = id => page.evaluate(id => [__main.track(id), WaffleNavHost.doc().items.find(i => i.id === id)].map(t => [t.points[0][0], t.width]), id);
  const run = source => page.evaluate(async source => {
    const steps = {
      widen: id => { __main.user(() => { __main.track(id).width = 0.77; }); return __main.refresh(); },
      refill: () => __main.refresh(),
      widenUnseen: id => __main.user(() => { __main.track(id).width = 0.77; }),
      widenHere: id => { __main.afterEdit = () => WaffleNavHost.edit(() => { WaffleNavHost.doc().items.find(i => i.id === id).width = 0.77; }, "Widen"); },
      widenAfterEdit: id => { __main.afterEdit = () => steps.widenUnseen(id); },
      draft: () => { __main.user(() => { __main.project.revision = {id: "draft-b", letter: "B", status: "draft"}; }); return __main.refresh(); }};
    const r = await WaffleExtensions.runScript(source, {timeoutMs: 6000, onLog: (_, text) => { const [what, id] = text.split(" "); steps[what](id); }});
    if (!r.ok) throw Error(r.error.message);
    return r;
  }, source);
  const applied = r => r.value.map(t => t.applied), ids = (...n) => JSON.stringify(n.map(i => tracks[i]));

  // One after the other, each on the design the one before left.
  const [[from]] = await both(tracks[0]);
  let r = await run(`const [id] = ${ids(0)}, out = [];
    for (let n = 0; n < 3; n++) {
      const at = (await api.items.get(id)).points[0][0];
      out.push(await api.transaction("Move " + n, tx => tx.update(id, {points: [[at + 1, 0], [at + 1, 5]]})));
    }
    return out;`);
  assert.deepEqual((await both(tracks[0])).map(t => t[0]), [from + 3, from + 3], "a script's second and third edits apply in a workspace window");
  assert.deepEqual([applied(r), r.transactions, r.undoSteps], [[1, 1, 1], 3, 3], "each is a step of the main window's");

  // Overlapping, on separate tracks and on the same one.
  const [[second]] = await both(tracks[1]);
  r = await run(`const [a, b] = ${ids(1, 2)};
    return Promise.all([a, b, a].map((id, n) => api.transaction("Move " + n, async tx => { await api.selection.get(); tx.move(id, 1, 0); })));`);
  assert.deepEqual(applied(r), [1, 1, 1], "overlapping transactions all apply");
  assert.equal((await both(tracks[1]))[0][0], second + 2);

  const double = (id, step) => `return api.transaction("Double", async tx => {
      const seen = (await api.items.get(${JSON.stringify(id)})).width;
      console.log(${JSON.stringify(step + " " + id)});
      for (let i = 0; i < 40; i++) await api.selection.get();
      await new Promise(resolve => setTimeout(resolve, 200));
      tx.update(${JSON.stringify(id)}, {width: seen * 2});
    });`;
  r = await run(double(tracks[3], "widen"));
  assert.deepEqual([r.value.applied, r.value.stale], [0, true], "an edit from another window while the callback waits refuses the transaction");
  assert.deepEqual((await both(tracks[3])).map(t => t[1]), [0.77, 0.77], "the user's width stays");
  r = await run(double(tracks[4], "widenUnseen"));
  assert.deepEqual([r.value.applied, r.value.blocked, r.transactions], [0, true, 0], "an edit this window has not seen yet: the main window refuses the transaction, and the script is told");
  assert.equal((await both(tracks[4]))[0][1], 0.77);
  await page.evaluate(() => __main.refresh());

  // The user's edit lands between the script's first edit and the refresh that shows it.
  r = await run(`const [a, b] = ${ids(5, 6)}, seen = (await api.items.get(b)).width;
    console.log("widenAfterEdit " + b);
    return Promise.all([
      api.transaction("First", tx => tx.move(a, 1, 0)),
      api.transaction("Second", async tx => { await api.selection.get(); tx.update(b, {width: seen * 2}); })]);`);
  assert.deepEqual(r.value.map(t => [t.applied, !!t.stale]), [[1, false], [0, true]], "a refresh that also holds a user's edit refuses the overlapping transaction");
  assert.deepEqual((await both(tracks[6])).map(t => t[1]), [0.77, 0.77]);

  // A refill in the main window refreshes this one at the same authored revision, as a refill in one window leaves it.
  r = await run(`const [id] = ${ids(0)}, before = (await api.items.get(id)).points[0][0];
    const moved = await api.transaction("Move", async tx => {
      console.log("refill");
      await new Promise(resolve => setTimeout(resolve, 200));
      tx.move(id, 1, 0);
    });
    return {applied: moved.applied, by: (await api.items.get(id)).points[0][0] - before};`);
  assert.deepEqual(r.value, {applied: 1, by: 1}, "a copper refill while the callback waits leaves the transaction current");

  // Two quick edits of one field: the second replaces a width that is no longer there, so it is refused and says why.
  // (What the status line says is noted as it comes: with a host, a page from disk cannot start its workers, and says so there too.)
  await page.evaluate(() => { __main.said = []; });
  assert.deepEqual(await page.evaluate(id => [0.6, 0.9].map(width =>
    WaffleNavHost.edit(() => { WaffleNavHost.doc().items.find(i => i.id === id).width = width; }, "Widen")), tracks[6]), [true, true]);
  await page.waitForFunction(id => WaffleNavHost.doc().items.find(i => i.id === id).width === 0.6, tracks[6]);
  assert.match((await page.evaluate(() => __main.said)).join("\n"), /Review the current tab/);
  // The user edits in this window while the script's first edit is on its way: it waits for that one and is made, and
  // the script's open transaction stops.
  r = await run(`const [a, b] = ${ids(5, 6)};
    console.log("widenHere " + b);
    return Promise.all([
      api.transaction("First", tx => tx.move(a, 1, 0)),
      api.transaction("Second", async tx => { await new Promise(resolve => setTimeout(resolve, 200)); tx.move(b, 1, 0); })]);`);
  assert.deepEqual(r.value.map(t => [t.applied, !!t.stale]), [[1, false], [0, true]], "a user's edit in this window stops the script's open transaction");
  assert.deepEqual((await both(tracks[6])).map(t => t[1]), [0.77, 0.77], "the user's edit is made");

  // An edit the main window made is reported as made when it could not be kept for recovery, and as unknown when no
  // answer came; the refresh shows either.
  const [[place]] = await both(tracks[0]);
  for (const [state, expected] of [[{unkept: "The recovery store is full."}, {applied: 1, error: "The recovery store is full."}], [{gone: true}, {applied: null, unknown: true, error: "The project writer is unavailable."}]]) {
    await page.evaluate(state => Object.assign(__main, {unkept: undefined, gone: false}, state), state);
    r = await run(`const {applied, unknown, error} = await api.transaction("Move", tx => tx.move(${JSON.stringify(tracks[0])}, 1, 0)); return {applied, error, ...(unknown && {unknown})};`);
    assert.deepEqual(r.value, expected);
    await page.waitForTimeout(150);
  }
  await page.evaluate(() => { __main.gone = false; });
  assert.deepEqual((await both(tracks[0])).map(t => t[0]), [place + 2, place + 2]);

  // An extension keeps its worker and its write permission through its own edits and other windows' edits.
  const id = "test.mirror", installing = page.evaluate(id => WaffleExtensions.install({
    "waffle-extension.json": JSON.stringify({id, name: "Mirror", version: "1.0.0", apiVersion: 1, main: "main.js",
      permissions: ["read:project", "ui:command", "write:edits"], activationEvents: ["onCommand:mirror.move"]}),
    "main.js": `let runs = 0;
      exports.activate = api => api.commands.register("mirror.move", async (id, times) => {
        const applied = [];
        for (let n = 0; n < times; n++) applied.push((await api.transaction("Move", tx => tx.move(id, 1, 0))).applied);
        return {run: ++runs, applied};
      });`}).then(() => true), id);
  await page.getByRole("button", {name: "Install", exact: true}).click();
  await installing;
  await page.evaluate(id => WaffleExtensions.grant(id, "write:edits", true), id);
  const move = times => page.evaluate(([id, times]) => WaffleExtensions.execute("mirror.move", id, times), [tracks[7], times]);
  const canWrite = () => page.evaluate(id => WaffleExtensions.permissions(id).live["write:edits"], id);
  assert.deepEqual(await move(2), {run: 1, applied: [1, 1]}, "an extension's second edit applies");
  await page.evaluate(id => { __main.user(() => { __main.track(id).width = 0.5; }); return __main.refresh(); }, tracks[8]);
  assert.deepEqual(await move(1), {run: 2, applied: [1]}, "its next command runs in the same worker");
  assert.equal(await canWrite(), true, "it may still write to this project without asking");

  // The permission prompt stays valid while another window edits something else.
  await page.evaluate(id => WaffleExtensions.grant(id, "write:edits", null), id);
  const asked = move(1);
  const allow = page.getByRole("button", {name: "Allow for this project"});
  await allow.waitFor();
  await page.evaluate(id => { __main.user(() => { __main.track(id).width = 0.6; }); return __main.refresh(); }, tracks[8]);
  await allow.click();
  assert.deepEqual(await asked, {run: 3, applied: [1]}, "the answer applies to the refreshed project");

  // Another draft in the main window still ends the script's binding, and the extension starts again for it.
  r = await run(`return api.transaction("Late", async tx => {
      console.log("draft");
      await new Promise(resolve => setTimeout(resolve, 200));
      tx.move(${JSON.stringify(tracks[7])}, 1, 0);
    });`);
  assert.deepEqual([r.value.applied, r.value.stale], [0, true], "a draft switch in the main window refuses the transaction");
  assert.deepEqual(await move(1), {run: 1, applied: [1]}, "a new worker serves the new draft");
}

module.exports = async function scriptTransactions(browser) {
  await editor(browser, ownWindow);
  await editor(browser, workspaceWindow);
  console.log("PASS script transactions survive a copper refill and overlap; a user edit, an Undo or a project switch underneath refuses them; in a workspace window every edit of a script or an extension applies after the last one's refresh");
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, module.exports, error => {console.error(error); process.exitCode = 1;});
