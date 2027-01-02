"use strict";
// Exact schematic curves kept beside a path's sampled points (ellipse, cubic bezier, symbol arc).
globalThis.WaffleSchCurves = (() => {
  const A = Waffle, TOL = 5e-6, memo = new WeakMap();
  const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  const near = (p, q) => point(q) && Math.abs(p[0] - q[0]) <= TOL && Math.abs(p[1] - q[1]) <= TOL;
  const origin = s => Array.isArray(s?.points) && s.points.length > 1 && point(s.points[0]) ? s.points[0] : null;

  function ellipsePoint(e, t) {
    const a = A.rad(t), c = Math.cos(a), s = Math.sin(a);
    return [e.c[0] + e.a[0] * c + e.b[0] * s, e.c[1] + e.a[1] * c + e.b[1] * s];
  }
  function ellipse(s) {
    const e = s?.ellipse, p0 = origin(s);
    if (!p0 || !e || !point(e.a) || !point(e.b) || !Number.isFinite(e.sweep) || !e.sweep || Math.abs(e.sweep) > 360) return null;
    const out = {c: [p0[0] - e.a[0], p0[1] - e.a[1]], a: e.a, b: e.b, sweep: e.sweep}, n = s.points.length - 1;
    for (let k = 1; k <= n; k++) if (!near(ellipsePoint(out, e.sweep * k / n), s.points[k])) return null;
    return out;
  }
  function cubic(p, t) {
    const u = 1 - t, w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
    return [w0 * p[0][0] + w1 * p[1][0] + w2 * p[2][0] + w3 * p[3][0], w0 * p[0][1] + w1 * p[1][1] + w2 * p[2][1] + w3 * p[3][1]];
  }
  function bezierPoints(controls, steps) {
    const out = [controls[0]];
    for (let k = 0; k + 3 < controls.length; k += 3) for (let i = 1; i <= steps; i++) out.push(cubic(controls.slice(k, k + 4), i / steps));
    return out;
  }
  function bezier(s) {
    const rel = s?.bezier?.controlPoints, p0 = origin(s);
    if (!p0 || !Array.isArray(rel) || rel.length < 4 || (rel.length - 1) % 3 || !rel.every(point)) return null;
    const steps = (s.points.length - 1) / ((rel.length - 1) / 3);
    if (!Number.isInteger(steps) || steps < 1) return null;
    const controls = rel.map(q => [p0[0] + q[0] - rel[0][0], p0[1] + q[1] - rel[0][1]]);
    return bezierPoints(controls, steps).every((q, k) => near(q, s.points[k])) ? controls : null;
  }
  function arc(s) {
    const g = s?.arc;
    if (!origin(s) || !g || g.kind != null || ![g.x, g.y, g.r, g.start, g.end].every(Number.isFinite) || g.r <= 0) return null;
    const sweep = ((g.end - g.start) % 360 + 360) % 360 || 360, at = a => [g.x + g.r * Math.cos(A.rad(a)), g.y + g.r * Math.sin(A.rad(a))];
    const p = s.points[0], q = s.points.at(-1), from = at(g.start), to = at(g.end), slack = TOL / g.r * 180 / Math.PI;
    if (!(near(from, p) && near(to, q) || near(to, p) && near(from, q))) return null;
    for (const v of s.points) {
      if (!point(v) || Math.abs(Math.hypot(v[0] - g.x, v[1] - g.y) - g.r) > TOL) return null;
      const turn = ((Math.atan2(v[1] - g.y, v[0] - g.x) * 180 / Math.PI - g.start) % 360 + 360) % 360;
      if (turn > sweep + slack && turn < 360 - slack) return null;
    }
    return {x: g.x, y: g.y, r: g.r, start: g.start, end: g.start + sweep};
  }
  function samePoints(flat, points) {
    if (flat.length !== points.length * 2) return false;
    for (let k = 0; k < points.length; k++) if (!points[k] || flat[2 * k] !== points[k][0] || flat[2 * k + 1] !== points[k][1]) return false;
    return true;
  }
  function exact(s) {
    const m = memo.get(s);
    if (m && m.points === s.points && m.ellipse === s.ellipse && m.bezier === s.bezier && m.arc === s.arc && samePoints(m.flat, s.points)) return m.curve;
    const e = ellipse(s), cp = !e && bezier(s), g = !e && !cp && arc(s);
    const curve = e ? {e: {...e, a: e.a.slice(), b: e.b.slice()}} : cp ? {cp} : g ? {g} : null;
    const flat = new Float64Array((s.points?.length || 0) * 2);
    (s.points || []).forEach((p, k) => { flat[2 * k] = p?.[0]; flat[2 * k + 1] = p?.[1]; });
    memo.set(s, {points: s.points, ellipse: s.ellipse, bezier: s.bezier, arc: s.arc, flat, curve});
    return curve;
  }
  function trace(ctx, s) {
    if (!s || (!s.ellipse && !s.bezier && !s.arc) || !Array.isArray(s.points)) return false;
    const curve = exact(s);
    if (!curve) return false;
    const {e, cp, g} = curve;
    ctx.beginPath();
    if (e) {
      ctx.moveTo(...s.points[0]);
      ctx.save(); ctx.transform(e.a[0], e.a[1], e.b[0], e.b[1], e.c[0], e.c[1]); ctx.arc(0, 0, 1, 0, A.rad(e.sweep), e.sweep < 0); ctx.restore();
    } else if (cp) {
      ctx.moveTo(...cp[0]);
      for (let k = 1; k + 2 < cp.length; k += 3) ctx.bezierCurveTo(cp[k][0], cp[k][1], cp[k + 1][0], cp[k + 1][1], cp[k + 2][0], cp[k + 2][1]);
    } else {
      ctx.moveTo(g.x + g.r * Math.cos(A.rad(g.start)), g.y + g.r * Math.sin(A.rad(g.start)));
      ctx.arc(g.x, g.y, g.r, A.rad(g.start), A.rad(g.end), false);
    }
    if (s.closed) ctx.closePath();
    return true;
  }

  const exported = Object.freeze({trace, ellipse, ellipsePoint, bezier, bezierPoints, arc});
  if (globalThis.WaffleSchAppearance) WaffleSchAppearance.registerExt("curves", exported);
  return exported;
})();
