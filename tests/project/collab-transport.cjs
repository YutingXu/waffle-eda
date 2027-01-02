"use strict";
// Live-session transport (collab-transport.js) with real Web Crypto, in-process relay & WebRTC stand-in.
const assert = require("node:assert/strict"), {webcrypto} = require("node:crypto"); if (!webcrypto?.subtle) throw Error("This suite measures wire sizes using Web Crypto.");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true});
const {loadApp, withGlobals, tick, until} = require("../support/project-test.cjs");
const {fakeRelay, fakeRTC, prngBytes, bytesEqual, drainMicrotasks} = require("../support/collab-test.cjs");
loadApp("collab-transport"); loadApp("deflate-raw"); loadApp("noble"); loadApp("collab-crypto-pq");
const T = globalThis.WaffleCollabTransport, D = globalThis.WaffleDeflateRaw, realTimeout = setTimeout, realClear = clearTimeout;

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
    assert.ok(rooms[0].invitation.includes("Protocol: 6"), "group library room emits Protocol: 6");
    assert.equal(invite.protocol, 6);
    assert.equal(invite.suite, T.constants.PQ_SUITE);
    assert.deepEqual([invite.info, T.parseInvitation(rooms[0].invitation)], [info, null]);
    assert.throws(() => WaffleGroupSync.parseInvitation(T.invitation({relay: "local", roomKey}).text));
    assert.throws(
      () => WaffleGroupSync.parseInvitation(rooms[0].invitation.replace("Protocol: 6", "Protocol: 7")),
      /Update Waffle to join this session\./,
      "WaffleGroupSync.parseInvitation rejects Protocol: 7"
    );
    await assert.rejects(
      WaffleGroupSync.room(info, {...invite, protocol: 7, suite: undefined}, received[1]),
      /Update Waffle to join this session\./,
      "WaffleGroupSync.room rejects protocol: 7"
    );
    connects[0].select(info.id); rooms[1] = await WaffleGroupSync.room(info, invite, received[1]); connects[1].select(info.id);
    await until(() => groups[1].events.has(rev.key), "library-only room");
    assert.ok(groups[1].pending()[0].def.model3d.stepText === rev.def.model3d.stepText && pieces >= 2 && !problems.length && !groups[1].heads.size);
    // Joining a legacy v5 group library invitation (without Protocol: 6) selects LEGACY_SUITE.
    const v5InvText = WaffleGroupSync.invitation(info, "local", roomKey, T.newSalt(), "p" + "H".repeat(22), T.constants.LEGACY_SUITE);
    assert.ok(!v5InvText.includes("Protocol: 6"), "legacy v5 group library invitation omits Protocol: 6");
    const v5Invite = WaffleGroupSync.parseInvitation(v5InvText);
    assert.equal(v5Invite.suite, undefined);
    assert.equal(v5Invite.protocol, undefined);
    const seenSuites = [];
    const origConnect = T.connect;
    const spyTransport = Object.assign(Object.create(Object.getPrototypeOf(T)), T, {
      connect(opts) { seenSuites.push(opts.suite); return origConnect(opts); }
    });
    let v5Room = null;
    try {
      await withGlobals({WaffleCollabTransport: spyTransport}, async () => {
        v5Room = await WaffleGroupSync.room(info, v5Invite, {receive() {}, opened() {}, left() {}, offline() {}});
      });
      assert.equal(seenSuites[0], T.constants.LEGACY_SUITE, "legacy v5 group library invite connects with LEGACY_SUITE");
    } finally { v5Room?.close(); }
  } finally { rooms.forEach(r => r.close()); connects.forEach(s => s.close()); }
}
// ---- Track B regressions: newRoomKey bias, PROTOCOL AAD, UTF-8 1 MiB chunking, unicast leak ----
async function testCryptoAndChunkingRegressions() {
  // 1. newRoomKey() rejection sampling eliminates modulo-31 bias (limit = 248).
  const ALPH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const origRandom = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  try {
    let calls = 0;
    globalThis.crypto.getRandomValues = buf => {
      // First 8 bytes are >= 248 (biased tail); remaining bytes are 0..23 then 24..30.
      const seq = calls++ === 0
        ? [248, 249, 250, 251, 252, 253, 254, 255, ...Array.from({length: 24}, (_, i) => i)]
        : [24, 25, 26, 27, 28, 29, 30, ...new Array(25).fill(0)];
      for (let i = 0; i < buf.length; i++) buf[i] = seq[i % seq.length];
      return buf;
    };
    const key = T.newRoomKey();
    assert.equal(key.length, 32);
    assert.equal(key.replace(/-/g, ""), ALPH.slice(0, 26), "bytes >= 248 are rejected instead of wrapping mod 31");
  } finally {
    globalThis.crypto.getRandomValues = origRandom;
  }
  for (let i = 0; i < 20; i++) {
    const k = T.newRoomKey();
    assert.match(k, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}(?:-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}){5}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{2}$/);
  }

  // 2. PROTOCOL is bound into AES-GCM AAD, and unauthenticated mismatched-protocol frames never latch incompatible.
  const roomKey = T.newRoomKey(), salt = T.newSalt(), k = await T.keys(roomKey, salt);
  const P = "p" + "Q".repeat(22);
  const aesKey = await globalThis.crypto.subtle.deriveKey(
    {name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("waffle-collab/aes-gcm/" + P)},
    k.hk, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wrongAadCt = await globalThis.crypto.subtle.encrypt(
    {name: "AES-GCM", iv, additionalData: new TextEncoder().encode("4|" + k.room + "|" + P)},
    aesKey, new TextEncoder().encode(JSON.stringify({p: P, s: 1, t: "ops", b: {x: 1}}))
  );
  const combined = new Uint8Array(12 + wrongAadCt.byteLength);
  combined.set(iv); combined.set(new Uint8Array(wrongAadCt), 12);
  const spoofedProtoFrame = T.constants.PROTOCOL + ":" + P + "." + Buffer.from(combined).toString("base64");
  await assert.rejects(T.open(k, spoofedProtoFrame), "ciphertext encrypted with protocol 4 AAD fails under protocol 5");

  // Unauthenticated mismatched-protocol frame from an unbound connection must NOT emit incompatible;
  // once bound, a mismatched-protocol frame from that verified peer emits incompatible once.
  const relay = fakeRelay(), A = editor("A", relay, null, {salt, RTCPeerConnection: null, path: "relay"});
  const B = editor("B", relay, null, {salt, RTCPeerConnection: null, path: "relay"});
  const a = await A.connect(roomKey);
  await until(() => a.state === "open", "A open");
  const stranger = new relay.WebSocket("wss://relay.test");
  await tick(5); stranger.onmessage = () => {};
  stranger.send(JSON.stringify({t: "join", room: k.room, auth: k.auth, v: 2}));
  await tick(10);
  stranger.send(JSON.stringify({t: "m", d: "4:" + P + "." + "A".repeat(48)}));
  await tick(40);
  assert.ok(!A.states.some(([s]) => s === "incompatible"), "unauthenticated protocol mismatch does not emit incompatible");
  const b = await B.connect(roomKey);
  await until(() => a.paths().has(b.peer), "B bound");
  const bSock = relay.sockets.get(b.connectionId());
  bSock.send(JSON.stringify({t: "m", d: "4:" + b.peer + "." + "A".repeat(48)}));
  bSock.send(JSON.stringify({t: "m", d: "4:" + b.peer + "." + "A".repeat(48)}));
  await until(() => A.states.some(([s, d]) => s === "incompatible" && d.protocol === 4 && d.peer === b.peer), "bound peer mismatch emits incompatible");
  await tick(30);
  assert.equal(A.states.filter(([s]) => s === "incompatible").length, 1, "incompatible reported once per peer");

  // 3. 1 MiB UTF-8 & JSON-escape chunking: every wire frame stays strictly below 1 MiB and never splits surrogate pairs.
  const wireFrames = [];
  const origLogPush = relay.log.push.bind(relay.log);
  relay.log.push = entry => {
    if (entry.m?.t === "m") wireFrames.push(JSON.stringify(entry.m).length);
    return origLogPush(entry);
  };
  const payload = {
    cjk: "界".repeat(220000),
    emoji: "🚀".repeat(100000),
    ctrl: "\u0001".repeat(150000)
  };
  b.send("snapshot", payload);
  await until(() => A.got.some(g => g.kind === "snapshot"), "UTF-8 + surrogate + escaped snapshot arrives", 15000);
  const gotSnap = A.got.find(g => g.kind === "snapshot").body;
  assert.equal(gotSnap.cjk, payload.cjk, "3-byte UTF-8 CJK intact");
  assert.equal(gotSnap.emoji, payload.emoji, "4-byte emoji surrogate pairs intact (never split)");
  assert.equal(gotSnap.ctrl, payload.ctrl, "JSON-escaped control chars intact");
  assert.ok(wireFrames.length >= 4, "chunked across multiple frames (" + wireFrames.length + ")");
  assert.ok(wireFrames.every(n => n < 1024 * 1024), "every wire frame stays strictly below 1 MiB (max=" + Math.max(...wireFrames) + ")");

  // 4. Unicast leak: sending to an unknown/unbound peer ID MUST NOT broadcast to other peers.
  const beforeRelayCount = relay.log.length, beforeDropped = a.stats.dropped, bGotBefore = B.got.length;
  await a.send("ops", {to: "p" + "U".repeat(22), secret: "never-broadcast"});
  await tick(40);
  assert.ok(a.stats.dropped > beforeDropped, "unicast to unknown peer is counted as dropped");
  assert.equal(relay.log.slice(beforeRelayCount).filter(l => l.m?.t === "m").length, 0, "no relay frame emitted for missing unicast target");
  assert.equal(B.got.length, bGotBefore, "other peers never receive a unicast meant for an unbound peer");

  a.close(); b.close(); stranger.close();
}

