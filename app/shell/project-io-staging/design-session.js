"use strict";
// One worker with a copy of the open design (design-copy.js), for the runs that ask it something, one at a time.
//   open(refusal, {worker, follow}) -> {ready(signal, {again, shapes}), run(kind, input), close()}
//   edits()  what somebody edited of the open design. ROUNDS: how often work starts again before it is refused after all
//   ready    a worker whose copy is the design as it is now: the one there is, or a new one, and then true. The old one is
//            ended first, so there are never two copies. again(more) true asks for a new one too; more: the page has
//            loaded scripts since. shapes: the run reads the shape of parts, so their STEP files go with the copy
//   refusal  what a run says when the design changes while it is sent. Nobody edited it when a copper refill lands, but a
//            release must hold what its checks read, so any change refuses it. follow: what changed without an edit is
//            sent again
globalThis.WaffleDesignSession = (() => {
  const ROUNDS = 5;
  // What somebody edited: another text after each edit, and the same after a copper refill.
  function edits() {
    const H = WaffleNavHost;
    return JSON.stringify([H.projectEpoch?.(), H.authoredRevision?.() ?? H.revision?.(), H.project().activeVariant]);
  }
  // The open design as the copy holds it. rest: what else changes without an edit
  // (WaffleRules.unrecorded: a loaded enclosure or 3D model, adopted copper, the day, the language), and the settings.
  function state() {
    const H = WaffleNavHost, project = H.project(), revision = H.revision?.();
    return {edits: edits(), revision,
      rest: JSON.stringify([WaffleTranslatorClient.userSettings(), project.documents.filter(d => d.kind === "pcb").map(WaffleRules.unrecorded)])};
  }
  const same = (a, b) => a.edits === b.edits && a.revision === b.revision && a.rest === b.rest;
  // What each document holds, and the project beside them, by the journal, which counts poured copper too.
  function content() {
    const now = String(WaffleNavHost.revision()), rows = WaffleNavHost.project().documents.map(d => WaffleJournal.documentVersions(d)), [v] = rows;
    return {project: v ? [v.project, v.parameters, v.library].join() : now, documents: rows.map(v => v ? [v.items, v.outer, v.pours].join() : now)};
  }
  function open(refusal, {worker, follow = false, holding} = {}) {
    let session = null, told = null, scripts = 0, shaped = false;
    // The page edits on between two parts; half of one design and half of another is no design.
    function* checked(all, stands) {
      for (let took;;) {
        const {done, value} = all.next(took);
        if (done) return;
        if (!stands(state())) throw Error(refusal);
        took = yield value;
      }
    }
    const whole = (files, models) => WaffleDesignCopy.design(WaffleNavHost.project(), {files, models, settings: WaffleTranslatorClient.userSettings()});
    function* parts(files, models) {
      if (!follow) { yield* checked(whole(files, models), now => same(now, told)); return; }
      const asked = told.edits, stands = now => now.edits === asked;
      for (let round = 0, sent = null; round < ROUNDS; round++) {
        const from = state(), held = content();
        if (!stands(from)) throw Error(refusal);
        const all = !sent || from.rest !== told.rest || held.project !== sent.project;
        told = from;
        if (all) yield* checked(whole(files, models), stands);
        else for (const [k, doc] of WaffleNavHost.project().documents.entries())
          if (held.documents[k] !== sent.documents[k]) yield* checked(WaffleDesignCopy.again(doc, k), stands);
        sent = held;
        if (same(state(), told)) return;
      }
      throw Error(refusal);
    }
    return Object.freeze({
      async ready(signal, {again, shapes = false} = {}) {
        await WaffleLazy.need("WaffleImportWorkerSource");
        signal.throwIfAborted();   // no worker for a run that is over
        const project = WaffleNavHost.project(), folder = shapes ? WaffleNavHost.folderProject() : null;
        if (session && same(told, state()) && (shaped || !folder) && !again?.(scripts !== WaffleLazy.loadedFiles().length)) return false;
        const models = folder ? await WafflePartModels.read(project, null, folder, {signal}) : [];
        signal.throwIfAborted();
        if (WaffleNavHost.project() !== project) throw Error(refusal);
        const files = WaffleLazy.loadedFiles();
        session?.close();
        session = WaffleJobHost.open({init: () => parts(files, models), worker, holding}); told = state(); shaped = !!folder; scripts = files.length;
        return true;
      },
      run(kind, input) { if (!session) throw Error("The design's worker is closed."); return session.run(kind, input); },
      close() { session?.close(); session = null; }
    });
  }
  return Object.freeze({open, edits, ROUNDS});
})();
