"use strict";
// The live-session transport (app/packages/collab-ui/collab-transport.js) with real Web Crypto, an in-process relay
// that speaks the relay's protocol (collab/relay/waffle_relay.py) and an in-process WebRTC stand-in:
//   * the relay queue's wire budget (pacing across the relay's rate window);
//   * identity: a peer id is bound to its connection only by a signature, so nobody can speak as
//     another peer or replay someone's proof; the host named in an invitation is that peer;
//   * paths: messages move from the relay to a data channel in order (the "path" marker), fall back
//     to the relay when the channel breaks, and a stalled channel never holds back another peer;
//   * forced relay mode, invitations (link and text) and their parser.
// Standalone JavaScriptCore has no Web Crypto. The Node inventory runs this with node:crypto.
const assert = require("node:assert/strict");
const {webcrypto} = require("node:crypto");
if (!webcrypto?.subtle) throw Error("This suite measures wire sizes using Web Crypto.");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true});
require("../../app/packages/collab-ui/collab-transport.js");
const T = globalThis.WaffleCollabTransport;
const realTimeout = setTimeout, realClear = clearTimeout;
const tick = (ms = 0) => new Promise(r => realTimeout(r, ms));
async function until(test, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw Error("timed out: " + what); await tick(5); }
}

// ---- an in-process relay (protocol v2) --------------------------------------------------------
// Bad networks: echo answers the keepalive as the relay does (false: an older relay); stalled holds
// sockets whose traffic vanishes both ways while they look open; refuse makes new connections fail;
// cut(id) closes one from the relay's side.
function fakeRelay({ice = [], echo = true, bin = false} = {}) {
  // unheard: what stalled sockets sent ({from, t, size}), in order; onAnswer(ws): a keepalive answer reached ws.
  const sockets = new Map(), relay = {sockets, log: [], drop: null, echo, stalled: new Set(), refuse: false, unheard: [], onAnswer: null};
  let n = 0;
  const post = (ws, obj) => setImmediate(() => {
    if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
    if (relay.delay && relay.delay(ws, obj, () => {
      if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
      ws.onmessage?.({data: JSON.stringify(obj)});
    })) return;
    ws.onmessage?.({data: JSON.stringify(obj)});
    if (obj.t === "p") relay.onAnswer?.(ws);
  });
  const postBin = (ws, bytes) => setImmediate(() => {
    if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
    const data = ws.binaryType === "arraybuffer" ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
    ws.onmessage?.({data});
  });
  relay.cut = id => sockets.get(id)?.close();
  relay.WebSocket = class {
    constructor(url) {
      this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.id = "c" + String(++n).padStart(16, "0");
      setImmediate(() => { if (relay.refuse) { this.readyState = 3; this.onclose?.(); } else { this.readyState = 1; this.onopen?.(); } });
    }
    send(text) {
      if (text instanceof Uint8Array || ArrayBuffer.isView(text) || text instanceof ArrayBuffer) {
        const raw = text instanceof Uint8Array ? text : text instanceof ArrayBuffer ? new Uint8Array(text) : new Uint8Array(text.buffer, text.byteOffset, text.byteLength);
        if (relay.stalled.has(this)) { relay.unheard.push({from: this.id, t: "bin", size: raw.byteLength}); return; }
        relay.log.push({from: this.id, bin: raw});
        if (!bin || raw.byteLength < 4 || raw[0] !== T.constants.BIN_MAGIC) { this.close(); return; }
        const lane = raw[1], flags = raw[2], addrField = raw[3], mode = flags & 0x03;
        let offset = 4, to = null;
        if (mode === 0x02) {
          to = new Set();
          for (let i = 0; i < addrField; i++) {
            const len = raw[offset++];
            to.add(new TextDecoder().decode(raw.subarray(offset, offset + len)));
            offset += len;
          }
        }
        const senderBytes = new TextEncoder().encode(this.id);
        const payload = raw.subarray(offset);
        const out = new Uint8Array(4 + senderBytes.byteLength + payload.byteLength);
        out[0] = raw[0]; out[1] = lane; out[2] = (flags & ~0x03) | T.constants.FLAGS.HAS_SENDER; out[3] = senderBytes.byteLength;
        out.set(senderBytes, 4); out.set(payload, 4 + senderBytes.byteLength);
        for (const s of sockets.values()) if (s !== this && s.room === this.room && (!to || to.has(s.id))) postBin(s, out);
        return;
      }
      if (relay.stalled.has(this)) { relay.unheard.push({from: this.id, t: JSON.parse(text).t, size: text.length}); return; }
      const m = JSON.parse(text);
      relay.log.push({from: this.id, m});
      if (m.t === "p") { if (relay.echo) post(this, {t: "p"}); }
      else if (m.t === "join") {
        const others = [...sockets.values()].filter(s => s.room === m.room);
        this.room = m.room; sockets.set(this.id, this);
        this.owner = !others.length;
        post(this, {t: "joined", v: 2, ...(bin ? {bin: 1} : {}), id: this.id, peers: others.map(s => s.id), ice, ttl: 600, owner: this.owner});
        for (const s of others) post(s, {t: "peer", id: this.id, joined: true});
      } else if (m.t === "m") {
        const out = {t: "m", d: m.d, from: this.id};
        for (const s of sockets.values()) if (s !== this && s.room === this.room && (!m.to || m.to.includes(s.id)) && !relay.drop?.(this, s, m))
          post(s, out);
      } else if (m.t === "sig") { const s = sockets.get(m.to); if (s) post(s, {t: "sig", from: this.id, d: m.d}); }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; sockets.delete(this.id);
      for (const s of sockets.values()) if (s.room === this.room) post(s, {t: "peer", id: this.id, joined: false});
      setImmediate(() => this.onclose?.());
    }
  };
  return relay;
}

