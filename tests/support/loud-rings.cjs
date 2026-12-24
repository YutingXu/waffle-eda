"use strict";
// A solution's rings and edge tags as arrays that throw when they are read after their buffer was freed. A
// typed array on a freed buffer has length 0 and no error, so a late reader would silently see an empty ring.
class Loud extends Int32Array {
  get length() { if (this.buffer.detached) throw Error("a ring of a freed solution is read"); return super.length; }
}
const loud = a => a && new Loud(a.buffer, a.byteOffset, a.byteLength / 4), one = r => ({...r, ring: loud(r.ring), tags: loud(r.tags)});
module.exports = solution => solution?.islands ? {...solution, islands: solution.islands.map(i => ({...one(i), holes: i.holes.map(one)}))} : solution;
