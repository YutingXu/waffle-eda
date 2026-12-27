"use strict";
// Long work of scripts and extensions in the real editor: an engine call answers from a worker while the window keeps
// drawing, though it takes longer than the script's limit, and Stop ends it; an extension's declared job
// (contributes.jobs) runs in its sandbox, shows its progress with Cancel, and Cancel ends it. Nothing is left open.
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

module.exports = async function engineCalls(browser) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(30000);
  try {
    await page.addInitScript(() => {if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));});
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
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
    const long = go(2000), bar = page.getByRole("dialog", {name: "Counts", exact: true});
    await bar.getByText("Counting tracks").first().waitFor();
    await bar.getByRole("button", {name: "Cancel", exact: true}).click();
    assert.equal((await long).error, "Cancelled.");
    await bar.waitFor({state: "detached"});
    assert.deepEqual(await open(), [], "after Cancel");
    assert.deepEqual(errors, []);
    console.log("PASS engine calls and declared jobs in the editor: " + Math.round(checked.ms) + " ms of rule check held the window for at most " + Math.round(checked.held) + " ms; Stop and Cancel end the work");
  } finally {
    await page.close();
  }
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, module.exports, error => {console.error(error); process.exitCode = 1;});