// ---- Track B regressions: id epoch replay, sig rate limit/replay, barrier ordering ----
async function testSecurityAndBarrierRegressions() {
  const roomKey = T.newRoomKey(), salt = T.newSalt(), keys = await T.keys(roomKey, salt);
  const relay = fakeRelay(), rtc = fakeRTC();
  const A = editor("A", relay, rtc, {salt}), B = editor("B", relay, rtc, {salt});
  const a = await A.connect(roomKey);
  await until(() => a.state === "open", "A open");
  const b = await B.connect(roomKey);
  await until(() => a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "direct channel open");

  // 1. id epoch replay: missing epoch (0), lower epoch, same epoch on another cid, and departed cid replay are refused.
  const M = new relay.WebSocket("wss://relay.test");
  await tick(5); M.onmessage = () => {};
  M.send(JSON.stringify({t: "join", room: keys.room, auth: keys.auth, v: 2}));
  await tick(10);
  const badBefore = a.stats.bad;
  // Replay B's current proof (same epoch) on M's different cid: refused.
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: b.peer, s: 999900, t: "id", b: b.proof})}));
  // Replay with epoch 0: refused.
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: b.peer, s: 999901, t: "id", b: {...b.proof, epoch: 0}})}));
  await tick(50);
  assert.ok(a.stats.bad >= badBefore + 2, "epoch replay & zero-epoch proof refused");
  assert.equal(a.paths().get(b.peer), "direct", "B's live channel stays untouched");

  // 2. sig replay & non-restart offer protection while DataChannel is open, plus oversized & unbound sig caps.
  const droppedBefore = a.stats.dropped;
  // Oversized sig (> 128 KiB) dropped before decryption.
  M.send(JSON.stringify({t: "sig", to: a.connectionId(), d: "x".repeat(130 * 1024)}));
  // Unbound sig flood (> PENDING_SIG_MAX = 32): excess dropped.
  for (let i = 0; i < 40; i++) M.send(JSON.stringify({t: "sig", to: a.connectionId(), d: "5:" + b.peer + ".AAAA"}));
  await tick(50);
  assert.ok(a.stats.dropped >= droppedBefore + 8, "oversized and excess pending sigs dropped (" + (a.stats.dropped - droppedBefore) + ")");

  // Replay an earlier sig (seq: 1) and send a non-restart offer (restart: false) from B's bound cid while direct channel is ready.
  const bSock = relay.sockets.get(b.connectionId());
  const pcCountBefore = rtc.all.length;
  const sigDropBefore = a.stats.dropped;
  const replaySig = await T.seal(keys, {from: b.peer, to: a.connectionId(), seq: 1, sdp: {type: "offer", sdp: "fake:replay"}, gen: 99}, "sig|", b.peer);
  const nonRestartOffer = await T.seal(keys, {from: b.peer, to: a.connectionId(), seq: 9999, sdp: {type: "offer", sdp: "fake:steal"}, gen: 99, restart: false}, "sig|", b.peer);
  bSock.send(JSON.stringify({t: "sig", to: a.connectionId(), d: replaySig}));
  bSock.send(JSON.stringify({t: "sig", to: a.connectionId(), d: nonRestartOffer}));
  await tick(50);
  assert.ok(a.stats.dropped >= sigDropBefore + 2, "replayed sig seq and non-restart offer while ready are dropped");
  assert.equal(rtc.all.length, pcCountBefore, "active PeerConnection was not torn down");
  assert.equal(a.paths().get(b.peer), "direct", "direct channel remains open");

  // 2b. RB02: isLoopbackWs() rejects ws://127.evil.com for hostToken (cleartext leak guard) and linkMatchesRelayOrigin rejects non-HTTP/userinfo.
  await assert.rejects(
    T.connect({url: "ws://127.evil.com:8765", roomKey, salt, hostToken: "secret-host-token-0123456789", WebSocket: relay.WebSocket}),
    /ws:\/\//i, "ws://127.evil.com must not bypass hostToken cleartext ban"
  );
  assert.equal(T.parseInvitation("corp.example/join#atrium=1&r=" + encodeURIComponent("wss://evil.example") + "&k=" + roomKey), null, "non-HTTP prefix fails linkMatchesRelayOrigin");
  assert.equal(T.parseInvitation("https://corp.example@evil.example/join#atrium=1&r=" + encodeURIComponent("wss://evil.example") + "&k=" + roomKey), null, "userinfo URL fails linkMatchesRelayOrigin");

  // 2c. RB02: forged "id" proof flood rate-limits attacker cid (from), NEVER silencing the claimed victim peer.
  {
    const badId = await T.seal(keys, {p: b.peer, s: 999800, t: "id", b: {key: "AAAA", sig: "BBBB", epoch: 99}});
    for (let i = 0; i < T.constants.RATE.messages + 20; i++) M.send(JSON.stringify({t: "m", d: badId}));
    await tick(60);
    b.send("ops", {victimStillHeard: 42});
    await until(() => A.got.some(g => g.body?.victimStillHeard === 42), "victim peer stays unthrottled after attacker forged-id flood");
  }

  // 2d. RB02: serialized sendSignal() keeps SDP offer seq < ICE candidate seq even when SDP encryption is slower.
  {
    T.registerSuite("v5-slow-sdp-sig", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      return {
        ...base, id: "v5-slow-sdp-sig",
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        async sealSignal(body, toCid) {
          await tick(body.sdp ? 35 : 1);
          return base.sealSignal(body, toCid);
        }
      };
    });
    const rSig = fakeRelay(), rtcSig = fakeRTC();
    const origSetLocal = rtcSig.RTCPeerConnection.prototype.setLocalDescription;
    rtcSig.RTCPeerConnection.prototype.setLocalDescription = async function(d) {
      await origSetLocal.call(this, d);
      if (d.type === "offer") setImmediate(() => this.onicecandidate?.({candidate: {candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host", sdpMid: "0"}}));
    };
    const S1 = editor("S1", rSig, rtcSig, {salt, suite: "v5-slow-sdp-sig"});
    const S2 = editor("S2", rSig, rtcSig, {salt, suite: "v5-slow-sdp-sig"});
    const s1 = await S1.connect(roomKey);
    await until(() => s1.state === "open", "S1 open");
    const s2 = await S2.connect(roomKey);
    await until(() => s1.paths().get(s2.peer) === "direct" && s2.paths().get(s1.peer) === "direct", "serialized sendSignal delivers SDP offer ahead of faster ICE candidate");
    await until(() => rSig.log.filter(l => l.m?.t === "sig" && l.from === s2.connectionId()).length >= 2, "both offer and candidate signals sent");
    const sigLogs = rSig.log.filter(l => l.m?.t === "sig" && l.from === s2.connectionId());
    const decodedSigs = [];
    for (const l of sigLogs) decodedSigs.push(await T.open(keys, l.m.d, "sig|"));
    const offerIdx = decodedSigs.findIndex(x => x.sdp?.type === "offer");
    const candIdx = decodedSigs.findIndex(x => !!x.c);
    assert.ok(offerIdx >= 0 && candIdx > offerIdx, "SDP offer sent before ICE candidate on wire");
    assert.ok(decodedSigs[offerIdx].seq < decodedSigs[candIdx].seq, "SDP offer seq < ICE candidate seq");
    s1.close(); s2.close();
  }

  // Departed cid replay: after B leaves, replaying B's old (cid, epoch) proof is rejected.
  const oldBCid = b.connectionId(), oldBProof = b.proof;
  b.close();
  await until(() => A.states.some(([s, d]) => s === "left" && d.peer === b.peer), "B left");
  const badAfterLeave = a.stats.bad;
  // Simulate relay delivering B's old proof from oldBCid after departure.
  const aSock = relay.sockets.get(a.connectionId());
  aSock.onmessage({data: JSON.stringify({t: "m", from: oldBCid, d: await T.seal(keys, {p: b.peer, s: 999902, t: "id", b: oldBProof})})});
  await tick(50);
  assert.ok(a.stats.bad > badAfterLeave, "departed cid proof replay is rejected");
  assert.ok(!a.paths().has(b.peer), "departed peer is not re-bound");
  a.close(); M.close();

  // 3. Barrier ordering: direct DataChannel frames arriving before the relay "path" marker are held and
  // released ahead of subsequent frames in strict arrival order once the "path" marker arrives.
  const relay2 = fakeRelay(), rtc2 = fakeRTC();
  let releasePath = null, cConn = null;
  relay2.delay = (ws, obj, deliver) => {
    if (obj.t === "m" && cConn && obj.from === cConn && ws.id !== cConn && !releasePath && rtc2.all.some(pc => pc.dc?.readyState === "open")) {
      // Hold C's relay "path" marker headed to D.
      releasePath = deliver;
      return true;
    }
    return false;
  };
  const C = editor("C", relay2, rtc2, {salt}), D = editor("D", relay2, rtc2, {salt});
  const c = await C.connect(roomKey);
  await until(() => c.state === "open", "C open");
  cConn = c.connectionId();
  const d = await D.connect(roomKey);
  await until(() => releasePath !== null && c.paths().get(d.peer) === "direct", "C switched to direct while path marker is delayed at D");
  // Send 20 messages over the DataChannel while D has not yet received the relay "path" marker.
  for (let i = 0; i < 20; i++) c.send("ops", {order: i});
  await tick(50);
  assert.equal(D.got.filter(g => g.kind === "ops").length, 0, "D holds direct frames until the relay path marker arrives");
  // Now deliver the delayed "path" marker and immediately send 10 more messages.
  releasePath();
  for (let i = 20; i < 30; i++) c.send("ops", {order: i});
  await until(() => D.got.filter(g => g.kind === "ops").length === 30, "all 30 ordered messages delivered after barrier");
  assert.deepEqual(D.got.filter(g => g.kind === "ops").map(g => g.body.order), [...Array(30).keys()], "held frames released in strict order ahead of newer frames");
  c.close(); d.close();
}

// ---- Track B regressions: binary framing (op=0x2), PQ suite hook, accessPolicy gate ----
async function testBinaryPqAndAccessPolicy() {
  // 1. encodeBinaryFrame / decodeBinaryFrame unit checks
  const enc = new TextEncoder();
  const bc = T.encodeBinaryFrame({lane: T.constants.LANES.BULK, flags: T.constants.FLAGS.COMPRESSED, payload: new Uint8Array([1, 2, 3])});
  assert.equal(bc[0], T.constants.BIN_MAGIC);
  assert.equal(bc[1], T.constants.LANES.BULK);
  assert.equal(bc[2], T.constants.FLAGS.BROADCAST | T.constants.FLAGS.COMPRESSED);
  assert.equal(bc[3], 0);
  assert.deepEqual([...bc.subarray(4)], [1, 2, 3]);

  const uc = T.encodeBinaryFrame({lane: 1, to: ["c0000000000000001", "c0000000000000001", "bad cid", "c0000000000000002"], payload: new Uint8Array([9])});
  assert.equal(uc[2], T.constants.FLAGS.UNICAST_LIST);
  assert.equal(uc[3], 2, "deduplicates and skips invalid CIDs");
  assert.throws(() => T.encodeBinaryFrame({lane: 4, payload: new Uint8Array([1])}), /lane/);
  assert.throws(() => T.encodeBinaryFrame({lane: 1, to: ["bad cid"], payload: new Uint8Array([1])}), /recipients/);

  const sender = enc.encode("c0000000000000009");
  const incoming = new Uint8Array(4 + sender.byteLength + 2);
  incoming[0] = T.constants.BIN_MAGIC; incoming[1] = 2;
  incoming[2] = T.constants.FLAGS.HAS_SENDER | T.constants.FLAGS.COMPRESSED;
  incoming[3] = sender.byteLength;
  incoming.set(sender, 4); incoming.set([0xAA, 0xBB], 4 + sender.byteLength);
  const decoded = T.decodeBinaryFrame(incoming);
  assert.equal(decoded.lane, 2);
  assert.equal(decoded.flags, T.constants.FLAGS.HAS_SENDER | T.constants.FLAGS.COMPRESSED);
  assert.equal(decoded.from, "c0000000000000009");
  assert.deepEqual([...decoded.payload], [0xAA, 0xBB]);
  assert.equal(T.decodeBinaryFrame(new Uint8Array([0x00, 1, 0x04, 1, 65, 9])), null, "wrong magic rejected");
  assert.equal(T.decodeBinaryFrame(new Uint8Array([0x51, 1, 0x01, 1, 65, 9])), null, "missing HAS_SENDER rejected");

  // 2. PQ suite hook (registerSuite / createSuite + verified peerPubKey + binary Uint8Array ct +
  //    normalized peer-ID {to} + expectedSender + FLAG_COMPRESSED + binary frames)
  const pqEvents = [], sealCalls = [], openCalls = [];
  const initBytes = Uint8Array.from([0, 1, 2, 127, 128, 254, 255, 0x51, 0xDE, 0xAD]);
  const respBytes = Uint8Array.from([255, 254, 0, 42, 99, 0xBE, 0xEF, 0x01]);
  T.registerSuite("v6-test-pq", async ({roomKey, salt, persist}) => {
    const base = await T.createSuite({roomKey, salt, suite: "v5-aes256-ecdsa", persist});
    const pairwise = new Set();
    return {
      ...base,
      id: "v6-test-pq",
      binary: true,
      get seq() { return base.seq; },
      set seq(v) { base.seq = v; },
      async seal(env, opts = {}) {
        sealCalls.push({kind: env.t, to: opts.to, lane: opts.lane, compress: opts.compress});
        // Every non-null {to} passed to suite.seal() must be peer ID(s), never relay cid(s).
        if (opts.to !== null && opts.to !== undefined) {
          const list = Array.isArray(opts.to) ? opts.to : [opts.to];
          for (const targetPeer of list) assert.match(targetPeer, /^p[A-Za-z0-9_-]{22}$/, "seal {to} is normalized peerId, got " + targetPeer);
        }
        const bytes = new TextEncoder().encode(await base.seal(env, opts));
        if (opts.compress) return {wire: bytes, flags: T.constants.FLAGS.COMPRESSED};
        return bytes;
      },
      async open(wire, opts = {}) {
        openCalls.push({expectedSender: opts.expectedSender, flags: opts.meta?.flags ?? 0});
        const text = wire instanceof Uint8Array ? new TextDecoder().decode(wire) : wire;
        return base.open(text, opts);
      },
      async beginPairwise(who, pubKey) {
        assert.ok(pubKey instanceof Uint8Array && pubKey.length === 65, "beginPairwise receives verified 65-byte pubKey");
        pqEvents.push(["begin", base.peer, who, pubKey.length]);
        return initBytes;
      },
      async acceptPairwise(who, pubKey, ct) {
        assert.ok(pubKey instanceof Uint8Array && pubKey.length === 65, "acceptPairwise receives verified cached 65-byte pubKey");
        assert.ok(ct instanceof Uint8Array, "acceptPairwise receives binary Uint8Array ct");
        assert.deepEqual([...ct], [...initBytes], "init Uint8Array ct survives JSON pq control frame intact");
        pqEvents.push(["accept", base.peer, who, pubKey.length]);
        pairwise.add(who);
        return respBytes;
      },
      async finishPairwise(who, ct) {
        assert.ok(ct instanceof Uint8Array, "finishPairwise receives binary Uint8Array ct");
        assert.deepEqual([...ct], [...respBytes], "resp Uint8Array ct survives JSON pq control frame intact");
        pqEvents.push(["finish", base.peer, who]);
        pairwise.add(who);
      }
    };
  });

  const roomKey = T.newRoomKey(), salt = T.newSalt();
  const relay = fakeRelay({bin: true}), rtc = fakeRTC();
  const A = editor("A", relay, rtc, {salt, suite: "v6-test-pq"});
  const B = editor("B", relay, rtc, {salt, suite: "v6-test-pq"});
  const a = await A.connect(roomKey);
  await until(() => a.state === "open", "PQ A open");
  const b = await B.connect(roomKey);
  await until(() => a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "PQ direct channel");
  await until(() => pqEvents.some(e => e[0] === "finish"), "PQ pairwise handshake completes");
  assert.ok(relay.log.some(l => l.bin instanceof Uint8Array), "binary op=0x2 frames sent on bin-capable relay");
  assert.ok(pqEvents.some(e => e[0] === "begin") && pqEvents.some(e => e[0] === "accept") && pqEvents.some(e => e[0] === "finish"),
    "all three PQ pairwise hooks ran with verified pubKey & binary Uint8Array ct");
  assert.ok(sealCalls.some(c => c.kind === "pq" && typeof c.to === "string" && c.to.startsWith("p")), "pq control seal receives normalized peerId");
  assert.ok(openCalls.some(c => c.expectedSender === a.peer || c.expectedSender === b.peer), "suite.open receives expectedSender for bound peers");
  // Binary DataChannel single & fragmented frames (0x46 / 0x50 / 0x45)
  a.send("ops", {pq: "small"});
  a.send("snapshot", {pq: "X".repeat(150000)});
  await until(() => B.got.some(g => g.kind === "ops" && g.body.pq === "small") && B.got.some(g => g.kind === "snapshot"), "binary DC small + fragmented frames");
  assert.equal(B.got.find(g => g.kind === "snapshot").body.pq.length, 150000);
  a.close(); b.close();

  // Verify FLAG_COMPRESSED (0x08) propagates through suite.seal() -> encodeBinaryFrame() -> relay -> meta.flags on receiver.
  const relayComp = fakeRelay({bin: true});
  const C1 = editor("C1", relayComp, null, {salt, suite: "v6-test-pq", RTCPeerConnection: null, path: "relay"});
  const C2 = editor("C2", relayComp, null, {salt, suite: "v6-test-pq", RTCPeerConnection: null, path: "relay"});
  const c1 = await C1.connect(roomKey), c2 = await C2.connect(roomKey);
  await until(() => c1.paths().has(c2.peer) && c2.paths().has(c1.peer), "relay-only PQ peers bound");
  openCalls.length = 0;
  c1.send("ops", {to: c2.peer, compressedCheck: true});
  await until(() => C2.got.some(g => g.body?.compressedCheck === true), "compressed binary frame delivered over relay");
  assert.ok(relayComp.log.some(l => l.bin instanceof Uint8Array && (l.bin[2] & T.constants.FLAGS.COMPRESSED) !== 0),
    "encodeBinaryFrame sets FLAG_COMPRESSED (0x08) from suite.seal()");
  assert.ok(openCalls.some(c => c.expectedSender === c1.peer && (c.flags & T.constants.FLAGS.COMPRESSED) !== 0),
    "receiver passes expectedSender and FLAG_COMPRESSED in meta.flags to suite.open()");
  c1.close(); c2.close();

  // 2b. RB02/RB03: FLAG_COMPRESSED + lane survive WebRTC DataChannel (0x46/0x50/0x45) AND non-binary relay fallback.
  {
    const dcOpens = [];
    T.registerSuite("v6-dc-flags", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      return {
        ...base, id: "v6-dc-flags", binary: true, priorityLanes: true,
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        async seal(env, opts = {}) {
          const bytes = new TextEncoder().encode(await base.seal(env, opts));
          return opts.compress ? {wire: bytes, flags: T.constants.FLAGS.COMPRESSED} : bytes;
        },
        async open(wire, opts = {}) {
          assert.ok(wire instanceof Uint8Array, "binary suite.open always receives Uint8Array");
          dcOpens.push({lane: opts.meta?.lane ?? null, flags: opts.meta?.flags ?? 0, size: wire.byteLength});
          return base.open(new TextDecoder().decode(wire), opts);
        }
      };
    });
    const rDc = fakeRelay({bin: true}), rtcDc = fakeRTC();
    const D1 = editor("D1", rDc, rtcDc, {salt, suite: "v6-dc-flags"});
    const D2 = editor("D2", rDc, rtcDc, {salt, suite: "v6-dc-flags"});
    const d1 = await D1.connect(roomKey), d2 = await D2.connect(roomKey);
    await until(() => d1.paths().get(d2.peer) === "direct" && d2.paths().get(d1.peer) === "direct", "binary flags DC open");
    dcOpens.length = 0;
    d1.send("ops", {smallDcFlag: true});
    d1.send("snapshot", {bigDcFlag: "Z".repeat(120000)});
    await until(() => D2.got.some(g => g.body?.smallDcFlag) && D2.got.some(g => g.body?.bigDcFlag), "DC binary single + fragmented frames");
    assert.ok(dcOpens.some(x => x.lane === T.constants.LANES.INTERACTIVE && (x.flags & T.constants.FLAGS.COMPRESSED) !== 0), "DC single 0x46 preserves lane & FLAG_COMPRESSED");
    assert.ok(dcOpens.some(x => x.lane === T.constants.LANES.BULK && (x.flags & T.constants.FLAGS.COMPRESSED) !== 0), "DC fragmented 0x50/0x45 preserves lane & FLAG_COMPRESSED");
    d1.close(); d2.close();

    // Non-binary relay fallback (bin: false): b1:<lane>:<flags>:<b64> inside m.d survives legacy relays that strip extra fields.
    const rFb = fakeRelay({bin: false});
    const F1 = editor("F1", rFb, null, {salt, suite: "v6-dc-flags", RTCPeerConnection: null, path: "relay"});
    const F2 = editor("F2", rFb, null, {salt, suite: "v6-dc-flags", RTCPeerConnection: null, path: "relay"});
    const f1 = await F1.connect(roomKey), f2 = await F2.connect(roomKey);
    await until(() => f1.paths().has(f2.peer) && f2.paths().has(f1.peer), "non-binary relay fallback peers bound");
    dcOpens.length = 0;
    f1.send("ops", {fallbackFlag: true});
    f1.send("snapshot", {fallbackBulk: true});
    await until(() => F2.got.some(g => g.body?.fallbackFlag) && F2.got.some(g => g.body?.fallbackBulk), "non-binary relay fallback delivered");
    const fbFrames = rFb.log.filter(l => l.from === f1.connectionId() && l.m?.t === "m");
    assert.ok(fbFrames.length > 0 && fbFrames.every(l => typeof l.m.d === "string" && l.m.d.startsWith("b1:") && !("b" in l.m) && !("l" in l.m) && !("f" in l.m)),
      "non-binary fallback packs lane/flags inside m.d (b1:) with no extra outer fields");
    assert.ok(dcOpens.some(x => x.lane === T.constants.LANES.INTERACTIVE && (x.flags & T.constants.FLAGS.COMPRESSED) !== 0), "non-binary relay fallback preserves Uint8Array, interactive lane, and FLAG_COMPRESSED");
    assert.ok(dcOpens.some(x => x.lane === T.constants.LANES.BULK && (x.flags & T.constants.FLAGS.COMPRESSED) !== 0), "non-binary relay fallback preserves Uint8Array, bulk lane, and FLAG_COMPRESSED");
    f1.close(); f2.close();

    // RB02/RB03: Priority-lane "path" barrier must use LANE_BULK so it never overtakes queued relay bulk frames.
    const rBar = fakeRelay({bin: true}), rtcBar = fakeRTC();
    const heldSigs = [];
    let holdSigs = true;
    rBar.delay = (ws, obj, deliver) => {
      if (holdSigs && obj.t === "sig") { heldSigs.push(deliver); return true; }
      return false;
    };
    const B1 = editor("B1", rBar, rtcBar, {salt, suite: "v6-dc-flags"});
    const B2 = editor("B2", rBar, rtcBar, {salt, suite: "v6-dc-flags"});
    const b1 = await B1.connect(roomKey), b2 = await B2.connect(roomKey);
    await until(() => b1.paths().has(b2.peer) && b2.paths().has(b1.peer), "priority barrier peers bound over relay");
    const b1Sock = rBar.sockets.get(b1.connectionId());
    // Backpressure B1's relay socket so bulk snapshot #1 sits in relayQueues[3] when dc.onopen enqueues "path".
    b1Sock.bufferedAmount = 4 * T.constants.CHUNK;
    const logBeforeBar = rBar.log.length;
    await b1.send("snapshot", {barSeq: 1});
    holdSigs = false;
    for (const deliver of heldSigs.splice(0)) deliver();
    await until(() => b1.paths().get(b2.peer) === "direct", "B1 switched to direct while relayQueues[3] holds bulk #1 and path");
    // Send bulk snapshot #2 over the newly-opened direct DataChannel (held at B2 behind the barrier).
    await b1.send("snapshot", {barSeq: 2});
    // Release relay backpressure so relayQueues drains in priority order.
    b1Sock.bufferedAmount = 0;
    await until(() => B2.got.filter(g => g.kind === "snapshot").length === 2, "both bulk snapshots delivered in order across path switch");
    assert.deepEqual(B2.got.filter(g => g.kind === "snapshot").map(g => g.body.barSeq), [1, 2], "queued relay lane 3 bulk frame is not overtaken or dropped by path barrier");
    assert.equal(b2.stats.dropped, 0, "no bulk frames dropped as replays");
    const b1RelayBins = rBar.log.slice(logBeforeBar).filter(l => l.from === b1.connectionId() && l.bin instanceof Uint8Array);
    assert.ok(b1RelayBins.length >= 2 && b1RelayBins[0].bin[1] === T.constants.LANES.BULK && b1RelayBins[1].bin[1] === T.constants.LANES.BULK,
      "both queued bulk snapshot and path marker travel on LANE_BULK (3)");
    // RB03: Empty 0x50 binary continuation frame on DataChannel closes the link cleanly (OOM DoS guard).
    const b2Pc = rtcBar.all.find(pc => pc.owner === "B2" && pc.dc?.readyState === "open");
    assert.ok(b2Pc, "B2 has open binary DataChannel");
    b2Pc.dc.onmessage({data: new Uint8Array([0x50])});
    await until(() => b2.paths().get(b1.peer) === "relay" && b2Pc.dc.readyState === "closed", "empty 0x50 continuation closes binary DataChannel cleanly");
    b1.close(); b2.close();

    // RB03: Empty "P" text continuation frame on DataChannel closes the link cleanly (OOM DoS guard).
    const rTxt = fakeRelay(), rtcTxt = fakeRTC();
    const T1 = editor("T1", rTxt, rtcTxt, {salt}), T2 = editor("T2", rTxt, rtcTxt, {salt});
    const t1 = await T1.connect(roomKey), t2 = await T2.connect(roomKey);
    await until(() => t1.paths().get(t2.peer) === "direct" && t2.paths().get(t1.peer) === "direct", "text DC open");
    const t2Pc = rtcTxt.all.find(pc => pc.owner === "T2" && pc.dc?.readyState === "open");
    t2Pc.dc.onmessage({data: "P"});
    await until(() => t2.paths().get(t1.peer) === "relay" && t2Pc.dc.readyState === "closed", "empty 'P' continuation closes text DataChannel cleanly");
    t1.close(); t2.close();
  }

  // 2c. RB02/RB03: transport-owned proofEpoch reconnect for suites WITHOUT nextProofEpoch() (including pre-initialized proofEpoch >= 1).
  {
    const signedEpochs = [], preInitEpochs = [];
    T.registerSuite("v6-no-nextepoch", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      const s = {
        id: "v6-no-nextepoch", protocol: base.protocol, binary: false, room: base.room, auth: base.auth, peer: base.peer,
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        async signProof(cid, epoch) { signedEpochs.push(epoch); return base.signProof(cid, epoch); },
        verifyProof: base.verifyProof, seal: base.seal, open: base.open,
        sealSignal: base.sealSignal, openSignal: base.openSignal, dispose: base.dispose
      };
      assert.equal(s.nextProofEpoch, undefined);
      return s;
    });
    T.registerSuite("v6-preinit-epoch", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      return {
        id: "v6-preinit-epoch", protocol: base.protocol, binary: false, room: base.room, auth: base.auth, peer: base.peer,
        proofEpoch: 5,
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        async signProof(cid, epoch) { preInitEpochs.push(epoch); return base.signProof(cid, epoch); },
        verifyProof: base.verifyProof, seal: base.seal, open: base.open,
        sealSignal: base.sealSignal, openSignal: base.openSignal, dispose: base.dispose
      };
    });
    const rEp = fakeRelay({bin: true});
    const E1 = editor("E1", rEp, null, {salt, suite: "v6-no-nextepoch", RTCPeerConnection: null, path: "relay", beat: 100});
    const E2 = editor("E2", rEp, null, {salt, suite: "v6-no-nextepoch", RTCPeerConnection: null, path: "relay", beat: 100});
    const e1 = await E1.connect(roomKey), e2 = await E2.connect(roomKey);
    await until(() => e1.paths().has(e2.peer) && e2.paths().has(e1.peer), "no-nextProofEpoch peers bound");
    signedEpochs.length = 0;
    rEp.cut(e1.connectionId());
    await until(() => !e1.joined(), "E1 lost relay");
    e1.wake();
    await until(() => e1.joined() && signedEpochs.some(ep => ep >= 2), "E1 reconnected with incremented proofEpoch");
    e1.send("ops", {afterReconnect: true});
    await until(() => E2.got.some(g => g.body?.afterReconnect), "E2 accepted E1 after proofEpoch reconnect");
    e1.close(); e2.close();

    // Pre-initialized proofEpoch: 5 must emit 6 on first connect, then 7 on reconnect.
    const rPre = fakeRelay({bin: true});
    const E3 = editor("E3", rPre, null, {salt, suite: "v6-preinit-epoch", RTCPeerConnection: null, path: "relay", beat: 100});
    const e3 = await E3.connect(roomKey);
    await until(() => e3.joined() && preInitEpochs.length >= 1, "E3 initial pre-initialized proofEpoch");
    assert.equal(preInitEpochs[0], 6, "pre-initialized proofEpoch: 5 advances to 6 on first connect");
    rPre.cut(e3.connectionId());
    await until(() => !e3.joined(), "E3 lost relay");
    e3.wake();
    await until(() => e3.joined() && preInitEpochs.length >= 2, "E3 reconnected with next proofEpoch");
    assert.deepEqual(preInitEpochs.slice(0, 2), [6, 7], "pre-initialized proofEpoch emits 6 then 7");
    e3.close();
  }

  // 2d. RB02/RB03: per-lane seq independence, synchronous sendControl() in onPeerBound, real isReady(who) gating,
  //     early pq frame before id binds (R1-M2), and notifyBound abort cleanup.
  {
    const hooks = {bound: [], left: [], control: [], readyGated: 0, peersDuringBound: []};
    const sealedLanes = [];
    let holdReadyForPeer = null, releaseP2Ready = null, p2HeldReadyAck = false;
    T.registerSuite("v6-lifecycle-lanes", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      const readySet = new Set();
      let ctx = null;
      return {
        ...base, id: "v6-lifecycle-lanes", binary: true, priorityLanes: true,
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        attach(c) { ctx = c; },
        isReady(who) { return readySet.has(who); },
        async onPeerBound(who) {
          hooks.bound.push([base.peer, who]);
          hooks.peersDuringBound.push(ctx.peers().includes(who));
          // Call sendControl synchronously inside onPeerBound (no setImmediate workaround).
          ctx.sendControl({kind: "ready-ack"}, who);
        },
        async onControl(who, body) {
          hooks.control.push([base.peer, who, body.kind]);
          if (body?.kind === "ready-ack") {
            if (holdReadyForPeer && base.peer === holdReadyForPeer) {
              p2HeldReadyAck = true;
              releaseP2Ready = async () => { readySet.add(who); await ctx.onPeerReady(who); };
              return;
            }
            readySet.add(who); await ctx.onPeerReady(who);
          }
        },
        onPeerLeft(who) { readySet.delete(who); hooks.left.push([base.peer, who]); },
        async seal(env, opts = {}) {
          sealedLanes.push({t: env.t, l: env.l, s: env.s});
          return new TextEncoder().encode(await base.seal(env, opts));
        },
        async open(wire, opts = {}) {
          if (opts.expectedSender && !readySet.has(opts.expectedSender) && opts.meta?.lane !== T.constants.LANES.CONTROL) hooks.readyGated++;
          return base.open(wire instanceof Uint8Array ? new TextDecoder().decode(wire) : wire, opts);
        }
      };
    });
    const rPq = fakeRelay({bin: true});
    const P1 = editor("P1", rPq, null, {salt, suite: "v6-lifecycle-lanes", RTCPeerConnection: null, path: "relay"});
    const P2 = editor("P2", rPq, null, {salt, suite: "v6-lifecycle-lanes", RTCPeerConnection: null, path: "relay"});
    const p1 = await P1.connect(roomKey);
    await until(() => p1.state === "open", "P1 open");
    // Hold ready-ack on P2 so we can send an ops frame from P1 while !isReady(p1.peer) on P2.
    const origCreate = T.createSuite;
    const p2Suite = await origCreate({roomKey, salt, suite: "v6-lifecycle-lanes"});
    holdReadyForPeer = p2Suite.peer;
    const p2 = await T.connect({url: "wss://relay.test", roomKey, salt, cryptoSuite: p2Suite, WebSocket: rPq.WebSocket,
      RTCPeerConnection: null, path: "relay",
      onMessage: (kind, body, from, info) => P2.got.push({kind, body, from, host: info.host}),
      onState: (s, d) => P2.states.push([s, d])});
    await until(() => p2HeldReadyAck && p1.paths().has(p2.peer) && p2.paths().has(p1.peer), "P2 bound P1 with ready-ack held");
    assert.ok(hooks.peersDuringBound.length >= 2 && hooks.peersDuringBound.every(Boolean), "ctx.peers() includes peer during onPeerBound");
    // Send ops while !isReady(p1.peer) on P2: P2 must neither decrypt nor deliver it yet.
    p1.send("ops", {gatedBeforeReady: true});
    await tick(40);
    assert.equal(hooks.readyGated, 0, "non-control ops frame is not decrypted while !isReady(who)");
    assert.ok(!P2.got.some(g => g.body?.gatedBeforeReady), "non-control ops frame is not delivered before onPeerReady");
    // Complete readiness on P2: queued ops frame must flush and deliver cleanly.
    await releaseP2Ready();
    await until(() => P2.got.some(g => g.body?.gatedBeforeReady), "queued ops frame flushes and delivers on onPeerReady");
    assert.equal(hooks.readyGated, 0, "non-control frames are never decrypted before isReady(who)");
    // Send several interactive edits (lane 1, seq 1..3) then a bulk snapshot (lane 3, seq 1): per-lane seq must not drop lane 3 seq=1!
    sealedLanes.length = 0;
    p1.send("ops", {n: 1}); p1.send("ops", {n: 2}); p1.send("ops", {n: 3});
    p1.send("snapshot", {bulkAfterInteractive: true});
    await until(() => P2.got.filter(g => g.kind === "ops" && g.body?.n != null).length === 3 && P2.got.some(g => g.body?.bulkAfterInteractive), "per-lane seq delivers lane 3 s=1 after lane 1 s=1..3");
    assert.ok(sealedLanes.some(x => x.t === "ops" && x.l === 1 && x.s === 4), "interactive lane increments independently");
    assert.ok(sealedLanes.some(x => x.t === "snapshot" && x.l === 3 && x.s === 1), "bulk lane starts at seq 1 independently");
    p2.close();
    await until(() => hooks.left.some(([me, who]) => me === p1.peer && who === p2.peer), "onPeerLeft fires when peer disconnects");
    p1.close();

    // R1-M2 regression: pq control frame arriving BEFORE id binds must not deadlock pairwise handshake.
    const earlyReady = new Set();
    T.registerSuite("v6-early-pq", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      const readySet = new Set();
      let ctx = null;
      return {
        ...base, id: "v6-early-pq", binary: true, priorityLanes: true,
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        attach(c) { ctx = c; },
        isReady(who) { return readySet.has(who); },
        async onPeerBound(who) { ctx.sendControl({kind: "pq-handshake"}, who); },
        async onControl(who, body) {
          if (body?.kind === "pq-handshake") { readySet.add(who); earlyReady.add(base.peer + "<-" + who); }
        },
        onPeerLeft(who) { readySet.delete(who); },
        async seal(env, opts = {}) { return new TextEncoder().encode(await base.seal(env, opts)); },
        async open(wire, opts = {}) { return base.open(wire instanceof Uint8Array ? new TextDecoder().decode(wire) : wire, opts); }
      };
    });
    const rEarly = fakeRelay({bin: true});
    const Q1 = editor("Q1", rEarly, null, {salt, suite: "v6-early-pq", RTCPeerConnection: null, path: "relay"});
    const Q2 = editor("Q2", rEarly, null, {salt, suite: "v6-early-pq", RTCPeerConnection: null, path: "relay"});
    const q1 = await Q1.connect(roomKey);
    await until(() => q1.state === "open", "Q1 open");
    let heldQ1Id = null, q2EarlyControlSeen = false;
    rEarly.delayBin = (ws, bytes, _meta, deliver) => {
      if (ws.id === q1.connectionId()) return false;
      // Hold Q1's first binary frame (id proof) to Q2; let subsequent pq control & data frames arrive first!
      if (!heldQ1Id && bytes[1] === T.constants.LANES.CONTROL) { heldQ1Id = deliver; return true; }
      if (heldQ1Id && bytes[1] === T.constants.LANES.CONTROL) q2EarlyControlSeen = true;
      return false;
    };
    const q2 = await Q2.connect(roomKey);
    await until(() => heldQ1Id !== null && q2EarlyControlSeen && q1.paths().has(q2.peer), "Q2 received pq control frame before Q1 id bound");
    q1.send("ops", {deliveredAfterEarlyPq: true});
    await tick(30);
    assert.ok(!q2.paths().has(q1.peer), "Q1 not yet bound on Q2 while id is held");
    assert.equal(Q2.got.length, 0, "data held until id + pq complete");
    // Release Q1's id frame: bind() must drain queued pq control frame without deadlock and flush data.
    heldQ1Id();
    await until(() => earlyReady.has(q2.peer + "<-" + q1.peer) && Q2.got.some(g => g.body?.deliveredAfterEarlyPq), "early pq before id completes without deadlock and delivers ops");
    assert.ok(Q2.states.some(([s, d]) => s === "peers" && d?.peers >= 1), "Q2 emits peers once early pq completes");
    q1.close(); q2.close();

    // notifyBound abort cleanup: if a peer disconnects while onPeerBound is awaiting, peerPubKey is cleaned up and onPeerLeft fires.
    let resumeBound = null, boundTarget = null, abortCtx = null;
    const abortLeft = [];
    T.registerSuite("v6-abort-bound", async ({roomKey: rk, salt: st, persist}) => {
      const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
      return {
        ...base, id: "v6-abort-bound",
        get seq() { return base.seq; }, set seq(v) { base.seq = v; },
        attach(c) { abortCtx = c; },
        async onPeerBound(who) {
          boundTarget = who;
          await new Promise(r => { resumeBound = r; });
        },
        onPeerLeft(who) { abortLeft.push(who); }
      };
    });
    const rAb = fakeRelay();
    const A1 = editor("A1", rAb, null, {salt, suite: "v6-abort-bound", RTCPeerConnection: null, path: "relay"});
    const A2 = editor("A2", rAb, null, {salt, RTCPeerConnection: null, path: "relay"});
    const a1 = await A1.connect(roomKey);
    await until(() => a1.state === "open", "A1 open");
    const a2 = await A2.connect(roomKey);
    await until(() => boundTarget === a2.peer && typeof resumeBound === "function", "A1 entered onPeerBound for A2");
    assert.ok(abortCtx.peerKey(a2.peer) instanceof Uint8Array, "peerPubKey populated during onPeerBound");
    a2.close();
    await tick(30);
    resumeBound();
    await until(() => abortLeft.includes(a2.peer), "onPeerLeft fires when notifyBound aborts after peer disconnect");
    assert.equal(abortLeft.filter(p => p === a2.peer).length, 1, "onPeerLeft fires exactly once on notifyBound abort");
    assert.equal(abortCtx.peerKey(a2.peer), null, "peerPubKey is cleaned up when notifyBound aborts");
    a1.close();
  }

  // 3. Access policy gate on dial & peer admission
  await assert.rejects(
    T.connect({url: "wss://blocked.example.org", roomKey, salt, accessPolicy: {checkDial: () => ({allowed: false, reason: "Blocked by test policy."})}}),
    /Blocked by test policy/, "accessPolicy blocks outbound dial"
  );
  const relayP = fakeRelay();
  const Host = editor("Host", relayP, null, {salt, RTCPeerConnection: null, path: "relay", allowPeer: () => ({allowed: false, reason: "Not on allowlist"})});
  const Guest = editor("Guest", relayP, null, {salt, RTCPeerConnection: null, path: "relay"});
  const h = await Host.connect(roomKey);
  await until(() => h.state === "open", "Host open");
  const g = await Guest.connect(roomKey);
  await until(() => Host.states.some(([s, d]) => s === "peerDenied" && d.peer === g.peer), "denied peer emits peerDenied");
  g.send("ops", {shouldNotArrive: true});
  await tick(40);
  assert.ok(!h.paths().has(g.peer), "denied peer is never bound");
  assert.equal(Host.got.length, 0, "denied peer's messages are dropped");
  assert.ok(!relayP.log.some(l => l.m?.t === "attest"), "denied peer is never attested for TURN");
  h.close(); g.close();

  // 4. R1-M1 regression: transient 1008 dial failure on reconnect must NOT kill an established session,
  //    while initial (!everJoined) 1008 dial failures and explicit relay {t:"error"} refusals remain permanent.
  {
    const rRec = fakeRelay({bin: true});
    let mode = "fail1008", failed1008Count = 0;
    class FlakyCarrier {
      constructor(url) {
        this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob";
        this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
        this.inner = null;
        if (mode === "fail1008") {
          setImmediate(() => {
            if (this.readyState === 3) return;
            failed1008Count++;
            this.readyState = 3;
            this.onerror?.({message: "transient ssh dial error"});
            this.onclose?.({code: 1008, reason: "transient ssh dial error"});
          });
        } else if (mode === "refuseRelay") {
          setImmediate(() => {
            if (this.readyState === 3) return;
            this.readyState = 1;
            this.onopen?.();
          });
        } else {
          const inner = this.inner = new rRec.WebSocket(url);
          inner.onopen = () => { this.readyState = 1; this.onopen?.(); };
          inner.onmessage = ev => this.onmessage?.(ev);
          inner.onclose = ev => { this.readyState = 3; this.onclose?.(ev); };
          inner.onerror = ev => this.onerror?.(ev);
        }
      }
      send(data) {
        if (this.readyState !== 1) return;
        if (this.inner) { this.inner.binaryType = this.binaryType; this.inner.send(data); return; }
        if (mode === "refuseRelay") {
          setImmediate(() => {
            if (this.readyState !== 1) return;
            this.onmessage?.({data: JSON.stringify({t: "error", e: "Room was closed by host."})});
            this.readyState = 3;
            this.onclose?.({code: 1000});
          });
        }
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        if (this.inner) this.inner.close();
        else setImmediate(() => this.onclose?.({}));
      }
    }

    // Initial dial (!everJoined) closing with 1008 still fails permanently.
    const initStates = [];
    const initT = await T.connect({url: "wss://relay.test", roomKey, salt, WebSocket: FlakyCarrier,
      RTCPeerConnection: null, path: "relay", beat: 60, onMessage() {}, onState: (s, d) => initStates.push([s, d])});
    await until(() => initStates.some(([s, d]) => s === "error" && /transient ssh/.test(d)), "initial 1008 dial failure surfaces permanent error");
    assert.equal(initT.state, "error");
    initT.close();

    // Established session (everJoined === true) stays offline across transient 1008 reconnect failure and recovers.
    mode = "ok"; failed1008Count = 0;
    const R1 = editor("R1", {WebSocket: FlakyCarrier}, null, {salt, RTCPeerConnection: null, path: "relay", beat: 60});
    const R2 = editor("R2", rRec, null, {salt, RTCPeerConnection: null, path: "relay", beat: 60});
    const r1 = await R1.connect(roomKey), r2 = await R2.connect(roomKey);
    await until(() => r1.joined() && r1.paths().has(r2.peer) && r2.paths().has(r1.peer), "established session bound");
    mode = "fail1008";
    rRec.cut(r1.connectionId());
    await until(() => r1.state === "offline" && failed1008Count >= 1, "reconnect hit transient 1008 while offline");
    await tick(30);
    assert.equal(r1.state, "offline", "established session stays offline after transient 1008 dial failure");
    assert.ok(!R1.states.some(([s]) => s === "error"), "no permanent error emitted on transient reconnect 1008");
    mode = "ok";
    r1.wake();
    await until(() => r1.joined() && r1.state === "open", "established session reconnected cleanly");
    r1.send("ops", {survivedTransient1008: true});
    await until(() => R2.got.some(g => g.body?.survivedTransient1008), "messages deliver after recovering from transient 1008");

    // Explicit relay {t: "error"} during reconnect still terminates permanently.
    mode = "refuseRelay";
    rRec.cut(r1.connectionId());
    await until(() => R1.states.some(([s, d]) => s === "error" && /Room was closed/.test(d)), "explicit relay error on reconnect remains permanent");
    assert.equal(r1.state, "error");
    r1.close(); r2.close();
  }
}

