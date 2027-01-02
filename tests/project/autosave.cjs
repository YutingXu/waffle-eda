"use strict";
// Autosave and crash recovery v2 (autosave.js): retention, startup decisions, IndexedDB & localStorage,
// rewrite-while-editing, quota, isolated native folders, restore/copy, recent projects, checkpoints,
// per-session states, and held-move protection. Runs under Node and JSC.
const assert = require("node:assert/strict"); const {loadApp, clone, withGlobals, tick, fakeStorage, fakeIDB, simpleProject: project, fakeHost} = require("../support/project-test.cjs");
loadApp("model", "project-session", "nav-common", "autosave"); const AS = WaffleAutosave, {KEEP, MAX_PER_SLOT} = AS.constants, MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// Retention, startup decisions, fmtSize, and sliced serialisation
{
  const now = 100 * DAY, list = Array.from({length: Math.ceil(20 * DAY / (7 * MIN))}, (_, i) => ({id: "s@" + (now - i * 7 * MIN), slot: "s", ts: now - i * 7 * MIN}));
  const keep = AS.retain(list, now), spaced = keep.slice(KEEP);
  assert.deepEqual([keep.length, keep.slice(0, KEEP).map(m => m.ts), AS.retain(list.slice(0, 3), now).length], [MAX_PER_SLOT, list.slice(0, KEEP).map(m => m.ts), 3]);
  assert.ok(keep.every(m => now - m.ts < 14 * DAY) && spaced.every((m, i) => !i || spaced[i - 1].ts - m.ts >= 7 * MIN));
  const kept = AS.retain(Array.from({length: 20}, (_, d) => ({id: "d" + d, slot: "s", ts: now - d * DAY - HOUR})), now); assert.ok(kept.length >= 13 && kept.length <= 15);
}
{
  const now = 50 * DAY, metas = [{id: "a@2", slot: "a", ts: now - 5000, dirty: true}, {id: "a@1", slot: "a", ts: now - 9000, dirty: true}, {id: "b@1", slot: "b", ts: now - HOUR, dirty: false}];
  const plan = AS.decide({sessions: {x: {beat: now - 10 * MIN, clean: false, slot: "a"}}, last: {slot: "b"}}, metas, now, "me");
  assert.deepEqual([plan.action, plan.unclean, plan.slot, plan.snapshots.map(m => m.id)], ["prompt", true, "a", ["a@2", "a@1"]]);
  for (const [idx, action] of [
    [{sessions: {x: {beat: now - 1000, clean: false, slot: "a"}}, last: {slot: "a"}}, "none"], [{sessions: {x: {beat: now - HOUR, clean: true}}, last: {slot: "a"}}, "prompt"],
    [{sessions: {}, last: {slot: "b"}}, "reopen"], [{last: {slot: "a"}, dismissed: "a@2"}, "none"], [{}, "none"], [{last: {slot: "gone"}}, "none"]
  ]) assert.equal(AS.decide(idx, metas, now, "me").action, action);
  const sessions = {sessions: {x: {slot: "a"}}, last: {slot: "b"}}, winMetas = metas.map((m, i) => ({...m, session: i === 1 ? "x" : "another-window"}));
  assert.deepEqual(AS.decideRestart(sessions, winMetas, "x").snapshots.map(m => m.id), ["a@1"]);
  for (const [idx, sid] of [[{...sessions, dismissed: "a@1"}, "x"], [{sessions: {x: {slot: "new-unsnapshotted-draft"}}}, "x"], [sessions, null]])
    assert.equal(AS.decideRestart(idx, winMetas, sid).action, "none");
}
assert.deepEqual([AS.fmtSize(3210000), AS.fmtSize(2048)], ["3.1 MB", "2 KB"]);
{
  const {CHUNK} = AS.constants, big = {name: 'Big "q"', units: undefined, fn() {}, library: Array.from({length: CHUNK * 2 + 7}, (_, i) => ({id: "L" + i, pins: [i, null]})),
    documents: [{id: "a", kind: "pcb", items: Array.from({length: CHUNK * 3 + 1}, (_, i) => ({id: "i" + i, x: i / 3, skip: undefined, arr: [undefined, 1]})),
      rules: {list: [{a: 1}]}, outline: []}, {id: "b", kind: "schematic", items: [], notes: ["x", {y: new Date(0)}]}],
    empty: [], nested: {deep: {deeper: [1, {z: 2}]}}, nums: [NaN, Infinity, -0], tags: [undefined, () => 1]};
  const tasks = AS.plan(big); assert.ok(tasks.length > 10 && tasks.map(t => t()).join("") === JSON.stringify(big));
  for (const v of [{}, [], {a: []}, {documents: []}, {documents: [{items: [1, 2]}]}]) assert.equal(AS.plan(v).map(t => t()).join(""), JSON.stringify(v));
}
async function nativeLaunchRecovery(now) {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), read = n => fs.readFileSync(path.join(__dirname, "../..", n), "utf8");
  const swift = read("native/macos/main.swift"), autosave = read("app/shell/project-io-staging/autosave.js");
  const launch = swift.match(/static let launchSettleScript = """([\s\S]*?)"""/)?.[1], reveal = swift.match(/private func revealAfterPresentation\(\) \{([\s\S]*?)\n    \}/)?.[1];
  assert.ok(launch); assert.match(swift, /if action == "launchReady" \{ revealAfterPresentation\(\); Self\.tidyUpdates\(\); return \}/);
  assert.match(reveal, /NSSelectorFromString\("_doAfterNextPresentationUpdate:"\)/);
  assert.match(reveal, /let (\w+): @convention\(block\)[^\n]+self\?\.revealWindow\(\) \}\s+web\.perform\(selector, with: \1\)\s*$/); const storage = fakeStorage();
  const page = (mode, host) => {
    const listeners = new Map(), messages = []; let poll, mutation, dialog;
    const et = {addEventListener(t, cb, {once = false} = {}) { listeners.set(t, {cb, once}); }, removeEventListener(t, cb) { if (listeners.get(t)?.cb === cb) listeners.delete(t); },
      dispatchEvent(ev) { const l = listeners.get(ev.type); if (l?.once) listeners.delete(ev.type); l?.cb(ev); }};
    const doc = {readyState: "interactive", body: {}, querySelector: () => dialog};
    const ctx = vm.createContext({...et, document: doc, Waffle, WaffleKernelHost, WaffleProjectSession, WaffleNavCommon, clearTimeout, Event: class { constructor(type) { this.type = type; } },
      WafflePref: {get: () => mode}, WaffleNavHost: host, window: {...et, webkit: {messageHandlers: {atriumHost: {postMessage: text => messages.push(JSON.parse(text).action)}}}},
      MutationObserver: class { constructor(cb) { mutation = cb; } observe() {} disconnect() { mutation = null; } }, setTimeout: cb => { poll = cb; }});
    vm.runInContext(autosave, ctx); const recovery = ctx.WaffleAutosave = ctx.WaffleAutosave.create({indexedDB: null, localStorage: storage, now, schedule() {}}); recovery.attach(host);
    return {recovery, messages, watch() { vm.runInContext(launch, ctx); doc.readyState = "complete"; }, poll() { assert.ok(poll); poll(); },
      openWelcome() { dialog = {matches: s => s === ".sp-dialog"}; mutation?.(); }, close() { et.dispatchEvent({type: "pagehide"}); }};
  };
  const saved = fakeHost(project("Saved board")); saved.dirty = false; const seed = page("auto", saved); await seed.recovery.boot(); assert.ok(await seed.recovery.flush()); seed.close();
  for (const mode of ["auto", "never", "always"]) {
    const host = fakeHost(project("Starter")); host.dirty = false; host.isStarter = () => !host.replaced.length;
    let preps = 0, finish; host.prepareLaunch = () => (preps++, new Promise(r => { finish = r; })); const run = page(mode, host); run.watch();
    assert.deepEqual([(await run.recovery.boot()).action, host.p.name, run.messages], ["reopen", "Saved board", []]); if (mode === "always") { assert.equal(preps, 0); run.openWelcome(); }
    assert.equal(preps, 1); run.poll(); assert.deepEqual(run.messages, []);
    finish(); await tick(); assert.deepEqual(run.messages, ["launchReady"]); run.poll(); assert.deepEqual(run.messages, ["launchReady"]); run.close();
  }
}
async function main() {
  let clock = 80 * DAY; const now = () => clock; await nativeLaunchRecovery(now);
  const recovery = [{id: "saved", slot: "current", ts: 100, reason: "saved"}, {id: "other", slot: "another", ts: 200, reason: "open"}, {id: "draft", slot: "current", ts: 300, reason: "timer"}];
  const visible = await AS.recoverySnapshots({slot: () => "current", list: async () => recovery, describe: r => r.id});
  assert.deepEqual([visible.map(r => [r.key, r.title, r.meta, r.saved]), visible[0].snapshot],
    [[["snap:saved", "Saved", "saved", true], ["snap:draft", "Autosave", "draft", false]], recovery[0]]);

  // IndexedDB backend: rewrite, prune, restore, copy, recent, quota retry/warn, multi-part, slicing restarts
  {
    const idb = fakeIDB(), ls = fakeStorage(), A = AS.create({indexedDB: idb, localStorage: ls, now, schedule: cb => cb()}), host = fakeHost(project("Board"));
    A.attach(host); assert.equal((await A.boot()).action, "none"); const m1 = await A.save();
    assert.deepEqual([A.stats().backend, m1.slot, m1.items, m1.dirty, A.stats().bytes], ["indexeddb", "doc:Board-d0", 6, true, JSON.stringify(host.p).length]);
    assert.ok(A.stats().mainThreadMs >= 0); clock += 20000; host.p.documents[1].items.push({id: "x", kind: "label", text: "New label", x: 9, y: 9});
    assert.deepEqual([(await A.save()).id, (await A.list()).length], [m1.id, 1]); clock += 2 * MIN; assert.ok((await A.save()).id !== m1.id && (await A.list()).length === 2);
    for (let i = 0; i < 40; i++) { clock += 11 * MIN; await A.save(); } const all = await A.list(), newest = all.sort((a, b) => b.ts - a.ts)[0];
    assert.ok(all.length <= MAX_PER_SLOT && all.length >= KEEP && idb.data.get("data").size === all.reduce((n, m) => n + m.parts, 0)); assert.equal(await A.restore(newest.id), true);
    assert.deepEqual([host.replaced.at(-1).q.documents[1].items.length, host.replaced.at(-1).o.copy], [4, false]); await A.restore(newest.id, {copy: true});
    const copy = host.replaced.at(-1); assert.deepEqual([copy.q.name, copy.o.copy, copy.o.dirty], ["Board (recovered)", true, true]);
    clock += 2 * MIN; assert.ok(A.slot().startsWith("copy:") && (await A.save()).slot.startsWith("copy:"));
    assert.deepEqual(A.recent().map(r => [r.slot, r.kind]), [["doc:Board-d0", "project"]]); host.p = project("Other"); clock += MIN; await A.save();
    assert.deepEqual([A.recent().map(r => r.name), A.slot()], [["Board (recovered)", "Board"], "doc:Other-d0"]);
    idb.failPuts = 1; clock += 2 * MIN; assert.ok(await A.save() && A.stats().error === ""); idb.failPuts = 5; clock += 2 * MIN; assert.equal(await A.save(), null);
    assert.match(A.stats().error, /Recovery storage is full/); assert.match(host.infos.at(-1), /Recovery storage is full/);
    idb.failPuts = 0; clock += 2 * MIN; assert.ok(await A.save() && A.stats().error === ""); host.p = project("Large", 2, 12000); clock += 2 * MIN;
    const largeSnap = JSON.stringify(host.p), ml = await A.save(); assert.ok(ml.parts > 1 && A.stats().longestSliceMs >= 0 && !A.stats().urgent);
    await A.restore(ml.id); assert.equal(JSON.stringify(host.replaced.at(-1).q), largeSnap); let calls = 0; host.revision = () => ++calls; clock += 2 * MIN;
    assert.ok((await A.save()) && !A.stats().urgent && calls > 3); host.revision = () => 1; A.schedule(); assert.equal(A.stats().pending, true);
  }

  // Debounce due-time & 20s max wait
  {
    const timers = []; let t = 90 * DAY, asked = 0;
    const run = u => { for (let n; (n = timers.filter(x => x.fn && x.at <= u).sort((a, b) => a.at - b.at)[0]);) { t = n.at; const fn = n.fn; n.fn = null; fn(); } t = u; };
    withGlobals({setTimeout: (fn, ms) => (timers.push({fn, at: t + Math.max(0, ms)}), timers.length), clearTimeout: id => { if (id && timers[id - 1]) timers[id - 1].fn = null; }}, () => {
      const a = AS.create({indexedDB: null, localStorage: fakeStorage(), now: () => t, schedule: cb => { if (/save\("auto"\)/.test(String(cb))) asked++; }});
      a.attach(fakeHost(project("Burst"))); const start = t; for (let k = 0; k < 5; k++) { a.schedule(); if (k < 4) run(t + 400); }
      assert.equal(timers.filter(x => x.fn?.name === "wake").length, 1); run(start + 1600 + 1499); assert.equal(asked, 0);
      run(start + 1600 + 1500); assert.deepEqual([asked, timers.filter(x => x.fn?.name === "wake").length, a.stats().pending], [1, 0, false]);
      const first = t; for (let k = 0; k < 30 && !(asked > 1); k++) { a.schedule(); run(t + 1000); }
      assert.ok(asked === 2 && t - first <= 21000);
    });
  }

  // History-panel checkpoints, queueing, folder-move cancellation, detach provenance, localStorage refusal
  loadApp("history-panel"); const HP = WaffleHistoryPanel;
  {
    const idb = fakeIDB(), a = AS.create({indexedDB: idb, localStorage: fakeStorage(), now, schedule: cb => cb()}), h = fakeHost(project("Shared"));
    a.attach(h); await a.boot(); const cp = (reason, cur) => HP.checkpoint(reason, cur, a, h); const [ordinary, ver] = await Promise.all([a.save(), cp()]);
    assert.ok(ordinary.id !== ver.id && ver.reason === "checkpoint" && ver.label === "checkpoint" && HP.ownSnapshot(ver, a));
    h.p.documents[0].items[0].x = 95; h.rev = 2; const rec = await cp("before-restore");
    assert.ok(rec.revision === 2 && rec.id !== ver.id && rec.keep > now() + 13 * DAY); assert.match(a.describe(rec), /before shared restore/);
    h.p.documents[0].items[0].x = 0; h.rev = 3; await a.save();
    assert.deepEqual([JSON.parse((await a.read(rec.id)).text).documents[0].items[0].x, JSON.parse((await a.read(ver.id)).text).documents[0].items[0].x], [95, 0]);
    assert.ok(AS.retain([rec, ...Array.from({length: 40}, (_, i) => ({id: "n" + i, slot: rec.slot, ts: now() + (i + 1) * MIN}))], now() + 41 * MIN).includes(rec));
    const moved = cp("before-restore"); h.folderProject = () => ({flushDrafts: () => Promise.resolve(null)}); await assert.rejects(moved, /project changed/); delete h.folderProject;
    a.detach(h.p); assert.ok(!HP.ownSnapshot(ver, a)); const foreign = await cp(); assert.ok(HP.ownSnapshot(foreign, a) && foreign.slot !== ver.slot);
    idb.failPuts = 1; await assert.rejects(cp("before-restore"), /storage is full/);
    assert.deepEqual([(await a.read(ver.id)).meta.reason, (await a.read(rec.id)).meta.reason], ["checkpoint", "before-restore"]);
  }
  {
    const a = AS.create({indexedDB: fakeIDB(), localStorage: fakeStorage(), now, schedule: cb => cb()}), h = fakeHost(project("Queued"));
    h.rev = 1; a.attach(h); await a.boot(); const cp = reason => HP.checkpoint(reason, undefined, a, h);
    const [, savedExit, queued] = await Promise.all([a.save(), a.save("exit", true), cp()]);
    assert.deepEqual([(await a.read(savedExit.id)).meta.reason, (await a.read(queued.id)).meta.reason], ["exit", "checkpoint"]);
    const pending = a.save(), stale = cp("before-restore"); h.p = clone(h.p); h.rev++; const fresh = cp("before-restore");
    await pending; await assert.rejects(stale, /project changed/); const valid = await fresh; assert.equal((await a.read(valid.id)).meta.revision, h.rev);
    assert.ok(!(await a.list()).some(m => m.reason === "before-restore" && m.revision === h.rev && m.id !== valid.id));
  }
  {
    const a = AS.create({indexedDB: null, localStorage: fakeStorage(), now, schedule: cb => cb()}), h = fakeHost(project("LS"));
    a.attach(h); await a.boot(); await assert.rejects(HP.checkpoint("before-restore", () => true, a, h), /IndexedDB/);
  }

  // Crash recovery, Finder open intent, failed launch open, localStorage fallback, autosave disabled, folder-autosave
  {
    const opts = {indexedDB: fakeIDB(), localStorage: fakeStorage(), now, schedule: cb => cb(), locks: null};
    const A = AS.create(opts); A.attach(fakeHost(project("Crashy"))); await A.boot(); await A.save(); clock += 5 * MIN;
    const ext = withGlobals({__waffleOpeningProject: true}, () => AS.create(opts)), fh = fakeHost(project("Opened from Finder")); ext.attach(fh);
    assert.deepEqual([(await ext.boot()).openingFile, fh.replaced.length], [true, 0]);
    const B = AS.create(opts), h2 = fakeHost(project("Starter")); B.attach(h2); const plan = await B.boot();
    assert.deepEqual([plan.action, plan.unclean, plan.snapshots[0].name, h2.replaced.length], ["prompt", true, "Crashy", 0]);
    B.dismiss(plan.snapshots[0].id); const C = AS.create(opts); C.attach(fakeHost(project("Starter"))); assert.deepEqual([(await C.boot()).action, (await C.list()).length], ["none", 1]);
  }
  for (const [name, clean, wantAction, wantPrompts] of [["Crashy", false, "prompt", 1], ["Closed cleanly", true, "none", 0]]) {
    const opts = {indexedDB: fakeIDB(), localStorage: fakeStorage(), now, schedule: cb => cb(), locks: null}; let hide = null, prompts = 0;
    await withGlobals({addEventListener: (t, cb) => { if (t === "pagehide") hide = cb; }}, async () => {
      const A = AS.create(opts), last = fakeHost(project(name)); last.dirty = !clean; A.attach(last); await A.boot(); await A.save();
    });
    if (clean) hide(); clock += 5 * MIN;
    await withGlobals({__waffleOpeningProject: true, document: {querySelector: () => null}, WaffleRecover: {prompt: () => (prompts++, Promise.resolve(null))}}, async () => {
      const B = AS.create(opts), h = fakeHost(project("Starter")); B.attach(h); assert.equal((await B.boot()).openingFile, true); delete globalThis.__waffleOpeningProject;
      B.resumeLaunch(); const plan = await B.boot(); B.resumeLaunch(); assert.deepEqual([await B.boot(), h.replaced.length, plan.action, prompts], [plan, 0, wantAction, wantPrompts]);
      if (!clean) assert.equal(plan.snapshots[0].name, name);
    });
  }
  {
    const A = AS.create({indexedDB: null, localStorage: fakeStorage(), now, schedule: cb => cb()}), h = fakeHost(project("Small"));
    A.attach(h); await A.boot(); const m = await A.save(); assert.deepEqual([A.stats().backend, m.name], ["localStorage", "Small"]);
    clock += 5 * MIN; await A.save(); const list = await A.list(), [latest] = list; assert.equal(list.length, 1);
    assert.deepEqual(await A.refreshRecent(), [{slot: latest.slot, name: "Small", updated: latest.ts, size: latest.size, dirty: latest.dirty, latest: latest.id, kind: latest.kind}]);
    await A.restore(latest.id); assert.equal(h.replaced.at(-1).q.name, "Small");
    h.p = project("Huge", 2, 30000); clock += 5 * MIN; assert.equal(await A.save(), null); assert.match(A.stats().error, /too large for browser recovery storage/);
  }
  {
    let enabled = true, release;
    const A = AS.create({indexedDB: null, localStorage: fakeStorage(), now, serializer: new Promise(r => { release = r; }),
      prefs: {get: (k, fb) => k === "general.autosave" ? enabled : fb}, schedule() {}});
    A.attach(fakeHost(project("Pending"))); const pending = A.save(); enabled = false; release(null);
    assert.deepEqual([await pending, await A.save("hidden", true), await A.list()], [null, null, []]); assert.ok(await A.flush("saved"));
  }
  await require("../support/folder-autosave.cjs")(AS, fakeHost, project("Board"), fakeStorage, now);

  // Renderer restart isolation, pre-release workspace ignored, corrupt snapshot, diagnostics & switch during restore
  {
    const opts = {indexedDB: fakeIDB(), localStorage: fakeStorage(), now, schedule: cb => cb(), locks: null};
    const A = AS.create(opts), h = fakeHost(project("Board")); h.dirty = false; A.attach(h); await A.boot();
    const board = await A.save(), B = AS.create(opts); B.attach(fakeHost(project("Other window"))); await B.boot(); const other = await B.save(); assert.notEqual(board.id, other.id);
    await withGlobals({__waffleRendererRestart: {session: A.session}}, async () => {
      const fresh = AS.create(opts), ed = fakeHost(project("Starter")); fresh.attach(ed); const choice = await fresh.boot();
      assert.deepEqual([choice.action, choice.snapshots.map(m => m.id), ed.replaced.length], ["prompt", [board.id], 0]);
      assert.equal(await fresh.restore(board.id, {copy: true}), true); assert.equal(ed.p.name, "Board (recovered)");
      assert.ok((await fresh.flush()).slot.startsWith("copy:")); assert.equal(await fresh.restore(board.id), true);
      assert.deepEqual([ed.p.name, fresh.slot(), JSON.parse((await fresh.read(other.id)).text).name], ["Board", board.slot, "Other window"]);
    });
  }
  for (const dirty of ["0", "1"]) {
    const ls = fakeStorage(), old = JSON.stringify(project("Pre-release")); ls.setItem("atrium-workspace-v1", old); ls.setItem("atrium-workspace-v1-dirty", dirty);
    const A = AS.create({indexedDB: fakeIDB(), localStorage: ls, now, schedule() {}}), h = fakeHost(project("Starter")); A.attach(h);
    const boot = A.boot(); assert.deepEqual([A.boot(), (await boot).action, await A.list(), h.replaced, ls.getItem("atrium-workspace-v1")], [boot, "none", [], [], old]);
  }
  {
    const ls = fakeStorage(), h = fakeHost(project("Untitled")), A = AS.create({indexedDB: null, localStorage: ls, now, serializer: null, schedule() {}});
    A.attach(h); const saved = await A.flush(); h.p = project("Other"); const other = await A.flush(); const key = (await A.read(saved.id)).meta.data, good = ls.getItem(key);
    for (const bad of ['{"documents":[', JSON.stringify({...project("Broken"), library: false})]) {
      ls.setItem(key, bad); await assert.rejects(A.restore(saved.id), /This snapshot could not be read as a Waffle project/);
      assert.deepEqual([h.replaced, JSON.parse((await A.read(other.id)).text).name], [[], "Other"]);
    }
    ls.setItem(key, good); assert.deepEqual([await A.restore(saved.id), h.p.name], [true, "Untitled"]);
  }
  {
    loadApp("diagnostics"); const rec = WaffleDiagnostics.startPerformance(); const counts = comp => WaffleDiagnostics.performanceSnapshot().rows.find(r => r.component === comp)?.counts;
    const A = AS.create({indexedDB: null, localStorage: fakeStorage(), now, serializer: null, schedule() {}}), h = fakeHost(project("Private snapshot witness"));
    A.attach(h); const draft = await A.flush(); assert.deepEqual([!!draft, counts("autosave").completed, counts("autosave").durable], [true, 1, 0]);
    const replace = h.replaceProject; h.replaceProject = async () => false; assert.deepEqual([await A.restore(draft.id), counts("project").cancelled], [false, 1]);
    h.replaceProject = replace; const pending = A.restore(draft.id), rep = h.p = clone(h.p);
    assert.deepEqual([await pending, h.p, await A.restore(draft.id), counts("project").completed], [false, rep, true, 1]); rec.stop();
  }

  // Per-session states & held-move protection (#938)
  {
    const idb = fakeIDB(), ls = fakeStorage(), idleQueue = []; let clk = now();
    const A = AS.create({indexedDB: idb, localStorage: ls, now: () => clk, serializer: null, schedule: cb => idleQueue.push(cb)});
    const p1 = project("Dup"), p2 = project("Dup"), st1 = A.createSessionState(), st2 = A.createSessionState();
    const sessions = [{id: "s1", project: p1, autosave: st1}, {id: "s2", project: p2, autosave: st2}]; let cur = sessions[0];
    A.attach(Object.assign(fakeHost(p1), {project: () => cur.project, sessions: () => sessions, activeSession: () => cur})); idleQueue.length = 0; A.useSession(st1);
    const m1 = await A.flush(), m2 = await A.flushSession(p2, st2, {dirty: true, revision: 1, reason: "auto"});
    assert.ok(m1.slot === "doc:Dup-d0" && m2 && m2.slot !== m1.slot && m2.slot.startsWith("copy:")); assert.equal(await A.flushSession({name: "Empty", documents: []}, st2), null);
    const saves0 = A.stats().saves; A.schedule(); clk += AS.constants.MAX_WAIT; A.schedule(); await tick(15); assert.equal(idleQueue.length, 1);
    A.pauseSession(st1); cur = sessions[1]; A.useSession(st2); idleQueue.shift()(); await tick(20);
    assert.ok(A.stats().saves === saves0 && (await A.list()).some(m => m.slot === m1.slot && m.ts >= clk));
    let gateRelease, blockNext = true; const gate = new Promise(r => { gateRelease = r; });
    const A2 = AS.create({indexedDB: idb, localStorage: ls, now: () => clk,
      get serializer() { return blockNext ? (blockNext = false, gate.then(() => null)) : null; }, schedule: cb => cb()});
    const stA = A2.createSessionState(), stB = A2.createSessionState(), pA = project("UrgentA"), pB = project("UrgentB");
    let cur2 = {id: "a", project: pA, autosave: stA}; const other2 = {id: "b", project: pB, autosave: stB};
    A2.attach(Object.assign(fakeHost(pA), {project: () => cur2.project, sessions: () => [cur2, other2], activeSession: () => cur2}));
    A2.useSession(stA); const inFlightA = A2.flush("exit"); await Promise.resolve(); cur2 = other2; A2.useSession(stB); const urgentB = A2.flush("exit"); gateRelease();
    const [resA, resB] = await Promise.all([inFlightA, urgentB]); assert.deepEqual([resA, stA.hadPending, resB?.name], [null, true, "UrgentB"]);
    cur2 = {id: "a", project: pA, autosave: stA}; A2.useSession(stA); assert.equal(A2.stats().pending, true); A2.closed(); cur = sessions[0]; A.useSession(st1); st1.dispose();
    assert.notEqual(JSON.parse(ls.getItem("waffle-editor-drafts-v1") || "{}").last?.slot, m1.slot); assert.equal(await A.flushSession(p1, st1), null);
  }
  {
    const idb = fakeIDB(), ls = fakeStorage(), waiters = new Set(), idleQueue = []; let clk = now(), drag = null, putBacks = 0, autoDrain = false;
    const drainIdle = () => { while (idleQueue.length) idleQueue.shift()(); }; const p = project("HeldPart"); p.documents[0].items.push({id: "r1", kind: "part", x: 10, y: 10});
    const endMove = x => { if (x !== undefined) p.documents[0].items[0].x = x; drag = null; for (const f of [...waiters]) { waiters.delete(f); f(); } };
    const h = Object.assign(fakeHost(p), {drag: () => drag, afterWorkspaceGesture: fn => !drag?.before ? fn() : new Promise(r => waiters.add(r)).then(() => h.afterWorkspaceGesture(fn)),
      putMoveBack: () => { if (drag?.before) { putBacks++; endMove(10); } }});
    const A = AS.create({indexedDB: idb, localStorage: ls, now: () => clk, serializer: null, schedule: cb => autoDrain ? setTimeout(cb, 0) : idleQueue.push(cb)});
    A.attach(h); idleQueue.length = 0; drag = {before: true}; p.documents[0].items[0].x = 99; let settled = false;
    const autoSave = A.save("auto").then(m => (settled = true, m)); await tick(20); drainIdle(); await tick(20); assert.deepEqual([settled, A.stats().saves], [false, 0]);
    autoDrain = true; endMove(10); drainIdle(); const m = await autoSave; autoDrain = false; assert.equal(JSON.parse((await A.read(m.id)).text).documents[0].items[0].x, 10);
    clk += 1000; drag = {before: true}; p.documents[0].items[0].x = 88; let hiddenDone = false; const hiddenSave = A.save("hidden", true).then(r => (hiddenDone = true, r));
    await tick(20); assert.deepEqual([hiddenDone, putBacks], [false, 0]); endMove(10); assert.equal(JSON.parse((await A.read((await hiddenSave).id)).text).documents[0].items[0].x, 10);
    clk += 1000; const midSave = A.save("auto"); await tick(10); assert.ok(idleQueue.length >= 1);
    drag = {before: true}; p.documents[0].items[0].x = 77; drainIdle(); await tick(20); assert.equal(A.stats().saves, 2);
    autoDrain = true; endMove(10); drainIdle(); const mm = await midSave; autoDrain = false; assert.equal(JSON.parse((await A.read(mm.id)).text).documents[0].items[0].x, 10);
    clk += 1000; drag = {before: true}; p.documents[0].items[0].x = 66; const cp = await A.save("checkpoint", true, {keep: true, label: "Before edit"});
    assert.deepEqual([putBacks, drag, JSON.parse((await A.read(cp.id)).text).documents[0].items[0].x], [1, null, 10]);
    const savedWait = h.afterWorkspaceGesture; h.afterWorkspaceGesture = undefined; drag = {before: true};
    assert.equal(await A.save("auto"), null); drag = null; h.afterWorkspaceGesture = savedWait; A.closed();
  }
  console.log("autosave: ok");
}
require("../support/async-suite.cjs")(main);
