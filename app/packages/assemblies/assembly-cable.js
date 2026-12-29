"use strict";
// Flat cables between the boards of a product (assembly.js): ribbon with IDC sockets, and FFC. A cable is what is made or
// bought, a run is one installed cable. Which contact meets which is never stored: it follows from the cable, from where
// the pads are, from what somebody said about the connector, and from how the cable is plugged. It is then compared with
// what the user accepted, the roles and the net names. A fact that nobody told makes the wires unknown, never "joined".
//
//   assembly.<uuid>  {type:"cable", name, kind:"ribbon"|"ffc", ways, pitch, supply:"parts"|"drawing"|"ready", tolerance?:[minus, plus], note?, info?,
//                     ends:[{id, along?, face?:"front"|"back", stripe?:"first"|"last", clamp?, part?:{comment, mpn, manufacturer}}],
//                     ribbon?:{comment, mpn, manufacturer, thickness, radius}, bought?:{comment, mpn, manufacturer}}
//                    {type:"run", name, cable, plugs:[{id: end, on:[instance, interface], turned?, behind?, contacts?}], info?,
//                     want?:[{<end>: {contact, role?, net} | {pad, net}}]}
//   interface.<uuid> {connectors?:[{part, kind, states:[entry, contacts, first], seen:{footprint, mpn, pads}, source?}]}
//
// front is the face seen when the cable runs to the right with conductor 1 at the top. For a ribbon, face is where a socket is
// pressed on; for an FFC, where the contacts are bare. stripe: contact 1 of a socket is at the first or the last conductor.
// entry (where a plug comes from: up, left, right) and contacts (board, away, left, right, both) are seen on the side the
// part is on, walking from pad 1 to pad N. first: the pad at the first place, where the numbers do not tell it.
globalThis.WaffleAssemblyCable = (() => {
  const G = globalThis, {canon, chunkHash} = G.WaffleRevisionStore, Net = G.WaffleNetIntent;
  const LIMIT = {cable: 64, run: 500, ends: 16, ways: 100, note: 4000};
  const DEPTH = 6.1, NEAR = .05; // mm: a socket along the cable (assumed), and how far a pad may be from its place
  // How thick a cable is, in mm, when its row does not say it.
  const thickOf = ({kind, ribbon}) => ribbon?.thickness ?? (kind === "ffc" ? .3 : .9);
  const fail = message => { throw Object.assign(Error(message), {quiet: true}); }; // a refusal: the caller shows the reason
  const plain = v => !!v && typeof v === "object" && !Array.isArray(v);
  const text = (v, max = 160) => typeof v === "string" && !!v.trim() && v.length <= max;
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, id = v => typeof v === "string" && UUID.test(v);
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0, plainRole = v => (v || "").replace(/\s+/g, "").toLowerCase();
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], times = (k, a) => a.map(v => k * v + 0), minus = (a, b) => a.map((v, i) => v - b[i]);

  // ------------------------------------------------------------------ rows
  const SIDES = ["board", "away", "left", "right"], ENTRIES = ["up", "left", "right"];
  // What decides the wiring must be understood in full: an unknown word there makes the row one of a newer Waffle, as an unknown
  // field does (assembly-rows.js).
  const maybe = (v, test) => v === undefined || test(v), positive = v => Number.isFinite(v) && v > 0, flag = v => v === true;
  const unknownWord = (v, list) => typeof v === "string" && !!v && !list.includes(v);
  const bought = (v, ...sizes) => plain(v) && ["comment", "mpn", "manufacturer"].every(k => maybe(v[k], t => t === "" || text(t, 1024))) && sizes.every(k => maybe(v[k], positive));
  const objects = v => Array.isArray(v) && v.every(plain), distinct = list => new Set(list.map(v => v.id)).size === list.length;
  const CHECK = {
    cable(r) {
      if (unknownWord(r.kind, ["ribbon", "ffc", "table"]) || unknownWord(r.supply, ["parts", "drawing", "ready"])) return "newer";
      if (objects(r.ends) && r.ends.some(e => unknownWord(e.face, ["front", "back"]) || unknownWord(e.stripe, ["first", "last"]))) return "newer";
      if (!["ribbon", "ffc", "table"].includes(r.kind) || !["parts", "drawing", "ready"].includes(r.supply)) return "does not say what kind of cable it is";
      const ribbon = r.kind === "ribbon", table = r.kind === "table";
      if (table) {
        if (!objects(r.ends) || r.ends.length < 2 || r.ends.length > LIMIT.ends || !distinct(r.ends)) return "needs 2 to " + LIMIT.ends + " ends";
        if (!r.ends.every(e => id(e.id) && maybe(e.along, v => Number.isFinite(v) && Math.abs(v) <= 1e6) && maybe(e.face, v => typeof v === "string") && maybe(e.stripe, v => typeof v === "string") && maybe(e.clamp, flag) && maybe(e.part, v => bought(v)))) return "has a damaged end";
        const endIds = new Set(r.ends.map(e => e.id));
        if (!Array.isArray(r.wires) || r.wires.length < 1 || r.wires.length > LIMIT.ways || !r.wires.every(w => plain(w) && Object.keys(w).length >= 2 && Object.entries(w).every(([k, v]) => endIds.has(k) && text(v)))) return "has a damaged wire table";
        if (!maybe(r.ways, v => Number.isInteger(v) && v >= 1 && v <= LIMIT.ways)) return "has a damaged way count";
        if (!maybe(r.pitch, v => positive(v) && v <= 100)) return "has a damaged pitch";
      } else {
        if (r.wires !== undefined) return "only a table cable has a wire list";
        if (!Number.isInteger(r.ways) || r.ways > LIMIT.ways || r.ways < (ribbon ? 6 : 2) || ribbon && r.ways % 2)
          return ribbon ? "needs an even number of ways from 6 to " + LIMIT.ways + ". With 2 or 4 ways the pads do not show which side of the connector is the long one" : "needs 2 to " + LIMIT.ways + " ways";
        if (!positive(r.pitch) || r.pitch > 100) return "has no pitch";
        if (!objects(r.ends) || r.ends.length < 2 || r.ends.length > (ribbon ? LIMIT.ends : 2) || !distinct(r.ends)) return ribbon ? "needs 2 to " + LIMIT.ends + " sockets" : "needs two ends";
        if (!r.ends.every(e => id(e.id) && maybe(e.along, v => Number.isFinite(v) && Math.abs(v) <= 1e6) && maybe(e.face, v => typeof v === "string") && maybe(e.stripe, v => typeof v === "string") && maybe(e.clamp, flag) && maybe(e.part, v => bought(v)))) return "has a damaged end";
        if (!ribbon && r.ends.some(e => e.stripe || e.clamp)) return "is an FFC, which has no sockets with a contact 1 or a clamp";
      }
      if (plain(r.ribbon) && positive(r.ribbon.radius) && r.ribbon.radius <= thickOf(r) / 2) return "has a least bend radius of " + r.ribbon.radius + " mm. It is measured to the middle of the cable, so it must be more than half the thickness, " + thickOf(r) / 2 + " mm";
      return maybe(r.ribbon, v => bought(v, "thickness", "radius")) && maybe(r.bought, v => bought(v)) && maybe(r.info, plain) && maybe(r.note, v => typeof v === "string" && v.length <= LIMIT.note) &&
        maybe(r.tolerance, t => Array.isArray(t) && t.length === 2 && t.every(v => Number.isFinite(v) && v >= 0)) ? null : "has a damaged description";
    },
    run(r) {
      if (objects(r.plugs) && r.plugs.some(p => unknownWord(p.contacts, SIDES))) return "newer";
      if (!id(r.cable)) return "does not name its cable";
      if (!objects(r.plugs) || r.plugs.length > LIMIT.ends || !distinct(r.plugs) || !r.plugs.every(p => id(p.id) && Array.isArray(p.on) && p.on.length === 2 && p.on.every(id) && maybe(p.turned, flag) && maybe(p.behind, flag) && maybe(p.contacts, v => typeof v === "string"))) return "has a damaged plug";
      if (r.plugs.length >= 2 && new Set(r.plugs.map(p => p.on[0])).size === 1) return "newer";
      const accepted = v => plain(v) && typeof v.net === "string" && (text(v.contact) || v.contact === undefined && text(v.pad)) && maybe(v.role, t => typeof t === "string");
      return maybe(r.info, plain) && maybe(r.want, w => Array.isArray(w) && w.length > 0 && w.length <= LIMIT.ways && w.every(x => plain(x) && Object.keys(x).length > 0 && Object.entries(x).every(([k, v]) => id(k) && accepted(v)))) ? null : "has a damaged accepted wiring";
    }
  };
  // The ends of a cable in the order in which they are on it.
  const inOrder = ends => ends.every(e => e.along !== undefined) ? [...ends].sort((a, b) => a.along - b.along || order(a.id, b.id)) : ends;
  // Rows that point at something that is gone, after the merge of two edits: [{row, text}].
  function orphans(cables, runs, unread) {
    return [...runs.values()].flatMap(run => {
      const cable = cables.get(run.cable), lost = cable && run.plugs.some(p => !cable.ends.some(e => e.id === p.id));
      return lost ? [{row: run, text: run.name + " has a plug for an end that is no longer on " + cable.name + "."}] : cable || unread(run.cable) ? [] : [{row: run, text: run.name + " uses a cable that is no longer in this product."}];
    });
  }

  // ------------------------------------------------------------------ one connector
  // A pad as a place in its board's plane, Y up. slots: the pads in the order of contact 1 to N of what is plugged in.
  const spot = p => [p.at[0], -p.at[1], 0], NUMBER = /^([A-Z]*)(\d+)$/i;
  const numbered = pads => [...new Map(pads.filter(p => NUMBER.test(p.terminal)).map(p => [p.terminal, {pad: p, name: p.terminal, p: spot(p)}])).values()];
  // Pads 1 to N of one name. The others are tabs, unless one goes on with the row.
  function signals(all, ways, first) {
    const prefix = first === undefined ? "" : NUMBER.exec(first)?.[1] ?? "", names = new Map(all.map(q => [q.name, q]));
    return Array.from({length: ways}, (_, k) => names.get(prefix + (k + 1))).filter(Boolean);
  }
  // The FFC connector: {slots, s, step} along the axis of the pads on which they stand at even steps. Staggered pads are in two
  // rows, so the line from pad 1 to pad N is not it.
  function single(all, ways, first) {
    if (first === undefined && !all.some(q => q.name === "1")) {
      // Pads called A1, A2, … When two names could be the row, somebody has to say which.
      const names = [...new Set(all.map(q => NUMBER.exec(q.name)[1]))].filter(name => signals(all, ways, name + "1").length === ways);
      if (names.length > 1) return {reason: "first"};
      if (names.length) first = names[0] + "1";
    }
    const P = signals(all, ways, first), one = all.find(q => q.name === (first ?? "1"));
    if (P.length < ways) return {reason: "ways", has: P.length};
    if (!one) return {reason: "first"};
    const turn = (one.pad.angle || 0) * Math.PI / 180, axes = [[Math.cos(turn), -Math.sin(turn), 0], [Math.sin(turn), Math.cos(turn), 0]];
    const rows = axes.flatMap(v => [v, times(-1, v)]).map(s => {
      const slots = [...P].sort((a, b) => dot(a.p, s) - dot(b.p, s)), at = slots.map(q => dot(minus(q.p, slots[0].p), s)), step = at.at(-1) / (ways - 1);
      return {s, slots, step, even: step > NEAR && at.every((v, i) => Math.abs(v - i * step) < NEAR)};
    }).filter(r => r.even);
    if (!rows.length) return {reason: "pads"};
    const row = rows.find(r => r.slots[0] === one);
    if (!row) return {reason: "first", ends: [rows[0].slots[0].name, rows[0].slots.at(-1).name]};
    const {s, slots, step} = row, beside = cross([0, 0, 1], s), lines = slots.map(q => dot(q.p, beside));
    const more = all.filter(q => !P.includes(q) && lines.some(v => Math.abs(v - dot(q.p, beside)) < NEAR) && [-1, ways].some(k => Math.abs(dot(minus(q.p, slots[0].p), s) - k * step) < NEAR));
    return more.length ? {reason: "ways", has: ways + more.length} : {slots, s, step};
  }
  // The header of an IDC socket: two rows of ways / 2 places, some of which may have no pad. up: where the pins look.
  function double(all, ways, first, up, behind) {
    const cols = ways / 2, tried = [signals(all, ways, first), all].map(P => grid(P, cols)), found = tried.find(g => g?.fits);
    if (!found) return {reason: "ways", has: all.length};
    const {P, long, wide, step} = found, one = all.find(q => q.name === (first ?? "1"));
    if (all.some(q => !P.includes(q) && wide.at.some(v => Math.abs(v - dot(q.p, wide.v)) < NEAR) && [-1, cols].some(k => Math.abs(dot(q.p, long.v) - long.at[0] - k * step) < NEAR))) return {reason: "ways", has: all.length};
    // The odd row of a socket lies on one hand, seen from where it comes, whatever the pads are called.
    const placed = (u, {s, low}) => {
      const q = cross(u, s), middle = dot(wide.v, q) * (wide.at[0] + wide.at[1]) / 2, slots = Array(ways).fill(null);
      for (const x of P) slots[2 * Math.round((dot(x.p, s) - low) / step) + (dot(x.p, q) > middle ? 1 : 0)] = x;
      return slots;
    };
    // The end of the row where contact 1 is. When pin 1 was taken out, the numbers of the others tell it.
    const numbers = way => placed(up, way).every((x, i) => !x || Number(NUMBER.exec(x.name)[2]) === i + 1);
    const way = [{s: long.v, low: long.at[0]}, {s: times(-1, long.v), low: -long.at.at(-1)}].find(w => one ? Math.abs(dot(one.p, w.s) - w.low) < NEAR : first === undefined && numbers(w));
    if (!way) return {reason: "first", step: step / 2};
    const usual = placed(up, way);
    if (one && usual[0] !== one) return {reason: "first", step: step / 2, mirrored: [usual[0], usual.at(-1)].map(x => x?.name ?? "without a number")};
    return {slots: behind ? placed(times(-1, up), way) : usual, s: way.s, step: step / 2};
  }
  function grid(P, cols) {
    let near = null;
    for (const a of P.slice(0, 8)) for (const b of P) if (a !== b) { const v = minus(b.p, a.p), l = Math.hypot(...v); if (l > NEAR && (!near || l < near.l - 1e-6)) near = {v, l}; }
    if (!near) return null;
    const e = times(1 / near.l, near.v), places = v => P.map(q => dot(q.p, v)).sort((a, b) => a - b).filter((x, i, l) => !i || x - l[i - 1] > NEAR);
    const axes = [e, [-e[1], e[0], 0]].map(v => ({v, at: places(v)})), gap = ({at}) => Math.min(...at.slice(1).map((x, i) => x - at[i]));
    const long = axes.find(a => a.at.length > 2 && Math.round((a.at.at(-1) - a.at[0]) / gap(a)) + 1 === cols), wide = axes.find(a => a !== long);
    if (!long || wide.at.length !== 2) return null;
    const step = (long.at.at(-1) - long.at[0]) / (cols - 1);
    return {P, long, wide, step, fits: P.length > cols && long.at.every(v => { const k = (v - long.at[0]) / step; return Math.abs(k - Math.round(k)) * step < NEAR; })};
  }
  // One connector as a cable meets it, or {reason, …} for the fact that is missing. pads: all contacts of its part. side: the
  // face of the board the part is on. facts: {entry, contacts, first} of the statement. plug: {behind, contacts} of the run.
  // -> {slots, s, step, middle, u: the way to where a plug comes from, d: the way an FFC leaves, c: towards the contacts, assumed: its key is}
  function connector({kind, ways, pitch}, pads, side, {entry, contacts, first} = {}, plug = {}) {
    const up = [0, 0, side === "Bottom" ? -1 : 1], all = numbered(pads), found = kind === "ffc" ? single(all, ways, first) : double(all, ways, first, up, !!plug.behind);
    if (found.reason) return found;
    if (pitch !== undefined && Math.abs(found.step - pitch) > .02) return {reason: "pitch", has: Math.round(found.step * 1000) / 1000};
    const {slots, s} = found, own = slots.filter(Boolean), middle = times(1 / own.length, own.reduce((n, q) => n.map((v, i) => v + q.p[i]), [0, 0, 0]));
    const left = cross(up, s), ways4 = {up, away: up, board: times(-1, up), left, right: times(-1, left)}, out = {slots, s, step: found.step, middle};
    if (kind === "ribbon") return {...out, u: plug.behind ? times(-1, up) : ways4[entry], assumed: first === undefined};
    const touched = contacts === "both" ? plug.contacts : contacts;
    if (!entry || !touched) return {...out, reason: entry ? "contacts" : "entry", both: contacts === "both"};
    const d = ways4[entry], c = ways4[touched];
    return Math.abs(dot(c, d)) > .5 ? {...out, reason: "contacts"} : {...out, u: up, d, c};
  }
  // One end of the cable in its connector: pads, the pad of each conductor, and the frame of the cable there, t along it, w from
  // conductor 1 to N, and n away from its front. frame is null when only the wires are known. last: the cable ends here.
  function plugged(k, kind, end, plug = {}, last = false) {
    const sign = end.face === "front" ? -1 : 1, turn = list => [...list].reverse();
    if (kind === "ffc") {
      if (!end.face) return {reason: "face"};
      const n = times(sign, k.c), t = times(last ? -1 : 1, k.d), w = cross(n, t);
      return {slots: dot(w, k.s) > 0 ? k.slots : turn(k.slots), frame: {t, w, n, middle: k.middle, out: k.d, upright: Math.abs(k.d[2]) > .5}};
    }
    if (!end.stripe) return {reason: "stripe"};
    const flip = (end.stripe === "last") !== !!plug.turned, slots = flip ? turn(k.slots) : k.slots;
    if (!end.face || !k.u) return {slots, frame: null, lacks: end.face ? "entry" : "face"};
    // A strain relief leads the cable back over its socket: half round about the width.
    const w = times(flip ? -1 : 1, k.s), n = times(end.clamp ? sign : -sign, k.u), t = cross(w, n);
    return {slots, frame: {t, w, n, middle: k.middle, out: k.u, upright: Math.abs(k.u[2]) > .5}};
  }

  // ------------------------------------------------------------------ what somebody said about a connector
  // seen: what the part was when it was said. pads: [[number, x, y]] of the footprint in the library, not flipped, in mm.
  // The hash is stored in files. Its rule is in docs/format-2.md and does not change.
  function seenOf({footprint, mpn, pads}) {
    const nm = v => Math.round(v * 1e6) + 0, rows = pads.filter(([number]) => NUMBER.test(number)).map(([number, x, y]) => [String(number), nm(x), nm(y)]);
    rows.sort((a, b) => order(a[0], b[0]) || a[1] - b[1] || a[2] - b[2]);
    return {footprint, mpn, pads: chunkHash([...new Set(rows.map(r => r.join(" ")))].join("\n"))};
  }
  const readable = s => plain(s) && text(s.part) && Array.isArray(s.states) && s.states.length === 3 && plain(s.seen);
  const factsOf = ([entry, contacts, first]) => ({entry: ENTRIES.includes(entry) ? entry : undefined, contacts: [...SIDES, "both"].includes(contacts) ? contacts : undefined, first: typeof first === "string" ? first : undefined});
  // stated: [{own: kept in the product, statement}] of the board. -> {facts, statement, differs} | {reason: "changed" | "differ", first: whether
  // one of those that do not count names the first pad} | {facts: {}}
  const alike = (s, seen) => ["footprint", "mpn", "pads"].every(k => s.seen[k] === seen[k]);
  // Whether a statement counts on a board (contacts of a selection): the part is there, as it was when it was said.
  const counts = (board, s) => { const about = board.part(s.part); return !!about && alike(s, seenOf(about)); };
  function statementFor(stated, kind, part, seen) {
    const all = stated.filter(({statement: s}) => s.part === part && s.kind === kind), fit = all.filter(({statement: s}) => alike(s, seen));
    const lost = (reason, list) => ({reason, facts: {}, first: list.some(({statement: s}) => factsOf(s.states).first !== undefined)});
    if (!fit.length) return all.length ? lost("changed", all) : {facts: {}};
    const rank = fit.some(s => s.own) ? fit.filter(s => s.own) : fit, same = list => new Set(list.map(({statement: s}) => canon(s.states))).size === 1;
    return same(rank) ? {facts: factsOf(rank[0].statement.states), statement: rank[0].statement, differs: !same(fit)} : lost("differ", rank);
  }

  // Which joint statement counts for a connector: the one rule, for every reader and for set_connector. at: a connector() of a board as a variant has it.
  // -> {part: the one it is about, or null, said: the statement that counts, if one does, among}. A connector with pads is about their part. One without
  // is about a part that something was said of: where several of these are as they were then, the part that the row names in `picks` for `among`, which
  // stands for just these statements. Else the first of the product that counts, then of the child.
  const partOf = ({part, seen: {footprint, mpn, pads}}) => canon([part, footprint, mpn, pads]);
  function jointFor({chosen: {contacts: board, interfaces}, stated, face}) {
    const owners = new Set(face.contacts.filter(c => c.terminal !== undefined).map(c => c.ownerId)), joints = stated.filter(x => x.statement.kind === "joint"), here = joints.filter(x => x.face === face.id);
    let [part = null] = owners, among;
    if (owners.size > 1) return {part: null};
    if (!part && joints.length) {
      const prefer = (list, has) => { const hit = list.filter(has); return hit.length ? hit : list; }, fits = x => counts(board, x.statement), there = x => board.part(x.statement.part);
      // Without any, what was said with a connector that is gone, when nothing else can be meant.
      const padded = new Set(interfaces.flatMap(f => f.contacts.map(c => c.ownerId))), known = here.filter(there), all = known.length ? known : joints.filter(x => there(x) && !padded.has(x.statement.part) && !interfaces.some(f => f.id === x.face));
      const first = prefer(prefer(all, fits), x => x.own), rivals = all.filter(fits);
      if (new Set(rivals.map(x => x.statement.part)).size > 1) among = chunkHash([...new Set(rivals.map(x => x.own + partOf(x.statement))), known.length ? "" : face.id].sort().join("\n"));
      const picked = among && all.find(x => x.own && x.picks?.[among])?.picks[among];
      part = (rivals.find(x => x.statement.part === picked) ?? (known.length || first.length === 1 ? first[0] : undefined))?.statement.part ?? face.connectors?.find(c => c?.kind === "joint")?.part ?? null;
    }
    const about = part && joints.length && board.part(part);
    if (!about) return {part};
    const exact = here.some(x => x.statement.part === part && (!owners.size || x.own));
    return {part, among, said: statementFor(exact ? here : joints, "joint", part, seenOf(about)).statement};
  }

  // Whether a board has a flexible stack or region, and which perpendicular direction ("left" | "right") reaches its outline edge first.
  const isFlexBoard = doc => !!doc?.stackup?.main?.flex || (doc?.stackup?.substacks || []).some(st => st?.flex);
  function edgeEntryOf(doc, slots, s, up) {
    const outline = doc?.outline;
    if (!Array.isArray(outline) || outline.length < 3) return null;
    const own = slots.filter(Boolean), mid = times(1 / own.length, own.reduce((n, q) => n.map((v, i) => v + q.p[i]), [0, 0, 0]));
    const left = cross(up, s), right = times(-1, left), ox = mid[0], oy = -mid[1];
    const cast = dir => {
      const dx = dir[0], dy = -dir[1];
      let best = Infinity;
      for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
        const [x1, y1] = outline[j], [x2, y2] = outline[i], sx = x2 - x1, sy = y2 - y1, det = dx * sy - dy * sx;
        if (Math.abs(det) < 1e-9) continue;
        const t = ((x1 - ox) * sy - (y1 - oy) * sx) / det, u = ((x1 - ox) * dy - (y1 - oy) * dx) / det;
        if (t > 1e-4 && u >= -1e-6 && u <= 1 + 1e-6 && t < best) best = t;
      }
      return best;
    };
    const dl = cast(left), dr = cast(right);
    return dl === Infinity && dr === Infinity ? null : dl <= dr ? "left" : "right";
  }
  function flexFingerInfo(chosen, face, part, pads) {
    const doc = chosen.project.documents.find(d => d.id === chosen.board);
    if (!isFlexBoard(doc)) return null;
    let synth = null, padSide = null;
    if (part && pads.length && pads[0].terminal !== undefined) {
      const item = doc.items.find(i => i.id === part), def = item && chosen.project.library.find(d => d.id === item.def);
      const bare = def?.componentKind === 3 || face.contacts.every(c => c.land === true) || !def?.footprint?.bodies3d?.length && !def?.footprint?.model3d;
      const sig = numbered(pads);
      if (!bare || !sig.length) return null;
      const sides = new Set(sig.map(q => q.pad.side));
      if (sides.size !== 1 || !["Top", "Bottom"].includes([...sides][0])) return null;
      padSide = [...sides][0]; synth = pads;
    } else {
      const collected = [];
      for (const c of face.contacts) {
        const ps = chosen.contacts.of(c.ownerId).filter(p => p.terminal === c.terminal);
        if (ps.length !== 1 || !["Top", "Bottom"].includes(ps[0].side)) return null;
        collected.push({...ps[0], terminal: ps[0].terminal ?? c.name, _contactId: c.id});
      }
      const sides = new Set(collected.map(p => p.side));
      if (collected.length < 2 || sides.size !== 1) return null;
      padSide = [...sides][0]; synth = collected;
    }
    return {doc, pads: synth, side: padSide, bareFree: !part || pads[0]?.terminal === undefined};
  }
  function resolveTableRef(view, instance, chosen, face, ref) {
    const c = face.contacts.find(x => x.id === ref) || face.contacts.find(x => x.name === ref) ||
      face.contacts.find(x => x.name.toLowerCase() === ref.toLowerCase()) || face.contacts.find(x => x.terminal === ref);
    if (c) return view.contact(instance, c.id, face.id);
    const owners = new Set(face.contacts.map(x => x.ownerId));
    if (owners.size === 1) {
      const [owner] = owners;
      if (chosen.contacts.of(owner).some(p => p.terminal === ref)) return view.pin(instance, owner, ref, face.id);
    }
    return {found: "contact", end: {instance, interface: face.id, contact: ref, name: ref, role: "", required: false}};
  }
  function plugTable(view, cable, end, plug) {
    const [instance, interfaceId] = plug.on, row = view.instances.get(instance), chosen = view.selected.get(instance), out = {instance, interface: interfaceId};
    if (!row) return {...out, reason: view.dark.has(instance) ? "unread" : view.modules.has(instance) ? "interface" : "board"};
    const faces = view.faces.get(row.source), face = faces?.mine.get(interfaceId);
    if (!chosen) return {...out, reason: "unread"};
    if (!face) return {...out, reason: view.dark.has(interfaceId) || faces.own.problems.some(p => p.id === interfaceId) ? "unread" : "interface"};
    const owners = new Set(face.contacts.map(c => c.ownerId)), part = owners.size === 1 ? [...owners][0] : null;
    const about = part && chosen.contacts.part(part);
    const found = cable.wires.map(w => Object.hasOwn(w, end.id) ? resolveTableRef(view, instance, chosen, face, w[end.id]) : null);
    return {...out, face, ...(part && {part}), ref: about?.ref || face.name, ...(about && {about}), found, ends: found.map(c => c && c.end)};
  }
  // ------------------------------------------------------------------ one installed cable
  // pin(instance, part, terminal, interface) and contacts are those of assembly.js. -> {run, cable, plugs: [Plug]}, in the order along the cable.
  // Plug: {id, end, plug, instance, face, part, ref, reason?: why its wires are not known, frame, ends: [the contact of each conductor | null],
  //        assumed: nobody told the first pad, one: the pad contact 1 of the plug is on, null when none is there,
  //        as(face): {slots, frame} if that face of the cable were there}
  function install(view, run) {
    const cable = view.cables.get(run.cable), ends = inOrder(cable.ends);
    if (cable.kind === "table") {
      return {run, cable, table: true, plugs: ends.map(end => {
        const plug = run.plugs.find(p => p.id === end.id), out = {id: end.id, end, plug, ends: Array(cable.wires.length).fill(null)};
        return plug ? Object.assign(out, plugTable(view, cable, end, plug)) : Object.assign(out, {reason: "free"});
      })};
    }
    return {run, cable, plugs: ends.map((end, at) => {
      const plug = run.plugs.find(p => p.id === end.id), out = {id: end.id, end, plug, ends: Array(cable.ways).fill(null)};
      return plug ? Object.assign(out, plugIn(view, cable, end, plug, at === ends.length - 1)) : Object.assign(out, {reason: "free"});
    })};
  }
  function plugIn(view, cable, end, plug, last) {
    const [instance, interfaceId] = plug.on, row = view.instances.get(instance), chosen = view.selected.get(instance), out = {instance, interface: interfaceId};
    if (!row) return {...out, reason: view.dark.has(instance) ? "unread" : view.modules.has(instance) ? "interface" : "board"};
    const faces = view.faces.get(row.source), face = faces?.mine.get(interfaceId);
    if (!chosen) return {...out, reason: "unread"};
    if (!face) return {...out, reason: view.dark.has(interfaceId) || faces.own.problems.some(p => p.id === interfaceId) ? "unread" : "interface"};
    const parts = new Set(face.contacts.map(c => c.ownerId)), [part] = parts, pads = parts.size === 1 ? chosen.contacts.of(part) : [];
    out.face = face;
    const finger = cable.kind === "ffc" ? flexFingerInfo(chosen, face, parts.size === 1 ? part : null, pads) : null;
    if (!finger && (!pads.length || pads[0].terminal === undefined)) return {...out, reason: "parts", has: parts.size, gone: parts.size === 1 && !pads.length};
    const usePads = finger ? finger.pads : pads;
    const about = finger?.bareFree ? {ref: face.name, side: finger.side} : chosen.contacts.part(part);
    const seen = finger?.bareFree ? null : seenOf(about);
    const said = finger?.bareFree ? {facts: {}} : statementFor(faces.stated, cable.kind, part, seen);
    const side = finger ? finger.side : about.side;
    Object.assign(out, {...(!finger?.bareFree && {part, seen}), ref: about.ref, about: {...about, side}, side, ...(finger && {finger: true}), statement: said.statement ?? null, differs: !!said.differs});
    let facts = said.facts;
    if (finger && !said.reason) {
      const pre = single(numbered(usePads), cable.ways, facts.first);
      if (!pre.reason) {
        const up = [0, 0, side === "Bottom" ? -1 : 1], autoEntry = edgeEntryOf(finger.doc, pre.slots, pre.s, up);
        facts = {contacts: "away", ...(autoEntry && {entry: autoEntry}), ...Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined))};
      }
    }
    const k = connector(cable, usePads, side, facts, plug);
    if (k.reason) return {...out, ...k, reason: said.reason && ["entry", "contacts", "first"].includes(k.reason) ? said.reason : k.reason, lacks: k.reason};
    // Pads that can be read alone do not make up for a first pad that was told and does not count any more.
    if (said.reason && said.first) return {...out, reason: said.reason, lacks: "first"};
    const as = face => plugged(k, cable.kind, {...end, face}, plug, last), met = as(end.face);
    if (met.reason) return {...out, ...met, as};
    const found = met.slots.map(q => !q ? null : q.pad._contactId ? view.contact(instance, q.pad._contactId, interfaceId) : view.pin(instance, part, q.name, interfaceId));
    return {...out, as, frame: met.frame, lacks: met.lacks, assumed: !!k.assumed, one: k.slots[0]?.name ?? null, found, ends: found.map(c => c && c.end)};
  }
  const known = p => !p.reason;

  // ------------------------------------------------------------------ is it the wiring that is wanted?
  // The four ways in which a flat cable can arrive. Each undoes itself, and two of them together give a third (^ of their places).
  const MAPS = ["straight", "ends", "rows", "both"], MAP = {straight: k => k, ends: (k, n) => n + 1 - k, rows: k => k % 2 ? k + 1 : k - 1, both: (k, n) => k % 2 ? n - k : n + 2 - k};
  const ARRIVES = {ends: "arrives reversed", rows: "arrives with its two rows exchanged", both: "arrives reversed and with its two rows exchanged"};
  const mapsOf = kind => kind === "ffc" ? MAPS.slice(0, 2) : MAPS, through = (list, map) => list.map((_, i) => list[MAP[map](i + 1, list.length) - 1]);
  // Whether the pads of one plug are 1 to N, or one of the maps of it. null: none of them, as with other numbering.
  const patternOf = ends => MAPS.find(m => ends.every((e, i) => !e || Number(e.terminal) === MAP[m](i + 1, ends.length))) ?? null;
  // What the user accepted of one end: the place in want of a contact, by its ID, or by its pad when nobody had published it.
  function accepted(want, end) {
    const at = new Map();
    want?.forEach((wire, i) => { const v = wire[end]; if (v) at.set(v.contact === undefined ? "pad " + v.pad : "contact " + v.contact, i); });
    return e => at.get("contact " + e?.contact) ?? at.get("pad " + e?.terminal);
  }
  // Compares two plugs p and q of one run, wire by wire. A map stands for the change of one plug that would give it.
  // -> {state: "right" | "wrong" | "unjudged", by: "want" | "roles" | "names" | null, wrong: [wire], best: the map that is right | null,
  //     same: {supplies, names: other equal names, clashes: supplies that must not meet}, could: the same with best, changed: [wire] whose accepted
  //     net is another one, stale, never: supplies clash with the cable the other way round too}
  function judge(kind, p, q, want) {
    const [inP, inQ] = [p, q].map(x => accepted(want, x.id)), applies = !!want && p.ends.some(e => e && inP(e) !== undefined) && q.ends.some(e => e && inQ(e) !== undefined);
    const nets = new Set(), was = (e, i, x) => want[i][x.id], hereP = new Set(p.ends.map(inP)), hereQ = new Set(q.ends.map(inQ));
    // What the evidence says of two contacts on one wire: "accepted", "wanted" (others belong together), "role", "equal" or null.
    const meet = (a, b) => {
      if (!a && !b) return null;
      const [i, j] = applies ? [a && inP(a), b && inQ(b)] : [], partner = (k, here) => k !== undefined && here.has(k);
      // An accepted contact whose partner is gone asks for nothing.
      if (i !== j && (partner(i, hereQ) || partner(j, hereP))) return "wanted";
      const [r, t] = [plainRole(a?.role), plainRole(b?.role)], differ = r && t && r !== t;
      if (a && b && i !== undefined && i === j) return [[a, p], [b, q]].every(([e, x]) => plainRole(was(e, i, x).role) === plainRole(e.role)) || r && r === t ? "accepted" : "role";
      return differ ? "role" : r && r === t ? "equal" : null;
    };
    const look = map => {
      const ERC = G.WaffleERC, other = through(q.ends, map), said = p.ends.map((a, i) => meet(a, other[i])), out = {map, said, other, bad: said.flatMap((v, i) => v === "wanted" || v === "role" ? [i + 1] : []), s: 0, e: 0, c: 0};
      p.ends.forEach((a, i) => { const b = other[i]; if (ERC.alike(a?.net, b?.net)) Net.isSupply(a.net) ? out.s++ : out.e++; else if (a && b && ERC.clash(a.net, b.net)) out.c++; });
      return out;
    };
    // More supplies that meet decide. Only when they are as many, fewer that clash: boards that differ in one voltage clash there with the right cable too.
    const rank = (m, n) => m.s - n.s || n.c - m.c;
    const [mine, ...others] = mapsOf(kind).map(look), possible = others.filter(m => !m.bad.length && (m.said.includes("accepted") || mine.bad.length === 0 || rank(m, mine) >= 0)).sort((a, b) => rank(b, a) || b.e - a.e);
    mine.said.forEach((v, i) => { if (v === "accepted") { const k = inP(p.ends[i]); if (was(null, k, p).net !== p.ends[i].net || was(null, k, q).net !== q.ends[i].net) nets.add(i + 1); } });
    const told = ({s, e, c}) => ({supplies: s, names: e, clashes: c}), could = m => m ? {best: m.map, could: told(m)} : {};
    const answer = (state, by, more) => ({state, by, wrong: [], best: null, same: told(mine), changed: [...nets], stale: !!want && !applies, never: others.find(m => m.map === "ends").c > 0, ...more});
    if (mine.bad.length) return answer("wrong", mine.said.includes("wanted") ? "want" : "roles", {wrong: mine.bad, ...could(possible[0])});
    const used = mine.said.filter((_, i) => p.ends[i]?.net && q.ends[i]?.net), settled = used.length > 0 && used.every(v => v === "accepted" || v === "equal"), [best] = possible;
    // Fewer clashes must not cost as many equal names.
    const better = possible.find(m => m.s > mine.s || rank(m, mine) > 0 && m.e - m.c > mine.e - mine.c), differs = m => m.other.some((e, i) => e?.net !== q.ends[i]?.net);
    if (better) return answer("wrong", "names", {wrong: p.ends.flatMap((a, i) => a?.net && !G.WaffleERC.alike(a.net, q.ends[i]?.net) && (Net.isSupply(a.net) || G.WaffleERC.alike(a.net, better.other[i]?.net)) ? [i + 1] : []), ...could(better)});
    if (applies && !possible.length) return answer("right", "want");
    if (settled && !possible.length) return answer("right", "roles");
    if (possible.some(m => !rank(m, mine) && (m.e > mine.e || m.e === mine.e && differs(m))) || !(mine.s + mine.e)) return answer("unjudged", null, could(best));
    return answer("right", "names");
  }
  // Two boards that each use a few wires of a bus may share none, and then compare only by chance. Pairs that are right by more than
  // the names of signals settle such a pair.
  function settle(pairs) {
    const linked = G.WaffleGeometry.keyedUnionFind();
    for (const {a, b, state, by, same} of pairs) if (state === "right" && (by !== "names" || same.supplies)) linked.join(a, b);
    return pairs.map(p => p.state === "wrong" && p.by === "names" && linked.root(p.a) === linked.root(p.b) ? {...p, state: "right", wrong: [], best: null} : p);
  }
  // The plugs to blame: the smallest set whose change makes all pairs right, of equal sets the later plugs. -> Map(plug -> map | null)
  function blame(count, pairs) {
    const wrong = pairs.filter(p => p.state === "wrong"), out = new Map(), steps = new Map(), seen = new Set();
    for (const {a, b, state, best} of pairs) if (state === "right" || best && state === "wrong") for (const [x, y] of [[a, b], [b, a]]) steps.set(x, [...(steps.get(x) || []), {to: y, by: MAPS.indexOf(best ?? "straight")}]);
    for (let from = 0; from < count; from++) if (!seen.has(from) && steps.has(from)) {
      const given = new Map([[from, 0]]);
      for (const [x, v] of given) for (const {to, by} of steps.get(x)) if (!given.has(to)) given.set(to, v ^ by);
      for (const x of given.keys()) seen.add(x);
      const choices = MAPS.map((_, k) => [...given].map(([x, v]) => [x, v ^ k]).filter(([, v]) => v)), weight = c => c.length * 1000 - c.reduce((n, [x]) => n + x, 0);
      for (const [x, v] of choices.reduce((m, c) => weight(c) < weight(m) ? c : m)) out.set(x, MAPS[v]);
    }
    // A pair that no change of the blamed plugs makes right: the plug with the most of them.
    let left = wrong.filter(p => !p.best || (MAPS.indexOf(out.get(p.a) ?? "straight") ^ MAPS.indexOf(out.get(p.b) ?? "straight")) !== MAPS.indexOf(p.best));
    left = left.filter(p => !out.has(p.a) && !out.has(p.b));
    while (left.length) {
      const often = x => left.filter(p => p.a === x || p.b === x).length, worst = [...Array(count).keys()].reduce((m, x) => often(x) >= often(m) ? x : m);
      out.set(worst, null);
      left = left.filter(p => p.a !== worst && p.b !== worst);
    }
    return out;
  }
  // The one change that makes a blamed plug right: {end, field, value} of the cable or the run, or null when no cable can.
  function repairOf({cable}, plug, map) {
    if (map !== "ends") return null;
    if (cable.kind === "ffc") return {end: plug.id, field: "face", value: plug.end.face === "front" ? "back" : "front"};
    return plug.plug.turned ? {end: plug.id, field: "turned", value: null} : {end: plug.id, field: "stripe", value: plug.end.stripe === "last" ? "first" : "last"};
  }
  // What accept_wiring must be given, so that nobody accepts wires that he has not seen.
  const tokenOf = ({run, cable, plugs}) => chunkHash(canon([run.id, cable.id, plugs.map(p => [p.id, p.reason ?? null, p.ends.map(e => e && [e.contact ?? null, e.terminal, e.role, e.net])])]));

  // ------------------------------------------------------------------ the report
  const someOf = (list, limit = 4) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : ""), count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  // Where contact 1 of plugs is by assumption: "at pad 1 of A J1, B J1 and at pad 2 of C J1". list: [[connector, pad | null]]
  function assumedAt(list) {
    const at = new Map();
    for (const [name, pad] of list) at.set(pad, [...(at.get(pad) || []), name]);
    return [...at].map(([pad, names]) => (pad === null ? "at a place without a pin of " : "at pad " + pad + " of ") + someOf([...new Set(names)], 8)).join(" and ");
  }
  const misfit = (made, p, at) => {
    const {run, cable} = made, what = run.name + ": " + at, w = count(cable.ways, "way");
    return {
      board: ["cable-plug", run.name + " has a plug on an installed board that was removed."], interface: ["cable-plug", run.name + " has a plug on an interface that no longer exists."],
      parts: ["cable-plug", p.gone ? what + " is no longer there: the part that its interface names is not on the board. Publish the interface again." : what + " is not one connector: " + (p.has > 1 ? "its interface has contacts of " + p.has + " parts" : "its contacts are bare pads") + ". A cable needs the interface of one part."],
      ways: ["cable-plug", what + " does not fit. The cable has " + w + ", and " + (p.has ? "the connector has " + count(p.has, "numbered pad") : "the connector has not") + "."],
      pitch: ["cable-plug", what + " does not fit. The cable has a pitch of " + cable.pitch + " mm, and the connector needs " + p.has + " mm."],
      pads: ["cable-unknown", what + " cannot be read: its pads do not stand in one row at even steps."],
      entry: ["cable-unknown", what + ": say on which side of the connector the cable goes in. Without it nobody knows which wire is which."],
      contacts: ["cable-unknown", what + (p.both ? " has contacts on both sides. Say for this cable which of them it touches." : ": say on which side the contacts of the connector are. Without it nobody knows which wire is which.")],
      first: ["cable-unknown", what + (p.mirrored ? " has mirrored pads. Contact 1 of a plug comes to pad " + p.mirrored.join(" or to pad ") + ". Say which, or correct the footprint." :
        p.ends ? ": pad 1 is not at the end of the row. Say whether pad " + p.ends.join(" or pad ") + " is the first." : ": say which pad is at the first place.")],
      face: ["cable-unknown", what + ": say on which face of the cable the bare contacts are at this end. Without it nobody knows which wire is which."],
      stripe: ["cable-unknown", what + ": say whether contact 1 of the socket is at conductor 1 (first) or at the last one. Without it nobody knows which wire is which."],
      changed: ["cable-unknown", what + " is another part, or has other pads, than the one that was described. Describe the connector again."],
      differ: ["cable-unknown", what + " is described in two ways that do not agree. Describe the connector again."]
    }[p.reason];
  };
  // Everything the runs of a product say in the report. t: what WaffleAssembly.report collects in, and its helpers.
  // -> {wires: [{run, wire, ends: [End | null], state: "joined" | "open" | "unknown" | "unused", reason?, lacks: [why this end
  //     joins nothing: "no-pad", "missing" or a LACK | null]}], ends in the order along the cable,
  //     cables: [{run, cable, wiring, judged, plugs}], unread: how many plugs are not known}
  function report(view, t) {
    const out = {wires: [], cables: [], unread: 0}, holds = new Map();
    for (const run of view.runs.values()) {
      if (!view.cables.has(run.cable)) continue; // The row that is missing or cannot be read is told as such.
      const made = install(view, run), {plugs} = made, nameOf = p => (view.instances.get(p.instance)?.name ?? "A removed board") + " " + (p.ref || p.face?.name || "connector"), ends = p => [{instance: p.instance, interface: p.interface, ...(p.part && {object: p.part, ref: p.ref})}];
      for (const p of plugs) {
        if (p.reason === "free") { t.say("cable-plug", "Hint", [run.id, p.id, "free"], run.name + ": an end of " + made.cable.name + " is plugged nowhere.", [], {reason: "free", meta: {run: run.id, end: p.id}}); continue; }
        const holdObj = p.part ?? (p.finger ? p.interface : null);
        if (holdObj) {
          const hKey = JSON.stringify([p.instance, holdObj, !!p.plug.behind]);
          t.add(holds, hKey, () => ({p, name: nameOf(p), by: [], rows: []})).by.push(run.name);
          holds.get(hKey).rows.push(run.id);
        }
        if (p.differs) t.say("cable-plug", "Hint", [run.id, p.id, "stated"], run.name + ": " + nameOf(p) + " is described in another way in its own project. The description in this product counts.", ends(p), {reason: "stated", meta: {run: run.id, end: p.id}});
        if (!p.reason) continue;
        out.unread++;
        if (p.reason !== "unread") { const [kind, text] = misfit(made, p, nameOf(p)); t.say(kind, "Error", [run.id, p.id, p.reason], text, ends(p), {reason: p.reason, ...(p.mirrored && {values: p.mirrored}), meta: {run: run.id, end: p.id}}); }
        if (p.part) for (const c of view.selected.get(p.instance).contacts.of(p.part)) t.mated.add(t.padOf({instance: p.instance, object: p.part, terminal: c.terminal}));
      }
      const key = plugs.filter(p => known(p) && p.assumed);
      if (key.length) t.say("cable-plug", "Hint", [run.id, "key"], run.name + ": assumed that contact 1 is " + assumedAt(key.map(p => [nameOf(p), p.one])) + ", as on a header with a key.", key.flatMap(ends), {reason: "key", meta: {run: run.id}});
      wiresOf(made, out.wires, t);
      const judged = made.table ? verdictTable(made, nameOf, t) : verdict(made, nameOf, t);
      out.cables.push({run: run.id, cable: made.cable.id, wiring: tokenOf(made), judged, plugs: plugs.map(p => ({end: p.id, state: p.reason ?? "known", ...(p.instance && {instance: p.instance, interface: p.interface}), ...(p.part && {object: p.part, ref: p.ref}),
        ...(known(p) && {pins: p.ends.map(e => e && (e.terminal ?? e.name)), ...(!made.table && {pattern: patternOf(p.ends), assumed: p.assumed, one: p.one})}), stated: !!p.statement}))});
    }
    for (const entries of t.direct.values()) for (const {mate, end: {instance, object}} of entries) { const hit = holds.get(JSON.stringify([instance, object ?? null, false])); if (hit) { if (!hit.touches) { hit.touches = true; hit.by.push("a connection without a cable"); } if (mate && !hit.rows.includes(mate)) hit.rows.push(mate); } }
    for (const [key, {p, name, by, rows}] of holds) if (by.length > 1) t.say("cable-plug", "Error", ["twice", ...JSON.parse(key)], name + " holds " + by.length + " things at once: " + by.join(", ") + ".", [{instance: p.instance, interface: p.interface, object: p.part, ref: p.ref}], {reason: "twice", meta: {rows}});
    for (const cable of view.cables.values()) {
      if (view.idle.cables.has(cable.id)) t.say("cable-unused", "Hint", [cable.id], cable.name + " is not installed anywhere in this product.", [], {meta: {rowId: cable.id}});
      const on = inOrder(cable.ends), near = cable.kind === "ribbon" && on.findIndex((e, i) => i && e.along !== undefined && on[i - 1].along !== undefined && e.along - on[i - 1].along < DEPTH);
      if (near > 0) t.say("cable-plug", "Error", [cable.id, "close"], cable.name + ": two sockets are " + round(on[near].along - on[near - 1].along) + " mm apart, less than the depth of one (" + DEPTH + " mm).", [], {reason: "close", meta: {cable: cable.id}});
    }
    return out;
  }
  const round = v => Math.round(v * 100) / 100;
  function wiresOf({run, cable, plugs}, wires, {say, label, joined, sound, mated, place, padOf, lack, add, LACK, LOST}) {
    const dark = plugs.find(p => p.reason && p.reason !== "free"), isTable = cable.kind === "table", ways = isTable ? cable.wires.length : cable.ways;
    for (let k = 0; k < ways; k++) {
      const tableWire = isTable ? cable.wires[k] : null;
      const met = plugs.map(p => known(p) ? p.found[k] : null), ends = met.map(c => c?.end ?? null), row = {run: run.id, wire: k + 1, ends, state: "joined", lacks: met.map((c, i) => !c ? (known(plugs[i]) && (!tableWire || Object.hasOwn(tableWire, plugs[i].id)) ? "no-pad" : null) : c.found in LOST ? "missing" : lack(c))}, all = met.filter(Boolean), good = all.filter(c => c.found === "yes" && !lack(c)), lost = all.filter(c => c.found in LOST);
      wires.push(row);
      for (const c of all) mated.add(padOf(c.end));
      if (lost.length) say("contact-missing", "Error", [run.id, k + 1], run.name + ", wire " + (k + 1) + ": " + lost.map(c => label(c.end) + " " + LOST[c.found]).join(", and ") + ".", lost.map(c => c.end), {reason: lost[0].found, meta: {run: run.id, surviving: all.filter(c => c.found !== "instance").map(c => c.end)}});
      for (const {end} of good) {
        add(add(sound, end.instance, () => new Map()), end.net, () => new Map()).set(end.contact ?? "pad " + padOf(end), end);
        joined.join(place(good[0].end.instance, good[0].end.net), place(end.instance, end.net));
      }
      const wanted = all.filter(c => c.end.required), open = dark ? [] : wanted.filter(c => c.found === "yes" && (lack(c) || !good.some(g => g !== c)));
      if (dark) Object.assign(row, {state: "unknown", reason: dark.reason});
      else if (good.length < 2) Object.assign(row, all.some(c => c.end.net || c.end.required) ? {state: "open", reason: lost.length ? "missing" : lack(all.find(lack) ?? {end: {fitted: true, net: "-"}}) ?? "alone"} : {state: "unused"});
      if (!open.length) continue;
      const why = all.filter(lack).map(c => label(c.end) + " " + LACK[lack(c)]);
      say("contact-open", "Error", [run.id, k + 1], run.name + ", wire " + (k + 1) + ": " + open.map(c => label(c.end)).join(" and ") + (open.length > 1 ? " are" : " is") + " open. " + (why.length ? why.join(", and ") : "The wire reaches no other contact") + ".", ends.filter(Boolean),
        {reason: row.reason ?? lack(open[0]), meta: {run: run.id, states: all.map(c => ({net: c.end.net ?? "", role: c.end.role ?? "", fitted: !!c.end.fitted, covered: !!c.covered}))}});
    }
  }
  const pinOf = (p, e, nameOf) => nameOf(p) + (e ? "." + (e.terminal ?? e.name ?? "?") + (e.net ? " (" + e.net + (e.role ? ", " + e.role : "") + ")" : e.role ? " (" + e.role + ")" : " (no net)") : " (no pad)");
  // Judging a kind:"table" cable: contact-by-contact wire list across arbitrary connectors.
  // Checks roles, supply clashes & crossed supplies via WaffleERC.supplies, and accepted wiring (want) without comparing pitch or way count.
  function verdictTable({run, cable, plugs}, nameOf, {say, directSupplyPairs, supplyPairKey, lack}) {
    const ERC = G.WaffleERC, ways = cable.wires.length, sure = plugs.map((p, at) => at).filter(at => known(plugs[at]));
    const instances = [...new Set(plugs.filter(p => p.instance).map(p => p.instance))];
    const wire = (idx, a, b) => "wire " + idx + " joins " + pinOf(plugs[a], plugs[a].ends[idx - 1], nameOf) + " to " + pinOf(plugs[b], plugs[b].ends[idx - 1], nameOf);
    const endsAt = (idx, a, b) => [a, b].map(x => plugs[x].ends[idx - 1]).filter(Boolean);
    const isSound = c => !!c && c.found === "yes" && !lack(c);
    const roleBad = [], supplyBad = [], crossed = [], wantChanged = new Set();
    let pairCount = 0;
    for (const a of sure) for (const b of sure) if (a < b) {
      pairCount++;
      const [p, q] = [plugs[a], plugs[b]], pairWires = [];
      for (let i = 0; i < ways; i++) {
        const [ca, cb] = [p.found?.[i], q.found?.[i]];
        if (isSound(ca) && isSound(cb)) pairWires.push([ca.end.net, cb.end.net]);
      }
      for (let i = 0; i < ways; i++) {
        const [ca, cb] = [p.found?.[i], q.found?.[i]], [x, y] = [p.ends[i], q.ends[i]];
        if (!x || !y) continue;
        if (run.want?.[i]) {
          const [wa, wb] = [run.want[i][p.id], run.want[i][q.id]];
          if (wa && wa.net !== x.net || wb && wb.net !== y.net) wantChanged.add(i + 1);
        }
        if (!isSound(ca) || !isSound(cb)) continue;
        const [rx, ry] = [plainRole(x.role), plainRole(y.role)];
        const roleClash = !!(rx && ry && rx !== ry);
        if (roleClash) roleBad.push([i + 1, a, b]);
        if (x.net && y.net) {
          const res = ERC.supplies(x.net, y.net, pairWires);
          if (res?.kind === "clash") {
            supplyBad.push([i + 1, a, b]);
            directSupplyPairs?.add(supplyPairKey(x.instance, x.net, y.instance, y.net));
          } else if (res?.kind === "crossed" && !roleClash) {
            crossed.push([i + 1, a, b, res]);
          }
        }
      }
    }
    if (roleBad.length) {
      const [first, a, b] = roleBad[0], all = [...new Set(roleBad.map(v => v[0]))];
      const wrongPairs = roleBad.map(([idx, pa, pb]) => [idx, plugs[pa].ends[idx - 1]?.net ?? "", plugs[pa].ends[idx - 1]?.role ?? "", plugs[pb].ends[idx - 1]?.net ?? "", plugs[pb].ends[idx - 1]?.role ?? ""]);
      say("cable-wiring", "Error", [run.id, "role"], run.name + " joins contacts with different roles: " + wire(first, a, b) + (roleBad.length > 1 ? ", and " + (roleBad.length - 1) + " more." : "."),
        roleBad.slice(0, 10).flatMap(v => endsAt(...v)), {reason: "role", values: all, meta: {run: run.id, instances, wrongPairs}});
    }
    if (supplyBad.length) {
      const allPairs = supplyBad.map(([idx, a, b]) => { const x = plugs[a].ends[idx - 1], y = plugs[b].ends[idx - 1]; return [[x.instance, x.contact || x.terminal || "", x.net], [y.instance, y.contact || y.terminal || "", y.net]]; });
      say("supply", "Error", [run.id, "supply"], run.name + ": " + wire(...supplyBad[0]) + (supplyBad.length > 1 ? ", and " + (supplyBad.length - 1) + " more like it" : "") + ". These supplies must not meet.",
        supplyBad.slice(0, 10).flatMap(v => endsAt(...v)), {reason: "clash", values: [...new Set(supplyBad.map(v => v[0]))], meta: {run: run.id, instances, pairs: allPairs}});
    } else if (crossed.length) {
      const [idx, a, b, res] = crossed[0], otherPlug = res.supplySide === 0 ? plugs[b] : plugs[a];
      const allPairs = crossed.map(([i, pa, pb]) => { const x = plugs[pa].ends[i - 1], y = plugs[pb].ends[i - 1]; return [[x.instance, x.contact || x.terminal || "", x.net], [y.instance, y.contact || y.terminal || "", y.net]]; });
      say("supply", "Warning", [run.id, "crossed"], run.name + ": " + wire(idx, a, b) + (crossed.length > 1 ? ", and " + (crossed.length - 1) + " more like it" : "") + ". " + res.supply + " of " + nameOf(otherPlug) + " is unpaired on another wire.",
        crossed.slice(0, 10).flatMap(v => endsAt(v[0], v[1], v[2])), {reason: "crossed", values: [...new Set(crossed.map(v => v[0]))], meta: {run: run.id, instances, pairs: allPairs}});
    }
    if (wantChanged.size) say("cable-changed", "Warning", [run.id, "net"], run.name + ": other nets than those that were accepted are on " + (wantChanged.size === 1 ? "wire " : "wires ") + someOf([...wantChanged].sort((a, b) => a - b), 12) + ". Look at the wiring and accept it again.", [], {reason: "net", values: [...wantChanged], meta: {run: run.id, instances}});
    const hasUnknown = plugs.some(p => p.reason && p.reason !== "free") || !pairCount;
    return {state: roleBad.length || supplyBad.length ? "wrong" : hasUnknown ? "unknown" : "right", by: "table"};
  }
  // The findings on the wiring of one run. -> {state: "right" | "wrong" | "unjudged" | "unknown", by}
  function verdict({run, cable, plugs}, nameOf, {say, directSupplyPairs, supplyPairKey}) {
    const ERC = G.WaffleERC, found = [], sure = plugs.map((p, at) => at).filter(at => known(plugs[at])), linked = G.WaffleGeometry.keyedUnionFind();
    const instances = [...new Set(plugs.filter(p => p.instance).map(p => p.instance))];
    for (const a of sure) for (const b of sure) if (a < b) found.push({a, b, ...judge(cable.kind, plugs[a], plugs[b], run.want)});
    const pairs = settle(found);
    for (const {a, b, state} of pairs) if (state !== "unjudged") linked.join(a, b);
    const wire = (idx, a, b) => "wire " + idx + " joins " + pinOf(plugs[a], plugs[a].ends[idx - 1], nameOf) + " to " + pinOf(plugs[b], plugs[b].ends[idx - 1], nameOf), endsAt = (idx, a, b) => [a, b].map(x => plugs[x].ends[idx - 1]).filter(Boolean);
    for (const [x, map] of blame(plugs.length, pairs)) {
      const p = plugs[x], pair = (map && pairs.find(q => q.state === "wrong" && q.best && (q.a === x || q.b === x))) || pairs.find(q => q.state === "wrong" && (q.a === x || q.b === x)) || pairs.find(q => q.state === "wrong"), {wrong: [first], wrong: all, by, a, b} = pair, repair = map && repairOf({cable}, p, map), {same, could} = pair, joins = (n, what, other) => " " + (!n ? "No wires join" : n === 1 ? "1 wire joins" : n + " wires join") + what + ". The other way it would be " + (other || "none") + ".";
      const counts = !could || by !== "names" ? "" : could.supplies > same.supplies ? joins(same.supplies, " equal supplies", could.supplies) : joins(same.clashes, " supplies that must not meet", could.clashes);
      const cure = !map ? " No change of the cable makes every wire right. Compare the pins of the two boards." :
        repair?.field === "stripe" ? " With contact 1 of that socket at the other edge of the cable it would be right." : repair?.field === "turned" ? " Plugged the right way round it would be right." :
          repair ? " A cable with its contacts on " + (cable.ends[0].face === cable.ends[1].face ? "opposite sides" : "the same side") + " would be right, or the pins of " + nameOf(p) + " in the other order on its board." :
            p.plug.behind ? " The plug comes from behind, which exchanges the rows. No cable repairs that." : " No cable repairs exchanged rows. Look at the footprint, or say which pad contact 1 comes to.";
      const still = repair && could?.clashes ? " Then " + (could.clashes === 1 ? "1 wire still joins" : could.clashes + " wires still join") + " supplies that must not meet: compare the pins of the two boards." : "";
      const wrongPairs = all.map(idx => [idx, plugs[a].ends[idx - 1]?.net ?? "", plugs[a].ends[idx - 1]?.role ?? "", plugs[b].ends[idx - 1]?.net ?? "", plugs[b].ends[idx - 1]?.role ?? ""]);
      say("cable-wiring", "Error", [run.id, p.id], run.name + " " + (map ? ARRIVES[map] + " at " + nameOf(p) : "joins contacts that do not belong together at " + nameOf(p)) + (first ? ": " + wire(first, a, b) + (all.length > 1 ? ", and " + (all.length - 1) + " more " + (all.length > 2 ? "are" : "is") + " wrong" : "") + "." : ".") +
        (by === "want" ? " Another wiring was accepted." : "") + counts + cure + still, first ? endsAt(first, a, b) : [], {reason: {want: "wanted", roles: "role", names: "names"}[by], values: all, end: p.id, map, ...(repair && {repair}), meta: {run: run.id, instances, wrongPairs}});
    }
    const bad = [], crossed = [];
    let never = true;
    for (const {a, b, state, never: always} of pairs) {
      if (state === "wrong") {
        for (let i = 0; i < cable.ways; i++) {
          const [x, y] = [plugs[a].ends[i], plugs[b].ends[i]];
          if (x?.net && y?.net && ERC.supplies(x.net, y.net, false)?.kind === "clash")
            directSupplyPairs?.add(supplyPairKey(x.instance, x.net, y.instance, y.net));
        }
        continue;
      }
      const pairWires = [];
      for (let i = 0; i < cable.ways; i++) { const [x, y] = [plugs[a].ends[i], plugs[b].ends[i]]; if (x?.net && y?.net) pairWires.push([x.net, y.net]); }
      for (let i = 0; i < cable.ways; i++) {
        const [x, y] = [plugs[a].ends[i], plugs[b].ends[i]];
        if (!x?.net || !y?.net) continue;
        const res = ERC.supplies(x.net, y.net, pairWires);
        if (res?.kind === "clash") {
          bad.push([i + 1, a, b]); never &&= always;
          directSupplyPairs?.add(supplyPairKey(x.instance, x.net, y.instance, y.net));
        } else if (res?.kind === "crossed") crossed.push([i + 1, a, b, res]);
      }
    }
    if (bad.length) {
      const allPairs = bad.map(([idx, a, b]) => { const x = plugs[a].ends[idx - 1], y = plugs[b].ends[idx - 1]; return [[x.instance, x.contact || x.terminal || "", x.net], [y.instance, y.contact || y.terminal || "", y.net]]; });
      say("supply", "Error", [run.id, "supply"], run.name + ": " + wire(...bad[0]) + (bad.length > 1 ? ", and " + (bad.length - 1) + " more like it" : "") + (never ? ". The boards disagree on this contact, and no cable repairs that." : ". Compare the pins of the two boards, and which way round the cable is."),
        bad.slice(0, 10).flatMap(v => endsAt(...v)), {reason: "clash", values: [...new Set(bad.map(v => v[0]))], meta: {run: run.id, instances, pairs: allPairs}});
    } else if (crossed.length) {
      const [idx, a, b, res] = crossed[0], otherPlug = res.supplySide === 0 ? plugs[b] : plugs[a];
      const allPairs = crossed.map(([i, pa, pb]) => { const x = plugs[pa].ends[i - 1], y = plugs[pb].ends[i - 1]; return [[x.instance, x.contact || x.terminal || "", x.net], [y.instance, y.contact || y.terminal || "", y.net]]; });
      say("supply", "Warning", [run.id, "crossed"], run.name + ": " + wire(idx, a, b) + (crossed.length > 1 ? ", and " + (crossed.length - 1) + " more like it" : "") + ". " + res.supply + " of " + nameOf(otherPlug) + " is unpaired on another wire.",
        crossed.slice(0, 10).flatMap(v => endsAt(v[0], v[1], v[2])), {reason: "crossed", values: [...new Set(crossed.map(v => v[0]))], meta: {run: run.id, instances, pairs: allPairs}});
    }
    const moved = new Set(pairs.flatMap(q => q.changed)), stale = run.want && sure.filter(x => pairs.some(q => (q.a === x || q.b === x) && q.stale) && !pairs.some(q => (q.a === x || q.b === x) && !q.stale));
    if (moved.size) say("cable-changed", "Warning", [run.id, "net"], run.name + ": other nets than those that were accepted are on " + (moved.size === 1 ? "wire " : "wires ") + someOf([...moved].sort((a, b) => a - b), 12) + ". Look at the wiring and accept it again.", [], {reason: "net", values: [...moved], meta: {run: run.id, instances}});
    if (stale?.length) say("cable-changed", "Warning", [run.id, "gone"], run.name + ": the accepted wiring no longer applies to " + someOf(stale.map(x => nameOf(plugs[x]))) + ". It is judged by roles and net names.", [], {reason: "gone", meta: {run: run.id, instances}});
    const lost = new Set(), without = !run.want ? [] : sure.filter(x => !stale.includes(x)).filter(x => {
      const here = new Set(plugs[x].ends.map(accepted(run.want, plugs[x].id))), gone = run.want.flatMap((w, i) => w[plugs[x].id] && !here.has(i) ? [i] : []);
      for (const y of sure) plugs[y].ends.map(accepted(run.want, plugs[y].id)).forEach((i, k) => { if (gone.includes(i)) lost.add(k + 1); });
      return gone.length;
    });
    if (without.length) say("cable-changed", "Warning", [run.id, "gone", "contacts"], run.name + ": accepted contacts of " + someOf(without.map(x => nameOf(plugs[x]))) + " are gone." + (lost.size ? " Wire" + (lost.size > 1 ? "s " : " ") + someOf([...lost].sort((a, b) => a - b), 12) + (lost.size > 1 ? " are" : " is") + " judged by roles and net names." : "") + " Look at the wiring and accept it again.", [], {reason: "gone", values: [...lost], meta: {run: run.id, instances}});
    const group = x => sure.filter(y => linked.root(y) === linked.root(x)), main = sure.reduce((m, x) => group(x).length > group(m).length ? x : m, sure[0]), apart = pairs.length ? sure.filter(x => !group(main).includes(x)) : [];
    if (apart.length) {
      const hint = pairs.some(q => q.state === "unjudged" && q.could?.names > q.same.names && apart.some(x => q.a === x || q.b === x)) ? " Another cable would join more equal names, but no more supplies." : "";
      say("cable-unjudged", "Warning", [run.id], run.name + ": nothing says whether the wires at " + someOf(apart.map(x => nameOf(plugs[x]))) + " are the ones you want." + hint + " Look at the wire table and accept the wiring, or give the contacts roles.", [], {meta: {run: run.id, instances}});
    }
    const lead = pairs.find(q => q.state === "wrong") ?? pairs.find(q => q.state === "unjudged") ?? pairs[0];
    return {state: bad.length ? "wrong" : plugs.some(p => p.reason && p.reason !== "free") || !pairs.length ? "unknown" : lead.state === "unjudged" && !apart.length ? "right" : lead.state, by: lead?.by ?? null};
  }

  // ------------------------------------------------------------------ edits
  // As those of assembly.js: each works on a draft {product, children, rows, shown, view(variant?), own(pcb), put, drop, note, uses}.
  const need = (map, id, what) => map.get(id) || fail("There is no " + what + " " + id + " in this product.");
  const onBoard = (draft, on) => need(draft.rows.instances, on?.[0], "installed board");
  const keep = (row, ...keys) => Object.fromEntries(keys.filter(k => row[k] !== undefined && row[k] !== null && row[k] !== false).map(k => [k, row[k]]));
  const plugRow = ({id: end, on, ...rest}, given) => ({id: end ?? given, on, ...keep(rest, "turned", "behind", "contacts")});
  const endRow = e => ({...e, id: e.id ?? G.WaffleUUID.next()});
  // The accepted wiring of the base design for plugs on other connectors, by contact name. undefined when a contact is not there or is another one: then it is dropped.
  function carried(draft, {want, plugs}, next) {
    const view = draft.view(null), face = on => view.connector(on)?.face, old = new Map(plugs.map(p => [p.id, p]));
    try {
      return want.map(wire => Object.fromEntries(Object.entries(wire).flatMap(([end, v]) => {
        const to = next.find(p => p.id === end), from = old.get(end), same = to && from && canon(to.on) === canon(from.on);
        if (!to) return [];
        if (same) return [[end, v]];
        const now = face(to.on), name = v.contact === undefined ? null : face(from.on)?.contacts.find(c => c.id === v.contact)?.name, hit = now?.contacts.find(c => name === null ? c.terminal === v.pad : c.name === name);
        if (name === undefined || !hit && name !== null) throw Error("gone");
        const {instance, to: inner} = view.connector(to.on), at = hit ? view.contact(instance, inner(hit.id)) : view.pin(instance, now.contacts[0].ownerId, v.pad);
        // What was accepted holds for contacts with the same role and net, and for no others.
        if (at.found !== "yes" || at.end.net !== v.net || plainRole(at.end.role) !== plainRole(v.role)) throw Error("gone");
        return [[end, acceptedRow(at.end)]];
      }))).filter(w => Object.keys(w).length);
    } catch { return undefined; } // silent: probe. The edit says that the accepted wiring was dropped.
  }
  // A row names the contact that is published for it, when there is one.
  const acceptedRow = e => e.contact === undefined ? {pad: e.terminal, net: e.net} : {contact: e.as?.contact ?? e.contact, ...(e.role && {role: e.role}), net: e.net};
  // want without the ends that are gone. An empty one is left out.
  const trimmed = (want, ends) => { const left = want?.map(w => Object.fromEntries(Object.entries(w).filter(([end]) => ends.has(end)))).filter(w => Object.keys(w).length); return left?.length ? {want: left} : {}; };
  // Two boards are joined by a connection or by an installed cable, and an edit may make one of the other: the row stays, with its ID, and with
  // where it is installed (fitted).
  const joined = (draft, id) => draft.rows.mates.get(id) ?? need(draft.rows.runs, id, "connection");
  const fitted = ({installed, choices = {}}) => {
    const kept = Object.entries(choices).filter(([, c]) => c.installed !== undefined).map(([v, c]) => [v, {installed: c.installed}]);
    return {...(installed === false && {installed}), ...(kept.length && {choices: Object.fromEntries(kept)})};
  };
  const cablesOf = run => [run.cable, ...Object.values(run.choices ?? {}).map(c => c.cable)].filter(Boolean);
  const EDITS = {
    // One installed cable, new or changed (id). cable: the ID of a cable, or the fields of a new one, whose ways and pitch may be left
    // out: they are read from the pads. plugs: [{on: [instance, interface], id?: end, turned?, behind?, contacts?}]. When they name no ends
    // they go in the order in which the ends of a new cable are given, and in the order along one that is there. like: a run that this one is a copy of, with the same cable, turns and accepted wiring.
    connect_cable(draft, {id: which, name, cable, plugs, like}) {
      // A connection without a cable (id) becomes one with it. An installed cable may get a new one of another kind, or one of its own when it shares its cable with others.
      const {runs, cables} = draft.rows, replaced = which === undefined ? null : joined(draft, which), old = replaced?.type === "run" ? replaced : null, model = like === undefined ? old : need(runs, like, "installed cable");
      if (old && plain(cable) && cable.kind === cables.get(old.cable)?.kind && !G.WaffleAssemblyRows.elsewhere(draft.rows, old.cable, which, null, G.Waffle.variants.list(draft.product).map(v => v.id)).length) fail("Change the cable itself with set_cable, or name another one.");
      if (!model && (cable === undefined || !plugs?.length)) fail("Give the cable and what it is plugged into.");
      if (!old && !plugs?.length) fail("Say what the copy is plugged into.");
      const key = plain(cable) ? newCable(draft, cable, plugs) : cable ?? model.cable, row = need(draft.rows.cables, key, "cable"), before = model && cables.get(model.cable), ends = plain(cable) ? row.ends : inOrder(row.ends), moved = before && before.id !== key;
      const given = (plugs ?? model.plugs).length;
      if (given > ends.length) fail(row.name + " has " + count(ends.length, "end") + ", and " + count(given, "plug") + (given === 1 ? " is" : " are") + " given.");
      const places = before && inOrder(before.ends).map(e => e.id), at = p => moved ? ends[places.indexOf(p.id)]?.id : p.id, was = (model?.plugs || []).map(p => ({...p, id: at(p)})).filter(p => p.id);
      const next = plugs ? plugs.map((p, k) => { const end = p.id ?? ends[k].id, base = was.find(x => x.id === end); return plugRow({...(base && keep(base, "turned", "behind", "contacts")), ...p}, end); }) : was;
      if (moved && !plugs) draft.note("The ends of " + before.name + " and " + row.name + " were matched by their order.");
      for (const p of next) onBoard(draft, p.on);
      if (next.length >= 2 && new Set(next.map(p => p.on[0])).size === 1) fail("A cable cannot connect a board to itself. Splitting one board file into separate pieces is not supported.");
      const renamed = moved ? model.want?.map(w => Object.fromEntries(Object.entries(w).flatMap(([end, v]) => { const to = at({id: end}); return to ? [[to, v]] : []; }))).filter(w => Object.keys(w).length) : model?.want;
      const want = renamed?.length ? carried(draft, {want: renamed, plugs: was}, next) : undefined;
      if (!old && model?.want && !want?.length) draft.note("The accepted wiring of " + model.name + " does not fit these connectors, so it was dropped. Look at the wires and accept them again.");
      // Cables and wirings that variants chose: a cable goes on when it has the ends, a wiring only at the same connectors.
      const still = canon(next.map(p => [p.id, p.on])) === canon((old?.plugs ?? []).map(p => [p.id, p.on])) && key === old?.cable, choices = Object.entries(old?.choices ?? {}).flatMap(([v, {cable: own, want: accepted, ...c}]) => {
        const fits = own && next.every(p => cables.get(own)?.ends.some(e => e.id === p.id)), kept = {...c, ...(fits && {cable: own}), ...(still && accepted && {want: accepted})};
        return Object.keys(kept).length ? [[v, kept]] : [];
      });
      const title = name ?? replaced?.name ?? next.map(p => onBoard(draft, p.on).name).join(" to ");
      draft.put("assembly", {type: "run", name: title.slice(0, 160), cable: key, plugs: next, ...(want?.length && {want}), ...(replaced?.info && {info: replaced.info}), ...(replaced && !old ? fitted(replaced) : {...(old?.installed === false && {installed: false}), ...(choices.length && {choices: Object.fromEntries(choices)})})}, which);
      if (old && plain(cable)) draft.sweep(cablesOf(old));
      return which === undefined ? "connect with cable" : "change " + title;
    },
    // Fields of a cable, for every place where it is installed. ends is the whole list: an end that keeps its ID keeps its plugs.
    set_cable(draft, {id: which, values}) {
      const row = need(draft.rows.cables, which, "cable"), next = {...row};
      for (const [k, v] of Object.entries(values)) {
        if (["id", "type", "format"].includes(k)) fail("The " + k + " of a row cannot be changed.");
        if (v === null) delete next[k]; else next[k] = k === "ends" ? v.map(endRow) : v;
      }
      draft.put("assembly", next, which);
      return "change " + next.name;
    },
    // What a person says about a connector that no drawing tells. on: [instance, interface] of this product, kept in the product; or
    // pcb and part of a board of this very project, kept with its interface and frozen with its revisions. A statement is for the part as the
    // shown variant has it: another revision of the board may have other pads, and a statement of its own.
    set_connector(draft, {on, pcb, interface: faceId, part, kind, entry, contacts, first, opens, at, play, source}) {
      const view = draft.view(), own = on === undefined, row = own ? null : onBoard(draft, on), product = !own && view.places.get(on[0]);
      if (product?.product) fail(row.name + " is a product. What its connectors are is said in " + product.title + ".");
      const chosen = own ? null : view.selected.get(on[0]) || fail("The board of " + row.name + " cannot be read.");
      const board = own ? draft.own(pcb) : chosen.contacts, from = own ? null : view.instances.get(on[0]).source, where = own ? null : view.sources.get(from), face = own ? null : view.faces.get(from).mine.get(on[1]) || fail(row.name + " has no interface " + on[1] + ".");
      const type = kind ?? (opens !== undefined || at !== undefined || play !== undefined ? "joint" : contacts === undefined || contacts === null ? "ribbon" : "ffc");
      const faces = [...draft.rows.interfaces.values()].filter(f => own ? f.project === undefined && f.pcb === pcb : f.project === where.project.id && f.pcb === where.pcb), said = f => (f.connectors || []).filter(readable);
      const contactlessJoint = !own && type === "joint" && face && !face.contacts.length;
      const linked = !own && face ? faces.find(f => f.id === face.id || f.for === face.id) : null;
      const owner = part ?? face?.contacts[0]?.ownerId ?? (type === "joint" && face ? jointFor(view.connector(on)).part : undefined);
      const about = owner && board.part(owner);
      if (!about) fail("Name a component" + (type === "joint" ? " on the board." : " with pads."));
      const home = own
        ? (faceId ? faces.find(f => f.id === faceId) : null) ?? faces.find(f => said(f).some(s => s.part === owner)) ?? faces.find(f => f.contacts.some(c => c.ownerId === owner))
        : contactlessJoint
          ? linked
          : linked ?? faces.find(f => (f.contacts.length || f.for !== undefined || !said(f).some(s => s.kind === "joint")) && said(f).some(s => s.part === owner)) ?? faces.find(f => f.contacts.some(c => c.ownerId === owner));
      const seen = seenOf(about), mine = s => s.part === owner && s.kind === type;
      if (own && !home && type !== "joint") fail("Publish the contacts of " + about.ref + " first.");
      const old = home && said(home).find(s => mine(s) && canon(s.seen) === canon(seen)), was = old?.states ?? [null, null, null];
      let states;
      if (type === "joint") {
        states = [opens, at, play].map((v, i) => v === undefined ? was[i] : v);
        const bad = G.WaffleAssemblyRows.jointCheck(states);
        if (bad) fail("Joint statement " + (bad === "newer" ? "has an unknown field." : bad + "."));
      } else {
        states = [entry, contacts, first].map((v, i) => v === undefined ? was[i] : v);
        if (![null, ...ENTRIES].includes(states[0]) || ![null, ...SIDES, "both"].includes(states[1])) fail("entry is up, left or right. contacts is board, away, left, right or both.");
        if (states[2] !== null && !about.pads.some(([number]) => number === states[2])) fail(about.ref + " has no pad " + states[2] + ".");
        if (type === "ribbon" && states[1] !== null) fail("contacts is a word for FFC connectors.");
      }
      const statement = {part: owner, kind: type, states, seen, ...((source ?? old?.source) && {source: source ?? old.source})}, again = s => readable(s) && s.kind === type && partOf(s) === partOf(statement);
      // Every installed board of this kind, as the base design has it, and as each variant that chose another revision or variant of it. at: this
      // connector there, and those without pads, which may read what is said of this one.
      const chose = (row, v) => ["source", "variant"].some(k => row.choices?.[v]?.[k] !== undefined);
      const uses = own ? [] : [...draft.rows.instances.values()].flatMap(row => [null, ...G.Waffle.variants.list(draft.product).map(v => v.id).filter(v => chose(row, v))].flatMap(variant => {
        const as = draft.view(variant), s = as.sources.get(as.instances.get(row.id)?.source), board = as.selected.get(row.id)?.contacts;
        if (s?.project.id !== where.project.id || s.pcb !== where.pcb) return [];
        const ats = type === "joint" && board ? [...as.faces.get(s.id).mine.values()].filter(f => f.id === face.id || !f.contacts.length).map(f => as.connector([row.id, f.id])) : [];
        return [{row, variant, board}, ...ats.map(at => ({row, variant, board, at, was: jointFor(at).said}))];
      }));
      // The statement is for the connector shown, and wherever one about the same part was read, or none. The others go on reading what they did.
      const among = at => jointFor({...at, stated: [{own: true, face: face.id, statement}, ...at.stated]}).among;
      for (const u of uses) if (u.at) {
        const free = !u.was || again(u.was), takes = u.at.face.id === face.id && counts(u.board, statement) && (free || among(u.at) === among(view.connector(on)));
        u.now = takes ? statement : free ? null : u.was;
      }
      // Once no board reads another one, what was said of other parts goes, but not while one of the boards cannot be seen.
      const replaceContactlessJoint = type === "joint" && (contactlessJoint || own && !!home && !home.contacts.length), all = home?.connectors || [];
      const needed = s => uses.some(u => !u.board || (contactlessJoint ? u.now && u.now !== statement : counts(u.board, s)));
      const gone = s => again(s) || (replaceContactlessJoint ? s.kind === "joint" : !own && mine(s)) && !needed(s);
      const connectors = all.filter(s => s === old || !readable(s) || !gone(s)).map(s => s === old ? statement : s), picks = {...home?.picks};
      if (!old) connectors.push(statement);
      if (type === "joint" && face && (!home || home === linked)) {
        // This row comes before what was said with another connector, so it takes over what is read there. A second row for the same connector, of a merge, does not say it again.
        for (const {at, now} of uses) if (now && at.face.id === face.id && at.stated.some(x => x.own && x.face !== face.id && x.statement === now) && !connectors.some(s => readable(s) && partOf(s) === partOf(now))) connectors.push(now);
        for (const f of faces) if (f !== home && [f.id, f.for].includes(face.id) && said(f).some(again)) draft.put("interface", {...f, connectors: f.connectors.filter(s => !again(s))}, f.id);
      }
      const base = home ?? {name: about.ref + " connector", pcb: own ? pcb : where?.pcb, ...(own ? {} : {project: where?.project.id}), contacts: [], ...(!own && face && {for: face.id})};
      const read = at => jointFor({...at, stated: [...connectors.filter(readable).map(s => ({own: true, face: base.for ?? base.id, statement: s, picks})), ...at.stated.filter(x => !all.includes(x.statement) && !(x.own && x.face === face.id && again(x.statement)))]});
      for (const {at, now} of uses) if (now) { const got = read(at); if (got.among && got.said !== now) picks[got.among] = now.part; }
      draft.put("interface", {...base, connectors, ...(Object.keys(picks).length && {picks})}, home?.id);
      const shown = u => u.row.id === on[0] && u.variant === (chose(u.row, draft.shown) ? draft.shown : null), other = uses.filter(u => u.at && !shown(u) && canon(read(u.at).said?.states ?? null) !== canon(u.was?.states ?? null));
      draft.uses("Also changed", other.filter((u, i) => other.findIndex(v => v.row === u.row && v.variant === u.variant) === i));
      return "describe " + about.ref;
    },
    // Keeps the present wiring of a run as the one that is wanted. wiring: the token of the report it was seen in.
    // variant: as that variant has it. It gets an accepted wiring of its own when it changes the cable, or a board that it is plugged into.
    accept_wiring(draft, {run: which, wiring, variant = null}) {
      const row = need(draft.rows.runs, which, "installed cable"), view = draft.view(variant, false), run = view.runs.get(which), made = need(draft.rows.cables, run?.cable, "cable") && install(view, run), dark = made.plugs.find(p => p.reason && p.reason !== "free");
      if (dark) fail("The wires of " + run.name + " are not known yet, so they cannot be accepted.");
      if (tokenOf(made) !== wiring) fail("The wiring of " + run.name + " is not the one that was looked at. Read the report again, look at the wires and accept those.");
      const want = made.plugs[0].ends.map((_, i) => Object.fromEntries(made.plugs.flatMap(p => p.ends[i] ? [[p.id, acceptedRow(p.ends[i])]] : []))).filter(w => Object.keys(w).length);
      const differs = v => v !== null && (row.choices?.[v]?.cable !== undefined || row.plugs.some(p => { const c = draft.rows.instances.get(p.on[0])?.choices?.[v]; return !!c && ["installed", "source", "variant"].some(k => c[k] !== undefined); }));
      draft.put("assembly", differs(variant) ? {...row, choices: {...row.choices, [variant]: {...row.choices?.[variant], want}}} : {...row, want}, which);
      return "accept wiring of " + run.name;
    }
  };
  // variant: the one that gets it, whose pads tell what is not given. Not given: the shown one.
  function newCable(draft, {kind, ways, pitch, ends, supply, name, ...rest}, plugs, variant) {
    if (!["ribbon", "ffc", "table"].includes(kind)) fail("Say what the cable is: ribbon, ffc or table.");
    if (kind === "table") {
      const row = {type: "cable", name: name ?? "Cable", kind, ...(ways !== undefined && {ways}), ...(pitch !== undefined && {pitch}), supply: supply ?? "ready",
        ends: (ends ?? plugs.map(() => ({}))).map(endRow), ...rest}, id = draft.put("assembly", row);
      draft.rows.cables.set(id, {...row, id});
      return id;
    }
    let read = null;
    if (ways === undefined || pitch === undefined) {
      const at = onBoard(draft, plugs[0].on) && draft.view(variant).connector(plugs[0].on), parts = at ? new Set(at.face.contacts.map(c => c.ownerId)) : new Set(), [owner] = parts;
      const pads = at ? (parts.size === 1 ? at.chosen.contacts.of(owner) : null) : null;
      const finger = at && kind === "ffc" ? flexFingerInfo(at.chosen, at.face, parts.size === 1 ? owner : null, pads || []) : null;
      read = finger ? propose(finger.pads, kind) : pads?.length ? propose(pads, kind) : null;
      if (!read) fail("The ways and the pitch cannot be read from the pads of the first connector. Give both.");
    }
    const row = {type: "cable", name: name ?? (kind === "ribbon" ? "Ribbon " : "FFC ") + (ways ?? read.ways), kind, ways: ways ?? read.ways, pitch: pitch ?? read.pitch, supply: supply ?? (kind === "ribbon" ? "parts" : "ready"),
      ends: (ends ?? plugs.map(() => ({}))).map(endRow), ...rest}, id = draft.put("assembly", row);
    draft.rows.cables.set(id, {...row, id});
    return id;
  }
  // What a cable needs to fit these pads, or null. kind: only that one. {kind, ways, pitch}: read from the places of the pads, so they are facts.
  // entry and contacts are proposals with the reason for each, never facts: {value, source}.
  function propose(pads, kind, {about, stated = []} = {}) {
    const all = numbered(pads), prefix = all.some(q => q.name === "1") ? "" : NUMBER.exec(all[0]?.name ?? "")?.[1] ?? "", names = new Set(all.map(q => q.name));
    let most = 0;
    while (names.has(prefix + (most + 1))) most++;
    const first = prefix ? prefix + "1" : undefined, side = about?.side ?? "Top", top = Math.max(all.length, ...all.map(q => Number(NUMBER.exec(q.name)[2])));
    // Pins of a header may have been taken out, so its highest number counts too, and the last one may be missing. Tabs may have numbers.
    for (const type of kind ? [kind] : ["ribbon", "ffc"]) for (let [ways, low] = type === "ribbon" ? [Math.min(LIMIT.ways, top + top % 2), Math.max(6, all.length - 4)] : [Math.min(LIMIT.ways, most), Math.max(2, most - 4)]; ways >= low; ways--) {
      if (type === "ribbon" && ways % 2) continue;
      const k = connector({kind: type, ways}, pads, side, {first, entry: "right", contacts: "board"});
      if (k.reason && !k.mirrored) continue;
      return {kind: type, ways, ...(k.step && {pitch: Math.round(k.step * 1000) / 1000}), ...(k.mirrored && {mirrored: k.mirrored}), ...(about && proposals(type, k, pads, about, stated))};
    }
    return null;
  }
  function proposals(kind, k, pads, about, stated) {
    const seen = seenOf(about), told = stated.find(({statement: s}) => s.kind === kind && canon(s.seen) === canon(seen));
    if (told) { const {entry, contacts, first} = factsOf(told.statement.states), source = "Said before for the same part in this product"; return Object.fromEntries(Object.entries({entry, contacts, first}).filter(([, v]) => v).map(([key, value]) => [key, {value, source}])); }
    if (kind !== "ffc" || !k.d) return {};
    const tabs = pads.filter(p => !k.slots.some(q => q.name === p.terminal)).map(spot), out = {}, words = /(bottom|top)[- ]?(?:side)?[- ]?contact/i.exec(about.text || "");
    if (tabs.length) { const v = dot(minus(times(1 / tabs.length, tabs.reduce((n, p) => n.map((x, i) => x + p[i]), [0, 0, 0])), k.middle), k.d); if (Math.abs(v) > .2) out.entry = {value: v > 0 ? "right" : "left", source: "The mounting pads are on that side"}; }
    if (words) out.contacts = {value: words[1].toLowerCase() === "bottom" ? "board" : "away", source: "The description of the part"};
    return out;
  }

  return Object.freeze({LIMIT, CHECK, MAP, DEPTH, thickOf, assumedAt, inOrder, orphans, readable, seenOf, jointFor, statementFor, flexFingerInfo, install, report, trimmed, joined, fitted, cablesOf, newCable, EDITS, propose});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyCable;
