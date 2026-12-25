"use strict";
// The releases of one dialog, made in the background (release-jobs.js): the page draws what only it can, gives the
// exporters the retained source records, and judges the checks (release.js); one worker does the rest.
//   open() -> {check(project, ref, opts), release(project, ref, opts), close()}
// check and release give a handle {done, cancel(), subscribe(fn)} (WaffleJobHost.task). One runs at a time.
globalThis.WaffleReleaseSession = (() => {
  // Outputs that only the page can draw, made before the job: the PDFs, for want of a canvas and its fonts in a worker.
  const DRAWN = new Set(["pdf"]);
  const report = (row, error) => { row.error = error.message; };   // the output fails with it, in the release's report
  async function drawings(project, packages, options, {signal, show}) {
    const rows = [];
    for (const {set} of packages) for (const out of set.outputs) if (out.enabled && DRAWN.has(out.kind)) {
      const row = {folder: set.folder, id: out.id};
      show({phase: "draw", label: out.label || WaffleOutputJobs.KINDS[out.kind].label});
      try { row.result = await WaffleOutputJobs.session(project, set, {...options, signal}).generate(out); }
      catch (error) { signal.throwIfAborted(); report(row, error); }
      rows.push(row);
    }
    return rows;
  }
  // What each exporter of these packages needs of the open project, asked for once per document.
  async function sources(project, packages, options, signal) {
    const rows = [];
    for (const {set} of packages) {
      const {board, panel} = WaffleOutputJobs.selection(project, set, options), sheets = Waffle.coverage(project, set.board != null ? board : null);
      for (const out of set.outputs) if (out.enabled) for (const id of WaffleOutputJobs.translatorNeeds({outputs: [out]}, options)) {
        const docs = id !== "kicad" ? [board] : [board, ...out.options?.sheets === false ? [] : project.documents.filter(d => d.kind === "schematic" && sheets.hasDocument(d))];
        for (const doc of docs) {
          const row = {id, documentId: doc?.id, panelId: id === "kicad" ? undefined : panel?.id};
          if (!doc || rows.some(r => WaffleReleaseJobs.same(r, row))) continue;
          rows.push(row);
          const client = await WaffleLazy.need("WaffleTranslatorClient");
          try {
            const {provenance, notebookProjection} = await client.exportOptions(id, project, {documentId: row.documentId, panelId: row.panelId, provenance: options.provenance, odbEnabled: options.odbEnabled, signal});
            row.options = {provenance, ...(notebookProjection && {notebookProjection})};
          } catch (error) { signal.throwIfAborted(); report(row, error); }
        }
      }
    }
    return rows;
  }
  function open() {
    let session = null, told = null, checked = true;
    const state = files => {
      const H = WaffleNavHost;
      return JSON.stringify([H.projectEpoch?.(), H.authoredRevision?.(), H.revision?.(), H.project().activeVariant, WaffleI18n.locale(), files.length]);
    };
    // The page edits on between two parts; half of one design and half of another is no design.
    function* parts(project, files) {
      const all = WaffleReleaseJobs.design(project, {files});
      for (let took;;) {
        const {done, value} = all.next(took);
        if (done) return;
        if (state(files) !== told) throw Error("The design changed while preparing the release.");
        took = yield value;
      }
    }
    // The worker's copy is good for one state of the design and of what else its checks read. It checks before it has
    // made anything: an exporter may load modules that the page does not have.
    async function worker(project, clean) {
      await WaffleLazy.need("WaffleImportWorkerSource");
      const files = WaffleLazy.loadedFiles(), now = state(files);
      if (!session || told !== now || clean && !checked) {
        session?.close();
        session = WaffleJobHost.open({init: () => parts(project, files)}); told = now; checked = true;
      }
      return session;
    }
    const input = (project, ref, options) => ({ref, options, revision: project.revision});
    function examine(project, use) {
      return async (ref, {signal, progress, examine, pack, provenance, preflight, ...options}) =>
        use((await worker(project, true)).run("release.check", input(project, ref, options)));
    }
    return Object.freeze({
      check: (project, ref, opts = {}) => WaffleJobHost.task(({signal, use}) => WaffleRelease.preflightAsync(project, ref, {...opts, signal, examine: examine(project, use)})),
      release: (project, ref, opts = {}) => WaffleJobHost.task(({signal, show, use}) => WaffleRelease.releaseAsync(project, ref, {...opts, signal, progress: show, examine: examine(project, use),
        pack: async ({set, packages, options}) => {
          const drawn = await drawings(project, packages, options, {signal, show}), given = await sources(project, packages, options, signal);
          const s = await worker(project);
          signal.throwIfAborted(); checked = false;
          return use(s.run("release.package", {...input(project, set, options), given, drawn}));
        }})),
      close() { session?.close(); session = null; }
    });
  }
  return Object.freeze({open});
})();