// ---- an in-process WebRTC stand-in: a negotiated, ordered data channel per pair ------------------
function fakeRTC({fail = false, relayed = false} = {}) {
  const offers = new Map(), all = [];
  class DataChannel {
    constructor(pc) { this.pc = pc; this.readyState = "connecting"; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.sent = 0; this.stall = false; }
    send(data) {
      if (this.readyState !== "open") throw Error("not open");
      this.sent++;
      const sz = typeof data === "string" ? data.length : data.byteLength;
      if (this.stall) { this.bufferedAmount += sz; return; }
      const other = this.pc.remote?.dc;
      const copy = data instanceof Uint8Array ? (other?.binaryType === "arraybuffer" ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : new Uint8Array(data)) : data;
      setImmediate(() => { if (other?.readyState === "open") other.onmessage?.({data: copy}); });
    }
    close() { if (this.readyState === "closed") return; this.readyState = "closed"; setImmediate(() => this.onclose?.()); const o = this.pc.remote?.dc; if (o && o.readyState === "open") o.close(); }
  }
  class PeerConnection {
    constructor(config) { this.config = config; this.id = Math.random().toString(36).slice(2); this.connectionState = "new"; all.push(this); }
    createDataChannel(label, o) { assert.equal(o.negotiated, true); assert.equal(o.ordered, true); this.dc = new DataChannel(this); return this.dc; }
    async createOffer() { return {type: "offer", sdp: "fake:" + this.id}; }
    async createAnswer() { return {type: "answer", sdp: "fake:" + this.id}; }
    async setLocalDescription(d) { this.localDescription = d; if (d.type === "offer") offers.set(this.id, this); this.connect(); }
    async setRemoteDescription(d) { this.remoteDescription = d; this.remote = offers.get(d.sdp.slice(5)) || all.find(p => p.id === d.sdp.slice(5)); this.connect(); }
    async addIceCandidate() {}
    connect() {
      const r = this.remote;
      if (!this.localDescription || !this.remoteDescription || !r) return;
      r.remote = this;
      if (fail) { setImmediate(() => { this.connectionState = "failed"; this.onconnectionstatechange?.(); }); return; }
      if (r.localDescription && r.remoteDescription) setImmediate(() => {
        for (const pc of [this, r]) { pc.connectionState = "connected"; if (pc.dc.readyState === "connecting") { pc.dc.readyState = "open"; pc.dc.onopen?.(); } }
      });
    }
    async getStats() {
      const m = new Map([["T", {type: "transport", selectedCandidatePairId: "P"}], ["P", {type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R"}],
        ["L", {type: "local-candidate", candidateType: relayed ? "relay" : "host"}], ["R", {type: "remote-candidate", candidateType: "srflx"}]]);
      return m;
    }
    close() { this.connectionState = "closed"; this.dc?.close(); }
  }
  return {RTCPeerConnection: PeerConnection, all};
}

function editor(name, relay, rtc, o = {}) {
  const got = [], states = [];
  return {name, got, states, connect: async roomKey => {
    const RTC = rtc && class extends rtc.RTCPeerConnection { constructor(c) { super(c); this.owner = name; } };
    const e = await T.connect({url: "wss://relay.test", roomKey, WebSocket: relay.WebSocket, RTCPeerConnection: RTC, ...o,
      onMessage(kind, body, from, info) { got.push({kind, body, from, host: info.host}); }, onState(s, d) { states.push([s, d]); }});
    return e;
  }};
}

async function testPacing() {
  const key = T.newRoomKey(), frames = [];
  let now = 0;
  Object.defineProperty(globalThis, "performance", {value: {now: () => now}, configurable: true});
  globalThis.setTimeout = (fn, ms) => {
    const timer = {cancelled: false};
    setImmediate(() => { if (!timer.cancelled) { now += ms || 0; fn(); } });
    return timer;
  };
  globalThis.clearTimeout = timer => { if (timer) timer.cancelled = true; };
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
    while (!frames.length) await new Promise(r => setImmediate(r));
    const keys = await T.keys(key);
    assert.equal((await T.open(keys, frames[0].data)).t, "id", "a connection proves who it is before anything else");
    frames.length = 0;
    const body = {snap: "界".repeat(T.constants.MAX_BODY - 128)};
    await Promise.all([t.send("snapshot", body), t.send("ops", {edit: 1})]);
    while (frames.length < 2 || JSON.parse(JSON.stringify(frames.at(-1))).size < 0) await new Promise(r => setImmediate(r));
    await until(() => frames.some(f => f.size < 2000 && f.at > 0), "the edit after the snapshot", 20000);
    assert.ok(frames.reduce((sum, f) => sum + f.size, 0) > 24 * 1024 * 1024, "encoded snapshot spans relay windows");
    assert.ok(frames.at(-1).at >= 10000, "the reliable edit waits behind the whole snapshot");
    const pieces = [];
    for (const [i, frame] of frames.entries()) {
      const m = await T.open(keys, frame.data);
      if (i === frames.length - 1) { assert.equal(m.t, "ops"); assert.equal(m.b.edit, 1); }
      else { assert.equal(m.t, "chunk"); assert.equal(m.b.i, i); pieces.push(m.b.d); }
    }
    assert.equal(JSON.parse(pieces.join("")).snap, body.snap);
    const before = frames.length, start = now;
    await Promise.all(Array.from({length: 401}, (_, i) => t.send("ops", {edit: i + 2})));
    await until(() => frames.length === before + 401, "401 edits", 20000);
    assert.ok(frames.at(-1).at - start >= 10000);
    for (const f of frames) {
      const window = frames.filter(prior => prior.at <= f.at && prior.at > f.at - 10000);
      assert.ok(window.reduce((sum, entry) => sum + entry.size, 0) <= 24 * 1024 * 1024);
      assert.ok(window.length <= 400);
    }
  } finally {
    t.close();
    globalThis.setTimeout = realTimeout; globalThis.clearTimeout = realClear;
    delete globalThis.performance;
  }
}

async function testInvitations() {
  const key = T.newRoomKey(), host = "p" + "A".repeat(22), salt = T.newSalt();
  const inv = T.invitation({relay: "wss://collab.example.org", roomKey: key, host, salt});
  assert.ok(inv.link.startsWith("https://collab.example.org/join#atrium=1&"), inv.link);
  assert.ok(!inv.link.split("#")[0].includes(key), "the room key stays in the fragment");
  const want = {relay: "wss://collab.example.org", roomKey: key, host, salt};
  assert.deepEqual(T.parseInvitation(inv.link), want);
  assert.deepEqual(T.parseInvitation(inv.text), want);
  assert.deepEqual(T.parseInvitation("  " + inv.link + "\n"), want);
  assert.equal(T.parseInvitation(T.invitation({relay: "wss://collab.example.org", roomKey: key}).link).salt, null);
  const dev = T.invitation({relay: "ws://127.0.0.1:8765", roomKey: key, host});
  assert.ok(dev.link.startsWith("http://127.0.0.1:8765/join#"));
  assert.equal(T.parseInvitation(dev.link).relay, "ws://127.0.0.1:8765");
  for (const bad of ["", "hello", inv.link.replace(/k=[^&]+/, "k=SHORT"), inv.text.replace("wss://", "https://"), inv.text.replace(host, "evil host"),
    "Relay: wss://x.org\nRoom key: " + key + "\nHost: " + host + "x", inv.link.replace("s=" + salt, "s=!")])
    assert.equal(T.parseInvitation(bad), null, bad);
  assert.equal(T.parseInvitation("Room key: " + key).relay, "local");
  // A host invitation for a private relay (waffle-collab add-host) configures hosting, nothing else.
  const token = "Tk_" + "x".repeat(30), hostLink = "https://collab.example.org/host#atrium-host=1&r=" + encodeURIComponent("wss://collab.example.org") + "&t=" + token + "&n=Alice";
  assert.deepEqual(T.parseHostInvitation(hostLink), {relay: "wss://collab.example.org", token, name: "Alice"});
  assert.equal(T.parseInvitation(hostLink), null, "a host invitation is not a session invitation");
  assert.equal(T.parseHostInvitation(inv.link), null);
}

// Keys (security review #13): a per-session salt separates sessions that reuse a room key; each
// sender has its own AES key and the frame names the sender; manual keys need 24 characters;
// another protocol is reported, not parsed; a host token goes to the relay only when given.
async function testKeys() {
  const key = T.newRoomKey(), a = await T.keys(key, T.newSalt()), b = await T.keys(key, T.newSalt()), manual = await T.keys(key);
  assert.notEqual(a.room, b.room); assert.notEqual(a.room, manual.room);
  const P = "p" + "Q".repeat(22), R = "p" + "R".repeat(22);
  const sealed = await T.seal(a, {p: P, s: 1, t: "ops", b: {x: 1}});
  assert.ok(sealed.startsWith(T.constants.PROTOCOL + ":" + P + "."), "the frame names its sender");
  assert.deepEqual((await T.open(a, sealed)).b, {x: 1});
  await assert.rejects(T.open(b, sealed), "an earlier session's traffic does not open in a new one with the same room key");
  await assert.rejects(T.open(a, sealed.replace(P, R)), "a frame cannot be relabelled with another sender");
  await assert.rejects(T.seal(a, {p: P, s: 1}, "", R).then(text => T.open(a, text)), /sender/, "the inner sender must match the frame");
  // Two versions that sign poured copper differently would fill each other's pours again without end: count up both.
  assert.equal(T.constants.PROTOCOL, 5);
  assert.match(require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile("polygon-pour.js"), "utf8"), /const SIGNATURE_VERSION=6\b/);
  await assert.rejects(T.open(a, sealed.replace(/^\d+:/, "4:")), e => e.protocol === 4);
  const legacy = sealed.replace(/^\d+:/, "3:");
  await assert.rejects(T.open(a, legacy), e => e.protocol === 3,
    "peers with the earlier register writer limit must be rejected before an edit opens");
  const future = sealed.replace(/^\d+:/, (T.constants.PROTOCOL + 1) + ":");
  await assert.rejects(T.open(a, future), e => e.protocol === T.constants.PROTOCOL + 1);
  await assert.rejects(T.keys("ABCD-EFGH-JKMN-PQRS-TUVW"), /at least 24/, "short manual keys are refused");
  // Identity: a rejoin of the same session from this window keeps its peer id (one author).
  const relay = fakeRelay(), salt = T.newSalt();
  const first = await editor("A", relay, null, {salt, RTCPeerConnection: null, persist: true}).connect(key);
  const again = await editor("A", relay, null, {salt, RTCPeerConnection: null, persist: true, hostToken: "alice-token-0123456789abcdef"}).connect(key);
  assert.equal(first.peer, again.peer);
  await until(() => relay.log.some(l => l.m.t === "join" && l.m.host), "a join with a host token");
  assert.equal(relay.log.filter(l => l.m.t === "join" && l.m.host).length, 1, "only when given");
  // The room's owner vouches for each member that proved it holds the room key (TURN rationing).
  const other = await editor("B", relay, null, {salt, RTCPeerConnection: null}).connect(key);
  await until(() => relay.log.some(l => l.m.t === "attest"), "an attestation");
  const attest = relay.log.find(l => l.m.t === "attest");
  assert.equal(attest.from, first.connectionId() || attest.from);
  assert.ok(relay.log.every(l => l.m.t !== "attest" || relay.sockets.get(l.from)?.owner !== false), "only the owner vouches");
  first.close(); again.close(); other.close();
}

