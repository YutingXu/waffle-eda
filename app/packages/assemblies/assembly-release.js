"use strict";
// What a product assembly (assembly.js) is built from, and its release: the parts and boards for a number of products of each
// variant, one PCB job for each bare board to order, the checks that must pass, the files, and the record of the build. All
// of it goes down through the products inside. Children are only read. children is the Map of assembly-tree.js. It throws for what a
// caller asked wrongly and for a release that must not be made. What a file holds comes back as a row, and a total that lacks something says so.
//
//   quantities(product, children, build) -> {complete, builds, own, unplaced, unlisted, boards, parts, harness, cables}
//   plan(product, children, build, options) -> {complete, builds, jobs: [Job]}
//   tables(product, children, {build, date}) -> {connections: [{variant, table}], quantities}, for WaffleBOM.csv, xlsx, html and printable
//   gate(product, children, options)     -> [{id, label, status, summary, overridable, items, more, kind?, variants?, owner?, job?, carried?, incomplete?}],
//                                           for WaffleRelease.blocking. incomplete: something is not in the files as it is on the boards
//   models(product, children, options)   -> [{child, sha256, byteLength, shape?, text?}], the STEP files a release needs and a child
//                                           only refers to: text for what its files hold (WafflePartModels.keep), shape for what its checks measure (learn)
//   release(product, children, options, tell) -> {name, ok, complete, files, edit, record, notes}. complete: no check is incomplete
//   freeze(product, takes, {letter, notes, files, date}) -> the new revision of the product, for frozen in options and for apply. takes: of assembly-tree.js ladder
//   finish(made, {unchanged, write, apply})   what a host does with it, in the only safe order
//   apply(product, edit)                      the one edit of the project: the revisions taken up, its new revision and the record
//
// build: a number of products without variants, or [{variant: id | null, quantity}]. builds: what WaffleAssemblyBuild.buildsOf makes of it.
//   A number of a thing in each of them is in by, in that order. each is the number in one product, null when the builds differ in it.
// Job: {key, child, name, folder, project, pcb, revision, fabrication, jobSet, quantity, by, facts, variants: [{id, name, quantity, by, instances}]}
//   key: the project and its board, so it is the same in the next release. child: the key in children. instances: paths of assembly-tree.js
//   jobSet: the name of the output job set its files are made with. revision: with the letter the child gives it.
// options: {build, date, fit, jobs: {<Job key>: the name of an output job set}, overrides: [{check: <row id>, reason}],
//   freeze, revision, notes, odbEnabled, toolVersion, taken: the names in the folder the release goes to, for a name of its own}.
//   fit: {findings} of assembly-fit.js, or one of each build in a list. Without it the row says "Not checked".
//   freeze: {letter?, notes?, files?} releases the revision of the product with it. frozen: the same, prepared by freeze() before.
// A child may also have {provenance, notes}: the import data its exporters need (WaffleImportSidecars.manufacturingProvenance),
// as for a release of the child itself, and what of it could not be read.
globalThis.WaffleAssemblyRelease = (() => {
  const G = globalThis, A = G.Waffle, S = G.WaffleAssembly, R = G.WaffleRelease, J = G.WaffleOutputJobs, B = G.WaffleBOM, Sheet = G.WaffleCableSheet, Tree = G.WaffleAssemblyTree, Build = G.WaffleAssemblyBuild, Store = G.WaffleRevisionStore, {buildsOf, partsOf} = Build;
  const PRESET = "Generic fab + assembly", REFERENCED = "Children are referenced, not included.";
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0, natural = (a, b) => B.naturalCompare(a, b) || order(a, b);
  const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const nameKey = name => name.normalize("NFC").toLowerCase();
  // A name that is not in taken (a Set of nameKey) yet, with -2, -3 and so on.
  function freeName(base, taken) {
    let name = base;
    for (let n = 2; taken.has(nameKey(name)); n++) name = base + "-" + n;
    taken.add(nameKey(name));
    return name;
  }
  const ownParts = product => product.documents.flatMap(d => d.items || []).filter(i => i.kind === "part").length;
  const total = by => by.reduce((a, b) => a + b, 0), someOf = (list, limit = 5) => list.slice(0, limit).join(", ") + (list.length > limit ? " and " + (list.length - limit) + " more" : "");
  // A number for each build. one: in one product of it.
  const amounts = (builds, one) => ({each: one.every(n => n === one[0]) ? one[0] : null, by: one.map((n, i) => n * builds[i].quantity), quantity: total(one.map((n, i) => n * builds[i].quantity))});
  const revised = ({name, revision}) => name + (revision === "working" ? " (working design)" : " Rev " + revision.letter);

  // ------------------------------------------------------------------ boards to order
  // What an order form asks for first. null: the board has no stored stack-up, so nobody chose it.
  function facts(project, pcb) {
    const board = project.documents.find(d => d.id === pcb), defs = new Map(project.library.map(d => [d.id, d])), T = G.WaffleStackup, stack = T.stored(board);
    const size = board.outline?.length > 2 ? A.bounds(board.outline) : A.docBounds(board, defs), round = v => Math.round(v * 1e4) / 1e4;
    const made = stack && T.regionsResolved(board, defs);
    return {layers: T.copperLayers(board, defs).length, size: size ? [round(size[2] - size[0]), round(size[3] - size[1])] : null,
      // One thickness for each stack of a flexible board.
      thickness: made ? [...new Set(made.flexBoard ? made.regions.map(r => round(r.thickness)) : [round(T.thickness(board, defs))])] : null,
      finish: stack?.layers.find(l => l.type === "Surface Finish")?.material ?? null};
  }
  // One read of the product for each build.
  const readAll = (product, children, builds, options) => builds.map(b => S.select(product, children, {variant: b.id, release: options?.release}));
  // One job for each project, revision, board and fabrication variant, over all builds. Variants that change only what is fitted share it.
  function jobsOf(product, children, build, options = {}) {
    const builds = buildsOf(product, build), reads = readAll(product, children, builds, options), jobs = new Map(), folders = new Set(), zeros = () => builds.map(() => 0);
    reads.forEach(({selected, flat: {model}}, at) => {
      for (const s of selected) {
        const [path] = s.path, spot = model.places.get(path), {source, pcb} = spot, src = model.sources.get(source), {key: child, name} = src, variant = s.variant?.id ?? null;
        if (src.supply === "bought" || src.supply === "none" || spot.enclosed) continue;
        const revision = s.revision ? {id: s.revision.id, root: s.revision.root, letter: s.revision.letter} : "working", fabrication = R.fabricationVariant(s.source, variant && {id: variant})?.id ?? null;
        const job = add(jobs, JSON.stringify([s.owner.id, revision === "working" ? child : revision.root, pcb, fabrication]), () => ({key: s.owner.id + "/" + pcb + (fabrication ? "/" + fabrication : ""), child, name,
          project: s.owner.id, pcb, revision, fabrication, one: zeros(), facts: facts(s.source, pcb), variants: new Map(), design: s.source, owner: s.owner, entry: s.revision, loaded: children.get(child)}));
        const row = add(job.variants, variant, () => ({id: variant, name: s.variant?.name ?? "Base design", one: zeros(), instances: new Set()}));
        row.instances.add(path);
        row.one[at]++;
        job.one[at]++;
      }
    });
    // The older revision of a board keeps the plain key.
    const age = j => j.entry ? j.owner.revisions.indexOf(j.entry) : Infinity, list = [...jobs.values()].sort((a, b) => order(a.key, b.key) || age(a) - age(b) || order(a.child, b.child)), keys = new Set();
    for (const job of list) { if (keys.has(job.key)) job.key = freeName(job.key + "@" + (job.revision.letter ?? "working"), keys); else keys.add(job.key); }
    const unknown = Object.keys(options.jobs || {}).find(key => !list.some(j => j.key === key));
    if (unknown !== undefined) fail("This product orders no board " + unknown + ". Its board orders are " + (list.map(j => j.key + " (" + revised(j) + ")").join(", ") || "none") + ".");
    for (const job of list) {
      job.folder = freeName(J.joinPath(J.safe(job.name + "-" + (job.revision === "working" ? "working" : job.revision.letter)).replace(/\//g, "-")) || "Board", folders);
      job.set = setOf(job, options.jobs?.[job.key], options);
      job.jobSet = job.set.name;
      Object.assign(job, amounts(builds, job.one));
      job.variants = [...job.variants.values()].sort((a, b) => (a.id !== null) - (b.id !== null) || order(a.id, b.id)).map(({one, instances, ...v}) => ({...v, ...amounts(builds, one), instances: [...instances].sort(order)}));
    }
    return {complete: reads.every(({missing, flat: {model}}) => !missing.length && !model.problems.length && !model.wrong.length), builds, jobs: list, reads};
  }
  const shown = ({design, owner, entry, loaded, set, unread, one, ...job}) => job;
  // As release makes them: with the revisions that it takes up.
  function plan(product, children, build, options) {
    const {complete, builds, jobs} = jobsOf(...takenPair(product, children), build, options);
    return {complete, builds, jobs: jobs.map(shown)};
  }

  // ------------------------------------------------------------------ quantities
  // own: parts drawn in the product project itself. They are on no installed board, so nothing here counts them.
  // unplaced: [{child, name, revision, refs}], schematic parts of a child that are on none of its boards. They are not counted either.
  // unlisted: the same for parts on an installed board that its schematic does not have. Without them the quantities are not complete.
  // boards:  [{job, name, revision, variant, each, by, quantity, instances}]
  // parts:   [{comment, footprint, mpn, manufacturer, each, by, quantity, uses: [{instance, refs} | {mate | run | part, quantity}]}], a use with only: [index of a build] when not all have it
  // harness: [{mate, name, wires, each, by, quantity, mates}], one for each lead
  // cables:  [{cable, name, supply, text, length: mm between the outer sockets or tips of one | null, cut: mm of ribbon or FFC in one | null, each, by, quantity, runs}], the flat cables that are installed,
  //          also with one end free. One that is bought ready is a line of parts. The parts of one that is made here are lines too.
  // Host-board component designators suppressed from BOM/quantities because a mate marks partIsBoard (that part IS the mounted child board).
  function suppressedHostRefs(model, on) {
    const out = new Map();
    for (const mate of model.mates.values()) {
      if (!mate.partIsBoard) continue;
      const side = mate.partIsBoard, [hostInst, hostFaceId] = mate[side], s = on.get(hostInst);
      if (!s) continue;
      const face = s.interfaces.find(f => f.id === hostFaceId), doc = s.project.documents.find(d => d.id === s.board);
      if (!face || !doc) continue;
      const pinIds = mate.pins.length ? new Set(mate.pins.map(p => p[side])) : null;
      const owners = new Set(face.contacts.filter(c => c.terminal !== undefined && (!pinIds || pinIds.has(c.id))).map(c => c.ownerId));
      for (const item of doc.items) if (item.kind === "part" && owners.has(item.id) && item.ref) add(out, hostInst, () => new Set()).add(item.ref);
    }
    return out;
  }
  function quantities(product, children, build) { return counted(product, jobsOf(product, children, build)); }
  function counted(product, {complete, builds, jobs, reads}) {
    const lines = new Map(), {clean} = A.partParameters, FIELDS = ["comment", "footprint", "mpn", "manufacturer"], leads = new Map(), flat = cablesOf(reads), zeros = () => builds.map(() => 0);
    const line = (part, apart = null) => { const row = Object.fromEntries(FIELDS.map(k => [k, clean(part[k])])); return add(lines, JSON.stringify([...Object.values(row), apart]), () => ({row, one: zeros(), uses: new Map()})); };
    const use = (l, at, count, what, times) => { const u = add(l.uses, JSON.stringify(what), () => ({...what, ...(times !== undefined && {quantity: times}), on: new Set()})); l.one[at] += count; u.on.add(at); };
    const lost = {unplaced: new Map(), unlisted: new Map()};
    reads.forEach(({selected, designs, flat: {model}}, at) => {
      const on = new Map(selected.map(s => [s.path[0], s])), suppressed = suppressedHostRefs(model, on);
      const spotOf = s => model.places.get(s.path[0]), sourceOf = s => model.sources.get(spotOf(s).source);
      const madeSelected = selected.filter(s => !sourceOf(s)?.supply && !spotOf(s)?.enclosed);
      const boughtSelected = selected.filter(s => sourceOf(s)?.supply === "bought" && !spotOf(s)?.enclosed);
      const placed = madeSelected.map(s => ({id: s.path[0], project: s.owner, revision: s.revision?.id, variant: s.variant?.id ?? null, board: s.board}));
      const bom = placed.length ? G.WaffleRevisions.bom({id: product.id, name: product.name, documents: [], library: []}, {designs, children: s => s.path.length ? [] : placed}) : {lines: [], unplacedOccurrences: [], unlistedOccurrences: []};
      for (const l of bom.lines) {
        const kept = l.occurrences.filter(({path: [instance], ref}) => !suppressed.get(instance)?.has(ref));
        if (!kept.length) continue;
        const row = line(l), refs = new Map();
        for (const {path: [instance], ref} of kept) add(refs, instance, () => []).push(ref);
        for (const [instance, list] of refs) use(row, at, 0, {instance, refs: list});
        row.one[at] += kept.length;
      }
      for (const [kind, list] of [["unplaced", bom.unplacedOccurrences], ["unlisted", bom.unlistedOccurrences]]) for (const o of list) {
        if (suppressed.get(o.path[0])?.has(o.ref)) continue;
        const {owner, revision} = on.get(o.path[0]), {name, key: child} = model.sources.get(model.places.get(o.path[0]).source);
        add(lost[kind], child, () => ({child, name, revision: revision ? {id: revision.id, root: revision.root, letter: revision.letter} : "working", project: owner.id, refs: new Set()})).refs.add(o.ref);
      }
      const addBought = (path, src) => {
        const b = src.bought || {}, part = {comment: b.comment || src.name, footprint: "", mpn: b.mpn || "", manufacturer: b.manufacturer || ""};
        use(line(part, b.mpn ? null : src.id), at, 1, {instance: path}, 1);
      };
      for (const s of boughtSelected) addBought(s.path[0], sourceOf(s));
      for (const spot of model.places.values()) if (spot.product && !spot.enclosed) {
        const src = model.sources.get(spot.source);
        if (src?.supply === "bought") addBought(spot.path, src);
      }
      for (const {id, name, pins, harness} of leadsOf(model)) {
        const lead = add(leads, JSON.stringify([id, harness]), () => ({mate: id, name: harness.name, installed: name, wires: pins.length, one: zeros()}));
        lead.one[at]++;
        for (const part of harness.parts) use(line(part), at, part.quantity, {mate: id}, part.quantity);
      }
      for (const {id, part, quantity} of model.parts.values()) if (!isEnclosed(model, id)) use(line(part ?? {}), at, quantity, {part: id}, quantity);
    });
    for (const {row, one, runs} of flat) {
      const parts = new Map();
      // Without a number nothing says that two cables bought ready are the same.
      for (const part of partsOf(row)) { const l = line(part, row.supply === "ready" && !part.mpn ? row.id : null); parts.set(l, (parts.get(l) ?? 0) + 1); }
      for (const [l, times] of parts) one.forEach((n, at) => { l.one[at] += n * times; for (const [id, {on}] of runs) if (on.has(at)) use(l, at, 0, {run: id}, times); });
    }
    const only = ({on, ...u}) => ({...u, ...(on.size < builds.length && {only: [...on]})});
    const [unplaced, unlisted] = [lost.unplaced, lost.unlisted].map(m => [...m.values()].sort((a, b) => natural(a.name, b.name) || order(a.child, b.child)).map(u => ({...u, refs: [...u.refs].sort(natural)})));
    return {complete: complete && !unlisted.length, builds, own: ownParts(product), unplaced, unlisted,
      boards: jobs.flatMap(j => j.variants.map(v => ({job: j.key, child: j.child, name: j.name, revision: j.revision, variant: v.id === null ? null : {id: v.id, name: v.name}, each: v.each, by: v.by, quantity: v.quantity, instances: v.instances}))),
      parts: [...lines.values()].map(l => ({...l.row, ...amounts(builds, l.one), uses: [...l.uses.values()].map(only)})).sort((a, b) => FIELDS.reduce((d, k) => d || natural(a[k], b[k]), 0)),
      harness: [...leads.values()].map(({one, ...l}) => ({...l, ...amounts(builds, one)})),
      cables: flat.map(({row, one, runs}) => ({cable: row.id, name: row.name, supply: row.supply, text: Sheet.describe(row), length: lengthOf(row), cut: Sheet.cutOf(row), ...amounts(builds, one), runs: [...runs.keys()]}))};
  }
  // Whether a row path sits inside a bought or not-supplied enclosing sub-assembly.
  function isEnclosed(model, path) {
    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) {
      const spot = model.places.get(path.slice(0, i));
      if (spot && (spot.enclosed || model.sources.get(spot.source)?.supply)) return true;
    }
    return false;
  }
  // The leads that are installed, also with one end free (excluding those internal to a bought/none sub-assembly).
  const leadsOf = model => [...model.mates.values(), ...model.loose.filter(l => l.type === "mate").map(l => l.row)].filter(m => m.harness && !isEnclosed(model, m.id));
  // The flat cables that are installed: [{row, one: how many in one product of each build, runs: Map(path -> {name, on})}], by name.
  function cablesOf(reads) {
    const out = new Map();
    reads.forEach(({flat: {model}}, at) => {
      for (const run of [...model.runs.values(), ...model.loose.filter(l => l.type === "run").map(l => l.row)]) if (model.cables.has(run.cable) && !isEnclosed(model, run.id)) {
        const cable = add(out, run.cable, () => ({row: model.cables.get(run.cable), one: reads.map(() => 0), runs: new Map()}));
        cable.one[at]++;
        add(cable.runs, run.id, () => ({name: run.name, on: new Set()})).on.add(at);
      }
    });
    for (const c of out.values()) c.runs = new Map([...c.runs].sort(([a, x], [b, y]) => natural(x.name, y.name) || order(a, b)));
    return [...out.values()].sort((a, b) => natural(a.row.name, b.row.name) || order(a.row.id, b.row.id));
  }
  const lengthOf = ({ends}) => ends.some(e => e.along === undefined) ? null : Math.max(...ends.map(e => e.along)) - Math.min(...ends.map(e => e.along));

  // ------------------------------------------------------------------ tables
  const STATE = {joined: "Connected", through: "Connected through a part", open: "Open", unknown: "Not checked", unused: "Not used"};
  const UNREAD = "a row or a board of this product could not be read.", UNLISTED = "On the board but not in its schematic, and not included.";
  const refsOf = list => [...new Set(list.map(u => revised(u) + ": " + B.compress(u.refs)))].join("; ") + ". ";
  // lacks: what the table does not have, said in its first rows.
  function sheet(product, title, date, lacks, columns, rows) {
    return {title, project: product.name || "Product", source: "Assembly", date: J.dateText(date), created: date.toISOString(), titleBlock: false,
      columns: columns.map(([key, label, numeric = false]) => ({key, label, numeric})),
      rows: [...lacks.map(text => ["Incomplete: " + text]), ...rows]};
  }
  const dateOf = value => { const date = value === undefined ? new Date() : new Date(value); return Number.isFinite(date.getTime()) ? date : fail("Use an ISO 8601 date such as 2026-01-31T12:00:00Z."); };
  function tables(product, children, {build, date}) {
    const at = dateOf(date), chosen = jobsOf(product, children, build), amount = counted(product, chosen);
    return {connections: chosen.reads.map((read, i) => ({variant: chosen.builds[i].id, table: connectionsOf(product, read, S.report(product, children, {variant: chosen.builds[i].id}), chosen.builds, i, at)})), quantities: quantitiesOf(product, chosen, amount, at)};
  }
  function connectionsOf(product, {selected, flat: {model}}, report, builds, which, date) {
    const {instances, mates, runs, places} = model, nameOf = id => (instances.get(id) ?? places.get(id))?.name ?? "Removed board";
    // Each board by the interfaces of its own revision, which may have another name than in another one.
    const faces = new Map(selected.map(s => [s.path[0], new Map(s.interfaces.map(f => [f.id, f]))]));
    const end = e => [nameOf(e.instance), faces.get(e.instance)?.get(e.interface)?.name ?? "", e.name ?? "", e.role ?? "", e.ref === undefined ? "" : e.ref + "." + e.terminal, e.net ?? ""];
    const ENDS = ["board", "connector", "contact", "role", "pin", "net"], heads = side => ENDS.map(k => [side + k, side + " " + k]);
    const wires = report.rows.map(r => [mates.get(r.mate).name, ...end(r.from), mates.get(r.mate).harness?.parts.find(p => p.id === r.via)?.comment ?? "", ...end(r.to), STATE[r.state], r.reason ?? ""]);
    // A conductor of a flat cable has a line for each plug after the first: from the one before it, or from the last one that it does join. The
    // state is that of the two ends of the line. The table has the column of the wires only then.
    const flat = report.wires.length > 0, blank = ENDS.map(() => ""), plugged = new Map(report.cables.map(c => [c.run, c.plugs.map((p, i) => p.instance ? {i, id: p.end} : null).filter(Boolean)]));
    if (flat) for (const row of wires) row.splice(1, 0, "");
    for (const w of report.wires) {
      const runRow = runs.get(w.run), cableRow = model.cables.get(runRow.cable), tableWire = cableRow?.kind === "table" ? cableRow.wires?.[w.wire - 1] : null;
      const entries = plugged.get(w.run), at = (tableWire ? entries.filter(e => Object.hasOwn(tableWire, e.id)) : entries).map(e => e.i);
      const told = w.state === "joined" || w.state === "open", cells = i => w.ends[i] ? end(w.ends[i]) : blank;
      at.slice(1).forEach((to, k) => {
        const from = (told ? at.slice(0, k + 1).findLast(i => !w.lacks[i]) : undefined) ?? at[k], why = told ? w.lacks[from] ?? w.lacks[to] : w.reason ?? null;
        wires.push([runRow.name, w.wire, ...cells(from), "", ...cells(to), STATE[told ? why ? "open" : "joined" : w.state], why ?? ""]);
      });
    }
    return sheet(product, "Connections" + (builds.length > 1 || builds[which].id !== null ? ", " + builds[which].name : ""), date, report.complete ? [] : [UNREAD], [["connection", "Connection"], ...(flat ? [["wire", "Wire", true]] : []), ...heads("From"), ["via", "Through"], ...heads("To"), ["state", "State"], ["reason", "Reason"]],
      wires.map((row, i) => [row, i]).sort(([a, i], [b, j]) => natural(a[0], b[0]) || i - j).map(([row]) => row));
  }
  // One column for each build, headed "Europe × 10", when there is more than one.
  function quantitiesOf(product, {reads, complete, builds}, amount, date) {
    const names = new Map(reads.flatMap(({flat: {model: m}}) => [...m.places.values(), ...m.mates.values(), ...m.runs.values(), ...m.parts.values(), ...m.loose.map(l => ({...l, id: l.path}))].map(r => [r.path ?? r.id, r.name]))), nameOf = id => names.get(id) ?? "Removed board";
    const only = u => u.only ? " (" + u.only.map(i => builds[i].name).join(", ") + ")" : "", several = builds.length > 1, count = l => several ? [...l.by, l.quantity] : [l.each, l.quantity], installed = list => list.map(nameOf).sort(natural).join("; ");
    const uses = l => l.uses.map(u => (u.instance ? nameOf(u.instance) + (u.refs?.length ? " " + B.compress(u.refs) : "") : nameOf(u.mate ?? u.run ?? u.part) + (u.quantity > 1 ? " (" + u.quantity + ")" : "")) + only(u)).sort(natural).join("; ");
    return sheet(product, "Quantities", date, [...(complete ? [] : [UNREAD]), ...(amount.unlisted.length ? [refsOf(amount.unlisted) + UNLISTED] : [])], [["type", "Type"], ["item", "Item"], ["footprint", "Footprint"], ["mpn", "Manufacturer part number"], ["manufacturer", "Manufacturer"],
      ...(several ? builds.map((b, i) => ["build" + (i + 1), b.name + " × " + b.quantity, true]) : [["each", "Per product", true]]), ["quantity", several ? "Total" : "Quantity", true], ["uses", "Used on"]], [
      ...amount.boards.map(b => ["Board", revised(b) + (b.variant ? " (" + b.variant.name + ")" : ""), "", "", "", ...count(b), installed(b.instances)]),
      ...amount.harness.map(h => ["Harness", h.name, "", "", "", ...count(h), h.installed]).sort((a, b) => natural(a[1], b[1]) || natural(a.at(-1), b.at(-1))),
      ...amount.cables.filter(c => c.supply !== "ready").map(c => ["Cable", c.name + ", " + c.text + (c.supply === "drawing" ? ", to drawing" : "") + (c.supply === "parts" && c.cut !== null ? ". " + Math.round(c.cut * c.quantity) / 1000 + " m in all" : ""), "", "", "", ...count(c), installed(c.runs)]),
      ...amount.parts.map(l => ["Part", l.comment, l.footprint, l.mpn, l.manufacturer, ...count(l), uses(l)])]);
  }

  // ------------------------------------------------------------------ the gate
  const EXTRA_LABEL = Object.freeze({"child-ahead": "Changes that are not released", "variant-unbuilt": "Variants that are not built", "cable-data": "Data for the cable maker"});
  const AF = () => G.WaffleAssemblyFindings, W = () => G.WaffleWaivers;
  const labelOf = kind => AF()?.titleOf(kind) || EXTRA_LABEL[kind] || kind;
  const row = (id, label, status, summary, more) => ({id, label, status, summary, overridable: true, items: [], more: 0, ...more});
  // What the product says as every build has it, and its base design in any case. A variant that is not built is looked at too, for a warning.
  function reportsOf(product, children, builds) {
    const variants = A.variants.list(product), run = id => {
      const view = S.open(product, children, {variant: id});
      const {places, sources, idle} = view.flat.model;
      return {report: S.report(product, children, {variant: id}, view), places, sources, idle: idle.sources};
    };
    const made = builds.map(b => run(b.id)), base = builds.some(b => b.id === null) ? null : run(null), others = variants.filter(v => !builds.some(b => b.id === v.id)).map(v => ({name: v.name, ...run(v.id)}));
    return {made, base, others};
  }
  function mergePlaces(a, b) {
    if (!b?.length) return a;
    if (!a?.length) return b;
    const seen = new Map();
    for (const p of [...a, ...b]) seen.set(p.path + "\0" + p.id, p);
    return [...seen.values()].sort((x, y) => order(x.path, y.path) || order(x.id, y.id));
  }
  function worseMeasure(a, b) {
    if (!b || !Number.isFinite(b.actual)) return a;
    if (!a || !Number.isFinite(a.actual)) return b;
    const max = (b.limit || a.limit) === "max";
    const aReq = Number.isFinite(a.required), bReq = Number.isFinite(b.required);
    if (aReq && bReq) {
      const sa = max ? a.actual - a.required : a.required - a.actual;
      const sb = max ? b.actual - b.required : b.required - b.actual;
      if (sb !== sa) return sb > sa ? b : a;
      return (max ? b.required < a.required : b.required > a.required) ? b : a;
    }
    return (max ? b.actual > a.actual : b.actual < a.actual) ? b : a;
  }
  const SEV_RANK = {fatal: 0, error: 1, warning: 2, hint: 3};
  // The findings, each once per (key, meaning), with merged places, worst measure, build names, and owning module revisions: [{f, v, on, at}].
  function foundIn(lists) {
    const af = AF(), found = new Map();
    for (const [name, list, places] of lists) for (const f of list) {
      const v = af ? af.finding(f) : null;
      if (af && !v) continue;
      const key = (v ? v.key : f.key) + "\0" + (v?.meaning || "");
      const had = found.has(key);
      const slot = add(found, key, () => ({f: {...f}, v: v ? {...v} : null, on: [], at: new Map()}));
      // When the same (key, meaning) occurs across variants, union places, promote stricter severity, and keep the worst measure.
      if (had && slot.v && v) {
        const mergedPlaces = mergePlaces(slot.v.places, v.places);
        if (mergedPlaces?.length) slot.v.places = mergedPlaces;
        const worst = worseMeasure(slot.v.measure, v.measure);
        const worse = worst === v.measure && worst !== slot.v.measure;
        if (worst) slot.v.measure = worst;
        const stricter = (SEV_RANK[v.severity] ?? 3) < (SEV_RANK[slot.v.severity] ?? 3);
        if (stricter) { slot.v.severity = v.severity; slot.f.severity = f.severity; }
        if (stricter || worse) {
          slot.v.text = v.text; slot.f.text = f.text;
          if (f.ends) slot.f.ends = f.ends;
          if ("at" in v) slot.v.at = v.at;
        }
        if (f.incomplete) slot.f.incomplete = true;
        // A module waiver carries up only when every build/revision contributing this finding has an active waiver.
        if (slot.v.carried && !v.carried) delete slot.v.carried;
      }
      if (slot.f?.carried && !f?.carried) delete slot.f.carried;
      if (name && !slot.on.includes(name)) slot.on.push(name);
      if (f.owner) for (const path of f.places ?? [f.owner.path]) { const spot = places.get(path); if (spot) slot.at.set(spot.key, spot); }
    }
    return [...found.values()];
  }
  // Child revision checks that apply to every live variant, including unbuilt ones and sources left uninstalled in all variants (nested.md §6 rules 1 and 3).
  const PIN = new Set(["child-unreleased", "child-obsolete", "child-unavailable"]);
  // Unpinned, unreleased, unread or obsolete sources from Tree.ladder that no variant installed (e.g. installed: false in all variants).
  function ladderFindings(ladder, {made, base, others}, lists) {
    const covered = new Set(), unpinned = new Set(), out = [];
    for (const r of [...made, ...(base ? [base] : []), ...others]) for (const s of r.sources.values()) if (!r.idle.has(s.id)) covered.add(s.key);
    for (const x of foundIn(lists)) if (x.f.kind === "child-unavailable" && x.f.reason === "unpinned") for (const k of x.at.keys()) unpinned.add(k);
    for (const step of [...ladder.steps, ...ladder.used.filter(s => s.state === "obsolete")]) {
      if (step.state === "waits") continue;
      if (step.state === "unpinned") {
        if (unpinned.has(step.key)) continue;
        out.push({key: JSON.stringify(["child-unavailable", step.key]), kind: "child-unavailable", severity: "Error", reason: "unpinned", incomplete: true,
          text: step.name + " Rev " + step.letter + " does not say which revision of " + step.after.join(", ") + " it holds. It needs a new revision.", ends: []});
        continue;
      }
      if (covered.has(step.key)) continue;
      if (step.state === "unread") out.push({key: JSON.stringify(["child-unavailable", step.key]), kind: "child-unavailable", severity: "Error", reason: step.reason, incomplete: true, text: step.text, ends: []});
      else if (step.state === "obsolete") out.push({key: JSON.stringify(["child-obsolete", step.key]), kind: "child-obsolete", severity: "Hint", text: step.name + " Rev " + step.letter + " is obsolete.", ends: [], meta: {source: step.source || step.key, root: step.root ?? null}});
      else out.push({key: JSON.stringify(["child-unreleased", step.key]), kind: "child-unreleased", severity: "Hint",
        text: step.state === "unreleased" ? step.name + " Rev " + step.letter + " is not released." : step.name + " uses the working design, not a revision.", ends: []});
    }
    return out;
  }
  const hasAnyPose = (product, ctx = null) => AF()?.hasAnyPose ? AF().hasAnyPose(product, ctx) : [...S.read(product).instances.values()].some(i => i.pose);
  function resolveFits(product, children, reports, builds, options) {
    const raw = options.fit, fits = Array.isArray(raw) ? raw.slice(0, builds.length) : raw ? [raw] : [];
    let baseFit = options.baseFit ?? (Array.isArray(raw) && raw.length > builds.length ? raw[builds.length] : null);
    // Always check Base design clearance when Base is checked and clearance is running.
    if (reports.base && !baseFit && (fits.some(Boolean) || options.fit === undefined && hasAnyPose(product, {children}) && G.WaffleAssemblyFit)) {
      if (fits.some(Boolean) && G.WaffleAssemblyFit) baseFit = G.WaffleAssemblyFit.clearance(product, children, {variant: null});
    }
    return {fits, baseFit};
  }
  // One row per (owner, kind, cause) over the shared WaffleFindings + WaffleWaivers.match results.
  // Exposes all blocking finding keys (never silently truncated at 50) and returns matched waivers for the release record.
  function findingRows(product, reports, fits, baseFit, builds, ladder) {
    const af = AF(), wMod = W(), {made, base, others} = reports;
    const built = [...made.map((r, i) => [builds[i].name, [...r.report.findings, ...(fits[i]?.findings ?? [])], r.places]),
      ...(base ? [["Base design", [...base.report.findings, ...(baseFit?.findings ?? [])], base.places]] : [])];
    const extra = others.map(({name, report, places}) => [name, report.findings.filter(f => PIN.has(f.kind)), places]).filter(([, list]) => list.length);
    const hidden = ladderFindings(ladder, reports, [...built, ...extra]);
    const lists = [...built, ...extra, ...(hidden.length ? [[null, hidden, new Map()]] : [])], builtNames = new Set(built.map(([name]) => name));
    const unique = foundIn(lists), violations = unique.map(x => x.v).filter(Boolean);
    const matched = wMod && violations.length ? wMod.match(product, violations) : {active: violations, waived: [], stale: []};
    const waivedByV = new Map(matched.waived.map(x => [x.violation, x.record || x.waiver]));
    const appliedWaivers = matched.waived.map(({violation: v, record: rec}) => ({id: v.key + "\0" + (v.meaning || "") + "\0" + (rec.from || ""), check: v.check, key: v.key, note: rec.note || "", text: v.text, ...(rec.from && {from: rec.from})}));
    const rank = k => { const idx = af ? af.CHECKS.findIndex(c => c.kind === k) : -1; return idx >= 0 ? idx : 99; };
    const causes = new Map(), byKey = new Map();
    for (const x of unique) {
      const {f, v} = x, waiver = v ? waivedByV.get(v) : null;
      const stops = v ? af.stopsRelease(v) : (f.kind === "child-unreleased" || f.kind === "child-obsolete" || f.severity === "Error" || f.severity === "Fatal");
      const activeStops = stops && !waiver;
      const keyParts = JSON.parse(f.key), own = f.owner ? (typeof keyParts[2] === "object" && keyParts[2] !== null ? keyParts.slice(3) : keyParts.slice(2)) : keyParts;
      const causePart = stops ? String(own[1] ?? "") : "";
      const groupKey = JSON.stringify([f.owner?.project ?? "", f.kind, stops, causePart]);
      const cause = add(causes, groupKey, () => ({stops, kind: f.kind, owner: f.owner, causePart, list: [], activeBlocking: [], carried: null}));
      cause.list.push({...x, waiver, stops, activeStops});
      if (activeStops && v) { cause.activeBlocking.push(v); add(byKey, v.key, () => []).push(v); }
      if (waiver?.store === "child" && !cause.carried) cause.carried = {reason: waiver.note || "", from: waiver.from || f.owner?.name || ""};
    }
    const perKindCount = new Map();
    for (const c of causes.values()) { const k = (c.owner?.project ?? "") + "|" + c.kind + "|" + c.stops; perKindCount.set(k, (perKindCount.get(k) || 0) + 1); }
    const rows = [...causes.values()].map(c => {
      const {stops, kind, owner, causePart, list, activeBlocking, carried} = c, [{f}] = list;
      const multi = perKindCount.get((owner?.project ?? "") + "|" + kind + "|" + stops) > 1;
      const baseId = (owner ? owner.project + "/" : "") + "assembly." + kind + (multi && causePart ? "/" + causePart : "");
      const names = lists.map(([name]) => name).filter(name => name && list.some(x => x.on.includes(name)));
      const showVariants = names.length > 0 && (names.some(n => !builtNames.has(n)) || built.length > 1 && names.length < built.length);
      const stillBlocks = activeBlocking.length > 0;
      const overridable = activeBlocking.length ? activeBlocking.every(v => !v.final) : list.every(x => !x.v?.final);
      const status = stillBlocks ? "fail" : stops ? "pass" : "warn";
      const lead = activeBlocking[0] || list[0].v || f, shownList = stillBlocks ? list.filter(x => x.activeStops) : list;
      const blocking_keys = [...new Set(activeBlocking.map(v => v.key))];
      const waivable = activeBlocking.filter(v => !v.final).map(v => ({
        key: v.key, check: v.check, domain: v.domain, source: v.source, text: v.text,
        ...(v.places?.length && {places: v.places}), ...(v.meaning && {meaning: v.meaning}), ...(v.measure && {measure: v.measure})
      }));
      return {...row(baseId, labelOf(kind), status, lead.text + (shownList.length > 1 ? " And " + (shownList.length - 1) + " more." : ""),
        {overridable, ...(list.some(x => x.f.incomplete) && {incomplete: true}),
          items: shownList.slice(0, 50).map(({f: rf, v: rv}) => ({key: rv?.key, text: (rv || rf).text, level: (rv ? af.stopsRelease(rv) : rf.severity === "Error" || rf.severity === "Fatal") ? "fail" : "warn", ends: rf.ends})),
          more: Math.max(0, shownList.length - 50),
          ...(blocking_keys.length ? {blocking_keys} : {}),
          ...(waivable.length ? {waivable} : {})}),
        kind, ...(showVariants && {variants: names}), ...(owner && {owner: {project: owner.project, name: owner.name}}),
        ...(carried && !stillBlocks && {carried})};
    }).sort((a, b) => rank(a.kind) - rank(b.kind) || order(a.id, b.id));
    return {rows, byKey, appliedWaivers};
  }
  function productRows(product, children, {builds, reads}, reports, options, {own, unplaced, unlisted}) {
    const {instances, mates, runs} = S.read(product), {fits, baseFit} = resolveFits(product, children, reports, builds, options);
    const rows = [], {made, others} = reports, ladder = Tree.ladder(product, children);
    if (!instances.size) rows.push(row("boards", "Boards", "fail", "This product has no boards.", {overridable: false}));
    else builds.forEach((b, i) => { if (!reads[i].flat.model.places.size) rows.push(row("boards/" + (b.id ?? "base"), "Boards", "fail", b.name + " has no boards.", {overridable: false})); });
    const found = findingRows(product, reports, fits, baseFit, builds, ladder);
    rows.push(...found.rows);
    for (const {name, report} of others) {
      const wrong = report.findings.filter(f => (f.severity === "Error" || f.severity === "Fatal") && !PIN.has(f.kind) && !made.some(r => r.report.findings.some(x => x.key === f.key)));
      if (wrong.length) rows.push(row("variant-unbuilt/" + name, EXTRA_LABEL["variant-unbuilt"], "warn", name + " is not built. It has " + count(wrong.length, "error") + ": " + wrong[0].text, {items: wrong.slice(0, 50).map(f => ({text: f.text, level: "warn", ends: f.ends})), more: Math.max(0, wrong.length - 50)}));
    }
    for (const step of ladder.ahead) rows.push(row("child-ahead/" + step.project, EXTRA_LABEL["child-ahead"], "warn", (step.ahead ? step.name + " has changes after its last released revision." : "Whether " + step.name + " has changes after its last released revision is not known. " + step.uncompared) + " This release uses Rev " + step.letter + "."));
    const full = (product.releases?.length ?? 0) - R.MAX_RECORDS + 1, [oldest] = product.releases ?? [];
    if (full > 0) rows.push(row("records", "Release records", "warn", "A project keeps " + R.MAX_RECORDS + " releases. This one takes the place of " + oldest.name + " of " + String(oldest.date).slice(0, 10) + "."));
    const cables = cablesOf(reads), unsaid = cables.flatMap(({row}) => { const lost = Sheet.lacks(row), bought = row.supply === "ready"; return lost.length ? [{text: row.name + ": " + lost.join(", ") + (lost.length > 1 ? " are" : " is") + " not known.", level: bought ? "warn" : "fail"}] : bought && !row.bought?.mpn ? [{text: row.name + " is bought ready and has no part number.", level: "warn"}] : []; });
    const numbers = new Map();
    for (const {row} of cables) if (row.supply === "ready" && row.bought?.mpn && !Sheet.lacks(row).length) add(numbers, JSON.stringify([row.bought.mpn, row.bought.manufacturer ?? ""]), () => []).push(row);
    for (const [first, ...rest] of numbers.values()) { const other = rest.filter(r => !Sheet.alike(first, r)); if (other.length) unsaid.push({text: first.bought.mpn + " is the part number of " + [first, ...other].map(r => r.name).join(" and ") + ", which differ in length or wiring.", level: "fail"}); }
    if (unsaid.length) rows.push(row("cable-data", EXTRA_LABEL["cable-data"], unsaid.some(i => i.level === "fail") ? "fail" : "warn", unsaid[0].text + (unsaid.length > 1 ? " And " + (unsaid.length - 1) + " more." : ""), {items: unsaid}));
    if (!mates.size && !runs.size) rows.push(row("connections", "Connections", "skip", "This product has no connections, so none were checked."));
    else if (made.every(({report: r}) => r.complete && !r.findings.some(f => f.severity !== "Hint"))) rows.push(row("connections", "Connections", "pass", count(Math.max(...made.map(({report: r}) => r.rows.length + r.wires.filter(w => w.state !== "unused").length)), "wire") + " checked" + (made.length > 1 ? " in each variant" : "") + "."));
    const allFits = [...fits, ...(baseFit ? [baseFit] : [])].filter(Boolean);
    const fitDiags = allFits.flatMap(f => f.diagnostics || []);
    const zeroPose = allFits.some(f => f.notChecked?.includes("placement and clearance"));
    if (fitDiags.length) rows.push(row("fit-unassessed", "Positions and clearance", "warn", fitDiags[0].text + (fitDiags.length > 1 ? " And " + (fitDiags.length - 1) + " more." : ""), {incomplete: true, items: fitDiags.slice(0, 50).map(d => ({text: d.text, level: "warn", ends: d.ends || []})), more: Math.max(0, fitDiags.length - 50)}));
    else if (builds.some((_, i) => !fits[i]) || zeroPose) rows.push(row("fit", "Positions and clearance", zeroPose ? "warn" : "skip", "Not checked" + (fits.some(Boolean) && !zeroPose ? " in " + builds.filter((_, i) => !fits[i]).map(b => b.name).join(", ") : "") + "."));
    else if (allFits.every(f => !f.findings.length)) rows.push(row("fit", "Positions and clearance", "pass", "No board touches or comes too near another."));
    const step = options.step !== false && G.WaffleAssemblyStep ? builds.map(b => G.WaffleAssemblyStep.standing(product, children, b.id)) : [];
    const apart = [...new Set(step.filter(s => s.placed.length && s.left).map(s => s.left))];
    if (apart.length) rows.push(row("product-step", "3D model of the product", "warn", apart[0] + (apart.length > 1 ? " And " + (apart.length - 1) + " more." : ""), {items: apart.map(text => ({text, level: "warn"}))}));
    if (own) rows.push(row("own-parts", "Parts of the product project", "warn", count(own, "part") + " in this project's own documents " + (own === 1 ? "is" : "are") + " on no installed board and not included."));
    if (unplaced.length) rows.push(row("unplaced-parts", "Parts on no board", "warn", refsOf(unplaced) + "In the schematic but on no board, and not included."));
    if (unlisted.length) rows.push(row("unlisted-parts", "Parts not in the schematic", "warn", refsOf(unlisted) + UNLISTED, {incomplete: true}));
    return {rows, byKey: found.byKey, appliedWaivers: found.appliedWaivers};
  }
  // What a bare board is made from.
  const BOARD_DATA = new Set(["gerber", "ipc2581", "odb"]);
  const makesBoard = (set, opts) => set.outputs.some(o => o.enabled !== false && BOARD_DATA.has(o.kind) && (o.kind !== "odb" || J.odbAvailable(opts)));
  // The output job set for one job: the one asked for, else the child's first that makes this board, else the preset.
  // The product says which board and population are built, so a board or variant pinned in the set does not count.
  function setOf({design, pcb}, asked, opts) {
    const makes = set => { try { return makesBoard(set, opts) && (set.board == null && set.panel == null || J.selection(design, set).sourceBoards.some(b => b.id === pcb)); } catch { /* silent: probe (its board or panel is gone) */ return false; } };
    const set = J.resolve(design, asked ?? J.list(design).find(makes)?.name ?? PRESET, opts), {variants, variantIds, ...rest} = set;
    return {...rest, board: pcb, outputs: set.outputs.map(({options: {variant, ...options}, ...output}) => ({...output, options}))};
  }
  // A reason recorded with a revision holds while the check finds the same as it did then. (A record keeps 300 characters.)
  function recorded(entry, check) {
    const was = entry?.checks?.find(w => w.id === check.id && w.status === "fail")?.summary;
    if (check.status !== "fail" || !was || was !== check.summary && !(was.length >= 299 && check.summary.startsWith(was))) return null;
    return entry.overrides?.find(o => o.check === check.id)?.reason ?? null;
  }
  // A child's own checks, of the populations this product uses. make goes on to the files with the same checks.
  function childRows(job, {odbEnabled, toolVersion}) {
    const {set} = job, title = revised(job);
    const options = {variants: job.variants.map(v => v.id === null ? null : {id: v.id}), git: {available: false, reason: "Made from the saved " + title + "."}, boardOnly: true, unsaved: false, odbEnabled, toolVersion};
    const preflight = R.preflight(job.design, set, options);
    const rows = preflight.checks.map(({fix, ...c}) => {
      const reason = c.overridable === false ? null : recorded(job.entry, c);
      return {...c, id: job.key + "/" + c.id, label: title + ": " + c.label, overridable: c.overridable !== false, job: job.key, ...(reason && {carried: {reason, from: title}})};
    });
    if (job.unread) rows.unshift(row(job.key + "/models", title + ": 3D models", "warn", job.unread, {job: job.key, incomplete: true}));
    if (!makesBoard(set, options)) rows.unshift(row(job.key + "/fabrication", title + ": Fabrication files", "fail", "The output job set " + set.name + " makes no Gerber, IPC-2581 or ODB++ files, so the board cannot be ordered from this release.", {job: job.key}));
    return {rows, make: more => R.releaseSync(job.design, set, {...options, preflight, provenance: job.loaded.provenance, ...more})};
  }
  // The product as it is released: a child at its working design that is the same as its newest released revision is pinned to that one. Only
  // rows of the product change, on a copy. takes: [{source, name, revision}]
  function taken(product, children) {
    const {takes} = Tree.ladder(product, children);
    if (!takes.length) return {product, children, takes};
    const next = pinned(product, takes);
    return {product: next, children: Tree.beside(children, takes.map(({source}) => [Tree.keyOf(next["assembly." + source]), children.get(Tree.keyOf(product["assembly." + source]))])), takes};
  }
  function pinned(product, takes) {
    const next = {...product};
    for (const {source, revision} of takes) S.edit(next, {op: "update_revision", source, revision});
    return next;
  }
  // The new revision of the product, prepared and not applied (WaffleRevisionStore.prepareFreeze). It needs the whole project, so the page
  // makes it and gives it to the release in its worker. files: the project as a save leaves it, or a function of the product that gives them.
  function freeze(product, takes, {letter, notes, files, date}) {
    const made = pinned(product, takes), at = dateOf(date);
    return Store.prepareFreeze(made, {letter, notes, files: typeof files === "function" ? files(made) : files, date: J.dateText(at), time: at.toISOString()});
  }
  const takenPair = (...args) => { const {product, children} = taken(...args); return [product, children]; };
  const takeRows = takes => takes.length ? [row("child-taken", "Revisions taken up", "pass", someOf(takes.map(t => t.name + " Rev " + t.revision.letter)) + (takes.length > 1 ? " are" : " is") + " the same as the working design in use. The release uses the revision.")] : [];
  // How far the checks and the release are the same.
  function checked(product, children, options) {
    const now = taken(product, children), chosen = jobsOf(now.product, now.children, options.build, options), reports = reportsOf(now.product, now.children, chosen.builds), amount = counted(now.product, chosen);
    const prod = productRows(now.product, now.children, chosen, reports, options, amount);
    return {...now, chosen, reports, amount, rows: [...takeRows(now.takes), ...prod.rows], byKey: prod.byKey, appliedWaivers: prod.appliedWaivers};
  }
  function gate(product, children, options) {
    const {chosen, rows} = checked(product, children, options);
    fillModels(chosen.jobs);
    return [...rows, ...chosen.jobs.flatMap(job => childRows(job, options).rows)];
  }

  // ------------------------------------------------------------------ the release
  // Whether an enabled output of the job holds the 3D shapes of parts.
  const showsModels = job => job.set.outputs.some(o => o.enabled !== false && o.kind === "step" && o.options?.components !== false);
  // The unread 3D models of what is ordered: of the parts that the populations in use fit, on the board or the boards of its panel.
  function unreadModels({design, set, variants}) {
    const V = G.WaffleVariants, defs = new Map(design.library.map(d => [d.id, d])), {sourceBoards} = J.selection(design, set);
    return G.WafflePartModels.files({...design, variants: []}, variants.flatMap(({id}) => {
      const fitted = V.includer(design, id, defs), shown = i => { const other = V.modelDef(design, i, defs, id); return other ? {kind: "part", def: other.id} : i; };
      return sourceBoards.map(d => ({...d, items: d.items.filter(i => i.kind === "part" && fitted(i)).map(shown)}));
    }));
  }
  // The STEP files a release needs and a child only refers to: text for what its files hold, shape for what its checks measure.
  function models(product, children, options) {
    const PM = G.WafflePartModels, V = G.WaffleVariants, files = new Map();
    const [given, kids] = takenPair(product, children), own = key => children.has(key) ? key : [...children].find(([, child]) => child === kids.get(key))[0];
    const ask = (child, {sha256, byteLength}, use) => { const id = child + " " + sha256 + "/" + byteLength; files.set(id, {...(files.get(id) || {child, sha256, byteLength}), [use]: true}); };
    const {jobs, reads} = jobsOf(given, kids, options.build, options);
    const hasPose = options.step !== false && (hasAnyPose(given) || reads.some(({flat: {model}}) => hasAnyPose(null, model)));
    for (const job of jobs) {
      const child = own(job.child);
      if (showsModels(job) || hasPose) for (const {slot: {model}} of unreadModels(job)) if (model) ask(child, model, "text");
      if (job.set.gates?.drc !== false || job.set.outputs.some(o => o.enabled !== false && o.kind === "drc")) {
        const measured = J.selection(job.design, job.set).sourceBoards.filter(d => PM.measured(job.design, d));
        if (measured.length) for (const ref of PM.wanted(job.design, measured)) if (ref.sha256) ask(child, ref, "shape");
      }
    }
    if (options.step !== false) {
      for (const {selected, flat: {model}} of reads) {
        for (const {path, project, board, variant} of selected) {
          const inst = model.instances.get(path[0]);
          if (!inst?.pose) continue;
          const child = own(model.sources.get(inst.source).key), doc = project.documents.find(d => d.id === board);
          if (!doc) continue;
          const defs = new Map(project.library.map(d => [d.id, d])), vid = variant?.id ?? null;
          const fitted = V.includer(project, vid, defs), shown = i => { const other = V.modelDef(project, i, defs, vid); return other ? {kind: "part", def: other.id} : i; };
          const activeDoc = {...doc, items: doc.items.filter(i => i.kind === "part" && fitted(i)).map(shown)};
          for (const {slot: {model: ref}} of PM.files({...project, variants: []}, [activeDoc])) if (ref) ask(child, ref, "text");
        }
      }
    }
    return [...files.values()];
  }
  // The release a child made of this revision itself: the newest one whose files are the ones made here.
  function ownRelease({owner, pcb, revision}, packages) {
    const found = R.list(owner).filter(r => r.revision === revision.letter && (r.board ?? pcb) === pcb && packages.every(p => {
      const theirs = new Map(r.packages.find(q => (q.variantId ?? null) === p.variantId)?.files.map(f => [f.path, f.stable])), both = p.files.filter(f => f.stable && theirs.has(f.path));
      return both.length > 0 && both.every(f => theirs.get(f.path) === f.stable);
    }));
    return found.at(-1)?.id ?? null;
  }
  // Puts the files that were read into the designs for the duration of release(), returning a cleanup callback so
  // cached child designs are never mutated permanently. unread of a job: what its boards still lack, or null.
  function fillModels(jobs) {
    const using = jobs.filter(showsModels), undos = [];
    for (const {design} of using) undos.push(G.WafflePartModels.fill(design));
    for (const job of using) {
      const lost = [...new Set(unreadModels(job).map(({slot}) => slot.file || slot.name || "without a name"))].sort(natural);
      job.unread = !lost.length ? null : count(lost.length, "3D model") + " could not be read: " + lost.slice(0, 5).join(", ") + (lost.length > 5 ? " and " + (lost.length - 5) + " more" : "") +
        ". The files show a body drawn from the footprint instead, or none.";
    }
    return () => { for (let i = undos.length - 1; i >= 0; i--) undos[i]?.(); };
  }
  // The files of one bare board, and what is to be said of them.
  function boardFiles(job, make, {name, options}, tell) {
    const out = make({...options, revision: job.revision.letter, tell,
      // Only a page can draw them.
      made: o => o.kind === "pdf" ? {files: [], warnings: [], status: "skipped", summary: "skipped", message: "The release of a product does not make PDF documents. Release this board from its own project for them."} : undefined});
    const said = [], listed = [];
    if (out.record.panel) said.push(job.folder + ": Made as the panel " + job.design.documents.find(d => d.id === out.record.panel).name + ". Its quantity is in single boards, not panels: " + job.quantity + ".");
    for (const note of job.loaded.notes || []) said.push(job.folder + ": " + note);
    for (const p of out.packages) {
      for (const f of p.files) listed.push({path: job.folder + "/" + f.name, bytes: f.bytes, sha256: f.sha256});
      for (const o of p.manifest.outputs) if (o.status === "error" || o.status === "failed" && !p.ok || o.status === "skipped" && o.message !== "Disabled.") said.push(job.folder + ": " + o.label + ": " + (o.message || o.summary));
    }
    return {said, listed, tool: out.record.tool, own: ownRelease(job, out.record.packages), files: out.files.map(f => ({name: name + "/" + job.folder + "/" + f.name, data: f.data})),
      // Filed without the revision, so that two releases of the product can be compared.
      packages: out.record.packages.map(p => ({...p, variant: revised(job) + " / " + (p.variant ?? "Base"), variantId: job.key + "/" + (p.variantId ?? ""), name: job.folder + "/" + p.name}))};
  }
  const cableFile = row => J.safe(row.name).replace(/\//g, "-") || "Cable";
  // The page by which one cable is made or checked. cable: one of cablesOf.
  function cablePage(product, {row, runs}, {chosen: {builds, reads}, reports, amount}, {revision, date}) {
    const {each, quantity} = amount.cables.find(c => c.cable === row.id), products = total(builds.map(b => b.quantity));
    const assumed = new Map(reports.made.flatMap(({report}, i) => report.cables.filter(c => c.cable === row.id).flatMap(c => c.plugs.filter(p => p.assumed).map(p => [c.run + p.instance + p.ref, [reads[i].flat.model.instances.get(p.instance).name + " " + p.ref, p.one]]))));
    return Sheet.page(row, {product: product.name || "Product", revision, date: J.dateText(date), quantity: quantity + (products > 1 ? " (" + (each === null ? "for " : each + " for each of ") + products + " products)" : ""),
      installed: [...runs.values()].map(r => r.name), assumed: G.WaffleAssemblyCable.assumedAt([...assumed.values()])});
  }
  /** The page of one cable as the release of this build has it: {name, html}. */
  function cableSheet(product, children, {cable, build, date}) {
    const chosen = jobsOf(product, children, build), one = cablesOf(chosen.reads).find(c => c.row.id === cable);
    if (!one) throw Error("This cable is not installed in what is built.");
    const at = {chosen, reports: reportsOf(product, children, chosen.builds), amount: counted(product, chosen)};
    return {name: cableFile(one.row) + ".html", html: cablePage(product, one, at, {revision: R.revisionOf(product, {}, {}), date: dateOf(date)})};
  }
  // The tables, the page of each cable, and whole-product STEP (when boards are placed): [[path, text]].
  // said: takes what a file does not hold.
  function productFiles(product, {children, chosen, reports, amount}, {revision, date, step, said}) {
    const {builds, reads} = chosen, several = builds.length > 1, names = new Set(), stepNames = new Set(), taken = new Set(), out = [];
    reads.forEach((read, i) => out.push([several ? "Connections/" + freeName(J.safe(builds[i].name).replace(/\//g, "-") || "Variant", names) + ".csv" : "Connections.csv", B.csv(connectionsOf(product, read, reports.made[i].report, builds, i, date))]));
    out.push(["Quantities.csv", B.csv(quantitiesOf(product, chosen, amount, date))]);
    for (const cable of cablesOf(reads)) out.push(["Cables/" + freeName(cableFile(cable.row), taken) + ".html", cablePage(product, cable, {chosen, reports, amount}, {revision, date})]);
    if (step !== false && G.WaffleAssemblyStep && G.WaffleAssemblyFit) {
      const prodBase = J.safe(product.name || "Product").replace(/\//g, "-") || "Product";
      builds.forEach(b => {
        const {placed, left} = G.WaffleAssemblyStep.standing(product, children, b.id);
        if (!placed.length) return;
        if (left) said.push((several ? b.name + ": " : "") + left);
        const path = several ? "3D/" + freeName(J.safe(b.name).replace(/\//g, "-") || "Variant", stepNames) + ".step" : prodBase + ".step";
        out.push([path, G.WaffleAssemblyStep.step(product, children, {variant: b.id, deterministic: true, fileName: path.split("/").pop()})]);
      });
    }
    return out;
  }
  function isReleasedRevision(product) {
    const entry = Store.find(product, product.revision?.id);
    return !!entry && (entry.status === "released" || entry.status === "obsolete");
  }
  function release(product, children, options, tell) {
    const notes = String(options.notes ?? "").slice(0, 4000), date = dateOf(options.date), now = checked(product, children, {...options, release: true}), {chosen, reports, amount, rows, takes, byKey, appliedWaivers} = now, {jobs, builds, reads} = chosen;
    const given = (options.overrides || []).filter(o => typeof o?.reason === "string" && o.reason.trim()).map(o => ({check: o.check, reason: o.reason.trim().slice(0, 500)}));
    const reasons = () => [...given, ...rows.filter(r => r.carried && !given.some(o => o.check === r.id)).map(r => ({check: r.id, ...r.carried}))];
    const stop = () => { const blocked = R.blocking(rows, reasons()); if (blocked.length) throw Object.assign(Error("Not released. " + R.blockingMessage(blocked)), {gates: rows}); };
    stop();   // before the long checks of every board
    const undoFill = fillModels(jobs);
    try {
      const said = [REFERENCED, ...takes.map(t => t.name + " is at Rev " + t.revision.letter + " from now on. It is the same as its working design."), ...jobs.filter(job => job.unread).map(job => job.folder + ": " + job.unread)];
      const step = (index, label) => tell?.({index, total: jobs.length * 2, label});
      const makers = jobs.map((job, i) => { step(i, job.folder + ": checks"); const {rows: own, make} = childRows(job, options); rows.push(...own); return make; });
      stop();

      // Reasons for waivable assembly findings become waivers: on a draft copy BEFORE freeze() and designHash,
      // or only in record.waivers on an already-released (read-only) revision.
      const failed = new Map(rows.filter(r => r.status === "fail").map(r => [r.id, r]));
      const releaseWaivers = new Map(appliedWaivers.map(({id, ...w}) => [id, w]));
      const draftProduct = !isReleasedRevision(product) ? {...now.product, ...(now.product.waivers ? {waivers: JSON.parse(JSON.stringify(now.product.waivers))} : {})} : now.product;
      const waivedRows = new Set(), wMod = W();
      let draftWaiversChanged = false;
      const acceptFinding = (v, reason) => {
        if (!v || v.final) return false;
        if (!isReleasedRevision(product) && wMod && v.places?.length && v.places.every(p => wMod.placed(draftProduct, p))) {
          wMod.waive(draftProduct, v, {note: reason, date: date.toISOString()});
          draftWaiversChanged = true;
        }
        releaseWaivers.set(v.key + "\0" + (v.meaning || "") + "\0", {check: v.check, key: v.key, note: reason, text: v.text});
        return true;
      };
      const nonFindingOverrides = [];
      for (const o of reasons()) {
        const directVs = byKey.get(o.check);
        if (directVs?.length) { for (const v of directVs) acceptFinding(v, o.reason); continue; }
        const r = failed.get(o.check);
        if (!r) continue;
        if (r.blocking_keys?.length) {
          waivedRows.add(r.id);
          for (const k of r.blocking_keys) for (const v of byKey.get(k) || []) acceptFinding(v, o.reason);
        } else nonFindingOverrides.push(o);
      }
      const overrides = nonFindingOverrides, waivers = [...releaseWaivers.values()];
      const gates = rows.map(({id, label, status, summary}) => ({id, label, status, summary}));
      const targetProduct = draftWaiversChanged ? draftProduct : now.product;
      const frozen = options.frozen ?? (options.freeze ? freeze(targetProduct, takes, {...options.freeze, date}) : null), pin = frozen && {letter: frozen.entry.letter, root: frozen.packed.root}, open = Store.find(product, product.revision?.id), revision = pin?.letter ?? R.revisionOf(product, {}, options);
      const name = freeName(R.packageName(product, {}, {date, revision}), new Set((options.taken || []).map(nameKey))), files = [], packages = [], releases = new Map(), listed = [];
      let tool = options.toolVersion || "";
      jobs.forEach((job, i) => {
        const at = jobs.length + i;
        step(at, job.folder);
        const out = boardFiles(job, makers[i], {name, options: {date, overrides: overrides.filter(o => failed.get(o.check)?.job === job.key).map(o => ({check: o.check.slice(job.key.length + 1), reason: o.reason}))}}, e => step(at, job.folder + ": " + e.label));
        ({tool} = out);
        said.push(...out.said); files.push(...out.files); listed.push(...out.listed); packages.push(...out.packages);
        releases.set(job.key, out.own);
      });
      const build = Build.record(reads, builds, {reports: reports.made.map(r => r.report), root: pin ?? (open?.root ? {letter: open.letter, root: open.root} : null), orders: jobs.map(j => ({project: j.project, name: j.name, letter: j.revision.letter, root: j.revision.root,
        pcb: {id: j.pcb, name: j.design.documents.find(d => d.id === j.pcb).name}, variant: j.fabrication ? {id: j.fabrication, name: A.variants.find(j.design, {id: j.fabrication}).name} : null, quantity: j.quantity, release: releases.get(j.key)}))});
      const ok = packages.every(p => p.ok), own = ([path, data]) => { const bytes = J.utf8(data); files.push({name: name + "/" + path, data: bytes}); return {path, bytes: bytes.length, sha256: J.sha256(bytes), stable: R.stableHash(bytes)}; };
      const mine = productFiles(targetProduct, now, {revision, date, step: options.step, said}).map(own);
      mine.push(own(["assembly.json", JSON.stringify({format: "waffle-assembly-release-1", name, product: {id: product.id, name: product.name}, revision, date: date.toISOString(), ok, tool: {name: "Waffle", version: tool}, notes, about: said,
        build, jobs: jobs.map(j => ({...shown(j), release: releases.get(j.key)})), gates, overrides, waivers, files: [...listed, ...mine.map(({stable, ...f}) => f)]}, null, 2) + "\n"]));
      packages.push({variant: "Product", variantId: "", name, ok: true, files: mine, archive: null, bom: boughtOf(reads)});
      const designHash = R.designHash(targetProduct);
      const record = {id: "r" + J.sha256(R.canon([name, date.toISOString(), designHash, packages.map(p => p.files.map(f => f.sha256))])).slice(0, 12), name, date: date.toISOString(), revision, job: "Assembly", from: null,
        package: {mode: "folder"}, tool, git: null, designHash, notes, overrides, waivers, gates: gates.map(({label, ...g}) => g), ok, packages, build};
      const boards = new Set(rows.filter(r => r.job && r.status !== "fail").map(r => r.id)), passed = {checks: gates.filter(g => !boards.has(g.id)), overrides, waivers, outputs: name, release: record.id};
      return {name, ok, complete: !rows.some(r => r.incomplete), files, record, notes: said,
        edit: {pins: takes.map(({source}) => ["assembly." + source, targetProduct["assembly." + source]]), ...(draftWaiversChanged && {waivers: targetProduct.waivers}), frozen, passed, record}};
    } finally {
      undoFill();
    }
  }
  // The parts of the leads and the flat cables, and the loose parts, in the form in which a release keeps its bill of materials.
  function boughtOf(reads) {
    const out = new Map(), put = (name, i, p) => { const line = [(name + " part " + (i + 1)).replace(/,/g, " "), p.comment ?? "", p.footprint ?? "", p.mpn ?? "", 0]; out.set(JSON.stringify(line), line); };
    for (const {flat: {model}} of reads) {
      for (const m of leadsOf(model)) m.harness.parts.forEach((p, i) => put(m.name, i, p));
      for (const p of model.parts.values()) if (!isEnclosed(model, p.id)) put(p.name, 0, p.part ?? {});
      for (const p of model.places.values()) { if (p.enclosed) continue; const src = model.sources.get(p.source); if (src?.supply === "bought") put(p.name, 0, {comment: src.bought?.comment || src.name, mpn: src.bought?.mpn, manufacturer: src.bought?.manufacturer}); }
    }
    for (const {row} of cablesOf(reads)) (row.supply === "drawing" ? [{comment: Sheet.describe(row) + ", to drawing"}] : partsOf(row)).forEach((p, i) => put(row.name, i, p));
    return [...out.values()];
  }
  // unchanged(): whether the product and every child are still what the release was made from. write(files) stores them
  // (returning false cancels cleanly without recording). apply(edit) is the host's one edit, which calls apply below.
  // Until then nothing of the project has changed. A build that was not written is never recorded.
  async function finish({files, edit}, {unchanged, write, apply}) {
    if (await unchanged() !== true) fail("The product or one of its boards changed while the release was made. Nothing was written. Release it again.");
    if (await write(files) === false) return false;
    return apply(edit);
  }
  // The rows of the product that take a revision up, its draft waivers, its new revision, and the record. On a released revision there is only the record,
  // which is no part of its design (WaffleRevisionRecord.allow).
  function apply(product, {pins, waivers, frozen, passed, record}) {
    for (const [key, row] of pins) product[key] = row;
    if (waivers !== undefined) product.waivers = waivers;
    if (frozen) Store.applyFreeze(product, frozen, passed);
    R.add(product, record);
    return {keys: [...pins.map(([key]) => key), ...(waivers !== undefined ? ["waivers"] : []), ...(frozen ? ["revision", "revisions", "revisionStore"] : []), "releases"]};
  }
  return Object.freeze({builds: buildsOf, quantities, plan, tables, cableSheet, gate, models, taken, pinned, mergeFindings: foundIn, freeze, release, finish, apply});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyRelease;
