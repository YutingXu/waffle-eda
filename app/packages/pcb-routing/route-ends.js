"use strict";
// Tidies new tracks where they meet pads. The routers aim at pad centres from the ways they found, which leaves a short jog
// in a pad that is a hair off the track's line, and an acute wedge where a second track of the net leaves the same pad.
// Pure model code over WaffleRouter: every change is checked against the design rules.
//
//   tidy(board, defs, ids, {project}) -> [{id, points}]   the tracks (of ids) that can end better, with their new points
globalThis.WaffleRouteEnds = (() => {
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ACUTE = 80;   // degrees: the hint of Messages that names acute copper takes the same
  const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]].map(([x, y]) => [x / Math.hypot(x, y), y / Math.hypot(x, y)]);

  /** The pad of the board that is centred here, on this layer: {least, most} of its sides, or null. */
  function padAt(board, defs, at, layer) {
    for (const item of board.items) for (const pad of item.kind === "pad" ? [item] : item.kind === "part" && Waffle.placedFootprint(defs, item, board)?.pads || []) {
      const part = pad === item ? null : item;
      if (dist(part ? Waffle.world([pad.x, pad.y], part) : [pad.x, pad.y], at) > 1e-3) continue;
      const on = WaffleLayers.padLayer(part, pad);
      if (on === "Multi" || on === layer) return {least: Math.min(pad.w, pad.h), most: Math.max(pad.w, pad.h)};
    }
    return null;
  }
  /** The path without a short jog at its first pad: it begins beside the pad's centre, on the line of its next stretch. */
  function straight(pts, pad, width) {
    if (!pad || pts.length < 3 || dist(pts[0], pts[1]) >= width) return null;
    const [p, a, b] = pts, l = dist(a, b), t = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l / l;
    const q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    return t < 1 && dist(p, q) <= pad.least / 4 ? [q, ...pts.slice(2)] : null;
  }
  /** Other ways out of the first point: straight for `stub`, then to one of the next corners. */
  function ways(pts, stub) {
    const {connector, simplify} = WaffleRouter.core, out = [];
    for (let k = 1; k < Math.min(pts.length, 5); k++) for (const [x, y] of DIRS) {
      const from = [pts[0][0] + x * stub, pts[0][1] + y * stub];
      for (const bend of [false, true]) out.push(simplify([pts[0], ...connector(from, pts[k], "45", bend), ...pts.slice(k + 1)]));
    }
    return out;
  }
  /** Whether two paths leave one point the same way. */
  function along([p, a], other) {
    const [q, b] = dist(p, other[0]) < 1e-3 ? other : other.slice(-2).reverse();
    return dist(p, q) < 1e-3 && ((a[0] - p[0]) * (b[0] - q[0]) + (a[1] - p[1]) * (b[1] - q[1])) / (dist(p, a) * dist(q, b)) > .9998;
  }
  function tidy(board, defs, ids, {project = null} = {}) {
    const R = WaffleRouter, {rulesFor, pathLength, round6, isArcTrack} = R.core, rules = rulesFor(board, {}, project, defs), world = R.world(board, defs, {project}), done = [];
    for (const id of ids) {
      const track = board.items.find(i => i.id === id);
      if (track?.kind !== "track" || !(track.points?.length > 1) || isArcTrack(track)) continue;
      const others = board.items.filter(i => i !== track && i.kind === "track" && i.net === track.net && i.layer === track.layer).map(i => done.find(d => d.id === i.id) ? {...i, ...done.find(d => d.id === i.id)} : i);
      const wedges = points => WaffleLandContours.acuteAngles([{...track, points}], {near: others, limit: ACUTE}).length + others.filter(o => along(points, o.points)).length;
      const clear = points => R.check(world, rules, {...track, points}).ok;
      let pts = track.points;
      for (let end = 0; end < 2; end++) {
        const pad = padAt(board, defs, pts[0], track.layer), line = straight(pts, pad, track.width);
        if (line && clear(line)) pts = line;
        const had = wedges(pts);
        if (had) {
          const stub = Math.max(2 * track.width, pad ? pad.most / 2 + track.width : 0), most = pathLength(pts) + 4 * stub;
          const better = ways(pts, stub).map(points => ({points, wedges: wedges(points), cost: pathLength(points) + points.length * track.width / 2}))
            .filter(w => w.wedges < had && w.cost < most + w.points.length * track.width / 2).sort((a, b) => a.wedges - b.wedges || a.cost - b.cost);
          pts = better.find(w => clear(w.points))?.points || pts;
        }
        pts = pts.slice().reverse();
      }
      if (pts.length !== track.points.length || pts.some((p, i) => dist(p, track.points[i]) > 1e-6)) done.push({id, points: pts.map(p => p.map(v => round6(v) + 0))});
    }
    return done;
  }
  return Object.freeze({tidy});
})();
