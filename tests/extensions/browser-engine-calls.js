"use strict";
// Long work of scripts and extensions in the real editor: an engine call answers from a worker while the window keeps
// drawing, though it takes longer than the script's limit, and Stop ends it; an extension's declared job
// (contributes.jobs) runs in its sandbox, shows its progress with Cancel, and Cancel ends it. Nothing is left open.
// An edit followed by a check answers though the copper refill lands meanwhile, and the first call in a fresh page
// answers as one with every module loaded.
// Run: node tests/extensions/browser-engine-calls.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

const JOB = {id: "count", title: "Counting", entry: "count.js", input: {tracks: ["items.list", {kind: "track", fields: ["id"]}]}, progress: true};
const PACKAGE = {"waffle-extension.json": JSON.stringify({id: "test.counts", name: "Counts", version: "1.0.0", apiVersion: 1, main: "main.js", timeoutMs: 1000,
  permissions: ["read:project", "ui:command"], activationEvents: ["onCommand:test.counts.go"], contributes: {commands: [{command: "test.counts.go", title: "Count"}], jobs: [JOB]}}),
  "main.js": `exports.activate = api => { api.commands.register("test.counts.go", steps => api.jobs.run("count", {steps})); };`,
  "count.js": `exports.run = async ({tracks, args}, {progress}) => {
    for (let i = 0; i < args.steps; i++) { progress({done: i, total: args.steps, label: "Counting tracks"}); await new Promise(give => setTimeout(give, 50)); }
    return {tracks: tracks.length};
  };`};

async function editor(browser, errors) {
  const page = await browser.newPage();
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(30000);
  await page.addInitScript(() => {if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));});
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  return page;
}

// Each call first in a fresh page, for a board that was never shown, and again once every module that it can use is there.
const FIRST = {bom: "api.bom()", drc: "api.drc({doc: board, rules})", erc: "api.erc()", connectivity: "api.query.connectivity(board)", length: "api.length({doc: board})",
  channel: "api.simulation.channel('VIN', {doc: board, neighbours: 2})", outputs: "api.outputs.build({doc: board})", autoplace: "api.autoplace({doc: board, dryRun: true})",
  routePlan: "api.routePlan({doc: board, dryRun: true})", planes: "api.planes({doc: board, dryRun: true})"};
