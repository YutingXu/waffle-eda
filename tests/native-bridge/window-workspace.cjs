"use strict";

const assert = require("node:assert/strict");
const clientSource = require("node:fs").readFileSync(require.resolve("../../app/shell/project-io-staging/project-window-client.js"), "utf8");
require("../../app/shell/project-io-staging/window-workspace.js");
require("../../app/kernel/runtime/project-session.js");
require("../../app/shell/project-io-staging/leave-project.js");

const W = globalThis.WaffleWindowWorkspace;
const uuid = n => "01938100-0000-7000-8000-" + String(n).padStart(12, "0");
const [project, primary, secondary, next, board, schematic, library, panel] = Array.from({length:8}, (_, i) => uuid(i));
const documents = [board, schematic, library];
const initial = W.initial(project, documents, primary, schematic);
const detached = W.plan(initial, "move-tab-to-new-window", {newWindow:secondary});

assert.deepEqual(initial.windows[0].tabs, documents);
assert.deepEqual(detached.windows.map(window => window.tabs), [[board, library], [schematic]]);
assert.equal(detached.focused, secondary);
assert.equal(detached.windows[0].active, library);
assert.equal(detached.windows[1].active, schematic);

const viewport = {display:"external", left:-1280, top:20, width:1040, height:740};
const split = {direction:"right", secondary:library, ratio:.4};
const changed = W.plan(detached, "window-view", {window:primary, tab:board, bounds:viewport, split});
const restored = W.restore(JSON.parse(JSON.stringify(changed)), project, [board, library, panel], next, library);
assert.deepEqual(restored.missing, [schematic]);
assert.deepEqual(restored.layout, {version:1, project, focused:primary, windows:[{
  id:primary, tabs:[board, library, panel], active:board, bounds:viewport, split
}]});

const merged = W.plan(changed, "merge-all-windows");
assert.deepEqual(merged.windows.map(window => [window.id, window.active, window.tabs]),
  [[secondary, schematic, [board, library, schematic]]]);
assert.equal(merged.focused, secondary);
const closed = W.plan(changed, "close-window", {window:primary});
assert.deepEqual(closed.windows[0].tabs, [schematic, board, library]);
const replaced = W.plan(detached, "move-tab-to-new-window", {newWindow:next});
assert.deepEqual(replaced.windows.map(window => window.id), [primary, next]);

const onlyDetached = W.restore(changed, project, [schematic], primary, schematic, {preserveWriter:true});
assert.deepEqual(onlyDetached.missing, [board, library]);
assert.deepEqual(onlyDetached.layout, {version:1, project, focused:primary, windows:[{
  id:primary, tabs:[schematic], active:schematic, bounds:viewport
}]});
const newWriterTab = W.restore(changed, project, [schematic, panel], primary, panel, {preserveWriter:true});
assert.equal(newWriterTab.layout.focused, secondary);
assert.deepEqual(newWriterTab.layout.windows.map(row=>row.tabs), [[panel],[schematic]]);

assert.throws(() => W.restore({...initial, project:uuid(99)}, project, documents, primary), {code:"invalid_layout"});
assert.throws(() => W.restore({...initial, version:2}, project, documents, primary), {code:"unsupported_layout"});
assert.throws(() => W.restore({...initial, windows:[initial.windows[0], {...initial.windows[0], id:secondary}]},
  project, documents, primary), {code:"invalid_layout"});
assert.throws(() => W.plan(detached, "move-tab-to-new-window", {tab:board, newWindow:next}), {code:"tab_missing"});
assert.throws(() => W.plan(initial, "window-view", {tab:board, bounds:{...viewport, width:-1}}), {code:"invalid_layout"});

