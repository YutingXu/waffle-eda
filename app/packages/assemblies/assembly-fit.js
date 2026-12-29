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
// Flexible boards with valid bend lines are folded with WaffleFlexFold; boards whose fold cannot be evaluated are reported as not checked.
globalThis.WaffleAssemblyFit = (() => {
  const G = globalThis, S = G.WaffleAssembly, C = G.WaffleCollision3D, FF = G.WaffleFlexFold, Way = G.WaffleCableRoute, Land = G.WaffleResolvedLand, {EPS, dot, sub, inset, bvhDepthAlong} = G.WaffleMeshDistance;
  const {point, direction, bounds} = G.WaffleGeometry.affine3D, {eulerPlacement} = G.WaffleSTEP;
  const FACES = ["Top", "Bottom"], SEV_TITLE = {fatal: "Fatal", error: "Error", warning: "Warning", hint: "Hint"};
  const ruleOf = p => G.WaffleProjectRules?.betweenBoards ? G.WaffleProjectRules.betweenBoards(p) : G.WaffleAssemblyRows.clearance(p);
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0, round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits + 0, mm = v => round(v, 3) + " mm";
  const some = (list, limit = 6) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : "");
  const count = (n, one, many) => n + " " + (n === 1 ? one : many);
  const boardOf = s => s.contacts?.board ?? s.project.documents.find(d => d.id === s.board);
  const defsOf = (project, s) => s?.contacts?.defs ?? new Map(project.library.map(d => [d.id, d]));
  const itemOf = (s, id) => s.contacts?.item ? s.contacts.item(id) : boardOf(s).items.find(i => i.id === id);
  const padsByTerminal = (s, ownerId, terminal) => s.contacts.byTerminal ? s.contacts.byTerminal(ownerId, terminal) : s.contacts.of(ownerId).filter(p => p.terminal === terminal);
  const finding = (kind, severity, ids, text, ends, more) => ({key: JSON.stringify([kind, ...ids]), kind, severity, text, ends, ...more});
  const unassessed = (reason, text, ends = []) => ({code: "unassessed", domain: "assembly", reason, text, ends});

  // ------------------------------------------------------------------ folding (W7)
  function foldStateOf(doc, defs) {
    if (!FF?.hasBends?.(doc)) return {bends: false, ok: true, folded: false, plan: null, states: null, error: null, badBends: []};
    try {
      const plan = FF.plan(doc, defs), states = FF.stateOf(plan, 1);
      const badBends = plan.bends.filter(b => b.angle && b.joined == null && !b.folds);
      return {bends: true, ok: badBends.length === 0, folded: states.some(Boolean), plan, states, error: null, badBends};
    } catch (error) { // silent: probe. The board's fold is reported honestly as not checked.
      return {bends: true, ok: false, folded: false, plan: null, states: null, error: error.message, badBends: []};
    }
  }
  const foldMatrixAt = (fold, xy) => fold?.folded && fold.plan ? FF.matrixAt(fold.plan, xy, 1, fold.states) : IDENTITY;

  // ------------------------------------------------------------------ positions
  // The height of the outer copper of a board: (side, at) -> z. The places of a flexible board have their own.
  function surface(s) {
    const M = G.WaffleGeometryMaterial, doc = boardOf(s), defs = defsOf(s.project, s), datum = M.datum(doc, defs), places = M.places(G.WaffleRigidFlex.regionsResolved(doc, defs), datum);
    return (side, at) => {
      const place = places?.at(at), foil = (place || datum).copper.get(place ? place.foil[side] : side);
      return (foil || place?.body || datum.substrate || [0, 0])[side === "Top" ? 1 : 0];
    };
  }
  // One read of a product: its rows, the selection of each installed board, contact(instance, contact, interface?) of
  // assembly.js, where the lands of a board are, and stand: the same with what is not installed, for the positions.
  function open(product, children, {variant} = {}) {
    const read = options => {
      const {selected, missing, contact, connector, flat} = S.select(product, children, options), rows = flat.model, heights = new Map(), folds = new Map();
      const fold = s => add(folds, s.contacts, () => foldStateOf(boardOf(s), defsOf(s.project, s)));
      const flatSpot = (s, {at}, side) => [at[0], -at[1], add(heights, s.contacts, () => surface(s))(side, at)];
      const spot = (s, pad, side) => { const p = flatSpot(s, pad, side), f = fold(s); return f.folded ? point(foldMatrixAt(f, pad.at), p) : p; };
      const normal = (s, pad, side) => { const n = [0, 0, side === "Top" ? 1 : -1], f = fold(s); return f.folded ? norm(direction(foldMatrixAt(f, pad.at), n)) : n; };
      return {...rows, flat, missing, contact, connector, at: new Map(selected.map(s => [s.path[0], s])),
        nameOf: id => (rows.instances.get(id) ?? rows.places.get(id) ?? rows.parts.get(id))?.name ?? "A removed board",
        fold, flatSpot, spot, normal};
    }, view = read({variant});
    return {...view, stand: view.left.length ? read({variant, all: true}) : view};
  }
  // The faces a pad of a contact can be touched on. A plated hole has two, that of its part first.
  const facesOf = (s, {ownerId, side}) => side !== "Multi" ? [side] : itemOf(s, ownerId)?.layer === "Bottom" ? ["Bottom", "Top"] : FACES;
  // The point a pose means by a contact: its first pad.
  const datumOf = (view, s, [pad]) => view.spot(s, pad, facesOf(s, pad)[0]);

  const IDENTITY = eulerPlacement().matrix;
  // places(view).at(id, root): where a board or a product inside stands in the product, or in the product root that it is in.
  function placesOf({stand: view}) {
    const {instances, modules, at, contact, nameOf} = view, done = new Map(), findings = new Map(), row = id => instances.get(id) ?? modules.get(id);
    const say = (ids, ...rest) => { const f = finding("pose-unresolved", "Warning", ids, ...rest); findings.set(f.key, f); };
    // The place of a contact that a pose names, on its board, undefined when there is none. A board that could not be read is told elsewhere.
    function named(id, {instance, contact: wanted}, own) {
      if (wanted === null) return [0, 0, 0];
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
    return {at: place, named, findings};
  }
  // Resolve a loose part's world 4x4 matrix (and optional mate XY span) from its explicit pose or its connection (on).
  function loosePartPose(view, places, matrices, p) {
    if (p.pose) {
      const {on} = p.pose, up = p.up ?? null;
      const base = on ? places.at(on.instance) : up ? places.at(up) : IDENTITY;
      const under = on ? places.named(p.id, on, false) : null;
      if (!base || on && !under) return null;
      const local = eulerPlacement(p.pose.at, p.pose.turn).matrix;
      return {matrix: C.mul4(base, on ? C.mul4(eulerPlacement(under).matrix, local) : local), mateSpan: null, mate: p.on ? view.mates.get(p.on) : null};
    }
    if (!p.on) return null;
    const mate = view.mates.get(p.on);
    if (!mate || !matrices.has(mate.from[0]) || !matrices.has(mate.to[0])) return null;
    const MA = matrices.get(mate.from[0]), MB = matrices.get(mate.to[0]), pairs = pairsOf(view, mate);
    const meanOf = pts => scale(1 / pts.length, pts.reduce((acc, q) => add3(acc, q), [0, 0, 0]));
    let ptsA, ptsB;
    if (pairs.length) {
      ptsA = pairs.map(({a}) => point(MA, view.spot(view.at.get(a.end.instance), a.pads[0], facesOf(view.at.get(a.end.instance), a.pads[0])[0])));
      ptsB = pairs.map(({b}) => point(MB, view.spot(view.at.get(b.end.instance), b.pads[0], facesOf(view.at.get(b.end.instance), b.pads[0])[0])));
    } else {
      const jA = jointOf(view, ...mate.from), jB = jointOf(view, ...mate.to);
      if (!jA?.origin || !jB?.origin) return null;
      ptsA = [point(MA, jA.origin)]; ptsB = [point(MB, jB.origin)];
    }
    const cA = meanOf(ptsA), cB = meanOf(ptsB), d = sub(cB, cA), dist = Math.hypot(...d);
    const z = dist > EPS ? norm(d) : norm(direction(MA, [0, 0, 1]));
    const basis = orthoBasis(z, ptsA.length >= 2 ? sub(ptsA.at(-1), ptsA[0]) : null);
    const xs = ptsA.map(q => dot(sub(q, cA), basis.x)), ys = ptsA.map(q => dot(sub(q, cA), basis.y));
    const mateSpan = [Math.max(2, Math.max(...xs) - Math.min(...xs) + 1), Math.max(2, Math.max(...ys) - Math.min(...ys) + 1)];
    return {matrix: frameMatrix(cA, basis), mateSpan, mate};
  }
  function placed(view) {
    const places = placesOf(view), matrices = new Map(), parts = new Map(), partMeta = new Map();
    for (const id of view.instances.keys()) { const M = places.at(id); if (M) matrices.set(id, M); }
    for (const p of view.parts.values()) {
      const hit = loosePartPose(view, places, matrices, p);
      if (hit) { parts.set(p.id, hit.matrix); partMeta.set(p.id, hit); }
    }
    return {matrices, parts, partMeta, findings: [...places.findings.values()]};
  }
  const poses = (product, children, options) => {
    const {matrices, parts, findings} = placed(open(product, children, options));
    return {matrices, ...(parts.size && {parts}), findings};
  };
  // The turns about X, then Y, then Z that a matrix makes, in degrees.
  function turnOf(m) {
    const flat = Math.hypot(m[0], m[1]) < EPS, deg = v => round(v * 180 / Math.PI, 9);
    return [flat ? Math.atan2(-m[9], m[5]) : Math.atan2(m[6], m[10]), Math.atan2(-m[2], Math.hypot(m[0], m[1])), flat ? 0 : Math.atan2(m[1], m[0])].map(deg);
  }

  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], scale = (k, v) => [k * v[0], k * v[1], k * v[2]];
  const norm = v => { const l = Math.hypot(v[0], v[1], v[2]); return l > EPS ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 1]; };
  function orthoBasis(dir, ref) {
    const z = norm(dir);
    let r = ref ? sub(ref, scale(dot(ref, z), z)) : null;
    if (!r || Math.hypot(r[0], r[1], r[2]) <= EPS) {
      const alt = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      r = sub(alt, scale(dot(alt, z), z));
    }
    const x = norm(r), y = cross(z, x);
    return {x, y, z};
  }
  const frameMatrix = (o, {x, y, z}) => [...x, 0, ...y, 0, ...z, 0, ...o, 1];
  function invertRigid(M) {
    const t = [M[12], M[13], M[14]], rx = [M[0], M[4], M[8]], ry = [M[1], M[5], M[9]], rz = [M[2], M[6], M[10]];
    return [...rx, 0, ...ry, 0, ...rz, 0, -(M[0] * t[0] + M[1] * t[1] + M[2] * t[2]), -(M[4] * t[0] + M[5] * t[1] + M[6] * t[2]), -(M[8] * t[0] + M[9] * t[1] + M[10] * t[2]), 1];
  }
  // Transform part-local 3D (footprint X right, -footprint Y up, Z away from part's board face) into board 3D (folded when the board bends).
  function partToBoard(view, s, item, flat = false) {
    const side = item.layer === "Bottom" ? "Bottom" : "Top", fold = flat ? null : view.fold(s);
    const F = fold?.folded ? foldMatrixAt(fold, [item.x, item.y]) : IDENTITY;
    const o = flat ? view.flatSpot(s, {at: [item.x, item.y]}, side) : view.spot(s, {at: [item.x, item.y]}, side);
    // Bottom-layer footprints follow pcbMirror (local X -> -X) together with Z -> -Z, keeping a right-handed frame (det = +1).
    const [wx, wy] = G.Waffle.world([side === "Bottom" ? -1 : 1, 0], item), [vx, vy] = G.Waffle.world([0, -1], item);
    const ex0 = [wx - item.x, -(wy - item.y), 0], ey0 = [vx - item.x, -(vy - item.y), 0], ez0 = [0, 0, side === "Top" ? 1 : -1];
    const ex = fold?.folded ? norm(direction(F, ex0)) : ex0, ey = fold?.folded ? norm(direction(F, ey0)) : ey0, ez = fold?.folded ? norm(direction(F, ez0)) : ez0;
    return {
      side, o, ex, ey, ez,
      pt: p => [o[0] + p[0] * ex[0] + p[1] * ey[0] + p[2] * ez[0], o[1] + p[0] * ex[1] + p[1] * ey[1] + p[2] * ez[1], o[2] + p[0] * ex[2] + p[1] * ey[2] + p[2] * ez[2]],
      vec: v => [v[0] * ex[0] + v[1] * ey[0] + v[2] * ez[0], v[0] * ex[1] + v[1] * ey[1] + v[2] * ez[1], v[0] * ex[2] + v[1] * ey[2] + v[2] * ez[2]]
    };
  }
  const padAxisOf = (view, s, pads) => {
    if (pads.length < 2) return null;
    const pts = pads.map(p => view.spot(s, p, facesOf(s, p)[0])), d = sub(pts.at(-1), pts[0]);
    return Math.hypot(...d) > EPS ? norm(d) : null;
  };
  // Resolve one side of a connection [instance, faceId] into a joint descriptor:
  //   mode: "stated" (explicit kind:"joint" statement), "bare" (bare lands default), or "unstated" (part-mounted connector without statement).
  function jointOf(view, inst, faceId) {
    const conn = view.connector([inst, faceId]);
    if (!conn) return null;
    const {chosen: s, stated, face} = conn;
    const doc = boardOf(s), defs = defsOf(s.project, s), Cable = G.WaffleAssemblyCable;
    const partOwners = [...new Set(face.contacts.filter(c => c.terminal !== undefined).map(c => c.ownerId))];
    const jointDecl = face.connectors?.find(c => c?.kind === "joint")?.part;
    const statedJointPart = () => {
      const allJoints = stated.filter(x => x.statement?.kind === "joint" && itemOf(s, x.statement.part));
      if (!allJoints.length) return null;
      const byOwn = list => { const own = list.filter(x => x.own); return own.length ? own : list; };
      const exact = byOwn(allJoints.filter(x => x.face === face.id));
      if (exact.length) return exact[0].statement.part;
      const contactParts = new Set(s.interfaces.flatMap(f => f.contacts.map(c => c.ownerId)));
      const knownFaces = new Set(s.interfaces.map(f => f.id));
      const contactless = byOwn(allJoints.filter(x => !contactParts.has(x.statement.part) && !knownFaces.has(x.face)));
      return contactless.length === 1 ? contactless[0].statement.part : null;
    };
    const partId = partOwners.length === 1 ? partOwners[0] : (!partOwners.length ? (statedJointPart() ?? jointDecl ?? null) : null);
    const item = partId ? itemOf(s, partId) : null;
    if (item && partId) {
      const about = s.contacts.part(partId);
      if (about) {
        const hasExactFace = stated.some(x => x.face === face.id && x.statement?.kind === "joint" && x.statement.part === partId && (!partOwners.length || x.own));
        const useStated = hasExactFace ? stated.filter(x => x.face === face.id) : stated;
        const said = Cable.statementFor(useStated, "joint", partId, Cable.seenOf(about));
        const st = said.statement?.states;
        if (st && st[0] && typeof st[1] === "number" && Number.isFinite(st[1])) {
          const [opens, at, play] = st, tb = partToBoard(view, s, item);
          const origin = tb.pt(opens.at), dir = norm(tb.vec(opens.dir));
          const allPads = face.contacts.flatMap(c => padsByTerminal(s, c.ownerId, c.terminal));
          const ref = opens.ref ? norm(tb.vec(opens.ref)) : padAxisOf(view, s, allPads);
          const mating = add3(origin, scale(at, dir));
          return {mode: "stated", instance: inst, face: faceId, part: partId, refName: item.ref || face.name, origin, dir, ref, at, mating,
            play: {nearer: play?.nearer ?? 0, farther: play?.farther ?? 0, beside: play?.beside ?? 0, bend: play?.bend ?? 0},
            bare: false, basis: orthoBasis(dir, ref), explicitRef: !!opens.ref};
        }
      }
    }
    // Check if all contacts on this interface are bare lands (free pads, contact.land, unfitted, or mechanical componentKind === 3).
    const allBare = face.contacts.length > 0 && face.contacts.every(c => {
      if (c.terminal === undefined || c.land === true) return true;
      const it = itemOf(s, c.ownerId), d = it && defs.get(it.def);
      if (d?.componentKind === 3) return true;
      const pads = padsByTerminal(s, c.ownerId, c.terminal);
      return pads.length > 0 && !pads[0].fitted;
    });
    if (allBare) {
      const pads = face.contacts.flatMap(c => padsByTerminal(s, c.ownerId, c.terminal));
      if (!pads.length) return null;
      const side = facesOf(s, pads[0])[0], pts = pads.map(p => view.spot(s, p, side));
      const origin = scale(1 / pts.length, pts.reduce((acc, p) => add3(acc, p), [0, 0, 0]));
      const dir = view.normal(s, pads[0], side), ref = padAxisOf(view, s, pads);
      return {mode: "bare", instance: inst, face: faceId, part: null, refName: face.name, origin, dir, ref, at: 0, mating: origin,
        play: {nearer: 0, farther: 0, beside: 0, bend: 0}, bare: true, basis: orthoBasis(dir, ref), explicitRef: false};
    }
    return {mode: "unstated", instance: inst, face: faceId, part: partId, refName: item?.ref || face.name, bare: false};
  }
  const hasJointSpec = (jA, jB) => !!jA && !!jB && (jA.mode === "stated" || jB.mode === "stated") && jA.mode !== "unstated" && jB.mode !== "unstated";

  // Spatial contact alignment along opens.ref and by side/row order (face for double-sided fingers,
  // offset along dir for right-angle headers, offset across ref for vertical headers).
  function jointPairAlignment(view, pairs, jA, jB, MA, MB, dA, dB, axis) {
    const pairsByPlace = [], mismatched = [];
    let inPlaneAngle = 0;
    if (!pairs.length || !view) return {pairsByPlace, mismatched, inPlaneAngle};
    const refHint = jA.ref ? direction(MA, jA.ref) : jB.ref ? direction(MB, jB.ref) : null;
    const {x: uAxis, y: vAxis} = orthoBasis(axis, refHint);
    const meanOf = list => scale(1 / list.length, list.reduce((acc, p) => add3(acc, p), [0, 0, 0]));
    const span = a => Math.max(...a) - Math.min(...a), mid = a => (Math.max(...a) + Math.min(...a)) / 2;
    const normMid = a => { const sp = span(a), m = mid(a); return sp > 0.2 ? a.map(x => (x - m) / (sp / 2)) : a.map(() => 0); };
    const sideInfo = (sideKey, M, dSide) => {
      const centers = [];
      let partNorm = null;
      for (const pair of pairs) {
        const {end, pads} = pair[sideKey], s = view.at.get(end.instance);
        const pts = pads.map(pad => { const f = facesOf(s, pad)[0]; if (!partNorm) partNorm = norm(direction(M, view.normal(s, pad, f))); return point(M, view.spot(s, pad, f)); });
        centers.push(meanOf(pts));
      }
      const u = centers.map(p => dot(p, uAxis)), v = centers.map(p => dot(p, vAxis)), w = centers.map(p => dot(p, dSide));
      const meanU = u.reduce((a, b) => a + b, 0) / u.length, meanV = v.reduce((a, b) => a + b, 0) / v.length;
      return {u, v, w, du: u.map(x => x - meanU), dv: v.map(x => x - meanV), spanU: span(u), spanV: span(v), spanW: span(w), normV: normMid(v), normW: normMid(w), partNorm: partNorm || [0, 0, 1]};
    };
    const sA = sideInfo("a", MA, dA), sB = sideInfo("b", MB, dB);
    const hasVA = sA.spanV > 0.2, hasVB = sB.spanV > 0.2, hasWA = sA.spanW > 0.2, hasWB = sB.spanW > 0.2;
    const twisted = (sA.spanU > 0.2 && sB.spanU <= 0.2 && hasVB) || (sB.spanU > 0.2 && sA.spanU <= 0.2 && hasVA);
    let rA = sA.du.map(() => 0), rB = sB.du.map(() => 0), rowScale = 1, mappedRows = false;
    if (hasVA && hasVB) {
      rA = sA.normV; rB = sB.normV;
      rowScale = Math.max(1, Math.min(sA.spanV, sB.spanV) / 2);
      mappedRows = true;
    } else if (!hasVA && hasWA && !hasVB && hasWB) {
      const sign = dot(sA.partNorm, sB.partNorm) >= 0 ? 1 : -1;
      rA = sA.normW; rB = sB.normW.map(x => sign * x);
      rowScale = Math.max(1, Math.min(sA.spanW, sB.spanW) / 2);
      mappedRows = true;
    } else if (!hasVA && hasWA && hasVB && !hasWB && !twisted) {
      const sign = sA.normW.reduce((acc, x, i) => acc + x * sB.normV[i], 0) >= 0 ? 1 : -1;
      rA = sA.normW; rB = sB.normV.map(x => sign * x);
      rowScale = Math.max(1, Math.min(sA.spanW, sB.spanV) / 2);
      mappedRows = true;
    } else if (hasVA && !hasWA && !hasVB && hasWB && !twisted) {
      const sign = sA.normV.reduce((acc, x, i) => acc + x * sB.normW[i], 0) >= 0 ? 1 : -1;
      rA = sA.normV; rB = sB.normW.map(x => sign * x);
      rowScale = Math.max(1, Math.min(sA.spanV, sB.spanW) / 2);
      mappedRows = true;
    }
    const useRaw2D = !mappedRows || twisted, n = pairs.length;
    const ptsA = new Array(n), ptsB = new Array(n);
    for (let i = 0; i < n; i++) {
      ptsA[i] = useRaw2D ? [sA.du[i], sA.dv[i]] : [sA.du[i], rA[i] * rowScale];
      ptsB[i] = useRaw2D ? [sB.du[i], sB.dv[i]] : [sB.du[i], rB[i] * rowScale];
    }
    const dist2 = (i, j) => Math.hypot(ptsA[i][0] - ptsB[j][0], ptsA[i][1] - ptsB[j][1]);
    const useSweep = n > 32 && ptsB.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
    const orderB = useSweep ? Array.from({length: n}, (_, j) => j).sort((a, b) => ptsB[a][0] - ptsB[b][0] || a - b) : null;
    const bx = orderB ? orderB.map(j => ptsB[j][0]) : null;
    let dDot = 0, dCross = 0, normA = 0, normB = 0;
    for (let i = 0; i < n; i++) {
      const dWired = dist2(i, i);
      let bestJ = i, dBest = dWired;
      if (useSweep && Number.isFinite(ptsA[i][0]) && Number.isFinite(ptsA[i][1])) {
        const ax = ptsA[i][0], ay = ptsA[i][1];
        let lo = 0, hi = n;
        while (lo < hi) { const m = (lo + hi) >> 1; if (bx[m] < ax) lo = m + 1; else hi = m; }
        let dMin = dWired, l = lo - 1, r = lo;
        while (l >= 0 || r < n) {
          const dl = l >= 0 ? ax - bx[l] : Infinity, dr = r < n ? bx[r] - ax : Infinity;
          if (dl > dMin && dr > dMin) break;
          const j = dl <= dr ? orderB[l--] : orderB[r++];
          const dj = Math.hypot(ax - ptsB[j][0], ay - ptsB[j][1]);
          if (dj < dMin) dMin = dj;
        }
        if (dMin < dWired - 1e-6) {
          const band = dMin + 1e-5;
          let s = 0, e = n;
          while (s < e) { const m = (s + e) >> 1; if (bx[m] < ax - band) s = m + 1; else e = m; }
          const cands = [];
          for (let k = s; k < n && bx[k] <= ax + band; k++) cands.push(orderB[k]);
          cands.sort((a, b) => a - b);
          for (const j of cands) { const dj = Math.hypot(ax - ptsB[j][0], ay - ptsB[j][1]); if (dj < dBest - 1e-6) { dBest = dj; bestJ = j; } }
        }
      } else {
        for (let j = 0; j < n; j++) { const dj = dist2(i, j); if (dj < dBest - 1e-6) { dBest = dj; bestJ = j; } }
      }
      const ok = !(bestJ !== i && dBest < dWired - 0.05);
      pairsByPlace.push({index: i, nearest: bestJ, dWired: round(dWired, 4), dBest: round(dBest, 4), ok});
      if (!ok) mismatched.push(pairs[i]);
      const p = ptsA[i], q = ptsB[i];
      dDot += p[0] * q[0] + p[1] * q[1]; dCross += p[0] * q[1] - p[1] * q[0]; normA += p[0] * p[0] + p[1] * p[1]; normB += q[0] * q[0] + q[1] * q[1];
    }
    if (pairs.length >= 2 && normA > EPS && normB > EPS) inPlaneAngle = Math.abs(Math.atan2(dCross, dDot)) * 180 / Math.PI;
    if (jA.explicitRef && jB.explicitRef) {
      const rAw = direction(MA, jA.ref), rBw = direction(MB, jB.ref);
      const pA = sub(rAw, scale(dot(rAw, axis), axis)), pB = sub(rBw, scale(dot(rBw, axis), axis));
      const lA = Math.hypot(...pA), lB = Math.hypot(...pB);
      if (lA > EPS && lB > EPS) inPlaneAngle = Math.max(inPlaneAngle, Math.acos(Math.min(1, Math.abs(dot(pA, pB) / (lA * lB)))) * 180 / Math.PI);
    }
    return {pairsByPlace, mismatched, inPlaneAngle};
  }

  // W2 ONE SHARED GEOMETRY FUNCTION: derives from two joint statements (or stated + bare land):
  //   - seatBInA / seatAInB: rigid 4x4 seating transforms (supporting extra parallel joints for multi-connector seating)
  //   - engaged: whether the two mating connector bodies may interpenetrate
  //   - angleDeg, axial, lateral, separation, nominal
  //   - pairsByPlace / mismatched / inPlaneAngle: spatial contact alignment in the mating plane
  //   - problem: null or single grouped contact-apart descriptor for the connection
  function evaluateJoint(jA, jB, {view, pairs = [], extraJoints = [], MA = null, MB = null, extraHeight = 0, name = ""} = {}) {
    const nominal = jA.at + jB.at + extraHeight;
    const nearer = jA.play.nearer + jB.play.nearer, farther = jA.play.farther + jB.play.farther;
    const beside = jA.play.beside + jB.play.beside, bend = jA.play.bend + jB.play.bend;
    const FA = frameMatrix(add3(jA.origin, scale(jA.at + extraHeight, jA.dir)), jA.basis), invFA = invertRigid(FA);
    const FB = frameMatrix(jB.mating, jB.basis), invFB = invertRigid(FB);
    // Solve roll angle theta around zA. When both joints specify explicit opens.ref (without overriding extraJoints),
    // derive roll directly from opens.ref and use pads only to snap 0° vs 180° so asymmetric pads never tilt the seat.
    const samples = [];
    const padLocal = (invF, s, pads) => point(invF, view.spot(s, pads[0], facesOf(s, pads[0])[0]));
    if (view) {
      if (pairs.length >= 2) {
        const rawP = pairs.map(({a, b}) => [padLocal(invFA, view.at.get(a.end.instance), a.pads), padLocal(invFB, view.at.get(b.end.instance), b.pads)]);
        const mA0 = scale(1 / rawP.length, rawP.reduce((acc, [p]) => add3(acc, p), [0, 0, 0]));
        const mB0 = scale(1 / rawP.length, rawP.reduce((acc, [, q]) => add3(acc, q), [0, 0, 0]));
        for (const [p, q] of rawP) samples.push([sub(p, mA0), sub(q, mB0)]);
      }
      for (const {a: eA, b: eB} of extraJoints) samples.push([point(invFA, eA.mating), point(invFB, eB.mating)]);
    }
    let theta = 0;
    if (jA.explicitRef && jB.explicitRef && !extraJoints.length) {
      let along = 0, full = 0;
      for (const [pa, pb] of samples) { along += pa[0] * pb[0]; full += pa[0] * pb[0] - pa[1] * pb[1]; }
      theta = (Math.abs(along) > EPS ? along : full) < -EPS ? Math.PI : 0;
    } else {
      let sCos = 0, sSin = 0;
      for (const [pa, pb] of samples) { sCos += pa[0] * pb[0] - pa[1] * pb[1]; sSin += pa[0] * pb[1] + pa[1] * pb[0]; }
      theta = Math.hypot(sCos, sSin) > EPS ? Math.atan2(sSin, sCos) : 0;
    }
    const ct = Math.cos(theta), st = Math.sin(theta);
    const Rmate = [ct, st, 0, 0, st, -ct, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];
    const seatBInA = C.mul4(C.mul4(FA, Rmate), invFB), seatAInB = invertRigid(seatBInA);
    if (!MA || !MB) return {nominal, seatBInA, seatAInB, engaged: false, problem: null};

    const pA = point(MA, jA.origin), dA = norm(direction(MA, jA.dir)), mA = point(MA, jA.mating);
    const pB = point(MB, jB.origin), dB = norm(direction(MB, jB.dir)), mB = point(MB, jB.mating);
    const angleDeg = Math.acos(Math.max(-1, Math.min(1, -dot(dA, dB)))) * 180 / Math.PI;
    const axisRaw = sub(dA, dB), axis = Math.hypot(...axisRaw) > EPS ? norm(axisRaw) : dA;
    const delta = sub(mB, mA), axial = dot(delta, axis), separation = dot(sub(pB, pA), axis);
    const lateral = Math.hypot(...sub(delta, scale(axial, axis)));
    const TOL_MM = C.CONTACT, TOL_DEG = 0.5;
    const {pairsByPlace, mismatched, inPlaneAngle} = jointPairAlignment(view, pairs, jA, jB, MA, MB, dA, dB, axis);
    const engaged = angleDeg <= Math.max(bend, 15) + TOL_DEG && axial <= Math.max(farther, 2) + TOL_MM && axial >= -Math.max(nearer, 2) - TOL_MM && lateral <= Math.max(beside, 2) + TOL_MM;
    let problem = null;
    if (angleDeg > bend + TOL_DEG) {
      problem = {reason: "turned", text: name + ": the connectors do not face each other (" + round(angleDeg, 1) + "° off" + (bend ? ", allowed " + round(bend, 1) + "°" : "") + ").",
        values: [round(angleDeg, 2), round(separation, 4)]};
    } else if (axial > farther + TOL_MM) {
      problem = {reason: "far", text: name + ": connectors are " + mm(axial) + " too far apart (at " + mm(separation) + ", expected " + mm(nominal) + (farther ? " +" + mm(farther) : "") + ").",
        values: [round(axial, 4), round(separation, 4)], measure: {actual: round(axial, 4), required: round(farther, 4), limit: "max", unit: "mm"}};
    } else if (-axial > nearer + TOL_MM) {
      problem = {reason: "near", text: name + ": connectors are " + mm(-axial) + " too close (at " + mm(separation) + ", expected " + mm(nominal) + (nearer ? " -" + mm(nearer) : "") + ").",
        values: [round(-axial, 4), round(separation, 4)], measure: {actual: round(-axial, 4), required: round(nearer, 4), limit: "max", unit: "mm"}};
    } else if (lateral > beside + TOL_MM) {
      problem = {reason: "beside", text: name + ": connectors are " + mm(lateral) + " beside each other" + (beside ? " (allowed " + mm(beside) + ")" : "") + ".",
        values: [round(lateral, 4), round(separation, 4)], measure: {actual: round(lateral, 4), required: round(beside, 4), limit: "max", unit: "mm"}};
    } else if (mismatched.length > 0 || (pairs.length >= 2 && inPlaneAngle > Math.max(bend, 5) + TOL_DEG)) {
      const badCount = mismatched.length || pairs.length;
      problem = {reason: "mirrored", text: name + ": " + badCount + " of " + count(pairs.length, "contact", "contacts") + " do not line up by position.",
        values: [badCount, pairs.length], count: badCount};
    }
    return {nominal, separation, angleDeg, axial, lateral, axis, engaged, pairsByPlace, mismatched, inPlaneAngle, seatBInA, seatAInB, problem};
  }

  // The contacts of a connection, in pairs of which both are there.
  const pairsOf = (view, mate) => mate.pins.map(p => ({pin: p, a: view.contact(mate.from[0], p.from, mate.from[1]), b: view.contact(mate.to[0], p.to, mate.to[1])})).filter(({a, b}) => a.pads && b.pads);

  // Seat moving onto base using joint statements (including any additional parallel joint-stated connections between them).
  function seatWithJoints(view, moving, base, mate, raw, related, height) {
    const orient = m => m.from[0] === base || m.from[0].startsWith(base + "/") ? {onEnd: m.from, ownEnd: m.to, flip: false} : {onEnd: m.to, ownEnd: m.from, flip: true};
    const p0 = orient(mate), jBase = jointOf(view, ...p0.onEnd), jMoving = jointOf(view, ...p0.ownEnd);
    const allPairs = [], extraJoints = [];
    for (const rm of related) {
      const m = view.mates.get(rm.id);
      if (!m) continue;
      const o = orient(m);
      if (m.id !== mate.id) {
        const eb = jointOf(view, ...o.onEnd), em = jointOf(view, ...o.ownEnd);
        if (hasJointSpec(eb, em) && dot(eb.dir, jBase.dir) > 0.99 && dot(em.dir, jMoving.dir) > 0.99) extraJoints.push({a: eb, b: em});
      }
      for (const {a, b} of pairsOf(view, m)) allPairs.push(o.flip ? {a: b, b: a} : {a, b});
    }
    const ev = evaluateJoint(jBase, jMoving, {view, pairs: allPairs, extraJoints, extraHeight: height});
    const places = placesOf({stand: view});
    const innerBase = p0.onEnd[0] === base ? IDENTITY : places.at(p0.onEnd[0], base) ?? fail(view.nameOf(p0.onEnd[0]) + " has no position in " + view.places.get(base).title + ". Place it there first.");
    const innerMoving = p0.ownEnd[0] === moving ? IDENTITY : places.at(p0.ownEnd[0], moving) ?? fail(view.nameOf(p0.ownEnd[0]) + " has no position in " + view.places.get(moving).title + ". Place it there first.");
    const T = C.mul4(C.mul4(innerBase, ev.seatBInA), invertRigid(innerMoving));
    const primaryPairs = pairsOf(view, mate).map(({a, b}) => p0.flip ? {own: a, on: b} : {own: b, on: a});
    if (!primaryPairs.length) {
      const Mbase = places.at(base) ?? IDENTITY, Tw = C.mul4(Mbase, T);
      return {datum: null, on: null, at: Tw.slice(12, 15).map(v => round(v, 6)), turn: turnOf(Tw)};
    }
    const [{own: {end, pads: ownPads}, on: {end: stood, pads: onPads}}] = primaryPairs;
    const s = view.at.get(end.instance), under = view.at.get(stood.instance);
    const mine = point(innerMoving, datumOf(view, s, ownPads)), onPt = point(innerBase, datumOf(view, under, onPads));
    return {datum: end.as?.contact ?? end.contact, on: {instance: base, contact: stood.as?.contact ?? stood.contact}, at: sub(point(T, mine), onPt).map(v => round(v, 6)), turn: turnOf(T)};
  }

  const mateThicknessOf = (view, mateId) => [...view.parts.values()].filter(p => p.on === mateId && p.thickness > 0).reduce((s, p) => s + p.thickness, 0);

  // The pose of one board of a direct connection (instance, default the one it goes to) on the other, using all touching
  // connections between those two boards (W10), joint statements when present (W2), folded board geometry (W7), and interposer thickness (W8).
  function seat(product, children, id, {instance, height, variant = null} = {}) {
    const {stand: view} = open(product, children, {variant}), mate = view.mates.get(id) || fail("There is no connection " + id + " in this product."), raw = view.top.mates.get(id), sides = [raw.from[0], raw.to[0]], moving = instance ?? sides[1];
    if (mate.harness) fail(mate.name + " is a harness, so it does not say where the boards are.");
    if (!sides.includes(moving) || sides[0] === sides[1]) fail(view.nameOf(moving) + " cannot be placed by " + mate.name + ", which connects " + sides.map(view.nameOf).join(" and ") + ".");
    const jFrom = jointOf(view, ...mate.from), jTo = jointOf(view, ...mate.to), hasJoint = hasJointSpec(jFrom, jTo);
    const interposer = mateThicknessOf(view, id);
    const useHeight = height !== undefined ? height : hasJoint ? (jFrom.at + jTo.at === 0 ? interposer : 0) : interposer;
    if (!Number.isFinite(useHeight) || useHeight < 0) fail("Give the height between the contacts in mm, 0 or more.");
    const base = sides.find(i => i !== moving);
    const row = id => view.instances.get(id) ?? view.modules.get(id);
    for (let on = base, seen = new Set(); on && !seen.has(on); on = row(on)?.pose?.on?.instance ?? row(on)?.up) {
      if (on === moving || on.startsWith(moving + "/")) fail(view.nameOf(base) + " stands on " + view.nameOf(moving) + ". Place " + view.nameOf(base) + " instead, or take its position away first.");
      seen.add(on);
    }
    const related = [raw, ...[...view.top.mates.values()].filter(m => m.id !== raw.id && !m.harness && (m.from[0] === moving && m.to[0] === base || m.from[0] === base && m.to[0] === moving))];
    if (hasJoint) return seatWithJoints(view, moving, base, mate, raw, related, useHeight);

    const pairs = pairsOf(view, mate).map(({a, b}) => moving === sides[0] ? {own: a, on: b} : {own: b, on: a});
    if (!pairs.length) fail("No contact of " + mate.name + " can be read on both boards.");
    const extraPairs = related.slice(1).flatMap(rm => {
      const m = view.mates.get(rm.id);
      return m ? pairsOf(view, m).map(({a, b}) => rm.from[0] === moving ? {own: a, on: b} : {own: b, on: a}) : [];
    });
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
      const use = [...pairs, ...extraPairs.filter(ep => ep.own.end.instance === pairs[0].own.end.instance && ep.on.end.instance === pairs[0].on.end.instance &&
        on(ep.own.pads, face, s, over).length && on(ep.on.pads, floor, under, false).length)];
      const found = alignment(use.map(pair => [on(pair.own.pads, face, s, over), on(pair.on.pads, floor, under, false)]));
      if (!best || better(found, best)) best = {...found, face, floor, over};
    }
    const {over, floor, face, angle, shift, first: [mine, its]} = best, turn = [over ? 180 : 0, 0, round(angle * 180 / Math.PI, 9)];
    const rise = view.flatSpot(under, its.pad, floor)[2] + (floor === "Top" ? useHeight : -useHeight) - (over ? -1 : 1) * view.flatSpot(s, mine.pad, face)[2];
    const Tflat = eulerPlacement([...shift, rise], turn).matrix, [{own: {end}, on: {end: stood}}] = pairs;
    const fOwn = view.fold(s), fUnder = view.fold(under);
    const places = placesOf({stand: view});
    const inner = end.instance === moving ? IDENTITY : places.at(end.instance, moving) ?? fail(view.nameOf(end.instance) + " has no position in " + view.places.get(moving).title + ". Place it there first.");
    if (!fOwn.folded && !fUnder.folded) {
      const own = point(Tflat, datumOf(view, s, pairs[0].own.pads)), on = datumOf(view, under, pairs[0].on.pads);
      const back = [inner[0], inner[4], inner[8], 0, inner[1], inner[5], inner[9], 0, inner[2], inner[6], inner[10], 0, 0, 0, 0, 1];
      return {datum: end.as?.contact ?? end.contact, on: {instance: base, contact: stood.as?.contact ?? stood.contact}, at: sub(own, on).map(v => round(v, 6)), turn: end.instance === moving ? turn : turnOf(C.mul4(eulerPlacement([0, 0, 0], turn).matrix, back))};
    }
    // Folded seating (W7): map moving's folded connector frame onto base's folded connector frame.
    const innerBase = stood.instance === base ? IDENTITY : places.at(stood.instance, base) ?? fail(view.nameOf(stood.instance) + " has no position in " + view.places.get(base).title + ". Place it there first.");
    const Tfolded = C.mul4(C.mul4(foldMatrixAt(fUnder, its.pad.at), Tflat), invertRigid(foldMatrixAt(fOwn, mine.pad.at)));
    const T = C.mul4(C.mul4(innerBase, Tfolded), invertRigid(inner));
    const minePt = point(inner, datumOf(view, s, pairs[0].own.pads)), onPt = point(innerBase, datumOf(view, under, pairs[0].on.pads));
    return {datum: end.as?.contact ?? end.contact, on: {instance: base, contact: stood.as?.contact ?? stood.contact}, at: sub(point(T, minePt), onPt).map(v => round(v, 6)), turn: turnOf(T)};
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
      const s = view.at.get(end.instance), M = matrices.get(end.instance), fold = view.fold(s);
      return pads.flatMap(pad => facesOf(s, pad).map(side => {
        const Meff = fold.folded ? C.mul4(M, foldMatrixAt(fold, pad.at)) : M;
        return {pad, M: Meff, p: point(Meff, view.flatSpot(s, pad, side)), n: norm(direction(Meff, [0, 0, side === "Top" ? 1 : -1]))};
      }));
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
  function solidsOf(s, modelMesh, {flat = false} = {}) {
    const doc = boardOf(s), defs = defsOf(s.project, s), fold = flat ? {bends: false, ok: true, folded: false} : foldStateOf(doc, defs);
    try {
      const B = C.bodies(doc, defs, {project: s.project, variant: s.variant?.id ?? null, holes: true, modelMesh, t: fold.ok && fold.folded ? 1 : 0}), board = C.boardBVH(B.model, {tolerance: C.CHORD}), found = C.resolveEnclosure(doc), unread = C.unreadEnclosure(found);
      const list = B.list.filter(b => !b.bare), lost = new Set(B.gaps.map(g => g.id)), gaps = [...B.gaps, ...(unread ? [unread] : [])];
      const PB = G.WafflePartBody, isGuess = ({source, item}) => { const shown = source === "generated" && PB.bodySource(s.project, doc, item, defs, s.variant?.id ?? null); return !!shown && PB.paramHeight(shown.item, shown.mDef) === null; };
      const guessed = new Set(list.filter(isGuess)), estimated = new Map(list.filter(b => b.source === "generated" && !lost.has(b.id)).map(b => [b.id, {id: b.id, ref: b.ref, guessed: guessed.has(b)}]));
      // The model of a board without an outline is a rectangle round what is on it: no board to measure to.
      const drawn = doc.outline?.length >= 3 && board.count > 0;
      if (!drawn) gaps.push({id: null, ref: "The board", reason: "no outline"});
      return {solids: [...(drawn ? [{id: "board", called: "the board", box: board.box, tris: board.tris}] : []), ...(found.enc ? [{id: "enclosure", called: "the enclosure " + found.enc.name, box: found.enc.bvh.box, tris: found.enc.tris}] : []),
        ...list.map(body => ({id: body.id, called: (body.ref || "a 3D body") + (body.source === "generated" ? ", its size estimated" : ""), ref: body.ref, box: body.box, guessed: guessed.has(body), body}))], gaps, estimated: [...estimated.values()], fold};
    } catch (error) { return {solids: [], gaps: [{id: null, ref: "The board", reason: error.message}], estimated: [], fold}; } // silent: probe. The gap reports it, so the answer is incomplete.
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
  const COLOR = {strip: [.64, .65, .68], mark: [.74, .15, .13], socket: [.13, .13, .14], part: [.55, .58, .62]};
  // The cable as its way takes it. A maker that gives no least radius gets ten times the thickness.
  function stockOf({kind, ways, pitch, ribbon}) {
    const thickness = G.WaffleAssemblyCable.thickOf({kind, ribbon});
    return {width: (kind === "ffc" ? ways + 1 : ways) * pitch, thickness, radius: ribbon?.radius ?? 10 * thickness, assumed: ribbon?.radius === undefined, mark: (kind === "ffc" ? 1.5 : 1) * pitch};
  }
  // The end of a cable in the product: {p, t, w, n, out, up, lead: how far it goes straight on}, or null when its board or it has no place.
  function endAt({view, matrices}, kind, plug, frame = plug.frame) {
    const T = matrices.get(plug.instance);
    if (!T || !frame) return null;
    const s = view.at.get(plug.instance), fold = view.fold(s);
    const {t, w, n, middle, out, upright} = frame, side = kind === "ribbon" && upright ? out[2] > 0 ? "Top" : "Bottom" : (plug.side ?? plug.about.side), up = [0, 0, side === "Top" ? 1 : -1];
    const Teff = fold.folded ? C.mul4(T, foldMatrixAt(fold, [middle[0], -middle[1]])) : T;
    const own = view.flatSpot(s, {at: [middle[0], -middle[1]]}, side), [high, front] = kind === "ffc" ? [AT.ffc, 0] : upright ? [AT.up, 0] : [AT.high, AT.front];
    return {p: point(Teff, own.map((v, i) => v + high * up[i] + front * out[i])), ...Object.fromEntries(Object.entries({t, w, n, out, up}).map(([k, v]) => [k, direction(Teff, v)])), lead: kind === "ffc" ? AT.inserted : 0};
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
    const rows = !view.runs.size ? [] : S.cables(view.flat.product, view.flat.children).filter(({cable}) => cable.kind !== "table").map(({run, cable, plugs}) => {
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
    const stage = stageOf(view, modelMesh);
    const {rows, findings, diagnostics} = cablesOf(stage, propose);
    const tableRows = checkTableCableLengths(stage, findings);
    return {cables: [...rows.map(toldOf), ...tableRows], findings: S.folded(view, findings, false), diagnostics};
  }
  // W8: Loose part 3D geometry (body: box/cylinder, or inferred from on + thickness).
  function loosePartShape(p, mateSpan) {
    let pts = null, h = null;
    if (p.body?.shape === "box") {
      const [w, d, z] = p.body.size;
      pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]; h = z;
    } else if (p.body?.shape === "cylinder") {
      const rx = p.body.size[0] / 2, ry = (p.body.size.length === 3 ? p.body.size[1] : p.body.size[0]) / 2;
      h = p.body.size.at(-1);
      pts = Array.from({length: 24}, (_, k) => [rx * Math.cos(k * Math.PI / 12), ry * Math.sin(k * Math.PI / 12)]);
    } else if (p.thickness > 0) {
      const [w, d] = mateSpan || [4, 4];
      pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]; h = p.thickness;
    }
    if (!pts || !(h > 0)) return null;
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
    return {pts, z0: 0, z1: h, box: [Math.min(...xs), Math.min(...ys), 0, Math.max(...xs), Math.max(...ys), h]};
  }
  const partBodyEntry = (p, shape, M, whole) => ({
    part: p.id, name: p.name, parts: [{
      id: p.id, ref: p.name, value: p.part?.comment || "", name: p.name, source: "part", side: "Top", kind: "part", color: COLOR.part,
      body: {loops: [shape.pts.map((a, i) => ({a, b: shape.pts[(i + 1) % shape.pts.length]}))], z0: shape.z0, z1: shape.z1},
      matrix: M, placement: {origin: M.slice(12, 15), axis: M.slice(8, 11), refDir: M.slice(0, 3), matrix: M},
      ownerPlacement: whole, bodyName: p.name, bodyRecord: "part-1"
    }]
  });
  function partBodies(product, children, {variant, modelMesh} = {}) {
    const view = open(product, children, {variant}), stage = stageOf(view, modelMesh), whole = {origin: [0, 0, 0], axis: [0, 0, 1], refDir: [1, 0, 0], matrix: IDENTITY};
    return stage.placedParts.map(({p, shape, M}) => partBodyEntry(p, shape, M, whole));
  }
  // W9: Build 3D prism segments for a table cable run between its plugged endpoints.
  function tableCableBodies(stage, whole) {
    const {view, matrices} = stage, out = [], ring = [[-0.75, -0.5], [0.75, -0.5], [0.75, 0.5], [-0.75, 0.5]];
    const loop = ring.map((a, i) => ({a, b: ring[(i + 1) % 4]}));
    for (const {run, cable, plugs} of S.cables(view.flat.product, view.flat.children).filter(({cable: c}) => c.kind === "table")) {
      const on = plugs.filter(p => p.plug && !p.reason && matrices.has(p.instance)), parts = [];
      const pushSeg = (u, v) => {
        const d = sub(v, u), len = Math.hypot(...d);
        if (!(len > 0.2)) return;
        const M = frameMatrix(u, orthoBasis(norm(d), null)), n = parts.length + 1;
        parts.push({id: run.id, ref: run.name, value: "", name: cable.name, source: "cable", side: "Top", kind: "strip", color: COLOR.strip,
          body: {loops: [loop], z0: 0, z1: len}, matrix: M, placement: {origin: M.slice(12, 15), axis: M.slice(8, 11), refDir: M.slice(0, 3), matrix: M},
          ownerPlacement: whole, bodyName: "Cable (" + n + ")", bodyRecord: "cable-" + n});
      };
      for (let i = 1; i < on.length; i++) {
        const a = endPointOf(view, matrices, on[i - 1].instance, on[i - 1].interface, [], "a"), b = endPointOf(view, matrices, on[i].instance, on[i].interface, [], "b");
        if (!a || !b) continue;
        const lift = Math.min(3, Math.hypot(...sub(b.p, a.p)) * 0.25);
        if (lift > 0.5) {
          const qA = add3(a.p, scale(lift, a.n)), qB = add3(b.p, scale(lift, b.n));
          pushSeg(a.p, qA); pushSeg(qA, qB); pushSeg(qB, b.p);
        } else pushSeg(a.p, b.p);
      }
      if (parts.length) out.push({run: run.id, cable: cable.id, name: run.name, kind: "table", parts});
    }
    return out;
  }
  // The cables (flat and table) and placed loose parts as parts of a WaffleSTEP model, for the 3D view and a product file: parts have the ID and the name of the run
  // (or loose part), and one ownerPlacement, so that a STEP file has one product for each installed cable or placed loose part.
  function cableBodies(product, children, {variant, modelMesh} = {}) {
    const view = open(product, children, {variant});
    if (!view.runs.size && ![...view.parts.values()].some(p => p.pose || p.on)) return [];
    const stage = stageOf(view, modelMesh), whole = {origin: [0, 0, 0], axis: [0, 0, 1], refDir: [1, 0, 0], matrix: IDENTITY};
    const cableList = !view.runs.size ? [] : cablesOf(stage).rows.map(({run, cable, stock, plugs, spans}) => {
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
    const tableList = view.runs.size ? tableCableBodies(stage, whole) : [];
    return [...cableList, ...tableList, ...stage.placedParts.map(({p, shape, M}) => partBodyEntry(p, shape, M, whole))];
  }
  // Tessellated meshes for all placed cables (flat and table) and W8 loose parts, for the 3D view.
  function cableMeshes(product, children, {variant, modelMesh} = {}) {
    const groups = cableBodies(product, children, {variant, modelMesh}), raw = groups.flatMap(g => g.parts);
    if (!raw.length) return {parts: []};
    const meshed = G.WaffleSTEP.mesh({board: {bodies: []}, parts: raw, layers: []}, {tolerance: C.CHORD});
    return {parts: meshed.parts.map((p, i) => {
      const orig = raw[i];
      return {...p, id: orig.id, ref: orig.ref, name: orig.name, kind: orig.kind, source: orig.source, color: orig.color, matrix: Float32Array.from(orig.matrix)};
    })};
  }

  // W9b: Straight-line length and obstacle clearance check shared by loose leads (harness.length) and table cables (along).
  function checkLinearLead(stage, kind, id, label, instA, instB, pA, pB, nA, nB, has, tolerance, ownSolids, ends, findings, idsPrefix) {
    const {view, list} = stage, straight = Math.hypot(...sub(pB, pA)), needs = round(straight, 1), less = tolerance?.[0] ?? 0;
    const spanText = " between " + view.nameOf(instA) + " and " + view.nameOf(instB);
    const meta = {[kind]: id, instances: [instA, instB].filter(Boolean)};
    if (has < needs - EPS) {
      findings.push(finding("cable-length", "Error", [...idsPrefix, "short"], label + " is too short" + spanText + ". It is " + mm(has) + " long and needs at least " + needs + " mm.", ends, {reason: "short", values: [has, needs], meta}));
    } else if (has - less - NEAR < needs) {
      findings.push(finding("cable-length", "Warning", [...idsPrefix, "tight"], label + " is " + mm(has) + (less ? " (or " + mm(less) + " less)" : "") + " long" + spanText + " and needs at least " + needs + " mm, which is good to about " + NEAR + " mm.", ends, {reason: "tight", values: [has, needs], meta}));
    }
    // Check whether the straight path between lifted exit points passes through an obstacle solid.
    const qA = add3(pA, scale(1.5, nA)), qB = add3(pB, scale(1.5, nB)), seg = sub(qB, qA), segLen = Math.hypot(...seg);
    if (segLen > 2) {
      const basis = orthoBasis(norm(seg), null), M = frameMatrix(qA, basis), hw = 0.25;
      const pts = [[-hw, -hw], [hw, -hw], [hw, hw], [-hw, hw]];
      const wire = standing({id: "lead", called: label, box: [-hw, -hw, 0, hw, hw, segLen], body: {pts, holes: null, z0: 0, z1: segLen, M: IDENTITY, hasStepMesh: false}}, null, M);
      const worst = new Map(), keyOf = v => JSON.stringify([v.instance, v.id]);
      C.pairs([wire, ...list], EPS, true, (p, q) => {
        if ((p.instance === null) === (q.instance === null)) return;
        const other = p.instance === null ? q : p, solid = keyOf(other);
        if (ownSolids.has(solid)) return;
        const found = meet(p, q, 0);
        if (found?.depth !== undefined && !(worst.get(solid)?.depth >= found.depth)) worst.set(solid, {...found, other, solid});
      });
      for (const {depth, at, other, solid} of worst.values()) {
        const endObj = view.at.has(other.instance)
          ? {instance: other.instance, project: view.at.get(other.instance).owner.id, pcb: view.at.get(other.instance).board, ...(other.ref === undefined ? {part: other.id} : {object: other.id, ref: other.ref})}
          : {instance: other.instance, part: other.id};
        findings.push(finding("cable-route", "Warning", [...idsPrefix, solid], label + " goes through " + view.nameOf(other.instance) + " (" + other.called + ")" + (round(depth, 3) > 0 ? ", by at least " + mm(depth) : "") + ".",
          [endObj], {reason: "through", at, values: [depth], [kind]: id, meta: {[kind]: id, instances: [other.instance]}}));
      }
    }
    return {needs, has, spare: round(has - needs, 1)};
  }
  function endPointOf(view, matrices, inst, faceId, pairs, side) {
    const M = matrices.get(inst), s = view.at.get(inst);
    const pads = pairs.length ? pairs.map(x => x[side].pads[0]) : (view.connector([inst, faceId])?.face.contacts.flatMap(c => s.contacts.of(c.ownerId).filter(p => p.terminal === c.terminal)) || []);
    if (!pads.length) return null;
    const pts = pads.map(pad => point(M, view.spot(s, pad, facesOf(s, pad)[0])));
    const p = scale(1 / pts.length, pts.reduce((acc, q) => add3(acc, q), [0, 0, 0]));
    const n = norm(direction(M, view.normal(s, pads[0], facesOf(s, pads[0])[0])));
    const parts = new Set(pads.map(pad => JSON.stringify([inst, pad.ownerId])));
    return {p, n, parts};
  }
  function checkHarnesses(stage, findings) {
    const {view, matrices} = stage, out = [];
    for (const mate of view.mates.values()) {
      if (mate.harness?.length === undefined || !matrices.has(mate.from[0]) || !matrices.has(mate.to[0])) continue;
      const pairs = pairsOf(view, mate);
      const a = endPointOf(view, matrices, mate.from[0], mate.from[1], pairs, "a"), b = endPointOf(view, matrices, mate.to[0], mate.to[1], pairs, "b");
      if (!a || !b) continue;
      const own = new Set([...a.parts, ...b.parts]), ends = [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face}));
      const res = checkLinearLead(stage, "mate", mate.id, mate.name, mate.from[0], mate.to[0], a.p, b.p, a.n, b.n, mate.harness.length, null, own, ends, findings, [mate.id]);
      out.push({mate: mate.id, name: mate.name, ...res});
    }
    return out;
  }
  function checkTableCableLengths(stage, findings) {
    const {view, matrices} = stage, out = [];
    if (!view.runs.size) return out;
    for (const {run, cable, plugs} of S.cables(view.flat.product, view.flat.children).filter(({cable: c}) => c.kind === "table")) {
      const on = plugs.filter(p => p.plug && !p.reason), spans = [];
      for (let i = 1; i < on.length; i++) {
        const p = on[i - 1], q = on[i];
        const has = p.end.along === undefined || q.end.along === undefined ? null : q.end.along - p.end.along;
        if (has === null || !matrices.has(p.instance) || !matrices.has(q.instance)) {
          spans.push({from: p.id, to: q.id, has, reason: has === null ? "length" : "position"});
          continue;
        }
        const a = endPointOf(view, matrices, p.instance, p.interface, [], "a"), b = endPointOf(view, matrices, q.instance, q.interface, [], "b");
        if (!a || !b) { spans.push({from: p.id, to: q.id, has, reason: "wires"}); continue; }
        const own = new Set([...a.parts, ...b.parts]), ends = [p, q].map(x => ({instance: x.instance, interface: x.interface, ...(x.part && {object: x.part, ref: x.ref})}));
        const res = checkLinearLead(stage, "run", run.id, run.name, p.instance, q.instance, a.p, b.p, a.n, b.n, has, cable.tolerance, own, ends, findings, [run.id, p.id, q.id]);
        spans.push({from: p.id, to: q.id, has, needs: res.needs, spare: res.spare});
      }
      out.push({run: run.id, cable: cable.id, kind: "table", spans});
    }
    return out;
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
    for (const {depth, at, other, solid, run} of worst.values()) {
      const endObj = view.at.has(other.instance)
        ? {instance: other.instance, project: view.at.get(other.instance).owner.id, pcb: view.at.get(other.instance).board, ...(other.ref === undefined ? {part: other.id} : {object: other.id, ref: other.ref})}
        : {instance: other.instance, part: other.id};
      out.push(finding("cable-route", "Warning", [run.id, solid], run.name + " goes through " + view.nameOf(other.instance) + " (" + other.called + ") as it is drawn" + (round(depth, 3) > 0 ? ", by at least " + mm(depth) : "") + ".",
        [endObj], {reason: "through", at, values: [depth], run: run.id, meta: {run: run.id, instances: [other.instance]}}));
    }
    return out;
  }
  // The boards and placed loose parts of a product where they stand: {view, matrices, parts, placedParts, findings, boards, list}
  function stageOf(view, modelMesh) {
    const {instances, sources, at} = view, {matrices, parts, partMeta, findings} = placed(view), boards = new Map(), list = [], placedParts = [];
    for (const [instance, T] of matrices) {
      const s = at.get(instance), info = add(boards, s.contacts, () => ({...solidsOf(s, modelMesh), source: sources.get(instances.get(instance).source), variant: s.variant}));
      if (info.fold?.bends && !info.fold.ok) continue;
      list.push(...info.solids.map(solid => ({...standing(solid, instance, T), own: solid.box})));
    }
    for (const [partId, M] of parts) {
      const p = view.parts.get(partId), meta = partMeta.get(partId), shape = p && loosePartShape(p, meta?.mateSpan);
      if (!shape) continue;
      placedParts.push({p, shape, M, mate: meta?.mate ?? null});
      list.push({...standing({id: p.id, called: p.name, box: shape.box, guessed: false, loosePart: true, onMate: p.on ?? null,
        body: {pts: shape.pts, holes: null, z0: shape.z0, z1: shape.z1, M: IDENTITY, hasStepMesh: false}}, p.id, M), own: shape.box});
    }
    return {view, matrices, parts, placedParts, findings, boards, list};
  }
  const UNCHECKED = ["size", "flexible", "height", "estimate"];
  const boxDigest = box => (box || []).map(v => round(v, 2));
  const pairKey = (a, b) => JSON.stringify([a, b].sort(([i, x], [j, y]) => order(i, j) || order(x, y)));

  // W5: Host parts marked partIsBoard represent the mounted child board itself (do not collide with child or double-collide).
  function replacedPartsOf(view, matrices) {
    const out = new Map();
    for (const mate of view.mates.values()) {
      if (!mate.partIsBoard) continue;
      const side = mate.partIsBoard, other = side === "from" ? "to" : "from", [hostInst, hostFaceId] = mate[side], childInst = mate[other][0];
      if (!matrices.has(hostInst) || !matrices.has(childInst)) continue;
      const face = view.connector([hostInst, hostFaceId])?.face;
      if (!face) continue;
      const pinIds = mate.pins.length ? new Set(mate.pins.map(p => p[side])) : null;
      for (const c of face.contacts) if (c.terminal !== undefined && (!pinIds || pinIds.has(c.id))) out.set(JSON.stringify([hostInst, c.ownerId]), childInst);
    }
    return out;
  }

  // Evaluate one direct mate in 3D: joint statements (W2), bare-land default (with W8 interposer thickness), or unstated part-mounted hint.
  function checkMateFit(view, matrices, standsAt, rootOf, mate, mates, touching, findings, diagnostics, notChecked, notes) {
    const row = {mate: mate.id, height: null, compression: null};
    mates.push(row);
    const sFrom = view.at.get(mate.from[0]), sTo = view.at.get(mate.to[0]);
    if (sFrom && !view.fold(sFrom).ok || sTo && !view.fold(sTo).ok) {
      const msg = mate.name + ": contacts on a folded board whose fold geometry cannot be evaluated are not checked.";
      const ends = [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face}));
      notChecked.push(msg); notes.push(msg);
      diagnostics.push(unassessed("flexible", msg, ends));
      return;
    }
    const pairs = pairsOf(view, mate), lost = mate.pins.length - pairs.length;
    if (lost) diagnostics.push(unassessed("contact", mate.name + ": " + lost + " of " + count(mate.pins.length, "contact pair", "contact pairs") + (lost === 1 ? " is" : " are") + " not compared, because a contact is gone or cannot be read.",
      [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face}))));
    if (mate.pins.length > 0 && !pairs.length) return;
    const jA = jointOf(view, ...mate.from), jB = jointOf(view, ...mate.to);
    const interposer = mateThicknessOf(view, mate.id);
    const touched = ({instance, object, ref}) => {
      const solid = ref !== undefined && standsAt.get(JSON.stringify([instance, object]));
      return !solid ? ["board"] : solid.guessed ? [object, "board"] : [object];
    };
    const markTouch = (instA, idsA, instB, idsB, n) => {
      for (const x of new Set([...idsA, "board"])) for (const y of new Set([...idsB, "board"]))
        if (x !== "board" || y !== "board" || idsA.includes(x) && idsB.includes(y))
          add(touching, pairKey([instA, x], [instB, y]), () => new Map()).set(row, {under: instA, n});
    };
    if (hasJointSpec(jA, jB)) {
      const extraHeight = jA.at + jB.at === 0 ? interposer : 0;
      const ev = evaluateJoint(jA, jB, {view, pairs, MA: matrices.get(mate.from[0]), MB: matrices.get(mate.to[0]), extraHeight, name: mate.name});
      row.height = [round(ev.separation, 4), round(ev.separation, 4)];
      if (ev.engaged) {
        const idsA = jA.part && standsAt.has(JSON.stringify([mate.from[0], jA.part])) ? [jA.part] : ["board"];
        const idsB = jB.part && standsAt.has(JSON.stringify([mate.to[0], jB.part])) ? [jB.part] : ["board"];
        markTouch(mate.from[0], idsA, mate.to[0], idsB, ev.axis);
      }
      if (ev.problem) {
        const ends = pairs.length ? pairs.slice(0, 10).flatMap(({a, b}) => [a.end, b.end]) :
          [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face}));
        findings.push(finding("contact-apart", "Error", [mate.id], ev.problem.text, ends, {
          reason: ev.problem.reason, values: ev.problem.values, ...(ev.problem.measure && {measure: ev.problem.measure}),
          meta: {mate: mate.id, count: ev.problem.count ?? null, childRoots: [rootOf(mate.from[0]), rootOf(mate.to[0])]}
        }));
      }
      return;
    }
    const bareJoint = jA?.mode === "bare" && jB?.mode === "bare";
    if (!bareJoint) {
      // Part-mounted connector (or contact-less relation) without joint statement: emit "Height not checked" Hint, NO false contact-apart!
      for (const {a, b} of pairs) {
        const lie = facing(view, matrices, a, b);
        if (lie) {
          markTouch(a.end.instance, touched(a.end), b.end.instance, touched(b.end), lie.n);
          row.height = [Math.min(row.height?.[0] ?? Infinity, round(lie.height, 4)), Math.max(row.height?.[1] ?? -Infinity, round(lie.height, 4))];
        }
      }
      const parts = [jA?.part, jB?.part].filter(Boolean);
      findings.push(finding("fit-unchecked", "Hint", ["height", mate.id], mate.name + ": Height not checked. Describe how the connectors open to check engagement and height.",
        [mate.from, mate.to].map(([instance, face]) => ({instance, interface: face})),
        {reason: "height", meta: {mate: mate.id, instances: [mate.from[0], mate.to[0]], parts}}));
      return;
    }
    // Bare-land-to-land default: facing + lateral check (+ W8 interposer thickness check when a loose part sits on this mate).
    const turned = [], besideBad = [];
    for (const {a, b} of pairs) {
      const lie = facing(view, matrices, a, b);
      if (lie) {
        markTouch(a.end.instance, touched(a.end), b.end.instance, touched(b.end), lie.n);
        row.height = [Math.min(row.height?.[0] ?? Infinity, round(lie.height, 4)), Math.max(row.height?.[1] ?? -Infinity, round(lie.height, 4))];
      }
      if (!lie) turned.push({a, b});
      else if (!lie.meets) besideBad.push({a, b, lie});
    }
    if (turned.length) {
      findings.push(finding("contact-apart", "Error", [mate.id], mate.name + ": " + turned.length + " of " + count(pairs.length, "contact", "contacts") + " do not face each other.",
        turned.slice(0, 10).flatMap(({a, b}) => [a.end, b.end]),
        {reason: "turned", meta: {mate: mate.id, count: turned.length, childRoots: [rootOf(mate.from[0]), rootOf(mate.to[0])]}}));
    } else if (besideBad.length) {
      const worst = besideBad.reduce((m, x) => x.lie.off > m.lie.off ? x : m);
      findings.push(finding("contact-apart", "Error", [mate.id], mate.name + ": " + besideBad.length + " of " + count(pairs.length, "contact", "contacts") + " do not meet (up to " + mm(worst.lie.off) + " beside each other).",
        besideBad.slice(0, 10).flatMap(({a, b}) => [a.end, b.end]),
        {reason: "beside", values: [round(worst.lie.off, 4), round(worst.lie.height, 4)],
          measure: {actual: round(worst.lie.off, 4), required: 0, limit: "max", unit: "mm"},
          meta: {mate: mate.id, count: besideBad.length, childRoots: [rootOf(mate.from[0]), rootOf(mate.to[0])]}}));
    } else if (interposer > 0 && row.height) {
      const tol = 0.2 + C.CONTACT, [lo, hi] = row.height;
      if (lo > interposer + tol) {
        const diff = round(lo - interposer, 4);
        findings.push(finding("contact-apart", "Error", [mate.id], mate.name + ": boards are " + mm(diff) + " too far apart for the " + mm(interposer) + " part between them (at " + mm(lo) + ").",
          pairs.slice(0, 10).flatMap(({a, b}) => [a.end, b.end]),
          {reason: "far", values: [diff, lo], measure: {actual: diff, required: 0.2, limit: "max", unit: "mm"}, meta: {mate: mate.id, childRoots: [rootOf(mate.from[0]), rootOf(mate.to[0])]}}));
      } else if (hi < interposer - tol) {
        const diff = round(interposer - hi, 4);
        findings.push(finding("contact-apart", "Error", [mate.id], mate.name + ": boards are " + mm(diff) + " too close for the " + mm(interposer) + " part between them (at " + mm(hi) + ").",
          pairs.slice(0, 10).flatMap(({a, b}) => [a.end, b.end]),
          {reason: "near", values: [diff, hi], measure: {actual: diff, required: 0.2, limit: "max", unit: "mm"}, meta: {mate: mate.id, childRoots: [rootOf(mate.from[0]), rootOf(mate.to[0])]}}));
      }
    }
  }

  // W3 in 3D: catch two different boards touching the SAME side of a plated through-hole pin when poses are known.
  function checkThroughHoleSides(view, matrices, findings) {
    const padKey = ({instance, contact, object, terminal = null}) => JSON.stringify(object === undefined ? [instance, contact] : [instance, object, terminal]);
    const touches = new Map();
    for (const mate of view.mates.values()) {
      if (mate.harness || !matrices.has(mate.from[0]) || !matrices.has(mate.to[0])) continue;
      for (const {a, b} of pairsOf(view, mate)) {
        for (const [me, other] of [[a, b], [b, a]]) if (me.end.side === "Multi")
          add(touches, padKey(me.end), () => []).push({mate: mate.id, me, other});
      }
    }
    const seenFindings = new Set(findings.map(f => f.key));
    for (const list of touches.values()) {
      if (list.length !== 2 || list[0].mate === list[1].mate || list[0].other.end.instance === list[1].other.end.instance) continue;
      const {me: {end: end0, pads: pads0}} = list[0], M0 = matrices.get(end0.instance), s0 = view.at.get(end0.instance);
      const zAxis = norm(direction(M0, view.normal(s0, pads0[0], "Top")));
      const pTop = point(M0, view.spot(s0, pads0[0], "Top")), pBot = point(M0, view.spot(s0, pads0[0], "Bottom"));
      const p0 = Math.hypot(...sub(pTop, pBot)) > C.CONTACT ? scale(0.5, add3(pTop, pBot)) : pTop;
      const sides = list.map(({other}) => {
        const Mo = matrices.get(other.end.instance), so = view.at.get(other.end.instance), po = point(Mo, view.spot(so, other.pads[0], facesOf(so, other.pads[0])[0]));
        const dz = dot(sub(po, p0), zAxis);
        return Math.abs(dz) > C.CONTACT ? (dz > 0 ? "top" : "bottom") : null;
      });
      if (sides[0] && sides[0] === sides[1]) {
        const mateIds = [...new Set(list.map(e => e.mate))].sort(order);
        const participants = list.map(e => [e.mate, e.other.end.instance, e.other.end.contact || e.other.end.object || ""]).sort((a, b) => order(a[0], b[0]) || order(a[1], b[1]) || order(a[2], b[2]));
        const key = JSON.stringify(["contact-twice", end0.instance, end0.contact]);
        if (!seenFindings.has(key)) {
          seenFindings.add(key);
          findings.push(finding("contact-twice", "Error", [end0.instance, end0.contact],
            view.nameOf(end0.instance) + " " + (end0.name || "contact") + " touches 2 contacts on the " + sides[0] + " side at once.",
            [end0, ...list.map(e => e.other.end)], {reason: "same-side", meta: {rows: mateIds, participants}}));
        }
      }
    }
  }

  // W10: Unmatched mounting holes between parallel mated/stacked boards emit a clear Hint.
  function mountingHolesOf(s) {
    const doc = boardOf(s), defs = defsOf(s.project, s), PCB = G.WafflePCBAppearance, fitted = G.WaffleVariants.includer(s.project, s.variant?.id ?? null, defs), holes = [];
    for (const item of doc.items) {
      if (item.kind === "pad" && item.drill >= 1.5 && !PCB.padPlated(item, null, item.layer)) {
        holes.push({ref: item.number || "hole", x: item.x, y: item.y, drill: item.drill});
      } else if (item.kind === "part" && fitted(item)) {
        const fp = G.Waffle.placedFootprint(defs, item, doc), pads = fp?.pads?.filter(p => p.kind !== "via" && !p.thermalVia) || [];
        if (pads.length >= 1 && pads.length <= 2 && pads.every(p => p.drill >= 1.5)) {
          for (const p of pads) { const [x, y] = G.Waffle.world([p.x, p.y], item); holes.push({ref: item.ref || "hole", x, y, drill: p.drill}); }
        }
      }
    }
    return holes;
  }
  function checkMountingHoles(view, matrices, findings) {
    const matedPairs = new Set();
    for (const mate of view.mates.values()) {
      if (mate.harness || !matrices.has(mate.from[0]) || !matrices.has(mate.to[0])) continue;
      const [a, b] = order(mate.from[0], mate.to[0]) < 0 ? [mate.from[0], mate.to[0]] : [mate.to[0], mate.from[0]];
      matedPairs.add(a + "\0" + b);
    }
    const cache = new Map(), holesOf = inst => add(cache, inst, () => mountingHolesOf(view.at.get(inst)));
    const outlineBox = (s, M, invRef) => {
      const pts = (boardOf(s).outline || []).map(([x, y]) => point(invRef, point(M, [x, -y, 0])));
      if (!pts.length) return null;
      return [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
    };
    const inside = ([x, y], b, pad = 2) => !b || x >= b[0] - pad && x <= b[2] + pad && y >= b[1] - pad && y <= b[3] + pad;
    for (const pair of matedPairs) {
      const [instA, instB] = pair.split("\0"), MA = matrices.get(instA), MB = matrices.get(instB);
      if (view.fold(view.at.get(instA)).folded || view.fold(view.at.get(instB)).folded) continue;
      if (Math.abs(dot(norm(MA.slice(8, 11)), norm(MB.slice(8, 11)))) < 0.99) continue;
      const hA = holesOf(instA), hB = holesOf(instB);
      if (!hA.length || !hB.length) continue;
      const invA = invertRigid(MA), boxA = outlineBox(view.at.get(instA), MA, invA), boxB = outlineBox(view.at.get(instB), MB, invA);
      const pA = hA.map(h => ({...h, p: [h.x, -h.y]})), pB = hB.map(h => { const q = point(invA, point(MB, [h.x, -h.y, 0])); return {...h, p: [q[0], q[1]]}; });
      const overA = pA.filter(h => inside(h.p, boxB)), overB = pB.filter(h => inside(h.p, boxA));
      if (!overA.length && !overB.length) continue;
      const matcher = list => {
        if (list.length > 32 && G.WaffleSpatial) {
          const ix = G.WaffleSpatial.create(list, o => [o.p[0], o.p[1], o.p[0], o.p[1]], 2);
          return h => ix.query([h.p[0] - 0.5, h.p[1] - 0.5, h.p[0] + 0.5, h.p[1] + 0.5]).some(o => Math.hypot(h.p[0] - o.p[0], h.p[1] - o.p[1]) <= 0.5);
        }
        return h => list.some(o => Math.hypot(h.p[0] - o.p[0], h.p[1] - o.p[1]) <= 0.5);
      };
      const matchB = matcher(pB), matchA = matcher(pA);
      const missA = overA.filter(h => !matchB(h)), missB = overB.filter(h => !matchA(h));
      const unmatched = missA.length + missB.length, total = overA.length + overB.length;
      if (!unmatched) continue;
      const holes = [...missA.map(h => [instA, h.ref, round(h.p[0], 1), round(h.p[1], 1)]), ...missB.map(h => [instB, h.ref, round(h.p[0], 1), round(h.p[1], 1)])];
      findings.push(finding("mounting-hole", "Hint", [instA, instB], view.nameOf(instA) + " and " + view.nameOf(instB) + ": " + unmatched + " of " + count(total, "mounting hole", "mounting holes") + " do not line up.",
        [{instance: instA}, {instance: instB}], {values: [unmatched, total], meta: {instances: [instA, instB], unmatched, total, holes}}));
    }
  }

  // W2 helper: propose a joint statement from a connector's 3D body/orientation (or prior equal seen in the product) to ask the user.
  // NEVER called automatically during checks!
  function proposeJoint(product, children, end, {variant = null, modelMesh} = {}) {
    const view = open(product, children, {variant}), at = S.open(product, children, {variant}).connector(end);
    if (!at) return null;
    const {instance, chosen, stated, face} = at, s = view.at.get(instance), doc = boardOf(s), defs = defsOf(s.project);
    const partId = face.contacts.find(c => c.terminal !== undefined)?.ownerId
      ?? stated.find(x => x.own && x.face === face.id && x.statement?.kind === "joint")?.statement.part
      ?? face.connectors?.find(c => c?.kind === "joint")?.part ?? null;
    const item = partId ? doc.items.find(i => i.id === partId) : null;
    const pads = face.contacts.flatMap(c => s.contacts.of(c.ownerId).filter(p => p.terminal === c.terminal));
    if (!item) {
      if (!pads.length) return null;
      const side = facesOf(s, pads[0])[0], pts = pads.map(p => [p.at[0], -p.at[1]]);
      const cx = pts.reduce((n, p) => n + p[0], 0) / pts.length, cy = pts.reduce((n, p) => n + p[1], 0) / pts.length;
      return {proposal: true, part: null, ref: face.name, seen: null, states: [{at: [round(cx, 3), round(cy, 3), 0], dir: [0, 0, side === "Top" ? 1 : -1]}, 0, {}],
        source: "Bare land on the board face", note: "Confirm with the user before saving; never used automatically."};
    }
    const about = chosen.contacts.part(partId), seen = G.WaffleAssemblyCable.seenOf(about);
    const prior = stated.find(({statement: st}) => st.kind === "joint" && G.WaffleRevisionStore.canon(st.seen) === G.WaffleRevisionStore.canon(seen));
    if (prior) return {proposal: true, part: partId, ref: item.ref || face.name, seen, states: JSON.parse(JSON.stringify(prior.statement.states)),
      source: "Said before for the same part in this product", note: "Confirm with the user before saving; never used automatically."};
    // Inspect part's 3D body and footprint in part-local 3D coordinates (X right, Y up, Z away from board copper).
    const def = defs.get(item.def), localPads = about.pads.map(([, x, y]) => [x, -y]);
    const px = localPads.length ? round(localPads.reduce((n, p) => n + p[0], 0) / localPads.length, 3) : 0;
    const py = localPads.length ? round(localPads.reduce((n, p) => n + p[1], 0) / localPads.length, 3) : 0;
    const refVec = localPads.length >= 2 && Math.hypot(localPads.at(-1)[0] - localPads[0][0], localPads.at(-1)[1] - localPads[0][1]) > EPS
      ? norm([localPads.at(-1)[0] - localPads[0][0], localPads.at(-1)[1] - localPads[0][1], 0]).map(v => round(v, 4)) : [1, 0, 0];
    const body = solidsOf(s, modelMesh, {flat: true}).solids.find(b => b.id === partId);
    const tb = partToBoard(view, s, item, true);
    let height = null, source = "Pads on the board (no 3D body height)", dir = [0, 0, 1], openAt = [px, py, 0];
    if (body) {
      const zBase = tb.o[2], sign = tb.side === "Top" ? 1 : -1;
      const zExtent = sign > 0 ? body.box[5] - zBase : zBase - body.box[2];
      if (zExtent > 0.05) { height = round(zExtent, 3); source = body.guessed ? "Estimated from footprint (no 3D body height)" : "3D body height above the board"; }
      // Check if body extends to/past a board edge (right-angle / edge-launch connector).
      if (doc.outline?.length >= 3) {
        const ob = G.Waffle.bounds(doc.outline); // [minX, minY, maxX, maxY] in PCB coords (Y down)
        const bx = [body.box[0], body.box[3]], by = [-body.box[4], -body.box[1]]; // PCB X and Y bounds of body
        const edges = [
          {d: ob[2] - bx[1], wDir: [1, 0, 0], edgePt: [bx[1], -(by[0] + by[1]) / 2, zBase + sign * (zExtent / 2)]},
          {d: bx[0] - ob[0], wDir: [-1, 0, 0], edgePt: [bx[0], -(by[0] + by[1]) / 2, zBase + sign * (zExtent / 2)]},
          {d: by[0] - ob[1], wDir: [0, 1, 0], edgePt: [(bx[0] + bx[1]) / 2, -by[0], zBase + sign * (zExtent / 2)]},
          {d: ob[3] - by[1], wDir: [0, -1, 0], edgePt: [(bx[0] + bx[1]) / 2, -by[1], zBase + sign * (zExtent / 2)]}
        ].sort((a, b) => a.d - b.d);
        if (edges[0].d <= 0.5 && height !== null) {
          const e = edges[0], dRel = sub(e.edgePt, tb.o);
          dir = [round(dot(e.wDir, tb.ex), 4), round(dot(e.wDir, tb.ey), 4), round(dot(e.wDir, tb.ez), 4)];
          openAt = [round(dot(dRel, tb.ex), 3), round(dot(dRel, tb.ey), 3), round(dot(dRel, tb.ez), 3)];
          height = 0;
          source = "3D body sits at the board edge";
        }
      }
    } else if (def?.height > 0) {
      height = round(def.height, 3);
      source = "Component height parameter";
    }
    return {proposal: true, part: partId, ref: item.ref || face.name, seen,
      states: [{at: openAt, dir, ref: refVec}, height, {nearer: 0, farther: 0, beside: 0.2, bend: 2}],
      source, note: "Confirm with the user before saving; never used automatically."};
  }

  function clearance(product, children, {variant, modelMesh, propose = false} = {}) {
    const view = open(product, children, {variant}), {instances, at, nameOf} = view, stage = stageOf(view, modelMesh), {matrices, findings, boards, list, placedParts} = stage, simplified = [], flat = cablesOf(stage, propose);
    const diagnostics = [...flat.diagnostics], notes = [], notChecked = [];
    const rules = new Map(), clearanceFor = p => add(rules, p, () => ruleOf(p)), topRule = clearanceFor(view.flat.product);
    const activeGaps = [view.flat.product, ...[...view.modules.values()].map(m => m.design)].map(clearanceFor).filter(r => r.severity !== "off").map(r => r.gap);
    const maxGap = Math.max(0, ...activeGaps);
    const rootOf = inst => at.get(inst)?.revision?.root ?? (view.parts.has(inst) ? "part" : "working");

    const unchecked = (reason, ids, text, ends = [], meta) => findings.push(finding("fit-unchecked", "Hint", [reason, ...ids], text, ends, {reason, meta}));
    const standsAt = new Map(list.map(v => [JSON.stringify([v.instance, v.id]), v])), replacedParts = replacedPartsOf(view, matrices);
    const mates = [], touching = new Map();
    for (const mate of view.mates.values()) if (!mate.harness && [mate.from, mate.to].every(([i]) => matrices.has(i)))
      checkMateFit(view, matrices, standsAt, rootOf, mate, mates, touching, findings, diagnostics, notChecked, notes);
    checkThroughHoleSides(view, matrices, findings);
    checkMountingHoles(view, matrices, findings);
    const harnesses = checkHarnesses(stage, findings);
    const tableCables = checkTableCableLengths(stage, findings);
    // Allow a loose part placed on a mate to touch the two mated boards' faces without false boards-close,
    // and to engage the two mating connector parts of that mate (e.g. a coax bullet plugged into both SMP receptacles).
    const looseTouch = new Set(), looseEngaged = new Set();
    for (const {p, mate} of placedParts) if (mate) {
      looseTouch.add(pairKey([p.id, p.id], [mate.from[0], "board"]));
      looseTouch.add(pairKey([p.id, p.id], [mate.to[0], "board"]));
      for (const end of [mate.from, mate.to]) {
        const partId = jointOf(view, ...end)?.part;
        if (partId) looseEngaged.add(pairKey([p.id, p.id], [end[0], partId]));
      }
    }

    findings.push(...flat.findings, ...throughOf(stage, flat.rows));
    const worst = new Map(), badness = f => f.depth ?? -1 - f.distance;
    const activeList = replacedParts.size ? list.filter(v => !replacedParts.has(JSON.stringify([v.instance, v.id]))) : list;
    const MAX_COORD = 1e7, MAX_GRID_CELLS = 250000;
    const validBox = b => Array.isArray(b) && b.length === 6 && b.every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD) && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5];
    const safeList = [], outOfRange = new Set();
    for (const item of activeList) {
      if (validBox(item.box)) safeList.push(item);
      else outOfRange.add(item.instance);
    }
    if (outOfRange.size) {
      const badInsts = [...outOfRange].sort(order);
      diagnostics.push(unassessed("position", count(badInsts.length, "board is", "boards are") + " outside the valid 3D coordinate range and not checked for clearance: " + some(badInsts.map(nameOf)) + ".", badInsts.map(instance => ({instance}))));
    }
    const visitPair = (p, q) => {
      if (p.instance === q.instance) return;
      const [a, b] = order(p.instance, q.instance) < 0 ? [p, q] : [q, p];
      const rule = clearanceFor(S.commonProduct(view, a.instance, b.instance)), pairGap = rule.severity === "off" ? 0 : rule.gap;
      const found = meet(a, b, pairGap), key = pairKey([a.instance, a.id], [b.instance, b.id]), rows = touching.get(key);
      if (!found || looseEngaged.has(key) || (rows || looseTouch.has(key)) && found.depth === undefined) return;
      if (rows && (a.id !== "board" || b.id !== "board")) {
        if (!a.guessed && !b.guessed) for (const [row, {under, n}] of rows) {
          const [low, high] = a.instance === under ? [a, b] : [b, a];
          row.compression = Math.max(row.compression ?? 0, found.depth, round(bvhDepthAlong(low.tree(), high.tree(), n), 4));
        }
        return;
      }
      if (!worst.has(key) || badness(found) > badness(worst.get(key))) worst.set(key, {...found, a, b, rule});
    };
    const reach = maxGap + EPS;
    const gridSafe = items => {
      if (items.length < 2) return true;
      let size = 0;
      for (const {box: b} of items) size += Math.max(b[3] - b[0], b[4] - b[1]);
      const cell = Math.max(0.5, size / items.length * 2 + reach), half = reach / 2;
      if (!Number.isFinite(cell) || cell <= 0) return false;
      let min0 = Infinity, min1 = Infinity, min2 = Infinity, max0 = -Infinity, max1 = -Infinity, max2 = -Infinity, totalCells = 0;
      for (const {box: b} of items) {
        const c0 = Math.floor((b[0] - half) / cell), c1 = Math.floor((b[1] - half) / cell), c2 = Math.floor((b[2] - half) / cell);
        const c3 = Math.floor((b[3] + half) / cell), c4 = Math.floor((b[4] + half) / cell), c5 = Math.floor((b[5] + half) / cell);
        if (![c0, c1, c2, c3, c4, c5].every(Number.isSafeInteger)) return false;
        const dx = c3 - c0 + 1, dy = c4 - c1 + 1, dz = c5 - c2 + 1;
        if (dx <= 0 || dy <= 0 || dz <= 0 || dx > MAX_GRID_CELLS || dy > MAX_GRID_CELLS || dz > MAX_GRID_CELLS) return false;
        totalCells += dx * dy * dz;
        if (totalCells > MAX_GRID_CELLS) return false;
        if (c0 < min0) min0 = c0; if (c1 < min1) min1 = c1; if (c2 < min2) min2 = c2;
        if (c3 > max0) max0 = c3; if (c4 > max1) max1 = c4; if (c5 > max2) max2 = c5;
      }
      const s0 = max0 - min0 + 1, s1 = max1 - min1 + 1, s2 = max2 - min2 + 1;
      return Number.isSafeInteger(s0) && Number.isSafeInteger(s1) && Number.isSafeInteger(s2) && s0 * s1 <= Number.MAX_SAFE_INTEGER && s0 * s1 * s2 <= Number.MAX_SAFE_INTEGER;
    };
    if (gridSafe(safeList)) {
      C.pairs(safeList, reach, true, visitPair);
    } else {
      const sorted = [...safeList].sort((a, b) => a.box[0] - b.box[0]);
      for (let i = 0; i < sorted.length; i++) {
        const a = sorted[i], ab = a.box;
        for (let j = i + 1; j < sorted.length; j++) {
          const b = sorted[j], bb = b.box;
          if (bb[0] - ab[3] > reach) break;
          if (ab[1] - bb[4] > reach || bb[1] - ab[4] > reach || ab[2] - bb[5] > reach || bb[2] - ab[5] > reach) continue;
          visitPair(a, b);
        }
      }
    }
    for (const {a, b, depth, distance, at: where, rule} of worst.values()) {
      const ends = [a, b].map(({instance, id, ref, loosePart}) => loosePart ? {instance, part: id, loose: true} :
        {instance, project: at.get(instance).owner.id, pcb: at.get(instance).board, ...(ref === undefined ? {part: id} : {object: id, ref})});
      const [x, y] = [a, b].map(v => v.loosePart ? v.called : nameOf(v.instance) + " (" + v.called + ")"), hit = depth !== undefined, told = round(depth, 3) > 0;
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
      if (matrices.size === 0 && !stage.parts.size && !findings.some(f => f.kind === "pose-unresolved") && !view.missing.length && !view.problems.length) {
        notChecked.push("placement and clearance");
        notes.push("Placement and clearance not checked (boards have no positions).");
      } else {
        diagnostics.push(unassessed("position", count(apart.length, "board is", "boards are") + " not checked for clearance: " + some(apart.map(id => nameOf(id) + (at.has(id) ? " has no position" : " cannot be read"))) + ".", apart.map(instance => ({instance}))));
      }
    }
    for (const {source, variant, gaps, estimated, fold} of boards.values()) {
      const ids = [source.id, variant?.id ?? null], name = source.name + (variant ? " (" + variant.name + ")" : ""), root = source.revision === "working" ? "working" : source.revision.root;
      simplified.push(...[...gaps, ...estimated.map(p => ({...p, reason: p.guessed ? "no 3D body or height: its size is guessed from the footprint" : "no 3D body: its size is estimated from the footprint and its height"}))].map(({id, ref, reason}) => ({source: source.id, variant: ids[1], object: id, ref, reason})));
      if (gaps.length) diagnostics.push(unassessed("model", name + " is not checked in full: " + some(gaps.map(g => (g.ref || "a 3D body") + " (" + g.reason + ")")) + "."));
      const [guesses, rest] = [true, false].map(v => estimated.filter(p => p.guessed === v).map(p => p.ref));
      if (guesses.length) unchecked("size", ids, name + " has " + count(guesses.length, "part", "parts") + " without a 3D body or a height, so the size is only a guess: " + some(guesses) + ".", [], {source: source.id, root, refs: [...guesses].sort(order)});
      if (rest.length) unchecked("estimate", ids, name + " has " + count(rest.length, "part", "parts") + " without a 3D body. The size is estimated from the footprint and the height: " + some(rest) + ".", [], {source: source.id, root, refs: [...rest].sort(order)});
      if (fold?.bends && !fold.ok) {
        const msg = name + " is flexible, and its fold geometry could not be evaluated, so it is not checked folded.";
        unchecked("flexible", ids, msg, [], {source: source.id, root, refs: []});
        diagnostics.push(unassessed("flexible", msg));
      }
    }
    const rank = {Fatal: 0, Error: 1, Warning: 2, Hint: 3};
    return {complete: !view.problems.length && !diagnostics.length && !notChecked.length && !flat.rows.some(c => c.spans.some(s => s.reason)) && !findings.some(f => f.kind === "pose-unresolved" || f.kind === "fit-unchecked" && f.reason !== "estimate" && f.reason !== "height"),
      gap: topRule.gap, mates, ...(harnesses.length && {harnesses}), ...(placedParts.length && {parts: placedParts.map(({p, M}) => ({part: p.id, name: p.name, matrix: M}))}),
      simplified, cables: [...flat.rows.map(toldOf), ...tableCables], diagnostics, notes, notChecked,
      findings: S.folded(view, findings, false).sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || UNCHECKED.indexOf(a.reason) - UNCHECKED.indexOf(b.reason) || order(a.key, b.key))};
  }

  function enclosureMeshParts(enc) {
    if (!enc) return [];
    const color = [0.62, 0.66, 0.72], name = enc.name || "Enclosure";
    if (enc.parts?.length) {
      const M = Float32Array.from(enc.matrix || IDENTITY);
      return enc.parts.map((g, i) => ({name: name + (enc.parts.length > 1 ? " " + (i + 1) : ""), kind: "enclosure", color, opacity: 0.35, matrix: M, positions: g.positions.slice(), normals: g.normals.slice(), indices: g.indices.slice()}));
    }
    if (!enc.tris?.length) return [];
    const T = enc.tris, nTris = T.length / 9, P = new Float32Array(nTris * 9), N = new Float32Array(nTris * 9), I = new Uint32Array(nTris * 3);
    for (let t = 0; t < nTris; t++) {
      const o = t * 9, ax = T[o], ay = T[o + 1], az = T[o + 2], bx = T[o + 3] - ax, by = T[o + 4] - ay, bz = T[o + 5] - az, cx = T[o + 6] - ax, cy = T[o + 7] - ay, cz = T[o + 8] - az;
      const nx = by * cz - bz * cy, ny = bz * cx - bx * cz, nz = bx * cy - by * cx, l = Math.hypot(nx, ny, nz) || 1;
      for (let v = 0; v < 3; v++) {
        const k = o + v * 3;
        P[k] = T[k]; P[k + 1] = T[k + 1]; P[k + 2] = T[k + 2];
        N[k] = nx / l; N[k + 1] = ny / l; N[k + 2] = nz / l;
        I[t * 3 + v] = t * 3 + v;
      }
    }
    return [{name, kind: "enclosure", color, opacity: 0.35, matrix: Float32Array.from(IDENTITY), positions: P, normals: N, indices: I}];
  }
  function resolveChildBoard(product, children, child, pcb) {
    const view = open(product, children, {variant: null, all: true});
    const src = [...view.sources.values()].find(s => s.key === child && (pcb == null || s.pcb === pcb)) || [...view.sources.values()].find(s => s.key === child);
    const loaded = children.get(src ? src.key : child);
    if (!loaded?.owner) fail(loaded?.text || (src?.name || child) + " has not been read.");
    let revision = src?.revision;
    if (!revision) {
      const suffix = String(child).slice(String(child).indexOf("@") + 1);
      const entry = loaded.owner.revisions?.find(r => r.root === suffix);
      revision = entry ? {id: entry.id, root: entry.root, letter: entry.letter} : "working";
    }
    const design = S.designAt(children, loaded, revision), boardId = pcb ?? src?.pcb ?? design.documents.find(d => d.kind === "pcb")?.id;
    const doc = design.documents.find(d => d.kind === "pcb" && d.id === boardId) || fail((src?.name || loaded.owner.name) + " has no board " + boardId + ".");
    return {design, doc};
  }
  function boardWalls(p) {
    if (p.kind !== "board" || p.walls) return p;
    const n = p.normals.length / 3, walls = new Float32Array(n);
    for (let v = 0; v < n; v++) walls[v] = Math.abs(p.normals[v * 3 + 2]) < 0.5 ? 1 : 0;
    return {...p, walls};
  }
  function meshes(product, children, {child, pcb, variant = null, modelMesh} = {}) {
    const {design, doc} = resolveChildBoard(product, children, child, pcb);
    const defs = defsOf(design), fold = foldStateOf(doc, defs), isFolded = !!(fold.ok && fold.folded);
    const resolveMesh = modelMesh || ((assetOrText, text) => {
      const raw = typeof assetOrText === "string" ? assetOrText
        : typeof text === "string" ? text
        : typeof assetOrText?.stepText === "string" ? assetOrText.stepText
        : typeof assetOrText?.zlib === "string" ? G.WaffleImportFormats?.stepText?.(assetOrText)
        : null;
      return typeof raw === "string" ? G.WaffleSTEPImport?.ensure(raw) : G.WafflePartModels?.shape(assetOrText);
    });
    const model = G.WaffleSTEP.model(design, doc, {holes: true, vias: false, copper: false, silk: false, instead: true, deferBodyModels: true, deferNativeModels: true, fold: 0, variant});
    const meshed = G.WaffleSTEP.mesh(model, {tolerance: C.CHORD, modelMesh: resolveMesh});
    // Copy cached STEP TypedArrays (deduplicated per view within this call) so persistent worker postMessage transfers never detach cached shapes.
    const copied = new Map(), ownCopy = arr => {
      if (!ArrayBuffer.isView(arr)) return arr;
      let hit = copied.get(arr);
      if (!hit) copied.set(arr, hit = arr.slice());
      return hit;
    };
    const rawParts = isFolded ? FF.fold(meshed.parts, {doc, defs, t: 1}) : meshed.parts.map(boardWalls);
    const parts = rawParts.map(p => p.tessellated ? {...p, positions: ownCopy(p.positions), normals: ownCopy(p.normals), indices: ownCopy(p.indices)} : p);
    const enc = C.resolveEnclosure(doc).enc;
    if (enc) parts.push(...enclosureMeshParts(enc));
    return {parts, folded: isFolded, color: model.board.color, thickness: model.board.thickness, hasEnclosure: !!enc};
  }

  return Object.freeze({poses, seat, clearance, cables, cableBodies, cableMeshes, partBodies, meshes, evaluateJoint, proposeJoint});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyFit;
