"use strict";
// Products inside products (assembly.js). flat() makes one product in memory of everything below a product, as one variant has
// it: its boards, connections, cables, leads and loose parts in one list. The report, the cables, the placement, the
// quantities and the release read that one. It is never saved, and nothing here writes.
//
//   flat(product, children, {variant})  -> Flat. A Flat's own product gives the same Flat again
//   needs(product, children, {work})    -> [{key, project: {id, path, name}, revision, above: key | null, also?: [path]}]: what of the tree must still be read, for the
//                                          base design and every variant. Read, and ask again until it is empty. work: also the saved designs that ladder compares
//   table(product, children, {all})     -> what each variant has of its own, for reading
//   outline(flat)                       -> [Place], the tree in the order of the rows, with what is not installed
//   why(product, children, {variant, path, object?}) -> [{product, variant, says, open: project ID, here}]: why something is not there, what can be changed here first
//   ladder(product, children)           -> {steps, used, newer, ready}: what must be released first, the deepest first
//
// children: Map(key -> {owner, saved?} | {missing: reason, text}). The key (keyOf) is the project and the root of its revision, or the
// project and its folder for "working", so one revision at five places is read once. owner is the child project with its revisions
// and the chunks of the chosen one, or the saved project for "working". compared: it was read for ladder, with saved, the saved project
// beside the revision, or uncompared, why that one cannot be read.
//
// path: the row IDs from the top to a place, joined by "/". A board installed by the product itself has the ID of its row, so
// nothing is different for a product without products in it. A path is never stored in a row.
// Each product decides for what it installs itself, and the highest one that decides wins. What is active in the window of a
// child counts for nothing.
globalThis.WaffleAssemblyTree = (() => {
  const G = globalThis, A = G.Waffle, Rows = G.WaffleAssemblyRows, Store = G.WaffleRevisionStore, {order, settled} = Rows;
  const LIMIT = Object.freeze({depth: 8, boards: 2000, places: 4000, revisions: 100});
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const sorted = map => new Map([...map].sort(([a], [b]) => order(a, b)));

  // ------------------------------------------------------------------ the children
  const REASON = {
    "not-read": "has not been read", "not-found": "was not found", "no-access": "is in a folder that is not open here", "wrong-project": "is another project than the one chosen",
    "own-project": "is this product itself",
    "revision-missing": "no longer has the chosen revision", "revision-changed": "has another design under the chosen revision", damaged: "is damaged", "newer-format": "was saved by a newer Waffle",
    "pcb-missing": "no longer has the chosen board", "variant-missing": "no longer has the chosen variant", unreleased: "is not released",
    unpinned: "is used as a working design by a product that is a frozen revision, so nobody knows which design that was",
    circle: "contains itself", depth: "is more than " + LIMIT.depth + " levels deep and is not read", limit: "is past the limits of a product (" + LIMIT.boards + " boards, " + LIMIT.places + " places, " + LIMIT.revisions + " different revisions) and is not read"
  };
  const refusal = (name, {reason, detail}, where) => name + " " + REASON[reason] + (where ? " (installed as " + where + ")" : "") + (detail ? ": " + detail.replace(/[.\s]+$/, "") : "") + ".";
  const reasonOf = error => /^(?:unsupported-|read-only-format)/.test(error?.code || "") || /newer Waffle/.test(error?.message) ? "newer-format" : "damaged";
  // The folder of a project file, and a path of a row as seen from it. Both are relative to the folder of the top product.
  const folderOf = path => path.slice(0, path.lastIndexOf("/") + 1);
  function joined(folder, path) {
    if (!path || /^(?:\/|[a-z]:)/i.test(path)) return path;
    const out = [];
    for (const step of (folder + path).split("/")) if (step === ".." && out.length && out.at(-1) !== "..") out.pop(); else if (step && step !== ".") out.push(step);
    return out.join("/");
  }
  const keyOf = ({project, revision}, folder = "") => project.id + "@" + (revision === "working" ? joined(folder, project.path ?? "") : revision.root);
  // The decoded revisions of one set of loaded children, kept as long as the caller keeps the set.
  const decoded = new WeakMap(), designsOf = children => add(decoded, children, () => new WeakMap());
  // The same set with more keys. What is decoded stays decoded.
  function beside(children, more) { const kids = new Map([...children, ...more]); decoded.set(kids, designsOf(children)); return kids; }
  // The design of one loaded child at a stored revision ({id}), or its saved one.
  function designAt(children, {owner}, revision) {
    if (revision === "working") return owner;
    const entry = Store.find(owner, revision.id);
    return add(designsOf(children), entry, () => G.WaffleRevisionStore.designOf(owner, entry));
  }
  // Why a loaded child is not the chosen one: {reason, detail}, or null. An obsolete revision is frozen, so a release can use it.
  function refused(source, child = {missing: "not-read"}, release) {
    const {revision} = source, {owner} = child;
    if (!owner) return {reason: Object.hasOwn(REASON, child.missing) ? child.missing : "not-read", detail: child.text};
    if (owner.id !== source.project.id) return {reason: "wrong-project"};
    if (revision === "working") return release && !source.supply ? {reason: "unreleased"} : null;
    const away = Store.unavailable(owner).find(x => x.id === revision.id), entry = owner.revisions?.find(r => r.id === revision.id);
    if (away) return {reason: reasonOf({message: away.reason}), detail: away.reason};
    if (!entry) return {reason: "revision-missing"};
    if (entry.root !== revision.root) return {reason: "revision-changed"};
    return release && !source.supply && !["released", "obsolete"].includes(entry.status) ? {reason: "unreleased"} : null;
  }

  // ------------------------------------------------------------------ one flat product
  // Flat: {product, children, given: the children as they came, model, variant: {id, name} | null, name}. product and children go to any function that takes a product.
  // model is what WaffleAssemblyRows.read(product) gives, with rows of every level under paths, and:
  //   places    Map(path -> {path, name, title, project, pcb, key, source, revision, variant, by, choice, product}), all that is installed, products too
  //   modules   Map(path -> {design, title, key, folder, frozen, variant, pose?, up, faces: Map(interface -> {id, name, contacts: [{id, name, on: [path, contact]}]})}), the products of these that were read
  //   left      [{path, name, type, by, base}] that is not installed: by the base design, or by the choice of the variant (base false)
  //   loose     [{path, name, type, row, because}], cables and leads that are installed with fewer than two ends
  //   missing   [{source, instance?, reason, text}], dark: Set(path | row ID) of what could not be read
  //   wrong     [{id, reason, text}], choices that name a row that is not there
  //   keeps     Map(source -> interfaces that the product that installs it keeps for its board)
  //   named     Map(instance + " " + contact -> {instance, interface, contact, name}), the published contact that stands for a contact inside
  //   free      Map(instance + " " + (contact | interface + " *") -> {path, name, board}), what would connect a contact and is left out
  //   published Set(instance + " " + contact) that the product publishes itself
  //   links     [{ends: [path], on: [path]}], what holds the boards together: all ends, and those that are joined now. idle: {sources, cables} used by no row and no variant, top: the product's own rows
  // One source for each product that decides and row of it: what a product says about a connector counts for the boards it installs.
  const made = new WeakMap(), COLLECT = () => ({sources: new Map(), instances: new Map(), mates: new Map(), cables: new Map(), runs: new Map(), parts: new Map(), clearance: new Map(), interfaces: new Map(), problems: [], readOnly: false,
    places: new Map(), modules: new Map(), left: [], loose: [], missing: [], dark: new Set(), wrong: [], keeps: new Map(), named: new Map(), free: new Map(), empty: new Set(), published: new Set(), links: [], idle: {sources: new Set(), cables: new Set()}});
  function chosenOf(product, variant) {
    if (variant === undefined && A.variants.list(product).length) fail("Say which variant of " + (product.name || "the product") + " is meant, or null for the base design.");
    return A.variants.current(product, variant ?? null);
  }
  // all: with what is not installed, for the places of the boards. release: as WaffleProjectSelection. folder, frozen, above: of a product inside.
  function flat(product, children, {variant, all = false, release = false, folder = "", frozen = false, above = []} = {}) {
    const ready = made.get(product);
    if (ready) return ready;
    const chosen = chosenOf(product, variant), out = COLLECT(), kids = new Map();
    const walk = {children, kids, out, all, release, rows: new Map(), wanted: new Map(), roots: new Set(), boards: 0, full: false};
    const top = Rows.read(product), me = {id: product.id, name: product.name};
    Object.assign(out, {clearance: top.clearance, interfaces: top.interfaces, readOnly: top.readOnly, top});
    walk.rows.set("", top);
    new Level(walk, {design: product, title: product.name || "The product", tag: "", folder, at: [], names: [], variant: chosen, above: [...above, me], frozen, supply: null}).walk();
    const live = A.variants.list(product).map(v => v.id);
    for (const [rows, kind] of [[top.sources, "sources"], [top.cables, "cables"]]) for (const [id, row] of rows) if (!Rows.users(top, id, live).length) { out.idle[kind].add(id); out[kind].set(id, kind === "sources" ? {...row, key: keyOf(row, folder)} : row); }
    for (const kind of ["sources", "instances", "mates", "cables", "runs", "parts"]) out[kind] = sorted(out[kind]);
    const copy = Object.assign(Object.create(Object.getPrototypeOf(product)), product), f = {product: copy, children: kids, given: children, model: out, variant: chosen, name: chosen?.name ?? "Base design", wanted: walk.wanted};
    decoded.set(kids, designsOf(children));
    Rows.flats.set(copy, out);
    made.set(copy, f);
    return f;
  }
  // One thing to read, and the other paths that lead to it: a revision is the same in every folder that has it.
  function want(map, row) {
    const known = map.get(row.key), {path} = row.project;
    if (!known) map.set(row.key, row); else if (path !== known.project.path && !known.also?.includes(path)) known.also = [...(known.also ?? []), path];
  }
  // One product at one place. Level.outside is what the product that contains it meets of it.
  class Level {
    constructor(walk, own) {
      Object.assign(this, own, {w: walk, out: walk.out, v: own.variant?.id ?? null, path: own.at.join("/"), subs: new Map(), gone: new Map()});
      this.rows = add(walk.rows, own.tag, () => Rows.read(own.design));
      this.by = {path: this.path, project: own.design.id, name: own.title, variant: own.variant && {id: own.variant.id, name: own.variant.name}};
    }
    id(row) { return this.path ? this.path + "/" + row : row; }
    tagged(row) { return this.tag ? this.tag + "/" + row : row; }
    label(row) { return [...this.names, row.name].join(" › "); }
    walk() {
      const {rows, out, tag, at} = this;
      // Problems of rows are those of the project, wherever it is installed.
      if (!this.w.told?.has(tag)) { (this.w.told ??= new Set()).add(tag); out.problems.push(...rows.problems.map(p => at.length ? {...p, id: this.tagged(p.id), text: this.title + ": " + p.text} : p)); }
      for (const p of rows.problems) { out.dark.add(this.id(p.id)); if (at.length) out.dark.add(p.id); }
      for (const row of rows.instances.values()) if (!this.w.full) this.place(row);
      for (const row of rows.mates.values()) this.mate(row);
      for (const row of rows.runs.values()) this.run(row);
      for (const row of rows.parts.values()) { const r = this.now(row); if (r) out.parts.set(this.id(row.id), {...r, id: this.id(row.id), name: this.label(row), up: this.path || null, ...(r.on && {on: this.id(r.on)}), ...(r.pose && {pose: this.pose(r.pose, row.id)})}); }
      if (!at.length) for (const face of rows.interfaces.values()) if (face.on) { const end = this.end(face.on); if (!end.left) for (const c of face.contacts) out.published.add(end.on[0] + " " + end.to(c.of)); }
      return this;
    }
    // The row as this variant has it, or null when it is not installed.
    now(row) {
      const r = settled(row, this.v);
      if (r.installed !== false || this.w.all) return r;
      const own = Object.hasOwn(row.choices ?? {}, this.v ?? "") && row.choices[this.v].installed !== undefined, entry = {path: this.id(row.id), name: this.label(row), type: row.type, by: this.by, base: !own, board: row.type === "instance"};
      this.gone.set(row.id, entry);
      this.out.left.push(entry);
      return null;
    }
    // The source of a row under one ID for this project, and why it cannot be used.
    // ring: this product or one around it, told once.
    source(row, ring) {
      const {out, w, folder, frozen} = this, id = this.tagged(row.id), known = out.sources.get(id);
      const effectiveSupply = row.supply || this.supply || null;
      if (known) {
        if (!effectiveSupply && known.enclosedSupply) {
          known.enclosedSupply = null;
          const child = w.children.get(known.key), unpinned = frozen && row.revision === "working" && !row.supply;
          known.refused = ring ? {reason: "circle"} : unpinned ? {reason: "unpinned"} : refused(row, child, w.release);
          if (known.refused) out.missing.push({source: id, reason: known.refused.reason, text: ring ?? (this.at.length ? this.title + ": " : "") + refusal(row.name, known.refused)});
        }
        return known;
      }
      const key = keyOf(row, folder), pin = row.revision !== "working" && w.children.get(key)?.owner?.revisions?.find(r => r.id === row.revision.id);
      // The letter is the one that the project itself gives the revision.
      const source = {...row, ...(pin && {revision: {...row.revision, letter: pin.letter}}), ...(this.supply && !row.supply && {enclosedSupply: this.supply}), id, key, folder: folderOf(joined(folder, row.project.path ?? "")), by: this.by.name}, child = w.children.get(key), unpinned = frozen && row.revision === "working" && !effectiveSupply;
      if (!child && !unpinned && !ring) want(w.wanted, {key, project: {id: row.project.id, name: row.name, path: joined(folder, row.project.path ?? "")}, revision: row.revision, above: this.tag || null});
      out.sources.set(id, source);
      w.kids.set(id, child);
      out.keeps.set(id, [...this.rows.interfaces.values()].filter(f => f.project === row.project.id && f.pcb === row.pcb));
      source.refused = ring ? {reason: "circle"} : unpinned ? {reason: "unpinned"} : refused(effectiveSupply ? {...row, supply: effectiveSupply} : row, child, w.release);
      if (source.refused) out.missing.push({source: id, reason: source.refused.reason, text: ring ?? (this.at.length ? this.title + ": " : "") + refusal(row.name, source.refused)});
      w.roots.add(key);
      return source;
    }
    place(row) {
      const {out, w, rows} = this, r = this.now(row);
      if (!r) return;
      const path = this.id(row.id), name = this.label(row), base = rows.sources.get(row.source), own = rows.sources.get(r.source), choice = row.choices && Object.hasOwn(row.choices, this.v ?? "") ? row.choices[this.v] : null;
      const put = more => out.instances.set(path, {...r, id: path, name, up: this.path || null, ...(r.pose && {pose: this.pose(r.pose, row.id)}), ...more});
      const badSource = choice?.source && (!own || base && (own.project.id !== base.project.id || own.pcb !== base.pcb));
      if (badSource) {
        out.wrong.push({id: path, text: name + " uses another revision in " + this.by.variant.name + ", " + (own ? "but that is another board" : "which is no longer in " + (this.at.length ? this.title : "this product")) + ". Choose the revision again."});
        out.dark.add(path); put(); return;
      }
      if (!own) { out.dark.add(path); put(); return; }
      const circle = this.above.findIndex(a => a.id === own.project.id), ring = circle < 0 ? undefined : [...this.above.slice(circle).map(a => a.name), own.name].join(" contains ") + ". A product cannot contain itself.";
      const source = this.source(own, ring);
      put({source: source.id});
      if (ring) { out.dark.add(path); return; }
      const reject = (reason, text) => { out.dark.add(path); out.missing.push({source: source.id, instance: path, reason, text: text ?? refusal(own.name, {reason}, name)}); };
      if (this.at.length + 1 > LIMIT.depth) return reject("depth");
      if (w.boards >= LIMIT.boards || out.places.size >= LIMIT.places || w.roots.size > LIMIT.revisions) { w.full = true; return reject("limit"); }
      const spot = {path, name, title: own.name, project: own.project.id, pcb: own.pcb, key: source.key, source: source.id, revision: source.revision, variant: r.variant, by: this.by, choice, row: row.variant, product: own.pcb === null, ...(this.supply && {enclosed: this.supply})};
      out.places.set(path, spot);
      if (own.pcb !== null) { w.boards++; return; }
      if (source.refused) { out.dark.add(path); return; }
      try {
        const design = designAt(w.children, w.children.get(source.key), own.revision), variant = r.variant === null ? null : A.variants.find(design, {id: r.variant});
        if (r.variant !== null && !variant) return reject("variant-missing");
        out.instances.delete(path);
        const frozen = own.revision !== "working", subSupply = this.supply || own.supply || null;
        const sub = new Level(w, {design, title: own.name, tag: source.key, folder: source.folder, at: [...this.at, row.id], names: [...this.names, row.name], variant, above: [...this.above, {id: own.project.id, name: own.name}], frozen, supply: subSupply}).walk();
        this.subs.set(row.id, sub);
        const modFaces = sub.faces();
        if (Array.isArray(r.empty) && r.empty.length) {
          for (const f of modFaces.values()) if (r.empty.includes(f.id) || r.empty.includes(f.name)) {
            if (!f.end.left && f.end.on) out.empty.add(f.end.on[0] + " " + f.end.on[1]);
            for (const c of f.contacts) if (c.on) out.empty.add(c.on[0] + " " + c.on[1]);
          }
        }
        out.modules.set(path, {design, title: own.name, key: source.key, folder: source.folder, frozen, variant, ...(r.pose && {pose: this.pose(r.pose, row.id)}), up: this.path || null, faces: modFaces});
      } catch (error) { put({source: source.id}); reject(reasonOf(error), refusal(own.name, {reason: reasonOf(error), detail: error.message}, name)); }
    }
    // The connectors that this product publishes, with the contacts inside that they are.
    faces() {
      const out = new Map();
      for (const face of this.rows.interfaces.values()) if (face.on) {
        const end = this.end(face.on), contacts = face.contacts.map(({id, name, of}) => ({id, name, ...(!end.left && {on: [end.on[0], end.to(of)]})}));
        for (const {id, name, on} of contacts) if (on) this.out.named.set(on.join(" "), {instance: this.path, interface: face.id, contact: id, name, connector: face.name});
        out.set(face.id, {id: face.id, name: face.name, contacts, end});
      }
      return out;
    }
    // An end [installed row, interface] of this product: {left} when that is not installed, or {on: [board, its interface], to(contact) -> its
    // contact, contacts: all of them | null}. What is not published any more stays under its own name, and the report finds nothing there.
    end([row, face]) {
      const left = this.gone.get(row), sub = this.subs.get(row), path = this.id(row);
      if (left) return {left};
      if (!sub) return {on: [path, face], to: c => c, contacts: null};
      const inner = sub.rows.interfaces.get(face);
      if (!inner?.on) return {on: [path, face], to: c => c, contacts: null};
      const end = sub.end(inner.on), of = new Map(inner.contacts.map(c => [c.id, c.of]));
      return end.left ? end : {on: end.on, to: c => of.has(c) ? end.to(of.get(c)) : c, contacts: inner.contacts.map(c => end.to(c.of))};
    }
    free(end, contacts, because) {
      for (const at of contacts ? contacts.map(c => end.on[0] + " " + end.to(c)) : end.contacts?.map(c => end.on[0] + " " + c) ?? [end.on.join(" ") + " *"])
        if (!this.out.free.get(at)?.board) this.out.free.set(at, because);
    }
    link(ends, installed) { this.out.links.push({ends: ends.map(e => e.left?.path ?? e.on[0]), on: installed ? ends.filter(e => !e.left).map(e => e.on[0]) : []}); }
    mate(row) {
      const {out} = this, r = this.now(row), ends = [this.end(row.from), this.end(row.to)], off = ends.filter(e => e.left).map(e => e.left), away = off[0], id = this.id(row.id), name = this.label(row), [a, b] = ends;
      this.link(ends, !!r);
      if (!r || away) for (const [e, k] of [[a, "from"], [b, "to"]]) if (!e.left) this.free(e, row.pins.map(p => p[k]), away ?? this.gone.get(row.id));
      if (!r) return;
      if (away) { if (r.harness) out.loose.push({path: id, name, type: "mate", row: {...r, id, name}, because: [...new Set(off.map(x => x.name))].join(", "), ends: ends.filter(e => !e.left).length, by: this.by}); return; }
      out.mates.set(id, {...r, id, name, from: a.on, to: b.on, pins: r.pins.map(p => ({...p, from: a.to(p.from), to: b.to(p.to)}))});
    }
    run(row) {
      const {out, rows} = this, r = this.now(row), ends = row.plugs.map(p => ({p, e: this.end(p.on)})), on = ends.filter(({e}) => !e.left), id = this.id(row.id), name = this.label(row);
      const cable = rows.cables.get((r ?? row).cable), rank = cable && new Map(G.WaffleAssemblyCable.inOrder(cable.ends).map((e, i) => [e.id, i]));
      const off = ends.filter(({e}) => e.left).sort((a, b) => (rank ? (rank.get(a.p.id) ?? Infinity) - (rank.get(b.p.id) ?? Infinity) : 0) || order(a.e.left.path, b.e.left.path));
      const away = off[0]?.e.left;
      this.link(ends.map(({e}) => e), !!r);
      if (!r || on.length < 2 && away) for (const {e} of on) this.free(e, null, on.length < 2 && away || this.gone.get(row.id));
      if (!r) return;
      const key = this.tagged(r.cable);
      if (row.choices?.[this.v]?.cable && (!cable || row.plugs.some(p => !cable.ends.some(e => e.id === p.id)))) {
        out.wrong.push({id, text: name + " uses another cable in " + this.by.variant.name + (cable ? ", " + cable.name + ", which has not the ends that are plugged" : ", which is no longer in " + (this.at.length ? this.title : "this product")) + ". Choose the cable again."});
        return;
      }
      if (cable) out.cables.set(key, {...cable, id: key});
      const to = new Map(on.map(({p, e}) => [p.id, e])), want = r.want?.map(wire => Object.fromEntries(Object.entries(wire).flatMap(([end, v]) => to.has(end) ? [[end, v.contact === undefined ? v : {...v, contact: to.get(end).to(v.contact)}]] : []))).filter(w => Object.keys(w).length);
      const next = {...r, id, name, cable: key, plugs: on.map(({p, e}) => ({...p, on: e.on}))};
      if (want?.length) next.want = want; else delete next.want;
      if (on.length < 2 && away) out.loose.push({path: id, name, type: "run", row: next, because: [...new Set(off.map(({e}) => e.left.name))].join(", "), ends: on.length, by: this.by}); else out.runs.set(id, next);
    }
    // A position with the places it names inside this product. datum of a product: a contact that it publishes.
    pose(pose, row) {
      const contact = (instance, id) => {
        if (id === null) return {instance: this.id(instance), contact: null};
        const sub = this.subs.get(instance);
        for (const face of sub ? sub.rows.interfaces.values() : []) if (face.on && face.contacts.some(c => c.id === id)) { const end = this.end([instance, face.id]); if (!end.left) return {instance: end.on[0], contact: end.to(id)}; }
        return {instance: this.id(instance), contact: id};
      };
      // Looked up when it is asked for: the thing it stands on may come later in the list.
      return {at: pose.at, turn: pose.turn, get datum() { return pose.datum === null ? null : contact(row, pose.datum); }, get on() { return pose.on && contact(pose.on.instance, pose.on.contact); }};
    }
  }

  // ------------------------------------------------------------------ what must be read
  const variantsOf = product => [null, ...A.variants.list(product).map(v => v.id)];
  // The sources of a design that a row or a variant of it uses.
  function usedBy(design) {
    const rows = Rows.read(design), live = A.variants.list(design).map(v => v.id);
    return [...rows.sources.values()].filter(s => Rows.users(rows, s.id, live).length);
  }
  function needs(product, children, {work = false} = {}) {
    const out = new Map();
    for (const variant of variantsOf(product)) {
      const f = flat(product, children, {variant});
      // A board may stand on one that is left out.
      for (const {wanted} of f.model.left.length ? [f, flat(product, children, {variant, all: true})] : [f]) for (const row of wanted.values()) for (const path of [row.project.path, ...(row.also ?? [])]) want(out, {...row, also: undefined, project: {...row.project, path}});
    }
    const seen = new Set(), ask = (design, folder, above, within) => {
      for (const s of usedBy(design)) {
        if (above.includes(s.project.id)) continue;
        const key = keyOf(s, folder), path = joined(folder, s.project.path ?? ""), child = children.get(key), once = key + " " + (s.pcb === null);
        if (!child || child.owner && !child.compared) {
          want(out, {key, project: {id: s.project.id, name: s.name, path}, revision: s.revision, above: within, ...(child && {work: true})});
          if (child) out.get(key).work = true;
        }
        if (seen.has(once)) continue;
        seen.add(once);
        if (s.pcb === null && child && !refused(s, child)) try { ask(designAt(children, child, s.revision), folderOf(path), [...above, s.project.id], key); } catch { /* silent: probe. The report says why it cannot be read. */ }
      }
    };
    if (work) ask(product, "", [product.id], null);
    return [...out.values()];
  }

  // ------------------------------------------------------------------ the tree, for reading
  // Place: {path, up, name, depth, product, title, project, source, revision: {id, root, letter} | "working", variant: {id, name} | null, installed, by: {path, name, variant}, dark, base?}
  function outline(f) {
    const {places, left, sources, modules, dark} = f.model, out = [];
    for (const p of places.values()) {
      const s = sources.get(p.source), up = p.path.slice(0, Math.max(0, p.path.lastIndexOf("/"))) || null;
      let variant = p.variant === null ? null : modules.get(p.path)?.variant ?? null;
      // The name of a variant is in the design of the child.
      if (p.variant !== null && !variant) try { variant = A.variants.find(designAt(f.children, f.children.get(p.source), s.revision), {id: p.variant}); } catch { /* silent: probe. The report says why the board cannot be read. */ }
      out.push({path: p.path, up, name: p.name.split(" › ").at(-1), depth: p.path.split("/").length - 1, product: p.product, title: p.title, project: p.project, source: p.source, revision: p.revision,
        variant: p.variant === null ? null : {id: p.variant, name: variant?.name ?? null}, installed: true, by: p.by, dark: dark.has(p.path)});
    }
    for (const l of left) if (l.type === "instance") out.push({path: l.path, up: l.path.slice(0, Math.max(0, l.path.lastIndexOf("/"))) || null, name: l.name.split(" › ").at(-1), depth: l.path.split("/").length - 1, installed: false, by: l.by, base: l.base});
    return out.sort((a, b) => order(a.path, b.path));
  }
  // What each variant has of its own: {variants: [{id, name}], rows: [{id, name, type, base, cells: {variant: text}}]}. base and cells: what is said of it, a cell
  // only where something is stored. all: also the rows that no variant changes.
  function table(product, children, {all = false} = {}) {
    const rows = Rows.read(product), variants = A.variants.list(product).map(({id, name}) => ({id, name}));
    const bom = p => [p?.comment, p?.manufacturer, p?.mpn].filter(Boolean).join(" ") || "nothing named";
    const sourceText = id => { const s = rows.sources.get(id); return !s ? "a revision that is gone" : s.revision === "working" ? "Working design" : "Rev " + s.revision.letter; };
    const variantText = (r, id) => { if (id === null) return "Base design"; const s = rows.sources.get(r.source), child = s && children.get(keyOf(s)); try { return A.variants.find(designAt(children, child, s.revision), {id}).name; } catch { /* silent: probe. The report says why. */ return "a variant that cannot be read"; } };
    const say = (r, c) => [c.installed === false ? "Not installed" : c.installed === true && "Installed", c.source !== undefined && sourceText(c.source), c.variant !== undefined && variantText({...r, ...c}, c.variant), c.empty !== undefined && (c.empty.length ? "Empty: " + c.empty.join(", ") : "No empty slots"), c.cable !== undefined && (rows.cables.get(c.cable)?.name ?? "a cable that is gone"),
      c.harness !== undefined && c.harness.name, c.part !== undefined && bom(c.part), c.quantity !== undefined && "× " + c.quantity, c.thickness !== undefined && c.thickness + " mm", c.want !== undefined && "Own accepted wiring"].filter(Boolean).join(", ");
    const base = r => r.installed === false ? "Not installed" : {instance: () => say(r, {source: r.source, ...(r.variant !== null && {variant: r.variant})}), run: () => say(r, {cable: r.cable}), mate: () => r.harness?.name ?? "Direct", part: () => say(r, {part: r.part, ...(r.quantity > 1 && {quantity: r.quantity})})}[r.type]();
    const list = [rows.instances, rows.mates, rows.runs, rows.parts].flatMap(m => [...m.values()]).map(r => ({id: r.id, name: r.name, type: r.type, base: base(r), cells: Object.fromEntries(variants.filter(v => Object.hasOwn(r.choices ?? {}, v.id)).map(v => [v.id, say(r, r.choices[v.id])]))}));
    return {variants, rows: list.filter(r => all || Object.keys(r.cells).length), total: list.length};
  }
  // Each step is a choice that somebody can change: {product, variant, says, open: the project that decides, here: the product itself does}.
  function why(product, children, {variant, path, object}) {
    const f = flat(product, children, {variant}), {places, left} = f.model, steps = [];
    const last = name => name.split(" › ").at(-1), step = ({name, variant: v, project, path: at}, says) => steps.unshift({product: name, variant: v?.name ?? null, says, open: project, here: at === ""});
    // Upwards: who chose the variant or the revision under which it is so.
    const upwards = (at, byVariant) => {
      for (let p = places.get(at), asked = byVariant; p; p = places.get(p.path.slice(0, Math.max(0, p.path.lastIndexOf("/"))))) {
        const chosen = p.choice && ["variant", "source"].some(k => Object.hasOwn(p.choice, k)), switched = p.choice && Object.hasOwn(p.choice, "variant") && p.variant !== p.row;
        const made = asked && (p.variant !== null || p.choice && Object.hasOwn(p.choice, "variant")) || switched;
        const child = f.children.get(p.source), v = f.model.modules.get(p.path)?.variant ?? (p.variant === null || !child?.owner || f.model.dark.has(p.path) ? null : A.variants.find(designAt(f.children, child, p.revision), {id: p.variant}));
        if (made || p.choice?.source) step(p.by, "uses " + [made && (v ? v.name : "the base design"), p.choice?.source && (p.revision === "working" ? "the working design" : "Rev " + p.revision.letter)].filter(Boolean).join(" of ") + " for " + last(p.name));
        asked = chosen;
      }
    };
    const gone = left.find(l => path === l.path || path.startsWith(l.path + "/"));
    if (gone) { step(gone.by, "leaves out " + last(gone.name)); upwards(gone.by.path, !gone.base); return steps; }
    const p = places.get(path) ?? fail("There is no installed board " + path + " in this product.");
    if (object === undefined || p.product) return steps;
    const child = f.children.get(p.source), lost = f.model.missing.find(m => m.instance === path || m.source === p.source);
    if (!child?.owner || lost || f.model.dark.has(path)) fail(lost?.text ?? p.name + " cannot be read.");
    const V = G.WaffleVariants, design = designAt(f.children, child, p.revision), found = Object.values(V.resolve(design, p.variant)).find(g => g.items.some(i => i.id === object) || g.ref?.toUpperCase() === String(object).toUpperCase());
    if (!found) fail(p.name + " has no component " + object + ".");
    if (found.fitted) return steps;
    step({name: p.title, variant: found.overridden && p.variant !== null ? A.variants.find(design, {id: p.variant}) : null, project: p.project, path}, "leaves out " + found.ref);
    upwards(path, !!found.overridden);
    return steps;
  }

  // ------------------------------------------------------------------ what must be released first
  /** The released revision that is newer than this one, or undefined. */
  const newerThan = ({revisions: all = []}, entry) => { const mine = {...entry, status: "released"}, last = Store.releasedOf({revisions: all.map(r => r === entry ? mine : r)}).at(-1); return last === mine ? undefined : last; };
  const brief = r => r && {id: r.id, root: r.root, letter: r.letter};
  // Step: {key, project, name, path, state, letter: the revision used or compared with | null, after?: [name], reason?, text?, newer?, ahead?: true, uncompared?: text, take?: revision}
  //   state, in the way of a release: "never" released, "changed" since letter, "merged" (changed though it is released), "waits" for others,
  //   "unreleased" (a frozen revision that is only a draft), "unpinned" (it does not say which revision of a child it holds), "unread".
  //   Not in the way: "used" (the pinned revision), "same" (the working design is the newest released revision: take), "obsolete" (a release asks for a reason).
  // Designs are compared, never the status. Nothing is looked for below a revision, which holds what it holds.
  const IN_WAY = new Set(["never", "changed", "merged", "waits", "unreleased", "unpinned", "unread"]);
  function ladder(product, children) {
    const found = new Map(), list = [];
    const onceKey = (source, folder = "") => keyOf(source, folder) + " " + (source.pcb === null) + " " + (source.supply || "");
    const used = (design, folder, above, ownerRow) => usedBy(design).map(s => look(s, folder, above, ownerRow));
    function look(source, folder, above, ownerRow) {
      const key = keyOf(source, folder), once = onceKey(source, folder);
      const sourceRef = ownerRow ? ownerRow + "/" + source.id : source.id;
      const path = joined(folder, source.project.path ?? ""), root = source.revision === "working" ? "working" : (source.revision.root ?? null);
      if (above.includes(source.project.id)) {
        const wrong = {reason: "circle"};
        const step = {key, project: source.project.id, name: source.name, path, letter: source.revision.letter ?? null, source: sourceRef, root, state: "unread", reason: wrong.reason, text: refusal(source.name, wrong)};
        list.push(step);
        return step;
      }
      const known = found.get(once);
      if (known && known.state !== undefined) { if (!ownerRow) known.source = source.id; return known; }
      const child = children.get(key);
      const step = {key, project: source.project.id, name: source.name, path, letter: source.revision.letter ?? null, source: sourceRef, root}, below = [...above, source.project.id];
      found.set(once, step);
      const wrong = refused(source, child);
      if (wrong) Object.assign(step, {state: "unread", reason: wrong.reason, text: refusal(source.name, wrong)});
      else if (source.supply === "bought" || source.supply === "none") Object.assign(step, {state: source.supply});
      else try { Object.assign(step, source.revision === "working" ? open(source, child, folderOf(path), below, sourceRef) : pinned(source, child, folderOf(path), below, sourceRef)); }
      catch (error) { /* silent: probe. The step has the reason. */ Object.assign(step, {state: "unread", reason: reasonOf(error), text: refusal(source.name, {reason: reasonOf(error), detail: error.message})}); }
      list.push(step);
      return step;
    }
    const waiting = steps => steps.filter(s => IN_WAY.has(s.state) && s.state !== "unread").map(s => s.name);
    function open(source, child, folder, below, ownerRow) {
      const {owner} = child, after = source.pcb === null ? waiting(used(owner, folder, below, ownerRow)) : [], last = Store.releasedOf(owner).at(-1);
      if (after.length) return {state: "waits", after, letter: last?.letter ?? null};
      if (!last) return {state: "never"};
      if (Store.matchesDesign(owner, designAt(children, child, last))) return {state: "same", letter: last.letter, take: brief(last)};
      return {state: owner.revision?.id === last.id || owner.revision?.status === "released" ? "merged" : "changed", letter: last.letter};
    }
    function pinned(source, child, folder, below, ownerRow) {
      const entry = child.owner.revisions.find(r => r.id === source.revision.id), newer = newerThan(child.owner, entry), last = Store.releasedOf(child.owner).at(-1), more = {letter: entry.letter, ...(newer && {newer: brief(newer)})};
      if (child.saved && last && !Store.matchesDesign(child.saved, designAt(children, child, last))) more.ahead = true;
      if (child.uncompared) more.uncompared = child.uncompared;
      if (!["released", "obsolete"].includes(entry.status)) return {...more, state: "unreleased"};
      const design = source.pcb === null ? designAt(children, child, source.revision) : null, loose = design ? usedBy(design).filter(s => s.revision === "working" && !s.supply) : [];
      if (loose.length) return {...more, state: "unpinned", after: loose.map(s => s.name)};
      const after = design ? waiting(used(design, folder, below, ownerRow)) : [];
      return {...more, ...(after.length ? {state: "waits", after} : {state: entry.status === "obsolete" ? "obsolete" : "used"})};
    }
    const top = used(product, "", [product.id], ""), rows = Rows.read(product).sources, steps = list.filter(s => IN_WAY.has(s.state));
    const takes = [...rows.values()].flatMap(s => { const step = s.revision === "working" && !s.supply && found.get(onceKey(s)); return step?.take ? [{source: s.id, name: s.name, revision: step.take}] : []; });
    return {steps, used: list.filter(s => !IN_WAY.has(s.state)), newer: list.filter(s => s.newer), ahead: list.filter(s => s.ahead || s.uncompared), takes, ready: !steps.length && top.length > 0};
  }
  return Object.freeze({LIMIT, REASON, keyOf, joined, folderOf, designsOf, beside, designAt, refused, refusal, reasonOf, newerThan, flat, needs, outline, table, why, ladder});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyTree;
