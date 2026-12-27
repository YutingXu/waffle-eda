"use strict";
// The work that follows an edit (app/kernel/jobs/follow.js): its order, what a newer edit drops and what goes on, holds,
// drags, hidden windows, answers from outside and failures. Timers and Promise.then are removed:
// the service waits for nothing, in Node and under JavaScriptCore. Its driver is in tests/editor/follow-host.cjs.
const assert = require("node:assert/strict");
const kept = {}, GONE = ["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "queueMicrotask"];
for (const name of GONE) { kept[name] = globalThis[name]; delete globalThis[name]; }
const then = Promise.prototype.then;
Promise.prototype.then = () => { throw Error("the kernel waits for nothing"); };
const {follow} = require("../support/follow.cjs");
const F = globalThis.WaffleFollow, {WAIT} = F;
const cases = {};

// ---- Work done once ----------------------------------------------------------------------------
cases["ranks run in order after one paint, idle work last"] = h => {
  const ran = [];
  F.stage("idle", "search", (current, deadline) => { assert.ok(current()); assert.equal(deadline, h.deadline); ran.push("search"); });
  F.stage("derive", "tiles", () => ran.push("tiles"));
  F.stage("check", "drc", () => ran.push("drc"));
  F.stage("base", "contacts", () => { ran.push("contacts"); F.stage("view", "projection", () => ran.push("airwires")); });
  assert.deepEqual([ran, h.asked], [[], "paint"], "no work before the edit paints");
  h.settle();
  assert.deepEqual(ran, ["contacts", "airwires", "tiles", "drc"]);
  assert.equal(h.asked, "idle");
  h.turn();
  assert.deepEqual(ran, ["contacts", "airwires", "tiles", "drc", "search"]);
  assert.equal(h.paints, 1, "the work waits for only the edit's first paint");
  assert.throws(() => F.stage("rules", "x", () => {}), RangeError);
  assert.throws(() => F.hold("later", {owner: "x"}), RangeError);
};
for (const [contactTime, projectionTime, firstTurn, secondTurn] of [
  [2, 1, ["contacts", "airwires", "inline"], ["contacts", "airwires", "inline"]],
  [5, 1, ["contacts"], ["contacts", "airwires", "inline"]],
  [2, 4, ["contacts", "airwires"], ["contacts", "airwires", "separate"]]
]) cases["short neighbours share a turn while it has time: " + [contactTime, projectionTime]] = h => {
  const ran = [];
  F.stage("base", "contacts", () => {
    ran.push("contacts"); h.spend(contactTime);
    F.stage("view", "projection", (current, deadline) => {
      assert.ok(current()); assert.equal(deadline.timeRemaining(), contactTime < 5 ? 4 : 6);
      ran.push("airwires"); h.spend(projectionTime);
    }, {short: true});
  });
  F.stage("derive", "tiles", (current, deadline) => { assert.ok(current()); ran.push(deadline ? "inline" : "separate"); }, {short: true});
  h.turn();
  assert.deepEqual(ran, firstTurn);
  h.turn();
  assert.deepEqual(ran, secondTurn);
};
cases["a newer edit drops what was staged, and a view that takes another slice goes before copper"] = h => {
  const ran = [];
  const start = name => {
    F.stage("derive", "tiles", () => ran.push(name + " tiles"), {short: true});
    F.stage("base", "board", () => {
      ran.push(name + " contacts");
      F.stage("view", "board", () => {
        ran.push(name + " slice");
        F.stage("view", "board", () => ran.push(name + " lines"), {short: true});
      }, {short: true});
    });
  };
  start("old"); h.turn();
  assert.deepEqual(ran, ["old contacts", "old slice"]);
  F.edit(); start("new"); h.settle();
  assert.deepEqual(ran, ["old contacts", "old slice", "new contacts", "new slice", "new lines", "new tiles"]);
  assert.equal(h.paints, 2, "each edit waits for its own first paint");
};
cases["a handle is current until it is replaced, cancelled or dropped by an edit"] = h => {
  const ran = [];
  let accept;
  F.stage("derive", "worker", current => { accept = () => { if (current()) ran.push("first result"); }; });
  h.turn();
  const drc = F.stage("check", "drc", () => ran.push("drc"));
  F.edit(true); F.resume(); accept();
  assert.deepEqual([ran, h.asked], [["first result"], "paint"], "copper that lands waits for its paint and drops nothing");
  assert.ok(drc.current());
  h.settle();
  assert.deepEqual(ran, ["first result", "drc"]);
  F.edit(); accept();
  assert.deepEqual(ran, ["first result", "drc"], "an answer to a dropped request never applies");
  const old = F.stage("check", "drc", () => ran.push("old")), next = F.stage("check", "drc", () => ran.push("next"));
  assert.deepEqual([old.current(), next.current()], [false, true]);
  old.cancel(); assert.ok(next.current(), "a replaced one cancels nothing");
  next.cancel(); assert.equal(h.asked, null, "nothing is asked for once nothing waits");
};
cases["new work goes before waiting idle work"] = h => {
  const ran = [];
  F.stage("idle", "search", () => ran.push("search"));
  h.turn();
  assert.equal(h.asked, "idle");
  F.stage("base", "airwires", () => ran.push("airwires"));
  assert.equal(h.asked, "turn");
  h.settle(true);
  assert.deepEqual(ran, ["airwires", "search"]);
};
cases["an exception in one job stops neither the next nor its caller's hearing of it"] = h => {
  const ran = [], fault = Error("fixture");
  F.stage("base", "a", () => { throw fault; });
  F.stage("view", "b", () => ran.push("b"));
  assert.throws(() => h.turn(), e => e === fault);
  h.settle();
  assert.deepEqual(ran, ["b"]);
};

// ---- Ahead of the frame, and holds --------------------------------------------------------------
cases["dispatched work leaves before the paint, once"] = h => {
  const ran = [], worker = label => F.stage("derive", "viewport", () => ran.push(label), {short: true, dispatch: true});
  worker("obsolete"); F.edit(); worker("replaced"); worker("first");
  assert.deepEqual(ran, [], "the staging task itself dispatches nothing");
  h.ahead();
  assert.deepEqual(ran, ["first"]);
  h.settle();
  assert.deepEqual(ran, ["first"], "the frame does not run it again");
  F.edit(); worker("saved");
  const release = F.hold("derive", {owner: "save", reason: "a save is being written"});
  h.ahead(); h.settle();
  assert.deepEqual(ran, ["first"], "a hold keeps the dispatch back");
  release(); h.settle();
  assert.deepEqual(ran, ["first", "saved"]);
  F.edit(); worker("frame first"); h.settle(); h.ahead();
  assert.deepEqual(ran, ["first", "saved", "frame first"]);
};
cases["holds: several owners, a limit, and what they say"] = h => {
  const ran = [], put = (rank, name) => F.stage(rank, name, () => ran.push(name));
  const save = F.hold("derive", {owner: "save", reason: "writing"}), viewer = F.hold("idle", {owner: "3D", reason: "opening", limit: 250});
  const abandoned = put("derive", "old copper");
  assert.equal(h.asked, null, "held work asks for no turn");
  F.edit();
  assert.equal(abandoned.current(), false, "a newer edit drops held work");
  put("derive", "copper"); put("check", "rules"); put("idle", "search"); put("view", "lines");
  assert.deepEqual(F.stats().holds.map(({rank, owner, reason}) => [rank, owner, reason]), [["derive", "save", "writing"], ["idle", "3D", "opening"]]);
  h.settle(true);
  assert.deepEqual(ran, ["lines"]);
  save(); save(); h.settle(true);
  assert.deepEqual(ran, ["lines", "copper", "rules"]);
  h.pass(249); assert.equal(h.asked, null);
  h.pass(1); h.settle(true);
  assert.deepEqual(ran, ["lines", "copper", "rules", "search"], "the limit releases what its owner forgot");
  viewer();
  assert.equal(h.timers.size, 0);
};
cases["a hidden window runs nothing and keeps what waits"] = h => {
  const ran = [], waiting = F.stage("view", "projection", () => ran.push("airwires"));
  F.show(false);
  F.stage("derive", "tiles", () => ran.push("tiles"), {dispatch: true});
  h.ahead(); F.step();
  assert.deepEqual([ran, h.asked], [[], null]);
  assert.ok(waiting.current());
  F.show(true);
  assert.equal(h.asked, "paint");
  h.settle();
  assert.deepEqual(ran, ["airwires", "tiles"]);
};

// ---- Clients ------------------------------------------------------------------------------------
// A client over documents {id, at}: `at` is the version its passes read. Each pass logs its steps.
function engine(id, docs, over = {}) {
  const log = [], done = new Map();
  F.client({id, owner: "test", key: d => id + ":" + d.id, docs: () => docs, reads: d => d.at, due: d => done.get(d) !== d.at, rank: () => "check",
    *start(d) { const at = d.at; log.push("start " + d.id + at); yield; log.push("end " + d.id + at); done.set(d, at); return at; },
    done: (d, value) => log.push("done " + d.id + value), failed: (d, error) => log.push("failed " + d.id + " " + error.message), ...over});
  return {log, done, take: () => log.splice(0)};
}
const edited = (h, ...docs) => { F.edit(); for (const d of docs) d.at++; F.changed(); F.resume(); return F.follow(); };

cases["a client needs an owner and what it reads"] = () => {
  const spec = {id: "x", owner: "test", key: () => "x", reads: () => 1, due: () => true, start() {}};
  for (const name of Object.keys(spec)) assert.throws(() => F.client({...spec, [name]: undefined}), new RegExp("needs " + name));
};
cases["one edit starts each check once, and at most one plan leaves between two frames"] = h => {
  const a = {id: "a", at: 0}, b = {id: "b", at: 0}, e = engine("rules", [a, b]);
  assert.equal(edited(h, a, b), true);
  h.settle();
  h.settle(true);
  assert.deepEqual(e.take(), ["start a1", "end a1", "done a1", "start b1", "end b1", "done b1"]);
  assert.equal(F.frame(), false);
  h.posted = false;
  F.edit(); a.at++; F.changed(); assert.ok(h.posted, "the first edit after a frame is planned at once"); F.follow();
  h.posted = false;
  F.edit(); a.at++; F.changed(); assert.ok(!h.posted, "the next one waits for the frame");
  assert.equal(F.frame(), true); F.opened();
  h.settle(true);
  assert.deepEqual(e.take(), ["start a3", "end a3", "done a3"]);
  assert.deepEqual([F.state("rules", a), F.stats().waiting, F.running("rules")], ["current", [], false]);
};
cases["work that read nothing of an edit goes on; the rest ends within the step"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1}, ended = [];
  const e = engine("rules", [a, b], {*start(d) { try { for (let n = 0; n < 3; n++) { e.log.push(d.id + d.at + "." + n); yield WAIT; } e.done.set(d, d.at); return d.at; } finally { ended.push(d.id); } }});
  F.plan("rules"); h.settle();
  assert.deepEqual(e.take(), ["a1.0", "b1.0"]);
  edited(h, a);
  assert.deepEqual(ended, ["a"], "the pass of the edited one ended at once");
  h.settle(true);
  assert.deepEqual(e.take(), ["a2.0", "b1.1", "a2.1", "b1.2", "a2.2", "done b1", "done a2"], "a check's first slice goes before idle ones");
};
cases["an answer is given to the pass, unless what it read has moved"] = h => {
  const a = {id: "a", at: 1}, e = engine("rules", [a], {*start(d) { const at = d.at, r = yield {ask: at}; e.log.push("heard " + r); e.done.set(d, at); return r; }});
  F.plan("rules"); h.settle();
  assert.equal(F.state("rules", a), "pending");
  h.say({value: "one"});
  assert.deepEqual(e.take(), ["heard one", "done aone"]);
  a.at++; F.plan("rules"); h.settle();
  a.at++; h.say({value: "stale"});
  assert.deepEqual(e.take(), [], "an answer about another version is not heard");
  h.settle();
  assert.deepEqual(h.waits.map(w => w.value), [{ask: 3}], "and is asked for again");
  edited(h, a); h.settle();
  assert.deepEqual(h.waits.map(w => w.value), [{ask: 3}, {ask: 4}]);
  h.say({value: "late"}); assert.deepEqual(e.take(), [], "an answer nobody waits for is dropped");
  h.say({value: "now"}); assert.deepEqual(e.take(), ["heard now", "done anow"]);
};
cases["an answer that comes while its rank is held, the window hidden or a drag on is kept"] = h => {
  const a = {id: "a", at: 1}, e = engine("rules", [a], {*start(d) { const r = yield {ask: d.at}; e.done.set(d, d.at); return r; }});
  const ways = {
    held() { const release = F.hold("check", {owner: "save", reason: "writing"}); return release; },
    hidden() { F.show(false); return () => F.show(true); },
    dragged() { h.drag = true; return () => { h.drag = false; F.resume(); }; }
  };
  for (const [name, begin] of Object.entries(ways)) {
    a.at++; F.plan("rules"); h.settle();
    const end = begin();
    h.say({value: name}); h.settle(true);
    assert.deepEqual([e.take(), F.state("rules", a)], [[], "pending"], name + ": not yet");
    end(); h.settle(true);
    assert.deepEqual([e.take(), h.waits.length], [["done a" + name], 0], name + ": heard, and not asked again");
  }
  a.at++; F.plan("rules"); h.settle(); h.drag = true; h.say({value: "old"}); a.at++; h.drag = false; F.resume(); h.settle();
  assert.deepEqual([e.take(), h.waits.map(w => w.value)], [[], [{ask: a.at}]], "the drop moved what it read: asked again");
};
cases["a drag: most work pauses, some goes on, a preview runs only then"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1};
  const pause = engine("pause", [a]), go = engine("go", [a], {drag: "go"}), preview = engine("preview", [a], {drag: "preview"});
  const own = engine("own", [a, b], {drag: d => d === a ? "pause" : "go"});
  h.drag = true; F.plan("pause"); F.plan("go"); F.plan("preview"); F.plan("own"); h.settle(true);
  assert.deepEqual([pause, go, preview, own].map(e => e.take().filter(s => s.startsWith("start"))), [[], ["start a1"], ["start a1"], ["start b1"]]);
  a.at++; F.plan("preview"); h.drag = false; F.resume(); h.settle(true);
  assert.deepEqual([pause, preview, own].map(e => e.take().filter(s => s.startsWith("start"))), [["start a2"], [], ["start a2"]]);
  F.cancel("preview");
};
cases["dispatched work of a client: ahead of the frame, not under a hold, and not when it gives way"] = h => {
  const a = {id: "a", at: 1};
  let gives = false;
  const e = engine("rules", [a], {dispatch: rank => rank === "check", yields: () => gives});
  F.plan("rules"); h.ahead();
  assert.deepEqual(e.take(), ["start a1", "end a1", "done a1"], "before any paint");
  const release = F.hold("derive", {owner: "save", reason: "writing"});
  a.at++; F.plan("rules"); h.ahead(); h.settle();
  assert.deepEqual(e.take(), [], "held");
  release(); h.settle();
  assert.deepEqual(e.take(), ["start a2", "end a2", "done a2"]);
  gives = true; a.at++; F.edit(); F.plan("rules"); h.ahead();
  assert.deepEqual([e.take(), h.asked], [[], "paint"], "it takes the turn of its rank");
  h.settle(); assert.equal(e.take().length, 3);
};
cases["a failure is a state with its error, until a pass succeeds"] = h => {
  const a = {id: "a", at: 1};
  let broken = "start";
  const e = engine("rules", [a], {*start(d) { if (broken === "start") throw Error("no engine"); const r = yield {ask: 1}; e.done.set(d, d.at); return r; }, done() { if (broken === "done") throw Error("not published"); }});
  assert.equal(F.state("rules", a), "old", "never checked");
  F.plan("rules"); h.settle();
  assert.deepEqual([F.state("rules", a), F.fault("rules", a).message, e.take(), h.failed], ["failed", "no engine", ["failed a no engine"], [["rules", "no engine"]]]);
  broken = "answer"; F.plan("rules"); h.settle(); assert.equal(F.state("rules", a), "pending");
  h.say({error: Error("worker lost")});
  assert.equal(F.fault("rules", a).message, "worker lost");
  broken = "done"; F.plan("rules"); h.settle(); h.say({value: 1});
  assert.equal(F.fault("rules", a).message, "not published");
  broken = ""; e.done.clear(); F.plan("rules"); h.settle(); h.say({value: 1});
  assert.deepEqual([F.state("rules", a), F.fault("rules", a)], ["current", null]);
  a.at++;
  assert.equal(F.state("rules", a), "old", "an edit nobody planned yet");
};
cases["a delay counts from the last edit, and an edit that moves nothing it reads leaves it"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1}, quiet = [];
  const e = engine("slow", [a], {delay: (o, since) => { quiet.push(since); return 300; }});
  edited(h, a); h.pass(200); edited(h, b);
  assert.deepEqual(F.stats().armed, ["slow"]);
  h.pass(99); assert.equal(h.asked, null);
  h.pass(1); h.settle(true);
  assert.deepEqual([e.take(), quiet], [["start a2", "end a2", "done a2"], [0]]);
  edited(h, a); h.pass(200); edited(h, a); h.pass(200); h.settle(true);
  assert.deepEqual(e.take(), [], "the edit that moved it starts the wait again");
  F.plan("slow", {now: true}); h.settle(true);
  assert.deepEqual(e.take(), ["start a4", "end a4", "done a4"]);
  assert.equal(h.timers.size, 0);
};
cases["what is hidden, switched off or closed is not checked"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1}, docs = [a, b];
  let on = true;
  const e = engine("rules", docs, {enabled: () => on, *start(d) { e.log.push("start " + d.id); yield WAIT; e.done.set(d, d.at); }});
  F.plan("rules"); h.settle(); docs.pop(); F.replan(); h.settle(true);
  assert.deepEqual(e.take(), ["start a", "start b"], "a closed document's pass ends");
  assert.equal(F.running("rules"), false);
  F.show(false); edited(h, a); assert.equal(F.pending("rules", a), false);
  F.show(true); h.settle(true); assert.deepEqual(e.take(), ["start a"], "planned once it shows");
  on = false; edited(h, a); h.settle(true); assert.deepEqual(e.take(), []);
};
cases["the journal is read before a first step"] = () => {
  let unread = true, read = 0;
  const h = follow({unrecorded: () => unread, record() { read++; unread = false; }});
  const a = {id: "a", at: 1}, sync = engine("sync", [a], {unrecorded: "sync"}), idle = engine("idle", [a]);
  F.plan("sync"); F.plan("idle"); h.settle();
  assert.deepEqual([read, sync.take(), idle.take(), h.asked], [0, [], [], "idle"], "not before the page is idle");
  h.settle(true);
  assert.deepEqual([read, sync.take().length, idle.take().length], [1, 3, 3]);
};
cases["Efficiency mode: the heavy pass comes later, while it is owed"] = () => {
  const h = follow({sparing: () => true}), a = {id: "a", at: 1}, light = [], heavy = [];
  let owes = true;
  F.client({id: "tips", owner: "test", key: () => "tips", docs: () => [a], reads: () => null, due: (d, o) => o.heavy ? owes : true, heavy: true, owes: () => owes,
    *start(d, slice, o) { (o.heavy ? heavy : light).push(d.at); if (o.heavy) owes = false; }});
  F.plan("tips"); h.settle(true); h.pass(7999); h.settle(true); assert.deepEqual([light, heavy], [[1], []]);
  h.pass(1); assert.equal(F.pending("tips", a), false, "the heavy pass is extra"); h.settle(true); assert.deepEqual([light, heavy], [[1], [1]]);
  F.plan("tips"); h.settle(true); assert.equal(h.timers.size, 0, "nothing is owed: no timer stays");
};
cases["another project: its predecessor's work ends, and its own is planned a task later"] = h => {
  const a = {id: "a", at: 1}, said = [], e = engine("rules", [a], {onDocument: replaced => said.push(replaced)});
  F.plan("rules"); F.left();
  assert.deepEqual([said, F.stats().waiting], [[true], []]);
  h.pass(0); h.settle(true);
  assert.deepEqual(e.take(), ["start a1", "end a1", "done a1"]);
};
cases["a manual client: only its owner starts it"] = h => {
  const a = {id: "a", at: 1}, e = engine("solve", [a], {manual: true, reads: () => null});
  F.plan("solve"); edited(h, a); h.settle(true); assert.deepEqual(e.take(), []);
  F.queue("solve", a, "derive", {why: "refill"}); edited(h, a);
  h.settle(true); assert.equal(e.take().length, 3, "an edit leaves it");
};
cases["one document of a client is planned or cancelled, and the work of the others goes on"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1}, e = engine("rules", [a, b], {*start(d) { e.log.push("start " + d.id); e.done.set(d, yield {ask: d.id}); return ""; }});
  F.plan("rules"); h.settle(); e.take();
  F.plan("rules", {doc: a}); h.settle();
  assert.deepEqual([e.take(), h.waits.map(w => w.value.ask)], [["start a"], ["a", "b", "a"]]);
  F.cancel("rules", a);
  assert.deepEqual([F.pending("rules", a), F.pending("rules", b)], [false, true]);
  h.say({value: 1}, 1); assert.deepEqual(e.take(), ["done b"]);
  engine("slow", [a, b], {delay: () => 300}); F.plan("slow"); F.plan("slow", {doc: a}); F.cancel("slow", a);
  assert.deepEqual([F.pending("slow", a), F.pending("slow", b), h.timers.size], [false, true, 1]);
};
const edit = (...docs) => { for (const d of docs) d.at++; F.edit(); F.resume(); F.changed(); };
const plan = h => { h.posted = false; F.follow(); h.ahead(); F.frame(); F.opened(); };
cases["work asked for between an edit and its plan leaves the other documents to the plan"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1}, e = engine("rules", [a, b]);
  edit(a, b); F.queue("rules", a, "idle"); plan(h); h.settle(true);
  assert.deepEqual(e.take().filter(s => s.startsWith("done")).sort(), ["done a2", "done b2"]);
  const slow = engine("slow", [a, b], {delay: () => 300});
  edit(a); plan(h); edit(b); h.pass(300); plan(h); h.pass(300); h.settle(true);
  assert.deepEqual([slow.take().filter(s => s.startsWith("done")).sort(), F.state("slow", b)], [["done a3", "done b3"], "current"]);
};
cases["the heavy pass of Efficiency mode is waited for as long as it is owed"] = () => {
  const h = follow({sparing: () => true}), a = {id: "a", at: 1}, b = {id: "b", at: 1}; let shown = [a], owed = null;
  const e = engine("hints", [], {heavy: true, docs: () => shown, owes: d => owed === d, due: (d, o) => e.done.get(d) !== d.at || !!o.heavy && owed === d,
    *start(d, slice, o) { yield; e.done.set(d, d.at); if (d === a) owed = o.heavy ? null : a; return o.heavy ? " heavy" : ""; }});
  F.plan("hints"); h.settle(true); F.replan();
  assert.deepEqual([e.take(), F.stats().armed], [["done a"], ["hints"]], "another pane in front");
  shown = [b]; F.replan(); h.settle(true); shown = [a]; F.replan(); h.pass(8000); h.settle(true);
  assert.deepEqual([e.take(), F.stats().armed], [["done b", "done a heavy"], []], "away and back");
  h.done();
};
cases["an answer from before an edit is not heard where nobody can say what was read"] = h => {
  const a = {id: "a", at: 1}; let broken = false;
  const e = engine("rules", [a], {reads: () => { if (broken) throw Error("no journal"); return null; }, *start(d) { const at = d.at; e.log.push("heard " + at + (yield {ask: 1})); e.done.set(d, at); return at; }});
  F.plan("rules"); h.settle(); edit(a); h.say({value: "!"});
  assert.deepEqual([e.take(), F.pending("rules", a)], [[], false], "the plan of the edit asks again");
  plan(h); h.settle(); h.say({value: "!"}); assert.deepEqual(e.take(), ["heard 2!", "done a2"]);
  a.at++; F.plan("rules"); h.settle(); broken = true; edit(a); h.say({value: "!"}); assert.deepEqual(e.take(), []);
  plan(h); h.settle(); h.say({value: "!"}); assert.deepEqual(e.take(), ["heard 4!", "done a4"]);
};
cases["a pass that gave up is not current, and leaves a failure before it"] = h => {
  const a = {id: "a", at: 1}; let how = "gives up";
  const e = engine("rules", [a], {*start(d) { yield; if (how === "fails") throw Error("no engine"); if (how === "gives up") return; e.done.set(d, d.at); return d.at; }});
  const pass = as => { how = as; F.plan("rules"); h.settle(); return [F.state("rules", a), F.fault("rules", a)?.message, e.take()]; };
  assert.deepEqual(pass("gives up"), ["old", undefined, []]);
  assert.deepEqual(pass("fails"), ["failed", "no engine", ["failed a no engine"]]);
  F.plan("rules"); assert.deepEqual([F.state("rules", a), F.fault("rules", a).message], ["pending", "no engine"], "while it is checked again"); h.settle(); e.take();
  assert.deepEqual(pass("gives up"), ["failed", "no engine", []]);
  assert.deepEqual(pass("ends well"), ["current", undefined, ["done a1"]]);
  e.done.clear(); pass("fails"); F.cancel("rules"); assert.deepEqual([F.state("rules", a), F.fault("rules", a)], ["old", null]);
};
cases["a client whose hook throws has failed, and the others are planned"] = h => {
  const a = {id: "a", at: 1};
  for (const hook of ["rank", "delay", "dispatch", "due", "drag", "yields", "unrecorded"]) {
    F.reset(); h.failed.length = 0; F.drive({...h.driver, unrecorded: () => hook === "unrecorded"});
    const bad = engine("bad", [a], {dispatch: () => true, [hook]() { throw Error("no " + hook); }}), e = engine("rules", [a]);
    edit(a); plan(h); h.settle(true);
    assert.deepEqual([e.take().at(-1), F.fault("bad", a)?.message, bad.take(), h.failed], ["done a" + a.at, "no " + hook, ["failed a no " + hook], [["bad", "no " + hook]]], hook);
  }
};
cases["an answer is heard when what was read becomes known and nothing was edited"] = h => {
  const a = {id: "a", at: 1}; let known = false;
  const e = engine("rules", [a], {reads: () => known ? a.at : null, *start(d) { const at = d.at; e.log.push("heard " + at + (yield {ask: 1})); e.done.set(d, at); return at; }});
  F.plan("rules"); h.settle(); known = true; h.say({value: "!"});
  assert.deepEqual([e.take(), F.state("rules", a)], [["heard 1!", "done a1"], "current"]);
};
cases["queuing a second document under the same key replaces the first"] = h => {
  const a = {id: "a", at: 1}, b = {id: "b", at: 1};
  const e = engine("rules", [a, b], {key: () => "shared", *start(d) { e.log.push("start " + d.id); e.done.set(d, yield {ask: d.id}); return d.id; }});
  F.queue("rules", a, "check"); h.settle(); e.take();
  F.queue("rules", b, "check"); h.settle();
  assert.deepEqual([e.take(), h.waits.map(w => w.value.ask)], [["start b"], ["a", "b"]]);
  h.say({value: 1}, 0); assert.deepEqual(e.take(), [], "the replaced document's answer is dropped");
  h.say({value: 1}, 0); assert.deepEqual(e.take(), ["done bb"]);
};
cases["an unknown client is a mistake"] = () => {
  for (const ask of [() => F.plan("ruels"), () => F.cancel("ruels"), () => F.queue("ruels", {})]) assert.throws(ask, /ruels is not a client/);
};

