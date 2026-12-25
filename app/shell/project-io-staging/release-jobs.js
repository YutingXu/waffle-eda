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
  // The design with the revision record that this request says: Board revisions releases the open design under a new one.
  function under(revision) {
    const p = project();
    if (revision) p.revision = revision; else delete p.revision;
    return p;
  }

  // The checks, and each board's full rule check for the reports of the same release (release.js readingOf).
  const check = ({ref, options, revision}, tell) => {
    const {drc, ...result} = WaffleRelease.examine(under(revision), ref, {...options, tell});
    return {...result, drc: [...drc], modules: WaffleRules.readModules.filter(name => globalThis[name])};
  };
  // The release: judged is the raw check that the page found to stand still, else it is made here. given: what each
  // exporter needs of the page (sources). drawn: the outputs that only the page can draw (drawings).
  const same = (a, b) => a.id === b.id && a.documentId === b.documentId && a.panelId === b.panelId;
  function pack({ref, options, given, drawn, revision}, tell) {
    const T = globalThis.WaffleTranslators;   // the worker's own
    if (!T) throw Error("The release's worker has no translators.");
    const write = T.exportSession();
    const translate = (id, model, o) => {
      const own = given.find(g => same(g, {id, documentId: o.documentId, panelId: o.panelId}));
      if (own?.error) throw Error(own.error);
      return write(id, model, {...o, ...own?.options});
    };
    const made = (out, set) => {
      const row = drawn.find(d => d.folder === set.folder && d.id === out.id);
      if (row?.error) throw Error(row.error);
      return row?.result;
    };
    return WaffleRelease.releaseSync(under(revision), ref, {...options, translate, made, tell});
  }
  // The frozen copy (revision-store.js), for the page's edit to add. chunks: the names of those that the project has.
  function freeze({options, chunks, revision}) {
    const S = globalThis.WaffleRevisionStore;
    if (!S) throw Error("The release's worker has no revision store.");
    return S.prepareFreeze({...under(revision), ...(chunks && {revisionStore: Object.fromEntries(chunks.map(h => [h, ""]))})}, options);
  }
  const works = {"release.check": check, "release.package": pack, "release.freeze": freeze};
  const compute = (work, input, tell) => works[work](input, tell);
  for (const id of Object.keys(works)) J.work({id, owner: "release", compute: works[id]});
  const worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => (globalThis.WaffleEngine?.workerSource?.() || "") + "\n" + globalThis.WaffleImportWorkerSource});
  for (const id of Object.keys(works)) J.kind({id, owner: "release", worker, run: function* (input) { return yield {work: id, input}; }});
  return Object.freeze({design, take, project, compute, same});
})();
