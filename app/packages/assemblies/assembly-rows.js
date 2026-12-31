"use strict";
// The rows of a product assembly in its project file: which fields they have, what is wrong with one, and what a variant
// makes of it. assembly.js has the contacts, the report and the edits, assembly-tree.js the products inside products.
//
//   assembly.<uuid>   {format:"waffle-assembly-1", type:"source", name, project:{id, path}, pcb: id | null, revision:{id, root, letter} | "working"}
//                     {format, type:"instance", name, source, variant: id | null, pose?:{datum, on:{instance, contact} | null, at, turn}}
//                     {format, type:"mate", name, from:[instance, interface], to:[instance, interface],
//                      pins:[{from: contact, to: contact, via?: harness part}], harness?:{name, parts:[{id, comment, footprint, mpn, manufacturer, quantity}]}}
//                     {format, type:"cable" | "run", …}, a flat cable and one installed cable: assembly-cable.js
//                     {format, type:"part", name, quantity, part:{comment, footprint, mpn, manufacturer}}, what has no board: a mains lead, screws
//                     {format, type:"clearance", name, gap, severity, info?}, minimum board-to-board clearance (1-line row, deterministic ID)
//   interface.<uuid>  {format:"waffle-interface-1", name, pcb, project?, contacts:[{id, name, role, required, ownerId, terminal?, land?}]}
//                     in the child, frozen with each revision; or, with project, in the product for a child released without one
//                     {format, name, on:[instance, interface], contacts:[{id, name, of: contact}]}, a connector of something inside
//                     this product, published for the products that contain it
//
// pcb null: the whole product of that project is installed, with everything in it.
// An instance, a run, a part and a mate with a harness may have installed: false, and choices: {<variant of this project>: the
// fields that are different in it}. settled() is the one reader of that.
// A field that this build does not know makes the row one of a newer Waffle: it may change what is ordered. info is for the rest.
globalThis.WaffleAssemblyRows = (() => {
  const Cable = globalThis.WaffleAssemblyCable;
  const ROW = "waffle-assembly-1", FACE = "waffle-interface-1";
  const LIMIT = Object.freeze({source: 64, instance: 200, mate: 500, cable: Cable.LIMIT.cable, run: Cable.LIMIT.run, part: 200, clearance: 1, interfaces: 64, contacts: 2000, name: 160, path: 1024, quantity: 1e6, coord: 1e6});
  const SEVERITIES = new Set(["fatal", "error", "warning", "hint", "off"]);
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, KEY = /^(assembly|interface)\.(.+)$/;
  const plain = v => !!v && typeof v === "object" && !Array.isArray(v);
  const text = (v, max = LIMIT.name) => typeof v === "string" && !!v.trim() && v.length <= max;
  const optional = (v, max) => v === undefined || v === "" || text(v, max);
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

  // ------------------------------------------------------------------ fields
  // 1: any value, looked at by CHECK. [shape]: a list of these. {"*": shape}: any names. docs/format-2.md has the same list.
  const bought = {comment: 1, footprint: 1, mpn: 1, manufacturer: 1}, own = {format: 1, type: 1, name: 1, info: 1}, revision = {id: 1, root: 1, letter: 1};
  const harness = {name: 1, length: 1, parts: [{id: 1, ...bought, quantity: 1}]}, want = [{"*": {contact: 1, pad: 1, role: 1, net: 1}}], stock = {comment: 1, mpn: 1, manufacturer: 1};
  const poseShape = {datum: 1, on: {instance: 1, contact: 1}, at: 1, turn: 1}, bodyShape = {shape: 1, size: 1};
  const chosen = shape => ({installed: 1, choices: {"*": {installed: 1, ...shape}}});
  const SHAPE = {
    source: {...own, project: {id: 1, name: 1, path: 1}, pcb: 1, revision, supply: 1, bought: stock},
    instance: {...own, source: 1, variant: 1, empty: 1, pose: poseShape, ...chosen({variant: 1, source: 1, empty: 1, pose: poseShape})},
    mate: {...own, from: 1, to: 1, pins: [{from: 1, to: 1, via: 1}], partIsBoard: 1, harness, ...chosen({harness})},
    cable: {...own, kind: 1, ways: 1, pitch: 1, ends: [{id: 1, along: 1, face: 1, stripe: 1, clamp: 1, part: stock}], wires: [{"*": 1}], supply: 1, ribbon: {...stock, thickness: 1, radius: 1}, bought: stock, tolerance: 1, note: 1},
    run: {...own, cable: 1, plugs: [{id: 1, on: 1, turned: 1, behind: 1, contacts: 1}], want, ...chosen({cable: 1, want})},
    part: {...own, quantity: 1, part: bought, on: 1, pose: poseShape, thickness: 1, body: bodyShape, ...chosen({quantity: 1, part: bought, on: 1, pose: poseShape, thickness: 1, body: bodyShape})},
    clearance: {...own, gap: 1, severity: 1},
    interface: {format: 1, name: 1, info: 1, pcb: 1, project: 1, for: 1, contacts: [{id: 1, name: 1, role: 1, required: 1, ownerId: 1, terminal: 1, land: 1}],
      connectors: [{part: 1, kind: 1, states: 1, seen: {footprint: 1, mpn: 1, pads: 1}, source: 1}], picks: {"*": 1}},
    published: {format: 1, name: 1, info: 1, on: 1, contacts: [{id: 1, name: 1, of: 1}]}
  };
  function foreign(value, shape) {
    if (shape === 1) return false;
    if (Array.isArray(shape)) return Array.isArray(value) && value.some(v => foreign(v, shape[0]));
    return plain(value) && Object.keys(value).some(k => shape["*"] ? foreign(value[k], shape["*"]) : !Object.hasOwn(shape, k) || foreign(value[k], shape[k]));
  }
  const shapeOf = (kind, row) => SHAPE[kind === "interface" && row.on !== undefined ? "published" : kind];

  // ------------------------------------------------------------------ checks
  // Each returns what is wrong with a row, or null.
  const bounded = (v, max = LIMIT.coord) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;
  const triple = (v, max = LIMIT.coord) => Array.isArray(v) && v.length === 3 && v.every(n => bounded(n, max));
  const nonZero = v => triple(v) && Math.hypot(v[0], v[1], v[2]) > 1e-6;
  const pos = v => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= LIMIT.quantity;
  const nonNeg = v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= LIMIT.quantity;
  const side = v => Array.isArray(v) && v.length === 2 && v.every(id => UUID.test(id));
  const unique = list => new Set(list.map(v => v?.id)).size === list.length;
  const unknownWord = (v, list) => typeof v === "string" && !!v && !list.includes(v);
  const buys = p => plain(p) && Object.keys(bought).every(k => optional(p[k], LIMIT.path)), many = n => Number.isInteger(n) && n > 0 && n <= LIMIT.quantity;
  const stocks = p => plain(p) && Object.keys(stock).every(k => optional(p[k], LIMIT.path));
  const pose = p => plain(p) && (p.datum === null || text(p.datum)) && (p.on === null || UUID.test(p.on?.instance) && (p.on.contact === null || text(p.on.contact))) && triple(p.at) && triple(p.turn);
  const emptyList = e => Array.isArray(e) && e.length <= LIMIT.interfaces && new Set(e).size === e.length && e.every(v => text(v));
  const contacts = (r, test) => Array.isArray(r.contacts) && r.contacts.length <= LIMIT.contacts && unique(r.contacts) && r.contacts.every(c => text(c?.id) && text(c.name) && test(c));
  const OPENS_KEYS = new Set(["at", "dir", "ref"]), PLAY_KEYS = new Set(["nearer", "farther", "beside", "bend"]);
  function jointCheck(states) {
    if (!Array.isArray(states) || states.length < 3) return "has a damaged joint statement";
    if (states.length > 3) return "newer";
    const [opens, at, play] = states;
    if (opens !== null) {
      if (!plain(opens)) return "has a damaged joint opening";
      if (Object.keys(opens).some(k => !OPENS_KEYS.has(k))) return "newer";
      if (!triple(opens.at) || !nonZero(opens.dir) || opens.ref !== undefined && !nonZero(opens.ref)) return "has a damaged joint opening";
    }
    if (at !== null && !(typeof at === "number" && Number.isFinite(at) && Math.abs(at) <= LIMIT.quantity)) return "has a damaged joint distance";
    if (play !== null) {
      if (!plain(play)) return "has a damaged joint play";
      if (Object.keys(play).some(k => !PLAY_KEYS.has(k))) return "newer";
      if (!["nearer", "farther", "beside"].every(k => play[k] === undefined || nonNeg(play[k])) || play.bend !== undefined && !(nonNeg(play.bend) && play.bend <= 180))
        return "has a damaged joint play";
    }
    return null;
  }
  function bodyCheck(b) {
    if (!plain(b)) return "has a damaged body";
    if (unknownWord(b.shape, ["box", "cylinder"])) return "newer";
    if (b.shape === "box") return Array.isArray(b.size) && b.size.length === 3 && b.size.every(pos) ? null : "has a damaged body";
    if (b.shape === "cylinder") return Array.isArray(b.size) && (b.size.length === 2 || b.size.length === 3) && b.size.every(pos) ? null : "has a damaged body";
    return "has a damaged body";
  }
  const CHECK = {
    source: r => {
      if (unknownWord(r.supply, ["bought", "none"])) return "newer";
      if (!text(r.project?.id) || !optional(r.project.name) || !optional(r.project.path, LIMIT.path) || r.pcb !== null && !text(r.pcb)) return "does not name a project and a board";
      if (r.revision !== "working" && !(text(r.revision?.id) && /^[0-9a-f]{32}$/.test(r.revision.root) && optional(r.revision.letter))) return "does not name a revision";
      if (r.supply !== undefined && !["bought", "none"].includes(r.supply)) return "has an unknown supply";
      return r.bought !== undefined && !stocks(r.bought) ? "has a damaged bought part" : null;
    },
    instance: r => !UUID.test(r.source) ? "does not name its board" : r.variant !== null && !text(r.variant) ? "does not name its variant" :
      r.empty !== undefined && !emptyList(r.empty) ? "has a damaged list of empty connectors" :
      r.pose !== undefined && !pose(r.pose) ? "has a damaged position" : null,
    mate: r => {
      if (unknownWord(r.partIsBoard, ["from", "to"])) return "newer";
      if (!side(r.from) || !side(r.to)) return "does not name two connectors";
      if (r.from[0] === r.to[0]) return "newer";
      if (!Array.isArray(r.pins) || r.pins.length > LIMIT.contacts || !r.pins.every(p => text(p?.from) && text(p.to))) return "has a damaged list of pins";
      if (r.partIsBoard !== undefined && !["from", "to"].includes(r.partIsBoard)) return "has an unknown mounted-board mark";
      if (r.partIsBoard !== undefined && r.harness !== undefined) return "is a harness, so a part on it cannot be the other board";
      const parts = r.harness === undefined ? [] : r.harness?.parts;
      if (!Array.isArray(parts) || r.harness && !text(r.harness.name) || r.harness?.length !== undefined && !pos(r.harness.length) || parts.length > LIMIT.contacts || !unique(parts) || !parts.every(p => text(p?.id) && buys(p) && many(p.quantity))) return "has a damaged harness";
      if (r.harness === undefined && (r.installed !== undefined || r.choices !== undefined)) return "joins two boards that touch, so it cannot be left out by itself";
      return r.pins.every(p => p.via === undefined || parts.some(q => q.id === p.via)) ? null : "names a harness part that is not in its list";
    },
    part: r => {
      if (!many(r.quantity)) return "does not say how many";
      if (!buys(r.part)) return "does not say what is bought";
      if (r.on !== undefined && !UUID.test(r.on)) return "does not name its connection";
      if (r.pose !== undefined && !pose(r.pose)) return "has a damaged position";
      if (r.thickness !== undefined && !pos(r.thickness)) return "has a damaged thickness";
      return r.body !== undefined ? bodyCheck(r.body) : null;
    },
    clearance: r =>
      !(typeof r.gap === "number" && Number.isFinite(r.gap) && r.gap >= 0 && r.gap <= LIMIT.quantity) ? "does not state a clearance distance" :
      !SEVERITIES.has(r.severity) ? "has an unknown severity" : null,
    interface: r => {
      if (r.on !== undefined) return !side(r.on) ? "does not name the connector that it publishes" : contacts(r, c => text(c.of)) ? null : "has a damaged list of contacts";
      if (!text(r.pcb) || r.project !== undefined && !text(r.project)) return "does not name its board";
      if (r.for !== undefined && !(r.project !== undefined && text(r.for))) return "does not name its interface";
      if (!contacts(r, c => optional(c.role) && text(c.ownerId) && (c.terminal === undefined || typeof c.terminal === "string" && c.terminal.length <= LIMIT.name))) return "has a damaged list of contacts";
      if (r.picks !== undefined && !(plain(r.picks) && Object.values(r.picks).every(v => text(v)))) return "has a damaged choice of parts";
      if (r.connectors !== undefined) {
        if (!Array.isArray(r.connectors)) return "has a damaged list of connectors";
        for (const c of r.connectors) {
          if (plain(c) && unknownWord(c.kind, ["ribbon", "ffc", "joint"])) return "newer";
          if (plain(c) && c.kind === "joint") { const bad = jointCheck(c.states); if (bad) return bad; }
        }
      }
      return null;
    },
    ...Cable.CHECK
  };
  // The row as a variant of its project has it (null: the base design): what the variant chose is written over it. A choice counts as it
  // stands, also when it is the same as the base design.
  const settled = ({choices, ...row}, variant) => variant !== null && choices && Object.hasOwn(choices, variant) ? {...row, ...choices[variant]} : row;
  // A row is sound when it is so in the base design and in every variant.
  function wrongWith(kind, row) {
    if (foreign(row, shapeOf(kind, row))) return "newer";
    if (row.installed !== undefined && row.installed !== false || row.choices !== undefined && !(plain(row.choices) && Object.entries(row.choices).every(([v, c]) => text(v, LIMIT.path) && plain(c) && (c.installed === undefined || typeof c.installed === "boolean"))))
      return "has a damaged list of what is installed";
    let wrong = CHECK[kind](row);
    for (const v of Object.keys(row.choices ?? {})) wrong ??= CHECK[kind](settled(row, v));
    return wrong === "newer" || text(row.name) ? wrong : text(row.name, Infinity) ? "has a name of more than " + LIMIT.name + " characters" : "has no name";
  }
  const WORD = {source: "The board", instance: "The installed board", mate: "The connection", cable: "The cable", run: "The installed cable", part: "The loose part", clearance: "The clearance rule", interface: "The interface", assembly: "The assembly row"};
  const called = (kind, row, id) => WORD[kind] + " " + (text(row?.name, Infinity) ? row.name.length > LIMIT.name ? row.name.slice(0, 40) + "…" : row.name : id);

  // One row's type and problem. newer: this build cannot tell what the row says.
  function inspect(prefix, id, row) {
    const face = prefix === "interface", kind = face ? "interface" : row?.type;
    if (!UUID.test(id) || !plain(row)) return {reason: "damaged", text: called(prefix, row, id) + " is damaged."};
    if (row.format !== (face ? FACE : ROW) || !Object.hasOwn(CHECK, kind) || !face && kind === "interface")
      return text(row.format) && (face || text(row.type)) ? {reason: "newer", text: called(prefix, row, id) + " was made by a newer Waffle."} :
        {reason: "damaged", text: called(prefix, row, id) + " is damaged."};
    const wrong = wrongWith(kind, row);
    if (wrong === "newer") return {kind, reason: "newer", text: called(kind, row, id) + " was made by a newer Waffle."};
    return wrong ? {kind, reason: "damaged", text: called(kind, row, id) + " " + wrong + "."} : {kind};
  }
  // A product that assembly-tree.js made in memory has its rows here, and nowhere else.
  const flats = new WeakMap();
  // problems: [{key, id, reason: "damaged" | "newer" | "limit" | "orphan", text}]. A row with one is in no map, but an orphan.
  // readOnly: a newer row is there, so no edit here may assume what the assembly means.
  function read(project) {
    const made = flats.get(project);
    if (made) return made;
    const maps = {source: new Map(), instance: new Map(), mate: new Map(), cable: new Map(), run: new Map(), part: new Map(), clearance: new Map(), interface: new Map()}, problems = [], faces = new Map();
    for (const key of Object.keys(project).filter(k => KEY.test(k)).sort(order)) {
      const [, prefix, id] = KEY.exec(key), row = project[key], {kind, reason, text} = inspect(prefix, id, row);
      if (reason) { problems.push({key, id, reason, text}); continue; }
      const board = kind === "interface" ? JSON.stringify([row.project ?? null, row.pcb ?? null]) : null, count = board ? faces.get(board) || 0 : maps[kind].size;
      const limit = board ? LIMIT.interfaces : LIMIT[kind];
      if (count >= limit) { problems.push({key, id, reason: "limit", text: called(kind, row, id) + " is past the limit of " + limit + " and is not read."}); continue; }
      if (board) faces.set(board, count + 1);
      maps[kind].set(id, {...row, id});
    }
    for (const row of maps.instance.values()) if (!maps.source.has(row.source) && !problems.some(p => p.id === row.source))
      problems.push({key: "assembly." + row.id, id: row.id, reason: "orphan", text: called("instance", row) + " uses a board that is no longer in this product."});
    for (const {row, text} of Cable.orphans(maps.cable, maps.run, id => problems.some(p => p.id === id))) problems.push({key: "assembly." + row.id, id: row.id, reason: "orphan", text});
    return {sources: maps.source, instances: maps.instance, mates: maps.mate, cables: maps.cable, runs: maps.run, parts: maps.part, clearance: maps.clearance, interfaces: maps.interface, problems, readOnly: problems.some(p => p.reason === "newer")};
  }
  function clearanceId(project) {
    const pid = typeof project === "string" ? project : project?.id ?? "";
    const h = globalThis.WaffleSHA256.text("waffle-assembly-clearance\0" + pid);
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-7" + h.slice(13, 16) + "-" + (8 | parseInt(h[16], 16) & 3).toString(16) + h.slice(17, 20) + "-" + h.slice(20, 32);
  }
  function clearance(project) {
    if (!plain(project)) return {gap: 1, severity: "warning", id: null};
    const row = [...read(project).clearance.values()][0];
    return row ? {gap: row.gap, severity: row.severity, id: row.id} : {gap: 1, severity: "warning", id: null};
  }

  // Who uses a row, in the row itself or in what a variant chose: [{row, variant: null | id}]. variants: only the choices of these
  // (an iterable of IDs), as those of a variant that is gone count for nothing. The one place that knows which row names which.
  function users({instances, mates, runs, parts, interfaces}, id, variants) {
    const out = [], live = variants && new Set(variants), say = (row, variant = null) => out.push({row, variant});
    const each = (row, names) => { if (names(row)) say(row); for (const [v, c] of Object.entries(row.choices ?? {})) if ((!live || live.has(v)) && names(c)) say(row, v); };
    for (const row of instances.values()) { each(row, r => r.source === id); if (row.pose?.on?.instance === id) say(row); }
    for (const row of runs.values()) { each(row, r => r.cable === id); if (row.plugs.some(p => p.on.includes(id))) say(row); }
    for (const row of mates.values()) if (row.from.includes(id) || row.to.includes(id)) say(row);
    for (const row of (parts ? parts.values() : [])) each(row, r => r.on === id || r.pose?.on?.instance === id);
    for (const row of interfaces.values()) if (row.on?.includes(id)) say(row);
    return out;
  }
  // The other uses of what a row has in a variant (null: in the base design).
  const elsewhere = (rows, id, own, variant, variants) => users(rows, id, variants).filter(u => u.row.id !== own || u.variant !== variant);
  // The rows with a choice for a variant that is not one of the project's any more.
  function strays(rows, variants) {
    const live = new Set(variants);
    return [rows.instances, rows.mates, rows.runs, rows.parts].flatMap(m => [...m.values()]).filter(r => Object.keys(r.choices ?? {}).some(v => !live.has(v)));
  }
  return Object.freeze({ROW, FACE, LIMIT, UUID, SEVERITIES, plain, text, order, read, settled, users, elsewhere, strays, flats, clearanceId, clearance, jointCheck});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyRows;
