"use strict";
// Long work that an extension declares in its manifest (contributes.jobs, extension-jobs.js): what a manifest may say,
// what the job is given, its limits, what a second run does, its processor time, and every way to stop it. Extension code runs in a realm
// of its own (extension-realm.js). The Teardrop Audit example is the working one (extension-examples.cjs).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs"), {realmWorker, realms} = require("./extension-realm.js");
for (const f of ["model", "parts", "project-session", "spatial", "altium-rules", "rules", "connectivity", "keymap", "proposal", "commit", "headless-keeper", "diagnostics", "atrium-api", "extension-host-worker", "extensions", "extension-jobs"]) require(appFile(f + ".js"));
globalThis.WaffleBuiltinExtensionManifests = [];
const X = WaffleExtensions, T = WaffleTrace, wait = ms => new Promise(give => setTimeout(give, ms));
let project = WaffleParts.example(), revision = 0;
const board = project.documents.find(d => d.kind === "pcb");
const host = {project: () => project, documentId: () => board.id, revision: () => revision, selection: () => new Set(), select() {}, info() {}, activate() {}, runAction() {}, exportFile: () => true, locate() {},
  edit(fn) { fn(); revision++; }, amend(fn) { fn(); revision++; }};

const JOB = {id: "work", title: "Long work", entry: "work.js"};
const manifest = (id, jobs, permissions = ["read:project", "ui:command"]) => ({id, name: id, version: "1.0.0", apiVersion: 1, main: "main.js", timeoutMs: 400, permissions, activationEvents: ["onCommand:" + id + ".go"],
  contributes: {commands: [{command: id + ".go", title: "Go"}], jobs}});
const MAIN = `exports.activate = api => { api.commands.register("ID.go", (name, args) => api.jobs.run(name, args)); };`;
const pack = (id, jobs, files, permissions) => ({"waffle-extension.json": JSON.stringify(manifest(id, jobs, permissions)), "main.js": MAIN.replace("ID", id), ...files});
const said = promise => promise.then(value => value, error => error.message);
const quiet = what => { assert.deepEqual(T.openSpans(), [], what + ": nothing is left open"); assert.deepEqual(realms.filter(r => r.config.job && !r.terminated), [], what + ": no worker is left"); };

