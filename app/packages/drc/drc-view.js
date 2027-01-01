"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// DRC in the docked Messages panel, violation markers on the board, and online DRC.
//
// Tools → Design rule check runs every rule (WaffleRules.drc) and lists the result in
// Messages (grouped "DRC", one row per violation plus a rule summary) with Run DRC,
// Rules… and Report… buttons. The board shows each violation Altium-style: the
// offending primitives outlined plus a marker glyph at `at` (drc-markers.js). Hovering a
// marker writes one line in the status bar; clicking it opens the Violation inspector
// (drc-inspector.js) in the Properties pane. Nothing pops up over the board.
//
// Online DRC (Tools › Rule checks › Online DRC, on by default) rechecks the objects an edit touched and
// their neighbours. WaffleFollow sends committed edits to the board worker before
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
  const O = () => globalThis.WaffleDRCOnline;
  const onlineMode = {checkMode:"online"};
  const nativeExtras = ["netAntennae", "courtyard"];
  const extrasSelected = d => nativeExtras.some(type => R()?.checkSelected(d, type, onlineMode));
  const extrasFor = d => extrasSelected(d) ? globalThis.WaffleDRCFixes : undefined;
  const homeOpen = () => globalThis.WaffleStartPage?.isOpen?.() === true;
  const {create:online,signature,reachOf,pick,spliceNetWide,dragItems,toIdSet,isPourFinding} = globalThis.WaffleDRCOnline;
  const netWideSet = () => R()?.NET_WIDE || globalThis.WaffleDRCOnline.NET_WIDE;
  const NET_SKIP = new Set(["silkToSilk","silkToMask","componentHeight","componentClearance","dfaSpacing","modifiedPolygon","solderMaskSliver","fabricationTestpoint","assemblyTestpoint"]);
  const rulesOf = (doc, project) => R().stored(doc, project) || R().defaults();

  // ------------------------------------------------------------------ messages
  const checker = () => globalThis.WaffleDRC;
  function measure(v, unit) {
    try {return checker()?.message ? checker().message(v, unit) : (R().types[v.type]?.title || v.type) + ": " + v.title;}
    catch {return v.title || v.type;}
  }
  // Plain words first for the most common newcomer message, then the Altium-style detail.
  function plain(v) {
    const m = v.type === "unrouted" && /^Net (.+) between (.+) and (.+)$/.exec(v.title || "");
    return m ? m[2] + " and " + m[3] + " are not connected (net " + m[1] + ") · " : "";
  }
  // Rules that passed collapse into one Info row; choosing it lists them (expanded: true).
  // Waived violations (doc.drcWaivers) collapse into a "Waived (N)" row; waivedOpen lists them.
  function toMessages(result, {doc, unit = "mm", rules = null, expanded = false, waivedOpen = false} = {}) {
    const rows = [], time = new Date(), split = waivers(doc) ? WaffleDRCWaivers.apply(doc, result) : null, waived = split?.waived || [];
    if (split) result = split.result;
    for (const v of result.violations) rows.push({class:v.type === "unrouted" || v.warning ? "Warning" : "Error", source:(v.ruleSet ? v.ruleSet + " › " : "") + (v.ruleName || v.source || v.type), text:plain(v) + measure(v, unit),
      document:doc?.name || "", documentId:doc?.id, objectId:v.id || v.otherId || null, point:v.at || v.otherAt || null, time, drc:v});
    // A rule of a type that was not checked in full has not passed; the notes below say what was left out.
    const open = new Set(result.unassessed?.map(u => u.type)), passed = result.rules.filter(r => !r.count && !open.has(r.type));
    const rule = r => ({class:"Info", source:"Rule summary", text:(checker()?.describe?.(r, rules, unit) || r.description || r.name) + ": " + (r.count ? r.count + " violation" + (r.count === 1 ? "" : "s") + (open.has(r.type) ? ", not checked in full" : "") : open.has(r.type) ? "not checked in full" : "passed"),
      document:doc?.name || "", documentId:doc?.id, time});
    for (const r of result.rules) if (!passed.includes(r)) rows.push(rule(r));
    if (passed.length) {
      rows.push({class:"Info", source:"Rule summary", text:passed.length + " rule" + (passed.length === 1 ? "" : "s") + " passed" + (expanded ? " (click or Enter to hide the list)" : " (click or Enter to list them)"),
        document:doc?.name || "", documentId:doc?.id, time, ruleSummary:true});
      if (expanded) for (const r of passed) rows.push(rule(r));
    }
    rows.push({class:"Info", source:"DRC", text:"Design rule check: " + result.total + " violation" + (result.total === 1 ? "" : "s") + " · " + result.rules.length + " rule" + (result.rules.length === 1 ? "" : "s") + " checked · " + result.stats.ms + " ms",
      document:doc?.name || "", documentId:doc?.id, time});
    if (waived.length) {
      rows.push({class:"Info", source:"Waived", text:(waivedOpen ? "▾ " : "▸ ") + "Waived (" + waived.length + ")" + (waivedOpen ? " · click or Enter to hide" : " · click or Enter to list them"),
        document:doc?.name || "", documentId:doc?.id, time, waivedSummary:true});
      if (waivedOpen) for (const {violation:v, waiver:w} of waived) rows.push({class:"Info", source:"Waived · " + (v.ruleName || v.type), text:"Waived · " + measure(v, unit) + (w.note ? " · " + w.note : ""),
        document:doc?.name || "", documentId:doc?.id, objectId:v.id || v.otherId || null, point:v.at || v.otherAt || null, time, drc:v, waiver:w.id});
    }
    for (const n of (result.notes || []).keys()) rows.push({class:"Info", source:"DRC", text:Waffle.units.told(result.notes, n, unit), document:doc?.name || "", documentId:doc?.id, time});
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
  // A waived finding is shown as a copy that carries its waiver: the same copy while the finding, the
  // waiver and its note are, so a publication that changed none keeps its waived rows (Messages, the store).
  const waivedCopies = new WeakMap();
  const waivedCopy = x => {
    let c = waivedCopies.get(x.violation);
    if (c?.waiver !== x.waiver || c.note !== x.waiver?.note) waivedCopies.set(x.violation, c = {waiver: x.waiver, note: x.waiver?.note, copy: {...x.violation, waived: x.waiver}});
    return c.copy;
  };
  // The findings that name an object or copper a waiver of the board names: no other can be waived. They follow the
  // list by what came and went, so a publication after an edit matches these few against the waivers and leaves the rest.
  const waivable = new WeakMap();
  function waivableOf(d, list) {
    const named = new Set(d.drcWaivers.flatMap(w => [w?.objects, w?.copper].flat()).filter(x => typeof x === "string" && x)), key = JSON.stringify([...named]);
    const names = v => named.has(v.id) || named.has(v.otherId) || named.has(v.copper) || !!v.subject?.island?.some(id => named.has(id));
    const held = waivable.get(d), change = held?.key === key ? diffLists(held.list, list)?.checks : null, gone = change && new Set(change.gone);
    const found = change ? held.found.filter(v => !gone.has(v)).concat(change.added.filter(names)) : list.filter(names);
    waivable.set(d, {key, list, found});
    return found;
  }
  // whole: the list is the board's publication, not a drag's few findings.
  const splitBoard = (d, list, whole = false) => {
    if (!list?.length || !waivers(d)) return {active: list || EMPTY, waived: EMPTY};
    const hit = new Map(WaffleDRCWaivers.split(d, whole ? waivableOf(d, list) : list).waived.map(x => [x.violation, x]));
    if (!hit.size) return {active: list, waived: EMPTY};
    const active = [], waived = [];
    for (const v of list) { const x = hit.get(v); if (x) waived.push(waivedCopy(x)); else active.push(v); }
    return {active, waived};
  };
  // Diff two lists of finding references by object identity, returning an exact delta for
  // WaffleChecks.publish and an order-preserving tail-append delta for WaffleDRCMarkers when
  // only a small slice changed (moved: the findings that only changed place). Returns null when a full pass is cheaper.
  const DIFF_WIN = 64, DIFF_MAX = 2048, SUFFIX_REAPPEND_MAX = 256;
  function diffLists(from, to) {
    if (from === to) return {checks: {from, gone: EMPTY, added: EMPTY, exact: true}, markers: {from, gone: EMPTY, added: EMPTY, exact: true, tail: true}, moved: EMPTY};
    if (!from?.length || !to?.length) return null;
    const fl = from.length, tl = to.length;
    let p = 0;
    while (p < fl && p < tl && from[p] === to[p]) p++;
    if (p === fl && p === tl) return {checks: {from, gone: EMPTY, added: EMPTY, exact: true}, markers: {from, gone: EMPTY, added: EMPTY, exact: true, tail: true}, moved: EMPTY};
    let fe = fl, te = tl;
    while (fe > p && te > p && from[fe - 1] === to[te - 1]) { fe--; te--; }
    const suffix = fl - fe, cap = Math.min(DIFF_MAX, Math.max(16, (fl + tl) >> 2));
    const gone = [], added = [], replaced = [];
    let tail = true;
    if (p === fe) {
      if (te - p > cap) return null;
      for (let i = p; i < te; i++) added.push(to[i]);
    } else if (p === te) {
      if (fe - p > cap) return null;
      for (let i = p; i < fe; i++) gone.push(from[i]);
    } else {
      let pi = p, ni = p;
      while (pi < fe && ni < te) {
        if (from[pi] === to[ni]) { pi++; ni++; continue; }
        let matched = false;
        const maxD = Math.min(DIFF_WIN, Math.max(fe - pi, te - ni));
        for (let d = 1; d < maxD; d++) {
          if (pi + d < fe && from[pi + d] === to[ni]) {
            for (let w = pi; w < pi + d; w++) gone.push(from[w]);
            pi += d + 1; ni++; matched = true; break;
          }
          if (ni + d < te && to[ni + d] === from[pi]) {
            tail = false;
            for (let w = ni; w < ni + d; w++) added.push(to[w]);
            ni += d + 1; pi++; matched = true; break;
          }
          if (pi + d < fe && ni + d < te && from[pi + d] === to[ni + d]) {
            for (let w = 0; w < d; w++) { gone.push(from[pi + w]); replaced.push([from[pi + w], to[ni + w]]); }
            pi += d + 1; ni += d + 1; matched = true; break;
          }
        }
        if (!matched) { gone.push(from[pi]); replaced.push([from[pi++], to[ni++]]); }
        if (gone.length + added.length + replaced.length > cap) return null;
      }
      while (pi < fe) gone.push(from[pi++]);
      while (ni < te) added.push(to[ni++]);
      if (gone.length + added.length + replaced.length > cap) return null;
    }
    // Remove items present in both gone and allAdded from the unordered checks delta (pure moves/swaps).
    const allAdded = replaced.length ? replaced.map(r => r[1]).concat(added) : added;
    let cGone = gone, cAdded = allAdded, moved = EMPTY;
    if (gone.length && allAdded.length) {
      const aSet = new Set(allAdded), gSet = new Set(gone);
      let shared = false;
      for (const x of gone) if (aSet.has(x)) { shared = true; break; }
      if (shared) {
        moved = gone.filter(x => aSet.has(x));
        cGone = gone.filter(x => !aSet.has(x));
        cAdded = allAdded.filter(x => !gSet.has(x));
      }
    }
    const checks = {from, gone: cGone, added: cAdded, exact: true};
    let markers = null;
    if (tail) {
      if (suffix === 0 || added.length === 0) markers = {from, gone, added, replaced, exact: true, tail: true};
      else if (suffix <= SUFFIX_REAPPEND_MAX) {
        const tailItems = to.slice(te);
        markers = {from, gone: gone.concat(tailItems), added: added.concat(tailItems), replaced, exact: true, tail: true};
      }
    }
    return {checks, markers, moved};
  }
  function writeMarkers(d, active, waived, pubOrFn, direct = false, diffs = null, batch = false) {
    const id = d.id;
    if (active != null) shown.set(id, active); else shown.delete(id);
    if (waived?.length) waivedShown.set(id, waived); else waivedShown.delete(id);
    if (direct) {
      if (pubOrFn != null) markerPublications.set(id, pubOrFn); else markerPublications.delete(id);
    } else if ((active || EMPTY).some(v => v.type !== "unrouted" && (v.at || v.otherAt)) || waivedShown.has(id)) {
      const pub = () => markerPublications.get(id) === pub && pubOrFn();
      const delta = diffs?.active?.markers, waivedDelta = diffs?.waived?.markers;
      if (delta) pub.delta = delta;
      if (waivedDelta) pub.waivedDelta = waivedDelta;
      if (batch && !delta && !waivedDelta) pub.batch = true;
      pub.diffs = diffs;
      markerPublications.set(id, pub);
    } else markerPublications.delete(id);
  }
  function applyMarkerLists(d, list, pubActive = () => current(d), batch = false) {
    const prevActive = shown.get(d.id) || EMPTY, prevWaived = waivedShown.get(d.id) || EMPTY;
    const {active, waived} = splitBoard(d, list, true);
    const activeDiff = list ? diffLists(prevActive, active) : null;
    const waivedDiff = list ? diffLists(prevWaived, waived) : null;
    writeMarkers(d, list ? active : null, waived, pubActive, false, {active: activeDiff, waived: waivedDiff}, batch);
    return {active: activeDiff?.checks || null, waived: waivedDiff?.checks || null};
  }
  // Markers for a board: active violations, plus its waived ones (drawn as quiet dashed markers).
  // online: the list is the board worker's online reply, which holds no shorts (its requests leave them out).
  function show(d, list, batch = false, online = false) {
    const state = stateFor(d), key = stamp(d), held = holdsBatch(state, key), shorts = boardShorts(d), connected = shorts || boardUnrouted(d);
    // The findings without the board's shorts (rest): the worker's online reply is that already, the published
    // list brings back the rest kept with it, and any other list (a batch check's, which holds its own shorts)
    // is read for them. A publication after an edit then costs one copy of the list at most, not two passes.
    const kept = state.publishedRest;
    const rest = !shorts || online ? list : kept?.of === list ? kept.rest : list.filter(v => v.type !== "short");
    // (an online list carries the board's shorts as last found: the findings a reader holds after an edit)
    state.published = batch || !shorts ? list : state.shorts?.length ? rest.concat(state.shorts) : rest;
    state.publishedRest = shorts ? {of:state.published, rest} : null;
    state.publishedAt = key;
    if (!batch && !hosted() && state.poursAt !== key && needsPourCheck(d)) {
      if (!held) pending(d);
      // The findings wait for poured copper, so its check must be on its way. The view attaches (and plans
      // "drc") after the board opened, and nothing else plans pour clearance until the next edit.
      if (!WaffleFollow.pending("pour-drc", d)) WaffleFollow.plan("pour-drc", {doc: d});
      return;
    }
    // As poured copper, the findings wait for the shorts and un-routed nets of this revision (connectionsClient).
    const joining = !batch && connected && !connectionsIn(d, state);
    if (joining && !WaffleFollow.pending("drc-shorts", d)) WaffleFollow.plan("drc-shorts", {doc: d});
    if (joining || !batch && halves(d) && state.poursAt !== key) {
      if (!held) pending(d);
      if (!held && half(d)) {
        const last = [...state.pours || EMPTY, ...shorts && state.shorts || EMPTY];
        const delta = applyMarkerLists(d, last.length ? rest.concat(last) : rest, () => showing(d));
        publish(d, true, null, delta);
        offerFixes(fresh(d, shown.get(d.id)));
      }
      return;
    }
    const replacesBatch = held && list !== state.heldBatch;
    if (replacesBatch) state.heldBatch = null;
    state.readyAt = key;
    state.pendingAt = state.errorAt = null;
    // (the pass of the connectivity failed: its last findings are listed, and are not today's)
    state.fault = batch || !connected || state.unconnectedAt !== key ? null :
      state.connectedWith ? WaffleChecks.t("checks.status.old", {check:"DRC"}) : UNAVAILABLE;
    // (certsClient is due once the board's findings are current: here, whichever of the board worker's reply and
    // the connectivity came last)
    bodiesDue(d);
    if (enabled && state.wantsStore) WaffleFollow.plan("drc-certs", {doc: d});
    // Poured copper checked against other copper (drc-pours.js), kept until the next check, and
    // the whole board's shorts, from the editor's connectivity (a batch check's own, after it): the board worker
    // leaves Short-Circuit out.
    const pours = state.pours?.length && checksPours(d) ? state.pours : EMPTY;
    const found = shorts ? (connectionsIn(d, state) && state.shorts || EMPTY) : EMPTY;
    if (shorts) list = pours.length || found.length ? rest.concat(pours, found) : rest;
    else if (pours.length) list = list.concat(pours);
    const delta = applyMarkerLists(d, list, () => current(d), batch);
    publish(d, false, null, delta);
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
  // drc-fixes-ui.js offers the fixes (the Fix button of a Messages row, the hover card), so it is loaded
  // here, without holding up the check, once there is a finding to fix.
  function offerFixes(list = EMPTY) {
    const L = globalThis.WaffleLazy;
    if (!list.length || globalThis.WaffleDRCFixesUI || !hosted() || !L?.modules?.().includes("WaffleDRCFixesUI")) return;
    L.need("WaffleDRCFixesUI").catch(() => {});
  }
  // The check store (checks.js): this board's active and waived online results, and the net-wide
  // ones from the last batch run. Conversion to the shared violation shape is lazy there.
  const adapters = new Map(), EMPTY = Object.freeze([]), netWide = new WeakMap();
  // The findings of each board's last worker reply, by number: a finding the worker kept stays the same object here.
  let heldReplies = null; const replies = () => heldReplies ??= WaffleFindingTable.replies();
  function clearPublished(id) {
    for (const source of ["drc", "drc-waived", "drc-net"]) globalThis.WaffleChecks?.clear?.(id, source);
  }
  const drcCheckOf = x => x?.type ? "layout." + x.type : null;
  const drcSeverityOf = x => x.type === "unrouted" || x.warning ? "warning" : "error";
  function adapterFor(d) {
    const K = globalThis.WaffleChecks;
    let a = adapters.get(d.id);
    // An incremental check keeps the violation objects it did not re-check: their shared form is kept too,
    // so a publication converts what the edit changed.
    if (!a && K) {
      // Most findings are only counted (tally), and get that form when they are listed.
      const held = new WeakMap();
      a = v => {
        if (!v || typeof v !== "object") return WaffleDRCFindings.fromDRC(v, d.id);
        let x = held.get(v);
        if (x === undefined) held.set(v, x = WaffleDRCFindings.fromDRC(v, d.id));
        return x;
      };
      adapters.set(d.id, Object.assign(a, {doc: d.id, tally: WaffleDRCFindings.tally, soloSource: "drc", checkOf: drcCheckOf, severityOf: drcSeverityOf}));
    }
    return a;
  }
  // The board's online net-wide findings: the board worker's, then (hosted) the un-routed nets of the editor's
  // connectivity at this revision, in its airwires' order, and what its bodies were last found to break. The same list
  // while none changed.
  // While they are pending they are the ones last found.
  function onlineNetWide(d) {
    const state = checks.get(d), nw = state?.netWide, un = hosted() && state && (half(d) || connectionsIn(d, state)) && state.unrouted || EMPTY;
    const bodies = enabled && state?.wantsBodies?.clears ? globalThis.WaffleDRCBodiesLive?.findings?.(d) ?? state.seededBodies ?? EMPTY : null, c = state?.netWideOnline;
    if (!un.length && !bodies) return nw;
    if (c && c.nw === nw && c.un === un && c.bodies === bodies) return c.list;
    return (state.netWideOnline = {nw, un, bodies, list: (nw || EMPTY).concat(un, bodies || EMPTY)}).list;
  }
  function publishNetWide(d, pending = false, a = adapterFor(d)) {
    const K = globalThis.WaffleChecks;
    if (!K || !a) return;
    // Net-wide results come from batch DRC when current, else incrementally updated net-wide findings (batch: false keeps batch-only waivers non-stale).
    const batch = !pending && batchCurrent(d), note = batch ? null : unchecked([d]), meta = {batch, ...(note && {unchecked: note.text})}, raw = batch ? last.result : !pending || half(d) ? onlineNetWide(d) : null;
    // (Before an edit's check has any answer, what the board shows stays, as its markers do.)
    if (pending && !raw && halves(d) && checkComing(d) && netWide.has(d)) { K.publish(d.id, "drc-net", netWide.get(d).list, a, {batch, pending}); return; }
    const key = batch ? raw : raw?.length ? raw : null;
    if (!key) { netWide.delete(d); K.publish(d.id, "drc-net", EMPTY, a, meta); return; }
    let held = netWide.get(d), change = null;
    if (!held || held.key !== key || held.waivers !== d.drcWaivers || held.batch !== batch) {
      const prevList = held?.list || null, nextList = batch ? netWideOf(d) : unwaived(d, raw);
      if (prevList) change = diffLists(prevList, nextList)?.checks || null;
      netWide.set(d, held = {key, waivers: d.drcWaivers, batch, list: nextList});
    }
    K.publish(d.id, "drc-net", held.list, a, {...meta, ...(pending ? {pending} : null)}, change);
  }
  function publish(d, pending = false, unavailable = null, delta = null) {
    const K = globalThis.WaffleChecks;
    if (!K) return;
    const a = adapterFor(d);
    K.publish(d.id, "drc", shown.get(d.id) || EMPTY, a, {pending, unavailable}, delta?.active || null);
    K.publish(d.id, "drc-waived", waivedShown.get(d.id) || EMPTY, a, {waived: true}, delta?.waived || null);
    publishNetWide(d, pending, a);
  }

  // ------------------------------------------------------------------ UI state
  let host = null, enabled = true, budget = 30, last = null, manual = null;
  let checks = new WeakMap(), cleared = new WeakMap(), checkedProject, fixesLoad = null;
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
  // Online DRC is on and the board is visible; otherwise it goes by the rule of WaffleHoldings.
  let sessions = new Map();
  function sessionFor(d) {
    let session = sessions.get(d);
    if (!session) {
      const project = checkedProject;
      sessions.set(d, session = {needed:() => sessions.get(d) === session && checkedProject === project &&
        enabled && !homeOpen() && visibleBoards().includes(d),
        retried:() => {if (checks.get(d)) checks.get(d).errorAt = null; schedule();}});
    }
    return session;
  }
  // A superseded job is cancelled, not terminated: the worker skips it, or ends it at its next step if it has started,
  // and applies the edits queued behind it, so its mirror stays current.
  function stopJob(d, state = checks.get(d)) {
    if (state?.job) {state.job = null; sessions.get(d)?.worker?.cancel();}
  }
  // The editor's drag, for the copy of the board that the worker is sent.
  const drag = {on:() => !!host?.drag?.()?.before, async over() {
    while (drag.on()) await new Promise(done => {
      const offs = ["move-end", "replace"].map(event => host.on(event, () => {for (const off of offs) off?.(); done();}));
    });
  }};
  // Both commands use this board's journal-backed mirror. A newer command cancels the
  // older request; a late reply cannot publish to a replacement board.
  function workerCheck(d, operation, options = {}, eligible = () => true) {
    const project = host.project(), state = stateFor(d), key = stamp(d);
    // An online check goes on when copper lands: its answer says which copper it is of (land()).
    const of = operation === "online" ? authored : stamp, at = of(d);
    stopJob(d, state);
    const job = state.job = {operation, key, half:options.copper === false, stays:() => at === of(d)};
    const still = () => state.job === job && checkedProject === project && checks.get(d) === state &&
      project.documents.includes(d) && job.stays() && eligible();
    const run = async () => {
      const modules = ["WaffleLivePourClient","WaffleRules",
        ...(d.drcWaivers?.length ? ["WaffleDRCWaivers"] : [])].filter(name => !globalThis[name]);
      if (modules.length) {
        await WaffleLazy.need(modules);
        if (!still()) throw Object.assign(Error("Cancelled"), {cancelled:true});
      }
      const whole3D = ["batch", "report", "bodies"].includes(operation);
      if (whole3D && d.mcad?.enclosure) {
        await WaffleLazy.enclosures([d]);
        if (!still()) throw Object.assign(Error("Cancelled"), {cancelled:true});
      }
      const journal = journalVersion(d), version = viewVersion(d, journal), session = sessionFor(d);
      if (operation === "batch" || operation === "dfm") session.worker?.again();   // Run DRC / DFM tries again, whatever failed before.
      const encPayload = whole3D ? globalThis.WaffleMCADStep?.sendable(d) : null;
      const ask = have => WaffleLivePourClient.check(d,host.defs(),project,still,
        {operation,version:journal,outer:boardOuter(version,key),budget,needed:session.needed,retried:session.retried,drag,folder:host.folderProject?.(),have,shorts:false,unrouted:false,...(encPayload ? {enclosure:encPayload} : null),...options},session);
      const have = operation === "online" ? replies().mark(d) : undefined, checked = await ask(have);
      return replies().whole(d, checked, have) ?? ask();
    };
    // (another job may have taken the place of the bodies check, or kept it waiting)
    return job.promise = run().finally(() => {if (state.job === job) {state.job = null; if (operation !== "bodies") bodiesDue(d);}});
  }
  // The checks that the user asked for (a Manual DRC, the DFM check) run one after the other, in the order asked: none ends
  // another. manual is the one whose turn it is, asked are those that wait: {id, doc, begin(), left()}. One ends with its
  // result, its Cancel, a newer request of the same check or another project, and the running one with an edit too: one that
  // waits has read nothing, and checks the board as it is at its turn.
  let asked = [];
  // start(): the check -> its result, or a promise of it. gone(): what one gives that ended before its turn.
  function inTurn(request, start, gone) {
    const older = [manual, ...asked].find(r => r?.id === request.id);
    if (older) end(older);
    if (!manual && !asked.length) {manual = request; return start();}
    return new Promise((resolve, reject) => {
      const settle = how => {try {resolve(how());} catch (error) {reject(error);}};
      asked.push(Object.assign(request, {begin:() => settle(start), left:() => settle(gone)}));
    });
  }
  function over() {
    manual = null;
    if (asked.length) setTimeout(nextAsked, 0);   // (once the one before has shown its result)
  }
  function nextAsked() {
    while (!manual && asked.length) {
      const request = asked.shift();
      if (!host?.project().documents.includes(request.doc)) request.left();
      else {manual = request; request.begin();}
    }
  }
  function end(request) {
    if (manual === request) {over(); stopJob(request.doc);}
    else if (asked.includes(request)) {asked = asked.filter(r => r !== request); request.left();}
  }
  // Another check that was asked for (the DFM check, a net's), in the board's own worker, whose copy of the board is current. The
  // online check stands back meanwhile and comes after it. options() gives the request as the board is then: copper that
  // lands is no edit, and the board is checked again. -> {done, cancel()}; done fails with error.cancelled when it ended.
  function boardCheck(d, operation, options) {
    if (!host) return {done: Promise.reject(Error("Design rule check is not attached.")), cancel() {}};
    bindProject();
    const owner = host, project = owner.project(), here = () => host === owner && owner.project() === project;
    const request = {id:operation, doc:d, stays:here}, cancelled = () => Object.assign(Error("Cancelled"), {cancelled:true});
    const start = async () => {
      try {
        // (As a Manual DRC: the stamp then keeps its form. The journal that arrives during the check would end it.)
        if (!globalThis.WaffleJournal) await WaffleLazy.need("WaffleJournal");
        if (manual !== request || !here()) throw cancelled();
        if (!boardVersion(d)) WaffleJournal.sync(project);
        const at = authored(d);
        request.stays = () => here() && at === authored(d);
        for (let tries = 0;; tries++) {
          try {return await workerCheck(d, operation, options(), () => manual === request);}
          catch (error) {if (!error.cancelled || tries === 2 || manual !== request || !request.stays()) throw error;}   // silent: asked again
        }
      } finally {
        if (manual === request) over();
        if (enabled) schedule();
        bodiesDue(d);   // (they waited for the turn)
      }
    };
    return {done:inTurn(request, start, () => {throw cancelled();}), cancel:() => end(request)};
  }
  function clearAllMarkers(resetProject, reason = resetProject ? "replace" : "clear") {
    cancelPrecommit(reason);
    if (resetProject) globalThis.WaffleDRCBodiesLive?.reset?.(checkedProject?.documents || host?.project?.()?.documents);
    else {
      cancelChecks();
      if (reason === "clear") for (const d of host?.project?.().documents || []) if (d.kind === "pcb") cleared.set(d, stamp(d));
    }
    restoreDrag();
    for (const request of [...asked, manual]) if (request && (resetProject || request.id !== "dfm")) end(request);
    if (resetProject) { for (const s of sessions.values()) if (s.worker && !s.worker.running()) s.worker.close(); sessions.clear(); fixesLoad?.clear(); adapters.clear(); cleared = new WeakMap(); }
    clearPublished(null);
    checks = new WeakMap(); shown.clear(); waivedShown.clear(); markerPublications.clear(); last = focused = hover = null;
  }
  function bindProject() {
    const project = host?.project?.();
    if (project !== checkedProject) { checkedProject = project; clearAllMarkers(true, "replace"); }
  }
  function stateFor(d) {
    bindProject();
    let state = checks.get(d);
    if (!state) {
      checks.set(d, state = {engine: hosted() ? null : online({budget}), extra: null, version: null});
      writeMarkers(d, null, null, null, true); clearPublished(d.id);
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
  // findings it did not replace: replies) leaves its image as it is: the markers are drawn from those objects, and
  // the frame after the edit drew them already. Only a change of what is drawn asks for another frame.
  const sameList = (a, b) => a === b || !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);
  const restoreMarkerSnapshot = (board, saved) => saved && writeMarkers(board, saved.shown, saved.waived, saved.pub, true);
  function updateWhileDragging(d, fn) {
    if (!(dragState?.doc === d && (dragState.active || dragState.saved))) { fn(); return false; }
    const transient = snapshotMarkers(d);
    restoreMarkerSnapshot(d, dragState.saved);
    fn();
    dragState.saved = snapshotMarkers(d);
    restoreMarkerSnapshot(d, transient);
    return true;
  }
  const drawnMarker = v => !!v && v.type !== "unrouted" && (v.type !== "courtyard" || v === focused);
  // Whether a publication changed what the board's panes show. was: the lists before it, diffs: what it changed of them.
  function visibleMarkersChanged(d, was, diffs) {
    const left = [], came = [];
    for (const [before, after, diff] of [[was.active, shown.get(d.id), diffs?.active], [was.waived, waivedShown.get(d.id), diffs?.waived]]) {
      if (sameList(before, after)) continue;
      if (!diff || diff.checks.from !== (before || EMPTY)) return true;
      left.push(...diff.checks.gone.filter(drawnMarker));
      came.push(...diff.checks.added.filter(drawnMarker), ...diff.moved.filter(drawnMarker));
    }
    return left.length + came.length > 0 && (globalThis.WaffleDRCMarkers?.changeShows(host, d, left, came) ?? true);
  }
  function republish(d, list, online = false) {
    // What is drawn before the publication; outside a drag updateWhileDragging shows the list here, once.
    const active = shown.get(d.id), waived = waivedShown.get(d.id), publication = markerPublications.has(d.id), drawn = showing(d);
    if (updateWhileDragging(d, () => show(d, list, false, online))) return;
    if (!globalThis.WaffleProblemMarks.visible()) return;
    const pub = markerPublications.get(d.id);
    if (publication !== markerPublications.has(d.id) || drawn !== showing(d) || visibleMarkersChanged(d, {active, waived}, pub?.diffs)) redrawBoard(d);
  }
  // The journal counts the other documents' changes together (others). They move a board's version only
  // when they change what its rules read from those documents (WaffleRules.outsideReads): a schematic wire
  // queues no PCB work, a net class directive does.
  const outsideKept = new WeakMap();
  function othersOf(d, others) {
    const kept = outsideKept.get(d);
    if (kept?.others === others) return kept.token;
    const reads = R()?.outsideReads?.(d, host.project()) ?? null;
    const token = kept && R()?.sameOutsideReads?.(kept.reads, reads) ? kept.token : (kept?.token ?? 0) + 1;
    outsideKept.set(d, {others, reads, token});
    return token;
  }
  // The token stays on this thread: the board worker's mirror reports the journal's own versions to its
  // change summary (edit-summary.js stampOf reads others as "items,fields"), so it is sent journalVersion.
  const journalVersion = d => globalThis.WaffleJournal?.documentVersions?.(d, host.project(), true) ??
    globalThis.WaffleJournal?.verifiedDocumentVersions?.(d, host.project());
  const viewVersion = (d, v) => v?.others === undefined ? v : {...v, others: othersOf(d, v.others)};
  const boardVersion = d => viewVersion(d, journalVersion(d));
  // The journal's outer count moves with every change outside a board's items. Where the journal also
  // counts the records that only changed stored length-tuning meanders (meanders), those are left out:
  // only the tuning tool reads meander records, no rule does, so they do not repeat a whole-board pass.
  // The imported-copper flag stays counted (resolved geometry leaves it out): rules read the pours, which read it.
  const outerOf = v => (globalThis.WaffleJournal?.outerOf ?? globalThis.WaffleFixedJournal?.outerOf)?.(v);
  const boardOuter = (v, fallback) => v ? [v.floor, outerOf(v), v.project, v.parameters, v.library, v.others].join("/") : fallback;
  const versionText = v => v ? [v.floor, v.items, outerOf(v), v.project, v.parameters, v.library, v.others].join("/") : host?.revision?.() ?? 0;
  // The board as it was made, without the copper poured from it: what a refill leaves as it was.
  const authored = d => versionText(boardVersion(d));
  function stamp(d) {
    const v = boardVersion(d);
    return v ? versionText(v) + "/" + v.pours : versionText(v);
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
  const docOf = id => host?.docById?.(id) || visibleBoards().find(d => d.id === id);
  const modelChanges = () => globalThis.WafflePartModels?.changes?.() || globalThis.WaffleKiCadModels?.changes?.() || 0;
  const batchCurrent = d => last?.doc === d && last.stamp === stamp(d) && last.models === modelChanges() && (globalThis.WaffleDRCBodiesLive?.sameFit(d, last, host?.project?.(), journalVersion(d)?.others) ?? true);
  const checksPours = (d, options = onlineMode) => !!R()?.pourChecks(d,options).length;
  const holdsPours = d => !!d.pcbDrawing?.pours?.length || d.items.some(i => i.kind === "polygon");
  const needsPourCheck = d => checksPours(d) && holdsPours(d);
  // On a board with pours the board worker's findings come in two halves while a refill is owed: those that do not depend
  // on the poured copper at once, the others once the copper is there for good (the check's client below). Until then the
  // last found are kept, and count as pending: they can be seen, but not picked. onlineAt: the authored board the first
  // half is of; poursAt: the revision, copper included, that the second is of.
  function halves(d) {
    const state = checks.get(d);
    if (!hosted() || !state) return false;
    const at = authored(d);
    if (state.halvesAt !== at) { state.halvesAt = at; state.halves = holdsPours(d); }
    return state.halves;
  }
  const owesCopper = d => !!globalThis.WafflePolygonPour?.live?.owes?.(d);
  const copperSettled = d => globalThis.WafflePolygonPour?.live?.settled?.(d);
  // Whether a finding depends on the poured copper: the board worker says of which rule types they do (rules.js poured).
  const ofCopper = (state, v) => isPourFinding(v) || v.type === "short" || v.type === "unrouted" || v.type === "netAntennae" || !!state.poured?.includes(v.type);
  // The first half is of the board as it is, and the second is not, or not yet.
  const half = d => { const state = d && checks.get(d); return !!state && state.readyAt !== stamp(d) && state.errorAt !== stamp(d) && state.onlineAt === authored(d) && halves(d); };
  // Of a list of the board's findings, those that are current. The same list while it is the same.
  const freshLists = new WeakMap();
  function fresh(d, list) {
    if (!list?.length || current(d) || dragState?.active && dragState.doc === d) return list || EMPTY;
    if (!half(d)) return EMPTY;
    let kept = freshLists.get(list);
    if (!kept) { const state = checks.get(d); freshLists.set(list, kept = list.filter(v => !ofCopper(state, v))); }
    return kept;
  }
  // A board whose check is on its way keeps its previous findings until the new result publishes;
  // the check store marks them pending. Without a coming check they are withdrawn.
  const checkComing = d => manual?.doc === d || enabled && !homeOpen() && visibleBoards().includes(d);
  const showing = d => current(d) || half(d) || !!d && (checks.get(d)?.netMarkersAt === stamp(d) || checks.get(d)?.pendingAt === stamp(d) && checks.get(d).errorAt !== stamp(d));
  function pending(d) {
    const state = stateFor(d), key = stamp(d);
    if (state.pendingAt === key) return;
    state.readyAt = state.errorAt = state.heldBatch = null;
    state.pendingAt = key;
    if (checkComing(d)) release(d); else withdraw(d);
    publish(d, true);
  }
  // The online findings withdrawn while an edit was being recorded, shown again when the board turns out to be at the
  // revision they were found at: the edit was in another document, and changed nothing that they read.
  function restore(d) {
    const state = checks.get(d), key = stamp(d), found = hosted() && manual?.doc !== d && state?.onlineAt === authored(d) && state.publishedAt === key && state.errorAt !== key;
    if (found) republish(d, state.published);
    return found;
  }
  // Markers are not interactive until the board's result, or their half of it, is current.
  function release(d) {
    const active = shown.get(d.id) || EMPTY, waived = waivedShown.get(d.id) || EMPTY, had = active.length || waived.length;
    const listed = v => active.includes(v) || waived.includes(v), stays = half(d) ? v => !!v && !ofCopper(checks.get(d), v) && listed(v) : () => false, goes = v => listed(v) && !stays(v);
    if (host.doc() === d && had && !stays(globalThis.WaffleDRCInspector?.current?.() ?? focused)) globalThis.WaffleDRCMarkers?.clickedEmpty?.(host);
    if (goes(focused)) focused = null;
    if (goes(hover)) hover = null;
    return had;
  }
  function withdraw(d) {
    const had = release(d);
    writeMarkers(d, null, null, null, true);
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
    const boards = visibleBoards(), skip = d => cleared.get(d) === stamp(d);
    if (boards.some(d => manual?.doc === d)) return checkingText;
    // (what failed stays failed while it is checked again)
    const faults = boards.map(d => checks.get(d)).filter((s, k) => s?.fault && (enabled || s.errorAt === stamp(boards[k])));
    return faults[0]?.fault || (enabled && boards.some(d => !current(d) && !skip(d)) ? checkingText : null);
  }
  const UNAVAILABLE = "DRC unavailable";
  // What the online findings leave out for now, or for good: bodies not judged against each other yet (drc-bodies-live.js).
  function unchecked(boards = host && !homeOpen() ? visibleBoards() : EMPTY) {
    const asking = boards.filter(d => checks.get(d)?.wantsBodies && !batchCurrent(d));
    return !enabled || !asking.length ? null : globalThis.WaffleDRCBodiesLive ? WaffleDRCBodiesLive.note(asking) : {text:checkingText, busy:true};
  }
  const bodiesView = {enabled:() => enabled, boards:() => visibleBoards(), wants:d => checks.get(d)?.wantsBodies, stamp, models:modelChanges, current, idle:d => !manual && (stateFor(d).job?.operation ?? "bodies") === "bodies", others:d => journalVersion(d)?.others,
    check:workerCheck, info:text => host.info?.(text), project:() => host.project(), folder:() => host.folderProject?.(),
    learn:(d, read) => sessions.get(d)?.worker?.running() ? sessions.get(d).worker.learn(read) : Promise.reject(Object.assign(Error("Aborted"), {name:"AbortError"})),
    // again: the heights are to be judged again, by files that came in.
    publish(d, again) {
      const state = checks.get(d);
      if (state) state.seededBodies = null;
      if (current(d) && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
      if (again && !batchCurrent(d)) {state.onlineAt = null; pending(d); schedule();}
      else if (state.wantsStore) WaffleFollow.plan("drc-certs", {doc: d});
    }};
  function modelsChanged(e) {
    const project = host?.project?.(), links = e?.detail?.links;
    if (!project) return;
    for (const d of project.documents) globalThis.WaffleDRCBodiesLive?.invalidate?.(d);
    for (const session of sessions.values()) if (session.worker?.running()) session.worker.dropLinks(links);
    for (const d of project.documents) {
      const s = checks.get(d);
      if (!s) continue;
      s.onlineAt = s.readyAt = null;
      if (manual?.doc !== d) stopJob(d, s);
    }
    invalidateResults();
    if (enabled) { schedule(); globalThis.WaffleDRCBodiesLive?.plan?.(); }
  }
  function bodiesDue(d) {
    if (!(enabled && checks.get(d)?.wantsBodies) && !(last?.doc === d && last.unfit != null && !globalThis.WaffleDRCBodiesLive)) return;
    if (globalThis.WaffleDRCBodiesLive) {WaffleDRCBodiesLive.attach(bodiesView); if (last?.doc === d && !batchCurrent(d)) invalidateResults(); if (WaffleDRCBodiesLive.due(d)) WaffleDRCBodiesLive.plan(); return;}
    globalThis.WaffleLazy.need("WaffleDRCBodiesLive").then(() => {if (last?.doc === d && !batchCurrent(d)) invalidateResults(); bodiesDue(d);}, error => host.info?.(error.message));
  }
  function unavailable(d, error) {
    const state = stateFor(d);
    state.errorAt = stamp(d); state.fault = UNAVAILABLE;
    if (state.pendingAt === state.errorAt) withdraw(d);
    host.info?.(error.message);
    publish(d, true, String(error.message));
  }
  function needsCheck(d) {
    const s = stateFor(d), key = stamp(d);
    if (s.errorAt === key || cleared.get(d) === key) return false;
    if (hosted()) return (s.onlineAt !== authored(d) || halves(d) && s.poursAt !== key) && !(manual?.doc === d && manual.stays());
    const a = s.version, b = boardVersion(d);
    // A batch that omitted an online check leaves the engine unseeded at the same document version.
    return s.engine.at() == null || !a || !b || a.seq < b.floor || a.seq > b.seq || a.items !== b.items || outerOf(a) !== outerOf(b) ||
      a.project !== b.project || a.parameters !== b.parameters || a.library !== b.library || a.pours !== b.pours || a.others !== b.others || s.engine.pending() ||
      s.extra?.F !== extrasFor(d) || s.waivers !== globalThis.WaffleDRCWaivers ||
      s.polygons !== globalThis.WafflePolygonPour || s.paths !== globalThis.WaffleReturnPath;
  }
  function save() {try {globalThis.localStorage?.setItem("atrium-online-drc", JSON.stringify({enabled, budget}));} catch {}}

  const checkingText = "Checking…";
  function adoptNetState(state, netWideVal, version) {
    if (netWideVal !== undefined) state.netWide = netWideVal;
    if (version !== undefined) state.version = version;
    state.waivers = globalThis.WaffleDRCWaivers; state.polygons = globalThis.WafflePolygonPour; state.paths = globalThis.WaffleReturnPath;
  }
  const netIndexFor = (board, state, key = stamp(board)) =>
    state.netIndexAt === key && state.netIndex ? state.netIndex : (state.netIndexAt = key, state.netIndex = R().itemNetIndex?.(board) ?? null);
  // A manual run can wait for its turn, for scope data and derived copper. Only the latest
  // run for this authored board revision can seed the live engine or Messages.
  function run(ctx = {}) {
    cancelPrecommit("run");
    const owner = host;
    if (!owner) return globalThis.WaffleNavHost ? ctx.info?.("Design rule check is unavailable.") :
      globalThis.WaffleEditorWorkflows?.checkDRC(ctx);
    bindProject();
    owner.putMoveBack?.();   // (the check would wait for its end)
    const project = owner.project();
    let d = owner.doc();
    if (d.kind !== "pcb") {
      const board = A().currentBoard(project);
      if (!board) {owner.info("Open a PCB layout to run the design rule check."); return null;}
      owner.selectDocument(board.id); d = owner.doc();
    }
    cleared.delete(d);
    let currentTarget = null;
    const stays = () => host === owner && currentTarget();
    const request = {id:"drc", doc:d, stays};
    const active = () => manual === request && stays();
    const panel = () => globalThis.WaffleMessages;
    const at = {...owner.messageContext?.(), info:owner.info};
    if (ctx.focusMoved) at.focusMoved = ctx.focusMoved;
    const showPanel = (messages, status, actions, focus = false, onActivate) => panel()?.show(at, {title:"Design rule check · " + d.name +
        ((name) => name ? " · rule set " + name : "")(globalThis.WaffleRuleSets?.label(project, d)),
        group:"DRC", detail:true, messages, status, focus, preserve:!focus,
        rerun:() => run({checkMode:ctx.checkMode}), rerunLabel:"Run DRC", rerunTitle:"Run the design rule check again",
        options:() => owner.act("rules"), optionsLabel:"Design rules…", optionsTitle:"Open the design rules", actions, onActivate});
    const finish = (error = null) => {
      if (manual !== request) return null;   // (ended by another, which says so)
      over();
      settle(d);
      if (stays()) {
        const status = error ? "Could not run the design rule check. " + error.message : "Run DRC to check this revision.";
        owner.info(status);
        if (error) unavailable(d, error);
        else publish(d, enabled);
        if (panel()?.detail() === "DRC") showPanel([], status);
      } else if (owner.project() === project && panel()?.detail() === "DRC") {
        showPanel([], "Run DRC to check this revision.");
      }
      if (!error && enabled && owner.project() === project && visibleBoards().includes(d) && !restore(d)) schedule();
      return null;
    };
    const L = globalThis.WaffleLazy;
    const later = (wait, resume) => Promise.resolve(wait).then(() => active() ? resume() : finish(), finish);
    const options = {checkMode:ctx.checkMode, project};
    // The headless engine needs the rule modules the worker carries.
    const editorModules = () => ["WaffleViaStubs","WaffleDRCFixes"].filter(n => !globalThis[n] && L?.modules?.().includes(n));
    // The board is as it was asked, but its versions moved while it was read (its history arrived): it is read again.
    const again = () => (request.retries = (request.retries || 0) + 1) > 2 ? finish() : complete();
    function complete() {
      if (!active()) return finish();
      // Record a just-opened or just-edited board first, as WaffleFollow does: its stamp then
      // keeps one form for the whole run instead of changing from the editor revision to the journal version.
      const U = globalThis.WaffleJournal;
      if (!boardVersion(d)) U?.sync?.();
      const versionAtStart = stamp(d), state = stateFor(d), v = boardVersion(d);
      if (hosted()) {
        return workerCheck(d,"batch",{checkMode:ctx.checkMode,seedOnline:enabled},active).then(publishResult,
          e => e.cancelled && active() ? again() : finish(e.cancelled ? null : e));
      }
      const rules = rulesOf(d, project), api = checker(), prepared = api.prepare(rules, d);
      if (prepared) return later(prepared, complete);
      const entry = U?.changed?.(d), defs = owner.defs();
      try {
        let pours;
        const result = api.batch(d,defs,rules,{...options,connections:() => globalThis.WaffleConnectivity?.inspect(d,defs,v ? U : undefined,{project}),onPours:rows => {pours=rows;}});
        globalThis.WaffleDRCFixes?.augment?.(result,d,defs,options);
        const local = state.engine.seed(d, defs, rules, result.violations, entry?.seq,
          boardOuter(v, entry && U.outer?.()), v?.library, v?.pours, project, {...options,seedOnline:enabled,journal:v ? U : null,summary:result.rules}, owner.boardGeometry?.(d), v?.floor);
        return publishResult({result,pours,list:extraChecks(d,local),seeded:state.engine.seeded()});
      } catch (error) {return finish(error);}
      function publishResult(checked) {
        const {result,seeded,wantsStore} = checked;
        if (!active()) return finish();
        // The authored board is unchanged, but its journal versions or linked models moved while the check ran
        // (a just-opened project settles its journal floor and library once): that result is stale, so check again.
        if (versionAtStart !== stamp(d) || checked.models != null && checked.models !== modelChanges()) {
          return again();
        }
        let [list, pours] = !checked.serials ? [checked.list, checked.pours] : replies().adopt(d, checked, [[checked.list, checked.serials], [checked.pours, checked.pourSerials]]);
        over();
        last = {doc:d, result, stamp:versionAtStart, options, others:journalVersion(d)?.others, unfit:checked.unfit, models:checked.models ?? modelChanges()};
        state.pours = pours;
        state.poursAt = checksPours(d,options) || !checksPours(d) ? stamp(d) : null;
        state.poured = checked.poured;
        // (the batch check's shorts are the whole board's: the markers show them until the next edit)
        if (boardShorts(d)) {state.shorts = result.violations.filter(v => v.type === "short" && !v.poured); list = list.filter(v => v.type !== "short").concat(state.shorts);}
        // (and its un-routed nets and 3D bodies, which the editor keeps apart from the board worker's net-wide findings)
        if (hosted()) state.unrouted = boardUnrouted(d) ? (result.violations || []).filter(v => v.type === "unrouted") : null;
        if (boardShorts(d) || boardUnrouted(d)) connectedTo(d, state, versionAtStart, copperRead(d), copperReaders());
        state.onlineAt = seeded ? authored(d) : null;
        state.wantsStore = wantsStore; state.wantsBodies = enabled ? checked.wantsBodies : null;
        const seededBodies = enabled && hosted() && checked.wantsBodies?.clears ? (result.violations || []).filter(x => x.type === "componentClearance") : null;
        state.seededBodies = seededBodies;
        if (seededBodies) globalThis.WaffleDRCBodiesLive?.seed?.(d, seededBodies); else globalThis.WaffleDRCBodiesLive?.clear?.(d);
        adoptNetState(state, (result.violations || []).filter(x => netWideSet().has(x.type) && !(hosted() && (x.type === "unrouted" || x.type === "componentClearance"))), v);
        state.heldBatch = result.complete !== false && !seeded ? list : null;
        show(d, list, true);
        if (result.complete === false) unavailable(d, Error("Design rule check is incomplete."));
        if (enabled && (hosted() ? !seeded : state.engine.at()==null)) schedule();
        owner.invalidate();
        let expanded = false, unit = owner.units();
        const messages = () => toMessages(result, {doc:d, unit, rules:rulesOf(d, project), expanded, waivedOpen});
        const activate = m => {
          if (!batchCurrent(d)) return false;
          if (m?.ruleSummary) expanded = !expanded;
          else if (m?.waivedSummary) waivedOpen = !waivedOpen;
          else return false;
          panel()?.update("DRC", messages(), {animate:false});
          return true;
        };
        const view = () => showPanel(messages(), result.complete === false ? "Design rule check is incomplete." : null, [
          {label:"Units: " + unit, run:() => {unit = unit === "mm" ? "mil" : "mm"; R().units.remember(unit); view();}},
          {label:"Locate other object", enabled:m => batchCurrent(d) && !!m?.drc?.id && !!m.drc.otherId && m.drc.id !== m.drc.otherId,
            run:m => {if (batchCurrent(d)) panel()?.locate({...m, objectId:m.drc.otherId, point:m.drc.otherAt}, true);}},
          {label:"Report…", title:"Export an HTML report", run:() => {if (batchCurrent(d)) return report(d, result, unit);}}
        ], false, activate);
        last.view = view;
        if (panel()?.detail() === "DRC") view();
        const total = waivers(d) ? WaffleDRCWaivers.apply(d, result).result.total : result.total;
        if (result.complete === false) owner.info(d.name + ": Design rule check is incomplete.");
        else {
          const rest = R().fullyChecked(result) ? "" : ". Not everything was checked; the notes say what";
          owner.info(d.name + ": " + (total ? total + " rule violation" + (total === 1 ? "" : "s") : "no rule violations") + " · " + result.stats.ms + " ms" + rest);
          C.toast((total || rest ? "DRC: " + total + " violation" + (total === 1 ? "" : "s") : "DRC passed · 0 violations") + rest, {kind:total || rest ? "warn" : "ok"});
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
    function begin() {
      currentTarget = WaffleProjectSession.capture(owner, {document:true, revision:true});
      stopJob(d);
      pending(d);
      owner.info(checkingText);
      showPanel([], checkingText, [], true);
      const missing = ["WaffleMessages", "WaffleDRC", "WaffleRuleSets", ...(d.drcWaivers?.length ? ["WaffleDRCWaivers"] : [])]
        .filter(n => !globalThis[n] && L?.modules?.().includes(n)).concat(hosted() ? [] : editorModules());
      return missing.length ? later(L.need(missing), () => {showPanel([], checkingText, [], true); return read();}) : read();
    }
    const answer = inTurn(request, begin, () => null);
    if (asked.includes(request)) {owner.info(checkingText); showPanel([], checkingText, [], true);}
    return answer;
  }
  async function report(d, result, unit) {
    // Waived violations stay in the report, in their own section marked waived.
    const split = waivers(d) ? WaffleDRCWaivers.apply(d, result) : null;
    let html = checker().report(split ? split.result : result, {board:d.name, project:host.project().name, unit, rules:R().effective?.(d, host.project()), ruleSet:globalThis.WaffleRuleSets?.label(host.project(), d) || ""});
    if (split?.waived.length) html = html.replace("</body></html>", WaffleDRCWaivers.reportSection(split.waived, unit) + "</body></html>");
    try {const saved = await host.exportFile((d.name || "Board").replace(/[\\/:*?"<>|]/g, "-") + " DRC.html", html); if (saved !== false) host.info("Design rule check report exported");}
    catch (e) {host.info(e.message);}
  }
  let focused = null, waivedOpen = false;

  // Online DRC after edits: a client of WaffleFollow. A large edit's check
  // continues in idle slices (engine.update mode "partial"), and a newer edit abandons it.
  // (nothing is planned or under way before the view is attached)
  const attached = id => WaffleFollow.clients().includes(id);
  function schedule() {if (attached("drc")) WaffleFollow.plan("drc");}
  // A pass of any of the board's checks that failed.
  const failed = (d, error) => {if (visibleBoards().includes(d)) unavailable(d, error);};
  function cancelChecks() {
    for (const d of checkedProject?.documents || []) if (manual?.doc !== d) stopJob(d);
    fixesLoad?.clear();
    for (const id of ["drc", "pour-drc", "drc-shorts", "drc-bodies", "drc-certs"]) if (attached(id)) WaffleFollow.cancel(id);
  }
  function client(h) {
    globalThis.WaffleChecks?.attach?.(h);
    // The first check of a board records the journal first (unrecorded "sync"): checked against the
    // journal's versions, the first edit after opening is incremental (unrecorded, it was a full check).
    WaffleFollow.client({id:"drc", owner:"drc", key:d => "online-drc:" + d.id, reads:d => hosted() ? authored(d) : stamp(d), unrecorded:"sync", drag:"go",
      // A cold board waits for idle. A committed journal edit can reach the worker before the next paint.
      dispatch:rank => hosted() && rank === "check" && !globalThis.WaffleJournal?.unrecorded?.(),
      // The edit's live pour preview goes first. Receiving a check reply (a copy of every finding, then the
      // markers) takes editor time, so the request leaves in the turn of its rank, after the tile patch painted.
      yields:() => !!globalThis.WafflePolygonPour?.tiles?.previewing,
      rank:d => (hosted() ? stateFor(d).onlineAt : stateFor(d).engine.at()) == null ? "idle" : "check",
      delay:() => globalThis.WafflePower?.efficient?.() ? (globalThis.WafflePower.delay?.(150) ?? 300) : 0,
      enabled:() => enabled, docs:() => visibleBoards(), due:d => needsCheck(d),
      onDocument:bindProject, failed,
      *start(d, slice) {
        if (hosted()) {
          // One pass for an edit: what does not depend on the copper is asked at once, the rest when no refill is owed
          // any more. Both are one request on a board whose copper stays, or that has none.
          let shown = null;
          while (needsCheck(d)) {
            const state = stateFor(d);
            if (state.onlineAt === authored(d) && halves(d) && owesCopper(d)) {yield copperSettled(d); continue;}
            const run = check(slice, d, true, {});
            if (!run) return shown;
            let landed, checked;
            state.landing = new Promise(done => {landed = done;});
            try {
              try {checked = yield run.answer;} catch (e) {if (!e.cancelled) throw e; return run.lost(e);}
              shown = run.land(checked);
              if (!shown) return null;
            } finally {landed();}
          }
          return shown;
        }
        const work = {};
        try {
          for (;;) {
            const r = check(slice, d, true, work);
            if (r?.mode === "connectivity") {yield r.wait ? WaffleFollow.WAIT : undefined; continue;}
            if (r?.mode !== "partial") return r;
            yield;
          }
        } finally {work.connections?.return();}
      }});
    if (!hosted()) pourClient();
    else connectionsClient();
    certsClient();
    WaffleFollow.client({id: "drc-preview", owner: "drc", key: d => "drc-preview:" + d.id, reads: stamp, rank: () => "check", drag: "preview",
      delay: () => PREVIEW_SETTLE_MS,
      enabled: () => enabled && !!dragState,
      docs: () => dragState ? [dragState.doc] : [],
      due: d => !!dragState && dragState.doc === d && !dragState.active,
      *start(d) { if (dragState?.doc === d) previewDrag(); }});
  }
  // Poured copper against other copper, keep-outs and the board edge (drc-pours.js), lazily in idle slices after
  // a refill or a rule change, in short steps. Outputs verify it again before they are made.
  // The board worker checks it with the online rules; a headless caller checks it on its own.
  function pourClient() {
    WaffleFollow.client({id:"pour-drc", owner:"drc", key:d => "pour-drc:" + d.id, reads:stamp, unrecorded:"sync",
      delay:() => globalThis.WafflePower?.efficient?.() ? 2000 : 300,
      enabled:() => enabled, docs:() => visibleBoards(), failed,
      due:(d, o) => {
        if (!d.pcbDrawing?.pours?.length && !d.items.some(i => i.kind === "polygon")) return false;
        if (!globalThis.WaffleDRCPours || !R()) {
          const L = globalThis.WaffleLazy;
          if (!poursLoad && L?.modules?.().includes("WaffleRules")) poursLoad = L.need("WaffleRules").then(() => WaffleFollow.plan("pour-drc", {now:true}), () => {});
          return false;
        }
        return needsPourCheck(d) && stateFor(d).poursAt !== stamp(d) && !(o?.follows && stateFor(d).errorAt === stamp(d));
      },
      start(d) {
        // One session per board (drc-pours.js session()): from the undo journal's change summary since
        // its last completed run, it re-checks what the edit and the refill changed.
        const revision = stamp(d), project = host.project(), first = stateFor(d), U = globalThis.WaffleJournal, v = boardVersion(d);
        const session = WaffleDRCPours.session ? (first.poursSession ??= WaffleDRCPours.session()) : null;
        const it = WaffleDRCOnline.pourSteps(session,d,host.defs(),rulesOf(d,project),project,v,v ? U : null);
        return (function* () {
          let r = it.next();
          while (!r.done) {yield; r = it.next();}
          const state = stateFor(d);
          if (revision !== stamp(d)) return r.value;
          if (r.value.pending) {WaffleFollow.plan("drc", {doc: d}); return r.value;}
          state.poursAt = revision; state.pours = r.value.violations;
          if (state.publishedAt === stamp(d) && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
          return r.value;
        })();
      }});
  }
  // Online Short-Circuit in the editor: the board worker leaves it out (its requests say shorts: false),
  // and the findings come from the editor's connectivity of the whole board (connectivity-live.js, the
  // graph the ratsnest keeps), brought up to date in slices after each edit: a short is one pair of nets
  // on one island, which a check of the objects near an edit cannot tell. Un-Routed Net, the same way (its
  // requests say unrouted: false): its findings are the connectivity's airwires, which the editor has
  // anyway, and they follow the board worker's net-wide findings (onlineNetWide). The pass runs for either.
  const boardShorts = d => hosted() && !!R()?.checkSelected?.(d, "short", onlineMode);
  const boardUnrouted = d => hosted() && !!R()?.checkSelected?.(d, "unrouted", onlineMode);
  // The board's copper as the pass read it: the editor's connectivity joins islands through the pours' contacts
  // only while their copper is current (connectivity-live.js). The regions while it is, the verdict otherwise;
  // null for a board whose pours join nothing. Reading it can sign the whole board: a board in an inactive pane
  // and one being dragged have no kept verdict (polygon-pour.js inspectCopper).
  function copperRead(d) {
    const P = globalThis.WafflePolygonPour;
    if (!P?.inspectCopper || !(P.hasLinkedPours ? P.hasLinkedPours(d.pcbDrawing?.pours) : d.pcbDrawing?.pours?.some(r => r.links?.length > 1))) return null;
    const report = P.inspectCopper(d, host.defs(), {project: host.project()});
    if (report.state === "pending") return "pending";
    return {state: report.state, regions: WaffleCopper.currentRegions(report)};
  }
  function sameCopperRead(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    return a.state === b.state && a.regions.length === b.regions.length && a.regions.every((r, k) => r === b.regions[k]);
  }
  // What that verdict reads beyond the board's revision: the modules it is made with (one can load after the
  // pass), and a folder project's members, for which it is "pending" (awaitCopper). A refill that lands moves
  // the revision; one that fails or is superseded, or live pours switched on or off, changes neither.
  function copperReaders() {
    const P = globalThis.WafflePolygonPour;
    return [P, ...P?.copperModules?.(host, host.project(), globalThis.WaffleJournal) || EMPTY];
  }
  // A drag moves the board's objects in place and records nothing until the drop: the board as last recorded
  // keeps its connectivity, and nothing is read of the one that is moving.
  const dragging = d => host.doc() === d && !!host.drag?.()?.before;
  function connectedTo(d, state, revision, copper, readers) {
    state.unconnectedAt = null; state.connectedAt = revision; state.connectedCopper = copper; state.connectedWith = readers;
    if (copper === "pending") awaitCopper(d);
  }
  // The board's shorts and un-routed nets are those of this revision and of the copper as it reads now. The
  // copper is read again only once something it reads has changed.
  function connectedNow(d, state = stateFor(d)) {
    if (state.connectedAt !== stamp(d)) return false;
    if (dragging(d)) return true;
    const readers = copperReaders(), was = state.connectedWith;
    if (was.length === readers.length && readers.every((m, k) => m === was[k])) return true;
    if (!sameCopperRead(state.connectedCopper, copperRead(d))) return false;
    state.connectedWith = readers;
    return true;
  }
  // Whether that pass has ended for this revision: with its findings, or without new ones when it failed.
  const connectionsIn = (d, state = stateFor(d)) => state.unconnectedAt === stamp(d) || connectedNow(d, state);
  // After each painted frame, whichever document it shows (the editor paints one when a module loads), and
  // when a folder project's member is ready: a visible board whose copper reads differently now, with no edit,
  // gets its pass, once.
  function copperMoved() {
    if (!enabled || !hosted()) return;
    let moved = false;
    for (const d of visibleBoards()) {
      const state = checks.get(d);
      if (state?.connectedAt == null || state.connectedAt !== stamp(d) || connectedNow(d, state)) continue;
      state.connectedAt = null; moved = true;
    }
    if (moved) WaffleFollow.plan("drc-shorts");
  }
  // A pending verdict waits for the rule query module (the live refill asks for it only for the board in the
  // active pane; the editor paints a frame once it has loaded) or for a folder project's members. A member that
  // is ready has every pending board read again: now, or once the board is shown or its drag is over.
  const watchedFolders = new WeakSet();
  function awaitCopper(d) {
    globalThis.WafflePolygonPour?.queryReady?.(d, {project: host.project()}).catch(error => host.info?.(error.message));
    const folder = host.folderProject?.();
    if (!folder?.on || watchedFolders.has(folder)) return;
    watchedFolders.add(folder);
    folder.on(event => {
      if (event !== "loaded" || host.folderProject?.() !== folder) return;
      for (const b of host.project().documents) {
        const state = checks.get(b);
        if (state?.connectedCopper === "pending") state.connectedWith = EMPTY;
      }
      copperMoved();
    });
  }
  let shortsLoad = null;
  function connectionsClient() {
    WaffleFollow.client({id:"drc-shorts", owner:"drc", key:d => "drc-shorts:" + d.id, reads:authored, rank:() => "check", unrecorded:"sync",
      drag:d => dragging(d) ? "pause" : "go",
      enabled:() => enabled, docs:() => visibleBoards(),
      failed(d, error) {
        const state = stateFor(d);
        state.unconnectedAt = stamp(d);
        host.info?.(error.message);
        if (state.publishedAt === stamp(d) && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
      },
      due:(d, o) => {
        if (!R() || !(boardShorts(d) || boardUnrouted(d)) || (o?.follows ? connectionsIn(d) : connectedNow(d))) return false;
        if (globalThis.WaffleConnectivityLive) return true;
        const L = globalThis.WaffleLazy;
        if (!shortsLoad && L?.modules?.().includes("WaffleConnectivityLive"))
          shortsLoad = L.need("WaffleConnectivityLive").then(() => {shortsLoad = null; WaffleFollow.plan("drc-shorts", {now:true});}, error => {shortsLoad = null; if (visibleBoards().includes(d)) unavailable(d, error);});
        return false;
      },
      *start(d) {
        const U = globalThis.WaffleJournal, live = globalThis.WaffleConnectivityLive;
        let revision, project, defs, copper, readers, r;
        do {
          // (they join through the pours: read once the copper is there)
          if (halves(d) && owesCopper(d)) yield copperSettled(d);
          revision = stamp(d); project = host.project(); defs = host.defs(); readers = copperReaders(); copper = copperRead(d);
          // (the ratsnest's pass, when it runs already)
          const work = live.stages(d, defs, U, undefined, {project});
          try {
            for (r = work.next(); !r.done; r = work.next()) yield r.value ? WaffleFollow.WAIT : undefined;
          } finally {work.return();}
        } while (revision !== stamp(d) || copper === "pending" && copperRead(d) !== copper);
        if (!r.value) return null;
        // (the result may be the one the ratsnest holds: it is read, and the findings keep nothing of it)
        const state = stateFor(d), rules = rulesOf(d, project), compiled = R().compiled(d, {rules, defs, project});
        state.shorts = boardShorts(d) ? R().shortFindings(d, defs, rules, r.value, {project, compiled}) : null;
        // (no limit: as the board worker's online engine, which keeps every net-wide finding)
        state.unrouted = boardUnrouted(d) ? R().unroutedFindings(d, defs, rules, r.value, {project, compiled, limit:Infinity}) : null;
        connectedTo(d, state, revision, copper, readers);
        if (state.publishedAt === revision && manual?.doc !== d) {republish(d, state.published); refreshMessages(d);}
        return state.shorts || state.unrouted || EMPTY;
      }});
  }
  // The certificate store for Clearance (drc-certs.js), built in idle slices once a board is checked
  // and again after anything that dropped it (a full check, a rule change beyond its band).
  // (a folder opened and not edited yet has no journal: a second request would send its board worker the whole
  // board again, and the checked state goes with the old one. The first edit's check asks for the store.)
  function certsClient() {
    WaffleFollow.client({id:"drc-certs", owner:"drc", key:d => "drc-certs:" + d.id, reads:certsStamp, unrecorded:"sync",
      delay:() => globalThis.WafflePower?.efficient?.() ? 3000 : 400,
      enabled:() => enabled, docs:() => visibleBoards(), due:d => hosted() ? current(d) && stateFor(d).wantsStore && !stateFor(d).job && !manual && !globalThis.WaffleDRCBodiesLive?.due(d) && !globalThis.WaffleJournal?.verifiedDocumentVersions?.(d, host.project()) : stateFor(d).engine.wantsStore(),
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
          if (needsCheck(board)) WaffleFollow.queue("drc", board, "idle");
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
        WaffleFollow.queue("drc", d, "idle");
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
    if (!holdsBatch(state, key) && (!current(d) || needsCheck(d)) && !restore(d)) pending(d);
    if (hosted()) {
      const at = authored(d), copper = !(halves(d) && owesCopper(d));
      if (state.onlineAt === at && (!copper || !halves(d) || state.poursAt === key)) return scheduled ? null : {mode:"none",violations:state.published,complete:state.errorAt !== key,dirty:0,ms:0};
      const answer = state.job?.operation === "online" && state.job.half === !copper && state.job.key === key ? state.job.promise : workerCheck(d,"online",{checkPours:state.poursAt !== key,...(copper ? null : {copper})},
        () => enabled && !homeOpen() && visibleBoards().includes(d) && manual?.doc !== d);
      // Shown when it lands: for WaffleFollow that is when nothing holds the check any more.
      const land = checked => {
        if (checks.get(d) !== state || authored(d) !== at || !enabled || manual?.doc === d || !visibleBoards().includes(d)) return null;
        if (state.onlineAt === at && (!copper || state.poursAt === key)) return checked;
        const [violations, pours] = replies().adopt(d, checked, [[checked.violations, checked.serials], [checked.pours, checked.pourSerials]]);
        state.onlineAt = at; state.wantsStore = checked.wantsStore; state.poured = checked.poured; state.wantsBodies = checked.wantsBodies;
        if (!checked.wantsBodies) { state.seededBodies = null; globalThis.WaffleDRCBodiesLive?.clear?.(d); }
        if (checked.netWide !== undefined) state.netWide = checked.netWide;
        if (pours) state.pours = pours;
        if (copper) state.poursAt = key;
        else if (checked.gone?.length) {
          // What is kept from the pass before is not of an object that is gone.
          const gone = new Set(checked.gone), here = v => !gone.has(v.id) && !gone.has(v.otherId);
          state.shorts = state.shorts?.filter(here); state.unrouted = state.unrouted?.filter(here);
        }
        if (checked.complete || !holdsBatch(state,key)) republish(d,violations,true);
        else if (!(dragState?.doc === d && dragState.active)) redrawBoard(d);
        if (!checked.complete) unavailable(d, Error("Online design rule check is incomplete."));
        refreshMessages(d);
        return checked;
      };
      const lost = e => {
        if (!e.cancelled) reportFailure(e);
        else if (checks.get(d) === state && enabled && !homeOpen() && visibleBoards().includes(d) && needsCheck(d)) schedule();
        return null;
      };
      return work ? {answer, land, lost} : answer.then(land, lost);
    }
    const loadRules = (p, onDone = schedule) => (rulesLoad ??= Promise.resolve(p).then(() => { rulesLoad = null; onDone(); }, e => { rulesLoad = null; reportFailure(e); }), null);
    const L = globalThis.WaffleLazy;
    if (!R()) return L?.need ? loadRules(L.need("WaffleRules"), () => { if (R()) schedule(); }) : null;
    let r;
    const U = globalThis.WaffleJournal, from = engine.at();
    const ch = deadline && U?.recordedChanges ? U.recordedChanges(d, from, 8192) : U?.changed?.(d, from, 8192);
    const version = boardVersion(d), outer = boardOuter(version, ch?.seq != null ? U.outer?.() : undefined), rules = rulesOf(d, host.project());
    if (!globalThis.WaffleDesignQuery && L?.needsRuleQuery?.(rules, "pcb")) return loadRules(L.need("WaffleDesignQuery"));
    if (rulesLoad) return null;
    const ruleModules = globalThis.WaffleDRC?.prepare?.(rules);
    if (ruleModules) return loadRules(ruleModules, () => { resetCheckDependencies(); schedule(); });
    const readsGeometry = host.hasBoardArtwork?.(d) !== false;
    const wantsLegend = readsGeometry && (!rules.list || rules.list.some(r => r.enabled !== false && (r.type === "silkToMask" || r.type === "boardOutlineClearance" && r.includeOverlay)));
    const legendMods = wantsLegend && L?.need ? ["WaffleMaskOpenings", "WafflePCBTextRich", "WaffleDesignators"].filter(n => !globalThis[n]) : EMPTY;
    if (legendMods.length) return loadRules(L.need(legendMods), () => { resetCheckDependencies(); schedule(); });
    if (d.drcWaivers?.length && !globalThis.WaffleDRCWaivers && L?.modules?.().includes("WaffleDRCWaivers")) {
      waiverLoad ??= L.need("WaffleDRCWaivers").then(() => { waiverLoad = null; schedule(); }, e => { waiverLoad = null; reportFailure(e); });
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
      // service advance that graph independently, without drawing it or blocking the rules pass.
      if (work && live?.stages && version && from == null && R().checkSelected(d, "short", onlineMode)) {
        if (work.key == null) {
          work.key = key;
          work.compiled = R().compiled(d, {rules, defs, project:shared.project});
          if (work.compiled.byType.short.length) work.connections = live.stages(d, defs, U, undefined, {project:shared.project});
        }
        if (work.connections) {
          const step = work.connections.next();
          if (!step.done) {
            work.yielded ||= !!step.value || deadline.expired();
            return {mode:"connectivity", wait:!!step.value};
          }
          work.connections = null;
          if (!step.value) return null;   // the board changed: the next check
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
      if (!scheduled) WaffleFollow.queue("drc", d, "idle");
      return r;
    }
    if (engine.wantsStore?.()) WaffleFollow.plan("drc-certs", {doc: d});
    const hint = ch?.ids && ch.seq != null ? {from, to:ch.seq, ids:ch.ids, items:ch.items, outer} : null;
    const x = state.extra, F = extrasFor(d);
    const reuse = !hint?.ids.size && outer != null && x?.outer === outer && x.F === F &&
      r.mode === "none" && x.list === r.violations;
    let list;
    // The extras read the journal from where their last update ended, so a pass that leaves them out needs no word to them.
    if (reuse) list = x.out;
    else list = extraChecks(d, r.violations, U && {store:U, project:host.project(), settle:false});
    state.extra = outer != null ? {list:r.violations, outer, F, out:list} : null;
    adoptNetState(state, r.netWide, version);
    if (r.complete !== false || !holdsBatch(state, key)) show(d, list);
    if (r.complete === false) unavailable(d, Error("Online design rule check is incomplete."));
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
      if (L?.modules?.().includes("WaffleDRCFixesUI")) L.need("WaffleDRCFixesUI").then(() => retype(type), () => {});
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
      Promise.allSettled([state.job?.promise, state.landing]).then(async () => {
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
    for (const d of boards.values()) if (!current(d) && (shown.has(d.id) || enabled && visible.has(d)) && !restore(d)) pending(d);
    for (const d of checkedProject?.documents || []) {
      const state = checks.get(d), job = state?.job;
      if (job && (!job.stays() || job.operation === "online" && !visible.has(d))) stopJob(d, state);
    }
    // A board that left the view keeps its mirror for a while (sessionFor); one that left the project closes it.
    const documents = new Set(host.project().documents);
    for (const [d, session] of sessions) if (!documents.has(d)) {sessions.delete(d); session.worker?.close();}
    const superseded = !!manual && !manual.stays(), staleDoc = last && !batchCurrent(last.doc) ? last.doc : null;
    if (superseded) {end(manual); if (enabled) schedule();}
    for (const d of boards.values()) settle(d);
    if (staleDoc) {last = null; if (current(staleDoc)) publishNetWide(staleDoc);}
    const M = globalThis.WaffleMessages;
    if ((superseded || staleDoc) && M?.detail() === "DRC" && !manual) M.show(host.messageContext(), {group:"DRC", detail:true, focus:false, preserve:true,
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
  // Whether online checking leaves a type to the batch check of this board: net-wide, or not selected for online.
  const batchAlone = (d, type) => netWideSet().has(type) || R().BATCH_ONLY.has(type) || !R().checkSelected(d, type === "pourClearance" ? "clearance" : type, onlineMode);
  // What a batch check found that the online findings do not hold (those of poured copper come all together).
  function netWideOf(d) {
    if (!batchCurrent(d)) return [];
    const alone = new Map(), poured = !checksPours(d);
    const left = ({type}) => { let a = alone.get(type); if (a === undefined) alone.set(type, a = batchAlone(d, type)); return a; };
    return unwaived(d, (last.result.violations || []).filter(x => x.poured ? poured : left(x)));
  }
  function setEnabled(on) {
    enabled = !!on; save(); C.setChecked("drc-online", enabled);
    if (enabled) { cancelChecks(); checks = new WeakMap(); cleared = new WeakMap(); if (host) { invalidateResults(); schedule(); bindAdaptiveSensors(); } }
    else {
      cancelPrecommit("disabled"); unbindAdaptiveSensors(); restoreDrag();
      cancelChecks();
      for (const d of host?.project().documents || []) {const state = checks.get(d); if (state) state.errorAt = state.fault = null;}
      for (const d of visibleBoards()) if (!batchCurrent(d)) { writeMarkers(d, null, null, null, true); publish(d); }
      host?.invalidate();
    }
    host?.info(enabled ? "Online DRC on: edits are re-checked as you work (budget " + budget + " ms)." : "Online DRC off. Tools → Design rule check still runs the batch checks.");
  }
  // ------------------------------------------------------------------ pre-commit drag preview
  const PREVIEW_SETTLE_MS = 120;
  let dragState = null;
  const clearPreviewTimer = () => { if (attached("drc-preview")) WaffleFollow.cancel("drc-preview"); };
  const snapshotMarkers = doc => ({shown: shown.get(doc.id) ?? null, waived: waivedShown.get(doc.id) ?? null, pub: markerPublications.get(doc.id) ?? null});
  function currentAllViolations(d, state, saved = null) {
    if (saved) return [...(saved.shown || EMPTY), ...(saved.waived || EMPTY)];
    if (shown.has(d.id) || waivedShown.has(d.id)) return [...(shown.get(d.id) || EMPTY), ...(waivedShown.get(d.id) || EMPTY)];
    if (!state.published) return EMPTY;
    return state.pours?.length && checksPours(d) ? state.published.concat(state.pours) : state.published;
  }
  function dragBase(board, state) {
    if (dragState?.saved) return {active: dragState.saved.shown || EMPTY, waived: dragState.saved.waived || EMPTY};
    if (shown.has(board.id) || waivedShown.has(board.id)) return {active: shown.get(board.id) || EMPTY, waived: waivedShown.get(board.id) || EMPTY};
    const raw = currentAllViolations(board, state), c = dragState?.base;
    if (c && c.raw === raw && c.waivers === board.drcWaivers) return c;
    const res = {raw, waivers: board.drcWaivers, ...splitBoard(board, raw)};
    return dragState ? (dragState.base = res) : res;
  }
  function syncDragItems(ds, d, board) {
    if (!ds || !d) return;
    const defs = host.defs(), engineBoxes = stateFor(board).engine?.extents?.();
    const [dx, dy] = !d.slide && Array.isArray(d.lastDelta) ? d.lastDelta : [0, 0];
    for (const i of dragItems(d, board, host?.selection?.())) {
      if (!i?.id || ds.baseDragIds.has(i.id)) continue;
      ds.baseDragIds.add(i.id); ds.dragIds.add(i.id);
      if (ds.oldBoxes.has(i.id)) continue;
      let b = engineBoxes?.get?.(i.id) || WaffleDRCOnline.extent(i, board, defs);
      if (b && !engineBoxes?.get?.(i.id) && (dx || dy) && d.before && d.translation) b = [b[0] - dx, b[1] - dy, b[2] - dx, b[3] - dy];
      if (b) ds.oldBoxes.set(i.id, b);
    }
  }
  function clearTransientViolations() {
    if (!dragState?.active || !dragState.saved) return;
    dragState.active = false;
    const {doc: board, saved, baseDragIds} = dragState;
    dragState.dragIds = new Set(baseDragIds);
    if (saved.shown && baseDragIds?.size) {
      const c = dragState.cleared;
      const rest = c && c.src === saved.shown && c.size === baseDragIds.size ? c.list
        : (dragState.cleared = {src: saved.shown, size: baseDragIds.size, list: saved.shown.filter(v => isPourFinding(v) || (!baseDragIds.has(v.id) && !baseDragIds.has(v.otherId)))}).list;
      writeMarkers(board, rest, saved.waived, () => dragState?.doc === board);
    } else if (saved.shown) shown.set(board.id, saved.shown);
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
  function handleDragSensorEvent(evt) {
    if (!dragState) return;
    const phase = evt?.type ?? evt?.phase;
    if (phase === "cancel") { if (!dragState.drag?.sticky) restoreDrag(); return; }
    dragState.usedSensor = true;
    if (phase === "reset") { clearPreviewTimer(); clearTransientViolations(); }
    else if (phase === "pause") { clearPreviewTimer(); previewDrag(); }
    else if (phase === "commit") clearPreviewTimer();
  }
  function onDragIntent(d) {
    if (!enabled || !host) return;
    const board = host.doc();
    if (board?.kind !== "pcb" || !d || !["move", "resize", "text"].includes(d.kind)) return;
    bindAdaptiveSensors();
    if (dragState?.doc === board && dragState.drag === d) { syncDragItems(dragState, d, board); return; }
    restoreDrag();
    dragState = {doc: board, drag: d, oldBoxes: new Map(), baseDragIds: new Set(), dragIds: new Set(), startStamp: stamp(board), saved: null, active: false, usedSensor: false};
    syncDragItems(dragState, d, board);
  }
  function onDragMove(d) {
    if (!enabled || !host) return;
    const board = host.doc();
    if (board?.kind !== "pcb") return;
    bindAdaptiveSensors();
    const curDrag = d || host.drag?.();
    if (!dragState || dragState.doc !== board || curDrag && dragState.drag !== curDrag) onDragIntent(curDrag);
    else syncDragItems(dragState, curDrag || dragState.drag, board);
    if (!dragState) return;
    clearTransientViolations(); clearPreviewTimer();
    // (The sensor follows a pressed pointer: a move held between two clicks is previewed by the service.)
    const adaptiveSpec = !curDrag?.sticky && canPreview(board) && !!heldBy(curDrag);
    if (!adaptiveSpec && !(globalThis.WaffleAdaptiveSensors?.onDragPause && !d?.sticky && globalThis.WaffleAdaptive?.enabled?.("timing") !== false && dragState.usedSensor)) {
      WaffleFollow.plan("drc-preview");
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
  const isRichText = t => !!t && ((t.font && t.font !== "stroke") || !!t.inverted);
  function hasRichCopperText(board, defs) {
    const onCopper = l => R()?.kit?.copperIndex?.(l) != null, T = globalThis.WafflePCBText;
    for (const i of board?.items || []) {
      if (i?.kind === "label" || i?.kind === "text") { if (isRichText(i) && onCopper(i.layer)) return true; }
      else if (i?.kind === "part") {
        if (T?.placedTexts) { for (const p of T.placedTexts(i, board, defs, onCopper)) if (isRichText(p.source)) return true; }
        else if ((globalThis.Waffle?.placedFootprint?.(defs, i, board)?.shapes || []).some(s => s.kind === "text" && isRichText(s) && onCopper(s.layer))) return true;
      }
    }
    return false;
  }
  let richTextLoad = null;
  function ensureRichTextForPreview(board, defs, refresh) {
    const L = globalThis.WaffleLazy;
    if (globalThis.WafflePCBTextRich || !L?.need || !hasRichCopperText(board, defs)) return true;
    const still = WaffleProjectSession.capture(host, {document: true});
    richTextLoad ??= L.need("WafflePCBTextRich").then(() => { richTextLoad = null; if (enabled && still()) refresh(); }, e => { richTextLoad = null; host?.info?.(e?.message || String(e)); });
    return false;
  }
  function previewDrag(opts = {}) {
    if (!enabled || !host) return null;
    const board = opts.doc || dragState?.doc || host.doc(), d = opts.drag || dragState?.drag || host.drag?.();
    if (board?.kind !== "pcb" || !d) return null;
    if (!R()) {
      rulesLoad ??= globalThis.WaffleLazy?.need?.("WaffleRules").then(() => { rulesLoad = null; if (dragState) previewDrag(); }, () => { rulesLoad = null; });
      return null;
    }
    const defs = opts.defs || host.defs();
    if (!ensureRichTextForPreview(board, defs, () => {
      if (dragState?.doc !== board) return;
      dragState.oldBoxes?.clear();
      stateFor(board).previewCache = null;
      previewDrag();
    })) return null;
    if (dragState?.doc === board && dragState.drag === d) syncDragItems(dragState, d, board);
    const project = host.project(), state = stateFor(board), key = stamp(board);
    // The board as a drop here would leave it, while that is known.
    const next = opts.items ? null : globalThis.WaffleBoardEdit?.afterDrop(d, board, project, defs, O().PREVIEW_MAX_ITEMS);
    const rules = opts.rules || rulesOf(board, project), items = opts.items || next?.rows || dragItems(d, board, host?.selection?.());
    const dp = opts.dragPreview || d.preview || host.dragPreview?.(), oldBoxes = opts.oldBoxes || dragState?.oldBoxes;
    const paneView = board === host.doc?.() ? host.view?.() : host.panes?.().find(p => p.docId === board.id && p.view?.query)?.view;
    const query = typeof paneView?.query === "function" ? box => paneView.query(board, defs, box) : null;
    const pc = state.previewCache?.doc === board && state.previewCache.stamp === key && state.previewCache.defs === defs && state.previewCache.project === project
      ? state.previewCache : (state.previewCache = {doc: board, stamp: key, defs, project, rulesSig: null, compiled: null, boxIndex: null});
    const rulesSig = state.engine ? null : JSON.stringify(rules);
    if (rulesSig && (pc.rulesSig !== rulesSig || !pc.compiled || pc.compiled.diagnostics?.length)) {
      pc.rulesSig = rulesSig;
      pc.compiled = R().compiled(board, {...(rules !== R().stored?.(board, project) ? {rules} : null), defs, project});
    }
    const dragInfo = {items, preview: dp?.preview || null, pushed: dp?.pushed || null, hidden: next?.removed.length ? next.removed : dp?.hidden || null, oldBoxes, project, ...(query ? null : {boxIndex: pc.boxIndex})};
    const pvOpts = {project, ...(query ? {query} : {boxIndexSink: idx => { pc.boxIndex = idx; }}),
      ...(!state.engine && pc.compiled ? {compiled: pc.compiled} : null), getNetIndex: () => netIndexFor(board, state, key)};
    const given = opts.baseViolations, base = given ? null : dragBase(board, state);
    const res = (state.engine?.preview || WaffleDRCOnline.preview)(board, defs, rules, dragInfo, {...pvOpts, baseViolations: given || base.active, waived: base?.waived});
    if (dragState) {
      dragState.dragIds = new Set([...dragState.baseDragIds, ...(res.touchedIds || [])]);
      if (opts.render !== false) {
        let nextShown = res.violations, nextWaived = null;
        if (given) { const s = splitBoard(board, res.violations); nextShown = s.active; nextWaived = s.waived; }
        else if (waivers(board) && (res.local?.length || base.waived.length)) {
          const s = splitBoard(board, res.local);
          nextShown = res.local?.length ? res.kept.concat(s.active) : res.violations;
          nextWaived = base.waived.filter(v => !res.touches(v)).concat(s.waived);
        }
        dragState.saved ??= snapshotMarkers(board); dragState.active = true;
        writeMarkers(board, nextShown, nextWaived, () => dragState?.doc === board);
        redrawBoard(board);
      }
    }
    return res;
  }
  // ------------------------------------------------------------------ on-demand per-net DRC
  function selectedNets(board) {
    const nets = new Set(), ids = toIdSet(host?.selection?.()), netsOf = globalThis.WaffleEditSummary?.netsOf;
    if (ids && board) for (const i of board.items) if (ids.has(i.id)) for (const n of netsOf ? netsOf(i) : [i.net, ...Object.values(i.pinNets || {})]) if (n) nets.add(n);
    if (!nets.size && host?.highlight?.()) nets.add(host.highlight());
    return [...nets];
  }
  function mergeLocalForNet(d, state, checkedNets, freshViolations, {netWideOnly = false, types = null, compiled = null, prevIdx = null, resultNetWide = undefined, complete = true, project = host.project()} = {}) {
    const nwAll = netWideSet(), nwScoped = R().NET_SCOPED_TYPES || [...nwAll], key = stamp(d), netSet = new Set(checkedNets), currIdx = netIndexFor(d, state, key);
    let xs;
    const hits = (v, idx) => (R().violationNets?.(v, idx, compiled, v.xSignal ? (xs ??= globalThis.WaffleXSignals?.list?.(d, undefined, project) || []) : null) || []).some(n => netSet.has(n));
    const sameNet = v => hits(v, currIdx) || (prevIdx && prevIdx !== currIdx && hits(v, prevIdx));
    const updatedNwTypes = new Set((types || nwScoped).filter(t => nwAll.has(t)));
    if (updatedNwTypes.size) state.netWide = resultNetWide !== undefined ? resultNetWide : spliceNetWide(d, state.netWide, freshViolations, netSet, updatedNwTypes, prevIdx ?? currIdx, compiled, project);
    const isPending = state.pendingAt === key || (!current(d) && checkComing(d));
    if (netWideOnly) { publishNetWide(d, isPending); return; }
    const checkedLocal = types ? new Set(types.filter(t => !nwAll.has(t))) : null;
    // (poured copper's findings are apart from the board worker's, under the rule types of its check)
    const checkPours = complete && (hosted() || !!globalThis.WaffleDRCPours);
    const pourChecked = v => checkPours && (!checkedLocal || checkedLocal.has(v.type === "pourClearance" ? "clearance" : v.type));
    const freshLocal = freshViolations.filter(v => !nwAll.has(v.type)), freshPours = freshLocal.filter(v => v.poured);
    if (checkPours && (state.pours?.length || freshPours.length)) state.pours = (state.pours || []).filter(v => !(pourChecked(v) && sameNet(v))).concat(freshPours);
    if ((!checkedLocal || checkedLocal.has("short")) && state.shorts) state.shorts = state.shorts.filter(v => !sameNet(v)).concat(freshLocal.filter(v => v.type === "short" && !v.poured));
    const priorAll = currentAllViolations(d, state);
    const replaced = v => sameNet(v) && (v.poured ? pourChecked(v) : checkedLocal ? checkedLocal.has(v.type) : !nwAll.has(v.type) && !NET_SKIP.has(v.type));
    const nextAll = priorAll.filter(v => !replaced(v)).concat(checkPours ? freshLocal : freshLocal.filter(v => !v.poured));
    if (state.published != null) { state.published = nextAll.filter(v => !v.poured); state.publishedRest = null; }
    if (!current(d) && (nextAll.length || shown.has(d.id) || waivedShown.has(d.id))) state.netMarkersAt = key;
    updateWhileDragging(d, () => { const delta = applyMarkerLists(d, nextAll, () => showing(d)); publish(d, isPending, null, delta); offerFixes(shown.get(d.id)); });
  }
  async function checkNet(target, opts = {}) {
    if (!host) throw Error("DRC view is not attached.");
    const d = opts.doc || host.doc();
    if (d?.kind !== "pcb") { host.info?.("Open a PCB layout to run DRC on a net."); return null; }
    const nets = [...new Set((typeof target === "string" ? [target] : Array.isArray(target) || target instanceof Set ? [...target] : selectedNets(d)).filter(Boolean))];
    if (!nets.length) { host.info?.("Select an object on a net or highlight a net to run DRC."); return null; }
    host.putMoveBack?.();
    const project = host.project(), defs = host.defs(), state = stateFor(d), prevIdx = state.netIndex; let key = stamp(d);
    const current = () => host.project() === project && checks.get(d) === state && key === stamp(d) &&
      (opts.doc ? project.documents.includes(d) : host.doc() === d);
    let result, checkedNets, compiled = opts.compiled || null;
    if (!R() && globalThis.WaffleLazy?.need) {
      await WaffleLazy.need(hosted() ? ["WaffleRules"] : ["WaffleRules", "WaffleDRC"]);
      if (!current()) return null;
    }
    if (hosted()) {
      // Overtaken by an edit, another check of a net or Clear DRC markers: there is nothing to show.
      const checked = await boardCheck(d, "nets", () => {
        key = stamp(d);   // the board as it is read, at its turn
        return {nets, types: opts.types, netWideOnly: opts.netWideOnly};
      }).done.catch(e => { if (!e.cancelled) throw e; });
      if (!checked || !current()) return null;
      result = checked.result; checkedNets = result?.checkedNets || checked.checkedNets || nets;
      compiled ||= R().compiled(d, {rules: opts.rules || rulesOf(d, project), defs, project});
    } else {
      const rules = opts.rules || rulesOf(d, project), api = checker(), prepared = api?.prepare?.(rules, d);
      if (prepared) await prepared;
      if (!current()) return null;
      compiled ||= R().compiled(d, {rules, defs, project});
      const nwOpts = {project, types: opts.types, netWideOnly: opts.netWideOnly, compiled, ...(state.netIndexAt === key && state.netIndex ? {netIndex: state.netIndex} : null)};
      result = (state.engine?.checkNets || api.checkNets)(d, defs, rules, nets, nwOpts);
      checkedNets = result.checkedNets || nets;
    }
    mergeLocalForNet(d, state, checkedNets, result?.violations || [], {
      netWideOnly: opts.netWideOnly, types: opts.types, compiled, prevIdx, resultNetWide: result?.netWide, complete: result?.complete !== false, project
    });
    if (!(dragState?.doc === d && dragState.active)) redrawBoard(d);
    const total = result?.total ?? result?.violations?.length ?? 0, label = nets.length === 1 ? "Net " + nets[0] : nets.length + " nets";
    const count = total + " violation" + (total === 1 ? "" : "s"), rest = !result || R().fullyChecked(result) ? "" : ". Not everything was checked";
    host.info?.(label + ": " + (total ? total + " DRC violation" + (total === 1 ? "" : "s") : "no DRC violations") + rest + (rest && result.unassessed?.length ? ": " + result.unassessed.map(u => Waffle.units.told(u, "text", host.units?.())).join(" ") : ""));
    if (typeof document !== "undefined") C.toast?.(label + (total || rest ? " DRC: " + count + rest : " DRC passed · 0 violations"), {kind: total || rest ? "warn" : "ok"});
    return {...result, nets, checkedNets, netWide: state.netWide || []};
  }

  // ------------------------------------------------------------------ speculative pre-commit DRC preview
  const PRECOMMIT_CHANNEL = "precommit-drc";
  const PRECOMMIT_FALLBACK_MS = 110;
  const precommit = {handle: null, signature: "", doc: null, violations: null, checkedIds: null, meta: null};
  let precommitUnsub = null, adaptiveReadyCleanup = null, moveEndUnsub = null;

  function hidesCommittedFor(doc, checkedIds) {
    const base = doc && checkedIds?.size ? shown.get(doc.id) : null;
    return !!base?.some(v => v && (checkedIds.has(v.id) || checkedIds.has(v.otherId)));
  }
  function clearPrecommitPreview(redraw = true) {
    const prevDoc = precommit.doc;
    const hadVisual = !!(precommit.violations?.length) || hidesCommittedFor(prevDoc, precommit.checkedIds);
    precommit.handle = precommit.doc = precommit.violations = precommit.checkedIds = precommit.meta = null;
    precommit.signature = "";
    if (redraw && hadVisual && prevDoc && host) redrawBoard(prevDoc);
  }
  function cancelPrecommit(reason = "cancel") {
    globalThis.WaffleAdaptive?.cancelSpeculation?.(PRECOMMIT_CHANNEL, reason);
    clearPrecommitPreview();
  }
  function cancelPrecommitAsMiss(reason, meta) {
    const hadPreview = !!(precommit.handle || precommit.doc || precommit.violations !== null);
    const savedMeta = meta || precommit.meta;
    const cancelledInFlight = !!globalThis.WaffleAdaptive?.cancelSpeculation?.(PRECOMMIT_CHANNEL, "user");
    clearPrecommitPreview();
    if (hadPreview && !cancelledInFlight) {
      globalThis.WaffleAdaptive?.timing?.recordOutcome?.(PRECOMMIT_CHANNEL, "miss", {
        reason,
        ...(savedMeta ? {tool: savedMeta.tool, pointerType: savedMeta.pointerType} : null)
      });
    }
  }
  // The objects of a drag whose drop this preview can show (nothing is worked out yet: this is asked on every move).
  // What the router has a session for is previewDrag()'s.
  const heldBy = drag => drag?.reroute ? null : globalThis.WaffleBoardEdit?.inHand(drag);
  function canPreview(doc) {
    return enabled && !homeOpen() && doc?.kind === "pcb" &&
      !!R()?.drc && typeof O()?.previewTentative === "function" &&
      !globalThis.WafflePower?.idle?.() &&
      !!globalThis.WaffleAdaptive?.enabled?.("timing") &&
      typeof globalThis.WaffleAdaptive?.speculate === "function";
  }
  function onDragPause(event) {
    if (!event || !host) return;
    if (event.type === "reset" || event.type === "cancel") { cancelPrecommitAsMiss(event.reason || event.type, event); return; }
    if (event.type === "commit") {
      if (event.outcome === "hit") {
        const hadHit = !!(precommit.handle && !precommit.handle.skipped && Array.isArray(precommit.violations));
        globalThis.WaffleAdaptive?.cancelSpeculation?.(PRECOMMIT_CHANNEL, "commit");
        clearPrecommitPreview();
        if (hadHit) globalThis.WaffleAdaptive?.timing?.recordOutcome?.(PRECOMMIT_CHANNEL, "hit", {
          pauseMs: event.pauseMs, leadMs: event.leadMs, thresholdMs: event.thresholdMs,
          tool: event.tool, pointerType: event.pointerType
        });
      } else if (event.outcome === "late") {
        const doc = host.doc?.(), held = heldBy(host.drag?.());
        const eligible = event.docKind !== "schematic" && canPreview(doc) &&
          !!held && held.length <= O().PREVIEW_MAX_ITEMS;
        clearPrecommitPreview();
        if (eligible) globalThis.WaffleAdaptive?.timing?.recordOutcome?.(PRECOMMIT_CHANNEL, "late", {
          pauseMs: event.pauseMs, thresholdMs: event.thresholdMs, tool: event.tool, pointerType: event.pointerType
        });
      } else { clearPrecommitPreview(); }
      return;
    }
    if (event.type !== "pause" || !enabled || homeOpen()) return;
    bindProject();
    const doc = host.doc?.();
    if (!canPreview(doc)) return;
    const defs = host.defs?.(), project = host.project?.();
    if (!ensureRichTextForPreview(doc, defs, () => { if (host?.drag?.()) onDragPause(event); })) return;
    // What a drop here would leave different on the board, or null when that is not known.
    const next = globalThis.WaffleBoardEdit?.afterDrop(host.drag?.(), doc, project, defs, O().PREVIEW_MAX_ITEMS);
    if (!next) return;
    const rev = host.revision?.() ?? stamp(doc);
    const sig = JSON.stringify([doc.id, rev, next.rows, next.removed]);
    const rules = rulesOf(doc, project), unit = host.units?.() || "mm", changedIds = [...next.rows.map(i => i.id), ...next.removed];
    let ran = undefined, cancelled = false;
    const handle = globalThis.WaffleAdaptive.speculate({
      channel: PRECOMMIT_CHANNEL, signature: sig, priority: "background",
      run(signal) {
        if (signal?.aborted || cancelled || !enabled || !host || host.doc?.() !== doc) return (ran = null);
        const res = O().previewTentative(doc, defs, rules, changedIds, {next, project, budgetMs: Math.min(20, budget), unit});
        const list = res?.violations || [];
        if (signal?.aborted || cancelled || res?.skipped || res?.partial && !list.length) return (ran = null);
        return (ran = {violations: list, partial: !!res?.partial});
      },
      onCancel(reason) {
        cancelled = true;
        clearPrecommitPreview();
        if (reason === "user" || reason === "replaced") {
          globalThis.WaffleAdaptive?.timing?.recordOutcome?.(PRECOMMIT_CHANNEL, "miss", {
            reason, tool: event.tool, pointerType: event.pointerType
          });
        }
      }
    });
    if (handle && handle === precommit.handle && precommit.signature === sig) return;
    if (!handle || handle.skipped || cancelled) { clearPrecommitPreview(); return; }
    const priorDoc = precommit.doc, checkedIds = new Set(changedIds);
    const priorActive = !!(precommit.violations?.length) || hidesCommittedFor(priorDoc, precommit.checkedIds);
    Object.assign(precommit, {handle, signature: sig, doc, violations: null, checkedIds: null, meta: {tool: event.tool, pointerType: event.pointerType}});
    const applyPreview = out => {
      if (precommit.handle !== handle || precommit.signature !== sig || precommit.doc !== doc || !enabled || host?.doc?.() !== doc) return;
      const list = Array.isArray(out) ? out : (Array.isArray(out?.violations) ? out.violations : null);
      const isPartial = !!(out && !Array.isArray(out) && out.partial);
      if (list) {
        precommit.violations = list;
        precommit.checkedIds = isPartial ? null : checkedIds;
        if (list.length || priorActive || hidesCommittedFor(doc, precommit.checkedIds)) redrawBoard(doc);
        if (priorActive && priorDoc && priorDoc !== doc) redrawBoard(priorDoc);
      } else {
        handle.cancel?.("empty");
        clearPrecommitPreview(false);
        if (priorActive) redrawBoard(priorDoc || doc);
      }
    };
    if (ran !== undefined) applyPreview(ran);
    else if (typeof handle.promise?.then === "function") {
      if (priorActive) redrawBoard(priorDoc || doc);
      handle.promise.then(applyPreview, () => {});
    } else if (priorActive) redrawBoard(priorDoc || doc);
  }
  function unbindAdaptiveSensors() {
    try { precommitUnsub?.(); } catch {}
    precommitUnsub = null;
    try { adaptiveReadyCleanup?.(); } catch {}
    adaptiveReadyCleanup = null;
  }
  function onAdaptiveDragPause(event) {
    if (!event || !host) return;
    const doc = host.doc?.(), adaptiveOwned = !!(precommit.handle || precommit.doc || precommit.violations !== null) ||
      (canPreview(doc) && !!heldBy(host.drag?.()));
    if (adaptiveOwned) { if (dragState) clearPreviewTimer(); onDragPause(event); return; }
    handleDragSensorEvent(event);
  }
  function bindAdaptiveSensors() {
    if (precommitUnsub || !enabled) return;
    const sensors = globalThis.WaffleAdaptiveSensors;
    if (typeof sensors?.onDragPause === "function") {
      try { adaptiveReadyCleanup?.(); } catch {}
      adaptiveReadyCleanup = null;
      precommitUnsub = sensors.onDragPause(onAdaptiveDragPause, {consumer: PRECOMMIT_CHANNEL, fallbackMs: PRECOMMIT_FALLBACK_MS});
      return;
    }
    if (!adaptiveReadyCleanup && typeof globalThis.addEventListener === "function") {
      const onReady = () => { adaptiveReadyCleanup = null; bindAdaptiveSensors(); };
      globalThis.addEventListener("waffle-adaptive-sensors-ready", onReady, {once: true});
      adaptiveReadyCleanup = () => { try { globalThis.removeEventListener?.("waffle-adaptive-sensors-ready", onReady); } catch {} };
    }
  }

  // ------------------------------------------------------------------ markers
  let markerLoad = null;
  const markerAttempts = new WeakSet();
  function markerModule(d, forPreview = false) {
    if (globalThis.WaffleDRCMarkers) return WaffleDRCMarkers;
    const L = globalThis.WaffleLazy, key = forPreview ? precommit.violations : markerPublications.get(d.id), owner = host;
    if (!homeOpen() && key && !markerAttempts.has(key) && !markerLoad && L?.modules?.().includes("WaffleDRCMarkers")) {
      markerAttempts.add(key);
      markerLoad = L.need("WaffleDRCMarkers").then(() => {
        if (host === owner && !homeOpen()) for (const board of visibleBoards())
          if ((current(board) && markerPublications.has(board.id)) || (precommit.doc === board && precommit.violations?.length)) redrawBoard(board);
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
    if (d?.id !== pane.docId || !current(d) && !half(d)) return null;
    return WaffleDRCMarkers.groupAt(host, pane, shown.get(d.id), clientX, clientY, waivedShown.get(d.id), publication, focused, hover, current(d) ? null : v => !ofCopper(checks.get(d), v)) || null;
  }
  const markerAt = (pane, x, y) => groupAt(pane, x, y)?.v || null;

  function attach(h) {
    cancelPrecommit("attach"); unbindAdaptiveSensors(); restoreDrag();
    if (moveEndUnsub) { try { moveEndUnsub(); } catch {} moveEndUnsub = null; }
    host = h;
    bindProject();
    for (const [ev, fn, opts] of [
      ["change", () => { cancelPrecommit("change"); invalidateResults(); }, {frame: true}],
      ["document", () => { cancelPrecommit("document"); restoreDrag(); invalidateResults(); }],
      ["replace", () => { cancelPrecommit("replace"); bindProject(); }],
      ["frame", () => copperMoved()],
      ["move-intent", onDragIntent],
      ["move-preview", onDragMove]
    ]) host.on?.(ev, fn, opts);
    const offMoveEnd = host.on?.("move-end", () => {
      if (precommit.handle || precommit.doc || precommit.violations !== null) cancelPrecommitAsMiss("move-end", precommit.meta);
      onDragEnd();
    });
    moveEndUnsub = typeof offMoveEnd === "function" ? offMoveEnd : null;
    host.registerAction("drc-online", () => setEnabled(!enabled));
    host.registerAction("drc-check-net", net => checkNet(net));
    host.registerAction("drc-clear", () => { clearAllMarkers(false, "clear"); host.invalidate(); globalThis.WaffleMessages?.clear?.("DRC"); host.info("DRC markers cleared."); });
    host.registerAction("drc-waivers", async () => {
      if (!globalThis.WaffleDRCWaivers) {
        const current = WaffleProjectSession.capture(host, {document:true});
        try { await globalThis.WaffleLazy?.need?.("WaffleDRCWaivers"); } catch (e) { if (current()) host.info(e.message); return; }
        if (!current()) return;
      }
      globalThis.WaffleDRCWaivers?.manage(host, refresh);
    });
    host.addRenderer(d => {
      if (d.kind !== "pcb") return null;
      bindProject();
      if (homeOpen()) return null;
      const hasPreview = precommit.doc === d && Array.isArray(precommit.violations);
      const publication = markerPublications.get(d.id);
      const dragPreview = !!(dragState?.active && dragState.doc === d);
      const hasCommitted = !!publication && (dragPreview || showing(d));
      if (!hasPreview) {
        if (!hasCommitted) return null;
        return markerModule(d)?.renderFor(host, d, shown.get(d.id), {focused, hover, waived: waivedShown.get(d.id), publication, preview: dragPreview}) || null;
      }
      const preview = precommit.violations.length ? precommit.violations : null;
      if (!hasCommitted && !preview) return null;
      const checkedIds = precommit.checkedIds;
      const rawBase = hasCommitted ? (shown.get(d.id) || EMPTY) : EMPTY;
      const filtered = checkedIds?.size && rawBase.length
        ? rawBase.filter(v => !checkedIds.has(v.id) && !checkedIds.has(v.otherId))
        : rawBase;
      const projected = !!preview || filtered.length !== rawBase.length;
      const list = preview ? (filtered.length ? filtered.concat(preview) : preview) : (projected ? filtered : rawBase);
      const waived = hasCommitted ? waivedShown.get(d.id) : null;
      if (!list.length && !waived?.length) return null;
      return markerModule(d, !!preview)?.renderFor(host, d, list, {focused, hover, waived, publication: projected ? null : publication}) || null;
    });
    if (enabled) bindAdaptiveSensors();
    client(host);
    schedule();
    if (typeof document === "undefined") return;
    C.setChecked("drc-online", enabled);
    // Hover and click on markers in any pane: drc-markers.js writes the status-bar line and opens
    // the Violation inspector on a click (or, with the Altium-style preference, the popover).
    const paneOf = c => host.panes().find(p => p.canvas === c), M = () => globalThis.WaffleDRCMarkers;
    document.addEventListener("pointermove", e => {
      const p = e.target?.tagName === "CANVAS" && !e.buttons ? paneOf(e.target) : null, v = p ? markerAt(p, e.clientX, e.clientY) : null;
      if (v !== hover) { hover = v; host.invalidate(); }
      M()?.hovered?.(host, v, e);
    }, {passive: true});
    document.addEventListener("pointerleave", () => M()?.hovered?.(host, null), true);
    document.addEventListener("pointerdown", e => {
      const p = paneOf(e.target), v = p && markerAt(p, e.clientX, e.clientY);
      const took = C.press(host, e, v && (() => {
        if (p.active === false && !host.activatePane?.(p)) return;
        focused = v; M()?.lightShort?.(host, v); host.invalidate();
        M()?.clicked?.(host, v);
      }));
      if (took === false && host.tool() === "select") M()?.clickedEmpty?.(host);
    }, true);
  }
  C?.ready(attach);
  for (const ev of ["atrium-kicad-models-change", "atrium-kicad-models-refresh"]) globalThis.addEventListener?.(ev, modelsChanged);
  const liveMap = (map, docId) => { const d = docOf(docId); return d ? fresh(d, map.get(docId)) : EMPTY; };
  return {toMessages, online, signature, reachOf, pick, run, check, boardCheck, checkNet, previewDrag, cancelDragPreview: restoreDrag,
    precommitPreview: () => precommit.violations ? precommit.violations.slice() : null,
    refresh, setEnabled, enabled: () => enabled, budget: () => budget,
    setBudget(ms) { budget = Math.max(5, Number(ms) || 30); cancelChecks(); save(); if (host) { checks = new WeakMap(); schedule(); } },
    retype, batchAlone: (docId, type) => { const d = docOf(docId); return !!d && batchAlone(d, type); }, violations: docId => liveMap(shown, docId), waived: docId => liveMap(waivedShown, docId),
    netWide: docId => { const d = visibleBoards().find(x => x.id === docId) || host?.docById?.(docId); if (!d) return EMPTY; if (batchCurrent(d)) return netWideOf(d);
      const list = unwaived(d, onlineNetWide(d) || EMPTY); return half(d) ? fresh(d, list) : list; },
    published: docId => shown.get(docId) || ((d => d && checks.get(d)?.published ? unwaived(d, checks.get(d).published) : EMPTY)(host?.docById?.(docId) || visibleBoards().find(x => x.id === docId))),
    focused: () => focused, focus(v) { focused = v || null; globalThis.WaffleDRCMarkers?.lightShort?.(host, focused); host?.invalidate(); },
    markerAt, groupAt, status, unchecked, attachedProject: () => host?.project?.() || null, get NET_WIDE() { return netWideSet(); }, attach};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleDRCView;
