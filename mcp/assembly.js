"use strict";
// Product assemblies for the MCP server (mcp/assembly.py), over app/packages/assemblies/.
//   op assembly_sources  {edits, attempt}          -> the projects a call needs: {sources: [{key, path, revisions, working}]}
//   op assembly_child    {keys, working, manufacturing, notes}  takes the project folder-project.js read beside the bound
//                                                  one, for a release with the import data its files are made with
//   op assembly_missing  {keys, reason, text}      or why it could not be read
//   op assembly_models   {release, ...}            what the call needs of the STEP files the children only refer to:
//                                                  {models: [{key, sha256, byteLength, shape, text}], enclosures: [{key, pcb, digest}]}
//                                                  shape: its text goes to model_shape (headless.js). text: its bytes to assembly_model
//   op assembly_enclosure_files {ref, digests}     body: an import record of a child -> {files}, the enclosures' files it keeps
//   op assembly_enclosure {key, pcb, digest}       body: the bytes of that file. The board has its enclosure then
//   op assembly_report   {section, uses, trace, attempt, build, gap, offset, limit}
//   op assembly_edit     {edits}                   on the working copy
//   op assembly_plan     {build, date, overrides, ...}  the checks and board orders of a release
//   op assembly_release  the same                       its files, fetched with release_file; assembly_record adds the record
// The children wait here from one op to the next, as WaffleAssembly takes them. A user names rows, interfaces and
// contacts by ID or name; the stored rows hold IDs only.
globalThis.WaffleAssemblyHeadless = (() => {
  const G = globalThis, S = G.WaffleAssembly;
  const fail = m => { throw Error(m); };
  const quote = v => JSON.stringify(v);
  const text = (a, b) => a < b ? -1 : a > b ? 1 : 0, byName = (a, b) => text(a.name, b.name) || text(a.id, b.id);
  const added = path => "add:" + path; // the key of a child an add_board edit names by its path
  let children = new Map();
  // The decoded children go, and what was read of their STEP files (part-models.js) with them.
  function letGo(ctx) {
    children = new Map();
    G.WafflePartModels?.forget(ctx.project());
    G.WafflePartModels?.clear();
  }

  // ------------------------------------------------------------------ names
  // One row of a list by its ID or name. A name that several have is refused.
  function one(rows, ref, arg, what, hint) {
    const list = [...rows], key = String(ref).trim().toLowerCase(), hit = list.find(r => r.id === ref);
    if (hit) return hit;
    const exact = list.filter(r => r.name === ref), found = exact.length ? exact : list.filter(r => r.name.toLowerCase() === key);
    if (found.length > 1) fail(arg + ": Several rows are called " + quote(ref) + ". Give the ID of one: " + found.map(r => r.id + (r.type ? " (" + r.type + ")" : "")).join(", ") + ".");
    return found[0] || fail(arg + ": There is no " + what + " " + quote(ref) + ". " + hint);
  }
  const LISTED = "assembly_report lists the rows of this product with their IDs and names.";
  const source = (model, ref, arg) => one(model.sources.values(), ref, arg, "board source", LISTED);
  const instance = (model, ref, arg) => one(model.instances.values(), ref, arg, "installed board", LISTED);
  const mate = (model, ref, arg) => one(model.mates.values(), ref, arg, "connection", LISTED);
  const cable = (model, ref, arg) => one(model.cables.values(), ref, arg, "cable", LISTED), installed = (model, ref, arg) => one(model.runs.values(), ref, arg, "installed cable", LISTED);
  const anyRow = (model, ref, arg) => model.interfaces.get(ref) || model.problems.find(p => p.id === ref) ||
    one([model.sources, model.instances, model.mates, model.cables, model.runs].flatMap(rows => [...rows.values()]), ref, arg, "row", LISTED);
  // The selection of an installed board, for its interfaces, or why it cannot be read.
  function chosen(p, ref, arg) {
    const {id, name} = instance(S.read(p), ref, arg), {selected, missing} = S.select(p, children), hit = selected.find(s => s.path[0] === id);
    const why = missing.find(m => m.instance === id) || missing.find(m => m.source === S.read(p).instances.get(id).source);
    return hit || fail(arg + ": The contacts of " + name + " cannot be read. " + (why?.text || ""));
  }
  function face(selection, ref, arg) {
    const list = selection.interfaces, have = list.length ? "It has " + list.map(f => f.name).sort(text).join(", ") + "." : "Publish one first: run_command publish_interface in its project, or the publish edit here.";
    if (ref === undefined && list.length !== 1) fail(arg + ": Name the interface of the board after the board. " + have);
    return ref === undefined ? list[0] : one(list, ref, arg, "interface", have);
  }
  const contact = (row, ref, arg) => one(row.contacts, ref, arg, "contact", row.name + " has " + row.contacts.slice(0, 40).map(c => c.name).join(", ") + ".");
  // [board, interface?] -> the end of a connection
  function endOf(p, [board, name], arg) {
    const selection = chosen(p, board, arg), row = face(selection, name, arg);
    return {ids: [selection.path[0], row.id], row};
  }
  // [board, interface?, contact] -> {instance, contact}
  function contactOf(p, path, arg) {
    const {ids, row} = endOf(p, path.slice(0, -1), arg);
    return {instance: ids[0], contact: contact(row, path.at(-1), arg).id};
  }
  // What a product stores of a revision the user names: a letter, an ID, or "working" for the saved design.
  function revisionOf(child, ref, arg) {
    const {owner} = child, R = G.WaffleRevisionStore, found = ref === "working" ? null : R.find(owner, ref);
    if (ref === "working") return ref;
    if (!found) fail(arg + ": " + owner.name + " has no revision " + quote(ref) + ". " + (owner.revisions?.length ? "It has " + owner.revisions.map(r => r.letter + " (" + r.status + ")").join(", ") + "." : "It has none yet.") +
      " \"working\" uses its saved design.");
    const away = R.unavailable(owner).find(x => x.id === found.id);
    if (away) fail(arg + ": Rev " + found.letter + " of " + owner.name + " cannot be used: " + away.reason);
    return {id: found.id, root: found.root, letter: found.letter};
  }
  const loaded = (key, arg) => { const child = children.get(key); return child?.owner ? child : fail(arg + ": The project cannot be read. " + (child?.text || "")); };
  function variantOf(design, ref, arg) {
    const all = G.Waffle.variants.list(design), have = all.length ? "It has " + all.map(v => v.name).join(", ") + ", or null for the base design." : "It has no variants: give null for the base design.";
    if (ref === undefined && all.length) fail(arg + ": Choose the variant that is installed. " + have);
    return ref == null ? null : one(all, ref, arg, "variant", have).id;
  }

  // ------------------------------------------------------------------ the projects to read
  // key: the ID of a source row, or the path an add_board edit gives. revisions: the ones to read, by ID or letter.
  // Names and paths are followed through the edits, since a later one may use what an earlier one gave.
  function sources({edits = [], attempt}, ctx) {
    const p = ctx.project(), model = S.read(p), rows = new Map(), names = new Map([...model.sources.values(), ...model.instances.values()].map(r => [r.id, {row: r.source ?? r.id, name: r.name}]));
    letGo(ctx);
    const ask = (row, revision) => { if (revision === "working") row.working = true; else if (revision !== undefined) row.revisions.push(revision.id ?? revision); };
    const named = ref => [...names].filter(([id, {name}]) => id === ref || name.toLowerCase() === String(ref).trim().toLowerCase()).map(([, entry]) => entry);
    if (edits.some(e => e.op !== "remove") || !edits.length) for (const s of model.sources.values()) if (s.project.id !== p.id) {
      const row = {key: s.id, path: s.project.path || "", revisions: [], working: false};
      ask(row, s.revision);
      rows.set(s.id, row);
    }
    for (const {op, id, name, path, project, revision} of [...edits, ...(attempt ? [attempt] : [])]) {
      if (op === "add_board") {
        const key = added(project), row = rows.get(key) || {key, path: project, revisions: [], working: false};
        rows.set(key, row);
        ask(row, revision);
        continue;
      }
      if (revision !== undefined) // A name nothing has is refused by the edit itself. The source of an added board has its project's name, known only once it is read.
        for (const key of new Set([...named(id).map(e => e.row), ...[...rows.keys()].filter(k => k.startsWith("add:"))])) { const row = rows.get(key); if (row) ask(row, revision); }
      if (path !== undefined) for (const {row} of named(id)) { const at = rows.get(row); if (at) at.path = path; }
      if (op === "set" && name !== undefined) for (const entry of named(id)) entry.name = name;
    }
    return {sources: [...rows.values()]};
  }
  // The clearance of the boards that have a position.
  const placed = p => [...S.read(p).instances.values()].some(i => i.pose), clearance = (p, gap) => G.WaffleAssemblyFit.clearance(p, children, {gap});
  // A board is measured when it has a position and, for the checks of a release, when its own rules measure bodies. Those checks
  // also tell which models the files would lack, so a dry run reads the same as the release.
  function models({release, ...a}, ctx) {
    const p = ctx.project(), PM = G.WafflePartModels, {instances} = S.read(p), files = new Map(), enclosures = new Map();
    const ask = (key, {sha256, byteLength}, use) => { const id = key + " " + sha256; files.set(id, {...(files.get(id) || {key, sha256, byteLength}), [use]: true}); };
    for (const {path, project, board} of S.select(p, children).selected) {
      const {source: key, pose} = instances.get(path[0]), doc = project.documents.find(d => d.id === board), e = G.WaffleMCAD.peek(doc)?.enclosure;
      if (!pose && !(release && PM.measured(project, doc))) continue;
      for (const ref of PM.wanted(project, [doc])) ask(key, ref, "shape");
      if (e?.digest && typeof e.text !== "string") enclosures.set(key, {key, pcb: board, digest: e.digest});
    }
    if (release) for (const {source, ...ref} of G.WaffleAssemblyRelease.models(p, children, a)) ask(source, ref, "text");
    return {models: [...files.values()], enclosures: [...enclosures.values()]};
  }
  const bytes = body => G.WaffleBase64.decode(body);
  function model({sha256, byteLength}, _, body) {
    G.WafflePartModels.keep([{key: sha256 + "/" + byteLength, bytes: bytes(body)}]);
    return {};
  }
  function enclosureFiles({ref, digests}, _, body) {
    const I = G.WaffleImportSidecars;
    let entry;
    try { entry = I.restore(I.parse(bytes(body), ref)); } catch { return {files: []}; } // silent: probe. The clearance names an enclosure that was not read.
    const {provenance: from, index: {inputs}} = entry;
    return {files: digests.flatMap(digest => {
      const file = G.WaffleMCAD.enclosureFile(from, digest), input = file && inputs[from.files.indexOf(file)];
      return input ? [{digest, kind: "source", path: I.logical(input.sha256), sha256: input.sha256, byteLength: input.byteLength, bindingPath: ref.path, inputId: input.id}] : [];
    })};
  }
  function enclosure({key, pcb, digest}, ctx, body) {
    const p = ctx.project(), M = G.WaffleMCADStep, step = new TextDecoder().decode(bytes(body)), {instances} = S.read(p);
    const doc = S.select(p, children).selected.find(s => s.board === pcb && instances.get(s.path[0]).source === key).project.documents.find(d => d.id === pcb);
    if (M.digest(step) !== digest) return {};
    try { M.attach(doc, M.enclosure(step, G.WaffleMCAD.peek(doc).enclosure)); } catch {} // silent: probe. The clearance names an enclosure that was not read.
    return {};
  }
  const keep = (keys, child) => { for (const key of keys) children.set(key, child); return {}; };

  // ------------------------------------------------------------------ the report
  const RANK = ["Error", "Warning", "Hint"];
  const countOf = findings => Object.fromEntries(RANK.map(s => [s.toLowerCase() + "s", findings.filter(f => f.severity === s).length]));
  const CHECKS = ["rows", "children", "revisions", "contacts", "fitted parts", "nets", "roles", "pin types"];
  function table(p, model, report, section, uses) {
    const state = new Map(report.sources.map(s => [s.source, s])), {selected} = S.select(p, children), at = new Map(selected.map(s => [s.path[0], s]));
    const used = uses === undefined ? null : new Set([...model.sources.values()].filter(s => [s.id, s.project.id].includes(uses) || s.name.toLowerCase() === uses.trim().toLowerCase()).map(s => s.id));
    if (used && !used.size) fail("uses: No board source has the ID, project ID or name " + quote(uses) + ". " + LISTED);
    const installed = () => [...model.instances.values()].filter(i => !used || used.has(i.source)).sort(byName);
    if (section === "instances") return installed().map(({id, name, source: from, variant, pose}) => {
      const s = model.sources.get(from), chosen = at.get(id);
      return {instance: id, name, source: from, source_name: s?.name ?? null, project: s?.project.id ?? null, pcb: s?.pcb ?? null, ...(({letter, status, newer, reason}) => ({letter, status, newer, reason}))(state.get(from) || {}),
        variant, variant_name: chosen?.variant?.name ?? null, read: !!chosen, placed: !!pose};
    });
    if (section === "interfaces") {
      const seen = new Set();
      return installed().filter(i => at.has(i.id) && !seen.has(i.source) && seen.add(i.source)).flatMap(i => at.get(i.id).interfaces.map(f => ({source: i.source, source_name: model.sources.get(i.source).name, interface: f.id, name: f.name,
        kept_in: f.project === undefined ? "child" : "product", contacts: f.contacts.map(({id, name, role = "", required}) => ({contact: id, name, role, required: required === true}))})));
    }
    if (section === "cables") return cables(p, model, report);
    return [...report.rows.map(r => ({connection: model.mates.get(r.mate).name, ...r})), ...report.wires.map(w => ({connection: model.runs.get(w.run).name, ...w}))];
  }
  // Each installed flat cable, its sockets numbered as they lie along it. proposal: what an unknown connector may be, with the reason, for
  // the user to confirm. It is used nowhere.
  const cables = (p, model, report) => report.cables.map(({run, cable: id, wiring, judged, plugs}) => {
    const row = model.cables.get(id), {kind, ways, pitch, supply} = row;
    return {name: model.runs.get(run).name, run, cable: {id, name: row.name, kind, ways, pitch, supply}, wiring, judged, ends: plugs.map((plug, k) => {
      const {along, face, stripe, clamp} = row.ends.find(e => e.id === plug.end), asks = ["entry", "contacts", "first", "changed", "differ"].includes(plug.state);
      return {number: k + 1, ...plug, along, face, stripe, clamp, ...(plug.instance && {board: model.instances.get(plug.instance)?.name}), ...(asks && {proposal: S.connector(p, children, [plug.instance, plug.interface], kind)})};
    })};
  });
  // The same product with another revision or variant, compared with it as it is. Nothing is kept.
  function tried(p, before, {id, revision, variant}) {
    const copy = {...p}, model = S.read(p), sources = [...model.sources.values()];
    // A child's only board often has the child's name. A revision then means the source, as in update_revision.
    const row = variant !== undefined ? instance(model, id, "try.id") : anyRow({...model, instances: new Map(sources.some(s => s.name === id) ? [] : model.instances)}, id, "try.id");
    if (["mate", "cable", "run"].includes(row.type)) fail("try.id: " + quote(id) + " is a connection or a cable. Name a board source or an installed board.");
    apply(copy, {op: variant !== undefined ? "set" : "update_revision", id: row.type === "instance" && revision !== undefined ? row.source : row.id,
      ...(revision !== undefined && {revision, ...(row.type === "instance" && {instances: [row.id]})}), ...(variant !== undefined && {variant})}, "try");
    const after = S.report(copy, children), {complete, changes, added, gone} = S.compare(before, after);
    return {complete, counts: countOf(after.findings), changes, findings: {new: added, gone}};
  }
  function report(a, ctx) {
    if (a.attempt && (a.section === "clearance" || a.gap !== undefined)) fail("try: It compares the contacts and connections, not the clearance. Leave out " + (a.gap !== undefined ? "gap" : "section clearance") + ", or change the product and ask for section clearance.");
    const p = ctx.project(), model = S.read(p), section = a.section || (a.uses !== undefined ? "instances" : "findings"), r = S.report(p, children);
    if (a.gap !== undefined && section !== "clearance") fail("gap: It is the least distance between boards in section clearance, not in " + section + ".");
    if (a.uses !== undefined && section !== "instances") fail("uses: It lists the installed boards of one child, in section instances, not in " + section + ".");
    const names = new Map([...model.sources.values()].map(s => [s.id, s.name])), design = {sources: r.sources.map(s => ({...s, name: names.get(s.source)}))};
    const head = {complete: r.complete, blocking: countOf(r.findings).errors, findings: countOf(r.findings),
      examined: {...G.Waffle.examined([], CHECKS, r.rows.length + r.wires.length), sources: model.sources.size, instances: model.instances.size, connections: model.mates.size + model.runs.size, not_checked: ["placement and clearance"]}};
    if (a.attempt) {
      const {complete, counts, changes, findings} = tried(p, r, a.attempt), {items, total, next_offset} = ctx.page(changes, a);
      return {...head, complete, blocking: counts.errors, findings: counts, total, next_offset, untrusted_design_text: {...design, changes: items, findings}};
    }
    if (a.trace) {
      const at = contactOf(p, a.trace, "trace"), path = S.trace(r, at.instance, at.contact), parts = new Map([...model.mates.values()].flatMap(m => (m.harness?.parts || []).map(part => [m.id + " " + part.id, part])));
      return {...head, untrusted_design_text: {...design, ...at, net: path.group?.members ?? null, rows: [...path.rows, ...path.wires], through: path.through.map(t => ({...t, ...parts.get(t.mate + " " + t.part)}))}};
    }
    let items = r.findings;
    if (section === "quantities" || section === "outputs") {
      const D = G.WaffleAssemblyRelease, out = section === "outputs" ? D.plan(p, children, a.build ?? 1, a) : D.quantities(p, children, a.build ?? 1);
      head.complete &&= out.complete;
      head.build = a.build ?? 1;
      items = section === "outputs" ? out.jobs : out.parts;
      if (section === "quantities") Object.assign(design, {boards: out.boards, harness: out.harness, cables: out.cables, unplaced: out.unplaced, unlisted: out.unlisted});
    } else if (section === "clearance") {
      const fit = clearance(p, a.gap), names = new Map([...model.mates.values()].map(m => [m.id, m.name]));
      items = fit.findings;
      Object.assign(head, {complete: r.complete && fit.complete, gap: fit.gap, findings: countOf(items), blocking: countOf(items).errors});
      head.examined.not_checked = [];
      Object.assign(design, {connections: fit.mates.map(m => ({connection: names.get(m.mate), ...m})), cables: G.WaffleAssemblyFit.cables(p, children, {propose: true}).cables, simplified: fit.simplified.slice(0, 100), simplified_total: fit.simplified.length});
    } else if (section !== "findings") items = table(p, model, r, section, a.uses);
    const shown = ctx.page(items, a);
    return {section, ...head, total: shown.total, next_offset: shown.next_offset, untrusted_design_text: {...design, items: shown.items}};
  }

  // ------------------------------------------------------------------ edits
  const inOrder = row => G.WaffleAssemblyCable.inOrder(row.ends);
  const endRow = (row, ref, arg) => inOrder(row).find((e, k) => e.id === ref || String(k + 1) === String(ref)) || fail(arg + ": " + row.name + " has no end " + quote(ref) + ". Give a number from 1 to " + row.ends.length + ", or an ID.");
  // Each turns the names of one edit into IDs and hands it to WaffleAssembly.edit, which checks and applies it.
  const EDITS = {
    add_board(p, {name, project, board, revision, variant}, at) {
      const child = loaded(added(project), at + ".project"), {owner} = child, pin = revisionOf(child, revision, at + ".revision");
      const design = S.designAt(children, child, pin), boards = design.documents.filter(d => d.kind === "pcb"), have = "It has " + boards.map(d => d.name).join(", ") + ".";
      if (board === undefined && boards.length !== 1) fail(at + ".board: " + (boards.length ? "Choose one board of " + owner.name + ". " + have : owner.name + " has no board."));
      const {id: pcb} = board === undefined ? boards[0] : one(boards, board, at + ".board", "board", have);
      const out = S.edit(p, {op: "add_board", name, project: {id: owner.id, name: owner.name, path: project}, pcb, revision: pin, variant: variantOf(design, variant, at + ".variant")}, children);
      // The row it uses is the one with this path, new or not.
      for (const s of S.read(p).sources.values()) if (s.project.id === owner.id && s.project.path === project) children.set(s.id, child);
      return out;
    },
    set(p, {id, name, variant, path}, at) {
      const model = S.read(p), row = (variant !== undefined ? instance : path !== undefined ? source : anyRow)(model, id, at + ".id"), values = {...(name !== undefined && {name})};
      if (variant !== undefined) {
        if (path !== undefined) fail(at + ".path: Only a board source has a path, and " + quote(id) + " is an installed board, which has the variant. Use two edits.");
        values.variant = variant && variantOf(S.designAt(children, loaded(row.source, at + ".variant"), model.sources.get(row.source).revision), variant, at + ".variant");
      }
      if (path !== undefined) values.project = {...row.project, path};
      return S.edit(p, {op: "set", id: row.id, values});
    },
    remove: (p, {id}, at) => S.edit(p, {op: "remove", id: anyRow(S.read(p), id, at + ".id").id}),
    connect(p, {id, name, from, to, pins, harness}, at) {
      const a = endOf(p, from, at + ".from"), b = endOf(p, to, at + ".to"), other = new Map(b.row.contacts.map(c => [c.name, c.id]));
      const wires = pins ? pins.map((w, k) => ({from: contact(a.row, w.from, at + ".pins[" + k + "].from").id, to: contact(b.row, w.to, at + ".pins[" + k + "].to").id, ...(w.via !== undefined && {via: w.via})})) :
        a.row.contacts.filter(c => other.has(c.name)).map(c => ({from: c.id, to: other.get(c.name)}));
      if (!wires.length) fail(at + ".pins: " + a.row.name + " and " + b.row.name + " have no contact name in common. Give the pairs.");
      return S.edit(p, {op: "connect", ...(id !== undefined && {id: mate(S.read(p), id, at + ".id").id}), name, from: a.ids, to: b.ids, pins: wires, harness});
    },
    copy_pairing: (p, {id, copies}, at) => S.edit(p, {op: "copy_pairing", mate: mate(S.read(p), id, at + ".id").id,
      to: copies.map(({name, from, to}, k) => ({name, from: endOf(p, from, at + ".copies[" + k + "].from").ids, to: endOf(p, to, at + ".copies[" + k + "].to").ids}))}, children),
    update_revision(p, {id, revision, instances}, at) {
      const model = S.read(p), row = source(model, id, at + ".id"), before = new Set(model.sources.keys()), child = loaded(row.id, at + ".id");
      const out = S.edit(p, {op: "update_revision", source: row.id, revision: revisionOf(child, revision, at + ".revision"), instances: instances?.map((ref, k) => instance(model, ref, at + ".instances[" + k + "]").id)});
      for (const key of S.read(p).sources.keys()) if (!before.has(key)) children.set(key, child);
      return out;
    },
    place(p, {id, pose}, at) {
      const row = instance(S.read(p), id, at + ".id"), on = pose?.on && contactOf(p, pose.on, at + ".pose.on");
      return S.edit(p, {op: "place", instance: row.id, pose: pose && {datum: pose.datum ? contactOf(p, [row.id, ...pose.datum], at + ".pose.datum").contact : null, on: on || null, at: pose.at || [0, 0, 0], turn: pose.turn || [0, 0, 0]}});
    },
    // The position a direct connection gives, stored like any other: the connection does not hold the board there.
    seat(p, {id, connection, height}, at) {
      const model = S.read(p), row = instance(model, id, at + ".id");
      return S.edit(p, {op: "place", instance: row.id, pose: G.WaffleAssemblyFit.seat(p, children, mate(model, connection, at + ".connection").id, {instance: row.id, height})});
    },
    // The end of a cable is named by its number along it, or by its ID.
    connect_cable(p, {id, name, like, cable: which, plugs}, at) {
      const model = S.read(p), known = ref => ref === undefined ? undefined : installed(model, ref, at + (ref === id ? ".id" : ".like")), old = known(id), copy = known(like), made = which && typeof which === "object";
      const row = made ? null : which === undefined ? model.cables.get((old || copy)?.cable) : cable(model, which, at + ".cable");
      return S.edit(p, {op: "connect_cable", ...(old && {id: old.id}), ...(copy && {like: copy.id}), ...(name !== undefined && {name}), ...(which !== undefined && {cable: made ? which : row.id}),
        ...(plugs && {plugs: plugs.map(({on, end, ...plug}, k) => (made && end !== undefined ? fail(at + ".plugs[" + k + "].end: The plugs of a new cable go in the order of its ends. Leave end out.") : {...plug, on: endOf(p, on, at + ".plugs[" + k + "].on").ids, ...(end !== undefined && row && {id: endRow(row, end, at + ".plugs[" + k + "].end").id})}))})}, children);
    },
    set_cable(p, {id, cable: values}, at) {
      const row = cable(S.read(p), id, at + ".id"), ends = inOrder(row);
      return S.edit(p, {op: "set_cable", id: row.id, values: {...values, ...(values.ends && {ends: values.ends.map(({id, ...end}, k) => ({...end, id: id ?? ends[k]?.id}))})}}, children);
    },
    set_connector: (p, {connector, contact_side: contacts, kind, entry, first, source}, at) => S.edit(p, {op: "set_connector", on: endOf(p, connector, at + ".connector").ids, ...Object.fromEntries(Object.entries({kind, entry, contacts, first, source}).filter(([, v]) => v !== undefined))}, children),
    accept_wiring: (p, {id, wiring}, at) => S.edit(p, {op: "accept_wiring", run: installed(S.read(p), id, at + ".id").id, wiring}, children),
    publish(p, {id, name, interface: which, contacts}, at) {
      const model = S.read(p), row = source(model, id, at + ".id"), {selected} = S.select(p, children), hit = selected.find(s => model.instances.get(s.path[0]).source === row.id);
      if (!hit) fail(at + ".id: The board of " + row.name + " cannot be read. " + (children.get(row.id)?.text || ""));
      const own = [...model.interfaces.values()].filter(f => f.project === row.project.id && f.pcb === row.pcb);
      const old = which === undefined ? own.find(f => f.name === name) : one(own, which, at + ".interface", "interface kept in this product", "It keeps " + (own.map(f => f.name).join(", ") || "none") + " for this board.");
      return S.edit(p, {op: "publish", id: old?.id, name, pcb: row.pcb, project: row.project.id, contacts: S.named(hit.source, row.pcb, contacts, old?.contacts)});
    }
  };
  function apply(p, {op, ...args}, at) {
    try { return EDITS[op](p, args, at); }
    catch (error) { fail(error.message.startsWith(at) ? error.message : at + ": " + error.message); }
  }
  function edit({edits}, ctx) {
    const p = ctx.mutable(), done = edits.map((e, k) => apply(p, e, "edits[" + k + "]")), keys = new Set(done.flatMap(d => d.keys)), notes = done.flatMap(d => d.notes || []);
    ctx.touched();
    const rows = [...keys].sort(text).map(key => ({id: key.slice(key.indexOf(".") + 1), type: p[key] ? p[key].type || "interface" : "removed", ...(p[key] && {name: p[key].name})}));
    return {rows: rows.length, untrusted_design_text: {rows, ...(notes.length && {notes})}};
  }

  // ------------------------------------------------------------------ quantities, board orders and release
  // What a release checks of the positions. A product without any has no such check, and its row says so.
  const checked = (p, a) => placed(p) ? {...a, fit: clearance(p)} : a;
  // The checks and board orders of a release, which is not made. ready: nothing stops it. complete: every board could be read and
  // looked at, also for the clearance when a board has a position, and the files have everything that is on the boards.
  function plan(a, ctx) {
    const p = ctx.project(), D = G.WaffleAssemblyRelease, {complete, jobs} = D.plan(p, children, a.build, a), given = checked(p, a), checks = D.gate(p, children, given);
    const carried = checks.filter(c => c.carried).map(c => ({check: c.id, reason: c.carried.reason})), blocking = G.WaffleRelease.blocking(checks, [...carried, ...(a.overrides || [])]).map(c => c.id);
    // The ID of a check has that of a child's variant in it, which is the child's own text.
    return {complete: complete && given.fit?.complete !== false && !checks.some(c => c.incomplete), ready: complete && !blocking.length, blocking: blocking.length, untrusted_design_text: {blocking, jobs, checks}};
  }
  // The files wait in ctx.state for release_file, as those of a board's release do.
  function release(a, ctx) {
    const p = ctx.project(), given = checked(p, a);
    let out;
    try { out = G.WaffleAssemblyRelease.release(p, children, given); }
    catch (error) { throw error.gates ? Error(error.message + " With dry_run, the same build lists every check with its ID.") : error; }
    ctx.state.release = out;
    return {name: out.name, ok: out.ok, complete: out.complete && given.fit?.complete !== false, files: out.files.length, untrusted_design_text: {notes: out.notes, instances: out.record.build.instances}};
  }
  function record(_, ctx) {
    const {record} = ctx.state.release || fail("Make the release first.");
    G.WaffleRelease.add(ctx.mutable(), record);
    ctx.touched();
    return {release: record.id, name: record.name};
  }
  const OPS = {
    assembly_sources: sources,
    assembly_child: ({keys, working, manufacturing, notes = []}) => {
      const child = G.WaffleMCPFolder.child({working, manufacturing});
      keep(keys, {...child, notes: [...(child.notes || []), ...notes]});
      return {imported: !!child.provenance?.length};
    },
    assembly_missing: ({keys, reason, text}) => keep(keys, {missing: reason, text}),
    assembly_models: models, assembly_model: model, assembly_enclosure_files: enclosureFiles, assembly_enclosure: enclosure,
    assembly_report: report, assembly_edit: edit, assembly_plan: plan, assembly_release: release, assembly_record: record
  };
  // The children are let go once the call that read them has its answer.
  const READING = new Set(["assembly_sources", "assembly_child", "assembly_missing", "assembly_models", "assembly_model", "assembly_enclosure_files", "assembly_enclosure"]);
  return Object.freeze({headless(op, a, ctx, body) {
    const run = OPS[op] || fail("Unknown assembly operation " + op + ".");
    try { return run(a, ctx, body); }
    finally { if (!READING.has(op)) letGo(ctx); }
  }});
})();
