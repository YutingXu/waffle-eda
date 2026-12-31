"use strict";
// Browser scenario for the editor-interaction group of integration-browser.cjs.
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");
const {readFileSync} = require("node:fs");

function onlyOneOwner() {
  const source = name => readFileSync(path.join(__dirname, "../../app/packages/drc", name), "utf8");
  assert.doesNotMatch(source("drc.js"), /openDialog|drc-panel/);
  assert.doesNotMatch(source("drc-view.js"), /function overlay\(|ctx\.arc\(|#00ff00/);
  assert.match(source("drc-view.js"), /\.renderFor\(host, d, shown\.get\(d\.id\)/);
  assert.match(source("drc-view.js"), /\.groupAt\(host, pane, shown/);
}

async function supersedeRunningBatch(page) {
  for (const action of ["edit", "replace"]) {
    const result = await page.evaluate(async action => {
      const h = WaffleNavHost, board = h.doc(), WorkerClass = globalThis.Worker;
      let started, closed = false;
      const running = new Promise(resolve => {started = resolve;});
      // Hold the actual worker's reply so the edit deterministically races publication.
      // Hook the prototype to cover both a warm board mirror and a newly launched one.
      const post = WorkerClass.prototype.postMessage, terminate = WorkerClass.prototype.terminate;
      let target, receive;
      WorkerClass.prototype.postMessage = function (data, ...rest) {
        if (data.operation === "batch") {
          target = this; receive = this.onmessage;
          this.onmessage = e => {
            if (e.data.type === "result" && e.data.id === data.id) started(true);
            else receive.call(this,e);
          };
        }
        return post.call(this,data,...rest);
      };
      WorkerClass.prototype.terminate = function () {if (this === target) closed = true; return terminate.call(this);};
      try {
        const done = WaffleDRCView.run();
        if (!await Promise.race([running, done.then(() => false)])) throw Error(action + " batch did not reach the worker: " + document.querySelector(".msg-foot")?.textContent);
        if (action === "edit") h.edit(() => {board.name += " edited";});
        else {
          const copy = Waffle.clone(h.project());
          copy.documents.sort((a,b) => Number(b.id === board.id) - Number(a.id === board.id));
          if (!await h.replaceProject(copy,{force:true,dirty:false}) || h.doc() === board || h.doc().id !== board.id)
            throw Error("The replacement must reuse the board ID on a new document");
        }
        const cancelled = (await done) === null;
        return {cancelled, closed, report:!!document.querySelector(".msg-foot button[title='Export an HTML report']")};
      } finally {
        if (target) target.onmessage = receive;
        WorkerClass.prototype.postMessage = post;
        WorkerClass.prototype.terminate = terminate;
      }
    }, action);
    // An edit cancels the batch in the worker, keeping its mirror; a new project terminates it.
    assert.deepEqual(result,{cancelled:true,closed:action === "replace",report:false}, action + " supersedes a running batch");
  }
}

async function incrementalWorker(page) {
  const begin = await page.evaluate(async () => {
    const h = WaffleNavHost, view = WaffleDRCView, p = Waffle.project("Worker checks", []);
    view.setEnabled(false);
    const board = {...Waffle.sheet("pcb","Worker board"),id:"worker-board",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
      items:[{id:"a",kind:"track",layer:"Top",net:"A",width:.2,points:[[0,0],[10,0]]},
        {id:"b",kind:"track",layer:"Top",net:"B",width:.2,points:[[0,5],[10,5]]}]};
    p.documents = [board];
    await h.replaceProject(p,{force:true,dirty:false});
    const calls = [], local = [], restores = [], post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (data, ...rest) {
      if (data.type === "drc") {
        const call = {operation:data.operation,incremental:data.incremental};
        calls.push(call);
        const reply = event => {
          if (event.data.type !== "result" || event.data.id !== data.id) return;
          call.mode = event.data.result?.mode;
          call.seeded = event.data.result?.seeded;
          this.removeEventListener("message",reply);
        };
        this.addEventListener("message",reply);
      }
      return post.call(this,data,...rest);
    };
    // Either checker executing on the editor thread fails this test, including native extras and pours.
    for (const [name, methods] of [["WaffleRules",["drc"]],["WaffleDRC",["batch"]],
        ["WaffleDRCFixes",["checks","online","augment"]],["WaffleDRCPours",["verify","steps"]]]) {
      const before = globalThis[name];
      globalThis[name] = {...before,...Object.fromEntries(methods.map(m => [m,() => {
        local.push(name+"."+m); throw Error("Rule evaluation ran in the editor");
      }]))};
      restores.push(() => {globalThis[name] = before;});
    }
    window.workerChecks = {calls,local,restore() {Worker.prototype.postMessage=post; for (const f of restores) f();}};
    WaffleJournal.sync(h.project());
    const run = async () => {
      const result = await view.run();
      const {ms,...stats} = result.stats;
      return {result:{...result,stats},markers:view.violations(board.id)};
    };
    const disabled = await run(), repeated = await run();
    view.setEnabled(true);
    const enabled = await run();
    return {disabled,repeated,enabled};
  });
  try {
    assert.ok(begin.enabled.result.complete);
    assert.equal(begin.enabled.result.violations.filter(v => v.type === "clearance").length,0);
    assert.deepEqual(begin.disabled,begin.enabled,"disabling Online DRC preserves manual findings and markers");
    assert.deepEqual(begin.repeated,begin.disabled,"an unseeded manual rerun preserves the findings");
    await page.evaluate(() => {
      const h=WaffleNavHost;
      h.edit(() => {h.doc().items[1].points = [[0,.05],[10,.05]];});
    });
    await page.waitForFunction(() => WaffleDRCView.violations("worker-board").some(v => v.type === "clearance"));
    await page.evaluate(() => {
      const h=WaffleNavHost;
      h.edit(() => {h.doc().items[1].points = [[0,5],[10,5]];});
    });
    await page.waitForFunction(() => WaffleDRCView.status() === null &&
      !WaffleDRCView.violations("worker-board").some(v => v.type === "clearance"));
    const {local,calls,cached} = await page.evaluate(async () => {
      const result = await WaffleDRCView.check();
      return {local:workerChecks.local,calls:workerChecks.calls,cached:[result.mode,result.violations.length]};
    });
    assert.deepEqual(cached,["none",await page.evaluate(() => WaffleDRCView.violations("worker-board").length)]);
    assert.deepEqual(local,[]);
    const batches = calls.filter(call => call.operation === "batch");
    assert.deepEqual(batches.map(call => call.seeded),[false,false,true]);
    assert.equal(batches[1].incremental,true,"a disabled rerun still reuses the mirror");
    assert.ok(calls.filter(c => c.operation === "online" && c.incremental && c.mode === "incremental").length >= 2,
      "both edits must use the batch worker's mirror and incremental rules: " + JSON.stringify(calls));
  } finally {await page.evaluate(() => workerChecks.restore());}
}

// Online DRC keeps one warm worker mirror per visible board: an idle pause, an edit during a check,
// an undone delete and an edit to another document all stay incremental, with no reset and no
// termination. Previous findings stay published (pending) until the new result replaces them, and
// unchanged findings keep their editor objects.
async function warmWorker(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost, A = Waffle, p = A.project("Warm worker", []), K = WaffleChecks;
    const track = (id, net, y) => ({id,kind:"track",layer:"Top",net,width:.2,points:[[0,y],[10,y]]});
    p.documents = [{...A.sheet("schematic","Warm sheet"),id:"warm-sheet",items:[]},
      {...A.sheet("pcb","Warm board"),id:"warm-board",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
        items:[track("a","A",0),track("b","B",5),track("c","C",9),track("d","D",11)]}];
    const log = window.warm = {calls:[], resets:0, terminated:0, idle:[], converted:0, held:null};
    // Count conversions to findings: the board's adapter reads this object.
    const D = WaffleDRCFindings; globalThis.WaffleDRCFindings = {...D, fromDRC(...args) {log.converted++; return D.fromDRC(...args);}};
    const W = Worker.prototype, post = W.postMessage, terminate = W.terminate, setTimer = window.setTimeout;
    // (the check worker: the one sent a board or a check. The design worker's own 30 s idle wait lets that one go.)
    const checking = new WeakSet();
    W.postMessage = function (data, ...rest) {
      if (data?.type === "reset" || data?.type === "drc") checking.add(this);
      if (data?.type === "reset") log.resets++;
      if (data?.type === "drc") {
        const call = {operation:data.operation, incremental:data.incremental};
        log.calls.push(call);
        const reply = e => {
          if (e.data.type !== "result" || e.data.id !== data.id) return;
          call.mode = e.data.result?.mode;
          // (the findings come as a table: finding-table.js)
          call.partial = e.data.result?.partial; call.sent = e.data.result?.violations?.length ?? e.data.result?.violationsTable?.rows; call.all = e.data.result?.serials?.length;
          this.removeEventListener("message", reply);
        };
        this.addEventListener("message", reply);
        if (log.hold && data.operation === "online") {
          // Hold this reply until the test releases it.
          log.hold = false;
          const target = this, receive = this.onmessage;
          this.onmessage = e => {
            if (e.data.id === data.id && e.data.type === "result") log.held = () => {target.onmessage = receive; receive.call(target, e);};
            else receive.call(target, e);
          };
        }
      }
      return post.call(this, data, ...rest);
    };
    W.terminate = function () {if (checking.has(this)) log.terminated++; return terminate.call(this);};
    window.setTimeout = function (fn, ms, ...rest) {
      const id = setTimer.call(this, fn, ms, ...rest);
      if (ms === 30000) log.idle.push({id, fn});
      return id;
    };
    log.restore = () => {W.postMessage = post; W.terminate = terminate; window.setTimeout = setTimer; globalThis.WaffleDRCFindings = D;};
    await h.replaceProject(p,{force:true,dirty:false});
    log.terminated = 0; // the replaced project's worker
    h.selectDocument("warm-board");
    WaffleJournal.sync(h.project());
    await WaffleDRCView.run();
  });
  const settle = want => page.waitForFunction(want => WaffleDRCView.status() === null &&
    WaffleDRCView.violations("warm-board").some(v => v.type === "clearance") === want, want);
  const edit = (y, id = "b") => page.evaluate(([y, id]) => {
    const h = WaffleNavHost;
    h.edit(() => {h.doc().items.find(i => i.id === id).points = [[0,y],[10,y]];});
  }, [y, id]);
  const marks = () => page.evaluate(() => warm.converted);
  try {
    await edit(.05); await settle(true);
    // A 30 s pause: the idle timer fires, but Online DRC keeps the visible board's worker.
    await page.evaluate(() => {for (const t of warm.idle.splice(0)) {clearTimeout(t.id); t.fn();}});
    await edit(5); await settle(false);
    await edit(.05); await settle(true);
    // An unrelated edit: unchanged findings keep their converted form, and while the check is
    // on its way the previous findings stay published as pending.
    const before = await page.evaluate(() => ({converted:warm.converted, n:WaffleDRCView.violations("warm-board").length}));
    await page.evaluate(() => {warm.hold = true;});
    await edit(9.2, "c");
    await page.waitForFunction(() => !!warm.held);
    const during = await page.evaluate(() => ({pending:WaffleChecks.meta("warm-board","drc")?.pending, n:WaffleDRCView.published("warm-board").length,
      status:WaffleDRCView.status()}));
    assert.deepEqual(during, {pending:true, n:before.n, status:"Checking…"}, "the previous findings stay until the new result");
    // An edit while that check is in flight supersedes it without terminating the worker.
    await edit(9.4, "c");
    await page.evaluate(() => warm.held());
    await settle(true);
    const after = await page.evaluate(() => ({converted:warm.converted, n:WaffleDRCView.violations("warm-board").length}));
    assert.equal(after.n, before.n);
    console.log("DRC findings converted for an unrelated edit:", after.converted - before.converted, "of", after.n);
    assert.ok(after.converted - before.converted < after.n, "unchanged findings keep their converted form");
    // Undo of a delete reinserts a row in the middle of the list.
    await page.evaluate(() => {const h = WaffleNavHost; h.edit(() => {h.doc().items.splice(2, 1);});});
    await page.waitForFunction(() => WaffleDRCView.status() === null);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => WaffleDRCView.status() === null && WaffleNavHost.doc().items[2]?.id === "c");
    // An edit to another document, from the board and after visiting that document.
    await page.evaluate(() => {
      const h = WaffleNavHost, sheet = h.project().documents.find(d => d.id === "warm-sheet");
      h.edit(() => {sheet.items.push({id:"note-1",kind:"label",x:1,y:1,text:"n"});});
    });
    await edit(5); await settle(false);
    await page.evaluate(async () => {
      const h = WaffleNavHost, sheet = h.project().documents.find(d => d.id === "warm-sheet");
      await h.selectDocument("warm-sheet");
      h.edit(() => {sheet.items.push({id:"note-2",kind:"label",x:2,y:2,text:"n"});});
      await h.selectDocument("warm-board");
    });
    await edit(.05); await settle(true);
    const log = await page.evaluate(() => ({calls:warm.calls, resets:warm.resets, terminated:warm.terminated}));
    console.log("warm DRC worker:", JSON.stringify(log));
    assert.equal(log.terminated, 0, "the check worker was not terminated");
    assert.equal(log.resets, 1, "only Manual DRC sent the board");
    const online = log.calls.filter(c => c.operation === "online");
    assert.ok(online.length >= 8 && online.every(c => c.incremental), "every online check used the mirror");
    assert.ok(online.every(c => c.mode == null || c.mode === "incremental" || c.mode === "none"),
      "every completed online check was incremental: " + JSON.stringify(online));
    // A reply leaves out the findings the editor holds from the reply it named.
    const partial = online.filter(c => c.partial);
    assert.ok(partial.length >= 4 && partial.some(c => c.all > 0 && c.sent < c.all), "online replies carry only new findings: " + JSON.stringify(online));
  } finally {await page.evaluate(() => warm.restore());}
}

// A record that only changes stored length-tuning meanders does not repeat the whole-board pass: the
// journal counts such records (documentVersions().meanders). Nor does a tuning target; a change that rules read does.
async function meanderRecords(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost, A = Waffle, U = WaffleJournal, p = A.project("Meanders", []);
    const track = (id, net, y) => ({id,kind:"track",layer:"Top",net,width:.2,points:[[0,y],[10,y]]});
    p.documents = [{...A.sheet("pcb","Meander board"),id:"meander-board",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
      items:[track("a","A",0),track("b","B",.05),track("c","C",9)]}];
    const log = window.meander = {modes:[]};
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (data, ...rest) {
      if (data?.type === "drc" && data.operation === "online") {
        const reply = e => {
          if (e.data.type !== "result" || e.data.id !== data.id) return;
          log.modes.push(e.data.result?.mode);
          this.removeEventListener("message", reply);
        };
        this.addEventListener("message", reply);
      }
      return post.call(this, data, ...rest);
    };
    log.restore = () => {Worker.prototype.postMessage = post;};
    await h.replaceProject(p,{force:true,dirty:false});
    U.sync(h.project());
    await WaffleDRCView.run();
  });
  const settled = () => page.waitForFunction(() => WaffleDRCView.status() === null);
  const step = async edit => {
    const before = await page.evaluate(() => meander.modes.length);
    await page.evaluate(edit);
    await page.waitForFunction(n => meander.modes.length > n, before);
    await settled();
    return page.evaluate(n => meander.modes.slice(n), before);
  };
  const counts = () => page.evaluate(() => {const v = WaffleJournal.documentVersions(WaffleNavHost.doc()); return {outer:v.outer, meanders:v.meanders};});
  try {
    await settled();
    const start = await counts();
    // A tuning commit: the meander record and the retuned track, in one edit.
    const tuned = await step(() => {
      const h = WaffleNavHost, board = h.doc();
      h.edit(() => {
        board.lengthTuning = {version:1, groups:[], targets:{}, meanders:[{id:"m1", kind:"single", net:"C", source:{trackId:"c"}}]};
        board.items.find(i => i.id === "c").points = [[0,9],[5,9.4],[10,9]];
      });
    });
    const first = await counts();
    assert.ok(first.outer > start.outer && first.outer - start.outer === first.meanders - start.meanders, "the journal counts the commit's record outside the items as a meander record: " + JSON.stringify([start, first]));
    assert.ok(tuned.length && tuned.every(mode => mode === "incremental" || mode === "none"), "a tuning commit is checked incrementally: " + JSON.stringify(tuned));
    // A later commit on the same store: another meander record and the track again.
    const again = await step(() => {
      const h = WaffleNavHost, board = h.doc();
      h.edit(() => {board.lengthTuning.meanders.push({id:"m2", kind:"single", net:"C", source:{trackId:"c"}});
        board.items.find(i => i.id === "c").points = [[0,9],[10,9]];});
    });
    const second = await counts();
    assert.ok(second.outer > first.outer && second.outer - first.outer === second.meanders - first.meanders, "a later meander record is counted too: " + JSON.stringify([first, second]));
    assert.ok(again.length && again.every(mode => mode === "incremental" || mode === "none"), "a later tuning commit is checked incrementally: " + JSON.stringify(again));
    // A tuning target is read by length tuning alone, no rule reads it; the outline is read by rules and checks the whole board.
    const target = await step(() => {
      const h = WaffleNavHost, board = h.doc();
      h.edit(() => {board.lengthTuning.targets = {C:{length:12, tolerance:.1}};});
    });
    assert.equal((await counts()).meanders, second.meanders, "a tuning target is not a meander record");
    assert.ok(target.length && target.every(mode => mode === "none"), "a tuning target checks nothing again: " + JSON.stringify(target));
    const outline = await step(() => {
      const h = WaffleNavHost, board = h.doc();
      h.edit(() => {board.outline = [[-2,-2],[12,-2],[12,12.5],[-2,12.5]];});
    });
    assert.ok(outline.includes("full"), "an outline edit repeats the whole-board pass: " + JSON.stringify(outline));
    assert.ok(await page.evaluate(() => WaffleDRCView.violations("meander-board").some(v => v.type === "clearance")), "the findings are still published");
  } finally {await page.evaluate(() => meander.restore());}
}

