"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Flex routing and flex construction checks (rule types flexRouting and flexBuild in
// rules.js), and what the regions leave of the holes (flexLayers). WaffleRules.drc calls drc() on flex and
// rigid-flex boards, after the rigid-flex checks in rigid-flex.js (layer availability of other copper, vias in flex,
// bend keepouts, bend crossing, bend radius, hatched copper, stiffener placement).
//
// flexLayers: a hole meets the copper of the region its centre lies in (WaffleLayers.holeLayers).
//   - that leaves a via two layers to join, and a plated pad one to be on;
//   - the land of a via does not hang over another region that lacks an end of them;
//   - one drill makes one barrel: a plated hole does not cross into a region with other copper layers,
//     whatever rule lets it be in flex.
// flexRouting {requireTeardrops, staggerLayers, minStackRun, bendTermination}
//   - a track that meets a pad or via inside a flex region has a teardrop there (teardrops.js
//     tags: teardropTrack + teardropAnchor), unless the track is as wide as the land;
//   - tracks on different copper layers of a flex region are staggered: copper stacked over
//     copper for more than minStackRun mm makes an I-beam that cracks when flexed (warning).
//     Stretches that follow one another add up, whether of one track or of several;
//   - no track starts, ends or changes width inside a bend zone (warning).
// flexBuild {transition, stiffenerGap, coverlayExpansion, minWeb}
//   - a bend zone keeps `transition` mm from every rigid region (the rigid-flex interface);
//   - stiffeners stay `stiffenerGap` mm clear of bend zones;
//   - bend zones do not overlap, and every bend line runs across the flex to an edge, slot or cutout;
//   - openings leave a region at least a quarter of its coverlay (warning);
//   - coverlay webs between neighbouring pad openings (pads grown by coverlayExpansion) are at
//     least minWeb wide, or the openings touch and can be ganged into one (warning).
//
// The defaults are common flex-fabricator design guidance (about 1.5 mm from bend to rigid
// edge, 0.25 mm minimum coverlay web, 0.1 mm coverlay opening growth); the rule fields
// override them.
globalThis.WaffleFlexDRC = (() => {
  const EPS = 1e-6, DEG = Math.PI / 180;
  const RF = () => globalThis.WaffleRigidFlex;
  const layerKey = i => i === 0 ? "Top" : i === 127 ? "Bottom" : "Inner " + i;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const pointBox = (p, r = 0) => [p[0] - r, p[1] - r, p[0] + r, p[1] + r];

  // ---------------------------------------------------------------- flexRouting
  // Is point p on a shape (a core: a point, a segment or a polygon, grown by reach), or on a copper feature of the board (rules.js) or within r of it?
  function onShape(p, core, reach) {
    const {pointSegmentDistance:far} = globalThis.WaffleGeometry, n = core.length;
    if (n < 3) return far(p, core[0], core[n - 1]) <= reach;
    if (RF().geometry.inside(p, core)) return true;
    for (let i = 0, j = n - 1; i < n; j = i++) if (far(p, core[j], core[i]) <= reach) return true;
    return false;
  }
  function covers(f, p, r = 0) {
    const b = f.box, m = r + 2 * EPS;
    if (p[0] < b[0] - m || p[0] > b[2] + m || p[1] < b[1] - m || p[1] > b[3] + m) return false;
    if (f.regions?.some(g => RF().geometry.inside(p, g.outer) && !g.holes.some(h => RF().geometry.inside(p, h)))) return true;
    return f.pieces ? f.pieces.some(q => onShape(p, q.core, q.radius + r + EPS)) : onShape(p, f.core, f.radius + r + EPS);
  }
  const onLayer = (f, li) => f.span[0] <= li && li <= f.span[1], oneNet = (a, b) => !a.net || !b.net || a.net === b.net;
  // Where a path that starts on a land leaves it: the point, the direction and the straight run left there; null when it never does.
  function leaves(points, land) {
    const n = points.findIndex(p => !covers(land, p));
    if (n < 1) return null;
    let a = points[n - 1], b = points[n];
    const end = b, len = dist(a, b), u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    while (dist(a, b) > 1e-5) {const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; if (covers(land, m)) a = m; else b = m;}
    return {at:b, u, run:dist(b, end)};
  }
  // A joint has its teardrop when a teardrop of the net lies on it, or other copper of the net on both sides of the
  // track just past the land. The Teardrops tool makes none on a track wider than TAPER of the land: it needs none.
  const PAST = 0.03, BESIDE = 0.01, TAPER = 0.855;
  function teardrops(R, {geo, first, flag, pairs}) {
    const flexAt = p => {const g = R.regionAt(p); return g?.flex ? g : null;}, {box, boxesMeet} = RF().geometry, joints = [], told = new Map(), on = [];
    // (The wall of a drill without a land takes no teardrop.)
    const landed = (f, g) => !f.wall || f.kind === "via" && g.copperIndex.has(f.span[0]) && WaffleResolvedLand.geometry(f.item, layerKey(f.span[0])) !== null;
    const lands = geo.copper.filter(f => { const g = (f.kind === "pad" || f.kind === "via") && flexAt(f.at); return g && landed(f, g); });
    if (!lands.length) return;
    // The lands by place, at most 64 cells across the largest: most track ends lie on none.
    const grid = globalThis.WaffleGeometry.boxGrid(lands.reduce((m, {box:b}) => Math.max(m, (b[2] - b[0]) / 64, (b[3] - b[1]) / 64), 0.5));
    lands.forEach(({box:b}, k) => grid.insert(k, b[0], b[1], b[2], b[3]));
    for (const t of geo.tracks) {
      if (t.points.length < 2 || !t.span || t.span[0] !== t.span[1]) continue;
      for (let n = 0; n < 2; n++) {
        const last = n === 1, end = last ? t.points.at(-1) : t.points[0];
        on.length = 0;
        grid.query(end[0] - EPS, end[1] - EPS, end[0] + EPS, end[1] + EPS, k => {
          const land = lands[k], size = land.kind === "via" ? 2 * land.radius : Math.min(land.item.w, land.item.h);
          if (t.width < TAPER * size && onLayer(land, t.span[0]) && oneNet(t, land) && covers(land, end)) on.push(k);
        });
        if (!on.length || !first("flexRouting", t)?.requireTeardrops) continue;
        const points = last ? [...t.points].reverse() : t.points;
        for (const k of on.sort((p, q) => p - q)) {
          const land = lands[k], j = leaves(points, land);
          if (!j) continue;
          const past = [j.at[0] + j.u[0] * PAST, j.at[1] + j.u[1] * PAST], h = t.width / 2 + BESIDE;
          joints.push({...j, t, land, points, sides:[h, -h].map(k => [past[0] - j.u[1] * k, past[1] + j.u[0] * k]), box:pointBox(past, h)});
        }
      }
    }
    if (!joints.length) return;
    // The copper that can widen a joint: of a net or an object that has one, on the layer of one, near them.
    const nets = new Set(joints.map(j => j.t.net)), objs = new Set(joints.map(j => j.land.obj)), layers = [...new Set(joints.map(j => j.t.span[0]))], all = box(joints.flatMap(j => [[j.box[0], j.box[1]], [j.box[2], j.box[3]]]));
    const near = geo.copper.filter(f => (nets.has(f.net) || objs.has(f.obj)) && boxesMeet(f.box, all) && layers.some(l => onLayer(f, l)));
    pairs(joints.concat(near), 0, (j, f) => {
      if (j.sides.length && f.obj !== j.t.obj && onLayer(f, j.t.span[0]) && (f.net === j.t.net || f.obj === j.land.obj)) j.sides = f.teardrop && covers(f, j.at) ? [] : j.sides.filter(p => !covers(f, p));
    }, joints.length);
    for (const {t, land, points, at, u, sides} of joints) {
      if (!sides.length) continue;
      // Tracks over one another leave a land by one joint.
      const others = told.get(land) || told.set(land, []).get(land);
      if (others.some(o => o.layer === t.span[0] && dist(o.at, at) < 0.01 && o.u[0] * u[0] + o.u[1] * u[1] > 0.99)) continue;
      const n = others.filter(o => o.t === t).length, g = flexAt(land.at), via = land.kind === "via";
      others.push({at, u, t, layer:t.span[0]});
      flag(first("flexRouting", t), {id:t.id, check:"teardrop", also:[land.id], place:(via ? "" : Waffle.inFootprint(land)) + (n ? "#" + n : ""), was:land.at,
        title:t.label + " at " + (via ? "Via" : "Pad " + (land.parent ? (land.parent.ref || land.parent.id) + "-" + land.item.number : land.item.number || land.id)) + " in " + g.name,
        detail:"Warning: no teardrop where the track leaves the " + (via ? "via" : "pad") + " in flex region " + g.name + "; " + remedy(t, land, points), at, severity:"warning", warning:true});
    }
  }
  // What to do about a missing teardrop: the tool draws none on an arc, beside the middle of a land, or on a piece
  // of track that ends right after it (teardrops.js shape).
  function remedy(t, land, points) {
    const LC = globalThis.WaffleLandContours, axis = land.kind === "via" ? {axis:[land.at, land.at], r:land.radius} : WaffleResolvedLand.spine(land.item, land.parent);
    if (globalThis.Waffle.pathArc?.(t.item)) return "leave it by a straight piece, then add one (Tools › Teardrops…)";
    const j = axis && LC.taper(axis, points);
    if (!j || t.width >= TAPER * 2 * j.r) return "leave it nearer its middle, then add one (Tools › Teardrops…)";
    if (j.room - j.edge < t.width / 2) return "the track bends too soon after it. Make that piece longer, then add one (Tools › Teardrops…)";
    return "add one (Tools › Teardrops…)";
  }
  // Track ends and width changes inside bend zones. The strip goes on where other copper of the net touches the
  // end: a track of the same width, one it branches from, a pad, a via or an area.
  function bendEnds(R, {geo, paths, first, flag, pairs}) {
    const {inside, box, boxesMeet} = RF().geometry, stops = [], zones = R.bends.map(b => box(b.zone));
    for (const t of paths) {
      if (!zones.some(z => boxesMeet(t.box, z))) continue;
      const a = t.points[0], b = t.points.at(-1);
      if (t.of.span[0] !== t.of.span[1] || dist(a, b) < EPS) continue;
      [a, b].forEach((at, end) => {const bend = R.bends.find(b => inside(at, b.zone)); if (bend) stops.push({t, end, at, bend, box:pointBox(at, t.width / 2), met:[], goesOn:false});});
    }
    if (!stops.length) return;
    pairs(stops, EPS, (p, q) => {
      if (p.t === q.t || p.t.of.span[0] !== q.t.of.span[0] || !oneNet(p.t.of, q.t.of) || dist(p.at, q.at) > Math.max(p.t.width, q.t.width) / 2 + EPS) return;
      p.met.push(q); q.met.push(p);
    });
    const same = (a, b) => Math.abs(a.t.width - b.t.width) < EPS;
    for (const p of stops) p.goesOn = p.met.some((q, i) => same(p, q) || p.met.some((o, k) => k > i && same(o, q)));
    pairs(stops.concat(geo.copper.filter(f => zones.some(z => boxesMeet(f.box, z)))), EPS, (p, f) => {
      if (!p.goesOn && f.obj !== p.t.of.obj && !p.met.some(q => q.t.of.obj === f.obj) && onLayer(f, p.t.of.span[0]) && oneNet(f, p.t.of) && covers(f, p.at, p.t.width / 2)) p.goesOn = true;
    }, stops.length);
    for (const p of stops) {
      // A width change is told once, on the narrower track.
      if (p.goesOn || p.met.some(q => !q.goesOn && q.t.width < p.t.width)) continue;
      const {t:{of:t}, at, end, bend:b, met} = p, r = first("flexRouting", t);
      if (r?.bendTermination) flag(r, {id:t.id, check:met.length ? "width" : "end", also:[b.id, ...met.map(q => q.t.of.id).sort()], place:end + "|" + Waffle.inFootprint(t), title:t.label + " in " + b.name,
        detail:"Warning: track " + (met.length ? "changes width" : "ends") + " inside the bend zone of " + b.name + "; keep tracks continuous and of one width through bends", at, severity:"warning", warning:true});
    }
  }
  function routing(R, api) {
    if (!R.regions.some(g => g.flex)) return;
    if (api.stackNets !== null) stacks(R, api);
    if (api.stackNets) return;
    teardrops(R, api);
    if (R.bends.length) bendEnds(R, api);
  }
  // Copper stacked across flex copper layers (I-beam). A run is the stretch where one segment lies on another of
  // a different layer, within 20° of parallel; runs of the same layers and nets that meet are one stack.
  // Copper inside a footprint is the part's own and not a trace to move, so it is not counted.
  // api.stackNets: a set of nets, to measure the stacks of only those.
  function stacks(R, {paths, first, most, flag, pairs, stackNets}) {
    const {cuts, boxesMeet, segSegDist} = RF().geometry, regs = R.regions.filter(g => g.flex), segs = [], layers = new Set(), PARALLEL = Math.cos(20 * DEG);
    for (const {of:t, points, width, box} of paths) {
      if (t.parent || t.span[0] !== t.span[1] || !regs.some(g => boxesMeet(box, g.box))) continue;
      const r = first("flexRouting", t);
      if (!r?.staggerLayers) continue;
      layers.add(t.span[0]);
      for (let n = 1; n < points.length; n++) {
        const a = points[n - 1], b = points[n], len = dist(a, b), h = width / 2;
        if (len > EPS) segs.push({t, r, a, len, ux:(b[0] - a[0]) / len, uy:(b[1] - a[1]) / len, layer:t.span[0], k:segs.length, w:width,
          box:[Math.min(a[0], b[0]) - h, Math.min(a[1], b[1]) - h, Math.max(a[0], b[0]) + h, Math.max(a[1], b[1]) + h]});
      }
    }
    if (layers.size < 2) return;
    const runs = [];
    pairs(segs, 0, (p, q) => {
      if (p.layer === q.layer) return;
      const turn = p.ux * q.ux + p.uy * q.uy;
      if (Math.abs(turn) < PARALLEL || stackNets && !stackNets.has(p.t.net) && !stackNets.has(q.t.net)) return;
      if (p.layer > q.layer) [p, q] = [q, p];
      // Along p, the other's centre line is at offset + slope * s, and lies on p while closer than half of both widths.
      const x = q.a[0] - p.a[0], y = q.a[1] - p.a[1], reach = (p.w + q.w) / 2 - EPS;
      const from = x * p.ux + y * p.uy, slope = (p.ux * q.uy - p.uy * q.ux) / turn, offset = p.ux * y - p.uy * x - slope * from, to = from + turn * q.len;
      let lo = Math.max(0, Math.min(from, to)), hi = Math.min(p.len, Math.max(from, to));
      if (Math.abs(slope) < 1e-12) {if (Math.abs(offset) >= reach) return;}
      else {const s = (-reach - offset) / slope, e = (reach - offset) / slope; lo = Math.max(lo, Math.min(s, e)); hi = Math.min(hi, Math.max(s, e));}
      if (!(hi - lo > EPS)) return;
      const at = s => [p.a[0] + p.ux * s, p.a[1] + p.uy * s], P = at(lo), Q = at(hi), box = [Math.min(P[0], Q[0]), Math.min(P[1], Q[1]), Math.max(P[0], Q[0]), Math.max(P[1], Q[1])];
      for (const g of regs) {
        if (!boxesMeet(box, g.box)) continue;
        const ts = cuts(P, Q, g.points).sort((x, y) => x - y);
        for (let n = 1; n < ts.length; n++) {
          const s = lo + (hi - lo) * ts[n - 1], e = lo + (hi - lo) * ts[n], a = at(s), b = at(e);
          if (e - s > EPS && R.regionAt([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]) === g) runs.push({p, q, g, s, e, core:[a, b], reach,
            box:[Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]});
        }
      }
    });
    if (!runs.length) return;
    // In board order, so that a check of a part of the board adds the same numbers and names the same tracks.
    runs.sort((a, b) => a.p.k - b.p.k || a.s - b.s || a.q.k - b.q.k);
    const sets = globalThis.WaffleGeometry.unionFind();
    runs.forEach(run => {run.set = sets.add();});
    pairs(runs, runs.reduce((m, r) => Math.max(m, r.reach), 0), (a, b) => {
      if (a.p.layer === b.p.layer && a.q.layer === b.q.layer && a.p.t.net === b.p.t.net && a.q.t.net === b.q.t.net && segSegDist(...a.core, ...b.core) <= Math.max(a.reach, b.reach)) sets.union(a.set, b.set);
    });
    const found = new Map();
    for (const run of runs) {
      const k = sets.find(run.set), f = found.get(k);
      if (!f) {found.set(k, {length:run.e - run.s, seg:run.p, end:run.e, r:run.p.r.minStackRun <= run.q.r.minStackRun ? run.p.r : run.q.r, runs:[run]}); continue;}
      // Two tracks over one stretch of p count once.
      if (f.seg !== run.p) {f.seg = run.p; f.end = -Infinity;}
      f.length += Math.max(0, run.e - Math.max(run.s, f.end)); f.end = Math.max(f.end, run.e);
      for (const {r} of [run.p, run.q]) if (r.minStackRun < f.r.minStackRun) f.r = r;
      f.runs.push(run);
    }
    const name = l => globalThis.WaffleRules?.layerLabel?.(layerKey(l)) || layerKey(l);
    const told = [];
    for (const {length, r, runs:list} of found.values()) {
      if (!(length > most(r.minStackRun, EPS) + EPS)) continue;
      const {p, q, g, core:[a, b]} = list[list.length >> 1];
      told.push({r, length, p, q, g, a, b, place:[p.layer, q.layer, g.id].join("|")});
    }
    // Two stacks of the same two tracks are known by where they are.
    const twinKey = x => x.p.t.id + "\u0001" + x.q.t.id + "\u0001" + x.place, twinCount = new Map();
    for (const x of told) { const k = twinKey(x); twinCount.set(k, (twinCount.get(k) || 0) + 1); }
    for (const x of told) {
      const {r, length, p, q, g, a, b, place} = x, at = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      flag(r, {id:p.t.id, otherId:q.t.id, check:"stack", also:R.saved([g.id]), place:place + (twinCount.get(twinKey(x)) > 1 ? "|" + at.map(v => v.toFixed(3)) : ""), measured:{actual:length, required:r.minStackRun, limit:"max"}, subject:{nets:[p.t.net, q.t.net]}, title:p.t.label + " over " + q.t.label + " in " + g.name, detail:["Warning: copper stacked on " + name(p.layer) + " and " + name(q.layer) + " for ", Waffle.units.length(length, 2, "0"), " in flex region " + g.name + " (I-beam); stagger the traces"], at, severity:"warning", warning:true});
    }
  }

  // ---------------------------------------------------------------- flexBuild
  function build(doc, defs, R, api) {
    const {first, least, flag, pairs} = api, G = RF().geometry, r = first("flexBuild", {net:"", span:[0, 127]});
    if (!r) return;
    if (api.coverlayLeft) return coverlay(doc, defs, R, api, r);
    const {bendLabel, nearestSpot} = RF(), rigid = R.regions.filter(g => !g.flex), cutouts = R.bends.length ? RF().cutouts(doc) : [];
    const warning = {severity:"warning", warning:true};
    for (const b of R.bends) {
      if (!b.region) continue;
      const reg = R.regions.find(g => g.id === b.region), say = (check, o, v) => flag(r, {id:b.id, check, also:R.saved([o.id]), place:o.id, title:bendLabel(b.name), ...v});
      // To fold, the bend line runs on until the flex ends: at the board's edge, a slot or a cutout.
      const d = b.axis.direction, e = 0.05, stuck = [[b.a, -e], [b.b, e]].map(([p, k]) => ({at:p, p:[p[0] + d[0] * k, p[1] + d[1] * k]})).map(({at, p}) => ({at, g:cutouts.some(h => G.inside(p, h)) ? null : R.regionAt(p)}));
      if (reg.flex) stuck.forEach(({at, g}, end) => {if (g?.flex) say("line", g, {place:g.id + "|" + end, detail:"Bend line ends inside flex region " + g.name + "; extend it across the region so it can fold", at});});
      // Distance from the bend zone to rigid regions.
      if (reg.flex && r.transition > 0) for (const g of rigid) {
        if (!G.boxesMeet(G.box(b.zone), g.box, r.transition)) continue;
        const gap = G.gap(b.zone, g.points);
        if (gap < least(r.transition, EPS) - EPS) say("transition", g, {title:bendLabel(b.name) + " near " + g.name, what:"Bend zone to rigid region", actual:Math.max(0, gap), required:r.transition, limit:"min", at:nearestSpot(b.a, b.b, g.points)});
      }
      // Stiffeners clear of the bend zone.
      for (const g of R.stiffeners) {
        if (!G.boxesMeet(G.box(b.zone), g.box, r.stiffenerGap)) continue;
        const gap = G.gap(b.zone, g.points);
        if (gap < least(r.stiffenerGap, EPS) - EPS && (gap > 0 || G.areaOverlap(b.zone, g.points))) say("stiffener", g, {place:g.id + "|" + g.side, title:bendLabel(b.name) + " near stiffener of " + g.name, what:"Bend zone to stiffener", actual:Math.max(0, gap), required:r.stiffenerGap, limit:"min", at:nearestSpot(b.a, b.b, g.points)});
      }
    }
    // Overlapping bend zones.
    for (let i = 0; i < R.bends.length; i++) for (let j = i + 1; j < R.bends.length; j++) {
      const p = R.bends[i], q = R.bends[j], names = [p.name, q.name];
      if (p.width > 0 && q.width > 0 && G.convexOverlap(p.zone, q.zone) && G.areaOverlap(p.zone, q.zone)) flag(r, {id:q.id, check:"overlap", also:[p.id],
        title:names.some(n => bendLabel(n) === n) ? names.map(bendLabel).join(" and ") : "Bends " + names.join(" and "), detail:"Bend zones overlap; separate the bend lines so each zone folds on its own", at:nearestSpot(q.a, q.b, p.zone)});
    }
    // The flex part of a rigid-flex board runs on through its rigid parts, so what lies between two copper layers
    // that follow each other in the flex lies between them there too.
    const seen = new Set(), told = new Set(), named = k => globalThis.WaffleRules?.layerLabel?.(k) || k;
    for (const g of R.regions) if (g.flex && !seen.has(g.stack)) {
      seen.add(g.stack);
      for (let n = 1; n < g.copper.length; n++) {
        const ends = [g.copper[n - 1], g.copper[n]], between = s => {const [i, j] = ends.map(k => s.layers.findIndex(l => l.key === k)); return i >= 0 && j > i ? s.layers.slice(i + 1, j) : null;};
        const own = between(g), thick = list => list.reduce((sum, l) => sum + l.thickness, 0);
        for (const s of rigid) {
          const pairKey = [s.stack, ...ends].join("|"), there = told.has(pairKey) ? null : between(s), copper = there?.filter(l => s.copper.includes(l.key)).length;
          if (!there || !copper && Math.abs(thick(there) - thick(own)) <= Math.max(0.01, 0.1 * thick(own))) continue;
          const pair = ends.map(named).join(" and ");
          told.add(pairKey);
          flag(r, {id:R.saved([g.id])[0], check:"stackup", also:R.saved([s.id]), place:[copper ? "copper" : "gap", g.stack, pairKey].join("|"), title:"Stack " + g.stackName + ": " + pair,
            detail:"Warning: " + (copper ? "these layers are not neighbours in the rigid part; it has " + copper + " copper layer" + (copper === 1 ? "" : "s") + " between them. Give the flex neighbouring layers" :
              "the flex has " + (thick(own) * 1000).toFixed(0) + " µm between these layers and the rigid part " + (thick(there) * 1000).toFixed(0) + " µm. Make them equal"), at:g.points[0], ...warning,
            measured:copper ? {actual:copper, required:0, limit:"max", unit:"layers"} : {actual:Math.abs(thick(there) - thick(own)), required:Math.max(0.01, 0.1 * thick(own)), limit:"max"}});
          break;
        }
      }
    }
    coverlay(doc, defs, R, api, r);
  }
  // What the openings leave of the coverlay, and the webs between them.
  function coverlay(doc, defs, R, api, r) {
    const {least, flag, pairs} = api, G = RF().geometry, warning = {severity:"warning", warning:true};
    for (const side of ["Top", "Bottom"]) {
      const all = RF().coverlayOpenings(doc, defs, side, {expansion:r.coverlayExpansion});
      if (all.length && api.coverlayLeft !== false) for (const g of R.regions) {
        const left = g.coverlay[side] ? RF().bareCoverlay(g, all) : null, percent = Math.round(left * 100);
        if (left != null) flag(r, {id:R.saved([g.id])[0], check:"coverlay", place:g.id + "|" + side, measured:{actual:percent, required:25, limit:"min", unit:"%"}, title:"Coverlay on " + g.name + " (" + side + ")", detail:"Warning: the openings leave " + percent + "% of the coverlay; make the shapes on the solder mask layer or the pads smaller, or take the coverlay out of the region's stack", at:g.points[0], ...warning});
      }
      if (!(r.minWeb > 0) || api.coverlayLeft) continue;
      const open = all.filter(o => o.region.flex).map((o, k) => ({...o, k, box:G.box(o.poly)})), twins = new Map();
      // Openings of one object and name are counted.
      for (const o of open) {const key = o.id + "|" + o.label, n = (twins.get(key) || 0) + 1; twins.set(key, n); o.place = o.label + (n > 1 ? "#" + n : "");}
      const drawn = open.filter(o => o.drawn), covers = (o, p) => o !== p && G.boxesMeet(o.box, p.box) && G.areaOverlap(o.poly, p.poly);
      const drawnSpatial = drawn.length > 16 && globalThis.WaffleSpatial ? globalThis.WaffleSpatial.create(drawn, o => o.box, 2) : null;
      pairs(open, r.minWeb, (a, b) => {
        const gap = G.gap(a.poly, b.poly), [p, q] = a.k < b.k ? [a, b] : [b, a];
        // Pads under one drawn opening share it.
        const cands = drawnSpatial ? drawnSpatial.query(p.box) : drawn;
        if (!(gap > EPS && gap < least(r.minWeb, EPS) - EPS) || cands.some(o => covers(o, p) && covers(o, q))) return;
        flag(r, {id:p.id, otherId:q.id, check:"web", also:R.saved([p.region.id]), place:[side, p.place, q.place].join("|"), measured:{actual:gap, required:r.minWeb, limit:"min"}, title:"Coverlay web " + p.label + " – " + q.label + " (" + side + ")", detail:["Warning: ", Waffle.units.length(gap, 3, "0"), " of coverlay between the openings in " + p.region.name + " (minimum ", r.minWeb, "); space the pads or gang the openings"],
          at:[(p.at[0] + q.at[0]) / 2, (p.at[1] + q.at[1]) / 2], ...warning, subject:globalThis.WaffleRules.kit.subjectNets(p, q)});
      });
    }
  }

  // Called by WaffleRules.drc on a flex board with {model (its resolved regions), geo, active(type), first(type, o),
  // flag(rule, v), paths (copperPaths), pairs, stackNets, coverlayLeft}. stackNets: a set of nets checks the stacks of those alone, null checks all but stacks.
  // coverlayLeft, of flexBuild: true checks only how much coverlay the openings leave, which takes every opening; false all but that.
  // ---------------------------------------------------------------- flexLayers, of holes
  function holes(doc, defs, R, api) {
    const {geo, first, flag} = api, {segSegDist, boxesMeet, meets, circleIn} = RF().geometry, S = globalThis.WaffleStackup, index = S.copperIndex, all = S.copperLayers(doc, defs);
    const missing = R.regions.filter(g => g.copperIndex.size < all.length), place = h => Waffle.inFootprint(h), label = i => globalThis.WaffleRules.layerLabel(layerKey(i));
    if (!missing.length) return;
    const boardVias = new Set(geo.vias.map(v => v.item)), plated = h => h.what !== "Pad" || h.plated;
    const met = (g, [a, b]) => (g?.copper ?? all).filter(k => index(k) >= a && index(k) <= b);
    // Whether a hole or land (a core about its place, a radius) that reaches g has nothing in it: `at`, the region that holds
    // the place, comes before g where they overlap, and the whole shape stays in it.
    const covers = (at, g, core, r) => !!at && R.ranked.indexOf(at) < R.ranked.indexOf(g) &&
      at.points.every((p, i) => segSegDist(core[0], core.at(-1), p, at.points[(i + 1) % at.points.length]) > r - EPS);
    const tell = (h, check, g, at, title, detail) => {
      const r = first("flexLayers", h);
      if (r) flag(r, {id:h.id, check, also:R.saved([g.id]), place:g.id + "|" + at, title, detail, at:h.at});
    };
    // A pad drawn on one copper layer has its land there alone, plated or not.
    const lost = new Set();
    for (const h of geo.holes) if (h.what === "Pad") {
      const layer = WaffleLayers.keyed(WaffleLayers.padLayer(h.parent, h.item)), at = R.regionAt(h.at), land = index(layer) >= 0 && missing.includes(at) && !at.copper.includes(layer) && WaffleResolvedLand.geometry(h.item, layer);
      if (!land || land.holeOnly || WaffleResolvedLand.taken(h.item, land)) continue;
      lost.add(h);
      tell(h, "hole", at, layer + place(h), h.label + " in " + at.name, "Layer " + label(index(layer)) + " does not exist in region " + at.name + " (" + at.stackName + ")");
    }
    for (const v of [...geo.vias, ...geo.holes.filter(h => plated(h) && !boardVias.has(h.item) && !lost.has(h))]) {
      const own = boardVias.has(v.item), via = own || v.what === "Via", at = R.regionAt(v.at), span = own ? WaffleLayers.copperSpan(v.item) || [0, 127] : v.span;
      const joined = met(at, span).filter(k => !WaffleLayers.backdrillOn(v.item, k));
      if (missing.includes(at) && met(at, span).length < met(null, span).length && joined.length < (via ? 2 : 1)) {
        tell(v, via ? "via" : "hole", at, joined + place(v), v.label + " in " + at.name,
          (via ? "Via" : "Plated hole") + (joined.length ? " joins no other layer than " + label(index(joined[0])) : " meets no copper layer") + " in region " + at.name);
        continue;
      }
      if (!own || !joined.length) continue;
      const rad = (v.item.diameter > 0 ? v.item.diameter : 0) / 2, ends = [joined[0], joined.at(-1)].map(index);
      for (const g of missing) {
        if (!boxesMeet(pointBox(v.at, rad), g.box) || !circleIn(v.at, rad, g.points) || covers(at, g, [v.at], rad)) continue;
        const gone = ends.filter(i => !g.copperIndex.has(i));
        if (gone.length) tell(v, "via", g, gone, v.label + " in " + g.name, "Via ends on " + gone.map(label).join(", ") + ", absent from region " + g.name);
      }
    }
    for (const h of geo.holes) if (plated(h)) {
      const at = R.regionAt(h.at), own = met(at, h.span).join(), g = R.regions.find(g => boxesMeet(h.box, g.box) && met(g, h.span).join() !== own && meets(h.core, h.radius, g.points) && !covers(at, g, h.core, h.radius));
      if (g) tell(h, "bore", g, place(h), h.what + " hole " + h.label, "The plated hole crosses into region " + g.name + ", which has other copper layers");
    }
  }

  const drc = (doc, defs, {model:R, ...api}) => RF().indexed(() => {
    if (api.active("flexLayers")) holes(doc, defs, R, api);
    if (api.active("flexRouting")) routing(R, api);
    if (api.active("flexBuild")) build(doc, defs, R, api);
  });
  return Object.freeze({drc});
})();
