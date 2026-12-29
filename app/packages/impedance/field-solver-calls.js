"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// WaffleAPI simulation.fieldSolve handler registered into Level-7 WaffleAPICalls.
(() => {
  // Field-solver results by geometry, shared by every caller (the key is the whole input).
  const FIELD_CACHE = new Map();
  const queues = new WeakMap();
  const queueFor = token => {
    let q = queues.get(token);
    if (!q) { q = {last: Promise.resolve(), pending: 0}; queues.set(token, q); }
    return q;
  };

  function simulationFieldSolve(ctx, geom, o = {}) {
    const checkSmallPlain = (v, msg) => { if (!ctx.plain(v) || !ctx.jsonSafe(v) || JSON.stringify(v).length > 4096) throw Error(msg); };
    checkSmallPlain(geom, "simulation.fieldSolve expects a cross-section object (see the field solver's geometry keys).");
    const opts = ctx.plain(o) ? o : {};
    const quality = opts.quality === "fast" ? "fast" : "normal", fGHz = Number(opts.fGHz) > 0 && Number(opts.fGHz) <= 100 ? Number(opts.fGHz) : undefined;
    let roughness;
    if (opts.roughness != null) {
      checkSmallPlain(opts.roughness, "simulation.fieldSolve: roughness must be a small plain JSON object.");
      roughness = ctx.clone(opts.roughness);
    }
    const dispersion = typeof opts.dispersion === "string" ? opts.dispersion : undefined;
    const key = JSON.stringify([geom, quality, fGHz ?? null, roughness ?? null, dispersion ?? null]);
    if (FIELD_CACHE.has(key)) return ctx.clone(FIELD_CACHE.get(key));
    const fieldQueue = queueFor(ctx.apiToken);
    if (fieldQueue.pending >= 8) throw Error("Too many field solves are waiting; await the ones already running.");
    fieldQueue.pending++;
    const job = fieldQueue.last.then(async () => {
      if (!globalThis.WaffleFieldSolver) await ctx.needModules(["WaffleFieldSolver"]);
      return globalThis.WaffleFieldSolver || null;
    }).then(FS => {
      if (!FS) throw Error("The field solver is unavailable in this build.");
      return FS.async(ctx.clone(geom), {quality, fGHz, roughness, dispersion});
    }).then(r => {
      const pickN = k => (Number.isFinite(r?.[k]) ? r[k] : null);
      const out = {ok: r?.ok !== false, error: r?.error ? String(r.error) : null};
      for (const k of ["z", "z0", "zodd", "zeven", "zdiff", "zcommon", "eeff", "eeffOdd", "eeffEven", "delay", "kb", "kf", "kfPsPerMm", "alpha_c", "alpha_d", "ms"]) out[k] = pickN(k);
      if (r?.matrices && ctx.plain(r.matrices)) out.matrices = ctx.clone(r.matrices);
      out.warnings = Array.isArray(r?.warnings) ? r.warnings.map(String).slice(0, 20) : [];
      if (FIELD_CACHE.size >= 256) FIELD_CACHE.delete(FIELD_CACHE.keys().next().value);
      FIELD_CACHE.set(key, out);
      return ctx.clone(out);
    }).finally(() => { fieldQueue.pending--; });
    fieldQueue.last = job.catch(() => { /* silent: best-effort-cleanup */ });
    return job;
  }

  WaffleKernelHost.when("apiCalls", C => {
    C.registerMethod("simulation.fieldSolve", {permission: "read:project", run: simulationFieldSolve});
  }, "field-solver-calls");
})();