async function testV6TransportRegressions() {
  const PQ_SUITE = T.constants.PQ_SUITE, LEGACY_SUITE = T.constants.LEGACY_SUITE;
  const enc = new TextEncoder();

  // 1. resolveSuite & protocol/suite constants + t.rawFraming
  assert.equal(PQ_SUITE, "v6-mlkem768-mldsa65");
  assert.equal(LEGACY_SUITE, "v5-aes256-ecdsa");
  assert.equal(T.constants.PQ_PROTOCOL, 6);
  assert.equal(T.constants.UPGRADE_MESSAGE, "Update Waffle to join this session.");
  assert.equal(T.resolveSuite({protocol: 6}), PQ_SUITE);
  assert.equal(T.resolveSuite({protocol: 5}), LEGACY_SUITE);
  assert.equal(T.resolveSuite({suite: PQ_SUITE}), PQ_SUITE);
  assert.equal(T.resolveSuite({suite: LEGACY_SUITE}), LEGACY_SUITE);
  assert.equal(T.resolveSuite({}, PQ_SUITE), PQ_SUITE);
  assert.equal(T.resolveSuite({}), LEGACY_SUITE);
  assert.throws(() => T.resolveSuite({protocol: 7}), /Update Waffle to join this session\./);
  assert.throws(() => T.resolveSuite({protocol: 99}), /Update Waffle to join this session\./);
  for (const oldProto of [1, 2, 3, 4]) {
    assert.throws(() => T.resolveSuite({protocol: oldProto}), /older|unsupported|protocol/i, "resolveSuite rejects protocol " + oldProto);
  }

  // 2. t.rawFraming, t.sendBinary validation, and t.send({encoded, precompressed} / {json})
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt(), relay = fakeRelay({bin: true});
    const V5 = editor("V5", relay, null, {salt, suite: LEGACY_SUITE, RTCPeerConnection: null, path: "relay"});
    const V5B = editor("V5B", relay, null, {salt, suite: LEGACY_SUITE, RTCPeerConnection: null, path: "relay"});
    const [v5, v5b] = await Promise.all([V5.connect(roomKey), V5B.connect(roomKey)]);
    await until(() => v5.state === "open" && v5b.state === "open" && V5.states.some(([s, d]) => s === "peers" && d?.peers === 1) && V5B.states.some(([s, d]) => s === "peers" && d?.peers === 1), "v5 pair open", 10000);
    assert.equal(v5.rawFraming, false, "v5 transport exposes rawFraming === false");
    assert.throws(() => v5.sendBinary("ops", new Uint8Array(4)), /rawFraming/i, "v5 sendBinary rejected");
    const v5JsonObj = {fromOpts: true, pad: "x".repeat(T.constants.CHUNK)};
    await v5.send("ops", {fromBody: true}, {json: JSON.stringify(v5JsonObj)});
    await until(() => V5B.got.some(g => g.kind === "ops"), "v5 t.send({json}) delivers");
    assert.deepEqual(V5B.got.find(g => g.kind === "ops").body, v5JsonObj, "v5 t.send({json}) uses opts.json instead of body");
    v5.close(); v5b.close();

    const r6 = fakeRelay({bin: true});
    const A = editor("A", r6, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const B = editor("B", r6, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const a = await A.connect(roomKey), b = await B.connect(roomKey);
    await until(() => a.paths().has(b.peer) && b.paths().has(a.peer) && A.states.some(([s, d]) => s === "peers" && d?.peers === 1) && B.states.some(([s, d]) => s === "peers" && d?.peers === 1), "v6 pair ready", 10000);
    assert.equal(a.rawFraming, true, "v6 transport exposes rawFraming === true");
    assert.throws(() => a.sendBinary("bogus", new Uint8Array(4)), /Unknown message kind/);
    assert.throws(() => a.sendBinary("chunk", new Uint8Array(4)), /Unknown message kind/);
    assert.throws(() => a.sendBinary("ops", "not-bytes"), /Uint8Array/);
    assert.throws(() => a.sendBinary("ops", new Uint8Array(a.maxBody + 1)), /too large/);

    // t.send with {json}, {encoded, precompressed}, and precompressed rejection on NO_COMPRESS kind
    assert.throws(() => a.send("bye", {}, {precompressed: true, encoded: new Uint8Array(4)}), /precompressed|compress/i, "v6 rejects precompressed on NO_COMPRESS kind");
    const jsonObj = {to: b.peer, viaJsonOpt: "ok", pad: "x".repeat(1500)};
    await a.send("ops", jsonObj, {json: JSON.stringify(jsonObj)});
    await until(() => B.got.some(g => g.body?.viaJsonOpt === "ok"), "t.send({json}) delivers");
    const preObj = {to: b.peer, viaPrecomp: "ok", items: Array.from({length: 80}, (_, i) => ({id: "p" + i, x: i}))};
    const preBytes = await D.compress(enc.encode(JSON.stringify(preObj)));
    await a.send("snapshot", preObj, {encoded: preBytes, precompressed: true});
    await until(() => B.got.some(g => g.body?.viaPrecomp === "ok"), "t.send({encoded, precompressed}) delivers");
    assert.deepEqual(B.got.find(g => g.body?.viaPrecomp === "ok").body, preObj);
    assert.deepEqual([a.stats.bad, b.stats.bad], [0, 0]);
    a.close(); b.close();
  }

  // 3. binChunk stale-transfer eviction on retry (P0-1 wedge regression)
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt(), relay = fakeRelay({bin: true});
    const [suiteA, suiteB] = await Promise.all([
      T.createSuite({roomKey, salt, suite: PQ_SUITE}),
      T.createSuite({roomKey, salt, suite: PQ_SUITE})
    ]);
    const gotB = [], statesA = [], statesB = [];
    const a = await T.connect({url: "wss://relay.test", roomKey, salt, cryptoSuite: suiteA, WebSocket: relay.WebSocket, RTCPeerConnection: null, path: "relay", onMessage() {}, onState: (s, d) => statesA.push([s, d])});
    const b = await T.connect({url: "wss://relay.test", roomKey, salt, cryptoSuite: suiteB, WebSocket: relay.WebSocket, RTCPeerConnection: null, path: "relay", onMessage: (kind, body, from, info) => gotB.push({kind, body, from, info}), onState: (s, d) => statesB.push([s, d])});
    await until(() => statesA.some(([s, d]) => s === "peers" && d?.peers === 1) && statesB.some(([s, d]) => s === "peers" && d?.peers === 1), "binChunk eviction peers ready", 10000);

    const chunkSize = T.constants.BIN_CHUNK; // 256 KiB
    const staleTid = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const retryTid = Uint8Array.from([9, 10, 11, 12, 13, 14, 15, 16]);
    const staleSlice = new Uint8Array(chunkSize).fill(0xaa);
    let seq = 1000;
    // Inject 45 chunks (11.25 MiB) of an incomplete 60-chunk transfer (never finishes).
    for (let i = 0; i < 45; i++) {
      const inner = T.packChunkInner(++seq, staleTid, T.constants.KIND_ID.snapshot, T.constants.PAYLOAD_TYPES.BINARY, false, i, 60, staleSlice);
      const wire = await suiteA.sealRaw(inner, {lane: T.constants.LANES.BULK, to: b.peer, kind: "chunk"});
      relay.injectBin(a.connectionId(), b.connectionId(), T.constants.LANES.BULK, 0, wire);
    }
    // Inject a complete 45-chunk (11.25 MiB) retry transfer: combined 22.5 MiB > MAX_BIN_TOTAL_BYTES (20 MiB).
    // Stale transfer must be evicted so retry transfer completes cleanly with zero wedge!
    const retryPayload = new Uint8Array(45 * chunkSize);
    for (let i = 0; i < 45; i++) retryPayload[i * chunkSize] = (i + 1) & 0xff;
    for (let i = 0; i < 45; i++) {
      const slice = retryPayload.subarray(i * chunkSize, (i + 1) * chunkSize);
      const inner = T.packChunkInner(++seq, retryTid, T.constants.KIND_ID.snapshot, T.constants.PAYLOAD_TYPES.BINARY, false, i, 45, slice);
      const wire = await suiteA.sealRaw(inner, {lane: T.constants.LANES.BULK, to: b.peer, kind: "chunk"});
      relay.injectBin(a.connectionId(), b.connectionId(), T.constants.LANES.BULK, 0, wire);
    }
    await until(() => gotB.some(g => g.kind === "snapshot" && g.info?.binary === true), "retry transfer completes after evicting stale binChunk transfer", 10000);
    const delivered = gotB.find(g => g.kind === "snapshot" && g.info?.binary === true).body;
    assert.equal(delivered.byteLength, retryPayload.byteLength);
    assert.ok(bytesEqual(delivered, retryPayload), "evicted stale transfer left retry payload intact");
    assert.equal(b.stats.bad, 0, "stale eviction counted zero bad frames");
    a.close(); b.close();
  }

  // 4. fallBack clears partial binChunks + DC MAX_RAW_FRAME cap (single 0x46 and fragmented 0x50)
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt(), relay = fakeRelay({bin: true}), rtc = fakeRTC();
    const [suiteA, suiteB] = await Promise.all([
      T.createSuite({roomKey, salt, suite: PQ_SUITE}),
      T.createSuite({roomKey, salt, suite: PQ_SUITE})
    ]);
    const gotB = [], statesA = [], statesB = [];
    const a = await T.connect({url: "wss://relay.test", roomKey, salt, cryptoSuite: suiteA, WebSocket: relay.WebSocket,
      RTCPeerConnection: class extends rtc.RTCPeerConnection { constructor(c) { super(c); this.owner = "A"; } },
      onMessage() {}, onState: (s, d) => statesA.push([s, d])});
    const b = await T.connect({url: "wss://relay.test", roomKey, salt, cryptoSuite: suiteB, WebSocket: relay.WebSocket,
      RTCPeerConnection: class extends rtc.RTCPeerConnection { constructor(c) { super(c); this.owner = "B"; } },
      onMessage: (kind, body, from, info) => gotB.push({kind, body, from, info}), onState: (s, d) => statesB.push([s, d])});
    await until(() => a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "v6 direct channel ready", 10000);

    // Send chunk 0 of a 3-chunk transfer with tidShared; never send chunks 1..2.
    const tidShared = Uint8Array.from([21, 22, 23, 24, 25, 26, 27, 28]);
    let seq = 2000;
    const part0 = T.packChunkInner(++seq, tidShared, T.constants.KIND_ID.snapshot, T.constants.PAYLOAD_TYPES.BINARY, false, 0, 3, prngBytes(1024, 0x11));
    const part0Wire = await suiteA.sealRaw(part0, {lane: T.constants.LANES.BULK, to: b.peer, kind: "chunk"});
    relay.injectBin(a.connectionId(), b.connectionId(), T.constants.LANES.BULK, 0, part0Wire);
    await drainMicrotasks(5);

    // Close direct DC -> triggers fallBack on B, which must clear partial binChunks for A.
    const bPc = rtc.all.find(pc => pc.owner === "B" && pc.dc?.readyState === "open");
    bPc.dc.close();
    await until(() => b.paths().get(a.peer) === "relay", "B fell back to relay");

    // Re-send a complete 2-chunk transfer reusing the SAME tidShared (different count=2 vs stale count=3):
    // succeeds with bad === 0 ONLY if fallBack cleared the partial binChunks entry!
    const freshPayload = prngBytes(2048, 0x22);
    for (let i = 0; i < 2; i++) {
      const inner = T.packChunkInner(++seq, tidShared, T.constants.KIND_ID.snapshot, T.constants.PAYLOAD_TYPES.BINARY, false, i, 2, freshPayload.subarray(i * 1024, (i + 1) * 1024));
      const wire = await suiteA.sealRaw(inner, {lane: T.constants.LANES.BULK, to: b.peer, kind: "chunk"});
      relay.injectBin(a.connectionId(), b.connectionId(), T.constants.LANES.BULK, 0, wire);
    }
    await until(() => gotB.some(g => g.kind === "snapshot" && g.info?.binary === true), "tidShared completes after fallBack cleared binChunks");
    assert.ok(bytesEqual(gotB.find(g => g.kind === "snapshot" && g.info?.binary === true).body, freshPayload));
    assert.equal(b.stats.bad, 0, "fallBack cleared partial binChunks cleanly");
    a.close(); b.close();

    // DC MAX_RAW_FRAME cap: single 0x46 > MAX_RAW_FRAME + 3 and fragmented 0x50 > MAX_RAW_FRAME + 2 close DC cleanly.
    for (const mode of ["single-0x46", "frag-0x50"]) {
      const rCap = fakeRelay({bin: true}), rtcCap = fakeRTC();
      const C1 = editor("C1", rCap, rtcCap, {salt, suite: PQ_SUITE});
      const C2 = editor("C2", rCap, rtcCap, {salt, suite: PQ_SUITE});
      const c1 = await C1.connect(roomKey), c2 = await C2.connect(roomKey);
      await until(() => c1.paths().get(c2.peer) === "direct" && c2.paths().get(c1.peer) === "direct", mode + " direct open", 10000);
      const c2Pc = rtcCap.all.find(pc => pc.owner === "C2" && pc.dc?.readyState === "open");
      if (mode === "single-0x46") {
        const oversize = new Uint8Array(T.constants.MAX_RAW_FRAME + 4);
        oversize[0] = 0x46; oversize[1] = 1; oversize[2] = 0;
        c2Pc.dc.onmessage({data: oversize});
      } else {
        const frag = new Uint8Array(64 * 1024 + 1);
        frag[0] = 0x50;
        for (let i = 0; i < 17; i++) {
          if (c2Pc.dc.readyState !== "open") break;
          c2Pc.dc.onmessage({data: frag});
        }
      }
      await until(() => c2.paths().get(c1.peer) === "relay" && c2Pc.dc.readyState === "closed", mode + " oversize closes DC cleanly");
      c1.close(); c2.close();
    }
  }

  // 5. FIFO ops-before-bye with slow WaffleDeflateRaw.compress + deliverRaw post-decompress liveness
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt(), relay = fakeRelay({bin: true});
    const A = editor("A", relay, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const B = editor("B", relay, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const a = await A.connect(roomKey), b = await B.connect(roomKey);
    await until(() => A.states.some(([s, d]) => s === "peers" && d?.peers === 1) && B.states.some(([s, d]) => s === "peers" && d?.peers === 1), "FIFO peers ready", 10000);

    // 5a. Slow compress on 2 KiB ops (>= 1024 B threshold) followed immediately by uncompressed bye:
    //     B must still receive ops strictly before bye!
    const slowDeflate = Object.assign(Object.create(Object.getPrototypeOf(D)), D, {
      async compress(input, opts) {
        await tick(40);
        return D.compress(input, opts);
      }
    });
    await withGlobals({WaffleDeflateRaw: slowDeflate}, async () => {
      const pOps = a.send("ops", {seqCheck: "first", pad: "a".repeat(2048)});
      const pBye = a.send("bye", {reason: "second"});
      await Promise.all([pOps, pBye]);
    });
    await until(() => B.got.some(g => g.kind === "bye"), "B received bye after slow compressed ops");
    const opsIdx = B.got.findIndex(g => g.kind === "ops" && g.body?.seqCheck === "first");
    const byeIdx = B.got.findIndex(g => g.kind === "bye" && g.body?.reason === "second");
    assert.ok(opsIdx >= 0 && byeIdx > opsIdx, "FIFO ordering preserved: ops (" + opsIdx + ") arrived strictly before bye (" + byeIdx + ")");

    // 5b. deliverRaw post-decompress liveness: sender leaves (forget()) mid-decompress -> suppressed.
    let resumeDecomp = null, decompStarted = false;
    const pausedDeflate = Object.assign(Object.create(Object.getPrototypeOf(D)), D, {
      async decompress(input, opts) {
        decompStarted = true;
        await new Promise(r => { resumeDecomp = r; });
        return D.decompress(input, opts);
      }
    });
    await withGlobals({WaffleDeflateRaw: pausedDeflate}, async () => {
      await a.send("ops", {midForget: true, pad: "b".repeat(2048)});
      await until(() => decompStarted && typeof resumeDecomp === "function", "B entered decompress for A's ops");
      a.close();
      await until(() => B.states.some(([s, d]) => s === "left" && d?.peer === a.peer), "B observed A left while decompressing");
      resumeDecomp();
      await drainMicrotasks(5);
    });
    assert.equal(B.got.some(g => g.body?.midForget), false, "deliverRaw suppresses delivery when sender left mid-decompress");
    b.close();

    // 5c. deliverRaw post-decompress liveness: receiver calls t.close() mid-decompress -> suppressed.
    const rClose = fakeRelay({bin: true});
    const A2 = editor("A2", rClose, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const B2 = editor("B2", rClose, null, {salt, suite: PQ_SUITE, RTCPeerConnection: null, path: "relay"});
    const a2 = await A2.connect(roomKey), b2 = await B2.connect(roomKey);
    await until(() => A2.states.some(([s, d]) => s === "peers" && d?.peers === 1) && B2.states.some(([s, d]) => s === "peers" && d?.peers === 1), "close-mid-decompress peers ready", 10000);
    resumeDecomp = null; decompStarted = false;
    await withGlobals({WaffleDeflateRaw: pausedDeflate}, async () => {
      await a2.send("ops", {midClose: true, pad: "c".repeat(2048)});
      await until(() => decompStarted && typeof resumeDecomp === "function", "B2 entered decompress");
      b2.close();
      resumeDecomp();
      await drainMicrotasks(5);
    });
    assert.equal(B2.got.some(g => g.body?.midClose), false, "deliverRaw suppresses delivery when receiver closed mid-decompress");
    a2.close();
  }
}

const sections = [["group library", testGroupLibrary], ["invitations", testInvitations], ["keys", testKeys], ["budgets", testBudgets],
  ["identity and paths", testIdentityAndPaths], ["stalled peer and forced relay", testStalledPeerAndForcedRelay], ["stall and retry", testStallAndRetry],
  ["channels outlive the relay", testChannelsOutliveRelay], ["crypto and chunking regressions", testCryptoAndChunkingRegressions],
  ["security and barrier regressions", testSecurityAndBarrierRegressions], ["binary PQ and access policy", testBinaryPqAndAccessPolicy],
  ["v6 transport regressions", testV6TransportRegressions], ["pacing", testPacing]];
require("../support/async-suite.cjs")(async () => {
  for (const [name, test] of sections) {
    let timer;
    try { await Promise.race([test(), new Promise((_, rej) => { timer = realTimeout(() => rej(Error("did not finish within 60 s")), 60000); })]); }
    catch (e) { e.message = 'collab-transport section "' + name + '": ' + e.message; throw e; } finally { realClear(timer); }
  }
  console.log("collab-transport: ok");
}, {exit: true});
