"use strict";
// @ts-check
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// Pairing codes: a live session between computers with no server (docs/collaboration.md, Other ways
// to connect). The host makes one code per guest: a WebRTC offer (all candidates gathered, no STUN or
// TURN) and the session's invitation, compressed. The guest answers with a reply code. The data
// channel between them then carries the guest's ordinary relay protocol (collab-transport.js): the
// host passes it to the session's relay server, or, in a session without one, to a small relay in
// the host's own window (hub). Everything on it stays end-to-end encrypted with the session key.
globalThis.WaffleCollabPair = (() => {
  const G = globalThis;
  const OFFER = "atrium-offer.", REPLY = "atrium-reply.", PIECE = 16 * 1024 - 1, GATHER = 3000;
  const MAX_CODE = 48 * 1024, MAX_JSON = 96 * 1024, MAX_MESSAGE = 2 * 1024 * 1024, MAX_PIECES = 4096, STALL = 4 * 1024 * 1024, PEERS = 16;
  const OFFER_TTL = 10 * 60 * 1000, ANSWER_TTL = 30 * 60 * 1000, JOIN_TIMEOUT = 10 * 1000, PRE_JOIN_MAX = 8 * 1024;
  const HUB_RATE = Object.freeze({window: 10000, messages: 1200, bytes: 32 * 1024 * 1024, joinsPerMin: 30});
  const FALLBACK_C = Object.freeze({PQ_SUITE: "v6-mlkem768-mldsa65", LEGACY_SUITE: "v5-aes256-ecdsa", PQ_PROTOCOL: 6, UPGRADE_MESSAGE: "Update Waffle to join this session."});
  const transportConstants = () => {
    const c = G.WaffleCollabTransport?.constants;
    return c?.PQ_SUITE ? c : FALLBACK_C;
  };
  const enc = new TextEncoder(), dec = new TextDecoder();
  const unrefTimer = t => { if (t && typeof t === "object" && typeof (/** @type {any} */ (t)).unref === "function") (/** @type {any} */ (t)).unref(); return t; };
  const hex = n => [...G.crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, "0")).join("");
  const toBytes = d => d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
  const concatBytes = (parts, size) => { const all = new Uint8Array(size); let at = 0; for (const p of parts) { all.set(p, at); at += p.byteLength; } return all; };

  async function through(stream, bytes, limit) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream)).body?.getReader();
    if (!out) throw Error("no stream");
    const parts = []; let size = 0;
    for (;;) {
      const {done, value} = await out.read();
      if (done) break;
      size += value.length;
      if (size > limit) { out.cancel(); throw Error("too large"); }
      parts.push(value);
    }
    return concatBytes(parts, size);
  }
  // "atrium-offer.z.<base64url deflate-raw JSON>" ("j." where deflate-raw is unavailable).
  async function pack(prefix, obj) {
    const raw = enc.encode(JSON.stringify(obj));
    if (G.WaffleDeflateRaw) {
      return prefix + "z." + G.WaffleBase64.encodeUrl(await G.WaffleDeflateRaw.compress(raw));
    }
    if (typeof G.CompressionStream === "function") {
      let stream = null;
      try { stream = new G.CompressionStream("deflate-raw"); } catch { /* silent: probe */ }
      if (stream) return prefix + "z." + G.WaffleBase64.encodeUrl(await through(stream, raw, MAX_JSON));
    }
    return prefix + "j." + G.WaffleBase64.encodeUrl(raw);
  }
  // Whitespace and line breaks a chat or e-mail adds are ignored.
  async function unpack(prefix, text) {
    const t = String(text || "").replace(/\s+/g, "");
    if (!t.startsWith(prefix) || t.length > MAX_CODE) throw Error(prefix === OFFER ? "That is not a pairing code." : "That is not a pairing reply.");
    const m = /^(z|j)\.([A-Za-z0-9_-]+)$/.exec(t.slice(prefix.length));
    if (!m) throw Error("The code is incomplete. Copy it again, whole.");
    try {
      let bytes = G.WaffleBase64.decodeUrl(m[2]);
      if (m[1] === "z") {
        if (G.WaffleDeflateRaw) {
          bytes = await G.WaffleDeflateRaw.decompress(bytes, {maxOut: MAX_JSON});
        } else {
          let stream = null;
          if (typeof G.DecompressionStream === "function") {
            try { stream = new G.DecompressionStream("deflate-raw"); } catch { /* silent: probe */ }
          }
          if (!stream) throw Error("This Waffle cannot read compressed codes.");
          bytes = await through(stream, bytes, MAX_JSON);
        }
      }
      const o = JSON.parse(dec.decode(bytes));
      if (!o || typeof o !== "object" || o.v !== 1 || typeof o.sdp !== "string" || o.sdp.length > MAX_JSON || !/^[0-9a-f]{8}$/.test(o.i)) throw Error("bad");
      return o;
    } catch (e) { throw Error(/cannot read/.test(e.message) ? e.message : "The code is damaged. Copy it again, whole."); }
  }
  // What a pasted text is: "offer" (a pairing code), "reply", or null.
  const kind = text => { const t = String(text || "").replace(/\s+/g, ""); return t.startsWith(OFFER) ? "offer" : t.startsWith(REPLY) ? "reply" : null; };

  function gathered(pc) {
    return new Promise(resolve => {
      if (pc.iceGatheringState === "complete") { resolve(); return; }
      const timer = setTimeout(resolve, GATHER);
      pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); } });
    });
  }
  function opened(dc, ms, pc = null) {
    return new Promise((resolve, reject) => {
      if (dc.readyState === "open") { resolve(); return; }
      if (dc.readyState === "closed" || pc?.connectionState === "failed" || pc?.connectionState === "closed") {
        reject(Error("The pairing was closed.")); return;
      }
      let settled = false;
      const done = (ok, err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        dc.removeEventListener?.("open", onOpen);
        dc.removeEventListener?.("close", onClose);
        pc?.removeEventListener?.("connectionstatechange", onState);
        if (ok) resolve(); else reject(err);
      };
      const onOpen = () => done(true, null);
      const onClose = () => done(false, Error("The pairing was closed."));
      const onState = () => {
        if (pc?.connectionState === "failed") done(false, Error("The other computer could not connect. Are both on the same network, or is one of them reachable?"));
        else if (pc?.connectionState === "closed") done(false, Error("The pairing was closed."));
      };
      const timer = unrefTimer(setTimeout(() => done(false, Error("The other computer did not connect. Are both on the same network, or is one of them reachable?")), ms));
      dc.addEventListener("open", onOpen);
      dc.addEventListener("close", onClose);
      pc?.addEventListener?.("connectionstatechange", onState);
    });
  }
  function inspectCandidates(sdp) {
    const lines = String(sdp || "").split(/\r?\n/).filter(l => l.startsWith("a=candidate:"));
    return {count: lines.length, mdnsOnly: lines.length > 0 && lines.every(l => /\.local\b/i.test(l))};
  }
  // One message socket over a data channel: text ("+"/"." prefix) or binary (0x2B/0x2E prefix) of any size in pieces.
  function channelSocket(dc) {
    dc.binaryType = "arraybuffer";
    const s = {onmessage: null, onclose: null, get bufferedAmount() { return dc.bufferedAmount; },
      send(data) {
        if (dc.readyState !== "open") return;
        try {
          const bytes = toBytes(data);
          if (bytes) {
            if (!bytes.byteLength) { dc.send(new Uint8Array([0x2E])); return; }
            const chunks = Math.ceil(bytes.byteLength / PIECE);
            const slab = new Uint8Array(bytes.byteLength + chunks);
            let at = 0;
            for (let i = 0; i < bytes.byteLength; i += PIECE) {
              if (dc.readyState !== "open") { s.close(); return; }
              const slice = bytes.subarray(i, i + PIECE);
              const out = slab.subarray(at, at + 1 + slice.byteLength);
              out[0] = i + PIECE < bytes.byteLength ? 0x2B : 0x2E;
              out.set(slice, 1);
              at += out.byteLength;
              dc.send(out);
            }
            return;
          }
          const text = String(data);
          if (!text.length) { dc.send("."); return; }
          for (let i = 0; i < text.length; i += PIECE) {
            if (dc.readyState !== "open") { s.close(); return; }
            dc.send((i + PIECE < text.length ? "+" : ".") + text.slice(i, i + PIECE));
          }
        } catch { /* silent: best-effort-cleanup */
          s.close();
        }
      },
      close() { try { dc.close(); } catch { /* closed */ } }};
    let reasm = null;
    dc.onmessage = e => {
      const bin = toBytes(e.data), isBin = !!bin;
      if (!isBin && typeof e.data !== "string") { s.close(); return; }
      const len = isBin ? bin.byteLength : e.data.length;
      if (!len) { s.close(); return; }
      const tag = isBin ? bin[0] : e.data.charCodeAt(0);
      if (tag !== 0x2B && tag !== 0x2E) { s.close(); return; }   // '+' (0x2B) or '.' (0x2E)
      if (reasm && reasm.bin !== isBin) { reasm = null; s.close(); return; }
      const body = isBin ? bin.subarray(1) : e.data.slice(1);
      const bodyLen = isBin ? body.byteLength : body.length;
      if (!reasm && tag === 0x2E) {
        if (bodyLen <= MAX_MESSAGE) s.onmessage?.(body); else s.close();
        return;
      }
      if (tag === 0x2B && !bodyLen) { reasm = null; s.close(); return; }
      const r = reasm || (reasm = {bin: isBin, parts: [], size: 0});
      r.size += bodyLen;
      if (r.size > MAX_MESSAGE || r.parts.length >= MAX_PIECES) { reasm = null; s.close(); return; }
      r.parts.push(body);
      if (tag === 0x2B) return;
      reasm = null;
      s.onmessage?.(isBin ? concatBytes(r.parts, r.size) : r.parts.join(""));
    };
    dc.addEventListener("close", () => s.onclose?.());
    return s;
  }
  // Two connected sockets in this window (the host's own transport and the hub).
  function loop() {
    const a = {onmessage: null, onclose: null, bufferedAmount: 0, open: true, peer: null, send(t) { if (a.open) Promise.resolve().then(() => a.peer.open && a.peer.onmessage?.(t)); }, close() { if (!a.open) return; a.open = a.peer.open = false; Promise.resolve().then(() => { a.onclose?.(); a.peer.onclose?.(); }); }};
    const b = {...a, peer: a}; a.peer = b;
    b.send = t => { if (b.open) Promise.resolve().then(() => a.open && a.onmessage?.(t)); };
    b.close = () => a.close();
    return [a, b];
  }
  // A WebSocket look-alike for the transport (o.WebSocket): open(url): a socket, null when gone, or a
  // promise of either (the native host's LAN/SSH sockets in native/bridge.js).
  function socketClass(open) {
    return class {
      constructor(url) {
        this.readyState = 0; this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
        this.binaryType = "blob";
        /** @type {any} */
        this.s = null;
        const fail = err => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          const error = err instanceof Error ? err : (err ? Error(String(err)) : null);
          if (error) this.onerror?.({error, message: error.message});
          this.onclose?.(error ? {code: 1008, reason: error.message, error} : {});
        };
        const ready = s => {
          if (this.readyState === 3) { if (s) s.close(); return; }
          if (!s) { fail(null); return; }
          this.s = s; this.readyState = 1;
          s.onmessage = data => {
            if (this.readyState !== 1) return;
            let out = data;
            if (this.binaryType === "arraybuffer" && ArrayBuffer.isView(data))
              out = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            this.onmessage?.({data: out});
          };
          s.onerror = err => {
            if (this.readyState === 3) return;
            const error = err instanceof Error ? err : Error(String(err || "Socket error."));
            this.onerror?.({error, message: error.message});
          };
          s.onclose = ev => { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(ev && typeof ev === "object" ? ev : {}); };
          this.onopen?.();
        };
        let opening;
        try { opening = open(url); } catch (e) { setTimeout(() => fail(e), 0); return; }
        if (typeof opening?.then === "function") opening.then(ready, fail);
        else setTimeout(() => ready(opening), 0);
      }
      get bufferedAmount() { return this.s?.bufferedAmount || 0; }
      send(data) { if (this.readyState === 1) this.s.send(data); }
      close() { if (this.readyState === 3) return; this.readyState = 3; this.s?.close(); setTimeout(() => this.onclose?.({}), 0); }
    };
  }
  // The relay of a session without a server: protocol 2 of collab/relay/waffle_relay.py, for at most
  // PEERS connections. It sees only ciphertext, like any relay.
  function hub(room, auth, opts = {}) {
    const members = new Map(), pending = new Set();
    const joinTimeout = Number.isFinite(opts?.joinTimeout) && opts.joinTimeout > 0 ? opts.joinTimeout : JOIN_TIMEOUT;
    const rateCfg = {
      window: Number.isFinite(opts?.rate?.window) && opts.rate.window > 0 ? opts.rate.window : HUB_RATE.window,
      messages: Number.isFinite(opts?.rate?.messages) && opts.rate.messages > 0 ? opts.rate.messages : HUB_RATE.messages,
      bytes: Number.isFinite(opts?.rate?.bytes) && opts.rate.bytes > 0 ? opts.rate.bytes : HUB_RATE.bytes,
      joinsPerMin: Number.isFinite(opts?.rate?.joinsPerMin) && opts.rate.joinsPerMin > 0 ? opts.rate.joinsPerMin : HUB_RATE.joinsPerMin
    };
    const joinAttempts = [];
    let closed = false;
    function deliver(c, frame) {
      const m = members.get(c);
      if (!m) return;
      if (m.sock.bufferedAmount > STALL) { m.sock.close(); return; }   // a guest that stopped reading
      m.sock.send(frame);
    }
    const send = (c, obj) => deliver(c, JSON.stringify(obj));
    function attach(sock, owner = false) {
      if (closed) { sock.close(); return; }
      let id = null, joinTimer = 0;
      const rate = {start: Date.now(), n: 0, bytes: 0};
      const entry = {sock, clear() { clearTimeout(joinTimer); joinTimer = 0; pending.delete(entry); }};
      pending.add(entry);
      const drop = () => { entry.clear(); sock.onmessage = null; sock.close(); };
      const overRate = bytes => {
        if (owner) return false;
        const at = Date.now();
        if (at - rate.start > rateCfg.window) { rate.start = at; rate.n = 0; rate.bytes = 0; }
        rate.n++; rate.bytes += bytes;
        return rate.n > rateCfg.messages || rate.bytes > rateCfg.bytes;
      };
      if (!owner) {
        joinTimer = /** @type {any} */ (unrefTimer(setTimeout(() => {
          if (!id) drop(); else entry.clear();
        }, joinTimeout)));
      }
      sock.onmessage = data => {
        const bin = toBytes(data);
        if (bin) {
          if (!id || bin.byteLength > MAX_MESSAGE || overRate(bin.byteLength)) { drop(); return; }
          const T = G.WaffleCollabTransport;
          const parsed = T?.parseClientBinaryFrame?.(bin);
          if (!parsed) { drop(); return; }
          let out = null;
          for (const c of parsed.to || members.keys()) {
            if (c === id) continue;
            const m = members.get(c);
            if (!m) continue;
            if (parsed.lane === 2 && m.sock.bufferedAmount > STALL / 4) continue;   // shed transient frames without closing
            if (m.sock.bufferedAmount > STALL) { m.sock.close(); continue; }
            if (!out) {
              out = T.rewriteSenderBinaryFrame?.(parsed, id);
              if (!out) { drop(); return; }
            }
            m.sock.send(out);
          }
          return;
        }
        const text = data;
        if (typeof text !== "string" || text.length > (id ? MAX_MESSAGE : PRE_JOIN_MAX) || overRate(text.length)) { drop(); return; }
        let m; try { m = JSON.parse(text); } catch { return; }
        if (!m || typeof m !== "object") return;
        if (!id) {
          // The reason goes first; the channel closes once it is on its way.
          const refuse = e => { entry.clear(); sock.send(JSON.stringify({t: "error", e})); sock.onmessage = null; unrefTimer(setTimeout(() => sock.close(), 500)); };
          if (!owner) {
            const at = Date.now();
            while (joinAttempts.length && at - joinAttempts[0] > 60000) joinAttempts.shift();
            joinAttempts.push(at);
            if (joinAttempts.length > rateCfg.joinsPerMin) { refuse("Too many join attempts. Wait a moment and try again."); return; }
          }
          if (m.t !== "join" || m.room !== room || m.auth !== auth) { refuse("The room key does not match this room."); return; }
          if (members.size >= PEERS && !owner) { refuse("This room is full."); return; }
          entry.clear();
          id = "c" + hex(8);
          const others = [...members.keys()];
          members.set(id, {sock, owner});
          sock.send(JSON.stringify({t: "joined", v: 2, bin: 1, id, peers: others, ice: [], ttl: 3600, owner}));
          for (const c of others) { send(c, {t: "peer", id, joined: true}); send(c, {t: "peers", n: members.size - 1}); }
          return;
        }
        if (m.t === "m" && typeof m.d === "string") {
          const payload = {t: "m", d: m.d, from: id};
          if (m.b === 1) {
            payload.b = 1;
            if (Number.isInteger(m.l) && m.l >= 0 && m.l <= 3) payload.l = m.l;
            if (Number.isInteger(m.f)) payload.f = m.f & 0xff;
          }
          const out = JSON.stringify(payload);
          const to = Array.isArray(m.to)
            ? [...new Set(m.to.slice(0, 64))].filter(c => typeof c === "string" && c !== id && members.has(c))
            : [...members.keys()].filter(c => c !== id);
          for (const c of to) deliver(c, out);
        } else if (m.t === "sig" && typeof m.d === "string" && m.d.length <= 64 * 1024 && typeof m.to === "string" && m.to !== id) send(m.to, {t: "sig", from: id, d: m.d});
        else if (m.t === "p") send(id, {t: "p"});   // the keepalive's answer, as the relay gives it
      };
      sock.onclose = () => {
        entry.clear();
        if (!id || !members.has(id)) return;
        members.delete(id);
        for (const c of members.keys()) { send(c, {t: "peer", id, joined: false}); send(c, {t: "peers", n: members.size - 1}); }
      };
    }
    return {
      attach, size: () => members.size,
      // The host's own transport: connect({WebSocket: hub.hostSocket}).
      hostSocket: socketClass(() => { if (closed) return null; const [mine, theirs] = loop(); attach(theirs, true); return mine; }),
      close() {
        closed = true;
        for (const p of [...pending]) { p.clear(); p.sock.close(); }
        for (const m of members.values()) m.sock.close();
        members.clear();
      }
    };
  }
  // In a session with a relay server, a paired guest's protocol (text + binary op=0x2) goes on to the relay unchanged.
  function forward(sock, url, WS = G.WebSocket) {
    const ws = new WS(url), early = [];
    ws.binaryType = "arraybuffer";
    let gone = false, earlyBytes = 0;
    const sizeOf = d => typeof d === "string" ? d.length : (toBytes(d)?.byteLength || 0);
    const end = () => { if (gone) return; gone = true; early.length = 0; earlyBytes = 0; try { ws.close(); } catch { /* closed */ } sock.close(); };
    ws.onopen = () => {
      for (const t of early.splice(0)) {
        if (ws.bufferedAmount > STALL) { end(); return; }
        ws.send(t);
      }
      earlyBytes = 0;
    };
    ws.onmessage = e => {
      const bin = toBytes(e.data);
      if (typeof e.data === "string" || bin) {
        if (sock.bufferedAmount > STALL) end();
        else sock.send(bin || e.data);
      }
    };
    ws.onclose = end; ws.onerror = end;
    sock.onmessage = data => {
      const sz = sizeOf(data);
      if (ws.readyState === 1) {
        if (ws.bufferedAmount > STALL) end();
        else ws.send(data);
      } else if (early.length < 64 && earlyBytes + sz <= STALL) {
        early.push(data); earlyBytes += sz;
      } else end();
    };
    sock.onclose = end;
  }

  const newPc = RTC => {
    if (typeof RTC !== "function") throw Error("Pairing needs WebRTC, which this window does not have.");
    const pc = new RTC({iceServers: []});
    const dc = pc.createDataChannel("atrium-pair", {negotiated: true, id: 1, ordered: true});
    dc.binaryType = "arraybuffer";
    return {pc, dc};
  };
  async function gatherSdp(RTC, setup, encode) {
    const {pc, dc} = newPc(RTC);
    try {
      await setup(pc);
      await gathered(pc);
      const sdp = pc.localDescription?.sdp || "";
      const candidates = inspectCandidates(sdp);
      if (!candidates.count) throw Error("No network addresses were gathered for pairing. Check local network permissions or firewall settings, then try again.");
      const code = await encode(sdp);
      return {pc, dc, code, candidates};
    } catch (e) {
      try { pc.close(); } catch { /* silent: best-effort-cleanup */ }
      throw e;
    }
  }
  // Host: one code for one guest. carry(sock): what to do with the guest's connection (hub.attach, or
  // forward to the relay). accept(reply) finishes the pairing.
  async function offer(invite, carry, RTC = G.RTCPeerConnection) {
    invite?.supersede?.close?.();
    const id = hex(4), ttl = Number.isFinite(invite?.ttl) && invite.ttl > 0 ? invite.ttl : OFFER_TTL;
    const C = transportConstants();
    const proto = invite?.suite === C.PQ_SUITE || invite?.suite === C.PQ_PROTOCOL ? C.PQ_PROTOCOL : undefined;
    const {pc, dc, code, candidates} = await gatherSdp(
      RTC,
      async p => p.setLocalDescription(await p.createOffer()),
      sdp => pack(OFFER, {v: 1, i: id, sdp, k: invite.roomKey, s: invite.salt || undefined, h: invite.host || undefined, n: invite.name || undefined, r: invite.relayed ? 1 : undefined, p: proto})
    );
    let done = false, closed = false, expired = false, accepting = false;
    const expiresAt = Date.now() + ttl;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(ttlTimer);
      try { pc.close(); } catch { /* closed */ }
    };
    const ttlTimer = unrefTimer(setTimeout(() => {
      if (!done && !accepting && !closed) {
        expired = true;
        close();
        invite?.onExpire?.();
      }
    }, ttl));
    pc.addEventListener?.("connectionstatechange", () => { if (pc.connectionState === "failed") close(); });
    const assertAcceptable = () => {
      if (expired) throw Error("This pairing code expired. Create a new one.");
      if (closed) throw Error("This pairing code was closed. Create a new one.");
      if (done || accepting) throw Error("This pairing code was already used. Create a new one for each guest.");
    };
    return {code, id, pc, expiresAt, candidates,
      expired: () => expired,
      async accept(text) {
        assertAcceptable();
        const r = await unpack(REPLY, text);
        assertAcceptable();
        if (r.i !== id) throw Error("This reply belongs to another pairing code.");
        accepting = true;
        clearTimeout(ttlTimer);
        try {
          await pc.setRemoteDescription({type: "answer", sdp: r.sdp});
          done = true;
          const waitMs = Number.isFinite(invite?.acceptTimeout) && invite.acceptTimeout > 0 ? invite.acceptTimeout : 20000;
          await opened(dc, waitMs, pc);
          if (closed) throw Error("The pairing was closed.");
          carry(channelSocket(dc));
        } catch (e) {
          accepting = false;
          close();
          throw e;
        }
      },
      close};
  }
  // Guest: the reply code to send back, the invitation inside the code, and (once the host accepted)
  // a socket class for the transport.
  async function answer(text, RTC = G.RTCPeerConnection, opts = {}) {
    const o = await unpack(OFFER, text);
    if (typeof o.k !== "string" || o.k.length > 128 || (o.s !== undefined && !/^[A-Za-z0-9_-]{16,64}$/.test(o.s)) ||
        (o.h !== undefined && !/^p[A-Za-z0-9_-]{8,64}$/.test(o.h))) throw Error("The code is damaged. Copy it again, whole.");
    const T = G.WaffleCollabTransport, C = transportConstants();
    let suite;
    if (o.p !== undefined) {
      if (!Number.isInteger(o.p) || o.p < 1) throw Error("The code is damaged. Copy it again, whole.");
      if (typeof T?.resolveSuite === "function") suite = T.resolveSuite({protocol: o.p}, C.LEGACY_SUITE);
      else if (o.p > C.PQ_PROTOCOL) throw Error(C.UPGRADE_MESSAGE);
      else if (o.p < 5) throw Error("This session uses an older protocol (" + o.p + ") that is no longer supported.");
      else suite = o.p === C.PQ_PROTOCOL ? C.PQ_SUITE : C.LEGACY_SUITE;
    }
    const {pc, dc, code, candidates} = await gatherSdp(
      RTC,
      async p => { await p.setRemoteDescription({type: "offer", sdp: o.sdp}); await p.setLocalDescription(await p.createAnswer()); },
      sdp => pack(REPLY, {v: 1, i: o.i, sdp})
    );
    let used = false, closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      try { pc.close(); } catch { /* closed */ }
    };
    pc.addEventListener?.("connectionstatechange", () => { if (pc.connectionState === "failed") close(); });
    const waitMs = Number.isFinite(opts?.timeout) && opts.timeout > 0 ? opts.timeout : ANSWER_TTL;
    const ready = opened(dc, waitMs, pc).catch(e => { close(); throw e; });
    return {code, pc, dc, candidates, invite: {roomKey: o.k, salt: o.s || null, host: o.h || null, name: typeof o.n === "string" ? o.n.slice(0, 64) : "", relayed: o.r === 1, ...(suite === C.PQ_SUITE ? {suite} : {})},
      ready,
      // The transport connects once; when the channel closes the pairing is over.
      socket: socketClass(() => { if (used || dc.readyState !== "open") return null; used = true; return channelSocket(dc); }),
      onEnd(fn) { dc.addEventListener("close", fn); pc.addEventListener("connectionstatechange", () => { if (["failed", "closed"].includes(pc.connectionState)) fn(); }); },
      close};
  }
  return Object.freeze({kind, offer, answer, hub, forward, pack, unpack, channelSocket, socketClass, inspectCandidates, constants: Object.freeze({PIECE, GATHER, PEERS, STALL, OFFER_TTL, ANSWER_TTL, JOIN_TIMEOUT, HUB_RATE})});
})();
