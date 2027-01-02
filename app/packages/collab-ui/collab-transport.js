"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleDeflateRaw && typeof require === "function") require("../../shared/encoding-crypto/deflate-raw.js");
if (!globalThis.WaffleCollabAccessPolicy && typeof require === "function") require("./collab-access-policy.js");
// WaffleCollabTransport: E2EE live-session transport over relay WebSocket, WebRTC DataChannels,
// BroadcastChannel ("local"), or custom carriers (docs/collaboration.md).
// Supports v5 JSON/AES-256-GCM/ECDSA and pluggable v6 suites (binary op=0x2 + rawFraming + PQ).
//   const t = await WaffleCollabTransport.connect({url, roomKey, onMessage, onState})
//   t.send(kind, body) / t.sendBinary(kind, bytes, opts) / t.paths() / t.joined() / t.wake() / t.close()
globalThis.WaffleCollabTransport = (() => {
  const G = globalThis;
  const ITERATIONS = 310000, SALT = "atrium-collab-v1";
  const MAX_BODY = 8 * 1024 * 1024, CHUNK = 192 * 1024, MAX_CHUNKS = 128;
  const RATE = {window: 10000, messages: 600, bytes: 32 * 1024 * 1024, penalty: 30000};
  const KINDS = new Set(["hello", "want", "snapshot", "ops", "cursor", "bye", "chunk", "restore", "group-library"]);
  const KIND_LIST = [null, "hello", "want", "snapshot", "ops", "cursor", "bye", "restore", "group-library", "id", "path", "pq"];
  const KIND_ID = Object.freeze(Object.fromEntries(KIND_LIST.slice(1).map((k, i) => [k, i + 1])));
  const INNER_COMPRESSED = 0x01, PT_JSON = 0x01, PT_BINARY = 0x02, PT_CHUNK = 0x04;
  const BIN_CHUNK = 256 * 1024, MAX_BIN_CHUNKS = 256, MAX_BIN_TRANSFER_BYTES = 16 * 1024 * 1024, MAX_BIN_TOTAL_BYTES = 20 * 1024 * 1024, MAX_BIN_GLOBAL_BYTES = 32 * 1024 * 1024, MAX_RAW_FRAME = 1024 * 1024, CHUNK_TTL = 60000;
  const NO_COMPRESS = new Set(["id", "path", "pq", "hello", "want", "bye", "cursor"]), CONTROL = new Set(["id", "path", "pq"]);
  const PROTOCOL = 5, PQ_PROTOCOL = 6, PQ_SUITE = "v6-mlkem768-mldsa65", LEGACY_SUITE = "v5-aes256-ecdsa", UPGRADE_MESSAGE = "Update Waffle to join this session.";
  const MIN_MANUAL_KEY = 24, INBOX_BYTES = 24 * 1024 * 1024, PENDING_BYTES = 2 * 1024 * 1024, HELD_BYTES = 32 * 1024 * 1024;
  const PENDING_SIG_MAX = 32, PENDING_SIG_BYTES = 256 * 1024, MAX_SIG_BYTES = 128 * 1024, BIN_MAGIC = 0x51;
  const LANE_CONTROL = 0, LANE_INTERACTIVE = 1, LANE_TRANSIENT = 2, LANE_BULK = 3;
  const FLAG_BROADCAST = 0x01, FLAG_UNICAST_LIST = 0x02, FLAG_HAS_SENDER = 0x04, FLAG_COMPRESSED = 0x08;
  const KEEPALIVE = 45000, BEAT = 4000, PROBE = 2000, BARRIER_WAIT = 15000, LINK_HIGH = 1024 * 1024, LINK_LOW = 256 * 1024, LINK_STALL = 64 * 1024 * 1024;
  const RETRY_FAST = 20, RETRY_MAX = 30000, DIAL_WAIT = 8000, OFFLINE_QUEUE = 8 * 1024 * 1024, SLOW_LINK = 32 * 1024, MAX_TRACKED = 4096;
  const RETRY = [20000, 60000, 180000];
  const enc = new TextEncoder(), dec = new TextDecoder();
  const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
  const {encode: b64, decode: unb64, encodeUrl: b64url} = G.WaffleBase64;
  const subtle = () => { const s = G.crypto?.subtle; if (!s) throw Error("This window has no Web Crypto (a secure context is needed for live sessions)."); return s; };
  const PEER_ID = /^p[A-Za-z0-9_-]{22}$/, SALT_RE = /^[A-Za-z0-9_-]{16,64}$/, CID_ASCII = /^[\x21-\x7e]{1,32}$/;
  const BIN_FALLBACK_RE = /^b1:([0-3]):(\d{1,3}):/, LOOPBACK_V4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

  // Rejection sampling removes modulo-31 bias across the 31-character alphabet (limit = 248).
  function newRoomKey() {
    const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", limit = 256 - (256 % A.length);
    let out = "", count = 0;
    while (count < 26) {
      const buf = new Uint8Array(32);
      G.crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length && count < 26; i++) {
        if (buf[i] >= limit) continue;
        out += A[buf[i] % A.length];
        if (count % 4 === 3 && count < 25) out += "-";
        count++;
      }
    }
    return out.slice(0, 34);
  }
  const normalise = k => String(k || "").trim().replace(/\s+/g, "").toUpperCase();
  const relayAddress = u => /^wss?:\/\/[^\s/@?#]+(?:\/[^\s?#]*)?$/i.test(String(u || ""));
  function isLoopbackWs(u) {
    try {
      const parsed = new URL(String(u || ""));
      if (parsed.protocol !== "ws:") return false;
      const h = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      return h === "localhost" || h === "::1" || LOOPBACK_V4.test(h);
    } catch { /* silent: probe */ return false; }
  }
  function linkMatchesRelayOrigin(linkStr, relay) {
    if (linkStr === "") return true;
    if (!/^https?:\/\//i.test(linkStr)) return false;
    try {
      const linkUrl = new URL(linkStr), relayUrl = new URL(relay);
      if (linkUrl.username || linkUrl.password || relayUrl.username || relayUrl.password) return false;
      const wantProto = linkUrl.protocol === "https:" ? "wss:" : "ws:";
      return relayUrl.protocol === wantProto && relayUrl.host.toLowerCase() === linkUrl.host.toLowerCase();
    } catch { /* silent: probe */ return false; }
  }

  const isLane = l => Number.isInteger(l) && l >= 0 && l <= 3;
  const setU32 = (u, o, v) => { u[o] = v >>> 24; u[o + 1] = v >>> 16; u[o + 2] = v >>> 8; u[o + 3] = v; }, getU32 = (u, o) => ((u[o] << 24) | (u[o + 1] << 16) | (u[o + 2] << 8) | u[o + 3]) >>> 0;
  const setU16 = (u, o, v) => { u[o] = v >>> 8; u[o + 1] = v; }, getU16 = (u, o) => (u[o] << 8) | u[o + 1];
  function makeQueue() {
    let items = [], head = 0;
    return {
      get length() { return items.length - head; },
      push(v) { items.push(v); },
      peek() { return head < items.length ? items[head] : undefined; },
      shift() {
        if (head >= items.length) return undefined;
        const v = items[head]; items[head++] = undefined;
        if (head > 64 && head * 2 >= items.length) { items = items.slice(head); head = 0; }
        return v;
      },
      unshiftAll(a) {
        if (!a.length) return;
        if (head >= a.length) { head -= a.length; for (let i = 0; i < a.length; i++) items[head + i] = a[i]; }
        else { items = a.concat(head ? items.slice(head) : items); head = 0; }
      },
      clear() { items = []; head = 0; },
      *[Symbol.iterator]() { for (let i = head; i < items.length; i++) yield items[i]; }
    };
  }
  function resolveSuite(opts, fallback = LEGACY_SUITE) {
    const {suite, protocol} = opts || {};
    if (protocol == null) return suite || fallback;
    if (!Number.isInteger(protocol) || protocol < 1) throw Error("Invalid session protocol.");
    if (protocol > PQ_PROTOCOL) throw Error(UPGRADE_MESSAGE);
    if (protocol === PQ_PROTOCOL) return suite || PQ_SUITE;
    if (protocol === PROTOCOL) return suite || LEGACY_SUITE;
    throw Error("This session uses an older Waffle protocol (" + protocol + ") that is no longer supported.");
  }

  // ---- binary routed framing (op=0x2) & inner binary framing -------------------------------------
  const toBytes = d => d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
  function encodeBinaryFrame({lane = LANE_INTERACTIVE, flags = 0, to = null, payload}) {
    const body = toBytes(payload);
    if (!body) throw Error("Binary frame payload must be bytes.");
    if (!isLane(lane)) throw Error("Invalid binary lane.");
    const cids = []; let addrBytes = 0;
    if (Array.isArray(to) && to.length) {
      const seen = new Set();
      for (const c of to) {
        if (typeof c !== "string" || !CID_ASCII.test(c) || seen.has(c)) continue;
        seen.add(c); const b = enc.encode(c); cids.push(b); addrBytes += 1 + b.byteLength;
        if (cids.length >= 64) break;
      }
      if (!cids.length) throw Error("No valid binary recipients.");
    }
    const out = new Uint8Array(4 + addrBytes + body.byteLength);
    out[0] = BIN_MAGIC; out[1] = lane; out[2] = (flags & ~0x07) | (cids.length ? FLAG_UNICAST_LIST : FLAG_BROADCAST); out[3] = cids.length;
    let at = 4; for (const b of cids) { out[at++] = b.byteLength; out.set(b, at); at += b.byteLength; }
    out.set(body, at); return out;
  }
  function concatBytes(parts, size) { if (parts.length === 1) return parts[0]; const out = new Uint8Array(size); let at = 0; for (const p of parts) { out.set(p, at); at += p.byteLength; } return out; }
  function parseClientBinaryFrame(raw) {
    const u = toBytes(raw);
    if (!u || u.byteLength < 5 || u[0] !== BIN_MAGIC || u[1] > 3 || (u[2] & FLAG_HAS_SENDER) !== 0) return null;
    const lane = u[1], flags = u[2], mode = flags & 0x03, addrField = u[3];
    if (mode !== FLAG_BROADCAST && mode !== FLAG_UNICAST_LIST) return null;
    let offset = 4, to = null;
    if (mode === FLAG_BROADCAST) { if (addrField !== 0) return null; }
    else {
      if (addrField < 1 || addrField > 64) return null;
      const seen = new Set();
      for (let i = 0; i < addrField; i++) {
        if (offset >= u.byteLength) return null;
        const len = u[offset++];
        if (len < 1 || len > 32 || offset + len > u.byteLength) return null;
        const cid = dec.decode(u.subarray(offset, offset + len));
        if (!CID_ASCII.test(cid)) return null;
        seen.add(cid); offset += len;
      }
      to = [...seen];
    }
    return offset < u.byteLength ? {lane, flags, to, payload: u.subarray(offset)} : null;
  }
  function rewriteSenderBinaryFrame(parsed, senderCid) {
    if (!parsed || typeof senderCid !== "string" || !CID_ASCII.test(senderCid)) return null;
    const sb = enc.encode(senderCid), payload = toBytes(parsed.payload);
    if (!payload || !payload.byteLength) return null;
    const out = new Uint8Array(4 + sb.byteLength + payload.byteLength);
    out[0] = BIN_MAGIC; out[1] = parsed.lane; out[2] = (parsed.flags & ~0x03) | FLAG_HAS_SENDER; out[3] = sb.byteLength;
    out.set(sb, 4); out.set(payload, 4 + sb.byteLength); return out;
  }
  function decodeBinaryFrame(raw) {
    const u = toBytes(raw);
    if (!u || u.byteLength < 5 || u[0] !== BIN_MAGIC || u[1] > 3 || (u[2] & FLAG_HAS_SENDER) === 0) return null;
    const senderLen = u[3];
    if (senderLen < 1 || senderLen > 32 || 4 + senderLen >= u.byteLength) return null;
    const from = dec.decode(u.subarray(4, 4 + senderLen));
    return CID_ASCII.test(from) ? {lane: u[1], flags: u[2], from, payload: u.subarray(4 + senderLen)} : null;
  }
  const wireSize = w => typeof w === "string" ? w.length : w.byteLength;
  function unpackSealed(sealed) {
    const raw = toBytes(sealed);
    if (raw) return {wire: raw, flags: 0};
    if (sealed && typeof sealed === "object" && "wire" in sealed)
      return {wire: toBytes(sealed.wire) || sealed.wire, flags: (Number(sealed.flags) || 0) | (sealed.compressed ? FLAG_COMPRESSED : 0)};
    return {wire: sealed, flags: 0};
  }
  const encodePqCt = ct => { const b = toBytes(ct); return b ? {b64: b64(b)} : ct; };
  function decodePqCt(raw) {
    if (raw instanceof Uint8Array) return raw;
    if (raw && typeof raw === "object" && typeof raw.b64 === "string") { try { return unb64(raw.b64); } catch { /* silent: probe */ return null; } }
    return raw;
  }
  function packInner(kind, seq, payloadBytes, payloadType, compressed) {
    const kindId = KIND_ID[kind];
    if (!kindId) throw Error("Unknown message kind.");
    if (payloadType !== PT_JSON && payloadType !== PT_BINARY) throw Error("Invalid payload type.");
    const out = new Uint8Array(8 + payloadBytes.byteLength);
    out[0] = compressed ? INNER_COMPRESSED : 0; out[1] = payloadType; setU32(out, 2, seq >>> 0); out[6] = kindId; out[7] = 0; out.set(payloadBytes, 8); return out;
  }
  function packChunkInner(seq, transferId8, origKindId, origPayloadType, origCompressed, idx, count, sliceBytes) {
    if (!(transferId8 instanceof Uint8Array) || transferId8.byteLength !== 8) throw Error("Invalid transfer id.");
    const out = new Uint8Array(20 + sliceBytes.byteLength);
    out[0] = 0; out[1] = PT_CHUNK; setU32(out, 2, seq >>> 0); out.set(transferId8, 6);
    out[14] = origKindId; out[15] = (origPayloadType & 0x0f) | (origCompressed ? 0x10 : 0);
    setU16(out, 16, idx); setU16(out, 18, count); out.set(sliceBytes, 20); return out;
  }
  function unpackInner(bytes) {
    const u = toBytes(bytes);
    if (!u || u.byteLength < 8) return null;
    const flags = u[0], payloadType = u[1], seq = getU32(u, 2);
    if (payloadType === PT_JSON || payloadType === PT_BINARY) {
      const kind = KIND_LIST[u[6]];
      return (flags & ~INNER_COMPRESSED) !== 0 || u[7] !== 0 || !kind ? null : {compressed: (flags & INNER_COMPRESSED) !== 0, payloadType, seq, kind, bodyBytes: u.subarray(8)};
    }
    if (payloadType !== PT_CHUNK || u.byteLength < 20 || flags !== 0) return null;
    const origKind = KIND_LIST[u[14]], meta = u[15], origPayloadType = meta & 0x0f, index = getU16(u, 16), count = getU16(u, 18);
    if (!origKind || CONTROL.has(origKind) || (meta & ~0x1f) !== 0 || (origPayloadType !== PT_JSON && origPayloadType !== PT_BINARY) || count < 1 || count > MAX_BIN_CHUNKS || index >= count) return null;
    return {payloadType: PT_CHUNK, seq, transferId: hex(u.subarray(6, 14)), origKind, origPayloadType, origCompressed: (meta & 0x10) !== 0, index, count, sliceBytes: u.subarray(20)};
  }
  function chunkText(text) {
    const out = [];
    for (let i = 0; i < text.length; ) {
      let end = Math.min(text.length, i + CHUNK);
      if (end < text.length && text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF) end--;
      out.push(text.slice(i, end)); i = end;
    }
    return out;
  }

  // ---- invitations ------------------------------------------------------------------------------
  function invitation({relay, roomKey, host, salt, suite}) {
    const key = normalise(roomKey), v6 = suite === PQ_SUITE || suite === PQ_PROTOCOL;
    const lines = "\nRoom key: " + key + (salt ? "\nSession: " + salt : "") + (host ? "\nHost: " + host : "") + (v6 ? "\nProtocol: 6" : "");
    if (!relayAddress(relay)) return {link: "", text: "Waffle live session (this computer only)" + lines};
    const base = relay.replace(/\/+$/, "").replace(/^ws/i, "http");
    const fragment = "atrium=1&r=" + encodeURIComponent(relay) + "&k=" + encodeURIComponent(key) +
      (salt ? "&s=" + encodeURIComponent(salt) : "") + (host ? "&h=" + encodeURIComponent(host) : "") + (v6 ? "&v=6" : "");
    return {link: base + "/join#" + fragment, text: "Waffle live session\nRelay: " + relay + lines + "\nIn Waffle: Share › Join, then paste this invitation."};
  }
  function parseInvitation(text) {
    const s = String(text || "").trim();
    if (!s || s.length > 4096) return null;
    let relay = "", roomKey = "", host = "", salt = "", ver = "";
    const hash = s.indexOf("#");
    if (hash >= 0 && /(^|&)k=/.test(s.slice(hash + 1)) && !/\n/.test(s)) {
      const p = new URLSearchParams(s.slice(hash + 1));
      relay = p.get("r") || ""; roomKey = p.get("k") || ""; host = p.get("h") || ""; salt = p.get("s") || ""; ver = p.get("v") || "";
      if (!relay && /^https?:\/\//i.test(s)) relay = s.slice(0, hash).replace(/\/join\/?$/i, "").replace(/^http/i, "ws");
      if (relay && !linkMatchesRelayOrigin(s.slice(0, hash), relay)) return null;
    } else {
      for (const line of s.split(/\r?\n/)) {
        const m = /^\s*(relay|room key|key|host|session|protocol)\s*:\s*(\S.*?)\s*$/i.exec(line);
        if (!m) continue;
        const k = m[1].toLowerCase();
        if (k === "relay") relay = m[2]; else if (k === "host") host = m[2]; else if (k === "session") salt = m[2]; else if (k === "protocol") ver = m[2]; else roomKey = m[2];
      }
    }
    roomKey = normalise(roomKey);
    if (roomKey.replace(/-/g, "").length < 16 || !/^[A-Z0-9-]{16,64}$/.test(roomKey)) return null;
    if ((relay && !relayAddress(relay)) || (host && !PEER_ID.test(host)) || (salt && !SALT_RE.test(salt))) return null;
    const out = {relay: relay || "local", roomKey, host: host || null, salt: salt || null};
    if (ver) { if (!/^[1-9]\d?$/.test(ver)) return null; out.protocol = +ver; if (out.protocol === PQ_PROTOCOL) out.suite = PQ_SUITE; }
    return out;
  }
  function parseHostInvitation(text) {
    const s = String(text || "").trim(), hash = s.indexOf("#");
    if (hash < 0 || s.length > 2048 || !/^atrium-host=1&/.test(s.slice(hash + 1))) return null;
    const q = new URLSearchParams(s.slice(hash + 1)), relay = q.get("r") || "", token = q.get("t") || "";
    if (!relayAddress(relay) || !/^[A-Za-z0-9_-]{20,128}$/.test(token) || !linkMatchesRelayOrigin(s.slice(0, hash), relay)) return null;
    return {relay, token, name: String(q.get("n") || "").slice(0, 64)};
  }

  // ---- keys & v5 crypto --------------------------------------------------------------------------
  async function keys(roomKey, salt) {
    const k = normalise(roomKey);
    if (salt != null && salt !== "" && (typeof salt !== "string" || !SALT_RE.test(salt))) throw Error("Invalid session salt.");
    if (k.replace(/-/g, "").length < (salt ? 16 : MIN_MANUAL_KEY)) throw Error("Use a room key of at least " + MIN_MANUAL_KEY + " characters (Generate makes one).");
    const S = subtle(), base = await S.importKey("raw", enc.encode(k), "PBKDF2", false, ["deriveBits"]);
    const master = await S.deriveBits({name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt ? "atrium-collab-v3|" + salt : SALT), iterations: ITERATIONS}, base, 256);
    const hk = await S.importKey("raw", master, "HKDF", false, ["deriveBits", "deriveKey"]);
    const auth = await S.deriveBits(hkdf("waffle-collab/relay-auth"), hk, 256);
    return {room: hex(await S.digest("SHA-256", auth)), auth: hex(auth), hk, senders: new Map()};
  }
  const hkdf = s => ({name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(s)});
  const newSalt = () => b64url(G.crypto.getRandomValues(new Uint8Array(16)));
  function senderKey(k, sender) {
    let key = k.senders.get(sender);
    if (!key) {
      if (k.senders.size > 1024) k.senders.clear();
      key = subtle().deriveKey(hkdf("waffle-collab/aes-gcm/" + sender), k.hk, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
      k.senders.set(sender, key);
    }
    return key;
  }
  const aadOf = (context, room, sender, proto = PROTOCOL) =>
    enc.encode(proto >= 6 ? context + proto + "|" + room + "|" + sender : context + room + "|" + sender);
  async function seal(k, obj, context = "", sender = obj?.p) {
    if (!PEER_ID.test(sender || "")) throw Error("sender");
    const iv = G.crypto.getRandomValues(new Uint8Array(12));
    const data = await subtle().encrypt({name: "AES-GCM", iv, additionalData: aadOf(context, k.room, sender, PROTOCOL)}, await senderKey(k, sender), enc.encode(JSON.stringify(obj)));
    const out = new Uint8Array(12 + data.byteLength); out.set(iv); out.set(new Uint8Array(data), 12);
    return PROTOCOL + ":" + sender + "." + b64(out);
  }
  const frameOf = text => /^(\d{1,4}):(p[A-Za-z0-9_-]{22})\./.exec(text);
  async function aesOpen(k, sender, proto, b64Data, context) {
    const u = unb64(b64Data);
    if (u.length < 29) throw Error("short");
    return subtle().decrypt({name: "AES-GCM", iv: u.subarray(0, 12), additionalData: aadOf(context, k.room, sender, proto)}, await senderKey(k, sender), u.subarray(12));
  }
  async function open(k, text, context = "") {
    if (typeof text !== "string" || text.length > MAX_BODY * 1.4) throw Error("too large");
    const f = frameOf(text);
    if (!f) throw Error("frame");
    const proto = +f[1], b64Data = text.slice(f[0].length);
    if (proto !== PROTOCOL) {
      let authenticated = false;
      try { await aesOpen(k, f[2], proto, b64Data, context); authenticated = true; } catch { /* silent: probe */ }
      throw Object.assign(Error("protocol " + f[1]), {protocol: proto, authenticated});
    }
    const m = JSON.parse(dec.decode(await aesOpen(k, f[2], PROTOCOL, b64Data, context)));
    if (m && typeof m === "object" && "p" in m && m.p !== f[2]) throw Error("sender");
    return m;
  }

  const identities = new Map();
  async function identity() {
    const S = subtle(), pair = await S.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
    const raw = new Uint8Array(await S.exportKey("raw", pair.publicKey));
    return {pair, raw: b64(raw), peer: await peerOf(raw), seq: 0, proofEpoch: 0};
  }
  const peerOf = async raw => "p" + b64url(new Uint8Array(await subtle().digest("SHA-256", raw)).subarray(0, 16));
  const proofText = (room, cid, epoch) => enc.encode(
    Number.isSafeInteger(epoch) && epoch > 0 ? "atrium-peer-v2|" + room + "|" + cid + "|" + epoch : "atrium-peer-v1|" + room + "|" + cid
  );
  async function verifyProofRecord(room, cid, body) {
    if (!body || typeof body.key !== "string" || typeof body.sig !== "string" || body.key.length > 200 || body.sig.length > 200) return null;
    const raw = unb64(body.key), sig = unb64(body.sig);
    if (raw.length !== 65 || raw[0] !== 0x04 || sig.length !== 64) return null;
    let epoch = 0;
    if ("epoch" in body && body.epoch !== undefined) { if (!Number.isSafeInteger(body.epoch) || body.epoch < 1) return null; epoch = body.epoch; }
    const S = subtle(), key = await S.importKey("raw", raw, {name: "ECDSA", namedCurve: "P-256"}, false, ["verify"]);
    if (!await S.verify({name: "ECDSA", hash: "SHA-256"}, key, sig, proofText(room, cid, epoch || undefined))) return null;
    return {peer: await peerOf(raw), epoch, pubKey: raw};
  }
  const verifyProof = async (room, cid, body) => (await verifyProofRecord(room, cid, body))?.peer || null;

  // ---- CryptoSuite registry ---------------------------------------------------------------------
  // Ships "v5-aes256-ecdsa"; collab-crypto-pq.js registers "v6-mlkem768-mldsa65".
  const suites = new Map();
  function registerSuite(id, factory) {
    if (typeof id !== "string" || !id || typeof factory !== "function") throw Error("Invalid crypto suite registration.");
    suites.set(id, factory);
  }
  async function createSuite({roomKey, salt, suite = LEGACY_SUITE, persist = false}) {
    const factory = suites.get(suite);
    if (!factory) throw Error("Unknown collaboration crypto suite: " + suite);
    return factory({roomKey, salt, persist, suite});
  }
  registerSuite(LEGACY_SUITE, async ({roomKey, salt, persist = false}) => {
    const k = await keys(roomKey, salt);
    if (persist && !identities.has(k.room)) {
      if (identities.size >= 32) identities.delete(identities.keys().next().value);
      const p = identity().catch(e => { identities.delete(k.room); throw e; });
      identities.set(k.room, p);
    }
    const me = await (persist ? identities.get(k.room) : identity());
    return {
      id: LEGACY_SUITE, protocol: PROTOCOL, binary: false, room: k.room, auth: k.auth, peer: me.peer,
      get seq() { return me.seq || 0; }, set seq(v) { me.seq = v; },
      nextProofEpoch() { return (me.proofEpoch = (me.proofEpoch || 0) + 1); },
      async signProof(cid, epoch) {
        const ep = Number.isSafeInteger(epoch) && epoch > 0 ? epoch : (me.proofEpoch = (me.proofEpoch || 0) + 1);
        const sig = b64(await subtle().sign({name: "ECDSA", hash: "SHA-256"}, me.pair.privateKey, proofText(k.room, cid, ep)));
        return {key: me.raw, sig, epoch: ep};
      },
      verifyProof(cid, proof) { return verifyProofRecord(k.room, cid, proof); },
      seal(envelope, {context = ""} = {}) { return seal(k, envelope, context, envelope?.p); },
      async open(wire, {context = "", expectedSender = null} = {}) {
        const m = await open(k, wire, context);
        if (expectedSender && m && typeof m === "object" && m.p !== expectedSender) throw Error("sender");
        return m;
      },
      sealSignal(body, toCid) { return seal(k, {from: me.peer, to: toCid, ...body}, "sig|", me.peer); },
      async openSignal(wire, {expectedSender = null} = {}) {
        const m = await open(k, wire, "sig|"), f = typeof wire === "string" ? frameOf(wire) : null;
        if (!m || !f || f[2] !== m.from || (expectedSender && m.from !== expectedSender)) throw Error("sender");
        return m;
      },
      dispose() { k.senders.clear(); }
    };
  });

  // ---- WebRTC availability -------------------------------------------------------------------------
  const rtcAvailable = (o = {}) => typeof (o.RTCPeerConnection || G.RTCPeerConnection) === "function";

  // ---- Access policy helper (dial & peer admission; fail closed when no evaluator exists) --------
  const verdictOf = (r, fallback) => r === false
    ? {allowed: false, reason: fallback}
    : (r && typeof r === "object" && r.allowed === false ? {allowed: false, reason: r.reason || fallback} : {allowed: true});
  function evalPolicy(accessPolicy, method, otherMethod, arg, fallback) {
    if (!accessPolicy) return {allowed: true};
    if (typeof accessPolicy[method] === "function") return verdictOf(accessPolicy[method](arg), fallback);
    if (typeof accessPolicy[otherMethod] === "function") return {allowed: true};
    return verdictOf(G.WaffleCollabAccessPolicy[method](accessPolicy, arg), fallback);
  }
  const checkDialAccess = (accessPolicy, url) =>
    evalPolicy(accessPolicy, "checkDial", "checkPeer", url, "Blocked by collaboration access policy.");
  function checkPeerAccess(allowPeer, accessPolicy, peerId) {
    const fallback = "Peer blocked by access policy.";
    if (typeof allowPeer === "function") {
      const v = verdictOf(allowPeer(peerId), fallback);
      if (!v.allowed) return v;
    }
    return evalPolicy(accessPolicy, "checkPeer", "checkDial", peerId, fallback);
  }

  // ---- the session ---------------------------------------------------------------------------------
  async function connect(o) {
    const suite = o.cryptoSuite || await createSuite({roomKey: o.roomKey, salt: o.salt, suite: o.suite || LEGACY_SUITE, persist: !!o.persist});
    const peer = suite.peer, url = String(o.url || "local").trim(), local = url === "local";
    if (!local && !relayAddress(url)) throw Error("Enter a relay address such as wss://collab.example.org (Preferences › Collaboration).");
    if (!local && o.hostToken && /^ws:\/\//i.test(url) && !isLoopbackWs(url)) throw Error("Refusing to send a host token over unencrypted ws:// (use wss://).");
    if (!local && o.accessPolicy) {
      const dialVerdict = checkDialAccess(o.accessPolicy, url);
      if (dialVerdict && dialVerdict.allowed === false) throw Error(dialVerdict.reason || "Blocked by collaboration access policy.");
    }
    const RTC = o.RTCPeerConnection || G.RTCPeerConnection, WS = o.carrier || o.WebSocket || G.WebSocket;
    const mode = o.path === "relay" || o.path === "turn" ? o.path : "auto";
    const useRTC = !local && mode !== "relay" && typeof RTC === "function";
    const rawFraming = suite.rawFraming === true;
    const multiLane = !!(suite.priorityLanes ?? (suite.binary || rawFraming || suite.protocol >= 6));
    const queueLane = lane => multiLane ? lane : (lane === LANE_CONTROL ? LANE_CONTROL : LANE_INTERACTIVE);
    // Liveness and reconnect timing; o.beat (tests) scales all of it.
    const scale = (o.beat || BEAT) / BEAT, beatMs = BEAT * scale, probeMs = PROBE * scale, dialMs = DIAL_WAIT * scale, retryMs = 1000 * scale;
    const keepMs = KEEPALIVE * scale, offlineQueue = o.offlineQueue || OFFLINE_QUEUE;
    let closed = false, cid = null, ice = [], iceAt = 0, iceTtl = 3600e3, iceRequestedAt = 0, relayBin = false, sigSeq = 0, sigChain = Promise.resolve();
    let localProofEpoch = 0;
    const nextProofEpoch = () => typeof suite.nextProofEpoch === "function" ? suite.nextProofEpoch() : (suite.proofEpoch = localProofEpoch = Math.max(localProofEpoch, Number(suite.proofEpoch) || 0) + 1);
    const baseSeq = suite.seq || 0, outSeq = [baseSeq, baseSeq, baseSeq, baseSeq], iceWaiters = [];
    const last = new Map(), rate = new Map(), chunks = new Map(), binChunks = new Map();
    const peerOfCid = new Map(), cidOfPeer = new Map(), peerPubKey = new Map(), peerEpoch = new Map(), readyPeers = new Set();
    const departedCids = new Set(), pending = new Map(), pendingSig = new Map(), links = new Map(), incompatiblePeers = new Set();
    const cidForPeer = who => { const c = cidOfPeer.get(who); if (c) return c; for (const [k, p] of peerOfCid) if (p === who && !departedCids.has(k)) return k; return null; };
    const stats = {sent: 0, received: 0, dropped: 0, bad: 0, relayed: 0, direct: 0, stalls: 0, kept: 0};
    const t = {
      peer, room: suite.room, state: "connecting", stats, rtc: typeof RTC === "function", owner: false,
      suite: suite.id, protocol: suite.protocol || PROTOCOL, rawFraming,
      maxBody: suite.maxBody || MAX_BODY, maxTransfer: rawFraming ? MAX_BIN_TRANSFER_BYTES : (suite.maxBody || MAX_BODY)
    };
    const now = () => G.performance?.now?.() ?? Date.now();
    const isPeerReady = who => typeof suite.isReady === "function" ? !!suite.isReady(who) : true;
    const suiteCtx = {
      peer, room: suite.room, peerKey: who => peerPubKey.get(who) || null, readyPeers: () => [...readyPeers], onPeerReady: who => flushSuiteReady(who),
      peers() { const out = new Set(cidOfPeer.keys()); for (const [c, p] of peerOfCid) if (!departedCids.has(c)) out.add(p); return [...out]; },
      sendControl(body, toPeers = null) {
        if (closed) return Promise.resolve();
        const list = typeof toPeers === "string" ? [toPeers] : Array.isArray(toPeers) ? toPeers : null;
        if (!list) return control("pq", body);
        const targets = [...new Set(list.map(cidForPeer).filter(Boolean))];
        return targets.length ? control("pq", body, targets) : Promise.resolve();
      }
    };
    const addBounded = (set, value) => { if (!set.has(value)) { if (set.size >= MAX_TRACKED) set.delete(set.keys().next().value); set.add(value); } };
    const onState = (s, d) => {
      if (!["peers", "path", "flood", "left", "resync", "rtc", "incompatible", "peerDenied"].includes(s)) t.state = s;
      try { o.onState?.(s, d); } catch (e) { G.console?.error?.(e); }
    };

    // ---- receiving ----------------------------------------------------------------------------------
    function limited(from, size) {
      const at = Date.now();
      let r = rate.get(from);
      if (!r || at - r.start > RATE.window) { r = {start: at, n: 0, bytes: 0, until: r?.until || 0}; rate.set(from, r); }
      if (r.until > at) return true;
      r.n++; r.bytes += size;
      if (r.n > RATE.messages || r.bytes > RATE.bytes) { r.until = at + RATE.penalty; onState("flood", {peer: from}); return true; }
      return false;
    }
    // Messages and signals from one connection are handled strictly in arrival order.
    const inbox = makeQueue(), waiting = new Map(), gate = new Map();
    let reading = false;
    // Before any decryption: each connection has a byte budget in this queue and a rate (twice the
    // per-sender rate); a connection over either is dropped (a data channel is closed).
    function receive(wire, from, via, meta = null) {
      if (closed) return;
      const size = wireSize(wire);
      if (via === "sig" && size > MAX_SIG_BYTES) { stats.dropped++; return; }
      const used = (waiting.get(from) || 0) + size;
      const r = gate.get(from) || {start: 0, n: 0, bytes: 0};
      const at = Date.now();
      if (at - r.start > RATE.window) Object.assign(r, {start: at, n: 0, bytes: 0});
      r.n++; r.bytes += size; gate.set(from, r);
      if (used > INBOX_BYTES || r.n > 2 * RATE.messages || r.bytes > 2 * RATE.bytes) {
        stats.dropped++;
        const L = links.get(from);
        if (L && via !== "relay" && via !== "sig") closeLink(L, true);
        return;
      }
      waiting.set(from, used);
      inbox.push([wire, from, via, meta]);
      if (!reading) drain();
    }
    async function drain() {
      reading = true;
      try {
        while (inbox.length && !closed) {
          const [wire, from, via, meta] = inbox.shift();
          if (via !== "direct-released") { const rem = (waiting.get(from) || 0) - wireSize(wire); if (rem > 0) waiting.set(from, rem); else waiting.delete(from); }
          try {
            if (via === "sig") await handleSignal(from, wire, wireSize(wire));
            else await up(wire, from, via, meta);
          } catch (e) { G.console?.warn?.("Could not read collaboration message", e.message); }
        }
      } finally { reading = false; }
    }
    function queuePending(from, wire, via, meta, size) {
      const q = pending.get(from) || [], next = (q.bytes || 0) + size;
      if (q.length < 256 && next <= PENDING_BYTES) { q.bytes = next; q.push([wire, via, meta]); pending.set(from, q); }
      else stats.dropped++;
    }
    async function drainPending(who, c) {
      const early = pending.get(c);
      if (!early?.length) return;
      pending.delete(c);
      for (const [rawWire, rawVia, rawMeta] of early) {
        if (closed || peerOfCid.get(c) !== who) return;
        await up(rawWire, c, rawVia, rawMeta);
      }
    }
    async function flushSuiteReady(who) {
      if (closed || !who || !isPeerReady(who)) return;
      const c = cidOfPeer.get(who);
      if (!c || peerOfCid.get(c) !== who) return;
      if (!readyPeers.has(who)) { readyPeers.add(who); onState("peers", {peers: readyPeers.size}); }
      const L = links.get(c);
      if (L?.dcPendingReady && L.dc?.readyState === "open") activateLink(L, L.dc, L.pc);
      await drainPending(who, c);
    }
    function validPqBody(b) {
      if (!b || typeof b !== "object") return "bad";
      if (b.to != null) { if (typeof b.to !== "string") return "bad"; if (b.to !== peer) return "ignore"; }
      if (typeof suite.onControl !== "function" && ((b.step === "init" && typeof suite.acceptPairwise === "function") || (b.step === "resp" && typeof suite.finishPairwise === "function")) && decodePqCt(b.ct) === null) return "bad";
      return "ok";
    }
    async function handlePq(from, sender, body, size, wmKey, seq) {
      if (limited(sender, size)) { stats.dropped++; return; }
      try {
        let handled = false;
        if (typeof suite.onControl === "function") { await suite.onControl(sender, body, suiteCtx); handled = true; }
        else if (body.step === "init" && typeof suite.acceptPairwise === "function") {
          const resp = await suite.acceptPairwise(sender, peerPubKey.get(sender), decodePqCt(body.ct), suiteCtx);
          if (resp && !closed && peerOfCid.get(from) === sender) control("pq", {step: "resp", to: sender, ct: encodePqCt(resp)}, [from]);
          handled = true;
        } else if (body.step === "resp" && typeof suite.finishPairwise === "function") { await suite.finishPairwise(sender, decodePqCt(body.ct), suiteCtx); handled = true; }
        if (handled && !closed && peerOfCid.get(from) === sender) { if (seq > (last.get(wmKey) || 0)) last.set(wmKey, seq); await flushSuiteReady(sender); }
      } catch { /* silent: probe */ if (!closed && peerOfCid.get(from) === sender) stats.bad++; }
    }
    const maxOutFor = kind => (kind === "snapshot" || kind === "ops" || kind === "group-library") ? t.maxBody : MAX_BODY;
    function finishRaw(sender, kind, payloadType, buf) {
      if (payloadType === PT_BINARY) { stats.received++; deliver(kind, buf, sender, true); return; }
      let body; try { body = JSON.parse(dec.decode(buf)); } catch { /* silent: probe */ stats.bad++; return; }
      stats.received++; deliver(kind, body, sender, false);
    }
    function deliverRaw(from, sender, kind, payloadType, compressed, bytes) {
      if (compressed) {
        if (!G.WaffleDeflateRaw) { stats.bad++; return; }
        const p = G.WaffleDeflateRaw.decompress(bytes, {maxOut: maxOutFor(kind)}); bytes = null;
        return p.then(out => { if (!closed && peerOfCid.get(from) === sender) finishRaw(sender, kind, payloadType, out); }, () => { /* silent: probe */ stats.bad++; });
      }
      if (bytes.byteLength > maxOutFor(kind)) { stats.bad++; return; }
      finishRaw(sender, kind, payloadType, bytes);
    }
    function reassembleChunk(map, sender, id, idx, count, part, partSize, metaKey, maxConc, maxTransfer, maxTotal, maxGlobal, countBad) {
      const at = Date.now();
      let mine = map.get(sender);
      if (mine) { for (const [k, x] of mine) if (at - x.at > CHUNK_TTL) mine.delete(k); if (!mine.size) { map.delete(sender); mine = null; } }
      if (!mine) { mine = new Map(); map.set(sender, mine); }
      const drop = bad => { mine.delete(id); if (!mine.size) map.delete(sender); if (bad && countBad) stats.bad++; return null; };
      let c = mine.get(id);
      if (!c) { if (mine.size >= maxConc) mine.delete(mine.keys().next().value); c = {parts: new Array(count), got: 0, size: 0, at, meta: metaKey}; mine.set(id, c); }
      if (c.parts.length !== count || c.meta !== metaKey) return drop(true);
      if (c.parts[idx] != null) return null;
      c.parts[idx] = part; c.got++; c.size += partSize; c.at = at;
      if (c.size > maxTransfer) return drop(true);
      let total = 0; for (const x of mine.values()) total += x.size;
      while (total > maxTotal) {
        let victim = null; for (const k of mine.keys()) if (k !== id) { victim = k; break; }
        if (!victim) return drop(true);
        total -= mine.get(victim).size; mine.delete(victim);
      }
      if (maxGlobal) {
        let globalBytes = 0;
        for (const [s, m] of map) {
          for (const [k, x] of m) if (x !== c && at - x.at > CHUNK_TTL) m.delete(k); else globalBytes += x.size;
          if (!m.size) map.delete(s);
        }
        while (globalBytes > maxGlobal) {
          let vs = null, vk = null, vat = Infinity;
          for (const [s, m] of map) for (const [k, x] of m) if (x !== c && x.at < vat) { vat = x.at; vs = s; vk = k; }
          if (!vs) break;
          const vm = map.get(vs); globalBytes -= vm.get(vk).size; vm.delete(vk); if (!vm.size) map.delete(vs);
        }
      }
      if (c.got !== count) return null;
      mine.delete(id); if (!mine.size) map.delete(sender);
      return c;
    }
    function binChunk(from, sender, inner) {
      const c = reassembleChunk(binChunks, sender, inner.transferId, inner.index, inner.count, inner.sliceBytes, inner.sliceBytes.byteLength, inner.origKind + "|" + inner.origPayloadType + "|" + (inner.origCompressed ? 1 : 0), 4, MAX_BIN_TRANSFER_BYTES, MAX_BIN_TOTAL_BYTES, MAX_BIN_GLOBAL_BYTES, true);
      if (!c) return;
      const buf = concatBytes(c.parts, c.size); c.parts = null;
      return deliverRaw(from, sender, inner.origKind, inner.origPayloadType, inner.origCompressed, buf);
    }
    async function openWire(wire, from, via, meta, size, boundPeer) {
      try {
        const res = rawFraming ? await suite.openRaw(wire, {...(meta || {}), meta, expectedSender: boundPeer, preBind: !boundPeer}) : await suite.open(wire, {meta, expectedSender: boundPeer, preBind: !boundPeer});
        if (!res) { stats.bad++; return null; }
        return res;
      } catch (e) {
        if (e?.defer === true || (boundPeer && !isPeerReady(boundPeer) && !e?.protocol && meta?.lane !== LANE_CONTROL)) { queuePending(from, wire, via, meta, size); return null; }
        stats.bad++;
        if (e?.protocol && (e.authenticated === true || boundPeer)) {
          const tag = boundPeer || from;
          if (!incompatiblePeers.has(tag)) { addBounded(incompatiblePeers, tag); onState("incompatible", {protocol: e.protocol, ours: suite.protocol, peer: boundPeer}); }
        }
        return null;
      }
    }
    function extractOpened(opened, meta) {
      if (!rawFraming) {
        const m = opened;
        if (typeof m.p !== "string" || !PEER_ID.test(m.p) || m.p === peer || !Number.isSafeInteger(m.s) || !(KINDS.has(m.t) || CONTROL.has(m.t))) return null;
        const l = multiLane ? (isLane(m.l) ? m.l : (isLane(meta?.lane) ? meta.lane : laneOf(m.t, m.t === "cursor" && m.b?.posOnly === true && !m.b?.end))) : 0;
        return {p: m.p, s: m.s, t: m.t, l, b: m.b, inner: null};
      }
      const r = opened;
      if (typeof r.p !== "string" || !PEER_ID.test(r.p) || r.p === peer) return null;
      const inner = unpackInner(r.bytes);
      if (!inner) return null;
      const isChunk = inner.payloadType === PT_CHUNK, kind = isChunk ? "chunk" : inner.kind;
      if (isChunk ? (inner.origCompressed && NO_COMPRESS.has(inner.origKind)) : (inner.compressed && NO_COMPRESS.has(kind))) return null;
      let b = null;
      if (CONTROL.has(kind)) {
        if (inner.payloadType !== PT_JSON) return null;
        try { b = JSON.parse(dec.decode(inner.bodyBytes)); } catch { /* silent: probe */ return null; }
      }
      return {p: r.p, s: inner.seq, t: kind, l: isLane(r.l) ? r.l : (isLane(meta?.lane) ? meta.lane : laneOf(kind, false)), b, inner};
    }
    async function up(wire, from, via, meta = null) {
      const link = links.get(from), size = wireSize(wire);
      if (via === "direct" && link && !link.barrier) {
        link.held.push([wire, meta]); link.heldBytes = (link.heldBytes || 0) + size;
        if (link.held.length > 4096 || link.heldBytes > HELD_BYTES) { closeLink(link, true); return; }
        if (!link.heldTimer) link.heldTimer = setTimeout(() => {
          link.heldTimer = 0;
          if (closed || links.get(link.cid) !== link) return;
          link.barrier = true; release(link); onState("resync", {peer: peerOfCid.get(link.cid) || null});
        }, BARRIER_WAIT);
        return;
      }
      const boundPeer = peerOfCid.get(from) || null;
      if ((!boundPeer || !isPeerReady(boundPeer)) && meta && Number.isInteger(meta.lane) && meta.lane !== LANE_CONTROL) {
        queuePending(from, wire, via, meta, size); return;
      }
      const opened = await openWire(wire, from, via, meta, size, boundPeer);
      if (!opened || closed) return;
      const m = extractOpened(opened, meta);
      if (!m) { stats.bad++; return; }
      if (m.t === "id") return bind(m, from, size);
      const bound = peerOfCid.get(from);
      if (bound !== m.p) { if (!bound) queuePending(from, wire, via, meta, size); else stats.bad++; return; }
      if (!isPeerReady(bound) && !CONTROL.has(m.t)) { queuePending(from, wire, via, meta, size); return; }
      if (m.t === "pq") { const v = validPqBody(m.b); if (v !== "ok") { if (v === "bad") stats.bad++; return; } }
      const wmKey = m.p + "|" + m.l;
      if (m.s <= (last.get(wmKey) || 0)) { stats.dropped++; return; }
      if (m.t === "pq") return handlePq(from, m.p, m.b, size, wmKey, m.s);
      last.set(wmKey, m.s);
      if (m.t === "path") { const L = links.get(from); if (L && via === "relay" && m.b?.via === "direct") { L.barrier = true; release(L); } return; }
      if (limited(m.p, size)) { stats.dropped++; return; }
      if (via === "relay") stats.relayed++; else stats.direct++;
      if (m.inner) return m.inner.payloadType === PT_CHUNK ? binChunk(from, m.p, m.inner) : deliverRaw(from, m.p, m.inner.kind, m.inner.payloadType, m.inner.compressed, m.inner.bodyBytes);
      if (m.t === "chunk") return chunk(m);
      stats.received++; deliver(m.t, m.b, m.p);
    }
    function deliver(kind, body, from, binary = false) {
      const info = binary ? {host: !!o.host && from === o.host, binary: true} : {host: !!o.host && from === o.host};
      try { o.onMessage(kind, body, from, info); } catch (e) { G.console?.warn?.("Collaboration message rejected:", e.message); }
    }
    async function notifyBound(who, from, rec) {
      if (rec.pubKey) peerPubKey.set(who, rec.pubKey);
      if (typeof suite.onPeerBound === "function") await suite.onPeerBound(who, rec, suiteCtx);
      if (closed || departedCids.has(from) || peerOfCid.get(from) !== who) return false;
      if (typeof suite.beginPairwise === "function" && peer < who) {
        const init = await suite.beginPairwise(who, rec.pubKey, suiteCtx);
        if (closed || departedCids.has(from) || peerOfCid.get(from) !== who) return false;
        if (init) {
          const msg = init && typeof init === "object" && !(init instanceof Uint8Array) && !ArrayBuffer.isView(init) && init.step === "init"
            ? {to: who, ...init} : {step: "init", to: who, ct: encodePqCt(init)};
          control("pq", msg, [from]);
        }
      }
      return true;
    }
    async function bind(m, from, size) {
      // Rate-limit unverified proofs by connection ID (from), never by unverified claimed m.p.
      if (limited(from, size)) { stats.dropped++; return; }
      const rec = await suite.verifyProof(from, m.b).catch(() => null); // silent: probe
      if (closed) return;
      if (departedCids.has(from)) { stats.bad++; return; }
      const who = rec?.peer || null;
      if (who !== m.p) { stats.bad++; return; }
      if (limited(who, size)) { stats.dropped++; return; }
      if (peerOfCid.get(from) && peerOfCid.get(from) !== who) { stats.bad++; return; }
      const verdict = checkPeerAccess(o.allowPeer, o.accessPolicy, who);
      if (!verdict.allowed) {
        stats.dropped++; pending.delete(from); pendingSig.delete(from); closeLink(links.get(from)); links.delete(from);
        try { suite.onPeerLeft?.(who, suiteCtx); } catch { /* silent: best-effort-cleanup */ }
        onState("peerDenied", {peer: who, reason: verdict.reason}); return;
      }
      const epoch = Number.isSafeInteger(rec.epoch) ? rec.epoch : 0;
      if (epoch < 1) { stats.bad++; return; }
      const prev = peerEpoch.get(who), prevEpoch = prev?.epoch || 0, old = cidOfPeer.get(who);
      if (old === from) {
        if (epoch < prevEpoch) { stats.bad++; return; }
        if (epoch > prevEpoch) {
          peerEpoch.set(who, {epoch, cid: from});
          if (await notifyBound(who, from, rec)) await (isPeerReady(who) ? flushSuiteReady(who) : drainPending(who, from));
        }
        return;
      }
      if (epoch < prevEpoch || (epoch === prevEpoch && (from !== prev?.cid || departedCids.has(from)))) { stats.bad++; return; }
      peerEpoch.set(who, {epoch, cid: from});
      const K = old && old !== from ? links.get(old) : null;
      const healthy = K?.ready && K.pc?.connectionState !== "disconnected" && K.pc?.connectionState !== "failed" && K.pc?.connectionState !== "closed";
      if (healthy) migrate(K, from);
      else if (old && old !== from) { dropCid(old); chunks.delete(who); binChunks.delete(who); }
      if (old && old !== from && cidOfPeer.get(who) === old) cidOfPeer.delete(who);
      peerOfCid.set(from, who);
      if (!await notifyBound(who, from, rec)) {
        if (peerOfCid.get(from) === who) peerOfCid.delete(from);
        if (!closed && !cidOfPeer.has(who) && !cidForPeer(who)) {
          if (clearPeer(who, true)) onState("peers", {peers: readyPeers.size, relay: joined || local});
        }
        return;
      }
      cidOfPeer.set(who, from);
      // A channel offer waits for the proof while kept channels may already reach this editor.
      const L = links.get(from);
      if (L?.deferred) { L.deferred = false; if (!L.ready) negotiate(L); }
      // As the room's owner, vouch to the relay that this connection holds the room key (TURN).
      if (t.owner && joined && !local) raw({t: "attest", id: from});
      const earlySig = pendingSig.get(from) || []; pendingSig.delete(from);
      await (isPeerReady(who) ? flushSuiteReady(who) : drainPending(who, from));
      if (closed || peerOfCid.get(from) !== who) return;
      for (const [sigWire, sigSize] of earlySig) { if (closed || peerOfCid.get(from) !== who) return; await handleSignal(from, sigWire, sigSize); }
    }
    function chunk(m) {
      const b = m.b;
      if (!b || typeof b.id !== "string" || b.id.length > 40 || !Number.isInteger(b.i) || !Number.isInteger(b.n) || b.n < 1 || b.n > MAX_CHUNKS || b.i < 0 || b.i >= b.n || typeof b.d !== "string" || !KINDS.has(b.t) || b.t === "chunk") return;
      const c = reassembleChunk(chunks, m.p, b.id, b.i, b.n, b.d, b.d.length, b.t, 2, MAX_BODY, MAX_BODY * 1.25, 0, false);
      if (!c) return;
      const joinedText = c.parts.join(""); c.parts = null;
      let body; try { body = JSON.parse(joinedText); } catch { stats.bad++; return; }
      stats.received++; deliver(b.t, body, m.p);
    }

    // ---- sending ------------------------------------------------------------------------------------
    /** @type {Promise<any>} */
    let chain = Promise.resolve();
    let queuedPoint = null;
    const laneOf = (kind, transient) => kind === "id" || kind === "pq" ? LANE_CONTROL : transient ? LANE_TRANSIENT : kind === "snapshot" || kind === "chunk" || kind === "path" ? LANE_BULK : LANE_INTERACTIVE;
    const nextOutSeq = lane => { const seq = multiLane ? (outSeq[lane] = (outSeq[lane] || 0) + 1) : (suite.seq = (suite.seq || 0) + 1); if (multiLane) suite.seq = Math.max(suite.seq || 0, seq); return seq; };
    function sealToOf(to) {
      if (typeof to === "string") return to;
      if (!Array.isArray(to)) return null;
      const peers = []; for (const c of to) { const p = peerOfCid.get(c); if (p && !peers.includes(p)) peers.push(p); }
      return peers.length === 1 ? peers[0] : peers.length > 1 ? peers : null;
    }
    const onChain = fn => { const p = chain.then(fn).then(() => true, e => { if (!closed) onState("error", e.message); return false; }); chain = p; return p; };
    const coalescePoint = (body, to) => {
      if (!queuedPoint || queuedPoint.to !== to || queuedPoint.body.doc !== body.doc || (queuedPoint.body.turn && !body.turn)) return false;
      queuedPoint.body = body; if (body.end) queuedPoint = null; return true;
    };
    async function sealSingle(kind, body, lane, to, {compress = false, transient = false, seq = null} = {}) {
      const s = seq ?? (kind === "id" ? (body?.epoch || 0) : nextOutSeq(lane)), sealTo = sealToOf(to);
      if (rawFraming) return unpackSealed(await suite.sealRaw(packInner(kind, s, enc.encode(JSON.stringify(body ?? null)), PT_JSON, false), {lane, to: sealTo, kind, control: lane === LANE_CONTROL, compressed: false, transient}));
      return unpackSealed(await suite.seal(multiLane ? {p: peer, s, t: kind, b: body, l: lane} : {p: peer, s, t: kind, b: body}, {lane, to: sealTo, compress}));
    }
    function post(kind, body, to) {
      if (closed) return Promise.resolve(false);
      const point = kind === "cursor" && body?.posOnly === true;
      if (point && coalescePoint(body, to)) return chain.then(() => true);
      const frame = {body, to}, transient = point && !body.end, compress = !transient && !CONTROL.has(kind) && kind !== "cursor";
      queuedPoint = transient ? frame : null;
      return onChain(async () => {
        if (queuedPoint === frame) queuedPoint = null;
        if (closed) return;
        const isTransient = point ? !frame.body.end : transient, sendLane = laneOf(kind, isTransient);
        const {wire, flags} = await sealSingle(kind, frame.body, sendLane, to, {compress, transient: isTransient});
        if (!closed) { stats.sent++; route(wire, to, isTransient, sendLane, flags); }
      });
    }
    async function sealRawMsg(kind, data, payloadType, compressed, to, transient) {
      if (closed) return;
      const sealTo = sealToOf(to);
      if (data.byteLength <= BIN_CHUNK) {
        const lane = laneOf(kind, transient);
        const {wire, flags} = unpackSealed(await suite.sealRaw(packInner(kind, nextOutSeq(lane), data, payloadType, compressed), {lane, to: sealTo, kind, control: lane === LANE_CONTROL, compressed, transient}));
        if (!closed) { stats.sent++; route(wire, to, transient, lane, flags); }
        return;
      }
      const count = Math.ceil(data.byteLength / BIN_CHUNK), origKindId = KIND_ID[kind];
      if (data.byteLength > MAX_BIN_TRANSFER_BYTES || count > MAX_BIN_CHUNKS) throw Error("The message is too large to send.");
      if (!origKindId) throw Error("Unknown message kind.");
      const buf = new Uint8Array(20 + BIN_CHUNK);
      buf[0] = 0; buf[1] = PT_CHUNK; G.crypto.getRandomValues(buf.subarray(6, 14));
      buf[14] = origKindId; buf[15] = (payloadType & 0x0f) | (compressed ? 0x10 : 0); setU16(buf, 18, count);
      for (let i = 0; i < count; i++) {
        if (closed) return;
        const slice = data.subarray(i * BIN_CHUNK, Math.min(data.byteLength, (i + 1) * BIN_CHUNK));
        setU32(buf, 2, nextOutSeq(LANE_BULK) >>> 0); setU16(buf, 16, i); buf.set(slice, 20);
        const {wire, flags} = unpackSealed(await suite.sealRaw(buf.subarray(0, 20 + slice.byteLength), {lane: LANE_BULK, to: sealTo, kind: "chunk", control: false}));
        if (!closed) { stats.sent++; route(wire, to, false, LANE_BULK, flags); }
      }
    }
    function sendRaw(kind, raw, payloadType, to, {compress = true, precompressed = false, transient = false, point = false, body = null} = {}) {
      if (closed) return Promise.resolve(false);
      const frame = point ? {body, to} : null;
      queuedPoint = frame && !body.end ? frame : null;
      const canCompress = !precompressed && compress && !transient && !NO_COMPRESS.has(kind) && !!raw && raw.byteLength >= 1024 && !!G.WaffleDeflateRaw;
      if (!canCompress && raw && raw.byteLength > MAX_BIN_TRANSFER_BYTES) throw Error("The message is too large to send.");
      return onChain(async () => {
        if (frame && queuedPoint === frame) queuedPoint = null;
        if (closed) { raw = null; return; }
        let data = frame ? enc.encode(JSON.stringify(frame.body ?? null)) : raw, comp = precompressed;
        raw = null;
        if (frame && data.byteLength > t.maxBody) throw Error("The message is too large to send.");
        if (canCompress) { const c = await G.WaffleDeflateRaw.compress(data); if (closed) return; if (c.byteLength < data.byteLength - 8) { data = c; comp = true; } }
        const isTransient = frame ? !frame.body.end : transient;
        await sealRawMsg(kind, data, payloadType, comp, to, isTransient);
      });
    }
    function route(wire, to, transient, lane = LANE_INTERACTIVE, flags = 0) {
      let targets = null;
      if (Array.isArray(to)) { if (!to.length) return; targets = to; }
      else if (typeof to === "string") { const c = cidOfPeer.get(to); if (!c) { stats.dropped++; return; } targets = [c]; }
      if (local) { carrier?.send(wire, lane, flags, targets); return; }
      const canDirect = L => L?.ready && (lane !== LANE_CONTROL || (!joined && L.barrier)), relay = [], dcCache = links.size > 1 ? new Map() : null;
      if (targets) { for (const c of targets) { const L = links.get(c); if (canDirect(L)) linkSend(L, wire, transient, lane, flags, dcCache); else relay.push(c); } }
      else {
        let direct = 0;
        for (const L of links.values()) { if (canDirect(L)) { linkSend(L, wire, transient, lane, flags, dcCache); direct++; } else relay.push(L.cid); }
        if (!direct) { relaySend(wire, null, transient, lane, flags); return; }
      }
      if (relay.length) relaySend(wire, relay, transient, lane, flags);
    }
    t.send = (kind, body, opts) => {
      if (!KINDS.has(kind) || (rawFraming && kind === "chunk")) throw Error("Unknown message kind.");
      if (opts?.precompressed === true && NO_COMPRESS.has(kind)) throw Error("Cannot precompress this message kind.");
      if (closed) return Promise.resolve(false);
      const to = typeof (opts?.to ?? body?.to) === "string" ? (opts?.to ?? body.to) : undefined;
      if (rawFraming) {
        const encoded = opts?.encoded instanceof Uint8Array ? opts.encoded : null;
        const precompressed = opts?.precompressed === true && !!encoded;
        const point = !encoded && kind === "cursor" && body?.posOnly === true;
        if (point) return coalescePoint(body, to) ? chain.then(() => true) : sendRaw(kind, null, PT_JSON, to, {transient: !body.end, point: true, body});
        const raw = encoded || enc.encode(JSON.stringify(body ?? null));
        if (raw.byteLength > (precompressed ? MAX_BIN_TRANSFER_BYTES : t.maxBody)) throw Error("The message is too large to send.");
        return sendRaw(kind, raw, PT_JSON, to, {precompressed, compress: !precompressed && opts?.compress !== false});
      }
      const text = typeof opts?.json === "string" ? opts.json : JSON.stringify(body ?? null);
      if (text.length > MAX_BODY) throw Error("The message is too large to send.");
      if (text.length <= CHUNK) return post(kind, body, to);
      const parts = chunkText(text);
      if (parts.length > MAX_CHUNKS) throw Error("The message is too large to send.");
      const id = hex(G.crypto.getRandomValues(new Uint8Array(6))), n = parts.length;
      let p; for (let i = 0; i < n; i++) p = post("chunk", {id, i, n, t: kind, d: parts[i]}, to);
      return p;
    };
    t.sendBinary = (kind, bytes, opts = {}) => {
      if (!KINDS.has(kind) || kind === "chunk") throw Error("Unknown message kind.");
      if (!(bytes instanceof Uint8Array)) throw Error("Binary payload must be a Uint8Array.");
      if (bytes.byteLength > t.maxBody) throw Error("The message is too large to send.");
      if (!rawFraming) throw Error("Binary payloads require a rawFraming crypto suite.");
      return sendRaw(kind, bytes, PT_BINARY, typeof opts?.to === "string" ? opts.to : undefined, {compress: opts?.compress !== false, transient: false});
    };
    function control(kind, body, to) {
      if (closed) return Promise.resolve(false);
      queuedPoint = null; const lane = laneOf(kind, false);
      return onChain(async () => {
        if (closed) return;
        const {wire, flags} = await sealSingle(kind, body, lane, to);
        if (!closed) { stats.sent++; route(wire, to, false, lane, flags); }
      });
    }

    // ---- the relay socket -------------------------------------------------------------------------
    let ws = null, joined = false, everJoined = false, proofReady = false, attempts = 0, retryTimer = 0, keepTimer = 0, pumpTimer = 0, pumpWaitLane = -1, refused = "";
    const relayQueues = [makeQueue(), makeQueue(), makeQueue(), makeQueue()], sent = makeQueue();
    let queued = 0, sentBytes = 0, dialAt = 0, lastIn = 0, pingAt = 0, echo = null, silent = 0, outBytes = 0, outAtIn = 0, owed = 0;
    const windowMs = 10250, maxBytes = 20 * 1024 * 1024, maxFrames = 320;
    const kept = () => { for (const L of links.values()) if (L.ready) return true; return false; };
    const nextQueueLane = qs => { for (let l = 0; l < 4; l++) if (qs[l].length) return l; return -1; };
    const totalQueued = qs => qs[0].length + qs[1].length + qs[2].length + qs[3].length;
    function maybeRefreshIce(fraction, cooldown = 15000) {
      if (!joined || iceTtl <= 0 || Date.now() - iceAt <= iceTtl * fraction || Date.now() - iceRequestedAt <= cooldown) return false;
      iceRequestedAt = Date.now(); raw({t: "ice"}); return true;
    }
    function enqueue(entry, first = false) {
      const lane = queueLane(entry.lane), q = relayQueues[lane];
      if (first) q.unshiftAll([entry]); else q.push(entry);
      queued += entry.size;
      // Disconnected: lowest-priority oldest messages give way first (catch-up resends edits).
      while (!joined && queued > offlineQueue && totalQueued(relayQueues) > 1) {
        let dropped = null;
        for (let l = 3; l >= 0; l--) if (relayQueues[l].length) { dropped = relayQueues[l].shift(); break; }
        if (!dropped) break;
        queued -= dropped.size;
      }
      while (joined && queued > LINK_STALL && totalQueued(relayQueues) > 1) {
        const dropped = relayQueues[LANE_TRANSIENT].shift() || relayQueues[LANE_BULK].shift();
        if (!dropped) break;
        queued -= dropped.size; stats.dropped++;
      }
      if (pumpTimer && pumpWaitLane > lane) { clearTimeout(pumpTimer); pumpTimer = 0; pumpWaitLane = -1; }
      pump();
    }
    function packRelayFrame(entry) {
      if (entry.raw !== undefined) return entry.raw;
      const {wire, to, lane, flags} = entry;
      if (wire instanceof Uint8Array) {
        if (relayBin) return encodeBinaryFrame({lane, flags, to, payload: wire});
        const d = "b1:" + (lane & 0x03) + ":" + (flags & 0xff) + ":" + b64(wire);
        return JSON.stringify(to ? {t: "m", d, to} : {t: "m", d});
      }
      return JSON.stringify(to ? {t: "m", d: wire, to} : {t: "m", d: wire});
    }
    function relaySend(wire, to, transient, lane = LANE_INTERACTIVE, flags = 0) {
      if (local || (transient && (!joined || !proofReady || ws?.bufferedAmount >= CHUNK || totalQueued(relayQueues) > 0))) return;
      if (Array.isArray(to)) { to = to.filter(c => typeof c === "string" && CID_ASCII.test(c)); if (!to.length) return; }
      const size = wireSize(wire);
      if (Array.isArray(to) && to.length > 64) { for (let i = 0; i < to.length; i += 64) enqueue({wire, to: to.slice(i, i + 64), all: false, lane, flags, size}); return; }
      enqueue({wire, to: to || null, all: !to, lane, flags, size});
    }
    const raw = obj => { const s = JSON.stringify(obj); enqueue({raw: s, all: false, lane: LANE_CONTROL, size: s.length}); };
    function pump() {
      if (pumpTimer || closed) return;
      while (joined && proofReady && ws?.readyState === 1) {
        const qLane = nextQueueLane(relayQueues);
        if (qLane < 0) break;
        const at = now();
        while (sent.length && at - sent.peek().at >= windowMs) sentBytes -= sent.shift().bytes;
        let delay = sent.length >= maxFrames ? Math.ceil(sent.peek().at + windowMs - at) : 0;
        if (ws.bufferedAmount >= 4 * CHUNK) delay = Math.max(delay, 25);
        if (delay > 0) { pumpWaitLane = -1; pumpTimer = setTimeout(() => { pumpTimer = 0; pumpWaitLane = -1; pump(); }, delay); return; }
        const entry = relayQueues[qLane].peek(), frame = entry.packed || (entry.packed = packRelayFrame(entry)), size = wireSize(frame);
        if (sent.length && sentBytes + size > maxBytes) { pumpWaitLane = qLane; pumpTimer = setTimeout(() => { pumpTimer = 0; pumpWaitLane = -1; pump(); }, Math.max(1, Math.ceil(sent.peek().at + windowMs - at))); return; }
        relayQueues[qLane].shift(); queued -= entry.size;
        ws.send(frame); sent.push({at, bytes: size}); sentBytes += size; outBytes += size;
      }
    }
    let beatAt = now(), pingedAt = 0;
    const heartbeatMs = o.onBeat ? Math.max(beatMs, +o.heartbeat || 20000) : Infinity;
    function heartbeat(at = now()) {
      if (at - beatAt < heartbeatMs - beatMs / 2 || closed) return;
      beatAt = at;
      try { o.onBeat(); } catch (e) { G.console?.error?.(e); }
    }
    function beat() {
      clearTimeout(keepTimer); keepTimer = 0;
      if (closed) return;
      const sock = ws, at = now();
      heartbeat(at);
      if (closed) return;   // the heartbeat may have ended the session
      if (local) { if (heartbeatMs < Infinity) keepTimer = setTimeout(beat, heartbeatMs); return; }
      if (!sock || ws !== sock) return;
      if (!joined) {
        if (at - dialAt >= dialMs) { detach(sock); ws = null; retry(); }
        else keepTimer = setTimeout(beat, dialMs - (at - dialAt));
        return;
      }
      // Proactive TURN credential refresh past 70% of TTL so 1h+ TURN allocations stay alive.
      if (useRTC && ice.some(s => s?.username)) maybeRefreshIce(0.7);
      if (pingAt && lastIn < pingAt) {   // nothing heard since the last ping
        const busy = at - pingAt < owed / SLOW_LINK * 1000;
        if (echo === true && !busy) { stats.stalls++; detach(sock); lost(); return; }
        if (echo === true) { keepTimer = setTimeout(beat, beatMs); return; }
        if (echo === null && ++silent >= 3) echo = false;   // a relay that does not answer pings
      }
      pingAt = 0;
      const ping = echo === false ? at - pingedAt >= keepMs && !totalQueued(relayQueues) : at - lastIn >= beatMs / 2;
      if (sock.readyState === 1 && ping) { sock.send('{"t":"p"}'); pingAt = pingedAt = at; owed = outBytes - outAtIn; }
      keepTimer = setTimeout(beat, echo === false ? Math.min(keepMs, heartbeatMs) : beatMs);
    }
    function detach(sock) {
      sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
      try { sock.close(); } catch { /* closing */ }
    }
    async function joinedRelay(m, sock) {
      cid = String(m.id); t.owner = m.owner === true; relayBin = Number(m.bin) >= 1;
      ice = Array.isArray(m.ice) ? m.ice : []; iceAt = Date.now(); iceTtl = (+m.ttl || 3600) * 1000; iceRequestedAt = 0;
      joined = true; everJoined = true; refused = ""; proofReady = false; t.proof = null; attempts = 0; sent.clear(); sentBytes = 0;
      try { sock.send('{"t":"p"}'); pingAt = pingedAt = now(); owed = 0; } catch { /* closing */ }
      clearTimeout(keepTimer); keepTimer = setTimeout(beat, beatMs);
      const epoch = nextProofEpoch();
      const proof = await suite.signProof(cid, epoch);
      if (closed || ws !== sock) return;
      // Serialize sealing the proof on chain so ratcheting suites never see concurrent seal() calls,
      // then enqueue it at the head of LANE_CONTROL before enabling proofReady and pump().
      let proofWire, proofFlags;
      const sealTask = chain.then(async () => {
        if (closed || ws !== sock) return;
        const packed = await sealSingle("id", proof, LANE_CONTROL, null, {seq: epoch});
        proofWire = packed.wire; proofFlags = packed.flags;
      });
      chain = sealTask.catch(() => { /* silent: cancelled */ });
      await sealTask;
      if (closed || ws !== sock) return;
      t.proof = proof; proofReady = true;
      stats.sent++;
      enqueue({wire: proofWire, to: null, all: false, lane: LANE_CONTROL, flags: proofFlags, size: wireSize(proofWire)}, true);
      const peers = (m.peers || []).filter(other => typeof other === "string" && CID_ASCII.test(other));
      onState("open", {peers: peers.length, rtc: typeof RTC === "function"});
      if (typeof RTC !== "function" && !local) onState("rtc", false);
      const waitForProof = kept();
      for (const other of peers) addLink(other, true, waitForProof);
      pump();
    }
    function dial() {
      clearTimeout(retryTimer); retryTimer = 0;
      heartbeat();
      if (closed || ws) return;
      if (t.state !== "offline" && !kept()) onState("connecting");
      let sock;
      try { sock = ws = new WS(url); } catch (e) { ws = null; onState("error", e.message); retry(); return; }
      sock.binaryType = "arraybuffer";
      dialAt = lastIn = now(); pingAt = 0; echo = null; silent = 0;
      clearTimeout(keepTimer); keepTimer = setTimeout(beat, dialMs);
      sock.onopen = () => { if (closed) { sock.close(); return; } sock.send(JSON.stringify({t: "join", room: suite.room, auth: suite.auth, v: 2, bin: 1, own: o.owner || undefined, host: o.hostToken || undefined})); };
      sock.onmessage = ev => {
        if (closed || ws !== sock) return;
        lastIn = now(); outAtIn = outBytes;
        const binBytes = toBytes(ev.data);
        if (binBytes) {
          const frame = joined ? decodeBinaryFrame(binBytes) : null;
          if (!frame) { stats.bad++; return; }
          receive(frame.payload, frame.from, "relay", frame); return;
        }
        let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : ""); } catch { return; }
        if (!m || typeof m !== "object") return;
        if (m.t === "p") { echo = true; return; }
        if (m.t === "joined" && !joined) {
          if (typeof m.id !== "string" || !CID_ASCII.test(m.id) || !Array.isArray(m.peers)) { closed = true; onState("error", "This relay is too old for this Waffle. Update the relay on the server."); sock.close(); return; }
          joinedRelay(m, sock).catch(e => onState("error", e.message));
        } else if (!joined) {
          if (m.t === "error") { refused = String(m.e || "The relay refused the connection.").slice(0, 200); onState("error", refused); }
        } else if (m.t === "m" && typeof m.d === "string" && typeof m.from === "string" && CID_ASCII.test(m.from)) {
          const fb = BIN_FALLBACK_RE.exec(m.d);
          if (fb) {
            const lane = Number(fb[1]), flags = Number(fb[2]);
            if (flags > 255) { stats.bad++; return; }
            try { receive(unb64(m.d.slice(fb[0].length)), m.from, "relay", {lane, flags}); } catch { /* silent: probe */ stats.bad++; }
          } else if (m.d.startsWith("b1:")) stats.bad++;
          else if ((suite.binary || rawFraming) && !frameOf(m.d)) {
            try { receive(unb64(m.d), m.from, "relay", null); } catch { /* silent: probe */ stats.bad++; }
          } else receive(m.d, m.from, "relay");
        } else if (m.t === "sig" && typeof m.d === "string" && typeof m.from === "string" && CID_ASCII.test(m.from)) receive(m.d, m.from, "sig");
        else if (m.t === "peer" && typeof m.id === "string" && CID_ASCII.test(m.id)) {
          if (m.joined) { if (proofReady && t.proof) control("id", t.proof, [m.id]); addLink(m.id, false); }
          else left(m.id);
        } else if (m.t === "ice" && Array.isArray(m.ice)) {
          const first = !ice.some(s => s?.username);
          ice = m.ice; iceAt = Date.now(); iceTtl = (+m.ttl || 3600) * 1000; iceRequestedAt = 0;
          for (const done of iceWaiters.splice(0)) done();
          const cfg = rtcConfig();
          for (const L of links.values()) if (L.pc && typeof L.pc.setConfiguration === "function") { try { L.pc.setConfiguration(cfg); } catch { /* silent: probe */ } }
          if (first && useRTC) for (const L of links.values()) if (!L.ready && !L.deferred && cid < L.cid) { L.attempt = 0; L.initiator = true; negotiate(L, true); }
        } else if (m.t === "error") onState("error", String(m.e || "Relay error").slice(0, 200));
      };
      sock.onclose = ev => {
        if (ws !== sock) return;
        if (!joined && !everJoined && ev?.code === 1008 && ev?.reason) refused = String(ev.reason).slice(0, 200);
        lost();
      };
      sock.onerror = () => { /* onclose follows */ };
    }
    function lost() {
      const was = joined;
      ws = null; joined = false; proofReady = false; t.proof = null; cid = null; relayBin = false;
      clearTimeout(pumpTimer); pumpTimer = 0; pumpWaitLane = -1; clearTimeout(keepTimer); keepTimer = 0;
      for (const done of iceWaiters.splice(0)) done();
      if (closed) return;
      if (refused && !was) { closed = true; onState("error", refused); return; }
      if (!was) { retry(); return; }
      departedCids.clear();
      for (const L of [...links.values()]) if (!L.ready) forget(L.cid, false, true);
      pending.clear(); pendingSig.clear(); queued = 0;
      for (const q of relayQueues) {
        const keep = [];
        for (const e of q) if (e.all) { delete e.packed; keep.push(e); queued += e.size; }
        q.clear(); for (const e of keep) q.push(e);
      }
      if (kept()) { stats.kept++; onState("peers", {peers: readyPeers.size, relay: false}); }
      else onState("offline");
      retry(retryMs / 4);
    }
    function retry(ms) {
      clearTimeout(retryTimer);
      if (closed) return;
      const n = attempts++;
      retryTimer = setTimeout(dial, ms ?? Math.min(RETRY_MAX * scale, retryMs * 2 ** Math.max(0, n - RETRY_FAST)) * (0.75 + Math.random() / 2));
    }
    function wake() {
      if (closed || local) return;
      const at = now();
      for (const L of links.values()) {
        L.attempt = 0;
        if (joined && useRTC && L.pc?.connectionState === "disconnected" && cid < L.cid) negotiate(L, true);
      }
      if (joined) {
        if (echo === true && ws?.readyState === 1 && !pingAt) {
          ws.send('{"t":"p"}'); pingAt = at; owed = outBytes - outAtIn;
          clearTimeout(keepTimer); keepTimer = setTimeout(beat, probeMs);
        }
        return;
      }
      if (ws && at - dialAt < retryMs) return;
      if (ws) { detach(ws); ws = null; }
      attempts = 0; dial();
    }
    function left(c) {
      addBounded(departedCids, c);
      const L = links.get(c);
      if (L?.ready) { L.orphan = true; return; }
      forget(c, true);
    }
    function dropCid(c, close = true) {
      peerOfCid.delete(c); if (close) closeLink(links.get(c));
      links.delete(c); pending.delete(c); pendingSig.delete(c); rate.delete(c); waiting.delete(c); gate.delete(c);
    }
    function clearPeer(who, tellIfReady = false) {
      cidOfPeer.delete(who); peerPubKey.delete(who); chunks.delete(who); binChunks.delete(who); rate.delete(who);
      const wasReady = readyPeers.delete(who);
      try { suite.onPeerLeft?.(who, suiteCtx); } catch { /* silent: best-effort-cleanup */ }
      if (tellIfReady && wasReady) onState("left", {peer: who});
      return wasReady;
    }
    function forget(c, tell, quiet = false) {
      const who = peerOfCid.get(c); dropCid(c);
      if (who && cidOfPeer.get(who) === c) { clearPeer(who); if (tell) onState("left", {peer: who}); }
      if (quiet) return;
      onState("peers", {peers: readyPeers.size, relay: joined || local});
      if (!joined && !local && !kept() && t.state === "open") onState("offline");
    }
    function migrate(K, c) {
      const old = K.cid, P = links.get(c);
      if (P && P !== K) { clearTimeout(P.retry); clearTimeout(P.heldTimer); closePc(P); }
      dropCid(old, false);
      for (const e of inbox) if (e[1] === old) e[1] = c;
      K.cid = c; K.orphan = false; links.set(c, K);
    }

    // ---- WebRTC links --------------------------------------------------------------------------------
    function addLink(c, initiator, waitForProof = false) {
      if (links.has(c) || c === cid) return links.get(c);
      const L = {cid: c, initiator, pc: null, dc: null, ready: false, dcPendingReady: false, barrier: false, held: [], heldBytes: 0, heldTimer: 0,
        queues: [makeQueue(), makeQueue(), makeQueue(), makeQueue()], sendingLane: -1, queued: 0, reasm: null, path: "relay", attempt: 0, retry: 0, disconnectTimer: 0,
        candidates: [], lastSigSeq: 0, localGen: 0, remoteGen: 0, activeGen: 0};
      links.set(c, L);
      if (useRTC && initiator) {
        if (mode === "turn" && !ice.some(s => s?.username)) return L;
        if (waitForProof && !peerOfCid.has(c)) L.deferred = true;
        else negotiate(L);
      }
      return L;
    }
    function rtcConfig() {
      return {iceServers: ice.filter(s => s && (typeof s.urls === "string" || Array.isArray(s.urls))), iceTransportPolicy: mode === "turn" ? "relay" : "all"};
    }
    function activateLink(L, dc, pc) {
      L.dcPendingReady = false;
      control("path", {via: "direct"}, [L.cid]).then(ok => {
        if (!ok || closed || L.dc !== dc || dc.readyState !== "open") return;
        L.ready = true; L.attempt = 0; describePath(L, pc); flush(L);
      });
    }
    function newPeerConnection(L) {
      const pc = new RTC(rtcConfig()), dc = pc.createDataChannel("atrium", {negotiated: true, id: 0, ordered: true}), pcGen = L.activeGen;
      L.pc = pc; L.dc = dc; L.ready = false; L.dcPendingReady = false; L.barrier = false;
      pc.onicecandidate = e => { if (e.candidate && L.pc === pc) sendSignal(L.cid, {c: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate, gen: pcGen}); };
      pc.onconnectionstatechange = () => {
        if (L.pc !== pc) return;
        if (pc.connectionState === "failed" || pc.connectionState === "closed") { fallBack(L, true); return; }
        if (pc.connectionState === "disconnected") {
          if (!L.disconnectTimer) L.disconnectTimer = setTimeout(() => {
            L.disconnectTimer = 0;
            if (closed || L.pc !== pc || pc.connectionState !== "disconnected") return;
            if (joined && useRTC && cid < L.cid) negotiate(L, true); else fallBack(L, true);
          }, 4000);
        } else if (pc.connectionState === "connected") { clearTimeout(L.disconnectTimer); L.disconnectTimer = 0; }
      };
      dc.binaryType = "arraybuffer"; dc.bufferedAmountLowThreshold = LINK_LOW; dc.onbufferedamountlow = () => flush(L);
      dc.onopen = () => {
        if (L.dc !== dc || closed) return;
        const who = peerOfCid.get(L.cid);
        if (!who || !isPeerReady(who)) { L.dcPendingReady = true; return; }
        activateLink(L, dc, pc);
      };
      dc.onclose = () => { if (L.dc === dc) fallBack(L, true); };
      dc.onmessage = e => frameIn(L, e.data);
      return pc;
    }
    function awaitFreshIce() {
      if (!joined || iceTtl <= 0 || Date.now() - iceAt <= iceTtl * 0.9) return Promise.resolve();
      maybeRefreshIce(0.9, 2000);
      return new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } }, timer = setTimeout(finish, 2000);
        iceWaiters.push(finish);
      });
    }
    async function negotiate(L, restart = false) {
      if (closed || !useRTC) return;
      try {
        if (iceTtl > 0 && Date.now() - iceAt > iceTtl * 0.9 && joined) await awaitFreshIce();
        else maybeRefreshIce(0.5);
        if (closed || links.get(L.cid) !== L) return;
        L.activeGen = L.localGen = (L.localGen || 0) + 1;
        if (!L.pc || restart) { closePc(L); newPeerConnection(L); }
        const pc = L.pc, gen = L.localGen, offer = await pc.createOffer();
        if (closed || L.pc !== pc) return;
        await pc.setLocalDescription(offer);
        if (closed || L.pc !== pc) return;
        sendSignal(L.cid, {sdp: {type: pc.localDescription.type, sdp: pc.localDescription.sdp}, gen, restart: !!restart});
      } catch (e) { G.console?.warn?.("WebRTC offer failed:", e.message); fallBack(L, true); }
    }
    function sendSignal(c, body) {
      if (closed || !joined) return;
      const sock = ws;
      sigChain = sigChain.then(async () => {
        if (closed || !joined || ws !== sock || sock?.readyState !== 1) return;
        const d = await suite.sealSignal({from: peer, to: c, seq: ++sigSeq, ...body}, c);
        if (!closed && joined && ws === sock && sock.readyState === 1) sock.send(JSON.stringify({t: "sig", to: c, d}));
      }).catch(() => { /* silent: best-effort-cleanup */ });
    }
    async function handleSignal(from, d, size) {
      if (!useRTC) return;
      const boundPeer = peerOfCid.get(from);
      if (!boundPeer) {
        const q = pendingSig.get(from) || [], next = (q.bytes || 0) + size;
        if (q.length < PENDING_SIG_MAX && next <= PENDING_SIG_BYTES) { q.bytes = next; q.push([d, size]); pendingSig.set(from, q); }
        else stats.dropped++;
        return;
      }
      if (limited(boundPeer, size)) { stats.dropped++; return; }
      let m; try { m = await suite.openSignal(d, {expectedSender: boundPeer, toCid: cid}); } catch { stats.bad++; return; }
      if (closed || !m || m.to !== cid || m.from !== boundPeer) { stats.bad++; return; }
      const L = links.get(from) || addLink(from, false);
      if (!Number.isSafeInteger(m.seq) || m.seq <= L.lastSigSeq) { stats.dropped++; return; }
      L.lastSigSeq = m.seq; maybeRefreshIce(0.5);
      try {
        if (m.sdp && (m.sdp.type === "offer" || m.sdp.type === "answer") && typeof m.sdp.sdp === "string" && m.sdp.sdp.length < 100000) {
          const gen = Number.isSafeInteger(m.gen) ? m.gen : 0;
          if (m.sdp.type === "offer") {
            if ((gen && gen <= L.remoteGen) || (L.ready && !m.restart) || (L.pc?.signalingState === "have-local-offer" && cid < L.cid)) { stats.dropped++; return; }
            if (gen) L.remoteGen = gen;
            L.activeGen = gen || L.activeGen;
            closePc(L); newPeerConnection(L);
          } else if (!L.pc || (gen && gen !== L.localGen) || (L.pc.signalingState && L.pc.signalingState !== "have-local-offer")) return;
          const pc = L.pc; if (!pc) return;
          await pc.setRemoteDescription(m.sdp);
          if (closed || L.pc !== pc) return;
          for (const c of L.candidates.splice(0)) await pc.addIceCandidate(c).catch(() => {});
          if (m.sdp.type === "offer") {
            const answer = await pc.createAnswer();
            if (closed || L.pc !== pc) return;
            await pc.setLocalDescription(answer);
            if (closed || L.pc !== pc) return;
            sendSignal(from, {sdp: {type: pc.localDescription.type, sdp: pc.localDescription.sdp}, gen: L.activeGen});
          }
        } else if (m.c && typeof m.c === "object") {
          const gen = Number.isSafeInteger(m.gen) ? m.gen : 0;
          if (gen && L.activeGen && gen !== L.activeGen) { stats.dropped++; return; }
          if (L.pc?.remoteDescription) await L.pc.addIceCandidate(m.c).catch(() => {});
          else if (L.candidates.length < 64) L.candidates.push(m.c);
        }
      } catch (e) { G.console?.warn?.("WebRTC negotiation failed:", e.message); fallBack(L, true); }
    }
    async function describePath(L, pc) {
      let path = "direct";
      try {
        const report = await pc.getStats();
        let pair = null;
        report.forEach(s => { if (s.type === "transport" && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId); });
        if (!pair) report.forEach(s => { if (s.type === "candidate-pair" && s.state === "succeeded" && (s.nominated || s.selected)) pair = s; });
        const localC = pair && report.get(pair.localCandidateId), remoteC = pair && report.get(pair.remoteCandidateId);
        if (localC?.candidateType === "relay" || remoteC?.candidateType === "relay") path = "turn";
      } catch { /* stats unavailable: still a data channel */ }
      if (!L.ready || L.pc !== pc) return;
      L.path = path;
      onState("path", {peer: peerOfCid.get(L.cid) || null, via: path});
    }
    function closePc(L) {
      if (!L) return;
      clearTimeout(L.disconnectTimer); L.disconnectTimer = 0; L.candidates.length = 0;
      if (!L.pc) return;
      const {pc, dc} = L; L.pc = L.dc = null; L.ready = false; L.dcPendingReady = false;
      try { dc?.close(); } catch { /* closing */ }
      try { pc.close(); } catch { /* closing */ }
    }
    function fallBack(L, retryLater) {
      if (!L || closed) return;
      if (L.orphan || (!joined && !local)) { forget(L.cid, joined); return; }
      const was = L.ready, hadUnbarrieredHeld = !L.barrier && L.held.length > 0, who = peerOfCid.get(L.cid);
      closePc(L);
      for (const q of L.queues) q.clear();
      L.sendingLane = -1; L.queued = 0; L.reasm = null; clearTimeout(L.heldTimer); L.heldTimer = 0;
      L.barrier = false; L.held.length = 0; L.heldBytes = 0;
      if (who) { chunks.delete(who); binChunks.delete(who); }
      if (L.path !== "relay" || was) { L.path = "relay"; onState("path", {peer: who || null, via: "relay"}); }
      if (was || hadUnbarrieredHeld) onState("resync", {peer: who || null});
      if (retryLater && useRTC && links.get(L.cid) === L && L.attempt < RETRY.length && cid < L.cid) {
        clearTimeout(L.retry);
        L.retry = setTimeout(() => { if (links.get(L.cid) === L && !L.pc) { L.initiator = true; negotiate(L, true); } }, RETRY[L.attempt++]);
      }
    }
    function closeLink(L, stalled = false) {
      if (!L) return;
      clearTimeout(L.retry); clearTimeout(L.heldTimer); L.heldTimer = 0;
      if (stalled) { fallBack(L, true); return; }
      closePc(L); L.held.length = 0; L.heldBytes = 0;
    }
    function release(L) {
      clearTimeout(L.heldTimer); L.heldTimer = 0;
      const held = L.held.splice(0); L.heldBytes = 0;
      if (!held.length) return;
      inbox.unshiftAll(held.map(h => [h[0], L.cid, "direct-released", h[1]]));
      if (!reading) drain();
    }
    function linkSend(L, wire, transient, lane = LANE_INTERACTIVE, flags = 0, dcCache = null) {
      if (transient && (L.queued || (L.dc?.bufferedAmount ?? 0) > CHUNK)) return;
      const size = Math.max(1024, Math.min(Number(L.pc?.sctp?.maxMessageSize) || 65536, 65536) - 16), q = L.queues[queueLane(lane)];
      let frags = dcCache?.get(size);
      if (!frags) {
        const bin = toBytes(wire), total = bin ? bin.byteLength : wire.length;
        const packBin = (tag, slice, hdr) => { const x = hdr ? 3 : 1, out = new Uint8Array(x + slice.byteLength); out[0] = tag; if (hdr) { out[1] = lane & 0x03; out[2] = flags & 0xff; } out.set(slice, x); return out; };
        frags = {total, items: []};
        if (total <= size) frags.items.push({frame: bin ? packBin(0x46, bin, true) : "F" + wire, bytes: total, final: true});
        else for (let i = 0; i < total; i += size) { const end = i + size >= total; frags.items.push({frame: bin ? packBin(end ? 0x45 : 0x50, bin.subarray(i, i + size), i === 0) : (end ? "E" : "P") + wire.slice(i, i + size), bytes: Math.min(size, total - i), final: end}); }
        dcCache?.set(size, frags);
      }
      for (const item of frags.items) q.push(item);
      L.queued += frags.total;
      if (L.queued > (o.linkStall || LINK_STALL)) { onState("flood", {peer: peerOfCid.get(L.cid) || null, stalled: true}); fallBack(L, true); return; }
      flush(L);
    }
    function flush(L) {
      const dc = L.dc;
      if (!dc || dc.readyState !== "open") return;
      try {
        while (dc.bufferedAmount < LINK_HIGH) {
          const qLane = L.sendingLane >= 0 ? L.sendingLane : nextQueueLane(L.queues);
          if (qLane < 0) break;
          const item = L.queues[qLane].shift();
          if (!item) { L.sendingLane = -1; continue; }
          L.queued -= item.bytes; L.sendingLane = item.final ? -1 : qLane; dc.send(item.frame);
        }
      } catch { fallBack(L, true); }
    }
    function frameIn(L, data) {
      const bin = toBytes(data), isBin = !!bin;
      if ((!isBin && (typeof data !== "string" || !data)) || (isBin && !bin.byteLength)) return;
      const tag = isBin ? bin[0] : data.charCodeAt(0);
      if (tag === 0x46) {
        if (L.reasm) return;
        if (isBin) {
          if (bin.byteLength < 3) return;
          if (rawFraming && bin.byteLength > MAX_RAW_FRAME + 3) { closeLink(L, true); return; }
          receive(bin.subarray(3), L.cid, "direct", {lane: bin[1], flags: bin[2]});
        } else receive(data.slice(1), L.cid, "direct");
        return;
      }
      if (tag !== 0x50 && tag !== 0x45) return;
      if (L.reasm && L.reasm.bin !== isBin) { L.reasm = null; return; }
      const part = isBin ? bin.subarray(1) : data.slice(1), partLen = isBin ? part.byteLength : part.length;
      if (tag === 0x50 && !partLen) { L.reasm = null; closeLink(L, true); return; }
      const r = L.reasm || (L.reasm = {bin: isBin, parts: [], size: 0});
      r.parts.push(part); r.size += partLen;
      if (r.parts.length > 16384 || r.size > (isBin && rawFraming ? MAX_RAW_FRAME + 2 : MAX_BODY * 1.4 + 1024)) { L.reasm = null; closeLink(L, true); return; }
      if (tag === 0x45) {
        L.reasm = null;
        if (isBin) { if (r.size < 2) return; const full = concatBytes(r.parts, r.size); receive(full.subarray(2), L.cid, "direct", {lane: full[0], flags: full[1]}); }
        else receive(r.parts.join(""), L.cid, "direct");
      }
    }

    // ---- local carrier (BroadcastChannel) ---------------------------------------------------------
    let carrier = null;
    function localCarrier() {
      if (typeof G.BroadcastChannel !== "function") throw Error("This window cannot open a local session.");
      const ch = new G.BroadcastChannel("waffle-collab-" + suite.room), mine = "L" + hex(G.crypto.getRandomValues(new Uint8Array(6)));
      cid = mine;
      ch.onmessage = ev => {
        const m = ev.data;
        if (!m || typeof m !== "object" || typeof m.c !== "string" || m.c === mine) return;
        if (Array.isArray(m.to) && !m.to.includes(mine)) return;
        if (m.hi) { if (proofReady && t.proof) control("id", t.proof, [m.c]); return; }
        const meta = isLane(m.l) ? {lane: m.l, flags: Number.isInteger(m.f) ? m.f : 0} : null;
        const bin = toBytes(m.d);
        if (typeof m.d === "string") receive(m.d, m.c, "relay", meta);
        else if (bin) receive(bin, m.c, "relay", meta);
      };
      return {
        send(wire, lane = LANE_INTERACTIVE, flags = 0, to = null) { ch.postMessage({c: mine, d: wire, l: lane, f: flags, ...(to ? {to} : {})}); },
        hello() { ch.postMessage({c: mine, hi: true}); },
        close() { ch.close(); }
      };
    }

    let onScreen = G.WafflePower?.visible?.() !== false;
    const onOnline = () => wake();
    const offPower = local ? null : G.WafflePower?.onChange?.(s => { const was = onScreen; onScreen = s.visible !== false; if (onScreen && !was) wake(); });
    if (!local) G.addEventListener?.("online", onOnline);
    t.wake = wake;
    t.joined = () => local || joined;
    t.close = () => {
      if (closed) return;
      closed = true; inbox.clear(); sent.clear(); sentBytes = 0; chunks.clear(); binChunks.clear(); pending.clear(); pendingSig.clear(); peerPubKey.clear();
      readyPeers.clear(); departedCids.clear(); incompatiblePeers.clear(); queuedPoint = null;
      for (const q of relayQueues) q.clear();
      queued = 0;
      clearTimeout(retryTimer); clearTimeout(keepTimer); clearTimeout(pumpTimer); pumpTimer = 0; pumpWaitLane = -1;
      for (const done of iceWaiters.splice(0)) done();
      try { offPower?.(); G.removeEventListener?.("online", onOnline); } catch { /* gone */ }
      for (const L of links.values()) closeLink(L);
      links.clear();
      try { ws?.close(); } catch { /* closed */ }
      try { carrier?.close(); } catch { /* closed */ }
      try { suite.dispose?.(); } catch { /* silent: best-effort-cleanup */ }
      onState("closed");
    };
    t.paths = () => {
      const out = new Map();
      for (const [who, c] of cidOfPeer) out.set(who, local ? "local" : links.get(c)?.ready ? links.get(c).path : "relay");
      return out;
    };
    t.connectionId = () => cid;
    if (o.cancelled?.()) { closed = true; try { offPower?.(); G.removeEventListener?.("online", onOnline); } catch { /* gone */ } try { suite.dispose?.(); } catch { /* silent: best-effort-cleanup */ } return t; }
    if (typeof suite.attach === "function") suite.attach(suiteCtx);
    if (local) {
      carrier = localCarrier();
      const epoch = nextProofEpoch();
      t.proof = await suite.signProof(cid, epoch);
      if (closed || o.cancelled?.()) { t.close(); return t; }
      proofReady = true;
      control("id", t.proof);
      carrier.hello();
      setTimeout(() => { if (!closed) onState("open", {peers: 0, rtc: false}); }, 0);
      if (heartbeatMs < Infinity) keepTimer = setTimeout(beat, heartbeatMs);
    } else dial();
    return t;
  }
  return Object.freeze({
    connect, keys, newRoomKey, newSalt, normalise, seal, open,
    invitation, parseInvitation, parseHostInvitation, relayAddress, rtcAvailable, verifyProof,
    registerSuite, createSuite, resolveSuite, encodeBinaryFrame, decodeBinaryFrame, parseClientBinaryFrame, rewriteSenderBinaryFrame,
    packInner, packChunkInner, unpackInner,
    constants: Object.freeze({
      ITERATIONS, MAX_BODY, CHUNK, MAX_CHUNKS, RATE, KEEPALIVE, BEAT, PROBE, DIAL_WAIT, BARRIER_WAIT, PROTOCOL, PQ_PROTOCOL,
      PQ_SUITE, LEGACY_SUITE, PEER_ID, SALT_RE, UPGRADE_MESSAGE, MIN_MANUAL_KEY,
      BIN_MAGIC, BIN_CHUNK, MAX_BIN_CHUNKS, MAX_BIN_TRANSFER_BYTES, MAX_RAW_FRAME, KIND_ID,
      PAYLOAD_TYPES: Object.freeze({JSON: PT_JSON, BINARY: PT_BINARY, CHUNK: PT_CHUNK}),
      LANES: Object.freeze({CONTROL: LANE_CONTROL, INTERACTIVE: LANE_INTERACTIVE, TRANSIENT: LANE_TRANSIENT, BULK: LANE_BULK}),
      FLAGS: Object.freeze({BROADCAST: FLAG_BROADCAST, UNICAST_LIST: FLAG_UNICAST_LIST, HAS_SENDER: FLAG_HAS_SENDER, COMPRESSED: FLAG_COMPRESSED})
    })
  });
})();