// The first Manual DRC after opening a board, before anything recorded the journal.
async function freshManual(page) {
  const r = await page.evaluate(async () => {
    const h = WaffleNavHost, p = Waffle.project("Fresh", []);
    p.documents = [{...Waffle.sheet("pcb","Fresh board"),id:"fresh",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
      items:[{id:"a",kind:"track",layer:"Top",net:"A",width:.2,points:[[0,0],[10,0]]},
        {id:"b",kind:"track",layer:"Top",net:"B",width:.2,points:[[0,.05],[10,.05]]}]}];
    await h.replaceProject(p,{force:true,dirty:false});
    const unrecorded = !WaffleJournal.documentVersions(h.doc(), h.project(), true);
    const result = await WaffleDRCView.run();
    return {unrecorded, total:result?.total ?? null, clearance:result?.violations.some(v => v.type === "clearance"),
      foot:document.querySelector(".msg-foot")?.textContent || ""};
  });
  assert.equal(r.unrecorded, true, "the board has no journal versions yet");
  assert.ok(r.total > 0 && r.clearance && !/Run DRC to check this revision/.test(r.foot), "the first Manual DRC publishes: " + JSON.stringify(r));
}

// With Online DRC off, the PCB HUD reads the last Manual DRC's findings after an edit.
async function hudAfterManual(page) {
  const r = await page.evaluate(async () => {
    const h = WaffleNavHost;
    WaffleDRCView.setEnabled(false);
    try {
      await WaffleDRCView.run();
      const id = h.doc().id, n = WaffleDRCView.published(id).length;
      h.edit(() => {h.doc().items[0].width = .21;});
      return {n, after:WaffleDRCView.published(id).length, current:WaffleDRCView.violations(id).length};
    } finally {WaffleDRCView.setEnabled(true);}
  });
  assert.ok(r.n > 0 && r.after === r.n && r.current === 0, "the HUD keeps the last manual findings: " + JSON.stringify(r));
}

