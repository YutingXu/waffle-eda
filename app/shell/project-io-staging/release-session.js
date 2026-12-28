"use strict";
// The releases of one dialog, made in the background (release-jobs.js): the page draws what only it can, gives the
// exporters the retained source records, and judges the checks (release.js); one worker does the rest.
//   open() -> {check(project, ref, opts), release(project, ref, opts), preview(project, ref, opts), words(p), close()}
// Each gives a handle {done, cancel(), subscribe(fn)} (WaffleJobHost.task), as K.jobProgress shows it with words().
// One runs at a time: the next ends the one before it.
globalThis.WaffleReleaseSession = (() => {
  // The outputs that only the page can draw, made before the job, and the module that draws each: print.js draws with
  // the editor's renderer, which needs a canvas and the page's fonts and images.
  const DRAWN = {pdf: "WafflePrint", drawing: "WaffleDrawing"};
  const drawn = out => out.enabled && Object.hasOwn(DRAWN, out.kind);
  // Loaded before the worker starts, which gets the modules that the page has.
  async function modules(set) {
    for (const out of set.outputs) if (drawn(out)) {
      try { await WaffleLazy.need(DRAWN[out.kind]); } catch { /* silent: probe: the output says what it needs */ }
    }
  }
  const report = (row, error) => { row.error = error.message; };   // the output fails with it, in the release's report
  async function drawings(project, packages, options, {signal, show}) {
    const rows = [];   // show(how many are drawn, what comes next)
    for (const {set} of packages) for (const out of set.outputs) if (drawn(out)) {
      const row = {folder: set.folder, id: out.id};
      show(rows.length, out.label || WaffleOutputJobs.KINDS[out.kind].label);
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
  // How far a job is: the steps are counted, {index, total, label, part}, and a part has steps of its own.
  const share = p => p ? (p.index + share(p.part)) / p.total : 0;
  const task = body => WaffleJobHost.task(x => body({...x, show: p => x.show({...p, done: p.index, within: share(p.part)})}));
  const words = ({label, part}) => label + (part && !part.label ? ": " + part.index + " of " + part.total : "");
  /** A copy of the design without its history, made with turns for the page between the parts. Null if it changed meanwhile. */
  async function copy(project) {
    const revision = WaffleProjectSession.capture(WaffleNavHost, {revision: true}), out = {}, parts = WaffleReleaseJobs.cut(WaffleRevisionRecord.withoutSnapshotData(project), ["project"]);
    for (let took = 0, turn = performance.now();;) {
      if (!revision()) return null;
      const from = performance.now(), {done, value} = parts.next(took);
      if (done) return out.project;
      WaffleReleaseJobs.place(out, structuredClone(value)); took = performance.now() - from;
      if (performance.now() - turn > 12) { await new Promise(r => setTimeout(r)); turn = performance.now(); }
    }
  }
  function open() {
    let session = null, told = null, scripts = 0, clean = true, checked = false, shaped = false, current = null, closed = false;
    // The next one ends the one before it, and closing ends the last: what the page does for it stops at its next step.
    const begin = body => {
      if (closed) throw Error("The release's session is closed.");
      current?.cancel();
      // A 3D model of KiCad's folders that is another file by now is a change (WaffleRules.unrecorded).
      return current = task(async x => { await globalThis.WaffleKiCadModels?.look(WaffleNavHost.project()); return body(x); });
    };
    // All that the worker's copy holds of the open design: its edits, what changes without one (WaffleRules.unrecorded: a
    // loaded enclosure or 3D model, a file of KiCad's model folders, adopted copper, the day, the language) and the user's settings.
    const state = () => {
      const H = WaffleNavHost, project = H.project();
      return JSON.stringify([H.projectEpoch?.(), H.authoredRevision?.(), H.revision?.(), project.activeVariant, WaffleTranslatorClient.userSettings(),
        globalThis.WaffleKiCadModels?.changes?.() || 0, project.documents.filter(d => d.kind === "pcb").map(WaffleRules.unrecorded)]);
    };
    // The page edits on between two parts; half of one design and half of another is no design.
    function* parts(project, files, models) {
      const all = WaffleReleaseJobs.design(project, {files, models, settings: WaffleTranslatorClient.userSettings()});
      for (let took;;) {
        const {done, value} = all.next(took);
        if (done) return;
        if (state() !== told) throw Error("The design changed while preparing the release.");
        took = yield value;
      }
    }
    // The worker's copy is good for one state of the design. A check also needs the page's own modules, no more and no
    // fewer, so it has a worker that made nothing yet: an exporter may load modules that the page does not have.
    // set: the outputs that it will be asked for. Those that show the shape of parts, and checks that measure it, need their STEP files.
    async function worker(project, signal, checks, set) {
      await WaffleLazy.need("WaffleImportWorkerSource");
      // The saved enclosures, which the checks and the DRC reports read (a check of its boards has them by now).
      await WaffleLazy.enclosures(project.documents);
      const M = WafflePartModels, folder = WaffleNavHost.folderProject();
      const shapes = WaffleOutputJobs.translatorNeeds(set).some(id => M.writers.has(id)) || project.documents.some(d => d.kind === "pcb" && M.measured(project, d));
      const models = shapes && !(session && shaped && told === state()) ? await M.read(project, null, folder, {signal}) : [];
      signal.throwIfAborted();   // no worker for a release that is over
      const files = WaffleLazy.loadedFiles(), now = state();
      if (!session || told !== now || shapes && !shaped || checks && !(clean && scripts === files.length)) {
        session?.close();
        session = WaffleJobHost.open({init: () => parts(project, files, models)}); told = now; shaped = shapes; scripts = files.length; checked = false;
      }
      clean = !!checks; checked ||= !!checks;   // checked: it keeps each board's rule check for the reports
      return session;
    }
    const filling = show => e => show({index: 0, total: 1, label: "Filling copper pours", part: {index: e.done, total: e.total || 1}});
    const input = (project, ref, options) => ({ref, options, revision: project.revision});
    // How far a job is, as its worker told it last. (A lost worker starts again; the bar waits for it.)
    function heard(job, show) {
      let most = -1;
      job.subscribe(({detail}) => { if (detail && share(detail) >= most) { most = share(detail); show(detail); } });
      return job;
    }
    const examine = (project, use, show) => async (ref, {signal, progress, examine, pack, landing, provenance, preflight, freeze, ...options}) =>
      use(heard((await worker(project, signal, true, WaffleOutputJobs.resolve(project, ref, options))).run("release.check", input(project, ref, options)), show));

    const check = (project, ref, opts = {}) => begin(async ({signal, show, use}) => {
      show({index: 0, total: 1, label: "Preparing"});   // not counted: the checks give their own count
      await modules(WaffleOutputJobs.resolve(project, ref, opts));
      await WaffleOutputJobs.settle(project, ref, {...opts, signal, dueOnly: true}, filling(show));
      return WaffleRelease.preflightAsync(project, ref, {...opts, signal, examine: examine(project, use, show)});
    });

    /** The release's files and record. opts.outputs false: no files, only the judged checks. opts.archive: the archives
     *  that Save writes too (release-jobs.js). opts.freeze: the frozen copy too (result.frozen, for
     *  WaffleRevisionStore.applyFreeze), of {project, options, files()}: the open design under its draft record, with the
     *  checks as the release judged them, and what the project's own files hold of it (revisions-ui.js snapshotReady). */
    const release = (project, ref, opts = {}) => begin(async ({signal, show, use}) => {
      const all = WaffleOutputJobs.resolve(project, ref, opts), packages = opts.outputs === false ? [] : WaffleRelease.packagesOf(project, all, opts);
      // The steps, all known now: prepare, check, each output and each package, and the frozen copy.
      const drawnFirst = packages.flatMap(({set}) => [...set.outputs.filter(o => o.enabled).map(drawn), false]);
      const total = 2 + drawnFirst.length + (opts.freeze ? 1 : 0), early = drawnFirst.filter(Boolean).length;
      const at = (index, label, part) => show({index, total, label, ...(part && {part})});
      let judged = [], held = null;
      at(0, "Preparing");
      await modules(all);
      signal.throwIfAborted();
      const result = await WaffleRelease.releaseAsync(project, ref, {...opts, signal,
        progress: e => { if (e.phase === "pours" && e.total) at(0, "Filling copper pours", {index: e.done, total: e.total}); },
        examine: examine(project, use, part => at(1, part.label, part)),
        pack: async ({set, packages, options}) => {
          judged = options.preflight.checks;
          held = await worker(project, signal, false, all);   // as the checks read it, whatever loads while the page draws; an edit refuses the release
          if (opts.outputs === false) return null;
          const pages = await drawings(project, packages, options, {signal, show: (index, label) => at(2 + index, label)});
          const given = await sources(project, packages, options, signal);
          signal.throwIfAborted();
          return use(heard(held.run("release.package", {...input(project, set, {...options, archive: opts.archive}), given, drawn: pages}),
            e => { if (!drawnFirst[e.index]) at(2 + early + drawnFirst.slice(0, e.index).filter(x => !x).length, e.label); }));
        }});
      if (!opts.freeze) return result;
      at(total - 1, "Freezing the design");
      const {project: open, options, files} = opts.freeze, more = await files();
      signal.throwIfAborted();
      const chunks = open.revisionStore && Object.keys(open.revisionStore);
      const frozen = await use(held.run("release.freeze", {...input(open, null, {...options, checks: options.checks?.map(c => judged.find(j => j.id === c.id) || c), release: result?.record.id, ...more}), chunks}));
      return {...result, frozen};
    });
    /** One job set's outputs without its checks, to look at. subscribe hears each output begin ({index, total, label,
     *  id}) and end (with its row of the report and its files); done has the report. */
    const preview = (project, ref, opts = {}) => begin(async ({signal, show, use}) => {
      show({index: 0, total: 1, label: "Preparing previews"});
      await modules(WaffleOutputJobs.resolve(project, ref, opts));
      return WaffleRelease.previewAsync(project, ref, {...opts, signal, progress: filling(show),
        make: async ({set, options}) => {
          const first = [{set}], pages = await drawings(project, first, options, {signal, show() {}}), given = await sources(project, first, options, signal);
          const s = await worker(project, signal, !checked && set.outputs.some(o => o.enabled && o.kind === "drc"), set);
          clean = false;
          return use(heard(s.run("release.preview", {...input(project, set, options), given, drawn: pages}), show));
        }});
    });
    return Object.freeze({check, release, preview, words, close() { closed = true; current?.cancel(); session?.close(); session = null; }});
  }
  return Object.freeze({open, copy});
})();
