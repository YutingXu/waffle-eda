"use strict";
// What a product assembly (assembly.js) is built from, and its release: the parts and boards for a number of products,
// one PCB job for each bare board to order, the checks that must pass, the files, and the record of the build.
// Children are only read. children is the Map of assembly.js. It throws for what a caller asked wrongly and for a
// release that must not be made. What a file holds comes back as a row, and a total that lacks something says so.
//
//   quantities(product, children, build) -> {complete, build, own, unplaced, boards, parts, harness, cables}
//   plan(product, children, build, options) -> {complete, jobs: [Job]}
//   tables(product, children, {build, date}) -> {connections, quantities}, for WaffleBOM.csv, xlsx, html and printable
//   gate(product, children, options)     -> [{id, label, status, summary, overridable, items, more, job?, carried?, incomplete?}], for
//                                           WaffleRelease.blocking. incomplete: something is not in the files as it is on the boards
//   models(product, children, options)   -> [{source, sha256, byteLength}], the STEP files that the files of the release hold and a child
//                                           only refers to. The host reads them (WafflePartModels.keep) before gate and release
//   release(product, children, options, tell) -> {name, ok, complete, files, record, notes}. complete: no check is incomplete
//   finish(made, {unchanged, write, add})     what a host does with it, in the only safe order
//
// Job: {key, source, name, folder, project, pcb, revision, fabrication, jobSet, quantity, facts, variants: [{id, name, quantity, instances}]}
//   jobSet: the name of the output job set its files are made with. revision: with the letter the child gives it.
// options: {build, date, fit, jobs: {<Job key>: the name of an output job set}, overrides: [{check: <row id>, reason}],
//   revision, notes, odbEnabled, toolVersion, taken: the names in the folder the release goes to, for a name of its own}. fit: {findings} of assembly-fit.js. Without it the row says "Not checked".
// A child may also have {provenance, notes}: the import data its exporters need (WaffleImportSidecars.manufacturingProvenance),
// as for a release of the child itself, and what of it could not be read.
globalThis.WaffleAssemblyRelease = (() => {
  const G = globalThis, A = G.Waffle, S = G.WaffleAssembly, R = G.WaffleRelease, J = G.WaffleOutputJobs, B = G.WaffleBOM, Sheet = G.WaffleCableSheet;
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
  // One job for each project, revision, board and fabrication variant. Variants that change only what is fitted share it.
  function jobsOf(product, children, build, options = {}) {
    if (!Number.isInteger(build) || build < 1) fail("Say how many products to build: a whole number of at least 1.");
    const {sources, instances, problems} = S.read(product), {selected, missing, designs} = S.select(product, children, {release: options.release}), jobs = new Map(), folders = new Set();
    for (const s of [...selected].sort((a, b) => order(instances.get(a.path[0]).source, instances.get(b.path[0]).source) || order(a.path[0], b.path[0]))) {
      const instance = s.path[0], {id: source, name, pcb} = sources.get(instances.get(instance).source), variant = s.variant?.id ?? null;
      const revision = s.revision ? {id: s.revision.id, root: s.revision.root, letter: s.revision.letter} : "working";
      const fabrication = R.fabricationVariant(s.source, variant && {id: variant})?.id ?? null;
      const job = add(jobs, JSON.stringify([s.owner.id, revision === "working" ? source : revision.root, pcb, fabrication]), () => ({key: source + (fabrication ? "/" + fabrication : ""), source, name,
        project: s.owner.id, pcb, revision, fabrication, quantity: 0, facts: facts(s.source, pcb), variants: new Map(), design: s.source, owner: s.owner, entry: s.revision, child: children.get(source)}));
      const row = add(job.variants, variant, () => ({id: variant, name: s.variant?.name ?? "Base", quantity: 0, instances: []}));
      row.instances.push(instance);
      row.quantity += build;
      job.quantity += build;
    }
    const list = [...jobs.values()].sort((a, b) => order(a.key, b.key)), unknown = Object.keys(options.jobs || {}).find(key => !list.some(j => j.key === key));
    if (unknown !== undefined) fail("This product orders no board " + unknown + ". Its board orders are " + (list.map(j => j.key + " (" + j.name + ")").join(", ") || "none") + ".");
    for (const job of list) {
      job.folder = freeName(J.joinPath(J.safe(job.name + "-" + (job.revision === "working" ? "working" : job.revision.letter)).replace(/\//g, "-")) || "Board", folders);
      job.set = setOf(job, options.jobs?.[job.key], options);
      job.jobSet = job.set.name;
      job.variants = [...job.variants.values()].sort((a, b) => (a.id !== null) - (b.id !== null) || order(a.id, b.id));
    }
    return {complete: !missing.length && !problems.length, jobs: list, selected, designs};
  }
  const shown = ({design, owner, entry, child, set, unread, ...job}) => job;
  function plan(product, children, build, options) {
    const {complete, jobs} = jobsOf(product, children, build, options);
    return {complete, jobs: jobs.map(shown)};
  }

  // ------------------------------------------------------------------ quantities
  // own: parts drawn in the product project itself. They are on no installed board, so nothing here counts them.
  // unplaced: [{source, name, revision, refs}], schematic parts of a child that are on none of its boards. They are not counted either.
  // unlisted: the same for parts on an installed board that its schematic does not have. Without them the quantities are not complete.
  // boards:  [{job, source, name, revision, variant, each, quantity, instances}]
  // parts:   [{comment, footprint, mpn, manufacturer, each, quantity, uses: [{instance, refs} | {mate, quantity} | {run, quantity}]}]
  // harness: [{mate, name, wires, quantity}]
  // cables:  [{cable, name, supply, text, length: mm between the outer sockets or tips of one | null, cut: mm of ribbon or FFC in one | null, each, quantity, runs}], the flat cables that are installed. One that is
  //          bought ready is a line of parts. The parts of one that is made here are lines too. Of one made to drawing nothing else is ordered.
  function quantities(product, children, build) { return counted(product, build, jobsOf(product, children, build)); }
  function counted(product, build, {complete, jobs, selected, designs}) {
    const lines = new Map(), {clean} = A.partParameters, FIELDS = ["comment", "footprint", "mpn", "manufacturer"], harness = [], flat = cablesOf(product);
    const line = (part, apart = null) => { const row = Object.fromEntries(FIELDS.map(k => [k, clean(part[k])])); return add(lines, JSON.stringify([...Object.values(row), apart]), () => ({...row, each: 0, uses: []})); };
    const placed = selected.map(s => ({id: s.path[0], project: s.owner, revision: s.revision?.id, variant: s.variant?.id ?? null, board: s.board}));
    const bom = G.WaffleRevisions.bom({id: product.id, name: product.name, documents: [], library: []}, {designs, children: s => s.path.length ? [] : placed});
    for (const l of bom.lines) {
      const row = line(l), refs = new Map();
      for (const {path: [instance], ref} of l.occurrences) add(refs, instance, () => []).push(ref);
      row.each += l.quantity;
      for (const [instance, list] of refs) row.uses.push({instance, refs: list});
    }
    for (const {id: mate, pins, harness: lead} of S.read(product).mates.values()) if (lead) {
      harness.push({mate, name: lead.name, wires: pins.length, quantity: build});
      for (const part of lead.parts) {
        const row = line(part);
        row.each += part.quantity;
        row.uses.push({mate, quantity: part.quantity});
      }
    }
    for (const {row, runs} of flat) for (const part of partsOf(row)) {
      // Without a number nothing says that two cables bought ready are the same.
      const l = line(part, row.supply === "ready" && !part.mpn ? row.id : null);
      l.each += runs.length;
      for (const {id: run} of runs) { const use = l.uses.find(u => u.run === run); if (use) use.quantity++; else l.uses.push({run, quantity: 1}); }
    }
    const [unplaced, unlisted] = [bom.unplacedOccurrences, bom.unlistedOccurrences].map(list => jobs.map(({source, name, revision, variants}) => {
      const mine = new Set(variants.flatMap(v => v.instances));
      return {source, name, revision, refs: [...new Set(list.filter(o => mine.has(o.path[0])).map(o => o.ref))].sort(natural)};
    }).filter(u => u.refs.length));
    return {complete: complete && !unlisted.length, build, own: ownParts(product), unplaced, unlisted,
      boards: jobs.flatMap(j => j.variants.map(v => ({job: j.key, source: j.source, name: j.name, revision: j.revision, variant: v.id === null ? null : {id: v.id, name: v.name}, each: v.instances.length, quantity: v.quantity, instances: v.instances}))),
      parts: [...lines.values()].map(l => ({...l, quantity: l.each * build})).sort((a, b) => FIELDS.reduce((d, k) => d || natural(a[k], b[k]), 0)), harness,
      cables: flat.map(({row, runs}) => ({cable: row.id, name: row.name, supply: row.supply, text: Sheet.describe(row), length: lengthOf(row), cut: Sheet.cutOf(row), each: runs.length, quantity: runs.length * build, runs: runs.map(r => r.id)}))};
  }
  // The flat cables that are installed: [{row, runs}], by name.
  function cablesOf(product) {
    const {cables, runs} = S.read(product), on = new Map();
    for (const run of runs.values()) add(on, run.cable, () => []).push(run);
    return [...on].filter(([id]) => cables.has(id)).map(([id, list]) => ({row: cables.get(id), runs: list.sort((a, b) => natural(a.name, b.name) || order(a.id, b.id))})).sort((a, b) => natural(a.row.name, b.row.name) || order(a.row.id, b.row.id));
  }
  const lengthOf = ({ends}) => ends.some(e => e.along === undefined) ? null : Math.max(...ends.map(e => e.along)) - Math.min(...ends.map(e => e.along));
  // What is ordered for one cable. A part that nobody chose is named by what it must be.
  function partsOf(row) {
    if (row.supply === "ready") return [{...row.bought, comment: (row.bought?.mpn ? "" : row.name + ", ") + (row.bought?.comment || Sheet.describe(row))}];
    if (row.supply === "drawing") return [];
    return [...(row.kind === "ribbon" ? row.ends.map(({part}) => ({...part, comment: part?.comment || "IDC socket, " + row.ways + " ways"})) : []), {...row.ribbon, comment: [row.ribbon?.comment, Sheet.describe(row)].filter(Boolean).join(", ")}];
  }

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
    const at = dateOf(date), chosen = jobsOf(product, children, build);
    return tablesOf(product, chosen, S.report(product, children), counted(product, build, chosen), at);
  }
  function tablesOf(product, {selected, complete}, report, amounts, date) {
    const {instances, mates, runs, interfaces} = S.read(product), nameOf = id => instances.get(id)?.name ?? "Removed board";
    // Each board by the interfaces of its own revision, which may have another name than in another one.
    const faces = new Map(selected.map(s => [s.path[0], new Map(s.interfaces.map(f => [f.id, f]))]));
    const end = e => [nameOf(e.instance), (faces.get(e.instance) ?? interfaces).get(e.interface)?.name ?? "", e.name ?? "", e.role ?? "", e.ref === undefined ? "" : e.ref + "." + e.terminal, e.net ?? ""];
    const ENDS = ["board", "connector", "contact", "role", "pin", "net"], heads = side => ENDS.map(k => [side + k, side + " " + k]);
    const wires = report.rows.map(r => [mates.get(r.mate).name, ...end(r.from), mates.get(r.mate).harness?.parts.find(p => p.id === r.via)?.comment ?? "", ...end(r.to), STATE[r.state], r.reason ?? ""]);
    // A conductor of a flat cable has a line for each plug after the first: from the one before it, or from the last one that it does join. The
    // state is that of the two ends of the line. The table has the column of the wires only then.
    const flat = report.wires.length > 0, blank = ENDS.map(() => ""), plugged = new Map(report.cables.map(c => [c.run, c.plugs.map((p, i) => p.instance ? i : -1).filter(i => i >= 0)]));
    if (flat) for (const row of wires) row.splice(1, 0, "");
    for (const w of report.wires) {
      const at = plugged.get(w.run), told = w.state === "joined" || w.state === "open", cells = i => w.ends[i] ? end(w.ends[i]) : blank;
      at.slice(1).forEach((to, k) => {
        const from = (told ? at.slice(0, k + 1).findLast(i => !w.lacks[i]) : undefined) ?? at[k], why = told ? w.lacks[from] ?? w.lacks[to] : w.reason ?? null;
        wires.push([runs.get(w.run).name, w.wire, ...cells(from), "", ...cells(to), STATE[told ? why ? "open" : "joined" : w.state], why ?? ""]);
      });
    }
    const uses = l => l.uses.map(u => u.mate || u.run ? (mates.get(u.mate) ?? runs.get(u.run)).name + (u.quantity > 1 ? " (" + u.quantity + ")" : "") : nameOf(u.instance) + " " + B.compress(u.refs)).sort(natural).join("; ");
    return {
      connections: sheet(product, "Connections", date, report.complete ? [] : [UNREAD], [["connection", "Connection"], ...(flat ? [["wire", "Wire", true]] : []), ...heads("From"), ["via", "Through"], ...heads("To"), ["state", "State"], ["reason", "Reason"]],
        wires.map((row, i) => [row, i]).sort(([a, i], [b, j]) => natural(a[0], b[0]) || i - j).map(([row]) => row)),
      quantities: sheet(product, "Quantities", date, [...(complete ? [] : [UNREAD]), ...(amounts.unlisted.length ? [refsOf(amounts.unlisted) + UNLISTED] : [])], [["type", "Type"], ["item", "Item"], ["footprint", "Footprint"], ["mpn", "Manufacturer part number"], ["manufacturer", "Manufacturer"],
        ["each", "Per product", true], ["quantity", "Quantity", true], ["uses", "Used on"]], [
        ...amounts.boards.map(b => ["Board", revised(b) + (b.variant ? " (" + b.variant.name + ")" : ""), "", "", "", b.each, b.quantity, b.instances.map(nameOf).sort(natural).join("; ")]),
        ...amounts.harness.map(h => ["Harness", h.name, "", "", "", 1, h.quantity, mates.get(h.mate).name]).sort((a, b) => natural(a[1], b[1]) || natural(a[7], b[7])),
        ...amounts.cables.filter(c => c.supply !== "ready").map(c => ["Cable", c.name + ", " + c.text + (c.supply === "drawing" ? ", to drawing" : "") + (c.supply === "parts" && c.cut !== null ? ". " + Math.round(c.cut * c.quantity) / 1000 + " m in all" : ""), "", "", "", c.each, c.quantity, c.runs.map(id => runs.get(id).name).join("; ")]),
        ...amounts.parts.map(l => ["Part", l.comment, l.footprint, l.mpn, l.manufacturer, l.each, l.quantity, uses(l)])])
    };
  }

  // ------------------------------------------------------------------ the gate
  const LABEL = Object.freeze({"row-unreadable": "Rows of the assembly", "child-unavailable": "Boards that cannot be read", "child-unreleased": "Unreleased boards", "child-newer": "Newer revisions",
    "source-unused": "Boards that are not installed", "child-nested": "Boards with an assembly of their own", "contact-missing": "Missing contacts", "contact-open": "Open contacts", "contact-twice": "Contacts used twice", "role-mismatch": "Contact roles",
    "nets-joined": "Nets joined outside a board", "pin-conflict": "Pin types", "cable-plug": "Cable connectors", "cable-unknown": "Cable wiring not known", "cable-wiring": "Cable wiring", "cable-changed": "Accepted cable wiring", "cable-unjudged": "Cable wiring not judged", "cable-unused": "Cables that are not installed",
    "cable-data": "Data for the cable maker", "cable-length": "Cable lengths", "cable-route": "Way of the cables", "pose-unresolved": "Board positions", "contact-apart": "Contacts that do not meet", "boards-collide": "Collisions",
    "boards-close": "Clearance between boards", "fit-unchecked": "Clearance not fully checked"});
  const row = (id, label, status, summary, more) => ({id, label, status, summary, overridable: true, items: [], more: 0, ...more});
  // The findings of the product itself, one row for each kind. A child that is not released is a hint in the report and
  // stops a release.
  function productRows(product, report, fit, {own, unplaced, unlisted}) {
    const kinds = new Map(), rows = [], {instances, mates, runs} = S.read(product);
    for (const f of [...report.findings, ...(fit?.findings || [])]) add(kinds, f.kind, () => []).push(f);
    if (!instances.size) rows.push(row("boards", "Boards", "fail", "This product has no boards.", {overridable: false}));
    for (const kind of [...new Set([...Object.keys(LABEL), ...kinds.keys()])]) {
      const found = kinds.get(kind);
      if (!found) continue;
      const stops = kind === "child-unreleased" || found.some(f => f.severity === "Error");
      rows.push(row(kind, LABEL[kind] ?? kind, stops ? "fail" : "warn", found[0].text + (found.length > 1 ? " And " + (found.length - 1) + " more." : ""),
        {overridable: found.every(f => f.overridable), items: found.slice(0, 50).map(f => ({text: f.text, level: f.severity === "Error" ? "fail" : "warn", ends: f.ends})), more: Math.max(0, found.length - 50)}));
    }
    // Nobody can make a cable that is not told in full. One that is bought ready has its number for that.
    const unsaid = cablesOf(product).flatMap(({row}) => { const lost = Sheet.lacks(row), bought = row.supply === "ready"; return lost.length ? [{text: row.name + ": " + lost.join(", ") + (lost.length > 1 ? " are" : " is") + " not known.", level: bought ? "warn" : "fail"}] : bought && !row.bought?.mpn ? [{text: row.name + " is bought ready and has no part number.", level: "warn"}] : []; });
    // One number buys one kind of cable.
    const numbers = new Map();
    for (const {row} of cablesOf(product)) if (row.supply === "ready" && row.bought?.mpn && !Sheet.lacks(row).length) add(numbers, JSON.stringify([row.bought.mpn, row.bought.manufacturer ?? ""]), () => []).push(row);
    for (const [first, ...rest] of numbers.values()) { const other = rest.filter(r => !Sheet.alike(first, r)); if (other.length) unsaid.push({text: first.bought.mpn + " is the part number of " + [first, ...other].map(r => r.name).join(" and ") + ", which differ in length or wiring.", level: "fail"}); }
    if (unsaid.length) rows.push(row("cable-data", LABEL["cable-data"], unsaid.some(i => i.level === "fail") ? "fail" : "warn", unsaid[0].text + (unsaid.length > 1 ? " And " + (unsaid.length - 1) + " more." : ""), {items: unsaid}));
    if (!mates.size && !runs.size) rows.push(row("connections", "Connections", "skip", "This product has no connections, so none were checked."));
    else if (report.complete && !report.findings.some(f => f.severity !== "Hint")) rows.push(row("connections", "Connections", "pass", count(report.rows.length + report.wires.filter(w => w.state !== "unused").length, "wire") + " checked."));
    if (!fit) rows.push(row("fit", "Positions and clearance", "skip", "Not checked."));
    else if (!fit.findings.length) rows.push(row("fit", "Positions and clearance", "pass", "No board touches or comes too near another."));
    if (own) rows.push(row("own-parts", "Parts of the product project", "warn", count(own, "part") + " in this project's own documents " + (own === 1 ? "is" : "are") + " on no installed board and not included."));
    if (unplaced.length) rows.push(row("unplaced-parts", "Parts on no board", "warn", refsOf(unplaced) + "In the schematic but on no board, and not included."));
    if (unlisted.length) rows.push(row("unlisted-parts", "Parts not in the schematic", "warn", refsOf(unlisted) + UNLISTED, {incomplete: true}));
    return rows;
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
    const options = {variants: job.variants.map(v => v.id === null ? null : {id: v.id}), git: {available: false, reason: "Made from the saved " + title + "."}, unsaved: false, odbEnabled, toolVersion};
    const preflight = R.preflight(job.design, set, options);
    const rows = preflight.checks.map(({fix, ...c}) => {
      const reason = c.overridable === false ? null : recorded(job.entry, c);
      return {...c, id: job.key + "/" + c.id, label: title + ": " + c.label, overridable: c.overridable !== false, job: job.key, ...(reason && {carried: {reason, from: title}})};
    });
    if (job.unread) rows.unshift(row(job.key + "/models", title + ": 3D models", "warn", job.unread, {job: job.key, incomplete: true}));
    if (!makesBoard(set, options)) rows.unshift(row(job.key + "/fabrication", title + ": Fabrication files", "fail", "The output job set " + set.name + " makes no Gerber, IPC-2581 or ODB++ files, so the board cannot be ordered from this release.", {job: job.key}));
    return {rows, make: more => R.releaseSync(job.design, set, {...options, preflight, provenance: job.child.provenance, ...more})};
  }
  function gate(product, children, options) {
    const chosen = jobsOf(product, children, options.build, options), report = options.report ?? S.report(product, children);
    fillModels(chosen.jobs, options);
    return [...productRows(product, report, options.fit, counted(product, options.build, chosen)), ...chosen.jobs.flatMap(job => childRows(job, options).rows)];
  }

  // ------------------------------------------------------------------ the release
  // Whether a file of the job shows the 3D models of parts.
  const showsModels = (job, options) => J.translatorNeeds(job.set, options).some(id => G.WafflePartModels.writers.has(id));
  // The unread 3D models of what is ordered: of the parts that the populations in use fit, on the board or the boards of its panel.
  function unreadModels({design, set, variants}) {
    const V = G.WaffleVariants, defs = new Map(design.library.map(d => [d.id, d])), {sourceBoards} = J.selection(design, set);
    return G.WafflePartModels.files({...design, variants: []}, variants.flatMap(({id}) => {
      const fitted = V.includer(design, id, defs), shown = i => { const other = V.modelDef(design, i, defs, id); return other ? {kind: "part", def: other.id} : i; };
      return sourceBoards.map(d => ({...d, items: d.items.filter(i => i.kind === "part" && fitted(i)).map(shown)}));
    }));
  }
  const models = (product, children, options) => jobsOf(product, children, options.build, options).jobs.filter(job => showsModels(job, options))
    .flatMap(job => unreadModels(job).map(({slot: {model: {sha256, byteLength}}}) => ({source: job.source, sha256, byteLength})));
  // The release a child made of this revision itself: the newest one whose files are the ones made here.
  function ownRelease({owner, pcb, revision}, packages) {
    const found = R.list(owner).filter(r => r.revision === revision.letter && (r.board ?? pcb) === pcb && packages.every(p => {
      const theirs = new Map(r.packages.find(q => (q.variantId ?? null) === p.variantId)?.files.map(f => [f.path, f.stable])), both = p.files.filter(f => f.stable && theirs.has(f.path));
      return both.length > 0 && both.every(f => theirs.get(f.path) === f.stable);
    }));
    return found.at(-1)?.id ?? null;
  }
  // Puts the files that were read into the designs, before any of them is checked. unread of a job: what its boards still lack, or null.
  function fillModels(jobs, options) {
    const using = jobs.filter(job => showsModels(job, options));
    for (const {design} of using) G.WafflePartModels.fill(design);
    for (const job of using) {
      const lost = [...new Set(unreadModels(job).map(({slot}) => slot.file || slot.name || "without a name"))].sort(natural);
      job.unread = !lost.length ? null : count(lost.length, "3D model") + " could not be read: " + lost.slice(0, 5).join(", ") + (lost.length > 5 ? " and " + (lost.length - 5) + " more" : "") +
        ". The files show a body drawn from the footprint instead, or none.";
    }
  }
  function release(product, children, options, tell) {
    const {build, fit} = options, notes = String(options.notes ?? "").slice(0, 4000), date = dateOf(options.date), chosen = jobsOf(product, children, build, {...options, release: true}), {jobs} = chosen, {instances, mates} = S.read(product);
    const report = S.report(product, children), amounts = counted(product, build, chosen), rows = productRows(product, report, fit, amounts);
    const given = (options.overrides || []).filter(o => typeof o?.reason === "string" && o.reason.trim()).map(o => ({check: o.check, reason: o.reason.trim().slice(0, 500)}));
    const reasons = () => [...given, ...rows.filter(r => r.carried && !given.some(o => o.check === r.id)).map(r => ({check: r.id, ...r.carried}))];
    const stop = () => { const blocked = R.blocking(rows, reasons()); if (blocked.length) throw Object.assign(Error("Not released. " + R.blockingMessage(blocked)), {gates: rows}); };
    stop();   // before the long checks of every board
    fillModels(jobs, options);
    const said = [REFERENCED, ...jobs.filter(job => job.unread).map(job => job.folder + ": " + job.unread)];
    const step = (index, label) => tell?.({index, total: jobs.length * 2, label});
    const makers = jobs.map((job, i) => { step(i, job.folder + ": checks"); const {rows: own, make} = childRows(job, options); rows.push(...own); return make; });
    stop();

    // A reason for a check that did not fail covers nothing, so the record does not have it.
    const failed = new Map(rows.filter(r => r.status === "fail").map(r => [r.id, r])), overrides = reasons().filter(o => failed.has(o.check)), revision = R.revisionOf(product, {}, options), name = freeName(R.packageName(product, {}, {date, revision}), new Set((options.taken || []).map(nameKey)));
    const files = [], packages = [], releases = new Map(), listed = [];
    let tool;
    jobs.forEach((job, i) => {
      const at = jobs.length + i;
      step(at, job.folder);
      const out = makers[i]({date, revision: job.revision.letter, overrides: overrides.filter(o => failed.get(o.check).job === job.key).map(o => ({check: o.check.slice(job.key.length + 1), reason: o.reason})),
        tell: e => step(at, job.folder + ": " + e.label),
        // Only a page can draw them.
        made: o => o.kind === "pdf" ? {files: [], warnings: [], status: "skipped", summary: "skipped", message: "The release of a product does not make PDF documents. Release this board from its own project for them."} : undefined});
      tool = out.record.tool;
      if (out.record.panel) said.push(job.folder + ": Made as the panel " + job.design.documents.find(d => d.id === out.record.panel).name + ". Its quantity is in single boards, not panels: " + job.quantity + ".");
      for (const note of job.child.notes || []) said.push(job.folder + ": " + note);
      releases.set(job.key, ownRelease(job, out.record.packages));
      for (const f of out.files) files.push({name: name + "/" + job.folder + "/" + f.name, data: f.data});
      for (const p of out.packages) {
        for (const f of p.files) listed.push({path: job.folder + "/" + f.name, bytes: f.bytes, sha256: f.sha256});
        for (const o of p.manifest.outputs) if (o.status === "error" || o.status === "failed" && !p.ok || o.status === "skipped" && o.message !== "Disabled.") said.push(job.folder + ": " + o.label + ": " + (o.message || o.summary));
      }
      for (const p of out.record.packages) packages.push({...p, variant: revised(job) + " / " + (p.variant ?? "Base"), variantId: job.source + "/" + (p.variantId ?? ""), name: job.folder + "/" + p.name});
    });

    const placed = ({project, pcb, revision, key, variants}) => variants.flatMap(v => v.instances.map(id => ({id, name: instances.get(id).name, source: instances.get(id).source, project, pcb, revision, variant: v.id, release: releases.get(key)})));
    const made = {quantity: build, report: J.sha256(R.canon(report.wires.length ? [report.rows, report.wires] : report.rows)), ...(amounts.cables.length && {cables: amounts.cables}), instances: jobs.flatMap(placed).sort((a, b) => order(a.id, b.id))};
    const gates = rows.map(({id, label, status, summary}) => ({id, label, status, summary})), {connections, quantities: totals} = tablesOf(product, chosen, report, amounts, date);
    const ok = packages.every(p => p.ok), top = [["Connections.csv", B.csv(connections)], ["Quantities.csv", B.csv(totals)]];
    const own = ([path, data]) => { const bytes = J.utf8(data); files.push({name: name + "/" + path, data: bytes}); return {path, bytes: bytes.length, sha256: J.sha256(bytes), stable: R.stableHash(bytes)}; };
    const taken = new Set(), {selected} = chosen, boards = new Map(selected.map(s => [s.path[0], instances.get(s.path[0]).name]));
    for (const {row, runs} of cablesOf(product)) {
      const each = amounts.cables.find(c => c.cable === row.id), here = report.cables.filter(c => c.cable === row.id);
      top.push(["Cables/" + freeName(J.safe(row.name).replace(/\//g, "-") || "Cable", taken) + ".html", Sheet.page(row, {product: product.name || "Product", revision, date: J.dateText(date), quantity: each.quantity + (build > 1 ? " (" + each.each + " for each of " + build + " products)" : ""), installed: runs.map(r => r.name),
        assumed: G.WaffleAssemblyCable.assumedAt(here.flatMap(c => c.plugs.filter(p => p.assumed).map(p => [boards.get(p.instance) + " " + p.ref, p.one])))})]);
    }
    const mine = top.map(own);
    mine.push(own(["assembly.json", JSON.stringify({format: "waffle-assembly-release-1", name, product: {id: product.id, name: product.name}, revision, date: date.toISOString(), ok, tool: {name: "Waffle", version: tool}, notes, about: said,
      build: made, jobs: jobs.map(j => ({...shown(j), release: releases.get(j.key)})), gates, overrides, files: [...listed, ...mine.map(({stable, ...f}) => f)]}, null, 2) + "\n"]));
    // The parts of the harnesses and the flat cables, in the form in which a release keeps its bill of materials.
    const leads = [...mates.values()].flatMap(m => (m.harness?.parts || []).map((p, i) => [(m.name + " part " + (i + 1)).replace(/,/g, " "), p.comment ?? "", p.footprint ?? "", p.mpn ?? "", 0]));
    leads.push(...cablesOf(product).flatMap(({row}) => (row.supply === "drawing" ? [{comment: Sheet.describe(row) + ", to drawing"}] : partsOf(row)).map((p, i) => [(row.name + " part " + (i + 1)).replace(/,/g, " "), p.comment ?? "", "", p.mpn ?? "", 0])));
    packages.push({variant: "Product", variantId: "", name, ok: true, files: mine, archive: null, bom: leads});
    const designHash = R.designHash(product);
    const record = {id: "r" + J.sha256(R.canon([name, date.toISOString(), designHash, packages.map(p => p.files.map(f => f.sha256))])).slice(0, 12), name, date: date.toISOString(), revision, job: "Assembly", from: null,
      package: {mode: "folder"}, tool, git: null, designHash, notes, overrides, gates: gates.map(({label, ...g}) => g), ok, packages, build: made};
    return {name, ok, complete: !rows.some(r => r.incomplete), files, record, notes: said};
  }
  // unchanged(): whether the product and every child are still what the release was made from. write(files) stores them.
  // add(record) is the host's edit that calls WaffleRelease.add, also on a released revision of the product: the record is no part of its
  // design (WaffleRevisionRecord.allow). A build that was not written is never recorded.
  async function finish({files, record}, {unchanged, write, add}) {
    if (await unchanged() !== true) fail("The product or one of its boards changed while the release was made. Nothing was written. Release it again.");
    await write(files);
    return add(record);
  }
  return Object.freeze({LABEL, quantities, plan, tables, gate, models, release, finish});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyRelease;
