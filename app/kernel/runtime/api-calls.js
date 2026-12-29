"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleJobs && typeof require === "function") require("../jobs/jobs.js");
// The calls of WaffleAPI that start an engine (api.drc(), api.route(), …). The package that owns the engine registers
// them; WaffleAPI (atrium-api.js) asks here and names no engine. Each is a job "api.<call>" of the job table: the editor
// runs it in a worker that holds a copy of the design (engine-calls.js), every other host runs it straight through.
//
//   register(owner, record, {[method]: call})   record: the area its time is recorded under
//   call: name     what the user calls it, for the job host's messages
//         engine   the global it runs, handed to the functions below; it is loaded first where modules load on demand
//         ready(engine, design, options)         loads what else this call needs, on the page; may answer later
//         shapes(engine, design, options)        whether it measures the bodies of parts: the STEP files that the project's
//                                                folder keeps then go with the design
//         run(engine, design, options)           a read: its answer, as plain data
//     or  steps(engine, design, options)         a read of what the page keeps up to date from edit to edit, as a generator:
//                                                the editor answers it on the page, between two frames. undefined: the
//                                                design changed meanwhile, or another reader took the pass, so ask again
//     or  plan(engine, design, options)          an edit of design.project, which is a copy: {out, shown}. out goes
//                                                back to the caller, with what became of the edit
//         label    the edit's name; whole: it may change any document, not only the one asked for
//         dry      options.dryRun asks for out alone
//         show(engine, design, shown)            draws `shown` while the user reviews the edit, on the page. Gives what ends it
//         lookup   a read of what the page keeps ready anyway (milliseconds on a large board), so it makes no job
//   design: {project, defs, doc, draft, tell, journal}   doc: the document asked for; draft: for a drafted preview;
//     tell(x): progress, which a long engine must give (engine-calls.js ends one that is silent); journal: with steps, on the page
globalThis.WaffleAPICalls = (() => {
  const J = globalThis.WaffleJobs, Host = globalThis.WaffleKernelHost;
  const calls = new Map(), methodHandlers = new Map(), commandNamespaces = new Map();
  const documentFields = new Map(), placeableChecks = new Map(), transactionHosts = new Map(), prepareHooks = new Map();
  const plain = x => x !== null && typeof x === "object" && !Array.isArray(x);

  // Maps, Sets and typed arrays become JSON-friendly values for scripts and MCP. A Map entry is
  // {key, ...value} when its value is a plain record without its own `key` field, otherwise
  // [key, value], so every key survives. BigInts become decimal text and a cycle becomes null.
  // `json` also turns typed arrays into arrays, for results sent as JSON text.
  // JSON writes an object once for every place that refers to it, so a few shared objects can
  // stand for an enormous result. The walk is bounded as JSON would expand it: at most
  // `limits.values` values (objects, array elements and fields) and `limits.text` characters of
  // text, and it stops at `limits.deadline` (a Date.now() time). Past a bound it throws.
  const PLAIN_VALUES = 2e7, PLAIN_TEXT = 2.5e8;
  const plainRecord = x => plain(x) && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null) && !Object.prototype.hasOwnProperty.call(x, "key");
  function toPlain(v, json = false, limits = {}) {
    const maxValues = limits.values ?? PLAIN_VALUES, maxText = limits.text ?? PLAIN_TEXT, deadline = limits.deadline ?? Infinity;
    const path = new Set();
    let values = 0, text = 0, checkAt = 1024;
    const tooLarge = () => { throw Error("The result is too large to return: as JSON it has more than " + (text > maxText ? maxText + " characters of text" : maxValues + " values") + ". An object it refers to more than once counts each time."); };
    function walk(v, depth) {
      if (++values > maxValues) tooLarge();
      if (typeof v === "string") { if ((text += v.length) > maxText) tooLarge(); return v; }
      if (typeof v === "bigint") return String(v);
      if (v == null || typeof v !== "object") return typeof v === "function" || typeof v === "symbol" ? undefined : v;
      if (depth > 40 || path.has(v)) return null;
      if (values >= checkAt) { checkAt = values + 1024; if (Date.now() > deadline) throw Error(limits.late || "Preparing the result took too long."); }
      path.add(v);
      try {
        const d = depth + 1;
        if (v instanceof Map) {
          const out = [];
          for (const [k, x] of v) out.push(plainRecord(x) ? {key: walk(k, d), ...walk(x, d)} : [walk(k, d), walk(x, d)]);
          return out;
        }
        if (v instanceof Set) { const out = []; for (const x of v) out.push(walk(x, d)); return out; }
        if (ArrayBuffer.isView(v)) {
          const wide = typeof BigInt64Array === "function" && (v instanceof BigInt64Array || v instanceof BigUint64Array);
          if (!json && !wide) return v;
          const list = v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v;
          if ((values += list.length) > maxValues) tooLarge();
          return wide ? Array.from(list, String) : Array.from(list);
        }
        if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
        if (Array.isArray(v)) { const out = new Array(v.length); for (let i = 0; i < v.length; i++) out[i] = walk(v[i], d); return out; }
        const out = {};
        for (const k of Object.keys(v)) { const x = walk(v[k], d); if (x !== undefined) out[k] = x; }
        return out;
      } finally { path.delete(v); }
    }
    return walk(v, 0);
  }

  // A copy to edit: only the touched documents (ids, or "all"), and the library when asked, are copied.
  function fork(live, touched, library) {
    const out = {...live, documents: live.documents.map(d => (touched === "all" || touched.has(d.id) ? JSON.parse(JSON.stringify(d)) : d)),
      library: library ? JSON.parse(JSON.stringify(live.library)) : live.library};
    // si-sim: project-level fields are copied too, so a dry run never writes through to the live project.
    if (touched === "all") for (const k of Object.keys(out)) if (k !== "documents" && k !== "library" && out[k] !== null && typeof out[k] === "object") out[k] = JSON.parse(JSON.stringify(out[k]));
    return out;
  }
  // The v1 wire format uses IDs. A deleted ID must not bind to a namesake.
  function documentById(project, id) {
    const d = project.documents.find(d => d.id === id);
    if (!d) throw Error("Unknown document " + id + ".");
    return d;
  }
  // Extra fields of a part's pins as the API gives them, with the net that a board has on each.
  const pinRows = (d, item, def) => Waffle.pins(item, def, d.kind).map(p => ({number: p.number, name: p.name, x: p.at[0], y: p.at[1], w: p.w, h: p.h,
    shape: p.shape, layer: d.kind === "pcb" ? WaffleLayers.padLayer(item, p) : p.layer, angle: (p.angle || 0) + (item.angle || 0), ...(typeof p.fn === "string" && p.fn ? {fn: p.fn} : {}), net: d.kind === "pcb" ? item.pinNets?.[p.number] ?? p.net ?? "" : undefined}));

  // The guarded proposal between a project and its edited copy, or null when nothing changed.
  function proposal(live, after, {tool, label, itemPairs}) {
    try { Waffle.validate(after); } catch (e) { throw Error("The edit would leave the project invalid: " + e.message); }
    const P = globalThis.WaffleProposal;
    if (!P) throw Error("Proposals are unavailable in this build.");
    return P.build(live, after, {allowV1: false, tool, summary: String(label), itemPairs}).proposal;
  }

  /** One call on a design at hand. input: {document, options, tool, draft}. A read gives its answer, an edit
   *  {proposal, out, shown}: nothing is changed here. */
  function compute(method, {document: id, options, tool, draft}, {project, defs}, tell) {
    const call = calls.get(method), engine = globalThis[call.engine], at = p => id ? documentById(p, id) : null;
    if (call.steps) { const steps = call.steps(engine, {project, defs, doc: at(project)}, options); let step; do step = steps.next(); while (!step.done); return step.value; }
    if (call.run) return call.run(engine, {project, defs, doc: at(project), tell}, options);
    const dry = call.dry && options.dryRun, after = dry ? fork(project, "all", true) : fork(project, id && !call.whole ? new Set([id]) : "all", false);
    const {out, shown} = call.plan(engine, {project: after, defs, doc: at(after), draft, tell}, options);
    return dry ? out : {proposal: proposal(project, after, {tool, label: call.label}), out, shown};
  }
  const defsOf = project => new Map(project.library.map(d => [d.id, d]));
  function register(owner, record, table) {
    for (const [method, call] of Object.entries(table)) {
      const id = "api." + method;
      J.work({id, owner, compute: ({project, defs, ...input}, tell) => compute(method, input, {project, defs: defs || defsOf(project)}, tell)});
      J.kind({id, owner, name: call.name, record, run: function* (input) { return yield {work: id, input}; }});
      calls.set(method, Object.freeze({...call}));
    }
  }
  function registerMethod(method, spec) {
    if (typeof method !== "string" || !method) throw Error("API method name must be a non-empty string.");
    const prev = methodHandlers.get(method) ?? null;
    if (!spec) methodHandlers.delete(method);
    else {
      if (!plain(spec) || typeof spec.run !== "function") throw Error("API method " + method + " requires a spec with a run function.");
      if (!Object.prototype.hasOwnProperty.call(spec, "permission") ||
        (spec.permission !== null && (typeof spec.permission !== "string" || !spec.permission)))
        throw Error("API method " + method + " requires an explicit permission string or null.");
      methodHandlers.set(method, Object.freeze({...spec}));
    }
    return prev;
  }
  function registerCommandNamespace(prefix, spec) {
    if (typeof prefix !== "string" || !prefix) throw Error("Command namespace prefix must be a non-empty string.");
    const prev = commandNamespaces.get(prefix) ?? null;
    if (!spec) commandNamespaces.delete(prefix);
    else {
      if (!plain(spec) || (spec.execute != null && typeof spec.execute !== "function") || (spec.list != null && typeof spec.list !== "function"))
        throw Error("Command namespace " + prefix + " requires a plain spec.");
      commandNamespaces.set(prefix, Object.freeze({...spec, prefix}));
    }
    return prev;
  }
  function commandNamespace(id) {
    if (typeof id !== "string") return null;
    let best = null;
    for (const [prefix, spec] of commandNamespaces)
      if (id.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) best = spec;
    return best;
  }
  function registerDocumentField(field, writer) {
    if (typeof field !== "string" || !field) throw Error("Document field name must be a non-empty string.");
    const prev = documentFields.get(field) ?? null;
    if (typeof writer !== "function") documentFields.delete(field);
    else documentFields.set(field, writer);
    return prev;
  }
  function registerPlaceableCheck(id, check) {
    if (typeof id !== "string" || !id) throw Error("Placeable check id must be a non-empty string.");
    const prev = placeableChecks.get(id) ?? null;
    if (typeof check !== "function") placeableChecks.delete(id);
    else placeableChecks.set(id, check);
    return prev;
  }
  function unplaceableReason(def) {
    if (!def) return null;
    for (const check of placeableChecks.values()) {
      const msg = check(def);
      if (typeof msg === "string" && msg) return msg;
    }
    if (!placeableChecks.has("obsolete") && String(def.state || "").trim().toLowerCase() === "obsolete")
      return (def.name || def.id) + " is marked obsolete and cannot be placed.";
    return null;
  }
  function provideTransactionHost(slot, impl) {
    if (typeof slot !== "string" || !slot) throw Error("Transaction host slot must be a non-empty string.");
    const prev = transactionHosts.get(slot) ?? null;
    if (!impl) transactionHosts.delete(slot);
    else transactionHosts.set(slot, impl);
    return prev;
  }
  function registerPrepare(phase, id, fn) {
    if (typeof phase !== "string" || !phase || typeof id !== "string" || !id)
      throw Error("Prepare hook requires a phase and id.");
    let list = prepareHooks.get(phase);
    if (!list) { list = new Map(); prepareHooks.set(phase, list); }
    const prev = list.get(id) ?? null;
    if (typeof fn !== "function") {
      list.delete(id);
      if (!list.size) prepareHooks.delete(phase);
    } else list.set(id, fn);
    return prev;
  }
  const exported = Object.freeze({
    register, find: method => calls.get(method), compute, defsOf, plain, toPlain, fork, documentById, pinRows, proposal,
    registerMethod, method: name => methodHandlers.get(name) ?? null, methods: () => [...methodHandlers.entries()],
    registerCommandNamespace, commandNamespace, commandNamespaces: () => [...commandNamespaces.values()],
    registerDocumentField, documentField: field => documentFields.get(field) ?? null,
    registerPlaceableCheck, unplaceableReason,
    provideTransactionHost, transactionHost: slot => transactionHosts.get(slot) ?? null,
    registerPrepare, prepares: phase => [...(prepareHooks.get(phase)?.values() || [])]
  });
  Host.provide("apiCalls", exported);
  return exported;
})();
