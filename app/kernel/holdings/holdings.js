"use strict";
// Memory holdings eviction policy (app/kernel/holdings/holdings.js): pure state, driven by holdings-host.
globalThis.WaffleHoldings = (() => {
  const WARM = 30000, KEEP = 64, TOTAL = 1024 * 1048576, held = new Map(), rows = [];
  let last = 0;
  const report = e => { globalThis.console?.error?.(e); };
  const note = (id, bytes, how) => { const T = globalThis.WaffleTrace; if (T) T.close(T.open("holding", id + " " + Math.round(bytes / 1048576) + " MB"), how); };
  const size = h => Math.max(0, Math.round(h.bytes()) || 0), stateOf = h => (h.busy?.() ? "busy" : h.needed?.() ? "needed" : "idle");
  function drop(key, h, why) {
    const bytes = size(h); held.delete(key);
    rows.push(Object.freeze({id: h.id, bytes, why, time: Date.now()})); if (rows.length > KEEP) rows.shift();
    note(h.id, bytes, why);
    try { h.letGo(why); } catch (e) { report(e); }
  }
  const shown = project => { for (const [k, h] of [...held]) { const of = h.letGo && h.of?.(); if (of && of !== project) drop(k, h, "left"); } };
  function look(now, total = TOTAL) {
    let sum = 0, next = Infinity; const free = [];
    for (const [key, h] of [...held]) {
      const state = stateOf(h), rested = now - h.used >= WARM;
      if (h.letGo && state === "idle" && rested) { drop(key, h, "rested"); continue; }
      const bytes = size(h); sum += bytes; if (!h.letGo) continue;
      next = Math.min(next, state === "idle" ? h.used + WARM - now : WARM);
      if (bytes && (state === "idle" || state === "needed" && rested)) free.push({key, h, bytes, needed: state === "needed", price: h.cost / bytes});
    }
    free.sort((a, b) => a.needed - b.needed || a.price - b.price);
    for (const {key, h, bytes} of free) { if (sum <= total) break; sum -= bytes; drop(key, h, "total"); }
    return next < Infinity ? next : null;
  }
  return Object.freeze({WARM, shown, look, hold: (what, now) => { held.set(++last, {...what, used: now, cost: 0}); return last; },
    used: (k, now) => { const h = held.get(k); if (h) h.used = now; },
    built: (k, ms) => { const h = held.get(k); if (h) { h.cost = ms; note(h.id, size(h), "held"); } },
    end: k => { held.delete(k); }, list: () => [...held.values()].map(h => ({id: h.id, owner: h.owner, bytes: size(h), state: stateOf(h)})), gone: () => [...rows]});
})();
