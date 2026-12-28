"use strict";
// Where the boards of a product assembly (assembly.js) stand, whether the contacts of boards that touch meet, and
// whether the boards keep clear of each other. children is the Map of assembly.js. Children are only read.
//
//   poses(product, children, {variant})               -> {matrices: Map(instance -> 16 numbers, column-major), findings}
//   seat(product, children, mate, {instance, height, variant}) -> the pose that puts one board of a direct connection on the other
//   clearance(product, children, {variant, gap, modelMesh, propose}) -> {complete, gap, findings, mates, simplified, cables}
//   cables(product, children, {variant, propose, modelMesh}) -> {cables, findings}, the way and the length of the flat cables alone
//   cableBodies(product, children, {variant, modelMesh}) -> [{run, cable, name, parts}], the cables as they stand in the product
//   meshes(product, children, {child, pcb, variant}) -> {parts}, one board and its bodies as typed arrays, for the 3D view (assembly-3d.js)
// variant: of the product, null for the base design (assembly-tree.js).
//
// The frame is that of a STEP file: mm, X right and Y up seen from the top, z = 0 at the underside of the board. A contact
// lies in the middle of its land, on the outer face of the copper. A pose puts the board's own contact (datum, or its
// origin) at `at` from a contact of another board (on, or the origin of the product), turned about X, then Y, then Z.
// A product inside another has a position as a board has, by the contacts that it publishes, and takes what is in it along. Positions
// come from everything that the product can have: a board stays where it is when the one it stands on is left out.
// Flexible boards are placed and checked flat.
globalThis.WaffleAssemblyFit = (() => {
  const G = globalThis, S = G.WaffleAssembly, C = G.WaffleCollision3D, Way = G.WaffleCableRoute, Land = G.WaffleResolvedLand, {EPS, dot, sub, inset, bvhDepthAlong} = G.WaffleMeshDistance;
  const {point, direction, bounds} = G.WaffleGeometry.affine3D, {eulerPlacement} = G.WaffleSTEP;
  const FACES = ["Top", "Bottom"], SEV_TITLE = {fatal: "Fatal", error: "Error", warning: "Warning", hint: "Hint"};
  const ruleOf = p => G.WaffleProjectRules?.betweenBoards ? G.WaffleProjectRules.betweenBoards(p) : G.WaffleAssemblyRows.clearance(p);
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0, round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits + 0, mm = v => round(v, 3) + " mm";
  const some = (list, limit = 6) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : "");
  const count = (n, one, many) => n + " " + (n === 1 ? one : many);
  const boardOf = s => s.project.documents.find(d => d.id === s.board), defsOf = project => new Map(project.library.map(d => [d.id, d]));
  const finding = (kind, severity, ids, text, ends, more) => ({key: JSON.stringify([kind, ...ids]), kind, severity, text, ends, ...more});
  const unassessed = (reason, text, ends = []) => ({code: "unassessed", domain: "assembly", reason, text, ends});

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
  // assembly.js, where the lands of a board are, and stand: the same with what is not installed, for the positions.
  function open(product, children, {variant} = {}) {
    const read = options => {
      const {selected, missing, contact, flat} = S.select(product, children, options), rows = flat.model, heights = new Map();
      return {...rows, flat, missing, contact, at: new Map(selected.map(s => [s.path[0], s])), nameOf: id => (rows.instances.get(id) ?? rows.places.get(id))?.name ?? "A removed board",
        spot: (s, {at}, side) => [at[0], -at[1], add(heights, s.contacts, () => surface(s))(side, at)]};
    }, view = read({variant});
    return {...view, stand: view.left.length ? read({variant, all: true}) : view};
  }
  // The faces a pad of a contact can be touched on. A plated hole has two, that of its part first.
  const facesOf = (s, {ownerId, side}) => side !== "Multi" ? [side] : boardOf(s).items.find(i => i.id === ownerId)?.layer === "Bottom" ? ["Bottom", "Top"] : FACES;
  // The point a pose means by a contact: its first pad.
  const datumOf = (view, s, [pad]) => view.spot(s, pad, facesOf(s, pad)[0]);

  const IDENTITY = eulerPlacement().matrix;
  // places(view).at(id, root): where a board or a product inside stands in the product, or in the product root that it is in.
  function placesOf({stand: view}) {
    const {instances, modules, at, contact, nameOf} = view, done = new Map(), findings = new Map(), row = id => instances.get(id) ?? modules.get(id);
    const say = (ids, ...rest) => { const f = finding("pose-unresolved", "Warning", ids, ...rest); findings.set(f.key, f); };
    // The place of a contact that a pose names, on its board, undefined when there is none. A board that could not be read is told elsewhere.
    function named(id, {instance, contact: wanted}, own) {
      const c = contact(instance, wanted), s = at.get(instance);
      if (c.pads) return datumOf(view, s, c.pads);
      if (c.found !== "unread") say([id, wanted], nameOf(id) + " has no position. " + (own ? "Its own contact it is placed by" : "The contact of " + nameOf(instance) + " it stands on") + " is gone or is not one place on the board.", [c.end], {reason: "contact", meta: {instances: [id]}});
    }
    function place(id, root = null, chain = []) {
      const pose = row(id)?.pose, up = row(id)?.up ?? null, loop = chain.indexOf(id), key = root + " " + id;
      if (id === root) return IDENTITY;
      if (loop >= 0) {
        const round = chain.slice(loop).filter(i => row(i).pose?.on).sort(order);
        say(round, round.map(nameOf).join(", ") + (round.length > 1 ? " stand on each other in a circle, so none of them has a position." : " stands on itself, so it has no position."), round.map(instance => ({instance})), {reason: "circle", meta: {instances: round}});
        return undefined;
      }
      if (done.has(key) || !pose || !at.has(id) && !modules.has(id)) return done.get(key);
      const {datum, on} = pose, next = [...chain, id], mine = datum ? named(id, datum, true) : [0, 0, 0], inner = datum && datum.instance !== id ? place(datum.instance, id) : IDENTITY;
      const base = on ? place(on.instance, root, next) : up === root ? IDENTITY : up === null ? undefined : place(up, root, next), under = on && named(id, on);
      if (mine && inner && base && (!on || under)) {
        const local = C.mul4(eulerPlacement(pose.at, pose.turn).matrix, eulerPlacement(point(inner, mine).map(v => -v)).matrix);
        done.set(key, C.mul4(base, on ? C.mul4(eulerPlacement(under).matrix, local) : local));
      }
      if (!done.has(key)) done.set(key, undefined);
      return done.get(key);
    }
    return {at: place, findings};
  }
  function placed(view) {
    const places = placesOf(view), matrices = new Map();
    for (const id of view.instances.keys()) { const M = places.at(id); if (M) matrices.set(id, M); }
    return {matrices, findings: [...places.findings.values()]};
  }
  const poses = (product, children, options) => placed(open(product, children, options));
  // The turns about X, then Y, then Z that a matrix makes, in degrees.
  function turnOf(m) {
    const flat = Math.hypot(m[0], m[1]) < EPS, deg = v => round(v * 180 / Math.PI, 9);
    return [flat ? Math.atan2(-m[9], m[5]) : Math.atan2(m[6], m[10]), Math.atan2(-m[2], Math.hypot(m[0], m[1])), flat ? 0 : Math.atan2(m[1], m[0])].map(deg);
  }

  // The contacts of a connection, in pairs of which both are there.
  const pairsOf = (view, mate) => mate.pins.map(p => ({pin: p, a: view.contact(mate.from[0], p.from, mate.from[1]), b: view.contact(mate.to[0], p.to, mate.to[1])})).filter(({a, b}) => a.pads && b.pads);

  // The pose of one board of a direct connection (instance, default the one it goes to) on the other, so that their lands
  // face each other `height` apart and lie over each other as well as they can. One contact alone does not say how the board
  // is turned: it is not. Whether every contact then meets, clearance tells.
  function seat(product, children, id, {instance, height = 0, variant = null} = {}) {
    const {stand: view} = open(product, children, {variant}), mate = view.mates.get(id) || fail("There is no connection " + id + " in this product."), raw = view.top.mates.get(id), sides = [raw.from[0], raw.to[0]], moving = instance ?? sides[1];
    if (mate.harness) fail(mate.name + " is a harness, so it does not say where the boards are.");
    if (!sides.includes(moving) || sides[0] === sides[1]) fail(view.nameOf(moving) + " cannot be placed by " + mate.name + ", which connects " + sides.map(view.nameOf).join(" and ") + ".");
    if (!Number.isFinite(height) || height < 0) fail("Give the height between the contacts in mm, 0 or more.");
    const base = sides.find(i => i !== moving);
    const row = id => view.instances.get(id) ?? view.modules.get(id);
    for (let on = base, seen = new Set(); on && !seen.has(on); on = row(on)?.pose?.on?.instance ?? row(on)?.up) {
      if (on === moving || on.startsWith(moving + "/")) fail(view.nameOf(base) + " stands on " + view.nameOf(moving) + ". Place " + view.nameOf(base) + " instead, or take its position away first.");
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
    const own = point(eulerPlacement([...shift, rise], turn).matrix, datumOf(view, s, pairs[0].own.pads)), on = datumOf(view, under, pairs[0].on.pads), [{own: {end}, on: {end: stood}}] = pairs;
    // A product that is moved turns the other way from its board inside.
    const inner = end.instance === moving ? IDENTITY : placesOf({stand: view}).at(end.instance, moving) ?? fail(view.nameOf(end.instance) + " has no position in " + view.places.get(moving).title + ". Place it there first.");
    const back = [inner[0], inner[4], inner[8], 0, inner[1], inner[5], inner[9], 0, inner[2], inner[6], inner[10], 0, 0, 0, 0, 1];
    // As fine as a file keeps lengths (1 nm).
    return {datum: end.as?.contact ?? end.contact, on: {instance: base, contact: stood.as?.contact ?? stood.contact}, at: sub(own, on).map(v => round(v, 6)), turn: end.instance === moving ? turn : turnOf(C.mul4(eulerPlacement([0, 0, 0], turn).matrix, back))};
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

  // ------------------------------------------------------------------ flat cables
  // Assumed, because nothing in a project tells it. A ribbon lies 10 mm over the board in the socket of an upright header, and 15 mm
  // in front of a right-angle one, 4.5 mm high. An FFC reaches 4 mm into its connector, 1 mm high. So a length is good to about 3 mm.
  const AT = {up: 10, front: 15, high: 4.5, ffc: 1, inserted: 4}, NEAR = 3, SOCKET = {below: 7.5, above: 3.5, wider: 7.6};
  const COLOR = {strip: [.64, .65, .68], mark: [.74, .15, .13], socket: [.13, .13, .14]};
  // The cable as its way takes it. A maker that gives no least radius gets ten times the thickness.
  function stockOf({kind, ways, pitch, ribbon}) {
    const thickness = G.WaffleAssemblyCable.thickOf({kind, ribbon});
    return {width: (kind === "ffc" ? ways + 1 : ways) * pitch, thickness, radius: ribbon?.radius ?? 10 * thickness, assumed: ribbon?.radius === undefined, mark: (kind === "ffc" ? 1.5 : 1) * pitch};
  }
  // The end of a cable in the product: {p, t, w, n, out, up, lead: how far it goes straight on}, or null when its board or it has no place.
  function endAt({view, matrices}, kind, plug, frame = plug.frame) {
    const T = matrices.get(plug.instance);
    if (!T || !frame) return null;
    const {t, w, n, middle, out, upright} = frame, side = kind === "ribbon" && upright ? out[2] > 0 ? "Top" : "Bottom" : plug.about.side, up = [0, 0, side === "Top" ? 1 : -1];
    const own = view.spot(view.at.get(plug.instance), {at: [middle[0], -middle[1]]}, side), [high, front] = kind === "ffc" ? [AT.ffc, 0] : upright ? [AT.up, 0] : [AT.high, AT.front];
    return {p: point(T, own.map((v, i) => v + high * up[i] + front * out[i])), ...Object.fromEntries(Object.entries({t, w, n, out, up}).map(([k, v]) => [k, direction(T, v)])), lead: kind === "ffc" ? AT.inserted : 0};
  }
  // How far a cable that leaves an end along t goes on until it is past the edge of its board.
  function pastEdge(T, box, p, t) {
    const [q, d] = [sub(p, T.slice(12, 15)), t].map(v => [0, 4].map(i => dot(T.slice(i, i + 3), v)));
    if (Math.hypot(...d) < .5 || q.some((v, i) => v < box[i] || v > box[i + 3])) return 0;
    return Math.min(...d.map((v, i) => Math.abs(v) < EPS ? Infinity : ((v > 0 ? box[i + 3] : box[i]) - q[i]) / v));
  }
  // The solids of a way as the clearance check takes them.
  const piecesOf = (way, stock, more) => Way.solids(way, stock).map(({body: {loops: [loop], z0, z1}, matrix: M}) => {
    const flat = G.WaffleSTEP.flattenLoop(loop, C.CHORD), pts = Array.from({length: flat.length / 2}, (_, i) => [flat[2 * i], flat[2 * i + 1]]), [xs, ys] = [0, 1].map(i => pts.map(p => p[i]));
    return standing({...more, box: bounds(M, [Math.min(...xs), Math.min(...ys), z0, Math.max(...xs), Math.max(...ys), z1]), body: {pts, holes: null, z0, z1, M, hasStepMesh: false}}, null, IDENTITY);
  });
  // The boards of two ends, and whether a way keeps out of them.
  const slabsOf = ({list}, ...ends) => list.filter(v => v.id === "board" && ends.some(end => v.instance === end.instance));
  const freeOf = (slabs, stock) => way => { let hit = false; if (slabs.length) C.pairs([...piecesOf(way, {...stock, mark: 0}), ...slabs], EPS, true, (p, q) => { hit ||= (p.instance === null) !== (q.instance === null) && meet(p, q, 0)?.depth !== undefined; }); return !hit; };
  // The shortest way found between two ends that keeps out of their own boards, by going round what is in the way. A way with folds is also
  // tried with the folds further on, past an edge. When none does, the shortest one: that it goes through a board is told then.
  function between(stage, a, b, stock) {
    const {matrices} = stage, slabs = slabsOf(stage, a, b), free = freeOf(slabs, stock);
    const leads = [[a, 1], [b, -1]].map(([end, k]) => { const board = slabs.find(v => v.instance === end.instance), past = board ? pastEdge(matrices.get(end.instance), board.own, end.p, end.t.map(v => k * v)) : 0, most = Math.max(end.lead, past + stock.thickness + .5); return past > 0 ? PARTS.map(k => end.lead + k * (most - end.lead)) : [end.lead]; });
    const ways = Way.routes(a, b, stock, [a.lead, b.lead]), [first] = ways, told = (way, free) => ({...way, free});
    if (!first || free(first)) return first ? told(first, true) : null;
    const solids = slabs.map(v => v.tree().tris);
    let clear = null;
    const shorter = way => !clear || costOf(way, stock) < costOf(clear, stock);
    if (ways.some(way => way.creases)) for (const lead of leads[0].flatMap(m => leads[1].map(n => [m, n]))) {
      const list = lead[0] === a.lead && lead[1] === b.lead ? ways.slice(1) : Way.routes(a, b, stock, lead);
      clear = list.filter(shorter).find(free) ?? clear;
    }
    for (const way of ways) if (shorter(way)) { const round = Way.past(way, stock, solids, clear ? costOf(clear, stock) - costOf(way, stock) + way.length : Infinity); if (round && free(round)) clear = round; }
    return clear ? told(clear, true) : told(first, false);
  }
  // The way at the length the cable has, clear of the two boards when such a shape is found. Round an edge it may also go at a greater distance.
  function shapeOf(stage, a, b, stock, way, has) {
    const slabs = slabsOf(stage, a, b), up = a.up.map((v, k) => v + b.up[k]), clear = way => way && Way.shaped(way, has, up, freeOf(slabs, stock));
    let shape = way.free ? clear(way) : null;
    for (const away of way.free ? [8, 4, 2, 1, .5] : []) shape ??= clear(Way.past(way.direct ?? way, stock, slabs.map(v => v.tree().tris), has, away));
    return shape ?? (way.free ? null : Way.shaped(way, has, up));
  }
  // How far of the way to the edge a cable goes straight on, to find a way past it that is not much too long.
  const PARTS = [0, .3, .6, 1];
  // More than any cable is long: a way through a board loses to every other.
  const THROUGH = 1e6;
  // A fold is work: it must save two widths.
  const costOf = (way, stock) => way.length + way.creases * 2 * stock.width;
  const lengthFor = needs => Math.ceil(needs * 1.1 / 5 - EPS) * 5, UNKNOWN = {wires: "how it is plugged is not known", face: "the face of the cable at a socket is not told", entry: "the side a plug comes from is not told", clamp: "a strain relief on a middle socket is not worked out", position: "a board has no position"};
  const straightOf = (a, b) => Math.hypot(...sub(b.p, a.p));
  // Every flat cable: [{run, cable, stock, plugs, spans, proposals?}], and findings. A span is the cable from one plug to the next:
  // {from, to, needs, has: its length as made | null, spare, creases, way, drawn} or {from, to, reason: why its way is not known}.
  function cablesOf(stage, propose) {
    const {view} = stage, findings = [], diagnostics = [], nameOf = p => view.nameOf(p.instance) + " " + (p.ref ?? "");
    const rows = !view.runs.size ? [] : S.cables(view.flat.product, view.flat.children).map(({run, cable, plugs}) => {
      const stock = stockOf(cable), on = plugs.filter(p => p.plug), at = (p, frame) => { const end = endAt(stage, cable.kind, p, frame); return end && {...end, instance: p.instance}; };
      const lacks = p => p.reason ? p.reason === "face" ? "face" : "wires" : p.end.clamp && p !== plugs[0] && p !== plugs.at(-1) ? "clamp" : !stage.matrices.has(p.instance) ? "position" : p.lacks ?? null;
      const plugEnds = (p, q) => [p, q].map(x => ({instance: x.instance, interface: x.interface, ...(x.part && {object: x.part, ref: x.ref})}));
      const say = (kind, severity, p, q, reason, text, values) => findings.push(finding(kind, severity, [run.id, p.id, q.id, reason], text, plugEnds(p, q), {reason, ...(values && {values}), meta: {run: run.id, instances: [p.instance, q.instance].filter(Boolean)}}));
      const spans = on.slice(1).map((q, i) => {
        const p = on[i], out = {from: p.id, to: q.id}, ends = " between " + nameOf(p) + " and " + nameOf(q), has = p.end.along === undefined || q.end.along === undefined ? null : q.end.along - p.end.along, why = lacks(p) ?? lacks(q);
        if (why) { diagnostics.push(unassessed("cable", "The way and the length of " + run.name + ends + " are not checked, because " + UNKNOWN[why] + ".", plugEnds(p, q))); return {...out, has, reason: why}; }
        const [a, b] = [at(p), at(q)], way = between(stage, a, b, stock);
        if (!way) {
          // No way is worked out, but no cable is shorter than the straight line.
          const least = round(straightOf(a, b), 1), angle = Way.lies(a, b, stock) === null, short = has !== null && has < least - EPS;
          if (short) say("cable-length", "Error", p, q, "short", run.name + " is too short" + ends + ". It is " + mm(has) + " long, and the ends are " + least + " mm apart in a straight line.", [has, least]);
          if (angle) diagnostics.push(unassessed("cable", "The way of " + run.name + ends + " is not worked out for boards at this angle to each other" + (short ? "." : ", so its length is not checked."), plugEnds(p, q)));
          else say("cable-route", "Warning", p, q, "twist", run.name + " must be twisted" + ends + ". Turn a socket or a board, or plug it the other way round.");
          return {...out, has, reason: angle ? "angle" : "twist"};
        }
        const needs = round(way.length, 1), told = needs + " mm", less = cable.tolerance?.[0] ?? 0;
        if (has === null) say("cable-length", "Hint", p, q, "missing", "The length of " + run.name + ends + " is not told. It needs " + told + ". " + lengthFor(needs) + " mm would leave some to spare.", [needs, lengthFor(needs)]);
        else if (has < needs - EPS) say("cable-length", "Error", p, q, "short", run.name + " is too short" + ends + ". It is " + mm(has) + " long and needs " + told + ".", [has, needs]);
        else if (has - less - NEAR < needs) say("cable-length", "Warning", p, q, "tight", run.name + " is " + mm(has) + (less ? " (or " + mm(less) + " less)" : "") + " long" + ends + " and needs " + told + ", which is good to about " + NEAR + " mm.", [has, needs]);
        if (way.creases) say("cable-route", "Hint", p, q, "folds", run.name + " needs " + count(way.creases, "fold", "folds") + ends + ". Ask the cable maker whether this cable may be creased.", [way.creases]);
        const drawn = has > needs && shapeOf(stage, a, b, stock, way, has) || way;
        return {...out, has, needs, spare: has === null ? null : round(has - needs, 1), creases: way.creases, way, drawn, up: a.up};
      });
      return {run, cable, stock, plugs, spans, ...(propose && {proposals: proposalsOf(stage, cable, on, at, stock)})};
    });
    return {rows, findings, diagnostics};
  }
  // The faces that give the shortest cable of those that keep out of the boards they are plugged into: [{faces: {<end>: face}, needs: [of each span], creases,
  // along: {<end>: proposed}, free: false when all of them go through one}]. For an FFC
  // both types, the shorter first, since its wiring decides. null: a fact is missing without which no way is known.
  function proposalsOf(stage, cable, on, at, stock) {
    const FRONT = ["front", "back"], ends = on.map(p => FRONT.map(face => { const met = p.as?.(face); return met?.frame ? at(p, met.frame) : null; }));
    if (on.length < 2 || ends.some(e => e.includes(null)) || on.slice(1, -1).some(p => p.end.clamp)) return null;
    const ways = ends.slice(1).map((e, i) => ends[i].map(a => e.map(b => between(stage, a, b, stock)))), cost = way => way ? costOf(way, stock) + (way.free ? 0 : THROUGH) : Infinity;
    // The best list of faces that ends in each face, one plug after the other.
    const best = first => ways.reduce((lists, way) => FRONT.map((_, b) => lists.map((l, a) => ({faces: [...l.faces, b], way: [...l.way, way[a][b]], cost: l.cost + cost(way[a][b])})).reduce((m, l) => l.cost < m.cost ? l : m)), first);
    const none = {faces: [], way: [], cost: Infinity}, start = [0, 1].map(k => ({faces: [k], way: [], cost: 0})), all = best(cable.kind === "ffc" ? [start[0], none] : start);
    const found = all.filter(l => l.cost < Infinity).sort((a, b) => a.cost - b.cost);
    return (cable.kind === "ffc" ? found : found.slice(0, 1)).map(({faces, way}) => {
      let along = 0;
      return {faces: Object.fromEntries(on.map((p, i) => [p.id, FRONT[faces[i]]])), needs: way.map(w => round(w.length, 1)), creases: way.reduce((n, w) => n + w.creases, 0), free: way.every(w => w.free),
        along: Object.fromEntries(on.map((p, i) => [p.id, i ? along += lengthFor(way[i - 1].length) : 0]))};
    });
  }
  // What of a cable others may read: without the shapes.
  const toldOf = ({run, cable, stock: {width, thickness, radius, assumed}, spans, proposals}) => ({run: run.id, cable: cable.id, width, thickness, radius, assumed, spans: spans.map(({way, drawn, up, ...s}) => s), ...(proposals !== undefined && {proposals})});
  function cables(product, children, {variant, propose = false, modelMesh} = {}) {
    const view = open(product, children, {variant});
    if (!view.runs.size) return {cables: [], findings: [], diagnostics: []};
    const {rows, findings, diagnostics} = cablesOf(stageOf(view, modelMesh), propose);
    return {cables: rows.map(toldOf), findings: S.folded(view, findings, false), diagnostics};
  }
  // The cables as parts of a WaffleSTEP model, for the 3D view and a product file: parts have the ID and the name of the run, and one
  // ownerPlacement, so that a STEP file has one product for each installed cable. A span whose way is not known is not drawn.
  function cableBodies(product, children, {variant, modelMesh} = {}) {
    const view = open(product, children, {variant});
    if (!view.runs.size) return [];
    const stage = stageOf(view, modelMesh), whole = {origin: [0, 0, 0], axis: [0, 0, 1], refDir: [1, 0, 0], matrix: IDENTITY};
    return cablesOf(stage).rows.map(({run, cable, stock, plugs, spans}) => {
      const parts = [], add = (kind, body, M) => { const n = parts.length + 1; parts.push({id: run.id, ref: run.name, value: "", name: cable.name, source: "cable", side: "Top", kind, color: COLOR[kind], body, matrix: M,
        placement: {origin: M.slice(12, 15), axis: M.slice(8, 11), refDir: M.slice(0, 3), matrix: M}, ownerPlacement: whole, bodyName: {strip: "Cable", mark: "Conductor 1", socket: "Socket"}[kind] + " (" + n + ")", bodyRecord: "cable-" + n}); };
      for (const {drawn} of spans) if (drawn) for (const {body, matrix, mark} of Way.solids(drawn, stock)) add(mark ? "mark" : "strip", body, matrix);
      if (cable.kind === "ribbon") for (const p of plugs) {
        const end = p.plug && endAt(stage, cable.kind, p);
        if (!end) continue;
        // Its size is a guess from the ways and the pitch. x: along the cable, z: the way the plug comes from.
        const {t, out} = end, y = [out[1] * t[2] - out[2] * t[1], out[2] * t[0] - out[0] * t[2], out[0] * t[1] - out[1] * t[0]], [x1, y1] = [G.WaffleAssemblyCable.DEPTH / 2, (stock.width + SOCKET.wider) / 2], ring = [[-x1, -y1], [x1, -y1], [x1, y1], [-x1, y1]];
        add("socket", {loops: [ring.map((a, i) => ({a, b: ring[(i + 1) % 4]}))], z0: -SOCKET.below, z1: SOCKET.above}, [...t, 0, ...y, 0, ...out, 0, ...end.p, 1]);
      }
      return {run: run.id, cable: cable.id, name: run.name, parts};
    });
  }

  // What a cable goes through on its way, apart from the parts it is plugged into. How near it comes to others is not told: it gives.
  function throughOf({view, list}, rows) {
    const out = [], pieces = [], worst = new Map(), keyOf = v => JSON.stringify([v.instance, v.id]);
    for (const {run, stock, plugs, spans} of rows) {
      const own = new Set(plugs.filter(p => p.part).map(p => JSON.stringify([p.instance, p.part])));
      for (const s of spans) if (s.drawn) pieces.push(...piecesOf(s.drawn, {...stock, mark: 0}, {run, own}));
    }
    if (pieces.length) C.pairs([...pieces, ...list], EPS, true, (p, q) => {
      if ((p.instance === null) === (q.instance === null)) return;
      const [strip, other] = p.instance === null ? [p, q] : [q, p], solid = keyOf(other);
      if (strip.own.has(solid)) return;
      const key = JSON.stringify([strip.run.id, solid]), found = meet(p, q, 0);
      if (found?.depth !== undefined && !(worst.get(key)?.depth >= found.depth)) worst.set(key, {...found, other, solid, run: strip.run});
    });
    for (const {depth, at, other, solid, run} of worst.values()) out.push(finding("cable-route", "Warning", [run.id, solid], run.name + " goes through " + view.nameOf(other.instance) + " (" + other.called + ") as it is drawn" + (round(depth, 3) > 0 ? ", by at least " + mm(depth) : "") + ".",
      [{instance: other.instance, project: view.at.get(other.instance).owner.id, pcb: view.at.get(other.instance).board, ...(other.ref === undefined ? {part: other.id} : {object: other.id, ref: other.ref})}], {reason: "through", at, values: [depth], run: run.id, meta: {run: run.id, instances: [other.instance]}}));
    return out;
  }
  // The boards of a product where they stand: {view, matrices, findings, boards: Map(selection -> its solids), list: every solid}
  function stageOf(view, modelMesh) {
    const {instances, sources, at} = view, {matrices, findings} = placed(view), boards = new Map(), list = [];
    for (const [instance, T] of matrices) {
      const s = at.get(instance), {solids} = add(boards, s.contacts, () => ({...solidsOf(s, modelMesh), source: sources.get(instances.get(instance).source), variant: s.variant}));
      list.push(...solids.map(solid => ({...standing(solid, instance, T), own: solid.box})));
    }
    return {view, matrices, findings, boards, list};
  }
  const UNCHECKED = ["size", "flexible", "estimate"];
  const boxDigest = box => (box || []).map(v => round(v, 2));
  function clearance(product, children, {variant, modelMesh, propose = false} = {}) {
    const view = open(product, children, {variant}), {instances, at, nameOf} = view, stage = stageOf(view, modelMesh), {matrices, findings, boards, list} = stage, simplified = [], flat = cablesOf(stage, propose);
    const diagnostics = [...flat.diagnostics], notes = [], notChecked = [];
    const rules = new Map(), clearanceFor = p => add(rules, p, () => ruleOf(p)), topRule = clearanceFor(view.flat.product);
    const activeGaps = [view.flat.product, ...[...view.modules.values()].map(m => m.design)].map(clearanceFor).filter(r => r.severity !== "off").map(r => r.gap);
    const maxGap = Math.max(0, ...activeGaps);
    const rootOf = inst => at.get(inst)?.revision?.root ?? "working";

    const unchecked = (reason, ids, text, ends = [], meta) => findings.push(finding("fit-unchecked", "Hint", [reason, ...ids], text, ends, {reason, meta}));
    const standsAt = new Map(list.map(v => [JSON.stringify([v.instance, v.id]), v])), touched = ({instance, object, ref}) => {
      const solid = ref !== undefined && standsAt.get(JSON.stringify([instance, object]));
      return !solid ? ["board"] : solid.guessed ? [object, "board"] : [object];
    };
    const mates = [], touching = new Map(), pairKey = (a, b) => JSON.stringify([a, b].sort(([i, x], [j, y]) => order(i, j) || order(x, y)));
    for (const mate of view.mates.values()) if (!mate.harness && [mate.from, mate.to].every(([i]) => matrices.has(i))) {
      const row = {mate: mate.id, height: null, compression: null};
      mates.push(row);
      const pairs = pairsOf(view, mate), lost = mate.pins.length - pairs.length;
      if (lost) diagnostics.push(unassessed("contact", mate.name + ": " + lost + " of " + count(mate.pins.length, "contact pair", "contact pairs") + (lost === 1 ? " is" : " are") + " not compared, because a contact is gone or cannot be read.",
        [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face}))));
      for (const {pin, a, b} of pairs) {
        const lie = facing(view, matrices, a, b), [X, Y] = [a, b].map(({end}) => touched(end));
        if (lie) for (const x of new Set([...X, "board"])) for (const y of new Set([...Y, "board"])) if (x !== "board" || y !== "board" || X.includes(x) && Y.includes(y))
          add(touching, pairKey([a.end.instance, x], [b.end.instance, y]), () => new Map()).set(row, {under: a.end.instance, n: lie.n});
        if (lie) row.height = [Math.min(row.height?.[0] ?? Infinity, round(lie.height, 4)), Math.max(row.height?.[1] ?? -Infinity, round(lie.height, 4))];
        if (!lie?.meets) findings.push(finding("contact-apart", "Error", [mate.id, pin.from, pin.to], mate.name + ": " + [a, b].map(({end}) => nameOf(end.instance) + " " + end.name).join(" and ") +
          (lie ? " do not meet. They are " + mm(lie.off) + " beside each other." : " do not face each other."), [a.end, b.end],
          {reason: lie ? "beside" : "turned", ...(lie && {values: [round(lie.off, 4), round(lie.height, 4)]}), meta: {mate: mate.id, childRoots: [rootOf(a.end.instance), rootOf(b.end.instance)]}}));
      }
    }

    findings.push(...flat.findings, ...throughOf(stage, flat.rows));
    const worst = new Map(), badness = f => f.depth ?? -1 - f.distance;
    C.pairs(list, maxGap + EPS, true, (p, q) => {
      if (p.instance === q.instance) return;
      const [a, b] = order(p.instance, q.instance) < 0 ? [p, q] : [q, p];
      const rule = clearanceFor(S.commonProduct(view, a.instance, b.instance)), pairGap = rule.severity === "off" ? 0 : rule.gap;
      const found = meet(a, b, pairGap), key = pairKey([a.instance, a.id], [b.instance, b.id]), rows = touching.get(key);
      if (!found || rows && found.depth === undefined) return;
      if (rows && (a.id !== "board" || b.id !== "board")) {
        if (!a.guessed && !b.guessed) for (const [row, {under, n}] of rows) {
          const [low, high] = a.instance === under ? [a, b] : [b, a];
          row.compression = Math.max(row.compression ?? 0, found.depth, round(bvhDepthAlong(low.tree(), high.tree(), n), 4));
        }
        return;
      }
      if (!worst.has(key) || badness(found) > badness(worst.get(key))) worst.set(key, {...found, a, b, rule});
    });
    for (const {a, b, depth, distance, at: where, rule} of worst.values()) {
      const ends = [a, b].map(({instance, id, ref}) => ({instance, project: at.get(instance).owner.id, pcb: at.get(instance).board, ...(ref === undefined ? {part: id} : {object: id, ref})}));
      const [x, y] = [a, b].map(v => nameOf(v.instance) + " (" + v.called + ")"), hit = depth !== undefined, told = round(depth, 3) > 0;
      if (hit) {
        findings.push(finding("boards-collide", "Error", [a.instance, a.id, b.instance, b.id],
          x + " and " + y + " go into each other" + (told ? " by at least " + mm(depth) : "") + ".", ends,
          {at: where, depth: round(depth, 4), values: told ? [depth] : [], meta: {bodies: {a: {root: rootOf(a.instance), id: a.id, box: boxDigest(a.own)}, b: {root: rootOf(b.instance), id: b.id, box: boxDigest(b.own)}}}}));
      } else if (rule.severity !== "off") {
        findings.push(finding("boards-close", SEV_TITLE[rule.severity] || "Warning", [a.instance, a.id, b.instance, b.id],
          x + " and " + y + (distance ? " are " + mm(distance) + " apart. The clearance is " + mm(rule.gap) + "." : " touch. The clearance is " + mm(rule.gap) + "."), ends,
          {at: where, distance: round(distance, 4), gap: rule.gap, values: [distance, rule.gap]}));
      }
    }

    const apart = [...instances.keys()].filter(id => !matrices.has(id));
    if (apart.length) {
      if (matrices.size === 0 && !findings.some(f => f.kind === "pose-unresolved") && !view.missing.length && !view.problems.length) {
        notChecked.push("placement and clearance");
        notes.push("Placement and clearance not checked (boards have no positions).");
      } else {
        diagnostics.push(unassessed("position", count(apart.length, "board is", "boards are") + " not checked for clearance: " + some(apart.map(id => nameOf(id) + (at.has(id) ? " has no position" : " cannot be read"))) + ".", apart.map(instance => ({instance}))));
      }
    }
    for (const {source, variant, gaps, estimated, flat: bends} of boards.values()) {
      const ids = [source.id, variant?.id ?? null], name = source.name + (variant ? " (" + variant.name + ")" : ""), root = source.revision === "working" ? "working" : source.revision.root;
      simplified.push(...[...gaps, ...estimated.map(p => ({...p, reason: p.guessed ? "no 3D body or height: its size is guessed from the footprint" : "no 3D body: its size is estimated from the footprint and its height"}))].map(({id, ref, reason}) => ({source: source.id, variant: ids[1], object: id, ref, reason})));
      if (gaps.length) diagnostics.push(unassessed("model", name + " is not checked in full: " + some(gaps.map(g => (g.ref || "a 3D body") + " (" + g.reason + ")")) + "."));
      const [guesses, rest] = [true, false].map(v => estimated.filter(p => p.guessed === v).map(p => p.ref));
      if (guesses.length) unchecked("size", ids, name + " has " + count(guesses.length, "part", "parts") + " without a 3D body or a height, so the size is only a guess: " + some(guesses) + ".", [], {source: source.id, root, refs: [...guesses].sort(order)});
      if (rest.length) unchecked("estimate", ids, name + " has " + count(rest.length, "part", "parts") + " without a 3D body. The size is estimated from the footprint and the height: " + some(rest) + ".", [], {source: source.id, root, refs: [...rest].sort(order)});
      if (bends) unchecked("flexible", ids, name + " is flexible. It is placed and checked flat.", [], {source: source.id, root, refs: []});
    }
    const rank = {Fatal: 0, Error: 1, Warning: 2, Hint: 3};
    return {complete: !view.problems.length && !diagnostics.length && !notChecked.length && !flat.rows.some(c => c.spans.some(s => s.reason)) && !findings.some(f => f.kind === "pose-unresolved" || f.kind === "fit-unchecked" && f.reason !== "estimate"),
      gap: topRule.gap, mates, simplified, cables: flat.rows.map(toldOf), diagnostics, notes, notChecked,
      findings: S.folded(view, findings, false).sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || UNCHECKED.indexOf(a.reason) - UNCHECKED.indexOf(b.reason) || order(a.key, b.key))};
  }

  function meshes() { fail("The 3D view of a product is not built yet."); }

  return Object.freeze({poses, seat, clearance, cables, cableBodies, meshes});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyFit;
