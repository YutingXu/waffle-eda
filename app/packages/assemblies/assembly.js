"use strict";
// Product assemblies: which boards of other Waffle projects a product is made of, at which revision, and how their
// contacts meet. The product holds rows of its own (assembly.<uuid>, interface.<uuid>); a child project is only read.
//
//   assembly.<uuid>   {format:"waffle-assembly-1", type:"source", name, project:{id, path}, pcb, revision:{id, root, letter} | "working"}
//                     {format, type:"instance", name, source, variant: id | null, pose?:{datum, on:{instance, contact} | null, at, turn}}
//                     {format, type:"mate", name, from:[instance, interface], to:[instance, interface],
//                      pins:[{from: contact, to: contact, via?: harness part}], harness?:{name, parts:[{id, comment, footprint, mpn, manufacturer, quantity}]}}
//                     {format, type:"cable" | "run", …}, a flat cable and one installed cable: assembly-cable.js
//   interface.<uuid>  {format:"waffle-interface-1", name, pcb, project?, contacts:[{id, name, role, required, ownerId, terminal?, land?}]}
//                     in the child, frozen with each revision; or, with project, in the product for a child released without one
//
// children, where a function takes it: Map(source row ID -> {owner} | {missing: reason, text}). owner is the child project
// with its revisions and the chunks of the chosen one, or the saved project for "working". Changed children are a new Map.
//
// A contact is found by its object's ID and its pad number. A pad's own ID does not survive a flip or a footprint replaced
// from the library, and in a frozen revision it can come back on another pad, so it is not stored.
//
// Nothing here throws for what a file holds: a row or child that cannot be read becomes a problem and a finding, and the
// answer says that it is not complete.
globalThis.WaffleAssembly = (() => {
  const G = globalThis, A = G.Waffle, PCB = G.WafflePCBAppearance, Land = G.WaffleResolvedLand, Mask = G.WaffleMaskOpenings, ERC = G.WaffleERC, Cable = G.WaffleAssemblyCable, {canon} = G.WaffleRevisionStore;
  const ROW = "waffle-assembly-1", FACE = "waffle-interface-1";
  const LIMIT = Object.freeze({source: 64, instance: 200, mate: 500, cable: Cable.LIMIT.cable, run: Cable.LIMIT.run, interfaces: 64, contacts: 2000, name: 160, path: 1024});
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, KEY = /^(assembly|interface)\.(.+)$/;
  const fail = message => { throw Error(message); };
  const plain = v => !!v && typeof v === "object" && !Array.isArray(v);
  const text = (v, max = LIMIT.name) => typeof v === "string" && !!v.trim() && v.length <= max;
  const optional = (v, max) => v === undefined || v === "" || text(v, max);
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const same = (a, b) => canon(a) === canon(b);
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };

  // ------------------------------------------------------------------ rows
  // Each check returns what is wrong with a row, or null.
  const triple = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  const side = v => Array.isArray(v) && v.length === 2 && v.every(id => UUID.test(id));
  const unique = list => new Set(list.map(v => v?.id)).size === list.length;
  const CHECK = {
    source: r => !text(r.name) ? "has no name" : !text(r.project?.id) || !optional(r.project.path, LIMIT.path) || !text(r.pcb) ? "does not name a project and a board" :
      r.revision !== "working" && !(text(r.revision?.id) && /^[0-9a-f]{32}$/.test(r.revision.root) && optional(r.revision.letter)) ? "does not name a revision" : null,
    instance: r => !text(r.name) ? "has no name" : !UUID.test(r.source) ? "does not name its board" : r.variant !== null && !text(r.variant) ? "does not name its variant" :
      r.pose !== undefined && !pose(r.pose) ? "has a damaged position" : null,
    mate: r => {
      if (!text(r.name)) return "has no name";
      if (!side(r.from) || !side(r.to)) return "does not name two connectors";
      if (!Array.isArray(r.pins) || r.pins.length > LIMIT.contacts || !r.pins.every(p => text(p?.from) && text(p.to))) return "has a damaged list of pins";
      const parts = r.harness === undefined ? [] : r.harness?.parts;
      if (!Array.isArray(parts) || r.harness && !text(r.harness.name) || parts.length > LIMIT.contacts || !unique(parts) || !parts.every(p => text(p?.id) &&
        ["comment", "footprint", "mpn", "manufacturer"].every(k => optional(p[k], LIMIT.path)) && Number.isInteger(p.quantity) && p.quantity > 0)) return "has a damaged harness";
      return r.pins.every(p => p.via === undefined || parts.some(q => q.id === p.via)) ? null : "names a harness part that is not in its list";
    },
    interface: r => !text(r.name) ? "has no name" : !text(r.pcb) || r.project !== undefined && !text(r.project) ? "does not name its board" :
      !Array.isArray(r.contacts) || r.contacts.length > LIMIT.contacts || !unique(r.contacts) || !r.contacts.every(c => text(c?.id) && text(c.name) && optional(c.role) && text(c.ownerId) &&
        (c.terminal === undefined || typeof c.terminal === "string" && c.terminal.length <= LIMIT.name)) ? "has a damaged list of contacts" : null
  };
  Object.assign(CHECK, Cable.CHECK);
  const pose = p => plain(p) && (p.datum === null || text(p.datum)) && (p.on === null || UUID.test(p.on?.instance) && text(p.on.contact)) && triple(p.at) && triple(p.turn);
  const WORD = {source: "The board", instance: "The installed board", mate: "The connection", cable: "The cable", run: "The installed cable", interface: "The interface", assembly: "The assembly row"};
  const called = (kind, row, id) => WORD[kind] + " " + (text(row?.name) ? row.name : id);

  // One row's type and problem. newer: this build cannot tell what the row says.
  function inspect(prefix, id, row) {
    const face = prefix === "interface", kind = face ? "interface" : row?.type;
    if (!UUID.test(id) || !plain(row)) return {reason: "damaged", text: called(prefix, row, id) + " is damaged."};
    if (row.format !== (face ? FACE : ROW) || !Object.hasOwn(CHECK, kind) || !face && kind === "interface")
      return text(row.format) && (face || text(row.type)) ? {reason: "newer", text: called(prefix, row, id) + " was made by a newer Waffle."} :
        {reason: "damaged", text: called(prefix, row, id) + " is damaged."};
    const wrong = CHECK[kind](row);
    if (wrong === "newer") return {kind, reason: "newer", text: called(kind, row, id) + " was made by a newer Waffle."};
    return wrong ? {kind, reason: "damaged", text: called(kind, row, id) + " " + wrong + "."} : {kind};
  }
  // problems: [{key, id, reason: "damaged" | "newer" | "limit" | "orphan", text}]. A row with one is in no map, but an orphan.
  // readOnly: a newer row is there, so no edit here may assume what the assembly means.
  function read(project) {
    const maps = {source: new Map(), instance: new Map(), mate: new Map(), cable: new Map(), run: new Map(), interface: new Map()}, problems = [], faces = new Map();
    for (const key of Object.keys(project).filter(k => KEY.test(k)).sort(order)) {
      const [, prefix, id] = KEY.exec(key), row = project[key], {kind, reason, text} = inspect(prefix, id, row);
      if (reason) { problems.push({key, id, reason, text}); continue; }
      const board = kind === "interface" ? JSON.stringify([row.project ?? null, row.pcb]) : null, count = board ? faces.get(board) || 0 : maps[kind].size;
      const limit = board ? LIMIT.interfaces : LIMIT[kind];
      if (count >= limit) { problems.push({key, id, reason: "limit", text: called(kind, row, id) + " is past the limit of " + limit + " and is not read."}); continue; }
      if (board) faces.set(board, count + 1);
      maps[kind].set(id, {...row, id});
    }
    for (const row of maps.instance.values()) if (!maps.source.has(row.source) && !problems.some(p => p.id === row.source))
      problems.push({key: "assembly." + row.id, id: row.id, reason: "orphan", text: called("instance", row) + " uses a board that is no longer in this product."});
    for (const {row, text} of Cable.orphans(maps.cable, maps.run, id => problems.some(p => p.id === id))) problems.push({key: "assembly." + row.id, id: row.id, reason: "orphan", text});
    return {sources: maps.source, instances: maps.instance, mates: maps.mate, cables: maps.cable, runs: maps.run, interfaces: maps.interface, problems, readOnly: problems.some(p => p.reason === "newer")};
  }

  // ------------------------------------------------------------------ the contacts of one board
  // land: the copper's own shape (WaffleResolvedLand.geometry), placed by at, angle and mirror. covered: solder mask is on
  // every outer face the land has. Only what can be touched is a contact: a pad on an outer layer or with a plated hole.
  function boardContacts(project, pcb, variant) {
    const board = project.documents.find(d => d.kind === "pcb" && d.id === pcb), defs = new Map(project.library.map(d => [d.id, d]));
    const fitted = G.WaffleVariants.includer(project, variant ?? null, defs), items = new Map(board.items.map(i => [i.id, i])), found = new Map(), parts = new Map();
    let rules, linked, typed, chosen;
    const covered = (pad, part, layer) => (layer === "Multi" ? Mask.FACES : [layer]).every(face => {
      rules ??= Mask.rulesForView(board, project);
      const opening = Mask.pad(pad, part, face, rules.mask);
      return !opening || Mask.decide(opening, Mask.DEFAULTS).covered;
    });
    function contact(pad, part, owner) {
      const layer = G.WaffleLayers.padLayer(part, pad), land = Land.geometry(pad);
      if (!land || layer !== "Multi" && !Mask.FACES.includes(layer) || pad.drill > 0 && !PCB.padPlated(pad, part, layer)) return [];
      return [{ownerId: owner.id, ...(part && {terminal: String(pad.number ?? ""), ref: part.ref ?? ""}), net: PCB.padNet(pad, part) || "", side: layer,
        ...Land.place(land, part), land, fitted: part ? fitted(part) : true, covered: covered(pad, part, layer)}];
    }
    const rowsOf = item => item?.kind === "pad" ? contact(item, null, item) : item?.kind !== "part" ? [] :
      (A.placedFootprint(defs, item, board)?.pads || []).filter(p => p.kind !== "via" && !p.thermalVia).flatMap(p => contact(p, item, item));
    // The symbol behind a board part: its own, its original's when it is a mirrored copy, else the linked schematic part's.
    function symbolOf(part) {
      const def = defs.get(part.def), original = def?.symbol ? def : defs.get(def?.mirrorOf);
      if (original?.symbol) return original;
      linked ??= new Map(project.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part" && i.link).map(i => [i.link, i.def])));
      return defs.get(linked.get(G.WaffleMultichannel.baseLink(part.link)));
    }
    return {
      has: id => items.has(id),
      of: id => add(found, id, () => rowsOf(items.get(id))),
      all: () => board.items.flatMap(rowsOf),
      // What a cable needs to know of a part: {ref, side, footprint, mpn, text, pads: [[number, x, y]]}, the pads of its footprint as the library has it.
      part: id => add(parts, id, () => {
        const item = items.get(id), own = item?.kind === "part" && defs.get(item.def), def = own && A.pcbMirror.original(own, defs), fp = def && A.placedFootprint(defs, {...G.WafflePackedBoard.plain(item), def: def.id}, board);
        if (!fp) return null;
        chosen ??= new Map(Object.values(G.WaffleVariants.resolve(project, variant ?? null)).flatMap(g => g.items.map(i => [i.id, g])));
        return {ref: item.ref ?? "", side: item.layer === "Bottom" ? "Bottom" : "Top", footprint: String(fp.name ?? ""), mpn: A.partParameters.fieldOf(chosen.get(id)?.params ?? {}).mpn, text: [def.description, def.name, fp.name].filter(Boolean).join(" "),
          pads: fp.pads.filter(p => p.kind !== "via" && !p.thermalVia).map(p => [String(p.number ?? ""), p.x, p.y])};
      }),
      // net -> the fitted pins on it whose electrical type is known
      pins() {
        if (typed) return typed;
        typed = new Map();
        for (const part of board.items) if (part.kind === "part" && fitted(part)) {
          const def = symbolOf(part), pins = new Map((def?.symbol.pins || []).map(p => [String(p.number), p]));
          if (pins.size) for (const [number, net] of Object.entries(part.pinNets || {})) {
            const type = net ? ERC.pinType(pins.get(A.pinForPad(def, number, part))) : undefined;
            if (type !== undefined) add(typed, net, () => []).push({object: part.id, terminal: number, ref: part.ref ?? "", net, type});
          }
        }
        return typed;
      }
    };
  }
  const contacts = (project, pcb, variant) => boardContacts(project, pcb, variant).all();

  // Contacts as a user names them, for the publish edit: [{object, pad?, name?, role?, required?, land?}]. object is a
  // component (ID or designator) or a free pad (ID). Without pad, every pad of the object. old: the contacts the
  // interface had, whose IDs stay with their names, so that the connections hold.
  function named(project, pcb, list, old = []) {
    const pads = [...new Map(contacts(project, pcb, null).map(c => [place(c.ownerId, c.terminal ?? null), c])).values()], ids = new Map(old.map(c => [c.name, c.id]));
    return list.flatMap(({object, pad, name, role, required = true, land}, at) => {
      const where = "contacts[" + at + "]", key = object.trim().toUpperCase(), own = pads.filter(c => c.ownerId === object);
      const all = own.length ? own : pads.filter(c => c.ref?.trim().toUpperCase() === key), hits = all.filter(c => pad === undefined || c.terminal === pad);
      if (!all.length) fail(where + ".object: There is no component or free pad " + JSON.stringify(object) + " with a contact on this board.");
      if (new Set(all.map(c => c.ownerId)).size > 1) fail(where + ".object: Several components are called " + JSON.stringify(object) + ". Give the ID of one.");
      if (!hits.length) fail(where + ".pad: " + object + " has no pad " + JSON.stringify(pad) + ". Its pads are " + all.slice(0, 40).map(c => c.terminal).join(", ") + ".");
      if (name !== undefined && hits.length > 1) fail(where + ".name: " + object + " has several pads. Give the pad called " + JSON.stringify(name) + ".");
      return hits.map(({ownerId, terminal}) => {
        const label = name ?? terminal ?? object;
        return {...(ids.has(label) && {id: ids.get(label)}), name: label, ...(role && {role}), required, ownerId, ...(terminal !== undefined && {terminal}), ...(land && {land})};
      });
    });
  }

  // ------------------------------------------------------------------ the chosen boards
  const REASON = {
    "not-read": "has not been read", "not-found": "was not found", "no-access": "is in a folder that is not open here", "wrong-project": "is another project than the one chosen",
    "own-project": "has the project ID of this product, which cannot contain itself", "revision-missing": "no longer has the chosen revision",
    "revision-changed": "has another design under the chosen revision", damaged: "is damaged", "newer-format": "was saved by a newer Waffle", "pcb-missing": "no longer has the chosen board",
    "variant-missing": "no longer has the chosen variant", unreleased: "is not released"
  };
  const reasonOf = error => /^(?:unsupported-|read-only-format)/.test(error?.code || "") || /newer Waffle/.test(error?.message) ? "newer-format" : "damaged";
  // The decoded revisions of one set of loaded children, kept as long as the caller keeps the set.
  const decoded = new WeakMap(), designsOf = children => add(decoded, children, () => new Map());
  // The design of one loaded child at a stored revision ({id}), or its saved one.
  function designAt(children, {owner}, revision) {
    if (revision === "working") return owner;
    const Store = G.WaffleRevisionStore, entry = Store.find(owner, revision.id);
    return add(designsOf(children), entry, () => Store.designOf(owner, entry));
  }
  // Why a loaded child is not the chosen one: {reason, detail}, or null.
  function refused(product, source, child, release) {
    const {revision} = source, {owner} = child;
    if (source.project.id === product.id) return {reason: "own-project"};
    if (!owner) return {reason: Object.hasOwn(REASON, child.missing) ? child.missing : "not-read", detail: child.text};
    if (owner.id !== source.project.id) return {reason: "wrong-project"};
    if (revision === "working") return release ? {reason: "unreleased"} : null;
    const away = G.WaffleRevisionStore.unavailable(owner).find(x => x.id === revision.id), entry = owner.revisions?.find(r => r.id === revision.id);
    if (away) return {reason: reasonOf({message: away.reason}), detail: away.reason};
    if (!entry) return {reason: "revision-missing"};
    if (entry.root !== revision.root) return {reason: "revision-changed"};
    return release && entry.status !== "released" ? {reason: "unreleased"} : null;
  }
  // One read of a product with its loaded children: selected: Map(instance ID -> a selection of WaffleProjectSelection
  // with the interfaces of its board), missing: [{source, instance?, reason, text}], unused: Set(source ID) that no board
  // is installed from, so nothing depends on it and it is not read, contact(instance, contact, interface?) below.
  function open(product, children, {release = false} = {}) {
    const model = read(product), selected = new Map(), missing = [], faces = new Map(), boards = new Map();
    const unused = new Set(model.sources.keys());
    for (const row of model.instances.values()) unused.delete(row.source);
    for (const source of model.sources.values()) if (!unused.has(source.id)) {
      const reject = ({reason, detail}, instance) => missing.push({source: source.id, ...(instance && {instance: instance.id}), reason,
        text: source.name + " " + REASON[reason] + (instance ? " (installed as " + instance.name + ")" : "") + (detail ? ": " + detail.replace(/[.\s]+$/, "") : "") + "."});
      const wrong = refused(product, source, children.get(source.id) || {missing: "not-read"}, release);
      if (wrong) { reject(wrong); continue; }
      const {owner} = children.get(source.id), revision = source.revision === "working" ? undefined : source.revision;
      const choose = placed => G.WaffleProjectSelection.resolve({project: product}, {release, designs: designsOf(children),
        children: s => s.path.length ? [] : placed.map(({id, variant}) => ({id, variant, project: owner, revision}))}).slice(1);
      try {
        const [{source: design}] = choose([{id: source.id, variant: null}]);
        if (!design.documents.some(d => d.kind === "pcb" && d.id === source.pcb)) { reject({reason: "pcb-missing"}); continue; }
        const placed = [];
        for (const row of model.instances.values()) if (row.source === source.id) {
          if (row.variant !== null && !design.variants?.some(v => v.id === row.variant)) reject({reason: "variant-missing"}, row);
          else placed.push(row);
        }
        const own = read(design), mine = new Map();
        // A child's interfaces, and those the product keeps for it.
        for (const face of [...model.interfaces.values()].filter(f => f.project === source.project.id).concat([...own.interfaces.values()].filter(f => f.project === undefined)))
          if (face.pcb === source.pcb && !(face.project !== undefined && !face.contacts.length && face.connectors)) mine.set(face.id, face);
        // What was said about connectors, here or in the child. It counts for a part that an interface of this board has.
        const owners = new Set([...mine.values()].flatMap(f => f.contacts.map(c => c.ownerId))), stated = [...[...model.interfaces.values()].filter(f => f.project === source.project.id), ...[...own.interfaces.values()].filter(f => f.project === undefined)]
          .filter(f => f.pcb === source.pcb && Array.isArray(f.connectors)).flatMap(f => f.connectors.filter(c => Cable.readable(c) && owners.has(c.part)).map(statement => ({own: f.project !== undefined, statement})));
        faces.set(source.id, {own, mine, stated});
        for (const s of choose(placed)) {
          const views = add(boards, s.project, () => new Map());
          selected.set(s.path[0], {...s, board: source.pcb, interfaces: [...mine.values()], contacts: add(views, source.pcb, () => boardContacts(s.project, source.pcb, s.variant?.id ?? null))});
        }
      } catch (error) { reject({reason: reasonOf(error), detail: error.message}); }
    }
    const at = {model, selected, faces};
    return {...model, selected, missing, unused, faces, contact: (instance, id, face) => contactAt(at, instance, id, face), pin: (...pad) => pinAt(at, ...pad)};
  }
  // The place a stored contact names: {found: "yes", end, pads}, {found: "unread"} when its board could not be read, or
  // {found: "instance" | "interface" | "contact" | "pad" | "nets"}: what is gone, or that its pads are on several nets.
  // pads: the copper it is, one or more pads of one number; end.at is the one nearest the board's origin.
  function contactAt({model, selected, faces}, instance, id, face) {
    const row = model.instances.get(instance), source = model.sources.get(row?.source), unread = v => model.problems.some(p => p.id === v);
    const end = {instance, interface: face, contact: id};
    if (!row) return {found: unread(instance) ? "unread" : "instance", end};
    Object.assign(end, source && {project: source.project.id, pcb: source.pcb});
    const chosen = selected.get(instance);
    if (!chosen) return {found: "unread", end};
    const {own, mine} = faces.get(source.id), holder = face === undefined ? [...mine.values()].find(f => f.contacts.some(c => c.id === id)) : mine.get(face);
    if (!holder) return {found: face !== undefined && (unread(face) || own.problems.some(p => p.id === face)) ? "unread" : face === undefined ? "contact" : "interface", end};
    const contact = holder.contacts.find(c => c.id === id);
    if (!contact) return {found: "contact", end};
    Object.assign(end, {interface: holder.id, name: contact.name, role: contact.role || "", required: contact.required === true, object: contact.ownerId,
      ...(contact.terminal !== undefined && {terminal: contact.terminal})});
    return padsAt(chosen, contact, end);
  }
  // The same for a pad of a part, whether an interface names it or not (then the end has no contact, no role, and its number for a name).
  function pinAt(view, instance, part, terminal, face) {
    const {model, selected, faces} = view, source = model.sources.get(model.instances.get(instance).source), all = [...faces.get(source.id).mine.values()].sort((a, b) => (b.id === face) - (a.id === face));
    for (const holder of all) { const c = holder.contacts.find(c => c.ownerId === part && c.terminal === terminal); if (c) return contactAt(view, instance, c.id, holder.id); }
    return padsAt(selected.get(instance), {ownerId: part, terminal}, {instance, interface: face, project: source.project.id, pcb: source.pcb, name: terminal, role: "", required: false, object: part, terminal});
  }
  function padsAt(chosen, contact, end) {
    const pads = chosen.contacts.of(contact.ownerId).filter(p => p.terminal === contact.terminal).sort((a, b) => Math.hypot(...a.at) - Math.hypot(...b.at) || order(a.at[0], b.at[0]));
    if (!pads.length) return {found: "pad", end};
    if (pads.some(p => p.net !== pads[0].net)) return {found: "nets", end};
    const {ref, net, side, at} = pads[0], bare = contact.land === true || contact.terminal === undefined;
    return {found: "yes", pads, end: Object.assign(end, {...(ref !== undefined && {ref}), net, side, at, fitted: bare || pads[0].fitted}), covered: bare && pads.every(p => p.covered)};
  }
  // designs: the decoded revisions, for another owner that resolves the same children (WaffleRevisions.bom).
  // contact(instance, contact, interface?): contactAt of this read.
  function select(product, children, options) {
    const {selected, missing, contact} = open(product, children, options);
    return {selected: [...selected.values()], missing, contact, designs: designsOf(children)};
  }

  // ------------------------------------------------------------------ the report
  // complete is false as soon as one row or child could not be read: then no missing finding means that all is well.
  // sources: [{source, letter, status: a revision's, "working", "unavailable" or "unused", newer?: a later released revision, reason?, from: "disk"}]
  // rows:    [{mate, from: End, to: End, state: "joined" | "through" | "open" | "unknown", reason?, via?}]
  // wires, cables: of the flat cables (assembly-cable.js): one entry for each conductor, and one for each installed cable
  // nets:    [{members: [{instance, net, contacts}]}], every net a sound contact is on
  // findings:[{key, kind, severity, overridable, reason?, text, ends: [End], values?}]
  // End:     {instance, interface, contact, project, pcb, name, role, required, object, terminal, ref, net, side, at, fitted}
  // Everything is in the order of the row IDs, so renaming a row, or another order of the rows in the file, changes nothing.
  const FINAL = new Set(["row-unreadable", "child-unavailable", "child-unreleased", "cable-unknown"]);
  const LACK = {unfitted: "is not fitted", "no-net": "has no net", mask: "is covered by solder mask"};
  const LOST = {instance: "is on an installed board that was removed", interface: "is in an interface that no longer exists", contact: "is no longer in its interface",
    pad: "no longer has its pad on the board", nets: "has pads on different nets"};
  const place = (instance, net) => JSON.stringify([instance, net]);
  const lack = ({end, covered}) => !end.fitted ? "unfitted" : !end.net ? "no-net" : covered ? "mask" : null;
  // The pad of an end, whichever interface names it. The contact, when it is not known which pad that is.
  const padOf = ({instance, contact, object, terminal = null}) => JSON.stringify(object === undefined ? [instance, contact] : [instance, object, terminal]);
  const plainRole = v => (v || "").replace(/\s+/g, "").toLowerCase();

  function sourceState(source, children, {missing, unused}) {
    const lost = missing.find(m => m.source === source.id && !m.instance), state = {source: source.id, letter: source.revision.letter ?? null, status: "working", from: "disk"};
    if (unused.has(source.id)) return {...state, status: "unused"};
    if (lost) return {...state, status: "unavailable", reason: lost.reason};
    if (source.revision === "working") return state;
    const all = children.get(source.id).owner.revisions, when = r => [r.released || r.date || "", all.indexOf(r)], later = (a, b) => order(when(a)[0], when(b)[0]) || when(a)[1] - when(b)[1];
    const pin = all.find(r => r.id === source.revision.id), newer = all.filter(r => r.status === "released" && later(r, pin) > 0).sort(later).pop();
    return {...state, letter: pin.letter, status: pin.status, ...(newer && {newer: {id: newer.id, root: newer.root, letter: newer.letter}})};
  }
  // Pins of different boards on one joined net that the connection matrix does not allow together.
  function pinClash(members, selected) {
    const pins = members.flatMap(m => (selected.get(m.instance).contacts.pins().get(m.net) || []).map(p => ({...p, instance: m.instance}))), on = new Map();
    for (const p of pins) add(on, p.type, () => new Set()).add(p.instance);
    const ends = [];
    let severity = null;
    for (const {type, ...pin} of pins) {
      const levels = [...on].filter(([, where]) => where.size > 1 || !where.has(pin.instance)).map(([other]) => ERC.MATRIX[ERC.pairKey(type, other)]).filter(Boolean);
      if (!levels.length) continue;
      severity = severity === "Error" || levels.includes("Error") ? "Error" : "Warning";
      ends.push({...pin, type: ERC.PIN_TYPES[type]});
    }
    return severity && {severity, ends};
  }
  function report(product, children) {
    const view = open(product, children), {sources, instances, mates, problems, selected, missing, faces} = view;
    const rows = [], findings = [], mated = new Set(), direct = new Map(), wired = new Map(), joined = G.WaffleGeometry.keyedUnionFind(), sound = new Map();
    const say = (kind, severity, ids, text, ends = [], more) => findings.push({key: JSON.stringify([kind, ...ids]), kind, severity, overridable: !FINAL.has(kind), text, ends, ...more});
    const label = end => {
      const row = instances.get(end.instance), mine = faces.get(row?.source)?.mine;
      return [row?.name || "A removed board", mine?.size > 1 && mine.get(end.interface)?.name, end.name || "contact"].filter(Boolean).join(" ");
    };
    const reported = [...sources.values()].map(s => sourceState(s, children, view));
    // A row that could not be read may hold what looks unused or unconnected.
    const whole = problems.every(p => p.reason === "orphan");
    for (const p of problems) say("row-unreadable", "Error", [p.id], p.text, [], {reason: p.reason});
    for (const m of missing) say("child-unavailable", "Error", [m.source, ...(m.instance ? [m.instance] : [])], m.text, [], {reason: m.reason});
    let unread = problems.length + missing.length;
    for (const {source, letter, status, newer} of reported) {
      const {name} = sources.get(source), own = faces.get(source)?.own;
      if (status === "unused" && whole) say("source-unused", "Hint", [source], name + " is not installed anywhere in this product.");
      if (own) for (const p of own.problems.filter(p => p.key.startsWith("interface."))) { unread++; say("row-unreadable", "Error", [source, p.id], name + ": " + p.text, [], {reason: p.reason}); }
      if (own && status !== "released") say("child-unreleased", "Hint", [source], status === "working" ? name + " uses the working design, not a revision." :
        name + " Rev " + letter + " is not released: " + G.WaffleRevisionStore.statusLabel(status) + ".");
      if (newer) say("child-newer", "Hint", [source], name + " Rev " + newer.letter + " is released. This product uses Rev " + letter + ".", [], {values: [letter, newer.letter]});
      if (own?.sources.size) say("child-nested", "Hint", [source], name + " has an assembly of its own. Its boards are not included here.");
    }

    for (const mate of mates.values()) for (const {from, to, via} of mate.pins) {
      const pair = [view.contact(mate.from[0], from, mate.from[1]), view.contact(mate.to[0], to, mate.to[1])], ends = pair.map(c => c.end), ids = [mate.id, from, to];
      const row = {mate: mate.id, from: ends[0], to: ends[1], state: "joined", ...(via !== undefined && {via})};
      rows.push(row);
      for (const end of ends) {
        mated.add(padOf(end));
        if (!mate.harness) add(direct, padOf(end), () => []).push(end);
      }
      add(wired, ends.map(padOf).sort(order).join(), () => []).push({mate, ends});
      const lost = pair.filter(c => c.found in LOST);
      if (lost.length) {
        Object.assign(row, {state: "open", reason: "missing"});
        say("contact-missing", "Error", ids, mate.name + ": " + lost.map(c => label(c.end) + " " + LOST[c.found]).join(", and ") + ".", ends, {reason: lost[0].found});
      }
      if (pair.some(c => c.found !== "yes")) { if (!lost.length) row.state = "unknown"; continue; }
      const [a, b] = ends, bad = pair.filter(lack);
      if (a.role && b.role && plainRole(a.role) !== plainRole(b.role))
        say("role-mismatch", "Error", ids, mate.name + ": " + label(a) + " is " + a.role + ", but " + label(b) + " is " + b.role + ".", ends, {values: [a.role, b.role]});
      if (bad.length) {
        Object.assign(row, {state: "open", reason: lack(bad[0])});
        if (a.required || b.required) say("contact-open", "Error", ids, mate.name + ": " + label(a) + " to " + label(b) + " is open. " +
          bad.map(c => label(c.end) + " " + LACK[lack(c)]).join(", and ") + ".", ends, {reason: row.reason});
        continue;
      }
      for (const end of ends) add(add(sound, end.instance, () => new Map()), end.net, () => new Map()).set(end.contact, end);
      if (via === undefined) joined.join(place(a.instance, a.net), place(b.instance, b.net)); else row.state = "through";
    }

    const flat = Cable.report(view, {say, label, joined, sound, mated, direct, place, padOf, lack, add, LACK, LOST});
    unread += flat.unread;
    for (const ends of direct.values()) if (ends.length > 1) say("contact-twice", "Error", [ends[0].instance, ends[0].contact], label(ends[0]) + " touches " + ends.length + " contacts at once.", ends.slice(0, 1));
    for (const same of wired.values()) if (same.length > 1 && same.some(w => w.mate.harness)) {
      const [{ends}] = same;
      say("contact-twice", "Error", [...same.map(w => w.mate.id), ...ends.map(e => e.contact)], label(ends[0]) + " and " + label(ends[1]) + " are connected " + same.length + " times, by " + same.map(w => w.mate.name).join(" and ") + ".", ends);
    }
    if (whole) for (const instance of selected.keys()) for (const face of faces.get(instances.get(instance).source).mine.values())
      for (const c of face.contacts) {
        const pad = padOf({instance, object: c.ownerId, terminal: c.terminal});
        if (c.required !== true || mated.has(pad)) continue;
        mated.add(pad);
        const {end} = view.contact(instance, c.id, face.id);
        say("contact-open", "Error", [instance, c.id], label(end) + " is required, but nothing connects to it.", [end], {reason: "unmated"});
      }

    const groups = new Map();
    for (const instance of [...sound.keys()].sort(order)) for (const net of [...sound.get(instance).keys()].sort(order))
      add(groups, joined.root(place(instance, net)), () => []).push({instance, net, ends: [...sound.get(instance).get(net).values()].sort((a, b) => order(a.contact, b.contact))});
    const nets = [...groups.values()];
    for (const members of nets) {
      const apart = new Map();
      for (const m of members) add(apart, m.instance, () => []).push(m);
      for (const [instance, own] of apart) if (own.length > 1) say("nets-joined", "Warning", [instance, ...own.map(m => m.net)],
        instances.get(instance).name + " keeps " + own.map(m => m.net).join(" and ") + " apart, but the connections of this product join them.", own.flatMap(m => m.ends), {values: own.map(m => m.net)});
      const clash = apart.size > 1 && pinClash(members, selected);
      if (clash) say("pin-conflict", clash.severity, clash.ends.flatMap(e => [e.instance, e.object, e.terminal]), "These pins are on one net: " +
        clash.ends.slice(0, 6).map(e => instances.get(e.instance).name + " " + e.ref + "." + e.terminal + " (" + e.type + ")").join(", ") + (clash.ends.length > 6 ? " and " + (clash.ends.length - 6) + " more" : "") + ".", clash.ends);
    }
    const rank = {Error: 0, Warning: 1, Hint: 2};
    return {complete: !unread, sources: reported, rows, wires: flat.wires, cables: flat.cables, nets: nets.map(members => ({members: members.map(({instance, net, ends}) => ({instance, net, contacts: ends.map(e => e.contact).filter(c => c !== undefined)}))})),
      findings: findings.sort((a, b) => rank[a.severity] - rank[b.severity] || order(a.key, b.key))};
  }

  // What differs between two reports, one entry per connection: [{mate, before: Row | null, after: Row | null}]. A wire
  // moved to another contact is one change: its row is found again by the contact it starts at. A conductor of a flat cable
  // is found again by its run and number: {run, wire, before, after}.
  function changes(before, after) {
    const wires = new Map(), out = [], end = (row, k) => row[k].contact;
    for (const [which, {rows}] of [["before", before], ["after", after]]) for (const row of rows)
      add(wires, JSON.stringify([row.mate, end(row, "from")]), () => ({before: [], after: []}))[which].push(row);
    for (const {before: was, after: now} of wires.values()) {
      const left = was.filter(a => {
        const at = now.findIndex(b => end(a, "to") === end(b, "to"));
        if (at < 0) return true;
        const [b] = now.splice(at, 1);
        if (!same(a, b)) out.push({mate: a.mate, before: a, after: b});
        return false;
      });
      for (let i = 0; i < Math.max(left.length, now.length); i++) out.push({mate: (left[i] || now[i]).mate, before: left[i] ?? null, after: now[i] ?? null});
    }
    const flat = [before, after].map(r => new Map(r.wires.map(w => [JSON.stringify([w.run, w.wire]), w])));
    for (const key of new Set(flat.flatMap(m => [...m.keys()]))) {
      const [a, b] = flat.map(m => m.get(key) ?? null), {run, wire} = a ?? b;
      if (!same(a, b)) out.push({run, wire, before: a, after: b});
    }
    return out;
  }
  // Two reports of one product: the rows that changed, and the findings that came and went.
  function compare(before, after) {
    const keys = r => new Set(r.findings.map(f => f.key)), was = keys(before), now = keys(after);
    return {complete: before.complete && after.complete, changes: changes(before, after), added: after.findings.filter(f => !was.has(f.key)), gone: before.findings.filter(f => !now.has(f.key))};
  }
  // The whole path of one contact: its joined net (null when it has none), every row and conductor on the path, open ones
  // too, and the harness parts on it: [{mate, part}].
  function trace({rows, wires, nets}, instance, contact) {
    const at = new Map(nets.flatMap(group => group.members.map(m => [place(m.instance, m.net), group]))), groupOf = e => at.get(place(e.instance, e.net));
    const touches = e => e.instance === instance && e.contact === contact, start = nets.find(g => g.members.some(m => m.instance === instance && m.contacts.includes(contact))) ?? null;
    const reached = new Set(start && [start]);
    for (const group of reached) for (const {state, from, to} of rows) if (state === "through") {
      if (groupOf(from) === group) reached.add(groupOf(to));
      if (groupOf(to) === group) reached.add(groupOf(from));
    }
    const path = rows.filter(r => [r.from, r.to].some(e => touches(e) || reached.has(groupOf(e))));
    const conductors = wires.filter(w => w.ends.some(e => e && (touches(e) || e.net && reached.has(groupOf(e)))));
    return {group: start, rows: path, wires: conductors, through: path.filter(r => r.via !== undefined).map(r => ({mate: r.mate, part: r.via}))};
  }

  // ------------------------------------------------------------------ edits
  // Each works on a draft of the rows: {product, children, rows, any(id), view(), own(pcb), put(prefix, row, id?), drop(key), note(text)} and returns the undo label.
  const copy = v => JSON.parse(JSON.stringify(v));
  const need = (map, id, what) => map.get(id) || fail("There is no " + what + " " + id + " in this product.");
  const known = (draft, [instance]) => need(draft.rows.instances, instance, "installed board").name;
  // The source row for a board at a revision: the one already there, or a new one. A copy of a folder keeps its project ID,
  // so the saved design of another folder is another source. A stored revision is the same in every folder that has it:
  // its row stays, and takes the new path when nothing can be read at its own.
  function sourceFor(draft, {name, project, pcb, revision}) {
    const at = r => r === "working" ? r : r.id + " " + r.root, path = s => s.project.path || "", reads = s => !draft.children.has(s.id) || !refused(draft.product, s, draft.children.get(s.id));
    const found = [...draft.rows.sources.values()].filter(s => s.project.id === project.id && s.pcb === pcb && at(s.revision) === at(revision));
    const same = found.find(s => path(s) === (project.path || "")) ?? (revision === "working" ? undefined : found.find(reads) ?? found[0]);
    if (!same) return draft.put("assembly", {type: "source", name, project, pcb, revision});
    if (project.path && path(same) !== project.path && !reads(same)) draft.put("assembly", {...same, project: {...same.project, path: project.path}}, same.id);
    return same.id;
  }
  // Refuses wires between two contacts that another connection joins already, which would be the same lead made twice.
  // Give one of these for each edit, and every new connection to it.
  function newWires(draft, replaced) {
    const taken = new Map(), wires = ({from, to, pins}) => pins.map(p => [place(from[0], p.from), place(to[0], p.to)].sort(order).join());
    for (const m of draft.rows.mates.values()) if (m.id !== replaced) for (const wire of wires(m)) taken.set(wire, m.name);
    return mate => {
      const own = wires(mate), other = own.find(w => taken.has(w));
      if (new Set(own).size < own.length) fail("The same two contacts are connected twice.");
      if (other) fail("The contacts of " + mate.name + " are already connected by " + taken.get(other) + ".");
      for (const wire of own) taken.set(wire, mate.name);
      return mate;
    };
  }
  const EDITS = {
    ...Cable.EDITS,
    // One more installed board. variant is always given: null is the base design.
    add_board(draft, {name, project, pcb, revision, variant}) {
      if (project?.id === draft.product.id) fail("A product cannot contain itself.");
      if (variant === undefined) fail("Choose a variant for " + name + ", or the base design.");
      draft.put("assembly", {type: "instance", name, source: sourceFor(draft, {name: project?.name ?? name, project: {id: project?.id, path: project?.path ?? ""}, pcb, revision}), variant});
      return "add board";
    },
    // Fields of one source, instance or connection. null takes a field away, except a variant, where it is the base.
    set(draft, {id, values}) {
      const row = draft.any(id), next = {...row};
      for (const [k, v] of Object.entries(values)) {
        if (["id", "type", "format"].includes(k)) fail("The " + k + " of a row cannot be changed.");
        if (v === null && k !== "variant") delete next[k]; else next[k] = v;
      }
      if (next.type === "mate") for (const end of [next.from, next.to]) known(draft, end);
      draft.put("assembly", next, id);
      return "change " + row.name;
    },
    // A board goes with its connections, the position of what stands on it, and a source nobody else uses.
    remove(draft, {id}) {
      const {sources, instances, mates, cables, runs, interfaces, problems} = draft.rows, broken = problems.find(p => p.id === id && p.reason !== "orphan");
      if (broken) { draft.drop(broken.key); return "remove damaged row"; }
      if (interfaces.has(id)) {
        const users = [...[...mates.values()].filter(m => m.from[1] === id || m.to[1] === id), ...[...runs.values()].filter(r => r.plugs.some(p => p.on[1] === id))];
        if (users.length) fail(interfaces.get(id).name + " is used by " + users.map(m => m.name).join(", ") + ". Remove the connection first.");
        draft.drop("interface." + id);
        return "remove interface";
      }
      const row = draft.any(id), gone = new Set(sources.has(id) ? [...instances.values()].filter(i => i.source === id).map(i => i.id) : instances.has(id) ? [id] : []);
      const fitted = [...runs.values()].filter(r => r.cable === id);
      if (cables.has(id) && fitted.length) fail(row.name + " is used by " + fitted.map(r => r.name).join(", ") + ". Remove the installed cables first.");
      for (const each of new Set([id, ...gone])) draft.drop("assembly." + each);
      // A board takes its plugs out of the cables. A cable goes with the last place it is installed at.
      const left = new Map(runs);
      left.delete(id);
      for (const r of runs.values()) if (r.plugs.some(p => gone.has(p.on[0]))) {
        const plugs = r.plugs.filter(p => !gone.has(p.on[0])), {want, ...rest} = r;
        if (plugs.length) draft.put("assembly", {...rest, plugs, ...Cable.trimmed(want, new Set(plugs.map(p => p.id)))}, r.id); else { left.delete(r.id); draft.drop("assembly." + r.id); }
      }
      for (const r of runs.values()) if (!left.has(r.id) && cables.has(r.cable) && ![...left.values()].some(o => o.cable === r.cable)) draft.drop("assembly." + r.cable);
      for (const m of mates.values()) if (gone.has(m.from[0]) || gone.has(m.to[0])) draft.drop("assembly." + m.id);
      for (const {pose, ...i} of instances.values()) if (!gone.has(i.id) && gone.has(pose?.on?.instance)) draft.put("assembly", i, i.id);
      if (instances.has(id) && ![...instances.values()].some(i => i.id !== id && i.source === row.source) && sources.has(row.source)) draft.drop("assembly." + row.source);
      return "remove " + row.name;
    },
    // from, to: [instance, interface]. With id, the connection is replaced, and keeps its name when none is given.
    connect(draft, {id, name, from, to, pins, harness}) {
      const old = id === undefined ? null : need(draft.rows.mates, id, "connection");
      const ends = [from, to].map(end => known(draft, end)), wires = pins.map(({from, to, via}) => ({from, to, ...(via != null && {via})}));
      draft.put("assembly", newWires(draft, id)({type: "mate", name: name ?? old?.name ?? ends.join(" to "), from, to, pins: wires, ...(harness && {harness})}), id);
      return id === undefined ? "connect boards" : "change connection";
    },
    // The wires of one connection made again between other interfaces, by contact name. to: [{name, from, to}]
    copy_pairing(draft, {mate, to}) {
      const model = need(draft.rows.mates, mate, "connection"), {instances} = draft.rows, checked = newWires(draft);
      const names = ([instance, face]) => {
        known(draft, [instance]);
        const row = draft.view().faces.get(instances.get(instance).source)?.mine.get(face) || fail("The contacts of " + known(draft, [instance]) + " cannot be read.");
        if (new Set(row.contacts.map(c => c.name)).size < row.contacts.length) fail(row.name + " has two contacts with one name.");
        return row;
      };
      const match = (was, now) => {
        const a = new Map(names(was).contacts.map(c => [c.id, c.name])), face = names(now), b = new Map(face.contacts.map(c => [c.name, c.id]));
        return id => b.get(a.get(id)) ?? fail(known(draft, now) + " " + face.name + " has no contact called " + (a.get(id) ?? id) + ".");
      };
      for (const {name, from, to: other} of to) {
        const left = match(model.from, from), right = match(model.to, other);
        draft.put("assembly", checked({...model, name: name ?? names(from).name, from, to: other, pins: model.pins.map(p => ({...p, from: left(p.from), to: right(p.to)}))}));
      }
      return "copy pairing";
    },
    // Another revision for every board of a source, or only for the instances named, which then get a source of their own.
    update_revision(draft, {source, revision, instances}) {
      const row = need(draft.rows.sources, source, "board"), users = [...draft.rows.instances.values()].filter(i => i.source === source);
      for (const id of instances || []) if (!users.some(i => i.id === id)) fail("There is no installed board " + id + " of " + row.name + ".");
      if (!instances || users.every(i => instances.includes(i.id))) draft.put("assembly", {...row, revision}, source);
      else {
        const {id, ...rest} = row, next = sourceFor(draft, {...rest, revision});
        for (const i of users) if (instances.includes(i.id)) draft.put("assembly", {...i, source: next}, i.id);
      }
      return "change revision of " + row.name;
    },
    place(draft, {instance, pose}) {
      const {pose: old, ...row} = need(draft.rows.instances, instance, "installed board");
      if (pose?.on) { known(draft, [pose.on.instance]); if (pose.on.instance === instance) fail(row.name + " cannot stand on itself."); }
      draft.put("assembly", {...row, ...(pose && {pose})}, instance);
      return "place " + row.name;
    },
    // Contacts and their roles: of a board of this project, or, with project, of a child released without them.
    publish(draft, {id, name, pcb, project, contacts}) {
      const old = id === undefined ? {} : need(draft.rows.interfaces, id, "interface"), items = project === undefined && draft.product.documents.find(d => d.kind === "pcb" && d.id === pcb)?.items;
      if (project === undefined && !items) fail("There is no board " + pcb + " in this project.");
      if (new Set(contacts.map(c => c.name)).size < contacts.length) fail("Two contacts have the same name.");
      const lost = items && contacts.find(c => !items.some(i => i.id === c.ownerId));
      if (lost) fail(lost.name + " is on an object that is not on this board.");
      const owners = new Set(contacts.map(c => c.ownerId)), {connectors, ...rest} = old, kept = Array.isArray(connectors) ? connectors.filter(c => owners.has(c?.part)) : [];
      draft.put("interface", {...rest, ...(kept.length && {connectors: kept}), name, pcb, ...(project !== undefined && {project}), contacts: contacts.map(c => ({...c, id: c.id ?? G.WaffleUUID.next()}))}, id);
      return "publish " + name;
    }
  };
  // One edit: {op, …} with the arguments above. Everything is checked first, then the rows change in place. children is
  // read by copy_pairing, and where a board is added, to see whether its source still reads. Returns {keys: the changed row keys, label,
  // notes?: what the user should know of it}.
  function edit(product, {op, ...args}, children = new Map()) {
    const before = read(product), next = {...product}, changed = new Set(), notes = [];
    if (!Object.hasOwn(EDITS, op)) fail("There is no assembly edit called " + op + ".");
    if (before.readOnly) fail("Part of this assembly was made by a newer Waffle, so it is read-only here.");
    const label = EDITS[op]({
      product, children, rows: before, view: () => open(product, children),
      own: pcb => boardContacts(product, pcb, null), note: text => notes.push(text),
      any: id => before.sources.get(id) || before.instances.get(id) || before.cables.get(id) || before.runs.get(id) || need(before.mates, id, "row"),
      put(prefix, {id: own, ...row}, id = G.WaffleUUID.next()) {
        const key = prefix + "." + id;
        next[key] = copy({...row, format: prefix === "interface" ? FACE : ROW});
        changed.add(key);
        return id;
      },
      drop(key) { delete next[key]; changed.add(key); }
    }, args);
    const old = new Set(before.problems.map(p => p.key + p.reason)), wrong = read(next).problems.find(p => !old.has(p.key + p.reason));
    if (wrong) fail(wrong.text);
    const keys = [...changed].filter(k => k in product !== k in next || !same(product[k], next[k])).sort(order);
    for (const key of keys) if (next[key] === undefined) delete product[key]; else product[key] = next[key];
    return {keys, label, ...(notes.length && {notes})};
  }
  // The flat cables as they are plugged: [{run, cable, plugs}] of WaffleAssemblyCable.install, with the frame of the cable at each plug.
  function cables(product, children, view = open(product, children)) { return [...view.runs.values()].filter(r => view.cables.has(r.cable)).map(r => Cable.install(view, r)); }
  // What a flat cable needs to fit a connector of an installed board, and what is proposed for the rest: WaffleAssemblyCable.propose.
  function connector(product, children, [instance, face], kind) {
    const view = open(product, children), chosen = view.selected.get(instance), known = view.faces.get(view.instances.get(instance)?.source), part = known?.mine.get(face)?.contacts[0]?.ownerId;
    return chosen && part ? Cable.propose(chosen.contacts.of(part), kind, {about: chosen.contacts.part(part), stated: [...view.faces.values()].flatMap(f => f.stated)}) : null;
  }
  return Object.freeze({ROW, FACE, LIMIT, read, contacts, named, designAt, select, report, changes, compare, trace, cables, connector, edit});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssembly;
