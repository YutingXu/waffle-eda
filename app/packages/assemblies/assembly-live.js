"use strict";
// WaffleAssemblyLive: page runner for product assembly findings (WaffleChecks engine "assembly").
// Loaded ONLY when a project has an assembly.* row (never interface.* alone).
// Hard Condition 4: opening a product reads NO child until the Assembly tab, Check Design, release gate,
// or MCP asks. Before the first read, status() reports "Assembly not checked" (never "0 problems").
// After activation, edits follow through WaffleChecks.scheduler (narrow follow() boundary for WaffleFollow),
// publishing "assembly" (contacts/cables/supplies) and "assembly-space" (clearance/poses/lengths) layers.
globalThis.WaffleAssemblyLive = (() => {
  const G = globalThis, K = G.WaffleChecks, F = G.WaffleFindings, AF = G.WaffleAssemblyFindings;
  const Jobs = G.WaffleAssemblyJobs, PS = G.WaffleProjectSession;
  const EMPTY = Object.freeze([]);
  const SPACE_VIEWS = new Set(["assembly.boards-close", "assembly.boards-collide", "assembly.contact-apart", "assembly.cable-route", "assembly.pose-unresolved"]);
  const SPACE_SET = new Set(AF.SPACE_CHECKS);

  const t = G.WaffleI18n.define({
    "assembly.status.not_checked": "Assembly not checked",
    "assembly.status.checking": "Checking…",
    "assembly.status.checking_clearance": "Checking clearance…",
    "assembly.status.failed": "Assembly could not be checked: {reason}",
    "assembly.status.unassessed": "Assembly not fully checked",
    "assembly.note.no_poses": "Placement and clearance not checked (boards have no positions).",
    "assembly.gone": "This board is no longer in the product."
  });

  const blank = () => ({
    project: null,
    activated: false,
    reader: null,
    ownsReader: false,
    loadedStamp: null,
    contactsStamp: null,
    spaceStamp: null,
    contactsChecked: false,
    spaceChecked: false,
    reading: false,
    checkingContacts: false,
    checkingSpace: false,
    contactsRaw: EMPTY,
    spaceRaw: EMPTY,
    report: null,
    fit: null,
    diagnostics: EMPTY,
    notes: EMPTY,
    notChecked: EMPTY,
    failed: null,
    stampCache: null
  });
  let state = blank(), host = null;

  const activeVariantId = project => G.Waffle.variants.current(project)?.id ?? null;
  const hasRows = project => AF.hasAssemblyRows(project);
  const projectOf = () => host?.project?.() || null;

  function assemblyStamp(project) {
    if (!hasRows(project)) return null;
    const variant = activeVariantId(project);
    const U = G.WaffleUndoStore;
    const outer = U?.outer && U.root?.() === project && !U.unrecorded?.() ? U.outer() : null;
    const c = state.stampCache;
    if (outer != null && c && c.project === project && c.outer === outer && c.variant === variant) return c.stamp;
    const {waivers: _waivers, ...given} = Jobs.given(project);
    const stamp = F.hash(JSON.stringify([variant, given]));
    state.stampCache = {project, outer, variant, stamp};
    return stamp;
  }

  function sourcesKey(project) {
    const out = [];
    for (const k of Object.keys(project || {}).sort()) {
      if (!k.startsWith("assembly.")) continue;
      const r = project[k];
      if (r?.type === "source") out.push([k, r.project?.id, r.project?.path, r.revision]);
    }
    return F.hash(JSON.stringify(out));
  }

  const hasAnyPose = (project, report) => AF.hasAnyPose(project, report);

  function releaseReader() {
    if (state.reader && state.ownsReader) {
      try { state.reader.close?.(); }
      catch { /* silent: best-effort-cleanup */ }
    }
    state.reader = null;
    state.ownsReader = false;
  }

  function reset(nextProject = null) {
    releaseReader();
    state = blank();
    state.project = nextProject;
    K.clear("project", "assembly");
    K.clear("project", "assembly-space");
  }

  function detachReader(reader) {
    if (reader && state.reader === reader) {
      state.reader = null;
      state.ownsReader = false;
      state.loadedStamp = null;
    }
  }

  function ensureReader(project, externalReader) {
    if (state.project !== project) reset(project);
    if (state.reader?.closed) releaseReader();
    if (externalReader && !externalReader.closed && externalReader !== state.reader) {
      releaseReader();
      state.reader = externalReader;
      state.ownsReader = false;
      state.loadedStamp = null;
    }
    if (!state.reader) {
      state.reader = G.WaffleAssemblySource.open(host);
      state.ownsReader = true;
      state.loadedStamp = null;
    }
    return state.reader;
  }

  // When edited while space findings are held, findings referencing a removed board go at once.
  function pruneRemovedSpace(project) {
    if (!state.spaceRaw.length || !project) return;
    const kept = state.spaceRaw.filter(raw => {
      const v = AF.finding(raw);
      if (!v) return false;
      if (v.places?.length) return v.places.every(pl => G.WaffleWaivers.placed(project, pl));
      if (raw.ends?.length) return raw.ends.every(e => !e?.instance || Object.hasOwn(project, "assembly." + String(e.instance).split("/")[0]));
      return true;
    });
    if (kept.length !== state.spaceRaw.length) {
      state.spaceRaw = kept;
      K.publish("project", "assembly-space", kept, AF.finding, {variant: activeVariantId(project), stale: true});
    }
  }

  function publishContacts(project, report, stamp) {
    state.project = project;
    state.report = report;
    state.contactsRaw = Array.isArray(report?.findings) ? report.findings : EMPTY;
    state.contactsChecked = true;
    state.contactsStamp = stamp ?? assemblyStamp(project);
    state.failed = null;
    K.publish("project", "assembly", state.contactsRaw, AF.finding, {variant: activeVariantId(project), readAt: Date.now()});
  }

  function publishSpace(project, fit, stamp) {
    state.project = project;
    state.fit = fit;
    state.spaceRaw = Array.isArray(fit?.findings) ? fit.findings : EMPTY;
    state.diagnostics = Array.isArray(fit?.diagnostics) ? fit.diagnostics : EMPTY;
    state.notes = Array.isArray(fit?.notes) ? fit.notes : EMPTY;
    state.notChecked = Array.isArray(fit?.notChecked) ? fit.notChecked : EMPTY;
    state.spaceChecked = true;
    state.spaceStamp = stamp ?? assemblyStamp(project);
    state.failed = null;
    K.publish("project", "assembly-space", state.spaceRaw, AF.finding, {
      variant: activeVariantId(project),
      complete: !!fit?.complete,
      diagnostics: state.diagnostics,
      notes: state.notes,
      notChecked: state.notChecked
    });
  }

  function publishNoPoses(project, stamp) {
    const hasBoards = Object.keys(project || {}).some(k => k.startsWith("assembly.") && project[k]?.type === "instance");
    state.project = project;
    state.fit = null;
    state.spaceRaw = EMPTY;
    state.diagnostics = EMPTY;
    state.notChecked = hasBoards ? ["placement and clearance"] : EMPTY;
    state.notes = hasBoards ? [t("assembly.note.no_poses")] : EMPTY;
    state.spaceChecked = true;
    state.spaceStamp = stamp ?? assemblyStamp(project);
    K.publish("project", "assembly-space", EMPTY, AF.finding, {
      variant: activeVariantId(project),
      complete: !hasBoards,
      diagnostics: EMPTY,
      notes: state.notes,
      notChecked: state.notChecked
    });
  }

  function markFailed(project, message) {
    state.project = project;
    state.failed = String(message || "Unknown error");
    state.reading = false;
    state.checkingContacts = false;
    state.checkingSpace = false;
    K.publish("project", "assembly", state.contactsRaw, AF.finding, {failed: state.failed});
  }

  async function runContactsPass(project, reader, signal) {
    const product = Jobs.given(project), srcStamp = sourcesKey(project), stamp = assemblyStamp(project);
    try {
      if (state.loadedStamp !== srcStamp) {
        state.reading = true;
        K.publish("project", "assembly", state.contactsRaw, AF.finding, {reading: true});
        await reader.load(product, signal ? {signal} : undefined);
        if (signal?.aborted) return null;
        state.loadedStamp = srcStamp;
        state.reading = false;
      }
      state.checkingContacts = true;
      const ans = await reader.ask("assembly.report", {product, variant: activeVariantId(project)}, signal ? {signal} : undefined);
      return {ans, stamp};
    } finally {
      state.reading = false;
      state.checkingContacts = false;
    }
  }

  async function runSpacePass(project, reader, signal) {
    const product = Jobs.given(project), stamp = assemblyStamp(project);
    if (!hasAnyPose(project, state.report)) {
      publishNoPoses(project, stamp);
      return {fit: null, stamp};
    }
    try {
      state.checkingSpace = true;
      K.publish("project", "assembly-space", state.spaceRaw, AF.finding, {checking: true});
      const variant = activeVariantId(project);
      if (typeof reader.models === "function") await reader.models(product, {use: "shape", variant, ...(signal && {signal})});
      if (signal?.aborted) return null;
      const fit = await reader.ask("assembly.clearance", {product, variant}, signal ? {signal} : undefined);
      return {fit, stamp};
    } finally {
      state.checkingSpace = false;
    }
  }

  // Narrow scheduler boundary (WaffleChecks.scheduler today; portable to WaffleFollow.client when it lands).
  function follow(spec) {
    return K.scheduler.client(spec);
  }
  const plan = (id, o) => K.scheduler.plan(id, o);

  function contactsDue(project) {
    if (!state.activated || !hasRows(project)) return false;
    if (state.project !== project) return false;
    const stamp = assemblyStamp(project);
    if (state.contactsChecked && state.contactsStamp === stamp) return false;
    pruneRemovedSpace(project);
    return true;
  }

  function spaceDue(project) {
    if (!state.activated || !hasRows(project)) return false;
    if (state.project !== project || !state.contactsChecked || state.failed) return false;
    const stamp = assemblyStamp(project);
    return state.contactsStamp === stamp && (!state.spaceChecked || state.spaceStamp !== stamp);
  }

  function attach(h) {
    host = h;
    follow({
      id: "assembly",
      key: () => "assembly:contacts",
      phase: () => "idle",
      delay: () => G.WafflePower.efficient() ? 1500 : 120,
      enabled: () => state.activated,
      docs: () => { const p = h.project?.(); return p && hasRows(p) ? [p] : []; },
      due: contactsDue,
      onDocument(replaced) {
        const p = h.project?.();
        if (replaced || (state.project && state.project !== p)) reset(p);
      },
      *start(p) {
        const reader = ensureReader(p), held = PS.capture(h, {object: false}), ac = new AbortController();
        try {
          const res = yield runContactsPass(p, reader, ac.signal).catch(error => ({error})); // silent: cancelled. Handled below via markFailed.
          if (ac.signal.aborted || !res || !held() || h.project?.() !== p) return null;
          if (res.error) {
            if (res.error.name === "AbortError" || res.error.cancelled) return null;
            markFailed(p, res.error.message);
            return null;
          }
          publishContacts(p, res.ans.report, res.stamp);
          plan("assembly-space");
          return res.ans;
        } finally { ac.abort(); }
      }
    });
    follow({
      id: "assembly-space",
      key: () => "assembly:space",
      phase: () => "idle",
      delay: () => G.WafflePower.efficient() ? 2000 : 100,
      enabled: () => state.activated,
      docs: () => { const p = h.project?.(); return p && hasRows(p) ? [p] : []; },
      due: spaceDue,
      *start(p) {
        const reader = ensureReader(p), held = PS.capture(h, {object: false}), ac = new AbortController();
        try {
          const res = yield runSpacePass(p, reader, ac.signal).catch(error => ({error})); // silent: cancelled. Handled below via markFailed.
          if (ac.signal.aborted || !res || !held() || h.project?.() !== p) return null;
          if (res.error) {
            if (res.error.name === "AbortError" || res.error.cancelled) return null;
            markFailed(p, res.error.message);
            return null;
          }
          if (res.fit) publishSpace(p, res.fit, res.stamp);
          return res.fit;
        } finally { ac.abort(); }
      }
    });
  }

  // Check Design / explicit Check entry point: activates live checking and waits for both contacts and space.
  async function check(ctx) {
    const h = ctx?.host ?? host ?? G.WaffleNavHost;
    host = h;
    if (ctx?.isCurrent?.() === false) return null;
    const p = h.project?.();
    if (!p || !hasRows(p)) return null;
    const held = PS.capture(h, {object: false});
    const reader = ensureReader(p);
    state.activated = true;
    try {
      const c = await runContactsPass(p, reader);
      if (!held() || ctx?.isCurrent?.() === false) return null;
      publishContacts(p, c.ans.report, c.stamp);
      const s = await runSpacePass(p, reader);
      if (!held() || ctx?.isCurrent?.() === false) return null;
      if (s.fit) publishSpace(p, s.fit, s.stamp);
      return {report: c.ans.report, fit: s.fit};
    } catch (error) {
      if (held() && error?.name !== "AbortError" && !error?.cancelled) {
        markFailed(p, error.message);
        if (ctx?.info) ctx.info(error.message); else h.info?.(error.message);
      }
      return null;
    }
  }

  // Feed results directly (from the Assembly tab or tests) and activate live follow on subsequent edits.
  function publish(project, {report, fit, diagnostics, notes, notChecked, failed, reader, loaded = false} = {}) {
    if (!project || !hasRows(project)) return;
    if (state.project !== project) reset(project);
    if (reader) ensureReader(project, reader);
    if (loaded || report || fit) state.loadedStamp = sourcesKey(project);
    state.project = project;
    state.activated = true;
    const stamp = assemblyStamp(project);
    if (failed) { markFailed(project, failed); return; }
    if (report) publishContacts(project, report, stamp);
    if (fit) publishSpace(project, fit, stamp);
    else if (diagnostics || notes || notChecked) {
      publishSpace(project, {findings: EMPTY, complete: !diagnostics?.length && !notChecked?.length, diagnostics: diagnostics || EMPTY, notes: notes || EMPTY, notChecked: notChecked || EMPTY}, stamp);
    }
  }

  // ------------------------------------------------------------------ navigation: open()
  function resolveTarget(project, raw, finding) {
    const checkId = finding?.check || (raw?.kind ? "assembly." + raw.kind : raw?.check || "");
    const view = SPACE_VIEWS.has(checkId) ? "3d" : "connections";
    const meta = raw?.meta || {}, ends = raw?.ends || [];
    const places = finding?.places || raw?.places || [];
    const contact = ends[0]?.instance && ends[0]?.contact ? {instance: ends[0].instance, contact: ends[0].contact} : undefined;
    const rowOf = id => id && project ? project["assembly." + id] || null : null;

    if (meta.mate && rowOf(meta.mate)?.type === "mate") return {view, chosen: {kind: "mate", id: meta.mate, ...(contact ? {contact} : {})}, missing: false};
    if (meta.run && rowOf(meta.run)?.type === "run") return {view, chosen: {kind: "run", id: meta.run, ...(contact ? {contact} : {})}, missing: false};
    if (meta.cable && rowOf(meta.cable)?.type === "cable") return {view, chosen: {kind: "cable", id: meta.cable}, missing: false};
    if (meta.source && rowOf(meta.source)?.type === "source") return {view, chosen: {kind: "source", id: meta.source}, missing: false};

    for (const pl of places) {
      if (pl.path) {
        const top = pl.path.split("/")[0], row = rowOf(top);
        if (row) return {view, chosen: {kind: row.type === "instance" ? "instance" : row.type, id: pl.path, ...(contact ? {contact} : {})}, missing: false};
      } else if (pl.id) {
        const row = rowOf(pl.id);
        if (row) return {view, chosen: {kind: row.type, id: pl.id, ...(contact ? {contact} : {})}, missing: false};
        if (Array.isArray(project?.variants) && project.variants.some(v => v?.id === pl.id))
          return {view: "variants", chosen: null, missing: false};
      }
    }
    for (const end of ends) {
      const top = end?.instance ? String(end.instance).split("/")[0] : "";
      const row = rowOf(top);
      if (row) return {view, chosen: {kind: "instance", id: end.instance, ...(contact ? {contact} : {})}, missing: false};
    }
    const hadAny = !!(meta.mate || meta.run || meta.cable || meta.source || places.length || ends.length);
    return {view, chosen: null, missing: hadAny};
  }

  async function open(raw, finding = raw, h = host ?? G.WaffleNavHost) {
    const p = h.project?.();
    const target = resolveTarget(p, raw, finding);
    const held = PS.capture(h, {object: false});
    let UI;
    try { UI = await G.WaffleLazy.need("WaffleAssemblyUI"); }
    catch (error) { if (held()) h.info?.(error.message); return null; }
    if (!held()) return null;
    let tab;
    try { tab = await UI.open(h); }
    catch (error) { if (held()) h.info?.(error.message); return null; }
    if (!held() || !tab) return null;
    if (target.view) tab.set({view: target.view});
    if (target.chosen) tab.choose(target.chosen);
    if (target.missing) h.info?.(t("assembly.gone"));
    return tab;
  }

  // ------------------------------------------------------------------ status, unchecked, covers, note
  function statusInfo() {
    const p = projectOf();
    if (!hasRows(p)) return null;
    if (state.project !== p) return {kind: "unchecked", text: t("assembly.status.not_checked")};
    if (state.failed) return {kind: "failed", text: t("assembly.status.failed", {reason: state.failed})};
    if (state.reading || state.checkingContacts) return {kind: "checking", text: t("assembly.status.checking")};
    if (!state.contactsChecked) return {kind: "unchecked", text: t("assembly.status.not_checked")};
    if (state.checkingSpace) return {kind: "checking", text: state.spaceChecked ? t("assembly.status.checking") : t("assembly.status.checking_clearance")};
    if (state.activated && spaceDue(p)) return {kind: "checking", text: state.spaceChecked ? t("assembly.status.checking") : t("assembly.status.checking_clearance")};
    return null;
  }
  const status = () => statusInfo()?.text || null;

  function unchecked() {
    const p = projectOf();
    if (!hasRows(p) || state.project !== p || state.failed || !state.diagnostics.length) return null;
    return {text: state.diagnostics[0].text || t("assembly.status.unassessed"), busy: false};
  }

  function note() {
    const p = projectOf();
    if (!hasRows(p) || state.project !== p || state.failed || state.diagnostics.length) return null;
    return state.notes[0] || null;
  }

  function covers(_doc, checkSpec) {
    const p = projectOf();
    if (!hasRows(p) || state.project !== p || state.failed) return false;
    if (checkSpec && SPACE_SET.has(checkSpec.id)) return state.spaceChecked && !state.diagnostics.length && !state.notChecked.length;
    return state.contactsChecked;
  }

  K.engine({
    id: "assembly",
    domain: "assembly",
    attach,
    check,
    covers,
    open,
    status,
    statusInfo,
    unchecked,
    note,
    state: () => ({
      activated: state.activated,
      contactsChecked: state.contactsChecked,
      spaceChecked: state.spaceChecked,
      report: state.report,
      fit: state.fit,
      diagnostics: state.diagnostics,
      notes: state.notes,
      notChecked: state.notChecked,
      failed: state.failed
    })
  });

  return Object.freeze({check, publish, open, status, statusInfo, unchecked, note, reset, detachReader, resolveTarget});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyLive;