async function firstCalls(browser) {
  for (const [name, call] of Object.entries(FIRST)) {
    const errors = [], page = await editor(browser, errors);
    try {
      const r = await page.evaluate(async ([name, call]) => {
        const h = WaffleNavHost, L = WaffleLazy;
        await h.openProject(WaffleParts.example(), {copy: true, dirty: false, forceNewSlot: true});
        await h.selectDocument(h.project().documents.find(d => d.kind !== "pcb").id);
        await L.need("WaffleExtensions");
        const drc = !!globalThis.WaffleDRC, project = h.project(), board = project.documents.find(d => d.kind === "pcb");
        let rules = null;
        if (name === "drc") { // a rule of each type, as a new one is
          await L.need("WaffleRules");
          const all = WaffleRules.stored(board, project), {scope} = all.list[0];
          rules = {...all, list: Object.entries(WaffleRules.types).map(([type, {two, fields = []}]) => ({id: "all" + type, type, name: type, comment: "", enabled: true, priority: 1, scope, ...(two && {scope2: scope}),
            ...Object.fromEntries(fields.filter(f => !f.info && f.def != null).map(f => [f.key, f.def])), ...(type === "viaCount" && {max: 0})}))};
        }
        const ask = async () => {
          const r = await WaffleExtensions.runScript("const board = " + JSON.stringify(board.id) + ", rules = " + JSON.stringify(rules) + "; return await " + call + ";", {timeoutMs: 20000});
          return JSON.stringify(r.ok ? r.value : r.error.message, (k, v) => k === "ms" || /Ms$/.test(k) ? undefined : v).replace(/\d\d:\d\d(:\d\d)?(\.\d+Z)?/g, "now");
        };
        const first = await ask();
        await L.need(["WaffleRules", "WaffleDRC", "WaffleBOM", "WaffleERC", "WaffleAutoplace", "WaffleRoutePlanner", "WafflePlanePlanner", "WaffleViaStubs", "WaffleFabOutputs"].filter(n => L.modules().includes(n)));
        await L.need(WaffleRules.modulesFor({list: Object.keys(WaffleRules.types).map(type => ({type, scope: "xsignal"}))}));
        const loaded = await ask();
        return {drc, first, loaded};
      }, [name, call]);
      assert.equal(r.drc, false, name + ": no check has loaded its modules yet");
      assert.ok(r.first.length > 100, name + ": " + r.first);
      assert.equal(r.first, r.loaded, name + ": the first call answers as any other");
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
}

module.exports = async function engineCalls(browser) {
  const errors = [], page = await editor(browser, errors);
  try {
    // A board whose rule check takes a while: rows of close tracks of two nets.
    await page.evaluate(async () => {
      const h = WaffleNavHost, project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), tracks = board.items.filter(i => i.kind === "track"), nets = [...new Set(tracks.map(t => t.net))];
      for (let i = 0; i < 12000; i++) {
        const x = 200 + (i % 100) * 3, y = Math.floor(i / 100) * 0.25;
        board.items.push({id: "row" + i, kind: "track", layer: tracks[0].layer, net: nets[i % nets.length], width: 0.2, points: [[x, y], [x + 2.5, y + 0.1]]});
      }
      await h.openProject(project, {copy: true, dirty: false, forceNewSlot: true});
      await h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id);
      await WaffleLazy.need(["WaffleExtensions", "WaffleAPICalls", "WaffleRules"]);
      globalThis.__beat = {most: 0, last: 0};
      setInterval(() => { const at = performance.now(), b = globalThis.__beat; if (b.last) b.most = Math.max(b.most, at - b.last); b.last = at; }, 10);
    });
    const open = () => page.evaluate(() => WaffleTrace.openSpans().map(s => s.name));

    const checked = await page.evaluate(async () => {
      // The editor's own first look at this board ends first, and the modules load.
      await WaffleExtensions.runScript("await api.drc({limit: 1});");
      WaffleNavHost.edit(() => { WaffleNavHost.doc().items.at(-1).width = 0.22; }, "Widen");
      await new Promise(give => setTimeout(give, 1500));
      Object.assign(__beat, {most: 0, last: 0});
      const from = performance.now(), r = await WaffleExtensions.runScript("const r = await api.drc({limit: 5}); return r.violations.length;", {timeoutMs: 250});
      return {ok: r.ok, value: r.value, error: r.error?.message, ms: performance.now() - from, held: __beat.most};
    });
    assert.deepEqual([checked.ok, checked.value > 0], [true, true], checked.error);
    assert.ok(checked.ms > 250, "the engine takes longer than the script's limit: " + checked.ms);
    assert.ok(checked.held < checked.ms / 4, "the window stays free: " + JSON.stringify(checked));

    const stopped = await page.evaluate(async () => {
      WaffleNavHost.edit(() => { WaffleNavHost.doc().items.at(-1).width = 0.21; }, "Widen");
      const run = WaffleExtensions.runScript("return await api.drc();", {timeoutMs: 250});
      while (!WaffleTrace.openSpans().some(s => s.name === "api.drc" && s.type === "request")) await new Promise(give => setTimeout(give, 5));
      const from = performance.now(); WaffleExtensions.stopScripts();
      const r = await run;
      return {ok: r.ok, ms: performance.now() - from};
    });
    assert.equal(stopped.ok, false); assert.ok(stopped.ms < 1000, "Stop ends it at once: " + stopped.ms);
    assert.deepEqual(await open(), [], "after Stop");

    // An edit, and a check at once: the refill of the board's copper lands while the design is sent, and is in the answer.
    const poured = await page.evaluate(async () => {
      const h = WaffleNavHost, P = await WaffleLazy.need("WafflePolygonPour"), defs = () => new Map(h.project().library.map(d => [d.id, d])), area = [[195, -5], [505, -5], [505, 40], [195, 40]];
      h.edit(() => { h.doc().items.push(...["Top", "Bottom"].map((layer, pourIndex) => P.make(area, {net: "GND", layer, pourIndex}))); P.apply(h.doc(), defs(), {project: h.project()}); }, "Pour");
      await new Promise(give => setTimeout(give, 2500));
      const answers = []; let landed = 0;
      for (let k = 0; k < 4; k++) {
        const from = [h.authoredRevision(), h.revision()];
        const r = await WaffleExtensions.runScript("const e = await api.transaction('Widen', t => t.update('row" + (6000 + k) + "', {width: " + (0.21 + k / 100) + "})); return e.applied + ' edit, ' + typeof (await api.drc({limit: 1})).total;", {timeoutMs: 20000, write: true});
        answers.push(r.ok ? r.value : r.error.message);
        if (h.revision() - from[1] > h.authoredRevision() - from[0]) landed++;
        await new Promise(give => setTimeout(give, 1000));
      }
      return {answers, landed};
    });
    assert.deepEqual(poured.answers, Array(4).fill("1 edit, number")); assert.ok(poured.landed > 0, "a refill landed while a check worked");
    assert.deepEqual(await open(), [], "after the refills");

    // The user opens another board while the engine works: the edit goes to the board it was asked for, and Undo takes it back.
    const moved = await page.evaluate(async () => {
      const h = WaffleNavHost, project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), other = {...Waffle.clone(board), id: Waffle.id(), name: "Other board"};
      board.items = board.items.filter(i => i.kind !== "track" && i.kind !== "via");
      for (const item of other.items) item.id = Waffle.id();
      project.documents.push(other);
      await h.openProject(project, {copy: true, dirty: false, forceNewSlot: true});
      const [asked, shown] = h.project().documents.filter(d => d.kind === "pcb").map(d => d.id), items = id => JSON.stringify(h.project().documents.find(d => d.id === id).items);
      await h.selectDocument(asked);
      const before = [items(asked), items(shown)], run = WaffleExtensions.runScript("return await api.fanout();", {write: true});
      while (!WaffleTrace.openSpans().some(s => s.name === "api.fanout" && s.type === "request")) await new Promise(give => setTimeout(give, 1));
      await h.selectDocument(shown);
      const front = h.doc().id === shown, r = await run, after = [items(asked), items(shown)];
      h.act("undo");
      return {front, ok: r.ok, applied: r.value?.applied, error: r.error?.message || JSON.stringify(r.value), changed: after.map((x, k) => x !== before[k]), undone: items(asked) === before[0]};
    });
    assert.deepEqual([moved.front, moved.ok, moved.applied > 0, moved.changed, moved.undone], [true, true, true, [true, false], true], JSON.stringify(moved));
    assert.deepEqual(await open(), [], "after the edit");

    const installing = page.evaluate(async files => { await WaffleExtensions.install(files); }, PACKAGE);
    await page.getByRole("dialog", {name: "Install Counts?", exact: true}).getByRole("button", {name: "Install", exact: true}).click();
    await installing;
    const go = steps => page.evaluate(steps => WaffleExtensions.execute("test.counts.go", steps).then(value => ({value}), error => ({error: error.message})), steps);
    assert.deepEqual(Object.keys((await go(2)).value), ["tracks"]);
    // Its progress is in the status bar: nothing for a second, then a spinner, from three seconds the bar and Cancel. It
    // takes no keyboard from what the user does, and no dialog opens.
    await page.evaluate(() => { const i = document.createElement("input"); i.id = "typed"; document.body.append(i); i.focus(); });
    const from = Date.now(), long = go(2000), bar = page.locator(".statusbar"), dialogs = () => page.locator("dialog[open]").count(), at = {}, opened = await dialogs();
    await page.keyboard.type("a");
    await bar.locator(".ui-spinner").waitFor(); at.spinner = Date.now() - from;
    assert.equal(await bar.getByText("Counts: Counting tracks…").first().isVisible(), true);
    await bar.locator(".ui-progress-row").waitFor(); at.bar = Date.now() - from;
    assert.ok(at.spinner > 800 && at.spinner < 1900 && at.bar > 2800 && at.bar < 3900, JSON.stringify(at));
    await page.keyboard.press("Space"); await page.keyboard.type("b");
    assert.equal(await page.evaluate(() => document.activeElement.value), "a b", "typing goes on where it was");
    assert.equal(await dialogs(), opened, "no dialog");
    if (process.env.SHOT) await page.screenshot({path: process.env.SHOT});
    await bar.getByRole("button", {name: "Cancel", exact: true}).click();
    assert.equal((await long).error, "Cancelled.");
    await bar.locator(".ui-progress-row").waitFor({state: "detached"});
    // Two concurrent jobs with long labels fit cleanly at 1024, 1280 and 1440 px without pushing Cancel offscreen.
    const pairPkg = {"waffle-extension.json": JSON.stringify({id: "test.bar2", name: "LongBar", version: "1.0.0", apiVersion: 1, main: "main.js", timeoutMs: 2000,
      permissions: ["ui:command"], activationEvents: ["onCommand:test.bar2.go"], contributes: {commands: [{command: "test.bar2.go", title: "Go"}],
        jobs: [0, 1].map(i => ({id: "m" + i, title: "Counting " + i, entry: "w.js", progress: true}))}}),
      "main.js": `exports.activate = api => { api.commands.register("test.bar2.go", () => Promise.all([0, 1].map(i => api.jobs.run("m" + i).catch(() => 0)))); };`,
      "w.js": `exports.run = async (_, {progress}) => { for (let i = 0; i < 90; i++) { progress({done: i, total: 90, label: "Counting tracks with a long long long long name " + i}); await new Promise(g => setTimeout(g, 100)); } return 1; };`};
    const installing2 = page.evaluate(async files => { await WaffleExtensions.install(files); }, pairPkg);
    await page.getByRole("dialog", {name: "Install LongBar?", exact: true}).getByRole("button", {name: "Install", exact: true}).click();
    await installing2;
    const both = page.evaluate(() => WaffleExtensions.execute("test.bar2.go").catch(() => 0));
    await page.waitForFunction(() => document.querySelectorAll(".statusbar .ui-foot-job").length === 2);
    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({width, height: 720});
      const fit = await page.evaluate(() => ({wide: document.documentElement.scrollWidth - innerWidth, barWide: document.querySelector(".statusbar").scrollWidth - document.querySelector(".statusbar").clientWidth,
        cancels: [...document.querySelectorAll(".statusbar button")].filter(b => b.textContent === "Cancel").map(b => b.getBoundingClientRect().right <= innerWidth)}));
      assert.deepEqual(fit, {wide: 0, barWide: 0, cancels: [true, true]}, "two jobs fit at " + width + " px: " + JSON.stringify(fit));
    }
    while (await bar.getByRole("button", {name: "Cancel", exact: true}).count()) await bar.getByRole("button", {name: "Cancel", exact: true}).first().click();
    await both;
    await bar.locator(".ui-progress-row").waitFor({state: "detached"});
    assert.deepEqual(await open(), [], "after Cancel");
    assert.deepEqual(errors, []);
    console.log("PASS engine calls and declared jobs in the editor: " + Math.round(checked.ms) + " ms of rule check held the window for at most " + Math.round(checked.held) + " ms; Stop and Cancel end the work");
  } finally {
    await page.close();
  }
  await firstCalls(browser);
  console.log("PASS each engine call first in a fresh page: " + Object.keys(FIRST).join(", "));
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, module.exports, error => {console.error(error); process.exitCode = 1;});
