"use strict";
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
if (!globalThis.WaffleDesignCopy && typeof require === "function") require("../../shell/project-io-staging/design-copy.js");
// A release as background jobs (WaffleJobs). Each work is the function that an agent's release calls directly
// (release.js), run in a worker on a copy of the open design (design-copy.js), so the editor and an agent make the same release.
globalThis.WaffleReleaseJobs = (() => {
  const J = globalThis.WaffleJobs, C = globalThis.WaffleDesignCopy;
  // The design with the revision record that this request says: Board revisions releases the open design under a new one.
  let held = {of: null, record: "", drc: null};
  const recordOf = revision => JSON.stringify(revision) || "none", sameRecord = revision => held.of === C.project() && held.record === recordOf(revision);
  function under(revision) {
    const p = C.project();
    if (!sameRecord(revision)) held = {of: p, record: recordOf(revision), drc: null};
    if (revision) p.revision = revision; else delete p.revision;
    return p;
  }

  // The checks, and each board's full rule check for the reports of the same release (release.js readingOf).
  const check = ({ref, options, revision}, tell) => {
    const {drc, found, ...result} = WaffleRelease.examine(under(revision), ref, {...options, tell});
    held.drc = drc;
    return {...result, drc: [...drc], found: [...found]};
  };
  // What the page gives a run: what each exporter needs of the open project (sources), and the outputs that only the
  // page can draw (drawings).
  const same = (a, b) => a.id === b.id && a.documentId === b.documentId && a.panelId === b.panelId;
  function from({given, drawn}) {
    const T = globalThis.WaffleTranslators;   // the worker's own
    if (!T) throw Error("The release's worker has no translators.");
    const write = T.exportSession();
    return {
      translate(id, model, o) {
        const own = given.find(g => same(g, {id, documentId: o.documentId, panelId: o.panelId}));
        if (own?.error) throw Error(own.error);
        return write(id, model, {...o, ...own?.options});
      },
      made(out, set) {
        const row = drawn.find(d => d.folder === set.folder && d.id === out.id);
        if (row?.error) throw Error(row.error);
        return row?.result;
      }
    };
  }
  // options.judged: the raw checks that the page found to stand still, else they are made here.
  // options.archive: also the archives that Save writes, {name, data}: "packages", one of each package with more than one
  // file, or {folder}, one of all files in that folder.
  function pack({ref, options: {archive, ...options}, revision, ...page}, tell) {
    const result = WaffleRelease.releaseSync(under(revision), ref, {...options, ...from(page), tell}), {files} = result;
    if (!archive || !files.length) return result;
    const all = archive === "packages" ? result.packages.map(({name}) => ({name, files: files.filter(f => f.name.startsWith(name + "/"))})).filter(x => x.files.length > 1) : [{name: "", folder: archive.folder + "/", files}];
    return {...result, archives: all.map(x => ({name: x.name, data: archived(x.files, x.folder || "", new Date(result.record.date))}))};
  }
  // An archive stores its files as they are, so from here on they are views of it: nothing is held or sent twice.
  function archived(files, folder, date) {
    const data = WaffleZip.create(files.map(f => ({name: folder + f.name, data: f.data})), {date});
    WaffleRelease.storedEntries(data)?.forEach((entry, i) => { files[i].data = entry.data; });
    return data;
  }
  // The outputs of one job set without its checks and its record, each told as it is done. The DRC reports read the check
  // of this worker, made before any exporter runs: those may load modules that the page does not have.
  function preview({ref, options, revision, ...page}, tell) {
    const p = under(revision);
    if (!held.drc && ref.outputs.some(o => o.enabled && o.kind === "drc")) {
      held.drc = new Map();
      for (const board of WaffleOutputJobs.selection(p, ref, options).sourceBoards)
        held.drc.set(board.id, WaffleRules.reportInput(board, {project: p, limit: 200, keep: WaffleOutputJobs.drcReportLimit(ref)}).raw);
    }
    return WaffleOutputJobs.run(p, ref, {...options, ...from(page), tell, each: tell, files: false, ruleChecks: (q, board) => q === p ? held.drc?.get(board.id) : undefined});
  }
  // The frozen copy (revision-store.js), for the page's edit to add. chunks: the names of those that the project has.
  function freeze({options, chunks, revision}) {
    const S = globalThis.WaffleRevisionStore;
    if (!S) throw Error("The release's worker has no revision store.");
    return S.prepareFreeze({...under(revision), ...(chunks && {revisionStore: Object.fromEntries(chunks.map(h => [h, ""]))})}, options);
  }
  const works = {"release.check": check, "release.package": pack, "release.preview": preview, "release.freeze": freeze};
  const compute = (work, input, tell) => works[work](input, tell);
  for (const id of Object.keys(works)) J.work({id, owner: "release", compute: works[id]});
  const names = {"release.check": "check", "release.preview": "preview"};
  for (const id of Object.keys(works)) J.kind({id, owner: "release", name: names[id] || "release", record: "manufacturing", worker: C.worker, run: function* (input) { return yield {work: id, input}; }});
  return Object.freeze({sameRecord, compute, same});
})();
