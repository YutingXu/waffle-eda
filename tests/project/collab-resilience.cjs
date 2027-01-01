"use strict";
// Live sessions on bad networks, end to end in plain Node: offline/in-flight edits past the
// bounded log (with & without Undo journal), host ack, older hosts, cap notice, host-ended LAN,
// hostile peers, quiet heartbeat, and boards returned from set-aside.
const assert = require("node:assert/strict"); const {network, editor, until, tick, paint} = require("../support/live-editors.cjs");
const {loadApp, collabFixture} = require("../support/project-test.cjs"); loadApp("uuid-v7", "model");
const CODE = "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456", URL = "wss://relay.test", JOIN = h => ({host: h.id, salt: "S".repeat(22)});
const fixture = (vias = 0, o = {}) => collabFixture({name: "Shared", wires: 0, tracks: 0, parts: 0, polygon: false, extraVias: vias, hatch: !!o.hatch});
const pcb = e => e.project.documents.find(d => d.id === "doc-pcb"); const kvCount = e => pcb(e).items.filter(i => /^kv/.test(i.id)).length;
const deleteKv = (e, n) => e.edit(p => { const d = p.documents.find(x => x.id === "doc-pcb"); let k = 0; d.items = d.items.filter(i => !(/^kv/.test(i.id) && k++ < n)); });
const leaveAll = (...es) => { for (const e of es) e.Live.leave(); };
async function pair(vias, o = {}) {
  const net = network(), H = editor(net, "Host", fixture(vias, o), o), G = editor(net, "Guest", Waffle.project("Mine", []), o);
  if (o.hostMute) H.mute = o.hostMute; if (o.guestMute) G.mute = o.guestMute; await H.Live.start(URL, CODE, o.start); await G.Live.join(URL, CODE, JOIN(H));
  await until(() => G.session()?.r && G.project.name === "Shared", "the guest joined");
  await until(() => G.session().peers.has(H.id) && H.session().peers.has(G.id), "both see each other"); return {net, H, G};
}
async function lossScenario(variant, journal) {
  const {net, H, G} = await pair(journal ? 200 : 4300, journal ? {journal: true} : {}); const r = G.session().r, vv0 = r.vv()[G.id] || 0, paths = [];
  if (journal) { const pub = r.commit; r.commit = (next, o = {}) => (paths.push(o.structure?.length ? "structure" : o.updates ? "updates" : "full"), pub(next, o)); }
  if (variant === "inFlight") G.lossy = true; else net.online("Guest", false);
  if (!journal) deleteKv(G, 4300);
  else G.edit(p => {
    const pasted = Array.from({length: 4300}, (_, i) => ({id: "pasted" + i, kind: "via", x: i % 90, y: 60 + Math.floor(i / 90), diameter: .4}));
    p.documents.find(x => x.id === "doc-pcb").items.splice(50, 0, ...pasted);
  });
  if (variant === "inFlight") { await tick(); net.online("Guest", false); G.lossy = false; }
  if (journal) {
    deleteKv(G, 30); assert.ok(G.Live.undo(false), "personal undo while away"); deleteKv(G, 5);
    G.edit(p => { p.documents.find(d => d.id === "doc-pcb").items.find(i => i.id === "v1").x = 4.5; });
    assert.deepEqual([paths, kvCount(G), pcb(H).items.length], [["structure", "structure", "structure", "updates"], 195, 201]);
  } else assert.deepEqual([kvCount(G), kvCount(H)], [0, 4300]);
  G.beat(); G.beat(); assert.ok(r.stats().log >= r.ownSeq() - vv0 && r.ownSeq() - vv0 >= 4300, variant + ": unconfirmed stay (" + r.stats().log + ")"); net.online("Guest", true);
  if (!journal) await until(() => kvCount(H) === 0, variant + ": host received every deletion", 2000);
  await until(() => JSON.stringify(H.session().r.vv()) === JSON.stringify(G.session().r.vv()), variant + ": vectors agree", 2000);
  if (journal) {
    const C = H.ctx.WaffleCollabCRDT;
    assert.deepEqual([H.session().r.vv()[G.id], C.canon(H.project), C.canon(H.project), pcb(H).items.filter(i => /^pasted/.test(i.id)).length,
      kvCount(H), pcb(H).items.find(i => i.id === "v1").x, pcb(H).items.findIndex(i => i.id === "pasted0")],
      [G.session().r.ownSeq(), C.canon(G.project), C.canon(H.session().r.project()), 4300, 195, 4.5, pcb(G).items.findIndex(i => i.id === "pasted0")]);
  }
  H.beat(); await tick(); await tick(); if (!journal) assert.equal(G.session().acked, G.session().r.ownSeq());
  G.beat(); assert.ok(G.session().r.stats().log <= G.ctx.WaffleCollabCRDT.LIMITS.log >> 1); if (!journal) { await paint(); assert.equal(G.bar(), ""); }
  leaveAll(H, G);
}
async function testReturnedSetAside() {
  const {net, H, G} = await pair(0, {hatch: true, journal: true}); const hatch = e => e.project.documents.find(d => d.id === "doc-hatch");
  H.edit(p => { p.name = 5; }); await until(() => G.project.name === 5, "invalid edit arrives"); assert.ok(G.session().r.hiddenCount() > 0 && !hatch(G));
  G.edit(p => { p.name = "Valid again"; }); const C = G.ctx.WaffleCollabCRDT, sentBefore = net.log.length;
  assert.deepEqual([G.session().r.hiddenCount(), hatch(G)?.items.length, C.canon(G.project)], [0, 3, C.canon(G.session().r.project())]); G.fire("dirty", false); await paint();
  assert.equal(G.session().r.stats().repairs, 0);
  assert.deepEqual(net.log.slice(sentBefore).filter(m => m.from === "Guest" && m.kind === "ops" && m.body.ops.some(op => op.t === "rem")), []);
  await until(() => H.project.name === "Valid again", "guest edit reaches host"); assert.deepEqual([hatch(H)?.items.length, hatch(G)?.items.length], [3, 3]); leaveAll(H, G);
}
async function testOlderHost() {
  const {H, G} = await pair(4300, {hostMute: ["acks", "ack"]}); deleteKv(G, 4300); await until(() => kvCount(H) === 0, "live edits reach host"); G.beat(); await paint();
  assert.ok(G.session().r.stats().log <= 4000 && !G.session().diverged && G.bar() === "" && G.session().hostAcks === undefined); leaveAll(H, G);
}
async function testCap() {
  const {net, H, G} = await pair(40100); net.online("Guest", false); deleteKv(G, 40050); G.beat(); const S = G.session(); await paint();
  assert.ok(S.diverged && S.r.stats().log <= 4000 && G.notes.some(n => /no longer fit the session/.test(n)));
  assert.match(G.bar(), /more changes away from the session than this window can keep for it \(40,05\d\)/); G.barButton("Save as…").onclick(); assert.deepEqual(G.acts, ["save-as"]);
  net.online("Guest", true); await until(() => H.session().peers.has(G.id) && G.session().peers.has(H.id), "reconnected"); G.edit(p => { p.name = "only mine"; });
  H.edit(p => { p.documents.find(d => d.id === "doc-pcb").items.find(i => i.id === "v1").x = 9; });
  await until(() => pcb(G).items.find(i => i.id === "v1").x === 9, "host edit arrives"); await tick(); await tick(); assert.deepEqual([kvCount(H), H.project.name], [40100, "Shared"]);
  G.project.name = "found by the audit"; G.fire("dirty", false); await paint(); assert.equal(S.r.stats().repairs, 1);
  pcb(G).name = "found at a folder save"; G.saved(); await paint(); assert.equal(S.r.stats().repairs, 2);
  for (const text of ["found at a folder save", "found by the audit"]) assert.ok(!net.log.some(m => m.from === "Guest" && m.kind === "ops" && JSON.stringify(m.body).includes(text)));
  assert.equal(H.project.name, "Shared"); const old = S.r, oldStats = JSON.stringify(old.stats()); G.barButton("Use the host's copy").onclick();
  await until(() => !G.session().diverged && kvCount(G) === 40100, "host copy replaced this one"); await paint();
  const fresh = G.session().r, C = G.ctx.WaffleCollabCRDT, refreshed = fresh.stats().refreshed;
  assert.deepEqual([G.bar(), pcb(G).items.find(i => i.id === "v1").x, C.canon(G.project)], ["", 9, C.canon(fresh.project())]); assert.notEqual(fresh, old);
  H.edit(p => { const d = p.documents.find(x => x.id === "doc-pcb"); d.items.find(i => i.id === "v1").x = 11; d.items.push({id: "after-reset", kind: "via", x: 1, y: 1, diameter: .5}); });
  await until(() => pcb(G).items.some(i => i.id === "after-reset"), "host edit after reset arrives");
  assert.ok(fresh.stats().refreshed > refreshed && C.canon(G.project) === C.canon(fresh.project()) && JSON.stringify(old.stats()) === oldStats);
  G.edit(p => { p.name = "after the reset"; }); await until(() => H.project.name === "after the reset", "new edit reaches host"); leaveAll(H, G);
}
async function testHostEnds() {
  const {net, H, G} = await pair(0, {start: {lan: {port: 48765, addresses: ["192.168.1.20"], code: "ABCD-EFGH-JKMN-PQRS"}}}); assert.equal(G.session().hostRelays, true);
  net.online("Guest", false); assert.match(G.session().status, /Can't reach the host's computer/);
  net.online("Guest", true); await until(() => G.session().connection === "open" && H.session().peers.has(G.id), "back");
  H.Live.leave(); await until(() => !G.Live.active(), "session ended for guest"); await paint();
  assert.match(G.bar(), /Host ended the session\. This window keeps your copy, unsaved: File › Save as… keeps it\./);
  assert.ok(G.notes.some(n => /Host ended the session\. Your copy stays open/.test(n)) && G.project.name === "Shared");
  G.barButton("Save as…").onclick(); assert.deepEqual(G.acts, ["save-as"]); const two = await pair(0); assert.notEqual(two.G.session().hostRelays, true);
  two.H.Live.leave(); await until(() => !two.G.session().peers.has(two.H.id), "host left"); assert.ok(two.G.Live.active()); two.G.Live.leave();
}
async function testHostile() {
  const {net, H, G} = await pair(0), M = editor(net, "Mallory", Waffle.project("Mine", []));
  await M.Live.join(URL, CODE, JOIN(H)); await until(() => M.session()?.r && M.session().peers.has(H.id), "Mallory joined");
  net.online("Host", false); G.edit(p => { p.name = "offline edit"; }); const acked = G.session().acked, mine = G.session().r.ownSeq(); assert.ok(mine > acked);
  const say = (kind, body) => G.session() && G.ctx.WaffleCollabLive && net.post(M, kind, JSON.stringify(body));
  say("cursor", {doc: "doc-pcb", sel: [], act: "", lock: [], cam: {cx: 0, cy: 0, scale: 1}, ack: {[G.id]: mine + 1000}});
  say("hello", {name: "Mallory", has: true, vv: {[G.id]: mine + 1000}, personalUndo: 2, joinRound: 99, acks: 1, hub: 1}); say("bye", {ended: true}); await tick(); await tick();
  assert.ok(G.Live.active() && G.session().acked === acked && G.session().hostRelays !== true); G.beat(); assert.equal(G.session().r.since({[G.id]: acked}, G.id).length, mine - acked);
  net.online("Host", true); await until(() => H.project.name === "offline edit", "reaches host on return"); leaveAll(H, G, M);
}
async function testEnergy() {
  const {H, G} = await pair(0); assert.deepEqual([G.o.heartbeat, typeof G.o.onBeat], [20000, "function"]); H.beat(); G.beat(); await tick(); await tick(); const before = {...G.counts};
  for (let i = 0; i < 3; i++) { H.beat(); G.beat(); await tick(); await tick(); } assert.deepEqual(G.counts, before, "unchanged heartbeats neither sample nor redraw cursors");
  H.edit(p => { p.name = "moved on"; }); await until(() => G.project.name === "moved on", "edits still flow"); leaveAll(H, G);
}
require("../support/async-suite.cjs")(async () => {
  const watchdog = setTimeout(() => { console.error("collab-resilience timed out"); process.exit(1); }, 240000);
  for (const j of [false, true]) for (const v of ["offlineKnown", "inFlight"]) await lossScenario(v, j);
  for (const fn of [testOlderHost, testHostEnds, testHostile, testEnergy, testCap, testReturnedSetAside]) await fn(); clearTimeout(watchdog); console.log("collab-resilience: ok");
});
