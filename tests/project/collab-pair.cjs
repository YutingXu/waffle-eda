"use strict";
// Pairing codes and in-window hub relay (collab-pair.js + collab-transport.js) in plain Node.
const assert = require("node:assert/strict"), {webcrypto} = require("node:crypto"); const {loadApp, tick, until} = require("../support/project-test.cjs");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true}); loadApp("base64", "zip", "zipjs-deflate", "deflate-raw", "noble", "collab-access-policy", "collab-transport", "collab-crypto-pq", "collab-pair"); const T = WaffleCollabTransport, P = WaffleCollabPair;
function channels() {
  const make = () => ({readyState: "open", bufferedAmount: 0, onmessage: null, closers: [], addEventListener(type, fn) { if (type === "close") this.closers.push(fn); }, send(d) {
      if (this.readyState !== "open") throw Error("closed"); setImmediate(() => this.other.readyState === "open" && this.other.onmessage?.({data: d})); this.sent = (this.sent || 0) + 1;
    }, close() {
      if (this.readyState !== "open") return; this.readyState = this.other.readyState = "closed"; for (const end of [this, this.other]) for (const f of end.closers) setImmediate(f);
    }});
  const a = make(), b = make(); a.other = b; b.other = a; return [a, b];
}
require("../support/async-suite.cjs")(async () => {
  // Pairing codes
  const offer = {v: 1, i: "0123abcd", sdp: "v=0\r\n" + "a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host\r\n".repeat(8), k: "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456"};
  const code = await P.pack("atrium-offer.", offer), mangled = "  " + code.replace(/(.{60})/g, "$1\r\n ") + "\n";
  assert.ok(code.startsWith("atrium-offer.z.") && code.length < JSON.stringify(offer).length);
  assert.deepEqual([await P.unpack("atrium-offer.", code), await P.unpack("atrium-offer.", mangled)], [offer, offer]);
  assert.deepEqual([P.kind(mangled), P.kind("atrium-reply.z.abc"), P.kind("https://example.org")], ["offer", "reply", null]);
  for (const [prefix, bad, re] of [["atrium-offer.", code.slice(0, -12), /damaged|incomplete/], ["atrium-reply.", code, /not a pairing reply/],
    ["atrium-offer.", "atrium-offer.z." + "A".repeat(60000), /not a pairing code/]]) await assert.rejects(P.unpack(prefix, bad), re);

  // In-window hub carrying the real transport
  const roomKey = T.newRoomKey(), salt = T.newSalt(), k = await T.keys(roomKey, salt), hub = P.hub(k.room, k.auth);
  const got = {host: [], g1: [], g2: [], g3: []}, states = {host: [], g1: [], g2: [], g3: []};
  const listen = name => ({onMessage: (kind, body, from) => got[name].push({kind, body, from}), onState: s => states[name].push(s)});
  const host = await T.connect({url: "ws://pair.invalid", roomKey, salt, path: "relay", WebSocket: hub.hostSocket, ...listen("host")});
  await until(() => host.state === "open", "host open");
  const guest = (name, key = roomKey) => {
    const [mine, theirs] = channels(); hub.attach(P.channelSocket(theirs)); let used = false;
    return T.connect({url: "ws://pair.invalid", roomKey: key, salt, path: "relay",
      WebSocket: P.socketClass(() => used ? null : (used = true, P.channelSocket(mine))), ...listen(name)}).then(t => Object.assign(t, {channel: mine}));
  };
  const g1 = await guest("g1"), g2 = await guest("g2"); await until(() => g1.state === "open" && g2.state === "open", "guests open"); assert.equal(hub.size(), 3);
  await host.send("hello", {name: "Host"}); await until(() => got.g1.some(m => m.kind === "hello") && got.g2.some(m => m.kind === "hello"), "hello reaches guests");
  assert.equal(got.g1.find(m => m.kind === "hello").from, host.peer); const big = "x".repeat(300 * 1024); await g1.send("ops", {big});
  await until(() => got.host.some(m => m.body?.big) && got.g2.some(m => m.body?.big), "large body in pieces");
  assert.deepEqual([got.g2.find(m => m.body?.big).body.big.length, got.g2.find(m => m.body?.big).from], [big.length, g1.peer]); assert.ok(g1.channel.sent > 18);
  const bad = await guest("g3", T.newRoomKey()).catch(e => e); await until(() => states.g3.includes("error"), "wrong key refused", 3000);
  assert.ok(bad.state !== "open" && hub.size() === 3);

  // Keepalive answered to sender only
  const raw = () => {
    const [mine, theirs] = channels(), s = P.channelSocket(mine), heard = []; hub.attach(P.channelSocket(theirs)); s.onmessage = text => heard.push(JSON.parse(text));
    s.send(JSON.stringify({t: "join", room: k.room, auth: k.auth, v: 2})); return {s, heard};
  };
  const pinger = raw(), bystander = raw(); await until(() => pinger.heard.some(m => m.t === "joined") && bystander.heard.some(m => m.t === "joined"), "raw joined");
  pinger.s.send('{"t":"p"}'); await until(() => pinger.heard.some(m => m.t === "p"), "keepalive answered"); await tick(20);
  assert.deepEqual(pinger.heard.filter(m => m.t === "p"), [{t: "p"}]); assert.ok(!bystander.heard.some(m => m.t === "p"));
  pinger.s.close(); bystander.s.close(); await until(() => hub.size() === 3, "raw left"); g2.channel.close(); await until(() => host.paths().size === 1, "guest left");
  hub.close(); for (const t of [host, g1, g2, bad]) t.close?.();

  // ---- offer TTL, candidate validation, supersede, answer timeout ----
  function makeMockRTC(sdp) {
    return class MockPC {
      constructor() {
        this.iceGatheringState = "complete";
        this.connectionState = "new";
        this.closed = false;
        this.listeners = new Map();
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
      emit(type) { for (const fn of [...(this.listeners.get(type) || [])]) fn(); }
      createDataChannel() {
        const dc = {
          readyState: "connecting", bufferedAmount: 0, onmessage: null,
          listeners: new Map(),
          addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); },
          removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); },
          send() {},
          close() { this.readyState = "closed"; for (const fn of [...(this.listeners.get("close") || [])]) fn(); }
        };
        this.dc = dc;
        return dc;
      }
      async createOffer() { return {type: "offer", sdp}; }
      async createAnswer() { return {type: "answer", sdp}; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription(d) { this.remoteDescription = d; }
      close() {
        if (this.closed) return;
        this.closed = true;
        this.connectionState = "closed";
        this.dc?.close();
        this.emit("connectionstatechange");
      }
    };
  }
  const goodSdp = "v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host\r\n";
  const MockRTC = makeMockRTC(goodSdp);
  // Offer expires after ttl: onExpire fires, pc closes, and accept() is refused.
  let expiredCalled = 0;
  const expiring = await P.offer({roomKey, salt, ttl: 60, onExpire: () => expiredCalled++}, () => {}, MockRTC);
  assert.equal(expiring.expired(), false);
  assert.ok(expiring.expiresAt >= Date.now());
  assert.deepEqual(expiring.candidates, {count: 1, mdnsOnly: false});
  await until(() => expiring.expired() && expiredCalled === 1, "offer TTL expires", 2000);
  assert.equal(expiring.pc.closed, true, "expired offer closes PeerConnection");
  const fakeReply = await P.pack("atrium-reply.", {v: 1, i: expiring.id, sdp: goodSdp});
  await assert.rejects(expiring.accept(fakeReply), /expired/i, "accept() refuses an expired offer");

  // Superseding closes the previous offer, and accept() after close() is refused.
  const firstOffer = await P.offer({roomKey, salt, ttl: 60000}, () => {}, MockRTC);
  const secondOffer = await P.offer({roomKey, salt, ttl: 60000, supersede: firstOffer}, () => {}, MockRTC);
  assert.equal(firstOffer.pc.closed, true, "supersede closes previous offer");
  await assert.rejects(firstOffer.accept(await P.pack("atrium-reply.", {v: 1, i: firstOffer.id, sdp: goodSdp})), /closed/i);
  secondOffer.close();

  // SDP with zero gathered candidates is refused immediately and closes its PeerConnection.
  await assert.rejects(P.offer({roomKey, salt}, () => {}, makeMockRTC("v=0\r\n")), /No network addresses/);

  // Answer ready timeout rejects and closes its PeerConnection.
  const liveOffer = await P.offer({roomKey, salt, ttl: 60000}, () => {}, MockRTC);
  const ans = await P.answer(liveOffer.code, MockRTC, {timeout: 50});
  { const keep = setTimeout(() => {}, 2000); try { await assert.rejects(ans.ready, /did not connect/i, "answer times out when host never completes pairing"); } finally { clearTimeout(keep); } }
  assert.equal(ans.pc.closed, true, "timed-out answer closes PeerConnection");
  liveOffer.close();

  // ---- socketClass: early close before async open resolves, error propagation, binaryType ----
  let resolveOpen;
  const deferredSocket = {closed: false, bufferedAmount: 0, onmessage: null, onclose: null, onerror: null, send() {}, close() { this.closed = true; }};
  const EarlyWS = P.socketClass(() => new Promise(r => { resolveOpen = r; }));
  const early = new EarlyWS("ws://pair.invalid");
  let earlyOpened = false, earlyClosed = 0;
  early.onopen = () => { earlyOpened = true; };
  early.onclose = () => { earlyClosed++; };
  assert.equal(early.readyState, 0);
  early.close();
  assert.equal(early.readyState, 3);
  resolveOpen(deferredSocket);
  await tick(30);
  assert.equal(earlyOpened, false, "onopen must not fire after early close()");
  assert.equal(deferredSocket.closed, true, "late-resolved underlying socket is closed immediately");
  assert.ok(earlyClosed >= 1, "onclose fires on early close()");

  // Error propagation from rejected socketClass openers.
  const FailingWS = P.socketClass(() => Promise.reject(Error("refused by host")));
  const failed = new FailingWS("ws://pair.invalid");
  const failEvents = [];
  failed.onerror = e => failEvents.push(["error", e.message]);
  failed.onclose = e => failEvents.push(["close", e.code, e.reason]);
  await until(() => failEvents.length >= 2, "rejected socketClass opener emits error + close", 2000);
  assert.equal(failed.readyState, 3);
  assert.deepEqual(failEvents[0], ["error", "refused by host"]);
  assert.equal(failEvents[1][1], 1008);

  // binaryType === "arraybuffer" delivers exact ArrayBuffer slices.
  let underlying;
  const BinWS = P.socketClass(() => (underlying = {bufferedAmount: 0, send() {}, close() {}}));
  const binWs = new BinWS("ws://pair.invalid");
  binWs.binaryType = "arraybuffer";
  let gotBin = null;
  await new Promise(resolve => {
    binWs.onopen = () => {
      binWs.onmessage = ev => { gotBin = ev.data; resolve(); };
      const buf = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
      underlying.onmessage(buf);
    };
  });
  assert.ok(gotBin instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(gotBin)], [1, 2, 3]);
  binWs.close();

  // ---- hub security limits: joinTimeout & pre-join oversize ----
  const limitedHub = P.hub(k.room, k.auth, {joinTimeout: 60, rate: {window: 1000, messages: 5, bytes: 1024 * 1024, joinsPerMin: 2}});
  const [silentA, silentB] = channels();
  limitedHub.attach(P.channelSocket(silentB));
  await until(() => silentA.readyState === "closed", "unjoined socket closed by hub joinTimeout", 2000);
  const [bigA, bigB] = channels();
  limitedHub.attach(P.channelSocket(bigB));
  P.channelSocket(bigA).send("x".repeat(9000));
  await until(() => bigA.readyState === "closed", "oversized pre-join message closes socket", 2000);
  limitedHub.close();

  // ---- native binary frame support (0x2B / 0x2E) in channelSocket, hub, and forward ----
  // 1. channelSocket round-trips small + multi-piece (> PIECE) Uint8Array alongside text frames.
  const [csA, csB] = channels();
  const sA = P.channelSocket(csA), sB = P.channelSocket(csB);
  const gotBinA = [], gotBinB = [];
  sB.onmessage = d => gotBinB.push(d);
  sA.onmessage = d => gotBinA.push(d);
  const smallBin = Uint8Array.from([0x51, 0x01, 0x01, 0x00, 0xDE, 0xAD, 0xBE, 0xEF]);
  const bigBin = new Uint8Array(P.constants.PIECE * 3 + 77);
  for (let i = 0; i < bigBin.length; i++) bigBin[i] = (i * 31) & 0xff;
  sA.send(smallBin);
  sA.send("plain-text");
  sA.send(bigBin);
  sA.send(new Uint8Array(0));
  await until(() => gotBinB.length === 4, "channelSocket delivers small, text, multi-piece binary, and empty binary", 2000);
  assert.ok(gotBinB[0] instanceof Uint8Array);
  assert.deepEqual([...gotBinB[0]], [...smallBin]);
  assert.equal(gotBinB[1], "plain-text");
  assert.ok(gotBinB[2] instanceof Uint8Array && gotBinB[2].byteLength === bigBin.byteLength);
  assert.deepEqual([...gotBinB[2]], [...bigBin]);
  assert.ok(gotBinB[3] instanceof Uint8Array && gotBinB[3].byteLength === 0);
  assert.ok(csA.sent >= 6, "multi-piece binary sent in PIECE chunks");
  sA.close();

  // 2. hub advertises bin: 1, routes op=0x2 0x51 binary frames natively with real binary transport suite,
  //    preserves FLAG_COMPRESSED, sheds lane=2 without closing, and closes on pre-join binary.
  const binHub = P.hub(k.room, k.auth);
  const [preA, preB] = channels();
  binHub.attach(P.channelSocket(preB));
  P.channelSocket(preA).send(Uint8Array.from([0x51, 1, 1, 0, 1, 2]));
  await until(() => preA.readyState === "closed", "pre-join binary frame closes socket", 2000);

  const openedMeta = [];
  T.registerSuite("v6-pair-bin", async ({roomKey: rk, salt: st, persist}) => {
    const base = await T.createSuite({roomKey: rk, salt: st, suite: "v5-aes256-ecdsa", persist});
    return {
      ...base,
      id: "v6-pair-bin",
      binary: true,
      get seq() { return base.seq; },
      set seq(v) { base.seq = v; },
      async seal(env, opts = {}) {
        const bytes = new TextEncoder().encode(await base.seal(env, opts));
        return opts.compress ? {wire: bytes, flags: T.constants.FLAGS.COMPRESSED} : bytes;
      },
      async open(wire, opts) {
        openedMeta.push({peer: base.peer, lane: opts?.meta?.lane ?? null, flags: opts?.meta?.flags ?? 0});
        return base.open(wire instanceof Uint8Array ? new TextDecoder().decode(wire) : wire, opts);
      }
    };
  });
  const binGot = {host: [], guest: []};
  const binHost = await T.connect({url: "ws://pair.invalid", roomKey, salt, suite: "v6-pair-bin", path: "relay",
    WebSocket: binHub.hostSocket, onMessage(kind, body, from) { binGot.host.push({kind, body, from}); }});
  await until(() => binHost.state === "open", "binary pair host open");
  const [pgMine, pgTheirs] = channels();
  let seenBinaryChunks = 0;
  const origSend = pgMine.send.bind(pgMine);
  pgMine.send = d => { if (d instanceof Uint8Array) seenBinaryChunks++; return origSend(d); };
  binHub.attach(P.channelSocket(pgTheirs));
  let pgUsed = false;
  const binGuest = await T.connect({url: "ws://pair.invalid", roomKey, salt, suite: "v6-pair-bin", path: "relay",
    WebSocket: P.socketClass(() => pgUsed ? null : (pgUsed = true, P.channelSocket(pgMine))),
    onMessage(kind, body, from) { binGot.guest.push({kind, body, from}); }});
  await until(() => binGuest.state === "open" && binHost.paths().has(binGuest.peer), "binary pair guest bound");
  openedMeta.length = 0;
  const binPayload = "B".repeat(40000);
  await binGuest.send("ops", {binPayload});
  await until(() => binGot.host.some(m => m.body?.binPayload === binPayload), "binary pair op=0x2 reaches host");
  await binHost.send("ops", {to: binGuest.peer, reply: "ok-bin"});
  await until(() => binGot.guest.some(m => m.body?.reply === "ok-bin"), "unicast binary pair op=0x2 reaches guest");
  assert.ok(seenBinaryChunks > 2, "pairing DataChannel carried native binary Uint8Array chunks without base64 fallback");
  assert.ok(openedMeta.some(m => m.peer === binHost.peer && (m.flags & T.constants.FLAGS.COMPRESSED) !== 0),
    "hub preserves FLAG_COMPRESSED on broadcast op=0x2 frames");
  assert.ok(openedMeta.some(m => m.peer === binGuest.peer && (m.flags & T.constants.FLAGS.COMPRESSED) !== 0),
    "hub preserves FLAG_COMPRESSED on unicast op=0x2 frames");
  binHost.close(); binGuest.close(); binHub.close();

  // 2b. hub() sheds lane === 2 transient frames when recipient bufferedAmount > STALL / 4 without closing it.
  {
    const shedHub = P.hub(k.room, k.auth);
    const mkPeer = () => {
      const [mine, theirs] = channels(), s = P.channelSocket(mine), textGot = [], binGotRaw = [];
      shedHub.attach(P.channelSocket(theirs));
      s.onmessage = d => { if (d instanceof Uint8Array) binGotRaw.push(d); else textGot.push(JSON.parse(d)); };
      s.send(JSON.stringify({t: "join", room: k.room, auth: k.auth, v: 2, bin: 1}));
      return {mine, theirs, s, textGot, binGotRaw};
    };
    const sender = mkPeer(), congested = mkPeer(), healthy = mkPeer();
    await until(() => [sender, congested, healthy].every(p => p.textGot.some(m => m.t === "joined")), "shed hub peers joined", 2000);
    const senderId = sender.textGot.find(m => m.t === "joined").id;
    congested.theirs.bufferedAmount = Math.floor(P.constants.STALL / 4) + 1;
    sender.s.send(T.encodeBinaryFrame({lane: 2, flags: 0, payload: Uint8Array.from([10, 20, 30, 40])}));
    await until(() => healthy.binGotRaw.length === 1, "healthy peer receives lane=2 binary frame", 2000);
    await tick(30);
    const healthyDecoded = T.decodeBinaryFrame(healthy.binGotRaw[0]);
    assert.equal(healthyDecoded.from, senderId);
    assert.equal(healthyDecoded.lane, 2);
    assert.deepEqual([...healthyDecoded.payload], [10, 20, 30, 40]);
    assert.equal(congested.binGotRaw.length, 0, "congested recipient sheds lane=2 frame above STALL/4");
    assert.equal(congested.mine.readyState, "open", "congested recipient is NOT closed when lane=2 is shed");
    // Non-transient lane=1 frame still delivers to the same congested recipient (bufferedAmount <= STALL).
    sender.s.send(T.encodeBinaryFrame({lane: 1, flags: T.constants.FLAGS.COMPRESSED, payload: Uint8Array.from([99, 100])}));
    await until(() => congested.binGotRaw.length === 1, "lane=1 frame still delivers to congested recipient", 2000);
    const congDecoded = T.decodeBinaryFrame(congested.binGotRaw[0]);
    assert.equal(congDecoded.lane, 1);
    assert.ok((congDecoded.flags & T.constants.FLAGS.COMPRESSED) !== 0, "FLAG_COMPRESSED preserved on shed-hub lane=1 frame");
    shedHub.close();
  }

  // 3. forward() relays binary frames bidirectionally between channelSocket and upstream WebSocket.
  const [fClient, fHost] = channels();
  const fSock = P.channelSocket(fClient);
  const fClientGot = [], wsGot = [];
  fSock.onmessage = d => fClientGot.push(d);
  let upstreamWs = null;
  class FakeUpstreamWS {
    constructor() { this.readyState = 1; this.binaryType = "blob"; upstreamWs = this; setImmediate(() => this.onopen?.()); }
    send(d) { wsGot.push(d); }
    close() { this.readyState = 3; }
  }
  P.forward(P.channelSocket(fHost), "wss://relay.invalid", FakeUpstreamWS);
  await until(() => upstreamWs !== null, "forward opened upstream ws");
  assert.equal(upstreamWs.binaryType, "arraybuffer", "forward sets binaryType = arraybuffer");
  const upBin = Uint8Array.from([0x51, 1, 1, 0, 7, 8, 9]);
  const downBin = Uint8Array.from([0x51, 1, 4, 1, 65, 9, 8, 7]);
  fSock.send(upBin);
  await until(() => wsGot.length === 1, "forward sent binary upstream");
  assert.ok(wsGot[0] instanceof Uint8Array);
  assert.deepEqual([...wsGot[0]], [...upBin]);
  upstreamWs.onmessage({data: downBin.buffer});
  await until(() => fClientGot.length === 1, "forward sent binary downstream");
  assert.ok(fClientGot[0] instanceof Uint8Array);
  assert.deepEqual([...fClientGot[0]], [...downBin]);
  fSock.close();

  // ---- RB03 security regressions: empty 0x2B OOM, hub text m.to dedup, forward() byte cap ----
  // 1. Empty 0x2B binary and "+" text continuation frames close channelSocket immediately (no OOM).
  {
    const [oA, oB] = channels();
    P.channelSocket(oB);
    oA.send(new Uint8Array([0x2B]));
    await until(() => oA.readyState === "closed", "empty 0x2B continuation closes channelSocket", 2000);
    const [tA, tB] = channels();
    P.channelSocket(tB);
    tA.send("+");
    await until(() => tA.readyState === "closed", "empty '+' text continuation closes channelSocket", 2000);
  }

  // 2. hub() deduplicates repeated CIDs in text m.to (prevents 64x unicast amplification).
  {
    const dedupHub = P.hub(k.room, k.auth);
    const mkRaw = () => {
      const [mine, theirs] = channels(), s = P.channelSocket(mine), heard = [];
      dedupHub.attach(P.channelSocket(theirs));
      s.onmessage = text => heard.push(JSON.parse(text));
      s.send(JSON.stringify({t: "join", room: k.room, auth: k.auth, v: 2}));
      return {s, heard};
    };
    const sender = mkRaw(), victim = mkRaw();
    await until(() => sender.heard.some(m => m.t === "joined") && victim.heard.some(m => m.t === "joined"), "dedup raw peers joined", 2000);
    const victimId = victim.heard.find(m => m.t === "joined").id;
    sender.s.send(JSON.stringify({t: "m", d: "once-only", to: Array(64).fill(victimId)}));
    await until(() => victim.heard.some(m => m.t === "m" && m.d === "once-only"), "victim received deduped message", 2000);
    await tick(30);
    assert.equal(victim.heard.filter(m => m.t === "m" && m.d === "once-only").length, 1, "m.to deduplicates repeated victim CIDs");
    dedupHub.close();
  }

  // 3. forward() caps pre-open early queue by byte size (STALL) and closes on ws.bufferedAmount > STALL.
  {
    const [eClient, eHost] = channels();
    const eSock = P.channelSocket(eClient);
    let slowWs = null;
    class SlowOpenWS {
      constructor() { this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob"; this.closed = false; slowWs = this; }
      send() {}
      close() { this.readyState = 3; this.closed = true; }
    }
    P.forward(P.channelSocket(eHost), "wss://relay.invalid", SlowOpenWS);
    const chunk = "A".repeat(1500 * 1024);
    eSock.send(chunk);
    eSock.send(chunk);
    eSock.send(chunk);
    await until(() => slowWs.closed && eClient.readyState === "closed", "forward() enforces STALL byte cap on early queue", 2000);

    const [bClient, bHost] = channels();
    const bSock = P.channelSocket(bClient);
    let congestedWs = null;
    class CongestedWS {
      constructor() { this.readyState = 1; this.bufferedAmount = P.constants.STALL + 1; this.binaryType = "blob"; this.closed = false; congestedWs = this; }
      send() {}
      close() { this.readyState = 3; this.closed = true; }
    }
    P.forward(P.channelSocket(bHost), "wss://relay.invalid", CongestedWS);
    bSock.send("over-stall");
    await until(() => congestedWs.closed && bClient.readyState === "closed", "forward() closes on ws.bufferedAmount > STALL", 2000);
  }

  // ---- v6-mlkem768-mldsa65 pairing round-trip: p: 6 invite propagation & binary frame exchange ----
  {
    const v6Suite = "v6-mlkem768-mldsa65";
    const v6Key = T.newRoomKey(), v6Salt = T.newSalt(), v6Keys = await T.keys(v6Key, v6Salt);
    const v6HostId = "p" + "B".repeat(22);
    const v6Offer = await P.offer({roomKey: v6Key, salt: v6Salt, host: v6HostId, suite: v6Suite, ttl: 60000}, () => {}, MockRTC);
    const unpackedV6 = await P.unpack("atrium-offer.", v6Offer.code);
    assert.equal(unpackedV6.p, 6, "v6 pairing offer packs p: 6");
    const v6Ans = await P.answer(v6Offer.code, MockRTC, {timeout: 2000});
    assert.equal(v6Ans.invite.suite, v6Suite, "v6 pairing answer propagates suite: v6-mlkem768-mldsa65");
    assert.equal(v6Ans.invite.roomKey, v6Key);
    assert.equal(v6Ans.invite.salt, v6Salt);
    assert.equal(v6Ans.invite.host, v6HostId);
    v6Ans.ready.catch(() => {});
    v6Ans.close();
    v6Offer.close();

    // Legacy v5 offer omits p and leaves invite.suite unset.
    const v5Offer = await P.offer({roomKey: v6Key, salt: v6Salt, host: v6HostId, ttl: 60000}, () => {}, MockRTC);
    const unpackedV5 = await P.unpack("atrium-offer.", v5Offer.code);
    assert.equal(unpackedV5.p, undefined, "legacy v5 pairing offer omits p");
    const v5Ans = await P.answer(v5Offer.code, MockRTC, {timeout: 2000});
    assert.equal(v5Ans.invite.suite, undefined, "legacy v5 pairing answer omits suite");
    v5Ans.ready.catch(() => {});
    v5Ans.close();
    v5Offer.close();

    // Future protocol > 6 and malformed o.p values are rejected cleanly by P.answer().
    const futureOffer = await P.pack("atrium-offer.", {v: 1, i: "0123abcd", sdp: goodSdp, k: v6Key, s: v6Salt, h: v6HostId, p: 7});
    await assert.rejects(P.answer(futureOffer, MockRTC), /Update Waffle to join this session\./, "P.answer rejects future o.p > 6");
    for (const badP of [0, -1, "6", 1.5]) {
      const badOffer = await P.pack("atrium-offer.", {v: 1, i: "0123abcd", sdp: goodSdp, k: v6Key, s: v6Salt, h: v6HostId, p: badP});
      await assert.rejects(P.answer(badOffer, MockRTC), /damaged/, "P.answer rejects invalid o.p=" + JSON.stringify(badP));
    }

    // parseInvitation: validates exact integer 1..99, rejects malformed &v=abc, sets protocol: 7 for &v=7, omits both when absent.
    const invV6 = T.invitation({relay: "wss://collab.example.org", roomKey: v6Key, salt: v6Salt, host: v6HostId, suite: v6Suite});
    const invV5 = T.invitation({relay: "wss://collab.example.org", roomKey: v6Key, salt: v6Salt, host: v6HostId});
    assert.equal(T.parseInvitation(invV6.link.replace("&v=6", "&v=abc")), null, "parseInvitation rejects malformed &v=abc");
    assert.equal(T.parseInvitation(invV6.text.replace("Protocol: 6", "Protocol: abc")), null, "parseInvitation rejects malformed Protocol: abc");
    assert.equal(T.parseInvitation(invV6.link.replace("&v=6", "&v=0")), null, "parseInvitation rejects &v=0");
    const parsedV7 = T.parseInvitation(invV6.link.replace("&v=6", "&v=7"));
    assert.equal(parsedV7?.protocol, 7, "parseInvitation sets protocol: 7 for &v=7");
    assert.equal(parsedV7?.suite, undefined, "parseInvitation leaves suite unset for future &v=7");
    assert.equal(T.parseInvitation(invV6.text.replace("Protocol: 6", "Protocol: 7"))?.protocol, 7, "parseInvitation sets protocol: 7 for Protocol: 7");
    assert.deepEqual(T.parseInvitation(invV6.link), {relay: "wss://collab.example.org", roomKey: v6Key, host: v6HostId, salt: v6Salt, protocol: 6, suite: v6Suite});
    const parsedV5 = T.parseInvitation(invV5.link);
    assert.deepEqual(parsedV5, {relay: "wss://collab.example.org", roomKey: v6Key, host: v6HostId, salt: v6Salt});
    assert.ok(!("protocol" in parsedV5) && !("suite" in parsedV5), "parseInvitation omits protocol and suite when absent");

    // Real v6-mlkem768-mldsa65 host + guest binary frame exchange through P.hub + P.channelSocket.
    const v6Hub = P.hub(v6Keys.room, v6Keys.auth);
    const v6Got = {host: [], guest: []};
    const v6Host = await T.connect({
      url: "ws://pair.invalid", roomKey: v6Key, salt: v6Salt, suite: v6Suite, path: "relay",
      WebSocket: v6Hub.hostSocket,
      onMessage(kind, body, from, info) { v6Got.host.push({kind, body, from, info}); }
    });
    await until(() => v6Host.state === "open", "v6 pair host open");
    const [pMine, pTheirs] = channels();
    let v6BinChunks = 0;
    const origPairSend = pMine.send.bind(pMine);
    pMine.send = d => { if (d instanceof Uint8Array) v6BinChunks++; return origPairSend(d); };
    v6Hub.attach(P.channelSocket(pTheirs));
    let pUsed = false;
    const v6Guest = await T.connect({
      url: "ws://pair.invalid", roomKey: v6Key, salt: v6Salt, suite: v6Suite, path: "relay",
      WebSocket: P.socketClass(() => pUsed ? null : (pUsed = true, P.channelSocket(pMine))),
      onMessage(kind, body, from, info) { v6Got.guest.push({kind, body, from, info}); }
    });
    await until(() => v6Guest.state === "open" && v6Host.paths().has(v6Guest.peer) && v6Guest.paths().has(v6Host.peer), "v6 pair PQ handshake complete", 10000);
    assert.equal(v6Host.protocol, 6);
    assert.equal(v6Guest.protocol, 6);

    const v6Snap = {kind: "paired-v6", items: Array.from({length: 400}, (_, i) => ({id: "v" + i, x: i, y: i * 2}))};
    await v6Host.send("snapshot", v6Snap);
    await until(() => v6Got.guest.some(m => m.kind === "snapshot" && m.body?.kind === "paired-v6"), "v6 snapshot reaches paired guest", 5000);
    assert.deepEqual(v6Got.guest.find(m => m.body?.kind === "paired-v6").body, v6Snap);

    const v6Raw = crypto.getRandomValues(new Uint8Array(24 * 1024));
    await v6Guest.sendBinary("ops", v6Raw, {to: v6Host.peer});
    await until(() => v6Got.host.some(m => m.kind === "ops" && m.info?.binary === true), "v6 sendBinary reaches paired host", 5000);
    assert.deepEqual([...v6Got.host.find(m => m.info?.binary === true).body], [...v6Raw]);
    assert.ok(v6BinChunks >= 4, "v6 pairing channel carried native binary Uint8Array frames (got " + v6BinChunks + ")");
    assert.deepEqual([v6Host.stats.bad, v6Guest.stats.bad], [0, 0]);
    v6Host.close(); v6Guest.close(); v6Hub.close();
  }

  console.log("collab-pair: ok (codes compressed and whitespace-tolerant, damaged codes refused, hub joins, host and guest messages, large bodies in pieces, the keepalive answered to its sender, wrong key refused, leaving, offer TTL, candidate check, socketClass early close and error propagation, hub joinTimeout, native binary channelSocket/hub/forward, empty 0x2B OOM, m.to dedup, forward byte cap, v6-mlkem768-mldsa65 pairing & p: 6 propagation)");
}, {exit: true});
