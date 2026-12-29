"use strict";
// The engine calls of WaffleAPI in the background (api-calls.js, engine-calls.js), from the packaged worker on a real
// thread: each answers what the same call answers without a page, the window stays free, an extension's own time limit
// stands still meanwhile, and whatever ends the extension or leaves the project ends the engine too. Extensions take
// turns, a copper refill while the design is sent is sent too, and there is never a second worker. What the page keeps up
// to date from edit to edit is answered there, in steps, and a long engine says that it works.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs");
const threads = require("../support/worker-threads.cjs"), {realmWorker} = require("./extension-realm.js"), {appFile} = require("../support/app-source-paths.cjs");
const app = path.join(__dirname, "../../app/");
require(app + "translator-worker-modules.js"); require(app + "worker-source.js");
const ALL = WaffleTranslatorWorkerModules.design;
for (const name of ALL) require(app + name);
for (const name of ["shell/loader-workers/worker-pool.js", "packages/library/parts.js", "kernel/runtime/project-session.js", "kernel/transactions/undo-store.js", "packages/connectivity/connectivity-live.js"]) require(app + name);
globalThis.WaffleBuiltinExtensionManifests = [];
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WafflePref = {get: (key, fallback) => fallback};

// The worker's rule check first works for so long, as on a large board. 0: as it is.
let BUSY = 0;
const slow = ms => `{ let real; Object.defineProperty(globalThis, "WaffleRules", {configurable: true, get: () => real, set(v) {
  real = Object.freeze({...v, checkBoard(...a) { const t = Date.now(); while (Date.now() - t < ${ms}); return v.checkBoard(...a); }}); }}); }\n`;
let together = 0;   // the most workers at once
const page = threads.install({prepare: text => { together = Math.max(together, page.alive() + 1); return BUSY ? slow(BUSY) + text : text; }});
for (const name of ["shell/loader-workers/job-host.js", "packages/translator-worker/import-worker-client.js", "packages/translator-worker/translator-jobs.js", "shell/project-io-staging/design-session.js", "shell/extension-host/turns.js", "shell/extension-host/engine-calls.js", "shell/extension-host/extension-jobs.js",
  "kernel/transactions/commit.js", "kernel/transactions/headless-keeper.js", "kernel/runtime/atrium-api.js", "shell/extension-host/extension-host-worker.js"]) require(app + name);
// Without a page, as MCP and the command line have it: straight through.
const headless = project => WaffleAPI.headless(Waffle.clone(project), {extension: {id: "test.calls", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api;

const listeners = new Map();
let project = WaffleParts.example(), epoch = 1, revision = 0, refills = 0;   // refills: they move the revision and are no edit
const board = project.documents.find(d => d.kind === "pcb").id;
let front = board, defs = null, drag = null; // front: the document in front
const editor = {
  project: () => project, activeProjectId: () => "session", session: () => ({projectEpoch: epoch}), projectEpoch: () => epoch, revision: () => revision + refills, authoredRevision: () => revision, afterWorkspaceGesture: copy => copy(),
  defs: () => { if (defs?.of !== project) defs = {of: project, map: WaffleAPICalls.defsOf(project)}; return defs.map; }, drag: () => drag,
  doc: () => project.documents.find(d => d.id === front), currentId: () => front, documentId: () => front, folderProject: () => undefined, selection: () => new Set(), select() {},
  capture: o => WaffleProjectSession.capture(editor, o), edit(fn) { fn(); revision++; }, amend(fn) { fn(); revision++; }, info() {}, activate() {}, runAction() {}, exportFile: () => true, locate() {},
  on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); return () => listeners.get(event).delete(fn); }
};
globalThis.WaffleNavHost = editor;
const emit = event => { for (const fn of [...listeners.get(event) || []]) fn(); };
globalThis.WaffleLazy = {need: async names => Array.isArray(names) ? names.map(n => globalThis[n]) : globalThis[names], loadedFiles: () => ALL, modules: () => [], forContent: () => null, failed: () => null, register() {}};
require(appFile("extensions.js")); require(appFile("extension-page.js"));
const X = WaffleExtensions, T = WaffleTrace, wait = ms => new Promise(give => setTimeout(give, ms));
// Ids that a call makes are new each time: they are compared by their order, and a digest that covers them is left out.
function plain(x) {
  const ids = new Map();
  return JSON.stringify(x, (k, v) => k === "ms" || k === "candidates" || /Ms$|^time$|^created|^contours$/.test(k) ? undefined : v)?.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => { if (!ids.has(id)) ids.set(id, "id" + ids.size); return ids.get(id); })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/g, "now");
}
const quiet = what => { assert.deepEqual(T.openSpans(), [], what + ": nothing is left open"); assert.equal(page.alive(), 0, what + ": no worker is left"); };
// The longest time that the window could not answer.
function watchWindow() {
  let last = Date.now(), gap = 0;
  const timer = setInterval(() => { const now = Date.now(); gap = Math.max(gap, now - last); last = now; }, 5);
  return () => { clearInterval(timer); return Math.max(gap, Date.now() - last); };
}

