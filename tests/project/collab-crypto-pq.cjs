"use strict";
// Post-quantum hybrid v6 collaboration suite (collab-crypto-pq.js + collab-transport.js + deflate-raw.js):
// hybrid ML-KEM-768+P-256 1-RTT handshake, ML-DSA-65+ECDSA P-256 identity proofs, Sender Keys with
// pairwise anti-spoofing MACs & ML-DSA-65 bootstrap, unicast confidentiality, PCS rekey on peer leave,
// BroadcastChannel unicast isolation, legacy text relay fallback, WebRTC dc.onopen-before-PQ ordering,
// compressed Lane-3 binary chunking, sendBinary, zip-bomb & header tamper rejection, and v5/v6 mismatch.
const assert = require("node:assert/strict"), {webcrypto} = require("node:crypto");
if (!webcrypto?.subtle) throw Error("collab-crypto-pq requires Web Crypto.");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true});

const {loadApp, withGlobals, tick, until} = require("../support/project-test.cjs");
loadApp("base64", "zip", "zipjs-deflate", "deflate-raw", "noble", "collab-access-policy", "collab-transport", "collab-crypto-pq");

const T = globalThis.WaffleCollabTransport;
const PQ = globalThis.WaffleCollabCryptoPQ;
const D = globalThis.WaffleDeflateRaw;
const SUITE = PQ.SUITE_ID;
const enc = new TextEncoder(), dec = new TextDecoder();