// With Online DRC off, a Manual DRC superseded by an edit leaves no check coming: the findings
// kept for it are withdrawn instead of staying published.
async function supersededManualOffline(page) {
  const r = await page.evaluate(async () => {
    const h = WaffleNavHost, p = Waffle.project("Superseded", []), K = WaffleChecks;
    p.documents = [{...Waffle.sheet("pcb","Superseded"),id:"superseded",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
      items:[{id:"a",kind:"track",layer:"Top",net:"A",width:.2,points:[[0,0],[10,0]]},
        {id:"b",kind:"track",layer:"Top",net:"B",width:.2,points:[[0,.05],[10,.05]]}]}];
    await h.replaceProject(p,{force:true,dirty:false});
    WaffleDRCView.setEnabled(false);
    try {
      await WaffleDRCView.run();
      const before = K.violations({scope:"superseded", source:"drc"}).length;
      const second = WaffleDRCView.run();
      h.edit(() => {h.doc().items.find(i => i.id === "b").points = [[0,5],[10,5]];});
      const out = await second;
      // (The edit's checks follow it in the frame.)
      await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
      return {before, out:out ?? null, after:K.violations({scope:"superseded", source:"drc"}).length, status:WaffleDRCView.status()};
    } finally {WaffleDRCView.setEnabled(true);}
  });
  assert.ok(r.before > 0);
  assert.deepEqual({out:r.out, after:r.after, status:r.status}, {out:null, after:0, status:null}, "the superseded run's findings are withdrawn");
}

