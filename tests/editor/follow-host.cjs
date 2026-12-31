"use strict";
// The driver of the work that follows an edit (app/shell/workbench/follow-host.js) over the real service, with a page of
// frames, idle time and a window that the suite moves by hand: when a request leaves, what an edit, a drag, another
// project and a covered window do, and what a recording counts. The decisions themselves are in tests/core/follow.cjs.
const assert = require("node:assert/strict");
const frames = [], idles = new Map(), listeners = [];
let id = 0;
const page = {visible: true, efficient: false};
globalThis.WaffleIdle = {afterFrame: fn => frames.push(fn), idle: fn => { idles.set(++id, fn); return id; }, cancel: handle => idles.delete(handle)};
globalThis.WafflePower = {visible: () => page.visible, efficient: () => page.efficient, onChange(fn) { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); }};
const power = change => { Object.assign(page, change); for (const fn of listeners) fn({...page}); };
require("../../app/kernel/transactions/undo-store.js");
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("../../app/kernel/jobs/follow.js");
require("../../app/shell/workbench/follow-host.js");
const F = globalThis.WaffleFollow, H = globalThis.WaffleFollowHost;
const frame = () => { for (const fn of frames.splice(0)) fn(); };
const task = () => new Promise(resolve => setTimeout(resolve, 5));

function editor() {
  const on = {}, framed = {};
  const h = {shown: {id: "p1", documents: [{id: "a", at: 1}]}, moving: null, project: () => h.shown, drag: () => h.moving,
    on(type, fn, o) { const list = (o?.frame ? framed : on)[type] ||= []; list.push(fn); return () => list.splice(list.indexOf(fn), 1); },
    say(type, detail) { for (const fn of on[type] || []) fn(detail); }, sayFrame(type) { for (const fn of framed[type] || []) fn(); },
    count: () => [...Object.values(on), ...Object.values(framed)].flat().length,
    edit(detail) { F.edit(detail?.source === "pours"); for (const d of h.shown.documents) d.at++; F.resume(); h.say("change", detail); }};
  return h;
}
const check = (h, log, over = {}) => { const done = new Map(); F.client({id: "rules", owner: "drc", key: d => "rules:" + d.id, docs: () => h.shown.documents, reads: d => d.at, due: d => done.get(d) !== d.at, rank: () => "check",
  *start(d) { log.push("start " + d.id + d.at); done.set(d, d.at); return d.at; }, onDocument: replaced => log.push("document " + replaced), ...over}); };

