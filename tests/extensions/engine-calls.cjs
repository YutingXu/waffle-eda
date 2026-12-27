"use strict";
// The engine calls of WaffleAPI in the background (api-calls.js, engine-calls.js), from the packaged worker on a real
// thread: each answers what the same call answers without a page, the window stays free, an extension's own time limit
// stands still meanwhile, and whatever ends the extension or leaves the project ends the engine too.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), path = require("node:path");
const threads = require("../support/worker-threads.cjs"), {realmWorker} = require("./extension-realm.js"), {appFile} = require("../support/app-source-paths.cjs");
const app = path.join(__dirname, "../../app/");
require(app + "translator-worker-modules.js"); require(app + "worker-source.js");
const ALL = WaffleTranslatorWorkerModules.design;
for (const name of ALL) require(app + name);
for (const name of ["shell/loader-workers/worker-pool.js", "packages/library/parts.js", "kernel/runtime/project-session.js"]) require(app + name);
globalThis.WaffleBuiltinExtensionManifests = [];
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WafflePref = {get: (key, fallback) => fallback};

// The worker's rule check first works for so long, as on a large board. 0: as it is.
let BUSY = 0;
const slow = ms => `{ let real; Object.defineProperty(globalThis, "WaffleRules", {configurable: true, get: () => real, set(v) {
  real = Object.freeze({...v, checkBoard(...a) { const t = Date.now(); while (Date.now() - t < ${ms}); return v.checkBoard(...a); }}); }}); }\n`;
const page = threads.install({prepare: text => BUSY ? slow(BUSY) + text : text});
for (const name of ["shell/loader-workers/job-host.js", "packages/translator-worker/import-worker-client.js", "packages/translator-worker/translator-jobs.js", "shell/project-io-staging/design-session.js", "shell/extension-host/engine-calls.js",
  "kernel/runtime/atrium-api.js", "kernel/runtime/extension-host-worker.js"]) require(app + name);
// Without a page, as MCP and the command line have it: straight through.
const headless = project => WaffleAPI.headless(Waffle.clone(project), {extension: {id: "test.calls", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api;

const listeners = new Map();
let project = WaffleParts.example(), epoch = 1, revision = 0;
const board = project.documents.find(d => d.kind === "pcb").id;
let front = board; // the document in front
const editor = {
  project: () => project, activeProjectId: () => "session", session: () => ({projectEpoch: epoch}), projectEpoch: () => epoch, revision: () => revision, authoredRevision: () => revision, afterWorkspaceGesture: copy => copy(),
  doc: () => project.documents.find(d => d.id === front), currentId: () => front, documentId: () => front, folderProject: () => undefined, selection: () => new Set(), select() {},
  capture: o => WaffleProjectSession.capture(editor, o), edit(fn) { fn(); revision++; }, amend(fn) { fn(); revision++; }, info() {}, activate() {}, runAction() {}, exportFile: () => true, locate() {},
  on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); return () => listeners.get(event).delete(fn); }
};
globalThis.WaffleNavHost = editor;
const emit = event => { for (const fn of [...listeners.get(event) || []]) fn(); };
globalThis.WaffleLazy = {need: async names => Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names], loadedFiles: () => ALL, modules: () => [], register() {}};
require(appFile("extensions.js")); require(appFile("extension-page.js"));
const X = WaffleExtensions, T = WaffleTrace, wait = ms => new Promise(give => setTimeout(give, ms));
// Ids that a call makes are new each time: they are compared by their order, and a digest that covers them is left out.
function plain(x) {
  const ids = new Map();
  return JSON.stringify(x, (k, v) => k === "ms" || /Ms$|^time$|^created|^contours$/.test(k) ? undefined : v)?.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => { if (!ids.has(id)) ids.set(id, "id" + ids.size); return ids.get(id); })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/g, "now");
}
const quiet = what => { assert.deepEqual(T.openSpans(), [], what + ": nothing is left open"); assert.equal(page.alive(), 0, what + ": no worker is left"); };
// The longest time that the window could not answer.
function watchWindow() {
  let last = Date.now(), gap = 0;
  const timer = setInterval(() => { const now = Date.now(); gap = Math.max(gap, now - last); last = now; }, 5);
  return () => { clearInterval(timer); return Math.max(gap, Date.now() - last); };
}

