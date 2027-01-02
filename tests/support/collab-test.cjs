"use strict";
// Shared test helpers for collaboration & raw-DEFLATE suites (tests/core/deflate-raw.cjs,
// tests/project/collab-transport.cjs, tests/project/collab-crypto-pq.cjs). Works under both Node
// and macOS JavaScriptCore (no top-level Node-only modules beyond node:assert/strict).
const assert = require("node:assert/strict");

function prngBytes(len, seed = 0x12345678) {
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

const nextTurn = typeof setImmediate === "function"
  ? fn => setImmediate(fn)
  : fn => setTimeout(fn, 0);

async function drainMicrotasks(turns = 3) {
  for (let i = 0; i < turns; i++) await new Promise(nextTurn);
}

async function pairSuites(x, y, {cidPrefix = "c", epoch = 1} = {}) {
  const [initiator, responder] = x.peer < y.peer ? [x, y] : [y, x];
  const cidI = cidPrefix + "-i", cidR = cidPrefix + "-r";
  assert.equal((await responder.verifyProof(cidI, await initiator.signProof(cidI, epoch)))?.ok, true);
  assert.equal((await initiator.verifyProof(cidR, await responder.signProof(cidR, epoch)))?.ok, true);
  const initMsg = await initiator.beginPairwise(responder.peer);
  const respMsg = await responder.acceptPairwise(initiator.peer, initMsg);
  assert.equal(await initiator.finishPairwise(responder.peer, respMsg), true);
  return {initiator, responder};
}

// Unified in-process relay supporting protocol v2 JSON text and routed binary op=0x2 (0x51) frames,
// inspection logs (`log`, `binLog`, `textLog`), delay/drop/stall hooks, and raw frame injection.
function fakeRelay({bin = false, ice = [], echo = true} = {}) {
  const T = () => globalThis.WaffleCollabTransport;
  const sockets = new Map();
  const relay = {
    sockets, log: [], binLog: [], textLog: [], drop: null, echo,
    stalled: new Set(), refuse: false, unheard: [], onAnswer: null,
    delay: null, delayBin: null, onBin: null
  };
  let n = 0;

  const postText = (ws, obj) => nextTurn(() => {
    if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
    const send = () => {
      if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
      ws.onmessage?.({data: JSON.stringify(obj)});
      if (obj.t === "p") relay.onAnswer?.(ws);
    };
    if (relay.delay && relay.delay(ws, obj, send)) return;
    send();
  });

  const postBin = (ws, bytes, meta) => nextTurn(() => {
    if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
    const send = () => {
      if (ws.readyState !== 1 || relay.stalled.has(ws)) return;
      const data = ws.binaryType === "arraybuffer"
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : bytes.slice();
      ws.onmessage?.({data});
    };
    if (relay.delayBin && relay.delayBin(ws, bytes, meta, send)) return;
    send();
  });

  relay.cut = id => sockets.get(id)?.close();
  relay.injectBin = (fromCid, toCid, lane, flags, payload) => {
    const target = sockets.get(toCid);
    if (!target || target.readyState !== 1) throw Error("missing target cid " + toCid);
    const out = T().rewriteSenderBinaryFrame({lane, flags, payload}, fromCid);
    postBin(target, out, {from: fromCid, to: toCid, lane, flags, payload, injected: true});
  };
  relay.injectText = (fromCid, toCid, d) => {
    const target = sockets.get(toCid);
    if (!target || target.readyState !== 1) throw Error("missing target cid " + toCid);
    postText(target, {t: "m", from: fromCid, d});
  };

  relay.WebSocket = class {
    constructor(url) {
      this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob";
      this.id = "c" + String(++n).padStart(16, "0");
      nextTurn(() => {
        if (relay.refuse) { this.readyState = 3; this.onclose?.(); }
        else { this.readyState = 1; this.onopen?.(); }
      });
    }
    send(data) {
      if (data instanceof Uint8Array || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) {
        const raw = data instanceof Uint8Array ? data
          : data instanceof ArrayBuffer ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (relay.stalled.has(this)) { relay.unheard.push({from: this.id, t: "bin", size: raw.byteLength}); return; }
        relay.log.push({from: this.id, bin: raw});
        if (!bin) { this.close(); return; }
        const parsed = T().parseClientBinaryFrame(raw);
        if (!parsed) { this.close(); return; }
        const entry = {
          from: this.id, to: parsed.to ? [...parsed.to] : null,
          lane: parsed.lane, flags: parsed.flags,
          payload: parsed.payload.slice(), wireLen: raw.byteLength
        };
        relay.binLog.push(entry);
        relay.onBin?.(this, entry);
        const out = T().rewriteSenderBinaryFrame(parsed, this.id);
        const targets = parsed.to ? new Set(parsed.to) : null;
        for (const s of sockets.values()) {
          if (s !== this && s.room === this.room && (!targets || targets.has(s.id))) {
            postBin(s, out, {from: this.id, to: s.id, lane: parsed.lane, flags: parsed.flags, payload: entry.payload});
          }
        }
        return;
      }
      if (relay.stalled.has(this)) { relay.unheard.push({from: this.id, t: JSON.parse(data).t, size: data.length}); return; }
      const m = JSON.parse(data);
      relay.log.push({from: this.id, m});
      relay.textLog.push({from: this.id, m});
      if (m.t === "p") { if (relay.echo) postText(this, {t: "p"}); }
      else if (m.t === "join") {
        const others = [...sockets.values()].filter(s => s.room === m.room);
        this.room = m.room; sockets.set(this.id, this); this.owner = !others.length;
        postText(this, {t: "joined", v: 2, ...(bin ? {bin: 1} : {}), id: this.id, peers: others.map(s => s.id), ice, ttl: 600, owner: this.owner});
        for (const s of others) postText(s, {t: "peer", id: this.id, joined: true});
      } else if (m.t === "m") {
        const out = {t: "m", d: m.d, from: this.id};
        for (const s of sockets.values()) {
          if (s !== this && s.room === this.room && (!m.to || m.to.includes(s.id)) && !relay.drop?.(this, s, m)) postText(s, out);
        }
      } else if (m.t === "sig") {
        const s = sockets.get(m.to);
        if (s) postText(s, {t: "sig", from: this.id, d: m.d});
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; sockets.delete(this.id);
      for (const s of sockets.values()) if (s.room === this.room) postText(s, {t: "peer", id: this.id, joined: false});
      nextTurn(() => this.onclose?.());
    }
  };
  return relay;
}

// Unified in-process WebRTC stand-in: negotiated, ordered DataChannel per pair (text + binary).
function fakeRTC({fail = false, relayed = false, onDcOpen = null} = {}) {
  const offers = new Map(), all = [];
  class DataChannel {
    constructor(pc) {
      this.pc = pc; this.readyState = "connecting"; this.bufferedAmount = 0;
      this.bufferedAmountLowThreshold = 0; this.binaryType = "arraybuffer";
      this.sent = 0; this.stall = false;
    }
    send(data) {
      if (this.readyState !== "open") throw Error("not open");
      this.sent++;
      const sz = typeof data === "string" ? data.length : data.byteLength;
      if (this.stall) { this.bufferedAmount += sz; return; }
      const other = this.pc.remote?.dc;
      const copy = data instanceof Uint8Array
        ? (other?.binaryType === "arraybuffer"
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data.slice())
        : data;
      nextTurn(() => { if (other?.readyState === "open") other.onmessage?.({data: copy}); });
    }
    close() {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      nextTurn(() => this.onclose?.());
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
      if (fail) { nextTurn(() => { this.connectionState = "failed"; this.onconnectionstatechange?.(); }); return; }
      if (r.localDescription && r.remoteDescription) nextTurn(() => {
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
        ["L", {type: "local-candidate", candidateType: relayed ? "relay" : "host"}],
        ["R", {type: "remote-candidate", candidateType: "srflx"}]
      ]);
    }
    close() { this.connectionState = "closed"; this.dc?.close(); }
  }
  return {RTCPeerConnection: PeerConnection, all};
}

module.exports = {prngBytes, bytesEqual, drainMicrotasks, pairSuites, fakeRelay, fakeRTC};