// Edits from a workspace window, against a plain model. Both windows are the real client, each with its own globals, over
// a bridge that delivers every message late and in any order. The user, three extensions and Undo, Redo and Save in the
// workspace window, and the user of the main window, act at random. An edit of one or more objects is in the main project
// exactly as it was made, or it was refused as a whole. It is refused only when it no longer fits the design (what it
// replaces, its neighbour, a lock, a designator or the draft changed), when the main window did something of its own
// meanwhile, or while someone else holds the document; never because another edit, Undo or Redo of its window was on its
// way. A result planned on the whole board is made on that board only, and its script is told to plan again when another
// edit came first, and only then.
async function randomEdits(seed, seen) {
  const A = Waffle, P = WaffleProposal, copy = value => JSON.parse(JSON.stringify(value)), same = P.equal;
  let state = seed;
  const random = () => { state = state+0x6D2B79F5|0; let t = Math.imul(state^state>>>15, 1|state); t = t+Math.imul(t^t>>>7, 61|t)^t; return ((t^t>>>14)>>>0)/2**32; };
  const pick = list => list[Math.floor(random()*list.length)], count = what => { seen[what] = (seen[what] || 0)+1; };
  // What breaks the rule while the windows talk is kept for the end: an error there would be an answer to one of them.
  const faults = [], rule = (holds, fault) => { if (!holds) faults.push(fault); };
  const messages = [], later = action => new Promise((resolve, reject) => {
    messages.push(async () => { try { resolve(await action?.()); } catch (error) { reject(error); } });
  });
  const deliver = async () => { if (messages.length) messages.splice(Math.floor(random()*messages.length), 1)[0](); await new Promise(setImmediate); };
  const client = (host, workspaceWindow) => {
    const own = {crypto, WaffleNavHost:host, WaffleHost:{workspaceWindow}, WafflePrefs:{get:() => true}, WaffleLazy:{need:async name => globalThis[name]}};
    const scope = Object.create(globalThis, Object.fromEntries(Object.entries(own).map(([key, value]) => [key, {value, writable:true}])));
    new Function("globalThis", clientSource)(scope);
    return scope.WaffleProjectWindowClient;
  };

  const base = copy(WaffleParts.example());
  Object.assign(base, {id:project, revision:{id:uuid(900), letter:"A", status:"draft"}});
  const boardId = base.documents.find(doc => doc.kind === "pcb").id, boardOf = p => p.documents.find(doc => doc.id === boardId);
  const tabs = base.documents.map(doc => doc.id), other = tabs.find(id => id !== boardId);

  // The model: the board's objects, the project's records of the work on it and the draft. An edit is one to three
  // operations, each on an object or a record of its own.
  const RECORDS = ["review", "insights", "simulation"], recordsOf = p => Object.fromEntries(RECORDS.map(field => [field, p[field]]));
  let model = {items:copy(boardOf(base).items), records:{}, draft:base.revision.id}, edits = 0, closed = false;
  const made = new Map(), steps = [], past = [], future = [];
  const at = (items, id) => items.find(item => item.id === id);
  const applyOne = ({kind, id, field, value, item, after}, items, records) => {
    if (kind === "record") records[field] = copy(value);
    else if (kind === "set") at(items, id)[field] = value;
    else if (kind === "remove") items.splice(items.findIndex(row => row.id === id), 1);
    else items.splice(after === undefined ? items.length : items.findIndex(row => row.id === after)+1, 0, copy(item));
  };
  const apply = (edit, items, records) => { for (const op of edit.ops) applyOne(op, items, records); };
  // What an edit replaced, and the object a new one went after.
  const note = (edit, before, after) => {
    const {items} = boardOf(after);
    edit.draft = before.revision.id;
    for (const op of edit.ops) {
      const was = at(boardOf(before).items, op.id);
      op.before = op.kind === "record" ? before[op.field] && copy(before[op.field]) : op.kind === "set" ? was[op.field] : was && copy(was);
      if (op.kind === "add") op.after = items[items.findIndex(item => item.id === op.item.id)-1].id;
    }
  };
  // Why an edit no longer fits the design.
  function misfit(edit) {
    if (edit.draft !== model.draft) return "draft";
    const items = copy(model.items);
    for (const op of edit.ops) {
      const why = op.kind === "record" ? !same(model.records[op.field], op.before) && "record" : misfitOne(op, items);
      if (why) return why;
      applyOne(op, items, {});
    }
    return null;
  }
  function misfitOne(op, items) {
    const now = at(items, op.id);
    if (op.kind === "add") return !at(items, op.after) ? "neighbour" : op.item.ref && items.some(row => row.ref === op.item.ref) ? "designator" : null;
    if (!now) return "gone";
    if (!same(op.kind === "set" ? now[op.field] : now, op.before)) return "replaced";
    return now.locked && op.field !== "locked" ? "locked" : null;
  }
  function invent({items}, who) {
    const free = items.filter(item => item.kind === "track" && !item.locked), last = items.filter(item => item.kind !== "part" && !item.locked).slice(-4);
    const part = items.find(item => item.kind === "part" && item.ref), named = Math.max(0, ...items.map(item => +/^X(\d+)$/.exec(item.ref)?.[1] || 0)), taken = new Set(), ops = [];
    const other = list => { const {id} = pick(list.filter(item => !taken.has(item.id))); taken.add(id); return id; };
    for (let left = pick([1, 1, 1, 2, 3]); left; left--) {
      const change = random(), n = ++edits, field = pick(RECORDS);
      // (A script edits objects only.)
      if (who !== "script" && random() < .1 && !taken.has(field)) { taken.add(field); ops.push({kind:"record", field, value:{n}}); }
      else ops.push(change < .5 ? {kind:"set", id:other(free), field:"width", value:.2+n/1e4} :
        change < .6 ? {kind:"set", id:other(free), field:"locked", value:true} : change < .7 ? {kind:"remove", id:other(last)} :
        change < .85 ? {kind:"add", item:{id:uuid(1000+n), kind:"via", x:n, y:5, diameter:.6, drill:.3, layer:"Multi", net:"GND"}} :
        {kind:"add", item:{...copy(part), id:uuid(1000+n), x:n, ref:"X"+(named+left)}});
    }
    // The order in which an edit's operations are made.
    const edit = {who, ops:["record", "set", "remove", "add"].flatMap(kind => ops.filter(op => op.kind === kind)), label:"Edit "+(++edits)};
    made.set(edit.label, edit);
    return edit;
  }

  // ---- the main window
  const HELD = "Ann is editing Board.", listeners = [], mainInfo = [], writer = WaffleAPI.headless(base, {info:text => mainInfo.push(text)}), held = writer.host;
  const session = {grant:"grant", localState:{projectWindows:{version:W.version, project, owner:primary, saved:[], current:{version:W.version, project, focused:primary,
    windows:[{id:primary, tabs:[other], active:other}, {id:secondary, tabs:[boardId], active:boardId}]}}},
    setView:async view => { Object.assign(session.localState, view); }, requireClosure:async () => {}, completeFor:() => true, flushDrafts:() => later(),
    workspaceDocuments:async id => [...held.project().documents].sort((a, b) => (b.id === id)-(a.id === id))};
  const mainHost = {project:held.project, currentId:() => other, folderProject:() => session, authoredRevision:held.revision, isDirty:() => true,
    on() {}, onEdit:heard => listeners.push(heard), info:text => mainInfo.push(text), lastInfo:() => mainInfo.at(-1), afterWorkspaceGesture:action => action(),
    edit(change, label) {
      const op = made.get(label), before = copy(held.project()), kept = copy(model);
      if (closed && op) return mainHost.info(HELD), false;
      if (held.edit(change, label) === false) return false;
      if (op) {
        rule(!misfit(op), label+" was made and does not fit: "+misfit(op));
        rule(!op.planned || op.read === held.revision()-1, label+" was made on another design than it was planned on");
        if (op.ops.length > 1 && op.who !== "main") count("several objects");
        apply(op, model.items, model.records); past.push([before, kept]); future.length = 0;
      }
      steps.push({label, revision:held.revision(), own:op ? op.who === "main" : label !== "Undo" && label !== "Redo"});
      for (const heard of listeners) heard();
      return true;
    },
    saveProject:async () => count("save"),
    historyGo(direction) {
      const [from, to, name] = direction < 0 ? [past, future, "Undo"] : [future, past, "Redo"], step = from.pop();
      if (!step) return;
      to.push([copy(held.project()), copy(model)]);
      mainHost.edit(A.locks.declared("restored", () => { for (const key of Object.keys(held.project())) delete held.project()[key]; Object.assign(held.project(), step[0]); }), name);
      model = step[1];
      count(name);
    }};
  const main = client(mainHost, async ({operation, value}) => operation === "describe" ? {writer:true, project, window:primary, tab:other} :
    operation === "broadcast" ? void later(() => mirror.receive(copy(value))) : true);
  await main.discardPending();
  const here = () => {
    const op = invent(boardOf(held.project()), "main"), after = copy(held.project());
    apply(op, boardOf(after).items, after);
    note(op, held.project(), after);
    assert.equal(mainHost.edit(() => apply(op, boardOf(held.project()).items, held.project()), op.label), true);
  };
  const switchDraft = () => {
    mainHost.edit(() => { held.project().revision = {id:uuid(900+steps.length), letter:"B", status:"draft"}; }, "Another draft");
    model.draft = held.project().revision.id;
    past.length = future.length = 0;
  };

  // ---- the workspace window
  const revisions = new WeakMap(), asked = [], arrived = [], unanswered = new Set();
  let view, shown, refreshes = 0;
  const host = {project:() => view, doc:() => boardOf(view), currentId:() => boardId, documentId:() => boardId, activeProjectId:() => "slot", projectEpoch:() => 1,
    authoredRevision:() => refreshes, revision:() => refreshes, folderProject:() => null, on() {}, select() {}, selection:() => [], highlight:() => "", info() {},
    capture:options => WaffleProjectSession.capture(host, options),
    async replaceProject(next, {sameRevision}) { await later(); view = next; shown = revisions.get(next); if (!sameRevision) refreshes++; return true; },
    // As the editor makes an edit in such a window: it is checked here, sent, and taken back until it returns.
    edit(change, label, _, scope) {
      const before = copy(view), locks = A.locks.held(view);
      A.locks.begin();
      change();
      if (label === "Autoroute") label = [...made.values()].find(plan => plan.planned && at(boardOf(view).items, plan.ops[0].item.id) && !at(boardOf(before).items, plan.ops[0].item.id)).label;
      const op = made.get(label), after = copy(view);
      view = before;
      if (A.locks.refused(A.locks.changes(locks, after)).length) return count("locked here", rule(op.who === "script", label+" is on a locked object")), false;
      note(op, before, after);
      op.on = shown;
      asked.push(label);
      return {shown:mirror.submit(before, after, label, scope).catch(error => {
        rule(!error.unknown, label+": "+error.message);
        if (!op.answer) count(op.planned ? "plan not sent" : "not sent", rule(op.planned ? shown !== op.read : op.draft !== view.revision.id, label+" was not sent: "+error.message));
        return !!error.changed && {changed:true};
      })};
    }};
  const mirror = client(host, async ({operation, value}) => {
    if (operation === "describe") return {writer:false, project, window:secondary, tab:boardId};
    if (operation === "command") arrived.push(value.data.label ?? value.data.token);
    const answer = await later(() => main.serve({operation, from:secondary, value:copy(value)}));
    if (value.kind === "edit") judge(made.get(value.data.label), value.data.revision, answer);
    await later();
    const packet = copy(answer ?? null);
    if (operation === "snapshot") revisions.set(packet.project, packet.revision);
    return packet;
  });
  // The main window answers right after it decided. What it refused must not fit, or it did something of its own that
  // this window had not seen.
  function judge(op, sentFor, answer) {
    op.answer = answer;
    const waited = sentFor !== op.on;
    if (!answer.refused) return count(waited ? op.who+" waited" : "at once");
    if (answer.refused === HELD) return count("held"+(op.planned ? " plan" : ""), rule(closed, op.label+" was refused for a lock that is gone"));
    if (sentFor !== held.revision()) return count("main window first", rule(steps.some(step => step.revision > sentFor && step.own), op.label+" was refused for an edit of its own window"));
    const why = misfit(op);
    rule(why, op.label+" fits and was refused: "+answer.refused);
    count(why);
  }
  const extensions = [];
  function extension() {
    const n = Math.floor(random()**3*3), current = extensions[n]?.current;
    if (!current?.()) {
      const started = WaffleProjectSession.capture(host, {object:false});
      extensions[n] = {current:started, api:WaffleAPI.create(host, {commandCurrent:started, approve:() => true, extension:{id:"extension", permissions:{"read:project":true, "write:edits":true}}}).api};
    }
    return extensions[n].api;
  }
  const waitFor = (what, answer) => { unanswered.add(what); answer.finally(() => unanswered.delete(what)).catch(error => rule(what.startsWith("save"), what+" failed: "+error.message)); };
  function user() {
    const op = invent(boardOf(view), "user");
    waitFor(op.label, host.edit(() => apply(op, boardOf(view).items, view), op.label).shown.then(answer => { op.made = !!answer && !answer.changed; }));
  }
  function script() {
    const label = "Script "+(++edits), begun = asked.length, onItsWay = [...unanswered], from = shown, op = {}, by = extension(), planned = random() < .3;
    // What makes a script's work out of date: another's edit, and for a plan its own other edits too.
    const foreign = label => planned || made.get(label)?.by !== by, others = steps.filter.bind(steps, step => step.revision > from && foreign(step.label));
    const take = edit => { made.delete(edit.label); Object.assign(op, edit, {by, label, planned, read:shown}); made.set(label, op); };
    waitFor(label, Promise.resolve(planned ? by.route({plan:design => {
      take({who:"script", ops:[{kind:"add", item:{id:uuid(1000+(++edits)), kind:"via", x:edits, y:9, diameter:.6, drill:.3, layer:"Multi", net:"GND"}}]});
      return op;
    }}) : by.transaction(label, async tx => {
      for (let wait = pick([0, 1, 20]); wait; wait--) await later();
      take(invent(boardOf(view), "script"));
      for (const {kind, id, field, value, item} of op.ops)
        if (kind === "set") tx.update(id, {[field]:value}); else if (kind === "remove") tx.remove(id); else tx.add(item);
    })).then(result => {
      op.made = result.applied > 0;
      if (op.made && planned) count("plan made");
      else if (op.made) rule(!others().some(step => step.revision <= op.read), label+" was made, but the design changed while its callback waited");
      // Not sent at all: something else changed the design the script had read.
      if (result.stale) count(planned ? "plan stale" : "stale", rule(op.answer?.refused !== HELD && (others().length || [...onItsWay, ...asked.slice(begun)].some(foreign)), label+" is stale on the design it read"));
      else rule(!planned || op.made || op.answer?.refused === HELD && result.blocked, label+" was refused and its script not told: "+JSON.stringify(result));
    }, error => count("overtaken", rule(shown > op.read && !op.answer, label+" failed: "+error.message))));
  }
  // (A Save fails with an edit that was made before it.)
  const ask = kind => { const token = kind+" "+(++edits); asked.push(token); waitFor(token, mirror.forward(kind, {token})); };

  await Promise.all([mirror.receive({type:"arrival", tab:boardId}), (async () => { while (!view) await deliver(); })()]);
  for (let n = 0; n < 120; n++) {
    const act = random();
    if (act < .78) await deliver();
    else if (act < .85) user(); else if (act < .95) script();
    else if (act < .963) ask("undo"); else if (act < .973) ask("redo"); else if (act < .983) ask("save");
    else if (act < .989) closed = !closed; else if (act < .996) { if (!closed) here(); } else switchDraft();
  }
  do await deliver(); while (messages.length);

  assert.deepEqual(faults, []);
  assert.deepEqual([...unanswered], [], "every edit, Undo and Save is answered");
  assert.deepEqual(arrived, asked.filter(label => arrived.includes(label)), "they reach the main window in the order they were made");
  for (const [label, op] of made) if (op.who !== "main")
    assert.equal(steps.filter(step => step.label === label).length, op.made ? 1 : 0, label+": the answer is what happened");
  assert.deepEqual(boardOf(held.project()).items, model.items, "every edit did what was asked and nothing else");
  assert.deepEqual(copy(recordsOf(held.project())), copy(model.records), "and to the project's records");
  assert.deepEqual(copy([boardOf(view), recordsOf(view)]), copy([boardOf(held.project()), recordsOf(held.project())]), "the window shows the main project");
}