// Budgets (security review #5, #6): bytes waiting for decryption, for a proof and for reassembly are
// bounded per connection or sender; one sender's chunks never evict another's.
async function testBudgets() {
  const key = T.newRoomKey(), relay = fakeRelay(), A = editor("A", relay, null, {RTCPeerConnection: null});
  const a = await A.connect(key);
  await until(() => a.state === "open", "A open");
  const keys = await T.keys(key);
  const M = new relay.WebSocket("wss://relay.test");
  await tick(5); M.onmessage = () => {};
  M.send(JSON.stringify({t: "join", room: keys.room, auth: keys.auth, v: 2}));
  await tick(10);
  // A connection that never proves who it is: its early messages are capped, the rest dropped.
  const junk = await T.seal(keys, {p: "p" + "J".repeat(22), s: 1, t: "ops", b: {pad: "x".repeat(300000)}});
  for (let i = 0; i < 12; i++) M.send(JSON.stringify({t: "m", d: junk}));
  await tick(200);
  assert.ok(a.stats.dropped >= 4, "pending bytes are capped (" + a.stats.dropped + ")");
  // A flood beyond the pre-decryption rate is dropped before any decryption.
  const before = a.stats.bad + a.stats.dropped;
  for (let i = 0; i < 2 * T.constants.RATE.messages + 20; i++) M.send(JSON.stringify({t: "m", d: "1:" + "p" + "J".repeat(22) + ".AAAA"}));
  await tick(300);
  assert.ok(a.stats.dropped + a.stats.bad - before >= 2 * T.constants.RATE.messages, "flood handled");
  // Two honest senders' large messages reassemble independently.
  const B = editor("B", relay, null, {RTCPeerConnection: null}), C = editor("C", relay, null, {RTCPeerConnection: null});
  const b = await B.connect(key), c = await C.connect(key);
  await until(() => a.paths().size >= 2, "both bound");
  b.send("snapshot", {from: "b", pad: "b".repeat(600000)});
  c.send("snapshot", {from: "c", pad: "c".repeat(600000)});
  await until(() => A.got.filter(g => g.kind === "snapshot").length === 2, "both snapshots");
  a.close(); b.close(); c.close(); M.close();
}

