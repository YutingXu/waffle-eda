"use strict";
// Product assemblies for the MCP server (mcp/assembly.py), over app/packages/assemblies/.
//   op assembly_sources  {edits, attempt, work}    -> the projects a call needs: {sources: [{key, path, also, revisions, working, newest}]}
//   op assembly_more     {work}                    -> the same for what the ones read since then contain, until there is nothing more
//   op assembly_child    {keys, working, manufacturing, notes}  takes the project folder-project.js read beside the bound
//                                                  one, for a release with the import data its files are made with
//   op assembly_missing  {keys, reason, text}      or why it could not be read
//   op assembly_models   {release, ...}            what the call needs of the STEP files the children only refer to:
//                                                  {models: [{key, sha256, byteLength, shape, text}], enclosures: [{key, pcb, digest}]}
//                                                  shape: its text goes to model_shape (headless.js). text: its bytes to assembly_model
//   op assembly_enclosure_files {ref, digests}     body: an import record of a child -> {files}, the enclosures' files it keeps
//   op assembly_enclosure {key, pcb, digest}       body: the bytes of that file. The board has its enclosure then
//   op assembly_report   {section, variant, uses, trace, attempt, why, compare, build, gap, offset, limit}
//   op assembly_edit     {edits}                   on the working copy
//   op assembly_plan     {build, date, overrides, ...}  the checks and board orders of a release
//   op assembly_release  the same                       its files, fetched with release_file; assembly_record is its edit of the product
// The children wait here from one op to the next, as WaffleAssembly takes them. A user names rows, interfaces and
// contacts by ID or name; the stored rows hold IDs only.
globalThis.WaffleAssemblyHeadless = (() => {
  const G = globalThis, S = G.WaffleAssembly, T = G.WaffleAssemblyTree;
  const fail = m => { throw Error(m); };
  const quote = v => JSON.stringify(v);
  const text = (a, b) => a < b ? -1 : a > b ? 1 : 0, byName = (a, b) => text(a.name, b.name) || text(a.id, b.id);
  const added = path => "add:" + path; // the key of a child an add_board edit names by its path
  let children = new Map(), asked = null, lids = new Map(), cachedKeys = new Set(), attachedEnclosures = [], readyForCall = false; // lids: the boards whose enclosures are still to be read, for enclosure()
  // Drop temporary keys, per-call enclosures and STEP models while keeping cached decoded children alive across calls.
  function afterCall(ctx) {
    asked = null;
    lids = new Map();
    readyForCall = false;
    for (const [doc, prev] of attachedEnclosures) doc.mcad = prev;
    attachedEnclosures = [];
    if ([...children.keys()].some(k => !cachedKeys.has(k))) {
      const next = T.beside(children, []);
      for (const k of [...next.keys()]) if (!cachedKeys.has(k)) next.delete(k);
      children = next;
    }
    G.WafflePartModels?.forget(ctx.project());
    G.WafflePartModels?.clear();
  }
  function prune(keys) {
    const dead = new Set(keys);
    if (!dead.size) return;
    const next = T.beside(children, []);
    for (const k of dead) { next.delete(k); cachedKeys.delete(k); }
    children = next;
  }
  function resetAll(ctx) {
    children = new Map();
    cachedKeys = new Set();
    afterCall(ctx);
  }

  // ------------------------------------------------------------------ names
  // One row of a list by its ID or name. A name that several have is refused.
  function one(rows, ref, arg, what, hint) {
    const list = [...rows], key = String(ref).trim().toLowerCase(), hit = list.find(r => r.id === ref);
    if (hit) return hit;
    const exact = list.filter(r => r.name === ref), found = exact.length ? exact : list.filter(r => r.name.toLowerCase() === key);
    if (found.length > 1) fail(arg + ": Several rows are called " + quote(ref) + ". Give the ID of one: " + found.map(r => r.id + (r.type ? " (" + r.type + ")" : "")).join(", ") + ".");
    if (!found.length && hint === LISTED && / › |\//.test(ref)) fail(arg + ": " + quote(ref) + " is inside a product that is installed here. Open that project to change it, release it there, and take the new revision here.");
    return found[0] || fail(arg + ": There is no " + what + " " + quote(ref) + ". " + hint);
  }
  const LISTED = "assembly_report lists the rows of this product with their IDs and names.";
  const source = (model, ref, arg) => one(model.sources.values(), ref, arg, "board source", LISTED);
  const instance = (model, ref, arg) => one(model.instances.values(), ref, arg, "installed board", LISTED);
  const mate = (model, ref, arg) => one(model.mates.values(), ref, arg, "connection", LISTED);
  const cable = (model, ref, arg) => one(model.cables.values(), ref, arg, "cable", LISTED), installed = (model, ref, arg) => one(model.runs.values(), ref, arg, "installed cable", LISTED);
  const anyRow = (model, ref, arg) => model.interfaces.get(ref) || model.problems.find(p => p.id === ref) ||
    one([model.sources, model.instances, model.mates, model.cables, model.runs, model.parts].flatMap(rows => [...rows.values()]), ref, arg, "row", LISTED);
  // Everything that is installed, also inside products, with what the base design leaves out: a name inside is "Module 1 › Sensor".
  const wide = p => S.select(p, children, {variant: null, all: true});
  // {id, name, interfaces, connector} of an installed board or product, or why it cannot be read.
  function chosen(p, ref, arg) {
    const {selected, missing, connector, flat: {model}} = wide(p), at = one([...model.places.values()].map(x => ({...x, id: x.path})), ref, arg, "installed board", LISTED), {id} = at;
    const inside = model.modules.get(id), hit = selected.find(s => s.path[0] === id), why = missing.find(m => m.instance === id) || missing.find(m => m.source === at.source);
    if (!inside && !hit) fail(arg + ": The contacts of " + at.name + " cannot be read. " + (why?.text || ""));
    return {id, name: at.name, product: !!inside, interfaces: inside ? [...inside.faces.keys()].map(face => connector([id, face])?.face).filter(Boolean) : hit.interfaces};
  }
  function face({interfaces: list, product}, ref, arg) {
    const have = list.length ? "It has " + list.map(f => f.name).sort(text).join(", ") + "." : product ? "It publishes none. Publish a connector of one of its boards in its own project first: edit_assembly publish with on." : "Publish one first: run_command publish_interface in its project, or the publish edit here.";
    if (ref === undefined && list.length !== 1) fail(arg + ": Name the interface of the board after the board. " + have);
    return ref === undefined ? list[0] : one(list, ref, arg, "interface", have);
  }
  const contact = (row, ref, arg) => one(row.contacts, ref, arg, "contact", row.name + " has " + row.contacts.slice(0, 40).map(c => c.name).join(", ") + ".");
  // [board, interface?] -> the end of a connection
  function endOf(p, [board, name], arg) {
    const selection = chosen(p, board, arg), row = face(selection, name, arg);
    return {ids: [selection.id, row.id], row};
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
  // A variant of the product itself. Not given: the base design.
  const ownVariant = (p, ref, arg = "variant") => ref == null ? null : variantOf(p, ref, arg);
  // The loaded child of a source row.
  const childOf = row => T.keyOf(row), loadedOf = (row, arg) => loaded(childOf(row), arg);
  // Rows that an edit changed may name a revision or a folder that was read for this edit under another key.
  function adopt(p) {
    for (const s of S.read(p).sources.values()) {
      if (children.has(childOf(s))) continue;
      const near = [...children].filter(([, c]) => c.owner?.id === s.project.id && (s.revision !== "working" || c.working)).sort(([, a], [, b]) => (b.path === s.project.path) - (a.path === s.project.path)).map(([, c]) => c);
      const hit = near.find(c => !T.refused(s, c)) ?? near[0];
      if (hit) children.set(childOf(s), hit);
    }
    return p;
  }

  // ------------------------------------------------------------------ the projects to read
  // key: as in children (assembly-tree.js), or the path an add_board edit gives. revisions: the ones to read, by ID or letter. newest: also the newest
  // released one. also: other paths that lead to it. Names and paths are followed through the edits, since a later one may use what an earlier one gave.
  const wanted = ({key, project, revision, also}, work) => ({key, path: project.path, ...(also && {also}), revisions: revision === "working" ? [] : [revision.id], working: revision === "working", newest: work});
  const hasNested = v => typeof v === "string" ? /^[0-9a-f-]{36}\//.test(v) : v && typeof v === "object" && Object.values(v).some(hasNested);
  const needsTree = e => ["add_board", "connect", "copy_pairing", "seat", "connect_cable", "set_connector", "accept_wiring", "publish"].includes(e.op)
    || ["place", "add_part", "set", "choose"].includes(e.op) && Boolean(e.pose?.on || e.pose?.datum) || hasNested(e);
  function usedKeys(p) {
    const out = new Set();
    for (const v of [null, ...G.Waffle.variants.list(p).map(x => x.id)]) {
      const {model} = T.flat(p, children, {variant: v, all: true});
      for (const s of model.sources.values()) out.add(s.key);
    }
    return [...out];
  }
  function extraNeeds(extra, paths, out = new Map()) {
    for (const [key, revisions] of extra) for (const ref of revisions) {
      const child = children.get(key), {owner} = child ?? {};
      if (!owner || ref === "working" && !child.working) continue;
      try {
        const entry = ref === "working" ? null : G.WaffleRevisionStore.find(owner, ref);
        if (ref !== "working" && !entry) continue;
        const revision = entry ? {id: entry.id, root: entry.root, letter: entry.letter} : "working", design = S.designAt(children, child, revision);
        if (!S.read(design).instances.size) continue;
        const source = G.WaffleUUID.next(), trial = {id: "", name: "", documents: [], library: [], ["assembly." + source]: {format: S.ROW, type: "source", name: owner.name, project: {id: owner.id, path: paths.get(key)}, pcb: null, revision}};
        for (const variant of [null, ...G.Waffle.variants.list(design).map(v => v.id)]) trial["assembly." + G.WaffleUUID.next()] = {format: S.ROW, type: "instance", name: "One", source, variant};
        const known = childOf(trial["assembly." + source]);
        const view = children.has(known) ? children : T.beside(children, [[known, child]]);
        for (const row of T.needs(trial, view)) if (!out.has(row.key)) out.set(row.key, row);
      } catch {} // silent: probe. The edit says why the project cannot be used.
    }
    return out;
  }
  function sources({edits = [], attempt, work = false, reset = false, drop = [], cached = {}, track = false}, ctx) {
    const p = ctx.project(), model = S.read(p), rows = new Map();
    const names = new Map([...model.sources.values(), ...model.instances.values()].map(r => [r.id, {
      row: r.source ?? r.id,
      sources: r.type === "instance" ? [...new Set([r.source, ...Object.values(r.choices ?? {}).map(c => c.source).filter(Boolean)])] : [r.id],
      name: r.name
    }]));
    if (reset) resetAll(ctx);
    else prune([...drop, ...[...children.keys()].filter(k => !Object.hasOwn(cached, k))]);
    const topNeeds = T.needs(p, new Map(), {work}), topMap = new Map(topNeeds.map(row => [row.key, row]));
    for (const row of topNeeds) if (children.has(row.key)) {
      const valid = [row.project.path, ...(row.also ?? [])];
      if (!valid.includes(children.get(row.key).path)) prune([row.key]);
    }
    const all = !edits.length || edits.some(needsTree), extra = new Map(), pathOverrides = new Map(), needed = new Set();
    if (all) for (const row of T.needs(p, children, {work})) rows.set(row.key, wanted(row, work));
    const keyOf = id => { const s = model.sources.get(id); return s ? childOf(s) : id; };
    const ensure = key => {
      if (rows.has(key)) return rows.get(key);
      const top = topMap.get(key) ?? [...model.sources.values()].find(s => childOf(s) === key);
      if (!top) return null;
      const base = top.project ? wanted(top.key ? top : {key, project: top.project, revision: top.revision}, work) : null;
      if (!base) return null;
      if (pathOverrides.has(key)) { base.path = pathOverrides.get(key); delete base.also; }
      const had = cached[key];
      if (had && children.has(key)) {
        for (const rev of had.revisions || []) if (!base.revisions.includes(rev)) base.revisions.push(rev);
        if (had.working) base.working = true;
        if (had.newest) base.newest = true;
      }
      rows.set(key, base);
      return base;
    };
    const ask = (key, revision, force = false) => {
      needed.add(key);
      if (revision !== undefined) extra.set(key, [...(extra.get(key) || []), revision]);
      const had = cached[key], covered = !force && children.has(key) && had && (revision === "working" ? had.working : revision === undefined || had.revisions?.includes(revision));
      if (covered) return;
      const row = ensure(key);
      if (!row) return;
      if (revision === "working") row.working = true;
      else if (revision !== undefined && !row.revisions.includes(revision)) row.revisions.push(revision);
    };
    const named = ref => [...names].filter(([id, {name}]) => id === ref || name.toLowerCase() === String(ref).trim().toLowerCase()).map(([, entry]) => entry);
    for (const {op, id, name, path, project, revision, variant, clear} of [...edits, ...(attempt ? [attempt] : [])]) {
      if (op === "add_board") {
        const key = added(project);
        if (!rows.has(key)) rows.set(key, {key, path: project, revisions: [], working: false, newest: work});
        ask(key, revision, true);
        continue;
      }
      if (revision !== undefined) // A name nothing has is refused by the edit itself. The source of an added board has its project's name, known only once it is read.
        for (const key of new Set([...named(id).map(e => keyOf(e.row)), ...[...rows.keys()].filter(k => k.startsWith("add:"))])) ask(key, revision);
      else if (variant !== undefined || all && op === "choose" && clear?.some(k => k === "variant" || k === "revision"))
        for (const entry of named(id)) for (const sid of op === "choose" || all ? entry.sources : [entry.row]) {
          const s = model.sources.get(sid), k = keyOf(sid);
          if (variant != null || all) {
            needed.add(k);
            if (!children.has(k)) ensure(k);
          }
          if (all && s) {
            const rev = s.revision === "working" ? "working" : s.revision.id, list = extra.get(k) || [];
            if (!list.includes(rev)) extra.set(k, [...list, rev]);
          }
        }
      if (path !== undefined) for (const {row} of named(id)) {
        const k = keyOf(row);
        pathOverrides.set(k, path);
        if (children.has(k) && children.get(k).path !== path) prune([k]);
        const at = rows.get(k) || (!children.has(k) && (all || needed.has(k)) ? ensure(k) : null);
        if (at) {
          at.path = path;
          delete at.also;
          for (const rev of extra.get(k) || []) {
            if (rev === "working") at.working = true;
            else if (!at.revisions.includes(rev)) at.revisions.push(rev);
          }
        }
      }
      if (op === "set" && name !== undefined) for (const entry of named(id)) entry.name = name;
    }
    const pathsOf = () => new Map([...[...children].map(([k, c]) => [k, c.path]), ...[...rows].map(([key, {path}]) => [key, path])]);
    if (all && extra.size) for (const row of extraNeeds(extra, pathsOf()).values()) if (!rows.has(row.key)) rows.set(row.key, wanted(row, work));
    asked = {all, work, extra, track, paths: pathsOf()};
    return {sources: [...rows.values()], ...(track && !rows.size && {used: usedKeys(p)})};
  }
  // What the products that were read contain, in the base design and in each variant, also those that an edit is about to add.
  function more(_, ctx) {
    if (!asked?.all) return {sources: [], ...(asked?.track && {used: usedKeys(ctx.project())})};
    const out = extraNeeds(asked.extra, asked.paths, new Map(T.needs(ctx.project(), children, {work: asked.work}).map(row => [row.key, row])));
    return {sources: [...out.values()].map(row => wanted(row, asked.work)), ...(asked.track && !out.size && {used: usedKeys(ctx.project())})};
  }
  // The clearance of the boards (or loose parts) that have a position (top-level or inside nested modules).
  const placed = p => {
    const r0 = S.read(p);
    if ([...r0.instances.values()].some(i => i.pose) || [...r0.parts.values()].some(x => x.pose)) return true;
    for (const v of [null, ...G.Waffle.variants.list(p).map(x => x.id)]) {
      const {model} = T.flat(p, children, {variant: v, all: true});
      if ([...model.instances.values()].some(i => i.pose) || [...model.modules.values()].some(m => m.pose) || [...model.parts.values()].some(x => x.pose)) return true;
    }
    return false;
  };
  const clearance = (p, more) => G.WaffleAssemblyFit.clearance(p, children, {variant: null, ...more});
  // A board is measured when it has a position; a release asks for both what its checks measure and what its files hold.
  function models({release, variant, ...a}, ctx) {
    if (release) a.build = buildOf(ctx.project(), a.build);
    const PM = G.WafflePartModels, files = new Map(), enclosures = new Map(), D = G.WaffleAssemblyRelease;
    // A child at its saved design is released at the revision that is the same, and read from its folder under the key it was given.
    const {product: p, children: kids} = release ? D.taken(ctx.project(), children) : {product: ctx.project(), children}, own = key => children.has(key) ? key : [...children].find(([, child]) => child === kids.get(key))[0];
    const ask = (key, {sha256, byteLength}, use) => { const id = key + " " + sha256 + "/" + byteLength; files.set(id, {...(files.get(id) || {key, sha256, byteLength}), [use]: true}); };
    const reads = (release ? D.builds(p, a.build).map(b => b.id) : [ownVariant(p, variant)]).map(v => S.select(p, kids, {variant: v}));
    lids = new Map();
    for (const {selected, flat: {model}} of reads) for (const {path, project, board} of selected) {
      const {source, pose} = model.instances.get(path[0]), key = own(model.sources.get(source).key), doc = project.documents.find(d => d.id === board), e = G.WaffleMCAD.peek(doc)?.enclosure;
      if (pose) for (const ref of PM.wanted(project, [doc])) if (ref.sha256) ask(key, ref, "shape");
      if ((pose || release) && e?.digest && typeof e.text !== "string") {
        const row = {key, pcb: board, digest: e.digest}, at = Object.values(row).join(" ");
        enclosures.set(at, row);
        lids.set(at, (lids.get(at) ?? new Set()).add(doc));
      }
    }
    if (release) for (const {child, sha256, byteLength, shape, text} of D.models(ctx.project(), children, a)) {
      if (shape) ask(child, {sha256, byteLength}, "shape");
      if (text) ask(child, {sha256, byteLength}, "text");
    }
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
    const M = G.WaffleMCADStep, step = new TextDecoder().decode(bytes(body)), docs = lids.get([key, pcb, digest].join(" ")) ?? [];
    if (M.digest(step) !== digest) return {};
    for (const doc of docs) try {
      if (!attachedEnclosures.some(([d]) => d === doc)) attachedEnclosures.push([doc, doc.mcad ? {...doc.mcad, enclosure: {...doc.mcad.enclosure}} : doc.mcad]);
      M.attach(doc, M.enclosure(step, G.WaffleMCAD.peek(doc).enclosure));
    } catch {} // silent: probe. The clearance names an enclosure that was not read.
    return {};
  }
  function keep(keys, child, cache = false) {
    children = T.beside(children, keys.map(key => [key, child]));
    if (cache && child?.owner) for (const key of keys) if (!key.startsWith("add:")) cachedKeys.add(key);
    return {};
  }

  // ------------------------------------------------------------------ the report
  const RANK = ["Fatal", "Error", "Warning", "Hint"], SEV_LOW = {Fatal: "fatal", Error: "error", Warning: "warning", Hint: "hint", fatal: "fatal", error: "error", warning: "warning", hint: "hint"};
  const countOf = findings => {
    const out = {errors: 0, warnings: 0, hints: 0};
    let fatals = 0;
    for (const f of findings) {
      const s = SEV_LOW[f.severity] || "warning";
      if (s === "fatal") fatals++;
      else if (s === "error") out.errors++;
      else if (s === "warning") out.warnings++;
      else out.hints++;
    }
    return fatals ? {fatals, ...out} : out;
  };
  const blockingCount = findings => findings.filter(f => { const s = SEV_LOW[f.severity]; return s === "fatal" || s === "error"; }).length;
  const CHECKS = ["rows", "children", "revisions", "contacts", "fitted parts", "nets", "roles", "pin types"];
  const flatOf = (p, variant) => S.select(p, children, {variant});
  const revisionText = r => r === "working" ? "working" : r.letter;
  function formatFinding(v) {
    const raw = v.raw || {}, paths = [...new Set([...(v.objects || []).map(x => x.path), ...(v.places || []).map(p => p.path)].filter(Boolean))];
    return {
      key: v.key, check: v.check, kind: G.WaffleAssemblyFindings.kindOf(v), severity: v.severity, text: v.text,
      objects: (v.objects || []).map(x => x.id), paths,
      ...(v.measure && {measure: v.measure}), ...(v.owner && {owner: v.owner}),
      ...(raw.ends && {ends: raw.ends}), ...(raw.reason && {reason: raw.reason}), ...(raw.values && {values: raw.values})
    };
  }
  function matchedFindings(p, rawList) {
    const AF = G.WaffleAssemblyFindings, W = G.WaffleWaivers;
    const adapted = rawList.map(AF.finding).filter(Boolean);
    const m = W ? W.match(p, adapted) : {active: adapted, waived: [], stale: []};
    const rank = {fatal: 0, error: 1, warning: 2, hint: 3};
    const active = [...m.active].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || a.check.localeCompare(b.check) || (a.at?.[0]?.point?.[1] ?? 0) - (b.at?.[0]?.point?.[1] ?? 0));
    return {active, waived: m.waived.length, stale: m.stale};
  }
  function table(p, variant, report, section, uses, view = S.open(p, children, {variant})) {
    const {selected: at, flat: {model}} = view, state = new Map(report.sources.map(s => [s.source, s])), nameOf = id => (model.places.get(id) ?? model.instances.get(id))?.name;
    const used = uses === undefined ? null : new Set([...model.sources.values()].filter(s => [s.id, s.project.id].includes(uses) || s.name.toLowerCase() === uses.trim().toLowerCase()).map(s => s.id));
    if (used && !used.size) fail("uses: No board source has the ID, project ID or name " + quote(uses) + ". " + LISTED);
    const rows = [...model.instances.values(), ...[...model.modules].map(([id, m]) => ({...m, ...model.places.get(id), id}))].filter(i => !used || used.has(i.source)).sort(byName);
    if (section === "instances") return rows.map(({id, name, source: from, variant, pose, empty}) => {
      const s = model.sources.get(from), chosen = at.get(id), m = model.modules.get(id);
      return {instance: id, name, source: from, source_name: s?.name ?? null, project: s?.project.id ?? null, pcb: s?.pcb ?? null, ...(s?.supply && {supply: s.supply}), ...(({letter, status, newer, reason}) => ({letter, status, newer, reason}))(state.get(from) || {}),
        variant: variant?.id ?? variant, variant_name: (chosen ?? m)?.variant?.name ?? null, ...(empty?.length && {empty}), read: !!(chosen ?? m), placed: !!pose, ...(id.includes("/") && {decided_in: model.places.get(id).by.name})};
    });
    if (section === "interfaces") {
      const seen = new Set();
      return rows.filter(i => (at.has(i.id) || model.modules.has(i.id)) && !seen.has(i.source) && seen.add(i.source)).flatMap(i => (at.get(i.id)?.interfaces ?? chosen(p, i.id, "interfaces").interfaces).map(f => ({source: i.source, source_name: model.sources.get(i.source).name, interface: f.id, name: f.name,
        kept_in: f.project === undefined ? "child" : "product", contacts: f.contacts.map(({id, name, role = "", required}) => ({contact: id, name, role, required: required === true}))})));
    }
    if (section === "cables") return cables(p, model, report, nameOf);
    return [...report.rows.map(r => ({connection: model.mates.get(r.mate).name, ...r})), ...report.wires.map(w => ({connection: model.runs.get(w.run).name, ...w}))];
  }
  // Each installed flat cable, its sockets numbered as they lie along it. proposal: what an unknown connector may be, with the reason, for
  // the user to confirm. It is used nowhere.
  const cables = (p, model, report, nameOf) => report.cables.map(({run, cable: id, wiring, judged, plugs}) => {
    const row = model.cables.get(id), {kind, ways, pitch, supply} = row;
    return {name: model.runs.get(run).name, run, cable: {id, name: row.name, kind, ...(ways !== undefined && {ways}), ...(row.wires && {wires: row.wires.length}), ...(pitch !== undefined && {pitch}), supply}, wiring, judged, ends: plugs.map((plug, k) => {
      const {along, face, stripe, clamp} = row.ends.find(e => e.id === plug.end), asks = kind !== "table" && ["entry", "contacts", "first", "changed", "differ"].includes(plug.state);
      return {number: k + 1, ...plug, along, face, stripe, clamp, ...(plug.instance && {board: nameOf(plug.instance)}), ...(asks && {proposal: S.connector(p, children, [plug.instance, plug.interface], kind)})};
    })};
  });
  // The same product with another revision or variant of something it installs, compared with it as it is, in the base design and in every
  // variant of the product that differs in it. Nothing is kept.
  function tried(p, {id, revision, variant}) {
    const model = S.read(p), sources = [...model.sources.values()];
    // A child's only board often has the child's name. A revision then means the source, as in update_revision.
    const row = variant !== undefined ? instance(model, id, "try.id") : anyRow({...model, instances: new Map(sources.some(s => s.name === id) ? [] : model.instances)}, id, "try.id");
    if (!["source", "instance"].includes(row.type)) fail("try.id: " + quote(id) + " is no board. Name a board source or an installed board.");
    const edit = {op: variant !== undefined ? "set" : "update_revision", id: row.type === "instance" && revision !== undefined ? row.source : row.id,
      ...(revision !== undefined && {revision, ...(row.type === "instance" && {instances: [row.id]})}), ...(variant !== undefined && {variant})};
    let after;
    const {complete, changes, added, gone, variants} = S.attempt(p, children, copy => { apply(copy, edit, "try"); adopt(copy); after = S.report(copy, children, {variant: null}); });
    return {complete, counts: countOf(after.findings), changes, findings: {new: added, gone}, variants: variants.map(({added, gone, changes, id, ...v}) => ({...v, changes: changes.length, new: added, gone}))};
  }
  // The rows of what is not one of the tables above: the tree, the variants, what must be released first, the releases.
  function listed(p, section, variant, {compare}, view) {
    if (section === "tree") return {items: T.outline((view ?? flatOf(p, variant)).flat).map(({revision, variant: v, by, dark, ...x}) => ({...x, ...(revision && {revision: revisionText(revision)}), ...(v && {variant: v.name}), decided_in: by.name, ...(by.variant && {decided_by_variant: by.variant.name}), ...(dark && {read: false})}))};
    if (section === "variants") { const {variants, rows} = T.table(p, children), names = new Map(variants.map(v => [v.id, v.name])); return {head: {variants}, items: rows.map(({cells, ...r}) => ({...r, in: Object.fromEntries(Object.entries(cells).map(([id, cell]) => [names.get(id), cell]))}))}; }
    if (section === "before_release") { const {steps, used, newer, ahead, takes, ready} = T.ladder(p, children), brief = ({project, name, path, letter, newer}) => ({project, name, path, letter, ...(newer && {newer: newer.letter})}); return {head: {ready, used: used.map(s => ({...brief(s), state: s.state})), newer: newer.map(brief), changed_after: ahead.map(brief), taken_up: takes.map(t => ({name: t.name, revision: t.revision.letter}))}, items: steps}; }
    const B = G.WaffleAssemblyBuild, all = G.WaffleRelease.list(p).filter(r => B.readable(r.build));
    if (compare) { const [a, b] = compare.map((ref, k) => one(all, ref, "compare[" + k + "]", "release of this product", "Section releases lists them.")), {lines, ...head} = B.compare(a, b); return {head: {before: a.name, after: b.name, ...head}, items: lines}; }
    return {items: all.map(({id, name, date, revision, build}) => ({id, name, date, revision, variants: build.variants.map(v => ({name: v.name, quantity: v.quantity}))})).reverse()};
  }
  const LISTS = ["tree", "variants", "before_release", "releases"];
  function report(a, ctx) {
    if (a.gap !== undefined) fail("gap: Per-call gap was removed. Set board-to-board clearance on the product with edit_assembly set_clearance.");
    if (a.attempt && a.section === "clearance") fail("try: It compares the contacts and connections, not the clearance. Leave out section clearance, or change the product and ask for section clearance.");
    const p = ctx.project(), section = a.section || (a.uses !== undefined ? "instances" : a.compare ? "releases" : "findings"), variant = ownVariant(p, a.variant);
    if (a.uses !== undefined && section !== "instances") fail("uses: It lists the installed boards of one child, in section instances, not in " + section + ".");
    if (a.compare && section !== "releases") fail("compare: It compares two releases, in section releases, not in " + section + ".");
    const AF = G.WaffleAssemblyFindings, ev = section === "findings" && !a.why && !a.attempt && !a.trace ? AF.evaluate(p, children, {variant, wantSpace: true}) : null;
    const view = ev ? ev.view : S.open(p, children, {variant}), r = ev ? ev.report : S.report(p, children, {variant}, view), {flat: {model, name}} = view;
    const names = new Map([...model.sources.values()].map(s => [s.id, s.name])), design = {variant: name, sources: r.sources.map(s => ({...s, name: names.get(s.source)}))};
    const baseMatch = matchedFindings(p, ev ? ev.raw : r.findings);
    const head = {complete: r.complete && !(ev?.diagnostics?.length), blocking: blockingCount(baseMatch.active), findings: countOf(baseMatch.active),
      ...(baseMatch.waived ? {waived: baseMatch.waived} : {}),
      examined: {...G.Waffle.examined([], CHECKS, r.rows.length + r.wires.length), sources: model.sources.size, instances: r.tree.filter(t => t.installed && !t.product).length, products: model.modules.size, connections: model.mates.size + model.runs.size,
        not_checked: ev ? [...new Set(ev.notChecked)] : ["placement and clearance"]},
      ...(ev?.diagnostics?.length ? {diagnostics: ev.diagnostics} : {}), ...(ev?.notes?.length ? {notes: ev.notes} : {})};
    if (a.why) {
      const [board, object] = a.why, rows = [...new Map([...S.select(p, children, {variant, all: true}).flat.model.places.values(), ...model.left, ...model.places.values()].map(x => [x.path, {...x, id: x.path}])).values()];
      return {...head, untrusted_design_text: {variant: name, why: T.why(p, children, {variant, path: one(rows, board, "why", "row", "Section tree lists them.").id, ...(object !== undefined && {object})})}};
    }
    if (a.attempt) {
      const {complete, counts, changes, findings, variants} = tried(p, a.attempt), {items, total, next_offset} = ctx.page(changes, a);
      return {...head, complete, blocking: (counts.fatals || 0) + counts.errors, findings: counts, total, next_offset, untrusted_design_text: {...design, changes: items, findings, ...(variants.length && {variants})}};
    }
    if (a.trace) {
      const at = contactOf(p, a.trace, "trace"), path = S.trace(r, at.instance, at.contact), parts = new Map([...model.mates.values()].flatMap(m => (m.harness?.parts || []).map(part => [m.id + " " + part.id, part])));
      return {...head, untrusted_design_text: {...design, ...at, net: path.group?.members ?? null, rows: [...path.rows, ...path.wires], through: path.through.map(t => ({...t, ...parts.get(t.mate + " " + t.part)}))}};
    }
    let items = baseMatch.active.map(formatFinding);
    if (section === "quantities" || section === "outputs") {
      const D = G.WaffleAssemblyRelease, build = buildOf(p, a.build ?? (a.variant === undefined ? 1 : [{variant: a.variant, quantity: 1}])), out = section === "outputs" ? D.plan(p, children, build, a) : D.quantities(p, children, build);
      head.complete &&= out.complete;
      design.build = out.builds.map(({name, quantity}) => ({name, quantity}));
      items = section === "outputs" ? out.jobs : out.parts;
      if (section === "quantities") Object.assign(design, {boards: out.boards, harness: out.harness, cables: out.cables, unplaced: out.unplaced, unlisted: out.unlisted});
    } else if (section === "clearance") {
      const fit = clearance(p, {variant, propose: true}), names = new Map([...model.mates.values()].map(m => [m.id, m.name]));
      const fitMatch = matchedFindings(p, fit.findings);
      items = fitMatch.active.map(formatFinding);
      Object.assign(head, {complete: r.complete && fit.complete, gap: fit.gap, findings: countOf(fitMatch.active), blocking: blockingCount(fitMatch.active),
        ...(fitMatch.waived ? {waived: fitMatch.waived} : {}),
        ...(fit.diagnostics?.length ? {diagnostics: fit.diagnostics} : {}), ...(fit.notes?.length ? {notes: fit.notes} : {})});
      head.examined.not_checked = [...new Set(fit.notChecked || [])];
      Object.assign(design, {connections: fit.mates.map(m => ({connection: names.get(m.mate), ...m})), ...(fit.harnesses?.length && {harnesses: fit.harnesses}), ...(fit.parts?.length && {parts: fit.parts.map(({part, name}) => ({part, name}))}), cables: fit.cables, simplified: fit.simplified.slice(0, 100), simplified_total: fit.simplified.length});
    } else if (LISTS.includes(section)) { const made = listed(p, section, variant, a, view); ({items} = made); Object.assign(design, made.head); }
    else if (section !== "findings") items = table(p, variant, r, section, a.uses, view);
    const shown = ctx.page(items, a);
    return {section, ...head, total: shown.total, next_offset: shown.next_offset, untrusted_design_text: {...design, items: shown.items}};
  }
  // A number of products, or [{variant: name or ID, quantity}] of a product that has variants.
  const buildOf = (p, build) => Array.isArray(build) ? build.map(({variant, quantity}, k) => ({variant: ownVariant(p, variant, "build[" + k + "].variant"), quantity})) : build;

  // ------------------------------------------------------------------ edits
  const inOrder = row => G.WaffleAssemblyCable.inOrder(row.ends);
  const endRow = (row, ref, arg) => inOrder(row).find((e, k) => e.id === ref || String(k + 1) === String(ref)) || fail(arg + ": " + row.name + " has no end " + quote(ref) + ". Give a number from 1 to " + row.ends.length + ", or an ID.");
  const partPose = (p, pose, at) => {
    if (pose === undefined || pose === null) return pose;
    if (pose.datum) fail(at + ".pose.datum: A loose part has no contact of its own. Leave datum out.");
    const on = pose.on && contactOf(p, pose.on, at + ".pose.on");
    return {datum: null, on: on || null, at: pose.at || [0, 0, 0], turn: pose.turn || [0, 0, 0]};
  };
  const partOn = (model, ref, at) => {
    if (ref === undefined || ref === null) return ref;
    if (typeof ref !== "string") fail(at + ".on: Name a connection by its ID or name.");
    return mate(model, ref, at + ".on").id;
  };
  function resolveTableWires(ends, wires, at) {
    if (!Array.isArray(wires)) return wires;
    const byId = new Set(ends.map(e => e.id));
    return wires.map((w, wi) => Object.fromEntries(Object.entries(w).map(([k, v]) => {
      if (byId.has(k)) return [k, v];
      const idx = Number(k) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < ends.length) return [ends[idx].id, v];
      fail(at + ".wires[" + wi + "]: There is no cable end " + quote(k) + ". Give a 1-based end number or end ID.");
    })));
  }
  function normalizeNewCable(c, plugs, at) {
    if (c.kind !== "table") return c;
    const ends = (c.ends ?? (plugs || []).map(() => ({}))).map(e => ({...e, id: e.id ?? G.WaffleUUID.next()}));
    return {...c, ends, ...(c.wires !== undefined && {wires: resolveTableWires(ends, c.wires, at)})};
  }
  // Each turns the names of one edit into IDs and hands it to WaffleAssembly.edit, which checks and applies it.
  const EDITS = {
    add_board(p, {name, project, board, revision, variant, supply, bought, empty}, at) {
      const child = loaded(added(project), at + ".project"), {owner} = child, pin = revisionOf(child, revision, at + ".revision");
      const design = S.designAt(children, child, pin), boards = design.documents.filter(d => d.kind === "pcb"), have = "It has " + boards.map(d => d.name).join(", ") + ".", {instances} = S.read(design), drawn = boards.filter(d => d.items.length), product = board === null || board === undefined && !drawn.length && instances.size;
      if (product && !instances.size) fail(at + ".board: " + owner.name + " installs nothing, so it is no product.");
      if (board === undefined && instances.size && drawn.length) fail(at + ".board: " + owner.name + " is a product and has a board of its own. Give null for the product, or the name of the board. " + have);
      if (!product && board === undefined && boards.length !== 1) fail(at + ".board: " + (boards.length ? "Choose one board of " + owner.name + ". " + have : owner.name + " has no board."));
      const {id: pcb} = product ? {id: null} : board === undefined ? boards[0] : one(boards, board, at + ".board", "board", have);
      return S.edit(p, {op: "add_board", name, project: {id: owner.id, name: owner.name, path: project}, pcb, revision: pin, variant: variantOf(design, variant, at + ".variant"), ...(supply !== undefined && {supply}), ...(bought !== undefined && {bought}), ...(empty !== undefined && {empty})}, children);
    },
    set(p, {id, name, variant, path, supply, bought, empty, partIsBoard, on, pose, thickness, size, body}, at) {
      const model = S.read(p), partOnly = on !== undefined || pose !== undefined || thickness !== undefined || size !== undefined || body !== undefined;
      const row = (variant !== undefined || empty !== undefined ? instance : path !== undefined || supply !== undefined || bought !== undefined ? source : partIsBoard !== undefined ? mate : partOnly ? (m, r, a) => one(m.parts.values(), r, a, "loose part", LISTED) : anyRow)(model, id, at + ".id");
      const values = {...(name !== undefined && {name}), ...(supply !== undefined && {supply}), ...(bought !== undefined && {bought}), ...(empty !== undefined && {empty}), ...(partIsBoard !== undefined && {partIsBoard}),
        ...(on !== undefined && {on: partOn(model, on, at)}), ...(pose !== undefined && {pose: partPose(p, pose, at)}), ...(thickness !== undefined && {thickness}), ...(size !== undefined && {size}), ...(body !== undefined && {body})};
      if (variant !== undefined) {
        if (path !== undefined) fail(at + ".path: Only a board source has a path, and " + quote(id) + " is an installed board, which has the variant. Use two edits.");
        values.variant = variant && installedVariant(model, row, model.sources.get(row.source), variant, at);
      }
      if (path !== undefined) values.project = {...row.project, path};
      return S.edit(p, {op: "set", id: row.id, values});
    },
    add_part(p, {on, pose, ...args}, at) {
      const model = S.read(p);
      return S.edit(p, {op: "add_part", ...args, ...(on !== undefined && on !== null && {on: partOn(model, on, at)}), ...(pose !== undefined && pose !== null && {pose: partPose(p, pose, at)})});
    },
    // What one variant of the product has for a row. Nothing given: as in the base design again.
    choose(p, {id, in: which, clear, ...set}, at) {
      if (which === undefined) fail(at + ".in: Name the variant in which this counts, or null for the base design.");
      const target = ownVariant(p, which, at + ".in");
      const model = S.read(p), boardOnly = set.variant !== undefined || set.revision !== undefined || clear?.some(k => k === "variant" || k === "revision");
      const row = boardOnly ? instance(model, id, at + ".id") : one([model.instances, model.mates, model.runs, model.parts].flatMap(rows => [...rows.values()]), id, at + ".id", "row", LISTED);
      const values = {...set}, own = row.type === "instance" && ((set.revision === undefined && target !== null && !clear?.includes("revision") && model.sources.get(row.choices?.[target]?.source)) || model.sources.get(row.source));
      if (set.revision !== undefined) values.revision = own ? revisionOf(loadedOf(own, at + ".revision"), set.revision, at + ".revision") : set.revision;
      if (set.variant !== undefined && own) values.variant = installedVariant(model, row, own, set.variant, at, values.revision ?? own.revision);
      if (set.cable !== undefined) values.cable = cable(model, set.cable, at + ".cable").id;
      if (set.on !== undefined) values.on = partOn(model, set.on, at);
      if (set.pose !== undefined) values.pose = partPose(p, set.pose, at);
      return S.edit(p, {op: "choose", id: row.id, variant: target, ...(Object.keys(values).length && {values}), ...(clear && {clear: clear.map(k => k === "revision" ? "source" : k)})}, children);
    },
    remove: (p, {id}, at) => S.edit(p, {op: "remove", id: anyRow(S.read(p), id, at + ".id").id}),
    connect(p, {id, name, from, to, pins, harness, partIsBoard}, at) {
      const a = endOf(p, from, at + ".from"), b = endOf(p, to, at + ".to"), other = new Map(b.row.contacts.map(c => [c.name, c.id]));
      const wires = pins !== undefined ? pins.map((w, k) => ({from: contact(a.row, w.from, at + ".pins[" + k + "].from").id, to: contact(b.row, w.to, at + ".pins[" + k + "].to").id, ...(w.via !== undefined && {via: w.via})})) :
        a.row.contacts.filter(c => other.has(c.name)).map(c => ({from: c.id, to: other.get(c.name)}));
      if (pins === undefined && !wires.length) fail(at + ".pins: " + a.row.name + " and " + b.row.name + " have no contact name in common. Give the pairs, or [] for a non-contact relation.");
      return S.edit(p, {op: "connect", ...(id !== undefined && {id: mate(S.read(p), id, at + ".id").id}), name, from: a.ids, to: b.ids, pins: wires, ...(partIsBoard !== undefined && {partIsBoard}), harness});
    },
    copy_pairing: (p, {id, copies}, at) => S.edit(p, {op: "copy_pairing", mate: mate(S.read(p), id, at + ".id").id,
      to: copies.map(({name, from, to}, k) => ({name, from: endOf(p, from, at + ".copies[" + k + "].from").ids, to: endOf(p, to, at + ".copies[" + k + "].to").ids}))}, children),
    update_revision(p, {id, revision, instances}, at) {
      const model = S.read(p), row = source(model, id, at + ".id"), child = loadedOf(row, at + ".id");
      return S.edit(p, {op: "update_revision", source: row.id, revision: revisionOf(child, revision, at + ".revision"), instances: instances?.map((ref, k) => instance(model, ref, at + ".instances[" + k + "]").id)});
    },
    place(p, {id, pose}, at) {
      const row = instance(S.read(p), id, at + ".id"), on = pose?.on && contactOf(p, pose.on, at + ".pose.on");
      return S.edit(p, {op: "place", instance: row.id, pose: pose && {datum: pose.datum ? contactOf(p, [row.id, ...pose.datum], at + ".pose.datum").contact : null, on: on || null, at: pose.at || [0, 0, 0], turn: pose.turn || [0, 0, 0]}});
    },
    // The position a direct connection gives, stored like any other: the connection does not hold the board there.
    seat(p, {id, connection, height}, at) {
      const model = S.read(p), row = instance(model, id, at + ".id");
      return S.edit(p, {op: "place", instance: row.id, pose: G.WaffleAssemblyFit.seat(p, children, mate(model, connection, at + ".connection").id, {instance: row.id, height, variant: null})});
    },
    // The end of a cable is named by its number along it, or by its ID.
    connect_cable(p, {id, name, like, cable: which, plugs}, at) {
      const model = S.read(p), known = ref => ref === undefined ? undefined : installed(model, ref, at + (ref === id ? ".id" : ".like")), old = known(id), copy = known(like), made = which && typeof which === "object";
      const row = made ? null : which === undefined ? model.cables.get((old || copy)?.cable) : cable(model, which, at + ".cable");
      return S.edit(p, {op: "connect_cable", ...(old && {id: old.id}), ...(copy && {like: copy.id}), ...(name !== undefined && {name}), ...(which !== undefined && {cable: made ? normalizeNewCable(which, plugs, at + ".cable") : row.id}),
        ...(plugs && {plugs: plugs.map(({on, end, ...plug}, k) => (made && end !== undefined ? fail(at + ".plugs[" + k + "].end: The plugs of a new cable go in the order of its ends. Leave end out.") : {...plug, on: endOf(p, on, at + ".plugs[" + k + "].on").ids, ...(end !== undefined && row && {id: endRow(row, end, at + ".plugs[" + k + "].end").id})}))})}, children);
    },
    set_cable(p, {id, cable: values}, at) {
      const row = cable(S.read(p), id, at + ".id"), ends = inOrder(row);
      const nextEnds = values.ends ? values.ends.map(({id, ...end}, k) => ({...end, id: id ?? ends[k]?.id ?? G.WaffleUUID.next()})) : ends;
      return S.edit(p, {op: "set_cable", id: row.id, values: {...values, ...(values.ends && {ends: nextEnds}), ...(values.wires && {wires: resolveTableWires(nextEnds, values.wires, at + ".cable")})}}, children);
    },
    set_connector(p, {connector, contact_side: contacts, kind, entry, first, opens, at: jointAt, play, part, source}, at) {
      const on = endOf(p, connector, at + ".connector").ids;
      let partId = part;
      if (part !== undefined) {
        if (typeof part !== "string" || !part.trim()) fail(at + ".part: Give a component ID or designator.");
        const view = S.open(p, children, {variant: null, all: true}), s = view.selected.get(on[0]);
        if (s) {
          const doc = s.project.documents.find(d => d.id === s.board), items = (doc?.items || []).filter(i => i.kind === "part");
          const key = part.trim().toUpperCase(), byRef = items.filter(i => (i.ref || "").trim().toUpperCase() === key);
          const hit = items.find(i => i.id === part) || (byRef.length > 1 ? fail(at + ".part: Several components are called " + quote(part) + ". Give the ID of one.") : byRef[0]);
          if (!hit) fail(at + ".part: There is no component " + quote(part) + " on that board.");
          partId = hit.id;
        }
      }
      return S.edit(p, {op: "set_connector", on, ...Object.fromEntries(Object.entries({kind, entry, contacts, first, opens, at: jointAt, play, part: partId, source}).filter(([, v]) => v !== undefined))}, children);
    },
    accept_wiring: (p, {id, wiring, in: which}, at) => S.edit(p, {op: "accept_wiring", run: installed(S.read(p), id, at + ".id").id, wiring, variant: ownVariant(p, which, at + ".in")}, children),
    // on: a connector of something installed here, for the products that contain this one. Else the contacts of a board released without them.
    publish(p, {id, name, interface: which, contacts, on}, at) {
      const model = S.read(p);
      if (on !== undefined) {
        if (!Array.isArray(on)) fail(at + ".on: Give [installed board, interface].");
        const {ids, row} = endOf(p, on, at + ".on"), own = [...model.interfaces.values()].filter(f => f.on), old = which === undefined ? own.find(f => f.name === name) : one(own, which, at + ".interface", "interface that this product publishes", "It publishes " + (own.map(f => f.name).join(", ") || "none") + ".");
        return S.edit(p, {op: "publish", id: old?.id, name, on: ids, ...(contacts && {contacts: contacts.map((c, k) => ({name: c.name, of: contact(row, c.of ?? c.name, at + ".contacts[" + k + "]").id}))})}, children);
      }
      if (id === undefined || !contacts) fail(at + ": Give on, a connector of an installed board, or id and contacts of a board that was released without them.");
      const row = source(model, id, at + ".id"), {selected, flat: {model: whole}} = wide(p), hit = selected.find(s => whole.instances.get(s.path[0]).source === row.id);
      if (!hit) fail(at + ".id: The board of " + row.name + " cannot be read. " + (children.get(childOf(row))?.text || ""));
      const own = [...model.interfaces.values()].filter(f => f.project === row.project.id && f.pcb === row.pcb);
      const old = which === undefined ? own.find(f => f.name === name) : one(own, which, at + ".interface", "interface kept in this product", "It keeps " + (own.map(f => f.name).join(", ") || "none") + " for this board.");
      return S.edit(p, {op: "publish", id: old?.id, name, pcb: row.pcb, project: row.project.id, contacts: S.named(hit.source, row.pcb, contacts, old?.contacts)});
    },
    set_clearance: (p, {gap, severity, name}) => S.edit(p, {op: "set_clearance", gap, ...(severity !== undefined && {severity}), ...(name !== undefined && {name})})
  };
  // A variant of what is installed at a row, at the given revision of source.
  const installedVariant = (model, row, source, ref, at, revision = source.revision) => ref === null ? null : variantOf(S.designAt(children, loadedOf(source, at + ".variant"), revision), ref, at + ".variant");
  function apply(p, {op, ...args}, at) {
    try { const out = EDITS[op](p, args, at); adopt(p); return out; }
    catch (error) { fail(error.message.startsWith(at) ? error.message : at + ": " + error.message); }
  }
  function edit({edits}, ctx) {
    const p = ctx.mutable(), done = edits.map((e, k) => apply(p, e, "edits[" + k + "]")), keys = new Set(done.flatMap(d => d.keys)), notes = done.flatMap(d => d.notes || []);
    ctx.touched();
    const rows = [...keys].sort(text).map(key => ({id: key.slice(key.indexOf(".") + 1), type: p[key] ? p[key].type || "interface" : "removed", ...(p[key] && {name: p[key].name})}));
    return {rows: rows.length, untrusted_design_text: {rows, ...(notes.length && {notes})}};
  }

  // ------------------------------------------------------------------ quantities, board orders and release
  // What a release checks of the positions (including Base design clearance whenever Base is checked).
  const checked = (p, a, files) => {
    const build = buildOf(p, a.build), builds = G.WaffleAssemblyRelease.builds(p, build), hasP = placed(p);
    return {...a, build, ...(hasP && {fit: builds.map(b => clearance(p, {variant: b.id})), ...(!builds.some(b => b.id === null) && {baseFit: clearance(p, {variant: null})})}),
      ...(a.freeze && {freeze: {...(a.freeze === true ? {} : a.freeze), notes: a.freeze.notes ?? a.notes, files}})};
  };
  const fitted = given => !given.fit?.some(f => !f.complete) && (!given.baseFit || given.baseFit.complete);
  // The checks and board orders of a release, which is not made. ready: nothing stops it. complete: every board could be read and
  // looked at, also for the clearance when a board has a position, and the files have everything that is on the boards.
  function plan(a, ctx) {
    const p = ctx.project(), D = G.WaffleAssemblyRelease, given = checked(p, a), {complete, builds, jobs} = D.plan(p, children, given.build, given), checks = D.gate(p, children, given);
    const carried = checks.filter(c => c.carried).map(c => ({check: c.id, reason: c.carried.reason})), blockedRows = G.WaffleRelease.blocking(checks, [...carried, ...(a.overrides || [])]), blocking = blockedRows.map(c => c.id);
    const okKeys = new Set((a.overrides || []).filter(o => o?.check && o?.reason?.trim()).map(o => o.check));
    const allBlockingKeys = blockedRows.flatMap(c => (c.blocking_keys || []).filter(k => !okKeys.has(k)));
    const keyPage = ctx.page(allBlockingKeys, {offset: 0, limit: 500});
    return {complete: complete && fitted(given) && !checks.some(c => c.incomplete), ready: complete && !blocking.length, blocking: blocking.length,
      untrusted_design_text: {build: builds.map(({name, quantity}) => ({name, quantity})), before_release: T.ladder(p, children).steps.map(({name, state, letter, after, text, path}) => ({name, state, letter, ...(after?.length && {after}), ...(text && {text}), path})), blocking,
        ...(allBlockingKeys.length ? {blocking_keys: keyPage.items, ...(keyPage.next_offset != null ? {blocking_keys_total: keyPage.total, blocking_keys_next_offset: keyPage.next_offset} : {})} : {}), jobs, checks}};
  }
  // The files wait in ctx.state for release_file, as those of a board's release do.
  function release(a, ctx) {
    // On a copy: a revision that is released with it names the records as they will be saved.
    const p = ctx.scratch(), given = checked(p, a, ctx.designFiles);
    let out;
    try { out = G.WaffleAssemblyRelease.release(p, children, given); }
    catch (error) { throw error.gates ? Error(error.message + " With dry_run, the same build lists every check with its ID.") : error; }
    ctx.state.release = {...out, product: p};
    return {name: out.name, ok: out.ok, complete: out.complete && fitted(given), files: out.files.length, untrusted_design_text: {notes: out.notes, build: out.record.build}};
  }
  function record(_, ctx) {
    const {record, edit, product} = ctx.state.release || fail("Make the release first.");
    G.WaffleAssemblyRelease.apply(product, edit);
    G.Waffle.validate(product);
    ctx.adoptWork(product);
    return {release: record.id, name: record.name, ...(edit.frozen && {revision: record.revision})};
  }
  const OPS = {
    assembly_sources: sources, assembly_more: more,
    assembly_child: ({keys, working, manufacturing, newest, uncompared, path, notes = []}) => {
      const child = G.WaffleMCPFolder.child({working, manufacturing});
      keep(keys, {...child, path, working: !!working, ...(newest && {compared: true, ...(uncompared ? {uncompared} : {saved: child.owner})}), notes: [...(child.notes || []), ...notes]}, true);
      return {imported: !!child.provenance?.length};
    },
    assembly_missing: ({keys, reason, text}) => keep(keys, {missing: reason, text}, false),
    assembly_models: models, assembly_model: model, assembly_enclosure_files: enclosureFiles, assembly_enclosure: enclosure,
    assembly_report: report, assembly_edit: edit, assembly_plan: plan, assembly_release: release, assembly_record: record,
    assembly_step: (a, ctx) => {
      const p = ctx.project(), variant = ownVariant(p, a.variant);
      return G.WaffleAssemblyStep.export(p, children, {variant, ...a});
    }
  };
  // Per-call transient state and STEP models are cleared once the call finishes; cached decoded children stay.
  const READING = new Set(["assembly_sources", "assembly_more", "assembly_child", "assembly_missing", "assembly_models", "assembly_model", "assembly_enclosure_files", "assembly_enclosure"]);
  function evaluateForCheck(p, request) {
    const variant = ownVariant(p, request.variant);
    return G.WaffleAssemblyFindings.evaluate(p, children, {variant, checks: request.checks, wantSpace: request.wantSpace !== false});
  }
  return Object.freeze({
    isReady: () => readyForCall,
    afterCall,
    evaluateForCheck,
    headless(op, a, ctx, body) {
      const run = OPS[op] || fail("Unknown assembly operation " + op + ".");
      if (READING.has(op)) readyForCall = true;
      try { return run(a, ctx, body); }
      finally { if (!READING.has(op)) afterCall(ctx); }
    }
  });
})();