require("../support/async-suite.cjs")(async () => {
  for (const file of ["kernel/model/model", "packages/library/parts", "kernel/transactions/proposal", "kernel/transactions/commit", "kernel/transactions/headless-keeper", "kernel/runtime/atrium-api", "packages/pcb-autorouter/autorouter-calls"]) require("../../app/"+file+".js");
  // A planner of the whole board, as the autorouter is.
  globalThis.WaffleAutorouter = {routeBoard:(board, defs, {plan}) => plan(board), apply:(board, {ops}) => { board.items.push(ops[0].item); }};
  const seen = {};
  for (let seed = 1; seed <= 250; seed++)
    try { await randomEdits(seed, seen); } catch (error) { error.message = "seed "+seed+": "+error.message; throw error; }
  // A run that never met one of these proves nothing about it.
  for (const met of ["at once", "user waited", "script waited", "several objects", "Undo", "Redo", "save", "not sent", "stale", "plan made", "plan not sent", "plan stale", "main window first", "held", "held plan", "replaced", "gone", "neighbour", "locked", "designator", "record"])
    assert.ok(seen[met], "never met: "+met);
  let revision = 50, epoch = "first writer", shown, barrier, rejectEdit;
  const commands = [], listeners = {};
  globalThis.WaffleNavHost = {on(type, f){listeners[type]=f;}, project:()=>initial, projectEpoch:()=>1, currentId:()=>schematic, info:message=>{throw Error(message);},
    async replaceProject(view) { shown = view.name; }};
  globalThis.WaffleHost = {async workspaceWindow(request) {
    if (request.operation === "describe") return {writer:false, project, window:secondary, tab:schematic};
    if (request.operation === "command") {
      commands.push(request.value.kind);
      if (request.value.kind === "edit") return new Promise((_,reject)=>{rejectEdit=reject;});
      return true;
    }
    assert.equal(request.operation,"snapshot");
    const packet = {document:request.value.document, auxiliary:{revision}, project:{id:project,name:`${epoch} revision ${revision}`}, epoch, revision};
    if (barrier) {
      const pending = barrier;
      barrier = null;
      pending.read();
      await pending.resume;
    }
    return packet;
  }};
  globalThis.WaffleLazy = {need:async () => ({diff:() => [{target:"library"}]})};
  require("../../app/shell/project-io-staging/project-window-client.js");
  const client = WaffleProjectWindowClient;
  await client.receive({type:"arrival",tab:schematic});
  await client.receive({type:"change",revision});
  globalThis.WaffleNavHost.info = () => {};
  await client.receive({type:"writer-unavailable"});
  globalThis.WaffleNavHost.info = message => {throw Error(message);};
  epoch = "recovered writer";
  revision = 1;
  await client.receive({type:"view",tab:schematic});
  let read, resume;
  const started = new Promise(resolve=>{read=resolve;});
  barrier = {read,resume:new Promise(resolve=>{resume=resolve;})};
  const firstRefresh = client.receive({type:"change",revision:++revision});
  await started;
  await client.receive({type:"change",revision:++revision});
  resume();
  await firstRefresh;
  assert.equal(shown,"recovered writer revision 3");
  const edit = client.submit({}, {}, "Edit"), save = client.forward("save",{all:true});
  await Promise.resolve();
  rejectEdit(Error("Project changed before the field could be committed."));
  assert.deepEqual((await Promise.allSettled([edit,save])).map(row=>row.status),["rejected","rejected"]);
  assert.deepEqual(commands,["edit"]);
  assert.equal(await client.forward("save",{all:true}),true);
  assert.deepEqual(commands,["edit","save"]);

  // Supersede a view while the editor is waiting on leave checks, then refuse its replacement.
  const replacing = new Promise(resolve=>{read=resolve;});
  const resumeReplace = new Promise(resolve=>{resume=resolve;});
  let obsolete;
  WaffleNavHost.replaceProject = async (view, options) => {
    if (options.document === board) {
      read();
      await resumeReplace;
      obsolete = !options.current();
      if (!obsolete) shown = view.name;
      return !obsolete;
    }
    return false;
  };
  epoch = "another writer";
  revision = 4;
  const pending = client.receive({type:"view",tab:board});
  await replacing;
  const refused = client.receive({type:"view",tab:schematic});
  resume();
  await Promise.all([pending, refused]);
  assert.equal(obsolete,true);
  assert.equal(shown,"recovered writer revision 3");
  assert.deepEqual(client.presenter(),{revision:3});
  let submitted;
  const mirrorHost = WaffleHost.workspaceWindow;
  const lazy = globalThis.WaffleLazy;
  WaffleHost.workspaceWindow = async request => { submitted = request.value.data; return {revision:3,dirty:true}; };
  assert.deepEqual(await client.submit({}, {}, "Edit the displayed snapshot"),{revision:3,dirty:true,held:true,alone:true},"the receipt; the view holds the edit already");
  assert.deepEqual([submitted.document,submitted.epoch,submitted.revision],[schematic,"recovered writer",3]);
  // An edit settles with the refresh that holds it, and says whether another edit came with it.
  let sameRevision;
  WaffleNavHost.replaceProject = async (view, options) => { shown = view.name; sameRevision = options.sameRevision; };
  epoch = "recovered writer";
  for (const [made, settled, alone] of [[5,5,true],[6,8,false]]) {
    WaffleHost.workspaceWindow = async request => request.operation === "command" ? {revision:made} : mirrorHost(request);
    let view = null;
    const sent = client.submit({}, {}, "Edit").then(value => { view = value; });
    revision = made-1;
    await client.receive({type:"change",revision});
    assert.equal(view,null,"a refresh from before the edit does not settle it");
    revision = settled;
    await client.receive({type:"change",revision});
    await sent;
    assert.deepEqual(view,{revision:made,held:true,alone});
  }
  assert.equal(sameRevision,false);
  await client.receive({type:"change",revision});
  assert.equal(sameRevision,true,"a refresh at the revision shown: only copper was refilled");
  // Another edit submitted here meanwhile is not the caller's, so what the caller planned before it is out of date.
  // The writer refuses that edit, and says so in its answer; any other rejection leaves the outcome unknown.
  let answers = [];
  WaffleHost.workspaceWindow = async request => request.operation === "command" ? answers.shift()() : mirrorHost(request);
  answers = [() => ({revision:++revision}), () => ({refused:"The project changed."}), () => { throw Error("The main window has gone."); }];
  const submits = await Promise.allSettled([1,2,3].map(n => client.submit({}, {}, "Edit "+n)));
  assert.deepEqual(submits[0].value,{revision,held:true,alone:false});
  assert.deepEqual(submits.slice(1).map(({reason}) => [reason.message,!!reason.unknown]),
    [["The project changed.",false],["The main window has gone.",true]]);
  // The wait for the refresh ends without one: the writer no longer has the tab, or has gone while it was asked for it.
  const said = [], info = WaffleNavHost.info;
  WaffleNavHost.info = message => said.push(message);
  const early = client.submit({}, {}, "Edit before a project switch");
  answers = [() => ({revision:++revision})];
  WaffleHost.workspaceWindow = async request => { if (request.operation === "command") return answers.shift()(); throw Error("The selected project tab is unavailable."); };
  assert.deepEqual(await early,{revision,held:false,alone:false});
  assert.deepEqual(said,["The selected project tab is unavailable."]);
  let asked;
  const snapshotAsked = new Promise(resolve => { asked = resolve; });
  answers = [() => ({revision:++revision})];
  WaffleHost.workspaceWindow = request => request.operation === "command" ? Promise.resolve(answers.shift()()) : new Promise(() => asked());
  const orphan = client.submit({}, {}, "Edit before the main window goes");
  await snapshotAsked;
  await client.receive({type:"writer-unavailable"});
  assert.deepEqual(await orphan,{revision,held:false,alone:false});
  assert.throws(() => client.submit({}, {}, "Edit without a main window"), error => /writer is unavailable/.test(error.message) && !error.unknown);
  // So does the wait for its answer.
  WaffleHost.workspaceWindow = mirrorHost;
  await client.receive({type:"view",tab:schematic});
  const sending = new Promise(resolve => { WaffleHost.workspaceWindow = () => { resolve(); return new Promise(() => {}); }; });
  const unanswered = assert.rejects(client.submit({}, {}, "Edit while the main window goes"), {unknown:true});
  await sending;
  await client.receive({type:"writer-unavailable"});
  await unanswered;
  WaffleHost.workspaceWindow = mirrorHost;
  await client.receive({type:"view",tab:schematic});
  WaffleNavHost.info = info;

  // Refusing or failing a switch must not redirect the next refresh to the rejected tab.
  WaffleHost.workspaceWindow = mirrorHost;
  const attempts = [], errors = [];
  let active = schematic;
  WaffleNavHost.info = message => errors.push(message);
  WaffleNavHost.currentId = () => active;
  WaffleNavHost.replaceProject = async (_, {document}) => {
    attempts.push(document);
    if (document === board) return false;
    if (document === library) throw Error("Cannot open library");
    active = document;
  };
  for (const tab of [board, library]) {
    await client.receive({type:"view",tab});
    await client.receive({type:"change",revision:++revision});
  }
  assert.deepEqual(attempts,[board,schematic,library,schematic]);
  assert.deepEqual(errors,["Cannot open library"]);

  // A lazy probe cannot mute local selection or run in a replacement snapshot.
  globalThis.WafflePrefs = {get:key => key === "butter.windows"};
  WaffleNavHost.selection = () => [];
  WaffleNavHost.highlight = () => "";
  WaffleNavHost.replaceProject = async (_, {document}) => { active = document; };
  const probes = [];
  globalThis.WaffleLazy = {need:() => new Promise(resolve => {resume = resolve;})};
  const delayedProbe = client.receive({type:"probe",value:{docId:schematic}});
  listeners.selection();
  assert.equal(commands.at(-1),"selection");
  await client.receive({type:"view",tab:board});
  const probe = {go:value => { probes.push(value.docId); listeners.selection(); }};
  resume(probe);
  await delayedProbe;
  globalThis.WaffleLazy = {need:async () => probe};
  await client.receive({type:"probe",value:{docId:board}});
  assert.deepEqual(probes,[board]);
  assert.deepEqual(commands,["edit","save","selection"],"the applied probe does not echo its selection");
  assert.deepEqual(errors,["Cannot open library"]);
  globalThis.WaffleLazy = lazy;

  // The writer tells its detached windows about its own edits only: a project shown in the main window (a
  // workspace tab, an open) edits nothing they show, so it is not published as a "change" for them to refetch.
  const heard = {}, broadcasts = [], session = {grant:"grant", setView:async () => true,
    localState:{projectWindows:{version:W.version, project, owner:primary, current:detached, saved:[]}}};
  globalThis.WaffleNavHost = {on(type, f) { (heard[type] ||= []).push(f); }, onEdit(f) { (heard.edit ||= []).push(f); },
    folderProject:() => session, project:() => ({id:project}), authoredRevision:() => 7, info:message => { throw Error(message); }};
  globalThis.WaffleHost = {async workspaceWindow(request) {
    if (request.operation === "describe") return {writer:true, project, window:primary, tab:board};
    if (request.operation === "broadcast") broadcasts.push(request.value.type);
    return true;
  }};
  const writerClient = "../../app/shell/project-io-staging/project-window-client.js";
  delete require.cache[require.resolve(writerClient)];
  require(writerClient);
  await WaffleProjectWindowClient.discardPending();
  for (const f of heard.change || []) f({shown:true});
  assert.deepEqual(broadcasts, [], "a project shown in the writer is not published to its windows");
  for (const f of heard.edit || []) f({});
  assert.deepEqual(broadcasts, ["change"], "the writer's edit is");
  // The receipt of a detached window's edit names the revision that edit made, not a later one: the user can edit in
  // this window while the edit is written to the recovery store.
  let authored = 7;
  WaffleNavHost.authoredRevision = () => authored;
  WaffleNavHost.project = () => ({id:project,name:"Project",documents:[]});
  WaffleNavHost.isDirty = () => true;
  WaffleNavHost.edit = () => { authored++; return true; };
  WaffleNavHost.afterWorkspaceGesture = action => action();
  Object.assign(session, {requireClosure:async () => {}, completeFor:() => true});
  session.flushDrafts = async () => { authored++; };
  session.workspaceDocuments = async () => [{id:schematic}];
  const epochOf = (await WaffleProjectWindowClient.serve({operation:"snapshot",from:secondary,value:{document:schematic}})).epoch;
  globalThis.WaffleLazy = {need:async () => ({inspect(){}, ready(){}, applyChecked:(p, proposal, {edit}) => edit(() => {}) ? 1 : 0})};
  globalThis.Waffle = {...Waffle, locks:{declared:(kind, change) => change}};
  const receipt = await WaffleProjectWindowClient.serve({from:secondary,value:{kind:"edit",
    data:{id:uuid(50),document:schematic,epoch:epochOf,revision:7,label:"Edit",ops:[{op:"set",target:"library"}]}}});
  assert.deepEqual([receipt.revision,receipt.dirty,receipt.error,authored],[8,true,undefined,9]);
  // An edit the project holds is never answered as refused, whatever fails after it.
  const second = () => WaffleProjectWindowClient.serve({from:secondary,value:{kind:"edit",
    data:{id:uuid(51),document:schematic,epoch:epochOf,revision:9,label:"Edit",ops:[{op:"set",target:"library"}]}}});
  session.flushDrafts = async () => { throw Error("The recovery store is full."); };
  assert.deepEqual(await second(),{id:uuid(51),revision:10,error:"The recovery store is full."});
  assert.match((await second()).refused,/The project changed/,"an edit of an older design is refused");
  assert.equal(authored,10);
  globalThis.WaffleLazy = lazy;
  // Work held on a draft is out of date in both windows or in neither. A design without a draft ID (0.8, or none yet) is
  // told from the one that replaced it in the folder by the main window's count alone, which its snapshot carries.
  {
    const PS = WaffleProjectSession, main = WaffleNavHost, bridge = WaffleHost, writer = WaffleProjectWindowClient, mainProject = main.project;
    const windowOf = project => ({project, projectEpoch:1});
    const held = (host, entry) => {
      Object.assign(host, {activeProjectId:() => "slot", projectEpoch:() => 1, session:() => entry, project:() => entry.project});
      return [PS.holdDraft(host), PS.capture(host, {object:false})];
    };
    const mainEntry = windowOf({id:project,name:"Project",documents:[],revision:{letter:"A",status:"draft"}});
    const here = {currentId:() => schematic, on() {}, info:message => { throw Error(message); },
      async replaceProject(view) { hereEntry.project = view; }}, hereEntry = windowOf(null);
    globalThis.WaffleNavHost = here;
    globalThis.WaffleHost = {async workspaceWindow({operation, value}) {
      if (operation === "describe") return {writer:false, project, window:secondary, tab:schematic};
      if (operation !== "snapshot") return true;
      globalThis.WaffleNavHost = main;
      try { return JSON.parse(JSON.stringify(await writer.serve({operation, from:secondary, value}))); }
      finally { globalThis.WaffleNavHost = here; }
    }};
    delete require.cache[require.resolve(writerClient)];
    require(writerClient);
    const mirror = WaffleProjectWindowClient;
    held(main, mainEntry);
    await mirror.receive({type:"arrival",tab:schematic});
    let work;
    const hold = () => { work = [held(main, mainEntry), held(here, hereEntry)]; };
    const current = async change => {
      change?.(mainEntry.project);
      await mirror.receive({type:"change"});
      return work.map(checks => checks.map(check => !!check()));
    };
    const all = kept => [[kept,kept],[kept,kept]];
    for (const count of [0, 1, 2]) {
      hold();
      assert.deepEqual(await current(), all(true), "a refresh, " + count + " designs after the first");
      assert.deepEqual(await current(p => WaffleRevisionRecord.follow(p)), all(false), "the folder's design was replaced");
    }
    for (const id of [undefined, uuid(60)]) {
      mainEntry.project.revision = {id, letter:"A", status:"draft"};
      await current();
      hold();
      assert.deepEqual(await current(p => { p.name = "Renamed"; }), all(true), "the project was renamed");
      if (id) assert.deepEqual(await current(p => { p.revision.letter = "B"; }), all(true), "the draft was renamed");
      assert.deepEqual(await current(p => { p.revision = {id:id && uuid(61), letter:"C", status:"draft"}; }), all(false), "another draft");
      hold();
      if (!id) assert.deepEqual(await current(p => { p.revision = WaffleRevisionRecord.carryDraft(p, {...p.revision, id:uuid(59)}); }), all(true), "the draft got its first ID");
    }
    Object.assign(globalThis, {WaffleNavHost:main, WaffleHost:bridge, WaffleProjectWindowClient:writer});
    main.project = mainProject;
    for (const key of ["activeProjectId", "projectEpoch", "session"]) delete main[key];
  }
  // What this window reads from its folder reaches the others too; a document it only loads does not.
  broadcasts.length = 0;
  for (const purpose of ["idle", "disk"]) for (const f of heard["folder-owner"] || []) f({kind:"project", purpose});
  assert.deepEqual(broadcasts, ["change"]);
  // A command from a detached window must not launch its tool in a different project.
  const actions = [];
  let current = session;
  WaffleNavHost.folderProject = () => current;
  assert.equal(WaffleProjectWindowClient.routeProbe({docId:schematic}), true);
  current = {...session};
  assert.equal(WaffleProjectWindowClient.routeProbe({docId:schematic}), false, "a copy cannot target the original's detached tab");
  WaffleNavHost.act = action => actions.push(action);
  WaffleNavHost.selectDocument = async () => { current = null; };
  const mainBridge = WaffleHost.workspaceWindow, dialogs = {querySelector:() => null}, start = (action, document = schematic) =>
    WaffleProjectWindowClient.serve({from:secondary,value:{kind:"tool-action",data:{action,document,selection:["r1"]}}});
  Object.assign(globalThis, {document:dialogs, WaffleKeymap:{command:() => null, handsOver:action => action === "eco" || action === "open", wholeProject:(action, need) => action === "eco" || action === "open" && need === "main"}});
  Object.assign(WaffleNavHost, {showing:() => false, docById:() => ({kind:"schematic"}), select:ids => actions.push(ids)});
  for (const stage of ["layout", "selection"]) {
    current = session;
    WaffleHost.workspaceWindow = async request => { if (stage === "layout") current = null; return mainBridge(request); };
    await assert.rejects(start("eco"), /writer is unavailable/);
  }
  WaffleHost.workspaceWindow = mainBridge;
  current = session;
  await assert.rejects(start("save"), /runs in its own window/);
  await assert.rejects(start("eco", board), /unavailable in a detached/, "a document of another window");

  // Document activation may be cancelled or fail without rejecting.
  WaffleNavHost.currentId = () => library;
  WaffleNavHost.selectDocument = async () => {};
  await assert.rejects(start("eco"), /tab is unavailable/);
  assert.deepEqual(actions, []);
  await start("open");
  WaffleNavHost.currentId = () => schematic;
  await start("eco");
  assert.deepEqual(actions, ["open", ["r1"], "eco"]);
  // A detached window's viewed copy follows a handed-over command into the main window.
  const shownInstances = [];
  globalThis.WaffleNavCommon = {showMenuRow(){}, async showInstance(editor, docId, instanceId) { shownInstances.push([docId, instanceId]); }};
  await WaffleProjectWindowClient.serve({from:secondary, value:{kind:"tool-action", data:{action:"eco", document:schematic, instance:"inst-b", selection:["r1"]}}});
  assert.deepEqual(shownInstances, [[schematic, "inst-b"]]);
  globalThis.WaffleNavCommon.showInstance = async () => { current = null; };
  await assert.rejects(WaffleProjectWindowClient.serve({from:secondary, value:{kind:"tool-action", data:{action:"eco", document:schematic, instance:"inst-b", selection:["r1"]}}}), /writer is unavailable/);
  current = session;
  delete globalThis.document;

  // Recovery readiness belongs to the session that raised the event.
  const loaded = [], diagnostics = [];
  const other = {grant:"other",localState:{workspacePending:{label:"Other project's edit"}}};
  current = session;
  const menu = {};
  WaffleNavHost.registerAction = (id,run) => {menu[id]=run;};
  WaffleNavHost.info = message => diagnostics.push(message);
  WafflePrefs.on = () => {};
  globalThis.WaffleNavCommon = {showMenuRow(){}};
  globalThis.addEventListener = (type, fn) => {listeners[type] = fn;};
  globalThis.WaffleLazy = {need:async name => {
    loaded.push(name);
    if (name === "WaffleButterEditor") current = other;
    return {installTabs(){}};
  }};
  WaffleProjectWindowClient.install();
  await WaffleProjectWindowClient.discardPending(); // wait for install's initial readiness check
  session.workspaceRecoveryReady = true;
  await listeners["atrium-window-workspace-ready"]();
  assert.deepEqual(loaded,["WaffleWindowsUI","WaffleButterEditor"]);
  assert.deepEqual(diagnostics,[]);
  assert.equal(WaffleProjectWindowClient.status().recovery,null);
  // A queued discard or lazy menu action must not act on the copy now in front.
  const writes = [];
  current = session;
  const discard = WaffleProjectWindowClient.discardPending();
  current = {...session, setView:async value => writes.push(value)};
  await assert.rejects(discard, /writer is unavailable/);
  assert.deepEqual(writes, []);
  const owner = {id:project}, moved = [];
  let live = owner, tab = board;
  WaffleNavHost.project = () => live;
  WaffleNavHost.currentId = () => tab;
  const move = menu["butter.windows.move-tab-to-new-window"];
  const need = async () => ({apply:id => moved.push(id)});
  globalThis.WaffleLazy = {need};
  globalThis.WaffleButter = {failure:()=>null};
  require("../../app/shell/project-io-staging/window-commands-ui.js");
  const source = WaffleWindowsUI.liveSource();
  const drag = () => source.run("move-tab-to-new-window", {tab:board});
  const menuWait = move(), dragWait = drag();
  live = {...owner};
  await menuWait;
  await assert.rejects(dragWait, /project changed/);
  live = owner;
  const tabWait = move();
  tab = library;
  await tabWait;
  assert.deepEqual(moved, []);
  await move();
  await drag();
  assert.deepEqual(moved, Array(2).fill("butter.windows.move-tab-to-new-window"));
  globalThis.WaffleLazy = lazy;

  // Detached windows receive recovery draft-error warnings from the main writer via broadcasts and initial snapshots,
  // ignore parking-only hides and stale out-of-order snapshots, and clear on recovery or writer-unavailable.
  {
    const clientOf = (env) => {
      const scope = Object.create(globalThis, Object.fromEntries(Object.entries(env).map(([k, v]) => [k, {value: v, writable: true}])));
      new Function("globalThis", clientSource)(scope);
      return {client: scope.WaffleProjectWindowClient, scope};
    };
    const sessionListeners = new Set();
    let activeError = null, activeWriterSession = null;
    const docs = [{id: board, kind: "pcb", name: "Board", items: []}, {id: schematic, kind: "schematic", name: "Sheet 1", items: []}];
    const writerSession = {
      grant: "grant-warn",
      localState: {projectWindows: {version: W.version, project, owner: primary, current: detached, saved: []}},
      on(fn) { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
      draftMetrics: () => ({error: activeError}),
      setView: async () => true, flushDrafts: async () => {}, requireClosure: async () => {}, completeFor: () => true,
      workspaceDocuments: async () => [docs[1]]
    };
    activeWriterSession = writerSession;
    const emit = (ev, detail) => { for (const fn of sessionListeners) fn(ev, detail); };
    const sentBroadcasts = [];
    let writerRev = 1;
    const writerHost = {
      project: () => ({id: project, name: "Project", documents: docs, library: []}),
      currentId: () => board, folderProject: () => activeWriterSession, authoredRevision: () => writerRev,
      on() {}, onEdit() {}, info: m => { throw Error(m); }, afterWorkspaceGesture: fn => fn()
    };
    const {client: writerWin, scope: writerScope} = clientOf({
      crypto, WaffleNavHost: writerHost, WafflePrefs: {get: () => true},
      WaffleHost: {async workspaceWindow({operation, value}) {
        if (operation === "describe") return {writer: true, project, window: primary, tab: board};
        if (operation === "broadcast") sentBroadcasts.push(value);
        return true;
      }}
    });
    await writerWin.discardPending();
    const mirrorWarnings = [], mirrorHides = [];
    let recoverResolve = null, allowInfo = false;
    const mirrorRecover = {
      warning(_a, _h, text, owner) { mirrorWarnings.push({text, owner}); },
      hideWarning(owner) { mirrorHides.push(owner); }
    };
    const {client: mirrorWin, scope: mirrorScope} = clientOf({
      crypto, document: {body: {}}, WaffleAutosave: {id: "autosave"}, WaffleRecover: mirrorRecover,
      WafflePrefs: {get: () => true},
      WaffleLazy: {need: async name => name === "WaffleProposal" ? {diff: () => []} : new Promise(r => { recoverResolve = r; })},
      WaffleNavHost: {project: () => ({id: project}), currentId: () => schematic, on() {}, info: m => { if (!allowInfo) throw Error(m); }, replaceProject: async () => true},
      WaffleHost: {async workspaceWindow({operation, value}) {
        if (operation === "describe") return {writer: false, project, window: secondary, tab: schematic};
        if (operation === "snapshot") return JSON.parse(JSON.stringify(await writerWin.serve({operation, from: secondary, value})));
        return true;
      }}
    });

    // 1. Existing draft error is carried in the initial snapshot when a detached window arrives.
    activeError = "Initial storage full";
    await mirrorWin.receive({type: "arrival", tab: schematic});
    assert.equal(mirrorWarnings.length, 1);
    assert.equal(mirrorWarnings[0].text, "Initial storage full");
    const mirrorOwner = mirrorWarnings[0].owner;
    assert.equal(typeof mirrorOwner, "symbol", "detached warning uses its own owner token");

    // 2. Parking the project in the main window does NOT clear the detached window's warning,
    // and unparking with the same error still active sends no redundant broadcast.
    emit("draft-error", {message: null, parked: true});
    activeWriterSession = null;
    assert.equal(sentBroadcasts.length, 0, "parking in main window does not broadcast draft-error clear");
    assert.equal(mirrorHides.length, 0);
    activeWriterSession = writerSession;
    emit("draft-error", {message: activeError, unparked: true});
    assert.equal(sentBroadcasts.length, 0, "unparking with an unchanged error sends no redundant broadcast");

    // 2b. If the draft error resolves while the main window is parked on another project,
    // unparking broadcasts the clear so detached windows do not keep a stale warning.
    emit("draft-error", {message: null, parked: true});
    activeWriterSession = null;
    activeError = null;
    emit("draft-error", {message: null}); // dropped while parked (editor.folderProject() !== ownerSession)
    assert.equal(sentBroadcasts.length, 0, "recovery while parked does not broadcast before unpark");
    activeWriterSession = writerSession;
    emit("draft-error", {message: null, unparked: true});
    assert.equal(sentBroadcasts.length, 1, "unparking after recovery while parked broadcasts clear");
    assert.equal(sentBroadcasts[0].type, "draft-error");
    assert.equal(sentBroadcasts[0].message, null);
    await mirrorWin.receive(sentBroadcasts[0]);
    assert.equal(mirrorHides.length, 1);
    assert.equal(mirrorHides[0], mirrorOwner);

    // 3. Direct failure & recovery while active broadcasts both transitions cleanly.
    activeError = "Disk quota full";
    emit("draft-error", {message: activeError});
    assert.equal(sentBroadcasts.length, 2);
    await mirrorWin.receive(sentBroadcasts.at(-1));
    assert.equal(mirrorWarnings.at(-1).text, "Disk quota full");
    activeError = null;
    emit("draft-error", {message: null});
    assert.equal(sentBroadcasts.length, 3);
    assert.equal(sentBroadcasts.at(-1).message, null);
    await mirrorWin.receive(sentBroadcasts.at(-1));
    assert.equal(mirrorHides.length, 2);
    assert.equal(mirrorHides.at(-1), mirrorOwner);

    // 4. Out-of-order older snapshot (taken before failure) does not clear a newer draft-error broadcast.
    const olderSnapshot = JSON.parse(JSON.stringify(await writerWin.serve({operation: "snapshot", from: secondary, value: {document: schematic}})));
    activeError = "Quota exceeded later";
    emit("draft-error", {message: activeError});
    const failureBroadcast = sentBroadcasts.at(-1);
    await mirrorWin.receive(failureBroadcast);
    assert.equal(mirrorWarnings.at(-1).text, "Quota exceeded later");
    const hidesBeforeStale = mirrorHides.length;
    const origBridge = mirrorScope.WaffleHost.workspaceWindow;
    mirrorScope.WaffleHost.workspaceWindow = async req => req.operation === "snapshot" ? olderSnapshot : origBridge(req);
    await mirrorWin.receive({type: "change"});
    assert.equal(mirrorHides.length, hidesBeforeStale, "stale snapshot before draft-error does not hide warning");
    mirrorScope.WaffleHost.workspaceWindow = origBridge;

    // 5. writer-unavailable clears the warning and blocks late lazy WaffleRecover loads.
    allowInfo = true;
    await mirrorWin.receive({type: "writer-unavailable"});
    assert.equal(mirrorHides.length, hidesBeforeStale + 1);
    assert.equal(mirrorHides.at(-1), mirrorOwner);
    mirrorScope.WaffleRecover = undefined;
    await mirrorWin.receive({type: "draft-error", message: "Late error"});
    await mirrorWin.receive({type: "writer-unavailable"});
    const beforeLazy = mirrorWarnings.length;
    recoverResolve?.(mirrorRecover);
    await Promise.resolve();
    assert.equal(mirrorWarnings.length, beforeLazy, "late WaffleRecover load after writer-unavailable does not show stale warning");

    // 6. Detached-window Undo/Redo gates on requesting doc ID with {silent: true} and passes doc ID to editor.historyGo();
    // mirror arrival terminates any active live session via WaffleKernelHost.get("collab").leave(true).
    const historyCalls = [], guardCalls = [];
    writerScope.WaffleKernelHost.provide("collab", Object.freeze({
      guardDocument(id, opts) {
        guardCalls.push([id, opts]);
        return id === board ? "Alice is editing Board." : "";
      },
      isDocumentBlocked: id => id === board,
      guardObjects: () => "",
      leave: () => {}
    }));
    writerHost.historyGo = (dir, tree, reqDoc) => { historyCalls.push([dir, tree, reqDoc]); writerRev++; };
    const undoAns = await writerWin.serve({from: secondary, value: {kind: "undo", data: {document: schematic}}});
    assert.equal(undoAns.revision, writerRev, "detached window Undo on unlocked schematic succeeds even when main window's active board is locked");
    assert.deepEqual(historyCalls, [[-1, null, schematic]], "detached window forwards requesting document ID into editor.historyGo()");
    assert.deepEqual(guardCalls, [[schematic, {silent: true}]], "detached window checks guardDocument with {silent: true}");
    const mirrorLeaveCalls = [];
    mirrorScope.WaffleKernelHost.provide("collab", Object.freeze({leave: immediate => mirrorLeaveCalls.push(immediate)}));
    await mirrorWin.receive({type: "arrival", tab: schematic});
    assert.deepEqual(mirrorLeaveCalls, [true], "mirror window arrival tears down live session via collab.leave(true)");

    // 7. M11: detachedTabs() exposes tabs held in detached mirror windows, and crash-recovery replay of an
    // already-committed edit succeeds even if another peer later locks the document (while new edits are refused).
    assert.deepEqual([...writerWin.detachedTabs()], [schematic], "detachedTabs() reports detached mirror window tabs");
    const replayId = uuid(777);
    const replayOps = [{op: "set", target: "document", id: schematic, path: ["name"], before: "Sheet 1", after: "Sheet 1 Renamed"}];
    const writerEpochVal = (await writerWin.serve({operation: "snapshot", from: secondary, value: {document: schematic}})).epoch;
    docs[1].name = "Sheet 1 Renamed"; // already committed before crash
    writerHost.isDirty = () => false;
    const prevLazy = globalThis.WaffleLazy;
    globalThis.WaffleLazy = writerScope.WaffleLazy = {need: async name => name === "WaffleProposal" ? WaffleProposal : globalThis[name], forContent: async () => {}};
    writerSession.localState.workspacePending = {
      id: replayId, document: schematic, revision: writerRev, epoch: writerEpochVal,
      label: "Rename sheet", ops: replayOps
    };
    writerScope.WaffleKernelHost.provide("collab", Object.freeze({
      guardDocument: id => id === schematic ? "Bob is editing Sheet 1." : "",
      isDocumentBlocked: id => id === schematic,
      guardObjects: () => "",
      leave: () => {}
    }));
    try {
      const replayReceipt = await writerWin.serve({from: secondary, value: {kind: "edit", data: writerSession.localState.workspacePending}});
      assert.equal(replayReceipt.refused, undefined, "M11 replay refused: " + replayReceipt.refused);
      assert.equal(replayReceipt.id, replayId, "M11: replay of already-committed edit succeeds even when doc is now locked");
      // A brand-new edit on the locked schematic is still refused before applyChecked.
      writerSession.localState.workspacePending = null;
      const newEditAns = await writerWin.serve({from: secondary, value: {kind: "edit", data: {
        id: uuid(778), document: schematic, revision: writerRev, epoch: writerEpochVal,
        label: "Second rename", ops: [{op: "set", target: "document", id: schematic, path: ["name"], before: "Sheet 1 Renamed", after: "Sheet 1 Again"}]
      }}});
      assert.match(newEditAns.refused || "", /Bob is editing Sheet 1/, "M11: uncommitted edit on locked document is still refused");
    } finally {
      globalThis.WaffleLazy = prevLazy;
      writerScope.WaffleKernelHost.provide("collab", null);
    }
  }
  console.log("Window workspaces preserve tab ownership, recover removed documents, refresh after writer replacement, and publish the writer's edits only");
});
