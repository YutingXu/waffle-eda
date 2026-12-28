"use strict";

// RFC 9562 UUIDv7. The logical clock never moves backwards, even on counter overflow.
globalThis.WaffleUUID = (() => {
  const maxTime = 0xffffffffffff;
  const maxTail = (1n << 74n) - 1n;
  const LO_MAX = 0xffffffffffff;
  const HI_MAX = 0x3ffffff;

  function create(now, tailSeed) {
    let time = -1, hi = 0, lo = 0, stampPrefix = "";
    const setTail = seed => {
      const t = seed & maxTail;
      lo = Number(t & 0xffffffffffffn);
      hi = Number(t >> 48n);
    };
    const updateStamp = () => {
      const s = time.toString(16).padStart(12, "0");
      stampPrefix = s.slice(0, 8) + "-" + s.slice(8) + "-";
    };
    return () => {
      const ms = now();
      if (!Number.isFinite(ms)) throw new RangeError("Invalid UUIDv7 timestamp.");
      const measured = Math.max(0, Math.min(maxTime, Math.trunc(ms)));
      if (measured > time) {
        setTail(tailSeed());
        time = measured;
        updateStamp();
      } else if (lo < LO_MAX) {
        lo++;
      } else if (hi < HI_MAX) {
        lo = 0;
        hi++;
      } else {
        if (time === maxTime) throw new RangeError("UUIDv7 timestamp and counter exhausted.");
        setTail(tailSeed());
        time++;
        updateStamp();
      }
      const version = 0x7000 | (hi >>> 14);
      const variant = 0x8000 | (hi & 0x3fff);
      return stampPrefix + version.toString(16) + "-" + variant.toString(16) + "-" + lo.toString(16).padStart(12, "0");
    };
  }

  // Bare headless engines start with independent OS entropy supplied by their host.
  const seed = globalThis.__waffleUUIDSeed;
  delete globalThis.__waffleUUIDSeed;
  const initial = typeof seed === "string" && /^[0-9a-f]{20}$/.test(seed) ? BigInt("0x" + seed) : null;
  let crypto = globalThis.crypto;
  if (!crypto && initial === null && typeof require === "function") {
    const nodeRequire = require;
    crypto = /** @type {{webcrypto: Crypto}} */ (nodeRequire("node:crypto")).webcrypto;
  }
  const pool = new Uint8Array(256);
  let poolPos = pool.length;
  const next = create(() => Date.now(), () => {
    if (crypto?.getRandomValues) {
      if (poolPos + 10 > pool.length) { crypto.getRandomValues(pool); poolPos = 0; }
      let tail = 0n;
      for (let i = 0; i < 10; i++) tail = tail << 8n | BigInt(pool[poolPos++]);
      return tail;
    }
    if (initial !== null) return initial;
    throw Error("Secure UUIDv7 entropy is unavailable.");
  });
  const isV7 = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
  return {next, isV7, create};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleUUID;