async function testIdentityAndPaths() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC();
  const A = editor("A", relay, rtc);
  const a = await A.connect(key);
  await until(() => a.state === "open", "A open");
  const B2 = editor("B", relay, rtc, {host: a.peer});
  const bb = await B2.connect(key);
  await until(() => a.paths().get(bb.peer) === "direct" && bb.paths().get(a.peer) === "direct", "a direct data channel");
  // In order across the switch, and nothing lost.
  for (let i = 0; i < 50; i++) a.send("ops", {i});
  await until(() => B2.got.filter(g => g.kind === "ops").length === 50, "50 edits");
  assert.deepEqual(B2.got.filter(g => g.kind === "ops").map(g => g.body.i), [...Array(50).keys()]);
  assert.ok(B2.got.every(g => g.from === a.peer && g.host), "the invitation's host, verified");
  assert.ok(bb.stats.direct >= 50 && rtc.all.some(pc => pc.dc.sent > 0), "edits used the data channel");
  assert.ok(B2.states.some(([s, d]) => s === "path" && d.via === "direct"));
  // Large bodies are split to fit the channel and reassembled.
  const big = {snap: "x".repeat(700000)};
  a.send("snapshot", big);
  await until(() => B2.got.some(g => g.kind === "snapshot"), "a large snapshot over the channel");
  assert.equal(B2.got.find(g => g.kind === "snapshot").body.snap.length, 700000);

  // A third editor cannot speak as the host: forged envelopes and replayed proofs are refused.
  const keys = await T.keys(key);
  const M = new relay.WebSocket("wss://relay.test");
  await tick(5);
  M.onmessage = () => {};
  M.send(JSON.stringify({t: "join", room: keys.room, auth: keys.auth, v: 2}));
  await tick(10);
  const forged = await T.seal(keys, {p: a.peer, s: 999999, t: "ops", b: {forged: true}});
  const proof = await T.seal(keys, {p: a.peer, s: 999998, t: "id", b: a.proof});
  M.send(JSON.stringify({t: "m", d: proof})); M.send(JSON.stringify({t: "m", d: forged}));
  await tick(50);
  assert.ok(!B2.got.some(g => g.body?.forged), "an envelope claiming the host's id from another connection is dropped");
  assert.ok(bb.stats.bad >= 1);
  const own = await T.seal(keys, {p: "p" + "Z".repeat(22), s: 1, t: "ops", b: {stranger: true}});
  M.send(JSON.stringify({t: "m", d: own}));
  await tick(50);
  assert.ok(!B2.got.some(g => g.body?.stranger), "a connection that never proved its id is not heard");

  // Messages sealed before the connection's proof (sent at once after connect) still arrive, in order.
  const X = editor("X", relay, null, {RTCPeerConnection: null, path: "relay"}), x = await X.connect(key);
  x.send("hello", {early: 1}); x.send("cursor", {early: 2});
  await until(() => A.got.filter(g => g.body?.early).length === 2, "early messages");
  assert.deepEqual(A.got.filter(g => g.body?.early).map(g => g.body.early), [1, 2]);
  x.close();

  // A broken channel falls back to the relay and asks for a resync; edits keep flowing.
  const pcA = rtc.all.find(pc => pc.dc && pc.dc.readyState === "open");
  pcA.dc.close();
  await until(() => a.paths().get(bb.peer) === "relay" || bb.paths().get(a.peer) === "relay", "fallback to the relay");
  assert.ok(A.states.some(([s]) => s === "resync") || B2.states.some(([s]) => s === "resync"));
  const count = B2.got.length;
  a.send("ops", {after: "fallback"});
  await until(() => B2.got.length > count, "an edit after the fallback");
  assert.equal(B2.got.at(-1).body.after, "fallback");
  // Leaving is reported at once.
  bb.close();
  await until(() => A.states.some(([s, d]) => s === "left" && d.peer === bb.peer), "left");
  a.close(); M.close();
}