function prngBytes(len, seed = 0x51A7F00D) {
  const out = new Uint8Array(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function flipB64(str, byteIndex = 1) {
  const raw = WaffleBase64.decode(str);
  raw[byteIndex % raw.length] ^= 0x01;
  return WaffleBase64.encode(raw);
}

// ---- in-process relay supporting binary op=0x2 (0x51), legacy text (bin=0), inspection & injection ----
function fakeRelay({bin = true, ice = [], echo = true} = {}) {
  const sockets = new Map();
  const relay = {sockets, binLog: [], textLog: [], delayBin: null, onBin: null};
  let n = 0;

  const deliverText = (ws, obj) => setImmediate(() => {
    if (ws.readyState === 1) ws.onmessage?.({data: JSON.stringify(obj)});
  });
  const deliverBin = (ws, bytes, meta) => setImmediate(() => {
    if (ws.readyState !== 1) return;
    const send = () => {
      if (ws.readyState !== 1) return;
      const data = ws.binaryType === "arraybuffer"
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : bytes.slice();
      ws.onmessage?.({data});
    };
    if (relay.delayBin && relay.delayBin(ws, bytes, meta, send)) return;
    send();
  });

  relay.injectBin = (fromCid, toCid, lane, flags, payload) => {
    const target = sockets.get(toCid);
    if (!target || target.readyState !== 1) throw Error("missing target cid " + toCid);
    const out = T.rewriteSenderBinaryFrame({lane, flags, payload}, fromCid);
    deliverBin(target, out, {from: fromCid, to: toCid, lane, flags, payload, injected: true});
  };
  relay.injectText = (fromCid, toCid, d) => {
    const target = sockets.get(toCid);
    if (!target || target.readyState !== 1) throw Error("missing target cid " + toCid);
    deliverText(target, {t: "m", from: fromCid, d});
  };

  relay.WebSocket = class {
    constructor(url) {
      this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob";
      this.id = "c" + String(++n).padStart(16, "0");
      setImmediate(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(data) {
      if (data instanceof Uint8Array || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) {
        const raw = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (!bin) { this.close(); return; }
        const parsed = T.parseClientBinaryFrame(raw);
        if (!parsed) { this.close(); return; }
        const entry = {
          from: this.id, to: parsed.to ? [...parsed.to] : null,
          lane: parsed.lane, flags: parsed.flags,
          payload: parsed.payload.slice(), wireLen: raw.byteLength
        };
        relay.binLog.push(entry);
        relay.onBin?.(this, entry);
        const out = T.rewriteSenderBinaryFrame(parsed, this.id);
        const targets = parsed.to ? new Set(parsed.to) : null;
        for (const s of sockets.values()) {
          if (s !== this && s.room === this.room && (!targets || targets.has(s.id))) {
            deliverBin(s, out, {from: this.id, to: s.id, lane: parsed.lane, flags: parsed.flags, payload: entry.payload});
          }
        }
        return;
      }
      const m = JSON.parse(data);
      relay.textLog.push({from: this.id, m});
      if (m.t === "p") { if (echo) deliverText(this, {t: "p"}); }
      else if (m.t === "join") {
        const others = [...sockets.values()].filter(s => s.room === m.room);
        this.room = m.room; sockets.set(this.id, this); this.owner = !others.length;
        deliverText(this, {t: "joined", v: 2, ...(bin ? {bin: 1} : {}), id: this.id, peers: others.map(s => s.id), ice, ttl: 600, owner: this.owner});
        for (const s of others) deliverText(s, {t: "peer", id: this.id, joined: true});
      } else if (m.t === "m") {
        const out = {t: "m", d: m.d, from: this.id};
        for (const s of sockets.values()) {
          if (s !== this && s.room === this.room && (!m.to || m.to.includes(s.id))) deliverText(s, out);
        }
      } else if (m.t === "sig") {
        const s = sockets.get(m.to);
        if (s) deliverText(s, {t: "sig", from: this.id, d: m.d});
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; sockets.delete(this.id);
      for (const s of sockets.values()) if (s.room === this.room) deliverText(s, {t: "peer", id: this.id, joined: false});
      setImmediate(() => this.onclose?.());
    }
  };
  return relay;
}

// ---- in-process WebRTC stand-in (binary + text, optional hook on dc open) ----------------------
function fakeRTC({onDcOpen = null} = {}) {
  const offers = new Map(), all = [];
  class DataChannel {
    constructor(pc) { this.pc = pc; this.readyState = "connecting"; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.binaryType = "arraybuffer"; this.sent = 0; }
    send(data) {
      if (this.readyState !== "open") throw Error("not open");
      this.sent++;
      const other = this.pc.remote?.dc;
      const copy = data instanceof Uint8Array
        ? (other?.binaryType === "arraybuffer" ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice())
        : data;
      setImmediate(() => { if (other?.readyState === "open") other.onmessage?.({data: copy}); });
    }
    close() {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      setImmediate(() => this.onclose?.());
      const o = this.pc.remote?.dc;
      if (o && o.readyState === "open") o.close();
    }
  }
  class PeerConnection {
    constructor(config) { this.config = config; this.id = Math.random().toString(36).slice(2); this.connectionState = "new"; all.push(this); }
    createDataChannel(_label, o) { assert.equal(o.negotiated, true); assert.equal(o.ordered, true); this.dc = new DataChannel(this); return this.dc; }
    async createOffer() { return {type: "offer", sdp: "fake:" + this.id}; }
    async createAnswer() { return {type: "answer", sdp: "fake:" + this.id}; }
    async setLocalDescription(d) { this.localDescription = d; if (d.type === "offer") offers.set(this.id, this); this.connect(); }
    async setRemoteDescription(d) { this.remoteDescription = d; this.remote = offers.get(d.sdp.slice(5)) || all.find(p => p.id === d.sdp.slice(5)); this.connect(); }
    async addIceCandidate() {}
    connect() {
      const r = this.remote;
      if (!this.localDescription || !this.remoteDescription || !r) return;
      r.remote = this;
      if (r.localDescription && r.remoteDescription) setImmediate(() => {
        for (const pc of [this, r]) {
          pc.connectionState = "connected";
          if (pc.dc.readyState === "connecting") {
            pc.dc.readyState = "open";
            pc.dc.onopen?.();
            onDcOpen?.(pc);
          }
        }
      });
    }
    async getStats() {
      return new Map([
        ["T", {type: "transport", selectedCandidatePairId: "P"}],
        ["P", {type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R"}],
        ["L", {type: "local-candidate", candidateType: "host"}],
        ["R", {type: "remote-candidate", candidateType: "host"}]
      ]);
    }
    close() { this.connectionState = "closed"; this.dc?.close(); }
  }
  return {RTCPeerConnection: PeerConnection, all};
}

// ---- in-process BroadcastChannel hub for local transport tests ---------------------------------
function fakeBroadcastChannel() {
  const channels = new Map(), log = [];
  class FakeBC {
    constructor(name) {
      this.name = name; this.onmessage = null; this.closed = false;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name).add(this);
    }
    postMessage(msg) {
      if (this.closed) return;
      const cloned = {...msg, d: msg.d instanceof Uint8Array ? msg.d.slice() : msg.d, to: Array.isArray(msg.to) ? [...msg.to] : msg.to};
      log.push({name: this.name, msg: cloned});
      for (const ch of channels.get(this.name) || []) {
        if (ch !== this && !ch.closed) {
          const copy = {...cloned, d: cloned.d instanceof Uint8Array ? cloned.d.slice() : cloned.d, to: Array.isArray(cloned.to) ? [...cloned.to] : cloned.to};
          setImmediate(() => { if (!ch.closed) ch.onmessage?.({data: copy}); });
        }
      }
    }
    close() { this.closed = true; channels.get(this.name)?.delete(this); }
  }
  return {BroadcastChannel: FakeBC, log};
}

async function connectPeer(name, {relay, roomKey, salt, suite = SUITE, cryptoSuite = null, url = "wss://relay.test", path = "relay", rtc = null}) {
  const got = [], states = [];
  const t = await T.connect({
    url, roomKey, salt,
    suite: cryptoSuite ? undefined : suite,
    cryptoSuite: cryptoSuite || undefined,
    path,
    WebSocket: relay?.WebSocket,
    RTCPeerConnection: rtc?.RTCPeerConnection,
    onMessage: (kind, body, from, info) => got.push({kind, body, from, info}),
    onState: (s, d) => states.push([s, d])
  });
  return {name, t, got, states};
}

async function waitPeerReady(peers, expectedCount, label) {
  await until(
    () => peers.every(p => p.t.state === "open" && p.states.some(([s, d]) => s === "peers" && d?.peers === expectedCount)),
    label, 10000
  );
}

// ================================================================================================
require("../support/async-suite.cjs")(async () => {
  const PEER_RE = /^p[A-Za-z0-9_-]{22}$/;

  // ----------------------------------------------------------------------------------------------
  // 1. Hybrid identity & 1-RTT mutual PQ handshake + proof tamper rejection
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const sA = await T.createSuite({roomKey, salt, suite: SUITE});
    const sB = await T.createSuite({roomKey, salt, suite: SUITE});
    assert.equal(sA.protocol, 6);
    assert.equal(sA.maxBody, 64 * 1024 * 1024);
    assert.match(sA.peer, PEER_RE);
    assert.match(sB.peer, PEER_RE);

    // Proof verification & tamper rejection (ML-DSA sig, ECDSA sig, KEM pubkey, cid, epoch)
    const proof = await sA.signProof("cid-a", 1);
    const ok = await sB.verifyProof("cid-a", proof);
    assert.equal(ok?.ok, true, "valid hybrid identity proof verifies");
    assert.equal(ok.peer, sA.peer);

    const tamperDsa = {...proof, sig: {...proof.sig, dsa: flipB64(proof.sig.dsa)}};
    const tamperEcdsa = {...proof, sig: {...proof.sig, ecdsa: flipB64(proof.sig.ecdsa)}};
    const tamperKem = {...proof, pub: {...proof.pub, kem: flipB64(proof.pub.kem)}};
    const tamperEpoch = {...proof, epoch: 2};
    assert.equal(await sB.verifyProof("cid-a", tamperDsa), null, "tampered ML-DSA-65 signature rejected");
    assert.equal(await sB.verifyProof("cid-a", tamperEcdsa), null, "tampered ECDSA P-256 signature rejected");
    assert.equal(await sB.verifyProof("cid-a", tamperKem), null, "tampered ML-KEM-768+P-256 public key rejected");
    assert.equal(await sB.verifyProof("cid-other", proof), null, "wrong cid rejected");
    assert.equal(await sB.verifyProof("cid-a", tamperEpoch), null, "tampered epoch rejected");

    // 1-RTT mutual handshake directly on suites: init -> resp -> both isReady === true
    const [initS, respS] = sA.peer < sB.peer ? [sA, sB] : [sB, sA];
    const pInit = await initS.signProof("cid-i", 1), pResp = await respS.signProof("cid-r", 1);
    assert.equal((await respS.verifyProof("cid-i", pInit))?.ok, true);
    assert.equal((await initS.verifyProof("cid-r", pResp))?.ok, true);
    assert.equal(await respS.beginPairwise(initS.peer), null, "responder does not initiate pairwise handshake");
    const initMsg = await initS.beginPairwise(respS.peer);
    assert.equal(initMsg.step, "init");
    assert.equal(initMsg.to, respS.peer);
    const respMsg = await respS.acceptPairwise(initS.peer, initMsg);
    assert.equal(respMsg.step, "resp");
    assert.equal(respS.isReady(initS.peer), true, "responder ready after 1st half-RTT");
    assert.equal(await initS.finishPairwise(respS.peer, respMsg), true);
    assert.equal(initS.isReady(respS.peer), true, "initiator ready after 1 RTT");
    sA.dispose(); sB.dispose();

    // 2-peer transport handshake + wire 1-RTT count + tampered proof injection over relay
    const relay = fakeRelay({bin: true});
    const A = await connectPeer("A", {relay, roomKey, salt});
    const B = await connectPeer("B", {relay, roomKey, salt});
    await waitPeerReady([A, B], 1, "2-peer v6 PQ handshake");
    assert.equal(A.t.protocol, 6);
    assert.equal(A.t.suite, SUITE);
    assert.equal(A.t.maxBody, 64 * 1024 * 1024);
    assert.match(A.t.peer, PEER_RE);
    assert.equal(A.t.stats.bad, 0);
    assert.equal(B.t.stats.bad, 0);

    // Every pq frame is a lane-0 frame smaller than an id proof (~9 KiB): signed pq:init is ~6.2 KiB,
    // pq:resp is ~1.8 KiB. Exactly 2 pq frames = 1 RTT!
    const pqFrames = relay.binLog.filter(f => f.lane === 0 && f.payload.byteLength < 7500);
    assert.equal(pqFrames.length, 2, "1-RTT mutual PQ handshake sends exactly 2 pq frames (init + resp)");

    // Attacker injects a tampered id proof sealed with the room's valid control key.
    const evilSuite = await T.createSuite({roomKey, salt, suite: SUITE});
    const evilProof = await evilSuite.signProof("c9999999999999999", 1);
    evilProof.sig.dsa = flipB64(evilProof.sig.dsa);
    const evilInner = T.packInner("id", 1, enc.encode(JSON.stringify(evilProof)), T.constants.PAYLOAD_TYPES.JSON, false);
    const evilWire = await evilSuite.sealRaw(evilInner, {lane: 0, control: true});
    const badBefore = A.t.stats.bad;
    relay.injectBin("c9999999999999999", A.t.connectionId(), 0, 0, evilWire);
    await until(() => A.t.stats.bad > badBefore, "tampered id proof rejected on transport");
    assert.equal(A.t.paths().has(evilSuite.peer), false, "attacker not bound");
    evilSuite.dispose();

    // 3rd peer joins cleanly
    const C = await connectPeer("C", {relay, roomKey, salt});
    await waitPeerReady([A, B, C], 2, "3-peer v6 PQ handshake");
    assert.equal(A.t.paths().size, 2);
    assert.equal(B.t.paths().size, 2);
    assert.equal(C.t.paths().size, 2);
    assert.equal(A.t.stats.bad, badBefore + 1);
    assert.equal(B.t.stats.bad, 0);
    assert.equal(C.t.stats.bad, 0);
    A.t.close(); B.t.close(); C.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 2. Bootstrap hello (authMode = 0x02 ML-DSA-65 + drainPending), Broadcast Sender Keys,
  //    & 3-peer anti-spoofing (malicious B with SK_A + colluding relay rejected by C)
  // ----------------------------------------------------------------------------------------------
  {
    // 2a. Bootstrap hello before PQ completes uses authMode = 0x02 (AUTH_DSA) and drains on PQ ready.
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const heldPq = [];
    relay.delayBin = (_ws, _bytes, meta, send) => {
      if (meta.lane === 0 && meta.payload.byteLength < 7500) { heldPq.push(send); return true; }
      return false;
    };
    const A = await connectPeer("A", {relay, roomKey, salt});
    const B = await connectPeer("B", {relay, roomKey, salt});
    // Wait until pq:init is held (meaning id proofs have bound on at least the initiator).
    await until(() => heldPq.length >= 1, "pq:init held while id proofs bound");
    await tick(30);
    await A.t.send("hello", {boot: "pre-pq-dsa"});
    await until(() => relay.binLog.some(f => f.from === A.t.connectionId() && f.lane === 1 && f.payload[1] === 2), "A sent bootstrap broadcast");
    const bootFrame = relay.binLog.find(f => f.from === A.t.connectionId() && f.lane === 1 && f.payload[1] === 2);
    const bootAuthMode = (bootFrame.payload[2] >>> 2) & 0x03;
    assert.equal(bootAuthMode, 2, "pre-PQ bootstrap hello uses authMode = 0x02 (ML-DSA-65)");
    await tick(30);
    assert.equal(B.got.some(m => m.body?.boot === "pre-pq-dsa"), false, "bootstrap hello deferred until PQ completes");
    // Release PQ handshake frames -> drainPending decrypts and delivers the bootstrap hello!
    relay.delayBin = null;
    while (heldPq.length) heldPq.shift()();
    await until(() => B.got.some(m => m.kind === "hello" && m.body?.boot === "pre-pq-dsa"), "drainPending delivers bootstrap hello after PQ completes");
    assert.equal(B.t.stats.bad, 0);
    A.t.close(); B.t.close();
  }

  // 2b, 3, 4: 3-peer room (A, B, C) testing Broadcast Sender Keys, Anti-Spoofing,
  //           Unicast pairwise confidentiality, and PCS rekey on onPeerLeft
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});

    // Capture A's raw 32-byte Sender Key when A creates its suite (so malicious B truly holds SK_A,
    // exactly as B legitimately learns SK_A via wrapSenderKey in the real protocol!).
    const importedRawKeys = [];
    const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    crypto.subtle.importKey = function (fmt, keyData, algo, extractable, usages) {
      if (fmt === "raw" && algo?.name === "AES-GCM" && (keyData instanceof Uint8Array || ArrayBuffer.isView(keyData)) && keyData.byteLength === 32) {
        importedRawKeys.push(new Uint8Array(keyData.buffer, keyData.byteOffset, keyData.byteLength).slice());
      }
      return origImportKey(fmt, keyData, algo, extractable, usages);
    };
    let suiteA, suiteB, suiteC, skABytes;
    try {
      suiteA = await T.createSuite({roomKey, salt, suite: SUITE});
      skABytes = importedRawKeys.at(-1);
      suiteB = await T.createSuite({roomKey, salt, suite: SUITE});
      suiteC = await T.createSuite({roomKey, salt, suite: SUITE});
    } finally {
      crypto.subtle.importKey = origImportKey;
    }
    assert.equal(skABytes?.byteLength, 32, "captured A's 32-byte Sender Key (gen 1)");

    // Keep suiteC alive after C.close() so we can prove eavesdropping C cannot decrypt post-leave gen=2 frames.
    const realDisposeC = suiteC.dispose.bind(suiteC);
    suiteC.dispose = () => {};

    const A = await connectPeer("A", {relay, roomKey, salt, cryptoSuite: suiteA});
    const B = await connectPeer("B", {relay, roomKey, salt, cryptoSuite: suiteB});
    const C = await connectPeer("C", {relay, roomKey, salt, cryptoSuite: suiteC});
    await waitPeerReady([A, B, C], 2, "3-peer room PQ ready");

    // 2b. Broadcast Sender Keys: A broadcasts once, both B and C verify pairwise MACs & decrypt.
    relay.binLog.length = 0;
    await A.t.send("ops", {fromA: "legit-broadcast"});
    await until(() => B.got.some(m => m.body?.fromA === "legit-broadcast") && C.got.some(m => m.body?.fromA === "legit-broadcast"), "A broadcast reaches B and C");
    const bcastFrames = relay.binLog.filter(f => f.from === A.t.connectionId() && f.lane === 1);
    assert.equal(bcastFrames.length, 1, "broadcast encrypted once (single relay frame)");
    const bWire = bcastFrames[0].payload;
    assert.equal(bWire[1], 2, "FT_BROADCAST");
    assert.equal((bWire[2] >>> 2) & 0x03, 1, "AUTH_MAC");
    assert.equal(bWire[bWire.byteLength - 1], 2, "2 pairwise MAC entries (for B and C)");
    assert.equal(B.t.stats.bad, 0);
    assert.equal(C.t.stats.bad, 0);

    // 2c. Anti-spoofing: malicious B knows SK_A (gen 1) and colludes with relay to forge a broadcast claiming sender = A!
    const peerBytesA = WaffleBase64.decode(A.t.peer.slice(1).replace(/-/g, "+").replace(/_/g, "/") + "==");
    const peerBytesC = WaffleBase64.decode(C.t.peer.slice(1).replace(/-/g, "+").replace(/_/g, "/") + "==");
    const forgedInner = T.packInner("ops", 500, enc.encode(JSON.stringify({spoofedByB: true})), T.constants.PAYLOAD_TYPES.JSON, false);
    const hdr = new Uint8Array(36), hv = new DataView(hdr.buffer);
    hdr[0] = 6; hdr[1] = 2; hdr[2] = 1 | (1 << 2); hdr[3] = 0; // v6, FT_BROADCAST, lane=1, AUTH_MAC
    hv.setUint32(4, 1, false); // keyGen = 1
    hdr.set(peerBytesA, 8);
    hv.setUint32(24, 1, false); // IV prefix = keyGen (1)
    hv.setUint32(28, 0, false);
    hv.setUint32(32, 99999, false); // fresh counter
    const roomBytes = enc.encode(A.t.room);
    const aad = new Uint8Array(10 + roomBytes.byteLength + 1 + 24);
    aad.set(enc.encode("waffle-v6|"), 0);
    aad.set(roomBytes, 10);
    aad[10 + roomBytes.byteLength] = 0x7c;
    aad.set(hdr.subarray(0, 24), 11 + roomBytes.byteLength);
    const skAKey = await crypto.subtle.importKey("raw", skABytes, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
    const forgedCt = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: hdr.subarray(24, 36), additionalData: aad}, skAKey, forgedInner));
    // B appends a MAC entry tagged with C's 4-byte peerTag, computed with a wrong/B-controlled MAC key (B lacks mac_{A->C}).
    const bodyLen = 36 + forgedCt.byteLength;
    const forgedWire = new Uint8Array(bodyLen + 20 + 1);
    forgedWire.set(hdr, 0);
    forgedWire.set(forgedCt, 36);
    const fakeDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", forgedWire.subarray(0, bodyLen)));
    const wrongMacKey = prngBytes(32, 0xBADB01);
    const macInput = new Uint8Array(14 + 32 + 32);
    macInput.set(enc.encode("waffle-mac-v6|"), 0);
    macInput.set(wrongMacKey, 14);
    macInput.set(fakeDigest, 46);
    const bogusTag = WaffleNoble.shake256(macInput, {dkLen: 16});
    forgedWire.set(peerBytesC.subarray(0, 4), bodyLen);
    forgedWire.set(bogusTag, bodyLen + 4);
    forgedWire[forgedWire.byteLength - 1] = 1;

    const cBad0 = C.t.stats.bad;
    relay.injectBin(A.t.connectionId(), C.t.connectionId(), 1, 0, forgedWire);
    await until(() => C.t.stats.bad === cBad0 + 1, "C rejects B+relay forged broadcast claiming sender=A");
    await tick(30);
    assert.equal(C.got.some(m => m.body?.spoofedByB), false, "forged broadcast never delivered to C");

    // Also reject count === 0 unauthenticated broadcast trailer
    const zeroMacWire = new Uint8Array(bodyLen + 1);
    zeroMacWire.set(forgedWire.subarray(0, bodyLen), 0);
    zeroMacWire[bodyLen] = 0;
    relay.injectBin(A.t.connectionId(), C.t.connectionId(), 1, 0, zeroMacWire);
    await until(() => C.t.stats.bad === cBad0 + 2, "C rejects count=0 broadcast trailer");

    // --------------------------------------------------------------------------------------------
    // 3. Unicast pairwise confidentiality: A -> B snapshot copied by malicious relay to C
    // --------------------------------------------------------------------------------------------
    relay.binLog.length = 0;
    await A.t.send("snapshot", {to: B.t.peer, secret: "unicast-only-for-B"});
    await until(() => B.got.some(m => m.kind === "snapshot" && m.body?.secret === "unicast-only-for-B"), "B receives unicast snapshot");
    const unicastFrame = relay.binLog.find(f => f.from === A.t.connectionId() && f.lane === 3);
    assert.ok(unicastFrame, "unicast snapshot logged on relay");
    assert.equal(unicastFrame.payload[1], 3, "FT_UNICAST");
    assert.equal((unicastFrame.payload[2] >>> 2) & 0x03, 0, "AUTH_AEAD");
    assert.deepEqual(unicastFrame.to, [B.t.connectionId()], "unicast addressed only to B's CID");

    // Malicious relay copies that exact unicast ciphertext to C claiming from = cid_A!
    const cBadBeforeCopy = C.t.stats.bad;
    relay.injectBin(A.t.connectionId(), C.t.connectionId(), 3, 0, unicastFrame.payload);
    await until(() => C.t.stats.bad === cBadBeforeCopy + 1, "C fails to decrypt A->B unicast ciphertext");
    await tick(30);
    assert.equal(C.got.some(m => m.body?.secret === "unicast-only-for-B"), false, "C never receives B's unicast secret");

    // --------------------------------------------------------------------------------------------
    // 4. PCS rekey on onPeerLeft: C leaves -> A rotates SK_A (gen=2) and rekeys B only
    // --------------------------------------------------------------------------------------------
    const cidC = C.t.connectionId();
    relay.binLog.length = 0;
    C.t.close();
    await until(() => A.states.some(([s, d]) => s === "left" && d?.peer === C.t.peer) &&
                      B.states.some(([s, d]) => s === "left" && d?.peer === C.t.peer), "A and B observe C left");
    // Wait for A's rekey control frame to B.
    await until(() => relay.binLog.some(f => f.from === A.t.connectionId() && f.lane === 0), "A sends rekey control frame");
    await tick(30);
    const rekeysFromA = relay.binLog.filter(f => f.from === A.t.connectionId() && f.lane === 0);
    assert.ok(rekeysFromA.length >= 1, "A sent rekey");
    assert.ok(rekeysFromA.every(f => Array.isArray(f.to) && f.to.includes(B.t.connectionId()) && !f.to.includes(cidC)),
      "rekey sent ONLY to B, never to departed C");

    relay.binLog.length = 0;
    await A.t.send("ops", {postLeave: "pcs-gen2-secret"});
    await until(() => B.got.some(m => m.body?.postLeave === "pcs-gen2-secret"), "B decrypts A's post-departure gen=2 broadcast");
    assert.equal(B.t.stats.bad, 0, "B had zero bad frames across PCS rekey");

    const gen2Frame = relay.binLog.find(f => f.from === A.t.connectionId() && f.lane === 1);
    assert.ok(gen2Frame, "captured A's post-departure broadcast");
    const gen2Wire = gen2Frame.payload;
    assert.equal(new DataView(gen2Wire.buffer, gen2Wire.byteOffset, 8).getUint32(4, false), 2, "keyGen rotated to 2");
    assert.equal(gen2Wire[gen2Wire.byteLength - 1], 1, "only 1 pairwise MAC entry (B only, C excluded)");

    // Eavesdropping C (holding all pre-departure keys) CANNOT decrypt gen=2 broadcast!
    await assert.rejects(suiteC.openRaw(gen2Wire, {lane: 1, expectedSender: A.t.peer}), /.+/, "departed C's suite cannot open gen=2 broadcast");
    // Even bypassing MAC verification and trying AES-GCM directly with old SK_A (gen 1) fails!
    const gen2CtEnd = gen2Wire.byteLength - (1 + 20 * gen2Wire[gen2Wire.byteLength - 1]);
    const gen2Aad = new Uint8Array(10 + roomBytes.byteLength + 1 + 24);
    gen2Aad.set(enc.encode("waffle-v6|"), 0);
    gen2Aad.set(roomBytes, 10);
    gen2Aad[10 + roomBytes.byteLength] = 0x7c;
    gen2Aad.set(gen2Wire.subarray(0, 24), 11 + roomBytes.byteLength);
    await assert.rejects(
      crypto.subtle.decrypt({name: "AES-GCM", iv: gen2Wire.subarray(24, 36), additionalData: gen2Aad}, skAKey, gen2Wire.subarray(36, gen2CtEnd)),
      /.+/,
      "old SK_A (gen 1) cannot decrypt gen=2 ciphertext"
    );

    realDisposeC();
    A.t.close(); B.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 5. 3-peer local BroadcastChannel unicast isolation + legacy text relay (bin: 0 b1: fallback)
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const bc = fakeBroadcastChannel();
    await withGlobals({BroadcastChannel: bc.BroadcastChannel}, async () => {
      const L1 = await connectPeer("L1", {url: "local", roomKey, salt});
      const L2 = await connectPeer("L2", {url: "local", roomKey, salt});
      const L3 = await connectPeer("L3", {url: "local", roomKey, salt});
      await waitPeerReady([L1, L2, L3], 2, "3-peer local BroadcastChannel PQ ready");

      assert.ok(bc.log.some(e => Array.isArray(e.msg.to) && e.msg.to.length === 1 && e.msg.l === 0),
        "local BroadcastChannel stamps unicast `to` on pq control frames");

      await L1.t.send("ops", {localAll: 7});
      await L2.t.send("snapshot", {to: L3.t.peer, localUni: "for-L3"});
      await until(() => L2.got.some(m => m.body?.localAll === 7) && L3.got.some(m => m.body?.localAll === 7), "local broadcast delivered to both");
      await until(() => L3.got.some(m => m.body?.localUni === "for-L3"), "local unicast delivered to L3");
      await tick(30);
      assert.equal(L1.got.some(m => m.body?.localUni), false, "local unicast isolated from L1");
      assert.deepEqual([L1.t.stats.bad, L2.t.stats.bad, L3.t.stats.bad], [0, 0, 0], "0 bad frames on 3-peer local BroadcastChannel");
      L1.t.close(); L2.t.close(); L3.t.close();
    });

    // Legacy text relay (bin: 0 -> b1:<lane>:<flags>:<b64> fallback)
    const textRelay = fakeRelay({bin: false});
    const T1 = await connectPeer("T1", {relay: textRelay, roomKey, salt});
    const T2 = await connectPeer("T2", {relay: textRelay, roomKey, salt});
    await waitPeerReady([T1, T2], 1, "legacy text relay (bin: 0) v6 PQ ready");
    await T1.t.send("ops", {viaTextFallback: true});
    await T2.t.send("snapshot", {to: T1.t.peer, replyFallback: "ok"});
    await until(() => T2.got.some(m => m.body?.viaTextFallback === true), "T2 got ops over b1: fallback");
    await until(() => T1.got.some(m => m.body?.replyFallback === "ok"), "T1 got unicast over b1: fallback");
    assert.ok(textRelay.textLog.some(e => e.m.t === "m" && typeof e.m.d === "string" && e.m.d.startsWith("b1:")),
      "bin: 0 relay carries v6 binary frames via b1: text fallback");
    assert.deepEqual([T1.t.stats.bad, T2.t.stats.bad], [0, 0], "0 bad frames on b1: text fallback");
    T1.t.close(); T2.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 6. WebRTC dc.onopen-before-PQ deadlock regression
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const heldResp = [];
    let smallCtrlCount = 0;
    let dcOpenedCount = 0;
    const rtc = fakeRTC({onDcOpen: () => { dcOpenedCount++; }});
    // Let id proofs and pq:init (1st pq lane-0 frame) through, hold pq:resp (2nd pq lane-0 frame)!
    relay.delayBin = (_ws, _bytes, meta, send) => {
      if (meta.lane === 0 && meta.payload.byteLength < 7500) {
        if (++smallCtrlCount >= 2) { heldResp.push(send); return true; }
      }
      return false;
    };

    const A = await connectPeer("A", {relay, rtc, roomKey, salt, path: "auto"});
    const B = await connectPeer("B", {relay, rtc, roomKey, salt, path: "auto"});

    // Wait until BOTH dc.onopen have fired AND pq:resp is still held!
    await until(() => dcOpenedCount >= 2 && heldResp.length >= 1, "dc.onopen fired before pq:resp arrived");
    await tick(30);
    // Confirm the initiator (holding dcPendingReady) has not prematurely activated before PQ finishes.
    const initiator = A.t.peer < B.t.peer ? A : B;
    const responder = A.t.peer < B.t.peer ? B : A;
    assert.notEqual(initiator.t.paths().get(responder.t.peer), "direct", "initiator waited for PQ before activating DC");

    const t0 = Date.now();
    relay.delayBin = null;
    while (heldResp.length) heldResp.shift()();
    await until(() => A.t.paths().get(B.t.peer) === "direct" && B.t.paths().get(A.t.peer) === "direct",
      "both peers upgrade to direct promptly after pq:resp", 2000);
    await A.t.send("ops", {overDirect: 1});
    await B.t.send("ops", {overDirect: 2});
    await until(() => B.got.some(m => m.body?.overDirect === 1) && A.got.some(m => m.body?.overDirect === 2),
      "messages delivered over direct DC");
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, "dc.onopen-before-PQ resolved without deadlock in " + elapsedMs + " ms (< 500 ms)");
    assert.ok(A.t.stats.direct >= 1 && B.t.stats.direct >= 1, "traffic flowed over direct WebRTC DataChannel");
    assert.deepEqual([A.t.stats.bad, B.t.stats.bad], [0, 0]);
    A.t.close(); B.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 7 & 8. Large-board compressed Lane-3 binary chunking, cleartext FLAG_COMPRESSED === 0,
  //        and t.sendBinary (payloadType = 0x02)
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const A = await connectPeer("A", {relay, roomKey, salt});
    const B = await connectPeer("B", {relay, roomKey, salt});
    await waitPeerReady([A, B], 1, "large-board & sendBinary PQ ready");

    // 7a. 1.5 MiB repetitive board JSON snapshot: compresses < 10% of raw JSON AND cleartext FLAG_COMPRESSED === 0!
    const items = Array.from({length: 17000}, (_, i) => ({
      id: "trk-" + i, kind: "track", layer: "Top", width: 0.2, net: "GND", points: [[i % 100, 0], [(i % 100) + 5, 0]]
    }));
    const repSnap = {kind: "board-snapshot", items};
    const rawJsonBytes = enc.encode(JSON.stringify(repSnap)).byteLength;
    assert.ok(rawJsonBytes > 1.5 * 1024 * 1024, "repetitive snapshot > 1.5 MiB (" + rawJsonBytes + " B)");

    relay.binLog.length = 0;
    await A.t.send("snapshot", repSnap);
    await until(() => B.got.some(m => m.kind === "snapshot" && m.body?.kind === "board-snapshot"), "repetitive snapshot delivered", 10000);
    const gotRep = B.got.find(m => m.kind === "snapshot" && m.body?.kind === "board-snapshot");
    assert.deepEqual(gotRep.body, repSnap, "1.5 MiB repetitive snapshot round-trips identically");
    assert.equal(gotRep.info.binary, undefined, "JSON snapshot delivers info.binary falsy");

    const repFrames = relay.binLog.filter(f => f.from === A.t.connectionId());
    const repWireBytes = repFrames.reduce((sum, f) => sum + f.wireLen, 0);
    assert.ok(repWireBytes < rawJsonBytes * 0.10,
      "repetitive board JSON compressed to < 10% wire size (" + repWireBytes + " / " + rawJsonBytes + " B)");
    assert.ok(repFrames.every(f => f.lane === T.constants.LANES.BULK), "snapshot routed on Lane 3 (BULK)");
    assert.ok(repFrames.every(f => (f.flags & T.constants.FLAGS.COMPRESSED) === 0),
      "0x51 cleartext FLAG_COMPRESSED (0x08) must be 0 on compressed snapshot frames");

    // 7b. Multi-chunk incompressible-ish JSON snapshot (> 1 MiB -> >= 3 PT_CHUNK frames on Lane 3)
    const incompChunks = Array.from({length: 16}, (_, i) => WaffleBase64.encode(prngBytes(50 * 1024, 0x100 + i)));
    const bigSnap = {kind: "incomp-snapshot", chunks: incompChunks};
    const bigRawBytes = enc.encode(JSON.stringify(bigSnap)).byteLength;
    assert.ok(bigRawBytes > 1024 * 1024, "incompressible snapshot > 1 MiB (" + bigRawBytes + " B)");

    relay.binLog.length = 0;
    await A.t.send("snapshot", bigSnap);
    await until(() => B.got.some(m => m.kind === "snapshot" && m.body?.kind === "incomp-snapshot"), "multi-chunk JSON snapshot delivered", 10000);
    assert.deepEqual(B.got.find(m => m.body?.kind === "incomp-snapshot").body, bigSnap, "multi-chunk JSON snapshot round-trips identically");
    const bigFrames = relay.binLog.filter(f => f.from === A.t.connectionId() && f.lane === T.constants.LANES.BULK);
    assert.ok(bigFrames.length >= 3, "multi-chunk snapshot split into >= 3 PT_CHUNK frames on Lane 3 (got " + bigFrames.length + ")");
    assert.ok(bigFrames.every(f => (f.flags & T.constants.FLAGS.COMPRESSED) === 0), "0x51 cleartext FLAG_COMPRESSED is 0 on PT_CHUNK frames");

    // 8. t.sendBinary (payloadType = 0x02): small 1 KiB + multi-chunk 600 KiB incompressible bytes
    const smallBin = prngBytes(1024, 0x2001);
    const bigBin = prngBytes(600 * 1024, 0x2002);
    relay.binLog.length = 0;
    await A.t.sendBinary("ops", smallBin);
    await until(() => B.got.some(m => m.kind === "ops" && m.info?.binary === true), "small sendBinary delivered");
    const gotSmall = B.got.find(m => m.kind === "ops" && m.info?.binary === true);
    assert.ok(bytesEqual(gotSmall.body, smallBin), "1 KiB sendBinary byte-for-byte identical");
    assert.equal(gotSmall.info.binary, true);

    relay.binLog.length = 0;
    await A.t.sendBinary("snapshot", bigBin, {to: B.t.peer});
    await until(() => B.got.some(m => m.kind === "snapshot" && m.info?.binary === true), "600 KiB sendBinary delivered", 10000);
    const gotBigBin = B.got.find(m => m.kind === "snapshot" && m.info?.binary === true);
    assert.ok(bytesEqual(gotBigBin.body, bigBin), "600 KiB multi-chunk sendBinary byte-for-byte identical");
    assert.equal(gotBigBin.info.binary, true);
    const binChunkFrames = relay.binLog.filter(f => f.from === A.t.connectionId() && f.lane === T.constants.LANES.BULK);
    assert.ok(binChunkFrames.length >= 3, "600 KiB binary split into >= 3 PT_CHUNK frames on Lane 3");
    assert.ok(binChunkFrames.every(f => (f.flags & T.constants.FLAGS.COMPRESSED) === 0), "sendBinary frames keep cleartext FLAG_COMPRESSED === 0");
    assert.deepEqual([A.t.stats.bad, B.t.stats.bad], [0, 0]);
    A.t.close(); B.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 9. Zip-bomb & inner-flag / outer-header tamper rejection
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const suiteA = await T.createSuite({roomKey, salt, suite: SUITE});
    const suiteB = await T.createSuite({roomKey, salt, suite: SUITE});
    const A = await connectPeer("A", {relay, roomKey, salt, cryptoSuite: suiteA});
    const B = await connectPeer("B", {relay, roomKey, salt, cryptoSuite: suiteB});
    await waitPeerReady([A, B], 1, "tamper & zip-bomb PQ ready");

    // 9a. Valid-MAC/encrypted inner zip-bomb: 9 MiB zeros (> 8 MiB MAX_BODY for "restore") on lane 3
    const bombComp = await D.compress(new Uint8Array(9 * 1024 * 1024));
    assert.ok(bombComp.byteLength < 16 * 1024, "9 MiB zip-bomb fits in a single frame");
    const bombInner = T.packInner("restore", 50000, bombComp, T.constants.PAYLOAD_TYPES.JSON, true);
    const bombWire = await suiteA.sealRaw(bombInner, {lane: 3, to: B.t.peer, kind: "restore"});
    const bad0 = B.t.stats.bad;
    relay.injectBin(A.t.connectionId(), B.t.connectionId(), 3, 0, bombWire);
    await until(() => B.t.stats.bad === bad0 + 1, "inner zip-bomb rejected cleanly");
    assert.equal(B.got.some(m => m.kind === "restore"), false, "zip-bomb never delivered");

    // 9b. INNER_COMPRESSED on disallowed kinds ("cursor" and "hello") rejected
    const tinyComp = await D.compress(enc.encode('{"x":1}'));
    for (const [idx, kind] of [["cursor", 50001], ["hello", 50002]].entries()) {
      const [k, seq] = kind;
      const badInner = T.packInner(k, seq, tinyComp, T.constants.PAYLOAD_TYPES.JSON, true);
      const badWire = await suiteA.sealRaw(badInner, {lane: 1, to: B.t.peer, kind: k});
      relay.injectBin(A.t.connectionId(), B.t.connectionId(), 1, 0, badWire);
      await until(() => B.t.stats.bad === bad0 + 2 + idx, "INNER_COMPRESSED rejected on " + k);
    }

    // 9c. Outer header tamper (version, lane, reserved, keyGen) rejected by AEAD
    const validInner = T.packInner("ops", 50010, enc.encode('{"ok":1}'), T.constants.PAYLOAD_TYPES.JSON, false);
    const uniWire = await suiteA.sealRaw(validInner, {lane: 1, to: B.t.peer, kind: "ops"});
    const bcastWire = await suiteA.sealRaw(validInner, {lane: 1, kind: "ops"});
    const mutations = [
      ["version", (() => { const w = uniWire.slice(); w[0] = 7; return w; })()],
      ["lane", (() => { const w = uniWire.slice(); w[2] = (w[2] & ~0x03) | 0x02; return w; })()],
      ["reserved", (() => { const w = uniWire.slice(); w[3] = 0x01; return w; })()],
      ["keyGen", (() => { const w = bcastWire.slice(); w[7] ^= 0x01; return w; })()]
    ];
    let expectedBad = B.t.stats.bad;
    for (const [label, mutated] of mutations) {
      await assert.rejects(suiteB.openRaw(mutated, {expectedSender: A.t.peer}), /.+/, "openRaw rejects tampered " + label);
      relay.injectBin(A.t.connectionId(), B.t.connectionId(), 1, 0, mutated);
      expectedBad++;
      await until(() => B.t.stats.bad === expectedBad, "transport rejects tampered " + label);
    }

    // Session still healthy after all attacks!
    await A.t.send("ops", {afterAttacks: "healthy"});
    await until(() => B.got.some(m => m.body?.afterAttacks === "healthy"), "session remains healthy after tamper/zip-bomb");
    A.t.close(); B.t.close();
  }

  // ----------------------------------------------------------------------------------------------
  // 10. v5 <-> v6 protocol mismatch & invitation &v=6 / Protocol: 6 round-trip
  // ----------------------------------------------------------------------------------------------
  {
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const V6 = await connectPeer("V6", {relay, roomKey, salt, suite: SUITE});
    const V5 = await connectPeer("V5", {relay, roomKey, salt, suite: "v5-aes256-ecdsa"});
    await until(
      () => V6.states.some(([s, d]) => s === "incompatible" && d?.protocol === 5 && d?.ours === 6),
      "v6 peer emits incompatible(protocol: 5, ours: 6) on receiving v5 frame",
      4000
    );
    V6.t.close(); V5.t.close();

    // Invitation round-trip for v6 (&v=6 / Protocol: 6) and legacy v5 (omitting suite)
    const hostPeer = "p" + "A".repeat(22);
    const invV6 = T.invitation({relay: "wss://collab.example.org", roomKey, salt, host: hostPeer, suite: SUITE});
    assert.ok(invV6.link.includes("&v=6"), "v6 invitation link carries &v=6");
    assert.ok(invV6.text.includes("Protocol: 6"), "v6 invitation text carries Protocol: 6");
    const parsedV6Link = T.parseInvitation(invV6.link);
    const parsedV6Text = T.parseInvitation(invV6.text);
    assert.equal(parsedV6Link?.suite, SUITE, "parseInvitation(v6 link) returns v6 suite");
    assert.equal(parsedV6Text?.suite, SUITE, "parseInvitation(v6 text) returns v6 suite");
    assert.equal(parsedV6Link.host, hostPeer);
    assert.equal(parsedV6Link.salt, salt);

    const invV6Local = T.invitation({relay: "local", roomKey, salt, host: hostPeer, suite: 6});
    assert.equal(invV6Local.link, "");
    assert.ok(invV6Local.text.includes("Protocol: 6"));
    const parsedLocal = T.parseInvitation(invV6Local.text);
    assert.equal(parsedLocal?.relay, "local");
    assert.equal(parsedLocal?.suite, SUITE);

    const invV5 = T.invitation({relay: "wss://collab.example.org", roomKey, salt, host: hostPeer});
    assert.ok(!invV5.link.includes("&v=6"), "v5 invitation link omits &v=6");
    assert.ok(!invV5.text.includes("Protocol: 6"), "v5 invitation text omits Protocol: 6");
    assert.equal(T.parseInvitation(invV5.link)?.suite, undefined, "v5 link omits suite");
    assert.equal(T.parseInvitation(invV5.text)?.suite, undefined, "v5 text omits suite");
  }

  // ----------------------------------------------------------------------------------------------
  // 11. Hardening regressions: authenticated pq:init + anti-replay, fail-closed unicast,
  //     verifyProof monotonicity/P-256 curve check/expectedWho, in-flight SK sync on leave,
  //     mid-async dispose/leave non-resurrection, unauthenticated v5 non-incompatible, grace window
  // ----------------------------------------------------------------------------------------------
  {
    // 11a & 11b. Forged pq:init (missing/corrupt/wrong-signer sig) & hsId replay rejected without
    //            disturbing an existing live A <-> C session.
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const s1 = await T.createSuite({roomKey, salt, suite: SUITE});
    const s2 = await T.createSuite({roomKey, salt, suite: SUITE});
    const sEvil = await T.createSuite({roomKey, salt, suite: SUITE});
    const [initS, respS] = s1.peer < s2.peer ? [s1, s2] : [s2, s1];

    const pInit = await initS.signProof("cid-i", 1);
    const pResp = await respS.signProof("cid-r", 1);
    assert.equal((await respS.verifyProof("cid-i", pInit))?.ok, true);
    assert.equal((await initS.verifyProof("cid-r", pResp))?.ok, true);

    const realInit = await initS.beginPairwise(respS.peer);
    assert.ok(realInit.sig?.dsa && realInit.sig?.ecdsa, "pq:init carries ML-DSA-65 + ECDSA P-256 signatures");

    // Tampered ML-DSA / ECDSA / missing sig rejected before mutating state
    await assert.rejects(respS.acceptPairwise(initS.peer, {...realInit, sig: undefined}), /Bad pairwise init/i, "missing sig rejected");
    await assert.rejects(
      respS.acceptPairwise(initS.peer, {...realInit, sig: {...realInit.sig, dsa: flipB64(realInit.sig.dsa)}}),
      /Invalid pairwise init signature/i, "tampered ML-DSA sig on pq:init rejected"
    );
    await assert.rejects(
      respS.acceptPairwise(initS.peer, {...realInit, sig: {...realInit.sig, ecdsa: flipB64(realInit.sig.ecdsa)}}),
      /Invalid pairwise init signature/i, "tampered ECDSA sig on pq:init rejected"
    );
    assert.equal(respS.isReady(initS.peer), false, "failed pq:init left responder unmutated");

    // Complete legitimate handshake
    const realResp = await respS.acceptPairwise(initS.peer, realInit);
    assert.equal(await initS.finishPairwise(respS.peer, realResp), true);
    assert.equal(initS.isReady(respS.peer), true);
    assert.equal(respS.isReady(initS.peer), true);

    // Replay of recorded pq:init (same hsId) rejected without disturbing live session
    await assert.rejects(respS.acceptPairwise(initS.peer, realInit), /Replayed pairwise handshake/i, "replayed pq:init hsId rejected");

    // Colluding room member / departed peer forges a brand-new pq:init claiming to be initS -> rejected
    // and existing initS <-> respS traffic continues uninterrupted!
    const forgedHs = WaffleBase64.encode(prngBytes(16, 0xF026)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const forgedInit = {
      step: "init", to: respS.peer, hs: forgedHs,
      ct: realInit.ct, sk: realInit.sk,
      sig: {dsa: realInit.sig.dsa, ecdsa: realInit.sig.ecdsa} // sig doesn't cover forgedHs
    };
    await assert.rejects(respS.acceptPairwise(initS.peer, forgedInit), /Invalid pairwise init signature/i, "forged pq:init with mismatched hsId rejected");
    // Non-canonical base64url hsId (malleated trailing padding bits in char 22) must be rejected before seenHs/verify!
    const b64uAlph = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = b64uAlph.indexOf(realInit.hs[21]);
    const malleatedHs = realInit.hs.slice(0, 21) + b64uAlph[lastIdx ^ 1];
    await assert.rejects(
      respS.acceptPairwise(initS.peer, {...realInit, hs: malleatedHs}),
      /Invalid base64url/i, "malleated non-canonical base64url hsId replay rejected"
    );
    // Identical id proof re-verification must preserve peerIdentities object so concurrent handshakes do not abort
    const initProofAgain = await initS.signProof("cid-i-dup", 1);
    const [rVerify, rHs] = await Promise.all([
      respS.verifyProof("cid-i-dup", initProofAgain),
      initS.beginPairwise(respS.peer).then(m => respS.acceptPairwise(initS.peer, m).then(r => initS.finishPairwise(respS.peer, r)))
    ]);
    assert.equal(rVerify?.ok, true, "identical id proof re-verification succeeds alongside concurrent handshake");
    void rHs;
    const msgWire = await initS.sealRaw(enc.encode("still-alive"), {lane: 1, to: respS.peer});
    const opened = await respS.openRaw(msgWire, {lane: 1, expectedSender: initS.peer});
    assert.equal(dec.decode(opened.bytes), "still-alive", "live pairwise session undisturbed by forged/replayed pq:init");

    // 11c. Fail-closed unicast confidentiality (never falls back to FT_BROADCAST)
    await assert.rejects(
      initS.sealRaw(enc.encode("secret"), {lane: 1, to: sEvil.peer}),
      /Pairwise session not ready/i, "unicast to unready peer throws instead of falling back to broadcast"
    );
    for (const badTo of ["", "not-a-peer", [respS.peer], 42]) {
      await assert.rejects(
        initS.sealRaw(enc.encode("secret"), {lane: 1, to: badTo}),
        /Pairwise session not ready/i, "unicast with invalid opts.to throws"
      );
    }
    // Control frame forces lane=0 even if caller passed lane=1
    const ctrlWire = await initS.sealRaw(enc.encode("ctrl-ok"), {lane: 1, control: true});
    assert.equal(ctrlWire[1], 1, "FT_CONTROL");
    assert.equal(ctrlWire[2] & 0x03, 0, "FT_CONTROL forces lane=0");
    assert.equal(dec.decode((await respS.openRaw(ctrlWire, {lane: 0})).bytes), "ctrl-ok");

    // openSignal rejects inner `from` mismatch
    const badSig = await initS.sealSignal({from: sEvil.peer, offer: 1}, "cid-r");
    await assert.rejects(respS.openSignal(badSig, {toCid: "cid-r"}), /sender mismatch/i, "openSignal rejects inner from mismatch");

    s1.dispose(); s2.dispose(); sEvil.dispose();
  }

  {
    // 11d. verifyPeerProof: bogus P-256 curve point in kemPub, epoch monotonicity, expectedWho non-mutation
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const sA = await T.createSuite({roomKey, salt, suite: SUITE});
    const sB = await T.createSuite({roomKey, salt, suite: SUITE});
    const sOther = await T.createSuite({roomKey, salt, suite: SUITE});

    // Craft a fully validly-signed proof whose kemPub has a bogus P-256 point (0x04 || 64 zeros)
    const {ml_dsa65, ml_kem768_p256} = WaffleNoble;
    const dsa = ml_dsa65.keygen();
    const ec = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
    const ecPub = new Uint8Array(await crypto.subtle.exportKey("raw", ec.publicKey));
    const badKem = ml_kem768_p256.keygen().publicKey.slice();
    badKem[1184] = 0x04;
    badKem.fill(0, 1185, 1249); // (0, 0) is NOT on P-256!
    const lp = (...fields) => {
      const bufs = fields.map(f => typeof f === "string" ? enc.encode(f) : f);
      const out = new Uint8Array(bufs.reduce((n, b) => n + 4 + b.byteLength, 0));
      const v = new DataView(out.buffer);
      let at = 0;
      for (const b of bufs) { v.setUint32(at, b.byteLength, false); at += 4; out.set(b, at); at += b.byteLength; }
      return out;
    };
    const kemHash = new Uint8Array(await crypto.subtle.digest("SHA-256", badKem));
    const msg = lp("waffle-collab-id-v6", sB.room, "cid-bad-kem", "1", kemHash);
    const sigDsa = ml_dsa65.sign(msg, dsa.secretKey, {context: enc.encode("waffle-collab-id-v6")});
    const sigEc = new Uint8Array(await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, ec.privateKey, msg));
    const badKemProof = {
      pub: {dsa: WaffleBase64.encode(dsa.publicKey), ecdsa: WaffleBase64.encode(ecPub), kem: WaffleBase64.encode(badKem)},
      sig: {dsa: WaffleBase64.encode(sigDsa), ecdsa: WaffleBase64.encode(sigEc)},
      epoch: 1
    };
    assert.equal(await sB.verifyProof("cid-bad-kem", badKemProof), null, "bogus P-256 point in kemPub rejected even with valid hybrid signatures");

    // expectedWho mismatch must NOT mutate S.peerIdentities
    const pA1 = await sA.signProof("cid-a", 1);
    const mismatch = await sB.verifyProof(sOther.peer, "cid-a", pA1);
    assert.deepEqual(mismatch, {ok: false}, "expectedWho mismatch returns {ok: false}");
    if (sB.peer < sA.peer) {
      await assert.rejects(sB.beginPairwise(sA.peer), /Peer identity not verified/i, "expectedWho mismatch did not cache identity");
    }

    // Epoch monotonicity: accept epoch 2, then reject replayed epoch 1 (must NOT overwrite)
    const pA2 = await sA.signProof("cid-a", 2);
    assert.equal((await sB.verifyProof("cid-a", pA2))?.ok, true, "epoch 2 accepted");
    assert.equal(await sB.verifyProof("cid-a", pA1), null, "older epoch 1 proof rejected");

    // Same epoch with a different kemPub (new suite with same identity impossible, so simulate via persistent room)
    const sP1 = await T.createSuite({roomKey, salt, suite: SUITE, persist: true});
    const sP2 = await T.createSuite({roomKey, salt, suite: SUITE, persist: true}); // same persistent identity, fresh kemPub!
    assert.equal(sP1.peer, sP2.peer, "persist: true shares identity across suites");
    const proofP1 = await sP1.signProof("cid-p", 5);
    const proofP2 = await sP2.signProof("cid-p", 5);
    assert.notEqual(proofP1.pub.kem, proofP2.pub.kem, "distinct kemPub for same epoch");
    assert.equal((await sB.verifyProof("cid-p", proofP1))?.ok, true, "first epoch 5 kemPub accepted");
    assert.equal(await sB.verifyProof("cid-p", proofP2), null, "conflicting kemPub at same epoch 5 rejected");
    const proofP2Next = await sP2.signProof("cid-p", 6);
    assert.equal((await sB.verifyProof("cid-p", proofP2Next))?.ok, true, "newer epoch 6 kemPub accepted");

    sA.dispose(); sB.dispose(); sOther.dispose(); sP1.dispose(); sP2.dispose();
  }

  {
    // 11e. onPeerLeft(C) while A <-> B handshake is in flight converges B to gen=2 (no livelock)
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const A = await connectPeer("A", {relay, roomKey, salt});
    const C = await connectPeer("C", {relay, roomKey, salt});
    await waitPeerReady([A, C], 1, "A and C ready before B joins");

    // Hold only the A <-> B pq:resp (not C's) while C leaves mid-handshake!
    const cCid = [...relay.sockets.keys()][1];
    const heldResp = [];
    relay.delayBin = (ws, _bytes, meta, send) => {
      if (meta.lane === 0 && meta.payload.byteLength < 3000 && meta.from !== cCid && ws.id !== cCid) { heldResp.push(send); return true; }
      return false;
    };
    const B = await connectPeer("B", {relay, roomKey, salt});
    // Wait until at least one pq:resp (for A <-> B or B <-> C) is held.
    await until(() => heldResp.length >= 1, "in-flight pq:resp held");
    // Now C leaves while A <-> B handshake is still in flight!
    C.t.close();
    await until(() => A.states.some(([s, d]) => s === "left" && d?.peer === C.t.peer), "A observed C left mid-handshake");
    // Release held pq:resp frames -> A and B must sync to gen=2 with zero livelock!
    relay.delayBin = null;
    while (heldResp.length) heldResp.shift()();
    await waitPeerReady([A, B], 1, "A and B ready after C left mid-handshake");
    await A.t.send("ops", {syncAfterMidLeave: "from-A"});
    await B.t.send("ops", {syncAfterMidLeave: "from-B"});
    await until(
      () => B.got.some(m => m.body?.syncAfterMidLeave === "from-A") &&
            A.got.some(m => m.body?.syncAfterMidLeave === "from-B"),
      "A and B exchange broadcasts after mid-handshake peer departure without livelock",
      5000
    );
    assert.deepEqual([A.t.stats.bad, B.t.stats.bad], [0, 0], "0 bad frames across mid-handshake peer departure");
    A.t.close(); B.t.close();

    // Direct suite check of acceptPairwise wrap-loop re-wrapping when senderKeyGen advances mid-await
    const x1 = await T.createSuite({roomKey, salt, suite: SUITE});
    const x2 = await T.createSuite({roomKey, salt, suite: SUITE});
    const x3 = await T.createSuite({roomKey, salt, suite: SUITE});
    const [initX, respX] = x1.peer < x2.peer ? [x1, x2] : [x2, x1];
    assert.equal((await respX.verifyProof("c1", await initX.signProof("c1", 1)))?.ok, true);
    assert.equal((await initX.verifyProof("c2", await respX.signProof("c2", 1)))?.ok, true);
    assert.equal((await respX.verifyProof("c3", await x3.signProof("c3", 1)))?.ok, true);
    assert.equal((await x3.verifyProof("c2", await respX.signProof("c2", 2)))?.ok, true);
    // Establish respX <-> x3 so onPeerLeft(x3) actually rotates respX's SK!
    const [i3, r3] = respX.peer < x3.peer ? [respX, x3] : [x3, respX];
    const m3 = await i3.beginPairwise(r3.peer);
    await i3.finishPairwise(r3.peer, await r3.acceptPairwise(i3.peer, m3));
    const initXMsg = await initX.beginPairwise(respX.peer);
    // Trigger respX.onPeerLeft(x3.peer) right when respX calls subtle.encrypt (inside wrapSenderKey)
    const origEnc = crypto.subtle.encrypt.bind(crypto.subtle);
    let triggered = false;
    crypto.subtle.encrypt = function (...args) {
      if (!triggered) { triggered = true; respX.onPeerLeft(x3.peer); }
      return origEnc(...args);
    };
    let respXMsg;
    try { respXMsg = await respX.acceptPairwise(initX.peer, initXMsg); }
    finally { crypto.subtle.encrypt = origEnc; }
    assert.equal(triggered, true, "simulated peer leave during acceptPairwise wrapSenderKey");
    await initX.finishPairwise(respX.peer, respXMsg);
    const gen2Wire = await respX.sealRaw(enc.encode("resp-gen2"), {lane: 1});
    assert.equal(new DataView(gen2Wire.buffer, gen2Wire.byteOffset, 8).getUint32(4, false), 2, "respX broadcast is gen 2");
    assert.equal(dec.decode((await initX.openRaw(gen2Wire, {lane: 1, expectedSender: respX.peer})).bytes), "resp-gen2", "initX got respX gen 2 in pq:resp");

    // Direct suite check of finishPairwise sending rekey(gen=2) when initS rotates mid-handshake
    const y1 = await T.createSuite({roomKey, salt, suite: SUITE});
    const y2 = await T.createSuite({roomKey, salt, suite: SUITE});
    const y3 = await T.createSuite({roomKey, salt, suite: SUITE});
    const [initY, respY] = y1.peer < y2.peer ? [y1, y2] : [y2, y1];
    assert.equal((await respY.verifyProof("cy1", await initY.signProof("cy1", 1)))?.ok, true);
    assert.equal((await initY.verifyProof("cy2", await respY.signProof("cy2", 1)))?.ok, true);
    assert.equal((await initY.verifyProof("cy3", await y3.signProof("cy3", 1)))?.ok, true);
    assert.equal((await y3.verifyProof("cy1", await initY.signProof("cy1", 2)))?.ok, true);
    const [iy3, ry3] = initY.peer < y3.peer ? [initY, y3] : [y3, initY];
    const my3 = await iy3.beginPairwise(ry3.peer);
    await iy3.finishPairwise(ry3.peer, await ry3.acceptPairwise(iy3.peer, my3));
    const initYMsg = await initY.beginPairwise(respY.peer); // sentSkGen = 1
    const respYMsg = await respY.acceptPairwise(initY.peer, initYMsg);
    // y3 leaves initY BEFORE initY processes respYMsg -> initY rotates to gen=2 while respY is still pendingHs!
    await initY.onPeerLeft(y3.peer);
    const syncRekeys = [];
    await initY.finishPairwise(respY.peer, respYMsg, {sendControl: (body, to) => { syncRekeys.push({body, to}); }});
    assert.equal(syncRekeys.length, 1, "finishPairwise emitted sync rekey after mid-handshake rotation");
    assert.equal(syncRekeys[0].to, respY.peer);
    assert.equal(syncRekeys[0].body.step, "rekey");
    assert.equal(syncRekeys[0].body.gen, 2);
    await respY.onControl(initY.peer, syncRekeys[0].body);
    const initGen2Wire = await initY.sealRaw(enc.encode("init-gen2"), {lane: 1});
    assert.equal(new DataView(initGen2Wire.buffer, initGen2Wire.byteOffset, 8).getUint32(4, false), 2);
    assert.equal(dec.decode((await respY.openRaw(initGen2Wire, {lane: 1, expectedSender: initY.peer})).bytes), "init-gen2");
    // Leaving an unknown peer must NOT rotate senderKeyGen
    await initY.onPeerLeft("p" + "Z".repeat(22));
    const stillGen2 = await initY.sealRaw(enc.encode("still-gen2"), {lane: 1});
    assert.equal(new DataView(stillGen2.buffer, stillGen2.byteOffset, 8).getUint32(4, false), 2, "unknown peer leave does not rotate SK");

    x1.dispose(); x2.dispose(); x3.dispose();
    y1.dispose(); y2.dispose(); y3.dispose();
  }

  {
    // 11f. dispose() mid-async and onPeerLeft mid-async do not resurrect pairwise/pendingHs
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const s1 = await T.createSuite({roomKey, salt, suite: SUITE});
    const s2 = await T.createSuite({roomKey, salt, suite: SUITE});
    const [initS, respS] = s1.peer < s2.peer ? [s1, s2] : [s2, s1];
    assert.equal((await respS.verifyProof("c1", await initS.signProof("c1", 1)))?.ok, true);
    assert.equal((await initS.verifyProof("c2", await respS.signProof("c2", 1)))?.ok, true);
    const initMsg = await initS.beginPairwise(respS.peer);

    // onPeerLeft mid-acceptPairwise must abort and never resurrect pairwise
    const pAccept = respS.acceptPairwise(initS.peer, initMsg);
    respS.onPeerLeft(initS.peer);
    await assert.rejects(pAccept, /Peer left/i, "onPeerLeft mid-acceptPairwise rejects");
    assert.equal(respS.isReady(initS.peer), false, "peer not resurrected after onPeerLeft");

    // dispose() mid-beginPairwise must abort and never populate pendingHs
    const s3 = await T.createSuite({roomKey, salt, suite: SUITE});
    const s4 = await T.createSuite({roomKey, salt, suite: SUITE});
    const [iD, rD] = s3.peer < s4.peer ? [s3, s4] : [s4, s3];
    assert.equal((await iD.verifyProof("c4", await rD.signProof("c4", 1)))?.ok, true);
    const pBegin = iD.beginPairwise(rD.peer);
    iD.dispose();
    await assert.rejects(pBegin, /disposed/i, "dispose() mid-beginPairwise rejects");
    assert.equal(iD.isReady(rD.peer), false);
    s1.dispose(); s2.dispose(); rD.dispose();
  }

  {
    // 11g. Unauthenticated v5 frame (wrong room key) does NOT emit incompatible
    const roomKey1 = T.newRoomKey(), roomKey2 = T.newRoomKey(), salt = T.newSalt();
    const relay = fakeRelay({bin: true});
    const V6 = await connectPeer("V6", {relay, roomKey: roomKey1, salt, suite: SUITE});
    await until(() => V6.t.state === "open", "V6 open");
    const wrongV5 = await T.createSuite({roomKey: roomKey2, salt, suite: "v5-aes256-ecdsa"});
    const wrongFrame = await wrongV5.seal({p: wrongV5.peer, s: 1, t: "hello", b: {hi: 1}});
    const bad0 = V6.t.stats.bad;
    relay.injectText("c9999999999999998", V6.t.connectionId(), wrongFrame);
    await until(() => V6.t.stats.bad > bad0, "unauthenticated v5 frame counted as bad");
    await tick(30);
    assert.equal(
      V6.states.some(([s]) => s === "incompatible"),
      false,
      "unauthenticated v5 frame (wrong room key) must NOT emit incompatible"
    );
    wrongV5.dispose();
    V6.t.close();
  }

  {
    // 11h. REKEY_GRACE_FRAMES (16) grace window accepts up to 16 in-flight old-gen frames, rejects 17th
    const roomKey = T.newRoomKey(), salt = T.newSalt();
    const sA = await T.createSuite({roomKey, salt, suite: SUITE});
    const sB = await T.createSuite({roomKey, salt, suite: SUITE});
    const sC = await T.createSuite({roomKey, salt, suite: SUITE});
    const pair = async (x, y) => {
      const [i, r] = x.peer < y.peer ? [x, y] : [y, x];
      assert.equal((await r.verifyProof("ci", await i.signProof("ci", 1)))?.ok, true);
      assert.equal((await i.verifyProof("cr", await r.signProof("cr", 1)))?.ok, true);
      const im = await i.beginPairwise(r.peer);
      await i.finishPairwise(r.peer, await r.acceptPairwise(i.peer, im));
    };
    await pair(sA, sB);
    await pair(sA, sC);

    // Seal 17 gen=1 frames from A before rotating to gen=2
    const inFlight = [];
    for (let i = 0; i < 17; i++) inFlight.push(await sA.sealRaw(enc.encode("inflight-" + i), {lane: 1}));

    // Rotate A to gen=2 by removing C and delivering rekey to B
    const sentRekeys = [];
    await sA.onPeerLeft(sC.peer, {sendControl: (body, to) => { sentRekeys.push({body, to}); }});
    assert.equal(sentRekeys.length, 1);
    assert.equal(sentRekeys[0].to, sB.peer);
    assert.equal(sentRekeys[0].body.gen, 2);
    await sB.onControl(sA.peer, sentRekeys[0].body);

    // B accepts 16 in-flight gen=1 frames during the grace window, then rejects the 17th
    for (let i = 0; i < 16; i++) {
      const res = await sB.openRaw(inFlight[i], {lane: 1, expectedSender: sA.peer});
      assert.equal(dec.decode(res.bytes), "inflight-" + i);
    }
    await assert.rejects(
      sB.openRaw(inFlight[16], {lane: 1, expectedSender: sA.peer}),
      /Expired sender key generation/i,
      "17th old-gen frame rejected after REKEY_GRACE_FRAMES (16)"
    );
    // And gen=2 frame opens cleanly!
    const gen2Frame = await sA.sealRaw(enc.encode("gen2-ok"), {lane: 1});
    assert.equal(dec.decode((await sB.openRaw(gen2Frame, {lane: 1, expectedSender: sA.peer})).bytes), "gen2-ok");
    sA.dispose(); sB.dispose(); sC.dispose();
  }

  console.log("collab-crypto-pq: ok (hybrid identity & 1-RTT PQ handshake, proof tamper rejection, bootstrap ML-DSA-65 + drainPending, Sender Keys + anti-spoofing, unicast confidentiality, PCS rekey on leave, 3-peer BroadcastChannel + b1: fallback, WebRTC dc.onopen-before-PQ, compressed Lane-3 chunking + FLAG_COMPRESSED=0, sendBinary, zip-bomb & header tamper, v5/v6 mismatch & invitations, hardening regressions)");
}, {exit: true});
