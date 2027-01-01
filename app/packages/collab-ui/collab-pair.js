"use strict";
// @ts-check
// Pairing codes: a live session between computers with no server (docs/collaboration.md, Other ways
// to connect). The host makes one code per guest: a WebRTC offer (all candidates gathered, no STUN or
// TURN) and the session's invitation, compressed. The guest answers with a reply code. The data
// channel between them then carries the guest's ordinary relay protocol (collab-transport.js): the
// host passes it to the session's relay server, or, in a session without one, to a small relay in
// the host's own window (hub). Everything on it stays end-to-end encrypted with the session key.
globalThis.WaffleCollabPair = (() => {
  const G = globalThis;
  const OFFER = "atrium-offer.", REPLY = "atrium-reply.", PIECE = 16 * 1024, GATHER = 3000;
  const MAX_CODE = 48 * 1024, MAX_JSON = 96 * 1024, MAX_MESSAGE = 2 * 1024 * 1024, STALL = 4 * 1024 * 1024, PEERS = 16;
  const OFFER_TTL = 10 * 60 * 1000, ANSWER_TTL = 30 * 60 * 1000, JOIN_TIMEOUT = 10 * 1000, PRE_JOIN_MAX = 8 * 1024;
  const HUB_RATE = Object.freeze({window: 10000, messages: 1200, bytes: 32 * 1024 * 1024, joinsPerMin: 30});
  const unrefTimer = t => { if (t && typeof t === "object" && typeof (/** @type {any} */ (t)).unref === "function") (/** @type {any} */ (t)).unref(); return t; };
  const hex = n => [...G.crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, "0")).join("");
  const enc = new TextEncoder(), dec = new TextDecoder();
  const CID_ASCII = /^[\x21-\x7e]{1,32}$/;
  const toBytes = d => d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
  const b64u = bytes => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return G.btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64u = text => Uint8Array.from(G.atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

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
    const all = new Uint8Array(size); let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return all;
  }
  // "atrium-offer.z.<base64url deflate-raw JSON>" ("j." where CompressionStream is missing).
  async function pack(prefix, obj) {
    const raw = new TextEncoder().encode(JSON.stringify(obj));
    if (typeof G.CompressionStream === "function") return prefix + "z." + b64u(await through(new G.CompressionStream("deflate-raw"), raw, MAX_JSON));
    return prefix + "j." + b64u(raw);
  }
  // Whitespace and line breaks a chat or e-mail adds are ignored.
  async function unpack(prefix, text) {
    const t = String(text || "").replace(/\s+/g, "");
    if (!t.startsWith(prefix) || t.length > MAX_CODE) throw Error(prefix === OFFER ? "That is not a pairing code." : "That is not a pairing reply.");
    const m = /^(z|j)\.([A-Za-z0-9_-]+)$/.exec(t.slice(prefix.length));
    if (!m) throw Error("The code is incomplete. Copy it again, whole.");
    try {
      let bytes = unb64u(m[2]);
      if (m[1] === "z") {
        if (typeof G.DecompressionStream !== "function") throw Error("This Waffle cannot read compressed codes.");
        bytes = await through(new G.DecompressionStream("deflate-raw"), bytes, MAX_JSON);
      }
      const o = JSON.parse(new TextDecoder().decode(bytes));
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
            for (let i = 0; i < bytes.byteLength; i += PIECE) {
              if (dc.readyState !== "open") { s.close(); return; }
              const slice = bytes.subarray(i, i + PIECE), out = new Uint8Array(1 + slice.byteLength);
              out[0] = i + PIECE < bytes.byteLength ? 0x2B : 0x2E;
              out.set(slice, 1);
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
    let parts = [], size = 0, binParts = [], binSize = 0;
    dc.onmessage = e => {
      const bin = toBytes(e.data);
      if (bin) {
        if (!bin.byteLength || (bin[0] !== 0x2B && bin[0] !== 0x2E) || parts.length) { s.close(); return; }
        const body = bin.subarray(1);
        binSize += body.byteLength;
        if (binSize > MAX_MESSAGE) { s.close(); return; }
        binParts.push(body);
        if (bin[0] === 0x2B) return;
        const full = new Uint8Array(binSize);
        let at = 0;
        for (const p of binParts) { full.set(p, at); at += p.byteLength; }
        binParts = []; binSize = 0;
        s.onmessage?.(full);
        return;
      }
      const d = typeof e.data === "string" ? e.data : "";
      if (!d || (d[0] !== "+" && d[0] !== ".") || binParts.length) { s.close(); return; }
      size += d.length;
      if (size > MAX_MESSAGE) { s.close(); return; }
      parts.push(d.slice(1));
      if (d[0] === "+") return;
      const text = parts.join(""); parts = []; size = 0;
      s.onmessage?.(text);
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
    function deliver(c, text) {
      const m = members.get(c);
      if (!m) return;
      if (m.sock.bufferedAmount > STALL) { m.sock.close(); return; }   // a guest that stopped reading
      m.sock.send(text);
    }
    const send = (c, obj) => deliver(c, JSON.stringify(obj));
    function attach(sock, owner = false) {
      if (closed) { sock.close(); return; }
      let id = null, joinTimer = 0;
      const rate = {start: Date.now(), n: 0, bytes: 0};
      const entry = {sock, clear() { clearTimeout(joinTimer); joinTimer = 0; pending.delete(entry); }};
      pending.add(entry);
      if (!owner) {
        joinTimer = /** @type {any} */ (unrefTimer(setTimeout(() => {
          entry.clear();
          if (!id) { sock.onmessage = null; sock.close(); }
        }, joinTimeout)));
      }
      sock.onmessage = data => {
        const bin = toBytes(data);
        if (bin) {
          if (!id || bin.byteLength > MAX_MESSAGE) { entry.clear(); sock.close(); return; }
          if (!owner) {
            const at = Date.now();
            if (at - rate.start > rateCfg.window) { rate.start = at; rate.n = 0; rate.bytes = 0; }
            rate.n++; rate.bytes += bin.byteLength;
            if (rate.n > rateCfg.messages || rate.bytes > rateCfg.bytes) { entry.clear(); sock.onmessage = null; sock.close(); return; }
          }
          if (bin.byteLength < 4 || bin[0] !== 0x51 || bin[1] > 3 || (bin[2] & 0x04) !== 0) { entry.clear(); sock.close(); return; }
          const lane = bin[1], flags = bin[2], routeMode = flags & 0x03, addrField = bin[3];
          if (routeMode !== 0x01 && routeMode !== 0x02) { entry.clear(); sock.close(); return; }
          let payloadStart = 4, to;
          if (routeMode === 0x01) {
            if (addrField !== 0) { entry.clear(); sock.close(); return; }
            to = [...members.keys()].filter(c => c !== id);
          } else {
            if (addrField < 1 || addrField > 64) { entry.clear(); sock.close(); return; }
            let offset = 4;
            const wanted = new Set();
            for (let i = 0; i < addrField; i++) {
              if (offset >= bin.byteLength) { entry.clear(); sock.close(); return; }
              const cidLen = bin[offset++];
              if (cidLen < 1 || cidLen > 32 || offset + cidLen > bin.byteLength) { entry.clear(); sock.close(); return; }
              const cid = dec.decode(bin.subarray(offset, offset + cidLen));
              if (!CID_ASCII.test(cid)) { entry.clear(); sock.close(); return; }
              wanted.add(cid);
              offset += cidLen;
            }
            payloadStart = offset;
            to = [...wanted].filter(c => c !== id && members.has(c));
          }
          const senderBytes = enc.encode(id), payload = bin.subarray(payloadStart);
          const out = new Uint8Array(4 + senderBytes.byteLength + payload.byteLength);
          out[0] = 0x51; out[1] = lane; out[2] = (flags & ~0x03) | 0x04; out[3] = senderBytes.byteLength;
          out.set(senderBytes, 4); out.set(payload, 4 + senderBytes.byteLength);
          for (const c of to) {
            const m = members.get(c);
            if (!m) continue;
            if (lane === 2 && m.sock.bufferedAmount > STALL / 4) continue;   // shed transient frames without closing
            deliver(c, out);
          }
          return;
        }
        const text = data;
        if (typeof text !== "string" || text.length > (id ? MAX_MESSAGE : PRE_JOIN_MAX)) { entry.clear(); sock.close(); return; }
        if (!owner) {
          const at = Date.now();
          if (at - rate.start > rateCfg.window) { rate.start = at; rate.n = 0; rate.bytes = 0; }
          rate.n++; rate.bytes += text.length;
          if (rate.n > rateCfg.messages || rate.bytes > rateCfg.bytes) { entry.clear(); sock.onmessage = null; sock.close(); return; }
        }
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
          const out = JSON.stringify({t: "m", d: m.d, from: id});
          const to = Array.isArray(m.to) ? m.to.slice(0, 64).filter(c => c !== id && members.has(c)) : [...members.keys()].filter(c => c !== id);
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
    let gone = false;
    const end = () => { if (gone) return; gone = true; try { ws.close(); } catch { /* closed */ } sock.close(); };
    ws.onopen = () => { for (const t of early.splice(0)) ws.send(t); };
    ws.onmessage = e => {
      const bin = toBytes(e.data);
      if (typeof e.data === "string" || bin) {
        if (sock.bufferedAmount > STALL) end();
        else sock.send(bin || e.data);
      }
    };
    ws.onclose = end; ws.onerror = end;
    sock.onmessage = data => { if (ws.readyState === 1) ws.send(data); else if (early.length < 64) early.push(data); else end(); };
    sock.onclose = end;
  }

  const newPc = RTC => {
    if (typeof RTC !== "function") throw Error("Pairing needs WebRTC, which this window does not have.");
    const pc = new RTC({iceServers: []});
    const dc = pc.createDataChannel("atrium-pair", {negotiated: true, id: 1, ordered: true});
    dc.binaryType = "arraybuffer";
    return {pc, dc};
  };
  // Host: one code for one guest. carry(sock): what to do with the guest's connection (hub.attach, or
  // forward to the relay). accept(reply) finishes the pairing.
  async function offer(invite, carry, RTC = G.RTCPeerConnection) {
    invite?.supersede?.close?.();
    const {pc, dc} = newPc(RTC), id = hex(4);
    const ttl = Number.isFinite(invite?.ttl) && invite.ttl > 0 ? invite.ttl : OFFER_TTL;
    let code, candidates;
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const sdp = pc.localDescription?.sdp || "";
      candidates = inspectCandidates(sdp);
      if (!candidates.count) throw Error("No network addresses were gathered for pairing. Check local network permissions or firewall settings, then try again.");
      code = await pack(OFFER, {v: 1, i: id, sdp, k: invite.roomKey, s: invite.salt || undefined, h: invite.host || undefined, n: invite.name || undefined, r: invite.relayed ? 1 : undefined});
    } catch (e) {
      try { pc.close(); } catch { /* silent: best-effort-cleanup */ }
      throw e;
    }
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
    return {code, id, pc, expiresAt, candidates,
      expired: () => expired,
      async accept(text) {
        if (expired) throw Error("This pairing code expired. Create a new one.");
        if (closed) throw Error("This pairing code was closed. Create a new one.");
        if (done || accepting) throw Error("This pairing code was already used. Create a new one for each guest.");
        const r = await unpack(REPLY, text);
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
    const {pc, dc} = newPc(RTC);
    let code, candidates;
    try {
      await pc.setRemoteDescription({type: "offer", sdp: o.sdp});
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      const sdp = pc.localDescription?.sdp || "";
      candidates = inspectCandidates(sdp);
      if (!candidates.count) throw Error("No network addresses were gathered for pairing. Check local network permissions or firewall settings, then try again.");
      code = await pack(REPLY, {v: 1, i: o.i, sdp});
    } catch (e) {
      try { pc.close(); } catch { /* silent: best-effort-cleanup */ }
      throw e;
    }
    let used = false, closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      try { pc.close(); } catch { /* closed */ }
    };
    pc.addEventListener?.("connectionstatechange", () => { if (pc.connectionState === "failed") close(); });
    const waitMs = Number.isFinite(opts?.timeout) && opts.timeout > 0 ? opts.timeout : ANSWER_TTL;
    const ready = opened(dc, waitMs, pc).catch(e => { close(); throw e; });
    return {code, pc, dc, candidates, invite: {roomKey: o.k, salt: o.s || null, host: o.h || null, name: typeof o.n === "string" ? o.n.slice(0, 64) : "", relayed: o.r === 1},
      ready,
      // The transport connects once; when the channel closes the pairing is over.
      socket: socketClass(() => { if (used || dc.readyState !== "open") return null; used = true; return channelSocket(dc); }),
      onEnd(fn) { dc.addEventListener("close", fn); pc.addEventListener("connectionstatechange", () => { if (["failed", "closed"].includes(pc.connectionState)) fn(); }); },
      close};
  }
  return Object.freeze({kind, offer, answer, hub, forward, pack, unpack, channelSocket, socketClass, inspectCandidates, constants: Object.freeze({PIECE, GATHER, PEERS, STALL, OFFER_TTL, ANSWER_TTL, JOIN_TIMEOUT, HUB_RATE})});
})();
