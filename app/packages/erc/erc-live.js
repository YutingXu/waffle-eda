"use strict";
// WaffleERCLive: the electrical rules check in the editor: live checking, its part of Check Design and its
// preferences, as the page side of the ERC engine (WaffleChecks.engine). Loaded with checks.js; never headless.
//   compiled(project, result)   Compile reports through here    live() → the last live result and what Compile confirmed
//
// Live ERC (§2.3 step 5): the schematic checks re-run after the edit frame through
// the design worker (hosts without one slice WaffleERC.steps). Each sheet's connectivity graph is
// cached by its journal version. Until Compile reports a finding it shows at the hint tier (quiet violet,
// no red while wiring); a finding the last Compile reported keeps its configured severity. Preferences › Design checks › Live
// schematic severities ("checks.liveSeverity": hint | real) shows real severities at once.
globalThis.WaffleERCLive = (() => {
  const G = globalThis, K = G.WaffleChecks, F = G.WaffleFindings, {scheduler} = K, {fromERC, keyOf, named} = G.WaffleERCFindings, {holdRevision} = G.WaffleProjectSession, now = () => G.performance?.now?.() ?? Date.now();
  const t = G.WaffleI18n.define({
    "checks.erc.out_of_date": "Schematic checks out of date",
    "checks.pref.live": "Live checking",
    "checks.pref.live_severity": "Live schematic severities",
    "checks.pref.live_hint": "Hints until compile",
    "checks.pref.live_real": "Real severities while editing",
    "checks.pref.live_help": "Show hints until compile confirms a finding.",
    "checks.pref.live_erc": "Check the schematic while editing"
  });
  const blank = () => ({project: null, versions: null, result: null, compiled: new Set(), compiledAt: null, compiledResult: null, cache: null, ms: 0, failed: false}), live = blank();
  const realSeverity = () => G.WafflePref.get("checks.liveSeverity", "hint") === "real";
  const liveOn = () => G.WafflePref.get("checks.liveErc", true) !== false;
  const hasEditor = (h = scheduler.host()) => G.WaffleNavHost === h && !!h && typeof document !== "undefined";
  // What live ERC reads: every sheet (items and other fields), the boards' parts (Components missing
  // from schematic or board), the library and the project settings (project.erc).
  function versionsOf(p) {
    const store = U(), out = [], editor = hasEditor();
    const docs = p?.documents || [];
    const versions = store?.projectDocumentVersions?.(p, editor);
    if (!versions && (editor || store?.projectDocumentVersions)) return null;
    let boardScopes;
    for (const [index, d] of docs.entries()) {
      if (d.kind !== "schematic" && d.kind !== "pcb") continue;
      const v = versions?.[index] ?? store?.documentVersions?.(d, p);
      if (!v) return null;
      // Scoped ERC rules can read class membership on the board. Ordinary checks read its components.
      if (d.kind === "pcb") boardScopes ??= editor ? G.WaffleDesignQueryRecord?.ercUsesBoardScopes(p) ?? !!p.rules :
        !!G.WaffleERC?.usesBoardScopes?.(p);
      const stamp = d.kind === "pcb" && !boardScopes
        ? "p" + (editor ? v.assembly : partsVersion(d))
        : v.items + "/" + v.outer;
      out.push(d.id + ":" + stamp);
    }
    const v0 = versions?.[0] ?? (docs[0] && store?.documentVersions?.(docs[0], p));
    const gen = G.WaffleCalculations?.generationOf(p, scheduler.host()?.revision?.()) || 0;
    return v0 ? out.join(",") + "|" + v0.floor + "|" + v0.library + "|" + v0.project + "|" + gen : null;
  }
  const U = () => G.WaffleUndoStore;
  // A board's components as ERC reads them, kept per board and re-read only when the journal shows a
  // component changed (or the journal has a gap).
  const partsState = new WeakMap();
  function partsVersion(d) {
    const store = U();
    let st = partsState.get(d);
    if (st && st.seq != null) {
      const ch = store?.recordedChanges?.(d, st.seq, 4096);
      if (ch?.ids && ch.seq != null) {
        let touched = false;
        for (const id of ch.ids) { if (st.ids.has(id) || ch.items.get(id)?.kind === "part") { touched = true; break; } }
        st.seq = ch.seq;
        if (!touched) return st.sig;
      }
    }
    const parts = d.items.filter(i => i.kind === "part");
    const sig = F.hash(parts.map(i => i.id + "|" + i.ref + "|" + (i.link || "") + "|" + i.def).join(","));
    partsState.set(d, {seq: store?.recordedChanges?.(d, null)?.seq ?? null, ids: new Set(parts.map(i => i.id)), sig});
    return sig;
  }
  // Each message is made a finding once: a new adapter, which makes them all again, comes only with another compiled set
  // or preference, since they decide the severities.
  let adapting = null;
  function adapter() {
    const {compiled} = live, real = realSeverity();
    if (adapting?.compiled !== compiled || adapting.real !== real) {
      const made = new WeakMap();
      adapting = {compiled, real, adapt(m) { let v = made.get(m); if (v === undefined) made.set(m, v = fromERC(m, {live: true, compiled, real})); return v; }};
    }
    return adapting.adapt;
  }
  function publish(p, result, o = {}) {
    if (o.compiled) {
      live.compiled = new Set(result.messages.map(keyOf).filter(Boolean));
      live.compiledResult = result;
      live.compiledAt = Date.now();
    }
    live.result = result; live.failed = false;
    if (result.titles) named(result.titles);
    K.publish("project", "erc", result.messages, adapter(), {summary: result.summary, counts: result.counts, compiled: live.compiledAt, ms: live.ms}, o.change);
  }
  // The checks cannot run (their worker failed, and is not started until someone tries again): what they found stays, marked.
  function outOfDate() {
    live.failed = true;
    K.publish("project", "erc", live.result?.messages || [], adapter(), {pending: true, compiled: live.compiledAt, ms: live.ms});
  }
  function attach(h) {
    let loading = null, planned = null;
    const editor = () => hasEditor(h);
    const foreground = () => editor() ? G.WaffleHierarchy.foregroundSchematic(h) : G.WaffleHierarchy.canRefreshAfterFrame(h);
    const ready = p => {
      const L=G.WaffleLazy;
      const needed = editor() ? (!G.WaffleLiveSchematic ? "WaffleLiveSchematic" : null) :
        !G.WaffleProjectRules && L?.modules?.().includes("WaffleRules") ? "WaffleRules" :
        !G.WaffleERC?.steps ? "WaffleERC" :
        !G.WaffleDesignQuery && L?.needsRuleQuery?.(p.rules,"schematic") ? "WaffleDesignQuery" : null;
      if (!needed) return true;
      if (L?.need && L.modules?.().includes(needed) && !loading)
        loading=L.need(needed).then(()=>{loading=null;scheduler.plan("erc",{now:true});},e=>{loading=null;h.info?.(e.message);});
      return false;
    };
    scheduler.client({id: "erc", key: () => "erc:live", efficiency: true,
      phase: () => foreground() ? "rules" : "idle",
      dispatch: phase => editor() && phase === "rules" && !U()?.unrecorded?.(),
      delay: () => G.WafflePower.efficient() ? 1500 : 0,
      enabled: () => liveOn(),
      reads: versionsOf,
      docs: () => { const p = h.project?.(); return p?.documents?.some(d => d.kind === "schematic") ? [p] : []; },
      keepOnNavigation() {
        const p = h.project?.();
        return planned?.project === p && planned.versions != null && planned.versions === versionsOf(p) &&
          (scheduler.pending("erc", p) || live.project === p && live.versions === planned.versions);
      },
      // Leaving a project releases what the live check kept for it. A blank project plans no pass of
      // its own, so nothing else would replace the plan and the pass state of the project just closed.
      // (A Compile may have published for the new project already: the store was cleared since, so that goes too.)
      onDocument(replaced) {
        const p = h.project?.();
        if (planned && planned.project !== p) planned = null;
        if (replaced || live.project && live.project !== p) Object.assign(live, blank());
      },
      due(p) {
        // An unused blank project has no findings to publish. Once a pass has run,
        // keep checking through the last deletion so old diagnostics are cleared.
        if (live.project !== p && !G.WaffleERC?.steps && !p.erc && !p.rules && !p.ruleSets &&
            !p.documents.some(d => (d.kind === "schematic" || d.kind === "pcb") && d.items?.length)) return false;
        if (!ready(p)) return false;
        const v = versionsOf(p);
        planned = {project:p, versions:v};
        return live.project !== p || v == null || v !== live.versions;
      },
      *start(p, slice) {
        if (slice.phase === "rules" && !foreground()) yield scheduler.WAIT;
        while (h.drag?.()?.before) yield scheduler.WAIT;
        const t0 = now(), store = U(), worker = editor();
        if (!worker && store?.unrecorded?.()) store.sync?.(p);
        const versions = versionsOf(p); // what this pass reads
        const journal = store?.outer?.(), revision = h.revision?.(), sameRevision = holdRevision(h, versions != null);
        const retry = () => { queueMicrotask(() => {if (h.project?.() === p) scheduler.plan("erc");}); };
        if (worker ? !G.WaffleLiveSchematic : !G.WaffleERC) return retry(); // due() loads it
        planned = {project:p, versions};
        if (live.project !== p) { live.project = p; live.compiled = new Set(); live.compiledAt = null; live.cache = new WeakMap(); }
        const calculationSnapshot = G.WaffleCalculations?.knownSnapshot(p, revision);
        let result, change;
        if (worker) {
          const controller = new AbortController(), service = G.WaffleLiveSchematic;
          try { ({change, ...result} = yield service.check(h, {calculationSnapshot, signal:controller.signal, from:live.result})); }
          catch (error) {
            if (error?.code === "service-failed") { outOfDate(); return; }
            if (error?.name !== "AbortError") throw error;
            return retry();
          } finally { controller.abort(); }
          result.requestHierarchy = signal => service.request(h, {signal}).then(r => r.hierarchy);
        } else {
          const v0 = p.documents[0] && store?.documentVersions?.(p.documents[0], p);
          const it = G.WaffleERC.steps(p, {cache: live.cache, redate: false, stamp: v0 ? v0.floor + "/" + v0.library + "/" + v0.project : null,
            calculationSnapshot, publishHierarchy:false});
          for (;;) {
            while (h.drag?.()?.before) yield scheduler.WAIT;
            if (h.project?.() !== p) return;
            if (journal !== store?.outer?.() || !sameRevision()) return retry();
            const step = it.next();
            if (step.done) {result = step.value; break;}
            yield;
          }
        }
        while (h.drag?.()?.before) yield scheduler.WAIT;
        if (h.project?.() !== p) return;
        const current = versionsOf(p);
        // The edit journal can settle while the worker runs. A certified input
        // must still match, and a newer calculation snapshot needs a new pass.
        if (!sameRevision() || versions != null && versions !== current ||
            (calculationSnapshot?.generation ?? 0) !== (G.WaffleCalculations?.generationOf(p, h.revision?.()) || 0)) return retry(); // (at the revision versionsOf asks for)
        if (!worker && result.hierarchy) G.WaffleHierarchy.publish(p, result.hierarchy);
        planned = {project:p, versions:current};
        live.ms = Math.round((now() - t0) * 1000) / 1000;
        live.versions = current;
        publish(p, result, {change});
        return result;
      }});
    h.on?.("folder-owner", () => scheduler.plan("erc"));
    scheduler.plan("erc");
  }

  // Compile (C C) reports through here too: the same checks, at their configured severity.
  function compiled(p, result) { if (!p || !result) return; live.project = p; live.versions = versionsOf(p); live.cache ||= new WeakMap(); publish(p, result, {compiled: true}); }

  // ---------------------------------------------------------------- preferences (the Design checks page)
  function preferences(c, api, P) {
    const g = api.group(c, t("checks.pref.live"));
    const row = api.el("div", "prf-row prf-check"); row.dataset.search = t("checks.pref.live_erc").toLowerCase();
    const box = api.el("input", "ui-switch"); box.type = "checkbox"; box.setAttribute("role", "switch"); box.id = "prf-checks-live-erc"; box.checked = liveOn();
    box.onchange = () => P.set("checks.liveErc", box.checked);
    const l = api.el("label", "ui-switch-row"); l.htmlFor = box.id; l.append(box, api.el("span", null, t("checks.pref.live_erc"))); row.append(l);
    const r = api.el("div", "prf-row"); r.dataset.search = t("checks.pref.live_severity").toLowerCase();
    const label = api.el("label", "prf-label", t("checks.pref.live_severity")), s = api.el("select", "ui-field"); s.id = "prf-checks-live-severity"; label.htmlFor = s.id;
    for (const [v, text] of [["hint", t("checks.pref.live_hint")], ["real", t("checks.pref.live_real")]]) { const o = api.el("option", null, text); o.value = v; s.append(o); }
    s.value = realSeverity() ? "real" : "hint"; s.onchange = () => P.set("checks.liveSeverity", s.value);
    const ctl = api.el("span", "prf-control"), help = api.el("small", "prf-help", t("checks.pref.live_help"));
    help.id = s.id + "-help"; s.setAttribute("aria-describedby", help.id); ctl.append(s); r.append(label, ctl, help);
    g.append(row, r);
  }
  function preference(key) {
    if (key === "checks.liveSeverity" && live.result && live.project) publish(live.project, live.result);
    if (key === "checks.liveErc") {
      // Live checking off: the last Compile's findings stay (at their severity); live ones go.
      if (liveOn()) scheduler.plan("erc", {now: true});
      else {
        scheduler.cancel("erc");
        if (live.compiledResult && live.project) publish(live.project, live.compiledResult);
        else K.clear("project", "erc");
      }
    }
  }

  // Its part of Check Design: Compile, at the configured severity.
  async function check(ctx) {
    await G.WaffleLazy.need(["WaffleERCUI", "WaffleMessages"]);
    if (!ctx.isCurrent()) return;
    try { await G.WaffleERCUI.compile(ctx); } catch (e) { if (ctx.isCurrent()) ctx.info?.(e.message); }
  }

  K.engine({id: "erc", domain: "schematic", attach, check, state: () => live.result, status: () => live.failed ? t("checks.erc.out_of_date") : null, preferences, preference});
  return Object.freeze({compiled, live: () => ({...live, compiled: live.compiled.size})});
})();