async function testStalledPeerAndForcedRelay() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC();
  const A = editor("A", relay, rtc, {linkStall: 2e6}), B = editor("B", relay, rtc), C = editor("C", relay, rtc);
  const a = await A.connect(key);
  await until(() => a.state === "open", "A open");
  const b = await B.connect(key), c = await C.connect(key);
  await until(() => [b, c].every(x => a.paths().get(x.peer) === "direct"), "two direct channels");
  // B's channel stops draining: C still gets every edit promptly; B's link gives up and resyncs via the relay.
  const stalled = rtc.all.find(pc => pc.owner === "A" && pc.remote?.owner === "B" && pc.dc.readyState === "open");   // A's end of the A–B channel
  stalled.dc.stall = true;
  const piece = "z".repeat(100000);
  const sentToC = () => C.got.filter(g => g.kind === "ops").length;
  for (let i = 0; i < 40; i++) a.send("ops", {i, piece});
  await until(() => sentToC() === 40, "C keeps up while B's channel is stalled", 15000);
  await until(() => A.states.some(([s, d]) => s === "flood" && d.stalled), "the stalled link gives up", 15000);
  assert.equal(a.paths().get(b.peer), "relay", "B continues through the relay");
  a.close(); b.close(); c.close();

  // Forced relay: no peer connection at all.
  const relay2 = fakeRelay(), rtc2 = fakeRTC();
  const D = editor("D", relay2, rtc2, {path: "relay"}), E = editor("E", relay2, rtc2, {path: "relay"});
  const d = await D.connect(key);
  await until(() => d.state === "open", "D open");
  const e = await E.connect(key);
  await until(() => d.paths().get(e.peer) === "relay", "bound over the relay");
  d.send("ops", {via: "relay"});
  await until(() => E.got.some(g => g.body?.via === "relay"), "relay delivery");
  assert.equal(rtc2.all.length, 0, "forced relay never opens a peer connection");
  d.close(); e.close();

  // TURN-only mode asks for relay candidates and reports the TURN path.
  const relay3 = fakeRelay({ice: [{urls: ["turn:turn.test:3478"], username: "1:x", credential: "y"}]}), rtc3 = fakeRTC({relayed: true});
  const F = editor("F", relay3, rtc3, {path: "turn"}), H = editor("H", relay3, rtc3, {path: "turn"});
  const f = await F.connect(key);
  await until(() => f.state === "open", "F open");
  const h = await H.connect(key);
  await until(() => f.paths().get(h.peer) === "turn", "a TURN-relayed channel");
  assert.equal(rtc3.all[0].config.iceTransportPolicy, "relay");
  assert.deepEqual(rtc3.all[0].config.iceServers[0].urls, ["turn:turn.test:3478"]);
  f.close(); h.close();

  // Without WebRTC (a WebKitGTK build without it): relay only, and the session is told.
  const relay4 = fakeRelay(), G1 = editor("G", relay4, null, {RTCPeerConnection: null});
  const saved = globalThis.RTCPeerConnection; delete globalThis.RTCPeerConnection;
  const g = await G1.connect(key);
  await until(() => g.state === "open", "G open");
  assert.ok(G1.states.some(([s, v]) => s === "rtc" && v === false), "relay-only status");
  g.close();
  if (saved) globalThis.RTCPeerConnection = saved;
}