require("../support/async-suite.cjs")(async () => {
  // ---- each call, in the worker and straight through
  {
    const net = headless(project).nets.list({doc: board}).find(n => n.name !== "GND").name;
    const core = WaffleAPI.create(editor, {extension: {id: "test.calls", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, approve: () => false,
      engines: (method, input) => { asked.push(method); return WaffleEngineCalls.run(method, input).done; }});
    const asked = [], calls = {
      bom: a => a.bom(), drc: a => a.drc({doc: board}), "drc.some": a => a.drc({doc: board, types: ["clearance"], limit: 3}), erc: a => a.erc(), length: a => a.length({doc: board}),
      "query.connectivity": a => a.query.connectivity(board), "simulation.channel": a => a.simulation.channel(net, {doc: board}), "outputs.build": a => a.outputs.build({doc: board}),
      "outputs.gerber": a => a.outputs.gerber({doc: board}), "outputs.drill": a => a.outputs.drill({doc: board}), "annotate.apply": a => a.annotate.apply(),
      pour: a => a.pour({doc: board}), route: a => a.route({doc: board}), fanout: a => a.fanout({doc: board}), autoplace: a => a.autoplace({doc: board, dryRun: true}),
      routePlan: a => a.routePlan({doc: board, dryRun: true}), planes: a => a.planes({doc: board, dryRun: true}), "rules.query": a => a.rules.query("clearance", {doc: board, net: "GND"}),
      "annotate.plan": a => a.annotate(), stackup: a => a.stackup({doc: board})
    };
    for (const [name, call] of Object.entries(calls)) {
      const now = async a => { try { return await call(a); } catch (error) { return {error: error.message}; } };
      const there = await now(core.api), here = await now(headless(project));
      // Nobody approves here, so an edit says only that it was not made: the proposals are compared below.
      if (there && "applied" in there) for (const x of [there, here]) for (const k of ["applied", "transaction", "rejected", "revision", "declined"]) delete x[k];
      assert.equal(plain(there), plain(here), name + ": the worker's answer is the answer without a page");
      assert.ok(!there?.error, name + ": " + there?.error);
    }
    const started = page.started.length;
    assert.equal(started, 1, "one worker answered them all");
    for (const method of ["annotate.plan", "rules.query", "stackup"]) assert.ok(!asked.includes(method), method + " reads what the window has ready");
    assert.deepEqual([...new Set(asked)].sort(), ["annotate.apply", "autoplace", "bom", "drc", "erc", "fanout", "length", "outputs.build", "outputs.drill", "outputs.gerber", "planes", "pour", "query.connectivity", "route", "routePlan", "simulation.channel"]);
    // What an edit proposes, from the worker and here, for a board with everything still to do.
    const routed = project, bare = Waffle.clone(project);
    for (const d of bare.documents) {
      if (d.kind === "pcb") d.items = d.items.filter(i => !["track", "via"].includes(i.kind));
      else for (const i of d.items) if (i.kind === "part") i.ref = i.ref.replace(/\d+$/, "?");
    }
    project = bare; revision++;
    for (const [method, options] of [["pour", {}], ["fanout", {}], ["route", {}], ["annotate.apply", {}], ["autoplace", {}], ["planes", {}]]) {
      const input = {document: method === "annotate.apply" ? null : board, options, tool: "test.calls"}, call = WaffleAPICalls.find(method);
      await call.ready?.(globalThis[call.engine], {project, doc: editor.doc()}, options);
      const there = (await WaffleEngineCalls.run(method, input).done), here = WaffleJobs.runNow("api." + method, {...input, project: Waffle.clone(project)});
      const made = x => plain({...x, proposal: x.proposal?.ops});
      assert.equal(made(there), made(here), method + ": the same proposal");
      assert.ok(there.proposal?.ops.length, method + ": it proposes something");
    }
    // The user opens another board while the engine works: the edit goes to the board it was asked for.
    {
      const other = Object.assign(Waffle.clone(editor.doc()), {id: Waffle.id(), name: "Other board"});
      for (const item of other.items) item.id = Waffle.id();
      Waffle.validate({...project, documents: [...project.documents, other]});
      project.documents.push(other); revision++;
      const writer = WaffleAPI.create(editor, {extension: {id: "test.writes", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, engines: (method, input) => WaffleEngineCalls.run(method, input).done});
      for (const method of ["fanout", "autoplace"]) {
        const items = id => JSON.stringify(project.documents.find(d => d.id === id).items), asked = items(board), shown = items(other.id);
        const made = writer.api[method]();
        for (let i = 0; i < 400 && !T.openSpans().some(s => s.name === "api." + method && s.type === "request"); i++) await wait(5);
        assert.ok(T.openSpans().some(s => s.name === "api." + method), method + ": the engine is at work");
        front = other.id;
        const answer = await made;
        assert.ok(answer.applied > 0, method + ": the edit is made: " + JSON.stringify(answer).slice(0, 200));
        assert.notEqual(items(board), asked, method + ": the board it was asked for changed");
        assert.equal(items(other.id), shown, method + ": the board now in front did not");
        front = board;
      }
    }
    project = routed; revision++;
    // After an edit the worker gets the design again.
    editor.edit(() => { editor.doc().name = "Renamed"; });
    assert.equal((await core.api.simulation.channel(net, {doc: board})).doc.name, "Renamed", "the worker's copy follows an edit");
    assert.deepEqual(T.openSpans(), [], "the calls: nothing is left open");
    const late = core.api.erc();
    for (let i = 0; i < 400 && !T.openSpans().some(s => s.name === "api.erc" && s.type === "request"); i++) await wait(5);
    editor.edit(() => { editor.doc().name = "Renamed again"; });
    await assert.rejects(late, /The design changed while preparing the request/, "an answer about the design before an edit is refused");
    epoch++; // another project
    const left = [core.api.erc(), core.api.bom()].map(call => call.then(() => "answered", error => error.message));
    await wait(0); epoch++; emit("replace");
    for (const message of await Promise.all(left)) assert.match(message, /The design changed while preparing the request/, "leaving the project refuses the answers");
    await wait(20);
    quiet("after the project was left");
  }

  // ---- a time limit, Stop, and the project's end while an engine works
  BUSY = 1500;
  X.attach(editor, {createWorker: realmWorker, consent: r => r.kind === "install" ? Object.fromEntries(r.permissions.map(p => [p, true])) : "always", heartbeatMs: 100});
  const install = (id, main, timeoutMs) => X.install({"main.js": main, "waffle-extension.json": JSON.stringify({id, name: id, version: "1.0.0", apiVersion: 1, main: "main.js", timeoutMs,
    permissions: ["read:project", "ui:command"], contributes: {commands: [{command: id + ".go", title: "Go"}]}, activationEvents: ["onCommand:" + id + ".go"]})});
  const call = after => `exports.activate = api => { api.commands.register(api.id + ".go", async () => { const r = await api.drc(); ${after} return r.violations.length; }); };`;
  const main = (id, after = "") => call(after).replace("api.id", JSON.stringify(id));
  await install("test.long", main("test.long"), 300);
  const entry = id => X.list().find(e => e.id === id);
  {
    const longest = watchWindow(), from = Date.now(), found = await X.execute("test.long.go"), took = Date.now() - from, gap = longest();
    assert.ok(took >= BUSY, "the engine took " + took + " ms");
    assert.equal(found, headless(project).drc().violations.length);
    assert.ok(gap < BUSY / 2, "the window answered all the while, " + gap + " ms at the most");
    assert.equal(entry("test.long").status, "active", "an engine's time is no overrun of the extension");
    assert.ok(!X.logs("test.long").some(l => /exceeded/.test(l.text)));
  }
  // Its own time still counts, before the engine and after it.
  await install("test.over", main("test.over", "await new Promise(() => {});"), 300);
  await assert.rejects(X.execute("test.over.go"), /exceeded its 300 ms time limit/);
  assert.equal(entry("test.over").status, "inactive");
  assert.deepEqual(T.openSpans(), [], "an overrun leaves nothing open");

  const ways = {
    "Stop All": () => X.stopAll(), "Esc three times": () => X.pauseAll(), "disabling the extension": () => X.setEnabled("test.long", false),
    "leaving the project": () => { epoch++; emit("replace"); }
  };
  for (const [name, stop] of Object.entries(ways)) {
    editor.edit(() => {}); // a new design, so a new worker
    const outcome = X.execute("test.long.go").then(() => "finished", error => error.message);
    for (let i = 0; i < 400 && !T.openSpans().some(s => s.name === "api.drc" && s.type === "request"); i++) await wait(5);
    assert.ok(T.openSpans().some(s => s.name === "api.drc"), name + ": the engine is at work");
    await wait(150);
    const from = Date.now(); stop();
    assert.notEqual(await outcome, "finished", name);
    assert.ok(Date.now() - from < BUSY / 2, name + ": at once, not when the engine is done");
    await wait(20);
    quiet(name);
    X.setSafeMode(false); await X.setEnabled("test.long", true);
  }
  // An answer about a design that changed since is refused.
  {
    const outcome = X.execute("test.long.go").then(() => "finished", error => error.message);
    for (let i = 0; i < 400 && !T.openSpans().some(s => s.name === "api.drc" && s.type === "request"); i++) await wait(5);
    await wait(150);
    editor.edit(() => { editor.doc().name = "Again"; });
    assert.match(await outcome, /The design changed while preparing the request/);
  }
  X.shutdown(); epoch++; emit("replace");
  page.restore();
  console.log("PASS engine calls: the worker's answers are those without a page; the window stays free; every way to stop ends the engine");
});
