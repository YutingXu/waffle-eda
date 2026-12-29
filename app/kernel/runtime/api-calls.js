"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleJobs && typeof require === "function") require("../jobs/jobs.js");
// Engine-backed WaffleAPI calls (including optional shapes(engine, design, options) for STEP bodies) and package slots.
globalThis.WaffleAPICalls = (() => {
  const J = globalThis.WaffleJobs, Host = globalThis.WaffleKernelHost, plain = Host.isPlain;
  const calls = new Map(), methodHandlers = new Map(), commandNamespaces = new Map(), documentFields = new Map(), placeableChecks = new Map(), transactionHosts = new Map(), prepareHooks = new Map();
  const PLAIN_VALUES = 2e7, PLAIN_TEXT = 2.5e8, deep = x => JSON.parse(JSON.stringify(x));
  const plainRecord = x => Host.isPlainProto(x) && !Object.prototype.hasOwnProperty.call(x, "key");

  function toPlain(v, json = false, limits = {}) {
    const maxValues = limits.values ?? PLAIN_VALUES, maxText = limits.text ?? PLAIN_TEXT, deadline = limits.deadline ?? Infinity, seen = new Set();
    let values = 0, text = 0, checkAt = 1024;
    const tooLarge = () => { throw Error("The result is too large to return: as JSON it has more than " + (text > maxText ? maxText + " characters of text" : maxValues + " values") + ". An object it refers to more than once counts each time."); };
    function walk(x, depth) {
      if (++values > maxValues) tooLarge();
      if (typeof x === "string") { if ((text += x.length) > maxText) tooLarge(); return x; }
      if (typeof x === "bigint") return String(x);
      if (x == null || typeof x !== "object") return typeof x === "function" || typeof x === "symbol" ? undefined : x;
      if (depth > 40 || seen.has(x)) return null;
      if (values >= checkAt && ((checkAt = values + 1024), Date.now() > deadline)) throw Error(limits.late || "Preparing the result took too long.");
      seen.add(x);
      try {
        const d = depth + 1;
        if (x instanceof Map) { const o = []; for (const [k, w] of x) o.push(plainRecord(w) ? {key: walk(k, d), ...walk(w, d)} : [walk(k, d), walk(w, d)]); return o; }
        if (x instanceof Set) { const o = []; for (const w of x) o.push(walk(w, d)); return o; }
        if (ArrayBuffer.isView(x)) {
          const wide = typeof BigInt64Array === "function" && (x instanceof BigInt64Array || x instanceof BigUint64Array);
          if (!json && !wide) return x;
          const list = x instanceof DataView ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : x;
          if ((values += list.length) > maxValues) tooLarge();
          return wide ? Array.from(list, String) : Array.from(list);
        }
        if (x instanceof Date) return Number.isNaN(x.getTime()) ? null : x.toISOString();
        if (Array.isArray(x)) { const o = new Array(x.length); for (let i = 0; i < x.length; i++) o[i] = walk(x[i], d); return o; }
        const o = {}; for (const k of Object.keys(x)) { const w = walk(x[k], d); if (w !== undefined) o[k] = w; }
        return o;
      } finally { seen.delete(x); }
    }
    return walk(v, 0);
  }
  function fork(live, touched, library) {
    const out = {...live, documents: live.documents.map(d => (touched === "all" || touched.has(d.id) ? deep(d) : d)), library: library ? deep(live.library) : live.library};
    if (touched === "all") for (const k of Object.keys(out)) if (k !== "documents" && k !== "library" && out[k] !== null && typeof out[k] === "object") out[k] = deep(out[k]);
    return out;
  }
  const documentById = (project, id) => { const d = project.documents.find(x => x.id === id); if (!d) throw Error("Unknown document " + id + "."); return d; };
  const pinRows = (d, item, def) => Waffle.pins(item, def, d.kind).map(p => ({number: p.number, name: p.name, x: p.at[0], y: p.at[1], w: p.w, h: p.h,
    shape: p.shape, layer: d.kind === "pcb" ? WaffleLayers.padLayer(item, p) : p.layer, angle: (p.angle || 0) + (item.angle || 0),
    ...(typeof p.fn === "string" && p.fn ? {fn: p.fn} : {}), net: d.kind === "pcb" ? item.pinNets?.[p.number] ?? p.net ?? "" : undefined}));
  function proposal(live, after, {tool, label, itemPairs}) {
    try { Waffle.validate(after); } catch (e) { throw Error("The edit would leave the project invalid: " + e.message); }
    if (!globalThis.WaffleProposal) throw Error("Proposals are unavailable in this build.");
    return globalThis.WaffleProposal.build(live, after, {allowV1: false, tool, summary: String(label), itemPairs}).proposal;
  }
  function compute(method, {document: id, options, tool, draft}, {project, defs}, tell) {
    const call = calls.get(method), engine = globalThis[call.engine], at = p => (id ? documentById(p, id) : null);
    if (call.steps) { const steps = call.steps(engine, {project, defs, doc: at(project)}, options); let s; do s = steps.next(); while (!s.done); return s.value; }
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
  const bindSlot = (map, label, norm) => (key, val) => {
    if (typeof key !== "string" || !key) throw Error(label + " must be a non-empty string.");
    const prev = map.get(key) ?? null, next = val ? norm(key, val) : undefined;
    if (next === undefined) map.delete(key); else map.set(key, next);
    return prev;
  };
  const fnOnly = (_, fn) => (typeof fn === "function" ? fn : undefined);
  const registerMethod = bindSlot(methodHandlers, "API method name", (m, spec) => {
    if (!plain(spec) || typeof spec.run !== "function") throw Error("API method " + m + " requires a spec with a run function.");
    if (!Object.prototype.hasOwnProperty.call(spec, "permission") || (spec.permission !== null && (typeof spec.permission !== "string" || !spec.permission)))
      throw Error("API method " + m + " requires an explicit permission string or null.");
    return Object.freeze({...spec});
  });
  const registerCommandNamespace = bindSlot(commandNamespaces, "Command namespace prefix", (p, spec) => {
    if (!plain(spec) || (spec.execute != null && typeof spec.execute !== "function") || (spec.list != null && typeof spec.list !== "function"))
      throw Error("Command namespace " + p + " requires a plain spec.");
    return Object.freeze({...spec, prefix: p});
  });
  function commandNamespace(id) {
    if (typeof id !== "string") return null;
    let best = null; for (const [p, spec] of commandNamespaces) if (id.startsWith(p) && (!best || p.length > best.prefix.length)) best = spec;
    return best;
  }
  function unplaceableReason(def) {
    if (!def) return null;
    for (const check of placeableChecks.values()) { const msg = check(def); if (typeof msg === "string" && msg) return msg; }
    return !placeableChecks.has("obsolete") && String(def.state || "").trim().toLowerCase() === "obsolete" ? (def.name || def.id) + " is marked obsolete and cannot be placed." : null;
  }
  function registerPrepare(phase, id, fn) {
    if (typeof phase !== "string" || !phase || typeof id !== "string" || !id) throw Error("Prepare hook requires a phase and id.");
    let list = prepareHooks.get(phase); if (!list) prepareHooks.set(phase, list = new Map());
    const prev = list.get(id) ?? null;
    if (typeof fn !== "function") { list.delete(id); if (!list.size) prepareHooks.delete(phase); } else list.set(id, fn);
    return prev;
  }
  const exported = Object.freeze({register, find: m => calls.get(m), compute, defsOf, plain, toPlain, fork, documentById, pinRows, proposal,
    registerMethod, method: n => methodHandlers.get(n) ?? null, methods: () => [...methodHandlers.entries()],
    registerCommandNamespace, commandNamespace, commandNamespaces: () => [...commandNamespaces.values()],
    registerDocumentField: bindSlot(documentFields, "Document field name", fnOnly), documentField: f => documentFields.get(f) ?? null,
    registerPlaceableCheck: bindSlot(placeableChecks, "Placeable check id", fnOnly), unplaceableReason,
    provideTransactionHost: bindSlot(transactionHosts, "Transaction host slot", (_, x) => x), transactionHost: s => transactionHosts.get(s) ?? null,
    registerPrepare, prepares: phase => [...(prepareHooks.get(phase)?.values() || [])]});
  Host.provide("apiCalls", exported);
  return exported;
})();
