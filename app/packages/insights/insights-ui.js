"use strict";
// Design Insights in the editor (the engine and checks: insights.js, insights-pcb.js, insights-sch.js).
//
// Quiet by design, and clearly not a violation: a violet diamond at the place (hollow for a tip, filled
// for advice; the hint size of problem-marks.js, so it grows with zoom), never red or amber, never counted by DRC, ERC or Release.
//   - Click a marker and it opens a compact card beside it, pinned: what, why, Fix (one undo step)
//     when there is one, Dismiss, Dismiss all of this kind, Learn more. Escape closes it. Click-only
//     is the default in both editors, as DRC markers are (a rest on a marker shows only the small
//     read-only problem card, problem-hover.js). Preferences › Design
//     Insights › Expand: On hover opens the card after a short delay instead; it closes when the
//     pointer leaves both marker and card.
//   - Tools › Next / Previous Insight (Alt+F8 / Shift+Alt+F8) fly to each insight and open its card
//     with the keyboard focus on its first button. View › Design insights shows or hides the markers.
//   - Tools › List design insights lists them in the Messages panel, in their own group; choosing a row
//     goes to it.
//   - Dismissals are design edits (undo restores them) kept with the project (project.insights), so
//     collaborators share them.
// Runs only after an edit, debounced and on idle, in slices of a few milliseconds, and abandons a
// run when a newer edit arrives; nothing runs while the document is unchanged. WaffleFollow (client
// "insights") runs it after the layout rules of the same edit. In Efficiency mode (WafflePower) the
// debounce is longer and the heavy checks (pour necks, return paths, crosstalk) wait until the editor
// has been quiet for a while. Motion follows Preferences › Appearance › Animations (CSS motion tokens;
// data-motion off shows the card at once).
globalThis.WaffleInsightsUI = (() => {
  const G = globalThis, doc = G.document, E = () => G.WaffleInsights, C = () => G.WaffleNavCommon;
  const canvasHover = G.WaffleCanvasHover;
  const WaffleI18n = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s), scope() {}};
  WaffleI18n.scope?.(".insight-card", ["insights"]);
  WaffleI18n.scope?.('.prf-page[data-shown="insights"]', ["insights", "prefs"]);
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = WaffleI18n.define({
    "insights.ui.tip": "Tip",
    "insights.ui.advice": "Advice",
    "insights.ui.fix_done": "{label}. Undo reverts it in one step.",
    "insights.ui.fix_stale": "The design changed. Check the insight again.",
    "insights.ui.dismiss": "Dismiss",
    "insights.ui.dismiss_all": "Dismiss all of this kind",
    "insights.ui.learn": "Learn more",
    "insights.ui.learn_less": "Less",
    "insights.ui.close": "Close",
    "insights.ui.dismissed": "Insight dismissed for this project. Undo brings it back.",
    "insights.ui.muted": "“{title}” hidden for this project. Preferences › Design insights shows them again.",
    "insights.ui.none": "No design insights on this document.",
    "insights.ui.off": "Design insights are off (Preferences › Design insights).",
    "insights.ui.count": "Insight {index} of {count}: {message}",
    "insights.ui.messages_title": "Design Insights · {name}",
    "insights.ui.refresh": "Check again",
    "insights.ui.refresh_title": "Run every insight check on this document again",
    "insights.ui.prefs": "Preferences…",
    "insights.ui.prefs_title": "Design insights preferences",
    "insights.ui.restored_one": "{count} dismissed insight shown again.", "insights.ui.restored": "{count} dismissed insights shown again.",
    "insights.ui.shown": "Design insights markers shown.",
    "insights.ui.hidden": "Design insights markers hidden. Tools › List design insights still lists them.",
    "insights.ui.not_advice": "Advice only: insights never fail DRC, ERC or Release.",
    "insights.pref.title": "Design insights",
    "insights.pref.general": "General",
    "insights.pref.enabled": "Show design insights (advice, never violations)",
    "insights.pref.expand": "Expand a marker",
    "insights.pref.expand_hover": "On hover",
    "insights.pref.expand_click": "On click only",
    "insights.pref.expand_help": "Hover opens the card after a pause.",
    "insights.pref.sensitivity": "Sensitivity",
    "insights.pref.low": "Low (fewer, surer hints)",
    "insights.pref.normal": "Normal",
    "insights.pref.high": "High (more hints)",
    "insights.pref.all_signals": "Check the return path of every signal net, not only high-speed ones",
    "insights.pref.pcb": "Board checks",
    "insights.pref.schematic": "Schematic checks",
    "insights.pref.default": "default {value}",
    "insights.pref.restore": "Show dismissed insights again ({count})",
    "insights.pref.dismissed": "Dismissed insights",
    "insights.pref.show_again": "Show dismissed insights again",
    "insights.pref.restore_help": "Dismissals are saved with the open project, so collaborators share them. Undo reverts this."
  });
  // Board canvas palette (the board is dark in every theme); schematic markers read --insight.
  const BOARD = Object.freeze({mark: "#b7a2ff", halo: "rgba(0,0,0,.72)", ring: "#ffffff", line: "#cbbcff"});
  const PM = () => G.WaffleProblemMarks, HOVER_MS = 350, LEAVE_MS = 280, LOD = 300, PAUSE_MS = 3000;
  let planFor;
  const pref = (k, d) => { try { return G.WafflePref?.get?.(k, d) ?? d; } catch { return d; } };
  let host = null, engine = null, nowNext = false, holding = null, holdingProject = null;
  // What an insight says, its lengths in the reader's unit.
  const messageOf = x => Waffle.units.told(x, "message", host?.units?.()), fixLabel = x => Waffle.units.sentence(x.fix.label, host?.units?.());
  let enabled = pref("insights.enabled", true) !== false, markers = pref("insights.markers", true) !== false;
  const seqs = new Map(), shown = new Map(); // docId → journal seq of the last finished pass; docId → {list, sig}
  const workerResults = new Map(), workerFixes = new WeakMap();
  let hover = null, pinned = null, card = null, cardFor = null, cardCanvas = null, cardPane = null, cursor = new Map(), lastPass = null;
  let schematicInk = null;

  // ---------------------------------------------------------------- running
  const efficient = () => { try { return !!G.WafflePower?.efficient?.(); } catch { return false; } };
  const workerSchematic = d => d?.kind === "schematic" && doc && G.WaffleNavHost === host;
  const workerCreepage = d => d?.kind === "pcb" && doc && G.WaffleNavHost === host && d.items.length &&
    E().enabledChecks(d.kind).some(check => check.id === "creepage");
  const stateFor = id => workerResults.get(id) || engine.state(id);
  const localeOf = () => G.WaffleI18n?.locale?.() || "en";
  function workerLanguage() {
    const locale = localeOf(), messages = locale === "en" ? null : G.WaffleI18n?.catalogue?.(locale);
    return {locale, catalogue: messages && Object.fromEntries(Object.entries(messages).filter(([k]) => /^(insights|intent|creepage)\./.test(k)))};
  }
  // o.now: no debounce; o.force: a pass even without an edit; o.heavy: the heavy checks too in Efficiency mode.
  function schedule(o = {}) { if (host && enabled) WaffleFollow.plan("insights", o); }
  // A document's journal stamp includes the sheets when an enabled check reads schematic evidence.
  function stampOf(d) {
    if (workerSchematic(d)) {
      const project = host.project(), versions = G.WaffleJournal?.projectDocumentVersions?.(project, true);
      if (!versions) return null;
      const v0 = versions[0];
      return JSON.stringify([v0.floor, v0.project, v0.library, project.documents.flatMap((sheet, index) => {
        const v = versions[index];
        return sheet.kind === "schematic" || sheet.kind === "pcb" ? [[sheet.id, v.items, v.outer]] : [];
      })]);
    }
    const U = G.WaffleJournal, p = host.project(), out = [], docs = [d];
    if (d.kind === "schematic" || readsSheets(d.kind)) {
      for (const sheet of p?.documents || []) if (sheet !== d && sheet.kind === "schematic") docs.push(sheet);
    }
    for (const x of docs) { const v = U?.documentVersions?.(x, p); if (!v) return null; out.push(x.id + ":" + v.floor + "/" + v.items + "/" + v.outer + "/" + v.pours); }
    const v0 = U?.documentVersions?.(d, p);
    return out.join(",") + "|" + v0.project + "|" + v0.library;
  }
  // Whether an enabled check of a kind reads the sheets: kept while the registered checks and the
  // insights' preferences stand (each check's on/off is a preference, read per check).
  let sheetReaders = null, prefsWatched = false;
  function readsSheets(kind) {
    const P = G.WafflePrefs, n = E().checks().length;
    if (!prefsWatched && P?.on) { prefsWatched = true; P.on("insights.", () => { sheetReaders = null; }); }
    if (!prefsWatched) return E().enabledChecks(kind).some(c => c.schematicInputs);
    if (sheetReaders?.n !== n) sheetReaders = {n, kinds: new Map()};
    let v = sheetReaders.kinds.get(kind);
    if (v === undefined) sheetReaders.kinds.set(kind, v = E().enabledChecks(kind).some(c => c.schematicInputs));
    return v;
  }
  const stamps = new Map();
  const owes = d => !!engine?.state(d.id)?.owed?.size;
  function client(h) {
    G.WaffleChecks?.attach?.(h);
    WaffleFollow.client({id: "insights", owner: "insights", key: d => "insights:" + d.id,
      ...G.WaffleChecks.live("insights", () => t("insights.pref.title")), moved: () => G.WaffleChecks.changed(),
      unrecorded: d => workerSchematic(d) ? "idle" : "sync", heavy: true, efficiency: true,
      // A large board's pass waits for a pause in editing, which a refill that lands does not lengthen: each edit
      // and each refill would drop the pass and start it again.
      delay: (o, quiet) => {
        if (nowNext || o?.now) { nowNext = false; return 0; }
        return Math.max(efficient() ? 1500 : 400, G.WafflePolygonPour?.large(host.doc()) ? PAUSE_MS - quiet : 0);
      },
      enabled: () => enabled,
      docs: () => { const d = host.doc(); return d && ["pcb", "schematic"].includes(d.kind) ? [d] : []; },
      // What a pass compares before it publishes, or a kept pass would end for nothing and no other be planned: a
      // sheet's its stamp and the disk's count, a board's the full revision, which every refill moves (null).
      reads(d) { const stamp = workerSchematic(d) ? stampOf(d) : null; return stamp && stamp + G.WaffleJournal.reconciledVersion(); },
      // Heavy checks an Efficiency-mode pass skipped are owed (the engine's state, which a replan keeps):
      // a pass is due for them when heavy checks may run, the delayed heavy pass (o.heavy) or any pass
      // outside Efficiency mode (turning it off cancels that delayed pass, and the stamp is unchanged).
      due: (d, o) => !!(o?.force || (o?.heavy || !efficient()) && owes(d) || !stateFor(d.id) || stamps.get(d.id) == null || stamps.get(d.id) !== stampOf(d)),
      owes,
      onDocument: () => { closeCard(); hover = null; nowNext = true; },
      start: (d, slice, o) => start(d, o || {})});
  }
  function needed(d) {
    const L = G.WaffleLazy, mods = new Set();
    for (const c of E().enabledChecks(d.kind)) for (const m of c.needs || []) if (!G[m]) mods.add(m);
    // The signal-integrity engine only matters where there is reference copper to check.
    const hasPlane = !!(d.stackup?.layers || []).some(l => l?.type === "Plane");
    if ((mods.has("WaffleSI") || mods.has("WaffleReturnPath")) &&
        !hasPlane && !d.items.some(i => i.kind === "polygon") && !(d.pcbDrawing?.pours || []).length) { mods.delete("WaffleSI"); mods.delete("WaffleReturnPath"); }
    const want = [...mods].filter(m => L?.modules?.().includes(m) && !L.pending?.(m));
    return want;
  }
  function* start(d, o) {
    if (!enabled || !d || !["pcb", "schematic"].includes(d.kind)) return;
    const remote = workerSchematic(d), U = G.WaffleJournal;
    const opts = {skipHeavy: efficient() && !o.heavy, allSignals: pref("insights.allSignals", false) === true, force: !!o.force};
    const project = host.project(), initialStamp = stampOf(d), disk = U?.reconciledVersion?.();
    const sameRevision = G.WaffleProjectSession.holdRevision(host, remote && initialStamp != null);
    const isCurrent = () => host.project() === project && host.doc() === d && sameRevision() &&
      U?.reconciledVersion?.() === disk;
    let background;
    if (remote) {
      const active = E().enabledChecks(d.kind), supported = active.filter(c => c.restoreFix);
      opts.checks = active.filter(c => !c.restoreFix).map(c => c.id);
      // Blank sheets have nothing for the worker's checks to find, so a new project starts no design worker.
      if (supported.length && project.documents.some(s => s.kind === "schematic" && s.items?.length)) {
        const controller = new AbortController();
        const options = {checks:supported.map(c => c.id), sensitivity:pref("insights.sensitivity", "normal"),
          settings:Object.fromEntries(supported.map(c => [c.id,E().settingsFor(c)])),
          force:opts.force, skipHeavy:opts.skipHeavy, allSignals:opts.allSignals};
        try {
          background = yield G.WaffleDesignWorker.run(host, "schematic-insights", {docId:d.id, ...workerLanguage(), options},
            {signal:controller.signal, isCurrent, inDrag:true});
        } catch (error) {
          if (error?.name !== "AbortError") throw error;
          return isCurrent() ? WaffleFollow.again({now:true}) : undefined;
        } finally {controller.abort();}
        if (!isCurrent()) return;
      }
    } else if (workerCreepage(d)) {
      const controller = new AbortController(), language = workerLanguage();
      try {
        opts.creepageEvidence = yield G.WaffleDesignWorker.run(host, "pcb-creepage-evidence", {docId:d.id, ...language},
          {signal:controller.signal, isCurrent, inDrag:true});
      } catch (error) {
        if (error?.name === "AbortError") return isCurrent() ? WaffleFollow.again({now:true}) : undefined;
        if (error?.code === "service-failed") throw error;
        // The local check is also the fallback when a worker cannot start.
      } finally {controller.abort();}
      yield WaffleFollow.WAIT;
      if (!isCurrent()) return;
      if (language.locale !== localeOf()) return WaffleFollow.again({now:true});
    }
    let local, seq;
    if (!remote || opts.checks.length) {
      const want = needed(d);
      if (want.length) G.WaffleLazy.need(want).then(() => schedule({now:true}), () => {});
      const since = seqs.get(d.id);
      opts.sheetChanged = sheet => {
        if (since == null || !U?.changed) return true;
        const c = remote ? U.recordedChanges(sheet, since) : U.changed(sheet, since);
        return c.ids == null || c.ids.size > 0;
      };
      // The engine reads the journal from where its last pass ended. A sheet the worker also checks
      // leaves an edit that is not recorded yet alone.
      holding?.used();
      const work = engine.update(project, d, host.defs(), U ? {store:U, settle:!remote} : null, opts);
      let step = work.next();
      try { for (; !step.done; step = work.next()) yield; } finally { work.return(); }
      local = step.value;
      seq = local.at;
    }
    if (remote) {
      if (!isCurrent()) return;
      // An edit that a refill's record brought in has moved the stamp, and is not planned yet.
      if (initialStamp != null && stampOf(d) !== initialStamp) return WaffleFollow.again({now:true});
      const insights = background?.insights.map(({fix, ...ins}) => {
        if (fix) {
          ins.fix = E().check(ins.check)?.restoreFix(fix);
          workerFixes.set(ins, {isCurrent, stamp:initialStamp});
        }
        return ins;
      }) || [];
      workerResults.set(d.id, {insights, notes:background?.notes || []});
      if (!opts.checks.length && engine.state(d.id)) engine.reset(d.id);
    }
    const result = background && local ? {...background, ms:background.ms + local.ms, ran:[...local.ran || [], ...background.ran || []]} :
      background || local || {mode:"none", ms:0};
    stamps.set(d.id, initialStamp);
    finish(d, result, seq);
    return result;
  }
  function finish(d, r, seq) {
    if (seq != null) seqs.set(d.id, seq);
    lastPass = {docId: d.id, ms: r.ms, mode: r.mode, why: r.why, ran: r.ran};
    if (engine?.cacheBytes?.() > 0) {
      const proj = host?.project?.() ?? null, had = !!holding && holdingProject === proj;
      const h = ensureHolding(proj);
      if (h) { h.used(); if (!had || r.mode === "full") h.built(r.ms || 0); }
    }
    host.invalidate?.({overlay:true});
    publishTo(d);
    refreshMessages(d);
    // A pass makes new insight objects. The hovered and the open insight follow their key, so the
    // overlay keeps their highlight and a pending hover still opens. The open card follows too: its
    // wording, its Fix and the Fix preview all come from the new insight. A card whose insight is gone
    // closes, and the focus it held returns to the canvas.
    if (!hover && !cardFor) return;
    const fresh = new Map(current(d).map(x => [x.key, x]));
    if (hover?.doc === d.id) hover = fresh.get(hover.key) || null;
    if (cardFor && !fresh.has(cardFor.key)) closeCard({focus: !!card?.contains(doc.activeElement)});
    else if (cardFor?.doc === d.id) followCard(fresh.get(cardFor.key));
  }
  // The insights to show for a document: the engine's, without dismissed ones (re-read when the store changes).
  // A hint the rule or the fab already reports for the same object is left out (one check per question).
  // The list is kept: after a pass it changes by the findings the pass took out of and put into the
  // engine's list (engine.delta), and only those are read.
  function current(d) {
    if (!d || !engine) return [];
    // (What shadows a hint, not the store's revision: the list stands over a publication that changes no shadow, this panel's own included.)
    const p = host.project(), s = p?.insights, K = G.WaffleChecks, sig = (s && typeof s === "object" ? Object.keys(s.dismissed || {}).join() + "|" + Object.keys(s.muted || {}).join() : "") + "|" + (K?.shadowVersion?.() ?? K?.revision?.() ?? "");
    const c = shown.get(d.id), all = engine.list(d.id), remote = workerResults.get(d.id)?.insights;
    const same = c && c.sig === sig && c.project === p && c.remote === remote;
    if (same && c.all === all) return c.list;
    const st = E().store(p), keep = x => !E().isDismissed(st, x) && !hidden(K, x);
    let list, change = null;
    const delta = same && !remote?.length ? engine.delta(d.id) : null;
    if (delta && delta.from === c.all) {
      const put = delta.added.filter(keep);
      list = E().follow(c.list, {gone: delta.gone, added: put, cmp: delta.cmp}, kept);
      change = {from: c.list, gone: delta.gone, added: put};
    } else {
      const both = remote?.length ? all.length ? all.concat(remote).sort((a, b) => E().order(a, b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) : remote : all;
      list = both.filter(keep);
    }
    shown.set(d.id, {sig, list, all, remote, project: p, change});
    return list;
  }
  const kept = () => true;
  // Whether a stricter finding of the same question reports a hint already. Only the checks whose
  // question DRC or the fab share are adapted to ask.
  const sharedQuestion = new Map();
  function hidden(K, x) {
    if (!K?.shadowed) return false;
    let shared = sharedQuestion.get(x.check);
    if (shared === undefined) { const id = adapt(x).check; sharedQuestion.set(x.check, shared = WaffleFindings.mergedId(id) !== id); }
    return shared && K.shadowed(adapt(x));
  }
  // Each finding is adapted for the check store once (a pass keeps the findings it did not replace).
  const adapted = new WeakMap();
  function adapt(x) {
    let v = adapted.get(x);
    if (v === undefined) { v = G.WaffleInsightsFindings.fromInsight(x); adapted.set(x, v); }
    return v;
  }

  // The check store (checks.js): the insights shown for this document (dismissed ones left out), with how
  // the list changed from the one it was made from when it followed a pass (the store counts only that).
  function publishTo(d) {
    const K = G.WaffleChecks;
    if (!K || !d) return;
    const list = current(d), c = shown.get(d.id);
    K.publish(d.id, "insights", list, adapt, undefined, c?.list === list ? c.change : null);
  }

  // ---------------------------------------------------------------- drawing
  function inkFor(d) {
    if (d.kind === "pcb") return BOARD.mark;
    if (!schematicInk && doc) schematicInk = getComputedStyle(doc.documentElement).getPropertyValue("--insight").trim() || "#7a5cff";
    return schematicInk || "#7a5cff";
  }
  // Where an insight's diamond goes: at its place, or for one about a via or hole (land: its radius) up and
  // right of the land, as problem badges sit, so it never covers the drill it is about.
  function markAt(x, r) { if (!(x.land > 0)) return x.at; const d = (x.land + r) * Math.SQRT1_2; return [x.at[0] + d, x.at[1] - d]; }
  function diamond(ctx, at, r) { ctx.moveTo(at[0], at[1] - r); ctx.lineTo(at[0] + r, at[1]); ctx.lineTo(at[0], at[1] + r); ctx.lineTo(at[0] - r, at[1]); ctx.closePath(); }
  const markerRank = x => x === cardFor ? 2 : x.severity === "advice" ? 1 : 0;
  const boardGroups = new WeakMap();
  function overviewGroups(list, cell, M) {
    let groups = boardGroups.get(list);
    if (!groups || groups.cell !== cell || groups.card !== cardFor) {
      groups = {cell, card:cardFor, all:M.cells(list, x => x.at, 1, cell, markerRank)};
      boardGroups.set(list,groups);
    }
    return groups.all;
  }
  function markerPlan(d, list, frame) {
    planFor ??= PM().register();
    return planFor(d, frame, [list, cardFor], () => {
      const M = PM(), {r, screen, w} = M.size(frame.scale, d.kind, "hint"), reach = M.hit(screen * 1.2);
      const view = frame.worldViewport?.(null, screen * 2.1 + 8);
      const atOf = x => markAt(x, r);
      const inView = x => {
        const [mx, my] = atOf(x);
        return mx >= view[0] && mx <= view[2] && my >= view[1] && my <= view[3];
      };
      const cell = d.kind === "pcb" && M.pcbCell(frame);
      if (cell && list.length > 1) {
        // Group at the findings' fixed world anchors, then choose where a visible diamond goes.
        const groups = [], marks = [];
        for (const group of overviewGroups(list, cell, M)) {
          if (view && !group.members.some(inView)) continue;
          const rep = M.visibleWinner(group, frame, atOf, markerRank);
          groups.push(group);
          marks.push({rep, at:atOf(rep), members:group.members, live:true, reach, coarse:true});
        }
        return {marks, groups, atOf, damageRadius:screen * 1.8 + w + 2};
      }
      const near = view ? list.filter(inView) : list;
      const groups = near.length > LOD && frame.worldToScreen ?
        M.cells(near, atOf, frame.scale, Math.max(14, screen * 2), markerRank) :
        near.map(x => ({rep: x, at: atOf(x), members: [x]}));
      return {marks: groups.map(g => ({...g, live: true, reach}))};
    });
  }
  function overlay(d) {
    const paint = (ctx, a) => {
      const list = drawn(d, a.options, a.canvas);
      const {r, px, w, screen} = PM().size(a.scale, d.kind, "hint");
      const clip = a.area && a.worldViewport?.(a.area, screen * 2.1 + 8);
      const marks = markerPlan(d, list, a).marks;
      const rows = clip ? marks.filter(({at: [x, y]}) => x >= clip[0] && x <= clip[2] && y >= clip[1] && y <= clip[3]) : marks;
      const hot = [hover, cardFor].filter(x => x?.doc === d.id);
      if (!rows.length && !hot.length) return;
      const ink = inkFor(d);
      ctx.save(); ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.setLineDash([]);
      // The place itself for the hovered / open insight: its measuring line, dashed.
      for (const x of hot) if (x.line) {
        ctx.globalAlpha = .9; ctx.strokeStyle = BOARD.halo; ctx.lineWidth = 3 * px; ctx.beginPath(); ctx.moveTo(x.line[0][0], x.line[0][1]); ctx.lineTo(x.line[1][0], x.line[1][1]); ctx.stroke();
        ctx.strokeStyle = d.kind === "pcb" ? BOARD.line : ink; ctx.lineWidth = 1.4 * px; ctx.setLineDash([3 * px, 2 * px]); ctx.stroke(); ctx.setLineDash([]);
      }
      const fixPreview = cardFor?.doc === d.id && card?.dataset.preview === "1" ? cardFor.fix?.preview : null;
      if (fixPreview?.kind === "via") { ctx.globalAlpha = .7; ctx.strokeStyle = ink; ctx.lineWidth = 1.5 * px; ctx.setLineDash([2 * px, 2 * px]); ctx.beginPath(); ctx.arc(fixPreview.at[0], fixPreview.at[1], (fixPreview.diameter || .6) / 2, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]); }
      // Markers: halo, then the diamond (filled for advice, hollow with a dot for a tip).
      if (rows.length) {
        const outlines = new Path2D(), advice = new Path2D(), tips = new Path2D();
        const dot = Math.max(1.1 * px, r * .2);
        for (const {rep, at} of rows) {
          const radius = hot.includes(rep) ? r * 1.2 : r;
          diamond(outlines, at, radius);
          if (rep.severity === "advice") diamond(advice, at, radius);
          else { tips.moveTo(at[0] + dot, at[1]); tips.arc(at[0], at[1], dot, 0, Math.PI * 2); }
        }
        // Thinner than a problem marker and a little see-through: a note, not a fault.
        const S = PM().STROKE;
        ctx.globalAlpha = .8; ctx.lineWidth = S.halo * px * w; ctx.strokeStyle = BOARD.halo; ctx.stroke(outlines);
        ctx.fillStyle = ink; ctx.globalAlpha = .55; ctx.fill(advice);
        ctx.globalAlpha = .9; ctx.lineWidth = S.line * px * w; ctx.strokeStyle = ink; ctx.stroke(outlines);
        ctx.fill(tips);
      }
      for (const {rep, at} of rows) if (hot.includes(rep)) { ctx.lineWidth = 1.2 * px * w; ctx.strokeStyle = BOARD.ring; ctx.globalAlpha = .9; ctx.beginPath(); ctx.arc(at[0], at[1], r * 1.8, 0, Math.PI * 2); ctx.stroke(); }
      ctx.restore();
    };
    if (d.kind === "pcb") paint.panDamage = (frame, dx, dy) => {
      const M = PM();
      if (!M.pcbCell(frame)) return [];
      const plan = markerPlan(d, drawn(d, frame.options, frame.canvas), frame);
      return plan.groups ? M.groupPanDamage(plan.groups, frame, plan.atOf, markerRank, plan.damageRadius, dx, dy) : [];
    };
    return paint;
  }
  const filtered = new WeakMap();
  function drawn(d, options, canvas = d) {
    let hidden = options?.hidden;
    if (d.kind === "pcb" && !options && d === host.doc()) hidden = host.hiddenLayers?.();
    const chHidden = d?.kind === "schematic" ? G.WaffleSchChannels?.hiddenIds?.(d) : null;
    const list = current(d);
    if (!hidden?.size && options?.layerMode !== "single" && !chHidden?.size) return list;
    const chKey = chHidden?.size ? chHidden.size + ":" + (d.channelGroups?.filter(g => g.collapsed).map(g => g.id).join(",") || "") : "";
    const key = JSON.stringify([options?.layer, options?.layerMode, ...(hidden || []), chKey]), old = filtered.get(canvas);
    if (old?.list === list && old.key === key) return old.rows;
    const rows = list.filter(x => {
      if (chHidden?.size && x.objects?.length && (chHidden.has(x.objects[0]) || x.objects.every(id => chHidden.has(id)))) return false;
      return !x.layer || (options?.layerMode === "single" && G.WafflePCBAppearance ?
        G.WafflePCBAppearance.visible(x.layer, null, options) : !hidden?.has(x.layer));
    });
    filtered.set(canvas, {list, key, rows});
    return rows;
  }
  function render(d) {
    if (!enabled || !markers || !d || (d.kind !== "pcb" && d.kind !== "schematic")) return null;
    // Insights on hidden layers stay hidden with them (pours, tracks); board-wide ones always show.
    return current(d).length ? {overlay: overlay(d)} : null;
  }

  // ---------------------------------------------------------------- pointer
  const paneOf = c => host?.panes?.().find(p => p.canvas === c) || null;
  function groupAt(pane, x, y) {
    const d = host.docById?.(pane.docId) || host.doc();
    if (!d || (d.kind !== "pcb" && d.kind !== "schematic") || !markers || !enabled) return null;
    const rows = drawn(d, pane.options, pane.canvas);
    if (!rows.length) return null;
    const b = pane.canvas.getBoundingClientRect(), M = PM();
    const group = M.pick(markerPlan(d, rows, M.paneFrame(pane, b)), x - b.left, y - b.top);
    return group && {...group, get findings() { return group.members.map(G.WaffleInsightsFindings.fromInsight); }};
  }
  const markerAt = (pane, x, y) => groupAt(pane, x, y)?.rep || null;
  const busy = () => { try { return host.tool() !== "select" || !!host.liveRoute?.() || !!host.drag?.(); } catch { return false; } };
  const expandOnHover = () => pref("insights.expand", "click") === "hover";
  function hoverAt(canvas, x, y) {
    const p = enabled && !pinned && expandOnHover() && !busy() && paneOf(canvas);
    return p ? markerAt(p, x, y) : null;
  }
  function setHover(ins) {
    if (ins !== hover) { hover = ins; host.invalidate?.(); }
  }
  function leaveHover(restart = false) {
    if (!pinned && cardFor && !card.contains(doc.activeElement)) {
      canvasHover.leave("insight", LEAVE_MS, () => {
        if (!pinned && !hover && !card.contains(doc.activeElement)) closeCard();
      }, restart);
    }
  }
  function onMove(e) {
    if (!host || !enabled) return;
    if (card && !card.hidden && card.contains(e.target)) { canvasHover.stay("insight"); return; }
    if (e.pointerType === "touch") return;
    const p = e.target?.tagName === "CANVAS" && !e.buttons ? paneOf(e.target) : null, ins = p && !busy() ? markerAt(p, e.clientX, e.clientY) : null;
    setHover(ins);
    canvasHover.cancel("insight");
    if (ins && !pinned && expandOnHover() && (!cardFor || cardFor.key !== ins.key || cardCanvas !== p.canvas)) {
      const {clientX: x, clientY: y} = e;
      canvasHover.queue("insight", p.canvas, HOVER_MS, ins, () => {
        // By key: a pass that finishes during the pause replaces the objects; the card shows the current one.
        const now = hoverAt(p.canvas, x, y);
        if (!now || hover?.key !== ins.key || now.key !== ins.key || !canvasHover.preferred("insight", p.canvas, x, y)) return;
        canvasHover.show("insight", p.canvas, () => openCard(now, p));
      });
    } else if (!ins) leaveHover(true);
  }
  function onDown(e) {
    if (!host || !enabled) return;
    const p = paneOf(e.target), ins = p && markerAt(p, e.clientX, e.clientY);
    if (WaffleNavCommon.press(host, e, ins && (() => openCard(ins, p, {pinned: true}))) === false && cardFor) closeCard({later: true});
  }

  // ---------------------------------------------------------------- the card
  const el = (tag, cls, text) => WaffleNavCommon.classedElement(doc, tag, cls, text);
  function button(text, fn, cls = "insight-btn", variant = "secondary") {
    const b = el("button", "ui-button " + cls, text); b.type = "button"; b.dataset.variant = variant; b.dataset.size = "sm";
    b.addEventListener("click", ev => { ev.stopPropagation(); fn(ev); }); return b;
  }
  function ensureCard() {
    if (card) return card;
    card = el("div", "insight-card ui-popover"); card.hidden = true; card.setAttribute("role", "dialog");
    card.addEventListener("pointerenter", () => canvasHover.stay("insight"));
    card.addEventListener("pointerleave", () => leaveHover(true));
    // A rebuilt card (followCard) can leave a hover preview on with the pointer off its new Fix.
    card.addEventListener("pointerover", e => { if (card.dataset.preview === "1" && !e.target.closest?.(".insight-fix") && !doc.activeElement?.matches?.(".insight-fix")) { card.dataset.preview = ""; host.invalidate?.(); } });
    card.addEventListener("focusout", e => { if (!card.contains(e.relatedTarget) && !card.matches(":hover")) leaveHover(true); });
    card.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeCard({focus: true}); } });
    doc.body.append(card);
    return card;
  }
  function openCard(ins, pane, {pinned: pin = false, focus = false} = {}) {
    if (!ins) return;
    if (pin) canvasHover.dismiss();
    ensureCard();
    canvasHover.stay("insight"); canvasHover.cancel("insight");
    cardFor = ins; pinned = pin; cardCanvas = pane?.canvas || host.canvas?.(); cardPane = pane || null;
    fillCard(ins);
    card.hidden = false;
    globalThis.WaffleLayer.placed(card, () => place(cardFor, cardPane));
    globalThis.WaffleSurfaceMotion?.popover(card, true);
    if (focus) (card.querySelector(".insight-actions button") || card.querySelector(".insight-close")).focus({preventScroll: true});
    host.invalidate?.();
  }
  // What the card shows of an insight. The buttons act on cardFor, the insight the card shows now.
  const face = x => JSON.stringify([x.severity, x.title, messageOf(x), x.why, x.learnMore || "", x.fix ? fixLabel(x) : null]);
  function fillCard(ins, {learn: learnOpen = false} = {}) {
    const head = el("div", "insight-head"), mark = el("span", "insight-mark"); mark.dataset.severity = ins.severity; mark.setAttribute("aria-hidden", "true");
    const title = el("strong", "insight-title", ins.title); title.id = "insight-card-title";
    const sev = el("span", "insight-sev", t(ins.severity === "advice" ? "insights.ui.advice" : "insights.ui.tip"));
    const close = el("button", "ui-close insight-close", "×"); close.type = "button"; close.dataset.action = "close"; close.addEventListener("click", ev => { ev.stopPropagation(); closeCard({focus: true}); });
    close.setAttribute("aria-label", t("insights.ui.close")); close.title = t("insights.ui.close");
    head.append(mark, title, sev, close);
    const msg = el("p", "insight-msg", messageOf(ins)), why = el("p", "insight-why", ins.why);
    const learn = el("p", "insight-learn", ins.learnMore); learn.hidden = !(learnOpen && ins.learnMore); learn.id = "insight-card-learn";
    const actions = el("div", "insight-actions");
    const act = (name, fn, text, cls, variant) => { const b = button(text, () => { if (cardFor) fn(cardFor); }, cls, variant); b.dataset.action = name; return b; };
    if (ins.fix) {
      const fix = act("fix", applyFix, fixLabel(ins), "insight-btn insight-fix", "primary");
      const show = on => { card.dataset.preview = on ? "1" : ""; host.invalidate?.(); };
      fix.addEventListener("pointerenter", () => show(true)); fix.addEventListener("pointerleave", () => show(false));
      fix.addEventListener("focus", () => show(true)); fix.addEventListener("blur", () => show(false));
      actions.append(fix);
    }
    actions.append(act("dismiss", dismiss, t("insights.ui.dismiss")), act("mute", mute, t("insights.ui.dismiss_all")));
    if (ins.learnMore) {
      const more = act("learn", () => { learn.hidden = !learn.hidden; more.textContent = t(learn.hidden ? "insights.ui.learn" : "insights.ui.learn_less"); more.setAttribute("aria-expanded", String(!learn.hidden)); place(cardFor, cardPane); }, t(learn.hidden ? "insights.ui.learn" : "insights.ui.learn_less"), "insight-btn insight-link", "quiet");
      more.setAttribute("aria-expanded", String(!learn.hidden)); more.setAttribute("aria-controls", learn.id);
      actions.append(more);
    }
    card.replaceChildren(head, msg, why, learn, actions);
    card.setAttribute("aria-labelledby", title.id);
    card.dataset.severity = ins.severity; card.dataset.preview = "";
  }
  // A pass replaced the open insight with a new object of the same key. A card that says the same
  // keeps its nodes (focus, hover and the Fix preview stay as they are); one whose wording or Fix
  // changed is rebuilt in place, with the focus and Learn more kept on the same action.
  function followCard(ins) {
    if (!ins || ins === cardFor) return;
    const changed = face(ins) !== face(cardFor);
    cardFor = ins;
    if (changed && card && !card.hidden) {
      const focused = card.contains(doc.activeElement) ? doc.activeElement.dataset.action || "" : null;
      const preview = card.dataset.preview === "1" && focused !== "fix";
      fillCard(ins, {learn: !card.querySelector(".insight-learn")?.hidden});
      if (preview && ins.fix) card.dataset.preview = "1";
      place(ins, cardPane);
      if (focused != null) (card.querySelector(`[data-action="${focused}"]`) || card.querySelector(".insight-actions button") || card.querySelector(".insight-close")).focus({preventScroll: true});
    }
    host.invalidate?.();
  }
  function place(ins, pane) {
    if (!card || card.hidden) return;
    const p = pane || host.panes?.().find(q => q.active) || null, c = p?.canvas || host.canvas?.();
    if (!c) return;
    const b = c.getBoundingClientRect(), view = p?.view || host.view?.(), s = view ? view.worldToScreen(ins.at) : [b.width / 2, b.height / 2];
    const x = b.left + s[0], y = b.top + s[1], r = card.getBoundingClientRect(), W = innerWidth, H = innerHeight;
    let left = x + 14, top = y + 12;
    if (left + r.width > W - 8) left = Math.max(8, Math.min(x - 14, W - 8) - r.width);
    if (top + r.height > H - 8) top = Math.max(8 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0), Math.min(y - 12, H - 8) - r.height); // below the title bar
    card.style.left = Math.round(left) + "px"; card.style.top = Math.round(top) + "px";
  }
  let hideLater = null;
  function hideCard(o) {
    const surface = globalThis.WaffleSurfaceMotion;
    if (surface) surface.popover(card, false, {instant: !!o.instant});
    else card.hidden = true;
  }
  function closeCard(o = {}) {
    canvasHover.cancel("insight"); canvasHover.release("insight");
    const had = !!cardFor;
    const canvas = cardCanvas?.isConnected ? cardCanvas : host?.canvas?.();
    cardFor = null; pinned = false; cardCanvas = null; cardPane = null;
    if (card) {
      card.dataset.preview = "";
      // later: the card leaves in the next frame (a press on the board), unless it opened again before it.
      if (o.later) hideLater ??= requestAnimationFrame(() => { hideLater = null; if (!cardFor) hideCard(o); });
      else hideCard(o);
    }
    if (had) host?.invalidate?.();
    if (o.focus) canvas?.focus?.({preventScroll: true});
  }
  function applyFix(ins) {
    const pass = workerFixes.get(ins);
    if (pass && (!pass.isCurrent() || pass.stamp != null && stampOf(host.doc()) !== pass.stamp || host.drag?.()?.before)) {
      host.info?.(t("insights.ui.fix_stale")); schedule({now:true, force:true}); return;
    }
    const label = fixLabel(ins);
    // A fix that opens a dialog (Resolve… on a placeholder) makes its own undo step, if any.
    if (typeof ins.fix.open === "function" && typeof ins.fix.apply !== "function") { closeCard({focus: false}); try { ins.fix.open(host); } catch (e) { host.info?.(e.message); } return; }
    // A fix says what it changed by filling the list it is handed (insights.js); an empty list says nothing.
    const touched = [];
    try { if (host.edit(() => ins.fix.apply(host.doc(), host.project(), host.defs(), touched), label, () => touched.length ? touched : undefined) === false) return; }
    catch (e) { host.info?.(e.message); return; }
    closeCard({focus: true});
    host.info?.(t("insights.ui.fix_done", {label}));
    schedule({now: true});
  }
  function dismiss(ins) {
    try { host.edit(() => E().dismiss(host.project(), ins), t("insights.ui.dismiss"), [{fields: ["insights"]}]); } catch (e) { host.info?.(e.message); return; }
    closeCard({focus: true}); shown.clear(); host.invalidate?.(); publishTo(host.doc()); refreshMessages(host.doc());
    host.info?.(t("insights.ui.dismissed"));
  }
  function mute(ins) {
    try { host.edit(() => E().mute(host.project(), ins.check), t("insights.ui.dismiss_all"), [{fields: ["insights"]}]); } catch (e) { host.info?.(e.message); return; }
    closeCard({focus: true}); shown.clear(); host.invalidate?.(); publishTo(host.doc()); refreshMessages(host.doc());
    host.info?.(t("insights.ui.muted", {title: ins.title}));
  }

  // ---------------------------------------------------------------- next / previous, Messages
  function go(dir) {
    if (!enabled) { host.info?.(t("insights.ui.off")); return; }
    const d = host.doc(), list = current(d);
    if (!list.length) { host.info?.(t("insights.ui.none")); if (!stateFor(d.id)) schedule({now: true}); return; }
    const k = cursor.get(d.id), at = cardFor ? list.findIndex(x => x.key === cardFor.key) : list.findIndex(x => x.key === k);
    const i = at < 0 ? (dir > 0 ? 0 : list.length - 1) : (at + dir + list.length) % list.length;
    focusInsight(list[i], {focus: true});
    host.info?.(t("insights.ui.count", {index: i + 1, count: list.length, message: messageOf(list[i])}));
  }
  function focusInsight(ins, o = {}) {
    if (!ins) return;
    if (host.currentId?.() !== ins.doc && host.selectDocument) host.selectDocument(ins.doc);
    cursor.set(ins.doc, ins.key);
    const m = Math.max(2, ins.line ? Math.hypot(ins.line[0][0] - ins.line[1][0], ins.line[0][1] - ins.line[1][1]) : 0) * 1.5 + 3;
    host.zoomTo?.([ins.at[0] - m, ins.at[1] - m, ins.at[0] + m, ins.at[1] + m]);
    const motionOff = () => { try { return (G.WaffleMotion?.level?.() || "full") === "off"; } catch { return false; } };
    setTimeout(() => openCard(ins, null, {pinned: true, focus: !!o.focus}), motionOff() ? 0 : 360);
  }
  let messagesOpen = false;
  function rows(d) {
    return E().messages(current(d), d, {ms: lastPass?.docId === d.id ? lastPass.ms : 0, dismissed: E().dismissedCount(host.project()), unit: host.units?.()});
  }
  function showMessages(ctx = {...host.messageContext(), info: host.info}) {
    const L = G.WaffleLazy, M = G.WaffleMessages;
    if (!M && L?.need) { L.need("WaffleMessages").then(() => showMessages(ctx), e => host.info?.(e.message)); return; }
    const d = host.doc();
    if (!enabled) { host.info?.(t("insights.ui.off")); return; }
    if (!stateFor(d.id)) schedule({now: true});
    messagesOpen = true;
    M.show(ctx, {title: t("insights.ui.messages_title", {name: d.name}), group: "Insights", messages: rows(d),
      rerun: () => { engine.reset(d.id); workerResults.delete(d.id); seqs.delete(d.id); shown.delete(d.id); stamps.delete(d.id); schedule({now: true, force: true, heavy: true}); }, rerunLabel: t("insights.ui.refresh"), rerunTitle: t("insights.ui.refresh_title"),
      options: () => G.WaffleLazy?.need?.("WafflePrefs").then(P => P.open("insights")), optionsLabel: t("insights.ui.prefs"), optionsTitle: t("insights.ui.prefs_title"),
      onChoose: m => { if (m?.insight) focusInsight(m.insight); }});
  }
  function refreshMessages(d) {
    const M = G.WaffleMessages;
    if (!messagesOpen || !M?.update || !d || !M.isOpen?.() || !M.messages().some(m => m.group === "Insights")) return;
    M.update("Insights", rows(d));
  }

  // ---------------------------------------------------------------- preferences
  function prefsPage(P) {
    P.registerPage({id: "insights", title: t("insights.pref.title"), order: 2.7,
      keywords: "insights hints advice tips neck pour plane return path split stitching via decoupling capacitor acid trap stub crosstalk typo pull-up dismiss hover sensitivity",
      render(c, api) {
        const g = api.group(c, t("insights.pref.general"));
        const describe = (row, control, help) => {
          if (!help) return;
          const detail = api.el("small", "prf-help", help);
          detail.id = control.id + "-help"; control.setAttribute("aria-describedby", detail.id); row.append(detail);
        };
        const check = (key, label, def, help) => {
          const r = api.el("div", "prf-row prf-check"); r.dataset.search = (label + " " + key).toLowerCase();
          const box = api.el("input", "ui-switch"); box.type = "checkbox"; box.setAttribute("role", "switch"); box.id = "prf-" + key.replace(/\W/g, "-"); box.checked = pref(key, def) !== false;
          box.onchange = () => P.set(key, box.checked);
          const l = api.el("label", "ui-switch-row"); l.htmlFor = box.id; l.append(box, api.el("span", null, label)); r.append(l);
          describe(r, box, help);
          return r;
        };
        const select = (key, label, def, options, help) => {
          const r = api.el("div", "prf-row"); r.dataset.search = (label + " " + key).toLowerCase();
          const l = api.el("label", "prf-label", label), s = api.el("select", "ui-field"); s.id = "prf-" + key.replace(/\W/g, "-"); l.htmlFor = s.id;
          for (const [v, text] of options) { const o = api.el("option", null, text); o.value = v; s.append(o); }
          s.value = String(pref(key, def)); s.onchange = () => P.set(key, s.value);
          const ctl = api.el("span", "prf-control"); ctl.append(s); r.append(l, ctl);
          describe(r, s, help);
          return r;
        };
        g.append(check("insights.enabled", t("insights.pref.enabled"), true, t("insights.ui.not_advice")),
          select("insights.expand", t("insights.pref.expand"), "click", [["click", t("insights.pref.expand_click")], ["hover", t("insights.pref.expand_hover")]], t("insights.pref.expand_help")),
          select("insights.sensitivity", t("insights.pref.sensitivity"), "normal", [["low", t("insights.pref.low")], ["normal", t("insights.pref.normal")], ["high", t("insights.pref.high")]]),
          check("insights.allSignals", t("insights.pref.all_signals"), false));
        for (const [kind, title] of [["pcb", t("insights.pref.pcb")], ["schematic", t("insights.pref.schematic")]]) {
          const f = api.group(c, title);
          for (const ck of E().checks(kind)) {
            const on = check("insights.check." + ck.id, ck.title, ck.on !== false, ck.prefHelp ? ck.prefHelp() : ck.why?.split(/(?<=\.)\s/)[0]), thresholds = [];
            f.append(on);
            // A check's thresholds depend on it: indented under it with no hairline between, off while it is off.
            const follow = () => { for (const input of thresholds) input.disabled = !on.querySelector("input").checked; };
            on.querySelector("input").addEventListener("change", follow);
            const base = E().settingsFor(ck, {prefs: false});
            for (const s of ck.settings || []) {
              // A length is kept in mm, and shown and typed in the editor's unit.
              const unit = s.unit === "mm" ? Waffle.units.normal(host?.units?.()) : s.unit, shown = v => s.unit === "mm" ? Waffle.units.value(v, unit) : v, typed = v => s.unit === "mm" ? Waffle.units.toMm(v, unit) : v;
              const key = "insights." + ck.id + "." + s.key, r = api.el("div", "prf-row prf-sub ui-settings-row"); r.dataset.depends = ""; r.dataset.search = (ck.title + " " + s.label).toLowerCase();
              const l = api.el("label", "prf-label", s.label), input = api.el("input", "ui-field"); input.type = "number"; input.id = "prf-" + key.replace(/\W/g, "-"); l.htmlFor = input.id;
              input.step = unit === s.unit ? String(s.step || "any") : "any"; if (s.min != null) input.min = String(shown(s.min)); if (s.max != null) input.max = String(shown(s.max));
              const v = pref(key, null); input.value = v == null ? "" : String(shown(v)); input.placeholder = t("insights.pref.default", {value: shown(base[s.key])});
              if (Number.isFinite(base[s.key])) input.dataset.defaultValue = String(shown(base[s.key]));
              input.onchange = () => { const n = input.value === "" ? null : Math.min(s.max ?? Infinity, Math.max(s.min ?? -Infinity, typed(+input.value))); if (n == null || !Number.isFinite(n)) P.reset?.([key]) ?? P.set(key, null); else { P.set(key, n); input.value = String(shown(n)); } };
              const ctl = api.el("span", "prf-control"); ctl.append(input); if (s.unit) ctl.append(api.el("span", "ui-field-unit prf-unit", unit));
              r.append(l, ctl); f.append(r); thresholds.push(input);
            }
            follow();
          }
        }
        // Dismissed insights: an action row, its count beside the caption, the footnote as help, Show again (off at 0).
        // The undo step keeps its name ("Show dismissed insights again (n)").
        const n = host ? E().dismissedCount(host.project()) : 0, b = api.el("div", "prf-row ui-settings-row"); b.dataset.fit = ""; b.dataset.search = "dismissed restore show again insights";
        const caption = api.el("span", "ui-settings-label", t("insights.pref.dismissed")), count = api.el("span", "ui-count", String(n)), control = api.el("div", "ui-settings-control");
        caption.append(" ", count);
        const restore = api.button(t("insights.pref.show_again"), () => {
          if (!host) return;
          let restored = 0;
          try { host.edit(() => { restored = E().restore(host.project()); }, t("insights.pref.restore", {count: n}), [{fields: ["insights"]}]); } catch (e) { host.info?.(e.message); return; }
          shown.clear(); host.invalidate?.(); restore.disabled = true; count.textContent = "0";
          host.info?.(t(restored === 1 ? "insights.ui.restored_one" : "insights.ui.restored", {count: restored}));
        }, "prf-button");
        restore.disabled = !n;
        control.append(restore);
        b.append(caption, api.el("span", "ui-settings-help", t("insights.pref.restore_help")), control); g.append(b);
      }});
    P.on?.("insights.", ({key, value}) => {
      if (key === "insights.enabled") setEnabled(value !== false, {quiet: true});
      else if (key === "insights.markers") { markers = value !== false; C()?.setChecked?.("insights-markers", markers); if (!markers) closeCard(); host?.invalidate?.(); }
      else { shown.clear(); schedule({now: true}); }
    });
  }
  function registerPrefs() { const P = G.WafflePrefs; if (!P?.registerPage) return false; prefsPage(P); return true; }

  // ---------------------------------------------------------------- toggles and install
  function endHolding() { holding?.end(); holding = null; holdingProject = null; }
  function setEnabled(on, o = {}) {
    enabled = !!on;
    if (!o.quiet) try { G.WafflePref?.set?.("insights.enabled", enabled); } catch { /* storage */ }
    if (!enabled) { closeCard(); if (host) WaffleFollow.cancel("insights"); endHolding(); engine?.reset(); seqs.clear(); shown.clear(); stamps.clear(); workerResults.clear(); G.WaffleChecks?.clear?.(null, "insights"); } else schedule({now: true});
    host?.invalidate?.();
  }
  function setMarkers(on) {
    markers = !!on;
    try { G.WafflePref?.set?.("insights.markers", markers); } catch { /* storage */ }
    C()?.setChecked?.("insights-markers", markers);
    if (!markers) closeCard();
    host?.invalidate?.();
    host?.info?.(t(markers ? "insights.ui.shown" : "insights.ui.hidden"));
  }
  function ensureHolding(project) {
    if (!host || !G.WaffleHoldingsHost) return null;
    if (holding && holdingProject !== project) endHolding();
    if (holding) return holding;
    const projRef = G.WeakRef && project ? new G.WeakRef(project) : null;
    holdingProject = project;
    holding = G.WaffleHoldingsHost.hold({
      id: "insights-si", owner: "insights",
      of: () => projRef ? projRef.deref() ?? null : project || null,
      bytes: () => engine?.cacheBytes?.() || 0,
      busy: () => !!WaffleFollow.running("insights"),
      needed: () => false,
      letGo(why) {
        holding = null; holdingProject = null;
        if (why === "left") { engine?.reset(); seqs.clear(); shown.clear(); stamps.clear(); workerResults.clear(); }
        else engine?.releaseCaches?.();
      }
    });
    return holding;
  }
  function attach(h) {
    host = h; engine = E().engine();
    endHolding();
    canvasHover.register("insight", {
      hide(reason) {
        if (!pinned) closeCard({instant: true, focus: reason === "escape" && card?.contains(doc.activeElement)});
      },
      contains: target => card?.contains(target),
      over: hoverAt,
      reset() { setHover(null); },
      leaveCanvas() { setHover(null); leaveHover(true); }
    });
    h.registerAction("insights-next", () => go(1));
    h.registerAction("insights-prev", () => go(-1));
    h.registerAction("insights-panel", () => showMessages());
    h.registerAction("insights-markers", () => setMarkers(!markers));
    h.addRenderer(d => render(d));
    // WaffleFollow plans the passes (change, document, panes, visibility, Efficiency mode); here only the card.
    // (In the edit's task: a card opened after the edit stays.)
    h.on("change", () => { if (!pinned) closeCard(); });
    h.on("replace", () => {
      WaffleFollow.cancel("insights"); endHolding(); engine.reset(); seqs.clear(); shown.clear(); stamps.clear(); workerResults.clear(); closeCard();
    });
    h.on("folder-owner", () => {const d = h.doc(); if (workerSchematic(d) || workerCreepage(d)) schedule();});
    client(h);
    if (doc) {
      C()?.setChecked?.("insights-markers", markers);
      doc.addEventListener("pointermove", onMove, {passive: true});
      doc.addEventListener("pointerdown", onDown, true);
      doc.addEventListener("wheel", () => { if (cardFor && pinned) setTimeout(() => cardFor && place(cardFor), 0); }, {passive: true, capture: true});
      doc.addEventListener("keydown", e => {
        if (e.key === "Escape" && cardFor && !e.defaultPrevented && !e.target.closest?.("dialog[open], [role=dialog]")) closeCard();
      });
      G.addEventListener?.("atrium-theme", () => { schematicInk = null; host?.invalidate?.(); });
    }
    schedule({now: true});
  }
  if (!registerPrefs() && doc) G.WaffleLazy?.need?.("WafflePrefs").then(registerPrefs, () => {});
  C()?.ready?.(attach);
  G.WaffleChecks.engine({id: "insights", open: ins => openCard(ins, null, {pinned: true})});
  return Object.freeze({schedule, current: () => host ? current(host.doc()) : [], open: (ins, o) => openCard(ins, null, {pinned: true, ...o}), close: closeCard, next: () => go(1), prev: () => go(-1),
    showMessages, setEnabled, setMarkers, enabled: () => enabled, expandOnHover, markerAt, groupAt, cardFor: () => cardFor, _render: d => render(d), _markAt: markAt, lastPass: () => lastPass, engine: () => ({...engine, state:stateFor}), _engine: () => engine, running: () => !!WaffleFollow.running("insights"), _card: () => card});
})();
