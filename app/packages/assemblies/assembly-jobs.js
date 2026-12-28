"use strict";
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
// The work of the Assembly tab as background jobs (WaffleJobs). One worker holds the boards of a product (children, the
// Map of assembly.js) for as long as the tab is open, and each work is the function that MCP calls directly, so the
// editor and an agent give the same answer. The page holds no design of a child, only what a work returns.
//
//   on the page     given(project) -> the rows of a product, and the parts drawn in it, as `product` of a work.
//                   assembly-source.js has the session that asks for the works
//   in the worker   take(part), needs(work) -> module lists, compute(work, input, tell)
//
// Every input has load, a text that names one read of the children: assembly.begin starts it, assembly.child and
// assembly.missing fill it. A work for another load fails with code "not-loaded": the worker was lost, or a job was
// cancelled. The page then reads the children again, once (assembly-source.js).
// What a work refuses comes back as an answer and is thrown on the page: a worker that throws is not kept, and the
// children would go with it. WORKS below has the inputs and answers.
globalThis.WaffleAssemblyJobs = (() => {
  const G = globalThis, J = G.WaffleJobs;
  const fail = (message, code) => { throw Object.assign(Error(message), code && {code}); };

  // ------------------------------------------------------------------ in the worker
  const LATER = "This part of the Assembly tab is not built yet.";
  let load = null, children = new Map();
  const S = () => G.WaffleAssembly, brief = v => v && {id: v.id, name: v.name};
  // Loaded by the worker for the works that need them (needs), and never on the page.
  const fit = () => G.WaffleAssemblyFit ?? fail("The assembly's worker has no placement module."), step = () => G.WaffleAssemblyStep ?? fail("The assembly's worker has no STEP module."), builds = () => G.WaffleAssemblyBuild ?? fail("The assembly's worker has no release module."), release = () => G.WaffleAssemblyRelease ?? fail("The assembly's worker has no release module.");
  const childOf = key => { const child = children.get(key); return child?.owner ? child : fail(child?.text || "This board has not been read."); };
  const tree = () => G.WaffleAssemblyTree, design = ({key, revision}) => S().designAt(children, childOf(key), revision);
  // A child as one read of its folder gave it -> {owner, saved?, compared?, provenance?, notes?} (assembly-tree.js). One that is decoded already stays as it is.
  const decode = read => read.owner ? read : fail(LATER);

  const WORKS = {
    // ---- the children
    "assembly.begin": input => { children = new Map(); load = input.load; return {}; },
    // {product, compare} -> {needs: [{key, project: {id, name, path}, revision, above, also?}]}: what must still be read of the tree. Read, and ask again until it is empty.
    // compare: also what assembly.ladder compares, the saved design and the newest released revision of each child, which then has compared: true
    "assembly.needs": ({product, compare}) => ({needs: tree().needs(product, children, {work: compare})}),
    // {keys: of the children (assembly-tree.js keyOf), …} -> {id, name}
    "assembly.child": ({keys, ...read}) => { const child = decode(read); hold(keys, child); return brief(child.owner); },
    "assembly.missing": ({keys, reason, text}) => { hold(keys, {missing: reason, text}); return {}; },
    // {key, revision?} -> what a dialog offers of a child: its revisions, and the boards and variants of one that was read
    "assembly.choices": input => {
      const owner = childOf(input.key).owner, d = input.revision && design(input);
      return {...brief(owner), revisions: (owner.revisions || []).map(({id, root, letter, status, released, date}) => ({id, root, letter, status, released, date})),
        ...(d && {boards: d.documents.filter(b => b.kind === "pcb").map(brief), variants: G.Waffle.variants.list(d).map(brief)})};
    },
    // {key, revision, pcb, variant} -> the contacts a board can publish (WaffleAssembly.contacts), also for the connector face
    "assembly.contacts": input => S().contacts(design(input), input.pcb, input.variant),
    // ---- the rows
    // variant, everywhere: of the product, null for the base design
    // {product, variant} -> {report, missing, boards: [{instance: path, child: key, revision, variant, interfaces}]}
    "assembly.report": ({product, variant}) => {
      const view = S().open(product, children, {variant}), {selected, missing, flat: {model}} = view;
      return {report: S().report(product, children, {variant}, view), missing, boards: [...selected.values()].map(s => ({instance: s.path[0], child: model.places.get(s.path[0]).key, pcb: s.board,
        revision: s.revision && {id: s.revision.id, root: s.revision.root, letter: s.revision.letter}, variant: brief(s.variant), interfaces: s.interfaces}))};
    },
    // {product, all} -> what each variant has of its own (WaffleAssemblyTree.table)
    "assembly.variants": ({product, all}) => tree().table(product, children, {all}),
    // {product, variant, path, object?} -> {steps}: why something is not there, what can be changed here first
    "assembly.why": ({product, variant, path, object}) => ({steps: tree().why(product, children, {variant, path, object})}),
    // {product} -> what must be released first, and what the release takes up
    "assembly.ladder": ({product}) => tree().ladder(product, children),
    // {product, edits: [the edits of WaffleAssembly.edit]} -> {label, rows: {row key: row | null}}, which the page applies as one step
    "assembly.edit": ({product, edits}) => {
      const next = {...product}, made = edits.map(e => S().edit(next, e, children));
      return {label: made.length === 1 ? made[0].label : "change assembly", rows: Object.fromEntries(made.flatMap(m => m.keys).map(k => [k, next[k] ?? null]))};
    },
    // {product, edits} -> {complete, changes, added, gone, variants}: what these edits would change, in the base design and in each variant in
    // which that is something else. Review Update shows it.
    "assembly.try": ({product, edits}) => S().attempt(product, children, next => { for (const e of edits) S().edit(next, e, children); }),
    // ---- the STEP files a child only refers to
    // {product, use: "shape" | "release", options} -> [{child, sha256, byteLength, shape, text}] and enclosures, as assembly_models of mcp/assembly.js
    "assembly.wanted": () => fail(LATER),
    // {files: [{sha256, byteLength, bytes, shape, text}]}: what of them could be read (WafflePartModels.learn, keep)
    "assembly.files": () => fail(LATER),
    // ---- where the boards stand
    "assembly.poses": ({product, variant}) => fit().poses(product, children, {variant}),
    "assembly.seat": ({product, variant, mate, instance, height}) => fit().seat(product, children, mate, {instance, height, variant}),
    "assembly.clearance": ({product, variant}) => fit().clearance(product, children, {variant}),
    // {product, child, pcb, variant: of that board}
    "assembly.meshes": ({product, child, pcb, variant}) => fit().meshes(product, children, {child, pcb, variant}),
    // {product, variant} -> tessellated flat/table cables and placed W8 loose parts
    "assembly.cableMeshes": ({product, variant}) => fit().cableMeshes(product, children, {variant}),
    // {product, variant, options} -> {name, data, stats, notes}, whole-product AP214 STEP assembly
    "assembly.step": ({product, variant, options}, tell) => step().export(product, children, {variant, ...options}, tell),
    // ---- what is built. build: a number, or [{variant, quantity}] (assembly-release.js)
    "assembly.quantities": ({product, build}) => release().quantities(product, children, build),
    "assembly.plan": ({product, build, options}) => release().plan(product, children, build, options),
    "assembly.tables": ({product, build, date}) => release().tables(product, children, {build, date}),
    "assembly.gate": ({product, options}) => release().gate(product, children, options),
    "assembly.release": ({product, options}, tell) => release().release(product, children, options, tell),
    // {before, after}: two records -> what differs, down the tree
    "assembly.compare": ({before, after}) => builds().compare(before, after),
    // {product: at the revision of the record, record} -> whether the same is made of the children again
    "assembly.again": ({product, record}) => builds().again(product, children, record)
  };
  function hold(keys, child) { children = tree().beside(children, keys.map(key => [key, child])); }
  // The module lists (translator-worker-modules.js) a work needs beside this file's own.
  const FIT = ["assembly.poses", "assembly.seat", "assembly.clearance", "assembly.meshes", "assembly.cableMeshes"], STEP_WORK = ["assembly.step"], BUILD = ["assembly.quantities", "assembly.plan", "assembly.tables", "assembly.gate", "assembly.release", "assembly.compare", "assembly.again"];
  const needs = work => FIT.includes(work) ? ["assembly-fit"] : STEP_WORK.includes(work) ? ["assembly-step"] : BUILD.includes(work) ? ["assembly-release"] : [];
  function take({language, messages}) {
    if (language !== "en") { G.WaffleI18n.add(language, messages || {}); G.WaffleI18n.setLocale(language); }
  }
  function compute(work, input, tell) {
    try {
      if (work !== "assembly.begin" && input.load !== load) fail("The boards of this product are not in the background worker.", "not-loaded");
      return {value: WORKS[work](input, tell)};
    } catch (error) {
      if (error instanceof RangeError) throw error;   // out of memory: this worker goes
      return {refused: {message: error.message, ...(error.code && {code: error.code}), ...(error.gates && {gates: error.gates})}};
    }
  }

  // ------------------------------------------------------------------ on the page
  const worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => (G.WaffleEngine?.workerSource?.() || "") + "\n" + G.WaffleImportWorkerSource});
  const names = {"assembly.child": "reading of the boards", "assembly.release": "release", "assembly.clearance": "clearance check", "assembly.step": "STEP export"};
  for (const id of Object.keys(WORKS)) {
    J.work({id, owner: "assembly", compute: (input, tell) => compute(id, input, tell)});
    J.kind({id, owner: "assembly", name: names[id] || "assembly report", record: "manufacturing", worker, run: function* (input) { return yield {work: id, input}; }});
  }
  const ROW = /^(?:assembly|interface)\./;
  const ercRulesOf = project => {
    const list = Array.isArray(project?.rules?.list) ? project.rules.list.filter(r => r?.type === "ercPinMatrix") : [];
    return list.length ? {format: project.rules.format, version: project.rules.version, units: project.rules.units, list} : null;
  };
  /** What the works read of the open product: its rows, ERC pin-matrix rules, legacy ERC settings, waivers, variants, releases, revisions,
   *  and that it draws parts of its own, which quantities says. */
  const given = project => {
    const rules = ercRulesOf(project);
    return {id: project.id, name: project.name, library: [],
      ...(rules && {rules}), ...(project.erc && {erc: project.erc}), ...(project.waivers && {waivers: project.waivers}),
      ...(project.variants?.length && {variants: project.variants.map(({id, name, parts}) => ({id, name, ...(parts && Object.keys(parts).length && {parts: {drawn: {}}})}))}),
      ...(project.releases?.length && {releases: project.releases.map(r => ({name: r?.name, date: r?.date}))}), ...(project.revision && {revision: project.revision}), ...(project.revisions?.length && {revisions: project.revisions.map(({id, letter, root, status}) => ({id, letter, root, status}))}), ...Object.fromEntries(Object.entries(project).filter(([key]) => ROW.test(key))),
      documents: project.documents.map(({id, name, kind, items}) => ({id, name, kind, items: (items || []).filter(i => i.kind === "part").map(({id, kind}) => ({id, kind}))}))};
  };
  return Object.freeze({given, take, needs, compute});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyJobs;