// ---- At random ---------------------------------------------------------------------------------
// Clients of every kind, over two boards that show or not, take a random run of events. Then everything is let go. What must
// hold then: nothing waits, and each document shown was checked as it is, its heavy part too, or its failure says why.
const random = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
function model(seed) {
  const r = random(seed), chance = p => r() < p, pick = list => list[Math.floor(r() * list.length)], ranks = ["base", "view", "derive", "check", "idle"], wrong = [];
  let sparing = false, visible = true, unread = false, framed = false, opened = false, throwing = 0, clients = [];
  const h = follow({sparing: () => sparing, unrecorded: () => unread, record() { unread = false; }, report(id, e) { if (!e.message.startsWith("planned")) wrong.push(id + ": " + e.stack); }});
  const open = () => ({docs: ["a", "b"].map(id => ({id, at: 1, copper: 1})), shown: pick([[0], [0, 1]])});
  let project = open();
  const throws = what => { if (throwing > 0 && chance(.3)) { throwing--; throw Error("planned " + what); } };
  for (let k = 1 + Math.floor(r() * 4); k; k--) {
    const c = {id: "c" + k, on: true, done: new WeakMap(), owed: new WeakSet()}, copper = chance(.3), blind = chance(.2), delay = pick([0, 0, 200, 400]), rank = pick(["check", "idle", "derive"]);
    const steps = Math.floor(r() * 4), asks = chance(.5), waits = chance(.3), fails = chance(.15), again = chance(.2), both = chance(.6), heavy = chance(.25), early = chance(.5);
    c.at = d => copper ? d.at + "/" + d.copper : d.at;
    c.docs = () => (both ? project.shown : project.shown.slice(0, 1)).map(i => project.docs[i]);
    c.spec = {id: c.id, owner: "test", key: d => c.id + d.id, docs: c.docs, enabled: () => c.on, drag: pick(["pause", "pause", "go"]), unrecorded: pick(["idle", "sync"]),
      reads(d) { throws("reads"); return blind ? null : c.at(d); }, rank() { throws("rank"); return rank; }, delay() { throws("delay"); return delay; },
      dispatch(name) { throws("dispatch"); return early && name !== "idle"; }, due: (d, o) => c.done.get(d) !== c.at(d) || (o.heavy || !sparing) && c.owed.has(d),
      ...heavy && {heavy, efficiency: true, owes: d => c.owed.has(d)},
      *start(d, slice, o) {
        const at = c.at(d), from = project, whole = o.heavy || !sparing;
        if (waits) yield WAIT;
        for (let i = 0; i < steps; i++) { h.spend(chance(.3) ? 10 : 1); yield; }
        if (asks) { if ((yield {ask: c.id}) !== "yes") wrong.push("another's answer"); if (at !== c.at(d)) wrong.push(c.id + " heard an answer from before an edit"); }
        if (fails && chance(.4)) throw Error("planned failure");
        if (again && chance(.3)) return F.again();
        if (at !== c.at(d)) return undefined;
        if (from !== project) wrong.push(c.id + " goes on for a project that is gone");
        c.done.set(d, at);
        if (heavy) c.owed[whole ? "delete" : "add"](d);
        return at;
      }};
    clients.push(c); F.client(c.spec);
  }
  const holds = [], early = () => { for (let n = 0; h.dispatched.length && n < 100; n++) h.ahead(); };
  const answer = (result = {value: "yes"}) => { if (h.waits.length) h.say(result, Math.floor(r() * h.waits.length)); };
  const change = () => {
    const copper = chance(.25);
    for (const i of pick([[0], [1], [0, 1]])) project.docs[i][copper ? "copper" : "at"]++;
    unread ||= chance(.3);
    F.edit(copper); if (chance(.3)) F.stage(pick(ranks), "once", () => {}, {short: chance(.5), dispatch: chance(.5)}); F.resume(); F.changed(copper);
    framed = true;
  };
  const post = () => { if (h.posted) { h.posted = false; F.follow(); } };
  const frame = () => { if (!visible) return; if (opened) { opened = false; F.opened(); } if (framed) { framed = false; opened = F.frame(); } };
  const free = () => { if (h.drag) { h.drag = false; F.resume(); } };
  const events = [change, change, change, post, post, frame, frame, h.turn, h.turn, h.turn, answer, answer, () => answer(chance(.2) && fails ? {error: Error("planned error")} : undefined),
    () => h.pass(pick([1, 20, 100, 250, 500, 3000])), () => h.pass(250), () => { change(); answer(); }, () => { throwing = 2; }, () => F.replan(),
    () => holds.push(F.hold(pick(ranks), {owner: "test", reason: "test", limit: pick([0, 250])})), () => holds.pop()?.(), () => { if (h.drag) free(); else h.drag = true; },
    () => F.show(visible = !visible), () => { sparing = !sparing; F.spare(); }, () => { project.shown = pick([[0], [1], [0, 1], [1, 0]]); F.arrived(); F.replan(); },
    () => { project = open(); F.edit(); F.left(); }, () => { const c = pick(clients); F.plan(c.id, {now: chance(.5), doc: pick([undefined, ...c.docs()])}); },
    () => { const c = pick(clients), d = pick(c.docs()); if (c.done.get(d) !== c.at(d)) F.queue(c.id, d, "idle"); }, () => { const c = pick(clients); F.client(c.spec); F.plan(c.id); },
    () => { const c = pick(clients); if ((c.on = !c.on)) F.plan(c.id); else F.cancel(c.id); }];
  const fails = chance(.5);
  F.replan(); early();
  for (let n = 5 + Math.floor(r() * 40); n; n--) { pick(events)(); early(); }
  throwing = 0; for (const release of holds) release(); free(); if (!visible) F.show(visible = true);
  for (let n = 0, quiet = 0; quiet < 4; n++) {
    if (n > 3000) { wrong.push("It never ends."); break; }
    early(); post(); early(); frame(); early();
    while (h.waits.length) { answer(); early(); }
    for (let k = 0; k < 50 && h.asked; k++) { h.turn(); early(); }
    h.pass(500); early();
    quiet = h.asked || h.waits.length || h.timers.size || h.posted || framed ? 0 : quiet + 1;
  }
  const {waiting, armed, holds: left} = F.stats();
  if (waiting.length || armed.length || left.length) wrong.push("left: " + JSON.stringify({waiting, armed, left}));
  for (const c of clients) if (c.on) for (const d of c.docs()) if (F.state(c.id, d) !== "failed") {
    if (F.pending(c.id, d) || c.done.get(d) !== c.at(d)) wrong.push([c.id, d.id, "is", F.state(c.id, d), "checked", c.done.get(d), "of", c.at(d)].join(" "));
    else if (c.owed.has(d)) wrong.push(c.id + " owes the heavy pass of " + d.id);
  }
  h.done();
  return wrong;
}
cases["at random, nothing is left out and nothing old is heard"] = () => {
  for (let seed = 1; seed <= 8000; seed++) assert.deepEqual(model(seed), [], "seed " + seed);
};

for (const [name, run] of Object.entries(cases)) {
  const h = follow();
  try { run(h); } catch (e) { e.message = name + ": " + e.message; throw e; }
  h.done();
}
Promise.prototype.then = then;
for (const name of GONE) globalThis[name] = kept[name];
console.log("PASS follow: order, holds, dispatch, drags, hidden windows, answers, failures and unknown clients (" + Object.keys(cases).length + " cases)");
