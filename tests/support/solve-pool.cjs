"use strict";
// The solve workers of a live refill (live-pour-worker.js solverPool) without threads: an answer comes as a message
// does, every ring and edge tag of it a view of one buffer, as the engine gives them. Answers of one turn come
// together.
//   sent: the buffer of each answer. answers: how many were given.
//   rounded(stage): whether an answer is said to have needed snap rounding, so that the next refill cannot build
//   on it (polygon-pour.js areaPatch).
//   view(solution): what the refill is given in its place (loud-rings.cjs).
module.exports = (I, view = solution => solution) => {
  const pool = {size: 4, available: true, busy: true, slotFor: () => -1, free: () => true, left: () => 0, cost: () => null,
    sent: [], answers: 0, rounded: () => false,
    run: (task, transfer, progress, retry, route) => Promise.resolve().then(() => {
      const {islands, stats} = I.core.solve(task), rings = islands.flatMap(i => [i, ...i.holes]);
      const all = new Int32Array(rings.reduce((n, r) => n + r.ring.length + (r.tags?.length || 0), 0));
      let end = 0;
      const put = a => { if (!a) return a; all.set(a, end); return all.subarray(end, end += a.length); }, packed = r => ({...r, ring: put(r.ring), tags: put(r.tags)});
      pool.answers++;
      if (all.length) pool.sent.push(all.buffer);
      return view({stats: pool.rounded(route?.stage) ? {...stats, passes: 3} : stats, islands: islands.map(i => ({...packed(i), holes: i.holes.map(packed)}))});
    }),
    // The result of a refill (liveWorkerSteps with parallel: true) of the board; null when it is stopped at its
    // answer `stop`, as a newer edit stops it.
    async refill(steps, doc, defs, stop = Infinity) {
      const before = pool.answers;
      let x = steps.next();
      while (!x.done) {
        const value = x.value?.repour ? await I.repourParallel(doc, defs, {...x.value.repour, active: () => pool.answers - before < stop}, pool) : undefined;
        if (value === null) return null;
        x = steps.next(value);
      }
      return x.value;
    }};
  return pool;
};
