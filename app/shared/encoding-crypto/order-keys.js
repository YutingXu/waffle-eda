"use strict";
// Lexicographic fractional-index keys over base 62 (0-9A-Za-z), never ending in "0".
// Shared by Format 2 (format-2-model.js) and the real-time CRDT (collab-crdt.js).
globalThis.WaffleOrderKeys = (() => {
  const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  // A key strictly between a ("" = start) and b (null/undefined = end). Keys never end in "0",
  // so one exists whenever a < b; otherwise (a >= b, or b is a followed by zeros) this throws.
  function between(a, b) {
    a = a || "";
    if (b != null && a >= b) throw RangeError("No position key lies between " + a + " and " + b + ".");
    let out = "";
    for (let i = 0; ; i++) {
      if (b != null && i >= a.length && i >= b.length) throw RangeError("No position key lies between " + a + " and " + b + ".");
      const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
      const db = b != null ? (i < b.length ? DIGITS.indexOf(b[i]) : 0) : 62;
      if (da < 0 || db < 0) throw RangeError("Invalid position key.");
      if (db - da > 1) return out + DIGITS[(da + db) >> 1];
      out += DIGITS[da];
      if (db > da) b = null;
    }
  }
  // n evenly spaced keys (the initial order of a loaded project).
  function spread(n) {
    let w = 1;
    while (Math.pow(62, w) < (n + 2) * 4) w++;
    const step = Math.floor(Math.pow(62, w) / (n + 1)), keys = [];
    for (let i = 1; i <= n; i++) {
      let x = i * step, s = "";
      for (let k = 0; k < w; k++) { s = DIGITS[x % 62] + s; x = Math.floor(x / 62); }
      keys.push(s.replace(/0+$/, "") || "V");
    }
    return keys;
  }
  return Object.freeze({DIGITS, between, spread});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleOrderKeys;
