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
  const fit = () => G.WaffleAssemblyFit ?? fail("The assembly's worker has no placement module."), release = () => G.WaffleAssemblyRelease ?? fail("The assembly's worker has no release module.");
  const childOf = key => { const child = children.get(key); return child?.owner ? child : fail(child?.text || "This board has not been read."); };
  const design = ({key, revision}) => S().designAt(children, childOf(key), revision);
  // A child as one read of its folder gave it -> {owner, provenance?, notes?}. One that is decoded already stays as it is.
  const decode = read => read.owner ? read : fail(LATER);

  const WORKS = {
    // ---- the children
    "assembly.begin": input => { children = new Map(); load = input.load; return {}; },
    // {keys: source row IDs, …} -> {id, name}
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
    // {product} -> {report, missing, boards: [{instance, source, revision, variant, interfaces}]}
    "assembly.report": ({product}) => {
      const {selected, missing} = S().select(product, children), {instances} = S().read(product);
      return {report: S().report(product, children), missing, boards: selected.map(s => ({instance: s.path[0], source: instances.get(s.path[0]).source,
        revision: s.revision && {id: s.revision.id, root: s.revision.root, letter: s.revision.letter}, variant: brief(s.variant), interfaces: s.interfaces}))};
    },
    // {product, edits: [the edits of WaffleAssembly.edit]} -> {label, rows: {row key: row | null}}, which the page applies as one step
    "assembly.edit": ({product, edits}) => {
      const next = {...product}, made = edits.map(e => S().edit(next, e, children));
      return {label: made.length === 1 ? made[0].label : "change assembly", rows: Object.fromEntries(made.flatMap(m => m.keys).map(k => [k, next[k] ?? null]))};
    },
    // {product, edits} -> {complete, changes, added, gone}: what these edits would change. Review Update shows it.
    "assembly.try": ({product, edits}) => {
      const next = {...product}, before = S().report(product, children);
      for (const e of edits) S().edit(next, e, children);
      return S().compare(before, S().report(next, children));
    },
    // ---- the STEP files a child only refers to
    // {product, use: "shape" | "release", options} -> [{source, sha256, byteLength, shape, text}] and enclosures, as assembly_models of mcp/assembly.js
    "assembly.wanted": () => fail(LATER),
    // {files: [{sha256, byteLength, bytes, shape, text}]}: what of them could be read (WafflePartModels.learn, keep)
    "assembly.files": () => fail(LATER),
    // ---- where the boards stand
    "assembly.poses": ({product}) => fit().poses(product, children),
    "assembly.seat": ({product, mate, instance, height}) => fit().seat(product, children, mate, {instance, height}),
    "assembly.clearance": ({product, gap}) => fit().clearance(product, children, {gap}),
    "assembly.meshes": ({product, source, variant}) => fit().meshes(product, children, {source, variant}),
    // ---- what is built
    "assembly.quantities": ({product, build}) => release().quantities(product, children, build),
    "assembly.plan": ({product, build, options}) => release().plan(product, children, build, options),
    "assembly.tables": ({product, build, date}) => release().tables(product, children, {build, date}),
    "assembly.gate": ({product, options}) => release().gate(product, children, options),
    "assembly.release": ({product, options}, tell) => release().release(product, children, options, tell)
  };
  function hold(keys, child) { children = new Map(children); for (const key of keys) children.set(key, child); }
  // The module lists (translator-worker-modules.js) a work needs beside this file's own.
  const FIT = ["assembly.poses", "assembly.seat", "assembly.clearance", "assembly.meshes"], BUILD = ["assembly.quantities", "assembly.plan", "assembly.tables", "assembly.gate", "assembly.release"];
  const needs = work => FIT.includes(work) ? ["assembly-fit"] : BUILD.includes(work) ? ["assembly-release"] : [];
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
  const names = {"assembly.child": "reading of the boards", "assembly.release": "release", "assembly.clearance": "clearance check"};
  for (const id of Object.keys(WORKS)) {
    J.work({id, owner: "assembly", compute: (input, tell) => compute(id, input, tell)});
    J.kind({id, owner: "assembly", name: names[id] || "assembly report", record: "manufacturing", worker, run: function* (input) { return yield {work: id, input}; }});
  }
  const ROW = /^(?:assembly|interface)\./;
  /** What the works read of the open product: its rows, and that it draws parts of its own, which quantities says. */
  const given = project => ({id: project.id, name: project.name, library: [], ...Object.fromEntries(Object.entries(project).filter(([key]) => ROW.test(key))),
    documents: project.documents.map(({id, name, kind, items}) => ({id, name, kind, items: (items || []).filter(i => i.kind === "part").map(({id, kind}) => ({id, kind}))}))});
  return Object.freeze({given, take, needs, compute});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyJobs;
