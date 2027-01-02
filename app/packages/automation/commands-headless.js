"use strict";
// Headless editor commands: the DOM-free model transforms behind menu and key actions.
//
//   WaffleCommandsHeadless.run(project, name, args, host) -> result (JSON-safe)
//   WaffleCommandsHeadless.kind(name, args)  -> "read" | "edit"
//   WaffleCommandsHeadless.names()     -> command names
//
// The MCP server (mcp/commands.py, run_command) validates `args` against a strict schema
// per command before calling run(), and loads the app modules each command needs. Edit
// commands change `project` in place: the server passes its private working copy and turns
// the difference into a .waffle-ai proposal (or a write with --allow-write). Nothing here
// touches the DOM, storage or the network, and no argument is ever evaluated as code.
//
// Selection: commands that act on objects take `ids` (item IDs) and/or `designators`
// (part references) in one document, `document_id` (default: see docOf).
// The editor's selection is replaced by these explicit lists; `select` and `find_similar`
// return such lists. `where` gives a Design Query Language expression instead
// (docs/query-language.md): the query package resolves it to ids once, before the command
// runs, and the result reports them as `resolved_ids` so a plan or proposal pins what it
// touched.
globalThis.WaffleCommandsHeadless = (() => {
  const A = () => globalThis.Waffle;
  const fail = m => { throw Error(m); };
  const need = (name, file) => globalThis[name] || fail(name + " is not available in this build (" + file + ").");
  const {read} = need("WaffleLegacyCommandContract", "shell/commands-keymap/legacy-command-contract.js");
  const round = (v, d = 4) => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v;
  const defsOf = p => new Map(p.library.map(d => [d.id, d]));
  const appearance = () => need("WaffleSchAppearance", "packages/schematic-authoring/sch-appearance.js");
  const KIND_NAMES = {pcb: "PCB layout", schematic: "schematic sheet"}, named = k => KIND_NAMES[k] || k;
  // The chosen objects a routing command left alone because they are locked, for its result.
  const lockedKept = (doc, ids) => { const set = new Set(ids), locked = doc.items.filter(i => set.has(i.id) && A().locks.is(i)).map(i => i.id); return locked.length ? {locked} : {}; };
  // Keys agents send for an add_items field, and the field they mean.
  const NEAR_KEYS = {hole: "drill", holeSize: "drill", drillSize: "drill", rotation: "angle"};
  // The IDs of new items the server generated (WaffleUUID's format): an ID the caller chose is design text.
  const newIds = items => items.map(i => i.id).filter(globalThis.WaffleUUID.isV7);
  const layersOf = (doc, defs) => need("WaffleStackup", "packages/pcb-stackup/stackup.js").layerNames(doc, defs);
  // A part's designator where the board draws it now, in the frame part.designator keeps (designator-place.js): the reference
  // WafflePCBAppearance.partText draws while it shows (an imported label, refAt or the default anchor), centred on the ink
  // WafflePCBText measures. A reference the board hides (an imported hidden label) is found too and comes back
  // hidden, so resizing it does not show it. -> {x, y, angle, hidden?} or null when the part has none.
  function drawnDesignator(doc, part, def) {
    const PA = need("WafflePCBAppearance", "packages/pcb-editing/pcb-appearance.js"), T = need("WafflePCBText", "packages/pcb-editing/pcb-text.js");
    for (const hidden of [false, true]) for (const t of PA.partText(doc, {...part, designator: undefined, ...(hidden ? {showRef: true} : {})}, def)) {
      if (t.field !== "ref") continue;
      const b = T.hitBox(t.text, {layer: t.text.layer}), q = A().rotate([(b[0] + b[2]) / 2 - part.x, (b[1] + b[3]) / 2 - part.y], -(part.angle || 0));
      return {x: round(part.mirror ? -q[0] : q[0]), y: round(q[1]), angle: (((t.text.angle || 0) - (part.angle || 0)) % 360 + 360) % 360, ...(hidden ? {hidden} : {})};
    }
    return null;
  }
  // Schematic objects placed at exact mm stay there; ERC's offGrid check names those off the sheet grid.
  const offGridWarning = (doc, items, defs) => doc.kind === "schematic" ? need("WaffleERC", "packages/erc/erc.js").offGridWarning(doc, items, defs) : null;

  // add_items builds schematic objects as the editor and the authoring tools do: WaffleSchObjects.make
  // fills what the caller leaves out (a power port's glyph from its net name, a port's io), and the
  // caller's own fields win. Values the caller did not give and make leaves unset are dropped.
  const schematicObject = (doc, i) => doc.kind === "schematic" && !!globalThis.WaffleSchObjects?.KINDS.has(i.kind);
  const made = (i, fields) => Object.fromEntries(Object.entries({...WaffleSchObjects.make(i.kind, [i.x, i.y], fields), ...fields}).filter(([, v]) => v !== undefined));
  // A part is made as the Place command makes one (Waffle.instantiate: angle, link, pinNets), the caller's fields winning.
  const placed = (p, def, i) => ({...A().instantiate(p, def, [i.x, i.y], 0, i), ...i});
  // The model validator says only that the project is invalid. Name the item it refuses (each new item
  // is checked alone against its document) and, when one field decides it, that field: the first whose
  // default (for a schematic object) or removal makes the item valid. The batch stays all-or-nothing.
  function rejected(error, project, draft, added) {
    const valid = item => {
      try { A().validate(project, {normalize: false, scoped: new Map([[draft, [item]]])}); return true; } catch { return false; }
    };
    const idx = added.findIndex(item => !valid(item));
    if (idx < 0) return error;
    const item = added[idx], fallback = schematicObject(draft, item) ? made(item, {}) : {};
    const field = Object.keys(item).filter(k => k !== "id" && k !== "kind").find(k => {
      const trial = {...item};
      if (Object.hasOwn(fallback, k) && fallback[k] !== item[k]) trial[k] = fallback[k]; else delete trial[k];
      return valid(trial);
    });
    const S = globalThis.WaffleSchObjects, choices = S && {style: Object.keys(S.POWER), io: S.IO, side: S.SIDES}[field];
    return Error("item[" + idx + "] (" + item.kind + ")" + (field ? ": " + field + " " + String(JSON.stringify(item[field])).slice(0, 80) + " is not valid" +
      (choices && schematicObject(draft, item) ? "; it is one of " + choices.join(", ") : "") : " is not valid") + ". Nothing was added.");
  }

  // The document kind item kinds need. Board-only: the query package's PCB_ONLY_KINDS. Sheet-only: the schematic
  // objects (WaffleSchObjects.KINDS), net tags, wires, junctions and image annotations, but not text frames and images,
  // which a board holds too (model.js validate refuses only a frame, a widget, math or an asset image there). arg(i) names the argument of kinds[i].
  // With groups, kinds may also be selection-filter groups (WafflePCBEdit KINDS on a board, SCH_KINDS on a sheet): one only a board
  // or only a sheet has implies that document; one both have implies nothing.
  // -> {kind, by: the first argument that needs it, with its kind} or null.
  function impliedKind(kinds, arg, groups = false) {
    const board = need("WaffleQueryFields", "packages/query/query-fields.js").PCB_ONLY_KINDS, objects = need("WaffleSchObjects", "packages/schematic-authoring/sch-objects.js").KINDS;
    const sheet = k => (objects.has(k) || A().NET_TAG_KINDS.includes(k) || ["wire", "junction", "imageMarkup"].includes(k)) && k !== "textframe" && k !== "image", by = {};
    const PE = groups && need("WafflePCBEdit", "packages/pcb-editing/pcb-edit.js"), has = (table, k) => table.some(([g]) => g === k);
    const group = k => PE && has(PE.KINDS, k) !== has(PE.SCH_KINDS, k) ? (has(PE.KINDS, k) ? "pcb" : "schematic") : null;
    kinds.forEach((k, i) => {
      const on = board.has(k) ? "pcb" : sheet(k) ? "schematic" : group(k);
      if (on) by[on] ??= arg(i) + " " + JSON.stringify(k);
    });
    if (by.pcb && by.schematic) fail(by.pcb + " goes on a PCB layout and " + by.schematic + " on a schematic sheet: send them in separate calls.");
    const kind = by.pcb ? "pcb" : by.schematic ? "schematic" : null;
    return kind && {kind, by: by[kind]};
  }
  // document_id, else the document holding every target given (`id`, `ids`, `designators`). With a kind (the command's
  // or the one its item kinds imply), the first document of that kind holding them, else the first of that kind. Without,
  // targets on several documents or none are refused, and with no target it is the first PCB layout, else the first document (as list_items).
  function docOf(p, a, kind, implied) {
    kind ||= implied?.kind;
    if (a.document_id != null) {
      const d = A().findDocument(p, a.document_id, kind) || (kind && A().findDocument(p, a.document_id)) ||
        A().refuse("document_id: The project has no document " + a.document_id + ".", "list_documents lists the documents with their IDs.", "documents");
      if (kind && d.kind !== kind) A().refuse("document_id " + JSON.stringify(a.document_id) + (a.document_id !== d.name ? " (" + d.name + ")" : "") + " is a " + named(d.kind) + "; " +
        (implied ? implied.by + " goes on a " : "this command takes a ") + named(kind) + ".", "list_documents lists the documents with their IDs.", "documents");
      return d;
    }
    const ids = [typeof a.id === "string" ? a.id : null, ...(a.ids || [])].filter(id => id != null), refs = a.designators || [];
    const holds = d => {
      const byId = ids.length ? new Set(d.items.map(i => i.id)) : null, byRef = refs.length ? new Set(d.items.filter(i => i.kind === "part").map(i => String(i.ref).toUpperCase())) : null;
      return ids.every(id => byId.has(id)) && refs.every(r => byRef.has(String(r).toUpperCase()));
    };
    if (kind || !ids.length && !refs.length)
      return (ids.length || refs.length) && p.documents.find(d => d.kind === kind && holds(d)) || p.documents.find(d => d.kind === (kind || "pcb")) ||
        (!kind && p.documents[0]) || fail("The project has no " + (kind ? named(kind) : "documents") + ".");
    const held = p.documents.filter(holds), what = [["id", a.id], ["ids", a.ids], ["designators", refs]].filter(([, v]) => v?.length)
      .map(([k, v]) => k + " " + [].concat(v).join(", ")).join(" and ");
    if (held.length === 1) return held[0];
    A().refuse((held.length ? "More than one document holds " + what + " (" + held.map(d => d.name).join(", ") + ")" : "No one document holds " + what) +
      ". Give document_id;", "list_documents lists the documents.", "documents");
  }
  // One run() at a time: the project a `where` is evaluated in, and what it resolved to.
  let active = null;
  const UNUSED_COUNT = "expect_count applies to a where query.";
  const picked = a => !!(a.ids || a.designators || a.where != null);
  // A `where` selector: the query package (query.js targets) owns its meaning and its refusals.
  // It selects in a named document: without ids, a default document would differ from command to command.
  function where(doc, a, min = 1, named = a.document_id != null, picked = !!(a.ids || a.designators)) {
    const hit = need("WaffleQuery", "packages/query/query.js").targets(active.project, doc, a.where, {expect: a.expect_count, named, picked});
    if (hit.count < min) fail("The where query selects " + hit.count + " object" + (hit.count === 1 ? "" : "s") + " in " + doc.name + "; this command needs at least " + min + ".");
    active.resolved.push(hit);
    return hit.ids;
  }
  // Refuses an unknown ID: with what it is instead, else with where IDs are listed.
  const unknown = (reason, instead, hint) => instead ? fail(reason + " " + instead) : A().refuse(reason, hint, "objects");
  // The explicit selection: ids and designators, all of which must exist, or one where query.
  // idsArg: the argument the ids came in, which a refusal names.
  function targets(doc, a, {required = true, min = 1, idsArg = "ids"} = {}) {
    if (a.where != null) return where(doc, a, min);
    const out = new Set(), byId = new Set(doc.items.map(i => i.id));
    let byRef = null;
    const partsByRef = () => {
      if (byRef) return byRef;
      byRef = new Map();
      for (const i of doc.items) if (i.kind === "part") {
        const key = String(i.ref).toUpperCase(), list = byRef.get(key);
        if (list) list.push(i); else byRef.set(key, [i]);
      }
      return byRef;
    };
    for (const id of a.ids || []) {
      if (!byId.has(id)) unknown(idsArg + ": Document " + doc.name + " has no object with ID " + id + ".",
        partsByRef().has(String(id).toUpperCase()) && id + " is a designator: pass it in designators.", "list_items lists the objects with their IDs.");
      out.add(id);
    }
    for (const ref of a.designators || []) {
      const hit = partsByRef().get(String(ref).toUpperCase());
      if (!hit?.length) A().refuse("designators: Document " + doc.name + " has no component " + ref + ".", "list_components lists the components with their designators.", "objects");
      for (const i of hit) out.add(i.id);
    }
    if (required && out.size < min) fail(min > 1 ? "Give at least " + min + " objects (ids or designators)." : "Give the objects (ids or designators).");
    return [...out];
  }
  const moved = (doc, {moves, left, why, dropped}, locked, stayed = left, reasons = left.length ? [why] : []) => {
    const leftSet = new Set(left);
    return {document_id: doc.id, moved: moves.length, moves: moves.slice(0, 200).map(m => ({id: m.id, dx: round(m.dx), dy: round(m.dy)})),
      locked_moved: (locked || []).filter(id => !leftSet.has(id)), ...(stayed.length ? {skipped: stayed, kept: reasons} : {}), ...(dropped && {meander_records_dropped: dropped})};
  };
  const unmoved = why => fail("Nothing changed: " + why + ".");
  function guided(fn) {
    return (p, a) => {
      const G = need("WaffleGuides", "packages/pcb-editing/smart-guides.js"), doc = docOf(p, a), defs = defsOf(p);
      const plan = fn(G, doc, defs, a);
      if (plan.locked?.length && !a.include_locked) fail("Locked objects would move: " + plan.locked.slice(0, 10).join(", ") + ". Pass include_locked or unlock them.");
      const done = G.applyPlan(doc, defs, plan);
      if (done.left.length && !done.moves.length) unmoved(done.why);
      const {posts = [], shared} = plan;
      return moved(doc, done, plan.locked, [...new Set([...done.left, ...posts])], [...(done.left.length ? [done.why] : []), ...(posts.length ? ["locked objects stayed where they are"] : []),
        ...(shared ? ["objects between two locked ones share the room there evenly, not at the given gap"] : [])]);
    };
  }
  // Rotate or flip board objects through the shared transform (board-edit.js), which settles the board. ids: the objects
  // that turn, and no others. One of a union with a locked member is refused, as in the editor.
  function transformed(p, doc, ids, op, locked) {
    const B = need("WaffleBoardEdit", "kernel/model/board-edit.js"), set = new Set(ids);
    const {refusal} = locked || !set.size ? {} : A().locks.group(B.mates(doc, doc.items.filter(i => set.has(i.id))), {moves: set});
    if (refusal) unmoved(refusal);
    try { return B.transform(doc, p, ids, op); } catch (e) { fail(e.message); }
  }
  const keptOf = plan => ({...(plan.kept.length && {kept: plan.kept.map(k => ({id: k.id, reason: WaffleBoardEdit.keptReason(k.why)}))}), ...(plan.dropped && {meander_records_dropped: plan.dropped})});
  // rotate (by degrees) and mirror (by "x" or "y") on a schematic sheet.
  function transformSheet(p, a, by) {
    const S = need("WaffleSchPlace", "packages/schematic-authoring/sch-place.js"), doc = docOf(p, a, "schematic"), ids = new Set(targets(doc, a));
    const {items, kept, refused, wired} = S.transformItems(doc, defsOf(p), ids, by, a.pivot, undefined, {split: !!a.split_wire, locked: !!a.include_locked});
    if (refused) unmoved(refused);
    const done = new Set(items.map(i => i.id)), turned = typeof by === "number", skipped = [...ids].filter(id => !done.has(id));
    return {document_id: doc.id, ...(turned ? {rotated: [...done], angle: by} : {mirrored: done.size, axis: by}), ...(turned || skipped.length ? {skipped} : {}),
      ...(kept.size ? {kept: [...kept]} : {}), ...(wired.some(x => x.kind === "wire") ? {split_wire: true} : {})};
  }
  const itemRow = i => {
    const r = {id: i.id, kind: i.kind};
    for (const k of ["ref", "value", "net", "layer", "text", "name"]) if (typeof i[k] === "string" && i[k]) r[k] = i[k];
    if (i.locked === true) r.locked = true;
    return r;
  };
  function page(items, a) {
    const offset = a.offset ?? 0, limit = a.limit ?? 50, end = offset + limit;
    return {items: items.slice(offset, end), total: items.length, next_offset: end < items.length ? end : null};
  }
  const pointsOf = (i, defs, kind) => { try { return A().itemPoints(i, defs.get(i.def), kind); } catch { return []; } };

  // ---------------------------------------------------------------- flex and rigid-flex boards (rigid-flex.js, stackup.js)
  // The ID of the row a flex_setup change names by ID or name.
  function flexRow(rows, key, what, field = "id") {
    const ids = rows.filter(r => r.id === key), hits = ids.length ? ids : rows.filter(r => r.name === key);
    if (hits.length === 1) return hits[0].id;
    fail(field + " " + JSON.stringify(key) + (hits.length ? " names " + hits.length + " " + what + "s: give the ID" : " is no " + what + " of this board") + ". " +
      (rows.length ? "It has " + rows.map(r => r.id + " (" + r.name + ")").join(", ") + "." : "It has none.") + " stackup_get lists them.");
  }
  // The board's stacks, regions, bend lines and stiffeners as flex_setup and stackup_get report them, resolved on the present outline.
  function flexState(p, doc, defs) {
    const RF = globalThis.WaffleRigidFlex, S = globalThis.WaffleStackup, R = RF.regionsResolved(doc, defs), [main, ...subs] = S.substacks(doc, defs);
    const points = list => list.map(q => q.map(v => round(v, 6)));
    const ratios = RF.bendRatios(doc, p);
    return {main: {name: main.name, flex: main.flex}, substacks: subs.map(s => ({id: s.id, name: s.name, flex: s.flex})),
      regions: R.regions.map(r => ({id: r.id, name: r.name, substack: r.stack, flex: r.flex, ...(r.fixed && {fixed: true}), copper: r.copper, thickness: round(r.thickness), area: round(r.area),
        ...(r.implicit ? {whole_board: true} : {points: points(r.points)})})),
      bends: R.bends.map(b => ({id: b.id, name: b.name, line: points([b.a, b.b]), radius: b.radius,
        minimum_radius: b.flex ? round(RF.minBendRadius(b.thickness, b.copperCount, b.dynamic, ratios).radius) : null, angle: b.angle,
        width: round(b.width), ...(b.autoWidth && {auto_width: true}), order: b.order, dynamic: b.dynamic, region: b.region})),
      stiffeners: R.stiffeners.map(s => ({...(s.region == null ? {id: s.id, name: s.name, points: points(s.points)} : {region: s.region}), side: s.side, material: s.material, thickness: round(s.thickness)})),
      ...(R.skipped && {unusable: R.skipped + " saved without a usable shape"})};
  }
  // Region polygons are stored only when they tile the outline: WaffleRigidFlex cuts a list that does not again from the
  // outline where it can, so what it resolves must be what was given.
  function setFlexRegions({RF, S, doc, defs}, given) {
    if (!RF.regions(doc).length) fail("The board has no outline. Set it with set_board_outline first.");
    given = given.map(r => ({...r, ...(r.id != null && {id: r.id.trim() || fail("A region id is blank. Leave it out to have one made.")}), ...(r.name && {name: r.name.trim()})}));
    const old = new Map(RF.regions(doc).map(r => [r.id, r])), ids = new Set(given.map(r => r.id).filter(id => id != null));
    if (ids.size < given.filter(r => r.id != null).length) fail("regions repeats an id. Give each region its own.");
    RF.setRegions(doc, given.map(r => ({...old.get(r.id), id: r.id ?? globalThis.Waffle.id(), ...(r.name && {name: r.name}), ...(r.substack != null && {stack: flexRow(S.substacks(doc, defs), r.substack, "substack", "substack")}), points: r.points})), defs);
    const R = RF.regionsResolved(doc, defs), {area, box} = RF.geometry, C = R.coverage, sum = given.reduce((s, r) => s + Math.abs(area(r.points)), 0);
    const kept = given.length === R.regions.length && given.every((r, i) => Math.abs(area(r.points)) > 1e-6 && Math.abs(Math.abs(area(r.points)) - R.regions[i].area) < 1e-3 && box(r.points).every((v, k) => Math.abs(v - R.regions[i].box[k]) < 1e-4));
    if (C.ok && kept) return;
    fail("The regions must fill the board outline once, without gaps or overlaps. They cover " + round(sum, 2) + " mm² of its " + round(C.boardArea, 2) + " mm²" +
      (C.overlaps ? ", " + C.overlaps + " pair" + (C.overlaps === 1 ? " overlaps" : "s overlap") : "") + (C.outside || !C.overlaps && sum > C.boardArea - 1e-3 ? ", and some of that lies outside the outline" : "") +
      ". Give polygons that share their edges and follow the outline, or cut the outline with split_region.");
  }
  const ends = ({line, ...c}) => line?.length > 2 ? fail("line has " + line.length + " points; a bend line has two.") : {...c, ...(line && {a: line[0], b: line[1]})};
  const ok = r => r.ok ? r : fail(r.problem);
  // The bend lines and free-shape stiffeners of the board, as flexState lists them.
  const bendsOf = x => x.RF.regionsResolved(x.doc, x.defs).bends, stiffenersOf = x => x.RF.regionsResolved(x.doc, x.defs).stiffeners.filter(s => s.region == null);
  const BEND = ["name", "line", "radius", "angle", "width", "order", "dynamic"], STIFFENER = ["name", "side", "points", "material", "thickness"];
  // The changes of flex_setup: the fields each takes besides action, and what it does (x: {RF, S, doc, defs, project}).
  const FLEX_CHANGES = {
    split_region: [["line", "id"], (x, c) => { const {split, created} = ok(x.RF.splitRegion(x.doc, c.line, {defs: x.defs, region: c.id != null && flexRow(x.RF.regions(x.doc), c.id, "board region")})); return {split, created}; }],
    set_regions: [["regions"], (x, c) => { setFlexRegions(x, c.regions); }],
    edit_region: [["id", "at", "name", "substack", "fixed"], (x, c) => {
      const id = c.id != null ? flexRow(x.RF.regions(x.doc), c.id, "board region") : x.RF.regionAt(x.doc, c.at, x.defs)?.id ?? fail("at [" + c.at.join(", ") + "] is outside every board region.");
      const stack = c.substack != null && flexRow(x.S.substacks(x.doc, x.defs), c.substack, "substack", "substack");
      x.RF.setRegions(x.doc, x.RF.regions(x.doc).map(r => r.id === id ? {...r, name: c.name?.trim() || r.name, stack: stack || r.stack} : r), x.defs);
      if (c.fixed != null) x.RF.fixRegion(x.doc, id, c.fixed, x.defs);
      return {id};
    }],
    merge_regions: [["ids"], (x, c) => ({id: ok(x.RF.mergeRegions(x.doc, c.ids.map(id => flexRow(x.RF.regions(x.doc), id, "board region", "ids")), x.defs)).region})],
    add_bend: [BEND, (x, c) => ({id: x.RF.addBend(x.doc, ends(c), x.defs, x.project).id})],
    edit_bend: [["id", ...BEND], (x, c) => ({id: x.RF.editBend(x.doc, flexRow(bendsOf(x), c.id, "bend line"), ends(c), x.defs).id})],
    delete_bend: [["id"], (x, c) => { const id = flexRow(bendsOf(x), c.id, "bend line"); x.RF.removeBend(x.doc, id); return {id}; }],
    add_stiffener: [STIFFENER, (x, c) => ({id: x.RF.addStiffener(x.doc, c, x.defs).id})],
    edit_stiffener: [["id", ...STIFFENER], (x, c) => ({id: x.RF.editStiffener(x.doc, flexRow(stiffenersOf(x), c.id, "free-shape stiffener"), c, x.defs).id})],
    delete_stiffener: [["id"], (x, c) => { const id = flexRow(stiffenersOf(x), c.id, "free-shape stiffener"); x.RF.removeStiffener(x.doc, id); return {id}; }]
  };

  const revisionCommand = name => ({run(p, a, host) {
    const revisions = need("WaffleRevisions", "packages/history-diff-merge/revisions.js");
    return revisions.headless(name, p, a, name === "variant_bom" ? {page} : host);
  }});

  function componentIndex(p, scopedDoc) {
    const docs = scopedDoc ? [scopedDoc] : p.documents;
    let idMap = null, scopedMap = null, docRefs = null, refDocs = null, itemOrder = null;
    const ensureIds = () => {
      if (idMap) return idMap;
      idMap = new Map();
      for (const d of docs) for (const i of d.items) if (i.kind === "part" && !idMap.has(i.id)) idMap.set(i.id, {doc: d, item: i});
      return idMap;
    };
    const ensureRefs = () => {
      if (docRefs) return;
      docRefs = new Map(); refDocs = new Map(); itemOrder = new Map();
      for (const d of docs) {
        const byRef = new Map();
        docRefs.set(d, byRef);
        for (let n = 0; n < d.items.length; n++) {
          const i = d.items[n];
          if (i.kind !== "part") continue;
          itemOrder.set(i, n);
          const key = String(i.ref).toUpperCase();
          let set = byRef.get(key); if (!set) byRef.set(key, set = new Set()); set.add(i);
          let ds = refDocs.get(key); if (!ds) refDocs.set(key, ds = new Set()); ds.add(d);
        }
      }
    };
    return {
      byId: id => ensureIds().get(id) || null,
      hasRef: id => { ensureRefs(); return refDocs.has(String(id).toUpperCase()); },
      byRef(designator) {
        ensureRefs();
        const want = String(designator).toUpperCase();
        const held = !scopedDoc && refDocs.get(want);
        const doc = scopedDoc || (held?.size === 1 ? held.values().next().value : docOf(p, {designators: [designator]}));
        const set = docRefs.get(doc)?.get(want), matches = set ? [...set] : [];
        if (matches.length > 1) matches.sort((a, b) => itemOrder.get(a) - itemOrder.get(b));
        return {doc, matches};
      },
      byIds(idSet) {
        if (!scopedMap) {
          scopedMap = new Map();
          for (let n = 0; n < scopedDoc.items.length; n++) scopedMap.set(scopedDoc.items[n].id, {item: scopedDoc.items[n], n});
        }
        const hits = [];
        for (const id of idSet) { const hit = scopedMap.get(id); if (hit) hits.push(hit); }
        hits.sort((a, b) => a.n - b.n);
        return hits.map(h => h.item);
      },
      rename(doc, item, nextRef) {
        if (!docRefs) return;
        const oldKey = String(item.ref).toUpperCase(), newKey = nextRef.toUpperCase();
        if (oldKey === newKey) return;
        const byRef = docRefs.get(doc);
        if (!byRef) return;
        const oldSet = byRef.get(oldKey);
        if (oldSet) {
          oldSet.delete(item);
          if (!oldSet.size) {
            byRef.delete(oldKey);
            const ds = refDocs.get(oldKey);
            if (ds) { ds.delete(doc); if (!ds.size) refDocs.delete(oldKey); }
          }
        }
        let nextSet = byRef.get(newKey); if (!nextSet) byRef.set(newKey, nextSet = new Set()); nextSet.add(item);
        let ds = refDocs.get(newKey); if (!ds) refDocs.set(newKey, ds = new Set()); ds.add(doc);
      }
    };
  }
  function applyComponentTextEdits(targetDoc, item, c, idx, defs, PA, D, fieldWarnings) {
    // Explicit PCB designator placement: {x, y, angle?, height?} (centre-anchored, part-local mm) or null to clear.
    if (Object.hasOwn(c, "designator_placement")) {
      if (targetDoc.kind !== "pcb") fail("changes[" + idx + "].designator_placement positions a PCB designator; " + (item.ref || item.id) + " is on schematic sheet " + targetDoc.name + ". Pass a PCB layout's document_id.");
      if (c.designator_placement === null) {
        if (c.designator_height != null) fail("changes[" + idx + "]: cannot combine designator_placement: null with designator_height.");
        delete item.designator;
      } else {
        const dp = c.designator_placement;
        if (!dp || typeof dp !== "object" || Array.isArray(dp)) fail("changes[" + idx + "].designator_placement must be an object or null.");
        if (!["x", "y", "angle", "height"].some(k => Object.hasOwn(dp, k) && dp[k] != null)) fail("changes[" + idx + "].designator_placement must provide at least one of x, y, angle or height.");
        if (c.designator_height != null && dp.height != null) fail("changes[" + idx + "]: specify height in designator_placement or designator_height, not both.");
        const cur = Number.isFinite(item.designator?.x) && Number.isFinite(item.designator?.y) ? item.designator : null;
        const wasHidden = !cur && (PA?.designatorState ? PA.designatorState(targetDoc, item).hidden : item.showRef === false);
        const seeded = !cur && (dp.x == null || dp.y == null || dp.angle == null) ? drawnDesignator(targetDoc, item, defs.get(item.def)) : null;
        const base = cur || seeded;
        const x = dp.x ?? base?.x, y = dp.y ?? base?.y;
        if (!Number.isFinite(x) || !Number.isFinite(y)) fail("changes[" + idx + "].designator_placement requires finite x and y.");
        const rawAngle = dp.angle ?? base?.angle ?? 0;
        if (!Number.isFinite(rawAngle)) fail("changes[" + idx + "].designator_placement.angle must be finite.");
        const angle = ((((Number(rawAngle) % 360) + 360) % 360) + 0);
        const height = dp.height ?? cur?.height ?? D?.defaults?.height ?? .8;
        if (!Number.isFinite(height) || !(height > 0)) fail("changes[" + idx + "].designator_placement.height must be positive.");
        item.designator = {x: Number(x), y: Number(y), angle, height: Number(height)};
        if ((seeded?.hidden || wasHidden) && c.show_ref == null) item.showRef = false;
      }
    }
    // The board designator's text height (its stroke follows the height, WaffleDesignators.metrics) and whether it shows.
    // A part with no placed designator gets one where the board draws its reference now, so it stays drawn at the new height.
    if (c.designator_height != null) {
      if (targetDoc.kind !== "pcb") fail("changes[" + idx + "].designator_height sets a PCB designator's text height; " + (item.ref || item.id) + " is on schematic sheet " + targetDoc.name + ". Pass a PCB layout's document_id.");
      const {hidden, ...placed} = Number.isFinite(item.designator?.x) && Number.isFinite(item.designator?.y) ? item.designator :
        drawnDesignator(targetDoc, item, defs.get(item.def)) || fail("changes[" + idx + "].designator_height: the board draws no designator for " + (item.ref || item.id) + " to resize. Run place_designators first.");
      item.designator = {...placed, height: c.designator_height};
      if (hidden && c.show_ref == null) item.showRef = false;
    }
    if (c.show_ref != null) {
      if (PA?.setLabelVisible) PA.setLabelVisible(targetDoc, item, "ref", !!c.show_ref);
      else if (c.show_ref) delete item.showRef; else item.showRef = false;
    }
    if (c.show_value != null) {
      if (PA?.setLabelVisible) PA.setLabelVisible(targetDoc, item, "value", !!c.show_value);
      else if (c.show_value) delete item.showValue; else item.showValue = false;
    }
    if (Object.hasOwn(c, "refAt")) {
      if (c.refAt === null) delete item.refAt; else item.refAt = [Number(c.refAt[0]), Number(c.refAt[1])];
    }
    if (Object.hasOwn(c, "valueAt")) {
      if (c.valueAt === null) delete item.valueAt; else item.valueAt = [Number(c.valueAt[0]), Number(c.valueAt[1])];
    }
    if (targetDoc.kind === "pcb") {
      const st = PA?.designatorState ? PA.designatorState(targetDoc, item)
        : {hasDesignator: !!item.designator, hasBoardLabels: Array.isArray(item.boardLabels), hidden: item.showRef === false};
      const who = item.ref || item.id;
      const wroteRefAt = Object.hasOwn(c, "refAt") && c.refAt !== null;
      const wrotePlacement = Object.hasOwn(c, "designator_placement") && c.designator_placement !== null;
      if (wroteRefAt) {
        if (st.hasDesignator) fieldWarnings.push(who + ": refAt (left-anchored fallback) is shadowed by the explicit centre-anchored designator and has no visible PCB effect. Use designator_placement to move it, or set designator_placement to null to fall back to refAt.");
        else if (st.hasBoardLabels) fieldWarnings.push(who + ": refAt is shadowed by imported boardLabels and has no visible PCB effect. Use designator_placement to position the PCB designator.");
      }
      if ((wroteRefAt || wrotePlacement) && st.hidden && c.show_ref !== false) {
        fieldWarnings.push(who + ": the PCB designator is hidden (show_ref is false). Pass show_ref: true to make it visible.");
      }
      if (Object.hasOwn(c, "valueAt") && c.valueAt !== null) {
        fieldWarnings.push(who + ": valueAt applies to schematic components only and has no visible PCB effect.");
      }
    }
  }

  const COMMANDS = {
    // ---------------------------------------------------------------- selection (read)
    query: {run: (p, a) => need("WaffleQuery", "packages/query/query.js").headless(p, a)},
    select: {run(p, a) {
      const doc = docOf(p, a, null, a.kinds && impliedKind(a.kinds, i => "kinds[" + i + "]", true)), defs = defsOf(p), kinds = a.kinds ? new Set(a.kinds) : null;
      const box = a.within;
      const PE = kinds && need("WafflePCBEdit", "packages/pcb-editing/pcb-edit.js");
      const layer = a.layer != null && doc.kind === "pcb" ? layersOf(doc, defs).read(a.layer) : a.layer;
      const hits = doc.items.filter(i => {
        if (kinds && !kinds.has(i.kind) && !kinds.has(PE.kindOf(i, doc.kind))) return false;
        if (layer != null && (i.layer || (i.kind === "part" ? "Top" : "")) !== layer) return false;
        if (a.net != null && i.net !== a.net && !Object.values(i.pinNets || {}).includes(a.net)) return false;
        if (a.locked != null && (i.locked === true) !== a.locked) return false;
        if (box) {
          const pts = pointsOf(i, defs, doc.kind);
          if (!pts.length || !pts.every(([x, y]) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])) return false;
        }
        return true;
      });
      return {document_id: doc.id, ids: hits.map(i => i.id).slice(0, 5000), ...page(hits.map(itemRow), a)};
    }},
    find_similar: {run(p, a) {
      const doc = docOf(p, a), defs = defsOf(p);
      const item = doc.items.find(i => i.id === a.id) || fail("Document " + doc.name + " has no object " + a.id + ".");
      if (a.within_ids) targets(doc, {ids: a.within_ids}, {required: false, min: 0, idsArg: "within_ids"}); // each must be on the document
      if (doc.kind === "schematic") {
        // Schematic Find Similar (sch-similar.js): parts, pins (pin = a part's pin number), wires, labels, ports, power ports.
        const S = need("WaffleSchSimilar", "packages/schematic-authoring/sch-similar.js"), o = {pin: a.pin ?? null};
        const props = S.props(p, doc, defs, item, o), keys = new Set(props.map(x => x.key));
        for (const k of Object.keys(a.criteria || {})) if (!keys.has(k)) fail("A " + (o.pin != null ? "pin" : item.kind) + " has no property " + k + " (choose from " + [...keys].join(", ") + ").");
        const hits = S.find(p, doc, defs, item, a.criteria || {}, {pin: o.pin, within: a.within_ids || null});
        const here = hits.filter(h => h.doc === doc.id);
        return {document_id: doc.id, properties: props, ids: [...new Set(here.map(h => h.id))].slice(0, 5000), total: hits.length,
          matches: hits.slice(0, 5000).map(h => ({document_id: h.doc, id: h.id, ...(h.pin != null ? {pin: h.pin} : {})}))};
      }
      if (a.pin != null) fail("pin applies to schematic parts only.");
      const PE = need("WafflePCBEdit", "packages/pcb-editing/pcb-edit.js");
      const props = PE.similarProps(doc, defs, item), keys = new Set(props.map(x => x.key));
      for (const k of Object.keys(a.criteria || {})) if (!keys.has(k)) fail("A " + item.kind + " has no property " + k + " (choose from " + [...keys].join(", ") + ").");
      const ids = PE.findSimilar(doc, defs, item, a.criteria || {}, {within: a.within_ids || null});
      return {document_id: doc.id, properties: props.map(x => ({key: x.key, label: x.label, value: x.value})), ids: ids.slice(0, 5000), total: ids.length};
    }},
    find_replace: {readWhen: a => a?.replacement == null, run(p, a) {
      const F = need("WaffleFindReplace", "packages/editor-tools/find-replace.js");
      if (a.regex && a.query.length > 200) fail("Regular expressions are limited to 200 characters.");
      // document_id and ids are resolved whatever the scope: a wrong one is refused, never ignored.
      const scope = a.scope || "project", doc = scope === "project" && a.document_id == null ? null : docOf(p, a);
      const o = {query: a.query, scope, docId: scope === "project" ? undefined : doc?.id, selection: a.ids, matchCase: !!a.match_case, wholeWord: !!a.whole_word, regex: !!a.regex, fields: a.fields};
      if (o.scope === "selection" && !a.ids?.length) fail("Give ids for scope selection.");
      if (a.ids?.length) targets(doc || docOf(p, a), {ids: a.ids}); // every id must be on the searched document
      const hits = F.search(p, o);
      const out = {hits: hits.length, matches: hits.slice(0, 200).map(h => ({document_id: h.docId, id: h.id, kind: h.kind, field: h.field, key: h.key, text: h.text}))};
      if (a.replacement == null) return out;
      const done = F.replace(p, hits, a.replacement, o);
      return {...out, replaced: done.changed, ...(done.skipped.length ? {skipped: done.skipped.map(s => ({document_id: s.docId, id: s.id, reason: s.locked ? "locked" : s.reason}))} : {})};
    }},

    // ---------------------------------------------------------------- arrange
    align: {run: guided((G, doc, defs, a) => {
      const ids = targets(doc, a, {min: 2});
      return G.align(doc, defs, ids, a.mode, a.primary ? {to: "primary", primary: a.primary} : {});
    })},
    distribute: {run: guided((G, doc, defs, a) => G.distribute(doc, defs, targets(doc, a, {min: a.gap != null ? 2 : 3}), a.axis, {gap: a.gap, locked: a.include_locked}))},
    align_to_grid: {run: guided((G, doc, defs, a) => G.alignToGrid(doc, defs, targets(doc, a), a.grid ?? doc.grid))},
    make_array: {run: guided((G, doc, defs, a) => G.array(doc, defs, targets(doc, a, {min: 2}), a.axis, a.pitch, {ref: a.ref || "origin", align: a.align !== false}))},
    rotate: {run(p, a) {
      if (docOf(p, a).kind === "schematic") return transformSheet(p, a, a.angle ?? 90);
      const doc = docOf(p, a, "pcb"), ids = new Set(targets(doc, a)), step = a.angle ?? 90;
      const free = doc.items.filter(i => ids.has(i.id) && (i.locked !== true || a.include_locked)).map(i => i.id), {plan} = transformed(p, doc, free, {turn: step}, a.include_locked);
      const rotated = plan.steps.map(s => s.id), done = new Set(rotated);
      return {document_id: doc.id, rotated, skipped: [...ids].filter(id => !done.has(id)), ...keptOf(plan), angle: step};
    }},
    mirror: {run(p, a) {
      return transformSheet(p, a, a.axis);
    }},
    flip_side: {run(p, a) {
      const doc = docOf(p, a, "pcb"), ids = targets(doc, a), idSet = new Set(ids);
      const locked = doc.items.filter(i => idSet.has(i.id) && i.locked === true).map(i => i.id);
      if (locked.length && !a.include_locked) fail("Locked objects would flip: " + locked.join(", ") + ".");
      const {items, plan} = transformed(p, doc, ids, {mirror: true}, a.include_locked), flipped = new Set(plan.steps.map(s => s.id));
      return {document_id: doc.id, flipped: items.filter(i => flipped.has(i.id)).map(i => ({id: i.id, ...(i.kind === "part" ? {ref: i.ref, side: i.layer || "Top"} : {kind: i.kind, ...(i.layer && {layer: i.layer})})})), ...keptOf(plan)};
    }},
    set_locked: {run(p, a) {
      const B = need("WaffleBoardEdit", "kernel/model/board-edit.js"), doc = docOf(p, a), plan = B.lockPlan(doc, targets(doc, a), a.locked);
      B.applyLock(doc, plan);
      return {document_id: doc.id, changed: plan.ids, locked: a.locked};
    }},
    union: {run(p, a) {
      const B = need("WaffleBoardEdit", "kernel/model/board-edit.js"), doc = docOf(p, a, "pcb");
      const ids = targets(doc, a), plan = B.unionPlan(doc, ids, a.op, a.primary);
      if (!plan.set.length) fail(plan.message + " ids, designators or where chose " + ids.length + " object" + (ids.length === 1 ? "" : "s") + ".");
      B.applyUnion(doc, plan);
      return {document_id: doc.id, union_id: plan.unionId || null, objects: plan.set.length, message: plan.message};
    }},
    duplicate: {run(p, a) {
      const E = need("WaffleEditSelection", "shell/workbench/edit-selection.js"), doc = docOf(p, a), defs = defsOf(p), ids = new Set(targets(doc, a));
      const count = a.count ?? 1, dx = a.dx ?? doc.grid * 4, dy = a.dy ?? 0, added = [];
      const clip = E.capture(doc, defs, ids, false);
      if (!clip?.items?.length) fail("Nothing to duplicate.");
      for (const item of clip.items) {
        if (item.kind !== "part") continue;
        const def = defs.get(item.def);
        const primary = def?.mirrorOf ? defs.get(def.mirrorOf) || def : def;
        const placeable = !primary || (globalThis.WaffleLibraryStore?.isPlaceable ? WaffleLibraryStore.isPlaceable(primary) : String(primary?.state || "").trim().toLowerCase() !== "obsolete");
        if (!placeable) {
          fail(globalThis.WaffleLibraryStore?.obsoleteMessage ? WaffleLibraryStore.obsoleteMessage(primary) : (primary.name || primary.id) + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.");
        }
      }
      const curDefs = defsOf(p), schPlaced = [];
      for (let n = 1; n <= count; n++) {
        const plan = E.prepare(p, doc, clip, curDefs);
        plan.commit([clip.origin[0] + dx * n, clip.origin[1] + dy * n]);
        if (doc.kind === "schematic") schPlaced.push(...plan.items);
        const shown = plan.items.filter(i => !A()?.isImplicitWire?.(i));
        added.push(...shown.length ? shown : plan.items);
      }
      if (schPlaced.length) globalThis.WaffleWireEdit?.finish?.(doc, defsOf(p), schPlaced, {allowSplit: count === 1});
      return () => ({document_id: doc.id, added: added.length, ids: newIds(added), items: added.slice(0, 500).map(i => i.kind === "part" ? {id: i.id, ref: i.ref} : {id: i.id})});
    }},

    // ---------------------------------------------------------------- objects
    add_items: {run(p, a) {
      const doc = docOf(p, a, null, impliedKind(a.items.map(i => i?.kind), i => "items[" + i + "].kind")), used = new Set(p.documents.flatMap(d => d.items.map(i => i.id))), added = [], layers = [];
      const boardLayers = doc.kind === "pcb" ? layersOf(doc, defsOf(p)) : null;
      const numOk = v => typeof v === "number" && Number.isFinite(v);
      const strOk = v => typeof v === "string" && v.length > 0;
      const ptsOk = (pts, min) => Array.isArray(pts) && pts.length >= min && pts.every(q => Array.isArray(q) && q.length === 2 && numOk(q[0]) && numOk(q[1]));
      const validArc = s => s && typeof s === "object" && s.kind === "arc" && Array.isArray(s.c) && s.c.length === 2 &&
        numOk(s.c[0]) && numOk(s.c[1]) && numOk(s.r) && s.r > 0 && numOk(s.start) && numOk(s.end) && typeof s.ccw === "boolean";
      const commonKeys = new Set(["id", "kind", "layer", "net", "locked", "groupId", "unionId", "sourceId", "sourceOrder", "order",
        "keepout", "keepoutRestrictions", "planeVoid"]);
      const kindKeys = {
        track: new Set(["points", "width", "arc", "teardrop", "sourcePour", "meander", "length"]),
        wire: new Set(["points", "width", "signal", "polarity", "tags", "netClass", "diffPair", "implicitNet", "schPaint"]),
        bus: new Set(["points", "width", "schPaint"]),
        graphic: new Set(["points", "width", "arc", "closed", "fill", "strokeOutline", "regionShape", "teardrop", "teardropTrack", "teardropAnchor",
          "teardropStyle", "sourcePour", "fillRect", "r", "style", "schPaint"]),
        polygon: new Set(["points", "width", "outline", "name", "clearance", "clearanceMode", "pourOverSameNet", "removeDeadCopper", "connectStyle", "viaConnectStyle",
          "reliefConductorWidth", "reliefEntries", "reliefAirGap", "reliefAngle", "minPrimLength", "arcApproximation", "islandAreaThreshold",
          "boardClearance", "pourIndex", "priority", "cutout", "shelved", "fillMode", "hatchPitch", "hatchWidth", "hatchAngle", "neckWidth",
          "connectOverrides", "sourcePourOver", "powerPlane", "regionShape", "closed", "poured", "regions", "islands", "pourSignature"]),
        via: new Set(["x", "y", "diameter", "drill", "fromLayer", "toLayer", "stackMode", "padStack", "backdrill", "tent", "microvia",
          "viaInPad", "ipc4761", "fabTestpoint", "assyTestpoint", "sourceDrillTool", "plugged", "filled", "capped", "maskExpansion", "shape", "ipcSides"]),
        pad: new Set(["x", "y", "angle", "w", "h", "drill", "shape", "number", "plated", "holeOnly", "slotLength", "slotAngle",
          "roundrectRadiusRatio", "poly", "padStack", "stackMode", "tent", "backdrill", "fabTestpoint", "assyTestpoint", "sourceDrillTool", "thermal",
          "relief", "expansion", "paste", "solderMask", "thermalVia", "maskExpansion", "pasteExpansion"]),
        part: new Set(["x", "y", "angle", "def", "ref", "value", "pinNets", "mirror", "unit", "part", "alt", "parameters", "paramShow",
          "channel", "channelGroup", "sourceLink", "link", "refAt", "valueAt", "showRef", "showValue", "designator", "footprintName", "displayMode",
          "partChoices", "componentKind", "model3d", "dnp", "excluded", "excludeFromBOM", "boardLabels", "hiddenBoardLabels", "bodies3d", "schPaint",
          "padFabTestpoints", "padAssyTestpoints"]),
        label: new Set(["x", "y", "angle", "text", "size", "fontWidth", "width", "font", "strokeFont", "family", "bold", "italic",
          "justify", "align", "mirrored", "upright", "lineSpacing", "inverted", "frame", "margin", "barcode", "sourceTextBox", "schPaint"]),
        netlabel: new Set(["x", "y", "angle", "text", "size", "fontWidth", "width", "font", "strokeFont", "justify", "align",
          "signal", "polarity", "tags", "netClass", "diffPair", "autoName", "schPaint"]),
        power: new Set(["x", "y", "angle", "text", "style", "direction", "showName", "signal", "polarity", "tags", "netClass", "diffPair", "schPaint"]),
        port: new Set(["x", "y", "angle", "text", "io", "width", "height", "harnessType", "signal", "polarity", "tags", "netClass", "diffPair", "schPaint"]),
        offsheet: new Set(["x", "y", "angle", "text", "io", "harnessType", "signal", "polarity", "tags", "netClass", "diffPair", "schPaint"]),
        sheetsymbol: new Set(["x", "y", "w", "h", "name", "sheet", "file", "entries", "repeat", "schPaint"]),
        junction: new Set(["x", "y", "auto", "schPaint"]),
        busentry: new Set(["x", "y", "angle", "size", "schPaint"]),
        noerc: new Set(["x", "y", "angle", "checks", "symbol", "color", "schPaint"]),
        textframe: new Set(["x", "y", "w", "h", "angle", "text", "size", "role", "note", "border", "fill", "math", "richText",
          "calculation", "widget", "sticky", "callout", "ink", "schPaint"]),
        image: new Set(["x", "y", "w", "h", "angle", "src", "asset", "name", "extent", "crop", "caption", "alt", "clip", "schPaint"]),
        imageMarkup: new Set(["x", "y", "imageId", "shape", "at", "to", "width", "colour", "points", "richText"]),
      };
      let libById = null;
      for (let idx = 0; idx < a.items.length; idx++) {
        const i = JSON.parse(JSON.stringify(a.items[idx]));
        if (i.id == null) i.id = A().id(); else if (typeof i.id !== "string" || used.has(i.id)) fail("Item id " + i.id + " is not a new string id.");
        used.add(i.id);
        if (i.kind === "polygon" && Object.hasOwn(i, "fill") && !Object.hasOwn(i, "fillMode")) { i.fillMode = i.fill; delete i.fill; }
        if ((i.kind === "track" || i.kind === "graphic") && i.arc != null && typeof i.arc === "object") {
          if (!validArc(i.arc)) fail(i.kind + " item[" + idx + "]: arc must be {kind: 'arc', c: [cx, cy], r > 0, start, end, ccw: boolean}.");
          if (i.points == null) i.points = A().arcProjection(i.arc);
        }
        if (i.kind === "via" && (Object.hasOwn(i, "layers") || Object.hasOwn(i, "span")))
          fail("via item[" + idx + "]: use fromLayer and toLayer (not layers/span), with x, y, diameter, drill, net.");
        if (i.kind === "label" && Object.hasOwn(i, "height"))
          fail("label item[" + idx + "]: use size (text height in mm) and width (stroke width in mm), not height.");
        if (i.kind === "track" && Object.hasOwn(i, "bulge"))
          fail("track item[" + idx + "]: use arc: {kind: 'arc', c: [cx, cy], r, start, end, ccw} instead of bulge.");
        if ((i.kind === "graphic" || i.kind === "polygon") && Object.hasOwn(i, "isKeepout"))
          fail(i.kind + " item[" + idx + "]: use keepout: true (and optional keepoutRestrictions: 0..31), not isKeepout.");
        // Only a layer key the board plots is stored (an unknown one never reaches a Gerber); a display or Altium name maps to its key.
        if (boardLayers) {
          Object.assign(i, WaffleLayers.withLayers(i, name => {
            const key = boardLayers.read(name, "items[" + idx + "].layer");
            if (key !== name) layers.push({item: idx, given: name, layer: key});
            return key;
          }));
          if (i.kind === "part" && i.layer != null && i.layer !== "Top" && i.layer !== "Bottom") fail("items[" + idx + "].layer must be Top or Bottom: a part is on a side of the board.");
        }
        if (["track", "wire", "graphic", "bus"].includes(i.kind) && !ptsOk(i.points, 2))
          fail(i.kind + " item[" + idx + "]: requires points as [[x, y], ...] with at least 2 points" + (i.kind === "track" || i.kind === "graphic" ? " (or arc)" : "") + ".");
        if (i.kind === "polygon" && !ptsOk(i.points, 3))
          fail("polygon item[" + idx + "]: requires points as [[x, y], ...] with at least 3 points.");
        if (i.kind === "polygon" && i.powerPlane && typeof i.powerPlane === "object") {
          // An internal plane sits on a Plane-type inner layer; the pour engine gives it the layer's plane number.
          const PP = need("WafflePolygonPour", "packages/pcb-pours/polygon-pour.js"), scope = {...doc, items: doc.items.concat(added)};
          if (!PP.planeLayer(scope, i.layer, defsOf(p))) fail("polygon item[" + idx + "]: an internal plane (powerPlane) needs an inner layer whose layer stack type is Plane; " + i.layer + " is not one.");
          if (i.powerPlane.sourceLayer == null) {
            const source = PP.planeSource(scope, i.layer) || fail("polygon item[" + idx + "]: all 16 internal plane numbers are used by other layers.");
            i.powerPlane = {...i.powerPlane, sourceLayer: source};
          }
        }
        if (i.kind === "via" && (!numOk(i.x) || !numOk(i.y) || !numOk(i.diameter) || i.diameter <= 0))
          fail("via item[" + idx + "]: requires x, y, and diameter > 0.");
        if (i.kind === "pad" && (!numOk(i.x) || !numOk(i.y) || !numOk(i.w) || i.w <= 0 || !numOk(i.h) || i.h <= 0))
          fail("pad item[" + idx + "]: requires x, y, w > 0, and h > 0.");
        if (i.kind === "image" && !i.asset) {
          if (!numOk(i.x) || !numOk(i.y) || !numOk(i.w) || i.w <= 0 || !numOk(i.h) || i.h <= 0)
            fail("image item[" + idx + "]: requires x, y, w > 0, and h > 0.");
          if (!/^data:image\/[^,]+,.+/.test(typeof i.src === "string" ? i.src : ""))
            fail("image item[" + idx + "]: src must be a data:image/... URL (such as data:image/png;base64,...), not " + String(JSON.stringify(i.src ?? null)).slice(0, 40) + ".");
        }
        if ((i.kind === "label" || i.kind === "netlabel") && (!numOk(i.x) || !numOk(i.y) || !strOk(i.text)))
          fail(i.kind + " item[" + idx + "]: requires x, y, and non-empty text.");
        if (i.kind === "power") {
          if (!numOk(i.x) || !numOk(i.y) || (!strOk(i.text) && !strOk(i.net)))
            fail("power item[" + idx + "]: requires x, y, and text/net.");
          if (!strOk(i.text) && strOk(i.net))
            fail("power item[" + idx + "]: use text (not net) for the power port name, or use add_power_port.");
        }
        if (i.kind === "junction" && Object.hasOwn(i, "auto") && i.auto !== true)
          fail("junction item[" + idx + "]: auto is true (an automatic junction, as a read returns it) or absent (a manual one), not " + JSON.stringify(i.auto) + ".");
        let def = null;
        if (i.kind === "part") {
          if (!numOk(i.x) || !numOk(i.y) || typeof i.ref !== "string" || typeof i.value !== "string")
            fail("part item[" + idx + "]: requires x, y, string ref, and string value.");
          libById ??= defsOf(p);
          def = libById.get(i.def);
          if (!def) fail("Part " + (i.ref || i.id) + " needs a library def_id (list_library).");
          const primary = def.mirrorOf ? libById.get(def.mirrorOf) || def : def;
          const placeable = globalThis.WaffleLibraryStore?.isPlaceable ? WaffleLibraryStore.isPlaceable(primary) : String(primary?.state || "").trim().toLowerCase() !== "obsolete";
          if (!placeable) {
            fail(globalThis.WaffleLibraryStore?.obsoleteMessage ? WaffleLibraryStore.obsoleteMessage(primary) : (primary.name || primary.id) + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.");
          }
        }
        const allowed = Object.hasOwn(kindKeys, i.kind) ? kindKeys[i.kind] : null;
        if (allowed) {
          const unknown = Object.keys(i).filter(k => !commonKeys.has(k) && !allowed.has(k));
          if (unknown.length) fail("items[" + idx + "]." + unknown[0] + ": unknown " + (unknown.length === 1 ? "key" : "keys") + ": " + unknown.join(", ") +
            unknown.filter(k => allowed.has(NEAR_KEYS[k])).map(k => " (" + k + ": did you mean " + NEAR_KEYS[k] + "?)").join("") +
            ". A " + i.kind + " takes " + [...allowed].join(", ") + "; every item also takes " + [...commonKeys].join(", ") + ".");
        }
        added.push(def ? placed(p, def, i) : schematicObject(doc, i) ? made(i, i) : i);
      }
      const draft = {...doc, items: doc.items.concat(added)}, next = {...p, documents: p.documents.map(d => d === doc ? draft : d)};
      try {
        A().validate(next, {normalize: false});
      } catch (error) {
        throw rejected(error, next, draft, added);
      }
      for (const item of added) doc.items.push(item);
      // Added junctions follow the rule for a moved or pasted one (WaffleWireEdit.finish): an automatic dot
      // where no T needs it is removed, or made manual (a new id) where it joins wires that are otherwise apart.
      const dots = doc.kind === "schematic" ? added.filter(i => i.kind === "junction") : [], addedSet = dots.length ? new Set(added) : null;
      const manual = dots.length ? (globalThis.WaffleWireEdit?.finish?.(doc, defsOf(p), dots) || []).filter(i => !addedSet.has(i)) : [];
      const live = new Set(doc.items);
      const kept = [...added, ...manual].filter(item => live.has(item)), warning = offGridWarning(doc, kept, defsOf(p));
      return {document_id: doc.id, added: kept.map(item => item.id), ids: newIds(kept), ...(layers.length ? {layers} : {}), ...(warning ? {warnings: [warning]} : {})};
    }},
    sheet_cross_refs: {run(p, a) {
      // Tools › Update sheet cross references: the generated [sheet zone] text beside ports and off-sheet connectors.
      const CT = need("WaffleChannelTabs", "packages/schematic-authoring/channel-tabs.js");
      if (a.action === "clear") return {cleared: CT.clearCrossReferences(p)};
      need("WaffleSheetConnections", "packages/schematic-authoring/sheet-connections.js");
      const r = CT.updateCrossReferences(p, defsOf(p));
      return {updated: r.updated, sheets: r.sheets};
    }},
    sync_sheet_entries: {run(p, a) {
      const S = need("WaffleSchObjects", "packages/schematic-authoring/sch-objects.js"), doc = docOf(p, a, "schematic");
      const s = doc.items.find(i => i.id === a.id && i.kind === "sheetsymbol") || fail("Choose a sheet symbol ID.");
      const child = A().childSheet(p, doc, s) || fail("The child sheet of " + (s.name || s.id) + " is missing.");
      if (typeof S.syncEntries !== "function") fail("Sheet entry sync is not available in this build.");
      return {document_id: doc.id, ...S.syncEntries(s, child, doc, defsOf(p))};
    }},
    set_values: {run(p, a) {
      if (!Array.isArray(a.changes) || !a.changes.length) fail("Give at least one component change.");
      const scopedDoc = a.document_id != null ? docOf(p, a) : null;
      const defs = defsOf(p), PA = globalThis.WafflePCBAppearance, D = globalThis.WaffleDesignators;
      const updated = [], poses = new Map(), renamed = new Map(), fieldWarnings = [];
      const index = componentIndex(p, scopedDoc);
      const set = (doc, ids, key, value, o) => {
        const {skipped: [no, ...more], inserted} = WafflePCBEdit.applyField(doc, p, ids, key, value, defs, {includeLocked: true, ...o});
        if (no) fail((more.length ? "" : "Component " + (doc.items.find(i => i.id === no.id).ref || no.id) + ": ") + no.reason);
        return inserted;
      };
      const editKeys = ["ref", "value", "x", "y", "angle", "mirror", "layer", "link", "dnp", "parameters", "refAt", "valueAt",
        "designator_placement", "designator_height", "show_ref", "show_value"];
      // Every where is resolved against the design as it was read, before the first change applies (without document_id, the query refuses).
      const selected = a.changes.map(c => {
        if (c?.where == null) return c?.expect_count != null ? fail(UNUSED_COUNT) : null;
        return new Set(where(scopedDoc, c, 1, !!scopedDoc, c.component_id != null || c.designator != null));
      });
      for (let idx = 0; idx < a.changes.length; idx++) {
        const c = a.changes[idx];
        if (!c || typeof c !== "object") fail("changes[" + idx + "] must be an object.");
        if (!editKeys.some(k => Object.hasOwn(c, k))) fail("changes[" + idx + "] has no fields to update.");
        let targetDoc = null, matches = [];
        if (c.component_id != null) {
          const hit = index.byId(c.component_id);
          if (hit) { targetDoc = hit.doc; matches = [hit.item]; }
          else {
            unknown((scopedDoc ? "Document " + scopedDoc.name : "Project") + " has no component with ID " + c.component_id + ".",
              index.hasRef(c.component_id) && c.component_id + " is a designator: pass it as designator (with document_id).", "list_components lists the components with their IDs.");
          }
        } else if (c.designator != null) {
          const resolved = index.byRef(c.designator);
          targetDoc = resolved.doc; matches = resolved.matches;
          if (!matches.length) fail("Document " + targetDoc.name + " has no component " + c.designator + ".");
        } else if (c.where != null) {
          targetDoc = scopedDoc;
          matches = index.byIds(selected[idx]);
          if (matches.some(i => i.kind !== "part")) fail("changes[" + idx + "]: the where query must select components, for example part where value = \"10k\".");
          const single = ["ref", "x", "y"].filter(k => c[k] != null);
          if (matches.length > 1 && single.length) fail("changes[" + idx + "]: " + single.join(", ") + " cannot be set on the " + matches.length + " components the where query selects.");
        } else {
          fail("changes[" + idx + "] requires component_id, designator or where" + (c.ref != null ? ": ref renames the component and designator selects it, so " +
            JSON.stringify({ref: c.ref}) + " alone names no component (to select it, pass designator " + JSON.stringify(c.ref) + ")." : "."));
        }
        for (const item of matches) {
          if (A().locks.is(item) && !a.include_locked && editKeys.some(k => Object.hasOwn(c, k) && A().locks.holds(k)))
            A().refuse("Component " + (item.ref || item.id) + " is locked.", "Pass include_locked or unlock it.", "lock");
          if (c.layer != null) {
            if (targetDoc.kind !== "pcb") fail("layer applies to PCB components only.");
            if (c.layer !== "Top" && c.layer !== "Bottom") fail("layer must be Top or Bottom.");
            if ((item.layer || "Top") !== c.layer) {
              need("WaffleBoardEdit", "kernel/model/board-edit.js").flip(targetDoc, p, [item.id]);
            }
          }
          const pos = {};
          if (c.x != null) pos.x = c.x;
          if (c.y != null) pos.y = c.y;
          if (c.angle != null) pos.angle = ((((c.angle % 360) + 360) % 360) + 0);
          if (c.mirror != null) pos.mirror = !!c.mirror;
          if (Object.keys(pos).length) {
            if (targetDoc.kind !== "schematic") set(targetDoc, [item.id], "pose", pos);
            else {
              if (!poses.has(targetDoc)) poses.set(targetDoc, new Map());
              poses.get(targetDoc).set(item.id, {...poses.get(targetDoc).get(item.id), ...pos});
            }
          }
          if (c.ref != null) {
            const r = String(c.ref).trim();
            if (!r || /\s/.test(r)) fail("Invalid designator.");
            if (!renamed.has(item)) renamed.set(item, {doc: targetDoc, was: item.ref});
            index.rename(targetDoc, item, r);
            item.ref = r; // a later change finds the part by its new name
          }
          if (c.value != null) set(targetDoc, [item.id], "value", String(c.value));
          if (c.link != null) {
            const lk = String(c.link).trim();
            if (lk) item.link = lk; else delete item.link;
          }
          if (Object.hasOwn(c, "parameters")) {
            if (c.parameters === null) delete item.parameters;
            else {
              const next = {...(item.parameters || {})};
              for (const [k, v] of Object.entries(c.parameters)) {
                if (v == null) delete next[k]; else next[k] = String(v);
              }
              if (Object.keys(next).length) item.parameters = next; else delete item.parameters;
            }
          }
          if (c.dnp != null) {
            if (c.dnp) item.dnp = true;
            else if (A().partParameters.isDnp({...item, dnp: undefined}, defs.get(item.def))) item.dnp = false;
            else delete item.dnp;
          }
          applyComponentTextEdits(targetDoc, item, c, idx, defs, PA, D, fieldWarnings);
          updated.push({id: item.id, document_id: targetDoc.id, ref: item.ref, value: item.value});
        }
      }
      const touchedDocs = new Set(updated.map(u => u.document_id));
      // The new designators are judged together, so a batch can trade names.
      const renamedByDoc = new Map();
      for (const entry of renamed) {
        const d = entry[1].doc, list = renamedByDoc.get(d);
        if (list) list.push(entry); else renamedByDoc.set(d, [entry]);
      }
      for (const [d, own] of renamedByDoc) {
        const values = new Map(own.map(([i]) => [i.id, i.ref]));
        for (const [i, r] of own) i.ref = r.was;
        set(d, values.keys(), "ref", undefined, {values});
      }
      let split = false; // a.split_wire: a lone part moved across a wire cuts it, as place_part
      // The parts of a sheet take their places together: their nets are judged on where all of them end up.
      for (const [sd, values] of poses)
        split = !!set(sd, values.keys(), "pose", undefined, {values, split: !!a.split_wire && values.size === 1}) || split;
      A().validate(p, {normalize: false});
      const warnings = [...fieldWarnings, ...[...poses].map(([sd, values]) => offGridWarning(sd, sd.items.filter(i => values.has(i.id)), defs)).filter(Boolean)];
      return {document_id: scopedDoc ? scopedDoc.id : touchedDocs.size === 1 ? updated[0].document_id : null, updated, count: updated.length, ...(split ? {split_wire: true} : {}),
        ...(warnings.length ? {warnings} : {})};
    }},

    // ---------------------------------------------------------------- document settings
    set_grid: {run(p, a) {
      const doc = docOf(p, a), before = doc.grid;
      doc.grid = a.grid;
      return {document_id: doc.id, before, grid: doc.grid};
    }},
    set_units: {run(p, a) {
      const before = p.units === "mil" ? "mil" : "mm";
      if (a.units === "mil") p.units = "mil"; else delete p.units;
      return {before, units: a.units};
    }},
    set_hop_overs: {run(p, a) {
      const doc = docOf(p, a, "schematic");
      if (a.on) doc.hopOvers = true; else delete doc.hopOvers;
      return {document_id: doc.id, hop_overs: !!a.on};
    }},
    // The swatches of the Nets panel. A sheet's colours are the project's, a board has its own. Without colours it reads them.
    net_colours: {readWhen: a => a?.colours == null, run(p, a) {
      const doc = docOf(p, a), defs = defsOf(p), N = need("WaffleNetsPanel", "packages/connectivity/nets-panel.js");
      const held = N.owner(doc, p) || fail("Nets have colours on a schematic sheet or a PCB layout.");
      const wrong = Object.entries(a.colours || {}).filter(([, c]) => c != null && !/^#[0-9a-f]{6}$/i.test(c)).map(([net]) => net);
      if (wrong.length) fail("A net colour is #rrggbb, or null for none: " + wrong.join(", ") + ".");
      if (a.colours) N.recolour(held, a.colours);
      const rows = held === p ? WaffleHierarchy.compile(p, {defs}).nets : N.summary(doc, defs), nets = new Set(rows.map(r => r.name));
      const unknown = Object.keys(held.netColors || {}).filter(net => !nets.has(net));
      return {document_id: doc.id, colours: {...held.netColors}, ...(unknown.length ? {warnings: ["No net has this name: " + unknown.join(", ") + "."]} : {})};
    }},
    // Properties › Document settings › Sheet size and Orientation, through the inspector's writer. Without
    // size and orientation it reads the setup.
    sheet_setup: {readWhen: a => a?.size == null && a?.orientation == null, run(p, a) {
      const doc = docOf(p, a, "schematic"), before = appearance().sheetSetup(doc);
      if (a.size == null && a.orientation == null) return {document_id: doc.id, ...before};
      return {document_id: doc.id, before, ...appearance().setSheetSetup(doc, a)};
    }},
    add_document: {run(p, a) {
      const name = a.name.trim() || fail("Give the document a name.");
      const key = name.toLowerCase();
      if (p.documents.some(d => String(d.name || "").toLowerCase() === key)) fail("A document is already named " + name + ".");
      const setup = a.size != null || a.orientation != null;
      if (setup && a.kind !== "schematic") fail((a.size != null ? "size" : "orientation") + " sets up a schematic sheet; kind is \"" + a.kind + "\", so leave it out or use kind \"schematic\".");
      const d = a.kind === "schematic" ? A().projectSheet(p, name) : A().sheet(a.kind, name);
      const sheet = setup ? appearance().setSheetSetup(d, a) : null;
      p.documents.push(d);
      return {document_id: d.id, kind: d.kind, name: d.name, ...(sheet ? {sheet} : {})};
    }},
    rename_document: {run(p, a) {
      const doc = docOf(p, a), name = a.name.trim() || fail("Give the document a name.");
      const key = name.toLowerCase();
      if (p.documents.some(d => d !== doc && String(d.name || "").toLowerCase() === key))
        fail("A document is already named " + name + ".");
      const before = doc.name; doc.name = name;
      return {document_id: doc.id, before, name};
    }},
    delete_document: {run(p, a) {
      const doc = docOf(p, a);
      if (p.documents.length <= 1) fail("Cannot delete the last remaining document in the project.");
      for (const other of p.documents) {
        if (other === doc) continue;
        if (other.kind === "schematic" && other.items.some(i => i.kind === "sheetsymbol" && A().childSheet(p, other, i)?.id === doc.id))
          fail("Cannot delete " + doc.name + ": referenced by a sheet symbol on " + other.name + ".");
        if (doc.kind !== "pcb") continue;
        if ((other.kind === "panel" && need("WafflePanel", "packages/panelize/panel.js").sourceBoards(p, other, {allowIncomplete:true}).includes(doc)) ||
            (other.kind === "drawing" && need("WaffleDrawing", "packages/drawings/drawing.js").referencesBoard(p, other, doc)))
          fail("Cannot delete " + doc.name + ": referenced by " + other.kind + " " + other.name + ".");
      }
      p.documents = p.documents.filter(d => d !== doc);
      if (doc.kind === "pcb" && p.rules) need("WaffleProjectRules", "kernel/records/project-rules.js").dropBoards(p, [doc.id]);
      return {document_id: doc.id, kind: doc.kind, name: doc.name, remaining: p.documents.length};
    }},
    rename_project: {run(p, a) {
      const name = String(a.name ?? "").trim() || fail("Give the project a name.");
      const before = p.name; p.name = name;
      return {before, name};
    }},
    list_variants: {run(p) {
      const V = A().variants;
      return {active: V.current(p)?.name || null, variants: V.list(p).map(v => ({id: v.id, name: v.name, description: v.description || ""}))};
    }},
    set_variant: {run(p, a) {
      const V = need("WaffleVariants", "packages/editor-tools/variants.js"), before = V.current(p)?.name || null;
      if (a.variant != null && a.variant !== "" && !V.find(p, a.variant)) fail("The project has no variant " + a.variant + ".");
      const v = V.setActive(p, a.variant);
      return {before, active: v?.name || null};
    }},
    // Board revisions and variant edits (revisions.js; mcp/commands.py loads it with every command).
    list_revisions: revisionCommand("list_revisions"),
    variant_bom: revisionCommand("variant_bom"),
    compare_revisions: revisionCommand("compare_revisions"),
    new_revision: revisionCommand("new_revision"),
    switch_revision: revisionCommand("switch_revision"),
    delete_revision: revisionCommand("delete_revision"),
    release_revision: revisionCommand("release_revision"),
    set_revision_status: revisionCommand("set_revision_status"),
    variant_edit: revisionCommand("variant_edit"),
    // One interface of a board, for the products that use it (packages/assemblies/assembly.js). One of that name is changed.
    publish_interface: {run(p, a) {
      const S = need("WaffleAssembly", "packages/assemblies/assembly.js"), doc = docOf(p, a, "pcb"), own = [...S.read(p).interfaces.values()].filter(f => f.pcb === doc.id && f.project === undefined);
      const old = a.interface == null ? own.find(f => f.name === a.name) : own.find(f => f.id === a.interface) || own.find(f => f.name === a.interface) ||
        fail("interface: " + doc.name + " has no interface " + JSON.stringify(a.interface) + (own.length ? ". It has " + own.map(f => f.name).join(", ") : "") + ".");
      S.edit(p, {op: "publish", id: old?.id, name: a.name, pcb: doc.id, contacts: S.named(p, doc.id, a.contacts, old?.contacts)});
      const saved = [...S.read(p).interfaces.values()].find(f => f.name === a.name && f.pcb === doc.id && f.project === undefined);
      if (a.connector) {
        const ref = a.connector.object, key = ref.trim().toUpperCase(), parts = doc.items.filter(i => i.kind === "part");
        const hits = parts.filter(i => i.id === ref);
        const match = hits.length ? hits : parts.filter(i => (i.ref || "").trim().toUpperCase() === key);
        if (!match.length) fail("connector.object: There is no component " + JSON.stringify(ref) + " on this board.");
        if (match.length > 1) fail("connector.object: Several components are called " + JSON.stringify(ref) + ". Give the ID of one.");
        const {contact_side: contacts, kind, entry, first, opens, at, play, source} = a.connector;
        S.edit(p, {op: "set_connector", pcb: doc.id, interface: saved?.id, part: match[0].id, ...Object.fromEntries(Object.entries({kind, entry, contacts, first, opens, at, play, source}).filter(([, v]) => v !== undefined))});
      }
      const {id, name, contacts, connectors} = [...S.read(p).interfaces.values()].find(f => f.id === saved?.id);
      return {document_id: doc.id, interface: id, name, contacts, ...(connectors?.length && {connectors})};
    }},
    related_components: {run(p, a) { return need("WaffleRelated", "packages/library/related-parts.js").headless(p, a, docOf); }},
    board_rule_sets: {run(p, a) {
      const G = need("WaffleRuleGroups", "packages/drc/rule-groups.js"), doc = docOf(p, a, "pcb");
      if (a.op === "import" && typeof a.text !== "string") fail("Give the rule set file contents as text.");
      return G.headless(p, doc, a);
    }},
    activate_rule_set: {run(p, a) {
      const RS = need("WaffleRuleSets", "packages/drc/rule-sets.js"), doc = docOf(p, a, "pcb");
      const set = RS.activate(p, doc, a.name);
      return {document_id: doc.id, active: set.name, approximate: !!set.approximate, rules: globalThis.WaffleRules?.stored?.(doc, p)?.list?.length ?? null};
    }},

    // ---------------------------------------------------------------- PCB tools
    teardrops: {run(p, a) {
      const T = need("WaffleTeardrops", "packages/pcb-editing/teardrops.js"), doc = docOf(p, a, "pcb"), defs = defsOf(p);
      const sel = picked(a) ? targets(doc, a) : null;
      const o = {scope: sel ? "selection" : "all", selection: sel || [], project: p};
      for (const k of ["style", "length", "width", "pads", "vias", "tjunctions", "clearance"]) if (a[k] !== undefined) o[k] = a[k];
      const plan = a.action === "remove" ? T.removePlan(doc, o) : T.plan(doc, defs, o);
      const r = T.apply(doc, plan);
      return {document_id: doc.id, action: a.action, added: r.added, removed: r.removed, skipped: (plan.skipped || []).length,
        skipped_reasons: (plan.skipped || []).slice(0, 50).map(s => ({at: s.at ? s.at.map(v => round(v)) : null, reason: s.reason || null}))};
    }},
    stitch_vias: {readWhen: a => a?.action === "status", run(p, a) {
      const F = need("WaffleViaFence", "packages/pcb-editing/via-fence.js"), doc = docOf(p, a, "pcb"), defs = defsOf(p), opts = {project: p};
      if (a.action === "status") return {document_id: doc.id, fences: F.status(doc, defs, opts)};
      let plan;
      if (a.action === "remove") plan = F.removePlan(doc, a.fence_ids);
      else if (a.action === "regenerate") plan = F.regenerate(doc, defs, a.fence_ids, {...opts, staleOnly: !!a.stale_only});
      else {
        if (!a.kind) fail("Give the fence kind: path, edge, area or return.");
        if (a.kind !== "path" && (a.ids || a.designators)) fail("ids and designators choose the tracks of a path; " + a.kind + " stitching takes neither.");
        const source = {...(a.source || {})};
        if (a.kind === "path" && !source.trackIds && !source.net && !source.netClass && !source.pair && picked(a)) source.trackIds = targets(doc, a);
        plan = F.plan(doc, defs, {kind: a.kind, name: a.name, source, params: {...(a.params || {}), ...(a.net ? {net: a.net} : {})}}, opts);
      }
      F.applyPlan(doc, plan, {defs, project: p, repour: a.repour !== false});
      return {document_id: doc.id, action: a.action, added: (plan.add || []).length, removed: (plan.remove || []).length,
        fences: (plan.fences?.set || []).map(f => ({id: f.id, kind: f.kind, name: f.name, net: f.net, count: f.count})), removed_fences: plan.fences?.remove || [], ...(plan.pours && {pours: WafflePolygonPour.pourReport(plan.pours)}),
        stats: plan.stats ? {placed: plan.stats.placed, skipped: plan.stats.skipped, candidates: plan.stats.candidates, coverage: plan.stats.coverage, pitch: round(plan.stats.pitch)} : null};
    }},
    place_designators: {run(p, a) {
      const D = need("WaffleDesignators", "packages/pcb-placement/designator-place.js"), doc = docOf(p, a, "pcb");
      const parts = picked(a) ? new Set(doc.items.filter(i => i.kind === "part").map(i => i.id)) : null;
      const ids = parts ? targets(doc, a).filter(id => parts.has(id)) : undefined;
      const r = D.plan(doc, defsOf(p), {ids, project: p});
      if (r.moves.length) D.apply(doc, r);
      return {document_id: doc.id, placed: r.moves.length, ...(r.locked ? {locked: r.locked} : {}), shrunk: r.shrunk.length, unplaced: r.unplaced};
    }},
    length_tune: {run(p, a) {
      const L = need("WaffleLength", "packages/pcb-routing/length-tuning.js"), doc = docOf(p, a, "pcb"), defs = defsOf(p);
      const o = {project: p};
      if (a.groups) o.keys = a.groups;
      if (a.phase) o.phase = {tolerance: a.tolerance ?? .025, distance: a.distance ?? 5};
      if (a.rounding != null) o.rounding = a.rounding;
      const r = L.autoTune(doc, defs, o);
      if (r.plan?.modify?.length || r.plan?.add?.length) L.applyPlan(doc, r.plan);
      return {document_id: doc.id, modified: r.plan?.modify?.length || 0, fixed: (r.fixed || []).length, failed: (r.failed || []).slice(0, 50), ...(r.locked?.length ? {locked: r.locked} : {}),
        phase: (r.phase || []).map(x => ({pair: x.pair ?? x.name ?? null, bumps: x.bumps, ok: !!x.ok}))};
    }},
    diffpair_gloss: {run(p, a) {
      const D = need("WaffleDiffPair", "packages/pcb-routing/diffpair.js"), R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, a, "pcb");
      const plan = D.gloss(doc, defsOf(p), {ids: targets(doc, a), transition: a.transition || "mitered", project: p});
      if (plan.modify.length || plan.add.length) { R.apply(doc, plan); R.invalidate(doc); }
      return {document_id: doc.id, modified: plan.modify.length, added: plan.add.length};
    }},
    diffpair_retrace: {run(p, a) {
      const D = need("WaffleDiffPair", "packages/pcb-routing/diffpair.js"), R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, a, "pcb");
      if (a.gap_mode === "custom" && !(a.gap > 0)) fail("Give a gap for gap_mode custom.");
      const o = {ids: targets(doc, a, {required: !a.pair}), gapMode: a.gap_mode || "preferred", gap: a.gap, transition: a.transition || "mitered", project: p};
      // The objects retrace takes a pair from (diffpair.js retrace): one on a net of a differential pair.
      const byId = !a.pair && o.ids.length ? new Map(doc.items.map(i => [i.id, i])) : null;
      if (!a.pair && !o.ids.some(id => { const t = byId.get(id); return t?.net && D.find(doc, t.net, o); }))
        fail("ids, designators or where chose nothing on a net of a differential pair. Choose its tracks, or give pair.");
      if (a.width > 0) o.width = a.width;
      if (a.pair) o.pair = a.pair;
      const plan = D.retrace(doc, defsOf(p), o);
      if (!plan.ok) fail("Retrace refused: " + (plan.failed?.[0]?.reason || "clearance") + ".");
      if (plan.modify.length || plan.add.length) { R.apply(doc, plan); R.invalidate(doc); }
      return {document_id: doc.id, runs: plan.runs, gap: round(plan.gap), modified: plan.modify.length, added: plan.add.length};
    }},
    route_gloss: {run(p, a) {
      const R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, a, "pcb"), ids = targets(doc, a), paired = new Set(R.pairTracks(doc, ids, {project: p}));
      const plan = R.gloss(doc, defsOf(p), {ids: ids.filter(id => !paired.has(id)), effort: a.effort || "strong", project: p});
      if (plan.modify.length || plan.remove.length) R.apply(doc, plan);
      return {document_id: doc.id, modified: plan.modify.length, merged: plan.remove.length, pair_tracks: [...paired], ...lockedKept(doc, ids)};
    }},
    route_retrace: {run(p, a) {
      const R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, a, "pcb"), ids = targets(doc, a), paired = new Set(R.pairTracks(doc, ids, {project: p}));
      const plan = R.retrace(doc, defsOf(p), {ids: ids.filter(id => !paired.has(id)), mode: a.mode || "walkaround", width: a.width, pushVias: a.push_vias !== false, project: p});
      if (plan.modify.length) R.apply(doc, plan);
      return {document_id: doc.id, retraced: plan.modify.length - plan.pushed.length, pushed: plan.pushed, failed: plan.failed, refused: plan.refused, pair_tracks: [...paired], ...lockedKept(doc, ids)};
    }},
    slide_track: {run(p, a) {
      const R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, {...a, id: a.track}, "pcb");
      if (!doc.items.some(i => i.id === a.track && i.kind === "track")) fail("Document " + doc.name + " has no track " + a.track + ".");
      const xy = v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite), t = doc.items.find(i => i.id === a.track);
      if (a.segment != null ? !Number.isInteger(a.segment) : !xy(a.at)) fail("Give the segment index (an integer) or a point on the track (at: [x, y] mm).");
      if (a.offset != null ? !Number.isFinite(a.offset) : !xy(a.to)) fail("Give the offset along the segment's normal (mm) or a target point (to: [x, y] mm).");
      if (a.mode != null && !R.modes.includes(a.mode)) fail("Unknown mode " + a.mode + ": use " + R.modes.join(", ") + ".");
      if (a.segment == null) {
        const far = Math.min(...t.points.slice(1).map((q, i) => A().nearSegment(a.at, t.points[i], q)));
        if (!(far <= (t.width || 0) / 2 + .5)) fail("The point " + JSON.stringify(a.at) + " is not on track " + a.track + ".");
      }
      const s = R.slideSession(doc, defsOf(p), {id: a.track, seg: a.segment, at: a.at, mode: a.mode || "walkaround", pushVias: a.push_vias !== false, project: p});
      if (s.refused) fail(s.refused);
      const plan = s.commit(a.to ? {point: a.to} : a.offset);
      if (plan.modify.length || plan.remove.length) R.apply(doc, plan);
      return {document_id: doc.id, track: a.track, segment: s.state.seg, offset: round(plan.offset), requested: round(plan.wanted), stopped_short: plan.held, reason: plan.blocker,
        status: plan.status, moved: plan.moved, pushed: plan.pushed, removed: plan.remove};
    }},
    route_tabs: {run(p, a) {
      const R = need("WaffleRouter", "packages/pcb-routing/router.js"), doc = docOf(p, a, "pcb");
      if (typeof R.tabs !== "function") fail("Tabbed routing is not available in this build.");
      const o = {ids: targets(doc, a), shape: a.shape || "T", side: a.side, project: p};
      for (const [k, v] of [["pitch", a.pitch], ["tabWidth", a.tab_width], ["tabLength", a.tab_length]]) if (v > 0) o[k] = v;
      const plan = R.tabs(doc, defsOf(p), o);
      if (plan.add.length) R.apply(doc, plan);
      return {document_id: doc.id, tabs: plan.tabs, added: plan.add.length, skipped: plan.skipped.length};
    }},
    rooms_fit: {run(p, a) {
      const Ro = need("WaffleRooms", "packages/pcb-editing/rooms.js"), doc = docOf(p, a, "pcb");
      const plan = Ro.fitPlan(doc, defsOf(p), a.margin ?? 1, a.room_ids || null);
      Ro.applyFit(doc, plan);
      return {document_id: doc.id, fitted: plan.map(f => f.id)};
    }},
    rooms_lock: {run(p, a) {
      const Ro = need("WaffleRooms", "packages/pcb-editing/rooms.js"), doc = docOf(p, a, "pcb"), want = a.room_ids ? new Set(a.room_ids) : null;
      const rooms = Ro.list(doc).filter(r => !want || want.has(r.id) || want.has(r.name));
      if (!rooms.length) fail("This board has no matching rooms.");
      for (const r of rooms) if (a.locked) r.locked = true; else delete r.locked;
      return {document_id: doc.id, rooms: rooms.map(r => r.id), locked: a.locked};
    }},
    // The Design › Rooms tools (place: add, delete, reshape: set_points) and Arrange Within Room (arrange).
    room: {run(p, a) {
      const Ro = need("WaffleRooms", "packages/pcb-editing/rooms.js"), doc = docOf(p, a, "pcb");
      need("WafflePCBDraw", "packages/pcb-editing/pcb-draw.js");
      const pick = key => Ro.list(doc).find(r => r.id === key || r.name === key) || fail("This board has no room " + key + ".");
      const unlocked = r => r.locked ? fail("Room " + r.name + " is locked. Unlock it with rooms_lock first.") : r;
      const row = r => ({id: r.id, name: r.name, points: r.points, members: Ro.members(doc, r).map(i => i.ref || i.id), ...(r.componentClass ? {component_class: r.componentClass} : {}), ...(r.channel ? {channel: r.channel} : {})});
      if (a.action === "add") {
        if (!a.points) fail("Give the room's points.");
        if (new Set(a.points.map(q => q.join(","))).size < 3) fail("points needs at least three distinct vertices for a room.");
        const parts = a.ids || a.designators ? new Set(doc.items.filter(i => i.kind === "part").map(i => i.id)) : null;
        const bound = parts ? targets(doc, a).filter(id => parts.has(id)) : a.empty ? [] : undefined;
        const room = Ro.add(doc, {points: a.points, name: a.name, members: bound, componentClass: a.component_class, channel: a.channel, project: p});
        return {document_id: doc.id, room: row(room)};
      }
      if (a.action === "delete") {
        const keys = a.room_ids || (a.room_id ? [a.room_id] : null) || fail("Give room_id or room_ids.");
        const rooms = keys.map(pick).map(unlocked);
        return {document_id: doc.id, deleted: Ro.remove(doc, rooms.map(r => r.id)).map(r => r.id)};
      }
      if (a.action === "arrange") {
        const AR = need("WaffleArrange", "packages/pcb-placement/arrange.js"), room = pick(a.room_id || fail("Give room_id.")), ids = Ro.contents(doc, room).map(i => i.id);
        if (!ids.length) fail("Room " + room.name + " has no components.");
        const r = AR.arrange(doc, defsOf(p), {ids, polygon: room.points, gap: a.gap, project: p});
        return {document_id: doc.id, room: room.id, moved: r.moved, failed: r.failed, locked: r.locked, moves: r.moves.slice(0, 200).map(m => ({id: m.id, ref: m.ref, to: m.to.map(v => round(v))}))};
      }
      const room = unlocked(pick(a.room_id || fail("Give room_id.")));
      if (a.action === "set_points") {
        if (!a.points) fail("Give the room's points.");
        Ro.setPoints(doc, room, a.points);
        return {document_id: doc.id, room: row(room)};
      }
      fail("Unknown room action " + a.action + ".");
    }},
    swap_components: {run(p, a) {
      const S = need("WaffleSwap", "packages/library/component-swap.js"), doc = docOf(p, a);
      const plan = S.planSwap(doc, defsOf(p), targets(doc, a, {min: 2}), {anchor: a.anchor || "centroid", text: !!a.swap_text});
      if (!plan.ok) fail(plan.message);
      S.apply(p, plan);
      return {document_id: doc.id, message: plan.message, ops: plan.ops.length};
    }},
    swap_footprint: {run(p, a) {
      const S = need("WaffleSwap", "packages/library/component-swap.js"), doc = docOf(p, a, "pcb"), defs = defsOf(p), ids = targets(doc, a);
      const part = doc.items.find(i => i.id === ids[0] && i.kind === "part") || fail("ids, designators or where chose no component on " + doc.name + ".");
      const target = a.def_id || S.nextVariant(doc, defs, part.id, a.direction === "previous" ? -1 : 1);
      if (!target) fail("No other sizes of this footprint for " + part.ref + ". Pass def_id.");
      const same = a.all_same ? doc.items.filter(i => i.kind === "part" && i.def === part.def).map(i => i.id) : ids;
      const plan = S.planVariant(doc, defs, part.id, target, {project: p, ids: same});
      if (!plan.ok) fail(plan.message);
      S.apply(p, plan);
      return {document_id: doc.id, message: plan.message, def_id: target, parts: same.length};
    }},

    // component classes and dynamic connectors (component-classes.js, dynamic-symbol.js)
    list_component_classes: {run: (p, a) => need("WaffleComponentClasses", "packages/pcb-editing/component-classes.js").headless(p, {...a, op: "list"})},
    component_classes: {run: (p, a) => need("WaffleComponentClasses", "packages/pcb-editing/component-classes.js").headless(p, a)},
    list_dynamic_connectors: {run: (p, a) => need("WaffleDynamicSymbol", "packages/schematic-authoring/dynamic-symbol.js").headless(p, {op: "list"})},
    dynamic_symbol: {run(p, a) {
      const D = need("WaffleDynamicSymbol", "packages/schematic-authoring/dynamic-symbol.js"), r = D.headless(p, a);
      return () => D.settledRow(p, r);
    }},

    // ---------------------------------------------------------------- HDI build-up (viastack.js, hdi.js); hdi-mcp
    hdi_report: {run(p, a) {
      const H = need("WaffleViaStack", "packages/pcb-stackup/viastack.js").hdi, doc = docOf(p, a, "pcb"), defs = defsOf(p), c = H.config(doc, defs);
      return {document_id: doc.id, build_up: H.name(c) || null, laminations: c ? H.laminations(c, H.stages(doc, defs, c)) : 0,
        stages: H.stages(doc, defs, c).map(s => ({stage: s.index, kind: s.kind, from: s.from, to: s.to, added: s.added})),
        drill_pairs: H.recommendedPairs(doc, defs, c), notes: H.notes(doc, defs)};
    }},
    hdi_setup: {run(p, a) {
      const X = need("WaffleHDI", "packages/pcb-stackup/hdi.js"), doc = docOf(p, a, "pcb"), defs = defsOf(p), b = a.build_up;
      const config = b === "none" ? null : {top: b === "custom" ? a.top ?? 0 : Number(b) || 0, bottom: b === "custom" ? a.bottom ?? a.top ?? 0 : Number(b) || 0,
        anyLayer: b === "any", skip: a.skip, stacking: a.stacking, microvia: a.microvia};
      const H = globalThis.WaffleViaStack.hdi;
      if (config) {
        const requested = H.cleanConfig(config);
        const resolved = H.config({...doc, hdi: requested}, defs);
        if (!resolved || !requested.anyLayer && (resolved.top !== requested.top || resolved.bottom !== requested.bottom))
          fail("The build-up needs more copper layers.");
      }
      const out = X.apply(doc, defs, {config, pairs: a.pairs !== false, rules: a.rules !== false}, p);
      return {document_id: doc.id, build_up: H.name(H.config(doc, defs)) || null, drill_pairs: out.pairs, rules_added: out.rules};
    }},

    // ---------------------------------------------------------------- flex and rigid-flex (rigid-flex.js)
    // The caller discards its copy when a change is refused, so a list applies completely or not at all.
    flex_setup: {readWhen: a => !a?.changes, run(p, a) {
      const x = {RF: need("WaffleRigidFlex", "packages/pcb-stackup/rigid-flex.js"), S: need("WaffleStackup", "packages/pcb-stackup/stackup.js"), doc: docOf(p, a, "pcb"), defs: defsOf(p), project: p};
      const applied = (a.changes || []).map((c, i) => {
        const [takes, change] = FLEX_CHANGES[c.action], extra = Object.keys(c).filter(k => k !== "action" && !takes.includes(k));
        try {
          if (extra.length) fail(extra.join(", ") + (extra.length === 1 ? " is" : " are") + " not used here; it takes " + takes.join(", ") + ".");
          return {action: c.action, ...change(x, c)};
        } catch (e) { return fail("changes[" + i + "] (" + c.action + "): " + e.message); }
      });
      return {document_id: x.doc.id, ...(applied.length && {applied}), ...flexState(p, x.doc, x.defs)};
    }},

    // ---------------------------------------------------------------- panelisation (panel.js headless)
    panel_report: {run: (p, a) => need("WafflePanel", "packages/panelize/panel.js").headless(p, {...a, op: "report"})},
    panel_setup: {run: (p, a) => need("WafflePanel", "packages/panelize/panel.js").headless(p, {...a, op: "setup"})},

    // ---------------------------------------------------------------- outputs (text body)
    export_dxf: {run(p, a) {
      const X = need("WaffleDXF", "packages/mcad-dxf/dxf.js"), doc = docOf(p, a, "pcb");
      need("WaffleBoardShapeAuthoring", "packages/pcb-editing/board-shape.js");
      const r = X.exportBoard(doc, defsOf(p), {layers: a.layers || [], units: a.units || "mm", outline: a.outline !== false, holes: !!a.holes,
        origin: a.origin || "absolute"});
      return [{document_id: doc.id, entities: r.entities, name: (doc.name || "board").replace(/[^\w.-]+/g, "_") + ".dxf"}, r.text];
    }}
  };

  function kind(name, args) {
    if (!Object.hasOwn(COMMANDS, name)) return null;
    const command = COMMANDS[name];
    return command.readWhen?.(args) || read.includes(name) ? "read" : "edit";
  }
  // A command that edits is one change of the design (WaffleCommit). host.commit(change): the host's own commit, which
  // hands change the design to edit. A command whose answer names what a follower may change gives a function, called
  // once the edit has settled.
  function run(project, name, args, host) {
    const operation = kind(name, args);
    if (!operation) fail("Unknown command " + name + ".");
    if (args?.expect_count != null && args.where == null) fail(UNUSED_COUNT);
    const outer = active, L = A().locks;
    let result;
    const change = p => {
      if (!Array.isArray(p?.documents)) fail("Load the project first.");
      active.project = p;
      result = COMMANDS[name].run(p, args || {}, host);
    };
    active = {project, resolved: []};
    if (!outer) L.begin();
    if (args?.include_locked) L.automatic("asked");
    try {
      if (operation === "read" || outer) change(project); else host.commit(change);
      if (typeof result === "function") result = result();
      // The locked objects that went along with what moved did not stay, so they are not among the skipped.
      const askedIds = args?.include_locked && args.ids?.length ? new Set(args.ids) : null;
      const followed = L.followed().map(i => i.id).filter(id => !askedIds?.has(id));
      if (followed.length && !Array.isArray(result)) {
        const followedSet = Array.isArray(result.skipped) ? new Set(followed) : null;
        result = {...result, ...(followedSet && {skipped: result.skipped.filter(id => !followedSet.has(id))}), followed};
      }
      // A selector the command did not read would leave it acting on more than the query chose.
      if (args?.where != null && !active.resolved.length) fail("These arguments do not use a selection, so the where query would be ignored. Nothing was changed.");
      if (!active.resolved.length || Array.isArray(result)) return result;
      return {...result, ...WaffleQuery.resolved(active.resolved)};
    } finally { active = outer; }
  }
  return Object.freeze({run, kind, names: () => Object.keys(COMMANDS)});
})();
