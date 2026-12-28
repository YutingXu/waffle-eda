"use strict";
// What a release of a product (assembly-release.js) was built of, all the way down, kept so that it can be read, compared and proved
// later, also when a project is gone. Nothing here reads a file or changes a project.
//
//   buildsOf(product, build)                       -> [{id: variant | null, name, quantity}]. build: a number, or [{variant, quantity}]
//   record(flats, builds, {orders, reports, root}) -> the build of a release record (WaffleRelease.add), below
//   things(flats, root)                            -> {things, tops}: tops has the thing of each flat
//   again(product, children, record)               -> {same, lines, report: "same" | "changed" | "not comparable"}: made again from the children, which
//                                                     must be loaded for the design that the record names
//   compare(before, after)                         -> {comparable, variants, lines, orders}, of two records and nothing else
//
// build: {format: "waffle-build-1",
//         things:   [{project, name, letter, root, pcb: {id, name} | null, variant: {id, name} | null,
//                     holds?: [[row ID, name, thing]], items?: [[row ID, name, text, quantity]], joins?: hash}],
//         variants: [{id | null, name, quantity, thing}],
//         orders:   [{thing, quantity, release | null}],
//         report:   {rule, hash}}
// thing is a number in things, which has each different content once. pcb is null for a product. holds: what it installs. items: its cables,
// leads and loose parts, with what is ordered. joins: a hash over its own connections, by the IDs of its rows and contacts, so a wire
// that moved is seen though no part changed. rule: the version of both hashes. One of another version cannot be compared, and that is said.
globalThis.WaffleAssemblyBuild = (() => {
  const G = globalThis, A = G.Waffle, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows, Tree = G.WaffleAssemblyTree, Cable = G.WaffleAssemblyCable, Sheet = G.WaffleCableSheet, {canon} = G.WaffleRevisionStore, {order} = Rows;
  const FORMAT = "waffle-build-1", RULE = 1, BASE = "Base design";
  const fail = message => { throw Error(message); };
  const add = (map, key, make) => { let value = map.get(key); if (value === undefined) map.set(key, value = make()); return value; };
  const hash = value => G.WaffleOutputJobs.sha256(canon(value)), count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const last = path => path.slice(path.lastIndexOf("/") + 1), upOf = path => path.slice(0, Math.max(0, path.lastIndexOf("/")));

  function buildsOf(product, build) {
    const all = A.variants.list(product), list = Array.isArray(build) ? build : [{variant: null, quantity: build}], seen = new Set();
    if (!Array.isArray(build) && all.length) fail("Say how many of each variant to build: " + all.map(v => v.name).join(", ") + ", or null for the base design.");
    if (!list.length) fail("Say how many products to build.");
    return list.map(({variant = null, quantity}) => {
      const v = variant === null ? null : A.variants.find(product, {id: variant}) ?? fail("There is no variant " + variant + " in this product.");
      if (!Number.isInteger(quantity) || quantity < 1) fail("Say how many products to build" + (v ? " of " + v.name : "") + ": a whole number of at least 1.");
      if (seen.has(variant)) fail((v?.name ?? "The base design") + " is there twice. Give one quantity for it.");
      seen.add(variant);
      return {id: variant, name: v?.name ?? BASE, quantity};
    });
  }

  // ------------------------------------------------------------------ what is ordered for a cable, a lead or a loose part
  // One that is bought ready is one part. A part that nobody chose is named by what it must be. Of one made to drawing nothing else is ordered.
  function partsOf(row) {
    if (row.supply === "ready") return [{...row.bought, comment: (row.bought?.mpn ? "" : row.name + ", ") + (row.bought?.comment || Sheet.describe(row))}];
    if (row.supply === "drawing") return [];
    return [...(row.kind === "ribbon" ? row.ends.map(({part}) => ({...part, comment: part?.comment || "IDC socket, " + count(row.ways, "way")})) : []), {...row.ribbon, comment: [row.ribbon?.comment, Sheet.describe(row)].filter(Boolean).join(", ")}];
  }
  const told = p => [p.comment, p.manufacturer, p.mpn].filter(Boolean).join(" "), listOf = parts => parts.map(p => (p.quantity > 1 ? p.quantity + " × " : "") + told(p)).join("; ");
  const orderText = row => row.type === "cable" ? [row.name, Sheet.describe(row), row.supply === "drawing" ? "to drawing" : listOf(partsOf(row).filter(p => p.mpn))].filter(Boolean).join(", ") : row.type === "part" ? told(row.part ?? {}) : [row.harness.name, listOf(row.harness.parts)].filter(Boolean).join(": ");

  // ------------------------------------------------------------------ the record
  // What one product itself says, as one variant has it: its items and its connections.
  function ownOf(design, variant) {
    const rows = Rows.read(design), on = map => [...map.values()].map(r => Rows.settled(r, variant)).filter(r => r.installed !== false).sort((a, b) => order(a.id, b.id));
    const mates = on(rows.mates), runs = on(rows.runs), cable = r => rows.cables.get(r.cable);
    const items = [...runs.filter(cable).map(r => [r.id, r.name, orderText(cable(r)), 1]), ...mates.filter(m => m.harness).map(m => [m.id, m.name, orderText(m), 1]), ...on(rows.parts).map(p => [p.id, p.name, orderText(p), p.quantity])];
    const joins = [mates.map(({id, from, to, pins, partIsBoard}) => [id, from, to, ...(partIsBoard ? [partIsBoard] : []), pins.map(p => [p.from, p.to, p.via ?? null])]),
      runs.map(r => [r.id, r.plugs, r.want ?? null, cable(r) && {kind: cable(r).kind, ways: cable(r).ways, ...(cable(r).wires && {wires: cable(r).wires}), ends: Cable.inOrder(cable(r).ends).map(({id, along, face, stripe}) => [id, along ?? null, face ?? null, stripe ?? null])}])];
    return {...(items.length && {items}), ...((mates.length || runs.length) && {joins: hash(joins)})};
  }
  // root: {letter, root} of the product itself.
  function things(flats, root) {
    const list = [], known = new Map(), own = new Map();
    const thing = content => add(known, canon(content), () => list.push(content) - 1);
    const variantOf = v => v ? {id: v.id, name: v.name} : null, pinned = r => r === "working" ? {letter: null, root: null} : {letter: r.letter, root: r.root};
    const tops = flats.map(({flat: f, selected}) => {
      const {places, modules} = f.model, below = new Map(), at = new Map(selected.map(s => [s.path[0], s]));
      for (const p of [...places.values()].sort((a, b) => order(a.path, b.path))) add(below, upOf(p.path), () => []).push(p);
      const body = (path, design, variant, key) => {
        const holds = (below.get(path) || []).map(p => [last(p.path), shortOf(p.name), make(p)]);
        return {...(holds.length && {holds}), ...add(own, key + " " + (variant?.id ?? ""), () => ownOf(design, variant?.id ?? null))};
      };
      const make = p => {
        const m = modules.get(p.path), s = at.get(p.path), src = f.model.sources.get(p.source), {letter, root} = pinned(p.revision);
        const head = {project: p.project, name: p.title, letter, root, ...(src?.supply && {supply: src.supply}), ...(src?.supply === "bought" && src.bought && {bought: src.bought})};
        if (m) return thing({...head, pcb: null, variant: variantOf(m.variant), ...body(p.path, m.design, m.variant, p.key)});
        return thing({...head, pcb: p.pcb === null ? null : {id: p.pcb, name: s?.project.documents.find(d => d.id === p.pcb)?.name ?? ""}, variant: variantOf(s?.variant ?? (p.variant === null ? null : {id: p.variant, name: ""}))});
      };
      return thing({project: f.product.id, name: f.product.name || "Product", letter: root?.letter ?? null, root: root?.root ?? null, pcb: null, variant: variantOf(f.variant), ...body("", f.product, f.variant, "")});
    });
    return {things: list, tops, thing};
  }
  const shortOf = name => name.split(" › ").at(-1);
  const reportHash = reports => ({rule: RULE, hash: hash(reports.map(r => [r.variant?.id ?? null, r.rows, r.wires]))});
  // orders: [{project, name, letter, root, pcb, variant, quantity, release}], the bare boards. flats and reports: one of each build.
  function record(flats, builds, {orders, reports, root}) {
    const {things: list, tops, thing} = things(flats, root), bought = orders.map(({quantity, release, ...content}) => ({thing: thing(content), quantity, release: release ?? null}));
    return {format: FORMAT, things: list, variants: builds.map((b, i) => ({id: b.id, name: b.name, quantity: b.quantity, thing: tops[i]})), orders: bought, report: reportHash(reports)};
  }
  const readable = build => build?.format === FORMAT && Array.isArray(build.things) && Array.isArray(build.variants) && Array.isArray(build.orders);
  function again(product, children, {build}) {
    if (!readable(build)) fail("This release has no record of what was built that this Waffle can read.");
    const root = build.things[build.variants[0].thing], builds = build.variants;
    const flats = builds.map(b => S.select(product, children, {variant: b.id})), reports = builds.map(b => S.report(product, children, {variant: b.id})), now = things(flats, root);
    const made = {...build, things: now.things, variants: builds.map((b, i) => ({...b, thing: now.tops[i]}))}, {lines} = compare({build}, {build: made});
    const report = build.report?.rule !== RULE ? "not comparable" : reportHash(reports).hash === build.report.hash ? "same" : "changed", missing = flats.flatMap(f => f.missing.map(m => m.text));
    return {same: !lines.length && report === "same" && !missing.length, lines, report, missing: [...new Set(missing)]};
  }

  // ------------------------------------------------------------------ two records
  // Everything of one variant by its place: Map(path -> {what, key, name, title, text, quantity, joins}). what: "product", "board" or "item".
  function placesOf({things: list}, top) {
    const out = new Map(), walk = (number, path, name) => {
      const t = list[number], {project, pcb, variant, letter, root, items = [], holds = [], joins = null} = t;
      const supplyText = t.supply === "bought" ? "bought" + (told(t.bought ?? {}) ? " (" + told(t.bought) + ")" : "") : t.supply === "none" ? "not supplied" : null;
      out.set(path, {what: pcb ? "board" : "product", key: project + "/" + (pcb?.id ?? ""), name, title: t.name, letter, root, text: [letter === null ? "working design" : "Rev " + letter, variant?.name, supplyText].filter(Boolean).join(", "), variant: variant?.id ?? null, joins});
      const down = path ? path + "/" : "", say = path ? name + " › " : "";
      for (const [id, own, text, quantity] of items) out.set(down + id, {what: "item", key: project + "/" + id, name: say + own, title: own, text: (quantity > 1 ? quantity + " × " : "") + text});
      for (const [id, own, inner] of holds) walk(inner, down + id, say + own);
    };
    walk(top, "", list[top].name);
    return out;
  }
  // Line: {change: "added" | "removed" | "changed" | "moved" | "wiring", what, title, before, after, places: [name], only?: [variant]}. "moved" is another design under
  // the same letter. A board that changed in four modules is one line with four places. only: the variants that have it, when not all have.
  // variants: [{id, name, before, after}], the quantities. orders: [{title, variant, before: [{letter, quantity}], after}], the bare boards that differ.
  function compare({build: a}, {build: b}) {
    if (!readable(a) || !readable(b)) return {comparable: false, variants: [], lines: [], orders: []};
    const variants = new Map(), lines = new Map(), both = [];
    for (const [side, {variants: list}] of [["before", a], ["after", b]]) for (const v of list) Object.assign(add(variants, v.id, () => ({id: v.id, before: null, after: null})), {name: v.name, [side]: v.quantity, [side + "Thing"]: v.thing});
    for (const v of variants.values()) {
      if (v.before === null || v.after === null) continue;
      both.push(v.name);
      const was = placesOf(a, v.beforeThing), now = placesOf(b, v.afterThing);
      const say = (change, x, before, after) => { const line = add(lines, canon([change, x.key, before, after]), () => ({change, what: x.what, title: x.title, before, after, places: new Set(), only: new Set()})); line.places.add(x.name); line.only.add(v.name); };
      const gone = path => { for (let up = upOf(path); path; path = up, up = upOf(path)) if (path !== "" && was.has(up) !== now.has(up)) return true; return false; };
      for (const path of new Set([...was.keys(), ...now.keys()])) {
        const x = was.get(path), y = now.get(path);
        // What is in a product that came or went goes with it, and is in the quantities.
        if (!x || !y) { if (!gone(path)) say(x ? "removed" : "added", x ?? y, x?.text ?? null, y?.text ?? null); continue; }
        if (path === "") { if (x.joins !== y.joins) say("wiring", y, null, null); continue; }
        if (x.key !== y.key || x.text !== y.text || x.variant !== y.variant) say("changed", y, x.title === y.title ? x.text : x.title + " " + x.text, x.title === y.title ? y.text : y.title + " " + y.text);
        else if (x.root !== y.root) say("moved", y, x.text, y.text);
        if (x.joins !== y.joins && x.joins !== undefined) say("wiring", y, null, null);
      }
    }
    const orders = new Map();
    for (const [side, build] of [["before", a], ["after", b]]) for (const {thing, quantity} of build.orders) {
      const t = build.things[thing], at = add(orders, canon([t.project, t.pcb?.id, t.variant?.id ?? null]), () => ({title: t.name, variant: t.variant?.name ?? null, before: [], after: []}));
      at[side].push({letter: t.letter, quantity});
    }
    return {comparable: true, variants: [...variants.values()].map(({beforeThing, afterThing, ...v}) => v),
      lines: [...lines.values()].map(({places, only, ...l}) => ({...l, places: [...places], ...(only.size < both.length && {only: [...only]})})),
      orders: [...orders.values()].filter(o => canon(o.before) !== canon(o.after))};
  }
  return Object.freeze({FORMAT, buildsOf, partsOf, things, record, again, compare, readable});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyBuild;