// A page whose board worker cannot start never checks on the editor thread: Manual and Online DRC are
// reported as unavailable while the editor keeps taking edits, and each new request tries the worker again.
async function workerUnavailable(browser) {
  const setup = async () => {
    const h = WaffleNavHost, p = Waffle.project("No worker", []);
    p.documents = [{...Waffle.sheet("pcb","No worker"),id:"nw",outline:[[-2,-2],[12,-2],[12,12],[-2,12]],
      items:[{id:"a",kind:"track",layer:"Top",net:"A",width:.2,points:[[0,0],[10,0]]},
        {id:"b",kind:"track",layer:"Top",net:"B",width:.1,points:[[0,.05],[10,.05]]},
        {id:"v",kind:"via",layer:"Multi",net:"A",x:5,y:3,diameter:.3,drill:.25}]}];
    const engines = [["WaffleRules",["drc"]],["WaffleDRC",["batch"]],["WaffleDRCFixes",["checks","online","augment"]],["WaffleDRCPours",["verify","steps"]]];
    await WaffleLazy.need(["WaffleDRCView", "WaffleMessages", "WaffleEditorWorkflows",
      ...engines.map(([name]) => name).filter(name => !globalThis[name] && WaffleLazy.modules().includes(name))]);
    // Any rule engine executing in the editor from here on is recorded and fails.
    const local = window.localRuleRuns = [];
    for (const [name, methods] of engines) if (globalThis[name]) globalThis[name] = {...globalThis[name],
      ...Object.fromEntries(methods.map(m => [m, () => {local.push(name+"."+m); throw Error("Rule evaluation ran in the editor");}]))};
    await h.replaceProject(p,{force:true,dirty:false});
  };
  const manual = async () => {
    const key = v => [v.type, v.ruleId, v.id, v.otherId].join("|");
    const result = await WaffleDRCView.run();
    let macro;
    try {macro = (await WaffleButter.run("butter.macros.check-design-rules", {})).result.total;}
    catch (error) {macro = "failed: " + error.message;}
    return {manual:result && result.violations.map(key).sort(), total:result?.total ?? null, macro};
  };
  const state = () => ({status:WaffleDRCView.status(), store:WaffleChecks.meta("nw","drc")?.unavailable ?? null,
    foot:document.querySelector(".msg-foot")?.textContent || "", local:window.localRuleRuns.slice(),
    rerun:[...document.querySelectorAll(".msg-head button")].some(b => b.textContent.trim() === "Run DRC" && !b.disabled)});
  const move = y => {const h = WaffleNavHost; h.edit(() => {h.doc().items[1].points = [[0,y],[10,y]];}); return h.doc().items[1].points[0][1];};
  const open = async block => {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    if (block) await page.addInitScript(() => {
      const Real = window.Worker, Blocked = function () {throw new DOMException("blocked", "SecurityError");};
      Blocked.prototype = Real.prototype;
      window.madeWorkers = [];
      window.blockWorkers = () => {window.Worker = Blocked;};
      window.allowWorkers = () => {window.Worker = class extends Real {constructor(...args) {super(...args); window.madeWorkers.push(this);}};};
      window.blockWorkers();
    });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(() => WafflePrefs.set("butter.macros", true));
    await page.waitForFunction(() => Boolean(globalThis.WaffleKeymap?.command("butter.macros.check-design-rules")));
    await page.evaluate(setup);
    return page;
  };
  const normal = await open(false), blocked = await open(true);
  try {
    const expected = await normal.evaluate(manual);
    assert.ok(expected.total > 0 && expected.macro > 0);
    // Manual DRC and the macro's rule check fail instead of running in the editor.
    const failed = await blocked.evaluate(manual);
    assert.equal(failed.manual, null, "Manual DRC publishes nothing without its worker");
    assert.match(String(failed.macro), /^failed: .*board worker could not start/, "the macro's rule check fails without its worker");
    let seen = await blocked.evaluate(state);
    assert.equal(seen.status, "DRC unavailable");
    assert.match(seen.store || "", /board worker could not start/, "the check store carries the reason");
    assert.match(seen.foot, /Could not run the design rule check\. .*The board worker could not start\./);
    assert.ok(seen.rerun, "Messages keeps its Run DRC action");
    // Online DRC: each edit is applied at once and reports the check as unavailable. After two starts that failed in a
    // row nothing is started any more, and one notice says so.
    for (const y of [5, .05]) {
      assert.equal(await blocked.evaluate(move, y), y, "the editor applies the edit");
      await blocked.waitForFunction(() => WaffleDRCView.status() === "DRC unavailable" && !!WaffleChecks.meta("nw","drc")?.unavailable);
    }
    const notice = blocked.locator(".fault-notice");
    await notice.waitFor();
    assert.match(await notice.innerText(), /Design rule checks stopped working\. What was shown may be out of date\./);
    seen = await blocked.evaluate(state);
    assert.deepEqual(seen.local, [], "no rule engine ran in the editor");
    assert.equal(await blocked.evaluate(() => WaffleDRCView.violations("nw").length), 0, "an unavailable check shows no findings");
    // Once a worker can start, Messages' Run DRC and the next edits check in it.
    await blocked.evaluate(() => {
      window.allowWorkers();
      [...document.querySelectorAll(".msg-head button")].find(b => b.textContent.trim() === "Run DRC").click();
    });
    await blocked.waitForFunction(() => WaffleDRCView.status() === null && WaffleDRCView.violations("nw").length > 0 &&
      !/Could not run/.test(document.querySelector(".msg-foot")?.textContent || ""));
    assert.deepEqual(await blocked.evaluate(manual), expected, "the retried worker finds what a normal page finds");
    await blocked.evaluate(move, 5);
    await blocked.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.violations("nw").some(v => v.type === "clearance"));
    await blocked.evaluate(move, .05);
    await blocked.waitForFunction(() => WaffleDRCView.status() === null && WaffleDRCView.violations("nw").some(v => v.type === "clearance"));
    assert.equal(await blocked.locator(".fault-notice").count(), 0, "the notice is gone");
    // The running worker is lost, and no other starts: after two failed starts, Try Again brings the checks back without another edit.
    await blocked.evaluate(() => {
      window.blockWorkers();
      for (const w of window.madeWorkers) w.onerror?.(new ErrorEvent("error", {message:"Out of memory"}));
    });
    for (const y of [4, 5]) {
      await blocked.evaluate(move, y);
      await blocked.waitForFunction(() => WaffleDRCView.status() === "DRC unavailable");
    }
    await notice.waitFor();
    assert.match(await notice.innerText(), /Design rule checks stopped working\./);
    await blocked.evaluate(() => window.allowWorkers());
    await notice.getByRole("button", {name:"Try again"}).click();
    await blocked.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.violations("nw").some(v => v.type === "clearance") &&
      !/Design rule/.test(document.querySelector(".fault-notice")?.innerText || ""));
    assert.ok((await blocked.evaluate(() => WaffleDiagnostics.services())).some(row => row.service === "drc" && row.outcome === "failed"));
    // One notice for all that has failed. Dismissed, it stays away until something else fails.
    await blocked.evaluate(() => {
      for (const {key} of WaffleFaults.failed()) WaffleFaults.retry(key);
      window.lose = ["One","Two"].map(id => WaffleFaults.service({id, owner:"test", recovery:"discard", restarts:0, name:id, says:id + " stopped."}));
      WaffleFaults.lost(window.lose[0], "crash");
    });
    assert.match(await notice.innerText(), /^One stopped\./);
    await notice.getByRole("button", {name:"Close"}).click();
    assert.equal(await notice.count(), 0);
    await blocked.evaluate(() => { WaffleFaults.lost(window.lose[0], "crash"); });
    assert.equal(await notice.count(), 0);
    await blocked.evaluate(() => { WaffleFaults.lost(window.lose[1], "crash"); });
    assert.match(await notice.innerText(), /^Some background work stopped\.[^]*One stopped\.[^]*Two stopped\./);
    await blocked.evaluate(() => { for (const key of window.lose) WaffleFaults.close(key); });
    assert.equal(await notice.count(), 0);
    seen = await blocked.evaluate(state);
    assert.deepEqual({local:seen.local, store:seen.store}, {local:[], store:null}, "the recovered checks ran in the worker");
  } finally {await normal.close(); await blocked.close();}
}