// Bad networks: a stalled relay socket is found within two beats of its keepalive and replaced;
// messages for everyone wait while disconnected and arrive in order; a network change (online) or
// the window coming back (WafflePower) redials at once instead of on the backoff; an older relay that
// does not answer the keepalive is never declared dead.
async function testStallAndRetry() {
  const target = new EventTarget(), power = new Set();
  let visible = true;
  Object.assign(globalThis, {addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
    WafflePower: {visible: () => visible, onChange(fn) { power.add(fn); return () => power.delete(fn); }}});
  try {
    const key = T.newRoomKey(), relay = fakeRelay(), beat = 120, beats = [];
    const o = {RTCPeerConnection: null, beat, heartbeat: beat * 4, onBeat: () => beats.push(Date.now())};
    const A = editor("A", relay, null, o), B = editor("B", relay, null, {RTCPeerConnection: null, beat});
    const a = await A.connect(key);
    await until(() => a.state === "open", "A open");
    const b = await B.connect(key);
    await until(() => a.paths().has(b.peer) && b.paths().has(a.peer), "bound");
    const t0q = Date.now();
    await tick(beat * 12);
    assert.equal(a.stats.stalls + b.stats.stalls, 0, "an answered socket stays up while nobody speaks");
    assert.ok(relay.log.filter(l => l.m.t === "p").length >= 8, "the keepalive pings while the socket is quiet");
    // The session's heartbeat rides the same beat (no timer of its own), every fourth beat here.
    const quiet = beats.filter(at => at >= t0q).length;
    assert.ok(quiet >= 2 && quiet <= 4, "the heartbeat every " + o.heartbeat + " ms: " + quiet + " in " + (beat * 12) + " ms");

    // A's socket stalls: open to all appearances, nothing passes. It is found and replaced.
    relay.refuse = true;
    relay.stalled.add(relay.sockets.get(a.connectionId()));
    const t0 = Date.now();
    await until(() => a.stats.stalls === 1, "the stalled socket found", 5000);
    const found = Date.now() - t0;
    assert.ok(found <= 2 * beat + 150, "found within two beats (" + found + " ms)");
    await until(() => A.states.some(([s]) => s === "offline"), "offline");
    // Messages for everyone wait in order while the relay is unreachable; the backoff grows.
    for (let i = 0; i < 5; i++) a.send("ops", {q: i});
    await tick(beat * 20);
    relay.refuse = false;
    const t1 = Date.now();
    target.dispatchEvent(new Event("online"));
    await until(() => a.state === "open" && b.paths().has(a.peer), "back at once on online", 2000);
    const back = Date.now() - t1;
    assert.ok(back < 150, "online redials at once, not on the backoff (" + back + " ms)");
    await until(() => B.got.filter(g => g.body?.q !== undefined).length === 5, "the queued messages");
    assert.deepEqual(B.got.filter(g => g.body?.q !== undefined).map(g => g.body.q), [0, 1, 2, 3, 4], "in order, once each");

    // The window comes back on screen (a wake from sleep): the same.
    relay.refuse = true; relay.cut(a.connectionId());
    await until(() => !a.joined(), "dropped");
    await tick(beat * 20);
    relay.refuse = false; visible = false; for (const f of power) f({visible: false});
    const t2 = Date.now();
    visible = true; for (const f of power) f({visible: true});
    await until(() => a.state === "open", "back at once on screen", 2000);
    assert.ok(Date.now() - t2 < 150, "visible redials at once");
    // A socket that stalls just after a large send is given the time those bytes need on a slow
    // uplink (SLOW_LINK) before it is declared dead: a big transfer on a slow link is not a stall.
    // The socket stalls just after a keepalive answer reached A, so no ping is in flight: a ping whose
    // answer the stall swallows finds the dead link within two beats, rightly, whatever follows it
    // (under load the beat could land between the stall and the large send).
    await until(() => a.joined() && b.paths().has(a.peer), "A settled");
    await tick(beat * 2);
    const sock = relay.sockets.get(a.connectionId());
    await new Promise((resolve, reject) => {
      const limit = realTimeout(() => reject(Error("no keepalive answer reached A")), 4000);
      relay.onAnswer = ws => { if (ws === sock) { relay.onAnswer = null; realClear(limit); relay.stalled.add(ws); resolve(); } };
    });
    const t3 = Date.now(), stalls = a.stats.stalls;
    a.send("ops", {pad: "x".repeat(40 * 1024)});
    await until(() => a.stats.stalls === stalls + 1, "found after the grace", 8000);
    const waited = Date.now() - t3, first = relay.unheard.find(u => u.from === sock.id);
    if (first?.t === "m") assert.ok(waited >= 1000, "the large send went first: waited for it (" + waited + " ms)");
    else assert.equal(first?.t, "p", "otherwise a keepalive went first, and found the dead link (" + waited + " ms)");
    await until(() => a.state === "open" && a.joined(), "A back");
    a.close(); b.close();

    // An older relay never answers: its quiet sockets are not declared dead, and they fall back to
    // the long keepalive; the heartbeat keeps its own cadence.
    beats.length = 0;
    const old = fakeRelay({echo: false}), C = editor("C", old, null, o), c = await C.connect(key);
    await until(() => c.state === "open", "C open");
    await tick(beat * 14);
    assert.equal(c.stats.stalls, 0);
    assert.ok(old.log.filter(l => l.m.t === "p").length <= 4, "three unanswered pings, then the long keepalive");
    assert.ok(beats.length >= 2, "the heartbeat goes on: " + beats.length);
    c.close();
    // A session on this computer (BroadcastChannel) has no relay socket: the beat is the heartbeat alone.
    if (typeof BroadcastChannel === "function") {
      beats.length = 0;
      const L = await T.connect({url: "local", roomKey: key, beat, heartbeat: beat * 2, onBeat: () => beats.push(Date.now()), onMessage() {}});
      await tick(beat * 7);
      assert.ok(beats.length >= 2 && beats.length <= 4, "local heartbeat: " + beats.length);
      L.close();
    }
  } finally { delete globalThis.addEventListener; delete globalThis.removeEventListener; delete globalThis.WafflePower; }
}

