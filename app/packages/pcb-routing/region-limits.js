"use strict";
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
// What board regions take away from the routers, as plain shapes. A region uses a substack that may
// lack copper layers of the main stack (WaffleRigidFlex.regionsResolved), and the Flex Via Keepout rule
// keeps vias out of flex regions and away from bends. The routers put these shapes beside their other
// fixed obstacles; the measures are those of the design rule check (rigid-flex.js), so what a router
// accepts passes the Region Layer Availability and Flex Via Keepout checks. The direction of a track at a bend is
// not a limit: bendNote says when a finished route breaks the Bend Line Crossing rule.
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
    if (!cache.has(resolved)) cache.set(resolved, build(resolved, board, defs));
    return cache.get(resolved);
  }

  function build(resolved, board, defs) {
    const copper = globalThis.WaffleStackup.copperLayers(board, defs);
    const index = globalThis.WaffleLayers.index, {inRing, pointSegmentDistanceSquared} = globalThis.WaffleGeometry;
    const {regions, bends} = resolved;
    const lacking = regions.map(r => copper.filter(layer => !r.copperIndex.has(index(layer))));
    // Where no track may run: {layers, region, points}. Two points are the seam between two regions that
    // both lack the layers, GAP short at both ends: a line along it is in neither, and on no copper layer either.
    const tracks = [];
    regions.forEach((r, i) => {
      if (!lacking[i].length) return;
      const points = globalThis.WaffleLandContours.offsetPoly(r.points, -GAP);
      if (points) tracks.push({layers:lacking[i], region:r.name, points});
      for (let j = i + 1; j < regions.length; j++) {
        const layers = lacking[i].filter(layer => lacking[j].includes(layer));
        if (layers.length) for (const [a, b] of globalThis.WaffleRigidFlex.sharedEdges(r.points, regions[j].points)) {
          const k = GAP / Math.hypot(b[0] - a[0], b[1] - a[1]), at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          tracks.push({layers, region:r.name, points:[at(k), at(1 - k)]});
        }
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
    // The first such reason along a path, in its order: a region it crosses lacks `layer`.
    function denialAlong(layer, points) {
      for (const {a, b} of globalThis.WaffleRigidFlex.piecesAlong(board, points, defs) || []) {
        const why = denial(layer, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
        if (why) return why;
      }
      return "";
    }
    // Tracks {net, layer, width, points, arc} that run through a bend zone at an angle the Bend Line Crossing rule does not
    // allow, in words, or "". The routers do not turn a track for a bend, so they say it.
    function bendNote(ask, tracks) {
      const nets = new Set(), bendsOf = new Set();
      let worst = null;
      for (const t of tracks) {
        const points = t.arc ? globalThis.WaffleGeometryCurves.pathPoints(t, .001) : t.points;
        let rule;
        for (const b of bends) {
          if (!(points?.length > 1) || !globalThis.WaffleRigidFlex.misdirected(points, b, 0)) continue;
          const item = {kind:"track", net:t.net || "", layer:t.layer, width:t.width, points};
          rule ??= ask("bendCrossing", globalThis.WaffleRules?.kit?.copperSubject(item, null, "track") ?? item);
          const at = rule && globalThis.WaffleRigidFlex.misdirected(points, b, rule.tolerance);
          if (!at) continue;
          nets.add(item.net); bendsOf.add(b.name);
          if (!(worst?.off >= at.off)) worst = {off:at.off, limit:rule.tolerance};
        }
      }
      if (!worst) return "";
      const one = nets.size === 1;
      return (nets.size === 1 ? [...nets][0] || "The track" : nets.size + " nets") + (one ? " runs" : " run") + " through " + (bendsOf.size === 1 ? globalThis.WaffleRigidFlex.bendLabel([...bendsOf][0]) : bendsOf.size + " bends") +
        " at a wrong angle, " + (one ? "" : "up to ") + worst.off.toFixed(0) + "° from perpendicular (limit " + worst.limit + "°)";
    }
    // Where a via of `net` ending on copper indices lo and hi may not stand: [{points, r, hole, free, why}]. Its
    // land (hole: its hole) keeps r from points, unless the first of `free`, [{points, free}], that it stands in is free (without
    // points: no region). Where regions overlap any may come first: one with other layers has a zone for the hole itself.
    // ask(type, subject) gives the design rule for a subject.
    // drilled: the via of the board, if there is one: it joins nothing on the layers its back-drills take away.
    const sets = new Map();
    function vias(ask, net, lo, hi, drilled) {
      const kit = globalThis.WaffleRules?.kit, item = {kind:"via", layer:"Multi", net:net || ""};
      const rule = ask("flexVias", {...(kit ? kit.copperSubject(item, null, "via") : item), ck:"hole", span:[lo, hi]});
      const banned = !!rule && globalThis.WaffleRigidFlex.bansVias(resolved, rule), keep = rule ? rule.bendKeepout : null;
      const spanned = copper.filter(layer => index(layer) >= lo && index(layer) <= hi), kept = drilled?.backdrill ? spanned.filter(layer => !globalThis.WaffleLayers.backdrillOn(drilled, layer)) : spanned;
      const key = [lo, hi, banned, keep, kept].join("|");
      if (!sets.has(key)) {
        const zones = [];
        // A via joins the layers of the region its centre lies in (WaffleLayers.holeLayers), and it needs two. The land of
        // one beside a region does not hang over it where an end of the layers it joins is missing, and its hole does not
        // cross into a region where it would join others.
        const has = list => regions.map((_, i) => list.filter(layer => !lacking[i].includes(layer))), joined = has(kept), met = has(spanned);
        // `free` of a zone, or null for one that stops no via. A via in no region has the main stack.
        const where = (test, of, main) => {
          const free = regions.map((g, i) => ({points:g.points, free:test(of[i])}));
          if (!resolved.coverage.ok) free.push({points:null, free:test(main)});
          return free.every(g => g.free) ? null : free;
        };
        regions.forEach((r, i) => {
          const missing = spanned.filter(layer => lacking[i].includes(layer)), left = joined[i], {points} = r;
          if (missing.length && left.length < 2) zones.push({points, r:0, hole:false, why:"A via would join fewer than two layers here: board region " + r.name + " has no " + missing.join(", ") + "."});
          else if (missing.length) {
            // (The ends are those it joins in the region it stands in, which may lack an end of the span.)
            const free = where(on => left.includes(on[0]) && left.includes(on.at(-1)), joined, kept);
            const within = free && globalThis.WaffleLandContours.offsetPoly(points, -GAP);
            if (within) zones.push({points:within, r:GAP, hole:false, free, why:"The land of a via would hang over board region " + r.name + ", which has no " + missing.join(", ") + "."});
          }
          const same = where(on => on.join() === met[i].join(), met, spanned);
          if (same) zones.push({points, r:0, hole:true, free:same, why:"The hole of a via would cross into board region " + r.name + ", which has other copper layers."});
          if (banned && r.flex) zones.push({points, r:0, hole:false, why:"The Flex Via Keepout rule allows no vias in flex region " + r.name + "."});
        });
        // GAP more than the rule asks: a stored position is rounded.
        if (keep != null) for (const b of bends) zones.push({points:[b.a, b.b], r:b.width / 2 + keep + GAP, hole:true, why:["The Flex Via Keepout rule keeps vias ", keep, " from bend " + b.name + "."]});
        sets.set(key, zones);
      }
      return sets.get(key);
    }
    function stops(zone, reach, x, y) {
      return distance(zone.points, x, y) < reach && !zone.free?.find(g => !g.points || distance(g.points, x, y) === 0)?.free;
    }
    // Why such a via may not stand at a point: a sentence or its parts (Waffle.units), or "".
    function viaDenial(zones, at, landRadius, holeRadius) {
      return zones.find(z => stops(z, z.r + (z.hole ? holeRadius : landRadius) - CLEAR, at[0], at[1]))?.why || "";
    }
    // Sets the cells of grid {x0, y0, pitch, nx, ny} where such a via may not stand to `value` in mask.
    function stamp(zones, landRadius, holeRadius, {x0, y0, pitch, nx, ny}, mask, value) {
      for (const z of zones) {
        const reach = z.r + (z.hole ? holeRadius : landRadius) - CLEAR, [ax, ay, bx, by] = globalThis.Waffle.bounds(z.points);
        const i1 = Math.min(nx - 1, Math.floor((bx + reach - x0) / pitch)), j1 = Math.min(ny - 1, Math.floor((by + reach - y0) / pitch));
        for (let j = Math.max(0, Math.ceil((ay - reach - y0) / pitch)); j <= j1; j++) for (let i = Math.max(0, Math.ceil((ax - reach - x0) / pitch)); i <= i1; i++)
          if (mask[j * nx + i] !== value && stops(z, reach, x0 + i * pitch, y0 + j * pitch)) mask[j * nx + i] = value;
      }
    }
    return Object.freeze({tracks, denial, denialAlong, bendNote, vias, viaDenial, stamp});
  }
  // bendNote for the tracks among a board's objects.
  function bendNote(board, defs, project, items) {
    const limits = board?.stackup?.bends?.length ? of(board, defs) : null, tracks = limits && items.filter(i => i?.kind === "track" || i?.kind === undefined && i?.points);
    return tracks?.length ? limits.bendNote(globalThis.WaffleRules.resolver(board, {project, defs}), tracks) : "";
  }
  return Object.freeze({GAP, CLEAR, of, bendNote});
})();
