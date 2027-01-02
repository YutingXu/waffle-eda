"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleNoble && typeof require === "function") require("../../shared/encoding-crypto/vendor/noble.js");
if (!globalThis.WaffleCollabTransport && typeof require === "function") require("./collab-transport.js");

// WaffleCollabCryptoPQ: v6 post-quantum hybrid collaboration crypto suite
// (ML-KEM-768+P-256 mutual 1-RTT handshake, ML-DSA-65+ECDSA P-256 hybrid identity,
// Sender Keys with pairwise SHAKE256 MACs / ML-DSA-65 bootstrap, PCS rekey on peer leave).
globalThis.WaffleCollabCryptoPQ = (() => {
  const G = globalThis;
  const {PQ_SUITE: SUITE_ID, PQ_PROTOCOL: PROTOCOL, PEER_ID} = G.WaffleCollabTransport.constants;
  const DSA_PUB_LEN = 1952, DSA_SIG_LEN = 3309, ECDSA_PUB_LEN = 65, ECDSA_SIG_LEN = 64;
  const ML_KEM_PUB_LEN = 1184, KEM_PUB_LEN = 1249, KEM_CT_LEN = 1153, HS_ID_LEN = 16, WRAP_LEN = 64;
  const HEADER_LEN = 36, MIN_FRAME_LEN = HEADER_LEN + 16, MAX_FRAME_LEN = 1024 * 1024, MAX_SIG_LEN = 65536;
  const MAX_IDENTITIES = 32, MAX_KEY_CACHE = 1024, MAX_PEER_IDENTITIES = 128, MAX_PENDING_HS = MAX_PEER_IDENTITIES, MAX_SEEN_HS = 64;
  const REKEY_GRACE_MS = 10000, REKEY_GRACE_FRAMES = 16, MAX_LOOKAHEAD_GEN = 16;
  const FT_CONTROL = 1, FT_BROADCAST = 2, FT_UNICAST = 3, AUTH_AEAD = 0, AUTH_MAC = 1, AUTH_DSA = 2;
  const V5_FRAME = /^5:p[A-Za-z0-9_-]{22}\./, SIG_FRAME = /^6s:(p[A-Za-z0-9_-]{22})\./;
  const CTRL_LABEL = "waffle-collab/v6/ctrl/", SIG_LABEL = "waffle-collab/v6/sig/";
  const ECDSA_SIGN = {name: "ECDSA", hash: "SHA-256"}, ECDSA_CURVE = {name: "ECDSA", namedCurve: "P-256"};
  const AES_GCM_256 = {name: "AES-GCM", length: 256};
  const enc = new TextEncoder(), dec = new TextDecoder(), utf8 = s => enc.encode(s);
  const ID_CTX = utf8("waffle-collab-id-v6"), INIT_CTX = utf8("waffle-pq-init-v6"), BCAST_CTX = utf8("waffle-bcast-v6");
  const MAC_PREFIX = utf8("waffle-mac-v6|"), AAD_PREFIX = utf8("waffle-v6|"), PIPE = utf8("|");
  const {encode: b64, decode: unb64, encodeUrl: b64url, decodeUrl: unb64url} = G.WaffleBase64;
  const subtle = () => {
    const s = G.crypto?.subtle;
    if (!s) throw Error("This window has no Web Crypto (a secure context is needed for live sessions).");
    return s;
  };
  const rand = n => G.crypto.getRandomValues(new Uint8Array(n));
  const hkdf = s => ({name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(s)});
  const zero = buf => { if (buf instanceof Uint8Array) buf.fill(0); };
  const noble = () => G.WaffleNoble;
  const deferErr = () => Object.assign(Error("defer"), {defer: true});
  const assertAlive = S => { if (S.disposed) throw Error("PQ crypto suite disposed."); };
  const identities = new Map();

  // ---- Byte & collection helpers ---------------------------------------------------------------
  const readU32BE = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  function writeU32BE(b, o, n) {
    b[o] = (n >>> 24) & 0xff; b[o + 1] = (n >>> 16) & 0xff; b[o + 2] = (n >>> 8) & 0xff; b[o + 3] = n & 0xff;
  }
  const u32be = n => { const out = new Uint8Array(4); writeU32BE(out, 0, n); return out; };
  function writeCounterIv(buf, offset, prefix32, counter) {
    if (counter >= Number.MAX_SAFE_INTEGER) throw Error("Nonce counter exhausted.");
    writeU32BE(buf, offset, prefix32);
    writeU32BE(buf, offset + 4, Math.floor(counter / 0x100000000));
    writeU32BE(buf, offset + 8, counter);
  }
  function ctEqualAt(a, aOff, b, bOff, len) {
    let diff = 0;
    for (let i = 0; i < len; i++) diff |= a[aOff + i] ^ b[bOff + i];
    return diff === 0;
  }
  const ctEqual = (a, b) => a.byteLength === b.byteLength && ctEqualAt(a, 0, b, 0, a.byteLength);
  const fillAad = (buf, off, src) => { for (let i = 0; i < 24; i++) buf[off + i] = src[i]; return buf; };

  function concat(...parts) {
    const bufs = parts.map(p => typeof p === "string" ? utf8(p) : p);
    let total = 0, at = 0;
    for (const b of bufs) total += b.byteLength;
    const out = new Uint8Array(total);
    for (const b of bufs) { out.set(b, at); at += b.byteLength; }
    return out;
  }

  function lp(...fields) {
    const bufs = fields.map(f => typeof f === "string" ? utf8(f) : f);
    let total = 0, at = 0;
    for (const b of bufs) total += 4 + b.byteLength;
    const out = new Uint8Array(total);
    for (const b of bufs) { writeU32BE(out, at, b.byteLength); out.set(b, at + 4); at += 4 + b.byteLength; }
    return out;
  }

  function decodeExact(text, len, url = false) {
    if (typeof text !== "string" || text.length > Math.ceil(len / 3) * 4 + 4) {
      throw Error(url ? "Invalid base64url." : "Bad encoded field.");
    }
    const out = url ? unb64url(text, {canonical: true}) : unb64(text);
    if (out.byteLength !== len) throw Error("Bad encoded length.");
    return out;
  }

  function evictOne(col, max, canEvict, onEvict) {
    if (col.size < max) return true;
    const isMap = col instanceof Map;
    for (const k of col.keys()) {
      const v = isMap ? col.get(k) : k;
      if (canEvict && !canEvict(k, v)) continue;
      col.delete(k); onEvict?.(k, v); return true;
    }
    return false;
  }

  // ---- Cryptographic primitives & transcript builders ------------------------------------------
  async function sha256(...parts) {
    const data = parts.length === 1 && parts[0] instanceof Uint8Array ? parts[0] : concat(...parts);
    return new Uint8Array(await subtle().digest("SHA-256", data));
  }
  const importAesGcm = raw => subtle().importKey("raw", raw, AES_GCM_256, false, ["encrypt", "decrypt"]);
  const aesEncrypt = async (key, iv, pt, aad) => new Uint8Array(await subtle().encrypt({name: "AES-GCM", iv, additionalData: aad}, key, pt));
  const aesDecrypt = (key, iv, ct, aad) => subtle().decrypt({name: "AES-GCM", iv, additionalData: aad}, key, ct);
  const proofMsg = (room, cid, epoch, kemHash) => lp("waffle-collab-id-v6", room, cid, String(epoch), kemHash);
  const rekeyAad = (room, from, to, gen) => lp("waffle-pq-v6-rekey", room, from, to, String(gen));
  const sigAad = (room, from, toCid) => utf8("sig|6|" + room + "|" + from + "|" + (toCid || ""));
  const hsTranscript = (room, initPeer, respPeer, initIdHash, respIdHash, initKem, respKem, hsIdBytes, ctI, ctR) =>
    ctR
      ? lp("waffle-pq-v6-t2", room, initPeer, respPeer, initIdHash, respIdHash, initKem, respKem, hsIdBytes, ctI, ctR)
      : lp("waffle-pq-v6-t1", room, initPeer, respPeer, initIdHash, respIdHash, initKem, respKem, hsIdBytes, ctI);

  function shake256Zero(dkLen, ...parts) {
    const input = concat(...parts);
    try { return noble().shake256(input, {dkLen}); }
    finally { zero(input); }
  }

  function computeMacInto(base, macInput, digest, scratch, out, offset) {
    const dest = out.subarray(offset, offset + 16);
    if (typeof base?._cloneInto === "function") base._cloneInto(scratch).update(digest).digestInto(dest);
    else noble().shake256.create({dkLen: 16}).update(macInput).update(digest).digestInto(dest);
  }

  function makeMacState(key) {
    const input = concat(MAC_PREFIX, key);
    return {input, base: noble().shake256.create({dkLen: 16}).update(input)};
  }

  async function derivePairwiseKeys(pskBytes, ssI, ssR, tFull, isInit, peerBytes) {
    const block = shake256Zero(128, pskBytes, ssI, ssR, tFull);
    let txMac = null, rxMac = null;
    try {
      const kI2R = await importAesGcm(block.subarray(0, 32)), kR2I = await importAesGcm(block.subarray(32, 64));
      txMac = makeMacState(isInit ? block.subarray(64, 96) : block.subarray(96, 128));
      rxMac = makeMacState(isInit ? block.subarray(96, 128) : block.subarray(64, 96));
      const pw = {
        txKey: isInit ? kI2R : kR2I, rxKey: isInit ? kR2I : kI2R,
        txMacInput: txMac.input, txMacBase: txMac.base, rxMacInput: rxMac.input, rxMacBase: rxMac.base,
        txDir: isInit ? 1 : 2, rxDir: isInit ? 2 : 1, txCounter: 0, peerTag: peerBytes.slice(0, 4)
      };
      txMac = rxMac = null;
      return pw;
    } finally {
      zero(block);
      if (txMac) { zero(txMac.input); txMac.base.destroy?.(); }
      if (rxMac) { zero(rxMac.input); rxMac.base.destroy?.(); }
    }
  }

  async function signHybrid(me, msg, context) {
    const dsa = noble().ml_dsa65.sign(msg, me.dsaSec, {context});
    const ecdsa = new Uint8Array(await subtle().sign(ECDSA_SIGN, me.ecdsaKey.privateKey, msg));
    return {dsa: b64(dsa), ecdsa: b64(ecdsa)};
  }

  async function verifyHybrid(dsaPub, ecdsaKeyOrPub, sigDsa, sigEcdsa, msg, context) {
    if (!noble().ml_dsa65.verify(sigDsa, msg, dsaPub, {context})) return null;
    const key = ecdsaKeyOrPub instanceof Uint8Array
      ? await subtle().importKey("raw", ecdsaKeyOrPub, ECDSA_CURVE, false, ["verify"]) : ecdsaKeyOrPub;
    return (await subtle().verify(ECDSA_SIGN, key, sigEcdsa, msg)) ? key : null;
  }

  const derivePeerBytes = async (dsaPub, ecdsaPub) => (await sha256("waffle-peer-v6|", dsaPub, ecdsaPub)).subarray(0, 16);
  const peerFromBytes = bytes => "p" + b64url(bytes);

  // ---- Identity lifecycle & peer index ---------------------------------------------------------
  async function createIdentity() {
    const dsa = noble().ml_dsa65.keygen(), ecdsaKey = await subtle().generateKey(ECDSA_CURVE, false, ["sign", "verify"]);
    const ecdsaPub = new Uint8Array(await subtle().exportKey("raw", ecdsaKey.publicKey));
    const peerBytes = await derivePeerBytes(dsa.publicKey, ecdsaPub), idHash = await sha256(dsa.publicKey, ecdsaPub);
    return {dsaPub: dsa.publicKey, dsaSec: dsa.secretKey, ecdsaKey, ecdsaPub, idHash, peerBytes, peer: peerFromBytes(peerBytes), seq: 0, proofEpoch: 0};
  }

  function acquireIdentity(room, persist) {
    if (!persist) return createIdentity().then(id => { let done = false; return {id, release: () => { if (!done) { done = true; zero(id.dsaSec); } }}; });
    let entry = identities.get(room);
    if (!entry) {
      const onEvict = (_k, v) => {
        v.evicted = true;
        if (v.refs === 0) v.promise.then(id => { if (v.refs === 0) zero(id?.dsaSec); }, () => { /* silent: best-effort-cleanup */ });
      };
      if (!evictOne(identities, MAX_IDENTITIES, (_k, v) => v.refs === 0, onEvict)) evictOne(identities, MAX_IDENTITIES, null, onEvict);
      entry = {refs: 0, evicted: false, promise: null};
      entry.promise = createIdentity().catch(err => { if (identities.get(room) === entry) identities.delete(room); throw err; });
      identities.set(room, entry);
    }
    entry.refs++;
    return entry.promise.then(
      id => {
        let done = false;
        return {id, release: () => { if (done) return; done = true; entry.refs = Math.max(0, entry.refs - 1); if (entry.evicted && entry.refs === 0) zero(id.dsaSec); }};
      },
      err => { entry.refs = Math.max(0, entry.refs - 1); throw err; }
    );
  }

  function deriveCachedKey(cache, hk, label, senderPeer) {
    let key = cache.get(senderPeer);
    if (!key) {
      evictOne(cache, MAX_KEY_CACHE);
      const p = subtle().deriveKey(hkdf(label + senderPeer), hk, AES_GCM_256, false, ["encrypt", "decrypt"]);
      cache.set(senderPeer, p);
      p.then(
        k => { if (cache.get(senderPeer) === p) cache.set(senderPeer, k); },
        () => { if (cache.get(senderPeer) === p) cache.delete(senderPeer); /* silent: optional-cache */ }
      );
      key = p;
    }
    return key;
  }

  function setPeerIdentity(S, peer, rec) {
    S.peerIdentities.set(peer, rec);
    const tag = readU32BE(rec.peerBytes, 0), cur = S.peerByTag32.get(tag);
    if (!cur || (!Array.isArray(cur) && cur.peer === peer)) S.peerByTag32.set(tag, rec);
    else if (Array.isArray(cur)) { const i = cur.findIndex(e => e.peer === peer); if (i >= 0) cur[i] = rec; else cur.push(rec); }
    else S.peerByTag32.set(tag, [cur, rec]);
  }

  function removePeerTag(S, peer, peerBytes) {
    const tag = readU32BE(peerBytes, 0), cur = S.peerByTag32.get(tag);
    if (Array.isArray(cur)) {
      const i = cur.findIndex(e => e.peer === peer);
      if (i >= 0) cur.splice(i, 1);
      if (cur.length === 1) S.peerByTag32.set(tag, cur[0]); else if (!cur.length) S.peerByTag32.delete(tag);
    } else if (cur && cur.peer === peer) S.peerByTag32.delete(tag);
  }

  function deletePeerIdentity(S, peer) {
    const rec = S.peerIdentities.get(peer);
    if (rec) { S.peerIdentities.delete(peer); removePeerTag(S, peer, rec.peerBytes); }
  }

  function resolveSenderPeer(S, wire, expectedSender) {
    if (expectedSender) {
      const exp = S.peerIdentities.get(expectedSender);
      if (exp ? !ctEqualAt(wire, 8, exp.peerBytes, 0, 16) : peerFromBytes(wire.subarray(8, 24)) !== expectedSender) {
        throw Error("sender mismatch");
      }
      return expectedSender;
    }
    const hit = S.peerByTag32.get(readU32BE(wire, 8));
    if (hit) {
      if (!Array.isArray(hit)) { if (ctEqualAt(wire, 8, hit.peerBytes, 0, 16)) return hit.peer; }
      else for (const e of hit) if (ctEqualAt(wire, 8, e.peerBytes, 0, 16)) return e.peer;
    }
    return peerFromBytes(wire.subarray(8, 24));
  }

  async function wrapSenderKey(aesKey, gen, skBytes, aad, ivDir = null) {
    const iv = ivDir == null ? rand(12) : concat(u32be((ivDir | 0x80000000) >>> 0), rand(8));
    const pt = concat(u32be(gen), skBytes);
    try { return concat(iv, await aesEncrypt(aesKey, iv, pt, aad)); }
    finally { zero(pt); }
  }

  async function unwrapSenderKey(aesKey, wrapped, aad, ivDir = null) {
    if (wrapped.byteLength !== WRAP_LEN) throw Error("Invalid wrapped sender key.");
    if (ivDir != null && readU32BE(wrapped, 0) !== ((ivDir | 0x80000000) >>> 0)) throw Error("Invalid wrapped sender key IV.");
    const pt = new Uint8Array(await aesDecrypt(aesKey, wrapped.subarray(0, 12), wrapped.subarray(12), aad));
    try {
      const gen = readU32BE(pt, 0);
      if (gen < 1) throw Error("Invalid sender key generation.");
      return {gen, key: await importAesGcm(pt.subarray(4, 36))};
    } finally { zero(pt); }
  }

  function installSenderKey(S, who, gen, key) {
    const prev = S.peerSenderKeys.get(who), keep = prev && prev.gen !== gen;
    S.peerSenderKeys.set(who, {gen, key, prevGen: keep ? prev.gen : 0, prevKey: keep ? prev.key : null, prevAt: keep ? Date.now() : 0, prevUsed: 0});
  }

  function zeroPairwise(pw) {
    if (!pw) return;
    zero(pw.txMacInput); zero(pw.rxMacInput); pw.txMacBase?.destroy?.(); pw.rxMacBase?.destroy?.();
  }
  const setPairwise = (S, who, next) => { zeroPairwise(S.pairwise.get(who)); S.pairwise.set(who, next); };
  function recordSeenHs(S, who, hsId) {
    let set = S.seenHs.get(who);
    if (!set) { set = new Set(); S.seenHs.set(who, set); }
    evictOne(set, MAX_SEEN_HS); set.add(hsId);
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
    const sig = await signHybrid(S.me, proofMsg(S.room, cid, ep, kemHash), ID_CTX);
    assertAlive(S);
    return {pub: {dsa: b64(S.me.dsaPub), ecdsa: b64(S.me.ecdsaPub), kem: b64(S.kem.publicKey)}, sig, epoch: ep};
  }

  async function verifyPeerProof(S, a, b, c) {
    assertAlive(S);
    const hasWho = c !== undefined, expectedWho = hasWho ? a : null, cid = hasWho ? b : a, p = hasWho ? c : b;
    const fail = hasWho ? {ok: false} : null;
    if (typeof cid !== "string" || !cid || cid.length > 128) return fail;
    if (!p || typeof p !== "object" || !p.pub || !p.sig || !Number.isSafeInteger(p.epoch) || p.epoch < 1) return fail;
    let dsaPub, ecdsaPub, kemPub, sigDsa, sigEcdsa;
    try {
      dsaPub = decodeExact(p.pub.dsa, DSA_PUB_LEN); ecdsaPub = decodeExact(p.pub.ecdsa, ECDSA_PUB_LEN);
      kemPub = decodeExact(p.pub.kem, KEM_PUB_LEN);
      sigDsa = decodeExact(p.sig.dsa, DSA_SIG_LEN); sigEcdsa = decodeExact(p.sig.ecdsa, ECDSA_SIG_LEN);
    } catch { /* silent: probe */ return fail; }
    if (ecdsaPub[0] !== 0x04 || kemPub[ML_KEM_PUB_LEN] !== 0x04) return fail;
    const peerBytes = await derivePeerBytes(dsaPub, ecdsaPub);
    assertAlive(S);
    const derivedPeer = peerFromBytes(peerBytes);
    if (expectedWho !== null && derivedPeer !== expectedWho) return fail;
    const stale = prev => prev && (p.epoch < prev.epoch || (p.epoch === prev.epoch && !ctEqual(prev.kemPub, kemPub)));
    if (stale(S.peerIdentities.get(derivedPeer))) return fail;
    try { await subtle().importKey("raw", kemPub.subarray(ML_KEM_PUB_LEN), {name: "ECDH", namedCurve: "P-256"}, false, []); }
    catch { /* silent: probe */ return fail; }
    assertAlive(S);
    const kemHash = await sha256(kemPub);
    assertAlive(S);
    let ecdsaKey;
    try { ecdsaKey = await verifyHybrid(dsaPub, ecdsaPub, sigDsa, sigEcdsa, proofMsg(S.room, cid, p.epoch, kemHash), ID_CTX); }
    catch { /* silent: probe */ return fail; }
    assertAlive(S);
    if (!ecdsaKey) return fail;
    const idHash = await sha256(dsaPub, ecdsaPub);
    assertAlive(S);
    const prev = S.peerIdentities.get(derivedPeer);
    if (stale(prev)) return fail;
    const result = {ok: true, peer: derivedPeer, epoch: p.epoch, pubKey: p.pub.dsa + "." + p.pub.ecdsa};
    if (prev && p.epoch === prev.epoch) return ctEqual(prev.idHash, idHash) ? result : fail;
    if (!prev && !evictOne(S.peerIdentities, MAX_PEER_IDENTITIES, k => !S.pairwise.has(k) && !S.pendingHs.has(k),
      (k, rec) => { removePeerTag(S, k, rec.peerBytes); S.seenHs.delete(k); S.peerSenderKeys.delete(k); })) return fail;
    setPeerIdentity(S, derivedPeer, {peer: derivedPeer, dsaPub, ecdsaPub, ecdsaKey, kemPub, idHash, peerBytes, epoch: p.epoch});
    return result;
  }

  // ---- 1-RTT mutual contributory PQ handshake --------------------------------------------------
  async function sendRekeyTo(S, who, pw, gen, snap, ctx) {
    const wrapped = await wrapSenderKey(pw.txKey, gen, snap, rekeyAad(S.room, S.me.peer, who, gen), pw.txDir);
    if (S.disposed || S.senderKeyGen !== gen || S.pairwise.get(who) !== pw) return false;
    await ctx?.sendControl?.({step: "rekey", to: who, gen, sk: b64(wrapped)}, who);
    return !S.disposed && S.senderKeyGen === gen;
  }

  async function syncSenderKeyTo(S, who, pw, ctx) {
    while (!S.disposed && S.pairwise.get(who) === pw) {
      const gen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
      let done;
      try { done = await sendRekeyTo(S, who, pw, gen, snap, ctx); }
      finally { zero(snap); }
      if (done) return;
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
      const t1 = hsTranscript(S.room, S.me.peer, who, S.me.idHash, resp.idHash, S.kem.publicKey, resp.kemPub, hsIdBytes, ctI);
      kInitRaw = shake256Zero(32, S.pskBytes, ssI, t1);
      const kInit = await importAesGcm(kInitRaw);
      assertAlive(S);
      const wrapI = await wrapSenderKey(kInit, sentSkGen, snap, t1);
      assertAlive(S);
      const sig = await signHybrid(S.me, lp("waffle-pq-v6-init", t1, wrapI), INIT_CTX);
      assertAlive(S);
      if (S.peerIdentities.get(who) !== resp) throw Error("Peer left during handshake.");
      const old = S.pendingHs.get(who);
      if (old) zero(old.ssI); else evictOne(S.pendingHs, MAX_PENDING_HS, null, (_k, v) => zero(v.ssI));
      S.pendingHs.set(who, {hsId, hsIdBytes, ctI, ssI, sentSkGen, respIdHash: resp.idHash, respKemPub: resp.kemPub});
      keepSsI = true;
      return {step: "init", to: who, hs: hsId, ct: b64(ctI), sk: b64(wrapI), sig};
    } finally { zero(kInitRaw); zero(snap); if (!keepSsI) zero(ssI); }
  }

  async function acceptPairwiseHs(S, who, body) {
    assertAlive(S);
    if (typeof who !== "string" || !PEER_ID.test(who) || !(who < S.me.peer)) throw Error("Invalid pairwise initiator.");
    if (!body || body.step !== "init" || body.to !== S.me.peer) throw Error("Invalid pairwise init message.");
    const init = S.peerIdentities.get(who);
    if (!init) throw Error("Peer identity not verified: " + who);
    if (!body.sig || typeof body.sig !== "object") throw Error("Bad pairwise init.");
    const hsIdBytes = decodeExact(body.hs, HS_ID_LEN, true);
    const ctI = decodeExact(body.ct, KEM_CT_LEN), wrapI = decodeExact(body.sk, WRAP_LEN);
    const sigDsa = decodeExact(body.sig.dsa, DSA_SIG_LEN), sigEcdsa = decodeExact(body.sig.ecdsa, ECDSA_SIG_LEN);
    if (S.seenHs.get(who)?.has(body.hs)) throw Error("Replayed pairwise handshake.");
    const t1 = hsTranscript(S.room, who, S.me.peer, init.idHash, S.me.idHash, init.kemPub, S.kem.publicKey, hsIdBytes, ctI);
    if (!await verifyHybrid(init.dsaPub, init.ecdsaKey, sigDsa, sigEcdsa, lp("waffle-pq-v6-init", t1, wrapI), INIT_CTX)) throw Error("Invalid pairwise init signature.");
    assertAlive(S);
    if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
    if (S.seenHs.get(who)?.has(body.hs)) throw Error("Replayed pairwise handshake.");
    recordSeenHs(S, who, body.hs);
    const {ml_kem768_p256} = noble(), ssI = ml_kem768_p256.decapsulate(ctI, S.kem.secretKey);
    let ssR = null, kInitRaw = null, pw = null;
    try {
      kInitRaw = shake256Zero(32, S.pskBytes, ssI, t1);
      const kInit = await importAesGcm(kInitRaw); assertAlive(S);
      const initSk = await unwrapSenderKey(kInit, wrapI, t1); assertAlive(S);
      if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
      const {cipherText: ctR, sharedSecret} = ml_kem768_p256.encapsulate(init.kemPub); ssR = sharedSecret;
      const tFull = hsTranscript(S.room, who, S.me.peer, init.idHash, S.me.idHash, init.kemPub, S.kem.publicKey, hsIdBytes, ctI, ctR);
      pw = await derivePairwiseKeys(S.pskBytes, ssI, ssR, tFull, false, init.peerBytes); assertAlive(S);
      if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
      let wrapR;
      for (;;) {
        const wrapGen = S.senderKeyGen, snap = S.senderKeyBytes.slice();
        try { wrapR = await wrapSenderKey(pw.txKey, wrapGen, snap, tFull, pw.txDir); } finally { zero(snap); }
        assertAlive(S);
        if (S.peerIdentities.get(who) !== init) throw Error("Peer left during handshake.");
        if (S.senderKeyGen === wrapGen) break;
      }
      setPairwise(S, who, pw); pw = null;
      installSenderKey(S, who, initSk.gen, initSk.key);
      return {step: "resp", to: who, hs: body.hs, ct: b64(ctR), sk: b64(wrapR)};
    } finally { zero(ssI); zero(ssR); zero(kInitRaw); zeroPairwise(pw); }
  }

  async function finishPairwiseHs(S, who, body, ctx) {
    assertAlive(S);
    if (typeof who !== "string" || !PEER_ID.test(who) || !(S.me.peer < who)) throw Error("Invalid pairwise responder.");
    if (!body || body.step !== "resp" || body.to !== S.me.peer) throw Error("Invalid pairwise resp message.");
    const pend = S.pendingHs.get(who), respId = S.peerIdentities.get(who);
    if (!pend || pend.hsId !== body.hs) throw Error("Unknown pairwise handshake.");
    if (!respId) throw Error("Peer left during handshake.");
    const ctR = decodeExact(body.ct, KEM_CT_LEN), wrapR = decodeExact(body.sk, WRAP_LEN);
    const ssR = noble().ml_kem768_p256.decapsulate(ctR, S.kem.secretKey);
    let pw = null;
    try {
      const tFull = hsTranscript(S.room, S.me.peer, who, S.me.idHash, pend.respIdHash, S.kem.publicKey, pend.respKemPub, pend.hsIdBytes, pend.ctI, ctR);
      pw = await derivePairwiseKeys(S.pskBytes, pend.ssI, ssR, tFull, true, respId.peerBytes);
      assertAlive(S);
      const respSk = await unwrapSenderKey(pw.rxKey, wrapR, tFull, pw.rxDir);
      assertAlive(S);
      if (S.pendingHs.get(who) !== pend || !S.peerIdentities.has(who)) throw Error("Peer left during handshake.");
      const installed = pw;
      setPairwise(S, who, installed); pw = null;
      installSenderKey(S, who, respSk.gen, respSk.key);
      S.pendingHs.delete(who); zero(pend.ssI);
      if (S.senderKeyGen !== pend.sentSkGen) await syncSenderKeyTo(S, who, installed, ctx || S.ctx);
      return true;
    } finally { zero(ssR); zeroPairwise(pw); }
  }

  // ---- Control & PCS rotation on peer departure ------------------------------------------------
  async function handleRekey(S, who, body) {
    assertAlive(S);
    if (!body || body.to !== S.me.peer || !Number.isSafeInteger(body.gen) || body.gen < 1) throw Error("Invalid rekey message.");
    const pw = S.pairwise.get(who);
    if (!pw) throw Error("Rekey from peer without pairwise session.");
    const cur = S.peerSenderKeys.get(who);
    if (cur && body.gen <= cur.gen) throw Error("Stale sender key generation.");
    const sk = await unwrapSenderKey(pw.rxKey, decodeExact(body.sk, WRAP_LEN), rekeyAad(S.room, who, S.me.peer, body.gen), pw.rxDir);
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
    const c = ctx || S.ctx, hadSession = S.pairwise.has(who) || S.pendingHs.has(who);
    zeroPairwise(S.pairwise.get(who)); S.pairwise.delete(who);
    zero(S.pendingHs.get(who)?.ssI); S.pendingHs.delete(who);
    S.peerSenderKeys.delete(who); deletePeerIdentity(S, who); S.seenHs.delete(who);
    if (!hadSession) return;
    // Synchronously rotate own Sender Key so concurrent sends use the new key immediately.
    const oldBytes = S.senderKeyBytes, gen = ++S.senderKeyGen;
    S.senderKeyBytes = rand(32); S.senderTx = 0;
    const skPromise = importAesGcm(S.senderKeyBytes);
    S.senderAesKey = skPromise;
    skPromise.then(k => { if (S.senderKeyGen === gen && !S.disposed) S.senderAesKey = k; }, () => { /* silent: optional-cache */ });
    const snap = S.senderKeyBytes.slice();
    zero(oldBytes);
    try {
      for (const p of [...S.pairwise.keys()]) {
        if (S.disposed || S.senderKeyGen !== gen) break;
        const pw = p !== who ? S.pairwise.get(p) : null;
        if (pw) await sendRekeyTo(S, p, pw, gen, snap, c);
      }
    } finally { zero(snap); }
  }

  // ---- Sealed 4-byte-aligned framing -----------------------------------------------------------
  async function appendBroadcastAuth(S, hdr, ct, authMode, useMacs) {
    const bodyLen = HEADER_LEN + ct.byteLength;
    const cap = authMode === AUTH_MAC ? (useMacs ? Math.min(S.pairwise.size, 255) : 0) : 0;
    const out = new Uint8Array(bodyLen + (authMode === AUTH_MAC ? cap * 20 + 1 : DSA_SIG_LEN));
    out.set(hdr, 0); out.set(ct, HEADER_LEN);
    if (authMode === AUTH_MAC && cap === 0) { out[bodyLen] = 0; return out; }
    const digest = await sha256(out.subarray(0, bodyLen));
    assertAlive(S);
    if (authMode === AUTH_DSA) { out.set(noble().ml_dsa65.sign(digest, S.me.dsaSec, {context: BCAST_CTX}), bodyLen); return out; }
    let at = bodyLen, written = 0;
    for (const pw of S.pairwise.values()) {
      if (written >= cap) break;
      out.set(pw.peerTag, at);
      computeMacInto(pw.txMacBase, pw.txMacInput, digest, S.macScratch, out, at + 4);
      at += 20; written++;
    }
    out[at] = written;
    return written === cap ? out : out.subarray(0, at + 1);
  }

  async function sealFrame(S, bytes, opts = {}) {
    assertAlive(S);
    const pt = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let lane = Number.isInteger(opts.lane) && opts.lane >= 0 && opts.lane <= 3 ? opts.lane : 1;
    const transient = !!opts.transient, ctx = opts.ctx || S.ctx;
    let frameType, authMode = AUTH_AEAD, keyGen = 0, keyPromise, useMacs = false;
    const hdr = new Uint8Array(HEADER_LEN);

    if (opts.control === true || lane === 0) {
      frameType = FT_CONTROL; lane = 0;
      keyPromise = deriveCachedKey(S.ctrlKeys, S.hk, CTRL_LABEL, S.me.peer);
      hdr.set(rand(12), 24);
    } else if (opts.to != null) {
      if (typeof opts.to !== "string" || !PEER_ID.test(opts.to) || !S.pairwise.has(opts.to)) {
        throw Error("Pairwise session not ready for unicast target.");
      }
      const pw = S.pairwise.get(opts.to);
      frameType = FT_UNICAST; keyPromise = pw.txKey;
      writeCounterIv(hdr, 24, pw.txDir, ++pw.txCounter);
    } else {
      frameType = FT_BROADCAST; keyGen = S.senderKeyGen; keyPromise = S.senderAesKey;
      writeCounterIv(hdr, 24, keyGen, ++S.senderTx);
      const nReady = S.pairwise.size;
      useMacs = nReady > 0 && nReady <= 255 &&
        (transient || (ctx?.peers?.() || []).every(p => p === S.me.peer || S.pairwise.has(p)));
      authMode = useMacs || transient ? AUTH_MAC : AUTH_DSA;
    }

    hdr[0] = PROTOCOL; hdr[1] = frameType; hdr[2] = (lane & 0x03) | ((authMode & 0x03) << 2); hdr[3] = 0;
    writeU32BE(hdr, 4, keyGen); hdr.set(S.me.peerBytes, 8);
    const key = typeof keyPromise.then === "function" ? await keyPromise : keyPromise;
    assertAlive(S);
    const ct = await aesEncrypt(key, hdr.subarray(24, 36), pt, fillAad(S.aadBuf, S.aadOff, hdr));
    assertAlive(S);
    if (frameType === FT_BROADCAST) return appendBroadcastAuth(S, hdr, ct, authMode, useMacs);
    const out = new Uint8Array(HEADER_LEN + ct.byteLength);
    out.set(hdr, 0); out.set(ct, HEADER_LEN);
    return out;
  }

  async function openBroadcast(S, wire, senderPeer, lane, authMode, keyGen) {
    const senderId = S.peerIdentities.get(senderPeer), pw = S.pairwise.get(senderPeer);
    if (!senderId || (authMode === AUTH_MAC && !pw)) throw deferErr();
    if (keyGen < 1) throw Error("Bad sender key generation.");

    let ctEnd;
    if (authMode === AUTH_MAC) {
      const count = wire[wire.byteLength - 1];
      ctEnd = wire.byteLength - (1 + count * 20);
      if (ctEnd < MIN_FRAME_LEN) throw Error("Short broadcast frame.");
      if (count === 0) throw Error("Unauthenticated broadcast frame.");
      const digest = await sha256(wire.subarray(0, ctEnd));
      assertAlive(S);
      if (S.pairwise.get(senderPeer) !== pw) throw Error("Peer left.");
      computeMacInto(pw.rxMacBase, pw.rxMacInput, digest, S.macScratch, S.rxExpected, 0);
      const myTag = S.me.peerBytes;
      let matched = false;
      try {
        for (let i = 0, at = ctEnd; i < count; i++, at += 20) {
          if (wire[at] === myTag[0] && wire[at + 1] === myTag[1] && wire[at + 2] === myTag[2] && wire[at + 3] === myTag[3] &&
              ctEqualAt(wire, at + 4, S.rxExpected, 0, 16)) { matched = true; break; }
        }
      } finally { zero(S.rxExpected); }
      if (!matched) throw Error("Bad broadcast MAC.");
    } else if (authMode === AUTH_DSA) {
      ctEnd = wire.byteLength - DSA_SIG_LEN;
      if (ctEnd < MIN_FRAME_LEN) throw Error("Short signed broadcast frame.");
      const digest = await sha256(wire.subarray(0, ctEnd));
      assertAlive(S);
      if (S.peerIdentities.get(senderPeer) !== senderId) throw Error("Peer left.");
      if (!noble().ml_dsa65.verify(wire.subarray(ctEnd), digest, senderId.dsaPub, {context: BCAST_CTX})) {
        throw Error("Bad broadcast signature.");
      }
    } else throw Error("Bad broadcast auth mode.");

    if (readU32BE(wire, 24) !== keyGen) throw Error("IV keyGen mismatch.");
    const sk = S.peerSenderKeys.get(senderPeer);
    if (!sk || (keyGen > sk.gen && keyGen <= sk.gen + MAX_LOOKAHEAD_GEN)) throw deferErr();
    let aesKey;
    if (keyGen === sk.gen) aesKey = sk.key;
    else if (sk.prevKey && keyGen === sk.prevGen) {
      if (Date.now() - sk.prevAt <= REKEY_GRACE_MS && sk.prevUsed < REKEY_GRACE_FRAMES) { sk.prevUsed++; aesKey = sk.prevKey; }
      else { sk.prevKey = null; throw Error("Expired sender key generation."); }
    } else throw Error("Unknown sender key generation.");
    const pt = await aesDecrypt(aesKey, wire.subarray(24, 36), wire.subarray(HEADER_LEN, ctEnd), fillAad(S.rxAadBuf, S.aadOff, wire));
    assertAlive(S);
    return {p: senderPeer, l: lane, bytes: new Uint8Array(pt)};
  }

  async function openFrame(S, wire, meta) {
    assertAlive(S);
    if (typeof wire === "string") {
      if (!V5_FRAME.test(wire)) throw Error("bad frame");
      let authenticated = false;
      if (wire.length <= 256 * 1024) {
        try { await G.WaffleCollabTransport.open({room: S.room, hk: S.hk, senders: new Map()}, wire); authenticated = true; }
        catch { /* silent: probe */ }
        assertAlive(S);
      }
      throw Object.assign(Error("protocol 5"), {protocol: 5, authenticated});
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
    const keyGen = readU32BE(wire, 4), senderPeer = resolveSenderPeer(S, wire, meta?.expectedSender || null);

    if (frameType === FT_BROADCAST) return openBroadcast(S, wire, senderPeer, lane, authMode, keyGen);
    if (authMode !== AUTH_AEAD || keyGen !== 0) throw Error("bad header flags");
    let key;
    if (frameType === FT_CONTROL) {
      if (lane !== 0) throw Error("bad control lane");
      key = deriveCachedKey(S.ctrlKeys, S.hk, CTRL_LABEL, senderPeer);
      if (typeof key.then === "function") { key = await key; assertAlive(S); }
    } else if (frameType === FT_UNICAST) {
      const pw = S.pairwise.get(senderPeer);
      if (!pw) throw deferErr();
      if (readU32BE(wire, 24) !== pw.rxDir) throw Error("bad unicast direction");
      key = pw.rxKey;
    } else throw Error("bad frame type");
    const pt = await aesDecrypt(key, wire.subarray(24, 36), wire.subarray(HEADER_LEN), fillAad(S.rxAadBuf, S.aadOff, wire));
    assertAlive(S);
    return {p: senderPeer, l: lane, bytes: new Uint8Array(pt)};
  }

  // ---- WebRTC signaling ------------------------------------------------------------------------
  async function sealSig(S, obj, toCid) {
    assertAlive(S);
    const iv = rand(12), pt = utf8(JSON.stringify(obj));
    let key = deriveCachedKey(S.sigKeys, S.hk, SIG_LABEL, S.me.peer);
    if (typeof key.then === "function") { key = await key; assertAlive(S); }
    const ct = await aesEncrypt(key, iv, pt, sigAad(S.room, S.me.peer, toCid));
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
    let key = deriveCachedKey(S.sigKeys, S.hk, SIG_LABEL, fromPeer);
    if (typeof key.then === "function") { key = await key; assertAlive(S); }
    const pt = await aesDecrypt(key, raw.subarray(0, 12), raw.subarray(12), sigAad(S.room, fromPeer, targetCid));
    assertAlive(S);
    const out = JSON.parse(dec.decode(pt));
    if (out && typeof out === "object" && "from" in out && out.from !== fromPeer) throw Error("signal sender mismatch");
    return out;
  }

  // ---- Compatibility wrappers & disposal -------------------------------------------------------
  function sealCompat(S, env, opts = {}) {
    const isCtrl = opts.control ?? (opts.lane === 0 || env?.t === "id" || env?.t === "pq");
    const lane = Number.isInteger(opts.lane) ? opts.lane : (isCtrl ? 0 : (Number.isInteger(env?.l) ? env.l : 1));
    return sealFrame(S, utf8(JSON.stringify(env)), {lane, to: opts.to ?? null, transient: opts.transient ?? (lane === 2), control: isCtrl, ctx: opts.ctx});
  }

  async function openCompat(S, wire, opts = {}) {
    const meta = opts && typeof opts === "object" && "meta" in opts
      ? {lane: opts.meta?.lane, expectedSender: opts.expectedSender ?? opts.meta?.expectedSender} : opts;
    const res = await openFrame(S, wire, meta);
    const env = JSON.parse(dec.decode(res.bytes));
    if (env && typeof env === "object" && "p" in env && env.p !== res.p) throw Error("sender mismatch");
    return env;
  }

  function disposeSuite(S) {
    if (S.disposed) return;
    S.disposed = true;
    zero(S.pskBytes); zero(S.kem.secretKey); zero(S.senderKeyBytes);
    zero(S.rxExpected); zero(S.aadBuf); zero(S.rxAadBuf);
    S.macScratch?.destroy?.();
    for (const pw of S.pairwise.values()) zeroPairwise(pw);
    for (const hs of S.pendingHs.values()) zero(hs.ssI);
    S.releaseIdentity?.(); S.releaseIdentity = null;
    S.pairwise.clear(); S.pendingHs.clear(); S.peerSenderKeys.clear(); S.peerIdentities.clear();
    S.peerByTag32.clear(); S.seenHs.clear(); S.ctrlKeys.clear(); S.sigKeys.clear();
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
      const aadPrefix = concat(AAD_PREFIX, utf8(k.room), PIPE);
      const aadBuf = new Uint8Array(aadPrefix.byteLength + 24);
      aadBuf.set(aadPrefix, 0);
      const S = {
        room: k.room, auth: k.auth, hk: k.hk, pskBytes,
        aadOff: aadPrefix.byteLength, aadBuf, rxAadBuf: aadBuf.slice(),
        macScratch: noble().shake256.create({dkLen: 16}), rxExpected: new Uint8Array(16),
        me: idHandle.id, releaseIdentity: idHandle.release, kem,
        senderKeyBytes, senderKeyGen: 1, senderAesKey, senderTx: 0,
        ctrlKeys: new Map(), sigKeys: new Map(), peerIdentities: new Map(), peerByTag32: new Map(),
        pendingHs: new Map(), pairwise: new Map(), peerSenderKeys: new Map(), seenHs: new Map(),
        ctx: null, disposed: false
      };
      const proof = (cid, epoch) => makeProof(S, cid, epoch);
      return {
        id: SUITE_ID, protocol: PROTOCOL, binary: true, priorityLanes: true, rawFraming: true, maxBody: 64 * 1024 * 1024,
        room: S.room, auth: S.auth, peer: S.me.peer,
        get seq() { return S.me.seq || 0; }, set seq(v) { S.me.seq = v; },
        nextProofEpoch: () => (S.me.proofEpoch = (S.me.proofEpoch || 0) + 1),
        attach: ctx => { S.ctx = ctx; },
        proof, signProof: proof, verifyProof: (a, b, c) => verifyPeerProof(S, a, b, c),
        beginPairwise: who => beginPairwiseHs(S, who),
        acceptPairwise: (who, body) => acceptPairwiseHs(S, who, body),
        finishPairwise: (who, body, ctx) => finishPairwiseHs(S, who, body, ctx),
        onControl: (who, body, ctx) => handleControl(S, who, body, ctx),
        onPeerLeft: (who, ctx) => handlePeerLeft(S, who, ctx),
        isReady: who => S.pairwise.has(who) && S.peerSenderKeys.has(who),
        sealRaw: (bytes, opts) => sealFrame(S, bytes, opts), openRaw: (wire, meta) => openFrame(S, wire, meta),
        seal: (env, opts) => sealCompat(S, env, opts), open: (wire, opts) => openCompat(S, wire, opts),
        sealSignal: (obj, toCid) => sealSig(S, obj, toCid), openSignal: (text, senderOrOpts, toCid) => openSig(S, text, senderOrOpts, toCid),
        dispose: () => disposeSuite(S)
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