const atWork = async name => { for (let i = 0; i < 400 && !T.openSpans().some(s => s.name === name && s.type === "request"); i++) await wait(5); assert.ok(T.openSpans().some(s => s.name === name), name + " is at work"); };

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

    // A copper refill that lands while the design is sent is no edit: what changed is sent again, and the answer is about
    // the copper as it is now. An edit refuses the call, and so does a design that never comes to rest.
    WaffleUndoStore.reset(); WaffleJournal.record(project);
    const real = WaffleDesignCopy, refill = () => { editor.doc().name = "Refill " + ++refills; WaffleJournal.record(project); };
    const during = (change, always) => {   // once the board's name is sent
      let once = true;
      const wrap = gen => function* (...given) {
        const all = gen.apply(real, given), at = project.documents.indexOf(editor.doc());
        for (let took, first = true;;) {
          const {done, value} = all.next(took);
          if (done) return;
          took = yield value;
          if (first && (value.path ? +value.path[2] === at : true) && (once || always)) { first = once = false; change(); }
        }
      };
      globalThis.WaffleDesignCopy = {...real, design: wrap(real.design), again: wrap(real.again)};
    };
    during(refill);
    editor.edit(() => { WaffleJournal.record(project); });
    const workers = page.started.length;
    assert.equal((await core.api.simulation.channel(net, {doc: board})).doc.name, "Refill 1", "the refill is in the copy");
    assert.equal((await core.api.simulation.channel(net, {doc: board})).doc.name, "Refill 1");
    assert.equal(page.started.length, workers + 1, "by the same worker, which is kept");
    for (const [what, change, always] of [["an edit", () => editor.edit(() => { WaffleJournal.record(project); }), false], ["a refill without end", refill, true]]) {
      during(change, always); editor.edit(() => {});
      await assert.rejects(core.api.erc(), /The design changed while preparing the request/, what);
    }
    // A release holds what its checks read: there a refill refuses too.
    during(refill); editor.edit(() => {});
    const copy = WaffleDesignSession.open("The design changed while preparing the release.", {worker: WaffleDesignCopy.worker});
    await copy.ready(new AbortController().signal);
    await assert.rejects(copy.run("api.erc", {options: {}, files: ALL}).done, /while preparing the release/);
    copy.close(); globalThis.WaffleDesignCopy = real;
    WaffleUndoStore.reset();

    // ---- turns
    const ask = tool => { const c = WaffleEngineCalls.run("erc", {options: {}, tool}); return {...c, done: c.done.then(() => ended.push(tool), error => error.message)}; }, ended = [];
    const many = Array.from({length: 40}, () => ask("greedy")), other = ask("other");
    const otherOut = await other.done;
    assert.equal(typeof otherOut, "number", "other extension is answered, not refused: " + otherOut);
    assert.equal(ended.at(-1), "other", "other extension was answered");
    assert.ok(ended.length <= 3, "another extension has its turn after the call at work, not after all of them: " + ended);
    const refused = (await Promise.all(many.map(c => c.done))).filter(x => typeof x === "string");
    assert.equal(refused.length, 7, "one at work and 32 that wait"); assert.match(refused[0], /already has 32 calls waiting/);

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
  // Ending a call that waits ends neither the one at work nor its place: the next one waits on.
  {
    for (const id of ["test.waits", "test.next"]) await install(id, main(id), 300);
    editor.edit(() => {});
    const first = X.execute("test.long.go");
    await atWork("api.drc");
    const waits = X.execute("test.waits.go").catch(error => error.message);
    await wait(50);
    const next = X.execute("test.next.go"), before = page.started.length;
    await wait(50); X.setEnabled("test.waits", false);
    assert.equal(typeof await waits, "string");
    assert.equal(await first, await next, "both are answered");
    assert.equal(page.started.length, before, "by one worker");
  }
  // Another document in front changes no answer about the one asked for: named, in front at the call, or in front when
  // the call began to wait for a folder project's files.
  {
    const sheet = project.documents.find(d => d.kind !== "pcb").id, found = headless(project).drc().violations.length;
    const said = async code => { const r = await X.runScript(code, {timeoutMs: 5000}); return r.ok ? r.value : r.error.message; };
    editor.edit(() => {});
    for (const code of ["return (await api.drc({doc: " + JSON.stringify(board) + "})).violations.length;", "return (await api.drc()).violations.length;"]) {
      const answer = said(code);
      await atWork("api.drc"); front = sheet;
      assert.equal(await answer, found, code);
      front = board;
    }
    let loaded; const closure = new Promise(give => { loaded = give; }), folder = {completeFor: () => false, requireClosure: () => closure};
    editor.folderProject = () => folder;
    const core = WaffleAPI.create(editor, {extension: {id: "test.folder", permissions: WaffleAPI.SCRIPT_PERMISSIONS}});
    const count = core.api.items.count(), fronts = [core.api.selection.items(), core.api.documents.active(), core.api.project.info()].map(p => p.catch(error => error.message));
    front = sheet; loaded();
    assert.equal(await count, project.documents.find(d => d.id === board).items.length, "the document in front at the call");
    for (const answer of await Promise.all(fronts)) assert.match(answer, /The design changed/, "what tells of the one in front");
    front = board; editor.folderProject = () => undefined;
  }
  // Cancel in the bar of a declared job ends the engine that reads its input.
  {
    const bars = [];
    globalThis.WaffleUIKit = {statusJob(job, words) { bars.push({job, said: null}); job.subscribe(p => { bars[0].said ??= words(p); }); }};
    await X.install({"main.js": `exports.activate = api => { api.commands.register("test.reads.go", () => api.jobs.run("read")); };`, "read.js": "exports.run = () => 1;",
      "waffle-extension.json": JSON.stringify({id: "test.reads", name: "Reads", version: "1.0.0", apiVersion: 1, main: "main.js", permissions: ["read:project", "ui:command"], activationEvents: ["onCommand:test.reads.go"],
        contributes: {commands: [{command: "test.reads.go", title: "Go"}], jobs: [{id: "read", title: "Read", entry: "read.js", input: {found: ["drc"]}}]}})});
    editor.edit(() => {});
    const outcome = X.execute("test.reads.go").then(() => "finished", error => error.message);
    await atWork("api.drc");
    for (let i = 0; i < 400 && !bars.length; i++) await wait(5);
    assert.equal(bars[0].said, "Reads: Read", "the extension and the job, before the job says anything");
    bars[0].job.cancel();
    assert.equal(await outcome, "Cancelled.");
    await wait(20); quiet("Cancel in the bar");
  }
  // What the page keeps up to date is answered there: no copy is sent after an edit, the page has its turns, and an engine
  // at work holds nothing up.
  {
    const doc = editor.doc(), nets = [...new Set(doc.items.filter(i => i.kind === "track").map(i => i.net))], count = doc.items.length;
    editor.edit(() => { for (let i = 0; i < 6000; i++) { const x = 200 + (i % 100) * 3, y = Math.floor(i / 100); doc.items.push({id: "row" + i, kind: "track", layer: "Top", net: nets[i % nets.length], width: 0.2, points: [[x, y], [x + 2.5, y + 0.1]]}); } });
    const reads = {length: {options: {doc: board}}, "query.connectivity": {options: {}}}, ask = method => WaffleEngineCalls.run(method, {...reads[method], document: board, tool: "test"});
    const long = X.execute("test.long.go").catch(error => error.message);
    await atWork("api.drc");
    const started = page.started.length;
    let clock = performance.now(); performance.now = () => clock += 7;   // each step takes its slice of the page's time
    for (const method of Object.keys(reads)) {
      let turns = 0, over = false;
      const count = () => { turns++; if (!over) setImmediate(count); }; setImmediate(count);
      const answer = await ask(method).done; over = true;
      assert.ok(turns > 3, method + ": the page had " + turns + " turns meanwhile");
      assert.equal(plain(answer), plain(WaffleAPICalls.compute(method, {document: board, options: reads[method].options}, {project: Waffle.clone(project), defs: editor.defs()})), method + ": as without a page");
    }
    assert.ok(T.openSpans().some(s => s.name === "api.drc"), "the engine still works");
    assert.equal(typeof await long, "number");
    for (const method of Object.keys(reads)) {
      editor.edit(() => { doc.items.at(-1).width += 0.01; });
      await ask(method).done;
      // An edit refuses it, as it does everywhere; a refill or a drag does not.
      editor.edit(() => { doc.items.at(-1).width += 0.01; });
      const late = ask(method); await new Promise(setImmediate); editor.edit(() => { doc.items.at(-1).width += 0.01; });
      await assert.rejects(late.done, /The design changed while preparing the request/, method);
      const refilled = ask(method); await new Promise(setImmediate); refills++;
      assert.ok(await refilled.done, method + ": a refill");
      if (method === "length") {
        // A refill between two steps of a page read restarts the read and returns the new measurement.
        const target = doc.items.find(i => i.kind === "track" && i.net === nets[0]), was = target.points[0][0];
        const before = (await ask("length").done).find(r => r.net === nets[0]).length;
        const duringRefill = ask("length");
        await new Promise(setImmediate);
        target.points[0][0] = was + (was >= target.points[1][0] ? 20 : -20); WaffleLength.invalidate(doc); refills++;
        const after = (await duringRefill.done).find(r => r.net === nets[0]).length;
        target.points[0][0] = was; WaffleLength.invalidate(doc); refills++;
        assert.ok(after > before + 15, "length refill between steps restarted and returned new length: " + before + " -> " + after);
      }
      drag = {before: {}};
      let given = false; const held = ask(method); held.done.then(() => { given = true; });
      await wait(150); assert.equal(given, false, method + ": a drag moves objects without an edit"); drag = null;
      assert.ok(await held.done);
      const stopped = ask(method); await new Promise(setImmediate); stopped.cancel();
      await assert.rejects(stopped.done, {cancelled: true});
    }
    // Page reads also take turns per extension and enforce the 32-waiting cap.
    await wait(10);
    {
      const pageEnded = [], pageAsk = tool => { const c = WaffleEngineCalls.run("length", {document: board, options: {doc: board}, tool}); return {...c, done: c.done.then(() => pageEnded.push(tool), error => error.message)}; };
      const greedy = Array.from({length: 40}, () => pageAsk("greedy")), other = pageAsk("other");
      const otherOut = await other.done;
      assert.equal(typeof otherOut, "number", "page read: other extension is answered: " + otherOut);
      assert.ok(pageEnded.length <= 3, "page read: other gets its turn promptly: " + pageEnded);
      const refused = (await Promise.all(greedy.map(c => c.done))).filter(x => typeof x === "string");
      assert.equal(refused.length, 7, "page read: one at work and 32 waiting");
      assert.match(refused[0], /already has 32 calls waiting/);
    }
    delete performance.now; assert.equal(page.started.length, started, "no copy was sent");
    // Caller-supplied revision/project/routingIndex cannot pollute WaffleLength's shared cache.
    {
      const target = doc.items.find(i => i.kind === "track" && i.net === nets[0]), was = target.points[0][0];
      const baseLen = WaffleLength.netLength(doc, editor.defs(), nets[0], {revision: 999}).length;
      WaffleLength.invalidate(doc);
      await WaffleEngineCalls.run("length", {document: board, options: {nets: [], revision: 1001, project: {documents: [], library: []}, routingIndex: {board: 1}}, tool: "test"}).done;
      target.points[0][0] = was + (was >= target.points[1][0] ? 10 : -10);
      const afterLen = WaffleLength.netLength(doc, editor.defs(), nets[0], {revision: 1001}).length;
      target.points[0][0] = was; WaffleLength.invalidate(doc);
      assert.ok(afterLen > baseLen + 5, "api.length cannot poison WaffleLength cache with caller revision: " + baseLen + " -> " + afterLen);
    }
    // query.connectivity passes {project} so poured copper follows project-level rules even on an unattached project.
    {
      const p = WaffleParts.example(), b = p.documents.find(d => d.kind === "pcb"), defs = WaffleAPICalls.defsOf(p);
      b.items = b.items.filter(i => !(["track", "via"].includes(i.kind) && i.net === "GND"));
      Waffle.validate(p);
      WaffleProjectRules.edit(p, set => {
        const base = set.list.find(r => r.type === "clearance"); base.priority = 5;
        set.list.push({...base, id: "mine", name: "Mine", priority: 1, scope: {kind: "query", value: "InNet('GND')"}, scope2: {kind: "all"}, gap: 0.6, objects: {}});
      });
      b.items.push(...["Top", "Bottom"].map((layer, k) => WafflePolygonPour.make(b.outline?.length ? b.outline : [[0, 0], [60, 0], [60, 40], [0, 40]], {net: "GND", layer, pourIndex: k})));
      if (WafflePolygonPour.queryPending(b, {project: p})) await WafflePolygonPour.queryReady(b, {project: p});
      WafflePolygonPour.apply(b, defs, {project: p});
      const loose = JSON.parse(JSON.stringify(p)), lb = loose.documents.find(d => d.kind === "pcb");
      const conn = WaffleAPICalls.compute("query.connectivity", {document: lb.id, options: {}}, {project: loose, defs: WaffleAPICalls.defsOf(loose)});
      assert.equal(conn.airwires.filter(a => a.net === "GND").length, 0, "query.connectivity reads stored pours with project rules");
    }
    // One large net is no single step.
    const net = {...doc, items: Array.from({length: 400}, (_, i) => ({id: "v" + i, kind: "via", net: "GND", x: i % 20, y: Math.floor(i / 20), diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"}))};
    assert.ok([...WaffleLength.lengthSteps(net, editor.defs())].length > 50, "one net in steps");
    editor.edit(() => { doc.items.length = count; });
    await wait(20); assert.deepEqual(T.openSpans(), [], "reads on the page");
  }
  // An engine that may work for minutes says that it does, or the silence limit would end it.
  {
    const bare = Waffle.clone(project), doc = bare.documents.find(d => d.id === board);
    doc.items = doc.items.filter(i => !["track", "via"].includes(i.kind));
    const area = [[2, 2], [28, 2], [28, 18], [2, 18]];
    doc.items.push(WafflePolygonPour.make(area, {net: "GND", layer: "Bottom", pourIndex: 0}));
    for (const [method, options] of [["drc", {}], ["pour", {}], ["route", {}], ["routePlan", {}], ["planes", {}], ["outputs.build", {}]]) {
      const call = WaffleAPICalls.find(method), defs = WaffleAPICalls.defsOf(bare); let told = 0;
      await call.ready?.(globalThis[call.engine], {project: bare, doc}, options);
      WaffleAPICalls.compute(method, {document: board, options}, {project: bare, defs}, () => { told++; });
      assert.ok(told > 0, method + " tells its progress");
    }
  }
  // The worker's word is waited for after each part, so a small record for each net goes with many others.
  {
    const nets = Object.fromEntries(Array.from({length: 3000}, (_, i) => [i === 7 ? "__proto__" : "N" + i, {name: "N" + i, tags: [i]}]));
    const whole = {name: "Many", nets, long: {text: "x".repeat(1e6)}, documents: [{id: "a", items: Array.from({length: 700}, (_, i) => ({id: i}))}, {id: "b", items: []}]};
    const parts = [...WaffleDesignCopy.cut(whole, ["project"])], copy = {};
    for (const part of parts) WaffleDesignCopy.place(copy, structuredClone(part));
    assert.equal(JSON.stringify(copy.project), JSON.stringify(whole));
    assert.ok(parts.length < 20, parts.length + " parts");
  }
  // Rules that no module here can check: the check is not complete, and says what is missing.
  {
    const kept = globalThis.WaffleCreepage, rules = Waffle.clone(WaffleRules.stored(editor.doc(), project) || WaffleRules.defaults());
    rules.list = [...rules.list, WaffleRules.make("creepage", "Creepage")];
    const check = () => WaffleAPICalls.compute("drc", {document: board, options: {rules}}, {project, defs: editor.defs()});
    assert.equal(check().complete, true);
    globalThis.WaffleCreepage = undefined;
    const r = check(); globalThis.WaffleCreepage = kept;
    assert.equal(r.complete, false); assert.ok(r.notes.some(n => /need the creepage module/.test(n)));
  }
  // Every *-calls.js there is, is loaded in each of the three places: the page and its worker (lazy.js, of which the
  // worker's list is made) and Python's.
  {
    const packages = path.join(app, "packages"), there = fs.readdirSync(packages).flatMap(p => fs.statSync(path.join(packages, p)).isDirectory() ? fs.readdirSync(path.join(packages, p)).filter(f => f.endsWith("-calls.js")).map(f => "packages/" + p + "/" + f) : []).sort();
    assert.deepEqual(ALL.filter(f => f.startsWith("packages/") && f.endsWith("-calls.js")).sort(), there, "app/lazy.js");
    assert.deepEqual([...fs.readFileSync(path.join(app, "../mcp/board_runner.py"), "utf8").matchAll(/"([\w-]+\/[\w-]+-calls)"/g)].map(m => "packages/" + m[1] + ".js").sort(), there, "mcp/board_runner.py");
  }
  // The preview of a plan ends also when its edit fails at once.
  {
    const calls = [], real = WaffleAutoplace;
    globalThis.WaffleAutoplace = {...real, ready() {}, preview: {show: () => calls.push("show"), clear: () => calls.push("clear")}};
    const core = WaffleAPI.create(editor, {extension: {id: "test.preview", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, engines: async () => ({proposal: {version: 2, ops: [], pad: "x".repeat(9e6)}, out: {}, shown: []})});
    await assert.rejects(async () => core.api.proposals.draft("autoplace", {doc: board}), /too large to hold for review/);
    assert.deepEqual(calls, ["show", "clear"]);
    globalThis.WaffleAutoplace = real;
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
  assert.equal(together, 1, "never two workers, so never two copies of the design");
  // The copy is let go 30 s after the last call (shorter here).
  {
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...given) => later(fn, ms === 30000 ? 300 : ms, ...given);
    BUSY = 0;
    await WaffleEngineCalls.run("erc", {options: {}, tool: "test"}).done;
    assert.equal(page.alive(), 1, "kept for the next call"); await wait(600);
    quiet("30 s later"); globalThis.setTimeout = later;
  }
  page.restore();
  console.log("PASS engine calls: the worker's answers are those without a page; the window stays free; every way to stop ends the engine");
});
