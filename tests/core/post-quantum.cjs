"use strict";

// WaffleNoble (the bundled noble packages) against an independent implementation, the OpenSSL inside Node:
// each side reads what the other made, and refuses it once it is changed.
const assert = require("node:assert/strict"), crypto = require("node:crypto");
require(require("../support/app-source-paths.cjs").appFile("noble.js"));
const {ml_kem768, ml_dsa65, ml_kem768_p256, p256, shake256} = globalThis.WaffleNoble;

const same = (a, b, text) => assert.equal(Buffer.from(a).toString("hex"), Buffer.from(b).toString("hex"), text);
const changed = bytes => { const copy = Uint8Array.from(bytes); copy[5] ^= 1; return copy; };
// A public key in OpenSSL's form is a fixed head and then the key as FIPS 203 and 204 write it.
const raw = (key, size) => new Uint8Array(key.export({type: "spki", format: "der"}).subarray(-size));
function wrapped(type, bytes) {
  const model = crypto.generateKeyPairSync(type).publicKey.export({type: "spki", format: "der"});
  return crypto.createPublicKey({key: Buffer.concat([model.subarray(0, model.length - bytes.length), bytes]), type: "spki", format: "der"});
}

{ // ML-KEM-768: one side makes the keys, the other a secret for them.
  const theirs = crypto.generateKeyPairSync("ml-kem-768"), sent = ml_kem768.encapsulate(raw(theirs.publicKey, 1184));
  same(crypto.decapsulate(theirs.privateKey, sent.cipherText), sent.sharedSecret, "OpenSSL opens what noble closed");
  const ours = ml_kem768.keygen(), {ciphertext, sharedKey} = crypto.encapsulate(wrapped("ml-kem-768", ours.publicKey));
  same(ml_kem768.decapsulate(new Uint8Array(ciphertext), ours.secretKey), sharedKey, "noble opens what OpenSSL closed");
  const other = changed(ciphertext);
  assert.notDeepEqual(Buffer.from(ml_kem768.decapsulate(other, ours.secretKey)), Buffer.from(sharedKey), "a changed message gives another secret");
}

{ // ML-DSA-65
  const message = new TextEncoder().encode("Waffle"), theirs = crypto.generateKeyPairSync("ml-dsa-65"), theirKey = raw(theirs.publicKey, 1952);
  const theirSign = new Uint8Array(crypto.sign(null, message, theirs.privateKey));
  assert.equal(ml_dsa65.verify(theirSign, message, theirKey), true, "noble accepts OpenSSL's signature");
  assert.equal(ml_dsa65.verify(theirSign, changed(message), theirKey), false, "and not for another message");
  const ours = ml_dsa65.keygen(), sign = ml_dsa65.sign(message, ours.secretKey), ourKey = wrapped("ml-dsa-65", ours.publicKey);
  assert.equal(crypto.verify(null, message, ourKey, sign), true, "OpenSSL accepts noble's signature");
  assert.equal(crypto.verify(null, message, ourKey, changed(sign)), false, "and not a changed one");
}

{ // P-256 and SHAKE256, and the two key exchanges joined (OpenSSL has no such joined form: noble with itself).
  const message = new TextEncoder().encode("Waffle"), ecdh = crypto.createECDH("prime256v1"), secret = p256.utils.randomSecretKey();
  ecdh.generateKeys();
  same(p256.getSharedSecret(secret, new Uint8Array(ecdh.getPublicKey())).slice(1), ecdh.computeSecret(p256.getPublicKey(secret)), "P-256");
  same(shake256(message, {dkLen: 64}), crypto.createHash("shake256", {outputLength: 64}).update(message).digest(), "SHAKE256");
  const keys = ml_kem768_p256.keygen(), sent = ml_kem768_p256.encapsulate(keys.publicKey);
  same(ml_kem768_p256.decapsulate(sent.cipherText, keys.secretKey), sent.sharedSecret, "ML-KEM-768 with P-256");
}

console.log("PASS post-quantum: noble and OpenSSL open and verify each other's ML-KEM-768 and ML-DSA-65, and refuse changed bytes");