// A relay drop keeps working data channels at both ends: the editors keep exchanging messages in
// order, and when the relay returns (with new connection ids, also after a relay restart) each
// editor proves who it is again and its channel moves to the new id, with no new peer connection.
// A member cannot take over the move with someone else's proof.
async function testChannelsOutliveRelay() {
  const key = T.newRoomKey(), relay = fakeRelay(), rtc = fakeRTC(), beat = 150;
  const A = editor("A", relay, rtc, {beat}), B = editor("B", relay, rtc, {beat});
  const a = await A.connect(key);
  await until(() => a.state === "open", "A open");
  const b = await B.connect(key);
  await until(() => a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "a direct channel");
  const pcs = rtc.all.length, count = (G, k) => G.got.filter(g => g.body?.[k] !== undefined).map(g => g.body[k]);
  const exchange = async (k, n) => {
    for (let i = 0; i < n; i++) { a.send("ops", {[k]: i}); b.send("ops", {[k]: i}); }
    await until(() => count(A, k).length === n && count(B, k).length === n, "both ways: " + k);
    assert.deepEqual(count(B, k), [...Array(n).keys()]); assert.deepEqual(count(A, k), [...Array(n).keys()]);
  };

  // A loses the relay; B still has it and hears that A's connection left.
  relay.refuse = true; relay.cut(a.connectionId());
  await until(() => !a.joined(), "A lost the relay");
  await tick(20);
  assert.equal(a.state, "open", "still open: a data channel works");
  assert.equal(a.paths().get(b.peer), "direct"); assert.equal(b.paths().get(a.peer), "direct");
  await exchange("down", 10);
  assert.ok(!B.states.some(([s, d]) => s === "left" && d.peer === a.peer), "B keeps A");
  assert.ok(!A.states.some(([s]) => s === "offline"));

  // A member who knows the room key replays A's proof on its own connection: refused, nothing moves.
  const keys = await T.keys(key), M = new relay.WebSocket("wss://relay.test");
  relay.refuse = false;
  await tick(5); M.onmessage = () => {};
  M.send(JSON.stringify({t: "join", room: keys.room, auth: keys.auth, v: 2}));
  await tick(10);
  const bad = b.stats.bad;
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: a.peer, s: 1e6, t: "id", b: a.proof})}));
  M.send(JSON.stringify({t: "m", d: await T.seal(keys, {p: a.peer, s: 1e6 + 1, t: "ops", b: {forged: true}})}));
  await tick(60);
  assert.ok(b.stats.bad > bad, "a replayed proof is refused");
  assert.ok(!B.got.some(g => g.body?.forged));
  assert.equal(b.paths().get(a.peer), "direct", "the channel stays with A");
  M.close();

  // The relay is back: A rejoins on a new connection id; its channel moves to it at B.
  a.wake();
  await until(() => a.joined(), "A back on the relay");
  await tick(beat);
  assert.equal(rtc.all.length, pcs, "no new peer connection");
  assert.equal(a.paths().get(b.peer), "direct"); assert.equal(b.paths().get(a.peer), "direct");
  await exchange("moved", 20);

  // The relay restarts: both connections go at once and come back with new ids.
  relay.refuse = true; relay.cut(a.connectionId()); relay.cut(b.connectionId());
  await until(() => !a.joined() && !b.joined(), "both lost the relay");
  await exchange("restart", 10);
  relay.refuse = false; a.wake(); b.wake();
  await until(() => a.joined() && b.joined(), "both back");
  await tick(beat * 2);
  assert.equal(rtc.all.length, pcs, "still no new peer connection");
  assert.equal(a.paths().get(b.peer), "direct"); assert.equal(b.paths().get(a.peer), "direct");
  await exchange("after", 10);
  assert.equal(a.stats.kept + b.stats.kept, 3, "three relay drops kept the channel");

  // A channel that fails while the relay is down: nobody is reachable, so the session is offline.
  relay.refuse = true; relay.cut(a.connectionId());
  await until(() => !a.joined(), "A lost the relay again");
  rtc.all.find(pc => pc.owner === "A" && pc.dc.readyState === "open").dc.close();
  await until(() => A.states.some(([s]) => s === "offline"), "offline once the last channel is gone");
  assert.equal(a.paths().size, 0);
  relay.refuse = false; a.wake();
  await until(() => a.state === "open" && a.paths().get(b.peer) === "direct" && b.paths().get(a.peer) === "direct", "a new channel after the relay returns");
  await exchange("fresh", 5);
  a.close(); b.close();
}

