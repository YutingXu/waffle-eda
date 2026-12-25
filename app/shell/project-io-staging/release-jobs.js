"use strict";
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
// A release as background jobs (WaffleJobs). Each work is the function that an agent's release calls directly
// (release.js), run in a worker on a copy of the open design, so the editor and an agent make the same release.
//   design(project, options)   the copy, in parts small enough to send between two frames (WaffleJobHost.open init)
//   take(part)                 in the worker: puts the parts together again
// The worker holds nothing that the page could not send again, so a lost worker costs time and nothing else.
globalThis.WaffleReleaseJobs = (() => {
  const J = globalThis.WaffleJobs, LONG = 4, NEAR = 4; // ms a part may take; levels sent one member at a time
  const plain = v => v !== null && typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v));
  const empty = v => Array.isArray(v) ? [] : Object.fromEntries(Object.keys(v).map(k => [k, null])); // the order of the keys is part of the design

  // Each yield returns the time it took to send that part, which sizes the next one.
  function* cut(value, path) {
    const list = Array.isArray(value);
    if (!list && !plain(value) || !Object.keys(value).length) { yield {path, value}; return; }
    if (list && path.at(-1) !== "documents") {
      yield {path, value: []};
      for (let from = 0, count = 32; from < value.length;) {
        const ms = yield {path, items: value.slice(from, from + count)};
        from += count;
        if (ms > LONG) count = Math.max(1, count >> 1); else if (ms < LONG / 3) count *= 2;
      }
      return;
    }
    if (path.length > NEAR) { yield {path, value}; return; }
    // Small members go with their owner, the rest one by one.
    const small = empty(value), large = [];
    for (const k of Object.keys(value)) if (value[k] !== null && typeof value[k] === "object") large.push(k); else small[k] = value[k];
    yield {path, value: small};
    for (const k of large) yield* cut(value[k], [...path, k]);
  }
  /** The open design for a release's worker. files: the scripts this page has loaded: the worker loads those and no
   *  others, so its checks use the same rule modules. */
  function* design(project, {files}) {
    const I = globalThis.WaffleI18n, language = I?.locale?.() || "en";
    yield {files, language, messages: I?.catalogue?.(language) || null};
    yield* cut(WaffleRevisionRecord.withoutSnapshotData(project), ["project"]);
    for (const doc of project.documents) {
      const enclosure = globalThis.WaffleMCADStep?.sendable(doc);
      if (enclosure) yield {doc: doc.id, enclosure};
    }
  }

  // ---------------------------------------------------------------- in the worker
  let held = null;
  function take(part) {
    if (part.files) {
      held = {project: null, whole: false};
      if (part.language !== "en") { WaffleI18n.add(part.language, part.messages || {}); WaffleI18n.setLocale(part.language); }
    } else if (part.path) {
      const path = [...part.path], last = path.pop(), owner = path.reduce((at, k) => at[k], held);
      if (part.items) for (const item of part.items) owner[last].push(item); else owner[last] = part.value;
    } else {
      const M = globalThis.WaffleMCADStep;   // the page has it, or it had no enclosure to send
      if (!M) throw Error("The release's worker has no enclosure module.");
      M.attach(held.project.documents.find(d => d.id === part.doc), part.enclosure);
    }
  }
  function project() {
    if (!held?.project) throw Error("The release's worker has no design.");
    if (!held.whole) { held.whole = true; WaffleSignals.attach(held.project); }
    return held.project;
  }

  // The checks, and each board's full rule check for the reports of the same release (release.js readingOf).
  const check = ({ref, options}) => {
    const {drc, ...result} = WaffleRelease.examine(project(), ref, options);
    return {...result, drc: [...drc], modules: WaffleRules.readModules.filter(name => globalThis[name])};
  };
  const works = {"release.check": check};
  const compute = (work, input, tell) => works[work](input, tell);
  for (const id of Object.keys(works)) J.work({id, owner: "release", compute: works[id]});
  const worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => (globalThis.WaffleEngine?.workerSource?.() || "") + "\n" + globalThis.WaffleImportWorkerSource});
  J.kind({id: "release.check", owner: "release", worker, run: function* (input) { return yield {work: "release.check", input}; }});
  return Object.freeze({design, take, project, compute});
})();
