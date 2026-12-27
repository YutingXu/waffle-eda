"use strict";
// A copy of the open design for a worker that is asked more than one thing about it (WaffleJobHost.open): a release
// (release-jobs.js) and the engine calls of extensions (engine-calls.js). design-session.js keeps it up to date.
//   design(project, options)   the copy, in parts small enough to send between two frames (open's init)
//   again(doc, index)          one document of it again, which changed while the copy was sent
//   take(part), project()      in the worker: puts the parts together again, and the whole design
// The worker holds nothing that the page could not send again, so a lost worker costs time and nothing else.
globalThis.WaffleDesignCopy = (() => {
  const LONG = 4, NEAR = 4; // ms a part may take; levels sent one member at a time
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
  /** The open design for a worker. files: the scripts this page has loaded: the worker loads those and no
   *  others, so its checks use the same rule modules. settings: what the browser keeps for its user
   *  (import-worker-client.js userSettings), which import-worker.js applies. */
  function* design(project, {files, settings}) {
    const I = globalThis.WaffleI18n, language = I?.locale?.() || "en";
    yield {files, settings, language, messages: I?.catalogue?.(language) || null};
    yield* cut(WaffleRevisionRecord.withoutSnapshotData(project), ["project"]);
    for (const doc of project.documents) yield* enclosure(doc);
  }
  function* enclosure(doc) {
    const enclosure = globalThis.WaffleMCADStep?.sendable(doc);
    if (enclosure) yield {doc: doc.id, enclosure};
  }
  function* again(doc, index) { yield* cut(doc, ["project", "documents", index]); yield* enclosure(doc); }

  // ---------------------------------------------------------------- in the worker
  let held = null;
  // Puts one part of cut() where it belongs in the copy.
  function place(copy, part) {
    const path = [...part.path], last = path.pop(), owner = path.reduce((at, k) => at[k], copy);
    if (part.items) for (const item of part.items) owner[last].push(item); else owner[last] = part.value;
  }
  function take(part) {
    if (part.files) {
      held = {project: null, whole: false};
      if (part.language !== "en") { WaffleI18n.add(part.language, part.messages || {}); WaffleI18n.setLocale(part.language); }
    } else if (part.path) place(held, part);
    else {
      const M = globalThis.WaffleMCADStep;   // the page has it, or it had no enclosure to send
      if (!M) throw Error("This worker has no enclosure module.");
      M.attach(held.project.documents.find(d => d.id === part.doc), part.enclosure);
    }
  }
  function project() {
    if (!held?.project) throw Error("This worker has no design.");
    if (!held.whole) { held.whole = true; WaffleSignals.attach(held.project); }
    return held.project;
  }
  return Object.freeze({design, again, cut, place, take, project, worker: Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => (globalThis.WaffleEngine?.workerSource?.() || "") + "\n" + globalThis.WaffleImportWorkerSource})});
})();
