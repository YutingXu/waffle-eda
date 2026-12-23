"use strict";
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
// What board regions take away from the routers, as plain shapes. A region uses a substack that may
// lack copper layers of the main stack (WaffleRigidFlex.regionsResolved), and the Flex Via Keepout rule
// keeps vias out of flex regions and away from bends. The routers put these shapes beside their other
// fixed obstacles; the measures are those of the design rule check (rigid-flex.js), so what a router
// accepts passes the Region Layer Availability and Flex Via Keepout checks.
globalThis.WaffleRegionLimits = (() => {
  // A track's centre line may end on or run along a region's edge, not enter the region. Areas are shrunk
  // by GAP (mm), so a line on the edge is GAP away from them and one that enters is at 0. A centre line
  // keeps CLEAR from every area, whatever the track's width.
  const GAP = 1e-6, CLEAR = GAP / 2;
  const cache = new WeakMap();   // resolved regions -> limits, or null

  // The limits of a board, or null when nothing is limited: no region lacks a layer, is flex or has a bend.
  function of(board, defs) {
    const stack = board?.stackup;
    if (!stack?.regions?.length && !stack?.bends?.length) return null;
    const resolved = globalThis.WaffleStackup.regionsResolved(board, defs);
    if (!cache.has(resolved)) cache.set(resolved, build(resolved, globalThis.WaffleStackup.copperLayers(board, defs)));
    return cache.get(resolved);
  }

  // The stretches two region outlines share, shortened by GAP at both ends.
  function seams(P, Q) {
    const out = [];
    for (let i = 0; i < P.length; i++) {
      const a = P[i], b = P[(i + 1) % P.length], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!(length > GAP)) continue;
      const ux = (b[0] - a[0]) / length, uy = (b[1] - a[1]) / length;
      const along = p => (p[0] - a[0]) * ux + (p[1] - a[1]) * uy, off = p => Math.abs((p[1] - a[1]) * ux - (p[0] - a[0]) * uy);
      for (let j = 0; j < Q.length; j++) {
        const c = Q[j], d = Q[(j + 1) % Q.length];
        if (off(c) > GAP || off(d) > GAP) continue;
        const from = Math.max(0, Math.min(along(c), along(d))) + GAP, to = Math.min(length, Math.max(along(c), along(d))) - GAP;
        if (to > from) out.push([[a[0] + ux * from, a[1] + uy * from], [a[0] + ux * to, a[1] + uy * to]]);
      }
    }
    return out;
  }

  function build(resolved, copper) {
    const index = globalThis.WafflePCBAppearance.index, {inRing, pointSegmentDistanceSquared} = globalThis.WaffleGeometry;
    const {regions, bends} = resolved;
    const lacking = regions.map(r => copper.filter(layer => !r.copperIndex.has(index(layer))));
    // Where no track may run: {layers, region, points}. Two points are the seam between two regions that
    // both lack the layers: a line along it is in neither, and on no copper layer either.
    const tracks = [];
    regions.forEach((r, i) => {
      if (!lacking[i].length) return;
      const points = globalThis.WaffleLandContours.offsetPoly(r.points, -GAP);
      if (points) tracks.push({layers:lacking[i], region:r.name, points});
      for (let j = i + 1; j < regions.length; j++) {
        const layers = lacking[i].filter(layer => lacking[j].includes(layer));
        if (layers.length) for (const points of seams(r.points, regions[j].points)) tracks.push({layers, region:r.name, points});
      }
    });
    if (!tracks.length && !bends.length && !regions.some(r => r.flex)) return null;

    function distance(points, x, y) {
      if (points.length > 2 && inRing([x, y], points)) return 0;
      let best = Infinity;
      for (let i = points.length > 2 ? 0 : 1, j = i ? 0 : points.length - 1; i < points.length; j = i++)
        best = Math.min(best, pointSegmentDistanceSquared(x, y, ...points[j], ...points[i]));
      return Math.sqrt(best);
    }
    // Why a track on `layer` may not be at a point: a sentence, or "".
    function denial(layer, at) {
      const area = tracks.find(t => t.points.length > 2 && t.layers.includes(layer) && distance(t.points, at[0], at[1]) < CLEAR);
      return area ? "Layer " + layer + " does not exist in board region " + area.region + "." : "";
    }
    // Where a via of `net` ending on copper indices lo and hi may not stand: [{points, r, hole, why}]. Its
    // land (hole: its hole) keeps r from points. ask(type, subject) gives the design rule for a subject.
    const sets = new Map();
    function vias(ask, net, lo, hi) {
      const kit = globalThis.WaffleRules?.kit, item = {kind:"via", layer:"Multi", net:net || ""};
      const rule = ask("flexVias", {...(kit ? kit.copperSubject(item, null, "via") : item), ck:"hole", span:[lo, hi]});
      const banned = !!rule && globalThis.WaffleRigidFlex.bansVias(resolved, rule), keep = rule ? rule.bendKeepout : null;
      const key = [lo, hi, banned, keep].join("|");
      if (!sets.has(key)) {
        const spanned = copper.filter(layer => index(layer) >= lo && index(layer) <= hi), ends = [spanned[0], spanned.at(-1)], zones = [];
        regions.forEach((r, i) => {
          const missing = ends.find(layer => lacking[i].includes(layer));
          if (missing) zones.push({points:r.points, r:0, hole:false, why:"A via cannot end on " + missing + " here: board region " + r.name + " has no such layer."});
          else if (banned && r.flex) zones.push({points:r.points, r:0, hole:false, why:"The Flex Via Keepout rule allows no vias in flex region " + r.name + "."});
        });
        // GAP more than the rule asks: a stored position is rounded.
        if (keep != null) for (const b of bends) zones.push({points:[b.a, b.b], r:b.width / 2 + keep + GAP, hole:true, why:"The Flex Via Keepout rule keeps vias " + keep + " mm from bend " + b.name + "."});
        sets.set(key, zones);
      }
      return sets.get(key);
    }
    // Why such a via may not stand at a point: a sentence, or "".
    function viaDenial(zones, at, landRadius, holeRadius) {
      return zones.find(z => distance(z.points, at[0], at[1]) < z.r + (z.hole ? holeRadius : landRadius) - CLEAR)?.why || "";
    }
    // Sets the cells of grid {x0, y0, pitch, nx, ny} where such a via may not stand to `value` in mask.
    function stamp(zones, landRadius, holeRadius, {x0, y0, pitch, nx, ny}, mask, value) {
      for (const z of zones) {
        const reach = z.r + (z.hole ? holeRadius : landRadius) - CLEAR, [ax, ay, bx, by] = globalThis.Waffle.bounds(z.points);
        const i1 = Math.min(nx - 1, Math.floor((bx + reach - x0) / pitch)), j1 = Math.min(ny - 1, Math.floor((by + reach - y0) / pitch));
        for (let j = Math.max(0, Math.ceil((ay - reach - y0) / pitch)); j <= j1; j++) for (let i = Math.max(0, Math.ceil((ax - reach - x0) / pitch)); i <= i1; i++)
          if (mask[j * nx + i] !== value && distance(z.points, x0 + i * pitch, y0 + j * pitch) < reach) mask[j * nx + i] = value;
      }
    }
    return Object.freeze({tracks, denial, vias, viaDenial, stamp});
  }
  return Object.freeze({GAP, CLEAR, of});
})();
