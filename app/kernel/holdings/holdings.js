"use strict";
// The one record of what is held beyond the operation that made it: a worker with its copy of a project, or a store of
// results that are slow to make again. Who holds it, for which project, roughly how large it is and how to let it go. This
// file decides what goes and when; its owner lets go. It names no timer, worker, engine or part of the page: whoever drives
// it (app/shell/loader-workers/holdings-host.js) gives the time, in ms of one clock, and calls look() when that is due.
//
//   hold({id, owner, of, bytes, busy, needed, letGo}, now) -> key   something is held from now on; several may have the same id
//     of()      the project it is for, or null. A function: this record never keeps a project itself
//     bytes()   roughly how large it is. Asked when it is looked at, so it reads counts and walks no board
//     busy()    it works on something, or holds what exists nowhere else
//     needed()  what the window shows needs it
//     letGo(why)  lets go of it, whatever it does if why is "left". Without it only its owner ends it (a folder's worker)
//   used(key, now)    it was just used
//   built(key, ms)    how long it took to have it: what it costs to have it again
//   end(key)          its owner let go of it
//   shown(project)    the window shows this project: what is held for another goes, as "left"
//   look(now, total) -> ms until the next look, or null when nothing would go by itself
//     One rule: what is not busy and not needed is kept WARM ms after its last use, then it goes, as "rested". While all
//     together are larger than TOTAL more goes, as "total", the cheapest to have again for its size first: what is not
//     needed, then what is needed but was not used for WARM ms. So this never slows down work that goes on, and refuses none.
//   list() -> [{id, owner, bytes, state}]   state: "busy", "needed" or "idle"
//   gone() -> [{id, bytes, why, time}]      the last KEEP that were let go of. No name or text of a project, as in list()
globalThis.WaffleHoldings = (() => {
  const WARM = 30000, KEEP = 64;
  // Chromium gives a page and its workers one space of 4 GB for all objects, and ends them together when it is full. With
  // everything warm the workers of a board of 72,000 objects hold 0.9 GB, which has to fit. As much again can be garbage at
  // any time, and the page holds up to 1 GB: 1 GB for what is held leaves a quarter of the space free.
  const TOTAL = 1024 * 1048576;
  const held = new Map(), rows = [];
  let last = 0;
  const report = error => { globalThis.console?.error?.(error); };
  // An event of the trace: what is held or let go of, and its size.
  function note(id, bytes, how) {
    const T = globalThis.WaffleTrace;
    if (T) T.close(T.open("holding", id + " " + Math.round(bytes / 1048576) + " MB"), how);
  }
  const size = h => Math.max(0, Math.round(h.bytes()) || 0);
  const stateOf = h => h.busy?.() ? "busy" : h.needed?.() ? "needed" : "idle";
  function drop(key, h, why) {
    const bytes = size(h);
    held.delete(key);
    rows.push(Object.freeze({id: h.id, bytes, why, time: Date.now()}));
    if (rows.length > KEEP) rows.shift();
    note(h.id, bytes, why);
    try { h.letGo(why); } catch (error) { report(error); }
  }
  function hold(what, now) {
    held.set(++last, {...what, used: now, cost: 0});
    return last;
  }
  function used(key, now) { const h = held.get(key); if (h) h.used = now; }
  function built(key, ms) {
    const h = held.get(key);
    if (!h) return;
    h.cost = ms;
    note(h.id, size(h), "held");
  }
  function shown(project) {
    for (const [key, h] of [...held]) {
      const of = h.letGo && h.of?.();
      if (of && of !== project) drop(key, h, "left");
    }
  }
  function look(now, total = TOTAL) {
    let sum = 0, next = Infinity;
    const free = [];
    for (const [key, h] of [...held]) {
      const state = stateOf(h), rested = now - h.used >= WARM;
      if (h.letGo && state === "idle" && rested) { drop(key, h, "rested"); continue; }
      const bytes = size(h);
      sum += bytes;
      if (!h.letGo) continue;
      next = Math.min(next, state === "idle" ? h.used + WARM - now : WARM);
      if (bytes && (state === "idle" || state === "needed" && rested)) free.push({key, h, bytes, needed: state === "needed", price: h.cost / bytes});
    }
    free.sort((a, b) => a.needed - b.needed || a.price - b.price);
    for (const {key, h, bytes} of free) {
      if (sum <= total) break;
      sum -= bytes; drop(key, h, "total");
    }
    return next < Infinity ? next : null;
  }
  return Object.freeze({hold, used, built, shown, look, WARM,
    end: key => { held.delete(key); },
    list: () => [...held.values()].map(h => ({id: h.id, owner: h.owner, bytes: size(h), state: stateOf(h)})),
    gone: () => [...rows]});
})();
