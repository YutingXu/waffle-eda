"use strict";
// Flex routing and flex construction checks (rule types flexRouting and flexBuild in
// rules.js). WaffleRules.drc calls drc() on flex and rigid-flex boards, after the
// rigid-flex checks in rigid-flex.js (layer availability, vias in flex, bend keepouts, bend
// crossing, bend radius, hatched copper, stiffener placement).
//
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
  const A = () => globalThis.Waffle;
  const layerKey = i => i === 0 ? "Top" : i === 127 ? "Bottom" : "Inner " + i;
  const layerNo = l => l === "Top" ? 0 : l === "Bottom" ? 127 : /^Inner \d+$/.test(l || "") ? +l.slice(6) : null;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const pointBox = (p, r = 0) => [p[0] - r, p[1] - r, p[0] + r, p[1] + r];

  // Pads and vias with world centre, land size, net, copper layers and the teardrop anchor id.
  function anchors(doc, defs) {
    const out = [];
    const span = (layer, drill) => {const n = layerNo(layer); return layer === "Multi" || drill > 0 && !layer ? [0, 127] : n == null ? [0, 0] : [n, n];};
    for (const i of doc.items || []) {
      if (i.kind === "via") {
        const a = layerNo(i.fromLayer), b = layerNo(i.toLayer);
        out.push({id:i.id, owner:i.id, item:i, label:"Via", at:[i.x, i.y], size:i.diameter || 0, w:i.diameter || 0, h:i.diameter || 0, angle:0, round:true, net:i.net || "", span:a != null && b != null ? [Math.min(a, b), Math.max(a, b)] : [0, 127], via:true});
      } else if (i.kind === "pad") {
        out.push({id:i.id, owner:i.id, label:"Pad " + (i.number || i.id), at:[i.x, i.y], size:Math.min(i.w || 0, i.h || 0), w:i.w || 0, h:i.h || 0, angle:i.angle || 0, round:/round|circle|oval|ellipse/i.test(i.shape || "round"), net:i.net || "", span:span(i.layer || (i.drill > 0 ? "Multi" : "Top"), i.drill)});
      } else if (i.kind === "part") {
        for (const p of Waffle.placedFootprint(defs, i, doc)?.pads || []) {
          let layer = p.layer || (p.drill > 0 ? "Multi" : i.layer || "Top");
          if (i.layer === "Bottom" && !p.layer && !(p.drill > 0)) layer = "Bottom";
          out.push({id:i.id + ":" + p.number, owner:i.id, label:"Pad " + (i.ref || i.id) + "-" + p.number, at:A().world([p.x, p.y], i), size:Math.min(p.w || 0, p.h || 0), w:p.w || 0, h:p.h || 0,
            angle:(p.angle || 0) + (i.angle || 0), round:/round|circle|oval|ellipse/i.test(p.shape || "round"), net:(i.pinNets?.[p.number] ?? p.net) || "", span:span(layer, p.drill)});
        }
      }
    }
    return out;
  }
  // ---------------------------------------------------------------- flexRouting
  function routing(doc, defs, R, api) {
    const {geo, paths, first, flag, pairs} = api, {inside, box, boxesMeet} = RF().geometry;
    if (!R.regions.some(g => g.flex)) return;
    if (api.stackNets !== null) stacks(R, api);
    if (api.stackNets) return;
    // Teardrops on pads and vias in flex.
    const flexAt = p => {const g = R.regionAt(p); return g?.flex ? g : null;};
    const drops = new Set((doc.items || []).filter(i => i.kind === "graphic" && i.teardrop === true).map(i => i.teardropTrack + "|" + i.teardropAnchor));
    const viaSizeOn = (via, li, span) => {
      const VS = globalThis.WaffleViaStack;
      if (VS) return VS.padOn(via, layerKey(li)).diameter;
      for (const e of A().backdrillsOf(via)) {
        const stop = layerNo(e.toLayer);
        if (stop != null && stop >= span[0] && stop <= span[1] && (e.side === "bottom" ? li > stop : li < stop)) return 0;
      }
      return via.diameter || 0;
    };
    const lands = anchors(doc, defs).filter(a => a.size > 0 && flexAt(a.at)).map((a, k) => ({a, k, box:pointBox(a.at, a.size / 2)})), ends = [];
    if (lands.length) for (const t of geo.tracks) {
      if (t.points.length < 2 || !t.span || t.span[0] !== t.span[1]) continue;
      const r = first("flexRouting", t);
      if (r?.requireTeardrops) for (const at of [t.points[0], t.points.at(-1)]) ends.push({t, r, at, box:pointBox(at), land:null});
    }
    if (ends.length) {
      pairs(ends.concat(lands), EPS, (e, land) => {
        const {t} = e, {a} = land, li = t.span[0];
        if (li < a.span[0] || li > a.span[1] || e.land && e.land.k < land.k) return;
        const size = a.via ? viaSizeOn(a.item, li, a.span) : a.size;
        if (!(size > 0) || dist(e.at, a.at) > size / 2 + EPS || (a.net && t.net && a.net !== t.net)) return;
        if (t.width < size - EPS && !drops.has(t.id + "|" + a.id)) e.land = land;
      }, ends.length);
      for (const {t, r, land} of ends) if (land) {
        const {a} = land;
        const g = flexAt(a.at);
        flag(r, {id:t.id, title:t.label + " at " + a.label + " in " + g.name, detail:"No teardrop where the track meets the " + (a.via ? "via" : "pad") + " in flex region " + g.name + "; add one (Tools › Teardrops…)", at:a.at});
      }
    }
    // Track ends and width changes inside bend zones. A track that goes on with the same width on the same
    // layer is a joint, not an end.
    if (!R.bends.length) return;
    const stops = [], zones = R.bends.map(b => box(b.zone));
    for (const t of paths) {
      if (!zones.some(z => boxesMeet(t.box, z))) continue;
      const a = t.points[0], b = t.points.at(-1);
      if (t.of.span[0] !== t.of.span[1] || dist(a, b) < EPS) continue;
      for (const at of [a, b]) {const bend = R.bends.find(b => inside(at, b.zone)); if (bend) stops.push({t, at, bend, box:pointBox(at), joined:false, meets:false});}
    }
    pairs(stops, EPS, (p, q) => {
      if (p.t === q.t || p.t.of.span[0] !== q.t.of.span[0] || dist(p.at, q.at) >= EPS) return;
      p.meets = q.meets = true;
      if (Math.abs(p.t.width - q.t.width) < EPS) p.joined = q.joined = true;
    });
    for (const {t:{of:t}, at, bend:b, joined, meets} of stops) {
      const r = joined ? null : first("flexRouting", t);
      if (r?.bendTermination) flag(r, {id:t.id, title:t.label + " in " + b.name, detail:"Warning: track " + (meets ? "changes width" : "ends") + " inside the bend zone of " + b.name + "; keep tracks continuous and of one width through bends", at, severity:"warning", warning:true});
    }
  }
  // Copper stacked across flex copper layers (I-beam). A run is the stretch where one segment lies on another of
  // a different layer, within 20° of parallel; runs of the same layers and nets that meet are one stack.
  // Copper inside a footprint is the part's own and not a trace to move, so it is not counted.
  // api.stackNets: a set of nets, to measure the stacks of only those.
  function stacks(R, {paths, first, flag, pairs, stackNets}) {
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
    for (const {length, r, runs:list} of found.values()) {
      if (!(length > r.minStackRun + EPS)) continue;
      const {p, q, g, core:[a, b]} = list[list.length >> 1];
      flag(r, {id:p.t.id, otherId:q.t.id, check:"stack", subject:{nets:[p.t.net, q.t.net]}, title:p.t.label + " over " + q.t.label + " in " + g.name, detail:"Warning: copper stacked on " + name(p.layer) + " and " + name(q.layer) + " for " + length.toFixed(2) + " mm in flex region " + g.name + " (I-beam); stagger the traces", at:[(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], severity:"warning", warning:true});
    }
  }

  // ---------------------------------------------------------------- flexBuild
  function build(doc, defs, R, api) {
    const {first, flag, pairs} = api, G = RF().geometry, r = first("flexBuild", {net:"", span:[0, 127]});
    if (!r) return;
    const rigid = R.regions.filter(g => !g.flex), cutouts = R.bends.length ? RF().cutouts(doc) : [];
    for (const b of R.bends) {
      if (!b.region) continue;
      const reg = R.regions.find(g => g.id === b.region);
      // To fold, the bend line runs on until the flex ends: at the board's edge, a slot or a cutout.
      const d = b.axis.direction, e = 0.05, stuck = [[b.a, -e], [b.b, e]].map(([p, k]) => [p[0] + d[0] * k, p[1] + d[1] * k]).map(p => cutouts.some(h => G.inside(p, h)) ? null : R.regionAt(p)).find(g => g?.flex);
      if (reg.flex && stuck) flag(r, {id:b.id, title:"Bend " + b.name, detail:"Bend line ends inside flex region " + stuck.name + "; extend it across the region so it can fold", at:b.a});
      // Distance from the bend zone to rigid regions.
      if (reg.flex && r.transition > 0) {
        let worst = Infinity, at = null;
        for (const g of rigid) {
          if (!G.boxesMeet(G.box(b.zone), g.box, r.transition)) continue;
          const gap = G.gap(b.zone, g.points);
          if (gap < worst) {worst = gap; at = g;}
        }
        if (at && worst < r.transition - EPS) flag(r, {id:b.id, title:"Bend " + b.name + " near " + at.name, what:"Bend zone to rigid region", actual:Math.max(0, worst), required:r.transition, limit:"min", at:b.a});
      }
      // Stiffeners clear of the bend zone.
      for (const g of R.stiffeners) {
        if (!G.boxesMeet(G.box(b.zone), g.box, r.stiffenerGap)) continue;
        const gap = G.gap(b.zone, g.points);
        if (gap < r.stiffenerGap - EPS && (gap > 0 || G.areaOverlap(b.zone, g.points))) {flag(r, {id:b.id, title:"Bend " + b.name + " near stiffener of " + g.name, what:"Bend zone to stiffener", actual:Math.max(0, gap), required:r.stiffenerGap, limit:"min", at:b.a}); break;}
      }
    }
    // Overlapping bend zones.
    for (let i = 0; i < R.bends.length; i++) for (let j = i + 1; j < R.bends.length; j++) {
      const p = R.bends[i], q = R.bends[j];
      if (p.width > 0 && q.width > 0 && G.convexOverlap(p.zone, q.zone) && G.areaOverlap(p.zone, q.zone)) flag(r, {id:q.id, title:"Bends " + p.name + " and " + q.name, detail:"Bend zones overlap; separate the bend lines so each zone folds on its own", at:q.a});
    }
    // What the openings leave of the coverlay, and the webs between them.
    for (const side of ["Top", "Bottom"]) {
      const all = RF().coverlayOpenings(doc, defs, side, {expansion:r.coverlayExpansion});
      if (all.length) for (const g of R.regions) {
        const left = g.coverlay[side] ? RF().bareCoverlay(g, all) : null;
        if (left != null) flag(r, {id:g.id, title:"Coverlay on " + g.name + " (" + side + ")", detail:"Warning: the openings leave " + Math.round(left * 100) + "% of the coverlay; make the shapes on the solder mask layer or the pads smaller, or take the coverlay out of the region's stack", at:g.points[0], severity:"warning", warning:true});
      }
      if (!(r.minWeb > 0)) continue;
      const open = all.filter(o => o.region.flex).map((o, k) => ({...o, k, box:G.box(o.poly)}));
      const drawn = open.filter(o => o.drawn), covers = (o, p) => o !== p && G.boxesMeet(o.box, p.box) && G.areaOverlap(o.poly, p.poly);
      pairs(open, r.minWeb, (a, b) => {
        const gap = G.gap(a.poly, b.poly), [p, q] = a.k < b.k ? [a, b] : [b, a];
        // Pads under one drawn opening share it.
        if (!(gap > EPS && gap < r.minWeb - EPS) || drawn.some(o => covers(o, p) && covers(o, q))) return;
        flag(r, {id:p.id, otherId:q.id, title:"Coverlay web " + p.label + " – " + q.label + " (" + side + ")", detail:"Warning: " + gap.toFixed(3) + " mm of coverlay between the openings in " + p.region.name + " (minimum " + r.minWeb + " mm); space the pads or gang the openings",
          at:[(p.at[0] + q.at[0]) / 2, (p.at[1] + q.at[1]) / 2], severity:"warning", warning:true});
      });
    }
  }

  // Called by WaffleRules.drc on a flex board with {model (its resolved regions), geo, active(type), first(type, o),
  // flag(rule, v), paths (copperPaths), pairs, stackNets}. stackNets: a set of nets checks the stacks of those alone, null checks all but stacks.
  const drc = (doc, defs, {model:R, ...api}) => RF().indexed(() => {
    if (api.active("flexRouting")) routing(doc, defs, R, api);
    if (api.active("flexBuild")) build(doc, defs, R, api);
  });
  return Object.freeze({drc, anchors});
})();
