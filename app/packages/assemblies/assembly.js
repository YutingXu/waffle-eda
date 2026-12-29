"use strict";
// Product assemblies: which boards of other Waffle projects a product is made of, at which revision, and how their
// contacts meet. The product holds rows of its own (assembly.<uuid>, interface.<uuid>); a child project is only read.
//
// assembly-rows.js has the rows and their fields, assembly-tree.js the children and the products inside products. Every function
// here takes a variant of the product (null: the base design), and what it takes for a product may contain others.
//
// A contact is found by its object's ID and its pad number. A pad's own ID does not survive a flip or a footprint replaced
// from the library, and in a frozen revision it can come back on another pad, so it is not stored.
//
// Nothing here throws for what a file holds: a row or child that cannot be read becomes a problem and a finding, and the
// answer says that it is not complete.
globalThis.WaffleAssembly = (() => {
  const G = globalThis, A = G.Waffle, PCB = G.WafflePCBAppearance, Land = G.WaffleResolvedLand, Mask = G.WaffleMaskOpenings, ERC = G.WaffleERC, Cable = G.WaffleAssemblyCable, Rows = G.WaffleAssemblyRows, Tree = G.WaffleAssemblyTree, {canon} = G.WaffleRevisionStore;
  const {ROW, FACE, LIMIT, order, read, settled} = Rows, {designsOf, designAt, refused, refusal, reasonOf, flat} = Tree;
  const fail = message => { throw Object.assign(Error(message), {quiet: true}); }; // a refusal: the caller shows the reason
  const same = (a, b) => canon(a) === canon(b);
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };

  // ------------------------------------------------------------------ the contacts of one board
  // land: the copper's own shape (WaffleResolvedLand.geometry), placed by at, angle and mirror. covered: solder mask is on
  // every outer face the land has. Only what can be touched is a contact: a pad on an outer layer or with a plated hole.
  function boardContacts(project, pcb, variant) {
    const board = project.documents.find(d => d.kind === "pcb" && d.id === pcb), defs = new Map(project.library.map(d => [d.id, d]));
    const fitted = G.WaffleVariants.includer(project, variant ?? null, defs), items = new Map(board.items.map(i => [i.id, i])), found = new Map(), byTerm = new Map(), parts = new Map();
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
      board,
      defs,
      has: id => items.has(id),
      item: id => items.get(id),
      of: id => add(found, id, () => rowsOf(items.get(id))),
      byTerminal: (id, terminal) => {
        let m = byTerm.get(id);
        if (!m) {
          m = new Map();
          for (const p of add(found, id, () => rowsOf(items.get(id)))) {
            let l = m.get(p.terminal);
            if (!l) m.set(p.terminal, l = []);
            l.push(p);
          }
          byTerm.set(id, m);
        }
        return m.get(terminal) || [];
      },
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
    const byOwner = new Map(), byRef = new Map();
    for (const c of pads) {
      add(byOwner, c.ownerId, () => []).push(c);
      if (c.ref != null) add(byRef, c.ref.trim().toUpperCase(), () => []).push(c);
    }
    return list.flatMap(({object, pad, name, role, required = true, land}, at) => {
      const where = "contacts[" + at + "]", key = object.trim().toUpperCase(), own = byOwner.get(object) || [];
      const all = own.length ? own : (byRef.get(key) || []), hits = all.filter(c => pad === undefined || c.terminal === pad);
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
  // One read of a product as one variant has it (Flat of assembly-tree.js), with its boards: selected: Map(path -> a selection of
  // WaffleProjectSelection with the interfaces of its board), missing: [{source, instance?, reason, text}], contact(path, contact, interface?) below.
  function open(product, children, options = {}) {
    const f = flat(product, children, options), {model} = f, {release = false} = options, selected = new Map(), missing = [...model.missing], faces = new Map(), boards = new Map(), rows = new Map(), at = new Map();
    for (const row of model.instances.values()) if (!model.dark.has(row.id)) add(at, row.source, () => []).push(row);
    for (const source of model.sources.values()) if (at.has(source.id) && source.pcb !== null && !source.refused) {
      const reject = ({reason, detail}, instance) => missing.push({source: source.id, ...(instance && {instance: instance.id}), reason, text: refusal(source.name, {reason, detail}, instance?.name)});
      const {owner} = f.children.get(source.id), revision = source.revision === "working" ? undefined : source.revision;
      const allSupplied = !!source.supply || at.get(source.id).every(row => model.places.get(row.id)?.enclosed);
      const choose = placed => G.WaffleProjectSelection.resolve({project: f.product}, {release: release && !allSupplied, designs: designsOf(f.children),
        children: s => s.path.length ? [] : placed.map(({id, variant}) => ({id, variant, project: owner, revision}))}).slice(1);
      try {
        const [{source: design}] = choose([{id: source.id, variant: null}]);
        if (!design.documents.some(d => d.kind === "pcb" && d.id === source.pcb)) { reject({reason: "pcb-missing"}); continue; }
        const placed = at.get(source.id).filter(row => row.variant === null || design.variants?.some(v => v.id === row.variant) || void reject({reason: "variant-missing"}, row));
        // A child's interfaces, and those that the product which installs it keeps for it.
        const own = add(rows, design, () => read(design)), mine = new Map(), kept = [...model.keeps.get(source.id), ...[...own.interfaces.values()].filter(f => f.project === undefined && f.pcb === source.pcb)];
        const hiddenCarrier = face => face.project !== undefined && !face.contacts.length && (
          face.for !== undefined ||
          !!face.connectors && !face.connectors.some(c => c?.kind === "joint")
        );
        for (const face of kept) if (!hiddenCarrier(face)) mine.set(face.id, face);
        // What was said about connectors, there or in the child. Cable statements count for parts with contacts; joint statements also count for parts without contacts (magnets, coils).
        const owners = new Set([...mine.values()].flatMap(f => f.contacts.map(c => c.ownerId))), stated = kept
          .filter(f => Array.isArray(f.connectors)).flatMap(f => f.connectors.filter(c => Cable.readable(c) && (c.kind === "joint" || owners.has(c.part))).map(statement => ({own: f.project !== undefined, face: f.for ?? f.id, statement, ...(f.picks && {picks: f.picks})})));
        const byFace = new Map(), byId = new Map(), byPartTerm = new Map();
        for (const f of mine.values()) {
          const fm = new Map();
          for (const c of f.contacts) {
            if (!fm.has(c.id)) fm.set(c.id, c);
            if (!byId.has(c.id)) byId.set(c.id, {holder: f, contact: c});
            add(byPartTerm, c.ownerId + "\0" + (c.terminal ?? ""), () => []).push({holder: f, contact: c});
          }
          byFace.set(f.id, fm);
        }
        faces.set(source.id, {own, mine, stated, byFace, byId, byPartTerm});
        for (const s of choose(placed)) {
          const views = add(boards, s.project, () => new Map());
          selected.set(s.path[0], {...s, board: source.pcb, interfaces: [...mine.values()], contacts: add(views, source.pcb, () => boardContacts(s.project, source.pcb, s.variant?.id ?? null))});
        }
      } catch (error) { reject({reason: reasonOf(error), detail: error.message}); }
    }
    const view = {...model, flat: f, selected, missing, faces};
    return Object.assign(view, {contact: (instance, id, face) => contactAt(view, instance, id, face), pin: (...pad) => pinAt(view, ...pad), connector: end => connectorAt(view, end)});
  }
  // The place a stored contact names: {found: "yes", end, pads}, {found: "unread"} when its board could not be read, or
  // {found: "instance" | "interface" | "contact" | "pad" | "nets"}: what is gone, or that its pads are on several nets.
  // pads: the copper it is, one or more pads of one number; end.at is the one nearest the board's origin.
  function contactAt({instances, sources, selected, faces, dark, modules, named}, instance, id, face) {
    const row = instances.get(instance), source = sources.get(row?.source), unread = v => dark.has(v);
    const as = named.get(instance + " " + id), end = {instance, interface: face, contact: id, ...(as && {as})};
    // A connector that a product inside does not publish any more.
    if (!row) return {found: unread(instance) ? "unread" : modules.has(instance) ? "interface" : "instance", end};
    Object.assign(end, source && {project: source.project.id, pcb: source.pcb});
    const chosen = selected.get(instance);
    if (!chosen) return {found: "unread", end};
    const {own, mine, byFace, byId} = faces.get(source.id);
    const hit = face === undefined ? byId.get(id) : null;
    const holder = face === undefined ? hit?.holder : mine.get(face);
    if (!holder) return {found: face !== undefined && (unread(face) || own.problems.some(p => p.id === face)) ? "unread" : face === undefined ? "contact" : "interface", end};
    const contact = face === undefined ? hit.contact : byFace.get(holder.id)?.get(id);
    if (!contact) return {found: "contact", end};
    Object.assign(end, {interface: holder.id, name: contact.name, role: contact.role || "", required: contact.required === true, object: contact.ownerId,
      ...(contact.terminal !== undefined && {terminal: contact.terminal})});
    return padsAt(chosen, contact, end);
  }
  // A connector as a row names it, of a board or published by a product inside: {instance, chosen, stated, face: {id, name, contacts}, to(contact) -> the
  // contact of the board}, or null when it cannot be read. The contacts have the IDs that a row stores.
  function connectorAt({instances, modules, selected, faces}, [path, id]) {
    const inside = modules.get(path)?.faces.get(id), on = inside?.contacts.find(c => c.on)?.on, instance = inside ? on?.[0] : path, known = faces.get(instances.get(instance)?.source), chosen = selected.get(instance);
    if (!known || !chosen) return null;
    if (!inside) { const face = known.mine.get(id); return face ? {instance, chosen, stated: known.stated, face, to: c => c} : null; }
    const all = new Map([...known.mine.values()].flatMap(f => f.contacts.map(c => [c.id, c]))), of = new Map(inside.contacts.map(c => [c.id, c.on?.[1]]));
    return {instance, chosen, stated: known.stated, to: c => of.get(c), face: {id, name: inside.name, contacts: inside.contacts.filter(c => all.has(c.on?.[1])).map(c => ({...all.get(c.on[1]), id: c.id, name: c.name}))}};
  }
  // The same for a pad of a part, whether an interface names it or not (then the end has no contact, no role, and its number for a name).
  function pinAt(view, instance, part, terminal, face) {
    const {instances, sources, selected, faces} = view, source = sources.get(instances.get(instance).source);
    const hits = faces.get(source.id).byPartTerm.get(part + "\0" + (terminal ?? ""));
    const match = hits && (hits.find(h => h.holder.id === face && h.contact.terminal === terminal) || hits.find(h => h.contact.terminal === terminal));
    if (match) return contactAt(view, instance, match.contact.id, match.holder.id);
    return padsAt(selected.get(instance), {ownerId: part, terminal}, {instance, interface: face, project: source.project.id, pcb: source.pcb, name: terminal, role: "", required: false, object: part, terminal});
  }
  function padsAt(chosen, contact, end) {
    const raw = chosen.contacts.byTerminal ? chosen.contacts.byTerminal(contact.ownerId, contact.terminal) : chosen.contacts.of(contact.ownerId).filter(p => p.terminal === contact.terminal);
    const pads = raw.length > 1 ? raw.slice().sort((a, b) => Math.hypot(...a.at) - Math.hypot(...b.at) || order(a.at[0], b.at[0])) : raw.slice();
    if (!pads.length) return {found: "pad", end};
    if (pads.some(p => p.net !== pads[0].net)) return {found: "nets", end};
    const {ref, net, side, at} = pads[0], bare = contact.land === true || contact.terminal === undefined;
    return {found: "yes", pads, end: Object.assign(end, {...(ref !== undefined && {ref}), net, side, at, fitted: bare || pads[0].fitted}), covered: bare && pads.every(p => p.covered)};
  }
  // designs: the decoded revisions, for another owner that resolves the same children (WaffleRevisions.bom). flat: what was read.
  // contact(path, contact, interface?): contactAt of this read. connector([path, interface]): connectorAt.
  function select(product, children, options) {
    const {selected, missing, contact, connector, flat} = open(product, children, options);
    return {selected: [...selected.values()], missing, contact, connector, flat, designs: designsOf(children)};
  }

  // ------------------------------------------------------------------ the report
  // The product as one variant has it, with everything inside the products in it (options: those of assembly-tree.js flat).
  // complete is false as soon as one row or child could not be read: then no missing finding means that all is well.
  // variant: {id, name} | null. tree: the Places of WaffleAssemblyTree.outline, loose: [{path, name, type, because}], cables and leads with a free end
  // modules: [{instance, interfaces: [{id, name, contacts: [{id, name, on?: [path, contact]}]}]}], what the products inside publish
  // sources: [{source, name, letter, status: a revision's, "working", "unavailable" or "unused", newer?: a later released revision, reason?, from: "disk"}]
  // rows:    [{mate, from: End, to: End, state: "joined" | "through" | "open" | "unknown", reason?, via?}]
  // wires, cables: of the flat cables (assembly-cable.js): one entry for each conductor, and one for each installed cable
  // nets:    [{members: [{instance, net, contacts}]}], every net a sound contact is on
  // findings:[{key, kind, severity, overridable, reason?, text, ends: [End], values?, owner?: {project, name, path}, places?: [path]}]. owner: the
  //          product inside that has the finding in its own report too. It is there once, with every place where that product is installed
  // End:     {instance: path, interface, contact, project, pcb, name, role, required, object, terminal, ref, net, side, at, fitted, as?: the
  //          published contact that a row names: {instance, interface, contact, name, connector}}
  // Everything is in the order of the row IDs, so renaming a row, or another order of the rows in the file, changes nothing.
  const LACK = {unfitted: "is not fitted", "no-net": "has no net", mask: "is covered by solder mask"};
  const LOST = {instance: "is on an installed board that was removed", interface: "is in an interface that no longer exists", contact: "is no longer in its interface",
    pad: "no longer has its pad on the board", nets: "has pads on different nets"};
  const place = (instance, net) => JSON.stringify([instance, net]);
  const lack = ({end, covered}) => !end.fitted ? "unfitted" : !end.net ? "no-net" : covered ? "mask" : null;
  // The pad of an end, whichever interface names it. The contact, when it is not known which pad that is.
  const padOf = ({instance, contact, object, terminal = null}) => JSON.stringify(object === undefined ? [instance, contact] : [instance, object, terminal]);
  const plainRole = v => (v || "").replace(/\s+/g, "").toLowerCase();
  const supplyPairKey = (iA, nA, iB, nB) => {
    const a = iA + "\0" + nA, b = iB + "\0" + nB;
    return a <= b ? a + "\u0001" + b : b + "\u0001" + a;
  };
  // Deepest product (a nested module's design or the top product) containing both installed board paths.
  function commonProduct(view, instA, instB) {
    const pa = String(instA || "").split("/"), pb = String(instB || "").split("/");
    let best = null;
    for (let i = 0; i < Math.min(pa.length, pb.length) && pa[i] === pb[i]; i++) {
      const prefix = pa.slice(0, i + 1).join("/");
      if (view.modules.has(prefix)) best = view.modules.get(prefix).design;
    }
    return best || view.flat.product;
  }

  function sourceState(source, {flat: {children}, missing, idle}) {
    const lost = missing.find(m => m.source === source.id && !m.instance), state = {source: source.id, name: source.name, letter: source.revision.letter ?? null, status: "working", from: "disk"};
    if (idle.sources.has(source.id)) return {...state, status: "unused"};
    if (lost) return {...state, status: "unavailable", reason: lost.reason};
    if (source.revision === "working") return state;
    const {owner} = children.get(source.id), pin = owner.revisions.find(r => r.id === source.revision.id), newer = Tree.newerThan(owner, pin);
    return {...state, letter: pin.letter, status: pin.status, ...(newer && {newer: {id: newer.id, root: newer.root, letter: newer.letter}})};
  }
  // Cross-board pins on one joined net that the deepest owning product's ERC connection matrix forbids.
  function pinClashesOf(members, view, matrixOf) {
    const byBoard = new Map();
    for (const m of members) {
      const list = view.selected.get(m.instance).contacts.pins().get(m.net) || [];
      if (list.length) byBoard.set(m.instance, [...(byBoard.get(m.instance) || []), ...list.map(p => ({...p, instance: m.instance}))]);
    }
    const boards = [...byBoard.keys()].sort(order), bad = new Map();
    let worst = null;
    for (let i = 0; i < boards.length; i++) for (let j = i + 1; j < boards.length; j++) {
      const bA = boards[i], bB = boards[j], typed = new Map();
      for (const p of [...byBoard.get(bA), ...byBoard.get(bB)]) add(typed, p.type, () => []).push(p);
      for (const {a, b, severity, involved} of ERC.pinClashes(typed, matrixOf(commonProduct(view, bA, bB)))) {
        const hasCross = a === b
          ? involved.some(p => p.instance === bA) && involved.some(p => p.instance === bB)
          : (involved.some(p => p.instance === bA && p.type === a) && involved.some(p => p.instance === bB && p.type === b)) ||
            (involved.some(p => p.instance === bA && p.type === b) && involved.some(p => p.instance === bB && p.type === a));
        if (!hasCross) continue;
        worst = worst === "Error" || severity === "error" ? "Error" : "Warning";
        for (const p of involved) {
          const onA = p.instance === bA, otherType = p.type === a ? b : a;
          if (!involved.some(q => (q.instance === bA) !== onA && q.type === otherType)) continue;
          const k = p.instance + "\0" + p.object + "\0" + p.terminal;
          if (!bad.has(k)) bad.set(k, {...p, type: ERC.PIN_TYPES[p.type]});
        }
      }
    }
    return worst ? {severity: worst, ends: [...bad.values()]} : null;
  }
  function report(product, children, options, view = open(product, children, options)) {
    const {modules, loose, flat: f} = view, made = reported(view), rank = {Fatal: 0, Error: 1, Warning: 2, Hint: 3};
    return {...made, variant: f.variant && {id: f.variant.id, name: f.variant.name}, tree: Tree.outline(f), loose: loose.map(({path, name, type, because}) => ({path, name, type, because})),
      modules: [...modules].map(([instance, {faces}]) => ({instance, interfaces: [...faces.values()].map(({id, name, contacts}) => ({id, name, contacts}))})),
      findings: folded(view, made.findings).sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || order(a.key, b.key))};
  }
  // What a product inside says of itself: finding key -> {severity, reason, text, meta, carried}. A revision never changes,
  // so its answer stays with its design for as long as the children are the very same ones.
  const heard = new WeakMap();
  const moduleLabelOf = (m, spot) => m.title + (spot?.revision && spot.revision !== "working" && spot.revision.letter ? " Rev " + spot.revision.letter : "");
  function ownFindings(m, given, label, stack, cycleState) {
    const {design, variant, folder, frozen} = m, id = variant?.id ?? null;
    if (stack.has(design.id)) {
      if (cycleState) cycleState.hit = true;
      return new Map();
    }
    const make = () => {
      const nextStack = new Set(stack);
      nextStack.add(design.id);
      const localCycle = {hit: false};
      const subView = open(design, given, {variant: id, folder, frozen});
      const list = folded(subView, reported(subView).findings, true, nextStack, localCycle);
      if (localCycle.hit && cycleState) cycleState.hit = true;
      const carried = G.WaffleAssemblyFindings?.carriedMap(design, label, list) || new Map();
      return {hitCycle: localCycle.hit, map: new Map(list.map(f => [f.key, {severity: f.severity, reason: f.reason, text: f.text, meta: f.meta, ...(carried.has(f.key) ? {carried: carried.get(f.key)} : f.carried ? {carried: f.carried} : {})}]))};
    };
    if (!frozen) return make().map;
    const slot = add(heard, design, () => new Map()), tag = JSON.stringify([id, folder, label]), kids = [...given].flat(), had = slot.get(tag);
    if (had?.kids.length === kids.length && kids.every((x, i) => x === had.kids[i])) return had.made;
    const {hitCycle, map} = make();
    if (!hitCycle) slot.set(tag, {kids, made: map});
    return map;
  }
  // Findings that a product inside has in its own report belong to it, the deepest one that has them. Each is told once, with its places.
  // own false: of the positions, where what two boards of one product do to each other is always the matter of that product.
  function folded({modules, flat: f}, findings, own = true, stack = new Set([f.product.id]), cycleState = null) {
    if (!modules.size) return findings;
    const tags = new Map(), reports = new Map(), out = [], told = new Map(), strings = v => Array.isArray(v) ? v.flatMap(strings) : typeof v === "string" ? [v] : [];
    for (const [path, {key}] of modules) add(tags, key, () => []).push(path);
    const reportOf = (m, path) => add(reports, m.key + " " + (m.variant?.id ?? ""), () => ownFindings(m, f.given, moduleLabelOf(m, f.model.places.get(path)), stack, cycleState));
    const inside = (v, path, key) => Array.isArray(v) ? v.map(x => inside(x, path, key)) : typeof v !== "string" ? v : v.startsWith(path + "/") ? v.slice(path.length + 1) : v.startsWith(key + "/") ? v.slice(key.length + 1) : v;
    const stripMeta = (v, path, key) => v == null || typeof v !== "object" ? inside(v, path, key) : Array.isArray(v) ? v.map(x => stripMeta(x, path, key)) : Object.fromEntries(Object.entries(v).map(([k, val]) => [k, stripMeta(val, path, key)]));
    for (const finding of findings) {
      if (own && finding.reason === "circle" && stack.size > 1) { out.push(finding); continue; }
      const key = JSON.parse(finding.key), at = new Set(), all = strings(key.slice(1));
      for (const s of all) {
        for (let i = s.indexOf("/"); i > 0; i = s.indexOf("/", i + 1)) if (modules.has(s.slice(0, i))) at.add(s.slice(0, i));
        for (const [tag, paths] of tags) if (s.startsWith(tag + "/")) for (const path of paths) at.add(path);
      }
      const deep = [...at].sort((a, b) => b.split("/").length - a.split("/").length || order(a, b)), mine = new Map();
      const isTopRow = s => f.model.instances.has(s) || f.model.parts.has(s) || f.model.mates.has(s) || f.model.runs.has(s);
      for (const path of deep) {
        const m = modules.get(path), rel = JSON.stringify(inside(key, path, m.key)), theirs = own ? reportOf(m, path).get(rel) : all.every(s => !s.includes("/") && !isTopRow(s) || s.startsWith(path + "/")) && finding;
        if (!theirs || theirs.reason !== finding.reason || mine.size && !(mine.get("key") === m.key && mine.get("rel") === rel && (!own || mine.get("theirs").text === theirs.text))) continue;
        if (!mine.size) mine.set("key", m.key).set("rel", rel).set("paths", []).set("theirs", theirs).set("m", m);
        mine.get("paths").push(path);
      }
      if (!mine.size) { out.push(finding); continue; }
      const m = mine.get("m"), firstPath = mine.get("paths")[0], spot = f.model.places.get(firstPath), {project, name: at0} = spot, rel = JSON.parse(mine.get("rel"));
      const theirs = mine.get("theirs"), text = own ? theirs.text : finding.text.replaceAll(at0 + " › ", "");
      const id = JSON.stringify(["in", project, {r: finding.reason ?? null, t: text}, ...rel]), known = told.get(id);
      let carried = own ? theirs.carried : finding.carried;
      if (!own && !carried && m.design?.waivers?.list?.length && G.WaffleAssemblyFindings) {
        const relRaw = {...finding, key: JSON.stringify(rel), text, ends: (finding.ends || []).map(e => stripMeta(e, firstPath, m.key)), meta: stripMeta(finding.meta || {}, firstPath, m.key)};
        carried = G.WaffleAssemblyFindings.carriedMap(m.design, moduleLabelOf(m, spot), [relRaw]).get(relRaw.key);
      }
      if (known) {
        for (const p of mine.get("paths")) if (!known.places.includes(p)) known.places.push(p);
        if (!carried) delete known.carried;
        continue;
      }
      const relAnchor = strings(rel.slice(1)).find(s => s.length > 0) || finding.kind;
      const meta = {...(own && theirs.meta ? theirs.meta : stripMeta(finding.meta || {}, firstPath, m.key)), relAnchor};
      const next = {...finding, severity: own ? theirs.severity : finding.severity, key: id, stableKey: JSON.stringify(["in", project, ...rel]), text,
        owner: {project, name: m.title, path: firstPath}, places: mine.get("paths"), meta, ...(carried && {carried})};
      told.set(id, next); out.push(next);
    }
    for (const x of told.values()) { x.places.sort(order); x.owner.path = x.places[0]; x.text = x.owner.name + ": " + x.text + (x.places.length > 1 ? " At " + x.places.length + " places." : ""); }
    return out;
  }
  // What the tree itself says: rows and children that cannot be read, revisions, and what a variant leaves out.
  function treeFindings(view, say, whole) {
    const {sources, problems, missing, faces, places, links, loose, wrong, top, instances, flat: f} = view, here = f.variant ? " in " + f.variant.name : "";
    for (const p of problems) say("row-unreadable", "Error", [p.id], p.text, [], {reason: p.reason});
    for (const m of missing) say("child-unavailable", "Error", [m.source, ...(m.instance ? [m.instance] : [])], m.text, [], {reason: m.reason});
    for (const w of wrong) say("variant-choice", "Error", [w.id], w.text);
    const states = [...sources.values()].map(s => sourceState(s, view));
    let unread = problems.length + missing.length + wrong.length;
    for (const {source, letter, status, newer} of states) {
      const {name, project, revision, supply} = sources.get(source), own = faces.get(source)?.own, root = revision === "working" ? "working" : revision.root;
      if (status === "unused" && whole) say("source-unused", "Hint", [source], name + (revision !== "working" && [...sources.values()].some(o => o.id !== source && o.project.id === project.id) ? " Rev " + revision.letter : "") + " is not installed anywhere in this product.", [], {meta: {rowId: source, root}});
      if (own) for (const p of own.problems.filter(p => p.key.startsWith("interface."))) { unread++; say("row-unreadable", "Error", [source, p.id], name + ": " + p.text, [], {reason: p.reason}); }
      const activePlaces = [...places.values()].filter(p => p.source === source);
      const supplied = !!supply || (activePlaces.length > 0 && activePlaces.every(p => p.enclosed));
      if (!supplied) {
        if (status === "obsolete") say("child-obsolete", "Hint", [source], name + " Rev " + letter + " is obsolete.", [], {meta: {source, root}});
        else if (!["unused", "unavailable", "released"].includes(status)) say("child-unreleased", "Hint", [source], status === "working" ? name + " uses the working design, not a revision." : name + " Rev " + letter + " is not released: " + G.WaffleRevisionStore.statusLabel(status) + ".", [], {meta: {source, root}});
      }
      if (newer && !supplied) say("child-newer", "Hint", [source], name + " Rev " + newer.letter + " is released. This product uses Rev " + letter + ".", [], {values: [letter, newer.letter], meta: {source, root}});
    }
    for (const {path, name, because, ends} of loose) {
      const many = because.includes(", "), free = ends === 0 ? "with no board at either end" : "with one end free";
      say("cable-loose", "Warning", [path], name + " is installed" + here + ", but " + because + (many ? " are" : " is") + " not. Leave out " + name.split(" › ").at(-1) + " too, or it is made " + free + ".", [], {meta: {path, because}});
    }
    // One project at two revisions, and two designs under one letter. Both belong to the innermost product that has all of its places.
    const uses = new Map(), known = p => p.revision === "working" ? "the working design" : "Rev " + p.revision.letter;
    for (const p of places.values()) add(uses, JSON.stringify([p.project, p.pcb]), () => []).push(p);
    for (const list of uses.values()) {
      const by = new Map(), [{project, pcb, title}] = list, steps = list.map(p => p.path.split("/").slice(0, -1));
      for (const p of list) add(by, p.key, () => []).push(p);
      if (by.size < 2) continue;
      const shared = steps[0].filter((_, i) => steps.every(s => steps[0].slice(0, i + 1).every((v, k) => s[k] === v))), id = [...shared, project].join("/"), at = [...by.values()].map(ps => known(ps[0]) + " at " + someOf(ps.map(p => p.name)));
      const letters = [...by.values()].map(ps => ps[0].revision.letter).filter(l => l !== undefined);
      const splitPlaces = list.map(p => ({path: p.path, source: p.source, root: p.revision === "working" ? "working" : p.revision.root, letter: p.revision === "working" ? "working" : p.revision.letter}));
      if (new Set(letters).size < letters.length) say("two-designs", "Warning", [id, pcb], title + " has two different designs under one revision letter in this product: " + at.join(", ") + ".", [], {values: letters, meta: {splitPlaces}});
      else say("two-revisions", "Hint", [id, pcb], "Two revisions of " + title + " are in this product: " + at.join(", ") + ".", [], {values: letters, meta: {splitPlaces}});
    }
    if (loose.length || view.left.length) apart(view, (group, main) => say("board-apart", "Warning", group, someOf(group.map(id => instances.get(id).name)) + (group.length > 1 ? " are" : " is") + " installed" + here + ", but nothing connects " + (group.length > 1 ? "them" : "it") + " to " + (main ?? "the rest") + ".", group.map(instance => ({instance})), {meta: {group}}));
    const live = A.variants.list(f.product), liveSet = new Set(live.map(v => v.id)), strays = Rows.strays(top, liveSet);
    if (strays.length) say("variant-left", "Hint", strays.map(r => r.id), someOf(strays.map(r => r.name)) + (strays.length > 1 ? " have" : " has") + " choices for a variant that was deleted. They count for nothing.", [], {meta: {strays: strays.map(r => ({id: r.id, missing: Object.keys(r.choices ?? {}).filter(v => !liveSet.has(v)).sort(order)}))}});
    const chosen = v => [top.instances, top.mates, top.runs, top.parts].some(m => [...m.values()].some(r => Object.hasOwn(r.choices ?? {}, v.id))) || Object.keys(v.parts ?? {}).length;
    if (top.instances.size) for (const v of live) if (!chosen(v)) say("variant-same", "Hint", [v.id], v.name + " is the same as the base design.", [], {meta: {variantId: v.id}});
    return {states, unread};
  }
  const someOf = (list, limit = 6) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : "");
  // The boards that hang together when everything is installed, and do not as this variant has it: tell(their paths) for all but the largest group.
  function apart({links, instances}, tell) {
    const full = G.WaffleGeometry.keyedUnionFind(), now = G.WaffleGeometry.keyedUnionFind(), groups = new Map();
    const join = (set, [first, ...rest]) => { for (const other of rest) set.join(first, other); };
    for (const {ends, on} of links) { join(full, ends); join(now, on); }
    for (const id of instances.keys()) add(add(groups, full.root(id), () => new Map()), now.root(id), () => []).push(id);
    for (const parts of groups.values()) if (parts.size > 1) {
      const [main, ...others] = [...parts.values()].sort((a, b) => b.length - a.length || order(a[0], b[0]));
      for (const group of others) tell(group, main.length > 1 ? null : instances.get(main[0]).name);
    }
  }
  function checkMateSupplies(mate, mateWires, instances, label, say, directSupplyPairs) {
    if (!mateWires.length) return;
    const wireNets = mateWires.map(({a, b}) => [a.net, b.net]), clashes = [], crossed = [];
    for (const {a, b} of mateWires) {
      const res = ERC.supplies(a.net, b.net, wireNets);
      if (res?.kind === "clash") { clashes.push({a, b}); directSupplyPairs.add(supplyPairKey(a.instance, a.net, b.instance, b.net)); }
      else if (res?.kind === "crossed") crossed.push({a, b, res});
    }
    const fmt = e => label(e) + " (" + e.net + ")";
    const pairKey = ({a, b}) => [[a.instance, a.contact || a.terminal || "", a.net], [b.instance, b.contact || b.terminal || "", b.net]];
    if (clashes.length) {
      const [{a, b}] = clashes;
      say("supply", "Error", [mate.id, "clash"], mate.name + " joins " + fmt(a) + " to " + fmt(b) + (clashes.length > 1 ? ", and " + (clashes.length - 1) + " more like it" : "") + ". These supplies must not meet.",
        clashes.slice(0, 10).flatMap(c => [c.a, c.b]), {reason: "clash", meta: {mate: mate.id, pairs: clashes.map(pairKey)}});
    } else if (crossed.length) {
      const [{a, b, res}] = crossed, supEnd = res.supplySide === 0 ? a : b, sigEnd = res.supplySide === 0 ? b : a;
      const otherBoard = instances.get(sigEnd.instance)?.name ?? "the other board";
      say("supply", "Warning", [mate.id, "crossed"], mate.name + " joins " + fmt(supEnd) + " to " + fmt(sigEnd) + (crossed.length > 1 ? ", and " + (crossed.length - 1) + " more like it" : "") + ". " + res.supply + " of " + otherBoard + " is unpaired on another wire.",
        crossed.slice(0, 10).flatMap(c => [c.a, c.b]), {reason: "crossed", meta: {mate: mate.id, pairs: crossed.map(pairKey)}});
    }
  }
  function checkNetSupplies(members, instances, say, directSupplyPairs) {
    const directlyClashed = m => members.some(other => other !== m && directSupplyPairs.has(supplyPairKey(m.instance, m.net, other.instance, other.net)));
    const clashes = [];
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const a = members[i], b = members[j];
      if (a.instance === b.instance && (a.net === b.net || directlyClashed(a) || directlyClashed(b))) continue;
      if (directSupplyPairs.has(supplyPairKey(a.instance, a.net, b.instance, b.net))) continue;
      if (ERC.supplies(a.net, b.net, false)?.kind === "clash") clashes.push([a, b]);
    }
    if (!clashes.length) return;
    const [[a, b]] = clashes, mediator = members.find(m => m.instance !== a.instance && m.instance !== b.instance);
    const seenInst = new Map(), ends = [];
    for (const [x, y] of clashes) for (const m of [x, y]) {
      const k = m.instance + "\0" + m.net;
      if (!seenInst.has(k)) { seenInst.set(k, {instance: m.instance, id: m.net}); ends.push(...m.ends); }
    }
    const idParts = [...seenInst.values()].sort((x, y) => order(x.instance, y.instance) || order(x.id, y.id)).flatMap(x => [x.instance, x.id]);
    const pairs = clashes.map(([x, y]) => [[x.instance, "", x.net], [y.instance, "", y.net]].sort((p, q) => order(p[0], q[0]) || order(p[2], q[2])));
    say("supply", "Error", ["net", ...idParts], "Joined net connects " + instances.get(a.instance).name + " (" + a.net + ") to " + instances.get(b.instance).name + " (" + b.net + ")" +
      (mediator ? " through " + instances.get(mediator.instance).name + " (" + mediator.net + ")" : "") + (clashes.length > 1 ? ", and " + (clashes.length - 1) + " more like it" : "") + ". These supplies must not meet.",
      ends.slice(0, 20), {reason: "clash", meta: {instances: [...seenInst.values()], pairs}});
  }
  // W3: A plated through-hole pin (side "Multi") may touch up to 2 boards (1 per side, verified in 3D by
  // assembly-fit.js checkThroughHoleSides); a surface land allows 1; 3+ touches or duplicate partner touches emit contact-twice.
  function checkDirectTwice(view, direct, say, label) {
    for (const entries of direct.values()) {
      if (entries.length <= 1) continue;
      const end0 = entries[0].end, through = end0.side === "Multi";
      if (through && entries.length === 2 && entries[0].mate !== entries[1].mate && entries[0].other.instance !== entries[1].other.instance) continue;
      const mateIds = [...new Set(entries.map(e => e.mate))].sort(order), allEnds = [end0, ...entries.map(e => e.other)];
      const participants = entries.map(e => [e.mate, e.other.instance, e.other.contact || e.other.object || ""]).sort((a, b) => order(a[0], b[0]) || order(a[1], b[1]) || order(a[2], b[2]));
      const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
      say("contact-twice", "Error", [end0.instance, end0.contact], label(end0) + " touches " + count(entries.length, "contact") + " at once.", allEnds, {meta: {rows: mateIds, participants}});
    }
  }
  // W6: Respect "stays empty" on instance/choices (and parent modules), group unmated contact-open to ONE finding per connector
  // stating "<partnered> of <total> contacts have a partner", and downgrade contacts that the partner does not have to a Hint.
  function checkUnmated(view, mated, partners, say) {
    const {instances, selected, faces, free, empty, published, flat: f} = view, alone = new Map(), faceStats = new Map();
    const isEmptyFace = (inst, face) => {
      const list = instances.get(inst)?.empty;
      return Array.isArray(list) && (list.includes(face.id) || list.includes(face.name)) || empty.has(inst + " " + face.id) || empty.has(inst + " " + face.name);
    };
    const isEmptyContact = (inst, face, cid) => isEmptyFace(inst, face) || empty.has(inst + " " + cid);
    const faceLabel = (inst, face) => {
      const row = instances.get(inst), mine = faces.get(row?.source)?.mine;
      return [(row ?? view.places.get(inst))?.name || "A removed board", mine?.size > 1 && face.name].filter(Boolean).join(" ");
    };
    for (const instance of selected.keys()) for (const face of faces.get(instances.get(instance).source).mine.values()) {
      let unmated = 0;
      for (const c of face.contacts) {
        const pad = padOf({instance, object: c.ownerId, terminal: c.terminal});
        if (!mated.has(pad) && !published.has(instance + " " + c.id) && !isEmptyContact(instance, face, c.id)) unmated++;
      }
      faceStats.set(instance + " " + face.id, {total: face.contacts.length, unmated});
    }
    for (const instance of selected.keys()) {
      const seenPads = new Set();
      for (const face of faces.get(instances.get(instance).source).mine.values()) {
        if (!face.contacts.length || isEmptyFace(instance, face)) continue;
        const total = face.contacts.length, openReq = [], openOpt = [];
        let partnered = 0, fresh = false;
        for (const c of face.contacts) {
          const pad = padOf({instance, object: c.ownerId, terminal: c.terminal});
          if (mated.has(pad) || published.has(instance + " " + c.id)) { partnered++; continue; }
          if (isEmptyContact(instance, face, c.id)) continue;
          const why = free.get(instance + " " + c.id) ?? free.get(instance + " " + face.id + " *");
          if (why?.board) {
            if (c.required === true && !seenPads.has(pad)) { seenPads.add(pad); add(alone, JSON.stringify([instance, why.path]), () => ({instance, why, ends: []})).ends.push(view.contact(instance, c.id, face.id).end); }
            continue;
          }
          if (!seenPads.has(pad)) { seenPads.add(pad); fresh = true; }
          const entry = {c, info: view.contact(instance, c.id, face.id), why};
          if (c.required === true) openReq.push(entry); else openOpt.push(entry);
        }
        if (!fresh) continue;
        const openAll = [...openReq, ...openOpt];
        if (!openAll.length) continue;
        const conn = faceLabel(instance, face), counts = partnered + " of " + (total === 1 ? "1 contact has a partner." : total + " contacts have a partner.");
        if (partnered === 0) {
          if (!openReq.length) continue;
          const whyNames = [...new Set(openReq.map(x => x.why?.name).filter(Boolean))], whyPath = openReq.find(x => x.why)?.why?.path;
          const tail = whyNames.length ? " " + whyNames.join(", ") + (whyNames.length > 1 ? " are" : " is") + " not installed" + (f.variant ? " in " + f.variant.name : "") + "." : "";
          say("contact-open", "Error", [instance, face.id], conn + ": " + counts + tail, openReq.slice(0, 20).map(x => x.info.end),
            {reason: "unmated", ...(whyPath && {values: [whyPath]}), meta: {instance, face: face.id, partnered: 0, total, open: openReq.map(x => x.c.id).sort(order),
              states: openReq.slice(0, 20).map(({info}) => ({net: info.end.net ?? "", role: info.end.role ?? "", fitted: !!info.end.fitted, covered: !!info.covered}))}});
        } else {
          const pKeys = partners.get(instance + " " + face.id), partnerHasUnmated = pKeys && [...pKeys].some(k => (faceStats.get(k)?.unmated || 0) > 0);
          const isError = openReq.length > 0 && partnerHasUnmated, list = isError ? openReq : openAll;
          say("contact-open", isError ? "Error" : "Hint", [instance, face.id], conn + ": " + counts, list.slice(0, 20).map(x => x.info.end),
            {reason: "unmated", meta: {instance, face: face.id, partnered, total, open: list.map(x => x.c.id).sort(order),
              states: list.slice(0, 20).map(({info}) => ({net: info.end.net ?? "", role: info.end.role ?? "", fitted: !!info.end.fitted, covered: !!info.covered}))}});
        }
      }
    }
    for (const {instance, why, ends} of alone.values()) say("end-free", "Warning", [instance, why.path], (ends.length > 1 ? ends.length + " required contacts of " : "A required contact of ") + instances.get(instance).name + (ends.length > 1 ? " are" : " is") + " free" +
      (f.variant ? " in " + f.variant.name : "") + ", because " + why.name + " is not installed.", ends, {meta: {instance, missingPath: why.path}});
  }
  function collectNotChecked(view, notChecked) {
    return notChecked;
  }
  function reported(view) {
    const {instances, mates, problems, faces} = view;
    const rows = [], findings = [], notChecked = [], mated = new Set(), direct = new Map(), wired = new Map(), partners = new Map(), joined = G.WaffleGeometry.keyedUnionFind(), sound = new Map(), directSupplyPairs = new Set();
    const say = (kind, severity, ids, text, ends = [], more) => findings.push({key: JSON.stringify([kind, ...ids]), kind, severity, text, ends, ...more});
    const label = end => {
      if (end.as) return [view.places.get(end.as.instance)?.name, end.as.connector, end.as.name].filter(Boolean).join(" ");
      const row = instances.get(end.instance), mine = faces.get(row?.source)?.mine;
      return [(row ?? view.places.get(end.instance))?.name || "A removed board", mine?.size > 1 && mine.get(end.interface)?.name, end.name || "contact"].filter(Boolean).join(" ");
    };
    const whole = problems.every(p => p.reason === "orphan"), said = treeFindings(view, say, whole);
    let {unread} = said;

    for (const mate of mates.values()) {
      add(partners, mate.from[0] + " " + mate.from[1], () => new Set()).add(mate.to[0] + " " + mate.to[1]);
      add(partners, mate.to[0] + " " + mate.to[1], () => new Set()).add(mate.from[0] + " " + mate.from[1]);
      const mateWires = [];
      for (const {from, to, via} of mate.pins) {
        const pair = [view.contact(mate.from[0], from, mate.from[1]), view.contact(mate.to[0], to, mate.to[1])], ends = pair.map(c => c.end), ids = [mate.id, from, to];
        const row = {mate: mate.id, from: ends[0], to: ends[1], state: "joined", ...(via !== undefined && {via})};
        rows.push(row);
        ends.forEach((end, idx) => {
          mated.add(padOf(end));
          if (!mate.harness) add(direct, padOf(end), () => []).push({mate: mate.id, end, other: ends[1 - idx]});
        });
        add(wired, ends.map(padOf).sort(order).join(), () => []).push({mate, ends});
        const lost = pair.filter(c => c.found in LOST);
        if (lost.length) {
          Object.assign(row, {state: "open", reason: "missing"});
          say("contact-missing", "Error", ids, mate.name + ": " + lost.map(c => label(c.end) + " " + LOST[c.found]).join(", and ") + ".", ends, {reason: lost[0].found, meta: {mate: mate.id, surviving: pair.filter(c => c.found !== "instance").map(c => c.end)}});
        }
        if (pair.some(c => c.found !== "yes")) { if (!lost.length) row.state = "unknown"; continue; }
        const [a, b] = ends, bad = pair.filter(lack), roleBad = a.role && b.role && plainRole(a.role) !== plainRole(b.role);
        if (roleBad) say("role-mismatch", "Error", ids, mate.name + ": " + label(a) + " is " + a.role + ", but " + label(b) + " is " + b.role + ".", ends, {values: [a.role, b.role], meta: {mate: mate.id}});
        if (bad.length) {
          Object.assign(row, {state: "open", reason: lack(bad[0])});
          if (a.required || b.required) say("contact-open", "Error", ids, mate.name + ": " + label(a) + " to " + label(b) + " is open. " +
            bad.map(c => label(c.end) + " " + LACK[lack(c)]).join(", and ") + ".", ends, {reason: row.reason, meta: {mate: mate.id, states: pair.map(c => ({net: c.end.net ?? "", role: c.end.role ?? "", fitted: !!c.end.fitted, covered: !!c.covered}))}});
          continue;
        }
        for (const end of ends) add(add(sound, end.instance, () => new Map()), end.net, () => new Map()).set(end.contact, end);
        if (via === undefined) {
          joined.join(place(a.instance, a.net), place(b.instance, b.net));
          if (!roleBad) mateWires.push({a, b});
          else if (ERC.supplies(a.net, b.net, false)?.kind === "clash") directSupplyPairs.add(supplyPairKey(a.instance, a.net, b.instance, b.net));
        }
        else row.state = "through";
      }
      checkMateSupplies(mate, mateWires, instances, label, say, directSupplyPairs);
    }

    const flat = Cable.report(view, {say, label, joined, sound, mated, direct, place, padOf, lack, add, LACK, LOST, directSupplyPairs, supplyPairKey, notChecked});
    for (const c of flat.cables) {
      const plugged = c.plugs.filter(p => p.instance && p.interface);
      for (const a of plugged) for (const b of plugged) if (a !== b) add(partners, a.instance + " " + a.interface, () => new Set()).add(b.instance + " " + b.interface);
    }
    unread += flat.unread;
    checkDirectTwice(view, direct, say, label);
    for (const same of wired.values()) if (same.length > 1 && same.some(w => w.mate.harness)) {
      const [{ends}] = same, mateIds = same.map(w => w.mate.id);
      const participants = same.map(w => [w.mate.id, w.ends[0].instance, w.ends[0].contact || "", w.ends[1].instance, w.ends[1].contact || ""]).sort((a, b) => order(a[0], b[0]));
      say("contact-twice", "Error", [...mateIds, ...ends.map(e => e.contact)], label(ends[0]) + " and " + label(ends[1]) + " are connected " + same.length + " times, by " + same.map(w => w.mate.name).join(" and ") + ".", ends, {meta: {rows: mateIds, participants}});
    }
    if (whole) checkUnmated(view, mated, partners, say);
    collectNotChecked(view, notChecked);

    const groups = new Map(), matrices = new Map(), matrixOf = owner => add(matrices, owner, () => ERC.settings(owner).matrix);
    for (const instance of [...sound.keys()].sort(order)) for (const net of [...sound.get(instance).keys()].sort(order))
      add(groups, joined.root(place(instance, net)), () => []).push({instance, net, ends: [...sound.get(instance).get(net).values()].sort((a, b) => order(a.contact, b.contact))});
    const nets = [...groups.values()];
    for (const members of nets) {
      const apart = new Map();
      for (const m of members) add(apart, m.instance, () => []).push(m);
      for (const [instance, own] of apart) if (own.length > 1) say("nets-joined", "Warning", [instance, ...own.map(m => m.net)],
        instances.get(instance).name + " keeps " + own.map(m => m.net).join(" and ") + " apart, but the connections of this product join them.", own.flatMap(m => m.ends), {values: own.map(m => m.net), meta: {instance}});
      if (apart.size > 1) {
        checkNetSupplies(members, instances, say, directSupplyPairs);
        const clash = pinClashesOf(members, view, matrixOf);
        if (clash) say("pin-conflict", clash.severity, clash.ends.flatMap(e => [e.instance, e.object, e.terminal]), "These pins are on one net: " +
          clash.ends.slice(0, 6).map(e => instances.get(e.instance).name + " " + e.ref + "." + e.terminal + " (" + e.type + ")").join(", ") + (clash.ends.length > 6 ? " and " + (clash.ends.length - 6) + " more" : "") + ".", clash.ends);
      }
    }
    return {complete: !unread, sources: said.states, rows, wires: flat.wires, cables: flat.cables, ...(notChecked.length && {notChecked}), nets: nets.map(members => ({members: members.map(({instance, net, ends}) => ({instance, net, contacts: ends.map(e => e.contact).filter(c => c !== undefined)}))})), findings};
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
  // instance may be a product inside, with a contact that it publishes.
  function trace({rows, wires, nets, modules = []}, where, id) {
    const [instance, contact] = modules.find(m => m.instance === where)?.interfaces.flatMap(f => f.contacts).find(c => c.id === id)?.on ?? [where, id];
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
  // Each works on a draft of the rows: {product, children, rows, shown, any(id), view(variant?), own(pcb), put(prefix, row, id?), drop(key), note(text)} and returns the undo label.
  const copy = v => JSON.parse(JSON.stringify(v));
  const need = (map, id, what) => map.get(id) || fail("There is no " + what + " " + id + " in this product.");
  const known = (draft, [instance]) => need(draft.rows.instances, instance, "installed board").name;
  // What a variant chose for a row, changed in one place: values are set, clear takes fields away. Nothing left: as in the base design.
  function withChoice({choices = {}, ...row}, variant, change) {
    const {[variant]: old, ...rest} = choices, next = change(old ?? {}), all = next && Object.keys(next).length ? {...rest, [variant]: next} : rest;
    return {...row, ...(Object.keys(all).length && {choices: all})};
  }
  // The source row for a board at a revision: the one already there, or a new one. A copy of a folder keeps its project ID,
  // so the saved design of another folder is another source. A stored revision is the same in every folder that has it:
  // its row stays, and takes the new path when nothing can be read at its own.
  function sourceFor(draft, {name, project, pcb, revision, supply, bought}) {
    const at = r => r === "working" ? r : r.id + " " + r.root, path = s => s.project.path || "", child = s => draft.children.get(Tree.keyOf(s)), reads = s => !child(s) || !refused(s, child(s));
    const found = [...draft.rows.sources.values()].filter(s => s.project.id === project.id && s.pcb === pcb && at(s.revision) === at(revision) && (s.supply ?? null) === (supply ?? null) && same(s.bought ?? null, bought ?? null));
    const sameRow = found.find(s => path(s) === (project.path || "")) ?? (revision === "working" ? undefined : found.find(reads) ?? found[0]);
    if (!sameRow) return draft.put("assembly", {type: "source", name, project, pcb, revision, ...(supply !== undefined && {supply}), ...(bought !== undefined && {bought})});
    if (project.path && path(sameRow) !== project.path && !reads(sameRow)) draft.put("assembly", {...sameRow, project: {...sameRow.project, path: project.path}}, sameRow.id);
    return sameRow.id;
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
    add_board(draft, {name, project, pcb, revision, variant, supply, bought, empty}) {
      if (project?.id === draft.product.id) fail("A product cannot contain itself.");
      if (variant === undefined) fail("Choose a variant for " + name + ", or the base design.");
      draft.put("assembly", {type: "instance", name, source: sourceFor(draft, {name: project?.name ?? name, project: {id: project?.id, path: project?.path ?? ""}, pcb, revision, supply, bought}), variant, ...(empty !== undefined && {empty})});
      return "add board";
    },
    // What has no board: a mains lead, screws, label, or placed loose part (interposer, busbar, bullet, magnet).
    add_part(draft, {name, quantity = 1, part, installed, on, pose, thickness, body}) {
      draft.put("assembly", {type: "part", name, quantity, part, ...(installed === false && {installed}), ...(on !== undefined && {on}), ...(pose !== undefined && {pose}), ...(thickness !== undefined && {thickness}), ...(body !== undefined && {body})});
      return "add " + name;
    },
    // What one variant has for a row (null: the base design itself). values: installed, and variant, source or revision of a board, cable of an
    // installed cable (an ID, or the fields of a new one with the ends that are plugged), harness of a lead, quantity and part of a loose part. Without values the row is as in the base design again; clear
    // does that for the fields it names. A value counts as it stands, also when the base design has the same.
    choose(draft, {id, variant, values, clear = []}) {
      const row = draft.any(id), {revision, ...set} = values ?? {}, takes = {instance: ["installed", "variant", "source", "empty", "pose"], mate: ["installed", "harness"], run: ["installed", "cable"], part: ["installed", "quantity", "part", "on", "pose", "thickness", "body"]}[row.type] ?? fail(row.name + " is the same in every variant.");
      const chosen = variant === null ? null : A.variants.find(draft.product, {id: variant}) ?? fail("There is no variant " + variant + " in this product.");
      const wrong = [...Object.keys(set), ...clear].find(k => !takes.includes(k));
      if (wrong) fail(wrong + " cannot be chosen for " + row.name + ". It takes " + takes.join(", ") + ".");
      if (revision !== undefined) { if (row.type !== "instance") fail("Only a board or a product has a revision."); const {id: own, ...source} = need(draft.rows.sources, row.source, "board"); set.source = sourceFor(draft, {...source, revision}); }
      else if (set.source !== undefined) {
        const own = need(draft.rows.sources, row.source, "board"), next = need(draft.rows.sources, set.source, "board");
        if (next.project.id !== own.project.id || next.pcb !== own.pcb) fail(next.name + " is another board than " + own.name + ". Choose a revision of " + own.name + ".");
      }
      const fresh = Rows.plain(set.cable); // the fields of a new cable
      if (fresh) set.cable = Cable.newCable(draft, set.cable, row.plugs, variant);
      if (set.cable !== undefined) { const ends = need(draft.rows.cables, set.cable, "cable").ends.map(e => e.id); if (row.plugs.some(p => !ends.includes(p.id))) fail(draft.rows.cables.get(set.cable).name + " has not the ends that are plugged."); }
      const swept = [row.source, ...Object.values(row.choices ?? {}).map(c => c.source)].filter(Boolean);
      if (chosen) draft.put("assembly", withChoice(row, variant, old => {
        if (!values && !clear.length) return null;
        const next = {...old, ...set};
        for (const k of clear) delete next[k];
        // The wiring that was accepted is that of the cable and the boards it was seen with. A new cable has the ends of the one before it.
        if (set.cable !== undefined && !fresh || clear.includes("cable")) delete next.want;
        return next;
      }), id);
      else {
        const next = {...row, ...set};
        if (next.installed !== false) delete next.installed;
        draft.put("assembly", next, id);
      }
      draft.sweep(swept);
      return (chosen ? "change " + row.name + " in " + chosen.name : "change " + row.name);
    },
    // Fields of one source, instance or connection. null takes a field away, except a variant, where it is the base.
    set(draft, {id, values}) {
      const row = draft.any(id), next = {...row};
      for (const [k, v] of Object.entries(values)) {
        if (["id", "type", "format", "choices"].includes(k)) fail("The " + k + " of a row cannot be changed" + (k === "choices" ? " here. Use choose." : "."));
        if (v === null && k !== "variant") delete next[k]; else next[k] = v;
      }
      if (next.type === "mate") {
        for (const end of [next.from, next.to]) known(draft, end);
        if (next.from[0] === next.to[0]) fail("A board cannot be connected to itself. Splitting one board file into separate pieces is not supported.");
      }
      draft.put("assembly", next, id);
      return "change " + row.name;
    },
    // A board goes with its connections, the position of what stands on it, and a source nobody else uses.
    remove(draft, {id}) {
      const {sources, instances, mates, cables, runs, interfaces, problems} = draft.rows, broken = problems.find(p => p.id === id && p.reason !== "orphan"), users = Rows.users(draft.rows, id).map(u => u.row);
      if (broken) { draft.drop(broken.key); return "remove damaged row"; }
      const names = list => [...new Set(list.map(r => r.name))].join(", ");
      if (interfaces.has(id)) {
        if (users.length) fail(interfaces.get(id).name + " is used by " + names(users) + ". Remove the connection first.");
        draft.drop("interface." + id);
        return "remove interface";
      }
      const row = draft.any(id), gone = new Set(sources.has(id) ? users.filter(i => i.source === id).map(i => i.id) : instances.has(id) ? [id] : []);
      if (cables.has(id) && users.length) fail(row.name + " is used by " + names(users) + ". Remove the installed cables first.");
      const published = [...interfaces.values()].filter(f => f.on && gone.has(f.on[0]));
      if (published.length) fail(row.name + " has the connector " + names(published) + ", which this product publishes. Remove that first.");
      // Another revision that only some variants use: they get that of the base design again.
      if (sources.has(id)) for (const i of users) if (!gone.has(i.id)) draft.put("assembly", Object.keys(i.choices).reduce((r, v) => withChoice(r, v, ({source, ...old}) => source === id ? old : {...old, ...(source && {source})}), i), i.id);
      for (const each of new Set([id, ...gone])) draft.drop("assembly." + each);
      // A board takes its plugs out of the cables. One that joins no two boards any more goes, as a direct connection does.
      const left = new Map(runs);
      left.delete(id);
      for (const r of runs.values()) if (r.plugs.some(p => gone.has(p.on[0]))) {
        const plugs = r.plugs.filter(p => !gone.has(p.on[0])), ends = new Set(plugs.map(p => p.id)), {want, ...rest} = r;
        const kept = Object.keys(r.choices ?? {}).reduce((x, v) => withChoice(x, v, ({want: w, ...old}) => ({...old, ...Cable.trimmed(w, ends)})), rest);
        if (plugs.length > 1) draft.put("assembly", {...kept, plugs, ...Cable.trimmed(want, ends)}, r.id); else { left.delete(r.id); draft.drop("assembly." + r.id); }
      }
      draft.sweep([...runs.values()].filter(r => !left.has(r.id)).flatMap(Cable.cablesOf));
      const mated = [...mates.values()].filter(m => m.id === id || gone.has(m.from[0]) || gone.has(m.to[0])).map(m => m.id), parted = new Set([...mated, ...[...runs.keys()].filter(r => !left.has(r))]);
      for (const mate of mated) draft.drop("assembly." + mate);
      if (gone.size && parted.size) draft.note("Removed with " + row.name + ": " + someOf([...parted].map(r => (mates.get(r) ?? runs.get(r)).name).sort(order)) + ".");
      for (const i of instances.values()) {
        if (gone.has(i.id)) continue;
        let next = i, changed = false;
        if (gone.has(next.pose?.on?.instance)) { const {pose, ...rest} = next; next = rest; changed = true; }
        if (next.choices) for (const v of Object.keys(next.choices)) {
          if (gone.has(next.choices[v]?.pose?.on?.instance)) {
            next = withChoice(next, v, ({pose, ...old}) => old);
            changed = true;
          }
        }
        if (changed) draft.put("assembly", next, i.id);
      }
      for (const p of draft.rows.parts.values()) {
        if (p.id === id) continue;
        let next = p, changed = false;
        if (parted.has(next.on)) { const {on, ...rest} = next; next = rest; changed = true; }
        if (gone.has(next.pose?.on?.instance)) { const {pose, ...rest} = next; next = rest; changed = true; }
        if (next.choices) for (const v of Object.keys(next.choices)) {
          const c = next.choices[v];
          if (parted.has(c.on) || gone.has(c.pose?.on?.instance)) {
            next = withChoice(next, v, old => {
              const out = {...old};
              if (parted.has(out.on)) delete out.on;
              if (gone.has(out.pose?.on?.instance)) delete out.pose;
              return out;
            });
            changed = true;
          }
        }
        if (changed) draft.put("assembly", next, p.id);
      }
      if (instances.has(id)) draft.sweep([row.source, ...Object.values(row.choices ?? {}).map(c => c.source)].filter(Boolean));
      return "remove " + row.name;
    },
    // from, to: [instance, interface]. With id, the connection or the installed cable is replaced, and keeps its name when none is given.
    connect(draft, {id, name, from, to, pins = [], harness, partIsBoard}) {
      const old = id === undefined ? null : Cable.joined(draft, id);
      if (from[0] === to[0]) fail("A board cannot be connected to itself. Splitting one board file into separate pieces is not supported.");
      const ends = [from, to].map(end => known(draft, end)), wires = pins.map(({from, to, via}) => ({from, to, ...(via != null && {via})}));
      // What the variants chose is of the lead, so it stays with one.
      const kept = harness && old ? old.type === "mate" ? {...(old.installed === false && {installed: false}), ...(old.choices && {choices: old.choices})} : Cable.fitted(old) : {};
      draft.put("assembly", newWires(draft, id)({type: "mate", name: name ?? old?.name ?? ends.join(" to "), from, to, pins: wires, ...(partIsBoard !== undefined && {partIsBoard}), ...(harness && {harness}), ...(old?.info && {info: old.info}), ...kept}), id);
      if (old?.type === "run") draft.sweep(Cable.cablesOf(old));
      return id === undefined ? "connect boards" : "change connection";
    },
    // The wires of one connection made again between other interfaces, by contact name. to: [{name, from, to}]
    copy_pairing(draft, {mate, to}) {
      const model = need(draft.rows.mates, mate, "connection"), checked = newWires(draft);
      const names = end => {
        const board = known(draft, end), row = draft.view().connector(end)?.face || fail("The contacts of " + board + " cannot be read.");
        if (new Set(row.contacts.map(c => c.name)).size < row.contacts.length) fail(row.name + " has two contacts with one name.");
        return row;
      };
      const match = (was, now) => {
        const a = new Map(names(was).contacts.map(c => [c.id, c.name])), face = names(now), b = new Map(face.contacts.map(c => [c.name, c.id]));
        return id => b.get(a.get(id)) ?? fail(known(draft, now) + " " + face.name + " has no contact called " + (a.get(id) ?? id) + ".");
      };
      for (const {name, from, to: other} of to) {
        if (from[0] === other[0]) fail("A board cannot be connected to itself. Splitting one board file into separate pieces is not supported.");
        const left = match(model.from, from), right = match(model.to, other);
        draft.put("assembly", checked({...model, name: name ?? names(from).name, from, to: other, pins: model.pins.map(p => ({...p, from: left(p.from), to: right(p.to)}))}));
      }
      return "copy pairing";
    },
    // Another revision for every board of a source, or only for the instances named, which then get a source of their own: in the shown
    // variant, where that chose the source, or else in the base design.
    update_revision(draft, {source, revision, instances}) {
      const row = need(draft.rows.sources, source, "board"), users = [...draft.rows.instances.values()].filter(i => settled(i, draft.shown).source === source), chose = i => i.choices?.[draft.shown]?.source !== undefined;
      for (const id of instances || []) if (!users.some(i => i.id === id)) fail("There is no installed board " + id + " of " + row.name + ".");
      // The uses that are not among the boards as shown: the base design where the shown variant chose, and what other variants chose.
      const others = Rows.users(draft.rows, source).filter(({row: i, variant}) => variant !== (chose(i) ? draft.shown : null)), whole = !instances || instances.length && !others.length && users.every(i => instances.includes(i.id));
      if (whole) draft.put("assembly", {...row, revision}, source);
      else if (instances.length) {
        const {id, ...rest} = row, next = sourceFor(draft, {...rest, revision});
        for (const i of users) if (instances.includes(i.id)) draft.put("assembly", chose(i) ? withChoice(i, draft.shown, old => ({...old, source: next})) : {...i, source: next}, i.id);
      }
      draft.uses(whole ? "Also changed" : "Not changed", others);
      return "change revision of " + row.name;
    },
    place(draft, {instance, pose}) {
      const {pose: old, ...row} = need(draft.rows.instances, instance, "installed board");
      if (pose?.on) { known(draft, [pose.on.instance]); if (pose.on.instance === instance) fail(row.name + " cannot stand on itself."); }
      draft.put("assembly", {...row, ...(pose && {pose})}, instance);
      return "place " + row.name;
    },
    // Contacts and their roles: of a board of this project, or, with project, of a child released without them. on: [instance, interface], a
    // connector of something installed here, for the products that contain this one. All of its contacts, under their names, when none are given.
    publish(draft, {id, name, pcb, project, contacts, on}) {
      if (on) {
        const was = id === undefined ? [] : need(draft.rows.interfaces, id, "interface").contacts, board = known(draft, on), face = draft.view().connector(on)?.face ?? fail("The contacts of " + board + " cannot be read.");
        const list = contacts ?? face.contacts.map(c => ({name: c.name, of: c.id})), lost = list.find(c => !face.contacts.some(x => x.id === c.of));
        if (lost) fail(face.name + " has no contact " + lost.of + ".");
        if (new Set(list.map(c => c.name)).size < list.length) fail("Two contacts have the same name.");
        draft.put("interface", {name, on, contacts: list.map(c => ({id: c.id ?? was.find(w => w.of === c.of)?.id ?? G.WaffleUUID.next(), name: c.name, of: c.of}))}, id);
        return "publish " + name;
      }
      const old = id === undefined ? {} : need(draft.rows.interfaces, id, "interface"), items = project === undefined && draft.product.documents.find(d => d.kind === "pcb" && d.id === pcb)?.items;
      if (project === undefined && !items) fail("There is no board " + pcb + " in this project.");
      if (new Set(contacts.map(c => c.name)).size < contacts.length) fail("Two contacts have the same name.");
      const lost = items && contacts.find(c => !items.some(i => i.id === c.ownerId));
      if (lost) fail(lost.name + " is on an object that is not on this board.");
      const same = [...draft.rows.interfaces.values()].find(f => f.id !== id && f.name === name && f.pcb === pcb && f.project === project && f.contacts.length);
      if (same && contacts.length) fail("There is already an interface called " + name + " on this board.");
      const owners = new Set(contacts.map(c => c.ownerId)), {connectors, ...rest} = old, kept = Array.isArray(connectors) ? connectors.filter(c => owners.has(c?.part) || c?.kind === "joint" && (!items || items.some(i => i.id === c.part))) : [];
      draft.put("interface", {...rest, ...(kept.length && {connectors: kept}), name, pcb, ...(project !== undefined && {project}), contacts: contacts.map(c => ({...c, id: c.id ?? G.WaffleUUID.next()}))}, id);
      return "publish " + name;
    },
    // Board-to-board clearance rule (1-line assembly row with deterministic ID derived from project.id).
    set_clearance(draft, {gap, severity, name, info}) {
      const current = [...draft.rows.clearance.values()][0] || null;
      const id = current?.id ?? Rows.clearanceId(draft.product);
      const nextGap = gap !== undefined ? gap : (current?.gap ?? 1);
      const nextSeverity = severity !== undefined ? severity : (current?.severity ?? "warning");
      const nextName = name !== undefined ? name : (current?.name ?? "Clearance between boards");
      const nextInfo = info === null ? undefined : info !== undefined ? info : current?.info;
      draft.put("assembly", {type: "clearance", name: nextName, gap: nextGap, severity: nextSeverity, ...(nextInfo !== undefined && {info: nextInfo})}, id);
      return "set clearance between boards";
    }
  };
  // What is inside a product is decided in that product. Its rows are not these.
  function within(product, children, args) {
    const paths = v => typeof v === "string" ? /^[0-9a-f-]{36}\//.test(v) ? [v] : [] : v && typeof v === "object" ? Object.values(v).flatMap(paths) : [], [path] = paths(args);
    if (!path) return;
    const {places} = flat(product, children, {variant: null, all: true}).model, p = places.get(path);
    fail(p ? p.name + " is decided in " + p.by.name + ". Open that project to change it." : "There is no installed board " + path + " in this product.");
  }
  // The boards that stand on each other in a ring, by variant and ID: {key: name}. No position follows from such poses.
  function standing({instances}) {
    const found = new Map(), boards = [...instances.values()];
    for (const variant of new Set([null, ...boards.flatMap(i => Object.keys(i.choices ?? {}))])) {
      const under = id => instances.has(id) ? Rows.settled(instances.get(id), variant).pose?.on?.instance : undefined;
      for (const i of boards) {
        const seen = new Set();
        let at = under(i.id);
        while (at !== undefined && at !== i.id && !seen.has(at)) { seen.add(at); at = under(at); }
        if (at === i.id) found.set(variant + " " + i.id, i.name);
      }
    }
    return found;
  }
  // What an edit takes from the variants without being asked to, or the wiring that was accepted, because the changed row cannot have it any more.
  const LOSES = {installed: "installation choice", cable: "cable", harness: "lead", want: "accepted wiring", source: "revision", on: "connection", pose: "position"};
  function dropped(product, was, now, {op, values, clear = []}) {
    if (op === "choose" && !values && !clear.length) return null;
    const asked = [...Object.keys(values ?? {}), ...clear], gone = (who, old, left, keys) => keys.filter(k => old[k] !== undefined && left?.[k] === undefined && !asked.includes(k)).map(k => [k, "the " + (LOSES[k] ?? k) + " of " + who]);
    const lost = [...gone("the base design", was, now, ["installed", "want", "harness"]), ...Object.entries(was.choices ?? {}).flatMap(([v, c]) => { const chosen = A.variants.find(product, {id: v}); return chosen ? gone(chosen.name, c, now.choices?.[v], Object.keys(c)) : []; })];
    return lost.length ? "Dropped from " + was.name + ", because it does not fit any more: " + someOf(lost.map(([, text]) => text)) + "." + (now.type === "run" && lost.some(([k]) => k === "want") ? " Look at the wires and accept them again." : "") : null;
  }
  // One edit: {op, …} with the arguments above. Everything is checked first, then the rows change in place. children is
  // read by copy_pairing, and where a board is added, to see whether its source still reads. shown: the variant in which the caller looks at the
  // boards. An edit reads their contacts as they are there. Returns {keys: the changed row keys, label,
  // notes?: what the user should know of it}.
  function edit(product, {op, ...args}, children = new Map(), shown = null) {
    const before = read(product), next = {...product}, changed = new Set(), notes = [];
    if (!Object.hasOwn(EDITS, op)) fail("There is no assembly edit called " + op + ".");
    if (before.readOnly) fail("Part of this assembly was made by a newer Waffle, so it is read-only here.");
    within(product, children, args);
    // The connectors are read with everything installed, unless what the variant leaves out counts.
    const views = new Map();
    const label = EDITS[op]({
      product, children, rows: before, shown, view: (variant = shown, all = true) => add(views, variant + " " + all, () => open(product, children, {variant, all})),
      own: pcb => boardContacts(product, pcb, null), note: text => notes.push(text),
      // Boards besides the one that was asked for, each in the base design (null) or in a variant.
      uses: (lead, list) => { if (list.length) notes.push(lead + ": " + someOf(list.map(({row, variant}) => row.name + " in " + (variant === null ? "the base design" : A.variants.find(product, {id: variant})?.name ?? "a deleted variant"))) + "."); },
      any: id => before.sources.get(id) || before.instances.get(id) || before.cables.get(id) || before.runs.get(id) || before.parts.get(id) || before.clearance.get(id) || need(before.mates, id, "row"),
      // Sources and cables that nobody uses any more after the edit.
      sweep(ids) { const now = read(next); for (const id of new Set(ids)) if ((now.sources.has(id) || now.cables.has(id)) && !Rows.users(now, id).length) { delete next["assembly." + id]; changed.add("assembly." + id); } },
      put(prefix, {id: own, ...row}, id = G.WaffleUUID.next()) {
        const key = prefix + "." + id;
        next[key] = copy({...row, format: prefix === "interface" ? FACE : ROW});
        changed.add(key);
        return id;
      },
      drop(key) { delete next[key]; changed.add(key); }
    }, args);
    const after = read(next), old = new Set(before.problems.map(p => p.key + p.reason)), wrong = after.problems.find(p => !old.has(p.key + p.reason));
    if (wrong) fail(wrong.text);
    const rings = standing(before), ring = [...standing(after)].find(([key]) => !rings.has(key));
    if (ring) fail(ring[1] + " cannot stand on a board that stands on it.");
    const keys = [...changed].filter(k => k in product !== k in next || !same(product[k], next[k])).sort(order);
    for (const key of keys) { const text = product[key] && next[key] && dropped(product, product[key], next[key], {op, ...args}); if (text) notes.push(text); }
    for (const key of keys) if (next[key] === undefined) delete product[key]; else product[key] = next[key];
    return {keys, label, ...(notes.length && {notes})};
  }
  // Two states of one product as it is shown (a variant, or null for the base design) and in every other way: {complete, changes, added, gone,
  // variants: [{id, name, changes, added, gone}], notes?}, the first as shown, and only those others in which something else changes than there. apply: the
  // edits, on a copy, with what edit gave for each.
  function attempt(product, children, apply, shown = null) {
    const next = {...product};
    const notes = [apply(next)].flat().flatMap(made => made.notes ?? []);
    const each = [null, ...A.variants.list(product)].sort((a, b) => ((b?.id ?? null) === shown) - ((a?.id ?? null) === shown)).map(v => ({id: v?.id ?? null, name: v?.name ?? "Base design", ...compare(report(product, children, {variant: v?.id ?? null}), report(next, children, {variant: v?.id ?? null}))}));
    const [{id, name, complete, ...base}, ...rest] = each, told = ({changes, added, gone}) => canon([changes, added.map(f => f.key), gone.map(f => f.key)]);
    return {complete: each.every(e => e.complete), ...base, variants: rest.filter(e => told(e) !== told(base)).map(({complete: _, ...e}) => e), ...(notes.length && {notes})};
  }
  // The flat cables as they are plugged: [{run, cable, plugs}] of WaffleAssemblyCable.install, with the frame of the cable at each plug.
  function cables(product, children, options, view = open(product, children, options)) { return [...view.runs.values()].filter(r => view.cables.has(r.cable)).map(r => Cable.install(view, r)); }
  // What a flat cable needs to fit a connector of an installed board, and what is proposed for the rest: WaffleAssemblyCable.propose.
  function connector(product, children, end, kind, variant = null) {
    const view = open(product, children, {variant, all: true}), at = view.connector(end);
    if (!at) return null;
    const parts = new Set(at.face.contacts.map(c => c.ownerId)), [part] = parts, pads = parts.size === 1 ? at.chosen.contacts.of(part) : [];
    const finger = (!kind || kind === "ffc") ? Cable.flexFingerInfo(at.chosen, at.face, parts.size === 1 ? part : null, pads) : null;
    if (finger) return Cable.propose(finger.pads, "ffc", {about: finger.bareFree ? {ref: at.face.name, side: finger.side} : {...at.chosen.contacts.part(part), side: finger.side}, stated: [...view.faces.values()].flatMap(f => f.stated)});
    return parts.size === 1 && pads.length ? Cable.propose(pads, kind, {about: at.chosen.contacts.part(part), stated: [...view.faces.values()].flatMap(f => f.stated)}) : null;
  }
  return Object.freeze({ROW, FACE, LIMIT, read, contacts, named, designAt, open, select, report, folded, commonProduct, changes, compare, attempt, trace, cables, connector, edit});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssembly;
