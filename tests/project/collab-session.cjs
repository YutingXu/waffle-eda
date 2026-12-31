"use strict";
// Live-session trust rules in collab-presence.js (Node + LinkeDOM).
const assert = require("node:assert/strict"), {parseHTML} = require("linkedom"); const H = require("../support/project-test.cjs"), {clone, loadApp, resistorDef, tick} = H;
const {window, document} = parseHTML("<!doctype html><html><body><div id=editor-area><div id=editor-panes></div></div></body></html>");
Object.assign(globalThis, {window, document, HTMLElement: window.HTMLElement, MutationObserver: class { observe() {} }});
Object.assign(window.HTMLElement.prototype, {
  showModal() { this.setAttribute("open", ""); this.open = true; },
  close() { this.removeAttribute("open"); this.open = false; this.dispatchEvent(new window.Event("close")); this.onclose?.(); }
});
window.HTMLCanvasElement.prototype.getContext = () => ({measureText: () => ({actualBoundingBoxLeft: 30, actualBoundingBoxRight: 30, actualBoundingBoxAscent: 40, actualBoundingBoxDescent: 0})});
const intervals = [], realInterval = setInterval; globalThis.setInterval = (fn, ms) => (intervals.push(ms), realInterval(fn, ms));
loadApp("model", "project-session", "format-2-codec", "collab-crdt"); const A = Waffle, C = WaffleCollabCRDT, def = resistorDef(), base = A.project("Shared", [def]);
base.documents[1].id = "doc-pcb"; base.documents[1].items.push({id: "v1", kind: "via", x: 3, y: 3, diameter: .6}); A.validate(base); let project = A.project("Mine", [def]), wire = null;
const notes = [], listeners = new Map(), sent = [], prefs = new Map([["collab.realtime", true]]), stored = new Map();
const emit = (type, arg) => { for (const f of listeners.get(type) || []) f(arg); };
const host = {
  project: () => project, revision: () => 1, isDirty: () => false, drag: () => null, tool: () => "select", selection: () => [], defs: () => new Map(),
  docById: id => project.documents.find(d => d.id === id), currentId: () => project.documents[0].id, selectDocument() {}, panes: () => [],
  view: () => ({camera: () => ({cx: 0, cy: 0, scale: 1, flipped: false}), worldToScreen: p => p, screenToWorld: p => p}), canvas: () => null, pointer: () => null,
  derive(fn) { fn(); }, markUnsaved() {}, info: t => notes.push(String(t)), undoSteps: () => ({history: [], future: []}), redraw() {},
  async replaceProject(p, o) { if (o.current && !o.current()) return false; project = p; return true; },
  on(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); return () => listeners.get(t).delete(fn); }, registerAction() {}, addRenderer: () => () => {}
};
loadApp("nav-common", "ui/dialog", "ui/kit"); Object.assign(WaffleNavCommon, {ready: fn => fn(host), toast() {}});
let answer = false;
Object.assign(globalThis, {
  WaffleShell: {dialog: WaffleUI.dialog, confirm: async () => answer},
  localStorage: {getItem: k => stored.has(k) ? stored.get(k) : null, setItem: (k, v) => stored.set(k, String(v)), removeItem: k => stored.delete(k)},
  WafflePref: {get: (k, d) => prefs.has(k) ? prefs.get(k) : d, set: (k, v) => prefs.set(k, v)},
  WaffleCollabCursors: {create: () => ({refresh() {}, request() {}, sample() {}, stop() {}}), waypoints: () => ({move() {}, reset() {}})},
  WaffleCollabObjectMotion: {create: () => ({change() {}, cancel() {}, localChange() {}, clear() {}, stop() {}}), limits: {items: 32, points: 2048}},
  WaffleLazy: {forContent: async () => {}, forProject: async () => {}}
});
const HOST = "p" + "H".repeat(22), MAL = "p" + "M".repeat(22), ME = "p" + "G".repeat(22), KEY = "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456";
globalThis.WaffleCollabTransport = {
  constants: {MAX_BODY: 8 * 1024 * 1024, CHUNK: 256 * 1024, PROTOCOL: 3}, newRoomKey: () => KEY, newSalt: () => "S".repeat(22), invitation: () => ({link: "", text: ""}),
  parseHostInvitation: t => /#atrium-host=1&/.test(t) ? {relay: "wss://collab.example.org", token: "T".repeat(24), name: "Alice"} : null,
  async connect(o) { wire = o; return {peer: ME, room: "r", state: "open", rtc: true, send: (k, b) => (sent.push({kind: k, body: b}), Promise.resolve()), paths: () => new Map(), close() {}}; }
};
loadApp("collab-presence"); const Live = WaffleCollabLive, say = (k, b, f) => wire.onMessage(k, b, f, {host: f === HOST});
const hello = (from, name, extra = {}) => say("hello", {name, has: true, vv: {}, personalUndo: 2, joinRound: 1, ...extra}, from);
const item = id => project.documents.flatMap(d => d.items).find(i => i.id === id); const until = async test => { for (let i = 0; i < 100 && !test(); i++) await tick(); return test(); };
const edit = fn => { fn(project); emit("change"); Live.flush(); }; const btn = (root, text) => [...root.querySelectorAll("button")].find(b => b.textContent === text);
const closeDialogs = () => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); };
require("../support/async-suite.cjs")(async () => {
  // 1. Project switch during start/join and Save-and-join races.
  for (const action of ["start", "join"]) {
    const pending = Live[action]("local", KEY); project = clone(project); emit("replace"); assert.deepEqual([await pending, Live.session()], [undefined, null], action);
  }
  const dirty = host.isDirty, owner = {id: "window", projectEpoch: 1, get project() { return project; }};
  Object.assign(host, {activeProjectId: () => owner.id, session: id => id === owner.id ? owner : null});
  for (const when of ["before", "during", "another draft", "first save"]) {
    let saves = 0, folder = null; host.isDirty = () => !folder; host.folderProject = () => folder;
    const replace = () => {
      project = clone(project); folder = {project}; const sameProject = when === "first save" || when === "another draft"; if (!sameProject) owner.projectEpoch++;
      if (when === "another draft") project.revision = {id: "next", letter: "B", status: "draft"}; emit("replace", {sameProject});
    };
    host.saveProject = async () => (saves++, replace(), true); const join = Live.dialog(), joining = btn(join, "Join with this key").onclick(); await tick();
    const saveBtn = btn(document, "Save and join"); assert.ok(saveBtn); if (when === "before") replace(); saveBtn.click(); await joining;
    assert.deepEqual([saves, !!Live.session()], [when === "before" ? 0 : 1, when === "first save"], when); Live.leave(); delete project.revision; closeDialogs();
  }
  host.isDirty = dirty; delete host.saveProject; delete host.activeProjectId; delete host.session; delete host.folderProject;

  // 2. Host-only initial snapshot, forged authors, host-only catch-up.
  const hostReplica = C.create({replica: HOST, project: clone(base)}), malReplica = C.create({replica: MAL, project: clone(base)});
  await Live.join("wss://relay.test", KEY, HOST); wire.onState("open", {peers: 2}); hello(HOST, "Host", {vv: hostReplica.vv(), waypoints: true, sharedRestore: "host"});
  hello(MAL, "Mallory", {vv: malReplica.vv(), waypoints: true, sharedRestore: "host"}); assert.equal(sent.find(m => m.kind === "want")?.body.to, HOST);
  say("snapshot", {to: ME, joinRound: Live.session().joinRound, snap: clone(malReplica.snapshot())}, MAL); await tick(); assert.equal(project.name, "Mine");
  say("snapshot", {to: ME, joinRound: Live.session().joinRound, snap: clone(hostReplica.snapshot())}, HOST);
  assert.ok(await until(() => Live.session()?.r)); assert.deepEqual([project.name, Live.session().host], ["Shared", HOST]); const S = Live.session();
  const hostEdit = H.collabChange(hostReplica, p => { p.documents[1].items.find(i => i.id === "v1").x = 40; }); say("ops", clone(hostEdit), MAL); assert.equal(item("v1").x, 3);
  say("ops", clone(hostEdit), HOST); assert.equal(item("v1").x, 40); const malEdit = H.collabChange(malReplica, p => { p.name = "Mallory was here"; });
  const hostEdit2 = H.collabChange(hostReplica, p => { p.documents[1].items.find(i => i.id === "v1").diameter = 2; });
  say("ops", {from: MAL, catchUp: true, to: ME, ops: [...clone(hostEdit2).ops, ...clone(malEdit).ops]}, MAL);
  assert.deepEqual([project.name, item("v1").diameter], ["Mallory was here", .6]);
  say("ops", {from: HOST, catchUp: true, to: ME, ops: hostEdit2.ops}, HOST); assert.equal(item("v1").diameter, 2);

  // 3. Whole-value board property conflicts report lost edits once.
  {
    loadApp("stackup", "rigid-flex", "diff"); const hosts = fn => { const b = H.collabChange(hostReplica, p => fn(p.documents[1])); return () => say("ops", clone(b), HOST); };
    const told = async fn => { notes.length = 0; await fn(); for (let i = 0; i < 5; i++) await tick(); return notes.filter(n => /at the same time/.test(n)); };
    const catchHostUp = () => {
      for (const m of sent.filter(m => m.kind === "ops")) hostReplica.receive(clone({from: ME, ops: m.body.ops.filter(op => op.ts.r === ME)}), {author: ME}); sent.length = 0;
    };
    const bend = {id: "b1", name: "Fold", a: [5, 0], b: [5, 9], angle: 90, radius: 1, width: 0, dynamic: false};
    const plate = {id: "s1", name: "Plate", side: "Top", material: "FR-4", thickness: .2, points: [[0, 0], [2, 0], [2, 2]]};
    const board = () => project.documents[1], stack = clone(WaffleStackup.preset(2)); delete stack.derived;
    hosts(d => { d.stackup = clone(stack); d.outline = [[0, 0], [20, 0], [20, 9], [0, 9]]; })(); sent.length = 0; let late = hosts(d => { d.stackup.stiffeners = [plate]; });
    assert.deepEqual(await told(() => edit(p => { p.documents[1].stackup.bends = [bend]; })), []);
    const expectedMsg = "Host changed " + board().name + " at the same time, and their version was kept. Not in it: Bend line Fold added. Make your change again if you still need it.";
    assert.deepEqual([await told(late), board().stackup.bends, board().stackup.stiffeners.length], [[expectedMsg], undefined, 1]);
    catchHostUp(); assert.deepEqual(await told(hosts(d => { d.stackup.stiffeners[0].thickness = .3; })), []); edit(p => { p.documents[1].stackup.bends = [bend]; }); catchHostUp();
    assert.deepEqual(await told(hosts(d => { d.stackup.bends = []; })), []);
    for (const [hostFn, myFn, match] of [
      [d => { d.outline = [[0, 0], [30, 0], [30, 9], [0, 9]]; }, d => { d.outline = [[0, 0], [20, 0], [20, 15], [0, 15]]; }, /Not in it: Board outline of .* changed: 20 × 9 mm → 20 × 15 mm/],
      [d => { d.layerNames = {"Mechanical 3": "Glue"}; }, d => { d.layerNames = {"Mechanical 3": "Shield"}; }, /at the same time/],
      [d => { delete d.stackup; }, d => { d.stackup.stiffeners[0].thickness = .4; }, /Not in it: Stiffener Plate: thickness .* → 0\.4 mm\./]]) {
      late = hosts(hostFn); edit(p => myFn(p.documents[1])); assert.match((await told(late))[0], match); catchHostUp();
    }
    assert.equal(board().stackup, undefined); hosts(d => { d.stackup = clone(stack); })(); sent.length = 0;
    late = hosts(d => { d.stackup.stiffeners = [plate]; }); edit(p => { delete p.documents[1].stackup; });
    assert.match((await told(late))[0], /Not in it: Stack-up of .* changed: \d+ → 0 layers/); catchHostUp();
    late = hosts(d => { d.pcbDrawing = {annotations: {}}; }); edit(p => { p.documents[1].pcbDrawing = {annotations: {"components/data#1": []}}; });
    assert.deepEqual(await told(late), []); catchHostUp();
  }

  // 4. Shared-restore boundary, group-library, merge snapshot, restore check, openPrivately, energy.
  edit(() => { item("v1").y = 9; }); assert.ok(S.r.canUndo()); const vv = S.r.vv(), malNext = H.collabChange(malReplica, p => { p.name = "Restored by Mallory"; });
  const fake = {to: ME, joinRound: S.joinRound, batches: [clone(malNext)], restore: MAL + ".1", through: {...vv}, restoredAt: {...vv, [MAL]: (vv[MAL] || 0) + 1}};
  say("ops", fake, MAL); assert.ok(S.restoreBoundary === undefined && S.r.canUndo());
  say("ops", {...fake, restore: HOST + ".1", restoredAt: {...vv, [HOST]: (vv[HOST] || 0) + 1}}, MAL); assert.equal(S.restoreBoundary, undefined);
  const hv = S.r.vv(), hostRestore = H.collabChange(hostReplica, p => { p.name = "Restored by host"; }, {recordUndo: false});
  say("ops", {to: ME, joinRound: S.joinRound, batches: [clone(hostRestore)], restore: HOST + ".1", through: {...hv}, restoredAt: {...hv, [HOST]: (hv[HOST] || 0) + 1}}, HOST);
  assert.deepEqual([S.restoreBoundary?.restore, project.name], [HOST + ".1", "Restored by host"]); const groupMessages = [], libBefore = JSON.stringify(project);
  const conn = Live.bindGroupLibrary({receive: (b, f) => groupMessages.push([b, f]), opened() {}, left() {}, offline() {}, ended() {}});
  say("group-library", {to: MAL, op: "find"}, HOST); say("group-library", {to: ME, op: "find"}, HOST); assert.deepEqual(groupMessages, [[{to: ME, op: "find"}, HOST]]);
  sent.length = 0; conn.send({op: "find"}); assert.equal(sent.at(-1).kind, "group-library"); conn.close(); say("group-library", {to: ME, op: "find"}, HOST);
  assert.deepEqual([groupMessages.length, JSON.stringify(project)], [1, libBefore]);
  const beforeVV = JSON.stringify(S.r.vv()), rogue = C.create({replica: MAL + "x", project: clone(base)}); H.collabChange(rogue, p => { p.name = "Merged from Mallory"; });
  say("snapshot", {to: ME, joinRound: S.joinRound, snap: clone(rogue.snapshot())}, MAL); assert.ok(JSON.stringify(S.r.vv()) === beforeVV && project.name !== "Merged from Mallory");
  sent.length = 0; say("restore", {id: "x.1", phase: "check"}, MAL); assert.ok(!sent.some(m => m.kind === "restore") && S.restoreHold === undefined);
  const jumps = []; host.historyGo = (n, tip) => jumps.push([n, tip]); loadApp("history-panel");
  const dlg = () => [...document.querySelectorAll("dialog[open]")].find(d => d.textContent.includes("Leave the live session?"));
  WaffleHistoryPanel.openPrivately("tip-1", "Branch A"); btn(dlg(), "Cancel").click(); assert.ok(!dlg() && Live.active() && !jumps.length);
  WaffleHistoryPanel.openPrivately("tip-1", "Branch A"); btn(dlg(), "Leave and open").click();
  assert.deepEqual([Live.active(), jumps, intervals.filter(ms => ms < 15000), wire.heartbeat, typeof wire.onBeat], [false, [[0, "tip-1"]], [], 20000, "function"]); Live.leave(true);

  // 5. Fallback non-host join after wait, host arrival reset, format stamp, rejoin, host resets & versions.
  project = A.project("Mine", [def]); sent.length = 0; await Live.join("wss://relay.test", KEY, HOST); Live.session().started -= 60000; wire.onState("open", {peers: 1});
  hello(MAL, "Mallory", {vv: malReplica.vv()}); assert.ok(!sent.some(m => m.kind === "want")); Live.session().waitFrom -= 20000; hello(MAL, "Mallory", {vv: malReplica.vv()});
  assert.ok(sent.find(m => m.kind === "want")?.body.to === MAL && notes.some(n => /host isn't here/.test(n)));
  const forged = C.create({replica: MAL, project: clone(base)}); H.collabChange(forged, p => { p.name = "Forged"; });
  say("snapshot", {to: ME, joinRound: Live.session().joinRound, snap: clone(forged.snapshot())}, MAL);
  assert.ok(await until(() => Live.session()?.r) && project.name === "Forged" && Live.session().base === "other");
  edit(p => { p.documents[1].items.find(i => i.id === "v1").x = 77; }); sent.length = 0; hello(HOST, "Host", {vv: hostReplica.vv(), sharedRestore: "host"});
  const catchUp = sent.filter(m => m.kind === "ops" && m.body.to === HOST);
  assert.ok(catchUp.length && sent.findIndex(m => m.kind === "hello") > sent.map(m => m.kind).lastIndexOf("ops") && sent.find(m => m.kind === "hello").body.base === "other");
  for (const m of catchUp) hostReplica.receive(clone({from: ME, ops: m.body.ops.filter(op => op.ts.r === ME)}), {author: ME});
  assert.equal(hostReplica.project().documents[1].items.find(i => i.id === "v1").x, 77); say("snapshot", {to: ME, joinRound: 1, reset: true, snap: clone(hostReplica.snapshot())}, HOST);
  assert.deepEqual([Live.session().base, project.name, item("v1").x], ["host", hostReplica.project().name, 77]);
  const stamp = project.formatVersion; malReplica.receive({ops: clone(hostReplica.since(malReplica.vv()))});
  say("ops", clone(H.collabChange(malReplica, q => { q.formatVersion = "9.0"; q.name = "Stamped"; })), MAL); assert.deepEqual([project.name, project.formatVersion], ["Stamped", stamp]);
  Live.leave(true); project = A.project("Mine", [def]); sent.length = 0; const OTHER = "p" + "O".repeat(22), relayed = C.create({replica: OTHER, snapshot: clone(hostReplica.snapshot())});
  await Live.join("wss://relay.test", KEY, HOST); wire.onState("open", {peers: 1}); Live.session().waitFrom -= 20000; hello(OTHER, "Olga", {vv: relayed.vv()});
  say("snapshot", {to: ME, joinRound: Live.session().joinRound, snap: clone(relayed.snapshot())}, OTHER); assert.ok(await until(() => Live.session()?.r) && item("v1").x === 77);
  edit(p => { p.name = "After rejoin"; }); const next = sent.filter(m => m.kind === "ops" && !m.body.to).pop()?.body;
  assert.ok(next?.ops.every(op => op.n > Math.max(...catchUp.flatMap(m => m.body.ops.map(o => o.n))))); Live.leave(true); project = clone(base); sent.length = 0;
  assert.equal((await Live.start("wss://relay.test", KEY)).salt, "S".repeat(22)); wire.onState("open", {peers: 1}); assert.equal(Live.session().host, ME);
  hello(MAL, "Guest", {vv: {[ME]: 500}, sharedRestore: "guest"}); assert.equal(sent.find(m => m.kind === "snapshot" && m.body.reset)?.body.to, MAL); sent.length = 0;
  hello(MAL, "Guest", {sharedRestore: "guest", joinRound: 2, base: "other"}); assert.ok(sent.some(m => m.kind === "snapshot" && m.body.reset && m.body.to === MAL));
  const [maj, min] = WaffleFormat2.FORMAT.split(".").map(Number), nextMinor = maj + "." + (min + 1), nextMajor = (maj + 1) + ".0";
  hello(HOST.replace("H", "N"), "Newer", {app: "9.9.9", format: nextMinor, protocol: 3});
  assert.ok(notes.some(n => /Newer uses a newer Waffle\. Objects only it understands are kept/.test(n)) && Live.peers().find(p => p.name === "Newer")?.app === "9.9.9" && Live.active());
  hello(HOST.replace("H", "F"), "Future", {format: nextMajor, protocol: 3});
  assert.ok(Live.active() && notes.some(n => /Future uses a newer Waffle that this one cannot work with/.test(n))); Live.leave(true);
  project = A.project("Mine", [def]); await Live.join("wss://relay.test", KEY, HOST); wire.onState("open", {peers: 1});
  wire.onState("incompatible", {protocol: 4, ours: 3}); assert.ok(Live.active()); hello(MAL, "Mallory", {format: "9.0", protocol: 3}); assert.ok(Live.active());
  hello(HOST, "Host", {sharedRestore: "host", format: nextMajor, protocol: 3});
  assert.ok(!Live.active() && notes.some(n => /Update to join: this session's host uses a newer Waffle/.test(n)) && project.name === "Mine");

  // 6. Set-aside discard UI, host invite, Join recognition, LAN address preference.
  project = clone(base); sent.length = 0; await Live.start("wss://relay.test", KEY); wire.onState("open", {peers: 1});
  const NEW = "p" + "N".repeat(22), newer = C.create({replica: NEW, snapshot: clone(Live.session().r.snapshot()), validate: null});
  say("ops", clone(H.collabChange(newer, q => q.documents[1].items.push({id: "odd", kind: "hologram"}))), NEW); assert.ok(Live.session().r.hiddenCount() === 1 && !item("odd"));
  await Live.dialog(); const discard = btn(document, "Discard them…"); assert.ok(discard && !discard.hidden && /1 object from a newer Waffle/.test(discard.parentElement.textContent));
  sent.length = 0; await discard.onclick(); assert.equal(sent.length, 0, "Cancel keeps them"); answer = true; await discard.onclick();
  assert.ok(sent.find(m => m.kind === "ops")?.body.ops.some(op => op.t === "rem" && op.o === "odd") && Live.session().r.hiddenCount() === 0); closeDialogs(); Live.leave(true);
  await Live.dialog({invite: "https://collab.example.org/host#atrium-host=1&r=x&t=y"}); btn(document, "Join session").click(); await until(() => prefs.get("collab.relay") === "wss://collab.example.org");
  assert.deepEqual([prefs.get("collab.relay"), JSON.parse(stored.get("atrium.collab.hostToken")).name, [...prefs.keys()].some(k => /host/i.test(k)), Live.active()],
    ["wss://collab.example.org", "Alice", false, false]);
  assert.ok(notes.some(n => /You can now host live sessions/.test(n)));
  for (const [text, kind] of [["", null], ["https://collab.example.org/join#atrium=1&r=wss%3A%2F%2Fcollab.example.org&k=ABCD", "invite"],
    ["Relay: wss://collab.example.org\nRoom key: ABCD-EFGH", "invite"], ["https://collab.example.org/host#atrium-host=1&r=x&t=y", "host"],
    ["  atrium-offer.z.AAAA\nBBBB ", "offer"], ["atrium-reply.z.AAAA", "reply"], ["192.168.1.20:48765", "address"],
    ["ws://10.0.0.5:8765", "address"], ["alice-mac.local", "address"], ["[fe80::1]:48765", "address"], ["hello there", null]])
    assert.equal(Live.recognise(text).kind, kind, text);
  await Live.dialog(); const joinField = document.querySelector("dialog[open] textarea"); joinField.value = "atrium-reply.z.AAAA"; joinField.dispatchEvent(new window.Event("input"));
  assert.match(document.querySelector("dialog[open] .ui-prop-help[aria-live]").textContent, /pairing reply/); btn(document, "Join session").click(); await until(() => document.querySelector("dialog[open] .ui-prop-error"));
  const refused = document.querySelector("dialog[open] .ui-prop-error");
  assert.ok(!Live.active() && /pairing reply/.test(refused.textContent) && refused.parentElement === joinField.closest(".ui-prop-row")); closeDialogs();
  const invites = [], origInv = WaffleCollabTransport.invitation; WaffleCollabTransport.invitation = o => (invites.push(o), origInv(o));
  for (const [lan, want] of [[{addresses: ["172.17.0.1", "fd12::7", "172.20.0.4", "10.1.2.3", "192.168.1.20"]}, "ws://192.168.1.20:48765"],
    [{addresses: ["172.17.0.1", "172.20.0.4", "10.1.2.3"]}, "ws://10.1.2.3:48765"], [{addresses: ["172.17.0.1", "172.20.0.4"]}, "ws://172.20.0.4:48765"],
    [{addresses: ["192.168.1.20", "10.1.2.3"], primary: "10.1.2.3"}, "ws://10.1.2.3:48765"], [{addresses: ["192.168.1.20"], primary: "172.17.0.1"}, "ws://192.168.1.20:48765"],
    [{addresses: ["fd12::7"]}, "ws://[fd12::7]:48765"], [{addresses: []}, "ws://127.0.0.1:48765"]]) {
    await Live.start("ws://127.0.0.1:48765", KEY, {salt: "S".repeat(22), lan: {port: 48765, name: "Board", code: "ABCD", ...lan}});
    assert.equal(invites.at(-1)?.relay, want); Live.leave(true);
  }
  WaffleCollabTransport.invitation = origInv;

  // 7. Undo journal, soft-lock reconciliation, drag-during-remote-edit, queue overflow, no-op replay, journaled tables.
  loadApp("undo-store"); const store = WaffleUndoStore, J = WaffleJournal, origDerive = host.derive, derives = [];
  host.derive = (fn, {touched} = {}) => { fn(); derives.push(touched); J.record(project, touched); };
  project = clone(base); project.documents[0].items.push({id: "joint", kind: "junction", x: 1, y: 2}); await Live.start("local", KEY); wire.onState("open", {peers: 1});
  const remote = C.create({replica: HOST, snapshot: clone(Live.session().r.snapshot())}); hello(HOST, "Editor");
  const [sheet, board] = project.documents, sheetItems = sheet.items, joint = sheet.items[0], via = item("v1");
  say("cursor", {doc: sheet.id, act: "moving a junction", lock: [joint.id]}, HOST); assert.deepEqual([Live.guardObjects([via.id]), Live.guardObjects([])], ["", ""]);
  for (const ids of [[via.id, joint.id], null]) { const why = Live.guardObjects(ids); assert.match(why, /Editor.*moving a junction/); assert.equal(notes.at(-1), why); }
  const noteCount = notes.length; assert.deepEqual([Live.objectsBlocked([joint.id]), Live.objectsBlocked([via.id]), notes.length], [true, false, noteCount]);
  let dragging = null, planned = 0, guards = 0; host.drag = () => dragging; const beginMove = () => { dragging = {kind: "move", before: store.mark(project)}; };
  const finishMove = cancel => {
    const touched = {doc: board, items: [via]}; if (cancel) store.rollback(dragging.before, touched); else { J.record(project, touched); emit("change"); }
    dragging = null; emit("move-end");
  };
  host.setTool = () => { if (dragging) finishMove(true); }; const r = Live.session().r, orig = r.commit;
  r.commit = (p, opts) => { planned++; assert.ok(Array.isArray(opts.updates)); const rec = opts.reconcile; return orig(p, {...opts, reconcile: ops => (guards++, rec(ops))}); };
  sent.length = 0; via.x++; J.record(project, {doc: board, items: [via]}); emit("change"); Live.flush(); assert.deepEqual([planned, guards], [1, 1]);
  const valid = sent.filter(m => m.kind === "ops"); assert.equal(valid.length, 1); remote.receive(clone(valid[0].body)); assert.deepEqual(remote.raw(), r.raw());
  const prevVV = r.vv(); J.record(project, {doc: board, items: [via]}); emit("change"); Live.flush(); assert.deepEqual([planned, r.vv()], [1, prevVV]);
  joint.x += 9; via.y++; J.record(project, [{doc: sheet, items: [joint]}, {doc: board, items: [via]}]); emit("change");
  const origX = via.x; beginMove(); via.x += 12; sent.length = 0; Live.flush(); assert.deepEqual([sent.filter(m => m.kind === "ops").length, via.x], [0, origX + 12]); finishMove(true);
  assert.deepEqual([via.x, joint.x, sheet.items, derives.at(-1).map(x => x.items.map(i => i.id))], [origX, 1, sheetItems, [["joint"]]]);
  const unlocked = sent.find(m => m.kind === "ops"); assert.deepEqual(unlocked.body.ops.map(op => [op.o, op.k]), [["v1", "y"]]);
  remote.receive(clone(unlocked.body)); assert.deepEqual(remote.raw(), r.raw()); r.commit = orig;
  for (const cancel of [true, false]) {
    const x = via.x, y = joint.y; beginMove(); via.x += 2; sent.length = 0;
    for (let n = 1; n <= 2; n++) say("ops", clone(H.collabChange(remote, d => { d.documents[0].items.find(i => i.id === joint.id).y = y + n; })), HOST);
    assert.deepEqual([joint.y, via.x], [y, x + 2]); Live.flush(); assert.equal(sent.filter(m => m.kind === "ops").length, 0);
    finishMove(cancel); assert.deepEqual([joint.y, via.x], [y + 2, x + (cancel ? 0 : 2)]); const batches = sent.filter(m => m.kind === "ops"); assert.equal(batches.length, cancel ? 0 : 1);
    if (!cancel) { assert.deepEqual(batches[0].body.ops.map(op => [op.o, op.k, op.v]), [[via.id, "x", via.x]]); remote.receive(clone(batches[0].body)); }
    assert.deepEqual(remote.raw(), r.raw());
  }
  const limits = WaffleCollabTransport.constants, limit = limits.MAX_BODY, y0 = joint.y, x0 = via.x;
  const incoming = [1, 2].map(n => clone(H.collabChange(remote, d => { d.documents[0].items.find(i => i.id === joint.id).y = y0 + n; })));
  try {
    limits.MAX_BODY = Math.max(...incoming.map(b => JSON.stringify(b).length)); beginMove(); via.x += 3; sent.length = 0; say("ops", incoming[0], HOST); assert.equal(joint.y, y0);
    say("ops", incoming[1], HOST); assert.deepEqual([dragging, via.x, joint.y, sent.filter(m => m.kind === "ops").length, remote.raw()], [null, x0, y0 + 2, 0, r.raw()]);
  } finally { limits.MAX_BODY = limit; }
  const beforeReplay = derives.length, version = clone(remote.vv());
  const same = {from: HOST, ops: [{t: "set", o: "joint", k: "x", v: 1}, {t: "set", o: sheet.id, k: "name", v: sheet.name},
    {t: "set", o: def.id, k: "name", v: def.name}, {t: "meta", k: "name", v: project.name}]
    .map((op, i) => ({...op, ts: {c: r.stats().clock + i + 1, r: HOST}, n: (version[HOST] || 0) + i + 1}))};
  say("ops", same, HOST); say("ops", same, HOST); assert.deepEqual([derives.length, r.vv()[HOST]], [beforeReplay, same.ops.at(-1).n]);
  via.x++; J.record(project, {doc: board, items: [via]}); emit("change"); sent.length = 0; project = A.project("Other"); emit("replace");
  assert.deepEqual([Live.active(), sent.filter(m => m.kind === "ops").flatMap(m => m.body.ops.map(op => op.o))], [false, ["v1"]]); Live.flush(); store.reset();
  const validators = {WaffleWidgetCatalogue: "widget-catalogue", WaffleTableData: "table-data", WaffleNotebook: "notebook"};
  globalThis.WaffleLazy = {async need(names) { for (const n of names) if (validators[n]) loadApp(validators[n]); }, forContent: async () => {}, forProject: async () => {}};
  loadApp("source-file", "widget-fallback"); project = clone(base); await Live.start("local", KEY); wire.onState("open", {peers: 1});
  const tables = WaffleTableData, hostTable = Live.session().r, peerTable = C.create({replica: HOST, snapshot: clone(hostTable.snapshot())}); hello(HOST, "Editor");
  const tableSheet = project.documents[0], ids = ["table-row", "table-column"];
  say("ops", clone(H.collabChange(peerTable, p => p.documents[0].items.push({id: "full-table", kind: "textframe", x: 0, y: 0, w: 40, h: 25, text: "Input",
    widget: {type: "table", state: tables.create(1, 1, () => ids.shift()), fallback: {type: "text", text: "Input"}}}))), HOST);
  sent.length = 0; const tableItem = item("full-table"), history = [], future = []; assert.ok(tableItem);
  const sendToPeer = () => { for (const b of sent.filter(m => m.kind === "ops")) peerTable.receive(clone(b.body)); assert.deepEqual(hostTable.raw(), peerTable.raw()); sent.length = 0; };
  const tableChange = fn => {
    const bf = store.mark(project); fn(tableItem); store.checkpoint(history, future, bf, "Edit table");
    J.record(project, {doc: tableSheet, items: [tableItem]}); emit("change"); Live.flush();
  };
  const editCell = text => tableChange(i => { i.widget.state = tables.change(i.widget.state, "table-row", "table-column", {content: {kind: "literal", text}}); });
  const readCell = () => tables.get(tableItem.widget.state, "table-row", "table-column")?.content.text; tableChange(i => { i.text = "Measurement"; }); sendToPeer();
  editCell("Measured"); sendToPeer(); assert.equal(readCell(), "Measured"); Live.undo(false); sendToPeer(); assert.equal(readCell(), undefined);
  Live.undo(true); sendToPeer(); assert.equal(readCell(), "Measured"); say("cursor", {doc: tableSheet.id, act: "editing the table", lock: [tableItem.id]}, HOST);
  editCell("Blocked"); assert.ok(readCell() === "Measured" && !sent.some(m => m.kind === "ops")); Live.leave(true); store.reset(); host.derive = origDerive;
  console.log("collab-session: ok");
}, {exit: true});