require("../support/async-suite.cjs")(async () => {
  { // A request leaves with the edit's own task: before a frame that is due.
    const ran = [];
    F.stage("derive", "viewport", () => ran.push("obsolete"), {dispatch: true});
    F.stage("derive", "viewport", () => ran.push("first"), {short: true, dispatch: true});
    assert.deepEqual(ran, []);
    await null;
    assert.deepEqual(ran, ["first"], "dispatched before any frame or timer");
    frame(); assert.deepEqual(ran, ["first"]);
    F.edit(); F.stage("derive", "viewport", () => ran.push("saved"), {dispatch: true});
    const release = F.hold("derive", {owner: "save", reason: "writing"});
    await null; frame(); assert.deepEqual(ran, ["first"]);
    release(); frame(); await task();
    assert.deepEqual(ran, ["first", "saved"]);
  }
  { // Tickets: what a passed frame or an idle call brings after an edit does nothing.
    F.reset(); const ran = [];
    F.stage("check", "drc", () => ran.push("old"));
    const [old] = frames.splice(0);
    F.edit(); F.stage("check", "drc", () => ran.push("new")); old();
    assert.deepEqual(ran, [], "the frame before cannot run the new edit's work");
    frame(); assert.deepEqual(ran, ["new"]);
    F.stage("idle", "search", () => ran.push("search"));
    const [stale] = idles.values();
    F.stage("base", "contacts", () => ran.push("contacts"));
    assert.equal(idles.size, 0); stale({}); assert.deepEqual(ran, ["new"]);
    await task(); [...idles.values()][0]({timeRemaining: () => 8});
    assert.deepEqual(ran, ["new", "contacts", "search"]);
    const release = F.hold("idle", {owner: "3D", reason: "opening", limit: 1}); F.stage("idle", "search", () => ran.push("after the limit"));
    assert.equal(idles.size - 1, 0, "the used call is all that is left"); idles.clear();
    await task(); assert.equal(idles.size, 1); [...idles.values()][0]({}); idles.clear(); release();
    assert.equal(ran.at(-1), "after the limit");
  }
  { // A frame that was asked for before the window was hidden does nothing once it shows again; its work comes after the next one.
    F.reset(); frames.length = 0; const ran = [], waiting = F.stage("view", "projection", () => ran.push("lines"));
    const [old] = frames.splice(0);
    F.show(false); F.stage("derive", "tiles", () => ran.push("tiles"));
    assert.equal(frames.length, 0, "hidden work does not wake up");
    F.show(true); old();
    assert.deepEqual([ran, waiting.current()], [[], true]);
    frame(); await task(); assert.deepEqual(ran, ["lines", "tiles"]);
  }
  { // An idle call that was already delivered when a hold begins does nothing. The last work staged runs once, at the last release.
    F.reset(); frames.length = 0; idles.clear(); const ran = [], hold = owner => F.hold("idle", {owner, reason: "the camera moves"});
    F.stage("idle", "online", () => ran.push("old")); frame();
    const [delivered] = idles.values(), first = hold("3D"), second = hold("another pane");
    delivered({}); F.stage("idle", "online", () => ran.push("current")); F.stage("check", "urgent", () => ran.push("urgent"));
    frame(); await task(); assert.deepEqual(ran, ["urgent"]);
    first(); first(); assert.deepEqual([frames.length, idles.size], [0, 0], "waiting for another pane asks for nothing");
    second(); await task(); for (const [, fn] of [...idles]) fn({}); idles.clear();
    assert.deepEqual(ran, ["urgent", "current"]);
  }
  { // Work reads the journal from its own last position: replacing it loses no change.
    F.reset(); const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, doc = {id: "board", items: [{id: "first", x: 0}, {id: "second", x: 0}]}, project = {documents: [doc]}, seen = [];
    U.mark(project);
    let cursor = J.recordedChanges(doc).seq;
    const draw = () => { const changes = J.recordedChanges(doc, cursor); seen.push(...changes.ids); cursor = changes.seq; };
    doc.items[0].x++; J.touch(project); J.sync(); F.stage("base", "board", draw);
    doc.items[1].x++; J.touch(project); J.sync(); F.edit(); F.stage("base", "board", draw);
    frame(); await task();
    assert.deepEqual(seen, ["first", "second"]);
  }
  { // Edits: one plan each, at most one between two frames; another project; an answer; a covered window; Efficiency mode.
    F.reset(); const h = editor(), log = [], answers = [];
    H.attach(h); const count = h.count(); H.attach(h); assert.equal(h.count(), count, "attached once");
    check(h, log);
    h.edit(); h.edit(); assert.deepEqual(log, []); await task(); frame(); await task();
    assert.deepEqual(log.splice(0), ["start a3"], "two edits in one task are checked once");
    h.edit(); await task(); frame(); assert.deepEqual(log, [], "the next request waits for the frame that shows the last");
    h.sayFrame("change"); frame(); assert.deepEqual(log.splice(0), ["start a4"]);
    h.edit(); h.shown = {id: "p2", documents: [{id: "b", at: 1}]}; h.say("replace"); h.say("document");
    assert.deepEqual(log.splice(0), ["document true", "document false"]);
    await task(); frame(); await task(); assert.deepEqual(log.splice(0), ["start b1"]);
    // A file of the project that is read (for a question to the agent) changes what is checked against, with no edit.
    h.shown.documents[0].at++; h.say("reread"); await task(); frame(); await task(); assert.deepEqual(log.splice(0), ["start b2"]);
    h.say("reread"); await task(); frame(); await task(); assert.deepEqual(log, [], "what is up to date is not checked again");
    check(h, log, {*start(d) { try { log.push(yield new Promise((resolve, reject) => answers.push({resolve, reject}))); } catch (e) { log.push("caught " + e); } }, due: () => true});
    F.plan("rules"); frame(); await task(); answers.pop().resolve("yes"); await task(); assert.deepEqual(log.splice(0), ["yes"]);
    F.plan("rules"); await task(); answers.pop().reject("no"); await task(); assert.deepEqual(log.splice(0), ["caught no"]);
    F.plan("rules"); await task(); h.moving = {before: {}}; answers.pop().resolve("in a drag"); await task(); frame(); assert.deepEqual(log, []);
    h.moving = null; h.say("move-end"); await task(); assert.deepEqual(log.splice(0), ["in a drag"]);
    check(h, log); h.sayFrame("change");
    power({visible: false}); h.edit(); await task(); frame(); await task(); assert.deepEqual(log, [], "nothing runs in a covered window");
    power({visible: true}); frame(); await task(); assert.deepEqual(log.splice(0), ["start b3"]);
    let modes = 0; check(h, log, {efficiency: true, enabled: () => { modes++; return false; }});
    power({visible: true}); assert.equal(modes, 0); power({efficient: true}); assert.equal(modes, 1, "a client that asked for it is planned again");
    H.attach(editor()); assert.equal(h.count(), 0, "another host: the first is left");
  }
  { // What a recording counts, without a name of the project.
    F.reset(); const diagnostics = globalThis.WaffleDiagnostics, capture = diagnostics.startPerformance(), called = [];
    F.stage("derive", "private-board", () => assert.fail("cancelled")).cancel();
    F.stage("check", "private-rule", () => assert.fail("dropped by an edit"));
    F.edit();
    F.stage("view", "private-net", () => assert.fail("replaced"));
    F.stage("view", "private-net", () => called.push("applied"));
    frame(); assert.deepEqual(called, ["applied"]);
    F.reset(); const fault = Error("fixture failure");
    F.stage("check", "private-rule", () => { throw fault; });
    assert.throws(frame, e => e === fault);
    capture.stop();
    const rows = diagnostics.performanceSnapshot().rows;
    assert.deepEqual(rows.map(r => [r.component, r.operation, r.counts.queued, r.counts.started, r.counts.completed, r.counts.cancelled, r.counts.failed]), [["editor", "request", 5, 2, 1, 3, 1]]);
    assert.ok(!JSON.stringify(rows).includes("private-"));
  }
  console.log("PASS follow host: requests, tickets, edits, projects, answers, windows, the journal and a recording's counts");
});
