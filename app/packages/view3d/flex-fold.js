"use strict";
// Rigid-flex folding for the 3D view (view3d.js; loaded lazily with it).
//
// Bend lines (doc.stackup.bends, rigid-flex.js) fold the board about their axis. The
// fixed part of the board is the region marked to stay flat, else the largest rigid region (or
// the largest region when every region is flex). Each bend folds what lies beyond it as seen from
// the fixed part; a positive angle lifts that toward the top side, a negative one toward the bottom.
// Bends fold in their fold order (bend.order, 1 first; bends without an order fold together with
// the first group), so an animation from t = 0 (flat) to t = 1 (folded) plays the fold sequence.
//
// Which bends move a point. The strip of a bend is the material its line crosses from edge to edge,
// half the bend width to either side (width 0 = the neutral-axis arc length, angle x (inside radius
// + half the thickness)). Only strips curve. The board less its cutouts is cut into the strips and
// the parts between them, and these pieces are walked from the fixed one: a piece takes the bends
// that were crossed on the way to it, wherever it lies, so an arm that turns back or a tail beside
// the bend moves with the material it hangs on.
//   A strip never takes in a rigid region, the strip of another bend, or material that passes the
// line beside it (the root of a slot). Where its width does not fit, it ends there: the whole angle
// bends within the narrower strip at a smaller radius, and plan().notes says so. A bend that cannot
// fold without tearing the board (its line ends inside the flex, or the board also goes round it)
// stays flat with a note.
//
// Geometry. Inside the strip the board wraps a cylinder whose neutral-axis arc length equals the
// strip width, so the flex neither stretches nor shrinks. A point at distance s across the strip's
// centre line (away from the fixed side) and height z' above the neutral axis maps, for a fold
// toward the top, to
//   c = clamp(s + w/2, 0, w), phi = c / Re (Re = w / |angle|), r = Re - z'
//   s' = -w/2 + r sin(phi) + (s + w/2 - c) cos(phi),  z'' = Re - r cos(phi) + (s + w/2 - c) sin(phi)
// which is a translation by -c across the line followed by a rotation by phi about the
// centre of curvature (s = -w/2, z' = Re); c = w for every point past the strip. Bends further from
// the fixed part are applied first, in flat coordinates, then the nearer bends move the result rigidly.
//
// Coordinates follow WaffleSTEP.model/mesh: mm, Y up (a board point (x, y) is (x, -y)), z up from
// the bottom of the main stack's lowest dielectric.
//
//   WaffleFlexFold.hasBends(doc)                 -> bends exist
//   WaffleFlexFold.plan(doc, defs)               -> {bends, pieces, bodies, fixed, groups, notes, piece}, kept until the board changes
//       bends[i]: the resolved bend; a, b, axis and width are the strip as it folds (folds false: it stays flat; joined:
//       it is part of the line of that other bend)
//       pieces[i]: {rings, box, area, strip (index of the bend that curves it, or null), chain}
//       bodies[i]: {rings, box, z}: what every region and stiffener fills of the flat board
//   WaffleFlexFold.chainAt(plan, [x, y])         -> the bends that move a board point, nearest the fixed part
//       first: [{index, name, zone, back}]. zone: the point lies in that bend's strip (only ever the last one);
//       otherwise it is past the strip and takes the full angle. back: crossed the other way round, on an arm
//       that comes back over the line.
//   WaffleFlexFold.stateOf(plan, t)              -> each bend at time t (null: flat), for the calls below
//   WaffleFlexFold.pointAt(plan, [x, y, z], t)   -> {p: folded model point, M: the motion there}
//   WaffleFlexFold.matrixAt(plan, [x, y], t)     -> that motion for a board point, a column-major 4x4
//   WaffleFlexFold.through(plan, t)              -> where the board, folded so far, passes through itself (none when it does not)
//   WaffleFlexFold.cutSegment(plan, a, b)        -> a flat board segment as points close enough to follow the strips it runs through
//   WaffleFlexFold.fold(parts, {doc, defs|project, t}) -> mesh parts, folded
globalThis.WaffleFlexFold = (() => {
  const DEG = Math.PI / 180;
  const RF = () => globalThis.WaffleRigidFlex;
  const hasBends = doc => Array.isArray(doc?.stackup?.bends) && doc.stackup.bends.length > 0;

  // ---------------------------------------------------------------- 2D helpers (board coordinates, Y down)
  // An island is its rings, the outline first. Outlines run one way and holes the other, as the boolean needs.
  const directed = (ring, sign = 1) => RF().geometry.area(ring) * sign > 0 ? ring : ring.slice().reverse();
  // The boolean rounds to a grid it fits to its input. One frame round everything keeps every result of a plan
  // on one grid, so pieces cut from each other share their edges exactly. on: closer than this to a line is on it (mm).
  function gridOf(points) {
    const [x, y, X, Y] = RF().geometry.box(points), span = Math.hypot(X - x, Y - y) + 1, cx = (x + X) / 2, cy = (y + Y) / 2;
    const frame = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [cx + i * span * 2, cy + j * span * 2]);
    const combine = (A, B, keep) => globalThis.WafflePolygonPour.boolean([A.flat(), B.flat(), [frame]], keep, 1e7)
      .map(({outline, holes}) => [directed(outline), ...holes.map(h => directed(h, -1))]);
    return {span, on:Math.max(1e-5, span * 1e-6), common:(A, B) => combine(A, B, w => w[0] !== 0 && w[1] !== 0), without:(A, B) => combine(A, B, w => w[0] !== 0 && w[1] === 0)};
  }
  const areaOf = islands => islands.flat().reduce((s, r) => s + RF().geometry.area(r), 0);
  function eachEdge(rings, visit) {
    for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) visit(r[j], r[i]);
  }
  // More than what rounding leaves along an edge: a mean width above 1 um.
  function solid(island) {
    let round = 0;
    eachEdge(island, (p, q) => {round += Math.hypot(q[0] - p[0], q[1] - p[1]);});
    return 2 * areaOf([island]) > 1e-3 * round;
  }
  // The edges of shapes {rings, box}: those of each in rows by height for within(), and all in one index of {q, a, b, box}.
  const rowOf = (q, y) => Math.floor((y - q.box[1]) / (q.box[3] - q.box[1]) * (q.rows.length - 1));
  function edgesOf(shapes) {
    const all = [];
    for (const q of shapes) {
      const own = [];
      eachEdge(q.rings, (a, b) => own.push({q, a, b, box:RF().geometry.box([a, b])}));
      q.rows = Array.from({length:1 + Math.min(4096, own.length >> 1)}, () => []);
      for (const e of own) for (let k = rowOf(q, e.box[1]), last = rowOf(q, e.box[3]); k <= last; k++) q.rows[k].push(e);
      for (const e of own) all.push(e);
    }
    return globalThis.WaffleSpatial.create(all, e => e.box);
  }
  function within(p, q) {
    const x = p[0], y = p[1], b = q.box;
    if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false;
    let odd = false;
    for (const {a, b} of q.rows[rowOf(q, y)]) if (globalThis.WaffleGeometry.crosses(x, y, a[0], a[1], b[0], b[1])) odd = !odd;
    return odd;
  }
  const across = (b, p) => (p[0] - b.a[0]) * b.axis.normal[0] + (p[1] - b.a[1]) * b.axis.normal[1];
  const along = (b, p) => (p[0] - b.a[0]) * b.axis.direction[0] + (p[1] - b.a[1]) * b.axis.direction[1];
  // The band round the line of b between two distances across it, right through the board.
  const bandOf = (b, span, lo, hi) => [[directed([at(b, -span, lo), at(b, span, lo), at(b, span, hi), at(b, -span, hi)])]];
  const at = (b, u, s) => [0, 1].map(k => b.a[k] + b.axis.direction[k] * u + b.axis.normal[k] * s);

  // ---------------------------------------------------------------- strips
  // Where the line of bend b runs through the board, just beside it on one side (1 or -1): the
  // stretches it crosses from edge to edge, and whether it ends inside another.
  function crossings(board, b, side, on) {
    const ts = [], full = [];
    let part = false;
    eachEdge(board.flat(), (p, q) => {
      const s = across(b, p) * side, r = across(b, q) * side;
      if (s > on !== r > on) ts.push(along(b, p) + (along(b, q) - along(b, p)) * Math.max(0, Math.min(1, s / (s - r))));
    });
    ts.sort((x, y) => x - y);
    for (let i = 0; i + 1 < ts.length; i += 2) {
      if (Math.min(ts[i + 1], b.axis.length) - Math.max(ts[i], 0) <= 1e-3) continue;
      // A line drawn to the edge may miss it by a little.
      if (ts[i] > -0.06 && ts[i + 1] < b.axis.length + 0.06) full.push([ts[i], ts[i + 1]]); else part = true;
    }
    return {full, part};
  }
  // The strip of b on one side of its line: how far it can reach (h), and why no further.
  function reach(b, side, board, rigid, {span, on, common}) {
    const {full, part} = crossings(board, b, side, on), want = b.width / 2;
    const band = h => bandOf(b, span, Math.min(0, side * h), Math.max(0, side * h)), near = full.length ? common(board, band(want)) : [];
    // The material within h that hangs on the crossed stretches, and what stops it from bending.
    const within = h => {
      let why = "";
      const area = (h > 0 ? common(near, band(h)) : []).filter(island => {
        let hangs = false, beside = false;
        eachEdge(island, (p, q) => {
          if (Math.abs(across(b, p)) > on || Math.abs(across(b, q)) > on || Math.abs(along(b, p) - along(b, q)) < 1e-4) return;
          const m = (along(b, p) + along(b, q)) / 2;
          if (full.some(f => m > f[0] - 1e-3 && m < f[1] + 1e-3)) hangs = true; else beside = true;
        });
        if (hangs && beside) why = "a slot or a wider part of the flex";
        return hangs;
      }), hit = rigid.length && area.length ? common(area, rigid) : [];
      if (hit.some(solid)) why = "a rigid region";
      return {h, area, hit, why};
    };
    // A strip that ends on a corner of the board may pass it by a rounding, and run on along the edge behind it: end just short.
    const corners = board.flat(2).map(p => across(b, p) * side).filter(s => s > 2 * on && s < want + on).sort((x, y) => y - x);
    const clear = h => corners.reduce((h, s) => Math.abs(s - h) < on ? s - on : h, h);
    const result = (fit, why) => ({b, side, h:fit.h, area:fit.area, why, part, clear});
    const wide = within(full.length ? clear(want) : 0);
    if (!wide.why) return result(wide, "");
    // What hangs on the line changes only at a corner of the board or of a rigid region.
    const stops = [];
    eachEdge([...wide.area, ...wide.hit].flat(), p => {const s = across(b, p) * side; if (s > 2 * on && s < want) stops.push(clear(s - on));});
    stops.sort((x, y) => x - y);
    let lo = -1, hi = stops.length, fit = {h:0, area:[]}, next = wide;
    while (hi - lo > 1) {const k = (lo + hi) >> 1, w = within(stops[k]); if (w.why) {hi = k; next = w;} else {lo = k; fit = w;}}
    return result(fit, next.why);
  }
  // Two strips that meet share the ground between their lines in proportion to their widths: the
  // factor both reaches shrink by (1: they are apart, 0: the lines cross).
  function shareOf(A, B, {common}) {
    const Q = A.h && B.h ? common(A.area, B.area) : [];
    let best = 1;
    if (Q.some(solid)) eachEdge(Q.flat(), (p, q) => {
      const [a, c, d, e] = [p, q].flatMap(v => [Math.abs(across(A.b, v)) / A.h, Math.abs(across(B.b, v)) / B.h]), t = (c - a) / (d - a - e + c);
      best = Math.min(best, Math.max(a, c), t > 0 && t < 1 ? a + (d - a) * t : 1);
    });
    return best;
  }

  // Bend lines that run on from each other and fold alike are one line cut at region borders (Altium splits a
  // line that way where regions overlap). The longest takes in the others, which are marked with its index (joined).
  function joinLines(bends) {
    const list = bends.filter(b => b.angle).sort((p, q) => q.axis.length - p.axis.length);
    for (const b of list) if (b.joined == null) for (let more = true; more;) {
      const next = list.find(c => c !== b && c.joined == null && c.angle === b.angle && c.radius === b.radius && c.order === b.order && [c.a, c.b].every(p => Math.abs(across(b, p)) < 1e-3) &&
        Math.max(along(b, c.a), along(b, c.b)) > -0.06 && Math.min(along(b, c.a), along(b, c.b)) < b.axis.length + 0.06);
      more = !!next;
      if (!next) continue;
      const u = [0, b.axis.length, along(b, next.a), along(b, next.b)], lo = Math.min(...u), hi = Math.max(...u), a = at(b, lo, 0);
      next.joined = b.index;
      [b.b, b.a, b.axis] = [at(b, hi, 0), a, {...b.axis, origin:a, length:hi - lo}];
    }
  }

  // ---------------------------------------------------------------- plan
  const plans = new WeakMap();
  // The resolved regions and the flattened cutouts are kept by their owners until the board changes.
  function plan(doc, defs) {
    const R = RF().regionsResolved(doc, defs), holes = globalThis.WaffleBoardShape?.holes?.(doc) || [], hit = plans.get(R);
    if (hit && (hit.holes === holes || !hit.holes.length && !holes.length)) return hit.plan;
    const P = planOf(R, holes, R.coverage.boardArea ? [doc.outline] : R.regions.map(g => g.points), globalThis.WaffleGeometryMaterial.datum(doc, defs).top);
    plans.set(R, {holes, plan:P});
    return P;
  }
  function planOf(R, holes, outer, top) {
    const grid = gridOf([...outer.flat(), ...R.bends.flatMap(b => [b.a, b.b])]), board = grid.without([outer.map(r => directed(r))], [holes.map(r => directed(r))]);
    const rigid = R.regions.filter(g => !g.flex).map(g => [directed(g.points)]);
    const said = [], flat = new Set(), stays = (b, why) => {flat.add(b.index); if (why) said.push(b.name + why);};
    const bends = R.bends.map((bend, index) => ({...bend, index}));
    joinLines(bends);
    const sides = bends.map(b => {
      const region = R.regions.find(g => g.id === b.region);
      if (b.joined != null) stays(b);
      else if (!region) stays(b, " lies outside every board region.");
      else if (!region.flex) stays(b, " lies in the rigid region " + region.name + ", so it does not fold.");
      else if (!b.angle) stays(b);
      if (flat.has(b.index)) return null;
      const pair = [-1, 1].map(side => reach(b, side, board, rigid, grid));
      if (pair.every(s => !s.area.length && !s.why)) stays(b, " does not cut across its flex region, so it cannot fold. Extend the bend line to the region edges.");
      else if (pair.every(s => s.part)) said.push(b.name + " also ends inside another part of the board, which it does not fold. Extend the bend line to fold that part too.");
      return pair;
    });
    // Every round leaves at least one more bend flat, until the rest fold without tearing the board.
    for (;;) {
      const P = tree(R, grid, board, bends.map(bend => ({...bend, order:bend.order || 0, folds:false, sign:1, zUp:top - bend.neutralZ})), sides, flat);
      if (!P.torn) {
        P.bodies = [...R.regions.map(g => ({points:g.points, z:[top - g.zBottom, top - g.zTop]})), ...R.stiffeners.map(g => ({points:g.points, z:[top - g.z1, top - g.z0]}))]
          .filter(b => b.points.length > 2 && b.z[1] > b.z[0]).map(({points, z}) => ({rings:[directed(points)], box:RF().geometry.box(points), z}));
        const hits = through(P, 1).map(h => "The folded board passes through itself: " + h.names.join(" meets ") + ". Change a bend angle, its direction or the length between bends.");
        const notes = [...said, ...P.notes, ...hits];
        return {...P, notes:Waffle.units.record(notes, ...notes.keys())};
      }
      for (const [b, why] of P.torn) stays(b, why);
    }
  }
  // The strips, the pieces of the board between them and the bends each piece takes; or {torn}: bends that cannot fold.
  function tree(R, grid, board, bends, sides, flat) {
    const {on, span, common, without} = grid, notes = [], mm = v => Waffle.units.length(v, 2);
    const strips = bends.filter(b => !flat.has(b.index)).map(b => ({b, ends:sides[b.index].map(s => ({...s}))}));
    strips.forEach((S, i) => strips.slice(i + 1).forEach(T => {
      for (const A of S.ends) for (const B of T.ends) {
        const f = shareOf(A, B, grid);
        if (f < 1) {A.h = A.clear(A.h * f); B.h = B.clear(B.h * f); A.why = T.b.name; B.why = S.b.name;}
      }
    }));
    const piece = strip => island => ({rings:island, box:RF().geometry.box(island[0]), area:areaOf([island]), strip, chain:null, links:[]});
    let pieces = board.map(piece(null));
    for (const {b, ends} of strips) {
      const [lo, hi] = ends, width = lo.h + hi.h, why = [...new Set([lo.why, hi.why])].filter(Boolean).join(" and ");
      if (!(width > 1e-3)) return {torn:[[b, " has no room to bend beside " + why + ", so it stays flat."]]};
      if (width < b.width - 1e-3) notes.push([b.name + " needs ", mm(b.width), " to bend but only ", mm(width), " fits beside " + why + ", so it folds at an inside radius of ", mm(Math.max(0, width / (Math.abs(b.angle) * DEG) - b.thickness / 2)), " instead of ", mm(b.zoneRadius), ". Move the bend line, or widen the flex around it."]);
      // The piece its line crosses is cut along both ends of the strip; what then hangs on the line is the strip.
      const crossed = island => ends.some(e => e.h > 0 && crossings([island], b, e.side, on).full.length), band = bandOf(b, span, -lo.h, hi.h);
      pieces = pieces.flatMap(p => {
        if (p.strip != null || !crossed(p.rings)) return [p];
        const inside = common([p.rings], band), own = inside.filter(crossed);
        // The rest is taken from the cut pieces, whose corners the strip shares.
        return [...own.map(piece(b.index)), ...without([...inside, ...without([p.rings], band)], own).map(piece(null))];
      });
      const a = at(b, 0, (hi.h - lo.h) / 2), c = at(b, b.axis.length, (hi.h - lo.h) / 2);
      [b.a, b.b, b.width, b.axis] = [a, c, width, {...b.axis, origin:a}];
    }
    // Pieces touch only along the ends of strips. A strip is left on the side its other end lies on.
    const sideOf = (p, edge) => p.strip == null ? 0 : Math.sign(across(bends[p.strip], [0, 1].map(k => (edge[0][k] + edge[1][k]) / 2)));
    for (const {b} of strips) for (const s of [-b.width / 2, b.width / 2]) {
      const ends = [];
      for (const p of pieces) eachEdge(p.rings, (v, w) => {
        if (Math.abs(across(b, v) - s) < on && Math.abs(across(b, w) - s) < on) ends.push({p, u:[along(b, v), along(b, w)].sort((x, y) => x - y)});
      });
      ends.forEach((A, i) => ends.slice(i + 1).forEach(B => {
        const lo = Math.max(A.u[0], B.u[0]), hi = Math.min(A.u[1], B.u[1]);
        if (A.p === B.p || hi - lo < 1e-4) return;
        const edge = [at(b, lo, s), at(b, hi, s)], out = sideOf(A.p, edge), into = sideOf(B.p, edge);
        A.p.links.push({to:B.p, edge, out, into});
        B.p.links.push({to:A.p, edge, out:into, into:out});
      }));
    }
    // The fixed piece: the most of the region marked fixed, else of the largest rigid one (else of any).
    // It sets the frame the folded board is given in. Where the parts lie from each other does not depend on it.
    const hard = R.regions.filter(g => !g.flex), pool = hard.length ? hard : R.regions, region = pool.find(g => g.fixed) || pool.slice().sort((a, b) => b.area - a.area)[0];
    const still = pieces.filter(p => p.strip == null), share = new Map(still.map(p => [p, still.length > 1 ? areaOf(common([p.rings], [[directed(region.points)]])) : 1]));
    const fixed = still.sort((p, q) => share.get(q) - share.get(p) || q.area - p.area)[0] || pieces[0];
    const step = (index, zone, back) => Object.freeze({index, name:bends[index].name, zone, back}), queue = [];
    function enter(p, into, chain) {
      if (p.strip == null) p.chain = chain;
      else {
        const b = bends[p.strip], sign = into < 0 ? 1 : -1, last = chain.at(-1);
        if (!b.folds) {b.folds = true; b.sign = sign;}
        const back = sign !== b.sign;
        p.into = into; p.before = chain; p.chain = [...chain, step(b.index, true, back)];
        // Straight back over the bend that was crossed last is flat again.
        p.after = last && last.index === b.index && last.back !== back ? chain.slice(0, -1) : [...chain, step(b.index, false, back)];
      }
      queue.push(p);
    }
    const chainAlong = (p, side) => p.strip == null ? p.chain : side === p.into ? p.before : p.after;
    if (fixed) enter(fixed, -1, []);
    for (let p; (p = queue.shift());) for (const l of p.links) if (!l.to.chain) enter(l.to, l.into, chainAlong(p, l.out));
    // Fold order: distinct orders ascending; bends without an order fold with the first group.
    const orders = [...new Set(bends.filter(b => b.folds && b.order > 0).map(b => b.order))].sort((a, b) => a - b);
    for (const b of bends) b.group = Math.max(0, orders.indexOf(b.order));
    const P = {bends, pieces, fixed, groups:Math.max(1, orders.length), notes};
    // Two ways round to one place must bring it to one position, all the way through the fold.
    const moments = Array.from({length:P.groups * 2}, (_, k) => stateOf(P, (k + 1) / P.groups / 2));
    for (const p of pieces) for (const l of p.links) {
      if (!p.chain) continue;
      const one = chainAlong(p, l.out), two = chainAlong(l.to, l.into);
      if (one === two || moments.every(st => [[l.edge[0], 0], [l.edge[1], 0], [l.edge[0], 1]].every(([e, z]) => {
        const [u, v] = [one, two].map(chain => pointAt(P, [e[0], -e[1], z], 0, st, chain).p);
        return Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) < 0.01;
      }))) continue;
      const count = (chain, i) => chain.filter(s => s.index === i).length, all = [...new Set([...one, ...two].map(s => s.index))], odd = all.filter(i => count(one, i) !== count(two, i));
      return {torn:(odd.length ? odd : all).map(i => [bends[i], " cannot fold: the board also goes round it another way and would tear. Extend the bend line across every arm, or add a cutout."])};
    }
    if (pieces.some(p => !p.chain && solid(p.rings))) notes.push("A part of the board is not connected to the fixed part, so it stays flat.");
    for (const p of pieces) p.chain ??= [];
    let edges = null; // of the pieces, for the vertices of a mesh, which all ask for their piece
    // The piece a point lies in, or the nearest one for a point off the board or on an edge.
    P.piece = p => {
      edges ??= edgesOf(pieces);
      for (const q of pieces) if (within(p, q)) return q;
      for (let r = 0.01; ; r *= 8) {
        let best = null, near = Infinity;
        for (const e of r < 4 * span ? edges.query([p[0] - r, p[1] - r, p[0] + r, p[1] + r]) : pieces.flatMap(q => q.rows.flat())) {
          const d = RF().geometry.segDist(p, e.a, e.b);
          if (d < near) {near = d; best = e.q;}
        }
        if (near <= r || r >= 4 * span) return best;
      }
    };
    return P;
  }
  const chainAt = (P, p) => P.piece(p)?.chain || [];

  // ---------------------------------------------------------------- motion
  // Rotation by angle a about the horizontal unit axis K through C, after a shift by -c along n (column-major 4x4).
  function turn({n, K, C}, c, a) {
    const cos = Math.cos(a), sin = Math.sin(a), t = 1 - cos, [x, y] = K;
    const M = [t * x * x + cos, t * x * y, -sin * y, 0, t * x * y, t * y * y + cos, sin * x, 0, sin * y, -sin * x, cos, 0, 0, 0, 0, 1];
    const p = globalThis.WaffleGeometry.affine3D.direction(M, [-n[0] * c - C[0], -n[1] * c - C[1], -C[2]]);
    for (let k = 0; k < 3; k++) M[12 + k] = p[k] + C[k];
    return M;
  }
  function times(a, b) {
    const o = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  }
  const STILL = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  // Per-bend state at time t: the fold angle its group has reached, and the cylinder it wraps.
  function stateOf(P, t) {
    const k = Math.max(0, Math.min(1, t)), states = P.bends.map(b => {
      const angle = b.angle * DEG * Math.max(0, Math.min(1, k * P.groups - b.group)), theta = Math.abs(angle);
      if (!b.folds || theta < 1e-7) return null;
      const sg = Math.sign(angle), Re = b.width / theta, hw = b.width / 2, o = [b.a[0], -b.a[1], b.zUp];
      const way = sign => {
        const n = [b.axis.normal[0] * sign, -b.axis.normal[1] * sign, 0], st = {n, K:[n[1], -n[0], 0], C:[o[0] - n[0] * hw, o[1] - n[1] * hw, o[2] + sg * Re]};
        return {...st, full:turn(st, b.width, angle)};
      };
      return {b, ...way(b.sign), o, sg, Re, hw, w:b.width, theta, nFlat:[b.axis.normal[0] * b.sign, b.axis.normal[1] * b.sign], back:way(-b.sign)};
    });
    states.rigid = new Map();
    return states;
  }
  // The full turns of the strips a point lies past, and the part turn of the one it lies in (null: none), which comes first.
  function pastOf(states, chain) {
    let M = states.rigid.get(chain);
    if (!M) {
      M = STILL;
      for (const s of chain) if (!s.zone && states[s.index]) M = times(M, (s.back ? states[s.index].back : states[s.index]).full);
      states.rigid.set(chain, M);
    }
    return M;
  }
  function turnIn(states, chain, x, y) {
    const last = chain[chain.length - 1], st = last?.zone ? states[last.index] : null;
    if (!st) return null;
    const w = last.back ? st.back : st, c = Math.max(0, Math.min(st.w, (x - st.o[0]) * w.n[0] + (y - st.o[1]) * w.n[1] + st.hw));
    return turn(w, c, st.sg * c / st.Re);
  }
  // The motion at a flat model point.
  function motionAt(states, chain, p) {
    const past = pastOf(states, chain), within = turnIn(states, chain, p[0], p[1]);
    return within ? times(past, within) : past;
  }
  // The folded position of a model point (x, y up, z up) and the motion that takes it there.
  function pointAt(P, p, t, states = stateOf(P, t), chain = chainAt(P, [p[0], -p[1]])) {
    const M = motionAt(states, chain, p);
    return {p:globalThis.WaffleGeometry.affine3D.point(M, p), M};
  }
  const matrixAt = (P, xy, t, states = stateOf(P, t), chain = chainAt(P, xy)) => motionAt(states, chain, [xy[0], -xy[1]]);

  // ---------------------------------------------------------------- the folded board against itself
  const SKIN = 0.01; // mm: pieces that share less only touch
  const FIXED = "the part that stays flat";
  const meets = (a, b) => a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  // The stretches [t0, t1] of a segment between the edges it crosses, and the middle of each.
  function stretches(a, b, edges, own) {
    const ts = [0, 1], box = RF().geometry.box([a, b]);
    for (const e of edges.query(box)) if (own(e.q)) {
      const dx = b[0] - a[0], dy = b[1] - a[1], u = e.b[0] - e.a[0], v = e.b[1] - e.a[1], d = dx * v - dy * u;
      if (!d) continue;
      const t = ((e.a[0] - a[0]) * v - (e.a[1] - a[1]) * u) / d;
      if (t > 0 && t < 1) ts.push(t);
    }
    ts.sort((x, y) => x - y);
    return ts.slice(1).map((t, i) => ({t0:ts[i], t1:t, m:mix(a, b, (ts[i] + t) / 2)}));
  }
  // The solids of the flat board: the edges of what each piece holds of every region and stiffener, once per plan.
  function solidsOf(P) {
    const pieces = edgesOf(P.pieces), bodies = edgesOf(P.bodies), boxes = globalThis.WaffleSpatial.create(P.bodies, b => b.box);
    const list = P.pieces.map(p => {
      const own = boxes.query(p.box), edges = [], bend = p.strip == null ? null : P.bends[p.strip];
      // The stretches of the edges of one shape inside the other, just inside the edge itself: outlines and regions share
      // edges, and the walls of a flex folded back over itself lie in one plane.
      const add = (from, to, index, z) => eachEdge(from.rings, (p, q) => {
        const l = Math.hypot(q[0] - p[0], q[1] - p[1]), n = [(p[1] - q[1]) / l * 2 * SKIN, (q[0] - p[0]) / l * 2 * SKIN], a = [p[0] + n[0], p[1] + n[1]], b = [q[0] + n[0], q[1] + n[1]];
        if (!l || Math.max(a[0], b[0]) < to.box[0] || Math.min(a[0], b[0]) > to.box[2] || Math.max(a[1], b[1]) < to.box[1] || Math.min(a[1], b[1]) > to.box[3]) return;
        for (const {t0, t1, m} of stretches(a, b, index, q => q === to)) {
          if (!within(m, to)) continue;
          const c = mix(a, b, t0), d = mix(a, b, t1), ts = bend ? steps(bend, c, d, [0, 1]).sort((x, y) => x - y) : [0, 1];
          for (let k = 1; k < ts.length; k++) edges.push([mix(c, d, ts[k - 1]), mix(c, d, ts[k]), z]);
        }
      });
      for (const body of own) {add(p, body, bodies, body.z); add(body, p, pieces, body.z);}
      return {p, own, edges};
    });
    return {pieces, bodies, list};
  }
  // Where pieces of the board pass through each other at time t, as thick as their layers and stiffeners make them:
  // [{pieces, names, at, p}], at: the board point of each, p: the folded place. Two solids share ground only where an edge of
  // one runs inside the other, so each edge is taken back to the flat board by the motion of the other piece. Pieces
  // that touch where the board is flat, at the end of a strip, are not compared.
  function through(P, t) {
    const states = stateOf(P, t), A = globalThis.WaffleGeometry.affine3D, found = [];
    if (!states.some(Boolean)) return found;
    P.solids ??= solidsOf(P);
    const inset = z => Math.min(SKIN, (z[1] - z[0]) / 4);
    const moved = P.solids.list.map(({p, own, edges}) => {
      const bend = p.strip == null || !states[p.strip] ? null : P.bends[p.strip], past = bend ? null : pastOf(states, p.chain);
      const segs = [], box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const [a, b, z] of edges) {
        const [M, N] = [a, b].map(q => past || motionAt(states, p.chain, [q[0], -q[1]])), i = inset(z);
        const [lo, hi, lo2, hi2] = [[M, a, z[0] + i], [M, a, z[1] - i], [N, b, z[0] + i], [N, b, z[1] - i]].map(([m, q, h]) => A.point(m, [q[0], -q[1], h]));
        for (const q of [lo, hi, lo2, hi2]) for (let k = 0; k < 3; k++) {box[k] = Math.min(box[k], q[k]); box[k + 3] = Math.max(box[k + 3], q[k]);}
        segs.push([lo, lo2, a, b], [hi, hi2, a, b], [lo, hi, a, a]);
      }
      // A strip is flat between two of the lines it is drawn with.
      const cuts = bend ? offsets(bend) : [0, 0], faces = cuts.slice(1).map((hi, k) => ({lo:cuts[k], hi, M:past || motionAt(states, p.chain, (q => [q[0], -q[1]])(at(bend, 0, (cuts[k] + hi) / 2)))}));
      return {p, own, bend, past, segs, box, faces, name:p.chain.length ? "the part past " + p.chain.at(-1).name : FIXED};
    });
    // The first place where an edge of X runs inside Y, or null.
    function hit(X, Y) {
      const near = X.segs.filter(([a, b]) => meets([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])], Y.box));
      if (near.length) for (const {M, lo, hi} of Y.faces) {
        const back = (q, k) => (q[0] - M[12]) * M[k * 4] + (q[1] - M[13]) * M[k * 4 + 1] + (q[2] - M[14]) * M[k * 4 + 2];
        for (const [a, b, from, to] of near) {
          const za = back(a, 2), zb = back(b, 2);
          let flat = null;
          for (const body of Y.own) {
            const i = inset(body.z);
            if (Math.max(za, zb) < body.z[0] + i || Math.min(za, zb) > body.z[1] - i) continue;
            flat ??= {a:[back(a, 0), -back(a, 1)], b:[back(b, 0), -back(b, 1)]};
            let t0 = 0, t1 = 1;
            const keep = (u, v, least, most) => { // the part of 0..1 where a value going from u to v lies between two others
              if (u === v) {if (u < least || u > most) t1 = -1; return;}
              const p = (least - u) / (v - u), q = (most - u) / (v - u);
              t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q));
            };
            keep(za, zb, body.z[0] + i, body.z[1] - i);
            if (Y.bend) keep(across(Y.bend, flat.a), across(Y.bend, flat.b), lo, hi);
            if (t0 > t1) continue;
            const c = mix(flat.a, flat.b, t0), d = mix(flat.a, flat.b, t1), box = Y.p.box;
            if (Math.max(c[0], d[0]) < box[0] || Math.min(c[0], d[0]) > box[2] || Math.max(c[1], d[1]) < box[1] || Math.min(c[1], d[1]) > box[3]) continue;
            for (const edges of [P.solids.pieces, P.solids.bodies]) for (const s of stretches(c, d, edges, q => q === Y.p || q === body)) {
              const {m} = s, clear = [P.solids.pieces, P.solids.bodies].every(e => e.query([m[0] - SKIN, m[1] - SKIN, m[0] + SKIN, m[1] + SKIN])
                .every(e => e.q !== Y.p && e.q !== body || RF().geometry.segDist(m, e.a, e.b) >= SKIN));
              if (!clear || !within(m, Y.p) || !within(m, body)) continue;
              const u = t0 + (t1 - t0) * (s.t0 + s.t1) / 2;
              return {at:[mix(from, to, u), m], p:[0, 1, 2].map(k => a[k] + (b[k] - a[k]) * u)};
            }
          }
        }
      }
      return null;
    }
    const told = new Set();
    moved.forEach((X, i) => moved.slice(i + 1).forEach(Y => {
      const names = X.name === FIXED || Y.name !== FIXED && X.name < Y.name ? [X.name, Y.name] : [Y.name, X.name], key = names.join("|");
      if (told.has(key) || !meets(X.box, Y.box) || X.p.links.some(l => l.to === Y.p) || X.past && Y.past && X.past.every((v, k) => v === Y.past[k])) return;
      const h = hit(X, Y), other = h ? null : hit(Y, X), best = h || other && {...other, at:other.at.slice().reverse()};
      if (best) {told.add(key); found.push({pieces:[X.p, Y.p], names, ...best});}
    }));
    return found;
  }

  // ---------------------------------------------------------------- mesh slicing
  // Split triangles along vertical planes (normal nx, ny; offset d: nx*x + ny*y = d), so the
  // bend zones have vertices to curve. Only triangles whose box meets `box` are cut; planes with one box follow each
  // other, so that a triangle clear of a strip is passed over once.
  function slice(mesh, planes) {
    const P = Array.from(mesh.positions), N = Array.from(mesh.normals), I = mesh.indices, out = [], groups = [];
    for (const pl of planes) if (pl.box && pl.box === groups.at(-1)?.box) groups.at(-1).planes.push(pl); else groups.push({box:pl.box, planes:[pl]});
    const vert = (a, b, t) => {
      const k = P.length / 3;
      for (let c = 0; c < 3; c++) {P.push(P[a * 3 + c] + (P[b * 3 + c] - P[a * 3 + c]) * t); N.push(N[a * 3 + c] + (N[b * 3 + c] - N[a * 3 + c]) * t);}
      return k;
    };
    const clear = (box, a, b, c) => box && (Math.max(P[a * 3], P[b * 3], P[c * 3]) < box[0] || Math.min(P[a * 3], P[b * 3], P[c * 3]) > box[2] ||
      Math.max(P[a * 3 + 1], P[b * 3 + 1], P[c * 3 + 1]) < box[1] || Math.min(P[a * 3 + 1], P[b * 3 + 1], P[c * 3 + 1]) > box[3]);
    const reach = (pl, v) => P[v * 3] * pl.nx + P[v * 3 + 1] * pl.ny - pl.d, sideOf = d => d > 1e-7 ? 1 : d < -1e-7 ? -1 : 0;
    function whole(pl, a, b, c) {
      const da = reach(pl, a), db = reach(pl, b), dc = reach(pl, c);
      return !(Math.max(da, db, dc) > 1e-7 && Math.min(da, db, dc) < -1e-7) || clear(pl.box, a, b, c);
    }
    // The parts of triangle a, b, c on both sides of a plane, added to list.
    function cut(list, pl, a, b, c) {
      if (whole(pl, a, b, c)) {list.push(a, b, c); return;}
      let da = reach(pl, a), db = reach(pl, b), dc = reach(pl, c);
      const p = sideOf(da), q = sideOf(db), r = sideOf(dc);
      // Turned so that a is alone on its side, or b or c on the plane.
      if (!p || p === q || p === r) if (q && q !== r && q !== p) [a, b, c, da, db, dc] = [b, c, a, db, dc, da]; else [a, b, c, da, db, dc] = [c, a, b, dc, da, db];
      if (Math.abs(db) <= 1e-7) {const m = vert(a, c, da / (da - dc)); list.push(a, b, m, b, c, m); return;}
      if (Math.abs(dc) <= 1e-7) {const m = vert(a, b, da / (da - db)); list.push(a, m, c, m, b, c); return;}
      const m1 = vert(a, b, da / (da - db)), m2 = vert(a, c, da / (da - dc));
      list.push(a, m1, m2, m1, b, c, m1, c, m2);
    }
    for (let i = 0; i < I.length; i += 3) {
      let list = null;
      for (const g of groups) if (!clear(g.box, I[i], I[i + 1], I[i + 2])) for (const pl of g.planes) {
        if (!list && whole(pl, I[i], I[i + 1], I[i + 2])) continue;
        const next = [];
        list ??= [I[i], I[i + 1], I[i + 2]];
        for (let k = 0; k < list.length; k += 3) cut(next, pl, list[k], list[k + 1], list[k + 2]);
        list = next;
      }
      if (list) for (const v of list) out.push(v); else out.push(I[i], I[i + 1], I[i + 2]);
    }
    return {positions:new Float32Array(P), normals:new Float32Array(N), indices:new Uint32Array(out)};
  }
  // Where the strips are cut to follow the bend: every ~7.5 degrees of the full angle, at least 6 times.
  // The offsets are across the strip from its centre line.
  function offsets(b) {
    const count = Math.max(6, Math.ceil(Math.abs(b.angle) / 7.5));
    return Array.from({length:count + 1}, (_, k) => b.width * (k / count - 1 / 2));
  }
  function planesOf(P) {
    return P.pieces.filter(p => p.strip != null && p.chain.length).flatMap(({strip, box}) => {
      const b = P.bends[strip], n = [b.axis.normal[0], -b.axis.normal[1]], d = n[0] * b.a[0] - n[1] * b.a[1], round = [box[0] - 0.1, -box[3] - 0.1, box[2] + 0.1, -box[1] + 0.1];
      return offsets(b).map(s => ({nx:n[0], ny:n[1], d:d + s, box:round}));
    });
  }
  // Where a segment crosses the lines the strip of a bend is drawn with, added to a list of places along it.
  function steps(f, a, b, ts) {
    const s = across(f, a), r = across(f, b);
    if (Math.abs(s - r) > 1e-5) for (const o of offsets(f)) {const t = (o - s) / (r - s); if (t > 1e-9 && t < 1 - 1e-9) ts.push(t);}
    return ts;
  }
  function cutSegment(P, a, b) {
    const ts = [0, 1], point = t => mix(a, b, t);
    for (const f of P.bends) if (f.folds) steps(f, a, b, ts);
    const all = [...new Set(ts)].sort((x, y) => x - y), curved = all.slice(1).map((t, i) => P.piece(point((t + all[i]) / 2)).strip != null);
    return all.filter((t, i) => i === 0 || i === all.length - 1 || curved[i - 1] || curved[i]).map(point);
  }

  // ---------------------------------------------------------------- fold mesh parts
  // Flat geometry with the cut planes applied, the bend chain of each vertex and, for the board, which
  // vertices are on its walls (computed once per source array).
  const sliced = new WeakMap();
  function prepared(part, P) {
    let c = sliced.get(part.positions);
    if (c && c.plan === P) return c;
    const g = slice(part, planesOf(P)), n = g.positions.length / 3, chains = new Array(n), known = new Map();
    // The faces that meet at a place share it.
    for (let v = 0; v < n; v++) {
      const x = g.positions[v * 3], y = g.positions[v * 3 + 1];
      let column = known.get(x);
      if (!column) known.set(x, column = new Map());
      if (!column.has(y)) column.set(y, chainAt(P, [x, -y]));
      chains[v] = column.get(y);
    }
    c = {plan:P, g, chains, walls:part.kind === "board" ? Float32Array.from(chains, (_, v) => Math.abs(g.normals[v * 3 + 2]) < 0.5 ? 1 : 0) : null};
    sliced.set(part.positions, c);
    return c;
  }
  // Returns new parts: board, stiffener, copper and silk meshes deformed per vertex,
  // components moved rigidly with the fold at their origin. t in [0, 1].
  function fold(parts, ctx) {
    const doc = ctx.doc, t = ctx.t == null ? 1 : +ctx.t;
    if (!(t > 0) || !hasBends(doc)) return parts;
    const P = plan(doc, ctx.defs || new Map((ctx.project?.library || []).map(d => [d.id, d]))), states = stateOf(P, t);
    if (!states.some(Boolean)) return parts;
    // Moves vertex k of a mesh in place: a board has hundreds of thousands, at every frame of the animation.
    const move = (M, pos, nor, k) => {
      const x = pos[k], y = pos[k + 1], z = pos[k + 2], u = nor[k], v = nor[k + 1], w = nor[k + 2];
      for (let r = 0; r < 3; r++) {
        pos[k + r] = M[r] * x + M[4 + r] * y + M[8 + r] * z + M[12 + r];
        nor[k + r] = M[r] * u + M[4 + r] * v + M[8 + r] * w;
      }
    };
    return parts.map(part => {
      if (part.kind === "component") return {...part, matrix:new Float32Array(times(matrixAt(P, [part.matrix[12], -part.matrix[13]], t, states), part.matrix))};
      if (!part.positions?.length) return part;
      const {g, chains, walls} = prepared(part, P), pos = new Float32Array(g.positions), nor = new Float32Array(g.normals);
      let chain = null, past = null;
      for (let v = 0, k = 0; v < chains.length; v++, k += 3) {
        if (!chains[v].length) continue;
        if (chains[v] !== chain) past = pastOf(states, chain = chains[v]);
        const within = turnIn(states, chain, pos[k], pos[k + 1]);
        if (within) move(within, pos, nor, k);
        if (past !== STILL) move(past, pos, nor, k);
      }
      return {...part, positions:pos, normals:nor, indices:g.indices, ...(walls && {walls})};
    });
  }

  return Object.freeze({hasBends, plan, fold, matrixAt, pointAt, chainAt, stateOf, through, cutSegment, slice});
})();
