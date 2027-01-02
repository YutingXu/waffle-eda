"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleNoble && typeof require === "function") require("../../shared/encoding-crypto/vendor/noble.js");
if (!globalThis.WaffleCollabTransport && typeof require === "function") require("./collab-transport.js");

// WaffleCollabCryptoPQ: v6 post-quantum hybrid collaboration crypto suite
// (ML-KEM-768+P-256 mutual 1-RTT handshake, ML-DSA-65+ECDSA P-256 hybrid identity,
// Sender Keys with pairwise SHAKE256 MACs / ML-DSA-65 bootstrap, PCS rekey on peer leave).
globalThis.WaffleCollabCryptoPQ = (() => {
  const G = globalThis;
  const SUITE_ID = "v6-mlkem768-mldsa65", PROTOCOL = 6;
  const DSA_PUB_LEN = 1952, DSA_SIG_LEN = 3309, ECDSA_PUB_LEN = 65, ECDSA_SIG_LEN = 64;
  const KEM_PUB_LEN = 1249, KEM_CT_LEN = 1153, HS_ID_LEN = 16, WRAP_LEN = 64;
  const HEADER_LEN = 36, MIN_FRAME_LEN = HEADER_LEN + 16, MAX_FRAME_LEN = 1024 * 1024, MAX_SIG_LEN = 65536;
  const MAX_IDENTITIES = 32, MAX_KEY_CACHE = 1024, MAX_PENDING_HS = 256, MAX_PEER_IDENTITIES = 128, MAX_SEEN_HS = 64;
  const REKEY_GRACE_MS = 10000, REKEY_GRACE_FRAMES = 16, MAX_LOOKAHEAD_GEN = 16;
  const FT_CONTROL = 1, FT_BROADCAST = 2, FT_UNICAST = 3;
  const AUTH_AEAD = 0, AUTH_MAC = 1, AUTH_DSA = 2;
  const PEER_ID = /^p[A-Za-z0-9_-]{22}$/, V5_FRAME = /^5:p[A-Za-z0-9_-]{22}\./;
  const SIG_FRAME = /^6s:(p[A-Za-z0-9_-]{22})\./;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const utf8 = s => enc.encode(s);
  const ID_CTX = utf8("waffle-collab-id-v6"), INIT_CTX = utf8("waffle-pq-init-v6"), BCAST_CTX = utf8("waffle-bcast-v6");
  const MAC_PREFIX = utf8("waffle-mac-v6|"), AAD_PREFIX = utf8("waffle-v6|"), PIPE = utf8("|");
  const {encode: b64, decode: unb64} = G.WaffleBase64;
  const b64url = bytes => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const subtle = () => {
    const s = G.crypto?.subtle;
    if (!s) throw Error("This window has no Web Crypto (a secure context is needed for live sessions).");
    return s;
  };
  const rand = n => G.crypto.getRandomValues(new Uint8Array(n));
  const hkdf = s => ({name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(s)});
  const zero = buf => { if (buf instanceof Uint8Array) buf.fill(0); };
  const noble = () => G.WaffleNoble;
  const identities = new Map();

  function unb64url(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw Error("Invalid base64url.");
    const pad = (4 - (text.length % 4)) % 4;
    const out = unb64(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad));
    if (b64url(out) !== text) throw Error("Invalid base64url.");
    return out;
  }

  function concat(...parts) {
    const bufs = parts.map(p => typeof p === "string" ? utf8(p) : p);
    let total = 0;
    for (const b of bufs) total += b.byteLength;
    const out = new Uint8Array(total);
    let at = 0;
    for (const b of bufs) { out.set(b, at); at += b.byteLength; }
    return out;
  }

  function lp(...fields) {
    const bufs = fields.map(f => typeof f === "string" ? utf8(f) : f);
    let total = 0;
    for (const b of bufs) total += 4 + b.byteLength;
    const out = new Uint8Array(total), view = new DataView(out.buffer);
    let at = 0;
    for (const b of bufs) {
      view.setUint32(at, b.byteLength, false);
      at += 4;
      out.set(b, at);
      at += b.byteLength;
    }
    return out;
  }

  function u32be(n) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, n >>> 0, false);
    return out;
  }

  function writeCounterIv(buf, offset, prefix32, counter) {
    if (counter >= Number.MAX_SAFE_INTEGER) throw Error("Nonce counter exhausted.");
    const view = new DataView(buf.buffer, buf.byteOffset + offset, 12);
    view.setUint32(0, prefix32 >>> 0, false);
    view.setUint32(4, Math.floor(counter / 0x100000000) >>> 0, false);
    view.setUint32(8, counter >>> 0, false);
  }

  function ctEqual(a, b) {
    if (a.byteLength !== b.byteLength) return false;
    let diff = 0;
    for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  async function sha256(...parts) {
    const data = parts.length === 1 && parts[0] instanceof Uint8Array ? parts[0] : concat(...parts);
    return new Uint8Array(await subtle().digest("SHA-256", data));
  }

  function importAesGcm(raw) {
    return subtle().importKey("raw", raw, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
  }

  function shake256Zero(dkLen, ...parts) {
    const input = concat(...parts);
    try { return noble().shake256(input, {dkLen}); }
    finally { zero(input); }
  }

  async function derivePairwiseKeys(pskBytes, ssI, ssR, tFull) {
    const block = shake256Zero(128, pskBytes, ssI, ssR, tFull);
    let macI2R = null, macR2I = null;
    try {
      const kI2R = await importAesGcm(block.subarray(0, 32));
      const kR2I = await importAesGcm(block.subarray(32, 64));
      macI2R = block.slice(64, 96);
      macR2I = block.slice(96, 128);
      const out = {kI2R, kR2I, macI2R, macR2I};
      macI2R = macR2I = null;
      return out;
    } finally {
      zero(block); zero(macI2R); zero(macR2I);
    }
  }

  async function derivePeerBytes(dsaPub, ecdsaPub) {
    return (await sha256("waffle-peer-v6|", dsaPub, ecdsaPub)).subarray(0, 16);
  }
  const peerFromBytes = bytes => "p" + b64url(bytes);

  async function createIdentity() {
    const {ml_dsa65} = noble();
    const dsa = ml_dsa65.keygen();
    const ecdsaKey = await subtle().generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
    const ecdsaPub = new Uint8Array(await subtle().exportKey("raw", ecdsaKey.publicKey));
    const peerBytes = await derivePeerBytes(dsa.publicKey, ecdsaPub);
    const idHash = await sha256(dsa.publicKey, ecdsaPub);
    return {
      dsaPub: dsa.publicKey, dsaSec: dsa.secretKey, ecdsaKey, ecdsaPub,
      idHash, peerBytes, peer: peerFromBytes(peerBytes), seq: 0, proofEpoch: 0
    };
  }

  function acquireIdentity(room, persist) {
    if (!persist) {
      return createIdentity().then(id => {
        let released = false;
        return {id, release: () => { if (!released) { released = true; zero(id.dsaSec); } }};
      });
    }
    let entry = identities.get(room);
    if (!entry) {
      if (identities.size >= MAX_IDENTITIES) {
        let victimKey = null, victim = null;
        for (const [k, e] of identities) {
          if (victim === null) { victimKey = k; victim = e; }
          if (e.refs === 0) { victimKey = k; victim = e; break; }
        }
        if (victim) {
          identities.delete(victimKey);
          victim.evicted = true;
          if (victim.refs === 0) {
            victim.promise.then(id => { if (victim.refs === 0) zero(id?.dsaSec); }, () => { /* silent: best-effort-cleanup */ });
          }
        }
      }
      entry = {refs: 0, evicted: false, promise: null};
      entry.promise = createIdentity().catch(err => {
        if (identities.get(room) === entry) identities.delete(room);
        throw err;
      });
      identities.set(room, entry);
    }
    entry.refs++;
    return entry.promise.then(
      id => {
        let released = false;
        return {
          id,
          release: () => {
            if (released) return;
            released = true;
            entry.refs = Math.max(0, entry.refs - 1);
            if (entry.evicted && entry.refs === 0) zero(id.dsaSec);
          }
        };
      },
      err => { entry.refs = Math.max(0, entry.refs - 1); throw err; }
    );
  }

  function deriveCachedKey(cache, hk, label, senderPeer) {
    let key = cache.get(senderPeer);
    if (!key) {
      if (cache.size >= MAX_KEY_CACHE) cache.clear();
      key = subtle().deriveKey(hkdf(label + senderPeer), hk, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
      cache.set(senderPeer, key);
    }
    return key;
  }

  async function wrapSenderKey(aesKey, gen, skBytes, aad, ivDir = null) {
    const iv = ivDir == null ? rand(12) : concat(u32be((ivDir | 0x80000000) >>> 0), rand(8));
    const pt = concat(u32be(gen), skBytes);
    try {
      const ct = new Uint8Array(await subtle().encrypt({name: "AES-GCM", iv, additionalData: aad}, aesKey, pt));
      return concat(iv, ct);
    } finally { zero(pt); }
  }

  async function unwrapSenderKey(aesKey, wrapped, aad, ivDir = null) {
    if (wrapped.byteLength !== WRAP_LEN) throw Error("Invalid wrapped sender key.");
    if (ivDir != null) {
      const got = new DataView(wrapped.buffer, wrapped.byteOffset, 4).getUint32(0, false);
      if (got !== ((ivDir | 0x80000000) >>> 0)) throw Error("Invalid wrapped sender key IV.");
    }
    const pt = new Uint8Array(await subtle().decrypt(
      {name: "AES-GCM", iv: wrapped.subarray(0, 12), additionalData: aad},
      aesKey, wrapped.subarray(12)
    ));
    try {
      const gen = new DataView(pt.buffer, pt.byteOffset, 4).getUint32(0, false);
      if (gen < 1) throw Error("Invalid sender key generation.");
      const key = await importAesGcm(pt.subarray(4, 36));
      return {gen, key};
    } finally { zero(pt); }
  }

  function installSenderKey(S, who, gen, key) {
    const prev = S.peerSenderKeys.get(who);
    const entry = {gen, key, prevGen: 0, prevKey: null, prevAt: 0, prevUsed: 0};
    if (prev && prev.gen !== gen) {
      entry.prevGen = prev.gen;
      entry.prevKey = prev.key;
      entry.prevAt = Date.now();
    }
    S.peerSenderKeys.set(who, entry);
  }

  function zeroPairwise(pw) {
    if (!pw) return;
    zero(pw.txMac);
    zero(pw.rxMac);
  }

  function setPairwise(S, who, next) {
    zeroPairwise(S.pairwise.get(who));
    S.pairwise.set(who, next);
  }

  function assertAlive(S) {
    if (S.disposed) throw Error("PQ crypto suite disposed.");
  }

  function recordSeenHs(S, who, hsId) {
    let set = S.seenHs.get(who);
    if (!set) { set = new Set(); S.seenHs.set(who, set); }
    if (set.size >= MAX_SEEN_HS) set.delete(set.keys().next().value);
    set.add(hsId);
  }

  // ---- Identity proofs -------------------------------------------------------------------------
  async function makeProof(S, cid, epoch) {
    assertAlive(S);
    if (typeof cid !== "string" || !cid || cid.length > 128) throw Error("Invalid connection id.");
    const ep = Number.isSafeInteger(epoch) && epoch > 0
      ? (S.me.proofEpoch = Math.max(S.me.proofEpoch || 0, epoch), epoch)
      : (S.me.proofEpoch = (S.me.proofEpoch || 0) + 1);
    const kemHash = await sha256(S.kem.publicKey);
    assertAlive(S);
    const msg = lp("waffle-collab-id-v6", S.room, cid, String(ep), kemHash);
    const sigDsa = noble().ml_dsa65.sign(msg, S.me.dsaSec, {context: ID_CTX});
    const sigEcdsa = new Uint8Array(await subtle().sign({name: "ECDSA", hash: "SHA-256"}, S.me.ecdsaKey.privateKey, msg));
    assertAlive(S);
    return {
      pub: {dsa: b64(S.me.dsaPub), ecdsa: b64(S.me.ecdsaPub), kem: b64(S.kem.publicKey)},
      sig: {dsa: b64(sigDsa), ecdsa: b64(sigEcdsa)},
      epoch: ep
    };
  }

  async function verifyPeerProof(S, a, b, c) {
    assertAlive(S);
    const hasWho = c !== undefined;
    const expectedWho = hasWho ? a : null, cid = hasWho ? b : a, p = hasWho ? c : b;
    const fail = hasWho ? {ok: false} : null;
    if (typeof cid !== "string" || !cid || cid.length > 128) return fail;
    if (!p || typeof p !== "object" || !p.pub || !p.sig) return fail;
    if (!Number.isSafeInteger(p.epoch) || p.epoch < 1) return fail;
    const {dsa: dsaS, ecdsa: ecdsaS, kem: kemS} = p.pub;
    const {dsa: sigDsaS, ecdsa: sigEcdsaS} = p.sig;
    if (typeof dsaS !== "string" || typeof ecdsaS !== "string" || typeof kemS !== "string" ||
        typeof sigDsaS !== "string" || typeof sigEcdsaS !== "string") return fail;
    if (dsaS.length > 2700 || ecdsaS.length > 100 || kemS.length > 1700 || sigDsaS.length > 4500 || sigEcdsaS.length > 100) return fail;
    let dsaPub, ecdsaPub, kemPub, sigDsa, sigEcdsa;
    try {
      dsaPub = unb64(dsaS); ecdsaPub = unb64(ecdsaS); kemPub = unb64(kemS);
      sigDsa = unb64(sigDsaS); sigEcdsa = unb64(sigEcdsaS);
    } catch { /* silent: probe */ return fail; }
    if (dsaPub.length !== DSA_PUB_LEN || ecdsaPub.length !== ECDSA_PUB_LEN || ecdsaPub[0] !== 0x04 ||
        kemPub.length !== KEM_PUB_LEN || kemPub[1184] !== 0x04 ||
        sigDsa.length !== DSA_SIG_LEN || sigEcdsa.length !== ECDSA_SIG_LEN) return fail;
    const peerBytes = await derivePeerBytes(dsaPub, ecdsaPub);
    assertAlive(S);
    const derivedPeer = peerFromBytes(peerBytes);
    if (expectedWho !== null && derivedPeer !== expectedWho) return fail;
    const prevBefore = S.peerIdentities.get(derivedPeer);
    if (prevBefore && (p.epoch < prevBefore.epoch || (p.epoch === prevBefore.epoch && !ctEqual(prevBefore.kemPub, kemPub)))) return fail;
    try {
      await subtle().importKey("raw", kemPub.subarray(1184), {name: "ECDH", namedCurve: "P-256"}, false, []);
    } catch { /* silent: probe */ return fail; }
    assertAlive(S);
    const kemHash = await sha256(kemPub);
    assertAlive(S);
    const msg = lp("waffle-collab-id-v6", S.room, cid, String(p.epoch), kemHash);
    if (!noble().ml_dsa65.verify(sigDsa, msg, dsaPub, {context: ID_CTX})) return fail;
    let ecdsaKey = null, ecdsaOk = false;
    try {
      ecdsaKey = await subtle().importKey("raw", ecdsaPub, {name: "ECDSA", namedCurve: "P-256"}, false, ["verify"]);
      ecdsaOk = await subtle().verify({name: "ECDSA", hash: "SHA-256"}, ecdsaKey, sigEcdsa, msg);
    } catch { /* silent: probe */ return fail; }
    assertAlive(S);
    if (!ecdsaOk) return fail;
    const idHash = await sha256(dsaPub, ecdsaPub);
    assertAlive(S);
    if (expectedWho !== null && derivedPeer !== expectedWho) return fail;
    const prev = S.peerIdentities.get(derivedPeer);
    if (prev && (p.epoch < prev.epoch || (p.epoch === prev.epoch && !ctEqual(prev.kemPub, kemPub)))) return fail;
    if (prev && p.epoch === prev.epoch && ctEqual(prev.kemPub, kemPub)) {
      if (!ctEqual(prev.idHash, idHash)) return fail;
      return {ok: true, peer: derivedPeer, epoch: p.epoch, pubKey: dsaS + "." + ecdsaS};
    }
    if (!S.peerIdentities.has(derivedPeer) && S.peerIdentities.size >= MAX_PEER_IDENTITIES) {
      let evicted = false;
      for (const k of S.peerIdentities.keys()) {
        if (S.pairwise.has(k) || S.pendingHs.has(k)) continue;
        S.peerIdentities.delete(k);
        evicted = true;
        break;
      }
      if (!evicted) return fail;
    }
    S.peerIdentities.set(derivedPeer, {dsaPub, ecdsaPub, ecdsaKey, kemPub, idHash, peerBytes, epoch: p.epoch});
    return {ok: true, peer: derivedPeer, epoch: p.epoch, pubKey: dsaS + "." + ecdsaS};
  }

  // ---- 1-RTT mutual contributory PQ handshake --------------------------------------------------
  async function syncSenderKeyTo(S, who, pw, ctx) {
    while (!S.disposed && S.pairwise.get(who) === pw) {
      const gen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
      const aad = lp("waffle-pq-v6-rekey", S.room, S.me.peer, who, String(gen));
      let wrapped;
      try { wrapped = await wrapSenderKey(pw.txKey, gen, snap, aad, pw.txDir); }
      finally { zero(snap); }
      if (S.disposed || S.pairwise.get(who) !== pw) return;
      if (S.senderKeyGen !== gen) continue;
      await ctx?.sendControl?.({step: "rekey", to: who, gen, sk: b64(wrapped)}, who);
      if (S.senderKeyGen === gen) return;
    }
  }

  async function beginPairwiseHs(S, who) {
    assertAlive(S);
    if (typeof who !== "string" || !PEER_ID.test(who) || !(S.me.peer < who)) return null;
    const resp = S.peerIdentities.get(who);
    if (!resp) throw Error("Peer identity not verified: " + who);
    const hsIdBytes = rand(HS_ID_LEN), hsId = b64url(hsIdBytes);
    const {cipherText: ctI, sharedSecret: ssI} = noble().ml_kem768_p256.encapsulate(resp.kemPub);
    const sentSkGen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
    let kInitRaw = null, keepSsI = false;
    try {
      const t1 = lp("waffle-pq-v6-t1", S.room, S.me.peer, who, S.me.idHash, resp.idHash, S.kem.publicKey, resp.kemPub, hsIdBytes, ctI);
      kInitRaw = shake256Zero(32, S.pskBytes, ssI, t1);
      const kInit = await importAesGcm(kInitRaw);
      assertAlive(S);
      const wrapI = await wrapSenderKey(kInit, sentSkGen, snap, t1);
      assertAlive(S);
      const initSignMsg = lp("waffle-pq-v6-init", t1, wrapI);
      const sigDsa = noble().ml_dsa65.sign(initSignMsg, S.me.dsaSec, {context: INIT_CTX});
      const sigEcdsa = new Uint8Array(await subtle().sign({name: "ECDSA", hash: "SHA-256"}, S.me.ecdsaKey.privateKey, initSignMsg));
      assertAlive(S);
      if (S.peerIdentities.get(who) !== resp) throw Error("Peer left during handshake.");
      const old = S.pendingHs.get(who);
      if (old) zero(old.ssI);
      if (!S.pendingHs.has(who) && S.pendingHs.size >= MAX_PENDING_HS) {
        const k = S.pendingHs.keys().next().value;
        zero(S.pendingHs.get(k)?.ssI);
        S.pendingHs.delete(k);
      }
      S.pendingHs.set(who, {
        hsId, hsIdBytes, ctI, ssI, sentSkGen,
        respIdHash: resp.idHash, respKemPub: resp.kemPub, at: Date.now()
      });
      keepSsI = true;
      return {step: "init", to: who, hs: hsId, ct: b64(ctI), sk: b64(wrapI), sig: {dsa: b64(sigDsa), ecdsa: b64(sigEcdsa)}};
    } finally {
      zero(kInitRaw); zero(snap);
      if (!keepSsI) zero(ssI);
    }
  }

  async function acceptPairwiseHs(S, who, body) {
    assertAlive(S);
    if (typeof who !== "string" || !PEER_ID.test(who) || !(who < S.me.peer)) throw Error("Invalid pairwise initiator.");
    if (!body || body.step !== "init" || body.to !== S.me.peer) throw Error("Invalid pairwise init message.");
    const init = S.peerIdentities.get(who);
    if (!init) throw Error("Peer identity not verified: " + who);
    if (typeof body.hs !== "string" || typeof body.ct !== "string" || typeof body.sk !== "string" ||
        !body.sig || typeof body.sig.dsa !== "string" || typeof body.sig.ecdsa !== "string" ||
        body.hs.length > 32 || body.ct.length > 1600 || body.sk.length > 100 ||
        body.sig.dsa.length > 4500 || body.sig.ecdsa.length > 100) throw Error("Bad pairwise init.");
    const hsIdBytes = unb64url(body.hs), ctI = unb64(body.ct), wrapI = unb64(body.sk);
    const sigDsa = unb64(body.sig.dsa), sigEcdsa = unb64(body.sig.ecdsa);
    if (hsIdBytes.length !== HS_ID_LEN || ctI.length !== KEM_CT_LEN || wrapI.length !== WRAP_LEN ||
        sigDsa.length !== DSA_SIG_LEN || sigEcdsa.length !== ECDSA_SIG_LEN) throw Error("Bad pairwise init lengths.");
    if (S.seenHs.get(who)?.has(body.hs)) throw Error("Replayed pairwise handshake.");
    const t1 = lp("waffle-pq-v6-t1", S.room, who, S.me.peer, init.idHash, S.me.idHash, init.kemPub, S.kem.publicKey, hsIdBytes, ctI);
    const initSignMsg = lp("waffle-pq-v6-init", t1, wrapI);
    const {ml_dsa65, ml_kem768_p256} = noble();
    if (!ml_dsa65.verify(sigDsa, initSignMsg, init.dsaPub, {context: INIT_CTX})) throw Error("Invalid pairwise init signature.");
    if (!await subtle().verify({name: "ECDSA", hash: "SHA-256"}, init.ecdsaKey, sigEcdsa, initSignMsg)) {
      throw Error("Invalid pairwise init signature.");
    }
    assertAlive(S);
    if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
    if (S.seenHs.get(who)?.has(body.hs)) throw Error("Replayed pairwise handshake.");
    recordSeenHs(S, who, body.hs);
    const ssI = ml_kem768_p256.decapsulate(ctI, S.kem.secretKey);
    let ssR = null, kInitRaw = null, keys = null;
    try {
      kInitRaw = shake256Zero(32, S.pskBytes, ssI, t1);
      const kInit = await importAesGcm(kInitRaw);
      assertAlive(S);
      const initSk = await unwrapSenderKey(kInit, wrapI, t1);
      assertAlive(S);
      if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
      const encap = ml_kem768_p256.encapsulate(init.kemPub);
      const ctR = encap.cipherText;
      ssR = encap.sharedSecret;
      const tFull = lp("waffle-pq-v6-t2", S.room, who, S.me.peer, init.idHash, S.me.idHash, init.kemPub, S.kem.publicKey, hsIdBytes, ctI, ctR);
      keys = await derivePairwiseKeys(S.pskBytes, ssI, ssR, tFull);
      let wrapR;
      for (;;) {
        assertAlive(S);
        if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
        const wrapGen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
        try { wrapR = await wrapSenderKey(keys.kR2I, wrapGen, snap, tFull, 2); }
        finally { zero(snap); }
        assertAlive(S);
        if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
        if (S.senderKeyGen === wrapGen) break;
      }
      setPairwise(S, who, {
        txKey: keys.kR2I, rxKey: keys.kI2R, txMac: keys.macR2I, rxMac: keys.macI2R,
        txDir: 2, rxDir: 1, txCounter: 0, peerTag: init.peerBytes.slice(0, 4)
      });
      keys = null;
      installSenderKey(S, who, initSk.gen, initSk.key);
      return {step: "resp", to: who, hs: body.hs, ct: b64(ctR), sk: b64(wrapR)};
    } finally {
      zero(ssI); zero(ssR); zero(kInitRaw);
      if (keys) { zero(keys.macI2R); zero(keys.macR2I); }
    }
  }

  async function finishPairwiseHs(S, who, body, ctx) {
    assertAlive(S);
    if (typeof who !== "string" || !PEER_ID.test(who) || !(S.me.peer < who)) throw Error("Invalid pairwise responder.");
    if (!body || body.step !== "resp" || body.to !== S.me.peer) throw Error("Invalid pairwise resp message.");
    const pend = S.pendingHs.get(who);
    if (!pend || pend.hsId !== body.hs) throw Error("Unknown pairwise handshake.");
    if (typeof body.ct !== "string" || typeof body.sk !== "string" ||
        body.ct.length > 1600 || body.sk.length > 100) throw Error("Bad pairwise resp.");
    const ctR = unb64(body.ct), wrapR = unb64(body.sk);
    if (ctR.length !== KEM_CT_LEN || wrapR.length !== WRAP_LEN) throw Error("Bad pairwise resp lengths.");
    const ssR = noble().ml_kem768_p256.decapsulate(ctR, S.kem.secretKey);
    let keys = null;
    try {
      const tFull = lp("waffle-pq-v6-t2", S.room, S.me.peer, who, S.me.idHash, pend.respIdHash, S.kem.publicKey, pend.respKemPub, pend.hsIdBytes, pend.ctI, ctR);
      keys = await derivePairwiseKeys(S.pskBytes, pend.ssI, ssR, tFull);
      assertAlive(S);
      const respSk = await unwrapSenderKey(keys.kR2I, wrapR, tFull, 2);
      assertAlive(S);
      const respId = S.peerIdentities.get(who);
      if (S.pendingHs.get(who) !== pend || !respId) throw Error("Peer left during handshake.");
      const pw = {
        txKey: keys.kI2R, rxKey: keys.kR2I, txMac: keys.macI2R, rxMac: keys.macR2I,
        txDir: 1, rxDir: 2, txCounter: 0, peerTag: respId.peerBytes.slice(0, 4)
      };
      setPairwise(S, who, pw);
      keys = null;
      installSenderKey(S, who, respSk.gen, respSk.key);
      S.pendingHs.delete(who);
      zero(pend.ssI);
      if (S.senderKeyGen !== pend.sentSkGen) await syncSenderKeyTo(S, who, pw, ctx || S.ctx);
      return true;
    } finally {
      zero(ssR);
      if (keys) { zero(keys.macI2R); zero(keys.macR2I); }
    }
  }

  // ---- Control & PCS rotation on peer departure ------------------------------------------------
  async function handleRekey(S, who, body) {
    assertAlive(S);
    if (!body || body.to !== S.me.peer || !Number.isSafeInteger(body.gen) || body.gen < 1 || typeof body.sk !== "string" || body.sk.length > 100) {
      throw Error("Invalid rekey message.");
    }
    const pw = S.pairwise.get(who);
    if (!pw) throw Error("Rekey from peer without pairwise session.");
    const cur = S.peerSenderKeys.get(who);
    if (cur && body.gen <= cur.gen) throw Error("Stale sender key generation.");
    const wrapped = unb64(body.sk);
    const aad = lp("waffle-pq-v6-rekey", S.room, who, S.me.peer, String(body.gen));
    const sk = await unwrapSenderKey(pw.rxKey, wrapped, aad, pw.rxDir);
    assertAlive(S);
    if (S.pairwise.get(who) !== pw) throw Error("Peer left during rekey.");
    if (sk.gen !== body.gen) throw Error("Rekey generation mismatch.");
    const curAfter = S.peerSenderKeys.get(who);
    if (curAfter && sk.gen <= curAfter.gen) throw Error("Stale sender key generation.");
    installSenderKey(S, who, sk.gen, sk.key);
  }

  async function handleControl(S, who, body, ctx) {
    assertAlive(S);
    const c = ctx || S.ctx;
    if (!body || typeof body !== "object") throw Error("Invalid PQ control message.");
    if (body.step === "rekey") return handleRekey(S, who, body);
    if (body.step === "init") {
      const resp = await acceptPairwiseHs(S, who, body);
      if (resp && !S.disposed) await c?.sendControl?.(resp, who);
      return resp;
    }
    if (body.step === "resp") return finishPairwiseHs(S, who, body, c);
    throw Error("Unknown PQ control step.");
  }

  async function handlePeerLeft(S, who, ctx) {
    if (S.disposed) return;
    const c = ctx || S.ctx;
    const hadSession = S.pairwise.has(who) || S.pendingHs.has(who);
    zeroPairwise(S.pairwise.get(who));
    S.pairwise.delete(who);
    zero(S.pendingHs.get(who)?.ssI);
    S.pendingHs.delete(who);
    S.peerSenderKeys.delete(who);
    S.peerIdentities.delete(who);
    S.seenHs.delete(who);
    if (!hadSession) return;
    // Synchronously rotate own Sender Key so concurrent sends use the new key immediately.
    const oldBytes = S.senderKeyBytes;
    S.senderKeyGen++;
    S.senderKeyBytes = rand(32);
    S.senderTx = 0;
    S.senderAesKey = importAesGcm(S.senderKeyBytes);
    const gen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
    zero(oldBytes);
    try {
      const targets = [...S.pairwise.keys()];
      for (const p of targets) {
        if (S.disposed || S.senderKeyGen !== gen) break;
        if (p === who) continue;
        const pw = S.pairwise.get(p);
        if (!pw) continue;
        const aad = lp("waffle-pq-v6-rekey", S.room, S.me.peer, p, String(gen));
        const wrapped = await wrapSenderKey(pw.txKey, gen, snap, aad, pw.txDir);
        if (S.disposed || S.senderKeyGen !== gen) break;
        if (S.pairwise.get(p) === pw) {
          await c?.sendControl?.({step: "rekey", to: p, gen, sk: b64(wrapped)}, p);
        }
      }
    } finally { zero(snap); }
  }

  // ---- Sealed 4-byte-aligned framing -----------------------------------------------------------
  async function sealFrame(S, bytes, opts = {}) {
    assertAlive(S);
    const pt = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let lane = Number.isInteger(opts.lane) && opts.lane >= 0 && opts.lane <= 3 ? opts.lane : 1;
    const transient = !!opts.transient;
    const ctx = opts.ctx || S.ctx;
    let frameType, authMode = AUTH_AEAD, keyGen = 0, keyPromise, pw = null, readyList = null;
    const hdr = new Uint8Array(HEADER_LEN), hView = new DataView(hdr.buffer);

    if (opts.control === true || lane === 0) {
      frameType = FT_CONTROL;
      lane = 0;
      keyPromise = deriveCachedKey(S.ctrlKeys, S.hk, "waffle-collab/v6/ctrl/", S.me.peer);
      hdr.set(rand(12), 24);
    } else if (opts.to != null) {
      if (typeof opts.to !== "string" || !PEER_ID.test(opts.to) || !S.pairwise.has(opts.to)) {
        throw Error("Pairwise session not ready for unicast target.");
      }
      pw = S.pairwise.get(opts.to);
      frameType = FT_UNICAST;
      keyPromise = pw.txKey;
      writeCounterIv(hdr, 24, pw.txDir, ++pw.txCounter);
    } else {
      frameType = FT_BROADCAST;
      keyGen = S.senderKeyGen;
      keyPromise = S.senderAesKey;
      writeCounterIv(hdr, 24, keyGen, ++S.senderTx);
      const bound = ctx?.peers?.() || [];
      readyList = [...S.pairwise.keys()];
      if (readyList.length > 0 && readyList.length <= 255 && (transient || bound.every(p => p === S.me.peer || S.pairwise.has(p)))) {
        authMode = AUTH_MAC;
      } else if (!transient) {
        authMode = AUTH_DSA;
      } else {
        authMode = AUTH_MAC;
        readyList = [];
      }
    }

    hdr[0] = PROTOCOL;
    hdr[1] = frameType;
    hdr[2] = (lane & 0x03) | ((authMode & 0x03) << 2);
    hdr[3] = 0;
    hView.setUint32(4, keyGen >>> 0, false);
    hdr.set(S.me.peerBytes, 8);
    const aad = concat(AAD_PREFIX, S.roomBytes, PIPE, hdr.subarray(0, 24));
    const ct = new Uint8Array(await subtle().encrypt({name: "AES-GCM", iv: hdr.subarray(24, 36), additionalData: aad}, await keyPromise, pt));
    assertAlive(S);
    const bodyLen = HEADER_LEN + ct.byteLength;

    if (frameType !== FT_BROADCAST) {
      const out = new Uint8Array(bodyLen);
      out.set(hdr, 0); out.set(ct, HEADER_LEN);
      return out;
    }
    const trailerLen = authMode === AUTH_MAC ? readyList.length * 20 + 1 : DSA_SIG_LEN;
    const out = new Uint8Array(bodyLen + trailerLen);
    out.set(hdr, 0); out.set(ct, HEADER_LEN);
    const digest = await sha256(out.subarray(0, bodyLen));
    assertAlive(S);
    if (authMode === AUTH_MAC) {
      let at = bodyLen, written = 0;
      for (const p of readyList) {
        const entry = S.pairwise.get(p);
        if (!entry) continue;
        const tag = shake256Zero(16, MAC_PREFIX, entry.txMac, digest);
        out.set(entry.peerTag, at);
        out.set(tag, at + 4);
        zero(tag);
        at += 20; written++;
      }
      if (written === readyList.length) {
        out[out.byteLength - 1] = written;
        return out;
      }
      const trimmed = out.slice(0, bodyLen + written * 20 + 1);
      trimmed[trimmed.byteLength - 1] = written;
      return trimmed;
    }
    out.set(noble().ml_dsa65.sign(digest, S.me.dsaSec, {context: BCAST_CTX}), bodyLen);
    return out;
  }

  async function openBroadcast(S, wire, view, info) {
    const {senderPeer, lane, authMode, keyGen, iv, aad} = info;
    const senderId = S.peerIdentities.get(senderPeer), pw = S.pairwise.get(senderPeer);
    if (!senderId || (authMode === AUTH_MAC && !pw)) throw Object.assign(Error("defer"), {defer: true});
    if (keyGen < 1) throw Error("Bad sender key generation.");

    let ctEnd;
    if (authMode === AUTH_MAC) {
      const count = wire[wire.byteLength - 1];
      const trailerLen = 1 + count * 20;
      ctEnd = wire.byteLength - trailerLen;
      if (ctEnd < HEADER_LEN + 16) throw Error("Short broadcast frame.");
      if (count === 0) throw Error("Unauthenticated broadcast frame.");
      const digest = await sha256(wire.subarray(0, ctEnd));
      assertAlive(S);
      if (S.pairwise.get(senderPeer) !== pw) throw Error("Peer left.");
      const expected = shake256Zero(16, MAC_PREFIX, pw.rxMac, digest);
      const myTag = S.me.peerBytes;
      let matched = false;
      try {
        for (let i = 0, at = ctEnd; i < count; i++, at += 20) {
          if (wire[at] === myTag[0] && wire[at + 1] === myTag[1] && wire[at + 2] === myTag[2] && wire[at + 3] === myTag[3]) {
            if (ctEqual(wire.subarray(at + 4, at + 20), expected)) { matched = true; break; }
          }
        }
      } finally { zero(expected); }
      if (!matched) throw Error("Bad broadcast MAC.");
    } else if (authMode === AUTH_DSA) {
      ctEnd = wire.byteLength - DSA_SIG_LEN;
      if (ctEnd < HEADER_LEN + 16) throw Error("Short signed broadcast frame.");
      const digest = await sha256(wire.subarray(0, ctEnd));
      assertAlive(S);
      if (S.peerIdentities.get(senderPeer) !== senderId) throw Error("Peer left.");
      if (!noble().ml_dsa65.verify(wire.subarray(ctEnd), digest, senderId.dsaPub, {context: BCAST_CTX})) {
        throw Error("Bad broadcast signature.");
      }
    } else {
      throw Error("Bad broadcast auth mode.");
    }

    if (view.getUint32(24, false) !== keyGen) throw Error("IV keyGen mismatch.");
    const sk = S.peerSenderKeys.get(senderPeer);
    if (!sk || (keyGen > sk.gen && keyGen <= sk.gen + MAX_LOOKAHEAD_GEN)) throw Object.assign(Error("defer"), {defer: true});
    let aesKey;
    if (keyGen === sk.gen) {
      aesKey = sk.key;
    } else if (sk.prevKey && keyGen === sk.prevGen) {
      if (Date.now() - sk.prevAt <= REKEY_GRACE_MS && sk.prevUsed < REKEY_GRACE_FRAMES) {
        sk.prevUsed++;
        aesKey = sk.prevKey;
      } else {
        sk.prevKey = null;
        throw Error("Expired sender key generation.");
      }
    } else {
      throw Error("Unknown sender key generation.");
    }
    const pt = await subtle().decrypt({name: "AES-GCM", iv, additionalData: aad}, aesKey, wire.subarray(HEADER_LEN, ctEnd));
    assertAlive(S);
    return {p: senderPeer, l: lane, bytes: new Uint8Array(pt)};
  }

  async function openFrame(S, wire, meta) {
    assertAlive(S);
    if (typeof wire === "string") {
      if (V5_FRAME.test(wire)) {
        let authenticated = false;
        if (wire.length <= 256 * 1024) {
          try { await G.WaffleCollabTransport.open({room: S.room, hk: S.hk, senders: S.v5ProbeKeys}, wire); authenticated = true; }
          catch { /* silent: probe */ }
          assertAlive(S);
        }
        throw Object.assign(Error("protocol 5"), {protocol: 5, authenticated});
      }
      throw Error("bad frame");
    }
    if (!(wire instanceof Uint8Array)) throw Error("bad frame");
    if (wire.byteLength < MIN_FRAME_LEN || wire.byteLength > MAX_FRAME_LEN) throw Error("bad frame length");
    const ver = wire[0];
    if (ver !== PROTOCOL) {
      if (ver >= 1 && ver <= 127) throw Object.assign(Error("protocol " + ver), {protocol: ver, authenticated: false});
      throw Error("bad version");
    }
    if (wire[3] !== 0 || (wire[2] & 0xf0) !== 0) throw Error("bad header");
    const frameType = wire[1], lane = wire[2] & 0x03, authMode = (wire[2] >>> 2) & 0x03;
    if (meta?.lane != null && meta.lane !== lane) throw Error("lane mismatch");

    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const keyGen = view.getUint32(4, false);
    const senderPeer = peerFromBytes(wire.subarray(8, 24));
    if (meta?.expectedSender && senderPeer !== meta.expectedSender) throw Error("sender mismatch");
    const iv = wire.subarray(24, 36);
    const aad = concat(AAD_PREFIX, S.roomBytes, PIPE, wire.subarray(0, 24));

    if (frameType === FT_BROADCAST) {
      return openBroadcast(S, wire, view, {senderPeer, lane, authMode, keyGen, iv, aad});
    }
    if (authMode !== AUTH_AEAD || keyGen !== 0) throw Error("bad header flags");
    if (frameType === FT_CONTROL) {
      if (lane !== 0) throw Error("bad control lane");
      const key = await deriveCachedKey(S.ctrlKeys, S.hk, "waffle-collab/v6/ctrl/", senderPeer);
      assertAlive(S);
      const pt = await subtle().decrypt({name: "AES-GCM", iv, additionalData: aad}, key, wire.subarray(HEADER_LEN));
      assertAlive(S);
      return {p: senderPeer, l: lane, bytes: new Uint8Array(pt)};
    }
    if (frameType === FT_UNICAST) {
      const pw = S.pairwise.get(senderPeer);
      if (!pw) throw Object.assign(Error("defer"), {defer: true});
      if (view.getUint32(24, false) !== pw.rxDir) throw Error("bad unicast direction");
      const pt = await subtle().decrypt({name: "AES-GCM", iv, additionalData: aad}, pw.rxKey, wire.subarray(HEADER_LEN));
      assertAlive(S);
      return {p: senderPeer, l: lane, bytes: new Uint8Array(pt)};
    }
    throw Error("bad frame type");
  }

  // ---- WebRTC signaling ------------------------------------------------------------------------
  async function sealSig(S, obj, toCid) {
    assertAlive(S);
    const iv = rand(12), pt = utf8(JSON.stringify(obj));
    const aad = utf8("sig|6|" + S.room + "|" + S.me.peer + "|" + (toCid || ""));
    const key = await deriveCachedKey(S.sigKeys, S.hk, "waffle-collab/v6/sig/", S.me.peer);
    assertAlive(S);
    const ct = new Uint8Array(await subtle().encrypt({name: "AES-GCM", iv, additionalData: aad}, key, pt));
    assertAlive(S);
    const wire = "6s:" + S.me.peer + "." + b64(concat(iv, ct));
    if (wire.length >= MAX_SIG_LEN) throw Error("Signal exceeds 64 KiB limit.");
    return wire;
  }

  async function openSig(S, text, senderOrOpts, toCid) {
    assertAlive(S);
    if (typeof text !== "string" || text.length >= MAX_SIG_LEN) throw Error("bad signal");
    const m = SIG_FRAME.exec(text);
    if (!m) throw Error("bad signal prefix");
    const fromPeer = m[1];
    const expectedSender = typeof senderOrOpts === "string" ? senderOrOpts : (senderOrOpts?.expectedSender || null);
    const targetCid = toCid !== undefined ? toCid : (typeof senderOrOpts === "object" && senderOrOpts ? (senderOrOpts.toCid || "") : "");
    if (expectedSender && fromPeer !== expectedSender) throw Error("signal sender mismatch");
    const raw = unb64(text.slice(m[0].length));
    if (raw.byteLength < 28) throw Error("short signal");
    const aad = utf8("sig|6|" + S.room + "|" + fromPeer + "|" + (targetCid || ""));
    const key = await deriveCachedKey(S.sigKeys, S.hk, "waffle-collab/v6/sig/", fromPeer);
    assertAlive(S);
    const pt = await subtle().decrypt({name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: aad}, key, raw.subarray(12));
    assertAlive(S);
    const out = JSON.parse(dec.decode(pt));
    if (out && typeof out === "object" && "from" in out && out.from !== fromPeer) throw Error("signal sender mismatch");
    return out;
  }

  // ---- Compatibility wrappers & disposal -------------------------------------------------------
  function sealCompat(S, env, opts = {}) {
    const bytes = utf8(JSON.stringify(env));
    const isCtrl = opts.control ?? (opts.lane === 0 || env?.t === "id" || env?.t === "pq");
    const lane = Number.isInteger(opts.lane) ? opts.lane : (isCtrl ? 0 : (Number.isInteger(env?.l) ? env.l : 1));
    return sealFrame(S, bytes, {lane, to: opts.to ?? null, transient: opts.transient ?? (lane === 2), control: isCtrl, ctx: opts.ctx});
  }

  async function openCompat(S, wire, opts = {}) {
    const meta = opts && typeof opts === "object" && "meta" in opts
      ? {lane: opts.meta?.lane, expectedSender: opts.expectedSender ?? opts.meta?.expectedSender}
      : opts;
    const res = await openFrame(S, wire, meta);
    const env = JSON.parse(dec.decode(res.bytes));
    if (env && typeof env === "object" && "p" in env && env.p !== res.p) throw Error("sender mismatch");
    return env;
  }

  function disposeSuite(S) {
    if (S.disposed) return;
    S.disposed = true;
    zero(S.pskBytes);
    zero(S.kem.secretKey);
    zero(S.senderKeyBytes);
    for (const pw of S.pairwise.values()) zeroPairwise(pw);
    for (const hs of S.pendingHs.values()) zero(hs.ssI);
    S.releaseIdentity?.();
    S.releaseIdentity = null;
    S.pairwise.clear(); S.pendingHs.clear(); S.peerSenderKeys.clear(); S.peerIdentities.clear();
    S.seenHs.clear(); S.ctrlKeys.clear(); S.sigKeys.clear(); S.v5ProbeKeys.clear();
  }

  // ---- Suite factory ---------------------------------------------------------------------------
  async function createSuite({roomKey, salt, persist = false} = {}) {
    const k = await G.WaffleCollabTransport.keys(roomKey, salt);
    const pskBytes = new Uint8Array(await subtle().deriveBits(hkdf("waffle-collab/v6/psk"), k.hk, 256));
    let idHandle = null, kem = null, senderKeyBytes = null;
    try {
      idHandle = await acquireIdentity(k.room, !!persist);
      kem = noble().ml_kem768_p256.keygen();
      senderKeyBytes = rand(32);
      const senderAesKey = await importAesGcm(senderKeyBytes);
      const S = {
        room: k.room, roomBytes: utf8(k.room), auth: k.auth, hk: k.hk, pskBytes,
        me: idHandle.id, releaseIdentity: idHandle.release, persist: !!persist, kem,
        senderKeyBytes, senderKeyGen: 1, senderAesKey, senderTx: 0,
        ctrlKeys: new Map(), sigKeys: new Map(), v5ProbeKeys: new Map(), peerIdentities: new Map(),
        pendingHs: new Map(), pairwise: new Map(), peerSenderKeys: new Map(), seenHs: new Map(),
        ctx: null, disposed: false
      };
      const proof = (cid, epoch) => makeProof(S, cid, epoch);
      return {
        id: SUITE_ID,
        protocol: PROTOCOL,
        binary: true,
        priorityLanes: true,
        rawFraming: true,
        maxBody: 64 * 1024 * 1024,
        room: S.room,
        auth: S.auth,
        peer: S.me.peer,
        get seq() { return S.me.seq || 0; },
        set seq(v) { S.me.seq = v; },
        nextProofEpoch() { return (S.me.proofEpoch = (S.me.proofEpoch || 0) + 1); },
        attach(ctx) { S.ctx = ctx; },
        proof,
        signProof: proof,
        verifyProof(a, b, c) { return verifyPeerProof(S, a, b, c); },
        beginPairwise(who) { return beginPairwiseHs(S, who); },
        acceptPairwise(who, body) { return acceptPairwiseHs(S, who, body); },
        finishPairwise(who, body, ctx) { return finishPairwiseHs(S, who, body, ctx); },
        onControl(who, body, ctx) { return handleControl(S, who, body, ctx); },
        onPeerLeft(who, ctx) { return handlePeerLeft(S, who, ctx); },
        isReady(who) { return S.pairwise.has(who) && S.peerSenderKeys.has(who); },
        sealRaw(bytes, opts) { return sealFrame(S, bytes, opts); },
        openRaw(wire, meta) { return openFrame(S, wire, meta); },
        seal(env, opts) { return sealCompat(S, env, opts); },
        open(wire, opts) { return openCompat(S, wire, opts); },
        sealSignal(obj, toCid) { return sealSig(S, obj, toCid); },
        openSignal(text, senderOrOpts, toCid) { return openSig(S, text, senderOrOpts, toCid); },
        dispose() { disposeSuite(S); }
      };
    } catch (e) {
      zero(pskBytes); zero(kem?.secretKey); zero(senderKeyBytes);
      idHandle?.release();
      throw e;
    }
  }

  G.WaffleCollabTransport.registerSuite(SUITE_ID, createSuite);
  return Object.freeze({SUITE_ID, PROTOCOL, createSuite});
})();
