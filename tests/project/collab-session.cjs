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
loadApp("kernel-host", "model", "project-session", "format-2-codec", "collab-crdt"); const A = Waffle, C = WaffleCollabCRDT, def = resistorDef(), base = A.project("Shared", [def]);
base.documents[1].id = "doc-pcb"; base.documents[1].items.push({id: "v1", kind: "via", x: 3, y: 3, diameter: .6}); A.validate(base); let project = A.project("Mine", [def]), wire = null;
const notes = [], listeners = new Map(), sent = [], prefs = new Map([["collab.realtime", true]]), stored = new Map();
let currentCam = {cx: 0, cy: 0, scale: 1, flipped: false, rotation: 0}, sealHistoryCalls = 0, lastSealOpts = undefined, currentDocId = null;
const cameraRestores = [];
const emit = (type, arg) => { for (const f of listeners.get(type) || []) f(arg); };
const host = {
  project: () => project, revision: () => 1, isDirty: () => false, drag: () => null, tool: () => "select", selection: () => [], defs: () => new Map(),
  docById: id => project.documents.find(d => d.id === id), currentId: () => currentDocId ?? project.documents[0].id, selectDocument(id) { currentDocId = id; }, panes: () => [],
  view: () => ({camera: () => ({...currentCam}), restoreCamera(c) { currentCam = {...currentCam, ...c}; cameraRestores.push({...currentCam}); }, worldToScreen: p => p, screenToWorld: p => p}), canvas: () => null, pointer: () => null,
  derive(fn) { fn(); }, markUnsaved() {}, sealHistory(o) { sealHistoryCalls++; lastSealOpts = o; }, info: t => notes.push(String(t)), undoSteps: () => ({history: [], future: []}), redraw() {},
  async replaceProject(p, o) { if (o.current && !o.current()) return false; project = p; currentDocId = null; return true; },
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
const PQ_SUITE = "v6-mlkem768-mldsa65", LEGACY_SUITE = "v5-aes256-ecdsa", UPGRADE_MESSAGE = "Update Waffle to join this session.";
globalThis.WaffleCollabTransport = {
  constants: {MAX_BODY: 8 * 1024 * 1024, CHUNK: 256 * 1024, PROTOCOL: 3, PQ_SUITE, LEGACY_SUITE, PQ_PROTOCOL: 6, UPGRADE_MESSAGE},
  newRoomKey: () => KEY, newSalt: () => "S".repeat(22), invitation: () => ({link: "", text: ""}),
  resolveSuite({suite, protocol} = {}, fallback = LEGACY_SUITE) {
    if (protocol != null) {
      if (protocol > 6) throw Error(UPGRADE_MESSAGE);
      if (protocol >= 1 && protocol <= 4) throw Error("Unsupported older collaboration protocol " + protocol + ".");
      if (protocol === 6) return PQ_SUITE;
      if (protocol === 5) return LEGACY_SUITE;
    }
    return suite || fallback;
  },
  parseInvitation(text) {
    const s = String(text || "").trim(), hash = s.indexOf("#");
    if (hash < 0 || !/(^|&)k=/.test(s.slice(hash + 1))) return null;
    const p = new URLSearchParams(s.slice(hash + 1));
    const relay = p.get("r") || "", roomKey = p.get("k") || "", host = p.get("h") || null, salt = p.get("s") || null, ver = p.get("v") || "";
    const out = {relay: relay || "local", roomKey, host, salt};
    if (ver) {
      if (!/^[1-9]\d?$/.test(ver)) return null;
      out.protocol = +ver;
      if (out.protocol === 6) out.suite = PQ_SUITE;
    }
    return out;
  },
  parseHostInvitation: t => /#atrium-host=1&/.test(t) ? {relay: "wss://collab.example.org", token: "T".repeat(24), name: "Alice"} : null,
  async connect(o) { wire = o; return {peer: ME, room: "r", state: "open", rtc: true, send: (k, b, opts) => (sent.push({kind: k, body: b, opts}), Promise.resolve()), paths: () => new Map(), close() {}}; }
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

  // ---- Track A regressions: derived pour skip, historyTouches undo enforcement, post-session Undo seal,
  // Follow auto-cancel, First Save survival, and WaffleKernelHost "collab" service ----
  {
    const collabSvc = globalThis.WaffleKernelHost?.get?.("collab");
    assert.ok(collabSvc && collabSvc.syncPoursExcluded === true, "WaffleKernelHost collab service registered");
    project = clone(base); currentDocId = project.documents[1].id;
    currentCam = {cx: 0, cy: 0, scale: 1, flipped: false, rotation: 0};
    cameraRestores.length = 0; sent.length = 0;
    await Live.start("local", KEY);
    wire.onState("open", {peers: 1});
    const peerR = C.create({replica: HOST, snapshot: clone(Live.session().r.snapshot())});
    say("hello", {name: "Peer", has: true, vv: {}, personalUndo: 2, joinRound: 1}, HOST);
    const pcb = project.documents[1];

    // 1. Derived pour updates (source: "pours") short-circuit in onLocal(): zero timers armed synchronously,
    // zero r.commit() calls even after Live.flush(), zero ops — even when an unrecorded mutation sits on the project.
    sent.length = 0;
    const pourSession = Live.session(), origPourCommit = pourSession.r.commit, origSetTimeout = globalThis.setTimeout;
    let pourCommitCalls = 0, timersArmed = 0;
    pourSession.r.commit = function (...a) { pourCommitCalls++; return origPourCommit.apply(this, a); };
    globalThis.setTimeout = function (fn, ms, ...a) { timersArmed++; return origSetTimeout.call(globalThis, fn, ms, ...a); };
    try {
      const origBoardName = pcb.name;
      pcb.sourcePourSignature = "0123456789abcdef";
      pcb.pcbDrawing = {annotations: {}, pours: [{id: "live-1", polygon: "p", layer: "Top", net: "GND"}], pourSignatures: {p: "0123456789abcdef"}};
      pcb.name = "Unrecorded Non-Pour Side Mutation";
      J.record(project);
      timersArmed = 0;
      for (const f of listeners.get("change") || []) f({source: "pours"});
      assert.equal(timersArmed, 0, "change({source: 'pours'}) must not arm any commit timer synchronously");
      Live.flush();
      assert.equal(pourCommitCalls, 0, "change({source: 'pours'}) must not run r.commit() even on Live.flush()");
      assert.equal(sent.filter(m => m.kind === "ops").length, 0, "derived pour change emits zero CRDT ops");
      assert.equal(Live.historyAvailability().undo, false, "pour refill leaves undo availability unchanged");
      // Contrast: a real authored change event arms a timer synchronously and runs r.commit() on flush.
      pcb.name = "Real Authored Change";
      J.record(project);
      timersArmed = 0;
      for (const f of listeners.get("change") || []) f({});
      assert.ok(timersArmed >= 1, "authored change arms a commit timer synchronously");
      Live.flush();
      assert.equal(pourCommitCalls, 1, "authored change invokes r.commit()");
      assert.equal(sent.filter(m => m.kind === "ops").length, 1, "authored change publishes ops");
      // Restore name cleanly before subsequent assertions.
      pcb.name = origBoardName;
      J.record(project);
      for (const f of listeners.get("change") || []) f({});
      Live.flush();
      sent.length = 0;
    } finally {
      pourSession.r.commit = origPourCommit;
      globalThis.setTimeout = origSetTimeout;
    }

    // 2. historyTouches personal undo enforcement (soft-lock & hard-lock refusal without popping undoStack).
    const v1 = item("v1");
    edit(() => { v1.x = 55; J.record(project, {doc: pcb, items: [v1]}); });
    assert.ok(Live.session().r.canUndo());
    sent.length = 0;
    say("cursor", {doc: pcb.id, act: "dragging via", lock: ["v1"]}, HOST);
    // Silent guardObjects via kernel service does not emit toast/info; non-silent does.
    const beforeNotes = notes.length;
    assert.match(collabSvc.guardObjects(["v1"], {silent: true}), /Peer.*dragging via/);
    assert.equal(notes.length, beforeNotes, "silent guardObjects emits no user notice");
    assert.equal(Live.undo(false), true);
    assert.equal(sent.filter(m => m.kind === "ops").length, 0, "personal undo refused while peer soft-locks the target");
    assert.equal(item("v1").x, 55, "refused undo leaves item unchanged");
    assert.ok(Live.session().r.canUndo(), "refused undo keeps undoStack intact");
    // Release soft lock, then peer hard-locks v1 (locked: true) via CRDT ops.
    say("cursor", {doc: pcb.id, act: "", lock: []}, HOST);
    const lockDesign = clone(peerR.project());
    lockDesign.documents[1].items.find(i => i.id === "v1").locked = true;
    say("ops", clone(peerR.commit(lockDesign)), HOST);
    assert.equal(item("v1").locked, true);
    assert.equal(Live.undo(false), true);
    assert.equal(sent.filter(m => m.kind === "ops").length, 0, "personal undo refused while item is hard-locked");
    assert.ok(Live.session().r.canUndo(), "hard-locked undo refusal keeps undoStack intact");
    const unlockDesign = clone(peerR.project());
    unlockDesign.documents[1].items.find(i => i.id === "v1").locked = false;
    say("ops", clone(peerR.commit(unlockDesign)), HOST);
    assert.equal(Live.undo(false), true);
    assert.ok(sent.some(m => m.kind === "ops"), "once unlocked, personal undo publishes");
    assert.equal(item("v1").x, 3, "personal undo restores prior x");

    // 3. Follow mode applies rotated camera without cancelling itself, then auto-cancels on local pan/zoom or doc switch.
    say("cursor", {doc: pcb.id, cam: {cx: 15, cy: 25, scale: 2, flipped: false, rotation: 0.75}}, HOST);
    Live.follow(HOST);
    assert.equal(Live.session().followed, HOST, "Follow activates");
    assert.equal(cameraRestores.at(-1).rotation, 0.75, "Follow applies peer camera rotation");
    // Firing frame with unchanged camera keeps Follow active.
    for (const f of listeners.get("frame") || []) f();
    assert.equal(Live.session().followed, HOST, "unchanged camera keeps Follow active");
    // Local pan cancels Follow.
    currentCam.cx = 99;
    for (const f of listeners.get("frame") || []) f();
    assert.equal(Live.session().followed, null, "local pan/zoom auto-cancels Follow");
    // Re-enable Follow, then local document switch cancels Follow.
    Live.follow(HOST);
    assert.equal(Live.session().followed, HOST);
    for (const f of listeners.get("document") || []) f();
    assert.equal(Live.session().followed, null, "local document switch auto-cancels Follow");

    // 4. First Save / Save As (replace with {sameProject: true, reason: "save"}) flushes pending debounced edits
    // BEFORE rebinding editProject and advancing editCursor.
    sent.length = 0;
    const v1Pending = item("v1");
    v1Pending.y = 77;
    J.record(project, {doc: pcb, items: [v1Pending]});
    for (const f of listeners.get("change") || []) f({}); // arms 16ms commitTimer without flushing
    const savedCopy = clone(project);
    project = savedCopy;
    for (const f of listeners.get("replace") || []) f({sameProject: true, reason: "save"});
    assert.ok(Live.active() && Live.session().editProject === savedCopy, "First Save keeps live session alive and rebinds editProject");
    assert.ok(sent.some(m => m.kind === "ops" && m.body.ops.some(op => op.o === "v1" && op.k === "y" && op.v === 77)),
      "First Save flushes pending debounced edits before rebinding editProject and advancing editCursor");

    // 5. Mid-drag soft-lock claim detected via WaffleJournal.changedIds + collab.lockedIds() in WaffleCommit.finish():
    // Drag starts when NO peer holds any soft-lock; peer claims soft-lock on an undeclared item mid-drag; finish() rolls back ALL mutations atomically.
    loadApp("commit");
    const dragBoard = project.documents[1];
    const tMid = {id: "t-mid", kind: "track", layer: "Top", width: 0.25, points: [[0, 0], [3, 3]]};
    dragBoard.items.push(tMid);
    store.reset(); J.sync(project);
    const dragWork = WaffleCommit.begin({
      project: () => project,
      journal: () => J,
      mark: () => store.mark(project, {current: dragBoard.id}),
      lockedChanges: (s, hint) => J.lockedChanges(hint),
      changedIds: s => {
        if (!collabSvc.objectsBlocked(null)) return [];
        return J.changedIds(s.pos, collabSvc.lockedIds());
      },
      putBack: (s, way) => { project = store[way](s); },
      held: ids => collabSvc.guardObjects(ids, {silent: true}),
      closed: () => ""
    }, {doc: dragBoard, documents: [dragBoard.id], items: ["v1"], gesture: true});
    assert.ok(!dragWork.refused, "gesture begins cleanly before peer soft-locks anything");
    const v1BeforeDrag = item("v1").x, tMidBeforeDrag = item("t-mid").width;
    item("v1").x = 123;
    item("t-mid").width = 0.88; // undeclared connected track mutated mid-drag
    // Remote peer claims soft-lock on t-mid MID-DRAG (after begin, before finish).
    say("cursor", {doc: dragBoard.id, act: "routing track", lock: ["t-mid"]}, HOST);
    assert.deepEqual(collabSvc.lockedIds(), ["t-mid"], "lockedIds exposes active peer soft-lock");
    const dragDone = WaffleCommit.finish(dragWork, {touched: [item("v1")]});
    assert.equal(dragDone.refused?.code, "held", "mid-drag soft-lock claim on undeclared item is caught atomically at finish()");
    assert.equal(item("v1").x, v1BeforeDrag, "dragged part rolled back atomically");
    assert.equal(item("t-mid").width, tMidBeforeDrag, "mid-drag soft-locked connected track rolled back atomically");
    say("cursor", {doc: dragBoard.id, act: "", lock: []}, HOST);

    // 6. Post-session Undo seal: leaving after applying remote peer edits seals local undo history,
    //    and personal undo with follower mutations omits {synced: true} on sealHistory().
    const peerDesign = clone(peerR.project());
    peerDesign.name = "Peer Remote Edit";
    lastSealOpts = "unset";
    say("ops", clone(peerR.commit(peerDesign)), HOST);
    assert.equal(project.name, "Peer Remote Edit");
    assert.deepEqual(lastSealOpts, {synced: true}, "clean remote peer patch seals with {synced: true}");

    const prevBoardEdit = globalThis.WaffleBoardEdit;
    try {
      edit(p => { p.documents[1].items.find(i => i.id === "v1").x = 88; });
      globalThis.WaffleBoardEdit = {settle: () => ({teardrops: ["td-1"], followed: [], meanders: []})};
      lastSealOpts = "unset";
      assert.equal(Live.undo(false), true, "personal undo runs cleanly with follower teardrops");
      assert.equal(lastSealOpts, undefined, "personal undo with settled.full omits {synced: true} so compareAll runs");

      // M1: WaffleBoardEdit.settle() returns meanders as {gone: [], dropped: []} (non-iterable object),
      // never an Array — personal undo must NOT throw TypeError and must commit cleanly.
      const beforeM1 = item("v1").x;
      sent.length = 0;
      edit(p => { const v = p.documents[1].items.find(i => i.id === "v1"); v.x = 91; J.record(p, {doc: p.documents[1], items: [v]}); });
      sent.length = 0;
      globalThis.WaffleBoardEdit = {settle: () => ({teardrops: [], followed: [], meanders: {gone: [], dropped: []}})};
      assert.equal(Live.undo(false), true, "M1: personal undo with meanders: {gone: [], dropped: []} does not throw");
      assert.ok(sent.some(m => m.kind === "ops"), "M1: personal undo publishes ops cleanly");
      assert.equal(item("v1").x, beforeM1, "M1: personal undo restores via position cleanly");

      edit(p => { const v = p.documents[1].items.find(i => i.id === "v1"); v.x = 95; J.record(p, {doc: p.documents[1], items: [v]}); });
      sent.length = 0;
      globalThis.WaffleBoardEdit = {settle: () => ({teardrops: [], followed: [], meanders: {gone: ["m1"], dropped: ["m2"]}})};
      lastSealOpts = "unset";
      assert.equal(Live.undo(false), true, "M1: personal undo with populated meanders object does not throw");
      assert.ok(sent.some(m => m.kind === "ops"), "M1: personal undo with populated meanders publishes ops cleanly");
      assert.equal(item("v1").x, beforeM1, "M1: personal undo with populated meanders restores via position cleanly");
    } finally { globalThis.WaffleBoardEdit = prevBoardEdit; }

    const sealsBefore = sealHistoryCalls;
    Live.leave();
    assert.equal(sealHistoryCalls, sealsBefore + 1, "leaving after remote edits seals local undo history");
    assert.equal(Live.active(), false);

    // 7. Kernel collabService exposes leave(), lockingActive, liveActive, onSessionChange(), and forwards opts in guardDocument().
    let sessionEvents = 0;
    const offSession = collabSvc.onSessionChange(() => { sessionEvents++; });
    assert.equal(typeof collabSvc.leave, "function", "collabService exposes leave()");
    assert.equal(typeof collabSvc.lockingActive, "function", "collabService exposes lockingActive()");
    assert.equal(typeof collabSvc.liveActive, "function", "collabService exposes liveActive()");
    project = clone(base);
    await Live.start("local", KEY);
    wire.onState("open", {peers: 0});
    assert.equal(collabSvc.liveActive(), true);
    assert.equal(sessionEvents, 1, "onSessionChange fires on start");
    const sealsSolo = sealHistoryCalls;
    collabSvc.leave(true);
    assert.equal(Live.active(), false, "WaffleKernelHost.get('collab').leave(true) terminates active live session");
    assert.equal(collabSvc.liveActive(), false);
    assert.equal(sessionEvents, 2, "onSessionChange fires on leave");
    assert.equal(sealHistoryCalls, sealsSolo, "leaving without remote edits does not call sealHistory");
    offSession();
    // Unsubscribed listener no longer fires.
    await Live.start("local", KEY);
    collabSvc.leave(true);
    assert.equal(sessionEvents, 2, "unsubscribed onSessionChange listener does not fire");
    // Forward {silent} opts through collabService.guardDocument().
    let seenLockOpts = null;
    const prevLockGlobal = globalThis.WaffleCollabLock;
    globalThis.WaffleCollabLock = {active: () => true, guard: (id, opts) => { seenLockOpts = opts; return "Locked"; }, manager: () => ({blocked: () => true})};
    try {
      assert.equal(collabSvc.guardDocument("d1", {silent: true}), "Locked");
      assert.deepEqual(seenLockOpts, {silent: true}, "collabService.guardDocument forwards {silent} opts");
      assert.equal(collabSvc.lockingActive(), true);
    } finally { globalThis.WaffleCollabLock = prevLockGlobal; }
    currentDocId = null;
  }

  // ---- group-library-sync early messages (buffered during T.connect and before drain(), dropped on cancel/close) ----
  {
    loadApp("group-library-sync");
    const Sync = globalThis.WaffleGroupSync, origConnect = globalThis.WaffleCollabTransport.connect;
    const info = {id: "grp-early-1", name: "Early Group"};
    try {
      // 1. Messages arriving during T.connect() and before drain() are buffered in order, filtered by `to`, and delivered once on drain().
      let finishConnect, capturedOpts, closedCount = 0;
      globalThis.WaffleCollabTransport.connect = o => {
        capturedOpts = o;
        return new Promise(resolve => {
          finishConnect = () => resolve({peer: ME, room: "g", state: "open", send() { return Promise.resolve(); }, close() { closedCount++; }});
        });
      };
      const got = [];
      const opening = Sync.room(info, {relay: "local", roomKey: "ABCD-EFGH", salt: "S".repeat(22), host: HOST}, {
        receive: (body, from) => got.push([body, from]), opened() {}, left() {}, offline() {}
      });
      // Fire early messages while connect() is still unresolved.
      capturedOpts.onMessage("group-library", {op: "find", seq: 1}, HOST);
      capturedOpts.onMessage("group-library", {to: MAL, op: "skip", seq: 99}, HOST);
      capturedOpts.onMessage("group-library", {to: ME, op: "find", seq: 2}, HOST);
      capturedOpts.onMessage("ops", {ignored: true}, HOST);
      assert.deepEqual(got, [], "early messages do not deliver before T.connect resolves");
      finishConnect();
      const handle = await opening;
      assert.ok(handle && typeof handle.drain === "function");
      assert.deepEqual(got, [], "early messages stay buffered until drain() so caller can attach the handle first");
      // Another message arriving before drain() queues behind the earlier ones.
      capturedOpts.onMessage("group-library", {op: "find", seq: 3}, HOST);
      assert.deepEqual(got, [], "pre-drain messages preserve queue until drain()");
      handle.drain();
      assert.deepEqual(got, [[{op: "find", seq: 1}, HOST], [{to: ME, op: "find", seq: 2}, HOST], [{op: "find", seq: 3}, HOST]],
        "drain() delivers all queued early messages in order, filtering out other recipients");
      handle.drain();
      assert.equal(got.length, 3, "second drain() is idempotent");
      capturedOpts.onMessage("group-library", {op: "find", seq: 4}, HOST);
      assert.equal(got.length, 4, "post-drain messages deliver immediately");
      handle.close();
      assert.equal(closedCount, 1);

      // 2. Closing the handle before drain() / timer drops all buffered early messages.
      const dropped = [];
      const opening2 = Sync.room(info, {relay: "local", roomKey: "ABCD-EFGH", salt: "S".repeat(22), host: HOST}, {
        receive: (body, from) => dropped.push([body, from]), opened() {}, left() {}, offline() {}
      });
      capturedOpts.onMessage("group-library", {op: "find", seq: 10}, HOST);
      finishConnect();
      const handle2 = await opening2;
      handle2.close();
      await tick();
      handle2.drain();
      assert.deepEqual(dropped, [], "close() before drain() clears buffered early messages and cancels drain timer");

      // 3. Cancellation during T.connect() closes the transport, returns null, and delivers nothing.
      let isCancelled = false;
      const dropped3 = [];
      const opening3 = Sync.room(info, {relay: "local", roomKey: "ABCD-EFGH", salt: "S".repeat(22), host: HOST}, {
        receive: (body, from) => dropped3.push([body, from]), opened() {}, left() {}, offline() {}
      }, {cancelled: () => isCancelled});
      capturedOpts.onMessage("group-library", {op: "find", seq: 20}, HOST);
      isCancelled = true;
      finishConnect();
      assert.equal(await opening3, null, "cancelled room() returns null");
      await tick();
      assert.deepEqual(dropped3, [], "cancelled room() delivers zero early messages");
      assert.equal(closedCount, 3, "cancelled room() closes the transport");
    } finally {
      globalThis.WaffleCollabTransport.connect = origConnect;
    }
  }

  // ---- snapCache / catch-up stateKey & dirty Don't-save join with background pour ----
  {
    // 1. snapCache invalidates on concurrent remote op whose ts.c <= host clock (clock unchanged, applied increments).
    const origConnect = globalThis.WaffleCollabTransport.connect;
    globalThis.WaffleCollabTransport.connect = async o => ({...(await origConnect(o)), room: "r-snapcache"});
    try {
      project = clone(base); sent.length = 0;
      await Live.start("local", KEY); wire.onState("open", {peers: 2});
      const initialSnap = clone(Live.session().r.snapshot());
      const PEER_A = "p" + "A".repeat(22), JOINER_1 = "p" + "1".repeat(22), JOINER_2 = "p" + "2".repeat(22);
      const peerA = C.create({replica: PEER_A, snapshot: initialSnap});
      for (let i = 1; i <= 5; i++) edit(p => { const v = p.documents[1].items.find(x => x.id === "v1"); v.x = 10 + i; J.record(p, {doc: p.documents[1], items: [v]}); });
      assert.equal(Live.session().r.stats().clock, 5, "host clock reaches 5");

      // Joiner 1 populates snapCache at clock = 5.
      sent.length = 0;
      say("hello", {name: "Joiner 1", has: false, vv: {}, personalUndo: 2, joinRound: 1}, JOINER_1);
      say("want", {to: ME, joinRound: 1}, JOINER_1);
      const snap1 = sent.find(m => m.kind === "snapshot" && m.body.to === JOINER_1)?.body.snap;
      assert.ok(snap1, "host sends initial snapshot to Joiner 1");

      // Concurrent peer op with ts.c = 1 leaves host clock at 5 while incrementing applied.
      const beforeApplied = Live.session().r.stats().applied;
      const concurrentBatch = H.collabChange(peerA, p => { p.documents[0].items.push({id: "concurrent-j", kind: "junction", x: 7, y: 8}); });
      assert.equal(Math.min(...concurrentBatch.ops.map(op => op.ts.c)), 1, "concurrent peer op starts at ts.c = 1");
      assert.ok(concurrentBatch.ops.every(op => op.ts.c <= 5), "concurrent peer op has ts.c <= 5");
      say("ops", clone(concurrentBatch), PEER_A);
      assert.equal(Live.session().r.stats().clock, 5, "host clock remains 5 after concurrent op with ts.c <= 5");
      assert.ok(Live.session().r.stats().applied > beforeApplied, "applied count increments");

      // Joiner 2 must receive an updated snapshot containing concurrent-j (not the stale cached snapshot).
      sent.length = 0;
      say("hello", {name: "Joiner 2", has: false, vv: {}, personalUndo: 2, joinRound: 1}, JOINER_2);
      say("want", {to: ME, joinRound: 1}, JOINER_2);
      const snap2 = sent.find(m => m.kind === "snapshot" && m.body.to === JOINER_2)?.body.snap;
      assert.ok(snap2, "host sends updated snapshot to Joiner 2");
      const joiner2R = C.create({replica: JOINER_2, snapshot: clone(snap2)});
      assert.ok(joiner2R.project().documents[0].items.some(i => i.id === "concurrent-j"),
        "new joiner receives updated snapshot containing concurrent op despite unchanged clock");
      Live.leave(true);
    } finally {
      globalThis.WaffleCollabTransport.connect = origConnect;
    }

    // 2. Dirty "Don't save" join compares authoredRevision(), so a background pour incrementing
    //    host.revision() during async join does not abort adopt().
    const origDirty = host.isDirty, origRev = host.revision, origAuthored = host.authoredRevision;
    let rawRev = 10, authRev = 3;
    host.isDirty = () => true;
    host.revision = () => rawRev;
    host.authoredRevision = () => authRev;
    project = A.project("Dirty Mine", [def]); sent.length = 0;
    try {
      const joinDlg = Live.dialog(), joining = btn(joinDlg, "Join with this key").onclick();
      await tick();
      const discardBtn = btn(document, "Don’t save");
      assert.ok(discardBtn, "Don't save button shown for dirty project");
      discardBtn.click();
      await joining;
      assert.ok(Live.session(), "live session started after Don't save");
      wire.onState("open", {peers: 1});
      const freshHost = C.create({replica: HOST, project: clone(base)});
      // Background copper pour bumps raw revision while authoredRevision stays unchanged.
      rawRev = 11;
      hello(HOST, "Host", {vv: freshHost.vv(), sharedRestore: "host"});
      say("snapshot", {to: ME, joinRound: Live.session().joinRound, snap: clone(freshHost.snapshot())}, HOST);
      assert.ok(await until(() => Live.session()?.r), "adopt() succeeds when only raw host.revision() changed (background pour)");
      assert.equal(project.name, "Shared");
    } finally {
      Live.leave(true); closeDialogs();
      host.isDirty = origDirty; host.revision = origRev;
      if (origAuthored === undefined) delete host.authoredRevision; else host.authoredRevision = origAuthored;
    }
  }

  // RB08: outbound WaffleHost.lanSocket receives outboundFilters (not listenerFilters),
  // lanStart refuses nonCidrAllow policies, and accessPolicyDialog surfaces the warning.
  {
    const lanSocketOpts = [], lanStartCalls = [];
    const origKeys = globalThis.WaffleCollabTransport.keys;
    globalThis.WaffleCollabTransport.keys = async () => ({room: "r", auth: "a"});
    globalThis.WaffleHost = {
      lanAvailable: true,
      async lanSocket(opts) {
        lanSocketOpts.push(opts);
        return class { constructor() {} close() {} };
      },
      async lanStart(...args) {
        lanStartCalls.push(args);
        return {port: 48765, addresses: ["192.168.1.10"], advertised: true, name: "Test"};
      },
      async lanStop() { return {stopped: true}; }
    };
    try {
      // Mixed CIDR + wildcard allowlist with CIDR blocklist: outbound lanSocket gets empty allowCidrs + actual blockCidrs.
      prefs.set("collab.accessPolicy", {version: 1, includeTailscale: true, allowlist: ["192.168.1.0/24", "*.ts.net"], blocklist: ["10.0.0.0/8"]});
      await Live.join("ws://box.ts.net:48765", "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456", {host: HOST, salt: "S".repeat(22)});
      assert.deepEqual(lanSocketOpts.at(-1), {includeTailscale: true, allowCidrs: [], blockCidrs: ["10.0.0.0/8"]},
        "outbound lanSocket passes outboundFilters for mixed CIDR+hostname allowlist");
      Live.leave(true);

      // Hostname-only allowlist (*.ts.net): outbound lanSocket must NOT receive synthetic blockCidrs: ["0.0.0.0/0", "::/0"].
      prefs.set("collab.accessPolicy", {version: 1, includeTailscale: true, allowlist: ["*.ts.net"], blocklist: []});
      await Live.join("ws://box.ts.net:48765", "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456", {host: HOST, salt: "S".repeat(22)});
      assert.deepEqual(lanSocketOpts.at(-1), {includeTailscale: true, allowCidrs: [], blockCidrs: []},
        "outbound lanSocket passes outboundFilters for hostname-only allowlist");
      Live.leave(true);

      // lanStart refuses nonCidrAllow policy before starting a LAN listener.
      prefs.set("collab.lanExplained", true);
      const dlg = Live.dialog();
      const vis = dlg.querySelector("#collab-visible");
      assert.ok(vis, "Visible on this network checkbox present");
      vis.checked = true;
      const startBtn = [...dlg.querySelectorAll("button")].find(b => b.textContent === "Start session");
      assert.ok(startBtn);
      startBtn.click();
      await tick();
      assert.equal(lanStartCalls.length, 0, "lanStart is not called when allowlist has nonCidrAllow");
      assert.ok(dlg.open, "dialog remains open with nonCidrAllow error");
      assert.match(dlg.textContent, /cannot be enforced by IP-based LAN listeners/, "dialog surfaces nonCidrAllow reason");
      dlg.close();

      // openAccessPolicyDialog preview surfaces filters.reason as a warning when nonCidrAllow is true.
      const polDlg = Live.accessPolicyDialog();
      const warnNotice = polDlg.querySelector('[data-tone="warning"]');
      assert.ok(warnNotice, "access policy preview renders warning notice for nonCidrAllow");
      assert.match(warnNotice.textContent, /cannot be enforced by IP-based LAN listeners/, "access policy preview includes nonCidrAllow reason");
      polDlg.close();
    } finally {
      prefs.delete("collab.accessPolicy");
      prefs.delete("collab.lanExplained");
      delete globalThis.WaffleHost;
      if (origKeys === undefined) delete globalThis.WaffleCollabTransport.keys;
      else globalThis.WaffleCollabTransport.keys = origKeys;
      for (const d of document.querySelectorAll("dialog[open]")) d.close();
    }
  }

  // ---- v6 sendVersion() thresholds, surrogate-safe paging, snapCache stored-block reuse, & join &v=7 ----
  {
    loadApp("base64", "zip", "zipjs-deflate", "deflate-raw");
    const D = globalThis.WaffleDeflateRaw;
    const origConnect = globalThis.WaffleCollabTransport.connect;
    const makeV6Connect = (overrides = {}) => async o => {
      wire = o;
      return {
        peer: ME, room: "r-v6", state: "open", rtc: true,
        protocol: 6, suite: PQ_SUITE, rawFraming: true,
        maxBody: 64 * 1024 * 1024, maxTransfer: 16 * 1024 * 1024,
        send: (k, b, opts) => (sent.push({kind: k, body: b, opts}), Promise.resolve()),
        paths: () => new Map(), close() {},
        ...overrides
      };
    };

    try {
      // 1. Live.join rejects &v=7 (future protocol) and &v=4 (unsupported older protocol)
      const invV7 = "https://collab.example.org/join#atrium=1&r=" + encodeURIComponent("wss://collab.example.org") +
        "&k=" + KEY + "&s=" + "S".repeat(22) + "&h=" + HOST + "&v=7";
      await assert.rejects(Live.join(invV7), /Update Waffle to join this session\./, "Live.join rejects &v=7");
      const invV4 = invV7.replace("&v=7", "&v=4");
      await assert.rejects(Live.join(invV4), /older|unsupported|protocol/i, "Live.join rejects &v=4");

      // 2. snapCache multi-guest RFC 1951 stored-block reuse (1 compress call for Guest 1 & Guest 2!)
      globalThis.WaffleCollabTransport.connect = makeV6Connect();
      project = clone(base);
      for (let i = 0; i < 40; i++) project.documents[1].items.push({id: "cache-v" + i, kind: "via", x: i, y: i * 2, diameter: 0.6});
      sent.length = 0;
      await Live.start("local", KEY);
      wire.onState("open", {peers: 2});

      let compressCalls = 0;
      const spyDeflate = Object.assign(Object.create(Object.getPrototypeOf(D)), D, {
        compress(input, opts) { compressCalls++; return D.compress(input, opts); }
      });
      const G1 = "p" + "1".repeat(22), G2 = "p" + "2".repeat(22), G3 = "p" + "3".repeat(22);
      const expectedSnap = clone(Live.session().r.snapshot());

      const msgTo = m => m.body?.to || m.opts?.to;
      await H.withGlobals({WaffleDeflateRaw: spyDeflate}, async () => {
        say("hello", {name: "Guest 1", has: false, vv: {}, personalUndo: 2, pagedVersions: 1, joinRound: 1}, G1);
        say("want", {to: ME, joinRound: 1}, G1);
        assert.ok(await until(() => sent.some(m => m.kind === "snapshot" && msgTo(m) === G1)), "Guest 1 snapshot sent");

        say("hello", {name: "Guest 2", has: false, vv: {}, personalUndo: 2, pagedVersions: 1, joinRound: 2}, G2);
        say("want", {to: ME, joinRound: 2}, G2);
        assert.ok(await until(() => sent.some(m => m.kind === "snapshot" && msgTo(m) === G2)), "Guest 2 snapshot sent");

        assert.equal(compressCalls, 1, "snapCache compressed the snapshot body once for both Guest 1 and Guest 2");
        for (const [guestId, round] of [[G1, 1], [G2, 2]]) {
          const msg = sent.find(m => m.kind === "snapshot" && msgTo(m) === guestId);
          assert.ok(msg, "snapshot recorded for " + guestId);
          assert.ok(msg.opts?.encoded instanceof Uint8Array, guestId + " encoded payload is Uint8Array");
          assert.equal(msg.opts.precompressed, true, guestId + " payload is precompressed via RFC 1951 stored-block prepend");
          const decFb = JSON.parse(H.decode(await D.decompress(msg.opts.encoded, {forceFallback: true, maxOut: 64 * 1024 * 1024})));
          assert.equal(decFb.to, guestId, guestId + " fallback-decoded to matches");
          assert.equal(decFb.joinRound, round, guestId + " fallback-decoded joinRound matches");
          assert.deepEqual(decFb.snap, expectedSnap, guestId + " fallback-decoded snap matches exact snapshot");
          if (D.native) {
            const decNat = JSON.parse(H.decode(await D.decompress(msg.opts.encoded, {maxOut: 64 * 1024 * 1024})));
            assert.deepEqual(decNat, decFb, guestId + " native and fallback decodes match");
          }
        }

        // Editing invalidates snapCache -> Guest 3 triggers a 2nd compress call and receives updated state.
        edit(p => { p.name = "After Cache Edit"; J.record(p); });
        say("hello", {name: "Guest 3", has: false, vv: {}, personalUndo: 2, pagedVersions: 1, joinRound: 3}, G3);
        say("want", {to: ME, joinRound: 3}, G3);
        assert.ok(await until(() => sent.some(m => m.kind === "snapshot" && msgTo(m) === G3)), "Guest 3 snapshot sent");
        assert.equal(compressCalls, 2, "edit invalidated snapCache and triggered fresh compression");
        const msg3 = sent.find(m => m.kind === "snapshot" && msgTo(m) === G3);
        const snap3 = JSON.parse(H.decode(await D.decompress(msg3.opts.encoded, {maxOut: 64 * 1024 * 1024}))).snap;
        assert.equal(C.create({replica: G3, snapshot: clone(snap3)}).project().name, "After Cache Edit");
      });
      Live.leave(true);

      // 3. sendVersion() thresholds (tested directly with WaffleDeflateRaw disabled so sendSnapshot routes through sendVersion):
      //    v6 <= 16 MiB direct bypass, multi-byte UTF-8 boundary, surrogate-pair safe paging, and v6 > 16 MiB paging
      const requestSnap = async (guestId, round) => {
        sent.length = 0;
        say("hello", {name: "G", has: false, vv: {}, personalUndo: 2, pagedVersions: 1, joinRound: round}, guestId);
        say("want", {to: ME, joinRound: round}, guestId);
        assert.ok(await until(() => sent.some(m => m.kind === "snapshot" && msgTo(m) === guestId)), "snapshot sent to " + guestId);
        await tick(10);
        return sent.filter(m => m.kind === "snapshot" && msgTo(m) === guestId);
      };

      await H.withGlobals({WaffleDeflateRaw: undefined}, async () => {
        // 3a. v6 <= 16 MiB direct bypass (9 MiB ASCII > v5 8 MiB MAX_BODY, <= v6 16 MiB maxTransfer)
        globalThis.WaffleCollabTransport.connect = makeV6Connect();
        project = clone(base);
        for (let i = 0; i < 9; i++) project["pad" + i] = "x".repeat(1000000);
        await Live.start("local", KEY);
        wire.onState("open", {peers: 1});
        const directMsgs = await requestSnap(G1, 1);
        assert.equal(directMsgs.length, 1, "9 MiB ASCII snapshot bypasses paging on v6 (<= 16 MiB)");
        assert.equal(directMsgs[0].body?.page, undefined, "direct v6 snapshot has no page field");
        assert.ok(directMsgs[0].opts?.encoded instanceof Uint8Array, "sendVersion single-pass passes encoded UTF-8 bytes");
        Live.leave(true);

        // 3b. Multi-byte UTF-8 boundary: 20 x 300k 3-byte CJK chars (each < 1 MiB CRDT value limit;
        //     6M UTF-16 code units < 16 MiB, 18M UTF-8 bytes > 16 MiB -> MUST page!)
        project = clone(base);
        for (let i = 0; i < 20; i++) project["cjk" + i] = "界".repeat(300000);
        await Live.start("local", KEY);
        wire.onState("open", {peers: 1});
        const cjkMsgs = await requestSnap(G1, 1);
        assert.ok(cjkMsgs.length >= 6 && cjkMsgs.every((m, idx) => m.body.page === idx && m.body.count === cjkMsgs.length),
          "multi-byte UTF-8 payload exceeding 16 MiB byte limit pages cleanly (" + cjkMsgs.length + " pages)");
        const cjkParsed = JSON.parse(cjkMsgs.map(m => m.body.data).join(""));
        assert.equal(C.create({replica: G1, snapshot: cjkParsed.snap}).project().cjk19.length, 300000);
        Live.leave(true);

        // 3c. Surrogate-pair safe paging: emoji "🚀" spanning VERSION_PAGE (1 MiB) boundary must NEVER split surrogate pairs!
        globalThis.WaffleCollabTransport.connect = makeV6Connect({maxTransfer: 1500 * 1024});
        project = clone(base);
        for (let i = 0; i < 9; i++) project["emoji" + i] = (i % 2 ? "a" : "") + "🚀".repeat(200000);
        await Live.start("local", KEY);
        wire.onState("open", {peers: 1});
        const emojiMsgs = await requestSnap(G1, 1);
        assert.ok(emojiMsgs.length >= 3, "surrogate-pair payload paged (" + emojiMsgs.length + " pages)");
        for (const m of emojiMsgs) {
          const d = m.body.data;
          assert.ok(d.length <= 1024 * 1024, "each page <= VERSION_PAGE");
          const first = d.charCodeAt(0), last = d.charCodeAt(d.length - 1);
          assert.ok(!(last >= 0xD800 && last <= 0xDBFF), "page " + m.body.page + " does not end on lone high surrogate");
          assert.ok(!(first >= 0xDC00 && first <= 0xDFFF), "page " + m.body.page + " does not start on lone low surrogate");
        }
        const emojiParsed = JSON.parse(emojiMsgs.map(m => m.body.data).join(""));
        const emojiProj = C.create({replica: G1, snapshot: emojiParsed.snap}).project();
        assert.equal(emojiProj.emoji0, project.emoji0, "surrogate pairs preserved intact across page boundary");
        assert.equal(emojiProj.emoji8, project.emoji8);
        Live.leave(true);

        // 3d. v6 > 16 MiB ASCII paging (17 x 1 MB fields > 16 MiB maxTransfer -> pages cleanly)
        globalThis.WaffleCollabTransport.connect = makeV6Connect();
        project = clone(base);
        for (let i = 0; i < 17; i++) project["big" + i] = "a".repeat(1000000);
        await Live.start("local", KEY);
        wire.onState("open", {peers: 1});
        const bigMsgs = await requestSnap(G1, 1);
        assert.ok(bigMsgs.length >= 17 && bigMsgs.every((m, idx) => m.body.page === idx && m.body.count === bigMsgs.length),
          "17 MiB ASCII snapshot pages on v6 (" + bigMsgs.length + " pages)");
        const bigParsed = JSON.parse(bigMsgs.map(m => m.body.data).join(""));
        assert.equal(C.create({replica: G1, snapshot: bigParsed.snap}).project().big16.length, 1000000);
        Live.leave(true);
      });
    } finally {
      globalThis.WaffleCollabTransport.connect = origConnect;
    }
  }

  console.log("collab-session: ok");
}, {exit: true});