require("../support/async-suite.cjs")(async () => {
  // ---- what a manifest may say
  const check = (job, files = {"main.js": "", "work.js": ""}, permissions) => { try { X.validateManifest(manifest("test.says", Array.isArray(job) ? job : [{...JOB, ...job}], permissions), files); return ""; } catch (e) { return e.message.replace("Invalid waffle-extension.json: ", ""); } };
  assert.equal(check({}), "");
  assert.equal(check({input: {tracks: ["items.list", {kind: "track"}]}, merge: "queue", limits: {ms: 5000, silenceMs: 100, resultBytes: 100}, progress: true}), "");
  for (const [job, why] of [[{id: "a b"}, /id and a title/], [{title: " "}, /id and a title/], [{entry: "work.wasm"}, /\.js file/], [{entry: "none.js"}, /missing from the package/], [{run: "x"}, /unknown field run/],
    [{input: ["items.list"]}, /input must name/], [{input: {args: ["nets.list"]}}, /input must name/], [{input: {nets: "nets.list"}}, /input must name/], [{merge: "drop"}, /replace, join or queue/],
    [{limits: {ms: 0}}, /limits may hold/], [{limits: {memory: 5}}, /limits may hold/], [{progress: "yes"}, /true or false/], [[JOB, JOB], /used twice/], [Array(17).fill(JOB), /at most 16/]]) assert.match(check(job), why);
  assert.match(check({input: {nets: ["nets.list"]}}, undefined, ["ui:command"]), /needs the read:project permission/);

  // ---- what it is given, and what it gives
  X.attach(host, {createWorker: realmWorker, consent: r => r.kind === "install" ? Object.fromEntries(r.permissions.map(p => [p, true])) : "always",
    heartbeatMs: 50, cpu: {beatMs: 50, window: 10, budgetMs: 300, silenceMs: 5000}});
  const errors = id => X.logs(id).filter(l => l.level === "error").map(l => l.text);
  await X.install(pack("test.jobs", [
    {...JOB, id: "reads", input: {nets: ["nets.list"], tracks: ["items.list", {kind: "track", fields: ["id"]}]}, progress: true},
    {...JOB, id: "bare", entry: "bare.js"}, {...JOB, id: "edits", input: {x: ["transaction.commit", []]}}, {...JOB, id: "engine", input: {found: ["query.connectivity"]}},
    {...JOB, id: "slow", entry: "slow.js", limits: {ms: 700}}, {...JOB, id: "long", entry: "slow.js", limits: {ms: 300}}, {...JOB, id: "silent", entry: "slow.js", limits: {silenceMs: 150}}, {...JOB, id: "tells", entry: "slow.js", progress: true, limits: {silenceMs: 150}},
    {...JOB, id: "large", entry: "large.js", limits: {resultBytes: 1000}}, {...JOB, id: "larger", entry: "large.js", limits: {resultBytes: 1e12}}, {...JOB, id: "follows", entry: "slow.js", input: {nets: ["nets.list"]}}, {...JOB, id: "throws", entry: "throws.js"}, {...JOB, id: "nothing", entry: "lib/nothing.js"},
    {...JOB, id: "joins", entry: "slow.js", merge: "join"}, {...JOB, id: "together", entry: "slow.js", input: {tracks: ["items.list", {kind: "track"}]}, merge: "join"}, {...JOB, id: "queues", entry: "slow.js", merge: "queue"}
  ], {
    "work.js": `const {count} = require("./lib/count.js");
      exports.run = ({args, ...input}, {progress}) => { progress({done: 1, total: 2, label: "Half"}); return {args, names: Object.keys(input), nets: count(input.nets), tracks: count(input.tracks), found: !!input.found,
        reach: [typeof api, typeof fetch, typeof XMLHttpRequest, typeof Worker, typeof postMessage].join()}; };`,
    "lib/count.js": "exports.count = list => list && list.length;",
    "bare.js": "exports.run = input => Object.keys(input);",
    "slow.js": `exports.run = ({args: {ms, tell, mark}}, {progress}) => new Promise(give => { if (tell) { const t = setInterval(() => progress({done: 1}), 60); setTimeout(() => clearInterval(t), ms); } setTimeout(() => give(mark), ms); });`,
    "large.js": "exports.run = ({args: {n}}) => 'x'.repeat(n);", "throws.js": "exports.run = () => { throw Error('It broke.'); };", "lib/nothing.js": "exports.start = () => 1;"
  }));
  const run = (name, args) => said(X.execute("test.jobs.go", name, args));
  const nets = WaffleAPI.headless(project).api.nets.list().length, tracks = board.items.filter(i => i.kind === "track").length;
  assert.deepEqual(await run("reads", {a: 1}), {args: {a: 1}, names: ["nets", "tracks"], nets, tracks, found: false, reach: "undefined,undefined,undefined,undefined,undefined"},
    "the reads that the manifest names, the caller's arguments, the package's own files, and nothing else");
  assert.deepEqual(await run("bare"), ["args"]);
  assert.match(await run("edits"), /may only read/); assert.match(await run("other"), /declares no job other/);
  assert.match(await run("throws"), /It broke\./); assert.match(await run("nothing"), /must export run/);
  const script = await X.runScript("return await api.jobs.run('reads');");
  assert.match(script.error.message, /Only an extension/);
  quiet("runs");

  // ---- limits: the job's own, never the command's (400 ms here)
  assert.equal(await run("slow", {ms: 550, mark: "done"}), "done", "the command's limit stands still meanwhile");
  assert.match(await run("long", {ms: 5000}), /exceeded its 0.3 s time limit/);
  assert.match(await run("silent", {ms: 5000}), /gave no answer for 0.15 seconds/);
  assert.equal(await run("tells", {ms: 450, tell: true, mark: "said"}), "said", "progress is an answer");
  assert.match(await run("large", {n: 2000}), /larger than its limit of 1000 bytes/);
  assert.equal((await run("large", {n: 900})).length, 900);
  assert.match(await run("larger", {n: 9e6}), /larger than its limit of 8000000 bytes/, "a manifest cannot raise the editor's limit");
  assert.ok(!errors("test.jobs").some(text => /^Stopped:/.test(text)), "none is an overrun of the extension");
  quiet("limits");

  // ---- a second run while one is at work
  const two = (name, a, b) => Promise.all([run(name, a), run(name, b)]), started = () => realms.filter(r => r.config.job).length;
  assert.deepEqual(await two("slow", {ms: 200, mark: 1}, {ms: 100, mark: 2}), ["Cancelled.", 2], "replace");
  let from = started();
  assert.deepEqual(await two("joins", {ms: 100, mark: 1}, {ms: 100, mark: 1}), [1, 1]);
  assert.equal(started() - from, 1, "join: the same question is asked once");
  assert.deepEqual(await two("joins", {ms: 100, mark: 1}, {ms: 50, mark: 2}), [1, 2], "join: another question waits its turn");
  from = started();
  assert.deepEqual(await two("queues", {ms: 100, mark: 1}, {ms: 100, mark: 1}), [1, 1]);
  assert.equal(started() - from, 2, "queue");
  quiet("two runs");

  // ---- turns: two jobs of one extension at once, those of one id one after another, whichever is cancelled
  const files = {"slow.js": "exports.run = ({args: {ms, mark}}) => new Promise(give => setTimeout(() => give(mark), ms));"}, begun = [];
  const direct = (merge, args, id = "direct", owner = "test.direct") => WaffleExtensionJobs.run({owner, spec: {id, title: id, entry: "slow.js", merge}, args, files, read: async () => ({input: {}, current: () => true}), begins: () => begun.push(args.mark),
    worker: place => realmWorker("(" + WaffleExtensionHostWorker + ")(self, " + WaffleAPI.facade + ', {"job":true}, undefined, ' + place + ");", {job: true})});
  const working = () => realms.filter(r => r.config.job && !r.terminated).length, mostOf = async (jobs, act) => {
    const ends = jobs.map(j => said(j.done)); let most = 0, over = false; const all = Promise.all(ends).then(x => { over = true; return x; });
    await wait(30); act?.();
    while (!over) { most = Math.max(most, working()); await wait(5); }
    return {most, answers: (await all).map(x => x?.value ?? x)};
  };
  let jobs = [1, 2, 3].map(mark => direct("queue", {ms: 120, mark}));
  let row = await mostOf(jobs, () => { assert.deepEqual(begun, [1], "a job that waits has not begun: no bar yet"); jobs[1].cancel(); });
  assert.deepEqual(row, {most: 1, answers: [1, "Cancelled.", 3]}, "queue: the end of one that waits starts none");
  // Queued calls of one extension run first in, first out (FIFO).
  begun.length = 0;
  row = await mostOf([1, 2, 3].map(mark => direct("queue", {ms: 40, mark})));
  assert.deepEqual(begun, [1, 2, 3], "FIFO per extension");
  jobs = [direct("join", {ms: 150, mark: 1}), direct("join", {ms: 50, mark: 2})]; jobs[1].done.catch(() => {}); jobs[1].cancel();
  await wait(10);
  assert.equal(direct("join", {ms: 150, mark: 1}), jobs[0], "join: the run at work, though a newer one was cancelled");
  jobs.push(direct("replace", {ms: 120, mark: 3}));
  assert.deepEqual(await mostOf(jobs), {most: 1, answers: ["Cancelled.", "Cancelled.", 3]}, "replace: every run there is");
  jobs = [...[1, 2].map(mark => direct("queue", {ms: 150, mark})), direct("replace", {ms: 50, mark: 3})];
  assert.deepEqual(await mostOf(jobs), {most: 1, answers: ["Cancelled.", "Cancelled.", 3]}, "replace: also the one that waits");
  row = await mostOf([1, 2, 3, 4].map(mark => direct("queue", {ms: 80, mark}, "job" + mark)));
  assert.deepEqual(row, {most: 2, answers: [1, 2, 3, 4]}, "two at once");
  row = await mostOf([1, 2, 3, 4].map(mark => direct("queue", {ms: 80, mark}, "job" + mark, "test." + mark)));
  assert.equal(row.most, 4, "of each extension");
  jobs = Array.from({length: 40}, (_, mark) => direct("queue", {ms: 60000, mark}));
  row = await mostOf(jobs, () => { for (const job of jobs) job.cancel(); });
  assert.equal(row.answers.filter(x => /already has 32 calls waiting/.test(x)).length, 7, "one at work and 32 that wait");
  quiet("turns");

  // ---- the check of a manifest and the worker read an entry the same way
  await X.install(pack("test.paths", ["/lib/w.js", "./lib/w.js", "lib\\w.js", ".\\lib\\w.js"].map((entry, k) => ({...JOB, id: "p" + k, entry})), {"lib/w.js": "exports.run = () => 1;"}));
  for (const k of [0, 1, 2, 3]) assert.equal(await said(X.execute("test.paths.go", "p" + k)), 1, "entry " + k);

  // ---- a job's time is its extension's own while no command of it runs
  const lane = (id, wait) => ({...pack(id, [{...JOB, entry: "busy.js"}], {"busy.js": "exports.run = () => new Promise(give => setTimeout(give, 150));"}, ["ui:command"]),
    "main.js": `exports.activate = api => { api.commands.register("${id}.go", async () => { const all = (async () => { for (let i = 0; i < 6; i++) await api.jobs.run("work"); })(); ${wait} }); };`});
  await X.install(lane("test.attended", "await all;")); await X.install(lane("test.alone", "all.catch(() => {});"));
  const status = id => X.list().find(e => e.id === id).status;
  await X.execute("test.attended.go");
  assert.equal(status("test.attended"), "active", "a command that waits for its job may take its time: " + errors("test.attended"));
  await X.execute("test.alone.go"); await wait(900);
  assert.notEqual(status("test.alone"), "active"); assert.match(errors("test.alone").join(), /used too much processor time in the background/);
  quiet("the processor budget");

  // ---- every way to stop
  const atWork = async () => { for (let i = 0; i < 200 && !T.openSpans().some(s => s.name === "extension.job" && s.type === "request"); i++) await wait(5); };
  for (const [name, stop] of Object.entries({"Stop All": () => X.stopAll(), "Esc three times": () => X.pauseAll(), "disabling the extension": () => X.setEnabled("test.jobs", false)})) {
    const outcome = run("slow", {ms: 600, mark: "finished"});
    await atWork();
    const at = Date.now(); stop();
    assert.notEqual(await outcome, "finished", name); assert.ok(Date.now() - at < 300, name + ": at once");
    await wait(5); quiet(name);
    X.setSafeMode(false); await X.setEnabled("test.jobs", true);
  }
  // An answer about a design that changed since is refused, as every read of the API; without an input there is none.
  for (const [name, answer] of [["follows", /The design changed while preparing the request/], ["slow", /^kept$/]]) {
    const late = run(name, {ms: 100, mark: "kept"});
    await atWork(); host.edit(() => { board.name += "."; });
    assert.match(await late, answer, name);
  }
  const old = run("together", {ms: 100, mark: "answer"});
  await atWork(); host.edit(() => { board.name += "."; });
  assert.equal(await run("together", {ms: 100, mark: "answer"}), "answer", "join: not the run about the design before the change");
  assert.match(await old, /The design changed/);
  quiet("a changed design");
  X.shutdown();
  console.log("extension jobs: manifest, input, limits, merge and every stop OK");
});
