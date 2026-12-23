"use strict";
// WafflePathRecord: Path2D recording for printing and PDF output. Path2D is opaque in browsers,
// so its constructor is wrapped once, before any drawing, to keep each path's commands; native
// drawing is unchanged. It stays eager so that every cached Path2D is recorded from the first
// frame. pdf.js (the writer, WafflePDF.paths) and print.js (the replaying context) load on
// first use through lazy.js and read the records from here.
//   WafflePathRecord.REC     WeakMap Path2D -> [op, args..., op, args...]
//   WafflePathRecord.NAMES   op index -> method name; NARGS: op index -> argument count
//   WafflePathRecord.ops(path) -> [[method, args], ...]
//   WafflePathRecord.rings(draw, rings) -> a Path2D that draw(path) fills, which keeps no commands: it
//     is the polygons rings() returns ([flat x,y, ...], left open), read when a record is asked for.
globalThis.WafflePathRecord = (() => {
  const NAMES = ["moveTo", "lineTo", "bezierCurveTo", "closePath", "quadraticCurveTo", "arc", "ellipse", "rect", "roundRect", "arcTo"];
  const NARGS = [2, 2, 6, 0, 4, 6, 8, 4, 5, 5];
  // A path's commands, or the function that makes them (rings).
  const held = new WeakMap();
  const REC = {has: p => held.has(p), get(p) { const o = held.get(p); return typeof o === "function" ? o() : o; }, set(p, o) { held.set(p, o); }};
  const radius = r => Array.isArray(r) ? radius(r[0]) : typeof r === "object" && r ? +r.x || 0 : +r || 0;
  function instrument(P, native) {
    for (let k = 0; k < NAMES.length; k++) {
      const name = NAMES[k], n = NARGS[k], orig = native ? P.prototype[name] : null;
      P.prototype[name] = function(...a) {
        let o = REC.get(this); if (!o) REC.set(this, o = []);
        o.push(k); for (let i = 0; i < n; i++) o.push(k === 8 && i === 4 ? radius(a[4]) : +a[i] || 0);
        if (orig) return orig.apply(this, a);
      };
    }
    const add = native ? P.prototype.addPath : null;
    P.prototype.addPath = function(p, m) {
      const src = REC.get(p);
      if (src) { let o = REC.get(this); if (!o) REC.set(this, o = []); o.push(...src); }
      if (add) return add.call(this, p, m);
    };
  }
  let Native = null;
  (() => {
    const N = globalThis.Path2D;
    if (N?.waffleRecorded) return;
    const P = typeof N === "function" ? class extends N { constructor(a) { super(a); if (a && REC.has(a)) REC.set(this, REC.get(a).slice()); } }
      : class { constructor(a) { if (a && REC.has(a)) REC.set(this, REC.get(a).slice()); } };
    instrument(P, typeof N === "function");
    P.waffleRecorded = true; globalThis.Path2D = P;
    if (typeof N === "function") Native = N;
  })();
  function rings(draw, read) {
    const p = Native ? new Native() : new globalThis.Path2D();
    draw(p);
    if (Native) held.set(p, () => {
      const o = [];
      for (const xy of read()) for (let i = 0; i < xy.length; i += 2) o.push(i ? 1 : 0, +xy[i] || 0, +xy[i + 1] || 0);
      return o;
    });
    return p;
  }
  // A recorded path as [[method, args], ...], for the headless canvases (mcp/svg-canvas.js, raster-canvas.js).
  function ops(path) {
    const o = REC.get(path) || [], out = [];
    for (let i = 0; i < o.length;) { const k = o[i++]; out.push([NAMES[k], o.slice(i, i += NARGS[k])]); }
    return out;
  }
  return Object.freeze({REC, NAMES, NARGS, radius, ops, rings});
})();
