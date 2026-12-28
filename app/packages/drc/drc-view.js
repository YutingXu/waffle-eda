"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// DRC in the docked Messages panel, violation markers on the board, and online DRC.
//
// Tools → Run design rule check runs every rule (WaffleRules.drc) and lists the result in
// Messages (grouped "DRC", one row per violation plus a rule summary) with Run DRC,
// Rules… and Report… buttons. The board shows each violation Altium-style: the
// offending primitives outlined plus a marker glyph at `at` (drc-markers.js). Hovering a
// marker writes one line in the status bar; clicking it opens the Violation inspector
// (drc-inspector.js) in the Properties pane. Nothing pops up over the board.
//
// Online DRC (Tools → Online DRC, on by default) rechecks the objects an edit touched and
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
    const passed = result.rules.filter(r => !r.count), rule = r => ({class:"Info", source:"Rule summary", text:(checker()?.describe?.(r, rules, unit) || r.description || r.name) + ": " + (r.count ? r.count + " violation" + (r.count === 1 ? "" : "s") : "passed"),
      document:doc?.name || "", documentId:doc?.id, time});
    for (const r of result.rules) if (r.count) rows.push(rule(r));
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
  const splitBoard = (d, list) => {
    if (!list?.length || !waivers(d)) return {active: list || EMPTY, waived: EMPTY};
    const s = WaffleDRCWaivers.split(d, list);
    return {active: s.active, waived: s.waived.length ? s.waived.map(waivedCopy) : EMPTY};
  };
  const waiverNamedCache = new WeakMap();
  function waiverMeta(d, outerKey) {
    const ws = d?.drcWaivers;
    if (!ws?.length) return null;
    let m = outerKey != null ? waiverNamedCache.get(ws) : null;
    if (!m || m.len !== ws.length || m.outer !== outerKey) {
      const ids = new Set(), F = globalThis.WaffleFindings, nw = netWideSet();
      let hasCopper = false, hasUnscoped = false;
      for (const w of ws) {
        if (!w || typeof w !== "object") continue;
        if (w.copper) hasCopper = true;
        const isNetWide = !!(F?.check?.(w.check)?.netWide || nw.has(String(w.check || "").replace(/^layout\./, "")));
        if (!Array.isArray(w.objects) || !w.objects.length || isNetWide) hasUnscoped = true;
        else for (const id of w.objects) ids.add(id);
      }
      m = {len: ws.length, outer: outerKey, ids, hasCopper, hasUnscoped};
      if (outerKey != null) waiverNamedCache.set(ws, m);
    }
    return m;
  }
  function waiverObjectsClean(d, prev) {
    const U = globalThis.WaffleJournal;
    if (U?.unrecorded?.()) return false;
    const v = U?.documentVersions?.(d);
    if (!v || prev.waiverSeq == null || prev.waiverSeq < v.floor) return false;
    const outer = outerOf(v);
    if (outer == null || prev.waiverOuter !== outer || prev.waiverLibrary !== (v.library ?? null) ||
        prev.waiverProject !== (v.project ?? null) || prev.waiverCount !== (d.drcWaivers?.length || 0)) return false;
    const m = waiverMeta(d, outer);
    if (!m || m.hasUnscoped) return false;
    if (m.hasCopper && v.pours !== prev.waiverPours) return false;
    if (prev.waiverSeq === v.seq) return true;
    const ch = U.recordedChanges?.(d, prev.waiverSeq);
    if (!ch?.ids) return false;
    for (const id of ch.ids) if (m.ids.has(id)) return false;
    return true;
  }
  function diffSmall(before, after) {
    const aMap = new Map(before.map((x, i) => [x, i])), bSet = new Set(after), gone = [], added = [], addedAt = [];
    for (const x of before) if (!bSet.has(x)) gone.push(x);
    let last = -1, keptOrdered = true;
    for (let i = 0; i < after.length; i++) {
      const x = after[i], p = aMap.get(x);
      if (p === undefined) { added.push(x); addedAt.push(i); }
      else { if (p < last) keptOrdered = false; last = p; }
    }
    return {gone, added, addedAt, exact: true, keptOrdered};
  }
  // Shared ordered diff core for both worker partial replies (serial keys) and headless online updates (object keys).
  // Handles deletions, mid-list insertions, and swap-remove moves in O(N) without Map/Set allocations on ordered inputs.
  function orderedDiff(oldList, oldKeys, newKeys, {ownMap = null, buildList = false, resolveAdded}) {
    const m = oldKeys ? oldKeys.length : 0, n = newKeys.length;
    const list = buildList ? new Array(n) : null;
    const skipped = [], skippedKeys = [], added = [], addedKeys = [], addedAt = [], moved = [], movedAt = [];
    let o = 0, keptOrdered = !!oldList, oldPos = null, movedKeys = null;
    const buildOldPos = () => {
      if (!oldPos) { oldPos = new Map(); for (let w = 0; w < m; w++) oldPos.set(oldKeys[w], w); }
      return oldPos;
    };
    const nextAligns = k => {
      if (k + 1 >= n) return true;
      const nx = newKeys[k + 1];
      for (let w = o, end = Math.min(o + 16, m); w < end; w++) if (oldKeys[w] === nx) return true;
      return false;
    };
    for (let k = 0; k < n; k++) {
      const key = newKeys[k];
      if (o < m && oldKeys[o] === key) {
        if (list) list[k] = oldList[o];
        o++;
        continue;
      }
      let j = -1;
      if (keptOrdered && oldKeys) {
        for (let w = o, end = Math.min(o + 64, m); w < end; w++) if (oldKeys[w] === key) { j = w; break; }
      }
      if (j >= o) {
        if (list) list[k] = oldList[j];
        for (let w = o; w < j; w++) { skipped.push(oldList[w]); skippedKeys.push(oldKeys[w]); }
        o = j + 1;
        continue;
      }
      const inOwn = ownMap ? ownMap.has(key) : (oldKeys ? buildOldPos().has(key) : false);
      if (inOwn) {
        const kept = ownMap ? ownMap.get(key) : oldList[buildOldPos().get(key)];
        if (list) list[k] = kept;
        if (keptOrdered && oldKeys) {
          if (nextAligns(k) && moved.length < 256) {
            moved.push(kept); movedAt.push(k); (movedKeys ??= new Set()).add(key);
          } else {
            j = buildOldPos().get(key) ?? -1;
            if (j >= o) {
              for (let w = o; w < j; w++) { skipped.push(oldList[w]); skippedKeys.push(oldKeys[w]); }
              o = j + 1;
            } else if (moved.length < 256) {
              moved.push(kept); movedAt.push(k); (movedKeys ??= new Set()).add(key);
            } else {
              keptOrdered = false;
              if (!buildList) return null;
            }
          }
        }
      } else {
        const v = resolveAdded(key, k);
        if (v === undefined) return null;
        if (list) list[k] = v;
        added.push(v); addedKeys.push(key); addedAt.push(k);
      }
    }
    let gone = skipped, goneKeys = skippedKeys;
    if (oldList) {
      if (keptOrdered) {
        for (let w = o; w < m; w++) { skipped.push(oldList[w]); skippedKeys.push(oldKeys[w]); }
        if (movedKeys) {
          gone = []; goneKeys = [];
          for (let i = 0; i < skipped.length; i++) if (!movedKeys.has(skippedKeys[i])) { gone.push(skipped[i]); goneKeys.push(skippedKeys[i]); }
        }
      } else {
        if (!buildList) return null;
        gone = []; goneKeys = [];
        const present = new Set(newKeys);
        for (let w = 0; w < m; w++) if (!present.has(oldKeys[w])) { gone.push(oldList[w]); goneKeys.push(oldKeys[w]); }
      }
    }
    const delta = oldList ? {from: oldList, gone, added, addedAt: keptOrdered ? addedAt : null, moved: keptOrdered ? moved : null, movedAt: keptOrdered ? movedAt : null, exact: true, keptOrdered} : null;
    return {list, delta, goneKeys, addedKeys, added};
  }
  function diffOrdered(before, after) {
    if (before === after) return {from: before, gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, exact: true, keptOrdered: true};
    if (!before || !after) return null;
    if (before.length === after.length) {
      let k = 0;
      while (k < after.length && before[k] === after[k]) k++;
      if (k === after.length) return {from: before, gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, exact: true, keptOrdered: true};
    }
    return orderedDiff(before, before, after, {resolveAdded: v => v})?.delta ?? null;
  }
  const concatParts = (...parts) => {
    let out = null, owned = false;
    for (const p of parts) {
      if (!p?.length) continue;
      if (!out) out = p;
      else if (owned) out.push(...p);
      else { out = out.concat(p); owned = true; }
    }
    return out || EMPTY;
  };
  function composeDelta(prev, rest, pours, found, deltas) {
    if (!prev) return null;
    const rD = rest === prev.rest ? {gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, keptOrdered: true}
      : deltas?.v?.from === prev.rest ? deltas.v : null;
    if (!rD) return null;
    const pD = pours === prev.pours ? {gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, keptOrdered: true}
      : deltas?.p?.from === prev.pours ? deltas.p
      : prev.pours.length + pours.length <= 256 ? diffSmall(prev.pours, pours) : null;
    if (!pD) return null;
    const fD = found === prev.found ? {gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, keptOrdered: true}
      : prev.found.length + found.length <= 256 ? diffSmall(prev.found, found) : null;
    if (!fD) return null;
    const gone = concatParts(rD.gone, pD.gone, fD.gone), added = concatParts(rD.added, pD.added, fD.added);
    const moved = concatParts(rD.moved, pD.moved, fD.moved);
    const keptOrdered = !!(rD.keptOrdered && pD.keptOrdered && fD.keptOrdered);
    let addedAt = null, movedAt = null;
    if (keptOrdered) {
      const pOff = rest.length, fOff = pOff + pours.length;
      if (!pD.added.length && !fD.added.length) addedAt = rD.addedAt || EMPTY;
      else {
        addedAt = [];
        for (const p of rD.addedAt || EMPTY) addedAt.push(p);
        for (const p of pD.addedAt || EMPTY) addedAt.push(p + pOff);
        for (const p of fD.addedAt || EMPTY) addedAt.push(p + fOff);
      }
      if (!pD.moved?.length && !fD.moved?.length) movedAt = rD.movedAt || EMPTY;
      else {
        movedAt = [];
        for (const p of rD.movedAt || EMPTY) movedAt.push(p);
        for (const p of pD.movedAt || EMPTY) movedAt.push(p + pOff);
        for (const p of fD.movedAt || EMPTY) movedAt.push(p + fOff);
      }
    }
    return {from: prev.combined, gone, added, addedAt, moved, movedAt, exact: true, keptOrdered};
  }
  function splitDelta(d, list, prev, comp) {
    if (!waivers(d)) {
      const active = list || EMPTY;
      const ac = comp ? {...comp, from: prev.active} : null;
      const wc = prev && !prev.waived.length ? {from: prev.waived, gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, exact: true, keptOrdered: true} : null;
      return {active, waived: EMPTY, waivedMap: null, activeChange: ac, waivedChange: wc};
    }
    if (prev && prev.waivers === d.drcWaivers && comp?.keptOrdered && waiverObjectsClean(d, prev)) {
      const addSplit = comp.added.length ? splitBoard(d, comp.added) : {active: EMPTY, waived: EMPTY};
      const prevMap = prev.waivedMap, activeGone = [], waivedGone = [];
      let nextMap = prevMap;
      for (const v of comp.gone) {
        const wCopy = prevMap?.get(v);
        if (wCopy) { waivedGone.push(wCopy); if (nextMap === prevMap) nextMap = new Map(prevMap); nextMap.delete(v); }
        else activeGone.push(v);
      }
      const addedWaivedRaw = addSplit.waived.length ? new Map() : null;
      if (addedWaivedRaw) {
        if (!nextMap || nextMap === prevMap) nextMap = new Map(prevMap || EMPTY);
        for (const raw of comp.added) {
          const c = waivedCopies.get(raw);
          if (c && addSplit.waived.includes(c.copy)) { nextMap.set(raw, c.copy); addedWaivedRaw.set(raw, c.copy); }
        }
      }
      const activeMoved = [], waivedMoved = [];
      for (const v of comp.moved || EMPTY) {
        const wCopy = nextMap?.get(v);
        if (wCopy) waivedMoved.push(wCopy); else activeMoved.push(v);
      }
      let nextWaived = prev.waived, waivedAddedAt = EMPTY, waivedMovedAt = EMPTY;
      if (waivedGone.length || addSplit.waived.length || waivedMoved.length) {
        const wmSet = waivedMoved.length ? new Set(waivedMoved) : null;
        nextWaived = []; waivedAddedAt = []; waivedMovedAt = [];
        for (let i = 0; i < list.length; i++) {
          const wCopy = nextMap?.get(list[i]);
          if (!wCopy) continue;
          if (addedWaivedRaw?.has(list[i])) waivedAddedAt.push(nextWaived.length);
          else if (wmSet?.has(wCopy)) waivedMovedAt.push(nextWaived.length);
          nextWaived.push(wCopy);
        }
        if (!nextWaived.length) nextWaived = EMPTY;
      }
      let nextActive = prev.active, activeAddedAt = EMPTY, activeMovedAt = EMPTY;
      if (activeGone.length || addSplit.active.length || activeMoved.length) {
        if (!nextWaived.length) {
          nextActive = list; activeAddedAt = comp.addedAt; activeMovedAt = comp.movedAt;
        } else {
          const wPos = [];
          nextActive = [];
          for (let i = 0; i < list.length; i++) {
            const v = list[i];
            if (nextMap.has(v)) wPos.push(i);
            else nextActive.push(v);
          }
          const shift = pos => { let n = 0; for (let j = 0; j < wPos.length; j++) if (wPos[j] < pos) n++; return pos - n; };
          if (addSplit.active.length) {
            const addSet = new Set(addSplit.active);
            activeAddedAt = [];
            for (let i = 0; i < comp.added.length; i++) if (addSet.has(comp.added[i])) activeAddedAt.push(shift(comp.addedAt[i]));
          }
          if (activeMoved.length) {
            const amSet = new Set(activeMoved);
            activeMovedAt = [];
            for (let i = 0; i < comp.moved.length; i++) if (amSet.has(comp.moved[i])) activeMovedAt.push(shift(comp.movedAt[i]));
          }
        }
      }
      const ac = {from: prev.active, gone: activeGone, added: addSplit.active, addedAt: activeAddedAt, moved: activeMoved, movedAt: activeMovedAt, exact: true, keptOrdered: true};
      const wc = {from: prev.waived, gone: waivedGone, added: addSplit.waived, addedAt: waivedAddedAt, moved: waivedMoved, movedAt: waivedMovedAt, exact: true, keptOrdered: true};
      return {active: nextActive, waived: nextWaived, waivedMap: nextMap, activeChange: ac, waivedChange: wc};
    }
    const s = splitBoard(d, list);
    let waivedMap = null;
    if (s.waived.length) {
      waivedMap = new Map();
      const wSet = new Set(s.waived);
      for (const raw of list) { const c = waivedCopies.get(raw); if (c && wSet.has(c.copy)) waivedMap.set(raw, c.copy); }
    }
    return {active: s.active, waived: s.waived, waivedMap, activeChange: null, waivedChange: null};
  }
  function writeMarkers(d, active, waived, pubOrFn, direct = false, changes = null) {
    const id = d.id;
    if (active != null) shown.set(id, active); else shown.delete(id);
    if (waived?.length) waivedShown.set(id, waived); else waivedShown.delete(id);
    if (direct) {
      if (pubOrFn != null) markerPublications.set(id, pubOrFn); else markerPublications.delete(id);
      if (changes) markerChanges.set(id, changes); else markerChanges.delete(id);
    } else if ((active || EMPTY).some(v => v.type !== "unrouted" && (v.at || v.otherAt)) || waivedShown.has(id)) {
      const pub = () => markerPublications.get(id) === pub && pubOrFn();
      markerPublications.set(id, pub);
      if (changes) markerChanges.set(id, changes); else markerChanges.delete(id);
    } else { markerPublications.delete(id); markerChanges.delete(id); }
  }
  function applyMarkerLists(d, list, pubActive = () => current(d), composition = null) {
    if (!composition) {
      const state = checks.get(d);
      if (state) state.composition = null;
      const {active, waived} = splitBoard(d, list);
      writeMarkers(d, list ? active : null, waived, pubActive);
      return null;
    }
    const {state, rest, pours, found, deltas} = composition, prev = state.composition;
    const comp = composeDelta(prev, rest, pours, found, deltas);
    const res = splitDelta(d, list, prev, comp);
    const v = globalThis.WaffleJournal?.documentVersions?.(d);
    state.composition = {rest, pours, found, combined: list, active: res.active, waived: res.waived, waivedMap: res.waivedMap,
      waivers: d.drcWaivers, waiverCount: d.drcWaivers?.length || 0, waiverSeq: v?.seq ?? null, waiverOuter: v ? outerOf(v) : null,
      waiverLibrary: v?.library ?? null, waiverProject: v?.project ?? null, waiverPours: v?.pours ?? null};
    const mChanges = res.activeChange?.keptOrdered || res.waivedChange?.keptOrdered
      ? {active: res.activeChange?.keptOrdered ? res.activeChange : null, waived: res.waivedChange?.keptOrdered ? res.waivedChange : null} : null;
    writeMarkers(d, list ? res.active : null, res.waived, pubActive, false, mChanges);
    return {active: res.activeChange, waived: res.waivedChange};
  }
  // Markers for a board: active violations, plus its waived ones (drawn as quiet dashed markers).
  // online: the list is the board worker's online reply, which holds no shorts (its requests leave them out).
  function show(d, list, batch = false, online = false, deltas = null) {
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
      return null;
    }
    // As poured copper, the findings wait for the shorts and un-routed nets of this revision (connectionsClient).
    const joining = !batch && connected && !connectionsIn(d, state);
    if (joining && !WaffleFollow.pending("drc-shorts", d)) WaffleFollow.plan("drc-shorts", {doc: d});
    if (joining || !batch && halves(d) && state.poursAt !== key) {
      if (!held) pending(d);
      if (!held && half(d)) {
        const pours = state.pours?.length ? state.pours : EMPTY, found = shorts && state.shorts?.length ? state.shorts : EMPTY;
        const prev = state.composition;
        const combined = prev && rest === prev.rest && pours === prev.pours && found === prev.found ? prev.combined
          : pours.length || found.length ? rest.concat(pours, found) : rest;
        const changes = applyMarkerLists(d, combined, () => showing(d), {state, rest, pours, found, deltas});
        publish(d, true, null, changes);
        offerFixes(fresh(d, shown.get(d.id)));
        return changes;
      }
      return null;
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
    if (enabled && state.wantsStore) WaffleFollow.plan("drc-certs", {doc: d});
    // Poured copper checked against other copper (drc-pours.js), kept until the next check, and
    // the whole board's shorts, from the editor's connectivity (a batch check's own, after it): the board worker
    // leaves Short-Circuit out.
    const pours = state.pours?.length && checksPours(d) ? state.pours : EMPTY;
    const found = shorts ? (connectionsIn(d, state) && state.shorts || EMPTY) : EMPTY;
    const prev = state.composition;
    const base = shorts ? rest : list;
    const combined = prev && base === prev.rest && pours === prev.pours && found === prev.found ? prev.combined
      : pours.length || found.length ? base.concat(pours, found) : base;
    const changes = applyMarkerLists(d, combined, () => current(d), {state, rest: base, pours, found, deltas});
    publish(d, false, null, changes);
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
    return changes;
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
  // A worker reply is a copy. Each finding the worker kept since its previous reply has the same
  // number, so the editor keeps its earlier copy and that copy's shared form above.
  const identities = new WeakMap();
  function adopt(d, checked, lists) {
    const held = identities.get(d), a = checked._adopt, T = globalThis.WaffleFindingTable;
    if (a && held === a.held && held.mark === a.fromMark) {
      const applyMap = (map, res, serials) => {
        if (!res?.list || !serials) { map.clear(); return {list: res?.list, serials: null, delta: null}; }
        for (const s of res.goneSerials) map.delete(s);
        for (let i = 0; i < res.addedSerials.length; i++) map.set(res.addedSerials[i], res.added[i]);
        return {list: res.list, serials, delta: res.delta};
      };
      const v = applyMap(held.vMap, a.v, checked.serials), p = applyMap(held.pMap, a.p, checked.pourSerials);
      held.mark = checked.mark;
      held.vList = v.list; held.vSerials = v.serials;
      held.pList = p.list; held.pSerials = p.serials;
      if (T) {
        if (a.v?.added?.length) T.compact(a.v.added);
        if (a.p?.added?.length) T.compact(a.p.added);
      }
      return [v.list, p.list, v.delta, p.delta];
    }
    const sameWorker = checked.worker != null && held?.worker === checked.worker;
    const beforeV = sameWorker ? held.vMap : null, beforeP = sameWorker ? held.pMap : null;
    const maps = [new Map(), new Map()];
    const out = lists.map(([list, numbers], idx) => {
      if (!list || !numbers) return list;
      const map = maps[idx];
      return list.map((v, k) => {
        const n = numbers[k], kept = beforeV?.get(n) ?? beforeP?.get(n) ?? v;
        map.set(n, kept);
        return kept;
      });
    });
    identities.set(d, {worker: checked.worker, mark: checked.mark, vMap: maps[0], pMap: maps[1],
      vList: out[0], vSerials: lists[0]?.[1] || null, pList: out[1], pSerials: lists[1]?.[1] || null});
    if (T) { T.compact(maps[0].values()); T.compact(maps[1].values()); }
    return [out[0], out[1], null, null];
  }
  // An online reply leaves out the findings of the reply the request named (have), which the editor
  // still holds by number: put them back, so every reader sees whole lists, while preserving the
  // exact added/removed delta so downstream consumers update in O(Δ). Null when they are not the
  // ones held (the caller then asks for every finding).
  function whole(d, checked, have) {
    if (!checked.partial) return checked;
    const held = identities.get(d);
    if (!held || have == null || held.mark !== have || held.worker !== checked.worker) return null;
    let complete = true;
    const fill = (fresh, numbers, oldList, oldSerials, ownMap, otherMap) => {
      if (!fresh || !numbers) return {list: fresh, delta: null, goneSerials: EMPTY, addedSerials: EMPTY, added: EMPTY};
      const n = numbers.length, m = oldSerials ? oldSerials.length : 0;
      if (!fresh.length && oldList && m === n) {
        let same = true;
        for (let k = 0; k < n; k++) if (oldSerials[k] !== numbers[k]) { same = false; break; }
        if (same) return {list: oldList, delta: {from: oldList, gone: EMPTY, added: EMPTY, addedAt: EMPTY, moved: EMPTY, movedAt: EMPTY, exact: true, keptOrdered: true}, goneSerials: EMPTY, addedSerials: EMPTY, added: EMPTY};
      }
      let f = 0;
      // Only `ownMap` counts as kept in `oldList`; a serial found in `otherMap` (cross-channel) is reused without
      // consuming `fresh[f++]` and enters `added` so both lists' deltas stay exact.
      const res = orderedDiff(oldList, oldSerials, numbers, {ownMap, buildList: true,
        resolveAdded: num => { const x = otherMap.get(num); return x !== undefined ? x : (f < fresh.length ? fresh[f++] : undefined); }});
      if (!res || f !== fresh.length) { complete = false; return null; }
      return {list: res.list, delta: res.delta, goneSerials: res.goneKeys, addedSerials: res.addedKeys, added: res.added};
    };
    const v = fill(checked.violations, checked.serials, held.vList, held.vSerials, held.vMap, held.pMap);
    const p = complete ? fill(checked.pours, checked.pourSerials, held.pList, held.pSerials, held.pMap, held.vMap) : null;
    return complete ? {...checked, violations: v.list, pours: p.list, partial: false, _adopt: {held, fromMark: have, v, p}} : null;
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
      // Most findings are only counted (tally), and get that form when they are listed.
      const held = new WeakMap();
      a = v => {
        if (!v || typeof v !== "object") return WaffleDRCFindings.fromDRC(v, d.id);
        let x = held.get(v);
        if (x === undefined) held.set(v, x = WaffleDRCFindings.fromDRC(v, d.id));
        return x;
      };
      adapters.set(d.id, Object.assign(a, {doc: d.id, tally: WaffleDRCFindings.tally}));
    }
    return a;
  }
  // The board's online net-wide findings: the board worker's, then (hosted) the un-routed nets of the editor's
  // connectivity at this revision, in its airwires' order. The same list while neither changed.
  // While they are pending they are the ones last found.
  function onlineNetWide(d) {
    const state = checks.get(d), nw = state?.netWide, un = hosted() && state && (half(d) || connectionsIn(d, state)) ? state.unrouted : null;
    if (!un?.length) return nw;
    const c = state.netWideOnline;
    if (c && c.nw === nw && c.un === un) return c.list;
    return (state.netWideOnline = {nw, un, list: (nw || EMPTY).concat(un)}).list;
  }
  function publishNetWide(d, pending = false, a = adapterFor(d)) {
    const K = globalThis.WaffleChecks;
    if (!K || !a) return;
    // Net-wide results come from batch DRC when current, else incrementally updated net-wide findings (batch: false keeps batch-only waivers non-stale).
    const batch = !pending && batchCurrent(d), raw = batch ? last.result : !pending || half(d) ? onlineNetWide(d) : null;
    // (Before an edit's check has any answer, what the board shows stays, as its markers do.)
    if (pending && !raw && halves(d) && checkComing(d) && netWide.has(d)) {
      const list = netWide.get(d).list;
      K.publish(d.id, "drc-net", list, a, {batch, pending}, {from: list, gone: EMPTY, added: EMPTY, exact: true});
      return;
    }
    const key = batch ? raw : raw?.length ? raw : null;
    if (!key) { netWide.delete(d); K.publish(d.id, "drc-net", EMPTY, a, {batch}); return; }
    let held = netWide.get(d), same = true;
    if (!held || held.key !== key || held.waivers !== d.drcWaivers || held.batch !== batch) {
      same = false;
      netWide.set(d, held = {key, waivers: d.drcWaivers, batch, list: batch ? netWideOf(d) : unwaived(d, raw)});
    }
    K.publish(d.id, "drc-net", held.list, a, {batch, ...(pending ? {pending} : null)},
      same ? {from: held.list, gone: EMPTY, added: EMPTY, exact: true} : null);
  }
  function publish(d, pending = false, unavailable = null, changes = null) {
    const K = globalThis.WaffleChecks;
    if (!K) return;
    const a = adapterFor(d), active = shown.get(d.id) || EMPTY, waived = waivedShown.get(d.id) || EMPTY;
    const ac = changes?.active ?? (pending ? {from: active, gone: EMPTY, added: EMPTY, exact: true} : null);
    const wc = changes?.waived ?? (pending ? {from: waived, gone: EMPTY, added: EMPTY, exact: true} : null);
    K.publish(d.id, "drc", active, a, {pending, unavailable}, ac);
    K.publish(d.id, "drc-waived", waived, a, {waived: true}, wc);
    publishNetWide(d, pending, a);
  }

  // ------------------------------------------------------------------ UI state
  let host = null, enabled = true, budget = 30, last = null, manual = null;
  let checks = new WeakMap(), cleared = new WeakMap(), checkedProject, fixesLoad = null;
  const shown = new Map();      // docId → violations drawn as markers
  const waivedShown = new Map(); // docId → waived violations ({...violation, waived:waiver})
  const markerPublications = new Map(); // Render rows stay stable until the next publication.
  const markerChanges = new Map(); // docId → {active, waived} delta from previous publication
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
      const journal = journalVersion(d), version = viewVersion(d, journal), session = sessionFor(d);
      if (operation === "batch" || operation === "dfm") session.worker?.again();   // Run DRC / DFM tries again, whatever failed before.
      const encPayload = operation === "batch" || operation === "report" ? globalThis.WaffleMCADStep?.sendable(d) : null;
      const ask = have => WaffleLivePourClient.check(d,host.defs(),project,still,
        {operation,version:journal,outer:boardOuter(version,key),budget,needed:session.needed,retried:session.retried,drag,have,shorts:false,unrouted:false,...(encPayload ? {enclosure:encPayload} : null),...options},session);
      const have = operation === "online" ? identities.get(d)?.mark : undefined, checked = await ask(have);
      return whole(d, checked, have) ?? ask();
    };
    return job.promise = run().finally(() => {if (state.job === job) state.job = null;});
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
  // Another check of a whole board (the DFM check), in the board's own worker, whose copy of the board is current. The
  // online check stands back meanwhile and comes after it. options() gives the request as the board is then: copper that
  // lands is no edit, and the board is checked again. -> {done, cancel()}; done fails with error.cancelled when it ended.
  function boardCheck(d, operation, options) {
    if (!host) return {done: Promise.reject(Error("Design Rule Check is not attached.")), cancel() {}};
    bindProject();
    const request = {id:operation, doc:d};
    const start = async () => {
      if (!boardVersion(d)) globalThis.WaffleJournal?.sync?.();   // (as a Manual DRC: the stamp then keeps its form)
      const owner = host, project = owner.project(), at = authored(d);
      request.stays = () => host === owner && owner.project() === project && at === authored(d);
      try {
        for (let tries = 0;; tries++) {
          try {return await workerCheck(d, operation, options(), () => manual === request);}
          catch (error) {if (!error.cancelled || tries === 2 || manual !== request || !request.stays()) throw error;}   // silent: asked again
        }
      } finally {
        if (manual === request) over();
        if (enabled) schedule();
      }
    };
    return {done:inTurn(request, start, () => {throw Object.assign(Error("Cancelled"), {cancelled:true});}), cancel:() => end(request)};
  }
  function clearAllMarkers(resetProject, reason = resetProject ? "replace" : "clear") {
    cancelPrecommit(reason);
    if (!resetProject) {
      cancelChecks();
      if (reason === "clear") for (const d of host?.project?.().documents || []) if (d.kind === "pcb") cleared.set(d, stamp(d));
    }
    restoreDrag();
    for (const request of [...asked, manual]) if (request && (resetProject || request.id === "drc")) end(request);
    if (resetProject) { for (const s of sessions.values()) if (s.worker && !s.worker.running()) s.worker.close(); sessions.clear(); fixesLoad?.clear(); adapters.clear(); cleared = new WeakMap(); }
    clearPublished(null);
    checks = new WeakMap(); shown.clear(); waivedShown.clear(); markerPublications.clear(); markerChanges.clear(); last = focused = hover = null;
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
  const DAMAGE_MAX_MARKERS = 64, DAMAGE_MAX_RECTS = 16;
  const boxesOverlap = (a, b) => a[0] <= b[2] && a[1] <= b[3] && a[2] >= b[0] && a[3] >= b[1];
  const markerDrawn = v => !!v && v.type !== "unrouted" && (v.type !== "courtyard" || v === focused);
  function markerDamage(d, activeChange, waivedChange) {
    if (!activeChange || !waivedChange) return null;
    const changed = [], goneSet = new Set();
    for (const ch of [activeChange, waivedChange]) {
      for (const v of ch.gone) if (markerDrawn(v)) { changed.push(v); goneSet.add(v); }
      for (const v of ch.added) if (markerDrawn(v)) changed.push(v);
      if (ch.moved?.length) for (const v of ch.moved) if (markerDrawn(v)) changed.push(v);
    }
    if (!changed.length) return EMPTY;
    if (changed.length > DAMAGE_MAX_MARKERS) return null;
    const M = globalThis.WaffleDRCMarkers, defs = host?.defs?.(), rev = host?.revision?.() ?? null;
    const boxes = [];
    for (const v of changed) {
      let b = M?.cachedBox && defs ? M.cachedBox(d, defs, v, rev, goneSet.has(v)) : null;
      if (!b) {
        if (goneSet.has(v) && (v.id || v.otherId)) return null;
        for (const p of [v.at, v.otherAt]) if (p) {
          b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]];
        }
      }
      if (!b) return null;
      for (let i = boxes.length - 1; i >= 0; i--) {
        const q = boxes[i];
        if (!boxesOverlap(b, q)) continue;
        b = [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])];
        boxes.splice(i, 1); i = boxes.length;
      }
      boxes.push(b);
    }
    if (boxes.length > DAMAGE_MAX_RECTS) {
      let u = boxes[0];
      for (let i = 1; i < boxes.length; i++) u = [Math.min(u[0], boxes[i][0]), Math.min(u[1], boxes[i][1]), Math.max(u[2], boxes[i][2]), Math.max(u[3], boxes[i][3])];
      return [u];
    }
    return boxes;
  }
  function redrawBoard(d, damage = null) {
    if (damage) {
      if (!damage.length) return;
      const panes = host.panes?.()?.filter(p => p.docId === d.id);
      if (panes?.length && panes.every(p => typeof p.view?.worldViewport === "function")) {
        const P = globalThis.WaffleProblemMarks, M = globalThis.WaffleDRCMarkers;
        const hit = panes.some(p => {
          const vp = p.view.worldViewport(null, 64);
          if (!vp) return true;
          if (damage.some(b => boxesOverlap(b, vp))) return true;
          const coarse = P?.pcbCell?.({scale: p.view.scale?.(), worldToScreen: p.view.worldToScreen}) > 0;
          return coarse && (M?.cellDamageReaches ? M.cellDamageReaches(p.canvas, d, damage, vp) : true);
        });
        if (!hit) return;
      }
      if (host.invalidateDocument) host.invalidateDocument(d.id, false, damage);
      else host.invalidate();
      return;
    }
    if (host.invalidateDocument) host.invalidateDocument(d.id); else host.invalidate();
  }
  // A publication after an edit that brings back the findings the board shows (the check keeps the objects of the
  // findings it did not replace: adopt) leaves its image as it is: the markers are drawn from those objects, and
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
  const captureMarkerState = d => ({active: shown.get(d.id), waived: waivedShown.get(d.id), pub: markerPublications.has(d.id), drawn: showing(d)});
  function redrawAfterShow(d, before, changes, force = false) {
    const nextActive = shown.get(d.id), nextWaived = waivedShown.get(d.id);
    const metaFlipped = before.pub !== markerPublications.has(d.id) || before.drawn !== showing(d);
    if (!metaFlipped && changes && (changes.active?.from === before.active || !before.active && !nextActive) &&
        (changes.waived?.from === before.waived || !before.waived && !nextWaived)) {
      const damage = markerDamage(d, changes.active, changes.waived);
      if (force && damage === EMPTY) redrawBoard(d);
      else redrawBoard(d, damage);
      return;
    }
    if (force || metaFlipped || !sameList(before.active, nextActive) || !sameList(before.waived, nextWaived)) redrawBoard(d);
  }
  function republish(d, list, online = false, deltas = null) {
    // What is drawn before the publication; outside a drag updateWhileDragging shows the list here, once.
    const before = captureMarkerState(d);
    let changes = null;
    if (updateWhileDragging(d, () => { changes = show(d, list, false, online, deltas); })) return;
    redrawAfterShow(d, before, changes);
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
  const batchCurrent = d => last?.doc === d && last.stamp === stamp(d);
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
  const ofCopper = (state, v) => isPourFinding(v) || v.type === "short" || v.type === "unrouted" || !!state.poured?.includes(v.type);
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
    const had = release(d), state = checks.get(d);
    if (state) state.composition = null;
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
    if (!owner) return globalThis.WaffleNavHost ? ctx.info?.("Design Rule Check is unavailable.") :
      globalThis.WaffleEditorWorkflows?.checkDRC(ctx);
    bindProject();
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
    const showPanel = (messages, status, actions, focus = false, onActivate) => panel()?.show(at, {title:"Design Rule Check · " + d.name +
        ((name) => name ? " · rule set " + name : "")(globalThis.WaffleRuleSets?.label(project, d)),
        group:"DRC", detail:true, messages, status, focus, preserve:!focus,
        rerun:() => run({checkMode:ctx.checkMode}), rerunLabel:"Run DRC", rerunTitle:"Run the design rule check again",
        options:() => owner.act("rules"), optionsLabel:"Rules…", optionsTitle:"Open the design rules", actions, onActivate});
    const finish = (error = null) => {
      if (manual !== request) return null;   // (ended by another, which says so)
      over();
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
    const L = globalThis.WaffleLazy;
    const later = (wait, resume) => Promise.resolve(wait).then(() => active() ? resume() : finish(), finish);
    const options = {checkMode:ctx.checkMode, project};
    // The headless engine needs the rule modules the worker carries.
    const editorModules = () => ["WaffleViaStubs","WaffleDRCFixes"].filter(n => !globalThis[n] && L?.modules?.().includes(n));
    function complete() {
      if (!active()) return finish();
      // Record a just-opened or just-edited board first, as WaffleFollow does: its stamp then
      // keeps one form for the whole run instead of changing from the editor revision to the journal version.
      const U = globalThis.WaffleJournal;
      if (!boardVersion(d)) U?.sync?.();
      const versionAtStart = stamp(d), state = stateFor(d), v = boardVersion(d);
      if (hosted()) {
        return workerCheck(d,"batch",{checkMode:ctx.checkMode,seedOnline:enabled},active).then(publishResult,
          e => finish(e.cancelled ? null : e));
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
        // The authored board is unchanged, but its journal versions moved while the check ran (a just-opened
        // project settles its journal floor and library once): that result is stale, so check again.
        if (versionAtStart !== stamp(d)) {
          request.retries = (request.retries || 0) + 1;
          return request.retries > 2 ? finish() : complete();
        }
        let [list, pours] = adopt(d, checked, [[checked.list, checked.serials], [checked.pours, checked.pourSerials]]);
        over();
        last = {doc:d, result, stamp:versionAtStart, options};
        state.pours = pours;
        state.poursAt = checksPours(d,options) || !checksPours(d) ? stamp(d) : null;
        state.poured = checked.poured;
        // (the batch check's shorts are the whole board's: the markers show them until the next edit)
        if (boardShorts(d)) {state.shorts = result.violations.filter(v => v.type === "short" && !v.poured); list = list.filter(v => v.type !== "short").concat(state.shorts);}
        // (and its un-routed nets, which the editor keeps apart from the board worker's net-wide findings)
        if (hosted()) state.unrouted = boardUnrouted(d) ? (result.violations || []).filter(v => v.type === "unrouted") : null;
        if (boardShorts(d) || boardUnrouted(d)) connectedTo(d, state, versionAtStart, copperRead(d), copperReaders());
        state.onlineAt = seeded ? authored(d) : null;
        state.wantsStore = wantsStore;
        adoptNetState(state, (result.violations || []).filter(x => netWideSet().has(x.type) && !(hosted() && x.type === "unrouted")), v);
        state.heldBatch = result.complete !== false && !seeded ? list : null;
        show(d, list, true);
        if (result.complete === false) unavailable(d, Error("Design Rule Check is incomplete."));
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
    for (const id of ["drc", "pour-drc", "drc-shorts", "drc-certs"]) if (attached(id)) WaffleFollow.cancel(id);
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
    if (!P?.inspectCopper || !d.pcbDrawing?.pours?.some(r => r.links?.length > 1)) return null;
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
      enabled:() => enabled, docs:() => visibleBoards(), due:d => hosted() ? current(d) && stateFor(d).wantsStore && !stateFor(d).job && !manual && !globalThis.WaffleJournal?.verifiedDocumentVersions?.(d, host.project()) : stateFor(d).engine.wantsStore(),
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
    if (!holdsBatch(state, key) && (!current(d) || needsCheck(d))) pending(d);
    if (hosted()) {
      const at = authored(d), copper = !(halves(d) && owesCopper(d));
      if (state.onlineAt === at && (!copper || !halves(d) || state.poursAt === key)) return scheduled ? null : {mode:"none",violations:state.published,complete:state.errorAt !== key,dirty:0,ms:0};
      const answer = state.job?.operation === "online" && state.job.half === !copper && state.job.key === key ? state.job.promise : workerCheck(d,"online",{checkPours:state.poursAt !== key,...(copper ? null : {copper})},
        () => enabled && !homeOpen() && visibleBoards().includes(d) && manual?.doc !== d);
      // Shown when it lands: for WaffleFollow that is when nothing holds the check any more.
      const land = checked => {
        if (checks.get(d) !== state || authored(d) !== at || !enabled || manual?.doc === d || !visibleBoards().includes(d)) return null;
        if (state.onlineAt === at && (!copper || state.poursAt === key)) return checked;
        const [violations, pours, vDelta, pDelta] = adopt(d, checked, [[checked.violations, checked.serials], [checked.pours, checked.pourSerials]]);
        state.onlineAt = at; state.wantsStore = checked.wantsStore; state.poured = checked.poured;
        if (checked.netWide !== undefined) state.netWide = checked.netWide;
        if (pours) state.pours = pours;
        if (copper) state.poursAt = key;
        else if (checked.gone?.length) {
          // What is kept from the pass before is not of an object that is gone.
          const gone = new Set(checked.gone), here = v => !gone.has(v.id) && !gone.has(v.otherId);
          state.shorts = state.shorts?.filter(here); state.unrouted = state.unrouted?.filter(here);
        }
        const deltas = vDelta || pDelta ? {v: vDelta, p: pDelta} : null;
        if (checked.complete || !holdsBatch(state,key)) republish(d,violations,true,deltas);
        else if (!(dragState?.doc === d && dragState.active)) redrawBoard(d);
        if (!checked.complete) unavailable(d, Error("Online Design Rule Check is incomplete."));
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
    const pruned = false;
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
    adoptNetState(state, r.netWide, version);
    const before = captureMarkerState(d);
    const vDelta = r.mode === "incremental" && state.composition?.rest ? diffOrdered(state.composition.rest, list) : null;
    let changes = null;
    if (r.complete !== false || !holdsBatch(state, key)) changes = show(d, list, false, false, vDelta ? {v: vDelta} : null);
    if (r.complete === false) unavailable(d, Error("Online Design Rule Check is incomplete."));
    if (r.mode !== "none" || !reuse) {
      redrawAfterShow(d, before, changes, r.mode !== "incremental");
      refreshMessages(d);
    }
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
      adapters.delete(id); shown.delete(id); waivedShown.delete(id); markerPublications.delete(id); markerChanges.delete(id); clearPublished(id);
    }
    for (const d of boards.values()) if (!current(d) && (shown.has(d.id) || enabled && visible.has(d))) pending(d);
    for (const d of checkedProject?.documents || []) {
      const state = checks.get(d), job = state?.job;
      if (job && (!job.stays() || job.operation === "online" && !visible.has(d))) stopJob(d, state);
    }
    // A board that left the view keeps its mirror for a while (sessionFor); one that left the project closes it.
    const documents = new Set(host.project().documents);
    for (const [d, session] of sessions) if (!documents.has(d)) {sessions.delete(d); session.worker?.close();}
    const superseded = !!manual && !manual.stays(), stale = !!last && !batchCurrent(last.doc);
    if (superseded) {end(manual); if (enabled) schedule();}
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
      state.composition = null;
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
    if (enabled) { cancelChecks(); checks = new WeakMap(); cleared = new WeakMap(); if (host) { invalidateResults(); schedule(); bindAdaptiveSensors(); } }
    else {
      cancelPrecommit("disabled"); unbindAdaptiveSensors(); restoreDrag();
      cancelChecks();
      for (const d of host?.project().documents || []) {const state = checks.get(d); if (state) state.errorAt = state.fault = null;}
      for (const d of visibleBoards()) if (!batchCurrent(d)) { writeMarkers(d, null, null, null, true); publish(d); }
      host?.invalidate();
    }
    host?.info(enabled ? "Online DRC on: edits are re-checked as you work (budget " + budget + " ms)." : "Online DRC off. Tools → Run design rule check still runs the batch checks.");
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
    updateWhileDragging(d, () => { applyMarkerLists(d, nextAll, () => showing(d)); publish(d, isPending); offerFixes(shown.get(d.id)); });
  }
  async function checkNet(target, opts = {}) {
    if (!host) throw Error("DRC view is not attached.");
    const d = opts.doc || host.doc();
    if (d?.kind !== "pcb") { host.info?.("Open a PCB layout to run DRC on a net."); return null; }
    const nets = [...new Set((typeof target === "string" ? [target] : Array.isArray(target) || target instanceof Set ? [...target] : selectedNets(d)).filter(Boolean))];
    if (!nets.length) { host.info?.("Select an object on a net or highlight a net to run DRC."); return null; }
    const project = host.project(), defs = host.defs(), state = stateFor(d), prevIdx = state.netIndex, key = stamp(d);
    const current = () => host.project() === project && checks.get(d) === state && key === stamp(d) &&
      (opts.doc ? project.documents.includes(d) : host.doc() === d);
    let result, checkedNets, compiled = opts.compiled || null;
    if (hosted()) {
      // Overtaken by an edit, another check or Clear DRC markers: there is nothing to show.
      const checked = await workerCheck(d, "nets", {nets, types: opts.types, netWideOnly: opts.netWideOnly}).catch(e => { if (!e.cancelled) throw e; });
      if (!checked || !current()) return null;
      result = checked.result; checkedNets = result?.checkedNets || checked.checkedNets || nets;
      if (!compiled && R()?.compiled) compiled = R().compiled(d, {rules: opts.rules || rulesOf(d, project), defs, project});
    } else {
      if (!R() && globalThis.WaffleLazy?.need) {
        await WaffleLazy.need(["WaffleRules", "WaffleDRC"]);
        if (!current()) return null;
      }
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
    host.info?.(label + ": " + (total ? total + " DRC violation" + (total === 1 ? "" : "s") : "no DRC violations"));
    if (typeof document !== "undefined") C.toast?.(total ? label + " DRC: " + total + " violation" + (total === 1 ? "" : "s") : label + " DRC passed · 0 violations", {kind: total ? "warn" : "ok"});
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
    if (event.type === "reset" || event.type === "cancel") {
      cancelPrecommitAsMiss(event.reason || event.type, event);
      return;
    }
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
      } else {
        clearPrecommitPreview();
      }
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
      channel: PRECOMMIT_CHANNEL,
      signature: sig,
      priority: "background",
      run(signal) {
        if (signal?.aborted || cancelled || !enabled || !host || host.doc?.() !== doc) return (ran = null);
        const res = O().previewTentative(doc, defs, rules, changedIds, {next, project, budgetMs: Math.min(20, budget), unit});
        if (signal?.aborted || cancelled || res?.skipped) return (ran = null);
        const list = res?.violations || [];
        if (res?.partial && !list.length) return (ran = null);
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
    const priorDoc = precommit.doc;
    const priorActive = !!(precommit.violations?.length) || hidesCommittedFor(priorDoc, precommit.checkedIds);
    const checkedIds = new Set(changedIds);
    precommit.handle = handle;
    precommit.signature = sig;
    precommit.doc = doc;
    precommit.violations = null;
    precommit.checkedIds = null;
    precommit.meta = {tool: event.tool, pointerType: event.pointerType};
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
    if (adaptiveOwned) {
      if (dragState) clearPreviewTimer();
      onDragPause(event);
      return;
    }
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
    const ch = markerChanges.get(d.id);
    return WaffleDRCMarkers.groupAt(host, pane, shown.get(d.id), clientX, clientY, waivedShown.get(d.id), publication, focused, hover, current(d) ? null : v => !ofCopper(checks.get(d), v), ch?.active, ch?.waived) || null;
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
        const ch = dragPreview ? null : markerChanges.get(d.id);
        return markerModule(d)?.renderFor(host, d, shown.get(d.id), {focused, hover, waived: waivedShown.get(d.id), publication, preview: dragPreview, change: ch?.active, waivedChange: ch?.waived}) || null;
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
  const liveMap = (map, docId) => { const d = docOf(docId); return d ? fresh(d, map.get(docId)) : EMPTY; };
  return {toMessages, online, signature, reachOf, pick, run, check, boardCheck, checkNet, previewDrag, cancelDragPreview: restoreDrag,
    precommitPreview: () => precommit.violations ? precommit.violations.slice() : null,
    refresh, setEnabled, enabled: () => enabled, budget: () => budget,
    setBudget(ms) { budget = Math.max(5, Number(ms) || 30); cancelChecks(); save(); if (host) { checks = new WeakMap(); schedule(); } },
    retype, violations: docId => liveMap(shown, docId), waived: docId => liveMap(waivedShown, docId),
    netWide: docId => { const d = visibleBoards().find(x => x.id === docId) || host?.docById?.(docId); if (!d) return EMPTY; if (batchCurrent(d)) return netWideOf(d);
      const list = unwaived(d, onlineNetWide(d) || EMPTY); return half(d) ? fresh(d, list) : list; },
    published: docId => shown.get(docId) || ((d => d && checks.get(d)?.published ? unwaived(d, checks.get(d).published) : EMPTY)(host?.docById?.(docId) || visibleBoards().find(x => x.id === docId))),
    focused: () => focused, focus(v) { focused = v || null; globalThis.WaffleDRCMarkers?.lightShort?.(host, focused); host?.invalidate(); },
    markerAt, groupAt, status, attachedProject: () => host?.project?.() || null, get NET_WIDE() { return netWideSet(); }, attach};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleDRCView;
