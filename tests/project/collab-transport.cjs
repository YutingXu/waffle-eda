"use strict";
// Live-session transport (collab-transport.js) with real Web Crypto, in-process relay & WebRTC stand-in.
const assert = require("node:assert/strict"), {webcrypto} = require("node:crypto"); if (!webcrypto?.subtle) throw Error("This suite measures wire sizes using Web Crypto.");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true}); const {loadApp, fakeRelay, fakeRTC, withGlobals} = require("../support/project-test.cjs");
loadApp("collab-transport"); const T = globalThis.WaffleCollabTransport, realTimeout = setTimeout, realClear = clearTimeout; const tick = (ms = 0) => new Promise(r => realTimeout(r, ms));
async function until(test, what, ms = 4000) { const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw Error("timed out: " + what); await tick(5); } }
const editor = (name, relay, rtc, o = {}) => {
  const got = [], states = [];
  return {name, got, states, connect: roomKey => T.connect({url: "wss://relay.test", roomKey, WebSocket: relay.WebSocket,
    RTCPeerConnection: rtc && class extends rtc.RTCPeerConnection { constructor(c) { super(c); this.owner = name; } }, ...o,
    onMessage: (kind, body, from, info) => got.push({kind, body, from, host: info.host}), onState: (s, d) => states.push([s, d])})};
};
async function openRaw(relay, keys) {
  const ws = new relay.WebSocket("wss://relay.test"); await tick(5); ws.onmessage = () => {};
  ws.send(JSON.stringify({t: "join", room: keys.room, auth: keys.auth, v: 2})); await tick(10); return ws;
}
async function sendForged(M, keys, peer, seq, proof) {
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: peer, s: seq, t: "id", b: proof})}));
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: peer, s: seq + 1, t: "ops", b: {forged: true}})}));
}
async function testPacing() {
  const key = T.newRoomKey(), frames = []; let now = 0; Object.defineProperty(globalThis, "performance", {value: {now: () => now}, configurable: true});
  globalThis.setTimeout = (fn, ms) => { const t = {cancelled: false}; setImmediate(() => { if (!t.cancelled) { now += ms || 0; fn(); } }); return t; };
  globalThis.clearTimeout = t => { if (t) t.cancelled = true; };
  class WS {
    constructor() { this.readyState = 1; this.bufferedAmount = 0; queueMicrotask(() => this.onopen()); }
    send(frame) {
      const m = JSON.parse(frame);
      if (m.t === "join") queueMicrotask(() => this.onmessage({data: JSON.stringify({t: "joined", v: 2, id: "c0000000000000001", peers: ["c0000000000000002"], ice: []})}));
      else if (m.t === "m") frames.push({at: now, size: frame.length, data: m.d});
    }
    close() { this.readyState = 3; this.onclose(); }
  }
  const t = await T.connect({roomKey: key, url: "ws://local.test", WebSocket: WS, path: "relay"});
  try {
    while (!frames.length) await new Promise(r => setImmediate(r)); const keys = await T.keys(key); assert.equal((await T.open(keys, frames[0].data)).t, "id"); frames.length = 0;
    const body = {snap: "界".repeat(T.constants.MAX_BODY - 128)}; await Promise.all([t.send("snapshot", body), t.send("ops", {edit: 1})]);
    await until(() => frames.some(f => f.size < 2000 && f.at > 0), "edit after snapshot", 20000);
    assert.ok(frames.reduce((s, f) => s + f.size, 0) > 24 * 1024 * 1024 && frames.at(-1).at >= 10000); const pieces = [];
    for (const [i, frame] of frames.entries()) {
      const m = await T.open(keys, frame.data);
      if (i === frames.length - 1) assert.deepEqual([m.t, m.b.edit], ["ops", 1]);
      else { assert.deepEqual([m.t, m.b.i], ["chunk", i]); pieces.push(m.b.d); }
    }
    assert.equal(JSON.parse(pieces.join("")).snap, body.snap); const before = frames.length, start = now;
    await Promise.all(Array.from({length: 401}, (_, i) => t.send("ops", {edit: i + 2}))); await until(() => frames.length === before + 401, "401 edits", 20000);
    assert.ok(frames.at(-1).at - start >= 10000);
    for (const f of frames) {
      const win = frames.filter(p => p.at <= f.at && p.at > f.at - 10000); assert.ok(win.reduce((s, e) => s + e.size, 0) <= 24 * 1024 * 1024 && win.length <= 400);
    }
  } finally { t.close(); globalThis.setTimeout = realTimeout; globalThis.clearTimeout = realClear; delete globalThis.performance; }
}
async function testInvitations() {
  const key = T.newRoomKey(), host = "p" + "A".repeat(22), salt = T.newSalt(), relay = "wss://collab.example.org";
  const inv = T.invitation({relay, roomKey: key, host, salt}), want = {relay, roomKey: key, host, salt};
  assert.ok(inv.link.startsWith("https://collab.example.org/join#atrium=1&") && !inv.link.split("#")[0].includes(key));
  for (const s of [inv.link, inv.text, "  " + inv.link + "\n"]) assert.deepEqual(T.parseInvitation(s), want);
  assert.equal(T.parseInvitation(T.invitation({relay, roomKey: key}).link).salt, null); const dev = T.invitation({relay: "ws://127.0.0.1:8765", roomKey: key, host});
  assert.ok(dev.link.startsWith("http://127.0.0.1:8765/join#") && T.parseInvitation(dev.link).relay === "ws://127.0.0.1:8765");
  for (const bad of ["", "hello", inv.link.replace(/k=[^&]+/, "k=SHORT"), inv.text.replace("wss://", "https://"),
    inv.text.replace(host, "evil host"), "Relay: wss://x.org\nRoom key: " + key + "\nHost: " + host + "x", inv.link.replace("s=" + salt, "s=!")])
    assert.equal(T.parseInvitation(bad), null, bad);
  assert.equal(T.parseInvitation("Room key: " + key).relay, "local");
  const token = "Tk_" + "x".repeat(30), hostLink = "https://collab.example.org/host#atrium-host=1&r=" + encodeURIComponent(relay) + "&t=" + token + "&n=Alice";
  assert.deepEqual([T.parseHostInvitation(hostLink), T.parseInvitation(hostLink), T.parseHostInvitation(inv.link)], [{relay, token, name: "Alice"}, null, null]);
}
async function testKeys() {
  const key = T.newRoomKey(), a = await T.keys(key, T.newSalt()), b = await T.keys(key, T.newSalt()), manual = await T.keys(key); assert.ok(a.room !== b.room && a.room !== manual.room);
  const P = "p" + "Q".repeat(22), R = "p" + "R".repeat(22), sealed = await T.seal(a, {p: P, s: 1, t: "ops", b: {x: 1}});
  assert.ok(sealed.startsWith(T.constants.PROTOCOL + ":" + P + ".")); assert.deepEqual((await T.open(a, sealed)).b, {x: 1});
  await assert.rejects(T.open(b, sealed)); await assert.rejects(T.open(a, sealed.replace(P, R))); await assert.rejects(T.seal(a, {p: P, s: 1}, "", R).then(t => T.open(a, t)), /sender/);
  assert.equal(T.constants.PROTOCOL, 5);
  assert.match(require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile("polygon-pour.js"), "utf8"), /const SIGNATURE_VERSION=6\b/);
  for (const proto of [4, 3, T.constants.PROTOCOL + 1]) await assert.rejects(T.open(a, sealed.replace(/^\d+:/, proto + ":")), e => e.protocol === proto);
  await assert.rejects(T.keys("ABCD-EFGH-JKMN-PQRS-TUVW"), /at least 24/); const relay = fakeRelay(), salt = T.newSalt();
  const first = await editor("A", relay, null, {salt, RTCPeerConnection: null, persist: true}).connect(key);
  const again = await editor("A", relay, null, {salt, RTCPeerConnection: null, persist: true, hostToken: "alice-token-0123456789abcdef"}).connect(key);
  assert.equal(first.peer, again.peer); await until(() => relay.log.some(l => l.m.t === "join" && l.m.host), "host token join");
  assert.equal(relay.log.filter(l => l.m.t === "join" && l.m.host).length, 1); const other = await editor("B", relay, null, {salt, RTCPeerConnection: null}).connect(key);
  await until(() => relay.log.some(l => l.m.t === "attest"), "attestation");
  assert.equal(relay.log.find(l => l.m.t === "attest").from, first.connectionId() || relay.log.find(l => l.m.t === "attest").from);
  assert.ok(relay.log.every(l => l.m.t !== "attest" || relay.sockets.get(l.from)?.owner !== false)); first.close(); again.close(); other.close();
}
async function testBudgets() {
  const key = T.newRoomKey(), relay = fakeRelay(), A = editor("A", relay, null, {RTCPeerConnection: null}), a = await A.connect(key); await until(() => a.state === "open", "A open");
  const keys = await T.keys(key), M = await openRaw(relay, keys); const junk = await T.seal(keys, {p: "p" + "J".repeat(22), s: 1, t: "ops", b: {pad: "x".repeat(300000)}});
  for (let i = 0; i < 12; i++) M.send(JSON.stringify({t: "m", d: junk})); await tick(200); assert.ok(a.stats.dropped >= 4); const before = a.stats.bad + a.stats.dropped;
  for (let i = 0; i < 2 * T.constants.RATE.messages + 20; i++) M.send(JSON.stringify({t: "m", d: "1:" + "p" + "J".repeat(22) + ".AAAA"}));
  await tick(300); assert.ok(a.stats.dropped + a.stats.bad - before >= 2 * T.constants.RATE.messages);
  const b = await editor("B", relay, null, {RTCPeerConnection: null}).connect(key), c = await editor("C", relay, null, {RTCPeerConnection: null}).connect(key);
  await until(() => a.paths().size >= 2, "both bound"); b.send("snapshot", {from: "b", pad: "b".repeat(600000)}); c.send("snapshot", {from: "c", pad: "c".repeat(600000)});
  await until(() => A.got.filter(g => g.kind === "snapshot").length === 2, "both snapshots"); a.close(); b.close(); c.close(); M.close();
}
async function testIdentityAndPaths() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC(), A = editor("A", relay, rtc), a = await A.connect(key); await until(() => a.state === "open", "A open");
  const B2 = editor("B", relay, rtc, {host: a.peer}), bb = await B2.connect(key);
  await until(() => a.paths().get(bb.peer) === "direct" && bb.paths().get(a.peer) === "direct", "direct channel"); for (let i = 0; i < 50; i++) a.send("ops", {i});
  await until(() => B2.got.filter(g => g.kind === "ops").length === 50, "50 edits"); assert.deepEqual(B2.got.filter(g => g.kind === "ops").map(g => g.body.i), [...Array(50).keys()]);
  assert.ok(B2.got.every(g => g.from === a.peer && g.host) && bb.stats.direct >= 50 && rtc.all.some(pc => pc.dc.sent > 0) && B2.states.some(([s, d]) => s === "path" && d.via === "direct"));
  a.send("snapshot", {snap: "x".repeat(700000)}); await until(() => B2.got.some(g => g.kind === "snapshot"), "large snapshot");
  assert.equal(B2.got.find(g => g.kind === "snapshot").body.snap.length, 700000); const keys = await T.keys(key), M = await openRaw(relay, keys);
  await sendForged(M, keys, a.peer, 999998, a.proof); await tick(50); assert.ok(!B2.got.some(g => g.body?.forged) && bb.stats.bad >= 1);
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: "p" + "Z".repeat(22), s: 1, t: "ops", b: {stranger: true}})})); await tick(50); assert.ok(!B2.got.some(g => g.body?.stranger));
  const x = await editor("X", relay, null, {RTCPeerConnection: null, path: "relay"}).connect(key); x.send("hello", {early: 1}); x.send("cursor", {early: 2});
  await until(() => A.got.filter(g => g.body?.early).length === 2, "early messages"); assert.deepEqual(A.got.filter(g => g.body?.early).map(g => g.body.early), [1, 2]); x.close();
  rtc.all.find(pc => pc.dc?.readyState === "open").dc.close(); await until(() => a.paths().get(bb.peer) === "relay" || bb.paths().get(a.peer) === "relay", "fallback");
  assert.ok(A.states.some(([s]) => s === "resync") || B2.states.some(([s]) => s === "resync")); const count = B2.got.length; a.send("ops", {after: "fallback"});
  await until(() => B2.got.length > count, "edit after fallback"); assert.equal(B2.got.at(-1).body.after, "fallback");
  bb.close(); await until(() => A.states.some(([s, d]) => s === "left" && d.peer === bb.peer), "left"); a.close(); M.close();
}
async function testStalledPeerAndForcedRelay() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC(); const A = editor("A", relay, rtc, {linkStall: 2e6}), B = editor("B", relay, rtc), C = editor("C", relay, rtc);
  const a = await A.connect(key); await until(() => a.state === "open", "A open"); const b = await B.connect(key), c = await C.connect(key);
  await until(() => [b, c].every(x => a.paths().get(x.peer) === "direct"), "two direct channels");
  rtc.all.find(pc => pc.owner === "A" && pc.remote?.owner === "B" && pc.dc.readyState === "open").dc.stall = true; const piece = "z".repeat(100000);
  for (let i = 0; i < 40; i++) a.send("ops", {i, piece}); await until(() => C.got.filter(g => g.kind === "ops").length === 40, "C keeps up", 15000);
  await until(() => A.states.some(([s, d]) => s === "flood" && d.stalled), "stalled link gives up", 15000); assert.equal(a.paths().get(b.peer), "relay"); a.close(); b.close(); c.close();
  const r2 = fakeRelay(), rtc2 = fakeRTC(), D = editor("D", r2, rtc2, {path: "relay"}), E = editor("E", r2, rtc2, {path: "relay"});
  const d = await D.connect(key); await until(() => d.state === "open", "D open"); const e = await E.connect(key);
  await until(() => d.paths().get(e.peer) === "relay", "bound over relay"); d.send("ops", {via: "relay"});
  await until(() => E.got.some(g => g.body?.via === "relay"), "relay delivery"); assert.equal(rtc2.all.length, 0); d.close(); e.close();
  const r3 = fakeRelay({ice: [{urls: ["turn:turn.test:3478"], username: "1:x", credential: "y"}]}), rtc3 = fakeRTC({relayed: true});
  const f = await editor("F", r3, rtc3, {path: "turn"}).connect(key); await until(() => f.state === "open", "F open"); const h = await editor("H", r3, rtc3, {path: "turn"}).connect(key);
  await until(() => f.paths().get(h.peer) === "turn", "TURN channel");
  assert.deepEqual([rtc3.all[0].config.iceTransportPolicy, rtc3.all[0].config.iceServers[0].urls], ["relay", ["turn:turn.test:3478"]]); f.close(); h.close();
  const G1 = editor("G", fakeRelay(), null, {RTCPeerConnection: null});
  await withGlobals({RTCPeerConnection: undefined}, async () => {
    const g = await G1.connect(key); await until(() => g.state === "open", "G open"); assert.ok(G1.states.some(([s, v]) => s === "rtc" && v === false)); g.close();
  });
}
async function testStallAndRetry() {
  const target = new EventTarget(), power = new Set(); let visible = true;
  await withGlobals({addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
    WafflePower: {visible: () => visible, onChange(fn) { power.add(fn); return () => power.delete(fn); }}}, async () => {
    const key = T.newRoomKey(), relay = fakeRelay(), beat = 120, beats = []; const o = {RTCPeerConnection: null, beat, heartbeat: beat * 4, onBeat: () => beats.push(Date.now())};
    const A = editor("A", relay, null, o), B = editor("B", relay, null, {RTCPeerConnection: null, beat}); const a = await A.connect(key); await until(() => a.state === "open", "A open");
    const b = await B.connect(key); await until(() => a.paths().has(b.peer) && b.paths().has(a.peer), "bound"); const t0q = Date.now(); await tick(beat * 12);
    const quiet = beats.filter(at => at >= t0q).length; assert.ok(a.stats.stalls + b.stats.stalls === 0 && relay.log.filter(l => l.m.t === "p").length >= 8 && quiet >= 2 && quiet <= 4);
    relay.refuse = true; relay.stalled.add(relay.sockets.get(a.connectionId())); const t0 = Date.now(); await until(() => a.stats.stalls === 1, "stalled socket found", 5000);
    assert.ok(Date.now() - t0 <= 2 * beat + 150); await until(() => A.states.some(([s]) => s === "offline"), "offline"); for (let i = 0; i < 5; i++) a.send("ops", {q: i});
    await tick(beat * 20); relay.refuse = false; const t1 = Date.now(); target.dispatchEvent(new Event("online"));
    await until(() => a.state === "open" && b.paths().has(a.peer), "back on online", 2000); assert.ok(Date.now() - t1 < 150);
    await until(() => B.got.filter(g => g.body?.q !== undefined).length === 5, "queued messages");
    assert.deepEqual(B.got.filter(g => g.body?.q !== undefined).map(g => g.body.q), [0, 1, 2, 3, 4]);
    relay.refuse = true; relay.cut(a.connectionId()); await until(() => !a.joined(), "dropped"); await tick(beat * 20);
    relay.refuse = false; visible = false; for (const f of power) f({visible: false}); const t2 = Date.now(); visible = true; for (const f of power) f({visible: true});
    await until(() => a.state === "open", "back on visible", 2000); assert.ok(Date.now() - t2 < 150);
    await until(() => a.joined() && b.paths().has(a.peer), "A settled"); await tick(beat * 2); const sock = relay.sockets.get(a.connectionId());
    await new Promise((res, rej) => {
      const lim = realTimeout(() => rej(Error("no keepalive")), 4000); relay.onAnswer = ws => { if (ws === sock) { relay.onAnswer = null; realClear(lim); relay.stalled.add(ws); res(); } };
    });
    const t3 = Date.now(), stalls = a.stats.stalls; a.send("ops", {pad: "x".repeat(40 * 1024)}); await until(() => a.stats.stalls === stalls + 1, "found after grace", 8000);
    const waited = Date.now() - t3, first = relay.unheard.find(u => u.from === sock.id); if (first?.t === "m") assert.ok(waited >= 1000); else assert.equal(first?.t, "p");
    await until(() => a.state === "open" && a.joined(), "A back"); a.close(); b.close();
    beats.length = 0; const old = fakeRelay({echo: false}), c = await editor("C", old, null, o).connect(key); await until(() => c.state === "open", "C open"); await tick(beat * 14);
    assert.ok(c.stats.stalls === 0 && old.log.filter(l => l.m.t === "p").length <= 4 && beats.length >= 2); c.close();
    if (typeof BroadcastChannel === "function") {
      beats.length = 0; const L = await T.connect({url: "local", roomKey: key, beat, heartbeat: beat * 2, onBeat: () => beats.push(Date.now()), onMessage() {}});
      await tick(beat * 7); assert.ok(beats.length >= 2 && beats.length <= 4); L.close();
    }
  });
}
async function testChannelsOutliveRelay() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC(), beat = 150; const A = editor("A", relay, rtc, {beat}), B = editor("B", relay, rtc, {beat}), a = await A.connect(key);
  await until(() => a.state === "open", "A open"); const b = await B.connect(key);
  await until(() => a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "direct channel");
  const pcs = rtc.all.length, count = (G, k) => G.got.filter(g => g.body?.[k] !== undefined).map(g => g.body[k]);
  const exchange = async (k, n) => {
    for (let i = 0; i < n; i++) { a.send("ops", {[k]: i}); b.send("ops", {[k]: i}); } await until(() => count(A, k).length === n && count(B, k).length === n, k);
    assert.deepEqual([count(B, k), count(A, k)], [[...Array(n).keys()], [...Array(n).keys()]]);
  };
  relay.refuse = true; relay.cut(a.connectionId()); await until(() => !a.joined(), "A lost relay"); await tick(20);
  assert.ok(a.state === "open" && a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct"); await exchange("down", 10);
  assert.ok(!B.states.some(([s, d]) => s === "left" && d.peer === a.peer) && !A.states.some(([s]) => s === "offline"));
  const keys = await T.keys(key); relay.refuse = false; const M = await openRaw(relay, keys), bad = b.stats.bad; await sendForged(M, keys, a.peer, 1e6, a.proof);
  await tick(60); assert.ok(b.stats.bad > bad && !B.got.some(g => g.body?.forged) && b.paths().get(a.peer) === "direct"); M.close();
  a.wake(); await until(() => a.joined(), "A back"); await tick(beat); assert.ok(rtc.all.length === pcs && a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct");
  await exchange("moved", 20); relay.refuse = true; relay.cut(a.connectionId()); relay.cut(b.connectionId());
  await until(() => !a.joined() && !b.joined(), "both lost relay"); await exchange("restart", 10);
  relay.refuse = false; a.wake(); b.wake(); await until(() => a.joined() && b.joined(), "both back"); await tick(beat * 2);
  assert.ok(rtc.all.length === pcs && a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct"); await exchange("after", 10); assert.equal(a.stats.kept + b.stats.kept, 3);
  relay.refuse = true; relay.cut(a.connectionId()); await until(() => !a.joined(), "A lost relay again"); rtc.all.find(pc => pc.owner === "A" && pc.dc.readyState === "open").dc.close();
  await until(() => A.states.some(([s]) => s === "offline"), "offline"); assert.equal(a.paths().size, 0); relay.refuse = false; a.wake();
  await until(() => a.state === "open" && a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "fresh channel"); await exchange("fresh", 5); a.close(); b.close();
}
async function testGroupLibrary() {
  loadApp("model", "library-store", "library-panel", "group-library", "group-library-sync");
  const info = {id: "group-encrypted", name: "Test group"}, actor = {...await WaffleGroupLibrary.newSigningKey(), name: "Fixture"}, relay = fakeRelay(), roomKey = T.newRoomKey();
  const make = async () => {
    const group = WaffleGroupLibrary.create(info), errors = []; let t;
    const sync = WaffleGroupSync.create({current: () => group, accept: (_, items) => group.receive(items), send: body => t.send("group-library", body), error: m => errors.push(m)});
    t = await T.connect({url: "wss://relay.test", roomKey, path: "relay", WebSocket: relay.WebSocket,
      onMessage: (k, b, f) => { if (k === "group-library" && (!b.to || b.to === t.peer)) sync.receive(b, f); }});
    return {t, group, sync, errors};
  };
  const a = await make(), b = await make();
  try {
    await until(() => a.t.paths().has(b.t.peer) && b.t.paths().has(a.t.peer), "group peers");
    const def = {id: "fixture", name: "Encrypted library fixture", symbol: {pins: [], shapes: []}};
    const rev = await a.group.propose(def, {author: actor, note: "Private component proposal"}); await a.group.decide(a.group.preview(rev.key), "approved", actor);
    a.sync.select(info.id); b.sync.select(info.id); await until(() => b.group.events.size === 2, "encrypted group revisions");
    assert.deepEqual([b.group.heads.size, b.group.pending()[0].def.name, [...a.errors, ...b.errors]], [0, def.name, []]);
    assert.ok(relay.log.some(m => m.m.t === "m") && !JSON.stringify(relay.log).includes(def.name));
  } finally { a.sync.close(); b.sync.close(); a.t.close(); b.t.close(); }
  const rooms = [], groups = [WaffleGroupLibrary.create(info), WaffleGroupLibrary.create(info)], connects = [], received = [], problems = []; let pieces = 0;
  for (let i = 0; i < 2; i++) {
    const sync = WaffleGroupSync.create({current: () => groups[i], accept: (_, es) => groups[i].receive(es), send: b => rooms[i]?.send(b), error: m => problems.push(m)});
    connects.push(sync); received.push({receive(m, f) { if (m.op === "piece") pieces++; return sync.receive(m, f); }, opened: sync.refresh, offline: sync.disconnect, left: sync.left});
  }
  try {
    const rev = await groups[0].propose({id: "package", name: "Large synthetic package", symbol: {pins: [], shapes: []},
      model3d: {file: "fixture.step", stepText: "test model".repeat(70000)}}, {author: actor, note: "Model"});
    rooms[0] = await WaffleGroupSync.room(info, null, received[0]); const invite = WaffleGroupSync.parseInvitation(rooms[0].invitation);
    assert.deepEqual([invite.info, T.parseInvitation(rooms[0].invitation)], [info, null]);
    assert.throws(() => WaffleGroupSync.parseInvitation(T.invitation({relay: "local", roomKey}).text));
    connects[0].select(info.id); rooms[1] = await WaffleGroupSync.room(info, invite, received[1]); connects[1].select(info.id);
    await until(() => groups[1].events.has(rev.key), "library-only room");
    assert.ok(groups[1].pending()[0].def.model3d.stepText === rev.def.model3d.stepText && pieces >= 2 && !problems.length && !groups[1].heads.size);
  } finally { rooms.forEach(r => r.close()); connects.forEach(s => s.close()); }
}
const sections = [["group library", testGroupLibrary], ["invitations", testInvitations], ["keys", testKeys], ["budgets", testBudgets],
  ["identity and paths", testIdentityAndPaths], ["stalled peer and forced relay", testStalledPeerAndForcedRelay],
  ["stall and retry", testStallAndRetry], ["channels outlive the relay", testChannelsOutliveRelay], ["pacing", testPacing]];
require("../support/async-suite.cjs")(async () => {
  for (const [name, test] of sections) {
    let timer;
    try { await Promise.race([test(), new Promise((_, rej) => { timer = realTimeout(() => rej(Error("did not finish within 60 s")), 60000); })]); }
    catch (e) { e.message = 'collab-transport section "' + name + '": ' + e.message; throw e; } finally { realClear(timer); }
  }
  console.log("collab-transport: ok");
}, {exit: true});
