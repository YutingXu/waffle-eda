"use strict";
// DRC in the docked Messages panel, violation markers on the board, and online DRC.
//
// Tools → Run Design Rule Check runs every rule (WaffleRules.drc) and lists the result in
// Messages (grouped "DRC", one row per violation plus a rule summary) with Run DRC,
// Rules… and Report… buttons. The board shows each violation Altium-style: the
// offending primitives outlined plus a marker glyph at `at` (drc-markers.js). Hovering a
// marker writes one line in the status bar; clicking it opens the Violation inspector
// (drc-inspector.js) in the Properties pane. Nothing pops up over the board.
//
// Online DRC (Tools → Online DRC, on by default) rechecks the objects an edit touched and
// their neighbours. The check scheduler sends committed edits to the board worker before
// the next paint, or after the edit's live pour preview painted when there is one. An edit or
// project replacement supersedes an older result.
// Every visible board's result is published to the check store (Problems, F8, MCP check).
//
// Headless API (pure):
//   WaffleDRCView.toMessages(result, {doc, unit})     → Messages rows
//   WaffleDRCView.online({budget})                    → {update(doc, defs, rules, hint?) → {violations, mode, ms, dirty}}
//     An editor hint includes the current resolved board view. Standalone callers use the
//     same physical owner bounds in a synchronous board scan.
//   WaffleDRCView.signature(item)                     → change signature of an object
//   WaffleDRCView.retype(type)                        → add or drop one extra check's findings after its preference changes
//
// Waivers (drc-waivers.js, lazy): violations waived with the board (doc.drcWaivers) leave the
// markers and counts; Messages lists them in a collapsible "Waived (N)" group, reports keep them.
if (!globalThis.WaffleDRCOnline && typeof require === "function") require("./drc-online.js");
globalThis.WaffleDRCView = (() => {
  const C = globalThis.WaffleNavCommon;
  const R = () => globalThis.WaffleRules;
  const A = () => globalThis.Waffle;
  const onlineMode = {checkMode:"online"};
  const nativeExtras = ["netAntennae", "courtyard"];
  const extrasSelected = d => nativeExtras.some(type => R()?.checkSelected(d, type, onlineMode));
  const extrasFor = d => extrasSelected(d) ? globalThis.WaffleDRCFixes : undefined;
  const homeOpen = () => globalThis.WaffleStartPage?.isOpen?.() === true;
  const {create:online,signature,reachOf,pick,spliceNetWide,dragItems,isPourFinding} = globalThis.WaffleDRCOnline;
  const netWideSet = () => R()?.NET_WIDE || globalThis.WaffleDRCOnline.NET_WIDE;
  const NET_SKIP = new Set(["silkToSilk","silkToMask","componentHeight","componentClearance","dfaSpacing","modifiedPolygon","solderMaskSliver","fabricationTestpoint","assemblyTestpoint"]);
  const rulesOf = (doc, project) => R().stored(doc, project) || R().defaults();

  // ------------------------------------------------------------------ messages
  function measure(v, unit) {
    try {return globalThis.WaffleDRC?.message ? WaffleDRC.message(v, unit) : (R().types[v.type]?.title || v.type) + ": " + v.title;}
    catch {return v.title || v.type;}
  }
  // Plain words first for the most common newcomer message, then the Altium-style detail.
  function plain(v) {
    const m = v.type === "unrouted" && /^Net (.+) between (.+) and (.+)$/.exec(v.title || "");
    return m ? m[2] + " and " + m[3] + " are not connected (net " + m[1] + ") · " : "";
  }
  // Rules that passed collapse into one Info row; choosing it lists them (expanded: true).
  // Waived violations (doc.drcWaivers) collapse into a "Waived (N)" row; waivedOpen lists them.
  function toMessages(result, {doc, unit = "mm", expanded = false, waivedOpen = false} = {}) {
    const rows = [], time = new Date(), split = waivers(doc) ? WaffleDRCWaivers.apply(doc, result) : null, waived = split?.waived || [];
    if (split) result = split.result;
    for (const v of result.violations) rows.push({class:v.type === "unrouted" || v.warning ? "Warning" : "Error", source:(v.ruleSet ? v.ruleSet + " › " : "") + (v.ruleName || v.source || v.type), text:plain(v) + measure(v, unit),
      document:doc?.name || "", documentId:doc?.id, objectId:v.id || v.otherId || null, point:v.at || v.otherAt || null, time, drc:v});
    const passed = result.rules.filter(r => !r.count), rule = r => ({class:"Info", source:"Rule summary", text:(r.description || r.name) + ": " + (r.count ? r.count + " violation" + (r.count === 1 ? "" : "s") : "passed"),
      document:doc?.name || "", documentId:doc?.id, time});
    for (const r of result.rules) if (r.count) rows.push(rule(r));
    if (passed.length) {
      rows.push({class:"Info", source:"Rule summary", text:passed.length + " rule" + (passed.length === 1 ? "" : "s") + " passed" + (expanded ? " (click or Enter to hide the list)" : " (click or Enter to list them)"),
        document:doc?.name || "", documentId:doc?.id, time, ruleSummary:true});
      if (expanded) for (const r of passed) rows.push(rule(r));
    }
    rows.push({class:"Info", source:"DRC", text:"Design rule check: " + result.total + " violation" + (result.total === 1 ? "" : "s") + " · " + result.rules.length + " rules checked · " + result.stats.ms + " ms",
      document:doc?.name || "", documentId:doc?.id, time});
    if (waived.length) {
      rows.push({class:"Info", source:"Waived", text:(waivedOpen ? "▾ " : "▸ ") + "Waived (" + waived.length + ")" + (waivedOpen ? " · click or Enter to hide" : " · click or Enter to list them"),
        document:doc?.name || "", documentId:doc?.id, time, waivedSummary:true});
      if (waivedOpen) for (const {violation:v, waiver:w} of waived) rows.push({class:"Info", source:"Waived · " + (v.ruleName || v.type), text:"Waived · " + measure(v, unit) + (w.note ? " · " + w.note : ""),
        document:doc?.name || "", documentId:doc?.id, objectId:v.id || v.otherId || null, point:v.at || v.otherAt || null, time, drc:v, waiver:w.id});
    }
    for (const n of result.notes || []) rows.push({class:"Info", source:"DRC", text:n, document:doc?.name || "", documentId:doc?.id, time});
    return rows;
  }

  let waiverLoad = null;
  const waivers = doc => !!doc?.drcWaivers?.length && !!globalThis.WaffleDRCWaivers;
  // Length and Matched Lengths rules measure with WaffleLength (lazy): load it when the rules need it,
  // then check again from scratch so those results appear without a batch DRC first.
  let lengthLoad = null;
  function lengthModule(rules, scopeReadsLength, failed) {
    const L = globalThis.WaffleLazy;
    if (globalThis.WaffleLength || !L?.modules?.().includes("WaffleLength") ||
        !scopeReadsLength && !(rules?.list || []).some(r => r.type === "length" || r.type === "matchedLengths")) return false;
    lengthLoad ??= L.need("WaffleLength").then(() => {resetCheckDependencies(); schedule();}, failed).finally(() => {lengthLoad = null;});
    return true;
  }
  const unwaived = (doc, list) => waivers(doc) ? WaffleDRCWaivers.split(doc, list).active : list;
  function applyMarkerLists(d, list, pubActive = () => current(d)) {
    const split = waivers(d) ? WaffleDRCWaivers.split(d, list) : null;
    const id = d.id;
    shown.set(id, split ? split.active : list);
    if (split?.waived.length) waivedShown.set(id, split.waived.map(x => ({...x.violation, waived:x.waiver}))); else waivedShown.delete(id);
    const publication = () => markerPublications.get(id) === publication && pubActive();
    if (shown.get(id).some(v => v.type !== "unrouted" && (v.at || v.otherAt)) || waivedShown.has(id))
      markerPublications.set(id, publication);
    else markerPublications.delete(id);
  }
  // Markers for a board: active violations, plus its waived ones (drawn as quiet dashed markers).
  // online: the list is the board worker's online reply, which holds no shorts (its requests leave them out).
  function show(d, list, batch = false, online = false) {
    const state = stateFor(d), key = stamp(d), held = holdsBatch(state, key), shorts = boardShorts(d);
    // The findings without the board's shorts (rest): the worker's online reply is that already, the published
    // list brings back the rest kept with it, and any other list (a batch check's, which holds its own shorts)
    // is read for them. A publication after an edit then costs one copy of the list at most, not two passes.
    const kept = state.publishedRest;
    const rest = !shorts || online ? list : kept?.of === list ? kept.rest : list.filter(v => v.type !== "short");
    // (an online list carries the board's shorts as last found: the findings a reader holds after an edit)
    state.published = batch || !shorts ? list : state.shorts?.length ? rest.concat(state.shorts) : rest;
    state.publishedRest = shorts ? {of:state.published, rest} : null;
    state.publishedAt = key;
    if (!batch && state.poursAt !== key && needsPourCheck(d)) {
      if (!held) pending(d);
      // The findings wait for poured copper, so its check must be on its way. The view attaches (and plans
      // "drc") after the board opened, and nothing else plans pour clearance until the next edit.
      if (!S()?.pending?.("pour-drc", d) && !S()?.running?.("pour-drc")) S()?.plan?.("pour-drc");
      return;
    }
    // As poured copper, the findings wait for the shorts of this revision (shortsClient).
    if (!batch && shorts && state.shortsAt !== key) {
      if (!held) pending(d);
      if (!S()?.pending?.("drc-shorts", d) && !S()?.running?.("drc-shorts")) S()?.plan?.("drc-shorts");
      return;
    }
    const replacesBatch = held && list !== state.heldBatch;
    if (replacesBatch) state.heldBatch = null;
    state.readyAt = key;
    state.pendingAt = state.errorAt = null;
    // Poured copper verified against the Clearance rules (drc-pours.js), kept until the next verification, and
    // the whole board's shorts, from the editor's connectivity (a batch check's own, after it): the board worker
    // leaves Short-Circuit out.
    const pours = state.pours?.length && R().checkSelected(d,"clearance",onlineMode) ? state.pours : EMPTY;
    const found = shorts ? (state.shortsAt === key && state.shorts || EMPTY) : EMPTY;
    if (shorts) list = pours.length || found.length ? rest.concat(pours, found) : rest;
    else if (pours.length) list = list.concat(pours);
    applyMarkerLists(d, list, () => current(d));
    publish(d);
    offerFixes(shown.get(d.id));
    if (replacesBatch && host.doc() === d) {
      const inspector = globalThis.WaffleDRCInspector, inspected = inspector?.current();
      if (inspected && inspected === focused) {
        const pool = inspected.waived ? waivedShown.get(d.id) || EMPTY : shown.get(d.id);
        const replacement = inspector.relocate(inspected, pool);
        if (replacement) inspector.open(host, replacement);
        else inspector.close();
      }
    }
  }
  // The board worker evaluates the rules, so the editor thread no longer loads drc-fixes.js to check.
  // Its other half offers the fixes (the Fix button of a Messages row, the hover card), so it is loaded
  // here, without holding up the check, once there is a finding to fix.
  function offerFixes(list) {
    const L = globalThis.WaffleLazy;
    if (!list.length || globalThis.WaffleDRCFixes || !hosted() || !L?.modules?.().includes("WaffleDRCFixes")) return;
    L.need("WaffleDRCFixes").catch(() => {});
  }
  // The check store (checks.js): this board's active and waived online results, and the net-wide
  // ones from the last batch run. Conversion to the shared violation shape is lazy there.
  const adapters = new Map(), EMPTY = Object.freeze([]), netWide = new WeakMap();
  // A worker reply is a copy. Each finding the worker kept since its previous reply has the same
  // number, so the editor keeps its earlier copy and that copy's shared form above.
  const identities = new WeakMap();
  function adopt(d, checked, lists) {
    const held = identities.get(d), before = checked.worker != null && held?.worker === checked.worker ? held.byNumber : null, byNumber = new Map();
    const out = lists.map(([list, numbers]) => !list || !numbers ? list : list.map((v, k) => {
      const kept = before?.get(numbers[k]) ?? v;
      byNumber.set(numbers[k], kept);
      return kept;
    }));
    identities.set(d, {worker:checked.worker, mark:checked.mark, byNumber});
    return out;
  }
  // An online reply leaves out the findings of the reply the request named (have), which the editor
  // still holds by number: put them back, so every reader sees whole lists. Null when they are not
  // the ones held (the caller then asks for every finding).
  function whole(d, checked, have) {
    if (!checked.partial) return checked;
    const held = identities.get(d);
    if (!held || have == null || held.mark !== have || held.worker !== checked.worker) return null;
    let complete = true;
    const fill = (fresh, numbers) => {
      if (!fresh || !numbers) return fresh;
      let k = 0;
      const list = Array.from(numbers, n => held.byNumber.get(n) ?? fresh[k++]);
      if (k !== fresh.length || list.includes(undefined)) complete = false;
      return list;
    };
    const violations = fill(checked.violations, checked.serials), pours = fill(checked.pours, checked.pourSerials);
    return complete ? {...checked, violations, pours, partial:false} : null;
  }
  function clearPublished(id) {
    for (const source of ["drc", "drc-waived", "drc-net"]) globalThis.WaffleChecks?.clear?.(id, source);
  }
  function adapterFor(d) {
    const K = globalThis.WaffleChecks;
    let a = adapters.get(d.id);
    // An incremental check keeps the violation objects it did not re-check: their shared form is kept too,
    // so a publication converts what the edit changed.
    if (!a && K) {
      const held = new WeakMap();
      adapters.set(d.id, a = v => {
        if (!v || typeof v !== "object") return K.fromDRC(v, d.id);
        let x = held.get(v);
        if (x === undefined) held.set(v, x = K.fromDRC(v, d.id));
        return x;
      });
    }
    return a;
  }
  function publishNetWide(d, pending = false, a = adapterFor(d)) {
    const K = globalThis.WaffleChecks;
    if (!K || !a) return;
    // Net-wide results come from batch DRC when current, else incrementally updated net-wide findings (batch: false keeps batch-only waivers non-stale).
    const key = !pending && batchCurrent(d) ? last.result : null, held = netWide.get(d);
    if (key) {
      if (!held || held.key !== key || held.waivers !== d.drcWaivers) netWide.set(d, {key, waivers:d.drcWaivers, list:netWideOf(d)});
      K.publish(d.id, "drc-net", netWide.get(d).list, a, {batch:true});
    } else {
      netWide.delete(d);
      const inc = !pending && checks.get(d)?.netWide?.length ? unwaived(d, checks.get(d).netWide) : EMPTY;
      K.publish(d.id, "drc-net", inc, a, {batch:false});
    }
  }
  function publish(d, pending = false, unavailable = null) {
    const K = globalThis.WaffleChecks;
    if (!K) return;
    const a = adapterFor(d);
    K.publish(d.id, "drc", shown.get(d.id) || EMPTY, a, {pending, unavailable});
    K.publish(d.id, "drc-waived", waivedShown.get(d.id) || EMPTY, a);
    publishNetWide(d, pending, a);
  }

  // ------------------------------------------------------------------ UI state
  let host = null, enabled = true, budget = 30, last = null, manual = null;
  let checks = new WeakMap(), checkedProject, fixesLoad = null;
  const shown = new Map();      // docId → violations drawn as markers
  const waivedShown = new Map(); // docId → waived violations ({...violation, waived:waiver})
  const markerPublications = new Map(); // Render rows stay stable until the next publication.
  let hover = null;
  try {
    const s = JSON.parse(globalThis.localStorage?.getItem("atrium-online-drc") || "null");
    if (s) {enabled = s.enabled !== false; if (s.budget > 0) budget = s.budget;}
  } catch {}
  // A page checks in its board worker and nowhere else: when the worker cannot start, the check is
  // reported as unavailable and the next request tries to start it again. Headless callers (the CLI,
  // MCP, Node) have no page and use the engine in their own thread.
  const hosted = () => typeof window !== "undefined" && !!window.document;
  // Each board's worker mirror outlives check jobs and check-state resets. It stays warm while
  // Online DRC is on and the board is visible; otherwise its idle timer retires it.
  let sessions = new Map();
  function sessionFor(d) {
    let session = sessions.get(d);
    if (!session) {
      const project = checkedProject;
      sessions.set(d, session = {keep:() => sessions.get(d) === session && checkedProject === project &&
        enabled && !homeOpen() && visibleBoards().includes(d)});
    }
    return session;
  }
  function closeSessions(keep = () => false) {
    for (const [d, session] of sessions) if (!keep(d)) {sessions.delete(d); session.worker?.close();}
  }
  // A superseded job is cancelled, not terminated: the worker skips it if it has not started and
  // applies the edits queued behind it, so its mirror stays current.
  function stopJob(d, state = checks.get(d)) {
    if (state?.job) {state.job = null; sessions.get(d)?.worker?.cancel();}
  }
  // Both commands use this board's journal-backed mirror. A newer command cancels the
  // older request; a late reply cannot publish to a replacement board.
  function workerCheck(d, operation, options = {}, eligible = () => true) {
    const project = host.project(), state = stateFor(d), key = stamp(d);
    stopJob(d, state);
    const job = state.job = {operation,key};
    const still = () => state.job === job && checkedProject === project && checks.get(d) === state &&
      project.documents.includes(d) && key === stamp(d) && eligible();
    const run = async () => {
      const modules = ["WaffleLivePourClient","WaffleRules",
        ...(d.drcWaivers?.length ? ["WaffleDRCWaivers"] : [])].filter(name => !globalThis[name]);
      if (modules.length) await WaffleLazy.need(modules);
      const version = boardVersion(d), session = sessionFor(d);
      const liveEnc = (operation === "batch" || operation === "report") && !d.mcad?.enclosure?.text ? globalThis.WaffleMCADStep?.current?.(d) : null;
      if (liveEnc?.raw?.length && d.mcad?.enclosure) {
        const stored = d.mcad.enclosure;
        if (!stored.digest || !liveEnc.digest || stored.digest === liveEnc.digest) {
          const off = Array.isArray(stored.offset) ? stored.offset.map(v => +v || 0) : [0, 0, 0];
          const rz = Number.isFinite(+stored.rz) ? +stored.rz : 0;
          const lOff = liveEnc.offset || [0, 0, 0], lRz = liveEnc.rz || 0;
          if (lOff[0] !== off[0] || lOff[1] !== off[1] || lOff[2] !== off[2] || lRz !== rz) {
            globalThis.WaffleMCADStep.place(liveEnc, {offset: off, rz});
          }
        }
      }
      const encPayload = liveEnc?.tris?.length ? {name:liveEnc.name, digest:liveEnc.digest || "", offset:liveEnc.offset || [0, 0, 0], rz:liveEnc.rz || 0, tris:liveEnc.tris, bbox:liveEnc.bbox, gap:d.mcad?.enclosure?.gap} : null;
      const ask = have => WaffleLivePourClient.check(d,host.defs(),project,still,
        {operation,version,outer:boardOuter(version,key),budget,keep:session.keep,have,shorts:false,...(encPayload ? {enclosure:encPayload} : null),...options},session);
      const have = operation === "online" ? identities.get(d)?.mark : undefined, checked = await ask(have);
      return whole(d, checked, have) ?? ask();
    };
    return job.promise = run().finally(() => {if (state.job === job) state.job = null;});
  }
  function bindProject() {
    const project = host.project();
    if (project !== checkedProject) {
      closeSessions();
      cancelDragPreview();
      fixesLoad?.clear(); clearPublished(null);
      manual?.cancel?.();
      checkedProject = project; checks = new WeakMap(); shown.clear(); waivedShown.clear(); markerPublications.clear(); last = manual = null; focused = hover = null; adapters.clear();
    }
  }
  function stateFor(d) {
    bindProject();
    let state = checks.get(d);
    if (!state) {
      state = {engine:hosted() ? null : online({budget}), extra:null, version:null};
      checks.set(d, state); shown.delete(d.id); waivedShown.delete(d.id); markerPublications.delete(d.id); clearPublished(d.id);
    }
    return state;
  }
  function visibleBoards() {
    const active = host?.doc(), boards = active?.kind === "pcb" ? [active] : [];
    for (const pane of host?.panes?.() || []) {
      const d = host.docById?.(pane.docId);
      if (d?.kind === "pcb" && !boards.includes(d)) boards.push(d);
    }
    return boards;
  }
  function redrawBoard(d) {
    if (host.invalidateDocument) host.invalidateDocument(d.id); else host.invalidate();
  }
  // A publication after an edit that brings back the findings the board shows (the check keeps the objects of the
  // findings it did not replace: adopt) leaves its image as it is: the markers are drawn from those objects, and
  // the frame after the edit drew them already. Only a change of what is drawn asks for another frame.
  const sameList = (a, b) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  function restoreMarkerSnapshot(board, saved) {
    if (!saved) return;
    const id = board.id;
    if (saved.shown != null) shown.set(id, saved.shown); else shown.delete(id);
    if (saved.waived != null) waivedShown.set(id, saved.waived); else waivedShown.delete(id);
    if (saved.pub != null) markerPublications.set(id, saved.pub); else markerPublications.delete(id);
  }
  function updateWhileDragging(d, fn) {
    if (!(dragState?.doc === d && (dragState.active || dragState.saved))) { fn(); return false; }
    const transient = snapshotMarkers(d);
    if (dragState.saved) restoreMarkerSnapshot(d, dragState.saved);
    fn();
    dragState.saved = snapshotMarkers(d);
    restoreMarkerSnapshot(d, transient);
    return true;
  }
  function republish(d, list, online = false) {
    if (updateWhileDragging(d, () => show(d, list, false, online))) return;
    const active = shown.get(d.id), waived = waivedShown.get(d.id), publication = markerPublications.has(d.id), drawn = showing(d);
    show(d, list, false, online);
    // (Waived markers are copies made at each publication: any is drawn again.)
    if (!sameList(active, shown.get(d.id)) || waived || waivedShown.has(d.id) || publication !== markerPublications.has(d.id) || drawn !== showing(d)) redrawBoard(d);
  }
  const boardVersion = d => globalThis.WaffleUndoStore?.documentVersions?.(d, host.project(), true) ??
    globalThis.WaffleUndoStore?.verifiedDocumentVersions?.(d, host.project());
  // The journal's outer count moves with every change outside a board's items. Where the journal also
  // counts the records that only changed stored length-tuning meanders (meanders), those are left out:
  // only the tuning tool reads meander records, no rule does, so they do not repeat a whole-board pass.
  const outerOf = v => v.outer - (v.meanders || 0);
  const boardOuter = (v, fallback) => v ? [v.floor, outerOf(v), v.project, v.parameters, v.library, v.others].join("/") : fallback;
  function stamp(d) {
    const v = boardVersion(d);
    return v ? [v.floor, v.items, outerOf(v), v.project, v.parameters, v.library, v.pours, v.others].join("/") : host?.revision?.() ?? 0;
  }
  const current = d => !!d && checks.get(d)?.readyAt === stamp(d);
  const holdsBatch = (state, key) => !!state?.heldBatch && state.readyAt === key;
  // Dependency readiness invalidates check caches, but it does not change the authored board.
  function resetCheckDependencies() {
    const previous = checks;
    checks = new WeakMap();
    for (const d of host.project().documents) {
      const state = previous.get(d);
      if (!state?.heldBatch || !holdsBatch(state, stamp(d))) continue;
      state.engine?.reset();
      state.version = state.extra = state.errorAt = null;
      state.published = state.heldBatch;
      checks.set(d, state);
    }
  }
  const findCurrent = id => current(host?.docById?.(id) || visibleBoards().find(d => d.id === id));
  const batchCurrent = d => last?.doc === d && last.stamp === stamp(d);
  const needsPourCheck = d => R()?.checkSelected(d,"clearance",onlineMode) &&
    (d.pcbDrawing?.pours?.length || d.items.some(i => i.kind === "polygon"));
  // A board whose check is on its way keeps its previous findings until the new result publishes;
  // the check store marks them pending. Without a coming check they are withdrawn.
  const checkComing = d => manual?.doc === d || enabled && !homeOpen() && visibleBoards().includes(d);
  const showing = d => current(d) || !!d && (checks.get(d)?.netMarkersAt === stamp(d) || checks.get(d)?.pendingAt === stamp(d) && checks.get(d).errorAt !== stamp(d));
  function pending(d) {
    const state = stateFor(d), key = stamp(d);
    if (state.pendingAt === key) return;
    state.readyAt = state.errorAt = state.heldBatch = null;
    state.pendingAt = key;
    if (checkComing(d)) release(d); else withdraw(d);
    publish(d, true);
  }
  // Markers are not interactive until the board's result is current.
  function release(d) {
    const active = shown.get(d.id) || EMPTY, waived = waivedShown.get(d.id) || EMPTY;
    if (active.includes(focused) || waived.includes(focused)) focused = null;
    if (active.includes(hover) || waived.includes(hover)) hover = null;
    if (host.doc() === d && (active.length || waived.length)) globalThis.WaffleDRCMarkers?.clickedEmpty?.(host);
    return active.length || waived.length;
  }
  function withdraw(d) {
    const had = release(d);
    shown.delete(d.id); waivedShown.delete(d.id); markerPublications.delete(d.id);
    if (had) redrawBoard(d);
  }
  // Findings kept for a check that will no longer come (the board left the view, or a superseded
  // Manual DRC with Online DRC off) are withdrawn, as an edit without a coming check withdraws them.
  function settle(d) {
    const state = checks.get(d);
    if (state?.pendingAt == null || state.pendingAt !== stamp(d) || !shown.has(d.id) && !waivedShown.has(d.id) || checkComing(d)) return;
    withdraw(d);
    publish(d, true);
  }
  function status() {
    if (!host || homeOpen()) return null;
    const boards = visibleBoards(), failed = d => checks.get(d)?.errorAt === stamp(d);
    if (boards.some(d => manual?.doc === d || enabled && !current(d) && !failed(d))) return checkingText;
    if (boards.some(failed)) return "DRC unavailable";
    return null;
  }
  function unavailable(d, error) {
    const state = stateFor(d);
    state.errorAt = stamp(d);
    if (state.pendingAt === state.errorAt) withdraw(d);
    host.info?.(error.message);
    publish(d, true, String(error.message));
  }
  function needsCheck(d) {
    const s = stateFor(d), key = stamp(d);
    if (s.errorAt === key) return false;
    if (hosted()) return s.onlineAt !== key && !(manual?.doc === d && manual.stays()) && !(s.job?.operation === "online" && s.job.key === key);
    const a = s.version, b = boardVersion(d);
    // A batch that omitted an online check leaves the engine unseeded at the same document version.
    return s.engine.at() == null || !a || !b || a.seq < b.floor || a.seq > b.seq || a.items !== b.items || outerOf(a) !== outerOf(b) ||
      a.project !== b.project || a.parameters !== b.parameters || a.library !== b.library || a.pours !== b.pours || a.others !== b.others || s.engine.pending() ||
      s.extra?.F !== extrasFor(d) || s.waivers !== globalThis.WaffleDRCWaivers ||
      s.polygons !== globalThis.WafflePolygonPour || s.paths !== globalThis.WaffleReturnPath;
  }
  function save() {try {globalThis.localStorage?.setItem("atrium-online-drc", JSON.stringify({enabled, budget}));} catch {}}

  const checkingText = "Checking…";
  // A manual run can wait for scope data and derived copper. Only the latest
  // run for this authored board revision can seed the live engine or Messages.
  function run(ctx = {}) {
    const owner = host;
    if (!owner) return globalThis.WaffleNavHost ? ctx.info?.("Design Rule Check is unavailable.") :
      globalThis.WaffleEditorWorkflows?.checkDRC(ctx);
    bindProject();
    const project = owner.project();
    let d = owner.doc();
    if (d.kind !== "pcb") {
      const board = A()?.preferredDocument(project, "pcb", owner.currentId());
      if (!board) {owner.info("Open a PCB layout to run the design rule check."); return null;}
      owner.selectDocument(board.id); d = owner.doc();
    }
    const revision = owner.authoredRevision || owner.revision, authored = revision?.();
    const stays = () => host === owner && owner.project() === project && owner.doc() === d && revision?.() === authored;
    manual?.cancel?.();
    stopJob(d);
    const request = manual = {doc:d, stays};
    const active = () => manual === request && stays();
    const panel = () => globalThis.WaffleMessages;
    const showPanel = (messages, status, actions, focus = false, onActivate) => panel()?.show(
      {...owner.messageContext?.(), info:owner.info}, {title:"Design Rule Check · " + d.name +
        ((name) => name ? " · rule set " + name : "")(globalThis.WaffleRuleSets?.label(project, d)),
        group:"DRC", detail:true, messages, status, focus, preserve:!focus,
        rerun:() => run(ctx), rerunLabel:"Run DRC", rerunTitle:"Run the design rule check again",
        options:() => owner.act("rules"), optionsLabel:"Rules…", optionsTitle:"Open the design rules", actions, onActivate});
    const finish = (error = null) => {
      if (manual !== request) return null;
      manual = null;
      settle(d);
      if (stays()) {
        const status = error ? "Could not run Design Rule Check. " + error.message : "Run DRC to check this revision.";
        owner.info(status);
        if (error) unavailable(d, error);
        else publish(d, enabled);
        if (panel()?.detail() === "DRC") showPanel([], status);
      } else if (owner.project() === project && panel()?.detail() === "DRC") {
        showPanel([], "Run DRC to check this revision.");
      }
      if (!error && enabled && owner.project() === project && visibleBoards().includes(d)) schedule();
      return null;
    };
    pending(d);
    owner.info(checkingText);
    showPanel([], checkingText, [], true);
    const L = globalThis.WaffleLazy;
    const later = (wait, resume) => Promise.resolve(wait).then(() => active() ? resume() : finish(), finish);
    const options = {checkMode:ctx.checkMode, project};
    // The headless engine needs the rule modules the worker carries.
    const editorModules = () => ["WaffleViaStubs","WaffleDRCFixes"].filter(n => !globalThis[n] && L?.modules?.().includes(n));
    function complete() {
      if (!active()) return finish();
      // Record a just-opened or just-edited board first, as the check scheduler does: its stamp then
      // keeps one form for the whole run instead of changing from the editor revision to the journal version.
      const U = globalThis.WaffleUndoStore;
      if (!boardVersion(d)) U?.sync?.();
      const versionAtStart = stamp(d), state = stateFor(d), v = boardVersion(d);
      if (hosted()) {
        request.cancel = () => stopJob(d, state);
        return workerCheck(d,"batch",{checkMode:ctx.checkMode,seedOnline:enabled},active).then(publishResult,
          e => finish(e.cancelled ? null : e));
      }
      const rules = rulesOf(d, project), api = globalThis.WaffleDRC, prepared = api.prepare(rules, d);
      if (prepared) return later(prepared, complete);
      const entry = U?.changed?.(d), defs = owner.defs();
      try {
        let pours;
        const result = api.batch(d,defs,rules,{...options,connections:() => owner.connections(),onPours:rows => {pours=rows;}});
        globalThis.WaffleDRCFixes?.augment?.(result,d,defs,options);
        const local = state.engine.seed(d, defs, rules, result.violations, entry?.seq,
          boardOuter(v, entry && U.outer?.()), v?.library, v?.pours, project, {...options,seedOnline:enabled,journal:v ? U : null,summary:result.rules}, owner.boardGeometry?.(d), v?.floor);
        return publishResult({result,pours,list:extraChecks(d,local),seeded:state.engine.seeded()});
      } catch (error) {return finish(error);}
      function publishResult(checked) {
        const {result,seeded,wantsStore} = checked;
        if (!active()) return finish();
        // The authored board is unchanged, but its journal versions moved while the check ran (a just-opened
        // project settles its journal floor and library once): that result is stale, so check again.
        if (versionAtStart !== stamp(d)) {
          request.retries = (request.retries || 0) + 1;
          return request.retries > 2 ? finish() : complete();
        }
        let [list, pours] = adopt(d, checked, [[checked.list, checked.serials], [checked.pours, checked.pourSerials]]);
        manual = null;
        last = {doc:d, result, stamp:versionAtStart, options};
        state.pours = pours;
        state.poursAt = R().checkSelected(d,"clearance",options) ? stamp(d) : null;
        // (the batch check's shorts are the whole board's: the markers show them until the next edit)
        if (boardShorts(d)) {state.shorts = result.violations.filter(v => v.type === "short"); state.shortsAt = versionAtStart; list = list.filter(v => v.type !== "short").concat(state.shorts);}
        state.onlineAt = seeded ? versionAtStart : null;
        state.wantsStore = wantsStore;
        state.netWide = (result.violations || []).filter(x => netWideSet().has(x.type));
        state.netIndex = R().itemNetIndex?.(d) ?? state.netIndex;
        state.version = v; state.waivers = globalThis.WaffleDRCWaivers;
        state.polygons = globalThis.WafflePolygonPour; state.paths = globalThis.WaffleReturnPath;
        state.heldBatch = result.complete !== false && !seeded ? list : null;
        show(d, list, true);
        if (result.complete === false) unavailable(d, Error("Design Rule Check is incomplete."));
        if (enabled && (hosted() ? !seeded : state.engine.at()==null)) schedule();
        else if (enabled && wantsStore) S()?.plan?.("drc-certs");
        owner.invalidate();
        let expanded = false, unit = owner.units();
        const messages = () => toMessages(result, {doc:d, unit, expanded, waivedOpen});
        const activate = m => {
          if (!batchCurrent(d)) return false;
          if (m?.ruleSummary) expanded = !expanded;
          else if (m?.waivedSummary) waivedOpen = !waivedOpen;
          else return false;
          panel()?.update("DRC", messages(), {animate:false});
          return true;
        };
        const view = () => showPanel(messages(), result.complete === false ? "Design Rule Check is incomplete." : null, [
          {label:"Units: " + unit, run:() => {unit = unit === "mm" ? "mil" : "mm"; R().units.remember(unit); view();}},
          {label:"Locate other object", enabled:m => batchCurrent(d) && !!m?.drc?.id && !!m.drc.otherId && m.drc.id !== m.drc.otherId,
            run:m => {if (batchCurrent(d)) panel()?.locate({...m, objectId:m.drc.otherId, point:m.drc.otherAt}, true);}},
          {label:"Report…", title:"Export an HTML report", run:() => {if (batchCurrent(d)) return report(d, result, unit);}}
        ], false, activate);
        last.view = view;
        if (panel()?.detail() === "DRC") view();
        const total = waivers(d) ? WaffleDRCWaivers.apply(d, result).result.total : result.total;
        if (result.complete === false) owner.info(d.name + ": Design Rule Check is incomplete.");
        else {
          owner.info(d.name + ": " + (total ? total + " rule violation" + (total === 1 ? "" : "s") : "no rule violations") + " · " + result.stats.ms + " ms");
          C.toast(total ? "DRC: " + total + " violation" + (total === 1 ? "" : "s") : "DRC passed · 0 violations", {kind:total ? "warn" : "ok"});
        }
        globalThis.WaffleMacros?.recordCurrent("butter.macros.check-design-rules", {}, {total, complete:result.complete}, "read");
        return result;
      }
    }
    function prepare() {
      const copper = globalThis.WafflePolygonPour?.live?.prepare?.(d, owner.defs());
      return copper ? later(copper, complete) : complete();
    }
    const read = () => hosted() && globalThis.WafflePolygonPour?.live?.readStored ? WafflePolygonPour.live.readStored(d,prepare) : prepare();
    const missing = ["WaffleMessages", "WaffleDRC", "WaffleRuleSets", ...(d.drcWaivers?.length ? ["WaffleDRCWaivers"] : [])]
      .filter(n => !globalThis[n] && L?.modules?.().includes(n)).concat(hosted() ? [] : editorModules());
    return missing.length ? later(L.need(missing), () => {showPanel([], checkingText, [], true); return read();}) : read();
  }
  async function report(d, result, unit) {
    // Waived violations stay in the report, in their own section marked waived.
    const split = waivers(d) ? WaffleDRCWaivers.apply(d, result) : null;
    let html = WaffleDRC.report(split ? split.result : result, {board:d.name, project:host.project().name, unit, rules:R().effective?.(d, host.project()), ruleSet:globalThis.WaffleRuleSets?.label(host.project(), d) || ""});
    if (split?.waived.length) html = html.replace("</body></html>", WaffleDRCWaivers.reportSection(split.waived, unit) + "</body></html>");
    try {const saved = await host.exportFile((d.name || "Board").replace(/[\\/:*?"<>|]/g, "-") + " DRC.html", html); if (saved !== false) host.info("Design rule check report exported");}
    catch (e) {host.info(e.message);}
  }
  let focused = null, waivedOpen = false;

  // Online DRC after edits: a client of the one check scheduler (checks.js). A large edit's check
  // continues in idle slices (engine.update mode "partial"), and a newer edit abandons it.
  const S = () => globalThis.WaffleChecks?.scheduler;
  function schedule() {S()?.plan?.("drc");}
  function cancelChecks() {
    for (const d of checkedProject?.documents || []) if (manual?.doc !== d) stopJob(d);
    fixesLoad?.clear(); S()?.cancel?.("drc");
  }
  function client(h) {
    globalThis.WaffleChecks?.attach?.(h);
    // The first check of a board records the journal first (unrecorded "sync"): checked against the
    // journal's versions, the first edit after opening is incremental (unrecorded, it was a full check).
    S()?.client?.({id:"drc", key:d => "online-drc:" + d.id, unrecorded:"sync",
      // A cold board waits for idle. A committed journal edit can reach the worker before the next paint.
      dispatch:phase => hosted() && phase === "rules" && !globalThis.WaffleUndoStore?.unrecorded?.(),
      // The edit's live pour preview goes first. Receiving a check reply (a copy of every finding, then the
      // markers) takes editor time, so the request leaves in the rules phase, after the tile patch painted.
      yields:() => !!globalThis.WafflePolygonPour?.tiles?.previewing,
      phase:d => (hosted() ? stateFor(d).onlineAt : stateFor(d).engine.at()) == null ? "idle" : "rules",
      delay:() => globalThis.WafflePower?.efficient?.() ? (globalThis.WafflePower.delay?.(150) ?? 300) : 0,
      enabled:() => enabled, docs:() => visibleBoards(), due:d => needsCheck(d),
      onDocument:bindProject,
      *start(d, slice) {
        if (hosted()) return yield check(slice,d,true);
        const work = {};
        try {
          for (;;) {
            const r = check(slice, d, true, work);
            if (r?.mode === "connectivity") {yield r.wait ? S().WAIT : undefined; continue;}
            if (r?.mode !== "partial") return r;
            yield;
          }
        } finally {work.connections?.return();}
      }});
    if (!hosted()) pourClient();
    else shortsClient();
    certsClient();
  }
  // Poured copper against the Clearance rules (drc-pours.js), lazily in idle slices after a refill or
  // a rule change, in short steps (drc-pours.js). Outputs verify it again before they are made.
  // The board worker checks it with the online rules; a headless caller checks it on its own.
  function pourClient() {
    S()?.client?.({id:"pour-drc", key:d => "pour-drc:" + d.id, phase:() => "idle", unrecorded:"sync",
      delay:() => globalThis.WafflePower?.efficient?.() ? 2000 : 300,
      enabled:() => enabled, docs:() => visibleBoards(),
      due:d => {
        if (!d.pcbDrawing?.pours?.length && !d.items.some(i => i.kind === "polygon")) return false;
        if (!globalThis.WaffleDRCPours || !R()) {
          const L = globalThis.WaffleLazy;
          if (!poursLoad && L?.modules?.().includes("WaffleRules")) poursLoad = L.need("WaffleRules").then(() => S()?.plan?.("pour-drc", {now:true}), () => {});
          return false;
        }
        return needsPourCheck(d) && stateFor(d).poursAt !== stamp(d);
      },
      start(d) {
        // One session per board (drc-pours.js session()): from the undo journal's change summary since
        // its last completed run, it re-checks what the edit and the refill changed.
        const revision = stamp(d), project = host.project(), first = stateFor(d), U = globalThis.WaffleUndoStore, v = boardVersion(d);
        const session = WaffleDRCPours.session ? (first.poursSession ??= WaffleDRCPours.session()) : null;
        const it = WaffleDRCOnline.pourSteps(session,d,host.defs(),rulesOf(d,project),project,v,v ? U : null);
        return (function* () {
          let r = it.next();
          while (!r.done) {yield; r = it.next();}
          const state = stateFor(d);
          if (revision !== stamp(d)) return r.value;
          if (r.value.pending) {S()?.plan?.("drc"); return r.value;}
          state.poursAt = revision; state.pours = r.value.violations;
          if (state.publishedAt === stamp(d) && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
          return r.value;
        })();
      }});
  }
  // Online Short-Circuit in the editor: the board worker leaves it out (its requests say shorts: false),
  // and the findings come from the editor's connectivity of the whole board (connectivity-live.js, the
  // graph the ratsnest keeps), brought up to date in slices after each edit: a short is one pair of nets
  // on one island, which a check of the objects near an edit cannot tell.
  const boardShorts = d => hosted() && !!R()?.checkSelected?.(d, "short", onlineMode);
  let shortsLoad = null;
  function shortsClient() {
    S()?.client?.({id:"drc-shorts", key:d => "drc-shorts:" + d.id, phase:() => "rules", unrecorded:"sync",
      enabled:() => enabled, docs:() => visibleBoards(),
      due:d => {
        if (!R() || !boardShorts(d) || stateFor(d).shortsAt === stamp(d)) return false;
        if (globalThis.WaffleConnectivityLive) return true;
        const L = globalThis.WaffleLazy;
        if (!shortsLoad && L?.modules?.().includes("WaffleConnectivityLive"))
          shortsLoad = L.need("WaffleConnectivityLive").then(() => {shortsLoad = null; S()?.plan?.("drc-shorts", {now:true});}, error => {shortsLoad = null; unavailable(d, error);});
        return false;
      },
      *start(d) {
        const revision = stamp(d), project = host.project(), defs = host.defs(), U = globalThis.WaffleUndoStore, live = globalThis.WaffleConnectivityLive;
        let work = live.stages(d, defs, U, undefined, {project}), r;
        try {
          for (r = work.next(); !r.done; r = work.next()) yield r.value ? S().WAIT : undefined;
          // (the ratsnest took the shared graph during a yield: this board's own pass)
          if (!r.value) {work = live.stages(d, defs, U, new WeakMap(), {project}); for (r = work.next(); !r.done; r = work.next()) yield r.value ? S().WAIT : undefined;}
        } finally {work.return();}
        if (revision !== stamp(d) || !r.value) return null;
        const state = stateFor(d);
        state.shorts = R().shortFindings(d, defs, rulesOf(d, project), r.value, {project});
        state.shortsAt = revision;
        if (state.publishedAt === revision && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
        return state.shorts;
      }});
  }
  // The certificate store for Clearance (drc-certs.js), built in idle slices once a board is checked
  // and again after anything that dropped it (a full check, a rule change beyond its band).
  function certsClient() {
    S()?.client?.({id:"drc-certs", key:d => "drc-certs:" + d.id, phase:() => "idle", unrecorded:"sync",
      delay:() => globalThis.WafflePower?.efficient?.() ? 3000 : 400,
      enabled:() => enabled, docs:() => visibleBoards(), due:d => hosted() ? current(d) && stateFor(d).wantsStore && !stateFor(d).job && !manual : stateFor(d).engine.wantsStore(),
      *start(d) {
        const state = stateFor(d);
        if (!hosted()) return yield* state.engine.buildStore(() => certsStamp(d));
        state.wantsStore = false;
        return yield workerCheck(d,"certificates",{},() => enabled && current(d)).catch(() => null);
      }});
  }
  function certsStamp(d) {
    const v = boardVersion(d);
    return v ? [v.floor, v.items, outerOf(v), v.project, v.library, v.others].join("/") : null;
  }
  let poursLoad = null;
  // Diagnostics are owned by the online check. The marker renderer can remain cold, even if the
  // board has no other findings. Resume only the checks that still belong to the displayed project.
  function waitForNativeExtras(d, lazy) {
    if (globalThis.WaffleDRCFixes || !extrasSelected(d) || !lazy?.modules?.().includes("WaffleDRCFixes")) return false;
    if (!fixesLoad) {
      const waiting = fixesLoad = new Map();
      const finish = error => {
        fixesLoad = null;
        if (!enabled || homeOpen()) return;
        const panes = visibleBoards(), p = host.project();
        for (const [board, owner] of waiting) {
          if (owner.host !== host || owner.project !== p || !panes.includes(board) || !extrasSelected(board)) continue;
          if (error) {if (owner.stamp === stamp(board)) unavailable(board, error); continue;}
          if (needsCheck(board)) S()?.queue?.("drc", board, "idle");
        }
      };
      lazy.need("WaffleDRCFixes").then(() => finish(), finish);
    }
    fixesLoad.set(d, {host, project:host.project(), stamp:stamp(d)});
    return true;
  }
  let rulesLoad = null;
  const geometryLoads = new WeakSet();
  function prepareGeometry(d) {
    const owner=host, project=host.project(), revision=stamp(d);
    if (!owner.prepareBoardGeometry || owner.drag?.()?.before || geometryLoads.has(d)) return;
    const request=owner.prepareBoardGeometry(d);
    geometryLoads.add(d);
    Promise.resolve(request).then(view => {
      geometryLoads.delete(d);
      if (view && host===owner && enabled && !homeOpen() && project===host.project() && visibleBoards().includes(d))
        S()?.queue?.("drc", d, "idle");
    }, error => {
      geometryLoads.delete(d);
      if (host===owner && project===host.project() && visibleBoards().includes(d) && revision===stamp(d)) unavailable(d, error);
    });
  }
  // deadline (optional, an idle deadline): a large edit is re-checked in parts, one idle slice at a
  // time (engine.update: mode "partial"); the markers and counts change once every part is done.
  function check(deadline, d, scheduled = false, work) {
    if (!enabled || homeOpen()) return null;
    const boards = visibleBoards();
    if (d === undefined) d = boards[0];
    if (d?.kind !== "pcb" || !boards.includes(d)) return null;
    const state = stateFor(d), engine = state.engine;
    if (manual?.doc === d && manual.stays()) return null;
    const key = stamp(d), reportFailure = error => {if (checks.get(d) === state && key === stamp(d) && visibleBoards().includes(d)) unavailable(d, error);};
    if (!holdsBatch(state, key) && (!current(d) || needsCheck(d))) pending(d);
    if (hosted()) {
      if (state.job?.operation === "online" && state.job.key === key) return state.job.promise;
      if (state.onlineAt === key) return scheduled ? null : {mode:"none",violations:state.published,complete:state.errorAt !== key,dirty:0,ms:0};
      const running = workerCheck(d,"online",{checkPours:state.poursAt !== key},
        () => enabled && !homeOpen() && visibleBoards().includes(d) && manual?.doc !== d);
      return state.job.promise = running.then(checked => {
        if (checks.get(d) !== state || stamp(d) !== key || !enabled || manual?.doc === d || !visibleBoards().includes(d)) return null;
        const [violations, pours] = adopt(d, checked, [[checked.violations, checked.serials], [checked.pours, checked.pourSerials]]);
        state.onlineAt = key; state.wantsStore = checked.wantsStore;
        if (checked.netWide !== undefined) state.netWide = checked.netWide;
        if (R()?.itemNetIndex) state.netIndex = R().itemNetIndex(d);
        if (pours) state.pours = pours;
        state.poursAt = key;
        if (checked.complete || !holdsBatch(state,key)) republish(d,violations,true);
        else if (!(dragState?.doc === d && dragState.active)) redrawBoard(d);
        if (!checked.complete) unavailable(d, Error("Online Design Rule Check is incomplete."));
        refreshMessages(d);
        if (checked.wantsStore) S()?.plan?.("drc-certs");
        return checked;
      }, e => {
        if (!e.cancelled) reportFailure(e);
        else if (checks.get(d) === state && enabled && !homeOpen() && visibleBoards().includes(d) && needsCheck(d)) schedule();
        return null;
      });
    }
    if (!R()) {
      if (!rulesLoad && globalThis.WaffleLazy?.need) {
        rulesLoad = WaffleLazy.need("WaffleRules").then(() => { rulesLoad = null; if (R()) schedule(); }, e => {rulesLoad = null; reportFailure(e);});
      }
      return null;
    }
    // A waiver that no longer holds is never removed here: it turns stale and the violation shows again
    // (DRC Waivers… and Problems list it for review).
    const pruned = false;
    let r;
    // The journal position of this check. The engine reads the edits since its last pass from the journal
    // itself (shared.journal, through the change summary); the items named here go to the extra checks.
    const U = globalThis.WaffleUndoStore, from = engine.at();
    const ch = deadline && U?.recordedChanges ? U.recordedChanges(d, from, 8192) : U?.changed?.(d, from, 8192);
    const version = boardVersion(d);
    const outer = boardOuter(version, ch?.seq != null ? U.outer?.() : undefined);
    const rules = rulesOf(d, host.project());
    const L=globalThis.WaffleLazy;
    if (!globalThis.WaffleDesignQuery && L?.needsRuleQuery?.(rules,"pcb")) {
      if (!rulesLoad) rulesLoad=L.need("WaffleDesignQuery").then(()=>{rulesLoad=null;schedule();},e=>{rulesLoad=null;reportFailure(e);});
      return null;
    }
    // The optional modules these rules are checked with (the board worker has them all).
    if (rulesLoad) return null;
    const ruleModules = globalThis.WaffleDRC?.prepare?.(rules);
    if (ruleModules) {
      rulesLoad = ruleModules.then(() => {rulesLoad = null; resetCheckDependencies(); schedule();}, e => {rulesLoad = null; reportFailure(e);});
      return null;
    }
    // An empty board still validates its rules and clears previously published findings.
    const readsGeometry = host.hasBoardArtwork?.(d) !== false;
    const wantsLegend = readsGeometry && (!rules.list || rules.list.some(r => r.enabled !== false &&
      (r.type === "silkToMask" || r.type === "boardOutlineClearance" && r.includeOverlay)));
    if (wantsLegend && L?.need) {
      const modules = ["WaffleMaskOpenings", "WafflePCBTextRich", "WaffleDesignators"].filter(n => !globalThis[n]);
      if (modules.length) {
        if (!rulesLoad) rulesLoad = L.need(modules).then(() => {rulesLoad = null; resetCheckDependencies(); schedule();},
          e => {rulesLoad = null; reportFailure(e);});
        return null;
      }
    }
    if (d.drcWaivers?.length && !globalThis.WaffleDRCWaivers && L?.modules?.().includes("WaffleDRCWaivers")) {
      if (!waiverLoad) waiverLoad = L.need("WaffleDRCWaivers").then(() => {waiverLoad = null; schedule();},
        error => {waiverLoad = null; reportFailure(error);});
      return null;
    }
    if (waitForNativeExtras(d, L)) return null;
    if (lengthModule(rules, engine.readsLength(), reportFailure)) return null;
    try {
      const geometry = readsGeometry ? host.boardGeometry?.(d) : null;
      if (readsGeometry && host.boardGeometry && !geometry) {prepareGeometry(d); return null;}
      const shared={from,to:ch?.seq,ids:ch?.ids,items:ch?.items,outer,library:version?.library,pours:version?.pours,
        floor:version?.floor,project:host.project(),journal:version?U:null,geometry};
      const defs = host.defs(), live = globalThis.WaffleConnectivityLive;
      if (work?.key != null && work.key !== key) return null;
      // A cold board may reach Online DRC before the ratsnest has a finished graph. Let the
      // scheduler advance that graph independently, without drawing it or blocking the rules pass.
      if (work && live?.stages && version && from == null && R().checkSelected(d, "short", onlineMode)) {
        if (work.key == null) {
          work.key = key;
          work.compiled = R().compiled(d, {rules, defs, project:shared.project});
          if (work.compiled.byType.short.length) work.connections = live.stages(d, defs, U);
        }
        if (work.connections) {
          const step = work.connections.next();
          if (!step.done) {
            work.yielded ||= !!step.value || deadline.expired();
            return {mode:"connectivity", wait:!!step.value};
          }
          if (!step.value) {
            // A visible ratsnest may have taken over the shared graph during a yield.
            work.connections = live.stages(d, defs, U, new WeakMap());
            work.yielded = true;
            return {mode:"connectivity", wait:true};
          }
          work.connections = null;
          work.result = step.value;
          if (work.yielded || deadline.expired()) return {mode:"connectivity", wait:true};
        }
        shared.compiled = work.compiled;
        shared.connections = work.result;
      }
      r = engine.update(d,defs,rules,shared,deadline && {timeRemaining:() => deadline.timeRemaining()});
      geometry?.assertCurrent();
    } catch (e) {
      if(e.code!=="STALE_GEOMETRY")reportFailure(e);
      return null;
    }
    if (engine.readsLength() && lengthModule(rules, true, reportFailure)) return null;
    if (r.mode === "partial") {
      if (!scheduled) S()?.queue?.("drc", d, "idle");
      return r;
    }
    if (engine.wantsStore?.()) S()?.plan?.("drc-certs");
    // Pour-only rule results can change while the authored nets and components used by the extras stay current.
    const hint = ch?.ids && ch.seq != null ? {from, to:ch.seq, ids:ch.ids, items:ch.items, outer} : null;
    const x = state.extra, F = extrasFor(d);
    const reuse = !pruned && !hint?.ids.size && outer != null && x?.outer === outer && x.F === F &&
      (r.mode === "copper" || r.mode === "none" && x.list === r.violations);
    let list;
    // The extras read the journal from where their last update ended, so a pass that leaves them out needs no word to them.
    if (reuse) list = x.list === r.violations ? x.out : r.violations.concat(x.out.filter(v => nativeExtras.includes(v.type)));
    else list = extraChecks(d, r.violations, U && {store:U, project:host.project(), settle:false});
    state.extra = outer != null ? {list:r.violations, outer, F, out:list} : null;
    if (r.netWide !== undefined) state.netWide = r.netWide;
    if (R()?.itemNetIndex) state.netIndex = R().itemNetIndex(d);
    state.version = version; state.waivers = globalThis.WaffleDRCWaivers;
    state.polygons = globalThis.WafflePolygonPour; state.paths = globalThis.WaffleReturnPath;
    if (r.complete !== false || !holdsBatch(state, key)) show(d, list);
    if (r.complete === false) unavailable(d, Error("Online Design Rule Check is incomplete."));
    if (r.mode !== "none" || !reuse) {redrawBoard(d); refreshMessages(d);}
    return r;
  }
  // An extra check chosen or dropped outside the board (Preferences › Design Checks › Missing Courtyard):
  // only that type's findings change. The published results (online, or the last batch run with online
  // DRC off) keep everything else and nothing else is checked again; the batch result's Messages and
  // report follow. A check still on its way reads the preference itself.
  function retype(type) {
    if (!host || !nativeExtras.includes(type)) return;
    const F = globalThis.WaffleDRCFixes, L = globalThis.WaffleLazy;
    const boards = host.project().documents.filter(d => d?.kind === "pcb" && (checks.get(d)?.published || checks.get(d)?.job || batchCurrent(d)));
    if (!boards.length) return;
    if (!F) {
      if (L?.modules?.().includes("WaffleDRCFixes")) L.need("WaffleDRCFixes").then(() => retype(type), () => {});
      return;
    }
    const defs = host.defs(), inspector = globalThis.WaffleDRCInspector;
    function apply(d, found) {
      const findings = () => found ??= F.checks(d, defs, [type]);
      const swap = (list, on) => {
        const kept = list.filter(v => v.type !== type);
        return on ? kept.concat(findings()) : kept;
      };
      const state = checks.get(d), key = stamp(d);
      if (state?.published && state.publishedAt === key) {
        const on = R().checkSelected(d, type, onlineMode), list = swap(state.published, on);
        if (state.extra) state.extra = {...state.extra, F:extrasFor(d), out:state.extra.out === state.published ? list : swap(state.extra.out, on)};
        if (!on) {
          if (focused?.type === type) focused = null;
          if (hover?.type === type) hover = null;
          if (inspector?.current?.()?.type === type) inspector.close?.();
        }
        if (current(d)) {
          if (holdsBatch(state, key)) state.heldBatch = list;
          show(d, list, true);
        } else {state.published = list;}
      }
      if (batchCurrent(d)) {
        const r = last.result, options = last.options || {}, id = "atrium-" + type;
        const dropped = r.rules.filter(x => x.id === id);
        r.rules = r.rules.filter(x => x.id !== id);
        r.violations = r.violations.filter(v => v.type !== type);
        r.total -= dropped.reduce((n, x) => n + (x.count || 0), 0);
        if (R().checkSelected(d, type, options)) F.augment(r, d, defs, {...options, types:[type]}, findings());
        refreshMessages(d);
      }
      redrawBoard(d);
    }
    for (const d of boards) {
      if (!hosted()) {apply(d); continue;}
      const state = stateFor(d), key = stamp(d), ticket = state.preference = {};
      const still = () => state.preference === ticket && checks.get(d) === state && stamp(d) === key;
      // A run already in flight can have captured the previous preference.
      // Apply the new selection to its published result as soon as it finishes.
      Promise.resolve(state.job?.promise).catch(() => {}).then(async () => {
        if (!still()) return;
        const on = R().checkSelected(d,type,onlineMode) || (batchCurrent(d) && R().checkSelected(d,type,last.options));
        const findings = on ? (await workerCheck(d,"extra",{extra:type},still)).findings : [];
        if (still()) apply(d,findings);
      }).catch(error => {
        if (!error.cancelled && still()) unavailable(d,error);
      });
    }
    host.invalidate?.();
  }
  function refreshMessages(d) {
    const M = globalThis.WaffleMessages;
    if (!M?.isOpen() || M.detail() !== "DRC" || last?.doc !== d) return;
    if (batchCurrent(d)) last.view?.();
  }
  function invalidateResults() {
    const visible = new Set(visibleBoards()), boards = new Map([...visible].map(d => [d.id, d]));
    for (const d of host.project().documents) if (adapters.has(d.id)) boards.set(d.id, d);
    for (const id of adapters.keys()) if (!boards.has(id)) {
      adapters.delete(id); shown.delete(id); waivedShown.delete(id); markerPublications.delete(id); clearPublished(id);
    }
    for (const d of boards.values()) if (!current(d) && (shown.has(d.id) || enabled && visible.has(d))) pending(d);
    for (const d of checkedProject?.documents || []) {
      const state = checks.get(d), job = state?.job;
      if (job && (job.key !== stamp(d) || job.operation === "online" && !visible.has(d))) stopJob(d, state);
    }
    // A board that left the view keeps its mirror only until its idle timer runs out.
    // A board that left the view keeps its mirror only until its idle timer runs out; a board that
    // left the project closes it.
    const documents = new Set(host.project().documents);
    for (const [d, session] of sessions) {
      if (!documents.has(d)) {sessions.delete(d); session.worker?.close();}
      else if (!visible.has(d)) session.worker?.idle();
    }
    const superseded = !!manual && !manual.stays(), stale = !!last && !batchCurrent(last.doc);
    if (superseded) {manual.cancel?.(); manual = null; if (enabled) schedule();}
    for (const d of boards.values()) settle(d);
    if (stale) last = null;
    const M = globalThis.WaffleMessages;
    if ((superseded || stale) && M?.detail() === "DRC" && !manual) M.show(host.messageContext(), {group:"DRC", detail:true, focus:false, preserve:true,
      status:"Run DRC to check this revision.", rerun:() => host.act("drc"), rerunLabel:"Run DRC"});
  }
  // After a waiver is added or removed: markers, counts and Messages from the current results.
  function refresh() {
    if (!host) return;
    for (const d of visibleBoards()) {
      const state = stateFor(d);
      if (!current(d)) continue;
      show(d, state.published);
      state.waivers = globalThis.WaffleDRCWaivers;
      refreshMessages(d);
    }
    host.invalidate();
  }
  // Net antennae and missing courtyards (drc-fixes.js) are re-checked with every online pass.
  // journal: the undo journal the extras read what changed from; without one everything is checked again.
  function extraChecks(d, list, journal) {
    const F = extrasFor(d);
    if (!F?.online) return list;
    const state = stateFor(d);
    if (F.extras && state.extrasF !== F) {state.extrasF = F; state.extras = F.extras();}
    return F.online(d, host.defs(), list, state.extras, journal).filter(v=>R().checkSelected(d,v.type,onlineMode));
  }
  function netWideOf(d) {return batchCurrent(d) ? unwaived(d, (last.result.violations || []).filter(x => netWideSet().has(x.type))) : [];}
  function setEnabled(on) {
    enabled = !!on; save(); C.setChecked("drc-online", enabled);
    if (enabled) {cancelChecks(); checks = new WeakMap(); invalidateResults(); schedule();}
    else {
      cancelDragPreview();
      cancelChecks(); closeSessions(d => manual?.doc === d);
      for (const d of visibleBoards()) {
        if (batchCurrent(d)) continue;
        shown.delete(d.id); waivedShown.delete(d.id); markerPublications.delete(d.id);
        publish(d);
      }
      host?.invalidate();
    }
    host?.info(enabled ? "Online DRC on: edits are re-checked as you work (budget " + budget + " ms)." : "Online DRC off. Tools → Run Design Rule Check still runs the batch checks.");
  }
  // ------------------------------------------------------------------ pre-commit drag preview
  const PREVIEW_SETTLE_MS = 120;
  let dragState = null, sensorUnsub = null;
  const previewDragItems = (d, board) => dragItems(d, board, host?.selection?.());
  function clearPreviewTimer() {
    if (dragState?.timer) { clearTimeout(dragState.timer); dragState.timer = 0; }
  }
  function snapshotMarkers(doc) {
    const id = doc.id;
    return {
      shown: shown.has(id) ? shown.get(id) : null,
      waived: waivedShown.has(id) ? waivedShown.get(id) : null,
      pub: markerPublications.has(id) ? markerPublications.get(id) : null
    };
  }
  function syncDragItems(ds, d, board) {
    if (!ds || !d) return;
    const items = previewDragItems(d, board), defs = host.defs(), state = stateFor(board);
    const engineBoxes = state.engine?.extents?.();
    const dx = d.lastDelta && !d.slide && Array.isArray(d.lastDelta) ? d.lastDelta[0] : 0;
    const dy = d.lastDelta && !d.slide && Array.isArray(d.lastDelta) ? d.lastDelta[1] : 0;
    for (const i of items) {
      if (!i?.id || ds.baseDragIds.has(i.id)) continue;
      ds.baseDragIds.add(i.id);
      ds.dragIds.add(i.id);
      if (!ds.oldBoxes.has(i.id)) {
        let b = engineBoxes?.get?.(i.id);
        if (!b) {
          b = WaffleDRCOnline.extent(i, board, defs);
          if (b && (dx || dy) && d.before && d.translation) b = [b[0] - dx, b[1] - dy, b[2] - dx, b[3] - dy];
        }
        if (b) ds.oldBoxes.set(i.id, b);
      }
    }
  }
  function applyTransientMarkers(board, violations) {
    if (!dragState || dragState.doc !== board) return;
    dragState.saved ??= snapshotMarkers(board);
    dragState.active = true;
    applyMarkerLists(board, violations, () => dragState?.doc === board);
    redrawBoard(board);
  }
  function clearTransientViolations() {
    if (!dragState?.active || !dragState.saved) return;
    dragState.active = false;
    const {doc: board, saved, baseDragIds} = dragState, id = board.id;
    dragState.dragIds = new Set(baseDragIds);
    if (saved.shown && baseDragIds?.size) {
      const rest = saved.shown.filter(v => isPourFinding(v) || (!baseDragIds.has(v.id) && !baseDragIds.has(v.otherId)));
      shown.set(id, rest);
      if (saved.waived) waivedShown.set(id, saved.waived); else waivedShown.delete(id);
      const pub = () => markerPublications.get(id) === pub && dragState?.doc === board;
      if (rest.some(v => v.type !== "unrouted" && (v.at || v.otherAt)) || waivedShown.has(id)) markerPublications.set(id, pub);
      else markerPublications.delete(id);
    } else if (saved.shown) shown.set(id, saved.shown);
    redrawBoard(board);
  }
  function restoreDrag() {
    clearPreviewTimer();
    const ds = dragState;
    dragState = null;
    if (!ds?.saved) return;
    restoreMarkerSnapshot(ds.doc, ds.saved);
    redrawBoard(ds.doc);
  }
  function cancelDragPreview() { restoreDrag(); }
  function ensureSensors() {
    const S = globalThis.WaffleAdaptiveSensors;
    if (!S?.onDragPause || sensorUnsub) return;
    sensorUnsub = S.onDragPause(evt => {
      if (!dragState) return;
      const phase = evt?.type ?? evt?.phase;
      if (phase === "cancel") {
        if (dragState.drag?.sticky) return;
        restoreDrag(); return;
      }
      dragState.usedSensor = true;
      if (phase === "reset") { clearPreviewTimer(); clearTransientViolations(); }
      else if (phase === "pause") { clearPreviewTimer(); previewDrag(); }
      else if (phase === "commit") clearPreviewTimer();
    });
  }
  function onDragIntent(d) {
    if (!enabled || !host) return;
    const board = host.doc();
    if (!board || board.kind !== "pcb" || !d || !["move", "resize", "text"].includes(d.kind)) return;
    ensureSensors();
    if (dragState && dragState.doc === board && dragState.drag === d) { syncDragItems(dragState, d, board); return; }
    restoreDrag();
    dragState = {
      doc: board, drag: d, oldBoxes: new Map(), baseDragIds: new Set(), dragIds: new Set(), startStamp: stamp(board),
      saved: null, active: false, usedSensor: false, timer: 0, boxIndex: null
    };
    syncDragItems(dragState, d, board);
  }
  function onDragMove(d) {
    if (!enabled || !host) return;
    const board = host.doc();
    if (!board || board.kind !== "pcb") return;
    ensureSensors();
    const curDrag = d || host.drag?.();
    if (!dragState || dragState.doc !== board || curDrag && dragState.drag !== curDrag) onDragIntent(curDrag);
    else syncDragItems(dragState, curDrag || dragState.drag, board);
    if (!dragState) return;
    clearTransientViolations();
    clearPreviewTimer();
    const adaptiveActive = globalThis.WaffleAdaptiveSensors?.onDragPause && !d?.sticky &&
      globalThis.WaffleAdaptive?.enabled?.("timing") !== false && dragState.usedSensor;
    if (!adaptiveActive) {
      const ds = dragState;
      ds.timer = setTimeout(() => {
        if (dragState === ds) previewDrag();
      }, PREVIEW_SETTLE_MS);
    }
  }
  function onDragEnd() {
    const ds = dragState;
    if (!ds) return;
    clearPreviewTimer();
    const cur = stamp(ds.doc);
    if (cur === ds.startStamp) { restoreDrag(); return; }
    // Committed: mark pending immediately (before frame-deferred invalidateResults) so canvas markers stay on screen with zero flicker.
    dragState = null;
    if (!current(ds.doc) && stateFor(ds.doc).pendingAt !== cur) pending(ds.doc);
  }
  function previewDrag(opts = {}) {
    if (!enabled || !host) return null;
    const board = opts.doc || dragState?.doc || host.doc();
    const d = opts.drag || dragState?.drag || host.drag?.();
    if (!board || board.kind !== "pcb" || !d) return null;
    if (!R()) {
      if (!rulesLoad && globalThis.WaffleLazy?.need) {
        rulesLoad = WaffleLazy.need("WaffleRules").then(() => { rulesLoad = null; if (dragState) previewDrag(); }, () => { rulesLoad = null; });
      }
      return null;
    }
    if (dragState && dragState.doc === board && dragState.drag === d) syncDragItems(dragState, d, board);
    const defs = opts.defs || host.defs(), project = host.project(), state = stateFor(board);
    const rules = opts.rules || rulesOf(board, project);
    const items = opts.items || previewDragItems(d, board);
    const dp = opts.dragPreview || d.preview || host.dragPreview?.();
    const oldBoxes = opts.oldBoxes || dragState?.oldBoxes;
    const baseViolations = opts.baseViolations || (dragState?.saved
      ? [...(dragState.saved.shown || EMPTY), ...(dragState.saved.waived || EMPTY)]
      : shown.has(board.id)
        ? [...(shown.get(board.id) || EMPTY), ...(waivedShown.get(board.id) || EMPTY)]
        : state.published
          ? (state.pours?.length && R().checkSelected(board, "clearance", onlineMode) ? state.published.concat(state.pours) : state.published)
          : EMPTY);
    const dragInfo = {
      items, preview: dp?.preview || null, pushed: dp?.pushed || null, hidden: dp?.hidden || null,
      oldBoxes, project, boxIndex: dragState?.boxIndex || null
    };
    const sink = dragState ? idx => { dragState.boxIndex = idx; } : null;
    const pvOpts = {baseViolations, project, ...(sink ? {boxIndexSink: sink} : null)};
    const res = state.engine?.preview
      ? state.engine.preview(board, defs, rules, dragInfo, pvOpts)
      : WaffleDRCOnline.preview(board, defs, rules, dragInfo, pvOpts);
    if (dragState) {
      dragState.dragIds = new Set([...dragState.baseDragIds, ...(res.touchedIds || [])]);
      if (opts.render !== false) applyTransientMarkers(board, res.violations);
    }
    return res;
  }
  // ------------------------------------------------------------------ on-demand per-net DRC
  function selectedNets(board) {
    const nets = new Set(), sel = host?.selection?.(), netsOf = globalThis.WaffleEditSummary?.netsOf;
    if (sel?.size && board) {
      for (const i of board.items) {
        if (!sel.has(i.id)) continue;
        for (const n of netsOf ? netsOf(i) : [i.net, ...Object.values(i.pinNets || {})]) if (n) nets.add(n);
      }
    }
    if (!nets.size && host?.highlight?.()) nets.add(host.highlight());
    return [...nets];
  }
  function mergeLocalForNet(d, state, checkedNets, freshViolations, {netWideOnly = false, types = null, compiled = null, prevIdx = null, resultNetWide = undefined, complete = true, project = host.project()} = {}) {
    const nwAll = netWideSet(), nwScoped = R().NET_SCOPED_TYPES || [...nwAll];
    const netSet = new Set(checkedNets), currIdx = R().itemNetIndex?.(d);
    const xs = globalThis.WaffleXSignals?.list?.(d, undefined, project);
    const sameNet = v => (R().violationNets?.(v, currIdx, compiled, xs) || []).some(n => netSet.has(n)) ||
      (prevIdx && prevIdx !== currIdx && (R().violationNets?.(v, prevIdx, compiled, xs) || []).some(n => netSet.has(n)));
    const updatedNwTypes = types ? new Set(types.filter(t => nwAll.has(t))) : new Set(nwScoped);
    if (updatedNwTypes.size) {
      state.netWide = resultNetWide !== undefined
        ? resultNetWide
        : spliceNetWide(d, state.netWide, freshViolations, netSet, updatedNwTypes, prevIdx ?? currIdx, compiled, project);
    }
    state.netIndex = currIdx ?? state.netIndex;
    const key = stamp(d), isPending = state.pendingAt === key || (!current(d) && checkComing(d));
    if (netWideOnly) {
      publishNetWide(d, isPending);
      return;
    }
    const checkedLocal = types ? new Set(types.filter(t => !nwAll.has(t))) : null;
    const checkPours = (!checkedLocal || checkedLocal.has("clearance")) && complete && (hosted() || !!globalThis.WaffleDRCPours);
    const checkShorts = !checkedLocal || checkedLocal.has("short");
    const freshLocal = freshViolations.filter(v => !nwAll.has(v.type));
    const freshPours = freshLocal.filter(v => v.type === "pourClearance");
    if (checkPours) {
      if (state.pours?.length) state.pours = state.pours.filter(v => !sameNet(v)).concat(freshPours);
      else if (freshPours.length) state.pours = freshPours;
    }
    if (checkShorts && state.shorts) {
      const freshShorts = freshLocal.filter(v => v.type === "short");
      state.shorts = state.shorts.filter(v => !sameNet(v)).concat(freshShorts);
    }
    const priorAll = shown.has(d.id) || waivedShown.has(d.id)
      ? [...(shown.get(d.id) || EMPTY), ...(waivedShown.get(d.id) || EMPTY)]
      : state.published ? [...state.published, ...(state.pours || EMPTY)] : EMPTY;
    const replaced = v => sameNet(v) && (
      v.type === "pourClearance"
        ? checkPours
        : checkedLocal ? checkedLocal.has(v.type) : !nwAll.has(v.type) && !NET_SKIP.has(v.type)
    );
    const nextAll = priorAll.filter(v => !replaced(v)).concat(checkPours ? freshLocal : freshLocal.filter(v => v.type !== "pourClearance"));
    if (state.published != null) {
      state.published = nextAll.filter(v => v.type !== "pourClearance");
      state.publishedRest = null;
    }
    if (!current(d) && (nextAll.length || shown.has(d.id) || waivedShown.has(d.id))) state.netMarkersAt = key;
    updateWhileDragging(d, () => {
      applyMarkerLists(d, nextAll, () => showing(d));
      publish(d, isPending);
      offerFixes(shown.get(d.id));
    });
  }
  async function checkNet(target, opts = {}) {
    if (!host) throw Error("DRC view is not attached.");
    const d = opts.doc || host.doc();
    if (!d || d.kind !== "pcb") { host.info?.("Open a PCB layout to run DRC on a net."); return null; }
    const nets = [...new Set((typeof target === "string" ? [target] : Array.isArray(target) || target instanceof Set ? [...target] : selectedNets(d)).filter(Boolean))];
    if (!nets.length) { host.info?.("Select an object on a net or highlight a net to run DRC."); return null; }
    const project = host.project(), defs = host.defs(), state = stateFor(d), prevIdx = state.netIndex;
    let result, checkedNets, compiled = opts.compiled || null;
    if (hosted()) {
      const checked = await workerCheck(d, "nets", {nets, types: opts.types, netWideOnly: opts.netWideOnly});
      result = checked.result;
      checkedNets = result?.checkedNets || checked.checkedNets || nets;
      if (!compiled && R()?.compiled) compiled = R().compiled(d, {rules: opts.rules || rulesOf(d, project), defs, project});
    } else {
      if (!R() && globalThis.WaffleLazy?.need) await WaffleLazy.need(["WaffleRules", "WaffleDRC"]);
      const rules = opts.rules || rulesOf(d, project), api = globalThis.WaffleDRC;
      const prepared = api?.prepare?.(rules, d);
      if (prepared) await prepared;
      compiled ||= R().compiled(d, {rules, defs, project});
      const nwOpts = {project, types: opts.types, netWideOnly: opts.netWideOnly, compiled};
      result = state.engine?.checkNets ? state.engine.checkNets(d, defs, rules, nets, nwOpts) : api.checkNets(d, defs, rules, nets, nwOpts);
      checkedNets = result.checkedNets || nets;
    }
    mergeLocalForNet(d, state, checkedNets, result?.violations || [], {
      netWideOnly: opts.netWideOnly, types: opts.types, compiled, prevIdx,
      resultNetWide: result?.netWide, complete: result?.complete !== false, project
    });
    if (!(dragState?.doc === d && dragState.active)) redrawBoard(d);
    const total = result?.total ?? result?.violations?.length ?? 0;
    const label = nets.length === 1 ? "Net " + nets[0] : nets.length + " nets";
    host.info?.(label + ": " + (total ? total + " DRC violation" + (total === 1 ? "" : "s") : "no DRC violations"));
    if (typeof document !== "undefined") C.toast?.(total ? label + " DRC: " + total + " violation" + (total === 1 ? "" : "s") : label + " DRC passed · 0 violations", {kind: total ? "warn" : "ok"});
    return {...result, nets, checkedNets, netWide: state.netWide || []};
  }

  // ------------------------------------------------------------------ markers
  let markerLoad = null;
  const markerAttempts = new WeakSet();
  function markerModule(d) {
    if (globalThis.WaffleDRCMarkers) return WaffleDRCMarkers;
    const L = globalThis.WaffleLazy, publication = markerPublications.get(d.id), owner = host;
    if (!homeOpen() && publication && !markerAttempts.has(publication) && !markerLoad && L?.modules?.().includes("WaffleDRCMarkers")) {
      markerAttempts.add(publication);
      markerLoad = L.need("WaffleDRCMarkers").then(() => {
        if (host === owner && !homeOpen()) for (const board of visibleBoards())
          if (current(board) && markerPublications.has(board.id)) redrawBoard(board);
      }, error => {
        if (host === owner && visibleBoards().includes(d) && current(d)) host.info?.(error.message);
      }).finally(() => {markerLoad = null;});
    }
    return null;
  }
  function groupAt(pane, clientX, clientY) {
    const publication = markerPublications.get(pane.docId);
    if (!publication || !globalThis.WaffleDRCMarkers) return null;
    const d = host?.docById?.(pane.docId) || host?.doc();
    if (d?.id !== pane.docId || !current(d)) return null;
    return WaffleDRCMarkers.groupAt(host, pane, shown.get(d.id), clientX, clientY, waivedShown.get(d.id), publication, focused, hover) || null;
  }
  const markerAt = (pane, x, y) => groupAt(pane, x, y)?.v || null;

  function attach(h) {
    sensorUnsub?.(); sensorUnsub = null;
    cancelDragPreview();
    host = h;
    host.on?.("change", invalidateResults, {frame: true});
    host.on?.("document", () => { cancelDragPreview(); invalidateResults(); });
    host.on?.("replace", bindProject);
    host.on?.("move-intent", onDragIntent);
    host.on?.("move-preview", onDragMove);
    host.on?.("move-end", onDragEnd);
    ensureSensors();
    host.registerAction("drc-online", () => setEnabled(!enabled));
    host.registerAction("drc-check-net", net => checkNet(net));
    host.registerAction("drc-clear", () => {
      cancelDragPreview();
      manual?.cancel?.();
      cancelChecks(); shown.clear(); waivedShown.clear(); markerPublications.clear(); last = manual = focused = hover = null;
      checks = new WeakMap(); host.invalidate(); clearPublished(null); globalThis.WaffleMessages?.clear?.("DRC");
    });
    host.registerAction("drc-waivers", async () => {
      if (!globalThis.WaffleDRCWaivers) {try {await globalThis.WaffleLazy?.need?.("WaffleDRCWaivers");} catch (e) {host.info(e.message); return;}}
      globalThis.WaffleDRCWaivers?.manage(host, refresh);
    });
    host.addRenderer(d => {
      if (d.kind !== "pcb") return null;
      bindProject();
      const publication = markerPublications.get(d.id);
      const preview = !!(dragState?.active && dragState.doc === d);
      if (!publication || (!preview && !showing(d)) || homeOpen()) return null;
      return markerModule(d)?.renderFor(host, d, shown.get(d.id), {focused, hover, waived:waivedShown.get(d.id), publication, preview}) || null;
    });
    client(host);
    schedule();
    if (typeof document === "undefined") return;
    C.menuItem("tools", "drc-online", "Online DRC", {after:"drc", checkable:true, scope:"pcb"});
    C.menuItem("tools", "drc-check-net", "Run DRC on Net", {after:"drc-online", scope:"pcb"});
    C.menuItem("tools", "drc-clear", "Clear DRC Markers", {after:"drc-check-net", scope:"pcb"});
    C.menuItem("tools", "drc-waivers", "DRC Waivers…", {after:"drc-clear", scope:"pcb"});
    C.menuItem("tools", "drc-next", "Next Violation", {after:"drc-waivers", scope:"pcb"});
    C.menuItem("tools", "drc-prev", "Previous Violation", {after:"drc-next", scope:"pcb"});
    C.setChecked("drc-online", enabled);
    // Hover and click on markers in any pane: drc-markers.js writes the status-bar line and opens
    // the Violation inspector on a click (or, with the Altium-style preference, the popover).
    const paneOf = c => host.panes().find(p => p.canvas === c), M = () => globalThis.WaffleDRCMarkers;
    document.addEventListener("pointermove", e => {
      const p = e.target?.tagName === "CANVAS" && !e.buttons ? paneOf(e.target) : null, v = p ? markerAt(p, e.clientX, e.clientY) : null;
      if (v !== hover) {hover = v; host.invalidate();}
      M()?.hovered?.(host, v, e);
    }, {passive:true});
    document.addEventListener("pointerleave", () => M()?.hovered?.(host, null), true);
    document.addEventListener("pointerdown", e => {
      if (e.defaultPrevented || e.target?.tagName !== "CANVAS" || e.button !== 0 || e.altKey || e.shiftKey) return;
      const p = paneOf(e.target), v = p && markerAt(p, e.clientX, e.clientY);
      if (!v || host.tool() !== "select") {if (host.tool() === "select") M()?.clickedEmpty?.(host); return;}
      if (p.active === false && !host.activatePane?.(p)) return;
      focused = v; M()?.lightShort?.(host, v); host.invalidate();
      if (M()?.clicked?.(host, v)) {e.preventDefault(); e.stopPropagation();}
    }, true);
  }
  C?.ready(attach);

  return {toMessages, online, signature, reachOf, pick, run, check, checkNet, previewDrag, cancelDragPreview, refresh, setEnabled, enabled:() => enabled, budget:() => budget,
    setBudget(ms) {budget = Math.max(5, Number(ms) || 30); cancelChecks(); closeSessions(d => manual?.doc === d); save(); if (host) {checks = new WeakMap(); schedule();}},
    // The checks selected changed outside the board (Preferences › Design Checks): check again, and
    // the last batch result no longer answers for the board.
    retype,
    violations:docId => findCurrent(docId) || dragState?.active && dragState.doc.id === docId ? shown.get(docId) || EMPTY : EMPTY,
    netWide:docId => {
      const d = visibleBoards().find(x => x.id === docId) || host?.docById?.(docId);
      if (!d) return EMPTY;
      return batchCurrent(d) ? netWideOf(d) : unwaived(d, checks.get(d)?.netWide || EMPTY);
    },
    // The last published findings, current or not (the PCB HUD): nothing is checked for them.
    published(docId) {
      const d = host?.docById?.(docId) || visibleBoards().find(x => x.id === docId);
      return shown.get(docId) || (d && checks.get(d)?.published ? unwaived(d, checks.get(d).published) : EMPTY);
    },
    waived:docId => findCurrent(docId) || dragState?.active && dragState.doc.id === docId ? waivedShown.get(docId) || EMPTY : EMPTY, focused:() => focused,
    focus(v) {focused = v || null; globalThis.WaffleDRCMarkers?.lightShort?.(host, focused); host?.invalidate();}, markerAt, groupAt, status, get NET_WIDE() { return netWideSet(); }, attach};
})();