async function testGroupLibrary() {
  for (const m of ["model", "library-store", "library-panel", "group-library", "group-library-sync"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const info = {id: "group-encrypted", name: "Test group"}, actor = {...await WaffleGroupLibrary.newSigningKey(), name: "Fixture"}, relay = fakeRelay(), roomKey = T.newRoomKey();
  const make = async () => {
    const group = WaffleGroupLibrary.create(info), errors = [];
    let t;
    const sync = WaffleGroupSync.create({current: () => group, accept: (_, items) => group.receive(items),
      send: body => t.send("group-library", body), error: m => errors.push(m)});
    t = await T.connect({url: "wss://relay.test", roomKey, path: "relay", WebSocket: relay.WebSocket,
      onMessage(kind, body, from) { if (kind === "group-library" && (!body.to || body.to === t.peer)) sync.receive(body, from); }});
    return {t, group, sync, errors};
  };
  const a = await make(), b = await make();
  try {
    await until(() => a.t.paths().has(b.t.peer) && b.t.paths().has(a.t.peer), "authenticated group peers");
    const def = {id: "fixture", name: "Encrypted library fixture", symbol: {pins: [], shapes: []}};
    const rev = await a.group.propose(def, {author: actor, note: "Private component proposal"});
    await a.group.decide(a.group.preview(rev.key), "approved", actor);
    a.sync.select(info.id); b.sync.select(info.id);
    await until(() => b.group.events.size === 2, "encrypted group revisions and approval");
    assert.equal(b.group.heads.size, 0);
    assert.equal(b.group.pending()[0].def.name, def.name);
    assert.deepEqual([...a.errors, ...b.errors], []);
    assert.ok(relay.log.some(msg => msg.m.t === "m"));
    assert.ok(!JSON.stringify(relay.log).includes(def.name));
  } finally { a.sync.close(); b.sync.close(); a.t.close(); b.t.close(); }

  // The separate library-only room uses the local, encrypted carrier. Ordinary project
  // invitations are incompatible. A component above the page limit arrives intact.
  const rooms = [], groups = [WaffleGroupLibrary.create(info), WaffleGroupLibrary.create(info)];
  const connects = [], received = [], problems = [];
  for (let i = 0; i < 2; i++) {
    const sync = WaffleGroupSync.create({current: () => groups[i], accept: (_, es) => groups[i].receive(es),
      send: body => rooms[i]?.send(body), error: m => problems.push(m)});
    connects.push(sync);
    received.push({receive(msg, from) { if (msg.op === "piece") pieces++; return sync.receive(msg, from); },
      opened: sync.refresh, offline: sync.disconnect, left: sync.left});
  }
  let pieces = 0;
  try {
    const rev = await groups[0].propose({id: "package", name: "Large synthetic package", symbol: {pins: [], shapes: []},
      model3d: {file: "fixture.step", stepText: "test model".repeat(70000)}}, {author: actor, note: "Model"});
    rooms[0] = await WaffleGroupSync.room(info, null, received[0]);
    const invite = WaffleGroupSync.parseInvitation(rooms[0].invitation);
    assert.deepEqual(invite.info, info);
    assert.equal(T.parseInvitation(rooms[0].invitation), null);
    assert.throws(() => WaffleGroupSync.parseInvitation(T.invitation({relay: "local", roomKey}).text));
    connects[0].select(info.id);
    rooms[1] = await WaffleGroupSync.room(info, invite, received[1]); connects[1].select(info.id);
    await until(() => groups[1].events.has(rev.key), "library-only room with paged 3D model");
    assert.equal(groups[1].pending()[0].def.model3d.stepText, rev.def.model3d.stepText); assert.ok(pieces >= 2);
    assert.deepEqual(problems, []); assert.equal(groups[1].heads.size, 0);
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

  // 2d. RB02/RB03: per-lane seq independence, synchronous sendControl() in onPeerBound, and notifyBound abort cleanup.
  {
    const hooks = {bound: [], left: [], control: [], readyGated: 0, peersDuringBound: []};
    const sealedLanes = [];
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
          if (body?.kind === "ready-ack") { readySet.add(who); await ctx.onPeerReady(who); }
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
    const p1 = await P1.connect(roomKey), p2 = await P2.connect(roomKey);
    await until(() => hooks.control.length >= 2 && p1.paths().has(p2.peer) && p2.paths().has(p1.peer), "PQ attach/onPeerBound/onControl/isReady completed with sync sendControl");
    assert.ok(hooks.peersDuringBound.length >= 2 && hooks.peersDuringBound.every(Boolean), "ctx.peers() includes peer during onPeerBound");
    assert.equal(hooks.readyGated, 0, "non-control frames are never decrypted before isReady(who)");
    // Send several interactive edits (lane 1, seq 1..3) then a bulk snapshot (lane 3, seq 1): per-lane seq must not drop lane 3 seq=1!
    sealedLanes.length = 0;
    p1.send("ops", {n: 1}); p1.send("ops", {n: 2}); p1.send("ops", {n: 3});
    p1.send("snapshot", {bulkAfterInteractive: true});
    await until(() => P2.got.filter(g => g.kind === "ops").length === 3 && P2.got.some(g => g.body?.bulkAfterInteractive), "per-lane seq delivers lane 3 s=1 after lane 1 s=1..3");
    assert.ok(sealedLanes.some(x => x.t === "ops" && x.l === 1 && x.s === 3), "interactive lane increments independently");
    assert.ok(sealedLanes.some(x => x.t === "snapshot" && x.l === 3 && x.s === 1), "bulk lane starts at seq 1 independently");
    p2.close();
    await until(() => hooks.left.some(([me, who]) => me === p1.peer && who === p2.peer), "onPeerLeft fires when peer disconnects");
    p1.close();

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
}

// Each section has its own time limit, and the run ends the process either way ({exit: true}): a section
// that fails leaves its transports open, and their beat and retry timers would keep the process
// alive at no CPU with nothing printed (a failed timing assertion under load once sat 18 minutes).
const SECTION_LIMIT = 60000;
const sections = [["group library", testGroupLibrary], ["invitations", testInvitations], ["keys", testKeys], ["budgets", testBudgets],
  ["identity and paths", testIdentityAndPaths], ["stalled peer and forced relay", testStalledPeerAndForcedRelay], ["stall and retry", testStallAndRetry],
  ["channels outlive the relay", testChannelsOutliveRelay], ["crypto and chunking regressions", testCryptoAndChunkingRegressions],
  ["security and barrier regressions", testSecurityAndBarrierRegressions], ["binary PQ and access policy", testBinaryPqAndAccessPolicy],
  ["pacing", testPacing]];
require("../support/async-suite.cjs")(async () => {
  for (const [name, test] of sections) {
    let timer;
    const limit = new Promise((_, reject) => { timer = realTimeout(() => reject(Error("did not finish within " + SECTION_LIMIT / 1000 + " s")), SECTION_LIMIT); });
    try { await Promise.race([test(), limit]); }
    catch (e) { e.message = "collab-transport section \"" + name + "\": " + e.message; throw e; }
    finally { realClear(timer); }
  }
  console.log("collab-transport: ok (pacing, invitations, host invitations, per-session salt, sender keys, protocol, host tokens, attestations, budgets, verified identity, ordered path switch, fallback, stalled peer, forced relay, TURN, no WebRTC, stalled relay socket, queue across reconnect, online and on-screen retry, older relay, channels outlive the relay, channel moves, replayed proof)");
}, {exit: true});