// Suspends the Insights of the boards of insightStatus() before their first step, until release().
const holdInsights = () => {
  const held = new Map(), open = new Set(), canceled = [];
  globalThis.insightsHeld = {held,
    release(id) {const go=held.get(id); held.delete(id); open.add(id); go();},
    stale() {for (const go of canceled.splice(0)) go();},
    rehold() {open.clear();}, restore() {open.has = () => true;}};
  let service;
  Object.defineProperty(globalThis, "WaffleFollow", {configurable:true, get:() => service, set(real) {
    service = {...real, client:spec => real.client(spec.id !== "insights" ? spec : {...spec, *start(d, ...rest) {
      if (d.id.startsWith("d03-") && !open.has(d.id)) {
        let go, went = false;
        const wait = new Promise(resolve => {go = resolve;});
        held.set(d.id, go);
        try {yield wait; went = true;}
        finally {if (!went) {if (held.get(d.id) === go) held.delete(d.id); canceled.push(go);}}
      }
      return yield* spec.start(d, ...rest);
    }})};
  }});
};
async function insightStatus(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleDRCView", "WaffleInsightsUI", "WaffleChecks"]);
    const h = WaffleNavHost, A = Waffle, project = A.project("Checks status", []);
    const board = (id, items = []) => ({...A.sheet("pcb", id), id, items, outline:[[0,0],[15,0],[15,15],[0,15]]});
    const pad = (id, x, y) => ({id,kind:"pad",x,y,layer:"Top",net:"SIG",shape:"circle",w:.8,h:.8});
    const bend = {id:"bend",kind:"track",layer:"Top",net:"SIG",width:.4,points:[[4,4],[8,4],[5,5]]};
    project.documents = [board("d03-acute", [pad("a",4,4), bend, pad("b",5,5)]), board("d03-zero"),
      {...A.sheet("drawing", "Drawing"), id:"d03-drawing"}];
    window.checkStatus = {...insightsHeld, read() {
        const id=h.doc().id, status=document.getElementById("status-problems");
        return {id, revision:h.authoredRevision(), state:status.dataset.state, text:status.textContent, busy:status.getAttribute("aria-busy"),
          drc:WaffleDRCView.status(), pending:WaffleChecks.meta(id,"drc")?.pending,
          findings:WaffleChecks.problemReport(h.project()).active.map(v=>[v.doc,v.check])};
      },
    };
    if (!await h.replaceProject(project,{force:true,dirty:false})) throw Error("Checks status fixture did not open");
  });
  const ready = id => page.waitForFunction(id => {
    const s=checkStatus.read();
    return s.id===id && s.drc===null && s.pending===false;
  }, id);
  const read = () => page.evaluate(() => checkStatus.read());
  const release = async id => {await page.waitForFunction(id => checkStatus.held.has(id), id); await page.evaluate(id => checkStatus.release(id), id);};
  const assertChecking = (state, note) => assert.deepEqual([state.state,state.text,state.busy], ["checking","Checking…","true"], note);
  // The board that was left with its Insights under way is not known to be good: the status says so beside the count.
  const settled = () => page.locator('#status-problems[data-state="hint"]', {hasText:/^0 problems · d03-acute to check$/}).waitFor();
  await ready("d03-acute");
  const before = await read();
  assert.deepEqual(before.findings, [], "DRC has verified zero problems");
  await page.waitForFunction(() => checkStatus.held.has("d03-acute")); // (the first Insights are genuinely under way)
  console.log("D03 after DRC zero, initial Insights queued", before);
  assertChecking(before, "the board cannot settle green while Insights is pending");
  await page.evaluate(() => WaffleNavHost.selectDocument("d03-zero"));
  await ready("d03-zero");
  await page.evaluate(() => checkStatus.stale());
  assertChecking(await read(), "a cancelled completion does not settle the new board");
  await release("d03-zero");
  await settled();
  assert.deepEqual((await read()).findings, [], "actual completed zero, with no old-board findings");
  await page.evaluate(() => {checkStatus.rehold(); WaffleFollow.plan("insights",{force:true,now:true});});
  assertChecking(await read(), "a new queued pass updates the status without a finding publication");
  await page.evaluate(() => WaffleFollow.cancel("insights"));
  await settled();
  assert.ok(await page.evaluate(async () => {
    const h=WaffleNavHost, prior=h.doc(), replacement=Waffle.clone(h.project());
    replacement.documents.sort((a,b) => Number(b.id===prior.id)-Number(a.id===prior.id));
    WaffleFollow.plan("insights",{force:true,now:true});
    return await h.replaceProject(replacement,{force:true,dirty:false}) && h.doc()!==prior && h.doc().id===prior.id;
  }),"a replacement project reuses the old board ID with a new board object");
  await ready("d03-zero");
  await page.evaluate(() => checkStatus.stale());
  assertChecking(await read(),"a cancelled completion does not settle a replacement with the same ID");
  await release("d03-zero");
  await settled();
  await page.evaluate(() => checkStatus.rehold());
  await page.evaluate(() => WaffleFollow.queue("insights",WaffleNavHost.doc(),"idle",{heavy:true}));
  assert.equal((await read()).state,"hint","optional heavier work does not replace a completed zero");
  await page.evaluate(() => WaffleNavHost.selectDocument("d03-drawing"));
  assert.equal((await read()).state,"hint","an ineligible document does not count another board's pending task");
  await page.evaluate(() => {checkStatus.rehold(); return WaffleNavHost.selectDocument("d03-acute");});
  await ready("d03-acute");
  const again = await read();
  assertChecking(again);
  await release("d03-acute");
  await page.locator('#status-problems[data-state="hint"]').waitFor();
  const complete = await read();
  console.log("D03 first Insights publication", complete);
  assert.equal(complete.revision, again.revision);
  assert.deepEqual(complete.findings, [["d03-acute","layout.acuteAngle"]]);
  await page.evaluate(() => {checkStatus.rehold(); WaffleFollow.plan("insights",{force:true,now:true});});
  assert.equal((await read()).state,"hint","pending Insights retains findings already known");
  await page.evaluate(() => {WaffleInsightsUI.setEnabled(false,{quiet:true}); checkStatus.restore();});
  await page.locator('#status-problems[data-state="ok"]').waitFor();
  assert.equal((await read()).text,"0 problems");
  console.log("D03 same-board check, stale completion, actual zero, cancellation, optional and ineligible work, known findings and disabled Insights passed");
}

