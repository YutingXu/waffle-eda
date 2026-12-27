"use strict";
// Where the boards of a product assembly (assembly.js) stand, whether the contacts of boards that touch meet, and
// whether the boards keep clear of each other. children is the Map of assembly.js. Children are only read.
//
//   poses(product, children)                          -> {matrices: Map(instance -> 16 numbers, column-major), findings}
//   seat(product, children, mate, {instance, height}) -> the pose that puts one board of a direct connection on the other
//   clearance(product, children, {gap, modelMesh})    -> {complete, gap, findings, mates, simplified}
//   meshes(product, children, {source, variant})      -> {parts}, one board and its bodies as typed arrays, for the 3D view (assembly-3d.js)
//
// The frame is that of a STEP file: mm, X right and Y up seen from the top, z = 0 at the underside of the board. A contact
// lies in the middle of its land, on the outer face of the copper. A pose puts the board's own contact (datum, or its
// origin) at `at` from a contact of another board (on, or the origin of the product), turned about X, then Y, then Z.
// Flexible boards are placed and checked flat.
globalThis.WaffleAssemblyFit = (() => {
  const G = globalThis, S = G.WaffleAssembly, C = G.WaffleCollision3D, Land = G.WaffleResolvedLand, {EPS, dot, sub, inset, bvhDepthAlong} = G.WaffleMeshDistance;
  const {point, direction, bounds} = G.WaffleGeometry.affine3D, {eulerPlacement} = G.WaffleSTEP;
  const GAP = 1, FACES = ["Top", "Bottom"];
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0, round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits + 0, mm = v => round(v, 3) + " mm";
  const some = (list, limit = 6) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : "");
  const count = (n, one, many) => n + " " + (n === 1 ? one : many);
  const boardOf = s => s.project.documents.find(d => d.id === s.board), defsOf = project => new Map(project.library.map(d => [d.id, d]));
  const finding = (kind, severity, ids, text, ends, more) => ({key: JSON.stringify([kind, ...ids]), kind, severity, overridable: true, text, ends, ...more});

  // ------------------------------------------------------------------ positions
  // The height of the outer copper of a board: (side, at) -> z. The places of a flexible board have their own.
  function surface(s) {
    const M = G.WaffleGeometryMaterial, doc = boardOf(s), defs = defsOf(s.project), datum = M.datum(doc, defs), places = M.places(G.WaffleRigidFlex.regionsResolved(doc, defs), datum);
    return (side, at) => {
      const place = places?.at(at), foil = (place || datum).copper.get(place ? place.foil[side] : side);
      return (foil || place?.body || datum.substrate || [0, 0])[side === "Top" ? 1 : 0];
    };
  }
  // One read of a product: its rows, the selection of each installed board, contact(instance, contact, interface?) of
  // assembly.js, and where the lands of a board are.
  function open(product, children) {
    const {selected, missing, contact} = S.select(product, children), rows = S.read(product), heights = new Map();
    return {...rows, missing, contact, at: new Map(selected.map(s => [s.path[0], s])), nameOf: id => rows.instances.get(id)?.name ?? "A removed board",
      spot: (s, {at}, side) => [at[0], -at[1], add(heights, s.contacts, () => surface(s))(side, at)]};
  }
  // The faces a pad of a contact can be touched on. A plated hole has two, that of its part first.
  const facesOf = (s, {ownerId, side}) => side !== "Multi" ? [side] : boardOf(s).items.find(i => i.id === ownerId)?.layer === "Bottom" ? ["Bottom", "Top"] : FACES;
  // The point a pose means by a contact: its first pad.
  const datumOf = (view, s, [pad]) => view.spot(s, pad, facesOf(s, pad)[0]);

  function placed(view) {
    const {instances, at, contact, nameOf} = view, matrices = new Map(), done = new Set(), findings = [];
    // The place of a contact that a pose names: null for the origin, undefined when there is none. A board that could not be read is told elsewhere.
    function named(id, instance, wanted) {
      const c = contact(instance, wanted), s = at.get(instance);
      if (c.pads) return datumOf(view, s, c.pads);
      if (c.found !== "unread") findings.push(finding("pose-unresolved", "Warning", [id, wanted], nameOf(id) + " has no position. " + (instance === id ? "Its own contact it is placed by" : "The contact of " + nameOf(instance) + " it stands on") +
        " is gone or is not one place on the board.", [c.end], {reason: "contact"}));
    }
    function place(id, chain) {
      const pose = instances.get(id)?.pose, loop = chain.indexOf(id);
      if (loop >= 0) {
        const round = chain.slice(loop).sort(order);
        findings.push(finding("pose-unresolved", "Warning", round, round.map(nameOf).join(", ") + (round.length > 1 ? " stand on each other in a circle, so none of them has a position." : " stands on itself, so it has no position."),
          round.map(instance => ({instance})), {reason: "circle"}));
      } else if (!done.has(id) && pose && at.has(id)) {
        const own = pose.datum === null ? [0, 0, 0] : named(id, id, pose.datum), base = pose.on && place(pose.on.instance, [...chain, id]), on = pose.on && named(id, pose.on.instance, pose.on.contact);
        if (own && (!pose.on || base && on)) {
          const local = C.mul4(eulerPlacement(pose.at, pose.turn).matrix, eulerPlacement(own.map(v => -v)).matrix);
          matrices.set(id, pose.on ? C.mul4(C.mul4(base, eulerPlacement(on).matrix), local) : local);
        }
      }
      done.add(id);
      return matrices.get(id);
    }
    for (const id of instances.keys()) place(id, []);
    return {matrices, findings};
  }
  const poses = (product, children) => placed(open(product, children));

  // The contacts of a connection, in pairs of which both are there.
  const pairsOf = (view, mate) => mate.pins.map(p => ({pin: p, a: view.contact(mate.from[0], p.from, mate.from[1]), b: view.contact(mate.to[0], p.to, mate.to[1])})).filter(({a, b}) => a.pads && b.pads);

  // The pose of one board of a direct connection (instance, default the one it goes to) on the other, so that their lands
  // face each other `height` apart and lie over each other as well as they can. One contact alone does not say how the board
  // is turned: it is not. Whether every contact then meets, clearance tells.
  function seat(product, children, id, {instance, height = 0} = {}) {
    const view = open(product, children), mate = view.mates.get(id) || fail("There is no connection " + id + " in this product."), sides = [mate.from[0], mate.to[0]], moving = instance ?? sides[1];
    if (mate.harness) fail(mate.name + " is a harness, so it does not say where the boards are.");
    if (!sides.includes(moving) || sides[0] === sides[1]) fail(view.nameOf(moving) + " cannot be placed by " + mate.name + ", which connects " + sides.map(view.nameOf).join(" and ") + ".");
    if (!Number.isFinite(height) || height < 0) fail("Give the height between the contacts in mm, 0 or more.");
    const base = sides.find(i => i !== moving);
    for (let on = base, seen = new Set(); on && !seen.has(on); on = view.instances.get(on)?.pose?.on?.instance) {
      if (on === moving) fail(view.nameOf(base) + " stands on " + view.nameOf(moving) + ". Place " + view.nameOf(base) + " instead, or take its position away first.");
      seen.add(on);
    }
    const pairs = pairsOf(view, mate).map(({a, b}) => moving === sides[0] ? {own: a, on: b} : {own: b, on: a});
    if (!pairs.length) fail("No contact of " + mate.name + " can be read on both boards.");
    // The faces on which every contact of a board has a pad. A contact may have pads on both.
    const [faces, floors] = ["own", "on"].map(k => {
      const each = pairs.map(({[k]: {end, pads}}) => new Set(pads.flatMap(pad => facesOf(view.at.get(end.instance), pad)))), all = [...each[0]].filter(side => each.every(own => own.has(side)));
      return all.length ? all : fail("The contacts of " + view.nameOf(pairs[0][k].end.instance) + " in " + mate.name + " are on both faces of the board, so they cannot lie on another one.");
    });
    const [s, under] = ["own", "on"].map(k => view.at.get(pairs[0][k].end.instance));
    let best = null;
    for (const floor of floors) for (const face of faces) {
      // The board lies as it is when its contacts look the other way than those under it, else turned over about X.
      const over = face === floor, on = (pads, side, of, flip) => pads.filter(pad => facesOf(of, pad).includes(side)).map(pad => ({pad, p: [pad.at[0], flip ? pad.at[1] : -pad.at[1]]}));
      const found = alignment(pairs.map(pair => [on(pair.own.pads, face, s, over), on(pair.on.pads, floor, under, false)]));
      if (!best || better(found, best)) best = {...found, face, floor, over};
    }
    const {over, floor, face, angle, shift, first: [mine, its]} = best, turn = [over ? 180 : 0, 0, round(angle * 180 / Math.PI, 9)];
    const rise = view.spot(under, its.pad, floor)[2] + (floor === "Top" ? height : -height) - (over ? -1 : 1) * view.spot(s, mine.pad, face)[2];
    const own = point(eulerPlacement([...shift, rise], turn).matrix, datumOf(view, s, pairs[0].own.pads)), on = datumOf(view, under, pairs[0].on.pads);
    // As fine as a file keeps lengths (1 nm).
    return {datum: pairs[0].own.end.contact, on: {instance: base, contact: pairs[0].on.end.contact}, at: sub(own, on).map(v => round(v, 6)), turn};
  }
  // The turn and shift in the plane that lay one pad of each contact over one of its partner's: list is [pads, partner's pads] of
  // each, a pad {p: [x, y]}. off: what is left between them, squared. rest: the same for every pad, which tells the place where
  // all pads meet from one where some do.
  const better = (a, b) => a.off < b.off - EPS || a.off < b.off + EPS && a.rest < b.rest - EPS;
  function alignment(list) {
    const least = (a, b, off) => a.flatMap(x => b.map(y => [x, y])).reduce((m, pair) => off(pair) < off(m) - EPS ? pair : m);
    let best = null;
    for (const start of startsOf(list)) {
      let chosen = start, fit;
      for (let turn = 0, last = null; turn < 16 && !(last?.length === chosen.length && last.every(([x, y], i) => x === chosen[i][0] && y === chosen[i][1])); turn++) {
        const [p0, q0] = [0, 1].map(k => [0, 1].map(c => chosen.reduce((n, pair) => n + pair[k].p[c], 0) / chosen.length));
        let along = 0, across = 0;
        for (const [{p: [x, y]}, {p: [u, v]}] of chosen) {
          const [a, b, c, d] = [x - p0[0], y - p0[1], u - q0[0], v - q0[1]];
          along += a * c + b * d; across += a * d - b * c;
        }
        const angle = Math.hypot(along, across) > EPS ? Math.atan2(across, along) : 0, [cos, sin] = [Math.cos(angle), Math.sin(angle)], shift = [q0[0] - cos * p0[0] + sin * p0[1], q0[1] - sin * p0[0] - cos * p0[1]];
        const off = ([{p: [x, y]}, {p: [u, v]}]) => (cos * x - sin * y + shift[0] - u) ** 2 + (sin * x + cos * y + shift[1] - v) ** 2;
        last = chosen; chosen = list.map(([a, b]) => least(a, b, off));
        fit = {angle, shift, first: chosen[0], off: chosen.reduce((n, pair) => n + off(pair), 0), rest: list.reduce((n, [a, b]) => n + a.reduce((m, x) => m + Math.min(...b.map(y => off([x, y]))), 0), 0)};
      }
      if (!best || better(fit, best)) best = fit;
      if (best.rest < EPS) break;   // every pad meets
    }
    return best;
  }
  // The pairs of pads that alignment starts from. Two contacts say how a board lies: those with one pad each, or else every choice of
  // pads of the two with the fewest, those first whose pads are as far apart on both boards.
  const STARTS = 500, PADS = 24;   // no more than these, of a contact with very many pads
  function startsOf(list) {
    const pairs = ([a, b]) => a.slice(0, PADS).flatMap(x => b.slice(0, PADS).map(y => [x, y])), size = ([a, b]) => a.length * b.length, single = list.filter(c => size(c) === 1);
    if (single.length > 1 || list.length < 2) return [(list.length < 2 ? list : single).map(([[x], [y]]) => [x, y])];
    const [one, two] = [...list].sort((a, b) => size(a) - size(b)).map(pairs), apart = (a, b) => Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]);
    return one.flatMap(a => two.map(b => ({start: [a, b], off: Math.abs(apart(a[0], b[0]) - apart(a[1], b[1]))}))).sort((a, b) => a.off - b.off).slice(0, STARTS).map(s => s.start);
  }

  // ------------------------------------------------------------------ contacts that meet
  // How the lands of two contacts lie to each other: {height, off, meets, n} for the faces that look at each other, or null.
  // height: the greater of the two that are measured square to either land, so that the order of a and b does not matter. off: how far
  // their centres are beside each other. n: the way the land of a looks.
  function facing(view, matrices, a, b) {
    const [A, B] = [a, b].map(({end, pads}) => {
      const s = view.at.get(end.instance), M = matrices.get(end.instance);
      return pads.flatMap(pad => facesOf(s, pad).map(side => ({pad, M, p: point(M, view.spot(s, pad, side)), n: direction(M, [0, 0, side === "Top" ? 1 : -1])})));
    });
    // Whether p, seen square to the other board, lies on its land.
    const over = ({pad, M}, p) => { const d = sub(p, M.slice(12, 15)); return Land.distance(pad.land, [dot(M.slice(0, 3), d), -dot(M.slice(4, 7), d)], pad.at, pad.angle, pad.mirror) <= C.CONTACT; };
    let best = null;
    for (const x of A) for (const y of B) {
      const d = sub(y.p, x.p), height = Math.max(dot(d, x.n), -dot(d, y.n));
      if (dot(x.n, y.n) > -EPS || height < -C.CONTACT) continue;
      const found = {height, off: Math.sqrt(Math.max(0, dot(d, d) - height * height)), meets: over(x, y.p) || over(y, x.p), n: x.n};
      if (!best || found.meets > best.meets || found.meets === best.meets && found.off < best.off) best = found;
    }
    return best;
  }

  // ------------------------------------------------------------------ clearance
  // The solids of one board in its own frame, and what of it cannot be looked at: {solids: [{id: a part's, "board" or
  // "enclosure", called, box, guessed, body | tris}], gaps: [{id, ref, reason}], estimated: [{id, ref, guessed}], flat: it bends}. A part
  // without a body has a size estimated from its footprint. guessed: nor does it have a height, so nobody knows how high it stands.
  function solidsOf(s, modelMesh) {
    const doc = boardOf(s), defs = defsOf(s.project);
    try {
      const B = C.bodies(doc, defs, {project: s.project, variant: s.variant?.id ?? null, holes: true, modelMesh}), board = C.boardBVH(B.model, {tolerance: C.CHORD}), found = C.resolveEnclosure(doc), unread = C.unreadEnclosure(found);
      const list = B.list.filter(b => !b.bare), lost = new Set(B.gaps.map(g => g.id)), gaps = [...B.gaps, ...(unread ? [unread] : [])];
      const PB = G.WafflePartBody, isGuess = ({source, item}) => { const shown = source === "generated" && PB.bodySource(s.project, doc, item, defs, s.variant?.id ?? null); return !!shown && PB.paramHeight(shown.item, shown.mDef) === null; };
      const guessed = new Set(list.filter(isGuess)), estimated = new Map(list.filter(b => b.source === "generated" && !lost.has(b.id)).map(b => [b.id, {id: b.id, ref: b.ref, guessed: guessed.has(b)}]));
      // The model of a board without an outline is a rectangle round what is on it: no board to measure to.
      const drawn = doc.outline?.length >= 3 && board.count > 0;
      if (!drawn) gaps.push({id: null, ref: "The board", reason: "no outline"});
      return {solids: [...(drawn ? [{id: "board", called: "the board", box: board.box, tris: board.tris}] : []), ...(found.enc ? [{id: "enclosure", called: "the enclosure " + found.enc.name, box: found.enc.bvh.box, tris: found.enc.tris}] : []),
        ...list.map(body => ({id: body.id, called: (body.ref || "a 3D body") + (body.source === "generated" ? ", its size estimated" : ""), ref: body.ref, box: body.box, guessed: guessed.has(body), body}))], gaps, estimated: [...estimated.values()], flat: G.WaffleFlexFold.hasBends(doc)};
    } catch (error) { return {solids: [], gaps: [{id: null, ref: "The board", reason: error.message}], estimated: [], flat: false}; } // silent: probe. The gap reports it, so the answer is incomplete.
  }
  // A solid where its board stands. Its triangles are only made when something is near it, and drawn in (what only touches it
  // does not reach them) when something touches it.
  function standing({box, body, tris, ...solid}, instance, T) {
    let tree, drawn;
    const make = () => {
      if (body) return C.bvhOf({...body, M: C.mul4(T, body.M), stepMatrix: body.stepMatrix && C.mul4(T, body.stepMatrix)});
      const out = new Float64Array(tris.length);
      for (let i = 0; i < tris.length; i += 3) out.set(point(T, [tris[i], tris[i + 1], tris[i + 2]]), i);
      return C.buildBVH(out);
    };
    const whole = () => tree ??= make();
    return {...solid, instance, box: bounds(T, box), tree: whole, core: () => drawn ??= C.buildBVH(inset(whole().tris, C.CONTACT))};
  }
  // {depth} of two solids that go into each other (at least that deep), {distance} of two less than gap apart, or null.
  // Solids that only touch, a board on a spacer, are 0 apart.
  function meet(p, q, gap) {
    const a = p.tree(), b = q.tree();
    if (!a?.count || !b?.count) return null;
    const r = C.bvhMeshDistance(a, b, gap, {collectHits: true, penetration: true});
    if (!r) return null;
    const at = r.pA.map(v => round(v, 4));
    // They go into each other when they still meet with either one drawn in: a mark in the top of a part, thinner than that, comes out
    // of the part that is drawn in. The one with fewer triangles goes first, so a board that a hundred parts touch is seldom drawn in.
    const mine = () => C.bvhMeshDistance(p.core(), b, 0)?.hit, its = () => C.bvhMeshDistance(a, q.core(), 0)?.hit, inside = () => a.count <= b.count ? mine() && its() : its() && mine();
    if (r.hit && (r.penetration > C.CONTACT || inside())) return {depth: round(r.penetration, 4), at};
    return r.d < gap - EPS ? {distance: round(r.d, 4), at} : null;
  }
  // complete: every row, board and contact of a direct connection was read, every board has a position, and every part has a body or
  //   at least a height.
  // findings: those of poses, contact-apart, boards-collide and boards-close with at: the place in the product, and fit-unchecked with a
  //   reason of UNCHECKED. In the order of a report's, what was not looked at at all before what is only less exact.
  // mates: [{mate, height: [least, most] | null, compression: at least | null}], the direct connections whose boards both stand: how
  //   far apart their lands are, and how far a part with a contact goes into what it touches, square to the lands. A part whose
  //   height is not known tells nothing of that.
  // simplified: [{source, variant, object, ref, reason}], the parts that take part with less than their own body, or without one.
  // modelMesh: as WaffleCollision3D.bodies takes it, for STEP models a project only refers to.
  const UNCHECKED = ["position", "contact", "model", "size", "flexible", "estimate"];
  function clearance(product, children, {gap = GAP, modelMesh} = {}) {
    if (!Number.isFinite(gap) || gap < 0) fail("Give the clearance between boards in mm, 0 or more.");
    const view = open(product, children), {instances, sources, at, nameOf} = view, {matrices, findings} = placed(view), boards = new Map(), list = [], simplified = [];
    for (const [instance, T] of matrices) {
      const s = at.get(instance), {solids} = add(boards, s.contacts, () => ({...solidsOf(s, modelMesh), source: sources.get(instances.get(instance).source), variant: s.variant}));
      list.push(...solids.map(solid => standing(solid, instance, T)));
    }

    const unchecked = (reason, ids, text, ends = []) => findings.push(finding("fit-unchecked", "Hint", [reason, ...ids], text, ends, {reason}));
    // What a contact is touched on: its part, or the board when no body stands there. Of a part with a guessed size nobody knows.
    const standsAt = new Map(list.map(v => [JSON.stringify([v.instance, v.id]), v])), touched = ({instance, object, ref}) => {
      const solid = ref !== undefined && standsAt.get(JSON.stringify([instance, object]));
      return !solid ? ["board"] : solid.guessed ? [object, "board"] : [object];
    };
    // touching: two solids -> the connections they touch by, with the way the land of the board under them looks.
    const mates = [], touching = new Map(), pairKey = (a, b) => JSON.stringify([a, b].sort(([i, x], [j, y]) => order(i, j) || order(x, y)));
    for (const mate of view.mates.values()) if (!mate.harness && [mate.from, mate.to].every(([i]) => matrices.has(i))) {
      const row = {mate: mate.id, height: null, compression: null};
      mates.push(row);
      const pairs = pairsOf(view, mate), lost = mate.pins.length - pairs.length;
      if (lost) unchecked("contact", [mate.id], mate.name + ": " + lost + " of " + count(mate.pins.length, "contact pair", "contact pairs") + (lost === 1 ? " is" : " are") + " not compared, because a contact is gone or cannot be read.",
        [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face})));
      for (const {pin, a, b} of pairs) {
        const lie = facing(view, matrices, a, b), [X, Y] = [a, b].map(({end}) => touched(end));
        // A part with a contact touches the other contact's part and board. Two bare lands touch board to board. Contacts that look
        // away from each other excuse nothing.
        if (lie) for (const x of new Set([...X, "board"])) for (const y of new Set([...Y, "board"])) if (x !== "board" || y !== "board" || X.includes(x) && Y.includes(y))
          add(touching, pairKey([a.end.instance, x], [b.end.instance, y]), () => new Map()).set(row, {under: a.end.instance, n: lie.n});
        if (lie) row.height = [Math.min(row.height?.[0] ?? Infinity, round(lie.height, 4)), Math.max(row.height?.[1] ?? -Infinity, round(lie.height, 4))];
        if (!lie?.meets) findings.push(finding("contact-apart", "Error", [mate.id, pin.from, pin.to], mate.name + ": " + [a, b].map(({end}) => nameOf(end.instance) + " " + end.name).join(" and ") +
          (lie ? " do not meet. They are " + mm(lie.off) + " beside each other." : " do not face each other."), [a.end, b.end], {reason: lie ? "beside" : "turned", ...(lie && {values: [round(lie.off, 4), round(lie.height, 4)]})}));
      }
    }

    // A part may have several bodies: the worst of each two parts is told.
    const worst = new Map(), badness = f => f.depth ?? -1 - f.distance;
    C.pairs(list, gap + EPS, true, (p, q) => {
      if (p.instance === q.instance) return;
      const [a, b] = order(p.instance, q.instance) < 0 ? [p, q] : [q, p], found = meet(a, b, gap), key = pairKey([a.instance, a.id], [b.instance, b.id]), rows = touching.get(key);
      if (!found || rows && found.depth === undefined) return;
      if (rows && (a.id !== "board" || b.id !== "board")) {
        if (!a.guessed && !b.guessed) for (const [row, {under, n}] of rows) {
          const [low, high] = a.instance === under ? [a, b] : [b, a];
          row.compression = Math.max(row.compression ?? 0, found.depth, round(bvhDepthAlong(low.tree(), high.tree(), n), 4));
        }
        return;
      }
      if (!worst.has(key) || badness(found) > badness(worst.get(key))) worst.set(key, {...found, a, b});
    });
    for (const {a, b, depth, distance, at: where} of worst.values()) {
      const ends = [a, b].map(({instance, id, ref}) => ({instance, project: at.get(instance).owner.id, pcb: at.get(instance).board, ...(ref === undefined ? {part: id} : {object: id, ref})}));
      const [x, y] = [a, b].map(v => nameOf(v.instance) + " (" + v.called + ")"), hit = depth !== undefined, told = round(depth, 3) > 0;
      findings.push(finding(hit ? "boards-collide" : "boards-close", hit ? "Error" : "Warning", [a.instance, a.id, b.instance, b.id],
        x + " and " + y + (hit ? " go into each other" + (told ? " by at least " + mm(depth) : "") + "." : distance ? " are " + mm(distance) + " apart. The clearance is " + mm(gap) + "." : " touch. The clearance is " + mm(gap) + "."),
        ends, {at: where, values: hit ? told ? [depth] : [] : [distance, gap]}));
    }

    const apart = [...instances.keys()].filter(id => !matrices.has(id));
    if (apart.length) unchecked("position", [], count(apart.length, "board is", "boards are") + " not checked for clearance: " + some(apart.map(id => nameOf(id) + (at.has(id) ? " has no position" : " cannot be read"))) + ".", apart.map(instance => ({instance})));
    for (const {source, variant, gaps, estimated, flat} of boards.values()) {
      const ids = [source.id, variant?.id ?? null], name = source.name + (variant ? " (" + variant.name + ")" : "");
      simplified.push(...[...gaps, ...estimated.map(p => ({...p, reason: p.guessed ? "no 3D body or height: its size is guessed from the footprint" : "no 3D body: its size is estimated from the footprint and its height"}))].map(({id, ref, reason}) => ({source: source.id, variant: ids[1], object: id, ref, reason})));
      if (gaps.length) unchecked("model", ids, name + " is not checked in full: " + some(gaps.map(g => (g.ref || "a 3D body") + " (" + g.reason + ")")) + ".");
      const [guesses, rest] = [true, false].map(v => estimated.filter(p => p.guessed === v).map(p => p.ref));
      if (guesses.length) unchecked("size", ids, name + " has " + count(guesses.length, "part", "parts") + " without a 3D body or a height, so the size is only a guess: " + some(guesses) + ".");
      if (rest.length) unchecked("estimate", ids, name + " has " + count(rest.length, "part", "parts") + " without a 3D body. The size is estimated from the footprint and the height: " + some(rest) + ".");
      if (flat) unchecked("flexible", ids, name + " is flexible. It is placed and checked flat.");
    }
    const rank = {Error: 0, Warning: 1, Hint: 2};
    return {complete: !view.problems.length && !findings.some(f => f.kind === "pose-unresolved" || f.kind === "fit-unchecked" && f.reason !== "estimate"), gap, mates, simplified,
      findings: findings.sort((a, b) => rank[a.severity] - rank[b.severity] || UNCHECKED.indexOf(a.reason) - UNCHECKED.indexOf(b.reason) || order(a.key, b.key))};
  }

  function meshes() { fail("The 3D view of a product is not built yet."); }

  return Object.freeze({GAP, poses, seat, clearance, meshes});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyFit;