async function run(browser) {
  onlyOneOwner();
  const page = await browser.newPage({viewport:{width:1440,height:960}}), errors = [];
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(holdInsights);
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleDRC", "WaffleMessages", "WaffleEditorWorkflows"]);
      await WaffleNavHost.act("drc");
      const client = WaffleLivePourClient;
      let release;
      const held = new Promise(resolve => {release=resolve;});
      globalThis.WaffleLivePourClient = {...client, async check(...args) {
        if (args[4].operation === "batch") await held;
        return client.check(...args);
      }};
      window.releaseDRC = () => {globalThis.WaffleLivePourClient=client; release();};
      window.drc = WaffleDRCView.run({});
    });
    const messages = page.locator(".msg-panel");
    const grid = messages.locator(".msg-grid");
    assert.equal(await grid.getAttribute("aria-busy"), "true");
    assert.match(await messages.locator(".msg-foot").innerText(), /Checking/);
    assert.equal(await page.locator('#status-problems[data-state="checking"]').count(), 1);
    assert.equal(await messages.getByText(/No messages|No problems/).count(), 0);
    assert.equal(await messages.getByRole("button", {name:"Report…", exact:true}).count(), 0);
    await page.evaluate(async () => {
      const h = WaffleNavHost;
      h.edit(() => {
        const tracks = h.doc().items.filter(i => i.kind === "track");
        const a = tracks[0], b = tracks.find(i => i.net && i.net !== a.net);
        a.points = b.points.map(([x,y]) => [x,y + .05]);
      });
      releaseDRC();
      await window.drc;
    });
    await page.waitForFunction(() => document.querySelector(".msg-foot")?.textContent.includes("Run DRC to check this revision."));
    assert.equal(await messages.getByRole("button", {name:"Report…", exact:true}).count(), 0, "the old revision cannot export a success");
    await page.evaluate(async () => {
      await WaffleNavHost.act("drc");
      window.resultRows = WaffleMessages.messages().filter(m => m.group === "DRC");
    });
    assert.ok(await page.evaluate(() => resultRows.some(m => m.drc?.type === "clearance")));
    assert.equal(await page.locator("dialog.drc-panel").count(), 0);
    await messages.locator("button").filter({hasText:/^Units: mm$/}).evaluate(button => button.click());
    assert.ok(await page.evaluate(() => WaffleMessages.messages().some(m => m.drc?.actual != null && /mil/.test(m.text))));
    await messages.getByRole("searchbox").fill("Clearance");
    await messages.locator(".msg-grid tr[data-no]").filter({hasText:"Clearance"}).first().click();
    await messages.locator("button").filter({hasText:/^Locate other object$/}).evaluate(button => {
      if (button.disabled) throw Error("A two-object clearance row must allow locating the other object");
      button.click();
    });
    assert.ok(await page.evaluate(() => WaffleNavHost.selection().some(id => resultRows.some(m => m.drc?.otherId === id))));
    await messages.getByRole("searchbox").fill("rules passed");
    await grid.getByText(/rules passed/).click();
    await messages.getByRole("searchbox").fill("");
    assert.ok(await page.evaluate(() => WaffleMessages.messages().some(m => m.group === "DRC" && m.source === "Rule summary" && /: passed$/.test(m.text))));
    await page.evaluate(() => WaffleNavHost.act("rules"));
    const apply = page.getByRole("button", {name:"Save and run DRC", exact:true});
    await apply.click();
    await messages.locator("button").filter({hasText:/^Report…$/}).waitFor({state:"attached"});
    assert.equal(await page.locator("dialog.drc-panel").count(), 0);
    await page.evaluate(async () => {
      const h = WaffleNavHost, original = WaffleLazy, painter = await WaffleLazy.need("WaffleDRCMarkers");
      window.markerLoads = 0;
      window.loadMarkers = () => {};
      delete globalThis.WaffleDRCMarkers;
      globalThis.WaffleLazy = {...original, need(names) {
        if (names !== "WaffleDRCMarkers") return original.need(names);
        markerLoads++;
        return new Promise((resolve, reject) => {
          window.loadMarkers = () => {
            if (markerLoads === 1) reject(Error("Injected marker load failure"));
            else {globalThis.WaffleDRCMarkers = painter; resolve(painter);}
          };
        });
      }};
      window.restoreLazy = () => {globalThis.WaffleLazy = original;};
      await WaffleDRCView.run({});
      window.markHit = () => {
        const d = h.doc(), p = h.panes().find(x => x.active);
        const v = WaffleDRCView.violations(d.id).find(v => v.type === "clearance" && v.at);
        const r = p.canvas.getBoundingClientRect(), [x,y] = p.view.worldToScreen(v.at);
        return WaffleDRCView.groupAt(p,r.left+x,r.top+y)?.members.length || 0;
      };
    });
    await page.waitForFunction(() => markerLoads === 1);
    assert.equal(await page.evaluate(() => markHit()), 0, "cold markers have no pointer target");
    await page.evaluate(() => {loadMarkers();});
    await page.waitForFunction(() => document.getElementById("status").textContent.includes("Injected marker load failure"));
    assert.equal(await page.evaluate(() => markHit()), 0, "a failed painter leaves no fallback hit");
    await page.evaluate(() => WaffleDRCView.run({}));
    await page.waitForFunction(() => markerLoads === 2);
    await page.evaluate(() => {loadMarkers(); restoreLazy();});
    await page.waitForFunction(() => markHit() > 0);
    await page.evaluate(async () => {
      const loader = WaffleLazy;
      globalThis.WaffleLazy = {...loader, has:names => !names.includes("WaffleDRCView") && loader.has(names), need:names =>
        names.includes("WaffleDRCView") ? Promise.reject(Error("Injected DRC load failure")) : loader.need(names)};
      try {await WaffleNavHost.act("drc");} finally {globalThis.WaffleLazy = loader;}
    });
    assert.match(await messages.locator(".msg-foot").innerText(), /Could not run the design rule check.*Injected DRC load failure/);
    await page.evaluate(() => WaffleNavHost.act("drc"));
    await messages.locator("button").filter({hasText:/^Report…$/}).waitFor({state:"attached"});
    await page.evaluate(async () => {
      const h = WaffleNavHost, ctx = {doc:h.doc(), project:h.project()};
      globalThis.WaffleNavHost = null; WaffleKernelHost.provide("editor", null);
      try {await WaffleEditorWorkflows.checkDRC(ctx);} finally {globalThis.WaffleNavHost = h; WaffleKernelHost.provide("editor", h);}
    });
    assert.match(await messages.locator(".msg-foot").innerText(), /Open a board in the editor/);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    await supersedeRunningBatch(page);
    await incrementalWorker(page);
    await warmWorker(page);
    await meanderRecords(page);
    await freshManual(page);
    await hudAfterManual(page);
    await supersededManualOffline(page);
    await insightStatus(page);
    assert.deepEqual(errors, []);
    await workerUnavailable(page.context().browser());
    console.log("PASS hosted DRC waits for its revision, filters, locates both objects, changes units, discloses rules and runs from Rules");
  } finally {await page.close();}
}

module.exports = run;
if (require.main === module && process.argv.includes("--guard-only")) onlyOneOwner();
else if (require.main === module) {
  (async () => {
    const browser = await require("../support/playwright.cjs").chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}),
      args:["--allow-file-access-from-files"]});
    try {await run(browser);} finally {await browser.close();}
  })().catch(e => {console.error(e); process.exitCode = 1;});
}
